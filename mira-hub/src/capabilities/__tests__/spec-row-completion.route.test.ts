/**
 * #6532 / #6368 through the notebook chat route: a power-draw answer that kept the
 * SM 1232 1.8 W row but dropped the 80 mA and 45 mA rows of the same cited table
 * is completed with those rows, verbatim, cited [1], before release.
 * Fixture: the staging acceptance pages (tools/qa/dogfood_regression_acceptance.py,
 * run_siemens_spec_table). The provider is stubbed: these tests make no model call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";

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
  listTurns: vi.fn(async () => [] as unknown[]),
  normalizeNotebookThreadId: (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null),
  recordTurn: vi.fn(async () => "ffffffff-ffff-4fff-8fff-ffffffffffff"),
  resolveBoundAsset: vi.fn(async (): Promise<ResolvedAsset> => ({ state: "unbound" })),
  getNotebook: vi.fn(async () => ({
    id: "22222222-2222-4222-8222-222222222222",
    displayName: "Line 3 HMI",
    manufacturer: "Siemens",
    model: "TP700 Comfort",
  })),
  listSources: vi.fn(async () => [] as unknown[]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => domainMock);

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  retrieveManualChunks: vi.fn(async () => [] as unknown[]),
  corpusManufacturers: vi.fn(async () => ["Siemens", "Allen-Bradley", "Automation Direct"]),
  manufacturerFromObservationText: vi.fn((text: string, names: readonly string[]) =>
    names.find((n) => text.toLowerCase().includes(n.toLowerCase())) ?? null,
  ),
  resolveModelFromObservationText: vi.fn(() => ({ model: null, ambiguous: false })),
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
vi.mock("@/lib/inference/persist-usage", () => ({ persistTurnUsage: vi.fn(async () => ({ persisted: true, traceId: "t" })) }));
const workspaceFilesMock = vi.hoisted(() => ({
  photoLinkedToTarget: vi.fn(async (): Promise<{ fileId: string; capturedAt: string } | null> => null),
}));
vi.mock("@/lib/workspace-files", () => workspaceFilesMock);
const visualMock = vi.hoisted(() => ({
  loadVisualEvidenceForAsset: vi.fn(async () => [] as unknown[]),
  renderVisualEvidenceSection: vi.fn(() => ""),
  loadVisualEvidenceForPhoto: vi.fn(async () => null as unknown),
  loadRecentLookObservations: vi.fn(async () => [] as unknown[]),
  renderLookObservationSection: vi.fn<(row: unknown) => string>(() => ""),
  renderPriorLookObservationsSection: vi.fn<(rows: unknown) => string>(() => ""),
}));
vi.mock("@/lib/visual-evidence-context", () => ({
  blockingLookHazard: vi.fn(() => null),
  ...visualMock,
  normalizeLookHazards: vi.fn(() => []),
  recordLookObservation: vi.fn(async () => ({})),
}));
vi.mock("@/capabilities/part-search-claim", () => ({ claimPartSearchProposal: vi.fn(async () => true) }));
const manualDiscoveryMock = vi.hoisted(() => ({ discoverManual: vi.fn() }));
vi.mock("@/lib/manual-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/manual-discovery")>()),
  ...manualDiscoveryMock,
}));
vi.mock("@/capabilities/notebook-manual-acquisition", async () => {
  const actual = await vi.importActual<typeof import("@/capabilities/notebook-manual-acquisition")>(
    "@/capabilities/notebook-manual-acquisition",
  );
  return {
    ...actual,
    acquisitionEnabled: vi.fn(() => false),
    readAcquisition: vi.fn(async () => null as unknown),
    reconcileAcquisition: vi.fn(async (_t: string, _n: string, r: unknown) => r),
    startManualAcquisition: vi.fn(async () => false),
  };
});


import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";
import type { ResolvedAsset } from "@/lib/equipment-notebooks";

const P2 = {
  content: [
    "A.10.2 SM 1232 analog output module specifications",
    "Table A-149 General specifications",
    "Technical data SM 1232 AQ 2 x 14 bit SM 1232 AQ 4 x 14 bit",
    "Article number 6ES7232-4HB32-0XB0 6ES7232-4HD32-0XB0",
    "Power dissipation 1.8 W 2.0 W",
    "Current consumption (SM Bus) 80 mA",
    "Current consumption (24 V DC) 45 mA (no load)",
    "Table A-150 Analog outputs",
    "Number of outputs 2 4",
    "Maximum output short circuit current Voltage mode: <= 24 mA",
    "Isolation (field side to logic) none",
  ].join("\n"),
  docId: DOC_A,
  manufacturer: "",
  modelNumber: "",
  sourceUrl: `upload://${DOC_A}`,
  sourcePage: 2,
  title: "s7-1200-system-manual.pdf",
};
const P4 = {
  ...P2,
  content: ["Table A-259 Power supply", "Technical data CM 1241 RS422/485", "Power loss (dissipation) 1.1 W", "From +5 V DC 220 mA"].join("\n"),
  sourcePage: 4,
};
const ASK = "For the job sheet: list the power draw of the CM 1241 and of the SM 1232 AQ 2x14.";
/** The staging draft shape: 1.8 W kept, both current rows dropped. */
const DRAFT = "CM 1241: 1.1 W, 220 mA from +5 V DC [2]. SM 1232 AQ 2x14: 1.8 W [1].";
const FULL = "CM 1241: 1.1 W, 220 mA from +5 V DC [2]. SM 1232 AQ 2x14: 1.8 W, 80 mA from the SM bus and 45 mA from 24 V DC [1].";

