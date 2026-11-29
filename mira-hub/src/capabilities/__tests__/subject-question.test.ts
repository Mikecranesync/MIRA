// #6146 slice 1: ask the technician which machine a question is about, instead of guessing from
// the wording, when a ticked number settles a thread whose question also names another maker
// (#6127). Server side only. The question is asked only to a client that says it can show it
// (`canAskSubject=1`, Mike's option A); every other client keeps main's result exactly.
//
// Run: cd mira-hub && npx vitest run src/capabilities/__tests__/subject-question
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
vi.mock("@/lib/equipment-notebooks", () => ({
  deleteNotebook: vi.fn(), getNotebook: vi.fn(), listSources: vi.fn(), listTurns: vi.fn(),
  listThreads: vi.fn(async () => []), updateNotebook: vi.fn(), normalizeNotebookThreadId: vi.fn((v: string) => v),
}));
vi.mock("@/lib/workspace-files", () => ({ listFilesForTarget: vi.fn(async () => []) }));
const currentManualSearchStatus = vi.hoisted(() => vi.fn());
vi.mock("@/capabilities/notebook-manual-acquisition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/capabilities/notebook-manual-acquisition")>();
  return { ...actual, currentManualSearchStatus };
});
const readConfirmedNumbers = vi.hoisted(() => vi.fn());
vi.mock("@/capabilities/confirmed-numbers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/capabilities/confirmed-numbers")>()),
  readConfirmedNumbers,
}));
// #6177 + #6193 R1 F2: the notebook's identity, saved identity version and confirmed numbers in
// one read, made only for a client that can be asked.
const readSubjectSnapshot = vi.hoisted(() => vi.fn());
vi.mock("@/capabilities/subject-question", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/capabilities/subject-question")>()),
  readSubjectSnapshot,
}));

import { GET } from "@/app/api/equipment-notebooks/[id]/route";
import { namesOtherMaker, latestSubjectAnswer, subjectKey, SUBJECT_ANSWER_KIND } from "@/capabilities/subject-question";
import { makerFromText } from "@/capabilities/candidate-identity";
import { offeredOwnNumber } from "@/capabilities/notebook-manual-acquisition";
import { sessionOr401 } from "@/lib/session";
import { getNotebook, listSources, listTurns } from "@/lib/equipment-notebooks";

const NB = "11111111-2222-3333-4444-555555555555";
const TENANT = "00000000-0000-0000-0000-0000000000d1";
const THREAD = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const N = "6AV2124-0GC01-0AX0";
const reqWith = (extra: Record<string, string>) =>
  ({ nextUrl: { searchParams: new URLSearchParams({ threadId: THREAD, ...extra }) } }) as unknown as NextRequest;
const oldClient = reqWith({});
const askingClient = reqWith({ canAskSubject: "1" });
const params = { params: Promise.resolve({ id: NB }) };
const NOTEBOOK = { id: NB, displayName: "Panel", identityStatus: "user_confirmed", identitySourceType: "user", manufacturer: "Siemens", model: "TP700", catalogNumber: "" };
const READY = { manufacturer: "Siemens", model: "TP700", running: false, message: "SIMATIC HMI Comfort Panels manual is ready in Sources." };
const saved = (number: string) => ({ number, manufacturer: "Siemens", model: "TP700", confirmedAt: "2026-11-27T00:00:00.000Z" });
const turn = (question: string, over: Record<string, unknown> = {}) => ({ id: "t", question, evidence: [] as unknown[], ownerUserId: "u_1", ...over });
/** The key of the notebook's identity and confirmation in this fixture (R2 F9). */
const SIEMENS_TP700 = { manufacturer: "Siemens", model: "TP700", catalogNumber: "", identityRevision: 0 };
const KEY = subjectKey(SIEMENS_TP700, [saved(N)]);
const answered = (answer: string, key = KEY) => ({ kind: SUBJECT_ANSWER_KIND, answer, subjectKey: key, answeredAt: "2026-11-28T15:00:00.000Z" });

