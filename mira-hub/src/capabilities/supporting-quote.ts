/**
 * Answer-aware citation quotes (#4315, design rev 4 §12; value usability rev 5 §14).
 *
 * A citation `[n]` names a (document, page), and every retrieved chunk of that page
 * reaches the model labelled `[n]` (#1912). The persisted quote used to come from the
 * page's FIRST chunk, windowed by QUESTION words — so a numeric answer ("1.76–2.16 N·m
 * [2]") could ship a proof quote that does not contain the value (staging turn
 * ca12abb8: the value chunk was retrieved, the Fuses/Wiring chunk was quoted).
 *
 * Here every numeric value in the ANSWER is assigned to the nearest citation marker in
 * its region (sentence / whole table row / list item). A citation's quote is the window,
 * across ALL model-visible chunks of its page, holding the most of ITS values, matched on
 * number AND unit. Nothing matches ⇒ the citation keeps today's quote untouched.
 * Deterministic and zero-token: no model call.
 */
import { claimIdentifiers } from "@/lib/quote-window";
import { citationSourceKey } from "./citation-source-key";
import { modelVisibleChunks, modelVisibleEvidence, withCut } from "./context-selection";
import { findValues, normalize, type Value } from "./value-parser";
// The parser moved to value-parser.ts (#6213 R3) so context-selection can read values without an import cycle.
export { findValues, normalize, tableUnit, type Value } from "./value-parser";

/** manual-rag.ts MAX_CONTENT_CHARS: the prefix of each chunk the model actually sees. */
export const MODEL_VISIBLE_CHARS = 1200;
const SPAN = 240; // relevantQuoteWindow's default span
const MAX_MARKER_DISTANCE = 300;

const MARKER_RE = /\[(\d+)\]/g;

/** Regions: a whole table row; else sentences/list items within a line. A sentence end
 *  followed by a citation marker is not a boundary, so `… N·m. [2]` binds backward; nor is a
 *  period followed by a lowercase word (an abbreviation mid-sentence). */
function regions(answer: string): [number, number][] {
  const out: [number, number][] = [];
  for (const match of answer.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    const line = match[1];
    const ls = match.index ?? 0;
    if (/^\s*\|?\s*:?-{3,}/.test(line)) continue; // table alignment row
    if (/^\s*\|.*\|\s*$/.test(line)) {
      out.push([ls, ls + line.length]); // the complete row is one region
      continue;
    }
    let s = ls;
    // A lowercase word after the period continues the sentence ("max. per frame", "i.e. the").
    for (const m of line.matchAll(/[.!?](?!\s*\[\d+\])\s+(?![\s\p{Ll}])/gu)) {
      const idx = m.index ?? 0;
      out.push([s, ls + idx + 1]);
      s = ls + idx + m[0].length;
    }
    out.push([s, ls + line.length]);
  }
  return out;
}

const PAGE_RE = /\b(?:p\.|pp\.|page|pages)\s*$/i;

/** The numeric values the answer assigns to each citation id (nearest marker in region). */
export function assignValues(answer: string, question: string): Map<string, Value[]> {
  const res = new Map<string, Value[]>();
  // "<word> <n>" pairs the QUESTION names ("powerflex 525"): a unitless match is the machine.
  const identity = new Set(
    [...normalize(question).matchAll(/([\p{L}][\p{L}-]*)[\s-]?(\d+)/gu)].map((m) => `${m[1]}|${m[2]}`),
  );
  const masked = answer.replace(MARKER_RE, (m) => " ".repeat(m.length)); // keep offsets
  // Parsed once over the whole answer, so "start of a line" means the real line, not a region.
  const values = findValues(masked, "answer");
  for (const [rs, re] of regions(answer)) {
    const groups: { ids: string[]; start: number; end: number }[] = [];
    for (const m of answer.slice(rs, re).matchAll(/(?:\[\d+\]\s*)+/g)) {
      const at = rs + (m.index ?? 0);
      groups.push({ ids: [...m[0].matchAll(MARKER_RE)].map((x) => x[1]), start: at, end: at + m[0].trimEnd().length });
    }
    if (groups.length === 0) continue;
    for (const v of values) {
      const vs = v.start;
      const ve = v.end;
      if (vs < rs || ve > re) continue;
      const before = normalize(masked.slice(Math.max(rs, vs - 24), vs));
      if (v.unit === null) {
        // A footnote marker "(1)". Any other unitless number is a claim, and an unusable one: a
        // bare 5 in "between 5 and 10 V" is a voltage read without its unit, never an ordinal.
        if (masked[vs - 1] === "(" && masked[ve] === ")" && v.nums.length === 1 && Number.isInteger(v.nums[0]) && v.nums[0] < 10) continue;
        if (PAGE_RE.test(before)) continue;
        if (/^\s*(?:[-*•]\s+)?$/.test(masked.slice(rs, vs)) && /^[.)]\s/.test(masked.slice(ve, ve + 2))) continue; // "12. "
      }
      // The machine the QUESTION names ("PowerFlex 525", "525 drive", "525-series") is identity,
      // unless the number carries a known unit ("525 V" is a rating).
      if (v.unit === null || v.unit.startsWith("raw:")) {
        const word = before.match(/([\p{L}][\p{L}-]*)[\s-]?$/u)?.[1] ?? "";
        if (word && v.nums.length === 1 && identity.has(`${word}|${v.nums[0]}`)) continue;
        if (/^\s*-?series/i.test(masked.slice(ve, ve + 8))) continue;
      }
      let best: (typeof groups)[number] | null = null;
      let bestD = Infinity;
      for (const g of groups) {
        const d = ve <= g.start ? g.start - ve : vs >= g.end ? vs - g.end : 0;
        // nearest; a tie goes to the FOLLOWING marker (the common "value [n]" style)
        if (d < bestD || (d === bestD && g.start >= ve)) {
          best = g;
          bestD = d;
        }
      }
      if (!best || bestD > MAX_MARKER_DISTANCE) continue;
      for (const id of best.ids) res.set(id, [...(res.get(id) ?? []), v]);
    }
  }
  return res;
}

