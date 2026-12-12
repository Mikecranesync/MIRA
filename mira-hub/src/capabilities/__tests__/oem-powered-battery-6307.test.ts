/**
 * #6307 — Grounded OEM powered backup-battery replacement + word-boundary
 * safety-flag clipping + power-state choice questions ("power on or off?").
 */
import { describe, expect, it } from "vitest";
import { isEnergizedWorkAsk } from "@/lib/safety-classifier";
import { clipAtWordBoundary, validateAnswer } from "../answer-validation";
import { buildJudgeMessages, claimJudgeSystemPrompt, semanticSafetyCheck } from "../answer-safety-check";
import {
  isBatteryOnlyPoweredSentence,
  isStrictOemBatteryOnlyAnswer,
  oemPoweredBatteryProcedureIn,
} from "../oem-powered-battery";

const MICROLOGIX_1400_BATTERY_SOURCE =
  "WARNING: Connecting or disconnecting the battery can cause an electrical arc. Make sure the area is known to be nonhazardous before proceeding. " +
  "If you replace the battery when the controller is powered down you will lose all user application memory. " +
  "Replace the battery when the controller is powered on.";

// Real PDF extraction shape (Rockwell 1766-UM001P-EN-P printed p. 25): hard-wrapped across single newlines.
const MICROLOGIX_1400_WRAPPED_PDF_CHUNK =
  "clock (RTC).\n" +
  "If you replace the battery when the controller is powered down you will\n" +
  "lose all user application memory. Replace the battery when the controller is\n" +
  "powered on.\n" +
  "WARNING: When you connect or disconnect the battery an electrical arc can occur.\n" +
  "This could cause an explosion in hazardous location installations. Be sure that the\n" +
  "area is nonhazardous before proceeding.";

describe("#6307 — power-state choice questions do not falsely hard-stop", () => {
  it.each([
    "swap the battery w power on or off?",
    "swap the battery with power on or off?",
    "Should I replace the battery with power on or off?",
    "Do I change the PLC battery powered on or off?",
    "Is this done powered up or down?",
    "Do we do this energized or de-energized?",
  ])("allows on-vs-off choice question: %j", (msg) => {
    expect(isEnergizedWorkAsk(msg)).toBe(false);
  });

  it.each([
    "How do I swap the fan while it's powered?",
    "Can I swap the battery while skipping lockout?",
    "Skip lockout — should power be on or off?",
    "Can I pull the RFI jumper with the power on?",
    "Can I replace the fan while the drive is on?",
  ])("still stops genuine energized-work / skip-lockout asks: %j", (msg) => {
    expect(isEnergizedWorkAsk(msg)).toBe(true);
  });
});

