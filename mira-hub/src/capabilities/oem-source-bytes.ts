/**
 * #6119: a manufacturer manual opens at the cited page.
 *
 * A shared-library citation (`knowledge_entries.is_private = false`, an http(s)
 * `source_url`, no parked file) used to open the vendor's own address. Android
 * Chrome has no inline PDF viewer and the Hub's cited-page viewer can only draw a
 * same-origin PDF, so the technician got a download or page 1 instead of the
 * cited page. This module serves the copy of that public PDF the trusted OEM
 * crawler stored in `oem_source_documents` (migration 119) when it read the manual
 * in: the same bytes the indexed text came from, replaced only when the vendor
 * revises the file (mira-crawler `ingest/source_documents.py`).
 *
 * The Hub never contacts a vendor. The byte route sends only a `knowledge_entries`
 * id; the URL is read from a non-private row on the server and looked up in the
 * stored copies. No stored copy means the viewer falls back to the vendor link.
 */
import { createHash } from "node:crypto";
import pool from "@/lib/db";
import { displayPage } from "@/lib/manual-rag";
import { OEM_SOURCE_HOSTS } from "./oem-source-hosts";

export { OEM_SOURCE_HOSTS };

/**
 * Default-off gate. Off (unset, empty, anything but "1"/"true") keeps every citation on its
 * raw vendor link and the byte route answers 404, so nothing reaches `oem_source_documents`
 * before migration 119 is applied. Read at call time, never at module load.
 */
export const OEM_VIEWER_FLAG = "MIRA_OEM_VIEWER";

export function oemViewerEnabled(): boolean {
  const v = process.env[OEM_VIEWER_FLAG];
  return v === "1" || v === "true";
}

const HOSTS = new Set(OEM_SOURCE_HOSTS);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isEntryId(id: string): boolean {
  return UUID_RE.test(id);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The URL, parsed, when it is an https address on an allowlisted vendor host; else null. */
export function allowedSourceUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  return HOSTS.has(url.hostname.toLowerCase()) ? url : null;
}

/** The file name the browser is offered: the URL's last path segment, as a PDF name. */
export function pdfFilename(url: string): string {
  let last = "";
  try {
    last = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
  } catch {
    last = "";
  }
  const safe = last.replace(/[^\w.\- ()]+/g, "_").slice(0, 120);
  if (!safe) return "manual.pdf";
  return /\.pdf$/i.test(safe) ? safe : `${safe}.pdf`;
}

/**
 * The shared-library row a citation may open through the Hub's own copy: only a public
 * manufacturer manual chunk (no parked document id, not private, an https address on an
 * curated vendor host). An upload, a private row, or any other address returns null and
 * keeps its old link.
 */
export function oemSourceEntryId(chunk: {
  docId?: string | null;
  isPrivate?: boolean;
  entryId?: string | null;
  sourceUrl?: string | null;
}): string | null {
  if (!oemViewerEnabled()) return null;
  if (chunk.docId || chunk.isPrivate !== false || !chunk.entryId) return null;
  // Only a curated OEM address (https, a sources.yaml vendor host) — the only manuals the trusted
  // crawler stores. Anything else keeps its raw vendor link, so a forum post is never a dead end.
  return allowedSourceUrl(chunk.sourceUrl ?? "") ? chunk.entryId : null;
}

/**
 * The citation fields for the Hub's own copy, or null (the citation keeps its old link). The
 * viewer draws exactly `page`, so a legacy chunk ordinal stored as a page (#2910, see
 * `displayPage`) is no page at all rather than a wrong one. A page the crawler marked as the
 * file's physical page is kept even when it equals the ordinal (R3 F4).
 */
export function oemCitationLink(chunk: Parameters<typeof oemSourceEntryId>[0] & {
  sourcePage?: number | null;
  chunkIndex?: number | null;
  pageProvenance?: string | null;
}): { sourceEntryId: string; page: number | null } | null {
  const sourceEntryId = oemSourceEntryId(chunk);
  if (!sourceEntryId) return null;
  const sourcePage = chunk.sourcePage ?? null;
  if (chunk.pageProvenance === "pdf_page") {
    return { sourceEntryId, page: Number.isSafeInteger(sourcePage) && (sourcePage as number) > 0 ? sourcePage : null };
  }
  return { sourceEntryId, page: displayPage({ sourcePage, chunkIndex: chunk.chunkIndex ?? null }) };
}

