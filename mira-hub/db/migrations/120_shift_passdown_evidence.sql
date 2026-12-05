-- Migration 120: shift passdown evidence + verification state + correction deltas
-- on asset_fix_records, plus separate tenant_data_governance training opt-in.
--
-- WHY (Automatic Shift Passdown — Slice 1)
-- Extends append-only asset_fix_records (095) so a technician's approved shift
-- passdown carries:
--   - evidence_json: structured provenance links (opened OEM pages with exact
--     fileId + page + printedLabel, and attached photo fileIds). A page-open
--     entry proves ONLY that the page was opened — never that work was verified.
--   - verification_status + verification_note: explicit technician input
--     ('unverified' | 'pending_verification' | 'verified') so Shift 2 sees
--     unfinished verification immediately on arrival.
--   - draft_corrections: structured meaning-changing edits when Shift 1 corrects
--     a pre-populated draft before approving.
--   - supersedes_id: append-only correction chain (never UPDATE/DELETE).
-- Also adds tenant_data_governance so training reuse is an explicit, separate
-- customer admin choice (default FALSE), decoupled from operational passdown.
--
-- TENANT FAMILY: UUID (kg/Hub family, .claude/rules/mira-hub-migrations.md §1).
-- RLS compares tenant_id in-type (UUID) honoring both app.tenant_id and
-- app.current_tenant_id (§2). GRANTs to factorylm_app in this migration (§3).
--
-- Idempotent, additive-only, single transaction, bounded lock_timeout.
-- Rollback (old code ignores the additive columns and new table):
-- ROLLBACK-BEGIN
--   BEGIN;
--   DROP TABLE IF EXISTS tenant_data_governance;
--   DROP INDEX IF EXISTS idx_asset_fix_records_asset;
--   ALTER TABLE asset_fix_records
--     DROP COLUMN IF EXISTS supersedes_id,
--     DROP COLUMN IF EXISTS draft_corrections,
--     DROP COLUMN IF EXISTS verification_note,
--     DROP COLUMN IF EXISTS verification_status,
--     DROP COLUMN IF EXISTS evidence_json;
--   COMMIT;
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE asset_fix_records
  ADD COLUMN IF NOT EXISTS evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS verification_note TEXT NULL,
  ADD COLUMN IF NOT EXISTS draft_corrections JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS supersedes_id UUID NULL REFERENCES asset_fix_records(id) ON DELETE SET NULL;

DO $$ BEGIN
  ALTER TABLE asset_fix_records
    ADD CONSTRAINT asset_fix_records_verification_status_chk
      CHECK (verification_status IN ('unverified', 'pending_verification', 'verified'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE asset_fix_records
    ADD CONSTRAINT asset_fix_records_verification_note_len_chk
      CHECK (verification_note IS NULL OR char_length(verification_note) <= 1000);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Asset-scoped lookup for Shift 2 pickup on a confirmed equipment_entity_id.
CREATE INDEX IF NOT EXISTS idx_asset_fix_records_asset
  ON asset_fix_records (tenant_id, equipment_entity_id, created_at DESC)
  WHERE equipment_entity_id IS NOT NULL;

-- Separate customer-level opt-in for training reuse (default FALSE).
CREATE TABLE IF NOT EXISTS tenant_data_governance (
  tenant_id       UUID PRIMARY KEY,
  training_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by      TEXT NULL
);

ALTER TABLE tenant_data_governance ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_data_governance_tenant_isolation ON tenant_data_governance;
CREATE POLICY tenant_data_governance_tenant_isolation ON tenant_data_governance
  USING (
    tenant_id = current_setting('app.tenant_id', true)::uuid
    OR tenant_id = current_setting('app.current_tenant_id', true)::uuid
  );

GRANT SELECT, INSERT, UPDATE ON tenant_data_governance TO factorylm_app;

COMMENT ON COLUMN asset_fix_records.evidence_json IS
  'Structured provenance links ({citedPages:[{fileId,docId?,filename?,page,printedLabel?,openedAt?}], photoFileIds:[]}). Page-open proves opened only, never verification.';
COMMENT ON COLUMN asset_fix_records.verification_status IS
  'Explicit technician verification state: unverified | pending_verification | verified. Never inferred from page-open or AI output.';
COMMENT ON TABLE tenant_data_governance IS
  'Customer-controlled data reuse flags (UUID-family RLS). training_opt_in defaults FALSE and is completely separate from operational repair passdown.';

COMMIT;
