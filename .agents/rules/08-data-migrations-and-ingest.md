---
paths:
  - "mira-hub/db/migrations/**"
  - "mira-crawler/**"
  - "tools/seeds/**"
  - "mira-relay/**"
  - "simlab/**"
---

# DB Migrations, OEM Crawler Trust & One-Pipeline Ingest Law

Scoped rulebook consolidating `mira-hub-migrations`, `oem-crawler-trusted`, and `one-pipeline-ingest`.

---

## 1. `mira-hub` DB Migrations (`mira-hub/db/migrations/**`)

Migrations auto-apply to **staging** on PRs (`migration-verify.yml`) and to **prod** only via gated `apply-migrations.yml` (`dry-run` then `apply`).

1. **`tenant_id` spaces (mid-migration toward UUID-only):**
   - **CMMS/equipment family** (`cmms_equipment.id`, `tenants.tenant_id`, canonical `008_tenant_cmms_config.sql`): currently `TEXT` (UUID strings + legacy slugs like `'mike'`).
   - **KG/Hub/knowledge family** (`kg_entities`, `knowledge_entries`): `UUID`.
   - `requireSession()` in `mira-hub/src/lib/session.ts` 401s non-UUID session `tid`s (since 2026-05-19), so only UUID tenants reach authed Hub APIs. Match the type of the column you JOIN/compare against so SQL type-checks, and state the `TEXT` vs `UUID` tension in the migration header rather than enshrining `TEXT` as the end-state.
2. **RLS compares `tenant_id` in its own type — no cross-cast:**
   - `TEXT` family: `USING (tenant_id = current_setting('app.tenant_id', true) OR tenant_id = current_setting('app.current_tenant_id', true))` — never `::UUID` (throws on slug rows).
   - `UUID` family: cast `current_setting('app.tenant_id', true)::UUID`.
   - Set both `app.tenant_id` and `app.current_tenant_id`; remember a `USING`-only policy also acts as INSERT `WITH CHECK`.
