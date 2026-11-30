/**
 * #6239: S17 is stopped after a provider dispatch, so its turn stays held on the meter and the
 * reservation is reconciled by hand. Teardown deletes the tenant's decision_traces and turn_ingress,
 * which are the records that reconciliation needs. Closeout must copy the held attempt's rows
 * before any sweep, and must not sweep while the accounting row is unclosed or unreadable.
 *
 * Rows follow the notebook route's stop branch: recordTurn saves the stopped turn first, then
 * finishAndPersist appends the `closed` row (status `error`, outcome `cancelled`) beside the
 * `started` row openTurn wrote. Two appended rows per attempt (migrations 091 and 092).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { attemptClosed, attemptEvidenceFor, closeoutHeldAttempt, outDirHeldCloseout, type HeldAttemptKeys } from "./held-attempt";
import { admitPaidTurn, heldTurnOf, settlementOf } from "./journey-guard";
import { BudgetMeter } from "./staging";

const T = "11111111-2222-3333-4444-555555555555";
const ATTEMPT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const keys: HeldAttemptKeys = { stepId: "S17-cancel-answer", clientRequestId: "req-17", attemptId: ATTEMPT, traceId: "1".repeat(32) };
const started = {
  attempt_id: ATTEMPT, lifecycle: "started", outcome: null, provider: null, model: null, status: null,
  input_tokens: null, cached_input_tokens: null, output_tokens: null, cost_usd_estimate: null, client_request_id: "req-17",
};
const closed = { ...started, lifecycle: "closed", outcome: "cancelled", provider: "OpenAI", model: "OpenAI:gpt-5.4-mini", status: "error" };
const ingress = [
  { attempt_id: ATTEMPT, phase: "arrived", http_status: null },
  { attempt_id: ATTEMPT, phase: "responded", http_status: 200 },
];
const runtime = { gitSha: "build", builtAt: "start", deploymentGeneration: "gen", fingerprintHash: "fp" };

/** A staging double: the decision_traces read returns each scripted answer in turn, then the last. */
function stagingDb(traceReads: Record<string, unknown>[][]) {
  const seen: { sql: string; params: unknown[] }[] = [];
  let reads = 0;
  return {
    seen,
    db: {
      query: async (sql: string, params: unknown[]) => {
        seen.push({ sql, params });
        if (/FROM turn_ingress/.test(sql)) return { rows: ingress };
        return { rows: traceReads[Math.min(reads++, traceReads.length - 1)] };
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

describe("#6239: closeout keeps the held S17 attempt's accounting before any sweep", () => {
  it("a Stop whose accounting row closes after the saved stop is archived, then swept, with the reservation still held", async () => {
    const meter = stoppedS17();
    const held = heldTurnOf(meter);
    expect(held).toEqual({ id: "S17-cancel-answer", usd: meter.perTurn });
    const { db } = stagingDb([[started], [started, closed]]);
    const out = await closeoutHeldAttempt({ held, keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 5_000, pollMs: 1 }) });
    expect(out.archive).toMatchObject({ keys, closed: true, traces: [started, closed], ingress });
    expect(out.sweep).toBe(true);
    expect(settlementOf(meter, 1.15).settle).toBe(false);
    expect(meter.booked).toBe(meter.perTurn);
  });

  it("an accounting row that never closes within the bound is archived as found and the tenant is kept", async () => {
    const meter = stoppedS17();
    const { db } = stagingDb([[started]]);
    const out = await closeoutHeldAttempt({ held: heldTurnOf(meter), keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 20, pollMs: 1 }) });
    expect(out.archive).toMatchObject({ closed: false, traces: [started], ingress });
    expect(out.sweep).toBe(false);
    expect(out.note).toMatch(/S17-cancel-answer.*kept/);
    expect(settlementOf(meter, 1.15).settle).toBe(false);
  });

  it("an unreadable ledger keeps the tenant", async () => {
    const meter = stoppedS17();
    const out = await closeoutHeldAttempt({ held: heldTurnOf(meter), keys, read: async () => { throw new Error("connection refused"); } });
    expect(out).toMatchObject({ sweep: false, archive: null, note: expect.stringMatching(/connection refused.*kept/) });
  });

  it.each([
    ["no keys were recorded", null],
    ["neither an attempt id nor a client request id", { ...keys, attemptId: null, clientRequestId: null }],
    ["keys recorded for another step", { ...keys, stepId: "S9-missing-manual" }],
  ] as const)("keeps the tenant when %s", async (_label, k) => {
    const meter = stoppedS17();
    let reads = 0;
    const out = await closeoutHeldAttempt({ held: heldTurnOf(meter), keys: k, read: async () => { reads++; return { traces: [closed], ingress }; } });
    expect(out).toMatchObject({ sweep: false, archive: null, note: expect.stringMatching(/kept/) });
    expect(reads).toBe(0);
  });

  it("control: with no held turn the sweep runs as today and nothing is read", async () => {
    const meter = new BudgetMeter(1.15, 0.191666);
    expect(heldTurnOf(meter)).toBeNull();
    let reads = 0;
    const out = await closeoutHeldAttempt({ held: heldTurnOf(meter), keys, read: async () => { reads++; return { traces: [], ingress: [] }; } });
    expect(out).toEqual({ sweep: true, archive: null, note: null });
    expect(reads).toBe(0);
  });

  it("a human's reconciled acknowledgement allows the sweep, and the found rows are still archived first", async () => {
    const meter = stoppedS17();
    const out = await closeoutHeldAttempt({ held: heldTurnOf(meter), keys, reconciledByHand: true, read: async () => ({ traces: [started], ingress }) });
    expect(out).toMatchObject({ sweep: true, archive: { closed: false, traces: [started] } });
  });
});

