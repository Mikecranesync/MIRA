/**
 * Route-level continuity test for bare referential Turn-2 follow-ups when a
 * client sends `threadId` with empty/omitted `body.history`
 * (Dec 6 staging walk: "pf525 throwing f004" -> "ok so what do i do first";
 * #6106: non-ID technical turn -> "huh so wat do i do then").
 *
 * Run: npx vitest run src/capabilities/__tests__/vague-followup-chat-route.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";
const THREAD_ID = "thrd_" + "a".repeat(32);

const sessionMock = vi.hoisted(() => ({
  sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })),
}));
vi.mock("@/lib/session", () => sessionMock);

const domainMock = vi.hoisted(() => ({
  validateChatSources: vi.fn(async () => ({
    ok: true as const,
    nodeId: "node-1",
    docIds: [DOC_A],
    approvedDocIds: [DOC_A],
    sources: [{ docId: DOC_A, filename: "PF525.pdf" }],
  })),
  recordTurn: vi.fn(async () => "turn-row-2"),
  listTurns: vi.fn(async () => [] as unknown[]),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" })),
  getNotebook: vi.fn(async () => ({
    id: NB,
    displayName: "PF525 — Line 1",
    manufacturer: "Allen-Bradley",
    model: "PowerFlex 525",
    identityStatus: "user_confirmed",
  })),
  listSources: vi.fn(async () => [{ filename: "PF525.pdf", docId: DOC_A }]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/equipment-notebooks")>();
  return { ...actual, ...domainMock };
});

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [
    {
      content: "F004 UnderVoltage: DC bus voltage fell below the minimum value. Monitor the incoming AC line for low voltage.",
      docId: DOC_A,
      sourceUrl: null,
      sourcePage: 160,
      pageLabel: "160",
      sectionPath: null,
      filename: "PF525.pdf",
      title: "PowerFlex 525 User Manual",
      rank: 1.0,
      verified: true,
    },
  ]),
  retrieveManualChunks: vi.fn(async () => [] as unknown[]),
  retrieveSafetyChapterChunks: vi.fn(async () => [] as unknown[]),
  retrieveCitedPageChunks: vi.fn(async () => [] as unknown[]),
  appendManualContext: vi.fn((base: string) => base),
  buildManualUserContent: vi.fn((q: string) => q),
  extractCitedOperatingCaution: vi.fn(() => null),
  extractManualSafetyStatement: vi.fn(() => null),
  formatManualSafetyStatement: vi.fn(() => null),
}));
vi.mock("@/lib/manual-rag", () => ragMock);

vi.mock("@/capabilities/referenced-pages", () => ({
  retrieveReferencedPageChunks: vi.fn(async () => []),
  retrieveSamePageSiblingChunks: vi.fn(async () => []),
}));

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) => fn({ query: vi.fn() })),
}));
const poolMock = vi.hoisted(() => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock("@/lib/db", () => ({ default: poolMock }));

const persistMock = vi.hoisted(() => ({
  persistTurnUsage: vi.fn(async () => ({ persisted: true, traceId: "trace-1" })),
}));
vi.mock("@/lib/inference/persist-usage", () => persistMock);

import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";

const chatReq = (body: unknown) =>
  new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
const params = { params: Promise.resolve({ id: NB }) };

function providerStream(content: string): Response {
  const body =
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("notebook chat — vague Turn-2 follow-up thread history recovery", () => {
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    prevEnv.GROQ_API_KEY = process.env.GROQ_API_KEY;
    prevEnv.NOTEBOOK_ANSWER_GATE = process.env.NOTEBOOK_ANSWER_GATE;
    prevEnv.NOTEBOOK_SEMANTIC_SAFETY = process.env.NOTEBOOK_SEMANTIC_SAFETY;
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.NOTEBOOK_ANSWER_GATE = "0";
    process.env.NOTEBOOK_SEMANTIC_SAFETY = "0";
    domainMock.listTurns.mockResolvedValue([]);
    vi.stubGlobal("fetch", vi.fn(async () => providerStream("Monitor the incoming AC line voltage for F004. [1]")));
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vi.unstubAllGlobals();
  });

  it("recovers Turn-1 F004 context from persisted thread turns (reusing the single limit-6 read) when body.history is omitted", async () => {
    domainMock.listTurns.mockResolvedValue([
      {
        id: "t1",
        threadId: THREAD_ID,
        question: "pf525 throwing f004",
        answerStatus: "answered",
        answerText: "F004 UnderVoltage — DC bus voltage fell below the minimum value. [1]",
        evidence: [],
        basis: "oem_documentation",
        createdAt: "2026-12-06T05:19:00Z",
        ownerUserId: "u1",
        sharedLegacy: false,
        clientRequestId: "req-1",
      },
      {
        id: "t-err",
        threadId: THREAD_ID,
        question: "unrelated stopped turn about F099",
        answerStatus: "error",
        answerText: "partial F099",
        evidence: [],
        basis: null,
        createdAt: "2026-12-06T05:19:30Z",
        ownerUserId: "u1",
        sharedLegacy: false,
        clientRequestId: "req-err",
      },
    ]);

    const res = await POST(
      chatReq({
        message: "ok so what do i do first",
        sourceDocIds: [DOC_A],
        threadId: THREAD_ID,
      }),
      params,
    );
    await res.text();

    expect(ragMock.retrieveNodeChunks).toHaveBeenCalledTimes(1);
    const retrievalQuery = String((ragMock.retrieveNodeChunks.mock.calls[0] as unknown[])[2]);
    expect(retrievalQuery.toLowerCase()).toContain("f004");
    expect(retrievalQuery.toLowerCase()).not.toContain("f099");

    // Reuses the existing viewer+thread-scoped limit-6 read (the second limit-6
    // call is the pre-existing `readSubject` first step; zero extra DB reads added).
    const limit6Calls = domainMock.listTurns.mock.calls.filter((c) => (c as unknown[])[2] === 6);
    expect(limit6Calls.length).toBeGreaterThanOrEqual(1);
    expect(limit6Calls[0]).toEqual([
      TENANT,
      NB,
      6,
      expect.objectContaining({ viewerUserId: "u1", threadId: THREAD_ID }),
    ]);
  });

  it("keeps client-supplied body.history when already provided", async () => {
    domainMock.listTurns.mockResolvedValue([
      {
        id: "t-old",
        threadId: THREAD_ID,
        question: "older fault F081",
        answerStatus: "answered",
        answerText: "F081 Comm Loss. [1]",
        evidence: [],
        basis: "oem_documentation",
        createdAt: "2026-12-06T05:10:00Z",
        ownerUserId: "u1",
        sharedLegacy: false,
        clientRequestId: "req-old",
      },
    ]);

    const res = await POST(
      chatReq({
        message: "ok so what do i do first",
        sourceDocIds: [DOC_A],
        threadId: THREAD_ID,
        history: [
          { role: "user", content: "pf525 throwing f004" },
          { role: "assistant", content: "F004 UnderVoltage — DC bus voltage fell below minimum. [1]" },
        ],
      }),
      params,
    );
    await res.text();

    expect(ragMock.retrieveNodeChunks).toHaveBeenCalledTimes(1);
    const retrievalQuery = String((ragMock.retrieveNodeChunks.mock.calls[0] as unknown[])[2]);
    expect(retrievalQuery.toLowerCase()).toContain("f004");
    expect(retrievalQuery.toLowerCase()).not.toContain("f081");
  });

  it("does not inject thread history into a self-contained question", async () => {
    domainMock.listTurns.mockResolvedValue([
      {
        id: "t1",
        threadId: THREAD_ID,
        question: "pf525 throwing f004",
        answerStatus: "answered",
        answerText: "F004 UnderVoltage. [1]",
        evidence: [],
        basis: "oem_documentation",
        createdAt: "2026-12-06T05:19:00Z",
        ownerUserId: "u1",
        sharedLegacy: false,
        clientRequestId: "req-1",
      },
    ]);

    const res = await POST(
      chatReq({
        message: "What does fault F005 mean on PowerFlex 525?",
        sourceDocIds: [DOC_A],
        threadId: THREAD_ID,
      }),
      params,
    );
    await res.text();

    expect(ragMock.retrieveNodeChunks).toHaveBeenCalledTimes(1);
    const retrievalQuery = String((ragMock.retrieveNodeChunks.mock.calls[0] as unknown[])[2]);
    expect(retrievalQuery).toBe("What does fault F005 mean on PowerFlex 525?");
  });
});
