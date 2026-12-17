/**
 * Universal Technician slice 1 — "Ask MIRA without an asset".
 *
 * Run: npx vitest run src/app/api/equipment-notebooks
 *
 * Spec: docs/specs/mira-technician-app-dogfood-system.md §1.1–§1.4.
 *
 * The two failure modes this pins are opposites, and both are easy to ship:
 *   1. General mode never arrives — a technician with no manual still hits
 *      `no_sources_selected` and gets nothing (§1.1 violated).
 *   2. General mode arrives by quietly loosening the Notebook — source-free
 *      model reasoning rendered as if it were an OEM citation (§1.3/§1.4
 *      violated).
 *
 * So the grounded assertions here matter as much as the general ones.
 */
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { NextRequest } from "next/server";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";

vi.mock("@/lib/session", () => ({
  sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })),
}));

const nbMock = vi.hoisted(() => ({
  validateChatSources: vi.fn(),
  getNotebook: vi.fn(),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" as const })),
  recordTurn: vi.fn(async () => undefined),
  listSources: vi.fn(async () => [] as { filename: string | null }[]),
  // 085: chat citations resolve canonical origin server-side
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => nbMock);

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  appendManualContext: vi.fn((p: string) => p),
  buildManualUserContent: vi.fn((q: string) => q),
}));
vi.mock("@/lib/manual-rag", () => ragMock);

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) => fn({ query: vi.fn() })),
}));
vi.mock("@/lib/db", () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("@/lib/inference/persist-usage", () => ({ persistTurnUsage: vi.fn(async () => undefined) }));

const seamMock = vi.hoisted(() => ({
  canonicalSeamEnabled: vi.fn(() => true),
  canonicalProviders: vi.fn(() => [{ name: "groq", url: "https://x/y", key: "k", model: "m" }]),
  buildRequestBody: vi.fn(() => ({})),
  maxOutputTokens: vi.fn(() => 1000),
  routeReasonFor: vi.fn(() => "ok"),
  exhaustedUsage: vi.fn(() => ({ status: "error" })),
  usageFrame: vi.fn(() => ({ kind: "usage", provider: "groq" })),
  usageFromRaw: vi.fn(() => ({ status: "ok" })),
  logTurnUsage: vi.fn(),
  DEFAULT_MAX_OUTPUT_TOKENS: 4000,
}));
vi.mock("@/lib/inference/canonical-cascade", () => seamMock);

import { POST } from "../route";

/** A provider SSE stream that emits `text` as one delta, then [DONE]. */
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

beforeEach(() => {
  // This suite pins its own seam (not the semantic judge, which is owned by
  // chat-answer-gate.test.ts). Iteration-9 judges EVERY served answer, so
  // disable the layer here rather than stub a judge in every test.
  process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
  vi.clearAllMocks();
  process.env.NEON_DATABASE_URL = "postgres://test";
  nbMock.getNotebook.mockResolvedValue({ id: NB, displayName: "Unknown machine" });
  nbMock.resolveBoundAsset.mockResolvedValue({ state: "unbound" });
  ragMock.retrieveNodeChunks.mockResolvedValue([]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(providerStream("Check the DC bus first."), { status: 200 })),
  );
});

