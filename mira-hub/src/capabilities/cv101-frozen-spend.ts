import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import { environmentName } from "./observability/config";
import { openAiRunBudget } from "./openai-run-budget";
import { OPENROUTER_TEXT_MODEL, OPENROUTER_TEXT_PRICE_CEILING } from "../lib/inference/canonical-cascade";

export const CV101_ZERO_COST_QUESTIONS = {
  "S5b-caution": "Can I disconnect the serial cable from a Micro820 with power applied in a hazardous location?",
  "S12-recall": "What did I note on the open CV-101 job?",
} as const;

const zeroCostQuestions = new Set<string>(Object.values(CV101_ZERO_COST_QUESTIONS));

/** Owner approval in #5232, comment 7258172175, applies to one frozen CV-101 run. */
export const CV101_FROZEN_SPEND = {
  runId: "grant-7258172175",
  fundedChat: true,
  signedReservation: true,
  turns: 8,
  paidTurns: 6,
  limitMicros: 1_150_000,
  microsPerTurn: 191_666,
  zeroCostSteps: Object.keys(CV101_ZERO_COST_QUESTIONS),
} as const;
export const CV101_GENERATION_HEADER = "x-mira-cv101-generation";
export const CV101_PROOF_HEADER = "x-mira-cv101-spend-proof";
// https://docs.typesafe.ai/models#context-length; direct callers keep standard context.
export const CV101_JEV_BOOK = { inputTokens: 65_536, inputUsdPerMtok: 0.042 } as const;
// https://www.together.ai/models/llama-3-3-70b
export const CV101_TOGETHER_RATE = { input: 1.04, output: 1.04 } as const;
const WALK_EMAIL = `strangerwalk-cv101-${CV101_FROZEN_SPEND.runId}@factorylm.com`;

type TurnScope = { generation: string | null; proof: string | null; remainingMicros?: number | null; zeroCost?: true };
type ProcessSpend = {
  scope: AsyncLocalStorage<TurnScope>;
  usedPaidTurns: number;
  usedZeroCostQuestions: Set<string>;
  noCallViolations: number;
  bookedMicros: number;
};
// The health and chat route bundles must read the same process counters.
const runtime = globalThis as typeof globalThis & { miraCv101FrozenSpend?: ProcessSpend };
const spend = runtime.miraCv101FrozenSpend ??= {
  scope: new AsyncLocalStorage<TurnScope>(),
  usedPaidTurns: 0,
  usedZeroCostQuestions: new Set(),
  noCallViolations: 0,
  bookedMicros: 0,
};

export function cv101ProofKey(): Buffer | null {
  const value = process.env.MIRA_CV101_SPEND_PROOF_KEY;
  return value && /^[a-f0-9]{64}$/.test(value) ? Buffer.from(value, "hex") : null;
}

function cv101ProofMac(key: Buffer, generation: string, reservationId: number): Buffer {
  const payload = JSON.stringify(["mira-cv101-spend-v1", CV101_FROZEN_SPEND.runId, generation, reservationId]);
  return createHmac("sha256", key).update(payload).digest();
}

/** The trusted walker signs once after its successful canonical reservation. */
export function signCv101GrantProof(key: Buffer, generation: string, reservationId: number): string {
  if (!Number.isSafeInteger(reservationId) || reservationId < 1) throw new Error("invalid CV-101 campaign reservation ID");
  return `${reservationId}.${cv101ProofMac(key, generation, reservationId).toString("hex")}`;
}

export function validCv101GrantProof(proof: string | null, generation: string): boolean {
  const key = cv101ProofKey();
  const parts = proof?.match(/^([1-9][0-9]{0,15})\.([a-f0-9]{64})$/);
  if (!key || !parts) return false;
  const reservationId = Number(parts[1]);
  if (!Number.isSafeInteger(reservationId)) return false;
  return timingSafeEqual(cv101ProofMac(key, generation, reservationId), Buffer.from(parts[2], "hex"));
}

export function cv101StageGrant() {
  return environmentName() === "staging" && process.env.MIRA_CV101_SPEND_GRANT === CV101_FROZEN_SPEND.runId && cv101ProofKey()
    ? CV101_FROZEN_SPEND
    : null;
}

export function cv101AvailableTurns(): number | undefined {
  return cv101StageGrant() ? CV101_FROZEN_SPEND.turns - spend.usedPaidTurns - spend.usedZeroCostQuestions.size : undefined;
}

