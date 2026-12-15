/**
 * Bridge mira-web's Stripe webhook to the mira-hub `hub_users` table.
 *
 * Until this existed, a successful checkout flipped `plg_tenants.tier` to
 * "active" but left the matching `hub_users.status` at "trial" (or, for
 * legacy users, "pending"). The Hub middleware
 * (`mira-hub/src/middleware.ts`) therefore kept routing paying customers
 * to `/pending-approval` or `/upgrade` after their 7-day trial expired.
 *
 * Both apps share the same NeonDB, so we update `hub_users` directly.
 * The UPDATE is idempotent and silently affects 0 rows when the user
 * hasn't registered on the Hub yet (e.g. they paid first, then signed
 * up via magic link). The corresponding hub_users row, when created
 * later via `ensureUserAndTenant`, defaults to "trial" — at that point
 * we'd need a backfill, but for the PLG self-serve flow the user
 * almost always registers first.
 *
 * `status = 'approved'` is in the `UserStatus` enum
 * (`mira-hub/src/lib/users.ts`) and bypasses every middleware gate
 * (no `pending` redirect, no `expired` redirect, no `trial` expiry
 * check). Clearing `trial_expires_at` keeps that gate from re-firing
 * if status ever changes back to `trial`.
 */

import { neon } from "@neondatabase/serverless";
import type Stripe from "stripe";
import { isCurrentBillingReceipt, lockBillingEmail, lockBillingSubscription, type BillingPlan, type BillingReceipt } from "../capabilities/stripe-events.js";

function sql() {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) throw new Error("NEON_DATABASE_URL not set");
  return neon(url);
}

function lockBillingBuyer(db: ReturnType<typeof sql>, email: string) {
  return db`SELECT id FROM hub_users WHERE email_lower = LOWER(${email}) FOR UPDATE`;
}

export type BoundBillingReceipt = BillingReceipt & { tenantId: string };

function billingMutationLocks(db: ReturnType<typeof sql>, email: string, receipt?: BoundBillingReceipt) {
  return receipt
    ? [lockBillingEmail(db, email), lockBillingSubscription(db, receipt.subscriptionId), lockBillingBuyer(db, email)]
    : [lockBillingBuyer(db, email)];
}

function canApplyBillingReceipt(
  db: ReturnType<typeof sql>,
  email: string,
  receipt: BoundBillingReceipt,
  action: "grant" | "revoke",
  plan?: BillingPlan,
) {
  return db`
    SELECT (${isCurrentBillingReceipt(db, receipt, action, plan)}) AND EXISTS (
      SELECT 1 FROM plg_tenants
       WHERE id = ${receipt.tenantId} AND stripe_subscription_id = ${receipt.subscriptionId}
         AND LOWER(email) = LOWER(${email})
    )
  `;
}

export type HubPlan = "technician_free" | "solo_tech" | "plant_team";

export interface HubActivationResult {
  matched: number;
}

/** Only a single configured SKU proves a Hub entitlement. Metadata may be stale
 * after a plan change. Never interpret a different or ambiguous SKU as a paid plan.
 */
export function hubPlanFromStripeCheckout(
  priceIds: readonly string[],
  env: Record<string, string | undefined> = process.env,
): HubPlan | null {
  if (priceIds.length !== 1 || !priceIds[0]?.trim()) return null;
  const price = priceIds[0].trim();
  const solo = price === env.STRIPE_PRICE_SOLO_MONTHLY?.trim();
  const plant = price === env.STRIPE_PRICE_PLANT_MONTHLY?.trim();
  if (solo === plant) return null;
  return solo ? "solo_tech" : "plant_team";
}

export function hubPlanFromStripeSubscription(
  sub: {
    metadata?: Record<string, string | null | undefined> | null;
    items?: { has_more?: boolean; data?: Array<{ price?: { id?: string | null } | string | null }> } | null;
  },
  env: Record<string, string | undefined> = process.env,
): HubPlan | null {
  if (sub.items?.has_more || sub.items?.data?.length !== 1) return null;
  const price = sub.items.data[0].price;
  return hubPlanFromStripeCheckout([typeof price === "string" ? price : price?.id ?? ""], env);
}

function stripeRef(ref: string | { id: string } | null | undefined): string | undefined {
  return typeof ref === "string" ? ref : ref?.id;
}

/**
 * An active subscription may still point at a paid Solo invoice when Stripe
 * defers the Plant proration. Require a positive line for the funded tier.
 * A paid Plant period covers an immediate downgrade without a new invoice.
 * Stripe API 2025-03-31.basil supplies the price under pricing.price_details.
 */
