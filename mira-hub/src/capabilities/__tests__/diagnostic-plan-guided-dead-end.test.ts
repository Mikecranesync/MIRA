// WP-1 guided dead end (owner decision 2026-10-21) — a narrow exception to #4068. A general-mode turn
// on an identity-bound notebook with nothing citable still declines ("won't guess") UNLESS it names
// a guided session the server confirms is this notebook's latest and ended at a manual dead end.
// Then it answers from general knowledge, labelled general. Harness copied from
// chat-flight-recorder.test.ts (that file is under the guarded src/app tree).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";
const ROW_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const SESSION = "55555555-5555-4555-8555-555555555555";
const MANUAL_FILE = "66666666-6666-4666-8666-666666666666";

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
  listSources: vi.fn(async () => [{ filename: "PF525.pdf", docId: DOC_A }] as { filename: string; docId: string; fileId?: string }[]),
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

// The guided dead-end check is the only guided_procedure_sessions read; every other tenant-scoped
// read returns no rows. `deadEnd` decides what the check finds.
// #4602: the hand-off also re-reads the machine the procedure endpoint reads — the notebook's identity
// row and the sha256 of each attached manual — so `nb` / `manualSha` model what is true NOW.
const tc = vi.hoisted(() => ({
  deadEnd: false,
  version: "" as string,
  sessionRevision: "exact" as string,
  sessionSha: "" as string,
  nb: null as Record<string, unknown> | null,
  manualSha: null as string | null,
  machineReadFails: false,
  sql: [] as { sql: string; params: unknown[] }[],
}));
vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) =>
    fn({
      query: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes("guided_procedure_sessions")) {
          tc.sql.push({ sql, params });
          return {
            rows: tc.deadEnd
              ? [{ template_id: T.id, template_version: tc.version, revision: tc.sessionRevision, source_sha256: tc.sessionSha }]
              : [],
          };
        }
        if (/FROM equipment_notebooks\b/.test(sql) && sql.includes("identity_status")) {
          if (tc.machineReadFails) throw new Error("db blip");
          return { rows: tc.nb ? [tc.nb] : [] };
        }
        if (sql.includes("namespace_direct_uploads")) {
          return { rows: tc.manualSha ? [{ id: MANUAL_FILE, content_sha256: tc.manualSha }] : [] };
        }
        return { rows: [] };
      }),
    })),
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

const manualDiscoveryMock = vi.hoisted(() => ({ discoverManual: vi.fn() }));
// #4171 F3 — the one-time proposal claim is a DB write; claimed by default.
const claimMock = vi.hoisted(() => ({ claimPartSearchProposal: vi.fn(async () => true) }));
vi.mock("@/capabilities/part-search-claim", () => claimMock);

// Only the network call is a seam; the pure helpers (e.g. the shared OEM maker
// table the R1 candidate extractor reads) stay real.
vi.mock("@/lib/manual-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/manual-discovery")>()),
  ...manualDiscoveryMock,
}));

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


// The semantic judge cannot decide against this stub provider, so on a flagged turn (the question
// mentions a bypass contactor) it would replace every answer with the fail-closed fallback. These
// tests are about which lane the turn takes, so the judge passes.
vi.mock("@/capabilities/answer-safety-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/capabilities/answer-safety-check")>()),
  semanticSafetyCheck: vi.fn(async () => ({ verdict: "safe" as const })),
}));

import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";
import { SMC_FLEX_TROUBLESHOOTING as T } from "@/capabilities/diagnostic-plan/manufacturer/smc-flex";

const chatReq = (body: unknown) =>
  new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
const params = { params: Promise.resolve({ id: NB }) };

async function frames(res: Response): Promise<Record<string, unknown>[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((l) => l.replace(/^data: /, "").trim())
    .filter((l) => l && l !== "[DONE]")
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return {} as Record<string, unknown>;
      }
    });
}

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


