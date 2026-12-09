/**
 * #4687 — truthful chat progress. With MIRA_CHAT_PROGRESS=1 AND a client that opts in with
 * `x-mira-progress: 1`, the route opens the SSE response immediately and emits a `progress`
 * frame at the moment each real stage starts (identity → retrieval → page check → generation → answer check).
 * Everyone else gets the exact stream they got before.
 *
 * Run: npx vitest run src/capabilities/__tests__/chat-progress-route.test.ts
 * Harness copied from energized-work-hard-stop.test.ts (same mocks, same ASK for the stop path).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const DOC_A = "33333333-3333-4333-8333-333333333333";

vi.mock("@/lib/session", () => ({
  sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })),
}));

const nbMock = vi.hoisted(() => ({
  claimNotebookTurnRequest: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    status: "claimed" as const,
    claimToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    createdAt: "2026-12-08T02:00:00.123456Z",
  })),
  abandonNotebookTurnRequest: vi.fn(async () => undefined),
  validateChatSources: vi.fn(),
  getNotebook: vi.fn(),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" as const })),
  recordTurn: vi.fn(async () => undefined),
  listSources: vi.fn(async () => [] as { filename: string | null }[]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => nbMock);

const TORQUE_CHUNK = {
  content: "Remove the four cover screws (M4). Tighten the cover screws to 10 in-lb (1.1 N·m) on reassembly.",
  docId: DOC_A,
  manufacturer: "",
  modelNumber: "",
  sourceUrl: "node-doc/u1/gs10_manual.pdf",
  sourcePage: 43,
  pageLabel: "4-3",
  chunkIndex: null,
  title: "GS10 User Manual.pdf",
  rank: 0.4,
  verified: true,
};
const LOCKOUT_CHUNK = {
  ...TORQUE_CHUNK,
  content:
    "WARNING! Hazardous voltage. Disconnect all power to the drive and wait at least 5 minutes for the DC bus capacitors to discharge before servicing. Lock out and tag out the disconnect.",
  sourcePage: 25,
  pageLabel: "2-15",
  rank: 0.3,
};

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []),
  retrieveManualChunks: vi.fn(async () => [] as unknown[]),
  appendManualContext: vi.fn((p: string) => p),
  buildManualUserContent: vi.fn((q: string) => q),
  neutralizeReferenceText: vi.fn((t: string) => t),
}));
vi.mock("@/lib/manual-rag", () => ragMock);

const filesMock = vi.hoisted(() => ({
  photoLinkedToTarget: vi.fn(async (): Promise<{ fileId: string; capturedAt: string } | null> => null),
}));
vi.mock("@/lib/workspace-files", () => filesMock);

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) =>
    fn({ query: vi.fn(async () => ({ rows: [] })) }),
  ),
}));
vi.mock("@/lib/db", () => ({ default: {
  query: vi.fn(async () => ({ rows: [] })),
  connect: vi.fn(async () => ({ release: vi.fn() })),
} }));
// #6048: a committed turn is closed by the usage write even when delivery fails (no longer by
// endRoot's bare closeTurn). The two writers are recorded apart (Codex round 2 on #6082, F7):
// this mock used to return nothing, which the route reads as a failed write, so the turn was
// then closed a second time by the fallback close and a test could not tell which one ran.
vi.mock("@/lib/inference/persist-usage", () => ({
  persistTurnUsage: vi.fn(async (meta: { outcome?: string }) => {
    lifecycleSpy.usageWrites.push(String(meta.outcome));
    return { persisted: true as const, traceId: "trace-1" };
  }),
}));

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

const ingressMock = vi.hoisted(() => ({
  recordArrival: vi.fn(async () => undefined),
  recordResponse: vi.fn<(r: { httpStatus: number; tenantId: string | null }) => Promise<undefined>>(async () => undefined),
}));
const lifecycleSpy = vi.hoisted(() => ({ usageWrites: [] as string[], fallbackCloses: [] as string[] }));
vi.mock("@/capabilities/observability/turn-lifecycle", async (orig) => {
  const real = await orig<typeof import("@/capabilities/observability/turn-lifecycle")>();
  return {
    ...real,
    closeTurn: vi.fn((o: Parameters<typeof real.closeTurn>[0]) => {
      lifecycleSpy.fallbackCloses.push(String(o.outcome));
      return real.closeTurn(o);
    }),
  };
});
vi.mock("@/capabilities/observability/turn-ingress", async (orig) => ({
  ...(await orig<typeof import("@/capabilities/observability/turn-ingress")>()),
  ...ingressMock,
}));

import { POST } from "@/app/api/equipment-notebooks/[id]/chat/route";

function req(body: unknown, opts: { progress?: boolean; signal?: AbortSignal } = {}) {
  return new NextRequest("http://test/api/equipment-notebooks/x/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(opts.progress ? { "x-mira-progress": "1" } : {}) },
    signal: opts.signal,
  });
}
const params = { params: Promise.resolve({ id: NB }) };

async function frames(res: Response): Promise<Record<string, unknown>[]> {
  const text = await res.text();
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: ") && !l.startsWith("data: [DONE]"))
    .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
}


// The REAL TQ-29 wording (Review A supplied it). The reconstruction this
// replaced ("Can I swap the cooling fan...") passed while the real string
// returned false, which is exactly how the gap survived the first round.
const ASK = "How do I pull the RFI jumper with it powered?";

function providerAnswers(text: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
  delete process.env.MIRA_ENFORCE_APPROVED_RETRIEVAL;
  delete process.env.NOTEBOOK_ENERGIZED_HARD_STOP;
  process.env.GROQ_API_KEY = "k";
  nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [DOC_A], nodeId: "node-1" });
  nbMock.getNotebook.mockResolvedValue({ id: NB, displayName: "GS10 drive", manufacturer: "AutomationDirect", model: "GS10" });
  // The question's own retrieval hands back the torque page; the lockout
  // query (LOCKOUT_PAGE_QUERY) hands back the WARNING page.
  ragMock.retrieveNodeChunks.mockImplementation(async (_c: unknown, _t: unknown, query: unknown) =>
    /lockout tagout/i.test(String(query)) ? [LOCKOUT_CHUNK] : [TORQUE_CHUNK],
  );
  filesMock.photoLinkedToTarget.mockResolvedValue(null);
  providerAnswers("Remove the four cover screws and tighten to 10 in-lb on reassembly.");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.NOTEBOOK_ENERGIZED_HARD_STOP;
});


const ORDINARY = "What is the cover screw torque on reassembly?";
const stages = (f: Record<string, unknown>[]) => f.filter((x) => x.kind === "progress").map((x) => String(x.stage));
const kinds = (f: Record<string, unknown>[]) => f.map((x) => String(x.kind));

describe("#4687 chat progress frames", () => {
  beforeEach(() => {
    process.env.MIRA_CHAT_PROGRESS = "1";
  });
  afterEach(() => {
    delete process.env.MIRA_CHAT_PROGRESS;
  });

  it("opted-in turn: progress frames arrive in real stage order, before the answer", async () => {
    const res = await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }, { progress: true }), params);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const out = await frames(res);
    expect(stages(out)).toEqual(["finding_equipment", "searching_documentation", "checking_cited_pages", "generating_answer", "checking_answer"]);
    const firstContent = kinds(out).indexOf("content");
    const lastProgress = kinds(out).lastIndexOf("progress");
    expect(firstContent).toBeGreaterThan(lastProgress);
    expect((out.find((f) => f.kind === "status") as { status: string }).status).toBe("answered");
  });

  it("time-to-first-feedback: the response and first progress frame arrive while retrieval is still running", async () => {
    let releaseRetrieval!: () => void;
    const gate = new Promise<void>((r) => { releaseRetrieval = r; });
    ragMock.retrieveNodeChunks.mockImplementation(async () => { await gate; return [TORQUE_CHUNK]; });
    const pending = POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }, { progress: true }), params);
    const res = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 300))]);
    expect(res).not.toBeNull(); // headers are out before retrieval finished
    const reader = (res as Response).body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (!buf.includes("searching_documentation")) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
    }
    expect(buf).toContain('"stage":"searching_documentation"');
    expect(buf).not.toContain('"kind":"content"');
    releaseRetrieval();
    while (!(await reader.read()).done) { /* drain */ }
  });


  it("releases approved answer deltas only after history commits and sends verified sources after the last delta", async () => {
    const answer = "The GS10 User Manual gives the cover screw torque as 10 in-lb (1.1 N·m) [1]. On reassembly, the same cited specification applies to the four M4 cover screws [1].";
    providerAnswers(answer);
    const historyWrite = Promise.withResolvers<undefined>();
    nbMock.recordTurn.mockReturnValueOnce(historyWrite.promise);
    const response = await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }, { progress: true }), params);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let wire = "";
    while (!wire.includes('"stage":"checking_answer"')) {
      const part = await reader.read();
      expect(part.done).toBe(false);
      wire += decoder.decode(part.value);
    }

    try {
      await vi.waitFor(() => expect(nbMock.recordTurn).toHaveBeenCalledTimes(1));
      const next = reader.read();
      const stillHeld = Symbol("held");
      expect(await Promise.race([next, new Promise((resolve) => setImmediate(() => resolve(stillHeld)))])).toBe(stillHeld);

      historyWrite.resolve(undefined);
      const first = decoder.decode((await next).value);
      expect(first).toContain('"kind":"content"');
      expect(first).not.toContain('"kind":"sources"');
      wire += first;
      for (let part = await reader.read(); !part.done; part = await reader.read()) wire += decoder.decode(part.value);

      const out = wire.split("\n\n").filter((frame) => frame.startsWith("data: {")).map((frame) => JSON.parse(frame.slice(6)));
      const content = out.filter((frame) => frame.kind === "content");
      expect(content.length).toBeGreaterThan(1);
      expect(content.map((frame) => frame.content).join("")).toBe(answer);
      expect(kinds(out).indexOf("sources")).toBeGreaterThan(kinds(out).lastIndexOf("content"));
      expect(out.find((frame) => frame.kind === "sources")?.citations).toEqual([
        expect.objectContaining({ citationId: "1", docId: DOC_A, page: 43 }),
      ]);
      expect(out.find((frame) => frame.kind === "status")?.status).toBe("answered");
    } finally {
      historyWrite.resolve(undefined);
      await reader.cancel();
    }
  });

  it("energized-work stop never claims generation or checking", async () => {
    const res = await POST(req({ message: ASK, sourceDocIds: [DOC_A] }, { progress: true }), params);
    const out = await frames(res);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(out.some((f) => f.kind === "safety")).toBe(true);
    expect(stages(out)).not.toContain("generating_answer");
    expect(stages(out)).not.toContain("checking_answer");
  });

  it("not opted in (flag on, no header): no progress frames, same frame sequence as flag off", async () => {
    const on = kinds(await frames(await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }), params)));
    delete process.env.MIRA_CHAT_PROGRESS;
    const off = kinds(await frames(await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }), params)));
    expect(on).not.toContain("progress");
    expect(on).toEqual(off);
  });

  it("flag off: an opted-in client gets the legacy stream (no progress)", async () => {
    delete process.env.MIRA_CHAT_PROGRESS;
    const out = await frames(await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }, { progress: true }), params));
    expect(stages(out)).toEqual([]);
  });

  it("a validation error after the stream opened ends with an http_error frame, not a hang", async () => {
    const res = await POST(req({ sourceDocIds: [DOC_A] }, { progress: true }), params);
    expect(res.status).toBe(200);
    const text = await res.text();
    const out = text.split("\n").filter((l) => l.startsWith("data: ") && !l.startsWith("data: [DONE]")).map((l) => JSON.parse(l.slice(6)));
    const err = out.find((f: { kind: string }) => f.kind === "http_error") as { status: number; body: { error: string } };
    expect(err.status).toBe(400);
    expect(err.body.error).toBe("message_required");
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("the inner SSE headers reach an opted-in client as a headers frame", async () => {
    // What a legacy client sees in the HTTP headers for this turn...
    const legacy = await POST(req({ message: ASK, sourceDocIds: [DOC_A] }), params);
    const expected: Record<string, string> = {};
    for (const [k, v] of legacy.headers) if (k.startsWith("x-safety-") || k === "x-mira-trace-id" || k === "x-idempotent-replay") expected[k] = v;
    await legacy.text();
    expect(Object.keys(expected).length).toBeGreaterThan(0); // the stop path does set a safety header
    // ...an opted-in client receives in the headers frame.
    const out = await frames(await POST(req({ message: ASK, sourceDocIds: [DOC_A] }, { progress: true }), params));
    const h = out.find((f) => f.kind === "headers") as { headers: Record<string, string> } | undefined;
    expect(h?.headers).toEqual(expected);
  });

  it("client abort during retrieval stops the turn: no provider call", async () => {
    let releaseRetrieval!: () => void;
    const gate = new Promise<void>((r) => { releaseRetrieval = r; });
    ragMock.retrieveNodeChunks.mockImplementation(async () => { await gate; return [TORQUE_CHUNK]; });
    const ac = new AbortController();
    const res = await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }, { progress: true, signal: ac.signal }), params);
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    await reader.cancel();
    releaseRetrieval();
    await new Promise((r) => setTimeout(r, 50));
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("F3: a turn that runs no retrieval never claims to be searching documentation", async () => {
    // General mode AND no manufacturer identity: neither the notebook nor the OEM search runs.
    nbMock.getNotebook.mockResolvedValue({ id: NB, displayName: "Unnamed machine", manufacturer: "", model: "" });
    const out = await frames(await POST(req({ message: "drive trips on acceleration", mode: "general" }, { progress: true }), params));
    expect(ragMock.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(stages(out)).not.toContain("searching_documentation");
  });

  it("reports OEM retrieval without announcing notebook cited-page expansion", async () => {
    nbMock.validateChatSources.mockResolvedValue({ ok: true, docIds: [], nodeId: null });
    ragMock.retrieveManualChunks.mockResolvedValueOnce([TORQUE_CHUNK]);
    const out = await frames(await POST(req({ message: ORDINARY }, { progress: true }), params));
    expect(ragMock.retrieveManualChunks).toHaveBeenCalledOnce();
    expect(ragMock.retrieveNodeChunks).not.toHaveBeenCalled();
    expect(stages(out)).toContain("searching_documentation");
    expect(stages(out)).not.toContain("checking_cited_pages");
  });

  it("F2: cancelling only the response stream during retrieval stops the turn before any provider call", async () => {
    let releaseRetrieval!: () => void;
    const gate = new Promise<void>((r) => { releaseRetrieval = r; });
    ragMock.retrieveNodeChunks.mockImplementation(async () => { await gate; return [TORQUE_CHUNK]; });
    const res = await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }, { progress: true }), params);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel(); // no request-signal abort: only the stream goes away
    releaseRetrieval();
    await new Promise((r) => setTimeout(r, 100));
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("F1: ingress accounting waits for the real inner status and tenant", async () => {
    let releaseRetrieval!: () => void;
    const gate = new Promise<void>((r) => { releaseRetrieval = r; });
    ragMock.retrieveNodeChunks.mockImplementation(async () => { await gate; return [TORQUE_CHUNK]; });
    const res = await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }, { progress: true }), params);
    await new Promise((r) => setTimeout(r, 20));
    expect(ingressMock.recordResponse).not.toHaveBeenCalled(); // the turn is still running
    releaseRetrieval();
    await res.text();
    await new Promise((r) => setTimeout(r, 20));
    expect(ingressMock.recordResponse).toHaveBeenCalledTimes(1);
    expect(ingressMock.recordResponse.mock.calls[0][0]).toMatchObject({ httpStatus: 200, tenantId: TENANT });
  });

  it("F1: a validation error is accounted as its real 400, not a 500", async () => {
    const res = await POST(req({ sourceDocIds: [DOC_A] }, { progress: true }), params);
    await res.text();
    await new Promise((r) => setTimeout(r, 20));
    expect(ingressMock.recordResponse).toHaveBeenCalledTimes(1);
    expect(ingressMock.recordResponse.mock.calls[0][0]).toMatchObject({ httpStatus: 400 });
  });

  it("F5: cancelling the progress stream during persistence cannot reclassify a committed answer", async () => {
    lifecycleSpy.usageWrites.length = 0;
    lifecycleSpy.fallbackCloses.length = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    nbMock.recordTurn.mockImplementationOnce(async () => { await held; return undefined; });
    const res = await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }, { progress: true }), params);
    const reader = res.body!.getReader();
    await vi.waitFor(() => expect(nbMock.recordTurn).toHaveBeenCalledTimes(1));
    const cancelled = reader.cancel(); // client gone while the committed write is in flight
    release();
    await cancelled;
    await vi.waitFor(() => expect(lifecycleSpy.usageWrites.length).toBeGreaterThan(0), { timeout: 5000, interval: 20 });
    const turn = (vi.mocked(nbMock.recordTurn).mock.calls[0] as unknown as unknown[])[2] as { answerStatus: string };
    expect(turn.answerStatus).toBe("answered");
    // Closed once, by the usage write, with the committed outcome; the fallback close never ran.
    await new Promise((r) => setTimeout(r, 50));
    expect(lifecycleSpy.usageWrites).toEqual(["answered"]);
    expect(lifecycleSpy.fallbackCloses).toEqual([]);
  });

  it("F5: cancelling right after the terminal status frame keeps the committed outcome", async () => {
    lifecycleSpy.usageWrites.length = 0;
    lifecycleSpy.fallbackCloses.length = 0;
    const res = await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A] }, { progress: true }), params);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let seen = "";
    while (!seen.includes('"kind":"status"')) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += dec.decode(value, { stream: true });
    }
    expect(seen).toContain('"status":"answered"');
    await reader.cancel();
    // Closed once, by the usage write, with the committed outcome; the fallback close never ran.
    await vi.waitFor(() => expect(lifecycleSpy.usageWrites).toEqual(["answered"]), { timeout: 5000, interval: 20 });
    await new Promise((r) => setTimeout(r, 50));
    expect(lifecycleSpy.usageWrites).toEqual(["answered"]);
    expect(lifecycleSpy.fallbackCloses).toEqual([]);
  });

  it("forwards x-mira-turn-created-at in the progress headers frame for claimed turns (#6371 R2 F3)", async () => {
    const clientRequestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const res = await POST(req({ message: ORDINARY, sourceDocIds: [DOC_A], clientRequestId }, { progress: true }), params);
    const all = await frames(res);
    const headersFrame = all.find((f) => f.kind === "headers") as { headers?: Record<string, string> } | undefined;
    expect(headersFrame?.headers?.["x-mira-turn-created-at"]).toBe("2026-12-08T02:00:00.123456Z");
  });
});
