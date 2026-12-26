/**
 * Read-only lookup over the compiled ALLDATA OEM pack catalog in Postgres
 * (`oem_pack_manifests`, `oem_pack_items`, and `oem_pack_approvals`, migrations 121–123).
 *
 * An unavailable catalog or pending migration leaves the normal retrieval path available.
 */

import type { Pool, PoolClient } from "pg";
import { approvalGateEnabled, type ManualChunk } from "@/lib/manual-rag";
import { modelIdentitiesInText } from "@/capabilities/model-token";
import {
  buildManufacturerSqlFilter,
  extractSeriesRangeSpans,
  matchesEquipmentManufacturer,
  matchesSeriesModel,
  parseSeriesRange,
  sanitizeCleanRoomFacts,
} from "@/lib/partner-api/equipment-identity";
import { isBlockedHost, isPublicHttpsUrl } from "@/lib/safe-download";

export type OemPackQueryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;

/**
 * Provenance tiers eligible for retrieval ONCE independently approved in
 * `oem_pack_approvals` (bound to `(doc_id, pdf_sha256, extraction_sha256)`).
 * Includes the compiler's `manual_cited` / `candidate_manual_cited` tiers so
 * independently verified compiler output is actually retrievable (F10), while
 * artifact labels alone NEVER confer approval without a matching approval row.
 */
export const APPROVED_PACK_PROVENANCE_TIERS = [
  "verified",
  "colab_verified",
  "approved",
  "human_approved",
  "manual_cited",
  "candidate_manual_cited",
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
  manifestExtractionSha256: string;
  /** True only when an independent extraction-bound record exists in `oem_pack_approvals`. */
  approvedRevision: boolean;
  canonicalPackRef: string;
  publicSource: OemPackPublicSource | null;
  concepts: string;
  structured_facts: Record<string, unknown>;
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
  /** Require a reviewed public citation before any returned excerpt can be used. */
  requirePublicSource?: boolean;
  /**
   * Allow manufacturer + explicit alphanumeric fault-code lookup (e.g. Magnetek + BE1)
   * when no equipment model is named in the query. Multi-model ambiguous queries and
   * letter-only codes (e.g. bare "EF") remain strictly refused. Defaults to false.
   */
  allowManufacturerCodeLookup?: boolean;
  limit?: number;
}

interface OemPackPublicSource {
  title: string;
  publication: string;
  revision: string;
  url: string;
}

export interface OemPackCitation {
  title: string;
  url: string;
  edition: Pick<OemPackPublicSource, "publication" | "revision">;
  provenance: {
    kind: "approved_oem_pack";
    docId: string;
    pdfSha256: string;
    extractionSha256: string;
    canonicalPackRef: string;
  };
}

const MAX_LIMIT = 25;
const DEFAULT_LIMIT = 8;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const FAULT_OR_PARAM_CODE_RE =
  /^(?:[FAEPORCD]\d{1,5}(?:\.\d+)?|AL\d+|OL\d+|OC\d+|OV\d+|UV\d+|ERR\d+|BE\d+(?:-\d+)?|OT\d+|OH\d+|GF\d+|EF\d+|ER-\d+|OFA\d+|PGO-(?:\d+|X)-[HS]|SC\d+|OS\d+|PF\d+)$/i;

/** Alphanumeric fault/error code containing both letters and digits (e.g. BE1, BE0-2, F004, F30011). */
const ALPHANUMERIC_FAULT_CODE_RE = /^(?=[a-z0-9.-]*[a-z])(?=[a-z0-9.-]*\d)[a-z]{1,4}\d{1,5}(?:[.-][a-z0-9]{1,3})*$/i;

const CODE_ONLY_FILLER_WORDS = new Set([
  "a", "an", "and", "alarm", "code", "codes", "controller", "display", "displayed",
  "do", "does", "drive", "error", "fault", "faults", "fix", "for", "get", "getting",
  "help", "how", "i", "in", "is", "it", "mean", "meaning", "means", "motor", "my",
  "of", "on", "or", "plc", "reset", "clear", "show", "showing", "shows", "the",
  "this", "to", "trip", "tripped", "tripping", "unit", "vfd", "what", "whats", "why",
  "with",
]);

function isCatalogUnavailable(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "42P01" || code === "42703";
}

function clampLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)));
}

