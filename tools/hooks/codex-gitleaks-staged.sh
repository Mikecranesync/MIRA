#!/bin/bash
# Codex PreToolUse mirror of the settings.json gitleaks gate (fail-closed).
# Reads the hook JSON payload on stdin. This is an EARLY check, not the authority:
#   commit: gitleaks protect --staged; plus, when the command auto-stages (-a/--all) or
#           chains git add, the full tracked diff (git diff --cached + git diff).
#           Untracked files added by a chained git add are only seen by the Git hook.
#   push:   gitleaks git over the outgoing range (@{u}..HEAD, else origin/main..HEAD).
# The Git-boundary gate (.githooks/pre-commit) scans the final index at commit time.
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
  echo "BLOCKED: gitleaks NOT FOUND - secret scan cannot run (brew install gitleaks)." >&2
  exit 2
fi
root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "BLOCKED: not in a git repo." >&2; exit 2; }
CFG="$root/.gitleaks.toml"
block() {
  echo "BLOCKED: gitleaks found secrets in $1 (above). False positive? .gitleaks.toml allowlist or a # gitleaks:allow comment." >&2
  exit 2
}
case "$cmd" in
  *"git push"*)
    up=$(git -C "$root" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null) || up=""
    if [ -z "$up" ]; then
      git -C "$root" rev-parse --verify -q origin/main >/dev/null 2>&1 && up=origin/main
    fi
    [ -n "$up" ] || { echo "BLOCKED: no upstream or origin/main to bound the outgoing secret scan (fail-closed)." >&2; exit 2; }
    "$GL" git "$root" --log-opts="${up}..HEAD" --redact --no-banner --config="$CFG" >&2 || block "outgoing commits (${up}..HEAD)"
    ;;
  *"git commit"*)
    "$GL" protect --staged --redact --no-banner --config="$CFG" >&2 || block "staged changes"
    if printf '%s' "$cmd" | grep -Eq 'git commit([^;&|]*[[:space:]])?(-[A-Za-z]*a[A-Za-z]*|--all)([[:space:]]|$)|git add'; then
      { git -C "$root" diff --cached; git -C "$root" diff; } | "$GL" stdin --redact --no-banner --config="$CFG" >&2 || block "tracked changes this command stages"
    fi
    ;;
esac
exit 0
