/**
 * One-hop "see page N" expansion for the notebook (v2) path (#6030 F2/F3).
 *
 * When a passage retrieval already admitted says "see page 45", the page it points to can hold the
 * answer and still sit outside the top-K. This reads that page, BEFORE the citations and the prompt
 * are frozen, so the same evidence set drives the prompt, the source chips, the cited-page safety
 * read and the answer validators. Nothing here changes ranking: retrieval is untouched and the
 * added chunks carry rank 0.
 *
 * What a reference means:
 *  - It names a PRINTED page. The physical page is the one PDF page whose stored `page_label`
 *    (the PDF's own /PageLabels, saved at ingest — the same source manual-safety-chapter.ts uses) is
 *    that printed number, within the referring chunk's OWN document. No label, or two pages with
 *    that label, and the reference adds nothing: an offset is never guessed and "printed N" is never
 *    assumed to be "PDF page N". The physical page stays the citation page (`sourcePage`).
 *  - A section number is NOT a page; section references are never followed (no authoritative
 *    section-to-page mapping exists in a chunk pool).
 *  - "Same manual" is the originating document identity AND file: targets are (doc_id, source_url,
 *    label) tuples bound with unnest, never the cross product of a set of pages and a set of URLs.
 *  - The read is pinned to the tenant, the v2 route, the validated notebook document set and the
 *    approval predicate retrieval uses, so it can neither widen scope nor admit an unselected,
 *    unapproved or other-tenant row.
 *
 * Supported lane: notebook (v2) chunks that carry a docId. Shared-OEM rows have no docId and are not
 * expanded. One hop only: references found in the added pages are never followed. Read-only and
 * fail-open at the caller: on any error the turn keeps exactly the retrieved chunks.
 */
import type { PoolClient } from "pg";
import { lineBreaks } from "@/capabilities/context-selection";
import { exactModelKey } from "@/capabilities/table-rows";
import { approvalGateEnabled, approvedSourceFilterSql, PAGE_LABEL_SQL, tableExclusionFor, type ManualChunk } from "@/lib/manual-rag";

/** Printed-page targets per turn, across all documents. */
export const REFERENCE_MAX_TARGETS = 5;
/** Chunks read per target page (ingest splits a page into ~1000-character chunks). */
export const REFERENCE_ROWS_PER_PAGE = 8;
/** Chunks added per turn, in total. */
export const REFERENCE_MAX_ROWS = 20;
/**
 * Candidates READ per target page and in total. The caps above count ADMITTED, distinct chunks: model
 * admission, unresolved-row rejection and duplicate suppression run after the read, so capping the read
 * itself let inadmissible early chunks use up a page's budget (native review 4 F16). The scan is bounded.
 */
export const REFERENCE_SCAN_ROWS_PER_PAGE = REFERENCE_ROWS_PER_PAGE * 4;
export const REFERENCE_SCAN_MAX_ROWS = REFERENCE_MAX_ROWS * 4;
/** Wall-clock bound across the two queries, enforced on each query's own timeout and re-checked after each. */
export const REFERENCE_DEADLINE_MS = 4_000;
/** Per-query ceilings; each is also capped by what is left of REFERENCE_DEADLINE_MS. */
export const REFERENCE_LABEL_TIMEOUT_MS = 2_000;
export const REFERENCE_PAGE_TIMEOUT_MS = 3_000;

export type PageReference = { docId: string; sourceUrl: string; label: string };

// A printed page label: digits, optionally "N-M" (chapter-section labels such as "2-15" are exact
// labels, never numeric ranges). Each reference ITEM is read whole first, including any dash
// continuation, spaced or not, ASCII or Unicode ("12-34A", "12–34", "12 – 34", "17.5"), and only an item
// that is exactly a label is kept: a range or compound is never read as its first page, and an
// unsupported item in a list does not cost the list's valid ones (#6030 F3, native reviews 2-4).
const LABEL_RE = /^[0-9]{1,4}(?:-[0-9]{1,4})?$/;
const DASH = "[-\\u2010-\\u2015\\u2212]";
const PART = "[0-9A-Za-z_]*(?:\\.[0-9A-Za-z_]+)*";
const ITEM = `[0-9]${PART}(?:(?:${DASH}[0-9A-Za-z_]|\\s*${DASH}\\s*[0-9])${PART})*`;
const SEP = "\\s*(?:,\\s*and|,|and|&)\\s*";
const VERB = "(?:see|refer(?:s)?\\s+to|consult|check)";
const SINGLE_RE = new RegExp(`\\b${VERB}\\s+(?:page|p\\.?)\\s*(${ITEM})`, "gi");
const LIST_RE = new RegExp(`\\b${VERB}\\s+(?:pages|pp\\.?)\\s*(${ITEM}(?:${SEP}${ITEM})+)`, "gi");
const AND_PAGE_RE = new RegExp(`\\b(?:and|&)\\s+(?:page|p\\.?)\\s*(${ITEM})`, "gi");
const ITEM_SPLIT_RE = new RegExp(`${SEP}(?=[0-9])`, "i");
const isLabel = (item: string): boolean => LABEL_RE.test(item.trim());
const SECTION_RE = /\b(?:see|refer(?:s)?\s+to|consult|check)\s+(?:section|sec\.?|§)\s*[0-9][0-9.]*/gi;

