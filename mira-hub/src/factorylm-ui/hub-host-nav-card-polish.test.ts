/**
 * CHUNK 6 Navigation, Passdown & Card Polish regression suite:
 * - #6508: New chats take their first question as the sidebar title (instead of "Saved conversation")
 *          and completed retained first answers expose the Passdown action immediately
 * - #6474: Phone header wraps long project names to 2 lines and supports tap-to-expand
 * - #6379: PDF line-break hyphens ("HAZARD- OUS VOLTAGE") are re-joined in manual warning cards
 *          without mangling real technical compound hyphens or suspended hyphens
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HUB_HEADER_POLISH_CSS,
  SAVED_TURN_REFRESH_RETRY_DELAYS_MS,
  canRecordFixForTurn,
  firstThreadQuestionTitle,
  resolvePassdownSourceTurnId,
  type RetainedPassdownCandidate,
} from "./hub-host-logic";
import { dehyphenatePdfWarningText, manualSafetyStatementPart } from "./to-interaction";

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

describe("#6508 — new chat sidebar title and first-answer Passdown availability", () => {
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

  it("enables Passdown on a completed retained first answer while blocking error, stopped, and safety-stop turns", () => {
    const retained = [RETAINED_ANSWERED, RETAINED_ERROR, RETAINED_STOPPED, RETAINED_SAFETY_STOP];
    // Persisted server UUID turn always stays eligible
    expect(canRecordFixForTurn("11111111-2222-3333-4444-555555555555-a", [])).toBe(true);
    // Completed retained first answer is eligible before server hydration catches up
    expect(canRecordFixForTurn("live-abc-123-a", retained)).toBe(true);
    // Running / error / stopped / safety_stop turns stay ineligible
    expect(canRecordFixForTurn("live-err-1-a", retained)).toBe(false);
    expect(canRecordFixForTurn("live-stop-1-a", retained)).toBe(false);
    expect(canRecordFixForTurn("live-safe-1-a", retained)).toBe(false);
    expect(canRecordFixForTurn("live-unknown-a", retained)).toBe(false);
  });

  it("resolves server turn UUID when persistedByRequest has caught up, and falls back to direct passdown otherwise", () => {
    const retained = [RETAINED_ANSWERED];
    // Not hydrated yet -> eligible with sourceTurnId: null (direct_passdown fallback)
    expect(resolvePassdownSourceTurnId("live-abc-123-a", retained, new Map())).toEqual({
      eligible: true,
      sourceTurnId: null,
    });
    // Hydrated in persistedByRequest -> resolves exact server UUID
    expect(
      resolvePassdownSourceTurnId(
        "live-abc-123-a",
        retained,
        new Map([["req-first-turn", { id: "11111111-2222-3333-4444-555555555555" }]]),
      ),
    ).toEqual({
      eligible: true,
      sourceTurnId: "11111111-2222-3333-4444-555555555555",
    });
    // Ineligible turn -> refused
    expect(resolvePassdownSourceTurnId("live-err-1-a", [RETAINED_ERROR], new Map())).toEqual({
      eligible: false,
      sourceTurnId: null,
    });
  });

  it("retries saved-turn hydration more than once so newly persisted answers hydrate reliably", () => {
    expect(SAVED_TURN_REFRESH_RETRY_DELAYS_MS.length).toBeGreaterThanOrEqual(2);
    expect(SAVED_TURN_REFRESH_RETRY_DELAYS_MS[0]).toBeGreaterThan(0);
  });
});

describe("#6379 — PDF line-break dehyphenation in manual safety warning cards", () => {
  it("re-joins split uppercase and lowercase PDF line-wrap hyphens", () => {
    expect(dehyphenatePdfWarningText("GENERAL HAZARD- OUS VOLTAGE. DISCON- NECT POWER.")).toBe(
      "GENERAL HAZARDOUS VOLTAGE. DISCONNECT POWER.",
    );
    expect(dehyphenatePdfWarningText("Prevent over- heating and equip-\nment damage.")).toBe(
      "Prevent overheating and equipment damage.",
    );
  });

  it("preserves real technical compound hyphens, suspended hyphens, and spaced dashes", () => {
    const technical =
      "Follow lockout-tagout and e-stop rules for 480-V / 24-VDC circuits (pre- and post-check, OVER- OR UNDER-VOLTAGE, 120V - 480V, DC- Bus).";
    expect(dehyphenatePdfWarningText(technical)).toBe(technical);
  });

  it("applies dehyphenation inside manualSafetyStatementPart", () => {
    const part = manualSafetyStatementPart({
      marker: "WARNING",
      statement: "GENERAL HAZARD- OUS VOLTAGE — DISCON- NECT power before opening cover.",
      sourceTitle: "Baldor MN400 Manual",
      page: 4,
    });
    expect(part.type).toBe("safety_notice");
    if (part.type === "safety_notice") {
      expect(part.notice.message).toBe(
        "WARNING: GENERAL HAZARDOUS VOLTAGE — DISCONNECT power before opening cover. (Baldor MN400 Manual, p. 4)",
      );
    }
  });
});

describe("#6474 — phone header wraps long project names to 2 lines with tap-to-expand", () => {
  it("defines narrow-viewport 2-line clamp and expanded override using design tokens only", () => {
    expect(HUB_HEADER_POLISH_CSS).toContain("@media (max-width: 56rem)");
    expect(HUB_HEADER_POLISH_CSS).toContain("-webkit-line-clamp: 2");
    expect(HUB_HEADER_POLISH_CSS).toContain('data-header-expanded="true"');
    expect(HUB_HEADER_POLISH_CSS).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it("hub-host.tsx wires HUB_HEADER_POLISH_CSS, header tap-to-expand, first-question titles, and Passdown eligibility", () => {
    const host = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
    expect(host).toContain("HUB_HEADER_POLISH_CSS");
    expect(host).toContain("data-header-expanded");
    expect(host).toContain("firstThreadQuestionTitle(");
    expect(host).toContain("canRecordFixForTurn(");
    expect(host).toContain("resolvePassdownSourceTurnId(");
    expect(host).toContain("SAVED_TURN_REFRESH_RETRY_DELAYS_MS");
  });
});
