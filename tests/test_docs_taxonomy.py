"""Strict 4-Bucket Documentation Taxonomy CI Ratchet (Phase 3 Item 4).

Enforces repository documentation hygiene by pinning all legacy non-canonical
root ``*.md`` files and legacy ``docs/`` top-level entries in
``.docs-taxonomy-allowlist.txt`` while requiring all NEW documentation to live
in one of the 4 canonical governed buckets:

  1. ``docs/adr/``       — Immutable Architecture Decision Records
  2. ``docs/specs/``     — Frozen functional & technical specifications
  3. ``docs/runbooks/``  — Operational & incident procedures
  4. ``wiki/``           — Living reference & domain knowledge pages (repo root)

Minimal structural exceptions explicitly permitted outside the 4 buckets:
  - ``docs/architecture/`` (machine-generated ``container-map.md``,
    ``convergence/REGISTRY.yaml``, and C4 architecture diagrams)
  - ``docs/agents/``       (agent portability documentation)
  - ``docs/README.md``     (the 4-bucket taxonomy index itself)
  - Canonical root markdown files: ``AGENTS.md``, ``CHANGELOG.md``,
    ``CLAUDE.md``, ``MODULES.md``, ``PLAN.md``, ``README.md``, ``SECURITY.md``

Ratchet semantics:
  - Adding a NEW stray root ``*.md``, NEW direct ``docs/<file>``, or NEW ad-hoc
    ``docs/<subdir>/`` fails CI with guidance on which canonical bucket to use.
  - Deleting grandfathered entries listed in ``.docs-taxonomy-allowlist.txt``
    passes CI cleanly so cleanup waves can prune legacy docs freely without
    tightly coupling deletions to allowlist edits.
"""

from __future__ import annotations

import subprocess
from collections.abc import Iterable, Set as AbstractSet
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
ALLOWLIST_PATH = REPO_ROOT / ".docs-taxonomy-allowlist.txt"

# The 4 canonical governed documentation buckets (must exist and contain docs).
CANONICAL_FOUR_BUCKETS: tuple[str, ...] = (
    "docs/adr",
    "docs/specs",
    "docs/runbooks",
    "wiki",
)

# Canonical root-level markdown files always allowed at repository root.
CANONICAL_ROOT_DOCS: frozenset[str] = frozenset(
    {
        "AGENTS.md",
        "CHANGELOG.md",
        "CLAUDE.md",
        "MODULES.md",
        "PLAN.md",
        "README.md",
        "SECURITY.md",
    }
)

# Canonical immediate subdirectories under docs/:
# the 3 docs/* buckets (adr, specs, runbooks) plus minimal structural exceptions
# (architecture: machine-generated container-map & convergence registry;
#  agents: agent portability docs).
CANONICAL_DOCS_DIRS: frozenset[str] = frozenset(
    {
        "adr",
        "agents",
        "architecture",
        "runbooks",
        "specs",
    }
)

# Canonical direct files under docs/ (only the 4-bucket taxonomy index itself).
CANONICAL_DOCS_FILES: frozenset[str] = frozenset(
    {
        "README.md",
    }
)

VALID_ALLOWLIST_PREFIXES: frozenset[str] = frozenset({"root", "docs-dir", "docs-file"})

_BUCKET_GUIDANCE = (
    "Place new documentation in one of the 4 canonical governed buckets instead:\n"
    "  1. docs/adr/      — Immutable Architecture Decision Records (why we chose X over Y)\n"
    "  2. docs/specs/    — Frozen functional & technical specifications / PRDs / contracts\n"
    "  3. docs/runbooks/ — Operational, deploy, rollback, and incident procedures\n"
    "  4. wiki/          — Living reference, domain knowledge, guides, and playbooks\n"
    "\n"
    "See docs/README.md for the full 4-Bucket Documentation Taxonomy decision table."
)