/** Units must agree exactly. The one compatibility runs one way: a source "24 VAC"/"24 VDC"
 *  supports a claim of "24 V", but a bare "24 V" never proves a claim that it is AC or DC. */
function unitsAgree(claim: string | null, src: string | null): boolean {
  if (claim === src) return true;
  return claim === "V" && (src === "VAC" || src === "VDC");
}

/** A source value supports a claimed one: both usable, units agree, and every claimed number
 *  literally present (a range claim needs both endpoints). */

function satisfies(src: Value, claim: Value): boolean {
  if (!src.usable || !claim.usable) return false; // a partly recognized quantity never matches
  if (!unitsAgree(claim.unit, src.unit)) return false;
  return claim.nums.every((c) => src.nums.some((x) => x === c));
}

export type SupportingQuote = {
  /** null ⇒ no claimed value matched: keep the citation's existing quote (today's behavior). */
  quote: string | null;
  support: "claim" | "partial" | "question_fallback";
  /** Claimed values found nowhere in this citation's model-visible page text. */
  unsupported: string[];
};

/** `chunks` are raw excerpts: each is cut to the model-visible prefix first. pagesByCitation's texts are
 *  already bounded; withSupportingQuotes reads them through quoteFromShown, never cutting them again. */
export function supportingQuote(
  chunks: readonly string[],
  answer: string,
  citationId: string,
  question: string,
): SupportingQuote {
  return quoteFromShown(chunks.map((c) => withCut(c.slice(0, MODEL_VISIBLE_CHARS), c)), answer, citationId, question);
}

/** The quote from texts the model was shown, read as given (#6213 R3 F6: scrubbing can lengthen a shown
 *  excerpt past 1200 characters, and a second cut would turn a visible "24 mm" into "24 m"). */
function quoteFromShown(
  chunks: readonly string[],
  answer: string,
  citationId: string,
  question: string,
): SupportingQuote {
  const claims = assignValues(answer, question).get(citationId) ?? [];
  if (claims.length === 0 || chunks.length === 0) return { quote: null, support: "question_fallback", unsupported: [] };
  const markerAt = answer.indexOf(`[${citationId}]`);
  const qterms = normalize(question).split(/[^\p{L}\p{N}.]+/u).filter((t) => t.length >= 3);
  const ids = [...claimIdentifiers(question)];
  type Cand = { chunk: number; start: number; covered: number; idHits: number; q: number; prox: number };
  const cands: Cand[] = [];
  const everMatched = new Set<number>();
  chunks.forEach((text, ci) => {
    const srcVals = findValues(text, "source");
    for (const sv of srcVals) {
      if (!claims.some((c) => satisfies(sv, c))) continue;
      let start = Math.max(0, Math.min(sv.start - Math.floor(SPAN / 4), text.length - SPAN));
      if (start > 0) {
        const sp = text.indexOf(" ", start);
        if (sp !== -1 && sp - start < 40 && sp < sv.start) start = sp + 1;
      }
      const end = Math.min(text.length, start + SPAN);
      const inWin = srcVals.filter((x) => x.start >= start && x.end <= end);
      const covered = claims.map((c, k) => (inWin.some((x) => satisfies(x, c)) ? k : -1)).filter((k) => k >= 0);
      if (covered.length === 0) continue; // the window cannot hold the whole value (Codex r6 F12)
      covered.forEach((k) => everMatched.add(k));
      const win = normalize(text.slice(start, end));
      cands.push({
        chunk: ci,
        start,
        covered: covered.length,
        idHits: ids.filter((t) => win.includes(t)).length,
        q: qterms.filter((t) => win.includes(t)).length,
        prox: Math.min(...covered.map((k) => Math.abs(claims[k].start - markerAt))),
      });
    }
  });
  const unsupported = claims.filter((_, k) => !everMatched.has(k)).map((c) => c.text.trim());
  if (cands.length === 0) return { quote: null, support: "question_fallback", unsupported };
  cands.sort(
    (a, b) =>
      b.covered - a.covered || b.idHits - a.idHits || b.q - a.q || a.prox - b.prox || a.chunk - b.chunk || a.start - b.start,
  );
  const w = cands[0];
  const text = chunks[w.chunk];
  return {
    // the cut mark (modelVisibleEvidence) is shown as the prompt shows the cut: an ellipsis
    quote: (w.start > 0 ? "…" : "") + text.slice(w.start, w.start + SPAN).replace(/\s*\uE000$/, "…"),
    support: w.covered === claims.length ? "claim" : "partial",
    unsupported,
  };
}

