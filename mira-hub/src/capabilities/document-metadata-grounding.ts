/**
 * Document-metadata grounding & cited-page support verification.
 *
 * When a technician asks for a manual's title and/or publication/document number
 * with page citation (e.g. "Micro810 manual title and publication number with
 * page citation"), two failures happened on live production (v3.500.1):
 *   1. Retrieval excluded cover lexemes (`names_document`) in IDF scoring and
 *      had no front-matter lane, so PDF p.38 (a troubleshooting error-code
 *      table carrying `Publication 2080-UM001G-EN-E` in its page footer)
 *      outranked PDF p.1 (the cover page carrying "Micro810 Programmable
 *      Controllers").
 *   2. Answer gating only checked that a `[n]` citation existed, not whether
 *      the cited page actually supported the requested title and publication
 *      number — so an answer giving only `2080-UM001G-EN-E` while citing p.38
 *      passed unchecked.
 *
 * Pure, deterministic, zero-token. Reads only the model-visible excerpts
 * (`pagesByCitation`, clipped to `MODEL_VISIBLE_CHARS`).
 */
import { MODEL_VISIBLE_CHARS } from "./supporting-quote";
import { citationSourceKey } from "./citation-source-key";
import { modelVisibleChunks } from "./context-selection";
import { catalogIdentifierView } from "./catalog-identifier";
import { physicalCitationPage } from "@/lib/citation-page";

export type DocumentMetadataAsk = {
  isMetadataAsk: boolean;
  asksTitle: boolean;
  asksPublicationNumber: boolean;
};

