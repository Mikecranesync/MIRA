# Claude Code Retirement: Portability Map (CLAUDE-RETIREMENT-001)

Status: working document. Owner decision 2026-12-11 (PR #6537): Claude Code is cancelled by
2026-12-15; work moves to Codex and Antigravity. Claim: issue #5232 comment 7676673466.

This file contains **secret names only, never secret values**, and no passphrase. The repo is public.

## 1. Capability map

| Claude mechanism | Portable equivalent | Status |
|---|---|---|
| `CLAUDE.md` (root and `.claude/CLAUDE.md`) | `AGENTS.md` (map) plus `.claude/CLAUDE.md` as the binding product guide | Ported; `AGENTS.md` is the entry point for non-Claude agents |
| `.claude/rules/*.md` (27 files) | Every file named and summarised in `AGENTS.md` section 2; bodies stay in place and bind all agents | Ported (index); bodies unchanged |
| `.claude/skills/*` | `.claude/skills/*` (canonical), read by other agents through `.agents/skills/*` symlinks | Already portable; `python3 tools/skills_lint.py` |
| `.claude/agents/*.md` subagents | Prompt files runnable with `codex exec`; CHARLIE already uses `.codex/agents/*.toml` | Partly portable; per-role prompts need re-expression |
| `.claude/commands/*.md` | Runnable as prompt files by any agent that reads markdown | Portable as text; no auto slash-command loader outside Claude |
| `.claude/settings.json` PreToolUse guards | Tracked `.codex/hooks.json` (gitleaks, git-state, prod, rm, worktree-file guards) | Ported; canary verified (section 2) |
| `.claude/settings.json` PostToolUse (ruff, review hook) | Not mirrored yet; matcher and payload shape for file edits unverified in Codex | Open: decide per edit tool; ruff stays a CI and pre-commit gate |
| `.claude/settings.json` SessionStart and Stop hooks | Not mirrored | Open; `tools/hooks/stop-gate.sh` is the logic to reuse |
| Auto-memory (`~/.claude/projects/*/memory`) | Memory export in the private factorylm repo | Exported (624 files, gitleaks clean) to `knowledge/agent-memory/claude-export-2026-12-13/` in the private factorylm repo, draft PR Mikecranesync/factorylm#254 (merge is Mike's) |
| claude-peers MCP | Works with Codex through MCP config (CHARLIE config already wires it) | Portable |
| Plugins enabled in settings (superpowers, feature-dev, etc.) | No equivalent; skills that matter were copied into `.agents/skills` | Cannot migrate as plugins |
| Claude Code `/loop`, `/schedule`, Routines | Cron or launchd jobs calling the agent CLI | Replace with scheduled jobs |
| Subagent `isolation: worktree` | `git worktree add` in a script with `trap ... EXIT` removal (`.claude/rules/subagent-worktree-isolation.md`) | Portable as procedure |

**Cannot migrate as-is:** plugin marketplace skills, Claude-only slash command dispatch, the Claude
Code permission classifier, and the `Agent` tool's built-in agent types.

## 2. Codex hook verification (canary, scratch repo)

Verified 2026-12-13 with codex-cli 0.177.4 in a scratch git repo (not MIRA):

- Hooks load only when `features.hooks` is on (stable, default true) **and** the hook is trusted.
  Non-interactive runs need `--trust` for project config and `--dangerously-bypass-hook-trust` for
  hooks. For real use, a human trusts the project hooks once in the TUI (`/hooks`). This is a
  manual action for Mike; agents must not bypass trust in real sessions.
- Canary: a `PreToolUse` hook (`matcher: "Bash"`) dumped its stdin and exited 2 on the marker command.
  Codex printed `Command blocked by PreToolUse hook` and did not execute the command. Exit 2 blocks.
- Payload keys observed on stdin: `session_id`, `turn_id`, `transcript_path`, `cwd`,
  `hook_event_name` (`PreToolUse`), `model`, `permission_mode`, `tool_name` (`Bash`),
  `tool_input` (`{"command": ...}`), `tool_use_id`. The shape matches what the MIRA guards read
  (`.tool_input.command`), so the guard scripts needed no changes.
- The first canary attempt, without the trust flags, never invoked the hook and the command ran.
  A hook that silently does not run is a fail-open. Verify the hook fires before trusting it.

## 3. Remaining Anthropic dependencies (names only)

| Where | Name | Purpose |
|---|---|---|
| GitHub Actions secret | `ANTHROPIC_API_KEY` | CI jobs that call the Anthropic API |
| Doppler `factorylm/dev`, `stg`, `prd` | `ANTHROPIC_API_KEY` | Eval and PrintSynth carve-out (API billing, separate from any Claude Code subscription) |
| Doppler `factorylm/dev` | `CLAUDE_CODE_OAUTH_TOKEN` | Claude Code OAuth for CLI-driven jobs |
| Doppler | `CLAUDE_PEERS_*` | claude-peers broker configuration |
| Doppler | `IGNITION_MCP_CLAUDE` | Ignition MCP client name and credential |
| Prod compose (`docker-compose.saas.yml`) | `ANTHROPIC_API_KEY` passed to `mira-bot-telegram` and `mira-bot-slack` | Prod bot PrintSynth vision carve-out only; never diagnosis |
| Scripts (eval only) | `tools/crew/believability.py`, `mira-bots/tools/*`, `mira-core/scripts/*` | Offline eval; not on the chat path |
| `paperclip/` | requires the `claude` CLI | Blocked when Claude Code is cancelled; needs a replacement CLI |
| CHARLIE launchd `com.mira.eval-fixer` | `CLAUDE_CODE_OAUTH_TOKEN` (job unloaded) | Keep unloaded or re-point before reuse |
| CHARLIE launchd jobs `ag_gh_wo_bridge.py`, `worktree-autoreap.sh` | scripts live under `~/.claude` | Must not delete `~/.claude` while these run |

Policy reminder: no Anthropic model in the diagnostic cascade (PR #610). The PrintSynth carve-out is
print-photo vision only.

## 4. Backups (locations by path only)

- BRAVO-T7 and CHARLIE T7: `Backups/claude-retirement-20261213/` (encrypted archive, AES-256 via gpg).
- The passphrase is held by Mike. It is not stored in this repo, in Doppler, in chat or in any agent memory.
- Do not delete `~/.claude` until the backup is verified and the launchd dependencies above are re-pointed.

## 5. Manual actions for Mike

1. Trust the project hooks once in the Codex TUI (`/hooks`) on each machine that runs Codex in this repo.
2. Decide the PostToolUse ruff and review hook mapping for Codex edit tools.
3. Re-point or retire `com.mira.eval-fixer` and the `paperclip/` CLI dependency before 2026-12-15.
4. Hold the backup passphrase; verify the archive restores before deleting anything.
5. Keep `ANTHROPIC_API_KEY`: production PrintSynth (telegram/slack bots) and the ME2.0 brief analyzer still bill against it. `CLAUDE_CODE_OAUTH_TOKEN` can be revoked once `com.mira.eval-fixer` is retired.
6. Review and merge the memory export draft PR Mikecranesync/factorylm#254.

## 6. Unfinished work that is not on main

A fresh clone of main cannot see this work. Start here before rebuilding anything:

- Open PRs and live claims: `gh pr list --state open` and issue #5232.
- Handoffs on branches without a PR, for example ALLDATA Ticket 3 on branch
  `docs/alldata-ticket3-cli-handoff-20261212` (`docs/handoffs/2026-12-12-alldata-ticket3.md`).
  Find others with `git branch -r --list 'origin/docs/*handoff*'`.
- Local-only commits, stashes and detached worktree heads on BRAVO and CHARLIE are pinned under
  `refs/rescue/retirement-20261213/*` in each local clone, and bundled into the encrypted backups.
