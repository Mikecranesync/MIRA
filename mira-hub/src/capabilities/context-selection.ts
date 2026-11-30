/**
 * The retrieved passages the model is actually shown (#6030 F1).
 *
 * Imports only the pure value parser (value-parser.ts), so the prompt builder (lib/manual-rag.ts) and the
 * validators that must judge the passages the model actually saw (capabilities/supporting-quote.ts,
 * claim-verifier-shadow.ts) share ONE function without an import cycle. Each passage's TEXT is bounded exactly as before
 * (manual-rag.ts MAX_CONTENT_CHARS, 1200 characters); this module decides WHICH passages, and holds the
 * forged-delimiter neutraliser the prompt applies (re-exported by manual-rag.ts), so the route's
 * output-hygiene evidence reads the same neutralised text without importing manual-rag.
 */
import { findValues, tailAt, type Value } from "./value-parser";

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

/** How far past a value the citation parser looks to decide that nothing continues it: value-parser.ts
 *  tailAt's default, counted AFTER each run of spaces/tabs collapses to one (#6213 R4 F8). */
const PARSER_TAIL = 64;

/** The text as the shadow claim verifier reads it (claim-verifier.ts joinWrappedLines): a line break
 *  between two non-space characters becomes one space. `at[i]` is the index in `s` of `text[i]`. */
function joinedLines(s: string): { text: string; at: number[] } {
  let text = "";
  const at: number[] = [];
  let from = 0;
  for (const m of s.matchAll(/(?<=\S)[ \t]*\n[ \t]*(?=\S)/g)) {
    const i0 = m.index ?? 0;
    for (let i = from; i < i0; i++) (text += s[i]), at.push(i);
    text += " ";
    at.push(i0);
    from = i0 + m[0].length;
  }
  for (let i = from; i < s.length; i++) (text += s[i]), at.push(i);
  return { text, at };
}

/** The two ways a reader lays the text out: line by line (citation gaps, quotes, redraft steps) and with
 *  wrapped lines joined (the shadow claim verifier). Each maps a view index back to the text. */
const VIEWS: ReadonlyArray<(s: string) => { text: string; at: number[] | null }> = [
  (s) => ({ text: s, at: null }),
  joinedLines,
];

/** The omitted text goes on with a letter or digit: a bound there cuts inside a word. */
const WORD_GOES_ON = /^[\p{L}\p{N}]/u;

/** The parser reads `a` (one value of the shown text) as the readers would read it in the whole passage `b`:
 *  same span (so same numbers and unit), and usable in both ("24 psi" of "24 psi rms" is not). */
const sameValue = (a: Value, b: Value | undefined): boolean => b !== undefined && a.end === b.end && a.usable === b.usable;

const evidenceCache = new Map<string, string>();

/**
 * What the evidence readers may treat as shown (#6213 R2 F4, R3 F4/F7): modelVisibleText, less any value
 * the citation parser reads differently once the text the bound cut off follows it. The readers
 * (supporting-quote.ts pagesByCitation, the shadow claim verifier) take this text as already bounded and
 * never cut it again (R3 F6). The prompt still shows the fragment with its ellipsis; "24 m…" of "24 mm",
 * "24 N · m…" of "24 N · m/s" and "24 V…" of "24 V DC" are no proof, while "24 psi. Inspect…" keeps its
 * complete 24 psi. A value the parser reads the same way either way is kept, so is everything before it.
 */
export function modelVisibleEvidence(content: string): string {
  const shown = modelVisibleText(content);
  if (content.length <= SHOWN_CHARS) return shown;
  const hit = evidenceCache.get(content);
  if (hit !== undefined) return hit;
  const omitted = content.slice(SHOWN_CHARS);
  // The whole passage as each reader would read it: the shown text, then everything the bound left out
  // (never a fixed raw window: a run of alignment spaces collapses inside the parser's look-ahead, R4 F8).
  const truths = VIEWS.map((view) => {
    const w = view(shown + omitted);
    return new Map(findValues(w.text, "source").map((v) => [w.at ? w.at[v.start] : v.start, v]));
  });
  // A bound inside a word leaves a fragment no reader may take for a whole token: "m" of "mm" on a wrapped
  // line, "F081" of the fault code F0812 (R4 F9). The fragment goes; whatever came before it stays.
  let text = WORD_GOES_ON.test(omitted) ? shown.replace(/[\p{L}\p{N}]+$/u, "") : shown;
  for (;;) {
    let cutAt = -1;
    VIEWS.some((view, k) => {
      const t = view(text);
      const changed = findValues(t.text, "source").find((v) => {
        const start = t.at ? t.at[v.start] : v.start;
        return tailAt(t.text, v.end).length < PARSER_TAIL && !sameValue(v, truths[k].get(start));
      });
      if (changed) cutAt = t.at ? t.at[changed.start] : changed.start;
      return changed !== undefined;
    });
    if (cutAt < 0) break;
    text = text.slice(0, cutAt);
  }
  if (evidenceCache.size >= 512) evidenceCache.clear();
  evidenceCache.set(content, text);
  return text;
}

/**
 * The values the citation readers can use from one copy (#6213 R2 F5, R3 F5): "24\npsi", "24 psi/s" and
 * "24 psi rms" give none, "24 psi" gives 24 psi. A copy that collapses to the same words can still be the
 * only one a reader can take a value from.
 */
const usableValues = (content: string): Set<string> =>
  new Set(findValues(modelVisibleEvidence(content), "source").filter((v) => v.usable).map((v) => `${v.nums.join(" ")} ${v.unit}`));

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
 * (#6213 R2/R3 F5): every value the citation parser can use from it must also be usable from the copy that
 * covers it, or the copy may be the only one the evidence readers can read the value from. Without
 * scrubbing this is the reach rule: rendered copies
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
    const usable = new Map<T, Set<string>>();
    const usableOf = (c: T): Set<string> => usable.get(c) ?? usable.set(c, usableValues(c.content)).get(c)!;
    const shown = [{ c: structured, text: rendered(structured.content) }];
    const keep = new Set<T>([structured]);
    const extras = copies
      .filter((c) => c !== structured)
      .map((c) => ({ c, text: rendered(c.content), fragmentEnd: cutInsideToken(c.content) }))
      .sort((a, b) => b.text.length - a.text.length);
    for (const { c, text, fragmentEnd } of extras) {
      const covered = (s: { c: T; text: string }) =>
        shows(s.text, text, fragmentEnd) && [...usableOf(c)].every((v) => usableOf(s.c).has(v));
      if (shown.some(covered)) continue;
      shown.push({ c, text });
      keep.add(c);
    }
    for (const c of copies) if (keep.has(c)) kept.push(c);
  }
  return kept;
}
