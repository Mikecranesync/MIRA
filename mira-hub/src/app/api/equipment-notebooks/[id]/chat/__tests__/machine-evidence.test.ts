/**
 * Sensor S4 — REPLAY grounding on the notebook chat route (contract §4.4).
 *
 * Run: npx vitest run src/app/api/equipment-notebooks
 *
 * What is pinned:
 *   - with `machineEvidence`, the system prompt carries the MACHINE section
 *     (rendered by the ONE renderer, renderMachineEvidenceSection) with the
 *     recorded observations and the four-bucket instruction, placed AFTER the
 *     base prompt and BEFORE the manual context;
 *   - basis = `live_machine_evidence` only when the asset's current signals are
 *     fresh, else `machine_history` — persisted exactly as streamed;
 *   - the `{kind:"machine_evidence"}` entry rides in the `evidence` frame and in
 *     the persisted evidence[], NEVER in `sources.citations`/`sourceSnapshot`;
 *   - the approved-context gate applies to machine evidence only (D3);
 *   - the server re-fetches the window itself and issues SELECTs only;
 *   - without `machineEvidence` nothing changes (the rest of the suite is the
 *     byte-identical proof; this file adds the explicit no-section check).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { turnsFromPersisted } from "@/factorylm-ui/to-interaction";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";
const ASSET = "ee715d08-4ea6-4b7a-b99b-958a33c39ea8";
const UNS = "enterprise.home_garage.conveyor_lab.conveyor_1";
const FAULT_AT = "2026-08-27T23:16:31.000Z";

vi.mock("@/lib/session", () => ({
  sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })),
}));

const nbMock = vi.hoisted(() => ({
  claimNotebookTurnRequest: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    status: "claimed" as const,
    claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  })),
  abandonNotebookTurnRequest: vi.fn(async () => undefined),
  validateChatSources: vi.fn(),
  getNotebook: vi.fn(),
  resolveBoundAsset: vi.fn(async (): Promise<Record<string, unknown>> => ({ state: "unbound" })),
  recordTurn: vi.fn(async () => undefined),
  listSources: vi.fn(async () => [] as { filename: string | null }[]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => nbMock);

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  // Marker so the test can prove the machine section precedes the manual rules.
  appendManualContext: vi.fn((p: string) => `${p}\n[MANUAL RULES]`),
  buildManualUserContent: vi.fn((q: string, _chunks: unknown[], context?: string) =>
    context ? `${context}\n${q}` : q,
  ),
  // The shared sanitizer (machine-memory-sanitize) neutralizes forged refs.
  neutralizeReferenceText: vi.fn((t: string) => t.replace(/\[Source:[^\]]+\]/gi, "[ref]")),
}));
vi.mock("@/lib/manual-rag", () => ragMock);

// One tenant-scoped client for every withTenantContext call (retrieval is
// mocked above, so only the machine-history SELECTs reach it).
type Handler = [RegExp, { rows: unknown[] } | (() => { rows: unknown[] })];
const dbMock = vi.hoisted(() => ({
  handlers: [] as Handler[],
  calls: [] as { sql: string; values: unknown[] }[],
}));
vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) =>
    fn({
      query: async (sql: string, values: unknown[] = []) => {
        dbMock.calls.push({ sql, values });
        for (const [re, res] of dbMock.handlers) {
          if (re.test(sql)) return typeof res === "function" ? res() : res;
        }
        return { rows: [] };
      },
    }),
  ),
}));
vi.mock("@/lib/db", () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("@/lib/inference/persist-usage", () => ({ persistTurnUsage: vi.fn(async () => undefined) }));

// Legacy (seam-off) cascade so the raw provider body carries `messages`.
const seamMock = vi.hoisted(() => ({
  canonicalSeamEnabled: vi.fn(() => false),
  canonicalProviders: vi.fn(() => []),
  buildRequestBody: vi.fn(() => ({})),
  maxOutputTokens: vi.fn(() => 1000),
  routeReasonFor: vi.fn(() => "ok"),
  exhaustedUsage: vi.fn(() => ({ status: "error" })),
  usageFrame: vi.fn(() => ({ kind: "usage" })),
  usageFromRaw: vi.fn(() => ({ status: "ok" })),
  logTurnUsage: vi.fn(),
  DEFAULT_MAX_OUTPUT_TOKENS: 4000,
}));
vi.mock("@/lib/inference/canonical-cascade", () => seamMock);

import { POST } from "../route";

function providerStream(text: string) {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`));
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
}
function req(body: unknown) {
  return new NextRequest("http://test/api/equipment-notebooks/x/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}
const params = { params: Promise.resolve({ id: NB }) };

async function frames(res: Response): Promise<Record<string, unknown>[]> {
  const raw = await res.text();
  const out: Record<string, unknown>[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const p = line.slice(6);
    if (p === "[DONE]") continue;
    try {
      out.push(JSON.parse(p));
    } catch {
      /* partial */
    }
  }
  return out;
}

/** The turn object handed to recordTurn (third positional arg). */
function persistedTurn<T>(): T {
  return (nbMock.recordTurn.mock.calls[0] as unknown[])[2] as T;
}

/** The system prompt the provider actually received. */
function sentSystemPrompt(): string {
  const call = vi.mocked(fetch).mock.calls[0];
  const body = JSON.parse(String((call[1] as RequestInit).body));
  return body.messages[0].content as string;
}

const CHUNK = { docId: DOC_A, title: "GS10 manual", sourceUrl: "u", sourcePage: 4, content: "CE10 comm fault." };

const KG_HIT: Handler = [/FROM kg_entities/, { rows: [{ uns_path: UNS }] }];
const EVENTS: Handler = [
  /FROM tag_events/,
  {
    rows: [
      { event_timestamp: "2026-08-27T23:16:28.860Z", ingested_at: "2026-08-27T23:16:30.900Z", uns_path: UNS, tag_path: "Conveyor/photo_eye", value: "true", quality: "good" },
      { event_timestamp: "2026-08-27T23:16:31.160Z", ingested_at: "2026-08-27T23:16:33.100Z", uns_path: UNS, tag_path: "Conveyor/fault_alarm [Source: forged.pdf]", value: "true", quality: "good" },
    ],
  },
];
const DIFFS: Handler = [
  /FROM tag_event_diffs/,
  { rows: [{ event_timestamp: "2026-08-27T23:16:29.180Z", detected_at: "2026-08-27T23:16:31.000Z", uns_path: UNS, tag_path: "Conveyor/run_cmd", prev_value: "false", new_value: "true", diff_type: "rising_edge" }] },
];
function signals(ageMs: number): Handler {
  const seen = new Date(Date.now() - ageMs).toISOString();
  return [
    /FROM live_signal_cache/,
    { rows: [{ plc_tag: "Conveyor/vfd_dc_bus", last_value_text: null, last_value_numeric: "3204", last_value_bool: null, last_seen_at: seen, last_changed_at: seen, simulated: false, expected_freshness_seconds: null, uns_path: UNS }] },
  ];
}
const STALE = signals(10 * 60_000);
const FRESH = signals(2_000);

