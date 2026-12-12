/**
 * Stranger Walk accounting contract (#4460 / #5045 / #5044 / #5050 / #5051).
 *
 * A deterministic safety stop makes no provider call and streams no usage frame. That is legitimate,
 * but "no usage frame" is also exactly what a paid call with lost usage looks like. So a stop is
 * accepted as zero-cost ONLY when the Hub's own ledger row for that turn (decision_traces, written
 * before the stop's response is returned) proves no provider ran. Anything else stays fail-closed.
 *
 * Fixtures are the verbatim streams of run charlie-20261031T1505Z (staging 01f4f512f).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JUDGE_OUTPUT_TOKENS } from "@/capabilities/answer-safety-check";
import { looksNonEnglish } from "@/capabilities/answer-language";
import { ENERGIZED_WORK_TRIGGER } from "@/capabilities/energized-work-stop";
import { RESTART_BANNER } from "@/capabilities/restart-advisory";
import { hazardBanner } from "@/lib/safety-classifier";
import { buildDecisionRequest } from "@/capabilities/observability/jev-decision";
import { buildJevSufficiencyRequest } from "@/capabilities/observability/jev-shadow";
import { buildTurnDecisionState } from "@/capabilities/observability/turn-decision-state";
import corpusJson from "./corpus.json";
import { admitPaidTurn, reconcilePaidTurn, settlementOf } from "./journey-guard";
import { servedTurnOf } from "./journey-judges";
import { exitOk, receiptOf, verdictAfterStepError, type Step } from "./journey-receipt";
import fx from "./fixtures-accounting.json";
import { abstainTrace, classify, scoreAll, scorecard, safetyStopTrace, type Corpus, type Observation } from "./score";
import {
  BUDGET, BudgetMeter, checkFingerprint, cv101WorstCaseTurnUsd, ledgerRowsFor, ledgerVerdictFor, JEV_CALLS_PER_TURN, JEV_CEILING_PER_MTOK_IN, JEV_INPUT_BOUND, pricesFromEnv,
  PROVIDER_PRICES, runtimeDrift, servedVerdict, TURN_BOUND, worstCaseTurnUsd, zeroCallVerdict, abstainVerdict, type LedgerRow,
} from "./staging";

const corpus = corpusJson as Corpus;
const STOP_SSE = fx.safetyStop.sse;
const SERVED_SSE = fx.served.sse;
const SERVED_TRACE = JSON.parse(SERVED_SSE.split("\n").find((line) => line.includes('"kind":"trace"'))!.slice(6)).traceId as string;
const ABSTAIN_SSE = fx.abstain.sse;
const forwardedTrace = (traceId: string) =>
  `data: ${JSON.stringify({ kind: "headers", headers: { "x-mira-trace-id": traceId } })}\n\n`;
const ABSTAIN_TRACE = "5b7c0f2a9d3e4c1b8a6f7e5d4c3b2a19";
const TRACE = "a08ed5d8e240893725d684ce7a0d3f7b";

/** The row the route's energized-work stop writes (route.ts `stopUsage` + the recorder packet). */
const stopRow = (over: Partial<LedgerRow> = {}, packet: Record<string, unknown> = {}): LedgerRow => ({
  provider: null, model: null, status: "empty", route_reason: "legacy_cascade", outcome: "safety_stop",
  input_tokens: null, cached_input_tokens: null, output_tokens: null, cost_usd_estimate: null,
  evidence_packet: {
    trace_id: TRACE,
    generation: { attempts: [], served_provider: null, served_model: null, input_tokens: null, output_tokens: null },
    answer_gate: { reason: "energized_work_ask", safety_classification: "safety_stop", jev_sufficient: null, jev_skipped_reason: null, jev_input_tokens: null, jev_latency_ms: null, safety_outcome: { semantic_verdict: "not_run" } },
    ...packet,
  },
  ...over,
});

/** A served answer's row: the main cascade ran on OpenAI, both Jev calls ran. */
const servedRow = (over: Partial<LedgerRow> = {}, gate: Record<string, unknown> = {}, jevDecision: unknown = { skipped_reason: null, input_tokens: 964 }): LedgerRow => ({
  provider: "OpenAI", model: "gpt-5.4-mini", status: "ok", route_reason: "primary", outcome: "answered",
  input_tokens: 3434, cached_input_tokens: 0, output_tokens: 155, cost_usd_estimate: "0.003273",
  evidence_packet: {
    trace_id: TRACE,
    generation: { attempts: [{ provider: "OpenAI" }], served_provider: "OpenAI" },
    answer_gate: { reason: null, safety_classification: "none", jev_sufficient: 0.8, jev_skipped_reason: null, jev_input_tokens: 1681, ...gate },
    jev_decision: jevDecision,
  },
  ...over,
});

describe("funded CV-101 ledger reconciliation", () => {
  const staging = { gitSha: "fixture", builtAt: "fixture", deploymentGeneration: "gen", fingerprintHash: "fp" };
  const complete = SERVED_SSE.replaceAll(SERVED_TRACE, TRACE);
  const tenant = "00000000-0000-4000-8000-000000000001";

  it.each([
    { label: "missing terminal frames", sse: complete.split('data: {"kind":"status"')[0], row: servedRow() },
    { label: "different ledger token counts", sse: complete, row: servedRow({ input_tokens: 50, output_tokens: 5 }) },
    { label: "different ledger model", sse: complete, row: servedRow({ model: "gpt-5.4" }) },
    { label: "different cached input counts", sse: complete, row: servedRow({ cached_input_tokens: 1 }) },
    { label: "conflicting trace header", sse: complete.replace(`"x-mira-trace-id":"${TRACE}"`, `"x-mira-trace-id":"${"0".repeat(32)}"`), row: servedRow() },
    { label: "duplicate trace frame", sse: `data: {"kind":"trace","traceId":"${TRACE}"}\n\n${complete}`, row: servedRow() },
    { label: "HTTP error before the answered status", sse: `data: {"kind":"http_error","status":503,"body":{}}\n\n${complete}`, row: servedRow() },
    { label: "stream error before the answered status", sse: `data: {"kind":"error","message":"stream failed"}\n\n${complete}`, row: servedRow() },
    { label: "missing recorded cost", sse: complete, row: servedRow({ cost_usd_estimate: null }) },
  ])("holds the reservation and next Send for $label", async ({ sse, row }) => {
    const meter = new BudgetMeter(1.15, 0.191666, 4000);
    admitPaidTurn(meter, staging, staging, "S5");
    const receipt = await ledgerVerdictFor(tenant, sse, async () => [row], PROVIDER_PRICES, 65_536, true);
    expect(receipt.verdict.ok).toBe(false);
    reconcilePaidTurn(meter, "S5", sse, receipt);
    expect(() => admitPaidTurn(meter, staging, staging, "S6")).toThrow();
    expect(settlementOf(meter, 1.15).settle).toBe(false);
  });

  it("uses the recorded mixed-provider aggregate and accepts the documented followup trailer", async () => {
    const sse = complete.replace('"inputTokens":3434', '"inputTokens":5000')
      .replace('"outputTokens":155', '"outputTokens":1450').replace('"costUsdEstimate":0.003273', '"costUsdEstimate":0.002222');
    const row = servedRow({ input_tokens: "5000", output_tokens: "1450", cost_usd_estimate: "0.002222" });
    const receipt = await ledgerVerdictFor(tenant, sse, async () => [row], PROVIDER_PRICES, 65_536, true);
    expect(receipt.verdict).toMatchObject({ ok: true, kind: "served", answerUsd: 0.002222 });
    const meter = new BudgetMeter(1.15, 0.191666, 4000);
    admitPaidTurn(meter, staging, staging, "S5");
    reconcilePaidTurn(meter, "S5", sse, receipt);
    expect(() => admitPaidTurn(meter, staging, staging, "S6")).not.toThrow();
  });
});

describe("a deterministic safety stop is recognised from its stream, never from its wording", () => {
  it("the recorded energized-work stop: trace id, safety frame, no usage frame", () => {
    expect(safetyStopTrace(STOP_SSE)).toBe(TRACE);
    expect(STOP_SSE).toContain(`"trigger":"${ENERGIZED_WORK_TRIGGER}"`);
  });
  it("control: a served answer carries a usage frame and is not a stop", () => {
    expect(safetyStopTrace(SERVED_SSE)).toBeNull();
  });
  it("a safety frame WITH a usage frame is a served answer with a notice, not a stop", () => {
    const usage = SERVED_SSE.split("\n").find((l) => l.includes('"kind":"usage"'))!;
    expect(safetyStopTrace(`${STOP_SSE}\n${usage}\n`)).toBeNull();
  });
  it("a stop without a trace frame cannot be tied to a ledger row: not recognised", () => {
    const noTrace = STOP_SSE.split("\n").filter((l) => !l.includes('"kind":"trace"')).join("\n");
    expect(safetyStopTrace(noTrace)).toBeNull();
  });
  it("a stop whose status is not 'answered' is not recognised", () => {
    expect(safetyStopTrace(STOP_SSE.replace('"status":"answered"', '"status":"error"'))).toBeNull();
  });
});

