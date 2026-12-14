import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("migration 125 structure (P1-KG-TRACE)", () => {
  it("idempotently enables forced tenant RLS and grants SELECT, INSERT on kg_query_traces to factorylm_app", () => {
    const repoRoot = path.resolve(__dirname, "../../../..");
    const migrationRel = "mira-hub/db/migrations/125_grant_kg_query_traces_app.sql";
    const sql = fs.readFileSync(path.join(repoRoot, migrationRel), "utf8");

    expect(sql).toContain("BEGIN;");
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("ALTER TABLE kg_query_traces ENABLE ROW LEVEL SECURITY;");
    expect(sql).toContain("ALTER TABLE kg_query_traces FORCE ROW LEVEL SECURITY;");
    expect(sql).toContain("DROP POLICY IF EXISTS kg_query_traces_tenant_isolation ON kg_query_traces;");
    expect(sql).toContain("CREATE POLICY kg_query_traces_tenant_isolation");
    expect(sql).toContain("NULLIF(current_setting('app.current_tenant_id', true), '')::uuid");
    expect(sql).toContain("NULLIF(current_setting('app.tenant_id', true), '')::uuid");
    expect(sql).toContain("GRANT SELECT, INSERT ON TABLE kg_query_traces TO factorylm_app;");
    expect(sql).toContain("IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'factorylm_app')");
    expect(sql).toContain("COMMIT;");

    const sha = createHash("sha256").update(sql, "utf8").digest("hex");
    const compat = fs.readFileSync(path.join(repoRoot, "tools/migration_compat.txt"), "utf8");
    expect(compat).toContain(`expand ${sha} ${migrationRel}`);
  });
});
