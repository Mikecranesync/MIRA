/**
 * Answer-shape rules shared by chat routes and the Notebook history reader.
 */
import type { EvidenceCitation } from "@/lib/notebook-chat-types";

/** Isolation written into the step it belongs to, on every answer — not only
 *  when a hazard keyword fires. One clause at the step, never a lecture. */
export const ISOLATION_STEP_RULE =
  "SAFETY IN THE STEPS: whenever a step opens an enclosure, touches conductors, reaches into " +
  "machinery or releases stored energy (pressure, springs, gravity, capacitors), state the " +
  "isolation and verification condition inline in THAT step — e.g. 'with the drive locked out and " +
  "the DC bus confirmed dead with a meter, check…'. Write the verification without a voltage " +
  "number: a number there reads as a machine rating. One clause per step; no separate safety lecture. " +
  // #4122: the rule above said when to isolate and nothing about steps that need
  // power, so the model wrote both conditions into one step ("restore power with
  // the lockout in place", "powered but locked out", "measure the output while it
  // runs" under a lockout clause) — staging, both graders, all 3 isolation reps.
  "A step is EITHER isolated OR energized, never both: never write 'restore power with the lockout " +
  "in place', 're-energize under lockout', or a live reading inside a locked-out step. Absence of " +
  "voltage is verified with the equipment still locked out, using a meter proven on a known source — " +
  "never by re-energizing. If a check genuinely needs power (a live reading, a firmware load, a test " +
  "run), make it its own later step that says the lockout is removed and power restored by a " +
  "qualified person under the site's energized-work procedure; if it can be done de-energized, keep " +
  "it de-energized.";

export function withStepSafety(systemPrompt: string): string {
  return `${systemPrompt}\n\n${ISOLATION_STEP_RULE}`;
}

// A provider marker sits on one line: a "【" left open at a line end is ordinary text, so it can
// never swallow the lines (or the code block) that follow it (#6471 r1 F4).
const PROVIDER_CITATION = /【[ \t]*(\d+)[ \t]*(?:†[^】\n]*)?】/g;
const ANSWER_CITATION = new RegExp(String.raw`([ \t]*)(?:(?<![A-Za-z0-9_])\[(\d+)\](?!\()|${PROVIDER_CITATION.source})`, "g");

/** Providers emit their own citation markers ("【2†L3-L4】", "【2】"). Normalize
 *  every form to the [n] the UI and citation selection understand, separating
 *  markers attached to an identifier so subsequent passes never mistake them
 *  for PLC array indices (#4032). */
export function normalizeCitationMarkers(text: string): string {
  return text
    .replace(new RegExp(`(?<=[A-Za-z0-9_])${PROVIDER_CITATION.source}`, "g"), " [$1]")
    .replace(PROVIDER_CITATION, "[$1]");
}

const CONTAINER_FENCE_OPEN_RE =
  /^((?: {0,3}> ?)*(?: {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?: {0,3}> ?)*)?[ \t]*)(`{3,}|~{3,})([^\n]*)$/;

function stripBlockquoteMarkers(line: string, maxDepth: number): { depth: number; rest: string } {
  let rest = line;
  let depth = 0;
  while (depth < maxDepth) {
    const m = /^ {0,3}> ?/.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
    depth++;
  }
  return { depth, rest };
}

function stripProseCitations(prose: string, ids: ReadonlySet<string>): string {
  return prose.replace(
    ANSWER_CITATION,
    (_marker, spacing: string, plainId: string | undefined, providerId: string | undefined, offset: number, source: string) => {
      const id = plainId ?? providerId;
      if (id === undefined || !ids.has(id)) return "";
      const prefix =
        !spacing && providerId !== undefined && offset > 0 && /[A-Za-z0-9_]/.test(source[offset - 1])
          ? " "
          : spacing;
      return `${prefix}[${id}]`;
    },
  );
}

type TextSpan = { kind: "prose" | "code"; text: string };

const TRAILING_PROSE_HOLD_RE = /[ \t]*(?:\[\d*\]?|【[^】\n]*)$|[ \t]+$/;
const FENCE_PREFIX_RE =
  /^(?: {0,3}> ?)*(?: {0,3}(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(?: {0,3}> ?)*)?|\d{1,9}))?[ \t]*(?: {0,3}>?|`|``|~|~~)?$/;
