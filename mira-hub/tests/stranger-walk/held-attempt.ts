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
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { NOTEBOOK_ATTEMPT_HEADER } from "../../src/lib/notebook-chat-types";

export const HELD_ATTEMPT_KEYS_FILE = "held-attempt.json";
export const HELD_ATTEMPT_EVIDENCE_FILE = "held-attempt-evidence.json";
/** Held while one closeout reads, writes the copy and sweeps; a second closeout refuses (#6239 r2). */
export const HELD_ATTEMPT_LOCK_FILE = "held-attempt.lock";
/** The read polls for complete rows this long, may run this much longer, and closes within this. */
export const HELD_READ_WAIT_MS = 20_000;
export const HELD_READ_GRACE_MS = 10_000;
export const HELD_READ_CLOSE_MS = 2_000;
/** The closeout decision's bound; the whole read must fit inside it. */
export const HELD_CLOSEOUT_BOUND_MS = 60_000;
export const HELD_READ_MARGIN_MS = 3_000;

export type HeldAttemptKeys = { stepId: string; clientRequestId: string | null; attemptId: string | null; traceId: string | null };
type Row = Record<string, unknown>;
export type AttemptEvidence = { traces: Row[]; ingress: Row[] };
export type HeldAttemptArchive = { keys: HeldAttemptKeys; tenantId: string; readAt: string; complete: boolean } & AttemptEvidence;
export type HeldAttemptCloseout = { sweep: boolean; archive: HeldAttemptArchive | null; note: string | null };

type Queryable = { query: (sql: string, params: unknown[]) => Promise<unknown> };
/** A client the read opens and closes itself. `destroy` drops the socket when a polite close cannot finish. */
export type DbClient = Queryable & { connect(): Promise<unknown>; end(): Promise<unknown>; destroy?(): void };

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

/**
 * Complete: the ledger is closed, every attempt it holds has a closed row carrying the accounting
 * writer's evidence packet, and both its arrival and response rows. The route's lifecycle fallback
 * (a usage write that failed) closes the attempt with no packet, so that row alone never completes
 * it. Provider, tokens and cost may be null: a stopped attempt leaves them unknown (#6239 r2 F7).
 */
