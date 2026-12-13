# Fleet coordination architecture (v2 — three-vendor baseline)

Baseline updated 2026-12-11 (owner decision by Mike; replaces the 2026-11-27 Claude + `claude-peers`
multi-daemon setup). Change this architecture only through a reviewed PR, and rerun the regression
checks below after any change to a machine, dispatcher script, or settings file.

Every work order serves [NORTH_STAR.md](../NORTH_STAR.md), the active milestone in
[DELIVERY.md](../DELIVERY.md), and the GTM gates in [docs/ORCHESTRATOR.md](ORCHESTRATOR.md).
Workers never invent side quests or open speculative PRs outside the single active milestone.

## Three-vendor separation of duties

No vendor grades its own homework:

1. **Antigravity (Gemini, local on CHARLIE)** — Mike's **1 persistent Foreman** + **independent read-only code reviewer** (`agy -p --mode plan --json-schema`). Plans bounded work orders, enforces the single active milestone, audits Codex diffs read-only, and prepares batched morning/evening approvals.
2. **Codex (`codex exec --ephemeral`)** — **ephemeral headless builders** on CHARLIE (1 slot) and BRAVO (1–2 slots over Tailscale SSH). Each job spawns in a clean script-managed git worktree off `origin/main`, implements one bounded work order, runs tests, opens/updates a Draft PR, and its worktree is deleted automatically on exit.
3. **Grokbot (xAI)** — **independent live staging tester**. Exercises the deployed staging app (`app-staging.factorylm.com`) from a technician perspective with a SHA-pinned mission prompt; `FAIL` and `FINDING` verdicts ingest into the Fleet `findings` inbox and never become `READY` work orders until promoted by Mike/Foreman.

## Components (1 dispatcher replaces 9 legacy daemons)

| Layer | Component | Where | Role |
|---|---|---|---|
| Direction | `NORTH_STAR.md`, `DELIVERY.md`, `docs/ORCHESTRATOR.md` | repo | Long-term vision, authority boundaries, GTM gates |
| Single Queue (SSoT) | SQLite state register (`~/.factorylm/fleet.db`) + auto-exported `FLEET_BOARD.md` snapshot | CHARLIE | Atomic claims, strict 1 active milestone lock, mechanical WIP cap (3–4), findings inbox, event audit trail |
| Operator HMI | `fleet status` CLI + read-only web view (`127.0.0.1:8788`) | CHARLIE | 3-second plain-English view of line state, slot busy/idle status, Ready-for-Mike tray, and faults |
| Foreman & Code Auditor | Antigravity (Gemini) local session + `review_runner.py` (`agy -p --mode plan`) | CHARLIE | Single human front door; independent exact-head read-only code audit (fail-closed) |
| Dispatcher | `com.factorylm.fleet-dispatcher` (`~/Services/fleet/dispatcher.py`) | CHARLIE launchd | One 2-minute scan loop: recovers orphaned slots, polls `CI_WAIT` (budget-gated), runs Gemini review, dispatches free CHARLIE/BRAVO slots |
| Ephemeral Workers | `fleet-worker.sh` (`~/Services/fleet/` on CHARLIE, `~/bin/fleet-worker.sh` on BRAVO) | CHARLIE + BRAVO (Tailscale SSH, zero daemons on BRAVO) | Checks free disk (`>= 10 GiB`), creates/removes isolated git worktree via `trap EXIT`, runs bounded `codex exec --ephemeral`, detects quota/auth faults, emits structured `FLEET_RECEIPT_JSON` |
| Quiet Alerts | `telegram_alert.py` (reuses existing Hermes Telegram credentials) | CHARLIE | Event-only pings on 3 events: `TRAY_READY`, `FAULT_PAUSED`, `STAGING_LIVE` (zero heartbeats) |
| Code & CI | GitHub PRs + Actions | GitHub | Code diffs, hosted CI checks, exact-head review comments, staging/prod workflows (not a makeshift task database) |

## Mechanical interlocks (enforced in code, not honor-system prompts)

1. **One Active Milestone:** SQLite partial unique index prevents more than one `ACTIVE` milestone at a time.
2. **WIP Cap (`3–4` tickets):** `fleet add` / `fleet promote` refuses new `READY` work orders once active WIP (`READY`, `BUILDING`, `CI_WAIT`, `REVIEWING`, `NEEDS_FIX`, `READY_FOR_MIKE`) reaches the cap.
3. **One E-Stop for Both Macs:** `fleet pause` writes both `fleet.db` and `~/.factorylm/FLEET_PAUSED`, halting CHARLIE and BRAVO dispatch immediately.
4. **Disk Floor Guard:** Every worker run checks free disk (`>= 10 GiB` hard floor; `15 GiB` target) before creating a worktree and removes the worktree unconditionally in a `trap EXIT` block.
5. **Quota / Rate-Limit Auto-Pause:** Any Codex 429/quota/auth failure returns the ticket to `READY`, pauses the line cleanly, and sends one `FAULT_PAUSED` Telegram ping instead of retry-looping.
6. **Attempt Cap (`max_attempts = 2`):** A ticket that fails build, CI, or independent Gemini review twice transitions to `FAULTED` for operator review.
7. **GitHub Budget Guard:** CI polling skips whenever `gh api rate_limit` core remaining drops below `2,500`.
8. **Hard Human LOTO (Hand / Step Mode):** The dispatcher has zero merge, deploy, migration, checkout/spend, external-post, or OT-write paths. Mike approves batched **"Merge & stage"** and **"Ship to prod"** actions explicitly.

## Retired legacy layers (superseded 2026-12-11)

The following overlapping mechanisms from the 2026-11-27 baseline are retired and disabled at cutover (kept reversibly in archive, not run concurrently with `fleet-dispatcher`):
- Claude desktop/CLI worker mesh (`claude-peers-broker`, `claude-peers-orphan-reaper`, `peer-hub`, `peer-router`, `mira-doorbell`, `ag-gh-wo-bridge`, Claude cross-session `SendMessage`).
- Competing pollers/boards (`codex-board-runner`, `codex-peer-watcher`, manual `CODEX_BOARD.md` editing, `#5232` regex `[DELIVERY-UPDATE]` comment parsing, `mission-control`, `cao-server`).

## Regression checks (run after any fleet change; all must pass)

| Check | Command (CHARLIE) | Pass |
|---|---|---|
| Interlock unit suite | `/opt/homebrew/bin/python3 ~/Services/fleet/test_fleet.py` | all tests `OK` |
| Fleet state & slots | `fleet status` | prints active milestone, WIP count `<= 4`, slot status |
| BRAVO Tailscale worker | `fleet check-bravo` | `HOST=FactoryLM-Bravo.local`, `FREE_GIB >= 10`, `codex`, `gh`, `MIRA`, and `fleet-worker.sh` present |
| GitHub budget healthy | `gh api rate_limit --jq .resources.core.remaining` | above `2,500` |
| No runaway CI waiters | `ps -axo command \| grep -E 'until .*gh (pr checks\|run view)' \| grep -v grep` | empty on CHARLIE and BRAVO |
| Quiet alert channel | `fleet test-telegram --dry-run` (or live `fleet test-telegram`) | `ok: true` |

## Do not

- Re-enable retired `claude-peers` / `codex-board-runner` / `ag-gh-wo-bridge` daemons alongside `fleet-dispatcher`.
- Add a second queue, markdown table, or GitHub comment state machine competing with `fleet.db`.
- Allow workers to self-create tickets, self-review their own commits, or bypass the WIP cap.
- Treat any agent message, PR comment, or green CI check as Mike's authority to merge, deploy, spend, migrate, or write to OT.
