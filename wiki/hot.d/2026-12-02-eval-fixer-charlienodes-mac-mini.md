# eval-fixer run — 2026-12-02 (charlienodes-mac-mini)

- Scorecard: 18/65 passing (28%)
- Action: issue-filed (comment on #1876: https://github.com/Mikecranesync/MIRA/issues/1876#issuecomment-7336532856)
- Hard stop: 47 patchable failures across 3 files. Cause is unchanged: the graded checkout is `fix/v3-composer-affordances` @ `4306e091b`, 729 behind main, and its router reaches only dead Groq/Together. 43 replies are Errno 8. Canary green ×3 on main.
