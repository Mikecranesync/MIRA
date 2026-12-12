/**
 * #6443 — general-mode streaming citation cleanup must keep inline and fenced
 * code literals intact across arbitrary provider delta splits, with identical
 * live SSE content and persisted turn text.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { __testing__installInMemoryExporter } from "@/capabilities/observability/tracing";
import { stripOrphanCitationMarkers } from "@/capabilities/answer-shape";
import { resetOpenAiRunBudgetForTests } from "@/capabilities/openai-run-budget";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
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
    displayName: "General Bench",
    manufacturer: null,
    model: null,
  })),
  listSources: vi.fn(async () => [] as unknown[]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => domainMock);

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  retrieveManualChunks: vi.fn(async () => [] as unknown[]),
  retrieveCitedPageChunks: vi.fn(async () => [] as unknown[]),
}));
vi.mock("@/lib/manual-rag", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/manual-rag")>()),
  ...ragMock,
}));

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
  photoLinkedToTarget: vi.fn(async () => null),
}));
vi.mock("@/lib/workspace-files", () => filesMock);

vi.mock("@/lib/visual-evidence-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/visual-evidence-context")>()),
  loadVisualEvidenceForPhoto: vi.fn(async () => null),
  loadRecentLookObservations: vi.fn(async () => []),
}));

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

import { makeGeneralBracketStripper, POST } from "@/app/api/equipment-notebooks/[id]/chat/route";

const chatReq = (body: unknown) =>
  new NextRequest("http://test/api/equipment-notebooks/nb/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
const params = { params: Promise.resolve({ id: NB }) };

function providerDeltas(deltas: readonly string[]): Response {
  const chunks = [
    ...deltas.map((content) => `data: ${JSON.stringify({ id: "resp-1", choices: [{ delta: { content } }] })}\n\n`),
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
  resetOpenAiRunBudgetForTests();
  process.env.OPENAI_API_KEY = "k0";
  for (const k of ["OPENROUTER_API_KEY", "GROQ_API_KEY", "CEREBRAS_API_KEY", "TOGETHERAI_API_KEY", "OPENAI_RUN_BUDGET_USD", "MIRA_JEV_SHADOW"]) delete process.env[k];
  process.env.MIRA_CANONICAL_SEAM = "1";
  process.env.NOTEBOOK_ANSWER_GATE = "0";
  process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
  sessionMock.sessionOr401.mockResolvedValue({ tenantId: TENANT_A, userId: "u1" } as never);
  domainMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [], nodeId: "n1" } as never);
  domainMock.recordTurn.mockResolvedValue(ROW_ID);
  ragMock.retrieveNodeChunks.mockResolvedValue([] as never);
  ragMock.retrieveManualChunks.mockResolvedValue([] as never);
});
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.env = { ...ENV };
  resetOpenAiRunBudgetForTests();
  vi.unstubAllGlobals();
});

describe("makeGeneralBracketStripper — code-span and fence state across deltas (#6443)", () => {
  it("preserves `[1]` when split across deltas while stripping separate prose markers", () => {
    const s = makeGeneralBracketStripper();
    const out = s.push("Use `[1") + s.push("]` as shorthand [2].") + s.flush();
    expect(out).toBe("Use `[1]` as shorthand.");
  });

  it("matches stripOrphanCitationMarkers for every 1-char split across inline, fenced, and edge-case markdown", () => {
    const samples = [
      "Use `[1]` as shorthand [2].",
      "`[1]`",
      "Use ``inner `tick` [1]`` and drop [2] but keep arr[3] and [4](/docs).",
      "See:\n```ts\nconst slot = [1];\n```\nAfter [2].",
      "See:\n~~~\n[1]\n~~~\nAfter [2].",
      "> ~~~\n> [1]\n> ~~~\nOutside [2].",
      "> ~~~\n> unclosed [1]\n\nAfter blockquote [2].",
      "- ```\n  [1]\n  ```\n- Next [2].",
      "Unclosed `tick [1] then ``kept [2]`` then [3].",
      "```info`notfence\n[1]\n```\nAfter [2].",
      "[1]```\ncode [2]\n```",
    ];

    for (const sample of samples) {
      const expected = stripOrphanCitationMarkers(sample, []);
      // 1-char splits stress every boundary (backticks, fences, brackets, newlines, identifiers).
      const charStripper = makeGeneralBracketStripper();
      let charOut = "";
      for (const ch of sample) charOut += charStripper.push(ch);
      charOut += charStripper.flush();
      expect(charOut, `1-char split failed for: ${JSON.stringify(sample)}`).toBe(expected);

      // Every single 2-way split point.
      for (let cut = 1; cut < sample.length; cut++) {
        const pairStripper = makeGeneralBracketStripper();
        const pairOut = pairStripper.push(sample.slice(0, cut)) + pairStripper.push(sample.slice(cut)) + pairStripper.flush();
        expect(pairOut, `2-way split at ${cut} failed for: ${JSON.stringify(sample)}`).toBe(expected);
      }
    }
  });
});

describe("POST /api/equipment-notebooks/[id]/chat — ungrounded split code spans (#6443)", () => {
  async function runTurn(deltas: readonly string[]) {
    domainMock.recordTurn.mockClear();
    persistMock.persistTurnUsage.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => providerDeltas(deltas)));
    const text = await (await POST(chatReq({ message: "What is shorthand slot notation in a PLC?", mode: "general" }), params)).text();
    await vi.waitFor(() => expect(domainMock.recordTurn).toHaveBeenCalledTimes(1));
    const live = text
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)) as { kind?: string; content?: string })
      .filter((f) => f.kind === "content")
      .map((f) => f.content ?? "")
      .join("");
    const persisted =
      (domainMock.recordTurn.mock.calls as unknown as Array<[unknown, unknown, { answerText?: string }]>)[0]?.[2]?.answerText ?? "";
    return { raw: text, live, persisted };
  }

  it("produces identical live and persisted text for single-delta vs split-delta inline and fenced code spans", async () => {
    const full = "Use `[1]` as shorthand [2].\n```txt\n[3]\n```\nDone [4].";
    const single = await runTurn([full]);
    const split = await runTurn(["Use `[1", "]` as shorth", "and [2].\n``", "`txt\n[3", "]\n``", "`\nDone [", "4]."]);

    expect(single.live, single.raw).toBe("Use `[1]` as shorthand.\n```txt\n[3]\n```\nDone.");
    expect(single.persisted).toBe(single.live);
    expect(split.live).toBe(single.live);
    expect(split.persisted).toBe(single.persisted);
  });

  it("also stays identical with NOTEBOOK_ANSWER_GATE=1 enabled", async () => {
    process.env.NOTEBOOK_ANSWER_GATE = "1";
    const full = "Use `[1]` as shorthand [2].";
    const single = await runTurn([full]);
    const split = await runTurn(["Use `[1", "]` as shorthand [2]."]);

    expect(single.live).toBe("Use `[1]` as shorthand.");
    expect(single.persisted).toBe(single.live);
    expect(split.live).toBe(single.live);
    expect(split.persisted).toBe(single.persisted);
  });

  it("still emits and persists a code-only ungrounded reply buffered until flush", async () => {
    const split = await runTurn(["`[1", "]`"]);
    expect(split.live).toBe("`[1]`");
    expect(split.persisted).toBe("`[1]`");
  });
});
