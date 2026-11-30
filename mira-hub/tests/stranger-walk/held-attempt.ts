/**
 * Held paid attempt evidence (#6239). A paid turn the meter admitted but never reconciled (S17 is
 * stopped after a provider dispatch, so it is always one) keeps the whole reservation for a person
 * to reconcile. The records that person needs are the attempt's decision_traces rows (the `started`
 * row and the `closed` row with its usage) and its turn_ingress rows (`arrived` and `responded`),
 * and the tenant sweep deletes them. So closeout copies them into the run's out dir first, and says
 * not to sweep until the copy on disk is complete.
 *
 * Every paid admission leaves a marker (`held-attempt.json`) before its dispatch, and an ordinary
 * ask retires it once reconciled. A marker left behind therefore names the one admitted turn that
 * never reconciled, including a run killed mid-step. The journey's closeout and teardown.ts run the
 * same decision over the marker and the copy on disk: read, merge with the earlier copy, write,
 * then sweep only when what was written is complete. A copy is reused only when it was written for
 * this tenant and this marker's keys; its stored flags are never trusted.
 *
 * Read-only: SELECTs for the walk's own tenant. Ingress is read only for attempt ids that tenant's
 * ledger holds, including the arrival row, which the route writes before auth and so with no tenant.
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { NOTEBOOK_ATTEMPT_HEADER } from "../../src/lib/notebook-chat-types";

export const HELD_ATTEMPT_KEYS_FILE = "held-attempt.json";
export const HELD_ATTEMPT_EVIDENCE_FILE = "held-attempt-evidence.json";

export type HeldAttemptKeys = { stepId: string; clientRequestId: string | null; attemptId: string | null; traceId: string | null };
type Row = Record<string, unknown>;
export type AttemptEvidence = { traces: Row[]; ingress: Row[] };
export type HeldAttemptArchive = { keys: HeldAttemptKeys; tenantId: string; readAt: string; complete: boolean } & AttemptEvidence;
export type HeldAttemptCloseout = { sweep: boolean; archive: HeldAttemptArchive | null; note: string | null };

type Queryable = { query: (sql: string, params: unknown[]) => Promise<unknown> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const attemptIds = (traces: Row[]) => [...new Set(traces.map((r) => r.attempt_id).filter((v): v is string => typeof v === "string"))];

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

/** Complete: the ledger is closed, and every attempt it holds has both its arrival and response rows. */
export function evidenceComplete(evidence: AttemptEvidence, attemptId: string | null): boolean {
  if (!attemptClosed(evidence, attemptId)) return false;
  const has = (id: string, phase: string) => evidence.ingress.some((r) => r.attempt_id === id && r.phase === phase);
  return attemptIds(evidence.traces).every((id) => has(id, "arrived") && has(id, "responded"));
}

/**
 * Merge an earlier copy with a later read, by each table's unique key: (attempt_id, lifecycle) for
 * the ledger and (attempt_id, phase) for ingress. The later row wins; a row only the earlier copy
 * holds is kept, so a read that lost a row never shrinks the copy.
 */
export function mergeEvidence(prior: AttemptEvidence | null, next: AttemptEvidence): AttemptEvidence {
  const merge = (a: Row[], b: Row[], second: string) => {
    const key = (r: Row) => (typeof r.attempt_id === "string" ? `${r.attempt_id}|${String(r[second])}` : `row|${JSON.stringify(r)}`);
    const out = new Map<string, Row>();
    for (const r of a) out.set(key(r), r);
    for (const r of b) out.set(key(r), r);
    return [...out.values()];
  };
  return { traces: merge(prior?.traces ?? [], next.traces, "lifecycle"), ingress: merge(prior?.ingress ?? [], next.ingress, "phase") };
}

const sameKeys = (a: HeldAttemptKeys, b: HeldAttemptKeys) =>
  a.stepId === b.stepId && a.attemptId === b.attemptId && a.clientRequestId === b.clientRequestId;
