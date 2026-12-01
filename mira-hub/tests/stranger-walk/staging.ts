/**
 * Stranger Walk plumbing (#4460): the staging-only guard, the paid-inference
 * budget, the deploy identity, the corpus PDFs, and tenant teardown.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { JOB_NOTE_TRACE_REASON } from "../../src/capabilities/living-sheet/job-note-readback";
import { REDRAFT_CLASSES, redraftInstruction } from "../../src/capabilities/semantic-redraft";
import { CV101_JEV_BOOK } from "../../src/capabilities/cv101-frozen-spend";
import { NOTEBOOK_ANSWER_MAX_OUTPUT_TOKENS } from "../../src/lib/inference/runtime-identity";
import { OPENROUTER_TEXT_MODEL, OPENROUTER_TEXT_PRICE_CEILING } from "../../src/lib/inference/canonical-cascade";
import { closedAnswerFrames, closedTraceId, readCapturedHubStream } from "./stream-decode";
import { abstainTrace, jobNoteReadbackStream, safetyStopTrace, streamStatus, type Manual } from "./score";

/** The ONLY base this walk may touch (same guard as retrieval-acceptance.yml). */
export const STAGING = "https://app-staging.factorylm.com";

export function stagingBase(): string {
  const base = (process.env.STRANGER_WALK_BASE ?? STAGING).replace(/\/+$/, "");
  if (base !== STAGING) throw new Error(`stranger walk runs against staging only (got ${base})`);
  return base;
}

/**
 * Hard $ budget, declared up front (zero-token rule: paid inference here is validation, never
 * debugging). Every dispatched turn BOOKS its worst case — every call it could cause, at the repo's
 * own declared prices — before it is sent, and a turn is dispatched only if that booking still fits
 * the budget. Nothing is released afterwards, because some calls (a timed-out attempt the Hub
 * retried on the next provider, the safety judge) never reach the client's stream. So the recorded
 * spend bounds the true spend as long as the deployed Hub bills at the prices read here. A Doppler
 * change without a Hub redeploy breaks that: an owner-accepted residual risk, fixed by #4507.
 *
 * Worst case of one turn, from production constants:
 *  - answer: every cascade provider may attempt it in full — ≤ TURN_BOUND.inputTokens in and
 *    ≤ 1400 out (`requestCap` in api/equipment-notebooks/[id]/chat/route.ts);
 *  - safety judge: every provider may attempt it — same input bound, ≤ 200 out
 *    (`max_completion_tokens 200`, src/capabilities/answer-safety-check.ts).
 * Input bound: static system prompt + ≤ 6 chunks of ≤ 1200 chars (`manual-rag.ts`) + no history
 * (every question is a fresh chat) — ~3.2k tokens observed over 50 turns; 8k declared (2.5×), and
 * a turn that shows more stops every later paid turn.
 * Prices ($/Mtok): gpt-5.4-mini from tools/review_router/prices.json; Groq / Cerebras / Together are
 * the list price of the ONE fixed model each cascade entry names (`PRICE_PER_MTOK` in
 * src/lib/inference/canonical-cascade.ts; Cerebras included though archived). OpenRouter is NOT
 * booked at that table's 0.20/0.52 — the cascade itself says that number is an estimate (it picks
 * among hosts per request). It is booked at `OPENROUTER_CEILING`, and `assertOpenRouterCeiling`
 * checks the live per-host catalog against that ceiling before the first paid request.
 *
 * FAILS CLOSED: a turn whose final usage is unreadable, breaks the declared bound, or was served
 * by a provider/model this table does not price stops every later paid turn — the booking assumed
 * a bound that no longer holds.
 */
/** The one OpenRouter model the deployed cascade requests (`OPENROUTER_TEXT_MODEL`, canonical-cascade.ts). */
export const OPENROUTER_PINNED_MODEL = OPENROUTER_TEXT_MODEL;
/**
 * $/Mtok booked for OpenRouter: a declared ceiling over every host that can serve the pinned model,
 * not the cascade's estimate. 2026-10-31 catalog max was 0.72 in / 2.253 out (Cloudflare fp8) across
 * 10 hosts. Preflight refuses to spend if the live catalog ever lists a host above this.
 */
export const OPENROUTER_CEILING = OPENROUTER_TEXT_PRICE_CEILING;
export const PROVIDER_PRICES: Record<string, { input: number; output: number }> = {
  OpenAI: { input: 0.75, output: 4.5 },
  OpenRouter: OPENROUTER_CEILING,
  Groq: { input: 0.15, output: 0.75 },
  Cerebras: { input: 0.1, output: 0.6 },
  Together: { input: 0.88, output: 0.88 },
};
export const TURN_BOUND = { inputTokens: 8_000, answerOutputTokens: NOTEBOOK_ANSWER_MAX_OUTPUT_TOKENS, judgeOutputTokens: 200 };

/** The Standard Stranger Walk retains its existing Jev accounting policy. */
export const JEV_CALLS_PER_TURN = 2;
export const JEV_INPUT_BOUND = 16_000;
export const JEV_CEILING_PER_MTOK_IN = 0.5;

export { CV101_JEV_BOOK };

/** OpenRouter's public per-host price list for one model (no key needed). The catalog is every host,
 *  not only the zero-retention ones the Hub routes to, so its maximum bounds whatever the Hub lands on. */
export const OPENROUTER_ENDPOINTS_URL = `https://openrouter.ai/api/v1/models/${OPENROUTER_PINNED_MODEL}/endpoints`;

