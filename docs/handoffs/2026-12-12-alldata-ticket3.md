# ALLDATA Ticket 3 — Codex CLI handoff

December 12, 2026 ET · CHARLIE · Stage 1, paid integrator access
Delivery plan revision 55e3e0ce3 · main 9d610bf954259606b9e6bbad3ad35948f06d4aeb

Mike is moving coordination to Codex CLI. This commit records recovery findings only. No Partner API implementation, tests, review, deployment or customer acceptance is claimed.

## Resume here

1. Run `git worktree list` and `git ls-remote origin 'refs/heads/*alldata*' 'refs/heads/*partner*'`. Check recent PRs and confirm ownership with growth-coordinator before starting a second implementation. The original Codex job was reported at `/tmp/alldata-ticket3`. This session could not locate that checkout, a matching PR, remote branch or stashed API files. A request for worker evidence went to growth-coordinator. No reply was verified at handoff. Work elsewhere remains possible.
2. Reuse any surviving work with its owner. Otherwise confirm rebuild scope with Mike. The isolated checkout at `/tmp/alldata-ticket3-recovery` holds this documentation branch. Use a separate feature branch from refreshed origin/main for code. Leave the primary checkout untouched.
3. Read the approved plan in the factorylm repo at `.planning/ALLDATA_MONETIZATION_PIVOT_2026-12-12.md`. Review MIRA PRs #6453, #6531 and #6555 for existing read-only tools, provenance and approved lookup behavior. Reuse `mira-hub/src/lib/i3x/auth.ts`, `mira-hub/src/lib/ip-rate-limit.ts` and `mira-hub/src/capabilities/oem-pack-lookup.ts` where applicable.

## Target and suggested proof

Meter authenticated GET requests to `/api/alldata/v1/faults`, `/api/alldata/v1/specs` and `/api/alldata/v1/crosswalk`. Check rejected keys, partner isolation, rate limits and usage accounting with offline fixtures. Verify structured, cited OEM results and exclusion of unapproved data and raw manual text. Report gaps before any rollout.

Ticket 4 is separate. [Benchmark PR 6556](https://github.com/Mikecranesync/MIRA/pull/6556) was open at a7e22870aed4658ac92e96a9e6ca502bf381f211 with 36 checks passed, one pending and no failures. Refresh before relying on that snapshot.

Leave parked-post-alldata work alone. No merge, deployment, production migration, paid review or direct primary checkout edits without Mike's explicit GO.
