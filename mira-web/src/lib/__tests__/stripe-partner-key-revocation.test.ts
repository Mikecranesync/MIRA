/**
 * End-to-end commercial lifecycle & billing revocation test (zero live Stripe,
 * zero live Postgres, zero global `mock.module` pollution):
 *
 * Exercises the REAL SQL statements in `insertApiKeyIdempotentWithDb`,
 * `bindPartnerApiSubscription`, and `defaultPartnerKeyRevocationDeps` against
 * an injected in-memory relational SQL runner (`SqlTag`).
 *
 * Verifies:
 * 1. Self-serve Stripe checkout (`STRIPE_PRICE_API_MONTHLY`) mints a tenant
 *    key in `i3x_api_keys` (SHA-256 hash only) and binds `stripe_subscription_id`
 *    -> `tenant_id` in `partner_api_subscriptions`.
 * 2. Both Tenant A and Tenant B authenticate cleanly against `i3x_api_keys`.
 * 3. Stripe sends `customer.subscription.deleted` or `customer.subscription.updated`
 *    (`canceled` | `unpaid` | `incomplete_expired`) for Tenant A:
 *      - Tenant A's active keys are immediately and idempotently disabled (`enabled=false`).
 *      - Subsequent authenticated calls with Tenant A's key fail immediately (`401`).
 *      - Tenant B's keys remain enabled and authenticated calls continue succeeding (`200`).
 *      - Replaying the webhook event is an idempotent no-op with zero duplicate audits.
 * 4. Non-terminal statuses (`past_due`, `active`, `trialing`) do NOT revoke keys.
 * 5. Multi-subscription isolation: cancelling a standalone partner-api subscription
 *    for a customer who ALSO holds an active Hub subscription revokes ONLY the
 *    cancelled partner-api subscription's tenant keys.
 * 6. Hub/PLG subscription cancellation revokes both `plg_tenants` and linked
 *    `hub_users.tenant_id` partner keys, while ignoring stale subscription IDs
 *    if the tenant already moved to a newer active subscription.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type Stripe from "stripe";
import {
  bindPartnerApiSubscription,
  defaultPartnerKeyRevocationDeps,
  resetPartnerSubscriptionSchemaCache,
  revokePartnerKeysForSubscription,
  shouldRevokePartnerKeysForEvent,
  type SqlTag,
} from "../../capabilities/partner-key-revocation.js";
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
  status: string;
  revoked_at: string | null;
  revocation_reason: string | null;
}

interface PlgTenantRow {
  id: string;
  email: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
}

interface HubUserRow {
  email_lower: string;
  tenant_id: string;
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
    sql.startsWith("CREATE INDEX IF NOT EXISTS idx_partner_api_subs_")
  ) {
    return [];
  }

  if (sql.includes("SELECT id FROM i3x_api_keys WHERE tenant_id =")) {
    const [tenantId, label] = values as [string, string];
    const found = dbState.apiKeys.find((k) => k.tenant_id === tenantId && k.label === label);
    return found ? [{ id: found.id }] : [];
  }

  if (sql.includes("INSERT INTO i3x_api_keys")) {
    const [tenantId, keyHash, label] = values as [string, string, string];
    const id = `00000000-0000-4000-8000-${String(dbState.nextKeySeq++).padStart(12, "0")}`;
    dbState.apiKeys.push({ id, tenant_id: tenantId, key_hash: keyHash, label, enabled: true });
    return [{ id }];
  }

  if (sql.includes("INSERT INTO partner_api_subscriptions")) {
    const [subId, cusId, sessionId, tenantId, keyLabel] = values as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (dbState.partnerSubs.some((s) => s.stripe_subscription_id === subId)) {
      return [];
    }
    dbState.partnerSubs.push({
      stripe_subscription_id: subId,
      stripe_customer_id: cusId,
      checkout_session_id: sessionId,
      tenant_id: tenantId,
      key_label: keyLabel,
      status: "active",
      revoked_at: null,
      revocation_reason: null,
    });
    return [{ stripe_subscription_id: subId }];
  }

  if (sql.includes("FROM partner_api_subscriptions WHERE stripe_subscription_id =")) {
    const [subId] = values as [string];
    return dbState.partnerSubs
      .filter((s) => s.stripe_subscription_id === subId)
      .map((s) => ({ tenant_id: s.tenant_id }));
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
        (t.stripe_subscription_id === null ||
          t.stripe_subscription_id === "" ||
          t.stripe_subscription_id === subId),
    );
    return match ? [{ id: match.id, email: match.email }] : [];
  }

  if (sql.includes("FROM hub_users WHERE email_lower = LOWER(")) {
    const [email] = values as [string];
    const match = dbState.hubUsers.find((u) => u.email_lower === email.toLowerCase());
    return match ? [{ tenant_id: match.tenant_id }] : [];
  }

  if (sql.includes("UPDATE i3x_api_keys SET enabled = false WHERE tenant_id =")) {
    const [tenantId] = values as [string];
    const updated: Array<{ id: string; tenant_id: string; label: string }> = [];
    for (const row of dbState.apiKeys) {
      if (row.tenant_id === tenantId && row.enabled) {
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
  return defaultPartnerKeyRevocationDeps({ db: fakeDb, recordAuditEvent: fakeAudit });
}

function makeCheckoutDeps(opts: {
  generateApiKey: () => string;
  sendRawEmail?: (msg: { to: string; subject: string; html: string; text: string }) => Promise<boolean>;
}) {
  return {
    env: ENV,
    generateApiKey: opts.generateApiKey,
    insertApiKeyIdempotent: (p: { tenantId: string; keyHash: string; label: string }) =>
      insertApiKeyIdempotentWithDb(fakeDb, p),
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

    // 1. Both tenants complete Partner API checkout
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
    expect(sentEmails[0].text).toContain("/api/v1/mcp");
    expect(sentEmails[0].text).toContain("/api/v1/faults");

    const tenantA = deterministicSessionTenantId(sessionA.id);
    const tenantB = deterministicSessionTenantId(sessionB.id);

    // 2. Both tenants authenticate cleanly before cancellation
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

    // 3. Stripe delivers customer.subscription.deleted for Tenant A ONLY
    const delEvent = makeSubEvent("customer.subscription.deleted", {
      id: "sub_partner_a",
      customer: "cus_partner_a",
      status: "canceled",
    });
    const trigger = shouldRevokePartnerKeysForEvent(delEvent);
    expect(trigger).not.toBeNull();

    const outcome = await revokePartnerKeysForSubscription(trigger!, makeRevocationDeps());
    expect(outcome).toEqual({
      revoked: true,
      alreadyRevoked: false,
      tenantIds: [tenantA],
      revokedKeyIds: [dbState.apiKeys[0].id],
      revokedCount: 1,
      reason: "customer.subscription.deleted",
    });

    // 4. Tenant A is immediately rejected (401), Tenant B remains unaffected (200)
    expect(authenticateBearerAgainstDb(keyA)).toEqual({
      status: 401,
      tenantId: null,
      label: null,
    });
    expect(authenticateBearerAgainstDb(keyB)).toEqual({
      status: 200,
      tenantId: tenantB,
      label: "founding-api-499",
    });

    const subRowA = dbState.partnerSubs.find((s) => s.stripe_subscription_id === "sub_partner_a")!;
    const subRowB = dbState.partnerSubs.find((s) => s.stripe_subscription_id === "sub_partner_b")!;
    expect(subRowA.status).toBe("canceled");
    expect(subRowA.revoked_at).not.toBeNull();
    expect(subRowB.status).toBe("active");
    expect(subRowB.revoked_at).toBeNull();

    // Audit trail recorded without leaking key plaintext or hash
    const revocationAudits = dbState.auditEvents.filter(
      (a) => a.action === "billing.partner_api_keys_revoked",
    );
    expect(revocationAudits).toHaveLength(1);
    expect(revocationAudits[0].tenant_id).toBe(tenantA);
    expect(revocationAudits[0].metadata).not.toContain(keyA);
    expect(revocationAudits[0].metadata).not.toContain(hashPartnerKey(keyA));

    // 5. Replaying the exact deletion webhook is 100% idempotent
    const replayOutcome = await revokePartnerKeysForSubscription(trigger!, makeRevocationDeps());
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
    expect(authenticateBearerAgainstDb(keyB).status).toBe(200);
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
      const trigger = shouldRevokePartnerKeysForEvent(ev);
      expect(trigger).not.toBeNull();
      expect(trigger?.reason).toBe(`customer.subscription.updated:${terminalStatus}`);

      const outcome = await revokePartnerKeysForSubscription(trigger!, makeRevocationDeps());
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

  test("multi-subscription isolation: cancelling standalone partner-api sub does not revoke same customer's active Hub sub keys", async () => {
    const hubTenantId = "33333333-3333-4333-8333-333333333333";
    const keyApi = `flm_pk_${"e".repeat(64)}`;
    const keyHub = `flm_pk_${"f".repeat(64)}`;

    dbState.plgTenants.push({
      id: hubTenantId,
      email: "shared-buyer@plant.example",
      stripe_customer_id: "cus_multi_sub",
      stripe_subscription_id: "sub_hub_active",
    });
    dbState.hubUsers.push({
      email_lower: "shared-buyer@plant.example",
      tenant_id: hubTenantId,
    });
    dbState.apiKeys.push({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      tenant_id: hubTenantId,
      key_hash: hashPartnerKey(keyHub),
      label: "trial-50-per-day",
      enabled: true,
    });

    await handleSpecialProductCheckout(
      {
        id: "cs_multi_api_1",
        customer: "cus_multi_sub",
        subscription: "sub_api_cancelled",
        customer_details: { email: "shared-buyer@plant.example" },
        line_items: { data: [{ price: { id: ENV.STRIPE_PRICE_API_MONTHLY } }] },
      },
      makeCheckoutDeps({ generateApiKey: () => keyApi }),
    );

    const trigger = shouldRevokePartnerKeysForEvent(
      makeSubEvent("customer.subscription.deleted", {
        id: "sub_api_cancelled",
        customer: "cus_multi_sub",
        status: "canceled",
      }),
    )!;
    const outcome = await revokePartnerKeysForSubscription(trigger, makeRevocationDeps());

    expect(outcome.revokedCount).toBe(1);
    expect(authenticateBearerAgainstDb(keyApi).status).toBe(401);
    expect(authenticateBearerAgainstDb(keyHub).status).toBe(200);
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
      stripe_customer_id: "cus_plant_1",
      stripe_subscription_id: "sub_plant_current",
    });
    dbState.hubUsers.push({
      email_lower: "plant-lead@acme.example",
      tenant_id: hubTenantId,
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

    // Late deletion event for an OLD replaced subscription MUST NOT touch current subscription's keys
    const staleTrigger = shouldRevokePartnerKeysForEvent(
      makeSubEvent("customer.subscription.deleted", {
        id: "sub_plant_old_replaced",
        customer: "cus_plant_1",
        status: "canceled",
      }),
    )!;
    const staleOutcome = await revokePartnerKeysForSubscription(staleTrigger, makeRevocationDeps());
    expect(staleOutcome.revokedCount).toBe(0);
    expect(authenticateBearerAgainstDb(keyHubTarget).status).toBe(200);

    // Deleting the CURRENT subscription revokes target Hub tenant's keys without touching other tenant
    const currentTrigger = shouldRevokePartnerKeysForEvent(
      makeSubEvent("customer.subscription.deleted", {
        id: "sub_plant_current",
        customer: "cus_plant_1",
        status: "canceled",
      }),
    )!;
    const currentOutcome = await revokePartnerKeysForSubscription(
      currentTrigger,
      makeRevocationDeps(),
    );
    expect(currentOutcome.revoked).toBe(true);
    expect(currentOutcome.revokedCount).toBe(1);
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
    expect(serverSrc).toContain("shouldRevokePartnerKeysForEvent");
    expect(serverSrc).toContain("revokePartnerKeysForSubscription");
    expect(serverSrc).toContain("defaultPartnerKeyRevocationDeps");
  });
});
