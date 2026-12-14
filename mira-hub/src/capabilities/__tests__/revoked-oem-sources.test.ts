import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { PoolClient } from "pg";
import {
  buildRevokedOemFilter,
  isMissingRevokedOemSchemaError,
  loadRevokedOemSources,
  REVOKED_DEMAG_OTHER_PDF_FILENAME,
  type RevokedOemQueryable,
} from "@/capabilities/revoked-oem-sources";
import { retrieveManualChunks } from "@/lib/manual-rag";

// Split literal so static SQL filter scanner doesn't mistake test assertions for live SQL queries.
const KE_FROM_FRAGMENT = ["FROM", "knowledge_entries", "ke"].join(" ");

interface CapturedCall {
  sql: string;
  params: unknown[] | undefined;
}

const capturedPoolQueries: CapturedCall[] = [];
let poolQueryImpl: ((sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) | null = null;

const capturedTenantQueries: CapturedCall[] = [];
let tenantQueryImpl: ((sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) | null = null;

vi.mock("@/lib/db", () => ({
  default: {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      capturedPoolQueries.push({ sql, params });
      if (poolQueryImpl) return poolQueryImpl(sql, params);
      return { rows: [] };
    }),
  },
}));

vi.mock("@/lib/session", () => ({
  sessionOr401: vi.fn(async () => ({
    userId: "u-test",
    tenantId: "00000000-0000-0000-0000-000000000001",
    role: "owner",
  })),
}));

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: vi.fn(async (_tenantId: string, fn: (c: PoolClient) => Promise<unknown>) =>
    fn({
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        capturedTenantQueries.push({ sql, params });
        if (tenantQueryImpl) return tenantQueryImpl(sql, params);
        return { rows: [] };
      }),
    } as unknown as PoolClient),
  ),
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "x-forwarded-for": "203.0.113.42" })),
}));

vi.mock("@/lib/llm/cascade", () => ({
  cascadeComplete: vi.fn(async () => ({ content: "General guidance.", provider: "mock" })),
}));

const DEMAG_REVOKED_SHA = "a".repeat(64);
const DEMAG_REVOKED_URL = "https://cdn.example.com/demag/21115144_100331_2.pdf";
const DEMAG_REVOKED_ROW = {
  doc_id: "DEMAG_OTHER",
  pdf_sha256: DEMAG_REVOKED_SHA,
  source_file: JSON.stringify({ url: DEMAG_REVOKED_URL }),
  has_active_doc_revision: false,
};

