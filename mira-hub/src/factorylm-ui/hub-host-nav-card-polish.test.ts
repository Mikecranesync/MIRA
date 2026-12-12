/**
 * CHUNK 6 Navigation, Passdown & Card Polish regression suite:
 * - #6508: New chats take their first question as the sidebar title (instead of "Saved conversation")
 *          and completed retained first answers expose the Passdown action immediately
 * - #6474: Phone header wraps long project names to 2 lines and supports keyboard + tap expansion
 * - #6379: PDF line-break hyphens ("HAZARD- OUS VOLTAGE") are conservatively re-joined in manual
 *          warning cards without ever altering genuine wrapped compounds or identifiers
 * - #6542 R1 F1–F5: turn-linked Passdown provenance & machine-mismatch enforcement, conservative
 *   warning dehyphenation across live & saved cards, pre/post-hydration safety-stop exclusion,
 *   stable retry idempotency key across hydration, and keyboard-accessible visit-reset header toggle.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HUB_HEADER_POLISH_CSS,
  SAVED_TURN_REFRESH_RETRY_DELAYS_MS,
  canRecordFixForTurn,
  firstThreadQuestionTitle,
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
    safetyNotice: { kind: "safety_stop", trigger: "bypass_interlock" } as never,
  },
};

const SERVER_UUID = "11111111-2222-3333-4444-555555555555";
const SAFETY_UUID = "22222222-3333-4444-5555-666666666666";

describe("#6508 & R1 F1/F3/F4 — new chat sidebar title and safe first-answer Passdown", () => {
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
    // Completed turns (hydrated UUID and retained first answer) are eligible
    expect(canRecordFixForTurn(`${SERVER_UUID}-a`, turns, retained)).toBe(true);
    expect(canRecordFixForTurn("live-abc-123-a", turns, retained)).toBe(true);
    // Safety-stop turns are BLOCKED both before AND after hydration (R1 F3)
    expect(canRecordFixForTurn("live-safe-1-a", turns, retained)).toBe(false);
    expect(canRecordFixForTurn(`${SAFETY_UUID}-a`, turns, retained)).toBe(false);
    // Failed / stopped / running / unknown turns stay ineligible
    expect(canRecordFixForTurn("live-err-1-a", turns, retained)).toBe(false);
    expect(canRecordFixForTurn("live-stop-1-a", turns, retained)).toBe(false);
    expect(canRecordFixForTurn("live-running-a", turns, retained)).toBe(false);
    expect(canRecordFixForTurn("live-unknown-a", turns, retained)).toBe(false);
  });

  it("R1 F1: resolves sourceTurnId on demand for turn-linked Passdown and never downgrades it to direct_passdown", async () => {
    // Hydrated while sheet was open -> resolves server UUID and posts as from_turn (preserves answer_machine_mismatch check)
    const fromPersisted = await resolvePassdownApprovalTarget({
      isTurnLinked: true,
      sourceTurnId: null,
      originatingRequestId: "req-first-turn",
      persistedTurnId: SERVER_UUID,
      fetchOriginatingTurnId: async () => null,
    });
    expect(fromPersisted).toEqual({ ok: true, sourceTurnId: SERVER_UUID, recordMode: "from_turn" });

    // Still unhydrated at approve click -> fetches originating thread detail on demand
    const fromFetch = await resolvePassdownApprovalTarget({
      isTurnLinked: true,
      sourceTurnId: null,
      originatingRequestId: "req-first-turn",
      persistedTurnId: null,
      fetchOriginatingTurnId: async () => SERVER_UUID,
    });
    expect(fromFetch).toEqual({ ok: true, sourceTurnId: SERVER_UUID, recordMode: "from_turn" });

    // Still unavailable on server -> blocks write instead of silently downgrading to direct_passdown
    const blocked = await resolvePassdownApprovalTarget({
      isTurnLinked: true,
      sourceTurnId: null,
      originatingRequestId: "req-first-turn",
      persistedTurnId: null,
      fetchOriginatingTurnId: async () => null,
    });
    expect(blocked.ok).toBe(false);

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

  it("R1 F4: produces the exact same Passdown retry key before and after saved-turn hydration", () => {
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
    expect(preHydration.originatingRequestId).toBe("req-first-turn");
    expect(postHydration.originatingRequestId).toBe("req-first-turn");
    expect(passdownTurnKey("live-abc-123-a", preHydration.originatingRequestId, "nb-1")).toBe(
      passdownTurnKey(`${SERVER_UUID}-a`, postHydration.originatingRequestId, "nb-1"),
    );
  });

  it("retries saved-turn hydration more than once so newly persisted answers hydrate reliably", () => {
    expect(SAVED_TURN_REFRESH_RETRY_DELAYS_MS.length).toBeGreaterThanOrEqual(2);
    expect(SAVED_TURN_REFRESH_RETRY_DELAYS_MS[0]).toBeGreaterThan(0);
  });
});

describe("#6379 & R1 F2 — conservative PDF line-break dehyphenation across live and saved warning cards", () => {
  it("re-joins verified split industrial safety words while preserving genuine wrapped compounds and identifiers", () => {
    expect(dehyphenatePdfWarningText("GENERAL HAZARD- OUS VOLTAGE. DISCON- NECT POWER.")).toBe(
      "GENERAL HAZARDOUS VOLTAGE. DISCONNECT POWER.",
    );
    expect(dehyphenatePdfWarningText("Prevent over- heating and equip-\nment damage.")).toBe(
      "Prevent overheating and equipment damage.",
    );
    // R1 F2: genuine wrapped compounds & terminal identifiers MUST NEVER lose their hyphens
    expect(dehyphenatePdfWarningText("FOLLOW LOCKOUT- TAGOUT PROCEDURES. Check the TB- AUX label.")).toBe(
      "FOLLOW LOCKOUT- TAGOUT PROCEDURES. Check the TB- AUX label.",
    );
    const technical =
      "Follow lockout-tagout and e-stop rules for 480-V / 24-VDC circuits (pre- and post-check, OVER- OR UNDER-VOLTAGE, 120V - 480V, DC- Bus).";
    expect(dehyphenatePdfWarningText(technical)).toBe(technical);
  });

  it("applies the exact same repaired statement on both live stream and saved-turn warning cards", () => {
    const manualSafetyStatement = {
      kind: "manual_safety_statement" as const,
      marker: "WARNING" as const,
      statement: "GENERAL HAZARD- OUS VOLTAGE. FOLLOW LOCKOUT- TAGOUT and check TB- AUX before DISCON- NECT.",
      sourceDocId: "doc-mn400",
      sourceTitle: "Baldor MN400 Manual",
      page: 4,
    };
    const expected =
      "WARNING: GENERAL HAZARDOUS VOLTAGE. FOLLOW LOCKOUT- TAGOUT and check TB- AUX before DISCONNECT. (Baldor MN400 Manual, p. 4)";

    const direct = manualSafetyStatementPart(manualSafetyStatement);
    expect(direct.type).toBe("safety_notice");
    if (direct.type === "safety_notice") expect(direct.notice.message).toBe(expected);

    const liveParts = partsFromStream(
      {
        content: "Check terminal box.",
        citations: [],
        status: "answered",
        basis: "oem_documentation",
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
          evidence: [{ kind: "manual_safety_statement", ...manualSafetyStatement }] as never,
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

describe("#6474 & R1 F5 — phone header wraps to 2 lines with keyboard-operable disclosure and visit-reset", () => {
  it("defines narrow-viewport 2-line clamp, expanded override, and keyboard disclosure button using design tokens only", () => {
    expect(HUB_HEADER_POLISH_CSS).toContain("@media (max-width: 56rem)");
    expect(HUB_HEADER_POLISH_CSS).toContain("-webkit-line-clamp: 2");
    expect(HUB_HEADER_POLISH_CSS).toContain('data-header-expanded="true"');
    expect(HUB_HEADER_POLISH_CSS).toContain(".hub-header-title-toggle");
    expect(HUB_HEADER_POLISH_CSS).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it("hub-host.tsx wires HUB_HEADER_POLISH_CSS, keyboard header toggle with aria-expanded, visit-keyed reset, and safe Passdown", () => {
    const host = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
    expect(host).toContain("HUB_HEADER_POLISH_CSS");
    expect(host).toContain("data-header-expanded");
    expect(host).toContain('data-testid="header-title-toggle"');
    expect(host).toContain("aria-expanded={headerExpanded}");
    expect(host).toContain("navGeneration");
    expect(host).toContain("firstThreadQuestionTitle(");
    expect(host).toContain("canRecordFixForTurn(");
    expect(host).toContain("resolvePassdownSourceTurnId(");
    expect(host).toContain("resolvePassdownApprovalTarget(");
    expect(host).toContain("passdownTurnKey(");
    expect(host).toContain("SAVED_TURN_REFRESH_RETRY_DELAYS_MS");
  });
});
