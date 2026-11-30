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
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NOTEBOOK_ATTEMPT_HEADER } from "@/lib/notebook-chat-types";
import {
  attemptClosed,
  attemptEvidenceFor,
  boundArchive,
  closeoutHeldAttempt,
  evidenceComplete,
  HELD_ATTEMPT_EVIDENCE_FILE,
  HELD_ATTEMPT_KEYS_FILE,
  mergeEvidence,
  outDirHeldCloseout,
  readOutDirJson,
  responseKeys,
  retireHeldMarker,
  staleHeldFiles,
  writeHeldMarker,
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
const closed = { ...started, lifecycle: "closed", outcome: "cancelled", provider: "OpenAI", model: "OpenAI:gpt-5.4-mini", status: "error" };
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
  });

  it("keys come from the sent request and the response headers; no response means no keys", async () => {
    const res = fakeResponse({ message: "q", clientRequestId: "req-5" }, { [NOTEBOOK_ATTEMPT_HEADER]: ATTEMPT, "x-mira-trace-id": "2".repeat(32) });
    expect(await responseKeys("S5-ask", res)).toEqual({ stepId: "S5-ask", clientRequestId: "req-5", attemptId: ATTEMPT, traceId: "2".repeat(32) });
    expect(await responseKeys("S5-ask", fakeResponse(null, {}))).toEqual({ stepId: "S5-ask", clientRequestId: null, attemptId: null, traceId: null });
    expect(await responseKeys("S5-ask", null)).toEqual({ stepId: "S5-ask", clientRequestId: null, attemptId: null, traceId: null });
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

  it("closeout decides from the marker and copy on disk, writes the copy, and sweeps only on its yes", () => {
    const code = strip("cv101-journey.spec.ts");
    const sweeps = [...code.matchAll(/teardownTenant\(tenantId\)/g)];
    expect(sweeps).toHaveLength(1);
    const heldRead = after(code, "const held = heldTurnOf(meter);");
    const otherHeld = after(code, "if (held && parseHeldKeys(readOutDirJson(OUT, HELD_ATTEMPT_KEYS_FILE))?.stepId !== held.id) writeHeldMarker(OUT, { stepId: held.id, clientRequestId: null, attemptId: null, traceId: null });");
    const closeout = after(code, 'await bounded("held-attempt", 60_000, () => outDirHeldCloseout({ tenantId, markerPresent: existsSync(path.join(OUT, HELD_ATTEMPT_KEYS_FILE)), keys: readOutDirJson(OUT, HELD_ATTEMPT_KEYS_FILE), archived: readOutDirJson(OUT, HELD_ATTEMPT_EVIDENCE_FILE), read: (k) => attemptEvidenceFor(tenantId, k) }))');
    const archive = after(code, "if (heldCloseout?.archive) writeFileSync(path.join(OUT, HELD_ATTEMPT_EVIDENCE_FILE)");
    expect(heldRead).toBeGreaterThan(after(code, "The server did not identify the exact streaming attempt to stop"));
    expect(otherHeld).toBeGreaterThan(heldRead);
    expect(closeout).toBeGreaterThan(otherHeld);
    expect(archive).toBeGreaterThan(closeout);
    expect(sweeps[0].index!).toBeGreaterThan(archive);
    const gate = code.slice(code.lastIndexOf("\n", sweeps[0].index!), sweeps[0].index!);
    expect(gate).toMatch(/process\.env\.CV_KEEP !== "1"/);
    expect(gate).toMatch(/heldCloseout\?\.sweep === true/);
  });

  it("teardown.ts runs the out-dir closeout for its tenant, keeps its copy, and exits before the sweep on a no", () => {
    const code = strip("teardown.ts");
    const closeout = after(code, /= await outDirHeldCloseout\(\{\s*tenantId: tenant,/);
    const archive = after(code, "if (held.archive) writeFileSync(path.join(out, HELD_ATTEMPT_EVIDENCE_FILE)");
    const refuse = after(code, /if \(!held\.sweep\)[^\n]*\n?[^\n]*process\.exit\(1\)/);
    const sweep = after(code, "teardownTenant(tenant)");
    expect(closeout).toBeGreaterThan(-1);
    expect(archive).toBeGreaterThan(closeout);
    expect(refuse).toBeGreaterThan(archive);
    expect(sweep).toBeGreaterThan(refuse);
  });
});
