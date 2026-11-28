---
name: smart-commit
description: >-
  Stage all changes and write a conventional commit message. Run only when a person explicitly asks (manual-only).
# Manual-only: steps 3-4 run `git add -A` and push to main, which bypasses the
# PR + cross-review loop and session-discipline rule 3. Never auto-invoke.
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
3. Run: `git add -A && git commit -m "<message>"`
4. Run: `git push origin main`
5. Update `.planning/STATE.md` — mark completed task, set next task