const rowsOf = (v: unknown): Row[] | null =>
  Array.isArray(v) ? v.filter((r): r is Row => !!r && typeof r === "object" && !Array.isArray(r)) : null;

/**
 * The rows of a copy on disk, only when it was written for this tenant and these keys. A null-key
 * marker never matches a copy. Stored flags are ignored: completeness is recomputed from the rows.
 */
export function boundArchive(archived: unknown, tenantId: string, keys: HeldAttemptKeys): AttemptEvidence | null {
  if (!archived || typeof archived !== "object") return null;
  const a = archived as Row;
  const stored = parseHeldKeys(a.keys);
  if (!stored || a.tenantId !== tenantId || (keys.attemptId === null && keys.clientRequestId === null) || !sameKeys(stored, keys)) return null;
  const traces = rowsOf(a.traces);
  const ingress = rowsOf(a.ingress);
  return traces && ingress ? { traces, ingress } : null;
}

/** A JSON file in an out dir, or null when it is missing or unreadable. */
export function readOutDirJson(dir: string, file: string): unknown {
  try { return JSON.parse(readFileSync(path.join(dir, file), "utf8")); } catch { return null; }
}

export function writeHeldMarker(dir: string, keys: HeldAttemptKeys): HeldAttemptKeys {
  writeFileSync(path.join(dir, HELD_ATTEMPT_KEYS_FILE), JSON.stringify(keys, null, 1));
  return keys;
}

/** Remove the marker once its step is reconciled. A marker naming another step is left alone. */
export function retireHeldMarker(dir: string, stepId: string): boolean {
  const file = path.join(dir, HELD_ATTEMPT_KEYS_FILE);
  if (parseHeldKeys(readOutDirJson(dir, HELD_ATTEMPT_KEYS_FILE))?.stepId !== stepId) return false;
  unlinkSync(file);
  return true;
}

/** Held-attempt files already in an out dir: a fresh run must start without any. */
export function staleHeldFiles(dir: string): string[] {
  return [HELD_ATTEMPT_KEYS_FILE, HELD_ATTEMPT_EVIDENCE_FILE].filter((f) => existsSync(path.join(dir, f)));
}

type ChatResponse = { request(): { postDataJSON(): unknown }; headerValue(name: string): Promise<string | null> };

/** The attempt keys a chat response carries: the sent request id, the attempt header, the trace id. */
export async function responseKeys(stepId: string, response: ChatResponse | null): Promise<HeldAttemptKeys> {
  let sent: unknown = null;
  try { sent = response?.request().postDataJSON() ?? null; } catch { sent = null; }
  const clientRequestId = sent && typeof sent === "object" && typeof (sent as Row).clientRequestId === "string" ? ((sent as Row).clientRequestId as string) : null;
  const header = async (name: string) => (response ? await response.headerValue(name).catch(() => null) : null) ?? null;
  return { stepId, clientRequestId, attemptId: await header(NOTEBOOK_ATTEMPT_HEADER), traceId: await header("x-mira-trace-id") };
}

/**
 * The held attempt's ledger and ingress rows, polled until they are complete or `waitMs` passes.
 * Ingress is read only for attempt ids the tenant's ledger holds, arrivals (no tenant) included.
 */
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
      const last = Date.now() >= deadline;
      const t = (await c.query(
        `SELECT attempt_id, lifecycle, outcome, provider, model_used AS model, status, route_reason,
                input_tokens, cached_input_tokens, output_tokens, cost_usd_estimate,
                otel_trace_id, client_request_id, started_at, finished_at, evidence_packet
           FROM decision_traces WHERE tenant_id = $1 AND (attempt_id = $2::uuid OR client_request_id = $3)`,
        [tenantId, keys.attemptId, keys.clientRequestId],
      )) as { rows: Row[] };
      const traces = t.rows;
      const ids = attemptIds(traces);
      let ingress: Row[] = [];
      if (ids.length && (last || attemptClosed({ traces, ingress }, keys.attemptId))) {
        const i = (await c.query(
          `SELECT attempt_id, phase, route, tenant_id, http_status, client_request_id, notebook_id, environment, git_sha, at
             FROM turn_ingress WHERE attempt_id = ANY($2::uuid[]) AND (tenant_id = $1 OR tenant_id IS NULL)`,
          [tenantId, ids],
        )) as { rows: Row[] };
        ingress = i.rows;
      }
      if (last || evidenceComplete({ traces, ingress }, keys.attemptId)) return { traces, ingress };
      await new Promise((ok) => setTimeout(ok, opts.pollMs ?? 1_000));
    }
  } finally {
    if (!opts.db) await c.end?.();
  }
}