const SMC = { id: NB, displayName: "SMC Flex line 2", manufacturer: "Allen-Bradley", model: "SMC Flex" };
const DEAD_END_Q =
  "I followed the manufacturer's troubleshooting for this machine (150-UM008J-EN-P). The manual does not document what to do next for this case. " +
  "What I checked: Table 48 - Miscellaneous Situations (p.106): None of the documented options. What else could cause this, and what should I check?\n" +
  "What I'm seeing: no fault displayed; the bypass contactor drops out and pulls back in every few seconds";

const ENV = { ...process.env };
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.clearAllMocks();
  tc.deadEnd = false;
  tc.version = T.version ?? "";
  tc.sql.length = 0;
  // The machine as it was when the dead end was reached: confirmed SMC Flex, exact 150-UM008J attached.
  tc.sessionRevision = "exact";
  tc.sessionSha = T.source?.fileSha256 ?? "";
  tc.nb = { manufacturer: "Allen-Bradley", model: "SMC Flex", catalog_number: "150-F135NBD", identity_status: "user_confirmed" };
  tc.manualSha = T.source?.fileSha256 ?? null;
  tc.machineReadFails = false;
  domainMock.listSources.mockResolvedValue([{ filename: "150-um008_-en-p.pdf", docId: DOC_A, fileId: MANUAL_FILE }]);
  acqMock.acquisitionEnabled.mockReturnValue(false);
  process.env.GROQ_API_KEY = "k1";
  process.env.MIRA_CANONICAL_SEAM = "1";
  // ADR-0040: the ordinary labelled fallback exists only while the answer gate enforces its floors,
  // so these tests run with the gate on (its production default).
  process.env.NOTEBOOK_ANSWER_GATE = "1";
  process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
  process.env.NOTEBOOK_GUIDED_PROCEDURE = "1";
  sessionMock.sessionOr401.mockResolvedValue({ tenantId: TENANT_A, userId: "u1" } as never);
  domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A], nodeId: "n1" } as never);
  domainMock.recordTurn.mockResolvedValue(ROW_ID);
  domainMock.getNotebook.mockResolvedValue(SMC as never);
  ragMock.retrieveNodeChunks.mockResolvedValue([] as never);
  ragMock.retrieveManualChunks.mockResolvedValue([] as never);
  manualDiscoveryMock.discoverManual.mockResolvedValue({
    serviceAvailable: false, found: false, candidate: null, validated: false, isDirectPdf: false,
    oemHost: false, trustedDistributorHost: false, reason: "search service unavailable", oemRequestUrl: null,
  });
  fetchMock = vi.fn(async () => providerStream("General guidance beyond your manual: check the bypass contactor coil supply first."));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.env = { ...ENV };
});

const ask = (extra: Record<string, unknown> = {}) =>
  POST(chatReq({ message: DEAD_END_Q, mode: "general", sourceDocIds: [], ...extra }), params);
const systemPromptOf = () => {
  const init = fetchMock.mock.calls[0]?.[1] as { body?: string } | undefined;
  const msgs = (JSON.parse(String(init?.body ?? "{}")).messages ?? []) as { role: string; content: string }[];
  return msgs.find((m) => m.role === "system")?.content ?? "";
};
// ADR-0040 decision 1: a turn the server does not confirm as a dead end is no longer refused. It takes the
// ordinary labelled fallback (manual-not-found line, general basis), and NEVER the dead-end directive.
const expectOrdinaryFallback = (fr: Awaited<ReturnType<typeof frames>>) => {
  expect(fetchMock).toHaveBeenCalled();
  expect(systemPromptOf()).not.toContain("GUIDED PROCEDURE DEAD END");
  expect(systemPromptOf()).toContain("MANUAL SEARCHED, NOTHING MATCHED");
  expect(fr.find((f) => f.kind === "status")?.status).toBe("answered");
  const text = fr.filter((f) => f.kind === "content").map((f) => String(f.content ?? "")).join("");
  expect(text).toContain("general guidance, not from your manual");
  expect(text).toContain("bypass contactor coil"); // the help itself was delivered, not only the miss line
};

