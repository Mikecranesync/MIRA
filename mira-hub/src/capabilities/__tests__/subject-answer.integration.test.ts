// #6146 slice 1: the technician's subject answer, against a real, disposable Postgres. Only the
// turn's owner can answer, only on a completed turn; a second answer replaces the first; and the
// save holds a row lock so an evidence write landing at the same moment is never lost (which no
// mock can prove). Then the whole read: the saved answer decides what the notebook read shows.
//
// From mira-hub/ (throwaway database only), with the same setup as
// confirmed-numbers.integration.test.ts (it needs migration 118 for the saved numbers), plus
// 119_notebook_identity_revision.sql added to MIRA_INTEGRATION_EXTRA_MIGRATIONS (#6177):
//   export TEST_DATABASE_URL=postgres://postgres:testpw@127.0.0.1:55685/mira_test MIRA_TEST_DB_CONFIRM=DISPOSABLE
//   npx vitest run --config vitest.integration.config.ts src/capabilities/__tests__/subject-answer.integration.test.ts
// Not wired into CI (same status as the other notebook integration tests).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { NextRequest } from "next/server";

// R1/R2 F6: this suite deletes and writes rows, so it opens only a database the shared disposable
// check accepts, before any connection exists; the pool and the client get the checked address.
const db = await vi.hoisted(async () => {
  const { openSubjectAnswerDatabase } = await import("./subject-answer-database");
  const { default: pgModule } = await import("pg");
  const { TEST_DATABASE_URL, MIRA_TEST_DB_CONFIRM } = process.env;
  return openSubjectAnswerDatabase({ TEST_DATABASE_URL, MIRA_TEST_DB_CONFIRM }, pgModule);
});
const testPool = db.pool as pg.Pool;
vi.mock("@/lib/db", () => ({ default: db.pool }));
vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
// The manual search status reads the manual library; the subject rule is what is under test.
const currentManualSearchStatus = vi.hoisted(() => vi.fn());
vi.mock("@/capabilities/notebook-manual-acquisition", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/capabilities/notebook-manual-acquisition")>()),
  currentManualSearchStatus,
}));
vi.mock("@/lib/workspace-files", () => ({ listFilesForTarget: vi.fn(async () => []) }));
const d = db.url ? describe : describe.skip;

import { recordSubjectAnswer, latestSubjectAnswer, subjectKey, SUBJECT_ANSWER_KIND } from "@/capabilities/subject-question";
import { GET } from "@/app/api/equipment-notebooks/[id]/route";
import { POST } from "@/app/api/equipment-notebooks/[id]/turns/[turnId]/subject/route";
import { updateNotebook } from "@/lib/equipment-notebooks";
import { confirmedNumberEntries } from "@/capabilities/confirmed-numbers";
import { confirmNotebookIdentity } from "@/capabilities/notebook-manual-acquisition";
import { sessionOr401 } from "@/lib/session";

const TENANT = "6146beef-0000-4000-8000-000000000001";
const OTHER_TENANT = "6146beef-0000-4000-8000-000000000009";
const NODE = "6146beef-0000-4000-8000-000000000002";
const NB = "6146beef-0000-4000-8000-000000000003";
const TURN = "6146beef-0000-4000-8000-000000000004";
const THREAD = "6146beef-0000-4000-8000-0000000000aa";
const OWNER = "6146-owner";
const N = "6AV2124-0GC01-0AX0";
const TWO_MAKERS = `Our Siemens TP700 Comfort panel ${N} trips when the ABB drive beside it starts. What is the rated supply voltage?`;
const CITATION = { docId: "d1", page: 4 };
const READY = { manufacturer: "Siemens", model: "TP700", running: false, message: "SIMATIC HMI Comfort Panels manual is ready in Sources." };
const CONFIRMED_AT = "2026-11-27T00:00:00.000Z";
const entry = (over: Record<string, string> = {}) => ({ number: N, code: N.replace(/-/g, ""), manufacturer: "Siemens", model: "TP700", confirmedAt: CONFIRMED_AT, ...over });
/** The key of the fixture's identity and confirmation (R2 F9). */
const KEY = subjectKey({ manufacturer: "Siemens", model: "TP700", catalogNumber: "", identityRevision: 0 }, [entry()]);
/** #6177: the saved identity version (migration 119). */
const MIGRATION_119 = join(__dirname, "../../../db/migrations/119_notebook_identity_revision.sql");
const revision = async () =>
  (await testPool.query<{ r: number }>(`SELECT identity_revision AS r FROM equipment_notebooks WHERE id = $1::uuid`, [NB])).rows[0]!.r;
