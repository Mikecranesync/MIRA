-- Migration 121: read-only OEM pack catalog tables (compiled from ALLDATA pack factory).
--
-- WHY (Close the 4-way knowledge silo — 2026-12-10)
-- Compiled OEM drive/PLC packs (fault codes, parameters, safety cautions, specs,
-- and cross-vendor concept mappings) previously lived only in an offline SQLite
-- artifact while mira-hub queried only `knowledge_entries`. These catalog tables
-- mirror the verified SQLite schema in Postgres with a generated GIN-indexed
-- tsvector covering manufacturer, series, code, title, body, and concepts so
-- mira-hub can answer brand+code queries ("Magnetek overcurrent", "Allen-Bradley
-- F004") and cross-vendor swaps directly with verified PDF page provenance.
--
-- TENANT FAMILY: Shared public OEM catalog (non-tenant-scoped, like `fault_codes`).
-- No tenant_id column, no RLS needed; read-only GRANT SELECT to factorylm_app
-- (.claude/rules/mira-hub-migrations.md §3). Sync writer runs under owner role.
--
-- Idempotent, additive-only, single transaction, bounded lock_timeout.
-- Rollback (old code ignores the new tables):
-- ROLLBACK-BEGIN
--   BEGIN;
--   DROP TABLE IF EXISTS oem_pack_approvals;
--   DROP TABLE IF EXISTS oem_concept_mappings;
--   DROP TABLE IF EXISTS oem_canonical_concepts;
--   DROP TABLE IF EXISTS oem_pack_items;
--   DROP TABLE IF EXISTS oem_pack_manifests;
--   COMMIT;
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS oem_pack_manifests (
  doc_id            TEXT PRIMARY KEY,
  manufacturer      TEXT NOT NULL DEFAULT '',
  series            TEXT NOT NULL DEFAULT '',
  pdf_sha256        TEXT NOT NULL DEFAULT '',
  extraction_sha256 TEXT NOT NULL DEFAULT '',
  trust_tier        TEXT NOT NULL DEFAULT '',
  source_file       TEXT NOT NULL DEFAULT '',
  synced_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS oem_pack_items (
  id              BIGINT PRIMARY KEY,
  doc_id          TEXT NOT NULL REFERENCES oem_pack_manifests(doc_id) ON DELETE CASCADE,
  manufacturer    TEXT NOT NULL DEFAULT '',
  series          TEXT NOT NULL DEFAULT '',
  kind            TEXT NOT NULL,
  code            TEXT NOT NULL DEFAULT '',
  title           TEXT NOT NULL DEFAULT '',
  body            TEXT NOT NULL DEFAULT '',
  pdf_page        TEXT NOT NULL DEFAULT '',
  printed_page    TEXT NOT NULL DEFAULT '',
  excerpt         TEXT NOT NULL DEFAULT '',
  provenance_tier TEXT NOT NULL DEFAULT '',
  concepts        TEXT NOT NULL DEFAULT '',
  search_tsv      TSVECTOR GENERATED ALWAYS AS (
    to_tsvector(
      'english',
      coalesce(manufacturer, '') || ' ' ||
      coalesce(series, '') || ' ' ||
      coalesce(code, '') || ' ' ||
      coalesce(title, '') || ' ' ||
      coalesce(body, '') || ' ' ||
      coalesce(concepts, '')
    )
  ) STORED
);

CREATE TABLE IF NOT EXISTS oem_canonical_concepts (
  concept_id TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  label      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oem_concept_mappings (
  id              BIGINT PRIMARY KEY,
  concept_id      TEXT NOT NULL REFERENCES oem_canonical_concepts(concept_id) ON DELETE CASCADE,
  doc_id          TEXT NOT NULL REFERENCES oem_pack_manifests(doc_id) ON DELETE CASCADE,
  series          TEXT NOT NULL DEFAULT '',
  item_id         BIGINT NOT NULL REFERENCES oem_pack_items(id) ON DELETE CASCADE,
  code            TEXT NOT NULL DEFAULT '',
  title           TEXT NOT NULL DEFAULT '',
  page_ref        TEXT NOT NULL DEFAULT '',
  excerpt         TEXT NOT NULL DEFAULT '',
  provenance_tier TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_oem_pack_items_search_tsv
  ON oem_pack_items USING GIN (search_tsv);

CREATE INDEX IF NOT EXISTS idx_oem_pack_items_doc_kind
  ON oem_pack_items (doc_id, kind);

CREATE INDEX IF NOT EXISTS idx_oem_pack_items_code_lower
  ON oem_pack_items (lower(code))
  WHERE code <> '';

CREATE INDEX IF NOT EXISTS idx_oem_pack_items_manufacturer_lower
  ON oem_pack_items (lower(manufacturer));

CREATE TABLE IF NOT EXISTS oem_pack_approvals (
  doc_id            TEXT NOT NULL,
  pdf_sha256        TEXT NOT NULL CHECK (pdf_sha256 ~* '^[0-9a-f]{64}$'),
  extraction_sha256 TEXT NOT NULL CHECK (extraction_sha256 ~* '^[0-9a-f]{64}$'),
  approved_by       TEXT NOT NULL CHECK (btrim(approved_by) <> ''),
  approval_source   TEXT NOT NULL CHECK (btrim(approval_source) <> ''),
  approved_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, pdf_sha256, extraction_sha256)
);

CREATE INDEX IF NOT EXISTS idx_oem_concept_mappings_concept
  ON oem_concept_mappings (concept_id, series);

CREATE INDEX IF NOT EXISTS idx_oem_concept_mappings_item
  ON oem_concept_mappings (item_id);

GRANT SELECT ON oem_pack_manifests TO factorylm_app;
GRANT SELECT ON oem_pack_items TO factorylm_app;
GRANT SELECT ON oem_canonical_concepts TO factorylm_app;
GRANT SELECT ON oem_concept_mappings TO factorylm_app;
GRANT SELECT ON oem_pack_approvals TO factorylm_app;

COMMENT ON TABLE oem_pack_approvals IS
  'Independent revision-bound source approval records (never written by compiled SQLite artifact sync).';

COMMENT ON TABLE oem_pack_manifests IS
  'Read-only catalog of compiled OEM equipment manuals synced from ALLDATA pack factory.';
COMMENT ON TABLE oem_pack_items IS
  'Verified OEM faults, parameters, safety cautions, specs, and procedures with PDF page provenance.';
COMMENT ON TABLE oem_canonical_concepts IS
  'Cross-vendor canonical maintenance concepts (e.g. fault:overcurrent, param:decel_time_1).';
COMMENT ON TABLE oem_concept_mappings IS
  'Maps canonical concepts to model-specific OEM pack items for cross-vendor swaps.';

COMMIT;
