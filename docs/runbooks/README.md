# MIRA master runbook

**Status:** CURRENT (rebuilt 2026-11-30, Phase 0 consolidation, PR #6279). Owner: Mike.
Maintainer: the CHARLIE coordinator session. Review this page whenever a runbook is added, retired
or moved, and at least once a month.

This page is the one place to start. It does not repeat other documents. For each subject it names
the **authoritative** document and points to the runbook that tells you what to do. If two documents
disagree, the one named here wins. Report the disagreement under "Known conflicts" below.

The full inventory of 128 runbook-like files, each with a proposed disposition, is in
[§11 of the Phase 0 consolidation](../plans/2026-11-30-phase0-consolidation.md#11-runbook-inventory).
**ARCHIVE** there is a *proposal*. Nothing has been moved or deleted.

## How to use this page

- **Planning-first.** Research, architecture, customer outcomes and priorities are foreground
  work, and they are where the founder spends attention. Memory, sync, orchestration, backups and
  monitoring are background work. They run on schedules and must not need the founder unless
  something fails ([§13](../plans/2026-11-30-phase0-consolidation.md#13-background-services-and-gaps)).
- **Read from a current `origin/main`, not from a local checkout.** A stale checkout loads stale
  rules. First run `git fetch origin main` and confirm it succeeded (or compare
  `git rev-parse origin/main` with `git ls-remote origin refs/heads/main`). Then use
  `git show origin/main:<file>` or a fresh worktree at that commit. If the fetch fails, treat the
  ref's freshness as UNKNOWN and say so in any report built on it.
- **GitHub is the source of truth** for claims, decisions and evidence. Live assignments are
  [`DELIVERY.md`](../../DELIVERY.md) and issue
  [#5232](https://github.com/Mikecranesync/MIRA/issues/5232).

## 1. Product direction and strategy

| Question | Authoritative document |
|---|---|
| What are we building and for whom? | [`NORTH_STAR.md`](../../NORTH_STAR.md) |
| What is being delivered now, and by whom? | [`DELIVERY.md`](../../DELIVERY.md) + #5232 |
| What is the current master plan? | `docs/plans/2026-11-30-continuous-improvement-master-plan.md` (draft PR [#6278](https://github.com/Mikecranesync/MIRA/pull/6278); authoritative per Mike 2026-11-30, lands with that PR) |
| How do plans map to acceptance rows? | [`docs/plans/2026-11-27-product-convergence.md`](../plans/2026-11-27-product-convergence.md) |
| Go-to-market | [`STRATEGY.md`](../../STRATEGY.md), [`docs/gtm/decision-register-2026-10-30.md`](../gtm/decision-register-2026-10-30.md) |

## 2. Architecture and decisions

| Question | Authoritative document |
|---|---|
| What runs today (system map)? | [`docs/architecture/CODEBASE_FLOWCHART.md`](../architecture/CODEBASE_FLOWCHART.md). **Its inference layer is stale.** The live provider order is in root [`CLAUDE.md`](../../CLAUDE.md) "Inference" (OpenAI → OpenRouter). |
| Approved target vs current vs historical | [§12 of the Phase 0 consolidation](../plans/2026-11-30-phase0-consolidation.md#12-architecture-current-target-historical) |
| Decisions (ADRs) | [`docs/adr/`](../adr/README.md). The index stops at ADR-0028, and the numbers 0014 and 0037 are each used twice. See §12. |
| Making an architecture change | [`docs/architecture/FACTORYLM_MIRA_ARCHITECTURE_CONVERGENCE.md`](../architecture/FACTORYLM_MIRA_ARCHITECTURE_CONVERGENCE.md), [`REGISTRY.yaml`](../architecture/convergence/REGISTRY.yaml), [`CAPABILITY_CLOSURE.yaml`](../architecture/convergence/CAPABILITY_CLOSURE.yaml) |
| Evidence doctrine | [`docs/architecture/materialized-evidence.md`](../architecture/materialized-evidence.md) |
| UI work | [`docs/architecture/convergence/UNIFIED_UI_CUTOVER.md`](../architecture/convergence/UNIFIED_UI_CUTOVER.md) |
| Environments | [`docs/environments.md`](../environments.md), [`environment-quick-ref.md`](../architecture/environment-quick-ref.md) |

## 3. Research, planning and engineering

| Need | Document |
|---|---|
| The research → plan → execution procedure | [Below](#research--plan--execution-procedure) |
| Claiming, isolating and reviewing work across sessions | [`.claude/rules/multi-session-protocol.md`](../../.claude/rules/multi-session-protocol.md), [`docs/adversarial-review-workflow.md`](../adversarial-review-workflow.md) |
| Labelling evidence (VERIFIED / REPORTED / UNKNOWN) and qualifying a build | [`docs/plans/2026-11-29-qualification-receipts.md`](../plans/2026-11-29-qualification-receipts.md) |
| Unattended / overnight runs | [`wiki/references/overnight-runs.md`](../../wiki/references/overnight-runs.md), [`docs/templates/overnight-PLAN.md`](../templates/overnight-PLAN.md) |
| Specs and design notes | [`docs/superpowers/INDEX.md`](../superpowers/INDEX.md) |
| Where older plans went | [§10 historical planning index](../plans/2026-11-30-phase0-consolidation.md#10-historical-planning-index-sanitized-public) |

## 4. Industrial intelligence and evaluations

| Need | Runbook |
|---|---|
| Run the offline eval suite | [`run-eval-suite.md`](run-eval-suite.md) (its quoted baseline is from 2026-06-07 and stale) · [`tests/eval/README.md`](../../tests/eval/README.md) |
| Mobile journey regression (emulator) | [`tools/mobile-e2e/README.md`](../../tools/mobile-e2e/README.md) |
| Simulated factory benchmark | [`docs/simlab/README.md`](../simlab/README.md) |
| Upload a manual and prove it is citable | [`upload-manual-verify-citable.md`](upload-manual-verify-citable.md) (three script paths moved under `mira-core/scripts/`) |
| Retrieval embedding coverage | [`retrieval-embedding-coverage.md`](retrieval-embedding-coverage.md) |
| OCR lanes | [`ocr-regime.md`](ocr-regime.md) |
| LLM provider canary | [`provider-health-canary.md`](provider-health-canary.md) |
| Drive packs: grade, accept, update | [`../drive-commander/scientific-grading/runbook.md`](../drive-commander/scientific-grading/runbook.md), [`runbook-pr-b-acceptance.md`](../drive-commander/runbook-pr-b-acceptance.md), [`runbook-drive-manual-update-acceptance.md`](../drive-commander/runbook-drive-manual-update-acceptance.md), [`runbook-adding-a-drive-family.md`](../drive-commander/runbook-adding-a-drive-family.md) |
| Live machine data (CV-101 / CV-200) | [`cv101-bench-to-cloud-first-tag-row.md`](cv101-bench-to-cloud-first-tag-row.md), [`machine-memory-preflight-and-observer.md`](machine-memory-preflight-and-observer.md) |
| Evidence pipeline | [`evidence-add-a-producer.md`](evidence-add-a-producer.md), [`evidence-trace-an-item.md`](evidence-trace-an-item.md), [`evidence-verify-the-spine.md`](evidence-verify-the-spine.md) |
| Seed the demo tenant | [`seed-demo-data.md`](seed-demo-data.md) |

## 5. Agent operations and memory

| Need | Document |
|---|---|
| Agent rules (Claude / Codex) | root [`CLAUDE.md`](../../CLAUDE.md), [`.claude/CLAUDE.md`](../../.claude/CLAUDE.md), [`AGENTS.md`](../../AGENTS.md) (its header cascade is stale; the fix is PR [#4761](https://github.com/Mikecranesync/MIRA/pull/4761)) |
| Who orchestrates, who reviews | [`docs/ORCHESTRATOR.md`](../ORCHESTRATOR.md), [`docs/FLEET_ARCHITECTURE.md`](../FLEET_ARCHITECTURE.md) |
| Fleet machine standard | [`docs/agent-standard/FLEET_STANDARD.md`](../agent-standard/FLEET_STANDARD.md) (per-node files under `docs/agent-standard/nodes/` share one template; Alpha is retired) |
| Evidence lifecycle dashboard | [`mission-control.md`](mission-control.md) |
| CHARLIE peer review broker | [`charlie-codex-claude-peer-review.md`](charlie-codex-claude-peer-review.md) |
| Shared memory across nodes | [`wiki/nodes/wiki-sync.md`](../../wiki/nodes/wiki-sync.md) |
| Test and synthetic accounts | [`synthetic-accounts.md`](synthetic-accounts.md) |
| Agent persona day loop | [`tools/crew/runbook.md`](../../tools/crew/runbook.md) |

## 6. Infrastructure and deployment

| Need | Runbook |
|---|---|
| Deploy merged code to production | **Authoritative:** [SDLC v1 §6–§8](../architecture/mira-sdlc-v1.md) (acceptance receipt, production authorization, deployment) and the current `.github/workflows/deploy-vps.yml`. Success means the workflow's deployed-SHA check passed and wrote a production receipt for the approved SHA. An HTTP 200 alone is **not** proof: the previous release can still be serving. [`deploy-to-production.md`](deploy-to-production.md) is **under correction**: its troubleshooting table lists retired dispatch inputs and it treats an HTTP 200 as success. Use it only for background, and check every input against the workflow file. [`2026-09-19-prod-smoke-after-first-ovh-dispatch.md`](2026-09-19-prod-smoke-after-first-ovh-dispatch.md) is scoped to the first OVH dispatch only. |
| Roll back | [`rollback.md`](rollback.md) (replaces `hubv3-rollback.md`). A rollback is a new `deploy-vps.yml` dispatch of an earlier approved SHA, held to the same receipt and deployed-SHA check. |
| Migrations | [`apply-migrations.md`](apply-migrations.md), [`migration-apply-and-drift.md`](migration-apply-and-drift.md) |
| Merge a PR safely | **Authoritative:** [SDLC v1 §4.3](../architecture/mira-sdlc-v1.md#43-independent-exact-head-codex-review--authoritative-where-required). [`merge-prs.md`](merge-prs.md) for mechanics, but always pin the head: `gh pr merge <n> --squash --match-head-commit <reviewed-sha>`. |
| Staging | [`staging-vps.md`](staging-vps.md), [`staging-twin-review.md`](staging-twin-review.md) |
| VPS health / hang / 502 | [`vps-health-check.md`](vps-health-check.md), [`vps-hang-recovery.md`](vps-hang-recovery.md), [`fix-hub-502.md`](fix-hub-502.md), [`fix-hub-container-removed.md`](fix-hub-container-removed.md). Any recovery that redeploys goes through `deploy-vps.yml` with its current inputs (see the deploy row). |
| Trace a bad technician answer | [`turn-flight-recorder.md`](turn-flight-recorder.md) |
| Ignition | [`provision-ignition-hmac.md`](provision-ignition-hmac.md), [`activate-ignition-ask-mira.md`](activate-ignition-ask-mira.md), [`reset-ignition-trial.md`](reset-ignition-trial.md) |
| Mobile release / OTA | [`../release/android/README.md`](../release/android/README.md), [`ota-updates-host-cutover.md`](ota-updates-host-cutover.md) |
| Versioning | [`docs/versioning.md`](../versioning.md) |
| Slack production bot | [`slack-production-system-map.md`](slack-production-system-map.md), [`slack-recovery-rollback.md`](slack-recovery-rollback.md) |

## Research → plan → execution procedure

One loop. Every step leaves its record on GitHub.

1. **Research (foreground).** Start from a customer outcome in `NORTH_STAR.md` or the master
   plan. Check what already exists first: the reuse register (Phase 0 §5), the committed tree at a
   verified-current `origin/main` (`git ls-tree -r --name-only origin/main -- <dir>`; `git ls-files`
   reads the index, not a revision), and merged PRs. Write findings to a doc or issue with evidence labels
   (VERIFIED / REPORTED / UNKNOWN). Paid inference is used only to validate an artifact, with a
   declared budget ([zero-token rule](../../.claude/rules/zero-token-architecture.md)).
2. **Plan (foreground, founder decides).** State the outcome, what is reused, the scope fence,
   the evidence that will prove it, and the stop condition. Link it from `DELIVERY.md` or a
   #6278 mission. Decisions the founder must make are written as two options with a
   recommendation. No new plan hierarchy: a plan either crosswalks into the convergence rows or
   it is not a plan.
3. **Claim.** Post a durable claim (an issue, a draft PR, or a `[WORK-CLAIM]`), then re-read
   the claim namespace to settle races (multi-session protocol §2).
4. **Execute.** Work in an isolated worktree at a freshly fetched `origin/main`. Commit small verified slices,
   and run the local gates before every push.
5. **Review.** A non-author reviews the exact head SHA **and** the exact PR body
   ([SDLC v1 §4.3](../architecture/mira-sdlc-v1.md#43-independent-exact-head-codex-review--authoritative-where-required)).
   CI must be green on that same head. A new commit **or a PR-body edit** makes an earlier verdict
   stale and needs a fresh one. Three rounds is the autonomous cap; after it, the documented
   CONVERGED and owner-authorized escalation paths apply. At merge, pin the reviewed head with
   `--match-head-commit <sha>` so a head that moved after verification is refused.
6. **Ship (founder approval).** Merging, deploying, spending money and running migrations each
   need Mike's yes. A capability is done only when it is connected, tested, enabled and proven
   on the deployed app (Mission Control: IMPLEMENTED → TESTED → REVIEWED → DEPLOYED →
   FIELD-VERIFIED).
7. **Learn.** Record the outcome and anything left unfixed (a hazard ledger) on the PR or
   issue, then update the plan. Background jobs carry the routine follow-up (§13).

## Runbook standard (new and updated runbooks)

```
# <Title>
Owner: <person or session role> · Last verified: YYYY-MM-DD (<build/sha or environment>)
Status: CURRENT | DRAFT | HISTORICAL (superseded by <link>)

## When to use
## Prerequisites
## Steps (exact commands)
## Verify (expected output; what counts as pass)
## What can go wrong / rollback / recovery
## Related
```

- **Versioning:** git history is the version. Bump `Last verified` only after actually running
  the steps.
- **Retiring a runbook:** set `Status: HISTORICAL`, link the replacement, and move the file to
  `docs/archive/` in a reviewed PR. Never delete unique content.
- **One subject, one runbook.** Before you write one, search this page and the §11 inventory.

## Known conflicts (tracked, not resolved here)

- Root `ARCHITECTURE.md` and `docs/ARCHITECTURE.md` are byte-identical. Their surface list
  disagrees with `CODEBASE_FLOWCHART.md`.
- `CODEBASE_FLOWCHART.md` and `2026-04-11-inference-router-deploy.md` describe a retired
  provider cascade.
- `docs/architecture/README.md` still indexes the 2026-03-23 `SYSTEM_OVERVIEW.md` as current.
- `staging-environment.md` (older topology) vs `staging-vps.md` (current).
- Four HubV3 acceptance runbooks cite a PRD path that does not exist on `main`.
- `deploy-to-production.md` lists retired `deploy-vps.yml` inputs and treats an HTTP 200 as a
  successful deploy. SDLC v1 §6–§8 and the workflow file win until it is corrected.
- `merge-prs.md` shows merge commands without `--match-head-commit`. SDLC v1 §4.3 wins.
- Full list with dispositions: Phase 0 §3, §11 and §12.
