# eval-fixer run — 2026-11-29 (charlienodes-mac-mini)

- Scorecard: 18/65 passing (28%)
- Action: issue-filed (comment on #1876: https://github.com/Mikecranesync/MIRA/issues/1876#issuecomment-7251590751)
- Same provider outage as since 2026-10-10: 43/47 replies are `[Errno 8]` from the Open WebUI fallthrough after Groq 400 / Together 402. Hard stop (47 > 15, 3 clusters); no patch. Provider-health canary is now green on main, but the eval grades `~/MIRA` @ `4306e091b` (708 behind main), so the score reflects a stale branch.