/**
 * Whether the tenant may be swept, and the copy to write first. No held turn: sweep as before. A
 * held turn sweeps only when the copy that will be on disk (the earlier copy merged with a fresh
 * read) is complete, or when a person who reconciled it by hand says so (`reconciledByHand`); even
 * then the rows found are copied first. A copy written for another tenant or attempt is never used
 * and never overwritten.
 */
export async function closeoutHeldAttempt(opts: {
  tenantId: string;
  archived?: unknown;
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
  const onDisk = opts.archived !== null && opts.archived !== undefined;
  const prior = onDisk ? boundArchive(opts.archived, opts.tenantId, keys) : null;
  if (onDisk && !prior) {
    return { sweep: ack, archive: null, note: kept(`held paid turn ${held.id}: the copy on disk was written for another tenant or attempt, so it is left as it is`) };
  }
  if (prior && evidenceComplete(prior, keys.attemptId)) return { sweep: true, archive: null, note: null };
  let read: AttemptEvidence;
  try {
    read = await opts.read(keys);
  } catch (e) {
    return { sweep: ack, archive: null, note: kept(`held paid turn ${held.id}: attempt records unreadable (${(e as Error).message})`) };
  }
  const merged = mergeEvidence(prior, read);
  const complete = evidenceComplete(merged, keys.attemptId);
  const archive: HeldAttemptArchive = { keys, tenantId: opts.tenantId, readAt: (opts.now ?? (() => new Date()))().toISOString(), complete, ...merged };
  if (complete) return { sweep: true, archive, note: null };
  return { sweep: ack, archive, note: kept(`held paid turn ${held.id}: accounting rows not complete yet (${merged.traces.length} ledger and ${merged.ingress.length} ingress rows copied)`) };
}

const nullableString = (v: unknown) => v === null || typeof v === "string";

/** Keys read back from an out dir, or null when the file does not hold a well-formed record. */
export function parseHeldKeys(v: unknown): HeldAttemptKeys | null {
  if (!v || typeof v !== "object") return null;
  const k = v as Row;
  if (typeof k.stepId !== "string" || !nullableString(k.clientRequestId) || !nullableString(k.attemptId) || !nullableString(k.traceId)) return null;
  return { stepId: k.stepId, clientRequestId: k.clientRequestId as string | null, attemptId: k.attemptId as string | null, traceId: k.traceId as string | null };
}

/**
 * The out-dir decision, shared by the journey's closeout and teardown.ts. No marker: sweep as
 * before (every stranger-walk out dir). A marker: the held closeout above, over the copy on disk.
 */
export async function outDirHeldCloseout(opts: {
  tenantId: string;
  markerPresent: boolean;
  keys: unknown;
  archived: unknown;
  read: (keys: HeldAttemptKeys) => Promise<AttemptEvidence>;
  reconciledByHand?: boolean;
}): Promise<HeldAttemptCloseout> {
  if (!opts.markerPresent) return { sweep: true, archive: null, note: null };
  const keys = parseHeldKeys(opts.keys);
  return closeoutHeldAttempt({ tenantId: opts.tenantId, archived: opts.archived, held: { id: keys?.stepId ?? "unknown" }, keys, read: opts.read, reconciledByHand: opts.reconciledByHand });
}
