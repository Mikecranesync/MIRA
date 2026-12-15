import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { neonConfig } from "@neondatabase/serverless";
import type Stripe from "stripe";
import {
  bindPaidHubCheckout,
  claimStripeEvent,
  churnHubCheckout,
  recordHubBillingGrant,
  releaseStripeEvent,
  stripeBillingOrder,
} from "./stripe-events.js";
import { expireHubUserByEmail, syncHubUserPlanByEmail } from "../lib/hub-user-activation.js";
import { reconcilePendingHubProvisioning, recordPendingHubProvisioning } from "../lib/hub-provisioning-queue.js";

const socket = process.env.MIRA_BILLING_ORDER_TEST_SOCKET;
const port = Number(process.env.MIRA_BILLING_ORDER_TEST_PORT);
type Query = { query: string; params?: unknown[] };
type QueryResult = { fields: { name: string; dataTypeID: number }[]; rows: unknown[][]; rowCount: number };
type LocalConnection = {
  query(options: string | { text: string; values?: unknown[]; rowMode: "array" }): Promise<QueryResult>;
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
    neonConfig.fetchFunction = async (_url, request) => {
      const payload = JSON.parse(String(request?.body)) as Query | { queries: Query[] };
      const client = await pool.connect();
      try {
        if (!("queries" in payload)) {
          return Response.json(await client.query({ text: payload.query, values: payload.params, rowMode: "array" }));
        }
        expect(new Headers(request?.headers).get("Neon-Batch-Isolation-Level")).toBe("ReadCommitted");
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const results: QueryResult[] = [];
        for (const query of payload.queries) {
          results.push(await client.query({ text: query.query, values: query.params, rowMode: "array" }));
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
          id text PRIMARY KEY, email text NOT NULL, tier text NOT NULL,
          stripe_customer_id text, stripe_subscription_id text
        );
        CREATE TABLE hub_tenants (id text PRIMARY KEY, owner_user_id text, signup_offer text);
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

  test("a terminal receipt survives retry and fences a delayed paid result before it binds", async () => {
    const paid = event("evt_z_paid_first", 100, "sub_never_bound", false);
    const cancelled = event("evt_a_cancel_first", 100, "sub_never_bound", true);
    expect(await paid.claim()).toBe("claimed");
    expect(await cancelled.claim()).toBe("claimed");
    await releaseStripeEvent(cancelled.receipt.eventId, true);
    await recordHubBillingGrant(paid.receipt, "plant_team");
    expect(await bindPaidHubCheckout(tenantId, email, "cus_fixture", paid.receipt, "plant_team")).toBe(false);
    expect(await cancelled.claim()).toBe("claimed");
    expect((await localQuery("SELECT tier, stripe_subscription_id FROM plg_tenants")).rows).toEqual([["pending", null]]);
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
});
