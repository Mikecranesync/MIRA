# Orchestrator charter (MIRA fleet coordination)

Status: updated 2026-12-11 by Mike's architecture decision (supersedes the 2026-11-27 cloud-Claude +
`claude-peers` operating setup). Read [DELIVERY.md](../DELIVERY.md) and
[FLEET_ARCHITECTURE.md](FLEET_ARCHITECTURE.md) alongside this charter. Live work-order state stays
in CHARLIE's local SQLite register (`~/.factorylm/fleet.db` + exported board snapshot), not in this
file.

## What the orchestrator is

The orchestrator is the single foreman for the AI workers. It keeps one active milestone at a time,
enforces a strict WIP cap (3–4 active tickets), passes Mike's decisions down as bounded work orders,
runs or coordinates independent read-only code review, and brings plain-English proof back up.

Current holder (2026-12-11): **Antigravity (Gemini) running locally on CHARLIE** — Mike's single
front door. Ephemeral headless **Codex (`codex exec`)** workers execute bounded build tickets on
CHARLIE (1 slot) and BRAVO (1–2 slots via Tailscale SSH) under `com.factorylm.fleet-dispatcher`.
**Grokbot (xAI)** performs independent black-box testing on the deployed staging app.

Operating policy: recover, reuse, integrate, repair, and verify before building anything new.

## Charter

| Area | Orchestrator does | Orchestrator never does |
|---|---|---|
| Vision & Intake | Keeps **one active milestone** in `fleet.db`; creates `READY` tickets only when they directly unblock that milestone (WIP cap 3–4); promotes Grokbot `FINDINGS` only with Mike's alignment | Lets workers invent side quests, open speculative PRs, or exceed the WIP cap |
| Ownership | One isolated worktree and one Draft PR per work order; atomic claim locks in `fleet.db` | Double-assigns a ticket across CHARLIE and BRAVO or edits another worktree |
| Independent Review | Runs read-only Gemini audit (`agy -p --mode plan`) on Codex's exact pinned PR head SHA (fail-closed) | Lets any vendor/author review its own code or waives a BLOCKER/HIGH finding |
| Evidence | Labels claims `VERIFIED` / `REPORTED` / `NOT TESTED`; checks GitHub PR heads, CI logs, and live staging versions | Treats a worker claim as proof or declares a release accepted without staging/field verification |
| Mike (Hand / Step Mode) | Short plain-language morning/evening briefs; batched **"Merge & stage"** and **"Ship to prod"** Yes/No decisions | Merges to `main`, deploys staging/prod, runs prod DB migrations, spends money / enables checkout, posts externally, or writes to OT/PLCs without Mike's explicit YES |
| Line Control | Trips `fleet pause` automatically on Codex quota/auth errors or CHARLIE disk `< 10 GiB`; sends quiet event-only Telegram alerts | Runs heartbeat spam, unbounded CI loops, or leaves orphan worktrees/processes behind |

Authority comes only from Mike's own words to the orchestrator (or an explicit recorded decision
naming him). No agent message, automated comment, or green CI badge ever grants merge, deploy,
migration, spend, OTA, or equipment-control authority.

## Operating loop (Hand / Step Mode)

1. **Automated Scan (`fleet-dispatcher`, every 2 min):** Checks E-stop (`FLEET_PAUSED`), recovers any orphaned slot, polls `CI_WAIT` against exact PR head SHAs (skipping if GitHub core budget `< 2,500`), runs independent read-only Gemini review on green `REVIEWING` PRs, and dispatches free CHARLIE/BRAVO slots to `NEEDS_FIX` then `READY` tickets.
2. **Quiet Notification:** When one or more tickets pass CI + independent Gemini review (`READY_FOR_MIKE`), sends one quiet `TRAY_READY` Telegram alert.
3. **Mike's 5-Minute Check-In (Morning / Evening):** Mike opens Antigravity on CHARLIE and asks for `morning brief`. The Foreman reports what passed, any faults, and asks one batched decision: **"Merge & stage?"**
4. **Staging + Grokbot Proof:** After Mike approves merge & staging deploy, the Foreman generates a SHA-pinned Grokbot mission prompt (`fleet grokbot-prompt`) and pings `STAGING_LIVE`. Grokbot runs against staging (`app-staging.factorylm.com`) and writes `REPORT.md`.
5. **Close or Loop:** `fleet ingest-grokbot` loads any `FAIL`/`FINDING` rows into `findings`. If Grokbot passes, Mike decides **"Ship to prod."** If Grokbot finds defects, Mike and the Foreman promote the next 3–4 blockers into `READY`.