/** The #6127 walk: the ticked number settles it, and the question also names another maker. */
const TWO_MAKERS = `Our Siemens TP700 Comfort panel ${N} trips when the ABB drive beside it starts. What is the rated supply voltage?`;
/** The same machine with no other maker named: the saved number settles it, no question. */
const ONE_MAKER = `Our Siemens TP700 Comfort panel ${N} will not power up. What is the rated supply voltage?`;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sessionOr401).mockResolvedValue({ userId: "u_1", tenantId: TENANT, email: "x@y", status: "trial", trialExpiresAt: null, role: "owner" } as never);
  vi.mocked(getNotebook).mockResolvedValue(NOTEBOOK as never);
  vi.mocked(listSources).mockResolvedValue([] as never);
  vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS)] as never);
  currentManualSearchStatus.mockResolvedValue(READY);
  readConfirmedNumbers.mockResolvedValue([saved(N)]);
  readSubjectSnapshot.mockResolvedValue({ identity: SIEMENS_TP700, entries: [saved(N)] });
});

describe("namesOtherMaker: does the question name a maker other than this machine's? (#6146)", () => {
  const SIEMENS = "Siemens";
  // [question, maker on record, expected]. Doubtful rows ask: a wrong ask costs one tap.
  const rows: [string, string | null, boolean][] = [
    // Another maker named plainly, wherever it sits.
    [`Our Siemens TP700 ${N} trips when the ABB drive next to it starts.`, SIEMENS, true],
    [`Wiring the ${N} to a Rockwell PowerFlex 525`, SIEMENS, true],
    [`Our 25B-D024N104 reads 5 siemens on the meter`, "Allen-Bradley", true],
    [`the Siemens TP700 ${N} panel`, "Acme", true],
    // An everyday-word maker used as a maker: before an equipment word, or near the number.
    [`The Parker valve beside the ${N} panel leaks.`, SIEMENS, true],
    [`the eaton breaker feeding the ${N}`, SIEMENS, true],
    [`The SMC valve on the ${N} line sticks.`, SIEMENS, true],
    [`The Phoenix terminal block under the ${N} is loose.`, SIEMENS, true],
    [`the Banner light curtain next to the ${N}`, SIEMENS, true],
    [`PARKER ${N} fault`, SIEMENS, true],
    [`Is the ${N} from Eaton?`, SIEMENS, true],
    // An everyday word used as an everyday word: a person, a place, an alarm.
    [`I spoke with Parker about the ${N} panel.`, SIEMENS, false],
    [`We are in Phoenix and the ${N} will not boot.`, SIEMENS, false],
    [`SMC alarm on the ${N} after a power cut.`, SIEMENS, false],
    [`Sick of the ${N} rebooting.`, SIEMENS, false],
    [`Parker called. The ${N} is down.`, SIEMENS, false],
    // Near the number only within one sentence.
    [`I called Parker. ${N} trips at start.`, SIEMENS, false],
    [`Ask Parker the part number. ${N} trips at start.`, SIEMENS, false],
    [`Reboot the ${N}. Parker is on site.`, SIEMENS, false],
    [`Parker called. ${N} trips at start.`, SIEMENS, false],
    // R1 F3: a label abbreviation's full stop is not a sentence end.
    [`Is the Eaton part no. ${N} the right spare?`, SIEMENS, true],
    [`Eaton cat. no. ${N} trips at start.`, SIEMENS, true],
    // R1 F4: a hyphenated maker name counts with a space or a hyphen, as another maker or as this one.
    [`The SEW-Eurodrive motor beside the ${N} trips.`, SIEMENS, true],
    [`The SEW Eurodrive motor beside the ${N} trips.`, SIEMENS, true],
    [`The SEW Eurodrive motor ${N} trips.`, "SEW-Eurodrive", false],
    [`The SEW-Eurodrive motor ${N} trips.`, "SEW Eurodrive", false],
    // R2 F3: an order-number label and a bare number sign, on either side of the number.
    [`Is the Eaton order number ${N} the right spare?`, SIEMENS, true],
    [`Eaton order no. ${N} trips at start.`, SIEMENS, true],
    [`Eaton part # ${N} trips at start.`, SIEMENS, true],
    [`Is ${N} the Eaton order number?`, SIEMENS, true],
    [`Parker called. Order number ${N} trips at start.`, SIEMENS, false],
    // R3: the other common number labels, so the label class is not found a third time.
    [`Eaton item no. ${N} trips at start.`, SIEMENS, true],
    [`Eaton ref. ${N} trips at start.`, SIEMENS, true],
    [`Eaton reference ${N} trips at start.`, SIEMENS, true],
    [`Eaton SKU ${N} trips at start.`, SIEMENS, true],
    [`Is the Eaton article number ${N} the right spare?`, SIEMENS, true],
    [`Eaton catalogue number ${N} trips at start.`, SIEMENS, true],
    [`Eaton product code ${N} trips at start.`, SIEMENS, true],
    [`Eaton Nr. ${N} trips at start.`, SIEMENS, true],
    [`Parker called about the item ${N} trips at start.`, SIEMENS, false],
    [`Parker sent a ref. ${N} trips at start.`, SIEMENS, false],
    // #6178: a colon right after a label abbreviation's full stop, with or without a space.
    [`Eaton order no.: ${N} trips at start.`, SIEMENS, true],
    [`Eaton order no.:${N} trips at start.`, SIEMENS, true],
    [`Is the Eaton cat. no.: ${N} the right spare?`, SIEMENS, true],
    [`Is ${N} the Eaton ref.: spare?`, SIEMENS, true],
    [`Parker said no.: ${N} trips at start.`, SIEMENS, false],
    // #6178: a possessive maker, with either apostrophe, before an equipment word or a number label.
    [`Eaton’s breaker beside the ${N} trips.`, SIEMENS, true],
    [`Eaton's breaker beside the ${N} trips.`, SIEMENS, true],
    [`EATON’S breaker beside the ${N} trips.`, SIEMENS, true],
    [`Eaton's part no. ${N} trips at start.`, SIEMENS, true],
    [`Is ${N} Eaton's?`, SIEMENS, true],
    [`Parker's van is parked by the ${N} panel.`, SIEMENS, false],
    [`I asked Parker's team about the ${N} panel.`, SIEMENS, false],
    // R2 F4: a non-breaking hyphen (U+2011) or space (U+00A0) is folded the way the other detectors fold it.
    [`The SEW‑Eurodrive motor beside the ${N} trips.`, SIEMENS, true],
    [`The SEW Eurodrive motor beside the ${N} trips.`, SIEMENS, true],
    [`The SEW‑Eurodrive motor ${N} trips.`, "SEW-Eurodrive", false],
    [`The SEW-Eurodrive motor ${N} trips.`, "SEW‑Eurodrive", false],
    // Only this machine's own maker, however it is written or stored.
    [`Our Siemens TP700 ${N} will not power up.`, SIEMENS, false],
    [`our siemens ${N} will not power up`, SIEMENS, false],
    [`Our Siemens TP700 ${N} will not power up.`, "SIEMENS", false],
    [`The Phoenix terminal block ${N} is loose.`, "Phoenix", false],
    [`the DURApulse drive ${N} trips`, "AutomationDirect", false],
  ];
  it.each(rows)("%s (maker on record %s) -> %s", (question, maker, expected) => {
    const numbers = question.includes("25B-") ? ["25B-D024N104"] : [N];
    expect(namesOtherMaker(question, maker, numbers)).toBe(expected);
  });

  // Control: the live readers the ask sits beside keep their results (they also feed the card's
  // number offer and the candidate search, so the ask must not move them).
  it("leaves the live maker check and the card's number offer as they were", () => {
    expect(makerFromText(TWO_MAKERS)).toBeNull();
    expect(makerFromText(ONE_MAKER)).toBe("SIEMENS");
    expect(makerFromText(`SMC alarm on the ${N} after a power cut.`)).toBe("SMC");
    expect(makerFromText(`I spoke with Parker about the ${N} panel.`)).toBeNull();
    expect(offeredOwnNumber(TWO_MAKERS, { manufacturer: "Siemens", model: "TP700" })).toBe(N);
    expect(offeredOwnNumber(ONE_MAKER, { manufacturer: "Siemens", model: "TP700" })).toBe(N);
  });
});

