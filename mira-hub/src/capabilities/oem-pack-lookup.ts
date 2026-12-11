/**
 * Read-only lookup over the compiled ALLDATA OEM pack catalog in Postgres
 * (`oem_pack_manifests`, `oem_pack_items`, `oem_canonical_concepts`,
 * `oem_concept_mappings` — migration 121).
 *
 * Fail-open on missing tables (Postgres SQLSTATE `42P01`) so code can deploy
 * ahead of `apply-migrations.yml` without breaking live chat or routes.
 */

import type { Pool, PoolClient } from "pg";
import { approvalGateEnabled, type ManualChunk } from "@/lib/manual-rag";
import { modelIdentitiesInText } from "@/capabilities/model-token";

export type OemPackQueryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;

export const APPROVED_PACK_PROVENANCE_TIERS = [
  "verified",
  "colab_verified",
  "approved",
  "human_approved",
] as const;

export interface OemPackItem {
  id: number;
  docId: string;
  manufacturer: string;
  series: string;
  kind: string;
  code: string;
  title: string;
  body: string;
  pdfPage: string;
  printedPage: string;
  excerpt: string;
  provenanceTier: string;
  manifestTrustTier: string;
  manifestPdfSha256: string;
  /** True only when an independent revision-bound record exists in `oem_pack_approvals`. */
  approvedRevision: boolean;
  concepts: string;
  rank: number;
}

export interface OemPackLookupOptions {
  manufacturer?: string | null;
  series?: string | null;
  kind?: string | null;
  /** Explicit model identities named in the question; when non-empty, rows from other models are rejected. */
  modelIdentities?: string[] | null;
  /** Enforce shared-source approval gate (defaults to `approvalGateEnabled()`). */
  approvedOnly?: boolean;
  limit?: number;
}

export interface OemCrosswalkEntry {
  conceptId: string;
  conceptLabel: string;
  docId: string;
  manufacturer: string;
  series: string;
  code: string;
  title: string;
  pageRef: string;
  provenanceTier: string;
}

const MAX_LIMIT = 25;
const DEFAULT_LIMIT = 8;
const MODEL_FILTER_PAGE_SIZE = 50;
const MODEL_FILTER_MAX_SCAN = 250;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const CODE_ONLY_FILLER_WORDS = new Set([
  "a", "an", "and", "alarm", "code", "codes", "controller", "display", "displayed",
  "do", "does", "drive", "error", "fault", "faults", "fix", "for", "get", "getting",
  "help", "how", "i", "in", "is", "it", "mean", "meaning", "means", "motor", "my",
  "of", "on", "or", "plc", "reset", "clear", "show", "showing", "shows", "the",
  "this", "to", "trip", "tripped", "tripping", "unit", "vfd", "what", "whats", "why",
  "with",
]);

function isUndefinedTableError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "42P01";
}

function clampLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)));
}

