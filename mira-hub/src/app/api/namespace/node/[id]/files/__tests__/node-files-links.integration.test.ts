// Issue #3396 — a file filed through workspace_file_links is invisible in the
// node's Files panel.
//
// Requires a disposable Postgres. From mira-hub/ (PowerShell):
//
//   docker run -d --name mira3396-pg -e POSTGRES_PASSWORD=testpw `
//     -e POSTGRES_DB=mira_test -p 5599:5432 postgres:16
//   $env:TEST_DATABASE_URL="postgres://postgres:testpw@127.0.0.1:5599/mira_test"
//   $env:MIRA_TEST_DB_CONFIRM="DISPOSABLE"
//   $env:MIRA_INTEGRATION_MIGRATIONS="001_knowledge_graph.sql,010_kg_uns_path.sql,` +
//     "026_kg_entities_dedupe_and_constraint.sql,027_namespace_direct_uploads.sql," +
//     "059_namespace_filing_cabinet.sql,068_hub_uploads.sql," +
//     "072_hub_uploads_content_sha256.sql,073_equipment_notebooks.sql," +
//     "075_workspace_file_links.sql,076_namespace_uploads_source_reconcile.sql," +
//     "077_ingest_claim.sql,082_namespace_uploads_node_nullable.sql"
//   npm run db:integration:setup   # smoke-checks unrelated suites; the schema
//                                  # this file needs is applied before that
//   npx vitest run --config vitest.integration.config.ts "src/app/api/namespace/node/[id]/files"
//
// NOTE: CI does not currently run mira-hub's vitest integration suite, so this
// file is a local/manual proof. The CI-gating guard for the same defect is the
// "reads workspace_file_links" case in the sibling route.test.ts.
//
// WHY THIS IS AN INTEGRATION TEST AND NOT A UNIT TEST.
// The sibling route.test.ts mocks `withTenantContext` to resolve straight to a
// finished array, so the GET's actual SQL never runs. That is precisely why this
// defect shipped and stayed live for six days behind a green unit suite. The
// test that catches it has to execute the real query, inside the real
// `SET LOCAL ROLE factorylm_app` + RLS transaction the route actually runs in —
// the same lesson as the 23505 episode, where an autocommit connection turned a
// fatal bug into a green check.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { Pool } from "pg";

const { testPool } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Pool: PgPool } = require("pg");
  return { testPool: new PgPool({ connectionString: process.env.TEST_DATABASE_URL }) as Pool };
});
vi.mock("@/lib/db", () => ({ default: testPool }));
vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
// GET never touches ingestion; keep the module graph light and deterministic.
vi.mock("@/lib/node-knowledge-ingest", () => ({
  ingestPdfToNode: vi.fn(),
  ingestTextToNode: vi.fn(),
  deleteOrphanNodeIngest: vi.fn(async () => undefined),
}));

import { GET } from "../route";
import { GET as GET_BYTES } from "@/app/api/namespace/files/[id]/route";
import { sessionOr401 } from "@/lib/session";

const TENANT = "3f000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "3f000000-0000-4000-8000-0000000000ff";

let nodeA = "";
let nodeB = "";
let otherTenantNode = "";

const session = (tenantId: string) => ({
  userId: "u_itest",
  tenantId,
  email: "itest@example.com",
  status: "trial",
  trialExpiresAt: null,
});

async function makeNode(tenantId: string, name: string): Promise<string> {
  const r = await testPool.query<{ id: string }>(
    `INSERT INTO kg_entities (tenant_id, entity_type, name)
     VALUES ($1::uuid, 'namespace_node', $2) RETURNING id::text AS id`,
    [tenantId, name],
  );
  return r.rows[0].id;
}

/** Park a canonical file. A null nodeId models the /api/files door (mig 082). */
async function parkFile(
  tenantId: string,
  filename: string,
  nodeId: string | null,
): Promise<string> {
  const r = await testPool.query<{ id: string }>(
    `INSERT INTO namespace_direct_uploads
        (tenant_id, node_id, filename, mime_type, size_bytes, content, source)
     VALUES ($1::uuid, $2::uuid, $3, 'application/pdf', 1024, decode('00', 'hex'), 'user_upload')
     RETURNING id::text AS id`,
    [tenantId, nodeId, filename],
  );
  return r.rows[0].id;
}

async function link(tenantId: string, fileId: string, nodeId: string) {
  await testPool.query(
    `INSERT INTO workspace_file_links (tenant_id, file_id, target_type, target_id)
     VALUES ($1::uuid, $2::uuid, 'namespace_node', $3::uuid)
     ON CONFLICT ON CONSTRAINT uq_workspace_file_links_relationship DO NOTHING`,
    [tenantId, fileId, nodeId],
  );
}

