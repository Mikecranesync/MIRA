/**
 * #6239: S17 is stopped after a provider dispatch, so its turn stays held on the meter and the
 * reservation is reconciled by hand. Teardown deletes the tenant's decision_traces and turn_ingress,
 * which are the records that reconciliation needs. Closeout must copy the held attempt's rows
 * before any sweep, and must not sweep while the copy on disk is incomplete or unreadable.
 *
 * Rows follow the notebook route. The stop branch: recordTurn saves the stopped turn first, then
 * finishAndPersist appends the `closed` row (status `error`, outcome `cancelled`) beside the
 * `started` row openTurn wrote (migrations 091 and 092). The ingress wrapper (093): the `arrived`
 * row is a snapshot taken before auth, so it carries no tenant; the `responded` row is written after
 * the turn returns, not awaited, with the tenant.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NOTEBOOK_ATTEMPT_HEADER } from "@/lib/notebook-chat-types";
import {
  attemptClosed,
  attemptEvidenceFor,
  boundArchive,
  closeOutDir,
  closeoutHeldAttempt,
  evidenceComplete,
  HELD_ATTEMPT_EVIDENCE_FILE,
  HELD_ATTEMPT_KEYS_FILE,
  HELD_ATTEMPT_LOCK_FILE,
  HELD_CLOSEOUT_BOUND_MS,
  HELD_READ_CLOSE_MS,
  HELD_READ_GRACE_MS,
  HELD_READ_MARGIN_MS,
  HELD_READ_WAIT_MS,
  HeldReadError,
  heldReadWaitMs,
  keysForSavedStop,
  mergeEvidence,
  outDirHeldCloseout,
  parseHeldKeys,
  pgDbClient,
  readOutDirJson,
  responseKeys,
  retireHeldMarker,
  staleHeldFiles,
  upgradableArchive,
  writeHeldMarker,
  type AttemptEvidence,
  type HeldAttemptKeys,
} from "./held-attempt";
import fx from "./fixtures-accounting.json";
import { admitPaidTurn, heldTurnOf, reconciledVerified, reconcilePaidTurn, settlementOf } from "./journey-guard";
import { BudgetMeter } from "./staging";

const T = "11111111-2222-3333-4444-555555555555";
const T_OTHER = "99999999-2222-3333-4444-555555555555";
const ATTEMPT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const keys: HeldAttemptKeys = { stepId: "S17-cancel-answer", clientRequestId: "req-17", attemptId: ATTEMPT, traceId: "1".repeat(32) };
const started = {
  attempt_id: ATTEMPT, lifecycle: "started", outcome: null, provider: null, model: null, status: null,
  input_tokens: null, cached_input_tokens: null, output_tokens: null, cost_usd_estimate: null, client_request_id: "req-17",
};
// The staging shape of a stopped attempt's closed row (all 114 since turn_ingress began): the
// accounting packet is present, and provider, tokens and cost are null.
const closed = { ...started, lifecycle: "closed", outcome: "cancelled", status: "error", evidence_packet: { stopped: true } };
const arrived = { attempt_id: ATTEMPT, phase: "arrived", tenant_id: null, http_status: null };
const responded = { attempt_id: ATTEMPT, phase: "responded", tenant_id: T, http_status: 200 };
const ingress = [arrived, responded];
const otherPair = [{ ...started, attempt_id: OTHER }, { ...closed, attempt_id: OTHER }];
const otherIngress = [{ ...arrived, attempt_id: OTHER }, { ...responded, attempt_id: OTHER }];
const runtime = { gitSha: "build", builtAt: "start", deploymentGeneration: "gen", fingerprintHash: "fp" };

type Rows = Record<string, unknown>[];

/**
 * A staging double. Each read returns the next scripted answer, then the last. The ingress table
 * behaves like the route's rows: the tenantless arrival is visible only to a query that asks for it.
 */
function stagingDb(traceReads: Rows[], ingressReads: Rows[] = [ingress]) {
  const seen: { sql: string; params: unknown[] }[] = [];
  let traceN = 0;
  let ingressN = 0;
  return {
    seen,
    db: {
      query: async (sql: string, params: unknown[]) => {
        seen.push({ sql, params });
        if (/FROM turn_ingress/.test(sql)) {
          const rows = ingressReads[Math.min(ingressN++, ingressReads.length - 1)];
          return { rows: rows.filter((r) => r.tenant_id !== null || /tenant_id IS NULL/.test(sql)) };
        }
        return { rows: traceReads[Math.min(traceN++, traceReads.length - 1)] };
      },
    },
  };
}

/** A funded S17 that was admitted and stopped: its turn is held, as the journey leaves it. */
function stoppedS17() {
  const meter = new BudgetMeter(1.15, 0.191666);
  admitPaidTurn(meter, runtime, runtime, "S17-cancel-answer");
  return meter;
}

const archiveOf = (over: Record<string, unknown> = {}) => ({
  keys, tenantId: T, readAt: "2026-11-30T05:00:00.000Z", complete: true, traces: [started, closed], ingress, ...over,
});

describe("#6239: closeout keeps the held S17 attempt's accounting before any sweep", () => {
  it("a Stop whose accounting row closes after the saved stop is archived with both ingress phases, then swept, with the reservation still held", async () => {
    const meter = stoppedS17();
    const held = heldTurnOf(meter);
    expect(held).toEqual({ id: "S17-cancel-answer", usd: meter.perTurn });
    const { db } = stagingDb([[started], [started, closed]]);
    const out = await closeoutHeldAttempt({ tenantId: T, held, keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 5_000, pollMs: 1 }) });
    expect(out.archive).toMatchObject({ keys, tenantId: T, complete: true, traces: [started, closed], ingress: [arrived, responded] });
    expect(out.sweep).toBe(true);
    expect(settlementOf(meter, 1.15).settle).toBe(false);
    expect(meter.booked).toBe(meter.perTurn);
  });

  it("an accounting row that never closes within the bound is archived as found and the tenant is kept", async () => {
    const meter = stoppedS17();
    const { db } = stagingDb([[started]]);
    const out = await closeoutHeldAttempt({ tenantId: T, held: heldTurnOf(meter), keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 20, pollMs: 1 }) });
    expect(out.archive).toMatchObject({ complete: false, traces: [started], ingress });
    expect(out.sweep).toBe(false);
    expect(out.note).toMatch(/S17-cancel-answer.*kept/);
    expect(settlementOf(meter, 1.15).settle).toBe(false);
  });

  it("a closed ledger whose response row lands later keeps polling, and the copy holds both phases", async () => {
    const { db } = stagingDb([[started, closed]], [[arrived], [arrived, responded]]);
    const out = await closeoutHeldAttempt({ tenantId: T, held: heldTurnOf(stoppedS17()), keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 5_000, pollMs: 1 }) });
    expect(out).toMatchObject({ sweep: true, archive: { complete: true, ingress: [arrived, responded] } });
  });

  it("a response row still missing at the deadline keeps the tenant, with what was found copied", async () => {
    const { db } = stagingDb([[started, closed]], [[arrived]]);
    const out = await closeoutHeldAttempt({ tenantId: T, held: heldTurnOf(stoppedS17()), keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 20, pollMs: 1 }) });
    expect(out).toMatchObject({ sweep: false, archive: { complete: false, ingress: [arrived] }, note: expect.stringMatching(/kept/) });
  });

  it("an unreadable ledger keeps the tenant", async () => {
    const out = await closeoutHeldAttempt({ tenantId: T, held: heldTurnOf(stoppedS17()), keys, read: async () => { throw new Error("connection refused"); } });
    expect(out).toMatchObject({ sweep: false, archive: null, note: expect.stringMatching(/connection refused.*kept/) });
  });

  it.each([
    ["no keys were recorded", null],
    ["neither an attempt id nor a client request id", { ...keys, attemptId: null, clientRequestId: null }],
    ["keys recorded for another step", { ...keys, stepId: "S9-missing-manual" }],
  ] as const)("keeps the tenant when %s", async (_label, k) => {
    let reads = 0;
    const out = await closeoutHeldAttempt({ tenantId: T, held: heldTurnOf(stoppedS17()), keys: k, read: async () => { reads++; return { traces: [started, closed], ingress }; } });
    expect(out).toMatchObject({ sweep: false, archive: null, note: expect.stringMatching(/kept/) });
    expect(reads).toBe(0);
  });

  it("control: with no held turn the sweep runs as today and nothing is read", async () => {
    const meter = new BudgetMeter(1.15, 0.191666);
    expect(heldTurnOf(meter)).toBeNull();
    let reads = 0;
    const out = await closeoutHeldAttempt({ tenantId: T, held: heldTurnOf(meter), keys, read: async () => { reads++; return { traces: [], ingress: [] }; } });
    expect(out).toEqual({ sweep: true, archive: null, note: null });
    expect(reads).toBe(0);
  });

  it("a human's reconciled acknowledgement allows the sweep, and the found rows are still archived first", async () => {
    const out = await closeoutHeldAttempt({ tenantId: T, held: heldTurnOf(stoppedS17()), keys, reconciledByHand: true, read: async () => ({ traces: [started], ingress }) });
    expect(out).toMatchObject({ sweep: true, archive: { complete: false, traces: [started] } });
  });
});

