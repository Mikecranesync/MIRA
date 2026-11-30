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
 * The text of one passage the model is shown: bounded to SHOWN_CHARS, then reference-scrubbed, line
 * breaks kept. The prompt renders exactly this (lib/manual-rag.ts adds an ellipsis when the passage was
 * cut) and the evidence readers judge exactly this (supporting-quote.ts pagesByCitation, the shadow claim
 * verifier), so a value the scrubber removed from the prompt never counts as support (#6213 R1 F1).
 */
export const modelVisibleText = (content: string): string => neutralizeReferenceText(content.slice(0, SHOWN_CHARS));

/**
 * A number (or range) on the last shown line followed by at most two more words up to the cut: a value the
 * omitted text may still continue ("24 m" of "24 mm", "10 to 2" of "10 to 20 mm", "24 V" of "24 V DC").
 */
const CUT_VALUE_RE =
  /(?<![\p{L}\p{N}.])(?:[-−±≤≥<>]=?[ \t]*)?\d+(?:[.,]\d*)*(?:[ \t]*(?:-|–|…|\.\.\.|to)[ \t]*[-−]?[ \t]*(?:\d+(?:[.,]\d*)*)?)?(?:[ \t]*[^\s|]+){0,2}[ \t]*$/u;

/**
 * What the evidence readers may treat as shown (#6213 R2 F4): modelVisibleText, less a value the bound cuts
 * (supporting-quote.ts pagesByCitation, the shadow claim verifier). The prompt still shows the fragment,
 * with its ellipsis; the readers never take "24 m…" as proof of 24 m. A cut the omitted text cannot
 * continue (end of passage, or a line break next) keeps the whole text.
 */
export function modelVisibleEvidence(content: string): string {
  const shown = modelVisibleText(content);
  if (content.length <= SHOWN_CHARS || /^[ \t]*(?:[\r\n]|$)/.test(content.slice(SHOWN_CHARS))) return shown;
  const from = Math.max(shown.lastIndexOf("\n"), shown.lastIndexOf("\r")) + 1;
  const m = CUT_VALUE_RE.exec(shown.slice(from));
  return m ? shown.slice(0, from + m.index) : shown;
}

/**
 * Each number with its sign, range and next word, as one line lays them out (#6213 R2 F5): "24\npsi"
 * gives "24", "24 psi/s" gives "24 psi/s", "24 psi" gives "24 psi". The evidence readers read a value
 * only within one line and reject one a "/" or a qualifier continues, so a copy that collapses to the
 * same words can still show a value no other copy does.
 */
const QUANTITY_RE =
  /(?<![\p{L}\p{N}.])(?:[-−±≤≥<>]=?[ \t]*)?\d+(?:\.\d+)?(?:[ \t]*(?:-|–|…|\.\.\.|to)[ \t]*[-−]?[ \t]*\d+(?:\.\d+)?)?(?:[ \t]*[^\s\d]\S*)?/gu;
const quantities = (content: string): Set<string> =>
  new Set([...modelVisibleEvidence(content).matchAll(QUANTITY_RE)].map((m) => m[0].replace(/[ \t]+/g, " ")));

/**
 * The model-visible text of one copy, whitespace collapsed for comparing copies. Coverage is judged on
 * this, not on the raw text (#6213): where a copy's line breaks fall changes what the scrubber removes,
 * so two copies of one passage can show different facts.
 */
const rendered = (text: string): string => modelVisibleText(text).replace(/\s+/g, " ").trim();

const TOKEN_CHAR = /[\p{L}\p{N}]/u;
const isTokenChar = (ch: string | undefined): boolean => ch !== undefined && TOKEN_CHAR.test(ch);

/** The bound cuts this copy inside a word: its last rendered token is a fragment, not a whole value. */
const cutInsideToken = (content: string): boolean =>
  content.length > SHOWN_CHARS && isTokenChar(content[SHOWN_CHARS - 1]) && isTokenChar(content[SHOWN_CHARS]);

/**
 * `text` (one copy's rendered text) is already shown by `shown` (a kept copy's) only when it appears there
 * on whole-token boundaries (#6213 R1 F2): "[REF_DELIMITER] 24 V" is not shown by "[REF_DELIMITER] 24 VDC".
 * A copy the bound cut inside a word ends on a fragment of a longer word, so its last edge is not checked.
 */
function shows(shown: string, text: string, fragmentEnd: boolean): boolean {
  if (text.length === 0) return true;
  for (let at = shown.indexOf(text); at !== -1; at = shown.indexOf(text, at + 1)) {
    const startOk = !(isTokenChar(text[0]) && isTokenChar(shown[at - 1]));
    const end = at + text.length;
    const endOk = fragmentEnd || !(isTokenChar(text[text.length - 1]) && isTokenChar(shown[end]));
    if (startOk && endOk) return true;
  }
  return false;
}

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
 * citation, so no text main showed is lost. A copy is also kept when it lays out a value differently
 * (#6213 R2 F5): every number-and-word it shows on one line must also appear that way in the copy that
 * covers it, or the copy may be the only one the evidence readers can read the value from. Without scrubbing this is the reach rule: rendered copies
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
    const shown = [{ text: rendered(structured.content), qty: quantities(structured.content) }];
    const keep = new Set<T>([structured]);
    const extras = copies
      .filter((c) => c !== structured)
      .map((c) => ({ c, text: rendered(c.content), fragmentEnd: cutInsideToken(c.content), qty: quantities(c.content) }))
      .sort((a, b) => b.text.length - a.text.length);
    for (const { c, text, fragmentEnd, qty } of extras) {
      if (shown.some((s) => shows(s.text, text, fragmentEnd) && [...qty].every((q) => s.qty.has(q)))) continue;
      shown.push({ text, qty });
      keep.add(c);
    }
    for (const c of copies) if (keep.has(c)) kept.push(c);
  }
  return kept;
}