async function listFiles(nodeId: string) {
  const res = await GET(
    new Request(`https://hub.test/api/namespace/node/${nodeId}/files`),
    { params: Promise.resolve({ id: nodeId }) },
  );
  const body = await res.json();
  return {
    status: res.status,
    names: (body.files ?? []).map((f: { filename: string }) => f.filename) as string[],
  };
}

async function wipe() {
  const tenants = [TENANT, OTHER_TENANT];
  await testPool.query(`DELETE FROM workspace_file_links WHERE tenant_id = ANY($1::uuid[])`, [tenants]);
  await testPool.query(`DELETE FROM namespace_direct_uploads WHERE tenant_id = ANY($1::uuid[])`, [tenants]);
  await testPool.query(`DELETE FROM hub_uploads WHERE tenant_id = ANY($1::text[])`, [tenants]);
}

beforeAll(async () => {
  process.env.NEON_DATABASE_URL = process.env.TEST_DATABASE_URL;
  await wipe();
  await testPool.query(`DELETE FROM kg_entities WHERE tenant_id = ANY($1::uuid[])`, [[TENANT, OTHER_TENANT]]);
  nodeA = await makeNode(TENANT, "Line A");
  nodeB = await makeNode(TENANT, "Line B");
  otherTenantNode = await makeNode(OTHER_TENANT, "Another tenant line");
});

afterAll(async () => {
  await wipe();
  await testPool.query(`DELETE FROM kg_entities WHERE tenant_id = ANY($1::uuid[])`, [[TENANT, OTHER_TENANT]]);
  await testPool.end();
});

beforeEach(async () => {
  vi.mocked(sessionOr401).mockResolvedValue(session(TENANT));
  await wipe();
});

describe("GET /api/namespace/node/[id]/files — filing lives in workspace_file_links (#3396)", () => {
  it("lists a file whose bytes were already parked under another node (the dedup case)", async () => {
    // The E2E's exact shape: identical bytes uploaded to A, then attached to B.
    // parkOrReuseFile returns reused:true and never moves node_id, so B's
    // filing exists ONLY as a link.
    const fileId = await parkFile(TENANT, "shared-manual.pdf", nodeA);
    await link(TENANT, fileId, nodeA);
    await link(TENANT, fileId, nodeB);

    const b = await listFiles(nodeB);
    expect(b.status).toBe(200);
    expect(b.names).toContain("shared-manual.pdf");
  });

  it("lists a file parked with no node at all (the /api/files door, migration 082)", async () => {
    // 082 made node_id nullable precisely because POST /api/files parks first
    // and files afterwards. Such a file has node_id NULL and only a link.
    const fileId = await parkFile(TENANT, "parked-then-filed.pdf", null);
    await link(TENANT, fileId, nodeA);

    const a = await listFiles(nodeA);
    expect(a.status).toBe(200);
    expect(a.names).toContain("parked-then-filed.pdf");
  });

  it("still lists a legacy file that has node_id but no link row", async () => {
    // Pre-075 rows the backfill did not reach must not regress.
    await parkFile(TENANT, "legacy-only.pdf", nodeA);

    const a = await listFiles(nodeA);
    expect(a.names).toContain("legacy-only.pdf");
  });

  it("lists a file exactly once when it has both node_id and a link", async () => {
    const fileId = await parkFile(TENANT, "both-paths.pdf", nodeA);
    await link(TENANT, fileId, nodeA);

    const a = await listFiles(nodeA);
    expect(a.names.filter((n) => n === "both-paths.pdf")).toHaveLength(1);
  });

  it("never leaks another tenant's file through the link table", async () => {
    // The link table has NO foreign key on target_id (075 delegates ownership
    // to per-target validators), so a union over it must stay tenant-scoped or
    // it becomes an IDOR. Forge a link from another tenant's file to OUR node.
    const foreign = await parkFile(OTHER_TENANT, "not-yours.pdf", otherTenantNode);
    await link(OTHER_TENANT, foreign, nodeB);

    const b = await listFiles(nodeB);
    expect(b.names).not.toContain("not-yours.pdf");
  });

  it("does not expose a node's files to a tenant who does not own the node", async () => {
    const fileId = await parkFile(TENANT, "tenant-a-file.pdf", nodeA);
    await link(TENANT, fileId, nodeA);

    vi.mocked(sessionOr401).mockResolvedValue(session(OTHER_TENANT));
    const a = await listFiles(nodeA);
    expect(a.status).toBe(404);
  });
});