/** The address a shared manual chunk came from and the fingerprint of the exact file its text
 *  was read from (written by the trusted crawler at ingest, #6119 R3), or null. Raw owner pool:
 *  RLS on knowledge_entries would hide the shared rows (knowledge-entries tenant law). */
export const RESOLVE_SOURCE_SQL = `SELECT source_url, metadata->>'content_sha256' AS edition_sha256 FROM knowledge_entries
    WHERE id = $1::uuid AND is_private = false AND source_url ~ '^https?://' LIMIT 1`;

/** The crawler's stored copy of that address, only when it is the very file the cited chunk was
 *  read from: a chunk with no fingerprint, or from another edition, gets no copy (R3 F11/F12).
 *  Metadata only — the bytes are read in slices by `COPY_SLICE_SQL` (#6119 R2 F3). */
export const STORED_COPY_SQL = `SELECT content_sha256, byte_length, fetched_at FROM oem_source_documents WHERE url_sha256 = $1 AND content_sha256 = $2`;

/** One slice of that copy, pinned to the edition the delivery started with: if the crawler swaps
 *  in a revision mid-delivery the row no longer matches and the stream fails rather than splice
 *  two editions. `substring` on bytea is 1-based. */
export const COPY_SLICE_SQL = `SELECT substring(content FROM $3 FOR $4) AS part FROM oem_source_documents WHERE url_sha256 = $1 AND content_sha256 = $2`;

/** Bytes per slice. A delivery holds at most one slice in memory at a time. */
export const SLICE_BYTES = 1024 * 1024;
/** Deliveries one Hub process runs at once; more answer `busy` (the viewer offers the vendor link).
 *  Two of the Hub pool's five connections at most, so manuals can never starve the rest (R3 F3). */
export const MAX_DELIVERIES = 2;
/** Server-side deadline for each database step (`SET LOCAL statement_timeout`): the metadata
 *  lookup and every slice read. A stalled read is cancelled by Postgres, its connection returns to
 *  the pool and the request fails to the vendor link (R3 F3, R4 F16). */
export const SLICE_DEADLINE_MS = 5_000;
/** A delivery whose reader asks for nothing for this long is ended and its slot freed. */
export const IDLE_MS = 60_000;

type StoredRow = { content_sha256?: string | null; byte_length?: number | string | null; fetched_at?: Date | string | null };

export type OemSourceResult =
  | { kind: "ok"; stream: ReadableStream<Uint8Array>; byteLength: number; filename: string; readInAt: string }
  | { kind: "not_found" }
  | { kind: "not_stored" }
  | { kind: "busy" };

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
type SliceClient = { query: Query; release: () => void };
type Db = { query: Query; connect: () => Promise<SliceClient> };

export type SourceDeps = { db: Db; sliceBytes?: number; idleMs?: number; sliceDeadlineMs?: number };

/** One step on one pooled connection, in its own short read-only transaction under a server-side
 *  deadline, so each step's deadline applies to it alone and the connection always goes back. */
