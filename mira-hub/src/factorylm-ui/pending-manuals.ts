/**
 * #5302: manuals saved into a project that are not (yet) one of its sources.
 *
 * New Project setup can close while a PDF is still being read (202 indexing).
 * The file is already saved on the project's node; only the source attach is
 * left. This module derives that state from the server (the node's file list
 * joined to the project's sources), so it survives a closed sheet, a reload and
 * another device, and it needs no client-side record.
 *
 * Document ids come from GET /api/files/{fileId} (the node list omits them).
 * Writes: only `POST /api/equipment-notebooks/{id}/sources/` (the existing,
 * idempotent upsert), only for files the technician approved at Create project
 * in this session, and always to the project the file belongs to.
 */
import { call, messageOf, type HttpResult, type SetupDeps } from "./new-project-setup-logic";

export type PendingManual = {
  fileId: string;
  filename: string;
  /** The indexed document id once readable; null otherwise. */
  docId: string | null;
  /**
   * reading: the server confirms an ingest of this file is running now.
   * readable: it has a document and can become a source.
   * unread (#5316): no document and no ingest running, so it is not being read
   * (a failed or abandoned ingest). It needs Upload again, never a wait.
   * unverified (#6525 F2): shown before, but this check could not say whether
   * it is a PDF. Kept visible, never described as being read, not polled.
   */
  state: "reading" | "readable" | "unread" | "unverified";
};

type SourceRef = { docId: string; fileId: string | null };

/** A PDF filed on the project's node that is not a source by file id; its document is not yet known. */
export type FiledManual = { fileId: string; filename: string; indexed: boolean };

/**
 * Whether the file is a PDF, as the node file list decides it (`pdf`, from
 * capabilities/stored-pdf.ts: an indexed file by its document's ingest record,
 * an unindexed one by its PDF structure; #6515/#6516). Neither the stored type
 * nor the name is proof: a browser that sends no type stores a PDF as
 * application/octet-stream (#5315), identical bytes reuse the row first parked
 * under another name such as manual.bin (#6511), and a text note saved as
 * manual.pdf carries a PDF name and type over text bytes (#6512).
 */
function storedAsPdf(row: Record<string, unknown>): boolean {
  return row.pdf === true;
}

/**
 * PDFs filed on the project's node (the node file list is the durable filing
 * record: the node itself or a workspace_file_links row) that are not one of
 * its sources by file id. Eligibility is filing, never the stored file's age:
 * identical bytes reuse an older stored file (parkOrReuseFile). The list does
 * not carry the document id; `indexed` only says one exists.
 */
export function filedManuals(body: unknown, sources: readonly SourceRef[]): FiledManual[] {
  const files = (body as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) return [];
  const sourceFiles = new Set(sources.map((s) => s.fileId).filter((id): id is string => !!id));
  const out: FiledManual[] = [];
  for (const raw of files) {
    const f = (raw ?? {}) as Record<string, unknown>;
    if (typeof f.id !== "string" || !f.id || f.source !== "direct" || !storedAsPdf(f)) continue;
    if (sourceFiles.has(f.id)) continue;
    const filename = typeof f.filename === "string" && f.filename ? f.filename : "Document";
    out.push({ fileId: f.id, filename, indexed: f.indexed === true });
  }
  return out;
}

/**
 * #6520: whether the list could not say if some filed file is a PDF (`pdf`
 * null: its ingest record could not be read). Files that are already sources
 * are skipped, so a lookup failure never shows an error on a project whose
 * manuals are all attached.
 */
export function pdfUnknown(body: unknown, sources: readonly SourceRef[]): boolean {
  return unknownFiled(body, sources).length > 0;
}

/** File ids of the filed files that pdfUnknown counts, in list order. */
function unknownFiled(body: unknown, sources: readonly SourceRef[]): string[] {
  const files = (body as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) return [];
  const sourceFiles = new Set(sources.map((s) => s.fileId).filter((id): id is string => !!id));
  const out: string[] = [];
  for (const raw of files) {
    const f = (raw ?? {}) as Record<string, unknown>;
    if (f.source === "direct" && typeof f.id === "string" && !sourceFiles.has(f.id) && f.pdf === null) out.push(f.id);
  }
  return out;
}

/**
 * The document behind a filed PDF, from the existing file lookup
 * (GET /api/files/{fileId} → file.uploadId, the same contract the setup sheet
 * follows), and whether the server holds a live ingest on it (file.ingesting,
 * #5316). "gone": the file no longer exists. "unknown": the read failed.
 */
