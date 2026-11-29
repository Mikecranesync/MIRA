import { AsyncLocalStorage } from "node:async_hooks";
import { environmentName } from "./observability/config";
import { openAiRunBudget } from "./openai-run-budget";
import { OPENROUTER_TEXT_MODEL, OPENROUTER_TEXT_PRICE_CEILING } from "../lib/inference/canonical-cascade";

/** Owner approval in #5232, comment 7258172175, applies to one frozen CV-101 run. */
export const CV101_FROZEN_SPEND = { runId: "grant-7258172175", turns: 8, microsPerTurn: 143_750 } as const;
export const CV101_GENERATION_HEADER = "x-mira-cv101-generation";
// https://docs.typesafe.ai/models#context-length; direct callers keep standard context.
export const CV101_JEV_BOOK = { inputTokens: 65_536, inputUsdPerMtok: 0.042 } as const;
// https://www.together.ai/models/llama-3-3-70b
export const CV101_TOGETHER_RATE = { input: 1.04, output: 1.04 } as const;
const WALK_EMAIL = `strangerwalk-cv101-${CV101_FROZEN_SPEND.runId}@factorylm.com`;

type TurnScope = { generation: string | null; remainingMicros?: number | null };
type ProcessSpend = {
  scope: AsyncLocalStorage<TurnScope>;
  usedTurns: number;
  bookedMicros: number;
};
// The health and chat route bundles must read the same process counters.
const runtime = globalThis as typeof globalThis & { miraCv101FrozenSpend?: ProcessSpend };
const spend = runtime.miraCv101FrozenSpend ??= {
  scope: new AsyncLocalStorage<TurnScope>(),
  usedTurns: 0,
  bookedMicros: 0,
};

export function cv101FrozenSpendProfile() {
  return environmentName() === "staging" && process.env.MIRA_CV101_SPEND_GRANT === CV101_FROZEN_SPEND.runId
    ? CV101_FROZEN_SPEND
    : null;
}

export function cv101AvailableTurns(): number | undefined {
  return cv101FrozenSpendProfile() ? CV101_FROZEN_SPEND.turns - spend.usedTurns : undefined;
}

export function cv101BookedMicros(): number | undefined {
  return cv101FrozenSpendProfile() ? spend.bookedMicros : undefined;
}

export function withCv101SpendScope<T>(generation: string | null, run: () => T): T {
  if (generation === null && !cv101FrozenSpendProfile()) return run();
  return spend.scope.run({ generation }, run);
}

export function admitCv101Turn(email: string | undefined, deploymentGeneration: string): string | null {
  const turn = spend.scope.getStore();
  const isWalk = email === WALK_EMAIL;
  if (!isWalk && turn?.generation == null) {
    if (turn) turn.remainingMicros = null;
    return null;
  }
  if (!cv101FrozenSpendProfile()) return "cv101_spend_grant_inactive";
  if (!isWalk) return "cv101_spend_wrong_account";
  if (!turn || turn.generation !== deploymentGeneration) return "cv101_spend_wrong_generation";
  if (spend.usedTurns >= CV101_FROZEN_SPEND.turns) return "cv101_spend_turn_limit";
  spend.usedTurns += 1;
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

/** Book the cost of the real request before dispatch. Ambiguous responses and
 * retries keep the initial booking, so each additional attempt needs room. */
export function bookCv101ProviderAttempt(provider: Provider, input: number, output: number): boolean {
  const turn = spend.scope.getStore();
  if (!turn || turn.remainingMicros === null) return true;
  if (turn.remainingMicros === undefined) return false;
  if (!Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(output) || output < 0) return false;
  const micros = Math.ceil(knownAttemptMicros(provider, input, output));
  if (!Number.isSafeInteger(micros) || micros > turn.remainingMicros) return false;
  turn.remainingMicros -= micros;
  spend.bookedMicros += micros;
  return true;
}

export function resetCv101TurnsForTests(): void {
  spend.usedTurns = 0;
  spend.bookedMicros = 0;
}
