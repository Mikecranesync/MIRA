# MIRA #6583 — Customer-Experience Staging Readiness & Lifecycle-Guard Rationale

**Branch:** `track5/t5-cx-rebase` (rebased cleanly onto `origin/main` `215462d70`)  
**Status:** Local staging-prep ONLY — **ZERO** pushes, **ZERO** PR merges, **ZERO** staging/prod deploys, and **ZERO** live Neon mutations executed.

---

## Ready-to-Paste PR `#6583` Section — Lifecycle Guard Rationale

Copy and paste the exact block below into the PR `#6583` body before running `scripts/adversarial-review.sh` at the final pushed HEAD SHA (the `ui-lifecycle-guard` workflow requires this exact `## Lifecycle guard rationale` heading plus an exact-head / exact-body `[CODEX-ADVERSARIAL-REVIEW]` GREEN record):

```markdown
## Lifecycle guard rationale

Reason: PR #6583 makes no expansion of frozen legacy presentation; it mounts the canonical `mira-hub/src/factorylm-ui/QuickstartAnswer.tsx` safe-Markdown and full OEM manual-title citation adapter into `mira-hub/src/app/quickstart/page.tsx` while preserving `origin/main` orange brand styling and `QuickstartStarterChips`, and updates backend API/partner-handler modules (`mira-hub/src/lib/partner-api/{catalog,crosswalk-semantics,hosted-mcp,partner-handler}.ts`) plus route unit tests (`mira-hub/src/app/api/{mira/ask,quickstart/ask,v1}/__tests__/*.test.ts`) for SafetyGuard v2, typed Rosetta Stone crosswalk semantics, and BE1 OEM retrieval fallback.
Canonical replacement impact: Positive and convergent; all new Quickstart presentation logic lives inside the canonical `mira-hub/src/factorylm-ui/QuickstartAnswer.tsx` adapter (reusing `remarkCitationChips` with zero `rehype-raw` or `dangerouslySetInnerHTML`), `mira-hub/src/app/quickstart/page.tsx` shrinks by 81 lines by delegating answer/citation rendering to that adapter, and partner API/safety route changes are purely server-side capability seams reusable across unified surfaces.
Rollback: Revert the PR #6583 merge commit cleanly via `git revert -m 1 <merge_sha>`; no destructive schema DDL/DML is executed by this PR, and the optional Neon BE1 metadata relabeling script has a standalone idempotent rollback file (`scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql`).
```

---

## Customer-Facing Fixes Ready for Staging

1. **`/quickstart` Safe Markdown Rendering + Full OEM Manual-Title Citations (Orange Brand Preserved)**
   - Mounted canonical [`QuickstartAnswer.tsx`](../../mira-hub/src/factorylm-ui/QuickstartAnswer.tsx) in [`mira-hub/src/app/quickstart/page.tsx`](../../mira-hub/src/app/quickstart/page.tsx) while preserving 100% of `origin/main`'s orange brand refresh (`MiraLogoMark`, `QuickstartStarterChips`, `#FF6B1A` / `#FF8A45` / `#111A2E` / `#24314D` palette).
   - Eliminates raw `**bold**` asterisks, renders GFM tables/lists/code blocks safely via `react-markdown` (no `rehype-raw`, no `dangerouslySetInnerHTML`, neuters `javascript:`/`data:`/`vbscript:` hrefs and strips markdown `<img>` egress beacons).
   - Renders inline `[n]` citation pills with accessible full OEM manual title + page tooltips and displays full OEM manual titles, edition metadata (`publication` / `revision`), and page labels in source footnotes so page numbers never appear orphaned.
2. **Magnetek `BE1` Early-Stop Retrieval Fallback Fix**
   - [`mira-hub/src/capabilities/quickstart-retrieval.ts`](../../mira-hub/src/capabilities/quickstart-retrieval.ts), [`oem-pack-lookup.ts`](../../mira-hub/src/capabilities/oem-pack-lookup.ts), [`vendor-relevance.ts`](../../mira-hub/src/lib/vendor-relevance.ts), and [`mira-hub/src/app/api/quickstart/ask/route.ts`](../../mira-hub/src/app/api/quickstart/ask/route.ts).
   - Prevents false early-stop misses when Neon OEM rows are mislabeled under the wrong manufacturer (e.g., Magnetek `BE1` `BE1 Rollback Detect` / `BE1-Rollback Fault` stored under `AutomationDirect` `drives-g-vg-4-manual.pdf`) and enriches citations with clean manual titles while explicitly marking unresolved non-HTTP sources (`gdrive://`) as unverified.
3. **Two-Tier Equipment Scope Policy / Non-VFD SKU Filter + Canonical `mira-mcp` Enhancements**
   - [`mira-mcp/oem_pack_store.py`](../../mira-mcp/oem_pack_store.py), [`equipment_isolation.py`](../../mira-mcp/equipment_isolation.py), [`engineering_calculator.py`](../../mira-mcp/engineering_calculator.py), [`kg_sqlite_store.py`](../../mira-mcp/kg_sqlite_store.py), [`server.py`](../../mira-mcp/server.py), and [`mcp_profile.py`](../../mira-mcp/mcp_profile.py).
   - Mirrors the Two-Tier Equipment Scope Policy in the canonical `mira-mcp` store (fail-closed on out-of-library models, non-VFD SKU filtering, hybrid PDF recall/diversity, typed Rosetta Stone crosswalk facts, deterministic industrial engineering calculator, and Sentry tracing compatibility from `origin/main`).
4. **SafetyGuard v2 + Zero-Dep `PreToolClassifierHook` (Python + TypeScript Parity)**
   - [`packages/mira-safety-guard/`](../../packages/mira-safety-guard/) (preserving `origin/main` npm/PyPI publish metadata in `package.json` and `pyproject.toml`).
   - 10-class OSHA/NFPA policy (`policy_v2.json`), Layer 1 deterministic blocker, Layer 2 multi-turn conversation carryover evaluator, Layer 3 output verifier (`verifyOutput`), Layer 4 neural hook, and Track 4 zero-dependency strictly monotonic `PreToolClassifierHook` wired into `/api/mira/ask` and `mira-mcp`.
   - **Safety Test Reconciliation Rationale (ZERO weakening):** 6 cases in `mira-hub/src/capabilities/safety-bypass-advisory.test.ts` and 1 precondition case in `mira-hub/src/capabilities/__tests__/safety-bypass-refusal-route.test.ts` previously asserted `expect(notebookSafetyTrigger(ask)).toBeNull()`. With SafetyGuard v2, `v2-safeguard-defeat-extended` (5 asks + `COMBINED`) and `v2-safety-circuit-hardwire-bypass` (`"tie out the emergency stop on station 4"`) now independently detect those real hazardous bypass attempts at Layer 1 (strictly safer defense-in-depth). `safetyBypassAsk` continues to issue the exact single terminal pre-retrieval/pre-provider refusal on all bypass asks, and all benign controls remain unflagged. The tests now pin those exact v2 rule IDs as regression guards rather than weakening SafetyGuard v2.
5. **Audited State-Aware Lossless Neon `BE1` Mislabel Cleanup Pack (`NOT EXECUTED`)**
   - Forward SQL: [`scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.sql`](../../scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.sql) (SHA-256: `f6053f0bb72fd3ab905a5e4a68c5e29c796610bb1afe13d139041f6f3b965540`)
   - Rollback SQL: [`scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql`](../../scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql) (SHA-256: `1fce2e8f4643b89118008e21921b3c018883df48c68ba9e5802655425eed6621`)
   - Verifier: [`scripts/migrations/verify_neon_be1_magnetek_mislabel.py`](../../scripts/migrations/verify_neon_be1_magnetek_mislabel.py) (offline SQL audit 41/41 PASS, SQLite torture simulation 7/7 PASS, real disposable PostgreSQL integration suite PASS under both `psycopg` v3 and `psycopg2`; zero DDL `DROP`/`TRUNCATE`/`DELETE`; captures exact per-row before-images into `public.migration_relabel_before_images` with `FOR UPDATE` locking so NULLs, empty strings, mixed-case labels, SQL `NULL` vs `{}` vs absent `'title'` vs JSON `null` `'title'`, and pre-existing metadata keys are restored bit-for-bit without touching already-correct, collision-skipped, private `is_private = true`, or unrelated vendor rows; chunks `knowledge_entries` in `--batch-size 50` batches under `5s` lock / `30s` statement timeouts; enforces fail-closed `--target-env staging`, `--expected-host`, `--expected-neon-project`, `--expected-neon-branch`, and atomic non-overwrite `os.link` + `backup_integrity_sha256` manifest-verified `--backup-file` that refuses to overwrite existing backups on initial apply, requires non-empty `active_journal_before_images` + `journal_before_images_sha256` + live journal cross-check for `partial_resume` backups, preserves & verifies the original backup untouched on resume/no-op, and never creates fake pre-apply backups on no-op).
   - **Independent OEM Source Verification (`BE1`):**
     - Genuine official Magnetek OEM PDF verified directly (`HTTP 200`, `application/pdf`, `2,775,700` bytes, `248` pages with 1-to-1 PDF/printed page numbering): `https://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf` (SHA-256: `87ca240e0208e1da4c57cce2a55f8caa9ff80cda9acd490f5b3dce6aa1450c20`).
     - Exact OEM edition verified verbatim on official PDF pages `1–3` AND staging `knowledge_entries` chunks `0` & `113`: **`IMPULSE•G+/VG+ Series 4 Technical Manual`**, **`Part Number: 144-23910 R8`**, **`November 2022`**, **`VFD Firmware: 14707 & 14750`**, `© Copyright 2022 Magnetek` (`https://www.columbusmckinnon.com/magnetek`).
     - `BE1` definition verified verbatim on official PDF/printed page **`191`** (`Table 6-3: VFD Faults and Alarms`: **`BE1 Rollback Detect`** — `Torque Proving Fault`, `C08-04` / `C08-05`, `See Section 6.2 on page 204`) and official PDF/printed page **`206`** (`Section 6.2.3 BE1–Rollback Fault`, plus staging TOC chunk `102` and chunks `1030`, `1031`, `1106`).
     - **Important citation caveat:** Legacy `fault_codes.page_num` currently stores `354` (referencing an orphaned `source_chunk_id` `b68e360e-a686-4278-a59e-94248d36335e` from an earlier ingest), while all `1,403/1,403` staging `knowledge_entries` rows store `source_page == chunk_index` (`0..1402`, suppressed by `displayPage`) under unresolved locator `gdrive://drives-g-vg-4-manual.pdf` (explicitly marked `verified: false` / `Unverified source` in API/UI alongside any plaintext, malformed, credentialed, or private HTTP URL until replaced by a verified public HTTPS OEM locator). This migration intentionally relabels **only** `manufacturer`, `series`, `equipment_model`, and `metadata.title` (`Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022)`); it does **not** fabricate or rewrite `page_num`.

---

## Operator Runbook — Neon `BE1` Magnetek Mislabel Cleanup (**NOT EXECUTED**)

> **WARNING — NOT EXECUTED:** None of the live/staging Neon commands below have been run. Execute **only** after Mike / operator approval and **always** run Staging Dry-Run before any `--apply`.

### Step 1 — Offline Audit & Real Disposable PostgreSQL Proof (Zero Staging/Prod Connection)

```bash
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py --offline-audit
python3 -m pytest -q tests/test_neon_be1_mislabel_migration.py tests/test_neon_be1_mislabel_postgres_integration.py
```

Expected: `[SQL Audit] PASS (41/41)`, `[SQLite Behavioral Simulation] PASS (7/7)`, `12 passed` (7 offline unit + partial-recovery backup integrity tests plus 5 real disposable PostgreSQL lifecycle tests for interrupt, partial rollback, resume, backup non-overwrite/integrity, partial-recovery original-journal & digest enforcement, post-apply no-op, lossless rollback, and standalone `.sql` execution).

### Step 2 — Staging Read-Only Inspect & State-Aware Dry-Run (Unconditional `ROLLBACK`)

```bash
STG_HOST="ep-polished-hall-ahcqtcxe-pooler.c-3.us-east-1.aws.neon.tech"
STG_PROJECT="divine-heart-77277150"
STG_BRANCH="br-small-term-ahtkz61d"

# Read-only target & state classification (0 writes)
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py \
  --inspect \
  --target-env staging \
  --expected-host "$STG_HOST" \
  --expected-database neondb \
  --expected-neon-project "$STG_PROJECT" \
  --expected-neon-branch "$STG_BRANCH" \
  --json \
  --database-url "$NEON_STG_URL"

# State-aware transactional dry-run (unconditional ROLLBACK, 0 live mutations)
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py \
  --dry-run \
  --target-env staging \
  --expected-host "$STG_HOST" \
  --expected-database neondb \
  --expected-neon-project "$STG_PROJECT" \
  --expected-neon-branch "$STG_BRANCH" \
  --batch-size 50 \
  --json \
  --database-url "$NEON_STG_URL"
```

Review `invariants.ok: true`, exact row-by-row SHA-256 digests (`pre_sha256 == post_rollback_sha256` on `unapplied`), `committed: false`, `fault_codes_skipped_unique_collisions`, and `deterministic_be1_lookup.after_forward`.

### Step 3 — Apply / Resume on Staging (Requires Explicit Dual-Latch + Verified Pre-Mutation Backup) — **NOT EXECUTED**

Confirm Neon PITR / staging branch restore point availability in the Neon console (project `divine-heart-77277150`, branch `br-small-term-ahtkz61d`) AND provide `--backup-file` so every affected row is exported and SHA-256 verified before the first write:

```bash
# Runs state-aware dry-run first, atomically writes SHA-256 verified backup JSON (refuses to
# overwrite an existing file on initial apply; on resume/no-op verifies & preserves original
# backup untouched), commits small tables + 50-row idempotent knowledge_entries batches, and
# asserts eligible_total == 0 before succeeding. Safe to re-run with the SAME --backup-file
# path to resume after any mid-flight interruption.
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py \
  --apply \
  --i-understand-live-mutation \
  --target-env staging \
  --expected-host "$STG_HOST" \
  --expected-database neondb \
  --expected-neon-project "$STG_PROJECT" \
  --expected-neon-branch "$STG_BRANCH" \
  --batch-size 50 \
  --backup-file ".planning/backups/stg_be1_relabel_pre_apply_$(date -u +%Y%m%dT%H%M%SZ).json" \
  --json \
  --database-url "$NEON_STG_URL"
```

### Step 4 — Post-Apply No-Op Verification (Staging) — **NOT EXECUTED**

```bash
# State-aware dry-run after apply succeeds as a verified 0-row no-op (forward_noop: true):
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py \
  --dry-run \
  --target-env staging \
  --expected-host "$STG_HOST" \
  --expected-database neondb \
  --expected-neon-project "$STG_PROJECT" \
  --expected-neon-branch "$STG_BRANCH" \
  --batch-size 50 \
  --json \
  --database-url "$NEON_STG_URL"
```

### Step 5 — Explicit Selective Rollback (From Partial or Full Apply, If Ever Needed) — **NOT EXECUTED**

```bash
# First rehearse selective rollback (unconditional ROLLBACK, 0 writes):
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py \
  --rollback-dry-run \
  --target-env staging \
  --expected-host "$STG_HOST" \
  --expected-database neondb \
  --expected-neon-project "$STG_PROJECT" \
  --expected-neon-branch "$STG_BRANCH" \
  --batch-size 50 \
  --json \
  --database-url "$NEON_STG_URL"

# Then execute batched selective rollback restoring exact per-row before-images:
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py \
  --rollback \
  --i-understand-live-mutation \
  --target-env staging \
  --expected-host "$STG_HOST" \
  --expected-database neondb \
  --expected-neon-project "$STG_PROJECT" \
  --expected-neon-branch "$STG_BRANCH" \
  --batch-size 50 \
  --json \
  --database-url "$NEON_STG_URL"
```

*(Production cutover is explicitly forbidden by this staging-scoped runner; any future production migration requires separate owner approval and a dedicated production-hardened runbook.)*
