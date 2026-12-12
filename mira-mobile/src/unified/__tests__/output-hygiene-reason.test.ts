// #6169 (#6030 R3 F8): a reply the Hub rejected for output hygiene shows the server's
// explanation on the phone, live and after reload, in the canonical adapter; a genuine
// provider failure keeps its existing copy.
// Run: cd mira-mobile && npx vitest run src/unified/__tests__/output-hygiene-reason
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { interruptedTurn, threadMessages } from "../../chat-adapter/turns-to-parts";
import { ENERGIZED_ELECTRICAL_HAZARD, isTruncatedTurn, parseChatSse } from "../../lib/sse";
import { OUTPUT_HYGIENE_STATUS_MESSAGE, toThread, withLiveHygieneMarkers, type UnifiedNotebookMeta } from "../to-interaction";

const META: UnifiedNotebookMeta = {
  notebookId: "nb-1",
  title: "Drive A",
  tenantId: "t-1",
  asset: { id: "asset-1", name: "Launch 2 Drive A", unsPath: "rides.launch2.drive_a" },
  identityConfirmed: true,
  capturedAt: "2026-11-29T18:00:00.000Z",
};
const HUB_MESSAGE = "I could not produce a clean reply this time. Please ask again.";

// The saved row the Hub writes for a hygiene failure: error, no text, the marker (route.ts #6030 F8).
const savedRow = (evidence: unknown[]) =>
  ({ id: "row-1", question: "What is P01.12?", answerText: null, answerStatus: "error", evidence, basis: null }) as never;
// A live turn that ended on the server's authoritative error status frame.
const liveTurn = (statusMessage?: string) =>
  ({ q: "What is P01.12?", a: { answer: "", status: "error", sawStatus: true, citations: [], ...(statusMessage ? { statusMessage } : {}) } as never });

function answerTurn(rows: never[], live: ReturnType<typeof liveTurn>[]) {
  const messages = withLiveHygieneMarkers(threadMessages(rows, live, null), live);
  return toThread(messages, META).turns.find((t) => t.role === "assistant")!;
}

describe("#6169 output-hygiene failure reason on mobile", () => {
  it("is byte-for-byte the Hub's status message (the two shells say the same thing)", () => {
    const hub = readFileSync(new URL("../../../../mira-hub/src/capabilities/answer-hygiene.ts", import.meta.url), "utf8");
    expect(hub).toContain(`export const OUTPUT_HYGIENE_STATUS_MESSAGE = ${JSON.stringify(OUTPUT_HYGIENE_STATUS_MESSAGE)};`);
    expect(OUTPUT_HYGIENE_STATUS_MESSAGE).toBe(HUB_MESSAGE);
  });

  it("after reload: a saved row with the marker shows the explanation as a failed turn", () => {
    const turn = answerTurn([savedRow([{ kind: "output_hygiene_failure", code: "draft_marker" }])], []);
    expect(turn.lifecycle).toBe("failed");
    expect(turn.parts).toEqual([{ type: "error", error: { code: "provider_failure", message: HUB_MESSAGE, retryable: false } }]);
  });

  it("live: the server's hygiene status frame shows the same explanation as a failed turn", () => {
    const turn = answerTurn([], [liveTurn(HUB_MESSAGE)]);
    expect(turn.lifecycle).toBe("failed");
    expect(turn.parts).toEqual([{ type: "error", error: { code: "provider_failure", message: HUB_MESSAGE, retryable: false } }]);
  });

  it("live and reloaded hygiene turns project identically", () => {
    const saved = answerTurn([savedRow([{ kind: "output_hygiene_failure", code: "unexpected_script" }])], []);
    const live = answerTurn([], [liveTurn(HUB_MESSAGE)]);
    expect(live.parts).toEqual(saved.parts);
    expect(live.lifecycle).toBe(saved.lifecycle);
  });

  it("control: a saved provider failure with no marker keeps its existing copy", () => {
    const turn = answerTurn([savedRow([])], []);
    expect(turn.lifecycle).toBe("failed");
    expect(turn.parts).toContainEqual({ type: "error", error: { code: "provider_failure", message: "The answer could not be completed.", retryable: true } });
    expect(turn.parts.some((p) => p.type === "text")).toBe(true);
  });

  it("control: a live error with any other server message (or none) keeps its existing copy", () => {
    for (const message of ["Chat stream failed — see server logs.", undefined]) {
      const turn = answerTurn([], [liveTurn(message)]);
      expect(turn.parts).toContainEqual({ type: "error", error: { code: "provider_failure", message: "The answer could not be completed.", retryable: true } });
      expect(turn.parts.some((p) => p.type === "unknown")).toBe(false);
    }
  });

  it("control: the hygiene text on an answered (non-error) live turn is not treated as a failure", () => {
    const live = [{ q: "q", a: { answer: "Fine.", status: "answered", sawStatus: true, citations: [], statusMessage: HUB_MESSAGE } as never }];
    const turn = answerTurn([], live);
    expect(turn.lifecycle).toBe("completed");
    expect(turn.parts.some((p) => p.type === "error" || p.type === "unknown")).toBe(false);
  });
});

