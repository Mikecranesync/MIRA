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
 */

import type { RedraftStepSupportShadowRecord } from "./observability/turn-evidence-packet";
import { emptyStepSupportCounts, REDRAFT_STEP_SUPPORT_RULE, stepSupportGaps } from "./redraft-step-support";

export type RedraftStepSupportShadowResult = {
  attrs: Record<string, string | number>;
  record: RedraftStepSupportShadowRecord;
};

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
    const gaps = stepSupportGaps(input.answer, input.chunks, input.question, input.identity, counted);
    // Reason codes only: a gap's citation id is dropped, each code is kept once, in a fixed order.
    const reasons = [...new Set(gaps.map((g) => g.reason))].sort();
    record = {
      rule: REDRAFT_STEP_SUPPORT_RULE,
      // The work budget, the length cap and an error inside the rule are inconclusive, not a verdict.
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
