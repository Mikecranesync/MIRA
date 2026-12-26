-- Migration: 20261223_fix_neon_be1_magnetek_mislabel.sql
-- Purpose:   Losslessly relabel Neon OEM metadata for `neon_fc_automationdirect_drives_g_vg_4_manual`
--            / `gdrive://drives-g-vg-4-manual.pdf`, which was incorrectly tagged as
--            `AutomationDirect` (`drives g vg 4 manual`) when the source document is the
--            Magnetek IMPULSE G+/VG+ Series 4 Technical Manual
--            (verified verbatim against official Magnetek OEM PDF
--            https://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf,
--            SHA-256 87ca240e0208e1da4c57cce2a55f8caa9ff80cda9acd490f5b3dce6aa1450c20,
--            248 pages with 1-to-1 PDF/printed page numbering, AND staging chunk 0/113:
--            Part Number 144-23910 R8, November 2022, VFD Firmware 14707 & 14750,
--            © Copyright 2022 Magnetek; defines BE1 Rollback Detect in Section 6.1
--            Table 6-3 on PDF/printed page 191 and Section 6.2.3 BE1-Rollback Fault
--            on PDF/printed page 206, C08-04 / C08-05; note legacy `fault_codes.page_num = 354`
--            is an unverified prior-ingest artifact left untouched by this relabel).
--
-- Scope:     Data-only relabeling across the 5 shared OEM/KB Neon tables (each guarded by
--            `to_regclass(...) IS NOT NULL` so partial schemas never fail):
--              1. `oem_pack_manifests`   (doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual')
--              2. `oem_pack_items`       (same doc_id; PG 16+ GENERATED `search_tsv` auto-recomputes)
--              3. `oem_concept_mappings` (same doc_id; updates `series`)
--              4. `fault_codes`          (source_url LIKE '%drives-g-vg-4-manual%', conflict-safe on
--                                         UNIQUE (tenant_id, code, equipment_model) including
--                                         intra-batch deduplication)
--              5. `knowledge_entries`    (public rows ONLY `is_private = false`,
--                                         source_url LIKE '%drives-g-vg-4-manual%')
--
-- Lossless   Every modified row's exact prior values (including NULLs, empty strings,
-- Journal:   SQL NULL vs {} vs JSON null metadata keys, absent title, and pre-existing
--            metadata) are atomically captured into `public.migration_relabel_before_images`
--            with row-level `FOR UPDATE` locking BEFORE mutation. Existing `knowledge_entries`
--            metadata keys (including any pre-existing `relabel_*` keys) are NEVER clobbered;
--            already-correct Magnetek rows, collision-skipped rows, private rows, and unrelated
--            vendor rows are never journaled and never modified on forward or rollback.
--
-- Safety:    - DRY-RUN FIRST: Validate via
--                `python scripts/migrations/verify_neon_be1_magnetek_mislabel.py --offline-audit`
--              and against staging with fail-closed target guards & batched transactional rollback:
--                `python scripts/migrations/verify_neon_be1_magnetek_mislabel.py --dry-run --target-env staging --expected-host "$STG_HOST" --expected-neon-branch "$STG_BRANCH" --batch-size 50 --database-url "$NEON_STG_URL"`
--            - Strictly idempotent: re-running updates 0 rows.
--            - Preserves `doc_id` PK so all FK references remain 100% intact.
--            - Restricts `knowledge_entries` updates to public OEM rows (`is_private = false`).
--            - Zero destructive DDL/DML (no DROP, TRUNCATE, or DELETE).
--            - Recommended runner is `verify_neon_be1_magnetek_mislabel.py --batch-size 50`,
--              which chunks `knowledge_entries` into 50-row batches (each bounded by
--              `lock_timeout = '5s'` and `statement_timeout = '30s'`) so non-HOT HNSW
--              vector-index updates (`idx_ke_embedding_hnsw`) never stall or time out.
--              Direct `psql -f` execution uses a bounded 180s statement timeout solely
--              for Step 5 while keeping Steps 1-4 at 30s.
--
-- Rollback script: scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql
-- ROLLBACK-BEGIN
--   Run `verify_neon_be1_magnetek_mislabel.py --rollback --i-understand-live-mutation ...`
--   or `scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql` to restore
--   exact per-row before-images from `public.migration_relabel_before_images`.
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- [STEP 1-4: SMALL OEM TABLES]
CREATE TABLE IF NOT EXISTS public.migration_relabel_before_images (
  migration_tag  TEXT NOT NULL,
  table_name     TEXT NOT NULL,
  row_pk         TEXT NOT NULL,
  before_row     JSONB NOT NULL,
  status         TEXT NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'rolled_back')),
  applied_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  rolled_back_at TIMESTAMPTZ,
  PRIMARY KEY (migration_tag, table_name, row_pk)
);