const setColumns = (assignments: string) => testPool.query(`UPDATE equipment_notebooks SET ${assignments} WHERE id = $1::uuid`, [NB]);
const readNotebook = async (extra: Record<string, string>) =>
  (await GET(
    { nextUrl: { searchParams: new URLSearchParams({ threadId: THREAD, ...extra }) } } as unknown as NextRequest,
    { params: Promise.resolve({ id: NB }) },
  )).json();
const answerTurn = (value: string, key = KEY) =>
  POST({ json: async () => ({ answer: value, subjectKey: key }) } as unknown as NextRequest, { params: Promise.resolve({ id: NB, turnId: TURN }) });

const save = (over: Partial<Parameters<typeof recordSubjectAnswer>[0]> = {}) =>
  recordSubjectAnswer({ tenantId: TENANT, notebookId: NB, turnId: TURN, ownerUserId: OWNER, answer: "this_machine", subjectKey: KEY, ...over });
/** The real writers (R3): the notebook PATCH reopens the identity (a hand-written status, or a
 *  changed maker, which drops it to candidate), then the identity card confirms it again with the
 *  tick, which saves the number afresh with a new confirmation time. */
const reopenAndConfirm = async (manufacturer = "Siemens") => {
  const reopen: Parameters<typeof updateNotebook>[2] =
    manufacturer === "Siemens" ? { identityStatus: "candidate" } : { manufacturer };
  expect(await updateNotebook(TENANT, NB, reopen)).toBe(true);
  const card = await confirmNotebookIdentity(TENANT, NB, { manufacturer, model: "TP700", catalogNumber: "" }, { number: N, code: N.replace(/-/g, "") });
  expect(card).toEqual({ ok: true, numberSaved: true });
};
/** A confirmation transaction holding the notebook row, as the card's does (it locks the row
 *  FOR UPDATE first), and writing a new confirmation time. */
const confirmInside = (c: pg.Client) =>
  c.query(`UPDATE equipment_notebooks SET confirmed_numbers = $2::jsonb WHERE id = $1::uuid`, [
    NB,
    JSON.stringify([entry({ confirmedAt: "2026-11-28T16:00:00.000Z" })]),
  ]);
const evidence = async () =>
  ((await testPool.query<{ e: unknown[] }>(`SELECT evidence AS e FROM equipment_notebook_turns WHERE id = $1::uuid`, [TURN])).rows[0]!.e);
const answers = (e: unknown[]) => e.filter((x) => (x as { kind?: string }).kind === SUBJECT_ANSWER_KIND);
const setTurn = (fields: { owner?: string | null; state?: string }) =>
  testPool.query(
    `UPDATE equipment_notebook_turns SET owner_user_id = $2, client_request_state = $3 WHERE id = $1::uuid`,
    [TURN, fields.owner === undefined ? OWNER : fields.owner, fields.state ?? "complete"],
  );

/** Turns first: removing a notebook does not remove its turns. */
const wipe = async () => {
  await testPool.query(`DELETE FROM equipment_notebook_turns WHERE tenant_id IN ($1::uuid, $2::uuid)`, [TENANT, OTHER_TENANT]);
  await testPool.query(`DELETE FROM equipment_notebooks WHERE tenant_id IN ($1::uuid, $2::uuid)`, [TENANT, OTHER_TENANT]);
};

/** The bench notebook (Siemens TP700, number ticked on the identity card) and its two-maker question. */
const seed = async () => {
  await testPool.query(
    `INSERT INTO equipment_notebooks (id, tenant_id, node_id, display_name, manufacturer, model, catalog_number,
       identity_status, identity_source_type, confirmed_numbers)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'subject bench', 'Siemens', 'TP700', '', 'user_confirmed', 'user', $4::jsonb)`,
    [NB, TENANT, NODE, JSON.stringify([entry()])],
  );
  await testPool.query(
    `INSERT INTO equipment_notebook_turns (id, notebook_id, tenant_id, thread_id, question, evidence, owner_user_id, client_request_state)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::jsonb, $7, 'complete')`,
    [TURN, NB, TENANT, THREAD, TWO_MAKERS, JSON.stringify([CITATION]), OWNER],
  );
};

