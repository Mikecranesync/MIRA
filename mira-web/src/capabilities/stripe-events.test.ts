/**
 * Stripe event ledger: a redelivered webhook must be a no-op, a failed one
 * must be retryable, and a crashed claim must not block a payment forever.
 * The fake DB routes by SQL text (not call order) so schema-ensure queries
 * cannot shift the scripted answers.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { mockNeon } from "../lib/__tests__/neon-fixture.js";

type Route = [RegExp, (values: unknown[]) => unknown[]];
let routes: Route[];
let seen: string[];

mockNeon(() => ({
  neon: () => (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    seen.push(text);
    for (const [re, answer] of routes) if (re.test(text)) return Promise.resolve(answer(values));
    return Promise.resolve([]);
  },
}));

beforeEach(() => {
  seen = [];
  routes = [];
  process.env.NEON_DATABASE_URL = "postgresql://fake:fake@fake/fake";
});

async function load() {
  return await import("./stripe-events");
}

describe("claimStripeEvent", () => {
  test("first delivery is claimed", async () => {
    routes = [[/INSERT INTO plg_stripe_events/, () => [{ event_id: "evt_1" }]]];
    const { claimStripeEvent } = await load();
    expect(await claimStripeEvent("evt_1", "checkout.session.completed")).toBe("claimed");
  });

  test("redelivery of a finished event is a duplicate and does no work", async () => {
    routes = [
      [/INSERT INTO plg_stripe_events/, () => []], // ON CONFLICT DO NOTHING -> nothing inserted
      [/SELECT status FROM plg_stripe_events/, () => [{ status: "done" }]],
    ];
    const { claimStripeEvent } = await load();
    expect(await claimStripeEvent("evt_1", "checkout.session.completed")).toBe("duplicate");
    expect(seen.some((s) => /UPDATE plg_stripe_events/.test(s))).toBe(false); // never reclaimed
  });

  test("a concurrent in-flight delivery is in_progress (Stripe retries later)", async () => {
    routes = [
      [/INSERT INTO plg_stripe_events/, () => []],
      [/SELECT status FROM plg_stripe_events/, () => [{ status: "processing" }]],
      [/UPDATE plg_stripe_events/, () => []], // not stale -> reclaim matches 0 rows
    ];
    const { claimStripeEvent } = await load();
    expect(await claimStripeEvent("evt_1", "checkout.session.completed")).toBe("in_progress");
  });

  test("a stale 'processing' claim from a crashed worker is re-claimed", async () => {
    routes = [
      [/INSERT INTO plg_stripe_events/, () => []],
      [/SELECT status FROM plg_stripe_events/, () => [{ status: "processing" }]],
      [/UPDATE plg_stripe_events/, () => [{ event_id: "evt_1" }]],
    ];
    const { claimStripeEvent } = await load();
    expect(await claimStripeEvent("evt_1", "checkout.session.completed")).toBe("claimed");
  });
});

describe("ledger writes", () => {
  test("markStripeEventDone flips the row to done", async () => {
    const { markStripeEventDone } = await load();
    await markStripeEventDone("evt_9");
    const sqlText = seen.find((s) => /UPDATE plg_stripe_events/.test(s)) ?? "";
    expect(sqlText).toMatch(/status = 'done'/);
  });

  test("releaseStripeEvent only deletes unfinished claims", async () => {
    const { releaseStripeEvent } = await load();
    await releaseStripeEvent("evt_9");
    const sqlText = seen.find((s) => /DELETE FROM plg_stripe_events/.test(s)) ?? "";
    expect(sqlText).toMatch(/status = 'processing'/); // a 'done' row must survive a release
  });
});
