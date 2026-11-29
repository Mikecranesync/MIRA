#!/usr/bin/env bash
# tools/hooks/stop-gate.sh
# Stop hook — blocks Claude from declaring "done" until lint/build gates pass on
# files changed during this session. Designed for unattended overnight runs:
# Anthropic docs note that LLM perf degrades over long contexts and that Stop
# hooks run deterministically while CLAUDE.md rules are advisory.
#
# Gates (only fire if relevant files changed):
#   1. ruff check on changed *.py
#   2. shellcheck (warning) on changed *.sh
#   3. mira-hub `npm run build` if any mira-hub/* changed and node_modules present
#
# Per-session escape hatch: MIRA_SKIP_STOP_GATE=1 (use sparingly; defeats the purpose).
#
# Receipt (#6185): every run appends one JSON line to
#   $(git rev-parse --absolute-git-dir)/mira-guard-receipts/<session>.jsonl
# with guard, session, result (approve | block | skipped), UTC time to the
# second, HEAD, worktree and the status of each gate (not-run | pass | fail |
# tool-missing | prereq-missing | lock-race). The git dir differs per worktree
# and the file name carries the session id, so a session can prove that ITS
# OWN Stop gate ran, in its own checkout. Writing the receipt never changes the
# decision: a write failure is reported on stderr only.

set -uo pipefail

# Session id: the harness env var first, then the Stop payload on stdin.
SESSION_ID="${CLAUDE_CODE_SESSION_ID:-}"
STOP_PAYLOAD=""
if [ ! -t 0 ]; then
  STOP_PAYLOAD=$(cat 2>/dev/null || true)
fi
if [ -z "$SESSION_ID" ] && [ -n "$STOP_PAYLOAD" ]; then
  SESSION_ID=$(printf '%s' "$STOP_PAYLOAD" | python3 -c '
import json, sys
try:
    print(json.load(sys.stdin).get("session_id", "") or "")
except Exception:
    print("")
' 2>/dev/null || true)
fi
[ -n "$SESSION_ID" ] || SESSION_ID="unknown"

GATE_RUFF="not-run"
GATE_SHELLCHECK="not-run"
GATE_HUB="not-run"

json_str() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '"%s"' "$s"
}

# write_receipt <result> <reason>. Best effort: never alters stdout or the exit.
write_receipt() {
  local gitdir dir sid head now line
  if ! gitdir=$(git -C "$ROOT" rev-parse --absolute-git-dir 2>/dev/null); then
    echo "stop-gate: no git dir under $ROOT, receipt NOT written (decision unchanged)" >&2
    return 0
  fi
  dir="$gitdir/mira-guard-receipts"
  sid=$(printf '%s' "$SESSION_ID" | tr -c 'A-Za-z0-9._-' '_')
  case "$sid" in ''|.|..) sid="_${sid}" ;; esac
  head=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  line="{\"guard\":\"stop-gate\",\"session\":$(json_str "$sid"),\"result\":$(json_str "$1"),\"time\":\"$now\",\"head\":$(json_str "$head"),\"worktree\":$(json_str "$ROOT"),\"gates\":{\"ruff\":\"$GATE_RUFF\",\"shellcheck\":\"$GATE_SHELLCHECK\",\"hub_build\":\"$GATE_HUB\"},\"reason\":$(json_str "$2")}"
  if ! { mkdir -p "$dir" && printf '%s\n' "$line" >>"$dir/$sid.jsonl"; } 2>/dev/null; then
    echo "stop-gate: could not write receipt to $dir/$sid.jsonl (decision unchanged)" >&2
  fi
  return 0
}

ROOT="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"

if [ "${MIRA_SKIP_STOP_GATE:-0}" = "1" ]; then
  write_receipt skipped "MIRA_SKIP_STOP_GATE=1"
  echo '{"decision":"approve"}'
  exit 0
fi

cd "$ROOT" 2>/dev/null || {
  write_receipt approve-unchecked "cannot cd to $ROOT"
  echo '{"decision":"approve"}'
  exit 0
}

# Scope to what THIS branch added on top of main (not unrelated recent commits
# from other people). Falls back to HEAD~5 if no main branch reference exists.
MERGE_BASE=$(git merge-base origin/main HEAD 2>/dev/null \
          || git merge-base main HEAD 2>/dev/null \
          || git rev-parse HEAD~5 2>/dev/null \
          || git rev-parse HEAD 2>/dev/null \
          || echo "HEAD")
DIFF_BASE=$(git diff --name-only "${MERGE_BASE}...HEAD" 2>/dev/null || true)
DIFF_WORK=$(git diff --name-only 2>/dev/null || true)
DIFF_STAGED=$(git diff --cached --name-only 2>/dev/null || true)
CHANGED=$(printf '%s\n%s\n%s\n' "$DIFF_BASE" "$DIFF_WORK" "$DIFF_STAGED" \
  | sort -u | grep -v '^$' || true)

