/**
 * End-to-end commercial lifecycle & billing revocation test (zero live Stripe,
 * zero live Postgres, zero global `mock.module` pollution):
 *
 * Exercises the REAL SQL statements in `insertApiKeyIdempotentWithDb`,
 * `bindPartnerApiSubscription`, `isBoundPartnerApiSubscription`,
 * `defaultPartnerKeyRevocationDeps`, `handleSubscriptionUpdatedWebhook`, and
 * `handleSubscriptionDeletedWebhook` against an injected in-memory relational
 * SQL runner (`SqlTag`).
 *
 * Regression coverage includes all adversarial review findings:
 * - P0-2: Cancelling standalone `partner-api` (or `drive-commander-pro`) sub
 *   never churns `plg_tenants`, never marks Hub `past_due`, and never expires
 *   `hub_users`, and customer-ID fallback requires exact subscription match.
 * - P1-2: `drive-commander-pro` never revokes partner API keys; `api_key_id`
 *   exact-key revocation prevents shared-tenant multi-sub over-revocation.
 * - P1-3: Cancel -> resubscribe on the same `metadata.tenant_id` mints a fresh
 *   active key instead of being locked out by the old revoked row.
 * - P1-4: `session.metadata.product === "partner-api"` routes directly when
 *   `line_items` is absent, and transient Stripe line-item fetch failures
 *   rethrow so Stripe retries cleanly instead of silently misrouting to Hub.
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type Stripe from "stripe";
import {
  bindPartnerApiSubscription,
  defaultPartnerKeyRevocationDeps,
  handleSubscriptionDeletedWebhook,
  handleSubscriptionUpdatedWebhook,
  isBoundPartnerApiSubscription,
  resetPartnerSubscriptionSchemaCache,
  revokePartnerKeysForSubscription,
  shouldRevokePartnerKeysForEvent,
  type SqlTag,
} from "../../capabilities/partner-key-revocation.js";
import { applyBillingSignal, type BillingStatus } from "../../capabilities/billing-status.js";
import {
  deterministicSessionTenantId,
  handleSpecialProductCheckout,
  hashPartnerKey,
  insertApiKeyIdempotentWithDb,
  type CheckoutSessionLike,
} from "../../capabilities/stripe-product-routing.js";
import { isMiraCheckoutPlan, miraCheckoutPriceId } from "../../capabilities/checkout-gate.js";

// ---------------------------------------------------------------------------
// In-memory relational simulator (pure injected SqlTag, zero module mocking)
// ---------------------------------------------------------------------------

interface ApiKeyRow {
  id: string;
  tenant_id: string;
  key_hash: string;
  label: string;
  enabled: boolean;
}

interface PartnerSubRow {
  stripe_subscription_id: string;
  stripe_customer_id: string;
  checkout_session_id: string;
  tenant_id: string;
  key_label: string;
  api_key_id: string | null;
  status: string;
  revoked_at: string | null;
  revocation_reason: string | null;
}

interface PlgTenantRow {
  id: string;
  email: string;
  tier: string;
  billing_status: BillingStatus;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
}

interface HubUserRow {
  email_lower: string;
  tenant_id: string;
  status: "approved" | "expired";
}

interface AuditRow {
  tenant_id: string;
  actor_id: string;
  actor_type: string;
  action: string;
  resource: string | null;
  metadata: string | null;
}

const dbState = {
  apiKeys: [] as ApiKeyRow[],
  partnerSubs: [] as PartnerSubRow[],
  plgTenants: [] as PlgTenantRow[],
  hubUsers: [] as HubUserRow[],
  auditEvents: [] as AuditRow[],
  nextKeySeq: 1,
};

function resetDbState() {
  dbState.apiKeys = [];
  dbState.partnerSubs = [];
  dbState.plgTenants = [];
  dbState.hubUsers = [];
  dbState.auditEvents = [];
  dbState.nextKeySeq = 1;
}

const fakeDb: SqlTag = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const sql = strings.join("?").replace(/\s+/g, " ").trim();

  if (
    sql.startsWith("CREATE TABLE IF NOT EXISTS partner_api_subscriptions") ||
    sql.startsWith("ALTER TABLE partner_api_subscriptions") ||
    sql.startsWith("CREATE INDEX IF NOT EXISTS idx_partner_api_subs_")
  ) {
    return [];
  }

  if (sql.includes("FROM partner_api_subscriptions WHERE checkout_session_id =")) {
    const [sessionId] = values as [string];
    const match = dbState.partnerSubs.find((s) => s.checkout_session_id === sessionId);
    return match
      ? [{ stripe_subscription_id: match.stripe_subscription_id, api_key_id: match.api_key_id }]
      : [];
  }

  if (sql.includes("SELECT 1 AS found FROM partner_api_subscriptions WHERE stripe_subscription_id =")) {
    const [subId] = values as [string];
    return dbState.partnerSubs.some((s) => s.stripe_subscription_id === subId)
      ? [{ found: 1 }]
      : [];
  }

  if (sql.includes("SELECT 1 AS found FROM partner_api_subscriptions WHERE tenant_id =")) {
    const [tenantId, excludeSubId] = values as [string, string];
    const found = dbState.partnerSubs.some(
      (s) =>
        s.tenant_id === tenantId &&
        s.stripe_subscription_id !== excludeSubId &&
        s.status === "active",
    );
    return found ? [{ found: 1 }] : [];
  }

  if (sql.includes("SELECT id FROM i3x_api_keys WHERE tenant_id =")) {
    const [tenantId, label] = values as [string, string];
    const requireEnabled = sql.includes("AND enabled = true");
    const found = dbState.apiKeys.find(
      (k) =>
        k.tenant_id === tenantId &&
        k.label === label &&
        (!requireEnabled || k.enabled),
    );
    return found ? [{ id: found.id }] : [];
  }

  if (sql.includes("INSERT INTO i3x_api_keys")) {
    const [tenantId, keyHash, label] = values as [string, string, string];
    const id = `00000000-0000-4000-8000-${String(dbState.nextKeySeq++).padStart(12, "0")}`;
    dbState.apiKeys.push({ id, tenant_id: tenantId, key_hash: keyHash, label, enabled: true });
    return [{ id }];
  }

  if (sql.includes("INSERT INTO partner_api_subscriptions")) {
    const [subId, cusId, sessionId, tenantId, keyLabel, apiKeyId] = values as [
      string,
      string,
      string,
      string,
      string,
      string | null,
    ];
    const existing = dbState.partnerSubs.find((s) => s.stripe_subscription_id === subId);
    if (existing) {
      existing.api_key_id ??= apiKeyId ?? null;
      return [{ stripe_subscription_id: subId }];
    }
    dbState.partnerSubs.push({
      stripe_subscription_id: subId,
      stripe_customer_id: cusId,
      checkout_session_id: sessionId,
      tenant_id: tenantId,
      key_label: keyLabel,
      api_key_id: apiKeyId ?? null,
      status: "active",
      revoked_at: null,
      revocation_reason: null,
    });
    return [{ stripe_subscription_id: subId }];
  }

  if (sql.includes("SELECT tenant_id::text AS tenant_id, api_key_id::text AS api_key_id FROM partner_api_subscriptions")) {
    const [subId] = values as [string];
    return dbState.partnerSubs
      .filter((s) => s.stripe_subscription_id === subId)
      .map((s) => ({ tenant_id: s.tenant_id, api_key_id: s.api_key_id }));
  }

  if (sql.includes("FROM plg_tenants WHERE stripe_subscription_id =")) {
    const [subId] = values as [string];
    const match = dbState.plgTenants.find((t) => t.stripe_subscription_id === subId);
    return match ? [{ id: match.id, email: match.email }] : [];
  }

  if (sql.includes("FROM plg_tenants WHERE stripe_customer_id =")) {
    const [cusId, subId] = values as [string, string];
    const match = dbState.plgTenants.find(
      (t) =>
        t.stripe_customer_id === cusId &&
        t.stripe_subscription_id === subId,
    );
    return match ? [{ id: match.id, email: match.email }] : [];
  }

  if (sql.includes("FROM hub_users WHERE email_lower = LOWER(")) {
    const [email] = values as [string];
    const match = dbState.hubUsers.find((u) => u.email_lower === email.toLowerCase());
    return match ? [{ tenant_id: match.tenant_id }] : [];
  }

  if (sql.includes("UPDATE i3x_api_keys SET enabled = false WHERE id =")) {
    const [keyId, tenantId] = values as [string, string];
    const updated: Array<{ id: string; tenant_id: string; label: string }> = [];
    for (const row of dbState.apiKeys) {
      if (row.id === keyId && row.tenant_id === tenantId && row.enabled) {
        row.enabled = false;
        updated.push({ id: row.id, tenant_id: row.tenant_id, label: row.label });
      }
    }
    return updated;
  }

  if (sql.includes("UPDATE i3x_api_keys SET enabled = false WHERE tenant_id =")) {
    const [tenantId, excludeSubId] = values as [string, string];
    const protectedKeyIds = new Set(
      dbState.partnerSubs
        .filter(
          (s) =>
            s.status === "active" &&
            s.stripe_subscription_id !== (excludeSubId ?? "") &&
            s.api_key_id !== null,
        )
        .map((s) => s.api_key_id!),
    );
    const updated: Array<{ id: string; tenant_id: string; label: string }> = [];
    for (const row of dbState.apiKeys) {
      if (row.tenant_id === tenantId && row.enabled && !protectedKeyIds.has(row.id)) {
        row.enabled = false;
        updated.push({ id: row.id, tenant_id: row.tenant_id, label: row.label });
      }
    }
    return updated;
  }

  if (sql.includes("UPDATE partner_api_subscriptions SET status =")) {
    const [status, reason, subId] = values as [string, string, string];
    for (const sub of dbState.partnerSubs) {
      if (sub.stripe_subscription_id === subId) {
        sub.status = status;
        sub.revoked_at ??= new Date().toISOString();
        sub.revocation_reason ??= reason;
      }
    }
    return [];
  }

  throw new Error(`Unhandled SQL in test mock: ${sql}`);
};

const fakeAudit = async (ev: {
  tenantId: string;
  actorType: "system";
  actorId: string;
  action: string;
  resource?: string;
  metadata?: Record<string, unknown>;
}) => {
  dbState.auditEvents.push({
    tenant_id: ev.tenantId,
    actor_id: ev.actorId,
    actor_type: ev.actorType,
    action: ev.action,
    resource: ev.resource ?? null,
    metadata: ev.metadata ? JSON.stringify(ev.metadata) : null,
  });
};

/** Simulates `mira-hub/src/lib/i3x/auth.ts::resolveI3xKey` exact query semantics. */
function authenticateBearerAgainstDb(plaintextKey: string): {
  status: 200 | 401;
  tenantId: string | null;
  label: string | null;
} {
  const digest = hashPartnerKey(plaintextKey);
  const row = dbState.apiKeys.find((k) => k.key_hash === digest && k.enabled);
  if (!row) return { status: 401, tenantId: null, label: null };
  return { status: 200, tenantId: row.tenant_id, label: row.label };
}

