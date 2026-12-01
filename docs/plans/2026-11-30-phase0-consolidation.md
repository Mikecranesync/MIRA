# Phase 0 — consolidation, architecture recovery and cleanup findings

Status: **PROPOSED, awaiting independent review.** Prepared 2026-11-30 by CHARLIE Claude (coordinator
session) against `main` `1335daa91d5f682acd193e187606ead88997037f`. Read-only discovery plus this one
documentation PR; nothing in the repository was deleted, merged, deployed or migrated. Host cleanup on
CHARLIE ran only after Mike's approval (§6).

**Operating model (added 2026-11-30, same PR).** Mike's "planning-first" mission extends Phase 0
rather than starting a parallel initiative. It adds the rebuilt master runbook
[`docs/runbooks/README.md`](../runbooks/README.md) (one entry point; six sections; the
research → plan → execution procedure; a runbook template), and §11–§15 below: the runbook inventory,
the current/target/historical architecture split, background services and gaps, a founder planning
view built from existing tools, and a prioritized reuse backlog. Dispositions are **proposals**.
Nothing is archived or moved by them.

Companion: the Continuous Improvement Master Plan and its Phase 1 crosswalk are in draft
[#6278](https://github.com/Mikecranesync/MIRA/pull/6278). They were drafted before this Phase 0 pass
and are left unedited so that review stays valid; §7 lists the Phase 0 findings that affect them.
Live assignment and status stay in [#5232](https://github.com/Mikecranesync/MIRA/issues/5232). The
existing convergence records ([product convergence](2026-11-27-product-convergence.md),
[inventory](2026-11-27-product-convergence-inventory.md),
[REGISTRY](../architecture/convergence/REGISTRY.yaml),
[CAPABILITY_CLOSURE](../architecture/convergence/CAPABILITY_CLOSURE.yaml)) remain canonical. This
document adds only what they lack. It adds no registry, queue, label or framework.

Labels: **VERIFIED** (checked this session with a reproducible command), **REPORTED** (from an existing
record, not re-checked), **INVESTIGATE** (unresolved). Dispositions: KEEP, RECOVER, CONSOLIDATE, ARCHIVE,
DEFER, REMOVE, INVESTIGATE.

## 1. Scope inspected and exclusions

Inspected on `origin/main`: root planning files; `docs/plans` (90 files), `docs/prd` (24), `PRDS` (4),
`docs/specs` (87), `docs/adr` (42), `docs/legacy` (16), `docs/archive` (14), `docs/superpowers/plans` (40),
handoffs (~17), `docs/discovery` (40), `docs/architecture` (123); agent instruction files (AGENTS.md,
CLAUDE.md, `.claude/CLAUDE.md`, `.claude/rules/*`, skills); top-level modules; `.github/workflows` (72,
22 scheduled); migration directories; open and recently closed PRs. On CHARLIE: disk usage, worktrees,
stashes, the shared checkout, and Colima.

Excluded: `docs/eval*` raw run artifacts (~356 files, results rather than plans); wiki pages beyond their
index; per-workflow `run:` target checks beyond a spot check; the separate `factorylm` repository;
Codex-owned worktrees (inventoried, not inspected); personal application data.

## 2. Read-first chain (what an agent should load, in order)

`NORTH_STAR.md` → `DELIVERY.md` → `docs/ORCHESTRATOR.md` → `docs/FLEET_ARCHITECTURE.md` →
[product convergence](2026-11-27-product-convergence.md) + [qualification and receipts](2026-11-29-qualification-receipts.md)
→ root `CLAUDE.md` + `.claude/CLAUDE.md` + `.claude/rules/*` → (when adopted) the #6278 master plan.
AGENTS.md routes agents to DELIVERY.md and #5232 (VERIFIED).

## 3. Contradictions in active instructions

| ID | Contradiction (VERIFIED by `git show origin/main:<file>`) | Disposition | Owner |
|---|---|---|---|
| C1 | AGENTS.md header says "v3.4.0, Updated 2026-04-17" and an inference cascade of "Gemini → Groq → Cerebras → Codex". Root CLAUDE.md says the version comes from git tags and the live cascade is "OpenAI → OpenRouter … no Anthropic". | **RECOVER** draft [#4761](https://github.com/Mikecranesync/MIRA/pull/4761) ("bring AGENTS.md header in line with CLAUDE.md", open since 2026-10-25). It needs a rebase and an independent review; do not write a second fix. | existing #4761 author; reviewer via orchestrator |
| C2 | AGENTS.md Hard Constraint 2 permits "Anthropic … API" cloud use. CLAUDE.md says "No Anthropic in the diagnostic cascade." | Same vehicle as C1 (#4761). An agent reading only AGENTS.md could break a current constraint. | as C1 |
| C3 | CLAUDE.md calls `docs/THEORY_OF_OPERATIONS.md` "PRIMARY … read first". Its last commit is 2026-05-15, before all convergence and qualification work. | INVESTIGATE: refresh or re-label. Not a cleanup edit. | Mike |
| C4 | Three files each read as "the PRD": `PRDS/mira_factorylm_prd_v2.md`, root `mira_prd_v2.md`, `docs/prd/2026-09-30-manual-first-unified-prd.md`. None is marked canonical. | INVESTIGATE, then ARCHIVE the superseded ones with a pointer. | Mike |
| C5 | CLAUDE.md names `docs/plans/2026-06-01-mira-master-architecture-plan.md` "PRIMARY FOCUS … every session must align". That file's own header says "Status: DRAFT — planning only". #6278 proposes another master plan, and root `PLAN.md` (2026-11-09) is a third "plan". | **DECIDED (Mike, 2026-11-30): A.** The #6278 Continuous Improvement Master Plan is authoritative. #6278 updates the CLAUDE.md line, marks the June plan SUPERSEDED, and carries its unfinished requirements forward (#6278 Phase 1 doc §9). `PLAN.md` is a per-branch scope-lock template, not a plan, so nothing is carried from it. | done in #6278 |
| C7 | `.claude/CLAUDE.md` (line 105) says MIRA writes `kg_entities`/`kg_relationships` per `docs/migrations/004_kg_entities.sql` and `005_…`. That file's header says "PLANNED — do not run". The live tables come from `mira-hub/db/migrations/001_knowledge_graph.sql`. | CONSOLIDATE: repoint the reference in a small reviewed docs PR (no schema change). | orchestrator assigns |
| C6 | The shared CHARLIE checkout `~/MIRA` sits on `fix/v3-composer-affordances` at `4306e091b` (2026-10-18), **729 commits behind main**. Sessions started there load stale CLAUDE.md, AGENTS.md and `.claude/CLAUDE.md`, and DELIVERY.md is absent there. | Host action, not a repository change: see §6. | Mike |

## 4. Architecture map: current modules (dates = last commit on main)

Live, on the journey path: `mira-hub` (Command Center, notebook chat, Neon migrations, 2026-11-30),
`mira-bots` (Supervisor engine, adapters, `ask_api` nameplate/manual discovery, 2026-11-25), `mira-crawler`
(OEM ingest, KG writer, 2026-11-26), `mira-core` (ingest API, 2026-10-28), `mira-mcp`, `mira-web`,
`mira-mobile` (2026-11-29), `mira-cmms` (Atlas outbox), `mira-relay` (SaaS only), `mira-bridge`.
Tested but not deployed: `mira-connectors`, `mira-connect` (deferred), `mira-contextualizer`.
Bench/experimental by design: `mira-fault-sim`, `mira-fault-detective`, `mira-machine-logic-graph`.
Canonical simulation: `simlab`. (Source: module last-commit dates VERIFIED; live/dormant status is
REPORTED from compose/workflow references and [DUPLICATE_CAPABILITIES](../architecture/convergence/DUPLICATE_CAPABILITIES.md),
dated 2026-08-15. Re-verify before acting.)

| Item | Finding | Disposition |
|---|---|---|
| `mira-sidecar/` | Removed from production compose 2026-05-20; directory remains. Root CLAUDE.md says deletion is tracked separately (convergence Gate 11). | DEFER to that track |
| `mira-scan-monday`, `mira-trend-viewer`, `mira-ignition-exchange` | Last commits 2026-08-12, 06-16 and 05-05; one or two YAML references each (`git grep`). | INVESTIGATE before any ARCHIVE |
| `docs/migrations/` | Planning SQL, not an applied series. `004_kg_entities.sql` says "PLANNED — do not run"; two files share `003_`. | CONSOLIDATE: relabel as design notes (separate PR) |
| `mira-hub/db/migrations/026_*` (two files) | Duplicate prefix. `.claude/rules/mira-hub-migrations.md` §7: duplicate prefixes are cosmetic and renaming an applied migration is dangerous. | KEEP; do not renumber |
| `.github/workflows` | 72 files, 22 scheduled. The #1876 daily scorecard fails on DNS (REPORTED), and `release_gate.py` has an open false-green risk (#4340). | KEEP; repair via the #6278 backlog |
| Knowledge graph | Canonical `kg_entities`/`kg_relationships` (`mira-hub/db/migrations/001_knowledge_graph.sql`, ADR-0017 statuses); PLC tags in `tag_entities`; SHACL ontology in `ontology/`. These are three separate systems, by design. | KEEP |

## 5. Reuse register (unmerged work), states checked 2026-11-30 with `gh`

| Item | Source | State | Journey step | Disposition |
|---|---|---|---|---|
| AGENTS.md header fix | [#4761](https://github.com/Mikecranesync/MIRA/pull/4761) | open draft | agent rules | RECOVER (C1/C2) |
| OEM manual citations open at the cited page | [#6147](https://github.com/Mikecranesync/MIRA/pull/6147) for issue [#6119](https://github.com/Mikecranesync/MIRA/issues/6119) | open draft, parked by Mike 2026-11-28; [#6190](https://github.com/Mikecranesync/MIRA/issues/6190) first | cited page | DEFER (owner decision stands) |
| KG approved/corrected edges readable | [#5543](https://github.com/Mikecranesync/MIRA/pull/5543) (issues #5519, #5523 open) | open draft, last update 2026-11-14 | graph correctness | INVESTIGATE owner session, then RECOVER |
| Autoeval unattended runner | [#5569](https://github.com/Mikecranesync/MIRA/pull/5569) | open draft, last update 2026-11-16 | scorecard | INVESTIGATE owner and its overlap with the #1876 repair |
| Look-alike model refusal | [#5371](https://github.com/Mikecranesync/MIRA/pull/5371) | open | manual selection | INVESTIGATE overlap with merged look-alike work in #5451 |
| Nameplate photo → manual | [#5706](https://github.com/Mikecranesync/MIRA/pull/5706) | closed, superseded by merged #5714; branch keeps an unreviewed PDF judge | identification | ARCHIVE the PR; INVESTIGATE the PDF judge separately |
| Unmapped glyphs / catalog number reaching the manual check | [#5425](https://github.com/Mikecranesync/MIRA/pull/5425), [#5426](https://github.com/Mikecranesync/MIRA/pull/5426) | closed, unmerged | manual selection | INVESTIGATE against current main before any reuse |
| CV-101 synthetic journey | [#5336](https://github.com/Mikecranesync/MIRA/pull/5336) | closed, superseded by merged #5794 (closing comment) | harness | ARCHIVE (no action) |
| Maintenance Investigator prototype | [#5004](https://github.com/Mikecranesync/MIRA/pull/5004) | closed, research | troubleshooting | ARCHIVE |

Requirements worth pulling into the master plan (RECOVER as text, not code; each needs a full read first):
the stranger-upload beta gate in `NORTH_STAR.md` (master plan §2/§9); the
[continuous learning factory spec](../specs/continuous-learning-factory/README.md) promotion policy
(§3/§4); `docs/adr/0010-karpathy-eval-alignment.md` (§5); `docs/prd/2026-10-14-behavioral-fidelity-harness.md`
and `docs/specs/bot-eval-loop-spec.md` (§5/§6); `docs/plans/2026-10-09-field-maintenance-acceptance.md`
(§2); `docs/architecture/grounding-verification-master-plan.md` (§5, another "master plan" to reconcile under C5).

## 6. CHARLIE host and repository cleanup (summary)

Measured 2026-11-30 22:05Z: data volume 228 GiB, **6.5 GiB free (97%)**, below the 10 GiB floor that
blocks new worktrees and builds. The full manifest, with recovery paths, stays on CHARLIE at
`~/MIRA/.planning/2026-11-30-phase0/C-CHARLIE-CLEANUP-MANIFEST.md` (gitignored; it names personal
application data).

Executed after Mike's approval (decision 1 A, 2026-11-30). Each action is reversible, and none touches
a branch, stash, database, credential or running service:
- **Backups first**, to the external T7 drive and verified by checksums plus a restore test:
  - the shared checkout's unique files
  - ignored files from every removed worktree
  - a git bundle of the two local-only branches
- **Removed 12 clean worktrees.** None had uncommitted work, and each had its work merged or pushed:
  - 6 through the existing auto-reaper
  - 6 by hand with `git worktree remove` (no force). Their branches are kept.
- **Free space went from 6.4 GiB to 13.7 GiB**, measured with `df`. That is above the 10 GiB floor.
  The longer-term target of 30 GiB is **not met**. The remaining large items are each the owner's call:
  - Claude desktop VM images (~11 GiB)
  - the Codex desktop folder (~24 GiB)
  - stopped Colima profiles (~4.6 GiB)
- **Caches were skipped.** Running processes were using them.

**Shared checkout (C6): backed up, not switched.**
- Its 3 modified and 257 untracked files are committed to a local, never-pushed
  `archive/shared-checkout-2026-11-30` branch (260/260 blobs verified). They are also on the T7 drive.
- About 20 processes run from that checkout: agent sessions, MCP servers and the MiraDrop watcher. Per Mike's rule that silence is not consent and dirty
  checkouts are never reset automatically, it stays on its old branch until exclusive access is confirmed. Mike approved the
  synchronization on that condition (§9).
- BRAVO's checkout has the same problem: 596 behind, 1 local commit, 8 dirty paths. It was not
  touched.

**Preserved:**
- all stashes
- dirty or unpushed worktrees
- Codex worktrees
- the `default` Colima profile and its named volumes, including the protected retrieval bench
- credentials
- databases
- Qdrant (running)

**Recurrence guard:** the CHARLIE session-start preflight now warns when the checkout is more than
50 commits behind main, when `DELIVERY.md` is missing locally, or when free disk is below 10 GiB.

## 7. Effect on the #6278 master plan

Applied in #6278 itself (head `986c6b107`), not here:
- C5 decided.
- D1 decided (B).
- A new D4 for decision-trace retention.
- §9 "Carried forward from the June 2026 plan".

Still to fold in later:
- The #5543 owner check (graph correctness).
- The #5569 overlap check before the #1876 scorecard repair (mission M2).
- The four failing scheduled workflows in §13.

The DELIVERY.md pointer to this document is a one-line follow-up once #6278 merges, because both PRs
would otherwise insert at the same line.

## 8. Repository change in this PR

- `docs/runbooks/README.md` rebuilt as the master runbook (it replaces the 2026-06-07 index; every link
  checked against `main`).
- This document: decisions recorded (§3, §6, §9), and §11–§15 added.
- `PLAN.dst.md` → `docs/archive/PLAN.dst.md` (renamed, content unchanged; no inbound references on main,
  `git grep -F PLAN.dst.md`; no open PR touches it). Provenance is the git rename itself.
- Deliberately **not** moved: root `HANDOFF.md` (about 28 files reference that name, and
  `docs/archive/handoffs/HANDOFF.md` already exists); `docs/HANDOFF-mnb-phase-{1,2}.md` (their only
  references are historical log lines in `docs/context/PROGRESS.md`, which should not be rewritten).
  Both are DEFER.

## 9. Decisions for Mike

Decided 2026-11-30:
- Restore CHARLIE (1 A).
- The master plan is authoritative (C5 = A).
- Keep the existing orchestrator; ChatGPT advises (#6278 D1 = B).

Decided later the same day (decision record on #5232):
1. **Credentials.** Renew the eval-fixer sign-in before 2026-12-04. Rotate and revoke the exposed
   review-console key, and remove it from documentation (#6280).
2. **Review.** Independent review of #6278 and this PR is approved.
3. **Shared checkouts (CHARLIE and BRAVO).** Synchronize to `main`, but only after:
   - backups are verified
   - exclusive access is confirmed

   Executable flags, unique commits and new changes are preserved, and active sessions are not
   disrupted.
4. **Disk to 30 GiB.** Use verified, recoverable archives of Codex worktrees and the unused Colima
   profiles. Claude VM images stay untouched. Destructive application-state changes need approval.
5. **#6256.** The HIGH finding F8 is not accepted. Mike authorized one bounded remediation (F8 + F9)
   and one more independent review.
6. **§15 backlog** approved in the order shown there.
7. **GS10 test** resumes with its existing owner.

Still open: C3/C4 (refresh THEORY_OF_OPERATIONS; name the one canonical PRD). This can wait.

## 10. Historical planning index (sanitized, public)

The complete per-file index stays private on CHARLIE (`.planning/2026-11-30-phase0/A-PLANNING-INDEX.md`). This is the
public summary by area. Every path is on `main`, and every date is a last-commit date from `git log`, checked 2026-11-30.
Nothing here is sealed evaluation content.

| Area | What is there | Status | Disposition |
|---|---|---|---|
| Agent instruction files: `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md` | Build state and product rules loaded every session | Contradict each other (§3 C1, C2, C7) | KEEP; fix via #4761 and the C7 follow-up |
| Root planning files: `PLAN.md`, `STRATEGY.md`, `KNOWLEDGE.md`, `MODULES.md`, `ARCHITECTURE.md`, `DEVLOG.md`, `REMEDIATION_CHECKLIST.md`, `MISSION_REPORT.md`, `HANDOFF.md` | Early and mid-cycle planning (2026-03 → 2026-11-09) | Mostly historical; superseded by `NORTH_STAR.md`, `DELIVERY.md` and the master plan | `PLAN.md` is extracted and archived under decision 2. Others: DEFER |
| Root PRD drafts: `mira_prd_v2.md` (07-11), `MIRA_LlamaIndex_RAG_PRD.docx.md` (04-05), `PRDS/` (4 files) | Early PRDs; `PRDS/` is a second PRD home beside `docs/prd/` | Superseded by `docs/prd/2026-09-30-manual-first-unified-prd.md` (C4) | INVESTIGATE, then ARCHIVE with pointers |
| `CONTEXT.md` (07-05), `CONTEXT-MAP.md` (11-30) | Domain context model | `CONTEXT-MAP.md` is current; `CONTEXT.md` may be stale | INVESTIGATE |
| `docs/plans/` (90) | Dated implementation plans | Current: 2026-11-27 product convergence (+ inventory), 2026-11-29 qualification receipts | KEEP; carry still-live requirements into the master plan (§5) |
| `docs/prd/` (24) | Product requirement docs | Newest full PRD 2026-09-30; newest overall 2026-10-14 | KEEP; check older PRDs for open requirements before any archive |
| `docs/specs/` (87) | Per-module specs | `SPEC_INDEX.md` last updated 2026-05-06, so it misses newer specs | CONSOLIDATE: regenerate the index |
| `docs/adr/` (42 + `README.md`) | Architecture decision records | Two numbering collisions (0014, 0037) | KEEP; note the collisions in the README; never renumber |
| `docs/legacy/` (16), `docs/archive/` (14) | Already-archived material | Correctly filed | KEEP |
| `docs/superpowers/` (`INDEX.md`, `plans/` 40, `specs/`) | A parallel planning track, 2026-04 → 2026-09 | Historical | KEEP; `docs/superpowers/INDEX.md` is its entry point |
| `docs/discovery/` (40) | Drive and machine-pack discovery sweeps | Historical; the `machine-pack/` subtree is self-indexed | KEEP |
| `docs/architecture/` (123) | Convergence registry, capability closure, units, evidence | Load-bearing | KEEP |
| `docs/eval/`, `docs/evals/` (~356) | Benchmark run artifacts | Results, not plans | DEFER to the evaluation workstream |
| `docs/initiatives/FLM-UI-4000.md` | One initiative doc | Orphaned naming convention | INVESTIGATE |

## 11. Runbook inventory

There are 128 runbook, procedure or playbook files on `main`, as of 2026-11-30. That count covers
`docs/runbooks/` plus runbook-named files elsewhere. It excludes `docs/eval*` run artifacts and the
README being rebuilt. Each row was checked read-only against `origin/main`. For every file, the
paths it tells you to use were tested with `git cat-file -e`.

**Totals:**

| Disposition | Files |
|---|---|
| KEEP | 91 |
| RECOVER | 15 |
| ARCHIVE | 16 |
| CONSOLIDATE | 1 |
| INVESTIGATE | 5 |

**ARCHIVE, RECOVER and CONSOLIDATE are proposals.** This PR moves no file except `PLAN.dst.md` (§8).

**Coverage gap:** the old index linked 14 files and mentioned 10 more by name. The rest, including
all of `docs/drive-commander/`, `docs/agent-standard/`, `mira-bots/docs/` and `tools/*/RUNBOOK.md`,
were not reachable from it.

**Format findings:**
- Explicit verification steps are common.
- Owner and "last verified" fields are rare and inconsistent.
- Rollback or recovery sections appear in about a third of the files, mostly infrastructure ones.
- The standard template is now in the master runbook.

**Top cleanup moves** (each is a separate small reviewed PR, not done here):
1. Fix the missing PRD path (`docs/plans/2026-06-20-hubv3-contextualization-intake-prd.md`). Four
   HubV3 acceptance runbooks cite it, so one fix repairs all four.
2. Fold the HubV3 test guide, the HTML/PDF test sheets and the 2026-06-20 correction record into
   one current document.
3. Archive `hubv3-rollback.md`. `rollback.md` says it replaces it.
4. Archive these leftovers:
   - the 2026-04-25 incident runbooks under `docs/competitors/`
   - `docs/ops/runbooks/cowork-deploy-2026-Q2.md`: issue #607 is closed and its migration files
     no longer exist
5. Archive the April 2026 playbook trio. The 2026-10-30 `docs/gtm/` set supersedes it.
6. Decide `staging-environment.md` vs `staging-vps.md`. The second looks current.
7. Group the eight Drive Commander runbooks, and the six fleet-node files (one template, six
   instances), into single indexed sections.
8. Fix stale paths:
   - `upload-manual-verify-citable.md`: three scripts moved under `mira-core/scripts/`
   - `mission-control.md`: a missing proposal link
   - `alarm-fidelity-capture.md`: a missing design spec
   - `mira-bots/telegram_test_runner/RUNBOOK.md`: a missing `.env.example`

**Category 1 — Product direction & strategy**

| File | Purpose | Last commit | Disposition |
|---|---|---|---|
| `docs/runbooks/2026-05-21_florida-automation-expo.md` | Expo-day cheat sheet for booth sales / Stripe live-mode cutover | 2026-05-11 | ARCHIVE — event (2026-05-21) long past |
| `docs/runbooks/2026-05-21-florida-expo-lte-fallback.md` | Booth network-outage fallback state machine for the expo demo | 2026-05-19 | ARCHIVE — event long past |
| `docs/runbooks/2026-11-21-factorylm-next-free-technicians.md` | Free-technician account/marketing rollout policy + activation order | 2026-11-21 | RECOVER — clarify/relocate the private-checkout script paths so a main-only reader isn't blocked |
| `docs/runbooks/cmms-onboarding.md` | Beta customer onboarding journey, first contact → activation | 2026-04-11 | RECOVER — untouched since 2026-04-11 while the signup/CMMS flow has since changed materially; re-verify against current flow |
| `docs/runbooks/pilot-funnel-events.md` | Wiring plan for pilot-application funnel analytics events on Hub signup | 2026-10-28 | KEEP — but doc itself says only 1/5 events were wired at write time; confirm the other 4 landed |
| `docs/plans/2026-06-22-proveit-2027-demo-runbook.md` | Minute-by-minute demo script + beta-gate checklist for ProveIt! 2027 (Feb 2027) | 2026-06-22 | KEEP — forward-looking, event still upcoming |
| `docs/playbooks/linkedin-group-reactivation.md` | Click-by-click playbook to reactivate Mike's LinkedIn hydraulics group (first-10-users GTM) | 2026-04-10 | ARCHIVE — superseded by `docs/gtm/decision-register-2026-10-30.md` + 2 sibling 2026-10-30 GTM docs; framing (hidden pricing, closed beta) predates live prod tiers |
| `docs/playbooks/week1-launch-kit.md` | Copy-paste launch content for the 2026-04-08 beta go-live | 2026-04-10 | ARCHIVE — same 2026-10-30 GTM docs supersede it; one-time go-live kit 7+ months expired |
| `docs/projects-monetization-playbook-2026-04-26.md` | 14-day monetization plan for the "MIRA Projects" prototype | 2026-04-27 | ARCHIVE — self-declared 14-day window expired ~2026-05-10, 7 months stale; superseded by 2026-10-30 GTM doc set |
| `marketing/comic-pipeline/PROMO_DIRECTOR_PLAYBOOK.md` | 6-step Hook→CTA formula for all MIRA/FactoryLM promo videos | 2026-05-03 | KEEP — actively consumed by the promo-director skill today |
| `tools/linkedin_drafter/README.md` | Operator runbook for Celery-based LinkedIn post-draft automation | 2026-04-12 | KEEP, caveat — nothing under `mira-crawler/linkedin/*` touched since 2026-04-12; can't confirm from git alone whether the Celery Beat job still runs |

**Category 2 — System architecture & decisions**

| File | Purpose | Last commit | Disposition |
|---|---|---|---|
| `docs/runbooks/atlas-wo-outbox.md` | Atlas work-order outbox retry/alert when Atlas CMMS is down | 2026-05-04 | KEEP |
| `docs/runbooks/capture-acceptance.md` | Turn-capture ledgers (ingress + decision_traces) + capture health check | 2026-09-23 | KEEP (tentative — needs a fuller read to find file-checkable items) |
| `docs/runbooks/equipment-notebook-deletion.md` | API + operator runbook for deleting an equipment notebook and dependents | 2026-08-22 | KEEP (tentative) |
| `docs/runbooks/evidence-add-a-producer.md` | How to add a new evidence adapter/kind to the evidence pipeline | 2026-07-30 | KEEP |
| `docs/runbooks/evidence-trace-an-item.md` | Trace one cited evidence item back to its physical source | 2026-07-30 | KEEP |
| `docs/runbooks/evidence-verify-the-spine.md` | Pre-merge health check for the evidence contract/catalog | 2026-07-30 | KEEP |
| `docs/runbooks/slack-production-system-map.md` | Canonical prod Slack workspace/app/channel IDs | 2026-07-19 | KEEP |
| `docs/runbooks/upload-manual-verify-citable.md` | Upload→retrieval gap: Hub/MiraDrop uploads don't reach `knowledge_entries` | 2026-06-07 | RECOVER — fix the 3 stale paths (files moved under `mira-core/`) |
| `docs/agentic-os/README.md` | Architecture + runbook for MIRA's self-maintenance layer (heartbeat, self-healer, learning capture) | 2026-05-06 | INVESTIGATE — ~7mo old, blends architecture+runbook; check against current `docs/ORCHESTRATOR.md` / `docs/FLEET_ARCHITECTURE.md` for supersession |
| `docs/design/factorylm-style.md` | Canonical FactoryLM/MIRA UI style guide and token contract | 2026-07-17 | KEEP |

**Category 3 — Research, planning & engineering**

| File | Purpose | Last commit | Disposition |
|---|---|---|---|
| `docs/runbooks/2026-05-15_physical-conveyor-readiness.md` | Pre-expo audit of what's real vs. fictional in the PLC→MIRA conveyor data path | 2026-05-17 | ARCHIVE — superseded by the expo happening + later CV-101/CV-200 runbooks showing the data path actually built |
| `docs/runbooks/2026-06-28-sparkplug-mqtt-consumer.md` | Sparkplug B / MQTT ingest consumer for PLC tags via Ignition (Lane 3) | 2026-06-28 | KEEP |
| `docs/runbooks/ingest-v2-verify-and-benchmark.md` | Verify/benchmark the in-Hub streaming PDF ingest-v2 path | 2026-06-13 | KEEP |
| `docs/runbooks/load-oem-manuals-into-kb.md` | Load OEM manuals into the shared (non-per-tenant) KB corpus | 2026-06-21 | KEEP |
| `docs/runbooks/machine-memory-worker.md` | How the worker turns tag_events into persisted machine memory/anomalies | 2026-07-03 | KEEP |
| `docs/runbooks/manual-kb-ingest-to-drive-pack-bridge.md` | How manual-KB ingest optionally creates a review-only drive-pack candidate | 2026-07-07 | KEEP |
| `docs/competitors/auth-sweep/00-runbook.md` | PR-execution runbook for landing an auth route-helper sweep (issue #578) | 2026-04-25 | ARCHIVE — abandoned, not completed; remnant of the 2026-04-25 overnight-run incident |
| `docs/competitors/fixes/00-runbook.md` | Ordered list of 10 pre-merge fixes across 7 issues from the 2026-04-25 incident | 2026-04-25 | ARCHIVE — same evidence: issues open, branches gone, 7 months stale |
| `docs/drive-commander/runbook-rss-product-update-adapter.md` | Design doc for a staged (not-yet-built) RSS/feed adapter to detect OEM manual updates | 2026-07-06 | KEEP as design doc — explicitly aspirational, treat as a plan not a runbook |
| `docs/drive-commander/wiring-map-extraction-workflow.md` | Reuse-first design for turning an uploaded wiring diagram into a cited Pack section | 2026-07-09 | RECOVER — status line says "DISCOVERED / not yet built" as of 2026-07-09 (~5 months old); re-check whether this has since shipped |
| `docs/plans/2026-06-22-simlab-uns-ingest-roadmap.md` | Roadmap/status for SimLab→real-UNS ingest (HTTP relay + MQTT/Sparkplug lanes) | 2026-06-24 | RECOVER — update the "Remaining work" section (or supersede) to record Lane 3 as built |
| `wiki/orchestrator/patches/2026-06-11-D4-replay-seam-activation.md` | 4-step founder runbook to activate the dormant keyless deterministic eval-replay CI gate | 2026-06-16 | RECOVER (not stale) — Step 3 (CI gate) is DONE, confirmed by `.github/workflows/eval-replay-gate.yml` citing this runbook; Steps 1–2 (record+commit the replay store) … |

**Category 4 — Industrial intelligence & evaluations**

| File | Purpose | Last commit | Disposition |
|---|---|---|---|
| `docs/runbooks/2026-06-23-simlab-relay-ingest-staging-validation.md` | Staging validation for SimLab→UNS relay HTTP ingest (PR #2280) | 2026-06-24 | KEEP |
| `docs/runbooks/2026-06-29-cv200-connector-v0.md` | Live-runtime proof/status tracker for CV-200 Ignition connector v0 | 2026-06-29 | KEEP |
| `docs/runbooks/2026-08-02-factorylm-snapshot-ingress-staging-validation.md` | Staging validation of FactoryLM snapshot→relay ingest (PRD #3048) | 2026-08-02 | KEEP |
| `docs/runbooks/2026-08-28-sensor-replay-fixture-staging.md` | Stages a real e-stop fault-window fixture on staging for the S5 Sensor acceptance test | 2026-08-28 | KEEP |
| `docs/runbooks/alarm-fidelity-capture.md` | Capture-sheet procedure measuring MIRA's alarm-screen photo-read text fidelity | 2026-10-13 | RECOVER — broken spec citation; find/correct the real design-doc filename |
| `docs/runbooks/cv101-bench-to-cloud-first-tag-row.md` | Get one real (non-simulated) CV-101 tag reading from bench Ignition into MIRA Cloud | 2026-07-03 | KEEP — explicitly self-corrected, well cited |
| `docs/runbooks/factorylm-machine-evidence-integration-proof.md` | Proof harness for FactoryLM live-tag evidence integration | 2026-08-02 | INVESTIGATE — dependency PR status (#3061, OPEN at write time) unconfirmed as merged |
| `docs/runbooks/garage-conveyor-demo.md` | E2E acceptance demo: offline bundle → Hub import → review → publish | 2026-06-20 | KEEP |
| `docs/runbooks/hubv3-e2e-proof-2026-06-20.md` | Root-cause + corrected workflow for "Review Queue does nothing" bug | 2026-06-20 | KEEP — authoritative correction record |
| `docs/runbooks/hubv3-hitl-agent-preflight-report.md` | Automated pre-flight report for HubV3 HITL acceptance | 2026-06-27 | RECOVER — fix `.pdf`→`.md` ref and the PRD path |
| `docs/runbooks/hubv3-hitl-sign-off.md` | Final PASS sign-off report for HubV3 HITL acceptance | 2026-06-27 | RECOVER — same broken ref |
| `docs/runbooks/hubv3-human-in-the-loop-testing.md` | Human witness checklist for HubV3 acceptance (PRD §6 item 12) | 2026-06-27 | RECOVER — broken PRD reference, otherwise the live procedure |
| `docs/runbooks/hubv3-testing-guide.md` | Manual test guide for HubV3 (Test A–D across 3 ingest surfaces) | 2026-06-20 | RECOVER/CONSOLIDATE — survivor for Test A/B is hubv3-e2e-proof-2026-06-20.md; Test C/D sections still stand alone |
| `docs/runbooks/hubv3-user-test-sheet.html` | HTML twin of the HubV3 user test sheet (prod v3.29.0) | 2026-06-20 | ARCHIVE — hubv3-e2e-proof-2026-06-20.md names the PDF sibling as "wrong"; same content applies |
| `docs/runbooks/HubV3-User-Test-Sheet.pdf` | PDF twin of the same test sheet | 2026-06-20 | ARCHIVE — explicitly named "wrong" by hubv3-e2e-proof-2026-06-20.md |
| `docs/runbooks/hud-demo-setup.md` | How to run the AR HUD demo server on CHARLIE | 2026-03-24 | INVESTIGATE — confirm whether the `mira-hud` project still exists or was retired; oldest-feeling file in category |
| `docs/runbooks/journey-swarm-phone-test.md` | Manual phone-verification script for journey-swarm safety/grounding guarantees | 2026-08-02 | KEEP — explicitly "Status: NOT COMPLETE", an open task not a stale doc |
| `docs/runbooks/ocr-regime.md` | Map/triage guide for all OCR lanes behind MIRA photo turns | 2026-07-18 | KEEP |
| `docs/runbooks/plc-integration-test.md` | Planned PLC Modbus/EtherNet-IP integration test suite for a not-yet-built worker | 2026-03-24 | KEEP — explicitly DEFERRED, verified still accurate |
| `docs/runbooks/provider-health-canary.md` | Scheduled canary that pages when LLM-cascade provider coverage silently degrades | 2026-10-30 | KEEP |
| `docs/runbooks/retrieval-embedding-coverage.md` | Backfill + verify NULL-embedded KB rows so they re-enter retrieval | 2026-10-05 | KEEP |
| `docs/runbooks/run-eval-suite.md` | How to run MIRA's 5-regime eval framework + SimLab | 2026-06-07 | RECOVER — "Current baseline" cites a specific run (42/57, 2026-06-07) that's 5+ months stale; refresh the baseline reference |
| `docs/runbooks/secret-shopper-testing-setup.md` | Which credentials/tenants to use for Hub secret-shopper/persona QA | 2026-06-27 | KEEP, flagged for staleness — synthetic-accounts.md (2026-10-24) documents a later overhaul of the same test accounts; cross-check tenant details before relying on them |
| `docs/runbooks/seed-demo-data.md` | Seed the demo tenant (KG + Hub UI tables) | 2026-06-07 | KEEP |
| `docs/runbooks/slack-recovery-human-testing.md` | Human acceptance test guide for prod Slack bot after a recovery deploy | 2026-07-19 | KEEP |
| `docs/runbooks/vfd-analyzer-auto-map-live-test.md` | Mike-run live-test steps for VFD Analyzer auto-map (PR #1974) | 2026-06-16 | KEEP, contingent — check PR #1974's merge status before treating as a still-repeatable runbook vs. a one-time record |
| `docs/runbooks/wire-designation-acceptance.md` | Measure conductor/wire-designation OCR accuracy against a local corpus | 2026-07-25 | KEEP |
| `docs/demo/cv101_perspective_dashboard_demo.md` | Demo wiring CV-101 Perspective dashboard + Ask MIRA to one shared context contract | 2026-07-02 | KEEP |
| `docs/demo/garage_conveyor_context_model_demo.md` | Weekend live-conveyor demo: Litmus collects, MIRA contextualizes | 2026-07-01 | KEEP — depends on physical bench state git can't verify |
| `docs/demo/weekend_cv200_interlock_demo.md` | Weekend demo: MIRA explains CV-200 non-run via verified-only KG interlock edges | 2026-07-02 | KEEP for the in-repo ref; INVESTIGATE whether the external worktree still exists |
| `docs/drive-commander/runbook-adding-a-drive-family.md` | Checklist for onboarding a new drive manufacturer/family into the pack pipeline | 2026-07-06 | KEEP |
| `docs/drive-commander/runbook-do-not-silently-trust-updated-manuals.md` | Policy: pipeline may grade a candidate pack but never auto-promote it | 2026-07-06 | KEEP |
| `docs/drive-commander/runbook-drive-manual-update-acceptance.md` | Reviewer checklist for promoting a candidate pack over a trusted one | 2026-07-06 | KEEP |
| `docs/drive-commander/runbook-pr-b-acceptance.md` | Commands to generate/grade a candidate drive pack for first-time acceptance | 2026-07-06 | KEEP |
| `docs/drive-commander/scientific-grading/runbook.md` | How to run scientific grading on a drive pack and what must be true before promotion | 2026-07-07 | KEEP |

**Category 5 — Agent operations & memory**

| File | Purpose | Last commit | Disposition |
|---|---|---|---|
| `docs/runbooks/ab-manual-hunter.md` | Allen-Bradley/Rockwell manual-discovery cron job on CHARLIE | 2026-07-06 | KEEP |
| `docs/runbooks/charlie-codex-claude-peer-review.md` | CHARLIE's local Claude↔Codex peer-review broker topology | 2026-10-03 | KEEP — correctly scoped as "CHARLIE only" |
| `docs/runbooks/drive-manual-queue-population.md` | Add vendor manuals to the kb_growth cron's manual queue via allowlist | 2026-07-08 | KEEP |
| `docs/runbooks/hermes-find-convsimple-screen.md` | Guide for Hermes agent to find the live Ignition "Conv Simple Live" HMI screen | 2026-06-17 | KEEP |
| `docs/runbooks/hermes-full-site-test-plan.md` | Secret-shopper QA plan for Hermes to exercise app.factorylm.com end-to-end | 2026-06-21 | KEEP |
| `docs/runbooks/journey-swarm-operations.md` | Operational contract for the technician-journey validation swarm (staging-only) | 2026-08-02 | KEEP |
| `docs/runbooks/machine-memory-preflight-and-observer.md` | Read-only GO/NO-GO preflight + 7-day observer for Machine Memory on CV-101 | 2026-08-30 | KEEP |
| `docs/runbooks/manual-discovery-fleet-inventory.md` | Inventory of every automated manual/bulletin discovery routine and where it feeds | 2026-07-06 | KEEP |
| `docs/runbooks/mission-control.md` | Private cockpit over Project #4 board + agent reports + 5-state evidence lifecycle | 2026-11-13 | RECOVER — fix/remove the dead link; otherwise current (newest file in the whole inventory) |
| `docs/runbooks/proving-crawler-last-run-evidence.md` | Prove each manual-discovery crawler/scheduler actually ran recently | 2026-07-06 | KEEP |
| `docs/runbooks/synthetic-accounts.md` | Lifecycle rules for synthetic/QA/probe accounts (creation, census, cleanup) | 2026-10-24 | KEEP — most recently dated of the three, tracks #4696 |
| `docs/runbooks/synthetic-dogfood-agents.md` | Autonomous beta-polish loop: Playwright persona suite, auto-files GitHub issues | 2026-06-25 | KEEP, note — oldest of the three; verify its 4 persona credentials still match synthetic-accounts.md's current model |
| `docs/agent-standard/nodes/alpha.md` | Standardization runbook for node Alpha (RETIRED 2026-08-16) | 2026-09-13 | ARCHIVE-candidate content, KEEP as record — corroborates CLAUDE.md's own retirement notice; file itself says it's kept only as a re-commission procedure |
| `docs/agent-standard/nodes/bravo.md` | Standardization runbook for node Bravo | 2026-09-13 | KEEP |
| `docs/agent-standard/nodes/charlie.md` | Standardization runbook for node Charlie | 2026-09-13 | KEEP |
| `docs/agent-standard/nodes/plc-laptop.md` | Standardization runbook for the PLC Laptop | 2026-09-13 | KEEP |
| `docs/agent-standard/nodes/travel-laptop.md` | Standardization runbook for the Travel Laptop / Windows dev client | 2026-09-13 | INVESTIGATE the unverified ref, otherwise KEEP |
| `docs/agent-standard/nodes/vps.md` | Standardization runbook for the production VPS deployment target | 2026-09-13 | KEEP |
| `tools/crew/runbook.md` | Day-loop runbook for Hermes desktop agent personas working Hub tasks via email | 2026-07-01 | KEEP |
| `tools/factorylm_ai/review_console_v2/RUNBOOK.md` | Wake-up guide for Mike for the rebuilt dataset-review server tool | 2026-07-27 | KEEP |
| `tools/qa/README.md` | Config/runbook for the Hermes desktop agent as outside-in QA + Playwright fallback | 2026-11-29 | KEEP — most recently touched file in the whole inventory |
| `wiki/references/overnight-runs.md` | Foundational playbook for running unattended/overnight Claude sessions safely | 2026-04-27 | KEEP |

**Category 6 — Infrastructure & deployment**

| File | Purpose | Last commit | Disposition |
|---|---|---|---|
| `docs/runbooks/2026-04-11-inference-router-deploy.md` | Deploy log: multi-provider (Groq/Cerebras/Claude) inference cascade | 2026-04-11 | ARCHIVE — deploy log for the retired Groq/Cerebras/Claude cascade; live order is in root CLAUDE.md |
| `docs/runbooks/2026-05-19_vps-cowork-audit.md` | VPS hygiene/audit prompt adapted from a CHARLIE audit | 2026-05-23 | ARCHIVE — target host is the decommissioned DigitalOcean box; prod has since moved to OVH (per 2026-09-19-prod-smoke-after-first-ovh-dispatch.md) |
| `docs/runbooks/2026-06-24-2254-deploy-readiness.md` | Release/deploy-readiness package for PR #2254 (SimLab→UNS ingest) | 2026-06-24 | CONSOLIDATE — candidate survivor is the validation doc, or keep both if "readiness package" vs "validation" are a deliberate distinct pair — INVESTIGATE with Mike … |
| `docs/runbooks/2026-07-21-potd-staging-activation.md` | Staging activation flipping Print-of-Day vision provider to Together/MiniMax (ADR-0031) | 2026-07-21 | KEEP — staging step of an otherwise-retired lineage |
| `docs/runbooks/2026-07-24-printsense-production-activation.md` | Production activation of PrintSense Together/MiniMax provider | 2026-10-27 | ARCHIVE — self-declared "RETIRED 2026-10-27 (#4048, owner decision)," self-evidencing |
| `docs/runbooks/2026-09-19-prod-smoke-after-first-ovh-dispatch.md` | Post-deploy smoke-test checklist for the first OVH production dispatch | 2026-10-04 | KEEP — current, OVH is the live prod host |
| `docs/runbooks/activate-ignition-ask-mira.md` | Activates the Perspective "Ask MIRA" button's cloud-chat path | 2026-06-07 | KEEP — doc itself says "re-verify before relying on it" |
| `docs/runbooks/apply-migrations.md` | Canonical doctrine for which workflow applies which of the 3 migration directories | 2026-10-03 | KEEP |
| `docs/runbooks/audit-fixes-2026-05-04.md` | Branch-scoped SEO/404/Lighthouse fix list for app.factorylm.com | 2026-05-04 | ARCHIVE — explicitly a feature-branch changelog ("do NOT merge to main") tied to specific Linear issues presumably long resolved; it's a PR description, not a … |
| `docs/runbooks/dc-pro-dogfood.md` | Drive Commander Pro Stripe-unlock dogfood/ops runbook | 2026-09-06 | KEEP |
| `docs/runbooks/deploy-to-production.md` | Full flow from merged PR to verified-healthy production VPS | 2026-10-03 | KEEP |
| `docs/runbooks/edge-deploy.md` | Deploy a new MIRA version to the BRAVO Mac Mini | 2026-03-24 | RECOVER — fix the hardcoded per-machine path to be repo-relative; oldest deploy doc in the set, check whether BRAVO's process has since moved on |
| `docs/runbooks/factorylm-vps.md` | Reference sheet for the factorylm-prod DigitalOcean VPS (SSH, paths, deploy) | 2026-04-18 | KEEP, but note: prod has since moved to OVH per other 2026-09+ runbooks — verify this DO reference sheet isn't itself stale |
| `docs/runbooks/fix-hub-502.md` | Decision tree to fix app.factorylm.com 502 | 2026-06-07 | KEEP |
| `docs/runbooks/fix-hub-container-removed.md` | Fix for the "Hub container was removed" case | 2026-06-07 | KEEP — this IS the recovery doc |
| `docs/runbooks/hub-embedding-production-rollout.md` | Rollout/rollback plan for restoring Hub vector embedding (write+read) in prod | 2026-10-07 | KEEP |
| `docs/runbooks/hubv3-rollback.md` | Rollback runbook for the HubV3 release | 2026-10-04 | KEEP, already self-corrected — but note: `docs/runbooks/rollback.md` explicitly says it replaces this doc as the general rollback procedure |
| `docs/runbooks/kiosk-askmira-deploy-and-verify.md` | Deploy + prod verification doctrine for the Kiosk/AskMira surface | 2026-06-06 | KEEP |
| `docs/runbooks/merge-prs.md` | Safe PR merge procedure: required checks, triggers, gotchas | 2026-06-07 | KEEP |
| `docs/runbooks/migration-apply-and-drift.md` | How to apply Hub/Ingest DB migrations across dev→staging→prod without drift | 2026-10-03 | KEEP |
| `docs/runbooks/ota-updates-host-cutover.md` | Bootstrap/recovery of the `updates.factorylm.com` OTA release host | 2026-09-08 | KEEP — this is itself the recovery/bootstrap runbook |
| `docs/runbooks/plc-lan-migration.md` | Step-by-step move of the Micro820 PLC from point-to-point cable onto the garage LAN | 2026-07-14 | KEEP |
| `docs/runbooks/provision-ignition-hmac.md` | Provision `MIRA_IGNITION_HMAC_KEY` to fix Ignition cloud-chat 503 / tag-ingest 401 | 2026-06-07 | KEEP |
| `docs/runbooks/reset-ignition-trial.md` | Reset the Ignition Perspective trial window on the PLC laptop before demos | 2026-06-07 | KEEP |
| `docs/runbooks/rollback.md` | General production rollback procedure (forward-deploy of a known-good SHA) | 2026-10-04 | KEEP — current canonical rollback doc |
| `docs/runbooks/sidecar-oem-migration.md` | Phase-3 migration of sidecar OEM docs into Open WebUI KB collection (ADR-0008) | 2026-04-13 | INVESTIGATE — confirm ADR-0008's Phase 4 (mira-web cutover) status before calling this done or archived |
| `docs/runbooks/slack-recovery-rollback.md` | Rollback runbook if the Slack recovery deploy breaks the production bot | 2026-07-19 | KEEP |
| `docs/runbooks/staging-environment.md` | One-time setup of the older (Telegram-era) staging environment | 2026-10-14 | RECOVER/CONSOLIDATE — needs a human call: retitle as historical record or fold still-valid steps into staging-vps.md and archive this one; staging-vps.md's 2026-09-21 … |
| `docs/runbooks/staging-twin-review.md` | Operating model for reviewing changes on the staging digital-twin before prod | 2026-09-08 | KEEP — current model section accurate; historical section already marked deprecated in-file |
| `docs/runbooks/staging-vps.md` | Current co-hosted staging VPS runbook: ports, isolation rules, services | 2026-09-21 | KEEP — most current staging infra doc |
| `docs/runbooks/trigger-dev-ingest-scheduler.md` | Wiring/cron map/failure modes for Trigger.dev→FastAPI→Celery ingest scheduler | 2026-07-06 | KEEP — doc itself flags its own tests aren't in main CI (a noted gap, not fixed) |
| `docs/runbooks/turn-flight-recorder.md` | Trace a bad technician answer from the phone in about 60 seconds (Turn Flight Recorder) | 2026-09-22 | KEEP |
| `docs/runbooks/vps-hang-recovery.md` | Diagnose/recover a VPS that ACKs TCP but is hung at app/OS layer | 2026-05-15 | KEEP |
| `docs/runbooks/vps-health-check.md` | Day-to-day VPS/container health-check commands + escalation pointers | 2026-06-07 | KEEP |
| `docs/ops/gchat-install-runbook.md` | Customer-facing install runbook for MIRA's Google Chat bot | 2026-04-21 | KEEP |
| `docs/ops/runbooks/cowork-deploy-2026-Q2.md` | Merge/migration runbook for 13 "cowork" branches into main against NeonDB prod | 2026-04-27 | ARCHIVE — issue #607 is CLOSED; exact migration filenames this runbook depends on no longer exist anywhere, confirming the cutover finished and the doc was never updated |
| `docs/ops/teams-install-runbook.md` | Customer-facing install runbook for MIRA's Microsoft Teams bot | 2026-04-21 | KEEP |
| `docs/release/android/README.md` | Android release runbook for the FactoryLM/MIRA mobile app (Capacitor, Play Store) | 2026-09-06 | KEEP — current, all refs resolve |


## 12. Architecture: current, target, historical

This section separates what runs today, what is approved but not built, and what is historical.
It does not replace the documents it cites.

**Current.** The freshest system map is `docs/architecture/CODEBASE_FLOWCHART.md` (2026-09-30),
with one correction: its inference layer shows "Groq → Cerebras → Together". The live cascade is
OpenAI → OpenRouter (root `CLAUDE.md` line 5). Groq and Together are deprecated and Cerebras is
archived. Layers:

| Layer | Components |
|---|---|
| Surfaces | `mira-mobile`, `mira-hub`, `mira-web`, Telegram, Slack, the Ignition "Ask MIRA" panel, and the new shared shell `packages/factorylm-ui` (legacy surfaces are feature-frozen) |
| Backends | Hub API routes, `mira-pipeline`, `mira-ask`, `mira-mcp` |
| Engine | `mira-bots/shared/engine.py` Supervisor, `inference/router.py`, citation compliance and guardrails |
| Evidence and data | Neon Postgres/pgvector: `knowledge_entries`, `kg_entities`/`kg_relationships`, `ai_suggestions`, `tag_events`, `decision_traces`; schema owned by `mira-hub/db/migrations/` |
| Integrations | `mira-crawler`, `mira-core` ingest, `mira-relay` (one ingest pipeline), `mira-cmms` (Atlas outbox) |
| Infrastructure | production VPS, staging VPS (`docs/environments.md`) |

**Approved target (not confirmed built):**
- Materialized evidence (ADR-0029). The doctrine is adopted; the code lands step by step.
- Unified UI cutover. The charter is approved, and the legacy surfaces are still live.
- Single asset identity (`convergence/ASSET_IDENTITY.md`). Five schemes still exist.
- Ontology foundation (ADR-0032).
- Vision zero-token (ADR-0028, PR-0 scope).
- ADR-0036, manual-discovery half: bounded, identity-only Serper discovery is **accepted**
  (owner decision D1, 2026-09-30), within the ADR's "Accepted Serper scope". The nameplate-vision
  half is listed under proposed below.
- PrintSense provider hardening (ADR-0031; production activation retired).

**Proposed only.** These are not decided, even where other documents cite them as settled:
- ADR-0033 (One Technician Brain)
- ADR-0037 (both files)
- ADR-0038
- convergence `OWNERSHIP.md`, which awaits ratification as ADRs
- ADR-0036, nameplate-vision half only: runtime nameplate vision (Together / optional Groq) awaits
  its own owner decision.

**Historical:**
- ADR-0001, 0003, 0004, 0005 and 0007
- ADR-0020 (superseded by 0019)
- the `mira-sidecar` era (ADR-0008)
- `SYSTEM_OVERVIEW.md` (2026-03-23) and the C4 diagrams tied to it

**Conflicts to fix in small follow-up PRs:**

| Conflict | Proposed fix |
|---|---|
| Root `ARCHITECTURE.md` is byte-identical to `docs/ARCHITECTURE.md`, and its surface list (lists `mira-hud`, omits `packages/factorylm-ui`) disagrees with the flowchart | CONSOLIDATE to one file plus a pointer |
| The flowchart's cascade disagrees with root `CLAUDE.md` | RECOVER the flowchart |
| `docs/architecture/README.md` still indexes `SYSTEM_OVERVIEW.md` as current | ARCHIVE it with a pointer |
| `docs/adr/README.md` stops at 0028; numbers 0014 and 0037 are each used twice | RECOVER the index, annotate the duplicates, never renumber |
| `mira-core` / Open WebUI is described at three different lifecycle stages (SYSTEM_OVERVIEW, ADR-0015, REGISTRY) | INVESTIGATE: settle it from the deployed compose file, not from documents |

## 13. Background services and gaps

Read-only check of CHARLIE and GitHub, 2026-11-30 about 23:00Z. Host detail is kept private in
`.planning/`. This is the public summary.

**Healthy:**
- Qdrant
- Mission Control dashboard
- hourly disk-health report
- 5-minute memory watchdog
- Colima trim (correctly skipping while Colima is stopped)
- nightly CodeGraph reindex
- nightly eval-fixer
- daily lead hunter
- 10-minute doorbell
- 19 of 23 scheduled GitHub workflows

**Failing:**
- Nautobot is down because Colima is stopped.
- The 4-hourly offline eval scores 18/65. Most failures are DNS errors, not MIRA content (#1876).
- Four scheduled workflows failed their last three runs:
  - `migration-drift-check` and `rollback-candidate-refresh`: daily, Nov 28–30
  - `mira-benchmark-weekly`: Nov 11–25
  - `cv101-live-gate`: last ran Oct 23
- `stranger-walk` has a nightly schedule but no scheduled run in about four weeks.

**Cannot tell healthy from half-dead:** the claude-peers broker, the peer hub and the MiraDrop
watcher are running, but their logs have not advanced in 9 to 22 days.

**Backups:**
- No Time Machine destination is configured.
- The T7 external-drive offloads are manual. The latest, 2026-11-30, is checksum-verified.
- The private backup repository was last pushed 2026-11-08.

**Gaps, each a routine job that currently needs a human:**

| # | Gap | Smallest reuse-first fix |
|---|---|---|
| G1 | The shared checkout drifted 729 commits behind with no alert | Add a "commits behind" field to the existing hourly disk-health report. The session-start preflight warns already. |
| G2 | Background jobs file issues on schedule but nobody consumes them. `migration-drift-check` and `rollback-candidate-refresh` auto-file issues (e.g. #5264, #5227, #5748, #5190); `mira-benchmark-weekly` and `cv101-live-gate` have none. | Route them into the daily digest (§14); retire or repair each failing job with an explicit owner decision |
| G3 | An eval regression is visible only as an eval-fixer PR | Have the eval-fixer post the existing Slack webhook message when it opens a PR |
| G4 | Silent coordination services | Add a heartbeat log line to the existing broker, hub and watcher loops; no new monitor |
| G5 | Unattended credentials expire silently (eval-fixer 2026-12-04 to 12-07) | A human renews now; the disk-health report flags sign-in warnings found in job logs |
| G6 | No operating-system backup | A one-time Time Machine setup, decided by Mike |
| G7 | Review rounds stall when an assigned operator is idle (#6273 R3, #6236 R2 on 2026-11-30) | Make an unreserved review older than 30 minutes a coordinator digest item, not a founder interrupt |

## 14. Founder planning view (proposal, existing infrastructure only)

One daily view that puts foreground decisions in front of Mike and keeps routine operations out.
Nothing new is built:

| Source (existing) | What it contributes |
|---|---|
| The GitHub issue digest Mike chose for #6278 mission M1 | One comment per day on one tracking issue: answers to review (already designed), plus a short "decisions waiting" block |
| `DELIVERY.md` + #5232 lane cards (`tools/mission-control/reports.py` parses them) | Who is doing what, and each item's evidence state (IMPLEMENTED → FIELD-VERIFIED) |
| Mission Control `/api/snapshot.json` | The same lanes as a private dashboard |
| Background jobs (§13) | Only failures and expiring credentials, rolled into one "routine health" line. Green jobs are not shown. |

Rule: an item reaches the founder only if it needs a decision (merge, deploy, spend, migration,
scope, or a disputed finding). Everything else goes to the coordinator.

## 15. Reuse backlog and implementation proposals

**Approved by Mike on 2026-11-30, in this order.** Each item still goes through independent review
and the existing merge, deploy and spend approvals. Nothing is implemented in this PR.

| # | Item | Reuses | Status / needs |
|---|---|---|---|
| 1 | **Credential rotation:** rotate the review-console access key that was exposed in a public runbook, and renew the eval-fixer's unattended sign-in before 2026-12-04 | existing server `config.json`; `claude setup-token` | Key removed from the runbook in draft [#6280](https://github.com/Mikecranesync/MIRA/pull/6280). The key stays in git history, so rotation on the PLC laptop is required (it is offline). Sign-in renewal needs Mike's interactive login. |
| 2 | **Instruction consistency:** make AGENTS.md agree with CLAUDE.md (C1/C2), and fix C7 | [#4761](https://github.com/Mikecranesync/MIRA/pull/4761) | rebase, independent review, Mike's merge |
| 3 | **M1 planning digest:** the daily GitHub digest with a "decisions waiting" block (§14) | #6278 mission M1 design, `tools/mission-control/reports.py` | first digest |
| 4 | **M2 scorecard:** make the offline scorecard measure MIRA again | #1876, after checking for overlap with #5569 | #6278 mission M2 |
| 5 | **Architecture correction:** fix the conflicts in §12 (flowchart cascade, duplicate ARCHITECTURE.md, ADR index, stale overview) | existing files | small docs PRs |
| 6 | **Scheduled workflow recovery:** repair or retire the 4 failing workflows plus `stranger-walk` | existing workflows and their auto-filed issues | owner decision per workflow |
| 7 | **Drift monitoring:** add checkout drift and credential-expiry fields to the hourly disk-health report (G1, G5) | existing disk-health job, session preflight | small host-script change |
| 8 | **Backups:** Time Machine or an equivalent scheduled backup to an external drive (G6) | macOS, the existing T7 offloads | Mike sets it up |
| 9 | **Heartbeats** in the broker, hub and watcher (G4) | existing loops | small changes, review |
| 10 | **Runbook cleanup** moves 1–8 (§11) | existing files | docs PRs |
