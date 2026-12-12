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
import { createHash } from "node:crypto";
import { withTenantContext } from "@/lib/tenant-context";
import { makerGroupsOnRecord, makerMentions, TYPED_MAKER_GAP_WORDS } from "./candidate-identity";
import { confirmedNumberEntries, entriesForIdentity, type ConfirmedNumberEntry } from "./confirmed-numbers";
import { foldForDetection } from "./detection-fold";

export const SUBJECT_ANSWER_KIND = "subject_answer";
export type SubjectAnswer = "this_machine" | "something_else";

export function isSubjectAnswer(value: unknown): value is SubjectAnswer {
  return value === "this_machine" || value === "something_else";
}

/** What the notebook read returns to a client that can ask (`canAskSubject=1`). The client sends
 *  `subjectKey` back with the answer. */
export type SubjectQuestion = { turnId: string; manufacturer: string | null; model: string | null; subjectKey: string };

export const SUBJECT_KEY_RE = /^[0-9a-f]{64}$/;

/**
 * #6146 R2 F9: the identity and confirmation a question was asked for: the notebook's maker, model
 * and catalog number as stored, its saved identity version (#6177), and every confirmed number that
 * counts for them, with when it was confirmed. Saved with the answer, and checked when it is saved
 * (under a lock on the notebook) and when it is read.
 *
 * What the real writers do to it: a corrected maker, model or catalog number changes it. Reopening
 * the identity (a hand-written status clears the numbers; a changed maker or model drops it to
 * candidate) and confirming it on the card again saves the number afresh with a new time, so the
 * key changes even when the identity is the same, and an earlier answer no longer counts. Submitting
 * the card again on an identity it already confirmed writes no number, so the key and the answer
 * stand. #6177: an edit that is later undone (a catalog number set and then cleared, with no new
 * confirmation) puts every stored value back, so the key also carries `identityRevision`, which
 * migration 119's trigger moves on every real change to the maker, model or catalog number and
 * never moves back. Going back to an earlier identity therefore never brings an old answer back.
 */
