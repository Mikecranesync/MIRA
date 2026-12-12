/** #5302: a manual still being read when the setup sheet closes is not abandoned. Fake fetch only; no DOM. */
import { describe, expect, it, vi } from "vitest";
import { createNewProjectSetup, type SetupDeps } from "./new-project-setup-logic";
import { approvedFiles, checkPendingManuals, filedManuals, knownSources, outstandingAttached, pdfUnknown, reuploadPendingManual, settleAttachments, shownAfterCheck, UNDECIDED_LOOKUP_CONCURRENCY, UNDECIDED_LOOKUP_MS } from "./pending-manuals";

type Call = { method: string; path: string; body?: unknown };
type Reply = { status: number; body: Record<string, unknown> };

function harness(routes: Record<string, Reply | ((call: Call) => Reply)>) {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call = { method, path, body };
    calls.push(call);
    const key = Object.keys(routes).find((k) => { const [m, p] = k.split(" "); return m === method && path.startsWith(p!); });
    if (!key) throw new Error(`unexpected request ${method} ${path}`);
    const route = routes[key]!;
    const reply = typeof route === "function" ? route(call) : route;
    return { status: reply.status, ok: reply.status >= 200 && reply.status < 300, json: async () => reply.body } as Response;
  });
  return { calls, fetch: fetchFn as unknown as typeof fetch };
}
const deps = (f: typeof fetch): SetupDeps => ({ fetch: f, apiBase: "", createNotebook: async () => "nb-g", sleep: async () => {} });
// The real GET /api/namespace/node/{id}/files/ direct-row shape (route.ts strips upload_id).
// `pdf` is the server's read of the stored bytes (a PDF header), not of the name or type.
const pdf = (patch: Record<string, unknown>) => ({ id: "f-202", filename: "manual.pdf", mime_type: "application/pdf", size_bytes: 1024, source: "direct", created_at: "2026-11-08T10:00:05.000Z", verified: false, indexed: false, pdf: true, ...patch });
// The real GET /api/files/{fileId} shape: the document id is file.uploadId.
// `ingesting` is true only while the server holds a fresh ingest claim on the file (#5316).
const fileLookup = (id: string, uploadId: string | null, ingesting = false): Reply => ({ status: 200, body: { file: { id, uploadId, ingesting }, links: [] } });
const attaches = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.path.includes("/sources/"));

