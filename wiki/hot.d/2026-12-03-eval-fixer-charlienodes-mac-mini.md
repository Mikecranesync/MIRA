# eval-fixer run — 2026-12-03 (charlienodes-mac-mini)

- Scorecard: 18/65 passing (27%)
- Action: issue-filed (comment on tracker #1876: https://github.com/Mikecranesync/MIRA/issues/1876#issuecomment-7369352612)
- Hard stop: 47 patchable failures across 3 files. 43 end in Errno 8. The cause is the stale graded checkout (`4306e091b`, 729 behind main), not code. Canary green ×3 on main. Verdicts identical to the 0106 card.
