/**
 * #6169 R1 F1 (SAFETY): a reply rejected for output hygiene on an energized-electrical question
 * keeps the 70E de-energize/lockout warning on the FRESH stream, on an idempotent REPLAY, and on
 * reload. The warning rides a basis-less evidence frame (`hazardEntries` only): it claims no
 * grounding and is never a terminal `safety` frame. Harness copied from
 * output-hygiene-release.route.test.ts (real route, stubbed provider, mocked domain).
 *
 * Run: npx vitest run src/capabilities/__tests__/hygiene-hazard-stream.route.test.ts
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
  // The recovery capability stores what a turn was accepted with; an ordinary turn reaches it (#5669).
  acceptNotebookTurnContext: vi.fn(async () => true),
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

describe("#6169 R1 F1: a hygiene failure keeps the energized-electrical warning on every path", () => {
  it("precondition: the saved row is a failed hygiene turn carrying the directive", async () => {
    const { saved } = await fresh(ENERGIZED_Q);
    expect(saved.answerStatus).toBe("error");
    expect(saved.answerText).toBeNull();
    expect(saved.basis).toBeNull();
    expect(saved.evidence).toContainEqual(DIRECTIVE);
    expect(saved.evidence).toContainEqual(expect.objectContaining({ kind: "output_hygiene_failure" }));
  });

  it("fresh stream: one basis-less hazard frame, never a terminal safety frame, and the hygiene status", async () => {
    const { raw } = await fresh(ENERGIZED_Q);
    const fs = frames(raw);
    expect(fs.filter((f) => f.kind === "evidence")).toEqual([HAZARD_FRAME]);
    expect(fs.some((f) => f.kind === "safety")).toBe(false);
    expect(fs.find((f) => f.kind === "status")).toEqual({ kind: "status", status: "error", message: OUTPUT_HYGIENE_STATUS_MESSAGE });
  });

  it("replayed stream: the same hazard frame and the same status", async () => {
    const { saved } = await fresh(ENERGIZED_Q);
    const raw = await replay(saved, ENERGIZED_Q);
    const fs = frames(raw);
    expect(fs.filter((f) => f.kind === "evidence")).toEqual([HAZARD_FRAME]);
    expect(fs.some((f) => f.kind === "safety")).toBe(false);
    expect(fs.find((f) => f.kind === "status")).toEqual({ kind: "status", status: "error", message: OUTPUT_HYGIENE_STATUS_MESSAGE });
  });

  it("every client's stream reader receives the directive as a warning, fresh and replayed; the saved row keeps it", async () => {
    const { raw, saved } = await fresh(ENERGIZED_Q);
    const replayed = await replay(saved, ENERGIZED_Q);
    for (const body of [raw, replayed]) {
      const read = await readNotebookStream(new Response(body).body!.getReader(), () => undefined);
      expect(read.hazardNotice).toEqual(DIRECTIVE); // the non-terminal slot
      expect(read.safetyNotice ?? null).toBeNull(); // never the terminal stop
      expect(read.basis ?? null).toBeNull(); // no grounding claim
      expect(read.status).toBe("error");
    }
    expect(saved.evidence).toContainEqual(DIRECTIVE);
  });

  it("control: a hygiene failure on an ordinary question emits no evidence frame, fresh or replayed", async () => {
    const { raw, saved } = await fresh("What does F081 mean?");
    expect(frames(raw).some((f) => f.kind === "evidence")).toBe(false);
    expect(frames(await replay(saved, "What does F081 mean?")).some((f) => f.kind === "evidence")).toBe(false);
  });
});
