/**
 * Quickstart retrieval quality guards, multi-source merging, and full OEM
 * manual-title citation resolution.
 *
 * Addresses the sequential early-stop bug observed on staging (`Magnetek` ->
 * "i have BE1 on a crane hoist" stopping after 1 loosely matched Flex-6EX2
 * radio-pendant chunk) and the missing manual-title citation display bug.
 *
 * Pure helpers (no I/O) reusing existing MIRA extractors and citation keys.
 */

import { extractFaultCodes, type ManualChunk } from "@/lib/manual-rag";
import { codeSpellings, codeTokenMatcher, expandIndustrialQuery } from "@/lib/notebook-query";
import { citationSourceKey } from "@/capabilities/citation-source-key";
import { extractEquipmentModelHints, type OemPackCitation } from "@/capabilities/oem-pack-lookup";

/** Chunks below this BM25 ts_rank_cd are weak/loose OR matches that must not short-circuit structured OEM lookup. */
export const WEAK_QUICKSTART_RANK = 0.05;

/** Electrical/mechanical unit tokens and ordinals that look alphanumeric but are NOT fault codes. */
const UNIT_OR_ORDINAL_RE =
  /^(?:\d+(?:st|nd|rd|th|v|vac|vdc|a|ma|hz|kw|hp|rpm|psi|bar|mm|cm|in|ft|m|s|ms|min|hr|ph|c|f)|v\d{2,3}|ac\d+|dc\d+)$/i;

/** Common query words ignored when measuring lexical overlap between query and chunk. */
const OVERLAP_STOPWORDS = new Set([
  "a", "an", "and", "are", "at", "be", "by", "can", "code", "do", "does", "drive",
  "error", "fault", "fix", "for", "from", "get", "getting", "got", "has", "have",
  "help", "how", "i", "in", "is", "it", "its", "mean", "meaning", "means", "my",
  "of", "on", "or", "please", "reset", "see", "show", "showing", "shows", "that",
  "the", "this", "to", "trip", "tripped", "tripping", "unit", "vfd", "was", "what",
  "whats", "when", "where", "why", "with", "won", "wont",
]);

/** Explicit alphanumeric fault/alarm/parameter codes such as BE1, BE0-2, F004, F30011, E01, OC1, AL14, F4, PGO-1-H. */
const ALPHANUMERIC_FAULT_RE =
  /\b(?:BE\d+(?:-\d+)?|ER-\d+|PGO-(?:\d+|X)-[HS]|OFA\d+|F\d{2}-\d{2}|[A-Za-z]{1,3}\d{1,5}(?:\.\d{1,3})?)\b/g;

/** True when a token contains both ASCII letters and digits (excludes letter-only words like "EF"). */
function isAlphanumericCode(token: string): boolean {
  return /[A-Za-z]/.test(token) && /\d/.test(token);
}

/**
 * Extract explicit alphanumeric fault/alarm code tokens from a technician query
 * while excluding equipment model tokens (GS10, PF525, G120, ATV320, etc.) and
 * electrical/mechanical units (480V, 60Hz, 10HP).
 */
export function extractQuickstartAlphanumericCodes(query: string): string[] {
  const q = query.trim();
  if (!q) return [];

  // Normalize known equipment model identities so tokens like GS10, PF525,
  // CU240E-2, or G120 are never mistaken for fault codes.
  const modelTokens = new Set<string>();
  for (const hint of extractEquipmentModelHints(q)) {
    const upper = hint.toUpperCase();
    modelTokens.add(upper);
    modelTokens.add(upper.replace(/[^A-Z0-9]+/g, ""));
    for (const part of upper.split(/[-_/\s]+/)) {
      if (part.length >= 2) modelTokens.add(part);
    }
  }
  // Also exclude raw model spellings like "GS-10", "PF-525", "FC 302", "V20", "A1000", "S7-1200".
  const rawModelRe =
    /\b(?:GS|PF|FC|ACS|ATV|G|V|S|A|J|E|GA|FR|CU|TP|KTP|PSTB?|PSE|PSR|FX|Q|L|M|D)[-\s]?\d{1,4}[A-Z]?(?:-[A-Z0-9]+)*\b/gi;
  for (const m of q.matchAll(rawModelRe)) {
    const compact = m[0].toUpperCase().replace(/[^A-Z0-9]+/g, "");
    if (modelTokens.has(compact) || modelTokens.has(m[0].toUpperCase())) {
      modelTokens.add(m[0].toUpperCase());
      modelTokens.add(compact);
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || !isAlphanumericCode(trimmed)) return;
    if (UNIT_OR_ORDINAL_RE.test(trimmed)) return;
    const upper = trimmed.toUpperCase();
    const compact = upper.replace(/[^A-Z0-9]+/g, "");
    if (modelTokens.has(upper) || modelTokens.has(compact)) return;
    if (!seen.has(upper)) {
      seen.add(upper);
      out.push(upper);
    }
  };

  for (const code of extractFaultCodes(q)) add(code);
  for (const code of expandIndustrialQuery(q).codeTokens) add(code);
  for (const m of q.matchAll(ALPHANUMERIC_FAULT_RE)) add(m[0]);

  return out;
}