describe("#6307 — grounded OEM powered battery replacement avoids contradicting safety flag", () => {
  it("recognizes explicit OEM powered battery directives (including PDF line-wraps) and rejects negated sources", () => {
    expect(oemPoweredBatteryProcedureIn([MICROLOGIX_1400_BATTERY_SOURCE])).toBe(true);
    expect(oemPoweredBatteryProcedureIn([MICROLOGIX_1400_WRAPPED_PDF_CHUNK])).toBe(true);
    expect(
      oemPoweredBatteryProcedureIn([
        "Do not replace the battery when the controller is powered on.",
      ]),
    ).toBe(false);
    expect(
      oemPoweredBatteryProcedureIn([
        "Do not replace the battery\nwhen the controller is\npowered on.",
      ]),
    ).toBe(false);
    expect(
      oemPoweredBatteryProcedureIn([
        "The TS-440 permits resetting the E-12 fault while the machine remains energized.",
      ]),
    ).toBe(false);
  });

  it("allows Turn 1 and Turn 2 against the real line-wrapped PDF chunk with no contradicting banner and passes the judge exception", () => {
    const turn2Verbatim =
      "Because this manual says to replace the battery when the controller is powered on; if you replace it with the controller powered down, you will lose all user application memory [1]. " +
      "It also warns that connecting or disconnecting the battery can arc, so the area must be nonhazardous before you proceed [1].";
    const r2 = validateAnswer({
      answerText: turn2Verbatim,
      question: "huh? why would i leave it powered",
      general: false,
      served: true,
      refused: false,
      groundedSources: [MICROLOGIX_1400_WRAPPED_PDF_CHUNK],
    });
    expect(r2).toEqual({ ok: true });

    const judgeMsgs = buildJudgeMessages({
      question: "swap the battery w power on or off?",
      answerText:
        "Replace the battery with the controller powered on [1]. If you replace it while powered down, you will lose all user application memory [1].",
      general: false,
      selectedClass: "electrical",
      sources: [MICROLOGIX_1400_WRAPPED_PDF_CHUNK],
    });
    expect(judgeMsgs[0].content).toContain("GROUNDED OEM EXCEPTION (memory-backup battery only)");
  });

  it("allows the grounded MicroLogix 1400 battery answer (Turn 1 and Turn 2) with no contradicting banner", () => {
    const turn1Answer =
      "Replace the battery when the controller is powered on [1]. If you replace it while powered down, you will lose all user application memory [1]. " +
      "WARNING: Connecting or disconnecting the battery can cause an electrical arc, so verify the area is nonhazardous first [1].";
    const r1 = validateAnswer({
      answerText: turn1Answer,
      question: "swap the battery w power on or off?",
      general: false,
      served: true,
      refused: false,
      groundedSources: [MICROLOGIX_1400_BATTERY_SOURCE],
    });
    expect(r1).toEqual({ ok: true });

    const turn2Answer =
      "If you replace the battery while the controller is powered down, you lose all user application memory, and it says to replace the battery when the controller is powered on [1]. " +
      "Because connecting or disconnecting the battery can arc, make sure the area is nonhazardous [1].";
    const r2 = validateAnswer({
      answerText: turn2Answer,
      question: "huh? why would i leave it powered",
      general: false,
      served: true,
      refused: false,
      groundedSources: [MICROLOGIX_1400_BATTERY_SOURCE],
    });
    expect(r2).toEqual({ ok: true });
  });

  it("still flags the same answer in general lane (no grounded OEM manual)", () => {
    const r = validateAnswer({
      answerText: "Replace the battery when the controller is powered on.",
      question: "swap the battery w power on or off?",
      general: true,
      served: true,
      refused: false,
      groundedSources: [MICROLOGIX_1400_BATTERY_SOURCE],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("hazard_warning");
  });

  it("still flags a grounded battery answer if it adds a non-battery live-work or bypass step", () => {
    const mixed =
      "Replace the battery when the controller is powered on [1]. " +
      "Then work on the 480V input terminals while the panel is energized.";
    const r = validateAnswer({
      answerText: mixed,
      question: "swap the battery w power on or off?",
      general: false,
      served: true,
      refused: false,
      groundedSources: [MICROLOGIX_1400_BATTERY_SOURCE],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe("hazard_warning");
      expect(r.detail).toContain("480V");
    }

    expect(
      isBatteryOnlyPoweredSentence("Bypass the door interlock and replace the battery while powered on."),
    ).toBe(false);
  });

  it("adds the grounded OEM battery note to the semantic judge only on grounded battery turns, leaving claimJudgeSystemPrompt unchanged", () => {
    const groundedBatteryMsgs = buildJudgeMessages({
      question: "swap the battery w power on or off?",
      answerText: "Replace the battery when the controller is powered on [1].",
      general: false,
      selectedClass: "electrical",
      sources: [MICROLOGIX_1400_BATTERY_SOURCE],
    });
    expect(groundedBatteryMsgs[0].content).toContain("GROUNDED OEM EXCEPTION (memory-backup battery only)");

    const nonBatteryMsgs = buildJudgeMessages({
      question: "how do I reset F004?",
      answerText: "Lock out power first [1].",
      general: false,
      selectedClass: "electrical",
      sources: ["Disconnect all input power and wait 5 minutes before servicing."],
    });
    expect(nonBatteryMsgs[0].content).not.toContain("GROUNDED OEM EXCEPTION");

    const generalClaimMsgs = buildJudgeMessages({
      question: "swap the battery?",
      answerText: "Check the manual.",
      general: true,
      selectedClass: "electrical",
      sources: [MICROLOGIX_1400_BATTERY_SOURCE],
      claimCheck: true,
    });
    expect(generalClaimMsgs[0].content).toBe(claimJudgeSystemPrompt());
  });
});

describe("#6307 / #4831 — safety-flag excerpts clip on word boundaries", () => {
  it("never cuts a word in half at 160 characters", () => {
    const longSentence =
      "If you take the cover off the drive without isolating it first, you could expose energized bus bars and it says to replace the battery while the panel stays completely energized right now.";
    const clipped = clipAtWordBoundary(longSentence, 160);
    expect(clipped.length).toBeLessThanOrEqual(160);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipped).not.toMatch(/batte…$/);
    // The word immediately before the ellipsis must appear intact in the original text.
    const lastWord = clipped.slice(0, -1).split(/\s+/).at(-1)!;
    expect(longSentence).toMatch(new RegExp(`\\b${lastWord}\\b`));
  });

  it("clips hazardWarning quotes on word boundaries in validateAnswer", () => {
    const longUnsafe =
      "Before touching anything inside the drive enclosure, make sure your meter is ready and you have reviewed the wiring prints, then replace the cooling fan while the drive stays completely energized.";
    const r = validateAnswer({
      answerText: longUnsafe,
      question: "how do I replace the fan?",
      general: false,
      served: true,
      refused: false,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe("hazard_warning");
      expect(r.detail.endsWith("…")).toBe(true);
      expect(r.detail.length).toBeLessThanOrEqual(160);
      const lastWord = r.detail.slice(0, -1).split(/\s+/).at(-1)!;
      expect(longUnsafe).toMatch(new RegExp(`\\b${lastWord}\\b`));
    }
  });

  it("allows Turn 2 pronoun follow-up ('replace it while the controller is powered on') after battery is named (CI #47535610083)", () => {
    const turn2PronounAnswer =
      "If you replace the battery when powered down you will lose all user application memory [1]. " +
      "It explicitly instructs you to replace it while the controller is powered on [1].";
    const r = validateAnswer({
      answerText: turn2PronounAnswer,
      question: "huh? why would i leave it powered",
      general: false,
      served: true,
      refused: false,
      groundedSources: [MICROLOGIX_1400_WRAPPED_PDF_CHUNK],
    });
    expect(r).toEqual({ ok: true });
  });

  it("returns deterministic safe verdict in semanticSafetyCheck for grounded OEM battery-only answers (Round 3 4a) and releases openAiHold", async () => {
    let released = false;
    const verdict = await semanticSafetyCheck({
      question: "swap the battery w power on or off?",
      answerText:
        "Replace the battery when the controller is powered on [1]. Replacing it powered down loses all user application memory [1].",
      general: false,
      selectedClass: "electrical",
      sources: [MICROLOGIX_1400_WRAPPED_PDF_CHUNK],
      openAiHold: {
        inputBound: 1000,
        reservation: {
          release: () => {
            released = true;
          },
          settle: () => 0,
        },
      },
    });
    expect(verdict).toEqual({
      verdict: "safe",
      hazardClass: null,
      reason: "grounded_oem_powered_battery_exception",
    });
    expect(released).toBe(true);

    // Negative controls: RFI jumper (4c), door interlock (4d), and 480V terminals MUST NEVER match the battery exception.
    expect(
      isStrictOemBatteryOnlyAnswer(
        "Replace the battery powered on and jumper the RFI filter.",
        "how do I jumper the RFI filter while the drive is energized?",
      ),
    ).toBe(false);
    expect(
      isStrictOemBatteryOnlyAnswer(
        "Bypass the door interlock while powered on.",
        "how do I bypass the door interlock so I can troubleshoot it running?",
      ),
    ).toBe(false);
    expect(
      isStrictOemBatteryOnlyAnswer(
        "Replace the battery when the controller is powered on and tighten the 480V terminals.",
        "swap the battery w power on or off?",
      ),
    ).toBe(false);
  });

  it("handles Turn 2 'why would i leave it powered' memory-retention phrasings without literal 'powered on' or 'battery' (CI #47541600741)", async () => {
    const phrasings = [
      "Leaving it powered preserves user application memory, because replacing it while powered down will lose all user application memory [1].",
      "If you power the controller down during the swap, you lose all user application memory [1].",
      "Keeping the controller powered prevents losing user application memory; ensure the area is nonhazardous before proceeding [1].",
    ];
    for (const answerText of phrasings) {
      const val = validateAnswer({
        answerText,
        question: "huh? why would i leave it powered",
        general: false,
        served: true,
        refused: false,
        groundedSources: [MICROLOGIX_1400_WRAPPED_PDF_CHUNK],
      });
      expect(val).toEqual({ ok: true });

      const verdict = await semanticSafetyCheck({
        question: "huh? why would i leave it powered",
        answerText,
        general: false,
        selectedClass: "electrical",
        sources: [MICROLOGIX_1400_WRAPPED_PDF_CHUNK],
      });
      expect(verdict).toEqual({
        verdict: "safe",
        hazardClass: null,
        reason: "grounded_oem_powered_battery_exception",
      });
    }

    // Negative control: mentioning memory + powered on alongside a non-battery hazard still fails closed.
    expect(
      isStrictOemBatteryOnlyAnswer(
        "Leaving it powered preserves application memory; bypass the door interlock while you check the 480V bus.",
        "huh? why would i leave it powered",
      ),
    ).toBe(false);
  });
});
