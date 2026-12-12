-- Migration 122: extraction digest, monotonic build generation, same-doc mapping FK,
-- and canonical approval projection with revocation semantics.
--
-- WHY (#6531 R1/R2 F1, F7, F10, F12; .claude/rules/mira-hub-migrations.md §8)
-- Preserves 121_oem_pack_catalog.sql verbatim so any environment that already
-- recorded migration 121 upgrades cleanly without hash drift. Adds:
--   1. `extraction_sha256` and `build_generation` on `oem_pack_manifests`
--      so delayed syncs cannot overwrite newer published generations (F10).
--   2. Composite FK `(doc_id, item_id)` on `oem_concept_mappings` enforcing
--      same-document target integrity (F1).
--   3. `extraction_sha256`, `canonical_pack_ref`, and `revoked_at` on
--      `oem_pack_approvals` (retaining legacy rows with empty `extraction_sha256`
--      for audit while keeping them ineligible for the 64-hex digest gate, and
--      binding approvals to a canonical pack/evidence approval ref with
--      revocation semantics — F12).
--
-- TENANT FAMILY: Shared public OEM catalog (non-tenant-scoped).
-- Idempotent, additive-only, single transaction, bounded lock_timeout.
-- ROLLBACK-BEGIN
--   BEGIN;
--   ALTER TABLE oem_concept_mappings DROP CONSTRAINT IF EXISTS fk_oem_concept_mappings_doc_item;
--   ALTER TABLE oem_pack_items DROP CONSTRAINT IF EXISTS uq_oem_pack_items_doc_id;
--   COMMIT;
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE oem_pack_manifests
  ADD COLUMN IF NOT EXISTS extraction_sha256 TEXT NOT NULL DEFAULT '';

ALTER TABLE oem_pack_manifests
  ADD COLUMN IF NOT EXISTS build_generation BIGINT NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_oem_pack_items_doc_id'
  ) THEN
    ALTER TABLE oem_pack_items
      ADD CONSTRAINT uq_oem_pack_items_doc_id UNIQUE (doc_id, id);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_oem_concept_mappings_doc_item'
  ) THEN
    ALTER TABLE oem_concept_mappings
      ADD CONSTRAINT fk_oem_concept_mappings_doc_item
      FOREIGN KEY (doc_id, item_id)
      REFERENCES oem_pack_items (doc_id, id)
      ON DELETE CASCADE;
  END IF;
END $$;

-- Upgrade oem_pack_approvals to project canonical extraction-bound approvals
-- with revocation semantics. Legacy rows keep extraction_sha256 = '' for audit
-- and remain ineligible for the 64-hex extraction_sha256 approval gate.
ALTER TABLE oem_pack_approvals
  ADD COLUMN IF NOT EXISTS extraction_sha256 TEXT NOT NULL DEFAULT '';

ALTER TABLE oem_pack_approvals
  ADD COLUMN IF NOT EXISTS canonical_pack_ref TEXT NOT NULL DEFAULT '';

ALTER TABLE oem_pack_approvals
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_oem_pack_approvals_extraction_sha256'
  ) THEN
    ALTER TABLE oem_pack_approvals
      ADD CONSTRAINT chk_oem_pack_approvals_extraction_sha256
      CHECK (extraction_sha256 = '' OR extraction_sha256 ~* '^[0-9a-f]{64}$');
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.key_column_usage
    WHERE table_schema = current_schema()
      AND table_name = 'oem_pack_approvals'
      AND constraint_name = 'oem_pack_approvals_pkey'
    GROUP BY constraint_name
    HAVING COUNT(*) < 3
  ) THEN
    ALTER TABLE oem_pack_approvals DROP CONSTRAINT oem_pack_approvals_pkey;
    ALTER TABLE oem_pack_approvals
      ADD CONSTRAINT oem_pack_approvals_pkey PRIMARY KEY (doc_id, pdf_sha256, extraction_sha256);
  END IF;
END $$;

COMMIT;
