/**
 * Paid-turn admission for the CV-101 / Level-3 journey (cv101-journey.spec.ts). Pure, so the rule
 * is unit-tested on its own: the same per-dispatch check the stranger walk makes (walk.spec.ts),
 * applied to every paid turn the journey sends, including the one it cancels.
 */
import type { BrowserContext, Page, Route } from "@playwright/test";
import { CV101_FROZEN_SPEND, CV101_GENERATION_HEADER, CV101_JEV_BOOK, CV101_PROOF_HEADER } from "../../src/capabilities/cv101-frozen-spend";
import type { InferenceFingerprintSummary } from "../../src/lib/inference/runtime-identity";
import { checkFingerprint, noCallCreditTrace, runtimeDrift, type BudgetMeter, type Identity, type LedgerReceipt, type RuntimeIdentity } from "./staging";

/**
 * The paid turn admitted but not yet reconciled against the ledger, per meter. Every admitted turn
 * is unconfirmed spend until reconcilePaidTurn() verifies it: while one is open no further turn is
 * admitted and the reservation is never settled down. This one rule covers a cancelled turn (S17,
 * Codex r3 F1), a turn whose step threw after Send (r4 F15) and any exit in between.
 */
const openTurn = new WeakMap<object, { id: string; usd: number }>();
const seenTraces = new WeakMap<BudgetMeter, Set<string>>();

export class PaidTurnBlockedError extends Error {}

/** Rewrite only a booked dispatch. Older Hub builds do not serve this route. */
export function fundedNotebookChatUrl(url: URL): URL {
  const funded = new URL(url);
  funded.pathname = funded.pathname.replace(/\/chat(\/?)$/, "/cv101-funded/chat$1");
  return funded;
}

/** Tie the spend booking to the browser request across the whole journey and its restart. */
export function chatDispatchGuard(meter: BudgetMeter, base: string, paid: boolean, funded?: { generation: string; proof: string }) {
  const origin = new URL(base).origin;
  const notebookChat = /^\/(?:hub\/)?api\/equipment-notebooks\/[^/]+\/chat\/?$/;
  let authorized: { stepId: string; page: Page; question: string } | null = null;
  let blocked = 0;
  const handle = async (route: Route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    if (!paid) return route.abort();

    const booking = authorized;
    authorized = null;
    const stepId = openTurn.get(meter)?.id;
    const url = new URL(request.url());
    if (booking && booking.stepId === stepId && !meter.unbounded && url.origin === origin && notebookChat.test(url.pathname)) {
      try {
        if (request.frame().page() === booking.page && request.postDataJSON()?.message === booking.question) {
          if (funded) {
            const headers = await request.allHeaders();
            return route.fallback({
              url: fundedNotebookChatUrl(url).href,
              headers: { ...headers, [CV101_GENERATION_HEADER]: funded.generation, [CV101_PROOF_HEADER]: funded.proof },
            });
          }
          return route.fallback();
        }
      } catch {
        // A request without a usable frame or JSON body cannot use this booking.
      }
    }
    blocked++;
    meter.halt(stepId ?? "unbooked-chat", "blocked an unexpected browser chat POST");
    return route.abort();
  };
  return {
    get blocked() { return blocked; },
    arm(stepId: string, page: Page, question: string) {
      if (!paid || authorized || openTurn.get(meter)?.id !== stepId || meter.unbounded) {
        throw new Error("cannot arm a browser chat POST without a new open booking");
      }
      authorized = { stepId, page, question };
    },
    install(ctx: Pick<BrowserContext, "route">) {
      return ctx.route((url) => /\/chat\/?$/.test(url.pathname), handle);
    },
  };
}

/** A reload may read a saved answer, but it has no booking for a new chat POST. */
export async function withReadOnlyChatReload<T>(page: Pick<Page, "route" | "unroute">, capture: () => Promise<T>): Promise<T> {
  const matchesChat = (url: URL) => /\/chat\/?$/.test(url.pathname);
  let attemptedSend = false;
  const guard = (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    attemptedSend = true;
    return route.abort();
  };

  await page.route(matchesChat, guard);
  try {
    const result = await capture();
    if (attemptedSend) throw new Error("Reload attempted to resend a saved question");
    return result;
  } finally {
    await page.unroute(matchesChat, guard);
  }
}


