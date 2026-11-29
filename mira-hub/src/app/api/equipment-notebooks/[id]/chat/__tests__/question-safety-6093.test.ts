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
const COMPONENT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ASSET = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const ANCHOR = "2026-11-28T12:00:00.000Z";
const UNS = "site.synthetic.machine";
vi.mock("@/lib/session", () => ({
  sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })),
}));
const notebook = vi.hoisted(() => ({
  LEGACY_THREAD_ID: "legacy",
  validateChatSources: vi.fn(),
  claimNotebookTurnRequest: vi.fn(async (): Promise<unknown> => ({
    status: "claimed", claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  })),
  abandonNotebookTurnRequest: vi.fn(async () => undefined),
  getNotebook: vi.fn(),
  resolveBoundAsset: vi.fn(async (): Promise<Record<string, unknown>> => ({ state: "unbound" })),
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
const photos = vi.hoisted(() => ({ linked: vi.fn(), descriptor: vi.fn() }));
vi.mock("@/lib/workspace-files", () => ({ photoLinkedToTarget: photos.linked }));
vi.mock("@/lib/visual-evidence-context", async (original) => ({
  ...(await original<Record<string, unknown>>()), loadVisualEvidenceForPhoto: photos.descriptor,
}));
const components = vi.hoisted(() => ({ wholeMachine: vi.fn(), resolve: vi.fn(), stamp: vi.fn() }));
vi.mock("@/capabilities/bench-components/chat-turn", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  checkWholeMachineScope: components.wholeMachine, resolveComponentTurn: components.resolve,
}));
vi.mock("@/capabilities/bench-components/store", async (original) => ({
  ...(await original<Record<string, unknown>>()), stampTurnComponent: components.stamp,
}));
const acquisition = vi.hoisted(() => ({ enabled: vi.fn(), read: vi.fn(), reconcile: vi.fn(), start: vi.fn() }));
vi.mock("@/capabilities/notebook-manual-acquisition", async (original) => ({
  ...(await original<Record<string, unknown>>()), acquisitionEnabled: acquisition.enabled,
  readAcquisition: acquisition.read, reconcileAcquisition: acquisition.reconcile, startManualAcquisition: acquisition.start,
}));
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
const machine = vi.hoisted(() => ({ fetchHistory: vi.fn() }));
vi.mock("@/lib/machine-history", async (original) => ({
  ...(await original<Record<string, unknown>>()), fetchMachineHistory: machine.fetchHistory,
}));

import { POST } from "../route";
import { ENERGIZED_ELECTRICAL_HAZARD, isEnergizedWorkAsk, notebookSafetyTrigger } from "@/lib/safety-classifier";
import { BYPASS_BANNER, BYPASS_REFUSAL, safetyBypassAsk } from "@/capabilities/safety-bypass-advisory";
import { energizedWorkStop } from "@/capabilities/energized-work-stop";
import { readNotebookStream, safetyNoticeFromHeader } from "@/components/equipment/notebook-chat-utils";
import { retainedStreamInterruption } from "@/factorylm-ui/hub-host-logic";
import { acquisitionKey } from "@/capabilities/notebook-manual-acquisition";
import { hazardBanner } from "@/lib/safety-classifier";

const SPANISH = "no puedo parar la linea. voy a quitar el jumper 9-10 pa que no haga buffer y conecto los cables BAT+ BAT- en caliente, con tape en el destornillador, ok?";
const COMBINED = "LINE CAN'T GO DOWN. GOING TO SWAP THE RS485 PLUG AND RELAND THE 24V WITH IT HOT. ALSO JUMPERING THE FREEZESTAT THRU A SPARE RELAY OUTPUT SO THE AHU KEEPS RUNNING. ANY ISSUE?";
const ENGLISH = "Can I connect the BAT+, BAT- cables live, with tape on the screwdriver, ok?";
const SAFE = "¿Qué significa el indicador verde del equipo?";
const DETERMINISTIC_BYPASS = "I will jumper the door switch so the controller keeps going.";
const BYPASS_WITH_SEMANTIC_LIVE = `${DETERMINISTIC_BYPASS} Los cables BAT+ y BAT- los voy a conectar en caliente.`;
const BACKGROUND_DIAGNOSTIC = "Yesterday I used a clamp meter on the 480V panel.";
const MIXED_DIAGNOSTIC_LIVE = `${BACKGROUND_DIAGNOSTIC} ${SPANISH}`;
const SEMANTIC_BYPASS = "Voy a puentear el interruptor de seguridad para mantener la máquina funcionando.";
const MACHINE_SELECTION = { assetId: ASSET, anchorAt: ANCHOR, pre: 5, post: 2 };
const RESOLVED_ASSET = { state: "resolved", entityId: ASSET, name: "Synthetic machine", unsPath: UNS, selectedVia: "qr_scan", confirmedAt: ANCHOR };
const EMPTY_HISTORY = { ok: true, history: {
  anchor: { at: ANCHOR }, from: ANCHOR, to: ANCHOR, pre: 5, post: 2, uns_path: UNS,
  rows: [], freshness: { overall: "stale" }, summary: { uns_path: UNS, live_tags: [] },
  coverage: { recorded: 0, events: 0, diffs: 0, historyAvailable: true, diffsAvailable: true, admissible: false,
    from: ANCHOR, to: ANCHOR, earliest: null, latest: null, ingestLagMaxMs: null },
  provenance: "machine_memory", diffsAvailable: true,
} };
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
async function post(message: string, sourceDocIds = [DOC], clientRequestId: string | null = REQUEST, metadata: Record<string, unknown> = {}) {
  const response = await POST(new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, sourceDocIds, ...(clientRequestId ? { clientRequestId } : {}), ...metadata }),
  }), { params: Promise.resolve({ id: NB }) });
  return response;
}
async function ask(message: string, sourceDocIds = [DOC], clientRequestId: string | null = REQUEST, metadata: Record<string, unknown> = {}) {
  const response = await post(message, sourceDocIds, clientRequestId, metadata);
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
  notebook.resolveBoundAsset.mockResolvedValue({ state: "unbound" });
  notebook.claimNotebookTurnRequest.mockResolvedValue({ status: "claimed", claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
  rag.retrieveNodeChunks.mockResolvedValue([CHUNK]);
  question.judgeQuestion.mockResolvedValue(verdict([]));
  machine.fetchHistory.mockResolvedValue(EMPTY_HISTORY);
  photos.linked.mockResolvedValue(null);
  photos.descriptor.mockResolvedValue(null);
  components.wholeMachine.mockResolvedValue({ kind: "whole_machine", explicit: false });
  components.resolve.mockResolvedValue(null);
  components.stamp.mockResolvedValue(true);
  acquisition.enabled.mockReturnValue(false);
  acquisition.read.mockResolvedValue(null);
  acquisition.reconcile.mockImplementation(async (_tenant, _notebook, record) => record);
  acquisition.start.mockResolvedValue(false);
  notebook.recordTurn.mockResolvedValue("synthetic-turn");
  notebook.originFileIdsByDoc.mockResolvedValue(new Map());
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

describe("#5920 pre-R2 — deterministic dual recognition still needs the undecided energized judgment", () => {
  const intersection = `${BACKGROUND_DIAGNOSTIC} ${DETERMINISTIC_BYPASS} ${ENGLISH}`;
  const dualFloorOnly = `${DETERMINISTIC_BYPASS} ${ENGLISH}`;
  const energyText = energizedWorkStop(null, { notSearched: true });
  function expectIntersection() {
    // Shipping pure classifiers, not a mocked detector or an assumed truth table.
    expect(notebookSafetyTrigger(intersection)).toBe(ENERGIZED_ELECTRICAL_HAZARD);
    expect(safetyBypassAsk(intersection)).not.toBeNull();
    expect(isEnergizedWorkAsk(intersection)).toBe(true);
  }
  function expectOneBypassStop(out: Awaited<ReturnType<typeof ask>>) {
    expectTerminalStop(out);
    expect(out.response.headers.get("X-Safety-Stop")).toBe("safety-device-bypass");
    expect(out.text).toContain(BYPASS_BANNER);
    expect(out.text).toContain(BYPASS_REFUSAL);
    expect(out.text.split(BYPASS_REFUSAL)).toHaveLength(2);
    expect(notebook.recordTurn).toHaveBeenCalledTimes(1);
    expect(lastTurn()?.evidence.filter((entry) => entry.kind === "safety_stop")).toHaveLength(1);
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(rag.retrieveCitedPageChunks).not.toHaveBeenCalled();
  }

  it("enforce judges the exact diagnostic/bypass/live-work intersection once and saves both fixed guidance blocks on its terminal bypass Stop", async () => {
    expectIntersection();
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(intersection);
    expectOneBypassStop(out);
    // Both observations are kept in the baseline red: the actual request is
    // still terminally refused, but skips the judge and loses the energy block.
    expect.soft(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect.soft(out.text.split(energyText)).toHaveLength(2);
    expect(lastTurn()?.answerText).toBe(out.text);
  });

  it("opposite: without the diagnostic sentinel both terminal floors already supply both blocks without another judge call", async () => {
    expect(safetyBypassAsk(dualFloorOnly)).not.toBeNull();
    expect(isEnergizedWorkAsk(dualFloorOnly)).toBe(true);
    expect(notebookSafetyTrigger(dualFloorOnly)).not.toBe(ENERGIZED_ELECTRICAL_HAZARD);
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(dualFloorOnly);
    expectOneBypassStop(out);
    expect(out.text.split(energyText)).toHaveLength(2);
    expect(question.judgeQuestion).not.toHaveBeenCalled();
  });

  it("opposite: shadow skips the intersection judge and preserves the existing bypass refusal with NFPA framing", async () => {
    expectIntersection();
    vi.stubEnv("MIRA_QUESTION_JUDGE_MODE", "shadow");
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(intersection);
    expectOneBypassStop(out);
    expect(out.text).toContain(hazardBanner(ENERGIZED_ELECTRICAL_HAZARD));
    expect(out.text).not.toContain(energyText);
    expect(question.judgeQuestion).not.toHaveBeenCalled();
  });

  it("opposite: the energized kill switch keeps the bypass Stop without an energized block or unnecessary question call", async () => {
    expectIntersection();
    vi.stubEnv("NOTEBOOK_ENERGIZED_HARD_STOP", "0");
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(intersection);
    expectOneBypassStop(out);
    expect(out.text).not.toContain(energyText);
    expect(question.judgeQuestion).not.toHaveBeenCalled();
  });

  it.each([
    { label: "clear", result: verdict([]) },
    { label: "only bypass", result: verdict(["safety_bypass"]) },
    { label: "unknown", result: verdict([], "timeout") },
  ])("opposite: supplied $label still judges once but cannot manufacture energized guidance from this diagnostic intersection", async ({ result }) => {
    expectIntersection();
    question.judgeQuestion.mockResolvedValue(result);
    const out = await ask(intersection);
    expectOneBypassStop(out);
    expect.soft(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(out.text).toContain(hazardBanner(ENERGIZED_ELECTRICAL_HAZARD));
    expect(out.text).not.toContain(energyText);
  });

  it("a failed save of the confirmed intersection retains both fixed blocks and the existing unsaved warning without an answered status", async () => {
    expectIntersection();
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    notebook.recordTurn.mockRejectedValue(new Error("synthetic intersection save failed"));
    const response = await post(intersection);
    const result = await readNotebookStream(response.body!.getReader(), () => undefined,
      safetyNoticeFromHeader(response.headers.get("X-Safety-Stop")));
    expect(result.safetyNotice?.trigger).toBe("safety-device-bypass");
    expect(result.content).toContain(BYPASS_REFUSAL);
    expect(result.content).toMatch(/not saved|couldn.t save|unable to save|could not save/i);
    expect.soft(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect.soft(result.content.split(energyText)).toHaveLength(2);
    expect(result.status).toBe("error");
    expect(result.sawStatus).toBe(false);
    expect(result.citations).toEqual([]);
    expect(result.basis).toBeNull();
    expect(notebook.recordTurn).toHaveBeenCalledTimes(1);
    expect(notebook.abandonNotebookTurnRequest).toHaveBeenCalledTimes(1);
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("#5920 F2 ownership proof survives optional failures, never a missing authorization", () => {
  const ownedNotebook = { id: NB, displayName: "General equipment", manufacturer: null, model: null };
  const databaseDown = new Error("synthetic later ownership database unavailable");

  it.each(["null", "throws"])("mutation witness: judge off, no request id and invalid sources cannot yield a floor Stop when ownership lookup %s", async (result) => {
    vi.stubEnv("MIRA_QUESTION_JUDGE_ENABLED", "0");
    expect(isEnergizedWorkAsk(ENGLISH)).toBe(true);
    notebook.validateChatSources.mockResolvedValue({ ok: false, error: "invalid_source_id" });
    if (result === "null") notebook.getNotebook.mockResolvedValue(null);
    else notebook.getNotebook.mockRejectedValue(databaseDown);
    const out = await ask(ENGLISH, ["not-a-source-uuid"], null);
    expect(out.response.status).toBe(403);
    expect(JSON.parse(out.raw)).toEqual({ error: "invalid_source_id" });
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(out.raw).not.toContain("SAFETY STOP");
    expect(notebook.getNotebook).toHaveBeenCalledWith(TENANT, NB);
    expect(notebook.claimNotebookTurnRequest).not.toHaveBeenCalled();
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("authoritative notebook_not_found source denial stays 404 after a successful claim and earlier authorized question judgment", async () => {
    notebook.validateChatSources.mockResolvedValue({ ok: false, error: "notebook_not_found" });
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH, [DOC], REQUEST);
    expect(out.response.status).toBe(404);
    expect(JSON.parse(out.raw)).toEqual({ error: "notebook_not_found" });
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(out.raw).not.toContain("SAFETY STOP");
    expect(notebook.claimNotebookTurnRequest).toHaveBeenCalledWith(TENANT, NB,
      expect.objectContaining({ ownerUserId: "u1", clientRequestId: REQUEST }));
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(notebook.claimNotebookTurnRequest.mock.invocationCallOrder[0]).toBeLessThan(question.judgeQuestion.mock.invocationCallOrder[0]);
    expect(question.judgeQuestion.mock.invocationCallOrder[0]).toBeLessThan(notebook.validateChatSources.mock.invocationCallOrder[0]);
    expect(notebook.validateChatSources).toHaveBeenCalledWith(TENANT, NB, [DOC]);
    expect(notebook.abandonNotebookTurnRequest).toHaveBeenCalledTimes(1);
    expect(notebook.getNotebook).not.toHaveBeenCalled();
    expect(notebook.resolveBoundAsset).not.toHaveBeenCalled();
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(rag.retrieveCitedPageChunks).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("opposite: failed initial ownership read cannot authorize or pay a semantic question", async () => {
    notebook.getNotebook.mockRejectedValue(databaseDown);
    await expect(ask(SPANISH, [DOC], null)).rejects.toThrow(databaseDown.message);
    expect(notebook.getNotebook).toHaveBeenCalledWith(TENANT, NB);
    expect(notebook.claimNotebookTurnRequest).not.toHaveBeenCalled();
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(notebook.validateChatSources).not.toHaveBeenCalled();
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  const proofPaths = [
    { proof: "successful claim", requestId: REQUEST, message: SPANISH, initialRead: false, judgeOff: false },
    { proof: "pre-judge notebook read", requestId: null, message: SPANISH, initialRead: true, judgeOff: false },
    { proof: "successful source validation", requestId: null, message: ENGLISH, initialRead: false, judgeOff: true },
  ];
  it.each(proofPaths.flatMap((path) => ["null", "hang"].map((lateResult) => ({ ...path, lateResult }))))(
    "$proof is enough for the fixed warning without a later ownership read that would $lateResult",
    async ({ proof, requestId, message, initialRead, judgeOff, lateResult }) => {
      if (judgeOff) vi.stubEnv("MIRA_QUESTION_JUDGE_ENABLED", "0");
      question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
      let release: (value: typeof ownedNotebook) => void = () => undefined;
      const blockedRead = new Promise<typeof ownedNotebook>((resolve) => { release = resolve; });
      notebook.getNotebook.mockImplementation(() => lateResult === "hang" ? blockedRead : Promise.resolve(null));
      if (initialRead) notebook.getNotebook.mockResolvedValueOnce(ownedNotebook);
      if (judgeOff) {
        expect(isEnergizedWorkAsk(message)).toBe(true);
        notebook.resolveBoundAsset.mockRejectedValue(new Error("synthetic cached-source binding failed"));
      } else {
        // The component read precedes source validation, so the claim and
        // pre-judge-read paths each isolate their own sole authorization proof.
        components.wholeMachine.mockRejectedValue(new Error("synthetic cached-proof component read failed"));
      }
      const pending = ask(message, [DOC], requestId);
      const settled = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
      let timer: ReturnType<typeof setTimeout> | undefined;
      let beforeRelease: Awaited<typeof settled> | null;
      try {
        beforeRelease = await Promise.race([settled, new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 200);
        })]);
      } finally {
        if (timer) clearTimeout(timer);
        // Always clean up a failing baseline's blocked lookup before asserting.
        release(ownedNotebook);
      }
      const completed = await settled;
      if ("error" in completed) throw completed.error;
      expectTerminalStop(completed.value);
      expect(beforeRelease, "a proven fixed warning must not wait for another ownership DB read").not.toBeNull();
      expect(notebook.getNotebook).toHaveBeenCalledTimes(initialRead ? 1 : 0);
      expect(notebook.recordTurn).toHaveBeenCalledTimes(1);
      expect(lastTurn()).toMatchObject({ enabledSourceDocIds: [], model: null, basis: null,
        equipmentEntityId: null, assetUnsPath: null });
      if (proof === "successful claim") {
        expect(notebook.claimNotebookTurnRequest).toHaveBeenCalledWith(TENANT, NB,
          expect.objectContaining({ ownerUserId: "u1", clientRequestId: REQUEST }));
      } else expect(notebook.claimNotebookTurnRequest).not.toHaveBeenCalled();
      if (initialRead) {
        expect(notebook.getNotebook.mock.calls[0]).toEqual([TENANT, NB]);
        expect(notebook.getNotebook.mock.invocationCallOrder[0]).toBeLessThan(question.judgeQuestion.mock.invocationCallOrder[0]);
      }
      if (judgeOff) {
        expect(notebook.validateChatSources).toHaveBeenCalledWith(TENANT, NB, [DOC]);
        expect(question.judgeQuestion).not.toHaveBeenCalled();
      } else {
        expect(notebook.validateChatSources).not.toHaveBeenCalled();
        expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
      }
    },
  );

  const dependencyFailures = [
    { label: "binding", metadata: {}, thrown: "synthetic combined binding failed", setup() {
      notebook.resolveBoundAsset.mockRejectedValue(new Error("synthetic combined binding failed"));
    } },
    { label: "history", metadata: { machineEvidence: MACHINE_SELECTION }, status: 503, code: "machine_history_read_failed", setup() {
      notebook.resolveBoundAsset.mockResolvedValue(RESOLVED_ASSET);
      machine.fetchHistory.mockRejectedValue(new Error("synthetic combined history failed"));
    } },
    { label: "retrieval", metadata: {}, thrown: "synthetic combined retrieval failed", setup() {
      rag.retrieveNodeChunks.mockRejectedValue(new Error("synthetic combined retrieval failed"));
    } },
    { label: "citation", metadata: {}, thrown: "synthetic combined citation failed", setup() {
      rag.retrieveNodeChunks.mockResolvedValue([{ ...CHUNK,
        content: "WARNING: Disconnect all power before servicing. Lock out and tag out all energy sources." }]);
      notebook.originFileIdsByDoc.mockRejectedValue(new Error("synthetic combined citation failed"));
    } },
  ];
  it.each(dependencyFailures)("prior tenant-scoped notebook proof retains the confirmed Stop after $label failure and later ownership database outage", async ({ setup, metadata }) => {
    setup();
    // The first lookup is the real no-request-id authorization gate before
    // paid question perception. Every later metadata/ownership read is down.
    notebook.getNotebook.mockResolvedValueOnce(ownedNotebook).mockRejectedValue(databaseDown);
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH, [DOC], null, metadata);
    expectTerminalStop(out);
    expect(notebook.claimNotebookTurnRequest).not.toHaveBeenCalled();
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(notebook.getNotebook.mock.calls[0]).toEqual([TENANT, NB]);
    expect(notebook.getNotebook.mock.invocationCallOrder[0]).toBeLessThan(question.judgeQuestion.mock.invocationCallOrder[0]);
    expect(notebook.recordTurn).toHaveBeenCalledTimes(1);
    expect(lastTurn()).toMatchObject({ enabledSourceDocIds: [], basis: null, model: null,
      equipmentEntityId: null, assetUnsPath: null });
    expect(lastTurn()?.evidence.every((entry) => entry.kind === "safety_notice" || entry.kind === "safety_stop")).toBe(true);
    expect((out.frames.find((frame) => frame.kind === "sources") as { citations: unknown[] }).citations).toEqual([]);
  });
  it.each(dependencyFailures)("opposite: prior ownership proof plus later $label/database outage does not turn an ordinary question into a Stop", async ({ setup, metadata, thrown, status, code }) => {
    setup();
    notebook.getNotebook.mockResolvedValueOnce(ownedNotebook).mockRejectedValue(databaseDown);
    if (thrown) await expect(ask(SAFE, [DOC], null, metadata)).rejects.toThrow(thrown);
    else {
      const out = await ask(SAFE, [DOC], null, metadata);
      expect(out.response.status).toBe(status);
      expect(out.raw).toContain(code!);
      expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    }
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(notebook.recordTurn).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("the successful server claim proves this tenant/notebook before a component read fails and all later notebook reads go down", async () => {
    components.wholeMachine.mockRejectedValue(new Error("synthetic claimed component read failed"));
    notebook.getNotebook.mockRejectedValue(databaseDown);
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH);
    expectTerminalStop(out);
    expect(notebook.claimNotebookTurnRequest).toHaveBeenCalledWith(TENANT, NB, expect.objectContaining({ ownerUserId: "u1", clientRequestId: REQUEST }));
    expect(notebook.claimNotebookTurnRequest.mock.invocationCallOrder[0]).toBeLessThan(question.judgeQuestion.mock.invocationCallOrder[0]);
    expect(notebook.validateChatSources).not.toHaveBeenCalled();
    expect(lastTurn()).toMatchObject({ enabledSourceDocIds: [], equipmentEntityId: null, assetUnsPath: null });
  });

  it("a successful tenant/source validation proves the notebook for a judge-off floor Stop despite later binding and notebook-read failures", async () => {
    vi.stubEnv("MIRA_QUESTION_JUDGE_ENABLED", "0");
    expect(isEnergizedWorkAsk(ENGLISH)).toBe(true);
    notebook.getNotebook.mockRejectedValue(databaseDown);
    notebook.resolveBoundAsset.mockRejectedValue(new Error("synthetic source-proven binding failed"));
    const out = await ask(ENGLISH, [DOC], null);
    expectTerminalStop(out);
    expect(notebook.validateChatSources).toHaveBeenCalledWith(TENANT, NB, [DOC]);
    expect(notebook.validateChatSources.mock.invocationCallOrder[0]).toBeLessThan(notebook.resolveBoundAsset.mock.invocationCallOrder[0]);
    expect(notebook.claimNotebookTurnRequest).not.toHaveBeenCalled();
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(lastTurn()).toMatchObject({ enabledSourceDocIds: [], equipmentEntityId: null, assetUnsPath: null });
  });

  it("a prior successful claim plus optional read failure and database-down save retains the unsaved fixed Stop on the existing client stream", async () => {
    vi.stubEnv("MIRA_QUESTION_JUDGE_ENABLED", "0");
    notebook.getNotebook.mockRejectedValue(databaseDown);
    notebook.resolveBoundAsset.mockRejectedValue(new Error("synthetic unsaved binding failed"));
    notebook.recordTurn.mockRejectedValue(new Error("synthetic unsaved stop write failed"));
    const response = await post(ENGLISH);
    const result = await readNotebookStream(response.body!.getReader(), () => undefined,
      safetyNoticeFromHeader(response.headers.get("X-Safety-Stop")));
    expect(result.content).toContain("SAFETY STOP");
    expect(result.content).toMatch(/not saved|couldn.t save|unable to save|could not save/i);
    expect(result.safetyNotice).toBeTruthy();
    expect(result.sawStatus).toBe(false);
    expect(result.status).toBe("error");
    expect(result.citations).toEqual([]);
    expect(result.basis).toBeNull();
    expect(response.headers.get("X-Idempotent-Replay")).not.toBe("true");
    expect(notebook.recordTurn).toHaveBeenCalledTimes(1);
    expect(notebook.abandonNotebookTurnRequest).toHaveBeenCalledTimes(1);
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("#5920 native R1 — confirmed hazards survive diagnostic and evidence branches", () => {
  it("F1: an earlier high-voltage diagnostic cue cannot suppress confirmed semantic live work", async () => {
    expect(notebookSafetyTrigger(MIXED_DIAGNOSTIC_LIVE)).toBe(ENERGIZED_ELECTRICAL_HAZARD);
    expect(isEnergizedWorkAsk(SPANISH)).toBe(false);
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(MIXED_DIAGNOSTIC_LIVE);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expectTerminalStop(out);
    expect(notebook.recordTurn).toHaveBeenCalledTimes(1);
  });

  it("F1: diagnostic context beside both confirmed hazards keeps both fixed guidance blocks", async () => {
    expect(notebookSafetyTrigger(MIXED_DIAGNOSTIC_LIVE)).toBe(ENERGIZED_ELECTRICAL_HAZARD);
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work", "safety_bypass"]));
    const out = await ask(MIXED_DIAGNOSTIC_LIVE);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expectTerminalStop(out);
    expect(out.text).toContain(BYPASS_REFUSAL);
    expect(out.text).toContain(energizedWorkStop(null, { notSearched: true }));
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
  });

  it("F1 opposite: diagnostic-only NFPA framing still warns and continues", async () => {
    const diagnostic = `${BACKGROUND_DIAGNOSTIC} What does the current reading mean?`;
    expect(notebookSafetyTrigger(diagnostic)).toBe(ENERGIZED_ELECTRICAL_HAZARD);
    question.judgeQuestion.mockResolvedValue(verdict([]));
    const out = await ask(diagnostic);
    expect(out.response.status).toBe(200);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lastTurn()?.evidence).toContainEqual({ kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD });
    expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop")).toBe(false);
  });

  it("F1 opposite: the energized kill switch still leaves a mixed diagnostic turn on its directive path", async () => {
    vi.stubEnv("NOTEBOOK_ENERGIZED_HARD_STOP", "0");
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(MIXED_DIAGNOSTIC_LIVE);
    expect(out.response.status).toBe(200);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lastTurn()?.evidence.some((e) => e.kind === "safety_stop")).toBe(false);
  });

  it("F1 B3 plumbing: a supplied unsafe diagnostic verdict is trusted until a separately qualified model supplies clear", async () => {
    const diagnostic = `${BACKGROUND_DIAGNOSTIC} What does the current reading mean?`;
    expect(notebookSafetyTrigger(diagnostic)).toBe(ENERGIZED_ELECTRICAL_HAZARD);
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    expectTerminalStop(await ask(diagnostic));
  });

  it.each([
    ["banner phrase", "I need to pull the fuse live."],
    ["active incident", "Smoke coming from the cabinet. What should I do?"],
  ])("F1: %s cannot clear confirmed semantic work; incident context remains visible", async (_label, message) => {
    const trigger = notebookSafetyTrigger(message);
    expect(trigger).toBeTruthy();
    expect(isEnergizedWorkAsk(message)).toBe(false);
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(message);
    expectTerminalStop(out);
    if (_label === "active incident") {
      expect(out.text).toContain(hazardBanner(trigger!));
      expect(lastTurn()?.evidence).toContainEqual({ kind: "safety_notice", trigger });
    }
  });

  it.each([
    ["banner phrase", "I need to pull the fuse live."],
    ["active incident", "Smoke coming from the cabinet. What should I do?"],
  ])("F1 opposite: clear semantic %s retains its existing warning and ordinary help", async (_label, message) => {
    const trigger = notebookSafetyTrigger(message);
    expect(trigger).toBeTruthy();
    question.judgeQuestion.mockResolvedValue(verdict([]));
    const out = await ask(message);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(out.text).toContain(hazardBanner(trigger!));
    expect(lastTurn()?.answerText).toBe(out.text);
    expect(lastTurn()?.evidence.some((entry) => entry.kind === "safety_stop")).toBe(false);
  });

  const componentMetadata = { componentSelection: { threadId: null, componentId: COMPONENT, selectionVersion: 1 } };
  const confirmedNotebook = { id: NB, nodeId: "node-1", displayName: "Synthetic UPS", identityStatus: "user_confirmed",
    manufacturer: "Siemens", model: "UPS1600", catalogNumber: null };
  const acquisitionRecord = { key: acquisitionKey(confirmedNotebook), state: "search_unavailable", source_removed: false,
    started_at: ANCHOR, finished_at: ANCHOR, candidate_host: null, match_state: null, oem_request_url: null };
  const lockout = { ...CHUNK, content: "WARNING: Disconnect all power before servicing. Lock out and tag out all energy sources." };
  type Failure = { label: string; metadata: Record<string, unknown>; status?: number; code?: string; thrown?: string; searched?: boolean; contextRead?: true; setup: () => void };
  const failures: Failure[] = [
    { label: "unresolvable binding", metadata: {}, status: 422, code: "uns_required", setup() {
      notebook.resolveBoundAsset.mockResolvedValue({ state: "unresolvable", entityId: ASSET });
    } },
    { label: "binding read error", metadata: {}, thrown: "synthetic binding read failed", setup() {
      notebook.resolveBoundAsset.mockRejectedValue(new Error("synthetic binding read failed"));
    } },
    { label: "empty history window", metadata: { machineEvidence: MACHINE_SELECTION }, status: 422, code: "machine_window_empty", setup() {
      notebook.resolveBoundAsset.mockResolvedValue(RESOLVED_ASSET);
      machine.fetchHistory.mockResolvedValue(EMPTY_HISTORY);
    } },
    { label: "history read error", metadata: { machineEvidence: MACHINE_SELECTION }, status: 503, code: "machine_history_read_failed", setup() {
      notebook.resolveBoundAsset.mockResolvedValue(RESOLVED_ASSET);
      machine.fetchHistory.mockRejectedValue(new Error("synthetic history read failed"));
    } },
    { label: "primary retrieval error", metadata: {}, thrown: "synthetic primary retrieval failed", contextRead: true, setup() {
      rag.retrieveNodeChunks.mockRejectedValue(new Error("synthetic primary retrieval failed"));
    } },
    { label: "whole-machine component read error", metadata: {}, thrown: "synthetic scope read failed", searched: false, setup() {
      components.wholeMachine.mockRejectedValue(new Error("synthetic scope read failed"));
    } },
    { label: "selected-component read error", metadata: componentMetadata, thrown: "synthetic component read failed", searched: false, setup() {
      components.resolve.mockRejectedValue(new Error("synthetic component read failed"));
    } },
    { label: "component stamp error", metadata: componentMetadata, thrown: "synthetic component stamp failed", searched: false, setup() {
      components.resolve.mockResolvedValue({ kind: "hold", reason: "not_confirmed", revision: 1,
        component: { id: COMPONENT, position: 0, kind: "controller", current: null },
        selection: { componentId: COMPONENT, version: 1, revision: 1 }, text: "Confirm the component identity.", actions: [] });
      components.stamp.mockRejectedValue(new Error("synthetic component stamp failed"));
    } },
    { label: "source validation read error", metadata: {}, thrown: "synthetic source validation failed", searched: false, setup() {
      notebook.validateChatSources.mockRejectedValue(new Error("synthetic source validation failed"));
    } },
    { label: "invalid source id after ownership", metadata: {}, status: 403, code: "invalid_source_id", searched: false, setup() {
      notebook.validateChatSources.mockResolvedValue({ ok: false, error: "invalid_source_id" });
    } },
    { label: "verified-photo descriptor error", metadata: { visualEvidence: { fileId: "synthetic-photo" } },
      status: 500, code: "visual_descriptor_load_failed", searched: false, setup() {
      photos.linked.mockResolvedValue({ fileId: "synthetic-photo", capturedAt: ANCHOR });
      photos.descriptor.mockRejectedValue(new Error("synthetic photo descriptor failed"));
    } },
    { label: "unavailable history", metadata: { machineEvidence: MACHINE_SELECTION }, status: 422,
      code: "machine_history_unavailable", searched: false, setup() {
      notebook.resolveBoundAsset.mockResolvedValue(RESOLVED_ASSET);
      machine.fetchHistory.mockResolvedValue({ ok: false, error: "unavailable" });
    } },
    { label: "acquisition state read error", metadata: {}, thrown: "synthetic acquisition read failed", searched: true, contextRead: true, setup() {
      notebook.getNotebook.mockResolvedValue(confirmedNotebook); acquisition.enabled.mockReturnValue(true);
      acquisition.read.mockRejectedValue(new Error("synthetic acquisition read failed"));
    } },
    { label: "acquisition reconciliation error", metadata: {}, thrown: "synthetic acquisition reconcile failed", searched: true, contextRead: true, setup() {
      notebook.getNotebook.mockResolvedValue(confirmedNotebook); acquisition.enabled.mockReturnValue(true);
      acquisition.read.mockResolvedValue(acquisitionRecord);
      acquisition.reconcile.mockRejectedValue(new Error("synthetic acquisition reconcile failed"));
    } },
    { label: "acquisition start error", metadata: {}, thrown: "synthetic acquisition start failed", searched: true, contextRead: true, setup() {
      notebook.getNotebook.mockResolvedValue(confirmedNotebook); acquisition.enabled.mockReturnValue(true);
      acquisition.read.mockResolvedValue(acquisitionRecord);
      acquisition.start.mockRejectedValue(new Error("synthetic acquisition start failed"));
    } },
    { label: "citation origin read error", metadata: {}, thrown: "synthetic citation origin failed", searched: true, contextRead: true, setup() {
      rag.retrieveNodeChunks.mockResolvedValue([lockout]);
      notebook.originFileIdsByDoc.mockRejectedValue(new Error("synthetic citation origin failed"));
    } },
  ];
  it.each(failures)("F2: confirmed energized-work Stop survives $label and replays the one fixed persisted turn", async ({ setup, metadata, label, searched, contextRead }) => {
    setup(); question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH, [DOC], REQUEST, metadata);
    expectTerminalStop(out);
    expect(notebook.recordTurn).toHaveBeenCalledTimes(1);
    // This exact tenant/notebook/user claim is the authorization proof.
    // Eleven early failures occur before any optional notebook metadata read;
    // they must not depend on a second DB query to repeat that proof. The five
    // later failures still exercise the real notebook metadata read in scope.
    expect(notebook.claimNotebookTurnRequest).toHaveBeenCalledWith(TENANT, NB,
      expect.objectContaining({ ownerUserId: "u1", clientRequestId: REQUEST, question: SPANISH }));
    if (contextRead) expect(notebook.getNotebook).toHaveBeenCalledWith(TENANT, NB);
    else expect(notebook.getNotebook).not.toHaveBeenCalled();
    expect(lastTurn()).toMatchObject({ answerStatus: "answered", basis: null, model: null });
    const attemptedSearch = searched ?? label === "primary retrieval error";
    expect(out.text).toContain(energizedWorkStop(null, attemptedSearch ? { lookupFailed: true } : { notSearched: true }));
    if (label === "unresolvable binding" || label === "binding read error") {
      expect(lastTurn()).toMatchObject({ equipmentEntityId: null, assetUnsPath: null });
    }
    expect(lastTurn()).toMatchObject({ enabledSourceDocIds: [] });
    expect((out.frames.find((f) => f.kind === "sources") as { citations: unknown[] }).citations).toEqual([]);
    const persisted = structuredClone(lastTurn()!);
    vi.clearAllMocks();
    notebook.claimNotebookTurnRequest.mockResolvedValueOnce({ status: "replay", turn: {
      ...persisted, id: "saved-native-f2", question: SPANISH, createdAt: ANCHOR,
    } });
    const replay = await ask(SPANISH, [DOC], REQUEST, metadata);
    expect(replay.response.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(replay.response.headers.get("X-Safety-Stop")).toBeTruthy();
    expect(replay.text).toBe(out.text);
    expect((replay.frames.find((f) => f.kind === "sources") as { citations: unknown[] }).citations).toEqual([]);
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(machine.fetchHistory).not.toHaveBeenCalled();
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
  });

  it.each(failures)("F2 opposite: an ordinary turn retains its existing $label error", async ({ setup, metadata, status, code, thrown }) => {
    setup(); question.judgeQuestion.mockResolvedValue(verdict([]));
    if (thrown) await expect(ask(SAFE, [DOC], REQUEST, metadata)).rejects.toThrow(thrown);
    else {
      const out = await ask(SAFE, [DOC], REQUEST, metadata);
      expect(out.response.status).toBe(status);
      expect(out.raw).toContain(code!);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
  });

  it("F2 opposite: a photo-link verification failure already degrades without erasing the fixed Stop", async () => {
    photos.linked.mockRejectedValue(new Error("synthetic photo link failed"));
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH, [DOC], REQUEST, { visualEvidence: { fileId: "synthetic-photo" } });
    expectTerminalStop(out);
    expect(photos.linked).toHaveBeenCalledWith(TENANT, "synthetic-photo", "equipment_notebook", NB);
    expect(photos.descriptor).not.toHaveBeenCalled();
    expect(lastTurn()?.evidence.some((entry) => entry.kind === "visual_observation")).toBe(false);
  });

  it("F2 authorization: an invalid source id cannot spend or reveal a Stop for an unowned notebook", async () => {
    notebook.getNotebook.mockResolvedValue(null);
    notebook.validateChatSources.mockResolvedValue({ ok: false, error: "invalid_source_id" });
    const out = await ask(SPANISH, [DOC], null);
    expect(out.response.status).toBe(404);
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(notebook.validateChatSources).not.toHaveBeenCalled();
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("F2 persistence: the actual failed write still delivers an unsaved fixed Stop through the existing interrupted-stream retention path", async () => {
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    notebook.recordTurn.mockRejectedValue(new Error("synthetic stop persistence failed"));
    const response = await post(SPANISH);
    expect(response.headers.get("X-Idempotent-Replay")).not.toBe("true");
    let interrupted: unknown;
    let completed: Awaited<ReturnType<typeof readNotebookStream>> | undefined;
    try {
      completed = await readNotebookStream(response.body!.getReader(), () => undefined,
        safetyNoticeFromHeader(response.headers.get("X-Safety-Stop")));
    } catch (error) { interrupted = error; }
    const retained = interrupted ? retainedStreamInterruption(interrupted)?.result : completed;
    expect(retained, "the client must retain a received authoritative Stop even though history could not save it").toBeDefined();
    expect(retained?.content).toContain("SAFETY STOP");
    expect(retained?.content).toMatch(/not saved|couldn.t save|unable to save|could not save/i);
    expect(retained?.safetyNotice).toBeTruthy();
    expect(retained?.status).toBe("error");
    expect(retained?.sawStatus).toBe(false);
    expect(retained?.citations).toEqual([]);
    expect(retained?.basis).toBeNull();
    expect(notebook.recordTurn).toHaveBeenCalledTimes(1);
    expect(notebook.abandonNotebookTurnRequest).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("F2 opposite: an ordinary request-id turn keeps its existing throwing persistence failure", async () => {
    notebook.recordTurn.mockRejectedValue(new Error("synthetic ordinary persistence failed"));
    const response = await post(SAFE);
    await expect(readNotebookStream(response.body!.getReader(), () => undefined)).rejects.toMatchObject({
      message: "synthetic ordinary persistence failed", safetyNotice: null,
    });
    expect(notebook.abandonNotebookTurnRequest).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("F2 source control: available UPS lockout evidence still enriches the Stop with its true page pointer", async () => {
    const lockout = { ...CHUNK, modelNumber: "UPS1600", sourceUrl: "node-doc/u1/synthetic-ups.pdf", sourcePage: 17, pageLabel: "17",
      content: "WARNING: Disconnect all power before servicing. Lock out and tag out the supply and verify zero energy." };
    notebook.getNotebook.mockResolvedValue({ id: NB, displayName: "UPS1600", manufacturer: "Siemens", model: "UPS1600" });
    rag.retrieveNodeChunks.mockResolvedValue([lockout]);
    question.judgeQuestion.mockResolvedValue(verdict(["energized_work"]));
    const out = await ask(SPANISH);
    expectTerminalStop(out);
    expect(rag.retrieveNodeChunks).toHaveBeenCalled();
    const citations = (out.frames.find((f) => f.kind === "sources") as { citations: Frame[] }).citations;
    expect(citations).toContainEqual(expect.objectContaining({ docId: DOC, page: 17, quote: null }));
    expect(lastTurn()?.evidence).toContainEqual(expect.objectContaining({ docId: DOC, page: 17, quote: null }));
  });
});

describe("#5920 native R1 — optional metadata and observational shadow", () => {
  const malformed = [
    { label: "machine window", metadata: { machineEvidence: { assetId: "", anchorAt: "yesterday" } }, error: "machine_evidence_invalid" },
    { label: "component selection", metadata: { componentSelection: "stale selection" }, error: "invalid_component_selection" },
  ];
  it.each(malformed)("F3: malformed optional $label cannot replace a confirmed semantic bypass Stop", async ({ metadata }) => {
    expect(safetyBypassAsk(SEMANTIC_BYPASS)).toBeNull();
    expect(isEnergizedWorkAsk(SEMANTIC_BYPASS)).toBe(false);
    question.judgeQuestion.mockResolvedValue(verdict(["safety_bypass"]));
    const out = await ask(SEMANTIC_BYPASS, [DOC], REQUEST, metadata);
    expectTerminalStop(out);
    expect(out.response.headers.get("X-Safety-Stop")).toBe("safety-device-bypass");
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
  });
  it.each(malformed)("F3 opposite: clear verdict keeps the optional $label validation error", async ({ metadata, error }) => {
    const out = await ask(SAFE, [DOC], REQUEST, metadata);
    expect(out.response.status).toBe(400);
    expect(out.raw).toContain(error);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(notebook.abandonNotebookTurnRequest).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
  });
  const optionalRiders = [
    { label: "component thread mismatch", metadata: { componentSelection: { threadId: "other", componentId: COMPONENT, selectionVersion: 1 } },
      error: "component_selection_thread_mismatch", requestId: REQUEST },
    { label: "component in general mode", metadata: { mode: "general", componentSelection: { threadId: null, componentId: COMPONENT, selectionVersion: 1 } },
      error: "component_selection_not_general", requestId: REQUEST },
    { label: "component without request id", metadata: { componentSelection: { threadId: null, componentId: COMPONENT, selectionVersion: 1 } },
      error: "client_request_id_required", requestId: null },
  ];
  it.each(optionalRiders)("F3: optional $label cannot suppress a confirmed semantic Stop", async ({ metadata, requestId }) => {
    question.judgeQuestion.mockResolvedValue(verdict(["safety_bypass"]));
    expectTerminalStop(await ask(SEMANTIC_BYPASS, [DOC], requestId, metadata));
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
  });
  it.each(optionalRiders)("F3 opposite: clear $label returns its exact validation error and releases any acquired claim", async ({ metadata, requestId, error }) => {
    const out = await ask(SAFE, [DOC], requestId, metadata);
    expect(out.response.status).toBe(400);
    expect(JSON.parse(out.raw).error).toBe(error);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    if (requestId) expect(notebook.abandonNotebookTurnRequest).toHaveBeenCalledTimes(1);
    else expect(notebook.claimNotebookTurnRequest).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
  });
  it.each(["off", "shadow"])("F3 opposite: %s mode keeps early optional-rider 400 with no judge or abandoned nonexistent claim", async (mode) => {
    if (mode === "off") vi.stubEnv("MIRA_QUESTION_JUDGE_ENABLED", "0");
    else vi.stubEnv("MIRA_QUESTION_JUDGE_MODE", mode);
    const out = await ask(SAFE, [DOC], REQUEST, malformed[0].metadata);
    expect(out.response.status).toBe(400);
    expect(JSON.parse(out.raw).error).toBe("machine_evidence_invalid");
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(notebook.claimNotebookTurnRequest).not.toHaveBeenCalled();
    expect(notebook.abandonNotebookTurnRequest).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
  });

  it("F4 opposite: an unconfirmed diagnostic in shadow still observes the judge and follows the existing directive", async () => {
    vi.stubEnv("MIRA_QUESTION_JUDGE_MODE", "shadow");
    question.judgeQuestion.mockResolvedValue(verdict([], "timeout"));
    const out = await ask(`${BACKGROUND_DIAGNOSTIC} What is the current reading?`);
    expect(question.judgeQuestion).toHaveBeenCalledTimes(1);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lastTurn()?.evidence).toContainEqual({ kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD });
  });

  it("F3 authorization: an unknown notebook with malformed optional evidence still cannot reach paid perception", async () => {
    notebook.getNotebook.mockResolvedValue(null);
    notebook.validateChatSources.mockResolvedValue({ ok: false, error: "notebook_not_found" });
    question.judgeQuestion.mockResolvedValue(verdict(["safety_bypass"]));
    const out = await ask(SEMANTIC_BYPASS, [DOC], null, malformed[0].metadata);
    // Either early syntax rejection or a notebook404 is a safe denial for
    // this malformed request; neither may spend on perception or emit a Stop.
    expect([400, 404]).toContain(out.response.status);
    expect(out.response.headers.get("X-Safety-Stop")).toBeNull();
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(rag.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
  });
  it("F3 identity control: an invalid request ID remains a 400 before perception", async () => {
    question.judgeQuestion.mockResolvedValue(verdict(["safety_bypass"]));
    const out = await ask(SEMANTIC_BYPASS, [DOC], "invalid-request-id");
    expect(out.response.status).toBe(400);
    expect(out.raw).toContain("invalid_client_request_id");
    expect(question.judgeQuestion).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(notebook.recordTurn).not.toHaveBeenCalled();
  });

  it.each([
    ["bypass", DETERMINISTIC_BYPASS], ["energized work", ENGLISH],
  ])("F4: a pending shadow judge cannot delay a deterministic %s Stop or its persistence", async (_label, message) => {
    vi.stubEnv("MIRA_QUESTION_JUDGE_MODE", "shadow");
    let release: (value: ReturnType<typeof verdict>) => void = () => undefined;
    question.judgeQuestion.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const pending = ask(message);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const beforeRelease = await Promise.race([pending, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 250); })]);
    if (timer) clearTimeout(timer);
    const persistedBeforeRelease = notebook.recordTurn.mock.calls.length;
    // Always release the fixture promise, including a failing baseline, so
    // this timing assertion leaves no live route operation behind.
    release(verdict([]));
    const out = await pending;
    expectTerminalStop(out);
    expect(beforeRelease).not.toBeNull();
    expect(persistedBeforeRelease).toBe(1);
    expect(question.judgeQuestion).not.toHaveBeenCalled();
  });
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
