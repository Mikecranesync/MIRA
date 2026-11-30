/**
 * Held paid attempt evidence (#6239). A paid turn the meter admitted but never reconciled (S17 is
 * stopped after a provider dispatch, so it is always one) keeps the whole reservation for a person
 * to reconcile. The records that person needs are the attempt's decision_traces rows (the `started`
 * row and the `closed` row with its usage) and its turn_ingress rows, and the tenant sweep deletes
 * both. So closeout copies them into the run's out dir first, and says not to sweep while they are
 * unreadable, unkeyed, or not yet closed. The out dir keeps the keys, so the teardown script can run
 * the same closeout later: that is the recovery path, bounded by a human's explicit acknowledgement.
 *
 * Read-only: SELECTs scoped to the walk's own tenant.
 */

export const HELD_ATTEMPT_KEYS_FILE = "held-attempt.json";
export const HELD_ATTEMPT_EVIDENCE_FILE = "held-attempt-evidence.json";

export type HeldAttemptKeys = { stepId: string; clientRequestId: string | null; attemptId: string | null; traceId: string | null };
export type AttemptEvidence = { traces: Record<string, unknown>[]; ingress: Record<string, unknown>[] };
export type HeldAttemptArchive = { keys: HeldAttemptKeys; readAt: string; closed: boolean } & AttemptEvidence;
export type HeldAttemptCloseout = { sweep: boolean; archive: HeldAttemptArchive | null; note: string | null };

