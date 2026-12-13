-- Migration 123: clean-room structured_facts JSONB on oem_pack_items + full-text & GIN indexing.
--
-- WHY (Unified Knowledge Infrastructure — Workstream 2 parity with FactoryLM v2 SQLite packs)
-- Compiled OEM packs in v2 attach clean-room structured facts (ratings, ranges,
-- terminal/pin maps, reset conditions, fault metadata — never verbatim prose) to
-- each `pack_items` row. Adding `structured_facts JSONB NOT NULL DEFAULT '{}'::jsonb`
-- to `oem_pack_items` and indexing it in both `search_tsv` and a dedicated GIN index
-- brings MIRA Hub technician lookup, Partner API v1, and canonical Neon sync into
-- single-catalog parity without introducing a second database.
--
-- Compatibility:
-- - PG 16+ compatible (recreates the `GENERATED ALWAYS ... STORED` `search_tsv`
--   column inside a guarded `DO` block rather than relying on PG 17-only
--   `ALTER COLUMN ... SET EXPRESSION`).
-- - Strictly `expand`: older Hub reads and older sync writes without
--   `structured_facts` keep succeeding via `DEFAULT '{}'::jsonb` and transactional DDL.
--
-- TENANT FAMILY: Shared public OEM catalog (non-tenant-scoped; read-only
-- `GRANT SELECT` to `factorylm_app`, `.claude/rules/mira-hub-migrations.md` §3).
-- Idempotent, additive-only, single transaction, bounded lock_timeout.
-- Rollback (older code ignores structured_facts):
-- ROLLBACK-BEGIN
--   BEGIN;
--   DROP INDEX IF EXISTS idx_oem_pack_items_structured_facts;
--   DROP INDEX IF EXISTS idx_oem_pack_items_search_tsv;
--   ALTER TABLE oem_pack_items DROP COLUMN IF EXISTS search_tsv;
--   ALTER TABLE oem_pack_items DROP COLUMN IF EXISTS structured_facts;
--   ALTER TABLE oem_pack_items
--     ADD COLUMN search_tsv TSVECTOR GENERATED ALWAYS AS (
--       to_tsvector(
--         'english',
--         coalesce(manufacturer, '') || ' ' ||
--         coalesce(series, '') || ' ' ||
--         coalesce(code, '') || ' ' ||
--         coalesce(title, '') || ' ' ||
--         coalesce(body, '') || ' ' ||
--         coalesce(concepts, '')
--       )
--     ) STORED;
--   CREATE INDEX IF NOT EXISTS idx_oem_pack_items_search_tsv
--     ON oem_pack_items USING GIN (search_tsv);
--   COMMIT;
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE oem_pack_items
  ADD COLUMN IF NOT EXISTS structured_facts JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Recreate generated `search_tsv` only when it does not yet index `structured_facts`.
-- Uses PG 16-compatible IMMUTABLE `jsonb_to_tsvector('english', ..., '["all"]')`
-- alongside the existing text columns so structured fact keys/values are searchable
-- through the same GIN-indexed `search_tsv` column.
DO $$
DECLARE
  gen_expr TEXT;
BEGIN
  SELECT pg_get_expr(d.adbin, d.adrelid)
    INTO gen_expr
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d
      ON d.adrelid = a.attrelid
     AND d.adnum = a.attnum
   WHERE a.attrelid = 'oem_pack_items'::regclass
     AND a.attname = 'search_tsv'
     AND NOT a.attisdropped;

  IF gen_expr IS NULL OR position('structured_facts' IN gen_expr) = 0 THEN
    DROP INDEX IF EXISTS idx_oem_pack_items_search_tsv;
    ALTER TABLE oem_pack_items DROP COLUMN IF EXISTS search_tsv;
    ALTER TABLE oem_pack_items
      ADD COLUMN search_tsv TSVECTOR GENERATED ALWAYS AS (
        to_tsvector(
          'english',
          coalesce(manufacturer, '') || ' ' ||
          coalesce(series, '') || ' ' ||
          coalesce(code, '') || ' ' ||
          coalesce(title, '') || ' ' ||
          coalesce(body, '') || ' ' ||
          coalesce(concepts, '')
        ) || jsonb_to_tsvector(
          'english',
          coalesce(structured_facts, '{}'::jsonb),
          '["all"]'
        )
      ) STORED;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_oem_pack_items_search_tsv
  ON oem_pack_items USING GIN (search_tsv);

CREATE INDEX IF NOT EXISTS idx_oem_pack_items_structured_facts
  ON oem_pack_items USING GIN (structured_facts);

GRANT SELECT ON oem_pack_items TO factorylm_app;

COMMENT ON COLUMN oem_pack_items.structured_facts IS
  'Clean-room structured technical facts JSONB (ratings, ranges, pinouts, fault metadata; never verbatim OEM prose).';

COMMIT;