export function subjectKey(
  identity: {
    manufacturer: string | null | undefined;
    model: string | null | undefined;
    catalogNumber: string | null | undefined;
    identityRevision: number;
  },
  entries: readonly ConfirmedNumberEntry[],
): string {
  const counted = entriesForIdentity(entries, identity)
    .map((e) => JSON.stringify([e.code ?? "", e.number, e.confirmedAt]))
    .sort();
  const fields = [identity.manufacturer ?? "", identity.model ?? "", identity.catalogNumber ?? "", identity.identityRevision, counted];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/** #6177: the stored identity version as a count, or an error (never a guessed 0). */
function identityRevisionOf(value: unknown): number {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("identity_revision is not a count");
  return n;
}

/** What the key is built from, as one notebook row stores it. */
export type SubjectSnapshot = {
  identity: { manufacturer: string | null; model: string | null; catalogNumber: string | null; identityRevision: number };
  entries: ConfirmedNumberEntry[];
};

const SNAPSHOT_COLUMNS = "manufacturer, model, catalog_number, identity_revision, confirmed_numbers";
type SnapshotRow = {
  manufacturer: string | null;
  model: string | null;
  catalog_number: string | null;
  identity_revision: unknown;
  confirmed_numbers: unknown;
};
const snapshotOf = (row: SnapshotRow): SubjectSnapshot => ({
  identity: {
    manufacturer: row.manufacturer,
    model: row.model,
    catalogNumber: row.catalog_number,
    identityRevision: identityRevisionOf(row.identity_revision),
  },
  entries: confirmedNumberEntries(row.confirmed_numbers),
});

/**
 * #6177 + #6193 R1 F2: the notebook's identity, saved identity version (migration 119) and
 * confirmed numbers, read in one statement, so the key built from them names a state the notebook
 * was really in (the answer save reads the same columns). Read only for a client that can be
 * asked, so an old client's read never depends on the new column. Throws when it cannot be read;
 * the subject reader then withholds the status and asks nothing.
 */
export async function readSubjectSnapshot(tenantId: string, notebookId: string): Promise<SubjectSnapshot> {
  const res = await withTenantContext(tenantId, (c) =>
    c.query<SnapshotRow>(`SELECT ${SNAPSHOT_COLUMNS} FROM equipment_notebooks WHERE tenant_id = $1::uuid AND id = $2::uuid`, [
      tenantId,
      notebookId,
    ]),
  );
  if (!res.rows[0]) throw new Error("notebook not found");
  return snapshotOf(res.rows[0]);
}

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

/** Words allowed between an everyday-word maker and the ticked number, on either side. "order"
 *  covers "order number" and "order no." (R2 F3); the rest are the other common number labels
 *  (R3). A label missing here only keeps main's result (the status shows, as on main). */
const GAP_WORDS = new Set([
  ...TYPED_MAKER_GAP_WORDS, "from", "by", "made",
  "order", "item", "ref", "reference", "sku", "article", "catalogue", "product", "code", "nr",
]);

const SENTENCE_END = /[.!?\n]/;
/** R1 F3: a label abbreviation's full stop ("part no.", "cat. no.", "ref.", "Nr.") does not end
 *  the sentence. #6178: nor does it when a colon follows it ("order no.: 6AV…"). */
const LABEL_ABBREVIATION = /(?<![A-Za-z])(no|cat|ref|nr)\.(?=[ \t]+\S|:)/gi;
/** #6178: a possessive right after the maker ("Eaton's breaker") is part of the maker phrase, so
 *  the word after it is the one read. The text is already folded, so the apostrophe is ASCII. */
const POSSESSIVE = /^'s(?![A-Za-z0-9])/i;
/** The text with those full stops blanked, same length, so match positions still line up. */
const withoutLabelStops = (s: string) => s.replace(LABEL_ABBREVIATION, (m) => `${m.slice(0, -1)} `);
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
const bare = (w: string) => w.toLowerCase().replace(/[.#]$/, "");
const wordsOf = (s: string) => s.split(/[\s,;:()"'“”‘’]+/).filter(Boolean);
/** A bare number sign ("part # 6AV…") is a number label, not an empty word (R2 F3). */
const gapIsPhrase = (gap: string[]) =>
  gap.length <= NEAR_NUMBER_WORDS && gap.every((w) => /\d/.test(w) || /^#+$/.test(w) || GAP_WORDS.has(bare(w)));

/** An everyday-word maker counts when it is used like a maker: right before an equipment word,
 *  or within a few words of the ticked number in the same sentence, either side, with only part
 *  words, equipment words or codes between. "I spoke with Parker", "in Phoenix", "SMC alarm" and
 *  "Sick of" do not. */
function usedAsMaker(text: string, index: number, matched: string, numbers: ReadonlySet<string>): boolean {
  const scan = withoutLabelStops(text);
  const before = scan.slice(0, index);
  const after = scan.slice(index + matched.length).replace(POSSESSIVE, "");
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
  // R2 F4: fold look-alike hyphens and spaces first, as the other detectors do. Mentions and their
  // context are both read from the folded text, so their positions line up.
  const text = foldForDetection(question);
  const own = makerGroupsOnRecord(makerOnRecord == null ? makerOnRecord : foldForDetection(makerOnRecord));
  const codes = new Set(numbers.map(norm).filter(Boolean));
  return makerMentions(text).some(
    (m) => !own.has(m.group) && (!EVERYDAY_MAKERS.has(m.name) || usedAsMaker(text, m.index, m.matched, codes)),
  );
}

function isSubjectAnswerEntry(e: unknown): e is { kind: typeof SUBJECT_ANSWER_KIND; answer: unknown; subjectKey?: unknown } {
  return typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === SUBJECT_ANSWER_KIND;
}

/** The newest valid answer saved on a turn, or null. R2 F9: only an answer given for the question
 *  `key` names (`subjectKey`) counts; one given for an earlier identity or confirmation does not. */
export function latestSubjectAnswer(evidence: readonly unknown[] | null | undefined, key: string): SubjectAnswer | null {
  const list = Array.isArray(evidence) ? evidence : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (isSubjectAnswerEntry(e) && isSubjectAnswer(e.answer)) return e.subjectKey === key ? e.answer : null;
  }
  return null;
}

/** #6193 R1 F1: whether a turn holds a saved answer at all, current or not. An answer that no
 *  longer counts still says the technician was asked, which a turn nobody answered does not. */
export function hasSubjectAnswer(evidence: readonly unknown[] | null | undefined): boolean {
  return (Array.isArray(evidence) ? evidence : []).some((e) => isSubjectAnswerEntry(e) && isSubjectAnswer(e.answer));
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
 * a concurrent evidence append on the same row is never lost. "not_found" when no such turn exists
 * for this tenant, notebook and owner: an ownerless legacy turn never matches. "changed" when the
 * notebook's identity or confirmation is no longer the one the question was asked for (R2 F9): a
 * card left open on another device cannot answer the new question.
 */
export type SubjectAnswerSave = "saved" | "not_found" | "changed";

export async function recordSubjectAnswer(opts: {
  tenantId: string;
  notebookId: string;
  turnId: string;
  ownerUserId: string;
  answer: SubjectAnswer;
  subjectKey: string;
}): Promise<SubjectAnswerSave> {
  return withTenantContext(opts.tenantId, async (c): Promise<SubjectAnswerSave> => {
    // R2 F9: the notebook first, share-locked, so a confirmation or correction landing at the same
    // moment is waited for and then compared (the identity card locks the same row to write).
    const notebook = await c.query<SnapshotRow>(
      `SELECT ${SNAPSHOT_COLUMNS} FROM equipment_notebooks
        WHERE tenant_id = $1::uuid AND id = $2::uuid FOR SHARE`,
      [opts.tenantId, opts.notebookId],
    );
    const nb = notebook.rows[0];
    if (!nb) return "not_found";
    const snapshot = snapshotOf(nb);
    const current = subjectKey(snapshot.identity, snapshot.entries);
    const key = [opts.turnId, opts.tenantId, opts.notebookId, opts.ownerUserId];
    // R1 F2: never a failed answer, which a chat retry reopens and rewrites (the question is never
    // asked on one either).
    const where = `id = $1::uuid AND tenant_id = $2::uuid AND notebook_id = $3::uuid AND owner_user_id::text = $4
       AND client_request_state = 'complete' AND answer_status IS DISTINCT FROM 'error'`;
    const locked = await c.query(`SELECT evidence FROM equipment_notebook_turns WHERE ${where} FOR UPDATE`, key);
    if (locked.rowCount !== 1) return "not_found";
    // #6193 R3 F5: and only while a ticked number for this identity is on record, read under the
    // same lock: a key without one holds no confirmation, so it would survive the identity being
    // reopened and confirmed again.
    if (opts.subjectKey !== current || entriesForIdentity(snapshot.entries, snapshot.identity).length === 0) return "changed";
    const evidence: unknown[] = Array.isArray(locked.rows[0].evidence) ? locked.rows[0].evidence : [];
    const next = [
      ...evidence.filter((e) => !isSubjectAnswerEntry(e)),
      { kind: SUBJECT_ANSWER_KIND, answer: opts.answer, subjectKey: opts.subjectKey, answeredAt: new Date().toISOString() },
    ];
    const r = await c.query(`UPDATE equipment_notebook_turns SET evidence = $5::jsonb WHERE ${where} RETURNING id`, [...key, JSON.stringify(next)]);
    return (r.rowCount ?? 0) === 1 ? "saved" : "not_found";
  });
}
