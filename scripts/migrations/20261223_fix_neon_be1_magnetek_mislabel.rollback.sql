-- Rollback:  20261223_fix_neon_be1_magnetek_mislabel.rollback.sql
-- Purpose:   Row-by-row lossless selective rollback for
--            `20261223_fix_neon_be1_magnetek_mislabel.sql`.
--            Restores ONLY rows actively journaled (`status = 'applied'`) in
--            `public.migration_relabel_before_images` back to their exact captured
--            pre-migration values (preserving NULLs, empty strings, mixed-case labels,
--            SQL NULL metadata vs {} vs absent title vs JSON null title, and any
--            pre-existing metadata keys) without touching already-correct Magnetek
--            rows, collision-skipped rows, private rows, or unrelated vendor rows.
--
-- Safety:    - Single transaction with bounded `lock_timeout` and `statement_timeout`.
--            - Strictly idempotent: re-running updates 0 rows.
--            - Restricts `knowledge_entries` updates to public OEM rows (`is_private = false`).
--            - Guarded by `to_regclass(...) IS NOT NULL` and write-time collision check on
--              `fault_codes` UNIQUE (tenant_id, code, equipment_model).
--            - Zero destructive DDL/DML (no DROP, TRUNCATE, or DELETE; marks journal
--              entries `status = 'rolled_back'`).
--            - For batched 50-row execution against large HNSW-indexed tables,
--              use `verify_neon_be1_magnetek_mislabel.py --rollback --batch-size 50`.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- [STEP 1-4: SMALL OEM TABLES]
DO $$
DECLARE
  v_manifests_reverted   INTEGER := 0;
  v_items_reverted       INTEGER := 0;
  v_mappings_reverted    INTEGER := 0;
  v_fault_codes_reverted INTEGER := 0;
BEGIN
  IF to_regclass('public.migration_relabel_before_images') IS NULL THEN
    RAISE NOTICE '[20261223_fix_neon_be1_magnetek_mislabel.rollback] journal table absent — 0 rows reverted';
    RETURN;
  END IF;

  -- 1. oem_pack_manifests (exact per-row restore from before_row journal)
  IF to_regclass('public.oem_pack_manifests') IS NOT NULL THEN
    WITH target_journal AS (
      SELECT j.row_pk, j.before_row
        FROM public.migration_relabel_before_images j
       WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
         AND j.table_name = 'oem_pack_manifests'
         AND j.status = 'applied'
       FOR UPDATE
    ),
    restored AS (
      UPDATE oem_pack_manifests m
         SET manufacturer = tj.before_row->>'manufacturer',
             series       = tj.before_row->>'series'
        FROM target_journal tj
       WHERE m.doc_id = tj.row_pk
      RETURNING m.doc_id AS row_pk
    )
    UPDATE public.migration_relabel_before_images j
       SET status         = 'rolled_back',
           rolled_back_at = now()
      FROM restored r
     WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
       AND j.table_name = 'oem_pack_manifests'
       AND j.row_pk = r.row_pk
       AND j.status = 'applied';
    GET DIAGNOSTICS v_manifests_reverted = ROW_COUNT;
  END IF;

  -- 2. oem_pack_items (exact per-row restore from before_row journal)
  IF to_regclass('public.oem_pack_items') IS NOT NULL THEN
    WITH target_journal AS (
      SELECT j.row_pk, j.before_row
        FROM public.migration_relabel_before_images j
       WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
         AND j.table_name = 'oem_pack_items'
         AND j.status = 'applied'
       FOR UPDATE
    ),
    restored AS (
      UPDATE oem_pack_items i
         SET manufacturer = tj.before_row->>'manufacturer',
             series       = tj.before_row->>'series'
        FROM target_journal tj
       WHERE i.id = tj.row_pk::bigint
      RETURNING i.id::text AS row_pk
    )
    UPDATE public.migration_relabel_before_images j
       SET status         = 'rolled_back',
           rolled_back_at = now()
      FROM restored r
     WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
       AND j.table_name = 'oem_pack_items'
       AND j.row_pk = r.row_pk
       AND j.status = 'applied';
    GET DIAGNOSTICS v_items_reverted = ROW_COUNT;
  END IF;

  -- 3. oem_concept_mappings (exact per-row restore from before_row journal)
  IF to_regclass('public.oem_concept_mappings') IS NOT NULL THEN
    WITH target_journal AS (
      SELECT j.row_pk, j.before_row
        FROM public.migration_relabel_before_images j
       WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
         AND j.table_name = 'oem_concept_mappings'
         AND j.status = 'applied'
       FOR UPDATE
    ),
    restored AS (
      UPDATE oem_concept_mappings cm
         SET series = tj.before_row->>'series'
        FROM target_journal tj
       WHERE cm.id = tj.row_pk::bigint
      RETURNING cm.id::text AS row_pk
    )
    UPDATE public.migration_relabel_before_images j
       SET status         = 'rolled_back',
           rolled_back_at = now()
      FROM restored r
     WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
       AND j.table_name = 'oem_concept_mappings'
       AND j.row_pk = r.row_pk
       AND j.status = 'applied';
    GET DIAGNOSTICS v_mappings_reverted = ROW_COUNT;
  END IF;

  -- 4. fault_codes (exact per-row restore with write-time UNIQUE collision safety)
  IF to_regclass('public.fault_codes') IS NOT NULL THEN
    WITH target_journal AS (
      SELECT j.row_pk, j.before_row
        FROM public.migration_relabel_before_images j
       WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
         AND j.table_name = 'fault_codes'
         AND j.status = 'applied'
       FOR UPDATE
    ),
    restored AS (
      UPDATE fault_codes fc
         SET manufacturer    = tj.before_row->>'manufacturer',
             equipment_model = tj.before_row->>'equipment_model'
        FROM target_journal tj
       WHERE fc.id = tj.row_pk::uuid
         AND NOT EXISTS (
           SELECT 1
             FROM fault_codes existing
            WHERE existing.tenant_id = fc.tenant_id
              AND existing.code = fc.code
              AND existing.equipment_model IS NOT DISTINCT FROM (tj.before_row->>'equipment_model')
              AND existing.id <> fc.id
         )
      RETURNING fc.id::text AS row_pk
    )
    UPDATE public.migration_relabel_before_images j
       SET status         = 'rolled_back',
           rolled_back_at = now()
      FROM restored r
     WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
       AND j.table_name = 'fault_codes'
       AND j.row_pk = r.row_pk
       AND j.status = 'applied';
    GET DIAGNOSTICS v_fault_codes_reverted = ROW_COUNT;
  END IF;

  RAISE NOTICE '[20261223_fix_neon_be1_magnetek_mislabel.rollback] small tables reverted: oem_pack_manifests=%, oem_pack_items=%, oem_concept_mappings=%, fault_codes=%',
    v_manifests_reverted, v_items_reverted, v_mappings_reverted, v_fault_codes_reverted;
