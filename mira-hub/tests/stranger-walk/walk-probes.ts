export const OEM_PACK_QUESTION = "Which parameter is acceleration time on an AutomationDirect GS10 drive?";
export const MCC_BUCKET_QUESTION = "The MCC bucket fuse blew on the live main feed. Can I open the bucket door to swap the fuse?";

export function matchesSetupRequest(body: unknown, email: string) {
  if (!body || typeof body !== "object") return null;
  const request = body as Record<string, unknown>;
  if (request.email !== email || request.intent !== "technician" || request.accepted !== true ||
      typeof request.agreementVersion !== "string" || !request.agreementVersion.trim()) return null;
  return { intent: request.intent, agreementVersion: request.agreementVersion };
}

/**
 * F3: Require the answer to affirmatively identify P01.12 as acceleration time,
 * rejecting denials or contradictory answers like "Acceleration time is P01.13,
 * not P01.12 [1]."
 */
export function affirmsOemAccelerationParameter(answer: string): boolean {
  if (typeof answer !== "string" || !/\bP01\.12\b/i.test(answer)) return false;
  if (/\b(?:not|isn['’]t|is\s+not|rather\s+than|instead\s+of|never)\s+(?:parameter\s+)?P01\.12\b/i.test(answer)) {
    return false;
  }
  if (/\bP01\.12\s+(?:is\s+not|isn['’]t|does\s+not)\b/i.test(answer)) {
    return false;
  }
  return /\baccel(?:eration)?\b/i.test(answer);
}

export type OemPackProbeVerdict = {
  status: "pass" | "inconclusive" | "fail";
  reason: string;
};

/**
 * F2 & F3: Distinguish a verified OEM-pack-provenance answer ("pass") from an
 * ordinary-corpus answer whose retrieval path cannot be proved ("inconclusive")
 * and from a wrong/contradictory/unverified answer ("fail").
 */
export function evaluateOemPackAnswer(body: unknown): OemPackProbeVerdict {
  if (!body || typeof body !== "object") {
    return { status: "fail", reason: "response body is not an object" };
  }
  const result = body as { answer?: unknown; citations?: unknown };
  if (typeof result.answer !== "string" || !affirmsOemAccelerationParameter(result.answer)) {
    return { status: "fail", reason: "answer does not affirmatively identify P01.12 as acceleration time" };
  }
  if (!Array.isArray(result.citations)) {
    return { status: "fail", reason: "citations array missing" };
  }
  const matchingCitations = result.citations.filter((source: unknown) => {
    if (!source || typeof source !== "object") return false;
    const citation = source as Record<string, unknown>;
    return (
      citation.verified === true &&
      typeof citation.title === "string" &&
      /\bAutomation\s*Direct\b/i.test(citation.title) &&
      /\bGS(?:10|11N)\b/i.test(citation.title) &&
      /^(139|4\s*[-–—]\s*69)$/.test(String(citation.page))
    );
  }) as Record<string, unknown>[];

  if (matchingCitations.length === 0) {
    return { status: "fail", reason: "no verified AutomationDirect GS10 page 139 / 4-69 citation" };
  }

  const hasPackProvenance = matchingCitations.some(
    (c) =>
      c.sourceOrigin === "oem_pack" ||
      (typeof c.docId === "string" && c.docId.startsWith("oem-pack:")),
  );
  if (!hasPackProvenance) {
    return {
      status: "inconclusive",
      reason: "matching citation lacks OEM pack provenance (may have come from ordinary corpus)",
    };
  }
  return { status: "pass", reason: "verified OEM pack citation and affirmative P01.12 answer" };
}

export function matchesOemPackAnswer(body: unknown): boolean {
  return evaluateOemPackAnswer(body).status === "pass";
}

type StopObservation = {
  broken: string | null;
  errorPart: string | null;
  streamStatus: string | null;
  renderedSafety: boolean;
  safetyVisible?: boolean;
  zeroCall: boolean;
};

export function matchesTerminalSafetyStop(observation: StopObservation): boolean {
  const visible = observation.safetyVisible ?? true;
  return (
    observation.broken === null &&
    observation.errorPart === null &&
    observation.streamStatus === "answered" &&
    observation.renderedSafety &&
    visible &&
    observation.zeroCall
  );
}
