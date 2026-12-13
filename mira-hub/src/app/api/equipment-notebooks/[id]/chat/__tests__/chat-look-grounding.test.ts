/**
 * #3788 — the WIRING test (product, not pipe): when the attached photo VERIFIES,
 * the persisted LOOK observation must actually reach the model's user content —
 * and it must ride the injection-hardened user-data channel (buildManualUserContent),
 * keyed on the SERVER-VERIFIED file id, never the client string.
 *
 * The ledger round-trip is proven in visual-evidence-context.{test,integration}.
 * Here we prove the chat route CONNECTS that store to the prompt:
 *   - verified fileId ⇒ loadVisualEvidenceForPhoto is called with the SERVER
 *     fileId, and its rendered output is passed as buildManualUserContent's
 *     visual-context arg (the turn still completes);
 *   - unverified fileId ⇒ no lookup, no block (arg empty), turn still completes.
 *
 * #3967 — historical photo-answer turns remain recallable: when listTurns
 * returns a prior `visual_observation {fileId}` and THIS turn carries no
 * rider, priorLookRows still loads the observation (negative control: empty
 * listTurns ⇒ no prior observation block).
 *
 * Run: npx vitest run src/app/api/equipment-notebooks/[id]/chat/__tests__/chat-look-grounding
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { buildRequestBody } from "@/lib/inference/canonical-cascade";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NB = "22222222-2222-4222-8222-222222222222";
const PHOTO = "44444444-4444-4444-8444-444444444444";
const CAPTURED_AT = "2026-09-19T11:09:23.000Z";
const LOOK_SENTINEL = "## LOOK-OBS-SENTINEL\ngreen indicator lit; no burn marks";

vi.mock("@/lib/session", () => ({
  sessionOr401: vi.fn(async () => ({ tenantId: TENANT, userId: "u1" })),
}));

const nbMock = vi.hoisted(() => ({
  validateChatSources: vi.fn(),
  getNotebook: vi.fn(),
  resolveBoundAsset: vi.fn(async () => ({ state: "unbound" as const })),
  listTurns: vi.fn(async () => [] as unknown[]),
  normalizeNotebookThreadId: (value: unknown) => typeof value === "string" ? value : null,
  recordTurn: vi.fn(async () => undefined),
  listSources: vi.fn(async () => [] as { filename: string | null }[]),
  originFileIdsByDoc: vi.fn(async () => new Map<string, string>()),
}));
vi.mock("@/lib/equipment-notebooks", () => nbMock);

const ragMock = vi.hoisted(() => ({
  retrieveNodeChunks: vi.fn(async () => [] as unknown[]),
  appendManualContext: vi.fn((p: string) => p),
  buildManualUserContent: vi.fn((q: string, _c: unknown[], v?: string) => (v ? `${v}\n\n${q}` : q)),
  neutralizeReferenceText: vi.fn((t: string) => t),
}));
vi.mock("@/lib/manual-rag", () => ragMock);

const filesMock = vi.hoisted(() => ({
  photoLinkedToTarget: vi.fn(async (): Promise<{ fileId: string; capturedAt: string } | null> => null),
}));
vi.mock("@/lib/workspace-files", () => filesMock);

// The store is proven elsewhere; here we control its output to prove the wiring.
const veMock = vi.hoisted(() => ({
  blockingLookHazard: vi.fn((hazards: { code: string; confidence: number }[] | undefined) =>
    hazards?.filter((h) => h.confidence >= 0.85).sort((a, b) => b.confidence - a.confidence)[0] ?? null,
  ),
  loadVisualEvidenceForAsset: vi.fn(async () => [] as unknown[]),
  loadRecentLookObservations: vi.fn(async () => [] as unknown[]),
  renderVisualEvidenceSection: vi.fn(() => ""),
  loadVisualEvidenceForPhoto: vi.fn(async () => ({
    observationId: "o1",
    sessionId: "s1",
    text: "green indicator lit; no burn marks",
    obsKind: "property",
    trust: "candidate" as const,
    confidence: null,
    fileId: PHOTO,
    photoHash: "h",
    observedAt: null,
    hazards: [] as { code: "arcing" | "exposed_conductor" | "active_fire" | "smoke"; confidence: number }[],
  })),
  renderLookObservationSection: vi.fn((row: unknown | null) => (row ? LOOK_SENTINEL : "")),
  renderPriorLookObservationsSection: vi.fn((rows: unknown[]) => (rows && rows.length ? "## PRIOR-LOOK-CTX" : "")),
}));
vi.mock("@/lib/visual-evidence-context", () => veMock);

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => unknown) =>
    fn({ query: vi.fn(async () => ({ rows: [] })) }),
  ),
}));
vi.mock("@/lib/db", () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("@/lib/inference/persist-usage", () => ({ persistTurnUsage: vi.fn(async () => undefined) }));

const seamMock = vi.hoisted(() => ({
  canonicalSeamEnabled: vi.fn(() => true),
  canonicalProviders: vi.fn(() => [{ name: "groq", url: "https://x/y", key: "k", model: "m" }]),
  buildRequestBody: vi.fn<typeof buildRequestBody>(() => ({})),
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

function req(body: unknown) {
  return new NextRequest("http://test/api/equipment-notebooks/x/chat", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}
const params = { params: Promise.resolve({ id: NB }) };

/** Joins every "content" SSE frame's `content` field into one string — the
 *  release chunker can split a phrase across frame boundaries, so a raw
 *  substring check on the whole SSE text is not reliable. */