describe("#6169 never hides a safety notice", () => {
  const error = { type: "error", error: { code: "provider_failure", message: HUB_MESSAGE, retryable: false } };
  it("a saved hygiene failure on an energized-electrical question keeps its safety notice", () => {
    const directive = { kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD };
    const turn = answerTurn([savedRow([directive, { kind: "output_hygiene_failure", code: "draft_marker" }])], []);
    expect(turn.parts.some((p) => p.type === "safety_notice")).toBe(true);
    expect(turn.parts).toContainEqual(error);
    expect(turn.parts.some((p) => p.type === "text" || p.type === "unknown")).toBe(false);
  });
  it("a live hygiene failure framed by the energized directive keeps its safety notice", () => {
    const live = [{ q: "q", a: { answer: "", status: "error", sawStatus: true, citations: [], statusMessage: HUB_MESSAGE, safetyDirective: ENERGIZED_ELECTRICAL_HAZARD } as never }];
    const turn = answerTurn([], live);
    expect(turn.parts.some((p) => p.type === "safety_notice")).toBe(true);
    expect(turn.parts).toContainEqual(error);
  });
});

describe("#6169 the chat screen feeds live turns through the marker", () => {
  it("UnifiedChat builds its messages with withLiveHygieneMarkers over the same live turns", () => {
    const host = readFileSync(new URL("../../screens/UnifiedChat.tsx", import.meta.url), "utf8");
    expect(host).toMatch(/const messages = useMemo\(\s*\(\) => withLiveHygieneMarkers\(threadMessages\(turns, liveTurns, shownPending\), liveTurns\)/);
  });
});

// #6169 R1 F1 (SAFETY): the Hub's real stream shape for a hygiene failure on an energized
// question, fresh and replayed (pinned on the Hub side by
// mira-hub/src/capabilities/__tests__/hygiene-hazard-stream.route.test.ts): a basis-less evidence
// frame carrying only the 70E directive, then the hygiene status. Fed through the REAL mobile parser.
const HAZARD_FRAME = { kind: "evidence", hazardEntries: [{ kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD }] };
const sseBody = (...frames: unknown[]) => frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
const HYGIENE_STATUS = { kind: "status", status: "error", message: HUB_MESSAGE };

describe("#6169 R1 F1: the energized warning survives a hygiene failure, live, replayed and reloaded", () => {
  const error = { type: "error", error: { code: "provider_failure", message: HUB_MESSAGE, retryable: false } };
  const warnings = (parts: readonly { type: string }[]) =>
    parts.filter((p) => p.type === "safety_notice").map((p) => (p as unknown as { notice: { severity: string } }).notice.severity);
  it("fresh and replayed streams (same frames) show the warning, as a warning, with the hygiene error", () => {
    for (const body of [
      sseBody({ kind: "sources", citations: [] }, HAZARD_FRAME, HYGIENE_STATUS),
      sseBody({ kind: "sources", citations: [], sourceSnapshot: [] }, HAZARD_FRAME, HYGIENE_STATUS),
    ]) {
      const a = parseChatSse(body);
      const turn = answerTurn([], [{ q: "q", a } as never]);
      expect(turn.lifecycle).toBe("failed");
      expect(warnings(turn.parts)).toEqual(["warning"]);
      expect(turn.parts).toContainEqual(error);
      expect(turn.parts.some((p) => p.type === "evidence_basis")).toBe(false); // no grounding claim
    }
  });
  it("the reloaded row agrees with the live stream", () => {
    const live = answerTurn([], [{ q: "q", a: parseChatSse(sseBody(HAZARD_FRAME, HYGIENE_STATUS)) } as never]);
    const saved = answerTurn([savedRow([{ kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD }, { kind: "output_hygiene_failure", code: "draft_marker" }])], []);
    expect(live.parts).toEqual(saved.parts);
  });
});

// #6169 R1 F2: a hygiene-failed turn's machine-identity card settles against the notebook's
// CURRENT identity exactly like any other turn's, live and saved.
describe("#6169 R1 F2: hygiene failures never reopen a settled identity card", () => {
  const PROPOSAL = { kind: "identity_proposal", manufacturer: "SMC", model: "SS5Y3-DUW01302" };
  const withIdentity = (confirmedIdentity: { manufacturer: string; model: string }) => ({ ...META, confirmedIdentity });
  const project = (meta: UnifiedNotebookMeta, rows: never[], live: { q: string; a: never }[]) =>
    toThread(withLiveHygieneMarkers(threadMessages(rows, live, null), live), meta).turns.find((t) => t.role === "assistant")!;
  const liveWithProposal = () => [{ q: "q", a: parseChatSse(sseBody(PROPOSAL, HYGIENE_STATUS)) as never }];
  const savedWithProposal = () => [savedRow([PROPOSAL, { kind: "output_hygiene_failure", code: "draft_marker" }])];
  for (const [label, current, outcome] of [
    ["matching", { manufacturer: "smc", model: "ss5y3 duw01302" }, "confirmed"],
    ["different", { manufacturer: "Rockwell Automation", model: "PowerFlex 525" }, "superseded"],
  ] as const) {
    it(`${label} confirmed identity -> ${outcome}, live and saved`, () => {
      for (const turn of [project(withIdentity(current), [], liveWithProposal()), project(withIdentity(current), savedWithProposal(), [])]) {
        expect(turn.lifecycle).toBe("failed");
        expect(turn.parts).toContainEqual(expect.objectContaining({ type: "identity_proposal", manufacturer: "SMC", priorOutcome: outcome }));
        expect(turn.parts).toContainEqual({ type: "error", error: { code: "provider_failure", message: HUB_MESSAGE, retryable: false } });
      }
    });
  }
});

// #6169 R2 F4 (SAFETY-ADJACENT): the Hub sends the 70E directive BEFORE its status frame, so a
// transport that breaks between the two leaves the phone holding a warning it has already parsed.
// The interrupted turn keeps it, as a warning, and still offers the transport retry. Both of
// NotebookScreen's interrupted paths (a stream that ends without status, and a stream that throws
// after the warning) build their live record through the same `interruptedTurn`.
describe("#6169 R2 F4: an interrupted stream keeps the warning it already received", () => {
  const severities = (parts: readonly { type: string }[]) =>
    parts.filter((p) => p.type === "safety_notice").map((p) => (p as unknown as { notice: { severity: string } }).notice.severity);
  const cutAfterWarning = () => parseChatSse(sseBody({ kind: "sources", citations: [] }, HAZARD_FRAME));
  const project = (a: unknown) => answerTurn([], [{ q: "q", a } as never]);

  it("precondition: the real parser holds the warning and saw no status", () => {
    const a = cutAfterWarning();
    expect(a.safetyDirective).toBe(ENERGIZED_ELECTRICAL_HAZARD);
    expect(isTruncatedTurn(a)).toBe(true);
  });

  it("the interrupted turn is failed, keeps one warning, makes no grounding claim, and offers retry", () => {
    const turn = project(interruptedTurn(cutAfterWarning()));
    expect(turn.lifecycle).toBe("failed");
    expect(severities(turn.parts)).toEqual(["warning"]);
    expect(turn.parts.some((p) => p.type === "evidence_basis" || p.type === "source")).toBe(false);
    const error = turn.parts.find((p) => p.type === "error") as unknown as { error: { retryable: boolean } };
    expect(error.error.retryable).toBe(true);
  });

  it("a stream that throws after the warning keeps it too (same record)", () => {
    const partial = { ...cutAfterWarning(), status: "" };
    expect(severities(project(interruptedTurn(partial)).parts)).toEqual(["warning"]);
  });

  it("a hard stop already on the wire still wins: one terminal notice, no directive", () => {
    const turn = project(interruptedTurn({ ...cutAfterWarning(), safetyTrigger: "loto" }));
    expect(severities(turn.parts)).toHaveLength(1);
    expect(severities(turn.parts)[0]).not.toBe("warning");
    expect(turn.lifecycle).toBe("completed");
  });

  it("control: an interrupted stream with no warning shows no notice and still offers retry", () => {
    const turn = project(interruptedTurn(parseChatSse(sseBody({ kind: "sources", citations: [] }, { kind: "content", content: "Check the" }))));
    expect(severities(turn.parts)).toEqual([]);
    expect(turn.lifecycle).toBe("failed");
  });

  it("NotebookScreen builds both interrupted paths through interruptedTurn", () => {
    const screen = readFileSync(new URL("../../screens/NotebookScreen.tsx", import.meta.url), "utf8");
    expect(screen).toMatch(/if \(isTruncatedTurn\(a\)\) \{\s*const interrupted: ChatTurn = interruptedTurn\(a\);/);
    expect(screen).toMatch(/else if \(partial\.safetyDirective !== undefined\) \{[\s\S]{0,400}interruptedTurn\(partial\)/);
  });
});