function normToken(s: string): string {
  return (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isApprovedTier(tier: string): boolean {
  return APPROVED_PACK_PROVENANCE_TIERS.includes(
    (tier || "").trim().toLowerCase() as (typeof APPROVED_PACK_PROVENANCE_TIERS)[number],
  );
}

/**
 * Single source of truth for whether a catalog item satisfies independent,
 * revision-bound shared-source approval (F2): requires an independent approval
 * record in `oem_pack_approvals` bound to `(doc_id, pdf_sha256)`, a valid
 * 64-hex SHA-256 digest, a positive-integer PDF page, and approved tiers on
 * both manifest and item. Artifact-controlled labels alone can never certify.
 */
export function isApprovedOemPackItem(
  item: Pick<
    OemPackItem,
    "provenanceTier" | "manifestTrustTier" | "manifestPdfSha256" | "pdfPage" | "approvedRevision"
  >,
): boolean {
  return (
    item.approvedRevision === true &&
    isApprovedTier(item.manifestTrustTier) &&
    SHA256_HEX_RE.test((item.manifestPdfSha256 || "").trim()) &&
    isApprovedTier(item.provenanceTier) &&
    parsePositiveIntPage(item.pdfPage) !== null
  );
}

/**
 * Specific catalog identifiers carry an explicit hyphenated sub-code
 * (e.g. `GS10-21P0`, `6AV2124-0GC01-0AX0`) rather than only a family root (`GS10`).
 */
function partitionIdentities(rawIds: Iterable<string>): { specific: Set<string>; family: Set<string> } {
  const specific = new Set<string>();
  const family = new Set<string>();
  for (const raw of rawIds) {
    const clean = (raw || "").trim().toUpperCase();
    if (!clean) continue;
    if (clean.includes("-")) {
      specific.add(normToken(clean));
    } else {
      family.add(normToken(clean));
    }
  }
  return { specific, family };
}

/**
 * Check whether an OEM pack item is applicable to the model(s) named in the
 * technician's question. Uses the strongest identifier present:
 * - Never matches via raw prefix substring (`PF4` vs `PF40`, `GS1` vs `GS10`).
 * - When BOTH the query and candidate carry specific hyphenated catalog
 *   identifiers (e.g. `GS10-21P0` vs `GS10-42P0`), requires an exact specific
 *   identifier match rather than matching through the shared `GS10` family root (F1).
 * - Admits a family-wide document (no specific catalog identifier on the candidate)
 *   only when explicitly covering the query's family with no conflicting specific ID.
 */
export function itemMatchesNamedModels(
  item: Pick<OemPackItem, "docId" | "manufacturer" | "series">,
  namedModels: string[],
  options: { allowFamilyWideCoverage?: boolean } = {},
): boolean {
  if (!namedModels.length) return true;
  const allowFamilyWide = options.allowFamilyWideCoverage ?? true;
  // Preserve catalog hyphens while turning underscores into word separators so
  // `AUTOMATIONDIRECT_GS10-21P0` and `ROCKWELL_PF40` tokenize cleanly.
  const itemText = `${item.manufacturer} ${item.series} ${(item.docId || "").replace(/_/g, " ")}`;
  const itemPart = partitionIdentities(modelIdentitiesInText(itemText));
  const hasAnyItemId = itemPart.specific.size > 0 || itemPart.family.size > 0;

  if (hasAnyItemId) {
    // Partition the full namedModels list so paired tokens like ["GS10", "GS10-21P0"]
    // emitted by modelIdentitiesInText(query) are evaluated together using the
    // strongest identifier present (F1).
    const queryRawIds = new Set<string>();
    const fallbackNorms = new Set<string>();
    for (const m of namedModels) {
      const canonical = Array.from(modelIdentitiesInText(m));
      if (canonical.length > 0) {
        for (const id of canonical) queryRawIds.add(id);
      } else {
        const nm = normToken(m);
        if (nm) fallbackNorms.add(nm);
      }
    }
    const queryPart = partitionIdentities(queryRawIds);

    if (queryPart.specific.size > 0) {
      // Exact specific catalog identifier match always wins.
      for (const sid of queryPart.specific) {
        if (itemPart.specific.has(sid)) return true;
      }
      // If the candidate ALSO carries specific catalog identifiers, sibling
      // disagreement is a hard reject — never fall back to the shared family root.
      if (itemPart.specific.size > 0) {
        return false;
      }
      // Candidate is a family-wide manual (no specific catalog IDs): admit only
      // when family-wide coverage is explicitly permitted and the family matches.
      if (!allowFamilyWide) return false;
      for (const fid of queryPart.family) {
        if (itemPart.family.has(fid)) return true;
      }
      return false;
    }

    for (const fid of queryPart.family) {
      if (itemPart.family.has(fid)) return true;
    }
    for (const nm of fallbackNorms) {
      if (itemPart.specific.has(nm) || itemPart.family.has(nm)) return true;
    }
    return false;
  }

  // Fallback ONLY when the item carries no canonical identity recognized by
  // `modelIdentitiesInText`: require strict alphanumeric word boundaries.
  return namedModels.some((m) => {
    const clean = (m || "").trim();
    if (!clean) return false;
    const bounded = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(clean)}(?![A-Za-z0-9])`, "i");
    return bounded.test(itemText);
  });
}

/**
 * Detect bare fault/parameter code questions that provide no equipment identity
 * (e.g. "F004" or "What does fault F004 mean?"). Without equipment scope, a
 * bare code must not pull unrelated model-specific definitions into grounded
 * context (F6).
 */
export function isBareCodeOnlyQuery(query: string, codeTokens: string[]): boolean {
  if (codeTokens.length === 0) return false;
  const codeSet = new Set(codeTokens.map((t) => t.toLowerCase()));
  const words = (query.toLowerCase().match(/[a-z0-9]+(?:\.[a-z0-9]+)?/g) ?? []).filter(
    (w) => !codeSet.has(w) && !CODE_ONLY_FILLER_WORDS.has(w),
  );
  return words.length === 0;
}

/**
 * Extract likely fault/parameter code tokens (e.g. `F004`, `P01.12`, `F30011`,
 * `2202`, `r2131`) from a technician's free-text query for exact-code boosting.
 */
export function extractCodeTokens(query: string): string[] {
  const matches = query.match(/\b(?:[A-Za-z]{1,3}\d{1,5}(?:\.\d{1,3})?|\d{3,5}(?:\.\d{1,3})?)\b/g);
  if (!matches) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const lc = raw.toLowerCase();
    if (!seen.has(lc)) {
      seen.add(lc);
      out.push(lc);
    }
  }
  return out.slice(0, 6);
}

/**
 * Search compiled OEM pack items by free text (covering manufacturer, series,
 * code, title, body, and concepts) with exact-code matching under established
 * equipment scope, revision-bound manifest approval, and exact model identity
 * filtering.
 */
export async function lookupOemPackItems(
  db: OemPackQueryable,
  query: string,
  options: OemPackLookupOptions = {},
): Promise<OemPackItem[]> {
  if (!db || typeof db.query !== "function") return [];
  const trimmed = (query || "").trim();
  if (!trimmed) return [];

  const limit = clampLimit(options.limit);
  const approvedOnly = options.approvedOnly ?? approvalGateEnabled();
  const namedModels =
    options.modelIdentities != null
      ? options.modelIdentities.filter(Boolean)
      : Array.from(modelIdentitiesInText(trimmed));

  const hasEquipmentScope = Boolean(
    (options.manufacturer && options.manufacturer.trim()) ||
      (options.series && options.series.trim()) ||
      namedModels.length > 0,
  );

  const codeTokens = extractCodeTokens(trimmed);
  // F6: A bare fault/parameter code with no equipment scope cannot establish
  // model applicability; return [] so Quickstart gives general guidance or asks
  // for manufacturer/model instead of citing unrelated devices.
  if (!hasEquipmentScope && isBareCodeOnlyQuery(trimmed, codeTokens)) {
    return [];
  }

  const baseParams: unknown[] = [trimmed, codeTokens];
  const filters: string[] = [];

  if (approvedOnly) {
    baseParams.push([...APPROVED_PACK_PROVENANCE_TIERS]);
    const tierParam = `$${baseParams.length}::text[]`;
    filters.push(
      `a.doc_id IS NOT NULL AND lower(p.trust_tier) = ANY(${tierParam}) AND p.pdf_sha256 ~* '^[0-9a-f]{64}$' AND lower(i.provenance_tier) = ANY(${tierParam}) AND i.pdf_page ~ '^\\s*[1-9][0-9]*\\s*$'`,
    );
  }
  if (options.manufacturer && options.manufacturer.trim()) {
    baseParams.push(`%${options.manufacturer.trim().toLowerCase()}%`);
    filters.push(`lower(i.manufacturer) LIKE $${baseParams.length}`);
  }
  if (options.series && options.series.trim()) {
    baseParams.push(`%${options.series.trim().toLowerCase()}%`);
    filters.push(`lower(i.series) LIKE $${baseParams.length}`);
  }
  if (options.kind && options.kind.trim()) {
    baseParams.push(options.kind.trim().toLowerCase());
    filters.push(`lower(i.kind) = $${baseParams.length}`);
  }

  const whereExtra = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";

  // Allow exact-code admission and exact-code rank boost ONLY when equipment
  // scope is established (F6); model applicability is enforced strictly via
  // `itemMatchesNamedModels` below.
  const matchClause = hasEquipmentScope
    ? `(i.search_tsv @@ q.tsq OR (cardinality($2::text[]) > 0 AND lower(i.code) = ANY($2::text[])))`
    : `i.search_tsv @@ q.tsq`;
  const rankExpr = hasEquipmentScope
    ? `(COALESCE(ts_rank_cd(i.search_tsv, q.tsq), 0) + CASE WHEN lower(i.code) = ANY($2::text[]) THEN 2.0 ELSE 0.0 END)`
    : `COALESCE(ts_rank_cd(i.search_tsv, q.tsq), 0)`;

  const limitParam = `$${baseParams.length + 1}`;
  const usePaging = namedModels.length > 0;
  const offsetClause = usePaging ? `OFFSET $${baseParams.length + 2}` : "";

  const sql = `
    WITH q AS (
      SELECT plainto_tsquery('english', $1) AS tsq
    )
    SELECT
      i.id,
      i.doc_id,
      i.manufacturer,
      i.series,
      i.kind,
      i.code,
      i.title,
      i.body,
      i.pdf_page,
      i.printed_page,
      i.excerpt,
      i.provenance_tier,
      COALESCE(p.trust_tier, '') AS manifest_trust_tier,
      COALESCE(p.pdf_sha256, '') AS manifest_pdf_sha256,
      (a.doc_id IS NOT NULL) AS approved_revision,
      i.concepts,
      ${rankExpr} AS rank
    FROM oem_pack_items i
    JOIN oem_pack_manifests p ON p.doc_id = i.doc_id
    LEFT JOIN oem_pack_approvals a
      ON a.doc_id = p.doc_id
      AND lower(a.pdf_sha256) = lower(p.pdf_sha256)
      AND btrim(a.approved_by) <> ''
      AND btrim(a.approval_source) <> ''
    CROSS JOIN q
    WHERE ${matchClause}
    ${whereExtra}
    ORDER BY rank DESC, i.id ASC
    LIMIT ${limitParam}
    ${offsetClause}
  `;

  const mapRow = (r: Record<string, unknown>): OemPackItem => ({
    id: Number(r.id),
    docId: String(r.doc_id ?? ""),
    manufacturer: String(r.manufacturer ?? ""),
    series: String(r.series ?? ""),
    kind: String(r.kind ?? ""),
    code: String(r.code ?? ""),
    title: String(r.title ?? ""),
    body: String(r.body ?? ""),
    pdfPage: String(r.pdf_page ?? ""),
    printedPage: String(r.printed_page ?? ""),
    excerpt: String(r.excerpt ?? ""),
    provenanceTier: String(r.provenance_tier ?? ""),
    manifestTrustTier: String(r.manifest_trust_tier ?? ""),
    manifestPdfSha256: String(r.manifest_pdf_sha256 ?? ""),
    approvedRevision: Boolean(r.approved_revision),
    concepts: String(r.concepts ?? ""),
    rank: Number(r.rank ?? 0),
  });

  try {
    if (!usePaging) {
      const res = await db.query(sql, [...baseParams, limit]);
      const mapped = (res.rows as Record<string, unknown>[]).map(mapRow);
      const approved = approvedOnly ? mapped.filter(isApprovedOemPackItem) : mapped;
      return approved.slice(0, limit);
    }

    // F8: deterministically page through candidates up to MODEL_FILTER_MAX_SCAN
    // so earlier same-vendor sibling rows cannot truncate the only applicable row.
    const pageSize = Math.max(limit, MODEL_FILTER_PAGE_SIZE);
    const collected: OemPackItem[] = [];
    for (let offset = 0; offset < MODEL_FILTER_MAX_SCAN && collected.length < limit; offset += pageSize) {
      const res = await db.query(sql, [...baseParams, pageSize, offset]);
      const rawRows = res.rows as Record<string, unknown>[];
      if (rawRows.length === 0) break;
      const mapped = rawRows.map(mapRow);
      const approved = approvedOnly ? mapped.filter(isApprovedOemPackItem) : mapped;
      for (const item of approved) {
        if (itemMatchesNamedModels(item, namedModels)) {
          collected.push(item);
          if (collected.length >= limit) break;
        }
      }
      if (rawRows.length < pageSize) break;
    }
    return collected.slice(0, limit);
  } catch (err) {
    if (isUndefinedTableError(err)) {
      return [];
    }
    throw err;
  }
}

/**
 * Look up equivalent fault codes or parameters across vendors for a canonical
 * concept ID (e.g. `fault:overcurrent`, `param:decel_time_1`).
 */
export async function lookupOemConceptCrosswalk(
  db: OemPackQueryable,
  conceptId: string,
  options: { targetSeries?: string | null; approvedOnly?: boolean; limit?: number } = {},
): Promise<OemCrosswalkEntry[]> {
  if (!db || typeof db.query !== "function") return [];
  const trimmed = (conceptId || "").trim();
  if (!trimmed) return [];

  const limit = clampLimit(options.limit ?? 20);
  const approvedOnly = options.approvedOnly ?? approvalGateEnabled();
  const params: unknown[] = [trimmed];
  const filters: string[] = [];

  if (approvedOnly) {
    params.push([...APPROVED_PACK_PROVENANCE_TIERS]);
    const tierParam = `$${params.length}::text[]`;
    filters.push(
      `a.doc_id IS NOT NULL AND lower(p.trust_tier) = ANY(${tierParam}) AND p.pdf_sha256 ~* '^[0-9a-f]{64}$' AND lower(m.provenance_tier) = ANY(${tierParam}) AND m.page_ref <> ''`,
    );
  }
  if (options.targetSeries && options.targetSeries.trim()) {
    params.push(`%${options.targetSeries.trim().toLowerCase()}%`);
    filters.push(`lower(m.series) LIKE $${params.length}`);
  }
  params.push(limit);
  const whereExtra = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";

  const sql = `
    SELECT
      m.concept_id,
      c.label AS concept_label,
      m.doc_id,
      COALESCE(p.manufacturer, '') AS manufacturer,
      m.series,
      m.code,
      m.title,
      m.page_ref,
      m.provenance_tier
    FROM oem_concept_mappings m
    JOIN oem_canonical_concepts c ON c.concept_id = m.concept_id
    JOIN oem_pack_manifests p ON p.doc_id = m.doc_id
    LEFT JOIN oem_pack_approvals a
      ON a.doc_id = p.doc_id
      AND lower(a.pdf_sha256) = lower(p.pdf_sha256)
      AND btrim(a.approved_by) <> ''
      AND btrim(a.approval_source) <> ''
    WHERE lower(m.concept_id) = lower($1)
    ${whereExtra}
    ORDER BY m.series ASC, m.code ASC
    LIMIT $${params.length}
  `;

  try {
    const res = await db.query(sql, params);
    return (res.rows as Record<string, unknown>[]).map((r) => ({
      conceptId: String(r.concept_id ?? ""),
      conceptLabel: String(r.concept_label ?? ""),
      docId: String(r.doc_id ?? ""),
      manufacturer: String(r.manufacturer ?? ""),
      series: String(r.series ?? ""),
      code: String(r.code ?? ""),
      title: String(r.title ?? ""),
      pageRef: String(r.page_ref ?? ""),
      provenanceTier: String(r.provenance_tier ?? ""),
    }));
  } catch (err) {
    if (isUndefinedTableError(err)) {
      return [];
    }
    throw err;
  }
}

function parsePositiveIntPage(raw: string): number | null {
  const m = /^\s*(\d+)\s*$/.exec(raw || "");
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Adapt compiled OEM pack items into the canonical `ManualChunk` shape so
 * existing Hub grounding and citation builders consume them directly.
 */
export function oemPackItemsToManualChunks(items: OemPackItem[]): ManualChunk[] {
  return items.map((item) => {
    const header = [item.code, item.title].filter(Boolean).join(" — ");
    const content = [header, item.body || item.excerpt].filter(Boolean).join("\n");
    return {
      content,
      docId: null,
      manufacturer: item.manufacturer,
      modelNumber: item.series,
      sourceUrl: "",
      sourcePage: parsePositiveIntPage(item.pdfPage),
      pageLabel: item.printedPage || item.pdfPage || null,
      chunkIndex: null,
      title: `${item.manufacturer} ${item.series}`.trim() || item.docId,
      rank: item.rank,
      verified: isApprovedOemPackItem(item),
    };
  });
}