const TITLE_ASK_RE =
  /\b(?:(?:manual|document|doc|pdf|guide|handbook|book|publication)['’]?s?\s+(?:full\s+)?title|title\s+(?:and\s+(?:publication|document|doc|manual)\s+(?:number|no\.?|id|code)\s+)?of\s+(?:the|this|that)\s+(?:[a-z0-9-]+\s+){0,3}(?:manual|document|doc|pdf|guide|handbook)|(?:full\s+)?title\s+and\s+(?:publication|document|doc|manual)\s+(?:number|no\.?|id|code)|(?:publication|document|doc|manual)\s+(?:number|no\.?|id|code)\s+and\s+(?:full\s+)?title)\b/i;

const PUB_NUMBER_ASK_RE =
  /\b(?:publication|pub\.?|document|doc\.?|manual)\s*(?:number|no\.?|#|id|code)\b/i;

export function classifyDocumentMetadataAsk(question: string): DocumentMetadataAsk {
  const q = question.trim();
  if (!q) return { isMetadataAsk: false, asksTitle: false, asksPublicationNumber: false };
  const asksTitle = TITLE_ASK_RE.test(q);
  const asksPublicationNumber = PUB_NUMBER_ASK_RE.test(q);
  return {
    isMetadataAsk: asksTitle || asksPublicationNumber,
    asksTitle,
    asksPublicationNumber,
  };
}

export function documentMetadataDirective(ask: DocumentMetadataAsk): string {
  if (!ask.isMetadataAsk) return "";
  const fields = [
    ask.asksTitle ? "the manual title" : null,
    ask.asksPublicationNumber ? "the publication/document number" : null,
  ].filter(Boolean);
  return (
    `\n\nDOCUMENT METADATA QUESTION — the technician explicitly asked for ${fields.join(" and ")}. ` +
    `Report EVERY requested item that is printed in the excerpts and place each inline [n] immediately after the item that page [n] actually prints. ` +
    `Cite the cover or title page for the manual title — never cite a body or troubleshooting table page for the title. ` +
    `If a requested item is not printed in any retrieved excerpt, say so plainly instead of omitting it or citing an unrelated page.`
  );
}

const GENERIC_COVER_PREFIX_RE =
  /^(?:user\s+manual|original\s+instructions|user\s+manual\s+original\s+instructions|installation\s+instructions|quick\s+start(?:\s+guide)?|reference\s+manual|programming\s+manual|technical\s+data|operating\s+instructions|rockwell\s+automation|allen-bradley|abb|siemens|schneider\s+electric|automationdirect)$/i;

const NON_TITLE_LINE_RE =
  /^(?:catalog\s+numbers?\b|cat\.?\s*no\.?\b|important\s+user\s+information\b|table\s+of\s+contents\b|contents\b|troubleshooting\b|error\s+codes?\b|fault\s+codes?\b|warning\b|caution\b|danger\b|attention\b|notice\b|chapter\s+\d+|appendix\s+[a-z0-9]+|page\s+\d+|\d+\s+rockwell\s+automation\b|rockwell\s+automation\s+publication\b|publication\s+[a-z0-9-]+|effective:|©|\(c\)|copyright\b|read\s+this\s+document\b|all\s+rights\s+reserved\b)/i;

const TROUBLESHOOTING_OR_TABLE_PAGE_RE =
  /\b(?:error\s+code\s+table|fault\s+code\s+table|corrective\s+action|troubleshooting)\b|\|[^|\n]+\|[^|\n]+\|/i;

const CONTINUATION_TITLE_LINE_RE =
  /^(?:controllers?|programmable\s+controllers?|drives?|inverters?|user['’]?s?\s+manual|reference\s+manual|installation\s+instructions|quick\s+start\s+guide|programming\s+manual|ac\s+drives?|micro\s+drives?|soft\s+starters?)$/i;

const TITLE_HINT_RE =
  /\b(?:controllers?|drives?|user['’]?s?\s+manual|reference\s+manual|programming\s+manual|installation\s+instructions|quick\s+start|guide|handbook|soft\s+starters?|inverters?|plc|modules?|series)\b/i;
const COVER_TITLE_MARKER_RE =
  /\b(?:user['’]?s?\s+manual|reference\s+manual|programming\s+manual|operating\s+instructions|installation\s+instructions|original\s+instructions|quick\s+start\s+guide|handbook)\b/i;

/**
 * Extract the printed document title from a front-matter/title page excerpt,
 * or null if the page is not a title/front-matter page (e.g., a troubleshooting
 * error-code table like Micro810 p.38).
 */
export function extractPrintedTitle(pageText: string): string | null {
  const clipped = pageText.slice(0, MODEL_VISIBLE_CHARS);
  if (!clipped.trim()) return null;
  if (TROUBLESHOOTING_OR_TABLE_PAGE_RE.test(clipped)) return null;

  const lines = clipped
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  for (let i = 0; i < Math.min(lines.length, 6); i++) {
    const line = lines[i]!;
    if (GENERIC_COVER_PREFIX_RE.test(line)) continue;
    if (NON_TITLE_LINE_RE.test(line)) continue;
    if (line.length < 4 || line.length > 140) continue;
    // Skip bare publication/document codes (e.g. "3AFE68576032 REV F EN").
    if (/^[A-Z0-9][A-Z0-9-]{5,}(?:\s+REV\b.*)?$/i.test(line)) continue;

    // Join a wrapped second title line (e.g. "Micro810 Programmable" + "Controllers").
    let candidate = line;
    const next = lines[i + 1];
    if (
      next &&
      !NON_TITLE_LINE_RE.test(next) &&
      !GENERIC_COVER_PREFIX_RE.test(next) &&
      (CONTINUATION_TITLE_LINE_RE.test(next) || (candidate.length < 40 && /^[A-Z][A-Za-z0-9'’/-]+(?:\s+[A-Za-z0-9'’/-]+){0,3}$/.test(next)))
    ) {
      // Avoid merging catalog numbers or dates into the title.
      if (!/^(?:catalog|effective|publication|rev\.?|edition|\d{4}\b)/i.test(next) && !/^[A-Z0-9]{4,}-[A-Z0-9-]+/i.test(next)) {
        candidate = `${candidate} ${next}`;
      }
    }

    const precededByCoverLabel = lines.slice(0, i).some((prefix) =>
      GENERIC_COVER_PREFIX_RE.test(prefix) && COVER_TITLE_MARKER_RE.test(prefix),
    );
    if (TITLE_HINT_RE.test(candidate) && (COVER_TITLE_MARKER_RE.test(candidate) || precededByCoverLabel)) {
      return candidate;
    }
  }
  return null;
}

/** Explicit publication/document number patterns printed in OEM manuals. */
const LABELED_PUB_NUMBER_RE =
  /\b(?:publication|pub\.?|document\s*(?:id|no\.?|number|code)|doc\.?\s*(?:id|no\.?|number|code)|manual\s*(?:no\.?|number|code))\s*[:#-]?\s*([A-Z0-9]{2,}[A-Z0-9._/-]*\d[A-Z0-9._/-]*)\b/i;

/** Well-known OEM publication/document codes printed standalone on title/metadata pages
 *  (e.g. Rockwell 2080-UM001G-EN-E, ABB 3AFE68576032 / 3AXD50000018826, Siemens A5E..., GS10-UM...). */
const STANDALONE_PUB_CODE_RE =
  /\b(\d{4}-[A-Z]{2}\d{3}[A-Z0-9]*-[A-Z]{2}-[A-Z]|3A[A-Z]{2}\d{8,12}|A5E\d{8}[A-Z0-9-]*|[A-Z]{2,5}\d{2,4}-UM\d{0,4}[A-Z0-9-]*)\b|^[ \t]*(GS\d{2}_UM[A-Z0-9]*)[ \t]*$/m;

export function extractPrintedPublicationNumber(pageText: string): string | null {
  const clipped = pageText.slice(0, MODEL_VISIBLE_CHARS);
  const labeled = LABELED_PUB_NUMBER_RE.exec(clipped);
  if (labeled?.[1]) return labeled[1].replace(/[.,;:]+$/, "");
  const standalone = STANDALONE_PUB_CODE_RE.exec(clipped);
  const code = standalone?.[1] ?? standalone?.[2];
  if (code) return code.replace(/[.,;:]+$/, "");
  return null;
}

export type MetadataSupportGapReason =
  | "missing_requested_title"
  | "title_not_on_cited_page"
  | "missing_requested_pub_number"
  | "pub_number_not_on_cited_page";

export type MetadataSupportVerdict =
  | { ok: true }
  | {
      ok: false;
      reasons: MetadataSupportGapReason[];
      repairedAnswer: string | null;
    };

type PageChunk = {
  content: string;
  sourceUrl: string;
  sourcePage: number | null;
  chunkIndex?: number | null;
  docId?: string | null;
};

const MARKER_RE = /\[(\d+)\]/g;

const TITLE_ABSENT_DISCLOSURE_RE =
  /\b(?:manual\s+)?title\b[^.!?\n]{0,60}\b(?:not\s+(?:shown|printed|stated|present|included|found|listed|available)|absent|missing|does\s+not\s+(?:state|show|include|contain))\b|\b(?:excerpts?|pages?)\b[^.!?\n]{0,50}\b(?:do\s+not|don't|does\s+not|doesn't)\s+(?:show|state|include|contain|list)\s+(?:the\s+)?(?:manual\s+|document\s+)?title\b/i;

const PUB_ABSENT_DISCLOSURE_RE =
  /\b(?:publication|document|doc|manual)\s*(?:number|no\.?|id|code)\b[^.!?\n]{0,60}\b(?:not\s+(?:shown|printed|stated|present|included|found|listed|available)|absent|missing)\b|\b(?:excerpts?|pages?)\b[^.!?\n]{0,50}\b(?:do\s+not|don't|does\s+not|doesn't)\s+(?:show|state|include|contain|list)\s+(?:the\s+)?(?:publication|document|doc|manual)\s*(?:number|no\.?|id|code)\b/i;

const ANSWER_PUB_CODE_RE =
  /\b(\d{4}-[A-Z]{2}\d{3}[A-Z0-9]*-[A-Z]{2}-[A-Z]|3A[A-Z]{2}\d{8,12}|A5E\d{8}[A-Z0-9-]*|[A-Z]{2,5}\d{2,4}-UM\d{0,4}[A-Z0-9-]*)\b/g;

const GENERIC_TITLE_WORDS = new Set([
  "the", "and", "for", "with", "from", "this", "that", "manual", "document", "title",
  "publication", "number", "page", "citation", "user", "guide", "pdf", "is", "are", "of",
]);

function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’`]/g, "'")
    .replace(/[^a-z0-9'\s-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function distinctiveTitleTokens(title: string): string[] {
  return normalizeForMatch(title)
    .split(" ")
    .filter((w) => w.length >= 3 && !GENERIC_TITLE_WORDS.has(w));
}

function splitClauses(answer: string): string[] {
  return answer
    .split(/(?<=[.!?])\s+|\n+|(?<=;\s*)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Citation indices [n] attached to a clause, falling back to markers anywhere in the answer
 *  when the clause itself carries none (e.g. a single-sentence answer with one trailing [n]). */
function clauseMarkers(clause: string, answer: string): number[] {
  const local = [...clause.matchAll(MARKER_RE)].map((m) => Number(m[1]));
  if (local.length > 0) return [...new Set(local)];
  return [...new Set([...answer.matchAll(MARKER_RE)].map((m) => Number(m[1])))];
}

function extractAnswerPubCodes(answer: string): string[] {
  const codes = new Set<string>();
  for (const m of answer.matchAll(ANSWER_PUB_CODE_RE)) {
    if (m[1]) codes.add(m[1]);
  }
  const labeled = LABELED_PUB_NUMBER_RE.exec(answer);
  if (labeled?.[1]) codes.add(labeled[1].replace(/[.,;:]+$/, ""));
  return [...codes];
}

/** Find metadata facts available across the admitted pages (1-indexed citation IDs). */
type MetadataPage = { citationId: number; page: number | null; document: string; passages: string[] };
type MetadataHit = { citationId: number; quote: string };
type MetadataCover = { page: MetadataPage; title: string; quote: string };
const PUBLICATION_LABEL_LINE = /^(?:(?:\d+\s+)?Rockwell Automation\s+)?(?:publication|pub\.?|document\s*(?:id|no\.?|number|code)|doc\.?\s*(?:id|no\.?|number|code)|manual\s*(?:no\.?|number|code))\s*[:#-]?\s*[A-Z0-9._/-]+(?:\s*[-–]\s*[A-Z]+\s+\d{4})?$/i;
const STANDALONE_PUBLICATION_LINE = /^[A-Z0-9._/-]+(?:\s+REV\s+[A-Z0-9]+(?:\s+[A-Z]{2})?)?$/;
const REFERENCES_HEADING = /^(?:#+\s*)?(?:additional resources|references|related (?:publications|documents|documentation)|reference documents)\s*:?$/im;
const REFERENCE_INTRODUCTION = /\b(?:see(?:\s+also)?|refer\s+to)\s*[:]?\s*(?:\r?\n\s*)?(?:Rockwell Automation\s+)?(?:Publication|Document|Manual)\b/i;

function titleOnCover(page: MetadataPage): (MetadataHit & { title: string }) | null {
  if (page.page === null || page.page > 3) return null;
  for (const quote of page.passages) {
    const title = extractPrintedTitle(quote);
    if (title) return { citationId: page.citationId, title, quote };
  }
  return null;
}

function publicationOnPage(page: MetadataPage, cover?: MetadataCover): (MetadataHit & { pubNumber: string }) | null {
  // Chunk boundaries carry no evidence of printed footer position.
  if (page.page === null || page.page > 3 || page.passages.some((quote) =>
    REFERENCES_HEADING.test(quote) || REFERENCE_INTRODUCTION.test(quote))) return null;
  const pageTitle = titleOnCover(page)?.title;
  if (cover && (page.document !== cover.page.document ||
      (pageTitle && normalizeForMatch(pageTitle) !== normalizeForMatch(cover.title)))) return null;
  let hit: (MetadataHit & { pubNumber: string }) | null = null;
  for (const quote of page.passages) {
    const lines = quote.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const identifyingRockwellPage = cover?.page.page === 1 && page.page === 2 &&
      /^Important User Information$/i.test(lines[0] ?? "") &&
      /^Read this document\b/i.test(lines[1] ?? "") &&
      /^Rockwell Automation Publication\b/i.test(lines.at(-1) ?? "");
    const excerptTitle = extractPrintedTitle(quote);
    const identifiesTitle = Boolean(excerptTitle && pageTitle &&
      normalizeForMatch(excerptTitle) === normalizeForMatch(pageTitle));
    if (!identifyingRockwellPage && !identifiesTitle) continue;
    const candidates = (identifyingRockwellPage ? lines.slice(-1) : lines)
      .filter((line) => PUBLICATION_LABEL_LINE.test(line) || STANDALONE_PUBLICATION_LINE.test(line));
    for (const line of candidates) {
      const pubNumber = extractPrintedPublicationNumber(line);
      if (!pubNumber) continue;
      if (identifyingRockwellPage) {
        const series = pubNumber.match(/^\d+(?=-)/)?.[0];
        const catalogLines = cover.quote.split(/\r?\n/).filter((line) => /^Catalog Numbers?\b/i.test(line.trim()));
        if (!series || !catalogLines.some((line) => catalogIdentifierView(line).spans
          .some((entry) => entry.detected.startsWith(series + "-")))) continue;
      }
      if (hit && hit.pubNumber.toLowerCase() !== pubNumber.toLowerCase()) return null;
      hit ??= { citationId: page.citationId, pubNumber, quote };
    }
  }
  return hit;
}

function findAdmittedMetadata(chunks: readonly PageChunk[]) {
  const grouped = new Map<string, MetadataPage>();
  for (const chunk of modelVisibleChunks(chunks)) {
    const key = citationSourceKey(chunk);
    const current = grouped.get(key);
    const physicalPage = physicalCitationPage(chunk);
    const passages = physicalPage === null ? [] : [chunk.content.slice(0, MODEL_VISIBLE_CHARS)];
    if (current) {
      current.passages.push(...passages);
      current.page ??= physicalPage;
    } else {
      grouped.set(key, { citationId: grouped.size + 1, page: physicalPage,
        document: chunk.docId || chunk.sourceUrl.split("#", 1)[0], passages });
    }
  }
  const pages = [...grouped.values()];

  // Prefer front-matter pages (p.1..p.3) first, ordered by page ascending.
  const ordered = pages.filter((p) => p.page !== null && Number.isInteger(p.page) && p.page > 0).sort((a, b) => {
    const aFront = a.page != null && a.page <= 3 ? 0 : 1;
    const bFront = b.page != null && b.page <= 3 ? 0 : 1;
    if (aFront !== bFront) return aFront - bFront;
    return (a.page ?? 9999) - (b.page ?? 9999) || a.citationId - b.citationId;
  });

  let titleHit: ReturnType<typeof titleOnCover> = null;
  let pubHit: ReturnType<typeof publicationOnPage> = null;
  let cover: MetadataCover | undefined;

  for (const p of ordered) {
    titleHit = titleOnCover(p);
    if (!titleHit) continue;
    cover = { page: p, title: titleHit.title, quote: titleHit.quote };
    break;
  }
  for (const p of ordered) {
    pubHit = publicationOnPage(p, cover);
    if (pubHit) break;
  }
  return { pages, titleHit, pubHit, cover };
}

function buildRepairedMetadataAnswer(
  ask: DocumentMetadataAsk,
  titleHit: { citationId: number; title: string } | null,
  pubHit: { citationId: number; pubNumber: string } | null,
): string | null {
  if (ask.asksTitle && ask.asksPublicationNumber) {
    if (titleHit && pubHit) {
      if (titleHit.citationId === pubHit.citationId) {
        return `The manual title is ${titleHit.title} and the publication number is ${pubHit.pubNumber} [${titleHit.citationId}].`;
      }
      return `The manual title is ${titleHit.title} [${titleHit.citationId}], and the publication number is ${pubHit.pubNumber} [${pubHit.citationId}].`;
    }
    if (titleHit && !pubHit) {
      return `The manual title is ${titleHit.title} [${titleHit.citationId}]; the publication number is not printed in the retrieved excerpts.`;
    }
    if (!titleHit && pubHit) {
      return `The publication number is ${pubHit.pubNumber} [${pubHit.citationId}]; the manual title is not printed in the retrieved excerpts.`;
    }
    return null;
  }
  if (ask.asksTitle) {
    return titleHit ? `The manual title is ${titleHit.title} [${titleHit.citationId}].` : null;
  }
  if (ask.asksPublicationNumber) {
    return pubHit ? `The publication number is ${pubHit.pubNumber} [${pubHit.citationId}].` : null;
  }
  return null;
}

/** Build a title or publication-number reply using only printed metadata. */
export function formatSupportedDocumentMetadata(question: string, chunks: readonly PageChunk[]): {
  answer: string;
  quotes: Map<string, string>;
} | null {
  const ask = classifyDocumentMetadataAsk(question);
  if (!ask.isMetadataAsk) return null;
  const { titleHit, pubHit } = findAdmittedMetadata(chunks);
  const answer = buildRepairedMetadataAnswer(ask, titleHit, pubHit);
  if (!answer) return null;
  const quotes = new Map<string, string>();
  if (ask.asksPublicationNumber && pubHit) quotes.set(String(pubHit.citationId), pubHit.quote);
  if (ask.asksTitle && titleHit) {
    const id = String(titleHit.citationId);
    const publicationQuote = quotes.get(id);
    quotes.set(id, publicationQuote && publicationQuote !== titleHit.quote
      ? `${titleHit.quote}\n\n${publicationQuote}`
      : titleHit.quote);
  }
  return { answer, quotes };
}

/** Verify that an answer gives the requested metadata and cites the pages that print it. */
export function checkDocumentMetadataSupport(
  question: string,
  answerText: string,
  chunks: readonly PageChunk[],
): MetadataSupportVerdict {
  const ask = classifyDocumentMetadataAsk(question);
  if (!ask.isMetadataAsk) return { ok: true };

  const { pages, titleHit, pubHit, cover } = findAdmittedMetadata(chunks);
  const reasons: MetadataSupportGapReason[] = [];
  const clauses = splitClauses(answerText);

  if (ask.asksTitle) {
    const disclosedMissing = TITLE_ABSENT_DISCLOSURE_RE.test(answerText);
    if (!disclosedMissing) {
      // Find clauses that appear to state a title (mention "title", or carry distinctive title words).
      const answerNorm = normalizeForMatch(answerText);
      const titleClauses = clauses.filter(
        (cl) => /\btitle\b/i.test(cl) || (titleHit ? distinctiveTitleTokens(titleHit.title).every((t) => normalizeForMatch(cl).includes(t)) : false),
      );
      // Look for any cited page whose extracted printed title matches the answer.
      const supportingTitleFound = (titleClauses.length > 0 ? titleClauses : clauses).some((cl) => {
        // Determine which marker(s) attach to the title portion of the clause (before "publication number" if split).
        const titleSegment = cl.split(/\b(?:and\s+)?(?:the\s+)?(?:publication|document|doc)\s*(?:number|no\.?|id|code)\b/i)[0] ?? cl;
        const segMarkers = [...titleSegment.matchAll(MARKER_RE)].map((m) => Number(m[1]));
        const markerIds = segMarkers.length > 0 ? segMarkers : clauseMarkers(cl, answerText);
        return markerIds.some((id) => {
          const p = pages[id - 1];
          if (!p) return false;
          const printed = titleOnCover(p)?.title;
          if (!printed) return false;
          const tokens = distinctiveTitleTokens(printed);
          return tokens.length > 0 && tokens.every((tok) => answerNorm.includes(tok));
        });
      });

      if (!supportingTitleFound) {
        // Distinguish between omitting the title altogether vs stating a title with a non-supporting cited page.
        const statesAnyTitle =
          /\b(?:manual\s+|document\s+)?title\s*(?:is|:)/i.test(answerText) ||
          (titleHit !== null && distinctiveTitleTokens(titleHit.title).every((tok) => answerNorm.includes(tok)));
        reasons.push(statesAnyTitle ? "title_not_on_cited_page" : "missing_requested_title");
      }
    }
  }

  if (ask.asksPublicationNumber) {
    const codes = extractAnswerPubCodes(answerText);
    const disclosedMissing = codes.length === 0 && PUB_ABSENT_DISCLOSURE_RE.test(answerText);
    if (!disclosedMissing) {
      if (codes.length === 0) {
        reasons.push("missing_requested_pub_number");
      } else {
        // Every stated publication code must appear on the page cited for its clause/segment.
        const anyUnsupported = codes.some((code) => {
          const codeNorm = code.toLowerCase();
          const matchingClauses = clauses.filter((cl) => cl.toLowerCase().includes(codeNorm));
          const targetClauses = matchingClauses.length > 0 ? matchingClauses : clauses;
          return !targetClauses.some((cl) => {
            // Focus on the segment from the code onwards (or the clause itself) so
            // "Title [1], publication number 2080-UM001G-EN-E [2]" binds 2080-UM001G-EN-E to [2].
            const idx = cl.toLowerCase().indexOf(codeNorm);
            const after = idx >= 0 ? cl.slice(idx) : cl;
            const afterMarkers = [...after.matchAll(MARKER_RE)].map((m) => Number(m[1]));
            const markerIds = afterMarkers.length > 0 ? afterMarkers : clauseMarkers(cl, answerText);
            return markerIds.some((id) => {
              const p = pages[id - 1];
              return Boolean(p && publicationOnPage(p, cover)?.pubNumber.toLowerCase() === codeNorm);
            });
          });
        });
        if (anyUnsupported) reasons.push("pub_number_not_on_cited_page");
      }
    }
  }

  if (reasons.length === 0) return { ok: true };
  return {
    ok: false,
    reasons,
    repairedAnswer: buildRepairedMetadataAnswer(ask, titleHit, pubHit),
  };
}
