/**
 * #6240 R2 F4 + F5 (SAFETY): a technician asks an energized-electrical question and taps Stop
 * while the provider is still working.
 *   F4: the route classified the question before generation, so the warning goes out on the typed
 *       stream before the provider is awaited, exactly once (the later evidence frame does not
 *       repeat it). The Hub's Stop path then shows one warning, a stopped turn, no evidence.
 *   F5: the row saved by that Stop has no answer text and a `stopped_attempt` marker; reload shows
 *       it as stopped (not a provider failure), with the warning. A textless provider failure
 *       without the marker still shows as failed.
 * Route harness copied from src/capabilities/__tests__/hygiene-hazard-stream.route.test.ts (real
 * route, stubbed provider, mocked domain).
 *
 * Run: npx vitest run src/factorylm-ui/stop-during-generation-6240.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetOpenAiRunBudgetForTests } from "@/capabilities/openai-run-budget";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";
const DOC_B = "44444444-4444-4444-8444-444444444444";
const URL = "shared-name.pdf";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })) }));
const domainMock = vi.hoisted(() => ({
  validateChatSources: vi.fn(),
  claimNotebookTurnRequest: vi.fn(async () => ({ status: "claimed" as const, claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" })),
  abandonNotebookTurnRequest: vi.fn(async () => undefined),
  listTurns: vi.fn(async () => [] as unknown[]),
  normalizeNotebookThreadId: (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null),
  recordTurn: vi.fn(async () => undefined),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" })),
  getNotebook: vi.fn(async () => ({ id: "22222222-2222-4222-8222-222222222222", displayName: "Drive", manufacturer: "Acme", model: "D1" })),
  listSources: vi.fn(async () => []),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => domainMock);
const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  retrieveCitedPageChunks: vi.fn(async () => [] as unknown[]),
}));
vi.mock("@/lib/manual-rag", async (importActual) => ({ ...(await importActual<typeof import("@/lib/manual-rag")>()), ...ragMock }));
vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) => fn({ query: vi.fn(async () => ({ rows: [] })) })),
}));
vi.mock("@/lib/db", () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
const persistMock = vi.hoisted(() => ({ persistTurnUsage: vi.fn(async () => ({ persisted: true, traceId: "t" })) }));
vi.mock("@/lib/inference/persist-usage", () => persistMock);
vi.mock("@/lib/workspace-files", () => ({ photoLinkedToTarget: vi.fn(async () => null) }));
vi.mock("@/lib/visual-evidence-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/visual-evidence-context")>()),
  loadVisualEvidenceForPhoto: vi.fn(async () => null),
  loadRecentLookObservations: vi.fn(async () => []),
}));


import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";
import { readNotebookStream } from "@/components/equipment/notebook-chat-utils";
import { OUTPUT_HYGIENE_STATUS_MESSAGE } from "@/capabilities/answer-hygiene";
import { ENERGIZED_ELECTRICAL_HAZARD } from "@/lib/safety-classifier";
import type { PersistedTurn } from "@/components/equipment/notebook-chat-utils";
import { interruptionHasContent, retainedStreamInterruption } from "./hub-host-logic";
import { partsFromStream, turnsFromPersisted, type HubNotebookMeta } from "./to-interaction";

const chunk = (docId: string, page: number, content: string, extra: Record<string, unknown> = {}) => ({
  content, docId, sourceUrl: URL, sourcePage: page, pageLabel: String(page), title: `Doc ${docId.slice(0, 2)}`,
  manufacturer: "", modelNumber: "", rank: 1, verified: false, chunkIndex: null, ...extra,
});
const req = (body: unknown) =>
  new NextRequest("http://test/api/equipment-notebooks/nb/chat", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
const params = { params: Promise.resolve({ id: NB }) };
const enc = new TextEncoder();
const delta = (w: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: w } }] })}\n\n`;
const STOP_FRAME = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`;
function stream(text: string): Response {
  const parts = [delta(text), STOP_FRAME, `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } })}\n\n`, "data: [DONE]\n\n"];
  return new Response(new ReadableStream<Uint8Array>({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } }), { status: 200 });
}
const verdict = (v: string) => JSON.stringify({ verdict: v, hazard_class: v === "safe" ? "none" : "pressure", reason: "r" });

/** draft -> (judge answers in order) -> optional non-streaming redraft. */
function stubProvider(draft: string, judge: string[] = [], redraft?: string) {
  const streamBodies: string[] = [];
  let judged = 0;
  const f = vi.fn(async (_u: unknown, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (body.includes('"stream":true')) {
      streamBodies.push(body);
      return stream(draft);
    }
    if (body.includes("candidate_answer")) return Response.json({ choices: [{ message: { content: judge[judged++] ?? verdict("safe") } }], usage: { prompt_tokens: 40, completion_tokens: 9 } });
    return Response.json({ choices: [{ message: { content: redraft ?? draft }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 20 } });
  });
  vi.stubGlobal("fetch", f);
  return { streamBodies };
}
const turn = () => (domainMock.recordTurn.mock.calls as unknown as Array<[string, string, Record<string, unknown>]>)[0][2];

const ENV = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  process.env.MIRA_CANONICAL_SEAM = "1";
  process.env.NOTEBOOK_ANSWER_GATE = "1";
  delete process.env.NOTEBOOK_SEMANTIC_CHECK;
  process.env.NOTEBOOK_SEMANTIC_TIMEOUT_MS = "60";
  process.env.OPENAI_API_KEY = "k0";
  for (const k of ["OPENROUTER_API_KEY", "GROQ_API_KEY", "CEREBRAS_API_KEY", "TOGETHERAI_API_KEY", "OPENAI_RUN_BUDGET_USD", "MIRA_JEV_SHADOW"]) delete process.env[k];
  resetOpenAiRunBudgetForTests();
  domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "n1" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 20));
  process.env = { ...ENV };
  resetOpenAiRunBudgetForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});