def parse_taxonomy_allowlist(text: str) -> tuple[dict[str, set[str]], list[str]]:
    """Parse ``.docs-taxonomy-allowlist.txt`` into ``({prefix: {names}}, errors)``.

    Each non-empty, non-comment line must have the form ``<prefix>:<name>``
    where ``<prefix>`` is one of ``root``, ``docs-dir``, or ``docs-file``.
    Enforces:
      - no leading whitespace
      - valid prefix and single-segment non-empty name (no ``/``, ``\\``, ``..``)
      - no duplicate entries
      - strict lexicographical sort order across the whole file
      - disjointness from ``CANONICAL_ROOT_DOCS``, ``CANONICAL_DOCS_DIRS``,
        and ``CANONICAL_DOCS_FILES``
    """
    entries: dict[str, set[str]] = {prefix: set() for prefix in VALID_ALLOWLIST_PREFIXES}
    errors: list[str] = []
    seen_raw: set[str] = set()
    prev_raw: str | None = None

    canonical_by_prefix: dict[str, frozenset[str]] = {
        "root": CANONICAL_ROOT_DOCS,
        "docs-dir": CANONICAL_DOCS_DIRS,
        "docs-file": CANONICAL_DOCS_FILES,
    }

    for lineno, raw_line in enumerate(text.splitlines(), start=1):
        stripped_right = raw_line.rstrip(" \t")
        if not stripped_right or stripped_right.lstrip(" \t").startswith("#"):
            continue

        if stripped_right != stripped_right.lstrip(" \t"):
            errors.append(f"line {lineno}: unexpected leading whitespace: {raw_line!r}")
            continue

        if ":" not in stripped_right:
            errors.append(
                f"line {lineno}: expected '<prefix>:<name>' "
                f"(prefix in root|docs-dir|docs-file), got {raw_line!r}"
            )
            continue

        prefix, name = stripped_right.split(":", 1)
        if prefix not in VALID_ALLOWLIST_PREFIXES:
            errors.append(
                f"line {lineno}: invalid prefix {prefix!r}; "
                f"expected one of {sorted(VALID_ALLOWLIST_PREFIXES)}"
            )
            continue

        if not name or name != name.strip() or "/" in name or "\\" in name or name in {".", ".."}:
            errors.append(
                f"line {lineno}: invalid single-segment name {name!r} for prefix {prefix!r}"
            )
            continue

        if prefix == "root" and not name.lower().endswith(".md"):
            errors.append(
                f"line {lineno}: 'root:' entry must be a markdown (*.md) filename, got {name!r}"
            )
            continue

        if name in canonical_by_prefix[prefix]:
            errors.append(
                f"line {lineno}: {stripped_right!r} is already canonical and must not be "
                "listed in .docs-taxonomy-allowlist.txt"
            )
            continue

        if stripped_right in seen_raw:
            errors.append(f"line {lineno}: duplicate allowlist entry {stripped_right!r}")
            continue

        if prev_raw is not None and stripped_right < prev_raw:
            errors.append(
                f"line {lineno}: allowlist is not sorted "
                f"({stripped_right!r} appears after {prev_raw!r})"
            )

        seen_raw.add(stripped_right)
        entries[prefix].add(name)
        prev_raw = stripped_right

    return entries, errors


def git_tracked_files(repo_root: Path = REPO_ROOT) -> list[str]:
    """Return all git-tracked relative POSIX paths under ``repo_root``."""
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "ls-files", "-z"],
        check=True,
        capture_output=True,
    )
    return [
        entry.decode("utf-8", errors="surrogateescape")
        for entry in proc.stdout.split(b"\0")
        if entry
    ]


def check_canonical_four_buckets(
    repo_root: Path,
    tracked_paths: Iterable[str],
    buckets: Iterable[str] = CANONICAL_FOUR_BUCKETS,
) -> list[str]:
    """Verify every canonical bucket directory exists and contains tracked markdown docs."""
    tracked_list = list(tracked_paths)
    errors: list[str] = []

    for bucket in buckets:
        bucket_dir = repo_root / bucket
        if not bucket_dir.is_dir():
            errors.append(f"  {bucket}/: canonical bucket directory is missing")
            continue

        prefix = f"{bucket}/"
        md_count = sum(
            1 for p in tracked_list if p.startswith(prefix) and p.lower().endswith(".md")
        )
        if md_count == 0:
            errors.append(
                f"  {bucket}/: canonical bucket directory contains zero tracked *.md files"
            )

    return errors


def find_root_markdown_violations(
    tracked_paths: Iterable[str],
    allowlist_root: AbstractSet[str],
    canonical_root: AbstractSet[str] = CANONICAL_ROOT_DOCS,
) -> list[str]:
    """Return violations for tracked root-level ``*.md`` files outside canonical/allowlist sets.

    Deleted entries still listed in ``allowlist_root`` are ignored safely so
    cleanup PRs can remove legacy root docs without breaking CI.
    """
    violations: list[str] = []
    seen: set[str] = set()

    for rel_path in tracked_paths:
        if "/" in rel_path or not rel_path.lower().endswith(".md"):
            continue
        if rel_path in seen:
            continue
        seen.add(rel_path)

        if rel_path in canonical_root or rel_path in allowlist_root:
            continue

        violations.append(
            f"  {rel_path} (stray repo-root markdown file — not in CANONICAL_ROOT_DOCS)"
        )

    return sorted(violations)


