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

const PROVIDER_CITATION = /【\s*(\d+)\s*(?:†[^】]*)?】/g;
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

/** Split Markdown text into alternating prose and code spans (fenced
 *  backtick/tilde blocks including blockquote/list containers, plus
 *  matching-run inline backtick spans). Shared by citation stripping and
 *  source selection so literal `[n]` inside code never counts as a citation
 *  (#6405, #6422, #6442). */
function splitProseAndCode(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let proseStart = 0;
  let i = 0;
  const n = text.length;

  while (i < n) {
    // Fenced code blocks at line start, including inside blockquotes and list items.
    if (i === 0 || text[i - 1] === "\n") {
      const lineEnd = text.indexOf("\n", i);
      const rawLine = lineEnd === -1 ? text.slice(i) : text.slice(i, lineEnd);
      const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const open = CONTAINER_FENCE_OPEN_RE.exec(cleanLine);
      if (open) {
        const prefix = open[1] ?? "";
        const fence = open[2] ?? "";
        const info = open[3] ?? "";
        const ch = fence[0];
        const fenceLen = fence.length;
        // CommonMark: backtick fence info strings cannot contain backticks.
        if (ch === "~" || !info.includes("`")) {
          const bqDepth = (prefix.match(/>/g) ?? []).length;
          if (i > proseStart) spans.push({ kind: "prose", text: text.slice(proseStart, i) });
          let scan = lineEnd === -1 ? n : lineEnd + 1;
          let blockEnd = n;
          while (scan < n) {
            const nextNl = text.indexOf("\n", scan);
            const nextRaw = nextNl === -1 ? text.slice(scan) : text.slice(scan, nextNl);
            const nextClean = nextRaw.endsWith("\r") ? nextRaw.slice(0, -1) : nextRaw;
            const { depth, rest } = stripBlockquoteMarkers(nextClean, bqDepth);
            if (bqDepth > 0 && depth < bqDepth) {
              // The blockquote container ended without an explicit closing fence.
              blockEnd = scan;
              break;
            }
            const trimmed = rest.trim();
            if (trimmed.length >= fenceLen && [...trimmed].every((c) => c === ch)) {
              blockEnd = nextNl === -1 ? n : nextNl + 1;
              break;
            }
            if (nextNl === -1) break;
            scan = nextNl + 1;
          }
          spans.push({ kind: "code", text: text.slice(i, blockEnd) });
          i = blockEnd;
          proseStart = i;
          continue;
        }
      }
    }

    // Inline code spans: opening run of N backticks closed by exact run of N backticks.
    if (text[i] === "`") {
      let runEnd = i;
      while (runEnd < n && text[runEnd] === "`") runEnd++;
      const ticks = runEnd - i;
      let search = runEnd;
      let closeEnd = -1;
      while (search < n) {
        const nextTick = text.indexOf("`", search);
        if (nextTick === -1) break;
        let closeRunEnd = nextTick;
        while (closeRunEnd < n && text[closeRunEnd] === "`") closeRunEnd++;
        if (closeRunEnd - nextTick === ticks) {
          closeEnd = closeRunEnd;
          break;
        }
        search = closeRunEnd;
      }
      if (closeEnd !== -1) {
        if (i > proseStart) spans.push({ kind: "prose", text: text.slice(proseStart, i) });
        spans.push({ kind: "code", text: text.slice(i, closeEnd) });
        i = closeEnd;
        proseStart = i;
        continue;
      }
      i = runEnd;
      continue;
    }

    i++;
  }

  if (proseStart < n) spans.push({ kind: "prose", text: text.slice(proseStart) });
  return spans;
}

/** Keep the answer's original numbering, and remove markers with no shipped source
 *  while leaving fenced (backtick/tilde, including inside blockquotes and lists)
 *  and matching-run inline code spans untouched (#6405, #6422). */
export function stripOrphanCitationMarkers(
  text: string,
  citations: readonly { citationId: string }[] = [],
): string {
  const ids = new Set(citations.map((citation) => citation.citationId));
  return splitProseAndCode(text)
    .map((span) => (span.kind === "code" ? span.text : stripProseCitations(span.text, ids)))
    .join("");
}