async function documentOf(fileId: string, deps: SetupDeps, signal?: AbortSignal): Promise<{ docId: string | null; ingesting: boolean } | "gone" | "unknown"> {
  const res = await call(deps, "GET", `/api/files/${encodeURIComponent(fileId)}`, { signal });
  if (res.status === 404) return "gone";
  if (!res.ok) return "unknown";
  const file = (res.body.file ?? {}) as { uploadId?: unknown; ingesting?: unknown };
  const docId = typeof file.uploadId === "string" && file.uploadId ? file.uploadId : null;
  return { docId, ingesting: file.ingesting === true };
}

export type PendingCheck = {
  /** false: the file list could not be read, or the check went stale; nothing was written. */
  ok: boolean;
  pending: PendingManual[];
  /** File ids attached as sources by this check. */
  attached: string[];
  /** Document ids of those attachments, in the same order (#5344 F1). */
  attachedDocIds: string[];
  failed: Array<{ fileId: string; message: string }>;
  /** Display name of every file this check found, attached ones included. */
  filenames: Record<string, string>;
  /**
   * #6525: filed files this check could not decide (whether it is a PDF, #6520),
   * and that are not a known source by file or document id (#6526). They never
   * stop the confirmed PDFs from being followed; the panel offers Check again.
   */
  unknown: Undecided[];
};

/** #6525: a filed file this check could not decide, with what its file lookup said (#6525 F2). */
export type Undecided = { fileId: string; docId: string | null; ingesting: boolean };

/** #6525 F1: the most an undecided file's lookup may hold up a check. */
export const UNDECIDED_LOOKUP_MS = 4000;
/** #6539 R2 F5: undecided lookups in flight at once, so confirmed reads keep capacity. */
export const UNDECIDED_LOOKUP_CONCURRENCY = 2;

/** The promise's value, or null once `ms` passes first. */
async function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  try { return await Promise.race([p, deadline]); } finally { clearTimeout(timer); }
}

/**
 * #6525: the rows the panel shows after a check. A file the check could not
 * decide keeps the row the panel already showed for it (never hidden by a
 * failed lookup, #6520); every other row is this check's.
 */
export function shownAfterCheck(shown: readonly PendingManual[], r: Pick<PendingCheck, "pending" | "unknown">): PendingManual[] {
  const listed = new Set(r.pending.map((p) => p.fileId));
  const undecided = new Map(r.unknown.map((u) => [u.fileId, u]));
  const kept: PendingManual[] = [];
  for (const p of shown) {
    const u = undecided.get(p.fileId);
    if (!u || listed.has(p.fileId)) continue;
    // #6525 F2: current evidence, not the old row: reading only while an ingest runs.
    kept.push({ ...p, docId: u.docId ?? p.docId, state: u.ingesting ? "reading" : "unverified" });
  }
  return [...r.pending, ...kept];
}

export const ATTACH_FAILED = "Couldn't be added as a source. Try again.";

/**
 * #5325: the host's sources plus documents this panel attached itself. The host
 * refreshes its sources without being awaited, so a check right after an attach
 * would otherwise read the old list and offer the just-attached manual again.
 */
export function knownSources(host: readonly SourceRef[], attachedDocIds: Iterable<string>): SourceRef[] {
  const have = new Set(host.map((s) => s.docId));
  const extra: SourceRef[] = [];
  for (const docId of attachedDocIds) if (!have.has(docId)) { have.add(docId); extra.push({ docId, fileId: null }); }
  return [...host, ...extra];
}

/**
 * #5327: documents this panel attached stay counted as sources only until the
 * host's own sources list them. After that the host is the authority, so a
 * later detach elsewhere shows the manual again instead of hiding it.
 */
export function outstandingAttached(attachedDocIds: Iterable<string>, host: readonly SourceRef[]): Set<string> {
  const listed = new Set(host.map((s) => s.docId));
  return new Set([...attachedDocIds].filter((docId) => !listed.has(docId)));
}

/**
 * #5322: every file the technician approved for this project: the files chosen
 * at Create project plus files sent with Upload again in this panel (a 202
 * reading retry). The tap is the approval, so it still holds after a reload
 * empties the setup approvals.
 */
export function approvedFiles(setup: ReadonlySet<string>, retried: Iterable<string>): Set<string> {
  return new Set([...setup, ...retried]);
}