DO $$
DECLARE
  v_manifests_updated   INTEGER := 0;
  v_items_updated       INTEGER := 0;
  v_mappings_updated    INTEGER := 0;
  v_fault_codes_updated INTEGER := 0;
BEGIN
  -- 1. oem_pack_manifests (keep doc_id stable so FK/approval references stay valid)
  IF to_regclass('public.oem_pack_manifests') IS NOT NULL THEN
    WITH candidates AS (
      SELECT m.doc_id, m.manufacturer, m.series
        FROM oem_pack_manifests m
       WHERE m.doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual'
         AND (
           m.manufacturer IS DISTINCT FROM 'Magnetek'
           OR m.series IS DISTINCT FROM 'IMPULSE G+/VG+ Series 4'
         )
       FOR UPDATE
    ),
    journaled AS (
      INSERT INTO public.migration_relabel_before_images
        (migration_tag, table_name, row_pk, before_row, status, applied_at, rolled_back_at)
      SELECT '20261223_fix_neon_be1_magnetek_mislabel',
             'oem_pack_manifests',
             c.doc_id,
             jsonb_build_object(
               'manufacturer', c.manufacturer,
               'series',       c.series
             ),
             'applied',
             now(),
             NULL
        FROM candidates c
      ON CONFLICT (migration_tag, table_name, row_pk) DO UPDATE
        SET before_row     = EXCLUDED.before_row,
            status         = 'applied',
            applied_at     = now(),
            rolled_back_at = NULL
      WHERE migration_relabel_before_images.status = 'rolled_back'
      RETURNING row_pk
    )
    UPDATE oem_pack_manifests m
       SET manufacturer = 'Magnetek',
           series       = 'IMPULSE G+/VG+ Series 4'
      FROM journaled j
     WHERE m.doc_id = j.row_pk;
    GET DIAGNOSTICS v_manifests_updated = ROW_COUNT;
  END IF;

  -- 2. oem_pack_items (`search_tsv` is GENERATED ALWAYS ... STORED and refreshes automatically)
  IF to_regclass('public.oem_pack_items') IS NOT NULL THEN
    WITH candidates AS (
      SELECT i.id, i.manufacturer, i.series
        FROM oem_pack_items i
       WHERE i.doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual'
         AND (
           i.manufacturer IS DISTINCT FROM 'Magnetek'
           OR i.series IS DISTINCT FROM 'IMPULSE G+/VG+ Series 4'
         )
       FOR UPDATE
    ),
    journaled AS (
      INSERT INTO public.migration_relabel_before_images
        (migration_tag, table_name, row_pk, before_row, status, applied_at, rolled_back_at)
      SELECT '20261223_fix_neon_be1_magnetek_mislabel',
             'oem_pack_items',
             c.id::text,
             jsonb_build_object(
               'manufacturer', c.manufacturer,
               'series',       c.series
             ),
             'applied',
             now(),
             NULL
        FROM candidates c
      ON CONFLICT (migration_tag, table_name, row_pk) DO UPDATE
        SET before_row     = EXCLUDED.before_row,
            status         = 'applied',
            applied_at     = now(),
            rolled_back_at = NULL
      WHERE migration_relabel_before_images.status = 'rolled_back'
      RETURNING row_pk
    )
    UPDATE oem_pack_items i
       SET manufacturer = 'Magnetek',
           series       = 'IMPULSE G+/VG+ Series 4'
      FROM journaled j
     WHERE i.id = j.row_pk::bigint;
    GET DIAGNOSTICS v_items_updated = ROW_COUNT;
  END IF;

  -- 3. oem_concept_mappings
  IF to_regclass('public.oem_concept_mappings') IS NOT NULL THEN
    WITH candidates AS (
      SELECT cm.id, cm.series
        FROM oem_concept_mappings cm
       WHERE cm.doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual'
         AND cm.series IS DISTINCT FROM 'IMPULSE G+/VG+ Series 4'
       FOR UPDATE
    ),
    journaled AS (
      INSERT INTO public.migration_relabel_before_images
        (migration_tag, table_name, row_pk, before_row, status, applied_at, rolled_back_at)
      SELECT '20261223_fix_neon_be1_magnetek_mislabel',
             'oem_concept_mappings',
             c.id::text,
             jsonb_build_object('series', c.series),
             'applied',
             now(),
             NULL
        FROM candidates c
      ON CONFLICT (migration_tag, table_name, row_pk) DO UPDATE
        SET before_row     = EXCLUDED.before_row,
            status         = 'applied',
            applied_at     = now(),
            rolled_back_at = NULL
      WHERE migration_relabel_before_images.status = 'rolled_back'
      RETURNING row_pk
    )
    UPDATE oem_concept_mappings cm
       SET series = 'IMPULSE G+/VG+ Series 4'
      FROM journaled j
     WHERE cm.id = j.row_pk::bigint;
    GET DIAGNOSTICS v_mappings_updated = ROW_COUNT;
  END IF;

  -- 4. fault_codes (respect UNIQUE (tenant_id, code, equipment_model) across both
  --    existing rows and intra-batch duplicates so relabeling stays collision-safe)
  IF to_regclass('public.fault_codes') IS NOT NULL THEN
    WITH locked AS (
      SELECT fc.id, fc.tenant_id, fc.code, fc.manufacturer, fc.equipment_model
        FROM fault_codes fc
       WHERE lower(coalesce(fc.source_url, '')) LIKE '%drives-g-vg-4-manual%'
         AND (
           lower(btrim(coalesce(fc.manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
           OR lower(coalesce(fc.equipment_model, '')) LIKE '%drives%g%vg%4%'
         )
         AND (
           fc.manufacturer IS DISTINCT FROM 'Magnetek'
           OR fc.equipment_model IS DISTINCT FROM 'IMPULSE G+/VG+ Series 4'
         )
         AND NOT EXISTS (
           SELECT 1
             FROM fault_codes existing
            WHERE existing.tenant_id = fc.tenant_id
              AND existing.code = fc.code
              AND existing.equipment_model = 'IMPULSE G+/VG+ Series 4'
              AND existing.id <> fc.id
         )
       ORDER BY fc.tenant_id, fc.code, fc.id
       FOR UPDATE
    ),
    candidates AS (
      SELECT DISTINCT ON (l.tenant_id, l.code)
             l.id, l.manufacturer, l.equipment_model
        FROM locked l
       ORDER BY l.tenant_id, l.code, l.id
    ),
    journaled AS (
      INSERT INTO public.migration_relabel_before_images
        (migration_tag, table_name, row_pk, before_row, status, applied_at, rolled_back_at)
      SELECT '20261223_fix_neon_be1_magnetek_mislabel',
             'fault_codes',
             c.id::text,
             jsonb_build_object(
               'manufacturer',    c.manufacturer,
               'equipment_model', c.equipment_model
             ),
             'applied',
             now(),
             NULL
        FROM candidates c
      ON CONFLICT (migration_tag, table_name, row_pk) DO UPDATE
        SET before_row     = EXCLUDED.before_row,
            status         = 'applied',
            applied_at     = now(),
            rolled_back_at = NULL
      WHERE migration_relabel_before_images.status = 'rolled_back'
      RETURNING row_pk
    )
    UPDATE fault_codes fc
       SET manufacturer    = 'Magnetek',
           equipment_model = 'IMPULSE G+/VG+ Series 4'
      FROM journaled j
     WHERE fc.id = j.row_pk::uuid;
    GET DIAGNOSTICS v_fault_codes_updated = ROW_COUNT;
  END IF;

  RAISE NOTICE '[20261223_fix_neon_be1_magnetek_mislabel] small tables updated: oem_pack_manifests=%, oem_pack_items=%, oem_concept_mappings=%, fault_codes=%',
    v_manifests_updated, v_items_updated, v_mappings_updated, v_fault_codes_updated;
END $$;

-- [STEP 5: KNOWLEDGE_ENTRIES]
-- Non-HOT updates on `knowledge_entries` touch `idx_ke_embedding_hnsw`; prefer
-- `verify_neon_be1_magnetek_mislabel.py --batch-size 50` for per-batch 30s limits.
SET LOCAL statement_timeout = '180s';
DO $$
DECLARE
  v_kb_updated INTEGER := 0;
BEGIN
  -- 5. knowledge_entries (public OEM rows only; exact per-row before-image captured
  --    in `migration_relabel_before_images` without clobbering any existing metadata keys)
  IF to_regclass('public.knowledge_entries') IS NOT NULL THEN
    WITH candidates AS (
      SELECT ke.id, ke.manufacturer, ke.model_number, ke.metadata
        FROM knowledge_entries ke
       WHERE ke.is_private = false
         AND lower(coalesce(ke.source_url, '')) LIKE '%drives-g-vg-4-manual%'
         AND (
           lower(btrim(coalesce(ke.manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
           OR lower(coalesce(ke.model_number, '')) LIKE '%drives%g%vg%4%'
         )
         AND (
           ke.manufacturer IS DISTINCT FROM 'Magnetek'
           OR ke.model_number IS DISTINCT FROM 'IMPULSE G+/VG+ Series 4'
         )
       FOR UPDATE
    ),
    journaled AS (
      INSERT INTO public.migration_relabel_before_images
        (migration_tag, table_name, row_pk, before_row, status, applied_at, rolled_back_at)
      SELECT '20261223_fix_neon_be1_magnetek_mislabel',
             'knowledge_entries',
             c.id::text,
             jsonb_build_object(
               'manufacturer',     c.manufacturer,
               'model_number',     c.model_number,
               'metadata_is_null', (c.metadata IS NULL),
               'metadata',         c.metadata
             ),
             'applied',
             now(),
             NULL
        FROM candidates c
      ON CONFLICT (migration_tag, table_name, row_pk) DO UPDATE
        SET before_row     = EXCLUDED.before_row,
            status         = 'applied',
            applied_at     = now(),
            rolled_back_at = NULL
      WHERE migration_relabel_before_images.status = 'rolled_back'
      RETURNING row_pk
    )
    UPDATE knowledge_entries ke
       SET manufacturer = 'Magnetek',
           model_number = 'IMPULSE G+/VG+ Series 4',
           metadata     = coalesce(ke.metadata, '{}'::jsonb) || jsonb_build_object(
             'title', 'Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022)'
           )
      FROM journaled j
     WHERE ke.id = j.row_pk::uuid
       AND ke.is_private = false;
    GET DIAGNOSTICS v_kb_updated = ROW_COUNT;
  END IF;

  RAISE NOTICE '[20261223_fix_neon_be1_magnetek_mislabel] knowledge_entries updated: %', v_kb_updated;
END $$;
SET LOCAL statement_timeout = '30s';

COMMIT;