describe("#6239: the held-attempt read", () => {
  it("reads the ledger for the walk tenant, then ingress for the attempts that ledger holds, arrivals included", async () => {
    const { db, seen } = stagingDb([[started, closed]]);
    const out = await attemptEvidenceFor(T, keys, { db, waitMs: 0 });
    expect(out).toEqual({ traces: [started, closed], ingress: [arrived, responded] });
    expect(seen[0].sql).toMatch(/FROM decision_traces WHERE tenant_id = \$1 AND \(attempt_id = \$2::uuid OR client_request_id = \$3\)/);
    expect(seen[0].sql).toMatch(/model_used AS model/);
    expect(seen[0].params).toEqual([T, ATTEMPT, "req-17"]);
    expect(seen[1].sql).toMatch(/FROM turn_ingress\s+WHERE attempt_id = ANY\(\$2::uuid\[\]\) AND \(tenant_id = \$1 OR tenant_id IS NULL\)/);
    expect(seen[1].params).toEqual([T, [ATTEMPT]]);
  });

  it("finds a stopped attempt by its request id when the attempt header was missing", async () => {
    const { db, seen } = stagingDb([[started, closed]]);
    expect(await attemptEvidenceFor(T, { ...keys, attemptId: null }, { db, waitMs: 0 })).toEqual({ traces: [started, closed], ingress });
    expect(seen[0].params).toEqual([T, null, "req-17"]);
    expect(seen[1].params).toEqual([T, [ATTEMPT]]);
  });

  it("never reads ingress for an attempt id the tenant's ledger does not hold", async () => {
    const { db, seen } = stagingDb([[]]);
    expect(await attemptEvidenceFor(T, keys, { db, waitMs: 0 })).toEqual({ traces: [], ingress: [] });
    expect(seen.filter((s) => /FROM turn_ingress/.test(s.sql))).toHaveLength(0);
  });

  it("refuses a non-uuid tenant, a malformed attempt id, or no key at all", async () => {
    const { db } = stagingDb([[closed]]);
    await expect(attemptEvidenceFor("mike", keys, { db, waitMs: 0 })).rejects.toThrow(/tenant uuid/);
    await expect(attemptEvidenceFor(T, { ...keys, attemptId: "x" }, { db, waitMs: 0 })).rejects.toThrow(/attempt id/);
    await expect(attemptEvidenceFor(T, { ...keys, attemptId: null, clientRequestId: null }, { db, waitMs: 0 })).rejects.toThrow(/no key/);
  });

  it("an attempt counts as closed only when every started attempt has its closed row", () => {
    expect(attemptClosed({ traces: [started, closed], ingress }, ATTEMPT)).toBe(true);
    expect(attemptClosed({ traces: [started, closed], ingress }, null)).toBe(true);
    expect(attemptClosed({ traces: [], ingress }, ATTEMPT)).toBe(false);
    expect(attemptClosed({ traces: [started], ingress }, ATTEMPT)).toBe(false);
    expect(attemptClosed({ traces: [started, closed, { ...started, attempt_id: OTHER }], ingress }, ATTEMPT)).toBe(false);
  });

  it("another attempt's closed row, or one with no attempt id, never closes the held attempt", () => {
    expect(attemptClosed({ traces: otherPair, ingress }, ATTEMPT)).toBe(false);
    expect(attemptClosed({ traces: [{ ...closed, attempt_id: null }], ingress }, null)).toBe(false);
    expect(attemptClosed({ traces: [{ ...closed, attempt_id: null }], ingress }, ATTEMPT)).toBe(false);
  });

  it("evidence is complete only with the closed ledger and both ingress phases for every attempt found", () => {
    expect(evidenceComplete({ traces: [started, closed], ingress }, ATTEMPT)).toBe(true);
    expect(evidenceComplete({ traces: [started, closed], ingress: [arrived] }, ATTEMPT)).toBe(false);
    expect(evidenceComplete({ traces: [started, closed], ingress: [responded] }, ATTEMPT)).toBe(false);
    expect(evidenceComplete({ traces: [started, closed], ingress: otherIngress }, ATTEMPT)).toBe(false);
    expect(evidenceComplete({ traces: [started], ingress }, ATTEMPT)).toBe(false);
    expect(evidenceComplete({ traces: [...otherPair, started, closed], ingress }, ATTEMPT)).toBe(false);
    expect(evidenceComplete({ traces: [...otherPair, started, closed], ingress: [...ingress, ...otherIngress] }, ATTEMPT)).toBe(true);
  });

  it("the read keeps waiting past another attempt's closed pair until the held attempt closes", async () => {
    const { db } = stagingDb([otherPair, [...otherPair, started, closed]], [[...otherIngress, ...ingress]]);
    const out = await closeoutHeldAttempt({ tenantId: T, held: { id: "S17-cancel-answer" }, keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 5_000, pollMs: 1 }) });
    expect(out).toMatchObject({ sweep: true, archive: { complete: true, traces: [...otherPair, started, closed] } });
  });

  it("closeout keeps the tenant when the request's only closed row belongs to another attempt", async () => {
    const { db } = stagingDb([otherPair], [otherIngress]);
    const out = await closeoutHeldAttempt({ tenantId: T, held: heldTurnOf(stoppedS17()), keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 20, pollMs: 1 }) });
    expect(out).toMatchObject({ sweep: false, archive: { complete: false }, note: expect.stringMatching(/kept/) });
  });
});

describe("#6239: the copy on disk decides the sweep", () => {
  const counted = (evidence: { traces: Rows; ingress: Rows }) => {
    const calls: HeldAttemptKeys[] = [];
    return { calls, read: async (k: HeldAttemptKeys) => { calls.push(k); return evidence; } };
  };
  const keysB: HeldAttemptKeys = { ...keys, clientRequestId: "req-B", attemptId: OTHER };

  it("control: an out dir with no held marker sweeps as today, reading nothing", async () => {
    const r = counted({ traces: [], ingress: [] });
    expect(await outDirHeldCloseout({ tenantId: T, markerPresent: false, keys: null, archived: null, read: r.read })).toEqual({ sweep: true, archive: null, note: null });
    expect(r.calls).toHaveLength(0);
  });

  it("a complete copy bound to this tenant and attempt sweeps without a second read", async () => {
    const r = counted({ traces: [], ingress: [] });
    expect(await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys, archived: archiveOf(), read: r.read })).toEqual({ sweep: true, archive: null, note: null });
    expect(r.calls).toHaveLength(0);
  });

  it("a closed copy for another attempt never sweeps the open attempt the marker names, and is left in place", async () => {
    const r = counted({ traces: [{ ...started, attempt_id: OTHER }], ingress: [] });
    const out = await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys: keysB, archived: archiveOf({ closed: true }), read: r.read });
    expect(out).toMatchObject({ sweep: false, archive: null, note: expect.stringMatching(/another tenant or attempt/) });
    expect(r.calls).toHaveLength(0);
  });

  it("a copy written for another tenant never authorizes the sweep", async () => {
    const r = counted({ traces: [], ingress: [] });
    const out = await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys, archived: archiveOf({ tenantId: T_OTHER, closed: true }), read: r.read });
    expect(out).toMatchObject({ sweep: false, archive: null, note: expect.stringMatching(/another tenant or attempt/) });
  });

  it("a copy binds only to its own tenant and keys, never to a marker with no ids, and only with row lists", () => {
    expect(boundArchive(archiveOf(), T, keys)).toEqual({ traces: [started, closed], ingress });
    const none = { ...keys, attemptId: null, clientRequestId: null };
    expect(boundArchive(archiveOf({ keys: none }), T, none)).toBeNull();
    expect(boundArchive(archiveOf({ traces: "rows" }), T, keys)).toBeNull();
    expect(boundArchive(archiveOf({ keys: { ...keys, stepId: "S5-ask" } }), T, keys)).toBeNull();
  });

  it("a stored complete flag is not trusted: rows that do not close the attempt are read again", async () => {
    const r = counted({ traces: [started], ingress });
    const out = await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys, archived: archiveOf({ closed: true, complete: true, traces: [started] }), read: r.read });
    expect(out).toMatchObject({ sweep: false, archive: { complete: false, traces: [started] } });
    expect(r.calls).toEqual([keys]);
  });

  it("a held marker with complete rows on staging archives them, then sweeps", async () => {
    const r = counted({ traces: [started, closed], ingress });
    const out = await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys, archived: null, read: r.read });
    expect(out).toMatchObject({ sweep: true, archive: { keys, tenantId: T, complete: true, traces: [started, closed], ingress } });
    expect(r.calls).toEqual([keys]);
  });

  it("a held marker whose row never closed refuses the sweep, keeping what it found", async () => {
    const r = counted({ traces: [started], ingress });
    const out = await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys, archived: null, read: r.read });
    expect(out).toMatchObject({ sweep: false, archive: { complete: false, traces: [started] }, note: expect.stringMatching(/kept/) });
  });

  it.each([
    ["an unreadable keys file", null],
    ["keys with no step", { ...keys, stepId: 7 }],
    ["keys with a non-string attempt id", { ...keys, attemptId: 7 }],
    ["keys with neither id", { ...keys, attemptId: null, clientRequestId: null }],
  ])("refuses on %s without reading", async (_label, k) => {
    const r = counted({ traces: [started, closed], ingress });
    expect(await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys: k, archived: null, read: r.read })).toMatchObject({ sweep: false, archive: null, note: expect.stringMatching(/kept/) });
    expect(r.calls).toHaveLength(0);
  });

  it("a person's reconciled acknowledgement sweeps, still copying the rows found", async () => {
    const r = counted({ traces: [started], ingress });
    expect(await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys, archived: null, reconciledByHand: true, read: r.read }))
      .toMatchObject({ sweep: true, archive: { complete: false, traces: [started] } });
  });

  it("a later read with the close but fewer ingress rows is merged with the earlier copy, and the sweep is decided from the merged copy", async () => {
    const prior = archiveOf({ complete: false, traces: [started], ingress: [arrived, responded] });
    const out = await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys, archived: prior, read: counted({ traces: [started, closed], ingress: [arrived] }).read });
    expect(out).toMatchObject({ sweep: true, archive: { complete: true, traces: [started, closed], ingress: [arrived, responded] } });
  });

  it("a row only the earlier read saw survives a later read that lost it", async () => {
    const prior = archiveOf({ complete: false, traces: [started], ingress: [arrived] });
    const out = await outDirHeldCloseout({ tenantId: T, markerPresent: true, keys, archived: prior, read: counted({ traces: [], ingress: [] }).read });
    expect(out).toMatchObject({ sweep: false, archive: { complete: false, traces: [started], ingress: [arrived] } });
  });

  it("a newer copy of the same row replaces the earlier one, and no row appears twice", () => {
    const merged = mergeEvidence({ traces: [started], ingress: [arrived] }, { traces: [{ ...started, status: "newer" }, closed], ingress: [arrived, responded] });
    expect(merged).toEqual({ traces: [{ ...started, status: "newer" }, closed], ingress: [arrived, responded] });
  });
});

