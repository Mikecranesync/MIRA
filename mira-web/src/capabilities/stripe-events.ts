/**
 * Stripe webhook event ledger — makes a redelivered event a no-op.
 *
 * Stripe delivers webhooks at-least-once and retries on any non-2xx, so the
 * same event id can arrive twice (or twice at the same moment). Before this
 * ledger, a repeat `checkout.session.completed` re-ran activation and re-sent
 * the welcome email with a fresh login token.
 *
 * Flow in `POST /api/stripe/webhook`:
 *   claimStripeEvent  → "claimed"      process it, then markStripeEventDone
 *                     → "duplicate"    already finished: answer 200, do nothing
 *                     → "in_progress"  another delivery is mid-flight: answer 409
 *                                      so Stripe retries after it has finished
 *   processing throws → releaseStripeEvent so Stripe's retry can run again
 *
 * A claim stuck in "processing" longer than STALE_AFTER_MINUTES (a crashed
 * worker) can be re-claimed so a payment is never lost forever.
 */

import { neon } from "@neondatabase/serverless";
import type Stripe from "stripe";

function sql() {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) throw new Error("NEON_DATABASE_URL not set");
  return neon(url);
}

export type EventClaim = "claimed" | "duplicate" | "in_progress";
export type BillingPlan = "solo_tech" | "plant_team";
export type BillingReceipt = { eventId: string; subscriptionId: string };
export type PaidCheckoutReceipt = BillingReceipt & { tenantId: string; email: string; customerId: string; plan: BillingPlan };
type BillingOrder = BillingReceipt & { created: number; revoke: boolean };
type BillingSql = ReturnType<typeof sql>;

function stripeId(value: string | { id?: string | null } | null | undefined): string {
  return (typeof value === "string" ? value : value?.id ?? "").trim();
}

/** Only signed Stripe event fields establish the source order. */
export function stripeBillingOrder(event: Stripe.Event): BillingOrder | null {
  let subscriptionId = "";
  let revoke = false;
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      subscriptionId = stripeId(event.data.object.subscription);
      break;
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      subscriptionId = stripeId(event.data.object.id);
      revoke = event.type === "customer.subscription.deleted" ||
        ["canceled", "unpaid", "incomplete_expired"].includes(event.data.object.status);
      break;
    case "invoice.payment_failed":
    case "invoice.paid":
    case "invoice.payment_succeeded":
      subscriptionId = stripeId(
        (event.data.object as Stripe.Invoice & { subscription?: string | { id?: string } | null }).subscription ??
        event.data.object.parent?.subscription_details?.subscription,
      );
      break;
  }
  if (!subscriptionId || !event.id || !Number.isSafeInteger(event.created) || event.created < 1) return null;
  return { eventId: event.id, subscriptionId, created: event.created, revoke };
}

export function lockBillingSubscription(db: BillingSql, subscriptionId: string) {
  return db`SELECT pg_advisory_xact_lock(hashtextextended('stripe-hub-subscription:' || ${subscriptionId}, 0))`;
}

/** Matches the lock that Hub holds during verified email onboarding. */
export function lockBillingEmail(db: BillingSql, email: string) {
  return db`SELECT pg_advisory_xact_lock(71234011, hashtext(LOWER(${email})))`;
}

function latestBillingEvent(db: BillingSql, subscriptionId: string | ReturnType<BillingSql>) {
  // Stripe timestamps have one-second resolution. In that second, prefer
  // revocation and then the less permissive paid tier over a wider grant.
  return db`
    SELECT event_id FROM plg_stripe_events
     WHERE billing_subscription_id = ${subscriptionId}
       AND billing_action IS NOT NULL
     ORDER BY billing_event_created DESC, (billing_action = 'revoke') DESC,
              (billing_plan = 'solo_tech') DESC NULLS LAST, event_id DESC
     LIMIT 1
  `;
}

export interface AtlasEntitledTenant {
  id: string;
  email: string;
  atlas_company_id: number;
  atlas_user_id: number;
}

export interface AtlasEntitlementBinding extends AtlasEntitledTenant {
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
}

export interface AtlasActivationBinding extends AtlasEntitlementBinding {
  billing_event_id: string | null;
}

