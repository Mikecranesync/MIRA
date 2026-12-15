import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { neonConfig } from "@neondatabase/serverless";
import type Stripe from "stripe";
import {
  atlasActivationStillCurrent,
  bindPaidHubCheckout,
  bindPaidPlantAtlas,
  claimStripeEvent,
  churnHubCheckout,
  findPaidCheckoutTenantByEmail,
  hubCheckoutStillCurrent,
  markPaidCheckoutAtlasFailed,
  paidCheckoutStillCurrent,
  readAtlasActivationBinding,
  readAtlasEntitledTenant,
  recordPaidCheckoutAtlasAttempt,
  recordHubBillingGrant,
  releaseStripeEvent,
  restoreBoundHubCheckout,
  stripeBillingOrder,
  updateBoundAtlasActivation,
  updatePaidCheckoutEmailStatus,
  updatePaidCheckoutSeedStatus,
} from "./stripe-events.js";
import { expireHubUserByEmail, paidHubPlan, syncHubUserPlanByEmail } from "../lib/hub-user-activation.js";
import { reconcilePendingHubProvisioning, recordPendingHubProvisioning } from "../lib/hub-provisioning-queue.js";
import { signToken } from "../lib/auth.js";
import { applyBillingSignal, billingSignalFromEvent, defaultBillingDeps } from "./billing-status.js";
import {
  defaultPartnerKeyRevocationDeps,
  handleSubscriptionUpdatedWebhook,
  revokePartnerKeysForSubscription,
  shouldRevokePartnerKeysForEvent,
  type PartnerKeyRevocationDeps,
} from "./partner-key-revocation.js";
import { findTenantByStripeCustomerId } from "../lib/quota.js";

const socket = process.env.MIRA_BILLING_ORDER_TEST_SOCKET;
const port = Number(process.env.MIRA_BILLING_ORDER_TEST_PORT);
type Query = { query: string; params?: unknown[] };
type QueryResult = { fields: { name: string; dataTypeID: number }[]; rows: unknown[][]; rowCount: number };
type LocalConnection = {
  query(options: string | {
    text: string;
    values?: unknown[];
    rowMode: "array";
    types?: { getTypeParser: () => (value: string) => string };
  }): Promise<QueryResult>;
  release(): void;
};
type LocalPool = { connect(): Promise<LocalConnection>; end(): Promise<void> };