function isApprovedTier(tier: string): boolean {
  return APPROVED_PACK_PROVENANCE_TIERS.includes(
    (tier || "").trim().toLowerCase() as (typeof APPROVED_PACK_PROVENANCE_TIERS)[number],
  );
}

/**
 * Single source of truth for whether a catalog item satisfies independent,
 * extraction-revision-bound shared-source approval (F2/F10): requires an
 * independent approval record in `oem_pack_approvals` bound to
 * `(doc_id, pdf_sha256, extraction_sha256)`, valid 64-hex digests, a
 * positive-integer PDF page, and eligible provenance tiers.
 */
export function isApprovedOemPackItem(
  item: Pick<
    OemPackItem,
    | "provenanceTier"
    | "manifestTrustTier"
    | "manifestPdfSha256"
    | "manifestExtractionSha256"
    | "pdfPage"
    | "approvedRevision"
  >,
): boolean {
  return (
    item.approvedRevision === true &&
    isApprovedTier(item.manifestTrustTier) &&
    SHA256_HEX_RE.test((item.manifestPdfSha256 || "").trim()) &&
    SHA256_HEX_RE.test((item.manifestExtractionSha256 || "").trim()) &&
    isApprovedTier(item.provenanceTier) &&
    parsePositiveIntPage(item.pdfPage) !== null
  );
}

/**
 * Normalize presentation variants before reading the existing canonical model
 * detector. Space or hyphen within FC/GS/ATV is part of the spelling, while a
 * suffix after the number is part of the exact catalog identity.
 */
function modelText(text: string): string {
  return text
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\b(power[ \t-]*flex|pf|gs|fc)[ \t-]+(?=\d)/gi, (_match, prefix: string) =>
      prefix.toLowerCase().startsWith("power") ? "PF" : prefix)
    .replace(/\bpower[ \t-]*flex(?=\d)/gi, "PF")
    .replace(
      /\baltivar(?:[ \t_-]+(?:machine|process|lift|easy|solar|plus))?[ \t_-]+(?:atv[ \t_-]*)?(?=\d{2,4})/gi,
      "ATV",
    )
    .replace(/\batv[ \t_-]+(?=\d{2,4})/gi, "ATV")
    .replace(/\b(pstb?|pse|psr)[ \t_-]+(\d{1,5})(?=$|[^a-z0-9])/gi, "$1$2")
    .replace(/\b(GS\d{1,2}[a-z]?)[ \t]*-[ \t]*(?=[a-z0-9]*\d)/gi, "$1-")
    .replace(/\b(CU\d{2,4}[a-z]?)[ \t_-]+(\d+[a-z]?)(?=$|[^a-z0-9])/gi, "$1-$2")
    .replace(/\b(G120)[ \t]+(?:control[ \t]+units?[ \t]+)?(CU\d+[a-z]?(?:[ \t]*[-_][ \t]*\d+)?)/gi,
      (_match, series: string, unit: string) => `${series}-${unit.replace(/[ \t]+/g, "").replace(/_/g, "-")}`);
}

