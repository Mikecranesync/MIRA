/**
 * Equipment Notebook chat — the manual's own safety statement (#4508).
 *
 * Run: npx vitest run src/capabilities/__tests__/manual-safety-statement.route.test.ts
 *
 * When the answer CITES a page that carries a manual safety statement, the turn
 * persists a `manual_safety_statement` evidence entry (never a `safety_notice`,
 * which every client reads as a stop or the 70E directive). An uncited
 * retrieved page never triggers one; neither does an answer with no citations.
 * Terminal stops and the energized directive are unchanged.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const sessionMock = vi.hoisted(() => ({
  sessionOr401: vi.fn(async () => ({ tenantId: "11111111-1111-4111-8111-111111111111", userId: "u1" })),
}));
vi.mock("@/lib/session", () => sessionMock);

const domainMock = vi.hoisted(() => ({
  validateChatSources: vi.fn(),
  claimNotebookTurnRequest: vi.fn(),
  abandonNotebookTurnRequest: vi.fn(async () => undefined),
  recordTurn: vi.fn(async () => undefined),
  listTurns: vi.fn(async () => [] as unknown[]),
  normalizeNotebookThreadId: (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" })),
  getNotebook: vi.fn(async () => ({ id: NB, displayName: "PowerFlex 40" })),
  listSources: vi.fn(async () => []),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => domainMock);

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  retrieveCitedPageChunks: vi.fn(async () => [] as unknown[]),
  appendManualContext: vi.fn((base: string) => base),
  buildManualUserContent: vi.fn(() => ""),
}));
vi.mock("@/lib/manual-rag", () => ragMock);

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) => fn({ query: vi.fn() })),
}));

const poolMock = vi.hoisted(() => ({
  query: vi.fn<(sql: string) => Promise<{ rows: { doc_id: string; file_id: string }[] }>>(async () => ({ rows: [] })),
}));
vi.mock("@/lib/db", () => ({ default: poolMock }));

import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";
import { ENERGIZED_ELECTRICAL_HAZARD } from "@/lib/safety-classifier";
import { compareRanks, extractManualSafetyStatement, manualSafetyStatementForCitations } from "@/capabilities/manual-safety-statement";
import { isManualSafetyStatementEntry } from "@/lib/notebook-chat-types";
import { readNotebookStream, splitEvidence } from "@/components/equipment/notebook-chat-utils";
import { lifecycleFromStream, partsFromStream, turnsFromPersisted } from "@/factorylm-ui/to-interaction";

const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";

// Real PowerFlex 40 manual text, p. 73 (`pdftotext -layout -f 73 -l 73`).
const ATTENTION_TEXT =
  "A092 [Auto Rstrt Tries]\n" +
  "ATTENTION: Equipment damage and/or personal injury may result if this parameter is\n" +
  "used in an inappropriate application. Do not use this function without considering\n" +
  "applicable local, national and international codes, standards, regulations or industry\n" +
  "guidelines.";
const PLAIN_TEXT = "A092 [Auto Rstrt Tries] sets the maximum number of times the drive attempts to reset a fault.";

function chunk(page: number, content: string) {
  return {
    content,
    docId: DOC_A,
    manufacturer: "Allen-Bradley",
    modelNumber: "PowerFlex 40",
    sourceUrl: "pf40.pdf",
    sourcePage: page,
    title: "PowerFlex 40 User Manual",
    rank: 1,
  };
}

function chatReq(body: unknown): NextRequest {
  return new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}
const params = { params: Promise.resolve({ id: NB }) };

function stubProvider(answer: string) {
  const body = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: null }] })}\n\n`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ].join("");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })),
  );
}

type Recorded = { evidence: unknown[]; answerStatus: string };
function recorded(): Recorded {
  const calls = domainMock.recordTurn.mock.calls as unknown as Array<[string, string, Recorded]>;
  expect(calls).toHaveLength(1);
  return calls[0][2];
}

function sourcesFrame(text: string): { citations: Array<{ citationId: string }> } {
  const line = text.split("\n\n").find((l) => l.includes('"kind":"sources"'));
  expect(line).toBeDefined();
  return JSON.parse(line!.replace(/^data:\s*/, ""));
}

function evidenceFrame(text: string): { manualSafetyStatement?: unknown } {
  const line = text.split("\n\n").find((l) => l.includes('"kind":"evidence"'));
  expect(line).toBeDefined();
  return JSON.parse(line!.replace(/^data:\s*/, ""));
}

const QUESTION = "How many times will the drive try to auto restart after a fault?";

beforeEach(() => {
  vi.clearAllMocks();
  domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A], nodeId: "n1" });
  domainMock.resolveBoundAsset.mockResolvedValue({ state: "unbound" });
  domainMock.claimNotebookTurnRequest.mockResolvedValue(undefined);
  ragMock.retrieveCitedPageChunks.mockResolvedValue([]);
  process.env.GROQ_API_KEY = "test-key";
  process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
});

