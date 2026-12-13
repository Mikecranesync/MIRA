#!/bin/bash
# Codex PreToolUse mirror of the settings.json gitleaks gate (fail-closed).
# Reads the hook JSON payload on stdin; scans staged changes before git commit/push.
set -u
IN=$(cat)
cmd=$(printf '%s' "$IN" | python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("tool_input", {}).get("command", "") or "")
except Exception:
    sys.exit(3)' 2>/dev/null)
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "BLOCKED: could not parse hook payload (fail-closed)." >&2
  exit 2
fi
case "$cmd" in
  *"git commit"*|*"git push"*) ;;
  *) exit 0 ;;
esac
GL=$(command -v gitleaks 2>/dev/null)
[ -n "$GL" ] || { [ -x /opt/homebrew/bin/gitleaks ] && GL=/opt/homebrew/bin/gitleaks; }
if [ -z "$GL" ]; then
  echo "BLOCKED: gitleaks NOT FOUND - staged secret scan cannot run (brew install gitleaks)." >&2
  exit 2
fi
root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "BLOCKED: not in a git repo." >&2; exit 2; }
"$GL" protect --staged --redact --no-banner --config="$root/.gitleaks.toml" >&2 || {
  echo "BLOCKED: gitleaks found secrets in staged changes (above). False positive? .gitleaks.toml allowlist or a # gitleaks:allow comment." >&2
  exit 2
}
exit 0
