/**
 * CHUNK 6 Composer & Retry UX regression suite:
 * - #6509: "Retry saved question" and "Discard saved question" rendered as separate spaced 44px buttons
 * - #6438: Opening a thread whose latest turn answered does not show a stale error banner from an earlier failed turn
 * - #6473: A later network error never surfaces an older superseded failed turn in the saved-question recovery box
 * - #4798: Typing a next question while MIRA is answering shows a visible status hint and styles Stop distinctly from Send
 * - #6541 R1 F1–F5: delayed refresh preservation, cross-tab newer-send preservation, 50-turn rolling window &
 *   newer-answer-before-error cleanup, exact confirmation draft clearing, and waitingToSend vs busy hint distinction.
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
  isRecoveryOlderThan,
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

describe("#6438 & #6473 — superseded failed turns never pollute composer error banner or saved-question box", () => {
  it("marks earlier error turns as superseded once a newer turn in the thread completes", () => {
    const turns = [
      persistedTurn("req-phone-err-1", "error"),
      persistedTurn("req-desktop-ok-2", "answered"),
    ];
    expect(supersededErrorRequestIds(turns).has("req-phone-err-1")).toBe(true);
    expect(supersededErrorRequestIds(turns).has("req-desktop-ok-2")).toBe(false);
  });

  it("keeps the latest error turn eligible when no newer turn has completed after it", () => {
    const turns = [
      persistedTurn("req-ok-1", "answered"),
      persistedTurn("req-latest-err-2", "error"),
    ];
    expect(supersededErrorRequestIds(turns).has("req-latest-err-2")).toBe(false);
  });

  it("treats a safety_stop turn as a newer completed turn that supersedes an earlier error", () => {
    const turns = [
      persistedTurn("req-err-1", "error"),
      persistedTurn("req-safety-2", "error", [{ kind: "safety_stop" }]),
    ];
    expect(supersededErrorRequestIds(turns).has("req-err-1")).toBe(true);
    expect(supersededErrorRequestIds(turns).has("req-safety-2")).toBe(false);
  });

  it("R1 F1: preserves a newer failed send B when a delayed detail refresh delivers already-known earlier answer A", () => {
    const turnsAfterDelayedRefresh = [
      persistedTurn("req-A", "answered", [], { id: "turn-A", createdAt: "2026-12-11T02:10:00.000Z" }),
    ];
    // B started after A finished (so A's request ID was already retained in precedingRequestIds)
    const failedB: HubSendRecovery = {
      body: { ...chatBodyFor("photo follow-up B", [], [], SEL), clientRequestId: "req-B" },
      question: "photo follow-up B",
      error: "network error",
      createdAt: "2026-12-11T02:11:00.000Z",
      precedingRequestIds: ["req-A"],
      precedingTurnIds: [],
    };
    expect(isPendingSendSuperseded(failedB, turnsAfterDelayedRefresh, undefined)).toBe(false);

    const threadId = shellThreadId(SEL);
    const opened = hubHostReducer(initialHubShellState(), openThreadAction(SEL, AT));
    const withB = hubHostReducer(opened, {
      type: "recover-send",
      threadId,
      restoreDraft: true,
      recovery: failedB,
    });
    const afterRefresh = hubHostReducer(withB, {
      type: "reconcile-send",
      threadId,
      requestIds: new Set(["req-A"]),
      turns: turnsAfterDelayedRefresh,
    });
    expect(afterRefresh.sendRecoveryByThread?.get(threadId)?.map((r) => r.body.clientRequestId)).toEqual(["req-B"]);
  });

  it("R1 F2: older tab A succeeding only clears strictly older recoveries and preserves newer failed send B", () => {
    const threadId = shellThreadId(SEL);
    const opened = hubHostReducer(initialHubShellState(), openThreadAction(SEL, AT));
    const oldFailed: HubSendRecovery = {
      body: { ...chatBodyFor("old phone question", [], [], SEL), clientRequestId: "req-old" },
      question: "old phone question",
      error: "Could not complete — Retry",
      createdAt: "2026-12-11T02:00:00.000Z",
      fromReload: true,
    };
    const newerTabB: HubSendRecovery = {
      body: { ...chatBodyFor("newer tab B question", [], [], SEL), clientRequestId: "req-tab-B" },
      question: "newer tab B question",
      error: "network error",
      createdAt: "2026-12-11T02:10:05.000Z",
    };
    let state = hubHostReducer(opened, { type: "recover-send", threadId, restoreDraft: false, recovery: oldFailed });
    state = hubHostReducer(state, { type: "recover-send", threadId, restoreDraft: false, recovery: newerTabB });

    // Tab A started at 02:10:00 (after req-old, before req-tab-B) and now finishes
    const tabAStartedAt = "2026-12-11T02:10:00.000Z";
    expect(isRecoveryOlderThan(oldFailed, tabAStartedAt)).toBe(true);
    expect(isRecoveryOlderThan(newerTabB, tabAStartedAt)).toBe(false);

    const afterTabA = hubHostReducer(state, {
      type: "clear-stale-recoveries",
      threadId,
      supersededBefore: tabAStartedAt,
    });
    expect(afterTabA.sendRecoveryByThread?.get(threadId)?.map((r) => r.body.clientRequestId)).toEqual(["req-tab-B"]);
  });

  it("R1 F3: supersedes stale unposted sends across a rolling 50-turn window AND when a newer answer is followed by a newer error", () => {
    // 50-turn rolling window: original 50 turns t1..t50; newer turn t51 succeeded on another device -> window is t2..t51 (still 50!)
    const priorIds = Array.from({ length: 50 }, (_, i) => `turn-${i + 1}`);
    const priorReqs = Array.from({ length: 50 }, (_, i) => `req-${i + 1}`);
    const rollingWindow = [
      ...Array.from({ length: 49 }, (_, i) =>
        persistedTurn(`req-${i + 2}`, "answered", [], { id: `turn-${i + 2}`, createdAt: "2026-12-11T02:00:00.000Z" }),
      ),
      persistedTurn("req-51", "answered", [], { id: "turn-51", createdAt: "2026-12-11T02:05:00.000Z" }),
    ];
    const stale50: HubSendRecovery = {
      body: { ...chatBodyFor("stale 50-turn draft", [], [], SEL), clientRequestId: "req-unposted-50" },
      question: "stale 50-turn draft",
      error: "Not sent — Retry",
      createdAt: "2026-12-11T02:01:00.000Z",
      precedingTurnIds: priorIds,
      precedingRequestIds: priorReqs,
    };
    expect(isPendingSendSuperseded(stale50, rollingWindow, undefined)).toBe(true);

    // Shorter thread: [prior, newer_answer, newer_error] -> still superseded!
    const turnsWithLaterError = [
      persistedTurn("req-1", "answered", [], { id: "turn-1", createdAt: "2026-12-11T02:00:00.000Z" }),
      persistedTurn("req-2", "answered", [], { id: "turn-2", createdAt: "2026-12-11T02:05:00.000Z" }),
      persistedTurn("req-3", "error", [], { id: "turn-3", createdAt: "2026-12-11T02:06:00.000Z" }),
    ];
    const staleBeforeLaterErr: HubSendRecovery = {
      body: { ...chatBodyFor("stale before newer ok + err", [], [], SEL), clientRequestId: "req-stale" },
      question: "stale before newer ok + err",
      error: "Not sent — Retry",
      createdAt: "2026-12-11T02:01:00.000Z",
      precedingTurnIds: ["turn-1"],
      precedingRequestIds: ["req-1"],
    };
    expect(isPendingSendSuperseded(staleBeforeLaterErr, turnsWithLaterError, undefined)).toBe(true);

    // Control: fresh unposted send created AFTER req-2/req-3 is NOT superseded
    const freshSend: HubSendRecovery = {
      body: { ...chatBodyFor("fresh draft", [], [], SEL), clientRequestId: "req-fresh" },
      question: "fresh draft",
      error: "Not sent — Retry",
      createdAt: "2026-12-11T02:07:00.000Z",
      precedingTurnIds: ["turn-1", "turn-2", "turn-3"],
      precedingRequestIds: ["req-1", "req-2", "req-3"],
    };
    expect(isPendingSendSuperseded(freshSend, turnsWithLaterError, undefined)).toBe(false);
  });

  it("R1 F4: exact terminal confirmation clears an untouched restored draft via sent-draft while keeping an edited draft", () => {
    const threadId = shellThreadId(SEL);
    const opened = hubHostReducer(initialHubShellState(), openThreadAction(SEL, AT));
    const body = { ...chatBodyFor("valve plug torque?", [], [], SEL), clientRequestId: "req-confirm-1" };
    const recovery: HubSendRecovery = {
      body,
      question: body.message,
      error: "Not sent — Retry",
      fromReload: true,
      createdAt: "2026-12-11T02:00:00.000Z",
      precedingTurnIds: [],
      precedingRequestIds: [],
    };
    const confirmedTurns = [
      persistedTurn("req-confirm-1", "answered", [], { id: "turn-confirm-1", createdAt: "2026-12-11T02:00:01.000Z" }),
    ];

    // Case A: restored draft untouched -> exact confirmation MUST clear composer draft
    const restored = hubHostReducer(opened, { type: "recover-send", threadId, restoreDraft: true, recovery });
    expect(restored.draft).toBe("valve plug torque?");
    const afterConfirm = hubHostReducer(restored, {
      type: "reconcile-send",
      threadId,
      requestIds: new Set(["req-confirm-1"]),
      turns: confirmedTurns,
    });
    expect(afterConfirm.sendRecoveryByThread?.has(threadId)).toBe(false);
    expect(afterConfirm.draft).toBe("");

    // Case B: technician edited the draft before confirmation arrived -> edited draft MUST survive
    const edited = hubHostReducer(restored, { type: "set-draft", draft: "valve plug torque on QT-7.5?" });
    const afterConfirmEdited = hubHostReducer(edited, {
      type: "reconcile-send",
      threadId,
      requestIds: new Set(["req-confirm-1"]),
      turns: confirmedTurns,
    });
    expect(afterConfirmEdited.sendRecoveryByThread?.has(threadId)).toBe(false);
    expect(afterConfirmEdited.draft).toBe("valve plug torque on QT-7.5?");
  });

  it("reconcile-send clears superseded error recoveries and clears their stale composer banner (#6438)", () => {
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

  it("clear-stale-recoveries drops older failed questions once a later send succeeds (#6473)", () => {
    const threadId = shellThreadId(SEL);
    const opened = hubHostReducer(initialHubShellState(), openThreadAction(SEL, AT));
    const oldBody = { ...chatBodyFor("new motr. how do i start it 1st time??", [], [], SEL), clientRequestId: "req-phone-1" };
    const withOld = hubHostReducer(opened, {
      type: "recover-send",
      threadId,
      restoreDraft: false,
      recovery: {
        body: oldBody,
        question: oldBody.message,
        error: "Could not complete — Retry",
        createdAt: "2026-12-11T02:00:00.000Z",
        fromReload: true,
      },
    });

    const afterSuccess = hubHostReducer(withOld, {
      type: "clear-stale-recoveries",
      threadId,
      supersededBefore: "2026-12-11T02:05:00.000Z",
    });
    expect(afterSuccess.sendRecoveryByThread?.has(threadId)).toBe(false);
    expect(afterSuccess.sendError).toBeNull();

    const newBody = { ...chatBodyFor("286T motor regreasing interval?", [], [], SEL), clientRequestId: "req-desk-3" };
    const afterNetErr = hubHostReducer(afterSuccess, {
      type: "recover-send",
      threadId,
      restoreDraft: true,
      recovery: {
        body: newBody,
        question: newBody.message,
        createdAt: "2026-12-11T02:06:00.000Z",
        error: "network error",
      },
    });
    expect(afterNetErr.sendRecoveryByThread?.get(threadId)?.map((r) => r.question)).toEqual([
      "286T motor regreasing interval?",
    ]);
  });
});

describe("#4798 & R1 F5 — busy draft hint distinguishes active answering from waitingToSend, plus distinct Stop styling", () => {
  it("shows the answering follow-up hint only while busy, and a waiting-to-send hint while waitingToSend", () => {
    expect(isBusyDraftHintVisible(true, "next question")).toBe(true);
    expect(isBusyDraftHintVisible(true, "   ")).toBe(false);
    expect(isBusyDraftHintVisible(false, "next question")).toBe(false);

    expect(busyDraftHintText(false, false, "next question")).toBeNull();
    expect(busyDraftHintText(true, false, "   ")).toBeNull();
    expect(busyDraftHintText(true, false, "next question")).toContain("MIRA is still answering");
    expect(busyDraftHintText(false, true, "first question")).toContain("Waiting for this conversation to finish loading");
    expect(busyDraftHintText(false, true, "first question")).not.toContain("MIRA is still answering");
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

  it("hub-host.tsx wires the recovery actions container, busy/waiting hint, and anchor-guarded cleanup", () => {
    const host = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
    expect(host).toContain("HUB_COMPOSER_POLISH_CSS");
    expect(host).toContain('className="hub-recovery__actions"');
    expect(host).toContain('className="hub-recovery__btn hub-recovery__btn--primary"');
    expect(host).toContain('className="hub-recovery__btn"');
    expect(host).toContain('data-testid="busy-draft-hint"');
    expect(host).toContain("busyDraftHintText(busy, waitingToSend");
    expect(host).toContain("isPendingSendSuperseded(");
    expect(host).toContain("isRecoveryOlderThan(");
    expect(host).toContain("supersededErrorRequestIds(");
    expect(host).toContain('type: "clear-stale-recoveries"');
  });
});