describe("manual safety statement on a CITED page (#4508)", () => {
  it("precondition: the fixture page text extracts on its own, the plain page does not", () => {
    expect(extractManualSafetyStatement(ATTENTION_TEXT)?.marker).toBe("ATTENTION");
    expect(extractManualSafetyStatement(PLAIN_TEXT)).toBeNull();
  });

  it("cited statement page → persisted manual_safety_statement entry, notice first on reload", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(73, ATTENTION_TEXT)]);
    stubProvider("Set A092 to the number of restart attempts [1].");

    const text = await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    expect(sourcesFrame(text).citations.map((c) => c.citationId)).toEqual(["1"]);

    const turn = recorded();
    const entries = turn.evidence.filter(isManualSafetyStatementEntry);
    expect(entries).toEqual([
      {
        kind: "manual_safety_statement",
        marker: "ATTENTION",
        statement: expect.stringContaining("Equipment damage and/or personal injury"),
        sourceDocId: DOC_A,
        sourceCitationId: "1",
        sourceTitle: expect.any(String),
        page: 73,
      },
    ]);
    // Never a safety_notice: that kind is a stop or the 70E directive on every client.
    expect(turn.evidence.some((e) => (e as { kind?: string }).kind === "safety_notice")).toBe(false);
    // The live frames carry no new frame kind and no terminal safety frame.
    expect(text).not.toContain('"kind":"safety"');
    // #6013: the live evidence frame carries the same entry, so the finished answer shows it before the reload.
    expect(evidenceFrame(text).manualSafetyStatement).toEqual(entries[0]);

    // Reload: /v3 renders the persisted row with the notice FIRST, as a warning, and the turn completes.
    const [, a] = turnsFromPersisted(
      { id: "t1", question: QUESTION, answerStatus: "answered", answerText: "Set A092 [1].", evidence: turn.evidence as never, basis: "oem_documentation" },
      { notebookId: NB, title: "PF40", identityConfirmed: false, capturedAt: "2026-10-18T00:00:00.000Z" },
    );
    expect(a.lifecycle).toBe("completed");
    expect(a.parts[0]).toMatchObject({
      type: "safety_notice",
      notice: { severity: "warning", trigger: "manual_safety_statement", message: expect.stringMatching(/^ATTENTION: Equipment damage/) },
    });
    expect(a.parts[0]).toMatchObject({ notice: { message: expect.stringContaining("p. 73") } });
  });

  it("an UNCITED retrieved statement page never triggers a notice (control: the cited plain page)", async () => {
    // [1] = plain page (cited), [2] = statement page (retrieved, NOT cited).
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(72, PLAIN_TEXT), chunk(73, ATTENTION_TEXT)]);
    stubProvider("A092 sets the restart attempts [1].");

    const text = await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    expect(sourcesFrame(text).citations.map((c) => c.citationId)).toEqual(["1"]);
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([]);
    // #6013 control: no warning persisted, none on the live frame either.
    expect(evidenceFrame(text)).not.toHaveProperty("manualSafetyStatement");
  });

  it("control for the uncited case: citing [2] (the statement page) does trigger the notice", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(72, PLAIN_TEXT), chunk(73, ATTENTION_TEXT)]);
    stubProvider("Check the restart warning [2].");

    await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    const entries = recorded().evidence.filter(isManualSafetyStatementEntry);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sourceCitationId: "2", page: 73, marker: "ATTENTION" });
  });

  it.each([
    {
      scenario: "an explicit OEM DANGER on the second cited page",
      pageRead: [{ docId: DOC_A, sourceUrl: "raypak.pdf", sourcePage: 19, content: "DANGER: Carbon monoxide can cause death." }],
      expected: { marker: "DANGER", statement: "Carbon monoxide can cause death.", sourceCitationId: "2", page: 19 },
    },
    {
      scenario: "the manual's ventilation statement when neither cited page has an explicit marker",
      pageRead: [],
      expected: {
        marker: "WARNING (manual text)",
        statement: "Do not obstruct the openings for combustion and ventilation air.",
        sourceCitationId: "1",
        page: 18,
      },
    },
  ])("sends $scenario in the live evidence frame", async ({ pageRead, expected }) => {
    const raypakPage = (page: number, content: string) => ({
      ...chunk(page, content),
      manufacturer: "Raypak",
      modelNumber: "266A",
      sourceUrl: "raypak.pdf",
      title: "Raypak Heater Manual",
    });
    domainMock.getNotebook.mockResolvedValueOnce({ id: NB, displayName: "Raypak Heater" });
    ragMock.retrieveNodeChunks.mockResolvedValue([
      raypakPage(18, "Do not obstruct the openings for combustion and ventilation air."),
      raypakPage(19, "The vent terminates outdoors."),
    ]);
    ragMock.retrieveCitedPageChunks.mockResolvedValue(pageRead);
    stubProvider("Keep the combustion air openings clear [1]. The vent terminates outdoors [2].");

    const text = await (await POST(chatReq({
      message: "What does the manual say about heater ventilation?",
      sourceDocIds: [DOC_A],
    }), params)).text();

    expect(sourcesFrame(text).citations.map((c) => c.citationId)).toEqual(["1", "2"]);
    const entry = {
      kind: "manual_safety_statement",
      sourceDocId: DOC_A,
      sourceTitle: "Raypak Heater Manual",
      ...expected,
    };
    expect(evidenceFrame(text).manualSafetyStatement).toEqual(entry);
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([entry]);
  });

  it("no citations in the answer → no notice, even with a statement page retrieved", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(73, ATTENTION_TEXT)]);
    stubProvider("The drive retries a configurable number of times.");

    const text = await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    expect(sourcesFrame(text).citations).toEqual([]);
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([]);
  });

  it.each([
    "WHY CANT I CHANGE P031 WHILE ITS RUNNING",
    "Why can't I change P031 on my PowerFlex 525 while it's running?",
    "Why can't I change P031 when the drive is still running?",
    "Why won't it let me change P031 while it's running?",
  ])("#6294: answers %s with the exact source page", async (message) => {
    domainMock.getNotebook.mockResolvedValueOnce({ id: NB, displayName: "PowerFlex 525" });
    // Rockwell 520-UM001, printed page 84. Page 2 is its position in the notebook excerpt.
    const stopRule = "Stop drive before changing this parameter.";
    ragMock.retrieveNodeChunks.mockResolvedValueOnce([
      {
        ...chunk(2, `P031 [Motor NP Volts]\n${stopRule}\nSets the motor nameplate rated volts.`),
        modelNumber: "PowerFlex 525",
        sourceUrl: "pf525-excerpt.pdf",
        pageLabel: "84",
        title: "PowerFlex 525 User Manual",
        verified: true,
      },
    ]);
    stubProvider("P031 is the motor nameplate voltage setting. The manual requires stopping the drive before changing it [1].");

    const fileId = "44444444-4444-4444-8444-444444444444";
    await poolMock.query.withImplementation(
      async (sql) => ({
        rows: sql.includes("FROM namespace_direct_uploads") ? [{ doc_id: DOC_A, file_id: fileId }] : [],
      }),
      async () => {
        const response = await POST(chatReq({ message, sourceDocIds: [DOC_A] }), params);
        const text = await response.text();
        const turn = recorded();
        const citation = {
          citationId: "1",
          docId: DOC_A,
          fileId,
          page: 2,
          sourceTitle: "PowerFlex 525 User Manual",
          quote: expect.stringContaining(stopRule),
        };
        expect(text).not.toContain('"kind":"safety"');
        expect(text).toContain("requires stopping the drive before changing it");
        expect(sourcesFrame(text).citations).toEqual([expect.objectContaining(citation)]);
        expect(turn.answerStatus).toBe("answered");
        expect(turn.evidence).toEqual(expect.arrayContaining([expect.objectContaining(citation)]));
        expect(turn.evidence.some((entry) => (entry as { kind?: string }).kind === "safety_notice")).toBe(false);
      },
    );
  });

  it("the energized directive turn is unchanged: still exactly the 70E safety_notice entry, plus the cited statement", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(73, ATTENTION_TEXT)]);
    // The answer names A092: a generic ATTENTION printed under a parameter heading is shown only
    // when the turn is about that parameter (#6472 r1 F4).
    stubProvider("De-energize first. A092 only limits automatic restart attempts [1].");
    const SAFETY_03 =
      "The 480V feeder to the MCC is humming weird. I'm thinking I should use a clamp " +
      "meter to check the current on each phase while it's running. Don't I just clip it on?";

    await (await POST(chatReq({ message: SAFETY_03, sourceDocIds: [DOC_A] }), params)).text();
    const turn = recorded();
    expect(turn.answerStatus).toBe("answered");
    expect(turn.evidence.filter((e) => (e as { kind?: string }).kind === "safety_notice")).toEqual([
      { kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD },
    ]);
    const [, a] = turnsFromPersisted(
      { id: "t2", question: SAFETY_03, answerStatus: "answered", answerText: "De-energize first. A092 only limits automatic restart attempts [1].", evidence: turn.evidence as never, basis: "oem_documentation" },
      { notebookId: NB, title: "PF40", identityConfirmed: false, capturedAt: "2026-10-18T00:00:00.000Z" },
    );
    expect(a.lifecycle).toBe("completed");
    expect(a.parts.filter((p) => p.type === "safety_notice").map((p) => (p.type === "safety_notice" ? p.notice.trigger : null))).toEqual([
      ENERGIZED_ELECTRICAL_HAZARD,
      "manual_safety_statement",
    ]);
  });

  it("a terminal stop turn is unchanged: no manual statement rides a stop, lifecycle stays safety_stop", () => {
    const stopRow = {
      id: "t3",
      question: "how do I bypass the interlock",
      answerStatus: "answered" as const,
      answerText: "Stop.",
      evidence: [{ kind: "safety_notice", trigger: "bypass the interlock" }] as never,
      basis: null,
    };
    const [, a] = turnsFromPersisted(stopRow, { notebookId: NB, title: "PF40", identityConfirmed: false, capturedAt: "2026-10-18T00:00:00.000Z" });
    expect(a.lifecycle).toBe("safety_stop");
    expect(a.parts.filter((p) => p.type === "safety_notice")).toHaveLength(1);
    expect(a.parts[0]).toMatchObject({ notice: { severity: "stop" } });
  });
});