export function paidHubPlan(
  sub: Stripe.Subscription,
  env: Record<string, string | undefined> = process.env,
): HubPlan | null {
  const requested = hubPlanFromStripeSubscription(sub, env);
  const item = sub.items?.data?.[0];
  const invoice = sub.latest_invoice;
  const customer = stripeRef(sub.customer);
  if (!requested || !item?.id || !Number.isSafeInteger(item.current_period_start) ||
      !Number.isSafeInteger(item.current_period_end) || item.current_period_start <= 0 ||
      item.current_period_end <= item.current_period_start ||
      sub.status !== "active" || !sub.id || !customer ||
      !invoice || typeof invoice === "string" || invoice.status !== "paid" ||
      invoice.livemode !== sub.livemode || stripeRef(invoice.customer) !== customer ||
      stripeRef(invoice.parent?.subscription_details?.subscription) !== sub.id ||
      invoice.lines?.has_more !== false || !Array.isArray(invoice.lines.data)) return null;

  for (const line of invoice.lines.data) {
    const details = line.parent?.subscription_item_details;
    if (line.amount <= 0 || !Number.isSafeInteger(line.amount) ||
        line.parent?.type !== "subscription_item_details" ||
        details?.subscription !== sub.id || details.subscription_item !== item.id ||
        line.pricing?.type !== "price_details") continue;
    const start = line.period?.start;
    const end = line.period?.end;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start <= 0 || end < item.current_period_end || start >= item.current_period_end) continue;
    const coversWholePeriod = start <= item.current_period_start;
    const paidProration = details.proration === true && end === item.current_period_end &&
      Number.isSafeInteger(invoice.status_transitions?.paid_at) &&
      start <= (invoice.status_transitions?.paid_at ?? 0);
    const price = stripeRef(line.pricing.price_details?.price);
    const funded = hubPlanFromStripeCheckout([price ?? ""], env);
    if (funded === requested && (coversWholePeriod || paidProration)) return requested;
    if (funded === "plant_team" && requested === "solo_tech" && coversWholePeriod) return requested;
  }
  return null;
}

/**
 * Mark the hub_users row for `email` as approved (and assign `plan` when known).
 * Returns the number of rows affected (0 if the user hasn't registered yet on
 * the Hub).
 *
 * Throws only on connection / SQL errors — callers should catch and
 * log so a transient hub-DB blip doesn't cause Stripe to retry the
 * whole webhook (idempotent activation logic upstream handles that).
 */
export async function activateHubUserByEmail(
  email: string,
  plan?: HubPlan | null,
): Promise<HubActivationResult> {
  const trimmed = email.trim();
  if (!trimmed) return { matched: 0 };
  const db = sql();
  const rows = (
    plan
      ? await db`
          UPDATE hub_users
             SET status = 'approved',
                 plan = ${plan},
                 trial_expires_at = NULL,
                 updated_at = NOW()
           WHERE email_lower = LOWER(${trimmed})
             AND LOWER(COALESCE(status, '')) <> 'admin'
           RETURNING id
        `
      : await db`
          UPDATE hub_users
             SET status = 'approved',
                 trial_expires_at = NULL,
                 updated_at = NOW()
           WHERE email_lower = LOWER(${trimmed})
             AND LOWER(COALESCE(status, '')) <> 'admin'
           RETURNING id
        `
  ) as Array<{ id: string }>;
  return { matched: rows.length };
}

/**
 * Synchronize `hub_users.plan` across the buyer's account and tenant when
 * Stripe fires `customer.subscription.updated` for an active/trialing tier change
 * (Solo Tech <-> Plant Team).
 *
 * Security & seat-cap invariants:
 * - NEVER overwrites or demotes `status = 'admin'` platform-admin rows.
 * - On downgrade to `solo_tech` (1-seat plan), keeps ONLY the buyer `approved`
 *   with `plan = 'solo_tech'` and expires non-owner teammates in the buyer's
 *   tenant (bumping `credential_epoch`) so 10 seats never remain active for $29/mo.
 * - On `plant_team`, approves the buyer and updates existing active/trial
 *   teammates in the buyer's owned tenant without reactivating suspended or pending accounts.
 */