def find_docs_top_level_violations(
    tracked_paths: Iterable[str],
    allowlist_docs_dirs: AbstractSet[str],
    allowlist_docs_files: AbstractSet[str],
    canonical_docs_dirs: AbstractSet[str] = CANONICAL_DOCS_DIRS,
    canonical_docs_files: AbstractSet[str] = CANONICAL_DOCS_FILES,
) -> list[str]:
    """Return violations for tracked immediate children of ``docs/`` outside canonical/allowlist.

    Checks both direct files (``docs/<file>``) and immediate subdirectories
    (``docs/<subdir>/...``). Deleted allowlist entries are ignored safely so
    cleanup PRs can prune legacy files and folders freely.
    """
    bad_files: set[str] = set()
    bad_dirs: dict[str, list[str]] = {}

    for rel_path in tracked_paths:
        if not rel_path.startswith("docs/"):
            continue
        parts = rel_path.split("/")
        if len(parts) == 2:
            filename = parts[1]
            if filename in canonical_docs_files or filename in allowlist_docs_files:
                continue
            bad_files.add(rel_path)
        elif len(parts) >= 3:
            dirname = parts[1]
            if dirname in canonical_docs_dirs or dirname in allowlist_docs_dirs:
                continue
            bad_dirs.setdefault(dirname, []).append(rel_path)

    violations: list[str] = []
    for dirname in sorted(bad_dirs):
        sample_paths = sorted(bad_dirs[dirname])
        sample = sample_paths[0]
        extra = f" (+{len(sample_paths) - 1} more)" if len(sample_paths) > 1 else ""
        violations.append(f"  docs/{dirname}/ (ad-hoc docs/ subdirectory; e.g. {sample}{extra})")
    for rel_path in sorted(bad_files):
        violations.append(f"  {rel_path} (stray direct file under docs/)")

    return violations


# ---------------------------------------------------------------------------
# Repository CI ratchets
# ---------------------------------------------------------------------------


def test_docs_taxonomy_allowlist_well_formed_and_sorted() -> None:
    """Verify .docs-taxonomy-allowlist.txt is sorted, unique, well-formed, and disjoint."""
    assert ALLOWLIST_PATH.is_file(), (
        f"Missing docs taxonomy allowlist at {ALLOWLIST_PATH.relative_to(REPO_ROOT)}"
    )
    entries, errors = parse_taxonomy_allowlist(ALLOWLIST_PATH.read_text(encoding="utf-8"))
    assert not errors, ".docs-taxonomy-allowlist.txt has format/ordering error(s):\n" + "\n".join(
        f"  - {err}" for err in errors
    )
    assert any(entries.values()), ".docs-taxonomy-allowlist.txt parsed zero entries"
    assert CANONICAL_ROOT_DOCS.isdisjoint(entries["root"])
    assert CANONICAL_DOCS_DIRS.isdisjoint(entries["docs-dir"])
    assert CANONICAL_DOCS_FILES.isdisjoint(entries["docs-file"])


def test_canonical_four_buckets_exist() -> None:
    """Verify docs/adr/, docs/specs/, docs/runbooks/, and wiki/ exist and contain markdown docs."""
    errors = check_canonical_four_buckets(
        repo_root=REPO_ROOT,
        tracked_paths=git_tracked_files(REPO_ROOT),
    )
    assert not errors, "Canonical 4-bucket documentation structure check failed:\n" + "\n".join(
        errors
    )