/**
 * Book one paid turn, or throw before anything is sent. Staging that changed since the run was
 * priced (or whose identity cannot be read) halts the meter, so every later turn is refused too:
 * paid1-tablet sent S5b while a6e27e244 was deploying under it.
 */
export function admitPaidTurn(meter: BudgetMeter, start: RuntimeIdentity, now: RuntimeIdentity | null, id: string, usd = meter.perTurn): void {
  const drift = runtimeDrift(start, now);
  if (drift) {
    meter.halt(id, drift);
    throw new Error(`refused before dispatch: ${drift}`);
  }
  const open = openTurn.get(meter);
  if (open) throw new PaidTurnBlockedError(`refused before dispatch: paid turn ${open.id} was never reconciled`);
  if (!meter.canAfford(usd)) throw new PaidTurnBlockedError(meter.unbounded ? `budget stop: ${meter.unbounded} — ${meter.unboundedReason}` : "budget stop: next turn's worst case would cross the run cap");
  meter.book(usd);
  openTurn.set(meter, { id, usd });
}

/** The paid turn this meter admitted and has not reconciled, if any (#6239). */
export function heldTurnOf(meter: BudgetMeter): { id: string; usd: number } | null {
  const open = openTurn.get(meter);
  return open ? { ...open } : null;
}

/**
 * Whether the admitted turn `id` reconciled with verified accounting: its hold is released and the
 * meter did not halt. A lost or unreadable response also releases the hold (the meter halts
 * instead), so a released hold alone does not prove the turn's rows were kept (#6239 r1).
 */
export function reconciledVerified(meter: BudgetMeter, id: string): boolean {
  return openTurn.get(meter)?.id !== id && meter.unbounded === null;
}

/** Verify the admitted turn, and release its hold only for a complete, unique no-call receipt. */
export function reconcilePaidTurn(meter: BudgetMeter, id: string, sse: string | null, ledger: LedgerReceipt | undefined): void {
  const hold = openTurn.get(meter);
  if (hold?.id !== id) return meter.halt(id, "ledger receipt does not match the admitted turn");
  meter.verify(id, sse, ledger?.verdict);
  openTurn.delete(meter);
  if (meter.unbounded !== null) return;
  if (!ledger?.traceId) return meter.halt(id, "ledger receipt has no verified trace");

  if (hold.usd === 0 && !(ledger.verdict.ok && (
    (id === "S5b-caution" && ledger.verdict.kind === "zero_call") ||
    (id === "S12-recall" && ledger.verdict.kind === "served" && ledger.verdict.jobNoteReadback === true)
  ))) {
    return meter.halt(id, "expected a complete deterministic receipt for a zero-cost turn");
  }

  const seen = seenTraces.get(meter) ?? new Set<string>();
  if (seen.has(ledger.traceId)) return meter.halt(id, `reused ledger trace ${ledger.traceId}`);
  seen.add(ledger.traceId);
  seenTraces.set(meter, seen);

  if (ledger.verdict.ok && ledger.verdict.kind !== "served") {
    const creditTrace = noCallCreditTrace(sse, ledger);
    if (!creditTrace) return meter.halt(id, "no-call receipt is incomplete, malformed, or conflicts with the stream");
    if (hold.usd > 0) {
      meter.noCallCredits.push(creditTrace);
      meter.booked = Math.max(0, meter.booked - hold.usd);
    }
  }
}

