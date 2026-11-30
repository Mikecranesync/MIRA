/**
 * ONE deterministic output-hygiene check for every answer candidate admitted to buffered release
 * (#6030 F7/F8). No model, no translation, no detector call: a pure function of the candidate, the
 * technician's own turn(s) and the evidence the model was given.
 *
 *  - Expected scripts come from what the technician WROTE (the existing language contract in
 *    answer-language.ts: "answer in the language the technician wrote in"). A Japanese/Arabic/Hindi/
 *    Russian question expects that script; a Latin question expects none. Absence of Latin accents is
 *    never read as English.
 *  - Latin text (product codes, fault codes, names, units, [n] markers) is always acceptable.
 *  - A run of an UNEXPECTED non-Latin script is acceptable only when that exact run appears verbatim in
 *    the evidence the model was shown (a source label or name). Every run is judged on its own, so a
 *    legitimate quoted name elsewhere never exempts unexpected foreign prose.
 *  - Draft/meta markers ("rewrite:", "correction:", ...) are never part of an answer.
 */
import { SCRIPT_PATTERNS, threadScripts, type ScriptGroup } from "./answer-language";

/** `detail` is safe to log: a script group and a count, or the fixed marker pattern; never candidate text. */
export type HygieneVerdict = { ok: true } | { ok: false; code: "unexpected_script" | "draft_marker"; detail: string };

export type HygieneContext = {
  /** The technician's message for this turn. */
  question: string;
  /** Earlier technician messages of the thread: a Japanese thread keeps expecting Japanese on "F081?". */
  priorUserTurns?: readonly string[];
  /** Evidence texts the model was shown (chunk text, titles, file names): where legitimate non-Latin names live. */
  sources?: readonly string[];
  /**
   * The model-visible passages of every page cited on this turn, numbered as the route numbers its
   * citations: citedPages[n - 1] holds the passages of [n] (supporting-quote.ts pagesByCitation, cut and
   * neutralised as in the prompt). Only these vouch for a correction label: [n] resolves when page n
   * exists, and the "<term> correction:" exception also needs the term on that page. An empty list means
   * no marker resolves (a general answer). Without it the term exception never applies, and the
   * "Correction:" label keeps main's rule, any cited marker (#6223).
   */
  citedPages?: readonly (readonly string[])[];
};

const DRAFT_MARKERS: readonly RegExp[] = [
  /better (spanish|english|french|german|japanese|chinese|arabic|russian|hindi):/i,
  /rewrite:/i,
  /correction:/i,
  /let me (rephrase|correct|fix|rewrite)/i,
  /wait,? (let me|i should)/i,
  /actually,? (let me|i should)/i,
];

/**
 * The scripts the technician's CURRENT turn calls for. A turn written in a non-Latin script expects exactly
 * that script. A clear Latin-script turn expects none, even in a thread that began in Japanese: the current
 * turn is the language contract. Only a turn with no language of its own (an identifier-only follow-up)
 * keeps the scripts the thread has been using.
 */
export function expectedScripts(ctx: Pick<HygieneContext, "question" | "priorUserTurns">): Set<ScriptGroup> {
  // One rule for the prompt and this check (answer-language.ts threadScripts, native review 2 F7).
  return threadScripts(ctx.question, ctx.priorUserTurns ?? []);
}

/**
 * A line as the technician reads it (#6223 R2 F3): heading marks, blockquote markers, bullets and list
 * numbers are stripped from its start, and emphasis runs are dropped, so Markdown structure can never
 * hide a self-edit from the label rules below. Only the scan copy is normalised; the answer is released
 * exactly as written. The caller splits lines on every line break (R1 F3).
 */