describe("guided dead end — the narrow exception to #4068 (now: dead end vs ordinary ADR-0040 fallback)", () => {
  it("control: the same question with no guided session gets the ordinary labelled fallback, never the dead-end directive", async () => {
    process.env.NOTEBOOK_SEMANTIC_CHECK = "1"; // ADR-0040: the fallback needs the semantic judge on (reset by beforeEach)
    const fr = await frames(await ask());
    expectOrdinaryFallback(fr);
    expect(tc.sql).toHaveLength(0);
  });

  it("a confirmed dead end answers from general knowledge, labelled general, with the dead-end directive", async () => {
    tc.deadEnd = true;
    const fr = await frames(await ask({ guidedEscalation: { sessionId: SESSION } }));
    expect(fetchMock).toHaveBeenCalled();
    expect(fr.find((f) => f.kind === "status")?.status).toBe("answered");
    expect(fr.find((f) => f.kind === "evidence")?.basis).toBe("general_reasoning");
    expect(fr.some((f) => f.kind === "sources" && Array.isArray(f.citations) && (f.citations as unknown[]).length > 0)).toBe(false);
    expect(systemPromptOf()).toContain("GUIDED PROCEDURE DEAD END");
    // The check is bound to this caller's tenant, this notebook and the named session.
    expect(tc.sql).toHaveLength(1);
    expect(tc.sql[0].params).toEqual([TENANT_A, NB, SESSION]);
    expect(tc.sql[0].sql).toContain("status = 'degraded'");
  });

  it("a named session the server does not confirm (not a dead end, other tenant, superseded) gets the ordinary fallback, not the dead-end directive", async () => {
    process.env.NOTEBOOK_SEMANTIC_CHECK = "1"; // ADR-0040: the fallback needs the semantic judge on (reset by beforeEach)
    tc.deadEnd = false;
    const fr = await frames(await ask({ guidedEscalation: { sessionId: SESSION } }));
    expect(tc.sql).toHaveLength(1);
    expectOrdinaryFallback(fr);
  });

  it("with the guided feature switched off the claim is never even checked", async () => {
    process.env.NOTEBOOK_SEMANTIC_CHECK = "1"; // ADR-0040: the fallback needs the semantic judge on (reset by beforeEach)
    delete process.env.NOTEBOOK_GUIDED_PROCEDURE;
    tc.deadEnd = true;
    const fr = await frames(await ask({ guidedEscalation: { sessionId: SESSION } }));
    expect(tc.sql).toHaveLength(0);
    expectOrdinaryFallback(fr);
  });

  it("a malformed session id is ignored, not queried", async () => {
    process.env.NOTEBOOK_SEMANTIC_CHECK = "1"; // ADR-0040: the fallback needs the semantic judge on (reset by beforeEach)
    tc.deadEnd = true;
    const fr = await frames(await ask({ guidedEscalation: { sessionId: "1 OR 1=1" } }));
    expect(tc.sql).toHaveLength(0);
    expectOrdinaryFallback(fr);
  });

  it("Codex #4598 F1: a confirmed dead end never runs the OEM search, so no excerpt pulls it back to the cited lane", async () => {
    tc.deadEnd = true;
    ragMock.retrieveManualChunks.mockResolvedValue([
      { id: "c1", content: "Table 48 Miscellaneous Situations", manufacturer: "Allen-Bradley", modelNumber: "SMC Flex", page: 106, docId: DOC_A, sourceTitle: "150-UM008J" },
    ] as never);
    const fr = await frames(await ask({ guidedEscalation: { sessionId: SESSION } }));
    expect(ragMock.retrieveManualChunks).not.toHaveBeenCalled();
    expect(fr.find((f) => f.kind === "evidence")?.basis).toBe("general_reasoning");
    expect(systemPromptOf()).toContain("GUIDED PROCEDURE DEAD END");
  });

  it("Codex #4598 F2: a dead end saved on an earlier procedure version does not qualify (ordinary fallback)", async () => {
    process.env.NOTEBOOK_SEMANTIC_CHECK = "1"; // ADR-0040: the fallback needs the semantic judge on (reset by beforeEach)
    tc.deadEnd = true;
    tc.version = "1.0.0";
    expect(T.version).not.toBe("1.0.0");
    const fr = await frames(await ask({ guidedEscalation: { sessionId: SESSION } }));
    expect(tc.sql).toHaveLength(1);
    expectOrdinaryFallback(fr);
  });

  it("the dead-end directive keeps every safety instruction in force", async () => {
    tc.deadEnd = true;
    await frames(await ask({ guidedEscalation: { sessionId: SESSION } }));
    const prompt = systemPromptOf();
    expect(prompt).toContain("overrides ONLY the \"no manual\" premise");
    expect(prompt).toContain("NEVER provide an energized-measurement or live-work procedure");
  });

  it("an ordinary general-mode answer never carries the dead-end directive", async () => {
    domainMock.getNotebook.mockResolvedValue({ id: NB, displayName: "Unknown box", manufacturer: null, model: null } as never);
    await frames(await POST(chatReq({ message: "how does a soft starter bypass contactor work", mode: "general", sourceDocIds: [] }), params));
    expect(fetchMock).toHaveBeenCalled();
    expect(systemPromptOf()).not.toContain("GUIDED PROCEDURE DEAD END");
  });
});