/** True when `chunk` contains `code` as a whole token in its content or title. */
export function chunkMatchesCodeToken(
  chunk: Pick<ManualChunk, "content" | "title">,
  code: string,
): boolean {
  const { re } = codeTokenMatcher(code);
  return re.test(chunk.content ?? "") || re.test(chunk.title ?? "");
}

/** Count distinct meaningful query terms present in the chunk's text/title/model. */
function chunkKeywordOverlap(
  chunk: Pick<ManualChunk, "content" | "title" | "modelNumber">,
  query: string,
  manufacturer?: string | null,
): number {
  const mfrWords = new Set(
    (manufacturer ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2),
  );
  const terms = [...new Set(
    query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2 && !OVERLAP_STOPWORDS.has(w) && !mfrWords.has(w)),
  )];
  if (terms.length === 0) return 1;
  const hay = `${chunk.title ?? ""} ${chunk.modelNumber ?? ""} ${chunk.content ?? ""}`.toLowerCase();
  const hayCompact = hay.replace(/[^a-z0-9]+/g, "");
  let hits = 0;
  for (const term of terms) {
    if (hay.includes(term) || (term.length >= 3 && hayCompact.includes(term))) hits += 1;
  }
  return hits;
}

export interface QuickstartFallbackDecision {
  shouldFallback: boolean;
  reason: "empty" | "missing_exact_code" | "weak_rank" | "zero_overlap" | "sufficient";
  missingAlphanumericCodes: string[];
  /** Missing codes not covered by manual-rag.ts's single-letter extractFaultCodes (e.g. BE1, BE0-2, F4, OC1). */
  unindexedCodePassTokens: string[];
}

/**
 * Decide whether `/api/quickstart/ask` should query structured/parallel OEM
 * sources instead of stopping early on `retrieveManualChunks`'s output.
 *
 * Prevents the staging failure where `Magnetek` + `"i have BE1 on a crane hoist"`
 * returned 1 loosely matched `Flex-6EX2` radio-pendant chunk (matching "crane"
 * / "hoist" on BM25 OR, with zero mention of "BE1") and short-circuited before
 * checking structured OEM pack / terse code matches for `BE1`.
 */
export function evaluateQuickstartFallback(
  chunks: readonly ManualChunk[],
  query: string,
  manufacturer?: string | null,
): QuickstartFallbackDecision {
  const alphaCodes = extractQuickstartAlphanumericCodes(query);
  const ownedByFaultPass = new Set(
    extractFaultCodes(query).flatMap((c) => codeSpellings(c).map((s) => s.toUpperCase())),
  );
  const missingCodes = alphaCodes.filter(
    (code) => !chunks.some((chunk) => chunkMatchesCodeToken(chunk, code)),
  );
  const unindexedCodePassTokens = missingCodes.filter((code) => !ownedByFaultPass.has(code));

  if (chunks.length === 0) {
    return {
      shouldFallback: true,
      reason: "empty",
      missingAlphanumericCodes: missingCodes,
      unindexedCodePassTokens,
    };
  }

  if (missingCodes.length > 0) {
    return {
      shouldFallback: true,
      reason: "missing_exact_code",
      missingAlphanumericCodes: missingCodes,
      unindexedCodePassTokens,
    };
  }

  const maxRank = Math.max(...chunks.map((c) => (Number.isFinite(c.rank) ? c.rank : 0)));
  if (maxRank < WEAK_QUICKSTART_RANK) {
    return {
      shouldFallback: true,
      reason: "weak_rank",
      missingAlphanumericCodes: [],
      unindexedCodePassTokens: [],
    };
  }

  const maxOverlap = Math.max(...chunks.map((c) => chunkKeywordOverlap(c, query, manufacturer)));
  if (maxOverlap === 0) {
    return {
      shouldFallback: true,
      reason: "zero_overlap",
      missingAlphanumericCodes: [],
      unindexedCodePassTokens: [],
    };
  }

  return {
    shouldFallback: false,
    reason: "sufficient",
    missingAlphanumericCodes: [],
    unindexedCodePassTokens: [],
  };
}

/**
 * Merge primary BM25 chunks with structured OEM pack hits and terse code-pass
 * hits without duplicating pages. When exact-code matches are found for a
 * previously missing fault code (e.g. BE1), exact-code matches lead — and
 * unrelated loose chunks that do not mention the code are dropped so an
 * unrelated radio-pendant manual cannot pollute the grounded answer.
 */
