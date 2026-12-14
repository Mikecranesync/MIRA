/**
 * Shared canonical equipment identity matching and clean-room structured fact
 * sanitization for BOTH MIRA Hub technician lookup (`oem-pack-lookup.ts`) and
 * FactoryLM Partner API v1 (`partner-api/catalog.ts`).
 *
 * Keeps both retrieval surfaces unified on ONE canonical OEM catalog without
 * duplicating alias tables, model-isolation guards, or clean-room filters.
 */

export const MIN_SUBSTRING_MATCH_LENGTH = 3;

export const MAX_FACTS_DEPTH = 4;
export const MAX_FACTS_KEYS = 40;
export const MAX_FACTS_KEY_LENGTH = 64;
export const MAX_FACTS_LIST_LENGTH = 25;
export const MAX_FACTS_STRING_LENGTH = 200;

export const FORBIDDEN_PROSE_KEYS: ReadonlySet<string> = new Set([
  // Verbatim OEM prose / text fields
  "body",
  "excerpt",
  "verbatim_excerpt",
  "raw_text",
  "prose",
  "source_excerpt",
  "target_excerpt",
  "raw_body",
  "full_text",
  // Local host filesystem / source path fields
  "source_file",
  "file_path",
  "pdf_path",
  "local_path",
  "source_path",
  "host_path",
  "disk_path",
  "absolute_path",
]);

const FORBIDDEN_PROSE_COMPACT_KEYS: ReadonlySet<string> = new Set(
  [...FORBIDDEN_PROSE_KEYS].map((key) => key.replaceAll("_", "")),
);

const PROTO_POLLUTION_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
  "hasownproperty",
]);

