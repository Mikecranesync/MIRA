#!/usr/bin/env bash
# Strictly read-only evening PR readiness, staging-gate rollup,
# ui_surface_lifecycle_guard path detector, and cross-PR file-collision scanner.
#
# Usage:
#   ./scripts/evening_pr_readiness.sh [owner/repo] [prefix_filter|ALL] [max_prs]
#
# Examples:
#   ./scripts/evening_pr_readiness.sh                           # Mikecranesync/MIRA, ag/ branches
#   ./scripts/evening_pr_readiness.sh Mikecranesync/MIRA ALL    # All non-parked open PRs (40 newest)
#   ./scripts/evening_pr_readiness.sh Mikecranesync/MIRA ALL 30 # Cap inspection to 30 newest PRs
#
# Safety:
#   Issues ONLY read-only GraphQL queries via `gh api graphql` (paginated in
#   small 10-PR batches to stay well below GitHub's 10s GraphQL timeout).
#   Performs zero GitHub mutations and zero local git writes.
set -euo pipefail

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
fi

REPO="${1:-Mikecranesync/MIRA}"
PREFIX="${2:-ag/}"
MAX_PRS="${3:-40}"

if [[ "$REPO" != */* || "$REPO" == */ || "$REPO" == /* ]]; then
  echo "error: repo must be in 'owner/name' format (got '$REPO')" >&2
  exit 2
fi

if ! [[ "$MAX_PRS" =~ ^[1-9][0-9]*$ ]]; then
  echo "error: max_prs must be a positive integer (got '$MAX_PRS')" >&2
  exit 2
fi

for cmd in gh python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required command '$cmd' not found on PATH" >&2
    exit 127
  fi
done

OWNER="${REPO%%/*}"
NAME="${REPO#*/}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

python3 - "$OWNER" "$NAME" "$PREFIX" "$MAX_PRS" "$REPO_ROOT" "$REPO" <<'PY'
import json
import re
import subprocess
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

owner, name, prefix, max_prs_str, repo_root_str, repo_slug = sys.argv[1:7]
max_prs = int(max_prs_str)
repo_root = Path(repo_root_str)

QUERY = """
query($owner:String!, $name:String!, $first:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(states:OPEN, first:$first, after:$after, orderBy:{field:UPDATED_AT, direction:DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        isDraft
        baseRefName
        headRefName
        mergeable
        mergeStateStatus
        createdAt
        labels(first:15) { nodes { name } }
        files(first:100) { totalCount nodes { path } }
        commits(last:1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(first:100) {
                  nodes {
                    __typename
                    ... on CheckRun { name status conclusion }
                    ... on StatusContext { context state }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
"""


def fetch_page(page_size: int, cursor: str | None) -> dict:
    cmd = [
        "gh",
        "api",
        "graphql",
        "-f",
        f"owner={owner}",
        "-f",
        f"name={name}",
        "-F",
        f"first={page_size}",
        "-f",
        f"query={QUERY}",
    ]
    if cursor is not None:
        cmd.extend(["-f", f"after={cursor}"])

    last_err = ""
    for attempt in range(2):
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode == 0 and proc.stdout.strip():
            try:
                payload = json.loads(proc.stdout)
            except json.JSONDecodeError as exc:
                last_err = f"invalid JSON from gh api graphql: {exc}"
            else:
                if payload.get("errors"):
                    last_err = f"GraphQL errors: {payload['errors']}"
                else:
                    return payload
        else:
            last_err = proc.stderr.strip() or f"gh api graphql exited {proc.returncode}"
        if attempt == 0:
            time.sleep(1)

    print(f"error: failed to query {repo_slug}: {last_err}", file=sys.stderr)
    sys.exit(1)


nodes: list[dict] = []
total_open = 0
cursor: str | None = None
while len(nodes) < max_prs:
    page_size = min(10, max_prs - len(nodes))
    payload = fetch_page(page_size, cursor)
    repo_data = (payload.get("data") or {}).get("repository")
    if not repo_data:
        print(f"error: repository not found or inaccessible: {repo_slug}", file=sys.stderr)
        sys.exit(1)
    pr_conn = repo_data["pullRequests"]
    total_open = int(pr_conn.get("totalCount") or 0)
    page_nodes = pr_conn.get("nodes") or []
    nodes.extend(page_nodes)
    page_info = pr_conn.get("pageInfo") or {}
    if not page_info.get("hasNextPage") or not page_info.get("endCursor") or not page_nodes:
        break
    cursor = page_info["endCursor"]

now = datetime.now(timezone.utc)

# Prefer the repository's real ui_surface_lifecycle_guard classifier when its
# optional dependencies (PyYAML, markdown-it-py) are available; otherwise fall
# back to a stdlib-only matcher covering CONTROL_PATTERNS and legacy UI roots.
try:
    sys.path.insert(0, str(repo_root / "tools"))
    import ui_surface_lifecycle_guard as _uig  # type: ignore

    _policy = _uig.load_guard_policy(repo_root / _uig.DEFAULT_REGISTRY_REL)
    guard_fn = lambda path: _uig.path_is_guarded(path, _policy)
    guard_mode = "exact"
except Exception:
    _FALLBACK_CONTROL_EXACT = {
        "AGENTS.md",
        "CLAUDE.md",
        "conftest.py",
        "docs/architecture/convergence/REGISTRY.yaml",
        "docs/architecture/convergence/UNIFIED_UI_CUTOVER.md",
        "pyproject.toml",
        "pytest.ini",
        "setup.cfg",
        "tox.ini",
        "tests/conftest.py",
        "tools/ui_surface_lifecycle_guard.py",
        "tests/test_ui_surface_lifecycle_guard.py",
        "tests/test_adversarial_review_scripts.py",
        ".github/scripts/resolve_release_tag.sh",
        ".github/pull_request_template.md",
        "requirements/ui-lifecycle-guard.txt",
        "docs/adversarial-review-workflow.md",
        "tools/hooks/prod-guard.sh",
        "tools/guard-check.py",
        "tools/ota_handset_evidence.py",
        "oracle-bootstrap.sh",
        "oracle-deploy.sh",
        "scripts/apply-apex-login-redirects.sh",
        "scripts/host_perm_setup.sh",
        "scripts/install_crons.sh",
        "tools/migration_drift.py",
        "tools/predeploy_log_capture.sh",
        "deployment/nginx-app-factorylm.conf",
        "deployment/nginx-factorylm-marketing.conf",
        "deployment/nginx-stg-factorylm.conf",
        "deployment/nginx-updates-factorylm.conf",
        "mira-hub/src/app/api/me/route.ts",
        "mira-hub/src/app/api/mobile/live-update/manifest/route.ts",
        "mira-mobile/src/api/resources.ts",
    }
    _FALLBACK_PREFIXES = (
        ".agents/rules/",
        ".claude/",
        ".github/workflows/",
        ".githooks/",
        "scripts/adversarial-review",
        "mira-web/public/",
        "mira-hub/public/",
        "mira-mobile/public/",
        "mira-mobile/android/",
        "mira-mobile/ios/",
        "mira-web/emails/",
        "deployment/ota-download/",
    )
    _CANONICAL_PREFIXES = (
        "mira-web/src/factorylm-ui/",
        "mira-hub/src/factorylm-ui/",
        "mira-mobile/src/factorylm-ui/",
        "mira-mobile/src/unified/",
    )
    _CANONICAL_EXACT = {
        "mira-mobile/src/screens/UnifiedChat.tsx",
        "mira-mobile/src/screens/UnifiedRoot.tsx",
    }
    _ANDROID_TEST_RE = re.compile(
        r"^mira-mobile/android/[^/]+/src/(?:test|androidTest|testFixtures)(?:[A-Z][^/]*)?/"
    )
    _LEGACY_UI_EXTS = (".tsx", ".jsx", ".css", ".scss", ".sass", ".less", ".html")
    _TEST_FILE_RE = re.compile(r"(?:/__tests__/|\.(?:test|spec)\.[cm]?[jt]sx?$)")
    _ROOT_COMPOSE_RE = re.compile(r"^(?:docker-)?compose[^/]*\.ya?ml$", re.IGNORECASE)
    _ROOT_CONF_RE = re.compile(r"^[^/]+\.conf$", re.IGNORECASE)

    def guard_fn(path: str) -> bool:
        if path in _FALLBACK_CONTROL_EXACT:
            return True
        if _ANDROID_TEST_RE.match(path):
            return False
        if any(path.startswith(p) for p in _FALLBACK_PREFIXES):
            return True
        if _ROOT_COMPOSE_RE.match(path) or _ROOT_CONF_RE.match(path):
            return True
        if path.startswith(("mira-web/src/", "mira-hub/src/", "mira-mobile/src/")):
            if path in _CANONICAL_EXACT or any(path.startswith(c) for c in _CANONICAL_PREFIXES):
                return False
            if _TEST_FILE_RE.search(path):
                return False
            if path.startswith("mira-hub/src/app/api/"):
                return False
            if path.endswith(_LEGACY_UI_EXTS) or path.startswith(("mira-hub/src/app/", "mira-web/src/views/")):
                return True
        return False

    guard_mode = "stdlib-fallback"

cands = []
parked_skipped = 0
for p in nodes:
    labels = {l["name"].lower() for l in (p.get("labels") or {}).get("nodes") or []}
    if "parked" in labels:
        parked_skipped += 1
        continue
    if prefix != "ALL" and not p["headRefName"].startswith(prefix):
        continue
    cands.append(p)

file_owners: dict[str, list[int]] = defaultdict(list)
rows = []
for p in cands:
    created = datetime.fromisoformat(p["createdAt"].replace("Z", "+00:00"))
    age_h = max(0, int((now - created).total_seconds() // 3600))
    files_conn = p.get("files") or {}
    file_nodes = files_conn.get("nodes") or []
    files = [f["path"] for f in file_nodes]
    file_total = int(files_conn.get("totalCount") or len(files))
    for f in files:
        file_owners[f].append(p["number"])
    guarded_hits = [f for f in files if guard_fn(f)]
    ui_guard = bool(guarded_hits)

    commit_nodes = (p.get("commits") or {}).get("nodes") or []
    rollup = (
        ((commit_nodes[-1].get("commit") or {}).get("statusCheckRollup") or {})
        if commit_nodes
        else {}
    )
    ctxs = (rollup.get("contexts") or {}).get("nodes") or []
    ok = fail = pend = 0
    stg = "MISSING"
    ci_gate = "MISSING"
    for c in ctxs:
        if c["__typename"] == "CheckRun":
            nm = c["name"]
            conc = (c["conclusion"] or "").upper()
            st = (c["status"] or "").upper()
            val = conc or st
            if nm == "staging-gate":
                stg = val
            elif nm == "CI Gate":
                ci_gate = val
            if conc in ("SUCCESS", "NEUTRAL"):
                ok += 1
            elif conc in ("FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"):
                fail += 1
            elif conc not in ("SKIPPED", "CANCELLED"):
                pend += 1
        else:
            nm = c["context"]
            st = (c["state"] or "").upper()
            if nm == "staging-gate":
                stg = st
            elif nm == "CI Gate":
                ci_gate = st
            if st == "SUCCESS":
                ok += 1
            elif st in ("FAILURE", "ERROR"):
                fail += 1
            else:
                pend += 1

    rows.append(
        {
            "number": p["number"],
            "age_h": age_h,
            "is_draft": p["isDraft"],
            "base": p["baseRefName"],
            "mergeable": p["mergeable"],
            "merge_state": p["mergeStateStatus"],
            "ci": f"{ok}P/{fail}F/{pend}W",
            "stg": stg,
            "ci_gate": ci_gate,
            "ui_guard": ui_guard,
            "guarded_hits": guarded_hits,
            "file_count": file_total,
            "truncated_files": file_total > len(files),
            "branch": p["headRefName"],
            "title": p["title"],
            "fail": fail,
            "pend": pend,
        }
    )

print(
    f"Evening PR Readiness — {repo_slug} (filter={prefix}, candidates={len(rows)}, "
    f"parked_skipped={parked_skipped}, inspected={len(nodes)}/{total_open} open, "
    f"uig_mode={guard_mode})"
)
header = (
    f"{'PR':<7} {'AGE':<6} {'DRFT':<5} {'MERGE':<12} {'CI(P/F/W)':<12} "
    f"{'STG-GATE':<10} {'CI-GATE':<9} {'UIG':<4} {'F#':<5} {'BRANCH / TITLE'}"
)
print(header)
print("-" * 124)
for r in rows:
    flag = "!" if r["age_h"] >= 48 else " "
    fc_str = f"{r['file_count']}+" if r["truncated_files"] else str(r["file_count"])
    base_note = f" [base:{r['base']}]" if r["base"] != "main" else ""
    print(
        f"#{r['number']:<6} {r['age_h']:>3}h{flag} {'yes' if r['is_draft'] else 'no':<5} "
        f"{r['mergeable']:<12} {r['ci']:<12} {r['stg']:<10} {r['ci_gate']:<9} "
        f"{'YES' if r['ui_guard'] else '-':<4} {fc_str:<5} "
        f"{r['branch']}{base_note} | {r['title'][:44]}"
    )

collisions = {f: sorted(set(prs)) for f, prs in file_owners.items() if len(set(prs)) > 1}
print("\nFILE COLLISIONS:" if collisions else "\nFILE COLLISIONS: None (all candidate PRs disjoint)")
for f, prs in sorted(collisions.items()):
    print(f"  {f} -> {', '.join(f'#{n}' for n in prs)}")

uig_prs = [r for r in rows if r["ui_guard"]]
if uig_prs:
    print("\nUI-LIFECYCLE-GUARD TOUCHES (need Reason / Canonical replacement impact / Rollback):")
    for r in uig_prs:
        sample = ", ".join(r["guarded_hits"][:3])
        extra = f" (+{len(r['guarded_hits']) - 3} more)" if len(r["guarded_hits"]) > 3 else ""
        print(f"  #{r['number']}: {sample}{extra}")

ready_now = sorted(
    [
        r
        for r in rows
        if r["base"] == "main"
        and r["mergeable"] == "MERGEABLE"
        and r["fail"] == 0
        and r["pend"] == 0
        and r["stg"] in ("SUCCESS", "SKIPPED")
        and r["ci_gate"] in ("SUCCESS", "SKIPPED")
    ],
    key=lambda r: (r["file_count"], r["number"]),
)
print(
    "\nGREEN MERGE-READY CANDIDATES (main-targeted, smallest-first):",
    ", ".join(f"#{r['number']}" for r in ready_now) or "None",
)
PY
