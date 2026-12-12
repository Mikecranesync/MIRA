/**
 * CHUNK 6 Composer & Retry UX regression suite:
 * - #6509: "Retry saved question" and "Discard saved question" rendered as separate spaced 44px buttons
 * - #6438: Opening a thread whose latest turn answered does not show a stale error banner from an earlier failed turn
 * - #6473: A later network error never surfaces an older superseded failed turn in the saved-question recovery box
 * - #4798: Typing a next question while MIRA is answering shows a visible status hint and styles Stop distinctly from Send
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HUB_COMPOSER_POLISH_CSS,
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
} from "./hub-host-logic";

const SEL: HubSelection = { notebookId: "nb-quincy", threadId: "thread-qt" };
const AT = "2026-12-11T02:13:00.000Z";

function persistedTurn(
  clientRequestId: string | null,
  answerStatus: "answered" | "insufficient_evidence" | "error",
  evidence: unknown[] = [],
) {
  return { clientRequestId, answerStatus, evidence };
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

  it("detects superseded pending sends on reload (both persisted older errors and stale unposted entries)", () => {
    const turns = [
      persistedTurn("req-old-err", "error"),
      persistedTurn("req-newer-ok", "answered"),
    ];
    const oldErrRecovery: HubSendRecovery = {
      body: { ...chatBodyFor("belt tension??", [], [], SEL), clientRequestId: "req-old-err" },
      question: "belt tension??",
      error: "Could not complete — Retry",
      fromReload: true,
    };
    expect(isPendingSendSuperseded(oldErrRecovery, turns, turns[0])).toBe(true);

    // An unposted pending send recorded when turns.length was 0 is superseded once a newer turn answered.
    const oldUnposted: HubSendRecovery = {
      body: { ...chatBodyFor("old draft", [], [], SEL), clientRequestId: "req-never-saved" },
      question: "old draft",
      error: "Not sent — Retry",
      fromReload: true,
      baseTurnCount: 0,
    };
    expect(isPendingSendSuperseded(oldUnposted, turns, undefined)).toBe(true);

    // Control: a fresh F5 right after sending (turns.length still equals baseTurnCount) is NOT superseded.
    const freshReload: HubSendRecovery = {
      body: { ...chatBodyFor("oil change interval?", [], [], SEL), clientRequestId: "req-fresh-f5" },
      question: "oil change interval?",
      error: "Not sent — Retry",
      fromReload: true,
      baseTurnCount: 2,
    };
    expect(isPendingSendSuperseded(freshReload, turns, undefined)).toBe(false);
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

  it("clear-stale-recoveries drops older failed questions once a later send succeeds, so a future network error only shows the new draft (#6473)", () => {
    const threadId = shellThreadId(SEL);
    const opened = hubHostReducer(initialHubShellState(), openThreadAction(SEL, AT));
    const oldBody = { ...chatBodyFor("new motr. how do i start it 1st time??", [], [], SEL), clientRequestId: "req-phone-1" };
    const withOld = hubHostReducer(opened, {
      type: "recover-send",
      threadId,
      restoreDraft: false,
      recovery: { body: oldBody, question: oldBody.message, error: "Could not complete — Retry", fromReload: true },
    });

    // Later desktop turn succeeds -> clears stale recoveries for this thread
    const afterSuccess = hubHostReducer(withOld, { type: "clear-stale-recoveries", threadId });
    expect(afterSuccess.sendRecoveryByThread?.has(threadId)).toBe(false);
    expect(afterSuccess.sendError).toBeNull();

    // Subsequent idle network error on the new 286T draft only holds the 286T draft
    const newBody = { ...chatBodyFor("286T motor regreasing interval?", [], [], SEL), clientRequestId: "req-desk-3" };
    const afterNetErr = hubHostReducer(afterSuccess, {
      type: "recover-send",
      threadId,
      restoreDraft: true,
      recovery: { body: newBody, question: newBody.message, error: "network error" },
    });
    expect(afterNetErr.sendRecoveryByThread?.get(threadId)?.map((r) => r.question)).toEqual([
      "286T motor regreasing interval?",
    ]);
  });
});

describe("#4798 — busy draft hint and visually distinct Stop control", () => {
  it("shows the busy-draft hint only while MIRA is answering and the composer has non-blank text", () => {
    expect(isBusyDraftHintVisible(true, "next question")).toBe(true);
    expect(isBusyDraftHintVisible(true, "   ")).toBe(false);
    expect(isBusyDraftHintVisible(true, "")).toBe(false);
    expect(isBusyDraftHintVisible(false, "next question")).toBe(false);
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

  it("hub-host.tsx wires the recovery actions container, busy-draft hint, and superseded-recovery cleanup", () => {
    const host = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
    expect(host).toContain("HUB_COMPOSER_POLISH_CSS");
    expect(host).toContain('className="hub-recovery__actions"');
    expect(host).toContain('className="hub-recovery__btn hub-recovery__btn--primary"');
    expect(host).toContain('className="hub-recovery__btn"');
    expect(host).toContain('data-testid="busy-draft-hint"');
    expect(host).toContain("isPendingSendSuperseded(");
    expect(host).toContain("supersededErrorRequestIds(");
    expect(host).toContain('type: "clear-stale-recoveries"');
  });
});
