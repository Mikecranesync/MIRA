-- Rollback:  20261223_fix_neon_be1_magnetek_mislabel.rollback.sql
-- Purpose:   Idempotent rollback for `20261223_fix_neon_be1_magnetek_mislabel.sql`.
--            Restores `neon_fc_automationdirect_drives_g_vg_4_manual` /
--            `gdrive://drives-g-vg-4-manual.pdf` rows back to their exact pre-migration
--            values without touching unrelated Magnetek or AutomationDirect rows.
--
-- Safety:    - Single transaction with bounded `lock_timeout` and `statement_timeout`.
--            - Strictly idempotent: re-running updates 0 rows.
--            - Restricts `knowledge_entries` updates to public OEM rows (`is_private = false`).
--            - Guarded by `to_regclass(...) IS NOT NULL` and collision check on
--              `fault_codes` UNIQUE (tenant_id, code, equipment_model).
--            - Zero destructive DDL/DML (no DROP, TRUNCATE, or DELETE).
--            - For batched 50-row execution against large HNSW-indexed tables,
--              use `verify_neon_be1_magnetek_mislabel.py` (`--batch-size 50`).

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
  -- 1. oem_pack_manifests
  IF to_regclass('public.oem_pack_manifests') IS NOT NULL THEN
    UPDATE oem_pack_manifests
       SET manufacturer = 'AutomationDirect',
           series       = 'AutomationDirect drives g vg 4 manual'
     WHERE doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual'
       AND (
         manufacturer IS DISTINCT FROM 'AutomationDirect'
         OR series IS DISTINCT FROM 'AutomationDirect drives g vg 4 manual'
       );
    GET DIAGNOSTICS v_manifests_reverted = ROW_COUNT;
  END IF;

  -- 2. oem_pack_items
  IF to_regclass('public.oem_pack_items') IS NOT NULL THEN
    UPDATE oem_pack_items
       SET manufacturer = 'AutomationDirect',
           series       = 'AutomationDirect drives g vg 4 manual'
     WHERE doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual'
       AND (
         manufacturer IS DISTINCT FROM 'AutomationDirect'
         OR series IS DISTINCT FROM 'AutomationDirect drives g vg 4 manual'
       );
    GET DIAGNOSTICS v_items_reverted = ROW_COUNT;
  END IF;

  -- 3. oem_concept_mappings
  IF to_regclass('public.oem_concept_mappings') IS NOT NULL THEN
    UPDATE oem_concept_mappings
       SET series = 'AutomationDirect drives g vg 4 manual'
     WHERE doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual'
       AND series IS DISTINCT FROM 'AutomationDirect drives g vg 4 manual';
    GET DIAGNOSTICS v_mappings_reverted = ROW_COUNT;
  END IF;

  -- 4. fault_codes (collision-safe restore on UNIQUE (tenant_id, code, equipment_model))
  IF to_regclass('public.fault_codes') IS NOT NULL THEN
    UPDATE fault_codes fc
       SET manufacturer    = 'AutomationDirect',
           equipment_model = 'drives g vg 4 manual'
     WHERE lower(coalesce(fc.source_url, '')) LIKE '%drives-g-vg-4-manual%'
       AND fc.manufacturer = 'Magnetek'
       AND fc.equipment_model = 'IMPULSE G+/VG+ Series 4'
       AND NOT EXISTS (
         SELECT 1
           FROM fault_codes existing
          WHERE existing.tenant_id = fc.tenant_id
            AND existing.code = fc.code
            AND existing.equipment_model = 'drives g vg 4 manual'
            AND existing.id <> fc.id
       );
    GET DIAGNOSTICS v_fault_codes_reverted = ROW_COUNT;
  END IF;

  RAISE NOTICE '[20261223_fix_neon_be1_magnetek_mislabel.rollback] small tables reverted: oem_pack_manifests=%, oem_pack_items=%, oem_concept_mappings=%, fault_codes=%',
    v_manifests_reverted, v_items_reverted, v_mappings_reverted, v_fault_codes_reverted;
END $$;

-- [STEP 5: KNOWLEDGE_ENTRIES]
-- Non-HOT updates on `knowledge_entries` touch `idx_ke_embedding_hnsw`.
SET LOCAL statement_timeout = '180s';
DO $$
DECLARE
  v_kb_reverted INTEGER := 0;
BEGIN
  -- 5. knowledge_entries (public OEM rows only; losslessly restore exact prior values from metadata)
  IF to_regclass('public.knowledge_entries') IS NOT NULL THEN
    UPDATE knowledge_entries ke
       SET manufacturer = coalesce(ke.metadata->'relabel_previous'->>'manufacturer', 'AutomationDirect'),
           model_number = coalesce(ke.metadata->'relabel_previous'->>'model_number', 'drives g vg 4 manual'),
           metadata = (
             CASE
               WHEN (ke.metadata->'relabel_previous'->>'title') IS NOT NULL THEN
                 jsonb_set(
                   (ke.metadata - 'relabel_migration' - 'relabel_previous'),
                   '{title}',
                   to_jsonb(ke.metadata->'relabel_previous'->>'title'),
                   true
                 )
               ELSE
                 (ke.metadata - 'relabel_migration' - 'relabel_previous' - 'title')
             END
           )
     WHERE ke.is_private = false
       AND lower(coalesce(ke.source_url, '')) LIKE '%drives-g-vg-4-manual%'
       AND coalesce(ke.metadata->>'relabel_migration', '') = '20261223_fix_neon_be1_magnetek_mislabel';
    GET DIAGNOSTICS v_kb_reverted = ROW_COUNT;
  END IF;

  RAISE NOTICE '[20261223_fix_neon_be1_magnetek_mislabel.rollback] knowledge_entries reverted: %', v_kb_reverted;
END $$;
SET LOCAL statement_timeout = '30s';

COMMIT;