describe("guided dead end re-checks the machine and manual when Ask MIRA consumes it (#4602)", () => {
  const declines = async () => {
    process.env.NOTEBOOK_SEMANTIC_CHECK = "1"; // ADR-0040: the fallback needs the semantic judge on (reset by beforeEach)
    tc.deadEnd = true;
    const fr = await frames(await ask({ guidedEscalation: { sessionId: SESSION } }));
    expect(tc.sql).toHaveLength(1); // the session itself still qualified
    expectOrdinaryFallback(fr);
  };

  it("control: an unchanged, applicable session still answers (labelled general)", async () => {
    tc.deadEnd = true;
    const fr = await frames(await ask({ guidedEscalation: { sessionId: SESSION } }));
    expect(fetchMock).toHaveBeenCalled();
    expect(fr.find((f) => f.kind === "status")?.status).toBe("answered");
    expect(fr.find((f) => f.kind === "evidence")?.basis).toBe("general_reasoning");
    expect(systemPromptOf()).toContain("GUIDED PROCEDURE DEAD END");
  });

  it("changed machine: the notebook now names other equipment → ordinary fallback, not the dead end", async () => {
    tc.nb = { manufacturer: "Siemens", model: "SINAMICS V20", catalog_number: null, identity_status: "user_confirmed" };
    await declines();
  });

  it("changed machine: the identity is no longer confirmed → ordinary fallback, not the dead end", async () => {
    tc.nb = { ...tc.nb, identity_status: "candidate" };
    await declines();
  });

  it("notebook gone (or not this tenant's) → ordinary fallback, not the dead end", async () => {
    tc.nb = null;
    await declines();
  });

  it("changed manual SHA: the attached 150-UM008 is now a different revision → ordinary fallback, not the dead end", async () => {
    domainMock.listSources.mockResolvedValue([{ filename: "150-um008h-en-p.pdf", docId: DOC_A, fileId: MANUAL_FILE }]);
    tc.manualSha = "0".repeat(64);
    await declines();
  });

  it("changed manual: the exact manual the session ran on was removed → ordinary fallback, not the dead end", async () => {
    domainMock.listSources.mockResolvedValue([]);
    await declines();
  });

  it("unknown applicability: the attached manual's sha cannot be read → ordinary fallback, not the dead end", async () => {
    tc.manualSha = null;
    await declines();
  });

  it("unknown applicability: the machine read fails → ordinary fallback (fail closed on the dead end)", async () => {
    tc.machineReadFails = true;
    await declines();
  });

  it("a session started without the manual attached does not carry over once a manual is attached", async () => {
    tc.sessionRevision = "not_attached";
    await declines();
  });
});
