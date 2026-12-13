/**
 * Failed-payment tracking for Stripe subscriptions.
 *
 * Before this module a failed renewal was invisible: `invoice.payment_failed`
 * was ignored and `customer.subscription.updated` only logged when the
 * subscription carried a `tenant_id` — direct pricing-page checkouts never do.
 *
 * This records `plg_tenants.billing_status` ('ok' | 'past_due') and writes an
 * audit row on each real change. It deliberately does NOT change `tier` or
 * any access: Stripe's own retry schedule is the grace period, and when
 * Stripe gives up it sends `customer.subscription.deleted`, which already
 * downgrades the tenant. Any earlier cut-off is a policy decision for Mike
 * (see docs/plans/2026-12-13-stripe-webhook-hardening.md).
 */

import { neon } from "@neondatabase/serverless";
import type Stripe from "stripe";
import { recordAuditEvent } from "../lib/audit.js";
import { findTenantByStripeCustomerId } from "../lib/quota.js";

export type BillingStatus = "ok" | "past_due";

export type BillingSignal = {
  customerId: string;
  status: BillingStatus;
  /** What Stripe object caused it (invoice or subscription id). */
  reference: string;
  reason: string;
};

type CustomerRef = string | { id: string } | null | undefined;

function customerIdOf(customer: CustomerRef): string {
  if (!customer) return "";
  return typeof customer === "string" ? customer : customer.id || "";
}

/** Pure: map a Stripe event to a billing-status change, or null if it isn't one. */
export function billingSignalFromEvent(event: Stripe.Event): BillingSignal | null {
  switch (event.type) {
    case "invoice.payment_failed": {
      const invoice = event.data.object;
      const customerId = customerIdOf(invoice.customer as CustomerRef);
      if (!customerId) return null;
      return {
        customerId,
        status: "past_due",
        reference: invoice.id ?? "",
        reason: "invoice.payment_failed",
      };
    }
    case "invoice.paid":
    case "invoice.payment_succeeded": {
      const invoice = event.data.object;
      const customerId = customerIdOf(invoice.customer as CustomerRef);
      if (!customerId) return null;
      return {
        customerId,
        status: "ok",
        reference: invoice.id ?? "",
        reason: event.type,
      };
    }
    case "customer.subscription.updated": {
      const sub = event.data.object;
      const customerId = customerIdOf(sub.customer as CustomerRef);
      if (!customerId) return null;
      if (sub.status === "past_due" || sub.status === "unpaid") {
        return { customerId, status: "past_due", reference: sub.id, reason: `subscription.${sub.status}` };
      }
      if (sub.status === "active" || sub.status === "trialing") {
        return { customerId, status: "ok", reference: sub.id, reason: `subscription.${sub.status}` };
      }
      return null;
    }
    default:
      return null;
  }
}

export interface BillingStatusDeps {
  findTenantIdByCustomer: (customerId: string) => Promise<string | null>;
  /** Returns true only when the stored status actually changed. */
  setBillingStatus: (tenantId: string, status: BillingStatus) => Promise<boolean>;
  audit: (ev: {
    tenantId: string;
    action: string;
    resource: string;
    metadata: Record<string, unknown>;
  }) => Promise<unknown>;
}

function sql() {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) throw new Error("NEON_DATABASE_URL not set");
  return neon(url);
}

let columnReady: Promise<void> | null = null;

/** Add `plg_tenants.billing_status` once per process (additive, defaults to 'ok'). */
export function ensureBillingStatusColumn(): Promise<void> {
  if (!columnReady) {
    columnReady = (async () => {
      await sql()`ALTER TABLE plg_tenants ADD COLUMN IF NOT EXISTS billing_status TEXT NOT NULL DEFAULT 'ok'`;
    })().catch((err) => {
      columnReady = null;
      throw err;
    });
  }
  return columnReady;
}

/** Real wiring for the webhook; tests pass fakes to applyBillingSignal instead. */
export function defaultBillingDeps(): BillingStatusDeps {
  return {
    findTenantIdByCustomer: async (customerId) =>
      (await findTenantByStripeCustomerId(customerId))?.id ?? null,
    setBillingStatus: async (tenantId, status) => {
      await ensureBillingStatusColumn();
      const rows = (await sql()`
        UPDATE plg_tenants
           SET billing_status = ${status}
         WHERE id = ${tenantId}
           AND billing_status IS DISTINCT FROM ${status}
        RETURNING id
      `) as Array<{ id: string }>;
      return rows.length > 0;
    },
    audit: (ev) =>
      recordAuditEvent({ ...ev, actorType: "system", actorId: "stripe.webhook" }),
  };
}

export type BillingOutcome =
  | { applied: false; why: "no_tenant" | "unchanged" }
  | { applied: true; tenantId: string; status: BillingStatus };

export async function applyBillingSignal(
  signal: BillingSignal,
  deps: BillingStatusDeps,
): Promise<BillingOutcome> {
  const tenantId = await deps.findTenantIdByCustomer(signal.customerId);
  if (!tenantId) return { applied: false, why: "no_tenant" };

  const changed = await deps.setBillingStatus(tenantId, signal.status);
  if (!changed) return { applied: false, why: "unchanged" };

  await deps.audit({
    tenantId,
    action: signal.status === "past_due" ? "billing.payment_failed" : "billing.payment_recovered",
    resource: signal.reference,
    metadata: { customer_id: signal.customerId, reason: signal.reason },
  });
  return { applied: true, tenantId, status: signal.status };
}