describe("#5302 setup hands a still-reading manual to the project", () => {
  it("CHARLIE's sequence: 202, Open before indexing, sheet disposed; the host learns which file to follow", async () => {
    const handed: Array<[string, string[]]> = [];
    const h = harness({
      "GET /api/equipment-notebooks/nb-g/": { status: 200, body: { notebook: { nodeId: "node-g" }, sources: [] } },
      "POST /api/namespace/node/node-g/files/": { status: 202, body: { ok: true, indexed: false, indexing: true, fileId: "f-202" } },
      "GET /api/files/f-202": { status: 200, body: { file: { id: "f-202", uploadId: null } } },
    });
    const c = createNewProjectSetup({ ...deps(h.fetch), getNotebooks: () => [], onPendingManuals: (nb, ids) => handed.push([nb, ids]) });
    await c.choose({ kind: "general" });
    c.setName("Bench");
    await c.next();
    c.addPdfs([new File(["%PDF"], "manual.pdf", { type: "application/pdf" })]);
    const committing = c.commit();
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(c.getState().rows[0]?.readiness.label).toBe("Processing");
    expect(c.openProjectId()).toBe("nb-g");
    c.dispose(); // Open project closes the sheet
    await committing;
    expect(handed).toEqual([["nb-g", ["f-202"]]]);
    // The sheet itself still writes nothing after it closed.
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("control: a commit with no still-reading file hands nothing over", async () => {
    const handed: unknown[] = [];
    const h = harness({
      "GET /api/equipment-notebooks/nb-g/": { status: 200, body: { notebook: { nodeId: "node-g" }, sources: [] } },
    });
    const c = createNewProjectSetup({ ...deps(h.fetch), getNotebooks: () => [], onPendingManuals: (nb, ids) => handed.push([nb, ids]) });
    await c.choose({ kind: "general" });
    c.setName("Bench");
    await c.next();
    await c.commit();
    expect(handed).toEqual([]);
  });
});

describe("#5302 pending manuals derived from the project's own files", () => {
  it("contract: real node-file rows carry no upload_id; a filed PDF that is not a source is listed by filing", () => {
    expect(pdf({})).not.toHaveProperty("upload_id");
    expect(filedManuals({ files: [pdf({}), pdf({ id: "f-2", indexed: true })] }, [])).toEqual([
      { fileId: "f-202", filename: "manual.pdf", indexed: false },
      { fileId: "f-2", filename: "manual.pdf", indexed: true },
    ]);
  });

  it("a file already a source by file id is not listed", () => {
    expect(filedManuals({ files: [pdf({ indexed: true })] }, [{ docId: "other", fileId: "f-202" }])).toEqual([]);
  });

  it("an older stored file filed on this project is still listed (identical bytes reuse an older file)", () => {
    expect(filedManuals({ files: [pdf({ created_at: "2025-01-01T00:00:00.000Z" })] }, [])).toHaveLength(1);
  });

  it("ignores non-PDFs, legacy upload rows and malformed rows", () => {
    const body = { files: [pdf({ id: "img", filename: "label.jpg", mime_type: "image/jpeg", pdf: false }), pdf({ id: "legacy", source: "upload" }), { id: 5 }, null] };
    expect(filedManuals(body, [])).toEqual([]);
    expect(filedManuals({ nope: true }, [])).toEqual([]);
  });
});

describe("#5315 a PDF stored with a generic file type is still a pending manual", () => {
  // The upload route stores an unknown or empty browser type as application/octet-stream
  // and still reads a file named *.pdf as a PDF (node files route, isPdf).
  const generic = (patch: Record<string, unknown> = {}) => pdf({ mime_type: "application/octet-stream", ...patch });
  const input = (approved: string[]) => ({ notebookId: "nb-g", nodeId: "node-g", sources: [], approved: new Set(approved) });
  const NODE = "GET /api/namespace/node/node-g/files/";
  const SRC = "POST /api/equipment-notebooks/nb-g/sources/";

  it("lists a .pdf file whose stored type is generic, whatever the case of the extension", () => {
    expect(filedManuals({ files: [generic(), generic({ id: "f-up", filename: "DRIVE MANUAL.PDF" })] }, [])).toEqual([
      { fileId: "f-202", filename: "manual.pdf", indexed: false },
      { fileId: "f-up", filename: "DRIVE MANUAL.PDF", indexed: false },
    ]);
  });

  it("a file stored as application/pdf is listed whatever it is called, or with no name at all", () => {
    expect(filedManuals({ files: [pdf({ filename: "GS10 manual" }), pdf({ id: "f-anon", filename: undefined })] }, [])).toEqual([
      { fileId: "f-202", filename: "GS10 manual", indexed: false },
      { fileId: "f-anon", filename: "Document", indexed: false },
    ]);
  });

  it("control: a generic-type file whose bytes are not a PDF is not listed, whatever it is called", () => {
    const body = { files: [generic({ id: "bin", filename: "backup.bin", pdf: false }), generic({ id: "mid", filename: "manual.pdf.zip", pdf: false }), generic({ id: "anon", filename: "", pdf: false }), generic({ id: "num", filename: 7, pdf: false }), generic({ id: "named", filename: "manual.pdf", pdf: false })] };
    expect(filedManuals(body, [])).toEqual([]);
  });

  it("same session: reading first, then attached exactly once when indexing finishes", async () => {
    let reads = 0;
    const h = harness({
      [NODE]: () => { reads++; return { status: 200, body: { files: [generic({ indexed: reads >= 2 })] } }; },
      "GET /api/files/f-202": () => (reads >= 2 ? fileLookup("f-202", "up-late") : fileLookup("f-202", null, true)),
      [SRC]: { status: 201, body: { ok: true } },
    });
    expect((await checkPendingManuals(input(["f-202"]), deps(h.fetch))).pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: null, state: "reading" }]);
    const second = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(second.attached).toEqual(["f-202"]);
    expect(attaches(h.calls)).toEqual([{ method: "POST", path: "/api/equipment-notebooks/nb-g/sources/", body: { docId: "up-late", sourceRole: "manual" } }]);
  });

  it("from setup: manual.pdf picked with no browser type, 202, sheet closed; the handed-over file is attached once it is read", async () => {
    const handed: Array<[string, string[]]> = [];
    let read = false;
    const h = harness({
      "GET /api/equipment-notebooks/nb-g/": { status: 200, body: { notebook: { nodeId: "node-g" }, sources: [] } },
      "POST /api/namespace/node/node-g/files/": { status: 202, body: { ok: true, indexed: false, indexing: true, fileId: "f-202" } },
      // The stored row carries the generic type the route gives a file sent with none.
      [NODE]: () => ({ status: 200, body: { files: [generic({ indexed: read })] } }),
      "GET /api/files/f-202": () => (read ? fileLookup("f-202", "up-late") : fileLookup("f-202", null, true)),
      [SRC]: { status: 201, body: { ok: true } },
    });
    const c = createNewProjectSetup({ ...deps(h.fetch), getNotebooks: () => [], onPendingManuals: (nb, ids) => handed.push([nb, ids]) });
    await c.choose({ kind: "general" });
    c.setName("Bench");
    await c.next();
    c.addPdfs([new File(["%PDF"], "manual.pdf", { type: "" })]);
    expect(c.getState().pdfs).toHaveLength(1); // setup accepts it by name
    const committing = c.commit();
    for (let i = 0; i < 30; i++) await Promise.resolve();
    c.dispose();
    await committing;
    expect(handed).toEqual([["nb-g", ["f-202"]]]);
    const [notebookId, approved] = handed[0]!;
    const project = { notebookId, nodeId: "node-g", sources: [], approved: new Set(approved) };
    expect((await checkPendingManuals(project, deps(h.fetch))).pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: null, state: "reading" }]);
    expect(attaches(h.calls)).toHaveLength(0);
    read = true;
    expect((await checkPendingManuals(project, deps(h.fetch))).attached).toEqual(["f-202"]);
    expect(attaches(h.calls)).toEqual([{ method: "POST", path: "/api/equipment-notebooks/nb-g/sources/", body: { docId: "up-late", sourceRole: "manual" } }]);
  });

  it("after a reload (no approval): offered as readable, and nothing is written", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [generic({ indexed: true })] } }, "GET /api/files/f-202": fileLookup("f-202", "up-late") });
    const r = await checkPendingManuals(input([]), deps(h.fetch));
    expect(r.pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: "up-late", state: "readable" }]);
    expect(r.attached).toEqual([]);
    expect(attaches(h.calls)).toHaveLength(0);
  });
});