function chatReq(body: unknown): NextRequest {
  return new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}
const params = { params: Promise.resolve({ id: NB }) };

function stubProvider(answer: string) {
  const body =
    `data: ${JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: null }] })}\n\n` +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]\n\n";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })),
  );
}

function frames(body: string): Array<Record<string, unknown>> {
  return body
    .split("\n\n")
    .map((b) => b.trim())
    .filter((b) => b.startsWith("data:") && b.slice(5).trim() !== "[DONE]")
    .flatMap((b) => {
      try {
        return [JSON.parse(b.slice(5).trim()) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}


async function ask(answer: string, body: Record<string, unknown> = { message: ASK, sourceDocIds: [DOC_A] }) {
  stubProvider(answer);
  const res = await POST(chatReq(body), params);
  expect(res.status).toBe(200);
  const out = frames(await res.text());
  const content = out.filter((f) => f.kind === "content").map((f) => String(f.content ?? "")).join("");
  const status = out.find((f) => f.kind === "status") as { status: string } | undefined;
  const sources = out.find((f) => f.kind === "sources") as { citations: Array<{ page: number | null }> } | undefined;
  const persisted = (domainMock.recordTurn.mock.calls.at(-1) as unknown[] | undefined)?.[2] as
    | { answerStatus: string; answerText: string | null }
    | undefined;
  const evidence = out.find((f) => f.kind === "evidence") as { basis?: string; label?: string } | undefined;
  const kinds = [...new Set(out.map((f) => String(f.kind)))].sort();
  return { content, status: status?.status, citations: sources?.citations ?? null, persisted, evidence: evidence ?? null, kinds };
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionMock.sessionOr401.mockResolvedValue({ tenantId: TENANT, userId: "u1" });
  domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A], nodeId: "n1" });
  domainMock.resolveBoundAsset.mockResolvedValue({ state: "unbound" });
  visualMock.loadVisualEvidenceForAsset.mockResolvedValue([]);
  visualMock.renderVisualEvidenceSection.mockReturnValue("");
  visualMock.loadVisualEvidenceForPhoto.mockResolvedValue(null);
  visualMock.loadRecentLookObservations.mockResolvedValue([]);
  visualMock.renderLookObservationSection.mockReturnValue("");
  visualMock.renderPriorLookObservationsSection.mockReturnValue("");
  workspaceFilesMock.photoLinkedToTarget.mockResolvedValue(null);
  ragMock.retrieveNodeChunks.mockResolvedValue([]);
  ragMock.retrieveNodeChunks.mockResolvedValue([P2, P4]);
  manualDiscoveryMock.discoverManual.mockResolvedValue({
    serviceAvailable: false,
    found: false,
    candidate: null,
    validated: false,
    isDirectPdf: false,
    oemHost: false,
    trustedDistributorHost: false,
    reason: "search service unavailable",
    oemRequestUrl: null,
  });
  process.env.GROQ_API_KEY = "test-key";
  process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
  delete process.env.NOTEBOOK_ANSWER_GATE; // default ON
  delete process.env.MIRA_ENFORCE_APPROVED_RETRIEVAL;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.NOTEBOOK_ANSWER_GATE;
});


describe("#6532 — a dense spec-table power answer is completed from the cited table", () => {
  it("the dropped 80 mA and 45 mA rows reach the technician, cited [1], and are persisted", async () => {
    const r = await ask(DRAFT);
    expect(ragMock.retrieveNodeChunks).toHaveBeenCalled();
    expect(r.content).toContain("Current consumption (SM Bus) 80 mA [1]");
    expect(r.content).toContain("Current consumption (24 V DC) 45 mA (no load) [1]");
    expect(r.content.startsWith(DRAFT)).toBe(true);
    expect(r.status).toBe("answered");
    expect(r.persisted?.answerText).toBe(r.content);
  });

  it("control: a complete answer is released unchanged", async () => {
    const r = await ask(FULL);
    expect(r.content).toBe(FULL);
  });

  it("control: with the answer gate off the streamed draft is not rewritten", async () => {
    process.env.NOTEBOOK_ANSWER_GATE = "0";
    const r = await ask(DRAFT);
    expect(r.content).not.toContain("80 mA");
    // What is stored is what was shown.
    expect(r.persisted?.answerText ?? "").not.toContain("80 mA");
  });
});
