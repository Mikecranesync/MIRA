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

function sql() {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) throw new Error("NEON_DATABASE_URL not set");
  return neon(url);
}

export type EventClaim = "claimed" | "duplicate" | "in_progress";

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
): Promise<EventClaim> {
  await ensureStripeEventSchema();
  const db = sql();

  const inserted = (await db`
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
export async function releaseStripeEvent(eventId: string): Promise<void> {
  const db = sql();
  await db`
    DELETE FROM plg_stripe_events
     WHERE event_id = ${eventId} AND status = 'processing'
  `;
}