describe("#6511/#6512 a pending manual is a filed file whose bytes are a PDF, not whatever it is called", () => {
  const input = (approved: string[]) => ({ notebookId: "nb-g", nodeId: "node-g", sources: [], approved: new Set(approved) });
  const NODE = "GET /api/namespace/node/node-g/files/";
  const SRC = "POST /api/equipment-notebooks/nb-g/sources/";
  // #6511: identical bytes reuse the row first parked as manual.bin with a generic type.
  const reusedBin = (patch: Record<string, unknown> = {}) => pdf({ filename: "manual.bin", mime_type: "application/octet-stream", ...patch });
  // #6512: text bytes first saved as manual.pdf, later indexed as text on the same row.
  const textNamedPdf = (patch: Record<string, unknown> = {}) => pdf({ id: "f-txt", pdf: false, indexed: true, ...patch });

  it("#6511 lists PDF bytes stored on a reused manual.bin row with a generic type", () => {
    expect(filedManuals({ files: [reusedBin()] }, [])).toEqual([{ fileId: "f-202", filename: "manual.bin", indexed: false }]);
  });

  it("#6511 setup approval: 202 on the reused file, sheet closed, then attached exactly once when indexing finishes", async () => {
    let reads = 0;
    const h = harness({
      [NODE]: () => { reads++; return { status: 200, body: { files: [reusedBin({ indexed: reads >= 2 })] } }; },
      "GET /api/files/f-202": () => (reads >= 2 ? fileLookup("f-202", "up-late") : fileLookup("f-202", null, true)),
      [SRC]: { status: 201, body: { ok: true } },
    });
    expect((await checkPendingManuals(input(["f-202"]), deps(h.fetch))).pending).toEqual([{ fileId: "f-202", filename: "manual.bin", docId: null, state: "reading" }]);
    expect((await checkPendingManuals(input(["f-202"]), deps(h.fetch))).attached).toEqual(["f-202"]);
    expect(attaches(h.calls)).toEqual([{ method: "POST", path: "/api/equipment-notebooks/nb-g/sources/", body: { docId: "up-late", sourceRole: "manual" } }]);
  });

  it("#6511 after a reload (no approval): the reused file is offered as readable and nothing is written", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [reusedBin({ indexed: true })] } }, "GET /api/files/f-202": fileLookup("f-202", "up-late") });
    const r = await checkPendingManuals(input([]), deps(h.fetch));
    expect(r.pending).toEqual([{ fileId: "f-202", filename: "manual.bin", docId: "up-late", state: "readable" }]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("#6512 an indexed text note named manual.pdf, even stored as application/pdf, is not offered and never attached", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [textNamedPdf()] } }, "GET /api/files/f-txt": fileLookup("f-txt", "up-text") });
    expect(filedManuals({ files: [textNamedPdf()] }, [])).toEqual([]);
    const r = await checkPendingManuals(input(["f-txt"]), deps(h.fetch));
    expect(r.pending).toEqual([]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("#6520: reading poll, then a failed ingest lookup, then a good one: the check fails (never hides it) and the manual is attached exactly once", async () => {
    let reads = 0;
    const h = harness({
      [NODE]: () => { reads++; return { status: 200, body: { files: [pdf({ indexed: reads >= 2, pdf: reads === 2 ? null : true })] } }; },
      "GET /api/files/f-202": () => (reads >= 2 ? fileLookup("f-202", "up-late") : fileLookup("f-202", null, true)),
      [SRC]: { status: 201, body: { ok: true } },
    });
    const first = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(first.pending[0]?.state).toBe("reading");
    const second = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    // #6525: the unknown file is reported by id, not as a failed check; the
    // panel keeps the row it already showed and keeps following it.
    expect(second).toMatchObject({ ok: true, unknown: [{ fileId: "f-202", docId: "up-late", ingesting: false }], attached: [] });
    // #6539 F2: kept visible, but from current evidence: not described as being read.
    expect(shownAfterCheck(first.pending, second)).toEqual([{ ...first.pending[0], docId: "up-late", state: "unverified" }]);
    expect(attaches(h.calls)).toHaveLength(0);
    expect((await checkPendingManuals(input(["f-202"]), deps(h.fetch))).attached).toEqual(["f-202"]);
    expect(attaches(h.calls)).toHaveLength(1);
  });

  it("#6525: an unrelated unknown note does not stop recovery: the manual still being read is shown, then attached exactly once", async () => {
    let reads = 0;
    const note = pdf({ id: "f-note", filename: "notes.txt", mime_type: "text/plain", indexed: true, pdf: null });
    const h = harness({
      [NODE]: () => { reads++; return { status: 200, body: { files: [note, pdf({ indexed: reads >= 2 })] } }; },
      "GET /api/files/f-note": fileLookup("f-note", "up-note"),
      "GET /api/files/f-202": () => (reads >= 2 ? fileLookup("f-202", "up-late") : fileLookup("f-202", null, true)),
      [SRC]: { status: 201, body: { ok: true } },
    });
    const first = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(first).toMatchObject({ ok: true, unknown: [{ fileId: "f-note", docId: "up-note", ingesting: false }], pending: [{ fileId: "f-202", filename: "manual.pdf", docId: null, state: "reading" }] });
    // The panel keeps polling: something is still being read.
    expect(shownAfterCheck([], first).some((p) => p.state === "reading")).toBe(true);
    const attachedDocs = new Set<string>();
    const second = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(second).toMatchObject({ ok: true, unknown: [{ fileId: "f-note", docId: "up-note", ingesting: false }], attached: ["f-202"] });
    settleAttachments(second, attachedDocs, new Set());
    // A later poll with the host still stale does not attach it again.
    await checkPendingManuals({ ...input(["f-202"]), sources: knownSources([], attachedDocs) }, deps(h.fetch));
    expect(attaches(h.calls)).toEqual([{ method: "POST", path: "/api/equipment-notebooks/nb-g/sources/", body: { docId: "up-late", sourceRole: "manual" } }]);
  });

  it("#6525 control: with only the unknown note, nothing is pending and the check reports it for Check again", async () => {
    const h = harness({
      [NODE]: { status: 200, body: { files: [pdf({ id: "f-note", indexed: true, pdf: null })] } },
      "GET /api/files/f-note": fileLookup("f-note", "up-note"),
    });
    const r = await checkPendingManuals(input([]), deps(h.fetch));
    expect(r).toMatchObject({ ok: true, unknown: [{ fileId: "f-note", docId: "up-note", ingesting: false }], pending: [], attached: [] });
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("#6526: a manual just attached by document id (no file id yet) is a source, not a recovery error", async () => {
    const h = harness({
      [NODE]: { status: 200, body: { files: [pdf({ id: "f-new", indexed: true, pdf: null })] } },
      "GET /api/files/f-new": fileLookup("f-new", "up-new"),
    });
    const r = await checkPendingManuals({ ...input([]), sources: knownSources([], ["up-new"]) }, deps(h.fetch));
    expect(r).toMatchObject({ ok: true, unknown: [], pending: [], attached: [], failed: [] });
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("#6526 controls: an unknown row whose document is not a source, or whose lookup fails, stays unknown; a deleted one is dropped", async () => {
    const run = async (lookup: Reply) => {
      const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ id: "f-new", indexed: true, pdf: null })] } }, "GET /api/files/f-new": lookup });
      const r = await checkPendingManuals({ ...input([]), sources: knownSources([], ["up-new"]) }, deps(h.fetch));
      expect(attaches(h.calls)).toHaveLength(0);
      return r.unknown.map((u) => u.fileId);
    };
    expect(await run(fileLookup("f-new", "up-other"))).toEqual(["f-new"]);
    expect(await run({ status: 500, body: {} })).toEqual(["f-new"]);
    expect(await run({ status: 404, body: {} })).toEqual([]);
  });

  it("#6525: shownAfterCheck keeps earlier rows only for files this check could not decide", () => {
    const reading = { fileId: "f-202", filename: "manual.pdf", docId: null, state: "reading" as const };
    const other = { fileId: "f-9", filename: "old.pdf", docId: null, state: "reading" as const };
    const u = (ingesting: boolean) => [{ fileId: "f-202", docId: "d", ingesting }];
    expect(shownAfterCheck([reading, other], { pending: [], unknown: u(true) })).toEqual([{ ...reading, docId: "d" }]);
    expect(shownAfterCheck([reading, other], { pending: [], unknown: u(false) })).toEqual([{ ...reading, docId: "d", state: "unverified" }]);
    expect(shownAfterCheck([reading], { pending: [{ ...reading, state: "readable", docId: "d" }], unknown: u(false) })).toEqual([{ ...reading, state: "readable", docId: "d" }]);
    expect(shownAfterCheck([reading], { pending: [], unknown: [] })).toEqual([]);
  });

  it("#6539 R2 F1: an attachment is reported the moment its POST succeeds, even when the check is retired right after", async () => {
    let retired = false;
    const h = harness({
      [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } },
      "GET /api/files/f-202": fileLookup("f-202", "up-late"),
      [SRC]: () => { retired = true; return { status: 201, body: { ok: true } }; },
    });
    const seen: string[][] = [];
    const r = await checkPendingManuals({ ...input(["f-202"]), onAttach: (f, d, n) => seen.push([f, d, n]) }, deps(h.fetch), () => retired);
    expect(r.ok).toBe(false);
    expect(seen).toEqual([["f-202", "up-late", "manual.pdf"]]);
    expect(attaches(h.calls)).toHaveLength(1);
  });

  it("#6539 R3 F1: a document whose attach is already in flight from an earlier poll is not posted again", async () => {
    const h = harness({
      [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } },
      "GET /api/files/f-202": fileLookup("f-202", "up-late"),
      [SRC]: { status: 201, body: { ok: true } },
    });
    const attaching = new Set(["up-late"]);
    const r = await checkPendingManuals({ ...input(["f-202"]), attaching }, deps(h.fetch));
    expect(attaches(h.calls)).toHaveLength(0);
    expect(r.attached).toEqual([]);
    attaching.clear();
    await checkPendingManuals({ ...input(["f-202"]), attaching }, deps(h.fetch));
    expect(attaches(h.calls)).toHaveLength(1);
    expect(attaching.size).toBe(0);
  });

  it("#6539 R3 F5: once the deadline passes, no further undecided lookup starts, even while the check is still running", async () => {
    vi.useFakeTimers();
    try {
      const started: string[] = [];
      const later = (ms: number, body: Record<string, unknown>) => new Promise<Response>((resolve) => setTimeout(() => resolve({ status: 200, ok: true, json: async () => body } as Response), ms));
      const fetchFn = vi.fn((input: RequestInfo | URL) => {
        const path = String(input);
        if (path.startsWith("/api/namespace/node/node-g/files/")) {
          return Promise.resolve({ status: 200, ok: true, json: async () => ({ files: [...["n1", "n2", "n3"].map((id) => pdf({ id, indexed: true, pdf: null })), pdf({ indexed: true })] }) } as Response);
        }
        if (path.startsWith("/api/files/n")) { started.push(path); return later(UNDECIDED_LOOKUP_MS * 1.5, { file: { uploadId: "up-x", ingesting: false } }); }
        if (path.startsWith("/api/files/f-202")) return later(UNDECIDED_LOOKUP_MS * 3, { file: { uploadId: null, ingesting: true } });
        throw new Error(`unexpected ${path}`);
      });
      const check = checkPendingManuals(input([]), deps(fetchFn as unknown as typeof fetch));
      await vi.advanceTimersByTimeAsync(UNDECIDED_LOOKUP_MS * 4);
      await check;
      expect(started).toHaveLength(UNDECIDED_LOOKUP_CONCURRENCY);
    } finally {
      vi.useRealTimers();
    }
  });

  it("#6539 R2 F5: undecided lookups run two at a time and every one still open is aborted when the check ends", async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const fetchFn = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.startsWith("/api/namespace/node/node-g/files/")) {
          return Promise.resolve({ status: 200, ok: true, json: async () => ({ files: ["n1", "n2", "n3"].map((id) => pdf({ id, indexed: true, pdf: null })) }) } as Response);
        }
        if (path.startsWith("/api/files/n")) { signals.push(init!.signal!); return new Promise<Response>(() => {}); }
        throw new Error(`unexpected ${path}`);
      });
      const check = checkPendingManuals(input([]), deps(fetchFn as unknown as typeof fetch));
      await vi.advanceTimersByTimeAsync(0);
      expect(signals).toHaveLength(UNDECIDED_LOOKUP_CONCURRENCY);
      expect(signals.every((s) => !s.aborted)).toBe(true);
      await vi.advanceTimersByTimeAsync(UNDECIDED_LOOKUP_MS);
      const r = await check;
      expect(r.unknown.map((u) => u.fileId)).toEqual(["n1", "n2", "n3"]);
      expect(signals.every((s) => s.aborted)).toBe(true);
      // #6539 R3 F5: no lookup starts after the deadline.
      await vi.advanceTimersByTimeAsync(UNDECIDED_LOOKUP_MS);
      expect(signals).toHaveLength(UNDECIDED_LOOKUP_CONCURRENCY);
    } finally {
      vi.useRealTimers();
    }
  });

  it("#6539 F1: a hung lookup for an undecided note never holds up the confirmed manual: it is attached first, and the check ends by the deadline", async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const fetchFn = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push(`${method} ${path}`);
        const reply = (status: number, body: Record<string, unknown>) => Promise.resolve({ status, ok: status < 300, json: async () => body } as Response);
        if (path.startsWith("/api/namespace/node/node-g/files/")) return reply(200, { files: [pdf({ id: "f-note", indexed: true, pdf: null }), pdf({ indexed: true })] });
        if (path.startsWith("/api/files/f-note")) return new Promise<Response>(() => {}); // never answers
        if (path.startsWith("/api/files/f-202")) return reply(200, { file: { id: "f-202", uploadId: "up-late", ingesting: false } });
        if (method === "POST" && path.includes("/sources/")) return reply(201, { ok: true });
        throw new Error(`unexpected ${method} ${path}`);
      });
      const check = checkPendingManuals(input(["f-202"]), deps(fetchFn as unknown as typeof fetch));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.filter((c) => c.includes("/sources/"))).toEqual(["POST /api/equipment-notebooks/nb-g/sources/"]);
      await vi.advanceTimersByTimeAsync(UNDECIDED_LOOKUP_MS);
      const r = await check;
      expect(r).toMatchObject({ ok: true, attached: ["f-202"], unknown: [{ fileId: "f-note", docId: null, ingesting: false }] });
      expect(calls.filter((c) => c.includes("/sources/"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("#6520 control: an unknown file that is already a source does not fail the check", () => {
    expect(pdfUnknown({ files: [pdf({ pdf: null })] }, [{ docId: "up-1", fileId: "f-202" }])).toBe(false);
    expect(pdfUnknown({ files: [pdf({ pdf: null })] }, [])).toBe(true);
    expect(pdfUnknown({ files: [pdf({ pdf: false })] }, [])).toBe(false);
  });

  it("control: a row with no byte reading from the server is not listed", () => {
    expect(filedManuals({ files: [pdf({ pdf: undefined })] }, [])).toEqual([]);
  });
});

describe("#5302 following a pending manual after the sheet closed", () => {
  const input = (approved: string[], sources: Array<{ docId: string; fileId: string | null }> = []) => ({ notebookId: "nb-g", nodeId: "node-g", sources, approved: new Set(approved) });
  const NODE = "GET /api/namespace/node/node-g/files/";
  const SRC = "POST /api/equipment-notebooks/nb-g/sources/";

  it("eventual attachment: reading first, then resolved through the file lookup and attached exactly once", async () => {
    let reads = 0;
    const h = harness({
      [NODE]: () => { reads++; return { status: 200, body: { files: [pdf({ indexed: reads >= 2 })] } }; },
      "GET /api/files/f-202": () => (reads >= 2 ? fileLookup("f-202", "up-late") : fileLookup("f-202", null, true)),
      [SRC]: { status: 201, body: { ok: true } },
    });
    const first = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(first).toMatchObject({ ok: true, attached: [], pending: [{ state: "reading" }] });
    expect(attaches(h.calls)).toHaveLength(0);
    const second = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(second.attached).toEqual(["f-202"]);
    expect(second.pending).toEqual([]);
    expect(attaches(h.calls)).toEqual([{ method: "POST", path: "/api/equipment-notebooks/nb-g/sources/", body: { docId: "up-late", sourceRole: "manual" } }]);
  });

  it("indexed but not yet linked while the server still holds the ingest: reading, nothing written", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } }, "GET /api/files/f-202": fileLookup("f-202", null, true) });
    const r = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(r.pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: null, state: "reading" }]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("#5316: a 201 indexed:false upload (no ingest running) is not described as being read", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: false })] } }, "GET /api/files/f-202": fileLookup("f-202", null, false) });
    const r = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(r.pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: null, state: "unread" }]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("#5316: a 202 ingest that fails later turns from reading to unread once the server releases it", async () => {
    let ingesting = true;
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({})] } }, "GET /api/files/f-202": () => fileLookup("f-202", null, ingesting) });
    expect((await checkPendingManuals(input(["f-202"]), deps(h.fetch))).pending[0]?.state).toBe("reading");
    ingesting = false; // the route's catch branch released the claim
    expect((await checkPendingManuals(input(["f-202"]), deps(h.fetch))).pending[0]?.state).toBe("unread");
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("#5316: the device case (stored row says indexed, lookup has no document and no ingest) reads as unread", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } }, "GET /api/files/f-202": fileLookup("f-202", null) });
    expect((await checkPendingManuals(input(["f-202"]), deps(h.fetch))).pending[0]?.state).toBe("unread");
  });

  it("reused older file (F2): approved this session, stored before the project, attached once indexing finishes", async () => {
    const h = harness({
      [NODE]: { status: 200, body: { files: [pdf({ created_at: "2025-01-01T00:00:00.000Z", indexed: true })] } },
      "GET /api/files/f-202": fileLookup("f-202", "up-old"),
      [SRC]: { status: 201, body: { ok: true } },
    });
    const r = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(r.attached).toEqual(["f-202"]);
    expect(attaches(h.calls)).toHaveLength(1);
  });

  it("reused older file after a reload: offered for an explicit Add, never attached", async () => {
    const h = harness({
      [NODE]: { status: 200, body: { files: [pdf({ created_at: "2025-01-01T00:00:00.000Z", indexed: true })] } },
      "GET /api/files/f-202": fileLookup("f-202", "up-old"),
    });
    const r = await checkPendingManuals(input([]), deps(h.fetch));
    expect(r.pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: "up-old", state: "readable" }]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("a file whose document is already a source is not pending", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } }, "GET /api/files/f-202": fileLookup("f-202", "up-1") });
    const r = await checkPendingManuals(input(["f-202"], [{ docId: "up-1", fileId: null }]), deps(h.fetch));
    expect(r.pending).toEqual([]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("a file deleted since (lookup 404) is dropped; a failed lookup reports the check failed, never reading", async () => {
    const gone = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } }, "GET /api/files/f-202": { status: 404, body: { error: "not_found" } } });
    expect((await checkPendingManuals(input(["f-202"]), deps(gone.fetch))).pending).toEqual([]);
    const busy = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } }, "GET /api/files/f-202": { status: 503, body: {} } });
    const r = await checkPendingManuals(input(["f-202"]), deps(busy.fetch));
    expect(r).toMatchObject({ ok: false, pending: [] });
    expect(attaches(busy.calls)).toHaveLength(0);
  });

  it("explicit approval: a readable file the technician never approved is offered, never attached", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } }, "GET /api/files/f-202": fileLookup("f-202", "up-1") });
    const r = await checkPendingManuals(input([]), deps(h.fetch));
    expect(r.pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: "up-1", state: "readable" }]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("a refused attach stays pending with a reason, not silently dropped", async () => {
    const h = harness({
      [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } },
      "GET /api/files/f-202": fileLookup("f-202", "up-1"),
      [SRC]: { status: 404, body: { error: "doc_not_found" } },
    });
    const r = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(r.attached).toEqual([]);
    expect(r.failed).toEqual([{ fileId: "f-202", message: "Couldn't be added as a source. Try again." }]);
    expect(r.pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: "up-1", state: "readable" }]);
  });

  it("retry: a refused attach is tried again on the next check and lands exactly once", async () => {
    let posts = 0;
    const h = harness({
      [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } },
      "GET /api/files/f-202": fileLookup("f-202", "up-1"),
      [SRC]: () => (++posts === 1 ? { status: 503, body: { error: "busy" } } : { status: 201, body: { ok: true } }),
    });
    const first = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(first.failed).toHaveLength(1);
    const second = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(second).toMatchObject({ ok: true, attached: ["f-202"], failed: [] });
    expect(attaches(h.calls)).toHaveLength(2);
  });

  it("wrong project: a file approved for another project is not attached here", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ id: "f-mine", indexed: true })] } }, "GET /api/files/f-mine": fileLookup("f-mine", "up-mine") });
    const r = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(r.pending.map((p) => p.fileId)).toEqual(["f-mine"]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("an interrupted network read reports not-ok and writes nothing", async () => {
    const h = harness({ [NODE]: () => { throw new TypeError("Failed to fetch"); } });
    const r = await checkPendingManuals(input(["f-202"]), deps(h.fetch));
    expect(r).toMatchObject({ ok: false, attached: [] });
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("a stale check stops before writing once the project is no longer open", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } }, "GET /api/files/f-202": fileLookup("f-202", "up-1"), [SRC]: { status: 201, body: { ok: true } } });
    const r = await checkPendingManuals(input(["f-202"]), deps(h.fetch), () => true);
    expect(r.ok).toBe(false);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("a project switched away during a file lookup reads no further files and writes nothing", async () => {
    let switched = false;
    const h = harness({
      [NODE]: { status: 200, body: { files: [pdf({ indexed: true }), pdf({ id: "f-2", indexed: true })] } },
      "GET /api/files/f-202": () => { switched = true; return fileLookup("f-202", "up-1"); },
      "GET /api/files/f-2": fileLookup("f-2", "up-2"),
      [SRC]: { status: 201, body: { ok: true } },
    });
    const r = await checkPendingManuals(input(["f-202", "f-2"]), deps(h.fetch), () => switched);
    expect(h.calls.filter((c) => c.path.startsWith("/api/files/")).map((c) => c.path)).toEqual(["/api/files/f-202"]);
    expect(r.ok).toBe(false);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("a project switched away after the lookup, but before the attach, gets no write", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } }, "GET /api/files/f-202": fileLookup("f-202", "up-1"), [SRC]: { status: 201, body: { ok: true } } });
    let checks = 0;
    const r = await checkPendingManuals(input(["f-202"]), deps(h.fetch), () => ++checks > 2);
    expect(checks).toBeGreaterThan(2);
    expect(r.ok).toBe(false);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("control: a project still open is attached", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({ indexed: true })] } }, "GET /api/files/f-202": fileLookup("f-202", "up-1"), [SRC]: { status: 201, body: { ok: true } } });
    const r = await checkPendingManuals(input(["f-202"]), deps(h.fetch), () => false);
    expect(r).toMatchObject({ ok: true, attached: ["f-202"] });
    expect(r.filenames).toEqual({ "f-202": "manual.pdf" });
    expect(attaches(h.calls)).toHaveLength(1);
  });
});

