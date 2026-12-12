import {
  APPROVED_PACK_PROVENANCE_TIERS,
  isApprovedOemPackItem,
  parsePublicSource,
} from "@/capabilities/oem-pack-lookup";
import { withTenantContext } from "@/lib/tenant-context";
import type { PoolClient } from "pg";

export interface PartnerItem {
  doc_id: string;
  manufacturer: string;
  series: string;
  kind: string;
  code: string;
  title: string;
  pdf_page: string;
  printed_page: string | null;
  pdf_sha256: string;
  provenance_tier: string;
  trust_tier: string;
  source_url: string;
  source_title: string;
  source_publication: string;
  source_revision: string;
}

export interface PartnerCrosswalkPair {
  concept_id: string;
  kind: string;
  label: string;
  source: PartnerItem;
  target: PartnerItem;
}

export interface PartnerItemLookup {
  kind: "faults" | "specs";
  q: string;
  manufacturer?: string;
  series?: string;
  code?: string;
  limit: number;
}

export interface PartnerCrosswalkLookup {
  concept?: string;
  q?: string;
  fromSeries?: string;
  toSeries?: string;
  limit: number;
}

interface CatalogResult<Item> {
  catalogAvailable: boolean;
  items: Item[];
}

type CatalogItemRow = Omit<
  PartnerItem, "source_url" | "source_title" | "source_publication" | "source_revision"
> & {
  extraction_sha256: string;
  approved_revision: boolean;
  source_file: string;
};

type CatalogPairRow = Omit<PartnerCrosswalkPair, "source" | "target"> & {
  source: CatalogItemRow;
  target: CatalogItemRow;
};

const ITEM_FIELDS = `
  i.doc_id,
  i.manufacturer,
  i.series,
  i.kind,
  i.code,
  i.title,
  i.pdf_page,
  i.printed_page,
  i.provenance_tier,
  p.pdf_sha256,
  p.extraction_sha256,
  p.trust_tier,
  p.source_file,
  true AS approved_revision`;

// Apply the same revision and provenance rules as the approved technician
// lookup before taking the result limit. Public-source JSON is then validated
// by the same parser used to produce technician citations.
const APPROVED_ITEM = `
  lower(p.trust_tier) = ANY($1::text[])
  AND p.pdf_sha256 ~* '^[0-9a-f]{64}$'
  AND p.extraction_sha256 ~* '^[0-9a-f]{64}$'
  AND lower(i.provenance_tier) = ANY($1::text[])
  AND i.pdf_page ~ '^\\s*[1-9][0-9]*\\s*$'
  AND p.source_file LIKE '{"kind":"public_oem_source",%'
  AND EXISTS (
    SELECT 1
    FROM oem_pack_approvals a
    WHERE a.doc_id = p.doc_id
      AND lower(a.pdf_sha256) = lower(p.pdf_sha256)
      AND lower(a.extraction_sha256) = lower(p.extraction_sha256)
      AND btrim(a.approved_by) <> ''
      AND a.approval_source = 'canonical_drive_pack_registry:extraction-bound-v1'
      AND btrim(a.canonical_pack_ref) <> ''
      AND a.revoked_at IS NULL
  )`;

function toPartnerItem(row: CatalogItemRow): PartnerItem | null {
  const source = parsePublicSource(row.source_file);
  if (!source || !row.doc_id.trim() || !isApprovedOemPackItem({
    approvedRevision: row.approved_revision,
    manifestTrustTier: row.trust_tier,
    manifestPdfSha256: row.pdf_sha256,
    manifestExtractionSha256: row.extraction_sha256,
    provenanceTier: row.provenance_tier,
    pdfPage: row.pdf_page,
  })) return null;

  return {
    doc_id: row.doc_id,
    manufacturer: row.manufacturer,
    series: row.series,
    kind: row.kind,
    code: row.code,
    title: row.title,
    pdf_page: row.pdf_page.trim(),
    printed_page: row.printed_page?.trim() || null,
    pdf_sha256: row.pdf_sha256.toLowerCase(),
    provenance_tier: row.provenance_tier,
    trust_tier: row.trust_tier,
    source_url: source.url,
    source_title: source.title,
    source_publication: source.publication,
    source_revision: source.revision,
  };
}