/** Matches Unix/Colab/Windows/URI host filesystem paths that must never leak externally. */
const HOST_PATH_RE =
  /(?:^|[\s"'(=:\[{])(?:\/(?:Users|home|tmp|private|var|opt|etc|root|Volumes|content\/drive)\/|[A-Za-z]:[/\\]|file:\/\/)/i;

export interface ManufacturerAliasGroup {
  readonly canonical: string;
  readonly aliases: readonly string[];
  /**
   * Unambiguous sub-brand/product-line tokens that belong exclusively to this
   * vendor and may appear in `series` even when `manufacturer` is blank or
   * unrecognized. Never used to override a conflicting known manufacturer.
   */
  readonly seriesBrandTokens?: readonly string[];
}

/**
 * Canonical OEM vendor alias groups.
 * Note: Yaskawa and Omron are explicitly kept in separate, non-overlapping groups.
 */
export const MANUFACTURER_ALIAS_GROUPS: readonly ManufacturerAliasGroup[] = [
  {
    canonical: "Rockwell Automation",
    aliases: ["rockwell automation", "rockwell", "allen-bradley", "allen bradley"],
    seriesBrandTokens: ["allen-bradley", "allen bradley"],
  },
  {
    canonical: "Schneider Electric",
    aliases: ["schneider electric", "schneider", "altivar"],
    seriesBrandTokens: ["altivar"],
  },
  {
    canonical: "AutomationDirect",
    aliases: ["automationdirect", "automation direct", "durapulse"],
    seriesBrandTokens: ["durapulse"],
  },
  {
    canonical: "Magnetek",
    aliases: ["magnetek", "columbus mckinnon"],
    seriesBrandTokens: ["magnetek", "columbus mckinnon"],
  },
  {
    canonical: "Siemens",
    aliases: ["siemens", "sinamics", "simatic"],
    seriesBrandTokens: ["sinamics", "simatic"],
  },
  {
    canonical: "ABB",
    aliases: ["abb", "baldor", "baldor-reliance", "baldor reliance"],
    seriesBrandTokens: ["baldor"],
  },
  {
    canonical: "Emerson",
    aliases: ["emerson", "ge fanuc", "ge-fanuc", "pacsystems"],
    seriesBrandTokens: ["ge fanuc", "ge-fanuc", "pacsystems"],
  },
  {
    canonical: "Danfoss",
    aliases: ["danfoss", "vacon"],
    seriesBrandTokens: ["danfoss", "vacon"],
  },
  {
    canonical: "Eaton",
    aliases: ["eaton", "cutler-hammer", "cutler hammer", "moeller"],
    seriesBrandTokens: ["cutler-hammer", "cutler hammer", "moeller"],
  },
  {
    canonical: "Demag",
    aliases: ["demag", "konecranes"],
    seriesBrandTokens: ["demag", "konecranes"],
  },
  {
    canonical: "Mitsubishi Electric",
    aliases: ["mitsubishi electric", "mitsubishi"],
  },
  {
    canonical: "Fuji Electric",
    aliases: ["fuji electric", "fuji"],
  },
  {
    canonical: "WAGO",
    aliases: ["wago"],
  },
  {
    canonical: "Interroll",
    aliases: ["interroll"],
  },
  {
    canonical: "Yaskawa",
    aliases: ["yaskawa", "yaskawa electric", "yaskawa electric corporation"],
  },
  {
    canonical: "Omron",
    aliases: ["omron", "omron automation", "omron electronics"],
  },
  {
    canonical: "SEW-Eurodrive",
    aliases: ["sew-eurodrive", "sew eurodrive"],
  },
  {
    canonical: "Bosch Rexroth",
    aliases: ["bosch rexroth", "rexroth"],
  },
  {
    canonical: "Delta Electronics",
    aliases: ["delta electronics", "delta"],
  },
  {
    canonical: "Lenze",
    aliases: ["lenze"],
  },
  {
    canonical: "Pilz",
    aliases: ["pilz"],
  },
];

export interface ManufacturerSqlFilter {
  valid: boolean;
  canonical: string | null;
  exact: string[];
  likePatterns: string[];
  seriesBrandPatterns: string[];
}

export interface SeriesRange {
  prefixes: string[];
  min: number;
  max: number;
}

export interface SeriesRangeSpan {
  raw: string;
  start: number;
  end: number;
  range: SeriesRange;
}

export interface SeriesSqlFilter {
  valid: boolean;
  exactCompact: string[];
  compactPatterns: string[];
  spacedPatterns: string[];
  rangePatterns: string[];
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function alnumCompact(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function collapseSpaces(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function separatorSpaced(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[-_/\s]+/g, " ")
    .trim();
}

/** Escape `%`, `_`, and `\` for PostgreSQL `LIKE ... ESCAPE '\'`. */
export function escapeLike(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

/** True iff `raw` contains at least one alphanumeric token (fails closed on empty/wildcard-only input). */
export function hasMeaningfulToken(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  return /[a-z0-9]/i.test(raw);
}

function findManufacturerGroup(raw: string): ManufacturerAliasGroup | null {
  const norm = collapseSpaces(raw);
  const spaced = separatorSpaced(raw);
  const compact = alnumCompact(raw);
  if (!compact) return null;

  // Pass 1: exact match on normalized, separator-spaced, or compact form.
  for (const group of MANUFACTURER_ALIAS_GROUPS) {
    for (const alias of group.aliases) {
      if (
        norm === alias ||
        spaced === separatorSpaced(alias) ||
        compact === alnumCompact(alias)
      ) {
        return group;
      }
    }
  }

  // Pass 2: whole-word boundary match of a >= 3-char alias inside a longer label
  // (e.g. "Rockwell Automation, Inc." or "Baldor Electric Co.").
  if (compact.length >= MIN_SUBSTRING_MATCH_LENGTH) {
    for (const group of MANUFACTURER_ALIAS_GROUPS) {
      for (const alias of group.aliases) {
        if (alnumCompact(alias).length < MIN_SUBSTRING_MATCH_LENGTH) continue;
        const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(alias)}(?:$|[^a-z0-9])`, "i");
        if (re.test(norm)) return group;
      }
    }
  }

  return null;
}

/**
 * Expand a manufacturer string into all canonical lowercase aliases in its
 * vendor group. Returns `[]` on empty or wildcard/punctuation-only input.
 */
export function expandManufacturerAliases(raw: string | null | undefined): string[] {
  if (!hasMeaningfulToken(raw)) return [];
  const norm = collapseSpaces(raw!);
  const group = findManufacturerGroup(norm);
  if (!group) return [norm];

  const out = new Set<string>(group.aliases);
  out.add(norm);
  return [...out];
}

/**
 * Build a parameterized, wildcard-escaped SQL filter specification for
 * manufacturer matching. Substring `LIKE` patterns strictly require
 * alphanumeric length >= 3; empty or wildcard-only inputs fail closed.
 */
export function buildManufacturerSqlFilter(
  raw: string | null | undefined,
): ManufacturerSqlFilter {
  if (!hasMeaningfulToken(raw)) {
    return {
      valid: false,
      canonical: null,
      exact: [],
      likePatterns: [],
      seriesBrandPatterns: [],
    };
  }

  const norm = collapseSpaces(raw!);
  const group = findManufacturerGroup(norm);
  const exact = expandManufacturerAliases(norm);

  // Dedupe redundant superset substring needles while preserving distinct spellings
  // (e.g. keep "rockwell", "allen-bradley", "allen bradley"; drop "rockwell automation"
  // since "%rockwell%" already covers it).
  const eligibleNeedles = exact.filter(
    (term) =>
      term.length >= MIN_SUBSTRING_MATCH_LENGTH &&
      alnumCompact(term).length >= MIN_SUBSTRING_MATCH_LENGTH,
  );
  const minimalNeedles = eligibleNeedles.filter(
    (needle) =>
      !eligibleNeedles.some((other) => other !== needle && needle.includes(other)),
  );
  const likePatterns = minimalNeedles.map((needle) => `%${escapeLike(needle)}%`);

  const seriesBrandPatterns = (group?.seriesBrandTokens ?? [])
    .filter(
      (tok) =>
        tok.length >= MIN_SUBSTRING_MATCH_LENGTH &&
        alnumCompact(tok).length >= MIN_SUBSTRING_MATCH_LENGTH,
    )
    .map((tok) => `%${escapeLike(tok)}%`);

  return {
    valid: true,
    canonical: group?.canonical ?? raw!.trim(),
    exact,
    likePatterns,
    seriesBrandPatterns,
  };
}

/** True iff `candidate` belongs to the same canonical OEM vendor group as `query`. */
export function matchesManufacturer(
  candidate: string | null | undefined,
  query: string | null | undefined,
): boolean {
  if (!hasMeaningfulToken(candidate) || !hasMeaningfulToken(query)) return false;
  const candNorm = collapseSpaces(candidate!);
  const queryAliases = expandManufacturerAliases(query!);
  if (queryAliases.length === 0) return false;

  const candGroup = findManufacturerGroup(candNorm);
  const queryGroup = findManufacturerGroup(collapseSpaces(query!));
  if (candGroup && queryGroup) {
    return candGroup.canonical === queryGroup.canonical;
  }

  for (const alias of queryAliases) {
    if (candNorm === alias || separatorSpaced(candNorm) === separatorSpaced(alias)) {
      return true;
    }
    if (alnumCompact(alias).length >= MIN_SUBSTRING_MATCH_LENGTH) {
      const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(alias)}(?:$|[^a-z0-9])`, "i");
      if (re.test(candNorm)) return true;
    }
  }
  return false;
}

/**
 * Determine whether an equipment row (carrying item + manifest manufacturer and
 * series) belongs to `requestedManufacturer`.
 *
 * Checks `itemManufacturer` and `manifestManufacturer` first. Only falls back
 * to unambiguous sub-brand tokens in `series` when BOTH manufacturer fields are
 * blank or unrecognized — NEVER letting a series string (e.g. "A1000 Delta-Wye
 * Starter") override a conflicting known manufacturer (e.g. "Yaskawa").
 */
export function matchesEquipmentManufacturer(
  itemManufacturer: string | null | undefined,
  manifestManufacturer: string | null | undefined,
  series: string | null | undefined,
  requestedManufacturer: string | null | undefined,
): boolean {
  if (!hasMeaningfulToken(requestedManufacturer)) return false;

  const explicit = [itemManufacturer, manifestManufacturer].filter((m): m is string =>
    hasMeaningfulToken(m),
  );

  for (const mfg of explicit) {
    if (matchesManufacturer(mfg, requestedManufacturer)) return true;
  }

  // If any explicit manufacturer resolves to a known OEM group, it conflicted above:
  // refuse immediately rather than letting `series` override vendor identity.
  for (const mfg of explicit) {
    if (findManufacturerGroup(mfg) !== null) return false;
  }

  // Blank or unrecognized manufacturer only: allow unambiguous vendor sub-brand
  // tokens in `series` (e.g. GE / blank + "PACSystems RX3i" -> Emerson).
  if (!hasMeaningfulToken(series)) return false;
  const requestedGroup = findManufacturerGroup(requestedManufacturer!);
  if (!requestedGroup?.seriesBrandTokens?.length) return false;

  const seriesNorm = collapseSpaces(series!);
  return requestedGroup.seriesBrandTokens.some((token) => {
    if (alnumCompact(token).length < MIN_SUBSTRING_MATCH_LENGTH) return false;
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(token)}(?:$|[^a-z0-9])`, "i");
    return re.test(seriesNorm);
  });
}

// Leading vendor/product-line words that add vendor context without changing the
// underlying model identity when stripped for comparison.
const LEADING_BRAND_PATTERNS: readonly RegExp[] = [
  /^(?:rockwell\s+automation|rockwell|allen[\s-]+bradley)\s+/i,
  /^(?:schneider\s+electric|schneider)\s+/i,
  /^(?:automation\s*direct|durapulse)\s+/i,
  /^(?:magnetek|columbus\s+mckinnon)\s+/i,
  /^(?:siemens|sinamics|simatic)[\s-]+/i,
  /^(?:abb|baldor(?:[\s-]+reliance)?)\s+/i,
  /^(?:emerson|ge[\s-]+fanuc|pacsystems)\s+/i,
  /^(?:danfoss|vacon|vlt(?:\s+automationdrive|\s+micro\s+drive|\s+midi\s+drive)?)\s+/i,
  /^(?:eaton|cutler[\s-]+hammer|moeller)\s+/i,
  /^(?:demag|konecranes)\s+/i,
  /^(?:mitsubishi(?:\s+electric)?|fuji(?:\s+electric)?|wago|interroll|yaskawa|omron)\s+/i,
];

const BARE_BRAND_EXACT: ReadonlySet<string> = new Set([
  ...MANUFACTURER_ALIAS_GROUPS.flatMap((g) => [
    collapseSpaces(g.canonical),
    ...g.aliases,
    ...(g.seriesBrandTokens ?? []),
  ]),
  "vlt",
  "automationdrive",
  "vlt automationdrive",
  "vlt micro drive",
  "vlt midi drive",
  "powerflex",
  "impulse",
  "multicontrol",
]);

const GENERIC_SERIES_WORDS: ReadonlySet<string> = new Set([
  "series",
  "mini",
  "micro",
  "drive",
  "drives",
  "vfd",
  "plc",
  "hmi",
  "motor",
  "starter",
  "softstarter",
  "controller",
  "control",
  "unit",
  "units",
  "panel",
  "panels",
  "module",
  "machine",
  "process",
  "lift",
  "easy",
  "solar",
  "plus",
  "manual",
  "guide",
  "full",
  "pro",
  "pn",
  "dp",
  "ac",
  "dc",
  "ai",
  "bi",
  "ci",
  "standard",
  "compact",
  "comfort",
  "basic",
  "advanced",
]);

function stripLeadingBrands(text: string): string {
  let current = text.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of LEADING_BRAND_PATTERNS) {
      const next = current.replace(pattern, "").trim();
      if (next && next !== current) {
        current = next;
        changed = true;
      }
    }
  }
  return current;
}

/**
 * True when `raw` is too short (`< 3` alnum chars), a bare manufacturer/brand
 * label ("SINAMICS", "Rockwell", "DURApulse"), or composed purely of generic
 * non-identifying words ("Series", "Mini", "Drive", "Control Unit").
 */
export function isBareBrandOrGenericSeries(raw: string): boolean {
  const norm = collapseSpaces(raw);
  const spaced = separatorSpaced(raw);
  const compact = alnumCompact(raw);
  if (compact.length < MIN_SUBSTRING_MATCH_LENGTH) return true;
  if (BARE_BRAND_EXACT.has(norm) || BARE_BRAND_EXACT.has(spaced)) return true;

  // Check if stripping leading brand tokens leaves nothing behind.
  const sentinel = "__model_sentinel__";
  if (stripLeadingBrands(`${norm} ${sentinel}`) === sentinel) return true;

  const words = spaced.split(" ").filter(Boolean);
  if (words.length > 0 && words.every((w) => GENERIC_SERIES_WORDS.has(w))) {
    return true;
  }
  return false;
}

/**
 * Normalize series/model presentation variants (brand shorthands, hyphen/underscore
 * spacing, control-unit phrasing) without collapsing distinct equipment models.
 */
export function normalizeSeriesText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    // PowerFlex / PF family
    .replace(/\b(?:power[ \t_-]*flex|pf)[ \t_-]*(\d{1,4}[a-z]?)(?=$|[^a-z0-9])/gi, "pf$1")
    // Schneider Altivar / ATV family (e.g. "Altivar-ATV320", "Altivar Machine ATV320", "Altivar 320")
    .replace(
      /\baltivar(?:[ \t_-]+(?:machine|process|lift|easy|solar|plus))?[ \t_-]+(?:atv[ \t_-]*)?(\d{2,4}[a-z]?)(?=$|[^a-z0-9])/gi,
      "atv$1",
    )
    .replace(/\batv[ \t_-]+(\d{2,4}[a-z]?)(?=$|[^a-z0-9])/gi, "atv$1")
    // AutomationDirect GS / Danfoss FC / ABB ACS
    .replace(/\b(gs)[ \t_-]+(\d{1,2}[a-z]?)(?=$|[^a-z0-9])/gi, "$1$2")
    .replace(/\b(gs\d{1,2}[a-z]?)[ \t]*-[ \t]*(?=[a-z0-9]*\d)/gi, "$1-")
    .replace(/\b(fc)[ \t_-]+(\d{2,4}[a-z]?)(?=$|[^a-z0-9])/gi, "$1$2")
    .replace(/\b(acs)[ \t_-]+(\d{3,4}[a-z]?)(?=$|[^a-z0-9])/gi, "$1$2")
    // Siemens SINAMICS / SIMATIC hyphenated family & G120 control unit variants
    // (e.g. SINAMICS-G120C, SINAMICS-G120-CU240, G120 Control Units CU240E-2, CU240E_2, CU240E 2)
    .replace(/\b(siemens|sinamics|simatic)[ \t_-]+(?=[a-z0-9])/gi, "$1 ")
    .replace(/\b(g120)[ \t_-]+(?:control[ \t_-]+units?[ \t_-]+)?(?=cu\d{2,4})/gi, "$1 ")
    .replace(/\b(cu\d{2,4}[a-z]?)[ \t_-]+(\d+[a-z]?)(?=$|[^a-z0-9])/gi, "$1-$2")
    // Normalize underscores to spaces outside explicit hyphenated model suffixes
    .replace(/_+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const RANGE_ELLIPSIS_OR_TO_RE =
  /\b([a-z]{2,8})(?:\(([a-z]{1,3})\))?[ \t_-]*(\d{1,5})[ \t]*(?:\.{2,3}|\u2026|[ \t]+to[ \t]+)[ \t]*(\d{1,5})\b/gi;

const RANGE_PAREN_DASH_RE =
  /\b([a-z]{2,8})\(([a-z]{1,3})\)[ \t_-]*(\d{1,5})[ \t]*[\u2013\u2014-][ \t]*(\d{1,5})\b/gi;

/**
 * Extract all strict range-bounded series spans (such as `PST(B)30...1050`,
 * `PST(B)30…1050`, `PST(B)30-1050`, or `PSE18...370`) with their exact source
 * offsets. Plain hyphenated catalog numbers like `GS10-20` or `drive 10-20`
 * are NEVER treated as ranges.
 */
export function extractSeriesRangeSpans(raw: string): SeriesRangeSpan[] {
  const spans: SeriesRangeSpan[] = [];
  const collect = (re: RegExp) => {
    for (const match of raw.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (spans.some((s) => start < s.end && end > s.start)) continue;
      const base = match[1].toLowerCase();
      const opt = match[2]?.toLowerCase() ?? "";
      const min = Number.parseInt(match[3], 10);
      const max = Number.parseInt(match[4], 10);
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) {
        continue;
      }
      const prefixes = opt ? [base, `${base}${opt}`] : [base];
      spans.push({
        raw: match[0],
        start,
        end,
        range: { prefixes, min, max },
      });
    }
  };
  collect(RANGE_ELLIPSIS_OR_TO_RE);
  collect(RANGE_PAREN_DASH_RE);
  return spans.sort((a, b) => a.start - b.start);
}

/**
 * Parse a range-bounded series specification such as `PST(B)30...1050`,
 * `PST(B)30…1050`, `PST(B)30-1050`, or `PSE18...370`.
 */
export function parseSeriesRange(raw: string): SeriesRange | null {
  return extractSeriesRangeSpans(raw)[0]?.range ?? null;
}

function parseConcretePrefixNumber(
  raw: string,
): { prefix: string; value: number } | null {
  const stripped = stripLeadingBrands(
    raw
      .trim()
      .toLowerCase()
      .replace(/[\u2013\u2014]/g, "-")
      .replace(/\(([a-z]{1,3})\)/gi, "$1"),
  );
  const match = /^([a-z]{2,10})[ \t_-]*(\d{1,5})$/i.exec(stripped);
  if (!match) return null;
  const value = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(value)) return null;
  return { prefix: match[1].toLowerCase(), value };
}

function parseFamilyStemOnly(raw: string): string[] {
  const stripped = stripLeadingBrands(raw.trim().toLowerCase());
  const parenMatch = /^([a-z]{2,8})\(([a-z]{1,3})\)$/.exec(stripped);
  if (parenMatch) return [parenMatch[1], `${parenMatch[1]}${parenMatch[2]}`];
  const plainMatch = /^([a-z]{2,10})$/.exec(stripped);
  if (plainMatch) return [plainMatch[1]];
  return [];
}

function matchesRangeSpec(range: SeriesRange, otherRaw: string): boolean {
  const otherRange = parseSeriesRange(otherRaw);
  if (otherRange) {
    const samePrefixes =
      range.prefixes.some((p) => otherRange.prefixes.includes(p));
    return samePrefixes && range.min === otherRange.min && range.max === otherRange.max;
  }

  const concrete = parseConcretePrefixNumber(otherRaw);
  if (concrete) {
    return (
      range.prefixes.includes(concrete.prefix) &&
      concrete.value >= range.min &&
      concrete.value <= range.max
    );
  }

  // Family-only query such as "PSTB" or "PST(B)" matches "PST(B)30...1050".
  const stems = parseFamilyStemOnly(otherRaw);
  if (stems.length > 0) {
    return stems.some((stem) => range.prefixes.includes(stem));
  }

  return false;
}

/**
 * Expand slash-separated series variants such as `MultiControl AI/BI` into
 * normalized full and per-alternative forms, and spaced slash lists such as
 * `G120 Control Units CU240B-2 / CU240E-2` into individual covered variants.
 */
export function expandSlashSeriesVariants(raw: string): string[] {
  const norm = normalizeSeriesText(raw);
  if (!norm) return [];

  const variants = new Set<string>();
  const addForm = (form: string) => {
    const cleaned = form.replace(/\s+/g, " ").trim();
    if (!cleaned) return;
    variants.add(cleaned);
    const stripped = stripLeadingBrands(cleaned);
    if (stripped) variants.add(stripped);
  };

  // Full collapsed form (slashes/hyphens between plain words normalized to spaces,
  // preserving model-code hyphens like cu240e-2 or gs10-21p0).
  const fullSlashSpace = norm.replace(/\s*\/\s*/g, " ").replace(/\s+/g, " ").trim();
  addForm(fullSlashSpace);

  // Also normalize word-word hyphens (e.g. "MultiControl-AI-BI" or "MultiControl AI-BI")
  // when neither side has digits, so "MultiControl AI-BI" aligns with "MultiControl AI/BI".
  const alphaHyphenSpace = fullSlashSpace.replace(/\b([a-z]{2,})-([a-z]{2,})\b/g, "$1 $2");
  addForm(alphaHyphenSpace);

  if (norm.includes("/")) {
    // Case 1: spaced slash listing sibling models ("G120 CU240B-2 / CU240E-2")
    if (/\s+\/\s+/.test(norm)) {
      const parts = norm.split(/\s+\/\s+/).map((p) => p.trim()).filter(Boolean);
      const prefix = parts[0]?.replace(/\s+\S+$/, "").trim() ?? "";
      for (const part of parts) {
        addForm(part);
        if (prefix && !part.includes(" ")) {
          addForm(`${prefix} ${part}`);
        }
      }
    } else {
      // Case 2: inline slash token ("MultiControl AI/BI" -> "multicontrol ai", "multicontrol bi")
      const tokens = norm.split(" ");
      const slashIndex = tokens.findIndex((t) => t.includes("/"));
      if (slashIndex >= 0) {
        const alts = tokens[slashIndex].split("/").map((a) => a.trim()).filter(Boolean);
        for (const alt of alts) {
          const replaced = [...tokens];
          replaced[slashIndex] = alt;
          addForm(replaced.join(" "));
        }
      }
    }
  }

  return [...variants];
}

function isBoundedSubphrase(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  if (alnumCompact(needle).length < MIN_SUBSTRING_MATCH_LENGTH) return false;
  if (isBareBrandOrGenericSeries(needle)) return false;
  if (haystack === needle) return true;

  // Bare G120 must never match G120 CU240B-2 / G120 CU240E-2 (preserve model isolation).
  const separateCuGuard =
    needle === "g120" ? "(?![ \\t]+(?:control[ \\t]+units?[ \\t]+)?cu[0-9])" : "";
  const escapedNeedle = escapeRegex(needle).replace(/\\ /g, "[ \\t]+");
  const re = new RegExp(
    `(?:^|[^a-z0-9-])${escapedNeedle}(?![ \\t]*[-_][ \\t]*[a-z0-9])${separateCuGuard}(?=$|[^a-z0-9-])`,
    "i",
  );
  return re.test(haystack);
}

/**
 * Determine whether `candidate` (a stored OEM pack `series`) matches the
 * technician/partner `query` series without ever silently substituting a
 * different equipment model.
 */
export function matchesSeriesModel(
  candidate: string | null | undefined,
  query: string | null | undefined,
): boolean {
  if (!hasMeaningfulToken(candidate) || !hasMeaningfulToken(query)) return false;
  const candRaw = candidate!.trim();
  const queryRaw = query!.trim();

  // Fail closed on bare vendor/brand labels, generic words ("Series", "Mini"),
  // or < 3-char tokens ("4", "AI", "PN", "G+") that do not identify a model.
  if (isBareBrandOrGenericSeries(queryRaw)) return false;

  // 1. Range-bound matching (e.g. "PST(B)30...1050" <-> "PSTB142", "PST 30", "PST(B)30-1050").
  const candRange = parseSeriesRange(candRaw);
  const queryRange = parseSeriesRange(queryRaw);
  if (candRange && matchesRangeSpec(candRange, queryRaw)) return true;
  if (queryRange && matchesRangeSpec(queryRange, candRaw)) return true;
  // If EITHER side is a range spec and range matching rejected it, fail closed
  // (never let substring matching admit an out-of-range model like PSTB2000).
  if (candRange || queryRange) return false;

  // 2. Normalized & slash-expanded variant matching.
  const candVariants = expandSlashSeriesVariants(candRaw);
  const queryVariants = expandSlashSeriesVariants(queryRaw);

  for (const cv of candVariants) {
    for (const qv of queryVariants) {
      if (cv === qv) return true;
    }
  }

  // 3. Bounded model-subphrase matching when the candidate includes extra
  // leading context (e.g. "SINAMICS G120 CU240E-2" matched by "CU240E-2", or
  // "IMPULSE G+ Mini" matched by "G+ Mini"). Guarded so base models never
  // absorb hyphenated catalog variants (GS10 !-> GS10-21P0), control-unit
  // siblings (G120 !-> G120 CU240B-2), or bare brands/short tokens.
  for (const cv of candVariants) {
    for (const qv of queryVariants) {
      if (isBoundedSubphrase(cv, qv)) return true;
    }
  }

  // 4. Reverse control-unit allowance: when query specifies "G120 CU240E-2" or
  // "G120 CU240" and candidate stores only the exact control unit ("CU240E-2" /
  // "CU240"), match ONLY if the candidate itself is a specific control-unit token
  // (not bare "G120").
  for (const cv of candVariants) {
    if (/^cu\d{2,4}(?:[a-z]?-\d+[a-z]?)?$/i.test(cv)) {
      for (const qv of queryVariants) {
        if (isBoundedSubphrase(qv, cv)) return true;
      }
    }
  }

  return false;
}

/**
 * Build parameterized, wildcard-escaped SQL candidate patterns for `series`
 * filtering. Intended to pair with `matchesSeriesModel` post-SQL verification
 * so recall covers punctuation/range/alias variants while precision never
 * substitutes a wrong equipment model.
 */
export function buildSeriesSqlFilter(
  raw: string | null | undefined,
): SeriesSqlFilter {
  if (!hasMeaningfulToken(raw) || isBareBrandOrGenericSeries(raw!)) {
    return {
      valid: false,
      exactCompact: [],
      compactPatterns: [],
      spacedPatterns: [],
      rangePatterns: [],
    };
  }

  const trimmed = raw!.trim();
  const exactCompactSet = new Set<string>();
  const compactPatternSet = new Set<string>();
  const spacedPatternSet = new Set<string>();
  const rangePatternSet = new Set<string>();

  const addCompact = (value: string) => {
    const c = alnumCompact(value);
    if (!c) return;
    exactCompactSet.add(c);
    if (c.length >= MIN_SUBSTRING_MATCH_LENGTH) {
      compactPatternSet.add(`%${escapeLike(c)}%`);
    }
  };

  const addSpaced = (value: string) => {
    const tokens = separatorSpaced(value)
      .split(" ")
      .filter((t) => hasMeaningfulToken(t));
    if (tokens.length === 0) return;
    const joined = tokens.join(" ");
    if (alnumCompact(joined).length >= MIN_SUBSTRING_MATCH_LENGTH) {
      spacedPatternSet.add(`%${tokens.map((t) => escapeLike(t)).join("%")}%`);
    }
  };

  addCompact(trimmed);
  addSpaced(trimmed);

  const variants = expandSlashSeriesVariants(trimmed);
  for (const variant of variants) {
    addCompact(variant);
    addSpaced(variant);

    // Emit family-alias compact equivalents so "PF4" recalls "PowerFlex 4"
    // and "Altivar-ATV320" / "ATV320" recalls "Altivar 320".
    const pfMatch = /^pf(\d{1,4}[a-z]?)$/i.exec(variant);
    if (pfMatch) {
      addCompact(`powerflex${pfMatch[1]}`);
    }
    const atvMatch = /^atv(\d{2,4}[a-z]?)$/i.exec(variant);
    if (atvMatch) {
      addCompact(`altivar${atvMatch[1]}`);
      spacedPatternSet.add(`%altivar%${escapeLike(atvMatch[1])}%`);
    }

    // Reverse control-unit SQL recall (P2-3): "G120 CU240E-2" / "G120 CU240" must
    // recall bare "CU240E-2" / "CU240" and "G120 Control Units CU240B-2 / CU240E-2" rows.
    const cuMatch = /\b(cu\d{2,4}(?:[a-z]?-\d+[a-z]?)?)\b/i.exec(variant);
    if (cuMatch) {
      addCompact(cuMatch[1]);
      addSpaced(cuMatch[1]);
    }
  }

  // Range recall: if input is a range ("PST(B)30...1050") or a concrete
  // prefix+number ("PSTB142", "PST 30", "PSE142"), emit prefix range patterns
  // so range-bounded DB rows are recalled by SQL and verified by `matchesSeriesModel`.
  const parsedRange = parseSeriesRange(trimmed);
  if (parsedRange) {
    for (const prefix of parsedRange.prefixes) {
      if (prefix.length >= MIN_SUBSTRING_MATCH_LENGTH) {
        rangePatternSet.add(`%${escapeLike(prefix)}%`);
      }
    }
  } else {
    const concrete = parseConcretePrefixNumber(trimmed);
    if (concrete && concrete.prefix.length >= MIN_SUBSTRING_MATCH_LENGTH) {
      // Base stem handles optional parenthetical letter, e.g. "pstb" -> "pst"
      // so "PSTB142" recalls "PST(B)30...1050" and "PST(B)30…1050".
      const stems = new Set<string>([concrete.prefix]);
      if (concrete.prefix.length >= MIN_SUBSTRING_MATCH_LENGTH + 1) {
        stems.add(concrete.prefix.slice(0, -1));
      }
      for (const stem of stems) {
        if (stem.length >= MIN_SUBSTRING_MATCH_LENGTH) {
          const esc = escapeLike(stem);
          rangePatternSet.add(`%${esc}%...%`);
          rangePatternSet.add(`%${esc}%\u2026%`);
          rangePatternSet.add(`%${esc}(%`);
        }
      }
    }
  }

  return {
    valid: true,
    exactCompact: [...exactCompactSet],
    compactPatterns: [...compactPatternSet],
    spacedPatterns: [...spacedPatternSet],
    rangePatterns: [...rangePatternSet],
  };
}

function stripNul(text: string): string {
  return text.replaceAll("\u0000", "");
}

function normalizeFactKey(key: string): string {
  return stripNul(key)
    .trim()
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function isForbiddenFactKey(key: string): boolean {
  const cleaned = stripNul(key).trim();
  if (!cleaned || cleaned.length > MAX_FACTS_KEY_LENGTH) return true;
  const lowerCleaned = cleaned.toLowerCase();
  if (PROTO_POLLUTION_KEYS.has(lowerCleaned)) return true;
  const normalized = normalizeFactKey(cleaned);
  if (!normalized || PROTO_POLLUTION_KEYS.has(normalized)) return true;
  if (FORBIDDEN_PROSE_KEYS.has(normalized)) return true;
  return FORBIDDEN_PROSE_COMPACT_KEYS.has(normalized.replaceAll("_", ""));
}

function containsHostPath(value: string): boolean {
  return HOST_PATH_RE.test(value);
}

function sanitizeFactValue(value: unknown, depth: number): unknown {
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const normalized = stripNul(value).replace(/\s+/g, " ").trim();
    if (containsHostPath(normalized)) return undefined;
    return normalized.length > MAX_FACTS_STRING_LENGTH
      ? normalized.slice(0, MAX_FACTS_STRING_LENGTH)
      : normalized;
  }
  if (depth >= MAX_FACTS_DEPTH) return undefined;

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (out.length >= MAX_FACTS_LIST_LENGTH) break;
      const sanitized = sanitizeFactValue(item, depth + 1);
      if (sanitized !== undefined) out.push(sanitized);
    }
    return out;
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_FACTS_KEYS) break;
      if (isForbiddenFactKey(k)) continue;
      const sanitized = sanitizeFactValue(v, depth + 1);
      if (sanitized !== undefined) {
        Object.defineProperty(out, stripNul(k).trim(), {
          value: sanitized,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        count += 1;
      }
    }
    return out;
  }

  return undefined;
}

/**
 * Clean-room sanitizer for `structured_facts` JSONB payloads.
 * Strips forbidden prose & local-path keys (`body`, `excerpt`,
 * `verbatim_excerpt`, `raw_text`, `prose`, `source_file`, `file_path`, etc.)
 * across all separator/casing variants recursively, drops string values
 * containing host filesystem paths, strips NUL bytes, and enforces strict caps
 * on string, object, list, and nesting lengths.
 */
export function sanitizeCleanRoomFacts(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined) return {};
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = stripNul(raw).trim();
    if (!trimmed) return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const sanitized = sanitizeFactValue(parsed, 0);
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return {};
  }
  return sanitized as Record<string, unknown>;
}
