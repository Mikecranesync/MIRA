/**
 * Failed-payment tracking: which Stripe events mean "past due" / "recovered",
 * and that a real change is recorded once, audited once, with no access change.
 */
import { describe, test, expect } from "bun:test";
import type Stripe from "stripe";
import {
  applyBillingSignal,
  billingSignalFromEvent,
  type BillingStatus,
  type BillingStatusDeps,
} from "./billing-status";

const ev = (type: string, object: Record<string, unknown>) =>
  ({ id: "evt_1", type, data: { object } }) as unknown as Stripe.Event;

describe("billingSignalFromEvent", () => {
  test("invoice.payment_failed -> past_due for the customer", () => {
    const s = billingSignalFromEvent(ev("invoice.payment_failed", { id: "in_1", customer: "cus_1" }));
    expect(s).toMatchObject({ customerId: "cus_1", status: "past_due", reference: "in_1" });
  });

  test("invoice.paid and invoice.payment_succeeded -> ok", () => {
    for (const type of ["invoice.paid", "invoice.payment_succeeded"]) {
      const s = billingSignalFromEvent(ev(type, { id: "in_2", customer: "cus_1" }));
      expect(s).toMatchObject({ customerId: "cus_1", status: "ok" });
    }
  });

  test("subscription.updated maps past_due/unpaid -> past_due and active/trialing -> ok", () => {
    const status = (st: string) =>
      billingSignalFromEvent(ev("customer.subscription.updated", { id: "sub_1", customer: "cus_1", status: st }))?.status;
    expect(status("past_due")).toBe("past_due");
    expect(status("unpaid")).toBe("past_due");
    expect(status("active")).toBe("ok");
    expect(status("trialing")).toBe("ok");
  });

  test("subscription.updated with other states (e.g. canceled) is not a billing signal", () => {
    // 'canceled' is handled by customer.subscription.deleted, not here.
    expect(billingSignalFromEvent(ev("customer.subscription.updated", { id: "s", customer: "c", status: "canceled" }))).toBeNull();
  });

  test("works without tenant_id metadata and accepts an expanded customer object", () => {
    const s = billingSignalFromEvent(ev("invoice.payment_failed", { id: "in_3", customer: { id: "cus_9" } }));
    expect(s?.customerId).toBe("cus_9");
  });

  test("missing customer or unrelated event -> null", () => {
    expect(billingSignalFromEvent(ev("invoice.payment_failed", { id: "in_4", customer: null }))).toBeNull();
    expect(billingSignalFromEvent(ev("checkout.session.completed", { id: "cs_1", customer: "cus_1" }))).toBeNull();
  });
});

function fakeDeps(opts: { tenantId: string | null; changes: boolean }) {
  const calls = { set: [] as Array<[string, BillingStatus]>, audits: [] as Array<{ action: string }> };
  const deps: BillingStatusDeps = {
    findTenantIdByCustomer: async () => opts.tenantId,
    setBillingStatus: async (id, status) => {
      calls.set.push([id, status]);
      return opts.changes;
    },
    audit: async (e) => void calls.audits.push({ action: e.action }),
  };
  return { deps, calls };
}

describe("applyBillingSignal", () => {
  const failed = { customerId: "cus_1", status: "past_due" as const, reference: "in_1", reason: "invoice.payment_failed" };

  test("a real change is stored and audited once", async () => {
    const { deps, calls } = fakeDeps({ tenantId: "t1", changes: true });
    expect(await applyBillingSignal(failed, deps)).toEqual({ applied: true, tenantId: "t1", status: "past_due" });
    expect(calls.audits).toEqual([{ action: "billing.payment_failed" }]);
  });

  test("recovery is audited as payment_recovered", async () => {
    const { deps, calls } = fakeDeps({ tenantId: "t1", changes: true });
    await applyBillingSignal({ ...failed, status: "ok", reason: "invoice.paid" }, deps);
    expect(calls.audits).toEqual([{ action: "billing.payment_recovered" }]);
  });

  test("control: an unchanged status writes no audit row (no duplicate noise)", async () => {
    const { deps, calls } = fakeDeps({ tenantId: "t1", changes: false });
    expect(await applyBillingSignal(failed, deps)).toEqual({ applied: false, why: "unchanged" });
    expect(calls.audits).toHaveLength(0);
  });

  test("an unknown customer is skipped without error", async () => {
    const { deps, calls } = fakeDeps({ tenantId: null, changes: true });
    expect(await applyBillingSignal(failed, deps)).toEqual({ applied: false, why: "no_tenant" });
    expect(calls.set).toHaveLength(0);
  });
});