export function cv101BookedMicros(): number | undefined {
  return cv101StageGrant() ? spend.bookedMicros : undefined;
}

export function cv101NoCallViolations(): number | undefined {
  return cv101StageGrant() ? spend.noCallViolations : undefined;
}

export function withCv101SpendScope<T>(generation: string | null, run: () => T, proof: string | null = null): T {
  if (generation === null && !cv101StageGrant()) return run();
  return spend.scope.run({ generation, proof }, run);
}

export function admitCv101Turn(
  email: string | undefined,
  deploymentGeneration: string,
  message: string,
  qualificationReady: boolean,
): string | null {
  const turn = spend.scope.getStore();
  const isWalk = email === WALK_EMAIL;
  if (!isWalk && turn?.generation == null) {
    if (turn) turn.remainingMicros = null;
    return null;
  }
  if (!qualificationReady || !cv101StageGrant()) return "cv101_spend_grant_inactive";
  if (!isWalk) return "cv101_spend_wrong_account";
  if (!turn || turn.generation !== deploymentGeneration) return "cv101_spend_wrong_generation";
  if (!validCv101GrantProof(turn.proof, deploymentGeneration)) return "cv101_spend_invalid_proof";
  if (zeroCostQuestions.has(message)) {
    if (spend.usedZeroCostQuestions.has(message)) return "cv101_spend_turn_limit";
    spend.usedZeroCostQuestions.add(message);
    turn.zeroCost = true;
    turn.remainingMicros = 0;
    return null;
  }
  if (spend.usedPaidTurns >= CV101_FROZEN_SPEND.paidTurns) return "cv101_spend_turn_limit";
  spend.usedPaidTurns += 1;
  turn.remainingMicros = CV101_FROZEN_SPEND.microsPerTurn;
  return null;
}

type Provider = { name: string; model: string; providerRouting?: Record<string, unknown> };

function knownAttemptMicros(provider: Provider, input: number, output: number): number {
  const { name, model } = provider;
  if (name === "OpenAI" && model === "gpt-5.4-mini") {
    const accountQuote = openAiRunBudget().estimateUsd(input, output, model) * 1e6;
    return Math.max(accountQuote, 0.75 * input + 4.5 * output);
  }
  if (name === "OpenRouter" && model === OPENROUTER_TEXT_MODEL) {
    const limit = provider.providerRouting?.max_price as Record<string, unknown> | undefined;
    const { input: inputRate, output: outputRate } = OPENROUTER_TEXT_PRICE_CEILING;
    if (limit?.prompt === inputRate && limit.completion === outputRate && limit.request === 0) {
      return inputRate * input + outputRate * output;
    }
  }
  if (name === "Groq" && (model === "openai/gpt-oss-120b" || model === "openai/gpt-oss-20b")) {
    // This upper rate covers both Groq endpoints.
    return 0.15 * input + 0.75 * output;
  }
  if (name === "Together" && model === "meta-llama/Llama-3.3-70B-Instruct-Turbo") {
    return CV101_TOGETHER_RATE.input * input + CV101_TOGETHER_RATE.output * output;
  }
  if (name === "Jev" && model === "jev-1.13.0" && input <= CV101_JEV_BOOK.inputTokens && output === 0) {
    return CV101_JEV_BOOK.inputUsdPerMtok * input;
  }
  return Infinity;
}

/** The advertised answer cascade must include a provider the exact meter can book. */
export function cv101AnswerProviderBookable(provider: Provider): boolean {
  return Number.isFinite(knownAttemptMicros(provider, 1, 1));
}

/** Book the cost of the real request before dispatch. Ambiguous responses and
 * retries keep the initial booking, so each additional attempt needs room. */
export function bookCv101ProviderAttempt(provider: Provider, input: number, output: number): boolean {
  const turn = spend.scope.getStore();
  if (!turn || turn.remainingMicros === null) return true;
  if (turn.zeroCost) {
    spend.noCallViolations += 1;
    return false;
  }
  if (turn.remainingMicros === undefined) return false;
  if (!Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(output) || output < 0) return false;
  const micros = Math.ceil(knownAttemptMicros(provider, input, output));
  if (!Number.isSafeInteger(micros) || micros > turn.remainingMicros) return false;
  turn.remainingMicros -= micros;
  spend.bookedMicros += micros;
  return true;
}

export function resetCv101TurnsForTests(): void {
  spend.usedPaidTurns = 0;
  spend.usedZeroCostQuestions.clear();
  spend.noCallViolations = 0;
  spend.bookedMicros = 0;
}