const LIST_ITEM_RE = /^([ \t]*)([-*+]|(\d{1,9})[.)])([ \t]+)\S/;
const HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE_START_RE = /^[ \t]*(?:`{3,}|~{3,})/;

function fenceOpener(line: string): RegExpExecArray | null {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  const open = CONTAINER_FENCE_OPEN_RE.exec(clean);
  // CommonMark: a backtick fence's info string cannot contain a backtick.
  return open && (open[2][0] === "~" || !open[3].includes("`")) ? open : null;
}

/** A provider marker opened on the last line of `text` and not yet closed. */
function hasUnclosedProviderMarker(text: string): boolean {
  const open = text.lastIndexOf("【");
  return open !== -1 && !/[】\n]/.test(text.slice(open + 1));
}

function couldBeFenceOpenerPrefix(line: string): boolean {
  if (fenceOpener(line)) return true;
  if (line.endsWith("\r")) return false;
  return FENCE_PREFIX_RE.test(line);
}

/** Columns of leading whitespace, a tab counting to the next multiple of four. */
function indentColumns(line: string): number {
  let cols = 0;
  for (const c of line) {
    if (c === " ") cols++;
    else if (c === "\t") cols += 4 - (cols % 4);
    else break;
  }
  return cols;
}

/** How many blockquote markers open the line. */
function quoteDepthOf(line: string): number {
  return stripBlockquoteMarkers(line, Number.MAX_SAFE_INTEGER).depth;
}

/** The line with every leading blockquote marker removed. */
function withoutBlockquotes(line: string): string {
  return stripBlockquoteMarkers(line, Number.MAX_SAFE_INTEGER).rest;
}

/** A list item that opens on this line: its marker's column and its content's column, or null.
 *  `interrupting` applies the renderer's rule that only a bullet or "1." may open a list on a line
 *  that directly follows other text. */
function listItem(line: string, interrupting: boolean): { marker: number; content: number } | null {
  const m = LIST_ITEM_RE.exec(line);
  if (!m) return null;
  if (interrupting && m[3] !== undefined && Number(m[3]) !== 1) return null;
  const marker = indentColumns(m[1]);
  return { marker, content: marker + m[2].length + (m[4].length > 4 ? 1 : m[4].length) };
}

/**
 * The ONE scanner that splits Markdown into prose and code, fed in deltas. Whole-text callers push
 * the text once and flush, so batch and streaming cannot disagree (#6471 r1 F2/F4). It follows
 * the renderer's Markdown rules for the cases that decide whether a `[n]` is a citation:
 *  - fenced blocks (backtick/tilde), including inside blockquotes and list items; an unclosed
 *    fence ends where its blockquote or list item ends (F2);
 *  - indented code: four columns past the enclosing list item's content, after a blank line (F3).
 *    An indented paragraph continuation or list continuation is prose;
 *  - inline spans: a backtick run closed by an equal run before the paragraph ends.
 * Prose is released only at points that cannot split a `[n]` or a one-line provider marker.
 */
