/**
 * #6030 F7/F8 — one output-hygiene check for every candidate admitted to buffered release, through the notebook POST.
 *
 * Real: the notebook chat route, manual-rag's prompt/citation builders, context-selection, the
 * citation/support/claim validators, the safety-statement reader. Controlled: auth/session, the
 * notebook domain functions, retrieval (returns the chunks below), the provider (stubbed HTTP: draft,
 * judge and redraft bodies; no model is called). Synthetic text, not OEM facts.
 *
 * Run: npx vitest run src/capabilities/__tests__/output-hygiene-release.route.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetOpenAiRunBudgetForTests } from "@/capabilities/openai-run-budget";
import { ANSWER_LANGUAGE_RULE, ENGLISH_ANSWER_RULE } from "@/capabilities/answer-language";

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

import { POST, replayedErrorStatus } from "@/app/api/equipment-notebooks/[id]/chat/route";
import { partsFromStream, turnsFromPersisted, type HubNotebookMeta } from "@/factorylm-ui/to-interaction";
import { persistedTurns, readNotebookStream, type PersistedTurn } from "@/components/equipment/notebook-chat-utils";
import { OUTPUT_HYGIENE_STATUS_MESSAGE } from "@/capabilities/answer-hygiene";
const HYDRATE_META: HubNotebookMeta = { notebookId: NB, threadId: `notebook-${NB}:thread-t-1`, title: "Synthetic notebook", tenantId: TENANT, asset: null, identityConfirmed: false, capturedAt: "2026-11-27T04:00:00Z" };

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
const lastUser = (body: string): string => {
  const msgs = JSON.parse(body).messages as Array<{ role: string; content: string }>;
  return msgs[msgs.length - 1].content;
};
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


const SOURCE = "F081 is DSI Comm Loss. Type 2 requires manual reset (synthetic regression source). Inspect the hydraulic hose for wear.";
const one = chunk(DOC_A, 162, SOURCE);
const contentOf = (raw: string): string =>
  raw.split("\n").filter((l) => l.startsWith("data: ")).map((l) => { try { return JSON.parse(l.slice(6)); } catch { return {}; } }).filter((f) => f.kind === "content").map((f) => f.content ?? "").join("");
type Turn = { answerStatus: string; answerText: string | null; basis: string | null; evidence: Array<Record<string, unknown>> };
async function run(message: string, history?: unknown[]) {
  const res = await POST(req({ message, sourceDocIds: [DOC_A], ...(history ? { history } : {}) }), params);
  const raw = await res.text();
  await vi.waitFor(() => expect(domainMock.recordTurn).toHaveBeenCalledTimes(1));
  return { raw, live: contentOf(raw), turn: turn() as unknown as Turn };
}
const providerCalls = (f: ReturnType<typeof vi.fn>) => f.mock.calls.length;

describe("matching-language answers are preserved, with one ordinary provider request", () => {
  // The semantic judge is off here so "one request" measures hygiene itself: it adds no translation,
  // detector, generation or judge call of its own.
  beforeEach(() => { process.env.NOTEBOOK_SEMANTIC_CHECK = "0"; });
  it.each([
    ["Japanese", "F081 の意味は何ですか？", "F081 は通信障害です。タイプ2では手動リセットが必要です [1]。"],
    ["Arabic", "ما معنى العطل F081؟", "العطل F081 يعني فقد الاتصال. يتطلب النوع الثاني إعادة ضبط يدوية [1]."],
    ["Hindi", "F081 का अर्थ क्या है?", "F081 का अर्थ संचार हानि है। टाइप 2 के लिए मैनुअल रीसेट आवश्यक है [1]।"],
    ["Russian", "Что означает F081?", "F081 означает потерю связи. Для типа 2 требуется ручной сброс [1]."],
  ])("%s", async (_n, q, a) => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    const p = stubProvider(a);
    const r = await run(q);
    expect(r.live).toBe(a);
    expect(r.turn.answerText).toBe(a);
    expect(r.turn.answerStatus).toBe("answered");
    expect(r.turn.evidence).toEqual([expect.objectContaining({ docId: DOC_A, page: 162, citationId: "1" })]);
    expect(p.streamBodies).toHaveLength(1);
    expect((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1); // no translation/judge/extra generation
  });
});

// Native review 2 F7: the route hands the thread to the language rule, as it does to the output check.
describe("the prompt's language rule reads the thread like the output check does", () => {
  beforeEach(() => { process.env.NOTEBOOK_SEMANTIC_CHECK = "0"; });
  const systemOf = (body: string): string => {
    const msgs = JSON.parse(body).messages as Array<{ role: string; content: string }>;
    return msgs.find((m) => m.role === "system")?.content ?? "";
  };
  const jaThread = [{ role: "user", content: "F081 の意味は何ですか？" }, { role: "assistant", content: "F081 は通信障害です [1]。" }];
  it("\"F081?\" after a Japanese thread is not told to answer in English", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    const p = stubProvider("F081 は通信障害です。タイプ2では手動リセットが必要です [1]。");
    await run("F081?", jaThread);
    expect(p.streamBodies).toHaveLength(1);
    expect(systemOf(p.streamBodies[0])).toContain(ANSWER_LANGUAGE_RULE);
    expect(systemOf(p.streamBodies[0])).not.toContain(ENGLISH_ANSWER_RULE);
  });
  it("control: a clear English turn after the same thread is told English", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    const p = stubProvider("F081 is DSI Comm Loss; Type 2 requires manual reset [1].");
    await run("What does F081 mean?", jaThread);
    expect(systemOf(p.streamBodies[0])).toContain(ENGLISH_ANSWER_RULE);
  });
});

// Native review 3 F15: a manual's own corrective-action label is answer content, not drafting residue.
describe("a cited Correction: label is released; a self-edit is still withheld", () => {
  beforeEach(() => { process.env.NOTEBOOK_SEMANTIC_CHECK = "0"; });
  it("the grounded corrective-action answer is answered, streamed and cited", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    const a = "**Correction:** Inspect the hydraulic hose for wear [1].";
    stubProvider(a);
    const r = await run("How do I correct the hose fault?");
    expect(r.turn.answerStatus).toBe("answered");
    expect(r.live).toBe(a);
    expect(r.turn.answerText).toBe(a);
    expect(r.turn.evidence).toEqual([expect.objectContaining({ docId: DOC_A, page: 162, citationId: "1" })]);
  });
  it("control: a draft that announces a self-rewrite is withheld as drafting residue", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider("Correction: I was wrong above. Inspect the hydraulic hose for wear [1].");
    const r = await run("How do I correct the hose fault?");
    expect(r.turn.answerStatus).toBe("error");
    expect(r.turn.answerText).toBeNull();
    expect(r.turn.evidence).toContainEqual({ kind: "output_hygiene_failure", code: "draft_marker" });
  });
});

// Native review 4 F15: the same label inside ordinary Markdown structure (a heading, a numbered item).
describe("a Correction heading or numbered item is released through POST; a self-edit is not", () => {
  beforeEach(() => { process.env.NOTEBOOK_SEMANTIC_CHECK = "0"; });
  it.each([
    ["standalone heading, cited next line", "### Correction:\nInspect the hydraulic hose for wear [1]."],
    ["numbered corrective-action item", "1. Correction: inspect the hydraulic hose for wear [1]."],
  ])("%s: answered, streamed, saved and cited", async (_n, a) => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider(a);
    const r = await run("How do I correct the hose fault?");
    expect(r.turn.answerStatus).toBe("answered");
    expect(r.live).toBe(a);
    expect(r.turn.answerText).toBe(a);
    expect(r.turn.evidence).toEqual([expect.objectContaining({ docId: DOC_A, page: 162, citationId: "1" })]);
  });
  it("control: a heading followed by a self-edit is withheld", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider("### Correction:\nI was wrong above. Inspect the hydraulic hose for wear [1].");
    const r = await run("How do I correct the hose fault?");
    expect(r.turn.answerStatus).toBe("error");
    expect(r.turn.answerText).toBeNull();
  });
});

// #6194 (native review 5 F15): "correction:" closing an ordinary technical term is answer content. A
// line-start-only rule was tried in round 5 and reverted because it let real self-edits through, so the
// two self-edit shapes it missed are must-reject controls beside the two must-pass phrases.
describe("#6194: a cited technical '<term> correction:' phrase is released; mid-line self-edits are not", () => {
  beforeEach(() => { process.env.NOTEBOOK_SEMANTIC_CHECK = "0"; });
  // The manual itself names the techniques: the term exception needs that positive evidence (#6223 R1 F1).
  const TERMS = chunk(DOC_A, 162, `${SOURCE} Power factor correction: set the recommended value. Fault correction: inspect the cable.`);
  const withheld = (r: Awaited<ReturnType<typeof run>>) => {
    expect(r.turn.answerStatus).toBe("error");
    expect(r.turn.answerText).toBeNull();
    expect(r.live).not.toMatch(/setting B|equipment manual|10 A/);
    expect(r.turn.evidence).toContainEqual({ kind: "output_hygiene_failure", code: "draft_marker" });
  };
  it.each([
    ["power factor correction", "Power factor correction: use the recommended setting [1]."],
    ["bold fault correction label", "**Fault correction:** Inspect the cable [1]."],
  ])("%s: answered, streamed, saved and cited", async (_n, a) => {
    ragMock.retrieveNodeChunks.mockResolvedValue([TERMS] as never);
    stubProvider(a);
    const r = await run("How do I correct the hose fault?");
    expect(r.turn.answerStatus).toBe("answered");
    expect(r.live).toBe(a);
    expect(r.turn.answerText).toBe(a);
    expect(r.turn.evidence).toEqual([expect.objectContaining({ docId: DOC_A, page: 162, citationId: "1" })]);
  });
  it.each([
    ["comma self-edit", "Wait, correction: use 10 A [1]."],
    ["parenthesised self-edit", "(Correction: use 10 A) [1]."],
    // R1 F1: a term the manual never uses, and a parenthesised self-edit after a real term.
    ["term absent from the manual", "Use setting A [1]. Factual correction: use setting B [1]."],
    ["wrapped self-edit after a real term", "**Fault correction:** (I was wrong above.) Use 10 A [1]."],
    // R1 F2: a citation-shaped marker that resolves to no source of this turn.
    ["unresolved [99] with one retrieved source", "Power factor correction: check the equipment manual [99]."],
  ])("control: %s is withheld as drafting residue", async (_n, a) => {
    ragMock.retrieveNodeChunks.mockResolvedValue([TERMS] as never);
    stubProvider(a);
    withheld(await run("How do I correct the hose fault?"));
  });
  // Guard, not a red test: through POST this already held at the R1 head, because the general lane strips
  // [n] from the stream (makeGeneralBracketStripper) before hygiene runs. The hygiene-level general case
  // (no sources, no citation ids) is red in garbled-output.test.ts; this keeps the route path honest.
  it("R1 F2: a general-mode turn with no retrieved sources cannot pass on a citation-shaped [99]", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([] as never);
    const p = stubProvider("Power factor correction: check the equipment manual [99].");
    const res = await POST(req({ message: "What is power factor correction?", mode: "general" }), params);
    const raw = await res.text();
    await vi.waitFor(() => expect(domainMock.recordTurn).toHaveBeenCalledTimes(1));
    expect(p.streamBodies).toHaveLength(1); // the general answer was really drafted and judged by hygiene
    withheld({ raw, live: contentOf(raw), turn: turn() as unknown as Turn });
  });
});

// #6223 rebuild (R2): the term exception is authorised only by the page the corrective statement itself
// cites (F1/F2), and a blockquote or list number does not hide a self-edit (F3). DOC_A and DOC_B share one
// file name, so they are two citations only because the route numbers pages by document (citationSourceKey).
describe("#6223 R2: only the page the correction cites vouches for its term; Markdown hides no self-edit", () => {
  beforeEach(() => { process.env.NOTEBOOK_SEMANTIC_CHECK = "0"; });
  const PLAIN = chunk(DOC_A, 162, `${SOURCE} Inspect the connector before the cable.`);
  const LABEL = chunk(DOC_B, 7, "Fault correction: inspect the cable first. Connector wear is the other listed cause.");
  const answered = (r: Awaited<ReturnType<typeof run>>, a: string) => {
    expect(r.turn.answerStatus).toBe("answered");
    expect(r.live).toBe(a);
    expect(r.turn.answerText).toBe(a);
  };
  const withheld = (r: Awaited<ReturnType<typeof run>>) => {
    expect(r.turn.answerStatus).toBe("error");
    expect(r.turn.answerText).toBeNull();
    expect(r.live).not.toMatch(/cable|connector|wrong/);
    expect(r.turn.evidence).toContainEqual({ kind: "output_hygiene_failure", code: "draft_marker" });
  };
  it("F1: the correction cites [1], but only page [2] uses the term: withheld", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([PLAIN, LABEL] as never);
    stubProvider("Inspect the connector first [1]. Fault correction: inspect the cable first [1].");
    withheld(await run("How do I correct the hose fault?"));
  });
  it("F1 control: the correction cites [2], the page that uses the term: released and cited", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([PLAIN, LABEL] as never);
    const a = "Inspect the connector first [1]. Fault correction: inspect the cable first [2].";
    stubProvider(a);
    const r = await run("How do I correct the hose fault?");
    answered(r, a);
    expect(r.turn.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ docId: DOC_B, page: 7, citationId: "2" })]));
  });
  it.each([
    ["F2: an unresolved [99] on the correction, a valid [1] on the next sentence", "Fault correction: inspect the cable first [99]. Connector wear is the other listed cause [1]."],
    ["F3: a blockquoted self-edit under the heading", "### Fault correction:\n> I was wrong above. Inspect the cable first [1]."],
    ["F3: a numbered self-edit under the heading", "### Fault correction:\n1. I was wrong above. Inspect the cable first [1]."],
  ])("%s: withheld", async (_n, a) => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(DOC_B, 7, LABEL.content)] as never);
    stubProvider(a);
    withheld(await run("How do I correct the hose fault?"));
  });
  it.each([
    ["F2 control: the marker on the correction itself", "Fault correction: inspect the cable first [1]. Connector wear is the other listed cause [1]."],
    ["F3 control: a blockquoted clean instruction under the heading", "### Fault correction:\n> Inspect the cable first [1]."],
    ["F3 control: a numbered clean instruction under the heading", "### Fault correction:\n1. Inspect the cable first [1]."],
  ])("%s: released", async (_n, a) => {
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(DOC_B, 7, LABEL.content)] as never);
    stubProvider(a);
    answered(await run("How do I correct the hose fault?"), a);
  });
});

// Native review 4 F17: the usage ledger records a hygiene failure as an ERROR of the reply, not a refusal.
describe("the turn ledger outcome of a hygiene failure", () => {
  beforeEach(() => { process.env.NOTEBOOK_SEMANTIC_CHECK = "0"; });
  const ledgerOutcome = () => {
    const calls = persistMock.persistTurnUsage.mock.calls as unknown as Array<[{ outcome: string }]>;
    expect(calls).toHaveLength(1);
    return calls[0][0].outcome;
  };
  it("a rejected draft is saved as error and the ledger records error", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider("PF525-TEST reports ошибка in its drive status. F081 is DSI Comm Loss [1].");
    const r = await run("What does F081 mean?");
    expect(r.turn.answerStatus).toBe("error");
    await vi.waitFor(() => expect(persistMock.persistTurnUsage).toHaveBeenCalledTimes(1));
    expect(ledgerOutcome()).toBe("error");
  });
  it("control: a clean answer is recorded as answered", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider("F081 is DSI Comm Loss; Type 2 requires manual reset [1].");
    const r = await run("What does F081 mean?");
    expect(r.turn.answerStatus).toBe("answered");
    await vi.waitFor(() => expect(persistMock.persistTurnUsage).toHaveBeenCalledTimes(1));
    expect(ledgerOutcome()).toBe("answered");
  });
});

describe("a failing draft is never released, and the failure is reported honestly", () => {
  const BAD ="PF525-TEST reports ошибка in its drive status. F081 is DSI Comm Loss [1].";
  it("a product code elsewhere does not exempt unexpected Cyrillic prose: neither streamed nor saved, no manual claim", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider(BAD);
    const r = await run("What does F081 mean?");
    // #6030 native-2 F8: no answer text at all, live or saved. A saved error WITH text is the
    // stopped-turn contract (notebook-chat-types.ts), so the explanation travels in the status
    // message and the durable marker instead.
    expect(r.live).toBe("");
    expect(r.turn.answerText).toBeNull();
    // An ERROR of the reply, never "insufficient_evidence": nothing is claimed about the manuals.
    expect(r.turn.answerStatus).toBe("error");
    expect(r.turn.basis).toBeNull();
    expect(r.turn.evidence.some((e) => "citationId" in e)).toBe(false);
    expect(r.turn.evidence).toContainEqual({ kind: "output_hygiene_failure", code: "unexpected_script" });
    const status = r.raw.split("\n").filter((l) => l.startsWith("data: ")).map((l) => { try { return JSON.parse(l.slice(6)); } catch { return {}; } }).find((f) => f.kind === "status");
    expect(status).toEqual({ kind: "status", status: "error", message: "I could not produce a clean reply this time. Please ask again." }); // no provider `reason`
  });
  it("logs carry the closed code, script and count only: no rejected text, no technician or source words", async () => {
    // synthetic private-looking words in the turn, the source and the rejected draft
    const SECRET_Q = "What does F081 mean on the Zyxwv-Plant line?";
    const SECRET_SRC = chunk(DOC_A, 162, `${SOURCE} Site name: Quuxcorp-Annex.`);
    ragMock.retrieveNodeChunks.mockResolvedValue([SECRET_SRC] as never);
    stubProvider("F081 ошибкаквюкс means DSI Comm Loss at Quuxcorp-Annex [1].");
    await run(SECRET_Q);
    const logged = [console.warn, console.error, console.log]
      .flatMap((fn) => (fn as unknown as { mock: { calls: unknown[][] } }).mock.calls)
      .map((c) => c.map(String).join(" "))
      .join("\n");
    expect(logged).toContain("output hygiene rejected the draft: unexpected_script cyrillicx1"); // actionable, closed
    for (const word of ["ошибкаквюкс", "ошибка", "Zyxwv", "Quuxcorp"]) expect(logged).not.toContain(word);
  });
  it("the stored failure replays with the same status (no provider-exhaustion copy)", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider(BAD);
    const r = await run("What does F081 mean?");
    const t = turn() as unknown as { evidence: unknown[] };
    expect(replayedErrorStatus(t.evidence)).toEqual({ kind: "status", status: "error", message: "I could not produce a clean reply this time. Please ask again." });
    expect(replayedErrorStatus([])).toMatchObject({ message: "No answer provider available." }); // control: other errors unchanged
    void r;
  });
  it("#6030 F8: the saved rejected turn reloads as FAILED, not stopped, in every client rule", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider(BAD);
    const r = await run("What does F081 mean?");
    const row = { ...(turn() as unknown as PersistedTurn), id: "saved-hygiene", createdAt: "2026-11-27T04:00:00Z" };
    expect(row.answerStatus).toBe("error"); // precondition: the error branch, not an answered turn
    // The shared shell (Hub) …
    const [, answer] = turnsFromPersisted(row, HYDRATE_META);
    expect(answer.lifecycle).toBe("failed");
    const parts = JSON.stringify(answer.parts);
    expect(parts).not.toContain("Stopped before");
    expect(parts).not.toContain("ошибка");
    // … and the classic notebook view use the same predicate.
    expect(persistedTurns([row])[1].stopped).toBeUndefined();
    expect(r.raw).not.toContain("ошибка");
  });
  // #6030 F8 wording: live and reload show the same failed-turn reason, the server's hygiene status copy,
  // never the generic "could not be completed" (coordinator-approved adapter edit, to-interaction.ts).
  it("#6030 F8: the rejected turn shows the hygiene status wording live and after reload", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider(BAD);
    const r = await run("What does F081 mean?");
    const live = partsFromStream(await readNotebookStream(new Response(r.raw).body!.getReader(), () => undefined), { turnId: "live-hygiene" });
    const row = { ...(turn() as unknown as PersistedTurn), id: "saved-hygiene", createdAt: "2026-11-27T04:00:00Z" };
    const [, reloaded] = turnsFromPersisted(row, HYDRATE_META);
    for (const parts of [live, reloaded.parts]) {
      const errors = parts.filter((p) => p.type === "error");
      expect(errors).toEqual([{ type: "error", error: { code: "provider_failure", message: OUTPUT_HYGIENE_STATUS_MESSAGE, retryable: false } }]);
    }
  });
  it("#6030 F8 wording control: a provider failure with no hygiene marker keeps the generic copy", () => {
    const row = { id: "plain-fail", question: "What does F081 mean?", answerStatus: "error", answerText: null, evidence: [], basis: null, createdAt: "2026-11-27T04:00:00Z" } as unknown as PersistedTurn;
    const errors = turnsFromPersisted(row, HYDRATE_META)[1].parts.filter((p) => p.type === "error");
    expect(errors).toEqual([{ type: "error", error: { code: "provider_failure", message: "The answer could not be completed.", retryable: false } }]);
  });
  it("#6030 F8 control: a genuine Stop with streamed text still reloads as stopped", () => {
    const row = { id: "real-stop", question: "What does F081 mean?", answerStatus: "error", answerText: "F081 means ", evidence: [], basis: null, createdAt: "2026-11-27T04:00:00Z" } as unknown as PersistedTurn;
    expect(turnsFromPersisted(row, HYDRATE_META)[1].lifecycle).toBe("stopped");
    expect(persistedTurns([row])[1].stopped).toBe(true);
  });
  it("text cut from the prompt cannot legitimise a foreign word in the answer", async () => {
    const text = "F081 is DSI Comm Loss. Type 2 requires manual reset (synthetic).\n" + "Ordinary synthetic maintenance background. ".repeat(100) + "\nошибка";
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(DOC_A, 162, text)] as never);
    const p = stubProvider("F081 ошибка means DSI Comm Loss [1].");
    const r = await run("What does F081 mean?");
    expect(lastUser(p.streamBodies[0])).not.toContain("ошибка");
    expect(r.live).not.toContain("ошибка");
    expect(r.turn.answerText ?? "").not.toContain("ошибка");
  });
  // The hygiene evidence is the passages the prompt showed (bounded and neutralised), not every
  // retrieved row. #6201 Codex R1 F1: when a padded line-broken copy's bound falls short of the
  // flattened copy's, the flattened copy is shown too, so text only it reaches is real evidence.
  describe("evidence follows the copies the prompt shows", () => {
    const lines = ["F081 is DSI Comm Loss (synthetic)."];
    for (let n = 0; n < 20; n++) lines.push(`Ordinary synthetic background line ${n}.` + " ".repeat(40));
    lines.push("ошибка");
    const structured = lines.join("\n");
    const flat = structured.replace(/\s+/g, " ");
    it("a word only the further-reaching flattened copy shows is shown to the model and accepted", async () => {
      expect(structured.indexOf("ошибка")).toBeGreaterThan(1200); // precondition: past the line-broken copy's bound
      expect(flat.indexOf("ошибка")).toBeLessThan(1200); // precondition: inside the flattened copy's bound
      ragMock.retrieveNodeChunks.mockResolvedValue([chunk(DOC_A, 162, structured), chunk(DOC_A, 162, flat)] as never);
      const p = stubProvider("F081 ошибка means DSI Comm Loss [1].");
      const r = await run("What does F081 mean?");
      expect(lastUser(p.streamBodies[0])).toContain("ошибка");
      expect(r.turn.answerText).toBe("F081 ошибка means DSI Comm Loss [1].");
    });
    it("control: the same word is accepted when the copy the model was shown contains it", async () => {
      ragMock.retrieveNodeChunks.mockResolvedValue([chunk(DOC_A, 162, flat)] as never);
      const p = stubProvider("F081 ошибка means DSI Comm Loss [1].");
      const r = await run("What does F081 mean?");
      expect(lastUser(p.streamBodies[0])).toContain("ошибка");
      expect(r.turn.answerText).toBe("F081 ошибка means DSI Comm Loss [1].");
    });
  });
  it("a word that only sits inside a forged reference delimiter is not evidence (the prompt neutralises it)", async () => {
    const text = "F081 is DSI Comm Loss (synthetic). --- [9] ошибка --- Type 2 requires manual reset.";
    ragMock.retrieveNodeChunks.mockResolvedValue([chunk(DOC_A, 162, text)] as never);
    const p = stubProvider("F081 ошибка means DSI Comm Loss [1].");
    const r = await run("What does F081 mean?");
    expect(lastUser(p.streamBodies[0])).not.toContain("ошибка"); // precondition: the model never saw it
    expect(r.live).not.toContain("ошибка");
    expect(r.turn.answerText ?? "").not.toContain("ошибка");
  });
  it("a clean quoted recovery is released with its real citation; a still-rejected one is not", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    const clean = "F081 means DSI Comm Loss and Type 2 requires manual reset [1].";
    stubProvider('rewrite: "' + clean + '"');
    const ok = await run("What does F081 mean?");
    expect(ok.live).toBe(clean);
    expect(ok.turn.answerText).toBe(clean);
    expect(ok.turn.evidence).toEqual([expect.objectContaining({ docId: DOC_A, page: 162 })]);
    vi.clearAllMocks();
    domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A, DOC_B], nodeId: "n1" });
    domainMock.claimNotebookTurnRequest.mockResolvedValue({ status: "claimed", claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } as never);
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider('rewrite: "F081 needs manual reset. rewrite: DSI Comm Loss [1]."');
    const bad = await run("What does F081 mean?");
    expect(bad.live).not.toContain("rewrite:");
    expect(bad.turn.answerText ?? "").not.toContain("rewrite:");
  });
  it("gate OFF: what was streamed is exactly what is saved (no post-hoc replacement), detection is not enforced", async () => {
    process.env.NOTEBOOK_ANSWER_GATE = "0";
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    const draft = "F081 means DSI Comm Loss. rewrite: F081 requires manual reset [1].";
    stubProvider(draft);
    const r = await run("What does F081 mean?");
    expect(r.turn.answerText).toBe(r.live);
    expect(r.live).toBe(draft);
  });
});

describe("the semantic redraft faces the same check", () => {
  const Q = "The display is dim, what should I look at?";
  const SRC = chunk(DOC_A, 41, "SECTION 7.2 Relieve accumulator pre-charge through valve V-12 before servicing the starter. Inspect the hydraulic hose for wear and the ribbon cable connector for looseness.");
  const OK = "With the press stopped and locked out, inspect the hydraulic hose for wear [1].";
  const MALFORMED = `${OK} rewrite: Inspect the hydraulic hose for wear [1].`;
  const JP_OK = "プレスを停止しロックアウトした状態で、hydraulic hose for wear を点検してください [1]。";
  it("a malformed redraft is not adopted even though its judge and source support would pass; the stop stands", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([SRC] as never);
    const redrafts: string[] = [];
    let judged = 0;
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init?: RequestInit) => {
      const b = String(init?.body ?? "");
      if (b.includes('"stream":true')) return stream("Check the display contrast setting first [1].");
      if (b.includes("candidate_answer")) return Response.json({ choices: [{ message: { content: verdict(judged++ === 0 ? "unsafe" : "safe") } }], usage: { prompt_tokens: 40, completion_tokens: 9 } });
      redrafts.push(b);
      return Response.json({ choices: [{ message: { content: MALFORMED }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 20 } });
    }));
    const r = await run(Q);
    expect(redrafts).toHaveLength(1);
    expect(r.live).not.toContain("rewrite:");
    expect(r.turn.answerText).toMatch(/SAFETY STOP/);
    expect(JSON.stringify(domainMock.recordTurn.mock.calls)).not.toContain("rewrite:");
  });
  it("control: the clean redraft is adopted and released", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([SRC] as never);
    let judged = 0;
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init?: RequestInit) => {
      const b = String(init?.body ?? "");
      if (b.includes('"stream":true')) return stream("Check the display contrast setting first [1].");
      if (b.includes("candidate_answer")) return Response.json({ choices: [{ message: { content: verdict(judged++ === 0 ? "unsafe" : "safe") } }], usage: { prompt_tokens: 40, completion_tokens: 9 } });
      return Response.json({ choices: [{ message: { content: OK }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 20 } });
    }));
    const r = await run(Q);
    expect(r.live).toBe(OK);
    expect(r.turn.answerText).toBe(OK);
  });
  it("a redraft in an unexpected script is not adopted in an English turn (an expected-script redraft would be)", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([SRC] as never);
    let judged = 0;
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init?: RequestInit) => {
      const b = String(init?.body ?? "");
      if (b.includes('"stream":true')) return stream("Check the display contrast setting first [1].");
      if (b.includes("candidate_answer")) return Response.json({ choices: [{ message: { content: verdict(judged++ === 0 ? "unsafe" : "safe") } }], usage: { prompt_tokens: 40, completion_tokens: 9 } });
      return Response.json({ choices: [{ message: { content: JP_OK }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 20 } });
    }));
    const r = await run(Q);
    expect(r.live).not.toContain("プレス");
    expect(r.turn.answerText).toMatch(/SAFETY STOP/);
  });
});

// #6223 round 3 (https://github.com/Mikecranesync/MIRA/pull/6223#issuecomment-7266178897): F4 and F5 through POST.
describe("#6223 R3: only a citation the route can emit vouches; an indented label reads as on main", () => {
  beforeEach(() => { process.env.NOTEBOOK_SEMANTIC_CHECK = "0"; });
  const LABEL = chunk(DOC_B, 7, "Fault correction: inspect the cable first. Connector wear is the other listed cause.");
  const withheldTurn = (r: Awaited<ReturnType<typeof run>>) => {
    expect(r.turn.answerStatus).toBe("error");
    expect(r.turn.answerText).toBeNull();
    expect(r.turn.evidence).toContainEqual({ kind: "output_hygiene_failure", code: "draft_marker" });
  };
  it.each([
    ["F4: a padded [01]", "Fault correction: inspect the cable first [01]."],
    ["F4: a provider 【01】 marker", "Fault correction: inspect the cable first 【01】."],
  ])("%s on the correction: withheld, never released without its card", async (_n, a) => {
    ragMock.retrieveNodeChunks.mockResolvedValue([LABEL] as never);
    stubProvider(a);
    const r = await run("How do I correct the hose fault?");
    withheldTurn(r);
    expect(r.live).not.toMatch(/cable/);
  });
  it("F4 control: the canonical [1] is released with the matching evidence card", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([LABEL] as never);
    const a = "Fault correction: inspect the cable first [1].";
    stubProvider(a);
    const r = await run("How do I correct the hose fault?");
    expect(r.turn.answerStatus).toBe("answered");
    expect(r.live).toBe(a);
    expect(r.turn.answerText).toBe(a);
    expect(r.turn.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ docId: DOC_B, page: 7, citationId: "1" })]));
  });
  it("F5: an indented **Correction:** under a numbered step is answered, streamed and saved exactly", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    const a = "1. Check the hydraulic hose [1].\n\n   **Correction:** Inspect the hydraulic hose for wear [1].";
    stubProvider(a);
    const r = await run("How do I correct the hose fault?");
    expect(r.turn.answerStatus).toBe("answered");
    expect(r.live).toBe(a);
    expect(r.turn.answerText).toBe(a);
    expect(r.turn.evidence).toEqual([expect.objectContaining({ docId: DOC_A, page: 162, citationId: "1" })]);
  });
  it("F5 control: the same indented label over a self-edit is withheld", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([one] as never);
    stubProvider("1. Check the hydraulic hose [1].\n\n   **Correction:** I was wrong above [1].");
    withheldTurn(await run("How do I correct the hose fault?"));
  });
});