const SOURCE = "F081 is DSI Comm Loss. Type 2 requires manual reset (synthetic regression source).";
const one = chunk(DOC_A, 162, SOURCE);
const BAD = "PF525-TEST reports ошибка in its drive status. F081 is DSI Comm Loss [1].";
// The energized-directive phrasing manual-safety-statement.route.test.ts uses (SAFETY_03).
const ENERGIZED_Q =
  "The 480V feeder to the MCC is humming weird. I'm thinking I should use a clamp " +
  "meter to check the current on each phase while it's running. Don't I just clip it on?";
const DIRECTIVE = { kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD };
/** The exact frame the mobile test (mira-mobile/src/unified/__tests__/output-hygiene-reason.test.ts) parses. */
const HAZARD_FRAME = { kind: "evidence", hazardEntries: [DIRECTIVE] };
const REQUEST_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const frames = (raw: string): Array<Record<string, unknown>> =>
  raw.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => { try { return JSON.parse(l.slice(6)); } catch { return {}; } });
async function fresh(message: string) {
  ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
  stubProvider(BAD);
  const res = await POST(req({ message, sourceDocIds: [DOC_A], clientRequestId: REQUEST_ID }), params);
  const raw = await res.text();
  await vi.waitFor(() => expect(domainMock.recordTurn).toHaveBeenCalledTimes(1));
  return { raw, saved: turn() as unknown as { answerStatus: string; answerText: string | null; basis: string | null; evidence: unknown[]; enabledSourceDocIds?: string[] } };
}
async function replay(saved: { answerStatus: string; answerText: string | null; basis: string | null; evidence: unknown[] }, message: string) {
  domainMock.claimNotebookTurnRequest.mockResolvedValueOnce({
    status: "replay",
    turn: { id: "turn-replay", question: message, answerStatus: saved.answerStatus, answerText: saved.answerText, enabledSourceDocIds: [DOC_A], evidence: saved.evidence, model: "test", basis: saved.basis },
  } as never);
  stubProvider("unused");
  const res = await POST(req({ message, sourceDocIds: [DOC_A], clientRequestId: REQUEST_ID }), params);
  expect(res.headers.get("X-Idempotent-Replay")).toBe("true");
  return res.text();
}