/** Read model scope from the technician's words, never from a document key or vendor alone. */
export function extractEquipmentModelHints(query: string): string[] {
  const text = modelText(query);
  const found = new Set(modelIdentitiesInText(text));

  // Explicit strict range-bounded series specs (e.g. "PST(B)30...1050", "PSE18...370").
  // Uses the exact shared grammar from equipment-identity.ts so plain hyphenated
  // catalog numbers ("GS10-20") or phrases ("drive 10-20") are never misread as ranges.
  const rangeSpans = extractSeriesRangeSpans(text);
  for (const span of rangeSpans) {
    found.add(span.raw.replace(/\s+/g, "").toUpperCase());
  }

  // MultiControl AI/BI family variants (no digits, so handled explicitly).
  for (const match of text.matchAll(/\bmulticontrol[ \t_-]+(ai[ \t]*[/_-][ \t]*bi|ai|bi)\b/gi)) {
    const suffix = match[1].toUpperCase().replace(/[ \t_-]+/g, "").replace("/", "/");
    found.add(`MULTICONTROL-${suffix === "AIBI" ? "AI/BI" : suffix}`);
  }

  // Mask ONLY the exact matched range spans before generic alphanumeric scanning
  // so "GS10-20 vs PST(B)30...1050" preserves BOTH identities and trips ambiguity refusal.
  let catalogSource = text;
  for (let i = rangeSpans.length - 1; i >= 0; i -= 1) {
    const span = rangeSpans[i];
    if (!span) continue;
    catalogSource =
      catalogSource.slice(0, span.start) +
      " ".repeat(span.end - span.start) +
      catalogSource.slice(span.end);
  }

  const catalog = /\b(?:6av[0-9a-z.-]+|[a-z]{1,5}\d{1,4}[a-z0-9]*(?:-[a-z0-9]+)*|FR-[a-z]\d+[a-z0-9]*|CompactLogix|ControlLogix)\b/gi;
  for (const match of catalogSource.matchAll(catalog)) {
    const raw = match[0].toUpperCase();
    if (FAULT_OR_PARAM_CODE_RE.test(raw)) continue;
    if (/^(?:480V|240V|120V|24V|60HZ|50HZ)$/i.test(raw)) continue;
    // An ordinary document label such as GS10-FULL does not name a variant.
    const identity = raw.replace(/-(?:FULL|MANUAL|GUIDE|USER|QUICKSTART|PDF)$/i, "");
    found.add(identity);
  }

  // The canonical detector may find the base family within a complete catalog
  // identifier. Keep the stronger identity so that the base cannot admit a sibling.
  for (const id of found) {
    const dash = id.indexOf("-");
    if (dash > 0 && /\d/.test(id.slice(dash + 1))) found.delete(id.slice(0, dash));
  }
  if (found.has("COMFORT") && [...found].some((id) => /^(?:K?TP\d|6AV)/.test(id))) {
    found.delete("COMFORT");
  }
  return [...found];
}

interface CompiledModelPattern {
  pattern: string;
  exactPattern: string;
  identity: string;
  hasRangeRecall: boolean;
}

/**
 * PostgreSQL ARE and JavaScript accept this same bounded pattern. In particular
 * PowerFlex 4 and PF4 share a predicate, Altivar 320 and ATV320 share a
 * predicate, G120 and G120C do not, and a base model never admits a hyphenated
 * catalog sibling.
 */
