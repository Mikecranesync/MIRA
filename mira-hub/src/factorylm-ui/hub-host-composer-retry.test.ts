/**
 * CHUNK 6 Composer & Retry UX regression suite:
 * - #6509: "Retry saved question" and "Discard saved question" rendered as separate spaced 44px buttons
 * - #6438: Opening a thread whose latest turn answered does not show a stale error banner from an earlier failed turn
 * - #6473: A later network error never surfaces an older superseded failed turn in the saved-question recovery box
 * - #4798: Typing a next question while MIRA is answering shows a visible status hint and styles Stop distinctly from Send
 * - #6541 R1–R3 F1–F6: strictly server-ordered supersession (zero client-timestamp deletion of unresolved peer retries),
 *   preserved draft ownership until settlement/supersession, and phase-accurate Stop/preparing hints.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HUB_COMPOSER_POLISH_CSS,
  busyDraftHintText,
  chatBodyFor,
  hubHostReducer,
  initialHubShellState,
  isBusyDraftHintVisible,
  isPendingSendSuperseded,
  openThreadAction,
  shellThreadId,
  supersededErrorRequestIds,
  type HubSelection,
  type HubSendRecovery,
  type PersistedTurnLike,
} from "./hub-host-logic";

const SEL: HubSelection = { notebookId: "nb-quincy", threadId: "thread-qt" };
const AT = "2026-12-11T02:13:00.000Z";

function persistedTurn(
  clientRequestId: string | null,
  answerStatus: "answered" | "insufficient_evidence" | "error",
  evidence: unknown[] = [],
  extra: { id?: string; createdAt?: string } = {},
): PersistedTurnLike {
  return {
    id: extra.id ?? `turn-${clientRequestId ?? "anon"}`,
    createdAt: extra.createdAt,
    clientRequestId,
    answerStatus,
    evidence,
  };
}

describe("#6438 & #6473 — server-ordered supersession and safe recovery cleanup", () => {
  it("marks earlier error turns as superseded once a newer turn in the thread completes (even before a trailing error)", () => {
    const turns = [
      persistedTurn("req-phone-err-1", "error"),
      persistedTurn("req-desktop-ok-2", "answered"),
      persistedTurn("req-latest-err-3", "error"),
    ];
    expect(supersededErrorRequestIds(turns).has("req-phone-err-1")).toBe(true);
    expect(supersededErrorRequestIds(turns).has("req-desktop-ok-2")).toBe(false);
    expect(supersededErrorRequestIds(turns).has("req-latest-err-3")).toBe(false);
  });

  it("treats a safety_stop turn as a newer completed turn that supersedes an earlier error", () => {
    const turns = [
      persistedTurn("req-err-1", "error"),
      persistedTurn("req-safety-2", "error", [{ kind: "safety_stop" }]),
    ];
    expect(supersededErrorRequestIds(turns).has("req-err-1")).toBe(true);
    expect(supersededErrorRequestIds(turns).has("req-safety-2")).toBe(false);
  });

  it("R2/R3 F1/F2: preserves an unseen/unposted photo send or peer retry regardless of unrelated completions or clock skew", () => {
    const turnsWithUnseenA = [
      persistedTurn("req-A", "answered", [], { id: "turn-A", createdAt: "2026-12-11T02:00:20.000Z" }),
    ];
    const unpostedB: HubSendRecovery = {
      body: { ...chatBodyFor("photo follow-up B", [], [], SEL), clientRequestId: "req-B" },
      question: "photo follow-up B",
      error: "network error",
    };
    expect(isPendingSendSuperseded(unpostedB, turnsWithUnseenA, undefined)).toBe(false);

    const threadId = shellThreadId(SEL);
    const opened = hubHostReducer(initialHubShellState(), openThreadAction(SEL, AT));
    const withB = hubHostReducer(opened, { type: "recover-send", threadId, restoreDraft: true, recovery: unpostedB });
    const afterRefresh = hubHostReducer(withB, {
      type: "reconcile-send",
      threadId,
      requestIds: new Set(["req-A"]),
      supersededErrorIds: supersededErrorRequestIds(turnsWithUnseenA),
    });
    expect(afterRefresh.sendRecoveryByThread?.get(threadId)?.map((r) => r.body.clientRequestId)).toEqual(["req-B"]);
    expect(afterRefresh.draft).toBe("photo follow-up B");
  });

  it("R2 F6: storage and reducer make the exact same decision when history has [A answered, B replayable error]", () => {
    const turns = [
      persistedTurn("req-A", "answered", [], { id: "turn-A", createdAt: "2026-12-11T02:00:20.000Z" }),
      persistedTurn("req-B", "error", [], { id: "turn-B", createdAt: "2026-12-11T02:00:25.000Z" }),
    ];
    const recB: HubSendRecovery = {
      body: { ...chatBodyFor("B photo question", [], [], SEL), clientRequestId: "req-B" },
      question: "B photo question",
      error: "Could not complete — Retry",
    };
    expect(isPendingSendSuperseded(recB, turns, turns[1])).toBe(false);
    const threadId = shellThreadId(SEL);
    const opened = hubHostReducer(initialHubShellState(), openThreadAction(SEL, AT));
    const withB = hubHostReducer(opened, { type: "recover-send", threadId, restoreDraft: true, recovery: recB });
    const reconciled = hubHostReducer(withB, {
      type: "reconcile-send",
      threadId,
      requestIds: new Set(["req-A", "req-B"]),
      replayableErrorIds: new Set(["req-B"]),
      supersededErrorIds: supersededErrorRequestIds(turns),
    });
    expect(reconciled.sendRecoveryByThread?.get(threadId)?.map((r) => r.body.clientRequestId)).toEqual(["req-B"]);
  });

  it("R2/R3 F4: keeps draft ownership across unrelated retries and clears untouched drafts on exact confirmation or supersession", () => {
    const threadId = shellThreadId(SEL);
    const opened = hubHostReducer(initialHubShellState(), openThreadAction(SEL, AT));
    const bodyB = { ...chatBodyFor("valve plug torque?", [], [], SEL), clientRequestId: "req-B" };
    const bodyA = { ...chatBodyFor("oil filter part?", [], [], SEL), clientRequestId: "req-A" };
    const recB: HubSendRecovery = { body: bodyB, question: bodyB.message, error: "Not sent — Retry", fromReload: true };
    const recA: HubSendRecovery = { body: bodyA, question: bodyA.message, error: "Could not complete — Retry" };

    // Restore B's text, then also have A retried and cleared without disturbing B's draft ownership
    const withB = hubHostReducer(opened, { type: "recover-send", threadId, restoreDraft: true, recovery: recB });
    const withBoth = hubHostReducer(withB, { type: "recover-send", threadId, restoreDraft: false, recovery: recA });
    const afterASettled = hubHostReducer(withBoth, { type: "clear-recovery", threadId, recoveryId: "req-A" });
    expect(afterASettled.sendRecoveryByThread?.get(threadId)?.map((r) => r.body.clientRequestId)).toEqual(["req-B"]);
    expect(afterASettled.draft).toBe("valve plug torque?");

    // Now B's exact confirmation arrives -> untouched B draft clears cleanly
    const afterBConfirmed = hubHostReducer(afterASettled, {
      type: "reconcile-send",
      threadId,
      requestIds: new Set(["req-A", "req-B"]),
    });
    expect(afterBConfirmed.sendRecoveryByThread?.has(threadId)).toBe(false);
    expect(afterBConfirmed.draft).toBe("");

    // Server-ordered supersession retires untouched recovery-owned draft, while preserving technician edits
    const afterSupersede = hubHostReducer(withB, {
      type: "reconcile-send",
      threadId,
      requestIds: new Set(["req-B", "req-C"]),
      supersededErrorIds: new Set(["req-B"]),
    });
    expect(afterSupersede.sendRecoveryByThread?.has(threadId)).toBe(false);
    expect(afterSupersede.draft).toBe("");

    const edited = hubHostReducer(withB, { type: "set-draft", draft: "valve plug torque on QT-7.5?" });
    const afterSupersedeEdited = hubHostReducer(edited, {
      type: "reconcile-send",
      threadId,
      requestIds: new Set(["req-B", "req-C"]),
      supersededErrorIds: new Set(["req-B"]),
    });
    expect(afterSupersedeEdited.sendRecoveryByThread?.has(threadId)).toBe(false);
    expect(afterSupersedeEdited.draft).toBe("valve plug torque on QT-7.5?");
  });

  it("reconcile-send clears superseded error recoveries and clears their stale composer banner (#6438 & #6473)", () => {
    const threadId = shellThreadId(SEL);
    const opened = hubHostReducer(initialHubShellState(), openThreadAction(SEL, AT));
    const oldBody = { ...chatBodyFor("torque on the valve plugs", [], [], SEL), clientRequestId: "req-old-err" };
    const withStale = hubHostReducer(opened, {
      type: "recover-send",
      threadId,
      restoreDraft: false,
      recovery: { body: oldBody, question: oldBody.message, error: "Could not complete — Retry", fromReload: true },
    });
    expect(withStale.sendError).toBe("Could not complete — Retry");

    const reconciled = hubHostReducer(withStale, {
      type: "reconcile-send",
      threadId,
      requestIds: new Set(["req-old-err", "req-newer-ok"]),
      replayableErrorIds: new Set(["req-old-err"]),
      supersededErrorIds: new Set(["req-old-err"]),
    });
    expect(reconciled.sendRecoveryByThread?.has(threadId)).toBe(false);
    expect(reconciled.sendError).toBeNull();
  });
});

describe("#4798 & R2/R3 F5 — phase-accurate hint (preparing vs waiting vs uploading vs answering) and distinct Stop styling", () => {
  it("only promises Stop cancels cancellable operations and describes uncancellable project setup honestly", () => {
    expect(isBusyDraftHintVisible(true, "next question")).toBe(true);
    expect(isBusyDraftHintVisible(true, "   ")).toBe(false);
    expect(isBusyDraftHintVisible(false, "next question")).toBe(false);

    expect(busyDraftHintText("idle", "next question")).toBeNull();
    expect(busyDraftHintText("answering", "   ")).toBeNull();
    expect(busyDraftHintText("preparing", "follow-up")).toContain("Setting up your new project");
    expect(busyDraftHintText("preparing", "follow-up")).not.toContain("Stop");
    expect(busyDraftHintText("waiting", "first question")).toContain("Waiting for this conversation to finish loading");
    expect(busyDraftHintText("uploading", "follow-up")).toContain("Uploading your attachment");
    expect(busyDraftHintText("uploading", "follow-up")).not.toContain("MIRA is still answering");
    expect(busyDraftHintText("answering", "follow-up")).toContain("MIRA is still answering");
  });

  it("styles the Stop button distinctly from Send using design tokens (no hardcoded hex)", () => {
    expect(HUB_COMPOSER_POLISH_CSS).toContain('.fl-composer__send[aria-label="Stop"]');
    expect(HUB_COMPOSER_POLISH_CSS).toContain("var(--fl-workspace-fault)");
    expect(HUB_COMPOSER_POLISH_CSS).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});

describe("#6509 — Retry saved question and Discard saved question are separated, styled buttons", () => {
  it("defines spaced 44px button classes with design tokens (no hardcoded hex)", () => {
    expect(HUB_COMPOSER_POLISH_CSS).toContain(".hub-recovery__actions");
    expect(HUB_COMPOSER_POLISH_CSS).toContain("gap: var(--fl-workspace-space-2)");
    expect(HUB_COMPOSER_POLISH_CSS).toContain(".hub-recovery__btn");
    expect(HUB_COMPOSER_POLISH_CSS).toContain("44px");
    expect(HUB_COMPOSER_POLISH_CSS).toContain(".hub-recovery__btn--primary");
    expect(HUB_COMPOSER_POLISH_CSS).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it("hub-host.tsx wires the recovery actions container, phase-driven hint, and server-ordered supersession", () => {
    const host = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
    expect(host).toContain("HUB_COMPOSER_POLISH_CSS");
    expect(host).toContain('className="hub-recovery__actions"');
    expect(host).toContain('className="hub-recovery__btn hub-recovery__btn--primary"');
    expect(host).toContain('className="hub-recovery__btn"');
    expect(host).toContain('data-testid="busy-draft-hint"');
    expect(host).toContain("busyDraftHintText(activeBusyPhase");
    expect(host).toContain("isPendingSendSuperseded(");
    expect(host).toContain("supersededErrorRequestIds(");
  });
});