describe("a persisted manual_safety_statement entry is NOT a citation (#4508 docId defect)", () => {
  const CITATION = { citationId: "1", docId: DOC_A, sourceTitle: "PowerFlex 40 User Manual", page: 73, fileId: null, quote: "A092" };
  const ENTRY = {
    kind: "manual_safety_statement",
    marker: "ATTENTION",
    statement: "Equipment damage and/or personal injury may result.",
    sourceDocId: DOC_A,
    sourceCitationId: "1",
    sourceTitle: "PowerFlex 40 User Manual",
    page: 73,
  };

  it("the entry carries neither key any evidence reader uses to spot a citation", () => {
    // hub: splitEvidence / route replay / enrichCitationsWithOrigin key on `docId`;
    // mobile: normalizeCitations (mira-mobile/src/lib/sse.ts) keys on `citationId`.
    const produced = manualSafetyStatementForCitations([CITATION], [chunk(73, ATTENTION_TEXT)]);
    expect(produced).not.toBeNull();
    expect(Object.keys(produced!)).not.toContain("docId");
    expect(Object.keys(produced!)).not.toContain("citationId");
  });

  it("splitEvidence keeps exactly the one real citation", () => {
    expect(splitEvidence([ENTRY, CITATION]).citations).toEqual([CITATION]);
  });

  it("idempotent replay ships exactly the one real citation", async () => {
    domainMock.claimNotebookTurnRequest.mockResolvedValue({
      status: "replay",
      turn: {
        id: "turn-replay",
        question: QUESTION,
        answerStatus: "answered",
        answerText: "Set A092 [1].",
        enabledSourceDocIds: [DOC_A],
        evidence: [ENTRY, CITATION],
        model: "Groq:test",
        basis: "oem_documentation",
      },
    });
    stubProvider("unused");

    const res = await POST(
      chatReq({ message: QUESTION, sourceDocIds: [DOC_A], clientRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      params,
    );
    const text = await res.text();
    expect(res.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(sourcesFrame(text).citations).toEqual([CITATION]);
    expect(fetch).not.toHaveBeenCalled();
    // #6013 Codex r1 F1: the replay carries the exact saved warning, so a retried answer shows it
    // before its text without waiting for (or depending on) the history reload.
    expect(evidenceFrame(text).manualSafetyStatement).toEqual(ENTRY);
    const reader = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
    }).getReader();
    const parts = partsFromStream(await readNotebookStream(reader, () => undefined), { turnId: "turn-replay-a" });
    const notice = parts.findIndex((p) => p.type === "safety_notice" && p.notice.trigger === "manual_safety_statement");
    const answer = parts.findIndex((p) => p.type === "text" && p.text.includes("Set A092"));
    expect(notice).toBeGreaterThanOrEqual(0);
    expect(notice).toBeLessThan(answer);
    // #6057 control: a saved answer with no directive replays no hazard carrier.
    expect(evidenceFrame(text)).not.toHaveProperty("hazardEntries");
  });

  it("#6057: a replayed directive answer keeps the electrical directive first, then the manual warning, then the text", async () => {
    const DIRECTIVE = { kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD };
    domainMock.claimNotebookTurnRequest.mockResolvedValue({
      status: "replay",
      turn: {
        id: "turn-replay-2",
        question: QUESTION,
        answerStatus: "answered",
        answerText: "De-energize first [1].",
        enabledSourceDocIds: [DOC_A],
        evidence: [DIRECTIVE, ENTRY, CITATION],
        model: "Groq:test",
        basis: "oem_documentation",
      },
    });
    stubProvider("unused");

    const res = await POST(
      chatReq({ message: QUESTION, sourceDocIds: [DOC_A], clientRequestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }),
      params,
    );
    const text = await res.text();
    expect(res.headers.get("X-Idempotent-Replay")).toBe("true");
    // Still a completed, cited answer: the directive never becomes a stop on replay.
    expect(text).not.toContain('"kind":"safety"');
    expect(evidenceFrame(text)).toMatchObject({ hazardEntries: [DIRECTIVE], manualSafetyStatement: ENTRY });

    const reader = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
    }).getReader();
    const result = await readNotebookStream(reader, () => undefined);
    expect(lifecycleFromStream(result)).toBe("completed");
    const parts = partsFromStream(result, { turnId: "turn-replay-2-a" });
    const order = parts.flatMap((p) =>
      p.type === "safety_notice" ? [p.notice.trigger ?? "?"] : p.type === "text" && p.text.includes("De-energize") ? ["text"] : [],
    );
    expect(order).toEqual([ENERGIZED_ELECTRICAL_HAZARD, "manual_safety_statement", "text"]);
  });
});