function makeRevocationDeps() {
  const deps = defaultPartnerKeyRevocationDeps({ db: fakeDb, recordAuditEvent: fakeAudit });
  return {
    ...deps,
    revokeActiveHubKeysForTenant: (tenantId: string, scope: { subscriptionId: string }) =>
      deps.revokeActiveKeysForTenant(tenantId, scope.subscriptionId),
  };
}

function makeCheckoutDeps(opts: {
  generateApiKey: () => string;
  sendRawEmail?: (msg: { to: string; subject: string; html: string; text: string }) => Promise<boolean>;
  fetchLineItemPriceIds?: (sessionId: string) => Promise<string[]>;
}) {
  return {
    env: ENV,
    generateApiKey: opts.generateApiKey,
    fetchLineItemPriceIds: opts.fetchLineItemPriceIds,
    insertApiKeyIdempotent: (p: {
      tenantId: string;
      keyHash: string;
      label: string;
      checkoutSessionId?: string;
      subscriptionId?: string;
    }) => insertApiKeyIdempotentWithDb(fakeDb, p),
    bindPartnerSubscription: (binding: Parameters<typeof bindPartnerApiSubscription>[0]) =>
      bindPartnerApiSubscription(binding, fakeDb),
    sendRawEmail: opts.sendRawEmail,
    recordAuditEvent: fakeAudit,
  };
}