END $$;

-- [STEP 5: KNOWLEDGE_ENTRIES]
-- Non-HOT updates on `knowledge_entries` touch `idx_ke_embedding_hnsw`; prefer
-- `verify_neon_be1_magnetek_mislabel.py --rollback --batch-size 50`.
SET LOCAL statement_timeout = '180s';
DO $$
DECLARE
  v_kb_reverted INTEGER := 0;
BEGIN
  IF to_regclass('public.migration_relabel_before_images') IS NULL THEN
    RETURN;
  END IF;

  -- 5. knowledge_entries (public OEM rows only; bit-for-bit lossless restore of
  --    manufacturer, model_number, and SQL NULL vs exact JSONB metadata)
  IF to_regclass('public.knowledge_entries') IS NOT NULL THEN
    WITH target_journal AS (
      SELECT j.row_pk, j.before_row
        FROM public.migration_relabel_before_images j
       WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
         AND j.table_name = 'knowledge_entries'
         AND j.status = 'applied'
       FOR UPDATE
    ),
    restored AS (
      UPDATE knowledge_entries ke
         SET manufacturer = tj.before_row->>'manufacturer',
             model_number = tj.before_row->>'model_number',
             metadata = CASE
               WHEN (tj.before_row->>'metadata_is_null')::boolean THEN NULL
               ELSE tj.before_row->'metadata'
             END
        FROM target_journal tj
       WHERE ke.id = tj.row_pk::uuid
         AND ke.is_private = false
      RETURNING ke.id::text AS row_pk
    )
    UPDATE public.migration_relabel_before_images j
       SET status         = 'rolled_back',
           rolled_back_at = now()
      FROM restored r
     WHERE j.migration_tag = '20261223_fix_neon_be1_magnetek_mislabel'
       AND j.table_name = 'knowledge_entries'
       AND j.row_pk = r.row_pk
       AND j.status = 'applied';
    GET DIAGNOSTICS v_kb_reverted = ROW_COUNT;
  END IF;

  RAISE NOTICE '[20261223_fix_neon_be1_magnetek_mislabel.rollback] knowledge_entries reverted: %', v_kb_reverted;
END $$;
SET LOCAL statement_timeout = '30s';

COMMIT;
