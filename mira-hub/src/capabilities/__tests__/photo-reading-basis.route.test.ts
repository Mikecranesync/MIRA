/**
 * A turn that rests only on a kept photo reading is labelled as an unconfirmed
 * reading, not as documentation — through the REAL notebook-chat handler.
 *
 * Found on a branch build against staging data (2026-10-23): a fresh
 * conversation cited a kept print reading that carried a vision misread, and
 * the turn was labelled "Grounded in this notebook's sources" with no caveat,
 * because the document's own "not technician-verified" header had landed in a
 * different chunk from the one cited.
 *
 * Harness copied from chat-answer-gate.test.ts (that file lives in the guarded
 * app tree).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_PHOTO = "33333333-3333-4333-8333-333333333333";
const PHOTO = "44444444-4444-4444-8444-444444444444";

const sessionMock = vi.hoisted(() => ({
  sessionOr401: vi.fn(async () => ({ tenantId: "11111111-1111-4111-8111-111111111111", userId: "u1" })),
}));
vi.mock("@/lib/session", () => sessionMock);

const domainMock = vi.hoisted(() => ({
  claimNotebookTurnRequest: vi.fn(),
  validateChatSources: vi.fn(),
  recordTurn: vi.fn(async () => undefined),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" })),
  getNotebook: vi.fn(async () => ({ id: "22222222-2222-4222-8222-222222222222", displayName: "Ride A", manufacturer: null, model: null })),
  listTurns: vi.fn(async () => []),
  listSources: vi.fn(async () => [{ filename: "Unconfirmed photo reading 2026-10-23.txt", docId: "33333333-3333-4333-8333-333333333333" }]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => domainMock);

const filesMock = vi.hoisted(() => ({
  photoLinkedToTarget: vi.fn(async (): Promise<{ fileId: string; capturedAt: string } | null> => null),
}));
vi.mock("@/lib/workspace-files", () => filesMock);

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  appendManualContext: vi.fn((base: string) => base),
  buildManualUserContent: vi.fn((q: string) => q),
}));
vi.mock("@/lib/manual-rag", () => ragMock);

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) => fn({ query: vi.fn(async () => ({ rows: [] })) })),
}));
const poolMock = vi.hoisted(() => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock("@/lib/db", () => ({ default: poolMock }));
vi.mock("@/lib/inference/persist-usage", () => ({
  persistTurnUsage: vi.fn(async () => ({ persisted: true, traceId: "trace-1" })),
}));

import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";
import type { StoredNotebookTurn } from "@/lib/equipment-notebooks";

const chatReq = (body: unknown) =>
  new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
const params = { params: Promise.resolve({ id: NB }) };

function parseFrames(text: string): Record<string, unknown>[] {
  return text
    .split("\n\n")
    .map((l) => l.replace(/^data: /, "").trim())
    .filter((l) => l && l !== "[DONE]")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const enc = new TextEncoder();
const delta = (w: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: w } }] })}\n\n`;
function completingProvider(text: string): Response {
  const chunks = [
    ...text.split(" ").map((w) => delta(w + " ")),
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(
    new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); } }),
    { status: 200 },
  );
}

const photoChunk = (verified: boolean) => ({
  docId: DOC_PHOTO,
  filename: "Unconfirmed photo reading 2026-10-23.txt",
  title: "Unconfirmed photo reading 2026-10-23.txt",
  page: 1,
  content: 'Coach 3 is labeled "-F55.3". The arrows on the right include "-L24-3-Aux / 15.0".',
  verified,
});

function lastTurn() {
  const calls = domainMock.recordTurn.mock.calls as unknown as unknown[][];
  return calls[calls.length - 1]?.[2] as Omit<StoredNotebookTurn, "id">;
}

const ENV = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  process.env.GROQ_API_KEY = "k1";
  process.env.TOGETHERAI_API_KEY = "k3";
  delete process.env.MIRA_CANONICAL_SEAM;
  delete process.env.NOTEBOOK_ANSWER_GATE;
  sessionMock.sessionOr401.mockResolvedValue({ tenantId: TENANT_A, userId: "u1" } as never);
  domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_PHOTO], nodeId: "n1" } as never);
  domainMock.originFileIdsByDoc.mockResolvedValue(new Map([[DOC_PHOTO, PHOTO]]));
  vi.stubGlobal("fetch", vi.fn(async () => completingProvider("Coach 3 is protected by -F55.3 [1].")));
});
afterEach(() => {
  process.env = { ...ENV };
  vi.unstubAllGlobals();
});

async function ask() {
  const res = await POST(chatReq({ message: "Which breaker protects coach 3?", sourceDocIds: [DOC_PHOTO] }), params);
  return parseFrames(await res.text());
}

async function replayBasisFrame(turn: Omit<StoredNotebookTurn, "id">) {
  domainMock.claimNotebookTurnRequest.mockResolvedValueOnce({
    status: "replay",
    turn: { id: "saved-turn", ...turn },
  });
  const replay = await POST(chatReq({
    message: turn.question, sourceDocIds: turn.enabledSourceDocIds, clientRequestId: PHOTO,
  }), params);
  return parseFrames(await replay.text()).find((f) => f.kind === "evidence" && "basis" in f);
}

describe("an answer resting only on a kept photo reading", () => {
  it("keeps the same unconfirmed reading caption on the saved row and replay", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([photoChunk(false)] as never);
    const frames = await ask();
    expect(frames.find((f) => f.kind === "sources")).toMatchObject({
      citations: [expect.objectContaining({ docId: DOC_PHOTO, originFileId: PHOTO })],
    });
    const label = "Grounded in a photo kept on this machine — an unconfirmed reading.";
    expect(frames.find((f) => f.kind === "evidence" && "basis" in f)).toMatchObject({
      basis: "workspace_evidence",
      label,
    });
    await vi.waitFor(() => expect(domainMock.recordTurn).toHaveBeenCalled());
    expect(lastTurn().basis).toBe("workspace_evidence");
    expect(lastTurn().evidence).toContainEqual({ kind: "photo_reading_basis", label });

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await replayBasisFrame(lastTurn()))
      .toMatchObject({ basis: "workspace_evidence", label });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("control: a confirmed (verified) photo-derived source keeps the documentation label", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([photoChunk(true)] as never);
    const frames = await ask();
    expect(frames.find((f) => f.kind === "evidence" && "basis" in f)).toMatchObject({ basis: "oem_documentation" });
    expect(lastTurn().evidence).not.toContainEqual(expect.objectContaining({ kind: "photo_reading_basis" }));
  });
});

describe("legacy evidence replay", () => {
  const visual = { kind: "visual_observation", fileId: PHOTO, capturedAt: "2026-10-23T00:00:00.000Z", provenance: "phone_photo" };
  const citedPhoto = {
    citationId: "1",
    docId: DOC_PHOTO,
    sourceTitle: "Unconfirmed photo reading 2026-10-23.txt",
    page: 1,
    originFileId: PHOTO,
  };

  it.each([
    { labelName: "legacy current photo", basis: "workspace_evidence", evidence: [visual], label: "Grounded in a photo — an unconfirmed reading." },
    { labelName: "F5 legacy cited kept photo", basis: "workspace_evidence", evidence: [citedPhoto], label: "Grounded in a photo — an unconfirmed reading." },
    { labelName: "F5 legacy earlier-photo follow-up (no current visual entry)", basis: "workspace_evidence", evidence: [], label: "Grounded in a photo — an unconfirmed reading." },
    { labelName: "documentation control", basis: "oem_documentation", evidence: [visual], label: "Grounded in this notebook's sources." },
  ])("restores $labelName -> $label from the saved basis and evidence", async ({ basis, evidence, label }) => {
    expect(await replayBasisFrame({
      question: "What is this?",
      answerStatus: "answered",
      answerText: "A contactor.",
      enabledSourceDocIds: [],
      evidence,
      model: null,
      basis,
    })).toMatchObject({ basis, label });
  });
});

describe("B13 F4: isolated Studio artifact generation mode", () => {
  it("enforces selected sources, ignores earlier LOOK/thread history, and never persists a chat turn", async () => {
    const manualDocId = "55555555-5555-4555-8555-555555555555";
    domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [manualDocId], nodeId: "n1" } as never);
    domainMock.listSources.mockResolvedValue([{ filename: "GS10 Manual.pdf", docId: manualDocId }] as never);
    domainMock.originFileIdsByDoc.mockResolvedValue(new Map());
    domainMock.listTurns.mockResolvedValue([
      {
        id: "prior-turn-1",
        question: "What fault is on the display?",
        answerStatus: "answered",
        answerText: "The photo shows PRIOR_LOOK_SENTINEL_7741.",
        enabledSourceDocIds: [manualDocId],
        evidence: [{ kind: "visual_observation", fileId: PHOTO, capturedAt: "2026-10-23T00:00:00.000Z", provenance: "phone_photo" }],
        model: "groq",
        basis: "workspace_evidence",
      },
    ] as never);
    ragMock.retrieveNodeChunks.mockResolvedValue([
      {
        docId: manualDocId,
        filename: "GS10 Manual.pdf",
        title: "GS10 Manual.pdf",
        page: 12,
        content: "Input voltage: 230 V AC, rated current: 1.6 A.",
        verified: true,
      },
    ] as never);
    const fetchMock = vi.fn(async () => completingProvider("| Spec | Value |\n| --- | --- |\n| Input | 230 V AC [1] |"));
    vi.stubGlobal("fetch", fetchMock);

    const res = await POST(
      chatReq({
        message: "Build a Spec & parts table from the selected manuals.",
        sourceDocIds: [manualDocId],
        mode: "studio",
        threadId: "thread-with-look",
        history: [{ role: "user", content: "Prior LOOK question" }],
        visualEvidence: { fileId: PHOTO },
      }),
      params,
    );
    expect(res.status).toBe(200);
    const frames = parseFrames(await res.text());
    expect(frames.find((f) => f.kind === "sources")).toMatchObject({
      citations: [expect.objectContaining({ docId: manualDocId })],
    });
    expect(domainMock.listTurns).not.toHaveBeenCalled();
    expect(domainMock.recordTurn).not.toHaveBeenCalled();
    expect(filesMock.photoLinkedToTarget).not.toHaveBeenCalled();
    const firstCall = fetchMock.mock.calls[0] as unknown[] | undefined;
    const sentBody = JSON.parse(String((firstCall?.[1] as { body?: string } | undefined)?.body ?? "{}"));
    const serializedMessages = JSON.stringify(sentBody.messages ?? []);
    expect(serializedMessages).not.toContain("Prior LOOK question");
    expect(serializedMessages).not.toContain("PRIOR_LOOK_SENTINEL_7741");
  });
});

describe("#6405 — never emit raw [1][3] without page chips on follow-ups or refusals", () => {
  const manualDocId = "55555555-5555-4555-8555-555555555555";
  const rs485Chunks = [
    {
      docId: manualDocId,
      filename: "PowerFlex 4M 22F-UM001E.pdf",
      title: "PowerFlex 4M 22F-UM001E.pdf",
      sourcePage: 100,
      content: "RS-485 network supports up to 32 nodes. No fixed maximum cable length is specified; repeaters may be required.",
      verified: true,
    },
    {
      docId: manualDocId,
      filename: "PowerFlex 4M 22F-UM001E.pdf",
      title: "PowerFlex 4M 22F-UM001E.pdf",
      sourcePage: 99,
      content: "Use shielded 2-conductor RS-485 cable and ground shield at one end to PE.",
      verified: true,
    },
  ];

  it("keeps citations and grounded basis on a semicolon-qualified RS-485 follow-up", async () => {
    domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [manualDocId], nodeId: "n1" } as never);
    domainMock.originFileIdsByDoc.mockResolvedValue(new Map());
    ragMock.retrieveNodeChunks.mockResolvedValue(rs485Chunks as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        completingProvider(
          "The manual does not specify a fixed maximum RS-485 cable length; use repeaters for longer runs [1][2].",
        ),
      ),
    );

    const res = await POST(chatReq({ message: "and max length", sourceDocIds: [manualDocId] }), params);
    expect(res.status).toBe(200);
    const frames = parseFrames(await res.text());
    const sources = frames.find((f) => f.kind === "sources") as { citations?: unknown[] } | undefined;
    expect(sources?.citations).toHaveLength(2);
    expect(frames.find((f) => f.kind === "evidence" && "basis" in f)).toMatchObject({ basis: "oem_documentation" });
  });

  it("strips raw [1][2] from both live stream and saved turn when a refusal ships zero citations", async () => {
    domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [manualDocId], nodeId: "n1" } as never);
    domainMock.originFileIdsByDoc.mockResolvedValue(new Map());
    ragMock.retrieveNodeChunks.mockResolvedValue(rs485Chunks as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        completingProvider("The supplied manual excerpts do not specify a 5 V current draw [1][2]."),
      ),
    );

    const res = await POST(chatReq({ message: "5v draw", sourceDocIds: [manualDocId] }), params);
    expect(res.status).toBe(200);
    const frames = parseFrames(await res.text());
    const streamedText = frames
      .filter((f) => f.kind === "content")
      .map((f) => String(f.content ?? ""))
      .join("");
    const sources = frames.find((f) => f.kind === "sources") as { citations?: unknown[] } | undefined;
    expect(sources?.citations).toEqual([]);
    expect(streamedText).not.toMatch(/\[\d+\]/);
    await vi.waitFor(() => expect(domainMock.recordTurn).toHaveBeenCalled());
    expect(lastTurn().answerText).not.toMatch(/\[\d+\]/);
    expect(lastTurn().answerStatus).toBe("insufficient_evidence");
  });

  it("keeps a semicolon pronoun-led refusal as insufficient_evidence with zero citations (#6422 F1)", async () => {
    domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [manualDocId], nodeId: "n1" } as never);
    domainMock.originFileIdsByDoc.mockResolvedValue(new Map());
    ragMock.retrieveNodeChunks.mockResolvedValue(rs485Chunks as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        completingProvider(
          "The supplied manual is the only reference available; it does not specify the requested current draw [1].",
        ),
      ),
    );

    const res = await POST(chatReq({ message: "5v draw", sourceDocIds: [manualDocId] }), params);
    expect(res.status).toBe(200);
    const frames = parseFrames(await res.text());
    const streamedText = frames
      .filter((f) => f.kind === "content")
      .map((f) => String(f.content ?? ""))
      .join("");
    const sources = frames.find((f) => f.kind === "sources") as { citations?: unknown[] } | undefined;
    expect(sources?.citations).toEqual([]);
    expect(streamedText).not.toMatch(/\[\d+\]/);
    await vi.waitFor(() => expect(domainMock.recordTurn).toHaveBeenCalled());
    expect(lastTurn().answerText).not.toMatch(/\[\d+\]/);
    expect(lastTurn().answerStatus).toBe("insufficient_evidence");
  });

  it("keeps an explicit-subject semicolon refusal with cited source attribution as insufficient_evidence with zero citations (#6422 R2 F1)", async () => {
    domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [manualDocId], nodeId: "n1" } as never);
    domainMock.originFileIdsByDoc.mockResolvedValue(new Map());
    ragMock.retrieveNodeChunks.mockResolvedValue(rs485Chunks as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        completingProvider(
          "The supplied manual [1] is the only reference available; the manual does not specify the requested current draw.",
        ),
      ),
    );

    const res = await POST(chatReq({ message: "5v draw", sourceDocIds: [manualDocId] }), params);
    expect(res.status).toBe(200);
    const frames = parseFrames(await res.text());
    const streamedText = frames
      .filter((f) => f.kind === "content")
      .map((f) => String(f.content ?? ""))
      .join("");
    const sources = frames.find((f) => f.kind === "sources") as { citations?: unknown[] } | undefined;
    expect(sources?.citations).toEqual([]);
    expect(streamedText).not.toMatch(/\[\d+\]/);
    await vi.waitFor(() => expect(domainMock.recordTurn).toHaveBeenCalled());
    expect(lastTurn().answerText).not.toMatch(/\[\d+\]/);
    expect(lastTurn().answerStatus).toBe("insufficient_evidence");
  });
});