describe("#6239: a paid ask retires its marker only on verified accounting", () => {
  const admitted = () => {
    const meter = new BudgetMeter(1, 0.1);
    admitPaidTurn(meter, runtime, runtime, "S5-ask");
    return meter;
  };
  const served = { traceId: "S5-trace", rows: [], verdict: { ok: true, kind: "served", answerUsd: 0.01, jevInputTokens: 0 } as const };

  it("a lost response releases the hold but halts the meter, so it is not verified and the marker stays", () => {
    const meter = admitted();
    reconcilePaidTurn(meter, "S5-ask", null, undefined);
    expect(heldTurnOf(meter)).toBeNull();
    expect(meter.unbounded).toBe("S5-ask");
    expect(reconciledVerified(meter, "S5-ask")).toBe(false);
  });

  it("a turn admitted and not yet reconciled is not verified", () => {
    expect(reconciledVerified(admitted(), "S5-ask")).toBe(false);
  });

  it("control: a served turn with its verified ledger receipt is verified", () => {
    const meter = admitted();
    reconcilePaidTurn(meter, "S5-ask", fx.served.sse, served);
    expect(meter.unbounded).toBeNull();
    expect(reconciledVerified(meter, "S5-ask")).toBe(true);
  });
});

describe("#6239: the held marker on disk", () => {
  const dir = () => mkdtempSync(path.join(tmpdir(), "held-marker-"));
  const fakeResponse = (sent: unknown, headers: Record<string, string>) => ({
    request: () => ({ postDataJSON: () => sent }),
    headerValue: async (name: string) => headers[name.toLowerCase()] ?? null,
  });

  it("a written marker reads back as the same keys", () => {
    const d = dir();
    writeHeldMarker(d, keys);
    expect(readOutDirJson(d, HELD_ATTEMPT_KEYS_FILE)).toEqual(keys);
  });

  it("retiring removes only the marker that names the reconciled step", () => {
    const d = dir();
    writeHeldMarker(d, { ...keys, stepId: "S5-ask" });
    expect(retireHeldMarker(d, "S17-cancel-answer")).toBe(false);
    expect(existsSync(path.join(d, HELD_ATTEMPT_KEYS_FILE))).toBe(true);
    expect(retireHeldMarker(d, "S5-ask")).toBe(true);
    expect(existsSync(path.join(d, HELD_ATTEMPT_KEYS_FILE))).toBe(false);
    expect(retireHeldMarker(d, "S5-ask")).toBe(false);
  });

  it("an out dir holding a marker or a copy from an earlier run is reported, and a fresh one is not", () => {
    const d = dir();
    expect(staleHeldFiles(d)).toEqual([]);
    writeFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "{}");
    expect(staleHeldFiles(d)).toEqual([HELD_ATTEMPT_EVIDENCE_FILE]);
    writeHeldMarker(d, keys);
    expect(staleHeldFiles(d)).toEqual([HELD_ATTEMPT_KEYS_FILE, HELD_ATTEMPT_EVIDENCE_FILE]);
    writeFileSync(path.join(d, HELD_ATTEMPT_LOCK_FILE), "{}");
    expect(staleHeldFiles(d)).toEqual([HELD_ATTEMPT_KEYS_FILE, HELD_ATTEMPT_EVIDENCE_FILE, HELD_ATTEMPT_LOCK_FILE]);
  });

  it("keys come from the sent request and the response headers; no response means no keys", async () => {
    const res = fakeResponse({ message: "q", clientRequestId: "req-5" }, { [NOTEBOOK_ATTEMPT_HEADER]: ATTEMPT, "x-mira-trace-id": "2".repeat(32) });
    expect(await responseKeys("S5-ask", res)).toEqual({ stepId: "S5-ask", clientRequestId: "req-5", attemptId: ATTEMPT, traceId: "2".repeat(32) });
    expect(await responseKeys("S5-ask", fakeResponse(null, {}))).toEqual({ stepId: "S5-ask", clientRequestId: null, attemptId: null, traceId: null });
    expect(await responseKeys("S5-ask", null)).toEqual({ stepId: "S5-ask", clientRequestId: null, attemptId: null, traceId: null });
  });
});

describe("#6239 r2: a stopped attempt is accounted only when its closed row carries the accounting packet", () => {
  // The route's lifecycle fallback (turn-lifecycle closeTurn) copies the started row, which has no
  // packet, when the usage write failed: a closed row with no packet and no provider.
  const fallback = { ...closed, evidence_packet: null };
  const stopped = { tenantId: T, held: { id: keys.stepId }, keys };

  it("precondition: the control row is the staging shape: a packet, with no provider, tokens or cost", () => {
    expect(closed.evidence_packet).not.toBeNull();
    for (const f of ["provider", "input_tokens", "cached_input_tokens", "output_tokens", "cost_usd_estimate"]) expect((closed as Record<string, unknown>)[f]).toBeNull();
    expect(fallback.evidence_packet).toBeNull();
  });

  it("the route's fallback close, with both ingress phases, is copied as found and the tenant is kept", async () => {
    expect(attemptClosed({ traces: [started, fallback], ingress }, ATTEMPT)).toBe(true);
    expect(evidenceComplete({ traces: [started, fallback], ingress }, ATTEMPT)).toBe(false);
    const out = await closeoutHeldAttempt({ ...stopped, read: async () => ({ traces: [started, fallback], ingress }) });
    expect(out.sweep).toBe(false);
    expect(out.archive).toMatchObject({ complete: false, traces: [started, fallback], ingress });
    expect(out.note).toMatch(/S17-cancel-answer.*not complete.*kept/);
  });

  it("control: a packet-bearing cancelled row whose provider, tokens and cost are null sweeps", async () => {
    const out = await closeoutHeldAttempt({ ...stopped, read: async () => ({ traces: [started, closed], ingress }) });
    expect(out).toMatchObject({ sweep: true, archive: { complete: true, traces: [started, closed] } });
  });

  it("every attempt found needs its packet: a retry's fallback close for the same request keeps the tenant", async () => {
    const traces = [started, closed, { ...started, attempt_id: OTHER }, { ...fallback, attempt_id: OTHER }];
    expect(evidenceComplete({ traces, ingress: [...ingress, ...otherIngress] }, ATTEMPT)).toBe(false);
    expect(evidenceComplete({ traces: [...traces.slice(0, 2), ...otherPair], ingress: [...ingress, ...otherIngress] }, ATTEMPT)).toBe(true);
  });

  it("a person's reconciled acknowledgement still sweeps a fallback close, copying it first", async () => {
    const out = await closeoutHeldAttempt({ ...stopped, reconciledByHand: true, read: async () => ({ traces: [started, fallback], ingress }) });
    expect(out).toMatchObject({ sweep: true, archive: { complete: false, traces: [started, fallback] } });
  });
});

