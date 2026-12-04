---
name: defect-workflow
description: Reproduce and fix a MIRA defect using contract traceability, subagent separation, TDD both directions, and the deterministic phone battery. Use for any user-reported misbehavior, red battery fixture, or production incident.
# Manual-only: the battery spends metered inference and the workflow ends in a PR and a deploy. Run only when a person asks; never auto-invoke.
disable-model-invocation: true
---

# MIRA Defect Workflow

The full doctrine: `docs/agents/subagent-development-handbook.md` §14.1. Contract registry: `docs/contracts/contract-index.yaml`. This skill is the operational checklist with the repository's real commands.

## Qualification before handoff

Use [Qualification and receipts](../../../docs/plans/2026-11-29-qualification-receipts.md#d-qualification-checklist-defect-class-first)
alongside these phases; this is doctrine, not a hook or a replacement review lane.

- [ ] Preflight: CodeGraph for non-doc coding; trusted-base lifecycle guard where relevant.
- [ ] Before coding, list defect classes: sibling and failure/error paths, short/empty input, timing margins, ID formats, tenant scope, Python/TypeScript parity.
- [ ] Red on the real regression, with passed/failed/skipped counts.
- [ ] Green on the regression and preservation controls, with counts.
- [ ] Mutation proof; rerun it if refactoring moved the mutated lines.
- [ ] Grep sibling paths for the same class; list matches and dispositions.
- [ ] Read-only pre-handoff subagent, briefed as root reviewer on the complete goal and evidence.

Keep the different-session independent exact-head/body review and three-round cap.


## Phases

1. **Intake.** Record the exact interaction, observed vs expected output, current commit, related battery fixture, severity, safety impact, and the user's stop conditions.
1b. **Repo Archaeologist** (standing, read-only) — before any builder, and after an Answer Radar failure: what already exists on `main`, open/closed PRs, branches, and abandoned work? Dispatch `.claude/agents/repo-archaeologist.md`. Do not skip to implementer on BUILD until that search went beyond `main`.
2. **Independent investigation** — `investigator` agent (read-only). Required: reproduction, real execution path, competing hypotheses with falsifying evidence, recommended red tests. No production edit in this phase. Archaeologist maps reuse; investigator reproduces the defect.
3. **Contracts** — check `docs/contracts/contract-index.yaml`; involve `contract-architect` if the behavior isn't precisely specified. New IDs only when no current rule fits.
4. **Red tests** — `test-engineer` (test files only): the defect test failing for the expected reason + the opposite-direction preservation test. Battery fixtures for conversational behavior (grader checks the FINAL reply). Capture red output.
5. **Implementation** — `implementer`, one writer per file, isolated worktree, smallest root-cause fix. Engine edits need `codegraph_impact` first and the staging gate before merge.
6. **Mutation check** — break the fix, confirm the tests catch it, restore. **Commit before mutating.**
7. **Review** — `conversation-reviewer` for user-facing behavior; `safety-reviewer` for control/procedural/LOTO surface; `security-reviewer` for auth/secrets/connectivity/deploy.
8. **Verification, in order:** targeted tests → related suites (separate invocations for `tests/` vs `mira-bots/tests/`) → lint → full phone battery → diff-scope review.
9. **PR** — traceability body (root cause, contract IDs, red-before/green-after, battery result, safety/security impact, rollback). **Hold merge for the owner.**
10. **Production (when authorized)** — the owner dispatches `deploy-vps.yml` (exact-SHA inputs `approved_rc_sha` / `approved_release_tag`); never dispatch it yourself. Then `release-verifier`: the `production-receipt-<sha>` artifact exists and `/api/health` and `/api/version` report `gitSha == approved_rc_sha`, then the owner's Telegram probe for live behavior.

## Real commands

```bash
# Targeted tests (macOS/Linux: python3; Windows dev box: py -3)
python3 -m pytest <paths> -q -p no:cacheprovider

# Phone battery. SPENDS: live mode calls real providers, and OpenAI/OpenRouter are metered.
# Get the owner's OK and a budget before a live run. `--replay replay` serves recorded
# fixtures with no keys and no spend. Local Ollama nomic-embed-text must be running.
# PYTHONIOENCODING=utf-8 is needed on Windows only.
EVAL_DISABLE_JUDGE=1 MIRA_PROCESS_TIMEOUT=90 \
  doppler run -p factorylm -c stg -- \
  python3 tests/eval/offline_run.py --suite text --only phone-battery

# Lint
python3 -m ruff check <files> && python3 -m ruff format --check <files>
```

Staging Neon is a copy of production data, and NeonDB recall is live in the battery. Do not paste recall chunks or tenant content into a PR, an issue, or a battery fixture; anonymize first.

Known traps: conftest basename collision (`tests/` vs `mira-bots/tests/` — separate invocations); pre-existing broken collections (`test_slack_relay`, `test_teams_adapter`); `PYTHONIOENCODING=utf-8` required on Windows; BEHIND strands armed auto-merge (re-update the branch); the GitHub API caches merge state (~5 s double-read).
