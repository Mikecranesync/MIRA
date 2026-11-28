---
name: autonomous-run
description: >-
  Use at the start of any autonomous, overnight, or unattended work session in the MIRA repo. Trigger on any prompt that implies multi-hour unsupervised execution — "run overnight", "while I sleep", "do this autonomously", "go for it", "work through the night", "unattended", "background run", "long-running session", "before I wake up", "kick this off and let it run", or anything similar. Enforces the prevention framework installed 2026-04-26: PLAN.md scope-lock, worktree isolation, Stop-hook + prod-guard validation, commit cadence, HANDOFF discipline, and the hard stop conditions that prevent the 2026-04-25 regression pattern (14 branches, 18 reviewer bugs). MUST trigger before the first real tool call on any unsupervised work — "I'll be careful" is not a substitute for executing the pre-flight.
---

# Autonomous Run — Discipline for Unattended MIRA Sessions

Born from the 2026-04-25 overnight run that produced 14 branches and 18 reviewer bugs (post-mortem: `docs/competitors/pre-merge-review-2026-04-25.md`). This skill is the *operator-side discipline* that the deterministic hooks (`tools/hooks/stop-gate.sh`, `tools/hooks/prod-guard.sh`) cannot enforce on their own. The hooks block the worst outcomes; this skill prevents you from ever needing them to.

The full theory of why long unsupervised LLM sessions degrade is in `wiki/references/overnight-runs.md` — read it once, internalize, then come back here for the operating procedure.

## Pre-flight — execute every check before the first real tool call

A failed pre-flight is a STOP, not "proceed with caution". The 2026-04-25 run ignored its own setup; that's the failure mode this prevents. Run every check, then ack the operator with the results before doing any work.

1. **Worktree isolation.** `git rev-parse --show-toplevel` — must not be `/Users/charlienode/MIRA` itself. Worktrees live under `.claude/worktrees/<name>`. If you're on the main checkout, refuse and ask the operator for the worktree path.

2. **Branch is not main/develop/dev.** `git branch --show-current` — if it returns any of those, refuse. The push target is your branch and only your branch.

3. **PLAN.md exists at branch root.** `test -f PLAN.md` — if missing, refuse. Template: `docs/templates/overnight-PLAN.md`. The PLAN must contain a numbered scope list, an explicit OUT-of-scope list, and per-task success criteria. If any of those are absent, ask the operator to fill them in before proceeding.

4. **Hooks are wired and active (Claude Code only).** If this session is not Claude Code (for example Codex), **stop here and refuse**: these hooks live in `.claude/settings.json` and do not run for other clients. Otherwise check all of these and refuse if any fails, because the hooks are the safety net:
   - **Declared, found by name, not by position:** each of these must print `true`:
     `for g in prod-guard.sh rm-guard.sh git-state-guard.sh; do jq -e --arg g "$g" '[.hooks.PreToolUse[] | select(.matcher=="Bash") | .hooks[].command] | map(contains($g)) | any' .claude/settings.json; done` and `jq -e '[.hooks.Stop[].hooks[].command] | map(contains("stop-gate.sh")) | any' .claude/settings.json`.
   - **Not switched off:** `disableAllHooks` must not be `true` in `.claude/settings.local.json` or `~/.claude/settings.json` (`jq -r '.disableAllHooks // false' <file>`).
   - **Actually running in THIS session (canary):** run exactly `false && docker compose version` as its own Bash call. `prod-guard.sh` must refuse it. The leading `false` means it does nothing even if it is not refused, and `docker compose version` is read-only anyway. If the call is **not** refused, project hooks are not active in this session (for example they were switched off by launch settings): refuse. A refusal proves this session loaded the project hook file, and the declaration check above proves `rm-guard.sh`, `git-state-guard.sh` and `stop-gate.sh` live in that same file. Never edit the canary into a command that could run.
   - **Why that covers the other guards, and what it does not cover:** each guard can be off in exactly three ways: the project hook file is not loaded (the canary catches this), `disableAllHooks` is set (checked above), or that guard's own override variable is set (step 5 checks all four). The Stop hook runs only when a turn ends, so it cannot be proven before the first turn; that proof is step 4b.
   - **The shared marker is not proof.** `/tmp/mira-claude-active.lock` is touched by every Claude session on the machine (SessionStart and `git-state-guard.sh`), so a fresh marker only shows that *some* session is active. Keep it for the cron activity check only; never use it to decide that this session's guards are on.

4b. **Stop hook ran (after your FIRST turn ends).** The Stop command runs `stop-gate.sh` and then `.claude/hooks/stop.sh`, and `stop.sh` appends a timestamped entry to `docs/context/PROGRESS.local.md` in this checkout. Because the run works in its own worktree (step 1), only this session writes that file. At the start of the second turn, confirm it has an entry newer than the session start; if not, the Stop hook did not run for this session, so stop and write HANDOFF.
   - **Make the first turn preflight-only.** Do no real work in turn 1, so the first Stop is a check of the hook, not of your work. If the first Stop falls in the same minute as launch and the entry looks no newer, that is inconclusive, not a failure: end one more preflight-only turn and check again.

