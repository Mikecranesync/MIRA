// #6169 (#6030 R3 F8): a reply the Hub rejected for output hygiene shows the server's
// explanation on the phone, live and after reload, in the canonical adapter; a genuine
// provider failure keeps its existing copy.
// Run: cd mira-mobile && npx vitest run src/unified/__tests__/output-hygiene-reason
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { threadMessages } from "../../chat-adapter/turns-to-parts";
import { ENERGIZED_ELECTRICAL_HAZARD } from "../../lib/sse";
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