3. **Every new Hub table grants to `factorylm_app`:** Hub routes run under `SET LOCAL ROLE factorylm_app`. Include `GRANT SELECT, INSERT, UPDATE ON <t> TO factorylm_app;` (or `GRANT SELECT` for read-only catalogs) in the table's own migration.
4. **`ALTER COLUMN … TYPE` ordering:** (1) `DROP POLICY IF EXISTS`, (2) `DROP INDEX IF EXISTS` (required for GiST opclasses like `(uuid, ltree)`), (3) `ALTER TABLE … ALTER COLUMN … TYPE … USING …`, (4) recreate indexes, then policy.
5. **Idempotency & atomicity:** Use `CREATE TABLE/INDEX IF NOT EXISTS`, `DROP POLICY IF EXISTS` before `CREATE POLICY`, `ADD COLUMN IF NOT EXISTS`, wrapped in `BEGIN; … COMMIT;`.
6. **Read the real error & repro with a reachable tenant:** Read the actual route `console.error` first; reproduce on ephemeral `postgres:16` under `SET ROLE factorylm_app` with a **UUID** tenant (not an unreachable slug). Inspect staging read-only via `db-inspect.yml` or `factorylm/stg` — never `psql` prod.
7. **Duplicate numeric prefixes are cosmetic — NEVER renumber applied migrations:** `apply-migrations.yml` keys `schema_migrations.migration_name` on **full basename**, not numeric prefix. Renaming an applied file causes a destructive re-run. Leave existing pairs untouched; pick the next free integer for new migrations.
8. **NEVER rewrite a migration after it has run in ANY env (including staging via `migration-verify.yml`):**
   - `CREATE TABLE IF NOT EXISTS` turns rewrites into silent drift (#2284, #2945). Develop unsettled shapes locally before pushing into `mira-hub/db/migrations/`; once applied anywhere, make changes via a **new, next-numbered** additive migration.
   - Migration `066` + `apply-migrations.yml` enforce `schema_migrations.content_sha256` before the skip filter (with `mode=seed-ledger` for pre-`066` canonical rows). Note: from-scratch apply against an empty DB currently fails at `003_kb_hardening.sql` (base `001`/`002` absent from repo) — do not re-attempt an ephemeral from-scratch job without solving base-schema bootstrap first.

---

## 2. OEM Crawler Content Trust (`mira-crawler/**`, `tools/seeds/**`, `mira-hub/db/migrations/**`)

- **Curated OEM sources are trusted by crawler class:** `ManufacturerCrawler.oem_trusted = True` writes curated `mira-crawler/sources.yaml` content (both `3_manufacturer` and `5_reference` tiers — never narrow trust to one tier) to the shared OEM pool (`MIRA_SHARED_TENANT_ID`, `CrawlerConfig.oem_tenant_id`) with `verified = true`. The human gate is `sources.yaml` curation (#2961).
- **Separate `oem_tenant_id`:** Always pin OEM writes to `MIRA_SHARED_TENANT_ID`, never `MIRA_TENANT_ID` (which may point to a bench/garage tenant).
- **Untrusted sources stay `verified = false`:** `CurriculumCrawler`, `CSVCrawler`, blog/patent/YouTube tasks, `tasks/ingest.py::ingest_url`, and all customer uploads keep `oem_trusted = False`, write under `mira_tenant_id`, and require Hub approval.
- **No shape-only backfill:** `source_type = 'equipment_manual' AND manufacturer <> ''` cannot distinguish trusted `ManufacturerCrawler` rows from untrusted `CSVCrawler`/`ingest_url` rows. Never promote rows to `verified = true` on shape/metadata alone, and never discard the resolved `source_url` on ingest. Remedy for orphaned/unverified OEM manuals is **re-acquisition**: add the canonical OEM URL to `sources.yaml` and re-crawl (note `ingest/dedup.py::is_already_indexed` is a global content hash across crawlers).

---

## 3. One-Pipeline Ingest Law (`mira-relay/**`, `simlab/**`)

Every factory data source enters through **one** canonical pipeline:

```
Source → ingest_contract → ingest_batch → contextualization → MIRA
```

- **Hard rule:** No transport/ingest module may define its own tag-path normalizer, `approved_tags` allowlist query, `persist_batch` store, direct write to `tag_events`/`live_signal_cache`, rival `{source_system, tags}` batch dict, or rival `ingest_batch` enforcement path.
- **Single allowed homes:**
  - `mira-relay/ingest_contract.py` — `normalize_tag_path`, `build_tag_entry`, `build_ingest_batch`
  - `mira-relay/tag_ingest.py` — `ingest_batch`, `NeonTagStore.{load_allowlist, persist_batch}`, writes to `tag_events`/`live_signal_cache`
- **New transports** live under `mira-relay/`, decode wire format, and call `build_tag_entry(...)` → `build_ingest_batch(...)` → `ingest_batch(...)` (example: `simlab/publishers.py::RelayIngestPublisher`). Never add new files to `_ONE_PIPELINE_ALLOWLIST`.
- **CI enforcement:** Contract 5 in `tests/test_architecture.py` (`test_ingest_surface_obeys_one_pipeline`).
- **Not forbidden:** producer-side broker emission (e.g. SimLab `MqttPublisher`) and downstream read-only analytics over `tag_events` writing their own derived tables (`tag_diff_logger`, `flaky_detector`). OT control writes remain separately forbidden (`.agents/rules/01-safety-and-security.md`).

---

## Cross-References

- `.agents/rules/02-uns-and-tenant-law.md` — `knowledge_entries` hybrid read/write law and direct-connection tenant identity
- `.agents/rules/01-safety-and-security.md` — fieldbus read-only law
- `tests/test_architecture.py` — Contracts 5, 13, and OEM ingest visibility fences
- `docs/superpowers/specs/2026-07-28-oem-crawler-retrieval-bridge-design.md`
