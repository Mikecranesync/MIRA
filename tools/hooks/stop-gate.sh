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
# Receipt (#6185): every run appends one JSON line under
#   $(git rev-parse --absolute-git-dir)/mira-guard-receipts/
# with guard, session (null when unknown), session_source (env | payload |
# none), result (approve | block | skipped | approve-unchecked), UTC time to
# the second, the HEAD the gates checked, the HEAD at the end, head_moved,
# worktree, reason and each gate's status (not-run | pass | fail | tool-missing
# | prereq-missing | lock-race | lock-timeout | lock-error). A failed
# change-discovery step (merge base, a git diff, or the session's touched-files
# log) is recorded as approve-unchecked with the failing step in reason, never
# as a clean approve (#6230 R2 F6). Gate logs and the hub build lock live in
# MIRA_STOP_GATE_TMP (default /tmp); each run writes its logs to its own
# mira-stop-gate.XXXXXX dir there. The git dir differs per
# worktree, and the file name is a readable prefix of the session id plus a
# hash of the exact id, so two sessions never share a file. The record is
# serialized by python3's json module. Writing it never changes the decision:
# any failure is reported on stderr only.

set -uo pipefail

# Session id: the harness env var first, then the Stop payload on stdin.
SESSION_ID="${CLAUDE_CODE_SESSION_ID:-}"
SESSION_SOURCE="env"
STOP_PAYLOAD=""
if [ ! -t 0 ]; then
  STOP_PAYLOAD=$(cat 2>/dev/null || true)
fi
if [ -z "$SESSION_ID" ]; then
  SESSION_SOURCE="none"
  if [ -n "$STOP_PAYLOAD" ]; then
    SESSION_ID=$(printf '%s' "$STOP_PAYLOAD" | python3 -I -c '
import json, sys
try:
    print(json.load(sys.stdin).get("session_id", "") or "")
except Exception:
    print("")
' 2>/dev/null || true)
    [ -n "$SESSION_ID" ] && SESSION_SOURCE="payload"
  fi
fi

GATE_RUFF="not-run"
GATE_SHELLCHECK="not-run"
GATE_HUB="not-run"
HEAD_AT_START=""
DISCOVERY_ERRORS=()
# Lock and log location. Tests point this at their own temp dir so they can
# never truncate a live session's /tmp logs (#6230 R2 F8).
GATE_TMP="${MIRA_STOP_GATE_TMP:-/tmp}"

# Path-list helpers (#6230 R3 F6). Pure bash on newline-separated text, so no
# external tool (sort, comm, grep) can fail and silently empty the gated set.
# bash 3.2-safe: no arrays, no mapfile, no here-strings (those need TMPDIR).
unique_lines() {
  local IFS=$'\n' f seen=$'\n'
  set -f
  for f in $1; do
    case "$seen" in *$'\n'"$f"$'\n'*) continue ;; esac
    seen+="$f"$'\n'
    printf '%s\n' "$f"
  done
  set +f
}
# lines_in TEXT SET: the lines of TEXT that are also lines of SET.
lines_in() {
  local IFS=$'\n' f set=$'\n'"$2"$'\n'
  set -f
  for f in $1; do
    case "$set" in *$'\n'"$f"$'\n'*) printf '%s\n' "$f" ;; esac
  done
  set +f
}
# lines_matching TEXT GLOB: the lines of TEXT that match GLOB.
lines_matching() {
  local IFS=$'\n' f
  set -f
  for f in $1; do
    # shellcheck disable=SC2254  # $2 is deliberately a pattern
    case "$f" in $2) printf '%s\n' "$f" ;; esac
  done
  set +f
}

# write_receipt <result> <reason>. Best effort: never alters stdout or the exit.
write_receipt() {
  local gitdir head_end
  if ! gitdir=$(git -C "$ROOT" rev-parse --absolute-git-dir 2>/dev/null); then
    echo "stop-gate: no git dir under $ROOT, receipt NOT written (decision unchanged)" >&2
    return 0
  fi
  head_end=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)
  if ! RCPT_DIR="$gitdir/mira-guard-receipts" RCPT_SESSION="$SESSION_ID" \
       RCPT_SESSION_SOURCE="$SESSION_SOURCE" RCPT_RESULT="$1" RCPT_REASON="$2" \
       RCPT_HEAD="$HEAD_AT_START" RCPT_HEAD_END="$head_end" RCPT_WORKTREE="$ROOT" \
       RCPT_RUFF="$GATE_RUFF" RCPT_SHELLCHECK="$GATE_SHELLCHECK" RCPT_HUB="$GATE_HUB" \
       python3 -I -c '