function modelPattern(identity: string): CompiledModelPattern | null {
  const model = identity.toLowerCase();

  // MultiControl AI/BI slash-variant patterns.
  if (model === "multicontrol-ai/bi") {
    const p = "(^|[^a-z0-9-])multicontrol[ \\t_-]+ai[ \\t/_-]+bi(?![ \\t]*[-_][ \\t]*[a-z0-9])(?=$|[^a-z0-9-])";
    return { pattern: p, exactPattern: p, identity, hasRangeRecall: false };
  }
  if (model === "multicontrol-ai") {
    const p = "(^|[^a-z0-9-])multicontrol[ \\t_-]+ai(?:[ \\t]*[/_-][ \\t]*bi)?(?![ \\t]*[-_][ \\t]*[a-z0-9])(?=$|[^a-z0-9-])";
    return { pattern: p, exactPattern: p, identity, hasRangeRecall: false };
  }
  if (model === "multicontrol-bi") {
    const p = "(^|[^a-z0-9-])multicontrol[ \\t_-]+(?:ai[ \\t]*[/_-][ \\t]*)?bi(?![ \\t]*[-_][ \\t]*[a-z0-9])(?=$|[^a-z0-9-])";
    return { pattern: p, exactPattern: p, identity, hasRangeRecall: false };
  }

  // Range-bounded series specs (e.g. "PST(B)30...1050", "PST(B)30…1050", "PSE18...370").
  const rangeSpec = parseSeriesRange(model);
  if (rangeSpec) {
    const prefixAlt = rangeSpec.prefixes.map((p) => p.replace(/[^a-z0-9]/g, "")).join("|");
    const base = rangeSpec.prefixes[0];
    const opt = rangeSpec.prefixes.length > 1 ? rangeSpec.prefixes[1].slice(base.length) : "";
    const optGroup = opt ? `(?:\\(${opt}\\)|${opt})?` : "";
    const p = `(^|[^a-z0-9-])(?:${base}${optGroup}|${prefixAlt})[ \\t_-]*${rangeSpec.min}[ \\t]*(?:\\.{2,3}|\\u2026|[ \\t]+to[ \\t]+|-)[ \\t]*${rangeSpec.max}(?=$|[^a-z0-9-])`;
    return { pattern: p, exactPattern: p, identity, hasRangeRecall: false };
  }

  if (!/^[a-z0-9][a-z0-9.-]*$/.test(model)) return null;
  const alias = /^(pf|gs|fc|acs|atv|micro|ktp|tp|smc|v)(\d.*|flex)$/.exec(model);
  let core = model.replaceAll(".", "\\.");
  if (alias) {
    const [, prefix, number] = alias;
    const family =
      prefix === "pf"
        ? "(?:pf|power[ \t-]*flex)"
        : prefix === "atv"
          ? "(?:altivar(?:[ \t_-]+(?:machine|process|lift|easy|solar|plus))?[ \t_-]*(?:atv)?|atv)"
          : prefix;
    core = `${family}[ \t_-]*${number.replaceAll(".", "\\.")}`;
  }
  core = core.replace(/-(?=[a-z0-9])/g, "[ \t]*[-_][ \t]*");
  if (model.startsWith("g120-cu")) {
    // Allow "G120 CU240E-2" to match "SINAMICS G120 CU240E-2", bare "CU240E-2",
    // and multi-unit titles like "G120 Control Units CU240B-2 / CU240E-2",
    // while still rejecting bare "G120" and wrong control units ("CU240B-2").
    const cuPart = core.slice("g120[ \t]*[-_][ \t]*".length);
    core = `(?:g120(?:[ \t]*[-_][ \t]*|[ \t]+(?:control[ \t]+units?[ \t]+)?)?)?${cuPart}`;
  }
  const separateControlUnit = model === "g120"
    ? "(?![ \t]+(?:control[ \t]+units?[ \t]+)?cu[0-9])"
    : "";

  const exactPattern = `(^|[^a-z0-9-])${core}(?![ \t]*[-_][ \t]*[a-z0-9])${separateControlUnit}(?=$|[^a-z0-9-])`;

  // Generic concrete prefix+number models (len(prefix) >= 3, e.g. PSTB142, PST30,
  // PSE142, PSR72, ACS580) also recall strict range-bounded manuals in SQL
  // (ellipsis/`to` ranges OR dash ranges with an explicit parenthetical optional
  // suffix such as `PST(B)30-1050` — NEVER bare hyphenated catalog numbers like
  // `ACS880-01`, `ATV340-01`, `MICRO850-20`, or `PSTB2000-600`).
  const concretePrefixNum = /^([a-z]{3,8})(\d{1,5})$/.exec(model);
  if (concretePrefixNum) {
    const prefix = concretePrefixNum[1];
    const stemPattern =
      prefix.length >= 4
        ? `(?:${prefix}(?:\\([a-z]{1,3}\\))?|${prefix.slice(0, -1)}(?:\\(${prefix.slice(-1)}\\)|${prefix.slice(-1)})?)`
        : `${prefix}(?:\\([a-z]{1,3}\\))?`;
    const parenStemPattern =
      prefix.length >= 4
        ? `(?:${prefix}\\([a-z]{1,3}\\)|${prefix.slice(0, -1)}\\(${prefix.slice(-1)}\\))`
        : `${prefix}\\([a-z]{1,3}\\)`;
    const rangeClause = `${stemPattern}[ \\t_-]*\\d{1,5}[ \\t]*(?:\\.{2,3}|\\u2026|[ \\t]+to[ \\t]+)[ \\t]*\\d{1,5}|${parenStemPattern}[ \\t_-]*\\d{1,5}[ \\t]*-[ \\t]*\\d{1,5}`;
    return {
      pattern: `(^|[^a-z0-9-])(?:${core}|${rangeClause})(?![ \\t]*[-_][ \\t]*[a-z0-9])(?=$|[^a-z0-9-])`,
      exactPattern,
      identity,
      hasRangeRecall: true,
    };
  }

  return { pattern: exactPattern, exactPattern, identity, hasRangeRecall: false };
}

function modelPatterns(labels: readonly string[]): CompiledModelPattern[] {
  const seen = new Set<string>();
  const out: CompiledModelPattern[] = [];
  for (const label of labels) {
    for (const model of extractEquipmentModelHints(label)) {
      const compiled = modelPattern(model);
      if (compiled && !seen.has(compiled.pattern)) {
        seen.add(compiled.pattern);
        out.push(compiled);
      }
    }
  }
  return out;
}

/**
 * Extract likely exact codes from the model-scoped part of a request. Match
 * letter-only items such as EF and compound display codes such as ALARM 14,
 * in addition to numeric fault/parameter forms like F004 and P01.12.
 */