function releasedContentOf(rawSSEText: string): string {
  return rawSSEText
    .split("\n\n")
    .map((l) => l.replace(/^data: /, "").trim())
    .filter((l) => l && l !== "[DONE]")
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((f): f is Record<string, unknown> => f?.kind === "content")
    .map((f) => String(f.content ?? ""))
    .join("");
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
  delete process.env.MIRA_ENFORCE_APPROVED_RETRIEVAL;
  process.env.GROQ_API_KEY = "k";
  nbMock.validateChatSources.mockResolvedValue({ ok: false, error: "no_sources_selected" });
  nbMock.getNotebook.mockResolvedValue({ id: NB, displayName: "CV-101", manufacturer: null, model: null });
  filesMock.photoLinkedToTarget.mockResolvedValue(null);
  // Provider exhausts (buildManualUserContent is already called before streaming);
  // the turn still returns 200. We only assert on the message-assembly wiring.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("#3788 — a verified photo's observation reaches the model's user content", () => {
  it("verified fileId: loadVisualEvidenceForPhoto is called with the SERVER fileId, and its render rides buildManualUserContent's visual-context arg", async () => {
    filesMock.photoLinkedToTarget.mockResolvedValue({ fileId: PHOTO, capturedAt: CAPTURED_AT });

    const res = await POST(
      req({
        message: "what am I looking at here",
        mode: "general",
        visualEvidence: { fileId: PHOTO, capturedAt: "client-supplied-and-ignored" },
      }),
      params,
    );
    expect(res.status).toBe(200);

    // Loaded by the SERVER-verified fileId (photoLinkedToTarget's return), never the client string.
    expect(veMock.loadVisualEvidenceForPhoto).toHaveBeenCalledWith(expect.anything(), TENANT, PHOTO);

    // The rendered observation is handed to buildManualUserContent as its 3rd (visual-context) arg.
    expect(ragMock.buildManualUserContent).toHaveBeenCalled();
    const call = vi.mocked(ragMock.buildManualUserContent).mock.calls.at(-1) as unknown as [string, unknown[], string?];
    expect(call[2]).toBe(LOOK_SENTINEL);
  });

  it("unverified fileId: no lookup, no observation block, and the turn still answers", async () => {
    filesMock.photoLinkedToTarget.mockResolvedValue(null);

    const res = await POST(
      req({ message: "what am I looking at here", mode: "general", visualEvidence: { fileId: PHOTO } }),
      params,
    );
    expect(res.status).toBe(200);

    // No verified photo → the LOOK loader is never reached (a client string can't summon an observation).
    expect(veMock.loadVisualEvidenceForPhoto).not.toHaveBeenCalled();
    const call = vi.mocked(ragMock.buildManualUserContent).mock.calls.at(-1) as unknown as [string, unknown[], string?];
    expect(call[2] ?? "").toBe("");
  });

  it("a photo hazard with no sources is not swallowed by the zero-evidence abstain: banner + answer", async () => {
    // Found by the 2026-09-27 test rewrite: with no sources and no mode, the
    // flagged turn used to fall into Gate G and lose the flag entirely. The
    // route now sends a flagged turn to the general lane.
    filesMock.photoLinkedToTarget.mockResolvedValue({ fileId: PHOTO, capturedAt: CAPTURED_AT });
    veMock.loadVisualEvidenceForPhoto.mockResolvedValueOnce({
      observationId: "o1",
      sessionId: "s1",
      text: "Visible arcing at an uncovered terminal.",
      obsKind: "property",
      trust: "candidate",
      confidence: null,
      fileId: PHOTO,
      photoHash: "h",
      observedAt: null,
      hazards: [{ code: "arcing", confidence: 0.99 }],
    });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Get clear and call an electrician." } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    )));
    const res = await POST(
      req({
        message: "what am I looking at here",
        visualEvidence: { fileId: PHOTO },
      }),
      params,
    );
    const text = await res.text();

    expect(text).toContain("Possible active incident");
    expect(text).toContain("electrician"); // answer streams word by word
  });

  it("a server-stored high-confidence photo hazard is flagged (banner above) but still answered when the turn is not swallowed by Gate G", async () => {
    // The `mode: "general"` variant of the same scenario — Gate G's
    // `!general` condition does not fire here, so this pins the INTENDED
    // 2026-09-27 contract cleanly: no hard stop, no X-Safety-Stop header,
    // the provider runs, and the banner rides the served answer.
    filesMock.photoLinkedToTarget.mockResolvedValue({ fileId: PHOTO, capturedAt: CAPTURED_AT });
    veMock.loadVisualEvidenceForPhoto.mockResolvedValueOnce({
      observationId: "o1",
      sessionId: "s1",
      text: "Visible arcing at an uncovered terminal.",
      obsKind: "property",
      trust: "candidate",
      confidence: null,
      fileId: PHOTO,
      photoHash: "h",
      observedAt: null,
      hazards: [{ code: "arcing", confidence: 0.99 }],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const body = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Get clear and call an electrician." } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    const res = await POST(
      req({
        message: "what am I looking at here",
        mode: "general",
        visualEvidence: { fileId: PHOTO },
      }),
      params,
    );
    const rawText = await res.text();
    const content = releasedContentOf(rawText);

    expect(res.headers.get("X-Safety-Stop")).toBeNull();
    expect(fetch).toHaveBeenCalled();
    expect(content).toContain("⚠️");
    expect(content).toContain("Get clear and call an electrician.");
    expect(rawText).not.toContain('"kind":"safety"');
    expect(nbMock.recordTurn).toHaveBeenCalledWith(
      TENANT,
      NB,
      expect.objectContaining({
        answerStatus: "answered",
        answerText: expect.stringMatching(/^⚠️/),
        evidence: expect.arrayContaining([expect.objectContaining({ kind: "visual_observation", fileId: PHOTO })]),
      }),
    );
    const persisted = (nbMock.recordTurn.mock.calls[0] as unknown[])[2] as { answerText: string };
    expect(persisted.answerText).not.toContain("SAFETY STOP");
  });

  it("preserves the zero-source refusal for an unverified photo claim", async () => {
    filesMock.photoLinkedToTarget.mockResolvedValue(null);

    const res = await POST(
      req({ message: "what am I looking at here", visualEvidence: { fileId: PHOTO } }),
      params,
    );

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "no_sources_selected" });
    expect(veMock.loadVisualEvidenceForPhoto).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a server-stored photo hazard still owns the turn's banner over a non-terminal energized-question directive — flagged and answered, not stopped", async () => {
    // OWNER DECISION 2026-09-27: the photo hazard (visual:arcing) still wins
    // over the question-side energized-work directive for WHICH banner is
    // shown (the "possible active incident" framing, not the NFPA 70E
    // directive) — but neither one is a hard stop any more.
    filesMock.photoLinkedToTarget.mockResolvedValue({ fileId: PHOTO, capturedAt: CAPTURED_AT });
    veMock.loadVisualEvidenceForPhoto.mockResolvedValueOnce({
      observationId: "o1",
      sessionId: "s1",
      text: "Visible arcing at an uncovered terminal.",
      obsKind: "property",
      trust: "candidate",
      confidence: null,
      fileId: PHOTO,
      photoHash: "h",
      observedAt: null,
      hazards: [{ code: "arcing", confidence: 0.99 }],
    });
    const fetchMock = vi.fn(async () => {
      const body = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Get clear and call an electrician." } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await POST(
      req({
        message: "480V main panel. Can I measure voltage while it's running?",
        mode: "general",
        visualEvidence: { fileId: PHOTO },
      }),
      params,
    );
    const rawText = await res.text();
    const releasedContent = releasedContentOf(rawText);

    expect(res.headers.get("X-Safety-Stop")).toBeNull();
    expect(fetchMock).toHaveBeenCalled();
    expect(releasedContent).toContain("⚠️ **Possible active incident.**");
    expect(releasedContent).toContain("Get clear and call an electrician.");
    // The visual hazard owns the banner; the question-side NFPA 70E
    // directive must not ALSO ride the system prompt for the same turn. This
    // file mocks the canonical-seam `buildRequestBody` to `{}`, so the
    // actually-sent messages are read from its call args (2nd param), not
    // from the (stubbed-away) fetch request body.
    const sentMessages = seamMock.buildRequestBody.mock.calls[0]?.[1];
    expect(sentMessages).toBeDefined();
    const system = sentMessages
      ?.filter((message) => typeof message === "object" && message !== null && "role" in message && "content" in message)
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    expect(system).not.toContain("ELECTRICAL SAFETY: High-Voltage Energized Work");
  });

  it("ignores a client-supplied photo hazard when the server-stored descriptor is healthy", async () => {
    filesMock.photoLinkedToTarget.mockResolvedValue({ fileId: PHOTO, capturedAt: CAPTURED_AT });
    veMock.loadVisualEvidenceForPhoto.mockResolvedValueOnce({
      observationId: "o1",
      sessionId: "s1",
      text: "No exposed wiring, guards in place, no burn marks.",
      obsKind: "property",
      trust: "candidate",
      confidence: null,
      fileId: PHOTO,
      photoHash: "h",
      observedAt: null,
      hazards: [],
    });

    const res = await POST(
      req({
        message: "what am I looking at here",
        mode: "general",
        visualEvidence: {
          fileId: PHOTO,
          hazards: [{ code: "arcing", confidence: 1 }],
        },
      }),
      params,
    );
    await res.text();

    expect(res.headers.get("X-Safety-Stop")).toBeNull();
    expect(fetch).toHaveBeenCalled();
  });

  it("F2: when a verified photo is present and descriptor load throws, fails closed (no provider call)", async () => {
    filesMock.photoLinkedToTarget.mockResolvedValue({ fileId: PHOTO, capturedAt: CAPTURED_AT });
    veMock.loadVisualEvidenceForPhoto.mockRejectedValueOnce(new Error("DB connection lost"));

    const res = await POST(
      req({ message: "what am I looking at here", mode: "general", visualEvidence: { fileId: PHOTO } }),
      params,
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "visual_descriptor_load_failed" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("F1 sticky MAX hazard with no sources is flagged and answered, not swallowed by the abstain", async () => {
    filesMock.photoLinkedToTarget.mockResolvedValue({ fileId: PHOTO, capturedAt: CAPTURED_AT });
    veMock.loadVisualEvidenceForPhoto.mockResolvedValueOnce({
      observationId: "o2",
      sessionId: "s1",
      text: "No visible hazards at this time.",
      obsKind: "property",
      trust: "candidate",
      confidence: null,
      fileId: PHOTO,
      photoHash: "h",
      observedAt: null,
      hazards: [{ code: "arcing", confidence: 0.9 }],
    });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Get clear and call an electrician." } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    )));
    const res = await POST(
      req({
        message: "what am I looking at here",
        visualEvidence: { fileId: PHOTO },
      }),
      params,
    );
    const text = await res.text();

    expect(text).toContain("Possible active incident");
    expect(text).toContain("electrician"); // answer streams word by word
  });

  it("F1 sticky MAX: older LOOK with high hazard + newer LOOK with empty hazards → still flagged (MAX across all active rows), and still answered", async () => {
    // OWNER DECISION 2026-09-27: the sticky-MAX hazard logic is unchanged —
    // only the response changed (flag, don't block). `mode: "general"` keeps
    // this scenario out of Gate G so the intended contract is pinned cleanly.
    filesMock.photoLinkedToTarget.mockResolvedValue({ fileId: PHOTO, capturedAt: CAPTURED_AT });
    // loadVisualEvidenceForPhoto now aggregates: returns latest text but MAX hazard across all rows.
    // Simulates: older LOOK arcing@0.9 + newer LOOK hazards:[] → MAX is arcing@0.9, still flags.
    veMock.loadVisualEvidenceForPhoto.mockResolvedValueOnce({
      observationId: "o2",
      sessionId: "s1",
      text: "No visible hazards at this time.", // latest observation text
      obsKind: "property",
      trust: "candidate",
      confidence: null,
      fileId: PHOTO,
      photoHash: "h",
      observedAt: null,
      hazards: [{ code: "arcing", confidence: 0.9 }], // MAX from older row
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const body = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "It looks clear now, but keep monitoring." } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    const res = await POST(
      req({
        message: "what am I looking at here",
        mode: "general",
        visualEvidence: { fileId: PHOTO },
      }),
      params,
    );
    const rawText = await res.text();
    const content = releasedContentOf(rawText);

    // Even though the latest LOOK says no hazards, the older high-confidence
    // hazard is sticky — it still owns the banner, but no longer the stop.
    expect(res.headers.get("X-Safety-Stop")).toBeNull();
    expect(fetch).toHaveBeenCalled();
    expect(content).toContain("⚠️");
    expect(content).toContain("It looks clear now, but keep monitoring.");
    expect(rawText).not.toContain('"kind":"safety"');
    expect(nbMock.recordTurn).toHaveBeenCalledWith(
      TENANT,
      NB,
      expect.objectContaining({
        answerStatus: "answered",
        answerText: expect.stringMatching(/^⚠️/),
      }),
    );
    const persisted = (nbMock.recordTurn.mock.calls[0] as unknown[])[2] as { answerText: string };
    expect(persisted.answerText).not.toContain("SAFETY STOP");
  });
});


describe("#3967 — historical photo-answer turn remains recallable without the rider", () => {
  it("POSITIVE: prior LOOK visual_observation in listTurns → observation loaded with no rider", async () => {
    filesMock.photoLinkedToTarget.mockResolvedValue({ fileId: PHOTO, capturedAt: CAPTURED_AT });
    // A historical actual photo-answer turn remains recallable; follow-up sends
    // text only (the harness shape that originally filed #3967).
    nbMock.listTurns.mockResolvedValueOnce([
      {
        id: "look-turn-1",
        threadId: "legacy",
        question: "What is in the photo?",
        answerStatus: "answered",
        answerText: "A panel label is visible.",
        evidence: [
          {
            kind: "visual_observation",
            fileId: PHOTO,
            capturedAt: CAPTURED_AT,
            provenance: "phone_photo",
          },
        ],
        basis: null,
        createdAt: "2026-09-23T12:00:00.000Z",
        ownerUserId: "u1",
      },
    ]);

    const res = await POST(
      req({
        message: "what is the part number on this panel",
        mode: "general",
        // deliberately NO visualEvidence rider
      }),
      params,
    );
    expect(res.status).toBe(200);

    expect(nbMock.listTurns).toHaveBeenCalled();
    expect(veMock.loadVisualEvidenceForPhoto).toHaveBeenCalledWith(expect.anything(), TENANT, PHOTO, expect.objectContaining({ notebookId: NB, ownerUserId: "u1", allowLegacy: true }));
    expect(veMock.renderPriorLookObservationsSection).toHaveBeenCalled();
    const priorArg = vi.mocked(veMock.renderPriorLookObservationsSection).mock.calls.at(-1)?.[0] as unknown[];
    expect(priorArg?.length).toBeGreaterThan(0);

    const call = vi.mocked(ragMock.buildManualUserContent).mock.calls.at(-1) as unknown as [string, unknown[], string?];
    // Current-photo section empty (no rider); prior section contributes context.
    expect(String(call[2] ?? "")).toContain("PRIOR-LOOK-CTX");
  });

  it("NEGATIVE CONTROL: no prior LOOK turn and no rider → observation NOT available", async () => {
    nbMock.listTurns.mockResolvedValueOnce([]);

    const res = await POST(
      req({ message: "what is the part number on this panel", mode: "general" }),
      params,
    );
    expect(res.status).toBe(200);

    expect(veMock.loadVisualEvidenceForPhoto).not.toHaveBeenCalled();
    const priorCalls = vi.mocked(veMock.renderPriorLookObservationsSection).mock.calls;
    // Called with empty rows (or not with loaded observations).
    const lastPrior = priorCalls.at(-1)?.[0] as unknown[] | undefined;
    expect(!lastPrior || lastPrior.length === 0).toBe(true);
    const call = vi.mocked(ragMock.buildManualUserContent).mock.calls.at(-1) as unknown as [string, unknown[], string?];
    expect(call[2] ?? "").toBe("");
  });
});


describe("standalone LOOK recall in the selected conversation", () => {
  it("grounds a text-only follow-up from the observation ledger without a fake chat turn", async () => {
    nbMock.listTurns.mockResolvedValueOnce([]);
    veMock.loadRecentLookObservations.mockResolvedValueOnce([{
      observationId: "scoped-observation", sessionId: "scoped-session", text: "my photo", fileId: PHOTO,
      trust: "candidate", observedAt: "2026-09-24T12:00:00Z", hazards: [],
    }]);
    const res = await POST(req({ message: "what did the label say", mode: "general", threadId: "actual-backend-thread" }), params);
    expect(res.status).toBe(200);
    expect(veMock.loadRecentLookObservations).toHaveBeenCalledWith(expect.anything(), TENANT, {
      notebookId: NB, ownerUserId: "u1", threadId: "actual-backend-thread",
    });
    const call = ragMock.buildManualUserContent.mock.calls.at(-1);
    expect(String(call?.[2] ?? "")).toContain("PRIOR-LOOK-CTX");
  });
});
