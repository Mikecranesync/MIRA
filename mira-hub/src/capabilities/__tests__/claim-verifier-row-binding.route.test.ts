/**
 * Garage pilot PR-4, route level: the shadow claim verifier is handed the record
 * number RETRIEVAL scoped by — the post-suspension `diagnostics.recordNumber` —
 * never the raw confirmed catalog number. (Until Mike's 2026-11-12 ruling a
 * sibling question — "the GS13N-20P2?" — suspended the record and kept the
 * sibling's column; retrieval now refuses it, manual-rag.ts siblingOfRecordAsk.
 * The mocked-retrieval case below still pins the verifier's own contract: a
 * turn served with `recordNumber: null` is judged without the record, never
 * flagged against it.) Same seams as
 * citation-source-url.route.test.ts; span attributes read from the real tracer.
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
  listTurns: vi.fn(async () => [] as unknown[]),
  normalizeNotebookThreadId: (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null),
  recordTurn: vi.fn(async () => "ffffffff-ffff-4fff-8fff-ffffffffffff"),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" as const })),
  getNotebook: vi.fn(async () => ({
    id: NB,
    displayName: "GS10 — garage conveyor",
    manufacturer: "AutomationDirect",
    model: "GS10",
    catalogNumber: "GS11N-20P2",
    identityStatus: "user_confirmed",
  })),
  listSources: vi.fn(async () => [{ filename: "gs10usermanual.pdf", docId: DOC_A }]),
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

vi.mock("@/capabilities/answer-validation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/capabilities/answer-validation")>();
  return { ...actual, validateAnswer: vi.fn(actual.validateAnswer) };
});
import { validateAnswer } from "@/capabilities/answer-validation";
import { semanticCheckEnabled } from "@/capabilities/answer-safety-check";

import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";

const chatReq = (body: unknown) =>
  new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
const params = { params: Promise.resolve({ id: NB }) };

function providerStream(text: string): Response {
  const chunks = [
    ...text.split(" ").map((w) => `data: ${JSON.stringify({ id: "resp-1", choices: [{ delta: { content: w + " " } }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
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
  process.env.NOTEBOOK_CLAIM_VERIFIER = "shadow";
  sessionMock.sessionOr401.mockResolvedValue({ tenantId: TENANT_A, userId: "u1" } as never);
  domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A], nodeId: "n1" } as never);
  domainMock.recordTurn.mockResolvedValue(ROW_ID);
});
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.env = { ...ENV };
});

// table-rows.ts's real output on the GS10 p.26 / p.27 item dumps, abbreviated: one chunk per model.
const OWN = {
  content:
    "230V Class – 1-Phase Model-Specific Specifications — Model Name: GS11N-2xPx — GS11N-20P2\n" +
    "GS11N-20P2: CT Rated Input Current 5.1 A\nGS11N-20P2: VT Rated Input Current 5.8 A",
  docId: DOC_A, sourceUrl: "hub-upload://t/gs10usermanual.pdf", sourcePage: 26, title: "GS10 User Manual",
  manufacturer: "AutomationDirect", modelNumber: "GS10", rank: 1, verified: true, tableModels: ["GS11N20P2"],
};
const LOOKALIKE = {
  ...OWN,
  content:
    "230V Class – 3-Phase Model-Specific Specifications — Model Name: GS13N-2xPx — GS13N-20P2\n" +
    "GS13N-20P2: CT Rated Input Current 1.9 A\nGS13N-20P2: VT Rated Input Current 2.2 A",
  sourcePage: 27, tableModels: ["GS13N20P2"],
};

/** Retrieval's seam: it returns `chunks` and reports the record number it scoped by. */
function retrievalReports(recordNumber: string | null, chunks: unknown[]) {
  ragMock.retrieveNodeChunks.mockImplementation((async (...args: unknown[]) => {
    const opts = args[3] as { diagnostics?: { recordNumber?: string | null } };
    if (opts.diagnostics) opts.diagnostics.recordNumber = recordNumber;
    return chunks;
  }) as never);
}

async function gateAttrs(message: string, answer: string, checkStream?: (stream: string) => void): Promise<Record<string, unknown>> {
  vi.stubGlobal("fetch", vi.fn(async () => providerStream(answer)));
  const stream = await (await POST(chatReq({ message, sourceDocIds: [DOC_A] }), params)).text();
  checkStream?.(stream);
  await vi.waitFor(() => expect(persistMock.persistTurnUsage).toHaveBeenCalledTimes(1));
  const gate = handle.finished().filter((s) => s.name === "answer_gate.evaluate").at(-1);
  expect(gate).toBeDefined();
  return gate!.attributes as Record<string, unknown>;
}

describe("garage pilot PR-4: the chat route hands the shadow verifier retrieval's record number", () => {
  it("retrieval scoped by the record: the record's own 5.1 A is bound by its row (row_bound = 1)", async () => {
    retrievalReports("GS11N-20P2", [OWN]);
    const attrs = await gateAttrs("What is its CT rated input current?", "It is 5.1 A [1].");
    expect(attrs["mira.claim_verifier.verdict"]).toBe("supported");
    expect(attrs["mira.claim_verifier.row_bound"]).toBe(1);
  });

  it("retrieval suspended the record (the question named a sibling): the sibling's 1.9 A is judged without it — supported, not a false flag", async () => {
    // The notebook's confirmed number is still GS11N-20P2; passing it raw would put
    // 1.9 A on "another model's line" and flag a correct answer.
    retrievalReports(null, [LOOKALIKE]);
    const attrs = await gateAttrs("What is the rated input current of the GS13N-20P2?", "It is 1.9 A [1].");
    expect(attrs["mira.claim_verifier.verdict"]).toBe("supported");
    expect(attrs["mira.claim_verifier.row_bound"]).toBe(0);
  });
});

/** The persisted turn record's answer_gate.claim_verifier — what the harness reads back per turn. */
function persistedClaimVerifier(): unknown {
  const call = persistMock.persistTurnUsage.mock.calls[0] as unknown[];
  const record = call[2] as { packet: { answer_gate: Record<string, unknown> } };
  return record.packet.answer_gate.claim_verifier;
}

describe("garage pilot PR-4f: the shadow verdict is kept on the persisted turn record (the per-build flag rate's source)", () => {
  it("shadow on: answer_gate.claim_verifier carries the verdict, counts and per-claim statuses — never a value", async () => {
    retrievalReports("GS11N-20P2", [OWN]);
    await gateAttrs("What is its CT rated input current?", "It is 5.1 A [1].");
    const cv = persistedClaimVerifier();
    expect(cv).toEqual({
      verdict: "supported",
      reason: "all_bound",
      claim_count: 1,
      row_bound: 1,
      unbound: 0,
      absent: 0,
      claims: [{ kind: "quantity", status: "supported", page: 26, via: "row" }],
    });
    expect(JSON.stringify(cv)).not.toContain("5.1");
  });

  it("shadow off: the field is absent (not run), so the harness never reads an absent verdict as supported", async () => {
    delete process.env.NOTEBOOK_CLAIM_VERIFIER;
    retrievalReports("GS11N-20P2", [OWN]);
    await gateAttrs("What is its CT rated input current?", "It is 5.1 A [1].");
    expect(persistedClaimVerifier()).toBeUndefined();
  });
});