describe("latestSubjectAnswer", () => {
  it("reads the newest valid answer and ignores anything malformed", () => {
    expect(latestSubjectAnswer([], KEY)).toBeNull();
    expect(latestSubjectAnswer([answered("this_machine")], KEY)).toBe("this_machine");
    expect(latestSubjectAnswer([answered("this_machine"), answered("something_else")], KEY)).toBe("something_else");
    expect(latestSubjectAnswer([answered("something_else"), { kind: SUBJECT_ANSWER_KIND, answer: "maybe", subjectKey: KEY }], KEY)).toBe("something_else");
    expect(latestSubjectAnswer([{ kind: "identity_proposal", manufacturer: "Siemens", model: "TP700" }, null, "x"], KEY)).toBeNull();
  });
});

describe("GET notebook detail: ask the technician (#6146)", () => {
  it("an old client gets main's result: the ticked number shows the status, no question", async () => {
    const body = await (await GET(oldClient, params)).json();
    expect(readConfirmedNumbers).toHaveBeenCalledTimes(1); // precondition: the ticked-number case
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("manualSearchScope");
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("a client that can ask gets the question and the status is withheld until answered", async () => {
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body.subjectQuestion).toEqual({ turnId: "t", manufacturer: "Siemens", model: "TP700", subjectKey: KEY });
  });

  it("'this machine' shows the status and stops asking", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("this_machine")] })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("manualSearchScope");
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("'something else' withholds the status and stops asking", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("something_else")] })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("an old client keeps main's result even when an answer is saved on the turn", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("something_else")] })] as never);
    const body = await (await GET(oldClient, params)).json();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("manualSearchScope");
  });

  it("the saved answer never reaches any client in the turns it returns", async () => {
    const citation = { docId: "d1", page: 4 };
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [citation, answered("this_machine")] })] as never);
    for (const req of [oldClient, askingClient, { nextUrl: { searchParams: new URLSearchParams() } } as unknown as NextRequest]) {
      const body = await (await GET(req, params)).json();
      expect(body.turns[0].evidence).toEqual([citation]);
    }
  });

  // The turn reader always fills in a list, but main served a turn without one (test doubles do
  // this), so removing saved answers must not break the read either.
  it("a turn with no evidence list is served as it is, to every client", async () => {
    const bare = { id: "t", question: TWO_MAKERS, ownerUserId: "u_1" };
    vi.mocked(listTurns).mockResolvedValue([bare] as never);
    for (const req of [oldClient, askingClient]) {
      const res = await GET(req, params);
      expect(res.status).toBe(200);
      expect((await res.json()).turns).toEqual([bare]);
    }
  });

  it("asks only under the newest answer: an older deciding question keeps main's result", async () => {
    // The newer question names another maker but no model, so it does not decide the thread.
    const NEWER = "Does the ABB drive need its own breaker?";
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { id: "t1" }), turn(NEWER, { id: "t2" })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(namesOtherMaker(NEWER, "Siemens", [N])).toBe(true); // precondition: only the deciding rule stops the ask
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: still the ticked-number case
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  // The window holds 50 turns that name another maker but no model, so it settles nothing and
  // the read reaches further back (`WIDEST_SUBJECT_READ`).
  const ABB_ONLY = "Does the ABB drive need its own breaker?";
  const fullWindow = () => Array.from({ length: 50 }, (_, i) => turn(ABB_ONLY, { id: `w${i}` }));

  // R1 F1: the answer belongs to the question it answered, and holds wherever that question still
  // decides the thread. A follow-up that decides nothing asks nothing new.
  it("'something else' still holds under a follow-up that decides nothing, with no new question", async () => {
    vi.mocked(listTurns).mockResolvedValue([
      turn(TWO_MAKERS, { id: "t1", evidence: [answered("something_else")] }),
      turn(ABB_ONLY, { id: "t2" }),
    ] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the ticked-number case
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("'this machine' still shows the status under a follow-up that decides nothing", async () => {
    vi.mocked(listTurns).mockResolvedValue([
      turn(TWO_MAKERS, { id: "t1", evidence: [answered("this_machine")] }),
      turn(ABB_ONLY, { id: "t2" }),
    ] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("'something else' further back than the window still holds", async () => {
    const window = fullWindow();
    vi.mocked(listTurns)
      .mockResolvedValueOnce(window as never)
      .mockResolvedValueOnce([turn(TWO_MAKERS, { id: "old", evidence: [answered("something_else")] }), ...window] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(listTurns).toHaveBeenCalledTimes(2); // precondition: the wider read ran
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("a later question about this machine alone settles it again after 'something else'", async () => {
    vi.mocked(listTurns).mockResolvedValue([
      turn(TWO_MAKERS, { id: "t1", evidence: [answered("something_else")] }),
      turn(ABB_ONLY, { id: "t2" }),
      turn(ONE_MAKER, { id: "t3" }),
    ] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  // R1 F2: a failed answer can be retried, and the retry rewrites the turn, so a failed turn is
  // never asked about (and the answer route refuses it: see the Postgres suite).
  it("never asks on a failed answer, which a retry would rewrite", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { answerStatus: "error" })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the ticked-number case
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("asks on an 'Eaton part no.' question beside the ticked number", async () => {
    const EATON = `Our Siemens TP700 Comfort panel trips whenever the Eaton part no. ${N} is fitted. What is the rated supply voltage?`;
    vi.mocked(listTurns).mockResolvedValue([turn(EATON)] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the ticked-number case
    expect(body.manualSearch).toBeNull();
    expect(body.subjectQuestion).toEqual({ turnId: "t", manufacturer: "Siemens", model: "TP700", subjectKey: KEY });
  });

  it("beyond the window: a deciding question further back keeps main's result, with no question", async () => {
    const window = fullWindow();
    vi.mocked(listTurns).mockResolvedValueOnce(window as never).mockResolvedValueOnce([turn(TWO_MAKERS, { id: "old" }), ...window] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(listTurns).toHaveBeenCalledTimes(2); // precondition: the wider read ran
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the ticked-number case
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("never asks about a turn the response does not hold (one saved between the two reads)", async () => {
    const window = fullWindow();
    vi.mocked(listTurns).mockResolvedValueOnce(window as never).mockResolvedValueOnce([...window, turn(TWO_MAKERS, { id: "late" })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(listTurns).toHaveBeenCalledTimes(2); // precondition: the wider read ran
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the ticked-number case
    expect(body.turns.map((t: { id: string }) => t.id)).not.toContain("late");
    expect(body).not.toHaveProperty("subjectQuestion");
    expect(body.manualSearch).toEqual(READY);
  });

  // R2 F3: the same read, with the other order-number labels.
  it.each([
    `Our Siemens TP700 Comfort panel trips whenever the Eaton order number ${N} is fitted. What is the rated supply voltage?`,
    `Our Siemens TP700 Comfort panel trips whenever the Eaton order no. ${N} is fitted. What is the rated supply voltage?`,
    `Our Siemens TP700 Comfort panel trips whenever the Eaton part # ${N} is fitted. What is the rated supply voltage?`,
    // #6178: a colon after the label's full stop, and a possessive maker.
    `Our Siemens TP700 Comfort panel trips whenever the Eaton order no.: ${N} is fitted. What is the rated supply voltage?`,
    `Our Siemens TP700 Comfort panel ${N} trips whenever Eaton’s breaker beside the ${N} opens. What is the rated supply voltage?`,
  ])("asks on %s", async (question) => {
    vi.mocked(listTurns).mockResolvedValue([turn(question)] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the ticked-number case
    expect(body.manualSearch).toBeNull();
    expect(body.subjectQuestion).toEqual({ turnId: "t", manufacturer: "Siemens", model: "TP700", subjectKey: KEY });
  });

  // R2 F9: an answer belongs to the identity and confirmation it was given for. After the maker
  // is corrected, or the identity is confirmed again, the question is asked again.
  const ABB_KEY = subjectKey({ ...SIEMENS_TP700, manufacturer: "ABB" }, [{ ...saved(N), manufacturer: "ABB" }]);
  it.each([
    ["this machine, given before the maker was corrected", answered("this_machine", ABB_KEY), {}],
    ["something else, given before the maker was corrected", answered("something_else", ABB_KEY), {}],
    ["this machine, given before the identity was confirmed again", answered("this_machine"), { confirmedAt: "2026-11-28T16:00:00.000Z" }],
  ])("'%s' no longer counts: the question is asked again", async (_label, answer, entry) => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answer] })] as never);
    readSubjectSnapshot.mockResolvedValue({ identity: SIEMENS_TP700, entries: [{ ...saved(N), ...entry }] });
    const current = subjectKey(SIEMENS_TP700, [{ ...saved(N), ...entry }]);
    expect((answer as { subjectKey: string }).subjectKey).not.toBe(current); // precondition: an answer for another key
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body.subjectQuestion).toEqual({ turnId: "t", manufacturer: "Siemens", model: "TP700", subjectKey: current });
  });

  // #6193 R1 F1: a saved answer that no longer counts (given before the identity changed) is not a
  // turn nobody answered. Wherever its question still decides the thread and cannot be asked again
  // (an older turn, one further back than the window, a failed answer), the status stays withheld.
  // It is asked again only under the newest answer (the it.each above).
  const STALE = subjectKey({ ...SIEMENS_TP700, identityRevision: 7 }, [saved(N)]);
  it.each([
    ["older than a follow-up that decides nothing", () => [turn(TWO_MAKERS, { id: "t1", evidence: [answered("@", STALE)] }), turn(ABB_ONLY, { id: "t2" })]],
    ["on a failed answer", () => [turn(TWO_MAKERS, { answerStatus: "error", evidence: [answered("@", STALE)] })]],
  ])("an answer that no longer counts, %s: withheld with no question, whatever it said", async (_label, rows) => {
    expect(STALE).not.toBe(KEY); // precondition: the saved answer is for another key
    for (const value of ["this_machine", "something_else"]) {
      const list = rows().map((t) => ({ ...t, evidence: t.evidence.map((e) => ({ ...(e as object), answer: value })) }));
      vi.mocked(listTurns).mockResolvedValue(list as never);
      const body = await (await GET(askingClient, params)).json();
      expect(body.manualSearch, value).toBeNull();
      expect(body.manualSearchScope, value).toBe("other_model");
      expect(body, value).not.toHaveProperty("subjectQuestion");
    }
  });

  it.each(["this_machine", "something_else"])("an answer that no longer counts ('%s'), further back than the window: withheld, no question", async (value) => {
    const window = fullWindow();
    vi.mocked(listTurns)
      .mockResolvedValueOnce(window as never)
      .mockResolvedValueOnce([turn(TWO_MAKERS, { id: "old", evidence: [answered(value, STALE)] }), ...window] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(listTurns).toHaveBeenCalledTimes(2); // precondition: the wider read ran
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("control: an old client keeps main's result with an answer that no longer counts on an older turn", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { id: "t1", evidence: [answered("something_else", STALE)] }), turn(ABB_ONLY, { id: "t2" })] as never);
    const body = await (await GET(oldClient, params)).json();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  // #6193 R2 F4: a saved answer governs its question whatever made the thread own. Here the
  // catalog number (set to the number the question names) makes it own without the ticked number;
  // one is still on record unless a row says otherwise, so the answer can be checked (R3 F5 below
  // covers none on record). Both the notebook read and the one-statement read carry the catalog-set
  // identity, so no row is withheld by the edit-during-the-read check instead.
  const CAT_NB = { ...NOTEBOOK, catalogNumber: N };
  const CAT_ID = { ...SIEMENS_TP700, catalogNumber: N, identityRevision: 1 };
  const CAT_KEY = subjectKey(CAT_ID, [saved(N)]);
  const catalogSet = (notebook: Record<string, unknown> = CAT_NB, entries: unknown[] = [saved(N)]) => {
    vi.mocked(getNotebook).mockResolvedValue(notebook as never);
    readSubjectSnapshot.mockResolvedValue({ identity: CAT_ID, entries });
  };
  const withheldNoQuestion = (body: Record<string, unknown>, label = "") => {
    expect(body.manualSearch, label).toBeNull();
    expect(body.manualSearchScope, label).toBe("other_model");
    expect(body, label).not.toHaveProperty("subjectQuestion");
  };
  const oldClientShows = async () => {
    const body = await (await GET(oldClient, params)).json();
    expect(body.manualSearch).toEqual(READY); // precondition: without the answer, the thread is own
    vi.mocked(readSubjectSnapshot).mockClear();
  };

  it.each(["this_machine", "something_else"])("R2 F4: catalog number set, an answer that no longer counts ('%s') on an older question: withheld, no question", async (value) => {
    catalogSet();
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { id: "t1", evidence: [answered(value)] }), turn(ABB_ONLY, { id: "t2" })] as never);
    await oldClientShows();
    expect(KEY).not.toBe(CAT_KEY); // precondition: the saved answer is for the identity before the edit
    withheldNoQuestion(await (await GET(askingClient, params)).json());
  });

  it("R2 F4: catalog number set, 'something else' that still counts: withheld, no question", async () => {
    catalogSet();
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("something_else", CAT_KEY)] })] as never);
    await oldClientShows();
    withheldNoQuestion(await (await GET(askingClient, params)).json());
  });

  it("R2 F4: catalog number set, an answer that no longer counts on the newest question: asked again for the identity now on record", async () => {
    catalogSet();
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("this_machine")] })] as never);
    await oldClientShows();
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body.subjectQuestion).toEqual({ turnId: "t", manufacturer: "Siemens", model: "TP700", subjectKey: CAT_KEY });
  });

  it("control: catalog number set, 'this machine' that still counts shows the status", async () => {
    catalogSet();
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { id: "t1", evidence: [answered("this_machine", CAT_KEY)] }), turn(ABB_ONLY, { id: "t2" })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the answer was checked
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("control: catalog number set and no saved answer: main's result, and the one-statement read is never made", async () => {
    catalogSet();
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { id: "t1" }), turn(ABB_ONLY, { id: "t2" })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).not.toHaveBeenCalled();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("control: an old client with 'something else' saved, catalog number set: main's result, no read", async () => {
    catalogSet();
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("something_else", CAT_KEY)] })] as never);
    const body = await (await GET(oldClient, params)).json();
    expect(readSubjectSnapshot).not.toHaveBeenCalled();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  // No key to check the answer against (the ticked numbers no longer apply once the identity was
  // settled another way), or the read failed: the answer cannot be shown to count, so it does not.
  it.each(["this_machine", "something_else"])("R2 F4: catalog number set, ticked numbers no longer apply, '%s' saved: withheld, no question", async (value) => {
    catalogSet({ ...CAT_NB, identitySourceType: "nameplate" });
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered(value, CAT_KEY)] })] as never);
    await oldClientShows();
    withheldNoQuestion(await (await GET(askingClient, params)).json());
    expect(readSubjectSnapshot).not.toHaveBeenCalled(); // precondition: there was no key to check against
  });

  it("R2 F4: catalog number set, the one-statement read fails with 'this machine' saved: withheld, no question", async () => {
    catalogSet();
    readSubjectSnapshot.mockRejectedValue(new Error("connection reset"));
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("this_machine", CAT_KEY)] })] as never);
    withheldNoQuestion(await (await GET(askingClient, params)).json());
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the read was tried and failed
  });

  // The saved answer is read before the wording: an answered question governs even when, with no
  // ticked number to go on, its wording alone no longer reads as naming another maker.
  it("R2 F4: an answered question governs before its wording is read", async () => {
    const PARKER_NEAR_NUMBER = `Siemens TP700 PARKER ${N} fault`;
    expect(namesOtherMaker(PARKER_NEAR_NUMBER, "Siemens", [N])).toBe(true); // precondition: it was asked with the number ticked
    expect(namesOtherMaker(PARKER_NEAR_NUMBER, "Siemens", [])).toBe(false); // precondition: without it the wording reads as one maker
    catalogSet({ ...CAT_NB, identitySourceType: "nameplate" });
    vi.mocked(listTurns).mockResolvedValue([turn(PARKER_NEAR_NUMBER, { evidence: [answered("something_else")] })] as never);
    await oldClientShows();
    withheldNoQuestion(await (await GET(askingClient, params)).json());
  });

  // #6193 R3 F5: a key with no ticked number in it holds no confirmation, so reopening and
  // confirming the same identity again leaves it unchanged. No question is asked on such a key, and
  // no answer saved under one counts: the status stays withheld until a question about this machine
  // alone, or a ticked number, settles it.
  const NO_TICK_KEY = subjectKey(CAT_ID, []);
  it("R3 F5: catalog number set, no ticked number, an answer that no longer counts on the newest question: withheld, no question", async () => {
    catalogSet(CAT_NB, []);
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("this_machine")] })] as never);
    await oldClientShows();
    expect(NO_TICK_KEY).not.toBe(KEY); // precondition: the saved answer no longer counts
    withheldNoQuestion(await (await GET(askingClient, params)).json());
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the identity now on record was read
  });

  it("R3 F5: catalog number set, 'this machine' saved under a key with no ticked number: withheld, no question", async () => {
    catalogSet(CAT_NB, []);
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("this_machine", NO_TICK_KEY)] })] as never);
    await oldClientShows();
    withheldNoQuestion(await (await GET(askingClient, params)).json());
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the key now on record was read, and it is the saved one
  });

  it("control: the same stale answer with the ticked number still on record is asked again", async () => {
    catalogSet(CAT_NB, [saved(N)]);
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("this_machine")] })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(body.subjectQuestion).toEqual({ turnId: "t", manufacturer: "Siemens", model: "TP700", subjectKey: CAT_KEY });
  });

  it("the key changes with the maker, model, catalog number, ticked number and confirmation, and nothing else", () => {
    const base = subjectKey(SIEMENS_TP700, [saved(N)]);
    expect(subjectKey({ ...SIEMENS_TP700 }, [saved(N)])).toBe(base);
    // An entry saved for another identity does not count for this one.
    expect(subjectKey(SIEMENS_TP700, [saved(N), { ...saved("X1"), model: "KTP400" }])).toBe(base);
    expect(subjectKey({ ...SIEMENS_TP700, manufacturer: "ABB" }, [saved(N)])).not.toBe(base);
    expect(subjectKey({ ...SIEMENS_TP700, manufacturer: "Siemens AG" }, [saved(N)])).not.toBe(base);
    expect(subjectKey({ ...SIEMENS_TP700, model: "TP900" }, [saved(N)])).not.toBe(base);
    expect(subjectKey({ ...SIEMENS_TP700, catalogNumber: "6AV2124-0GC01-0AX0" }, [saved(N)])).not.toBe(base);
    expect(subjectKey(SIEMENS_TP700, [saved("6AV2124-0GC01-0AX1")])).not.toBe(base);
    expect(subjectKey(SIEMENS_TP700, [{ ...saved(N), confirmedAt: "2026-11-28T16:00:00.000Z" }])).not.toBe(base);
    // #6177: and with the saved identity version.
    expect(subjectKey({ ...SIEMENS_TP700, identityRevision: 2 }, [saved(N)])).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  // #6177 (F9 of #6166): a catalog number set and then cleared leaves the identity looking as it
  // did, but the notebook's saved identity version moved on, so an earlier answer no longer counts.
  it("an answer given at an earlier identity version no longer counts: the question is asked again", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("this_machine")] })] as never);
    readSubjectSnapshot.mockResolvedValue({ identity: { ...SIEMENS_TP700, identityRevision: 2 }, entries: [saved(N)] });
    const current = subjectKey({ ...SIEMENS_TP700, identityRevision: 2 }, [saved(N)]);
    expect(current).not.toBe(KEY); // precondition: the saved answer is for another version
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).toHaveBeenCalledWith(TENANT, NB);
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body.subjectQuestion).toEqual({ turnId: "t", manufacturer: "Siemens", model: "TP700", subjectKey: current });
  });

  it("control: at the same identity version the saved answer still counts", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [answered("this_machine")] })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the version was read
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("an old client's read never reads the identity version, and its result is main's", async () => {
    readSubjectSnapshot.mockRejectedValue(new Error("column identity_revision does not exist"));
    const body = await (await GET(oldClient, params)).json();
    expect(readConfirmedNumbers).toHaveBeenCalledTimes(1); // precondition: the ticked-number case
    expect(readSubjectSnapshot).not.toHaveBeenCalled();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("a failed snapshot read (identity version included) withholds the status and asks nothing", async () => {
    readSubjectSnapshot.mockRejectedValue(new Error("column identity_revision does not exist"));
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the read was tried and failed
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  // #6193 R1 F2: the numbers and the key come from one snapshot. An identity edit that lands between
  // the notebook read and the snapshot gives no card, never one keyed to a state that never existed.
  it.each([
    ["the catalog number", { catalogNumber: N }],
    ["the maker", { manufacturer: "Siemens AG" }],
    ["the model", { model: "TP900" }],
  ])("an edit to %s during the read: withheld, no question", async (_label, edit) => {
    readSubjectSnapshot.mockResolvedValue({ identity: { ...SIEMENS_TP700, ...edit, identityRevision: 1 }, entries: [saved(N)] });
    const body = await (await GET(askingClient, params)).json();
    expect(readSubjectSnapshot).toHaveBeenCalledTimes(1); // precondition: the snapshot was read
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("control: an asking client's numbers and key come from the snapshot; the separate numbers read is never made", async () => {
    readConfirmedNumbers.mockResolvedValue([]); // had it been used, the thread would be withheld with no question
    readSubjectSnapshot.mockResolvedValue({ identity: { ...SIEMENS_TP700, identityRevision: 3 }, entries: [saved(N)] });
    const body = await (await GET(askingClient, params)).json();
    expect(readConfirmedNumbers).not.toHaveBeenCalled();
    expect(body.manualSearch).toBeNull();
    expect(body.subjectQuestion).toEqual({
      turnId: "t", manufacturer: "Siemens", model: "TP700", subjectKey: subjectKey({ ...SIEMENS_TP700, identityRevision: 3 }, [saved(N)]),
    });
  });

  it("never asks on an ownerless legacy turn, which nobody can answer", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { ownerUserId: null })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("a selected bench component still withholds, with no question", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(TWO_MAKERS, { evidence: [{ kind: "component_attribution", componentId: "c1", revision: 1, selectionVersion: 1, label: "Spare drive" }] })] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("control: no other maker named, the saved number settles it with no question", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(ONE_MAKER)] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("control: a person called Parker is not a maker, no question", async () => {
    vi.mocked(listTurns).mockResolvedValue([turn(`I spoke with Parker about our Siemens TP700 ${N} panel.`)] as never);
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearch).toEqual(READY);
    expect(body).not.toHaveProperty("subjectQuestion");
  });

  it("control: with no saved number the thread is withheld as on main, with no question", async () => {
    readSubjectSnapshot.mockResolvedValue({ identity: SIEMENS_TP700, entries: [] });
    const body = await (await GET(askingClient, params)).json();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body).not.toHaveProperty("subjectQuestion");
  });
});
