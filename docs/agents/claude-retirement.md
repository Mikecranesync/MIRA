# Claude Code Retirement: Portability Map (CLAUDE-RETIREMENT-001)

Codex and Antigravity are the only paid development tools. The December 11 decision (#6537)
set December 15 as the retirement target. This handoff does not certify cancellation.
Preserve the historical files, backups and [original claim](https://github.com/Mikecranesync/MIRA/issues/5232#issuecomment-7676673466).
[Provider policy and Voice](https://github.com/Mikecranesync/MIRA/issues/6594) (#6594) are separate from developer tooling.
Run portability tests locally until [#6570](https://github.com/Mikecranesync/MIRA/issues/6570) adds docs-only CI.
Open `AGENTS.md` and the applicable binding files explicitly in either client. Check #5232 for ownership
and handoffs even if the optional peer broker is offline.

## 1. Capability map

| Claude mechanism | Portable equivalent | Status |
|---|---|---|
| `CLAUDE.md` (root and `.claude/CLAUDE.md`) | `AGENTS.md` (map) plus `.claude/CLAUDE.md` as the binding product guide | Ported; `AGENTS.md` is the entry point for non-Claude agents |
| `.claude/rules/*.md` (27 files) | Every file named and summarised in `AGENTS.md` section 2; bodies stay in place and bind all agents | Ported (index); bodies unchanged |
| `.claude/skills/*` | `.claude/skills/*` (canonical), read by other agents through `.agents/skills/*` symlinks | Already portable; `python3 tools/skills_lint.py` |
| `.claude/agents/*.md` subagents | Prompt files runnable with `codex exec`; CHARLIE already uses `.codex/agents/*.toml` | Partly portable; per-role prompts need re-expression |
| `.claude/commands/*.md` | Runnable as prompt files by any agent that reads markdown | Portable as text; no auto slash-command loader outside Claude |
| `.claude/settings.json` PreToolUse guards | Codex guard port (gitleaks, git-state, prod, rm, worktree-file guards) is NOT on main; it lives in PR #6569 (draft). Until it merges, Codex sessions are NOT protected by these guards | Open; see section 2b |
| `.claude/settings.json` PostToolUse (ruff, review hook) | Not mirrored yet; matcher and payload shape for file edits unverified in Codex | Open: decide per edit tool; ruff stays a CI and pre-commit gate |
| `.claude/settings.json` SessionStart and Stop hooks | Not mirrored | Open; `tools/hooks/stop-gate.sh` is the logic to reuse |
| Auto-memory (`~/.claude/projects/*/memory`) | Memory export in the private factorylm repo | Exported (624 files, gitleaks clean) to `knowledge/agent-memory/claude-export-2026-12-13/` in the private factorylm repo, draft PR Mikecranesync/factorylm#254 (merge is Mike's) |
| claude-peers MCP | Works with Codex through MCP config (CHARLIE config already wires it) | Portable |
| Plugins enabled in settings (superpowers, feature-dev, etc.) | No equivalent; use the shared skill symlinks where available | Cannot migrate as plugins |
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
  (`.tool_input.command`), but this canary did not validate the MIRA hook chain.
- The first canary attempt, without the trust flags, never invoked the hook and the command ran.
  A hook that silently does not run is a fail-open. Verify the hook fires before trusting it.

## 2b. Codex guard port: status

The Codex PreToolUse guard mirror (`.codex/hooks.json`, `tools/hooks/codex-*.sh`, `tests/test_codex_hooks.py`) was split out of this PR into its own PR: [#6569](https://github.com/Mikecranesync/MIRA/pull/6569). That PR is unmerged. Check its latest review before relying on any finding closure.

Until #6569 merges, Codex sessions in this repo are **not protected by the PreToolUse guards**. The Claude Code guards cover Claude sessions only. CI coverage follows the triggers in `.github/workflows/ci.yml`; do not cite it as commit-time coverage. `.githooks/pre-commit` runs only in a clone where `git config core.hooksPath .githooks` is set. That setting is per clone and untracked, so a fresh clone must set it first. `.githooks/pre-commit` skips gitleaks when it is not installed, so `command -v gitleaks` must succeed in that clone. Review the hooks before enabling them. Verify `git config --get core.hooksPath`, `test -x .githooks/pre-commit` and `gitleaks version`. Confirm a staged synthetic finding blocks in a disposable clone. Neither client grants production or destructive-action authority.

The residual-risk notes from the R1 review (trust per declaration, advisory `apply_patch` warnings, the early secret scan not being the authority, and the single block-case test) move with the port to #6569 and must be re-read there.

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

1. After #6569 merges, follow its per-clone Git hook installation and test instructions, then trust the project hooks once in the Codex TUI (`/hooks`) on each machine that runs Codex in this repo, and again after any change to `.codex/hooks.json` or `tools/hooks/`. Until then there are no project hooks to trust.
2. Decide the PostToolUse ruff and review hook mapping for Codex edit tools.
3. Re-point or retire `com.mira.eval-fixer` and the `paperclip/` CLI dependency if still active (original deadline 2026-12-15).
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