/** Keep the reservation when the same Hub cannot account for its scoped provider attempts. */
export function cv101SpendProofProblem(
  end: Pick<Identity, "cv101AvailableTurns" | "cv101BookedMicros" | "cv101NoCallViolations"> | null,
  meter: Pick<BudgetMeter, "turns" | "booked" | "reconciledAnswerUsd" | "jevInputTokens">,
): string | null {
  const { cv101AvailableTurns: available, cv101BookedMicros: booked, cv101NoCallViolations: noCallViolations } = end ?? {};
  const { turns, paidTurns, microsPerTurn } = CV101_FROZEN_SPEND;
  if (noCallViolations !== 0) return "missing or failed frozen CV-101 spend proof for no-call steps";
  if (typeof available !== "number" || !Number.isInteger(available) || available < 0 || available > turns
    || typeof booked !== "number" || !Number.isSafeInteger(booked) || booked < 0) {
    return "incomplete frozen CV-101 spend counters from staging";
  }
  const reconciledMicros = Math.round(meter.reconciledAnswerUsd * 1e6) +
    Math.ceil(meter.jevInputTokens * CV101_JEV_BOOK.inputUsdPerMtok);
  if (!Number.isSafeInteger(reconciledMicros) || booked < reconciledMicros) {
    return "frozen CV-101 spend counters are below reconciled provider usage";
  }
  const admitted = turns - available;
  if (meter.turns === turns && admitted !== turns) {
    return "frozen CV-101 spend receipt did not confirm all eight notebook requests";
  }
  if (admitted > meter.turns || booked > Math.min(admitted, paidTurns) * microsPerTurn || booked > Math.round(meter.booked * 1e6)) {
    return "frozen CV-101 spend counters exceed the browser booking";
  }
  return null;
}

/**
 * Whether the run's reservation may be settled down to what was booked. Once the meter lost its
 * bound (usage out of bound or unreadable), booked no longer bounds true spend, so the whole
 * reservation stays counted until reconciled by hand, as the stranger walk does (Codex r2 F1).
 */
export function settlementOf(meter: Pick<BudgetMeter, "unbounded" | "unboundedReason" | "booked" | "turns">, reservedUsd: number, runtimeDrift: string | null = null): { settle: boolean; note: string } {
  if (runtimeDrift) return { settle: false, note: `Staging identity could not be verified (${runtimeDrift}). The full $${reservedUsd.toFixed(2)} reservation stays counted until reconciled by hand.` };
  const open = openTurn.get(meter);
  if (open) return { settle: false, note: `NOT settled: paid turn ${open.id} was sent but never reconciled against the ledger; the full $${reservedUsd.toFixed(2)} reservation stays counted until reconciled by hand` };
  if (meter.unbounded) return { settle: false, note: `NOT settled: meter unbounded at ${meter.unbounded} (${meter.unboundedReason}); the full $${reservedUsd.toFixed(2)} reservation stays counted until reconciled by hand` };
  return { settle: true, note: `settled at $${Math.min(meter.booked, reservedUsd).toFixed(4)} booked over ${meter.turns} turns` };
}

/**
 * The tenant this run's setup token created, read under the token's row lock (the beta-gate
 * provisioner's classifySeededToken). Only that receipt is authority to sweep: an account the token
 * merely signed into is never touched. A read that keeps failing is reported, never read as
 * "no account" (Codex r2 F4).
 */
export async function recoverSetupTenant(classify: () => Promise<string | null>, attempts = 3): Promise<{ tenantId: string | null; error: string | null }> {
  let error: string | null = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return { tenantId: await classify(), error: null };
    } catch (e) {
      error = (e as Error).message;
    }
  }
  return { tenantId: null, error: `setup token receipt unreadable after ${attempts} attempts (${error}); token kept for recovery` };
}

/**
 * CV-101 checks the live Hub's reported request caps, lane flags and prices
 * before making a campaign reservation (#5050, #5051). These declarations
 * are one input to an all-provider cost bound.
 */
