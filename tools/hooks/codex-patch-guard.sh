#!/bin/bash
# Codex PreToolUse adapter for worktree-file-guard.sh (matcher apply_patch|Write|Edit).
# Codex sends apply_patch as tool_input.command (patch text); Write/Edit carry tool_input.file_path.
# Every destination (Add/Update/Delete File, Move to) is checked by running the Claude guard once per path.
# Warn-only like the guard it wraps: the warning goes to stderr and as systemMessage JSON on stdout.
set -eo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
GUARD="$HERE/worktree-file-guard.sh"
IN=$(cat)
PATHS=$(printf '%s' "$IN" | python3 -I -c '
import json, re, sys
try:
    d = json.load(sys.stdin)
    ti = d.get("tool_input", {}) or {}
    cmd = ti.get("command", "") or ""
    if isinstance(cmd, list):
        cmd = "\n".join(str(x) for x in cmd)
    out = [ti.get("file_path")] if ti.get("file_path") else []
    out += re.findall(r"^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$", str(cmd), re.M)
except Exception:
    sys.exit(3)
print("\n".join(p for p in out if p))' 2>/dev/null)
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "BLOCKED: could not parse Codex patch payload (fail-closed)." >&2
  exit 2
fi
[ -f "$GUARD" ] || { echo "BLOCKED: worktree-file-guard.sh not found at $GUARD (fail-closed)." >&2; exit 2; }
warned=""
while IFS= read -r p; do
  [ -n "$p" ] || continue
  case "$p" in
    /*) abs="$p" ;;
    *) abs="$PWD/$p" ;;
  esac
  payload=$(python3 -I -c 'import json,sys; print(json.dumps({"tool_input": {"file_path": sys.argv[1]}}))' "$abs")
  msg=$(printf '%s' "$payload" | bash "$GUARD" 2>&1) || exit 2
  if [ -n "$msg" ]; then
    warned="$warned$msg
"
  fi
done <<EOP
$PATHS
EOP
if [ -n "$warned" ]; then
  printf '%s' "$warned" >&2
  printf '%s' "$warned" | python3 -I -c 'import json,sys; print(json.dumps({"systemMessage": sys.stdin.read()}))'
fi
exit 0