def test_no_new_stray_root_markdown_files() -> None:
    """Reject any new tracked root *.md file outside CANONICAL_ROOT_DOCS and allowlist."""
    assert ALLOWLIST_PATH.is_file(), (
        f"Missing docs taxonomy allowlist at {ALLOWLIST_PATH.relative_to(REPO_ROOT)}"
    )
    entries, errors = parse_taxonomy_allowlist(ALLOWLIST_PATH.read_text(encoding="utf-8"))
    assert not errors, "Fix .docs-taxonomy-allowlist.txt errors first:\n" + "\n".join(errors)

    violations = find_root_markdown_violations(
        tracked_paths=git_tracked_files(REPO_ROOT),
        allowlist_root=entries["root"],
    )
    assert not violations, (
        "Strict 4-Bucket Documentation Taxonomy ratchet failed: new stray root *.md file(s) "
        "detected!\n\n"
        + "\n".join(violations)
        + "\n\nAllowed canonical root markdown files:\n  "
        + ", ".join(sorted(CANONICAL_ROOT_DOCS))
        + "\n\n"
        + _BUCKET_GUIDANCE
    )


def test_no_new_stray_docs_top_level_entries() -> None:
    """Reject any new direct docs/<file> or ad-hoc docs/<subdir>/ outside canonical/allowlist."""
    assert ALLOWLIST_PATH.is_file(), (
        f"Missing docs taxonomy allowlist at {ALLOWLIST_PATH.relative_to(REPO_ROOT)}"
    )
    entries, errors = parse_taxonomy_allowlist(ALLOWLIST_PATH.read_text(encoding="utf-8"))
    assert not errors, "Fix .docs-taxonomy-allowlist.txt errors first:\n" + "\n".join(errors)

    violations = find_docs_top_level_violations(
        tracked_paths=git_tracked_files(REPO_ROOT),
        allowlist_docs_dirs=entries["docs-dir"],
        allowlist_docs_files=entries["docs-file"],
    )
    assert not violations, (
        "Strict 4-Bucket Documentation Taxonomy ratchet failed: new stray docs/ top-level "
        "entry/entries detected!\n\n"
        + "\n".join(violations)
        + "\n\nAllowed canonical docs/ subdirectories:\n  "
        + ", ".join(f"docs/{d}/" for d in sorted(CANONICAL_DOCS_DIRS))
        + "\nAllowed canonical docs/ direct files:\n  "
        + ", ".join(f"docs/{f}" for f in sorted(CANONICAL_DOCS_FILES))
        + "\n\n"
        + _BUCKET_GUIDANCE
    )


# ---------------------------------------------------------------------------
# Unit tests on synthetic tmp_path fixtures
# ---------------------------------------------------------------------------


def _relative_files(root: Path) -> list[str]:
    """Collect POSIX relative paths of all regular files under a synthetic tmp_path tree."""
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())


def test_rejects_new_stray_root_markdown_file(tmp_path: Path) -> None:
    """New stray root *.md (including uppercase .MD) fails; canonical root docs pass."""
    (tmp_path / "README.md").write_text("# Root\n", encoding="utf-8")
    (tmp_path / "AGENTS.md").write_text("# Agents\n", encoding="utf-8")
    (tmp_path / "NEW_STRAY_NOTES.md").write_text("# Stray\n", encoding="utf-8")
    (tmp_path / "UPPER_STRAY.MD").write_text("# Upper\n", encoding="utf-8")
    (tmp_path / "Makefile").write_text("all:\n", encoding="utf-8")

    violations = find_root_markdown_violations(
        tracked_paths=_relative_files(tmp_path),
        allowlist_root=set(),
    )
    assert len(violations) == 2
    joined = "\n".join(violations)
    assert "NEW_STRAY_NOTES.md" in joined
    assert "UPPER_STRAY.MD" in joined
    assert "README.md" not in joined
    assert "AGENTS.md" not in joined


def test_rejects_new_stray_docs_direct_file(tmp_path: Path) -> None:
    """New stray docs/foo.md (or non-markdown direct file) fails; docs/README.md passes."""
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "README.md").write_text("# Index\n", encoding="utf-8")
    (docs / "foo.md").write_text("# Stray doc\n", encoding="utf-8")
    (docs / "stray-export.pdf").write_bytes(b"%PDF-1.4\n")

    violations = find_docs_top_level_violations(
        tracked_paths=_relative_files(tmp_path),
        allowlist_docs_dirs=set(),
        allowlist_docs_files=set(),
    )
    assert len(violations) == 2
    joined = "\n".join(violations)
    assert "docs/foo.md" in joined
    assert "docs/stray-export.pdf" in joined
    assert "docs/README.md" not in joined