type QuotableCitation = { citationId: string; quote: string | null };
type PageChunk = { content: string; sourceUrl: string; sourcePage: number | null; docId?: string | null };

/** Chunk texts grouped by page exactly as buildCitations numbers them — key
 *  `${sourceUrl}::${sourcePage ?? ""}`, citationId = first-appearance order — so
 *  pages[n - 1] is the page the model saw as [n]. Only the passages the model was shown
 *  (modelVisibleChunks, #6030 F1): a duplicate copy dropped from the prompt is not evidence.
 *  Each text is what the model saw of it (modelVisibleText: bounded, reference-scrubbed, #6213 R1
 *  F1), so a value the scrubber removed from the prompt is not evidence either. Where the bound cut the
 *  passage the text ends in the cut mark (modelVisibleEvidence, #6213 R5), so "24 m…" of "24 mm" is no
 *  proof of 24 m: each reader judges what runs into the mark by its own grammar. The texts are already
 *  bounded; a reader never cuts them again (#6213 R3 F6). */
export function pagesByCitation(chunks: readonly PageChunk[]): string[][] {
  const byKey = new Map<string, string[]>();
  for (const c of modelVisibleChunks(chunks)) {
    const key = citationSourceKey(c);
    byKey.set(key, [...(byKey.get(key) ?? []), modelVisibleEvidence(c.content)]);
  }
  return [...byKey.values()];
}

// Words too generic to show that a page supports a step: function words, plus the
// isolation/restart vocabulary the #5941 redraft instruction itself asks for (a step the
// instruction made the model add is never evidence the page says it).
const SUPPORT_NEUTRAL = new Set(
  (
    "about above across after again against along also among another any area around before behind being below " +
    "beside between beyond both check checked checking clear complete could does done during each ensure every " +
    "first from have inside into just keep last later make more most must next once only other outside over same " +
    "should some still such sure than that their them then there these they this those through toward towards " +
    "under until upon used using very what when where which while will with within without would your " +
    "absence adjusted afterwards back bring brought circuit component components energize energized energizing " +
    "energy equipment guard guards isolate isolated isolating isolation known lock locked locking lockout lockouts " +
    "loosened machine manual meter open opens person power powered pressure procedure proven qualified reach reaching reads " +
    "refit release releases relieve relieved remove removed reset restart restarted safeguard service servicing site " +
    "start started step steps stop stopped stored tagout technician test verify verified voltage work zero"
  ).split(" "),
);

// A page reference ("see page 41", "p. 12-13") points at the source; it claims nothing about it.
const PAGE_REF_RE = /\b(?:p\.|pp\.|pages?)\s*\d+(?:\s*[-–]\s*\d+)?/gi;

function supportTerms(text: string): string[] {
  const toks = normalize(text.replace(MARKER_RE, " ").replace(PAGE_REF_RE, " ")).match(/[\p{L}\p{N}][\p{L}\p{N}-]*[\p{L}\p{N}]/gu) ?? [];
  return toks.filter((t) => (/\d/.test(t) ? t.length >= 2 : t.length >= 4) && !SUPPORT_NEUTRAL.has(t));
}

function termOnPage(term: string, pageTokens: readonly string[]): boolean {
  // An exact token, or one a plain inflection away ("hose"/"hoses", "inspect"/"inspection").
  return pageTokens.some((p) => p === term || (Math.min(p.length, term.length) >= 4 && (p.startsWith(term) || term.startsWith(p))));
}