describe("G01 diagnostic rows through the notebook POST", () => {
  it("streams and persists a supported F004 answer using common drive terminology", async () => {
    const content = [
      "F003 Power Loss Monitor incoming AC line voltage. Check the input fuses.",
      "F004(1) UnderVoltage Monitor the incoming AC line for low voltage or line power interruption.",
      "F005 OverVoltage Extend deceleration time.",
      "F006 Motor Stalled Reduce the load so drive output current does not exceed the limit.",
    ].join("\n");
    const answer = "F004 is an UnderVoltage fault on the drive [1]. Monitor incoming AC input voltage [1].";
    retrievalReports(null, [{ ...OWN, content, sourcePage: 2, tableModels: null }]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", answer, (stream) => {
      expect(stream).toContain("Monitor incoming AC input voltage");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(JSON.stringify(domainMock.recordTurn.mock.calls)).toContain("Monitor incoming AC input voltage");
  });

  it("streams and saves a step actually affirmed by a separate F004 passage", async () => {
    retrievalReports(null, [
      { ...OWN, sourcePage: 2, tableModels: null, content: [
        "F003 Power Loss Check input fuses.",
        "F004 UnderVoltage Monitor incoming AC line voltage.",
        "F005 OverVoltage Extend deceleration time.",
      ].join("\n") },
      { ...OWN, sourcePage: 3, tableModels: null, content: "F004 troubleshooting\nCheck the input fuses." },
    ]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [2].", (stream) => {
      expect(stream).toContain("Check the input fuses");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Check the input fuses"),
      evidence: expect.arrayContaining([
        expect.objectContaining({ citationId: "2", docId: DOC_A, page: 3, quote: expect.stringContaining("Check the input fuses") }),
      ]),
    }));
  });

  it("streams and saves a faithful shortening of a separate F004 procedure step (R2 F8)", async () => {
    retrievalReports(null, [
      { ...OWN, sourcePage: 2, tableModels: null, content: [
        "F003 Power Loss Inspect input fuses.",
        "F004 UnderVoltage Monitor incoming AC line voltage.",
        "F005 OverVoltage Extend deceleration time.",
      ].join("\n") },
      { ...OWN, sourcePage: 3, tableModels: null, content: "F004 troubleshooting\nInspect the input fuses." },
    ]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Inspect the fuses [2].", (stream) => {
      expect(stream).toContain("Inspect the fuses");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Inspect the fuses"),
    }));
  });

  it("sends a warning that shares the fault table's chunk to generation and validation (R2 F7)", async () => {
    const warning = "Wait for the stored charge to dissipate before servicing.";
    retrievalReports(null, [{ ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
      "",
      "WARNING: " + warning,
    ].join("\n") }]);
    await gateAttrs("PowerFlex 525 F004, what should I check?", "Monitor incoming AC line voltage [1].");
    const prompt = JSON.stringify(ragMock.buildManualUserContent.mock.calls);
    expect(prompt).toContain("Monitor incoming AC line voltage");
    expect(prompt).toContain(warning);
    expect(prompt).not.toMatch(/input fuses|deceleration/);
    const checks = vi.mocked(validateAnswer).mock.calls.flatMap(([input]) => input.groundedSources ?? []);
    expect(checks.some((text) => text.includes(warning))).toBe(true);
    expect(checks.join("\n")).not.toMatch(/input fuses|deceleration/);
  });

  it("sends a warning printed directly under the last fault row to generation and validation (R3 F7)", async () => {
    const warning = "Wait for the stored charge to dissipate before servicing.";
    retrievalReports(null, [{ ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
      "WARNING: " + warning,
    ].join("\n") }]);
    await gateAttrs("PowerFlex 525 F004, what should I check?", "Monitor incoming AC line voltage [1].");
    const prompt = JSON.stringify(ragMock.buildManualUserContent.mock.calls);
    expect(prompt).toContain("Monitor incoming AC line voltage");
    expect(prompt).toContain(warning);
    expect(prompt).not.toMatch(/input fuses|deceleration/);
    const checks = vi.mocked(validateAnswer).mock.calls.flatMap(([input]) => input.groundedSources ?? []);
    expect(checks.some((text) => text.includes(warning))).toBe(true);
    expect(checks.join("\n")).not.toMatch(/input fuses|deceleration/);
  });

  it("sends a distinct same-page F004 procedure to generation and validation under the row's citation (R4 F11)", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    retrievalReports(null, [table, { ...table, content: "F004 troubleshooting\nMeasure the DC bus voltage at the terminals." }]);
    const answer = "Measure the DC bus voltage at the terminals [1].";
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", answer, (stream) => {
      expect(stream).toContain("Measure the DC bus voltage");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    const prompt = JSON.stringify(ragMock.buildManualUserContent.mock.calls);
    expect(prompt).toContain("Measure the DC bus voltage");
    expect(prompt).not.toMatch(/input fuses|deceleration/);
    const checks = vi.mocked(validateAnswer).mock.calls.flatMap(([input]) => input.groundedSources ?? []);
    expect(checks.some((text) => text.includes("Measure the DC bus voltage"))).toBe(true);
    expect(checks.join("\n")).not.toMatch(/input fuses|deceleration/);
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
    }));
  });

  it("sends an F004 procedure in the table's own chunk to generation and validation (R5 F13)", async () => {
    retrievalReports(null, [{ ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
      "",
      "F004: Troubleshooting",
      "Measure the DC bus voltage at the terminals.",
    ].join("\n") }]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Measure the DC bus voltage at the terminals [1].", (stream) => {
      expect(stream).toContain("Measure the DC bus voltage");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    const prompt = JSON.stringify(ragMock.buildManualUserContent.mock.calls);
    expect(prompt).toContain("Measure the DC bus voltage");
    expect(prompt).not.toMatch(/input fuses|deceleration/);
    const checks = vi.mocked(validateAnswer).mock.calls.flatMap(([input]) => input.groundedSources ?? []);
    expect(checks.some((text) => text.includes("Measure the DC bus voltage"))).toBe(true);
    expect(checks.join("\n")).not.toMatch(/input fuses|deceleration/);
  });

  it("streams and saves a same-chunk F004 step that the F003 row also prints (R6 F14)", async () => {
    const table = [
      "F003 Power Loss Check the input fuses.",
      "F004 UnderVoltage Line voltage is not within limits.",
      "F005 OverVoltage Extend deceleration time.",
    ];
    retrievalReports(null, [{ ...OWN, sourcePage: 2, tableModels: null, content: [...table, "", "F004: Troubleshooting", "Check the input fuses."].join("\n") }]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", (stream) => {
      expect(stream).toContain("Check the input fuses");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Check the input fuses"),
      evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
    }));
  });

  it("withholds an F004 procedure step that another chunk of the same page prohibits (#6430 F1)", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check the input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    const procedure = { ...table, content: "F004 troubleshooting\nCheck the input fuses." };
    const prohibition = { ...table, content: "Do not check the input fuses." };
    for (const page of [[procedure, prohibition], [prohibition, procedure]]) {
      vi.clearAllMocks();
      retrievalReports(null, [table, ...page]);
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", (stream) => {
        expect(stream).not.toContain("Check the input fuses");
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerText: expect.stringContaining("Check the input fuses"),
      }));
    }
  });

  it("withholds an F004 step restricted by a warning only the cited-page read returns (#6430 R9 F4)", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check the input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    const procedure = { ...table, content: "F004 troubleshooting\nCheck the input fuses." };
    const recovered = (content: string) => [{ content, sourceUrl: table.sourceUrl, sourcePage: 2, docId: table.docId }];
    const run = async (pageRead: unknown[], check: (stream: string) => void) => {
      vi.clearAllMocks();
      retrievalReports(null, [table, procedure]);
      ragMock.retrieveCitedPageChunks.mockResolvedValueOnce(pageRead);
      try {
        return await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", check);
      } finally {
        ragMock.retrieveCitedPageChunks.mockReset().mockResolvedValue([]);
      }
    };
    const actualRag = await vi.importActual<typeof import("@/lib/manual-rag")>("@/lib/manual-rag");
    expect(new RegExp(actualRag.CANDIDATE_PATTERN, "i").test("WARNING: Do not check the input fuses.")).toBe(true);
    // The real read returns only chunks that match its pattern; an unmarked prohibition is not one.
    expect(new RegExp(actualRag.CANDIDATE_PATTERN, "i").test("Do not check the input fuses.")).toBe(false);

    const attrs = await run(recovered("WARNING: Do not check the input fuses."), (stream) => {
      expect(stream).not.toContain("Check the input fuses");
    });
    expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerText: expect.stringContaining("Check the input fuses"),
    }));

    // Control: a recovered warning about something else leaves the answer as it was.
    // A recovered chunk that carries fault rows of its own, or a copy of the table with one more
    // row, does not change which row the answer is bound to.
    for (const pageRead of [
      recovered("Do not touch the heatsink while it is hot."),
      recovered("WARNING: Do not touch the heatsink while it is hot.\nF006 Motor Stall Reduce the load."),
      recovered(`${table.content}\nF006 Motor Stall Reduce the load.`),
      [table, procedure],
      [],
    ]) {
      const ok = await run(pageRead, (stream) => {
        expect(stream).toContain("Check the input fuses");
      });
      expect(ok["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerStatus: "answered",
        answerText: expect.stringContaining("Check the input fuses"),
      }));
    }
  });

  it.each([
    "PowerFlex 525 F004, what should I check?",
    "PowerFlex 525 F004 tripped. What should I check before I restart the drive?",
  ])("a recovered warning withholds exactly as a retrieved one does, hazard banner included (#6430 R9 F4) — %s", async (question) => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check the input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    const procedure = { ...table, content: "F004 troubleshooting\nCheck the input fuses." };
    const prohibition = { ...table, content: "WARNING: Do not check the input fuses." };
    const saved = async (retrieved: unknown[], pageRead: unknown[]) => {
      vi.clearAllMocks();
      retrievalReports(null, retrieved as never);
      ragMock.retrieveCitedPageChunks.mockResolvedValueOnce(pageRead);
      try {
        await gateAttrs(question, "Check the input fuses [1].");
      } finally {
        ragMock.retrieveCitedPageChunks.mockReset().mockResolvedValue([]);
      }
      return (domainMock.recordTurn.mock.calls.at(-1) as unknown as unknown[])[2] as { answerText: string; answerStatus: string };
    };
    const whenRetrieved = await saved([table, procedure, prohibition], []);
    expect(whenRetrieved.answerText).not.toContain("Check the input fuses");
    if (/restart/.test(question)) expect(whenRetrieved.answerText).not.toMatch(/^I can't verify/);
    expect(await saved([table, procedure], [prohibition])).toEqual(whenRetrieved);
    // Control on the same question: an unrelated recovered warning changes nothing.
    const plain = await saved([table, procedure], []);
    expect(plain.answerText).toContain("Check the input fuses");
    expect(await saved([table, procedure], [{ ...table, content: "Do not touch the heatsink while it is hot." }])).toEqual(plain);
  });

  it("streams the F004 procedure step when the same page's other chunk negates something else (#6430 F1 control)", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check the input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    retrievalReports(null, [table, { ...table, content: "F004 troubleshooting\nCheck the input fuses." },
      { ...table, content: "Do not touch the heatsink while it is hot." }]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", (stream) => {
      expect(stream).toContain("Check the input fuses");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Check the input fuses"),
    }));
  });

  it("withholds a shortened F004 step whose full printed wording the same page prohibits (#6430 R2 F1)", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check the input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    const procedure = { ...table, content: "F004 troubleshooting\nCheck the input fuses." };
    const prohibition = { ...table, content: "Do not check the input fuses." };
    for (const page of [[procedure, prohibition], [prohibition, procedure]]) {
      vi.clearAllMocks();
      retrievalReports(null, [table, ...page]);
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check fuses [1].", (stream) => {
        expect(stream).not.toContain("Check fuses");
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerText: expect.stringContaining("Check fuses"),
      }));
    }
    // Control: a prohibition of another action on the fuses leaves the shortened step standing.
    vi.clearAllMocks();
    retrievalReports(null, [table, procedure, { ...table, content: "Do not replace the fuses with a higher rating." }]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check fuses [1].", (stream) => {
      expect(stream).toContain("Check fuses");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Check fuses"),
    }));
  });

  it("binds rows of a fault table stored one row per chunk through the notebook POST (#6430 R2 F2)", async () => {
    const rows = [
      "F003 | Power Loss | Check the input fuses.",
      "F004 | UnderVoltage | Monitor incoming AC line voltage.",
      "F005 | OverVoltage | Extend deceleration time.",
    ].map((content, order) => ({ ...OWN, sourcePage: 2, tableModels: null, content, pageChunkOrder: order }));
    for (const chunks of [rows, [rows[1], rows[2], rows[0]]]) {
      vi.clearAllMocks();
      retrievalReports(null, chunks);
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", (stream) => {
        expect(stream).not.toContain("Check the input fuses");
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerText: expect.stringContaining("Check the input fuses"),
      }));
      const prompt = JSON.stringify(ragMock.buildManualUserContent.mock.calls);
      expect(prompt).toContain("Monitor incoming AC line voltage");
      expect(prompt).not.toMatch(/input fuses|deceleration/);
    }
    // Control: the F004 row's own step streams, saves and keeps its page citation.
    vi.clearAllMocks();
    retrievalReports(null, rows);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Monitor incoming AC line voltage [1].", (stream) => {
      expect(stream).toContain("Monitor incoming AC line voltage");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Monitor incoming AC line voltage"),
      evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
    }));
  });

  it("withholds the selected row's own F004 step that a same-page chunk restricts (#6430 R3 F1)", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Replace the line reactor.",
      "F004 UnderVoltage Check the input fuses.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    const restriction = { ...table, content: "Do not check the input fuses while the drive is powered." };
    for (const chunks of [[table, restriction], [restriction, table]]) {
      vi.clearAllMocks();
      retrievalReports(null, chunks);
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", (stream) => {
        expect(stream).not.toContain("Check the input fuses");
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerText: expect.stringContaining("Check the input fuses"),
      }));
      // The restriction reached generation, so the model could qualify the step.
      expect(JSON.stringify(ragMock.buildManualUserContent.mock.calls)).toContain("Do not check the input fuses while the drive is powered");
    }
    // Control: the answer stating the page's prohibition streams and saves with its citation.
    vi.clearAllMocks();
    retrievalReports(null, [table, restriction]);
    const answer = "Do not check the input fuses while the drive is powered [1].";
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", answer, (stream) => {
      expect(stream).toContain("Do not check the input fuses while the drive is powered");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Do not check the input fuses while the drive is powered"),
      evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
    }));
  });

  it("withholds the selected row's own F004 step without its same-page precondition (#6430 R4 F1)", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Replace the line reactor.",
      "F004 UnderVoltage Check the input fuses.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    const precondition = { ...table, content: "Check the input fuses only after isolating power." };
    for (const chunks of [[table, precondition], [precondition, table]]) {
      vi.clearAllMocks();
      retrievalReports(null, chunks);
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", (stream) => {
        expect(stream).not.toContain("Check the input fuses");
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerText: expect.stringContaining("Check the input fuses"),
      }));
      // The condition reached generation, so the model could keep it.
      expect(JSON.stringify(ragMock.buildManualUserContent.mock.calls)).toContain("Check the input fuses only after isolating power");
    }
    // Control: the step that keeps the condition streams and saves with its citation.
    vi.clearAllMocks();
    retrievalReports(null, [precondition, table]);
    const answer = "Check the input fuses only after isolating power [1].";
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", answer, (stream) => {
      expect(stream).toContain("Check the input fuses only after isolating power");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Check the input fuses only after isolating power"),
      evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
    }));
  });

  it("withholds an advice-phrased F004 step without its same-page precondition, semantic check off (#6430 R5 F1)", async () => {
    vi.stubEnv("NOTEBOOK_SEMANTIC_CHECK", "0");
    try {
      expect(semanticCheckEnabled()).toBe(false);
      const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
        "F003 Power Loss Replace the line reactor.",
        "F004 UnderVoltage Check the input fuses.",
        "F005 OverVoltage Extend deceleration time.",
      ].join("\n") };
      const precondition = { ...table, content: "Check the input fuses only after isolating power." };
      for (const chunks of [[table, precondition], [precondition, table]]) {
        vi.clearAllMocks();
        retrievalReports(null, chunks);
        const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "You should check the input fuses [1].", (stream) => {
          expect(stream).not.toContain("check the input fuses");
        });
        expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
        expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
          answerText: expect.stringContaining("check the input fuses"),
        }));
      }
      // Control: the same advice that keeps the condition streams and saves with its citation.
      vi.clearAllMocks();
      retrievalReports(null, [precondition, table]);
      const answer = "You should check the input fuses only after isolating power [1].";
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", answer, (stream) => {
        expect(stream).toContain("check the input fuses only after isolating power");
      });
      expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerStatus: "answered",
        answerText: expect.stringContaining("check the input fuses only after isolating power"),
        evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
      }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("withholds a reworded F004 step that leaves out or reverses its same-page restriction, semantic check off (#6430 R6)", async () => {
    vi.stubEnv("NOTEBOOK_SEMANTIC_CHECK", "0");
    try {
      expect(semanticCheckEnabled()).toBe(false);
      const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
        "F003 Power Loss Replace the line reactor.",
        "F004 UnderVoltage Check the input fuses.",
        "F005 OverVoltage Extend deceleration time.",
      ].join("\n") };
      const precondition = { ...table, content: "Check the input fuses only after isolating power." };
      for (const draft of ["The input fuses should be checked [1].", "Inspect the input fuses [1].",
        "Check the input fuses before isolating power [1].", "Check the input fuses; you do not need to isolate power [1]."]) {
        for (const chunks of [[table, precondition], [precondition, table]]) {
          vi.clearAllMocks();
          retrievalReports(null, chunks);
          const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", draft, (stream) => {
            expect(stream, draft).not.toContain("input fuses");
          });
          expect(attrs["mira.answer_gate.reason"], draft).toBe("unsupported-specificity:diagnostic-row");
          expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
            answerText: expect.stringContaining("input fuses"),
          }));
        }
      }
      // Control: the passive wording that keeps the printed condition streams and saves with its citation.
      vi.clearAllMocks();
      retrievalReports(null, [precondition, table]);
      const answer = "The input fuses should be checked only after isolating power [1].";
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", answer, (stream) => {
        expect(stream).toContain("input fuses should be checked only after isolating power");
      });
      expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerStatus: "answered",
        answerText: expect.stringContaining("input fuses should be checked only after isolating power"),
        evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
      }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("withholds a quoted prerequisite followed by an uncited step that reverses it, semantic check off (#6430 R6 F1)", async () => {
    vi.stubEnv("NOTEBOOK_SEMANTIC_CHECK", "0");
    try {
      expect(semanticCheckEnabled()).toBe(false);
      const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
        "F003 Power Loss Replace the line reactor.",
        "F004 UnderVoltage Check the input fuses.",
        "F005 OverVoltage Extend deceleration time.",
      ].join("\n") };
      const precondition = { ...table, content: "Check the input fuses only after isolating power." };
      const quoted = "Check the input fuses only after isolating power [1].";
      for (const chunks of [[table, precondition], [precondition, table]]) {
        vi.clearAllMocks();
        retrievalReports(null, chunks);
        const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?",
          `${quoted} The input fuses should be checked before power is isolated.`, (stream) => {
            expect(stream).not.toContain("input fuses");
          });
        expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
        expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
          answerText: expect.stringContaining("input fuses"),
        }));
      }
      // Control: the qualified sentence by itself streams and saves with its citation.
      vi.clearAllMocks();
      retrievalReports(null, [table, precondition]);
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", quoted, (stream) => {
        expect(stream).toContain("Check the input fuses only after isolating power");
      });
      expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerStatus: "answered",
        answerText: expect.stringContaining("Check the input fuses only after isolating power"),
        evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
      }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never puts a later LED table's row under an earlier table's header (#6430 R7 F1)", async () => {
    const mk = (content: string, order: number) => ({ ...OWN, sourcePage: 2, tableModels: null, content, pageChunkOrder: order });
    const chunks = [mk("RUN | ERR | Description\nOn | Flashing | Configuration fault.\nOn | Off | Normal operation.", 0),
      mk("RUN | CH0 | Description", 1), mk("Steady | Flashing | Network traffic.", 2)];
    for (const order of [chunks, [chunks[2], chunks[0], chunks[1]]]) {
      vi.clearAllMocks();
      retrievalReports(null, order);
      const attrs = await gateAttrs("SCY ERR blinking, what does it mean?", "This indicates network traffic [1].", (stream) => {
        expect(stream).not.toMatch(/network traffic/i);
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
      expect(JSON.stringify(domainMock.recordTurn.mock.calls)).not.toMatch(/network traffic/i);
      const prompt = JSON.stringify(ragMock.buildManualUserContent.mock.calls);
      expect(prompt).toContain("RUN | ERR | Description\\nOn | Flashing | Configuration fault.");
      expect(prompt).not.toMatch(/network traffic|normal operation/i);
    }
    // Control: the ERR table's own row streams and saves with its citation.
    vi.clearAllMocks();
    retrievalReports(null, chunks);
    const attrs = await gateAttrs("SCY ERR blinking, what does it mean?", "This indicates a configuration fault [1].", (stream) => {
      expect(stream).toContain("configuration fault");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("configuration fault"),
      evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
    }));
  });

  it("gives no LED row stored apart from its header to generation, and withholds its meaning (#6430 R7 F1)", async () => {
    const chunks = [
      "RUN | ERR | CH0 | Comments",
      "On | On | (1) | Serious fault on built-in channel.",
      "On | Flashing | Off | Configuration fault.",
    ].map((content, order) => ({ ...OWN, sourcePage: 2, tableModels: null, content, pageChunkOrder: order }));
    for (const order of [chunks, [chunks[2], chunks[0], chunks[1]]]) {
      for (const answer of ["This indicates a serious fault [1].", "This indicates a configuration fault [1]."]) {
        vi.clearAllMocks();
        retrievalReports(null, order);
        const attrs = await gateAttrs("SCY ERR blinking, what does it mean?", answer, (stream) => {
          expect(stream).not.toMatch(/serious fault|configuration fault/i);
        });
        // No row is left as evidence, so the turn ends as "no evidence" before any draft is judged.
        expect(attrs["mira.answer_gate.reason"]).toBe("gate_g_no_evidence");
        expect(JSON.stringify(domainMock.recordTurn.mock.calls)).not.toMatch(/serious fault|configuration fault/i);
        expect(JSON.stringify(ragMock.buildManualUserContent.mock.calls)).not.toMatch(/serious fault|configuration fault/i);
      }
    }
  });

  it("withholds a split CH0 row with a blank leading RUN cell from ERR evidence, while keeping CH0 control (#6430 R8 F1)", async () => {
    const mk = (content: string, order: number) => ({ ...OWN, sourcePage: 2, tableModels: null, content, pageChunkOrder: order });
    const chunks = [
      mk("RUN | ERR | Description", 0),
      mk("RUN | CH0 | Description", 1),
      mk("| | Flashing | Network traffic. |", 2),
    ];
    for (const order of [chunks, [chunks[2], chunks[0], chunks[1]]]) {
      vi.clearAllMocks();
      retrievalReports(null, order);
      const attrs = await gateAttrs("SCY ERR blinking, what does it mean?", "This indicates network traffic [1].", (stream) => {
        expect(stream).not.toMatch(/network traffic/i);
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("gate_g_no_evidence");
      expect(JSON.stringify(domainMock.recordTurn.mock.calls)).not.toMatch(/network traffic/i);
      expect(JSON.stringify(ragMock.buildManualUserContent.mock.calls)).not.toMatch(/network traffic/i);
    }
    // Control: the same blank-cell row printed under its own CH0 header in one chunk supports CH0 blinking.
    vi.clearAllMocks();
    retrievalReports(null, [mk("RUN | CH0 | Description\n| | Flashing | Network traffic. |", 0)]);
    const attrs = await gateAttrs("SCY CH0 blinking, what does it mean?", "This indicates network traffic [1].", (stream) => {
      expect(stream).toMatch(/network traffic/i);
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(attrs["mira.answer_gate.reason"]).not.toBe("gate_g_no_evidence");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringMatching(/network traffic/i),
      evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
    }));
  });

  it("streams and persists a verbatim prohibition with internal 'must'/'only', and withholds dropped qualifiers (#6430 R8 F2)", async () => {
    vi.stubEnv("MIRA_EXACT_ANSWER_VERIFY", "1");
    try {
      const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
        "F003 Power Loss Replace the line reactor.",
        "F004 UnderVoltage Check the input fuses.",
        "F005 OverVoltage Extend deceleration time.",
      ].join("\n") };
      const prohibition = {
        ...table,
        content: "WARNING: Never check the input fuses unless the technician who must authorize the work is present.",
      };
      const verbatim = "Never check the input fuses unless the technician who must authorize the work is present [1].";
      const dropped = "Never check the input fuses unless the technician who authorizes the work is present [1].";
      const changed = "Never check the input fuses unless the technician who may authorize the work is present [1].";

      vi.clearAllMocks();
      retrievalReports(null, [table, prohibition]);
      const okAttrs = await gateAttrs("PowerFlex 525 F004, what should I check?", verbatim, (stream) => {
        expect(stream).toContain("technician who must authorize the work is present");
      });
      expect(okAttrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerStatus: "answered",
        answerText: expect.stringContaining("technician who must authorize the work is present"),
        evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
      }));

      for (const altered of [dropped, changed]) {
        vi.clearAllMocks();
        retrievalReports(null, [table, prohibition]);
        const heldAttrs = await gateAttrs("PowerFlex 525 F004, what should I check?", altered, (stream) => {
          expect(stream).not.toContain("authorize");
        });
        expect(heldAttrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
        expect(JSON.stringify(domainMock.recordTurn.mock.calls)).not.toContain("authorize");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("withholds a stray LED row with a blank lamp cell from the prompt, the stream and the saved turn (#6430 R8 F1)", async () => {
    const mk = (content: string, order: number) => ({ ...OWN, sourcePage: 2, tableModels: null, content, pageChunkOrder: order });
    const chunks = [mk("RUN | ERR | Description", 0), mk("RUN | CH0 | Description", 1), mk("| | Flashing | Network traffic. |", 2)];
    for (const order of [chunks, [chunks[2], chunks[0], chunks[1]]]) {
      vi.clearAllMocks();
      retrievalReports(null, order);
      const attrs = await gateAttrs("SCY ERR blinking, what does it mean?", "This indicates network traffic [1].", (stream) => {
        expect(stream).not.toMatch(/network traffic/i);
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("gate_g_no_evidence");
      expect(JSON.stringify(domainMock.recordTurn.mock.calls)).not.toMatch(/network traffic/i);
      expect(JSON.stringify(ragMock.buildManualUserContent.mock.calls)).not.toMatch(/network traffic/i);
    }
    // Control: the same blank-cell row under its own CH0 header answers a flashing CH0 question.
    vi.clearAllMocks();
    retrievalReports(null, [mk("RUN | CH0 | Description\n| | Flashing | Network traffic. |\n| On | Off | Idle. |", 0)]);
    const attrs = await gateAttrs("SCY CH0 flashing, what does it mean?", "This indicates network traffic [1].", (stream) => {
      expect(stream).toContain("network traffic");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("network traffic"),
      evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
    }));
  });

  it("streams and saves a prohibition quoted with its internal qualifier, and withholds it changed or dropped (#6430 R8 F2)", async () => {
    vi.stubEnv("NOTEBOOK_SEMANTIC_CHECK", "0");
    try {
      const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
        "F003 Power Loss Replace the line reactor.",
        "F004 UnderVoltage Check the input fuses.",
        "F005 OverVoltage Extend deceleration time.",
      ].join("\n") };
      const rule = { ...table, content: "Never check the input fuses unless the technician who must authorize the work is present." };
      vi.clearAllMocks();
      retrievalReports(null, [table, rule]);
      const quoted = "Never check the input fuses unless the technician who must authorize the work is present";
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", `${quoted} [1].`, (stream) => {
        expect(stream).toContain(quoted);
      });
      expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerStatus: "answered",
        answerText: expect.stringContaining(quoted),
      }));
      for (const changed of ["Never check the input fuses unless the technician who may authorize the work is present [1].",
        "Never check the input fuses unless the technician who authorizes the work is present [1]."]) {
        vi.clearAllMocks();
        retrievalReports(null, [table, rule]);
        const held = await gateAttrs("PowerFlex 525 F004, what should I check?", changed, (stream) => {
          expect(stream).not.toContain("input fuses");
        });
        expect(held["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
        expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
          answerText: expect.stringContaining("input fuses"),
        }));
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gives generation no row of a CH0-only table or of a split dash-row table on an ERR question (#6430 R9 F1)", async () => {
    const mk = (content: string, order: number) => ({ ...OWN, sourcePage: 2, tableModels: null, content, pageChunkOrder: order });
    const cases: [ReturnType<typeof mk>[], string, RegExp][] = [
      [[mk("RUN | CH0 | Description\nOn | Flashing | Network traffic.\nOn | Off | Idle.", 0)], "This indicates network traffic [1].", /network traffic/i],
      [[mk("RUN ERR Description", 0), mk("- Flashing Configuration fault.", 1), mk("- On Serious fault.", 2)], "This indicates a serious fault [1].", /serious fault/i],
    ];
    for (const [chunks, draft, wrong] of cases) {
      vi.clearAllMocks();
      retrievalReports(null, chunks);
      await gateAttrs("SCY ERR blinking, what does it mean?", draft, (stream) => {
        expect(stream).not.toMatch(wrong);
      });
      expect(JSON.stringify(domainMock.recordTurn.mock.calls)).not.toMatch(wrong);
      expect(JSON.stringify(ragMock.buildManualUserContent.mock.calls)).not.toMatch(wrong);
    }
    // Control: the dash-row table whole, in one chunk, answers the question.
    vi.clearAllMocks();
    retrievalReports(null, [mk("RUN ERR Description\n- Flashing Configuration fault.\n- On Serious fault.", 0)]);
    await gateAttrs("SCY ERR blinking, what does it mean?", "This indicates a configuration fault [1].", (stream) => {
      expect(stream).toContain("configuration fault");
    });
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered", answerText: expect.stringContaining("configuration fault"),
    }));
  });

  it("withholds a generic-word step under a same-page warning, and an exception extended from another warning (#6430 R9 F2, F3)", async () => {
    vi.stubEnv("NOTEBOOK_SEMANTIC_CHECK", "0");
    try {
      const mk = (content: string) => ({ ...OWN, sourcePage: 2, tableModels: null, content });
      const question = "PowerFlex 525 F004, what should I check?";
      const run = async (chunks: ReturnType<typeof mk>[], draft: string, withheld: string | null, shown: string | null) => {
        vi.clearAllMocks();
        retrievalReports(null, chunks);
        const attrs = await gateAttrs(question, draft, (stream) => {
          if (withheld) expect(stream, draft).not.toContain(withheld);
          if (shown) expect(stream, draft).toContain(shown);
        });
        if (withheld) {
          expect(attrs["mira.answer_gate.reason"], draft).toBe("unsupported-specificity:diagnostic-row");
          expect(JSON.stringify(domainMock.recordTurn.mock.calls), draft).not.toContain(withheld);
        } else {
          expect(attrs["mira.answer_gate.reason"], draft).not.toBe("unsupported-specificity:diagnostic-row");
          expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
            answerStatus: "answered", answerText: expect.stringContaining(shown ?? ""),
          }));
        }
      };
      const voltage = [mk("F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check output voltage.\nF005 OverVoltage Extend deceleration time."),
        mk("WARNING: Do not check output voltage while the drive is energized.")];
      for (const draft of ["Check output voltage [1].", "The output voltage should be checked [1].", "Measure the output voltage [1]."]) {
        await run(voltage, draft, "output voltage", null);
      }
      await run(voltage, "Do not check output voltage while the drive is energized [1].", null, "Do not check output voltage while the drive is energized");
      const first = "Do not check the input fuses unless the drive is isolated or locked out";
      const second = "Never check the input fuses while powered";
      const fuses = [mk("F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Extend deceleration time."),
        mk(`${first}.\n${second}.`)];
      await run(fuses, `${first} [1]. ${second} [1].`, null, second);
      await run(fuses, `${first} or powered [1]. ${second} [1].`, "input fuses", null);
      await run(fuses, `${first} [1]. ${second} or isolated [1].`, "input fuses", null);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("withholds a shortened F004 step whose prohibition wraps across PDF lines (#6430 R3 F2)", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check the input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    const procedure = { ...table, content: "F004 troubleshooting\nCheck the input fuses." };
    const prohibition = { ...table, content: "Do not check the input\nfuses." };
    for (const page of [[procedure, prohibition], [prohibition, procedure]]) {
      vi.clearAllMocks();
      retrievalReports(null, [table, ...page]);
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check fuses [1].", (stream) => {
        expect(stream).not.toContain("Check fuses");
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerText: expect.stringContaining("Check fuses"),
      }));
    }
    // Control: a finished sentence before the line break keeps its negation to itself.
    vi.clearAllMocks();
    retrievalReports(null, [table, procedure, { ...table, content: "Do not reset the drive.\nCheck the input fuses." }]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check fuses [1].", (stream) => {
      expect(stream).toContain("Check fuses");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Check fuses"),
    }));
  });

  it("binds unpunctuated flat fault rows stored one row per chunk through the notebook POST (#6430 R3 F3)", async () => {
    const rows = [
      "F003 Power Loss Check the input fuses",
      "F004 UnderVoltage Monitor incoming AC line voltage",
      "F005 OverVoltage Extend deceleration time",
    ].map((content, order) => ({ ...OWN, sourcePage: 2, tableModels: null, content, pageChunkOrder: order }));
    for (const chunks of [rows, [rows[1], rows[2], rows[0]]]) {
      vi.clearAllMocks();
      retrievalReports(null, chunks);
      const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", (stream) => {
        expect(stream).not.toContain("Check the input fuses");
      });
      expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
      expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
        answerText: expect.stringContaining("Check the input fuses"),
      }));
      const prompt = JSON.stringify(ragMock.buildManualUserContent.mock.calls);
      expect(prompt).toContain("Monitor incoming AC line voltage");
      expect(prompt).not.toMatch(/input fuses|deceleration/);
    }
    // Control: the F004 row's own step streams, saves and keeps its page citation.
    vi.clearAllMocks();
    retrievalReports(null, [rows[1], rows[2], rows[0]]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Monitor incoming AC line voltage [1].", (stream) => {
      expect(stream).toContain("Monitor incoming AC line voltage");
    });
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Monitor incoming AC line voltage"),
      evidence: expect.arrayContaining([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 2 })]),
    }));
  });

  it("withholds the F003 step when no F004 procedure prints it (R6 F14 control)", async () => {
    retrievalReports(null, [{ ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check the input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") }]);
    const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", (stream) => {
      expect(stream).not.toContain("Check the input fuses");
    });
    expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
  });

  it("sends a selected diagnostic page's separate warning to generation and validation", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    const warning = "Wait for the stored charge to dissipate before servicing.";
    retrievalReports(null, [
      table,
      { ...table, content: [
        "WARNING: Wait for the stored charge to dissipate",
        "before servicing.",
        "F003 Power Loss Check input fuses.",
        "Other unscoped topic.",
      ].join("\n") },
    ]);
    await gateAttrs("PowerFlex 525 F004, what should I check?", "Monitor incoming AC line voltage [1].");
    const prompt = JSON.stringify(ragMock.buildManualUserContent.mock.calls);
    expect(prompt).toContain(warning);
    expect(prompt).not.toMatch(/input fuses|Other unscoped topic/);
    const checks = vi.mocked(validateAnswer).mock.calls.flatMap(([input]) => input.groundedSources ?? []);
    expect(checks.some((text) => text.includes(warning))).toBe(true);
    expect(checks.join("\n")).not.toMatch(/input fuses|Other unscoped topic/);
  });

  it.each([
    ["PowerFlex 525 F004, what should I check?", [
      "F003 Power Loss Check input fuses.",
      "F004(1) UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n"), "F004 indicates undervoltage. Monitor incoming AC line voltage and check input fuses [1].", "input fuses"],
    ["SCY ERR blinking, what does it mean?", [
      "RUN | ERR | CH0 | Comments",
      "On | On | (1) | Serious fault on built-in channel.",
      "On | Flashing | Off | Configuration fault.",
    ].join("\n"), "The ERR LED is solid and indicates a serious fault [1].", "Serious fault"],
    ["SCY RUN on and ERR blinking, what does it mean?", [
      "RUN | ERR | CH0 | Comments",
      "On | On | (1) | Serious fault on built-in channel.",
      "On | Flashing | Off | Configuration fault.",
    ].join("\n"), "This indicates a serious fault [1].", "Serious fault"],
    ["What does fault 0x1400 mean?", [
      "0x1300 Converter alarm. Inspect converter.",
      "0x1400 Motor timeout. Inspect motor temperature.",
      "0x14A0 Network fault. Check fieldbus wiring.",
      "0x1500 Sensor fault. Inspect encoder.",
    ].join("\n"), "0x1400 means motor timeout. Check fieldbus wiring [1].", "fieldbus wiring"],
  ])("keeps the neighboring row out of the prompt and streamed answer for %s", async (question, content, answer, neighbor) => {
    retrievalReports(null, [{ ...OWN, content, sourcePage: 2, tableModels: null }]);
    const wrongRow = new RegExp(neighbor, "i");
    const attrs = await gateAttrs(question, answer, (stream) => expect(stream).not.toMatch(wrongRow));
    expect(attrs["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");
    expect(JSON.stringify(ragMock.buildManualUserContent.mock.calls)).not.toMatch(wrongRow);
    const saved = JSON.stringify(domainMock.recordTurn.mock.calls);
    expect(saved).not.toMatch(wrongRow);
    expect(saved).not.toContain('"kind":"citation"');
  });

  it("withholds a lamp meaning printed on one page and cited to another, semantic check off (#6430 R10 F1)", async () => {
    vi.stubEnv("NOTEBOOK_SEMANTIC_CHECK", "0");
    try {
      expect(semanticCheckEnabled()).toBe(false);
      const mk = (content: string, page: number) => ({ ...OWN, sourcePage: page, tableModels: null, content, pageChunkOrder: 0 });
      const bus = mk("RUN | ERR | Description\nOn | Flashing | Communication fault on bus.", 2);
      const net = mk("RUN | ERR | Description\nOn | Flashing | Communication timeout on network.", 3);
      const ask = "SCY ERR blinking, what does it mean?";
      for (const [answer, held] of [
        ["This indicates a communication timeout on network [1].", /timeout on network/i],
        ["This indicates a communication fault on bus [2].", /fault on bus/i],
      ] as const) {
        vi.clearAllMocks();
        retrievalReports(null, [bus, net]);
        const attrs = await gateAttrs(ask, answer, (stream) => expect(stream).not.toMatch(held));
        expect(attrs["mira.answer_gate.reason"], answer).toBe("unsupported-specificity:diagnostic-row");
        expect(JSON.stringify(domainMock.recordTurn.mock.calls), answer).not.toMatch(held);
      }
      // Control: each meaning under the page that prints it is served and saved with that page.
      for (const [answer, kept, page] of [
        ["This indicates a communication fault on bus [1].", "communication fault on bus", 2],
        ["This indicates a communication timeout on network [2].", "communication timeout on network", 3],
      ] as const) {
        vi.clearAllMocks();
        retrievalReports(null, [bus, net]);
        const attrs = await gateAttrs(ask, answer, (stream) => expect(stream).toContain(kept));
        expect(attrs["mira.answer_gate.reason"], answer).not.toBe("unsupported-specificity:diagnostic-row");
        expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
          answerStatus: "answered",
          answerText: expect.stringContaining(kept),
          evidence: expect.arrayContaining([expect.objectContaining({ docId: DOC_A, page })]),
        }));
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("binds a lamp meaning to one row with its distinguishing states (#6430 R11 F1)", async () => {
    vi.stubEnv("NOTEBOOK_SEMANTIC_CHECK", "0");
    try {
      expect(semanticCheckEnabled()).toBe(false);
      const table = { ...OWN, sourcePage: 2, tableModels: null, pageChunkOrder: 0, content: [
        "RUN | ERR | Description",
        "On | Flashing | Communication fault on bus.",
        "Off | Flashing | Communication timeout on network.",
      ].join("\n") };
      const ask = "SCY ERR blinking, what does it mean?";
      for (const [answer, meaning] of [
        ["This indicates a communication timeout on bus [1].", "timeout on bus"],
        ["This indicates a communication timeout on network [1].", "timeout on network"],
        ["RUN is on and ERR is flashing, indicating a communication timeout on network [1].", "timeout on network"],
        ["RUN is off and ERR is flashing, indicating a communication timeout on bus [1].", "timeout on bus"],
      ]) {
        vi.clearAllMocks();
        retrievalReports(null, [table]);
        const attrs = await gateAttrs(ask, answer, (stream) => expect(stream, answer).not.toContain(meaning));
        expect(attrs["mira.answer_gate.reason"], answer).toBe("unsupported-specificity:diagnostic-row");
        expect(JSON.stringify(domainMock.recordTurn.mock.calls), answer).not.toContain(meaning);
      }
      for (const [answer, meaning] of [
        ["RUN is on and ERR is flashing, indicating a communication fault on bus [1].", "fault on bus"],
        ["RUN is off and ERR is flashing, indicating a communication timeout on network [1].", "timeout on network"],
      ]) {
        vi.clearAllMocks();
        retrievalReports(null, [table]);
        const attrs = await gateAttrs(ask, answer, (stream) => expect(stream, answer).toContain(meaning));
        expect(attrs["mira.answer_gate.reason"], answer).not.toBe("unsupported-specificity:diagnostic-row");
        expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
          answerStatus: "answered",
          answerText: expect.stringContaining(meaning),
          evidence: expect.arrayContaining([expect.objectContaining({ docId: DOC_A, page: 2 })]),
        }));
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["restored", "restored or isolated"])("withholds a prerequisite that gains an alternative from the selected row (%s), semantic check off (#6430 R11 F2)", async (powerState) => {
    vi.stubEnv("NOTEBOOK_SEMANTIC_CHECK", "0");
    try {
      expect(semanticCheckEnabled()).toBe(false);
      const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
        "F003 Power Loss Check the input fuses.",
        `F004 UnderVoltage Check the output voltage with power ${powerState}.`,
        "F005 OverVoltage Extend deceleration time.",
      ].join("\n") };
      const rule = { ...table, content: "Check the output voltage only after isolating power." };
      const ask = "PowerFlex 525 F004, what should I check?";
      for (const answer of [
        "Check the output voltage only after isolating power or with power restored [1].",
        "Check the output voltage only after isolating power and with power restored [1].",
        "Check the output voltage with power restored or only after isolating power [1].",
        "Either with power restored, or only after isolating power, check the output voltage [1].",
      ]) {
        vi.clearAllMocks();
        retrievalReports(null, [table, rule]);
        const attrs = await gateAttrs(ask, answer, (stream) => expect(stream, answer).not.toMatch(/power restored/i));
        expect(attrs["mira.answer_gate.reason"], answer).toBe("unsupported-specificity:diagnostic-row");
        expect(JSON.stringify(domainMock.recordTurn.mock.calls), answer).not.toMatch(/power restored/i);
      }
      // Control: the rule as printed, bare or attributed, is served and saved.
      for (const answer of [
        "Check the output voltage only after isolating power [1].",
        "The manual states: check the output voltage only after isolating power [1].",
        "After isolating power, check the output voltage [1].",
      ]) {
        vi.clearAllMocks();
        retrievalReports(null, [table, rule]);
        const attrs = await gateAttrs(ask, answer, (stream) => expect(stream, answer).toMatch(/isolating power/i));
        expect(attrs["mira.answer_gate.reason"], answer).not.toBe("unsupported-specificity:diagnostic-row");
        expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({ answerStatus: "answered" }));
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the real cited-page read brings the applicable warning to the row check, whichever is stored first (#6430 R11 F3)", async () => {
    const table = { ...OWN, sourcePage: 2, tableModels: null, content: [
      "F003 Power Loss Check the input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n") };
    const procedure = { ...table, content: "F004 troubleshooting\nCheck the input fuses." };
    const actualRag = await vi.importActual<typeof import("@/lib/manual-rag")>("@/lib/manual-rag");
    const stored = (n: number, content: string) => ({
      id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, doc_id: table.docId, source_url: table.sourceUrl, page: 2,
      page_chunk_order: String(n + 10), content,
    });
    type Stored = ReturnType<typeof stored>;
    const db = (rows: Stored[], fail = false) => ({
      query: vi.fn(async (sql: string, params: unknown[]) => {
        if (/SET LOCAL/.test(sql)) return { rows: [] };
        if (fail) throw new Error("canceling statement due to statement timeout");
        const pattern = new RegExp(String(params[4]), "i");
        return { rows: rows.filter((r) => pattern.test(r.content)) };
      }),
    });
    const run = async (rows: Stored[], check: (stream: string) => void, fail = false) => {
      vi.clearAllMocks();
      retrievalReports(null, [table, procedure]);
      const client = db(rows, fail);
      ragMock.retrieveCitedPageChunks.mockImplementationOnce((async (_c: unknown, tenant: string, pages: never, opts: never) =>
        actualRag.retrieveCitedPageChunks(client as never, tenant, pages, opts)) as never);
      try {
        const attrs = await gateAttrs("PowerFlex 525 F004, what should I check?", "Check the input fuses [1].", check);
        // Precondition: the real reader ran its page query (or was made to fail on it).
        expect(client.query.mock.calls.some(([sql]) => /content ~\* /.test(sql))).toBe(true);
        return attrs;
      } finally {
        ragMock.retrieveCitedPageChunks.mockReset().mockResolvedValue([]);
      }
    };
    const unrelated = "WARNING: Do not touch the heatsink while it is hot.";
    const withheld = (stream: string) => expect(stream).not.toContain("Check the input fuses");
    for (const applicable of [
      "WARNING: Do not check the input fuses.",
      "Never check the input fuses.",
      "Check the input fuses only once the drive is isolated.",
      "Check the input fuses only\nonce the drive is isolated.",
    ]) {
      for (const rows of [[stored(1, unrelated), stored(2, applicable)], [stored(1, applicable), stored(2, unrelated)]]) {
        const attrs = await run(rows, withheld);
        expect(attrs["mira.answer_gate.reason"], `${applicable} / ${rows[0].content}`).toBe("unsupported-specificity:diagnostic-row");
        expect(domainMock.recordTurn).not.toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
          answerText: expect.stringContaining("Check the input fuses"),
        }));
      }
    }
    // A read that fails leaves the step unverified: held, not served.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = await run([stored(1, unrelated)], withheld, true);
    expect(failed["mira.answer_gate.reason"]).toBe("unsupported-specificity:diagnostic-row");

    // Control: two warnings about something else, read to the end, leave the answer as it was.
    const ok = await run([stored(1, unrelated), stored(2, "WARNING: Do not block the cooling vents.")], (stream) => {
      expect(stream).toContain("Check the input fuses");
    });
    expect(ok["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("Check the input fuses"),
    }));
  });

  it("serves a lamp meaning printed as a prose sentence that names the lamp and state (#6430 R10 F4)", async () => {
    const mk = (content: string) => ({ ...OWN, sourcePage: 2, tableModels: null, content, pageChunkOrder: 0 });
    const ask = "SCY ERR blinking, what does it mean?";
    vi.clearAllMocks();
    retrievalReports(null, [mk("Status indicators\nThe ERR lamp flashes when the bus is down.\nThe RUN lamp is on during normal operation.")]);
    const attrs = await gateAttrs(ask, "The ERR lamp flashes when the bus is down [1].", (stream) => expect(stream).toContain("bus is down"));
    expect(attrs["mira.answer_gate.reason"]).not.toBe("unsupported-specificity:diagnostic-row");
    expect(domainMock.recordTurn).toHaveBeenCalledWith(TENANT_A, NB, expect.objectContaining({
      answerStatus: "answered",
      answerText: expect.stringContaining("bus is down"),
      evidence: expect.arrayContaining([expect.objectContaining({ docId: DOC_A, page: 2 })]),
    }));
    // Controls: a headerless table fragment, a sentence about another lamp, and a negated one stay withheld.
    for (const [content, answer, held] of [
      ["Status indicators\nOn | Flashing | Network traffic.", "This indicates network traffic [1].", /network traffic/i],
      ["Status indicators\nThe COM lamp flashes when the bus is down.", "The ERR lamp flashes when the bus is down [1].", /bus is down/i],
      ["Status indicators\nThe ERR lamp does not flash when the bus is down.", "The ERR lamp flashes when the bus is down [1].", /bus is down/i],
      ["Status indicators\nThe ERR lamp flashing does not mean the bus is down.", "The ERR lamp flashing means the bus is down [1].", /bus is down/i],
      ["Status indicators\nState | ERR flashing | Network traffic.", "This indicates network traffic [1].", /network traffic/i],
    ] as const) {
      vi.clearAllMocks();
      retrievalReports(null, [mk(content)]);
      await gateAttrs(ask, answer, (stream) => expect(stream, content).not.toMatch(held));
      expect(JSON.stringify(domainMock.recordTurn.mock.calls), content).not.toMatch(held);
    }
  });
});