describe("#5316 Upload again: the technician's recovery for a manual that was not read", () => {
  const UP = "POST /api/namespace/node/node-g/files/";
  const SRC = "POST /api/equipment-notebooks/nb-g/sources/";
  const file = () => new File(["%PDF"], "manual.pdf", { type: "application/pdf" });
  const run = (f: typeof fetch) => reuploadPendingManual({ notebookId: "nb-g", nodeId: "node-g", file: file() }, deps(f));

  it("re-sends the PDF to the project's own node and attaches the returned document once", async () => {
    const h = harness({ [UP]: { status: 200, body: { ok: true, indexed: true, duplicate: true, uploadId: "up-orphan" } }, [SRC]: { status: 201, body: { ok: true } } });
    expect(await run(h.fetch)).toEqual({ kind: "attached", docId: "up-orphan", filename: "manual.pdf" });
    expect(h.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/api/namespace/node/node-g/files/", "/api/equipment-notebooks/nb-g/sources/"]);
    expect(attaches(h.calls)).toEqual([{ method: "POST", path: "/api/equipment-notebooks/nb-g/sources/", body: { docId: "up-orphan", sourceRole: "manual" } }]);
  });

  it("device finding: a different PDF picked at Upload again is the one named as added, never the pending row", async () => {
    const h = harness({ [UP]: { status: 201, body: { ok: true, indexed: true, uploadId: "up-g120x", fileId: "f-new" } }, [SRC]: { status: 201, body: { ok: true } } });
    const other = new File(["%PDF real"], "G120X_op_instr.pdf", { type: "application/pdf" });
    const r = await reuploadPendingManual({ notebookId: "nb-g", nodeId: "node-g", file: other }, deps(h.fetch));
    expect(r).toEqual({ kind: "attached", docId: "up-g120x", filename: "G120X_op_instr.pdf" });
    expect(attaches(h.calls)).toHaveLength(1);
  });

  it("a 202 means the server is reading it now: reading, no source write", async () => {
    const h = harness({ [UP]: { status: 202, body: { ok: true, indexed: false, indexing: true, fileId: "f-202" } } });
    expect(await run(h.fetch)).toEqual({ kind: "reading", fileId: "f-202" });
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("#5322: a 202 without a usable file id is still reading, with no id to follow", async () => {
    const h = harness({ [UP]: { status: 202, body: { ok: true, indexed: false, indexing: true, fileId: "" } } });
    expect(await run(h.fetch)).toEqual({ kind: "reading", fileId: null });
  });

  it("read again but failed again: unread with the server's reason, no source write", async () => {
    const h = harness({ [UP]: { status: 201, body: { ok: true, indexed: false, warning: "This PDF has no readable text.", fileId: "f-202" } } });
    expect(await run(h.fetch)).toEqual({ kind: "unread", message: "This PDF has no readable text." });
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("an upload refused or offline is a failure with a reason; nothing else is written", async () => {
    const refused = harness({ [UP]: { status: 401, body: {} } });
    expect(await run(refused.fetch)).toEqual({ kind: "failed", message: "Sign in again to continue." });
    const offline = harness({ [UP]: () => { throw new TypeError("Failed to fetch"); } });
    expect(await run(offline.fetch)).toEqual({ kind: "failed", message: "Couldn't upload this file. Try again." });
    expect(attaches(offline.calls)).toHaveLength(0);
  });

  it("read, but the source attach is refused: failed, with the attach reason", async () => {
    const h = harness({ [UP]: { status: 201, body: { ok: true, indexed: true, uploadId: "up-1", fileId: "f-202" } }, [SRC]: { status: 503, body: {} } });
    expect(await run(h.fetch)).toEqual({ kind: "failed", message: "Couldn't be added as a source. Try again." });
  });
});

describe("#5325 the check after Upload again knows the document it just attached", () => {
  const NODE = "GET /api/namespace/node/node-g/files/";
  const UP = "POST /api/namespace/node/node-g/files/";
  const SRC = "POST /api/equipment-notebooks/nb-g/sources/";
  // After the different-file retry the node holds the original (unread) and the new, linked file.
  const routes = {
    [UP]: { status: 201, body: { ok: true, indexed: true, uploadId: "up-g120x", fileId: "f-new" } },
    [SRC]: { status: 201, body: { ok: true } },
    [NODE]: { status: 200, body: { files: [pdf({ id: "f-blank", filename: "blank.pdf" }), pdf({ id: "f-new", filename: "G120X.pdf", indexed: true })] } },
    "GET /api/files/f-blank": fileLookup("f-blank", null),
    "GET /api/files/f-new": fileLookup("f-new", "up-g120x"),
  };
  const other = () => new File(["%PDF real"], "G120X.pdf", { type: "application/pdf" });

  it("host refresh still stale: the original stays unread and the new manual is not offered again", async () => {
    const h = harness(routes);
    const r = await reuploadPendingManual({ notebookId: "nb-g", nodeId: "node-g", file: other() }, deps(h.fetch));
    if (r.kind !== "attached") throw new Error("precondition: the retry must attach");
    const staleHostSources: Array<{ docId: string; fileId: string | null }> = []; // loadDetail has not returned yet
    const check = await checkPendingManuals({ notebookId: "nb-g", nodeId: "node-g", sources: knownSources(staleHostSources, [r.docId]), approved: new Set() }, deps(h.fetch));
    expect(check.pending).toEqual([{ fileId: "f-blank", filename: "blank.pdf", docId: null, state: "unread" }]);
    expect(attaches(h.calls)).toHaveLength(1);
  });

  it("control: the same stale check without the attached document lists the new manual again (the race)", async () => {
    const h = harness(routes);
    const check = await checkPendingManuals({ notebookId: "nb-g", nodeId: "node-g", sources: knownSources([], []), approved: new Set() }, deps(h.fetch));
    expect(check.pending.map((p) => [p.fileId, p.state])).toEqual([["f-blank", "unread"], ["f-new", "readable"]]);
  });

  it("knownSources adds only documents the host does not already list", () => {
    const host = [{ docId: "up-1", fileId: "f-1" }];
    expect(knownSources(host, ["up-1", "up-2"])).toEqual([{ docId: "up-1", fileId: "f-1" }, { docId: "up-2", fileId: null }]);
    expect(knownSources(host, [])).toEqual(host);
  });
});

describe("#5322 a 202 Upload again is the technician's approval, followed by the returned file id", () => {
  const NODE = "GET /api/namespace/node/node-g/files/";
  const UP = "POST /api/namespace/node/node-g/files/";
  const SRC = "POST /api/equipment-notebooks/nb-g/sources/";
  const picked = (name = "manual.pdf") => new File(["%PDF"], name, { type: "application/pdf" });

  /** Upload again (202), then the panel's follow-up checks, as PendingManuals runs them. */
  async function retryThenFollow(returnedId: string, nodeFiles: Record<string, unknown>[], lookups: Record<string, Reply>) {
    let indexed = false;
    const h = harness({
      [UP]: { status: 202, body: { ok: true, indexed: false, indexing: true, fileId: returnedId } },
      [NODE]: { status: 200, body: { files: nodeFiles } },
      [`GET /api/files/${returnedId}`]: () => (indexed ? fileLookup(returnedId, "up-new") : fileLookup(returnedId, null, true)),
      ...lookups,
      [SRC]: { status: 201, body: { ok: true } },
    });
    const setupApprovals = new Set<string>(); // empty: the sheet was closed or the page reloaded
    const r = await reuploadPendingManual({ notebookId: "nb-g", nodeId: "node-g", file: picked() }, deps(h.fetch));
    if (r.kind !== "reading" || !r.fileId) throw new Error("precondition: the retry must be reading with a file id");
    const retried = new Set([r.fileId]);
    const attachedDocs = new Set<string>();
    const hostSources: Array<{ docId: string; fileId: string | null }> = [];
    const check = async () => {
      const res = await checkPendingManuals({ notebookId: "nb-g", nodeId: "node-g", sources: knownSources(hostSources, attachedDocs), approved: approvedFiles(setupApprovals, retried) }, deps(h.fetch));
      settleAttachments(res, attachedDocs, retried); // the component's own bookkeeping
      return res;
    };
    const reading = await check();
    indexed = true;
    const landed = await check();
    const after = await check();
    return { h, reading, landed, after, attachedDocs };
  }

  it("empty approvals, 202 with a file id, lookup resolves: attached automatically, exactly once", async () => {
    const { h, reading, landed, after } = await retryThenFollow("f-202", [pdf({})], {});
    expect(reading.pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: null, state: "reading" }]);
    expect(landed.attached).toEqual(["f-202"]);
    expect(after).toMatchObject({ ok: true, attached: [], pending: [] });
    expect(attaches(h.calls)).toEqual([{ method: "POST", path: "/api/equipment-notebooks/nb-g/sources/", body: { docId: "up-new", sourceRole: "manual" } }]);
  });

  it("a returned file id different from the pending row: the new file is attached once, the original row is not", async () => {
    const files = [pdf({ id: "f-blank", filename: "blank.pdf" }), pdf({ id: "f-copy", filename: "copy.pdf" })];
    const { h, landed, after } = await retryThenFollow("f-copy", files, { "GET /api/files/f-blank": fileLookup("f-blank", null) });
    expect(landed.attached).toEqual(["f-copy"]);
    expect(landed.pending).toEqual([{ fileId: "f-blank", filename: "blank.pdf", docId: null, state: "unread" }]);
    expect(after.attached).toEqual([]);
    expect(attaches(h.calls)).toHaveLength(1);
    expect(attaches(h.calls)[0]?.body).toEqual({ docId: "up-new", sourceRole: "manual" });
  });

  it("Codex 5344 F1: host still stale and another file still reading: the attached manual is never offered again", async () => {
    const files = [pdf({}), pdf({ id: "f-other", filename: "other.pdf" })];
    const { h, landed, after, attachedDocs } = await retryThenFollow("f-202", files, { "GET /api/files/f-other": fileLookup("f-other", null, true) });
    expect(landed.attached).toEqual(["f-202"]);
    expect(landed.attachedDocIds).toEqual(["up-new"]);
    expect(landed.pending.map((p) => p.state)).toEqual(["reading"]); // the poll goes on
    expect(attachedDocs.has("up-new")).toBe(true);
    expect(after.pending).toEqual([{ fileId: "f-other", filename: "other.pdf", docId: null, state: "reading" }]);
    expect(attaches(h.calls)).toHaveLength(1);
  });

  it("settleAttachments records the attached documents and retires their retry approvals", () => {
    const docs = new Set<string>(); const retried = new Set(["f-202", "f-keep"]);
    settleAttachments({ attached: ["f-202"], attachedDocIds: ["up-new"] }, docs, retried);
    expect([...docs]).toEqual(["up-new"]);
    expect([...retried]).toEqual(["f-keep"]);
  });

  it("control: the same readable file without the retry approval is offered, never attached", async () => {
    const h = harness({ [NODE]: { status: 200, body: { files: [pdf({})] } }, "GET /api/files/f-202": fileLookup("f-202", "up-new") });
    const r = await checkPendingManuals({ notebookId: "nb-g", nodeId: "node-g", sources: [], approved: approvedFiles(new Set(), []) }, deps(h.fetch));
    expect(r.pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: "up-new", state: "readable" }]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("approvedFiles is the union of setup approvals and retried files", () => {
    expect([...approvedFiles(new Set(["f-1"]), ["f-2", "f-1"])].sort()).toEqual(["f-1", "f-2"]);
    expect([...approvedFiles(new Set(), [])]).toEqual([]);
  });
});

describe("#5327 the panel's own attachments yield to the host once it lists them", () => {
  it("a document the host now lists is dropped; one it does not list yet is kept", () => {
    expect([...outstandingAttached(["up-1", "up-2"], [{ docId: "up-1", fileId: "f-1" }])]).toEqual(["up-2"]);
    expect([...outstandingAttached(["up-2"], [])]).toEqual(["up-2"]);
  });

  it("detached elsewhere after the host listed it: the manual is offered again, not hidden", async () => {
    const h = harness({
      "GET /api/namespace/node/node-g/files/": { status: 200, body: { files: [pdf({ indexed: true })] } },
      "GET /api/files/f-202": fileLookup("f-202", "up-1"),
    });
    let attached = new Set(["up-1"]);
    attached = outstandingAttached(attached, [{ docId: "up-1", fileId: "f-202" }]); // host refresh lists it
    const hostAfterDetach: Array<{ docId: string; fileId: string | null }> = [];
    const r = await checkPendingManuals({ notebookId: "nb-g", nodeId: "node-g", sources: knownSources(hostAfterDetach, attached), approved: new Set() }, deps(h.fetch));
    expect(r.pending).toEqual([{ fileId: "f-202", filename: "manual.pdf", docId: "up-1", state: "readable" }]);
    expect(attaches(h.calls)).toHaveLength(0);
  });

  it("control: without the yield the detached manual stays hidden (the #5327 defect)", async () => {
    const h = harness({
      "GET /api/namespace/node/node-g/files/": { status: 200, body: { files: [pdf({ indexed: true })] } },
      "GET /api/files/f-202": fileLookup("f-202", "up-1"),
    });
    const r = await checkPendingManuals({ notebookId: "nb-g", nodeId: "node-g", sources: knownSources([], ["up-1"]), approved: new Set() }, deps(h.fetch));
    expect(r.pending).toEqual([]);
  });
});
