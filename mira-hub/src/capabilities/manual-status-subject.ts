/**
 * The manual status a notebook conversation reads, and the subject rule that decides where it
 * belongs (`GET /api/equipment-notebooks/[id]`).
 *
 * #5750: the status names the project's machine; a thread that asked about another exact model
 * must not show it. Server only: the model matcher reads the reviewed manual library.
 */
import { listTurns, type EquipmentNotebook, type NotebookSource } from "@/lib/equipment-notebooks";
import {
  currentManualSearchStatus,
  threadStatusScope,
  type ManualSearchStatus,
} from "@/capabilities/notebook-manual-acquisition";
import { confirmedCatalogNumber } from "@/capabilities/notebook-manual-identity";
import { DOCUMENT_BASES, SUBJECT_READ_STEPS } from "@/capabilities/conversation-subject";
import { numbersForIdentity, type ConfirmedNumberEntry } from "@/capabilities/confirmed-numbers";
import { hasSubjectAnswer, latestSubjectAnswer, namesOtherMaker } from "@/capabilities/subject-question";

/** The conversation history the detail read returns, and the first window the subject reads. */
export const TURN_WINDOW = 50;
/** How far back the subject is read when the window settles nothing. */
const WIDEST_SUBJECT_READ = SUBJECT_READ_STEPS[SUBJECT_READ_STEPS.length - 1];

type Turn = Awaited<ReturnType<typeof listTurns>>[number];
type Machine = Parameters<typeof threadStatusScope>[1];
type SubjectScope = ReturnType<typeof threadStatusScope> | "out_of_reach";

/**
 * The most recently PROPOSED (not yet confirmed) identity on this notebook's
 * turns, read straight off the raw `evidence[]` the same way
 * `mira-hub/src/factorylm-ui/to-interaction.ts`'s `identityProposalOf` does
 * (duplicated here, not imported: that file is a client component and this
 * is server-only). `turns` is chronological, so the LAST match wins.
 */
function latestIdentityProposal(
  turns: readonly { evidence: unknown[] }[],
): { manufacturer: string; model: string } | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    for (const e of turns[i]!.evidence) {
      if (typeof e !== "object" || e === null) continue;
      const r = e as Record<string, unknown>;
      if (r.kind !== "identity_proposal") continue;
      if (typeof r.manufacturer === "string" && typeof r.model === "string") {
        return { manufacturer: r.manufacturer, model: r.model };
      }
    }
  }
  return null;
}

/** True when the newest turn is an answer that came from a document. */
function latestTurnIsGrounded(
  turns: readonly { answerStatus?: string | null; basis?: string | null }[],
): boolean {
  const last = turns[turns.length - 1];
  return !!last && last.answerStatus === "answered" && !!last.basis && DOCUMENT_BASES.has(last.basis);
}

/**
 * The notebook's CURRENT manual-search status, computed fresh (T2 #4189 F4/F6): a persisted
 * snapshot would read as permanently stale once the search finishes.
 */
export function notebookManualStatus(
  tenantId: string,
  notebookId: string,
  notebook: EquipmentNotebook,
  sources: NotebookSource[],
  turns: Turn[],
): Promise<ManualSearchStatus | null> {
  return currentManualSearchStatus(
    tenantId,
    notebookId,
    {
      identityStatus: notebook.identityStatus,
      manufacturer: notebook.manufacturer,
      model: notebook.model,
      catalogNumber: notebook.catalogNumber,
    },
    latestIdentityProposal(turns),
    sources,
    ...(latestTurnIsGrounded(turns) ? [{ groundedTurn: true }] : []),
  );
}

/** The machine the status names, or null when neither a model nor a catalog number is known. */
export function subjectMachine(status: ManualSearchStatus | null, notebook: EquipmentNotebook): Machine | null {
  const model = status?.model ?? notebook.model;
  if (!model && !notebook.catalogNumber) return null;
  return {
    manufacturer: status?.manufacturer ?? notebook.manufacturer,
    model,
    catalogNumber: model === notebook.model ? notebook.catalogNumber : null,
    recordCatalog: confirmedCatalogNumber(notebook),
  };
}

/**
 * #6085: whether confirmed numbers can count at all: an identity a technician settled on the
 * identity card (the only writer of source `user`; a nameplate photo settles without the card, so
 * it never brings a number back), and a status that names the notebook's own model (the rule
 * `catalogNumber` follows above). When false, the detail read never reads them.
 */
export function numbersApply(status: ManualSearchStatus | null, notebook: EquipmentNotebook): boolean {
  if (notebook.identityStatus !== "user_confirmed" && notebook.identityStatus !== "verified") return false;
  if (notebook.identitySourceType !== "user") return false;
  const model = status?.model ?? notebook.model;
  return Boolean(model) && model === notebook.model;
}

/** #6085: the confirmed numbers that count for the machine the status names: only entries
 *  saved for the notebook's current maker and model, and only when `numbersApply` holds. */