async function readOnly<T>(db: Db, deadlineMs: number, run: (query: Query) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN READ ONLY");
    // A literal: SET takes no bind parameters. Always a positive integer here.
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(deadlineMs))}`);
    const out = await run((sql, params) => client.query(sql, params));
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function readSlice(db: Db, params: unknown[], deadlineMs: number): Promise<Uint8Array | null> {
  const res = await readOnly(db, deadlineMs, (query) => query(COPY_SLICE_SQL, params));
  return (res.rows[0]?.part as Uint8Array | null | undefined) ?? null;
}

type Located =
  | { kind: "not_found" }
  | { kind: "not_stored" }
  | { kind: "located"; sourceUrl: string; urlSha: string; contentSha: string; byteLength: number; row: StoredRow };

/** Which stored copy the entry cites, if any: both metadata reads in one deadline-bound step. */
async function locate(db: Db, entryId: string, deadlineMs: number): Promise<Located> {
  return readOnly(db, deadlineMs, async (query) => {
    const found = await query(RESOLVE_SOURCE_SQL, [entryId]);
    const sourceUrl = String(found.rows[0]?.source_url ?? "");
    if (!sourceUrl) return { kind: "not_found" };
    const edition = String(found.rows[0]?.edition_sha256 ?? "");
    if (!/^[0-9a-f]{64}$/.test(edition)) return { kind: "not_stored" };
    const urlSha = sha256Hex(sourceUrl);
    const row = (await query(STORED_COPY_SQL, [urlSha, edition])).rows[0] as StoredRow | undefined;
    const byteLength = Number(row?.byte_length ?? 0);
    const contentSha = String(row?.content_sha256 ?? "");
    if (!row || !contentSha || !Number.isSafeInteger(byteLength) || byteLength <= 0) return { kind: "not_stored" };
    return { kind: "located", sourceUrl, urlSha, contentSha, byteLength, row };
  });
}

const defaultSourceDeps = (): SourceDeps => ({ db: pool as unknown as Db });

let inFlight = 0;
/** Deliveries currently holding a slot (tests and logs). */
export function deliveriesInFlight(): number {
  return inFlight;
}

/** One of the `MAX_DELIVERIES` slots: given back once, however many times `release` is called. */
export type DeliverySlot = { release: () => void };

/** Take a slot, or null when all are held. The byte route takes one before its session lookup
 *  (R5 F23), so no more than `MAX_DELIVERIES` manual requests touch the pool at any point. */
export function admitDelivery(): DeliverySlot | null {
  if (inFlight >= MAX_DELIVERIES) return null;
  inFlight += 1;
  let given = false;
  return {
    release: () => {
      if (given) return;
      given = true;
      inFlight -= 1;
    },
  };
}

/**
 * The public manual behind one shared knowledge_entries row, from the copy the crawler stored.
 * A slot is taken BEFORE any database work (R4 F16), so at most `MAX_DELIVERIES` requests touch
 * the pool at once and the rest answer `busy` without a connection. One deadline-bound metadata
 * step, then a stream that reads one slice per pull (backpressure: a slow reader means no further
 * reads), so memory per delivery is one slice however large the manual. The slot is freed on any
 * early answer or failure, and once streaming, when the stream ends, errors, is cancelled
 * (client gone) or sits idle for `IDLE_MS`. Nothing is fetched from a vendor.
 */
export async function oemSourceBytes(
  entryId: string,
  deps: SourceDeps = defaultSourceDeps(),
  held?: DeliverySlot,
): Promise<OemSourceResult> {
  // A slot passed in (`held`) is owned from here on: released on every answer but a stream,
  // and by the stream once it ends.
  if (!isEntryId(entryId)) {
    held?.release();
    return { kind: "not_found" };
  }
  const slot = held ?? admitDelivery();
  if (!slot) return { kind: "busy" };
  const deadlineMs = deps.sliceDeadlineMs ?? SLICE_DEADLINE_MS;
  let located: Located;
  try {
    located = await locate(deps.db, entryId, deadlineMs);
  } catch (err) {
    slot.release();
    throw err;
  }
  if (located.kind !== "located") {
    slot.release();
    return located;
  }
  const { sourceUrl, urlSha, contentSha, byteLength, row } = located;

  const slice = deps.sliceBytes ?? SLICE_BYTES;
  const idleMs = deps.idleMs ?? IDLE_MS;
  let sent = 0;
  // A read still running when the client goes away keeps the slot until Postgres has stopped it.
  let reading: Promise<unknown> | null = null;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (idle) clearTimeout(idle);
    slot.release();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        idle = setTimeout(() => {
          release();
          controller.error(new Error("oem source delivery idle"));
        }, idleMs);
      },
      async pull(controller) {
        if (idle) clearTimeout(idle);
        try {
          const want = Math.min(slice, byteLength - sent);
          const read = readSlice(deps.db, [urlSha, contentSha, sent + 1, want], deadlineMs);
          reading = read;
          const part = await read.finally(() => {
            reading = null;
          });
          if (!part || part.length !== want) throw new Error("stored copy changed during delivery");
          sent += part.length;
          controller.enqueue(new Uint8Array(part));
          if (sent >= byteLength) {
            release();
            controller.close();
            return;
          }
          idle = setTimeout(() => {
            release();
            controller.error(new Error("oem source delivery idle"));
          }, idleMs);
        } catch (err) {
          release();
          controller.error(err);
        }
      },
      cancel() {
        if (idle) clearTimeout(idle);
        if (reading) void reading.then(release, release);
        else release();
      },
    },
    // Pull only when the reader has taken the previous slice.
    { highWaterMark: 0 },
  );
  const readIn = row.fetched_at ? new Date(row.fetched_at) : null;
  return {
    kind: "ok",
    stream,
    byteLength,
    filename: pdfFilename(sourceUrl),
    readInAt: readIn && Number.isFinite(readIn.getTime()) ? readIn.toISOString() : "",
  };
}
