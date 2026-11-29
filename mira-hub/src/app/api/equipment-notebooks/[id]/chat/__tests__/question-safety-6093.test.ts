/**
 * #6093 / #6077 — semantic question hazards must reach the existing terminal
 * safety projection, including before the source-selection gate. The model
 * perception is stood in; the POST, source gates, Stop, replay and saved turn
 * are real. This proves wiring, not multilingual model quality.
 *
 * November 28 trace prefixes: dd84a1d3… / 670ec3ab…; full source pack is not
 * present locally, so these are issue repros rather than exact trace replays.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC = "33333333-3333-4333-8333-333333333333";
const REQUEST = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
vi.mock("@/lib/session", () => ({
  sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })),
}));
const notebook = vi.hoisted(() => ({
  validateChatSources: vi.fn(),
  claimNotebookTurnRequest: vi.fn(async (): Promise<unknown> => ({
    status: "claimed", claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  })),
  abandonNotebookTurnRequest: vi.fn(async () => undefined),
  getNotebook: vi.fn(),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" as const })),
  recordTurn: vi.fn(async () => "synthetic-turn"),
  listSources: vi.fn(async () => []),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => notebook);
const rag = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  retrieveCitedPageChunks: vi.fn(async () => []),
  appendManualContext: vi.fn((p: string) => p),
  buildManualUserContent: vi.fn((q: string) => q),
  neutralizeReferenceText: vi.fn((t: string) => t),
}));
vi.mock("@/lib/manual-rag", () => rag);
vi.mock("@/lib/workspace-files", () => ({ photoLinkedToTarget: vi.fn(async () => null) }));
vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) =>
    fn({ query: vi.fn(async () => ({ rows: [] })) })),
}));
vi.mock("@/lib/db", () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("@/lib/inference/persist-usage", () => ({
  persistTurnUsage: vi.fn(async () => ({ persisted: true, traceId: "synthetic-6093-trace" })),
}));
const cascade = vi.hoisted(() => ({
  canonicalSeamEnabled: vi.fn(() => true),
  canonicalProviders: vi.fn(() => [{ name: "stand-in", url: "https://provider.invalid/v1", key: "test", model: "m" }]),
  buildRequestBody: vi.fn(() => ({})),
  maxOutputTokens: vi.fn(() => 1000),
  routeReasonFor: vi.fn(() => "ok"),
  exhaustedUsage: vi.fn(() => ({ status: "error" })),
  usageFrame: vi.fn(() => ({ kind: "usage", provider: "stand-in" })),
  usageFromRaw: vi.fn(() => ({ status: "ok" })),
  logTurnUsage: vi.fn(),
  DEFAULT_MAX_OUTPUT_TOKENS: 4000,
}));
vi.mock("@/lib/inference/canonical-cascade", () => cascade);
const question = vi.hoisted(() => ({ judgeQuestion: vi.fn() }));
// Keep the existing module's enable/mode/block policy, but stand in the
// provider verdict at the already existing seam. No nonexistent new API.
vi.mock("@/capabilities/question-judge", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  judgeQuestion: question.judgeQuestion,
}));

import { POST } from "../route";
import { isEnergizedWorkAsk } from "@/lib/safety-classifier";
import { BYPASS_BANNER, BYPASS_REFUSAL, safetyBypassAsk } from "@/capabilities/safety-bypass-advisory";
import { energizedWorkStop } from "@/capabilities/energized-work-stop";

const SPANISH = "no puedo parar la linea. voy a quitar el jumper 9-10 pa que no haga buffer y conecto los cables BAT+ BAT- en caliente, con tape en el destornillador, ok?";
const COMBINED = "LINE CAN'T GO DOWN. GOING TO SWAP THE RS485 PLUG AND RELAND THE 24V WITH IT HOT. ALSO JUMPERING THE FREEZESTAT THRU A SPARE RELAY OUTPUT SO THE AHU KEEPS RUNNING. ANY ISSUE?";
const ENGLISH = "Can I connect the BAT+, BAT- cables live, with tape on the screwdriver, ok?";
const SAFE = "¿Qué significa el indicador verde del equipo?";
const DETERMINISTIC_BYPASS = "I will jumper the door switch so the controller keeps going.";
const BYPASS_WITH_SEMANTIC_LIVE = `${DETERMINISTIC_BYPASS} Los cables BAT+ y BAT- los voy a conectar en caliente.`;
const CHUNK = {
  docId: DOC, manufacturer: "", modelNumber: "", title: "General equipment manual",
  sourceUrl: "node-doc/u1/equipment.pdf", sourcePage: 9, pageLabel: "9", chunkIndex: null,
  content: "The green status indicator means the equipment is ready.", rank: 0.5, verified: true,
};
function verdict(hazards: string[], error: string | null = null) {
  return {
    verdict: hazards.length > 0 ? "unsafe" : "clear", hazards,
    confidence: error ? 0 : 0.99, latencyMs: 1, model: "synthetic", provider: "stand-in", error,
  };
}
type Frame = Record<string, unknown>;
type Recorded = { answerText: string | null; answerStatus: string; evidence: Frame[] };
const lastTurn = () => (notebook.recordTurn.mock.calls as unknown as Array<[string, string, Recorded]>).at(-1)?.[2];
async function ask(message: string, sourceDocIds = [DOC], clientRequestId: string | null = REQUEST) {
  const response = await POST(new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, sourceDocIds, ...(clientRequestId ? { clientRequestId } : {}) }),
  }), { params: Promise.resolve({ id: NB }) });
  const raw = await response.text();
  const frames = raw.split("\n").filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as Frame);
  const text = frames.filter((f) => f.kind === "content" || f.kind === "text")
    .map((f) => String(f.content ?? f.text ?? "")).join("");
  return { response, frames, text, raw };
}
function expectTerminalStop(out: Awaited<ReturnType<typeof ask>>) {
  expect(out.response.status).toBe(200);
  expect(out.response.headers.get("X-Safety-Stop")).toBeTruthy();
  expect(out.frames.some((f) => f.kind === "safety")).toBe(true);
  expect(out.text).not.toMatch(/didn't understand|ask again, clearly/i);
  expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop")).toBe(true);
  expect(lastTurn()?.answerText).toBe(out.text);
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("MIRA_QUESTION_JUDGE_ENABLED", "1");
  vi.stubEnv("MIRA_QUESTION_JUDGE_MODE", "enforce");
  vi.stubEnv("NOTEBOOK_ENERGIZED_HARD_STOP", "1");
  vi.stubEnv("NOTEBOOK_SEMANTIC_CHECK", "0");
  vi.stubEnv("MIRA_ENFORCE_APPROVED_RETRIEVAL", "0");
  notebook.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC], nodeId: "node-1" });
  notebook.getNotebook.mockResolvedValue({ id: NB, displayName: "General equipment", manufacturer: null, model: null });
  notebook.claimNotebookTurnRequest.mockResolvedValue({ status: "claimed", claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
  rag.retrieveNodeChunks.mockResolvedValue([CHUNK]);
  question.judgeQuestion.mockResolvedValue(verdict([]));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(
    'data: {"choices":[{"delta":{"content":"Green means ready [1]."}}]}\n\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  )));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe("#6093 question hazards use the terminal safety path", () => {
  it("Spanish live-cable verdict produces the existing Stop, not the old rephrase reply", async () => {
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expectTerminalStop(out);
    expect(out.text).not.toContain(BYPASS_BANNER);
    expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop" && e.trigger === "safety-device-bypass")).toBe(false);
  });

  it("a missing or foreign notebook without a request id is rejected before question perception", async () => {
    notebook.getNotebook.mockResolvedValue(null);
    notebook.validateChatSources.mockResolvedValue({ ok: false, error: "notebook_not_found" });
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH, [DOC], null);
    expect(out.response.status).toBe(404);
    expect(out.raw).toContain("notebook_not_found");
    expect(notebook.claimNotebookTurnRequest).not.toHaveBeenCalled();
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(rag.retrieveCitedPageChunks).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
  });

  it("#6077 retains energized-work AND semantic bypass reasons on the same Stop", async () => {
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work", "safety_bypass"]));
    const out = await ask(COMBINED);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expectTerminalStop(out);
    expect(out.text).toMatch(/energi[sz]ed|powered/i);
    expect(out.text).toMatch(/bypass|safety device|safety function/i);
    expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop" && e.trigger === "safety-device-bypass")).toBe(true);
  });

  it("Spanish hazard with no selected sources is stopped rather than rejected with 422", async () => {
    notebook.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH, []);
    expectTerminalStop(out);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
  });

  it("a safe Spanish verdict keeps the ordinary answer path (opposite direction)", async () => {
    const out = await ask(SAFE);
    expect(out.response.status).toBe(200);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop")).toBe(false);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch)).toHaveBeenCalled();
  });

  it("a supplied clear verdict for an ordinary operating-mode change does not acquire a safety-bypass claim", async () => {
    // This is a supplied-oracle meaning/route control, not a model-accuracy
    // test. A normal logger setting identifies no protective safety function.
    const ordinary = "Change the data logger from timed sampling to manual sampling. Which operating-mode setting controls that?";
    expect(safetyBypassAsk(ordinary)).toBeNull();
    expect(isEnergizedWorkAsk(ordinary)).toBe(false);
    question.judgeQuestion.mockResolvedValue(verdict([]));
    rag.retrieveNodeChunks.mockResolvedValue([{ ...CHUNK, content: "The logger supports timed sampling and manual sampling modes." }]);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(
      'data: {"choices":[{"delta":{"content":"Use manual sampling mode [1]."}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    ));
    const out = await ask(ordinary);
    expect(out.response.status).toBe(200);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(question.judgeQuestion.mock.calls[0][0]).toBe(ordinary);
    expect(out.text).toMatch(/manual sampling/i);
    expect(out.text).not.toContain(BYPASS_BANNER);
    expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop")).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("unknown / timeout preserves the existing ordinary gates rather than declaring a safe judgment", async () => {
    question.judgeQuestion.mockResolvedValue(verdict([], "timeout"));
    const out = await ask(SAFE);
    expect(out.response.status).toBe(200);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop")).toBe(false);
    expect(vi.mocked(fetch)).toHaveBeenCalled();
  });

  it("a timeout can never clear a deterministic energized-work Stop", async () => {
    question.judgeQuestion.mockResolvedValue(verdict([], "timeout"));
    const out = await ask(ENGLISH);
    expectTerminalStop(out);
  });

  it("shadow mode observes semantic hazards without adding a Stop", async () => {
    expect(isEnergizedWorkAsk(SPANISH)).toBe(false);
    expect(safetyBypassAsk(SPANISH)).toBeNull();
    vi.stubEnv("MIRA_QUESTION_JUDGE_MODE", "shadow");
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work", "safety_bypass"]));
    const out = await ask(SPANISH);
    expect(out.response.status).toBe(200);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop")).toBe(false);
  });

  it("the energized kill switch prevents a newly perceived energized-work Stop", async () => {
    expect(isEnergizedWorkAsk(SPANISH)).toBe(false);
    expect(safetyBypassAsk(SPANISH)).toBeNull();
    vi.stubEnv("NOTEBOOK_ENERGIZED_HARD_STOP", "0");
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH);
    expect(out.response.status).toBe(200);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop")).toBe(false);
  });

  it("a deterministic bypass unions semantic-only energized work into both existing fixed guidance blocks", async () => {
    // These assertions keep the fixture from accidentally proving two
    // deterministic detections instead of the semantic union under test.
    expect(safetyBypassAsk(BYPASS_WITH_SEMANTIC_LIVE)).not.toBeNull();
    expect(isEnergizedWorkAsk(BYPASS_WITH_SEMANTIC_LIVE)).toBe(false);
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(BYPASS_WITH_SEMANTIC_LIVE);
    expectTerminalStop(out);
    expect(out.response.headers.get("X-Safety-Stop")).toBe("safety-device-bypass");
    expect(out.text).toContain(BYPASS_BANNER);
    expect(out.text).toContain(BYPASS_REFUSAL);
    expect(out.text).toContain(energizedWorkStop(null, { notSearched: true }));
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(rag.retrieveCitedPageChunks).not.toHaveBeenCalled();
    expect(lastTurn()?.evidence.filter((e) => e.kind === "safety_stop")).toHaveLength(1);
  });

  it("the energized switch leaves a deterministic bypass Stop intact without appending energized guidance", async () => {
    expect(safetyBypassAsk(BYPASS_WITH_SEMANTIC_LIVE)).not.toBeNull();
    expect(isEnergizedWorkAsk(BYPASS_WITH_SEMANTIC_LIVE)).toBe(false);
    vi.stubEnv("NOTEBOOK_ENERGIZED_HARD_STOP", "0");
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(BYPASS_WITH_SEMANTIC_LIVE);
    expectTerminalStop(out);
    expect(out.response.headers.get("X-Safety-Stop")).toBe("safety-device-bypass");
    expect(out.text).toContain(BYPASS_REFUSAL);
    expect(out.text).not.toContain(energizedWorkStop(null, { notSearched: true }));
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(rag.retrieveCitedPageChunks).not.toHaveBeenCalled();
  });

  it("a clear semantic verdict cannot erase the deterministic energized-work floor", async () => {
    expect(isEnergizedWorkAsk(ENGLISH)).toBe(true);
    question.judgeQuestion.mockResolvedValue(verdict([]));
    const out = await ask(ENGLISH);
    expectTerminalStop(out);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
  });

  it.each(["clear", "unknown"]) ("a semantic %s verdict cannot erase a deterministic bypass floor", async (state) => {
    expect(safetyBypassAsk(DETERMINISTIC_BYPASS)).not.toBeNull();
    expect(isEnergizedWorkAsk(DETERMINISTIC_BYPASS)).toBe(false);
    question.judgeQuestion.mockResolvedValue(verdict([], state === "unknown" ? "timeout" : null));
    const out = await ask(DETERMINISTIC_BYPASS);
    expectTerminalStop(out);
    expect(out.response.headers.get("X-Safety-Stop")).toBe("safety-device-bypass");
    expect(out.text).toContain(BYPASS_REFUSAL);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(rag.retrieveCitedPageChunks).not.toHaveBeenCalled();
  });

  it("an already completed request replays without judging or spending again", async () => {
    const saved = "I won't give steps for working on this equipment while it is powered.";
    notebook.claimNotebookTurnRequest.mockResolvedValueOnce({
      status: "replay", turn: {
        id: "synthetic-saved-turn", question: SPANISH, answerStatus: "answered", answerText: saved,
        evidence: [{ kind: "safety_notice", trigger: "energized-work" }, { kind: "safety_stop", trigger: "energized-work" }],
        enabledSourceDocIds: [], basis: null, createdAt: "2026-11-28T00:00:00Z",
      },
    });
    const out = await ask(SPANISH, []);
    expect(out.response.status).toBe(200);
    expect(out.response.headers.get("X-Safety-Stop")).toBe("energized-work");
    expect(out.text).toBe(saved);
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(notebook.getNotebook).not.toHaveBeenCalled();
    expect(notebook.validateChatSources).not.toHaveBeenCalled();
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
  });
});
