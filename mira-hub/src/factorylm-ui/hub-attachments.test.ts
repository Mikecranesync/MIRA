/**
 * #4019 — the /v3 composer's attachments reach the turn they ride.
 *
 * Before: the web adapter dropped the picked File and the host's `onSend`
 * ignored its attachments, so "attach the manual, ask" sent the question alone
 * with no upload and no error. These pin the compose step that runs before the
 * ONE canonical send: documents through the node-files + sources doors (the
 * classic page's and mobile's), the scope re-read after upload, and photos
 * through /look — never a photo question without the photo.
 */
import { describe, expect, it, vi } from "vitest";
import { readNotebookStream } from "@/components/equipment/notebook-chat-utils";
import { notebookManualDocIds, notebookSourceDocIds } from "./hub-host-logic";
import { composeHubSend, pairAttachments, resolveUploadNode, runAttachedSend, PHOTO_ANALYSIS_UNAVAILABLE, type HubUploadDeps } from "./hub-attachments";
import { partsFromStream, turnsFromPersisted } from "./to-interaction";

type Call = { url: string; method: string; body: unknown };

function att(id: string, kind: "pdf" | "photo" | "file", name: string) {
  return { id, name, mediaType: kind === "photo" ? "image/jpeg" : "application/pdf", kind, status: "ready" as const };
}

function file(name: string, bytes = 10): File {
  return new File(["x".repeat(bytes)], name);
}

/** A fake server: records every call and answers by URL shape. */
function server(over: Partial<Record<"files" | "sources" | "detail" | "look", () => Response>> = {}) {
  const calls: Call[] = [];
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const fetchFn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body });
    if (url.includes("/api/namespace/node/")) return over.files?.() ?? json({ indexed: true, uploadId: "doc-new" }, 201);
    if (url.endsWith("/sources/")) return over.sources?.() ?? json({ ok: true }, 201);
    if (url.includes("/look/")) {
      return over.look?.() ?? json({ fileId: "f-1", attachment: { linkId: "l-1", notebookId: "nb-1" }, observationPersisted: true, observation: { text: "a GS10 nameplate", capturedAt: "2026-09-26T19:00:00Z" } });
    }
    return (
      over.detail?.() ??
      json({
        sources: [
          { docId: "doc-old", enabledByDefault: true, matchState: "user_confirmed" },
          { docId: "doc-new", enabledByDefault: true, matchState: "user_confirmed" },
        ],
      })
    );
  });
  const deps: HubUploadDeps = { fetch: fetchFn as unknown as typeof fetch, apiBase: "", newKey: () => "k-1", maxUploadMb: 50 };
  return { calls, deps };
}

const base = { notebookId: "nb-1", nodeId: "node-1", threadId: "t-1", baseScope: ["doc-old"] as readonly string[] };