// #6515/#6516: the pdf flag and the served type, through the real SQL (byte
// slices from a TOASTed bytea) and the real owner-pool ingest-record read.
describe("PDF decision from the database (#6515/#6516)", () => {
  // A real-sized PDF: header at the start, %%EOF only at the very end, so the
  // tail slice must come from the end of the stored value.
  const bigPdf = Buffer.concat([
    Buffer.from("%PDF-1.7\n"),
    Buffer.alloc(300_000, 0x41),
    Buffer.from("\ntrailer\n<<>>\n%%EOF\n"),
  ]);
  const note = Buffer.concat([
    Buffer.from("bench note: the drive manual starts with %PDF-1.4 per the vendor\n"),
    Buffer.alloc(4_000, 0x62),
  ]);

  async function park(filename: string, mime: string, content: Buffer, uploadId: string | null = null) {
    const r = await testPool.query<{ id: string }>(
      `INSERT INTO namespace_direct_uploads
          (tenant_id, node_id, filename, mime_type, size_bytes, content, source, upload_id)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 'user_upload', $7::uuid)
       RETURNING id::text AS id`,
      [TENANT, nodeA, filename, mime, content.length, content, uploadId],
    );
    return r.rows[0].id;
  }
  async function ingested(filename: string, mime: string | null) {
    const r = await testPool.query<{ id: string }>(
      `INSERT INTO hub_uploads (tenant_id, provider, filename, mime_type, status, kind, kg_entity_id, ingest_route)
       VALUES ($1, 'local', $2, $3, 'parsed', 'document', $4::uuid, 'v2') RETURNING id::text AS id`,
      [TENANT, filename, mime, nodeA],
    );
    return r.rows[0].id;
  }
  async function flags() {
    const res = await GET(
      new Request(`https://hub.test/api/namespace/node/${nodeA}/files`),
      { params: Promise.resolve({ id: nodeA }) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: Array<{ id: string; source: string; pdf?: boolean }> };
    return Object.fromEntries(body.files.filter((f) => f.source === "direct").map((f) => [f.id, f.pdf]));
  }
  async function served(id: string) {
    const res = await GET_BYTES(new Request(`https://hub.test/api/namespace/files/${id}`), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(200);
    return `${res.headers.get("content-type")} ${(res.headers.get("content-disposition") ?? "").split(";")[0]}`;
  }

  it("#6515: a real PDF stored as text/plain is a PDF while being read and after indexing", async () => {
    const reading = await park("drive-manual.pdf", "text/plain", bigPdf);
    const upload = await ingested("drive-manual.pdf", "text/plain");
    const indexedId = await park("drive-manual-2.pdf", "text/plain", Buffer.concat([bigPdf, Buffer.from(" ")]), upload);
    expect(await flags()).toEqual({ [reading]: true, [indexedId]: true });
    expect(await served(reading)).toBe("application/pdf inline");
    expect(await served(indexedId)).toBe("application/pdf inline");
  });

  it("#6516: a typeless note quoting the marker is not a PDF, while being read or after text indexing", async () => {
    const reading = await park("bench-note.txt", "application/octet-stream", note);
    const upload = await ingested("bench-note.txt", "application/octet-stream");
    // Indexed as text even though these bytes are a complete PDF: the ingest record wins.
    const indexedId = await park("bench-note-2.txt", "application/octet-stream", bigPdf, upload);
    expect(await flags()).toEqual({ [reading]: false, [indexedId]: false });
    expect(await served(reading)).toBe("application/octet-stream attachment");
    expect(await served(indexedId)).toBe("application/octet-stream attachment");
  });

  it("control: a typeless PDF with leading bytes is a PDF (#6513 positive control)", async () => {
    const id = await park("manual.bin", "application/octet-stream", Buffer.concat([Buffer.from("\r\n"), bigPdf]));
    expect(await flags()).toEqual({ [id]: true });
    expect(await served(id)).toBe("application/pdf inline");
  });

  it("control: another tenant's ingest record never decides this tenant's file", async () => {
    const foreign = await testPool.query<{ id: string }>(
      `INSERT INTO hub_uploads (tenant_id, provider, filename, mime_type, status)
       VALUES ($1, 'local', 'x.pdf', 'application/pdf', 'parsed') RETURNING id::text AS id`,
      [OTHER_TENANT],
    );
    const id = await park("note.txt", "text/plain", note, foreign.rows[0].id);
    expect(await flags()).toEqual({ [id]: false });
    expect(await served(id)).toBe("text/plain attachment");
  });
});