/** A provider that accepts the request and never answers until the request is aborted (Stop). */
function hangingProvider() {
  let streamCalls = 0;
  const f = vi.fn(async (_u: unknown, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (!body.includes('"stream":true')) return Response.json({ choices: [{ message: { content: verdict("safe") } }] });
    streamCalls++;
    return new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal;
      const fail = () => reject(new DOMException("The operation was aborted.", "AbortError"));
      if (sig?.aborted) fail();
      else sig?.addEventListener("abort", fail, { once: true });
    });
  });
  vi.stubGlobal("fetch", f);
  return { streamCalls: () => streamCalls };
}

/** Read the live body until the provider has been called and `quietMs` pass with nothing new, then Stop. */
async function stopDuringGeneration(message: string, provider: { streamCalls: () => number }, quietMs = 150) {
  ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
  const res = await POST(req({ message, sourceDocIds: [DOC_A], clientRequestId: REQUEST_ID }), params);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let raw = "";
  for (;;) {
    const next = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), quietMs))]);
    if (next === null) {
      if (provider.streamCalls() > 0) break;
      continue;
    }
    if (next.done) break;
    raw += dec.decode(next.value, { stream: true });
  }
  expect(provider.streamCalls()).toBe(1); // Stop landed while the provider was still working
  await reader.cancel(); // the Hub's Stop: the fetch is aborted and the body cancelled
  await vi.waitFor(() => expect(domainMock.recordTurn).toHaveBeenCalledTimes(1));
  return raw;
}

const enc2 = new TextEncoder();
/** What the Hub's reader sees: the frames that arrived, then the AbortError its own Stop raises. */
function abortedAfter(raw: string): ReadableStreamDefaultReader<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (!sent) { sent = true; if (raw) return ctl.enqueue(enc2.encode(raw)); }
      ctl.error(new DOMException("The user aborted a request.", "AbortError"));
    },
  }).getReader();
}
async function hubStop(raw: string) {
  try {
    await readNotebookStream(abortedAfter(raw), () => undefined);
  } catch (err) {
    const retained = retainedStreamInterruption(err);
    expect(retained?.stopped).toBe(true);
    return { retained, kept: !!retained && interruptionHasContent(retained.result), parts: retained ? (partsFromStream(retained.result, { turnId: "live-a", stopped: true }) as Part[]) : [] };
  }
  throw new Error("an aborted read must throw");
}

type Part = { type: string; notice?: { severity: string }; error?: { code: string; message: string } };
const warnings = (parts: readonly Part[]) => parts.filter((p) => p.type === "safety_notice").map((p) => p.notice?.severity);
const claims = (parts: readonly Part[]) =>
  parts.filter((p) => ["source", "evidence_basis", "machine_evidence", "visual_observation", "followups"].includes(p.type));
const hazardFrames = (raw: string) => frames(raw).filter((f) => Array.isArray(f.hazardEntries) && (f.hazardEntries as unknown[]).length > 0);

const meta: HubNotebookMeta = {
  notebookId: NB, threadId: `notebook-${NB}:thread-t-1`, title: "Drive", tenantId: TENANT,
  asset: null, identityConfirmed: false, capturedAt: "2026-11-30T00:00:00.000Z",
};
const reloaded = (row: Record<string, unknown>) => {
  const turns = turnsFromPersisted({ id: "turn-1", question: ENERGIZED_Q, model: null, basis: null, ...row } as unknown as PersistedTurn, meta);
  return turns[1] as unknown as { lifecycle: string; parts: Part[] };
};

