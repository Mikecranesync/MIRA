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
 * `displayPage`) is no page at all rather than a wrong one.
 */
export function oemCitationLink(chunk: Parameters<typeof oemSourceEntryId>[0] & {
  sourcePage?: number | null;
  chunkIndex?: number | null;
}): { sourceEntryId: string; page: number | null } | null {
  const sourceEntryId = oemSourceEntryId(chunk);
  if (!sourceEntryId) return null;
  return { sourceEntryId, page: displayPage({ sourcePage: chunk.sourcePage ?? null, chunkIndex: chunk.chunkIndex ?? null }) };
}

/** The address a shared manual chunk came from, or null. Raw owner pool: RLS on
 *  knowledge_entries would hide the shared rows (knowledge-entries tenant law). */
export const RESOLVE_SOURCE_SQL = `SELECT source_url FROM knowledge_entries
    WHERE id = $1::uuid AND is_private = false AND source_url ~ '^https?://' LIMIT 1`;

/** The crawler's stored copy of that address: written only by the trusted OEM crawler, in the
 *  same transaction as the chunks it was indexed from, so it is always the indexed edition. */
export const STORED_COPY_SQL = `SELECT content, fetched_at FROM oem_source_documents WHERE url_sha256 = $1`;

type StoredRow = { content: Buffer | null; fetched_at?: Date | string | null };

export type OemSourceResult =
  | { kind: "ok"; bytes: Buffer; filename: string; readInAt: string }
  | { kind: "not_found" }
  | { kind: "not_stored" };

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

export type SourceDeps = { db: Db };

const defaultSourceDeps = (): SourceDeps => ({ db: pool as unknown as Db });

/**
 * The bytes of the public manual behind one shared knowledge_entries row, from the copy the
 * crawler stored. Two short reads; nothing is fetched. `not_stored` (no copy yet, e.g. a manual
 * read in before this change and not re-crawled) sends the viewer to the vendor link.
 */
export async function oemSourceBytes(entryId: string, deps: SourceDeps = defaultSourceDeps()): Promise<OemSourceResult> {
  if (!isEntryId(entryId)) return { kind: "not_found" };
  const found = await deps.db.query(RESOLVE_SOURCE_SQL, [entryId]);
  const sourceUrl = String(found.rows[0]?.source_url ?? "");
  if (!sourceUrl) return { kind: "not_found" };
  const row = (await deps.db.query(STORED_COPY_SQL, [sha256Hex(sourceUrl)])).rows[0] as StoredRow | undefined;
  if (!row?.content) return { kind: "not_stored" };
  const readIn = row.fetched_at ? new Date(row.fetched_at) : null;
  return {
    kind: "ok",
    bytes: Buffer.from(row.content),
    filename: pdfFilename(sourceUrl),
    readInAt: readIn && Number.isFinite(readIn.getTime()) ? readIn.toISOString() : "",
  };
}
