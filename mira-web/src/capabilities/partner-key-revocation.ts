/**
 * Automatic, idempotent, tenant-scoped partner API key revocation on Stripe
 * subscription cancellation or terminal non-payment.
 *
 * Trigger events:
 *   - `customer.subscription.deleted`
 *   - `customer.subscription.updated` with `status` in
 *     `("canceled", "unpaid", "incomplete_expired")`
 *
 * Non-terminal statuses (`"active"`, `"trialing"`, `"past_due"`, `"incomplete"`,
 * `"paused"`) do NOT revoke keys so Stripe's retry grace period stays intact.
 *
 * Tenant-isolation guarantees:
 *   - Resolves target `tenant_id` UUIDs strictly from:
 *       1) `partner_api_subscriptions` bound to the exact `stripe_subscription_id`
 *       2) `subscription.metadata.tenant_id` (when a valid UUID)
 *       3) `plg_tenants` matching `stripe_subscription_id` (and falling back to
 *          `stripe_customer_id` ONLY when no partner subscription binding or
 *          metadata tenant matched AND `plg_tenants.stripe_subscription_id` is
 *          null/empty or equals the cancelled subscription ID), plus the
 *          matching `hub_users.tenant_id` for that tenant's email.
 *   - Revokes keys strictly via `UPDATE i3x_api_keys SET enabled = false
 *     WHERE tenant_id = $1::uuid AND enabled = true` — never touching other tenants.
 *   - Fully idempotent on duplicate or sequential Stripe events (`updated:unpaid`
 *     followed by `deleted`).
 */

import { neon } from "@neondatabase/serverless";
import type Stripe from "stripe";
import { recordAuditEvent } from "../lib/audit.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const REVOKING_SUBSCRIPTION_STATUSES = new Set<string>([
  "canceled",
  "unpaid",
  "incomplete_expired",
]);

export interface PartnerKeyRevocationTrigger {
  eventType: "customer.subscription.deleted" | "customer.subscription.updated";
  subscriptionId: string;
  customerId: string;
  metadataTenantId: string | null;
  status: string;
  reason: string;
}

export interface RevokedKeyRow {
  id: string;
  tenant_id: string;
  label: string | null;
}

export interface PartnerKeyRevocationOutcome {
  revoked: boolean;
  alreadyRevoked: boolean;
  tenantIds: string[];
  revokedKeyIds: string[];
  revokedCount: number;
  reason: string;
}

export interface PartnerApiSubscriptionBinding {
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  checkoutSessionId: string;
  tenantId: string;
  keyLabel: string;
}

export interface PartnerKeyRevocationDeps {
  findPartnerSubscriptionTenantIds: (subscriptionId: string) => Promise<string[]>;
  findPlgTenantForSubscription: (params: {
    subscriptionId: string;
    customerId: string;
    allowCustomerFallback: boolean;
  }) => Promise<{ tenantId: string; email: string | null } | null>;
  findHubTenantIdByEmail: (email: string) => Promise<string | null>;
  revokeActiveKeysForTenant: (tenantId: string) => Promise<RevokedKeyRow[]>;
  markPartnerSubscriptionRevoked: (params: {
    subscriptionId: string;
    status: string;
    reason: string;
  }) => Promise<void>;
  recordAuditEvent?: (ev: {
    tenantId: string;
    actorType: "system";
    actorId: string;
    action: string;
    resource?: string;
    metadata?: Record<string, unknown>;
  }) => Promise<unknown>;
}

export type SqlTag = (
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<unknown[]>;

function sql(): SqlTag {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) throw new Error("NEON_DATABASE_URL not set");
  return neon(url) as unknown as SqlTag;
}

export function isValidUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

function extractCustomerId(
  customer: string | { id?: string | null } | null | undefined,
): string {
  if (!customer) return "";
  return typeof customer === "string" ? customer.trim() : (customer.id ?? "").trim();
}

/**
 * Pure: inspect a Stripe webhook event and determine whether partner API keys
 * should be revoked. Returns null when no revocation is warranted.
 */
export function shouldRevokePartnerKeysForEvent(
  event: Pick<Stripe.Event, "type" | "data">,
): PartnerKeyRevocationTrigger | null {
  if (
    event.type !== "customer.subscription.deleted" &&
    event.type !== "customer.subscription.updated"
  ) {
    return null;
  }

  const sub = event.data.object as {
    id?: string | null;
    status?: string | null;
    customer?: string | { id?: string | null } | null;
    metadata?: Record<string, string | undefined> | null;
  };

  const status = (sub.status ?? "").trim().toLowerCase();
  if (
    event.type === "customer.subscription.updated" &&
    !REVOKING_SUBSCRIPTION_STATUSES.has(status)
  ) {
    return null;
  }

  const subscriptionId = (sub.id ?? "").trim();
  const customerId = extractCustomerId(sub.customer);
  const rawMetaTenant = sub.metadata?.tenant_id?.trim() ?? "";
  const metadataTenantId = isValidUuid(rawMetaTenant) ? rawMetaTenant : null;

  const effectiveStatus = status || "canceled";
  const reason =
    event.type === "customer.subscription.deleted"
      ? "customer.subscription.deleted"
      : `customer.subscription.updated:${effectiveStatus}`;

  return {
    eventType: event.type,
    subscriptionId,
    customerId,
    metadataTenantId,
    status: effectiveStatus,
    reason,
  };
}

