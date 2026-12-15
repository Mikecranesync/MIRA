import {
  APPROVED_PACK_PROVENANCE_TIERS,
  isApprovedOemPackItem,
  parsePublicSource,
} from "@/capabilities/oem-pack-lookup";
import {
  buildManufacturerSqlFilter,
  buildSeriesSqlFilter,
  hasMeaningfulToken,
  matchesEquipmentManufacturer,
  matchesSeriesModel,
  sanitizeCleanRoomFacts,
  type ManufacturerSqlFilter,
  type SeriesSqlFilter,
} from "@/lib/partner-api/equipment-identity";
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
  structured_facts: Record<string, unknown>;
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
  code?: string;
  fromSeries?: string;
  toSeries?: string;
  limit: number;
}

interface CatalogResult<Item> {
  catalogAvailable: boolean;
  items: Item[];
}

type CatalogItemRow = Omit<
  PartnerItem,
  "source_url" | "source_title" | "source_publication" | "source_revision" | "structured_facts"
> & {
  structured_facts?: unknown;
  manifest_manufacturer?: string;
  manifest_series?: string;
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
  i.structured_facts,
  p.manufacturer AS manifest_manufacturer,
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

function pushParam(params: unknown[], value: unknown): string {
  params.push(value);
  return `$${params.length}`;
}

function buildManufacturerPredicate(
  params: unknown[],
  filter: ManufacturerSqlFilter,
  itemAlias: string,
  manifestAlias: string,
): string {
  const exactParam = pushParam(params, filter.exact);
  const branches: string[] = [
    `lower(trim(${itemAlias}.manufacturer)) = ANY(${exactParam}::text[])`,
    `lower(trim(${manifestAlias}.manufacturer)) = ANY(${exactParam}::text[])`,
  ];
  if (filter.likePatterns.length > 0) {
    const likeParam = pushParam(params, filter.likePatterns);
    branches.push(
      `EXISTS (SELECT 1 FROM unnest(${likeParam}::text[]) AS pat WHERE lower(${itemAlias}.manufacturer) LIKE pat ESCAPE '\\' OR lower(${manifestAlias}.manufacturer) LIKE pat ESCAPE '\\')`,
    );
  }
  if (filter.seriesBrandPatterns.length > 0) {
    const brandParam = pushParam(params, filter.seriesBrandPatterns);
    branches.push(
      `EXISTS (SELECT 1 FROM unnest(${brandParam}::text[]) AS pat WHERE lower(${itemAlias}.series) LIKE pat ESCAPE '\\' OR lower(${manifestAlias}.series) LIKE pat ESCAPE '\\')`,
    );
  }
  return `(${branches.join(" OR ")})`;
}

function buildSeriesPredicate(
  params: unknown[],
  filter: SeriesSqlFilter,
  seriesCol: string,
  manifestSeriesCol: string,
): string {
  const compactItem = `regexp_replace(lower(${seriesCol}), '[^a-z0-9]+', '', 'g')`;
  const compactManifest = `regexp_replace(lower(${manifestSeriesCol}), '[^a-z0-9]+', '', 'g')`;
  const spacedItem = `btrim(regexp_replace(lower(${seriesCol}), '[-_/\\s]+', ' ', 'g'))`;
  const spacedManifest = `btrim(regexp_replace(lower(${manifestSeriesCol}), '[-_/\\s]+', ' ', 'g'))`;

  const exactParam = pushParam(params, filter.exactCompact);
  const branches: string[] = [
    `${compactItem} = ANY(${exactParam}::text[])`,
    `${compactManifest} = ANY(${exactParam}::text[])`,
  ];
  if (filter.compactPatterns.length > 0) {
    const compactParam = pushParam(params, filter.compactPatterns);
    branches.push(
      `EXISTS (SELECT 1 FROM unnest(${compactParam}::text[]) AS pat WHERE ${compactItem} LIKE pat ESCAPE '\\' OR ${compactManifest} LIKE pat ESCAPE '\\')`,
    );
  }
  if (filter.spacedPatterns.length > 0) {
    const spacedParam = pushParam(params, filter.spacedPatterns);
    branches.push(
      `EXISTS (SELECT 1 FROM unnest(${spacedParam}::text[]) AS pat WHERE ${spacedItem} LIKE pat ESCAPE '\\' OR ${spacedManifest} LIKE pat ESCAPE '\\')`,
    );
  }
  if (filter.rangePatterns.length > 0) {
    const rangeParam = pushParam(params, filter.rangePatterns);
    branches.push(
      `EXISTS (SELECT 1 FROM unnest(${rangeParam}::text[]) AS pat WHERE lower(${seriesCol}) LIKE pat ESCAPE '\\' OR lower(${manifestSeriesCol}) LIKE pat ESCAPE '\\')`,
    );
  }
  return `(${branches.join(" OR ")})`;
}

function rowMatchesSeries(row: Pick<CatalogItemRow, "series" | "manifest_series">, requested: string): boolean {
  if (matchesSeriesModel(row.series, requested)) return true;
  if (row.manifest_series && matchesSeriesModel(row.manifest_series, requested)) return true;
  return false;
}

function rowMatchesManufacturer(
  row: Pick<CatalogItemRow, "manufacturer" | "manifest_manufacturer" | "series">,
  requested: string,
): boolean {
  return matchesEquipmentManufacturer(
    row.manufacturer,
    row.manifest_manufacturer,
    row.series,
    requested,
  );
}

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
    structured_facts: sanitizeCleanRoomFacts(row.structured_facts),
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

export async function lookupPartnerItems(
  tenantId: string,
  input: PartnerItemLookup,
  signal?: AbortSignal,
): Promise<CatalogResult<PartnerItem>> {
  if (!hasMeaningfulToken(input.q)) {
    return { catalogAvailable: true, items: [] };
  }

  const mfgFilter =
    input.manufacturer !== undefined ? buildManufacturerSqlFilter(input.manufacturer) : null;
  if (mfgFilter && !mfgFilter.valid) {
    return { catalogAvailable: true, items: [] };
  }

  const seriesFilter =
    input.series !== undefined ? buildSeriesSqlFilter(input.series) : null;
  if (seriesFilter && !seriesFilter.valid) {
    return { catalogAvailable: true, items: [] };
  }

  const codeFilter = input.code !== undefined ? input.code.trim() : null;
  if (codeFilter !== null && !hasMeaningfulToken(codeFilter)) {
    return { catalogAvailable: true, items: [] };
  }

  const kinds = input.kind === "faults" ? ["fault"] : ["spec", "parameter", "safety_caution"];
  const params: unknown[] = [APPROVED_PACK_PROVENANCE_TIERS, input.q.trim(), kinds];
  const extraFilters: string[] = [];

  if (mfgFilter) {
    extraFilters.push(`AND ${buildManufacturerPredicate(params, mfgFilter, "i", "p")}`);
  }
  if (seriesFilter) {
    extraFilters.push(`AND ${buildSeriesPredicate(params, seriesFilter, "i.series", "p.series")}`);
  }
  if (codeFilter !== null) {
    const codeParam = pushParam(params, codeFilter);
    extraFilters.push(`AND lower(trim(i.code)) = lower(${codeParam})`);
  }

  // Over-fetch modestly when manufacturer or series filtering is active so
  // non-matching rows recalled by broad SQL LIKE cannot starve exact matches
  // before post-SQL vendor/model verification.
  const sqlLimit =
    mfgFilter || seriesFilter
      ? Math.min(Math.max(input.limit * 4, input.limit), 200)
      : input.limit;
  const limitParam = pushParam(params, sqlLimit);

  return readCatalog(tenantId, async (client) => {
    const result = await client.query<CatalogItemRow>(`
      WITH search AS (SELECT plainto_tsquery('english', $2) AS tsq)
      SELECT ${ITEM_FIELDS}, p.series AS manifest_series
      FROM oem_pack_items i
      JOIN oem_pack_manifests p ON p.doc_id = i.doc_id
      CROSS JOIN search
      WHERE ${APPROVED_ITEM}
        AND lower(i.kind) = ANY($3::text[])
        ${extraFilters.join("\n        ")}
        AND (i.search_tsv @@ search.tsq OR lower(trim(i.code)) = lower($2))
      ORDER BY (lower(trim(i.code)) = lower($2)) DESC, ts_rank_cd(i.search_tsv, search.tsq) DESC, i.id
      LIMIT ${limitParam}
    `, params);

    const items: PartnerItem[] = [];
    for (const row of result.rows) {
      if (input.manufacturer !== undefined && !rowMatchesManufacturer(row, input.manufacturer)) {
        continue;
      }
      if (input.series !== undefined && !rowMatchesSeries(row, input.series)) {
        continue;
      }
      const partnerItem = toPartnerItem(row);
      if (partnerItem) {
        items.push(partnerItem);
        if (items.length >= input.limit) break;
      }
    }
    return items;
  }, signal);
}

export async function lookupPartnerCrosswalk(
  tenantId: string,
  input: PartnerCrosswalkLookup,
  signal?: AbortSignal,
): Promise<CatalogResult<PartnerCrosswalkPair>> {
  const concept = input.concept !== undefined ? input.concept.trim() : null;
  if (concept !== null && !hasMeaningfulToken(concept)) {
    return { catalogAvailable: true, items: [] };
  }

  const query = !concept && input.q !== undefined ? input.q.trim() : null;
  if (query !== null && !hasMeaningfulToken(query)) {
    return { catalogAvailable: true, items: [] };
  }

  const code = input.code !== undefined ? input.code.trim() : null;
  if (code !== null && !hasMeaningfulToken(code)) {
    return { catalogAvailable: true, items: [] };
  }

  const fromFilter =
    input.fromSeries !== undefined ? buildSeriesSqlFilter(input.fromSeries) : null;
  if (fromFilter && !fromFilter.valid) {
    return { catalogAvailable: true, items: [] };
  }

  const toFilter =
    input.toSeries !== undefined ? buildSeriesSqlFilter(input.toSeries) : null;
  if (toFilter && !toFilter.valid) {
    return { catalogAvailable: true, items: [] };
  }

  if (!concept && !query && !code && !(fromFilter && toFilter)) {
    return { catalogAvailable: true, items: [] };
  }

  const params: unknown[] = [APPROVED_PACK_PROVENANCE_TIERS, concept];
  const whereClauses: string[] = [];

  if (query !== null) {
    const qParam = pushParam(params, query);
    whereClauses.push(`(
      lower(c.concept_id) = lower(${qParam})
      OR to_tsvector('english', c.label) @@ plainto_tsquery('english', ${qParam})
      OR lower(trim(s.code)) = lower(${qParam})
      OR lower(trim(t.code)) = lower(${qParam})
      OR lower(${qParam}) = ANY(regexp_split_to_array(lower(trim(s.code)), '\\s*[,/]\\s*'))
      OR lower(${qParam}) = ANY(regexp_split_to_array(lower(trim(t.code)), '\\s*[,/]\\s*'))
    )`);
  }

  if (code !== null) {
    const codeParam = pushParam(params, code);
    whereClauses.push(`(
      lower(trim(s.code)) = lower(${codeParam})
      OR lower(trim(t.code)) = lower(${codeParam})
      OR lower(${codeParam}) = ANY(regexp_split_to_array(lower(trim(s.code)), '\\s*[,/]\\s*'))
      OR lower(${codeParam}) = ANY(regexp_split_to_array(lower(trim(t.code)), '\\s*[,/]\\s*'))
    )`);
  }

  if (fromFilter) {
    whereClauses.push(buildSeriesPredicate(params, fromFilter, "s.series", "s.manifest_series"));
  }
  if (toFilter) {
    whereClauses.push(buildSeriesPredicate(params, toFilter, "t.series", "t.manifest_series"));
  }
  if (!fromFilter && !toFilter) {
    whereClauses.push("s.doc_id < t.doc_id");
  }

  const sqlLimit =
    fromFilter || toFilter
      ? Math.min(Math.max(input.limit * 4, input.limit), 200)
      : input.limit;
  const limitParam = pushParam(params, sqlLimit);
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join("\n        AND ")}` : "";

  // The GS2-M (p. 4-2) and GS10_UMW (PDF p. 139) tables define these first
  // ramps. Older extractions also assign the concepts to other registers.
  // Restrict the approved candidates before pairing or applying the result limit.
  return readCatalog(tenantId, async (client) => {
    const result = await client.query<CatalogPairRow>(`
      WITH audited_first_ramps(doc_id, concept_id, code) AS (
        VALUES
          ('automationdirect-gs2', 'param:accel_time_1', 'p1.01'),
          ('automationdirect-gs2', 'param:decel_time_1', 'p1.02'),
          ('automationdirect_gs2_direct', 'param:accel_time_1', 'p1.01'),
          ('automationdirect_gs2_direct', 'param:decel_time_1', 'p1.02'),
          ('automationdirect-gs10-full', 'param:accel_time_1', 'p01.12'),
          ('automationdirect-gs10-full', 'param:decel_time_1', 'p01.13'),
          ('durapulse_gs10', 'param:accel_time_1', 'p01.12'),
          ('durapulse_gs10', 'param:decel_time_1', 'p01.13')
      ), concepts AS (
        SELECT concept_id, kind, label
        FROM oem_canonical_concepts
        WHERE ($2::text IS NULL OR lower(concept_id) = lower($2))
      ), candidates AS (
        SELECT ${ITEM_FIELDS}, i.id, p.series AS manifest_series, m.concept_id
        FROM concepts c
        JOIN oem_concept_mappings m ON m.concept_id = c.concept_id
        JOIN oem_pack_items i ON i.id = m.item_id AND i.doc_id = m.doc_id
        JOIN oem_pack_manifests p ON p.doc_id = i.doc_id
        LEFT JOIN audited_first_ramps audited_ramp
          ON audited_ramp.doc_id = lower(trim(i.doc_id))
          AND audited_ramp.concept_id = c.concept_id
        WHERE ${APPROVED_ITEM}
          AND lower(m.provenance_tier) = ANY($1::text[])
          AND i.kind = c.kind
          AND (audited_ramp.code IS NULL OR replace(lower(trim(i.code)), ' ', '') = audited_ramp.code)
      )
      SELECT DISTINCT ON (c.concept_id, s.doc_id, t.doc_id, lower(trim(s.code)), lower(trim(t.code)))
        c.concept_id, c.kind, c.label, row_to_json(s) AS source, row_to_json(t) AS target
      FROM concepts c
      JOIN candidates s ON s.concept_id = c.concept_id
      JOIN candidates t ON t.concept_id = c.concept_id AND s.doc_id <> t.doc_id
      ${whereSql}
      ORDER BY c.concept_id, s.doc_id, t.doc_id, lower(trim(s.code)), lower(trim(t.code)), s.id, t.id
      LIMIT ${limitParam}
    `, params);

    const pairs: PartnerCrosswalkPair[] = [];
    for (const row of result.rows) {
      if (input.fromSeries !== undefined && !rowMatchesSeries(row.source, input.fromSeries)) {
        continue;
      }
      if (input.toSeries !== undefined && !rowMatchesSeries(row.target, input.toSeries)) {
        continue;
      }
      const source = toPartnerItem(row.source);
      const target = toPartnerItem(row.target);
      if (source && target) {
        pairs.push({
          concept_id: row.concept_id,
          kind: row.kind,
          label: row.label,
          source,
          target,
        });
        if (pairs.length >= input.limit) break;
      }
    }
    return pairs;
  }, signal);
}