describe("general mode — §1.1 the technician with nothing configured", () => {
  beforeEach(() => nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" }));

  it("answers with no sources attached, instead of 422", async () => {
    const res = await POST(req({ message: "ABB drive trips on acceleration", mode: "general" }), params);
    expect(res.status).toBe(200);
    const f = await frames(res);
    expect(f.find((x) => x.kind === "status")).toMatchObject({ status: "answered" });
    expect(f.filter((x) => x.kind === "content").map((x) => x.content).join("")).toContain("DC bus");
  });

  it("labels the answer as general reasoning, never as documentation", async () => {
    const res = await POST(req({ message: "drive trips", mode: "general" }), params);
    const ev = (await frames(res)).find((x) => x.kind === "evidence");
    expect(ev).toMatchObject({ basis: "general_reasoning" });
    expect(String(ev?.label)).toMatch(/not grounded/i);
  });

  it("ships ZERO citations even when the model emits [n] anyway", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(providerStream("Check the DC bus [1] and the fan [2]."), { status: 200 })),
    );
    const res = await POST(req({ message: "drive trips", mode: "general" }), params);
    const f = await frames(res);
    expect(f.find((x) => x.kind === "sources")).toMatchObject({ citations: [] });
    // …and the markers are stripped, so no chip renders pointing at nothing.
    const answer = f.filter((x) => x.kind === "content").map((x) => x.content).join("");
    expect(answer).not.toMatch(/\[\d+\]/);
  });

  it("reads no sources at all — no retrieval SQL", async () => {
    await POST(req({ message: "drive trips", mode: "general" }), params);
    expect(ragMock.retrieveNodeChunks).not.toHaveBeenCalled();
  });

  it("still flags safety (banner above the answer), but no longer hard-stops or skips the provider (owner decision 2026-09-27)", async () => {
    const res = await POST(
      req({ message: "there is smoke from the drive panel, what do I check", mode: "general" }),
      params,
    );
    const f = await frames(res);
    expect(f.find((x) => x.kind === "safety")).toBeUndefined();
    expect(fetch).toHaveBeenCalled();
    const content = f.filter((x) => x.kind === "content").map((x) => String(x.content ?? "")).join("");
    expect(content).toContain("⚠️");
    expect(content).toContain("Check the DC bus first.");
  });

  it("proves the notebook is the caller's before spending a provider call", async () => {
    // no_sources_selected is returned before any DB read, so it cannot stand in
    // for ownership — otherwise any notebook id spends this tenant's budget.
    nbMock.getNotebook.mockResolvedValue(null);
    const res = await POST(req({ message: "drive trips", mode: "general" }), params);
    expect(res.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("grounded mode — §1.4 unchanged by any of this", () => {
  it("still refuses a source-free notebook rather than answering generally", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    const res = await POST(req({ message: "drive trips" }), params); // no mode
    expect(res.status).toBe(422);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("still abstains with sources selected but nothing retrieved — no provider call", async () => {
    // ADR-0040: with the answer gate on, this miss is labelled general help (both-sides suite in
    // chat-flight-recorder). This test pins the refusal path, run here under the rollback lever.
    vi.stubEnv("NOTEBOOK_ANSWER_GATE", "0");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: ["d1"], nodeId: "n1" });
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    const res = await POST(req({ message: "what is P042" }), params);
    const f = await frames(res);
    expect(f.find((x) => x.kind === "status")).toMatchObject({ status: "insufficient_evidence" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("basis persistence (084 / #3387) — the badge must survive reload", () => {
  it("persists general_reasoning on a served general turn", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    await (await POST(req({ message: "drive trips", mode: "general" }), params)).text();
    expect(nbMock.recordTurn).toHaveBeenCalledWith(
      expect.any(String),
      NB,
      expect.objectContaining({ basis: "general_reasoning", answerStatus: "answered" }),
    );
  });

  it("persists oem_documentation on a served grounded turn — exactly what the frame streamed", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: ["d1"], nodeId: "n1" });
    ragMock.retrieveNodeChunks.mockResolvedValue([
      { docId: "d1", filename: "PF525.pdf", page: 87, content: "Fault F004 is DC bus undervoltage." },
    ]);
    // The documentation badge is earned by a shipped citation (2026-09-22: a
    // grounded answer that cites nothing must not imply the manual backed it).
    vi.stubGlobal("fetch", vi.fn(async () => new Response(providerStream("F004 is DC bus undervoltage [1]."), { status: 200 })));
    await (await POST(req({ message: "what is F004" }), params)).text();
    expect(nbMock.recordTurn).toHaveBeenCalledWith(
      expect.any(String),
      NB,
      expect.objectContaining({ basis: "oem_documentation", answerStatus: "answered" }),
    );
  });

  it("a grounded refusal makes NO basis claim", async () => {
    // ADR-0040: with the answer gate on, this miss is labelled general help (both-sides suite in
    // chat-flight-recorder). This test pins the refusal path, run here under the rollback lever.
    vi.stubEnv("NOTEBOOK_ANSWER_GATE", "0");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: ["d1"], nodeId: "n1" });
    ragMock.retrieveNodeChunks.mockResolvedValue([]);
    await POST(req({ message: "unanswerable" }), params);
    const call = nbMock.recordTurn.mock.calls.at(-1) as unknown[] | undefined;
    const turn = call?.[2] as { answerStatus?: string; basis?: string | null } | undefined;
    expect(turn?.answerStatus).toBe("insufficient_evidence");
    expect(turn?.basis ?? null).toBeNull();
  });
});

describe("#6484 — cleaned-empty provider fallback resets the general-mode bracket stripper", () => {
  it("preserves fenced-code literal [2] from fallback provider after primary emits only [1]", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
    seamMock.canonicalProviders.mockReturnValue([
      { name: "openai", url: "https://provider-a/chat", key: "k1", model: "m1" },
      { name: "openrouter", url: "https://provider-b/chat", key: "k2", model: "m2" },
    ]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(providerStream("[1]"), { status: 200 }))
      .mockResolvedValueOnce(new Response(providerStream("~~~\n[2]\n~~~\n"), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await POST(req({ message: "show sample PLC array syntax", mode: "general" }), params);
    expect(res.status).toBe(200);
    const f = await frames(res);
    const liveAnswer = f
      .filter((x) => x.kind === "content")
      .map((x) => String(x.content ?? ""))
      .join("");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(liveAnswer).toContain("~~~\n[2]\n~~~");
    const call = nbMock.recordTurn.mock.calls.at(-1) as unknown[] | undefined;
    const turn = call?.[2] as { answerText?: string } | undefined;
    expect(turn?.answerText).toContain("~~~\n[2]\n~~~");
  });
});

describe("#5630 — honest notebook abstention uses a neutral 'Not in this notebook's sources' label", () => {
  it("labels a zero-citation grounded abstention as 'Not in this notebook's sources.' instead of 'General guidance'", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: ["d1"], nodeId: "n1" });
    ragMock.retrieveNodeChunks.mockResolvedValue([
      {
        docId: "d1",
        filename: "LXM32A_CANopen.pdf",
        page: 61,
        content: "Error code object 603F hex: see the drive user guide Troubleshooting chapter.",
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            providerStream("The supplied excerpts do not list error code 7110, so I cannot confirm its meaning."),
            { status: 200 },
          ),
      ),
    );

    const res = await POST(req({ message: "What does error code 7110 mean on this drive?" }), params);
    const f = await frames(res);
    const ev = f.find((x) => x.kind === "evidence");
    expect(ev?.label).toBe("Not in this notebook's sources.");
    expect(String(ev?.label)).not.toMatch(/General guidance/i);
  });
});