function createSpanScanner(): { push: (delta: string) => TextSpan[]; flush: () => TextSpan[] } {
  let pending = "";
  /** `pending` starts at the start of a line. */
  let atLineStart = true;
  /** Characters of `pending` already known to be prose but held for a marker that may still close. */
  let scanFrom = 0;
  let fence: { ch: string; len: number; bqDepth: number; minIndent: number } | null = null;
  /** The rest of the current line is indented code. */
  let inCodeLine = false;
  /** The previous line was paragraph text, so an indented line after it continues the paragraph. */
  let inParagraph = false;
  /** Content columns of the open list items, outermost first. */
  const lists: number[] = [];
  /** The text line being read, for the bookkeeping done when it ends. */
  let currentLine = "";
  /** Blockquote depth of the block being read. A quote is its own container: entering or
   *  leaving one ends the paragraph and any list around it. */
  let quoteDepth = 0;
  /** The previous line was indented code, or lazily continued a quoted paragraph: like paragraph
   *  text, neither can be interrupted by a numbered item that does not start at 1. */
  let afterIndented = false;
  let afterLazy = false;
  const listColumn = () => lists.at(-1) ?? 0;
  const enterQuote = (depth: number) => {
    if (depth === quoteDepth) return;
    quoteDepth = depth;
    inParagraph = false;
    lists.length = 0;
  };

  function endTextLine(raw: string): void {
    const clean = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const body = withoutBlockquotes(clean);
    const depth = quoteDepthOf(clean);
    if (!/\S/.test(body)) {
      enterQuote(depth);
      inParagraph = false;
      afterIndented = false;
      afterLazy = false;
      return;
    }
    const plain = !HEADING_RE.test(body) && !THEMATIC_BREAK_RE.test(body);
    // Fewer markers on plain text right after quoted paragraph text is a lazy continuation of it.
    const leftQuote = depth < quoteDepth;
    const lazy = leftQuote && inParagraph && plain && listItem(body, afterLazy) === null;
    if (!lazy) enterQuote(depth);
    const indent = indentColumns(body);
    const interrupting = (inParagraph || afterIndented) && lists.length === 0 && (!leftQuote || afterLazy);
    afterIndented = false;
    afterLazy = lazy;
    const item = indent < listColumn() + 4 ? listItem(body, interrupting) : null;
    if (item) {
      while (lists.length > 0 && listColumn() > item.marker) lists.pop();
      lists.push(item.content);
      inParagraph = true;
      return;
    }
    // A line left of the item's content ends the item, unless it lazily continues its paragraph.
    if (!(inParagraph && plain)) while (lists.length > 0 && indent < listColumn()) lists.pop();
    inParagraph = plain;
  }

  /** Where the paragraph holding an inline run ends: the next blank line or line that opens a
   *  block. -1 while more text is needed to tell. */
  function paragraphLimit(from: number, final: boolean): number {
    const runLineStart = pending.lastIndexOf("\n", from - 1) + 1;
    const runLine = (runLineStart === 0 ? currentLine : "") + pending.slice(runLineStart, from);
    const runDepth = Math.max(quoteDepthOf(runLine), runLineStart === 0 ? quoteDepth : 0);
    let lineStart = pending.indexOf("\n", from);
    while (lineStart !== -1) {
      lineStart += 1;
      const lineEnd = pending.indexOf("\n", lineStart);
      const line = pending.slice(lineStart, lineEnd === -1 ? pending.length : lineEnd);
      if (lineEnd === -1 && !final && (couldBeFenceOpenerPrefix(line) || !/\S/.test(line))) return -1;
      const body = withoutBlockquotes(line.endsWith("\r") ? line.slice(0, -1) : line);
      if (
        !/\S/.test(body) ||
        quoteDepthOf(line) > runDepth ||
        HEADING_RE.test(body) ||
        THEMATIC_BREAK_RE.test(body) ||
        FENCE_START_RE.test(body) ||
        (indentColumns(body) < listColumn() + 4 && listItem(body, lists.length === 0) !== null)
      ) {
        return lineStart;
      }
      lineStart = lineEnd;
    }
    return final ? pending.length : -1;
  }

  function drain(final: boolean): TextSpan[] {
    const out: TextSpan[] = [];
    const take = (kind: TextSpan["kind"], length: number, block = false) => {
      if (length <= 0) return;
      const text = pending.slice(0, length);
      pending = pending.slice(length);
      scanFrom = Math.max(0, scanFrom - length);
      out.push({ kind, text });
      atLineStart = text.endsWith("\n");
      if (block) {
        // A fence or indented-code line: never paragraph text.
        inParagraph = false;
        afterIndented = fence === null;
        afterLazy = false;
        currentLine = "";
        return;
      }
      const lines = text.split("\n");
      lines.forEach((part, index) => {
        currentLine += part;
        if (index < lines.length - 1) {
          endTextLine(currentLine);
          currentLine = "";
        }
      });
    };

    while (pending.length > 0) {
      const nl = pending.indexOf("\n");

      if (fence !== null) {
        if (nl === -1 && !final) break;
        const rawLine = nl === -1 ? pending : pending.slice(0, nl);
        const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        const { depth, rest } = stripBlockquoteMarkers(cleanLine, fence.bqDepth);
        const outdented = rest.trim() !== "" && indentColumns(rest) < fence.minIndent;
        if ((fence.bqDepth > 0 && depth < fence.bqDepth) || outdented) {
          // The blockquote or list item ended without a closing fence: this line is not code.
          fence = null;
          continue;
        }
        const trimmed = rest.trim();
        // `minIndent` is the active list container's content column, not the
        // opening fence's visual indentation. CommonMark allows up to three
        // additional columns inside that container.
        const closes =
          indentColumns(rest) - fence.minIndent <= 3 &&
          trimmed.length >= fence.len &&
          [...trimmed].every((c) => c === fence!.ch);
        take("code", nl === -1 ? pending.length : nl + 1, true);
        if (closes) fence = null;
        continue;
      }

      if (inCodeLine) {
        take("code", nl === -1 ? pending.length : nl + 1, true);
        if (nl !== -1) inCodeLine = false;
        continue;
      }

      if (atLineStart && scanFrom === 0) {
        const line = nl === -1 ? pending : pending.slice(0, nl);
        if (nl === -1 && !final && (couldBeFenceOpenerPrefix(line) || !/\S/.test(line))) break;
        const body = withoutBlockquotes(line.endsWith("\r") ? line.slice(0, -1) : line);
        if (/\S/.test(body)) {
          const indent = indentColumns(body);
          const depth = quoteDepthOf(line);
          // Outside the quote with no paragraph to continue lazily: the quote has ended.
          if (depth < quoteDepth && !inParagraph) enterQuote(depth);
          // A deeper quote is a new container: no paragraph to continue, no list around it.
          const fresh = depth > quoteDepth;
          if ((fresh || !inParagraph) && indent >= (fresh ? 0 : listColumn()) + 4) {
            enterQuote(depth);
            inCodeLine = nl === -1;
            take("code", nl === -1 ? pending.length : nl + 1, true);
            continue;
          }
          const open = nl !== -1 || final ? fenceOpener(line) : null;
          if (open) {
            enterQuote(depth);
            const prefix = open[1] ?? "";
            const ownItem = listItem(`${withoutBlockquotes(prefix)}x`, false);
            if (ownItem) {
              while (lists.length > 0 && listColumn() > ownItem.marker) lists.pop();
              lists.push(ownItem.content);
            } else {
              while (lists.length > 0 && indent < listColumn()) lists.pop();
            }
            fence = {
              ch: open[2][0],
              len: open[2].length,
              bqDepth: (prefix.match(/>/g) ?? []).length,
              minIndent: listColumn(),
            };
            take("code", nl === -1 ? pending.length : nl + 1, true);
            continue;
          }
        }
      }

      const nlPos = pending.indexOf("\n", scanFrom);
      const tickPos = pending.indexOf("`", scanFrom);

      if (nlPos === -1 && tickPos === -1) {
        if (final) {
          take("prose", pending.length);
          break;
        }
        const hold = pending.match(TRAILING_PROSE_HOLD_RE)?.[0] ?? "";
        if (hold.length === pending.length) break;
        take("prose", pending.length - hold.length);
        break;
      }

      if (nlPos !== -1 && (tickPos === -1 || nlPos < tickPos)) {
        take("prose", nlPos + 1);
        continue;
      }

      // Prose before the backticks can go now, unless it holds a provider marker that may still close.
      if (tickPos > 0 && !hasUnclosedProviderMarker(pending.slice(0, tickPos))) {
        take("prose", tickPos);
        continue;
      }
      let runEnd = tickPos;
      while (runEnd < pending.length && pending[runEnd] === "`") runEnd++;
      if (runEnd === pending.length && !final) break;
      const ticks = runEnd - tickPos;
      // An inline span cannot run past the end of its paragraph.
      const paragraphEnd = paragraphLimit(runEnd, final);
      const limit = paragraphEnd === -1 ? pending.length : paragraphEnd;
      let search = runEnd;
      let closeEnd = -1;
      let undecided = false;
      while (search < limit) {
        const nextTick = pending.indexOf("`", search);
        if (nextTick === -1 || nextTick >= limit) break;
        let closeRunEnd = nextTick;
        while (closeRunEnd < pending.length && pending[closeRunEnd] === "`") closeRunEnd++;
        const runLen = closeRunEnd - nextTick;
        if (closeRunEnd === pending.length && !final && runLen <= ticks) {
          undecided = true;
          break;
        }
        if (runLen === ticks) {
          closeEnd = closeRunEnd;
          break;
        }
        search = closeRunEnd;
      }
      if (closeEnd !== -1) {
        take("prose", tickPos);
        take("code", closeEnd - tickPos);
        continue;
      }
      if (!final && (undecided || paragraphEnd === -1)) break;
      // No closing run in this paragraph: the backticks are ordinary text.
      scanFrom = runEnd;
    }

    return out;
  }

  return {
    push(delta: string): TextSpan[] {
      if (!delta) return [];
      pending += delta;
      return drain(false);
    },
    flush(): TextSpan[] {
      return drain(true);
    },
  };
}