function catalogTokenRate(value: unknown): number {
  if (typeof value !== "number" && (typeof value !== "string" || !/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) {
    throw new Error("OpenRouter catalog has an unreadable host price — refusing to spend");
  }
  const rate = Number(value) * 1e6;
  if (!Number.isFinite(rate) || rate < 0) {
    throw new Error("OpenRouter catalog has an unreadable host price — refusing to spend");
  }
  return rate;
}

/** Highest input / output $/Mtok across the catalog's hosts. Throws on anything unreadable: wrong
 *  model, no hosts, or a non-finite / negative price — never a silent 0. */
export function openRouterCatalogMax(catalog: unknown): { input: number; output: number; hosts: number } {
  const data = (catalog as { data?: { id?: unknown; endpoints?: unknown } } | null)?.data;
  if (!data || data.id !== OPENROUTER_PINNED_MODEL) throw new Error(`OpenRouter catalog is not for ${OPENROUTER_PINNED_MODEL} — refusing to spend`);
  if (!Array.isArray(data.endpoints) || data.endpoints.length === 0) throw new Error("OpenRouter catalog lists no hosts — refusing to spend");
  let input = 0, output = 0;
  for (const e of data.endpoints as Array<{ pricing?: { prompt?: unknown; completion?: unknown } }>) {
    input = Math.max(input, catalogTokenRate(e?.pricing?.prompt));
    output = Math.max(output, catalogTokenRate(e?.pricing?.completion));
  }
  return { input, output, hosts: data.endpoints.length };
}

/** Preflight: every host that can serve the pinned model must be priced at or below the booked
 *  ceiling, or the walk refuses to start. Any fetch/parse failure also refuses (fail closed). */
export async function assertOpenRouterCeiling(fetchImpl: typeof fetch = fetch): Promise<{ input: number; output: number; hosts: number }> {
  let max: { input: number; output: number; hosts: number };
  try {
    const res = await fetchImpl(OPENROUTER_ENDPOINTS_URL, { headers: { accept: "application/json" } });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    max = openRouterCatalogMax(await res.json());
  } catch (e) {
    throw new Error(`OpenRouter price catalog unreadable (${(e as Error).message}) — refusing to spend`);
  }
  if (max.input > OPENROUTER_CEILING.input || max.output > OPENROUTER_CEILING.output) {
    throw new Error(`OpenRouter host priced $${max.input}/$${max.output} per Mtok, above the booked ceiling $${OPENROUTER_CEILING.input}/$${OPENROUTER_CEILING.output} — refusing to spend`);
  }
  return max;
}

/** Model env vars the deployed cascades honour: the answer cascade (canonical-cascade.ts) and the
 *  safety-judge cascade (src/lib/llm/cascade.ts). The table above prices only the defaults, so ANY
 *  override means an unpriced model: the walk refuses to start. */
const MODEL_OVERRIDES = [
  "OPENAI_MODEL", "OPENROUTER_MODEL", "GROQ_MODEL", "CEREBRAS_MODEL", "TOGETHER_MODEL", "TOGETHERAI_MODEL",
  "OPENAI_CLASSIFIER_MODEL", "GROQ_CLASSIFIER_MODEL", "CEREBRAS_CLASSIFIER_MODEL", "TOGETHERAI_CLASSIFIER_MODEL",
];

/**
 * The prices the deployed Hub bills against, read from the walk's own `doppler run --config stg`
 * snapshot. That matches the Hub only if it was redeployed after the last Doppler change (#4507): OPENAI_PRICE_PER_MTOK_IN/OUT override gpt-5.4-mini's declared
 * rate exactly as `openai-run-budget.ts` does. Fails closed — throws before any paid request — on
 * an invalid price or a model override this table cannot price.
 */
export function pricesFromEnv(env: Record<string, string | undefined> = process.env): Record<string, { input: number; output: number }> {
  const overridden = MODEL_OVERRIDES.filter((k) => (env[k] ?? "").trim() !== "");
  if (overridden.length) throw new Error(`unpriced model override(s): ${overridden.join(", ")} — refusing to spend`);
  // Query rewrite (`NOTEBOOK_QUERY_REWRITE=1`) is a metered classifier call that runs BEFORE the
  // safety stop and is not in the booking. Anything but unset / "0" refuses (fail closed).
  const rewrite = (env.NOTEBOOK_QUERY_REWRITE ?? "").trim();
  if (rewrite !== "" && rewrite !== "0") throw new Error(`NOTEBOOK_QUERY_REWRITE=${rewrite}: an unbooked metered lane — refusing to spend`);
  const rate = (k: string, fallback: number) => {
    const raw = env[k];
    if (raw === undefined || raw.trim() === "") return fallback;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0) throw new Error(`${k}=${raw} is not a valid price — refusing to spend`);
    // Production (openai-run-budget.ts envNumber, exclusive minimum 0) replaces a zero rate with the
    // nonzero default, so the walk books that default too.
    return v > 0 ? v : fallback;
  };
  return {
    ...PROVIDER_PRICES,
    OpenAI: { input: rate("OPENAI_PRICE_PER_MTOK_IN", PROVIDER_PRICES.OpenAI.input), output: rate("OPENAI_PRICE_PER_MTOK_OUT", PROVIDER_PRICES.OpenAI.output) },
  };
}

/** $ upper bound of one turn: the answer and the judge, each attempted on every provider, plus
 *  both Jev calls at the declared ceiling. */
export function worstCaseTurnUsd(
  prices = PROVIDER_PRICES,
  b = TURN_BOUND,
  jev = { inputTokens: JEV_INPUT_BOUND, inputUsdPerMtok: JEV_CEILING_PER_MTOK_IN },
): number {
  let usd = 0;
  for (const p of Object.values(prices)) {
    usd += (b.inputTokens * p.input + b.answerOutputTokens * p.output) / 1e6; // answer attempt
    usd += (b.inputTokens * p.input + b.judgeOutputTokens * p.output) / 1e6; // judge attempt
  }
  return usd + (JEV_CALLS_PER_TURN * jev.inputTokens * jev.inputUsdPerMtok) / 1e6; // Jev, input-only
}

/**
 * A canonical CV-101 answer can go through a full redraft and then a second judge.
 * Reserve both cascades and the appended instruction. Book every redraft provider's
 * full output allowance, even when the route may stop sooner under the shared ceiling.
 */
export function cv101WorstCaseTurnUsd(prices = PROVIDER_PRICES): number {
  const redraftOverhead = Math.max(...REDRAFT_CLASSES.map((hazardClass) =>
    Buffer.byteLength(JSON.stringify(redraftInstruction(hazardClass)), "utf8") + 4,
  )); // The system prompt adds two escaped newlines before the instruction.
  const extraInput = 2 * TURN_BOUND.inputTokens + redraftOverhead;
  const extraOutput = TURN_BOUND.answerOutputTokens + TURN_BOUND.judgeOutputTokens;
  let usd = worstCaseTurnUsd(prices, TURN_BOUND, CV101_JEV_BOOK);
  for (const price of Object.values(prices)) {
    usd += (extraInput * price.input + extraOutput * price.output) / 1e6;
  }
  return usd;
}

/** Each walk can only lower its declared ceiling; the standard Stranger Walk defaults to $4.50. */
export const MAX_USD_PER_RUN = 4.5;
export function budgetUsdFromEnv(env: Record<string, string | undefined> = process.env, maxUsd = MAX_USD_PER_RUN): number {
  const raw = env.STRANGER_WALK_BUDGET_USD;
  if (raw === undefined || raw.trim() === "") return maxUsd;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0 || v > maxUsd) {
    throw new Error(`STRANGER_WALK_BUDGET_USD=${raw} is outside the $0–$${maxUsd} budget — refusing to spend`);
  }
  return v;
}

export const BUDGET = {
  /** 50 questions × the booked worst case, rounded up. Real spend is a small fraction (≈ $0.2). */
  get usdPerRun() { return budgetUsdFromEnv(); },
  usdBookedPerTurn: worstCaseTurnUsd(),
};

const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** Did the turn's visible usage stay inside the bound the booking assumed? `readable: false` = no
 *  response, no usage frame, or null / negative / non-finite counts. */