export function mergeQuickstartChunks(params: {
  primary: readonly ManualChunk[];
  structured: readonly ManualChunk[];
  codeFocused?: readonly ManualChunk[];
  missingCodes?: readonly string[];
  topK?: number;
}): ManualChunk[] {
  const { primary, structured, codeFocused = [], missingCodes = [], topK = 6 } = params;

  const dedupe = (list: readonly ManualChunk[]): ManualChunk[] => {
    const seen = new Set<string>();
    const out: ManualChunk[] = [];
    for (const chunk of list) {
      const key = `${citationSourceKey(chunk)}|${chunk.content}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(chunk);
    }
    return out;
  };

  const supplemental = dedupe([...structured, ...codeFocused]);
  if (supplemental.length === 0) {
    return dedupe(primary).slice(0, topK);
  }

  if (missingCodes.length > 0) {
    const exactSupplemental = supplemental.filter((chunk) =>
      missingCodes.some((code) => chunkMatchesCodeToken(chunk, code)),
    );
    if (exactSupplemental.length > 0) {
      const exactPrimary = primary.filter((chunk) =>
        missingCodes.some((code) => chunkMatchesCodeToken(chunk, code)),
      );
      return dedupe([...exactSupplemental, ...exactPrimary]).slice(0, topK);
    }
  }

  return dedupe([...supplemental, ...primary]).slice(0, topK);
}

/** Turn a URL/path PDF filename into a clean, human-readable manual title. */
export function humanizeManualFilename(sourceUrl: string | null | undefined): string | null {
  const raw = (sourceUrl ?? "").trim();
  if (!raw) return null;
  let segment = raw;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      const parsed = new URL(raw);
      // For internal schemes like `gdrive://drives-g-vg-4-manual.pdf`, URL puts the filename in hostname.
      const pathPart = parsed.pathname.replace(/^\/+/, "");
      segment = pathPart ? pathPart.split("/").filter(Boolean).at(-1) ?? "" : parsed.hostname;
    } else {
      segment = raw.split("/").filter(Boolean).at(-1) ?? "";
    }
  } catch {
    segment = raw.split("/").filter(Boolean).at(-1) ?? "";
  }

  const decoded = (() => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  })();

  const stripped = decoded.replace(/\.[a-z0-9]{2,5}$/i, "").trim();
  // Reject opaque numeric/hex seed slugs (e.g. "1", "a3f9c0...")
  if (!stripped || /^\d+$/.test(stripped) || /^[0-9a-f]{16,}$/i.test(stripped)) return null;
  const cleaned = stripped.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length < 3 || !/[a-z]/i.test(cleaned)) return null;
  return cleaned;
}

function isOpaqueSchemeOrUrl(value: string): boolean {
  return /^(?:https?|gdrive|mira|internal|file|s3):\/\//i.test(value.trim());
}

/**
 * Resolve the full OEM manual title for a Quickstart citation so the UI never
 * shows a bare page number or drops a manual's real title in favor of just a
 * bare manufacturer name.
 */
export function resolveQuickstartCitationTitle(
  chunk: Pick<ManualChunk, "title" | "manufacturer" | "modelNumber" | "sourceUrl"> | undefined,
  fallbackTitle: string,
  oemCitation?: OemPackCitation,
): string {
  if (oemCitation?.title?.trim()) {
    return oemCitation.title.trim();
  }

  const mfr = (chunk?.manufacturer ?? "").trim();
  const model = (chunk?.modelNumber ?? "").trim();
  const rawTitle = (chunk?.title ?? "").trim();

  if (rawTitle && !isOpaqueSchemeOrUrl(rawTitle)) {
    const cleanTitle = rawTitle.replace(/\.[a-z0-9]{2,5}$/i, "").trim() || rawTitle;
    if (
      mfr &&
      !cleanTitle.toLowerCase().includes(mfr.toLowerCase()) &&
      cleanTitle.length < 40 &&
      !/manual|guide|instructions|handbook|datasheet|catalog|reference/i.test(cleanTitle)
    ) {
      return `${mfr} ${cleanTitle}`;
    }
    return cleanTitle;
  }

  const fromUrl = humanizeManualFilename(chunk?.sourceUrl);
  const makerModel = [mfr, model].filter(Boolean).join(" ").trim();
  if (fromUrl) {
    if (mfr && !fromUrl.toLowerCase().includes(mfr.toLowerCase())) {
      return `${mfr} ${fromUrl}`;
    }
    return fromUrl;
  }

  if (makerModel) {
    return /manual|guide|instructions/i.test(makerModel) ? makerModel : `${makerModel} Manual`;
  }

  const fb = (fallbackTitle ?? "").trim();
  if (fb && !isOpaqueSchemeOrUrl(fb)) return fb;
  return "OEM Manual";
}
