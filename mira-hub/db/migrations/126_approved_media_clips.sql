-- Migration 126: approved video-walkthrough & PM clip library, chapter index,
-- and missing-footage shot requests with tenant-isolated RLS.
-- Issue: #6671
--
-- WHY (Plug-and-Play MIRA — Approved Media Clips & Offline SHA-256 Governance)
-- Enables technicians to pull verified walkaround, licensed OEM, annotated
-- manual, or CAD-schematic clips for an exact asset + component (+ optional
-- model revision) while enforcing human review, transcript redaction, rights
-- release verification, immutable revision chains, and SHA-256 revocation.
--
-- Unverified AI-generated video is explicitly excluded at the schema boundary
-- via the `media_assets.source_type` CHECK constraint.
--
-- TENANT FAMILY: UUID (kg/Hub family).
-- RLS compares tenant_id in-type (UUID) honoring both app.tenant_id and
-- app.current_tenant_id. GRANTs to factorylm_app in this migration.
--
-- Idempotent, additive-only, single transaction, bounded lock_timeout.
-- Rollback (old code ignores the new tables):
-- ROLLBACK-BEGIN
--   BEGIN;
--   DROP TABLE IF EXISTS media_shot_requests;
--   DROP TABLE IF EXISTS media_chapters;
--   DROP TABLE IF EXISTS media_assets;
--   COMMIT;
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS media_assets (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL,
  asset_id           TEXT NOT NULL,
  source_type        TEXT NOT NULL
    CHECK (source_type IN (
      'recorded_walkthrough',
      'licensed_oem_video',
      'annotated_manual',
      'cad_schematic'
    )),
  title              TEXT NOT NULL,
  storage_key        TEXT NOT NULL,
  sha256             TEXT NOT NULL CHECK (char_length(trim(sha256)) > 0),
  duration_ms        INTEGER NOT NULL CHECK (duration_ms > 0),
  version            INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  status             TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'approved', 'superseded', 'retired', 'revoked')),
  supersedes_id      UUID NULL REFERENCES media_assets(id) ON DELETE SET NULL,
  redaction_verified BOOLEAN NOT NULL DEFAULT FALSE,
  rights_release_ref TEXT NULL,
  approved_by        TEXT NULL,
  approved_at        TIMESTAMPTZ NULL,
  expires_at         TIMESTAMPTZ NULL,
  created_by         TEXT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT media_assets_approved_governance_chk CHECK (
    status <> 'approved'
    OR (
      redaction_verified = TRUE
      AND rights_release_ref IS NOT NULL
      AND char_length(trim(rights_release_ref)) > 0
      AND approved_by IS NOT NULL
      AND char_length(trim(approved_by)) > 0
      AND approved_at IS NOT NULL
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_media_assets_tenant_asset_status
  ON media_assets (tenant_id, asset_id, status, version DESC);

CREATE INDEX IF NOT EXISTS idx_media_assets_tenant_sha256
  ON media_assets (tenant_id, sha256);

ALTER TABLE media_assets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS media_assets_tenant_isolation ON media_assets;
CREATE POLICY media_assets_tenant_isolation ON media_assets
  USING (
    tenant_id = current_setting('app.tenant_id', true)::uuid
    OR tenant_id = current_setting('app.current_tenant_id', true)::uuid
  )
  WITH CHECK (
    tenant_id = current_setting('app.tenant_id', true)::uuid
    OR tenant_id = current_setting('app.current_tenant_id', true)::uuid
  );

GRANT SELECT, INSERT, UPDATE ON media_assets TO factorylm_app;

CREATE TABLE IF NOT EXISTS media_chapters (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,
  media_asset_id        UUID NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
  component_id          TEXT NOT NULL,
  model_revision        TEXT NULL,
  procedure_template_id TEXT NULL,
  step_number           INTEGER NULL CHECK (step_number IS NULL OR step_number >= 1),
  shot_type             TEXT NOT NULL
    CHECK (shot_type IN (
      'locate_wide',
      'locate_closeup',
      'pm_step',
      'safety_gate',
      'overview'
    )),
  start_ms              INTEGER NOT NULL CHECK (start_ms >= 0),
  end_ms                INTEGER NOT NULL CHECK (end_ms > start_ms),
  caption_text          TEXT NOT NULL DEFAULT '',
  landmark_note         TEXT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_media_chapters_tenant_asset_component
  ON media_chapters (tenant_id, media_asset_id, component_id);

CREATE INDEX IF NOT EXISTS idx_media_chapters_tenant_component_proc
  ON media_chapters (tenant_id, component_id, procedure_template_id, step_number);

ALTER TABLE media_chapters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS media_chapters_tenant_isolation ON media_chapters;
CREATE POLICY media_chapters_tenant_isolation ON media_chapters
  USING (
    tenant_id = current_setting('app.tenant_id', true)::uuid
    OR tenant_id = current_setting('app.current_tenant_id', true)::uuid
  )
  WITH CHECK (
    tenant_id = current_setting('app.tenant_id', true)::uuid
    OR tenant_id = current_setting('app.current_tenant_id', true)::uuid
  );

GRANT SELECT, INSERT, UPDATE ON media_chapters TO factorylm_app;

CREATE TABLE IF NOT EXISTS media_shot_requests (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,
  asset_id              TEXT NOT NULL,
  component_id          TEXT NOT NULL,
  procedure_template_id TEXT NULL,
  step_number           INTEGER NULL CHECK (step_number IS NULL OR step_number >= 1),
  shot_list_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'assigned', 'recorded', 'cancelled')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_media_shot_requests_tenant_asset
  ON media_shot_requests (tenant_id, asset_id, component_id, created_at DESC);

ALTER TABLE media_shot_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS media_shot_requests_tenant_isolation ON media_shot_requests;
CREATE POLICY media_shot_requests_tenant_isolation ON media_shot_requests
  USING (
    tenant_id = current_setting('app.tenant_id', true)::uuid
    OR tenant_id = current_setting('app.current_tenant_id', true)::uuid
  )
  WITH CHECK (
    tenant_id = current_setting('app.tenant_id', true)::uuid
    OR tenant_id = current_setting('app.current_tenant_id', true)::uuid
  );

GRANT SELECT, INSERT, UPDATE ON media_shot_requests TO factorylm_app;

COMMENT ON TABLE media_assets IS
  'Tenant-isolated approved video-walkthrough, licensed OEM, annotated manual, and CAD schematic assets (UUID-family RLS). Unverified AI-generated video is excluded.';
COMMENT ON TABLE media_chapters IS
  'Component-, model-revision-, and procedure-step-indexed clip segments for media_assets.';
COMMENT ON TABLE media_shot_requests IS
  'Deterministic missing-footage shot requests captured when no approved clip matches an asset/component query.';

COMMIT;
