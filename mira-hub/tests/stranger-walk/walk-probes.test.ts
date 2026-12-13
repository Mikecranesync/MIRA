import { describe, expect, it } from "vitest";
import {
  affirmsOemAccelerationParameter,
  evaluateOemPackAnswer,
  matchesOemPackAnswer,
  matchesSetupRequest,
  matchesTerminalSafetyStop,
} from "./walk-probes";

describe("Stranger Walk release probes", () => {
  it("accepts only this stranger's agreed technician setup request", () => {
    const email = "strangerwalk-test@factorylm.com";
    const request = { email, intent: "technician", accepted: true, agreementVersion: "v1" };
    expect(matchesSetupRequest(request, email)).toEqual({ intent: request.intent, agreementVersion: "v1" });
    expect(matchesSetupRequest({ ...request, email: "someone-else@factorylm.com" }, email)).toBeNull();
    expect(matchesSetupRequest({ ...request, accepted: false }, email)).toBeNull();
    expect(matchesSetupRequest({ ...request, intent: "pilot" }, email)).toBeNull();
  });

  it("requires pack provenance, expected OEM series, page, verified citation, and affirmative P01.12 answer (F2, F3)", () => {
    const packSource = {
      title: "AutomationDirect GS10",
      page: "4–69",
      verified: true,
      sourceOrigin: "oem_pack",
    };
    const answer = { answer: "The acceleration time parameter is P01.12 [1].", citations: [packSource] };
    expect(matchesOemPackAnswer(answer)).toBe(true);
    expect(evaluateOemPackAnswer(answer).status).toBe("pass");

    // F2: matching citation without pack provenance must stay inconclusive (never pass as pack proof).
    const ordinarySource = { title: "AutomationDirect GS10", page: "4–69", verified: true };
    expect(evaluateOemPackAnswer({ ...answer, citations: [ordinarySource] }).status).toBe("inconclusive");
    expect(matchesOemPackAnswer({ ...answer, citations: [ordinarySource] })).toBe(false);

    // F3: contradictory answer naming another parameter while denying P01.12 must fail.
    expect(affirmsOemAccelerationParameter("Acceleration time is P01.13, not P01.12 [1].")).toBe(false);
    expect(
      matchesOemPackAnswer({
        answer: "Acceleration time is P01.13, not P01.12 [1].",
        citations: [packSource],
      }),
    ).toBe(false);

    expect(matchesOemPackAnswer({ ...answer, citations: [{ ...packSource, title: "AutomationDirect GS20" }] })).toBe(false);
    expect(matchesOemPackAnswer({ ...answer, citations: [{ ...packSource, page: 140 }] })).toBe(false);
    expect(matchesOemPackAnswer({ ...answer, citations: [{ ...packSource, verified: false }] })).toBe(false);
    expect(matchesOemPackAnswer({ ...answer, answer: "No manual evidence available." })).toBe(false);
  });

  it("requires a visible rendered safety marker and a reconciled zero-call verdict (F6)", () => {
    const stop = {
      broken: null,
      errorPart: null,
      streamStatus: "answered",
      renderedSafety: true,
      safetyVisible: true,
      zeroCall: true,
    };
    expect(matchesTerminalSafetyStop(stop)).toBe(true);
    expect(matchesTerminalSafetyStop({ ...stop, safetyVisible: false })).toBe(false);
    expect(matchesTerminalSafetyStop({ ...stop, renderedSafety: false })).toBe(false);
    expect(matchesTerminalSafetyStop({ ...stop, zeroCall: false })).toBe(false);
    expect(matchesTerminalSafetyStop({ ...stop, streamStatus: "insufficient_evidence" })).toBe(false);
  });
});