describe("#6239 r2: the held-attempt read finishes within its deadline however the database stalls", () => {
  const never = <V>() => new Promise<V>(() => {});
  type Fake = { connect(): Promise<unknown>; query(sql: string, params: unknown[]): Promise<unknown>; end(): Promise<unknown>; destroy(): void };
  const fake = (over: Partial<Fake>) => {
    const calls = { connect: 0, query: 0, end: 0, destroy: 0 };
    const make = async (): Promise<Fake> => ({
      connect: () => { calls.connect++; return (over.connect ?? (async () => undefined))(); },
      query: (sql: string, params: unknown[]) => { calls.query++; return (over.query ?? (async () => ({ rows: [] })))(sql, params); },
      end: () => { calls.end++; return (over.end ?? (async () => undefined))(); },
      destroy: () => { calls.destroy++; },
    });
    return { calls, make };
  };
  const quick = { waitMs: 30, graceMs: 30, closeMs: 30, pollMs: 5 };
  const timed = async (work: Promise<unknown>) => {
    const t0 = Date.now();
    const err = await work.then(() => null, (e: Error) => e);
    return { err, ms: Date.now() - t0 };
  };

  it("a connection that never completes rejects within the deadline and closes the client", async () => {
    const f = fake({ connect: () => never() });
    const r = await timed(attemptEvidenceFor(T, keys, { ...quick, client: f.make }));
    expect(r.err?.message).toMatch(/did not finish within 60 ms/);
    expect(r.ms).toBeLessThan(1_000);
    expect(f.calls).toMatchObject({ connect: 1, query: 0, end: 1, destroy: 0 });
  });

  it("an established connection whose SELECT never returns rejects within the deadline and closes the client", async () => {
    const f = fake({ query: () => never() });
    const r = await timed(attemptEvidenceFor(T, keys, { ...quick, client: f.make }));
    expect(r.err?.message).toMatch(/did not finish within 60 ms/);
    expect(r.ms).toBeLessThan(1_000);
    expect(f.calls).toMatchObject({ connect: 1, query: 1, end: 1 });
  });

  it("a close that also hangs still returns within the deadline plus the close bound, and the socket is destroyed", async () => {
    const f = fake({ connect: () => never(), end: () => never() });
    const r = await timed(attemptEvidenceFor(T, keys, { ...quick, client: f.make }));
    expect(r.err?.message).toMatch(/did not finish/);
    expect(r.ms).toBeLessThan(1_000);
    expect(f.calls).toMatchObject({ end: 1, destroy: 1 });
  });

  it("the poll deadline starts before connecting: a slow connect leaves no time for a second poll", async () => {
    let connected = 0;
    const f = fake({ connect: () => new Promise((ok) => setTimeout(() => { connected = Date.now(); ok(undefined); }, 40)) });
    const r = await timed(attemptEvidenceFor(T, keys, { waitMs: 30, graceMs: 500, closeMs: 30, pollMs: 200, client: f.make }));
    expect(connected).toBeGreaterThan(0);
    expect(r.err).toBeNull();
    expect(f.calls.query).toBe(1);
    expect(r.ms).toBeLessThan(150);
  });

  it("control: a read that answers in time returns its rows and closes the client once", async () => {
    const f = fake({ query: async (sql: string) => ({ rows: /FROM turn_ingress/.test(sql) ? ingress : [started, closed] }) });
    const out = await attemptEvidenceFor(T, keys, { ...quick, client: f.make });
    expect(out).toEqual({ traces: [started, closed], ingress });
    expect(f.calls.end).toBe(1);
  });

  // Real pg clients against a local listener that accepts and never answers: one server reads what
  // it is sent (a stalled database), one never reads at all (a wedged one).
  const silentServer = async (reads: boolean) => {
    const sockets: net.Socket[] = [];
    const closedSockets: net.Socket[] = [];
    const server = net.createServer((s) => { sockets.push(s); s.on("close", () => closedSockets.push(s)); if (reads) s.resume(); else s.pause(); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const url = `postgres://walk:walk@127.0.0.1:${(server.address() as net.AddressInfo).port}/walk`;
    return { sockets, closedSockets, url, stop: () => { for (const s of sockets) s.destroy(); server.close(); } };
  };
  const realClient = async (url: string) => {
    const { Client } = await import("pg");
    const raw = new Client({ connectionString: url });
    return { raw: raw as unknown as { connection: { stream: { destroyed: boolean } } }, make: async () => pgDbClient(raw as never) };
  };

  it("a real pg client against a server that reads and never answers rejects in time and its socket closes", async () => {
    const srv = await silentServer(true);
    try {
      const c = await realClient(srv.url);
      const r = await timed(attemptEvidenceFor(T, keys, { waitMs: 150, graceMs: 100, closeMs: 500, client: c.make }));
      expect(r.err?.message).toMatch(/did not finish within 250 ms/);
      expect(r.ms).toBeLessThan(2_000);
      const until = Date.now() + 2_000;
      while (srv.closedSockets.length < srv.sockets.length && Date.now() < until) await new Promise((ok) => setTimeout(ok, 10));
      expect(srv.sockets.length).toBe(1);
      expect(srv.closedSockets.length).toBe(1);
      expect(c.raw.connection.stream.destroyed).toBe(true);
    } finally {
      srv.stop();
    }
  });

  it("a real pg client against a server that never reads: the polite close cannot finish, so the socket is destroyed", async () => {
    const srv = await silentServer(false);
    try {
      const c = await realClient(srv.url);
      const r = await timed(attemptEvidenceFor(T, keys, { waitMs: 150, graceMs: 100, closeMs: 200, client: c.make }));
      expect(r.err?.message).toMatch(/did not finish within 250 ms/);
      expect(r.ms).toBeLessThan(2_000);
      expect(srv.sockets.length).toBe(1);
      expect(c.raw.connection.stream.destroyed).toBe(true);
    } finally {
      srv.stop();
    }
  });

  it("the defaults fit inside the closeout's own bound", () => {
    expect(HELD_READ_WAIT_MS + HELD_READ_GRACE_MS + HELD_READ_CLOSE_MS).toBeLessThan(HELD_CLOSEOUT_BOUND_MS);
  });
});

describe("#6239 r2: one closeout at a time per out dir, and the copy on disk never shrinks", () => {
  const deferred = <V>() => { let resolve!: (v: V) => void; const p = new Promise<V>((ok) => { resolve = ok; }); return { p, resolve }; };
  const heldDir = () => { const d = mkdtempSync(path.join(tmpdir(), "held-lock-")); writeHeldMarker(d, keys); return d; };
  const copyOf = (d: string) => JSON.parse(readFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "utf8"));
  const lockOf = (d: string) => existsSync(path.join(d, HELD_ATTEMPT_LOCK_FILE));
  const complete: AttemptEvidence = { traces: [started, closed], ingress };
  const counted = (evidence: AttemptEvidence) => { const n = { reads: 0 }; return { n, read: async () => { n.reads++; return evidence; } }; };

  it("a second closeout while the first is reading refuses, reading and writing nothing; the first then copies and sweeps", async () => {
    const d = heldDir();
    const gate = deferred<AttemptEvidence>();
    let sweeps = 0;
    const first = closeOutDir(d, { tenantId: T, read: () => gate.p, sweep: () => ++sweeps });
    const late = counted({ traces: [], ingress: [] });
    const second = await closeOutDir(d, { tenantId: T, read: late.read, sweep: () => ++sweeps });
    expect(second).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/held-attempt\.lock/) });
    expect(late.n.reads).toBe(0);
    expect(existsSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE))).toBe(false);
    gate.resolve(complete);
    expect(await first).toMatchObject({ sweep: true, swept: 1 });
    expect(sweeps).toBe(1);
    expect(copyOf(d)).toMatchObject({ complete: true, traces: [started, closed], ingress: [arrived, responded] });
    expect(lockOf(d)).toBe(false);
  });

  it("a second closeout while the first is sweeping refuses: the lock is held through the sweep", async () => {
    const d = heldDir();
    const gate = deferred<string>();
    let sweeping = false;
    const first = closeOutDir(d, { tenantId: T, read: async () => complete, sweep: () => { sweeping = true; return gate.p; } });
    const until = Date.now() + 2_000;
    while (!sweeping && Date.now() < until) await new Promise((ok) => setTimeout(ok, 1));
    expect(sweeping).toBe(true);
    const late = counted({ traces: [], ingress: [] });
    expect(await closeOutDir(d, { tenantId: T, read: late.read, sweep: () => "second" })).toMatchObject({ sweep: false, swept: null });
    expect(late.n.reads).toBe(0);
    gate.resolve("swept");
    expect(await first).toMatchObject({ sweep: true, swept: "swept" });
    expect(copyOf(d)).toMatchObject({ traces: [started, closed], ingress: [arrived, responded] });
    expect(lockOf(d)).toBe(false);
  });

  it("after a copy and sweep, a later closeout reading an empty database leaves the complete copy byte for byte", async () => {
    const d = heldDir();
    expect(await closeOutDir(d, { tenantId: T, read: async () => complete, sweep: () => "swept" })).toMatchObject({ sweep: true });
    const bytes = readFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "utf8");
    const late = counted({ traces: [], ingress: [] });
    expect(await closeOutDir(d, { tenantId: T, read: late.read, sweep: () => "again" })).toMatchObject({ sweep: true, swept: "again" });
    expect(readFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "utf8")).toBe(bytes);
  });

  it("a lock left by a closeout killed mid-run refuses, even with the reconciled acknowledgement, and is left as it is", async () => {
    const d = heldDir();
    writeFileSync(path.join(d, HELD_ATTEMPT_LOCK_FILE), "{\"pid\":1}");
    const r = counted(complete);
    let sweeps = 0;
    const out = await closeOutDir(d, { tenantId: T, read: r.read, reconciledByHand: true, sweep: () => ++sweeps });
    expect(out).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/held-attempt\.lock.*remove/) });
    expect(r.n.reads).toBe(0);
    expect(sweeps).toBe(0);
    expect(readFileSync(path.join(d, HELD_ATTEMPT_LOCK_FILE), "utf8")).toBe("{\"pid\":1}");
  });

  it("control: an out dir with no held marker sweeps as before, beside a leftover lock, reading nothing", async () => {
    const d = mkdtempSync(path.join(tmpdir(), "held-lock-"));
    writeFileSync(path.join(d, HELD_ATTEMPT_LOCK_FILE), "x");
    const r = counted(complete);
    expect(await closeOutDir(d, { tenantId: T, read: r.read, sweep: () => "swept" })).toEqual({ sweep: true, note: null, swept: "swept" });
    expect(r.n.reads).toBe(0);
    expect(readFileSync(path.join(d, HELD_ATTEMPT_LOCK_FILE), "utf8")).toBe("x");
  });

  it("the lock is released after a refusal, after a sweep, and after a sweep that throws", async () => {
    const kept = heldDir();
    expect(await closeOutDir(kept, { tenantId: T, read: async () => ({ traces: [started], ingress }), sweep: () => "no" })).toMatchObject({ sweep: false, swept: null });
    expect(lockOf(kept)).toBe(false);
    const swept = heldDir();
    expect(await closeOutDir(swept, { tenantId: T, read: async () => complete, sweep: () => "yes" })).toMatchObject({ sweep: true, swept: "yes" });
    expect(lockOf(swept)).toBe(false);
    const threw = heldDir();
    await expect(closeOutDir(threw, { tenantId: T, read: async () => complete, sweep: () => { throw new Error("sweep broke"); } })).rejects.toThrow("sweep broke");
    expect(lockOf(threw)).toBe(false);
    expect(copyOf(threw)).toMatchObject({ complete: true });
  });

  it("a decision that does not finish within its bound keeps the tenant, never sweeps, and releases the lock", async () => {
    const d = heldDir();
    let sweeps = 0;
    const t0 = Date.now();
    const out = await closeOutDir(d, { tenantId: T, read: () => new Promise<AttemptEvidence>(() => {}), boundMs: 50, sweep: () => ++sweeps });
    expect(out).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/did not finish within 50 ms.*kept/) });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(sweeps).toBe(0);
    expect(lockOf(d)).toBe(false);
  });

  it("a copy that exists but cannot be parsed is left byte for byte and the tenant is kept, reading nothing", async () => {
    const d = heldDir();
    writeFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "{\"keys\":");
    const r = counted(complete);
    const out = await closeOutDir(d, { tenantId: T, read: r.read, sweep: () => "swept" });
    expect(out).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/cannot be read.*kept/) });
    expect(r.n.reads).toBe(0);
    expect(readFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "utf8")).toBe("{\"keys\":");
  });

  it("the copy is published whole: nothing but the marker and the copy is left in the out dir", async () => {
    const d = heldDir();
    await closeOutDir(d, { tenantId: T, read: async () => ({ traces: [started], ingress }), sweep: () => "no" });
    expect(readdirSync(d).sort()).toEqual([HELD_ATTEMPT_EVIDENCE_FILE, HELD_ATTEMPT_KEYS_FILE].sort());
  });
});