function atlasEntitlementPredicate(db: BillingSql) {
  return db`t.tier = 'active' AND t.deleted_at IS NULL
    AND (t.cmms_provider IS NULL OR t.cmms_provider = 'atlas')
    AND (
      (t.stripe_customer_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM plg_stripe_events e
         WHERE e.event_id = (${latestBillingEvent(db, db`t.stripe_subscription_id`)})
           AND e.billing_action = 'grant' AND e.billing_plan = 'plant_team'
      )) OR (
        t.stripe_customer_id IS NULL AND t.stripe_subscription_id IS NULL
        AND t.cmms_tier = 'integrated' AND t.cmms_provider = 'atlas'
      )
    )`;
}

/** Resolve Atlas entitlement for the current Web tenant without calling Stripe. */
export async function readAtlasEntitledTenant(tenantId: string): Promise<AtlasEntitledTenant | null> {
  await ensureStripeEventSchema();
  const db = sql();
  const rows = await db`
    SELECT t.id, t.email, t.atlas_company_id, t.atlas_user_id
      FROM plg_tenants t
     WHERE t.id = ${tenantId} AND (${atlasEntitlementPredicate(db)})
     LIMIT 1
  `;
  return (rows[0] as AtlasEntitledTenant | undefined) ?? null;
}

/** Capture the exact binding for a tenant write or a preceding Atlas request. */
export async function readAtlasEntitlementBinding(tenantId: string): Promise<AtlasEntitlementBinding | null> {
  await ensureStripeEventSchema();
  const db = sql();
  const [row] = await db`
    SELECT t.id, t.email, t.atlas_company_id, t.atlas_user_id, t.stripe_customer_id, t.stripe_subscription_id
      FROM plg_tenants t WHERE t.id = ${tenantId} AND (${atlasEntitlementPredicate(db)})
  `;
  return (row as AtlasEntitlementBinding | undefined) ?? null;
}

/** Pin a Checkout or manual Atlas retry to the recognized grant at entry. */
export async function readAtlasActivationBinding(tenantId: string): Promise<AtlasActivationBinding | null> {
  await ensureStripeEventSchema();
  const db = sql();
  const [row] = await db`
    SELECT t.id, t.email, t.atlas_company_id, t.atlas_user_id, t.stripe_customer_id, t.stripe_subscription_id,
           (${latestBillingEvent(db, db`t.stripe_subscription_id`)}) AS billing_event_id
      FROM plg_tenants t WHERE t.id = ${tenantId} AND (${atlasEntitlementPredicate(db)})
  `;
  return (row as AtlasActivationBinding | undefined) ?? null;
}

export function lockAtlasEntitlement(db: BillingSql, binding: AtlasEntitlementBinding) {
  const locks = [lockBillingEmail(db, binding.email)];
  if (binding.stripe_subscription_id) locks.push(lockBillingSubscription(db, binding.stripe_subscription_id));
  return locks;
}

function atlasEntitlementMatch(db: BillingSql, binding: AtlasEntitlementBinding, billingEventId?: string | null) {
  const matchesEvent = billingEventId === undefined
    ? true
    : db`(${latestBillingEvent(db, db`t.stripe_subscription_id`)}) IS NOT DISTINCT FROM ${billingEventId}`;
  return db`
    SELECT t.id FROM plg_tenants t
     WHERE t.id = ${binding.id} AND LOWER(t.email) = LOWER(${binding.email})
       AND t.stripe_customer_id IS NOT DISTINCT FROM ${binding.stripe_customer_id}
       AND t.stripe_subscription_id IS NOT DISTINCT FROM ${binding.stripe_subscription_id}
       AND t.atlas_company_id = ${binding.atlas_company_id} AND t.atlas_user_id = ${binding.atlas_user_id}
       AND (${atlasEntitlementPredicate(db)}) AND (${matchesEvent})
  `;
}

/** Use in the write statement after acquiring the billing locks in READ COMMITTED. */
export function atlasEntitlementForWrite(db: BillingSql, binding: AtlasEntitlementBinding) {
  return db`${atlasEntitlementMatch(db, binding)} FOR SHARE OF t`;
}

export async function atlasActivationStillCurrent(binding: AtlasActivationBinding): Promise<boolean> {
  const db = sql();
  const [row] = await db`SELECT EXISTS (${atlasEntitlementMatch(db, binding, binding.billing_event_id)}) AS current`;
  return row?.current === true;
}

type AtlasActivationUpdate =
  | { kind: "provisioned"; companyId: number; userId: number }
  | { kind: "provisioning_failed" }
  | { kind: "attempt"; failed: boolean }
  | { kind: "seed"; status: "pending" | "ok" | "failed" }
  | { kind: "email"; status: "pending" | "sent" | "failed" };

