/**
 * #6169 R2 F1 against REAL Postgres (migrations 086–089 applied by scripts/setup-integration-db.mjs):
 * a completed reply rejected for output hygiene REPLAYS for a same-ID retry. It is not reclaimed,
 * so its saved 70E warning is what the technician gets back, and no second provider call answers
 * differently. A genuine provider failure is still reclaimed (a second try is wanted), and a new
 * request id always gets a fresh turn. Same fixture discipline as
 * src/lib/__tests__/notebook-turn-owner.integration.test.ts.
 *
 * Run: cd mira-hub && MIRA_TEST_DB_CONFIRM=DISPOSABLE TEST_DATABASE_URL=… npm run db:integration:setup \
 *   && npx vitest run --config vitest.integration.config.ts src/capabilities/__tests__/hygiene-claim-replay
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TENANT = "aaaaaaaa-6169-4000-8000-00000000000a";
const USER = "user-6169-integration";
const DIRECTIVE = { kind: "safety_notice", trigger: "energized-electrical-hazard" };

const { pool } = await vi.hoisted(async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (databaseUrl) {
    const target = new URL(databaseUrl);
    if (process.env.MIRA_TEST_DB_CONFIRM !== "DISPOSABLE" || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) || /prod|prd|staging/i.test(`${target.hostname} ${target.pathname}`)) {
      throw new Error("Turn integration tests require a loopback TEST_DATABASE_URL and MIRA_TEST_DB_CONFIRM=DISPOSABLE");
    }
  }
  const pg = await import("pg");
  return { pool: new pg.Pool({ connectionString: databaseUrl }) };
});
vi.mock("@/lib/db", () => ({ default: pool }));

import { claimNotebookTurnRequest, recordTurn } from "@/lib/equipment-notebooks";

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
let nb = "";
let fixtureVerified = false;
async function q(sql: string, values: unknown[] = []) {
  const c = await pool.connect();
  try { return await c.query(sql, values); } finally { c.release(); }
}

/** Claim, save the given failed turn under that claim, then retry the SAME request. */
async function savedThenRetried(clientRequestId: string, evidence: unknown[]) {
  const question = `hygiene replay ${clientRequestId.slice(-4)}`;
  const requestPayload = { message: question, sourceDocIds: [] };
  const first = await claimNotebookTurnRequest(TENANT, nb, { ownerUserId: USER, clientRequestId, question, requestPayload });
  if (first.status !== "claimed") throw new Error(`expected the first claim, got ${first.status}`);
  await recordTurn(TENANT, nb, {
    question, answerStatus: "error", answerText: null, enabledSourceDocIds: [], evidence, model: null,
    ownerUserId: USER, clientRequestId, claimToken: first.claimToken,
  });
  const retry = await claimNotebookTurnRequest(TENANT, nb, { ownerUserId: USER, clientRequestId, question, requestPayload });
  return { first, retry, question, requestPayload };
}

run("#6169 R2 F1: a saved output-hygiene rejection replays for a same-ID retry (integration)", () => {
  beforeAll(async () => {
    const ledger = await q("SELECT to_regclass('public.integration_schema_migrations') AS ledger");
    if (!ledger.rows[0]?.ledger) throw new Error("Run db:integration:setup on the disposable fixture first");
    const required = ["086_notebook_turn_owner.sql", "088_notebook_turn_idempotency.sql", "089_notebook_turn_request_claim.sql"];
    const applied = await q("SELECT file_name FROM public.integration_schema_migrations WHERE file_name = ANY($1::text[])", [required]);
    if (applied.rows.length !== required.length) throw new Error("Required disposable turn fixture migrations are missing");
    fixtureVerified = true;
    nb = (await q(`INSERT INTO equipment_notebooks (tenant_id, display_name, node_id) VALUES ($1::uuid, 'Hygiene replay', gen_random_uuid()) RETURNING id::text AS id`, [TENANT])).rows[0].id;
  });
  afterAll(async () => {
    try {
      if (fixtureVerified && nb) {
        await q(`DELETE FROM equipment_notebook_turns WHERE notebook_id = $1::uuid AND tenant_id = $2::uuid`, [nb, TENANT]);
        await q(`DELETE FROM equipment_notebooks WHERE id = $1::uuid AND tenant_id = $2::uuid`, [nb, TENANT]);
      }
    } finally {
      await pool.end();
    }
  });

  it("the energized hygiene rejection replays with its saved warning and marker", async () => {
    const evidence = [DIRECTIVE, { kind: "output_hygiene_failure", code: "unexpected_script" }];
    const { retry } = await savedThenRetried("61690000-0000-4000-8000-000000000001", evidence);
    expect(retry).toMatchObject({ status: "replay", turn: { answerStatus: "error", answerText: null, basis: null, evidence } });
  });

  it("a plain hygiene rejection (no warning) also replays", async () => {
    const { retry } = await savedThenRetried("61690000-0000-4000-8000-000000000002", [{ kind: "output_hygiene_failure", code: "draft_marker" }]);
    expect(retry.status).toBe("replay");
  });

  it("control: a genuine provider failure is still reclaimed for a second try", async () => {
    const { first, retry } = await savedThenRetried("61690000-0000-4000-8000-000000000003", [DIRECTIVE]);
    expect(retry.status).toBe("claimed");
    if (retry.status === "claimed" && first.status === "claimed") expect(retry.claimToken).not.toBe(first.claimToken);
  });

  it("control: a new request id after a hygiene rejection gets a fresh turn", async () => {
    const { question, requestPayload } = await savedThenRetried("61690000-0000-4000-8000-000000000004", [{ kind: "output_hygiene_failure", code: "draft_marker" }]);
    const fresh = await claimNotebookTurnRequest(TENANT, nb, { ownerUserId: USER, clientRequestId: "61690000-0000-4000-8000-000000000005", question, requestPayload });
    expect(fresh.status).toBe("claimed");
  });
});
