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
 * Single source of truth for whether a catalog item satisfies revision-bound
 * shared-source approval: requires an approved manifest trust tier, a non-empty
 * PDF SHA-256 revision hash on the manifest, an approved item provenance tier,
 * and a non-empty PDF page reference.
 */
export function isApprovedOemPackItem(
  item: Pick<OemPackItem, "provenanceTier" | "manifestTrustTier" | "manifestPdfSha256" | "pdfPage">,
): boolean {
  return (
    isApprovedTier(item.manifestTrustTier) &&
    Boolean((item.manifestPdfSha256 || "").trim()) &&
    isApprovedTier(item.provenanceTier) &&
    Boolean((item.pdfPage || "").trim())
  );
}

/**
 * Check whether an OEM pack item is applicable to the model(s) named in the
 * technician's question. Uses exact canonical model identities from
 * `modelIdentitiesInText` (never raw prefix substring matching) so sibling
 * models like `PF4` vs `PF40` or `GS1` vs `GS10` never cross-match.
 */
export function itemMatchesNamedModels(
  item: Pick<OemPackItem, "docId" | "manufacturer" | "series">,
  namedModels: string[],
): boolean {
  if (!namedModels.length) return true;
  // Normalize underscores in docId so `ROCKWELL_PF40` tokenizes as `ROCKWELL PF40`.
  const itemText = `${item.manufacturer} ${item.series} ${(item.docId || "").replace(/_/g, " ")}`;
  const itemIds = new Set(Array.from(modelIdentitiesInText(itemText), normToken));

  if (itemIds.size > 0) {
    return namedModels.some((m) => {
      const canonical = Array.from(modelIdentitiesInText(m), normToken);
      if (canonical.length > 0) {
        return canonical.some((id) => itemIds.has(id));
      }
      const nm = normToken(m);
      return Boolean(nm) && itemIds.has(nm);
    });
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
  const params: unknown[] = [trimmed, codeTokens];
  const filters: string[] = [];

  if (approvedOnly) {
    params.push([...APPROVED_PACK_PROVENANCE_TIERS]);
    const tierParam = `$${params.length}::text[]`;
    filters.push(
      `lower(p.trust_tier) = ANY(${tierParam}) AND p.pdf_sha256 <> '' AND lower(i.provenance_tier) = ANY(${tierParam}) AND i.pdf_page <> ''`,
    );
  }
  if (options.manufacturer && options.manufacturer.trim()) {
    params.push(`%${options.manufacturer.trim().toLowerCase()}%`);
    filters.push(`lower(i.manufacturer) LIKE $${params.length}`);
  }
  if (options.series && options.series.trim()) {
    params.push(`%${options.series.trim().toLowerCase()}%`);
    filters.push(`lower(i.series) LIKE $${params.length}`);
  }
  if (options.kind && options.kind.trim()) {
    params.push(options.kind.trim().toLowerCase());
    filters.push(`lower(i.kind) = $${params.length}`);
  }

  // Fetch extra candidates when post-filtering by named models so we still fill `limit`.
  const sqlLimit = namedModels.length > 0 ? Math.min(MAX_LIMIT, limit * 3) : limit;
  params.push(sqlLimit);
  const limitParam = `$${params.length}`;
  const whereExtra = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";

  // Allow exact-code admission on natural-language questions ("What does F004
  // mean on a PowerFlex 525?") ONLY when equipment scope is established; model
  // applicability is enforced strictly via `itemMatchesNamedModels` below.
  const matchClause = hasEquipmentScope
    ? `(i.search_tsv @@ q.tsq OR (cardinality($2::text[]) > 0 AND lower(i.code) = ANY($2::text[])))`
    : `i.search_tsv @@ q.tsq`;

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
      i.concepts,
      (
        COALESCE(ts_rank_cd(i.search_tsv, q.tsq), 0)
        + CASE WHEN lower(i.code) = ANY($2::text[]) THEN 2.0 ELSE 0.0 END
      ) AS rank
    FROM oem_pack_items i
    JOIN oem_pack_manifests p ON p.doc_id = i.doc_id
    CROSS JOIN q
    WHERE ${matchClause}
    ${whereExtra}
    ORDER BY rank DESC, i.id ASC
    LIMIT ${limitParam}
  `;

  try {
    const res = await db.query(sql, params);
    const mapped = (res.rows as Record<string, unknown>[]).map((r) => ({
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
      concepts: String(r.concepts ?? ""),
      rank: Number(r.rank ?? 0),
    }));
    const approved = approvedOnly ? mapped.filter(isApprovedOemPackItem) : mapped;
    const filtered = namedModels.length > 0
      ? approved.filter((item) => itemMatchesNamedModels(item, namedModels))
      : approved;
    return filtered.slice(0, limit);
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
      `lower(p.trust_tier) = ANY(${tierParam}) AND p.pdf_sha256 <> '' AND lower(m.provenance_tier) = ANY(${tierParam}) AND m.page_ref <> ''`,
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
