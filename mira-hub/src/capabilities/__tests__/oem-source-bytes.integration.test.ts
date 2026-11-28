// #6119: migration 119 and the stored manual copy, against a real, disposable Postgres.
// The migration is applied from db/pending-migrations/ (it is held out of db/migrations/ until
// Mike approves the staging apply — migration-verify.yml applies that folder to staging Neon).
// Proves: the migration is idempotent, the Hub's app role can only READ the copy (the trusted
// crawler writes it, with the chunks, in one transaction — mira-crawler
// tests/test_oem_edition_swap_integration.py), the resolver never returns a private row, and
// the Hub serves exactly the stored bytes and their read-in time, or not_stored.
//
// From mira-hub/ (throwaway database only):
//   docker run -d --name mira6119-pg -e POSTGRES_PASSWORD=testpw -e POSTGRES_DB=mira_test -p 55619:5432 postgres:16
//   export TEST_DATABASE_URL=postgres://postgres:testpw@127.0.0.1:55619/mira_test MIRA_TEST_DB_CONFIRM=DISPOSABLE
//   node scripts/setup-integration-db.mjs
//   npx vitest run --config vitest.integration.config.ts src/capabilities/__tests__/oem-source-bytes.integration.test.ts
// Not wired into CI (same status as confirmed-numbers.integration.test.ts).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Pool } from "pg";

// The pool is built only for an explicit disposable loopback database (the repository's shared
// validator): without MIRA_TEST_DB_CONFIRM=DISPOSABLE, or for any other host, the suite throws
// before a single connection or query.
vi.mock("@/lib/db", async () => {
  const { equipmentTestDatabaseUrl } = await import("../../../scripts/equipment-test-database.mjs");
  const { Pool: PgPool } = await import("pg");
  const url = equipmentTestDatabaseUrl(process.env.TEST_DATABASE_URL ?? "", process.env.MIRA_TEST_DB_CONFIRM ?? "");
  return { default: new PgPool({ connectionString: url }) };
});

import dbPool from "@/lib/db";
import { RESOLVE_SOURCE_SQL, oemSourceBytes, sha256Hex, type SourceDeps } from "@/capabilities/oem-source-bytes";

const testPool = dbPool as unknown as Pool;
const deps: SourceDeps = { db: testPool as unknown as SourceDeps["db"] };

const MIGRATION = readFileSync(join(__dirname, "../../../db/pending-migrations/119_oem_source_documents.sql"), "utf8");
const TENANT = "6119beef-0000-4000-8000-0000000000aa";
const PUBLIC_ENTRY = "6119beef-0000-4000-8000-000000000001";
const PRIVATE_ENTRY = "6119beef-0000-4000-8000-000000000002";
const URL_OK = "https://cache.industry.siemens.com/dl/files/6119-g120.pdf";
const URL_PRIVATE = "https://cache.industry.siemens.com/dl/files/6119-private.pdf";
const PDF = Buffer.from("%PDF-1.7\n6119\n%%EOF\n");

const wipe = async () => {
  await testPool.query(`DELETE FROM oem_source_documents WHERE source_url IN ($1, $2)`, [URL_OK, URL_PRIVATE]);
};
/** What the crawler writes (ingest/source_documents.py _UPSERT_SQL), as the owner role. */
const crawlerStores = (url: string, bytes: Buffer) =>
  testPool.query(
    `INSERT INTO oem_source_documents (url_sha256, source_url, content, content_sha256, byte_length, etag)
     VALUES ($1, $2, $3, $4, $5, '"e1"')`,
    [sha256Hex(url), url, bytes, createHash("sha256").update(bytes).digest("hex"), bytes.byteLength],
  );