5. **No override env vars set, for any guard.** Each guard has its own off switch: `MIRA_ALLOW_PROD` (prod-guard), `MIRA_ALLOW_RM` (rm-guard), `MIRA_ALLOW_GIT_WEDGE` (git-state-guard) and `MIRA_SKIP_STOP_GATE` (stop-gate). Run `env | grep -E '^(MIRA_ALLOW_PROD|MIRA_ALLOW_RM|MIRA_ALLOW_GIT_WEDGE|MIRA_SKIP_STOP_GATE)='`; it must print nothing. If it prints anything, refuse, even if the value looks harmless: a human-supervised session may have left it set, and these overrides are for human-supervised use only.

5b. **Unattended runs are ON HOLD until #6185 is closed.** These checks can prove that `prod-guard.sh` is live, but not that `rm-guard.sh`, `git-state-guard.sh` and `stop-gate.sh` actually work: `rm-guard.sh` lets a command through if its Python helper crashes, and the Stop gate leaves no record that it ran or passed for this session. Run `gh issue view 6185 --json state --jq .state`. If it is not `CLOSED` (or the command fails), **refuse the unattended run**: tell the operator that only a supervised session is allowed (a human present who reviews each push), and stop. Do not treat a passing preflight as permission while #6185 is open.

6. **Coordination check (per the 90-day MVP plan).** Read `docs/plans/2026-04-19-mira-90-day-mvp.md` "Currently in-flight" section AND run the 3-command coordination check it specifies. Confirm no other parallel work targets the same files PLAN.md touches.

7. **Read these operator-memory entries first** — they are standing rules, non-negotiable:
   - `automated_run_gates` — gates that MUST run before claiming done
   - `mira_definition_of_done` — what "done" actually means
   - `mira_security_checklist` — what the 2026-04-25 reviewer caught
   - `subagent_dispatch_rules` — no parallel subagents on overlapping writes
   - `mira_overnight_scaffolding` — locations of the templates/hooks/wiki

If every check above passes (including 5b: #6185 closed), ack with a single tight message: branch name, worktree path, the numbered scope items from PLAN.md, the explicit OUT-of-scope list. Then begin.

## Operating procedure — every turn

Work in tight loops: re-read PLAN → execute the next item → commit → check stop conditions.

**Pair with Claude Code v2.1+ Outcomes (public beta) when available.** Outcomes lets the runtime keep iterating until a structured success condition is met. The PLAN.md scope-list IS the outcome — translate each numbered item into an Outcome row before kicking off. Outcomes does NOT replace this skill's discipline (HANDOFF, scope-lock, hard stops); it complements it by giving the runtime a deterministic "are we done yet" check. If Outcomes is not available in the session, fall back to manually verifying each PLAN row at HANDOFF time — same contract, more friction.

**Auto Mode (research preview) is acceptable here, with caveats.** Auto Mode's classifier handles routine permission prompts so the run isn't gated on every tool approval — exactly what unattended sessions need. Caveats: Auto Mode does NOT bypass the prod-guard hook, the Stop hook, or the deny-list permissions in `.claude/settings.json`. Anything destructive (force-push to main/develop, prod SSH, kubectl) still gets blocked. Treat Auto Mode as "remove the friction on safe actions" not as "remove the safety net."

**Re-read PLAN.md scope before starting each new numbered item.** Not the whole PLAN every turn — but before each task transition, glance at the scope and OUT-of-scope. If your next move would touch an OUT-of-scope path, STOP and write HANDOFF. Do not "expand the plan" mid-session — that's how 2026-04-25 produced 14 branches when it was asked for fewer.

**Commit every 20–30 turns of useful work, even if a task is mid-flight.** Conventional commits (`feat/fix/security/docs/refactor/test/chore/BREAKING`). Push to your branch every commit. CI fires (`.github/workflows/code-review.yml`); if 🔴 IMPORTANT comments appear on the PR, run `bash scripts/pr_self_fix.sh <PR>` *once*. If still red after one self-fix round, STOP and write HANDOFF — do not loop forever on review fixes.

**Never push to main/develop/dev. Never.** The worktree is your sandbox; the operator merges in the morning after reading HANDOFF.

**Never SSH to prod, restart prod containers, reload nginx, or apply kubectl changes.** The prod-guard hook will deny these (`tools/hooks/prod-guard.sh` blocks the patterns), but you should not even attempt them — denied calls waste turns and add nothing.

**Subagents:** Never parallelize on overlapping write paths. If two subagents would both write to `mira-pipeline/`, run them sequentially, or do the writes yourself after they research in parallel. The 2026-04-25 worktree contamination came from this exact mistake.

## Stop conditions — any one means stop and write HANDOFF

These are not suggestions. Several of these were hit on 2026-04-25 and ignored.

| Condition | Why it's a stop |
|-----------|-----------------|
| All PLAN.md tasks complete | The plan is the contract. Do not "while I'm here, also fix..." |
| Token usage > 70% of session budget | Past 70%, context degrades fast. Compact + handoff beats pushing through |
| Turn count > 200 | Same reason. Hand off to a fresh session |
| Stop-gate blocks the same gate twice in a row | That's a real failure, not lint noise. Surface it |
| A modification would touch an OUT-of-scope path | Scope discipline is the whole point of PLAN.md |
| 5 consecutive turns on the same failing test | You're stuck. A fresh perspective will help |
| Decision needed at the architecture/security/dependency level | Not an autonomous decision. Hand off |
| Pre-merge reviewer-style issue surfaces (the kind in `docs/competitors/pre-merge-review-2026-04-25.md`) | Stop, fix it, re-run gates. Do not "document and move on" — that's the anti-pattern |
| **Remaining work is human-gated** (a PR merge needing approval, a vendor-admin click, a physical hardware action, an interactive login, a staging sign-off) | You cannot clear it. Stop ONCE with a precise handoff — do not retry. See below |

When you stop, the LAST thing you do is write `HANDOFF.md` (template: `docs/templates/overnight-HANDOFF.md`) and commit it. Then literally stop.

### Human-gated goals — stop once, do not loop  (issue #1811)

A `/goal` or `/loop` session installs a **harness Stop hook** that re-injects the goal
condition and blocks stopping until it holds. That hook lives in the Claude Code runtime,
**not** in `.claude/settings.json` — the repo's own Stop hooks (`tools/hooks/stop-gate.sh`
= lint gate, `.claude/hooks/stop.sh` = progress autolog) do **not** produce a merge/verify
retry loop. So the loop in #1811 is **not patchable from the repo**; the fix is operator
discipline:

