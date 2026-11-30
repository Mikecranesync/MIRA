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

# Pull the bash command FIRST (this drains stdin) so every early-exit below is
# safe — exiting before reading stdin would SIGPIPE the caller writing the
# PreToolUse payload. Prefer stdin (canonical), fall back to env var.
cmd=""
payload=""
decoded=0
if [ ! -t 0 ]; then
  payload=$(cat 2>/dev/null)
  read_rc=$?
  # A failed read means the command was never seen (#6230 R2 F1). Deny it,
  # even if some bytes arrived and look harmless; only the operator override
  # lets an unread request through.
  if [ "$read_rc" -ne 0 ]; then
    [ "${MIRA_ALLOW_RM:-0}" = "1" ] && exit 0
    deny_undecided "could not read the PreToolUse payload from stdin (reader exited $read_rc)"
  fi
  if [ -n "$payload" ]; then
    # Decoder 1: python3 (isolated, so a json.py in the cwd cannot shadow the
    # stdlib). It exits 3 on a payload it cannot read, so a parse failure is
    # never confused with "no command".
    if cmd=$(printf '%s' "$payload" | python3 -I -c '
import json, sys
try:
    d = json.load(sys.stdin)
    print(d.get("tool_input", {}).get("command", "") or "")
except Exception:
    sys.exit(3)
' 2>/dev/null); then
      decoded=1
    # Decoder 2: jq, so a missing python3 still decodes the command exactly.
    elif command -v jq >/dev/null 2>&1 \
         && cmd=$(printf '%s' "$payload" | jq -r '.tool_input.command // ""' 2>/dev/null); then
      decoded=1
    else
      cmd=""
    fi
  fi
fi
# Legacy fallback. $CLAUDE_TOOL_INPUT is EMPTY in every current harness build
# (verified 2026-08-09 by dumping the hook environment), so this can no longer
# fire; it is retained only for an older harness that did populate it.
[ -z "$cmd" ] && cmd="${CLAUDE_TOOL_INPUT:-}"

# Neither decoder could read the payload (#6230 R1 F1). The command is not
# known, so the payload can only be cleared when its raw text cannot hold an
# rm at all: no "rm" anywhere and no JSON \u escape that could spell one.
# Bash pattern matching on the variable, not a grep pipe, so a large payload
# cannot lose a match to SIGPIPE. A real harness payload always carries
# "permission_mode", so with no decoder every Bash call is denied until
# python3 or jq is restored; that is the cost of failing closed. The
# MIRA_ALLOW_RM override still wins.
if [ -n "$payload" ] && [ "$decoded" -eq 0 ] && [ -z "$cmd" ] \
   && [ "${MIRA_ALLOW_RM:-0}" != "1" ]; then
  case "$payload" in
    *rm*|*'\u'*) deny_undecided "no decoder (python3, then jq) could read the payload" ;;
  esac
fi

# Fail open, but NEVER silently. This guard can only allow-by-default when it has
# no command to inspect — blocking every Bash call would wedge the session. The
# danger is that a future break in the stdin read above lands here and looks
# identical to "nothing to inspect", which is exactly how the dead-hook class of
# 2026-08-09 stayed invisible for months. So say so on stderr.
if [ -z "$cmd" ]; then
  echo "$(basename "$0"): no PreToolUse payload on stdin or in env - NOT inspected, allowing. If you see this on a real command, the payload plumbing is broken." >&2
  exit 0
fi

# Operator override — silent allow (stdin already drained above).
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
verdict=$(printf '%s' "$cmd" | python3 "$(dirname "$0")/rm_guard.py")
helper_rc=$?
if [ "$helper_rc" -ne 0 ]; then
  deny_undecided "analyzer $(dirname "$0")/rm_guard.py exited $helper_rc"
fi
[ -n "$verdict" ] && printf '%s\n' "$verdict"
exit 0
