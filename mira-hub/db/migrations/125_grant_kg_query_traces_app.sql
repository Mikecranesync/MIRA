-- Migration 125: enable tenant RLS + GRANT SELECT, INSERT on kg_query_traces to factorylm_app.
--
-- WHY (P1-KG-TRACE — live staging acceptance repair)
-- `033_kg_query_traces.sql` created `kg_query_traces` (`tenant_id UUID NOT NULL`)
-- without enabling row-level security or granting privileges to `factorylm_app`.
-- Both `GET /api/kg/trace` and `POST /api/mira/ask` trace recording execute inside
-- `withTenantContext()` (`SET LOCAL ROLE factorylm_app`), failing on staging with
-- PostgreSQL 42501 (`permission denied for table kg_query_traces`).
--
-- TENANT FAMILY & RLS NOTE (`.claude/rules/mira-hub-migrations.md` §1-§3):
--   - `kg_query_traces.tenant_id` is UUID (kg / Hub / knowledge family).
--   - Policy checks both `app.tenant_id` and `app.current_tenant_id` with
--     `NULLIF(..., '')::uuid` (matching `058_ai_suggestions_rls_nullif_guard.sql`)
--     so unset/empty GUCs fail closed without UUID-cast errors.
--   - Append-only privileges: `factorylm_app` gets `SELECT, INSERT` only (no UPDATE/DELETE).
--
-- Compatibility:
-- - Strictly `expand`: enables tenant RLS and grants app-role SELECT/INSERT on an
--   existing table; older Hub builds continue working identically.
-- - Idempotent, additive-only, single transaction, bounded lock_timeout.
-- ROLLBACK-BEGIN
--   BEGIN;
--   DROP POLICY IF EXISTS kg_query_traces_tenant_isolation ON kg_query_traces;
--   ALTER TABLE kg_query_traces NO FORCE ROW LEVEL SECURITY;
--   ALTER TABLE kg_query_traces DISABLE ROW LEVEL SECURITY;
--   DO $$
--   BEGIN
--     IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'factorylm_app') THEN
--       REVOKE SELECT, INSERT ON TABLE kg_query_traces FROM factorylm_app;
--     END IF;
--   END $$;
--   COMMIT;
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE kg_query_traces ENABLE ROW LEVEL SECURITY;
ALTER TABLE kg_query_traces FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS kg_query_traces_tenant_isolation ON kg_query_traces;
CREATE POLICY kg_query_traces_tenant_isolation
  ON kg_query_traces
  USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  )
  WITH CHECK (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  );

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'factorylm_app') THEN
    GRANT SELECT, INSERT ON TABLE kg_query_traces TO factorylm_app;
  END IF;
END $$;

COMMIT;