export type CitationSupportGap = { citationId: string; reason: "no_page" | "value" | "terms" };

/**
 * #6020: where an answer's cited steps are not supported by the pages they cite. Deterministic
 * and deliberately a low floor, read on the model-visible text of each page:
 *   - a marker that resolves to no retrieved page is a gap;
 *   - every USABLE value (a fully recognized number + table unit) the answer assigns to a
 *     citation must be found on that page: the same value printed anywhere on it. A range
 *     printed as "0-2000 ms" counts for its two printed ends only, not for the values
 *     between them. A value the reader cannot fully recognize is not compared (#6101).
 *     A zero is a value like any other (#6049): "0 psi", "0 ms" and "0 V" are each checked.
 *     There is no exemption for a zero reading. One existed and could not be made safe: a
 *     sentence can set a value to zero in more wordings than a list can name. The redraft
 *     instruction asks the model to "verify it reads zero"; a number written as a word is
 *     not a value here (a known limit, #6100), and the same reading in digits is checked;
 *   - a sentence carrying markers whose content words appear on NONE of the pages it cites is a
 *     gap. A sentence with no content words left (only isolation/restart vocabulary) is neutral.
 *     Words of the question and of `identity` (the machine's own name) are not support while the
 *     sentence has any other word: "the press" matches every page of a press manual, so a step
 *     invented about a press would otherwise pass on the title alone.
 * It does not prove entailment: a sentence that shares a word with its page but says something
 * else about it passes.
 */
export function citationSupportGaps(
  answer: string,
  chunks: readonly PageChunk[],
  question: string,
  identity = "",
): CitationSupportGap[] {
  const pages = pagesByCitation(chunks); // already bounded: never cut again (#6213 R3 F6)
  const gaps: CitationSupportGap[] = [];
  const used = [...new Set([...answer.matchAll(MARKER_RE)].map((m) => m[1]))];
  const assigned = assignValues(answer, question);
  for (const id of used) {
    const page = pages[Number(id) - 1];
    if (!page) {
      gaps.push({ citationId: id, reason: "no_page" });
      continue;
    }
    const srcVals = page.flatMap((t) => findValues(t, "source"));
    // Usable values only (number + table unit); a bare "step 3" is left to the word check.
    const claims = (assigned.get(id) ?? []).filter((c) => c.usable);
    if (claims.some((c) => !srcVals.some((s) => satisfies(s, c)))) gaps.push({ citationId: id, reason: "value" });
  }
  // a word the cut mark directly follows is a fragment, not a word of the page (#6213 R5)
  const pageTokens = pages.map((p) => supportTerms(p.join(" ").replace(/[\p{L}\p{N}-]*\uE000/gu, " ")));
  const known = new Set(supportTerms(`${question} ${identity}`));
  for (const [rs, re] of regions(answer)) {
    const region = answer.slice(rs, re);
    const ids = [...new Set([...region.matchAll(MARKER_RE)].map((m) => m[1]))].filter((id) => pages[Number(id) - 1]);
    if (ids.length === 0) continue;
    const all = supportTerms(region);
    if (all.length === 0) continue;
    const own = all.filter((t) => !known.has(t));
    const terms = own.length > 0 ? own : all;
    const cited = ids.flatMap((id) => pageTokens[Number(id) - 1]);
    if (!terms.some((t) => termOnPage(t, cited))) {
      for (const id of ids) if (!gaps.some((g) => g.citationId === id)) gaps.push({ citationId: id, reason: "terms" });
    }
  }
  return gaps;
}

/**
 * Re-derive each EMITTED citation's quote from the answer. Chunks are grouped exactly as
 * buildCitations numbers them (pagesByCitation), so [n] here is the same page the model saw
 * as [n]. A citation with no matched claimed value keeps its existing quote byte-for-byte.
 */
export function withSupportingQuotes<C extends QuotableCitation>(
  citations: readonly C[],
  chunks: readonly PageChunk[],
  answer: string,
  question: string,
): { citations: C[]; unsupportedValueCount: number; quoteFallbackCount: number } {
  const pages = pagesByCitation(chunks); // citationId n ⇔ pages[n - 1]
  let unsupportedValueCount = 0;
  let quoteFallbackCount = 0;
  const out = citations.map((c) => {
    const pageChunks = pages[Number(c.citationId) - 1];
    if (!pageChunks) return c;
    const r = quoteFromShown(pageChunks, answer, c.citationId, question);
    unsupportedValueCount += r.unsupported.length;
    if (r.quote === null) {
      quoteFallbackCount += 1;
      return c;
    }
    return { ...c, quote: r.quote };
  });
  return { citations: out, unsupportedValueCount, quoteFallbackCount };
}