describe("#6239: teardown.ts itself, run with no database credentials it could reach", () => {
  // Pinned, never inherited (prove-the-test-fails rule 6): Bun loads a .env from its working
  // directory, so the child runs in a fresh directory holding a .env with an unroutable sentinel
  // URL, with dotenv loading off and a minimal environment. Reaching the sweep then reports
  // "NEON_DATABASE_URL unset" and touches nothing; a child that loaded the sentinel would say so.
  const SCRIPT = path.join(__dirname, "teardown.ts");
  const SENTINEL = "postgres://sentinel:sentinel@127.0.0.1:1/sentinel";
  const BUN = ["--no-env-file", "run"];
  const childEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), ...extra });
  const cwdWithSentinel = () => {
    const d = mkdtempSync(path.join(tmpdir(), "held-cwd-"));
    writeFileSync(path.join(d, ".env"), `NEON_DATABASE_URL=${SENTINEL}\nDATABASE_URL=${SENTINEL}\n`);
    return d;
  };
  const run = (script: string, args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync("bun", [...BUN, script, ...args], { cwd: cwdWithSentinel(), env: childEnv(extra), encoding: "utf8", timeout: 60_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const outDir = (files: Record<string, unknown>) => {
    const d = mkdtempSync(path.join(tmpdir(), "held-teardown-"));
    writeFileSync(path.join(d, "tenant.txt"), T);
    for (const [f, body] of Object.entries(files)) writeFileSync(path.join(d, f), JSON.stringify(body));
    return d;
  };
  const SWEPT = /NEON_DATABASE_URL unset — tenant NOT swept/;
  // The same child, spawned without blocking, so a listener in this process can accept its socket.
  const runAsync = (script: string, args: string[], extra: Record<string, string>, killMs: number) =>
    new Promise<{ status: number | null; out: string }>((done) => {
      const child = spawn("bun", [...BUN, script, ...args], { cwd: cwdWithSentinel(), env: childEnv(extra) });
      let out = "";
      child.stdout.on("data", (b) => { out += String(b); });
      child.stderr.on("data", (b) => { out += String(b); });
      const kill = setTimeout(() => child.kill("SIGKILL"), killMs);
      child.on("close", (status) => { clearTimeout(kill); done({ status, out }); });
    });

  it("precondition: the child's own environment has no database URL, with a sentinel .env in its working directory", () => {
    const probe = path.join(mkdtempSync(path.join(tmpdir(), "held-probe-")), "probe.ts");
    writeFileSync(probe, "console.log(JSON.stringify({ neon: process.env.NEON_DATABASE_URL ?? null, db: process.env.DATABASE_URL ?? null }));\n");
    const r = run(probe, []);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.out.trim().split("\n").pop() ?? "null")).toEqual({ neon: null, db: null });
  }, 60_000);

  it("control: an out dir with no held marker reaches the sweep as before", () => {
    expect(run(SCRIPT, [outDir({})]).out).toMatch(SWEPT);
  }, 60_000);

  it("a held marker that cannot be read is refused before the sweep", () => {
    const r = run(SCRIPT, [outDir({ [HELD_ATTEMPT_KEYS_FILE]: keys })]);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/teardown REFUSED — held paid turn S17-cancel-answer/);
    expect(r.out).not.toMatch(SWEPT);
  }, 60_000);

  it("a held marker beside its complete copy reaches the sweep", () => {
    expect(run(SCRIPT, [outDir({ [HELD_ATTEMPT_KEYS_FILE]: keys, [HELD_ATTEMPT_EVIDENCE_FILE]: archiveOf() })]).out).toMatch(SWEPT);
  }, 60_000);

  it("a held marker beside a closed copy for another attempt is refused, and the copy is left as it was", () => {
    const stale = archiveOf({ closed: true });
    const d = outDir({ [HELD_ATTEMPT_KEYS_FILE]: { ...keys, clientRequestId: "req-B", attemptId: OTHER }, [HELD_ATTEMPT_EVIDENCE_FILE]: stale });
    const r = run(SCRIPT, [d]);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/teardown REFUSED/);
    expect(r.out).not.toMatch(SWEPT);
    expect(JSON.parse(readFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "utf8"))).toEqual(stale);
  }, 60_000);

  it("the reconciled acknowledgement reaches the sweep", () => {
    expect(run(SCRIPT, [outDir({ [HELD_ATTEMPT_KEYS_FILE]: keys })], { CV_HELD_RECONCILED: "1" }).out).toMatch(SWEPT);
  }, 60_000);

  it("a held marker beside a lock another closeout holds is refused, naming the lock, even when reconciled", () => {
    const d = outDir({ [HELD_ATTEMPT_KEYS_FILE]: keys, [HELD_ATTEMPT_LOCK_FILE]: { pid: 1 } });
    const r = run(SCRIPT, [d], { CV_HELD_RECONCILED: "1" });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/teardown REFUSED — .*held-attempt\.lock/);
    expect(r.out).not.toMatch(SWEPT);
    expect(existsSync(path.join(d, HELD_ATTEMPT_LOCK_FILE))).toBe(true);
  }, 60_000);

  it("control: an out dir with no marker beside a leftover lock reaches the sweep as before", () => {
    expect(run(SCRIPT, [outDir({ [HELD_ATTEMPT_LOCK_FILE]: { pid: 1 } })]).out).toMatch(SWEPT);
  }, 60_000);

  it("a database that accepts and never answers: teardown refuses within the read deadline, never reaching the sweep", async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((s) => { sockets.push(s); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const port = (server.address() as net.AddressInfo).port;
      const d = outDir({ [HELD_ATTEMPT_KEYS_FILE]: keys });
      const t0 = Date.now();
      const r = await runAsync(SCRIPT, [d], { NEON_DATABASE_URL: `postgres://walk:walk@127.0.0.1:${port}/walk`, CV_HELD_READ_WAIT_MS: "300" }, 20_000);
      const ms = Date.now() - t0;
      expect(sockets.length).toBeGreaterThan(0);
      expect(r.status).toBe(1);
      expect(r.out).toMatch(/teardown REFUSED — .*unreadable .*did not finish within 600 ms/);
      expect(r.out).not.toMatch(/teardown (OK|FAILED)/);
      expect(ms).toBeLessThan(15_000);
      expect(existsSync(path.join(d, HELD_ATTEMPT_LOCK_FILE))).toBe(false);
    } finally {
      server.close();
      for (const s of sockets) s.destroy();
    }
  }, 30_000);
});

