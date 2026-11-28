/**
 * #6146: ask the technician which machine a question is about, instead of guessing from the
 * wording (#6127).
 *
 * A number the technician ticked on the identity card settles a thread as this machine's own
 * (#6085). When the same question also names another maker ("…6AV2124-0GC01-0AX0 trips when the
 * ABB drive beside it starts"), the wording alone cannot say which machine it is about. Eight
 * review rounds on #6131 tried to read that from the words and each found another sentence it
 * misread, so the notebook read asks instead: a client that can show the question gets it, and
 * the technician's one-tap answer decides. Mike's option A: a client that cannot show it keeps
 * main's result exactly, and never reads a saved answer.
 *
 * The answer is saved on the asked turn as one typed evidence entry. It is server-side state: the
 * notebook read removes it from the turns it returns, because installed mobile builds draw any
 * evidence kind they do not know as an "Unrecognized part" box.
 */
import { withTenantContext } from "@/lib/tenant-context";
import { makerGroupsOnRecord, makerMentions, TYPED_MAKER_GAP_WORDS } from "./candidate-identity";

export const SUBJECT_ANSWER_KIND = "subject_answer";
export type SubjectAnswer = "this_machine" | "something_else";

export function isSubjectAnswer(value: unknown): value is SubjectAnswer {
  return value === "this_machine" || value === "something_else";
}

/** What the notebook read returns to a client that can ask (`canAskSubject=1`). */
export type SubjectQuestion = { turnId: string; manufacturer: string | null; model: string | null };

/**
 * Maker names that are also everyday words. Kept apart from the live reader's own list
 * (`DICTIONARY_MAKERS`), which also feeds the main maker check, the card's number offer and the
 * candidate search: SMC is added here only, so asking moves none of those.
 */
const EVERYDAY_MAKERS = new Set(["parker", "eaton", "phoenix", "sick", "banner", "emerson", "smc"]);

/** How far (in words, same sentence) an everyday-word maker may sit from the ticked number. */
const NEAR_NUMBER_WORDS = 4;

/** Part labels and articles: the words of a maker-to-number phrase that are not equipment. */
const LABEL_WORDS = new Set(["part", "pn", "p/n", "model", "series", "cat", "catalog", "no", "number", "type", "a", "an", "the"]);

/** An equipment word right after an everyday-word maker makes it a maker ("the Parker valve"). */
const EQUIPMENT_WORDS = new Set([
  ...[...TYPED_MAKER_GAP_WORDS].filter((w) => !LABEL_WORDS.has(w)),
  "terminal", "terminals", "block", "blocks", "connector", "connectors", "cable", "cables", "fuse", "fuses",
]);

/** Words allowed between an everyday-word maker and the ticked number, on either side. */
const GAP_WORDS = new Set([...TYPED_MAKER_GAP_WORDS, "from", "by", "made"]);