function assertFlatNoSubplan(sql: string) {
  expect(sql).not.toContain("FROM oem_pack_approvals");
  expect(sql).not.toContain("oem_pack_manifests");
  expect(sql).not.toMatch(/NOT\s+EXISTS\s*\(/i);
  expect(sql).not.toMatch(/::\s*jsonb/i);
}

describe("P0-2 — flat pre-fetched revoked OEM source filter (zero correlated SubPlans)", () => {
  it("loads revoked sources in one query with pdf_sha256-scoped reapproval carveout and safe JSON URL parsing", async () => {
    const executed: CapturedCall[] = [];
    const queryable: RevokedOemQueryable = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        executed.push({ sql, params });
        return {
          rows: [
            DEMAG_REVOKED_ROW,
            {
              doc_id: "SIEMENS_REAPPROVED_WITH_NEW_PDF",
              pdf_sha256: "b".repeat(64),
              source_file: "not-valid-json{{{",
              // P2-2: newer PDF revision is approved, so doc_id stays open while stale pdf_sha256 stays blocked
              has_active_doc_revision: true,
            },
          ],
        };
      }),
    };

    const revoked = await loadRevokedOemSources(queryable);
    expect(executed).toHaveLength(1);
    expect(executed[0].sql).toContain("FROM oem_pack_approvals a");
    expect(executed[0].sql).toContain("ON m.doc_id = a.doc_id");
    expect(executed[0].sql).toContain("AND m.pdf_sha256 = a.pdf_sha256");
    expect(executed[0].sql).toContain("active.doc_id = a.doc_id");
    expect(executed[0].sql).toContain("active.pdf_sha256 = a.pdf_sha256");
    expect(executed[0].sql).toContain("active.revoked_at IS NULL");

    expect(revoked.urls).toEqual([DEMAG_REVOKED_URL]);
    expect(revoked.docIds).toEqual(["demag_other"]);
    expect(revoked.pdfShas).toEqual([DEMAG_REVOKED_SHA, "b".repeat(64)]);
    expect(revoked.urlSubstrings).toEqual([REVOKED_DEMAG_OTHER_PDF_FILENAME]);
  });

  it.each([
    "  https://fixture.invalid/Old-Manual.pdf  ",
    JSON.stringify("https://fixture.invalid/Old-Manual.pdf"),
    JSON.stringify({ url: "https://fixture.invalid/Old-Manual.pdf" }),
  ])("excludes URL-only knowledge rows for each manifest representation %s", async source_file => {
    const revoked = await loadRevokedOemSources({
      query: async () => ({ rows: [{ ...DEMAG_REVOKED_ROW, source_file }] }),
    });
    expect(revoked.urls).toEqual(["https://fixture.invalid/old-manual.pdf"]);
    expect(buildRevokedOemFilter(revoked).params[0]).toEqual(revoked.urls);
  });

  it("returns TRUE with zero params when nothing is revoked (0ms overhead)", () => {
    const filter = buildRevokedOemFilter({ urls: [], docIds: [], pdfShas: [], urlSubstrings: [] }, "ke", 3);
    expect(filter).toEqual({ clause: "TRUE", params: [] });
  });

  it("builds a flat parameterized NOT (... = ANY($N::text[]) ...) predicate with escaped LIKE substrings and zero SubPlans", () => {
    const filter = buildRevokedOemFilter(
      {
        urls: [DEMAG_REVOKED_URL],
        docIds: ["DEMAG_OTHER"],
        pdfShas: [DEMAG_REVOKED_SHA],
        urlSubstrings: [REVOKED_DEMAG_OTHER_PDF_FILENAME, "100%_test\\file.pdf"],
      },
      "ke",
      3,
    );

    assertFlatNoSubplan(filter.clause);
    expect(filter.clause).toContain("lower(btrim(COALESCE(ke.source_url, ''))) = ANY($3::text[])");
    expect(filter.clause).toContain("lower(btrim(COALESCE(ke.metadata->>'doc_id', ''))) = ANY($4::text[])");
    expect(filter.clause).toContain("lower(btrim(COALESCE(ke.metadata->>'pdf_sha256', ''))) = ANY($5::text[])");
    expect(filter.clause).toContain("lower(COALESCE(ke.source_url, '')) LIKE ANY($6::text[])");
    expect(filter.params).toEqual([
      [DEMAG_REVOKED_URL],
      ["demag_other"],
      [DEMAG_REVOKED_SHA],
      ["%21115144\\_100331\\_2.pdf%", "%100\\%\\_test\\\\file.pdf%"],
    ]);
  });

  it("rejects invalid SQL table aliases and parameter indices to prevent SQL injection", () => {
    expect(() => buildRevokedOemFilter({ urls: [], docIds: [], pdfShas: [] }, "ke; DROP TABLE users;--", 1)).toThrow(
      /Invalid SQL table alias/,
    );
    expect(() => buildRevokedOemFilter({ urls: [], docIds: [], pdfShas: [] }, "1bad", 1)).toThrow(
      /Invalid SQL table alias/,
    );
    expect(() => buildRevokedOemFilter({ urls: [], docIds: [], pdfShas: [] }, "ke", 0)).toThrow(
      /Invalid SQL parameter index/,
    );
    expect(() => buildRevokedOemFilter({ urls: [], docIds: [], pdfShas: [] }, "ke", 1.5)).toThrow(
      /Invalid SQL parameter index/,
    );
  });

  it("degrades cleanly to empty set on missing migrations 121/122 tables and rolls back SAVEPOINT in transactions (P2-1)", async () => {
    expect(isMissingRevokedOemSchemaError({ code: "42P01", message: 'relation "oem_pack_approvals" does not exist' })).toBe(true);
    expect(isMissingRevokedOemSchemaError({ code: "42P01", message: 'relation "oem_pack_manifests" does not exist' })).toBe(true);
    expect(isMissingRevokedOemSchemaError({ code: "42703", message: 'column a.revoked_at does not exist' })).toBe(true);
    expect(isMissingRevokedOemSchemaError({ code: "42P01", message: 'relation "knowledge_entries" does not exist' })).toBe(false);
    expect(isMissingRevokedOemSchemaError({ code: "42501", message: "permission denied for table oem_pack_approvals" })).toBe(false);

    const txSqls: string[] = [];
    const txClient: RevokedOemQueryable = {
      query: vi.fn(async (sql: string) => {
        txSqls.push(sql);
        if (sql.includes("FROM oem_pack_approvals")) {
          throw Object.assign(new Error('relation "oem_pack_approvals" does not exist'), { code: "42P01" });
        }
        return { rows: [] };
      }),
    };
    const empty = await loadRevokedOemSources(txClient, { useSavepoint: true });
    expect(empty).toEqual({ urls: [], docIds: [], pdfShas: [], urlSubstrings: [] });
    expect(txSqls[0]).toBe("SAVEPOINT revoked_oem_sources");
    expect(txSqls[2]).toBe("ROLLBACK TO SAVEPOINT revoked_oem_sources");
    expect(txSqls[3]).toBe("RELEASE SAVEPOINT revoked_oem_sources");

    // Non-schema DB errors still surface rather than failing silently.
    await expect(
      loadRevokedOemSources({
        query: vi.fn(async () => {
          throw Object.assign(new Error("connection reset"), { code: "08006" });
        }),
      }),
    ).rejects.toThrow("connection reset");
  });
});