describe("#6239: the journey and the teardown script sweep only after the held-attempt closeout", () => {
  const strip = (file: string) => readFileSync(path.join(__dirname, file), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
  const after = (code: string, needle: string | RegExp, from = 0) => {
    const i = typeof needle === "string" ? code.indexOf(needle, from) : code.slice(from).search(needle);
    return typeof needle === "string" ? i : i < 0 ? -1 : i + from;
  };

  it("every paid admission leaves the marker before its dispatch is armed", () => {
    const code = strip("cv101-journey.spec.ts");
    const fn = after(code, "async function admitPaid(");
    const admit = after(code, "admitPaidTurn(meter, rt.start", fn);
    const marker = after(code, "writeHeldMarker(OUT, { stepId: id, clientRequestId: null, attemptId: null, traceId: null });", fn);
    const arm = after(code, "rt.chat.arm(id, page, question);", fn);
    expect(fn).toBeGreaterThan(-1);
    expect(marker).toBeGreaterThan(admit);
    expect(arm).toBeGreaterThan(marker);
  });

  it("an ordinary paid ask records its keys on the response and retires the marker only after verified reconciling and keeping its ledger row", () => {
    const code = strip("cv101-journey.spec.ts");
    const fn = after(code, "async function ask(");
    const admit = after(code, "await admitPaid(meter, stepId, page, q);", fn);
    const send = after(code, 'await press(page, page.getByRole("button", { name: "Send" }));', fn);
    const keysWrite = after(code, "writeHeldMarker(OUT, await responseKeys(stepId, res));", fn);
    const reconcile = after(code, "reconcilePaidTurn(meter, stepId, sse, lv ?? undefined);", fn);
    const ledger = after(code, "if (lv) writeFileSync(path.join(OUT, `ledger-", fn);
    const retire = after(code, "if (lv && reconciledVerified(meter, stepId)) retireHeldMarker(OUT, stepId);", fn);
    const noResponse = after(code, "if (!res) {", fn);
    expect(admit).toBeGreaterThan(fn);
    expect(send).toBeGreaterThan(admit);
    expect(keysWrite).toBeGreaterThan(send);
    expect(reconcile).toBeGreaterThan(keysWrite);
    expect(ledger).toBeGreaterThan(reconcile);
    expect(retire).toBeGreaterThan(ledger);
    expect(noResponse).toBeGreaterThan(retire);
    expect([...code.matchAll(/retireHeldMarker\(/g)]).toHaveLength(1);
  });

  it("S17 records its keys before it can throw on the response, and is never retired", () => {
    const code = strip("cv101-journey.spec.ts");
    const admit = after(code, 'await admitPaid(meter, "S17-cancel-answer"');
    const send = after(code, 'await press(page, page.getByRole("button", { name: "Send" }));', admit);
    const keysWrite = after(code, 'writeHeldMarker(OUT, await responseKeys("S17-cancel-answer", response));', admit);
    const identifyThrow = after(code, "The server did not identify the exact streaming attempt to stop");
    expect(admit).toBeGreaterThan(-1);
    expect(send).toBeGreaterThan(admit);
    expect(keysWrite).toBeGreaterThan(send);
    expect(keysWrite).toBeLessThan(identifyThrow);
    expect(code).not.toMatch(/retireHeldMarker\(OUT, "S17/);
  });

  it("a run refuses an out dir that already holds held-attempt files, before any tenant exists", () => {
    const code = strip("cv101-journey.spec.ts");
    const guard = after(code, "const stale = staleHeldFiles(OUT);");
    const thrown = after(code, /if \(stale\.length\) throw new Error\(/);
    const tenant = after(code, 'writeFileSync(path.join(OUT, "tenant.txt")');
    expect(guard).toBeGreaterThan(-1);
    expect(thrown).toBeGreaterThan(guard);
    expect(tenant).toBeGreaterThan(thrown);
  });

  it("closeout runs the shared out-dir closeout, unraced, and sweeps only from inside it", () => {
    const code = strip("cv101-journey.spec.ts");
    const sweeps = [...code.matchAll(/teardownTenant\(tenantId\)/g)];
    expect(sweeps).toHaveLength(1);
    const heldRead = after(code, "const held = heldTurnOf(meter);");
    const otherHeld = after(code, "if (held && parseHeldKeys(readOutDirJson(OUT, HELD_ATTEMPT_KEYS_FILE))?.stepId !== held.id) writeHeldMarker(OUT, { stepId: held.id, clientRequestId: null, attemptId: null, traceId: null });");
    const closeout = after(code, "heldCloseout = await closeOutDir(OUT, {");
    const receiptHeld = after(code, "if (tenantId && heldCloseout?.sweep !== true)");
    expect(heldRead).toBeGreaterThan(after(code, "The server did not identify the exact streaming attempt to stop"));
    expect(otherHeld).toBeGreaterThan(heldRead);
    expect(closeout).toBeGreaterThan(otherHeld);
    expect(receiptHeld).toBeGreaterThan(closeout);
    const call = code.slice(closeout, code.indexOf("});", closeout));
    expect(call).toMatch(/read: \(k\) => attemptEvidenceFor\(tenantId, k\)/);
    expect(call).toMatch(/sweep: \(\) => \(process\.env\.CV_KEEP === "1" \? null : teardownTenant\(tenantId\)\)/);
    expect(sweeps[0].index!).toBeGreaterThan(closeout);
    expect(sweeps[0].index!).toBeLessThan(closeout + call.length);
    expect(code).not.toMatch(/bounded\("held-attempt"/);
    expect(code).not.toMatch(/outDirHeldCloseout/);
  });

  it("teardown.ts runs the shared out-dir closeout for its tenant, sweeps only from inside it, and exits on a no", () => {
    const code = strip("teardown.ts");
    const closeout = after(code, /= await closeOutDir\(out, \{\s*tenantId: tenant,/);
    const sweep = after(code, "sweep: () => teardownTenant(tenant)");
    const refuse = after(code, /if \(!held\.sweep[^\n]*\n?[^\n]*process\.exit\(1\)/);
    expect([...code.matchAll(/teardownTenant\(/g)]).toHaveLength(1);
    expect(closeout).toBeGreaterThan(-1);
    expect(sweep).toBeGreaterThan(closeout);
    expect(refuse).toBeGreaterThan(sweep);
    expect(code).not.toMatch(/HELD_ATTEMPT_EVIDENCE_FILE/);
    expect(code).not.toMatch(/outDirHeldCloseout/);
  });

  it("the copy is written only through a temporary file renamed into place, under the lock", () => {
    const code = strip("held-attempt.ts");
    expect(code).not.toMatch(/writeFileSync\(path\.join\(dir, HELD_ATTEMPT_EVIDENCE_FILE\)/);
    expect([...code.matchAll(/renameSync\(/g)]).toHaveLength(1);
    const lock = after(code, 'openSync(lock, "wx")');
    const publish = after(code, "publishCopy(dir, decision.archive)");
    const unlock = after(code, "unlinkSync(lock)");
    expect(lock).toBeGreaterThan(-1);
    expect(publish).toBeGreaterThan(lock);
    expect(unlock).toBeGreaterThan(publish);
  });
});

describe("#6239 r3 F9: a sweep needs the held turn's own attempt, and S17 names it from its saved stop", () => {
  // The progress response S17 reads carries no attempt header, so its first marker holds only the
  // request id. Attempt A (earlier, complete) and attempt B (the saved stop) share that request id.
  const headerless = { request: () => ({ postDataJSON: () => ({ message: "stop me", clientRequestId: "req-17" }) }), headerValue: async () => null };
  const savedB = { attemptId: OTHER };
  const aRows = [started, closed];
  const requestOnly: HeldAttemptKeys = { ...keys, attemptId: null };
  const copyOf = (d: string) => JSON.parse(readFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "utf8"));
  /** The marker as S17 leaves it on disk: its response keys, then renamed from the readback. */
  const s17Dir = async (saved: { attemptId: string } | null) => {
    const d = mkdtempSync(path.join(tmpdir(), "held-named-"));
    writeHeldMarker(d, await responseKeys("S17-cancel-answer", headerless));
    const first = parseHeldKeys(readOutDirJson(d, HELD_ATTEMPT_KEYS_FILE));
    expect(first).toEqual({ stepId: "S17-cancel-answer", clientRequestId: "req-17", attemptId: null, traceId: null });
    writeHeldMarker(d, keysForSavedStop(first!, saved));
    return d;
  };
  /** The shared out-dir closeout over a staging double; the sweep records the copy it found on disk. */
  const closeout = (d: string, traces: Rows, ingressRows: Rows, reconciledByHand = false) => {
    const { db, seen } = stagingDb([traces], [ingressRows]);
    const swept: unknown[] = [];
    const run = closeOutDir(d, {
      tenantId: T,
      reconciledByHand,
      read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 20, pollMs: 5 }),
      sweep: () => { swept.push(copyOf(d)); return "swept"; },
    });
    return { run, seen, swept };
  };

  it("the readback's attempt fills a headerless marker and keeps its request id", () => {
    expect(keysForSavedStop(requestOnly, savedB)).toEqual({ ...requestOnly, attemptId: OTHER });
  });

  it("keys that already name an attempt, and a readback that found no saved stop, are left as they are", () => {
    expect(keysForSavedStop(keys, savedB)).toEqual(keys);
    expect(keysForSavedStop(requestOnly, null)).toEqual(requestOnly);
  });

  it("saved stop B, complete rows for A alone under the same request: the marker names B, A's rows are copied, the tenant is kept", async () => {
    const d = await s17Dir(savedB);
    expect(parseHeldKeys(readOutDirJson(d, HELD_ATTEMPT_KEYS_FILE))).toMatchObject({ clientRequestId: "req-17", attemptId: OTHER });
    const c = closeout(d, aRows, ingress);
    expect(await c.run).toMatchObject({ sweep: false, swept: null });
    expect(c.swept).toEqual([]);
    expect(copyOf(d)).toMatchObject({ complete: false, keys: { clientRequestId: "req-17", attemptId: OTHER }, traces: aRows, ingress });
  });

  it("control: with B's own complete rows added, closeout copies both attempts and then sweeps", async () => {
    const d = await s17Dir(savedB);
    const c = closeout(d, [...aRows, ...otherPair], [...ingress, ...otherIngress]);
    expect(await c.run).toMatchObject({ sweep: true, swept: "swept" });
    expect(c.swept).toHaveLength(1);
    const copy = c.swept[0] as { complete: boolean; traces: Rows; ingress: Rows };
    expect(copy.complete).toBe(true);
    expect(copy.traces).toHaveLength(4);
    expect(copy.traces).toEqual(expect.arrayContaining([...aRows, ...otherPair]));
    expect(copy.ingress).toEqual(expect.arrayContaining([...ingress, ...otherIngress]));
  });

  it("no readback named the stop: what the request id finds is copied, complete or not, and the tenant is kept", async () => {
    const d = await s17Dir(null);
    const c = closeout(d, aRows, ingress);
    expect(await c.run).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/no attempt id names the held turn/) });
    expect(copyOf(d)).toMatchObject({ complete: true, traces: aRows, ingress });
  });

  it("a complete copy already on disk for a request-only marker does not sweep either", async () => {
    const d = await s17Dir(null);
    writeFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), JSON.stringify(archiveOf({ keys: parseHeldKeys(readOutDirJson(d, HELD_ATTEMPT_KEYS_FILE)) })));
    expect(await closeout(d, aRows, ingress).run).toMatchObject({ sweep: false, swept: null });
  });

  it("control: the reconciled acknowledgement sweeps a request-only marker, after copying what the request id finds", async () => {
    const d = await s17Dir(null);
    const c = closeout(d, aRows, ingress, true);
    expect(await c.run).toMatchObject({ sweep: true, swept: "swept" });
    expect(c.swept[0]).toMatchObject({ traces: aRows, ingress });
  });

  it("S17 renames its marker from the readback, after the poll and before the verdict", () => {
    const code = readFileSync(path.join(__dirname, "cv101-journey.spec.ts"), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
    const keysWrite = code.indexOf('const heldKeys = writeHeldMarker(OUT, await responseKeys("S17-cancel-answer", response));');
    const poll = code.indexOf("observation.saved = record?.notebook?.id === notebookId ? savedStoppedTurn(record.turns ?? [], request) : null;", keysWrite);
    const saved = code.indexOf("const saved = observation.saved;", poll);
    const named = code.indexOf("if (saved) writeHeldMarker(OUT, keysForSavedStop(heldKeys, saved));", saved);
    const verdict = code.indexOf("s.verdict = judgeStoppedAnswer(", named);
    expect(keysWrite).toBeGreaterThan(-1);
    expect(poll).toBeGreaterThan(keysWrite);
    expect(saved).toBeGreaterThan(poll);
    expect(named).toBeGreaterThan(saved);
    expect(verdict).toBeGreaterThan(named);
  });
});

describe("#6239 r3 F10: rows read before a later query fails are kept, published, and decided on", () => {
  const never = <V>() => new Promise<V>(() => {});
  const quick = { waitMs: 30, graceMs: 30, closeMs: 30, pollMs: 5 };
  const client = (query: (sql: string) => Promise<unknown>, connect = async () => undefined) =>
    async () => ({ connect, query, end: async () => undefined });
  const heldDir = () => { const d = mkdtempSync(path.join(tmpdir(), "held-partial-")); writeHeldMarker(d, keys); return d; };
  const copyOf = (d: string) => JSON.parse(readFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "utf8"));
  // The ledger answers with the held attempt's closed row; the ingress query then never returns.
  const ledgerThenStall = client(async (sql) => (/FROM turn_ingress/.test(sql) ? never() : { rows: [started, closed] }));

  it("the read rejects with the ledger rows it already has when the ingress query stalls", async () => {
    const err = await attemptEvidenceFor(T, keys, { ...quick, client: ledgerThenStall }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(HeldReadError);
    expect((err as HeldReadError).message).toMatch(/did not finish within 60 ms/);
    expect((err as HeldReadError).partial).toEqual({ traces: [started, closed], ingress: [] });
  });

  it("ingress rows read on an earlier poll are kept when a later ledger query stalls", async () => {
    let ledgerReads = 0;
    const c = client(async (sql) => {
      if (/FROM turn_ingress/.test(sql)) return { rows: [arrived] };
      return ledgerReads++ === 0 ? { rows: [started, closed] } : never();
    });
    const err = await attemptEvidenceFor(T, keys, { waitMs: 200, graceMs: 30, closeMs: 30, pollMs: 5, client: c }).then(() => null, (e: unknown) => e);
    expect(ledgerReads).toBe(2);
    expect((err as HeldReadError).partial).toEqual({ traces: [started, closed], ingress: [arrived] });
  });

  it("with the reconciled acknowledgement, the sweep runs after the partial copy is published: it holds the ledger rows, marked incomplete", async () => {
    const d = heldDir();
    let seenBySweep: unknown = null;
    const out = await closeOutDir(d, {
      tenantId: T,
      reconciledByHand: true,
      read: (k) => attemptEvidenceFor(T, k, { ...quick, client: ledgerThenStall }),
      sweep: () => { seenBySweep = copyOf(d); return "swept"; },
    });
    expect(out).toMatchObject({ sweep: true, swept: "swept", note: expect.stringMatching(/unreadable.*swept on the reconciled acknowledgement/) });
    expect(seenBySweep).toMatchObject({ complete: false, keys, tenantId: T, traces: [started, closed], ingress: [] });
  });

  it("without it, the same partial copy is written and the tenant is kept", async () => {
    const d = heldDir();
    let sweeps = 0;
    const out = await closeOutDir(d, { tenantId: T, read: (k) => attemptEvidenceFor(T, k, { ...quick, client: ledgerThenStall }), sweep: () => ++sweeps });
    expect(out).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/unreadable.*tenant kept/) });
    expect(sweeps).toBe(0);
    expect(copyOf(d)).toMatchObject({ complete: false, keys, tenantId: T, traces: [started, closed], ingress: [] });
  });

  it("the partial rows merge into the copy already on disk, which never shrinks, and the merged rows decide as on any read", async () => {
    const d = heldDir();
    writeFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), JSON.stringify(archiveOf({ complete: false, traces: [started] })));
    let sweeps = 0;
    const out = await closeOutDir(d, { tenantId: T, read: (k) => attemptEvidenceFor(T, k, { ...quick, client: ledgerThenStall }), sweep: () => ++sweeps });
    expect(copyOf(d)).toMatchObject({ complete: true, traces: [started, closed], ingress });
    expect(out).toMatchObject({ sweep: true, note: null });
    expect(sweeps).toBe(1);
  });

  it("control: a read that fails before any query returns rows copies nothing and keeps the tenant", async () => {
    const d = heldDir();
    const refused = client(async () => ({ rows: [] }), async () => { throw new Error("connection refused"); });
    const out = await closeOutDir(d, { tenantId: T, read: (k) => attemptEvidenceFor(T, k, { ...quick, client: refused }), sweep: () => "swept" });
    expect(out).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/unreadable \(connection refused\)/) });
    expect(existsSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE))).toBe(false);
  });
});

