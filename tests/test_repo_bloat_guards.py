"""Permanent CI anti-bloat ratchets (Phase 1 Item 4).

Enforces three deterministic repository hygiene ceilings:
  1. Large-blob cap: no git-tracked file may exceed 500 KB (512,000 bytes)
     unless grandfathered in ``.bloat-size-allowlist.txt``, and no
     grandfathered file may grow beyond its recorded byte ceiling.
     Deleted allowlist entries pass cleanly so cleanup waves never break CI.
  2. ``AGENTS.md`` line budget: must remain <= 140 lines.
  3. ``CLAUDE.md`` line ratchet: must not grow beyond its current baseline
     (386 lines; Phase 2 will tighten this to <= 10 lines once the shim lands).
"""

from __future__ import annotations

import os
import re
import subprocess
from collections.abc import Iterable, Mapping
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
ALLOWLIST_PATH = REPO_ROOT / ".bloat-size-allowlist.txt"
AGENTS_MD_PATH = REPO_ROOT / "AGENTS.md"
CLAUDE_MD_PATH = REPO_ROOT / "CLAUDE.md"

MAX_BLOB_BYTES = 500 * 1024  # 512,000 bytes (500 KiB)
AGENTS_MD_MAX_LINES = 140
# Baseline on main; Phase 2 will tighten this to <= 10 lines once the 5-line shim lands.
CLAUDE_MD_MAX_LINES = 386

_POSITIVE_INT_RE = re.compile(r"^[0-9]+$")


def parse_allowlist(text: str) -> tuple[dict[str, int], list[str]]:
    """Parse ``.bloat-size-allowlist.txt`` content into ``({path: max_bytes}, errors)``.

    Format: ``<posix_relative_path> <max_bytes>`` per non-empty, non-comment line,
    sorted lexicographically by path. Splitting from the right supports paths that
    contain spaces while rejecting malformed, duplicate, unsorted, or non-positive
    entries.
    """
    entries: dict[str, int] = {}
    errors: list[str] = []
    prev_path: str | None = None

    for lineno, raw_line in enumerate(text.splitlines(), start=1):
        stripped_right = raw_line.rstrip(" \t")
        if not stripped_right or stripped_right.lstrip(" \t").startswith("#"):
            continue

        if stripped_right != stripped_right.lstrip(" \t"):
            errors.append(f"line {lineno}: unexpected leading whitespace: {raw_line!r}")
            continue

        parts = stripped_right.rsplit(None, 1)
        if len(parts) != 2:
            errors.append(
                f"line {lineno}: expected '<relative_path> <max_bytes>', got {raw_line!r}"
            )
            continue

        rel_path, raw_bytes = parts
        if rel_path.startswith("/") or "\\" in rel_path or ".." in Path(rel_path).parts:
            errors.append(
                f"line {lineno}: path must be a normalized POSIX repo-relative path: {rel_path!r}"
            )
            continue

        if not _POSITIVE_INT_RE.match(raw_bytes) or int(raw_bytes) <= 0:
            errors.append(
                f"line {lineno}: byte ceiling must be a positive integer, got {raw_bytes!r}"
            )
            continue

        if rel_path in entries:
            errors.append(f"line {lineno}: duplicate allowlist entry for {rel_path!r}")
            continue

        if prev_path is not None and rel_path < prev_path:
            errors.append(
                f"line {lineno}: allowlist is not sorted ({rel_path!r} appears after {prev_path!r})"
            )

        entries[rel_path] = int(raw_bytes)
        prev_path = rel_path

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


def find_blob_violations(
    repo_root: Path,
    tracked_paths: Iterable[str],
    allowlist: Mapping[str, int],
    max_bytes: int = MAX_BLOB_BYTES,
) -> list[str]:
    """Return human-readable violations for oversized or grown tracked files.

    Symlinks, missing files, and non-regular files (e.g. gitlinks/submodules) are
    ignored safely. Allowlist entries whose files have been deleted are also
    ignored so cleanup PRs never fail CI.
    """
    violations: list[str] = []

    for rel_path in tracked_paths:
        full_path = repo_root / rel_path
        if full_path.is_symlink() or not full_path.is_file():
            continue

        size = os.path.getsize(full_path)

        if rel_path in allowlist:
            ceiling = allowlist[rel_path]
            if size > ceiling:
                delta = size - ceiling
                violations.append(
                    f"  {rel_path}: {size:,} bytes exceeds grandfathered ceiling "
                    f"of {ceiling:,} bytes (+{delta:,} bytes)"
                )
        elif size > max_bytes:
            delta = size - max_bytes
            violations.append(
                f"  {rel_path}: {size:,} bytes exceeds {max_bytes:,}-byte (500 KB) cap "
                f"(+{delta:,} bytes)"
            )

    return violations