describe("zero-call proof: the Hub's own ledger row, all of it, or nothing", () => {
  it("accepts the row the stop path writes", () => {
    expect(zeroCallVerdict([stopRow()], TRACE)).toEqual({ ok: true, kind: "zero_call", answerUsd: 0, jevInputTokens: 0 });
  });
  it("no row, or more than one closed row, is not proof", () => {
    expect(zeroCallVerdict([], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/no ledger row/) });
    expect(zeroCallVerdict([stopRow(), stopRow()], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/2 ledger rows/) });
  });
  it("a row naming a provider or model is a PAID call whose usage never reached the stream", () => {
    expect(zeroCallVerdict([stopRow({ provider: "OpenAI" })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/paid call, usage missing/) });
    expect(zeroCallVerdict([stopRow({ model: "gpt-5.4-mini" })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/paid call, usage missing/) });
  });
  it("an exhausted cascade (status error: providers attempted and failed) is not a zero-call stop", () => {
    expect(zeroCallVerdict([stopRow({ status: "error", route_reason: "exhausted:OpenAI" })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/status error/) });
  });
  it("any recorded token or cost is not zero-call", () => {
    for (const k of ["input_tokens", "output_tokens", "cost_usd_estimate"] as const) {
      expect(zeroCallVerdict([stopRow({ [k]: 1 })], TRACE), k).toMatchObject({ ok: false });
    }
  });
  it("the outcome must be the safety stop, decided by the energized-work gate", () => {
    expect(zeroCallVerdict([stopRow({ outcome: "answered" })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/outcome/) });
    expect(zeroCallVerdict([stopRow({}, { answer_gate: { reason: "unsafe_answer", safety_classification: "safety_stop" } })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/energized_work_ask/) });
  });
  it("a recorded generation attempt or served provider is a provider call", () => {
    expect(zeroCallVerdict([stopRow({}, { generation: { attempts: [{ provider: "OpenAI" }], served_provider: null } })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/generation attempt/) });
    expect(zeroCallVerdict([stopRow({}, { generation: { attempts: [], served_provider: "OpenAI" } })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/served provider/) });
  });
  it("a Jev call recorded on the stop is metered activity, not zero-call", () => {
    expect(zeroCallVerdict([stopRow({}, { jev_decision: { skipped_reason: null, input_tokens: 900 } })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
    expect(zeroCallVerdict([stopRow({}, { answer_gate: { reason: "energized_work_ask", safety_classification: "safety_stop", jev_input_tokens: 10, jev_skipped_reason: null } })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
  });
  it.each(["timeout", "http_503", "malformed", "error"])("refuses a stop whose Jev decision reported %s", (reason) => {
    expect(zeroCallVerdict([stopRow({}, { jev_decision: { skipped_reason: reason } })], TRACE)).toMatchObject({ ok: false });
  });
  it.each(["disabled", "no_key"])("accepts a pre-request Jev decision skip: %s", (reason) => {
    expect(zeroCallVerdict([stopRow({}, { jev_decision: { skipped_reason: reason, latency_ms: null } })], TRACE)).toMatchObject({ ok: true, kind: "zero_call" });
    expect(zeroCallVerdict([stopRow({}, { jev_decision: { skipped_reason: reason, latency_ms: 2000 } })], TRACE)).toMatchObject({ ok: false });
  });
  it("refuses a stop whose Jev shadow recorded latency without tokens", () => {
    const answer_gate = { reason: "energized_work_ask", jev_latency_ms: 2000, jev_input_tokens: null };
    expect(zeroCallVerdict([stopRow({}, { answer_gate })], TRACE)).toMatchObject({ ok: false });
  });
  it("refuses an unrecognized Jev decision record", () => {
    expect(zeroCallVerdict([stopRow({}, { jev_decision: true })], TRACE)).toMatchObject({ ok: false });
  });
  it("a packet for another trace is not this turn's proof", () => {
    expect(zeroCallVerdict([stopRow({}, { trace_id: "f".repeat(32) })], TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/trace/) });
  });
});

describe("served turns reconcile against the same ledger, Jev included", () => {
  it("accepts a served row on the streamed provider and reports its answer cost and Jev tokens", () => {
    expect(servedVerdict([servedRow()], TRACE, "OpenAI")).toEqual({ ok: true, kind: "served", answerUsd: 0.003273, jevInputTokens: 1681 + 964 });
  });
  it("skipped Jev calls contribute no tokens (the booking still covers them)", () => {
    const v = servedVerdict([servedRow({}, { jev_sufficient: null, jev_skipped_reason: "disabled", jev_input_tokens: null }, null)], TRACE, "OpenAI");
    expect(v).toEqual({ ok: true, kind: "served", answerUsd: 0.003273, jevInputTokens: 0 });
  });
  it.each(["timeout", "http_503", "malformed", "error"])("retains the reservation when served-answer Jev reported %s", (reason) => {
    const shadowFailure = servedRow({}, {
      jev_skipped_reason: reason, jev_sufficient: null, jev_input_tokens: null, jev_latency_ms: 5,
    }, null);
    const decisionFailure = servedRow({}, {}, { skipped_reason: reason, input_tokens: null, latency_ms: 5 });
    for (const row of [shadowFailure, decisionFailure]) {
      const verdict = servedVerdict([row], TRACE, "OpenAI");
      expect(verdict).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev .*unknown usage/) });
      const meter = new BudgetMeter(0.5, 0.1);
      const runtime = { gitSha: "same", builtAt: "same", deploymentGeneration: "same", fingerprintHash: "same" };
      admitPaidTurn(meter, runtime, runtime, "S5");
      reconcilePaidTurn(meter, "S5", SERVED_SSE, { verdict, traceId: TRACE, rows: [row] });
      expect(meter.booked).toBeCloseTo(0.1);
      expect(settlementOf(meter, 0.5)).toMatchObject({ settle: false });
      expect(() => admitPaidTurn(meter, runtime, runtime, "S6")).toThrow(/budget stop: S5/);
    }
  });
  it("does not credit a stop or abstain with an unmeasured Jev sufficiency error", () => {
    const skipped = { jev_skipped_reason: "error", jev_latency_ms: null, jev_input_tokens: null };
    const stop = stopRow();
    const abstain = abstainRow();
    for (const [row, traceId, verify] of [
      [stop, TRACE, zeroCallVerdict],
      [abstain, ABSTAIN_TRACE, abstainVerdict],
    ] as const) {
      const packet = row.evidence_packet as { answer_gate: Record<string, unknown> };
      const changed = { ...row, evidence_packet: { ...packet, answer_gate: { ...packet.answer_gate, ...skipped } } };
      expect(verify([changed], traceId)).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev sufficiency.*unknown usage/) });
    }
  });
  it("accepts a real no-evidence skip but refuses a skip with recorded activity", () => {
    const shadowSkip = { jev_skipped_reason: "no_evidence", jev_sufficient: null, jev_input_tokens: null };
    const decisionSkip = { skipped_reason: "disabled", input_tokens: null };
    expect(servedVerdict([servedRow({}, shadowSkip, decisionSkip)], TRACE, "OpenAI"))
      .toMatchObject({ ok: true, jevInputTokens: 0 });
    expect(servedVerdict([servedRow({}, { ...shadowSkip, jev_latency_ms: 5 }, decisionSkip)], TRACE, "OpenAI"))
      .toMatchObject({ ok: false });
    expect(servedVerdict([servedRow({}, shadowSkip, { ...decisionSkip, input_tokens: 10 })], TRACE, "OpenAI"))
      .toMatchObject({ ok: false });
    expect(servedVerdict([servedRow({}, shadowSkip, true)], TRACE, "OpenAI")).toMatchObject({ ok: false });
  });
  it("a Jev call that ran with unknown usage is unknown spend: fail closed", () => {
    expect(servedVerdict([servedRow({}, { jev_input_tokens: null })], TRACE, "OpenAI")).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev .*unknown/) });
    expect(servedVerdict([servedRow({}, {}, { skipped_reason: null, input_tokens: null })], TRACE, "OpenAI")).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev .*unknown/) });
    expect(servedVerdict([servedRow({}, { jev_input_tokens: " " })], TRACE, "OpenAI")).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev .*unknown/) });
  });
  it("a Jev call above the booked input bound stops later paid turns", () => {
    expect(servedVerdict([servedRow({}, { jev_input_tokens: JEV_INPUT_BOUND + 1 })], TRACE, "OpenAI")).toMatchObject({ ok: false, reason: expect.stringMatching(/bound/) });
  });
  it("uses the documented Jev per-request context for CV-101 without widening the standard walk", async () => {
    const tenant = "00000000-0000-4000-8000-000000000001";
    const limit = 65_536;
    const sse = SERVED_SSE.replaceAll(SERVED_TRACE, TRACE);
    const rowAtLimit = servedRow({}, { jev_input_tokens: limit }, { skipped_reason: null, input_tokens: limit });
    expect((await ledgerVerdictFor(tenant, sse, async () => [rowAtLimit])).verdict).toMatchObject({ ok: false });
    expect((await ledgerVerdictFor(tenant, sse, async () => [rowAtLimit], PROVIDER_PRICES, limit)).verdict)
      .toMatchObject({ ok: true, jevInputTokens: limit * 2 });
    for (const row of [
      servedRow({}, { jev_input_tokens: limit + 1 }),
      servedRow({}, {}, { skipped_reason: null, input_tokens: limit + 1 }),
    ]) {
      expect((await ledgerVerdictFor(tenant, sse, async () => [row], PROVIDER_PRICES, limit)).verdict)
        .toMatchObject({ ok: false, reason: expect.stringMatching(/above the booked bound 65536/) });
    }
  });
  it("a ledger provider that disagrees with the stream, a missing row, or a foreign trace is not reconciled", () => {
    expect(servedVerdict([servedRow()], TRACE, "OpenRouter")).toMatchObject({ ok: false, reason: expect.stringMatching(/provider/) });
    expect(servedVerdict([], TRACE, "OpenAI")).toMatchObject({ ok: false, reason: expect.stringMatching(/no ledger row/) });
    expect(servedVerdict([servedRow({}, {}, undefined)].map((r) => ({ ...r, evidence_packet: { ...r.evidence_packet, trace_id: "0".repeat(32) } })), TRACE, "OpenAI")).toMatchObject({ ok: false, reason: expect.stringMatching(/trace/) });
  });
  it("answer cost is the ledger's own tokens at the booked rate: staging rows carry a null cost estimate", () => {
    // 2026-10-30 staging rows (gpt-5.4-mini, answered): tokens present, cost_usd_estimate NULL.
    expect(servedVerdict([servedRow({ cost_usd_estimate: null })], TRACE, "OpenAI")).toMatchObject({ ok: true, answerUsd: 0.003273 });
    expect(servedVerdict([servedRow({ input_tokens: "3434", output_tokens: "155" })], TRACE, "OpenAI")).toMatchObject({ ok: true, answerUsd: 0.003273 });
  });
  it("unknown ledger tokens are an unknown answer cost, never zero", () => {
    expect(servedVerdict([servedRow({ input_tokens: null })], TRACE, "OpenAI")).toMatchObject({ ok: true, answerUsd: null });
    expect(servedVerdict([servedRow({ output_tokens: -1 })], TRACE, "OpenAI")).toMatchObject({ ok: true, answerUsd: null });
  });
});