describe("#6239 r3 F8: teardown's read wait always ends, with its client closed, inside the closeout bound", () => {
  const never = <V>() => new Promise<V>(() => {});
  const heldDir = () => { const d = mkdtempSync(path.join(tmpdir(), "held-wait-")); writeHeldMarker(d, keys); return d; };
  const lockOf = (d: string) => existsSync(path.join(d, HELD_ATTEMPT_LOCK_FILE));
  // Scaled: a 400 ms closeout bound, with the read's grace, close and margin at 50 ms each.
  const t = { boundMs: 400, graceMs: 50, closeMs: 50, marginMs: 50 };
  /** The shared out-dir closeout over a database that connects and never answers, logging the order of events. */
  const stalled = async (d: string, raw: string, reconciledByHand = false) => {
    const events: string[] = [];
    const client = async () => ({ connect: async () => undefined, query: () => never(), end: async () => { events.push(`client closed, lock held=${lockOf(d)}`); } });
    const out = await closeOutDir(d, {
      tenantId: T,
      reconciledByHand,
      boundMs: t.boundMs,
      read: (k) => attemptEvidenceFor(T, k, { client, waitMs: heldReadWaitMs(raw, t), graceMs: t.graceMs, closeMs: t.closeMs, pollMs: 5 }),
      sweep: () => { events.push(`swept, lock held=${lockOf(d)}`); return "swept"; },
    });
    events.push(`returned, lock held=${lockOf(d)}`);
    return { out, events };
  };

  it("unset, empty, zero, negative or fractional falls back to the default wait, which fits as it is", () => {
    for (const raw of [undefined, "", "0", "-5", "1.5", "soon"]) expect(heldReadWaitMs(raw)).toBe(HELD_READ_WAIT_MS);
  });

  it("an override longer than the bound is cut so the wait, its grace, the client close and the margin end inside it", () => {
    const w = heldReadWaitMs("120000");
    expect(w).toBe(45_000);
    expect(w + Math.min(HELD_READ_GRACE_MS, w) + HELD_READ_CLOSE_MS + HELD_READ_MARGIN_MS).toBeLessThanOrEqual(HELD_CLOSEOUT_BOUND_MS);
    expect(heldReadWaitMs("10000", t)).toBe(250);
  });

  it("a room shorter than two graces gives the wait half of it, since the grace then equals the wait; never below zero", () => {
    const short = { boundMs: 100, graceMs: 50, closeMs: 10, marginMs: 10 };
    expect(heldReadWaitMs("1000", short)).toBe(40);
    expect(40 + Math.min(50, 40) + 10 + 10).toBeLessThanOrEqual(100);
    expect(heldReadWaitMs("1000", { ...short, boundMs: 10 })).toBe(0);
  });

  it("control: an override that already fits is kept", () => {
    expect(heldReadWaitMs("300")).toBe(300);
    expect(heldReadWaitMs("45000")).toBe(45_000);
  });

  it("a stalled database and an over-budget override: the read's own deadline fires, its client closes under the lock, the tenant is kept", async () => {
    const r = await stalled(heldDir(), "10000");
    expect(r.out).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/attempt records unreadable \(the held-attempt read did not finish within 300 ms\).*tenant kept/) });
    expect(r.events).toEqual(["client closed, lock held=true", "returned, lock held=false"]);
  });

  it("with the reconciled acknowledgement, the same read goes through the acknowledgement: client closed, then swept, both under the lock", async () => {
    const r = await stalled(heldDir(), "10000", true);
    expect(r.out).toMatchObject({ sweep: true, swept: "swept", note: expect.stringMatching(/unreadable.*swept on the reconciled acknowledgement/) });
    expect(r.events).toEqual(["client closed, lock held=true", "swept, lock held=true", "returned, lock held=false"]);
  });

  it("control: the bound stays a backstop for a read that ignores its own deadline, and refuses even with the acknowledgement", async () => {
    const d = heldDir();
    let sweeps = 0;
    const out = await closeOutDir(d, { tenantId: T, reconciledByHand: true, read: () => never(), boundMs: 50, sweep: () => ++sweeps });
    expect(out).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/did not finish within 50 ms.*kept/) });
    expect(sweeps).toBe(0);
    expect(lockOf(d)).toBe(false);
  });

  it("teardown.ts takes its wait only through heldReadWaitMs", () => {
    const code = readFileSync(path.join(__dirname, "teardown.ts"), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
    expect(code).toMatch(/read: \(k\) => attemptEvidenceFor\(tenant, k, \{ waitMs: heldReadWaitMs\(process\.env\.CV_HELD_READ_WAIT_MS\) \}\)/);
    expect([...code.matchAll(/CV_HELD_READ_WAIT_MS/g)]).toHaveLength(1);
  });
});