import datetime, hashlib, json, os, re
e = os.environ
sid = e["RCPT_SESSION"]
if sid:
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", sid)[:48].lstrip(".") or "session"
    name = safe + "-" + hashlib.sha256(sid.encode("utf-8", "surrogateescape")).hexdigest()[:16]
else:
    name = "unattributed"
head, head_end = e["RCPT_HEAD"] or None, e["RCPT_HEAD_END"] or None
rec = {
    "guard": "stop-gate",
    "session": sid or None,
    "session_source": e["RCPT_SESSION_SOURCE"],
    "result": e["RCPT_RESULT"],
    "time": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "head": head,
    "head_at_end": head_end,
    "head_moved": head != head_end,
    "worktree": e["RCPT_WORKTREE"],
    "gates": {"ruff": e["RCPT_RUFF"], "shellcheck": e["RCPT_SHELLCHECK"], "hub_build": e["RCPT_HUB"]},
    "reason": e["RCPT_REASON"],
}
line = json.dumps(rec, separators=(",", ":"))
os.makedirs(e["RCPT_DIR"], exist_ok=True)
with open(os.path.join(e["RCPT_DIR"], name + ".jsonl"), "a", encoding="utf-8") as f:
    f.write(line + "\n")
' >/dev/null 2>&1; then
    echo "stop-gate: could not write receipt under $gitdir/mira-guard-receipts (decision unchanged)" >&2
  fi
  return 0
}

ROOT="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
# Captured BEFORE any gate input is computed (#6230 R1 F4): the receipt names
# the revision that was checked, and records head_at_end if HEAD moved.
HEAD_AT_START=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)
REV="${HEAD_AT_START:-HEAD}"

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
# Every revision below is pinned to HEAD_AT_START, not a fresh HEAD.
# Each step's status is kept (#6230 R2 F6): a failed step is recorded, so an
# incomplete scan never produces the same receipt as a clean checkout.
if ! MERGE_BASE=$(git merge-base origin/main "$REV" 2>/dev/null \
          || git merge-base main "$REV" 2>/dev/null \
          || git rev-parse "${REV}~5" 2>/dev/null \
          || git rev-parse "$REV" 2>/dev/null); then
  DISCOVERY_ERRORS+=("no merge base or revision for ${REV}")
  MERGE_BASE="HEAD"
fi
if ! DIFF_BASE=$(git diff --name-only "${MERGE_BASE}...${REV}" 2>/dev/null); then
  DISCOVERY_ERRORS+=("git diff --name-only ${MERGE_BASE}...${REV} failed")
  DIFF_BASE=""
fi
if ! DIFF_WORK=$(git diff --name-only 2>/dev/null); then
  DISCOVERY_ERRORS+=("git diff --name-only (worktree) failed")
  DIFF_WORK=""
fi
if ! DIFF_STAGED=$(git diff --cached --name-only 2>/dev/null); then
  DISCOVERY_ERRORS+=("git diff --cached --name-only failed")
  DIFF_STAGED=""
fi
CHANGED=$(unique_lines "$DIFF_BASE"$'\n'"$DIFF_WORK"$'\n'"$DIFF_STAGED")

# If this session logged which files it touched (PostToolUse hook appends to log),
# intersect with CHANGED so we only gate on files THIS session modified.
# If log doesn't exist or session ID unset, use all CHANGED (backward compat).
SESSION_TOUCHED_LOG=""
if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then
  GITDIR=$(git rev-parse --git-common-dir 2>/dev/null || echo ".git")
  SESSION_TOUCHED_LOG="${GITDIR}/claude-sessions/${CLAUDE_CODE_SESSION_ID}-touched-files"
fi

if [ -f "$SESSION_TOUCHED_LOG" ]; then
  # Intersect: only files that are BOTH changed AND touched by this session.
  # If the log cannot be read, narrowing would silently empty the set and skip
  # every gate, so gate every changed file instead and record why.
  if { TOUCHED=$(<"$SESSION_TOUCHED_LOG"); } 2>/dev/null; then
    CHANGED=$(lines_in "$CHANGED" "$TOUCHED")
  else
    DISCOVERY_ERRORS+=("could not read the session touched-files log, gating every changed file")
  fi
fi

CHANGED_PY=$(lines_matching "$CHANGED" '*.py')
CHANGED_SH=$(lines_matching "$CHANGED" '*.sh')
CHANGED_HUB=$(lines_matching "$CHANGED" 'mira-hub/*')

# One log dir per invocation (#6230 R3 F10), so a concurrent Stop in another
# worktree can never overwrite the log this run classifies or cites. Without
# it, gates still run and decide on exit status alone, and the reason says
# there is no log.
RUN_DIR=""
if [ -n "$CHANGED_PY$CHANGED_SH$CHANGED_HUB" ]; then
  RUN_DIR=$(mktemp -d "$GATE_TMP/mira-stop-gate.XXXXXX" 2>/dev/null) || RUN_DIR=""