const ENV = {
  STRIPE_PRICE_API_MONTHLY: "price_api_499_live",
  STRIPE_PRICE_SOLO_MONTHLY: "price_solo_29_live",
  STRIPE_PRICE_PLANT_MONTHLY: "price_plant_499_live",
  PLG_HUB_URL: "https://app.factorylm.com",
};

function makeSubEvent(
  type: "customer.subscription.deleted" | "customer.subscription.updated",
  sub: {
    id: string;
    customer: string;
    status: string;
    metadata?: Record<string, string>;
  },
): Stripe.Event {
  return {
    id: `evt_${type}_${sub.id}_${sub.status}`,
    type,
    data: { object: sub },
  } as unknown as Stripe.Event;
}

beforeEach(() => {
  resetDbState();
  resetPartnerSubscriptionSchemaCache();
});

describe("Commercial Stripe onboarding -> active API key -> cancellation revocation E2E", () => {
  test("checkout mints + binds key -> auth allowed -> subscription.deleted revokes ONLY cancelled tenant idempotently", async () => {
    const keyA = `flm_pk_${"a".repeat(64)}`;
    const keyB = `flm_pk_${"b".repeat(64)}`;
    const sentEmails: Array<{ to: string; text: string }> = [];
    const sendRawEmail = async (msg: { to: string; subject: string; html: string; text: string }) => {
      sentEmails.push({ to: msg.to, text: msg.text });
      return true;
    };

    const sessionA: CheckoutSessionLike = {
      id: "cs_partner_a_001",
      customer: "cus_partner_a",
      subscription: "sub_partner_a",
      customer_details: { email: "ops@tenant-a.example" },
      line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
    };
    const sessionB: CheckoutSessionLike = {
      id: "cs_partner_b_001",
      customer: "cus_partner_b",
      subscription: "sub_partner_b",
      customer_details: { email: "ops@tenant-b.example" },
      line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
    };

    const resA = await handleSpecialProductCheckout(
      sessionA,
      makeCheckoutDeps({ generateApiKey: () => keyA, sendRawEmail }),
    );
    const resB = await handleSpecialProductCheckout(
      sessionB,
      makeCheckoutDeps({ generateApiKey: () => keyB, sendRawEmail }),
    );

    expect(resA).toMatchObject({ handled: true, route: "partner-api", minted: true, emailSent: true });
    expect(resB).toMatchObject({ handled: true, route: "partner-api", minted: true, emailSent: true });
    expect(dbState.apiKeys).toHaveLength(2);
    expect(dbState.partnerSubs).toHaveLength(2);
    expect(dbState.partnerSubs[0].api_key_id).toBe(dbState.apiKeys[0].id);
    expect(sentEmails[0].text).toContain("/api/v1/mcp/");

    const tenantA = deterministicSessionTenantId(sessionA.id);
    const tenantB = deterministicSessionTenantId(sessionB.id);

    expect(authenticateBearerAgainstDb(keyA)).toEqual({
      status: 200,
      tenantId: tenantA,
      label: "founding-api-499",
    });
    expect(authenticateBearerAgainstDb(keyB)).toEqual({
      status: 200,
      tenantId: tenantB,
      label: "founding-api-499",
    });

    const delEvent = makeSubEvent("customer.subscription.deleted", {
      id: "sub_partner_a",
      customer: "cus_partner_a",
      status: "canceled",
    });
    const trigger = shouldRevokePartnerKeysForEvent(delEvent)!;
    const outcome = await revokePartnerKeysForSubscription(trigger, makeRevocationDeps());
    expect(outcome).toEqual({
      revoked: true,
      alreadyRevoked: false,
      tenantIds: [tenantA],
      revokedKeyIds: [dbState.apiKeys[0].id],
      revokedCount: 1,
      reason: "customer.subscription.deleted",
    });

    expect(authenticateBearerAgainstDb(keyA).status).toBe(401);
    expect(authenticateBearerAgainstDb(keyB).status).toBe(200);

    // Audit trail recorded without leaking key plaintext or hash
    const revocationAudits = dbState.auditEvents.filter(
      (a) => a.action === "billing.partner_api_keys_revoked",
    );
    expect(revocationAudits).toHaveLength(1);
    expect(revocationAudits[0].metadata).not.toContain(keyA);
    expect(revocationAudits[0].metadata).not.toContain(hashPartnerKey(keyA));

    // Replay is 100% idempotent
    const replayOutcome = await revokePartnerKeysForSubscription(trigger, makeRevocationDeps());
    expect(replayOutcome).toEqual({
      revoked: false,
      alreadyRevoked: true,
      tenantIds: [tenantA],
      revokedKeyIds: [],
      revokedCount: 0,
      reason: "customer.subscription.deleted",
    });
    expect(
      dbState.auditEvents.filter((a) => a.action === "billing.partner_api_keys_revoked"),
    ).toHaveLength(1);
  });

  test.each(["canceled", "unpaid", "incomplete_expired"] as const)(
    "customer.subscription.updated with status=%s revokes ONLY that tenant's active keys",
    async (terminalStatus) => {
      const keyA = `flm_pk_${"c".repeat(64)}`;
      const keyB = `flm_pk_${"d".repeat(64)}`;

      await handleSpecialProductCheckout(
        {
          id: `cs_${terminalStatus}_a`,
          customer: "cus_term_a",
          subscription: "sub_term_a",
          line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
        },
        makeCheckoutDeps({ generateApiKey: () => keyA }),
      );
      await handleSpecialProductCheckout(
        {
          id: `cs_${terminalStatus}_b`,
          customer: "cus_term_b",
          subscription: "sub_term_b",
          line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
        },
        makeCheckoutDeps({ generateApiKey: () => keyB }),
      );

      const ev = makeSubEvent("customer.subscription.updated", {
        id: "sub_term_a",
        customer: "cus_term_a",
        status: terminalStatus,
      });
      const trigger = shouldRevokePartnerKeysForEvent(ev)!;
      const outcome = await revokePartnerKeysForSubscription(trigger, makeRevocationDeps());
      expect(outcome.revoked).toBe(true);
      expect(outcome.revokedCount).toBe(1);
      expect(authenticateBearerAgainstDb(keyA).status).toBe(401);
      expect(authenticateBearerAgainstDb(keyB).status).toBe(200);
    },
  );

  test.each(["active", "trialing", "past_due", "incomplete", "paused"] as const)(
    "customer.subscription.updated with non-terminal status=%s does NOT revoke keys",
    (nonTerminalStatus) => {
      const ev = makeSubEvent("customer.subscription.updated", {
        id: "sub_grace_1",
        customer: "cus_grace_1",
        status: nonTerminalStatus,
      });
      expect(shouldRevokePartnerKeysForEvent(ev)).toBeNull();
    },
  );

  test("P0-2 regression: cancelling standalone partner-api sub via webhook handler revokes API key WITHOUT churning active Hub tenant or expiring hub_users", async () => {
    const hubTenantId = "33333333-3333-4333-8333-333333333333";
    const keyApi = `flm_pk_${"e".repeat(64)}`;
    const keyHub = `flm_pk_${"f".repeat(64)}`;

    dbState.plgTenants.push({
      id: hubTenantId,
      email: "shared-buyer@plant.example",
      tier: "active",
      billing_status: "ok",
      stripe_customer_id: "cus_shared_hub_and_api",
      stripe_subscription_id: "sub_hub_live",
    });
    dbState.hubUsers.push({
      email_lower: "shared-buyer@plant.example",
      tenant_id: hubTenantId,
      status: "approved",
    });
    dbState.apiKeys.push({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      tenant_id: hubTenantId,
      key_hash: hashPartnerKey(keyHub),
      label: "trial-50-per-day",
      enabled: true,
    });

    // Standalone Partner API purchase (even WITHOUT metadata.product on the sub event!)
    await handleSpecialProductCheckout(
      {
        id: "cs_standalone_api_p02",
        customer: "cus_shared_hub_and_api",
        subscription: "sub_api_standalone",
        customer_details: { email: "shared-buyer@plant.example" },
        line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
      },
      makeCheckoutDeps({ generateApiKey: () => keyApi }),
    );

    const updateTenantTier = mock(async (id: string, tier: string) => {
      const t = dbState.plgTenants.find((x) => x.id === id);
      if (t) t.tier = tier;
    });
    const expireHubUserByEmail = mock(async (email: string) => {
      const u = dbState.hubUsers.find((x) => x.email_lower === email.toLowerCase());
      if (u) u.status = "expired";
      return { matched: u ? 1 : 0 };
    });
    const setBillingStatus = mock(async (id: string, status: BillingStatus) => {
      const t = dbState.plgTenants.find((x) => x.id === id);
      if (!t || t.billing_status === status) return false;
      t.billing_status = status;
      return true;
    });
    const churnHubCheckout = mock(async () => {});

    // The verified Partner API binding outranks a stale Drive Commander label.
    const updResult = await handleSubscriptionUpdatedWebhook(
      makeSubEvent("customer.subscription.updated", {
        id: "sub_api_standalone",
        customer: "cus_shared_hub_and_api",
        status: "unpaid",
        metadata: { product: "drive-commander-pro" },
      }),
      {
        isBoundPartnerApiSubscription: (subId) => isBoundPartnerApiSubscription(subId, fakeDb),
        findTenantByStripeCustomerId: async (cid) =>
          dbState.plgTenants.find((t) => t.stripe_customer_id === cid) ?? null,
        applyBillingSignal,
        billingDeps: () => ({
          findTenantIdByCustomer: async () => hubTenantId,
          setBillingStatus,
          audit: async () => {},
        }),
        churnHubCheckout,
        revocationDeps: makeRevocationDeps,
      },
    );

    expect(updResult.skippedHubBilling).toBe(true);
    expect(churnHubCheckout).not.toHaveBeenCalled();
    expect(setBillingStatus).not.toHaveBeenCalled();
    expect(dbState.plgTenants[0].billing_status).toBe("ok");
    expect(updResult.revocationOutcome?.revokedCount).toBe(1);
    expect(authenticateBearerAgainstDb(keyApi).status).toBe(401);
    expect(authenticateBearerAgainstDb(keyHub).status).toBe(200);

    // 2) subscription.deleted on standalone partner-api sub MUST NOT churn Hub tenant or expire hub_users
    const delResult = await handleSubscriptionDeletedWebhook(
      makeSubEvent("customer.subscription.deleted", {
        id: "sub_api_standalone",
        customer: "cus_shared_hub_and_api",
        status: "canceled",
      }),
      {
        isBoundPartnerApiSubscription: (subId) => isBoundPartnerApiSubscription(subId, fakeDb),
        findTenantByStripeCustomerId: async (cid) =>
          dbState.plgTenants.find((t) => t.stripe_customer_id === cid) ?? null,
        updateTenantTier,
        recordAuditEvent: fakeAudit,
        expireHubUserByEmail,
        markHubProvisioningDoneByEmail: async () => {},
        recordPendingHubProvisioning: async () => {},
        revocationDeps: makeRevocationDeps,
      },
    );

    expect(delResult.skippedHubChurn).toBe(true);
    expect(updateTenantTier).not.toHaveBeenCalled();
    expect(expireHubUserByEmail).not.toHaveBeenCalled();
    expect(dbState.plgTenants[0].tier).toBe("active");
    expect(dbState.hubUsers[0].status).toBe("approved");
    expect(authenticateBearerAgainstDb(keyHub).status).toBe(200);
  });

  test("P1-2 regression: drive-commander-pro cancellation never revokes partner keys and never churns Hub", async () => {
    const hubTenantId = "77777777-7777-4777-8777-777777777777";
    const keyHub = `flm_pk_${"9".repeat(64)}`;

    dbState.plgTenants.push({
      id: hubTenantId,
      email: "dc-and-hub@plant.example",
      tier: "active",
      billing_status: "ok",
      stripe_customer_id: "cus_dc_shared",
      stripe_subscription_id: "sub_hub_primary",
    });
    dbState.hubUsers.push({
      email_lower: "dc-and-hub@plant.example",
      tenant_id: hubTenantId,
      status: "approved",
    });
    dbState.apiKeys.push({
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      tenant_id: hubTenantId,
      key_hash: hashPartnerKey(keyHub),
      label: "trial-50-per-day",
      enabled: true,
    });

    const dcCancelEvent = makeSubEvent("customer.subscription.deleted", {
      id: "sub_dc_pro_1",
      customer: "cus_dc_shared",
      status: "canceled",
      metadata: { product: "drive-commander-pro" },
    });

    expect(shouldRevokePartnerKeysForEvent(dcCancelEvent)).toBeNull();

    const updateTenantTier = mock(async () => {});
    const expireHubUserByEmail = mock(async () => ({ matched: 1 }));
    const res = await handleSubscriptionDeletedWebhook(dcCancelEvent, {
      isBoundPartnerApiSubscription: (subId) => isBoundPartnerApiSubscription(subId, fakeDb),
      findTenantByStripeCustomerId: async (cid) =>
        dbState.plgTenants.find((t) => t.stripe_customer_id === cid) ?? null,
      updateTenantTier,
      recordAuditEvent: fakeAudit,
      expireHubUserByEmail,
      markHubProvisioningDoneByEmail: async () => {},
      recordPendingHubProvisioning: async () => {},
      revocationDeps: makeRevocationDeps,
    });

    expect(res.skippedHubChurn).toBe(true);
    expect(res.revocationOutcome).toBeNull();
    expect(updateTenantTier).not.toHaveBeenCalled();
    expect(expireHubUserByEmail).not.toHaveBeenCalled();
    expect(authenticateBearerAgainstDb(keyHub).status).toBe(200);
  });

  test("P1-2 regression: two concurrent partner-api subscriptions sharing the same tenant_id revoke ONLY the cancelled sub's api_key_id", async () => {
    const sharedTenantId = "88888888-8888-4888-8888-888888888888";
    const key1 = `flm_pk_${"3".repeat(64)}`;
    const key2 = `flm_pk_${"4".repeat(64)}`;

    await handleSpecialProductCheckout(
      {
        id: "cs_shared_sub_1",
        customer: "cus_shared_t",
        subscription: "sub_shared_1",
        metadata: { tenant_id: sharedTenantId, product: "partner-api" },
        line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
      },
      makeCheckoutDeps({ generateApiKey: () => key1 }),
    );
    await handleSpecialProductCheckout(
      {
        id: "cs_shared_sub_2",
        customer: "cus_shared_t",
        subscription: "sub_shared_2",
        metadata: { tenant_id: sharedTenantId, product: "partner-api" },
        line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
      },
      makeCheckoutDeps({ generateApiKey: () => key2 }),
    );

    expect(authenticateBearerAgainstDb(key1).status).toBe(200);
    expect(authenticateBearerAgainstDb(key2).status).toBe(200);

    // Cancel sub_shared_1 ONLY -> key1 revoked, key2 remains active!
    const trigger = shouldRevokePartnerKeysForEvent(
      makeSubEvent("customer.subscription.deleted", {
        id: "sub_shared_1",
        customer: "cus_shared_t",
        status: "canceled",
        metadata: { tenant_id: sharedTenantId, product: "partner-api" },
      }),
    )!;
    const outcome = await revokePartnerKeysForSubscription(trigger, makeRevocationDeps());
    expect(outcome.revokedCount).toBe(1);
    expect(authenticateBearerAgainstDb(key1).status).toBe(401);
    expect(authenticateBearerAgainstDb(key2).status).toBe(200);

    // Also verify legacy null api_key_id row does NOT nuke key2 while sub_shared_2 is active
    dbState.partnerSubs.push({
      stripe_subscription_id: "sub_legacy_null_key",
      stripe_customer_id: "cus_shared_t",
      checkout_session_id: "cs_legacy_null_key",
      tenant_id: sharedTenantId,
      key_label: "founding-api-499",
      api_key_id: null,
      status: "active",
      revoked_at: null,
      revocation_reason: null,
    });
    const legacyOutcome = await revokePartnerKeysForSubscription(
      shouldRevokePartnerKeysForEvent(
        makeSubEvent("customer.subscription.deleted", {
          id: "sub_legacy_null_key",
          customer: "cus_shared_t",
          status: "canceled",
        }),
      )!,
      makeRevocationDeps(),
    );
    expect(legacyOutcome.revokedCount).toBe(0);
    expect(authenticateBearerAgainstDb(key2).status).toBe(200);
  });

  test("P1-3 regression: cancel -> resubscribe on the SAME metadata.tenant_id mints a fresh active key instead of duplicate lockout", async () => {
    const sharedTenantId = "99999999-9999-4999-8999-999999999999";
    const key1 = `flm_pk_${"5".repeat(64)}`;
    const key2 = `flm_pk_${"6".repeat(64)}`;

    // Initial purchase
    const first = await handleSpecialProductCheckout(
      {
        id: "cs_resub_1",
        customer: "cus_resub",
        subscription: "sub_resub_1",
        metadata: { tenant_id: sharedTenantId, product: "partner-api" },
        line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
      },
      makeCheckoutDeps({ generateApiKey: () => key1 }),
    );
    expect(first).toMatchObject({ handled: true, minted: true, duplicate: false });
    expect(authenticateBearerAgainstDb(key1).status).toBe(200);

    // Cancel initial subscription
    await revokePartnerKeysForSubscription(
      shouldRevokePartnerKeysForEvent(
        makeSubEvent("customer.subscription.deleted", {
          id: "sub_resub_1",
          customer: "cus_resub",
          status: "canceled",
          metadata: { tenant_id: sharedTenantId, product: "partner-api" },
        }),
      )!,
      makeRevocationDeps(),
    );
    expect(authenticateBearerAgainstDb(key1).status).toBe(401);

    // Resubscribe with a brand-new checkout session & SAME metadata.tenant_id
    const resub = await handleSpecialProductCheckout(
      {
        id: "cs_resub_2",
        customer: "cus_resub",
        subscription: "sub_resub_2",
        metadata: { tenant_id: sharedTenantId, product: "partner-api" },
        line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
      },
      makeCheckoutDeps({ generateApiKey: () => key2 }),
    );
    expect(resub).toMatchObject({ handled: true, minted: true, duplicate: false });
    expect(authenticateBearerAgainstDb(key1).status).toBe(401);
    expect(authenticateBearerAgainstDb(key2).status).toBe(200);

    // Replaying cs_resub_2 is still idempotently deduped
    const replay = await handleSpecialProductCheckout(
      {
        id: "cs_resub_2",
        customer: "cus_resub",
        subscription: "sub_resub_2",
        metadata: { tenant_id: sharedTenantId, product: "partner-api" },
        line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
      },
      makeCheckoutDeps({ generateApiKey: () => `flm_pk_${"7".repeat(64)}` }),
    );
    expect(replay).toMatchObject({ handled: true, minted: false, duplicate: true });
  });

  test("P1-4 regression: metadata.product routes directly without line_items, and transient Stripe fetch failures rethrow for retry", async () => {
    const keyMeta = `flm_pk_${"8".repeat(64)}`;
    const fetchShouldNotBeNeeded = mock(async () => {
      throw new Error("should not be called when metadata.product=partner-api");
    });

    const metaRouted = await handleSpecialProductCheckout(
      {
        id: "cs_meta_only_api",
        customer: "cus_meta_api",
        subscription: "sub_meta_api",
        metadata: { product: "partner-api" },
      },
      makeCheckoutDeps({
        generateApiKey: () => keyMeta,
        fetchLineItemPriceIds: fetchShouldNotBeNeeded,
      }),
    );
    expect(metaRouted).toMatchObject({ handled: true, route: "partner-api", minted: true });
    expect(fetchShouldNotBeNeeded).not.toHaveBeenCalled();

    // Transient Stripe API error when line_items + special metadata are absent MUST rethrow (not silently fall through to Hub)
    const transientErr = new Error("Stripe 503 rate_limit");
    await expect(
      handleSpecialProductCheckout(
        {
          id: "cs_transient_fail",
          customer: "cus_transient",
          subscription: "sub_transient",
        },
        makeCheckoutDeps({
          generateApiKey: () => keyMeta,
          fetchLineItemPriceIds: async () => {
            throw transientErr;
          },
        }),
      ),
    ).rejects.toThrow("Stripe 503 rate_limit");
  });

  test("Hub/PLG subscription cancellation revokes linked hub_users tenant keys and ignores superseded old subscription IDs", async () => {
    const plgTenantId = "44444444-4444-4444-8444-444444444444";
    const hubTenantId = "55555555-5555-4555-8555-555555555555";
    const otherHubTenantId = "66666666-6666-4666-8666-666666666666";
    const keyHubTarget = `flm_pk_${"1".repeat(64)}`;
    const keyHubOther = `flm_pk_${"2".repeat(64)}`;

    dbState.plgTenants.push({
      id: plgTenantId,
      email: "plant-lead@acme.example",
      tier: "active",
      billing_status: "ok",
      stripe_customer_id: "cus_plant_1",
      stripe_subscription_id: "sub_plant_current",
    });
    dbState.hubUsers.push({
      email_lower: "plant-lead@acme.example",
      tenant_id: hubTenantId,
      status: "approved",
    });
    dbState.apiKeys.push(
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        tenant_id: hubTenantId,
        key_hash: hashPartnerKey(keyHubTarget),
        label: "trial-50-per-day",
        enabled: true,
      },
      {
        id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        tenant_id: otherHubTenantId,
        key_hash: hashPartnerKey(keyHubOther),
        label: "trial-50-per-day",
        enabled: true,
      },
    );

    // Late deletion event for an OLD replaced subscription MUST NOT churn Hub OR touch current subscription's keys
    const updateTenantTier = mock(async () => {});
    const expireHubUserByEmail = mock(async () => ({ matched: 1 }));
    const staleWebhookRes = await handleSubscriptionDeletedWebhook(
      makeSubEvent("customer.subscription.deleted", {
        id: "sub_plant_old_replaced",
        customer: "cus_plant_1",
        status: "canceled",
      }),
      {
        isBoundPartnerApiSubscription: (subId) => isBoundPartnerApiSubscription(subId, fakeDb),
        findTenantByStripeCustomerId: async (cid) =>
          dbState.plgTenants.find((t) => t.stripe_customer_id === cid) ?? null,
        updateTenantTier,
        recordAuditEvent: fakeAudit,
        expireHubUserByEmail,
        markHubProvisioningDoneByEmail: async () => {},
        recordPendingHubProvisioning: async () => {},
        revocationDeps: makeRevocationDeps,
      },
    );
    expect(updateTenantTier).not.toHaveBeenCalled();
    expect(expireHubUserByEmail).not.toHaveBeenCalled();
    expect(staleWebhookRes.revocationOutcome?.revokedCount).toBe(0);
    expect(authenticateBearerAgainstDb(keyHubTarget).status).toBe(200);

    // Stale metadata cannot hide deletion of the exact current customer subscription.
    const currentWebhookRes = await handleSubscriptionDeletedWebhook(
      makeSubEvent("customer.subscription.deleted", {
        id: "sub_plant_current",
        customer: "cus_plant_1",
        status: "canceled",
        metadata: { tenant_id: "obsolete-tenant", product: "drive-commander-pro" },
      }),
      {
        isBoundPartnerApiSubscription: (subId) => isBoundPartnerApiSubscription(subId, fakeDb),
        findTenantByStripeCustomerId: async (cid) =>
          dbState.plgTenants.find((t) => t.stripe_customer_id === cid) ?? null,
        updateTenantTier,
        recordAuditEvent: fakeAudit,
        expireHubUserByEmail,
        markHubProvisioningDoneByEmail: async () => {},
        recordPendingHubProvisioning: async () => {},
        revocationDeps: makeRevocationDeps,
      },
    );
    expect(updateTenantTier).toHaveBeenCalledWith(plgTenantId, "churned", "plant-lead@acme.example");
    expect(expireHubUserByEmail).toHaveBeenCalledWith("plant-lead@acme.example", plgTenantId);
    expect(currentWebhookRes.revocationOutcome?.revokedCount).toBe(1);
    const audit = dbState.auditEvents.find((row) => row.action === "billing.partner_api_keys_revoked");
    expect(audit?.tenant_id).toBe(plgTenantId);
    expect(JSON.parse(audit!.metadata!).key_tenant_id).toBe(hubTenantId);
    expect(authenticateBearerAgainstDb(keyHubTarget).status).toBe(401);
    expect(authenticateBearerAgainstDb(keyHubOther).status).toBe(200);
  });

  test("self-serve partner-api checkout plan wiring and server.ts webhook hooks are intact", () => {
    expect(isMiraCheckoutPlan("partner-api")).toBe(true);
    expect(miraCheckoutPriceId("partner-api", ENV)).toBe("price_api_499_live");
    expect(
      miraCheckoutPriceId("partner-api", {
        STRIPE_PRICE_SOLO_MONTHLY: "price_solo",
        STRIPE_PRICE_PLANT_MONTHLY: "price_plant",
        STRIPE_PRICE_ID: "price_legacy",
      }),
    ).toBeUndefined();

    const serverSrc = fs.readFileSync(
      path.join(import.meta.dir, "..", "..", "server.ts"),
      "utf8",
    );
    expect(serverSrc).toContain('from "./capabilities/partner-key-revocation.js"');
    expect(serverSrc).toContain("handleSubscriptionUpdatedWebhook");
    expect(serverSrc).toContain("handleSubscriptionDeletedWebhook");
    expect(serverSrc).toContain("isBoundPartnerApiSubscription");
  });
});
