"""W9 IP-isolation and clean-install import boundary tests (BD-1, #6594, AT-15).

Verifies that the standalone ``mira-voice-twilio/`` package has:
1. Zero monorepo path imports or ``sys.path`` hacks (``mira-mcp``, ``mira-bots``,
   ``oem_pack_store``, ``kg_sqlite_store``, ``../tools``, ``../mira-mcp``, ``../packages``).
2. Zero retired third-party LLM provider imports or runtime string references.
3. Zero committed proprietary database files or ``.planning`` directories.
4. No premature public OSS ``LICENSE`` file while ``D5`` is held for ``G4``/``G5``.
5. Clean isolated importability of ``fixtures/build_fixture_db.py`` with no monorepo
   on ``sys.path``.
"""

from __future__ import annotations

import ast
import re
import subprocess
import sys
from pathlib import Path

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
RUNTIME_DIRS: tuple[Path, ...] = (
    PACKAGE_ROOT / "src",
    PACKAGE_ROOT / "fixtures",
    PACKAGE_ROOT / "web",
)

FORBIDDEN_IMPORT_MODULES: tuple[str, ...] = (
    "mira_mcp",
    "mira_bots",
    "oem_pack_store",
    "kg_sqlite_store",
    "anthropic",
    "claude",
)

FORBIDDEN_PATH_HACK_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\.\.[/\\](tools|mira-mcp|mira-bots|packages|mira-hub|mira-web)"),
    re.compile(r"['\"]mira-mcp['\"]"),
    re.compile(r"['\"]mira-bots['\"]"),
    re.compile(r"~/\.config/mira-voice"),
)

FORBIDDEN_PROVIDER_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\banthropic\b", re.IGNORECASE),
    re.compile(r"\bclaude\b", re.IGNORECASE),
)

FORBIDDEN_DB_SUFFIXES: frozenset[str] = frozenset(
    {".db", ".sqlite", ".sqlite3", ".sqlite-wal", ".sqlite-shm", ".pack"}
)

RUNTIME_TEXT_SUFFIXES: frozenset[str] = frozenset(
    {".py", ".json", ".js", ".ts", ".tsx", ".html", ".css", ".yaml", ".yml", ".toml"}
)


def _iter_runtime_files() -> list[Path]:
    files: list[Path] = []
    for directory in RUNTIME_DIRS:
        if not directory.exists():
            continue
        for path in sorted(directory.rglob("*")):
            if not path.is_file():
                continue
            if "__pycache__" in path.parts or ".pytest_cache" in path.parts:
                continue
            files.append(path)
    return files


def _extract_imported_names(py_path: Path) -> set[str]:
    tree = ast.parse(py_path.read_text(encoding="utf-8"), filename=str(py_path))
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported.add(alias.name)
                imported.update(alias.name.split("."))
        elif isinstance(node, ast.ImportFrom):
            if node.module:
                imported.add(node.module)
                imported.update(node.module.split("."))
            for alias in node.names:
                imported.add(alias.name)
    return imported


def test_zero_monorepo_or_banned_imports_in_runtime_python() -> None:
    py_files = [p for p in _iter_runtime_files() if p.suffix == ".py"]
    assert py_files, "expected at least fixtures/build_fixture_db.py in runtime scan"

    violations: list[str] = []
    for py_path in py_files:
        imported = _extract_imported_names(py_path)
        for forbidden in FORBIDDEN_IMPORT_MODULES:
            if forbidden in imported:
                violations.append(f"{py_path.relative_to(PACKAGE_ROOT)}: imports {forbidden!r}")

        source = py_path.read_text(encoding="utf-8")
        for pattern in FORBIDDEN_PATH_HACK_PATTERNS:
            if pattern.search(source):
                violations.append(
                    f"{py_path.relative_to(PACKAGE_ROOT)}: matches forbidden path {pattern.pattern}"
                )

    assert not violations, "Forbidden monorepo/provider imports found:\n" + "\n".join(violations)


def test_zero_retired_provider_strings_in_runtime_and_fixtures() -> None:
    violations: list[str] = []
    for path in _iter_runtime_files():
        if path.suffix.lower() not in RUNTIME_TEXT_SUFFIXES:
            continue
        content = path.read_text(encoding="utf-8")
        for pattern in FORBIDDEN_PROVIDER_PATTERNS:
            if pattern.search(content):
                violations.append(f"{path.relative_to(PACKAGE_ROOT)}: matches {pattern.pattern!r}")

    assert not violations, "Forbidden provider references found:\n" + "\n".join(violations)


def test_zero_proprietary_db_files_or_planning_dirs_in_package() -> None:
    db_files: list[str] = []
    planning_paths: list[str] = []

    for path in sorted(PACKAGE_ROOT.rglob("*")):
        if "__pycache__" in path.parts or ".pytest_cache" in path.parts:
            continue
        rel = str(path.relative_to(PACKAGE_ROOT))
        if ".planning" in path.parts:
            planning_paths.append(rel)
        if path.is_file() and path.suffix.lower() in FORBIDDEN_DB_SUFFIXES:
            db_files.append(rel)

    assert not db_files, f"Proprietary/binary DB files committed in standalone tree: {db_files}"
    assert not planning_paths, f"Forbidden .planning paths in standalone tree: {planning_paths}"


def test_no_public_oss_license_committed_while_d5_held() -> None:
    """D5 (MIT vs. Apache-2.0) is held for G4/G5; root LICENSE must not exist in G1."""
    assert not (PACKAGE_ROOT / "LICENSE").exists(), (
        "Do not commit mira-voice-twilio/LICENSE in G1 while D5 is held for G4/G5"
    )


def test_isolated_clean_install_import_of_fixture_builder() -> None:
    """Import build_fixture_db in isolated Python mode (-I) with zero monorepo sys.path."""
    fixtures_dir = PACKAGE_ROOT / "fixtures"
    code = (
        "import sys; "
        f"sys.path.insert(0, {str(fixtures_dir)!r}); "
        "import build_fixture_db as b; "
        "doc, raw = b.load_public_summaries(); "
        "manifest = b.build_manifest_dict(doc, raw); "
        "assert manifest['entry_count'] == 20; "
        "print(manifest['fixture_manifest_sha256'])"
    )
    proc = subprocess.run(
        [sys.executable, "-I", "-c", code],
        cwd=str(PACKAGE_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, (
        f"Isolated import failed:\nSTDOUT:{proc.stdout}\nSTDERR:{proc.stderr}"
    )
    digest = proc.stdout.strip()
    assert len(digest) == 64 and all(ch in "0123456789abcdef" for ch in digest)