# If this session logged which files it touched (PostToolUse hook appends to log),
# intersect with CHANGED so we only gate on files THIS session modified.
# If log doesn't exist or session ID unset, use all CHANGED (backward compat).
SESSION_TOUCHED_LOG=""
if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then
  GITDIR=$(git rev-parse --git-common-dir 2>/dev/null || echo ".git")
  SESSION_TOUCHED_LOG="${GITDIR}/claude-sessions/${CLAUDE_CODE_SESSION_ID}-touched-files"
fi

if [ -f "$SESSION_TOUCHED_LOG" ]; then
  # Intersect: only files that are BOTH changed AND touched by this session
  CHANGED=$(comm -12 <(printf '%s\n' $CHANGED | sort) <(sort -u "$SESSION_TOUCHED_LOG") || true)
fi

CHANGED_PY=$(echo "$CHANGED" | grep '\.py$' || true)
CHANGED_SH=$(echo "$CHANGED" | grep '\.sh$' || true)
CHANGED_HUB=$(echo "$CHANGED" | grep '^mira-hub/' || true)

FAILS=()

# Gate 1: ruff on changed Python files.
# --force-exclude honours pyproject.toml's [tool.ruff] exclude list even when
# files are passed explicitly (Jython under ignition/webdev/ would otherwise
# be linted as if it were CPython and fail with F821 on system.*/java.io.*).
if [ -n "$CHANGED_PY" ]; then
  if command -v ruff >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    if ! ruff check --force-exclude $CHANGED_PY --quiet >/tmp/mira-stop-ruff.log 2>&1; then
      FAILS+=("ruff failed (cat /tmp/mira-stop-ruff.log)")
      GATE_RUFF="fail"
    else
      GATE_RUFF="pass"
    fi
  else
    GATE_RUFF="tool-missing"
  fi
fi

# Gate 2: shellcheck on changed shell scripts.
if [ -n "$CHANGED_SH" ]; then
  if command -v shellcheck >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    if ! shellcheck -S warning $CHANGED_SH >/tmp/mira-stop-shellcheck.log 2>&1; then
      FAILS+=("shellcheck failed (cat /tmp/mira-stop-shellcheck.log)")
      GATE_SHELLCHECK="fail"
    else
      GATE_SHELLCHECK="pass"
    fi
  else
    GATE_SHELLCHECK="tool-missing"
  fi
fi

# Gate 3: mira-hub TypeScript build.
# Serialized with flock (where available) so two overlapping Stop-hook invocations
# don't both run `next build` and race on Next's build lock. On a lock loss, the
# concurrent build still completes — so a "Another next build process is already
# running" failure is a benign race, NOT a real build error, and must not block.
if [ -n "$CHANGED_HUB" ] && [ -f "mira-hub/package.json" ] && [ -d "mira-hub/node_modules" ]; then
  # Shared FactoryLM shell lives in packages/ and resolves react/@assistant-ui
  # by walking up to packages/node_modules. CI and the Dockerfile create this
  # gitignored symlink (#3839); without it `next build` fails module-not-found.
  ln -sfn ../mira-hub/node_modules packages/node_modules
  BUILD_LOG=/tmp/mira-hub-stop-build.log
  if command -v flock >/dev/null 2>&1; then
    ( flock -w 300 9 || exit 0; cd mira-hub && npm run build >"$BUILD_LOG" 2>&1 ) 9>/tmp/mira-hub-stop-build.lock
    build_rc=$?
  else
    ( cd mira-hub && npm run build >"$BUILD_LOG" 2>&1 ); build_rc=$?
  fi
  if [ "$build_rc" -eq 0 ]; then
    GATE_HUB="pass"
  elif grep -q "Another next build process is already running" "$BUILD_LOG"; then
    GATE_HUB="lock-race"
  else
    FAILS+=("mira-hub build failed (tail /tmp/mira-hub-stop-build.log)")
    GATE_HUB="fail"
  fi
elif [ -n "$CHANGED_HUB" ]; then
  GATE_HUB="prereq-missing"
fi

if [ ${#FAILS[@]} -eq 0 ]; then
  write_receipt approve ""
  echo '{"decision":"approve"}'
  exit 0
fi

# Block with structured reason.
reason="Stop blocked — fix gates before claiming done: "
for f in "${FAILS[@]}"; do
  reason+="$f; "
done
write_receipt block "$reason"

# Use python for JSON-safe escaping (handles quotes, backslashes, newlines).
esc=$(printf '%s' "$reason" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null || printf '"%s"' "${reason//\"/\\\"}")
printf '{"decision":"block","reason":%s}\n' "$esc"
exit 0
