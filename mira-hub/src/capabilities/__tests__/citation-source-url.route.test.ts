/**
 * A manufacturer-library citation carries the manual's own web address so the
 * /v3 shell can open it (owner ask 2026-10-05). Only http(s) addresses travel;
 * anything else is left off the citation. Route level, same seams as
 * retail-codes.route.test.ts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { __testing__installInMemoryExporter } from "@/capabilities/observability/tracing";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";
const ROW_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

const sessionMock = vi.hoisted(() => ({
  sessionOr401: vi.fn(async () => ({ tenantId: "11111111-1111-4111-8111-111111111111", userId: "u1" })),
}));
vi.mock("@/lib/session", () => sessionMock);

const domainMock = vi.hoisted(() => ({
  validateChatSources: vi.fn(),
  claimNotebookTurnRequest: vi.fn(async () => ({
    status: "claimed" as const,
    claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  })),
  abandonNotebookTurnRequest: vi.fn(async () => undefined),
  // Now returns the row id (equipment-notebooks.ts fix, this lane) — the
  // packet's `persistence.turn_row_id` / `ids.turn_id` depend on it.
  listTurns: vi.fn(async () => [] as unknown[]),
  normalizeNotebookThreadId: (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null),
  recordTurn: vi.fn(async () => "ffffffff-ffff-4fff-8fff-ffffffffffff"),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" as const })),
  getNotebook: vi.fn(async () => ({
    id: NB,
    displayName: "PF525 — Line 1",
    manufacturer: "Allen-Bradley",
    model: "PowerFlex 525",
  })),
  listSources: vi.fn(async () => [{ filename: "PF525.pdf", docId: DOC_A }]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => domainMock);

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  retrieveManualChunks: vi.fn(async () => [] as unknown[]),
  retrieveCitedPageChunks: vi.fn(async () => [] as unknown[]),
  corpusManufacturers: vi.fn(async () => ["Siemens", "Allen-Bradley", "Automation Direct"]),
  manufacturerFromObservationText: vi.fn((text: string, names: readonly string[]) =>
    names.find((n) => text.toLowerCase().includes(n.toLowerCase())) ?? null,
  ),
  // The route is tested with a deterministic identity seam; the real parser's
  // conflict and alias behavior is covered in manual-rag.test.ts.
  resolveModelFromObservationText: vi.fn((text: string) => {
    const tp = text.match(/\bTP\s*\d{3,4}\b/i)?.[0].replace(/\s+/g, "").toUpperCase() ?? null;
    const v20 = /\b(?:SINAMICS\s*)?V\s*20\b/i.test(text) ? "V20" : null;
    if (tp && v20) return { model: null, ambiguous: true };
    return { model: tp ?? v20, ambiguous: false };
  }),
  appendManualContext: vi.fn((base: string) => base),
  buildManualUserContent: vi.fn((q: string) => q),
}));
vi.mock("@/lib/manual-rag", () => ragMock);

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) => fn({ query: vi.fn(async () => ({ rows: [] })) })),
}));
vi.mock("@/lib/db", () => ({
  default: {
    query: vi.fn(async () => ({ rows: [] })),
    // Raw-pool client for the OEM corpus path (hybrid corpus law).
    connect: vi.fn(async () => ({ query: vi.fn(async () => ({ rows: [] })), release: vi.fn() })),
  },
}));

const persistMock = vi.hoisted(() => ({
  persistTurnUsage: vi.fn(async () => ({ persisted: true, traceId: "trace-1" })),
}));
vi.mock("@/lib/inference/persist-usage", () => persistMock);

const filesMock = vi.hoisted(() => ({
  photoLinkedToTarget: vi.fn(async (): Promise<{ fileId: string; capturedAt: string } | null> => null),
}));
vi.mock("@/lib/workspace-files", () => filesMock);

const veMock = vi.hoisted(() => ({
  blockingLookHazard: vi.fn(() => null),
  loadVisualEvidenceForAsset: vi.fn(async () => [] as unknown[]),
  renderVisualEvidenceSection: vi.fn(() => ""),
  loadVisualEvidenceForPhoto: vi.fn(async () => null as unknown),
  loadRecentLookObservations: vi.fn(async () => []),
  renderLookObservationSection: vi.fn((row: unknown) => (row ? "## LOOK-CTX" : "")),
  renderPriorLookObservationsSection: vi.fn((rows: unknown[]) => (rows && rows.length ? "## PRIOR-LOOK-CTX" : "")),
  normalizeLookHazards: vi.fn(() => []),
  recordLookObservation: vi.fn(async () => ({})),
}));
vi.mock("@/lib/visual-evidence-context", () => veMock);

// #4075 — the automatic manual search. The pure helpers (key, decline text) are
// the real ones; only the flag, the notebook read and the background start are
// seams. Off by default so every other test in this file is unaffected.
const acqMock = vi.hoisted(() => ({
  acquisitionEnabled: vi.fn(() => false),
  readAcquisition: vi.fn(async () => null as unknown),
  reconcileAcquisition: vi.fn(async (_t: string, _n: string, r: unknown) => r),
  startManualAcquisition: vi.fn(async () => false),
}));
vi.mock("@/capabilities/notebook-manual-acquisition", async () => {
  const actual = await vi.importActual<typeof import("@/capabilities/notebook-manual-acquisition")>(
    "@/capabilities/notebook-manual-acquisition",
  );
  return { ...actual, ...acqMock };
});

import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";

const chatReq = (body: unknown) =>
  new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
const params = { params: Promise.resolve({ id: NB }) };


/** A provider SSE stream: deltas, then the include_usage final chunk. */
function providerStream(text: string, usage?: Record<string, unknown>): Response {
  const chunks = [
    ...text.split(" ").map((w) => `data: ${JSON.stringify({ id: "resp-1", choices: [{ delta: { content: w + " " } }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], ...(usage ? { usage } : {}) })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      const enc = new TextEncoder();
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  return new Response(body, { status: 200 });
}

let handle: ReturnType<typeof __testing__installInMemoryExporter>;
beforeAll(() => {
  handle = __testing__installInMemoryExporter();
});

const ENV = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  handle.reset();
  process.env.GROQ_API_KEY = "k1";
  process.env.CEREBRAS_API_KEY = "k2";
  process.env.TOGETHERAI_API_KEY = "k3";
  process.env.MIRA_CANONICAL_SEAM = "1";
  process.env.NOTEBOOK_ANSWER_GATE = "0";
  sessionMock.sessionOr401.mockResolvedValue({ tenantId: TENANT_A, userId: "u1" } as never);
  domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A], nodeId: "n1" } as never);
  domainMock.recordTurn.mockResolvedValue(ROW_ID);
  ragMock.retrieveNodeChunks.mockResolvedValue([] as never);
});
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.env = { ...ENV };
});



describe("manufacturer-library citations carry an openable address", () => {
  const chunk = (sourceUrl: string, page: number | null) => ({
    content: "Set P9.01 to 2 for Modbus control of the drive.",
    docId: null,
    manufacturer: "Automation Direct",
    modelNumber: "GS10",
    sourceUrl,
    sourcePage: page,
    title: "GS10 User Manual",
    rank: 1,
  });

  async function citationsFor(chunks: unknown[]): Promise<Record<string, unknown>[]> {
    ragMock.retrieveNodeChunks.mockResolvedValue(chunks as never);
    vi.stubGlobal("fetch", vi.fn(async () => providerStream("Set P9.01 to 2 [1].")));
    const text = await (await POST(chatReq({ message: "How do I enable Modbus control on the GS10?", sourceDocIds: [DOC_A] }), params)).text();
    await vi.waitFor(() => expect(persistMock.persistTurnUsage).toHaveBeenCalledTimes(1));
    const frames = text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)) as { kind?: string; citations?: Record<string, unknown>[] });
    const sources = frames.find((f) => f.kind === "sources");
    expect(sources?.citations?.length).toBeGreaterThan(0);
    return sources!.citations!;
  }

  it("an https manual address rides the citation", async () => {
    const [c] = await citationsFor([chunk("https://cdn.example.com/gs10m.pdf", 47)]);
    expect(c.sourceUrl).toBe("https://cdn.example.com/gs10m.pdf");
    expect(c.page).toBe(47);
  });

  it("control — an address a browser cannot open is left off", async () => {
    const [c] = await citationsFor([chunk("hub-upload://tenant/gs10m.pdf", 47)]);
    expect(c).not.toHaveProperty("sourceUrl");
  });
});

it("G01 puts each comparison model's exact interface page in the reply and saved turn", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  ragMock.retrieveNodeChunks.mockImplementationOnce(async (...args: unknown[]) => {
    const opts = args[3] as { diagnostics: { serialInterfaceComparison?: true } };
    opts.diagnostics.serialInterfaceComparison = true;
    return [
      {
        docId: DOC_A, sourceUrl: "node-doc/beckhoff", sourcePage: 8, title: "Serial Terminals",
        content: "EL6001: Level interface RS232", tableModels: ["EL6001"], manufacturer: "", modelNumber: "", rank: 1,
      },
      {
        docId: DOC_A, sourceUrl: "node-doc/beckhoff", sourcePage: 15, title: "Serial Terminals",
        content: "EL6021: Level interface RS485/422", tableModels: ["EL6021"], manufacturer: "", modelNumber: "", rank: 1,
      },
    ];
  });
  const response = await POST(chatReq({
    message: "EL6001 vs EL6021, which is the 485 one?",
    sourceDocIds: [DOC_A],
  }), params);
  const frames = (await response.text()).split("\n")
    .filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
  const answer = frames.filter((frame) => frame.kind === "content").map((frame) => frame.content).join("");
  expect(answer).toContain("**EL6001** uses RS-232 [1].");
  expect(answer).toContain("**EL6021** uses RS-485 / RS-422 [2].");
  expect(frames.find((frame) => frame.kind === "sources")?.citations).toMatchObject([
    { citationId: "1", page: 8, quote: "EL6001: Level interface RS232" },
    { citationId: "2", page: 15, quote: "EL6021: Level interface RS485/422" },
  ]);
  expect(frames.find((frame) => frame.kind === "status")).toMatchObject({ status: "answered" });
  expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
    answerText: answer,
    answerStatus: "answered",
    evidence: expect.arrayContaining([
      expect.objectContaining({ citationId: "1", page: 8 }),
      expect.objectContaining({ citationId: "2", page: 15 }),
    ]),
  }));
  expect(fetch).not.toHaveBeenCalled();
});

it("G01 keeps both baud rates and interface comparison in a compound grounded reply", async () => {
  const question = "Explain both baud rates for EL6001 and EL6021 and then tell me which one supports RS-485?";
  const fetch = vi.fn(async () => providerStream(
    "Both terminals support 9600 baud [1]. The EL6021 uses RS-485 [1].",
  ));
  vi.stubGlobal("fetch", fetch);
  ragMock.retrieveNodeChunks.mockImplementationOnce(async (...args: unknown[]) => {
    const opts = args[3] as { serialInterfaceComparison?: boolean; diagnostics: { serialInterfaceComparison?: true } };
    if (opts.serialInterfaceComparison) opts.diagnostics.serialInterfaceComparison = true;
    return [{
      docId: DOC_A, sourceUrl: "node-doc/beckhoff", sourcePage: 15, title: "Serial Terminals",
      content: "EL6021: Level interface RS485/422\nBoth terminals support 9600 baud.",
      tableModels: ["EL6021"], manufacturer: "", modelNumber: "", rank: 1,
    }];
  });

  const response = await POST(chatReq({ message: question, sourceDocIds: [DOC_A] }), params);
  const frames = (await response.text()).split("\n")
    .filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
  const answer = frames.filter((frame) => frame.kind === "content").map((frame) => frame.content).join("");

  expect(ragMock.retrieveNodeChunks).toHaveBeenCalledWith(
    expect.anything(), TENANT_A, expect.any(String), expect.objectContaining({ serialInterfaceComparison: false }),
  );
  expect(fetch).toHaveBeenCalled();
  expect(answer).toContain("9600 baud");
  expect(answer).toContain("EL6021 uses RS-485");
});
