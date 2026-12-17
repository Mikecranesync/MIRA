#!/bin/bash
# Early warning for literal Git commands. Git hooks see the actual index and refs.
set -uo pipefail
IN=$(cat)
cmd=$(printf '%s' "$IN" | python3 -I -c 'import json,sys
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
  echo "BLOCKED: gitleaks NOT FOUND - secret scan cannot run (brew install gitleaks)." >&2
  exit 2
fi
root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "BLOCKED: not in a git repo." >&2; exit 2; }
CFG="$root/.gitleaks.toml"
block() {
  echo "BLOCKED: gitleaks found secrets in $1 (above). False positive? .gitleaks.toml allowlist or a # gitleaks:allow comment." >&2
  exit 2
}
for hook in pre-commit pre-push; do
  installed=$(git rev-parse --git-path "hooks/$hook") || exit 2
  if ! [[ -x "$installed" && "$installed" -ef "$root/.githooks/$hook" ]]; then
    echo "BLOCKED: review and install .githooks (missing $hook)" >&2
    exit 2
  fi
done
case "$cmd" in
  *"git commit"*)
    "$GL" protect --staged --redact --no-banner --config="$CFG" >&2 || block "staged changes"
    if printf '%s' "$cmd" | grep -Eq 'git commit([^;&|]*[[:space:]])?(-[A-Za-z]*a[A-Za-z]*|--all)([[:space:]]|$)|git add'; then
      { git -C "$root" diff --cached && git -C "$root" diff; } | "$GL" stdin --redact --no-banner --config="$CFG" >&2 || block "tracked changes this command stages"
    fi
    ;;
esac
exit 0