export function evidenceComplete(evidence: AttemptEvidence, attemptId: string | null): boolean {
  if (!attemptClosed(evidence, attemptId)) return false;
  const accounted = (id: string) => evidence.traces.some((r) => r.attempt_id === id && r.lifecycle === "closed" && r.evidence_packet != null);
  const has = (id: string, phase: string) => evidence.ingress.some((r) => r.attempt_id === id && r.phase === phase);
  return attemptIds(evidence.traces).every((id) => accounted(id) && has(id, "arrived") && has(id, "responded"));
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

/**
 * The rows of a request-only copy the marker has since outgrown (#6271). S17's first marker holds
 * only the request id; a standalone teardown that read it publishes its copy under those keys, and
 * S17 may then name the saved stop's attempt. A copy for this tenant, this step and this request id,
 * written before any attempt was named, joins the next read. It never decides on its own: the named
 * attempt is always read again, and a sweep needs that read itself to show it complete as well as
 * the merged copy. The merged copy always keeps the request-only keys, even after such a read
 * confirms it, so it never becomes an exact copy that skips the read: that sweep may still keep the
 * tenant, and a later attempt under the same request must be read (#6273 r1 F1, r2 F3). Anything
 * else stays bound to its exact keys.
 */
export function upgradableArchive(archived: unknown, tenantId: string, keys: HeldAttemptKeys): AttemptEvidence | null {
  if (keys.attemptId === null || !archived || typeof archived !== "object") return null;
  const stored = parseHeldKeys((archived as Row).keys);
  if (!stored || stored.attemptId !== null || stored.stepId !== keys.stepId || stored.clientRequestId !== keys.clientRequestId) return null;
  return boundArchive(archived, tenantId, stored);
}

/** A JSON file in an out dir, or null when it is missing or unreadable. */
export function readOutDirJson(dir: string, file: string): unknown {
  try { return JSON.parse(readFileSync(path.join(dir, file), "utf8")); } catch { return null; }
}

export function writeHeldMarker(dir: string, keys: HeldAttemptKeys): HeldAttemptKeys {
  writeFileSync(path.join(dir, HELD_ATTEMPT_KEYS_FILE), JSON.stringify(keys, null, 1));
  return keys;
}

/**
 * The marker once the notebook readback finds the saved stop (#6239 r3 F9). The progress response
 * carries no attempt header, so the first marker holds only the request id; the saved stop's own
 * attempt then fills it, and closeout needs that attempt's rows, not any attempt under the request
 * id. Keys that already name an attempt, or a readback that found nothing, are left as they are.
 */
export function keysForSavedStop(keys: HeldAttemptKeys, saved: { attemptId: string } | null): HeldAttemptKeys {
  return saved && keys.attemptId === null ? { ...keys, attemptId: saved.attemptId } : keys;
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
  return [HELD_ATTEMPT_KEYS_FILE, HELD_ATTEMPT_EVIDENCE_FILE, HELD_ATTEMPT_LOCK_FILE].filter((f) => existsSync(path.join(dir, f)));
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

type PgClient = {
  connect(): Promise<unknown>;
  query(sql: string, params: unknown[]): Promise<unknown>;
  end(): Promise<unknown>;
  connection?: { stream?: { destroy(): void } };
};

/**
 * A pg client as the read's DbClient. pg's own end() destroys the socket only when a query is
 * active; a polite close to a server that never reads can wait for ever, so `destroy` drops the
 * socket the same way pg does internally.
 */
export function pgDbClient(pg: PgClient): DbClient {
  return {
    connect: () => pg.connect(),
    query: (sql, params) => pg.query(sql, params),
    end: () => pg.end(),
    destroy: () => pg.connection?.stream?.destroy(),
  };
}

/** The staging client the read opens when none is given. */
async function stagingClient(): Promise<DbClient> {
  if (!process.env.NEON_DATABASE_URL) throw new Error("NEON_DATABASE_URL unset — cannot read the held attempt");
  const { Client } = await import("pg");
  return pgDbClient(new Client({ connectionString: process.env.NEON_DATABASE_URL, ssl: { rejectUnauthorized: false } }) as unknown as PgClient);
}

/** `work`, or a rejection naming `what` once `ms` passes. The timer never outlives the race. */
export async function withinDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(`${what} did not finish within ${ms} ms`)), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/**
 * The held attempt's ledger and ingress rows, polled until they are complete or `waitMs` passes.
 * Ingress is read only for attempt ids the tenant's ledger holds, arrivals (no tenant) included.
 *
 * One deadline covers connecting and every query: it starts before the connection and ends
 * `waitMs + graceMs` later, so a connection that never completes or a SELECT that never returns
 * rejects (closeout then keeps the tenant as unreadable). The client is closed on every exit; a
 * close that does not finish within `closeMs` destroys the socket instead (#6239 r2 F8).
 */
/**
 * The poll wait teardown.ts gives the held-attempt read, from CV_HELD_READ_WAIT_MS (#6239 r3 F8).
 * Unset or not a positive whole number: the default. A longer value is cut to the longest wait
 * whose deadline (the wait plus its grace) and the bounded client close still end inside the
 * closeout bound, with a margin: about 45 s against the 60 s bound. The read then always finishes,
 * closes its client and goes through the acknowledgement decision while the out dir's lock is
 * held, and the closeout bound is left as a backstop for a read that ignores its own deadline.
 */
export function heldReadWaitMs(raw: string | undefined, t: { boundMs?: number; graceMs?: number; closeMs?: number; marginMs?: number } = {}): number {
  const asked = Number(raw);
  const wait = Number.isInteger(asked) && asked > 0 ? asked : HELD_READ_WAIT_MS;
  const room = (t.boundMs ?? HELD_CLOSEOUT_BOUND_MS) - (t.closeMs ?? HELD_READ_CLOSE_MS) - (t.marginMs ?? HELD_READ_MARGIN_MS);
  const grace = t.graceMs ?? HELD_READ_GRACE_MS;
  // The read's grace is min(grace, wait): a wait at or above the grace leaves room minus grace; a
  // shorter one doubles, so it gets half the room.
  return Math.max(0, Math.min(wait, room - grace >= grace ? room - grace : Math.floor(room / 2)));
}

/** A held-attempt read that failed, with the rows its earlier queries returned (#6239 r3 F10). */
export class HeldReadError extends Error {
  readonly partial: AttemptEvidence;
  constructor(message: string, partial: AttemptEvidence) {
    super(message);
    this.name = "HeldReadError";
    this.partial = partial;
  }
}

export async function attemptEvidenceFor(
  tenantId: string,
  keys: HeldAttemptKeys,
  opts: { db?: Queryable; client?: () => Promise<DbClient>; waitMs?: number; pollMs?: number; graceMs?: number; closeMs?: number } = {},
): Promise<AttemptEvidence> {
  if (!UUID.test(tenantId)) throw new Error(`refusing: not a tenant uuid: ${tenantId}`);
  if (keys.attemptId !== null && !UUID.test(keys.attemptId)) throw new Error(`refusing: not an attempt id: ${keys.attemptId}`);
  if (keys.attemptId === null && !keys.clientRequestId) throw new Error("refusing: no key for the held attempt");
  const waitMs = opts.waitMs ?? HELD_READ_WAIT_MS;
  const hardMs = waitMs + (opts.graceMs ?? Math.min(HELD_READ_GRACE_MS, waitMs));
  const deadline = Date.now() + waitMs;
  let client: DbClient | undefined;
  let stopped = false;
  // Every row a query has returned so far; a later failure hands these back, never drops them.
  let seen: AttemptEvidence = { traces: [], ingress: [] };
  const work = (async (): Promise<AttemptEvidence> => {
    let c: Queryable | undefined = opts.db;
    if (!c) {
      const made = await (opts.client ?? stagingClient)();
      client = made;
      if (stopped) throw new Error("the held-attempt read was stopped");
      await made.connect();
      c = made;
    }
    for (;;) {
      if (stopped) throw new Error("the held-attempt read was stopped");
      const last = Date.now() >= deadline;
      const t = (await c.query(
        `SELECT attempt_id, lifecycle, outcome, provider, model_used AS model, status, route_reason,
                input_tokens, cached_input_tokens, output_tokens, cost_usd_estimate,
                otel_trace_id, client_request_id, started_at, finished_at, evidence_packet
           FROM decision_traces WHERE tenant_id = $1 AND (attempt_id = $2::uuid OR client_request_id = $3)`,
        [tenantId, keys.attemptId, keys.clientRequestId],
      )) as { rows: Row[] };
      const traces = t.rows;
      seen = mergeEvidence(seen, { traces, ingress: [] });
      const ids = attemptIds(traces);
      let ingress: Row[] = [];
      if (ids.length && (last || attemptClosed({ traces, ingress }, keys.attemptId))) {
        const i = (await c.query(
          `SELECT attempt_id, phase, route, tenant_id, http_status, client_request_id, notebook_id, environment, git_sha, at
             FROM turn_ingress WHERE attempt_id = ANY($2::uuid[]) AND (tenant_id = $1 OR tenant_id IS NULL)`,
          [tenantId, ids],
        )) as { rows: Row[] };
        ingress = i.rows;
        seen = mergeEvidence(seen, { traces: [], ingress });
      }
      if (last || evidenceComplete({ traces, ingress }, keys.attemptId)) return { traces, ingress };
      await new Promise((ok) => setTimeout(ok, Math.min(opts.pollMs ?? 1_000, Math.max(0, deadline - Date.now()))));
    }
  })();
  try {
    return await withinDeadline(work, hardMs, "the held-attempt read");
  } catch (e) {
    throw new HeldReadError((e as Error).message, seen);
  } finally {
    stopped = true;
    work.catch(() => undefined);
    const owned = client;
    if (owned) {
      const closed = await withinDeadline(Promise.resolve().then(() => owned.end()), opts.closeMs ?? HELD_READ_CLOSE_MS, "closing the held-attempt read").then(() => true, () => false);
      if (!closed) owned.destroy?.();
    }
  }
}

/**
 * Whether the tenant may be swept, and the copy to write first. No held turn: sweep as before. A
 * held turn sweeps only when its keys name its own attempt and the copy that will be on disk (the
 * earlier copy merged with a fresh read) is complete, or when a person who reconciled it by hand
 * says so (`reconciledByHand`); even then the rows found are copied first. Keys holding only the
 * request id copy what that finds and keep the tenant: another attempt under the same request must
 * never stand in for the held one (#6239 r3 F9). A copy written for another tenant or attempt is
 * never used and never overwritten.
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
  const exact = onDisk ? boundArchive(opts.archived, opts.tenantId, keys) : null;
  // A request-only copy left by a teardown that overlapped S17's naming joins the read (#6271).
  const prior = exact ?? (onDisk ? upgradableArchive(opts.archived, opts.tenantId, keys) : null);
  if (onDisk && !prior) {
    return { sweep: ack, archive: null, note: kept(`held paid turn ${held.id}: the copy on disk was written for another tenant or attempt, so it is left as it is`) };
  }
  const named = keys.attemptId !== null;
  if (named && exact && evidenceComplete(exact, keys.attemptId)) return { sweep: true, archive: null, note: null };
  let read: AttemptEvidence;
  let unreadable: string | null = null;
  try {
    read = await opts.read(keys);
  } catch (e) {
    unreadable = `attempt records unreadable (${(e as Error).message})`;
    const partial = e instanceof HeldReadError ? e.partial : null;
    if (!partial || (!partial.traces.length && !partial.ingress.length)) {
      return { sweep: ack, archive: null, note: kept(`held paid turn ${held.id}: ${unreadable}`) };
    }
    // The rows its earlier queries returned are merged and published like any read, before any
    // sweep, and decide the same way (#6239 r3 F10).
    read = partial;
  }
  const merged = mergeEvidence(prior, read);
  const complete = evidenceComplete(merged, keys.attemptId);
  // An upgraded copy never decides on its own rows: the fresh read must show the named attempt complete too (#6271).
  const upgraded = prior !== null && exact === null;
  const fresh = !upgraded || evidenceComplete(read, keys.attemptId);
  // An upgraded copy keeps the request-only keys even once a read confirms the named attempt, so the no-read
  // shortcut for an exact copy never applies to it and every later closeout reads again (#6273 r1 F1). A
  // confirmed sweep may still keep the tenant (CV_KEEP=1, a failed teardown), and a later attempt under the
  // same request must then be read, not trusted from this copy (#6273 r2 F3).
  const archiveKeys = upgraded ? { ...keys, attemptId: null } : keys;
  const archive: HeldAttemptArchive = { keys: archiveKeys, tenantId: opts.tenantId, readAt: (opts.now ?? (() => new Date()))().toISOString(), complete, ...merged };
  if (complete && named && fresh) return { sweep: true, archive, note: null };
  const why = unreadable ?? (!named ? "no attempt id names the held turn, so only what its request id finds is copied"
    : complete ? "the copy from before the attempt was named is complete, but this read does not show the named attempt complete yet" : "accounting rows not complete yet");
  return { sweep: ack, archive, note: kept(`held paid turn ${held.id}: ${why} (${merged.traces.length} ledger and ${merged.ingress.length} ingress rows copied)`) };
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

export type OutDirCloseout<T> = { sweep: boolean; note: string | null; swept: T | null };

/** Publish the copy whole: write a temporary file beside it, then rename it into place. */
function publishCopy(dir: string, archive: HeldAttemptArchive): void {
  const file = path.join(dir, HELD_ATTEMPT_EVIDENCE_FILE);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(archive, null, 1));
  renameSync(tmp, file);
}