/** The printed page labels a text points to, in order of appearance (deduped), and whether it also points to sections. */
export function extractPageReferences(text: string): { labels: string[]; sectionRefs: number } {
  const hits: Array<{ at: number; label: string }> = [];
  for (const m of text.matchAll(LIST_RE)) {
    let at = m.index ?? 0;
    for (const part of m[1].split(ITEM_SPLIT_RE)) {
      const label = part.trim();
      if (isLabel(label)) hits.push({ at: at++, label });
    }
  }
  for (const m of text.matchAll(SINGLE_RE)) {
    const at = m.index ?? 0;
    if (isLabel(m[1])) hits.push({ at, label: m[1].trim() });
    // "see page 15 for specs and page 20 for wiring": a coordinated page in the same sentence.
    const rest = text.slice(at + m[0].length);
    const sentence = rest.split(/[.;](?=\s|$)/)[0];
    for (const c of sentence.matchAll(AND_PAGE_RE)) if (isLabel(c[1])) hits.push({ at: at + m[0].length + (c.index ?? 0), label: c[1].trim() });
  }
  hits.sort((a, b) => a.at - b.at);
  const labels: string[] = [];
  for (const h of hits) if (!labels.includes(h.label)) labels.push(h.label);
  return { labels, sectionRefs: [...text.matchAll(SECTION_RE)].length };
}

/**
 * Targets named by the RETRIEVED chunks only (never by chunks this module added: one hop). A chunk
 * without a document id or file is not expanded. A reference to the chunk's own printed page is
 * skipped. At most REFERENCE_MAX_TARGETS, in retrieval order.
 */