describe("composeHubSend — documents", () => {
  it("uploads to the node, attaches as a source, and re-reads the scope so THIS turn is grounded", async () => {
    const { calls, deps } = server();
    const out = await composeHubSend(
      { ...base, text: "what is the carrier frequency", files: [{ attachment: att("a1", "pdf", "gs10.pdf"), file: file("gs10.pdf") }] },
      deps,
    );
    expect(out.failure).toBeUndefined();
    expect(out.question).toBe("what is the carrier frequency");
    expect(out.scope).toEqual(["doc-old", "doc-new"]);
    expect(out.attachedDocIds).toEqual(["doc-new"]);
    expect(out.attachedManualDocIds).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/namespace/node/node-1/files/",
      "POST /api/equipment-notebooks/nb-1/sources/",
      "GET /api/equipment-notebooks/nb-1/?threadId=t-1",
    ]);
    expect(JSON.parse(String(calls[1].body))).toEqual({ docId: "doc-new", sourceRole: "manual" });
  });

  it("retains only server-confirmed manual metadata for this attachment ahead of the post-send read", async () => {
    const proof = { discoveryUrl: "https://oem.example/search", finalUrl: "https://oem.example/manual.pdf", decisionMethod: "exact_model" };
    const { deps } = server({ detail: () => Response.json({ sources: [
      { docId: "doc-old", matchState: "verified", enabledByDefault: true, sourceRole: "manual", matchEvidence: proof },
      { docId: "doc-new", matchState: "verified", enabledByDefault: true, sourceRole: "manual", matchEvidence: proof },
    ] }) });
    const out = await composeHubSend({ ...base, text: "q", files: [{ attachment: att("a1", "pdf", "gs10.pdf"), file: file("gs10.pdf") }] }, deps);
    expect(out.scope).toEqual(["doc-old", "doc-new"]);
    expect(out.attachedManualDocIds).toEqual(["doc-new"]);
  });

  it.each([
    ["a server-acquired manual", { discoveryUrl: "https://oem.example/search", finalUrl: "https://oem.example/manual.pdf", decisionMethod: "exact_model" }, "Cited from your manual p.4-69"],
    ["a work order with the legacy manual role", null, "Grounded in this notebook's sources."],
  ])("keeps the same caption for %s before the post-send read and on reopen", async (_name, matchEvidence, expected) => {
    vi.stubEnv("NEXT_PUBLIC_GROUNDEDNESS_BADGE_ENABLED", "true");
    try {
      const sources = [{ docId: "doc-new", matchState: "user_confirmed" as const, enabledByDefault: true, sourceRole: "manual", matchEvidence }];
      const { calls, deps } = server({ detail: () => Response.json({ sources }) });
      const out = await composeHubSend({ ...base, text: "q", files: [{ attachment: att("a1", "pdf", "source.pdf"), file: file("source.pdf") }] }, deps);
      const citations = [{ docId: "doc-new", citationId: "1", sourceTitle: "Source", fileId: "file-1", page: 139, pageLabel: "4-69", quote: null }];
      const answerText = "See the source [1].";
      const basis = "oem_documentation";
      const wire = new Response([
        { kind: "content", content: answerText },
        { kind: "sources", citations },
        { kind: "evidence", basis },
        { kind: "status", status: "answered" },
      ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""));
      const stream = await readNotebookStream(wire.body!.getReader(), () => undefined);
      const live = partsFromStream(stream, {
        turnId: "live-a",
        notebookDocIds: out.attachedDocIds,
        notebookManualDocIds: out.attachedManualDocIds,
      });
      const [, saved] = turnsFromPersisted({ id: "saved", question: "q", basis, answerStatus: "answered", answerText, evidence: citations }, {
        notebookId: base.notebookId,
        title: "Project",
        identityConfirmed: false,
        capturedAt: "2026-12-11T00:00:00Z",
        notebookDocIds: notebookSourceDocIds(sources),
        notebookManualDocIds: notebookManualDocIds(sources),
      });
      expect(calls.filter((call) => call.method === "GET")).toHaveLength(1);
      for (const parts of [live, saved.parts]) {
        expect(parts.find((part) => part.type === "evidence_basis")?.basis.label).toBe(expected);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("an attachment with no typed question still asks something", async () => {
    const { deps } = server();
    const out = await composeHubSend({ ...base, text: "  ", files: [{ attachment: att("a1", "pdf", "m.pdf"), file: file("m.pdf") }] }, deps);
    expect(out.question).toBe("What is in this document?");
  });

  // Codex #4024 F5: a document that cannot ground the turn must not let its
  // question go out as an ungrounded general answer.
  it("a file that uploads but cannot be indexed fails closed — the question is not sent without it", async () => {
    const { calls, deps } = server({ files: () => new Response(JSON.stringify({ indexed: false, warning: "image-only PDF" }), { status: 201 }) });
    const out = await composeHubSend({ ...base, text: "q", files: [{ attachment: att("a1", "pdf", "scan.pdf"), file: file("scan.pdf") }] }, deps);
    expect(out.failure).toMatch(/couldn't be read for chat/i);
    expect(out.reattach).toBe(false);
    expect(calls.some((c) => c.url.endsWith("/sources/"))).toBe(false);
  });

  it("a rejected upload fails closed: nothing is sent", async () => {
    const { deps } = server({ files: () => new Response(JSON.stringify({ error: "Upload failed" }), { status: 500 }) });
    const out = await composeHubSend({ ...base, text: "q", files: [{ attachment: att("a1", "pdf", "m.pdf"), file: file("m.pdf") }] }, deps);
    expect(out.failure).toBeTruthy();
  });

  it("an over-limit file fails closed before any upload", async () => {
    const { calls, deps } = server();
    const out = await composeHubSend(
      { ...base, text: "q", files: [{ attachment: att("a1", "pdf", "huge.pdf"), file: file("huge.pdf", 2 * 1024 * 1024) }] },
      { ...deps, maxUploadMb: 1 },
    );
    expect(out.failure).toMatch(/1 MB/);
    expect(calls).toHaveLength(0);
  });

  // Codex #4024 F2: a failed re-read must never send the pre-upload scope.
  it("a failed scope re-read still sends WITH the new document (base scope + the attached id)", async () => {
    const { deps } = server({ detail: () => new Response("", { status: 500 }) });
    const out = await composeHubSend({ ...base, text: "q", files: [{ attachment: att("a1", "pdf", "m.pdf"), file: file("m.pdf") }] }, deps);
    expect(out.failure).toBeUndefined();
    expect(out.scope).toEqual(["doc-old", "doc-new"]);
    expect(out.attachedManualDocIds).toBeUndefined();
  });

  it("a re-read that somehow omits the new document still includes it", async () => {
    const { deps } = server({ detail: () => new Response(JSON.stringify({ sources: [{ docId: "doc-old", enabledByDefault: true, matchState: "user_confirmed" }] })) });
    const out = await composeHubSend({ ...base, text: "q", files: [{ attachment: att("a1", "pdf", "m.pdf"), file: file("m.pdf") }] }, deps);
    expect(out.scope).toEqual(["doc-old", "doc-new"]);
  });
});

describe("composeHubSend — photos", () => {
  it("parks the photo through /look and returns the visualEvidence rider", async () => {
    const { calls, deps } = server();
    const out = await composeHubSend({ ...base, text: "", files: [{ attachment: att("p1", "photo", "np.jpg"), file: file("np.jpg") }] }, deps);
    expect(out.question).toBe("What am I looking at, and what should I check?");
    expect(out.visualEvidence).toEqual({ fileId: "f-1", capturedAt: "2026-09-26T19:00:00Z" });
    expect(calls).toHaveLength(1);
    const fd = calls[0].body as FormData;
    expect(calls[0].url).toBe("/api/equipment-notebooks/nb-1/look/");
    expect(fd.get("clientKey")).toBe("k-1");
    expect(fd.get("threadId")).toBe("t-1");
    expect(fd.get("question")).toBe("What am I looking at, and what should I check?");
  });

  it("a photo that was saved but never read fails closed — no photo question without the photo", async () => {
    const { deps } = server({ look: () => new Response(JSON.stringify({ fileId: "f-1", observation: null }), { status: 502 }) });
    const out = await composeHubSend({ ...base, text: "what is this", files: [{ attachment: att("p1", "photo", "np.jpg"), file: file("np.jpg") }] }, deps);
    expect(out.failure).toBe(PHOTO_ANALYSIS_UNAVAILABLE);
    expect(out.visualEvidence).toBeUndefined();
  });

  it("a photo that did not upload fails closed", async () => {
    const { deps } = server({ look: () => new Response(JSON.stringify({ error: "x" }), { status: 500 }) });
    const out = await composeHubSend({ ...base, text: "q", files: [{ attachment: att("p1", "photo", "np.jpg"), file: file("np.jpg") }] }, deps);
    expect(out.failure).toMatch(/photo didn't upload/i);
  });
});

// Codex #4024 round 2 F1: the chat route verifies the photo is LINKED to this
// notebook and silently ignores it otherwise — so an unlinked photo would be a
// photo question answered without the photo.
describe("composeHubSend — unlinked photo", () => {
  it("fails closed when /look saved and read the photo but did not link it to the notebook", async () => {
    const { deps } = server({
      look: () => new Response(JSON.stringify({ fileId: "f-1", attachment: { linkId: null }, observation: { text: "x", capturedAt: "t" } })),
    });
    const out = await composeHubSend({ ...base, text: "q", files: [{ attachment: att("p1", "photo", "np.jpg"), file: file("np.jpg") }] }, deps);
    expect(out.failure).toMatch(/photo didn't attach/i);
    expect(out.visualEvidence).toBeUndefined();
  });
});

// Codex #4024 round 3 F1: chat grounds a photo turn on the PERSISTED observation;
// /look's ledger write is fail-open, so the response must say it persisted.
describe("composeHubSend — observation not persisted", () => {
  it("fails closed when /look read the photo but could not persist the observation", async () => {
    const { deps } = server({
      look: () => new Response(JSON.stringify({ fileId: "f-1", attachment: { linkId: "l-1" }, observationPersisted: false, observation: { text: "x", capturedAt: "t" } })),
    });
    const out = await composeHubSend({ ...base, text: "q", files: [{ attachment: att("p1", "photo", "np.jpg"), file: file("np.jpg") }] }, deps);
    expect(out.failure).toMatch(/couldn't save what it saw/i);
    expect(out.visualEvidence).toBeUndefined();
  });
});

// Codex #4024 round 2 F2: Stop or opening another thread during an upload must
// not let the question post afterwards.
describe("runAttachedSend", () => {
  it("reports when composition succeeded but the host could not start the Chat POST", async () => {
    const send = vi.fn(async () => "deferred" as const);
    const out = await runAttachedSend({ signal: new AbortController().signal, compose: async () => ({ question: "q" }), send });
    expect(out).toBe("deferred");
    expect(send).toHaveBeenCalledOnce();
  });

  it("sends the composed turn when nothing cancelled it", async () => {
    const send = vi.fn(async () => {});
    const out = await runAttachedSend({ signal: new AbortController().signal, compose: async () => ({ question: "q", scope: ["d"] }), send });
    expect(out).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("a cancel during the upload means no chat post", async () => {
    const ctrl = new AbortController();
    const send = vi.fn(async () => {});
    const out = await runAttachedSend({
      signal: ctrl.signal,
      compose: async () => { ctrl.abort(); return { question: "q", scope: ["d"] }; },
      send,
    });
    expect(out).toBe("cancelled");
    expect(send).not.toHaveBeenCalled();
  });
  it("a compose that throws because it was aborted is cancelled, not a failure", async () => {
    const ctrl = new AbortController();
    const send = vi.fn(async () => {});
    const out = await runAttachedSend({
      signal: ctrl.signal,
      compose: async () => { ctrl.abort(); throw new DOMException("aborted", "AbortError"); },
      send,
    });
    expect(out).toBe("cancelled");
    expect(send).not.toHaveBeenCalled();
  });
  it("a composed failure is returned and nothing is sent", async () => {
    const send = vi.fn(async () => {});
    const out = await runAttachedSend({ signal: new AbortController().signal, compose: async () => ({ question: "q", failure: "nope" }), send });
    expect(out).toEqual({ question: "q", failure: "nope" });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("composeHubSend — more than one photo (Codex #4024 F3)", () => {
  it("refuses before any upload — the turn carries one photo, so a second would be silently dropped", async () => {
    const { calls, deps } = server();
    const out = await composeHubSend({
      ...base, text: "compare these",
      files: [{ attachment: att("p1", "photo", "a.jpg"), file: file("a.jpg") }, { attachment: att("p2", "photo", "b.jpg"), file: file("b.jpg") }],
    }, deps);
    expect(out.failure).toMatch(/one photo/i);
    expect(calls).toHaveLength(0);
  });
});

describe("composeHubSend — no attachments", () => {
  it("is a pass-through with no network call", async () => {
    const { calls, deps } = server();
    const out = await composeHubSend({ ...base, text: " hi ", files: [] }, deps);
    expect(out).toEqual({ question: "hi", scope: ["doc-old"] });
    expect(calls).toHaveLength(0);
  });
});

// Codex #4024 F1/F3: decided synchronously in onSend, BEFORE the Composer clears
// the chips — a throw there keeps every chip and the draft.
describe("pairAttachments", () => {
  const held = new Map<string, File>([["a1", file("m.pdf")], ["p1", file("a.jpg")], ["p2", file("b.jpg")]]);
  const get = (id: string) => held.get(id);

  it("pairs every chip with its bytes", () => {
    expect(pairAttachments([att("a1", "pdf", "m.pdf"), att("p1", "photo", "a.jpg")], get).map((f) => f.attachment.id)).toEqual(["a1", "p1"]);
  });

  it("throws when ANY chip lost its bytes — never a partial send", () => {
    expect(() => pairAttachments([att("a1", "pdf", "m.pdf"), att("gone", "pdf", "x.pdf")], get)).toThrow(/x\.pdf/);
  });

  it("throws on a second photo before anything uploads", () => {
    expect(() => pairAttachments([att("p1", "photo", "a.jpg"), att("p2", "photo", "b.jpg")], get)).toThrow(/one photo/i);
  });

  it("no attachments is an empty pairing", () => {
    expect(pairAttachments([], get)).toEqual([]);
  });
});

// Codex #4024 F4: a HOME send reads the new notebook's node before uploading.
// Every outcome is a value the host can act on — a rejected read must not
// escape as an unhandled rejection that loses the (already cleared) draft.
describe("resolveUploadNode", () => {
  it("returns the node on a good read", async () => {
    expect(await resolveUploadNode(async () => ({ status: 200, data: { notebook: { nodeId: "n1" } } }))).toEqual({ kind: "ok", nodeId: "n1" });
  });
  it("a network rejection is a failure value, not a throw", async () => {
    expect(await resolveUploadNode(async () => { throw new TypeError("fetch failed"); })).toEqual({ kind: "failed" });
  });
  it("401 is signed out", async () => {
    expect(await resolveUploadNode(async () => ({ status: 401, data: null }))).toEqual({ kind: "signed_out" });
  });
  it("a read without a node is a failure", async () => {
    expect(await resolveUploadNode(async () => ({ status: 200, data: { notebook: {} } }))).toEqual({ kind: "failed" });
  });
});