/**
 * The closeout both entry points run over an out dir: the journey's closeout and teardown.ts
 * (#6239 r2 F6). No marker: sweep as before, with no lock (every stranger-walk out dir). A marker:
 * take the out dir's lock by exclusive create, so a second closeout (or a leftover lock from one
 * killed mid-run) refuses instead of racing; read the marker and copy as they are now, under the
 * lock; decide within `boundMs`; publish the copy whole; and run the sweep while still holding
 * the lock. The lock is removed on every return and throw. `boundMs` is a backstop: a read with a
 * wait from heldReadWaitMs always ends first, with its client closed, and goes through the
 * acknowledgement decision (#6239 r3 F8). A read that overruns the bound may still hold its
 * connection, so the bound refuses even with the acknowledgement.
 */
export async function closeOutDir<T>(dir: string, opts: {
  tenantId: string;
  read: (keys: HeldAttemptKeys) => Promise<AttemptEvidence>;
  sweep: () => T | Promise<T>;
  reconciledByHand?: boolean;
  boundMs?: number;
}): Promise<OutDirCloseout<T>> {
  if (!existsSync(path.join(dir, HELD_ATTEMPT_KEYS_FILE))) return { sweep: true, note: null, swept: await opts.sweep() };
  const lock = path.join(dir, HELD_ATTEMPT_LOCK_FILE);
  let fd: number;
  try {
    fd = openSync(lock, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return { sweep: false, swept: null, note: `another closeout holds ${HELD_ATTEMPT_LOCK_FILE} in this out dir, so the tenant is kept; if none is running (one was killed), remove that file and run the teardown again` };
  }
  try {
    try { writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } finally { closeSync(fd); }
    const ack = opts.reconciledByHand === true;
    const copyPresent = existsSync(path.join(dir, HELD_ATTEMPT_EVIDENCE_FILE));
    const archived = copyPresent ? readOutDirJson(dir, HELD_ATTEMPT_EVIDENCE_FILE) : null;
    if (copyPresent && archived === null) {
      return { sweep: ack, swept: ack ? await opts.sweep() : null, note: `the copy on disk (${HELD_ATTEMPT_EVIDENCE_FILE}) cannot be read, so it is left as it is; ${ack ? "swept on the reconciled acknowledgement" : "tenant kept"}` };
    }
    let decision: HeldAttemptCloseout;
    try {
      decision = await withinDeadline(
        outDirHeldCloseout({ tenantId: opts.tenantId, markerPresent: true, keys: readOutDirJson(dir, HELD_ATTEMPT_KEYS_FILE), archived, read: opts.read, reconciledByHand: ack }),
        opts.boundMs ?? HELD_CLOSEOUT_BOUND_MS,
        "the held-attempt closeout",
      );
    } catch (e) {
      return { sweep: false, swept: null, note: `${(e as Error).message}; tenant kept` };
    }
    if (decision.archive) publishCopy(dir, decision.archive);
    return { sweep: decision.sweep, note: decision.note, swept: decision.sweep ? await opts.sweep() : null };
  } finally {
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
}