/** Record a retry result only for the entitlement that initiated it. */
export async function updateBoundAtlasActivation(binding: AtlasActivationBinding, change: AtlasActivationUpdate): Promise<boolean> {
  const db = sql();
  let update: ReturnType<BillingSql>;
  switch (change.kind) {
    case "provisioned":
      if ((binding.atlas_company_id > 0 && binding.atlas_company_id !== change.companyId) ||
          (binding.atlas_user_id > 0 && binding.atlas_user_id !== change.userId)) return false;
      update = db`atlas_company_id = ${change.companyId}, atlas_user_id = ${change.userId}, atlas_provisioning_status = 'ok'`;
      break;
    case "provisioning_failed":
      update = db`atlas_provisioning_status = 'failed'`;
      break;
    case "attempt":
      update = db`provisioning_attempts = provisioning_attempts + 1, provisioning_last_attempt_at = NOW(),
        provisioning_last_error = ${change.failed ? "Atlas provisioning failed" : null}`;
      break;
    case "seed":
      update = db`demo_seed_status = ${change.status}`;
      break;
    case "email":
      update = db`activation_email_status = ${change.status}`;
      break;
  }
  const failedProvisioning = change.kind === "provisioning_failed" || (change.kind === "attempt" && change.failed);
  const results = await db.transaction([...lockAtlasEntitlement(db, binding), db`
    WITH entitled AS MATERIALIZED (${atlasEntitlementMatch(db, binding, binding.billing_event_id)} FOR SHARE OF t)
    UPDATE plg_tenants SET ${update}
      FROM entitled WHERE plg_tenants.id = entitled.id
       AND (NOT ${failedProvisioning} OR atlas_provisioning_status IS DISTINCT FROM 'ok')
     RETURNING plg_tenants.id
  `], { isolationLevel: "ReadCommitted" });
  return results.at(-1)!.length > 0;
}

/** Use inside the subscription lock, after validating the account binding. */
export function isCurrentBillingReceipt(db: BillingSql, receipt: BillingReceipt, action: "grant" | "revoke", plan?: BillingPlan) {
  return db`
    SELECT EXISTS (
      SELECT 1 FROM plg_stripe_events
       WHERE event_id = (${latestBillingEvent(db, receipt.subscriptionId)})
         AND event_id = ${receipt.eventId}
         AND billing_action = ${action}
         AND billing_plan IS NOT DISTINCT FROM ${plan ?? null}
    )
  `;
}

/** Persist a successful paid observation before writing any entitlement. */
export async function recordHubBillingGrant(receipt: BillingReceipt, plan: BillingPlan): Promise<void> {
  const db = sql();
  await db.transaction([lockBillingSubscription(db, receipt.subscriptionId), db`
    UPDATE plg_stripe_events
       SET billing_action = 'grant', billing_plan = ${plan}
     WHERE event_id = ${receipt.eventId}
       AND billing_subscription_id = ${receipt.subscriptionId}
       AND billing_event_created IS NOT NULL
       AND billing_action IS DISTINCT FROM 'revoke'
  `], { isolationLevel: "ReadCommitted" });
}

/** Resolve an anonymous Checkout to one canonical Web billing account. */
export async function findPaidCheckoutTenantByEmail(email: string): Promise<{ id: string } | null> {
  const db = sql();
  const rows = await db`
    SELECT id FROM plg_tenants
     WHERE LOWER(email) = LOWER(${email})
     LIMIT 2
  `;
  if (rows.length > 1) throw new Error("Paid checkout email matches multiple billing accounts");
  return (rows[0] as { id: string } | undefined) ?? null;
}

/** Use with the normalized email lock and the target billing row. */
function hasNoActiveBillingSibling(db: BillingSql) {
  return db`NOT EXISTS (
    SELECT 1 FROM plg_tenants AS other
     WHERE other.id <> target.id AND LOWER(other.email) = LOWER(target.email)
       AND other.tier = 'active' AND other.deleted_at IS NULL
       AND other.stripe_subscription_id IS NOT NULL
  )`;
}