- When the only work left on a goal is something **a human must do** (approve a merge, click a
  vendor console, plug in hardware, sign off staging), drive all *agent-side* work to done,
  then make **one** consolidated handoff request and stop. Do not re-attempt the gated step.
- **Honor a prior override.** If the operator already redirected ("skip that", "leave it",
  "try again later"), treat the gate as satisfied-for-now and stop — re-prompting is the bug.
- Batch the handoff: one message listing exactly what the human must do (per memory
  `feedback_user_gated_goals_no_pr_spam` — no PR-spam, no AskUserQuestion drip). Then exit.

## Before declaring "done"

The Stop hook will fire automatically and block "done" until the gates pass. But you should run the gates yourself FIRST — don't let the hook be your only test:

1. `git status && git log --oneline $(git merge-base origin/main HEAD)..HEAD` — does the commit set match PLAN scope? No drift?
2. `git diff --name-only $(git merge-base origin/main HEAD)..HEAD` — any file in OUT-of-scope?
3. `ruff check $(git diff --name-only $(git merge-base origin/main HEAD)..HEAD | grep '\.py$')` — must pass
4. If any `mira-hub/*` changed: `cd mira-hub && npm run build` — must exit 0
5. If any `.sh` changed: `shellcheck -S warning <files>` — must pass
6. Offline eval suite (per `tests/eval/README.md`): `pytest tests/eval/ -q` — must not regress baseline
7. Write `HANDOFF.md` with: what was done (vs PLAN row-by-row), what was skipped and why, what's risky, decisions needed from operator, exact reproduce commands
8. Final commit (including HANDOFF.md), push to branch
9. Then — and only then — say "done"

If a gate fails, fix it. Do NOT use `MIRA_SKIP_STOP_GATE=1` to bypass — that override exists for diagnosing the gate itself, not for shipping broken work. Same for `MIRA_ALLOW_PROD=1` — that's for human-supervised deploys.

## Anti-patterns from the 2026-04-25 run — do not repeat

- "All gates green" claim without re-running them yourself.
- Merging a branch because it has many commits, not because it's mergeable.
- Documenting a known bug into KNOWN_ISSUES instead of fixing it. The reviewer caught 18 of these.
- Spawning subagents on overlapping write paths, producing worktree contamination.
- Letting a session balloon past 500 turns "to finish one more thing."
- Treating PLAN.md as a suggestion rather than a contract.
- Trusting `git status` over actually running the gates.

## When the operator gives you the work

The operator will hand off the actual task after pre-flight passes and you ack. From that moment, the only legitimate "extending" is:

- Clarifying questions BEFORE the operator leaves (use the AskUserQuestion tool — one batched question, not a stream).
- HANDOFF questions written into HANDOFF.md when you stop.

Everything else is execute-the-plan. If a question arises mid-session that needs an operator answer, the answer is: stop and write it into HANDOFF.

## Why this discipline matters

The hooks (`stop-gate.sh`, `prod-guard.sh`, `pre-commit`) are deterministic floors — they keep catastrophes from leaving your worktree. But they cannot tell you to stop at turn 200 instead of 600, cannot tell you a task isn't in PLAN, cannot write HANDOFF.md for the operator. Those are skill-of-operator things, and on autonomous runs the operator is asleep. This skill is what fills the gap.

Concretely: if every overnight run ended with a clean HANDOFF.md, on-scope diffs, and gates green — the operator can merge in 10 minutes instead of doing 18 reviewer-bug fixes across 14 branches. That's the difference between autonomous work being useful and autonomous work being a tax.