describe("#6239: the held-attempt read", () => {
  it("reads the real columns for the walk tenant by attempt or request id, then ingress by the attempts found", async () => {
    const { db, seen } = stagingDb([[started, closed]]);
    const out = await attemptEvidenceFor(T, keys, { db, waitMs: 0 });
    expect(out).toEqual({ traces: [started, closed], ingress });
    expect(seen[0].sql).toMatch(/FROM decision_traces WHERE tenant_id = \$1 AND \(attempt_id = \$2::uuid OR client_request_id = \$3\)/);
    expect(seen[0].sql).toMatch(/model_used AS model/);
    expect(seen[0].params).toEqual([T, ATTEMPT, "req-17"]);
    expect(seen[1].sql).toMatch(/FROM turn_ingress WHERE tenant_id = \$1 AND attempt_id = ANY\(\$2::uuid\[\]\)/);
    expect(seen[1].params).toEqual([T, [ATTEMPT]]);
  });

  it("finds a stopped attempt by its request id when the attempt header was missing", async () => {
    const { db, seen } = stagingDb([[started, closed]]);
    expect(await attemptEvidenceFor(T, { ...keys, attemptId: null }, { db, waitMs: 0 })).toEqual({ traces: [started, closed], ingress });
    expect(seen[0].params).toEqual([T, null, "req-17"]);
    expect(seen[1].params).toEqual([T, [ATTEMPT]]);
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
    const otherPair = [{ ...started, attempt_id: OTHER }, { ...closed, attempt_id: OTHER }];
    expect(attemptClosed({ traces: otherPair, ingress }, ATTEMPT)).toBe(false);
    expect(attemptClosed({ traces: [{ ...closed, attempt_id: null }], ingress }, null)).toBe(false);
    expect(attemptClosed({ traces: [{ ...closed, attempt_id: null }], ingress }, ATTEMPT)).toBe(false);
  });

  it("the read keeps waiting past another attempt's closed pair until the held attempt closes", async () => {
    const otherPair = [{ ...started, attempt_id: OTHER }, { ...closed, attempt_id: OTHER }];
    const { db } = stagingDb([otherPair, [...otherPair, started, closed]]);
    const out = await closeoutHeldAttempt({ held: { id: "S17-cancel-answer" }, keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 5_000, pollMs: 1 }) });
    expect(out).toMatchObject({ sweep: true, archive: { closed: true, traces: [...otherPair, started, closed] } });
  });

  it("closeout keeps the tenant when the request's only closed row belongs to another attempt", async () => {
    const meter = stoppedS17();
    const { db } = stagingDb([[{ ...started, attempt_id: OTHER }, { ...closed, attempt_id: OTHER }]]);
    const out = await closeoutHeldAttempt({ held: heldTurnOf(meter), keys, read: (k) => attemptEvidenceFor(T, k, { db, waitMs: 20, pollMs: 1 }) });
    expect(out).toMatchObject({ sweep: false, archive: { closed: false }, note: expect.stringMatching(/kept/) });
  });
});