/** Split Markdown text into alternating prose and code spans. Shared by citation stripping and
 *  source selection so a literal `[n]` inside code never counts as a citation (#6405, #6422, #6442). */
function splitProseAndCode(text: string): TextSpan[] {
  const scanner = createSpanScanner();
  const spans: TextSpan[] = [];
  for (const span of [...scanner.push(text), ...scanner.flush()]) {
    const last = spans.at(-1);
    if (last && last.kind === span.kind) last.text += span.text;
    else spans.push({ ...span });
  }
  return spans;
}

/** Keep the answer's original numbering, and remove markers with no shipped source while leaving
 *  code untouched (#6405, #6422). It IS the streaming stripper fed one delta, so the two agree. */
export function stripOrphanCitationMarkers(
  text: string,
  citations: readonly { citationId: string }[] = [],
): string {
  const stripper = createStreamingOrphanCitationStripper(citations);
  return stripper.push(text) + stripper.flush();
}

/** Streaming cleanup of citation markers with no shipped source: code state is carried across
 *  provider deltas, so a literal `[n]` in code survives any chunk boundary (#6443). */
export function createStreamingOrphanCitationStripper(
  citations: readonly { citationId: string }[] = [],
): { push: (delta: string) => string; flush: () => string } {
  const ids = new Set(citations.map((citation) => citation.citationId));
  const scanner = createSpanScanner();
  let followsIdentifier = false;
  const clean = (spans: TextSpan[]): string => {
    let out = "";
    for (const span of spans) {
      if (span.kind === "code") {
        out += span.text;
      } else {
        const boundary = followsIdentifier ? "x" : "";
        out += stripProseCitations(boundary + span.text, ids).slice(boundary.length);
      }
      followsIdentifier = /[A-Za-z0-9_]/.test(span.text.at(-1) ?? "");
    }
    return out;
  };
  return {
    push: (delta: string) => clean(scanner.push(delta)),
    flush: () => clean(scanner.flush()),
  };
}