export function referenceTargets(retrieved: readonly ManualChunk[]): PageReference[] {
  const out: PageReference[] = [];
  const seen = new Set<string>();
  for (const c of retrieved) {
    if (!c.docId || !c.sourceUrl) continue;
    for (const label of extractPageReferences(c.content).labels) {
      if (c.pageLabel && c.pageLabel === label) continue;
      const key = `${c.docId}\u0000${c.sourceUrl}\u0000${label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ docId: c.docId, sourceUrl: c.sourceUrl, label });
      if (out.length >= REFERENCE_MAX_TARGETS) return out;
    }
  }
  return out;
}

const normalized = (s: string): string => s.replace(/\s+/g, " ").trim();
const identity = (docId: string | null | undefined, url: string, page: number | null, content: string): string =>
  [docId ?? "", url, page == null ? "?" : String(page), normalized(content)].join("\u0000");

function tableModelsOf(raw: unknown): string[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      list = [];
    }
  }
  return Array.isArray(list) ? list.map((m) => exactModelKey(String(m))).filter((k) => k.length > 0) : [];
}

/**
 * The chunks of every page the retrieved chunks refer to, ready to append after the existing
 * evidence (so no citation number moves). `existing` is everything already in the turn's evidence;
 * exact duplicate passages (same document, file, page, whitespace-normalised text) are not repeated.
 */
export async function retrieveReferencedPageChunks(
  client: Pick<PoolClient, "query">,
  tenantId: string,
  retrieved: readonly ManualChunk[],
  opts: {
    docIds: readonly string[];
    approvedSourceDocIds?: readonly string[];
    existing?: readonly ManualChunk[];
    /** The record number retrieval itself judged passages by (retrieveNodeChunks diagnostics.recordNumber:
     *  confirmed AND on record, else null). Added pages are held to the SAME table-admission rule.
     *  `undefined` means the caller did not say: applicability cannot then be judged, so any row whose
     *  table is tagged for specific models is left out (fail closed). `null` admits as retrieval does. */
    recordNumber?: string | null;
    now?: () => number;
  },
): Promise<ManualChunk[]> {
  const scope = opts.docIds.filter(Boolean);
  const targets = referenceTargets(retrieved).filter((t) => scope.includes(t.docId));
  if (targets.length === 0 || scope.length === 0) return [];
  const now = opts.now ?? Date.now;
  const deadline = now() + REFERENCE_DEADLINE_MS;
  const left = (): number => deadline - now();
  const approved = (opts.approvedSourceDocIds ?? []).filter(Boolean);
  const admitApproved = approved.length > 0 && approvalGateEnabled();

  // 1) printed label -> physical page, per (document, file): exactly one page or nothing.
  const p1: unknown[] = [tenantId, scope, targets.map((t) => t.docId), targets.map((t) => t.sourceUrl), targets.map((t) => t.label)];
  if (admitApproved) p1.push(approved);
  // SET LOCAL: scoped to the caller's transaction (withTenantContext), so it cannot leak to other uses.
  const t1 = Math.min(REFERENCE_LABEL_TIMEOUT_MS, left());
  if (t1 < 1) return [];
  await client.query(`SET LOCAL statement_timeout = '${Math.floor(t1)}ms'`);
  const resolved = await client.query(
    `SELECT doc_id::text AS doc_id, source_url, NULLIF(BTRIM(metadata->>'page_label'), '') AS printed,
            min(COALESCE(page_start, source_page)) AS first_pg, max(COALESCE(page_start, source_page)) AS last_pg
       FROM knowledge_entries
      WHERE tenant_id = $1
        AND ingest_route = 'v2'
        ${approvedSourceFilterSql(admitApproved ? 6 : null)}
        AND doc_id::text = ANY($2::text[])
        AND (doc_id::text, source_url, NULLIF(BTRIM(metadata->>'page_label'), '')) IN (
          SELECT * FROM unnest($3::text[], $4::text[], $5::text[])
        )
      GROUP BY doc_id, source_url, NULLIF(BTRIM(metadata->>'page_label'), '')`,
    p1,
  );
  const pages: Array<{ docId: string; sourceUrl: string; page: number }> = [];
  for (const r of resolved.rows as Array<Record<string, unknown>>) {
    const first = Number(r.first_pg);
    if (!Number.isInteger(first) || first < 1 || first !== Number(r.last_pg)) continue; // ambiguous or unnumbered
    pages.push({ docId: String(r.doc_id), sourceUrl: String(r.source_url), page: first });
  }
  if (pages.length === 0) return [];
  const t2 = Math.min(REFERENCE_PAGE_TIMEOUT_MS, left());
  if (t2 < 1) return [];

  // 2) those pages' chunks: a bounded candidate scan; the per-page and total caps apply to admitted chunks below.
  const p2: unknown[] = [tenantId, scope, pages.map((p) => p.docId), pages.map((p) => p.sourceUrl), pages.map((p) => p.page), REFERENCE_SCAN_ROWS_PER_PAGE, REFERENCE_SCAN_MAX_ROWS];
  if (admitApproved) p2.push(approved);
  await client.query(`SET LOCAL statement_timeout = '${Math.floor(t2)}ms'`);
  const read = await client.query(
    `SELECT id::text AS id, content, doc_id::text AS doc_id, source_url, pg, ${PAGE_LABEL_SQL}, verified,
            cidx AS page_chunk_order,
            table_models, table_unqualified, table_scope, table_header
       FROM (
         SELECT id, content, doc_id, source_url, COALESCE(page_start, source_page) AS pg, metadata, verified,
                metadata->'table_models' AS table_models, metadata->'table_unqualified' AS table_unqualified,
                metadata->>'table_scope' AS table_scope, metadata->>'table_header' AS table_header,
                CASE WHEN metadata->>'chunk_index' ~ '^[0-9]+$' THEN (metadata->>'chunk_index')::int END AS cidx,
                rank() OVER (
                  PARTITION BY doc_id, source_url, COALESCE(page_start, source_page)
                  ORDER BY CASE WHEN metadata->>'chunk_index' ~ '^[0-9]+$' THEN (metadata->>'chunk_index')::int END NULLS LAST, id
                ) AS rk
           FROM knowledge_entries
          WHERE tenant_id = $1
            AND ingest_route = 'v2'
            ${approvedSourceFilterSql(admitApproved ? 8 : null)}
            AND doc_id::text = ANY($2::text[])
            AND (doc_id::text, source_url, COALESCE(page_start, source_page)) IN (
              SELECT * FROM unnest($3::text[], $4::text[], $5::int[])
            )
       ) t
      WHERE rk <= $6
      ORDER BY doc_id, source_url, pg, cidx NULLS LAST, id
      LIMIT $7`,
    p2,
  );
  // Fail open past the deadline: rows that arrived late are not added.
  if (left() < 0) return [];

  const templates = new Map<string, ManualChunk>();
  for (const c of retrieved) if (c.docId && c.sourceUrl && !templates.has(`${c.docId}\u0000${c.sourceUrl}`)) templates.set(`${c.docId}\u0000${c.sourceUrl}`, c);
  // Passage identity -> line breaks of the copy already held. A copy is a duplicate unless it keeps MORE row
  // structure than the held one: a line-broken copy of a passage retrieval holds flattened is added, and
  // the prompt then shows only that copy (modelVisibleChunks; native review 2 F1, the "see page N" path).
  const seen = new Map<string, number>();
  for (const c of opts.existing ?? retrieved) {
    const k = identity(c.docId, c.sourceUrl, c.sourcePage, c.content);
    seen.set(k, Math.max(seen.get(k) ?? -1, lineBreaks(c.content)));
  }
  const out: ManualChunk[] = [];
  const perPage = new Map<string, number>();
  for (const r of read.rows as Array<Record<string, unknown>>) {
    if (out.length >= REFERENCE_MAX_ROWS) break;
    const docId = String(r.doc_id);
    const sourceUrl = String(r.source_url);
    const pageKey = `${docId}\u0000${sourceUrl}\u0000${String(r.pg)}`;
    if ((perPage.get(pageKey) ?? 0) >= REFERENCE_ROWS_PER_PAGE) continue;
    const tpl = templates.get(`${docId}\u0000${sourceUrl}`);
    // A table line the layout parser could not tie to one column is nobody's value (table-rows.ts).
    if (!tpl || r.table_scope === "unresolved" || r.table_unqualified === true || String(r.table_unqualified) === "true") continue;
    // The same passage-admission predicate retrieval applies for the confirmed record: another
    // model's explicit section/columns and untagged same-family sibling text are not evidence.
    if (opts.recordNumber === undefined ? tableModelsOf(r.table_models).length > 0 : tableExclusionFor(r, opts.recordNumber) !== null) continue;
    const content = String(r.content ?? "");
    const page = Number(r.pg);
    const key = identity(docId, sourceUrl, page, content);
    const held = seen.get(key);
    if (held !== undefined && held >= lineBreaks(content)) continue;
    seen.set(key, lineBreaks(content));
    perPage.set(pageKey, (perPage.get(pageKey) ?? 0) + 1);
    const label = typeof r.page_label === "string" && r.page_label.trim() ? r.page_label.trim() : null;
    out.push({
      ...tpl,
      content,
      docId,
      sourceUrl,
      sourcePage: page,
      pageLabel: label,
      chunkIndex: null,
      pageChunkOrder:
        r.page_chunk_order != null && /^[0-9]+$/.test(String(r.page_chunk_order).trim())
          ? Number(String(r.page_chunk_order).trim())
          : null,
      tableModels: tableModelsOf(r.table_models),
      rank: 0,
      verified: r.verified === true,
    });
  }
  return out;
}

/** #6300: maximum distinct retrieved pages whose missing same-page sibling chunks are read. */
export const SAME_PAGE_MAX_PAGES = 5;
/** Maximum additional sibling chunks admitted per retrieved page (dense 1-row-per-chunk spec tables). */
export const SAME_PAGE_ROWS_PER_PAGE = 36;
/** Maximum total same-page sibling chunks added per turn. */
export const SAME_PAGE_MAX_ROWS = 64;
export const SAME_PAGE_SCAN_ROWS_PER_PAGE = 48;
export const SAME_PAGE_SCAN_MAX_ROWS = 96;
export const SAME_PAGE_DEADLINE_MS = 2_000;
/** #6300 / Round 4 5a: maximum adjacent continuation pages (`pg ± 1`) scanned per turn. */
export const ADJACENT_SPEC_MAX_PAGES = 4;

const SPEC_TABLE_PAGE_RE =
  /\b(?:technical\s+data|table\s+[a-z0-9-]+|specifications?|power\s+(?:loss|dissipation|supply)|current\s+consumption|\bisolation\b)/i;

const SPEC_MODULE_EXCLUDED_PREFIXES = new Set([
  "RS",
  "IEC",
  "ISO",
  "DIN",
  "AWG",
  "IEEE",
  "ANSI",
  "NFPA",
  "OSHA",
  "NEMA",
  "UL",
  "CSA",
  "IP",
  "STEP",
  "CAT",
  "FIG",
  "PAGE",
  "PUB",
  "REV",
  "TABLE",
  "PART",
  "CHAP",
  "SEC",
  "NOTE",
  "TYPE",
  "VER",
  "MOD",
  "MAX",
  "MIN",
  "NOM",
  "TYP",
  "VDC",
  "VAC",
  "DC",
  "AC",
  "AP",
  "MHZ",
  "KHZ",
]);

const SPEC_QUERY_STOPWORDS = new Set([
  "about", "after", "again", "also", "been", "before", "being", "between", "both",
  "check", "could", "data", "does", "dont", "each", "either", "every", "find", "from",
  "give", "have", "into", "just", "list", "look", "manual", "manuals", "module",
  "modules", "more", "most", "much", "must", "need", "neither", "none", "only", "onto",
  "other", "over", "page", "pages", "please", "rating", "ratings", "same", "sheet",
  "should", "show", "some", "spec", "specs", "specification", "specifications", "state",
  "such", "tell", "than", "that", "their", "them", "then", "there", "these", "they",
  "this", "those", "through", "under", "unit", "units", "value", "values", "very",
  "want", "were", "what", "when", "where", "whether", "which", "while", "will", "with",
  "would", "your",
]);

/**
 * Extract normalized industrial module/catalog identifiers from a spec-table page
 * (e.g. `CM 1241` -> `CM1241`, `SM 1232` -> `SM1232`, `6ES7241-1CH32-0XB0` -> `6ES72411CH320XB0`),
 * excluding generic protocol/standard tokens (`RS485`, `RS422`, `IEC`, `IP20`, etc.).
 */
export function extractSpecModuleKeys(text: string): Set<string> {
  const keys = new Set<string>();
  const re = /\b(?:([A-Z]{2,4})[\s-](\d{3,4}[A-Z0-9-]*)|([A-Z]{2,3})(\d{3,4}[A-Z0-9-]*)|(\d[A-Z0-9]{2,}-\d?[A-Z0-9-]{2,}))\b/g;
  for (const m of text.matchAll(re)) {
    const prefix = (m[1] ?? m[3] ?? "").toUpperCase();
    if (prefix && SPEC_MODULE_EXCLUDED_PREFIXES.has(prefix)) continue;
    const raw = m[0].toUpperCase();
    if (/^\d{4}-\d{2,4}$/.test(raw)) continue;
    const norm = raw.replace(/[^A-Z0-9]/g, "");
    if (norm.length >= 5) keys.add(norm);
  }
  return keys;
}

/**
 * Extract substantive non-model question stems (e.g. `"isolated"` -> `"isolat"`, `"power"` -> `"power"`)
 * to verify an adjacent continuation page actually supplies a requested spec facet that is absent
 * from the already-retrieved page.
 */
export function extractQuestionSpecStems(query: string, moduleKeys: ReadonlySet<string>): string[] {
  const stems = new Set<string>();
  const qModules = extractSpecModuleKeys(query);
  for (const raw of query.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 4 || /^\d+$/.test(raw) || SPEC_QUERY_STOPWORDS.has(raw)) continue;
    const upper = raw.toUpperCase();
    if (moduleKeys.has(upper) || qModules.has(upper)) continue;
    if (/\d/.test(raw)) continue;
    const stem = raw.length >= 6 ? raw.slice(0, 6) : raw;
    stems.add(stem);
  }
  return [...stems];
}

/**
 * #6300 — Complete partially retrieved pages (e.g., dense multi-chunk spec tables).
 *
 * Ingest splits a single dense spec-table page (such as S7-1200 SM 1232 p. 1240) into multiple
 * ~1000-character chunks. When retrieval returns one chunk of that page, other rows of the SAME
 * table on the SAME physical page can sit outside top-K, causing MIRA to cite the page and still
 * claim those rows are "not given / not stated".
 *
 * This reads the remaining admitted chunks on the top retrieved physical pages under the exact
 * same tenant, document-scope, approval, and model-table admission predicates, appended after the
 * retrieved chunks so no citation number moves (same-page chunks share the page's single `[n]`).
 * Uses `row_number() OVER` so it never collides with referenced-page lookup telemetry.
 */
export async function retrieveSamePageSiblingChunks(
  client: Pick<PoolClient, "query">,
  tenantId: string,
  retrieved: readonly ManualChunk[],
  opts: {
    docIds: readonly string[];
    approvedSourceDocIds?: readonly string[];
    existing?: readonly ManualChunk[];
    recordNumber?: string | null;
    /** Optional user question text: when set, also checks immediately adjacent pages (`pg ± 1`)
     *  of retrieved spec-table pages that share the same module identifier and supply a requested
     *  spec facet missing from the retrieved page (e.g. CM 1241 Isolation on p. 3 beside Power on p. 4, #6300). */
    query?: string | null;
    now?: () => number;
  },
): Promise<ManualChunk[]> {
  const scope = opts.docIds.filter(Boolean);
  if (scope.length === 0 || retrieved.length === 0) return [];
  const pages: Array<{ docId: string; sourceUrl: string; page: number }> = [];
  const seenPages = new Set<string>();
  const templates = new Map<string, ManualChunk>();
  for (const c of retrieved) {
    if (!c.docId || !c.sourceUrl || c.sourcePage == null || !Number.isInteger(c.sourcePage) || c.sourcePage < 1) continue;
    if (!scope.includes(c.docId)) continue;
    const tplKey = `${c.docId}\u0000${c.sourceUrl}`;
    if (!templates.has(tplKey)) templates.set(tplKey, c);
    const pageKey = `${tplKey}\u0000${c.sourcePage}`;
    if (seenPages.has(pageKey)) continue;
    seenPages.add(pageKey);
    pages.push({ docId: c.docId, sourceUrl: c.sourceUrl, page: c.sourcePage });
    if (pages.length >= SAME_PAGE_MAX_PAGES) break;
  }
  if (pages.length === 0) return [];

  const now = opts.now ?? Date.now;
  const deadline = now() + SAME_PAGE_DEADLINE_MS;
  const left = (): number => deadline - now();
  const approved = (opts.approvedSourceDocIds ?? []).filter(Boolean);
  const admitApproved = approved.length > 0 && approvalGateEnabled();

  const t1 = left();
  if (t1 < 1) return [];
  const params: unknown[] = [
    tenantId,
    scope,
    pages.map((p) => p.docId),
    pages.map((p) => p.sourceUrl),
    pages.map((p) => p.page),
    SAME_PAGE_SCAN_ROWS_PER_PAGE,
    SAME_PAGE_SCAN_MAX_ROWS,
  ];
  if (admitApproved) params.push(approved);
  await client.query(`SET LOCAL statement_timeout = '${Math.floor(t1)}ms'`);
  const read = await client.query(
    `SELECT id::text AS id, content, doc_id::text AS doc_id, source_url, pg, ${PAGE_LABEL_SQL}, verified,
            cidx AS page_chunk_order,
            table_models, table_unqualified, table_scope, table_header
       FROM (
         SELECT id, content, doc_id, source_url, COALESCE(page_start, source_page) AS pg, metadata, verified,
                metadata->'table_models' AS table_models, metadata->'table_unqualified' AS table_unqualified,
                metadata->>'table_scope' AS table_scope, metadata->>'table_header' AS table_header,
                CASE WHEN metadata->>'chunk_index' ~ '^[0-9]+$' THEN (metadata->>'chunk_index')::int END AS cidx,
                row_number() OVER (
                  PARTITION BY doc_id, source_url, COALESCE(page_start, source_page)
                  ORDER BY CASE WHEN metadata->>'chunk_index' ~ '^[0-9]+$' THEN (metadata->>'chunk_index')::int END NULLS LAST, id
                ) AS rn
           FROM knowledge_entries
          WHERE tenant_id = $1
            AND ingest_route = 'v2'
            ${approvedSourceFilterSql(admitApproved ? 8 : null)}
            AND doc_id::text = ANY($2::text[])
            AND (doc_id::text, source_url, COALESCE(page_start, source_page)) IN (
              SELECT * FROM unnest($3::text[], $4::text[], $5::int[])
            )
       ) t
      WHERE rn <= $6
      ORDER BY doc_id, source_url, pg, cidx NULLS LAST, id
      LIMIT $7`,
    params,
  );
  if (left() < 0) return [];

  const seen = new Map<string, number>();
  for (const c of opts.existing ?? retrieved) {
    const k = identity(c.docId, c.sourceUrl, c.sourcePage, c.content);
    seen.set(k, Math.max(seen.get(k) ?? -1, lineBreaks(c.content)));
  }
  const out: ManualChunk[] = [];
  const perPage = new Map<string, number>();
  const perPageChars = new Map<string, number>();
  let totalChars = 0;
  // Match retrieveNodeChunks's exact model-table admission contract (#6300):
  // - opts.recordNumber === undefined: fail closed (drop unresolved/unqualified/model-tagged rows).
  // - opts.recordNumber is a confirmed catalog/model string: drop unresolved/unqualified AND
  //   anything tableExclusionFor(r, opts.recordNumber) excludes.
  // - opts.recordNumber === null (explicitly no bound catalog number — general/family notebook,
  //   matching retrieveNodeChunks where tableExclusionFor(r, null) === null): admit same-page
  //   siblings (including model-scope-gate's unreviewed `table_unqualified` rows) under the
  //   same tenant + doc_id + approval predicates already enforced by the SQL query.
  const hasRecordNumber = typeof opts.recordNumber === "string" && opts.recordNumber.trim().length > 0;
  const recordUnspecified = opts.recordNumber === undefined;
  for (const r of read.rows as Array<Record<string, unknown>>) {
    if (out.length >= SAME_PAGE_MAX_ROWS || totalChars >= SAME_PAGE_MAX_CHARS) break;
    const docId = String(r.doc_id);
    const sourceUrl = String(r.source_url);
    const pageKey = `${docId}\u0000${sourceUrl}\u0000${String(r.pg)}`;
    if ((perPage.get(pageKey) ?? 0) >= SAME_PAGE_ROWS_PER_PAGE) continue;
    if ((perPageChars.get(pageKey) ?? 0) >= SAME_PAGE_MAX_CHARS_PER_PAGE) continue;
    const tpl = templates.get(`${docId}\u0000${sourceUrl}`);
    if (!tpl) continue;
    const isUnqualifiedOrUnresolved =
      r.table_scope === "unresolved" || r.table_unqualified === true || String(r.table_unqualified) === "true";
    if (recordUnspecified) {
      if (isUnqualifiedOrUnresolved || tableModelsOf(r.table_models).length > 0) continue;
    } else if (hasRecordNumber) {
      if (isUnqualifiedOrUnresolved || tableExclusionFor(r, opts.recordNumber!) !== null) continue;
    }
    const content = String(r.content ?? "");
    const page = Number(r.pg);
    const key = identity(docId, sourceUrl, page, content);
    const held = seen.get(key);
    if (held !== undefined && held >= lineBreaks(content)) continue;
    seen.set(key, lineBreaks(content));
    perPage.set(pageKey, (perPage.get(pageKey) ?? 0) + 1);
    perPageChars.set(pageKey, (perPageChars.get(pageKey) ?? 0) + content.length);
    totalChars += content.length;
    const label = typeof r.page_label === "string" && r.page_label.trim() ? r.page_label.trim() : null;
    out.push({
      ...tpl,
      content,
      docId,
      sourceUrl,
      sourcePage: page,
      pageLabel: label,
      chunkIndex: null,
      pageChunkOrder:
        r.page_chunk_order != null && /^[0-9]+$/.test(String(r.page_chunk_order).trim())
          ? Number(String(r.page_chunk_order).trim())
          : null,
      tableModels: tableModelsOf(r.table_models),
      rank: 0,
      verified: r.verified === true,
    });
  }

  // #6300 / Round 4 5a: Multi-page module specification continuation.
  // When a module's spec tables span consecutive pages (e.g., CM 1241 Table A-258 Isolation on p. 3
  // and Table A-259 Power supply on p. 4), a combined multi-module query can land on one page of
  // the module without retrieving its continuation page. If a retrieved spec-table page carries a
  // module identifier and lacks a substantive question facet (e.g. "isolated"), check `pg - 1` and
  // `pg + 1` in the exact same `(tenant, doc, file)` under identical admission predicates, admitting
  // an adjacent page ONLY when it shares the same module identifier AND supplies a missing facet.
  const queryText = (opts.query ?? "").trim();
  if (queryText && left() >= 100 && out.length < SAME_PAGE_MAX_ROWS && totalChars < SAME_PAGE_MAX_CHARS) {
    const existingPages = new Set<string>(seenPages);
    for (const c of opts.existing ?? []) {
      if (c.docId && c.sourceUrl && c.sourcePage != null) {
        existingPages.add(`${c.docId}\u0000${c.sourceUrl}\u0000${c.sourcePage}`);
      }
    }
    const pageTextByKey = new Map<string, string>();
    for (const c of [...retrieved, ...out]) {
      if (!c.docId || !c.sourceUrl || c.sourcePage == null) continue;
      const pk = `${c.docId}\u0000${c.sourceUrl}\u0000${c.sourcePage}`;
      pageTextByKey.set(pk, `${pageTextByKey.get(pk) ?? ""}\n${c.content}`);
    }
    type AdjacentTrigger = {
      moduleKeys: Set<string>;
      missingStems: string[];
    };
    type AdjacentCandidate = {
      docId: string;
      sourceUrl: string;
      adjPage: number;
      triggers: AdjacentTrigger[];
    };
    const adjByKey = new Map<string, AdjacentCandidate>();
    for (const p of pages) {
      const pk = `${p.docId}\u0000${p.sourceUrl}\u0000${p.page}`;
      const text = pageTextByKey.get(pk) ?? "";
      if (!SPEC_TABLE_PAGE_RE.test(text)) continue;
      const moduleKeys = extractSpecModuleKeys(text);
      if (moduleKeys.size === 0) continue;
      const stems = extractQuestionSpecStems(queryText, moduleKeys);
      const lowerText = text.toLowerCase();
      const missingStems = stems.filter((s) => !lowerText.includes(s));
      if (missingStems.length === 0) continue;
      for (const adjPage of [p.page - 1, p.page + 1]) {
        if (adjPage < 1) continue;
        const adjKey = `${p.docId}\u0000${p.sourceUrl}\u0000${adjPage}`;
        if (existingPages.has(adjKey)) continue;
        const existingCandidate = adjByKey.get(adjKey);
        if (existingCandidate) {
          existingCandidate.triggers.push({ moduleKeys, missingStems });
        } else if (adjByKey.size < ADJACENT_SPEC_MAX_PAGES) {
          adjByKey.set(adjKey, {
            docId: p.docId,
            sourceUrl: p.sourceUrl,
            adjPage,
            triggers: [{ moduleKeys, missingStems }],
          });
        }
      }
    }
    const adjTargets = [...adjByKey.values()];
    if (adjTargets.length > 0 && left() >= 100) {
      const t2 = left();
      const adjParams: unknown[] = [
        tenantId,
        scope,
        adjTargets.map((a) => a.docId),
        adjTargets.map((a) => a.sourceUrl),
        adjTargets.map((a) => a.adjPage),
        SAME_PAGE_SCAN_ROWS_PER_PAGE,
        SAME_PAGE_SCAN_MAX_ROWS,
      ];
      if (admitApproved) adjParams.push(approved);
      await client.query(`SET LOCAL statement_timeout = '${Math.floor(t2)}ms'`);
      const adjRead = await client.query(
        `SELECT id::text AS id, content, doc_id::text AS doc_id, source_url, pg, ${PAGE_LABEL_SQL}, verified,
                cidx AS page_chunk_order,
                table_models, table_unqualified, table_scope, table_header
           FROM (
             SELECT id, content, doc_id, source_url, COALESCE(page_start, source_page) AS pg, metadata, verified,
                    metadata->'table_models' AS table_models, metadata->'table_unqualified' AS table_unqualified,
                    metadata->>'table_scope' AS table_scope, metadata->>'table_header' AS table_header,
                    CASE WHEN metadata->>'chunk_index' ~ '^[0-9]+$' THEN (metadata->>'chunk_index')::int END AS cidx,
                    row_number() OVER (
                      PARTITION BY doc_id, source_url, COALESCE(page_start, source_page)
                      ORDER BY CASE WHEN metadata->>'chunk_index' ~ '^[0-9]+$' THEN (metadata->>'chunk_index')::int END NULLS LAST, id
                    ) AS rn
               FROM knowledge_entries
              WHERE tenant_id = $1
                AND ingest_route = 'v2'
                ${approvedSourceFilterSql(admitApproved ? 8 : null)}
                AND doc_id::text = ANY($2::text[])
                AND (doc_id::text, source_url, COALESCE(page_start, source_page)) IN (
                  SELECT * FROM unnest($3::text[], $4::text[], $5::int[])
                )
           ) t
          WHERE rn <= $6
          ORDER BY doc_id, source_url, pg, cidx NULLS LAST, id
          LIMIT $7`,
        adjParams,
      );
      if (left() >= 0) {
        const groupedAdj = new Map<string, Array<Record<string, unknown>>>();
        for (const r of adjRead.rows as Array<Record<string, unknown>>) {
          const isUnqualifiedOrUnresolved =
            r.table_scope === "unresolved" || r.table_unqualified === true || String(r.table_unqualified) === "true";
          if (recordUnspecified) {
            if (isUnqualifiedOrUnresolved || tableModelsOf(r.table_models).length > 0) continue;
          } else if (hasRecordNumber) {
            if (isUnqualifiedOrUnresolved || tableExclusionFor(r, opts.recordNumber!) !== null) continue;
          }
          const ak = `${String(r.doc_id)}\u0000${String(r.source_url)}\u0000${String(r.pg)}`;
          groupedAdj.set(ak, [...(groupedAdj.get(ak) ?? []), r]);
        }
        for (const target of adjTargets) {
          if (out.length >= SAME_PAGE_MAX_ROWS || totalChars >= SAME_PAGE_MAX_CHARS) break;
          const ak = `${target.docId}\u0000${target.sourceUrl}\u0000${target.adjPage}`;
          const rows = groupedAdj.get(ak);
          if (!rows || rows.length === 0) continue;
          const combinedText = rows.map((r) => String(r.content ?? "")).join("\n");
          const adjModules = extractSpecModuleKeys(combinedText);
          const lowerAdj = combinedText.toLowerCase();
          const matchedTrigger = target.triggers.some((tr) => {
            let sharesModule = false;
            for (const mk of tr.moduleKeys) {
              if (adjModules.has(mk)) {
                sharesModule = true;
                break;
              }
            }
            return sharesModule && tr.missingStems.some((s) => lowerAdj.includes(s));
          });
          if (!matchedTrigger) continue;
          const tpl = templates.get(`${target.docId}\u0000${target.sourceUrl}`);
          if (!tpl) continue;
          for (const r of rows) {
            if (out.length >= SAME_PAGE_MAX_ROWS || totalChars >= SAME_PAGE_MAX_CHARS) break;
            if ((perPage.get(ak) ?? 0) >= SAME_PAGE_ROWS_PER_PAGE) break;
            if ((perPageChars.get(ak) ?? 0) >= SAME_PAGE_MAX_CHARS_PER_PAGE) break;
            const content = String(r.content ?? "");
            const page = Number(r.pg);
            const key = identity(target.docId, target.sourceUrl, page, content);
            const held = seen.get(key);
            if (held !== undefined && held >= lineBreaks(content)) continue;
            seen.set(key, lineBreaks(content));
            perPage.set(ak, (perPage.get(ak) ?? 0) + 1);
            perPageChars.set(ak, (perPageChars.get(ak) ?? 0) + content.length);
            totalChars += content.length;
            const label = typeof r.page_label === "string" && r.page_label.trim() ? r.page_label.trim() : null;
            out.push({
              ...tpl,
              content,
              docId: target.docId,
              sourceUrl: target.sourceUrl,
              sourcePage: page,
              pageLabel: label,
              chunkIndex: null,
              pageChunkOrder:
                r.page_chunk_order != null && /^[0-9]+$/.test(String(r.page_chunk_order).trim())
                  ? Number(String(r.page_chunk_order).trim())
                  : null,
              tableModels: tableModelsOf(r.table_models),
              rank: 0,
              verified: r.verified === true,
            });
          }
        }
      }
    }
  }
  return out;
}

/** #6300: character budgets for same-page sibling expansion (bounds token spend on huge pages). */
export const SAME_PAGE_MAX_CHARS_PER_PAGE = 6_000;
export const SAME_PAGE_MAX_CHARS = 18_000;
