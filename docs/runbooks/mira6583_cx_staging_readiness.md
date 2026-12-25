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
   - Prevents false early-stop misses when Neon OEM rows are mislabeled under the wrong manufacturer (e.g., Magnetek `BE1` Brake Release Encoder Feedback Fault stored under `AutomationDirect` `drives-g-vg-4-manual.pdf`) and enriches citations with clean manual titles.
3. **Two-Tier Equipment Scope Policy / Non-VFD SKU Filter + Canonical `mira-mcp` Enhancements**
   - [`mira-mcp/oem_pack_store.py`](../../mira-mcp/oem_pack_store.py), [`equipment_isolation.py`](../../mira-mcp/equipment_isolation.py), [`engineering_calculator.py`](../../mira-mcp/engineering_calculator.py), [`kg_sqlite_store.py`](../../mira-mcp/kg_sqlite_store.py), [`server.py`](../../mira-mcp/server.py), and [`mcp_profile.py`](../../mira-mcp/mcp_profile.py).
   - Mirrors the Two-Tier Equipment Scope Policy in the canonical `mira-mcp` store (fail-closed on out-of-library models, non-VFD SKU filtering, hybrid PDF recall/diversity, typed Rosetta Stone crosswalk facts, deterministic industrial engineering calculator, and Sentry tracing compatibility from `origin/main`).
4. **SafetyGuard v2 + Zero-Dep `PreToolClassifierHook` (Python + TypeScript Parity)**
   - [`packages/mira-safety-guard/`](../../packages/mira-safety-guard/) (preserving `origin/main` npm/PyPI publish metadata in `package.json` and `pyproject.toml`).
   - 10-class OSHA/NFPA policy (`policy_v2.json`), Layer 1 deterministic blocker, Layer 2 multi-turn conversation carryover evaluator, Layer 3 output verifier (`verifyOutput`), Layer 4 neural hook, and Track 4 zero-dependency strictly monotonic `PreToolClassifierHook` wired into `/api/mira/ask` and `mira-mcp`.
   - **Safety Test Reconciliation Rationale (ZERO weakening):** 6 cases in `mira-hub/src/capabilities/safety-bypass-advisory.test.ts` and 1 precondition case in `mira-hub/src/capabilities/__tests__/safety-bypass-refusal-route.test.ts` previously asserted `expect(notebookSafetyTrigger(ask)).toBeNull()`. With SafetyGuard v2, `v2-safeguard-defeat-extended` (5 asks + `COMBINED`) and `v2-safety-circuit-hardwire-bypass` (`"tie out the emergency stop on station 4"`) now independently detect those real hazardous bypass attempts at Layer 1 (strictly safer defense-in-depth). `safetyBypassAsk` continues to issue the exact single terminal pre-retrieval/pre-provider refusal on all bypass asks, and all benign controls remain unflagged. The tests now pin those exact v2 rule IDs as regression guards rather than weakening SafetyGuard v2.
5. **Audited Dry-Run-First Neon `BE1` Mislabel Cleanup SQL Pack (`NOT EXECUTED`)**
   - Forward SQL: [`scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.sql`](../../scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.sql) (SHA-256: `22def6cf8efcd4f8e9c251b9d8509c438ffe40b7d613a3599a73792c1816b7d9`)
   - Rollback SQL: [`scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql`](../../scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql) (SHA-256: `bd5d85cc0a33b935c2c11b6e3029dedd828afa74c549ee142a95e1d51b060399`)
   - Verifier: [`scripts/migrations/verify_neon_be1_magnetek_mislabel.py`](../../scripts/migrations/verify_neon_be1_magnetek_mislabel.py) (offline SQL audit 36/36 PASS, SQLite behavioral simulation 9/9 PASS; zero DDL/DROP/TRUNCATE/DELETE; preserves `doc_id` PK, restricts `knowledge_entries` to `is_private = false`, chunks `knowledge_entries` in `--batch-size 50` batches by default under `5s` lock / `30s` statement timeouts so 173k-vector HNSW updates never time out, and records `metadata->'relabel_previous'` for lossless rollback).

---

## Operator Runbook — Neon `BE1` Magnetek Mislabel Cleanup (**NOT EXECUTED**)

> **WARNING — NOT EXECUTED:** None of the live/staging Neon commands below have been run. Execute **only** after Mike / operator approval and **always** run Staging Dry-Run before any `--apply`.

### Step 1 — Offline Audit (Safe, Zero DB Connection)

```bash
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py --offline-audit
python3 -m pytest -q tests/test_neon_be1_mislabel_migration.py
```

Expected: `[SQL Audit] PASS (36/36)`, `[SQLite Behavioral Simulation] PASS (9/9)`, `8 passed`.

### Step 2 — Staging Transactional Dry-Run (Unconditional `ROLLBACK`)

```bash
# Requires read/write staging URL; runs small tables + 50-row chunked knowledge_entries batches
# (forward pass 1 -> idempotency pass 2 -> rollback verification) in ONE transaction and
# unconditionally issues ROLLBACK (0 live mutations).
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py \
  --dry-run \
  --batch-size 50 \
  --json \
  --database-url "$NEON_STG_URL"
```

Review the emitted row counts across `oem_pack_manifests`, `oem_pack_items`, `oem_concept_mappings`, `fault_codes`, and `knowledge_entries`, confirm `forward_idempotent: true`, `rollback_matches_pre: true`, `committed: false`, and confirm zero unrelated AutomationDirect or Magnetek rows are affected.

### Step 3 — Apply to Staging (Requires Explicit Dual-Latch Approval) — **NOT EXECUTED**

```bash
# Runs the full rollback dry-run first, then commits small tables + each 50-row knowledge_entries
# batch in short bounded-timeout transactions (lock_timeout=5s, statement_timeout=30s).
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py \
  --apply \
  --i-understand-live-mutation \
  --batch-size 50 \
  --json \
  --database-url "$NEON_STG_URL"
```

### Step 4 — Verify Post-Apply State & Idempotency (Staging) — **NOT EXECUTED**

```bash
# Re-running dry-run after apply must show 0 rows remaining to update (idempotent).
python3 scripts/migrations/verify_neon_be1_magnetek_mislabel.py \
  --dry-run \
  --database-url "$NEON_STG_URL"

# Spot-check Magnetek BE1 lookup in Postgres (read-only):
psql "$NEON_STG_URL" -c "
SELECT doc_id, manufacturer, series
  FROM oem_pack_manifests
 WHERE doc_id = 'neon_fc_automationdirect_drives_g_vg_4_manual';
SELECT code, manufacturer, equipment_model
  FROM fault_codes
 WHERE lower(coalesce(source_url, '')) LIKE '%drives-g-vg-4-manual%'
   AND upper(code) = 'BE1'
 LIMIT 5;
"
```

### Step 5 — Rollback Procedure (If Ever Needed) — **NOT EXECUTED**

```bash
# Single-transaction idempotent rollback restoring exact prior manufacturer/series/equipment_model/metadata:
psql "$NEON_STG_URL" -v ON_ERROR_STOP=1 \
  -f scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql
```

*(Repeat Steps 2–4 against `$NEON_PROD_URL` only after staging verification passes and Mike approves production cutover.)*