function visibleLine(line: string): string {
  let s = line;
  for (let prev = ""; prev !== s; ) {
    prev = s;
    s = s.replace(/^[ \t]*(?:>|#{1,6}|[-*+](?=[ \t])|\d{1,3}[.)](?=[ \t]))[ \t]*/, "");
  }
  return s.replace(/(?<![A-Za-z0-9])[*_]+|[*_]+(?![A-Za-z0-9])/g, "");
}

/** What follows a label: the rest of its line or, when the label stands alone, the next non-blank line. */
function labelBody(lines: readonly string[], i: number, rest: string): string {
  if (rest.trim()) return rest;
  for (let j = i + 1; j < lines.length; j++) if (lines[j].trim()) return lines[j];
  return "";
}

/**
 * The corrective statement: the body's first sentence, plus any markers placed just after its closing
 * punctuation. Closing quotes and brackets after the full stop belong to the sentence (#6223 R3 F2), so a
 * quoted correction cannot borrow the marker of the sentence after it.
 */
function firstStatement(body: string): string {
  const end = /[.!?]["'”’»)\]]*(?=\s|$)/.exec(body);
  if (!end) return body;
  const cut = end.index + end[0].length;
  return body.slice(0, cut) + (/^(?:[ \t]*\[\d+\])*/.exec(body.slice(cut))?.[0] ?? "");
}

/** The citation ids a statement's markers name, as written: the route matches the text, so "01" is not "1". */
const markers = (s: string): string[] => [...s.matchAll(/\[(\d+)\]/g)].map((m) => m[1]);

/**
 * The page of this turn a marker resolves to, or 0. It resolves only when its text is a citation id the
 * route emits and matches (`citationsUsedInAnswer`, ids "1".."n"): "[01]" or "【01】" names no evidence
 * card, so it vouches for nothing (#6223 R3 F4).
 */
function citedPage(id: string, pageCount: number): number {
  const n = Number(id);
  return String(n) === id && n >= 1 && n <= pageCount ? n : 0;
}

/**
 * A body that opens with a self-edit ("Correction: I made a mistake above"), also behind quotes,
 * parentheses or punctuation (#6223 R1 F1). The capitalised forms of the words a manual sentence can
 * start with ("That valve", "Above 40 °C") keep main's reading and are not self-edits.
 */
const SELF_EDIT_LEAD =
  /^[\s"'“”‘’()[\]:;,.-]*(?:I\b|I['’]m\b|[Mm]y\b|[Ss]orry\b|that\b|the (?:above|previous|earlier)\b|above\b|earlier\b|previously\b)/;
/**
 * Self-reference anywhere in a technical-term correction's statement ("Fault correction: the value I gave
 * above was wrong, use 10 A [1]."). Main withholds every "<term> correction:", so this stricter reading can
 * withhold an ordinary manual sentence ("the fuse above the terminal") but never releases less than main.
 */
const SELF_REFERENCE =
  /(?<![\w'’])I(?:['’](?:m|ve|d|ll))?(?![\w'’/-])|\b(?:me|my|myself|sorry|apologi[sz]e[sd]?|apologies|mistake|misspoke|meant|wrong|incorrect(?:ly)?|previous(?:ly)?|earlier|above)\b/i;

/**
 * "correction:" closing a technical term ("Power factor correction:", "**Fault correction:**", "error
 * correction:") is answer content (#6194) only when the page the corrective statement itself cites uses
 * that exact term. The term is the word directly before "correction:", separated only by spaces or tabs,
 * so a clause break in front ("Wait, correction:", "(Correction:") still marks a self-edit; a
 * line-start-only rule was tried and reverted for missing exactly those two. Words that announce an edit
 * ("Minor correction:", "Actually correction:") are never terms, even if a manual happens to use them.
 */
const NOT_A_TERM =
  "(?:wait|actually|sorry|oops|ok|okay|so|no|yes|and|but|also|then|now|here|one|a|an|the|my|our|this|that|" +
  "quick|small|minor|slight|tiny|important|edit|update|self|another|further|final|last|first|second)";
const TERM_LABEL = new RegExp(`(?<![A-Za-z0-9-])(?!${NOT_A_TERM}[ \\t])([A-Za-z][A-Za-z0-9-]*)[ \\t]+correction:`, "gi");

/**
 * One model-visible passage of the page uses "<term> correction" as whole words (#6223 R2 F1). A hyphen
 * joins words in the page as it does in the answer's term, so "Earth-fault correction" does not vouch for
 * "Fault correction" (R3 F6).
 */
function pageUsesTerm(passages: readonly string[], term: string): boolean {
  const phrase = new RegExp(`(?<![a-z0-9-])${term.toLowerCase().replace(/[^a-z0-9]/g, "\\$&")} correction(?![a-z0-9])`);
  return passages.some((p) => phrase.test(p.toLowerCase().replace(/\s+/g, " ")));
}

/**
 * The scan copy with every correction label that is answer content removed; the answer itself is untouched.
 *
 *  - A manual's own "Correction:" label at the start of a line (native reviews 3 and 4, F15): its body,
 *    on the same line or the next non-blank one, must not open with a self-edit and must carry a marker
 *    that resolves on this turn (any marker when the caller passes no pages, as on main).
 *  - A technical-term label (#6194): the corrective statement, its body's first sentence, must carry a
 *    marker whose page uses the term in one of its passages (R2 F1/F2), and must hold no self-reference.
 *    Without the per-citation pages there is no evidence, so the exception does not apply.
 */
function withoutCorrectionLabels(text: string, ctx: HygieneContext): string {
  const pages = ctx.citedPages;
  // Every line break JavaScript's ^ honours on main (CRLF, a bare CR, U+2028/U+2029) starts a line here
  // too, so a provider's line endings can neither hide a next-line citation (R1 F3) nor merge two lines.
  const lines = text.split(/\r\n?|[\n\u2028\u2029]/).map(visibleLine);
  return lines
    .map((line, i) => {
      let out = line;
      // Leading spaces or tabs are allowed, as on main: an indented label under a numbered step (R3 F5).
      const label = /^[ \t]*Correction:/.exec(line);
      if (label) {
        const body = labelBody(lines, i, line.slice(label[0].length));
        const resolves = markers(body).some((id) => pages === undefined || citedPage(id, pages.length) > 0);
        if (!SELF_EDIT_LEAD.test(body) && resolves) out = line.slice(label[0].length);
      }
      if (pages === undefined) return out;
      return out.replace(TERM_LABEL, (m: string, term: string, offset: number, s: string) => {
        const statement = firstStatement(labelBody(lines, i, s.slice(offset + m.length)));
        if (SELF_EDIT_LEAD.test(statement) || SELF_REFERENCE.test(statement)) return m;
        const vouched = markers(statement).some((id) => {
          const n = citedPage(id, pages.length);
          return n > 0 && pageUsesTerm(pages[n - 1], term);
        });
        return vouched ? "" : m;
      });
    })
    .join("\n");
}

export function checkAnswerHygiene(text: string, ctx: HygieneContext): HygieneVerdict {
  const markerText = withoutCorrectionLabels(text, ctx);
  for (const marker of DRAFT_MARKERS) {
    if (marker.test(markerText)) return { ok: false, code: "draft_marker", detail: marker.source };
  }
  const expected = expectedScripts(ctx);
  const evidence = (ctx.sources ?? []).join("\n");
  for (const [group, cls] of SCRIPT_PATTERNS) {
    if (expected.has(group)) continue;
    const unexpected = (text.match(new RegExp(`[${cls}]+`, "gu")) ?? []).filter((run) => !evidence.includes(run));
    // `detail` is logged: closed vocabulary only (script group + count). Never the candidate's own text,
    // which can carry a technician's or a source's private words.
    if (unexpected.length > 0) return { ok: false, code: "unexpected_script", detail: `${group}x${unexpected.length}` };
  }
  return { ok: true };
}

/**
 * Shown instead of a candidate that failed hygiene and has no clean quoted recovery. It says what
 * happened: the REPLY could not be shown. It makes no claim about the manuals, so it is never
 * recorded as "not found in the selected sources".
 */
export const OUTPUT_HYGIENE_FAILURE_TEXT =
  "I could not produce a clean reply this time, so I am not showing it. This says nothing about your manuals — please ask again.";

/** The live and replayed `status` message of a turn whose reply failed hygiene. */
export const OUTPUT_HYGIENE_STATUS_MESSAGE = "I could not produce a clean reply this time. Please ask again.";

/** A quoted recovery, if the candidate ends in a quoted passage worth releasing; the caller re-checks it. */
export function quotedRecovery(text: string): string | null {
  const m = text.match(/"([^"]+)"\s*$/);
  return m && m[1].length > 20 ? m[1] : null;
}