describe("#6239: teardown.ts on a CV-101 out dir", () => {
  const counted = (evidence: { traces: Record<string, unknown>[]; ingress: Record<string, unknown>[] }) => {
    const calls: HeldAttemptKeys[] = [];
    return { calls, read: async (k: HeldAttemptKeys) => { calls.push(k); return evidence; } };
  };

  it("control: an out dir with no held marker sweeps as today, reading nothing", async () => {
    const r = counted({ traces: [], ingress: [] });
    expect(await outDirHeldCloseout({ markerPresent: false, keys: null, archived: null, read: r.read })).toEqual({ sweep: true, archive: null, note: null });
    expect(r.calls).toHaveLength(0);
  });

  it("a held marker whose closed rows the journey already archived sweeps without a second read", async () => {
    const r = counted({ traces: [], ingress: [] });
    expect(await outDirHeldCloseout({ markerPresent: true, keys, archived: { closed: true }, read: r.read })).toEqual({ sweep: true, archive: null, note: null });
    expect(r.calls).toHaveLength(0);
  });

  it("a held marker with closed rows on staging archives them, then sweeps", async () => {
    const r = counted({ traces: [started, closed], ingress });
    const out = await outDirHeldCloseout({ markerPresent: true, keys, archived: { closed: false }, read: r.read });
    expect(out).toMatchObject({ sweep: true, archive: { keys, closed: true, traces: [started, closed], ingress } });
    expect(r.calls).toEqual([keys]);
  });

  it("a held marker whose row never closed refuses the sweep, keeping what it found", async () => {
    const r = counted({ traces: [started], ingress });
    const out = await outDirHeldCloseout({ markerPresent: true, keys, archived: null, read: r.read });
    expect(out).toMatchObject({ sweep: false, archive: { closed: false, traces: [started] }, note: expect.stringMatching(/kept/) });
  });

  it.each([
    ["an unreadable keys file", null],
    ["keys with no step", { ...keys, stepId: 7 }],
    ["keys with a non-string attempt id", { ...keys, attemptId: 7 }],
    ["keys with neither id", { ...keys, attemptId: null, clientRequestId: null }],
  ])("refuses on %s without reading", async (_label, k) => {
    const r = counted({ traces: [started, closed], ingress });
    expect(await outDirHeldCloseout({ markerPresent: true, keys: k, archived: null, read: r.read })).toMatchObject({ sweep: false, archive: null, note: expect.stringMatching(/kept/) });
    expect(r.calls).toHaveLength(0);
  });

  it("a person's reconciled acknowledgement sweeps, still copying the rows found", async () => {
    const r = counted({ traces: [started], ingress });
    expect(await outDirHeldCloseout({ markerPresent: true, keys, archived: null, reconciledByHand: true, read: r.read }))
      .toMatchObject({ sweep: true, archive: { closed: false, traces: [started] } });
  });

  it.each([
    ["no ledger rows", { traces: [], ingress }],
    ["no ingress rows", { traces: [started], ingress: [] }],
  ])("a later read with %s never replaces the journey's fuller copy", async (_label, evidence) => {
    const prior = { keys, readAt: "2026-11-30T05:00:00.000Z", closed: false, traces: [started], ingress };
    const out = await outDirHeldCloseout({ markerPresent: true, keys, archived: prior, read: counted(evidence).read });
    expect(out).toMatchObject({ sweep: false, archive: null, note: expect.stringMatching(/earlier copy kept/) });
  });

  it("control: a later read with more rows replaces the journey's copy", async () => {
    const prior = { keys, readAt: "2026-11-30T05:00:00.000Z", closed: false, traces: [started], ingress };
    const out = await outDirHeldCloseout({ markerPresent: true, keys, archived: prior, read: counted({ traces: [started, closed], ingress }).read });
    expect(out).toMatchObject({ sweep: true, archive: { closed: true, traces: [started, closed] } });
  });
});

