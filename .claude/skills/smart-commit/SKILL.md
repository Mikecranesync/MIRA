---
name: smart-commit
description: >-
  Stage the files you changed and write a conventional commit message. Run only when a person explicitly asks (manual-only).
# Manual-only: commits on the current branch; run only when a person asks. Never auto-invoke.
disable-model-invocation: true
---

0. Run only in a checkout this session owns (its own worktree). In a shared checkout another session can stage files
   between your review and the commit, so stop and ask instead.
1. Run `git diff` and `git status` to understand exactly what changed
2. Write a conventional commit message following CLAUDE.md commit convention:
   - `feat:` new feature
   - `fix:` bug fix
   - `security:` security hardening
   - `docs:` documentation only
   - `refactor:` code restructuring, no behavior change
   - `test:` tests only
   - `chore:` build system, deps, tooling
   - `BREAKING:` breaking change (use with another type)
3. First check `git diff --cached`: if anything is already staged that you did not stage, stop and ask. Stage only your
   own changes, named explicitly: `git add <path> <path>`. When a file also holds someone else's edits, stage your
   hunks non-interactively (`git diff <path>` to a patch file in the scratchpad, cut it down to your hunks, then
   `git apply --cached <patch>`); otherwise stop and ask. Never `git add -A` or `git add .` (`.claude/rules/session-discipline.md` §3). Read the full `git diff --cached`
   before committing; if you cannot tell your hunks from other work, stop and ask.
4. Run `git commit -m "<message>"` and stop. **Do not push.** Publishing goes through a feature branch and a PR
   (`ship-pr` skill), never straight to main.
5. If `.planning/STATE.md` exists in this checkout, update it — mark completed task, set next task
