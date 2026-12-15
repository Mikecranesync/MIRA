/**
 * Automatic, idempotent, tenant- and key-scoped partner API key revocation plus
 * non-Hub subscription isolation for Stripe `customer.subscription.updated` and
 * `customer.subscription.deleted` webhooks.
 *
 * Trigger events for partner API key revocation:
 *   - `customer.subscription.deleted`
 *   - `customer.subscription.updated` with `status` in
 *     `("canceled", "unpaid", "incomplete_expired")`
 *
 * Exclusions & isolation guarantees:
 *   - `drive-commander-pro` subscriptions never revoke partner API keys and
 *     never churn `plg_tenants` / `hub_users`.
 *   - Standalone `partner-api` subscriptions (`metadata.product === "partner-api"`,
 *     `metadata.mira_plan === "partner-api"`, or bound in `partner_api_subscriptions`)
 *     never churn `plg_tenants`, never expire `hub_users`, and never mark a Hub
 *     tenant `past_due`.
 *   - Hub billing changes require the exact Stripe customer and subscription.
 *     That binding takes precedence over advisory product metadata.
 *   - When `partner_api_subscriptions.api_key_id` is recorded, cancellation
 *     revokes ONLY that specific key (`WHERE id = $1::uuid AND tenant_id = $2::uuid`),
 *     preventing shared-tenant multi-subscription over-revocation.
 */

import { neon } from "@neondatabase/serverless";
import type Stripe from "stripe";
import { recordAuditEvent } from "../lib/audit.js";
import {
  applyBillingSignal,
  billingSignalFromEvent,
  defaultBillingDeps,
  type BillingOutcome,
} from "./billing-status.js";
import {
  hubPlanFromStripeSubscription,
  type HubPlan,
} from "../lib/hub-user-activation.js";
import { isCurrentBillingReceipt, lockBillingEmail, lockBillingSubscription, type BillingReceipt } from "./stripe-events.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const REVOKING_SUBSCRIPTION_STATUSES = new Set<string>([
  "canceled",
  "unpaid",
  "incomplete_expired",
]);

export const NON_HUB_SUBSCRIPTION_PRODUCTS = new Set<string>([
  "partner-api",
  "drive-commander-pro",
]);

export interface PartnerKeyRevocationTrigger {
  eventId: string;
  eventType: "customer.subscription.deleted" | "customer.subscription.updated";
  subscriptionId: string;
  customerId: string;
  metadataTenantId: string | null;
  product: string | null;
  miraPlan: string | null;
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
  apiKeyId?: string | null;
}

export interface PartnerSubscriptionLookupRow {
  tenantId: string;
  apiKeyId: string | null;
}

type HubKeyRevocationScope = BillingReceipt & { billingTenantId: string; email: string; customerId: string };