export function extractCodeTokens(query: string): string[] {
  const displayCodes = Array.from(query.matchAll(/\b(?:alarm|fault|error)[ \t]+\d{1,5}\b/gi),
    (match) => match[0].toLowerCase().replace(/[ \t]+/g, " "));
  const hyphenatedCodes =
    query.match(/\b(?:BE\d+-\d+|ER-\d+|PGO-(?:\d+|X)-[HS]|F\d{2}-\d{2}|C\d{2}-\d{2})\b/gi) ?? [];
  const numericCodes = query.match(/\b(?:[A-Za-z]{1,3}\d{1,5}(?:\.\d{1,3})?|\d{3,5}(?:\.\d{1,3})?)\b/g) ?? [];
  const namedCodes = Array.from(query.matchAll(/\b(?:fault|alarm|error|code)[ \t]+([a-z]{2,5})\b/gi),
    (match) => match[1]);
  const isolated = query.trim().match(/^([a-z]{2,5})$/i)?.[1];
  const uppercaseCodes = query.match(/\b[A-Z]{2,5}\b/g) ?? [];
  const tokens = [
    ...displayCodes,
    ...hyphenatedCodes,
    ...numericCodes,
    ...namedCodes,
    ...uppercaseCodes,
    ...(isolated ? [isolated] : []),
  ];
  return [...new Set(tokens.map((token) => token.toLowerCase()).filter((token) => !CODE_ONLY_FILLER_WORDS.has(token)))]
    .slice(0, 6);
}

export function parsePublicSource(raw: unknown): OemPackPublicSource | null {
  if (typeof raw !== "string") return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || !("kind" in value) || value.kind !== "public_oem_source") return null;
    const { title, publication, revision, url } = value as Partial<OemPackPublicSource>;
    if (typeof title !== "string" || !title.trim() || typeof publication !== "string" ||
        typeof revision !== "string" || !(publication.trim() || revision.trim()) ||
        typeof url !== "string") {
      return null;
    }
    const trimmedUrl = url.trim();
    if (!isPublicHttpsUrl(trimmedUrl)) return null;
    const parsedUrl = new URL(trimmedUrl);
    if (!parsedUrl.hostname.includes(".") || isBlockedHost(parsedUrl.hostname)) {
      return null;
    }
    return { title: title.trim(), publication: publication.trim(), revision: revision.trim(), url: trimmedUrl };
  } catch {
    return null;
  }
}

/** Generated from the approved row in this retrieval, never from the answer or a corpus chunk. */
function approvedOemPackCitation(item: OemPackItem): OemPackCitation | null {
  if (!item.docId || !item.publicSource || !item.canonicalPackRef || !isApprovedOemPackItem(item)) return null;
  const { title, url, publication, revision } = item.publicSource;
  return {
    title,
    url,
    edition: { publication, revision },
    provenance: {
      kind: "approved_oem_pack",
      docId: item.docId,
      pdfSha256: item.manifestPdfSha256.trim().toLowerCase(),
      extractionSha256: item.manifestExtractionSha256.trim().toLowerCase(),
      canonicalPackRef: item.canonicalPackRef,
    },
  };
}