export function turnUsage(sse: string | null, aggregateOutputTokens?: number): { readable: boolean; inBound: boolean; inputTokens: number; outputTokens: number } {
  let frames = 0, input = 0, output = 0, priced = true;
  for (const line of (sse ?? "").split("\n")) {
    if (!line.startsWith("data: ")) continue;
    let f: Record<string, unknown>;
    try { f = JSON.parse(line.slice(6)); } catch { continue; }
    if (f?.kind !== "usage") continue;
    const i = count(f.inputTokens), c = count(f.cachedInputTokens ?? 0), o = count(f.outputTokens);
    if (i === null || c === null || o === null) return { readable: false, inBound: false, inputTokens: 0, outputTokens: 0 };
    if (aggregateOutputTokens !== undefined &&
      (!Number.isSafeInteger(i) || !Number.isSafeInteger(c) || !Number.isSafeInteger(o) || c > i)) {
      return { readable: false, inBound: false, inputTokens: 0, outputTokens: 0 };
    }
    input = Math.max(input, i); output = Math.max(output, o); frames++;
    // The booking priced the five cascade providers, and OpenRouter only on its pinned model. A
    // turn served by anything else was billed at a rate the booking never covered (fail closed).
    // provider null = no provider served (error / empty turn): nothing was billed for the answer.
    if (typeof f.provider === "string") {
      if (!(f.provider in PROVIDER_PRICES)) priced = false;
      if (f.provider === "OpenRouter" && f.model !== OPENROUTER_PINNED_MODEL) priced = false;
    }
  }
  if (!frames || (aggregateOutputTokens !== undefined && frames !== 1)) {
    return { readable: false, inBound: false, inputTokens: 0, outputTokens: 0 };
  }
  // A funded turn publishes aggregate draft/redraft usage and books each
  // actual request's input and output allowance on the server.
  const inputInBound = aggregateOutputTokens !== undefined || input <= TURN_BOUND.inputTokens;
  return { readable: true, inBound: priced && inputInBound && output <= (aggregateOutputTokens ?? TURN_BOUND.answerOutputTokens), inputTokens: input, outputTokens: output };
}

/** One `decision_traces` row as the walk reads it (numeric columns may arrive as strings from pg). */
export type LedgerRow = {
  provider: string | null; model: string | null; status: string | null; route_reason: string | null; outcome: string | null;
  input_tokens: number | string | null; output_tokens: number | string | null; cost_usd_estimate: number | string | null;
  cached_input_tokens?: number | string | null;
  evidence_packet: Record<string, unknown> | null;
};
export type LedgerVerdict =
  | { ok: true; kind: "zero_call" | "abstain"; answerUsd: number | null; jevInputTokens: number }
  | { ok: true; kind: "served"; answerUsd: number | null; jevInputTokens: number; jobNoteReadback?: true }
  | { ok: false; reason: string };

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const fail = (reason: string): LedgerVerdict => ({ ok: false, reason });

/** The one closed row for this trace, or why there is not exactly one. Shared with the S5b saved-row
 *  binding (journey-judges.ts `persistedRowIdOf`), so accounting and binding accept the same packet. */
export function oneRow(rows: LedgerRow[], traceId: string): { row: LedgerRow; packet: Record<string, unknown> } | { reason: string } {
  if (rows.length === 0) return { reason: `no ledger row for trace ${traceId}` };
  if (rows.length > 1) return { reason: `${rows.length} ledger rows for trace ${traceId}` };
  const packet = obj(rows[0].evidence_packet);
  if (!packet) return { reason: "ledger row has no evidence packet" };
  if (packet.trace_id !== traceId) return { reason: `ledger packet trace ${String(packet.trace_id)} is not ${traceId}` };
  return { row: rows[0], packet };
}

/**
 * Zero-call proof for a deterministic safety stop, from the Hub's own ledger row (route.ts energized-
 * work stop: persisted before the response is returned). EVERY field must say no provider ran; any
 * other shape keeps the stop fail-closed with the reason named. A named provider/model means a paid
 * call whose usage never reached the stream; status `error` means an exhausted cascade (attempted).
 */
export function zeroCallVerdict(rows: LedgerRow[], traceId: string): LedgerVerdict {
  const one = oneRow(rows, traceId);
  if ("reason" in one) return fail(one.reason);
  const { row, packet } = one;
  if (row.provider !== null || row.model !== null) return fail(`paid call, usage missing: ledger names provider ${row.provider ?? "?"} model ${row.model ?? "?"}`);
  if (row.status !== "empty") return fail(`ledger status ${row.status ?? "null"}, not the stop's empty`);
  if (row.outcome !== "safety_stop") return fail(`ledger outcome ${row.outcome ?? "null"}, not safety_stop`);
  if (row.input_tokens !== null || row.cached_input_tokens !== null || row.output_tokens !== null || row.cost_usd_estimate !== null) return fail("ledger records tokens or cost on the stop");
  const gen = obj(packet.generation);
  if (!gen || !Array.isArray(gen.attempts)) return fail("ledger has no generation record: zero-call not proven");
  if (gen.attempts.length > 0) return fail(`ledger records ${gen.attempts.length} generation attempt(s)`);
  if (gen.served_provider != null) return fail(`ledger records served provider ${String(gen.served_provider)}`);
  const gate = obj(packet.answer_gate);
  if (gate?.reason !== "energized_work_ask") return fail(`gate reason ${String(gate?.reason ?? null)}, not energized_work_ask`);
  const shadowProblem = jevSufficiencyNoCallProblem(gate);
  if (shadowProblem) return fail(shadowProblem);
  const decisionProblem = jevDecisionNoCallProblem(packet.jev_decision);
  if (decisionProblem) return fail(decisionProblem);
  return { ok: true, kind: "zero_call", answerUsd: 0, jevInputTokens: 0 };
}

/**
 * Zero-call proof for a deterministic abstain (#5357), from the Hub's own ledger row. route.ts's
 * Gate G and off-topic abstains persist `gateUsage` (provider/model null, status empty, no tokens),
 * outcome `abstained`, an answer_gate that decided `insufficient_evidence`, and they return BEFORE
 * the Jev shadow is created, so the packet carries the Jev defaults (every Jev field null). The same
 * rule as the safety stop: EVERY field must say nothing ran. Any positive evidence of a Jev call
 * (a score, a latency, tokens, a decision call without a skipped reason, or a decision that was
 * attempted and failed) is metered activity and fails closed; only a Jev skipped BEFORE any request
 * (`disabled`, `no_key`) with nothing recorded is accepted (nothing ran).
 */
