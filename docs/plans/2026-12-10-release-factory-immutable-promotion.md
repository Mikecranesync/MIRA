# Release Factory Upgrade Plan — Immutable Promotion, Automated RC Gate & Auto-Rollback

**Status:** Saved blueprint (Draft PR for `train:v3.483` — per Mike's decision on 2026-12-10 to ship Bundle 1 `v3.482.0` first via #6492 and build these engineering upgrades next)
**Train label:** `train:v3.483`
**External Cost:** $0 (builds exclusively on GitHub Actions, GHCR repo packages, and existing Staging/Production VPS workflows; 100% compliant with PRD §4 Hard Constraints)
**Builds On (Existing Repo Machinery — Reuse, Don't Replace):**
- `.github/workflows/deploy-staging.yml` (Staging VPS deploy + `#3930` isolation safeguards)
- `.github/workflows/deploy-vps.yml` (Exact-source production deploy `#3919`, `approved_rc_sha`, `#5194` image identity check)
- `.github/workflows/staging-vv-acceptance.yml` (Web + Mobile + Tablet V&V acceptance `#6332`)
- `.github/workflows/stranger-walk.yml` (Stranger Walk E2E, repaired by #6487)
- `.github/workflows/migration-verify.yml` (Neon staging migration apply + `tools/verify_phase0_deploy.py`)
- `.github/workflows/version-tag.yml` & `tools/release/next_version.py` (Tag-derived versioning + `rollback/` checkpoints)
- `tools/staging_receipt.py`, `tools/acceptance_receipt.py`, `tools/rollback_candidates.py`
- `docs/architecture/mira-sdlc-v1.md` & `docs/runbooks/rollback.md`

---

## 1. Why This Upgrade Exists (Before → After)

MIRA already has strong per-PR checks and exact-SHA source binding (`#3919`), but eight release-engineering gaps remain between Staging and Production:

| # | Principle | **Before (Current State on `origin/main`)** | **After (Target State in `v3.483.0` → `v3.484.0`)** |
|---|---|---|---|
| **1** | **Scheduled Release Trains** | `version-tag.yml` stamps a new `v3.481.Z` tag on every single PR merge; deploys happen on ad-hoc patch SHAs. | Scheduled minor trains (`v3.482.0`, `v3.483.0`, `v3.484.0`) cut a frozen RC (`v3.48X.0-rc.1`) with a manifest (`docs/releases/v3.48X.0-manifest.md`). Patch tags (`v3.48X.1`) reserved for emergency hotfixes. |
| **2** | **Build Once, Promote Exact Bytes** | Both `deploy-staging.yml` and `deploy-vps.yml` run `docker compose build --no-cache --pull` **from source on each VPS** — Staging and Production are not guaranteed identical compiled binaries (upstream OS/npm/pip drift can break prod after staging passed). | Build container images **once** in CI on RC cut, publish to **GHCR** pinned by immutable `sha256:` digest, deploy that exact digest to Staging, and promote **those exact bytes** to Production. |
| **3** | **Bounded WIP & PR Size Budget** | ~400 open PRs cause recurring `DIRTY` rebases and mega-diffs (e.g., `#6363` at +16,902 lines) that hide regressions from reviewers. | Mandatory train labels (`train:v3.482`/`483`/`484`), max 2 active PRs per lane, auto-close superseded drafts, enforce SDLC §1.5 14-day idle sweep, and flag PRs >1,500 lines for fixture/logic split before review. |
| **4** | **Decouple Deployment from Release (Feature Flags)** | Risky capabilities (`#6353` live machine memory, `#6476` OEM fallback) either stall the train or turn on immediately for all users on deploy. | Ship code **OFF by default** behind capability flags tracked in the closure registry (`finish-capability`), soak in Staging/internal tenants first, then enable without redeploying. |
| **5** | **Expand-and-Contract DB Migrations** | `migration-verify.yml` checks SQL syntax and staging drift, but does not block destructive statements (`DROP COLUMN`, `DROP TABLE`, `RENAME`, incompatible `ALTER TYPE`) that break instant rollback. | Add `tools/ci/check_expand_only_migration.py` to `migration-verify.yml` enforcing strictly additive migrations on release trains so the previous release (`v3.482.0`) still runs cleanly if Production rolls back. Destructive drops happen only in a later train with explicit `-- expand-contract: contract-phase` annotation. |
| **6** | **Automated RC Readiness & Soak Gate** | Staging V&V (`staging-vv-acceptance.yml`), Stranger Walk (`stranger-walk.yml`), and receipt checks run separately; soak window is informal. | One machine-checked permissive chain (`release-gate.yml` / extended `deploy-vps.yml` preflight): (a) Staging live digest == RC digest, (b) `staging-vv-acceptance` + `stranger-walk` green on exact digest, (c) zero new 5xx/fatal errors over minimum soak window (2h minor train / 30m hotfix), (d) rollback digest verified present in GHCR. |
| **7** | **Post-Deploy Auto-Rollback Watchdog** | Rollback uses `docs/runbooks/rollback.md` and manual re-dispatch after a human notices or runs SAT. | Wire post-prod SAT + webhook alert (`#6466`) plus a 10-minute post-deploy health/5xx watchdog in `deploy-vps.yml` that **automatically rolls back** to the prior pinned GHCR digest from `tools/rollback_candidates.py` on threshold breach. |
| **8** | **DORA Release Scorecard** | Per-PR pass/fail exists, but no train-level measurement of velocity vs stability. | `tools/release/scorecard.py` emits a compact markdown fragment per `v3.48X.0` tag: Deployment Frequency, Lead Time (merge→prod), Change Failure Rate (staging catches vs prod escapes), MTTR, and Open WIP count. |

---

## 2. Target Promotion Pipeline

```mermaid
flowchart LR
    A["Train-Labeled PRs\n(CI + Adversarial Review GREEN)"] --> B["main Trunk\n(Expand-Only DB Check Pass)"]
    B --> C["RC Cut\nTag v3.48X.0-rc.1 + Release Manifest"]
    C --> D["Build Once (GitHub Actions)\nPush Immutable SHA256 Digests to GHCR"]
    D --> E["deploy-staging.yml\nPull Exact RC Digest (No VPS Build)"]
    E --> F["Automated Staging Gate\nV&V + Stranger Walk + Soak Window"]
    F -->|"PASS (Exact Digest Match)"| G["Owner GO\ndeploy-vps.yml Promotes Exact Digest"]
    F -->|"FAIL"| H["Fix Forward on main\nCut v3.48X.0-rc.2"]
    G --> I["10-Min Post-Deploy Watchdog\n+ SAT Webhook (#6466)\nAuto-Rollback on 5xx/Health Breach"]
    I --> J["Tag Final v3.48X.0\nEmit DORA Scorecard"]
```

---

## 3. Phased Implementation Slices

Implement as two focused PRs (or replace this Draft PR with Slice 1 once Bundle 1 `v3.482.0` ships):

### Slice 1 (Phase B — Before Cutting `v3.483.0-rc.1`)

1. **Expand-Only Migration Gate (`tools/ci/check_expand_only_migration.py` + `.github/workflows/migration-verify.yml`)**
   - Scan newly added or modified `mira-hub/db/migrations/*.sql` files in the PR diff.
   - Fail on destructive DDL (`DROP TABLE`, `DROP COLUMN`, `ALTER TABLE ... RENAME`, `ALTER COLUMN ... TYPE`, `TRUNCATE`) unless an explicit `-- expand-contract: contract-phase #<issue>` line is present.
   - Add unit tests under `tests/ci/test_expand_only_migration.py`.
   - **Priority:** Land before `#6476` (Migration 121) merges into `train:v3.483`.

2. **Build-Once Immutable GHCR Workflow (`.github/workflows/build-rc-images.yml`)**
   - Triggered only by `workflow_dispatch` on protected `main`, with an exact merged `approved_rc_sha` and an optional RC identity tag that must point to that SHA.
   - Builds the production/staging service images once with Docker Buildx, pushes to `ghcr.io/mikecranesync/mira/<service>`, and emits a digest manifest artifact (`rc-digests-<rc-identity>.json`) mapping each service → `ghcr.io/...@sha256:...`.
   - Keep the workflow revision's release tools separate from the requested source checkout, so historical source SHAs can be built without depending on release tooling existing in that source commit.
   - GHCR writes require `GHCR_PUBLISHER_USERNAME` and `GHCR_PUBLISHER_TOKEN` production-environment secrets. The production environment must have an explicit main-only deployment branch policy with administrator bypass disabled. The repository `GITHUB_TOKEN` stays read-only; package Actions access must grant the repository read access only and grant write access to the dedicated publisher identity. Provision and verify those package/secret settings before the first dispatch.
   - Preserves `#5194` digest-pinned image identity verification and existing Trivy CVE scan discipline (`#6321`).

3. **Digest-Pinned Promotion in `deploy-staging.yml` and `deploy-vps.yml`**
   - Reuse a published service digest for the same RC identity on retries; intentional rebuilds require a new `vX.Y.Z-rc.N` identity. Add an immutable-digest deploy path (pulling pinned `sha256:` digests from `rc-digests-<rc-identity>.json` via compose override) while keeping every `#3919` / `#3930` safeguard intact:
     - Production deploy resolution selects stable `vX.Y.Z` tags only, using the workflow's trusted resolver even for a historical source SHA; the remote verification rechecks the exact authorized stable tag against that SHA.
     - `approved_rc_sha == checked-out == built-digest-source == deployed == runtime /api/health gitSha`
     - Staging compose isolation (`#3930` safeguards 1–5) unchanged
     - `tools/staging_receipt.py` & `tools/acceptance_receipt.py` extended to record and verify the exact GHCR image digests alongside `approved_rc_sha`
   - Keep a documented fallback flag (`build_from_source=true`, default `false` once proven) during the first train cutover so Staging/Prod can never be stranded by a GHCR outage.

4. **Automated RC Readiness & Soak Gate**
   - Extend `tools/staging_receipt.py` / `deploy-vps.yml` preflight to require:
     - Passing `staging-vv-acceptance.yml` + `stranger-walk.yml` on the exact `approved_rc_sha` + digest manifest
     - Configurable soak check (`min_soak_minutes`, default `120` for minor trains, `30` for hotfix tags; owner emergency override input logged loudly to job summary)

### Slice 2 (Phase C — For `v3.483.0` → `v3.484.0`)

5. **10-Minute Post-Deploy Watchdog & Auto-Rollback (`.github/workflows/deploy-vps.yml`)**
   - After Production containers pass initial startup health checks, poll `/api/health/` + `/api/version` + Nginx/Hub 5xx counters every 60s for 10 minutes.
   - If health fails twice consecutively or 5xx rate breaches threshold: automatically re-deploy the prior pinned GHCR digest from `tools/rollback_candidates.py` and fire the `#6466` webhook alert with exact failure logs and restored digest.

6. **Train-Aware Tagging & DORA Scorecard (`tools/release/next_version.py`, `tools/release/scorecard.py`)**
   - Keep `version-tag.yml` conflict-free (zero edits to `VERSION` or `CHANGELOG.md` in PRs).
   - Add `tools/release/scorecard.py` emitting a dated fragment in `docs/releases/scorecards/v3.48X.0.md` capturing: PRs shipped, median merge→prod lead time, staging catches vs prod escapes, rollback count/MTTR, and open PR WIP count.

---

## 4. Verification Proof Required Before Merging Implementation

1. **Local & CI tests:** `ruff format --check . && ruff check . && pytest -q` green on full suite (including new `tests/ci/test_expand_only_migration.py` and `tests/test_release_scorecard.py`); verify every imported package is installed in the CI runner.
2. **Staging dry-run proof:** Cut a test RC, verify `build-rc-images.yml` publishes GHCR digests, deploy to Staging via `deploy-staging.yml` with **zero** on-VPS `docker compose build`, and verify `/api/health/` + `docker inspect` Image Digest match `rc-digests-<rc-identity>.json` byte-for-byte.
3. **Rollback drill proof:** Trigger the watchdog failure condition in Staging (never untested in Production) and verify automatic reversion to the previous pinned digest within <3 minutes.
4. **Hazard ledger:** Confirm no Staging/Prod compose ports, networks, Neon DB targets, or `#3919` / `#3930` isolation invariants were weakened.
