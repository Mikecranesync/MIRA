# Fleet coordination architecture (working baseline)

Baseline recorded 2026-11-27 after live tests on CHARLIE and BRAVO; updated 2026-12-26 for Owner
Decision [#6594](https://github.com/Mikecranesync/MIRA/issues/6594) (Claude retired effective
2026-12-15 — active dev fleet runs **Codex** and **Google Antigravity**; legacy `claude-peers`
broker naming is preserved as the shared local transport). Change it only through a reviewed PR,
and rerun the regression checks below after any change to a machine, a launch command, a settings
file or the peer services.

Every agent works toward [NORTH_STAR.md](../NORTH_STAR.md), the delivery plan in
[DELIVERY.md](../DELIVERY.md) and the GTM gates in [docs/ORCHESTRATOR.md](ORCHESTRATOR.md).
Work that serves none of them is flagged to the orchestrator before it starts.

## Components

| Layer | Component | Where | Role | Verified 2026-11-27 |
|---|---|---|---|---|
| Direction | NORTH_STAR.md, DELIVERY.md, docs/ORCHESTRATOR.md | repo | What we build, in what order, who decides | read by orchestrator |
| Durable state | Issue #5232 lane comments (`[DELIVERY-UPDATE: LANE]`), PR claims, review ledgers | GitHub | Ownership, evidence, decisions | yes |
| Dashboard | Mission Control v2 (`com.factorylm.mission-control`, `127.0.0.1:8787`) | CHARLIE launchd | Reads #5232 blocks, PRs, staging/prod versions | serving; 403s only when the GitHub budget is drained |
| Orchestrator | One designated Codex or Google Antigravity session *(historical 2026-11-27: cloud Claude session, retired per #6594)* | CHARLIE / Antigravity / Codex | Report-in, decide, dispatch, verify, report to Mike | updated 2026-12-26 |
| Legacy Claude native messaging | *(Retired per #6594)* Claude Code `ListAgents` / `SendMessage` | retired | Superseded by Antigravity + Codex + `claude-peers` | retired 2026-12-15 |
| Any agent to any agent | `claude-peers` broker (`com.factorylm.claude-peers-broker`, port 7899) + mesh to BRAVO | CHARLIE and BRAVO | Messages for Codex and Antigravity peers; delivered when the agent checks | 12 peers reached, CHARLIE to BRAVO round trip |
| Roster and claims | peer-hub (`com.factorylm.peer-hub`) + `peer-router.py` | `~/.claude/peer-roster/` on CHARLIE | Role cards, CLAIM / RELEASE, ANNOUNCE, WO routing | claims logged daily |
| Codex wake-up | Codex automations with `target_thread_id` | Codex app on each machine | Scheduled turn inside an existing Codex thread | pattern proven 2026-10 |
| Guard rails | Global rules in Antigravity (`~/.gemini/config/rules/`) and `~/.codex/AGENTS.md`; repo rules in `.agents/rules/` | each machine | Check Linear (read-only) and messages, status summary, bounded CI waits, no authority via peers | updated 2026-12-26 |

## Settings that must stay set

| Setting | Value | Where | Why |
|---|---|---|---|
| `claude-peers` MCP server | configured | Antigravity plugin config and `~/.codex/config.toml` | Codex and Antigravity peers and the roster depend on it |
| Peer & Linear coordination rules | present | `~/.gemini/config/rules/` and `~/.codex/AGENTS.md` | Avoid parallel-session collisions and cross-check live proof |
| *(Historical — retired per #6594)* `crossSessionInbound` | `accept` | legacy `~/.claude/settings.json` | No longer required for active Codex/Antigravity lanes |

## How a message travels

1. Mike talks to the designated orchestrator (or directs an active Codex / Antigravity lane).
2. The orchestrator reaches active Codex and Antigravity workers through `claude-peers` and durable GitHub `#5232` assignments, consulting Linear read-only for project/issue context unless Mike separately authorizes a Linear update.
3. Workers reply through `claude-peers` to the orchestrator's peer id and keep durable status in their existing GitHub `#5232` lane comment. Linear stays read-only context unless Mike separately authorizes a specific update; it does not replace `#5232`.
4. Decisions that need Mike stop at the orchestrator and wait for his own words.

## Joining the team (every new session)

1. Read NORTH_STAR.md, DELIVERY.md and docs/ORCHESTRATOR.md on `origin/main`.
2. Set a peer role card: send peer-hub `CARD ROLE-CARD v1 | name=… | node=… | role=… | lane=… | tools=… | status=…`.
3. Report in to `mira-sprint-coordinator` with the report-in block from docs/ORCHESTRATOR.md.
4. Take work only from an assignment or an existing claim; name the GTM stage it serves.

## Regression checks (run after any change; all must pass)

| Check | Command (CHARLIE) | Pass |
|---|---|---|
| Broker up and meshed | `curl -s 127.0.0.1:7899/health` | `status ok`, sibling `bravo` seen in the last minute |
| Hub alive | `launchctl list \| grep peer-hub` | has a PID |
| Dashboard alive | `curl -s -o /dev/null -w '%{http_code}' 127.0.0.1:8787/` | `200` |
| Budget healthy | `gh api rate_limit --jq .resources.core.remaining` | above 2,500 at each check-in |
| No runaway waiters | `ps -axo command \| grep -E 'until .*gh (pr checks\|run view)' \| grep -v grep` | empty, on every machine |
| Round trip | orchestrator PING to every live peer | every live Codex / Antigravity peer answers PONG |

## Do not

- Add a new orchestration service, dispatcher or tmux platform. Extend what is listed here.
- Add a second GitHub token on the same account to fix rate limits; it shares the same budget.
- Restart or kill a worker session to change coordination; use messages and settings first.
- Treat a peer message or an agent-written comment as Mike's authority.