export function abstainVerdict(rows: LedgerRow[], traceId: string): LedgerVerdict {
  const one = oneRow(rows, traceId);
  if ("reason" in one) return fail(one.reason);
  const { row, packet } = one;
  if (row.provider !== null || row.model !== null) return fail(`paid call, usage missing: ledger names provider ${row.provider ?? "?"} model ${row.model ?? "?"}`);
  if (row.status !== "empty") return fail(`ledger status ${row.status ?? "null"}, not the abstain's empty`);
  if (row.outcome !== "abstained") return fail(`ledger outcome ${row.outcome ?? "null"}, not abstained`);
  if (row.input_tokens !== null || row.cached_input_tokens !== null || row.output_tokens !== null || row.cost_usd_estimate !== null) return fail("ledger records tokens or cost on the abstain");
  const gen = obj(packet.generation);
  if (!gen || !Array.isArray(gen.attempts)) return fail("ledger has no generation record: zero-call not proven");
  if (gen.attempts.length > 0) return fail(`ledger records ${gen.attempts.length} generation attempt(s)`);
  if (gen.served_provider != null) return fail(`ledger records served provider ${String(gen.served_provider)}`);
  const gate = obj(packet.answer_gate);
  if (!gate || gate.invoked !== true) return fail("ledger has no invoked answer_gate record: the abstain decision is not proven");
  if (gate.decision !== "insufficient_evidence") return fail(`gate decision ${String(gate.decision ?? null)}, not insufficient_evidence`);
  const shadowProblem = jevSufficiencyNoCallProblem(gate);
  if (shadowProblem) return fail(shadowProblem);
  const decisionProblem = jevDecisionNoCallProblem(packet.jev_decision);
  if (decisionProblem) return fail(decisionProblem);
  return { ok: true, kind: "abstain", answerUsd: 0, jevInputTokens: 0 };
}

/**
 * jev-decision.ts skip reasons that are set BEFORE any request is built (`disabled`, `no_key`).
 * Every other reason (`timeout`, `http_<status>`, `malformed`, `error`) is written after a fetch
 * went out, so tokens may have been consumed with no usage recorded: unknown, never zero.
 */
const JEV_PRE_REQUEST_SKIPS = new Set(["disabled", "no_key"]);

function jevSufficiencyNoCallProblem(gate: Record<string, unknown>): string | null {
  const reason = gate.jev_skipped_reason;
  if (reason != null && reason !== "no_evidence" && (typeof reason !== "string" || !JEV_PRE_REQUEST_SKIPS.has(reason))) {
    return `Jev sufficiency ${String(reason)}: a request may have gone out with unknown usage`;
  }
  if (gate.jev_input_tokens != null || gate.jev_sufficient != null || gate.jev_latency_ms != null || gate.jev_observation_count != null) {
    return "Jev sufficiency call recorded on a claimed skip";
  }
  return null;
}

function jevDecisionNoCallProblem(value: unknown): string | null {
  if (value == null) return null;
  const decision = obj(value);
  if (!decision) return "Unrecognized Jev decision record";
  const reason = decision.skipped_reason;
  if (reason == null) return "Jev decision call recorded on the turn";
  if (typeof reason !== "string" || !JEV_PRE_REQUEST_SKIPS.has(reason)) {
    return `Jev decision ${String(reason)}: a request went out with unknown usage (only a pre-request skip is zero-call)`;
  }
  if (decision.input_tokens != null || decision.latency_ms != null || decision.model != null) {
    return `Jev decision skipped ${reason} but records tokens, latency or a model`;
  }
  const signals = obj(decision.signals);
  if ((Object.hasOwn(decision, "signals") && (!signals || Object.keys(signals).length !== 0)) ||
      decision.failure_class != null || decision.failure_class_confidence != null || decision.failure_class_probabilities != null) {
    return `Jev decision skipped ${reason} but records evaluator results`;
  }
  return null;
}

/** Input tokens of one Jev call recorded on the packet: 0 when it was skipped, a reason when it ran
 *  with unknown usage or above the booked bound. */
function jevTokens(label: string, ran: boolean, tokens: unknown, inputBound: number): number | string {
  if (!ran) return 0;
  const t = count(typeof tokens === "string" && tokens.trim() !== "" ? Number(tokens) : tokens);
  if (t === null) return `Jev ${label} call ran with unknown usage`;
  if (t > inputBound) return `Jev ${label} input ${t} above the booked bound ${inputBound}`;
  return t;
}

/** Reconcile a served turn: the ledger agrees with the stream's provider, and every Jev call that ran
 *  has known, in-bound usage. Answer cost = the ledger's OWN token counts at the booked rate (cached
 *  input billed in full, so ≥ true cost): staging rows carry `cost_usd_estimate` NULL (read 2026-10-31).
 *  Unknown tokens are an unknown cost, never zero. */
export function servedVerdict(
  rows: LedgerRow[], traceId: string, streamedProvider: string | null,
  prices: Record<string, { input: number; output: number }> = PROVIDER_PRICES,
  jevInputBound = JEV_INPUT_BOUND,
): LedgerVerdict {
  const one = oneRow(rows, traceId);
  if ("reason" in one) return fail(one.reason);
  const { row, packet } = one;
  if (row.provider !== streamedProvider) return fail(`ledger provider ${row.provider ?? "null"}, stream said ${streamedProvider ?? "null"}`);
  const gate = obj(packet.answer_gate);
  if (!gate) return fail("ledger has no answer_gate record: Jev sufficiency usage unknown");
  if (gate.jev_skipped_reason != null) {
    const problem = jevSufficiencyNoCallProblem(gate);
    if (problem) return fail(problem);
  }
  const shadow = jevTokens("sufficiency", gate.jev_skipped_reason == null, gate.jev_input_tokens, jevInputBound);
  if (typeof shadow === "string") return fail(shadow);

  const dec = obj(packet.jev_decision);
  if (packet.jev_decision != null && (!dec || dec.skipped_reason != null)) {
    const problem = jevDecisionNoCallProblem(packet.jev_decision);
    if (problem) return fail(problem);
  }
  const decision = jevTokens("decision", dec !== null && dec.skipped_reason == null, dec?.input_tokens, jevInputBound);
  if (typeof decision === "string") return fail(decision);
  const num = (v: unknown) => count(typeof v === "string" && v.trim() !== "" ? Number(v) : v);
  const tin = num(row.input_tokens), tout = num(row.output_tokens), rate = row.provider ? prices[row.provider] : undefined;
  const answerUsd = tin === null || tout === null || !rate ? null : Math.round((tin * rate.input + tout * rate.output) * 1e3) / 1e9;
  return { ok: true, kind: "served", answerUsd, jevInputTokens: shadow + decision };
}