/**
 * One read of the project's files; attaches each readable file in `approved`.
 * `stale()` true (the project closed or changed) stops before any write.
 */
export async function checkPendingManuals(
  input: {
    notebookId: string; nodeId: string; sources: readonly SourceRef[]; approved: ReadonlySet<string>;
    /**
     * #6539 R2 F1: told of each attachment the moment its POST succeeds, even
     * when the check is retired afterwards, so a committed attach is never lost.
     */
    onAttach?: (fileId: string, docId: string, filename: string) => void;
    /** #6539 R3 F1: documents whose attach POST is in flight across polls; never posted twice. */
    attaching?: Set<string>;
  },
  deps: SetupDeps,
  stale: () => boolean = () => false,
): Promise<PendingCheck> {
  // #6539 R2 F5: every undecided lookup this check starts is aborted when the
  // check ends (deadline, retirement or completion), so none outlives it.
  const abort = new AbortController();
  try {
    return await runCheck(input, deps, stale, abort.signal);
  } finally {
    abort.abort();
  }
}

async function runCheck(
  input: Parameters<typeof checkPendingManuals>[0],
  deps: SetupDeps,
  stale: () => boolean,
  signal: AbortSignal,
): Promise<PendingCheck> {
  const none: PendingCheck = { ok: false, pending: [], attached: [], attachedDocIds: [], failed: [], filenames: {}, unknown: [] };
  const res = await call(deps, "GET", `/api/namespace/node/${encodeURIComponent(input.nodeId)}/files/`);
  if (!res.ok || stale()) return none;
  const sourceDocs = new Set(input.sources.map((s) => s.docId));
  // Unknown is not "not a PDF" (#6520), but it is not a reason to stop
  // following the confirmed PDFs either (#6525). A file attached moments ago is
  // known only by its document id (knownSources), so each unknown file is
  // resolved to its document before it is reported (#6526). Those lookups run
  // beside the confirmed pass under a deadline, so a slow one never holds up
  // recovery (#6525 F1).
  // At most UNDECIDED_LOOKUP_CONCURRENCY run at once (#6539 R2 F5); a file not
  // answered by the deadline counts as unknown.
  const ids = unknownFiled(res.body, input.sources);
  // #6539 R3 F5: undecided reads stop at their own deadline or when the check ends.
  const undecided = new AbortController();
  signal.addEventListener("abort", () => undecided.abort(), { once: true });
  const answered = new Map<string, Awaited<ReturnType<typeof documentOf>>>();
  let next = 0;
  const worker = async () => {
    while (next < ids.length && !undecided.signal.aborted) {
      const fileId = ids[next++]!;
      answered.set(fileId, await documentOf(fileId, deps, undecided.signal).catch(() => "unknown" as const));
    }
  };
  const settled = withDeadline(Promise.all(Array.from({ length: Math.min(UNDECIDED_LOOKUP_CONCURRENCY, ids.length) }, worker)), UNDECIDED_LOOKUP_MS);
  void settled.then((v) => { if (v === null) undecided.abort(); });
  const lookups = settled.then(() => ids.map((fileId) => ({ fileId, doc: answered.get(fileId) ?? ("unknown" as const) })));
  const filed = filedManuals(res.body, input.sources);
  const pending: PendingManual[] = [];
  for (const f of filed) {
    // Every filed PDF is looked up: the list's `indexed` flag cannot say whether
    // reading is underway, and an unproven "still being read" is the #5316 lie.
    const doc = await documentOf(f.fileId, deps);
    if (stale()) return none;
    if (doc === "gone") continue;
    // A failed lookup proves nothing either way: report the check failed (the
    // panel offers Check again) rather than guess reading.
    if (doc === "unknown") return none;
    if (doc.docId && sourceDocs.has(doc.docId)) continue;
    const state = doc.docId ? "readable" : doc.ingesting ? "reading" : "unread";
    pending.push({ fileId: f.fileId, filename: f.filename, docId: doc.docId, state });
  }
  const filenames = Object.fromEntries(pending.map((p) => [p.fileId, p.filename]));
  const undecidedOf = async (): Promise<Undecided[]> => {
    const out: Undecided[] = [];
    for (const { fileId, doc } of await lookups) {
      if (doc === "gone") continue;
      if (doc !== "unknown" && doc.docId && sourceDocs.has(doc.docId)) continue;
      out.push({ fileId, docId: doc === "unknown" ? null : doc.docId, ingesting: doc !== "unknown" && doc.ingesting });
    }
    return out;
  };
  const attached: string[] = [];
  const attachedDocIds: string[] = [];
  const failed: PendingCheck["failed"] = [];
  for (const p of pending) {
    if (p.state !== "readable" || !p.docId || !input.approved.has(p.fileId)) continue;
    if (stale()) return { ok: false, pending, attached, attachedDocIds, failed, filenames, unknown: [] };
    if (input.attaching?.has(p.docId)) continue;
    input.attaching?.add(p.docId);
    const att = await attach(input.notebookId, p.docId, deps).finally(() => input.attaching?.delete(p.docId!));
    if (att.ok) { attached.push(p.fileId); attachedDocIds.push(p.docId); input.onAttach?.(p.fileId, p.docId, p.filename); }
    else failed.push({ fileId: p.fileId, message: attachMessage(att) });
  }
  const unknown = await undecidedOf();
  if (stale()) return { ok: false, pending, attached, attachedDocIds, failed, filenames, unknown: [] };
  return { ok: true, pending: pending.filter((p) => !attached.includes(p.fileId)), attached, attachedDocIds, failed, filenames, unknown };
}