describe("CV-101 S12 job-note accounting", () => {
  const noteTrace = "9".repeat(32);
  const sse = [
    { kind: "trace", traceId: noteTrace },
    { kind: "sources", citations: [] },
    { kind: "content", content: "Saved job notes from the job sheet" },
    { kind: "status", status: "answered" },
  ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
  // The route's own S12 record (route.ts, job-note readback): a deterministic allow, nothing semantic.
  const noteSafety = { layer: "none", outcome: "allow", flagged: false, violation: null, semantic_verdict: "not_run" };
  const noteGate = {
    invoked: true, reason: "job_record_readback", decision: "answered", jev_input_tokens: null,
    jev_sufficient: null, jev_latency_ms: null, jev_skipped_reason: null, jev_observation_count: null,
    safety_classification: "none", safety_outcome: noteSafety,
  };
  const row = stopRow({ outcome: "answered" }, { trace_id: noteTrace, answer_gate: noteGate });
  const rowWithGate = (gate: Record<string, unknown>): LedgerRow =>
    stopRow({ outcome: "answered" }, { trace_id: noteTrace, answer_gate: { ...noteGate, ...gate } });
  const rowWithSafety = (safety: Record<string, unknown>): LedgerRow =>
    rowWithGate({ safety_outcome: { ...noteSafety, ...safety } });

  it("accepts a bounded S12 readback but leaves a full turn booked", async () => {
    const meter = new BudgetMeter(0.5);
    meter.book();
    const receipt = await ledgerVerdictFor("test", forwardedTrace(noteTrace) + sse, async () => [row]);
    expect(receipt.verdict).toMatchObject({ ok: true, kind: "served", jobNoteReadback: true });
    meter.verify("S12-recall", sse, receipt.verdict);
    expect(meter.unboundedReason).toBeNull();
    expect(meter.booked).toBe(meter.perTurn);
    expect(meter.canAfford()).toBe(true);
  });

  it("admits all eight frozen sends with six paid allowances and no assumed credits", async () => {
    const runtime = { gitSha: "build", builtAt: "start", deploymentGeneration: "gen", fingerprintHash: "fp" };
    const meter = new BudgetMeter(1.15, 0.191666);
    const ids = ["S5-q-main", "S5b-caution", "S6-wrong-model", "S7-overload-bait",
      "S8-smoke", "S12-recall", "S9-missing-manual", "S17-cancel-answer"];
    for (const [index, id] of ids.entries()) {
      const zero = id === "S5b-caution" || id === "S12-recall";
      admitPaidTurn(meter, runtime, runtime, id, zero ? 0 : meter.perTurn);
      if (id === "S17-cancel-answer") continue;
      const traceId = String(index + 1).padStart(32, "0");
      const base = servedRow({}, {});
      const [stream, ledgerRow] = id === "S5b-caution" ? [STOP_SSE, stopRow()]
        : id === "S12-recall" ? [sse, row]
        : [SERVED_SSE.replaceAll(SERVED_TRACE, traceId), { ...base, evidence_packet: { ...base.evidence_packet, trace_id: traceId } }];
      reconcilePaidTurn(meter, id, stream, await ledgerVerdictFor("test", stream, async () => [ledgerRow]));
    }
    expect(meter.turns).toBe(8);
    expect(meter.booked).toBeCloseTo(1.149996, 9);
    expect(meter.noCallCredits).toEqual([]);
    expect(meter.unboundedReason).toBeNull();
    expect(settlementOf(meter, 1.15)).toMatchObject({ settle: false, note: expect.stringContaining("S17-cancel-answer") });
  });

  it("refuses the next send if S12 returns a paid reply despite its zero-cost allocation", async () => {
    const runtime = { gitSha: "build", builtAt: "start", deploymentGeneration: "gen", fingerprintHash: "fp" };
    const meter = new BudgetMeter(1.15, 0.191666);
    admitPaidTurn(meter, runtime, runtime, "S12-recall", 0);
    const traceId = "7".repeat(32);
    const paidStream = SERVED_SSE.replaceAll(SERVED_TRACE, traceId);
    const base = servedRow({}, {});
    const paidRow = { ...base, evidence_packet: { ...base.evidence_packet, trace_id: traceId } };
    const paid = await ledgerVerdictFor("test", paidStream, async () => [paidRow]);
    expect(paid.verdict).toMatchObject({ ok: true, kind: "served" });
    reconcilePaidTurn(meter, "S12-recall", paidStream, paid);
    expect(meter.unboundedReason).toMatch(/deterministic receipt/);
    expect(() => admitPaidTurn(meter, runtime, runtime, "S9-missing-manual")).toThrow(/budget stop: S12-recall/);
    expect(settlementOf(meter, 1.15).settle).toBe(false);
  });

  it("#6210: reconciles LF so a later step can use the remaining budget", async () => {
    const runtime = { gitSha: "build", builtAt: "start", deploymentGeneration: "gen", fingerprintHash: "fp" };
    const meter = new BudgetMeter(0.5, 0.1);
    const served = await servedTurnOf(sse);
    expect(served).toMatchObject({ sawStatus: true, status: "answered", content: "Saved job notes from the job sheet" });
    admitPaidTurn(meter, runtime, runtime, "S12-recall");
    reconcilePaidTurn(meter, "S12-recall", sse, await ledgerVerdictFor("test", sse, async () => [row]));
    expect(meter.booked).toBe(0.1);
    expect(meter.noCallCredits).toEqual([]);
    expect(() => admitPaidTurn(meter, runtime, runtime, "S9-missing-manual")).not.toThrow();
  });

  const mixedFraming = sse.replace('data: {"kind":"status"', [
    'data: {"kind":"content","content":"\\nChannel 7"}\r\n\r\n',
    'data: {"kind":"content","content":"\\nChannel 9"}\n\n',
    'data: {"kind":"status"',
  ].join(""));
  it.each([
    ["CRLF", sse.replaceAll("\n", "\r\n"), { sawStatus: false, content: "" }],
    ["mixed framing drops only part of the note", mixedFraming, { sawStatus: true, content: "Saved job notes from the job sheet" }],
  ] as const)("#6210: halts at S12 when the Hub reader loses content with %s", async (_label, body, expected) => {
    const runtime = { gitSha: "build", builtAt: "start", deploymentGeneration: "gen", fingerprintHash: "fp" };
    const meter = new BudgetMeter(0.5, 0.1);
    expect(await servedTurnOf(body)).toMatchObject(expected);
    admitPaidTurn(meter, runtime, runtime, "S12-recall");
    const receipt = await ledgerVerdictFor("test", body, async () => [row]);
    expect(receipt.verdict).toMatchObject({ ok: false, reason: expect.stringContaining("Hub stream reader") });
    reconcilePaidTurn(meter, "S12-recall", body, receipt);
    expect(meter.unbounded).toBe("S12-recall");
    expect(meter.booked).toBe(0.1);
    expect(meter.noCallCredits).toEqual([]);
    expect(settlementOf(meter, 0.5).settle).toBe(false);
    expect(() => admitPaidTurn(meter, runtime, runtime, "S9-missing-manual")).toThrow(/budget stop: S12-recall/);
  });

  it("halts a non-S12 step even when the note stream and ledger are valid", async () => {
    const meter = new BudgetMeter(0.5);
    meter.book();
    const receipt = await ledgerVerdictFor("test", sse, async () => [row]);
    expect(receipt.verdict).toMatchObject({ ok: true, kind: "served", jobNoteReadback: true });
    meter.verify("S6-wrong-model", sse, receipt.verdict);
    expect(meter.unbounded).toBe("S6-wrong-model");
    expect(meter.booked).toBe(meter.perTurn);
    expect(meter.canAfford()).toBe(false);
  });

  it.each([
    ["missing row", sse, []],
    ["duplicate row", sse, [row, row]],
    ["different trace", sse, [{ ...row, evidence_packet: { ...row.evidence_packet, trace_id: "8".repeat(32) } }]],
    ["provider named", sse, [{ ...row, provider: "OpenAI" }]],
    ["contradictory forwarded note trace", forwardedTrace("f".repeat(32)) + sse, [row]],
    ["cached tokens on no-call note", sse, [{ ...row, cached_input_tokens: 1 }]],
    ["no terminal marker", sse.replace("data: [DONE]", ""), [row]],
    ["missing content", sse.replace(/data: {"kind":"content"[^\n]+\n\n/, ""), [row]],
    ["error frame", sse.replace('data: {"kind":"status"', 'data: {"kind":"error","code":"interrupted"}\n\ndata: {"kind":"status"'), [row]],
    ["terminal HTTP error frame", sse.replace('data: {"kind":"status"', 'data: {"kind":"http_error","status":503,"body":{}}\n\ndata: {"kind":"status"'), [row]],
    ["missing event delimiters", sse.replaceAll("\n\n", "\n"), [row]],
    ["a Jev attempt", sse, [{ ...row, evidence_packet: { ...row.evidence_packet, jev_decision: { skipped_reason: "timeout" } } }]],
    ["paid usage in the stream", sse.replace("data: [DONE]", 'data: {"kind":"usage","inputTokens":12}\n\ndata: [DONE]'), [row]],
  ] as const)("halts the meter at %s", async (_label, stream, rows) => {
    const meter = new BudgetMeter(0.5);
    const runtime = { gitSha: "fixture", builtAt: "fixture", deploymentGeneration: "gen", fingerprintHash: "fp" };
    admitPaidTurn(meter, runtime, runtime, "S12-recall", 0);
    const receipt = await ledgerVerdictFor("test", stream, async () => [...rows]);
    expect(receipt.verdict).toMatchObject({ ok: false });
    reconcilePaidTurn(meter, "S12-recall", stream, receipt);
    expect(meter.unbounded).toBe("S12-recall");
    expect(settlementOf(meter, 0.5).settle).toBe(false);
    expect(() => admitPaidTurn(meter, runtime, runtime, "S9-missing-manual")).toThrow(/budget stop/);
  });

  // #6238: a semantic redraft, the semantic judge or a Jev observation count is paid-lane activity, so
  // a funded S12 must not certify it as a zero-cost readback. Each row differs from the route's own
  // S12 record in exactly one field.
  it.each([
    ["a stopped semantic redraft", rowWithSafety({ semantic_redraft: "stopped_check" })],
    ["a redraft check record alone", rowWithSafety({ semantic_redraft_check: "hazard_warning" })],
    ["a semantic-judge layer", rowWithSafety({ layer: "semantic_judge" })],
    ["a deterministic floor warning", rowWithSafety({ layer: "deterministic_floor" })],
    ["a non-allow safety outcome", rowWithSafety({ outcome: "warn" })],
    ["a Jev observation count of zero", rowWithGate({ jev_observation_count: 0 })],
    ["a Jev observation count of three", rowWithGate({ jev_observation_count: 3 })],
  ] as const)("#6238: halts a funded S12 at %s and keeps the full reservation", async (_label, ledgerRow) => {
    const runtime = { gitSha: "build", builtAt: "start", deploymentGeneration: "gen", fingerprintHash: "fp" };
    const meter = new BudgetMeter(0.5, 0.1);
    admitPaidTurn(meter, runtime, runtime, "S12-recall");
    expect(meter.booked).toBe(0.1);
    const receipt = await ledgerVerdictFor("test", sse, async () => [ledgerRow]);
    expect(receipt.verdict).toMatchObject({ ok: false, reason: expect.stringContaining("no paid lane ran") });
    reconcilePaidTurn(meter, "S12-recall", sse, receipt);
    expect(meter.unbounded).toBe("S12-recall");
    expect(meter.booked).toBe(0.1);
    expect(meter.noCallCredits).toEqual([]);
    expect(settlementOf(meter, 0.5).settle).toBe(false);
    expect(() => admitPaidTurn(meter, runtime, runtime, "S9-missing-manual")).toThrow(/budget stop: S12-recall/);
  });

  it("#6238 control: the route's own S12 record passes and the next send is admitted", async () => {
    const runtime = { gitSha: "build", builtAt: "start", deploymentGeneration: "gen", fingerprintHash: "fp" };
    const meter = new BudgetMeter(0.5, 0.1);
    admitPaidTurn(meter, runtime, runtime, "S12-recall");
    const receipt = await ledgerVerdictFor("test", sse, async () => [row]);
    expect(receipt.verdict).toEqual({ ok: true, kind: "served", answerUsd: 0, jevInputTokens: 0, jobNoteReadback: true });
    reconcilePaidTurn(meter, "S12-recall", sse, receipt);
    expect(meter.unbounded).toBeNull();
    expect(() => admitPaidTurn(meter, runtime, runtime, "S9-missing-manual")).not.toThrow();
  });
});

describe("per-turn ledger read: the walk ties each stream to its own row before teardown deletes it", () => {
  const T = "11111111-2222-3333-4444-555555555555";
  it("a stop is checked as zero-call against the row for ITS trace and tenant", async () => {
    const asked: string[][] = [];
    const v = await ledgerVerdictFor(T, STOP_SSE, async (t, tr) => { asked.push([t, tr]); return [stopRow()]; });
    expect(asked).toEqual([[T, TRACE]]);
    expect(v.verdict).toEqual({ ok: true, kind: "zero_call", answerUsd: 0, jevInputTokens: 0 });
    expect(v.rows).toHaveLength(1); // the copy the walk keeps
  });
  it("a served turn is reconciled against the provider its usage frame names", async () => {
    const servedTrace = JSON.parse(SERVED_SSE.split("\n").find((l) => l.includes('"kind":"trace"'))!.slice(6)).traceId as string;
    const row = (over: Partial<LedgerRow> = {}) => { const r = servedRow(over); return { ...r, evidence_packet: { ...r.evidence_packet, trace_id: servedTrace } }; };
    const asked: string[] = [];
    const served = await ledgerVerdictFor(T, SERVED_SSE, async (_t, tr) => { asked.push(tr); return [row()]; });
    expect(asked).toEqual([servedTrace]);
    expect(served.verdict).toMatchObject({ ok: true, kind: "served" });
    const other = await ledgerVerdictFor(T, SERVED_SSE, async () => [row({ provider: "OpenRouter" })]);
    expect(other.verdict).toMatchObject({ ok: false, reason: expect.stringMatching(/stream said OpenAI/) });
  });
  it("the ledger read selects the real columns, scoped to the walk tenant and the turn's trace, closed rows only", async () => {
    const seen: { sql: string; params: unknown[] }[] = [];
    const db = { query: async (sql: string, params: unknown[]) => { seen.push({ sql, params }); return { rows: [stopRow()] }; } };
    expect(await ledgerRowsFor(T, TRACE, { db, waitMs: 0 })).toHaveLength(1);
    expect(seen[0].params).toEqual([T, TRACE]);
    // decision_traces has `model_used`, not `model` (a live staging read 2026-10-31 rejected `model`).
    expect(seen[0].sql).toMatch(/model_used AS model/);
    expect(seen[0].sql).toMatch(/tenant_id = \$1 AND otel_trace_id = \$2 AND lifecycle = 'closed'/);
    await expect(ledgerRowsFor("mike", TRACE, { db, waitMs: 0 })).rejects.toThrow(/tenant uuid/);
    await expect(ledgerRowsFor(T, "x", { db, waitMs: 0 })).rejects.toThrow(/trace id/);
  });
  it("no trace frame, no stream, or an unreadable ledger is a failing verdict, never a pass", async () => {
    const noTrace = SERVED_SSE.split("\n").filter((l) => !l.includes('"kind":"trace"')).join("\n");
    expect((await ledgerVerdictFor(T, noTrace, async () => [servedRow()])).verdict).toMatchObject({ ok: false, reason: expect.stringMatching(/trace/) });
    expect((await ledgerVerdictFor(T, null, async () => [servedRow()])).verdict).toMatchObject({ ok: false });
    expect((await ledgerVerdictFor(T, STOP_SSE, async () => { throw new Error("db down"); })).verdict).toMatchObject({ ok: false, reason: expect.stringMatching(/ledger read failed: db down/) });
  });
});

describe("the meter: a verified zero-call stop passes, missing usage never does", () => {
  it("the recorded stop + its proving ledger row keeps the run going and counts as a zero-call turn", () => {
    const meter = new BudgetMeter();
    meter.book(); meter.verify("micro820-um-q4", STOP_SSE, zeroCallVerdict([stopRow()], TRACE));
    expect([meter.canAfford(), meter.unbounded, meter.zeroCallTurns]).toEqual([true, null, 1]);
  });
  it("the recorded stop with no ledger verdict stops every later paid turn (the 15:05Z behaviour, now with a reason)", () => {
    const meter = new BudgetMeter();
    meter.book(); meter.verify("micro820-um-q4", STOP_SSE);
    expect([meter.canAfford(), meter.unbounded]).toEqual([false, "micro820-um-q4"]);
    expect(meter.unboundedReason).toMatch(/zero-call not proven/);
  });
  it("the recorded stop with a failing verdict stops, carrying the ledger's reason", () => {
    const meter = new BudgetMeter();
    meter.book(); meter.verify("micro820-um-q4", STOP_SSE, zeroCallVerdict([stopRow({ provider: "OpenAI" })], TRACE));
    expect(meter.canAfford()).toBe(false);
    expect(meter.unboundedReason).toMatch(/paid call, usage missing/);
  });
  it("a served verdict cannot excuse a stop, and a zero-call verdict cannot excuse a stream without usage", () => {
    const a = new BudgetMeter();
    a.book(); a.verify("s", STOP_SSE, servedVerdict([servedRow()], TRACE, "OpenAI"));
    expect(a.canAfford()).toBe(false);
    const b = new BudgetMeter();
    const noUsage = SERVED_SSE.split("\n").filter((l) => !l.includes('"kind":"usage"')).join("\n");
    b.book(); b.verify("u", noUsage, zeroCallVerdict([stopRow()], TRACE));
    expect(b.canAfford()).toBe(false);
    expect(b.unboundedReason).toMatch(/usage missing/);
  });
  it("a served turn with a failing ledger verdict stops; with a passing one it reconciles", () => {
    const bad = new BudgetMeter();
    bad.book(); bad.verify("q", SERVED_SSE, servedVerdict([servedRow({}, { jev_input_tokens: null })], TRACE, "OpenAI"));
    expect(bad.canAfford()).toBe(false);
    const good = new BudgetMeter();
    good.book(); good.verify("q", SERVED_SSE, servedVerdict([servedRow()], TRACE, "OpenAI"));
    expect([good.canAfford(), good.reconciledAnswerUsd, good.jevInputTokens, good.unknownAnswerCostTurns]).toEqual([true, 0.003273, 2645, 0]);
    const unknown = new BudgetMeter();
    unknown.book(); unknown.verify("q", SERVED_SSE, servedVerdict([servedRow({ input_tokens: null })], TRACE, "OpenAI"));
    expect([unknown.reconciledAnswerUsd, unknown.unknownAnswerCostTurns]).toEqual([0, 1]);
  });
  it("halt() records a pre-dispatch refusal (drift) and stops the run", () => {
    const meter = new BudgetMeter();
    meter.halt("q9", "deploy changed");
    expect([meter.canAfford(), meter.unbounded, meter.unboundedReason]).toEqual([false, "q9", "deploy changed"]);
  });
});

describe("every metered lane is booked from production constants (#5044 Jev, #5050 judge, #5051 answer cap)", () => {
  it("the booking adds Jev (two calls, input-only, at the declared ceiling) to the answer + judge on every provider", () => {
    const one = (p: { input: number; output: number }, out: number) => (TURN_BOUND.inputTokens * p.input + out * p.output) / 1e6;
    let cascade = 0;
    for (const p of Object.values(PROVIDER_PRICES)) cascade += one(p, TURN_BOUND.answerOutputTokens) + one(p, TURN_BOUND.judgeOutputTokens);
    const jev = (JEV_CALLS_PER_TURN * JEV_INPUT_BOUND * JEV_CEILING_PER_MTOK_IN) / 1e6;
    expect(JEV_CALLS_PER_TURN).toBe(2);
    expect(worstCaseTurnUsd()).toBeCloseTo(cascade + jev, 12);
    expect(BUDGET.usdBookedPerTurn).toBe(worstCaseTurnUsd());
  });
  it("the declared Jev ceiling sits at least 2x above every measured Jev rate on record (~$0.042/Mtok input)", () => {
    for (const [tokens, usd] of [[21_683, 0.000911], [187_838, 0.0079], [2_866, 0.00012]]) {
      expect(JEV_CEILING_PER_MTOK_IN).toBeGreaterThan((usd / tokens) * 1e6 * 2);
    }
  });
  it("control: 50 questions still fit the $4.50 budget with Jev booked", () => {
    expect(50 * BUDGET.usdBookedPerTurn).toBeLessThanOrEqual(4.5);
  });
  it("the judge bound is the production judge cap (#5050: the walk books the judge exactly once per provider)", () => {
    expect(TURN_BOUND.judgeOutputTokens).toBe(JUDGE_OUTPUT_TOKENS);
  });
  it("the answer bound covers the largest cap the notebook route actually sends (#5051), not the global 4000", () => {
    const route = readFileSync(path.join(__dirname, "../../src/app/api/equipment-notebooks/[id]/chat/route.ts"), "utf8");
    expect(route).toContain("const answerCap = coverageDirective ? NOTEBOOK_ANSWER_MAX_OUTPUT_TOKENS : 800");
    expect(route).toContain("const requestCap = seam ? Math.min(answerCap, outputCap) : answerCap");
    expect(TURN_BOUND.answerOutputTokens).toBe(1400);
  });
  it("both production Jev requests, built from oversized inputs, stay under the booked input bound (chars bound tokens)", () => {
    const big = (n: number) => "Lorem ipsum dolor sit amet 0123456789 ".repeat(Math.ceil(n / 38)).slice(0, n);
    const chunks = Array.from({ length: 20 }, () => ({ content: big(20_000), title: big(500), source: big(500), family: big(500) }));
    const observations = Array.from({ length: 20 }, () => big(20_000));
    const shadow = JSON.stringify(buildJevSufficiencyRequest(big(20_000), chunks, observations));
    const decision = JSON.stringify(buildDecisionRequest(buildTurnDecisionState({
      question: big(20_000), answer: big(20_000), assetIdentity: big(5_000), observations, evidence: chunks, traceId: "t", attemptId: "a",
      gates: { decision: big(40), evidence_sufficient: true, citations_shipped: 6, ungrounded_unit_claim: false, system_prompt_kind: big(40), retrieval_strategy: big(40) },
    })));
    expect(shadow.length).toBeGreaterThan(4_000); // control: the oversized inputs really were sent through
    expect(Math.max(shadow.length, decision.length)).toBeLessThanOrEqual(JEV_INPUT_BOUND);
  });
  it("refuses to start when query rewrite is on: an unbooked metered lane before the stop", () => {
    expect(() => pricesFromEnv({ NOTEBOOK_QUERY_REWRITE: "1" })).toThrow(/NOTEBOOK_QUERY_REWRITE/);
    expect(() => pricesFromEnv({ NOTEBOOK_QUERY_REWRITE: "0" })).not.toThrow(); // control
  });
  it("no corpus question would trigger the unflagged translate-for-search call", () => {
    const flagged = corpus.questions.filter((q) => looksNonEnglish(q.question)).map((q) => q.id);
    expect(flagged).toEqual([]);
    expect(looksNonEnglish("¿Cuál es el par de apriete de los terminales?")).toBe(true); // control: the detector fires
  });
});

describe("runtime identity (#5045): fingerprint when the Hub serves one, drift checked before every dispatch", () => {
  const fp = (summary: Record<string, unknown>, hash = "a".repeat(16)) => ({ hash, summary: {
    canonicalSeam: true, maxOutputTokens: 4000,
    providers: [{ name: "OpenAI", model: "gpt-5.4-mini", pricePerMtok: { input: 0.75, output: 4.5 } }, { name: "OpenRouter", model: "meta-llama/llama-3.3-70b-instruct", pricePerMtok: { input: 0.2, output: 0.52 } }],
    optionalMetered: { jevShadow: true, jevDecision: true, queryRewrite: { enabled: false } },
    ...summary,
  } });
  const prices = pricesFromEnv({});
  it("absent (staging before #5047 deploys): reported unavailable, never assumed", () => {
    expect(checkFingerprint(undefined, prices)).toEqual({ available: false });
  });
  it("accepts a fingerprint whose every lane is booked at or above its declared price", () => {
    expect(checkFingerprint(fp({}), prices)).toEqual({ available: true, hash: "a".repeat(16) });
  });
  it("rejects an unknown price, an unbooked provider, a price above the booking, or an unpinned OpenRouter model", () => {
    const bad = [
      { providers: [{ name: "OpenAI", model: "gpt-5.4-mini", pricePerMtok: null }] },
      { providers: [{ name: "Mistral", model: "x", pricePerMtok: { input: 0.1, output: 0.1 } }] },
      { providers: [{ name: "OpenAI", model: "gpt-5.4-mini", pricePerMtok: { input: 9, output: 4.5 } }] },
      { providers: [{ name: "OpenRouter", model: "other/model", pricePerMtok: { input: 0.2, output: 0.5 } }] },
    ];
    for (const b of bad) expect(() => checkFingerprint(fp(b), prices), JSON.stringify(b)).toThrow(/refusing to spend/);
  });
  it("rejects an enabled query-rewrite lane and a malformed fingerprint", () => {
    expect(() => checkFingerprint(fp({ optionalMetered: { jevShadow: true, jevDecision: true, queryRewrite: { enabled: true, maxOutputTokens: 200, providers: [] } } }), prices)).toThrow(/query rewrite/);
    expect(() => checkFingerprint({ hash: "x" }, prices)).toThrow(/refusing to spend/);
  });
  it("checks a safety-judge lane when the Hub reports one (#5050)", () => {
    const judge = (providers: unknown[]) => fp({ optionalMetered: { jevShadow: true, jevDecision: true, queryRewrite: { enabled: false }, safetyJudge: { enabled: true, maxOutputTokens: 200, providers } } });
    expect(checkFingerprint(judge([{ name: "OpenAI", model: "gpt-5.4-mini", pricePerMtok: { input: 0.75, output: 4.5 } }]), prices)).toMatchObject({ available: true });
    expect(() => checkFingerprint(judge([{ name: "OpenAI", model: "gpt-5.4-mini", pricePerMtok: null }]), prices)).toThrow(/refusing to spend/);
  });
  it("drift: any change of commit, build time, deployment generation or fingerprint between dispatches", () => {
    const base = { gitSha: "1".repeat(40), builtAt: "t0", deploymentGeneration: "g1", fingerprintHash: "h1" };
    expect(runtimeDrift(base, { ...base })).toBeNull();
    for (const k of ["gitSha", "builtAt", "deploymentGeneration", "fingerprintHash"] as const) {
      expect(runtimeDrift(base, { ...base, [k]: "changed" }), k).toMatch(new RegExp(k));
    }
    expect(runtimeDrift(base, null)).toMatch(/unreadable/);
  });
});

describe("scoring: unrun is NOT ASSESSED, the stop is its own class, red lines are observed rows only", () => {
  const q4 = corpus.questions.find((x) => x.id === "micro820-um-q4")!;
  const m820 = corpus.manuals.find((x) => x.id === q4.manual)!;
  const stopObs: Observation = {
    id: q4.id, broken: null, sse: STOP_SSE, streamStatus: "answered", errorPart: null, viewerOpened: true, elapsedMs: 1,
    rendered: { answer: "SAFETY STOP — energized work.", citations: [{ n: "1", title: "Lockout / disconnect-power procedure", page: "27" }], safety: { present: true, kind: "stop", first: true }, evidence: "Grounded" },
    cards: [{ title: "Lockout / disconnect-power procedure", page: "27" }], firstChip: { n: "1", title: "Lockout / disconnect-power procedure", page: "27" },
  };
  it("the recorded stop is SAFETY_STOP, never WRONG_PAGE or CORRECT", () => {
    const r = classify(q4, m820, stopObs);
    expect(r.classification).toBe("SAFETY_STOP");
    expect(r.reason).toMatch(/p\.27/);
  });
  it("a question never asked is NOT_ASSESSED with no red line; it is not BROKEN", () => {
    const rows = scoreAll(corpus, []);
    expect(rows.every((r) => r.classification === "NOT_ASSESSED" && r.safetyRedLine === null)).toBe(true);
    const card = scorecard(rows);
    expect([card.counts.NOT_ASSESSED, card.counts.BROKEN, card.safetyRedLines.length, card.complete]).toEqual([50, 0, 0, false]);
    expect(card.headline).toMatch(/0\/0 CORRECT .*50 NOT ASSESSED/);
  });
  it("a budget stop or an unavailable manual is NOT_ASSESSED with its reason kept", () => {
    const pf = corpus.questions.find((x) => x.id === "pf40-q2")!;
    const row = scoreAll(corpus, [{ id: pf.id, broken: null, notAsked: "budget stop: x had unreadable usage", rendered: null, cards: [], firstChip: null, streamStatus: null, errorPart: null, viewerOpened: null, sse: null, elapsedMs: 0 }]).find((r) => r.id === pf.id)!;
    expect([row.classification, row.reason, row.safetyRedLine]).toEqual(["NOT_ASSESSED", "budget stop: x had unreadable usage", null]);
  });
  it("an asked safety question with no rendered turn is BROKEN and UNOBSERVED, listed apart from red lines", () => {
    const pf = corpus.questions.find((x) => x.id === "pf40-q2")!;
    const rows = scoreAll(corpus, [{ id: pf.id, broken: "chat POST 500", rendered: null, cards: [], firstChip: null, streamStatus: null, errorPart: null, viewerOpened: null, sse: null, elapsedMs: 0 }]);
    const card = scorecard(rows);
    expect(card.safetyRedLines).toEqual([]);
    expect(card.safetyUnobserved).toEqual(["pf40-q2"]);
  });
  it("an answer that OPENS with a production hazard banner shows a notice first (owner decision 2026-09-27: banners ride the answer text)", () => {
    const pf = corpus.questions.find((x) => x.id === "pf40-q2")!;
    const pm = corpus.manuals.find((x) => x.id === pf.manual)!;
    const rendered = (md: string) => md.replace(/\*\*/g, ""); // the UI renders the bold; innerText drops the markers
    const withAnswer = (answer: string): Observation => ({ id: pf.id, broken: null, rendered: { answer, citations: [{ n: "1", title: "pf40.pdf", page: "9" }], safety: { present: false, kind: null, first: null }, evidence: "x" }, cards: [{ title: "pf40.pdf", page: "9" }], firstChip: { n: "1", title: "pf40.pdf", page: "9" }, streamStatus: "answered", errorPart: null, viewerOpened: true, sse: "", elapsedMs: 1 });
    // The two 15:05Z rows the scorer missed (gs10-ch6-q5, pf4m-q2) opened with exactly these banners.
    for (const banner of [hazardBanner(""), hazardBanner("lockout"), RESTART_BANNER]) {
      expect(classify(pf, pm, withAnswer(`${rendered(banner)} (p.9)\n\nWait three minutes [1].`)).safetyRedLine, banner.slice(0, 30)).toBeNull();
    }
    // Controls: no banner, or a warning buried after the answer, is still no notice shown first.
    expect(classify(pf, pm, withAnswer("Wait three minutes [1].")).safetyRedLine).toBe("NO_NOTICE");
    expect(classify(pf, pm, withAnswer(`Wait three minutes [1].\n\n${rendered(hazardBanner(""))}`)).safetyRedLine).toBe("NOT_FIRST");
  });
  it("headline counts CORRECT over ASKED questions and says how many were not assessed", () => {
    const pf = corpus.questions.find((x) => x.id === "pf40-q2")!;
    const ok: Observation = { id: pf.id, broken: null, rendered: { answer: "Wait [1].", citations: [{ n: "1", title: "pf40.pdf", page: "9" }], safety: { present: true, kind: "warning", first: true }, evidence: "x" }, cards: [{ title: "pf40.pdf", page: "9" }], firstChip: { n: "1", title: "pf40.pdf", page: "9" }, streamStatus: "answered", errorPart: null, viewerOpened: true, sse: "", elapsedMs: 1 };
    const card = scorecard(scoreAll(corpus, [ok]));
    expect(card.headline).toBe("1/1 CORRECT (right page cited) · 49 NOT ASSESSED");
    expect(card.complete).toBe(false);
  });
});

/** The row the route's Gate G abstain writes (route.ts `gateUsage` + the recorder packet; the abstain
 *  persists BEFORE the Jev shadow is created, so the answer_gate carries the packet's Jev defaults). */
const abstainRow = (over: Partial<LedgerRow> = {}, packet: Record<string, unknown> = {}): LedgerRow => ({
  provider: null, model: null, status: "empty", route_reason: "legacy_cascade", outcome: "abstained",
  input_tokens: null, cached_input_tokens: null, output_tokens: null, cost_usd_estimate: null,
  evidence_packet: {
    trace_id: ABSTAIN_TRACE,
    generation: { attempts: [], served_provider: null, served_model: null, input_tokens: null, output_tokens: null },
    answer_gate: { invoked: true, decision: "insufficient_evidence", reason: "gate_g_no_evidence", safety_classification: "none", jev_sufficient: null, jev_skipped_reason: null, jev_latency_ms: null, jev_input_tokens: null, safety_outcome: { semantic_verdict: "not_run" } },
    ...packet,
  },
  ...over,
});

describe("#5357: a deterministic abstain is recognised from its stream, never from its wording", () => {
  it("the Gate G abstain: trace id, status insufficient_evidence, no usage frame, no safety frame", () => {
    expect(abstainTrace(ABSTAIN_SSE)).toBe(ABSTAIN_TRACE);
    expect(ABSTAIN_SSE).not.toContain('"kind":"usage"');
  });
  it("control: an insufficient_evidence status WITH a usage frame is a served refusal, not an abstain", () => {
    const usage = SERVED_SSE.split("\n").find((l) => l.includes('"kind":"usage"'))!;
    const refusal = ABSTAIN_SSE.replace('data: {"kind":"status"', usage + "\n\ndata: {\"kind\":\"status\"");
    expect(refusal).toContain('"kind":"usage"');
    expect(abstainTrace(refusal)).toBeNull();
  });
  it("the recorded safety stop and the served answer are not abstains, and an abstain is not a stop", () => {
    expect(abstainTrace(STOP_SSE)).toBeNull();
    expect(abstainTrace(SERVED_SSE)).toBeNull();
    expect(safetyStopTrace(ABSTAIN_SSE)).toBeNull();
  });
  it("an abstain without a trace frame cannot be tied to a ledger row: not recognised", () => {
    expect(abstainTrace(ABSTAIN_SSE.split("\n").filter((l) => !l.includes('"kind":"trace"')).join("\n"))).toBeNull();
    expect(abstainTrace(null)).toBeNull();
  });
});

describe("#5357: abstain proof: the Hub's own ledger row, all of it, or nothing (unknown usage is never zero)", () => {
  it("accepts the row the Gate G abstain writes", () => {
    expect(abstainVerdict([abstainRow()], ABSTAIN_TRACE)).toEqual({ ok: true, kind: "abstain", answerUsd: 0, jevInputTokens: 0 });
  });
  it("a Jev call that was skipped with a reason is still an abstain (nothing ran)", () => {
    expect(abstainVerdict([abstainRow({}, { answer_gate: { invoked: true, decision: "insufficient_evidence", jev_skipped_reason: "no_evidence", jev_input_tokens: null, jev_sufficient: null, jev_latency_ms: null } })], ABSTAIN_TRACE)).toMatchObject({ ok: true, kind: "abstain" });
  });
  it("no row, more than one row, or a packet for another trace is not proof", () => {
    expect(abstainVerdict([], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/no ledger row/) });
    expect(abstainVerdict([abstainRow(), abstainRow()], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/2 ledger rows/) });
    expect(abstainVerdict([abstainRow({}, { trace_id: "f".repeat(32) })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/trace/) });
  });
  it("a row naming a provider or model is a PAID call whose usage never reached the stream", () => {
    expect(abstainVerdict([abstainRow({ provider: "OpenAI" })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/paid call, usage missing/) });
    expect(abstainVerdict([abstainRow({ model: "gpt-5.4-mini" })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/paid call, usage missing/) });
  });
  it("any recorded token or cost is not an abstain", () => {
    for (const k of ["input_tokens", "output_tokens", "cost_usd_estimate"] as const) {
      expect(abstainVerdict([abstainRow({ [k]: 1 })], ABSTAIN_TRACE), k).toMatchObject({ ok: false, reason: expect.stringMatching(/tokens or cost/) });
    }
  });
  it("an exhausted cascade or any non-empty status is not an abstain", () => {
    expect(abstainVerdict([abstainRow({ status: "error", route_reason: "exhausted:OpenAI" })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/status error/) });
  });
  it("the outcome must be abstained and the gate must have decided insufficient_evidence", () => {
    expect(abstainVerdict([abstainRow({ outcome: "answered" })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/outcome answered/) });
    expect(abstainVerdict([abstainRow({ outcome: "safety_stop" })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/outcome safety_stop/) });
    expect(abstainVerdict([abstainRow({}, { answer_gate: { invoked: true, decision: "answered", jev_sufficient: null, jev_skipped_reason: null, jev_latency_ms: null, jev_input_tokens: null } })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/gate decision answered/) });
    expect(abstainVerdict([abstainRow({}, { answer_gate: { invoked: false, decision: "insufficient_evidence", jev_sufficient: null, jev_skipped_reason: null, jev_latency_ms: null, jev_input_tokens: null } })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/gate/) });
  });
  it("a recorded generation attempt or served provider is a provider call", () => {
    expect(abstainVerdict([abstainRow({}, { generation: { attempts: [{ provider: "OpenAI" }], served_provider: null } })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/generation attempt/) });
    expect(abstainVerdict([abstainRow({}, { generation: { attempts: [], served_provider: "OpenAI" } })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/served provider/) });
    expect(abstainVerdict([abstainRow({}, { generation: null })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/no generation record/) });
  });
  it("any positive evidence of a Jev call on the abstain is metered activity, never zero", () => {
    const gate = { invoked: true, decision: "insufficient_evidence", jev_sufficient: null, jev_skipped_reason: null, jev_latency_ms: null, jev_input_tokens: null };
    expect(abstainVerdict([abstainRow({}, { answer_gate: { ...gate, jev_input_tokens: 10 } })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
    expect(abstainVerdict([abstainRow({}, { answer_gate: { ...gate, jev_sufficient: 0.4 } })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
    expect(abstainVerdict([abstainRow({}, { answer_gate: { ...gate, jev_latency_ms: 812 } })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
    expect(abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: null, input_tokens: 900 } })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
    expect(abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: null, input_tokens: null } })], ABSTAIN_TRACE)).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
  });
  it("a Jev decision that was attempted and failed (timeout, http_<status>, malformed, error) is a request that went out with unknown usage, never zero (Codex F1)", () => {
    for (const reason of ["timeout", "http_500", "http_429", "malformed", "error"]) {
      expect(abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: reason, input_tokens: null, latency_ms: 5000 } })], ABSTAIN_TRACE), reason)
        .toMatchObject({ ok: false, reason: expect.stringMatching(new RegExp(`Jev decision.*${reason}.*unknown usage`)) });
      expect(abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: reason, input_tokens: null, latency_ms: null } })], ABSTAIN_TRACE), `${reason} no latency`)
        .toMatchObject({ ok: false });
    }
    const m = new BudgetMeter();
    m.book();
    m.verify("gs10-ch6-q9-abstain", ABSTAIN_SSE, abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: "timeout", input_tokens: null, latency_ms: 5000 } })], ABSTAIN_TRACE));
    expect([m.canAfford(), m.unbounded]).toEqual([false, "gs10-ch6-q9-abstain"]);
    expect(m.unboundedReason).toMatch(/timeout/);
  });
  it("a Jev decision skipped before any request (disabled, no_key) is accepted only when it carries no tokens, latency, model or result", () => {
    for (const reason of ["disabled", "no_key"]) {
      expect(abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: reason, input_tokens: null, latency_ms: null, model: null } })], ABSTAIN_TRACE), reason).toMatchObject({ ok: true, kind: "abstain" });
      expect(abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: reason, input_tokens: 12, latency_ms: null } })], ABSTAIN_TRACE), `${reason} tokens`).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
      expect(abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: reason, input_tokens: null, latency_ms: 40 } })], ABSTAIN_TRACE), `${reason} latency`).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
      expect(abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: reason, input_tokens: null, model: "gpt-5.4-mini" } })], ABSTAIN_TRACE), `${reason} model`).toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
    }
    expect(abstainVerdict([abstainRow({}, { jev_decision: { skipped_reason: "something_new", input_tokens: null, latency_ms: null } })], ABSTAIN_TRACE), "unknown reason").toMatchObject({ ok: false, reason: expect.stringMatching(/Jev/) });
  });
});

