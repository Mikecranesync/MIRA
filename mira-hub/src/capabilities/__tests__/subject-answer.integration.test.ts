// #6146 slice 1: the technician's subject answer, against a real, disposable Postgres. Only the
// turn's owner can answer, only on a completed turn; a second answer replaces the first; and the
// save holds a row lock so an evidence write landing at the same moment is never lost (which no
// mock can prove). Then the whole read: the saved answer decides what the notebook read shows.
//
// From mira-hub/ (throwaway database only), with the same setup as
// confirmed-numbers.integration.test.ts (it needs migration 118 for the saved numbers):
//   export TEST_DATABASE_URL=postgres://postgres:testpw@127.0.0.1:55685/mira_test MIRA_TEST_DB_CONFIRM=DISPOSABLE
//   npx vitest run --config vitest.integration.config.ts src/capabilities/__tests__/subject-answer.integration.test.ts
// Not wired into CI (same status as the other notebook integration tests).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { NextRequest } from "next/server";

const URL_ = process.env.TEST_DATABASE_URL;
const { testPool } = vi.hoisted(() => {
  // R1 F6: this suite deletes and writes rows, so a set URL must be a loopback database confirmed
  // as disposable. Checked before the pool exists, so a wrong target is never contacted.
  const url = process.env.TEST_DATABASE_URL;
  if (url && (process.env.MIRA_TEST_DB_CONFIRM !== "DISPOSABLE" || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(new URL(url).hostname))) {
    throw new Error("subject-answer integration needs a loopback TEST_DATABASE_URL and MIRA_TEST_DB_CONFIRM=DISPOSABLE");
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Pool } = require("pg");
  return { testPool: new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }) as import("pg").Pool };
});
vi.mock("@/lib/db", () => ({ default: testPool }));
vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
// The manual search status reads the manual library; the subject rule is what is under test.
const currentManualSearchStatus = vi.hoisted(() => vi.fn());
vi.mock("@/capabilities/notebook-manual-acquisition", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/capabilities/notebook-manual-acquisition")>()),
  currentManualSearchStatus,
}));
vi.mock("@/lib/workspace-files", () => ({ listFilesForTarget: vi.fn(async () => []) }));
const d = URL_ ? describe : describe.skip;

import { recordSubjectAnswer, latestSubjectAnswer, SUBJECT_ANSWER_KIND } from "@/capabilities/subject-question";
import { GET } from "@/app/api/equipment-notebooks/[id]/route";
import { POST } from "@/app/api/equipment-notebooks/[id]/turns/[turnId]/subject/route";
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

const save = (over: Partial<Parameters<typeof recordSubjectAnswer>[0]> = {}) =>
  recordSubjectAnswer({ tenantId: TENANT, notebookId: NB, turnId: TURN, ownerUserId: OWNER, answer: "this_machine", ...over });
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

let client: pg.Client;

d("recordSubjectAnswer + the notebook read (real Postgres, #6146)", () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: URL_ });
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
    await testPool.query(
      `INSERT INTO equipment_notebooks (id, tenant_id, node_id, display_name, manufacturer, model, catalog_number,
         identity_status, identity_source_type, confirmed_numbers)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'subject bench', 'Siemens', 'TP700', '', 'user_confirmed', 'user', $4::jsonb)`,
      [NB, TENANT, NODE, JSON.stringify([{ number: N, code: N.replace(/-/g, ""), manufacturer: "Siemens", model: "TP700", confirmedAt: "2026-11-27T00:00:00.000Z" }])],
    );
    await testPool.query(
      `INSERT INTO equipment_notebook_turns (id, notebook_id, tenant_id, thread_id, question, evidence, owner_user_id, client_request_state)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::jsonb, $7, 'complete')`,
      [TURN, NB, TENANT, THREAD, TWO_MAKERS, JSON.stringify([CITATION]), OWNER],
    );
    vi.mocked(sessionOr401).mockResolvedValue({ userId: OWNER, tenantId: TENANT, email: "x@y", status: "trial", trialExpiresAt: null, role: "owner" } as never);
    currentManualSearchStatus.mockResolvedValue(READY);
  });

  it("saves one answer next to the turn's other evidence, and a second answer replaces it", async () => {
    expect(await save()).toBe(true);
    let e = await evidence();
    expect(e[0]).toEqual(CITATION);
    expect(answers(e)).toHaveLength(1);
    expect(latestSubjectAnswer(e)).toBe("this_machine");
    expect(await save({ answer: "something_else" })).toBe(true);
    expect(await save({ answer: "something_else" })).toBe(true);
    e = await evidence();
    expect(e[0]).toEqual(CITATION);
    expect(answers(e)).toHaveLength(1);
    expect(latestSubjectAnswer(e)).toBe("something_else");
  });

  it.each([
    ["another user", { ownerUserId: "someone-else" }],
    ["another tenant", { tenantId: OTHER_TENANT }],
    ["another notebook", { notebookId: "6146beef-0000-4000-8000-0000000000ff" }],
  ])("%s cannot answer, and the turn is unchanged", async (_label, over) => {
    expect(await save(over)).toBe(false);
    expect(await evidence()).toEqual([CITATION]);
  });

  it("an ownerless legacy turn cannot be answered", async () => {
    await setTurn({ owner: null });
    expect(await save()).toBe(false);
    expect(await evidence()).toEqual([CITATION]);
  });

  it("a turn still being answered cannot be answered", async () => {
    await setTurn({ state: "pending" });
    expect(await save()).toBe(false);
    expect(await evidence()).toEqual([CITATION]);
  });

  // R1 F2: a failed answer can be retried, and the retry rewrites the turn's evidence, so an
  // answer saved on it would be lost. A failed turn is never asked about, and cannot be answered.
  it("a failed answer cannot be answered", async () => {
    await testPool.query(`UPDATE equipment_notebook_turns SET answer_status = 'error' WHERE id = $1::uuid`, [TURN]);
    expect(await save()).toBe(false);
    expect(await evidence()).toEqual([CITATION]);
  });

  it("control: an answered or an insufficient-evidence turn can be answered", async () => {
    for (const status of ["answered", "insufficient_evidence"]) {
      await testPool.query(`UPDATE equipment_notebook_turns SET answer_status = $2 WHERE id = $1::uuid`, [TURN, status]);
      expect(await save()).toBe(true);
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
    expect(await saving).toBe(true);
    const e = await evidence();
    expect(e).toContainEqual({ kind: "late_write" });
    expect(latestSubjectAnswer(e)).toBe("this_machine");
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
    expect(asking.subjectQuestion).toEqual({ turnId: TURN, manufacturer: "Siemens", model: "TP700" });

    const answer = (value: string) =>
      POST({ json: async () => ({ answer: value }) } as unknown as NextRequest, { params: Promise.resolve({ id: NB, turnId: TURN }) });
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

    const oldAfter = await read({});
    expect(oldAfter.manualSearch).toEqual(READY);
    expect(oldAfter.turns[0].evidence).toEqual([CITATION]);
  });
});
