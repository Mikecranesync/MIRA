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

function sql() {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) throw new Error("NEON_DATABASE_URL not set");
  return neon(url);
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
): Promise<HubActivationResult> {
  const trimmed = email.trim();
  if (!trimmed) return { matched: 0 };
  const db = sql();

  if (plan === "solo_tech") {
    // One statement prevents a successful downgrade leaving paid seats active
    // after a crash between two UPDATEs. Suspended or unaccepted seats stay closed.
    const buyerRows = (await db`
      WITH buyer AS (
        UPDATE hub_users
           SET status = 'approved',
               plan = 'solo_tech',
               trial_expires_at = NULL,
               updated_at = NOW()
         WHERE email_lower = LOWER(${trimmed})
           AND LOWER(COALESCE(status, '')) <> 'admin'
         RETURNING id, tenant_id, role
      ), revoked AS (
        UPDATE hub_users
           SET status = 'expired',
               plan = 'solo_tech',
               credential_epoch = COALESCE(credential_epoch, 0) + 1,
               updated_at = NOW()
         WHERE email_lower <> LOWER(${trimmed})
           AND status IN ('approved', 'trial')
           AND tenant_id IN (SELECT tenant_id FROM buyer WHERE LOWER(role) = 'owner')
      )
      SELECT id FROM buyer
    `) as Array<{ id: string }>;
    return { matched: buyerRows.length };
  }

  const rows = (await db`
    UPDATE hub_users
       SET status = 'approved',
           plan = ${plan},
           trial_expires_at = NULL,
           updated_at = NOW()
     WHERE LOWER(COALESCE(status, '')) <> 'admin'
       AND (
         email_lower = LOWER(${trimmed})
         OR (
           status IN ('approved', 'trial')
           AND tenant_id IN (
             SELECT tenant_id
               FROM hub_users
              WHERE email_lower = LOWER(${trimmed})
                AND LOWER(COALESCE(role, '')) = 'owner'
                AND LOWER(COALESCE(status, '')) <> 'admin'
           )
         )
       )
     RETURNING id
  `) as Array<{ id: string }>;
  return { matched: rows.length };
}

/**
 * Inverse of activateHubUserByEmail — flip back to 'expired' so the
 * Hub middleware redirects the user to /upgrade. Used on
 * `customer.subscription.deleted` (and terminal `customer.subscription.updated`
 * statuses) so churned customers can resubscribe but lose access until they do.
 * Platform admins (`status = 'admin'`) are never expired.
 */
export async function expireHubUserByEmail(
  email: string,
): Promise<HubActivationResult> {
  const trimmed = email.trim();
  if (!trimmed) return { matched: 0 };
  const db = sql();
  const rows = (await db`
    UPDATE hub_users
       SET status = 'expired',
           credential_epoch = COALESCE(credential_epoch, 0) + 1,
           updated_at = NOW()
     WHERE LOWER(COALESCE(status, '')) <> 'admin'
       AND (
         email_lower = LOWER(${trimmed})
         OR tenant_id IN (
           SELECT tenant_id
             FROM hub_users
            WHERE email_lower = LOWER(${trimmed})
              AND LOWER(COALESCE(role, '')) = 'owner'
                AND LOWER(COALESCE(status, '')) <> 'admin'
         )
       )
     RETURNING id
  `) as Array<{ id: string }>;
  return { matched: rows.length };
}