def count_lines(path: Path) -> int:
    """Count logical text lines in ``path``."""
    return len(path.read_text(encoding="utf-8").splitlines())


# ---------------------------------------------------------------------------
# Repository ratchets
# ---------------------------------------------------------------------------


def test_bloat_allowlist_sorted_and_well_formed() -> None:
    """Verify .bloat-size-allowlist.txt has unique, sorted, valid positive byte ceilings."""
    assert ALLOWLIST_PATH.is_file(), (
        f"Missing bloat allowlist at {ALLOWLIST_PATH.relative_to(REPO_ROOT)}"
    )
    entries, errors = parse_allowlist(ALLOWLIST_PATH.read_text(encoding="utf-8"))
    assert not errors, ".bloat-size-allowlist.txt has format/ordering error(s):\n" + "\n".join(
        f"  - {err}" for err in errors
    )
    assert entries, ".bloat-size-allowlist.txt parsed zero entries"


def test_no_unapproved_large_blobs() -> None:
    """Enforce the 500 KB (512,000-byte) cap across all git-tracked files."""
    assert ALLOWLIST_PATH.is_file(), (
        f"Missing bloat allowlist at {ALLOWLIST_PATH.relative_to(REPO_ROOT)}"
    )
    allowlist, errors = parse_allowlist(ALLOWLIST_PATH.read_text(encoding="utf-8"))
    assert not errors, "Fix .bloat-size-allowlist.txt format errors first:\n" + "\n".join(errors)

    violations = find_blob_violations(
        repo_root=REPO_ROOT,
        tracked_paths=git_tracked_files(REPO_ROOT),
        allowlist=allowlist,
        max_bytes=MAX_BLOB_BYTES,
    )
    assert not violations, (
        f"Repository bloat guard failed: tracked file(s) exceed the {MAX_BLOB_BYTES:,}-byte "
        "(500 KB) cap or grew past their grandfathered ceiling in .bloat-size-allowlist.txt.\n\n"
        + "\n".join(violations)
        + "\n\nHow to fix:\n"
        "  1. Compress or downscale media/assets (e.g., WebP/JPEG, strip metadata) or split large data.\n"
        "  2. Externalize large binaries/datasets out of git (object storage or GitHub Releases).\n"
        "  3. If a >500 KB file is genuinely required in git, add/update its exact byte size in\n"
        "     .bloat-size-allowlist.txt (sorted lexicographically) and justify it in PR review."
    )


def test_agents_md_line_budget() -> None:
    """Keep AGENTS.md concise (<= 140 lines) so agent bootstrap stays lean."""
    assert AGENTS_MD_PATH.is_file(), "AGENTS.md is missing at repo root"
    actual = count_lines(AGENTS_MD_PATH)
    assert actual <= AGENTS_MD_MAX_LINES, (
        f"AGENTS.md is {actual} lines, exceeding the {AGENTS_MD_MAX_LINES}-line budget "
        f"(+{actual - AGENTS_MD_MAX_LINES} lines). Move detailed guides into docs/ and link them."
    )


def test_claude_md_line_ratchet() -> None:
    """Prevent CLAUDE.md from growing past its baseline (386 lines; Phase 2 tightens to <= 10)."""
    assert CLAUDE_MD_PATH.is_file(), "CLAUDE.md is missing at repo root"
    actual = count_lines(CLAUDE_MD_PATH)
    assert actual <= CLAUDE_MD_MAX_LINES, (
        f"CLAUDE.md is {actual} lines, exceeding the {CLAUDE_MD_MAX_LINES}-line ratchet "
        f"(+{actual - CLAUDE_MD_MAX_LINES} lines). Do not add new instructions to CLAUDE.md; "
        "route shared agent guidance to AGENTS.md or docs/."
    )


# ---------------------------------------------------------------------------
# Unit tests for parser & checker logic on synthetic fixtures
# ---------------------------------------------------------------------------


