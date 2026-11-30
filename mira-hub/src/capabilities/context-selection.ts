/**
 * The retrieved passages the model is actually shown (#6030 F1).
 *
 * Pure (no imports) so the prompt builder (lib/manual-rag.ts) and the validators that must judge
 * the passages the model actually saw (capabilities/supporting-quote.ts, claim-verifier-shadow.ts)
 * share ONE function without an import cycle. Each passage's TEXT is bounded exactly as before
 * (manual-rag.ts MAX_CONTENT_CHARS, 1200 characters); this module decides WHICH passages, and holds the
 * forged-delimiter neutraliser the prompt applies (re-exported by manual-rag.ts), so the route's
 * output-hygiene evidence reads the same neutralised text without importing manual-rag.
 */

const FORGED_HEADER_RE = /---\s*\[\s*\d+\s*\][^\n]*?---/gi;
const SOURCE_TAG_RE = /\[Source:[^\]]+\]/gi;

/** Strips forged reference headers / source tags from retrieved text before it reaches a prompt. */
export function neutralizeReferenceText(text: string): string {
  return text
    .replace(FORGED_HEADER_RE, "[REF_DELIMITER]")
    .replace(SOURCE_TAG_RE, "[ref]");
}

type DedupeChunk = { content: string; sourceUrl: string; sourcePage: number | null; docId?: string | null };

/** Line breaks inside a passage (edges ignored): how much row structure a copy of it still has. */
export const lineBreaks = (text: string): number => (text.trim().match(/\n/g) ?? []).length;

/**
 * Characters of one passage the prompt shows: lib/manual-rag.ts MAX_CONTENT_CHARS, kept here so this
 * module stays import-free (pinned equal by manual-rag-context-survival.test.ts).
 */
export const SHOWN_CHARS = 1200;

/**
 * The text the prompt renders for one copy (bounded, then reference-scrubbed, as lib/manual-rag.ts does),
 * whitespace collapsed. Coverage is judged on this, not on the raw text (#6213): where a copy's line
 * breaks fall changes what the scrubber removes, so two copies of one passage can render different facts.
 */
const rendered = (text: string): string =>
  neutralizeReferenceText(text.slice(0, SHOWN_CHARS)).replace(/\s+/g, " ").trim();

/**
 * The retrieved passages the model is actually shown, in order (#6030 F1, native review 2).
 *
 * Keeps every DISTINCT passage; two passages of one page both reach the model under that page's
 * single citation number. Passages that are the same text once whitespace is collapsed — same
 * document, same page (null stays distinct from a number), case kept (4 mV vs 4 MV) — are copies of
 * one passage, placed at the first copy's position. The copy with the most line breaks is kept: a copy
 * flattened onto one line has lost the row and column structure the model reads a table by. Another
 * copy is dropped only when what the prompt renders for it is already contained in what it renders for
 * a kept copy (#6201 Codex R1 F1, #6213): padding can push a line-broken copy's 1200-character bound
 * short of what the flattened copy showed on main, and the reference scrubber can remove a span from one
 * copy that a differently placed line break keeps in another. Such a copy is shown too, under the same
 * citation, so no text main showed is lost. Without scrubbing this is the reach rule: rendered copies
 * are then prefixes of one text, so only the copy reaching furthest can add anything.
 *
 * The prompt builder (lib/manual-rag.ts) and the validators (supporting-quote.ts pagesByCitation)
 * both read through this, so a validator never judges a copy the model did not see.
 */
export function modelVisibleChunks<T extends DedupeChunk>(chunks: readonly T[]): T[] {
  const slot = new Map<string, number>();
  const groups: T[][] = [];
  for (const c of chunks) {
    const key = [
      c.docId ?? "",
      c.sourceUrl,
      c.sourcePage == null ? "?" : String(c.sourcePage),
      c.content.replace(/\s+/g, " ").trim(),
    ].join("\u0000");
    const at = slot.get(key);
    if (at === undefined) {
      slot.set(key, groups.length);
      groups.push([c]);
    } else {
      groups[at].push(c);
    }
  }
  const kept: T[] = [];
  for (const copies of groups) {
    let structured = copies[0];
    for (const c of copies) if (lineBreaks(c.content) > lineBreaks(structured.content)) structured = c;
    const shown = [rendered(structured.content)];
    const keep = new Set<T>([structured]);
    const extras = copies
      .filter((c) => c !== structured)
      .map((c) => ({ c, text: rendered(c.content) }))
      .sort((a, b) => b.text.length - a.text.length);
    for (const { c, text } of extras) {
      if (shown.some((s) => s.includes(text))) continue;
      shown.push(text);
      keep.add(c);
    }
    for (const c of copies) if (keep.has(c)) kept.push(c);
  }
  return kept;
}
