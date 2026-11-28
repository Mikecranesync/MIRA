/**
 * #6047: record-only ("shadow") adapter for the round-3 step-support rule (redraft-step-support.ts).
 *
 * Off unless NOTEBOOK_REDRAFT_STEP_SUPPORT is exactly "shadow". When on, it runs the rule once on a redraft that
 * reached the source-support check and returns the rule's verdict as codes and counts: one packet record and two
 * span attributes built from it. It returns no text of the redraft, the question, the identity or the pages.
 *
 * RECORD ONLY. It cannot change the answer, the citations or the answer status, and nothing in the notebook chat
 * route reads what it returns (pinned by __tests__/redraft-step-support-shadow.route-invariant.test.ts). It never
 * throws: a failure inside it becomes `verdict: "error"`, and nothing of the thrown value is kept.
 *
 * It runs in the request, before the answer is sent, so its time is bounded here by size: an input over one of
 * the three limits below is not handed to the rule and is recorded as `error` / `budget`. The rule's own work
 * budget counts loop steps, not time, and its 100,000-character cap still allows a run of several seconds.
 */

import type { RedraftStepSupportShadowRecord } from "./observability/turn-evidence-packet";
import { emptyStepSupportCounts, REDRAFT_STEP_SUPPORT_RULE, stepSupportGaps, type StepSupportGap } from "./redraft-step-support";

export type RedraftStepSupportShadowResult = {
  attrs: Record<string, string | number>;
  record: RedraftStepSupportShadowRecord;
};

// Size limits, in characters (`.length`). An input exactly at a limit is still handed to the rule.
/**
 * The redraft. The largest real redraft measured is 559 characters, so 3,000 is more than five times that. The
 * cost of the worst constructed shape grows with the redraft's length, so halving the limit halves that cost.
 */
export const SHADOW_MAX_ANSWER_CHARS = 3000;
/** The machine's identity: the display name is capped at 200; manufacturer and model have no cap of their own. */
export const SHADOW_MAX_IDENTITY_CHARS = 600;
/** The technician's message. The chat route already rejects a message over 4,000 characters. */
export const SHADOW_MAX_QUESTION_CHARS = 4000;

export function redraftStepSupportMode(): "shadow" | "off" {
  return process.env.NOTEBOOK_REDRAFT_STEP_SUPPORT === "shadow" ? "shadow" : "off";
}

export function shadowRedraftStepSupport(input: {
  /** The redraft the enforced source-support check read. */
  answer: string;
  /** This turn's retrieved chunks: the shape `citationSupportGaps` takes. */
  chunks: Parameters<typeof stepSupportGaps>[1];
  /** The technician's message. */
  question: string;
  /** The machine's own name, as the enforced check is given it. */
  identity: string;
}): RedraftStepSupportShadowResult | null {
  if (redraftStepSupportMode() !== "shadow") return null;
  let record: RedraftStepSupportShadowRecord;
  try {
    const counted = emptyStepSupportCounts();
    const overLimit =
      input.answer.length > SHADOW_MAX_ANSWER_CHARS ||
      input.identity.length > SHADOW_MAX_IDENTITY_CHARS ||
      input.question.length > SHADOW_MAX_QUESTION_CHARS;
    // Over a size limit the rule is not called: recorded as the rule's own budget stop is, with zero counts.
    const gaps: { reason: StepSupportGap["reason"] }[] = overLimit
      ? [{ reason: "budget" }]
      : stepSupportGaps(input.answer, input.chunks, input.question, input.identity, counted);
    // Reason codes only: a gap's citation id is dropped, each code is kept once, in a fixed order.
    const reasons = [...new Set(gaps.map((g) => g.reason))].sort();
    record = {
      rule: REDRAFT_STEP_SUPPORT_RULE,
      // A size limit, the rule's work budget or length cap, and an error inside the rule are inconclusive, not a verdict.
      verdict: reasons.length === 0 ? "would_serve" : reasons.includes("budget") || reasons.includes("error") ? "error" : "would_stop",
      reasons,
      clauses_page: counted.clauses_page,
      clauses_lead_in: counted.clauses_lead_in,
      clauses_safety: counted.clauses_safety,
      clauses_pointer: counted.clauses_pointer,
      clauses_unaccounted: counted.clauses_unaccounted,
    };
  } catch {
    // Zero counts, whatever the rule had counted before it failed; the thrown value could carry text.
    record = {
      rule: REDRAFT_STEP_SUPPORT_RULE,
      verdict: "error",
      reasons: ["error"],
      clauses_page: 0,
      clauses_lead_in: 0,
      clauses_safety: 0,
      clauses_pointer: 0,
      clauses_unaccounted: 0,
    };
  }
  return {
    attrs: {
      "mira.redraft_step_support_shadow.verdict": record.verdict,
      "mira.redraft_step_support_shadow.rule": record.rule,
    },
    record,
  };
}
