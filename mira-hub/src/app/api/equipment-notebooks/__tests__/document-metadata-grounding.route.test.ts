/**
 * Route-level regression through the REAL POST /api/equipment-notebooks/[id]/chat
 * handler verifying that a Micro810 manual-title + publication-number ask cannot
 * ship a p.38 troubleshooting-table citation omitting the title, and instead
 * ships citations whose pages actually support the title (p.1) and publication
 * number (p.2).
 *
 * Run: cd mira-hub && npx vitest run src/app/api/equipment-notebooks/__tests__/document-metadata-grounding.route.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";

const sessionMock = vi.hoisted(() => ({
  sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })),
}));
vi.mock("@/lib/session", () => sessionMock);

const domainMock = vi.hoisted(() => ({
  validateChatSources: vi.fn(),
  claimNotebookTurnRequest: vi.fn(),
  recordTurn: vi.fn(async () => undefined),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" })),
  getNotebook: vi.fn(async () => ({
    id: NB,
    displayName: "QA Micro810 upload",
    manufacturer: "Rockwell Automation",
    model: "Micro810",
  })),
  listSources: vi.fn(async () => [{ filename: "oem-manual.pdf", docId: DOC_A }]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => domainMock);

vi.mock("@/lib/workspace-files", () => ({
  photoLinkedToTarget: vi.fn(async () => null),
}));

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  appendManualContext: vi.fn((base: string) => base),
  buildManualUserContent: vi.fn((q: string) => q),
}));
vi.mock("@/lib/manual-rag", () => ragMock);

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) =>
    fn({ query: vi.fn(async () => ({ rows: [] })) }),
  ),
}));
vi.mock("@/lib/db", () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("@/lib/inference/persist-usage", () => ({
  persistTurnUsage: vi.fn(async () => ({ persisted: true, traceId: "trace-meta-1" })),
}));

import { POST } from "../[id]/chat/route";

const MICRO810_CHUNKS = [
  {
    docId: DOC_A,
    title: "oem-manual.pdf",
    sourceUrl: "node-doc/u1/oem-manual.pdf",
    sourcePage: 1,
    pageLabel: "1",
    manufacturer: "",
    modelNumber: "",
    rank: 0,
    verified: true,
    content:
      "User Manual Original Instructions\nMicro810 Programmable\nControllers\n" +
      "Catalog Numbers 2080-LC10-12AWA, 2080-LC10-12QWB",
  },
  {
    docId: DOC_A,
    title: "oem-manual.pdf",
    sourceUrl: "node-doc/u1/oem-manual.pdf",
    sourcePage: 2,
    pageLabel: "2",
    manufacturer: "",
    modelNumber: "",
    rank: 0.1,
    verified: true,
    content:
      "Important User Information\nRead this document carefully.\n" +
      "Rockwell Automation Publication 2080-UM001G-EN-E - March 2015",
  },
  {
    docId: DOC_A,
    title: "oem-manual.pdf",
    sourceUrl: "node-doc/u1/oem-manual.pdf",
    sourcePage: 38,
    pageLabel: "38",
    manufacturer: "",
    modelNumber: "",
    rank: 0.95,
    verified: true,
    content:
      "Troubleshooting\nError Code Table\nError Code | Description | Corrective Action\n" +
      "0x0010 | Watchdog timeout fault | Cycle power.\n" +
      "38 Rockwell Automation Publication 2080-UM001G-EN-E - March 2015",
  },
];

const ABB_CHUNKS = [
  {
    docId: DOC_A,
    title: "abb-acs150.pdf",
    sourceUrl: "node-doc/u1/abb-acs150.pdf",
    sourcePage: 2,
    pageLabel: "2",
    manufacturer: "",
    modelNumber: "",
    rank: 0.9,
    verified: true,
    content: "ACS150 drives User's manual\n3AFE68576032 REV F EN\nEFFECTIVE: 2012-06-01",
  },
];

const enc = new TextEncoder();
function completingProvider(text: string): Response {
  const chunks = [
    ...text.split(" ").map((w) => `data: ${JSON.stringify({ choices: [{ delta: { content: `${w} ` } }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(enc.encode(ch));
        c.close();
      },
    }),
    { status: 200 },
  );
}

function parseFrames(text: string): Record<string, unknown>[] {
  return text
    .split("\n\n")
    .map((l) => l.replace(/^data: /, "").trim())
    .filter((l) => l && l !== "[DONE]")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const ENV = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  process.env.GROQ_API_KEY = "k1";
  process.env.NOTEBOOK_ANSWER_GATE = "1";
  process.env.NOTEBOOK_SEMANTIC_SAFETY = "0";
  domainMock.validateChatSources.mockResolvedValue({ ok: true, nodeId: "node-1", docIds: [DOC_A] });
  domainMock.claimNotebookTurnRequest.mockResolvedValue({ kind: "claimed", turnId: "turn-meta-1" });
});

afterEach(() => {
  process.env = { ...ENV };
  vi.unstubAllGlobals();
});

describe("POST /api/equipment-notebooks/[id]/chat — document-metadata citation support", () => {
  it.each([
    { draft: "F012 indicates a disconnected encoder [1].", accepted: true, gate: "1" },
    { draft: "F012 indicates a disconnected encoder [2].", accepted: false, gate: "1" },
    { draft: "F012 indicates a dirty indicator [1].", accepted: false, gate: "1" },
    { draft: "The blue indicator blinks in normal operation [1].", accepted: false, gate: "0" },
    { draft: "F012 indicates a disconnected encoder [1]. The display can be ignored.", accepted: false, gate: "1" },
    { draft: "F012 indicates a disconnected encoder [99].", accepted: false, gate: "0" },
    { draft: "F012 indicates a disconnected encoder.", accepted: false, gate: "0" },
  ])("only releases and saves the supported manual statement ($draft, gate $gate)", async ({ draft, accepted, gate }) => {
    process.env.NOTEBOOK_ANSWER_GATE = gate;
    ragMock.retrieveNodeChunks.mockResolvedValue([
      ...["F012 indicates a disconnected encoder.", "F013 indicates a dirty indicator.", "The blue indicator never blinks in normal operation."]
        .map((content) => ({ ...MICRO810_CHUNKS[0], sourcePage: 14, pageLabel: "14", content })),
      { ...MICRO810_CHUNKS[1], sourcePage: 32, pageLabel: "32", content:
        "F013 indicates a dirty indicator. The green indicator blinks in normal operation." },
    ]);
    vi.stubGlobal("fetch", vi.fn(async () => completingProvider(draft)));
    const req = new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "What does the controller's display indicate?", sourceDocIds: [DOC_A], requestId: "req-page-proof" }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: NB }) });
    const frames = parseFrames(await res.text());
    const answer = frames.filter((frame) => frame.kind === "content").map((frame) => String(frame.content)).join("").trim();
    const sources = frames.find((frame) => frame.kind === "sources");
    if (accepted) {
      expect(answer).toBe(draft);
      expect(sources?.citations).toEqual([expect.objectContaining({
        page: 14, quote: "F012 indicates a disconnected encoder.",
      })]);
      expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT, NB, expect.objectContaining({
        answerText: expect.stringContaining(draft), answerStatus: "answered", basis: "oem_documentation",
      }));
    } else {
      expect(answer).toContain("couldn't verify the proposed answer");
      expect(answer).not.toContain(draft.replace(/\s*\[\d+\]/g, ""));
      expect(sources?.citations).toEqual([]);
      expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT, NB, expect.objectContaining({
        answerText: expect.stringContaining("couldn't verify the proposed answer"), answerStatus: "insufficient_evidence",
      }));
    }
  });

  it("rejects an LLM answer citing p.38 without the title and ships p.1 (title) + p.2 (publication number)", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue(MICRO810_CHUNKS);
    // Simulate the exact live production failure: model emits only 2080-UM001G-EN-E citing [3] (p.38).
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => completingProvider("The publication number is 2080-UM001G-EN-E [3].")),
    );

    const req = new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "What is the Micro810 manual title and publication number with page citation?",
        sourceDocIds: [DOC_A],
        requestId: "req-micro810-meta-1",
      }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: NB }) });
    expect(res.status).toBe(200);
    const frames = parseFrames(await res.text());
    const answer = frames
      .filter((f) => f.kind === "content")
      .map((f) => String(f.content))
      .join("");
    const sourcesFrame = frames.find((f) => f.kind === "sources") as {
      citations: Array<{ citationId: string; page: number; sourceTitle: string }>;
    };

    expect(answer).toContain("Micro810 Programmable Controllers [1]");
    expect(answer).toContain("2080-UM001G-EN-E [2]");
    expect(sourcesFrame.citations.map((c) => c.page)).toEqual([1, 2]);
    // p.38 troubleshooting table must NOT be shipped as support for the title/publication ask.
    expect(sourcesFrame.citations.some((c) => c.page === 38)).toBe(false);
  });

  it("positive control: ABB ACS150 p.2 answer supporting both title and number passes through unchanged", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue(ABB_CHUNKS);
    const expected = "The manual title is ACS150 drives User's manual and the publication number is 3AFE68576032 [1].";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => completingProvider(expected)),
    );

    const req = new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "What is the ACS150 manual title and publication number with page citation?",
        sourceDocIds: [DOC_A],
        requestId: "req-abb-meta-1",
      }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: NB }) });
    expect(res.status).toBe(200);
    const frames = parseFrames(await res.text());
    const answer = frames
      .filter((f) => f.kind === "content")
      .map((f) => String(f.content))
      .join("")
      .trim();
    const sourcesFrame = frames.find((f) => f.kind === "sources") as {
      citations: Array<{ citationId: string; page: number }>;
    };

    expect(answer).toBe(expected);
    expect(sourcesFrame.citations.map((c) => c.page)).toEqual([2]);
  });
});