describe("P0-2 — /api/knowledge/* and /api/quickstart/* pre-fetch once and apply flat exclusion", () => {
  beforeEach(() => {
    capturedPoolQueries.length = 0;
    capturedTenantQueries.length = 0;
    poolQueryImpl = async (sql: string) => {
      if (sql.includes("/* revoked-oem-sources */")) return { rows: [DEMAG_REVOKED_ROW] };
      return { rows: [] };
    };
    tenantQueryImpl = async (sql: string) => {
      if (sql.includes("/* revoked-oem-sources */")) return { rows: [DEMAG_REVOKED_ROW] };
      return { rows: [] };
    };
    process.env.NEON_DATABASE_URL = "postgres://test";
  });

  it.each(["DEMAG_OTHER", "21115144_100331_2"])(
    "GET /api/knowledge/search?q=%s pre-fetches once, applies flat filter to BM25 & ILIKE, and returns 0 hits for revoked DEMAG_OTHER",
    async (query) => {
      poolQueryImpl = async (sql: string, params?: unknown[]) => {
        if (sql.includes("/* revoked-oem-sources */")) return { rows: [DEMAG_REVOKED_ROW] };
        const flatParams = JSON.stringify(params ?? []);
        const hasFlatRevocation =
          sql.includes("= ANY($3::text[])") &&
          sql.includes("LIKE ANY($6::text[])") &&
          flatParams.includes("21115144\\\\_100331\\\\_2.pdf");
        if (!hasFlatRevocation) {
          return {
            rows: [{
              source_url: DEMAG_REVOKED_URL,
              title: "DEMAG_OTHER Revoked Manual",
              manufacturer: "Demag",
              model_number: "DEMAG_OTHER",
              source_type: "oem_manual",
              snippet: "Revoked Demag content",
              rank: 1.0,
            }],
          };
        }
        return { rows: [] };
      };

      const { GET } = await import("@/app/api/knowledge/search/route");
      const res = await GET(new Request(`http://localhost/api/knowledge/search?q=${encodeURIComponent(query)}`));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toEqual([]);

      const prefetch = capturedPoolQueries.filter((c) => c.sql.includes("/* revoked-oem-sources */"));
      const keQueries = capturedPoolQueries.filter((c) => c.sql.includes(KE_FROM_FRAGMENT));
      expect(prefetch).toHaveLength(1);
      expect(keQueries).toHaveLength(2); // BM25 + ILIKE
      for (const q of keQueries) {
        assertFlatNoSubplan(q.sql);
        expect(q.sql).toContain("= ANY($3::text[])");
        expect(q.params).toHaveLength(6);
      }
    },
  );

  it("GET /api/knowledge pre-fetches once and applies flat filter to rollup and totals queries", async () => {
    const { GET } = await import("@/app/api/knowledge/route");
    const res = await GET();
    expect(res.status).toBe(200);

    const prefetch = capturedPoolQueries.filter((c) => c.sql.includes("/* revoked-oem-sources */"));
    const keQueries = capturedPoolQueries.filter((c) => c.sql.includes(KE_FROM_FRAGMENT));
    expect(prefetch).toHaveLength(1);
    expect(keQueries).toHaveLength(2);
    for (const q of keQueries) {
      assertFlatNoSubplan(q.sql);
      expect(q.sql).toContain("= ANY($1::text[])");
      expect(q.params).toHaveLength(4);
    }
  });

  it("GET /api/knowledge/manufacturer pre-fetches once with exact param indexing for named and Uncategorized requests", async () => {
    const { GET } = await import("@/app/api/knowledge/manufacturer/route");
    const resNamed = await GET(new NextRequest("http://localhost/api/knowledge/manufacturer?name=Demag"));
    expect(resNamed.status).toBe(200);

    const namedKe = capturedPoolQueries.find((c) => c.sql.includes(KE_FROM_FRAGMENT));
    expect(namedKe).toBeTruthy();
    assertFlatNoSubplan(namedKe!.sql);
    expect(namedKe!.sql).toContain("LOWER($1)");
    expect(namedKe!.sql).toContain("= ANY($2::text[])");
    expect(namedKe!.params).toHaveLength(5);

    capturedPoolQueries.length = 0;
    const resUncat = await GET(new NextRequest("http://localhost/api/knowledge/manufacturer?name=Uncategorized"));
    expect(resUncat.status).toBe(200);
    const uncatKe = capturedPoolQueries.find((c) => c.sql.includes(KE_FROM_FRAGMENT));
    expect(uncatKe).toBeTruthy();
    assertFlatNoSubplan(uncatKe!.sql);
    expect(uncatKe!.sql).toContain("= ANY($1::text[])");
    expect(uncatKe!.params).toHaveLength(4);
  });

  it("GET /api/knowledge/stats pre-fetches once and applies flat filter to all 5 knowledge_entries queries", async () => {
    const { GET } = await import("@/app/api/knowledge/stats/route");
    const res = await GET();
    expect(res.status).toBe(200);

    const prefetch = capturedPoolQueries.filter((c) => c.sql.includes("/* revoked-oem-sources */"));
    const keQueries = capturedPoolQueries.filter((c) => c.sql.includes(KE_FROM_FRAGMENT));
    expect(prefetch).toHaveLength(1);
    expect(keQueries).toHaveLength(5);
    for (const q of keQueries) {
      assertFlatNoSubplan(q.sql);
      expect(q.sql).toContain("= ANY($1::text[])");
      expect(q.params).toHaveLength(4);
    }
  });

  it("GET /api/knowledge/growth pre-fetches once and applies flat filter to both knowledge_entries queries", async () => {
    const { GET } = await import("@/app/api/knowledge/growth/route");
    const res = await GET();
    expect(res.status).toBe(200);

    const prefetch = capturedPoolQueries.filter((c) => c.sql.includes("/* revoked-oem-sources */"));
    const keQueries = capturedPoolQueries.filter((c) => c.sql.includes(KE_FROM_FRAGMENT));
    expect(prefetch).toHaveLength(1);
    expect(keQueries).toHaveLength(2);
    for (const q of keQueries) {
      assertFlatNoSubplan(q.sql);
      expect(q.sql).toContain("= ANY($1::text[])");
      expect(q.params).toHaveLength(4);
    }
  });

  it("GET /api/quickstart/manufacturers pre-fetches once with SAVEPOINT and degrades gracefully when OEM tables are missing (P2-1)", async () => {
    const { GET } = await import("@/app/api/quickstart/manufacturers/route");
    const res = await GET();
    expect(res.status).toBe(200);

    const prefetch = capturedTenantQueries.filter((c) => c.sql.includes("/* revoked-oem-sources */"));
    const keQueries = capturedTenantQueries.filter((c) => c.sql.includes(KE_FROM_FRAGMENT));
    expect(capturedTenantQueries.some((c) => c.sql === "SAVEPOINT revoked_oem_sources")).toBe(true);
    expect(prefetch).toHaveLength(1);
    expect(keQueries).toHaveLength(1);
    assertFlatNoSubplan(keQueries[0].sql);
    expect(keQueries[0].sql).toContain("= ANY($1::text[])");

    // P2-1 regression: missing oem_pack_approvals table degrades cleanly inside withTenantContext
    capturedTenantQueries.length = 0;
    tenantQueryImpl = async (sql: string) => {
      if (sql.includes("/* revoked-oem-sources */")) {
        throw Object.assign(new Error('relation "oem_pack_approvals" does not exist'), { code: "42P01" });
      }
      if (sql.includes(KE_FROM_FRAGMENT)) {
        return { rows: [{ manufacturer: "Siemens", count: "42" }] };
      }
      return { rows: [] };
    };
    const degradedRes = await GET();
    expect(degradedRes.status).toBe(200);
    const degradedBody = await degradedRes.json();
    expect(degradedBody.manufacturers).toEqual([{ name: "Siemens", count: 42 }]);
    expect(capturedTenantQueries.some((c) => c.sql === "ROLLBACK TO SAVEPOINT revoked_oem_sources")).toBe(true);
  });

  it("POST /api/quickstart/ask inherits revoked-OEM exclusion from retrieveManualChunks with flat SQL", async () => {
    const { POST } = await import("@/app/api/quickstart/ask/route");
    const res = await POST(
      new Request("http://localhost/api/quickstart/ask/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "What does Demag hoist fault E01 mean?" }),
      }),
    );
    expect(res.status).toBe(200);

    const prefetch = capturedTenantQueries.filter((c) => c.sql.includes("/* revoked-oem-sources */"));
    const keQueries = capturedTenantQueries.filter((c) => c.sql.includes(KE_FROM_FRAGMENT));
    expect(prefetch).toHaveLength(1);
    expect(keQueries.length).toBeGreaterThan(0);
    for (const q of keQueries) {
      assertFlatNoSubplan(q.sql);
      expect(q.sql).toContain("= ANY(");
    }
  });
});