export interface PartnerKeyRevocationDeps {
  findPartnerSubscriptionsBySubId: (
    subscriptionId: string,
  ) => Promise<PartnerSubscriptionLookupRow[]>;
  hasOtherActivePartnerSubscription: (
    tenantId: string,
    excludeSubscriptionId: string,
  ) => Promise<boolean>;
  findPlgTenantForSubscription: (params: {
    subscriptionId: string;
    customerId: string;
    allowCustomerFallback: boolean;
  }) => Promise<{ tenantId: string; email: string | null } | null>;
  findHubTenantIdByEmail: (email: string) => Promise<string | null>;
  revokeActiveKeyById: (keyId: string, tenantId: string) => Promise<RevokedKeyRow[]>;
  revokeActiveKeysForTenant: (
    tenantId: string,
    excludeSubscriptionId?: string,
  ) => Promise<RevokedKeyRow[]>;
  revokeActiveHubKeysForTenant: (tenantId: string, scope: HubKeyRevocationScope) => Promise<RevokedKeyRow[]>;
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

function sql() {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) throw new Error("NEON_DATABASE_URL not set");
  return neon(url);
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
 * Pure: returns true when subscription metadata identifies a standalone non-Hub
 * product (`partner-api` or `drive-commander-pro`) whose cancellation/updates
 * must NEVER churn `plg_tenants` or expire `hub_users`.
 */
export function isNonHubSubscriptionProduct(
  metadata: Record<string, string | undefined> | null | undefined,
): boolean {
  const product = (metadata?.product ?? "").trim().toLowerCase();
  const miraPlan = (metadata?.mira_plan ?? "").trim().toLowerCase();
  return NON_HUB_SUBSCRIPTION_PRODUCTS.has(product) || miraPlan === "partner-api";
}

/**
 * Pure: inspect a Stripe webhook event and determine whether partner API keys
 * should be revoked. Returns null when no revocation is warranted (including
 * non-terminal statuses and `drive-commander-pro` subscriptions).
 */
export function shouldRevokePartnerKeysForEvent(
  event: Pick<Stripe.Event, "id" | "type" | "data">,
  boundProduct?: "hub" | "partner-api" | "drive-commander-pro",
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

  const product = boundProduct ?? ((sub.metadata?.product ?? "").trim().toLowerCase() || null);
  const miraPlan = boundProduct ? null : (sub.metadata?.mira_plan ?? "").trim().toLowerCase() || null;

  // Drive Commander Pro is an isolated consumer SKU; it never owns or revokes
  // Partner API / i3X keys.
  if (product === "drive-commander-pro") {
    return null;
  }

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
  const metadataTenantId = !boundProduct && isValidUuid(rawMetaTenant) ? rawMetaTenant : null;

  const effectiveStatus = status || "canceled";
  const reason =
    event.type === "customer.subscription.deleted"
      ? "customer.subscription.deleted"
      : `customer.subscription.updated:${effectiveStatus}`;

  return {
    eventId: event.id,
    eventType: event.type,
    subscriptionId,
    customerId,
    metadataTenantId,
    product,
    miraPlan,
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
      api_key_id             UUID,
      status                 TEXT NOT NULL DEFAULT 'active',
      created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at             TIMESTAMPTZ,
      revocation_reason      TEXT
    )`;
  await db`
    ALTER TABLE partner_api_subscriptions
      ADD COLUMN IF NOT EXISTS api_key_id UUID`;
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
 * Idempotently record the Stripe subscription -> tenant_id (+ minted api_key_id)
 * binding when a partner API key is provisioned on `checkout.session.completed`.
 */
export async function bindPartnerApiSubscription(
  binding: PartnerApiSubscriptionBinding,
  sqlOverride?: SqlTag,
): Promise<boolean> {
  const subId = binding.stripeSubscriptionId.trim();
  if (!subId || !isValidUuid(binding.tenantId)) return false;

  const apiKeyId = isValidUuid(binding.apiKeyId) ? binding.apiKeyId.trim() : null;

  await ensurePartnerSubscriptionSchema(sqlOverride);
  const db = sqlOverride ?? sql();
  const rows = (await db`
    INSERT INTO partner_api_subscriptions
      (stripe_subscription_id, stripe_customer_id, checkout_session_id, tenant_id, key_label, api_key_id, status)
    VALUES
      (${subId}, ${binding.stripeCustomerId.trim()}, ${binding.checkoutSessionId.trim()},
       ${binding.tenantId}::uuid, ${binding.keyLabel}, ${apiKeyId}::uuid, 'active')
    ON CONFLICT (stripe_subscription_id) DO UPDATE
      SET api_key_id = COALESCE(partner_api_subscriptions.api_key_id, EXCLUDED.api_key_id)
    RETURNING stripe_subscription_id
  `) as Array<{ stripe_subscription_id: string }>;

  return rows.length > 0;
}

/**
 * Look up an existing `partner_api_subscriptions` binding by `checkout_session_id`
 * so duplicate Stripe deliveries are deduped per checkout session without
 * blocking cancel -> resubscribe on the same `metadata.tenant_id`.
 */
export async function findPartnerSubscriptionByCheckoutSession(
  checkoutSessionId: string,
  sqlOverride?: SqlTag,
): Promise<{ stripeSubscriptionId: string; apiKeyId: string | null } | null> {
  const trimmed = checkoutSessionId.trim();
  if (!trimmed) return null;
  await ensurePartnerSubscriptionSchema(sqlOverride);
  const db = sqlOverride ?? sql();
  const rows = (await db`
    SELECT stripe_subscription_id, api_key_id::text AS api_key_id
      FROM partner_api_subscriptions
     WHERE checkout_session_id = ${trimmed}
     LIMIT 1
  `) as Array<{ stripe_subscription_id: string; api_key_id: string | null }>;
  const row = rows[0];
  if (!row) return null;
  return {
    stripeSubscriptionId: row.stripe_subscription_id,
    apiKeyId: row.api_key_id ?? null,
  };
}

/**
 * Return true if `subscriptionId` is recorded in `partner_api_subscriptions`.
 * Allows `server.ts` to identify standalone partner-api subscriptions even when
 * Stripe Payment Link subscriptions omit `metadata.product`.
 */
export async function isBoundPartnerApiSubscription(
  subscriptionId: string,
  sqlOverride?: SqlTag,
): Promise<boolean> {
  const trimmed = subscriptionId.trim();
  if (!trimmed) return false;
  await ensurePartnerSubscriptionSchema(sqlOverride);
  const db = sqlOverride ?? sql();
  const rows = (await db`
    SELECT 1 AS found
      FROM partner_api_subscriptions
     WHERE stripe_subscription_id = ${trimmed}
     LIMIT 1
  `) as Array<{ found: number }>;
  return rows.length > 0;
}

/** Production NeonDB-backed deps for `revokePartnerKeysForSubscription`. */
export function defaultPartnerKeyRevocationDeps(opts?: {
  db?: SqlTag;
  recordAuditEvent?: PartnerKeyRevocationDeps["recordAuditEvent"];
}): PartnerKeyRevocationDeps {
  const getDb = () => opts?.db ?? sql();
  return {
    findPartnerSubscriptionsBySubId: async (subscriptionId) => {
      if (!subscriptionId) return [];
      await ensurePartnerSubscriptionSchema(opts?.db);
      const db = getDb();
      const rows = (await db`
        SELECT tenant_id::text AS tenant_id, api_key_id::text AS api_key_id
          FROM partner_api_subscriptions
         WHERE stripe_subscription_id = ${subscriptionId}
      `) as Array<{ tenant_id: string; api_key_id: string | null }>;
      return rows
        .filter((r) => isValidUuid(r.tenant_id))
        .map((r) => ({
          tenantId: r.tenant_id,
          apiKeyId: isValidUuid(r.api_key_id) ? r.api_key_id : null,
        }));
    },

    hasOtherActivePartnerSubscription: async (tenantId, excludeSubscriptionId) => {
      if (!isValidUuid(tenantId)) return false;
      await ensurePartnerSubscriptionSchema(opts?.db);
      const db = getDb();
      const rows = (await db`
        SELECT 1 AS found
          FROM partner_api_subscriptions
         WHERE tenant_id = ${tenantId}::uuid
           AND stripe_subscription_id <> ${excludeSubscriptionId}
           AND status = 'active'
         LIMIT 1
      `) as Array<{ found: number }>;
      return rows.length > 0;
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
      if (allowCustomerFallback && customerId && subscriptionId) {
        const byCustomer = (await db`
          SELECT id, email
            FROM plg_tenants
           WHERE stripe_customer_id = ${customerId}
             AND stripe_subscription_id = ${subscriptionId}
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

    revokeActiveKeyById: async (keyId, tenantId) => {
      if (!isValidUuid(keyId) || !isValidUuid(tenantId)) return [];
      const db = getDb();
      const rows = (await db`
        UPDATE i3x_api_keys
           SET enabled = false
         WHERE id = ${keyId}::uuid
           AND tenant_id = ${tenantId}::uuid
           AND enabled = true
         RETURNING id::text AS id, tenant_id::text AS tenant_id, label
      `) as RevokedKeyRow[];
      return rows;
    },

    revokeActiveKeysForTenant: async (tenantId, excludeSubscriptionId = "") => {
      if (!isValidUuid(tenantId)) return [];
      await ensurePartnerSubscriptionSchema(opts?.db);
      const db = getDb();
      const rows = (await db`
        UPDATE i3x_api_keys
           SET enabled = false
         WHERE tenant_id = ${tenantId}::uuid
           AND enabled = true
           AND NOT EXISTS (
             SELECT 1
               FROM partner_api_subscriptions pas
              WHERE pas.api_key_id = i3x_api_keys.id
                AND pas.status = 'active'
                AND pas.stripe_subscription_id <> ${excludeSubscriptionId}
           )
         RETURNING id::text AS id, tenant_id::text AS tenant_id, label
      `) as RevokedKeyRow[];
      return rows;
    },

    revokeActiveHubKeysForTenant: async (tenantId, scope) => {
      if (!isValidUuid(tenantId) || !scope.eventId || !scope.email || !scope.customerId) return [];
      await ensurePartnerSubscriptionSchema(opts?.db);
      const runner = getDb();
      if (!("transaction" in runner) || typeof runner.transaction !== "function") {
        throw new Error("Hub key revocation requires a transactional SQL runner");
      }
      const db = runner as ReturnType<typeof sql>;
      // Separate lock statements let READ COMMITTED see a paid receipt that won the lock first.
      const [, , rows] = await db.transaction([lockBillingEmail(db, scope.email), lockBillingSubscription(db, scope.subscriptionId), db`
        UPDATE i3x_api_keys k
           SET enabled = false
         WHERE k.tenant_id = ${tenantId}::uuid AND k.enabled = true
           AND (${isCurrentBillingReceipt(db, scope, "revoke")})
           AND EXISTS (
             SELECT 1 FROM plg_tenants t
              WHERE t.id = ${scope.billingTenantId} AND LOWER(t.email) = LOWER(${scope.email})
                AND t.stripe_customer_id = ${scope.customerId} AND t.stripe_subscription_id = ${scope.subscriptionId}
                AND t.tier IN ('active', 'churned')
                AND (t.id::text = k.tenant_id::text OR EXISTS (
                  SELECT 1 FROM hub_users u WHERE u.email_lower = LOWER(t.email) AND u.tenant_id::text = k.tenant_id::text
                ))
           )
           AND NOT EXISTS (
             SELECT 1 FROM partner_api_subscriptions pas
              WHERE pas.stripe_subscription_id = ${scope.subscriptionId}
                 OR (pas.api_key_id = k.id AND pas.status = 'active')
           )
         RETURNING k.id::text AS id, k.tenant_id::text AS tenant_id, k.label
      `], { isolationLevel: "ReadCommitted" });
      return rows as RevokedKeyRow[];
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
 * Resolve the exact key(s) or tenant UUIDs strictly owned by the cancelled or
 * unpaid subscription and idempotently disable ONLY those active `i3x_api_keys`.
 */
export async function revokePartnerKeysForSubscription(
  trigger: PartnerKeyRevocationTrigger,
  deps: PartnerKeyRevocationDeps,
): Promise<PartnerKeyRevocationOutcome> {
  const partnerSubRows = trigger.subscriptionId
    ? await deps.findPartnerSubscriptionsBySubId(trigger.subscriptionId)
    : [];

  const revokedKeyIds: string[] = [];
  const touchedTenants = new Set<string>();

  // audit_events.tenant_id references plg_tenants, while i3x_api_keys uses
  // the Hub workspace UUID. Keep the two identities distinct in the record.
  let billingTenantId: string | undefined;
  const auditRevocation = async (tenantId: string, rows: RevokedKeyRow[]) => {
    if (rows.length === 0) return;
    const ids = rows.map((r) => r.id);
    revokedKeyIds.push(...ids);
    await deps.recordAuditEvent?.({
      tenantId: billingTenantId ?? tenantId,
      actorType: "system",
      actorId: "stripe.webhook",
      action: "billing.partner_api_keys_revoked",
      resource: trigger.subscriptionId || trigger.customerId || tenantId,
      metadata: {
        subscription_id: trigger.subscriptionId,
        customer_id: trigger.customerId,
        status: trigger.status,
        reason: trigger.reason,
        key_tenant_id: tenantId,
        revoked_key_ids: ids,
        revoked_count: ids.length,
      },
    });
  };

  // Path A: Subscription is explicitly bound in `partner_api_subscriptions`.
  // Scope revocation strictly to `api_key_id` when recorded (preserving any
  // sibling subscription or Hub keys sharing the same tenant_id). For legacy
  // rows with NULL `api_key_id`, only fall back to tenant-wide revocation when
  // no other active partner subscription exists for that tenant.
  if (partnerSubRows.length > 0) {
    for (const row of partnerSubRows) {
      if (!isValidUuid(row.tenantId)) continue;
      touchedTenants.add(row.tenantId);
      if (row.apiKeyId && isValidUuid(row.apiKeyId)) {
        const revokedRows = await deps.revokeActiveKeyById(row.apiKeyId, row.tenantId);
        await auditRevocation(row.tenantId, revokedRows);
      } else {
        const hasOtherActive = await deps.hasOtherActivePartnerSubscription(
          row.tenantId,
          trigger.subscriptionId,
        );
        if (!hasOtherActive) {
          const revokedRows = await deps.revokeActiveKeysForTenant(
            row.tenantId,
            trigger.subscriptionId,
          );
          await auditRevocation(row.tenantId, revokedRows);
        }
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
      tenantIds: [...touchedTenants],
      revokedKeyIds,
      revokedCount: revokedKeyIds.length,
      reason: trigger.reason,
    };
  }

  // Path B: Standalone partner-api metadata without a binding row — never fall
  // back to Hub `plg_tenants` via customer ID.
  const isStandalonePartnerApi =
    trigger.product === "partner-api" || trigger.miraPlan === "partner-api";

  const targetTenantIds = new Set<string>();
  let hubScope: HubKeyRevocationScope | undefined;
  if (isStandalonePartnerApi && trigger.metadataTenantId && isValidUuid(trigger.metadataTenantId)) {
    targetTenantIds.add(trigger.metadataTenantId);
  }

  if (!isStandalonePartnerApi) {
    const allowCustomerFallback = !trigger.metadataTenantId;
    const plgTenant = await deps.findPlgTenantForSubscription({
      subscriptionId: trigger.subscriptionId,
      customerId: trigger.customerId,
      allowCustomerFallback,
    });

    if (plgTenant) {
      billingTenantId = plgTenant.tenantId;
      if (isValidUuid(plgTenant.tenantId)) {
        targetTenantIds.add(plgTenant.tenantId);
      }
      if (plgTenant.email) {
        hubScope = {
          eventId: trigger.eventId,
          subscriptionId: trigger.subscriptionId,
          billingTenantId: plgTenant.tenantId,
          customerId: trigger.customerId,
          email: plgTenant.email,
        };
        const hubTenantId = await deps.findHubTenantIdByEmail(plgTenant.email);
        if (hubTenantId && isValidUuid(hubTenantId)) {
          targetTenantIds.add(hubTenantId);
        }
      }
    }
  }

  const tenantIds = [...targetTenantIds];
  if (tenantIds.length === 0 || (!isStandalonePartnerApi && !hubScope)) {
    return {
      revoked: false,
      alreadyRevoked: false,
      tenantIds: [],
      revokedKeyIds: [],
      revokedCount: 0,
      reason: "no_matching_tenant",
    };
  }

  for (const tenantId of tenantIds) {
    if (isStandalonePartnerApi) {
      const hasOtherActive = await deps.hasOtherActivePartnerSubscription(
        tenantId,
        trigger.subscriptionId,
      );
      if (hasOtherActive) continue;
    }
    const revokedRows = hubScope
      ? await deps.revokeActiveHubKeysForTenant(tenantId, hubScope)
      : await deps.revokeActiveKeysForTenant(tenantId, trigger.subscriptionId);
    await auditRevocation(tenantId, revokedRows);
  }

  if (isStandalonePartnerApi && trigger.subscriptionId) {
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

// ---------------------------------------------------------------------------
// Webhook Orchestrators used directly by `mira-web/src/server.ts`
// ---------------------------------------------------------------------------

export interface SubscriptionWebhookTenantRecord {
  id: string;
  email: string;
  tier: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
}

export interface SubscriptionUpdatedWebhookDeps {
  isBoundPartnerApiSubscription: (subscriptionId: string) => Promise<boolean>;
  findTenantByStripeCustomerId: (
    customerId: string,
    subscriptionId: string,
  ) => Promise<SubscriptionWebhookTenantRecord | null>;
  applyBillingSignal: typeof applyBillingSignal;
  billingDeps: () => ReturnType<typeof defaultBillingDeps>;
  revocationDeps: () => PartnerKeyRevocationDeps;
  syncHubUserPlanByEmail?: (email: string, plan: HubPlan, tenantId: string, customerId: string) => Promise<{ matched: number; stale?: boolean }>;
  churnHubCheckout: (tenantId: string, email: string) => Promise<void>;
  expireHubUserByEmail?: (email: string, tenantId: string) => Promise<{ matched: number }>;
  markHubProvisioningDoneByEmail?: (
    email: string,
    kind: "activate" | "expire",
    eventId: string,
  ) => Promise<unknown>;
  recordPendingHubProvisioning?: (params: {
    stripeEventId: string;
    email: string;
    tenantId: string | null;
    kind: "activate" | "expire";
    plan?: HubPlan;
    lastError: string;
  }) => Promise<unknown>;
  env?: Record<string, string | undefined>;
}

export interface SubscriptionDeletedWebhookDeps {
  isBoundPartnerApiSubscription: (subscriptionId: string) => Promise<boolean>;
  findTenantByStripeCustomerId: (
    customerId: string,
    subscriptionId: string,
  ) => Promise<SubscriptionWebhookTenantRecord | null>;
  updateTenantTier: (tenantId: string, tier: string, email: string) => Promise<void>;
  recordAuditEvent: (ev: {
    tenantId: string;
    actorType: "system";
    actorId: string;
    action: string;
    resource?: string;
    metadata?: Record<string, unknown>;
  }) => Promise<unknown>;
  expireHubUserByEmail: (email: string, tenantId: string) => Promise<{ matched: number }>;
  markHubProvisioningDoneByEmail: (
    email: string,
    kind: "activate" | "expire",
    eventId: string,
  ) => Promise<unknown>;
  recordPendingHubProvisioning: (params: {
    stripeEventId: string;
    email: string;
    tenantId: string | null;
    kind: "activate" | "expire";
    lastError: string;
  }) => Promise<unknown>;
  revocationDeps: () => PartnerKeyRevocationDeps;
}

export function hubTenantMatchesSubscription(
  tenant: SubscriptionWebhookTenantRecord | null,
  subscriptionId: string,
  customerId: string,
): tenant is SubscriptionWebhookTenantRecord & { tier: "active" | "churned" } {
  return !!subscriptionId && !!customerId && tenant?.stripe_subscription_id === subscriptionId &&
    tenant.stripe_customer_id === customerId && (tenant.tier === "active" || tenant.tier === "churned");
}

/** Classify a Stripe event by a stored product binding before consulting metadata. */
async function resolveSubscriptionBinding(
  sub: { id?: string | null; customer?: string | { id?: string | null } | null; metadata?: Record<string, string | undefined> | null },
  deps: Pick<SubscriptionUpdatedWebhookDeps, "isBoundPartnerApiSubscription" | "findTenantByStripeCustomerId">,
) {
  const subscriptionId = (sub.id ?? "").trim();
  const customerId = extractCustomerId(sub.customer);
  const partnerBound = !!subscriptionId && await deps.isBoundPartnerApiSubscription(subscriptionId);
  const tenant = !partnerBound && subscriptionId && customerId
    ? await deps.findTenantByStripeCustomerId(customerId, subscriptionId)
    : null;
  const hubTenant = hubTenantMatchesSubscription(tenant, subscriptionId, customerId) ? tenant : null;
  const driveCommanderBound = !hubTenant && tenant?.tier === "drive_commander_pro" &&
    tenant.stripe_subscription_id === subscriptionId && tenant.stripe_customer_id === customerId;
  const product = partnerBound ? "partner-api" : hubTenant ? "hub" : driveCommanderBound ? "drive-commander-pro" : undefined;
  const isNonHub = product === "partner-api" || product === "drive-commander-pro" ||
    (!hubTenant && isNonHubSubscriptionProduct(sub.metadata));
  return { subscriptionId, customerId, hubTenant, isNonHub, product } as const;
}

/**
 * Synchronize a subscription update or the refreshed subscription for its
 * latest paid invoice. Keep the original event identity for idempotence.
 *
 * - Isolates standalone `partner-api` and `drive-commander-pro` subscriptions from
 *   Hub `plg_tenants.billing_status` and `hub_users.plan`.
 * - Synchronizes a verified paid Hub plan. Terminal statuses (`canceled`,
 *   `unpaid`, `incomplete_expired`) churn Web access and expire Hub access.
 * - Revokes Partner API keys on terminal statuses (`canceled`, `unpaid`,
 *   `incomplete_expired`).
 */
export async function handleSubscriptionUpdatedWebhook(
  event: Stripe.Event,
  deps: SubscriptionUpdatedWebhookDeps,
  paidSnapshot?: Stripe.Subscription,
): Promise<{
  skippedHubBilling: boolean;
  billingOutcome: BillingOutcome | null;
  revocationOutcome: PartnerKeyRevocationOutcome | null;
  planSyncOutcome: { action: "synced" | "expired" | "queued" | "error" | "none"; plan?: HubPlan; matched?: number };
}> {
  const sub = (paidSnapshot ?? event.data.object) as {
    id?: string | null;
    status?: string | null;
    customer?: string | { id?: string | null } | null;
    metadata?: Record<string, string | undefined> | null;
    items?: { data?: Array<{ price?: { id?: string | null } | string | null }> } | null;
  };
  const { customerId, hubTenant: matchedHubTenant, isNonHub, product } = await resolveSubscriptionBinding(sub, deps);

  let planSyncOutcome: {
    action: "synced" | "expired" | "queued" | "error" | "none";
    plan?: HubPlan;
    matched?: number;
  } = { action: "none" };
  if (!isNonHub && matchedHubTenant?.email) {
    const subStatus = (sub.status ?? "").trim().toLowerCase();
    if (REVOKING_SUBSCRIPTION_STATUSES.has(subStatus)) {
      if (deps.expireHubUserByEmail) {
        try {
          await deps.churnHubCheckout(matchedHubTenant.id, matchedHubTenant.email);
          const res = await deps.expireHubUserByEmail(matchedHubTenant.email, matchedHubTenant.id);
          if (res.matched > 0) {
            planSyncOutcome = { action: "expired", matched: res.matched };
            await deps.markHubProvisioningDoneByEmail?.(matchedHubTenant.email, "expire", event.id).catch(() => {});
          } else if (deps.recordPendingHubProvisioning) {
            await deps.recordPendingHubProvisioning({
              stripeEventId: event.id,
              email: matchedHubTenant.email,
              tenantId: matchedHubTenant.id,
              kind: "expire",
              lastError: "matched=0 on customer.subscription.updated terminal status",
            });
            planSyncOutcome = { action: "queued", matched: 0 };
          } else {
            planSyncOutcome = { action: "expired", matched: 0 };
          }
        } catch (err) {
          console.error("[stripe-webhook] Hub expiry failed on subscription.updated:", err);
          await deps.recordPendingHubProvisioning?.({
            stripeEventId: event.id,
            email: matchedHubTenant.email,
            tenantId: matchedHubTenant.id,
            kind: "expire",
            lastError: err instanceof Error ? err.message : String(err),
          }).catch(() => {});
          planSyncOutcome = { action: "error" };
        }
      }
    } else if (subStatus === "active" || subStatus === "trialing") {
      const nextPlan = hubPlanFromStripeSubscription(sub, deps.env);
      if (nextPlan && deps.syncHubUserPlanByEmail) {
        try {
          const res = await deps.syncHubUserPlanByEmail(matchedHubTenant.email, nextPlan, matchedHubTenant.id, customerId);
          if (res.stale) {
            planSyncOutcome = { action: "none" };
          } else if (res.matched === 0 && deps.recordPendingHubProvisioning) {
            // A plan change may arrive after payment but before verified signup.
            await deps.recordPendingHubProvisioning({
              stripeEventId: event.id,
              email: matchedHubTenant.email,
              tenantId: matchedHubTenant.id,
              kind: "activate",
              plan: nextPlan,
              lastError: "hub_user_not_found",
            });
            planSyncOutcome = { action: "queued", plan: nextPlan, matched: 0 };
          } else {
            await deps.markHubProvisioningDoneByEmail?.(matchedHubTenant.email, "activate", event.id);
            planSyncOutcome = { action: "synced", plan: nextPlan, matched: res.matched };
          }
        } catch (err) {
          console.error("[stripe-webhook] Hub plan sync failed on subscription.updated:", err);
          planSyncOutcome = { action: "error", plan: nextPlan };
        }
      }
    }
  }

  let revocationOutcome: PartnerKeyRevocationOutcome | null = null;
  const revocationTrigger = shouldRevokePartnerKeysForEvent(event, product);
  if (revocationTrigger) {
    revocationOutcome = await revokePartnerKeysForSubscription(
      revocationTrigger,
      deps.revocationDeps(),
    );
  }

  const signal = billingSignalFromEvent(event);
  const billingOutcome = matchedHubTenant && signal?.customerId === customerId ? await deps.applyBillingSignal(signal, {
    ...deps.billingDeps(),
    findTenantIdByCustomer: async () => matchedHubTenant.id,
  }) : null;
  return {
    skippedHubBilling: isNonHub,
    billingOutcome,
    revocationOutcome,
    planSyncOutcome,
  };
}

/**
 * Webhook handler for `customer.subscription.deleted` used directly by `server.ts`.
 *
 * Skips Hub `plg_tenants` churn and `hub_users` expiry for standalone
 * `partner-api` and `drive-commander-pro` subscriptions, enforces exact
 * `stripe_subscription_id` matching on customer-ID fallback, and triggers
 * scoped partner API key revocation.
 */
export async function handleSubscriptionDeletedWebhook(
  event: Stripe.Event,
  deps: SubscriptionDeletedWebhookDeps,
): Promise<{
  skippedHubChurn: boolean;
  churnedTenantId: string | null;
  churnedTenantEmail: string | null;
  revocationOutcome: PartnerKeyRevocationOutcome | null;
}> {
  const sub = event.data.object as {
    id?: string | null;
    customer?: string | { id?: string | null } | null;
    metadata?: Record<string, string | undefined> | null;
  };
  const { hubTenant, isNonHub, product, subscriptionId } = await resolveSubscriptionBinding(sub, deps);

  let churnedTenantId: string | null = null;
  let churnedTenantEmail: string | null = null;
  let expiryFailed = false;

  if (!isNonHub) {
    const tenant = hubTenant;
    if (tenant) {
      await deps.updateTenantTier(tenant.id, "churned", tenant.email);
      churnedTenantId = tenant.id;
      churnedTenantEmail = tenant.email;
      console.log("[stripe-webhook] Tenant churned:", tenant.id);
      void deps.recordAuditEvent({
        tenantId: tenant.id,
        actorType: "system",
        actorId: "stripe.webhook",
        action: "tenant.churned",
        resource: subscriptionId,
        metadata: { matched_via: "customer_id" },
      });
    }

    // Mirror churn into mira-hub so middleware redirects them to /upgrade.
    if (churnedTenantEmail && churnedTenantId) {
      try {
        const result = await deps.expireHubUserByEmail(churnedTenantEmail, churnedTenantId);
        console.log(
          "[stripe-webhook] Hub user expired: matched=%d email=%s",
          result.matched,
          churnedTenantEmail,
        );
        if (result.matched > 0) {
          await deps.markHubProvisioningDoneByEmail(churnedTenantEmail, "expire", event.id);
        } else {
          await deps.recordPendingHubProvisioning({
            stripeEventId: event.id,
            email: churnedTenantEmail,
            tenantId: churnedTenantId,
            kind: "expire",
            lastError: "hub_user_not_found",
          });
        }
      } catch (err) {
        expiryFailed = true;
        console.error("[stripe-webhook] Hub user expiry failed:", err);
        try {
          await deps.recordPendingHubProvisioning({
            stripeEventId: event.id,
            email: churnedTenantEmail,
            tenantId: churnedTenantId,
            kind: "expire",
            lastError: err instanceof Error ? err.message : String(err),
          });
        } catch (queueErr) {
          console.error("[stripe-webhook] Failed to queue Hub retry:", queueErr);
        }
      }
    }
  }

  let revocationOutcome: PartnerKeyRevocationOutcome | null = null;
  const revocationTrigger = shouldRevokePartnerKeysForEvent(event, product);
  if (revocationTrigger) {
    revocationOutcome = await revokePartnerKeysForSubscription(
      revocationTrigger,
      deps.revocationDeps(),
    );
  }

  // Always run partner revocation before asking Stripe to retry a failed expiry.
  if (expiryFailed) throw new Error("Hub expiry needs a retry");
  return {
    skippedHubChurn: isNonHub,
    churnedTenantId,
    churnedTenantEmail,
    revocationOutcome,
  };
}