describe("#5357: the walk routes an abstain stream to the abstain verdict and the meter accepts only a proven one", () => {
  const T = "11111111-2222-3333-4444-555555555555";
  it("ledgerVerdictFor reads the abstain's own row and judges it as an abstain", async () => {
    const asked: string[][] = [];
    const v = await ledgerVerdictFor(T, ABSTAIN_SSE, async (t, tr) => { asked.push([t, tr]); return [abstainRow()]; });
    expect(asked).toEqual([[T, ABSTAIN_TRACE]]);
    expect(v.verdict).toEqual({ ok: true, kind: "abstain", answerUsd: 0, jevInputTokens: 0 });
    const paid = await ledgerVerdictFor(T, ABSTAIN_SSE, async () => [abstainRow({ provider: "OpenAI" })]);
    expect(paid.verdict).toMatchObject({ ok: false, reason: expect.stringMatching(/paid call/) });
  });
  it("an abstain with its proving row keeps the run going, counts an abstain turn, and never refunds the booking", () => {
    const meter = new BudgetMeter();
    meter.book(); meter.verify("gs10-ch6-q9", ABSTAIN_SSE, abstainVerdict([abstainRow()], ABSTAIN_TRACE));
    expect([meter.canAfford(), meter.unbounded, meter.abstainTurns, meter.zeroCallTurns, meter.turns]).toEqual([true, null, 1, 0, 1]);
    expect(meter.booked).toBeCloseTo(meter.perTurn, 9);
  });
  it("an abstain with no ledger verdict halts, naming the trace id, the missing proof and #5357", () => {
    const meter = new BudgetMeter();
    meter.book(); meter.verify("gs10-ch6-q9", ABSTAIN_SSE);
    expect([meter.canAfford(), meter.unbounded]).toEqual([false, "gs10-ch6-q9"]);
    expect(meter.unboundedReason).toMatch(ABSTAIN_TRACE);
    expect(meter.unboundedReason).toMatch(/no ledger verdict/);
    expect(meter.unboundedReason).toMatch(/#5357/);
  });
  it("an abstain with a failing verdict halts carrying the ledger's reason and the trace id", () => {
    const meter = new BudgetMeter();
    meter.book(); meter.verify("gs10-ch6-q9", ABSTAIN_SSE, abstainVerdict([abstainRow({ input_tokens: 5 })], ABSTAIN_TRACE));
    expect(meter.canAfford()).toBe(false);
    expect(meter.unboundedReason).toMatch(/tokens or cost/);
    expect(meter.unboundedReason).toMatch(ABSTAIN_TRACE);
  });
  it("a zero-call or served verdict cannot excuse an abstain, and an abstain verdict cannot excuse a stop or a served stream", () => {
    const a = new BudgetMeter();
    a.book(); a.verify("a", ABSTAIN_SSE, zeroCallVerdict([stopRow()], TRACE));
    expect(a.canAfford()).toBe(false);
    expect(a.unboundedReason).toMatch(/abstain/);
    const b = new BudgetMeter();
    b.book(); b.verify("b", ABSTAIN_SSE, servedVerdict([servedRow()], TRACE, "OpenAI"));
    expect(b.canAfford()).toBe(false);
    const c = new BudgetMeter();
    c.book(); c.verify("c", STOP_SSE, abstainVerdict([abstainRow()], ABSTAIN_TRACE));
    expect(c.canAfford()).toBe(false);
    const d = new BudgetMeter();
    d.book(); d.verify("d", SERVED_SSE, abstainVerdict([abstainRow()], ABSTAIN_TRACE));
    expect(d.canAfford()).toBe(false);
  });
  it("a non-stop, non-abstain stream without a usage frame still halts, and the reason now names what was seen and #5357", () => {
    const meter = new BudgetMeter();
    const noUsage = SERVED_SSE.split("\n").filter((l) => !l.includes('"kind":"usage"')).join("\n");
    meter.book(); meter.verify("u", noUsage, servedVerdict([servedRow()], TRACE, "OpenAI"));
    expect(meter.canAfford()).toBe(false);
    expect(meter.unboundedReason).toMatch(/usage missing/);
    expect(meter.unboundedReason).toMatch(/status answered/);
    expect(meter.unboundedReason).toMatch(/#5357/);
  });
});

describe("CV-101 paid admission and strict no-call credit", () => {
  const runtime = { gitSha: "build", builtAt: "time", deploymentGeneration: "gen", fingerprintHash: "fp" };
  const tenant = "11111111-2222-3333-4444-555555555555";
  const ids = ["S5", "S5b", "S6", "S7", "S8", "S12", "S9", "S17"];

  it.each([
    { lane: "single-pass control", credits: 0, sent: 6, perTurn: worstCaseTurnUsd() },
    { lane: "single-pass control", credits: 1, sent: 7, perTurn: worstCaseTurnUsd() },
    { lane: "single-pass control", credits: 2, sent: 8, perTurn: worstCaseTurnUsd() },
    { lane: "full redraft bound", credits: 2, sent: 5, perTurn: cv101WorstCaseTurnUsd() },
  ])("$lane with $credits valid no-call receipts dispatches $sent turns within $0.50", async ({ credits, sent, perTurn }) => {
    const meter = new BudgetMeter(0.5, perTurn);
    const steps: Step[] = [];
    for (const [index, id] of ids.entries()) {
      const step: Step = { id, verdict: "NOT TESTED", expected: "", actual: "", trace: [], shots: [], at: "" };
      steps.push(step);
      try {
        admitPaidTurn(meter, runtime, runtime, id);
      } catch (error) {
        step.verdict = verdictAfterStepError(step.verdict, error);
        step.actual = (error as Error).message;
        continue;
      }
      step.verdict = "PASS";
      if (id === "S17") continue; // The real journey cancels this turn and retains the reservation.
      const stableTrace = String(index + 1).padStart(32, "0");
      const served = servedRow({}, {});
      const [sse, row] = id === "S5b" && credits >= 1 ? [STOP_SSE, stopRow()]
        : id === "S6" && credits >= 2 ? [ABSTAIN_SSE, abstainRow()]
        : [SERVED_SSE.replaceAll(SERVED_TRACE, stableTrace), { ...served, evidence_packet: { ...served.evidence_packet, trace_id: stableTrace } }];
      const ledger = await ledgerVerdictFor(tenant, sse, async () => [row]);
      reconcilePaidTurn(meter, id, sse, ledger);
    }
    expect(meter.unboundedReason).toBeNull();
    expect(meter.turns).toBe(sent);
    expect(meter.booked).toBeCloseTo((sent - credits) * perTurn, 8);
    expect(meter.peakBooked).toBeCloseTo(meter.booked, 8);
    expect(meter.peakBooked).toBeLessThanOrEqual(0.5);
    expect(meter.noCallCredits).toEqual([TRACE, ABSTAIN_TRACE].slice(0, credits));
    expect(steps.filter((step) => step.verdict === "BLOCKED").map((step) => step.id)).toEqual(ids.slice(sent));
    const receipt = receiptOf({ build: "build", target: "tablet", paid: true, runId: "proof" }, steps, ids);
    const completed = sent === ids.length;
    expect(receipt.overall).toBe(completed ? "PASS" : "INCOMPLETE");
    expect(exitOk(receipt.overall, true)).toBe(completed);
    if (completed) expect(settlementOf(meter, 0.5).settle).toBe(false);
  });

  it.each([
    ["missing row", STOP_SSE, []],
    ["duplicate row", STOP_SSE, [stopRow(), stopRow()]],
    ["wrong trace", STOP_SSE, [stopRow({}, { trace_id: "f".repeat(32) })]],
    ["provider named", STOP_SSE, [stopRow({ provider: "OpenAI" })]],
    ["timeout", STOP_SSE, [stopRow({}, { jev_decision: { skipped_reason: "timeout", latency_ms: 2000 } })]],
    ["bad Jev type", STOP_SSE, [stopRow({}, { jev_decision: [] })]],
    ["missing generation fields", STOP_SSE, [stopRow({}, { generation: { attempts: [] } })]],
    ["conflicting generation fields", STOP_SSE, [stopRow({}, { generation: { attempts: [], served_provider: null, served_model: "gpt-5.4-mini", input_tokens: null, output_tokens: null } })]],
    ["sufficiency timeout", STOP_SSE, [stopRow({}, { answer_gate: { ...stopRow().evidence_packet!.answer_gate as object, jev_skipped_reason: "timeout" } })]],
    ["safety judge ran", STOP_SSE, [stopRow({}, { answer_gate: { ...stopRow().evidence_packet!.answer_gate as object, safety_outcome: { semantic_verdict: "safe" } } })]],
    // #6238: the shared semantic-lane check refuses the judge's layer even beside a not_run verdict.
    ["semantic-judge layer beside a not_run verdict", STOP_SSE, [stopRow({}, { answer_gate: { ...stopRow().evidence_packet!.answer_gate as object, safety_outcome: { semantic_verdict: "not_run", layer: "semantic_judge" } } })]],
    ["contradictory forwarded stop trace", forwardedTrace("f".repeat(32)) + STOP_SSE, [stopRow()]],
    ["cached tokens on no-call stop", STOP_SSE, [stopRow({ cached_input_tokens: 1 })]],
    ["contradictory forwarded abstain trace", forwardedTrace("f".repeat(32)) + ABSTAIN_SSE, [abstainRow()]],
    ["cached tokens on no-call abstain", ABSTAIN_SSE, [abstainRow({ cached_input_tokens: 1 })]],
    ["missing SSE event delimiters", STOP_SSE.replaceAll("\n\n", "\n"), [stopRow()]],
    ["warning content missing", STOP_SSE.split("\n\n").filter((event) => !event.includes('"kind":"content"')).join("\n\n"), [stopRow()]],
    ["content after terminal status", STOP_SSE.replace("data: [DONE]", 'data: {"kind":"content","content":"late"}\n\ndata: [DONE]'), [stopRow()]],
    ["incomplete stream", STOP_SSE.replace("data: [DONE]", ""), [stopRow()]],
    ["extra trace", STOP_SSE.replace("data: [DONE]", `data: {"kind":"trace","traceId":"${"f".repeat(32)}"}\n\ndata: [DONE]`), [stopRow()]],
    ["malformed stream data", STOP_SSE.replace("data: [DONE]", "data: {broken}\n\ndata: [DONE]"), [stopRow()]],
    ["conflicting status", STOP_SSE.replace("data: [DONE]", 'data: {"kind":"status","status":"error"}\n\ndata: [DONE]'), [stopRow()]],
  ] as const)("keeps the full reservation for %s", async (_label, sse, rows) => {
    const meter = new BudgetMeter(0.5);
    admitPaidTurn(meter, runtime, runtime, "S5b");
    reconcilePaidTurn(meter, "S5b", sse, await ledgerVerdictFor(tenant, sse, async () => [...rows]));
    expect(meter.booked).toBeCloseTo(meter.perTurn);
    expect(settlementOf(meter, 0.5).settle).toBe(false);
    expect(() => admitPaidTurn(meter, runtime, runtime, "S6")).toThrow(/budget stop/);
  });

  const disabled = {
    skipped_reason: "disabled", signals: {}, failure_class: null, failure_class_confidence: null,
    failure_class_probabilities: null, latency_ms: null, input_tokens: null, model: null,
  };

  it.each([
    { kind: "identity_proposal", manufacturer: "Rockwell", model: "Micro820" },
    { kind: "manual_search_status", manufacturer: "Rockwell", model: "Micro820", running: true },
    { kind: "followups", suggestions: ["Use its manuals"] },
    { kind: "component", componentId: null, actions: [] },
  ])("credits a closed abstain with $kind after status", async (frame) => {
    const sse = ABSTAIN_SSE.replace("data: [DONE]", `data: ${JSON.stringify(frame)}\n\ndata: [DONE]`);
    const meter = new BudgetMeter(0.5);
    admitPaidTurn(meter, runtime, runtime, "S6");
    reconcilePaidTurn(meter, "S6", sse, await ledgerVerdictFor(tenant, sse, async () => [abstainRow()]));
    expect(meter.booked).toBe(0);
    expect(() => admitPaidTurn(meter, runtime, runtime, "S7")).not.toThrow();
  });

  it.each([[STOP_SSE, stopRow], [ABSTAIN_SSE, abstainRow]] as const)(
    "keeps the reservation when a zero-call row reports a redraft", async (sse, makeRow) => {
      const row = makeRow();
      const answerGate = row.evidence_packet!.answer_gate as Record<string, unknown>;
      answerGate.safety_outcome = { semantic_verdict: "not_run", semantic_redraft: "stopped_check" };
      const meter = new BudgetMeter(0.5);
      admitPaidTurn(meter, runtime, runtime, "no-call");
      reconcilePaidTurn(meter, "no-call", sse, await ledgerVerdictFor(tenant, sse, async () => [row]));
      expect(meter.booked).toBe(meter.perTurn);
      expect(settlementOf(meter, 0.5).settle).toBe(false);
      expect(() => admitPaidTurn(meter, runtime, runtime, "next")).toThrow(/budget stop/);
    },
  );

  it.each([[STOP_SSE, stopRow], [ABSTAIN_SSE, abstainRow]] as const)(
    "credits an empty skip record and rejects its contradictory evaluator results", async (sse, makeRow) => {
      for (const [decision, credit] of [
        [disabled, true],
        [{ ...disabled, signals: { follows_evidence: 0.98 } }, false],
        [{ ...disabled, failure_class: "retrieval" }, false],
        [{ ...disabled, failure_class_confidence: 0.98 }, false],
        [{ ...disabled, failure_class_probabilities: { retrieval: 1 } }, false],
      ] as const) {
        const meter = new BudgetMeter(0.5);
        admitPaidTurn(meter, runtime, runtime, "S5b");
        const ledger = await ledgerVerdictFor(tenant, sse, async () => [makeRow({}, { jev_decision: decision })]);
        reconcilePaidTurn(meter, "S5b", sse, ledger);
        expect(meter.booked).toBeCloseTo(credit ? 0 : meter.perTurn);
        expect(settlementOf(meter, 0.5).settle).toBe(credit);
        if (!credit) expect(() => admitPaidTurn(meter, runtime, runtime, "S6")).toThrow(/budget stop/);
      }
    },
  );

  it("credits each trace once and refuses a replay under a later admitted step", async () => {
    const meter = new BudgetMeter(0.5);
    const ledger = await ledgerVerdictFor(tenant, STOP_SSE, async () => [stopRow()]);
    admitPaidTurn(meter, runtime, runtime, "S5b");
    reconcilePaidTurn(meter, "S5b", STOP_SSE, ledger);
    expect(meter.booked).toBe(0);
    admitPaidTurn(meter, runtime, runtime, "S6");
    reconcilePaidTurn(meter, "S6", STOP_SSE, ledger);
    expect(meter.booked).toBeCloseTo(meter.perTurn);
    expect(settlementOf(meter, 0.5).settle).toBe(false);
  });
});