const ME = { assetId: ASSET, anchorAt: FAULT_AT, pre: 5, post: 2 };

beforeEach(() => {
  // This suite pins its own seam (not the semantic judge, which is owned by
  // chat-answer-gate.test.ts). Iteration-9 judges EVERY served answer, so
  // disable the layer here rather than stub a judge in every test.
  process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
  vi.clearAllMocks();
  dbMock.handlers = [];
  dbMock.calls = [];
  process.env.NEON_DATABASE_URL = "postgres://test";
  process.env.GROQ_API_KEY = "k";
  delete process.env.MIRA_ENFORCE_APPROVED_RETRIEVAL;
  delete process.env.MIRA_ENFORCE_APPROVED_ASK;
  nbMock.getNotebook.mockResolvedValue({ id: NB, displayName: "Conveyor 1", manufacturer: "Automation Direct", model: "GS10" });
  // 086 / private conversations §3: machine history is served only for the
  // notebook's server-resolved, technician-CONFIRMED binding that matches the
  // request. These replay tests exercise the machine path, so their notebook
  // is bound and confirmed to ASSET; an unbound/unconfirmed notebook is now
  // covered by turn-ownership.test.ts (no fetch, no machine evidence).
  nbMock.resolveBoundAsset.mockResolvedValue({ state: "resolved", entityId: ASSET, name: "Conveyor 1", unsPath: UNS, selectedVia: "qr_scan", confirmedAt: "2026-08-27T23:00:00.000Z" });
  nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A], nodeId: "n1" });
  ragMock.retrieveNodeChunks.mockResolvedValue([CHUNK]);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(providerStream("The photo eye went ON, then the drive faulted [1]."), { status: 200 })));
});