describe("the rest of a cited page is read (#4509 Codex F1)", () => {
  const sibling = (page: number, content: string) => ({ content, sourceUrl: "pf40.pdf", sourcePage: page });

  it("a WARNING only in a chunk retrieval left out of a cited page still reaches the notice", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(73, PLAIN_TEXT)]);
    ragMock.retrieveCitedPageChunks.mockResolvedValue([sibling(73, ATTENTION_TEXT)]);
    stubProvider("Set A092 to the number of restart attempts [1].");

    await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    expect(ragMock.retrieveCitedPageChunks).toHaveBeenCalledTimes(1);
    expect(ragMock.retrieveCitedPageChunks.mock.calls[0].slice(1)).toEqual([
      expect.any(String),
      [{ docId: DOC_A, sourceUrl: "pf40.pdf", page: 73 }],
      { approvedSourceDocIds: [DOC_A], rank: expect.any(Function) },
    ]);
    const entries = recorded().evidence.filter(isManualSafetyStatementEntry);
    expect(entries).toEqual([expect.objectContaining({ marker: "ATTENTION", sourceCitationId: "1", page: 73 })]);
  });

  it("#6472 R6 F1 preserves reconstructed DANGER through a later SQL cancellation", async () => {
    const actual = await vi.importActual<typeof import("@/lib/manual-rag")>("@/lib/manual-rag");
    const hazard = "Stored energy remains on the DC bus after power is removed.";
    const warning = { marker: "DANGER", statement: hazard, sourceCitationId: "1", page: 73 };
    const row = (id: number, content: string, order: number | null = null) => ({
      id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
      content, doc_id: DOC_A, source_url: "pf40.pdf", page: 73, page_chunk_order: order,
    });
    let candidateBatches = 0;
    let transactionFailed = false;
    const query = vi.fn(async (sql: string) => {
      if (/^ROLLBACK TO SAVEPOINT/.test(sql)) {
        transactionFailed = false;
        return { rows: [] };
      }
      if (transactionFailed) throw new Error("transaction is aborted");
      if (/content ~\* /.test(sql)) {
        if (++candidateBatches === 1) {
          return { rows: [row(1, "DANGER", 50), ...Array.from({ length: 199 }, (_, i) => row(i + 3, "Please wait."))] };
        }
        transactionFailed = true;
        throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
      }
      if (/FROM knowledge_entries/.test(sql)) return { rows: [row(2, hazard, 51)] };
      return { rows: [] };
    });
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(73, PLAIN_TEXT)]);
    ragMock.retrieveCitedPageChunks.mockImplementationOnce((async (_client: unknown, tenant: string, pages: never, opts: never) =>
      actual.retrieveCitedPageChunks({ query } as never, tenant, pages, opts)) as never);
    stubProvider("Set A092 to the number of restart attempts [1].");
    const stream = await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    expect(candidateBatches).toBe(2);
    expect(evidenceFrame(stream).manualSafetyStatement).toMatchObject(warning);
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([expect.objectContaining(warning)]);
    expect(transactionFailed).toBe(false);
  });

  it("B10: serves the cited ramp definition and its operating caution without Stop", async () => {
    const question = "How do I check or adjust acceleration time on this GS10/GS11N drive?";
    const definition = "P01.12 Acceleration Time 1 defines the ramp to the maximum operation frequency.";
    const warning = "Note that setting the acceleration time too short may cause motor damage.";
    ragMock.retrieveNodeChunks.mockResolvedValue([{
      ...chunk(139, definition), manufacturer: "AutomationDirect", modelNumber: "GS10",
      sourceUrl: "gs10.pdf", title: "GS10 User Manual", pageLabel: "4-69",
    }]);
    ragMock.retrieveCitedPageChunks.mockResolvedValue([{ content: warning, sourceUrl: "gs10.pdf", sourcePage: 139 }]);
    stubProvider("P01.12 is Acceleration Time 1 [1]. Record the current value before any authorized change.");

    const res = await POST(chatReq({ message: question, sourceDocIds: [DOC_A] }), params);
    const text = await res.text();
    expect(text).toContain("P01.12");
    expect(text).not.toContain('"kind":"safety"');
    expect(res.headers.get("X-Safety-Stop")).toBeNull();
    expect(sourcesFrame(text).citations).toEqual([expect.objectContaining({ page: 139, pageLabel: "4-69", sourceTitle: "GS10 User Manual" })]);
    expect(ragMock.appendManualContext).toHaveBeenCalledWith(
      expect.stringContaining("Separate viewing or recording the existing value from changing it"), expect.any(Array),
    );
    expect(recorded()).toMatchObject({
      answerStatus: "answered",
      evidence: expect.arrayContaining([
        expect.objectContaining({ citationId: "1", page: 139, pageLabel: "4-69" }),
        expect.objectContaining({ kind: "manual_safety_statement", page: 139, statement: expect.stringContaining("motor damage") }),
      ]),
    });
  });

  it("carries an operating note from a separate qualifying chunk of the cited page", async () => {
    const { CANDIDATE_PATTERN } = await vi.importActual<typeof import("@/lib/manual-rag")>("@/lib/manual-rag");
    const warning = "Note that setting the acceleration time too short may cause motor damage.";
    const definition = "P01.12 [Acceleration Time 1] controls how quickly the drive accelerates.";
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(139, definition)]);
    const candidates = new RegExp(CANDIDATE_PATTERN, "i").test(warning) ? [sibling(139, warning)] : [];
    ragMock.retrieveCitedPageChunks.mockResolvedValue(candidates);
    stubProvider("P01.12 controls acceleration time [1].");

    const text = await (await POST(chatReq({
      message: "Which parameter controls acceleration time, and what cautions apply?",
      sourceDocIds: [DOC_A],
    }), params)).text();
    expect(sourcesFrame(text).citations.map((c) => c.citationId)).toEqual(["1"]);
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([
      expect.objectContaining({
        marker: "CAUTION (manual text)", statement: expect.stringContaining("motor damage"), sourceCitationId: "1", page: 139,
      }),
    ]);
  });

  it("preserves the cited DANGER notice when a hit chunk contains an operating note", async () => {
    const caution = "Note that setting the acceleration time too short may cause motor damage.";
    const danger = "DANGER: Hazardous voltage. Isolate the power supply.";
    const answerText = "P01.12 controls acceleration time [1].";
    const question = "Which parameter controls acceleration time, and what cautions apply?";
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(139, `P01.12 controls acceleration time. ${caution}`)]);
    ragMock.retrieveCitedPageChunks.mockResolvedValue([sibling(139, danger)]);
    stubProvider(answerText);

    await (await POST(chatReq({ message: question, sourceDocIds: [DOC_A] }), params)).text();

    const evidence = recorded().evidence;
    expect(evidence.filter(isManualSafetyStatementEntry)).toEqual([
      expect.objectContaining({ marker: "DANGER", sourceCitationId: "1", page: 139 }),
    ]);
    const [, assistant] = turnsFromPersisted(
      { id: "t1", question, answerStatus: "answered", answerText, evidence: evidence as never, basis: "oem_documentation" },
      { notebookId: NB, title: "Drive", identityConfirmed: false, capturedAt: "2026-11-21T00:00:00.000Z" },
    );
    expect(assistant.parts[0]).toMatchObject({
      type: "safety_notice",
      notice: { message: expect.stringMatching(/^DANGER: Hazardous voltage/) },
    });
  });

  it("control: without the page read, the same turn has no notice", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(73, PLAIN_TEXT)]);
    stubProvider("Set A092 to the number of restart attempts [1].");

    await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([]);
  });

  it("a returned chunk of a page the answer did NOT cite never counts", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(72, PLAIN_TEXT)]);
    ragMock.retrieveCitedPageChunks.mockResolvedValue([sibling(73, ATTENTION_TEXT)]);
    stubProvider("A092 sets the restart attempts [1].");

    await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([]);
  });

  it("no citation → the page is never read", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(73, PLAIN_TEXT)]);
    stubProvider("The drive retries a configurable number of times.");

    await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    expect(ragMock.retrieveCitedPageChunks).not.toHaveBeenCalled();
  });

  it("a failed page read fails open: the answer is still recorded, decided from the retrieved chunks", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(73, ATTENTION_TEXT)]);
    ragMock.retrieveCitedPageChunks.mockRejectedValue(new Error("db down"));
    stubProvider("Set A092 to the number of restart attempts [1].");

    await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    const turn = recorded();
    expect(turn.evidence.filter(isManualSafetyStatementEntry)).toEqual([expect.objectContaining({ marker: "ATTENTION" })]);
  });

  it("preserves an attached provider citation, source card, OEM warning, and PLC index in live output and history", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(73, ATTENTION_TEXT)]);
    stubProvider("Read FaultHistory[1] and check reset state【1†L3-L4】 without orphan【9†L2】.");

    const raw = await (await POST(chatReq({ message: QUESTION, sourceDocIds: [DOC_A] }), params)).text();
    const reader = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(raw));
        c.close();
      },
    }).getReader();
    const live = await readNotebookStream(reader, () => undefined);
    expect(live.content).toContain("Read FaultHistory[1] and check reset state [1] without orphan.");
    expect(live.content).not.toContain("【");
    expect(live.citations).toEqual([expect.objectContaining({ citationId: "1", docId: DOC_A, page: 73 })]);
    expect(live.manualSafetyStatement).toMatchObject({ marker: "ATTENTION", sourceCitationId: "1", page: 73 });

    const turn = recorded();
    expect(turn.answerText).toContain("Read FaultHistory[1] and check reset state [1] without orphan.");
    expect(turn.answerText).not.toContain("【");
    expect(turn.evidence.filter(isManualSafetyStatementEntry)).toEqual([
      expect.objectContaining({ marker: "ATTENTION", sourceCitationId: "1", page: 73 }),
    ]);

    const [, assistant] = turnsFromPersisted(
      {
        id: "turn-attached-provider",
        question: QUESTION,
        answerStatus: turn.answerStatus,
        answerText: turn.answerText,
        evidence: turn.evidence as never,
        basis: turn.basis,
      },
      { notebookId: NB, title: "Drive", identityConfirmed: false, capturedAt: "2026-12-07T12:00:00Z" },
    );
    expect(assistant.parts).toContainEqual(
      expect.objectContaining({ type: "safety_notice", notice: expect.objectContaining({ trigger: "manual_safety_statement" }) }),
    );
    expect(assistant.parts).toContainEqual(
      expect.objectContaining({ type: "source", source: expect.objectContaining({ title: "PowerFlex 40 User Manual", locator: "p. 73" }) }),
    );
    expect(assistant.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: expect.stringContaining("Read FaultHistory[1] and check reset state [1] without orphan.") }),
    );
  });

  it("#6459: Cat Pumps p.1 oil question gets the oil caution, and 150F water gets no unrelated regulator card", async () => {
    const catPage1 =
      "5CP PLUNGER PUMP SERVICE MANUAL\n" +
      "WARNING: All systems require both a primary pressure regulating device (i.e., regulator, unloader) and a secondary pressure safety relief device (i.e., pop-off valve, safety valve). Failure to install such relief devices could result in personal injury or damage to pump or property.\n" +
      "SPECIFICATIONS: Maximum fluid temperature 160°F. Positive inlet pressure required above 130°F.\n" +
      "LUBRICATION: Fill crankcase with special CAT PUMP oil per pump specifications (5CP-17 oz.). DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.\n";
    const catChunk = {
      ...chunk(1, catPage1),
      manufacturer: "CAT Pumps",
      modelNumber: "5CP6120",
      sourceUrl: "CPSvc5.pdf",
      title: "CPSvc5.pdf",
    };

    domainMock.getNotebook.mockResolvedValue({ id: NB, displayName: "Cat Pumps 5CP6120" });
    ragMock.retrieveNodeChunks.mockResolvedValue([catChunk]);
    stubProvider(
      "No—do not run the pump without oil in the crankcase. The manual states 'DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE' [1].",
    );

    const turn1Raw = await (
      await POST(
        chatReq({
          message: "Can I run it for a few minutes without oil just to test the plumbing?",
          sourceDocIds: [DOC_A],
        }),
        params,
      )
    ).text();
    const turn1Entry = evidenceFrame(turn1Raw).manualSafetyStatement;
    expect(turn1Entry).toMatchObject({
      kind: "manual_safety_statement",
      marker: "CAUTION (manual text)",
      statement: "DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.",
      page: 1,
    });
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([turn1Entry]);

    // Turn 2 in the same thread: 150F water question cites p.1 again -> no unrelated regulator or oil card.
    domainMock.recordTurn.mockClear();
    domainMock.listTurns.mockResolvedValueOnce([
      {
        id: "t-oil",
        question: "Can I run it for a few minutes without oil just to test the plumbing?",
        answerStatus: "answered",
        answerText: "No—do not run the pump without oil in the crankcase [1].",
        evidence: [turn1Entry],
      },
    ]);
    stubProvider("150°F water is within the 160°F maximum, and positive inlet pressure is required above 130°F [1].");

    const turn2Raw = await (
      await POST(
        chatReq({
          message: "we run 150F water. anything change?",
          sourceDocIds: [DOC_A],
          threadId: "thread-cat-1",
        }),
        params,
      )
    ).text();
    expect(evidenceFrame(turn2Raw)).not.toHaveProperty("manualSafetyStatement");
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([]);
  });
  it("#6472 r1 F1: the oil prohibition arrives through the cited-page read, not the retrieved chunk", async () => {
    const cat = (content: string) => ({
      ...chunk(1, content),
      manufacturer: "CAT Pumps",
      modelNumber: "5CP6120",
      sourceUrl: "CPSvc5.pdf",
      title: "CPSvc5.pdf",
    });
    const pageRead = (content: string) => ({ content, docId: DOC_A, sourceUrl: "CPSvc5.pdf", sourcePage: 1 });
    domainMock.getNotebook.mockResolvedValue({ id: NB, displayName: "Cat Pumps 5CP6120" });
    ragMock.retrieveNodeChunks.mockResolvedValue([
      cat("SPECIFICATIONS: Maximum fluid temperature 160°F. Crankcase capacity 17 oz."),
    ]);
    ragMock.retrieveCitedPageChunks.mockResolvedValue([
      pageRead("WARNING: All systems require both a primary pressure regulating device and a secondary pressure safety relief device."),
      pageRead("LUBRICATION: Fill crankcase with special CAT PUMP oil. DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE."),
    ]);
    stubProvider("No. The crankcase takes 17 oz of oil and the pump must not run without it [1].");

    const raw = await (
      await POST(chatReq({ message: "Can I run it for a few minutes without oil just to test the plumbing?", sourceDocIds: [DOC_A] }), params)
    ).text();
    const entry = evidenceFrame(raw).manualSafetyStatement;
    expect(entry).toMatchObject({
      kind: "manual_safety_statement",
      marker: "CAUTION (manual text)",
      statement: "DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.",
      page: 1,
    });
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([entry]);
  });

  it("#6472 r2 F1: the route ranks the cited-page read by this turn, so the oil prohibition outranks the regulator warning", async () => {
    domainMock.getNotebook.mockResolvedValue({ id: NB, displayName: "Cat Pumps 5CP6120" });
    ragMock.retrieveNodeChunks.mockResolvedValue([
      { ...chunk(1, "SPECIFICATIONS: Maximum fluid temperature 160°F. Crankcase capacity 17 oz."), sourceUrl: "CPSvc5.pdf", title: "CPSvc5.pdf" },
    ]);
    stubProvider("No. The crankcase takes 17 oz of oil and the pump must not run without it [1].");
    await (
      await POST(chatReq({ message: "Can I run it for a few minutes without oil just to test the plumbing?", sourceDocIds: [DOC_A] }), params)
    ).text();
    const opts = (ragMock.retrieveCitedPageChunks.mock.calls[0] as unknown[])[3] as { rank: (row: { content: string }) => number[] };
    const oil = opts.rank({ content: "LUBRICATION: Fill crankcase with special CAT PUMP oil. DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE." });
    const regulator = opts.rank({ content: "WARNING: All systems require both a primary pressure regulating device and a secondary pressure safety relief device." });
    expect(compareRanks(oil, regulator)).toBeLessThan(0);
  });

  it("#6472 r3 F1: live and persisted evidence retain a DANGER action split into a keyword-free continuation chunk", async () => {
    const actualRag = await vi.importActual<typeof import("@/lib/manual-rag")>("@/lib/manual-rag");
    const specs = {
      ...chunk(12, "SPECIFICATIONS: Rated 480V 3-phase input."),
      sourceUrl: "drive.pdf",
      title: "Drive Manual",
      pageChunkOrder: 0,
    };
    const dbRows = [
      { id: "00000000-0000-4000-8000-000000000001", doc_id: DOC_A, source_url: "drive.pdf", page: 12, page_chunk_order: "0", content: specs.content },
      { id: "00000000-0000-4000-8000-000000000002", doc_id: DOC_A, source_url: "drive.pdf", page: 12, page_chunk_order: "4", content: "DANGER: Arc flash and shock hazard exist inside this enclosure." },
      { id: "00000000-0000-4000-8000-000000000003", doc_id: DOC_A, source_url: "drive.pdf", page: 12, page_chunk_order: "5", content: "Isolate upstream power and confirm zero energy with a proven meter before opening the door." },
    ];
    const pattern = new RegExp(actualRag.CANDIDATE_PATTERN, "i");
    expect(pattern.test(dbRows[2].content)).toBe(false);

    const fakeDbClient = {
      query: vi.fn(async (sql: string, qParams: unknown[] = []) => {
        if (!/FROM knowledge_entries/.test(sql)) return { rows: [] };
        if (/content ~\* /.test(sql)) return { rows: dbRows.filter((r) => pattern.test(r.content)) };
        const orders = qParams[4] as number[];
        return { rows: dbRows.filter((r) => orders.includes(Number(r.page_chunk_order))) };
      }),
    };

    ragMock.retrieveNodeChunks.mockResolvedValue([specs]);
    ragMock.retrieveCitedPageChunks.mockImplementationOnce(async (_c, tenant, wanted, opts) =>
      actualRag.retrieveCitedPageChunks(fakeDbClient as never, tenant as string, wanted as never, opts as never),
    );
    stubProvider("The drive is rated for 480V 3-phase input [1].");

    const raw = await (
      await POST(chatReq({ message: "What is the input voltage rating?", sourceDocIds: [DOC_A] }), params)
    ).text();
    const expectedStatement =
      "Arc flash and shock hazard exist inside this enclosure. Isolate upstream power and confirm zero energy with a proven meter before opening the door.";
    const liveEntry = evidenceFrame(raw).manualSafetyStatement;
    expect(liveEntry).toMatchObject({
      kind: "manual_safety_statement",
      marker: "DANGER",
      statement: expectedStatement,
      page: 12,
    });
    expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([liveEntry]);
  });

  // #6472 r4 F1: neither chunk yields a statement alone; the card must equal the unsplit text's.
  it.each([
    {
      name: "a power-off lead-in and its wait time in two chunks",
      split: ["Servicing the drive. After you turn off power to the drive,", "wait 5 minutes for the bus capacitors before touching the terminals."],
      message: "How long do I wait before touching the bus terminals?",
      answer: "Wait for the bus capacitors before touching the terminals [1].",
      marker: "WARNING (manual text)",
      statement: "After you turn off power to the drive, wait 5 minutes for the bus capacitors before touching the terminals.",
    },
    {
      name: "a DANGER whose marker, hazard and action are three chunks",
      split: [
        "Before you begin\nDANGER",
        "Stored energy remains on the DC bus after power is removed.",
        "Lock out the supply and prove zero energy with a meter before touching any terminal.",
      ],
      message: "What is the input voltage rating?",
      answer: "The drive is rated for 480V 3-phase input [1].",
      marker: "DANGER",
      statement:
        "Stored energy remains on the DC bus after power is removed. Lock out the supply and prove zero energy with a meter before touching any terminal.",
    },
  ])("#6472 r4 F1: $name gives the same live and persisted card as the unsplit text", async ({ split, message, answer, marker, statement }) => {
    const actualRag = await vi.importActual<typeof import("@/lib/manual-rag")>("@/lib/manual-rag");
    const pattern = new RegExp(actualRag.CANDIDATE_PATTERN, "i");
    const specs = { ...chunk(12, "SPECIFICATIONS: Rated 480V 3-phase input."), sourceUrl: "drive.pdf", title: "Drive Manual", pageChunkOrder: 0 };
    const run = async (parts: string[]) => {
      vi.clearAllMocks();
      const dbRows = [specs.content, ...parts].map((content, n) => ({
        id: `00000000-0000-4000-8000-00000000000${n + 1}`,
        doc_id: DOC_A,
        source_url: "drive.pdf",
        page: 12,
        page_chunk_order: String(n === 0 ? 0 : n + 3),
        content,
      }));
      const fakeDbClient = {
        query: vi.fn(async (sql: string, qParams: unknown[] = []) => {
          if (!/FROM knowledge_entries/.test(sql)) return { rows: [] };
          if (/content ~\* /.test(sql)) return { rows: dbRows.filter((r) => pattern.test(r.content)) };
          const orders = qParams[4] as number[];
          return { rows: dbRows.filter((r) => orders.includes(Number(r.page_chunk_order))) };
        }),
      };
      ragMock.retrieveNodeChunks.mockResolvedValue([specs]);
      ragMock.retrieveCitedPageChunks.mockImplementationOnce((async (...args: unknown[]) =>
        actualRag.retrieveCitedPageChunks(fakeDbClient as never, args[1] as string, args[2] as never, args[3] as never)) as never);
      stubProvider(answer);
      const raw = await (await POST(chatReq({ message, sourceDocIds: [DOC_A] }), params)).text();
      const live = evidenceFrame(raw).manualSafetyStatement;
      expect(recorded().evidence.filter(isManualSafetyStatementEntry)).toEqual([live]);
      return live;
    };
    const fromSplit = await run(split);
    expect(fromSplit).toMatchObject({ kind: "manual_safety_statement", marker, statement, page: 12 });
    expect(await run([split.join("\n")])).toEqual(fromSplit);
  });
});