/**
 * Search compiled OEM pack items by free text (covering manufacturer, series,
 * code, title, body, concepts, and structured_facts) with exact-code matching
 * under established model/series scope, canonical manufacturer alias matching,
 * extraction-bound approval, and SQL-level model filtering.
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
  const namedModels = options.modelIdentities ?? extractEquipmentModelHints(trimmed);
  const scopedLabels = options.series?.trim() ? [options.series] : namedModels;
  const patterns = modelPatterns(scopedLabels);

  const mfgRaw = options.manufacturer?.trim() ?? "";
  const mfgFilter = mfgRaw ? buildManufacturerSqlFilter(mfgRaw) : null;
  if (mfgFilter && !mfgFilter.valid) return [];

  // Default: a vendor selection or bare fault token does not establish equipment
  // applicability (refuse unless exactly one model pattern resolves).
  // Opt-in manufacturer+exact-alphanumeric-code path (e.g. Magnetek + "BE1"):
  // permitted ONLY when no model was named (never on multi-model ambiguity), a
  // valid manufacturer filter is present, and the query names at least one
  // explicit alphanumeric fault code (never letter-only codes like bare "EF").
  const manufacturerCodeMode =
    patterns.length === 0 &&
    options.allowManufacturerCodeLookup === true &&
    mfgFilter !== null;
  if (patterns.length !== 1 && !manufacturerCodeMode) return [];

  const compiled = patterns[0] ?? null;
  const codeQuery = compiled
    ? modelText(trimmed).replace(new RegExp(compiled.pattern, "gi"), " ")
    : modelText(trimmed);
  const rawCodeTokens = extractCodeTokens(codeQuery);
  const codeTokens = manufacturerCodeMode
    ? rawCodeTokens.filter((token) => ALPHANUMERIC_FAULT_CODE_RE.test(token))
    : rawCodeTokens;
  if (manufacturerCodeMode && codeTokens.length === 0) return [];

  const baseParams: unknown[] = [trimmed];
  const filters: string[] = [];
  if (compiled) {
    baseParams.push(compiled.pattern);
    filters.push(`lower(i.series) ~ $${baseParams.length}`);
  }
  if (options.requirePublicSource) {
    filters.push(`p.source_file LIKE '{"kind":"public_oem_source",%'`);
  }

  const useCodeMatch = codeTokens.length > 0;
  let codeParam = "";
  if (useCodeMatch) {
    baseParams.push(codeTokens);
    codeParam = `$${baseParams.length}::text[]`;
  }

  if (approvedOnly) {
    baseParams.push([...APPROVED_PACK_PROVENANCE_TIERS]);
    const tierParam = `$${baseParams.length}::text[]`;
    filters.push(
      `a.doc_id IS NOT NULL AND lower(p.trust_tier) = ANY(${tierParam}) AND p.pdf_sha256 ~* '^[0-9a-f]{64}$' AND p.extraction_sha256 ~* '^[0-9a-f]{64}$' AND lower(i.provenance_tier) = ANY(${tierParam}) AND i.pdf_page ~ '^\\s*[1-9][0-9]*\\s*$'`,
    );
  }
  if (mfgFilter) {
    baseParams.push(mfgFilter.exact);
    const exactParam = `$${baseParams.length}::text[]`;
    const branches = [
      `lower(trim(i.manufacturer)) = ANY(${exactParam})`,
      `lower(trim(p.manufacturer)) = ANY(${exactParam})`,
    ];
    if (mfgFilter.likePatterns.length > 0) {
      baseParams.push(mfgFilter.likePatterns);
      const likeParam = `$${baseParams.length}::text[]`;
      branches.push(
        `EXISTS (SELECT 1 FROM unnest(${likeParam}) AS pat WHERE lower(i.manufacturer) LIKE pat ESCAPE '\\' OR lower(p.manufacturer) LIKE pat ESCAPE '\\')`,
      );
    }
    if (mfgFilter.seriesBrandPatterns.length > 0) {
      baseParams.push(mfgFilter.seriesBrandPatterns);
      const brandParam = `$${baseParams.length}::text[]`;
      branches.push(
        `EXISTS (SELECT 1 FROM unnest(${brandParam}) AS pat WHERE lower(i.series) LIKE pat ESCAPE '\\' OR lower(p.series) LIKE pat ESCAPE '\\')`,
      );
    }
    filters.push(`(${branches.join(" OR ")})`);
  }
  if (options.kind?.trim()) {
    baseParams.push(options.kind.trim().toLowerCase());
    filters.push(`lower(i.kind) = $${baseParams.length}`);
  }

  const whereExtra = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";

  const matchClause = manufacturerCodeMode
    ? `lower(trim(i.code)) = ANY(${codeParam})`
    : useCodeMatch
      ? `(i.search_tsv @@ q.tsq OR lower(i.code) = ANY(${codeParam}))`
      : `i.search_tsv @@ q.tsq`;
  const rankExpr = useCodeMatch
    ? `(COALESCE(ts_rank_cd(i.search_tsv, q.tsq), 0) + CASE WHEN lower(trim(i.code)) = ANY(${codeParam}) THEN 2.0 ELSE 0.0 END)`
    : `COALESCE(ts_rank_cd(i.search_tsv, q.tsq), 0)`;

  const limitParam = `$${baseParams.length + 1}`;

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
      COALESCE(p.manufacturer, '') AS manifest_manufacturer,
      COALESCE(p.trust_tier, '') AS manifest_trust_tier,
      COALESCE(p.pdf_sha256, '') AS manifest_pdf_sha256,
      COALESCE(p.extraction_sha256, '') AS manifest_extraction_sha256,
      (a.doc_id IS NOT NULL) AS approved_revision,
      COALESCE(a.canonical_pack_ref, '') AS canonical_pack_ref,
      p.source_file,
      i.concepts,
      i.structured_facts,
      ${rankExpr} AS rank
    FROM oem_pack_items i
    JOIN oem_pack_manifests p ON p.doc_id = i.doc_id
    LEFT JOIN oem_pack_approvals a
      ON a.doc_id = p.doc_id
      AND lower(a.pdf_sha256) = lower(p.pdf_sha256)
      AND lower(a.extraction_sha256) = lower(p.extraction_sha256)
      AND btrim(a.approved_by) <> ''
      AND a.approval_source = 'canonical_drive_pack_registry:extraction-bound-v1'
      AND btrim(a.canonical_pack_ref) <> ''
      AND a.revoked_at IS NULL
    CROSS JOIN q
    WHERE ${matchClause}
    ${whereExtra}
    ORDER BY rank DESC, i.id ASC
    LIMIT ${limitParam}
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
    manifestExtractionSha256: String(r.manifest_extraction_sha256 ?? ""),
    approvedRevision: r.approved_revision === true,
    canonicalPackRef: String(r.canonical_pack_ref ?? "").trim(),
    publicSource: parsePublicSource(r.source_file),
    concepts: String(r.concepts ?? ""),
    structured_facts: sanitizeCleanRoomFacts(r.structured_facts),
    rank: Number(r.rank ?? 0),
  });

  const sqlLimit =
    mfgFilter || compiled?.hasRangeRecall
      ? Math.min(Math.max(limit * 4, limit), 200)
      : limit;

  try {
    const result = await db.query(sql, [...baseParams, sqlLimit]);
    const applies = compiled ? new RegExp(compiled.pattern, "i") : null;
    const exactApplies = compiled ? new RegExp(compiled.exactPattern, "i") : null;
    const codeSet = new Set(codeTokens.map((t) => t.toLowerCase()));
    return (result.rows as Record<string, unknown>[])
      .map((r) => ({
        item: mapRow(r),
        manifestManufacturer: String(r.manifest_manufacturer ?? ""),
      }))
      .filter(({ item, manifestManufacturer }) =>
        (compiled === null
          ? codeSet.has(item.code.trim().toLowerCase())
          : applies!.test(item.series) &&
            (!compiled.hasRangeRecall ||
              exactApplies!.test(item.series) ||
              (parseSeriesRange(item.series) !== null && matchesSeriesModel(item.series, compiled.identity)))) &&
        (!mfgRaw || matchesEquipmentManufacturer(item.manufacturer, manifestManufacturer, item.series, mfgRaw)) &&
        (!approvedOnly || isApprovedOemPackItem(item)) &&
        (!options.requirePublicSource || approvedOemPackCitation(item) !== null),
      )
      .map(({ item }) => item)
      .slice(0, limit);
  } catch (err) {
    if (isCatalogUnavailable(err)) {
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
 * Bind the exact source metadata to its approved excerpt before it enters the
 * prompt. Both digests are necessary to distinguish editions at the same page.
 */
export function oemPackItemToApprovedReference(
  item: OemPackItem,
): { chunk: ManualChunk; citation: OemPackCitation } | null {
  const citation = approvedOemPackCitation(item);
  if (!citation) return null;
  const { pdfSha256, extractionSha256 } = citation.provenance;
  const header = [item.code, item.title].filter(Boolean).join(" — ");
  const facts = sanitizeCleanRoomFacts(item.structured_facts);
  const factsSummary = Object.keys(facts).length > 0
    ? `Structured facts: ${JSON.stringify(facts)}`
    : "";
  return {
    citation,
    chunk: {
      content: [header, item.body || item.excerpt, factsSummary].filter(Boolean).join("\n"),
      docId: `oem-pack:${item.docId}@${pdfSha256}:${extractionSha256}`,
      manufacturer: item.manufacturer,
      modelNumber: item.series,
      sourceUrl: citation.url,
      sourcePage: parsePositiveIntPage(item.pdfPage),
      pageLabel: item.printedPage || item.pdfPage,
      chunkIndex: null,
      title: citation.title,
      rank: item.rank,
      verified: true,
    },
  };
}