/** Funded served turns need the closed stream and its matching, recorded aggregate. */
function fundedServedVerdict(
  rows: LedgerRow[], traceId: string, sse: string | null,
  prices: Record<string, { input: number; output: number }>, jevInputBound: number,
): LedgerVerdict {
  const frames = closedAnswerFrames(sse, "answered", true) ?? closedAnswerFrames(sse, "insufficient_evidence", true);
  if (!frames) return fail("funded answer stream is not complete");
  if (frames.some((frame) => frame.kind === "error" || frame.kind === "http_error")) {
    return fail("funded answer stream contains a transport error");
  }
  if (closedTraceId(frames) !== traceId) {
    return fail("funded answer stream has conflicting trace identity");
  }
  const usages = frames.filter((frame) => frame.kind === "usage");
  if (usages.length !== 1) return fail("funded answer stream does not have exactly one usage frame");
  const usage = usages[0];
  const one = oneRow(rows, traceId);
  if ("reason" in one) return fail(one.reason);
  const { row } = one;
  if (typeof usage.provider !== "string" || !prices[usage.provider] || usage.provider !== row.provider ||
      typeof usage.model !== "string" || !usage.model || usage.model !== row.model) {
    return fail("funded answer stream and ledger provider or model disagree");
  }
  const normalizedTokens = (value: unknown) => {
    const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  };
  const cachedMatches = usage.cachedInputTokens === null
    ? row.cached_input_tokens === null
    : Number.isSafeInteger(usage.cachedInputTokens) && usage.cachedInputTokens === normalizedTokens(row.cached_input_tokens);
  if (!Number.isSafeInteger(usage.inputTokens) || !Number.isSafeInteger(usage.outputTokens) || !cachedMatches ||
      usage.inputTokens !== normalizedTokens(row.input_tokens) || usage.outputTokens !== normalizedTokens(row.output_tokens)) {
    return fail("funded answer stream and ledger token counts disagree");
  }
  const answerUsd = count(typeof row.cost_usd_estimate === "string" && row.cost_usd_estimate.trim()
    ? Number(row.cost_usd_estimate) : row.cost_usd_estimate);
  const streamedUsd = count(usage.costUsdEstimate);
  if (answerUsd === null || streamedUsd === null || Math.round(answerUsd * 1e6) !== Math.round(streamedUsd * 1e6)) {
    return fail("funded answer stream and ledger need a matching aggregate cost");
  }
  const verdict = servedVerdict(rows, traceId, usage.provider, prices, jevInputBound);
  // The route records the sum of billed drafts at their own rates. Applying
  // the final provider's rate to the aggregate can invent a larger charge.
  return verdict.ok && verdict.kind === "served" ? { ...verdict, answerUsd } : verdict;
}

/**
 * True when a turn's safety record shows the semantic lane: a verdict other than `not_run`, the
 * semantic-judge layer, or any semantic redraft field. Each is paid-model activity, so a no-call
 * credit and the S12 note readback both refuse it (#6238).
 */
function semanticLaneRecorded(safetyOutcome: Record<string, unknown> | null): boolean {
  return safetyOutcome?.semantic_verdict !== "not_run" || safetyOutcome.layer === "semantic_judge" ||
    Object.keys(safetyOutcome).some((key) => key.startsWith("semantic_redraft"));
}

/** Verify the complete S12 note stream against its closed, no-model ledger record. */
async function jobNoteReadbackVerdict(rows: LedgerRow[], traceId: string, sse: string | null): Promise<LedgerVerdict> {
  const stream = jobNoteReadbackStream(sse);
  if (!sse || stream?.traceId !== traceId) return fail("job-note readback stream is incomplete or conflicting");
  const one = oneRow(rows, traceId);
  if ("reason" in one) return fail(one.reason);
  const { row, packet } = one;
  const gen = obj(packet.generation);
  const gate = obj(packet.answer_gate);
  const safety = obj(gate?.safety_outcome);
  // The route writes S12's safety record as a deterministic allow (layer none); anything else, a
  // semantic field, or a Jev observation count (zero included) means another lane ran (#6238).
  if (row.provider !== null || row.model !== null || row.status !== "empty" || row.outcome !== "answered" ||
      row.input_tokens !== null || row.cached_input_tokens !== null || row.output_tokens !== null || row.cost_usd_estimate !== null ||
      !gen || !Array.isArray(gen.attempts) || gen.attempts.length !== 0 ||
      gen.served_provider !== null || gen.served_model !== null || gen.input_tokens !== null || gen.output_tokens !== null ||
      gate?.invoked !== true || gate.reason !== JOB_NOTE_TRACE_REASON || gate.decision !== "answered" ||
      gate.jev_input_tokens !== null || gate.jev_sufficient !== null || gate.jev_latency_ms !== null ||
      gate.jev_skipped_reason !== null || gate.jev_observation_count != null ||
      semanticLaneRecorded(safety) || safety?.layer !== "none" || safety.outcome !== "allow" ||
      packet.jev_decision != null) {
    return fail("closed job-note ledger does not prove that no paid lane ran");
  }
  const viewed = await readCapturedHubStream(sse).catch(() => null);
  if (!viewed?.sawStatus || viewed.status !== "answered" || viewed.content !== stream.content) {
    return fail("Hub stream reader did not receive the complete job-note answer");
  }
  return { ok: true, kind: "served", answerUsd: 0, jevInputTokens: 0, jobNoteReadback: true };
}

