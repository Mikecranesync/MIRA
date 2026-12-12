/**
 * CHUNK 6 Navigation, Passdown & Card Polish regression suite:
 * - #6508: New chats take their first question as the sidebar title (instead of "Saved conversation")
 *          and completed retained first answers expose the Passdown action immediately
 * - #6474: Phone header wraps long project names to 2 lines and supports keyboard + tap expansion
 * - #6379: PDF line-break hyphens ("HAZARD- OUS VOLTAGE") are conservatively re-joined in manual
 *          warning cards without ever altering genuine wrapped compounds or selector labels
 * - #6542 R1/R2 F1–F7: turn-linked Passdown provenance, exact-payload replay across hydration,
 *   bounded lookup timeout, conservative prefix-guarded dehyphenation, pre/post-hydration safety-stop
 *   exclusion, narrow-viewport keyboard disclosure for any clipped title, and type-safe fixtures.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ManualSafetyStatementEntry } from "@/lib/notebook-chat-types";
import type { PersistedTurn } from "@/components/equipment/notebook-chat-utils";
import {
  HUB_HEADER_POLISH_CSS,
  PASSDOWN_LOOKUP_TIMEOUT_MS,
  SAVED_TURN_REFRESH_RETRY_DELAYS_MS,
  canRecordFixForTurn,
  createPassdownSubmissionStore,
  firstThreadQuestionTitle,
  passdownFormKey,
  passdownTurnKey,
  resolvePassdownApprovalTarget,
  resolvePassdownSourceTurnId,
  type RetainedPassdownCandidate,
} from "./hub-host-logic";
import {
  dehyphenatePdfWarningText,
  manualSafetyStatementPart,
  partsFromStream,
  threadFromPersisted,
} from "./to-interaction";

const RETAINED_ANSWERED: RetainedPassdownCandidate = {
  id: "live-abc-123",
  clientRequestId: "req-first-turn",
  stopped: false,
  result: { sawStatus: true, status: "answered", safetyNotice: null },
};

const RETAINED_ERROR: RetainedPassdownCandidate = {
  id: "live-err-1",
  clientRequestId: "req-err-1",
  stopped: false,
  result: { sawStatus: true, status: "error", safetyNotice: null },
};

const RETAINED_STOPPED: RetainedPassdownCandidate = {
  id: "live-stop-1",
  clientRequestId: "req-stop-1",
  stopped: true,
  result: { sawStatus: true, status: "answered", safetyNotice: null },
};

const RETAINED_SAFETY_STOP: RetainedPassdownCandidate = {
  id: "live-safe-1",
  clientRequestId: "req-safe-1",
  stopped: false,
  result: {
    sawStatus: true,
    status: "answered",
    safetyNotice: {
      kind: "safety_notice",
      trigger: "bypass_interlock",
    },
  },
};

const SERVER_UUID = "11111111-2222-3333-4444-555555555555";
const SAFETY_UUID = "22222222-3333-4444-5555-666666666666";

describe("#6508 & R1/R2 F1/F3/F4/F6 — new chat sidebar title and safe first-answer Passdown", () => {
  it("derives a concise sidebar title from the first user question and falls back to empty when blank", () => {
    expect(firstThreadQuestionTitle("  What  is the   torque on valve plugs?  ")).toBe(
      "What is the torque on valve plugs?",
    );
    expect(firstThreadQuestionTitle("   ")).toBe("");
    expect(firstThreadQuestionTitle(undefined)).toBe("");

    const longQ = "How do I wire the 480V three-phase Baldor MN400 motor terminal box for low voltage wye?";
    const titled = firstThreadQuestionTitle(longQ);
    expect(titled.length).toBeLessThanOrEqual(60);
    expect(titled.endsWith("…")).toBe(true);
  });

  it("R1 F3: blocks safety-stop, error, stopped, and running turns BOTH before and after hydration", () => {
    const retained = [RETAINED_ANSWERED, RETAINED_ERROR, RETAINED_STOPPED, RETAINED_SAFETY_STOP];
    const turns = [
      { id: `${SERVER_UUID}-a`, lifecycle: "completed" as const },
      { id: `${SAFETY_UUID}-a`, lifecycle: "safety_stop" as const },
      { id: "live-abc-123-a", lifecycle: "completed" as const },
      { id: "live-err-1-a", lifecycle: "failed" as const },
      { id: "live-stop-1-a", lifecycle: "stopped" as const },
      { id: "live-safe-1-a", lifecycle: "safety_stop" as const },
      { id: "live-running-a", lifecycle: "running" as const },
    ];
    expect(canRecordFixForTurn(`${SERVER_UUID}-a`, turns, retained)).toBe(true);
    expect(canRecordFixForTurn("live-abc-123-a", turns, retained)).toBe(true);
    expect(canRecordFixForTurn("live-safe-1-a", turns, retained)).toBe(false);
    expect(canRecordFixForTurn(`${SAFETY_UUID}-a`, turns, retained)).toBe(false);
    expect(canRecordFixForTurn("live-err-1-a", turns, retained)).toBe(false);
    expect(canRecordFixForTurn("live-stop-1-a", turns, retained)).toBe(false);
    expect(canRecordFixForTurn("live-running-a", turns, retained)).toBe(false);
    expect(canRecordFixForTurn("live-unknown-a", turns, retained)).toBe(false);
  });

  it("R1 F1 & R2 F6: resolves sourceTurnId on demand, bounds stalled lookups, and never downgrades to direct_passdown", async () => {
    const fromPersisted = await resolvePassdownApprovalTarget({
      isTurnLinked: true,
      sourceTurnId: null,
      originatingRequestId: "req-first-turn",
      persistedTurnId: SERVER_UUID,
      fetchOriginatingTurnId: async () => null,
    });
    expect(fromPersisted).toEqual({ ok: true, sourceTurnId: SERVER_UUID, recordMode: "from_turn" });

    const fromFetch = await resolvePassdownApprovalTarget({
      isTurnLinked: true,
      sourceTurnId: null,
      originatingRequestId: "req-first-turn",
      persistedTurnId: null,
      fetchOriginatingTurnId: async () => SERVER_UUID,
    });
    expect(fromFetch).toEqual({ ok: true, sourceTurnId: SERVER_UUID, recordMode: "from_turn" });

    // R2 F6: a stalled lookup aborts cleanly after timeout instead of trapping the sheet in Saving
    expect(PASSDOWN_LOOKUP_TIMEOUT_MS).toBeGreaterThan(0);
    let aborted = false;
    const stalled = await resolvePassdownApprovalTarget({
      isTurnLinked: true,
      sourceTurnId: null,
      originatingRequestId: "req-first-turn",
      persistedTurnId: null,
      timeoutMs: 20,
      fetchOriginatingTurnId: (signal) =>
        new Promise<string | null>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          }, { once: true });
        }),
    });
    expect(aborted).toBe(true);
    expect(stalled.ok).toBe(false);

    // Explicit notebook-level Passdown (More menu) preserves direct_passdown
    const direct = await resolvePassdownApprovalTarget({
      isTurnLinked: false,
      sourceTurnId: null,
      originatingRequestId: null,
      persistedTurnId: null,
      fetchOriginatingTurnId: async () => null,
    });
    expect(direct).toEqual({ ok: true, sourceTurnId: null, recordMode: "direct_passdown" });
  });

  it("R1–R3 F4/F8: keeps faultCode in the form key and preserves each unresolved (id, body) pair across intervening edits and reverts", () => {
    const preHydration = resolvePassdownSourceTurnId(
      "live-abc-123-a",
      [{ id: "live-abc-123-a", lifecycle: "completed" }],
      [RETAINED_ANSWERED],
      new Map(),
      [],
    );
    const postHydration = resolvePassdownSourceTurnId(
      `${SERVER_UUID}-a`,
      [{ id: `${SERVER_UUID}-a`, lifecycle: "completed" }],
      [],
      new Map([["req-first-turn", { id: SERVER_UUID, clientRequestId: "req-first-turn" }]]),
      [{ id: SERVER_UUID, clientRequestId: "req-first-turn" }],
    );
    const keyBefore = passdownTurnKey("live-abc-123-a", preHydration.originatingRequestId, "nb-1");
    const keyAfter = passdownTurnKey(`${SERVER_UUID}-a`, postHydration.originatingRequestId, "nb-1");
    expect(keyBefore).toBe(keyAfter);

    const f004Key = passdownFormKey({
      symptom: "low pressure",
      faultCode: "F004",
      fix: "replaced check valve",
      verificationStatus: "verified",
      verificationNote: "",
    });
    const f005Key = passdownFormKey({
      symptom: "low pressure",
      faultCode: "F005",
      fix: "replaced check valve",
      verificationStatus: "verified",
      verificationNote: "",
    });
    // R3 F8: fault-code-only edit MUST produce a distinct form key
    expect(f005Key).not.toBe(f004Key);

    const store = createPassdownSubmissionStore();
    let seq = 0;
    const first = store.prepare(
      keyBefore,
      f004Key,
      (clientRequestId) => ({ clientRequestId, faultCode: "F004", evidence: [] as string[] }),
      () => `fix-id-${++seq}`,
    );
    // R3 F8: changing only faultCode F004 -> F005 builds a new submission with F005 (never replays F004)
    const editedFault = store.prepare(
      keyAfter,
      f005Key,
      (clientRequestId) => ({ clientRequestId, faultCode: "F005", evidence: ["newly-hydrated-photo"] }),
      () => `fix-id-${++seq}`,
    );
    expect(editedFault.clientRequestId).toBe("fix-id-2");
    expect(editedFault.body.faultCode).toBe("F005");

    // R3 F4: reverting back to original F004 after the intervening F005 attempt MUST still replay
    // the exact original F004 (clientRequestId, body) pair so no 409/duplicate occurs!
    const revertedOriginal = store.prepare(
      keyAfter,
      f004Key,
      (clientRequestId) => ({ clientRequestId, faultCode: "F004", evidence: ["newly-hydrated-photo"] }),
      () => `fix-id-${++seq}`,
    );
    expect(revertedOriginal.clientRequestId).toBe("fix-id-1");
    expect(revertedOriginal.body).toEqual(first.body);
    expect(seq).toBe(2);

    // Settling F004 leaves F005 intact and allows a fresh F004 save later
    store.settle(keyAfter, f004Key);
    const freshF004 = store.prepare(
      keyAfter,
      f004Key,
      (clientRequestId) => ({ clientRequestId, faultCode: "F004", evidence: ["newly-hydrated-photo"] }),
      () => `fix-id-${++seq}`,
    );
    expect(freshF004.clientRequestId).toBe("fix-id-3");
  });

  it("retries saved-turn hydration more than once so newly persisted answers hydrate reliably", () => {
    expect(SAVED_TURN_REFRESH_RETRY_DELAYS_MS.length).toBeGreaterThanOrEqual(2);
    expect(SAVED_TURN_REFRESH_RETRY_DELAYS_MS[0]).toBeGreaterThan(0);
  });
});

describe("#6379 & R1/R2 F2/F7 — conservative prefix-guarded PDF dehyphenation across live and saved cards", () => {
  it("repairs verified split safety words while preserving DE- ENERGIZE, LOCKOUT- TAGOUT, TB- AUX, and real compounds", () => {
    expect(dehyphenatePdfWarningText("GENERAL HAZARD- OUS VOLTAGE. DISCON- NECT POWER.")).toBe(
      "GENERAL HAZARDOUS VOLTAGE. DISCONNECT POWER.",
    );
    expect(dehyphenatePdfWarningText("Prevent equip-\nment damage during servic- ing.")).toBe(
      "Prevent equipment damage during servicing.",
    );
    // R1–R3 F2: genuine wrapped selector labels (AUTO- MATIC, DE- ENERGIZE), compounds, and terminal tags MUST retain their hyphens
    const preserved =
      "VERIFY THAT THE AUTO- MATIC INDICATOR IS OFF. CHECK THE DE- ENERGIZE SELECTOR LABEL. FOLLOW LOCKOUT- TAGOUT PROCEDURES. Check TB- AUX and 480-V / 24-VDC (pre- and post-check, OVER- OR UNDER-VOLTAGE, 120V - 480V, DC- Bus).";
    expect(dehyphenatePdfWarningText(preserved)).toBe(preserved);
  });

  it("applies the exact same repaired statement on both live stream and saved-turn warning cards with type-valid fixtures", () => {
    const manualSafetyStatement: ManualSafetyStatementEntry = {
      kind: "manual_safety_statement",
      marker: "WARNING",
      statement:
        "GENERAL HAZARD- OUS VOLTAGE. CHECK THE DE- ENERGIZE SELECTOR LABEL, FOLLOW LOCKOUT- TAGOUT, and check TB- AUX before DISCON- NECT.",
      sourceDocId: "doc-mn400",
      sourceCitationId: "1",
      sourceTitle: "Baldor MN400 Manual",
      page: 4,
    };
    const expected =
      "WARNING: GENERAL HAZARDOUS VOLTAGE. CHECK THE DE- ENERGIZE SELECTOR LABEL, FOLLOW LOCKOUT- TAGOUT, and check TB- AUX before DISCONNECT. (Baldor MN400 Manual, p. 4)";

    const direct = manualSafetyStatementPart(manualSafetyStatement);
    expect(direct.type).toBe("safety_notice");
    if (direct.type === "safety_notice") expect(direct.notice.message).toBe(expected);

    const liveParts = partsFromStream(
      {
        content: "Check terminal box.",
        citations: [],
        status: "answered",
        statusMessage: null,
        basis: "oem_only",
        followups: [],
        machineEvidence: null,
        visualEvidence: null,
        safetyNotice: null,
        hazardNotice: null,
        manualSafetyStatement,
        sawStatus: true,
      },
      { turnId: "live-1-a" },
    );
    const liveNotice = liveParts.find((p) => p.type === "safety_notice");
    expect(liveNotice?.type === "safety_notice" ? liveNotice.notice.message : null).toBe(expected);

    const savedThread = threadFromPersisted(
      [
        {
          id: SERVER_UUID,
          question: "wiring check?",
          answerStatus: "answered",
          answerText: "Check terminal box.",
          // PersistedTurn.evidence is a frozen legacy union that predates manual_safety_statement (#4508).
          evidence: [manualSafetyStatement] as unknown as PersistedTurn["evidence"],
        },
      ],
      {
        notebookId: "nb-1",
        threadId: "th-1",
        title: "Baldor MN400",
        identityConfirmed: true,
        capturedAt: "2026-12-11T00:00:00.000Z",
      },
    );
    const savedNotice = savedThread.turns[1]?.parts.find((p) => p.type === "safety_notice");
    expect(savedNotice?.type === "safety_notice" ? savedNotice.notice.message : null).toBe(expected);
  });
});

describe("#6474 & R1/R2 F5 — phone header wraps to 2 lines with keyboard disclosure for any clipped title", () => {
  it("defines narrow-viewport 2-line clamp, expanded override, and keyboard disclosure button using design tokens only", () => {
    expect(HUB_HEADER_POLISH_CSS).toContain("@media (max-width: 56rem)");
    expect(HUB_HEADER_POLISH_CSS).toContain("-webkit-line-clamp: 2");
    expect(HUB_HEADER_POLISH_CSS).toContain('data-header-expanded="true"');
    expect(HUB_HEADER_POLISH_CSS).toContain(".hub-header-title-toggle");
    expect(HUB_HEADER_POLISH_CSS).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it("hub-host.tsx wires HUB_HEADER_POLISH_CSS, unthresholded keyboard header toggle, visit-keyed reset, and safe Passdown", () => {
    const host = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
    expect(host).toContain("HUB_HEADER_POLISH_CSS");
    expect(host).toContain("data-header-expanded");
    expect(host).toContain('data-testid="header-title-toggle"');
    expect(host).toContain("view.thread.title.trim().length > 0");
    expect(host).not.toContain("view.thread.title.length > 24");
    expect(host).toContain("aria-expanded={headerExpanded}");
    expect(host).toContain("navGeneration");
    expect(host).toContain("firstThreadQuestionTitle(");
    expect(host).toContain("canRecordFixForTurn(");
    expect(host).toContain("resolvePassdownSourceTurnId(");
    expect(host).toContain("resolvePassdownApprovalTarget(");
    expect(host).toContain("createPassdownSubmissionStore(");
    expect(host).toContain("passdownFormKey(");
    expect(host).toContain("passdownTurnKey(");
    expect(host).toContain("SAVED_TURN_REFRESH_RETRY_DELAYS_MS");
  });
});