const SENTENCE_END = /[.!?\n]/;
/** R1 F3: a label abbreviation's full stop ("part no.", "cat. no.") does not end the sentence. */
const LABEL_ABBREVIATION = /(?<![A-Za-z])(no|cat)\.(?=[ \t]+\S)/gi;
/** The text with those full stops blanked, same length, so match positions still line up. */
const withoutLabelStops = (s: string) => s.replace(LABEL_ABBREVIATION, (m) => `${m.slice(0, -1)} `);
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
const bare = (w: string) => w.toLowerCase().replace(/[.#]$/, "");
const wordsOf = (s: string) => s.split(/[\s,;:()"'“”‘’]+/).filter(Boolean);
const gapIsPhrase = (gap: string[]) =>
  gap.length <= NEAR_NUMBER_WORDS && gap.every((w) => /\d/.test(w) || GAP_WORDS.has(bare(w)));

/** An everyday-word maker counts when it is used like a maker: right before an equipment word,
 *  or within a few words of the ticked number in the same sentence, either side, with only part
 *  words, equipment words or codes between. "I spoke with Parker", "in Phoenix", "SMC alarm" and
 *  "Sick of" do not. */
function usedAsMaker(text: string, index: number, matched: string, numbers: ReadonlySet<string>): boolean {
  const scan = withoutLabelStops(text);
  const before = scan.slice(0, index);
  const after = scan.slice(index + matched.length);
  const startCut = Math.max(...[...before.matchAll(new RegExp(SENTENCE_END, "g"))].map((m) => (m.index ?? -1) + 1), 0);
  const endCut = after.search(SENTENCE_END);
  const wordsBefore = wordsOf(before.slice(startCut));
  const wordsAfter = wordsOf(endCut < 0 ? after : after.slice(0, endCut));
  if (wordsAfter[0] && EQUIPMENT_WORDS.has(bare(wordsAfter[0]))) return true;
  const isNumber = (w: string) => numbers.has(norm(w));
  const next = wordsAfter.findIndex(isNumber);
  if (next >= 0 && gapIsPhrase(wordsAfter.slice(0, next))) return true;
  const prior = wordsBefore.map(isNumber).lastIndexOf(true);
  return prior >= 0 && gapIsPhrase(wordsBefore.slice(prior + 1));
}

/**
 * Does `question` name a maker other than the machine's? The machine's maker comes from the maker
 * field on record, read in any case. Any other maker-table name counts wherever it is written; an
 * everyday-word maker counts only when it is used like one (`usedAsMaker`). `numbers` are the
 * ticked numbers, as saved. Doubtful wording asks: a wrong question costs one tap.
 */
export function namesOtherMaker(question: string, makerOnRecord: string | null | undefined, numbers: readonly string[]): boolean {
  const own = makerGroupsOnRecord(makerOnRecord);
  const codes = new Set(numbers.map(norm).filter(Boolean));
  return makerMentions(question).some(
    (m) => !own.has(m.group) && (!EVERYDAY_MAKERS.has(m.name) || usedAsMaker(question, m.index, m.matched, codes)),
  );
}

function isSubjectAnswerEntry(e: unknown): e is { kind: typeof SUBJECT_ANSWER_KIND; answer: unknown } {
  return typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === SUBJECT_ANSWER_KIND;
}

/** The newest valid answer saved on a turn, or null. */
export function latestSubjectAnswer(evidence: readonly unknown[] | null | undefined): SubjectAnswer | null {
  const list = Array.isArray(evidence) ? evidence : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (isSubjectAnswerEntry(e) && isSubjectAnswer(e.answer)) return e.answer;
  }
  return null;
}

/** The turns as a client may see them: the saved answer is server-side state, never shown. A
 *  turn with no evidence list is returned as it is. */
export function withoutSubjectAnswers<T extends { evidence: unknown[] }>(turns: readonly T[]): T[] {
  return turns.map((t) =>
    Array.isArray(t.evidence) && t.evidence.some(isSubjectAnswerEntry)
      ? { ...t, evidence: t.evidence.filter((e) => !isSubjectAnswerEntry(e)) }
      : t,
  );
}

/**
 * Saves the technician's answer on their own completed turn, replacing any earlier answer (one
 * entry per turn, so repeated taps cannot grow the row). Row-locked like the part-search claim, so
 * a concurrent evidence append on the same row is never lost. False when no such turn exists for
 * this tenant, notebook and owner: an ownerless legacy turn never matches.
 */
export async function recordSubjectAnswer(opts: {
  tenantId: string;
  notebookId: string;
  turnId: string;
  ownerUserId: string;
  answer: SubjectAnswer;
}): Promise<boolean> {
  return withTenantContext(opts.tenantId, async (c) => {
    const key = [opts.turnId, opts.tenantId, opts.notebookId, opts.ownerUserId];
    // R1 F2: never a failed answer, which a chat retry reopens and rewrites (the question is never
    // asked on one either).
    const where = `id = $1::uuid AND tenant_id = $2::uuid AND notebook_id = $3::uuid AND owner_user_id::text = $4
       AND client_request_state = 'complete' AND answer_status IS DISTINCT FROM 'error'`;
    const locked = await c.query(`SELECT evidence FROM equipment_notebook_turns WHERE ${where} FOR UPDATE`, key);
    if (locked.rowCount !== 1) return false;
    const evidence: unknown[] = Array.isArray(locked.rows[0].evidence) ? locked.rows[0].evidence : [];
    const next = [
      ...evidence.filter((e) => !isSubjectAnswerEntry(e)),
      { kind: SUBJECT_ANSWER_KIND, answer: opts.answer, answeredAt: new Date().toISOString() },
    ];
    const r = await c.query(`UPDATE equipment_notebook_turns SET evidence = $5::jsonb WHERE ${where} RETURNING id`, [...key, JSON.stringify(next)]);
    return (r.rowCount ?? 0) === 1;
  });
}
