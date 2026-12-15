/**
 * hub-user-activation tests.
 *
 * We don't need a live NeonDB — we mock @neondatabase/serverless's `neon`
 * to capture the SQL the helpers issue and assert the shape. The real
 * SQL is exercised by the schema in mira-hub/src/lib/users.ts (status
 * column, email_lower generated column).
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mockNeon } from "./neon-fixture.js";

let capturedQueries: Array<{ strings: TemplateStringsArray; values: unknown[] }>;
let scriptedReturns: Array<unknown[]>;
let transactionIsolation: string | undefined;

mockNeon(() => ({
  neon: () => {
    const query = (strings: TemplateStringsArray, ...values: unknown[]) => {
      capturedQueries.push({ strings, values });
      if (strings.join("?").startsWith("SELECT id FROM hub_users WHERE email_lower = LOWER(")) {
        return Promise.resolve([]);
      }
      const next = scriptedReturns.shift() ?? [];
      return Promise.resolve(next);
    };
    return Object.assign(query, {
      transaction: (queries: Promise<unknown[]>[], options: { isolationLevel: string }) => {
        transactionIsolation = options.isolationLevel;
        return Promise.all(queries);
      },
    });
  },
}));

beforeEach(() => {
  capturedQueries = [];
  scriptedReturns = [];
  transactionIsolation = undefined;
  process.env.NEON_DATABASE_URL = "postgresql://fake:fake@fake/fake";
});

afterEach(() => {
  delete process.env.NEON_DATABASE_URL;
});

describe("activateHubUserByEmail", () => {
  test("returns matched=0 for empty email without touching DB", async () => {
    const { activateHubUserByEmail } = await import("../hub-user-activation");
    const out = await activateHubUserByEmail("   ");
    expect(out.matched).toBe(0);
    expect(capturedQueries.length).toBe(0);
  });

  test("issues an UPDATE that sets status to approved and clears trial_expires_at", async () => {
    scriptedReturns = [[{ id: "user-123" }]];
    const { activateHubUserByEmail } = await import("../hub-user-activation");
    const out = await activateHubUserByEmail("Mike@Factorylm.com");
    expect(out.matched).toBe(1);
    expect(capturedQueries.length).toBe(1);
    const sql = capturedQueries[0].strings.join("?");
    expect(sql).toContain("UPDATE hub_users");
    expect(sql).toContain("status = 'approved'");
    expect(sql).toContain("trial_expires_at = NULL");
    expect(sql).toContain("email_lower = LOWER(");
    expect(capturedQueries[0].values).toEqual(["Mike@Factorylm.com"]);
  });

  test("returns matched=0 when no rows affected (user not yet on Hub)", async () => {
    scriptedReturns = [[]];
    const { activateHubUserByEmail } = await import("../hub-user-activation");
    const out = await activateHubUserByEmail("nobody@example.com");
    expect(out.matched).toBe(0);
  });

  test("throws when NEON_DATABASE_URL is unset", async () => {
    delete process.env.NEON_DATABASE_URL;
    const { activateHubUserByEmail } = await import("../hub-user-activation");
    await expect(activateHubUserByEmail("a@b.com")).rejects.toThrow(
      /NEON_DATABASE_URL/,
    );
  });
});

describe("expireHubUserByEmail", () => {
  test("locks the billing owner before restoring Free Tech Pocket and revoking paid teammates", async () => {
    scriptedReturns = [[{ id: "user-456" }, { id: "teammate-789" }]];
    const { expireHubUserByEmail } = await import("../hub-user-activation");
    const out = await expireHubUserByEmail(" paid@x.com ");
    expect(out.matched).toBe(2);
    expect(capturedQueries).toHaveLength(2);
    expect(capturedQueries[0].values).toEqual(["paid@x.com"]);
    expect(capturedQueries[0].strings.join("?")).toContain("FOR UPDATE");
    expect(transactionIsolation).toBe("ReadCommitted");
    const sql = capturedQueries[1].strings.join("?");
    expect(sql).toContain("FOR UPDATE OF u");
    expect(sql).toContain("u.email_verified_at IS NOT NULL");
    expect(sql).toContain("u.terms_accepted_at IS NOT NULL");
    expect(sql).toContain("t.owner_user_id IS NOT DISTINCT FROM u.id");
    expect(sql).toContain("COALESCE(t.owner_user_id = u.id, LOWER(COALESCE(u.role, '')) = 'owner') AS is_owner");
    expect(sql).toContain("t.signup_offer IS NOT DISTINCT FROM 'technician_free'");
    expect(sql).toContain("buyer.is_owner AND u.tenant_id = buyer.tenant_id");
    expect(sql).toContain("UPDATE hub_users");
    expect(sql).toContain("u.status = 'approved'");
    expect(sql).toContain("u.plan IN ('solo_tech', 'plant_team')");
    expect(sql).toContain("SET status = 'expired'");
    expect(sql).toContain("SET plan = 'technician_free'");
    expect(sql).toContain("credential_epoch = COALESCE(u.credential_epoch, 0) + 1");
  });

  test("reports already revoked users as matched without expiring the free owner or bumping epochs again", async () => {
    scriptedReturns = [[{ id: "free-owner" }, { id: "expired-member" }]];
    const { expireHubUserByEmail } = await import("../hub-user-activation");
    const out = await expireHubUserByEmail("paid@x.com");
    expect(out.matched).toBe(2);
    const sql = capturedQueries[1].strings.join("?");
    expect(sql).toContain("LOWER(COALESCE(u.status, '')) <> 'admin'");
    expect(sql).toContain("u.status IN ('pending', 'trial', 'approved')");
    expect(sql).toContain("AND NOT (affected.keep_free_workspace AND u.status = 'approved'");
    expect(sql).toContain("COALESCE(u.plan, '') IN ('technician_free', 'solo_tech', 'plant_team')");
    expect(sql).toContain("SELECT id FROM affected");
  });

  test("returns matched=0 for empty email", async () => {
    const { expireHubUserByEmail } = await import("../hub-user-activation");
    const out = await expireHubUserByEmail("");
    expect(out.matched).toBe(0);
    expect(capturedQueries.length).toBe(0);
  });
});

describe("hubPlanFromStripeCheckout & plan-aware activateHubUserByEmail", () => {
  test("only an unambiguous purchased price can prove a Hub tier", async () => {
    const { hubPlanFromStripeCheckout, hubPlanFromStripeSubscription } = await import("../hub-user-activation");
    const env = {
      STRIPE_PRICE_SOLO_MONTHLY: "price_solo_29",
      STRIPE_PRICE_PLANT_MONTHLY: "price_plant_499",
    };
    expect(hubPlanFromStripeCheckout(["price_solo_29"], env)).toBe("solo_tech");
    expect(hubPlanFromStripeCheckout(["price_plant_499"], env)).toBe("plant_team");
    for (const prices of [[], ["price_other"], ["price_solo_29", "price_plant_499"]]) {
      expect(hubPlanFromStripeCheckout(prices, env)).toBeNull();
      expect(hubPlanFromStripeSubscription({
        metadata: { mira_plan: "plant-team" }, items: { data: prices.map((price) => ({ price })) },
      }, env)).toBeNull();
    }
    expect(hubPlanFromStripeCheckout(["price_solo_29"], {
      ...env, STRIPE_PRICE_PLANT_MONTHLY: "price_solo_29",
    })).toBeNull();
  });

  test("persists hub_users.plan when plan is passed to activateHubUserByEmail", async () => {
    scriptedReturns = [[{ id: "user-789" }]];
    const { activateHubUserByEmail } = await import("../hub-user-activation");
    const out = await activateHubUserByEmail("buyer@plant.com", "plant_team");
    expect(out.matched).toBe(1);
    const sql = capturedQueries[0].strings.join("?");
    expect(sql).toContain("status = 'approved'");
    expect(sql).toContain("plan = ?");
    expect(capturedQueries[0].values).toEqual(["plant_team", "buyer@plant.com"]);
  });
});

describe("hubPlanFromStripeSubscription & customer.subscription.updated tier sync", () => {
  const ENV = {
    STRIPE_PRICE_SOLO_MONTHLY: "price_solo_29",
    STRIPE_PRICE_PLANT_MONTHLY: "price_plant_499",
  };

  test("prefers active line-item price ID over stale metadata.mira_plan on Billing Portal upgrades & downgrades", async () => {
    const { hubPlanFromStripeSubscription } = await import("../hub-user-activation");
    // User originally bought Solo Tech (stale metadata) and upgraded to Plant Team in Billing Portal
    expect(
      hubPlanFromStripeSubscription(
        {
          metadata: { mira_plan: "solo-tech" },
          items: { data: [{ price: { id: "price_plant_499" } }] },
        },
        ENV,
      ),
    ).toBe("plant_team");

    // User originally bought Plant Team (stale metadata) and downgraded to Solo Tech in Billing Portal
    expect(
      hubPlanFromStripeSubscription(
        {
          metadata: { mira_plan: "plant-team" },
          items: { data: [{ price: { id: "price_solo_29" } }] },
        },
        ENV,
      ),
    ).toBe("solo_tech");
  });

  test("syncHubUserPlanByEmail protects admins, avoids approving pending rows on plant_team, and expires teammates on solo_tech downgrade", async () => {
    scriptedReturns = [[{ id: "owner-1" }, { id: "member-2" }]];
    const { syncHubUserPlanByEmail } = await import("../hub-user-activation");
    const outPlant = await syncHubUserPlanByEmail("owner@plant.com", "plant_team");
    expect(outPlant.matched).toBe(2);
    const plantSql = capturedQueries[1].strings.join("?");
    expect(plantSql).toContain("LOWER(COALESCE(status, '')) <> 'admin'");
    expect(plantSql).toContain("status IN ('approved', 'trial')");
    expect(plantSql).toContain("COALESCE(t.owner_user_id = buyer.id, LOWER(COALESCE(buyer.role, '')) = 'owner')");

    // Downgrade to 1-seat solo_tech keeps buyer approved and expires non-owner teammates
    capturedQueries.length = 0;
    scriptedReturns = [[{ id: "owner-1" }], [{ id: "member-2" }]];
    const outSolo = await syncHubUserPlanByEmail("owner@plant.com", "solo_tech");
    expect(outSolo.matched).toBe(1);
    expect(capturedQueries.length).toBe(2);
    expect(capturedQueries[0].strings.join("?")).toContain("FOR UPDATE");
    expect(capturedQueries[1].strings.join("?")).toContain("plan = 'solo_tech'");
    const expireSql = capturedQueries[1].strings.join("?");
    expect(expireSql).toContain("WITH buyer AS");
    expect(expireSql).toContain("SELECT id FROM buyer");
    expect(expireSql).toContain("status = 'expired'");
    expect(expireSql).toContain("email_lower <> LOWER(");
    expect(expireSql).toContain("credential_epoch = COALESCE(credential_epoch, 0) + 1");
    expect(expireSql).toContain("LOWER(COALESCE(status, '')) <> 'admin'");
    expect(expireSql).toContain("COALESCE(t.owner_user_id = buyer.id, LOWER(COALESCE(buyer.role, '')) = 'owner')");
  });

  test("handleSubscriptionUpdatedWebhook syncs upgrade, downgrade, and terminal cancellation without leaking to non-Hub products", async () => {
    const { handleSubscriptionUpdatedWebhook } = await import(
      "../../capabilities/partner-key-revocation"
    );
    const synced: Array<{ email: string; plan: string }> = [];
    const expired: string[] = [];
    const churned: string[] = [];

    const makeDeps = () => ({
      isBoundPartnerApiSubscription: async () => false,
      findTenantByStripeCustomerId: async (cid: string) =>
        cid === "cus_hub_1"
          ? { id: "t-1", email: "tech@plant.com", tier: "active", stripe_customer_id: cid, stripe_subscription_id: "sub_hub_1" }
          : null,
      applyBillingSignal: async () => ({ updated: true } as never),
      billingDeps: () => ({} as never),
      revocationDeps: () => ({
        findPartnerSubscriptionsBySubId: async () => [],
        findPartnerSubscriptionsByCustomerId: async () => [],
        findPlgTenantForSubscription: async () => null,
        findHubTenantIdsByEmail: async () => [],
        disableKeysByIds: async () => [],
        disableKeysByTenantIds: async () => [],
        markPartnerSubscriptionsRevoked: async () => undefined,
        recordAuditEvent: async () => undefined,
      } as never),
      syncHubUserPlanByEmail: async (email: string, plan: string) => {
        synced.push({ email, plan });
        return { matched: 1 };
      },
      churnHubCheckout: async (tenantId: string) => { churned.push(tenantId); },
      expireHubUserByEmail: async (email: string) => {
        expired.push(email);
        return { matched: 1 };
      },
      env: ENV,
    });

    // 1. Upgrade Solo Tech -> Plant Team (even with stale metadata)
    const up = await handleSubscriptionUpdatedWebhook(
      {
        id: "evt_up",
        type: "customer.subscription.updated",
        data: {
          object: {
            id: "sub_hub_1",
            customer: "cus_hub_1",
            status: "active",
            metadata: { mira_plan: "solo-tech", product: "drive-commander-pro" },
            items: { data: [{ price: { id: "price_plant_499" } }] },
          },
        },
      } as never,
      makeDeps(),
    );
    expect(up.planSyncOutcome).toEqual({ action: "synced", plan: "plant_team", matched: 1 });

    // Payment can finish after the price update. The event object remains
    // an invoice for the billing audit. Only the refreshed subscription grants.
    const recovered = await handleSubscriptionUpdatedWebhook(
      { id: "evt_paid", type: "invoice.paid", data: { object: {
        id: "in_paid", customer: "cus_hub_1", status: "paid",
      } } } as never,
      makeDeps(),
      { id: "sub_hub_1", customer: "cus_hub_1", status: "active",
        latest_invoice: { id: "in_paid", status: "paid" },
        items: { data: [{ price: { id: "price_plant_499" } }] },
      } as never,
    );
    expect(recovered.planSyncOutcome).toEqual({ action: "synced", plan: "plant_team", matched: 1 });
    expect(synced.pop()).toEqual({ email: "tech@plant.com", plan: "plant_team" });

    // 2. Downgrade Plant Team -> Solo Tech
    const down = await handleSubscriptionUpdatedWebhook(
      {
        id: "evt_down",
        type: "customer.subscription.updated",
        data: {
          object: {
            id: "sub_hub_1",
            customer: "cus_hub_1",
            status: "active",
            metadata: { mira_plan: "plant-team" },
            items: { data: [{ price: { id: "price_solo_29" } }] },
          },
        },
      } as never,
      makeDeps(),
    );
    expect(down.planSyncOutcome).toEqual({ action: "synced", plan: "solo_tech", matched: 1 });

    // 3. Terminal status -> expires Hub user immediately
    const term = await handleSubscriptionUpdatedWebhook(
      {
        id: "evt_cancel",
        type: "customer.subscription.updated",
        data: {
          object: {
            id: "sub_hub_1",
            customer: "cus_hub_1",
            status: "canceled",
            metadata: { mira_plan: "solo-tech", product: "partner-api" },
            items: { data: [{ price: { id: "price_solo_29" } }] },
          },
        },
      } as never,
      makeDeps(),
    );
    expect(term.planSyncOutcome).toEqual({ action: "expired", matched: 1 });

    // 4. Standalone partner-api & drive-commander-pro updates MUST NOT sync or expire Hub users
    for (const product of ["partner-api", "drive-commander-pro"]) {
      const nonHub = await handleSubscriptionUpdatedWebhook(
        {
          id: `evt_nonhub_${product}`,
          type: "customer.subscription.updated",
          data: {
            object: {
              id: "sub_other_99",
              customer: "cus_hub_1",
              status: "canceled",
              metadata: { product },
            },
          },
        } as never,
        makeDeps(),
      );
      expect(nonHub.skippedHubBilling).toBe(true);
      expect(nonHub.planSyncOutcome).toEqual({ action: "none" });
    }

    expect(synced).toEqual([
      { email: "tech@plant.com", plan: "plant_team" },
      { email: "tech@plant.com", plan: "solo_tech" },
    ]);
    expect(expired).toEqual(["tech@plant.com"]);
    expect(churned).toEqual(["t-1"]);
  });
});

describe("paidHubPlan binds the recurring price to the latest paid invoice", () => {
  const env = { STRIPE_PRICE_SOLO_MONTHLY: "price_solo", STRIPE_PRICE_PLANT_MONTHLY: "price_plant" };
  const line = (price: string, amount: number, start = 1000, end = 2000, proration = false, itemId = "si_1") => ({
    amount,
    parent: { type: "subscription_item_details",
      subscription_item_details: { subscription: "sub_1", subscription_item: itemId, proration } },
    period: { start, end },
    pricing: { type: "price_details", price_details: { price } },
  });
  const snapshot = (requested: string, ...rows: ReturnType<typeof line>[]) => ({
    id: "sub_1", status: "active", livemode: false, customer: "cus_1",
    items: { has_more: false, data: [{
      id: "si_1", current_period_start: 1000, current_period_end: 2000, price: { id: requested },
    }] },
    latest_invoice: {
      id: "in_1", status: "paid", livemode: false, customer: "cus_1",
      parent: { subscription_details: { subscription: "sub_1" } },
      status_transitions: { paid_at: 1250 },
      lines: { has_more: false, data: rows },
    },
  });

  test("a paid Solo period cannot unlock a deferred Plant upgrade", async () => {
    const { paidHubPlan } = await import("../hub-user-activation");
    for (const rows of [
      [line("price_solo", 2900)],
      [line("price_unknown", 49900)],
      [line("price_solo", 2900), line("price_plant", -49900)],
      [line("price_plant", 0)],
      [],
    ]) {
      expect(paidHubPlan(snapshot("price_plant", ...rows) as never, env)).toBeNull();
    }
  });

  test("accepts a positive paid proration and allows a downgrade without a new charge", async () => {
    const { paidHubPlan } = await import("../hub-user-activation");
    const rows = [line("price_solo", -2900), line("price_plant", 40000, 1200, 2000, true)];
    expect(paidHubPlan(snapshot("price_plant", ...rows) as never, env)).toBe("plant_team");
    expect(paidHubPlan(snapshot("price_solo", ...rows) as never, env)).toBe("solo_tech");
    expect(paidHubPlan(snapshot("price_solo", line("price_plant", 49900)) as never, env)).toBe("solo_tech");
    expect(paidHubPlan(snapshot("price_solo", line("price_solo", 2900)) as never, env)).toBe("solo_tech");
  });

  test("requires the current subscription item and applicable billing period", async () => {
    const { paidHubPlan } = await import("../hub-user-activation");
    for (const invalid of [
      line("price_plant", 49900, 1000, 2000, false, "si_other"),
      line("price_plant", 49900, 100, 1000),
      line("price_plant", 49900, 1000, 1700),
      line("price_plant", 49900, 1200, 2000),
      line("price_plant", 49900, 1300, 2000, true),
      line("price_plant", 49900, 2000, 3000, true),
    ]) {
      expect(paidHubPlan(snapshot("price_plant", invalid) as never, env)).toBeNull();
    }
  });

  test("rejects incomplete payment evidence or a different customer, subscription or mode", async () => {
    const { paidHubPlan } = await import("../hub-user-activation");
    const base = snapshot("price_plant", line("price_plant", 49900));
    const invoice = base.latest_invoice;
    for (const latest_invoice of [
      null, "in_1", { ...invoice, status: "open" }, { ...invoice, livemode: true },
      { ...invoice, customer: "cus_other" }, { ...invoice, parent: null },
      { ...invoice, parent: { subscription_details: { subscription: "sub_other" } } },
      { ...invoice, lines: { ...invoice.lines, has_more: true } },
      { ...invoice, lines: { has_more: false, data: [{ ...line("price_plant", 49900),
          parent: { invoice_item_details: { subscription: "sub_other" } } }] } },
    ]) {
      expect(paidHubPlan({ ...base, latest_invoice } as never, env)).toBeNull();
    }
    expect(paidHubPlan({ ...base, status: "past_due" } as never, env)).toBeNull();
  });
});