const TRAILING_PROSE_HOLD_RE = /[ \t]*(?:\[\d*\]?|【[^】]*)$|[ \t]+$/;
const FENCE_PREFIX_RE =
  /^(?: {0,3}> ?)*(?: {0,3}(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(?: {0,3}> ?)*)?|\d{1,9}))?[ \t]*(?: {0,3}>?|`|``|~|~~)?$/;

function hasUnclosedProviderMarker(text: string): boolean {
  const open = text.lastIndexOf("【");
  if (open === -1) return false;
  return text.indexOf("】", open + 1) === -1;
}

function couldBeFenceOpenerPrefix(line: string): boolean {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  const open = CONTAINER_FENCE_OPEN_RE.exec(clean);
  if (open) {
    const ch = open[2]?.[0];
    const info = open[3] ?? "";
    return ch === "~" || !info.includes("`");
  }
  if (line.endsWith("\r")) return false;
  return FENCE_PREFIX_RE.test(line);
}

/** Streaming counterpart to `stripOrphanCitationMarkers`: carries fenced-code
 *  and inline-code-span state across provider deltas so literal `[n]` in code
 *  survives arbitrary chunk boundaries identically to whole-text cleanup (#6443). */
export function createStreamingOrphanCitationStripper(
  citations: readonly { citationId: string }[] = [],
): { push: (delta: string) => string; flush: () => string } {
  const ids = new Set(citations.map((citation) => citation.citationId));
  let pending = "";
  let atLineStart = true;
  let followsIdentifier = false;
  let fence: { ch: string; len: number; bqDepth: number } | null = null;

  function drain(final: boolean): string {
    const out: string[] = [];

    const emitRaw = (chunk: string) => {
      if (!chunk) return;
      out.push(chunk);
      followsIdentifier = /[A-Za-z0-9_]/.test(chunk.at(-1) ?? "");
      atLineStart = chunk.endsWith("\n");
    };

    const emitProse = (chunk: string) => {
      if (!chunk) return;
      const boundary = followsIdentifier ? "x" : "";
      const cleaned = stripProseCitations(boundary + chunk, ids).slice(boundary.length);
      if (cleaned) out.push(cleaned);
      followsIdentifier = /[A-Za-z0-9_]/.test(chunk.at(-1) ?? "");
      atLineStart = chunk.endsWith("\n");
    };

    while (pending.length > 0) {
      if (fence !== null) {
        const nl = pending.indexOf("\n");
        if (nl === -1) {
          if (!final) break;
          const cleanLine = pending.endsWith("\r") ? pending.slice(0, -1) : pending;
          const { depth } = stripBlockquoteMarkers(cleanLine, fence.bqDepth);
          if (fence.bqDepth > 0 && depth < fence.bqDepth) {
            fence = null;
            atLineStart = true;
            continue;
          }
          emitRaw(pending);
          pending = "";
          break;
        }
        const rawLine = pending.slice(0, nl);
        const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        const { depth, rest } = stripBlockquoteMarkers(cleanLine, fence.bqDepth);
        if (fence.bqDepth > 0 && depth < fence.bqDepth) {
          fence = null;
          atLineStart = true;
          continue;
        }
        emitRaw(pending.slice(0, nl + 1));
        pending = pending.slice(nl + 1);
        const trimmed = rest.trim();
        if (trimmed.length >= fence.len && [...trimmed].every((c) => c === fence!.ch)) {
          fence = null;
          atLineStart = true;
        }
        continue;
      }

      if (atLineStart) {
        const nl = pending.indexOf("\n");
        if (nl === -1) {
          if (!final && couldBeFenceOpenerPrefix(pending)) break;
          if (final) {
            const cleanLine = pending.endsWith("\r") ? pending.slice(0, -1) : pending;
            const open = CONTAINER_FENCE_OPEN_RE.exec(cleanLine);
            if (open && (open[2][0] === "~" || !open[3].includes("`"))) {
              emitRaw(pending);
              pending = "";
              break;
            }
          }
        } else {
          const rawLine = pending.slice(0, nl);
          const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          const open = CONTAINER_FENCE_OPEN_RE.exec(cleanLine);
          if (open && (open[2][0] === "~" || !open[3].includes("`"))) {
            const prefix = open[1] ?? "";
            const fenceStr = open[2] ?? "";
            fence = {
              ch: fenceStr[0],
              len: fenceStr.length,
              bqDepth: (prefix.match(/>/g) ?? []).length,
            };
            emitRaw(pending.slice(0, nl + 1));
            pending = pending.slice(nl + 1);
            continue;
          }
        }
      }

      const nlPos = pending.indexOf("\n");
      const tickPos = pending.indexOf("`");

      if (nlPos === -1 && tickPos === -1) {
        if (final) {
          emitProse(pending);
          pending = "";
          break;
        }
        const hold = pending.match(TRAILING_PROSE_HOLD_RE)?.[0] ?? "";
        const release = pending.slice(0, pending.length - hold.length);
        if (!release) break;
        emitProse(release);
        pending = hold;
        break;
      }

      if (nlPos !== -1 && (tickPos === -1 || nlPos < tickPos)) {
        const lineWithNl = pending.slice(0, nlPos + 1);
        if (hasUnclosedProviderMarker(lineWithNl)) {
          const closeProv = pending.indexOf("】", lineWithNl.lastIndexOf("【") + 1);
          if (closeProv === -1) {
            if (!final) break;
          } else {
            const tickBeforeClose = pending.indexOf("`");
            if (tickBeforeClose === -1 || tickBeforeClose > closeProv) {
              emitProse(pending.slice(0, closeProv + 1));
              pending = pending.slice(closeProv + 1);
              continue;
            }
          }
        }
        emitProse(lineWithNl);
        pending = pending.slice(nlPos + 1);
        continue;
      }

      if (tickPos > 0) {
        const before = pending.slice(0, tickPos);
        if (!hasUnclosedProviderMarker(before)) {
          emitProse(before);
          pending = pending.slice(tickPos);
          continue;
        }
        let runEnd = tickPos;
        while (runEnd < pending.length && pending[runEnd] === "`") runEnd++;
        if (runEnd === pending.length) {
          if (!final) break;
          emitProse(pending);
          pending = "";
          break;
        }
        const ticks = runEnd - tickPos;
        let search = runEnd;
        let closeEnd = -1;
        while (search < pending.length) {
          const nextTick = pending.indexOf("`", search);
          if (nextTick === -1) break;
          let closeRunEnd = nextTick;
          while (closeRunEnd < pending.length && pending[closeRunEnd] === "`") closeRunEnd++;
          const runLen = closeRunEnd - nextTick;
          if (closeRunEnd === pending.length && !final && runLen <= ticks) break;
          if (runLen === ticks) {
            closeEnd = closeRunEnd;
            break;
          }
          search = closeRunEnd;
        }
        if (closeEnd !== -1) {
          emitProse(before);
          emitRaw(pending.slice(tickPos, closeEnd));
          pending = pending.slice(closeEnd);
          continue;
        }
        if (!final) break;
        const boundary = followsIdentifier ? "x" : "";
        const cleaned = stripOrphanCitationMarkers(boundary + pending, citations).slice(boundary.length);
        if (cleaned) out.push(cleaned);
        followsIdentifier = /[A-Za-z0-9_]/.test(pending.at(-1) ?? "");
        atLineStart = pending.endsWith("\n");
        pending = "";
        break;
      }

      let runEnd = 0;
      while (runEnd < pending.length && pending[runEnd] === "`") runEnd++;
      if (runEnd === pending.length) {
        if (!final) break;
        emitProse(pending);
        pending = "";
        break;
      }
      const ticks = runEnd;
      let search = runEnd;
      let closeEnd = -1;
      while (search < pending.length) {
        const nextTick = pending.indexOf("`", search);
        if (nextTick === -1) break;
        let closeRunEnd = nextTick;
        while (closeRunEnd < pending.length && pending[closeRunEnd] === "`") closeRunEnd++;
        const runLen = closeRunEnd - nextTick;
        if (closeRunEnd === pending.length && !final && runLen <= ticks) break;
        if (runLen === ticks) {
          closeEnd = closeRunEnd;
          break;
        }
        search = closeRunEnd;
      }
      if (closeEnd !== -1) {
        emitRaw(pending.slice(0, closeEnd));
        pending = pending.slice(closeEnd);
        continue;
      }
      if (!final) break;
      emitProse(pending.slice(0, runEnd));
      pending = pending.slice(runEnd);
    }

    return out.join("");
  }

  return {
    push(delta: string): string {
      if (!delta) return "";
      pending += delta;
      return drain(false);
    },
    flush(): string {
      return drain(true);
    },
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

export function isCitedPartialAnswer(answer: string, citations: readonly { citationId: string }[]): boolean {
  // Some providers put citation markers after the period (inline or on a
  // wrapped line). Attach those markers to the preceding claim before removing
  // the sentences that express a refusal, and require the surviving cited span
  // itself to contain a substantive claim.
  const normalized = normalizeCitationMarkers(answer).replace(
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
