"""Guard: machine-readable REPO_INDEX.yaml stays valid and in sync with the repo.

Enforces:
  1. Valid YAML with required top-level schema keys and allowed vocabularies.
  2. Zero duplicate module names or paths.
  3. Every canonical doc, module path, and module entrypoint exists on disk.
  4. Every active (non-ORPHAN, non-ARCHIVED) module in MODULES.md is indexed,
     excluding the 3 confirmed Wave 2B archived orphans so this suite passes
     both on current main and after PR #6625 merges.
  5. Every standard_commands entry in REPO_INDEX.yaml matches a target in root Makefile.
  6. Every referenced ADR ID corresponds to an existing ADR document in docs/adr/.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent
INDEX_PATH = REPO_ROOT / "REPO_INDEX.yaml"
MANIFEST_PATH = REPO_ROOT / "MODULES.md"
MAKEFILE_PATH = REPO_ROOT / "Makefile"
ADR_DIR = REPO_ROOT / "docs" / "adr"

REQUIRED_TOP_LEVEL_KEYS = {
    "schema_version",
    "repo",
    "canonical_docs",
    "standard_commands",
    "modules",
}

REQUIRED_MODULE_KEYS = {
    "name",
    "path",
    "status",
    "owner",
    "language",
    "summary",
    "entrypoints",
    "test_command",
    "safety_tier",
    "adrs",
}

ALLOWED_SAFETY_TIERS = {
    "safety-critical",
    "prod-runtime",
    "ci-tooling",
    "bench-sim",
    "docs-reference",
}

ALLOWED_STATUSES = {
    "DEPLOYED",
    "CORE",
    "CI",
    "BENCH",
    "DEFERRED",
    "LIBRARY",
    "APP",
    "SUPPORT",
}

# Confirmed Wave 2B archived orphans (PR #6625): explicitly ignored if still
# listed as ORPHAN in MODULES.md on main and forbidden from REPO_INDEX.yaml.
ARCHIVED_WAVE2B_ORPHANS = {
    "mira-ignition-exchange",
    "mira-machine-logic-graph",
    "paperclip",
}

# Verified active in PR #6625 (promoted out of ORPHAN -> CI / BENCH).
VERIFIED_ACTIVE_MODULES = {
    "mira-contextualizer",
    "mira-trend-viewer",
}

ADR_ID_RE = re.compile(r"^ADR-(\d{4})$")
MAKEFILE_TARGET_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?!=)", re.MULTILINE)


def _load_index() -> dict[str, Any]:
    assert INDEX_PATH.is_file(), "REPO_INDEX.yaml is missing at repo root"
    data = yaml.safe_load(INDEX_PATH.read_text(encoding="utf-8"))
    assert isinstance(data, dict), "REPO_INDEX.yaml must parse to a YAML mapping"
    return data


def _parse_modules_manifest() -> dict[str, str]:
    assert MANIFEST_PATH.is_file(), "MODULES.md is missing at repo root"
    rows: dict[str, str] = {}
    for line in MANIFEST_PATH.read_text(encoding="utf-8").splitlines():
        match = re.match(r"^\|\s*([A-Za-z0-9_-]+)\s*\|\s*([A-Z]+)\s*\|", line)
        if not match:
            continue
        name, status = match.group(1), match.group(2)
        if name.lower() == "module":
            continue
        rows[name] = status
    assert rows, "MODULES.md contains no parseable module rows"
    return rows


def _parse_makefile_targets() -> set[str]:
    assert MAKEFILE_PATH.is_file(), "Makefile is missing at repo root"
    text = MAKEFILE_PATH.read_text(encoding="utf-8")
    return {m.group(1) for m in MAKEFILE_TARGET_RE.finditer(text)}


def test_top_level_schema_and_metadata():
    index = _load_index()
    missing_keys = sorted(REQUIRED_TOP_LEVEL_KEYS - set(index))
    assert not missing_keys, f"REPO_INDEX.yaml missing top-level keys: {missing_keys}"
    assert index["schema_version"] == 1, "schema_version must be integer 1"
    assert index["repo"] == "Mikecranesync/MIRA", "repo must be Mikecranesync/MIRA"
    assert isinstance(index["canonical_docs"], dict) and index["canonical_docs"]
    assert isinstance(index["standard_commands"], dict) and index["standard_commands"]
    assert isinstance(index["modules"], list) and index["modules"]


def test_canonical_docs_exist():
    index = _load_index()
    missing = [
        f"{key}: {rel_path}"
        for key, rel_path in index["canonical_docs"].items()
        if not isinstance(rel_path, str) or not (REPO_ROOT / rel_path).exists()
    ]
    assert not missing, f"canonical_docs entries missing on disk: {missing}"


def test_modules_schema_and_allowed_values():
    index = _load_index()
    errors: list[str] = []

    for i, entry in enumerate(index["modules"]):
        if not isinstance(entry, dict):
            errors.append(f"modules[{i}] is not a mapping")
            continue

        label = entry.get("name", f"modules[{i}]")
        missing = sorted(REQUIRED_MODULE_KEYS - set(entry))
        if missing:
            errors.append(f"{label}: missing required keys {missing}")
            continue

        if entry["safety_tier"] not in ALLOWED_SAFETY_TIERS:
            errors.append(
                f"{label}: invalid safety_tier {entry['safety_tier']!r} "
                f"(allowed: {sorted(ALLOWED_SAFETY_TIERS)})"
            )

        if entry["status"] not in ALLOWED_STATUSES:
            errors.append(
                f"{label}: invalid status {entry['status']!r} (allowed: {sorted(ALLOWED_STATUSES)})"
            )

        for str_field in ("name", "path", "owner", "language", "summary"):
            val = entry[str_field]
            if not isinstance(val, str) or not val.strip():
                errors.append(f"{label}: {str_field} must be a non-empty string")
        if isinstance(entry["summary"], str) and "\n" in entry["summary"].strip():
            errors.append(f"{label}: summary must be a single line")

        entrypoints = entry["entrypoints"]
        if not isinstance(entrypoints, list) or not entrypoints:
            errors.append(f"{label}: entrypoints must be a non-empty list")

        test_cmd = entry["test_command"]
        if test_cmd is not None and (not isinstance(test_cmd, str) or not test_cmd.strip()):
            errors.append(f"{label}: test_command must be a non-empty string or null")

        adrs = entry["adrs"]
        if not isinstance(adrs, list) or not all(
            isinstance(a, str) and ADR_ID_RE.match(a) for a in adrs
        ):
            errors.append(f"{label}: adrs must be a list of ADR-NNNN strings, got {adrs!r}")

    assert not errors, "REPO_INDEX.yaml schema violations:\n  " + "\n  ".join(errors)


def test_no_duplicate_module_names_or_paths():
    index = _load_index()
    names = [m["name"] for m in index["modules"]]
    paths = [m["path"].rstrip("/") for m in index["modules"]]

    dup_names = sorted({n for n in names if names.count(n) > 1})
    dup_paths = sorted({p for p in paths if paths.count(p) > 1})

    assert not dup_names, f"Duplicate module names in REPO_INDEX.yaml: {dup_names}"
    assert not dup_paths, f"Duplicate module paths in REPO_INDEX.yaml: {dup_paths}"


def test_all_module_paths_and_entrypoints_exist():
    index = _load_index()
    missing_paths: list[str] = []
    missing_entrypoints: list[str] = []
    out_of_scope_entrypoints: list[str] = []

    for entry in index["modules"]:
        name = entry["name"]
        mod_rel = entry["path"].rstrip("/")
        mod_dir = REPO_ROOT / mod_rel
        if not mod_dir.is_dir():
            missing_paths.append(f"{name} -> {mod_rel}")
            continue

        for ep in entry["entrypoints"]:
            ep_clean = ep.rstrip("/")
            ep_path = REPO_ROOT / ep_clean
            if not ep_path.exists():
                missing_entrypoints.append(f"{name}: {ep}")
            elif ep_clean != mod_rel and not ep_clean.startswith(f"{mod_rel}/"):
                out_of_scope_entrypoints.append(f"{name}: {ep} (outside {mod_rel}/)")

    assert not missing_paths, f"Module directories missing on disk: {missing_paths}"
    assert not missing_entrypoints, f"Module entrypoints missing on disk: {missing_entrypoints}"
    assert not out_of_scope_entrypoints, (
        f"Entrypoints must live inside their module path: {out_of_scope_entrypoints}"
    )


def test_all_active_manifest_modules_are_indexed():
    index = _load_index()
    manifest = _parse_modules_manifest()

    indexed_names = {m["name"] for m in index["modules"]}

    # Every non-ORPHAN, non-ARCHIVED module in MODULES.md must appear in REPO_INDEX.yaml.
    # Ignore the 3 confirmed Wave 2B orphans even if main's MODULES.md still lists them.
    expected_from_manifest = {
        name
        for name, status in manifest.items()
        if status not in {"ORPHAN", "ARCHIVED"} and name not in ARCHIVED_WAVE2B_ORPHANS
    }
    expected_all = expected_from_manifest | VERIFIED_ACTIVE_MODULES

    missing = sorted(expected_all - indexed_names)
    assert not missing, (
        f"Active module(s) missing from REPO_INDEX.yaml: {missing}. "
        "Add a verified entry to REPO_INDEX.yaml."
    )

    accidentally_indexed = sorted(indexed_names & ARCHIVED_WAVE2B_ORPHANS)
    assert not accidentally_indexed, (
        f"Archived Wave 2B orphan(s) must not appear in REPO_INDEX.yaml: {accidentally_indexed}"
    )


def test_standard_commands_match_makefile_targets():
    index = _load_index()
    makefile_targets = _parse_makefile_targets()

    missing_targets: list[str] = []
    bad_commands: list[str] = []

    for target, spec in index["standard_commands"].items():
        if target not in makefile_targets:
            missing_targets.append(target)

        if isinstance(spec, dict):
            cmd = spec.get("command")
            desc = spec.get("description")
            if not isinstance(cmd, str) or not cmd.strip().startswith(f"make {target}"):
                bad_commands.append(f"{target}: command={cmd!r}")
            if not isinstance(desc, str) or not desc.strip():
                bad_commands.append(f"{target}: missing description")
        elif isinstance(spec, str):
            if not spec.strip().startswith(f"make {target}"):
                bad_commands.append(f"{target}: {spec!r}")
        else:
            bad_commands.append(f"{target}: unsupported spec type {type(spec).__name__}")

    assert not missing_targets, (
        f"standard_commands target(s) not found in root Makefile: {sorted(missing_targets)}"
    )
    assert not bad_commands, f"Malformed standard_commands entries: {bad_commands}"


def test_referenced_adrs_exist():
    index = _load_index()
    existing_nums = {
        m.group(1)
        for p in ADR_DIR.glob("*.md")
        if (m := re.match(r"^(\d{4})-", p.name)) is not None
    }
    missing: list[str] = []
    for entry in index["modules"]:
        for adr in entry["adrs"]:
            match = ADR_ID_RE.match(adr)
            if not match or match.group(1) not in existing_nums:
                missing.append(f"{entry['name']}: {adr}")
    assert not missing, f"Referenced ADR(s) not found in docs/adr/: {missing}"
