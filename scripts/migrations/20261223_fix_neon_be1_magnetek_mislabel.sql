-- Migration: 20261223_fix_neon_be1_magnetek_mislabel.sql
-- Purpose:   Fix mislabeled Neon OEM metadata for `neon_fc_automationdirect_drives_g_vg_4_manual`
--            / `gdrive://drives-g-vg-4-manual.pdf`, which was incorrectly tagged as
--            `AutomationDirect` (`drives g vg 4 manual`) when the source document is the
--            Magnetek IMPULSE G+/VG+ Series 4 Instruction Manual (includes `BE1` = Brake
--            Release Encoder Feedback Fault, p. 354).
--
-- Scope:     Data-only relabeling across the 5 shared OEM/KB Neon tables (each guarded by
--            `to_regclass(...) IS NOT NULL` so partial schemas never fail):
--              1. `oem_pack_manifests`   (doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual')
--              2. `oem_pack_items`       (same doc_id; PG 16+ GENERATED `search_tsv` auto-recomputes)
--              3. `oem_concept_mappings` (same doc_id; updates `series`)
--              4. `fault_codes`          (source_url LIKE '%drives-g-vg-4-manual%', conflict-safe on
--                                         UNIQUE (tenant_id, code, equipment_model))
--              5. `knowledge_entries`    (source_url LIKE '%drives-g-vg-4-manual%', preserves prior
--                                         values in metadata->'relabel_previous' for lossless rollback)
--
-- Safety:    - DRY-RUN FIRST: Validate via
--                `python scripts/migrations/verify_neon_be1_magnetek_mislabel.py --offline-audit`
--              and against staging with batched transactional rollback via
--                `python scripts/migrations/verify_neon_be1_magnetek_mislabel.py --dry-run --batch-size 50 --database-url "$NEON_STG_URL"`
--            - Strictly idempotent: re-running updates 0 rows.
--            - Preserves `doc_id` PK so all FK references (`oem_pack_items`,
--              `oem_concept_mappings`, `oem_pack_approvals`) remain 100% intact.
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
--   Run `scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql`
--   (or `verify_neon_be1_magnetek_mislabel.py`) to restore manufacturer/series/equipment_model/metadata.
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- [STEP 1-4: SMALL OEM TABLES]
DO $$
DECLARE
  v_manifests_updated   INTEGER := 0;
  v_items_updated       INTEGER := 0;
  v_mappings_updated    INTEGER := 0;
  v_fault_codes_updated INTEGER := 0;
BEGIN
  -- 1. oem_pack_manifests (keep doc_id stable so FK/approval references stay valid)
  IF to_regclass('public.oem_pack_manifests') IS NOT NULL THEN
    UPDATE oem_pack_manifests
       SET manufacturer = 'Magnetek',
           series       = 'IMPULSE G+/VG+ Series 4'
     WHERE doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual'
       AND (
         manufacturer IS DISTINCT FROM 'Magnetek'
         OR series IS DISTINCT FROM 'IMPULSE G+/VG+ Series 4'
       );
    GET DIAGNOSTICS v_manifests_updated = ROW_COUNT;
  END IF;

  -- 2. oem_pack_items (`search_tsv` is GENERATED ALWAYS ... STORED and refreshes automatically)
  IF to_regclass('public.oem_pack_items') IS NOT NULL THEN
    UPDATE oem_pack_items
       SET manufacturer = 'Magnetek',
           series       = 'IMPULSE G+/VG+ Series 4'
     WHERE doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual'
       AND (
         manufacturer IS DISTINCT FROM 'Magnetek'
         OR series IS DISTINCT FROM 'IMPULSE G+/VG+ Series 4'
       );
    GET DIAGNOSTICS v_items_updated = ROW_COUNT;
  END IF;

  -- 3. oem_concept_mappings
  IF to_regclass('public.oem_concept_mappings') IS NOT NULL THEN
    UPDATE oem_concept_mappings
       SET series = 'IMPULSE G+/VG+ Series 4'
     WHERE doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual'
       AND series IS DISTINCT FROM 'IMPULSE G+/VG+ Series 4';
    GET DIAGNOSTICS v_mappings_updated = ROW_COUNT;
  END IF;

  -- 4. fault_codes (respect UNIQUE (tenant_id, code, equipment_model) to stay collision-safe)
  IF to_regclass('public.fault_codes') IS NOT NULL THEN
    UPDATE fault_codes fc
       SET manufacturer    = 'Magnetek',
           equipment_model = 'IMPULSE G+/VG+ Series 4'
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
       );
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
  -- 5. knowledge_entries (public OEM rows only; record previous values once for lossless rollback)
  IF to_regclass('public.knowledge_entries') IS NOT NULL THEN
    UPDATE knowledge_entries ke
       SET manufacturer = 'Magnetek',
           model_number = 'IMPULSE G+/VG+ Series 4',
           metadata = (
             CASE
               WHEN coalesce(ke.metadata, '{}'::jsonb) ? 'relabel_previous' THEN
                 coalesce(ke.metadata, '{}'::jsonb)
               ELSE
                 coalesce(ke.metadata, '{}'::jsonb) || jsonb_build_object(
                   'relabel_previous',
                   jsonb_build_object(
                     'manufacturer', ke.manufacturer,
                     'model_number', ke.model_number,
                     'title',        ke.metadata->>'title'
                   )
                 )
             END
           ) || jsonb_build_object(
             'title',             'Magnetek IMPULSE G+/VG+ Series 4 Instruction Manual',
             'relabel_migration', '20261223_fix_neon_be1_magnetek_mislabel'
           )
     WHERE ke.is_private = false
       AND lower(coalesce(ke.source_url, '')) LIKE '%drives-g-vg-4-manual%'
       AND (
         lower(btrim(coalesce(ke.manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
         OR lower(coalesce(ke.model_number, '')) LIKE '%drives%g%vg%4%'
       )
       AND (
         ke.manufacturer IS DISTINCT FROM 'Magnetek'
         OR ke.model_number IS DISTINCT FROM 'IMPULSE G+/VG+ Series 4'
         OR coalesce(ke.metadata->>'relabel_migration', '') <> '20261223_fix_neon_be1_magnetek_mislabel'
       );
    GET DIAGNOSTICS v_kb_updated = ROW_COUNT;
  END IF;

  RAISE NOTICE '[20261223_fix_neon_be1_magnetek_mislabel] knowledge_entries updated: %', v_kb_updated;
END $$;
SET LOCAL statement_timeout = '30s';

COMMIT;
