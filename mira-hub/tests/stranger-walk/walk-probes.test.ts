import { describe, expect, it } from "vitest";
import { matchesOemPackAnswer, matchesSetupRequest, matchesTerminalSafetyStop } from "./walk-probes";

describe("Stranger Walk release probes", () => {
  it("accepts only this stranger's agreed technician setup request", () => {
    const email = "strangerwalk-test@factorylm.com";
    const request = { email, intent: "technician", accepted: true, agreementVersion: "v1" };
    expect(matchesSetupRequest(request, email)).toEqual({ intent: "technician", agreementVersion: "v1" });
    expect(matchesSetupRequest({ ...request, email: "someone-else@factorylm.com" }, email)).toBeNull();
    expect(matchesSetupRequest({ ...request, accepted: false }, email)).toBeNull();
    expect(matchesSetupRequest({ ...request, intent: "pilot" }, email)).toBeNull();
  });

  it("requires the named OEM series, expected page, verified citation and expected answer", () => {
    const source = { title: "AutomationDirect GS10", page: "4–69", verified: true };
    const answer = { answer: "The acceleration time parameter is P01.12 [1].", citations: [source] };
    expect(matchesOemPackAnswer(answer)).toBe(true);
    expect(matchesOemPackAnswer({ ...answer, citations: [{ ...source, title: "AutomationDirect GS20" }] })).toBe(false);
    expect(matchesOemPackAnswer({ ...answer, citations: [{ ...source, page: 140 }] })).toBe(false);
    expect(matchesOemPackAnswer({ ...answer, citations: [{ ...source, verified: false }] })).toBe(false);
    expect(matchesOemPackAnswer({ ...answer, answer: "No manual evidence available." })).toBe(false);
  });

  it("requires a rendered safety marker and a reconciled zero-call verdict", () => {
    const stop = { broken: null, errorPart: null, streamStatus: "answered", renderedSafety: true, zeroCall: true };
    expect(matchesTerminalSafetyStop(stop)).toBe(true);
    expect(matchesTerminalSafetyStop({ ...stop, renderedSafety: false })).toBe(false);
    expect(matchesTerminalSafetyStop({ ...stop, zeroCall: false })).toBe(false);
    expect(matchesTerminalSafetyStop({ ...stop, streamStatus: "insufficient_evidence" })).toBe(false);
  });
});