type Queryable = { query: (sql: string, params: unknown[]) => Promise<unknown> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Closed when the held attempt has its `closed` row (any closed attempt, when only the request id
 * is known) and every started attempt found has one too. Rows without an attempt id never count.
 */
export function attemptClosed(evidence: AttemptEvidence, attemptId: string | null): boolean {
  const ids = (lifecycle: string) =>
    new Set(evidence.traces.filter((r) => r.lifecycle === lifecycle && typeof r.attempt_id === "string").map((r) => r.attempt_id as string));
  const started = ids("started");
  const closed = ids("closed");
  return (attemptId === null ? closed.size > 0 : closed.has(attemptId)) && [...started].every((id) => closed.has(id));
}

/** The held attempt's ledger and ingress rows, polled until its accounting row closes or `waitMs` passes. */
export async function attemptEvidenceFor(
  tenantId: string,
  keys: HeldAttemptKeys,
  opts: { db?: Queryable; waitMs?: number; pollMs?: number } = {},
): Promise<AttemptEvidence> {
  if (!UUID.test(tenantId)) throw new Error(`refusing: not a tenant uuid: ${tenantId}`);
  if (keys.attemptId !== null && !UUID.test(keys.attemptId)) throw new Error(`refusing: not an attempt id: ${keys.attemptId}`);
  if (keys.attemptId === null && !keys.clientRequestId) throw new Error("refusing: no key for the held attempt");
  let c: (Queryable & { end?: () => Promise<void> }) | undefined = opts.db;
  if (!c) {
    if (!process.env.NEON_DATABASE_URL) throw new Error("NEON_DATABASE_URL unset — cannot read the held attempt");
    const { Client } = await import("pg");
    const pg = new Client({ connectionString: process.env.NEON_DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await pg.connect();
    c = pg;
  }
  try {
    const deadline = Date.now() + (opts.waitMs ?? 20_000);
    for (;;) {
      const t = (await c.query(
        `SELECT attempt_id, lifecycle, outcome, provider, model_used AS model, status, route_reason,
                input_tokens, cached_input_tokens, output_tokens, cost_usd_estimate,
                otel_trace_id, client_request_id, started_at, finished_at, evidence_packet
           FROM decision_traces WHERE tenant_id = $1 AND (attempt_id = $2::uuid OR client_request_id = $3)`,
        [tenantId, keys.attemptId, keys.clientRequestId],
      )) as { rows: Record<string, unknown>[] };
      const traces = t.rows;
      if (attemptClosed({ traces, ingress: [] }, keys.attemptId) || Date.now() >= deadline) {
        const ids = [...new Set([...(keys.attemptId ? [keys.attemptId] : []), ...traces.map((r) => r.attempt_id).filter((v): v is string => typeof v === "string")])];
        const i = (await c.query(
          `SELECT attempt_id, phase, route, http_status, client_request_id, notebook_id, environment, git_sha, at
             FROM turn_ingress WHERE tenant_id = $1 AND attempt_id = ANY($2::uuid[])`,
          [tenantId, ids],
        )) as { rows: Record<string, unknown>[] };
        return { traces, ingress: i.rows };
      }
      await new Promise((ok) => setTimeout(ok, opts.pollMs ?? 1_000));
    }
  } finally {
    if (!opts.db) await c.end?.();
  }
}

/**
 * Whether the tenant may be swept, and the copy to keep first. No held turn: sweep as before. A held
 * turn sweeps only once its closed accounting row is archived, or once a person who reconciled it
 * by hand says so (`reconciledByHand`), and even then the rows found are archived first.
 */
export async function closeoutHeldAttempt(opts: {
  held: { id: string } | null;
  keys: HeldAttemptKeys | null;
  read: (keys: HeldAttemptKeys) => Promise<AttemptEvidence>;
  reconciledByHand?: boolean;
  now?: () => Date;
}): Promise<HeldAttemptCloseout> {
  const { held, keys } = opts;
  if (!held) return { sweep: true, archive: null, note: null };
  const ack = opts.reconciledByHand === true;
  const kept = (why: string) => `${why}; ${ack ? "swept on the reconciled acknowledgement" : "tenant kept so its decision_traces and turn_ingress rows stay available for reconciliation"}`;
  if (!keys || keys.stepId !== held.id || (keys.attemptId === null && !keys.clientRequestId)) {
    return { sweep: ack, archive: null, note: kept(`held paid turn ${held.id} has no recorded attempt key`) };
  }
  let evidence: AttemptEvidence;
  try {
    evidence = await opts.read(keys);
  } catch (e) {
    return { sweep: ack, archive: null, note: kept(`held paid turn ${held.id}: attempt records unreadable (${(e as Error).message})`) };
  }
  const closed = attemptClosed(evidence, keys.attemptId);
  const archive: HeldAttemptArchive = { keys, readAt: (opts.now ?? (() => new Date()))().toISOString(), closed, ...evidence };
  if (closed) return { sweep: true, archive, note: null };
  return { sweep: ack, archive, note: kept(`held paid turn ${held.id}: accounting row not closed yet (${evidence.traces.length} ledger rows copied)`) };
}

const nullableString = (v: unknown) => v === null || typeof v === "string";

/** Keys read back from an out dir, or null when the file does not hold a well-formed record. */
export function parseHeldKeys(v: unknown): HeldAttemptKeys | null {
  if (!v || typeof v !== "object") return null;
  const k = v as Record<string, unknown>;
  if (typeof k.stepId !== "string" || !nullableString(k.clientRequestId) || !nullableString(k.attemptId) || !nullableString(k.traceId)) return null;
  return { stepId: k.stepId, clientRequestId: k.clientRequestId as string | null, attemptId: k.attemptId as string | null, traceId: k.traceId as string | null };
}

/**
 * teardown.ts's decision for an out dir. No held marker: sweep as before (every stranger-walk out
 * dir). A marker whose closed rows the journey already archived: sweep. Otherwise the same closeout
 * the journey runs, so a later sweep never erases what reconciliation still needs.
 */
export async function outDirHeldCloseout(opts: {
  markerPresent: boolean;
  keys: unknown;
  archived: unknown;
  read: (keys: HeldAttemptKeys) => Promise<AttemptEvidence>;
  reconciledByHand?: boolean;
}): Promise<HeldAttemptCloseout> {
  if (!opts.markerPresent) return { sweep: true, archive: null, note: null };
  const prior = opts.archived as { closed?: unknown; traces?: unknown; ingress?: unknown } | null;
  if (prior?.closed === true) return { sweep: true, archive: null, note: null };
  const keys = parseHeldKeys(opts.keys);
  const out = await closeoutHeldAttempt({ held: { id: keys?.stepId ?? "unknown" }, keys, read: opts.read, reconciledByHand: opts.reconciledByHand });
  // Never replace an earlier copy with one holding fewer rows: the earlier read may be all that is left.
  const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  if (out.archive && (out.archive.traces.length < count(prior?.traces) || out.archive.ingress.length < count(prior?.ingress))) {
    return { ...out, archive: null, note: `${out.note ?? "later read holds fewer rows"}; earlier copy kept` };
  }
  return out;
}