/** Atomically fence initial/replacement Checkout binding with its paid receipt. */
export async function bindPaidHubCheckout(tenantId: string, email: string, customerId: string, receipt: BillingReceipt, plan: BillingPlan): Promise<boolean> {
  const db = sql();
  const [, , rows, state] = await db.transaction([lockBillingEmail(db, email), lockBillingSubscription(db, receipt.subscriptionId), db`
    UPDATE plg_tenants AS target
       SET stripe_customer_id = ${customerId}, stripe_subscription_id = ${receipt.subscriptionId}, tier = 'active'
     WHERE target.id = ${tenantId}
       AND LOWER(target.email) = LOWER(${email})
       AND target.deleted_at IS NULL
       AND (target.tier <> 'active' OR target.stripe_subscription_id IS NULL OR target.stripe_subscription_id = ${receipt.subscriptionId})
       AND (${hasNoActiveBillingSibling(db)})
       AND (${isCurrentBillingReceipt(db, receipt, "grant", plan)})
     RETURNING target.id
  `, db`
    SELECT (${isCurrentBillingReceipt(db, receipt, "grant", plan)}) AS current
  `], { isolationLevel: "ReadCommitted" });
  if (!rows.length && state[0]?.current === true) {
    throw new Error("Current paid Hub checkout could not bind the billing account");
  }
  return rows.length > 0;
}

export async function hubCheckoutStillCurrent(tenantId: string, receipt: BillingReceipt, plan: BillingPlan): Promise<boolean> {
  const db = sql();
  const [row] = await db`
    SELECT EXISTS (
      SELECT 1 FROM plg_tenants
       WHERE id = ${tenantId} AND stripe_subscription_id = ${receipt.subscriptionId}
         AND tier = 'active' AND deleted_at IS NULL
         AND (${isCurrentBillingReceipt(db, receipt, "grant", plan)})
    ) AS current
  `;
  return row?.current === true;
}

function currentPaidCheckoutTarget(db: BillingSql, receipt: PaidCheckoutReceipt) {
  return db`id = ${receipt.tenantId} AND LOWER(email) = LOWER(${receipt.email}) AND tier = 'active' AND deleted_at IS NULL
    AND stripe_customer_id = ${receipt.customerId} AND stripe_subscription_id = ${receipt.subscriptionId}
    AND (${isCurrentBillingReceipt(db, receipt, "grant", receipt.plan)})`;
}

export async function paidCheckoutStillCurrent(receipt: PaidCheckoutReceipt): Promise<boolean> {
  const db = sql();
  const [row] = await db`SELECT EXISTS (SELECT 1 FROM plg_tenants WHERE (${currentPaidCheckoutTarget(db, receipt)})) AS current`;
  return row?.current === true;
}

export async function updatePaidCheckoutEmailStatus(receipt: PaidCheckoutReceipt, status: "pending" | "sent" | "failed") {
  const db = sql();
  await db.transaction([lockBillingEmail(db, receipt.email), lockBillingSubscription(db, receipt.subscriptionId), db`
    UPDATE plg_tenants SET activation_email_status = ${status}
     WHERE (${currentPaidCheckoutTarget(db, receipt)})
  `], { isolationLevel: "ReadCommitted" });
}

export async function updatePaidCheckoutSeedStatus(receipt: PaidCheckoutReceipt, status: "pending" | "ok" | "failed"): Promise<boolean> {
  if (receipt.plan !== "plant_team") return false;
  const db = sql();
  const [, , rows] = await db.transaction([lockBillingEmail(db, receipt.email), lockBillingSubscription(db, receipt.subscriptionId), db`
    UPDATE plg_tenants SET demo_seed_status = ${status}
     WHERE (${currentPaidCheckoutTarget(db, receipt)}) AND (cmms_provider IS NULL OR cmms_provider = 'atlas')
     RETURNING id
  `], { isolationLevel: "ReadCommitted" });
  return rows.length > 0;
}

export async function markPaidCheckoutAtlasFailed(receipt: PaidCheckoutReceipt) {
  if (receipt.plan !== "plant_team") return;
  const db = sql();
  await db.transaction([lockBillingEmail(db, receipt.email), lockBillingSubscription(db, receipt.subscriptionId), db`
    UPDATE plg_tenants SET atlas_provisioning_status = 'failed'
     WHERE (${currentPaidCheckoutTarget(db, receipt)})
       AND (cmms_provider IS NULL OR cmms_provider = 'atlas') AND atlas_provisioning_status IS DISTINCT FROM 'ok'
  `], { isolationLevel: "ReadCommitted" });
}