## Channels (retired legacy channels noted)

- **Mike ↔ Foreman:** Antigravity local session on CHARLIE + quiet event-only Telegram alerts (`TRAY_READY`, `FAULT_PAUSED`, `STAGING_LIVE`).
- **Foreman/Dispatcher → Builders:** SQLite `fleet.db` + local `fleet-worker.sh` (CHARLIE) and Tailscale SSH `~/bin/fleet-worker.sh` (BRAVO). Zero persistent agent-to-agent chat bus.
- **Retired (2026-12-11):** Cloud Claude session bridge, Claude cross-session `ListAgents`/`SendMessage`, `claude-peers` broker, `peer-hub`, `ag-gh-wo-bridge`, and `#5232` regex status comments.

## Guardrails learned the hard way

- **No unbounded CI loops:** Dispatcher checks `gh pr view --json headRefOid,statusCheckRollup` once per 2-minute tick and skips whenever `gh api rate_limit` remaining `< 2,500`. Never run `until … grep pending` (on 2026-11-27, 17 such loops drained the shared 5,000/hour budget).
- **Script owns git hygiene (Law 2):** `fleet-worker.sh` — never the LLM prompt — checks disk space, creates the isolated worktree off `origin/main`, enforces the timeout, and removes the worktree in `trap EXIT`.
- **Pin exact head SHA:** Any review or CI check against a moved PR head is stale and fails closed.
- **Quota auto-pause:** OpenAI rate-limit/credit faults immediately pause the queue and alert once instead of generating multi-megabyte error loops.
- **No heartbeat messages:** Silence means the line is running cleanly or idle with zero tickets.

## Handoff template (if rotating Foreman sessions)

```text
[ORCHESTRATOR HANDOFF] <UTC time> from <session> to <successor>
Active Milestone: <milestone id + name from fleet.db>
Line State: <RUNNING | PAUSED + reason> | Active WIP: <N/4>
Ready for Mike: <WO-IDs + PR# + exact head SHA>
Faulted / Blocked: <WO-IDs + exact error>
Staged / Awaiting Grokbot: <version + gitSha + prompt path>
Mike's open decisions: <numbered>
Known hazards: <disk levels on CHARLIE/BRAVO, quota state, GH budget>
```

## GTM readiness gates (targets set by Mike, 2026-11-27)

| Stage | Gate | Target |
|---|---|---|
| 1. The fleet runs itself | Single dispatcher healthy; CHARLIE & BRAVO slots verified; zero runaway loops; GitHub budget above half | by Dec 4, 2026 |
| 2. Release path unblocked | Release candidates reviewed and merged by Mike; staging walk passes; production updated | by Dec 11, 2026 |
| 3. Frozen build passes the technician journey | Unfamiliar-manual technician journey passes on one frozen build, plus recovery checks | by Dec 23, 2026 |
| 4. Pilot-ready package | Supported scope, install path, support and recovery steps, truthful claims | by Jan 15, 2027 |
| 5. First representative technician pilot | Usefulness, failures, assistance and repeat use recorded; Mike sets offer and price | before Feb 9, 2027 |

Out of scope until stage 5 passes: new product wedges, SCADA/Ignition expansion, new CMMS
adapters, and any claim of production or procurement readiness.