def test_rejects_new_adhoc_docs_subdir(tmp_path: Path) -> None:
    """New ad-hoc docs/my-random-folder/x.md fails and reports the offending folder."""
    adhoc = tmp_path / "docs" / "my-random-folder"
    adhoc.mkdir(parents=True)
    (adhoc / "x.md").write_text("# Random\n", encoding="utf-8")
    (adhoc / "nested").mkdir()
    (adhoc / "nested" / "y.md").write_text("# Nested\n", encoding="utf-8")

    violations = find_docs_top_level_violations(
        tracked_paths=_relative_files(tmp_path),
        allowlist_docs_dirs=set(),
        allowlist_docs_files=set(),
    )
    assert len(violations) == 1
    assert "docs/my-random-folder/" in violations[0]
    assert "+1 more" in violations[0]


def test_allows_new_files_in_all_four_canonical_buckets(tmp_path: Path) -> None:
    """New docs inside docs/adr/, docs/specs/, docs/runbooks/, wiki/ + exceptions all pass."""
    for rel in (
        "README.md",
        "docs/README.md",
        "docs/adr/0099-new-decision.md",
        "docs/specs/new-feature-spec.md",
        "docs/runbooks/new-incident-playbook.md",
        "wiki/new-domain-page.md",
        "wiki/nested/deep-topic.md",
        "docs/architecture/container-map.md",
        "docs/agents/new-portability-guide.md",
    ):
        target = tmp_path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(f"# {rel}\n", encoding="utf-8")

    tracked = _relative_files(tmp_path)
    assert check_canonical_four_buckets(tmp_path, tracked) == []
    assert find_root_markdown_violations(tracked, allowlist_root=set()) == []
    assert (
        find_docs_top_level_violations(
            tracked,
            allowlist_docs_dirs=set(),
            allowlist_docs_files=set(),
        )
        == []
    )


def test_tolerates_deleted_grandfathered_allowlist_entries(tmp_path: Path) -> None:
    """Deleting grandfathered root/docs-dir/docs-file entries never breaks CI."""
    # Only canonical files remain on disk; all grandfathered entries were deleted.
    for rel in (
        "README.md",
        "docs/README.md",
        "docs/adr/0001-init.md",
        "docs/specs/core.md",
        "docs/runbooks/deploy.md",
        "wiki/index.md",
    ):
        target = tmp_path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("# ok\n", encoding="utf-8")

    raw_allowlist = (
        "# Legacy entries that have since been deleted in a cleanup wave\n"
        "docs-dir:old-legacy-folder\n"
        "docs-file:OLD_AUDIT.md\n"
        "root:OLD_HANDOFF.md\n"
    )
    entries, errors = parse_taxonomy_allowlist(raw_allowlist)
    assert errors == []

    tracked = _relative_files(tmp_path)
    assert find_root_markdown_violations(tracked, allowlist_root=entries["root"]) == []
    assert (
        find_docs_top_level_violations(
            tracked,
            allowlist_docs_dirs=entries["docs-dir"],
            allowlist_docs_files=entries["docs-file"],
        )
        == []
    )


def test_parse_taxonomy_allowlist_rejects_invalid_unsorted_duplicate_and_canonical_overlap(
    tmp_path: Path,
) -> None:
    """Parser catches malformed lines, unsorted order, duplicates, and canonical overlaps."""
    raw = (
        "# valid comment\n"
        "\n"
        "docs-dir:zeta\n"
        "docs-dir:alpha\n"  # unsorted
        "docs-dir:zeta\n"  # duplicate
        "docs-dir:adr\n"  # canonical overlap
        "docs-file:README.md\n"  # canonical overlap
        "root:AGENTS.md\n"  # canonical overlap
        "root:not_markdown.txt\n"  # root entry not .md
        "badprefix:foo.md\n"  # invalid prefix
        "missing_colon\n"  # missing colon
        "  root:indented.md\n"  # leading whitespace
        "docs-dir:nested/path\n"  # path separator
    )
    allowlist_file = tmp_path / ".docs-taxonomy-allowlist.txt"
    allowlist_file.write_text(raw, encoding="utf-8")

    _entries, errors = parse_taxonomy_allowlist(allowlist_file.read_text(encoding="utf-8"))
    joined = "\n".join(errors)
    assert "not sorted" in joined
    assert "duplicate" in joined
    assert "already canonical" in joined
    assert "must be a markdown" in joined
    assert "invalid prefix" in joined
    assert "expected '<prefix>:<name>'" in joined
    assert "leading whitespace" in joined
    assert "invalid single-segment name" in joined
    assert len(errors) == 10
