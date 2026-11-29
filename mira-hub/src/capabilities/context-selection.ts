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
 * The retrieved passages the model is actually shown, in order (#6030 F1, native review 2).
 *
 * Keeps every DISTINCT passage; two passages of one page both reach the model under that page's
 * single citation number. Passages that are the same text once whitespace is collapsed — same
 * document, same page (null stays distinct from a number), case kept (4 mV vs 4 MV) — are one
 * passage and appear once, at the first one's position. Of those copies the one with the most line
 * breaks is kept: a copy flattened onto one line has lost the row and column structure the model
 * reads a table by, so it is kept only when no line-broken copy was retrieved.
 *
 * The prompt builder (lib/manual-rag.ts) and the validators (supporting-quote.ts pagesByCitation)
 * both read through this, so a validator never judges a copy the model did not see.
 */
export function modelVisibleChunks<T extends DedupeChunk>(chunks: readonly T[]): T[] {
  const slot = new Map<string, number>();
  const kept: T[] = [];
  for (const c of chunks) {
    const key = [
      c.docId ?? "",
      c.sourceUrl,
      c.sourcePage == null ? "?" : String(c.sourcePage),
      c.content.replace(/\s+/g, " ").trim(),
    ].join("\u0000");
    const at = slot.get(key);
    if (at === undefined) {
      slot.set(key, kept.length);
      kept.push(c);
    } else if (lineBreaks(c.content) > lineBreaks(kept[at].content)) {
      kept[at] = c;
    }
  }
  return kept;
}