export function numbersForMachine(
  entries: readonly ConfirmedNumberEntry[],
  status: ManualSearchStatus | null,
  notebook: EquipmentNotebook,
): string[] {
  if (!numbersApply(status, notebook)) return [];
  return numbersForIdentity(entries, { manufacturer: notebook.manufacturer, model: notebook.model });
}

/**
 * The subject of one conversation, from its newest `turns` (the first window). When the window
 * settles nothing and older turns exist, it reads further back once (the same widest step the
 * chat path's subject read uses); still nothing past that bound, the subject is out of reach.
 */
export function subjectReader(input: {
  tenantId: string;
  notebookId: string;
  viewerUserId: string;
  threadId: string;
  turns: Turn[];
  machine: Machine;
  /** #6085: numbers the technician confirmed; read only when the scope without them is "other".
   *  #6146 R2 F9: with the `subjectKey` of the identity and confirmation they belong to. */
  confirmedNumbers?: () => Promise<{ numbers: readonly string[]; subjectKey: string }>;
  /** #6146: the client can show the subject question. Only then is a saved answer read or a
   *  question asked; without it the read is main's, exactly (option A). */
  canAsk?: boolean;
}) {
  const { tenantId, notebookId, viewerUserId, threadId, turns, machine, confirmedNumbers, canAsk } = input;
  let numbers: Promise<{ numbers: readonly string[]; subjectKey: string }> | null = null;
  let asked: { turnId: string; subjectKey: string } | null = null;
  /**
   * #6146: a ticked number made this thread own, but the deciding question also names another
   * maker. A saved answer on that question decides; otherwise it is asked only under the newest
   * answer (where the status sits), on a turn the reader owns and so can answer. Anything else
   * keeps the ticked number's result.
   */
  const askedScope = (rows: Turn[], settled: Machine, confirmed: readonly string[], key: string): ReturnType<typeof threadStatusScope> => {
    // The deciding question: the newest one that decides anything, as `threadStatusScope` reads them.
    const decider = [...rows].reverse().find((t) => threadStatusScope([t.question], settled) !== "undecided");
    if (!decider || !namesOtherMaker(decider.question, machine.manufacturer, confirmed)) return "own";
    // R1 F1: a saved answer holds wherever its question still decides the thread, so a follow-up
    // that decides nothing never brings back a status the technician turned down. R2 F9: only an
    // answer given for this identity and confirmation counts.
    const answer = latestSubjectAnswer(decider.evidence, key);
    if (answer) return answer === "this_machine" ? "own" : "other";
    // A new question only under the newest answer the response holds (where the status sits), on a
    // turn this reader owns, and never on a failed answer: a retry rewrites that turn (R1 F2).
    const askable = decider.id === turns.at(-1)?.id && decider.ownerUserId === viewerUserId && decider.answerStatus !== "error";
    if (askable) {
      asked = { turnId: decider.id, subjectKey: key };
      return "other";
    }
    // #6193 R1 F1: an answer given for an earlier identity or confirmation no longer decides, but it
    // is not a turn nobody answered. Where it cannot be asked again, the status stays withheld rather
    // than falling back to the ticked number's result. Only a turn never answered keeps main's.
    return hasSubjectAnswer(decider.evidence) ? "other" : "own";
  };
  const scopeOf = async (rows: Turn[]): Promise<ReturnType<typeof threadStatusScope>> => {
    const questions = rows.map((t) => t.question);
    const scope = threadStatusScope(questions, machine);
    if (scope !== "other" || !confirmedNumbers) return scope;
    numbers ??= confirmedNumbers().catch((err: unknown) => {
      console.warn(`[manual-status-subject] confirmed numbers unavailable notebook=${notebookId}: ${(err as Error).message}`);
      return { numbers: [], subjectKey: "" };
    });
    const { numbers: confirmed, subjectKey } = await numbers;
    if (!confirmed.length) return scope;
    const settled = { ...machine, confirmedNumbers: confirmed };
    const withNumbers = threadStatusScope(questions, settled);
    return withNumbers === "own" && canAsk ? askedScope(rows, settled, confirmed, subjectKey) : withNumbers;
  };
  return {
    /** Every saved question: what the shown status follows. */
    shown: async (): Promise<SubjectScope> => {
      const scope = await scopeOf(turns);
      if (scope !== "undecided" || turns.length < TURN_WINDOW) return scope;
      const rows = await listTurns(tenantId, notebookId, WIDEST_SUBJECT_READ, { viewerUserId, threadId });
      const widest = await scopeOf(rows);
      return widest === "undecided" && rows.length >= WIDEST_SUBJECT_READ ? "out_of_reach" : widest;
    },
    /** #6146: the turn the technician is being asked about, once `shown` withheld for it, and the
     *  `subjectKey` the answer must carry (R2 F9). */
    asked: (): { turnId: string; subjectKey: string } | null => asked,
  };
}