let schemaReady: Promise<void> | null = null;

/** Test helper: reset process-local DDL ensure cache between mocked DB tests. */
export function resetPartnerSubscriptionSchemaCache(): void {
  schemaReady = null;
}

async function runPartnerSubscriptionDdl(db: SqlTag): Promise<void> {
  await db`
    CREATE TABLE IF NOT EXISTS partner_api_subscriptions (
      stripe_subscription_id TEXT PRIMARY KEY,
      stripe_customer_id     TEXT NOT NULL DEFAULT '',
      checkout_session_id    TEXT NOT NULL UNIQUE,
      tenant_id              UUID NOT NULL,
      key_label              TEXT NOT NULL,
      status                 TEXT NOT NULL DEFAULT 'active',
      created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at             TIMESTAMPTZ,
      revocation_reason      TEXT
    )`;
  await db`
    CREATE INDEX IF NOT EXISTS idx_partner_api_subs_customer
      ON partner_api_subscriptions (stripe_customer_id)`;
  await db`
    CREATE INDEX IF NOT EXISTS idx_partner_api_subs_tenant
      ON partner_api_subscriptions (tenant_id)`;
}

/**
 * Ensure the `partner_api_subscriptions` binding table exists (additive,
 * idempotent, same runtime-ensure pattern as `plg_stripe_events`).
 */
