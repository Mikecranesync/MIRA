# MIRA Voice · Twilio setup · 2026-12-17

Implementation [#6591](https://github.com/Mikecranesync/MIRA/pull/6591) · Specification [#6592](https://github.com/Mikecranesync/MIRA/pull/6592) · [Reusable procedure](../../.claude/skills/capture-app-workflow/SKILL.md)

## Verified in Console

- The trial was suspended for insufficient funds. Its recharge link returned a missing page. The upgrade flow worked. The owner completed payment after selecting a $20 starting balance with recurring recharge declined. Twilio confirmed upgrade. The current balance and recharge setting were not independently rechecked.
- Active inventory was empty. The 407 search had no results. After owner approval of recurring cost and emergency terms, Twilio confirmed purchase of the US local voice number ending 0010 at $1.15/month plus usage. No emergency address was configured in this session. No emergency test calls.
- The owner approved the account-wide AI addendum. Voice settings saved and reloaded as enabled. The inbound target still showed the Twilio demo. No live MIRA conversation or test-call spend was verified.

## Next owner — Antigravity on CHARLIE

Work on #6591, branch `feat/mira-voice-conversationrelay`. Fetch the latest head first. Reviewed baseline `263d4cde`. Keep #6592 (`docs/mira-voice-specification`) for specification updates. Do not merge or change production.

1. Recheck actual number and route in Console. Reuse the dedicated line. No additional purchases. Store credentials only in the isolated voice secret store. Confirm the public HTTPS and WSS endpoints and signed request validation. Keep reports and previews private.
2. Follow the [Twilio replay checks](../../.claude/skills/capture-app-workflow/references/twilio.md). Test the wait-state one-word hazard, missing credentials and interrupted speech before changing routing. Verify rollback and restrict callers.
3. Coordinate a single route owner. Confirm remaining test budget with the owner ledger. The original authorization allowed up to $2 total for test calls. This record grants no spending authority. Run real calls within remaining approval and reconcile charges.
4. Commit implementation and tests to #6591. Post dated sanitized results with revision, deployment, route verification, call outcome, latency, cost, rollback status and blockers. Update this workflow PR with any new procedural learning. Keep the number, credentials, raw transcripts and private endpoints out of GitHub.

## Replay review

Desk checks only. New account leads to owner billing handoff. Existing line skips purchase. Uncertain purchase requires inventory read-back. Demo routing keeps call readiness open. Independent browser replay and live caller acceptance remain pending.