let client: pg.Client;

d("recordSubjectAnswer + the notebook read (real Postgres, #6146)", () => {
  beforeAll(async () => {
    client = db.client as pg.Client;
    await client.connect();
  });
  afterAll(async () => {
    await wipe();
    await client?.end();
    await testPool.end();
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    await wipe();
    await seed();
    vi.mocked(sessionOr401).mockResolvedValue({ userId: OWNER, tenantId: TENANT, email: "x@y", status: "trial", trialExpiresAt: null, role: "owner" } as never);
    currentManualSearchStatus.mockResolvedValue(READY);
  });

  it("saves one answer next to the turn's other evidence, and a second answer replaces it", async () => {
    expect(await save()).toBe("saved");
    let e = await evidence();
    expect(e[0]).toEqual(CITATION);
    expect(answers(e)).toHaveLength(1);
    expect(latestSubjectAnswer(e, KEY)).toBe("this_machine");
    expect(await save({ answer: "something_else" })).toBe("saved");
    expect(await save({ answer: "something_else" })).toBe("saved");
    e = await evidence();
    expect(e[0]).toEqual(CITATION);
    expect(answers(e)).toHaveLength(1);
    expect(latestSubjectAnswer(e, KEY)).toBe("something_else");
  });

  it.each([
    ["another user", { ownerUserId: "someone-else" }],
    ["another tenant", { tenantId: OTHER_TENANT }],
    ["another notebook", { notebookId: "6146beef-0000-4000-8000-0000000000ff" }],
  ])("%s cannot answer, and the turn is unchanged", async (_label, over) => {
    expect(await save(over)).toBe("not_found");
    expect(await evidence()).toEqual([CITATION]);
  });

  it("an ownerless legacy turn cannot be answered", async () => {
    await setTurn({ owner: null });
    expect(await save()).toBe("not_found");
    expect(await evidence()).toEqual([CITATION]);
  });

  it("a turn still being answered cannot be answered", async () => {
    await setTurn({ state: "pending" });
    expect(await save()).toBe("not_found");
    expect(await evidence()).toEqual([CITATION]);
  });

  // R1 F2: a failed answer can be retried, and the retry rewrites the turn's evidence, so an
  // answer saved on it would be lost. A failed turn is never asked about, and cannot be answered.
  it("a failed answer cannot be answered", async () => {
    await testPool.query(`UPDATE equipment_notebook_turns SET answer_status = 'error' WHERE id = $1::uuid`, [TURN]);
    expect(await save()).toBe("not_found");
    expect(await evidence()).toEqual([CITATION]);
  });

  it("control: an answered or an insufficient-evidence turn can be answered", async () => {
    for (const status of ["answered", "insufficient_evidence"]) {
      await testPool.query(`UPDATE equipment_notebook_turns SET answer_status = $2 WHERE id = $1::uuid`, [TURN, status]);
      expect(await save()).toBe("saved");
    }
  });

  it("waits for a concurrent evidence write on the same turn and keeps it", async () => {
    await client.query("BEGIN");
    await client.query(`SELECT 1 FROM equipment_notebook_turns WHERE id = $1::uuid FOR UPDATE`, [TURN]);
    const saving = save();
    let settled = false;
    void saving.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect(settled).toBe(false); // precondition: the save is waiting on the row lock
    await client.query(
      `UPDATE equipment_notebook_turns SET evidence = evidence || '[{"kind":"late_write"}]'::jsonb WHERE id = $1::uuid`,
      [TURN],
    );
    await client.query("COMMIT");
    expect(await saving).toBe("saved");
    const e = await evidence();
    expect(e).toContainEqual({ kind: "late_write" });
    expect(latestSubjectAnswer(e, KEY)).toBe("this_machine");
  });

  // R2 F9: an answer belongs to the identity and confirmation the question was asked for.
  it.each([
    ["the identity reopened and confirmed again on the card", "Siemens"],
    ["the maker corrected and confirmed on the card", "Siemens AG"],
  ])("after %s, an answer from the card shown before is refused and nothing is saved", async (_label, manufacturer) => {
    await reopenAndConfirm(manufacturer);
    expect(await save()).toBe("changed");
    expect(await evidence()).toEqual([CITATION]);
  });

  it("control: submitting the card again on the confirmed identity changes nothing, so the answer still saves", async () => {
    const card = await confirmNotebookIdentity(TENANT, NB, { manufacturer: "Siemens", model: "TP700", catalogNumber: "" }, { number: N, code: N.replace(/-/g, "") });
    expect(card).toEqual({ ok: true, numberSaved: true }); // precondition: the card accepted it
    expect(await save()).toBe("saved");
  });

  it("a confirmation landing at the same moment is waited for, and the card shown before is then refused", async () => {
    let saving: ReturnType<typeof save> | undefined;
    let settled = false;
    let waited = false;
    await client.query("BEGIN");
    try {
      await client.query(`SELECT 1 FROM equipment_notebooks WHERE id = $1::uuid FOR UPDATE`, [NB]);
      await confirmInside(client);
      saving = save();
      void saving.then(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 300));
      waited = !settled; // read while the lock is still held
    } finally {
      await client.query("COMMIT"); // always, so a failed check never leaves the row locked
    }
    expect(waited).toBe(true); // precondition: the save waited for the confirmation
    expect(await saving).toBe("changed");
    expect(await evidence()).toEqual([CITATION]);
  });

  it("control: with the identity unchanged, the same key saves", async () => {
    expect(await save()).toBe("saved");
    expect(latestSubjectAnswer(await evidence(), KEY)).toBe("this_machine");
  });

  // #6177 (F9 of #6166): an identity change that is later undone leaves the notebook looking as it
  // did, so the key needs the notebook's saved identity version (migration 119) to tell them apart.
  it("migration 119: the identity version goes up once per real change to the maker, model or catalog number, and on nothing else", async () => {
    expect(await revision()).toBe(0); // a new notebook starts at 0
    await setColumns(`display_name = 'renamed', serial_number = 'S1', identity_status = 'candidate', confirmed_numbers = '[]'::jsonb, last_opened_at = now()`);
    expect(await revision()).toBe(0);
    await setColumns(`manufacturer = 'Siemens', model = 'TP700', catalog_number = ''`); // the same values written again
    expect(await revision()).toBe(0);
    await setColumns(`catalog_number = NULL`); // missing and empty are the same to the key
    expect(await revision()).toBe(0);
    await setColumns(`catalog_number = '6AV2124-0GC01-0AX0'`);
    expect(await revision()).toBe(1);
    await setColumns(`catalog_number = ''`);
    expect(await revision()).toBe(2);
    await setColumns(`manufacturer = 'Siemens AG'`);
    expect(await revision()).toBe(3);
    await setColumns(`model = 'TP900'`);
    expect(await revision()).toBe(4);
    await setColumns(`manufacturer = 'Siemens', model = 'TP700'`); // one write, one step
    expect(await revision()).toBe(5);
    await setColumns(`identity_revision = 0`); // the count belongs to the trigger; a direct write cannot reset it
    expect(await revision()).toBe(5);
  });

  it("after the catalog number is set and then cleared, an answer from the card shown before is refused and nothing is saved", async () => {
    expect(await updateNotebook(TENANT, NB, { catalogNumber: N })).toBe(true);
    expect(await updateNotebook(TENANT, NB, { catalogNumber: "" })).toBe(true);
    const nb = (await testPool.query(`SELECT catalog_number, confirmed_numbers, identity_status FROM equipment_notebooks WHERE id = $1::uuid`, [NB])).rows[0];
    expect(nb).toEqual({ catalog_number: "", confirmed_numbers: [entry()], identity_status: "user_confirmed" }); // precondition: it looks as before
    expect(await save()).toBe("changed");
    expect(await evidence()).toEqual([CITATION]);
  });

  it.each([
    ["the name edited", { displayName: "renamed bench" }],
    ["the same catalog number written again", { catalogNumber: "" }],
  ])("control: after %s, the card shown before still saves", async (_label, patch) => {
    expect(await updateNotebook(TENANT, NB, patch)).toBe(true);
    expect(await save()).toBe("saved");
  });

  it("end to end (#6177): after the catalog number is set and cleared, the question is asked again and the card shown before is refused", async () => {
    expect((await readNotebook({ canAskSubject: "1" })).subjectQuestion?.subjectKey).toBe(KEY);
    expect((await answerTurn("this_machine")).status).toBe(200);
    expect((await readNotebook({ canAskSubject: "1" })).manualSearch).toEqual(READY); // precondition: the answer counted
    expect(await updateNotebook(TENANT, NB, { catalogNumber: N })).toBe(true);
    expect(await updateNotebook(TENANT, NB, { catalogNumber: "" })).toBe(true);
    const again = await readNotebook({ canAskSubject: "1" });
    expect(again.manualSearch).toBeNull();
    expect(again.manualSearchScope).toBe("other_model");
    const newKey: string = again.subjectQuestion?.subjectKey;
    expect(again.subjectQuestion).toEqual({ turnId: TURN, manufacturer: "Siemens", model: "TP700", subjectKey: newKey });
    expect(newKey).toMatch(/^[0-9a-f]{64}$/);
    expect(newKey).not.toBe(KEY);
    const stale = await answerTurn("this_machine");
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "question_changed" });
    expect((await answerTurn("this_machine", newKey)).status).toBe(200);
    expect((await readNotebook({ canAskSubject: "1" })).manualSearch).toEqual(READY);
    expect((await readNotebook({})).manualSearch).toEqual(READY); // an old client: main's result throughout
  });

  // #6193 R1 F1: an answer that no longer counts is not "never asked". While its question still
  // decides the thread, the status stays withheld; it is asked again only under the newest answer.
  const FOLLOW_UP = "6146beef-0000-4000-8000-000000000005";
  const addFollowUp = () =>
    testPool.query(
      `INSERT INTO equipment_notebook_turns (id, notebook_id, tenant_id, thread_id, question, evidence, owner_user_id, client_request_state, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'Does the ABB drive need its own breaker?', '[]'::jsonb, $5, 'complete', now() + interval '1 minute')`,
      [FOLLOW_UP, NB, TENANT, THREAD, OWNER],
    );
  const stillWithheld = (body: { manualSearch: unknown; manualSearchScope?: string; subjectQuestion?: unknown }) => {
    expect(body.manualSearch).toBeNull();
    expect(body.manualSearchScope).toBe("other_model");
    expect(body).not.toHaveProperty("subjectQuestion");
  };
  it.each([
    ["the catalog number is set and cleared", async () => {
      expect(await updateNotebook(TENANT, NB, { catalogNumber: N })).toBe(true);
      // #6193 R2 F4: read while the question's number is still the catalog number on record.
      stillWithheld(await readNotebook({ canAskSubject: "1" }));
      expect(await updateNotebook(TENANT, NB, { catalogNumber: "" })).toBe(true);
    }],
    ["the identity is confirmed again", () => reopenAndConfirm()],
  ])("R1 F1 (#6193): after %s, 'something else' under a follow-up keeps the status withheld, with no question", async (_label, edit) => {
    expect((await answerTurn("something_else")).status).toBe(200);
    await addFollowUp();
    const before = await readNotebook({ canAskSubject: "1" });
    expect(before.turns.map((t: { id: string }) => t.id)).toEqual([TURN, FOLLOW_UP]); // precondition: the follow-up is the newest answer
    stillWithheld(before);
    await edit();
    expect((await readNotebook({ canAskSubject: "1" })).subjectQuestion).toBeUndefined();
    const keyNow = subjectKey(
      { manufacturer: "Siemens", model: "TP700", catalogNumber: "", identityRevision: await revision() },
      ((await testPool.query<{ c: unknown }>(`SELECT confirmed_numbers AS c FROM equipment_notebooks WHERE id = $1::uuid`, [NB])).rows[0]!.c as never),
    );
    expect(keyNow).not.toBe(KEY); // precondition: the saved answer no longer counts
    stillWithheld(await readNotebook({ canAskSubject: "1" }));
    expect((await readNotebook({})).manualSearch).toEqual(READY); // an old client: main's result
  });

  // #6193 R1 F2: an identity edit committed while the read is running. The read loaded the notebook
  // before the edit and the identity version after it; a card keyed to that mix would be refused by
  // the answer route although nothing changed after it was shown.
  it("R1 F2 (#6193): an identity edit landing during the read never yields a key for a state that never existed", async () => {
    const MIXED = subjectKey({ manufacturer: "Siemens", model: "TP700", catalogNumber: "", identityRevision: 1 }, [entry()]);
    currentManualSearchStatus.mockImplementationOnce(async () => {
      expect(await updateNotebook(TENANT, NB, { catalogNumber: N })).toBe(true);
      return READY;
    });
    const body = await readNotebook({ canAskSubject: "1" });
    expect(body.notebook.catalogNumber).toBe(""); // precondition: the notebook was loaded before the edit
    expect(await revision()).toBe(1); // precondition: the edit landed inside the read
    expect(body.subjectQuestion?.subjectKey).not.toBe(MIXED);
    stillWithheld(body);
  });

  // #6193 R2 F4: the rule as a class, not one path. From "answered, with a follow-up that decides
  // nothing", every one- and two-step sequence of real identity writes. After every step, for a
  // client that can be asked: the status shows only on 'this machine' whose key is still the one it
  // was given for, and nothing is asked (the answered question is not the newest). With no answer
  // saved, that client gets an old client's result; an old client's result never depends on the
  // answer.
  const keyNow = async () => {
    const r = (
      await testPool.query<{ m: string | null; mo: string | null; c: string | null; rev: unknown; n: unknown }>(
        `SELECT manufacturer AS m, model AS mo, catalog_number AS c, identity_revision AS rev, confirmed_numbers AS n
           FROM equipment_notebooks WHERE id = $1::uuid`,
        [NB],
      )
    ).rows[0]!;
    return subjectKey({ manufacturer: r.m, model: r.mo, catalogNumber: r.c, identityRevision: Number(r.rev) }, confirmedNumberEntries(r.n));
  };
  const IDENTITY_WRITES: [string, () => Promise<unknown>][] = [
    ["the catalog number set to the question's number", () => updateNotebook(TENANT, NB, { catalogNumber: N })],
    ["another catalog number set", () => updateNotebook(TENANT, NB, { catalogNumber: "6AV2124-0GC01-0AX1" })],
    ["the catalog number cleared", () => updateNotebook(TENANT, NB, { catalogNumber: "" })],
    ["the maker changed", () => updateNotebook(TENANT, NB, { manufacturer: "Siemens AG" })],
    ["the model changed", () => updateNotebook(TENANT, NB, { model: "TP900" })],
    ["the identity confirmed again", () => reopenAndConfirm()],
    ["the same values written again", async () => {
      const r = (
        await testPool.query<{ m: string; mo: string; c: string | null }>(
          `SELECT manufacturer AS m, model AS mo, catalog_number AS c FROM equipment_notebooks WHERE id = $1::uuid`,
          [NB],
        )
      ).rows[0]!;
      return updateNotebook(TENANT, NB, { manufacturer: r.m, model: r.mo, catalogNumber: r.c ?? "" });
    }],
  ];
  const SEQUENCES = [
    ...IDENTITY_WRITES.map((a) => [a]),
    ...IDENTITY_WRITES.flatMap((a) => IDENTITY_WRITES.map((b) => [a, b])),
  ].map((seq) => [seq.map(([label]) => label).join(", then "), seq] as const);
  it.each(SEQUENCES)("R2 F4 (#6193): after %s, a saved answer still decides", async (_label, seq) => {
    const oldResults: string[][] = [];
    for (const answer of ["this_machine", "something_else", null] as const) {
      await wipe();
      await seed();
      if (answer) expect((await answerTurn(answer)).status).toBe(200);
      await addFollowUp();
      expect(await keyNow()).toBe(KEY); // precondition: the start state is the one the answer was given for
      const old: string[] = [];
      for (const [step, write] of [["the start", null] as const, ...seq]) {
        if (write) await write();
        const asking = await readNotebook({ canAskSubject: "1" });
        const plain = await readNotebook({});
        old.push(JSON.stringify([plain.manualSearch, plain.manualSearchScope ?? null, plain.subjectQuestion ?? null]));
        const where = `${answer ?? "no answer"} after ${step}`;
        if (answer) {
          const current = (await keyNow()) === KEY;
          expect(asking.manualSearch !== null, where).toBe(answer === "this_machine" && current);
          expect(asking.subjectQuestion, where).toBeUndefined();
        } else {
          expect([asking.manualSearch, asking.manualSearchScope ?? null, asking.subjectQuestion ?? null], where).toEqual([
            plain.manualSearch, plain.manualSearchScope ?? null, null,
          ]);
        }
      }
      oldResults.push(old);
    }
    expect(oldResults[0]).toEqual(oldResults[2]);
    expect(oldResults[1]).toEqual(oldResults[2]);
  }, 30000);

  it("R2 F4 (#6193): with the catalog number set to the question's number, asked again, the answer saved through the route, then followed", async () => {
    expect((await answerTurn("something_else")).status).toBe(200);
    expect(await updateNotebook(TENANT, NB, { catalogNumber: N })).toBe(true);
    expect(await revision()).toBe(1); // precondition: the edit counted
    const catKey = subjectKey({ manufacturer: "Siemens", model: "TP700", catalogNumber: N, identityRevision: 1 }, [entry()]);
    expect((await readNotebook({})).manualSearch).toEqual(READY); // precondition: the catalog number alone makes the thread own
    const asked = await readNotebook({ canAskSubject: "1" });
    expect(asked.manualSearch).toBeNull();
    expect(asked.manualSearchScope).toBe("other_model");
    expect(asked.subjectQuestion).toEqual({ turnId: TURN, manufacturer: "Siemens", model: "TP700", subjectKey: catKey });
    expect((await answerTurn("this_machine", catKey)).status).toBe(200);
    const shown = await readNotebook({ canAskSubject: "1" });
    expect(shown.manualSearch).toEqual(READY);
    expect(shown).not.toHaveProperty("subjectQuestion");
    expect((await answerTurn("something_else", catKey)).status).toBe(200);
    stillWithheld(await readNotebook({ canAskSubject: "1" }));
  });

  // #6193 R3 F5: a key with no ticked number holds no confirmation, so reopening and confirming the
  // same identity again does not change it. The save refuses any answer while no ticked number for
  // this identity is on record, in the same locked read that checks the key.
  it("R3 F5 (#6193): with no ticked number on record, an answer is refused even with the current key", async () => {
    await setColumns(`confirmed_numbers = '[]'::jsonb`);
    const current = subjectKey({ manufacturer: "Siemens", model: "TP700", catalogNumber: "", identityRevision: await revision() }, []);
    const before = await evidence();
    expect(await save({ subjectKey: current })).toBe("changed");
    expect(await evidence()).toEqual(before);
    expect(answers(await evidence())).toHaveLength(0); // precondition: nothing was saved before either
  });

  it("R3 F5 (#6193): reopened and confirmed again with the catalog number and no tick: never asked, the old card refused, still withheld", async () => {
    const catalogIdentity = { manufacturer: "Siemens", model: "TP700", catalogNumber: N };
    expect((await answerTurn("something_else")).status).toBe(200);
    expect(await updateNotebook(TENANT, NB, { catalogNumber: N })).toBe(true);
    const catKey = subjectKey({ ...catalogIdentity, identityRevision: await revision() }, [entry()]);
    expect((await readNotebook({ canAskSubject: "1" })).subjectQuestion?.subjectKey).toBe(catKey); // precondition: the card the technician was shown
    const numbersOnRecord = async () =>
      (await testPool.query<{ c: unknown[] }>(`SELECT confirmed_numbers AS c FROM equipment_notebooks WHERE id = $1::uuid`, [NB])).rows[0]!.c;
    const noTickKey = async () => subjectKey({ ...catalogIdentity, identityRevision: await revision() }, []);
    let previous: string | null = null;
    for (let pass = 1; pass <= 2; pass++) {
      expect(await updateNotebook(TENANT, NB, { identityStatus: "candidate" })).toBe(true);
      expect(await numbersOnRecord()).toEqual([]); // precondition: reopening drops the ticked numbers
      const reopened = await noTickKey();
      if (previous) expect(reopened).toBe(previous); // precondition: a status-only reopen leaves the last key current
      const seen = await evidence();
      expect((await answerTurn("this_machine", catKey)).status).toBe(409);
      // The key now on record: only the no-ticked-number rule refuses it.
      expect((await answerTurn("this_machine", reopened)).status).toBe(409);
      expect(await evidence()).toEqual(seen);
      stillWithheld(await readNotebook({ canAskSubject: "1" }));
      expect(await confirmNotebookIdentity(TENANT, NB, catalogIdentity, { number: N, code: N.replace(/-/g, "") })).toEqual({ ok: true, numberSaved: false });
      expect(await numbersOnRecord()).toEqual([]); // precondition: no ticked number is on record
      const noTick = await noTickKey();
      expect(noTick).toBe(reopened); // precondition: confirming the same identity again leaves the key unchanged
      stillWithheld(await readNotebook({ canAskSubject: "1" }));
      expect((await answerTurn("this_machine", noTick)).status).toBe(409);
      expect(await evidence()).toEqual(seen);
      stillWithheld(await readNotebook({ canAskSubject: "1" }));
      expect((await readNotebook({})).manualSearch).toEqual(READY); // an old client: main's result
      previous = noTick;
    }
  });

  it("end to end: asked, answered through the route, then shown; an old client never changes", async () => {
    const read = async (extra: Record<string, string>) =>
      (await GET(
        { nextUrl: { searchParams: new URLSearchParams({ threadId: THREAD, ...extra }) } } as unknown as NextRequest,
        { params: Promise.resolve({ id: NB }) },
      )).json();
    const old = await read({});
    expect(old.manualSearch).toEqual(READY); // main's result: the ticked number settles it
    const asking = await read({ canAskSubject: "1" });
    expect(asking.manualSearch).toBeNull();
    expect(asking.manualSearchScope).toBe("other_model");
    expect(asking.subjectQuestion).toEqual({ turnId: TURN, manufacturer: "Siemens", model: "TP700", subjectKey: KEY });

    const answer = (value: string, key = KEY) =>
      POST({ json: async () => ({ answer: value, subjectKey: key }) } as unknown as NextRequest, { params: Promise.resolve({ id: NB, turnId: TURN }) });
    expect((await answer("something_else")).status).toBe(200);
    const other = await read({ canAskSubject: "1" });
    expect(other.manualSearch).toBeNull();
    expect(other).not.toHaveProperty("subjectQuestion");
    expect(other.turns[0].evidence).toEqual([CITATION]);

    expect((await answer("this_machine")).status).toBe(200);
    const own = await read({ canAskSubject: "1" });
    expect(own.manualSearch).toEqual(READY);
    expect(own).not.toHaveProperty("subjectQuestion");
    expect(own.turns[0].evidence).toEqual([CITATION]);

    // R2 F9: confirmed again, the saved answer no longer counts: the question is asked again under
    // a new key, the card shown before is refused, and the new card's answer decides.
    await reopenAndConfirm();
    const again = await read({ canAskSubject: "1" });
    expect(again.manualSearch).toBeNull();
    expect(again.manualSearchScope).toBe("other_model");
    const newKey: string = again.subjectQuestion?.subjectKey;
    expect(again.subjectQuestion).toEqual({ turnId: TURN, manufacturer: "Siemens", model: "TP700", subjectKey: newKey });
    expect(newKey).toMatch(/^[0-9a-f]{64}$/);
    expect(newKey).not.toBe(KEY);
    const stale = await answer("this_machine");
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "question_changed" });
    expect((await read({ canAskSubject: "1" })).subjectQuestion?.subjectKey).toBe(newKey);
    expect((await answer("this_machine", newKey)).status).toBe(200);
    expect((await read({ canAskSubject: "1" })).manualSearch).toEqual(READY);

    const oldAfter = await read({});
    expect(oldAfter.manualSearch).toEqual(READY);
    expect(oldAfter.turns[0].evidence).toEqual([CITATION]);
  });

  // Last on purpose: it applies migration 119 again, which would restore a trigger a mutation run
  // removed and hide it from the walks above.
  it("migration 119 applies again without changing anything", async () => {
    await setColumns(`catalog_number = 'X1'`);
    const sql = readFileSync(MIGRATION_119, "utf8");
    await testPool.query(sql);
    await testPool.query(sql);
    expect(await revision()).toBe(1);
    const triggers = await testPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = 'equipment_notebooks'::regclass AND tgname = 'equipment_notebooks_identity_revision'`,
    );
    expect(triggers.rows[0]!.n).toBe(1);
    await setColumns(`catalog_number = 'X2'`);
    expect(await revision()).toBe(2); // still one step per change
  });
});