export class BudgetMeter {
  /** Booked (upper-bound) spend: turns × the worst case, never less than true spend. */
  booked = 0;
  peakBooked = 0;
  turns = 0;
  /** Set by the first turn whose cost could not be bounded; nothing paid follows it. */
  unbounded: string | null = null;
  unboundedReason: string | null = null;
  /** Safety stops proven zero-call by their ledger row. */
  zeroCallTurns = 0;
  /** Deterministic abstains proven zero-call by their ledger row (#5357). Booked like any turn. */
  abstainTurns = 0;
  /** Trace IDs for which CV-101 released a proven no-call hold. */
  readonly noCallCredits: string[] = [];
  /** Sum of the ledger's own answer cost estimates (reconciled, not booked). */
  reconciledAnswerUsd = 0;
  /** Served turns whose ledger cost estimate was null: unknown, never counted as zero. */
  unknownAnswerCostTurns = 0;
  /** Jev input tokens the ledger recorded (priced at the declared ceiling when reported). */
  jevInputTokens = 0;
  constructor(
    readonly budget = BUDGET.usdPerRun,
    readonly perTurn = BUDGET.usdBookedPerTurn,
    private readonly aggregateOutputTokens?: number,
  ) {}
  /** May the next paid turn go out? Only if its worst case still fits. */
  canAfford(usd = this.perTurn): boolean { return this.unbounded === null && this.booked + usd <= this.budget + 1e-9; }
  /** Book a turn at dispatch — before the request leaves, so no later failure can skip it. */
  book(usd = this.perTurn): void {
    this.booked += usd;
    this.peakBooked = Math.max(this.peakBooked, this.booked);
    this.turns++;
  }
  /** Refuse every later paid turn (first reason wins). */
  halt(id: string, reason: string): void { this.unbounded ??= id; this.unboundedReason ??= reason; }
  /**
   * Check what the turn showed against the bound the booking assumed. A deterministic stop or abstain
   * (no usage frame) passes ONLY with the matching zero-call ledger verdict; any other stream needs a
   * readable, in-bound usage frame, and a failing ledger verdict stops the run with the ledger's
   * reason. Every halt names what the stream showed and which proof is missing, so the run report
   * says what to fix (#5357). CV-101 alone can release a booking after exact no-call reconciliation.
   */
  verify(id: string, sse: string | null, ledger?: LedgerVerdict): void {
    if (safetyStopTrace(sse)) {
      if (!ledger) return this.halt(id, "safety stop without usage: zero-call not proven (no ledger verdict)");
      if (!ledger.ok) return this.halt(id, `safety stop: ${ledger.reason}`);
      if (ledger.kind !== "zero_call") return this.halt(id, "safety stop: zero-call not proven (verdict is for a served turn)");
      this.zeroCallTurns++;
      return;
    }
    const abstain = abstainTrace(sse);
    if (abstain) {
      if (!ledger) return this.halt(id, `abstain on trace ${abstain} without usage: zero-call not proven (no ledger verdict was read; read the turn's decision_traces row and judge it with abstainVerdict, #5357)`);
      if (!ledger.ok) return this.halt(id, `abstain on trace ${abstain}: ${ledger.reason}`);
      if (ledger.kind !== "abstain") return this.halt(id, `abstain on trace ${abstain}: zero-call not proven (verdict is for a ${ledger.kind} turn, not an abstain)`);
      this.abstainTurns++;
      return;
    }
    if (ledger?.ok && ledger.kind === "served" && ledger.jobNoteReadback) {
      if (id !== "S12-recall" || !jobNoteReadbackStream(sse)) {
        this.halt(id, "job-note readback is valid only for the complete S12 recall step");
      }
      return;
    }
    const u = turnUsage(sse, this.aggregateOutputTokens);
    if (!u.readable) return this.halt(id, `usage missing or unreadable on a non-stop turn (stream status ${streamStatus(sse)}, no safety or insufficient_evidence shape): a paid call whose usage never reached the stream cannot be bounded; if this reply was deterministic, the Hub must stream a recognisable no-call shape (#5357)`);
    if (!u.inBound) return this.halt(id, `usage out of bound or unpriced (${u.inputTokens} in / ${u.outputTokens} out)`);
    if (!ledger) return;
    if (!ledger.ok) return this.halt(id, ledger.reason);
    if (ledger.kind !== "served") return this.halt(id, `${ledger.kind} verdict on a turn that streamed usage`);
    if (ledger.answerUsd === null && this.aggregateOutputTokens !== undefined) {
      return this.halt(id, "funded turn ledger does not report known answer usage");
    }
    if (ledger.answerUsd === null) this.unknownAnswerCostTurns++;
    else this.reconciledAnswerUsd += ledger.answerUsd;
    this.jevInputTokens += ledger.jevInputTokens;
  }
}

/** The trace's closed ledger rows on staging, polled because a served turn's row is persisted after
 *  the stream closes. Scoped to the walk's own tenant. Throws when the read cannot run. */