export function ensurePartnerSubscriptionSchema(sqlOverride?: SqlTag): Promise<void> {
  if (sqlOverride) {
    return runPartnerSubscriptionDdl(sqlOverride);
  }
  if (!schemaReady) {
    schemaReady = runPartnerSubscriptionDdl(sql()).catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

/**
 * Idempotently record the Stripe subscription -> tenant_id binding when a
 * partner API key is provisioned on `checkout.session.completed`.
 */
export async function bindPartnerApiSubscription(
  binding: PartnerApiSubscriptionBinding,
  sqlOverride?: SqlTag,
): Promise<boolean> {
  const subId = binding.stripeSubscriptionId.trim();
  if (!subId || !isValidUuid(binding.tenantId)) return false;

  await ensurePartnerSubscriptionSchema(sqlOverride);
  const db = sqlOverride ?? sql();
  const rows = (await db`
    INSERT INTO partner_api_subscriptions
      (stripe_subscription_id, stripe_customer_id, checkout_session_id, tenant_id, key_label, status)
    VALUES
      (${subId}, ${binding.stripeCustomerId.trim()}, ${binding.checkoutSessionId.trim()},
       ${binding.tenantId}::uuid, ${binding.keyLabel}, 'active')
    ON CONFLICT (stripe_subscription_id) DO NOTHING
    RETURNING stripe_subscription_id
  `) as Array<{ stripe_subscription_id: string }>;

  return rows.length > 0;
}

/** Production NeonDB-backed deps for `revokePartnerKeysForSubscription`. */
export function defaultPartnerKeyRevocationDeps(opts?: {
  db?: SqlTag;
  recordAuditEvent?: PartnerKeyRevocationDeps["recordAuditEvent"];
}): PartnerKeyRevocationDeps {
  const getDb = () => opts?.db ?? sql();
  return {
    findPartnerSubscriptionTenantIds: async (subscriptionId) => {
      if (!subscriptionId) return [];
      await ensurePartnerSubscriptionSchema(opts?.db);
      const db = getDb();
      const rows = (await db`
        SELECT tenant_id::text AS tenant_id
          FROM partner_api_subscriptions
         WHERE stripe_subscription_id = ${subscriptionId}
      `) as Array<{ tenant_id: string }>;
      return rows.map((r) => r.tenant_id).filter(isValidUuid);
    },

    findPlgTenantForSubscription: async ({
      subscriptionId,
      customerId,
      allowCustomerFallback,
    }) => {
      const db = getDb();
      if (subscriptionId) {
        const bySub = (await db`
          SELECT id, email
            FROM plg_tenants
           WHERE stripe_subscription_id = ${subscriptionId}
           LIMIT 1
        `) as Array<{ id: string; email: string | null }>;
        if (bySub[0]) {
          return { tenantId: String(bySub[0].id), email: bySub[0].email ?? null };
        }
      }
      if (allowCustomerFallback && customerId) {
        const byCustomer = (await db`
          SELECT id, email
            FROM plg_tenants
           WHERE stripe_customer_id = ${customerId}
             AND (
               stripe_subscription_id IS NULL
               OR stripe_subscription_id = ''
               OR stripe_subscription_id = ${subscriptionId}
             )
           LIMIT 1
        `) as Array<{ id: string; email: string | null }>;
        if (byCustomer[0]) {
          return {
            tenantId: String(byCustomer[0].id),
            email: byCustomer[0].email ?? null,
          };
        }
      }
      return null;
    },

    findHubTenantIdByEmail: async (email) => {
      const trimmed = email.trim();
      if (!trimmed) return null;
      const db = getDb();
      const rows = (await db`
        SELECT tenant_id::text AS tenant_id
          FROM hub_users
         WHERE email_lower = LOWER(${trimmed})
         LIMIT 1
      `) as Array<{ tenant_id: string }>;
      const id = rows[0]?.tenant_id;
      return isValidUuid(id) ? id : null;
    },

    revokeActiveKeysForTenant: async (tenantId) => {
      if (!isValidUuid(tenantId)) return [];
      const db = getDb();
      const rows = (await db`
        UPDATE i3x_api_keys
           SET enabled = false
         WHERE tenant_id = ${tenantId}::uuid
           AND enabled = true
         RETURNING id::text AS id, tenant_id::text AS tenant_id, label
      `) as RevokedKeyRow[];
      return rows;
    },

    markPartnerSubscriptionRevoked: async ({ subscriptionId, status, reason }) => {
      if (!subscriptionId) return;
      await ensurePartnerSubscriptionSchema(opts?.db);
      const db = getDb();
      await db`
        UPDATE partner_api_subscriptions
           SET status = ${status},
               revoked_at = COALESCE(revoked_at, NOW()),
               revocation_reason = COALESCE(revocation_reason, ${reason})
         WHERE stripe_subscription_id = ${subscriptionId}
      `;
    },

    recordAuditEvent: opts?.recordAuditEvent ?? ((ev) => recordAuditEvent(ev)),
  };
}

/**
 * Resolve all tenant UUIDs strictly owned by the cancelled/unpaid subscription
 * and idempotently disable all active `i3x_api_keys` for those tenants ONLY.
 */
export async function revokePartnerKeysForSubscription(
  trigger: PartnerKeyRevocationTrigger,
  deps: PartnerKeyRevocationDeps,
): Promise<PartnerKeyRevocationOutcome> {
  const targetTenantIds = new Set<string>();

  const partnerSubTenants = trigger.subscriptionId
    ? await deps.findPartnerSubscriptionTenantIds(trigger.subscriptionId)
    : [];
  for (const id of partnerSubTenants) {
    if (isValidUuid(id)) targetTenantIds.add(id);
  }

  if (trigger.metadataTenantId && isValidUuid(trigger.metadataTenantId)) {
    targetTenantIds.add(trigger.metadataTenantId);
  }

  // Only fall back to customer-level lookup on `plg_tenants` when this
  // subscription wasn't already bound to a dedicated key-only tenant or explicit
  // subscription metadata tenant_id. That prevents cancelling a standalone
  // partner-api subscription from touching a separate active Hub subscription
  // belonging to the same Stripe customer.
  const allowCustomerFallback =
    partnerSubTenants.length === 0 && !trigger.metadataTenantId;

  const plgTenant = await deps.findPlgTenantForSubscription({
    subscriptionId: trigger.subscriptionId,
    customerId: trigger.customerId,
    allowCustomerFallback,
  });

  if (plgTenant) {
    if (isValidUuid(plgTenant.tenantId)) {
      targetTenantIds.add(plgTenant.tenantId);
    }
    if (plgTenant.email) {
      const hubTenantId = await deps.findHubTenantIdByEmail(plgTenant.email);
      if (hubTenantId && isValidUuid(hubTenantId)) {
        targetTenantIds.add(hubTenantId);
      }
    }
  }

  const tenantIds = [...targetTenantIds];
  if (tenantIds.length === 0) {
    return {
      revoked: false,
      alreadyRevoked: false,
      tenantIds: [],
      revokedKeyIds: [],
      revokedCount: 0,
      reason: "no_matching_tenant",
    };
  }

  const revokedKeyIds: string[] = [];
  for (const tenantId of tenantIds) {
    const revokedRows = await deps.revokeActiveKeysForTenant(tenantId);
    if (revokedRows.length > 0) {
      const ids = revokedRows.map((row) => row.id);
      revokedKeyIds.push(...ids);
      await deps.recordAuditEvent?.({
        tenantId,
        actorType: "system",
        actorId: "stripe.webhook",
        action: "billing.partner_api_keys_revoked",
        resource: trigger.subscriptionId || trigger.customerId || tenantId,
        metadata: {
          subscription_id: trigger.subscriptionId,
          customer_id: trigger.customerId,
          status: trigger.status,
          reason: trigger.reason,
          revoked_key_ids: ids,
          revoked_count: ids.length,
        },
      });
    }
  }

  if (trigger.subscriptionId) {
    await deps.markPartnerSubscriptionRevoked({
      subscriptionId: trigger.subscriptionId,
      status: trigger.status,
      reason: trigger.reason,
    });
  }

  return {
    revoked: revokedKeyIds.length > 0,
    alreadyRevoked: revokedKeyIds.length === 0,
    tenantIds,
    revokedKeyIds,
    revokedCount: revokedKeyIds.length,
    reason: trigger.reason,
  };
}