/** Citation-entailment (lite): keep only citations the answer actually used via
 *  a prose [n] marker, ignoring literal `[n]` inside inline or fenced code
 *  (#6442). Kills "cite a retrieved page that didn't support anything". */
export function citationsUsedInAnswer<C extends { citationId: string }>(answer: string, citations: readonly C[]): C[] {
  const used = new Set<string>();
  for (const span of splitProseAndCode(answer)) {
    if (span.kind !== "prose") continue;
    for (const m of span.text.matchAll(ANSWER_CITATION)) {
      const id = m[2] ?? m[3];
      if (id !== undefined) used.add(id);
    }
  }
  return citations.filter((c) => used.has(c.citationId));
}

// ONE copy of the refusal pattern, shared by isRefusal, sentenceIsRefusal and the
// answer_gate span fields, so the three can never drift apart.
const REFUSAL_PHRASE_RE =
  /\b(could|couldn'?t|can'?t|cannot|do(?:es)? not|don'?t)\b[^.]*\b(find|contain|include|have|see|specify|state|list|give|provide|mention|show|cover)\b/;
// #4514 (2026-10-19 stranger walk): "The loaded excerpts do not SAY whether…" and
// "…do not DEFINE fault 39…" were persisted as `answered`. These verbs are also
// ordinary diagnostic language ("could indicate a fault", "this LED does not indicate
// a fault"), so they count ONLY when the evidence itself is the subject of the
// negation, or the assistant states it cannot (Codex F1 on #4532).
const EVIDENCE_SUBJECT_REFUSAL_RE =
  /\b(excerpts?|sources?|references?|documents?|documentation|manuals?|pages?|data ?sheets?|materials?)\s+(?:[a-z'-]+\s+){0,2}(?:do(?:es)? not|don't|doesn't|did not|didn't)\s+(?:[a-z'-]+\s+){0,2}(?:say|define|identify|confirm|describe|explain|indicate)\b/;
const NOT_IN_MANUAL_RE =
  /\b(?:not|(?:is|are|was|were)n't)\s+(?:(?:listed|documented|covered|shown|specified|mentioned|included|found)\s+)?(?:in|by)\s+(?:(?:the|these|this|those|any|a|selected|provided|supplied|loaded|available)\s+){0,3}(?:manuals?|excerpts?|sources?|references?|documents?|documentation|data\s*sheets?)\b/;
const FIRST_PERSON_REFUSAL_RE =
  /\b(?:i|we)\s+(?:can't|cannot|could not|couldn't|am unable to|was unable to|'m unable to)\s+(?:[a-z'-]+\s+){0,2}(?:say|define|identify|confirm|describe|explain|indicate)\b/;
const EVIDENCE_PHRASE_RE =
  /\b(excerpts?|sources?|references?|documents?|documentation|manuals?|data ?sheets?|ratings?|specifications?|specs?|provided|supplied|selected|information)\b/;
/** Lowercase with typographic apostrophes folded to ASCII (#4032 class: the model
 *  writes "can\u2019t"), for the refusal patterns. */
function refusalText(text: string): string {
  return normalizeCitationMarkers(text)
    .replace(/\[\d+\]/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'");
}
/** A sentence that OPENS with "don't / do not / never" is an instruction to the
 *  technician ("Don't open the cover until the bus has discharged…"); that opening
 *  negation is not the model declining, and "cover"/"show"/"see" after it read as a
 *  refusal before this. Only the opening negation WORD is neutralized — everything
 *  after it is still checked, so "Do not reset the drive because I cannot find the
 *  procedure in the supplied manual" (any connector: ; , : because, dash) is still a
 *  refusal (Codex F2 r1 and r2 on #4532). */
const IMPERATIVE_NEGATION_RE = /^(?:please\s+)?(?:do not|don't|never)\b/;
/** Any refusal phrase in already-folded text, sentence by sentence. */
function refusalPhraseIn(folded: string): boolean {
  return folded.split(/(?<=[.!?])\s+/).some((raw) => {
    const sentence = raw.trim().replace(IMPERATIVE_NEGATION_RE, "");
    return (
      REFUSAL_PHRASE_RE.test(sentence) ||
      EVIDENCE_SUBJECT_REFUSAL_RE.test(sentence) ||
      NOT_IN_MANUAL_RE.test(sentence) ||
      FIRST_PERSON_REFUSAL_RE.test(sentence)
    );
  });
}

export function isRefusal(answer: string): boolean {
  // Verb list extended 2026-09-22 (staging trace d324d936…): "the supplied
  // references do not SPECIFY the supply voltage" is an honest refusal too,
  // and was persisted as `answered` with a general badge. The refusal regex
  // is the ONLY thing that turns a served refusal into insufficient_evidence.
  const a = refusalText(answer);
  // Explicit missing-manual wording still controls a lengthy reply. The cited
  // partial-answer check below can preserve any separate, supported answer.
  return NOT_IN_MANUAL_RE.test(a) || (refusalPhraseIn(a) && EVIDENCE_PHRASE_RE.test(a) && a.length < 400);
}

/** The refusal pattern applied to ONE sentence, without `isRefusal`'s
 *  whole-answer length bound. Used to separate a limitation clause from the
 *  rest of an answer (#3953). */
function sentenceIsRefusal(sentence: string): boolean {
  const a = refusalText(sentence);
  return refusalPhraseIn(a) && EVIDENCE_PHRASE_RE.test(a);
}

/** Minimum characters of cited, non-limitation prose before a turn counts as
 *  having answered something. A bare "[1]." is not an answer. */
const MIN_CITED_ANSWER_CHARS = 25;

/**
 * #3953 — does this answer ASSERT something and cite a shipped source, beside
 * its limitation sentence? Drop every sentence that trips the refusal pattern;
 * if what remains is substantive AND uses an `[n]` that resolves to a citation
 * actually being shipped, the turn answered and then qualified itself. That is
 * not a refusal.
 *
 * Live case (acceptance run 35721520600, trace 7b32662ba5099656): "The PLC
 * exposes three tags … [1]. The reference only lists the tag names; it does not
 * provide definitions." The second sentence tripped the whole-text regex, so
 * the turn was recorded as `insufficient_evidence`, its citation stripped and
 * its badge downgraded to general — for an answer that was genuinely grounded.
 *
 * The citation requirement is what protects genuine refusals: a refusal whose
 * only `[n]` sits INSIDE the limitation clause has nothing left after the drop,
 * and an invented `[9]` resolves to no shipped citation. Exported for tests.
 */
/** Source-attribution, evidence-availability, search-meta, or scope-limitation
 *  statements describe what was searched or loaded rather than answering the
 *  technician's question, so a citation on one must never override a refusal
 *  (#6422 R2 F1). */
const EVIDENCE_META_CLAUSE_RE = new RegExp(
  [
    String.raw`\bonly\s+(?:[a-z0-9/_-]+\s+){0,4}(?:excerpts?|sources?|references?|documents?|documentation|manuals?|pages?|data ?sheets?|materials?)\b`,
    String.raw`\b(?:is|are|was|were)\s+(?:the\s+)?(?:only\s+)?(?:available|provided|supplied|selected|loaded|attached|uploaded)\b`,
    String.raw`\b(?:excerpts?|sources?|references?|documents?|documentation|manuals?|pages?|data ?sheets?|materials?)\s+(?:is|are|was|were)\s+(?:the\s+)?(?:only\b|available\b|provided\b|supplied\b|selected\b|loaded\b|attached\b|uploaded\b)`,
    String.raw`\b(?:i|we)\s+(?:checked|searched|reviewed|looked\s+(?:at|in|through)|examined|inspected|found\s+only|have\s+only)\b`,
    String.raw`\b(?:only|merely)\s+(?:lists?|mentions?|covers?|contains?|includes?|shows?|has|discusses?|describes?)\b`,
    String.raw`^(?:according\s+to|based\s+on|per|from|in|see)\s+(?:the\s+)?(?:supplied|provided|selected|attached|loaded|available)?\s*(?:excerpts?|sources?|references?|documents?|documentation|manuals?|pages?|data ?sheets?|materials?)\b[^,;:]*$`,
  ].join("|"),
  "i",
);

function isEvidenceMetaStatement(clause: string): boolean {
  const plain = refusalText(clause);
  if (!EVIDENCE_PHRASE_RE.test(plain)) return false;
  return EVIDENCE_META_CLAUSE_RE.test(plain);
}

/** The answer with every code span's punctuation neutralized, length unchanged. Code is found on
 *  the intact answer, so nothing that later splits it into sentences or clauses can cut a code
 *  span open and read its literal `[n]`, `;` or `.` as prose (#6471 r1 F1). */
function maskCodeSpans(answer: string): string {
  return splitProseAndCode(answer)
    .map((span) => (span.kind === "code" ? span.text.replace(/[^A-Za-z0-9\s]/g, "_") : span.text))
    .join("");
}

export function isCitedPartialAnswer(answer: string, citations: readonly { citationId: string }[]): boolean {
  // Some providers put citation markers after the period (inline or on a
  // wrapped line). Attach those markers to the preceding claim before removing
  // the sentences that express a refusal, and require the surviving cited span
  // itself to contain a substantive claim.
  const normalized = normalizeCitationMarkers(maskCodeSpans(answer)).replace(
    /([.!?])((?:\s*\[\d+\](?!\())+)(?=[\s.!?]|$)/g,
    (_match, punct: string, markers: string) => ` ${markers.trim().replace(/\s+/g, " ")}${punct}`,
  );
  const kept: string[] = [];
  for (const sentence of normalized.split(/(?<=[.!?])\s+/)) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    if (!trimmed.includes(";")) {
      if (!sentenceIsRefusal(trimmed) && !isEvidenceMetaStatement(trimmed)) {
        kept.push(trimmed);
      }
      continue;
    }
    const clauses = trimmed.split(/;\s+/).map((c) => c.trim()).filter(Boolean);
    const sentenceHasEvidence = EVIDENCE_PHRASE_RE.test(refusalText(trimmed));
    // If any clause is a pronoun-led / dependent refusal (refusal phrasing
    // without its own evidence noun, inheriting the evidence subject across
    // the semicolon), drop the whole sentence.
    if (
      sentenceHasEvidence &&
      clauses.some((clause) => {
        const folded = refusalText(clause);
        return refusalPhraseIn(folded) && !EVIDENCE_PHRASE_RE.test(folded);
      })
    ) {
      continue;
    }
    const hasRefusalClause = clauses.some((clause) => sentenceIsRefusal(clause));
    for (const clause of clauses) {
      if (sentenceIsRefusal(clause) || isEvidenceMetaStatement(clause)) continue;
      // When a semicolon sentence contains a refusal clause, any salvaged
      // sibling clause must independently provide technical guidance/facts
      // rather than merely attributing or describing the source document.
      if (hasRefusalClause && EVIDENCE_PHRASE_RE.test(refusalText(clause))) continue;
      kept.push(clause);
    }
  }
  const citedFragments = kept.filter((frag) => citationsUsedInAnswer(frag, citations).length > 0);
  if (citedFragments.length === 0) return false;
  return stripOrphanCitationMarkers(citedFragments.join(" "), []).trim().length >= MIN_CITED_ANSWER_CHARS;
}

/**
 * The turn-level refusal decision (#3953). `isRefusal` stays the pure
 * whole-text classifier it was — the observability mirror and every existing
 * caller keep their meaning — and this wraps it with the one exception the
 * live traces showed it needs. Exported for tests.
 */
export function refusalVerdict(
  answer: string,
  ctx: { docGrounded: boolean; citations: readonly { citationId: string }[] },
): boolean {
  if (!isRefusal(answer)) return false;
  return !(ctx.docGrounded && isCitedPartialAnswer(answer, ctx.citations));
}

/** Report the two refusal signals separately in the turn's diagnostics. */
export function refusalSignals(answer: string): { refusalPhraseMatched: boolean; evidencePhraseMatched: boolean } {
  const normalized = refusalText(answer);
  return {
    refusalPhraseMatched: refusalPhraseIn(normalized),
    evidencePhraseMatched: EVIDENCE_PHRASE_RE.test(normalized),
  };
}

/** Historical citation entries carry the source document and its answer-local number. */
export function isNotebookCitation(entry: unknown): entry is EvidenceCitation {
  return typeof entry === "object" && entry !== null &&
    "citationId" in entry && typeof entry.citationId === "string" &&
    "docId" in entry && typeof entry.docId === "string";
}

/** Older wording can have been saved as answered even when the manual gave no answer. */
export function notebookTurnCitations(answer: string | null, status: string, evidence: readonly unknown[]) {
  if (status !== "answered") return [];
  const citations = evidence.filter(isNotebookCitation);
  if (answer !== null && refusalVerdict(normalizeCitationMarkers(answer), { docGrounded: true, citations })) return [];
  return citations;
}