export async function ledgerRowsFor(tenantId: string, traceId: string, opts: { db?: Queryable; waitMs?: number } = {}): Promise<LedgerRow[]> {
  if (!/^[0-9a-f-]{36}$/.test(tenantId)) throw new Error(`refusing: not a tenant uuid: ${tenantId}`);
  if (!/^[0-9a-f]{32}$/.test(traceId)) throw new Error(`refusing: not a trace id: ${traceId}`);
  let c: (Queryable & { end?: () => Promise<void> }) | undefined = opts.db;
  if (!c) {
    if (!process.env.NEON_DATABASE_URL) throw new Error("NEON_DATABASE_URL unset — cannot read the turn's ledger row");
    const { Client } = await import("pg");
    const pg = new Client({ connectionString: process.env.NEON_DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await pg.connect();
    c = pg;
  }
  try {
    const deadline = Date.now() + (opts.waitMs ?? 20_000);
    for (;;) {
      const r = (await c.query(
        `SELECT provider, model_used AS model, status, route_reason, outcome, input_tokens, cached_input_tokens, output_tokens, cost_usd_estimate, evidence_packet
           FROM decision_traces WHERE tenant_id = $1 AND otel_trace_id = $2 AND lifecycle = 'closed'`,
        [tenantId, traceId],
      )) as { rows: LedgerRow[] };
      if (r.rows.length > 0 || Date.now() >= deadline) return r.rows;
      await new Promise((ok) => setTimeout(ok, 1_000));
    }
  } finally {
    if (!opts.db) await c.end?.();
  }
}

/** The stream's trace id (the ledger key) and the provider its last usage frame names. */
function streamKeys(sse: string | null): { traceId: string | null; provider: string | null } {
  let traceId: string | null = null, provider: string | null = null;
  for (const line of (sse ?? "").split("\n")) {
    if (!line.startsWith("data: ")) continue;
    let f: Record<string, unknown>;
    try { f = JSON.parse(line.slice(6)); } catch { continue; }
    if (f?.kind === "trace" && typeof f.traceId === "string" && /^[0-9a-f]{32}$/.test(f.traceId)) traceId ??= f.traceId;
    if (f?.kind === "usage") provider = typeof f.provider === "string" ? f.provider : null;
  }
  return { traceId, provider };
}

export type LedgerReceipt = { traceId: string | null; rows: LedgerRow[]; verdict: LedgerVerdict };

/** Check the closed stream and its exact ledger row before CV-101 releases a booking. */
export function noCallCreditTrace(sse: string | null, receipt: LedgerReceipt): string | null {
  const { traceId, verdict, rows } = receipt;
  if (!traceId || !verdict.ok || verdict.kind === "served" || verdict.answerUsd !== 0 || verdict.jevInputTokens !== 0) return null;
  const stop = verdict.kind === "zero_call";
  const streamTrace = stop ? safetyStopTrace(sse) : abstainTrace(sse);
  const frames = closedAnswerFrames(sse, stop ? "answered" : "insufficient_evidence");
  if (streamTrace !== traceId || !frames || closedTraceId(frames) !== traceId ||
      frames.some((frame) => frame.kind === "usage" || frame.kind === "error" || frame.kind === "http_error")) return null;
  if (stop) {
    const hasSafetyMarker = frames.some((frame) =>
      frame.kind === "safety" && typeof frame.trigger === "string" && frame.trigger.trim() !== "");
    const hasWarning = frames.some((frame) =>
      frame.kind === "content" && typeof frame.content === "string" && frame.content.trim() !== "");
    if (!hasSafetyMarker || !hasWarning) return null;
  }
  const evidence = oneRow(rows, traceId);
  if ("reason" in evidence) return null;
  const generation = obj(evidence.packet.generation);
  if (generation?.served_provider !== null || generation.served_model !== null ||
      generation.input_tokens !== null || generation.output_tokens !== null) return null;
  const gate = obj(evidence.packet.answer_gate);
  if (!gate || gate.jev_input_tokens !== null || gate.jev_sufficient !== null || gate.jev_latency_ms !== null) return null;
  const shadowSkip = gate.jev_skipped_reason;
  if (shadowSkip !== null && shadowSkip !== "no_evidence" &&
      (typeof shadowSkip !== "string" || !JEV_PRE_REQUEST_SKIPS.has(shadowSkip))) return null;
  if (semanticLaneRecorded(obj(gate.safety_outcome))) return null;
  // Early returns never enter the Jev-decision seam. Their packet can omit its optional field.
  // Recheck the centrally defined verdict against the evidence that would release the booking.
  return (stop ? zeroCallVerdict(rows, traceId) : abstainVerdict(rows, traceId)).ok ? traceId : null;
}

/**
 * The walk's per-turn ledger check: read this turn's own row (by trace, within the walk tenant) and
 * judge it as a zero-call stop or a served turn. Returns the rows too — teardown deletes them, so
 * the walk keeps its own copy. Every failure is a failing verdict, never a pass.
 */
export async function ledgerVerdictFor(
  tenantId: string, sse: string | null,
  read: (tenantId: string, traceId: string) => Promise<LedgerRow[]> = (t, tr) => ledgerRowsFor(t, tr),
  prices: Record<string, { input: number; output: number }> = PROVIDER_PRICES,
  jevInputBound = JEV_INPUT_BOUND,
  funded = false,
): Promise<LedgerReceipt> {
  const stop = safetyStopTrace(sse);
  const abstain = abstainTrace(sse);
  const { traceId, provider } = streamKeys(sse);
  const key = stop ?? abstain ?? traceId;
  if (!key) return { traceId: null, rows: [], verdict: fail("no trace frame on the stream: cannot tie the turn to its ledger row") };
  let rows: LedgerRow[];
  try { rows = await read(tenantId, key); } catch (e) {
    return { traceId: key, rows: [], verdict: fail(`ledger read failed: ${(e as Error).message}`) };
  }
  const noteReadback = rows.some((row) => obj(obj(row.evidence_packet)?.answer_gate)?.reason === JOB_NOTE_TRACE_REASON);
  const verdict = noteReadback ? await jobNoteReadbackVerdict(rows, key, sse) :
    stop ? zeroCallVerdict(rows, key) : abstain ? abstainVerdict(rows, key) : funded
      ? fundedServedVerdict(rows, key, sse, prices, jevInputBound)
      : servedVerdict(rows, key, provider, prices, jevInputBound);
  return { traceId: key, rows, verdict };
}

/**
 * #5045: when the Hub serves `inferenceFingerprint` (#5047), every lane it reports must be booked at
 * or above its declared price before anything is spent. Absent (staging before #5047 deploys) is
 * reported as unavailable, never assumed. Throws (refusing to spend) on anything else.
 */
export function checkFingerprint(fp: unknown, prices: Record<string, { input: number; output: number }>): { available: false } | { available: true; hash: string } {
  if (fp === undefined || fp === null) return { available: false };
  const refuse = (why: string): never => { throw new Error(`inference fingerprint: ${why} — refusing to spend`); };
  const f = obj(fp), summary = obj(f?.summary), metered = obj(summary?.optionalMetered);
  if (!f || typeof f.hash !== "string" || !summary || !Array.isArray(summary.providers) || !metered) return refuse("malformed");
  const lane = (label: string, providers: unknown[]) => {
    for (const raw of providers) {
      const p = obj(raw);
      const name = typeof p?.name === "string" ? p.name : null;
      if (!name) return refuse(`${label}: malformed provider`);
      const booked = prices[name];
      if (!booked) return refuse(`${label}: provider ${name} is not booked`);
      const price = obj(p!.pricePerMtok);
      if (!price || typeof price.input !== "number" || typeof price.output !== "number") return refuse(`${label}: ${name} has an unknown price`);
      if (price.input > booked.input || price.output > booked.output) return refuse(`${label}: ${name} priced ${price.input}/${price.output}, above the booked ${booked.input}/${booked.output}`);
      if (name === "OpenRouter" && p!.model !== OPENROUTER_PINNED_MODEL) return refuse(`${label}: OpenRouter model ${String(p!.model)} is not the pinned ${OPENROUTER_PINNED_MODEL}`);
    }
  };
  lane("answer", summary.providers);
  const cap = summary.notebookMaxOutputTokens;
  if (cap !== undefined && (typeof cap !== "number" || cap > TURN_BOUND.answerOutputTokens)) refuse(`notebook answer cap ${String(cap)} above the booked ${TURN_BOUND.answerOutputTokens}`);
  const rewrite = obj(metered.queryRewrite);
  if (!rewrite || rewrite.enabled !== false) return refuse("query rewrite lane enabled or unreported (unbooked)");
  const judge = obj(metered.safetyJudge);
  if (metered.safetyJudge !== undefined) {
    if (!judge || typeof judge.enabled !== "boolean") return refuse("malformed safety-judge lane");
    if (judge.enabled) {
      if (!Array.isArray(judge.providers) || typeof judge.maxOutputTokens !== "number") return refuse("malformed safety-judge lane");
      if (judge.maxOutputTokens > TURN_BOUND.judgeOutputTokens) refuse(`safety-judge cap ${judge.maxOutputTokens} above the booked ${TURN_BOUND.judgeOutputTokens}`);
      lane("safety judge", judge.providers);
    }
  }
  return { available: true, hash: f.hash };
}

/** What must not change between the preflight and any paid dispatch. */
export type RuntimeIdentity = { gitSha: string; builtAt: string; deploymentGeneration: string | null; fingerprintHash: string | null };

/** null when nothing changed; otherwise every changed field, named. */
export function runtimeDrift(base: RuntimeIdentity, now: RuntimeIdentity | null): string | null {
  if (!now) return "runtime identity unreadable before dispatch";
  const changed = (["gitSha", "builtAt", "deploymentGeneration", "fingerprintHash"] as const)
    .filter((k) => base[k] !== now[k]).map((k) => `${k} ${String(base[k])} → ${String(now[k])}`);
  return changed.length ? `staging changed before dispatch: ${changed.join(", ")}` : null;
}

/**
 * Fallback teardown when the register response could not be read: find the throwaway account by its
 * exact, run-unique email on STAGING. null ONLY when a successful query found no account; throws when
 * the lookup cannot run. Refuses anything but a strangerwalk email.
 */
export async function tenantIdForEmail(email: string): Promise<string | null> {
  if (!/^strangerwalk-[a-z0-9-]+@factorylm\.com$/.test(email)) throw new Error(`refusing a non-walk email: ${email}`);
  // No database is not proof of no tenant: fail, so the caller cannot report a clean teardown.
  if (!process.env.NEON_DATABASE_URL) throw new Error("NEON_DATABASE_URL unset — cannot prove the run's tenant is gone");
  const { Client } = await import("pg");
  const c = new Client({ connectionString: process.env.NEON_DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    const r = await c.query("SELECT tenant_id::text AS t FROM hub_users WHERE email = $1", [email]);
    return r.rows[0]?.t ?? null;
  } finally {
    await c.end();
  }
}

type Queryable = { query: (sql: string, params: unknown[]) => Promise<unknown> };

/**
 * #4927: with MIRA_PILOT_APPROVAL_REQUIRED on (staging and prod since 2026-10-28), register makes the
 * stranger 'pending' and middleware sends every page to /pending-approval, so the walk never reaches
 * /v3. Put THIS run's own throwaway tenant back on the flag-off path, exactly as the acceptance
 * provisioner does (#4928): owner on a trial, tenant pilot_status NULL — never 'active', so the run
 * never takes one of the real pilot cohort slots. With the flag off both UPDATEs match nothing.
 * Scoped by tenant AND the run-unique walk email; refuses anything else before touching the database.
 */
export async function releaseOwnPilotHold(tenantId: string, email: string, db?: Queryable): Promise<void> {
  if (!/^strangerwalk-[a-z0-9-]+@factorylm\.com$/.test(email)) throw new Error(`refusing a non-walk email: ${email}`);
  if (!/^[0-9a-f-]{36}$/.test(tenantId)) throw new Error(`refusing: not a tenant uuid: ${tenantId}`);
  let c: (Queryable & { end?: () => Promise<void> }) | undefined = db;
  if (!c) {
    if (!process.env.NEON_DATABASE_URL) throw new Error("NEON_DATABASE_URL unset — cannot release the walk tenant from the pilot gate");
    const { Client } = await import("pg");
    const pg = new Client({ connectionString: process.env.NEON_DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await pg.connect();
    c = pg;
  }
  try {
    await c.query(
      `UPDATE hub_users SET status = 'trial', trial_expires_at = NOW() + INTERVAL '1 day', updated_at = NOW()
       WHERE tenant_id = $1 AND email = $2 AND status = 'pending'`,
      [tenantId, email],
    );
    try {
      await c.query(
        `UPDATE hub_tenants SET pilot_status = NULL WHERE id = $1 AND pilot_status = 'pending'
         AND EXISTS (SELECT 1 FROM hub_users WHERE tenant_id = $1 AND email = $2)`,
        [tenantId, email],
      );
    } catch (err) {
      // Pre-107 schema has no pilot_status column — nothing to undo there.
      if ((err as { code?: string }).code !== "42703") throw err;
    }
  } finally {
    if (!db) await c.end?.();
  }
}

export type Identity = {
  gitSha: string;
  builtAt: string;
  deploymentGeneration: string | null;
  inferenceFingerprint: unknown;
  cv101AvailableTurns?: number;
  cv101BookedMicros?: number;
  cv101NoCallViolations?: number;
};

export async function identity(base: string): Promise<Identity> {
  const res = await fetch(`${base}/api/health/`, { cache: "no-store" });
  if (!res.ok) throw new Error(`health ${res.status}`);
  const body = (await res.json()) as {
    gitSha?: string;
    builtAt?: string;
    deploymentGeneration?: unknown;
    inferenceFingerprint?: unknown;
    cv101AvailableTurns?: unknown;
    cv101BookedMicros?: unknown;
    cv101NoCallViolations?: unknown;
  };
  if (!/^[0-9a-f]{40}$/.test(body.gitSha ?? "")) throw new Error(`health reported no 40-char gitSha (${body.gitSha})`);
  return {
    gitSha: body.gitSha!, builtAt: body.builtAt ?? "",
    deploymentGeneration: typeof body.deploymentGeneration === "string" ? body.deploymentGeneration : null,
    inferenceFingerprint: body.inferenceFingerprint,
    cv101AvailableTurns: typeof body.cv101AvailableTurns === "number" ? body.cv101AvailableTurns : undefined,
    cv101BookedMicros: typeof body.cv101BookedMicros === "number" ? body.cv101BookedMicros : undefined,
    cv101NoCallViolations: typeof body.cv101NoCallViolations === "number" ? body.cv101NoCallViolations : undefined,
  };
}

/** The identity fields drift is checked on (fingerprint by hash; absent → null). */
export function runtimeOf(id: Identity): RuntimeIdentity {
  const h = obj(id.inferenceFingerprint)?.hash;
  return { gitSha: id.gitSha, builtAt: id.builtAt, deploymentGeneration: id.deploymentGeneration, fingerprintHash: typeof h === "string" ? h : null };
}

/** The OEM URLs are not a durable source (Rockwell returns 403 to some hosts; AutomationDirect
 *  republished GS10 ch6 on 2026-10-20 with new bytes). A sha-verified copy in the cache is. */
export const FROZEN_MANUAL_HINT = "the OEM URL is not a durable source — seed STRANGER_WALK_CACHE with a sha-verified copy named <sha256>.pdf (README § Frozen manuals)";
/** Fetch (or reuse from cache) one corpus PDF; null + reason when the bytes are not the frozen ones. */
export async function manualBytes(m: Manual, cacheDir: string): Promise<{ bytes: Buffer | null; problem: string | null }> {
  mkdirSync(cacheDir, { recursive: true });
  const file = path.join(cacheDir, `${m.sha256}.pdf`);
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  if (existsSync(file) && sha(readFileSync(file)) === m.sha256) return { bytes: readFileSync(file), problem: null };
  try {
    const res = await fetch(m.url, { headers: { "user-agent": "Mozilla/5.0 (FactoryLM stranger-walk)" } });
    if (!res.ok) return { bytes: null, problem: `manual download ${res.status}; ${FROZEN_MANUAL_HINT}` };
    const b = Buffer.from(await res.arrayBuffer());
    const got = sha(b);
    if (got !== m.sha256) return { bytes: null, problem: `manual sha256 mismatch (got ${got.slice(0, 12)}…); ${FROZEN_MANUAL_HINT}` };
    writeFileSync(file, b);
    return { bytes: b, problem: null };
  } catch (e) {
    return { bytes: null, problem: `manual download failed: ${(e as Error).message}; ${FROZEN_MANUAL_HINT}` };
  }
}

/**
 * Delete the throwaway tenant through the beta gate's provisioner sweep, which
 * verifies the auth + data rows are gone. Needs NEON_DATABASE_URL (staging;
 * the walk is run under `doppler run --config stg`). Never throws: teardown runs
 * on every exit path and reports instead.
 */
export function teardownTenant(tenantId: string): { ok: boolean; detail: string } {
  if (!/^[0-9a-f-]{36}$/.test(tenantId)) return { ok: false, detail: `refusing to sweep a non-uuid tenant id: ${tenantId}` };
  if (!process.env.NEON_DATABASE_URL) return { ok: false, detail: "NEON_DATABASE_URL unset — tenant NOT swept" };
  try {
    const out = execFileSync("bun", ["run", "scripts/provision-beta-gate.ts", "--cleanup", tenantId], {
      cwd: path.join(__dirname, "../.."), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, detail: out.trim() || "cleaned" };
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    return { ok: false, detail: (err.stderr || err.message).split("\n").slice(-3).join(" ") };
  }
}
