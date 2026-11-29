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
 * A manual's own corrective-action label ("**Correction:** Inspect the cable [1]."): capitalised, at the
 * start of a line (also as a Markdown heading, quote, bullet or numbered item), citing a source on its
 * own line or, when the label stands alone, on the next non-blank line, and not followed by a self-edit
 * ("Correction: I made a mistake above"). Such a label is answer content, not drafting residue (native
 * review 3/4 F15); a bare, uncited "correction: F081 is Type 2." still is.
 */
const SELF_EDIT = "(?:I\\b|I'm\\b|my\\b|sorry\\b|that\\b|the (?:above|previous|earlier)\\b|above\\b|earlier\\b|previously\\b)";
const CORRECTION_LABEL_RE = new RegExp(
  "^[ \\t>*#-]*(?:\\d{1,3}[.)][ \\t]+)?(?:\\*\\*|__)?Correction:(?:\\*\\*|__)?" +
    `(?![\\s*_]*${SELF_EDIT})` +
    "(?=[^\\n]*\\[\\d+\\]|[ \\t*_]*\\n(?:[ \\t]*\\n)*[^\\n]*\\[\\d+\\])",
  "gm",
);

/**
 * "correction:" closing an ordinary technical term ("Power factor correction:", "**Fault correction:**",
 * "error correction:") is answer content, under the same citation and no-self-edit conditions as the label
 * above (#6194). The term is the word directly before "correction:", separated only by spaces or tabs, so a
 * clause break in front ("Wait, correction:", "(Correction:") still marks a self-edit. A line-start-only rule
 * was tried and reverted for missing exactly those two. Words that announce an edit rather than name a
 * technique ("Minor correction:", "Actually correction:") are not terms.
 */
const NOT_A_TERM =
  "(?:wait|actually|sorry|oops|ok|okay|so|no|yes|and|but|also|then|now|here|one|a|an|the|my|our|this|that|" +
  "quick|small|minor|slight|tiny|important|edit|update|self|another|further|final|last|first|second)";
const TERM_CORRECTION_RE = new RegExp(
  `(?<![A-Za-z0-9-])(?!${NOT_A_TERM}[ \\t])[A-Za-z][A-Za-z0-9-]*[ \\t]+correction:(?:\\*\\*|__)?` +
    `(?![\\s*_]*${SELF_EDIT})` +
    "(?=[^\\n]*\\[\\d+\\]|[ \\t*_]*\\n(?:[ \\t]*\\n)*[^\\n]*\\[\\d+\\])",
  "gi",
);

export function checkAnswerHygiene(text: string, ctx: HygieneContext): HygieneVerdict {
  const markerText = text.replace(CORRECTION_LABEL_RE, "").replace(TERM_CORRECTION_RE, "");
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