fi
log_path() { if [ -n "$RUN_DIR" ]; then printf '%s' "$RUN_DIR/$1"; else printf '/dev/null'; fi; }
log_ref() {
  if [ -n "$RUN_DIR" ]; then printf 'see %s' "$RUN_DIR/$1"
  else printf 'no log: could not create a run dir under %s' "$GATE_TMP"; fi
}

FAILS=()

# Gate 1: ruff on changed Python files.
# --force-exclude honours pyproject.toml's [tool.ruff] exclude list even when
# files are passed explicitly (Jython under ignition/webdev/ would otherwise
# be linted as if it were CPython and fail with F821 on system.*/java.io.*).
if [ -n "$CHANGED_PY" ]; then
  if command -v ruff >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    if ! ruff check --force-exclude $CHANGED_PY --quiet >"$(log_path ruff.log)" 2>&1; then
      FAILS+=("ruff failed ($(log_ref ruff.log))")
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
    if ! shellcheck -S warning $CHANGED_SH >"$(log_path shellcheck.log)" 2>&1; then
      FAILS+=("shellcheck failed ($(log_ref shellcheck.log))")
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
  BUILD_LOG=$(log_path hub-build.log)
  BUILD_LOCK="$GATE_TMP/mira-hub-stop-build.lock"
  # The lock is shared on purpose: it serializes builds across sessions. The
  # subshell reports the lock outcome on its own stdout (the build output goes
  # to BUILD_LOG), so no temp file is needed (#6230 R2 F7). flock's contention
  # status is pinned to 98 with -E, so only real contention is lock-timeout
  # (does not block); any other flock failure, or a lock file that cannot be
  # opened (empty outcome), is lock-error and blocks (#6230 R3 F9).
  if command -v flock >/dev/null 2>&1; then
    lock_state=$( ( flock -E 98 -w 300 9; frc=$?
                    if [ "$frc" -eq 98 ]; then echo timeout; exit 0; fi
                    if [ "$frc" -ne 0 ]; then echo "flock-error $frc"; exit 0; fi
                    echo acquired
                    cd mira-hub && npm run build >"$BUILD_LOG" 2>&1 ) 9>"$BUILD_LOCK" )
    build_rc=$?
  else
    lock_state="no-flock"
    ( cd mira-hub && npm run build >"$BUILD_LOG" 2>&1 ); build_rc=$?
  fi
  case "$lock_state" in
    timeout)
      GATE_HUB="lock-timeout" ;;
    acquired|no-flock)
      build_text=""
      [ -n "$RUN_DIR" ] && { build_text=$(<"$BUILD_LOG"); } 2>/dev/null
      if [ "$build_rc" -eq 0 ]; then
        GATE_HUB="pass"
      elif [[ "$build_text" == *"Another next build process is already running"* ]]; then
        GATE_HUB="lock-race"
      else
        FAILS+=("mira-hub build failed ($(log_ref hub-build.log))")
        GATE_HUB="fail"
      fi ;;
    "flock-error "*)
      FAILS+=("mira-hub build not run: flock exited ${lock_state#flock-error } on $BUILD_LOCK")
      GATE_HUB="lock-error" ;;
    *)
      FAILS+=("mira-hub build not run: could not open the build lock $BUILD_LOCK")
      GATE_HUB="lock-error" ;;
  esac
elif [ -n "$CHANGED_HUB" ]; then
  GATE_HUB="prereq-missing"
fi

DISCOVERY_NOTE=""
if [ ${#DISCOVERY_ERRORS[@]} -gt 0 ]; then
  DISCOVERY_NOTE="change discovery incomplete: $(IFS=';'; printf '%s' "${DISCOVERY_ERRORS[*]}")"
  echo "stop-gate: $DISCOVERY_NOTE" >&2
fi

if [ ${#FAILS[@]} -eq 0 ]; then
  if [ -n "$DISCOVERY_NOTE" ]; then
    write_receipt approve-unchecked "$DISCOVERY_NOTE"
  else
    write_receipt approve ""
  fi
  echo '{"decision":"approve"}'
  exit 0
fi

# Block with structured reason.
reason="Stop blocked — fix gates before claiming done: "
for f in "${FAILS[@]}"; do
  reason+="$f; "
done
write_receipt block "${reason}${DISCOVERY_NOTE}"

# Use python for JSON-safe escaping (handles quotes, backslashes, newlines).
esc=$(printf '%s' "$reason" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null || printf '"%s"' "${reason//\"/\\\"}")
printf '{"decision":"block","reason":%s}\n' "$esc"
exit 0