export async function syncHubUserPlanByEmail(
  email: string,
  plan: HubPlan,
  receipt?: BoundBillingReceipt,
): Promise<HubActivationResult> {
  const trimmed = email.trim();
  if (!trimmed) return { matched: 0 };
  if (receipt && plan === "technician_free") throw new Error("Paid grant requires a paid Hub plan");
  const db = sql();
  const locks = billingMutationLocks(db, trimmed, receipt);
  const paidPlan = plan === "technician_free" ? undefined : plan;
  const current = receipt ? canApplyBillingReceipt(db, trimmed, receipt, "grant", paidPlan) : true;

  if (plan === "solo_tech") {
    // One statement prevents a successful downgrade leaving paid seats active
    // after a crash between two UPDATEs. Suspended or unaccepted seats stay closed.
    const results = await db.transaction([...locks, db`
      WITH buyer AS (
        UPDATE hub_users
           SET status = 'approved',
               plan = 'solo_tech',
               trial_expires_at = NULL,
               updated_at = NOW()
         WHERE email_lower = LOWER(${trimmed})
           AND LOWER(COALESCE(status, '')) <> 'admin'
           AND (${current})
         RETURNING id, tenant_id, role
      ), revoked AS (
        UPDATE hub_users
           SET status = 'expired',
               plan = 'solo_tech',
               credential_epoch = COALESCE(credential_epoch, 0) + 1,
               updated_at = NOW()
         WHERE email_lower <> LOWER(${trimmed})
           AND status IN ('approved', 'trial')
           AND tenant_id IN (
             SELECT buyer.tenant_id
               FROM buyer
               LEFT JOIN hub_tenants t ON t.id = buyer.tenant_id
              WHERE COALESCE(t.owner_user_id = buyer.id, LOWER(COALESCE(buyer.role, '')) = 'owner')
           )
      )
      SELECT id FROM buyer
    `], { isolationLevel: "ReadCommitted" });
    return { matched: results[locks.length].length };
  }

  const results = await db.transaction([...locks, db`
    UPDATE hub_users
       SET status = 'approved',
           plan = ${plan},
           trial_expires_at = NULL,
           updated_at = NOW()
     WHERE LOWER(COALESCE(status, '')) <> 'admin'
       AND (${current})
       AND (
         email_lower = LOWER(${trimmed})
         OR (
           status IN ('approved', 'trial')
           AND tenant_id IN (
             SELECT buyer.tenant_id
               FROM hub_users buyer
               LEFT JOIN hub_tenants t ON t.id = buyer.tenant_id
              WHERE buyer.email_lower = LOWER(${trimmed})
                AND COALESCE(t.owner_user_id = buyer.id, LOWER(COALESCE(buyer.role, '')) = 'owner')
                AND LOWER(COALESCE(buyer.status, '')) <> 'admin'
           )
         )
       )
     RETURNING id
  `], { isolationLevel: "ReadCommitted" });
  return { matched: results[locks.length].length };
}

/**
 * Revoke Hub access on a terminal Stripe event. A verified owner who started
 * with Free Tech Pocket keeps that workspace on the free plan. Other affected
 * users expire. Affected users still count as matched on a repeated delivery so
 * callers do not queue provisioning that has already been applied.
 */
export async function expireHubUserByEmail(
  email: string,
  receipt?: BoundBillingReceipt,
): Promise<HubActivationResult> {
  const trimmed = email.trim();
  if (!trimmed) return { matched: 0 };
  const db = sql();
  const locks = billingMutationLocks(db, trimmed, receipt);
  const current = receipt ? canApplyBillingReceipt(db, trimmed, receipt, "revoke") : true;
  // Acquire the owner row in a separate statement before scanning teammates.
  // A redemption that already holds this row can commit a new member while
  // we wait. Read Committed makes that member visible to the following UPDATE.
  const results = await db.transaction([...locks, db`
    WITH buyer AS MATERIALIZED (
      SELECT u.id, u.tenant_id,
             COALESCE(t.owner_user_id = u.id, LOWER(COALESCE(u.role, '')) = 'owner') AS is_owner,
             u.email_verified_at IS NOT NULL
               AND u.terms_accepted_at IS NOT NULL
               AND t.owner_user_id IS NOT DISTINCT FROM u.id
               AND t.signup_offer IS NOT DISTINCT FROM 'technician_free'
               AS verified_free_owner
        FROM hub_users u
        LEFT JOIN hub_tenants t ON t.id = u.tenant_id
       WHERE u.email_lower = LOWER(${trimmed})
         AND LOWER(COALESCE(u.status, '')) <> 'admin'
         AND (${current})
       FOR UPDATE OF u
    ), affected AS (
      SELECT u.id,
             u.id = buyer.id AND buyer.is_owner AND buyer.verified_free_owner AS keep_free_workspace
        FROM buyer
        JOIN hub_users u ON u.id = buyer.id OR (buyer.is_owner AND u.tenant_id = buyer.tenant_id)
       WHERE LOWER(COALESCE(u.status, '')) <> 'admin'
    ), restored AS (
      UPDATE hub_users u
         SET plan = 'technician_free',
             credential_epoch = COALESCE(u.credential_epoch, 0) + 1,
             updated_at = NOW()
        FROM affected
       WHERE u.id = affected.id
         AND affected.keep_free_workspace
         AND u.status = 'approved'
         AND u.plan IN ('solo_tech', 'plant_team')
    ), revoked AS (
      UPDATE hub_users u
         SET status = 'expired',
             credential_epoch = COALESCE(u.credential_epoch, 0) + 1,
             updated_at = NOW()
        FROM affected
       WHERE u.id = affected.id
         AND u.status IN ('pending', 'trial', 'approved')
         AND NOT (affected.keep_free_workspace AND u.status = 'approved'
                  AND COALESCE(u.plan, '') IN ('technician_free', 'solo_tech', 'plant_team'))
    )
    SELECT id FROM affected
  `], { isolationLevel: "ReadCommitted" });
  return { matched: results[locks.length].length };
}