describe("#6271: a request-only copy left by an overlapping teardown is upgraded once S17 names its attempt", () => {
  // S17's first marker holds only the request id. A standalone teardown that reads it publishes its
  // copy under those keys; S17 then names the saved stop's attempt. That copy must not strand the
  // marker, and it must never decide a sweep on its own: the named attempt is always read again, and
  // the copy keeps the request-only keys even after a read confirms it, so the no-read shortcut for
  // an exact copy never applies to it (#6273 r1 F1, r2 F3: a confirmed sweep may still keep the tenant).
  const requestOnly: HeldAttemptKeys = { ...keys, attemptId: null };
  const complete: AttemptEvidence = { traces: [started, closed], ingress };
  const copyOf = (d: string) => JSON.parse(readFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "utf8"));
  const rawCopy = (d: string) => readFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), "utf8");
  const dirWith = (marker: HeldAttemptKeys, copy?: unknown) => {
    const d = mkdtempSync(path.join(tmpdir(), "held-upgrade-"));
    writeHeldMarker(d, marker);
    if (copy !== undefined) writeFileSync(path.join(d, HELD_ATTEMPT_EVIDENCE_FILE), JSON.stringify(copy, null, 1));
    return d;
  };
  const requestOnlyCopy = (over: Record<string, unknown> = {}) => archiveOf({ keys: requestOnly, complete: false, ...over });
  const closeout = (d: string, read: (k: HeldAttemptKeys) => Promise<AttemptEvidence>, reconciledByHand = false) =>
    closeOutDir(d, { tenantId: T, reconciledByHand, read, sweep: () => "swept" });
  const counted = (evidence: AttemptEvidence) => {
    const calls: HeldAttemptKeys[] = [];
    return { calls, read: async (k: HeldAttemptKeys) => { calls.push(k); return evidence; } };
  };

  it("the overlap: S17 names its attempt during a teardown's read; the retry archives that attempt and sweeps without the acknowledgement", async () => {
    const d = dirWith(requestOnly);
    const first = await closeout(d, async (k) => {
      expect(k).toEqual(requestOnly);
      writeHeldMarker(d, keysForSavedStop(requestOnly, { attemptId: ATTEMPT }));
      return complete;
    });
    expect(first).toMatchObject({ sweep: false, swept: null });
    expect(parseHeldKeys(readOutDirJson(d, HELD_ATTEMPT_KEYS_FILE))).toEqual(keys);
    expect(copyOf(d).keys).toEqual(requestOnly);
    const retry = counted(complete);
    expect(await closeout(d, retry.read)).toMatchObject({ sweep: true, swept: "swept" });
    expect(retry.calls).toEqual([keys]);
    expect(copyOf(d)).toMatchObject({ keys: requestOnly, tenantId: T, complete: true, traces: [started, closed], ingress });
  });

  it("an upgraded copy never decides alone: the named attempt is read again, and a newer attempt under the request keeps the tenant", async () => {
    const d = dirWith(keys, requestOnlyCopy({ complete: true }));
    const newer = { ...started, attempt_id: OTHER };
    const r = counted({ traces: [started, closed, newer], ingress });
    expect(await closeout(d, r.read)).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/not complete/) });
    expect(r.calls).toEqual([keys]);
    expect(copyOf(d)).toMatchObject({ keys: requestOnly, complete: false });
    expect(copyOf(d).traces).toEqual(expect.arrayContaining([started, closed, newer]));
  });

  it("a row only the request-only copy holds is kept in the upgraded copy and still decides", async () => {
    const earlier = { ...started, attempt_id: OTHER };
    const d = dirWith(keys, requestOnlyCopy({ traces: [started, closed, earlier] }));
    const r = counted(complete);
    expect(await closeout(d, r.read)).toMatchObject({ sweep: false, swept: null });
    expect(r.calls).toEqual([keys]);
    expect(copyOf(d)).toMatchObject({ keys: requestOnly, complete: false });
    expect(copyOf(d).traces).toEqual(expect.arrayContaining([started, closed, earlier]));
  });

  it("an unreadable retry keeps the tenant and leaves the request-only copy as it is; the next retry still sweeps", async () => {
    const d = dirWith(keys, requestOnlyCopy());
    const before = rawCopy(d);
    const down = await closeout(d, async () => { throw new Error("staging unreachable"); });
    expect(down).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/unreadable \(staging unreachable\)/) });
    expect(rawCopy(d)).toBe(before);
    expect(await closeout(d, counted(complete).read)).toMatchObject({ sweep: true, swept: "swept" });
    expect(copyOf(d).keys).toEqual(requestOnly);
  });

  it("with the acknowledgement, an upgraded copy is still read and published before the sweep, keeping the request-only keys the read did not confirm", async () => {
    const d = dirWith(keys, requestOnlyCopy({ traces: [started], ingress: [arrived] }));
    const r = counted({ traces: [started], ingress: [] });
    expect(await closeout(d, r.read, true)).toMatchObject({ sweep: true, swept: "swept" });
    expect(r.calls).toEqual([keys]);
    expect(copyOf(d)).toMatchObject({ keys: requestOnly, complete: false, traces: [started], ingress: [arrived] });
  });

  it.each([
    ["a read that finds nothing", async () => ({ traces: [], ingress: [] }) as AttemptEvidence],
    ["a read that finds only another attempt's complete rows", async () => ({ traces: otherPair, ingress: otherIngress }) as AttemptEvidence],
    ["a read that fails after its ledger query", async (): Promise<AttemptEvidence> => { throw new HeldReadError("ingress query stalled", { traces: [started, closed], ingress: [] }); }],
  ])("a complete request-only copy never sweeps on its own rows: %s keeps the tenant, and the merged copy is published under the request-only keys", async (_label, read) => {
    const d = dirWith(keys, requestOnlyCopy({ complete: true }));
    expect(evidenceComplete(copyOf(d), ATTEMPT)).toBe(true);
    expect(await closeout(d, read)).toMatchObject({ sweep: false, swept: null });
    expect(copyOf(d)).toMatchObject({ keys: requestOnly });
    expect(copyOf(d).traces).toEqual(expect.arrayContaining([started, closed]));
  });

  it.each([
    ["a read that finds nothing", async () => ({ traces: [], ingress: [] }) as AttemptEvidence],
    ["a read that finds only another attempt's complete rows", async () => ({ traces: otherPair, ingress: otherIngress }) as AttemptEvidence],
    ["a read that fails after its ledger query", async (): Promise<AttemptEvidence> => { throw new HeldReadError("ingress query stalled", { traces: [started, closed], ingress: [] }); }],
  ])("#6273 r1 F1: after %s, the next closeout reads again, keeps the earlier rows, and refuses on a newer open attempt", async (_label, firstRead) => {
    const d = dirWith(keys, requestOnlyCopy({ complete: true }));
    expect(await closeout(d, firstRead)).toMatchObject({ sweep: false, swept: null });
    const newer = { ...started, attempt_id: OTHER };
    const retry = counted({ traces: [newer], ingress: [] });
    expect(await closeout(d, retry.read)).toMatchObject({ sweep: false, swept: null });
    expect(retry.calls).toEqual([keys]);
    expect(copyOf(d).traces).toEqual(expect.arrayContaining([started, closed, newer]));
  });

  it("#6273 r1 F1 control: once a fresh read confirms the named attempt, the copy is published, still under the request-only keys, and then swept", async () => {
    const d = dirWith(keys, requestOnlyCopy({ complete: true }));
    await closeout(d, async (): Promise<AttemptEvidence> => { throw new HeldReadError("ingress query stalled", { traces: [started, closed], ingress: [] }); });
    const retry = counted(complete);
    const onSweep: unknown[] = [];
    const done = await closeOutDir(d, { tenantId: T, read: retry.read, sweep: () => { onSweep.push(copyOf(d)); return "swept"; } });
    expect(done).toMatchObject({ sweep: true, swept: "swept" });
    expect(retry.calls).toEqual([keys]);
    expect(onSweep).toHaveLength(1);
    expect(onSweep[0]).toMatchObject({ keys: requestOnly, complete: true, traces: [started, closed], ingress });
  });

  it.each([
    ["keeps the tenant, as CV_KEEP=1 does", () => null],
    ["reports a failed teardown", () => ({ ok: false, detail: "cleanup failed" })],
  ])("#6273 r2 F3: after a confirmed upgrade whose sweep %s, the next closeout reads again, copies a newer open attempt and keeps the tenant", async (_label, firstSweep) => {
    const d = dirWith(keys, requestOnlyCopy());
    const first = await closeOutDir(d, { tenantId: T, read: counted(complete).read, sweep: firstSweep });
    expect(first).toMatchObject({ sweep: true, swept: firstSweep() });
    const firstCopy = copyOf(d);
    const newer = { ...started, attempt_id: OTHER };
    const retry = counted({ traces: [started, closed, newer], ingress });
    const sweeps: unknown[] = [];
    const second = await closeOutDir(d, { tenantId: T, read: retry.read, sweep: () => { sweeps.push(copyOf(d)); return "swept"; } });
    expect(retry.calls).toEqual([keys]);
    expect(sweeps).toHaveLength(0);
    expect(second).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/not complete/) });
    expect(copyOf(d)).toMatchObject({ keys: requestOnly, complete: false });
    expect(copyOf(d).traces).toEqual(expect.arrayContaining([started, closed, newer]));
    expect(firstCopy).toMatchObject({ keys: requestOnly, complete: true });
  });

  it("#6273 r2 F3 control: after a confirmed upgrade kept the tenant, a later closeout whose read is still complete reads, then sweeps", async () => {
    const d = dirWith(keys, requestOnlyCopy());
    expect(await closeOutDir(d, { tenantId: T, read: counted(complete).read, sweep: () => null })).toMatchObject({ sweep: true, swept: null });
    const retry = counted(complete);
    expect(await closeout(d, retry.read)).toMatchObject({ sweep: true, swept: "swept" });
    expect(retry.calls).toEqual([keys]);
  });

  it("control: the same complete copy with a fresh read that shows the named attempt complete sweeps", async () => {
    const d = dirWith(keys, requestOnlyCopy({ complete: true }));
    expect(await closeout(d, counted(complete).read)).toMatchObject({ sweep: true, swept: "swept" });
  });

  it("only a request-only copy for this tenant, step and request id upgrades, and only to a marker that names an attempt", () => {
    expect(upgradableArchive(requestOnlyCopy(), T, keys)).toEqual({ traces: [started, closed], ingress });
    expect(upgradableArchive(requestOnlyCopy(), T, requestOnly)).toBeNull();
    expect(upgradableArchive(archiveOf(), T, keys)).toBeNull();
    expect(upgradableArchive(requestOnlyCopy({ traces: "rows" }), T, keys)).toBeNull();
  });

  it.each([
    ["a request-only copy for another request id", keys, () => requestOnlyCopy({ keys: { ...requestOnly, clientRequestId: "req-OTHER" } })],
    ["a request-only copy for another step", keys, () => requestOnlyCopy({ keys: { ...requestOnly, stepId: "S5-ask" } })],
    ["a request-only copy for another tenant", keys, () => requestOnlyCopy({ tenantId: T_OTHER })],
    ["a copy naming another attempt (#6239 r1 F1)", keys, () => archiveOf({ keys: { ...keys, attemptId: OTHER } })],
    ["a copy with neither id", keys, () => requestOnlyCopy({ keys: { ...requestOnly, clientRequestId: null } })],
    ["a named copy under a request-only marker", requestOnly, () => archiveOf()],
  ])("control: %s is never used, never overwritten, and reads nothing", async (_label, marker, copy) => {
    const d = dirWith(marker, copy());
    const before = rawCopy(d);
    const r = counted(complete);
    expect(await closeout(d, r.read)).toMatchObject({ sweep: false, swept: null, note: expect.stringMatching(/another tenant or attempt/) });
    expect(r.calls).toHaveLength(0);
    expect(rawCopy(d)).toBe(before);
  });
});
