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

/** Keep the answer's original numbering, and remove markers with no shipped source. */
export function stripOrphanCitationMarkers(text: string, citations: readonly { citationId: string }[]): string {
  const ids = new Set(citations.map((citation) => citation.citationId));
  return text.replace(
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

/** Citation-entailment (lite): keep only citations the answer actually used via
 *  a [n] marker. Kills "cite a retrieved page that didn't support anything". */
export function citationsUsedInAnswer<C extends { citationId: string }>(answer: string, citations: readonly C[]): C[] {
  const used = new Set(
    [...answer.matchAll(ANSWER_CITATION)].map((m) => m[2] ?? m[3]),
  );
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
export function isCitedPartialAnswer(answer: string, citations: readonly { citationId: string }[]): boolean {
  // Some providers put citation markers after the period (inline or on a
  // wrapped line). Attach those markers to the preceding claim before removing
  // the sentences that express a refusal, and require the surviving cited span
  // itself to contain a substantive claim.
  const citedSentences = normalizeCitationMarkers(answer)
    .replace(
      /([.!?])((?:\s*\[\d+\](?!\())+)(?=[\s.!?]|$)/g,
      (_match, punct: string, markers: string) => ` ${markers.trim().replace(/\s+/g, " ")}${punct}`,
    )
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !sentenceIsRefusal(sentence) && citationsUsedInAnswer(sentence, citations).length > 0);
  return stripOrphanCitationMarkers(citedSentences.join(" "), []).trim().length >= MIN_CITED_ANSWER_CHARS;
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