describe("#6239: teardown.ts itself, run on fake out dirs with no database credentials", () => {
  const T2 = "11111111-2222-3333-4444-555555555555";
  // Pinned, not inherited: with no database URL the sweep reports "NEON_DATABASE_URL unset" and
  // touches nothing, so reaching it is visible and harmless.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ["NEON_DATABASE_URL", "DATABASE_URL", "CV_HELD_RECONCILED"]) delete env[k];
  const run = (dir: string, extra: Record<string, string> = {}) => {
    const r = spawnSync("bun", ["run", "tests/stranger-walk/teardown.ts", dir], { cwd: path.join(__dirname, "../.."), env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const outDir = (files: Record<string, string>) => {
    const dir = mkdtempSync(path.join(tmpdir(), "held-teardown-"));
    writeFileSync(path.join(dir, "tenant.txt"), T2);
    for (const [f, body] of Object.entries(files)) writeFileSync(path.join(dir, f), body);
    return dir;
  };
  const SWEPT = /NEON_DATABASE_URL unset — tenant NOT swept/;

  it("precondition: the child has no database credentials", () => {
    expect(env.NEON_DATABASE_URL).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
  });

  it("control: an out dir with no held marker reaches the sweep as before", () => {
    expect(run(outDir({})).out).toMatch(SWEPT);
  }, 60_000);

  it("a held marker that cannot be read is refused before the sweep", () => {
    const r = run(outDir({ "held-attempt.json": JSON.stringify(keys) }));
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/teardown REFUSED — held paid turn S17-cancel-answer/);
    expect(r.out).not.toMatch(SWEPT);
  }, 60_000);

  it("a held marker whose closed rows were archived reaches the sweep", () => {
    expect(run(outDir({ "held-attempt.json": JSON.stringify(keys), "held-attempt-evidence.json": JSON.stringify({ closed: true }) })).out).toMatch(SWEPT);
  }, 60_000);

  it("the reconciled acknowledgement reaches the sweep", () => {
    expect(run(outDir({ "held-attempt.json": JSON.stringify(keys) }), { CV_HELD_RECONCILED: "1" }).out).toMatch(SWEPT);
  }, 60_000);
});

describe("#6239: the journey and the teardown script sweep only after the held-attempt closeout", () => {
  const strip = (file: string) => readFileSync(path.join(__dirname, file), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");

  it("the journey marks S17 held before the send, records its keys before it can throw on the response, and sweeps only on the closeout's yes", () => {
    const code = strip("cv101-journey.spec.ts");
    const admit = code.indexOf('await admitPaid(meter, "S17-cancel-answer"');
    const marker = code.search(/heldKeys = writeHeldKeys\(\{ stepId: "S17-cancel-answer", clientRequestId: null, attemptId: null, traceId: null \}\)/);
    const send = code.indexOf('await press(page, page.getByRole("button", { name: "Send" }));', admit);
    const keysWrite = code.search(/heldKeys = writeHeldKeys\(\{ stepId: "S17-cancel-answer", clientRequestId: typeof sent\?\.clientRequestId === "string" \? sent\.clientRequestId : null, attemptId, traceId \}\)/);
    const identifyThrow = code.indexOf("The server did not identify the exact streaming attempt to stop");
    expect(admit).toBeGreaterThan(-1);
    expect(marker).toBeGreaterThan(admit);
    expect(send).toBeGreaterThan(marker);
    expect(keysWrite).toBeGreaterThan(send);
    expect(keysWrite).toBeLessThan(identifyThrow);
    const sweeps = [...code.matchAll(/teardownTenant\(tenantId\)/g)];
    expect(sweeps).toHaveLength(1);
    const heldRead = code.search(/const held = heldTurnOf\(meter\);/);
    const otherHeld = code.search(/if \(held && heldKeys\?\.stepId !== held\.id\) heldKeys = writeHeldKeys\(/);
    const closeout = code.search(/await bounded\("held-attempt", 60_000, \(\) => closeoutHeldAttempt\(\{ held, keys: heldKeysAtClose, read: \(k\) => attemptEvidenceFor\(tenantId, k\) \}\)\)/);
    expect(heldRead).toBeGreaterThan(identifyThrow);
    expect(otherHeld).toBeGreaterThan(heldRead);
    const archive = code.search(/if \(heldCloseout\?\.archive\) writeFileSync\(path\.join\(OUT, HELD_ATTEMPT_EVIDENCE_FILE\)/);
    expect(otherHeld).toBeGreaterThan(identifyThrow);
    expect(closeout).toBeGreaterThan(otherHeld);
    expect(archive).toBeGreaterThan(closeout);
    expect(sweeps[0].index!).toBeGreaterThan(archive);
    const gate = code.slice(code.lastIndexOf("\n", sweeps[0].index!), sweeps[0].index!);
    expect(gate).toMatch(/process\.env\.CV_KEEP !== "1"/);
    expect(gate).toMatch(/heldCloseout\?\.sweep === true/);
  });

  it("teardown.ts runs the out-dir closeout, keeps its copy, and exits before the sweep on a no", () => {
    const code = strip("teardown.ts");
    const closeout = code.search(/= await outDirHeldCloseout\(/);
    const archive = code.search(/if \(held\.archive\) writeFileSync\(path\.join\(out, HELD_ATTEMPT_EVIDENCE_FILE\)/);
    const refuse = code.search(/if \(!held\.sweep\)[^\n]*\n?[^\n]*process\.exit\(1\)/);
    const sweep = code.search(/teardownTenant\(tenant\)/);
    expect(closeout).toBeGreaterThan(-1);
    expect(archive).toBeGreaterThan(closeout);
    expect(refuse).toBeGreaterThan(archive);
    expect(sweep).toBeGreaterThan(refuse);
  });
});