export function requireDeployedPricing(fingerprint: unknown, prices: Record<string, { input: number; output: number }>): string {
  const fp = checkFingerprint(fingerprint, prices);
  const refuse = (why: string): never => { throw new Error(`inference fingerprint: ${why} — refusing to spend`); };
  if (!fp.available) return refuse("staging serves none, so its pricing cannot be checked");

  // checkFingerprint validated this structure and the upper limits when present.
  const { summary } = fingerprint as { summary: { notebookMaxOutputTokens?: number; optionalMetered: Record<string, unknown> } };
  const answerCap = summary.notebookMaxOutputTokens;
  if (typeof answerCap !== "number" || !Number.isSafeInteger(answerCap) || answerCap <= 0) {
    return refuse("notebook answer cap is missing or invalid");
  }
  const lanes = summary.optionalMetered;
  const judge = lanes.safetyJudge as { enabled: boolean; maxOutputTokens?: number } | undefined;
  if (!judge) return refuse("safety judge lane is unreported");
  const judgeCap = judge.maxOutputTokens;
  if (judge.enabled && (typeof judgeCap !== "number" || !Number.isSafeInteger(judgeCap) || judgeCap <= 0)) {
    return refuse("safety judge cap is invalid");
  }
  for (const lane of ["jevShadow", "jevDecision"]) {
    if (typeof lanes[lane] !== "boolean") return refuse(`${lane} flag is unreported`);
  }
  const bookedLanes = new Set(["safetyJudge", "queryRewrite", "jevShadow", "jevDecision"]);
  for (const [lane, config] of Object.entries(lanes)) {
    if (bookedLanes.has(lane)) continue;
    if (config && typeof config === "object" && "enabled" in config && config.enabled === false) continue;
    return refuse(`unbooked lane ${lane} is enabled or its status is unknown`);
  }
  return fp.hash;
}

/** Book the deployed hard allowance for every required send before a reservation. */
export function requireCv101FrozenSpend(start: Identity, requiredTurns: number, paidTurns: number): {
  perTurnUsd: number;
  aggregateOutputTokens: number;
} {
  const { inferenceFingerprint: fp, cv101AvailableTurns: availableTurns } = start;
  const summary = (fp as { summary?: Partial<InferenceFingerprintSummary> } | null)?.summary;
  const deployed = summary?.cv101FrozenSpend;
  const aggregateOutputTokens = summary?.maxOutputTokens;
  if (summary?.canonicalSeam !== true || typeof aggregateOutputTokens !== "number" ||
      !Number.isSafeInteger(aggregateOutputTokens) || aggregateOutputTokens <= 0 ||
      deployed?.runId !== CV101_FROZEN_SPEND.runId || deployed.fundedChat !== true ||
      deployed.signedReservation !== true || deployed.turns !== requiredTurns ||
      deployed.turns !== CV101_FROZEN_SPEND.turns || deployed.paidTurns !== paidTurns ||
      deployed.paidTurns !== CV101_FROZEN_SPEND.paidTurns || deployed.limitMicros !== CV101_FROZEN_SPEND.limitMicros ||
      deployed.microsPerTurn !== CV101_FROZEN_SPEND.microsPerTurn ||
      JSON.stringify(deployed.zeroCostSteps) !== JSON.stringify(CV101_FROZEN_SPEND.zeroCostSteps)) {
    throw new Error("Staging does not report the exact enforced CV-101 spend profile — refusing to spend");
  }
  if (availableTurns !== requiredTurns) {
    throw new Error("Staging does not have all eight turns available for CV-101 — refusing to spend");
  }
  if (start.cv101BookedMicros !== 0 || start.cv101NoCallViolations !== 0) {
    throw new Error("Staging has missing or nonzero CV-101 spend counters — refusing to spend");
  }
  return { perTurnUsd: deployed.microsPerTurn / 1e6, aggregateOutputTokens };
}


/** Reprice the observed answer and judge fixture sizes on the already-validated
 * deployed cascades, including one redraft and rejudge. This launch check avoids
 * exhausting the hard allowance on a known fallback scenario. */
export function cv101StressTurnUsd(fp: unknown, prices: Record<string, { input: number; output: number }>): number {
  const { summary } = fp as { summary: InferenceFingerprintSummary };
  const judge = summary.optionalMetered.safetyJudge;
  const laneMicros = (providers: InferenceFingerprintSummary["providers"], input: number, output: number) =>
    providers.reduce((total, { name }) => total + prices[name].input * input + prices[name].output * output, 0);
  const answer = laneMicros(summary.providers, 10_246, summary.notebookMaxOutputTokens!);
  const safety = judge?.enabled ? laneMicros(judge.providers, 13_935, judge.maxOutputTokens) : 0;
  const jev = CV101_JEV_BOOK.inputTokens * CV101_JEV_BOOK.inputUsdPerMtok;
  return 2 * (answer + safety + jev) / 1e6;
}