def test_parse_allowlist_accepts_comments_blank_lines_and_spaces_in_paths() -> None:
    raw = (
        "# header comment\n"
        "\n"
        "   # indented comment\n"
        "a/file.bin 600000\n"
        "marketing/ChatGPT Image Apr 24.png 2464743\n"
        "z/data.json\t512001\n"
    )
    entries, errors = parse_allowlist(raw)
    assert errors == []
    assert entries == {
        "a/file.bin": 600_000,
        "marketing/ChatGPT Image Apr 24.png": 2_464_743,
        "z/data.json": 512_001,
    }


def test_parse_allowlist_rejects_malformed_duplicate_unsorted_and_nonpositive() -> None:
    raw = (
        "b/first.bin 600000\n"
        "a/unsorted.bin 600000\n"
        "b/first.bin 700000\n"
        "c/zero.bin 0\n"
        "d/negative.bin -10\n"
        "e/notanumber.bin abc\n"
        "f/missing_size_only\n"
        "  g/leading_space.bin 600000\n"
        "/abs/path.bin 600000\n"
        "../escape.bin 600000\n"
        "win\\path.bin 600000\n"
    )
    _entries, errors = parse_allowlist(raw)
    joined = "\n".join(errors)
    assert "not sorted" in joined
    assert "duplicate" in joined
    assert "positive integer" in joined
    assert "expected '<relative_path> <max_bytes>'" in joined
    assert "leading whitespace" in joined
    assert "normalized POSIX repo-relative path" in joined
    assert len(errors) == 10


def test_blob_guard_rejects_new_large_file_and_allows_exact_boundary(tmp_path: Path) -> None:
    exact = tmp_path / "exact.bin"
    exact.write_bytes(b"x" * MAX_BLOB_BYTES)
    oversized = tmp_path / "too_big.bin"
    oversized.write_bytes(b"x" * (MAX_BLOB_BYTES + 1))

    assert find_blob_violations(tmp_path, ["exact.bin"], allowlist={}) == []

    violations = find_blob_violations(tmp_path, ["exact.bin", "too_big.bin"], allowlist={})
    assert len(violations) == 1
    assert "too_big.bin" in violations[0]
    assert "500 KB" in violations[0]


def test_blob_guard_rejects_allowlisted_growth_and_allows_same_or_smaller(tmp_path: Path) -> None:
    f = tmp_path / "legacy.bin"
    allowlist = {"legacy.bin": 600_000}

    f.write_bytes(b"x" * 550_000)
    assert find_blob_violations(tmp_path, ["legacy.bin"], allowlist=allowlist) == []

    f.write_bytes(b"x" * 600_000)
    assert find_blob_violations(tmp_path, ["legacy.bin"], allowlist=allowlist) == []

    f.write_bytes(b"x" * 600_001)
    violations = find_blob_violations(tmp_path, ["legacy.bin"], allowlist=allowlist)
    assert len(violations) == 1
    assert "legacy.bin" in violations[0]
    assert "grandfathered ceiling" in violations[0]
    assert "+1 bytes" in violations[0]


def test_blob_guard_ignores_deleted_allowlist_entries_and_symlinks(tmp_path: Path) -> None:
    large_target = tmp_path / "real_target.bin"
    large_target.write_bytes(b"x" * (MAX_BLOB_BYTES + 100))

    symlink_to_large = tmp_path / "link_to_large.bin"
    symlink_to_large.symlink_to(large_target)
    broken_symlink = tmp_path / "broken_link.bin"
    broken_symlink.symlink_to(tmp_path / "does_not_exist.bin")

    allowlist = {
        "already/deleted/legacy.png": 2_000_000,
    }
    violations = find_blob_violations(
        tmp_path,
        tracked_paths=["link_to_large.bin", "broken_link.bin", "missing_staged_delete.bin"],
        allowlist=allowlist,
    )
    assert violations == []


def test_blob_guard_handles_paths_with_spaces(tmp_path: Path) -> None:
    rel = "marketing/comic-pipeline/ChatGPT Image 01.png"
    target = tmp_path / rel
    target.parent.mkdir(parents=True)
    target.write_bytes(b"x" * 600_000)

    entries, errors = parse_allowlist(f"{rel} 600000\n")
    assert errors == []
    assert find_blob_violations(tmp_path, [rel], allowlist=entries) == []

    target.write_bytes(b"x" * 600_001)
    violations = find_blob_violations(tmp_path, [rel], allowlist=entries)
    assert len(violations) == 1
    assert rel in violations[0]