export async function recordPaidCheckoutAtlasAttempt(receipt: PaidCheckoutReceipt, failed: boolean) {
  if (receipt.plan !== "plant_team") return;
  const db = sql();
  await db.transaction([lockBillingEmail(db, receipt.email), lockBillingSubscription(db, receipt.subscriptionId), db`
    UPDATE plg_tenants
       SET provisioning_attempts = provisioning_attempts + 1,
           provisioning_last_attempt_at = NOW(),
           provisioning_last_error = ${failed ? "Atlas provisioning failed" : null}
     WHERE (${currentPaidCheckoutTarget(db, receipt)})
       AND (cmms_provider IS NULL OR cmms_provider = 'atlas')
       AND (NOT ${failed} OR atlas_provisioning_status IS DISTINCT FROM 'ok')
  `], { isolationLevel: "ReadCommitted" });
}

/** Save Atlas identifiers only while the same tenant still has the paid Plant receipt. */
export async function bindPaidPlantAtlas(
  tenantId: string,
  email: string,
  customerId: string,
  receipt: BillingReceipt,
  atlas: { companyId: number; userId: number },
): Promise<boolean> {
  const db = sql();
  const [, , rows] = await db.transaction([lockBillingEmail(db, email), lockBillingSubscription(db, receipt.subscriptionId), db`
    UPDATE plg_tenants
       SET atlas_company_id = ${atlas.companyId}, atlas_user_id = ${atlas.userId}, atlas_provisioning_status = 'ok'
     WHERE id = ${tenantId} AND LOWER(email) = LOWER(${email}) AND tier = 'active' AND deleted_at IS NULL
       AND stripe_customer_id = ${customerId} AND stripe_subscription_id = ${receipt.subscriptionId}
       AND (cmms_provider IS NULL OR cmms_provider = 'atlas')
       AND atlas_company_id IN (0, ${atlas.companyId}) AND atlas_user_id IN (0, ${atlas.userId})
       AND (${isCurrentBillingReceipt(db, receipt, "grant", "plant_team")})
     RETURNING id
  `], { isolationLevel: "ReadCommitted" });
  return rows.length > 0;
}

/** A paid renewal may restore a bound account but must never change its binding. */
export async function restoreBoundHubCheckout(tenantId: string, email: string, customerId: string, receipt: BillingReceipt, plan: BillingPlan): Promise<boolean> {
  const db = sql();
  const [, , rows] = await db.transaction([lockBillingEmail(db, email), lockBillingSubscription(db, receipt.subscriptionId), db`
    UPDATE plg_tenants AS target SET tier = 'active'
     WHERE target.id = ${tenantId} AND LOWER(target.email) = LOWER(${email}) AND target.deleted_at IS NULL
       AND target.stripe_customer_id = ${customerId} AND target.stripe_subscription_id = ${receipt.subscriptionId}
       AND target.tier IN ('active', 'churned') AND (${hasNoActiveBillingSibling(db)})
       AND (${isCurrentBillingReceipt(db, receipt, "grant", plan)})
     RETURNING target.id
  `], { isolationLevel: "ReadCommitted" });
  return rows.length > 0;
}

export async function churnHubCheckout(tenantId: string, email: string, receipt: BillingReceipt): Promise<void> {
  const db = sql();
  await db.transaction([lockBillingEmail(db, email), lockBillingSubscription(db, receipt.subscriptionId), db`
    UPDATE plg_tenants SET tier = 'churned'
     WHERE id = ${tenantId} AND stripe_subscription_id = ${receipt.subscriptionId}
       AND LOWER(email) = LOWER(${email}) AND tier = 'active'
       AND (${isCurrentBillingReceipt(db, receipt, "revoke")})
  `], { isolationLevel: "ReadCommitted" });
}

export const STALE_AFTER_MINUTES = 5;

let schemaReady: Promise<void> | null = null;

