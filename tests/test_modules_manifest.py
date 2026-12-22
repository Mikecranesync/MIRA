"""Guard: MODULES.md lifecycle manifest and repo-root directory allowlist stay in sync.

Fails if:
  1. A qualifying top-level module directory is missing from the MODULES.md table.
  2. A module listed in MODULES.md no longer exists as a top-level directory.
  3. Any non-hidden top-level directory at the repository root is unlisted in both
     MODULES.md and ALLOWED_ROOT_DIRS (preventing ad-hoc root clutter).
  4. A directory is double-listed in both MODULES.md and ALLOWED_ROOT_DIRS.
  5. A status in MODULES.md is outside VALID_STATUSES.

Qualifying = top-level dirs matching ``mira-*`` plus the explicit extras below.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST = REPO_ROOT / "MODULES.md"

# Explicit allowlist of non-module top-level directories permitted at the
# repository root without a MODULES.md row. Every non-hidden top-level directory
# must appear either in MODULES.md or in this set. Do NOT add ad-hoc scratch or
# experiment folders at repo root; put new modules in MODULES.md or place helper
# scripts/docs under tools/, scripts/, or docs/.
ALLOWED_ROOT_DIRS: set[str] = {
    # Core repo plumbing, configuration, contracts, documentation, and tests
    "config",
    "contracts",
    "deployment",
    "device-profiles",
    "docs",
    "evals",
    "infra",
    "install",
    "requirements",
    "scripts",
    "tests",
    "tools",
    "wiki",
    # Active domain packages, evaluation corpora, and non-compose subsystems
    "answer_radar",
    "demo",
    "factorylm_ai",
    "internet_print_tests",
    "machine-print-pack",
    "materialized_evidence",
    "ontology",
    "printsense",
    # Business, marketing, research, and legacy staging/output directories
    # (`mira_copy` uses an underscore so it does not match the `mira-*` glob)
    "Mira-BizDev",
    "PRDS",
    "bravo",
    "calendar",
    "content_strategy",
    "dogfood-output",
    "marketing",
    "mira_copy",
    "outputs",
    "reports",
    "research",
    "samples",
}

# Purely tool-generated, gitignored local/CI build or cache directories that may
# exist at repo root during test runs without being tracked repository directories.
TRANSIENT_IGNORED_DIRS: set[str] = {
    "__pycache__",
    "build",
    "dist",
    "graphify-out",
    "htmlcov",
    "node_modules",
    "test-results",
    "venv",
}

# Non-mira-* dirs that DO qualify as modules in MODULES.md.
EXTRA_MODULES: set[str] = {"plc", "simlab", "ignition", "nango-integrations"}

VALID_STATUSES: set[str] = {"DEPLOYED", "BENCH", "CI", "DEFERRED", "LEGACY", "ORPHAN"}


def top_level_dirs(root: Path = REPO_ROOT) -> set[str]:
    """Return all non-hidden top-level directory names under ``root``."""
    return {p.name for p in root.iterdir() if p.is_dir() and not p.name.startswith(".")}


def qualifying_dirs(root: Path = REPO_ROOT) -> set[str]:
    out: set[str] = set()
    for name in top_level_dirs(root):
        if name in ALLOWED_ROOT_DIRS or name in TRANSIENT_IGNORED_DIRS:
            continue
        if name.startswith("mira-") or name in EXTRA_MODULES:
            out.add(name)
    return out


def find_unregistered_root_dirs(
    actual_dirs: set[str],
    manifest_names: set[str],
    allowed_dirs: set[str] = ALLOWED_ROOT_DIRS,
    transient_dirs: set[str] = TRANSIENT_IGNORED_DIRS,
) -> list[str]:
    """Return sorted non-hidden root dirs absent from manifest, allowlist, and transient set."""
    known = manifest_names | allowed_dirs | transient_dirs
    return sorted(d for d in actual_dirs if not d.startswith(".") and d not in known)


def manifest_rows() -> dict[str, str]:
    """Parse the MODULES.md table -> {module: status}."""
    assert MANIFEST.exists(), "MODULES.md is missing at repo root"
    rows: dict[str, str] = {}
    for line in MANIFEST.read_text(encoding="utf-8").splitlines():
        m = re.match(r"^\|\s*([A-Za-z0-9_-]+)\s*\|\s*([A-Z]+)\s*\|", line)
        if not m:
            continue
        name, status = m.group(1), m.group(2)
        if name.lower() == "module":  # header row
            continue
        rows[name] = status
    assert rows, "MODULES.md contains no parseable table rows"
    return rows


def test_every_qualifying_dir_is_in_manifest():
    missing = sorted(qualifying_dirs() - set(manifest_rows()))
    assert not missing, (
        f"Top-level module dir(s) missing from MODULES.md: {missing}. "
        "Add a row (module | status | evidence | note) or add the dir to "
        "ALLOWED_ROOT_DIRS in tests/test_modules_manifest.py with a justification."
    )


def test_every_manifest_module_exists():
    stale = sorted(name for name in manifest_rows() if not (REPO_ROOT / name).is_dir())
    assert not stale, (
        f"MODULES.md lists module dir(s) that no longer exist: {stale}. "
        "Remove the row or restore the directory."
    )


def test_every_top_level_dir_is_in_manifest_or_allowlist():
    unregistered = find_unregistered_root_dirs(
        top_level_dirs(),
        set(manifest_rows()),
    )
    assert not unregistered, (
        f"Unregistered top-level directory(ies) at repo root: {unregistered}. "
        "Avoid adding ad-hoc root clutter — if this is a new module, register it "
        "in MODULES.md (module | status | evidence | note); if it is an intentional "
        "non-module top-level directory, document it in ALLOWED_ROOT_DIRS in "
        "tests/test_modules_manifest.py; otherwise move it under docs/, tools/, or scripts/."
    )


def test_allowed_root_dirs_disjoint_from_manifest():
    overlap = sorted(ALLOWED_ROOT_DIRS & set(manifest_rows()))
    assert not overlap, (
        f"Directory(ies) listed in both MODULES.md and ALLOWED_ROOT_DIRS: {overlap}. "
        "Keep modules in MODULES.md only and non-module root dirs in ALLOWED_ROOT_DIRS only."
    )


def test_allowed_root_dirs_have_no_stale_entries():
    stale = sorted(name for name in ALLOWED_ROOT_DIRS if not (REPO_ROOT / name).is_dir())
    assert not stale, (
        f"ALLOWED_ROOT_DIRS lists top-level dir(s) that no longer exist: {stale}. "
        "Remove archived/deleted dir(s) from ALLOWED_ROOT_DIRS so the allowlist stays tight."
    )


def test_statuses_are_valid():
    bad = {n: s for n, s in manifest_rows().items() if s not in VALID_STATUSES}
    assert not bad, (
        f"Invalid status value(s) in MODULES.md: {bad} (valid: {sorted(VALID_STATUSES)})"
    )


def test_root_dir_allowlist_guard_rejects_unregistered_dir():
    """Unit check: guard catches ad-hoc root clutter while allowing manifest/allowlist/dot/transient dirs."""
    actual = {"mira-hub", "docs", ".git", "__pycache__", "ad-hoc-scratch"}
    unregistered = find_unregistered_root_dirs(actual, manifest_names={"mira-hub"})
    assert unregistered == ["ad-hoc-scratch"]