async function readCatalog<Item>(
  tenantId: string,
  read: (client: PoolClient) => Promise<Item[]>,
  signal?: AbortSignal,
): Promise<CatalogResult<Item>> {
  try {
    const items = await withTenantContext(tenantId, read, { readOnly: true, signal });
    return { catalogAvailable: true, items };
  } catch (error) {
    // Let the transaction helper roll back the failed statement before returning
    // unavailable. Connectivity and authorization failures still propagate.
    if (error && typeof error === "object" && "code" in error &&
        (error.code === "42P01" || error.code === "42703")) {
      return { catalogAvailable: false, items: [] };
    }
    throw error;
  }
}

export function lookupPartnerItems(tenantId: string, input: PartnerItemLookup, signal?: AbortSignal) {
  const kinds = input.kind === "faults" ? ["fault"] : ["spec", "parameter", "safety_caution"];
  return readCatalog(tenantId, async (client) => {
    const result = await client.query<CatalogItemRow>(`
      WITH search AS (SELECT plainto_tsquery('english', $2) AS tsq)
      SELECT ${ITEM_FIELDS}
      FROM oem_pack_items i
      JOIN oem_pack_manifests p ON p.doc_id = i.doc_id
      CROSS JOIN search
      WHERE ${APPROVED_ITEM}
        AND lower(i.kind) = ANY($3::text[])
        AND ($4::text IS NULL OR lower(i.manufacturer) = lower($4))
        AND ($5::text IS NULL OR lower(i.series) = lower($5) OR lower(p.series) = lower($5))
        AND ($6::text IS NULL OR lower(i.code) = lower($6))
        AND (i.search_tsv @@ search.tsq OR lower(i.code) = lower($2))
      ORDER BY (lower(i.code) = lower($2)) DESC, ts_rank_cd(i.search_tsv, search.tsq) DESC, i.id
      LIMIT $7
    `, [
      APPROVED_PACK_PROVENANCE_TIERS, input.q, kinds, input.manufacturer ?? null,
      input.series ?? null, input.code ?? null, input.limit,
    ]);
    return result.rows.map(toPartnerItem).filter((item) => item !== null);
  }, signal);
}

export function lookupPartnerCrosswalk(
  tenantId: string,
  input: PartnerCrosswalkLookup,
  signal?: AbortSignal,
) {
  return readCatalog(tenantId, async (client) => {
    const result = await client.query<CatalogPairRow>(`
      WITH concepts AS (
        SELECT concept_id, kind, label
        FROM oem_canonical_concepts
        WHERE ($2::text IS NULL OR lower(concept_id) = lower($2))
      ), candidates AS (
        SELECT ${ITEM_FIELDS}, i.id, p.series AS manifest_series, m.concept_id
        FROM concepts c
        JOIN oem_concept_mappings m ON m.concept_id = c.concept_id
        JOIN oem_pack_items i ON i.id = m.item_id AND i.doc_id = m.doc_id
        JOIN oem_pack_manifests p ON p.doc_id = i.doc_id
        WHERE ${APPROVED_ITEM}
          AND lower(m.provenance_tier) = ANY($1::text[])
          AND i.kind = c.kind
      )
      SELECT DISTINCT ON (c.concept_id, s.doc_id, t.doc_id)
        c.concept_id, c.kind, c.label, row_to_json(s) AS source, row_to_json(t) AS target
      FROM concepts c
      JOIN candidates s ON s.concept_id = c.concept_id
      JOIN candidates t ON t.concept_id = c.concept_id AND s.doc_id <> t.doc_id
      WHERE ($3::text IS NULL OR lower(c.concept_id) = lower($3)
          OR to_tsvector('english', c.label) @@ plainto_tsquery('english', $3)
          OR lower(s.code) = lower($3) OR lower(t.code) = lower($3))
        AND ($4::text IS NULL OR lower(s.series) = lower($4) OR lower(s.manifest_series) = lower($4))
        AND ($5::text IS NULL OR lower(t.series) = lower($5) OR lower(t.manifest_series) = lower($5))
        AND ($4::text IS NOT NULL OR $5::text IS NOT NULL OR s.doc_id < t.doc_id)
      ORDER BY c.concept_id, s.doc_id, t.doc_id, s.id, t.id
      LIMIT $6
    `, [
      APPROVED_PACK_PROVENANCE_TIERS, input.concept ?? null, input.concept ? null : input.q ?? null,
      input.fromSeries ?? null, input.toSeries ?? null, input.limit,
    ]);

    const pairs: PartnerCrosswalkPair[] = [];
    for (const row of result.rows) {
      const source = toPartnerItem(row.source);
      const target = toPartnerItem(row.target);
      if (source && target) pairs.push({ concept_id: row.concept_id, kind: row.kind, label: row.label, source, target });
    }
    return pairs;
  }, signal);
}
