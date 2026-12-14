import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { PoolClient } from "pg";
import {
  isMissingRevokedOemSchemaError,
  queryWithRevokedOemExclusion,
  REVOKED_DEMAG_OTHER_PDF_FILENAME,
  revokedOemSourceExclusionSql,
} from "@/capabilities/revoked-oem-sources";

const capturedPoolQueries: string[] = [];
let poolQueryImpl: ((sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) | null = null;

const capturedTenantQueries: string[] = [];
let tenantQueryImpl: ((sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>) | null = null;

vi.mock("@/lib/db", () => ({
  default: {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      capturedPoolQueries.push(sql);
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
        capturedTenantQueries.push(sql);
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

describe("P0-2 — revoked OEM source SQL exclusion helper", () => {
  it("builds an injection-free, JSON-parse-safe predicate checking oem_pack_approvals.revoked_at", () => {
    const sql = revokedOemSourceExclusionSql("ke");
    expect(sql).toContain("FROM oem_pack_approvals a");
    expect(sql).toContain("LEFT JOIN oem_pack_manifests m ON m.doc_id = a.doc_id");
    expect(sql).toContain("a.revoked_at IS NOT NULL");
    expect(sql).toContain("active.revoked_at IS NULL");
    expect(sql).toContain(`POSITION('"url":"' || ke.source_url || '"' IN m.source_file) > 0`);
    expect(sql).toContain("ke.metadata->>'doc_id'");
    expect(sql).toContain("ke.metadata->>'pdf_sha256'");
    expect(sql).toContain("DEMAG_OTHER");
    expect(sql).toContain(REVOKED_DEMAG_OTHER_PDF_FILENAME);
    // Never casts untrusted source_file text to jsonb (safe against malformed strings)
    expect(sql).not.toMatch(/::\s*jsonb/i);
    // Uses POSITION rather than LIKE so % and _ in URLs are never treated as wildcards
    expect(sql).not.toMatch(/\bLIKE\b/i);
  });

  it("rejects invalid SQL table aliases to prevent SQL injection", () => {
    expect(() => revokedOemSourceExclusionSql("ke; DROP TABLE users;--")).toThrow(/Invalid SQL table alias/);
    expect(() => revokedOemSourceExclusionSql("1bad")).toThrow(/Invalid SQL table alias/);
    expect(() => revokedOemSourceExclusionSql("")).toThrow(/Invalid SQL table alias/);
  });

  it("falls back cleanly only when migrations 121/122 OEM catalog tables are absent", async () => {
    expect(isMissingRevokedOemSchemaError({ code: "42P01", message: 'relation "oem_pack_approvals" does not exist' })).toBe(true);
    expect(isMissingRevokedOemSchemaError({ code: "42703", message: 'column a.revoked_at does not exist' })).toBe(true);
    expect(isMissingRevokedOemSchemaError({ code: "42P01", message: 'relation "knowledge_entries" does not exist' })).toBe(false);
    expect(isMissingRevokedOemSchemaError({ code: "42501", message: "permission denied for table oem_pack_approvals" })).toBe(false);

    const seenPredicates: string[] = [];
    const result = await queryWithRevokedOemExclusion(async (pred) => {
      seenPredicates.push(pred);
      if (seenPredicates.length === 1) {
        throw Object.assign(new Error('relation "oem_pack_approvals" does not exist'), { code: "42P01" });
      }
      return { rows: [{ ok: true }] };
    });
    expect(result).toEqual({ rows: [{ ok: true }] });
    expect(seenPredicates).toHaveLength(2);
    expect(seenPredicates[0]).toContain("oem_pack_approvals");
    expect(seenPredicates[1]).toBe("TRUE");

    await expect(
      queryWithRevokedOemExclusion(async () => {
        throw Object.assign(new Error("connection reset"), { code: "08006" });
      }),
    ).rejects.toThrow("connection reset");
  });
});

describe("P0-2 — /api/knowledge/* and /api/quickstart/* enforce revoked OEM source exclusion", () => {
  beforeEach(() => {
    capturedPoolQueries.length = 0;
    capturedTenantQueries.length = 0;
    poolQueryImpl = null;
    tenantQueryImpl = null;
    process.env.NEON_DATABASE_URL = "postgres://test";
  });

  it.each(["DEMAG_OTHER", "21115144_100331_2"])(
    "GET /api/knowledge/search?q=%s applies revoked-OEM exclusion to BM25 and ILIKE and returns 0 hits for revoked DEMAG_OTHER",
    async (query) => {
      poolQueryImpl = async (sql: string) => {
        // Simulate DB withholding revoked DEMAG_OTHER (21115144_100331_2.pdf) when exclusion predicate is present
        const hasRevocationFilter =
          sql.includes("oem_pack_approvals") &&
          sql.includes("a.revoked_at IS NOT NULL") &&
          sql.includes(REVOKED_DEMAG_OTHER_PDF_FILENAME);
        if (!hasRevocationFilter) {
          return {
            rows: [{
              source_url: "https://cdn.example.com/demag/21115144_100331_2.pdf",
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
      expect(capturedPoolQueries.length).toBe(2); // BM25 + ILIKE fallback
      for (const sql of capturedPoolQueries) {
        expect(sql).toContain("FROM knowledge_entries ke");
        expect(sql).toContain("oem_pack_approvals");
        expect(sql).toContain("a.revoked_at IS NOT NULL");
      }
    },
  );

  it("GET /api/knowledge applies revoked-OEM exclusion to both rollup and totals queries", async () => {
    const { GET } = await import("@/app/api/knowledge/route");
    const res = await GET();
    expect(res.status).toBe(200);
    expect(capturedPoolQueries).toHaveLength(2);
    for (const sql of capturedPoolQueries) {
      expect(sql).toContain("oem_pack_approvals");
      expect(sql).toContain("a.revoked_at IS NOT NULL");
    }
  });

  it("GET /api/knowledge/manufacturer applies revoked-OEM exclusion", async () => {
    const { GET } = await import("@/app/api/knowledge/manufacturer/route");
    const res = await GET(new NextRequest("http://localhost/api/knowledge/manufacturer?name=Demag"));
    expect(res.status).toBe(200);
    expect(capturedPoolQueries).toHaveLength(1);
    expect(capturedPoolQueries[0]).toContain("oem_pack_approvals");
    expect(capturedPoolQueries[0]).toContain("a.revoked_at IS NOT NULL");
  });

  it("GET /api/knowledge/stats applies revoked-OEM exclusion to all knowledge_entries queries", async () => {
    const { GET } = await import("@/app/api/knowledge/stats/route");
    const res = await GET();
    expect(res.status).toBe(200);
    const keQueries = capturedPoolQueries.filter((sql) => sql.includes("knowledge_entries"));
    expect(keQueries).toHaveLength(5);
    for (const sql of keQueries) {
      expect(sql).toContain("oem_pack_approvals");
      expect(sql).toContain("a.revoked_at IS NOT NULL");
    }
  });

  it("GET /api/knowledge/growth applies revoked-OEM exclusion to all knowledge_entries queries", async () => {
    const { GET } = await import("@/app/api/knowledge/growth/route");
    const res = await GET();
    expect(res.status).toBe(200);
    expect(capturedPoolQueries).toHaveLength(2);
    for (const sql of capturedPoolQueries) {
      expect(sql).toContain("oem_pack_approvals");
      expect(sql).toContain("a.revoked_at IS NOT NULL");
    }
  });

  it("GET /api/quickstart/manufacturers applies revoked-OEM exclusion", async () => {
    const { GET } = await import("@/app/api/quickstart/manufacturers/route");
    const res = await GET();
    expect(res.status).toBe(200);
    expect(capturedTenantQueries).toHaveLength(1);
    expect(capturedTenantQueries[0]).toContain("oem_pack_approvals");
    expect(capturedTenantQueries[0]).toContain("a.revoked_at IS NOT NULL");
  });

  it("POST /api/quickstart/ask enforces revoked-OEM exclusion on knowledge_entries retrieval", async () => {
    const { POST } = await import("@/app/api/quickstart/ask/route");
    const res = await POST(
      new Request("http://localhost/api/quickstart/ask/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "What does Demag hoist fault E01 mean?" }),
      }),
    );
    expect(res.status).toBe(200);
    const keQueries = capturedTenantQueries.filter((sql) => sql.includes("FROM knowledge_entries"));
    expect(keQueries.length).toBeGreaterThan(0);
    for (const sql of keQueries) {
      expect(sql).toContain("oem_pack_approvals");
      expect(sql).toContain("a.revoked_at IS NOT NULL");
    }
  });
});
