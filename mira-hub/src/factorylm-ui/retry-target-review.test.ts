import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { heldEvidenceNote, heldQuestionForSend, retryTargetCheck, targetReviewMessage, withoutScope, scopedChatBody, recordBenchScope, type BenchScopes, type BenchState } from "./bench-components-logic";

/**
 * Tablet semantic-retry gap: a question asked about "the selected component" was refused
 * (selection_changed) because another screen cleared the selection. Retry re-scoped it from
 * what the header showed now — the whole machine — and sent it with no review, so the
 * technician got a whole-machine answer to a component question. The retry must be held:
 * both targets named, the question kept, and only a fresh Send asks it about the new one.
 *
 * Run: npx vitest run src/factorylm-ui/retry-target-review.test.ts
 */
const SEL = { notebookId: "nb-1", threadId: "th-1" };
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const COMPONENTS = [
  { id: A, label: "VFD1 · AutomationDirect GS10" },
  { id: B, label: "PLC1 · Allen-Bradley Micro820" },
];
const selected = (componentId: string, version: number) =>
  ({ selection: { componentId, revision: 1, selectedAt: "2026-11-15T04:00:00.000Z", version }, selectionVersion: version, components: COMPONENTS }) as unknown as BenchState;
const cleared = (version: number) => ({ selection: null, selectionVersion: version, components: COMPONENTS }) as unknown as BenchState;

/** The scope the refused question carried: VFD1 at version 4. */
const REFUSED = { threadId: "th-1", componentId: A, selectionVersion: 4 };

describe("retry after the question's target moved (tablet semantic-retry gap)", () => {
  it("another screen cleared the selection: no silent whole-machine retry; both targets are named", () => {
    const check = retryTargetCheck(REFUSED, cleared(5));
    expect(check.kind).toBe("review");
    if (check.kind !== "review") return;
    expect(check.review).toEqual({ from: "VFD1 · AutomationDirect GS10", to: "the whole machine" });
    expect(targetReviewMessage(check.review)).toBe(
      "This question was asked about VFD1 · AutomationDirect GS10. The question target is now the whole machine. Check the target, then press Send to ask about the whole machine.",
    );
  });

  it("another screen picked a different component: held for review too", () => {
    const check = retryTargetCheck(REFUSED, selected(B, 5));
    expect(check).toEqual({ kind: "review", review: { from: "VFD1 · AutomationDirect GS10", to: "PLC1 · Allen-Bradley Micro820" } });
  });

  it("control: same component, only the version moved — retry is allowed", () => {
    expect(retryTargetCheck(REFUSED, selected(A, 5))).toEqual({ kind: "retry" });
  });

  it("control: a failure that was not a target refusal retries as before", () => {
    expect(retryTargetCheck(undefined, cleared(5))).toEqual({ kind: "retry" });
  });

  it("before the panel has re-read the selection, neither retry nor review is offered", () => {
    expect(retryTargetCheck(REFUSED, undefined)).toEqual({ kind: "loading" });
  });

  it("a whole-machine question whose target became a component is held for review", () => {
    const check = retryTargetCheck({ threadId: "th-1", componentId: null, selectionVersion: 4 }, selected(A, 5));
    expect(check).toEqual({ kind: "review", review: { from: "the whole machine", to: "VFD1 · AutomationDirect GS10" } });
  });

  it("checklist unavailable (404/503) counts as the whole machine", () => {
    expect(retryTargetCheck(REFUSED, null)).toEqual({ kind: "review", review: { from: "the component it was asked about", to: "the whole machine" } });
  });

  it("the fresh Send after review carries the new scope, the new version, and the held attachment", () => {
    // The held body is the original question without its refused scope (hub-host keeps withoutScope(body)).
    const held = withoutScope({ message: "what fuse does the selected component take?", visualEvidence: { fileId: "f-1", capturedAt: "2026-11-15T04:00:00.000Z" }, componentSelection: REFUSED });
    const scopes: BenchScopes = new Map();
    recordBenchScope(scopes, SEL, cleared(5));
    const out = scopedChatBody(held, SEL, scopes);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.body).toEqual({
      message: "what fuse does the selected component take?",
      visualEvidence: { fileId: "f-1", capturedAt: "2026-11-15T04:00:00.000Z" },
      componentSelection: { threadId: "th-1", componentId: null, selectionVersion: 5 },
    });
  });
});