/** Create the ledger table once per process (same runtime-ensure pattern as quota.ts). */
export function ensureStripeEventSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const db = sql();
      await db`
        CREATE TABLE IF NOT EXISTS plg_stripe_events (
          event_id     TEXT PRIMARY KEY,
          event_type   TEXT NOT NULL,
          status       TEXT NOT NULL DEFAULT 'processing',
          received_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          completed_at TIMESTAMPTZ
        )`;
      await db`
        ALTER TABLE plg_stripe_events
          ADD COLUMN IF NOT EXISTS billing_subscription_id TEXT,
          ADD COLUMN IF NOT EXISTS billing_event_created BIGINT,
          ADD COLUMN IF NOT EXISTS billing_action TEXT,
          ADD COLUMN IF NOT EXISTS billing_plan TEXT,
          ADD COLUMN IF NOT EXISTS billing_payment_status TEXT
      `;
      await db`
        CREATE INDEX IF NOT EXISTS idx_plg_stripe_events_billing_order
          ON plg_stripe_events (billing_subscription_id, billing_event_created DESC)
          WHERE billing_action IS NOT NULL
      `;
      await db`
        CREATE INDEX IF NOT EXISTS idx_plg_stripe_events_payment_order
          ON plg_stripe_events (billing_subscription_id, billing_event_created DESC)
          WHERE billing_payment_status IS NOT NULL
      `;
    })().catch((err) => {
      schemaReady = null; // let the next delivery retry instead of caching a failure
      throw err;
    });
  }
  return schemaReady;
}

export async function claimStripeEvent(
  eventId: string,
  eventType: string,
  order?: BillingOrder | null,
): Promise<EventClaim> {
  await ensureStripeEventSchema();
  const db = sql();

  const inserted = order ? (await db.transaction([lockBillingSubscription(db, order.subscriptionId), db`
    INSERT INTO plg_stripe_events
      (event_id, event_type, billing_subscription_id, billing_event_created, billing_action)
    VALUES (${eventId}, ${eventType}, ${order.subscriptionId}, ${order.created}, ${order.revoke ? "revoke" : null})
    ON CONFLICT (event_id) DO UPDATE
      SET received_at = NOW(),
          billing_subscription_id = COALESCE(plg_stripe_events.billing_subscription_id, EXCLUDED.billing_subscription_id),
          billing_event_created = COALESCE(plg_stripe_events.billing_event_created, EXCLUDED.billing_event_created),
          billing_action = COALESCE(plg_stripe_events.billing_action, EXCLUDED.billing_action)
    WHERE plg_stripe_events.status = 'processing'
      AND plg_stripe_events.received_at < NOW() - make_interval(mins => ${STALE_AFTER_MINUTES})
      AND plg_stripe_events.event_type = EXCLUDED.event_type
      AND (plg_stripe_events.billing_subscription_id IS NULL OR
           plg_stripe_events.billing_subscription_id = EXCLUDED.billing_subscription_id)
      AND (plg_stripe_events.billing_event_created IS NULL OR
           plg_stripe_events.billing_event_created = EXCLUDED.billing_event_created)
    RETURNING event_id
  `], { isolationLevel: "ReadCommitted" }))[1] : (await db`
    INSERT INTO plg_stripe_events (event_id, event_type)
    VALUES (${eventId}, ${eventType})
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
  `) as Array<{ event_id: string }>;
  if (inserted.length > 0) return "claimed";

  const existing = (await db`
    SELECT status FROM plg_stripe_events WHERE event_id = ${eventId}
  `) as Array<{ status: string }>;
  if (existing[0]?.status === "done") return "duplicate";
  if (order) return "in_progress";

  // Still "processing": take it over only if the earlier attempt looks dead.
  const reclaimed = (await db`
    UPDATE plg_stripe_events
       SET received_at = NOW()
     WHERE event_id = ${eventId}
       AND status = 'processing'
       AND received_at < NOW() - make_interval(mins => ${STALE_AFTER_MINUTES})
    RETURNING event_id
  `) as Array<{ event_id: string }>;
  return reclaimed.length > 0 ? "claimed" : "in_progress";
}

export async function markStripeEventDone(eventId: string): Promise<void> {
  const db = sql();
  await db`
    UPDATE plg_stripe_events
       SET status = 'done', completed_at = NOW()
     WHERE event_id = ${eventId}
  `;
}

/** Give the claim back after a failure so Stripe's retry is processed. */
export async function releaseStripeEvent(eventId: string, retainBillingReceipt = false): Promise<void> {
  const db = sql();
  if (retainBillingReceipt) {
    // Keep source order even if fulfillment fails. A retry can reclaim now.
    await db`
      UPDATE plg_stripe_events SET received_at = 'epoch'::timestamptz
       WHERE event_id = ${eventId} AND status = 'processing'
    `;
    return;
  }
  await db`
    DELETE FROM plg_stripe_events
     WHERE event_id = ${eventId} AND status = 'processing'
  `;
}
