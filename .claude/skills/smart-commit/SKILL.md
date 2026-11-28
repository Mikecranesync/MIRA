---
name: smart-commit
description: >-
  Stage the files you changed and write a conventional commit message. Run only when a person explicitly asks (manual-only).
# Manual-only: commits on the current branch; run only when a person asks. Never auto-invoke.
disable-model-invocation: true
---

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
3. Stage only the files you changed, named explicitly: `git add <path> <path>`. Never `git add -A` or `git add .`
   (`.claude/rules/session-discipline.md` §3). Confirm `git diff --cached --name-only` lists only those files.
4. Run `git commit -m "<message>"` and stop. **Do not push.** Publishing goes through a feature branch and a PR
   (`ship-pr` skill), never straight to main.
5. Update `.planning/STATE.md` — mark completed task, set next task