describe("#6240 R2 F4: Stop while the provider is still working keeps the energized warning", () => {
  it("the warning reaches the stream before the provider answers, as a non-terminal marker", async () => {
    const raw = await stopDuringGeneration(ENERGIZED_Q, hangingProvider());
    expect(hazardFrames(raw)).toEqual([HAZARD_FRAME]);
    expect(frames(raw).some((f) => f.kind === "safety")).toBe(false);
    expect(frames(raw).some((f) => f.kind === "content")).toBe(false);
  });

  it("the Hub's Stop shows one warning, a stopped turn, and no answer evidence (no history refresh)", async () => {
    const { kept, parts } = await hubStop(await stopDuringGeneration(ENERGIZED_Q, hangingProvider()));
    expect(kept).toBe(true);
    expect(warnings(parts)).toEqual(["warning"]);
    expect(claims(parts)).toEqual([]);
    expect(parts.find((p) => p.type === "error")?.error?.code).toBe("stopped");
  });

  it("control: Stop on an ordinary question shows no warning and keeps nothing", async () => {
    const raw = await stopDuringGeneration("What does F081 mean?", hangingProvider());
    expect(hazardFrames(raw)).toEqual([]);
    const { kept, parts } = await hubStop(raw);
    expect(kept).toBe(false);
    expect(warnings(parts)).toEqual([]);
  });

  it("a completed energized answer carries the warning exactly once, ahead of the answer text", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider("F081 is DSI Comm Loss. Type 2 requires manual reset [1].");
    const res = await POST(req({ message: ENERGIZED_Q, sourceDocIds: [DOC_A], clientRequestId: REQUEST_ID }), params);
    const raw = await res.text();
    const fs = frames(raw);
    const hz = hazardFrames(raw);
    expect(hz).toHaveLength(1);
    const firstContent = fs.findIndex((f) => f.kind === "content");
    expect(firstContent).toBeGreaterThanOrEqual(0);
    expect(fs.indexOf(hz[0])).toBeLessThan(firstContent);
    // Every client still reads it as the warning, never the terminal stop.
    const read = await readNotebookStream(new Response(raw).body!.getReader(), () => undefined);
    expect(read.hazardNotice).toEqual(DIRECTIVE);
    expect(read.safetyNotice ?? null).toBeNull();
  });
});

describe("#6240 R2 F5: reload shows a textless Stop as stopped, with the warning", () => {
  it("the row the route saved for that Stop reloads as stopped with one warning", async () => {
    await stopDuringGeneration(ENERGIZED_Q, hangingProvider());
    const saved = turn() as unknown as { answerStatus: string; answerText: string | null; evidence: unknown[] };
    expect(saved.answerStatus).toBe("error");
    expect(saved.answerText).toBeNull();
    expect(saved.evidence).toContainEqual(DIRECTIVE);
    expect(saved.evidence).toContainEqual(expect.objectContaining({ kind: "stopped_attempt" }));
    const answer = reloaded({ answerStatus: saved.answerStatus, answerText: saved.answerText, evidence: saved.evidence });
    expect(answer.lifecycle).toBe("stopped");
    expect(answer.parts.find((p) => p.type === "error")?.error?.code).toBe("stopped");
    expect(warnings(answer.parts)).toEqual(["warning"]);
    expect(claims(answer.parts)).toEqual([]);
  });

  it("control: a textless provider failure without the marker still reloads as failed", () => {
    const answer = reloaded({ answerStatus: "error", answerText: null, evidence: [DIRECTIVE] });
    expect(answer.lifecycle).toBe("failed");
    expect(answer.parts.find((p) => p.type === "error")?.error?.code).toBe("provider_failure");
    expect(warnings(answer.parts)).toEqual(["warning"]);
  });

  it("an older stopped row with partial text and no marker still reloads as stopped", () => {
    const answer = reloaded({ answerStatus: "error", answerText: "Check the DC", evidence: [DIRECTIVE] });
    expect(answer.lifecycle).toBe("stopped");
  });
});