describe.skipIf(!socket || !port)("ordered billing decisions against disposable PostgreSQL", () => {
  let pool: LocalPool;
  const previousUrl = process.env.NEON_DATABASE_URL;
  const previousFetch = neonConfig.fetchFunction;
  const email = "verified-owner@example.invalid";
  const tenantId = "plg-fixture";
  const sub = "sub_fixture";
  let beforeChannelWrite: (() => Promise<void>) | undefined;

  async function localQuery(text: string, values?: unknown[]) {
    const client = await pool.connect();
    try {
      return await client.query({ text, values, rowMode: "array" });
    } finally {
      client.release();
    }
  }

  function event(id: string, created: number, subscriptionId: string, terminal: boolean) {
    const event = {
      id,
      created,
      type: terminal ? "customer.subscription.deleted" : "customer.subscription.updated",
      data: { object: { id: subscriptionId, status: terminal ? "canceled" : "active" } },
    } as Stripe.Event;
    const receipt = stripeBillingOrder(event);
    if (!receipt) throw new Error("Fixture requires an ordered Stripe event");
    return { receipt, claim: () => claimStripeEvent(id, event.type, receipt) };
  }

  beforeAll(async () => {
    if (!socket?.startsWith("/tmp/mira-billing-order.") || !Number.isSafeInteger(port)) {
      throw new Error("Use a disposable PostgreSQL Unix socket under /tmp/mira-billing-order.*");
    }
    // Reuse the Hub's PostgreSQL test dependency. There is no network route.
    const require = createRequire(new URL("../../../mira-hub/package.json", import.meta.url));
    const { Pool } = require("pg") as { Pool: new (options: { host: string; port: number; database: string }) => LocalPool };
    pool = new Pool({ host: socket, port, database: "postgres" });
    process.env.NEON_DATABASE_URL = "postgres://test:test@billing-fixture.invalid/test";
    neonConfig.fetchFunction = async (_url: RequestInfo | URL, request?: RequestInit) => {
      const payload = JSON.parse(String(request?.body)) as Query | { queries: Query[] };
      if ("queries" in payload && payload.queries.some(({ query }) => query.includes("INSERT INTO tenant_channel_config"))) {
        await beforeChannelWrite?.();
      }
      const client = await pool.connect();
      // Neon decodes PostgreSQL text values itself. Using node-postgres parsers
      // here as well would send JavaScript booleans where Neon expects t/f.
      const runQuery = ({ query, params }: Query) => client.query({
        text: query,
        values: params,
        rowMode: "array",
        types: { getTypeParser: () => (value) => value },
      });
      try {
        if (!("queries" in payload)) {
          return Response.json(await runQuery(payload));
        }
        expect(new Headers(request?.headers).get("Neon-Batch-Isolation-Level")).toBe("ReadCommitted");
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const results: QueryResult[] = [];
        for (const query of payload.queries) {
          results.push(await runQuery(query));
        }
        await client.query("COMMIT");
        return Response.json({ results });
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    };
    const client = await pool.connect();
    try {
      await client.query(`
        CREATE TABLE plg_tenants (
          id text PRIMARY KEY, email text UNIQUE NOT NULL, tier text NOT NULL,
          stripe_customer_id text, stripe_subscription_id text, deleted_at timestamptz,
          cmms_tier text, cmms_provider text, atlas_company_id int DEFAULT 0, atlas_user_id int DEFAULT 0,
          company text DEFAULT 'Fixture', first_name text, atlas_password text, atlas_provisioning_status text,
          activation_email_status text, demo_seed_status text, provisioning_attempts int DEFAULT 0,
          provisioning_last_attempt_at timestamptz, provisioning_last_error text, inbox_slug text,
          created_at timestamptz DEFAULT NOW()
        );
        CREATE TABLE hub_tenants (id text PRIMARY KEY, owner_user_id text, signup_offer text);
        CREATE TABLE i3x_api_keys (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, label text, enabled bool DEFAULT TRUE);
        CREATE TABLE asset_qr_tags (tenant_id uuid, asset_tag text, scan_count int, last_scan timestamptz, printed_at timestamptz);
        CREATE TABLE tenant_channel_config (tenant_id uuid PRIMARY KEY, enabled_channels text[],
          telegram_bot_username text, openwebui_url text, updated_at timestamptz);
        CREATE TABLE plg_query_log (tenant_id text, query text, created_at timestamptz);
        CREATE TABLE fault_codes (
          tenant_id text, code text, description text, cause text, action text, severity text,
          equipment_model text, manufacturer text, source_url text, UNIQUE (tenant_id, code, equipment_model)
        );
        CREATE DOMAIN vector AS text;
        CREATE TABLE knowledge_entries (
          id text, tenant_id text, source_type text, manufacturer text, model_number text,
          content text, embedding vector, source_url text, source_page int, metadata jsonb,
          is_private bool, verified bool, chunk_type text
        );
        CREATE TABLE hub_users (
          id text PRIMARY KEY, tenant_id text, email text,
          email_lower text GENERATED ALWAYS AS (LOWER(email)) STORED,
          role text, status text, plan text, trial_expires_at timestamptz,
          updated_at timestamptz DEFAULT NOW(), credential_epoch int, email_verified_at timestamptz,
          terms_accepted_at timestamptz
        );
        CREATE TABLE plg_pending_hub_provisioning (
          stripe_event_id text PRIMARY KEY, email text, tenant_id text, kind text, plan text,
          status text DEFAULT 'pending', attempts int DEFAULT 0, last_error text,
          created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), completed_at timestamptz
        );
        INSERT INTO plg_tenants (id, email, tier) VALUES ('plg-fixture', 'verified-owner@example.invalid', 'pending');
        INSERT INTO hub_tenants VALUES ('hub-fixture', 'owner', 'technician_free');
      `);
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    neonConfig.fetchFunction = previousFetch;
    if (previousUrl === undefined) delete process.env.NEON_DATABASE_URL;
    else process.env.NEON_DATABASE_URL = previousUrl;
    await pool?.end();
  });

  test("anonymous checkout finds a case-variant legacy email and refuses ambiguous billing rows", async () => {
    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier)
      VALUES ('checkout-case-legacy', 'LegacyCheckout@example.invalid', 'pending')
    `);
    await expect(findPaidCheckoutTenantByEmail("legacycheckout@example.invalid"))
      .resolves.toEqual({ id: "checkout-case-legacy" });

    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier)
      VALUES ('checkout-case-other', 'legacycheckout@example.invalid', 'pending')
    `);
    await expect(findPaidCheckoutTenantByEmail("LEGACYCHECKOUT@example.invalid"))
      .rejects.toThrow("Paid checkout email matches multiple billing accounts");
  });

  test("concurrent variant-email checkouts cannot bind two paid subscriptions to one payer", async () => {
    const firstEmail = "ConcurrentBuyer@example.invalid";
    const secondEmail = "concurrentbuyer@example.invalid";
    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier)
      VALUES ('checkout-buyer-first', $1, 'pending'), ('checkout-buyer-second', $2, 'pending')
    `, [firstEmail, secondEmail]);
    const first = event("evt_case_first", 90, "sub_case_first", false);
    const second = event("evt_case_second", 90, "sub_case_second", false);
    await expect(first.claim()).resolves.toBe("claimed");
    await expect(second.claim()).resolves.toBe("claimed");
    await recordHubBillingGrant(first.receipt, "solo_tech");
    await recordHubBillingGrant(second.receipt, "plant_team");

    const bindings = await Promise.allSettled([
      bindPaidHubCheckout("checkout-buyer-first", firstEmail, "cus_case_first", first.receipt, "solo_tech"),
      bindPaidHubCheckout("checkout-buyer-second", secondEmail, "cus_case_second", second.receipt, "plant_team"),
    ]);
    expect(bindings).toContainEqual({ status: "fulfilled", value: true });
    expect(bindings).toContainEqual({
      status: "rejected",
      reason: new Error("Current paid Hub checkout could not bind the billing account"),
    });
    const rows = await localQuery(`
      SELECT COUNT(*)::int FROM plg_tenants
       WHERE LOWER(email) = $1 AND tier = 'active' AND stripe_subscription_id IS NOT NULL
    `, [secondEmail]);
    expect(rows.rows).toEqual([[1]]);
  });

  test("a paid renewal cannot reactivate a second billing row for the same canonical email", async () => {
    const pastEmail = "ReturningBuyer@example.invalid";
    const activeEmail = "returningbuyer@example.invalid";
    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier, stripe_customer_id, stripe_subscription_id)
      VALUES ('returning-old', $1, 'churned', 'cus_returning_old', 'sub_returning_old'),
             ('returning-current', $2, 'active', 'cus_returning_current', 'sub_returning_current')
    `, [pastEmail, activeEmail]);
    const renewal = event("evt_returning_renewal", 95, "sub_returning_old", false);
    await expect(renewal.claim()).resolves.toBe("claimed");
    await recordHubBillingGrant(renewal.receipt, "plant_team");
    await expect(restoreBoundHubCheckout(
      "returning-old", pastEmail, "cus_returning_old", renewal.receipt, "plant_team",
    )).resolves.toBe(false);
    expect((await localQuery(`
      SELECT id, tier, stripe_subscription_id FROM plg_tenants
       WHERE LOWER(email) = $1 ORDER BY id
    `, [activeEmail])).rows).toEqual([
      ["returning-current", "active", "sub_returning_current"],
      ["returning-old", "churned", "sub_returning_old"],
    ]);
  });

  test("a terminal receipt survives retry and fences a delayed paid result before it binds", async () => {
    const paid = event("evt_z_paid_first", 100, "sub_never_bound", false);
    const cancelled = event("evt_a_cancel_first", 100, "sub_never_bound", true);
    expect(await paid.claim()).toBe("claimed");
    expect(await cancelled.claim()).toBe("claimed");
    await releaseStripeEvent(cancelled.receipt.eventId, true);
    await recordHubBillingGrant(paid.receipt, "plant_team");
    expect(await bindPaidHubCheckout(tenantId, email, "cus_fixture", paid.receipt, "plant_team")).toBe(false);
    expect(await cancelled.claim()).toBe("claimed");
    const rows = await localQuery("SELECT tier, stripe_subscription_id FROM plg_tenants WHERE id = $1", [tenantId]);
    expect(rows.rows).toEqual([["pending", null]]);
  });

  test("verified retry hydrates stale legacy claims without reopening completed receipts", async () => {
    const fixtureEmail = "legacy-processing@example.invalid";
    const fixtureTenantId = "plg-legacy-processing";
    const paid = event("evt_legacy_processing", 120, "sub_legacy_processing", false);
    const cancelled = event("evt_legacy_terminal", 121, "sub_legacy_terminal", true);
    const complete = event("evt_legacy_done", 122, "sub_legacy_done", false);
    await expect(claimStripeEvent("evt_legacy_setup", "customer.subscription.updated")).resolves.toBe("claimed");
    await localQuery(`
      INSERT INTO plg_stripe_events (event_id, event_type, status, received_at)
      VALUES ($1, 'customer.subscription.updated', 'processing', NOW() - INTERVAL '10 minutes'),
             ($2, 'customer.subscription.deleted', 'processing', NOW() - INTERVAL '10 minutes'),
             ($3, 'customer.subscription.updated', 'done', NOW() - INTERVAL '10 minutes')
    `, [paid.receipt.eventId, cancelled.receipt.eventId, complete.receipt.eventId]);
    await localQuery("INSERT INTO plg_tenants (id, email, tier) VALUES ($1, $2, 'pending')", [fixtureTenantId, fixtureEmail]);
    await expect(paid.claim()).resolves.toBe("claimed");
    await expect(cancelled.claim()).resolves.toBe("claimed");
    await expect(complete.claim()).resolves.toBe("duplicate");
    await recordHubBillingGrant(paid.receipt, "solo_tech");
    expect((await localQuery(`
      SELECT event_id, billing_subscription_id, billing_event_created::int, billing_action, billing_plan
        FROM plg_stripe_events WHERE event_id IN ($1, $2, $3) ORDER BY event_id
    `, [paid.receipt.eventId, cancelled.receipt.eventId, complete.receipt.eventId])).rows).toEqual([
      [complete.receipt.eventId, null, null, null, null],
      [paid.receipt.eventId, paid.receipt.subscriptionId, 120, "grant", "solo_tech"],
      [cancelled.receipt.eventId, cancelled.receipt.subscriptionId, 121, "revoke", null],
    ]);
    await expect(bindPaidHubCheckout(fixtureTenantId, fixtureEmail, "cus_fixture", paid.receipt, "solo_tech")).resolves.toBe(true);
  });

  test("delayed writes and queued grants cannot re-enable paid access after cancellation", async () => {
    const paid = event("evt_paid", 200, sub, false);
    expect(await paid.claim()).toBe("claimed");
    await recordHubBillingGrant(paid.receipt, "plant_team");
    expect(await bindPaidHubCheckout(tenantId, email, "cus_fixture", paid.receipt, "plant_team")).toBe(true);
    expect(await hubCheckoutStillCurrent(tenantId, paid.receipt, "plant_team")).toBe(true);
    await recordPendingHubProvisioning({
      stripeEventId: paid.receipt.eventId, email, tenantId, kind: "activate", plan: "plant_team",
    });
    const onboardingSource = readFileSync(new URL("../../../mira-hub/src/capabilities/verified-onboarding.ts", import.meta.url), "utf8");
    const payFirstQuery = onboardingSource.match(/`(SELECT q\.stripe_event_id, q\.kind, e\.billing_plan AS plan[\s\S]+?FOR UPDATE OF q)`/)?.[1];
    if (!payFirstQuery) throw new Error("Could not find the Hub pay-first query");
    expect((await localQuery(payFirstQuery, [email, tenantId, sub])).rows).toEqual([["evt_paid", "activate", "plant_team"]]);

    await localQuery(`
      INSERT INTO hub_users (id, tenant_id, email, role, status, plan, credential_epoch, email_verified_at, terms_accepted_at)
      VALUES ('owner', 'hub-fixture', $1, 'owner', 'approved', 'technician_free', 1, NOW(), NOW()),
             ('member', 'hub-fixture', 'member@example.invalid', 'technician', 'approved', 'technician_free', 1, NOW(), NOW())
    `, [email]);
    expect((await syncHubUserPlanByEmail(email, "plant_team", { ...paid.receipt, tenantId })).matched).toBe(2);
    const delayed = event("evt_delayed", 201, sub, false);
    expect(await delayed.claim()).toBe("claimed");
    await recordHubBillingGrant(delayed.receipt, "plant_team");
    const cancellation = event("evt_cancel", 202, sub, true);
    expect(await cancellation.claim()).toBe("claimed");
    expect(await hubCheckoutStillCurrent(tenantId, delayed.receipt, "plant_team")).toBe(false);
    await churnHubCheckout(tenantId, email, cancellation.receipt);
    expect((await expireHubUserByEmail(email, { ...cancellation.receipt, tenantId })).matched).toBe(2);
    expect((await syncHubUserPlanByEmail(email, "plant_team", { ...delayed.receipt, tenantId })).matched).toBe(0);
    expect(await reconcilePendingHubProvisioning({ email })).toEqual({ scanned: 0, completed: 0, stillPending: 0, errors: 0 });
    expect((await localQuery(payFirstQuery, [email, tenantId, sub])).rows).toEqual([]);
    expect((await localQuery("SELECT id, status, plan, credential_epoch FROM hub_users ORDER BY id")).rows).toEqual([
      ["member", "expired", "plant_team", 2],
      ["owner", "approved", "technician_free", 2],
    ]);
  });

  test("a replacement subscription can grant access and rejects older decisions from both subscriptions", async () => {
    const fixtureEmail = "replacement-owner@example.invalid";
    const fixtureTenantId = "plg-replacement";
    const previousSub = "sub_previous";
    const replacement = "sub_replacement";
    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier, stripe_subscription_id)
      VALUES ($1, $2, 'churned', $3)
    `, [fixtureTenantId, fixtureEmail, previousSub]);
    await localQuery("INSERT INTO hub_tenants VALUES ('hub-replacement', 'replacement-owner', 'technician_free')");
    await localQuery(`
      INSERT INTO hub_users (id, tenant_id, email, role, status, plan, credential_epoch, email_verified_at, terms_accepted_at)
      VALUES ('replacement-owner', 'hub-replacement', $1, 'owner', 'approved', 'technician_free', 1, NOW(), NOW())
    `, [fixtureEmail]);
    const olderGrant = event("evt_replacement_older", 300, replacement, false);
    const currentGrant = event("evt_replacement_current", 301, replacement, false);
    const staleCancellation = event("evt_old_sub_cancel", 302, previousSub, true);
    expect(await olderGrant.claim()).toBe("claimed");
    expect(await currentGrant.claim()).toBe("claimed");
    await recordHubBillingGrant(currentGrant.receipt, "solo_tech");
    expect(await bindPaidHubCheckout(fixtureTenantId, fixtureEmail, "cus_replacement", currentGrant.receipt, "solo_tech")).toBe(true);
    expect((await syncHubUserPlanByEmail(fixtureEmail, "solo_tech", { ...currentGrant.receipt, tenantId: fixtureTenantId })).matched).toBe(1);

    await recordHubBillingGrant(olderGrant.receipt, "plant_team");
    expect((await syncHubUserPlanByEmail(fixtureEmail, "plant_team", { ...olderGrant.receipt, tenantId: fixtureTenantId })).matched).toBe(0);
    expect(await staleCancellation.claim()).toBe("claimed");
    await churnHubCheckout(fixtureTenantId, fixtureEmail, staleCancellation.receipt);
    expect((await expireHubUserByEmail(fixtureEmail, { ...staleCancellation.receipt, tenantId: fixtureTenantId })).matched).toBe(0);
    expect((await localQuery("SELECT tier, stripe_subscription_id FROM plg_tenants WHERE id = $1", [fixtureTenantId])).rows).toEqual([["active", replacement]]);
    expect((await localQuery("SELECT status, plan FROM hub_users WHERE id = 'replacement-owner'")).rows).toEqual([["approved", "solo_tech"]]);
  });

  test("Hub key writes require the latest terminal receipt and the current billing binding", async () => {
    const billingTenantId = "10000000-0000-4000-8000-000000000001";
    const workspaceId = "20000000-0000-4000-8000-000000000002";
    const fixtureEmail = "hub-key-owner@example.invalid";
    const subscriptionId = "sub_hub_key_fixture";
    const customerId = "cus_hub_key_fixture";
    const standaloneKeyId = "30000000-0000-4000-8000-000000000003";
    const deps = defaultPartnerKeyRevocationDeps({ recordAuditEvent: async () => {} });
    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier, stripe_customer_id, stripe_subscription_id)
      VALUES ($1, $2, 'active', $3, $4)
    `, [billingTenantId, fixtureEmail, customerId, subscriptionId]);
    await localQuery(`INSERT INTO hub_users (id, tenant_id, email) VALUES ('key-owner', $1, $2)`, [workspaceId, fixtureEmail]);
    await localQuery(`
      INSERT INTO i3x_api_keys (id, tenant_id, label)
      VALUES ('10000000-0000-4000-8000-000000000010', $1, 'legacy-billing-key'),
             ('20000000-0000-4000-8000-000000000020', $2, 'hub-workspace-key'),
             ($3, $2, 'standalone-key')
    `, [billingTenantId, workspaceId, standaloneKeyId]);
    await deps.findPartnerSubscriptionsBySubId(subscriptionId);
    await localQuery(`
      INSERT INTO partner_api_subscriptions (stripe_subscription_id, checkout_session_id, tenant_id, key_label, api_key_id)
      VALUES ('sub_standalone_key_fixture', 'cs_standalone_key_fixture', $1, 'standalone-key', $2)
    `, [workspaceId, standaloneKeyId]);

    async function terminal(id: string, created: number) {
      const ev = { id, created, type: "customer.subscription.updated", data: { object: {
        id: subscriptionId, customer: customerId, status: "unpaid",
      } } } as Stripe.Event;
      const receipt = stripeBillingOrder(ev);
      const trigger = shouldRevokePartnerKeysForEvent(ev, "hub");
      if (!receipt || !trigger) throw new Error("Fixture requires an ordered terminal event");
      expect(await claimStripeEvent(id, ev.type, receipt)).toBe("claimed");
      return { receipt, trigger };
    }

    const stale = await terminal("evt_terminal_before_key_recovery", 330);
    const paid = event("evt_paid_before_key_revocation", 331, subscriptionId, false);
    expect(await paid.claim()).toBe("claimed");
    await recordHubBillingGrant(paid.receipt, "plant_team");
    expect((await revokePartnerKeysForSubscription(stale.trigger, deps)).revokedCount).toBe(0);
    expect((await localQuery("SELECT label, enabled FROM i3x_api_keys ORDER BY label")).rows).toEqual([
      ["hub-workspace-key", true], ["legacy-billing-key", true], ["standalone-key", true],
    ]);

    const current = await terminal("evt_current_terminal_for_keys", 332);
    expect((await revokePartnerKeysForSubscription(current.trigger, deps)).revokedCount).toBe(2);
    expect((await revokePartnerKeysForSubscription(current.trigger, deps)).revokedCount).toBe(0);
    expect((await localQuery("SELECT label, enabled FROM i3x_api_keys ORDER BY label")).rows).toEqual([
      ["hub-workspace-key", false], ["legacy-billing-key", false], ["standalone-key", true],
    ]);

    await localQuery("UPDATE plg_tenants SET stripe_subscription_id = 'sub_keys_replacement' WHERE id = $1", [billingTenantId]);
    await localQuery("UPDATE i3x_api_keys SET enabled = TRUE WHERE label = 'hub-workspace-key'");
    await expect(deps.revokeActiveHubKeysForTenant(workspaceId, { ...current.receipt, billingTenantId, email: fixtureEmail, customerId }))
      .resolves.toEqual([]);
    expect((await localQuery("SELECT enabled FROM i3x_api_keys WHERE label = 'hub-workspace-key'")).rows).toEqual([[true]]);
  });

  test("payment status follows the signed current-subscription order without changing access", async () => {
    const fixtureTenantId = "plg-payment-status";
    const fixtureSub = "sub_payment_status";
    const fixtureCustomer = "cus_payment_status";
    const audit: string[] = [];
    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier, stripe_customer_id, stripe_subscription_id)
      VALUES ($1, 'payment-status@example.invalid', 'active', $2, $3)
    `, [fixtureTenantId, fixtureCustomer, fixtureSub]);

    async function observation(id: string, created: number, type: "invoice.paid" | "invoice.payment_failed", subscription = fixtureSub) {
      const ev = { id, created, type, data: { object: {
        id: `in_${id}`, customer: fixtureCustomer,
        parent: { subscription_details: { subscription } },
      } } } as Stripe.Event;
      const order = stripeBillingOrder(ev);
      const signal = billingSignalFromEvent(ev);
      if (!order || !signal) throw new Error("Fixture requires an ordered payment observation");
      expect(await claimStripeEvent(id, type, order)).toBe("claimed");
      return () => applyBillingSignal(signal, {
        ...defaultBillingDeps(order),
        findTenantIdByCustomer: async () => fixtureTenantId,
        audit: async (ev) => void audit.push(ev.action),
      });
    }

    const staleFailure = await observation("evt_failure_older", 500, "invoice.payment_failed");
    const confirmedPaid = await observation("evt_paid_current", 501, "invoice.paid");
    await expect(confirmedPaid()).resolves.toEqual({ applied: false, why: "unchanged" });
    await expect(staleFailure()).resolves.toEqual({ applied: false, why: "unchanged" });
    expect(audit).toEqual([]);

    const renewalFailure = await observation("evt_renewal_failure", 502, "invoice.payment_failed");
    const tiedPaid = await observation("evt_tied_paid", 502, "invoice.paid");
    const replacementFailure = await observation("evt_other_subscription_failure", 503, "invoice.payment_failed", "sub_unbound");
    await expect(renewalFailure()).resolves.toMatchObject({ applied: true, status: "past_due" });
    await expect(tiedPaid()).resolves.toEqual({ applied: false, why: "unchanged" });
    await expect(replacementFailure()).resolves.toEqual({ applied: false, why: "unchanged" });
    expect((await localQuery("SELECT tier, billing_status FROM plg_tenants WHERE id = $1", [fixtureTenantId])).rows).toEqual([[
      "active", "past_due",
    ]]);

    const recovered = await observation("evt_renewal_paid", 504, "invoice.paid");
    await expect(recovered()).resolves.toMatchObject({ applied: true, status: "ok" });
    await expect(renewalFailure()).resolves.toEqual({ applied: false, why: "unchanged" });
    expect(audit).toEqual(["billing.payment_failed", "billing.payment_recovered"]);
  });

  test("a Plant grant on the bound Solo subscription can save Atlas only while still current", async () => {
    const id = "plg-plant-atlas-upgrade";
    const email = "plant-atlas-upgrade@example.invalid";
    const customer = "cus_plant_atlas_upgrade";
    const subscription = "sub_plant_atlas_upgrade";
    await localQuery("INSERT INTO plg_tenants (id, email, tier) VALUES ($1, $2, 'pending')", [id, email]);
    const solo = event("evt_atlas_upgrade_solo", 570, subscription, false);
    const plant = event("evt_atlas_upgrade_plant", 571, subscription, false);
    const account = { companyId: 61, userId: 9 };
    expect(await solo.claim()).toBe("claimed");
    await recordHubBillingGrant(solo.receipt, "solo_tech");
    expect(await bindPaidHubCheckout(id, email, customer, solo.receipt, "solo_tech")).toBe(true);
    expect(await bindPaidPlantAtlas(id, email, customer, solo.receipt, account)).toBe(false);

    expect(await plant.claim()).toBe("claimed");
    await recordHubBillingGrant(plant.receipt, "plant_team");
    const checkout = { ...plant.receipt, tenantId: id, email, customerId: customer, plan: "plant_team" as const };
    expect(await paidCheckoutStillCurrent(checkout)).toBe(true);
    expect(await paidCheckoutStillCurrent({ ...checkout, customerId: "cus_other" })).toBe(false);
    await markPaidCheckoutAtlasFailed(checkout);
    await recordPaidCheckoutAtlasAttempt(checkout, true);
    expect((await localQuery("SELECT atlas_provisioning_status FROM plg_tenants WHERE id = $1", [id])).rows).toEqual([["failed"]]);
    expect(await bindPaidPlantAtlas(id, email, "cus_other", plant.receipt, account)).toBe(false);
    expect(await bindPaidPlantAtlas(id, email, customer, plant.receipt, account)).toBe(true);
    expect(await bindPaidPlantAtlas(id, email, customer, plant.receipt, account)).toBe(true);
    expect(await bindPaidPlantAtlas(id, email, customer, plant.receipt, { ...account, companyId: 62 })).toBe(false);
    await markPaidCheckoutAtlasFailed(checkout);
    await updatePaidCheckoutEmailStatus(checkout, "sent");
    await updatePaidCheckoutSeedStatus(checkout, "ok");
    expect((await localQuery(`
      SELECT atlas_company_id, atlas_user_id, atlas_provisioning_status, activation_email_status, demo_seed_status
        FROM plg_tenants WHERE id = $1
    `, [id])).rows).toEqual([[61, 9, "ok", "sent", "ok"]]);

    const cancelled = event("evt_atlas_upgrade_cancelled", 572, subscription, true);
    expect(await cancelled.claim()).toBe("claimed");
    expect(await bindPaidPlantAtlas(id, email, customer, plant.receipt, account)).toBe(false);
    await updatePaidCheckoutEmailStatus(checkout, "failed");
    await updatePaidCheckoutSeedStatus(checkout, "failed");
    await recordPaidCheckoutAtlasAttempt(checkout, true);
    expect((await localQuery("SELECT activation_email_status, demo_seed_status, provisioning_attempts FROM plg_tenants WHERE id = $1", [id])).rows)
      .toEqual([["sent", "ok", 1]]);
    await expect(readAtlasEntitledTenant(id)).resolves.toBeNull();
  });

  test("activation retry keeps the initiating grant and advances Atlas IDs only within that grant", async () => {
    const id = "plg-activation-bound-retry";
    const email = "activation-bound-retry@example.invalid";
    const subscription = "sub_activation_bound_retry";
    await localQuery("INSERT INTO plg_tenants (id, email, tier) VALUES ($1, $2, 'pending')", [id, email]);
    const initial = event("evt_activation_bound_retry_plant", 580, subscription, false);
    expect(await initial.claim()).toBe("claimed");
    await recordHubBillingGrant(initial.receipt, "plant_team");
    expect(await bindPaidHubCheckout(id, email, "cus_activation_bound_retry", initial.receipt, "plant_team")).toBe(true);
    const binding = await readAtlasActivationBinding(id);
    if (!binding) throw new Error("Fixture requires a paid Plant binding");
    expect(binding.billing_event_id).toBe(initial.receipt.eventId);
    expect(await atlasActivationStillCurrent(binding)).toBe(true);
    expect(await updateBoundAtlasActivation(binding, { kind: "provisioned", companyId: 72, userId: 12 })).toBe(true);
    expect(await atlasActivationStillCurrent(binding)).toBe(false);
    const advanced = { ...binding, atlas_company_id: 72, atlas_user_id: 12 };
    expect(await atlasActivationStillCurrent(advanced)).toBe(true);
    expect(await updateBoundAtlasActivation(advanced, { kind: "seed", status: "ok" })).toBe(true);

    // A later paid grant can keep the plan active while superseding the original authorization.
    const renewal = event("evt_activation_bound_retry_renewal", 581, subscription, false);
    expect(await renewal.claim()).toBe("claimed");
    await recordHubBillingGrant(renewal.receipt, "plant_team");
    expect(await atlasActivationStillCurrent(advanced)).toBe(false);
    expect(await updateBoundAtlasActivation(advanced, { kind: "seed", status: "failed" })).toBe(false);
    expect(await updateBoundAtlasActivation(advanced, { kind: "email", status: "failed" })).toBe(false);
    expect(await updateBoundAtlasActivation(advanced, { kind: "attempt", failed: true })).toBe(false);
    expect((await localQuery(`
      SELECT demo_seed_status, activation_email_status, provisioning_attempts FROM plg_tenants WHERE id = $1
    `, [id])).rows).toEqual([["ok", null, 0]]);
    expect((await readAtlasActivationBinding(id))?.billing_event_id).toBe(renewal.receipt.eventId);

    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier, cmms_tier, cmms_provider)
      VALUES ('plg-manual-atlas-retry', 'manual-atlas-retry@example.invalid', 'active', 'integrated', 'atlas')
    `);
    const operator = await readAtlasActivationBinding("plg-manual-atlas-retry");
    if (!operator) throw new Error("Fixture requires an operator Atlas integration");
    expect(operator.billing_event_id).toBeNull();
    expect(await updateBoundAtlasActivation(operator, { kind: "email", status: "sent" })).toBe(true);
    await localQuery("UPDATE plg_tenants SET cmms_provider = 'external' WHERE id = 'plg-manual-atlas-retry'");
    expect(await updateBoundAtlasActivation(operator, { kind: "email", status: "failed" })).toBe(false);
  });

  test("terminal subscription updates churn Web and recover only their current paid binding", async () => {
    const fixtureEmail = "terminal-update-owner@example.invalid";
    const fixtureTenantId = "plg-terminal-update";
    const fixtureSub = "sub_terminal_update";
    const customerId = "cus_terminal_update";
    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier, stripe_customer_id, stripe_subscription_id)
      VALUES ('same-customer-other-sub', 'other@example.invalid', 'drive_commander_pro', $3, 'sub_dc_other'),
             ($1, $2, 'active', $3, $4)
    `, [fixtureTenantId, fixtureEmail, customerId, fixtureSub]);
    await localQuery("INSERT INTO hub_tenants VALUES ('hub-terminal-update', 'terminal-owner', 'technician_free')");
    await localQuery(`
      INSERT INTO hub_users (id, tenant_id, email, role, status, plan, credential_epoch, email_verified_at, terms_accepted_at)
      VALUES ('terminal-owner', 'hub-terminal-update', $1, 'owner', 'approved', 'plant_team', 1, NOW(), NOW())
    `, [fixtureEmail]);
    const fixtureState = async () => (await localQuery(`
      SELECT t.tier, t.stripe_subscription_id, u.status, u.plan FROM plg_tenants t
      JOIN hub_users u ON LOWER(t.email) = u.email_lower WHERE t.id = $1
    `, [fixtureTenantId])).rows[0];

    async function subscriptionUpdate(id: string, created: number, status: string, price = "price_fixture_plant", recoveredInvoice = false) {
      const itemId = "si_fixture";
      const invoice = {
        id: `in_${id}`, customer: customerId, status: "paid", livemode: false,
        parent: { subscription_details: { subscription: fixtureSub } },
        lines: { has_more: false, data: [{ amount: 500, period: { start: 1000, end: 2000 },
          parent: { type: "subscription_item_details",
            subscription_item_details: { subscription: fixtureSub, subscription_item: itemId, proration: false } },
          pricing: { type: "price_details", price_details: { price } },
        }] },
      };
      const snapshot = {
        id: fixtureSub, customer: customerId, status, metadata: { product: "drive-commander-pro" },
        items: { data: [{ id: itemId, current_period_start: 1000, current_period_end: 2000, price: { id: price } }] },
        latest_invoice: invoice, livemode: false,
      } as unknown as Stripe.Subscription;
      const ev = { id, created, type: recoveredInvoice ? "invoice.paid" : "customer.subscription.updated",
        data: { object: recoveredInvoice ? invoice : snapshot },
      } as Stripe.Event;
      const receipt = stripeBillingOrder(ev);
      if (!receipt) throw new Error("Fixture requires an ordered subscription update");
      expect(await claimStripeEvent(id, ev.type, receipt)).toBe("claimed");
      const deps = {
        async isBoundPartnerApiSubscription() { return false; },
        findTenantByStripeCustomerId,
        applyBillingSignal,
        billingDeps: () => ({ ...defaultBillingDeps(receipt), audit: async () => {} }),
        revocationDeps: () => ({
          findPartnerSubscriptionsBySubId: async () => [],
          findPlgTenantForSubscription: async () => null,
        } as unknown as PartnerKeyRevocationDeps),
        churnHubCheckout: (tenant: string, email: string) => churnHubCheckout(tenant, email, receipt),
        expireHubUserByEmail: (email: string, tenantId: string) => expireHubUserByEmail(email, { ...receipt, tenantId }),
        syncHubUserPlanByEmail: async (email: string, plan: "solo_tech" | "plant_team" | "technician_free", tenantId: string, customer: string) => {
          if (plan === "technician_free") throw new Error("Fixture requires a paid plan");
          await recordHubBillingGrant(receipt, plan);
          if (!await restoreBoundHubCheckout(tenantId, email, customer, receipt, plan)) return { matched: 0, stale: true };
          return syncHubUserPlanByEmail(email, plan, { ...receipt, tenantId });
        },
        env: { STRIPE_PRICE_PLANT_MONTHLY: "price_fixture_plant" },
      };
      return { receipt, process: () => handleSubscriptionUpdatedWebhook(ev, deps, recoveredInvoice ? snapshot : undefined),
        paidPlan: paidHubPlan(snapshot, deps.env),
      };
    }

    const grace = await subscriptionUpdate("evt_web_tier_past_due", 600, "past_due");
    expect((await grace.process()).planSyncOutcome.action).toBe("none");
    expect(await fixtureState()).toEqual(["active", fixtureSub, "approved", "plant_team"]);

    const unpaid = await subscriptionUpdate("evt_web_tier_unpaid", 602, "unpaid");
    expect((await unpaid.process()).planSyncOutcome.action).toBe("expired");
    expect(await fixtureState()).toEqual(["churned", fixtureSub, "approved", "technician_free"]);
    const stalePaid = await subscriptionUpdate("evt_web_tier_stale_paid", 601, "active");
    expect((await stalePaid.process()).planSyncOutcome.action).toBe("none");
    expect(await fixtureState()).toEqual(["churned", fixtureSub, "approved", "technician_free"]);

    const unrelatedSku = await subscriptionUpdate("evt_web_tier_other_sku", 603, "active", "price_unrelated");
    expect((await unrelatedSku.process()).planSyncOutcome.action).toBe("none");
    const recovered = await subscriptionUpdate("evt_web_tier_recovered", 604, "active", "price_fixture_plant", true);
    expect(recovered.paidPlan).toBe("plant_team");
    expect((await recovered.process()).planSyncOutcome.action).toBe("synced");
    expect(await fixtureState()).toEqual(["active", fixtureSub, "approved", "plant_team"]);
    await unpaid.process();
    expect(await fixtureState()).toEqual(["active", fixtureSub, "approved", "plant_team"]);

    const incomplete = await subscriptionUpdate("evt_web_tier_incomplete_expired", 605, "incomplete_expired");
    expect((await incomplete.process()).planSyncOutcome.action).toBe("expired");
    expect(await fixtureState()).toEqual(["churned", fixtureSub, "approved", "technician_free"]);
    const cancelled = await subscriptionUpdate("evt_web_tier_cancelled", 606, "canceled");
    expect((await cancelled.process()).planSyncOutcome.action).toBe("expired");
    const replacementSub = "sub_terminal_update_replacement";
    const replacement = event("evt_web_tier_replacement", 607, replacementSub, false);
    expect(await replacement.claim()).toBe("claimed");
    await recordHubBillingGrant(replacement.receipt, "plant_team");
    expect(await bindPaidHubCheckout(fixtureTenantId, fixtureEmail, customerId, replacement.receipt, "plant_team")).toBe(true);
    const lateOldPaid = await subscriptionUpdate("evt_web_tier_paid_after_replacement", 608, "active");
    await recordHubBillingGrant(lateOldPaid.receipt, "plant_team");
    expect(await restoreBoundHubCheckout(fixtureTenantId, fixtureEmail, customerId, lateOldPaid.receipt, "plant_team")).toBe(false);
    expect((await lateOldPaid.process()).planSyncOutcome.action).toBe("none");
    expect(await fixtureState()).toEqual(["active", replacementSub, "approved", "technician_free"]);
  });

  test("Atlas requires a current Plant grant or explicit non-Stripe Atlas integration", async () => {
    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier, cmms_tier, cmms_provider, stripe_customer_id, stripe_subscription_id,
                               atlas_company_id, atlas_user_id)
      VALUES ('atlas-generic', 'generic@example.invalid', 'active', 'base', 'atlas', NULL, NULL, 42, 7),
             ('atlas-manual', 'manual@example.invalid', 'active', 'integrated', 'atlas', NULL, NULL, 42, 7),
             ('atlas-external', 'external@example.invalid', 'active', 'integrated', 'external', NULL, NULL, 42, 7),
             ('atlas-stripe', 'stripe@example.invalid', 'active', 'integrated', 'atlas', 'cus_atlas', 'sub_atlas', 42, 7)
    `);
    await expect(readAtlasEntitledTenant("atlas-generic")).resolves.toBeNull();
    await expect(readAtlasEntitledTenant("atlas-manual")).resolves.toEqual({
      id: "atlas-manual", email: "manual@example.invalid", atlas_company_id: 42, atlas_user_id: 7,
    });
    await expect(readAtlasEntitledTenant("atlas-external")).resolves.toBeNull();
    await expect(readAtlasEntitledTenant("atlas-stripe")).resolves.toBeNull();

    const solo = event("evt_atlas_solo", 400, "sub_atlas", false);
    expect(await solo.claim()).toBe("claimed");
    await recordHubBillingGrant(solo.receipt, "solo_tech");
    await expect(readAtlasEntitledTenant("atlas-stripe")).resolves.toBeNull();

    const plant = event("evt_atlas_plant", 401, "sub_atlas", false);
    expect(await plant.claim()).toBe("claimed");
    await recordHubBillingGrant(plant.receipt, "plant_team");
    await expect(readAtlasEntitledTenant("atlas-stripe")).resolves.toMatchObject({ id: "atlas-stripe" });
    await localQuery("UPDATE plg_tenants SET stripe_subscription_id = 'sub_replaced' WHERE id = 'atlas-stripe'");
    await expect(readAtlasEntitledTenant("atlas-stripe")).resolves.toBeNull();
    await localQuery("UPDATE plg_tenants SET stripe_subscription_id = 'sub_atlas' WHERE id = 'atlas-stripe'");

    const cancelled = event("evt_atlas_cancelled", 402, "sub_atlas", true);
    expect(await cancelled.claim()).toBe("claimed");
    await expect(readAtlasEntitledTenant("atlas-stripe")).resolves.toBeNull();
    await localQuery("UPDATE plg_tenants SET deleted_at = NOW() WHERE id = 'atlas-manual'");
    await expect(readAtlasEntitledTenant("atlas-manual")).resolves.toBeNull();
  });

  test("Atlas Web routes verify plan and use the bound tenant's Atlas session", async () => {
    const soloId = "41000000-0000-4000-8000-000000000001";
    const plantId = "41000000-0000-4000-8000-000000000002";
    const plantEmail = "route-plant@example.invalid";
    await localQuery(`
      INSERT INTO plg_tenants (id, email, tier, stripe_customer_id, stripe_subscription_id,
                               atlas_company_id, atlas_user_id, atlas_provisioning_status)
      VALUES ($1, 'route-solo@example.invalid', 'active', 'cus_route_solo', 'sub_route_solo', 50, 7, 'ok'),
             ($2, $3, 'active', 'cus_route_plant', 'sub_route_plant', 51, 8, 'ok')
    `, [soloId, plantId, plantEmail]);
    const solo = event("evt_route_solo", 410, "sub_route_solo", false);
    const plant = event("evt_route_plant", 410, "sub_route_plant", false);
    expect(await solo.claim()).toBe("claimed");
    expect(await plant.claim()).toBe("claimed");
    await recordHubBillingGrant(solo.receipt, "solo_tech");
    await recordHubBillingGrant(plant.receipt, "plant_team");

    const fixtureEnv = {
      ATLAS_API_URL: "http://atlas-fixture.invalid",
      ATLAS_PASSWORD_DERIVATION_KEY: "test-derivation-key",
      MCP_REST_API_KEY: undefined,
      NEON_DATABASE_URL: process.env.NEON_DATABASE_URL,
      OLLAMA_BASE_URL: "http://ollama-fixture.invalid",
      PIPELINE_API_KEY: undefined,
      PIPELINE_URL: "http://pipeline-fixture.invalid",
      PLG_JWT_SECRET: "test-web-journey-secret",
      PLG_POSTHOG_KEY: undefined,
      RESEND_API_KEY: undefined,
    };
    const keys = Object.keys(fixtureEnv) as (keyof typeof fixtureEnv)[];
    const savedEnv = keys.map((key) => [key, process.env[key]] as const);
    const previousGlobalFetch = globalThis.fetch;
    const atlasCalls: string[] = [];
    let companyId = 51;
    try {
      for (const key of keys) {
        const value = fixtureEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.hostname === "ollama-fixture.invalid" && url.pathname === "/api/embeddings") {
          return Response.json({ embedding: [0.25] });
        }
        if (url.hostname === "pipeline-fixture.invalid" && url.pathname === "/v1/chat/completions") {
          return Response.json({ choices: [{ message: { content: "WO RECOMMENDED: Inspect bearing" } }] });
        }
        if (url.hostname !== "atlas-fixture.invalid") throw new Error(`Unexpected external fetch: ${url.origin}`);
        atlasCalls.push(url.pathname);
        if (url.pathname === "/auth/signin") {
          expect(JSON.parse(String(init?.body)).email).toBe(plantEmail);
          return Response.json({ accessToken: "fixture-atlas-session", companyId, userId: 8 });
        }
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-atlas-session");
        return Response.json({ id: 1 });
      }) as typeof fetch;
      // Import the real app without starting database migration or its scheduler.
      delete process.env.NEON_DATABASE_URL;
      const { app } = await import("../server.js");
      process.env.NEON_DATABASE_URL = fixtureEnv.NEON_DATABASE_URL;
      // Stale Atlas claims on a valid Web token cannot substitute for current plan and tenant binding.
      const auth = async (tenantId: string, email: string) => new Headers({ Authorization: `Bearer ${await signToken({
        tenantId, email, tier: "active", atlasCompanyId: 999, atlasUserId: 999, atlasRole: "ADMIN",
      })}` });
      const soloHeaders = await auth(soloId, "route-solo@example.invalid");
      const plantHeaders = await auth(plantId, plantEmail);
      await expect(app.request("/admin/qr-analytics", { headers: soloHeaders })).resolves.toMatchObject({ status: 403 });
      await expect(app.request("/admin/qr-analytics", { headers: plantHeaders })).resolves.toMatchObject({ status: 200 });
      const setChannels = (channels: string[]) => app.request("/api/admin/channels", {
        method: "POST", headers: plantHeaders, body: JSON.stringify({ enabled_channels: channels }),
      });
      await expect(setChannels(["openwebui"])).resolves.toMatchObject({ status: 200 });
      const legacyId = "41000000-0000-4000-8000-000000000003";
      const legacyEmail = "route-atlas-legacy@example.invalid";
      await localQuery(`
        INSERT INTO plg_tenants (id, email, tier, cmms_tier, cmms_provider)
        VALUES ($1, $2, 'active', 'integrated', 'atlas')
      `, [legacyId, legacyEmail]);
      await expect(app.request("/admin/qr-analytics", { headers: await auth(legacyId, legacyEmail) }))
        .resolves.toMatchObject({ status: 200 });
      const routes = [
        { path: "/api/cmms/login", method: "GET" },
        { path: "/api/cmms/import-csv", method: "POST" },
        { path: "/demo/tenant-work-orders", method: "GET" },
        { path: "/api/activation/retry", method: "POST" },
      ];
      for (const { path, method } of routes) {
        const result = await app.request(path, { method, headers: soloHeaders });
        expect(result.status).toBe(403);
        expect(await result.json()).toMatchObject({ code: "plan_upgrade_required" });
      }
      expect(atlasCalls).toEqual([]);
      const chat = (headers: Headers) => app.request("/api/mira/chat", {
        method: "POST", headers, body: JSON.stringify({ query: "What should I inspect?" }),
      });
      const soloChat = await chat(soloHeaders);
      expect(soloChat.status).toBe(200);
      expect(soloChat.headers.get("X-WO-Created")).toBe("");
      expect(await soloChat.text()).toContain("Inspect bearing");
      expect(atlasCalls).toEqual([]);

      const login = await app.request("/api/cmms/login", { headers: plantHeaders });
      expect(login.status).toBe(302);
      expect(new URL(login.headers.get("Location")!).hash).toContain("companyId=51&userId=8");
      const list = await app.request("/demo/tenant-work-orders", { headers: plantHeaders });
      expect(list.status).toBe(200);
      const form = new FormData();
      form.set("file", new File(["title,description\nInspect bearing,Check vibration\n"], "fixture.csv"));
      const imported = await app.request("/api/cmms/import-csv", { method: "POST", headers: plantHeaders, body: form });
      expect(imported.status).toBe(200);
      expect(await imported.json()).toMatchObject({ imported: 1, failed: 0 });
      expect(atlasCalls).toEqual(["/auth/signin", "/auth/signin", "/work-orders/search", "/auth/signin", "/work-orders"]);
      const plantChat = await chat(plantHeaders);
      expect(plantChat.status).toBe(200);
      expect(plantChat.headers.get("X-WO-Created")).toBe('{"id":1}');
      expect(await plantChat.text()).toContain("Inspect bearing");
      expect(atlasCalls.slice(5)).toEqual(["/auth/signin", "/work-orders"]);

      const retry = await app.request("/api/activation/retry", { method: "POST", headers: plantHeaders });
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ result: { atlas: "ok", demo: "ok", email: "failed" } });
      expect(atlasCalls.slice(7)).toContain("/assets");
      expect(atlasCalls).not.toContain("/auth/signup");

      companyId = 52;
      const listCount = atlasCalls.filter((path) => path === "/work-orders/search").length;
      const mismatched = await app.request("/demo/tenant-work-orders", { headers: plantHeaders });
      expect(mismatched.status).toBe(500);
      expect(atlasCalls.filter((path) => path === "/work-orders/search")).toHaveLength(listCount);

      const cancelled = event("evt_route_plant_cancelled", 411, "sub_route_plant", true);
      beforeChannelWrite = async () => { expect(await cancelled.claim()).toBe("claimed"); };
      await expect(setChannels(["guest"])).resolves.toMatchObject({ status: 403 });
      expect((await localQuery("SELECT enabled_channels FROM tenant_channel_config WHERE tenant_id = $1", [plantId])).rows)
        .toEqual([[["openwebui"]]]);
      await expect(app.request("/admin/qr-analytics", { headers: plantHeaders })).resolves.toMatchObject({ status: 403 });
    } finally {
      beforeChannelWrite = undefined;
      globalThis.fetch = previousGlobalFetch;
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