/**
 * The panel's bookkeeping after a check attached files (#5344 F1): remember each
 * attached document until the host lists it, and retire the Upload again approval
 * it consumed. Without the first half a late host refresh lets the next poll offer
 * the just-attached manual again.
 */
export function settleAttachments(r: Pick<PendingCheck, "attached" | "attachedDocIds">, attachedDocs: Set<string>, retried: Set<string>): void {
  for (const docId of r.attachedDocIds) attachedDocs.add(docId);
  for (const fileId of r.attached) retried.delete(fileId);
}

/** One explicit Add (a technician tap): attach a readable file to this project. */
export async function addPendingManual(notebookId: string, docId: string, deps: SetupDeps): Promise<{ ok: boolean; message: string | null }> {
  const att = await attach(notebookId, docId, deps);
  return att.ok ? { ok: true, message: null } : { ok: false, message: attachMessage(att) };
}

export type ReuploadOutcome =
  /** filename: the PDF the technician picked, which may differ from the pending row. */
  | { kind: "attached"; docId: string; filename: string }
  /**
   * fileId (#5322): the canonical stored file the server is reading now. A
   * different copy of the PDF gets its own id, so the panel must follow this
   * id, not the pending row's, as the technician's approval.
   */
  | { kind: "reading"; fileId: string | null }
  | { kind: "unread"; message: string }
  | { kind: "failed"; message: string };

export const REUPLOAD_FAILED = "Couldn't upload this file. Try again.";
export const NOT_READ = "This file couldn't be read. Try another copy of the PDF.";

/**
 * #5316 Upload again (a technician tap with the PDF picked again): re-send it
 * through the same node upload the setup sheet uses, to this project's own node.
 * A returned document (fresh, or the existing one for identical bytes) is
 * attached to this project once; a 202 is being read now; anything else is
 * reported, never shown as reading.
 */
export async function reuploadPendingManual(
  input: { notebookId: string; nodeId: string; file: File },
  deps: SetupDeps,
): Promise<ReuploadOutcome> {
  const form = new FormData();
  form.append("file", input.file);
  const up = await call(deps, "POST", `/api/namespace/node/${encodeURIComponent(input.nodeId)}/files/`, { form });
  if (!up.ok) return { kind: "failed", message: messageOf(up, REUPLOAD_FAILED) };
  if (up.status === 202 && up.body.indexing === true) {
    const fileId = up.body.fileId;
    return { kind: "reading", fileId: typeof fileId === "string" && fileId ? fileId : null };
  }
  const docId = up.body.uploadId;
  if (up.body.indexed === true && typeof docId === "string" && docId) {
    const att = await attach(input.notebookId, docId, deps);
    return att.ok ? { kind: "attached", docId, filename: input.file.name } : { kind: "failed", message: attachMessage(att) };
  }
  const warning = up.body.warning;
  return { kind: "unread", message: typeof warning === "string" && warning ? warning : NOT_READ };
}

/** The existing sources door; the server upserts, so a repeat never duplicates the source. */
const attach = (notebookId: string, docId: string, deps: SetupDeps) =>
  call(deps, "POST", `/api/equipment-notebooks/${encodeURIComponent(notebookId)}/sources/`, { json: { docId, sourceRole: "manual" } });

const attachMessage = (res: HttpResult) => (res.status === 401 ? "Sign in again to continue." : ATTACH_FAILED);
