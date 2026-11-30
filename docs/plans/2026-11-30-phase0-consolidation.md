# Phase 0 — consolidation, architecture recovery and cleanup findings

Status: **PROPOSED, awaiting independent review.** Prepared 2026-11-30 by CHARLIE Claude (coordinator
session) against `main` `1335daa91d5f682acd193e187606ead88997037f`. Read-only discovery plus this one
documentation PR; nothing was deleted, merged, deployed or migrated.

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
| C5 | CLAUDE.md names `docs/plans/2026-06-01-mira-master-architecture-plan.md` "PRIMARY FOCUS … every session must align". That file's own header says "Status: DRAFT — planning only". #6278 proposes another master plan, and root `PLAN.md` (2026-11-09) is a third "plan". | **Decision for Mike**: which plan is primary. Until then, nothing is renamed. | Mike |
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
blocks new worktrees and builds. The full dry-run manifest, with recovery paths, stays on CHARLIE at
`~/MIRA/.planning/2026-11-30-phase0/C-CHARLIE-CLEANUP-MANIFEST.md` (gitignored; it names personal
application data). **Nothing has been executed.**

Proposed, each reversible and each needing Mike's yes:
- **C1** Auto-reap 6 worktrees the existing reaper already classifies as safe (merged/pushed, clean, idle):
  ~3.5 GiB. Ignored files are tarred first; recovery via the reaper's manifest.
- **C2** Regenerable caches (Codex runtimes, Playwright, Homebrew): ~3–5 GiB.
- C1 + C2 ≈ 7–8 GiB, which brings free space to about 14 GiB.
- **C6 shared checkout:** commit its 3 modified and 121 unique untracked files (of 257 untracked, 136 are
  byte-identical to main) to a local, never-pushed `archive/shared-checkout-2026-11-30` branch, then detach
  the checkout at `origin/main`. This fixes the stale-instructions problem in §3 for every session.

Preserved, not proposed: all 10 stashes; dirty or unpushed worktrees; Codex worktrees; the `default`
Colima profile and its named volumes (including the protected retrieval bench); credentials; databases.

## 7. Effect on the #6278 master plan (not edited here)

- Add C1/C2 (#4761) and C5 (which plan is primary) to its decision list. C5 decides whether #6278 is
  the master plan or must be reconciled with the June draft and `PLAN.md`.
- Backlog additions: the #5543 owner check (graph correctness), and the #5569 overlap check before the
  #1876 repair (mission M2).
- The DELIVERY.md pointer for this document is a one-line follow-up once #6278 merges. Both PRs would
  otherwise insert at the same line.

## 8. Repository change in this PR

- `PLAN.dst.md` → `docs/archive/PLAN.dst.md` (renamed, content unchanged; no inbound references on main,
  `git grep -F PLAN.dst.md`; no open PR touches it). Provenance is the git rename itself.
- Deliberately **not** moved: root `HANDOFF.md` (about 28 files reference that name, and
  `docs/archive/handoffs/HANDOFF.md` already exists); `docs/HANDOFF-mnb-phase-{1,2}.md` (their only
  references are historical log lines in `docs/context/PROGRESS.md`, which should not be rewritten).
  Both are DEFER.

## 9. Decisions for Mike

1. Shared checkout (C6): archive-branch its unique files and detach it at `origin/main`. Yes or no.
2. Disk C1 + C2 (~7–8 GiB, reversible). Yes or no.
3. C5: which plan is primary. A = #6278 becomes the master plan, and the June draft and `PLAN.md` are
   archived with pointers. B = keep the June plan primary and fold #6278 under it.
4. C3/C4: refresh THEORY_OF_OPERATIONS and name the one canonical PRD (can wait).
