# MIRA Quality Score — Baseline Snapshot

> Updated: 2026-12-21 (refreshed from 2026-04-17 baseline during Week 2 cleanup)  
> Audit method: verified repo telemetry + YAML workflow parse + CI inspection (`origin/main` @ `a06472d56`)

## Current Repository & CI Baseline (2026-12-21)

| Metric | Current Value | Notes |
|---|---:|---|
| Active CI required checks (`main`) | **4** | `CI Gate`, `staging-gate`, `Hub E2E (command-center + onboarding)`, `Shared UI contract (bun 1.4.0)` |
| PR-triggered workflows | **17** | Cut from 25 in Wave 1C (`PR #6613`, 8 shifted off PRs). Exceptions: `r2-signal-floor.yml` is manual-only (`workflow_dispatch` with `pr_number`), `cheap-review-check.yml` is `issue_comment`-only, `stranger-walk.yml` was already nightly + manual |
| Open PRs | **147** | Cut from 438 in Wave 1B (`291` >30d stale closed with branches kept) |
| Remote branches | **1,131** | Cut from 2,457 at execution in Wave 1D (`1,326 / 1,326` confirmed-merged pruned, `0` failed; prior-day audit was `2,491` before `34` branches cleared via merged PRs) |
| Committed media evicted | **~318 MB** | 1,500 historical files archived at `archive/media-diet-2026-12` (`#6609`, `#6612`) |
| `AGENTS.md` size | **121 lines** | Brought back to ~120-line target (`#6610`, `#6611`); canonical rules in `.claude/rules/` |
| Capability Closure Registry | **21 / 21 complete** | Verified via `python3 tools/capability_closure.py` |

## Harness Maturity

| Layer | Tool | Status | Target |
|---|---|---|---|
| Linting | ruff (check + format) + actionlint | ✅ CI-enforced | Maintain |
| SAST | semgrep + bandit | ✅ CI-enforced | Maintain |
| Secrets scanning | gitleaks | ✅ CI + pre-commit hook | Maintain |
| Type checking | pyright + TypeScript `tsc --noEmit` | ✅ CI-enforced | Ratchet warnings → errors |
| Architecture & Lifecycle | `tests/test_architecture.py` + `tests/test_modules_manifest.py` + `ui-lifecycle-guard` | ✅ CI-enforced | Maintain |
| Capability Closure | `tools/capability_closure.py` | ✅ CI-enforced (21/21) | Maintain |
| Shared UI & Mobile | Vitest (`mira-mobile` 980+ tests) + `factorylm-ui-lab` contract | ✅ CI-enforced | Maintain |
| Security & Eval Gates | Beta Gate + Staging Gate + Nightly Evals (`deepeval`, `eval-replay`, `stranger-walk`) | ✅ Active | Unify Python/TS RAG seam (Week 3) |

## Active Refactoring Priorities (Post-Week 1)
1. **Week 2 (In Progress):** Archive dead/superseded modules (`mira-sidecar`, `mira-scan-monday`, `mira-bots/reddit`), retire billing-dead Together/Groq LLM cascade callers, and archive historical eval logs.
2. **Week 3 (Highest Leverage):** Split God files (`mira-bots/shared/engine.py` 8,606 LOC; `mira-hub/.../chat/route.ts` 7,355 LOC) and unify duplicate TypeScript RAG (`manual-rag.ts` 3,818 LOC) behind one Maintenance Intelligence seam.
3. **Week 4:** Complete Unified UI cutover and retire legacy screens + lifecycle guard overhead.
