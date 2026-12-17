#!/usr/bin/env bash
# tools/hooks/rm-guard.sh
# PreToolUse(Bash) hook — deterministic safety FLOOR for destructive `rm -rf`.
#
# Thin wrapper: extracts the submitted Bash command (same contract as
# prod-guard.sh / git-state-guard.sh — stdin PreToolUse JSON OR $CLAUDE_TOOL_INPUT)
# and delegates the analysis to tools/hooks/rm_guard.py, which resolves variables,
# normalizes paths, and follows symlinks so `rm -rf "$REPO"` / `rm -rf ..` /
# `rm -rf <symlink-to-repo>` all collapse to the same absolute path and get caught
# — cases a static `permissions.deny` glob cannot detect.
#
# This is the HARD FLOOR that complements (not replaces) the judgment-based
# doctrine in .claude/rules/dangerous-commands-safety.md. Scope is deliberately
# narrow (root / home / repo-root / .git) to keep false positives near zero.
#
# Override: MIRA_ALLOW_RM=1 (set per-shell when you consciously intend the delete).
#
# Fails CLOSED when it cannot decide (#6185): if python3 or rm_guard.py crashes,
# is missing, or exits non-zero on a command that contains `rm`, the command is
# denied. Before #6185 the wrapper ended in an unconditional `exit 0`, so a
# broken analyzer silently allowed everything. It also denies when the stdin
# read fails, and when neither python3 nor jq can decode a payload that could
# hold an rm (#6230). Only an empty, successfully read stdin with no command
# passes uninspected, and it says so on stderr.
#
# Emits PreToolUse permission JSON on stdout (deny) or nothing (allow), matching
# tools/hooks/prod-guard.sh.

set -uo pipefail

# Fail CLOSED when the guard cannot decide (#6185). Static JSON only: this path
# must work even when python3 itself is what broke.
deny_undecided() {
  echo "$(basename "$0"): $1 - DENYING (fail closed)." >&2
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Blocked by tools/hooks/rm-guard.sh: the guard could not decide whether this command is safe, because it could not read or analyze it (the stderr line above names the cause: the stdin read, python3/jq, or tools/hooks/rm_guard.py). Fix that cause, or set MIRA_ALLOW_RM=1 per-shell if this command is truly intended."}}'
  exit 0
}

# Operator override: allow without inspecting. Every "cannot decide" path below
# calls undecidable(), so the override is honored in exactly one way.
undecidable() {
  [ "${MIRA_ALLOW_RM:-0}" = "1" ] && exit 0
  deny_undecided "$1"
}

# ---- The ONE input decision (#6230 R3) ------------------------------------
# Exactly one source supplies the command, decided here and nowhere else:
#   stdin read FAILED              -> deny (undecidable)
#   stdin non-empty, decodes       -> the decoded tool_input.command
#   stdin non-empty, undecodable   -> deny (undecidable); the legacy env is
#                                     never consulted, whatever it holds
#   stdin read OK but empty        -> legacy $CLAUDE_TOOL_INPUT
#   stdin is a terminal (no pipe)  -> legacy $CLAUDE_TOOL_INPUT
# $CLAUDE_TOOL_INPUT is EMPTY in every current harness build (verified
# 2026-08-09 by dumping the hook environment); it exists only for an older
# harness that sent no stdin payload. stdin is drained first, so no exit below
# can SIGPIPE the caller writing the payload.
cmd=""
if [ -t 0 ]; then
  cmd="${CLAUDE_TOOL_INPUT:-}"
else
  payload=$(cat 2>/dev/null)
  read_rc=$?
  [ "$read_rc" -eq 0 ] \
    || undecidable "could not read the PreToolUse payload from stdin (reader exited $read_rc)"
  if [ -z "$payload" ]; then
    cmd="${CLAUDE_TOOL_INPUT:-}"
  # Decoder 1: python3, isolated so a json.py in the cwd cannot shadow the
  # stdlib. It exits 3 on any payload it cannot read.
  elif cmd=$(printf '%s' "$payload" | python3 -I -c '
import json, sys
try:
    d = json.load(sys.stdin)
    print(d.get("tool_input", {}).get("command", "") or "")
except Exception:
    sys.exit(3)
' 2>/dev/null); then
    :
  # Decoder 2: jq, so a missing or broken python3 still decodes exactly.
  elif command -v jq >/dev/null 2>&1 \
       && cmd=$(printf '%s' "$payload" | jq -er '.tool_input.command // ""' 2>/dev/null); then
    :
  else
    # A non-empty payload nobody could decode. With no decoder installed this
    # denies every Bash call until python3 or jq is restored; that is the cost
    # of failing closed.
    undecidable "no decoder (python3, then jq) could read the non-empty payload"
  fi
fi
# ---------------------------------------------------------------------------

# Nothing to inspect: allowed, but NEVER silently. Reached only when stdin was
# read successfully and was empty (or is a terminal) and no legacy input was
# set, or when a decoded payload carried no command. Say so on stderr, so a
# future plumbing break here never looks like a clean pass (the dead-hook
# class of 2026-08-09 stayed invisible for months).
if [ -z "$cmd" ]; then
  echo "$(basename "$0"): no command in the PreToolUse payload or env - NOT inspected, allowing. If you see this on a real command, the payload plumbing is broken." >&2
  exit 0
fi

# Operator override — silent allow.
if [ "${MIRA_ALLOW_RM:-0}" = "1" ]; then
  exit 0
fi

# Cheap reject: no `rm` anywhere → allow without spawning python.
case "$cmd" in
  *rm*) : ;;
  *) exit 0 ;;
esac

# Delegate to the analyzer. It prints deny JSON (and nothing on allow) and exits
# 0. Any other exit status (a crash, a missing helper, no python3) means it did
# not decide, so the command is denied instead of allowed (#6185).
verdict=$(printf '%s' "$cmd" | python3 -I "$(dirname "$0")/rm_guard.py")
helper_rc=$?
if [ "$helper_rc" -ne 0 ]; then
  deny_undecided "analyzer $(dirname "$0")/rm_guard.py exited $helper_rc"
fi
[ -n "$verdict" ] && printf '%s\n' "$verdict"
exit 0