beforeAll(async () => {
  await testPool.query(MIGRATION);
  await testPool.query(MIGRATION); // idempotent: a second apply is a no-op, not an error
  await testPool.query(`DELETE FROM knowledge_entries WHERE id IN ($1::uuid, $2::uuid)`, [PUBLIC_ENTRY, PRIVATE_ENTRY]);
  await testPool.query(
    `INSERT INTO knowledge_entries (id, tenant_id, content, source_url, source_page, is_private, metadata)
     VALUES ($1::uuid, $3::uuid, 'F30011 line fault', $4, 906, false, jsonb_build_object('content_sha256', $6::text)),
            ($2::uuid, $3::uuid, 'private upload', $5, 1, true, '{}'::jsonb)`,
    [PUBLIC_ENTRY, PRIVATE_ENTRY, TENANT, URL_OK, URL_PRIVATE, createHash("sha256").update(PDF).digest("hex")],
  );
  await wipe();
});

afterAll(async () => {
  await wipe();
  await testPool.query(`DELETE FROM knowledge_entries WHERE id IN ($1::uuid, $2::uuid)`, [PUBLIC_ENTRY, PRIVATE_ENTRY]);
  await testPool.end();
});

describe("migration 119 on a real Postgres", () => {
  it("the table exists after two applies", async () => {
    const r = await testPool.query(`SELECT to_regclass('public.oem_source_documents')::text AS t`);
    expect(r.rows[0].t).toBe("oem_source_documents");
  });

  it("the Hub's app role can read a copy but cannot write, change or delete one", async () => {
    await wipe();
    await crawlerStores(URL_OK, PDF);
    const c = await testPool.connect();
    const sha = sha256Hex(URL_OK);
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL ROLE factorylm_app");
      const read = await c.query(`SELECT byte_length FROM oem_source_documents WHERE url_sha256 = $1`, [sha]);
      expect(read.rows[0].byte_length).toBe(String(PDF.byteLength));
      for (const write of [
        `INSERT INTO oem_source_documents (url_sha256, source_url, content, content_sha256, byte_length) VALUES ('x6119', 'https://x/6119', '\\x00', 'x', 1)`,
        `UPDATE oem_source_documents SET etag = 'forged' WHERE url_sha256 = '${sha}'`,
        `DELETE FROM oem_source_documents WHERE url_sha256 = '${sha}'`,
      ]) {
        await c.query("SAVEPOINT w");
        await expect(c.query(write)).rejects.toThrow(/permission denied/);
        await c.query("ROLLBACK TO SAVEPOINT w");
      }
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("a copy without bytes cannot exist", async () => {
    await expect(
      testPool.query(`INSERT INTO oem_source_documents (url_sha256, source_url, content_sha256, byte_length) VALUES ('x6119a', 'https://a/6119', 'x', 0)`),
    ).rejects.toThrow(/null value in column "content"/);
  });
});

describe("the resolver reads only shared rows", () => {
  it("a private row resolves to nothing; control: the public row resolves to its address", async () => {
    expect((await testPool.query(RESOLVE_SOURCE_SQL, [PRIVATE_ENTRY])).rows).toEqual([]);
    expect((await testPool.query(RESOLVE_SOURCE_SQL, [PUBLIC_ENTRY])).rows).toEqual([
      { source_url: URL_OK, edition_sha256: createHash("sha256").update(PDF).digest("hex") },
    ]);
  });
});

describe("the Hub serves the stored edition, or says it has none", () => {
  it("a shared manual with no stored copy is not_stored", async () => {
    await wipe();
    expect(await oemSourceBytes(PUBLIC_ENTRY, deps)).toEqual({ kind: "not_stored" });
  });

  it("R3: a stored copy of another edition is not_stored, never served for this chunk's quote", async () => {
    await wipe();
    await crawlerStores(URL_OK, Buffer.from("%PDF-1.7\nrevised edition\n%%EOF\n"));
    expect(await oemSourceBytes(PUBLIC_ENTRY, deps)).toEqual({ kind: "not_stored" });
  });

  it("a stored copy is served byte for byte, with the time that edition was read in", async () => {
    await wipe();
    await crawlerStores(URL_OK, PDF);
    const out = await oemSourceBytes(PUBLIC_ENTRY, { ...deps, sliceBytes: 5 });
    const stored = (await testPool.query(`SELECT fetched_at FROM oem_source_documents WHERE source_url = $1`, [URL_OK])).rows[0];
    expect(out).toMatchObject({ kind: "ok", byteLength: PDF.length, filename: "6119-g120.pdf", readInAt: new Date(stored.fetched_at).toISOString() });
    if (out.kind !== "ok") throw new Error("not ok");
    // Read in 5-byte slices through the real substring() query: the bytes reassemble exactly.
    expect(Buffer.from(await new Response(out.stream).arrayBuffer())).toEqual(PDF);
  });

  it("R3 F3: a slice read blocked in Postgres is cancelled by Postgres at its deadline, and the connection is reusable", async () => {
    await wipe();
    await crawlerStores(URL_OK, PDF);
    const out = await oemSourceBytes(PUBLIC_ENTRY, { ...deps, sliceBytes: 5, sliceDeadlineMs: 300 });
    if (out.kind !== "ok") throw new Error("not ok");
    // Another session holds the table, so the slice SELECT waits on the lock like any stalled read.
    const locker = await testPool.connect();
    await locker.query("BEGIN");
    await locker.query("LOCK TABLE oem_source_documents IN ACCESS EXCLUSIVE MODE");
    try {
      const started = Date.now();
      await expect(out.stream.getReader().read()).rejects.toThrow(/statement timeout/);
      expect(Date.now() - started).toBeLessThan(3000);
      const waiting = await testPool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT substring(content%'`,
      );
      expect(waiting.rows[0].n).toBe(0); // Postgres stopped the read; nothing is left running
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    expect((await testPool.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
    const again = await oemSourceBytes(PUBLIC_ENTRY, { ...deps, sliceBytes: 5 });
    if (again.kind !== "ok") throw new Error("not ok");
    expect(Buffer.from(await new Response(again.stream).arrayBuffer())).toEqual(PDF);
  });

  it("R4 F16: a blocked metadata lookup holds at most the delivery limit's connections, is cancelled at its deadline, and the pool keeps serving", async () => {
    await wipe();
    await crawlerStores(URL_OK, PDF);
    const locker = await testPool.connect();
    await locker.query("BEGIN");
    await locker.query("LOCK TABLE oem_source_documents IN ACCESS EXCLUSIVE MODE");
    try {
      const started = Date.now();
      const pending = [0, 1].map(() => oemSourceBytes(PUBLIC_ENTRY, { ...deps, sliceDeadlineMs: 300 }));
      // Past the limit: busy at once, without touching the pool.
      const extra = await Promise.all([1, 2, 3].map(() => oemSourceBytes(PUBLIC_ENTRY, deps)));
      expect(extra.map((e) => e.kind)).toEqual(["busy", "busy", "busy"]);
      await new Promise((r) => setTimeout(r, 100));
      const stalled = await testPool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT content_sha256, byte_length%'`,
      );
      expect(stalled.rows[0].n).toBe(2); // precondition: both lookups are blocked in Postgres
      expect((await testPool.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]); // unrelated work still served
      for (const p of pending) await expect(p).rejects.toThrow(/statement timeout/);
      expect(Date.now() - started).toBeLessThan(3000);
      const left = await testPool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT content_sha256, byte_length%'`,
      );
      expect(left.rows[0].n).toBe(0);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    const again = await oemSourceBytes(PUBLIC_ENTRY, deps);
    if (again.kind !== "ok") throw new Error(`next viewer got ${again.kind}`);
    expect(Buffer.from(await new Response(again.stream).arrayBuffer())).toEqual(PDF);
  });

  it("a private row is not found even when a copy exists at its address", async () => {
    await wipe();
    await crawlerStores(URL_PRIVATE, PDF);
    expect(await oemSourceBytes(PRIVATE_ENTRY, deps)).toEqual({ kind: "not_found" });
  });
});