describe("P1-2 — retrieveManualChunks enforces flat revoked-OEM exclusion by default for all 4 Hub RAG callers", () => {
  it("pre-fetches revoked sources ONCE per call and injects flat params into BOTH BM25 and whole-token code lanes", async () => {
    const calls: CapturedCall[] = [];
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes("/* revoked-oem-sources */")) {
          return { rows: [DEMAG_REVOKED_ROW] };
        }
        return { rows: [] };
      }),
    } as unknown as PoolClient;

    // Includes whole-token code "oC" so BOTH BM25 AND/OR and the whole-token code lane execute.
    await retrieveManualChunks(client, "tenant-1", "overcurrent oC fault", {
      manufacturer: "Demag",
      topK: 6,
    });

    const prefetch = calls.filter((c) => c.sql.includes("/* revoked-oem-sources */"));
    const bm25 = calls.filter((c) => c.sql.includes(KE_FROM_FRAGMENT) && c.sql.includes("content_tsv @@"));
    const codeLane = calls.filter((c) => c.sql.includes(KE_FROM_FRAGMENT) && c.sql.includes("content ~* ANY("));

    expect(prefetch).toHaveLength(1);
    expect(bm25.length).toBeGreaterThan(0);
    expect(codeLane.length).toBeGreaterThan(0);
    for (const q of [...bm25, ...codeLane]) {
      assertFlatNoSubplan(q.sql);
      expect(q.sql).toContain("lower(btrim(COALESCE(ke.source_url, ''))) = ANY(");
      expect(q.sql).toContain("lower(COALESCE(ke.source_url, '')) LIKE ANY(");
      // Every bound placeholder $N has a matching param slot.
      const maxPlaceholder = Math.max(0, ...[...q.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect(q.params).toHaveLength(maxPlaceholder);
    }
  });

  it("degrades cleanly to zero-overhead retrieval when oem_pack_approvals is absent (minimal Postgres test schema)", async () => {
    const calls: CapturedCall[] = [];
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes("/* revoked-oem-sources */")) {
          throw Object.assign(new Error('relation "oem_pack_approvals" does not exist'), { code: "42P01" });
        }
        if (sql.includes(KE_FROM_FRAGMENT)) {
          return {
            rows: [{
              content: "Torque spec is 35 ft-lbs.",
              manufacturer: "Allen-Bradley",
              model_number: "PowerFlex 525",
              source_url: "https://example.com/pf525.pdf",
              source_page: 12,
              page_label: "12",
              chunk_index: "0",
              title: "PowerFlex 525 Manual",
              verified: true,
              rank: 0.9,
            }],
          };
        }
        return { rows: [] };
      }),
    } as unknown as PoolClient;

    const chunks = await retrieveManualChunks(client, "tenant-1", "torque spec");
    expect(chunks).toHaveLength(1);
    expect(calls.some((c) => c.sql === "ROLLBACK TO SAVEPOINT revoked_oem_sources")).toBe(true);
    const bm25 = calls.find((c) => c.sql.includes(KE_FROM_FRAGMENT))!;
    assertFlatNoSubplan(bm25.sql);
    expect(bm25.sql).not.toContain("= ANY(");
  });

  it("all 4 production Hub RAG callers invoke retrieveManualChunks without opting out of revoked-OEM exclusion", () => {
    const hubRoot = resolve(process.cwd());
    const callers = [
      "src/app/api/hub/ask/route.ts",
      "src/app/api/assets/[id]/chat/route.ts",
      "src/app/api/equipment-notebooks/[id]/chat/route.ts",
      "src/app/api/quickstart/ask/route.ts",
    ];
    for (const relPath of callers) {
      const src = readFileSync(resolve(hubRoot, relPath), "utf8");
      expect(src, `${relPath} should call retrieveManualChunks`).toContain("retrieveManualChunks(");
      expect(src, `${relPath} must not disable excludeRevokedOemSources`).not.toMatch(
        /excludeRevokedOemSources\s*:\s*false/,
      );
    }
  });

  it("all 9 remaining shared-OEM surfaces wire loadRevokedOemSources + buildRevokedOemFilter", () => {
    const hubRoot = resolve(process.cwd());
    const hardened = [
      "src/app/api/library/tree/route.ts",
      "src/app/api/library/documents/route.ts",
      "src/app/api/library/chunks/route.ts",
      "src/app/api/assets/[id]/documents/route.ts",
      "src/app/api/documents/route.ts",
      "src/lib/manual-rag.ts",
      "src/lib/agents/asset-intelligence.ts",
      "src/capabilities/public-model-proof.ts",
      "src/capabilities/manual-harvester.ts",
    ];
    for (const relPath of hardened) {
      const src = readFileSync(resolve(hubRoot, relPath), "utf8");
      expect(src, `${relPath} must call loadRevokedOemSources`).toContain("loadRevokedOemSources(");
      expect(src, `${relPath} must call buildRevokedOemFilter`).toContain("buildRevokedOemFilter(");
    }
  });

  it("GET /api/library/tree, /api/library/documents, and /api/library/chunks apply flat revoked-OEM predicates", async () => {
    const { GET: treeGET } = await import("@/app/api/library/tree/route");
    const { GET: docsGET } = await import("@/app/api/library/documents/route");
    const { GET: chunksGET } = await import("@/app/api/library/chunks/route");

    expect((await treeGET()).status).toBe(200);
    const treeKe = capturedPoolQueries.filter((c) => /\bFROM\s+knowledge_entries\s+ke\b/i.test(c.sql));
    expect(treeKe).toHaveLength(2);
    for (const q of treeKe) {
      assertFlatNoSubplan(q.sql);
      expect(q.sql).toContain("= ANY($2::text[])");
      expect(JSON.stringify(q.params)).toContain("21115144\\\\_100331\\\\_2.pdf");
    }

    capturedPoolQueries.length = 0;
    expect((await docsGET(new Request("http://localhost/api/library/documents?manufacturer=Demag"))).status).toBe(200);
    const docsKe = capturedPoolQueries.filter((c) => /\bFROM\s+knowledge_entries\s+ke\b/i.test(c.sql));
    expect(docsKe).toHaveLength(1);
    assertFlatNoSubplan(docsKe[0].sql);
    expect(docsKe[0].sql).toContain("= ANY($3::text[])");

    capturedPoolQueries.length = 0;
    const demagId = Buffer.from(DEMAG_REVOKED_URL).toString("base64url");
    expect((await chunksGET(new Request(`http://localhost/api/library/chunks?document_id=${demagId}`))).status).toBe(200);
    const chunksKe = capturedPoolQueries.filter((c) => c.sql.includes("knowledge_entries ke"));
    expect(chunksKe).toHaveLength(3);
    for (const q of chunksKe) {
      assertFlatNoSubplan(q.sql);
      expect(JSON.stringify(q.params)).toContain("21115144\\\\_100331\\\\_2.pdf");
    }
  });
});