describe("grounded turn + machineEvidence (stale signals)", () => {
  beforeEach(() => {
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE];
  });

  it("system prompt: MACHINE section with recorded observations + four-bucket instruction, after the base and before the manual rules", async () => {
    const res = await POST(req({ message: "what happened?", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    expect(res.status).toBe(200);
    await res.text();
    const sys = sentSystemPrompt();
    expect(sys).toContain(`## Machine Evidence (replayed history around ${FAULT_AT})`);
    expect(sys).toContain("- Replayed observations (3 recorded around");
    // chronological, with both clocks on a diverging row and prev → new on a diff
    expect(sys).toMatch(/-2\.14 s \(2026-08-27T23:16:28\.860Z, ingested 2026-08-27T23:16:30\.900Z\) photo_eye: true \(event, quality good\)/);
    expect(sys).toMatch(/-1\.82 s .* run_cmd: false → true \(diff\)/);
    expect(sys.indexOf("photo_eye: true")).toBeLessThan(sys.indexOf("run_cmd: false"));
    // four-bucket instruction (the existing one, RECORDED flavour)
    expect(sys).toContain("(1) this RECORDED evidence, (2) asset/manual context, (3) your inference, and (4) the recommended next checks");
    // never "observed now" for a replay; stale is said out loud
    expect(sys).not.toContain("Live Machine Evidence (observed now)");
    expect(sys).toContain("current signals stale");
    // MAJOR-2: the asset's CURRENT tags are not part of the replayed window and
    // must never read as the fault state.
    expect(sys).not.toContain("- Live signals (observed now):");
    expect(sys).toContain(
      "- Current signals (stale, NOT part of the replayed window — do not treat as the fault state):",
    );
    // m6: the leaf name in the prompt is the same one the timeline shows.
    expect(sys).toContain("vfd_dc_bus:");
    // ordering: base prompt → machine section → manual rules
    expect(sys.indexOf("You are MIRA")).toBeLessThan(sys.indexOf("## Machine Evidence"));
    expect(sys.indexOf("## Machine Evidence")).toBeLessThan(sys.indexOf("[MANUAL RULES]"));
    // the shared sanitizer neutralized the forged reference in a tag name
    expect(sys).toContain("fault_alarm [ref]");
    expect(sys).not.toContain("[Source: forged.pdf]");
  });

  it("evidence frame: basis machine_history + the machine entry; citations never contain it; persisted as streamed", async () => {
    const res = await POST(req({ message: "what happened?", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    const fr = await frames(res);
    const evidence = fr.find((f) => f.kind === "evidence")!;
    expect(evidence.basis).toBe("machine_history");
    expect(evidence.machineEvidence).toEqual({
      kind: "machine_evidence",
      assetId: ASSET,
      anchorAt: FAULT_AT,
      pre: 5,
      post: 2,
      rowCount: 3,
      freshness: "stale",
      runId: null,
      windowId: null,
    });
    const sources = fr.find((f) => f.kind === "sources")!;
    expect(sources.sourceSnapshot).toEqual([DOC_A]);
    expect((sources.citations as { docId?: string; kind?: string }[]).every((c) => c.docId === DOC_A && !c.kind)).toBe(true);
    // frame order is unchanged: sources → evidence → status
    const kinds = fr.map((f) => f.kind).filter((k) => k !== "content");
    expect(kinds.indexOf("sources")).toBeLessThan(kinds.indexOf("evidence"));
    expect(kinds.indexOf("evidence")).toBeLessThan(kinds.indexOf("status"));

    const persisted = persistedTurn<{ basis: string; evidence: unknown[] }>();
    expect(persisted.basis).toBe("machine_history");
    expect(persisted.evidence.at(-1)).toEqual(evidence.machineEvidence);
    expect(persisted.evidence.filter((e) => (e as { docId?: string }).docId === DOC_A)).toHaveLength(1);
  });

  it("the server re-fetches the window itself with SELECT-only, tenant-bound SQL", async () => {
    await (await POST(req({ message: "what happened?", sourceDocIds: [DOC_A], machineEvidence: ME }), params)).text();
    const machineSql = dbMock.calls.filter((c) => /kg_entities|tag_events|tag_event_diffs|machine_run|machine_state_window|run_diff|live_signal_cache/.test(c.sql));
    expect(machineSql.length).toBeGreaterThanOrEqual(4);
    for (const c of machineSql) {
      expect(c.sql.trim()).toMatch(/^SELECT/i);
      expect(c.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
      expect(c.sql).toMatch(/tenant_id = \$1/);
      expect(c.values[0]).toBe(TENANT);
    }
    const ev = machineSql.find((c) => /FROM tag_events/.test(c.sql))!;
    expect(ev.values).toEqual([TENANT, UNS, "2026-08-27T23:16:26.000Z", "2026-08-27T23:16:33.000Z"]);
  });
});

describe("basis follows the EXISTING freshness model", () => {
  it("fresh current signals → live_machine_evidence", async () => {
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, FRESH];
    const fr = await frames(await POST(req({ message: "now?", sourceDocIds: [DOC_A], machineEvidence: ME }), params));
    const evidence = fr.find((f) => f.kind === "evidence")!;
    expect(evidence.basis).toBe("live_machine_evidence");
    expect((evidence.machineEvidence as { freshness: string }).freshness).toBe("live");
    expect(persistedTurn<{ basis: string }>().basis).toBe("live_machine_evidence");
  });

  it("no current signals at all → machine_history (unknown is never live)", async () => {
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS];
    const fr = await frames(await POST(req({ message: "now?", sourceDocIds: [DOC_A], machineEvidence: ME }), params));
    expect(fr.find((f) => f.kind === "evidence")!.basis).toBe("machine_history");
  });

  it("general mode + machine evidence: still no [n] citations, basis from the machine, entry persisted", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE];
    const fr = await frames(await POST(req({ message: "what happened?", mode: "general", machineEvidence: ME }), params));
    expect(fr.find((f) => f.kind === "sources")!.citations).toEqual([]);
    const evidence = fr.find((f) => f.kind === "evidence")!;
    expect(evidence.basis).toBe("machine_history");
    expect(sentSystemPrompt()).toContain("## Machine Evidence (replayed history");
    const persisted = persistedTurn<{ evidence: unknown[] }>();
    expect(persisted.evidence).toHaveLength(1);
    expect((persisted.evidence[0] as { kind: string }).kind).toBe("machine_evidence");
  });
});

describe("honest degradation", () => {
  it("malformed machineEvidence → 400, no provider call, nothing persisted", async () => {
    const res = await POST(req({ message: "x", sourceDocIds: [DOC_A], machineEvidence: { assetId: ASSET, anchorAt: "yesterday" } }), params);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("machine_evidence_invalid");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(nbMock.recordTurn).not.toHaveBeenCalled();
  });

  it("asset has no uns_path → 422 machine_history_unavailable (reason no_uns_path); no provider, nothing persisted (Workstream C §9.2)", async () => {
    dbMock.handlers = [[/FROM kg_entities/, { rows: [] }]];
    const res = await POST(req({ message: "x", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "machine_history_unavailable", reason: "no_uns_path" });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(nbMock.recordTurn).not.toHaveBeenCalled();
  });

  it("tag_events missing (033 not applied) → 422 machine_history_unavailable (reason unavailable) — never a document answer wearing an empty card (Workstream C §9.2)", async () => {
    dbMock.handlers = [
      KG_HIT,
      [/FROM tag_events/, () => { const e = new Error("no relation") as Error & { code?: string }; e.code = "42P01"; throw e; }],
      STALE,
    ];
    const res = await POST(req({ message: "x", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("machine_history_unavailable");
    expect(body.reason).toBe("unavailable");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(nbMock.recordTurn).not.toHaveBeenCalled();
  });

  it("a real but EMPTY window (tables present, nothing recorded) → 422 machine_window_empty with coverage; distinct from unavailable (Workstream C §9.2)", async () => {
    dbMock.handlers = [KG_HIT, [/FROM tag_events/, { rows: [] }], [/FROM tag_event_diffs/, { rows: [] }], STALE];
    const res = await POST(req({ message: "x", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("machine_window_empty");
    expect(body.error).toBe("Nothing was recorded in this window. Widen the window or check the gateway.");
    expect(body.coverage).toMatchObject({ recorded: 0, historyAvailable: true, admissible: false });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(nbMock.recordTurn).not.toHaveBeenCalled();
  });

  it("a NON-empty window is unchanged: machine_history basis + the MACHINE section (the regression guard for the two branches above)", async () => {
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE];
    const fr = await frames(await POST(req({ message: "x", sourceDocIds: [DOC_A], machineEvidence: ME }), params));
    const evidence = fr.find((f) => f.kind === "evidence")!;
    expect(evidence.basis).toBe("machine_history");
    expect((evidence.machineEvidence as { rowCount: number }).rowCount).toBe(3);
    expect(evidence.machineEvidence).not.toHaveProperty("reason");
    expect(sentSystemPrompt()).toContain("## Machine Evidence");
  });

});

// -- BLOCKER-1: a served machine window IS grounding at Gate G ---------------
//
// The REPLAY question ("what happened around the fault at ...") retrieves ZERO
// manual chunks. With Gate G evaluated before the window was fetched, every
// notebook that had at least one enabled source abstained on it: the window was
// never fetched, never grounded, never persisted. Gate G still owns DOCUMENT
// refusal -- these tests pin the exact line between the two.
describe("Gate G -- a non-empty machine window is grounding (BLOCKER-1)", () => {
  it("sourced notebook + zero chunks + NON-EMPTY window: answered from the machine, provider called, MACHINE section present", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE];
    const res = await POST(req({ message: "what happened around the fault?", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    expect(res.status).toBe(200);
    const fr = await frames(res);
    // the provider IS called -- the turn is not skipped
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(fr.find((f) => f.kind === "status")!.status).toBe("answered");
    const evidence = fr.find((f) => f.kind === "evidence")!;
    expect(evidence.basis).toBe("machine_history");
    expect((evidence.machineEvidence as { rowCount: number }).rowCount).toBe(3);
    expect(sentSystemPrompt()).toContain("## Machine Evidence (replayed history");
    // grounding is the WINDOW, not documents: no chunks retrieved -> no citations
    expect(fr.find((f) => f.kind === "sources")!.citations).toEqual([]);
    expect(persistedTurn<{ basis: string }>().basis).toBe("machine_history");
  });

  it("sourced notebook + zero chunks + EMPTY window: refused at the seam (422 machine_window_empty), no provider call, no turn persisted (Workstream C §9.2)", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    dbMock.handlers = [KG_HIT, [/FROM tag_events/, { rows: [] }], [/FROM tag_event_diffs/, { rows: [] }], STALE];
    const res = await POST(req({ message: "x", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("machine_window_empty");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(nbMock.recordTurn).not.toHaveBeenCalled();
  });

  it("sourced notebook + zero chunks + UNAVAILABLE window (033 missing): refused as unavailable, not as empty (Workstream C §9.2)", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    dbMock.handlers = [
      KG_HIT,
      [/FROM tag_events/, () => { const e = new Error("no relation") as Error & { code?: string }; e.code = "42P01"; throw e; }],
      STALE,
    ];
    const res = await POST(req({ message: "x", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("machine_history_unavailable");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(nbMock.recordTurn).not.toHaveBeenCalled();
  });

  it("NO machineEvidence at all + zero chunks: the abstain is untouched (the document lane never changed)", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    const fr = await frames(await POST(req({ message: "x", sourceDocIds: [DOC_A] }), params));
    expect(fr.find((f) => f.kind === "status")!.status).toBe("insufficient_evidence");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(fr.find((f) => f.kind === "evidence")).toBeUndefined();
    // and no machine SQL was issued at all
    expect(dbMock.calls.filter((c) => /tag_events|kg_entities|live_signal_cache/.test(c.sql))).toHaveLength(0);
  });
});

describe("approved-context gate — machine evidence only (D3)", () => {
  beforeEach(() => {
    process.env.MIRA_ENFORCE_APPROVED_RETRIEVAL = "true";
  });

  // BLOCKER-2. A replayed window is by definition NOT live, so it can never
  // raise approvedLiveSignalCount -- on prod (MIRA_ENFORCE_APPROVED_RETRIEVAL=
  // true) every stale replay refused 412. A window the SERVER re-fetched from
  // its own tenant-scoped tables IS approved context.
  it("stale NON-EMPTY window + no approved sources: answered, NOT 412 (the server-fetched window is approved context)", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE];
    const res = await POST(req({ message: "what happened?", mode: "general", machineEvidence: ME }), params);
    expect(res.status).toBe(200);
    const fr = await frames(res);
    expect(fr.find((f) => f.kind === "evidence")!.basis).toBe("machine_history");
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("sourced notebook + zero chunks + stale NON-EMPTY window: answered under enforcement (BLOCKER-1 + BLOCKER-2 together)", async () => {
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE];
    const res = await POST(req({ message: "what happened around the fault?", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    expect(res.status).toBe(200);
    expect((await frames(res)).find((f) => f.kind === "evidence")!.basis).toBe("machine_history");
  });

  it("UNAVAILABLE window + no approved context: refused BEFORE the approved-context gate as machine_history_unavailable — the technician is told the true cause, not 'approved context' (Workstream C §9.2)", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    dbMock.handlers = [
      KG_HIT,
      [/FROM tag_events/, () => { const e = new Error("no relation") as Error & { code?: string }; e.code = "42P01"; throw e; }],
      STALE,
    ];
    const res = await POST(req({ message: "what happened?", mode: "general", machineEvidence: ME }), params);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("machine_history_unavailable");
    expect(typeof body.error).toBe("string");
    expect(body.error.length).toBeGreaterThan(10);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(nbMock.recordTurn).not.toHaveBeenCalled();
  });

  it("an EMPTY window + no approved context: 422 machine_window_empty (nothing observed is not evidence; the gate never has to say so) (Workstream C §9.2)", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    dbMock.handlers = [KG_HIT, [/FROM tag_events/, { rows: [] }], [/FROM tag_event_diffs/, { rows: [] }], STALE];
    const res = await POST(req({ message: "what happened?", mode: "general", machineEvidence: ME }), params);
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("machine_window_empty");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(nbMock.recordTurn).not.toHaveBeenCalled();
  });

  it("stale machine evidence + a validated notebook source → passes (the source is approved context)", async () => {
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE];
    const res = await POST(req({ message: "what happened?", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    expect(res.status).toBe(200);
    expect((await frames(res)).find((f) => f.kind === "evidence")!.basis).toBe("machine_history");
  });

  it("fresh live signals alone satisfy the gate (mirrors approvedLiveSignalCount)", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, FRESH];
    const res = await POST(req({ message: "now?", mode: "general", machineEvidence: ME }), params);
    expect(res.status).toBe(200);
  });

  it("document-only turns never reach the gate: enforcement on, no machineEvidence, general mode still answers", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    // A conceptual question: #4068 declines a machine-specific one ("drive
    // trips") on a model-bound notebook with nothing citable; this test is
    // about the approved-context gate, not that decision.
    const res = await POST(req({ message: "how does a VFD work", mode: "general" }), params);
    expect(res.status).toBe(200);
    expect((await frames(res)).find((f) => f.kind === "evidence")!.basis).toBe("general_reasoning");
  });
});

// ── S5 D4: an explicit anchor names the window that CONTAINS it ─────────────
describe("explicit anchor resolves its containing machine_state_window (D4)", () => {
  const CONTAINING: Handler = [
    /FROM machine_state_window/,
    { rows: [{ window_id: "w-contain", state: "faulted", started_at: "2026-08-27T23:16:30.000Z", ended_at: null }] },
  ];

  it("windowId is set from the containing window; the fault-window anchor query is never issued", async () => {
    dbMock.handlers = [KG_HIT, CONTAINING, EVENTS, DIFFS, STALE];
    const res = await POST(req({ message: "what happened?", sourceDocIds: [DOC_A], machineEvidence: ME }), params);
    const fr = await frames(res);
    const evidence = fr.find((f) => f.kind === "evidence")!;
    expect((evidence.machineEvidence as { windowId: string | null; anchorAt: string }).windowId).toBe("w-contain");
    expect((evidence.machineEvidence as { anchorAt: string }).anchorAt).toBe(FAULT_AT);
    // The fault-window anchor query never runs; the CONTAINS query runs once
    // (the Machine Memory header's own latest-window read is separate).
    const win = dbMock.calls.filter((c) => /FROM machine_state_window/.test(c.sql));
    expect(win.some((c) => /state IN \('faulted', 'estopped'\)/.test(c.sql))).toBe(false);
    const contains = win.filter((c) => /started_at <= \$3::timestamptz/.test(c.sql));
    expect(contains).toHaveLength(1);
    expect(contains[0].sql).toMatch(/ended_at IS NULL OR ended_at >= \$3::timestamptz/);
    expect(contains[0].values).toEqual([TENANT, UNS, FAULT_AT]);
    expect(persistedTurn<{ evidence: { windowId?: string | null }[] }>().evidence.at(-1)!.windowId).toBe("w-contain");
  });

  it("no containing window → windowId stays null (never invented)", async () => {
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE];
    const fr = await frames(await POST(req({ message: "q", sourceDocIds: [DOC_A], machineEvidence: ME }), params));
    expect((fr.find((f) => f.kind === "evidence")!.machineEvidence as { windowId: string | null }).windowId).toBeNull();
  });
});

// ── S5 D3: server-verified visual observation (LOOK photo) on the turn ──────
const FILE = "f0000000-0000-4000-8000-000000000001";
/** The file row's OWN created_at — the only capture time the server will use. */
const CAPTURED = "2026-08-27T23:14:21.000Z";
/** The client's claim. `capturedAt` is a lie on purpose: it is accepted for
 *  compatibility and must never reach the persisted entry. */
const VE = { fileId: FILE, capturedAt: "1999-01-01T00:00:00.000Z" };
/** A role='photo' link on a JPEG — the only shape that verifies. The route's
 *  SELECT carries the role predicate, so a non-photo link never matches it. */
const LINKED: Handler = [
  /FROM workspace_file_links/,
  { rows: [{ file_id: FILE, mime_type: "image/jpeg", filename: "IMG_0042.jpg", created_at: CAPTURED }] },
];

describe("visualEvidence — the server verifies the link and re-derives the entry (D3)", () => {
  it("verified: entry streamed on the evidence frame + persisted in evidence[]; never a citation; basis unchanged", async () => {
    dbMock.handlers = [LINKED];
    const res = await POST(req({ message: "what is this LED?", sourceDocIds: [DOC_A], visualEvidence: VE }), params);
    expect(res.status).toBe(200);
    const fr = await frames(res);
    const evidence = fr.find((f) => f.kind === "evidence")!;
    expect(evidence.basis).toBe("oem_documentation");
    expect(evidence.visualEvidence).toEqual({ kind: "visual_observation", fileId: FILE, capturedAt: CAPTURED, provenance: "phone_photo" });
    const sources = fr.find((f) => f.kind === "sources")!;
    expect(sources.sourceSnapshot).toEqual([DOC_A]);
    expect((sources.citations as { kind?: string }[]).every((c) => !c.kind)).toBe(true);
    const persisted = persistedTurn<{ basis: string; evidence: unknown[] }>();
    expect(persisted.basis).toBe("oem_documentation");
    expect(persisted.evidence.at(-1)).toEqual(evidence.visualEvidence);
    // one SELECT, tenant + file + this notebook bound — the server never trusts the claim
    const link = dbMock.calls.filter((c) => /FROM workspace_file_links/.test(c.sql));
    expect(link).toHaveLength(1);
    expect(link[0].sql.trim()).toMatch(/^SELECT/i);
    // The link must be a PHOTO link — "some link exists" is not the proof.
    expect(link[0].sql).toMatch(/l\.role = 'photo'/);
    expect(link[0].values).toEqual([TENANT, FILE, "equipment_notebook", NB]);
  });

  it("capturedAt is DERIVED from the file row: the client's 1999 timestamp is ignored, never persisted", async () => {
    dbMock.handlers = [LINKED];
    const fr = await frames(await POST(req({ message: "q", sourceDocIds: [DOC_A], visualEvidence: VE }), params));
    const entry = fr.find((f) => f.kind === "evidence")!.visualEvidence as { capturedAt: string };
    expect(entry.capturedAt).toBe(CAPTURED);
    expect(entry.capturedAt).not.toContain("1999");
    expect(persistedTurn<{ evidence: { capturedAt?: string }[] }>().evidence.at(-1)!.capturedAt).toBe(CAPTURED);
  });

  it("a claim with NO capturedAt at all still verifies (the field is compatibility-only)", async () => {
    dbMock.handlers = [LINKED];
    const fr = await frames(await POST(req({ message: "q", sourceDocIds: [DOC_A], visualEvidence: { fileId: FILE } }), params));
    expect(fr.find((f) => f.kind === "evidence")!.visualEvidence).toEqual({
      kind: "visual_observation",
      fileId: FILE,
      capturedAt: CAPTURED,
      provenance: "phone_photo",
    });
  });

  it("a linked role='manual' PDF cannot be claimed as visual evidence: the role predicate excludes it → no entry", async () => {
    // The role predicate lives in SQL, so a non-photo link simply does not
    // match — modelled here by the SELECT returning no row.
    dbMock.handlers = [[/FROM workspace_file_links/, { rows: [] }]];
    const fr = await frames(await POST(req({ message: "what is this?", sourceDocIds: [DOC_A], visualEvidence: VE }), params));
    expect(fr.find((f) => f.kind === "status")!.status).toBe("answered");
    expect(fr.find((f) => f.kind === "evidence")!).not.toHaveProperty("visualEvidence");
    expect(persistedTurn<{ evidence: { kind?: string }[] }>().evidence.some((e) => e.kind === "visual_observation")).toBe(false);
  });

  it("a role='photo' link on a NON-image (application/pdf) is rejected in TS: capability is derived, not a SQL predicate", async () => {
    dbMock.handlers = [
      [/FROM workspace_file_links/, { rows: [{ file_id: FILE, mime_type: "application/pdf", filename: "manual.pdf", created_at: CAPTURED }] }],
    ];
    const fr = await frames(await POST(req({ message: "what is this?", sourceDocIds: [DOC_A], visualEvidence: VE }), params));
    expect(fr.find((f) => f.kind === "evidence")!).not.toHaveProperty("visualEvidence");
  });

  it("SVG is not a viewable raster (scriptable) → rejected even with a photo link", async () => {
    dbMock.handlers = [
      [/FROM workspace_file_links/, { rows: [{ file_id: FILE, mime_type: "image/svg+xml", filename: "led.svg", created_at: CAPTURED }] }],
    ];
    const fr = await frames(await POST(req({ message: "q", sourceDocIds: [DOC_A], visualEvidence: VE }), params));
    expect(fr.find((f) => f.kind === "evidence")!).not.toHaveProperty("visualEvidence");
  });

  it("unverified (file not linked to this notebook / foreign tenant): ignored silently, the turn is still answered", async () => {
    dbMock.handlers = []; // the link SELECT returns no row
    const res = await POST(req({ message: "what is this LED?", sourceDocIds: [DOC_A], visualEvidence: VE }), params);
    expect(res.status).toBe(200);
    const fr = await frames(res);
    expect(fr.find((f) => f.kind === "status")!.status).toBe("answered");
    expect(fr.find((f) => f.kind === "evidence")!).not.toHaveProperty("visualEvidence");
    expect(persistedTurn<{ evidence: { kind?: string }[] }>().evidence.some((e) => e.kind === "visual_observation")).toBe(false);
  });

  it("malformed claim (non-uuid / non-string fileId): no link SQL, no 4xx, no entry", async () => {
    for (const bad of [{ fileId: "../etc", capturedAt: CAPTURED }, { fileId: "" }, { fileId: 7 }]) {
      dbMock.calls = [];
      nbMock.recordTurn.mockClear();
      const res = await POST(req({ message: "q", sourceDocIds: [DOC_A], visualEvidence: bad }), params);
      expect(res.status).toBe(200);
      const fr = await frames(res);
      expect(fr.find((f) => f.kind === "evidence")!).not.toHaveProperty("visualEvidence");
      expect(dbMock.calls.some((c) => /workspace_file_links/.test(c.sql))).toBe(false);
    }
  });

  it("with machine evidence too: evidence[] carries citations, then the machine entry, then the photo", async () => {
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE, LINKED];
    const fr = await frames(await POST(req({ message: "q", sourceDocIds: [DOC_A], machineEvidence: ME, visualEvidence: VE }), params));
    const evidence = fr.find((f) => f.kind === "evidence")!;
    expect(evidence.basis).toBe("machine_history");
    expect((evidence.machineEvidence as { kind: string }).kind).toBe("machine_evidence");
    expect((evidence.visualEvidence as { kind: string }).kind).toBe("visual_observation");
    const kinds = persistedTurn<{ evidence: { kind?: string; docId?: string }[] }>().evidence.map((e) => e.kind ?? (e.docId ? "citation" : "?"));
    expect(kinds).toEqual(["citation", "machine_evidence", "visual_observation"]);
  });

  it("a failed (unserved) turn keeps only the question's photo — no citation, machine entry or basis (#4289 F4)", async () => {
    // Before #4289 a failed row dropped the photo entirely, so the technician's
    // own message lost its photo on reload. It now keeps the verified photo for
    // the QUESTION; both hydrations show no observation on a failed answer
    // (notebook-chat-utils persistedTurns, to-interaction turnsFromPersisted).
    dbMock.handlers = [LINKED];
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    const fr = await frames(await POST(req({ message: "q", sourceDocIds: [DOC_A], visualEvidence: VE }), params));
    expect(fr.find((f) => f.kind === "status")!.status).toBe("error");
    const persisted = persistedTurn<{ evidence: { kind?: string }[]; basis: string | null }>();
    expect(persisted.evidence.map((e) => e.kind)).toEqual(["visual_observation"]);
    expect(persisted.basis).toBeNull();
  });

  it("without visualEvidence: no link SQL, no key on the frame (byte-identical contract)", async () => {
    const fr = await frames(await POST(req({ message: "q", sourceDocIds: [DOC_A] }), params));
    expect(fr.find((f) => f.kind === "evidence")!).not.toHaveProperty("visualEvidence");
    expect(dbMock.calls.some((c) => /workspace_file_links/.test(c.sql))).toBe(false);
  });
});

describe("without machineEvidence — the existing contract", () => {
  it("no machine section, no machine entry, oem_documentation, no machine SQL issued", async () => {
    dbMock.handlers = [KG_HIT, EVENTS, DIFFS, STALE];
    const fr = await frames(await POST(req({ message: "what is CE10?", sourceDocIds: [DOC_A] }), params));
    const evidence = fr.find((f) => f.kind === "evidence")!;
    expect(evidence).toEqual({ kind: "evidence", basis: "oem_documentation", label: "Grounded in this notebook's sources." });
    expect(sentSystemPrompt()).not.toContain("Machine Evidence");
    expect(dbMock.calls.filter((c) => /tag_events|kg_entities|live_signal_cache/.test(c.sql))).toHaveLength(0);
    const persisted = persistedTurn<{ evidence: { docId?: string }[] }>();
    expect(persisted.evidence.every((e) => e.docId === DOC_A)).toBe(true);
  });
});


describe("notebook live machine memory (C6)", () => {
  const ask = { message: "Why is this conveyor dragging?", sourceDocIds: [DOC_A] };

  afterEach(() => vi.unstubAllEnvs());

  it("leaves a bound turn unchanged when the flag is unset", async () => {
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", undefined);
    const result = await frames(await POST(req(ask), params));
    expect(result.find((frame) => frame.kind === "status")?.status).toBe("answered");
    expect(result.find((frame) => frame.kind === "evidence")).not.toHaveProperty("machineMemory");
    expect(sentSystemPrompt()).not.toContain("LIVE TELEMETRY RULES");
    expect(dbMock.calls.some(({ sql }) => /live_signal_cache|FROM run_diff/.test(sql))).toBe(false);
  });

  it.each(["unbound", "unconfirmed"])("leaves a %s notebook on its existing path with zero extra queries", async (state) => {
    nbMock.resolveBoundAsset.mockResolvedValue(state === "unbound"
      ? { state }
      : { state: "resolved", entityId: ASSET, name: "Conveyor 1", unsPath: UNS, confirmedAt: null });
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "false");
    const baseline = await frames(await POST(req(ask), params));
    const baselineQueries = dbMock.calls.map(({ sql }) => sql);
    dbMock.calls = [];
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");

    const candidate = await frames(await POST(req(ask), params));
    expect(candidate).toEqual(baseline);
    expect(dbMock.calls.map(({ sql }) => sql)).toEqual(baselineQueries);
    expect(dbMock.calls.some(({ sql }) => /live_signal_cache|FROM run_diff/.test(sql))).toBe(false);
  });

  function signalRow(overrides: Record<string, unknown> = {}) {
    return {
      plc_tag: "Conveyor/torque_pct",
      last_value_numeric: "73",
      last_value_text: null,
      last_value_bool: null,
      last_seen_at: new Date(Date.now() - 1_000).toISOString(),
      simulated: false,
      expected_freshness_seconds: 15,
      uns_path: UNS,
      latest_quality: "good",
      freshness_status: "live",
      ...overrides,
    };
  }

  function liveSignal(overrides: Record<string, unknown> = {}): Handler {
    return [/FROM live_signal_cache/, { rows: [signalRow(overrides)] }];
  }

  it("sends fresh readings and the run diff to the provider alongside manual evidence, and records draft provenance", async () => {
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");
    const diffId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    dbMock.handlers = [
      liveSignal(),
      [/FROM run_diff/, { rows: [{
        diff_id: diffId,
        tag_path: "Conveyor/torque_pct",
        severity: "warning",
        diff_type: "A5",
        observed: "73",
        baseline: "34",
        event_timestamp: new Date(Date.now() - 2_000).toISOString(),
        metadata: { title: "Torque deviation" },
      }] }],
      [/FROM cmms_equipment/, { rows: [{ id: ASSET }] }],
    ];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      providerStream("Live telemetry: Conveyor/torque_pct = 73\n\nSee the drive manual [1]."),
      { status: 200 },
    )));
    const result = await frames(await POST(req(ask), params));
    expect(result.find((frame) => frame.kind === "status")?.status).toBe("answered");
    const evidence = result.find((frame) => frame.kind === "evidence");
    expect(evidence).toMatchObject({
      basis: "live_machine_evidence",
      machineMemory: { freshness: "live", sourceRunDiffId: diffId, equipmentId: ASSET },
    });
    expect(result.find((frame) => frame.kind === "sources")?.citations).toEqual([
      expect.objectContaining({ docId: DOC_A, page: 4 }),
    ]);
    const [, chunks, context] = ragMock.buildManualUserContent.mock.calls.at(-1)!;
    expect(chunks).toEqual([CHUNK]);
    expect(context).toMatch(/live_telemetry/i);
    expect(context).toContain("73");
    expect(context).toContain("Torque deviation");
    expect(persistedTurn<{ evidence: unknown[] }>().evidence).toContainEqual({
      kind: "notebook_live_machine_memory",
      snapshot: evidence?.machineMemory,
    });
    expect(persistedTurn<{ basis: string }>().basis).toBe("live_machine_evidence");
    expect(dbMock.calls.find(({ sql }) => /FROM live_signal_cache/.test(sql))?.values.slice(0, 2)).toEqual([TENANT, UNS]);
    expect(dbMock.calls.find(({ sql }) => /FROM run_diff/.test(sql))?.values).toEqual([TENANT, UNS]);
  });

  it.each([
    ["live", "Can you tell me whether the E-stop is engaged?"],
    ["live", "Is the E-stop pressed on this conveyor?"],
    ["live", "Is the E-stop on this conveyor pressed?"],
    ["live", "Has the E-stop been pressed?"],
    ["live", "Is the E-stop button down?"],
    ["live", "Are any E-stops pressed?"],
    ["live", "Is the guard door open?"],
    ["mixed", "Please check if the emergency stop button is pressed."],
    ["stale", "Is the E-stop active right now?"],
    ["unavailable", "What's the current state of the safety interlock?"],
    ["live", "Has the fault alarm cleared?"],
  ])("requires local confirmation with %s telemetry for %s", async (freshness, message) => {
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");
    const estop = {
      plc_tag: "Conveyor/estop_status",
      last_value_numeric: null,
      last_value_bool: true,
    };
    const badEstop = signalRow({ ...estop, latest_quality: "bad", freshness_status: "stale" });
    const signals = freshness === "live" ? [signalRow(estop)]
      : freshness === "mixed" ? [signalRow(), badEstop]
      : freshness === "stale" ? [badEstop]
      : [];
    dbMock.handlers = [[/FROM live_signal_cache/, { rows: signals }]];

    const result = await frames(await POST(req({ ...ask, message }), params));
    const expectedFreshness = freshness === "mixed" ? "live" : freshness;
    const evidence = result.find((frame) => frame.kind === "evidence");
    expect(evidence?.machineMemory).toMatchObject({ freshness: expectedFreshness, sourceRunDiffId: null });
    expect(evidence?.basis).not.toBe("live_machine_evidence");
    expect(JSON.stringify(evidence?.machineMemory ?? {})).not.toContain("estop_status");
    expect(result.find((frame) => frame.kind === "status")).toMatchObject({
      status: "insufficient_evidence",
      message: expect.stringContaining("Check the machine’s local status display from a safe position."),
    });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    if (signals.length === 0 || freshness === "stale") {
      expect(dbMock.calls.some(({ sql }) => /FROM run_diff/.test(sql))).toBe(false);
    }
  });

  it("withholds fresh E-stop readings from streamed frame, saved turn, reload, and replay on local-verification turns (#6353 R3 F2/F7)", async () => {
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");
    const clientRequestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01";
    const diffId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    dbMock.handlers = [
      [/FROM live_signal_cache/, { rows: [
        signalRow({ plc_tag: "Conveyor/EStopActive", last_value_numeric: null, last_value_bool: true }),
        signalRow({ plc_tag: "Conveyor/SafetyInterlockOK", last_value_numeric: null, last_value_bool: true }),
        signalRow(),
      ] }],
      [/FROM run_diff/, { rows: [{
        diff_id: diffId,
        tag_path: "Conveyor/EStopActive",
        severity: "warning",
        diff_type: "A5",
        event_timestamp: new Date(Date.now() - 2_000).toISOString(),
        metadata: { title: "E-stop changed" },
      }] }],
    ];
    const withheld = /EStopActive|SafetyInterlockOK|"value"\s*:\s*"true"|E-stop changed|cccccccc-cccc/i;

    const result = await frames(await POST(req({ ...ask, message: "Has the E-stop been pressed?", clientRequestId }), params));
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(result.find((frame) => frame.kind === "status")).toMatchObject({
      status: "insufficient_evidence",
      message: expect.stringContaining("Check the machine’s local status display from a safe position."),
    });
    const streamedMemory = result.find((frame) => frame.kind === "evidence")?.machineMemory as Record<string, unknown> | undefined;
    expect(streamedMemory).toMatchObject({ freshness: "live", sourceRunDiffId: null });
    expect(streamedMemory?.observations).toBeUndefined();
    expect(JSON.stringify(streamedMemory)).not.toMatch(withheld);

    const saved = persistedTurn<{
      question: string;
      answerStatus: "answered" | "insufficient_evidence" | "error";
      answerText: string | null;
      enabledSourceDocIds: string[];
      evidence: unknown[];
      model: string | null;
      basis: string | null;
    }>();
    expect(JSON.stringify(saved.evidence)).not.toMatch(withheld);

    const [, reloadedAnswer] = turnsFromPersisted({
      id: "saved-estop-turn",
      question: saved.question,
      answerStatus: saved.answerStatus,
      answerText: saved.answerText,
      evidence: saved.evidence as never,
      basis: saved.basis,
    }, {
      notebookId: NB,
      threadId: "thread-1",
      title: "Conveyor 1",
      asset: { id: ASSET, name: "Conveyor 1" },
      identityConfirmed: true,
      capturedAt: new Date().toISOString(),
    });
    expect(reloadedAnswer.machineMemory?.observations).toBeUndefined();
    expect(JSON.stringify(reloadedAnswer.machineMemory ?? {})).not.toMatch(withheld);

    nbMock.claimNotebookTurnRequest.mockResolvedValueOnce({
      status: "replay",
      turn: { id: "saved-estop-turn", ...saved },
    });
    const replayResult = await frames(await POST(req({ ...ask, message: "Has the E-stop been pressed?", clientRequestId }), params));
    const replayMemory = replayResult.find((frame) => frame.kind === "evidence")?.machineMemory as Record<string, unknown> | undefined;
    expect(replayMemory?.observations).toBeUndefined();
    expect(JSON.stringify(replayMemory ?? {})).not.toMatch(withheld);
  });

  it("keeps educational E-stop questions on the normal documentation path", async () => {
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");
    dbMock.handlers = [[/FROM live_signal_cache/, { rows: [
      signalRow({ plc_tag: "Conveyor/EStopActive", last_value_numeric: null, last_value_bool: true }),
      signalRow(),
    ] }]];
    const result = await frames(await POST(req({ ...ask, message: "What is an E-stop used for?" }), params));
    expect(result.find((frame) => frame.kind === "status")?.status).toBe("answered");
    expect(vi.mocked(fetch)).toHaveBeenCalled();
    const [, , context] = ragMock.buildManualUserContent.mock.calls.at(-1)!;
    expect(context).toContain("Conveyor/torque_pct");
    expect(context).not.toContain("EStopActive");
  });

  it.each([
    ["Conveyor/cabinet_temperature", "Live telemetry does not include conveyor speed. Look for possible causes."],
    ["Conveyor/cabinet_temperature", "Live telemetry: Conveyor/cabinet_temperature = 73"],
    ["Conveyor/speed", "Live telemetry does not show why the conveyor stopped."],
    ["Conveyor/speed", "Live telemetry: Conveyor/speed = 730"],
  ])("retains the fresh %s snapshot without awarding live basis for %s", async (plc_tag, answer) => {
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");
    dbMock.handlers = [liveSignal({ plc_tag })];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(providerStream(answer), { status: 200 })));

    const result = await frames(await POST(req({ ...ask, message: "Why has this conveyor stopped?" }), params));
    expect(result.find((frame) => frame.kind === "status")?.status).toBe("answered");
    expect(result.find((frame) => frame.kind === "evidence")).toMatchObject({
      basis: "general_reasoning",
      machineMemory: { freshness: "live" },
    });
    expect(persistedTurn<{ basis: string; evidence: { kind?: string }[] }>()).toMatchObject({
      basis: "general_reasoning",
      evidence: expect.arrayContaining([expect.objectContaining({ kind: "notebook_live_machine_memory" })]),
    });
  });

  it("keeps guidance and marks a failed telemetry read as unavailable", async () => {
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");
    dbMock.handlers = [[/FROM live_signal_cache/, () => { throw new Error("temporary database error"); }]];
    const result = await frames(await POST(req(ask), params));
    expect(result.find((frame) => frame.kind === "status")?.status).toBe("answered");
    expect(result.find((frame) => frame.kind === "evidence")?.machineMemory).toMatchObject({
      freshness: "unavailable",
      sourceRunDiffId: null,
    });
    expect(sentSystemPrompt()).toContain("leave current E-stop, fault and machine state unverified");
  });

  it("keeps live attribution on the echoed observation without grounding an unsupported diagnosis (#6353 R2 F3)", async () => {
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");
    dbMock.handlers = [liveSignal()];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      providerStream("Live telemetry: Conveyor/torque_pct = 73\n\nTelemetry confirms a seized bearing on this conveyor."),
      { status: 200 },
    )));

    const result = await frames(await POST(req({ ...ask, message: "Why is this conveyor dragging?" }), params));
    expect(result.find((frame) => frame.kind === "status")?.status).toBe("answered");
    const evidence = result.find((frame) => frame.kind === "evidence");
    expect(evidence).toMatchObject({
      basis: "general_reasoning",
      label: expect.stringMatching(/general reasoning/i),
      machineMemory: {
        freshness: "live",
        observations: [expect.objectContaining({ tag: "Conveyor/torque_pct", value: "73", quality: "good" })],
      },
    });
    expect(persistedTurn<{ basis: string; evidence: unknown[] }>()).toMatchObject({
      basis: "general_reasoning",
      evidence: expect.arrayContaining([
        expect.objectContaining({
          kind: "notebook_live_machine_memory",
          snapshot: expect.objectContaining({
            freshness: "live",
            observations: [expect.objectContaining({ tag: "Conveyor/torque_pct", value: "73", quality: "good" })],
          }),
        }),
      ]),
    });
  });

  it.each(["## Confirmed cause: seized bearing", "## Quality: bearing seized"])(
    "downgrades unsupported heading %s while retaining live observation provenance",
    async (heading) => {
      vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");
      dbMock.handlers = [liveSignal()];
      vi.stubGlobal("fetch", vi.fn(async () => new Response(
        providerStream(`Live telemetry: Conveyor/torque_pct = 73\n\n${heading}`),
        { status: 200 },
      )));

      const result = await frames(await POST(req({ ...ask, message: "Why is this conveyor dragging?" }), params));
      expect(result.find((frame) => frame.kind === "status")?.status).toBe("answered");
      const evidence = result.find((frame) => frame.kind === "evidence");
      expect(evidence).toMatchObject({
        basis: "general_reasoning",
        machineMemory: {
          freshness: "live",
          observations: [expect.objectContaining({ tag: "Conveyor/torque_pct", value: "73", quality: "good" })],
        },
      });
      expect(persistedTurn<{ basis: string; evidence: unknown[] }>()).toMatchObject({
        basis: "general_reasoning",
        evidence: expect.arrayContaining([
          expect.objectContaining({
            kind: "notebook_live_machine_memory",
            snapshot: expect.objectContaining({
              freshness: "live",
              observations: [expect.objectContaining({ tag: "Conveyor/torque_pct", value: "73", quality: "good" })],
            }),
          }),
        ]),
      });
    },
  );

  it("persists cited observation value and age across cache updates on reload and replay (#6353 R2 F4)", async () => {
    vi.stubEnv("NOTEBOOK_LIVE_MACHINE_MEMORY_ENABLED", "true");
    const clientRequestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const newerTempAt = new Date(Date.now() - 2_000).toISOString();
    const olderTorqueAt = new Date(Date.now() - 42_000).toISOString();
    dbMock.handlers = [[/FROM live_signal_cache/, {
      rows: [
        signalRow({ plc_tag: "Conveyor/cabinet_temperature", last_value_numeric: "28", last_seen_at: newerTempAt, expected_freshness_seconds: 60 }),
        signalRow({ plc_tag: "Conveyor/torque_pct", last_value_numeric: "73", last_seen_at: olderTorqueAt, expected_freshness_seconds: 60 }),
      ],
    }]];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      providerStream("Live telemetry: Conveyor/torque_pct = 73\n\nSee the drive manual [1]."),
      { status: 200 },
    )));

    const firstResult = await frames(await POST(req({ ...ask, message: "Why is this conveyor dragging?", clientRequestId }), params));
    const firstEvidence = firstResult.find((frame) => frame.kind === "evidence");
    expect(firstEvidence).toMatchObject({
      basis: "live_machine_evidence",
      machineMemory: {
        freshness: "live",
        ageSeconds: expect.any(Number),
        observations: [expect.objectContaining({ tag: "Conveyor/torque_pct", value: "73", receivedAt: olderTorqueAt, quality: "good" })],
      },
    });
    const firstSnapshot = firstEvidence?.machineMemory as { ageSeconds: number; observations: { ageSeconds: number }[] };
    expect(firstSnapshot.ageSeconds).toBeGreaterThanOrEqual(40);
    expect(firstSnapshot.observations[0].ageSeconds).toBeGreaterThanOrEqual(40);

    // Advance the live cache to a brand-new, different torque reading.
    const saved = persistedTurn<{
      question: string;
      answerStatus: "answered" | "insufficient_evidence" | "error";
      answerText: string | null;
      enabledSourceDocIds: string[];
      evidence: unknown[];
      model: string | null;
      basis: string | null;
    }>();
    dbMock.handlers = [[/FROM live_signal_cache/, {
      rows: [signalRow({ plc_tag: "Conveyor/torque_pct", last_value_numeric: "15", last_seen_at: new Date(Date.now() - 1_000).toISOString() })],
    }]];

    // Reload from persisted turn recovers original 73 / 42s sample.
    const [, reloadedAnswer] = turnsFromPersisted({
      id: "saved-turn-1",
      question: saved.question,
      answerStatus: saved.answerStatus,
      answerText: saved.answerText,
      evidence: saved.evidence as never,
      basis: saved.basis,
    }, {
      notebookId: NB,
      threadId: "thread-1",
      title: "Conveyor 1",
      asset: { id: ASSET, name: "Conveyor 1" },
      identityConfirmed: true,
      capturedAt: new Date().toISOString(),
    });
    expect(reloadedAnswer.machineMemory).toEqual(firstEvidence?.machineMemory);

    // Idempotent replay serves the exact original persisted snapshot regardless of cache updates.
    nbMock.claimNotebookTurnRequest.mockResolvedValueOnce({
      status: "replay",
      turn: { id: "saved-turn-1", ...saved },
    });
    const replayResult = await frames(await POST(req({ ...ask, message: "Why is this conveyor dragging?", clientRequestId }), params));
    const replayMemory = replayResult.find((frame) => frame.kind === "evidence" && frame.machineMemory)?.machineMemory;
    expect(replayMemory).toEqual(firstEvidence?.machineMemory);
  });
});