describe("the fresh Send after review", () => {
  const failed = { body: { message: "what fuse does the selected component take?", visualEvidence: { fileId: "f-1", capturedAt: "t" } }, question: "what fuse does the selected component take?", refusedScope: REFUSED };
  const review = retryTargetCheck(REFUSED, cleared(5));

  it("asks the held question, attachment rider included", () => {
    expect(heldQuestionForSend(failed, review, "what fuse does the selected component take?", 0)).toBe(failed.body);
  });
  it("control: an edited question is a new question (ordinary send)", () => {
    expect(heldQuestionForSend(failed, review, "what fuse does VFD1 take?", 0)).toBeNull();
  });
  it("control: a new attachment makes it a new send", () => {
    expect(heldQuestionForSend(failed, review, failed.question, 1)).toBeNull();
  });
  it("control: no review pending (same target) — not intercepted", () => {
    expect(heldQuestionForSend(failed, retryTargetCheck(REFUSED, selected(A, 5)), failed.question, 0)).toBeNull();
  });
});

describe("the held photo is shown while the question waits for review (#5562)", () => {
  const failed = { body: { message: "what is this bracket for?", visualEvidence: { fileId: "f-1", capturedAt: "t" } }, question: "what is this bracket for?", refusedScope: REFUSED };
  const review = retryTargetCheck(REFUSED, cleared(5));

  it("unchanged question: says the photo is kept and goes with the next Send, and when it would not", () => {
    expect(heldEvidenceNote(failed, review, true)).toBe(
      "Your photo is kept with this question and goes with the next Send to the whole machine, unless you change the question or attach something new.",
    );
  });
  it("edited question: says the kept photo will not go (heldQuestionForSend drops it)", () => {
    const edited = "what is this bracket for on VFD1?";
    expect(heldQuestionForSend(failed, review, edited, 0)).toBeNull();
    expect(heldEvidenceNote(failed, review, false)).toBe(
      "Your photo is kept with the saved question below. Send the saved question to include it.",
    );
  });
  it("control: no photo held, no note", () => {
    expect(heldEvidenceNote({ ...failed, body: { message: failed.question } }, review, true)).toBeNull();
  });
  it("control: no review pending (same target, or not a target refusal), no note", () => {
    expect(heldEvidenceNote(failed, retryTargetCheck(REFUSED, selected(A, 5)), true)).toBeNull();
    expect(heldEvidenceNote({ body: failed.body, question: failed.question }, review, true)).toBeNull();
    expect(heldEvidenceNote(null, null, true)).toBeNull();
  });
});

describe("the host is wired to the hold (source shape, like hub-host-restore-retry)", () => {
  const host = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
  it("Retry is offered only when the target did not move", () => {
    expect(host).toContain('onRetrySendError: recoveryIsVisible && !failedBody?.unposted && retryCheck?.kind === "retry" ? onRetrySendError : null');
    expect(host).toContain('retryTargetCheck(recovery.refusedScope, reviewedBench).kind === "retry"');
    expect(host).toContain("inlineRecoveries.get(turnId)");
    // Recovered (stored / stopped) failures add their own Retry; the machine-held review never does.
    expect(host).toContain("(inlineRecoveries.size || persistedRetry || recoveryRetries.length > 0) && !sendPaused ? { onRetry }");
    // #4846: the stored-failure Retry exists only while no live failure is held, so a held
    // review (failedBody set, target moved) can never be retried through it.
    expect(host).toMatch(/!failedBody && !state\.sendError\s*\? persistedRetryTarget\(visibleTurns, headerComponentId, detail\.notebook\.asset\?\.entityId\)/);
    // #5746 r6 F7: and not while a composer send is paused; Try again then belongs to that draft.
    expect(host).toContain("...(!sendPaused && (failedBody || attachmentRecoveries?.length) ? { onRetrySendError:");
  });
  it("a target refusal keeps the refused scope and the review message is shown", () => {
    expect(host).toMatch(/refusedScope \? \{ refusedScope \} : \{\}/);
    expect(host).toMatch(/targetReviewMessage\(retryCheck\.review\)/);
  });
  it("the banner is told it is a target review, so it offers no Try again (#5557)", () => {
    expect(host).toMatch(/\.\.\.\(reviewMessage \? \{ targetReview: reviewMessage \} : \{\}\)/);
  });
  it("the held-photo note sits beside the composer, read from the live draft (#5562)", () => {
    expect(host).toMatch(/heldEvidenceNote\(draftRecovery, draftRetryCheck, true\)/);
    expect(host).toContain('aria-label="Kept with this question">{heldNote}');
  });
  it("Send routes the held question through heldQuestionForSend", () => {
    expect(host).toMatch(/const held = heldQuestionForSend\(draftRecovery, draftRetryCheck, q, files\.length\);/);
  });
});
