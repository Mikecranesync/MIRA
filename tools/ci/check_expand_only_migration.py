#!/usr/bin/env python3
"""Enforce expand-only (additive, rollback-safe) SQL for non-contract migrations.

MIRA tracks migration rollback compatibility in ``tools/migration_compat.txt``
(``<label> <sha256> <path>`` where ``label`` is ``expand``, ``contract``, or
``unreviewed``; see ``docs/runbooks/rollback.md`` §2 and
``tools/rollback_candidates.py``). Previously no CI step parsed SQL to verify
that an ``expand`` (or unlabelled) migration is actually additive.

This checker closes that gap using Python's standard library only:
  - Strips SQL line comments (``-- ...``), nested PostgreSQL block comments
    (``/* ... /* ... */ ... */``), single-quoted literals (``'...'``, ``E'...'``),
    non-``DO`` dollar-quoted literals, and double-quoted identifiers while
    preserving exact line numbers.
  - Inspects executable SQL inside ``DO $$ ... $$`` blocks.
  - Permits destructive DDL **only** when the file is explicitly labelled
    ``contract`` in ``tools/migration_compat.txt`` with a matching SHA-256.
  - Permits MIRA's idempotent CHECK-widening pattern
    (``ALTER TABLE t DROP CONSTRAINT [IF EXISTS] c; ALTER TABLE t ADD CONSTRAINT c CHECK (...)``),
    whose value-set monotonicity is guarded by ``tools/check_migration_check_drift.py``.

Usage:
  python3 tools/ci/check_expand_only_migration.py <file1.sql> [file2.sql ...]
  python3 tools/ci/check_expand_only_migration.py --verify-expand-ledger

Exit codes:
  0 — all checked migrations satisfy expand-only rules (or are validly labelled contract)
  1 — one or more expand-only violations or contract SHA mismatches found
  2 — CLI / file-read error
"""

from __future__ import annotations

import argparse
import hashlib
import re
import sys
from dataclasses import dataclass
from pathlib import Path

DEFAULT_COMPAT_PATH = Path("tools/migration_compat.txt")


@dataclass(frozen=True)
class CompatEntry:
    label: str
    sha256: str
    path: str


@dataclass(frozen=True)
class Violation:
    path: str
    line: int
    rule: str
    detail: str
    snippet: str


_DOLLAR_TAG_RE = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)?\$")
_PREV_WORD_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)\s*$")
_IDENT = r"(?:[A-Za-z_][A-Za-z0-9_$]*|\"[^\"]*\")"
_QUAL_IDENT = rf"(?:{_IDENT}\s*\.\s*)?{_IDENT}"

_DROP_TABLE_RE = re.compile(r"\bDROP\s+TABLE\b", re.IGNORECASE)
_DROP_SCHEMA_RE = re.compile(r"\bDROP\s+SCHEMA\b", re.IGNORECASE)
_DROP_VIEW_RE = re.compile(r"\bDROP\s+(?:MATERIALIZED\s+)?VIEW\b", re.IGNORECASE)
_DROP_TYPE_RE = re.compile(r"\bDROP\s+TYPE\b", re.IGNORECASE)
_TRUNCATE_RE = re.compile(r"\bTRUNCATE\b", re.IGNORECASE)

_ALTER_TABLE_HEAD_RE = re.compile(
    rf"\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?P<table>{_QUAL_IDENT})\b",
    re.IGNORECASE,
)
_RENAME_OBJECT_RE = re.compile(
    r"\bALTER\s+(?:TABLE|INDEX|(?:MATERIALIZED\s+)?VIEW|TYPE|SCHEMA)\b[^;]*?\bRENAME\b",
    re.IGNORECASE | re.DOTALL,
)
_DROP_COLUMN_EXPLICIT_RE = re.compile(r"\bDROP\s+COLUMN\b", re.IGNORECASE)
_DROP_COLUMN_SHORTHAND_RE = re.compile(
    r"\bDROP\s+(?:IF\s+EXISTS\s+)?(?!CONSTRAINT\b|DEFAULT\b|NOT\s+NULL\b|EXPRESSION\b|IDENTITY\b|STATISTICS\b)"
    rf"{_IDENT}\b",
    re.IGNORECASE,
)
_DROP_CONSTRAINT_RE = re.compile(
    rf"\bDROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?(?P<name>{_IDENT})\b",
    re.IGNORECASE,
)
_ADD_CHECK_CONSTRAINT_RE = re.compile(
    rf"\bADD\s+CONSTRAINT\s+(?P<name>{_IDENT})\s+CHECK\s*\(",
    re.IGNORECASE,
)
_ALTER_COL_TYPE_RE = re.compile(
    rf"\bALTER\s+(?:COLUMN\s+)?{_IDENT}\s+(?:SET\s+DATA\s+)?TYPE\b",
    re.IGNORECASE,
)
_ALTER_COL_SET_NOT_NULL_RE = re.compile(
    rf"\bALTER\s+(?:COLUMN\s+)?{_IDENT}\s+SET\s+NOT\s+NULL\b",
    re.IGNORECASE,
)
_ALTER_COL_DROP_DEFAULT_RE = re.compile(
    rf"\bALTER\s+(?:COLUMN\s+)?{_IDENT}\s+DROP\s+DEFAULT\b",
    re.IGNORECASE,
)
_ADD_COLUMN_HEAD_RE = re.compile(
    rf"\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|CHECK\b|FOREIGN\b|EXCLUDE\b){_IDENT}\b",
    re.IGNORECASE,
)
_NOT_NULL_RE = re.compile(r"\bNOT\s+NULL\b", re.IGNORECASE)
_DEFAULT_OR_GENERATED_RE = re.compile(
    r"\b(?:DEFAULT|GENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS)\b", re.IGNORECASE
)


def _preserve_newlines(text: str) -> str:
    return "".join("\n" if ch == "\n" else " " for ch in text)


def _normalize_ident(ident: str) -> str:
    cleaned = ident.strip()
    if cleaned.startswith('"') and cleaned.endswith('"'):
        cleaned = cleaned[1:-1].replace('""', '"')
    return cleaned.lower()


def _normalize_table(raw: str) -> str:
    parts = [_normalize_ident(p) for p in raw.split(".")]
    return parts[-1]


def strip_sql_non_code(sql: str) -> str:
    """Strip SQL comments and non-DO string literals while preserving line numbers.

    - ``-- ...`` line comments are replaced with spaces.
    - Nested PostgreSQL ``/* ... */`` block comments are replaced with spaces/newlines.
    - Single-quoted string literals (``'...'`` / ``E'...'``) are replaced with ``''``
      plus internal newlines so line numbers never shift.
    - Double-quoted identifiers are preserved verbatim (for table/constraint matching)
      unless they contain whitespace, in which case they are still kept intact.
    - Dollar-quoted blocks (``$$ ... $$`` / ``$tag$ ... $tag$``) immediately after
      ``DO`` (or ``DO LANGUAGE plpgsql``) are unwrapped so DDL inside ``DO`` blocks
      is inspected; all other dollar-quoted literals are masked.
    """
    out: list[str] = []
    n = len(sql)
    i = 0
    # Track active DO dollar tags so their closing delimiters are also replaced with space.
    do_tags: list[str] = []

    while i < n:
        ch = sql[i]

        # Line comment: -- ...\n
        if ch == "-" and i + 1 < n and sql[i + 1] == "-":
            j = sql.find("\n", i)
            if j == -1:
                out.append(" " * (n - i))
                break
            out.append(" " * (j - i) + "\n")
            i = j + 1
            continue

        # Nested block comment: /* ... */
        if ch == "/" and i + 1 < n and sql[i + 1] == "*":
            depth = 1
            j = i + 2
            while j < n and depth > 0:
                if sql[j] == "/" and j + 1 < n and sql[j + 1] == "*":
                    depth += 1
                    j += 2
                elif sql[j] == "*" and j + 1 < n and sql[j + 1] == "/":
                    depth -= 1
                    j += 2
                else:
                    j += 1
            out.append(_preserve_newlines(sql[i:j]))
            i = j
            continue

        # Single-quoted string literal (including E'...' escapes)
        if ch == "'" or (ch in ("E", "e") and i + 1 < n and sql[i + 1] == "'"):
            is_escape = ch in ("E", "e")
            j = i + (2 if is_escape else 1)
            newlines = 0
            while j < n:
                c = sql[j]
                if c == "\n":
                    newlines += 1
                    j += 1
                elif is_escape and c == "\\" and j + 1 < n:
                    if sql[j + 1] == "\n":
                        newlines += 1
                    j += 2
                elif c == "'":
                    if j + 1 < n and sql[j + 1] == "'":
                        j += 2
                    else:
                        j += 1
                        break
                else:
                    j += 1
            out.append("''" + ("\n" * newlines))
            i = j
            continue

        # Double-quoted identifier
        if ch == '"':
            j = i + 1
            while j < n:
                if sql[j] == '"':
                    if j + 1 < n and sql[j + 1] == '"':
                        j += 2
                    else:
                        j += 1
                        break
                else:
                    j += 1
            out.append(sql[i:j])
            i = j
            continue

        # Dollar-quoted string / DO block delimiter
        if ch == "$":
            m = _DOLLAR_TAG_RE.match(sql, i)
            if m:
                tag = m.group(0)
                if do_tags and do_tags[-1] == tag:
                    do_tags.pop()
                    out.append(" " * len(tag))
                    i += len(tag)
                    continue
                prior_text = "".join(out[-64:])
                # Check whether this dollar-quoted block belongs to a DO block
                # (e.g. `DO $$`, `DO LANGUAGE plpgsql $$`, `DO $body$`).
                is_do = bool(
                    re.search(
                        r"\bDO(?:\s+LANGUAGE\s+[A-Za-z_][A-Za-z0-9_]*)?\s*$",
                        prior_text,
                        re.IGNORECASE,
                    )
                )
                if is_do:
                    do_tags.append(tag)
                    out.append(" " * len(tag))
                    i += len(tag)
                    continue
                # Non-DO dollar-quoted literal: mask until matching closing tag.
                end = sql.find(tag, i + len(tag))
                if end == -1:
                    out.append(_preserve_newlines(sql[i:]))
                    break
                end_pos = end + len(tag)
                out.append(_preserve_newlines(sql[i:end_pos]))
                i = end_pos
                continue

        out.append(ch)
        i += 1

    return "".join(out)


def _split_statements(stripped: str) -> list[tuple[int, str]]:
    """Split stripped SQL into (1-based start line, statement text) pairs on ';'."""
    stmts: list[tuple[int, str]] = []
    start = 0
    line = 1
    stmt_start_line = 1
    in_stmt = False
    for idx, ch in enumerate(stripped):
        if not in_stmt and not ch.isspace():
            in_stmt = True
            stmt_start_line = line
        if ch == ";":
            chunk = stripped[start:idx].strip()
            if chunk:
                stmts.append((stmt_start_line, chunk))
            start = idx + 1
            in_stmt = False
        if ch == "\n":
            line += 1
    tail = stripped[start:].strip()
    if tail:
        stmts.append((stmt_start_line, tail))
    return stmts


def _split_top_level_commas(text: str) -> list[tuple[int, str]]:
    """Split text on commas at parenthesis depth 0, returning (char_offset, part)."""
    parts: list[tuple[int, str]] = []
    depth = 0
    start = 0
    for idx, ch in enumerate(text):
        if ch == "(":
            depth += 1
        elif ch == ")" and depth > 0:
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append((start, text[start:idx]))
            start = idx + 1
    parts.append((start, text[start:]))
    return parts


def _line_offset(base_line: int, text: str, char_pos: int) -> int:
    return base_line + text[:char_pos].count("\n")


def _compact_snippet(text: str, limit: int = 120) -> str:
    collapsed = " ".join(text.split())
    return collapsed if len(collapsed) <= limit else collapsed[: limit - 3] + "..."


def check_sql_expand_only(sql: str, path: str) -> list[Violation]:
    """Return all expand-only violations in the given SQL string."""
    stripped = strip_sql_non_code(sql)
    statements = _split_statements(stripped)
    violations: list[Violation] = []

    # Pre-scan paired CHECK constraint additions per (table, constraint_name) so
    # MIRA's idempotent CHECK-widening pattern (DROP CONSTRAINT IF EXISTS c;
    # ADD CONSTRAINT c CHECK (...)) is allowed while unpaired DROP CONSTRAINT fails.
    readded_checks: set[tuple[str, str]] = set()
    for _, stmt in statements:
        head = _ALTER_TABLE_HEAD_RE.search(stmt)
        if not head:
            continue
        table = _normalize_table(head.group("table"))
        body = stmt[head.end() :]
        for _, clause in _split_top_level_commas(body):
            m_add = _ADD_CHECK_CONSTRAINT_RE.search(clause)
            if m_add:
                readded_checks.add((table, _normalize_ident(m_add.group("name"))))

    for stmt_line, stmt in statements:
        # 1. Whole-statement destructive DDL
        for rule, regex, detail in (
            ("drop-table", _DROP_TABLE_RE, "DROP TABLE breaks older application code on rollback"),
            (
                "drop-schema",
                _DROP_SCHEMA_RE,
                "DROP SCHEMA breaks older application code on rollback",
            ),
            (
                "drop-view",
                _DROP_VIEW_RE,
                "DROP VIEW breaks older application code querying the view",
            ),
            ("drop-type", _DROP_TYPE_RE, "DROP TYPE breaks older application code using the type"),
            ("truncate-table", _TRUNCATE_RE, "TRUNCATE irreversibly wipes table rows"),
            (
                "rename-object",
                _RENAME_OBJECT_RE,
                "RENAME breaks older application code referencing the previous name",
            ),
        ):
            m = regex.search(stmt)
            if m:
                violations.append(
                    Violation(
                        path=path,
                        line=_line_offset(stmt_line, stmt, m.start()),
                        rule=rule,
                        detail=detail,
                        snippet=_compact_snippet(stmt),
                    )
                )

        # 2. ALTER TABLE sub-action checks (split cleanly across comma-separated actions)
        head = _ALTER_TABLE_HEAD_RE.search(stmt)
        if not head:
            continue
        table = _normalize_table(head.group("table"))
        body_start = head.end()
        body = stmt[body_start:]

        for clause_rel_offset, clause in _split_top_level_commas(body):
            clause_base_pos = body_start + clause_rel_offset

            # DROP CONSTRAINT: allowed only when re-added as a CHECK constraint in the same file.
            m_drop_con = _DROP_CONSTRAINT_RE.search(clause)
            if m_drop_con:
                con_name = _normalize_ident(m_drop_con.group("name"))
                if (table, con_name) not in readded_checks:
                    violations.append(
                        Violation(
                            path=path,
                            line=_line_offset(
                                stmt_line, stmt, clause_base_pos + m_drop_con.start()
                            ),
                            rule="drop-constraint-unpaired",
                            detail=(
                                f"DROP CONSTRAINT {con_name!r} on {table!r} without a matching "
                                "ADD CONSTRAINT ... CHECK (...) replacement in the same file"
                            ),
                            snippet=_compact_snippet(clause),
                        )
                    )
                continue

            # DROP COLUMN (explicit or PostgreSQL shorthand `ALTER TABLE t DROP col`)
            m_drop_col = _DROP_COLUMN_EXPLICIT_RE.search(
                clause
            ) or _DROP_COLUMN_SHORTHAND_RE.search(clause)
            if m_drop_col:
                violations.append(
                    Violation(
                        path=path,
                        line=_line_offset(stmt_line, stmt, clause_base_pos + m_drop_col.start()),
                        rule="drop-column",
                        detail=f"DROP COLUMN on {table!r} breaks older application code reading/writing it",
                        snippet=_compact_snippet(clause),
                    )
                )
                continue

            # ALTER COLUMN ... TYPE
            m_type = _ALTER_COL_TYPE_RE.search(clause)
            if m_type:
                violations.append(
                    Violation(
                        path=path,
                        line=_line_offset(stmt_line, stmt, clause_base_pos + m_type.start()),
                        rule="alter-column-type",
                        detail=f"ALTER COLUMN TYPE on {table!r} rewrites the column and can break older code",
                        snippet=_compact_snippet(clause),
                    )
                )

            # ALTER COLUMN ... SET NOT NULL
            m_nn = _ALTER_COL_SET_NOT_NULL_RE.search(clause)
            if m_nn:
                violations.append(
                    Violation(
                        path=path,
                        line=_line_offset(stmt_line, stmt, clause_base_pos + m_nn.start()),
                        rule="alter-column-set-not-null",
                        detail=f"SET NOT NULL on {table!r} breaks older writes that omit or insert NULL",
                        snippet=_compact_snippet(clause),
                    )
                )

            # ALTER COLUMN ... DROP DEFAULT
            m_dd = _ALTER_COL_DROP_DEFAULT_RE.search(clause)
            if m_dd:
                violations.append(
                    Violation(
                        path=path,
                        line=_line_offset(stmt_line, stmt, clause_base_pos + m_dd.start()),
                        rule="alter-column-drop-default",
                        detail=f"DROP DEFAULT on {table!r} breaks older INSERTs that omit the column",
                        snippet=_compact_snippet(clause),
                    )
                )

            # ADD COLUMN ... NOT NULL without DEFAULT or GENERATED ALWAYS AS
            m_add_col = _ADD_COLUMN_HEAD_RE.search(clause)
            if m_add_col:
                if _NOT_NULL_RE.search(clause) and not _DEFAULT_OR_GENERATED_RE.search(clause):
                    violations.append(
                        Violation(
                            path=path,
                            line=_line_offset(stmt_line, stmt, clause_base_pos + m_add_col.start()),
                            rule="add-column-not-null-no-default",
                            detail=(
                                f"ADD COLUMN ... NOT NULL without DEFAULT on {table!r} breaks "
                                "older INSERTs that do not specify the new column"
                            ),
                            snippet=_compact_snippet(clause),
                        )
                    )

    return violations


def load_compat_ledger(compat_path: Path) -> dict[str, CompatEntry]:
    entries: dict[str, CompatEntry] = {}
    if not compat_path.exists():
        return entries
    for raw_line in compat_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 2)
        if len(parts) != 3:
            continue
        label, sha, rel_path = parts
        entries[rel_path] = CompatEntry(label=label, sha256=sha, path=rel_path)
    return entries


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _repo_rel(path: Path, repo_root: Path) -> str:
    try:
        return path.resolve().relative_to(repo_root.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def check_migration_file(
    file_path: Path,
    compat: dict[str, CompatEntry],
    repo_root: Path,
) -> tuple[str, list[Violation]]:
    """Check one migration file against compat ledger + expand-only SQL rules.

    Returns ``(status_label, violations)`` where ``status_label`` is one of
    ``"contract-allowed"``, ``"expand-ok"``, or ``"failed"``.
    """
    rel = _repo_rel(file_path, repo_root)
    actual_sha = file_sha256(file_path)
    entry = compat.get(rel)

    if entry and entry.label == "contract":
        if entry.sha256 != actual_sha:
            return (
                "failed",
                [
                    Violation(
                        path=rel,
                        line=1,
                        rule="contract-sha-mismatch",
                        detail=(
                            f"Marked 'contract' in {DEFAULT_COMPAT_PATH}, but SHA-256 "
                            f"{actual_sha[:12]} != ledger {entry.sha256[:12]}. "
                            "Renew the ledger entry after editing."
                        ),
                        snippet=rel,
                    )
                ],
            )
        return ("contract-allowed", [])

    sql = file_path.read_text(encoding="utf-8")
    violations = check_sql_expand_only(sql, rel)
    if violations:
        return ("failed", violations)
    return ("expand-ok", [])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify non-contract SQL migrations are strictly expand-only (rollback-safe)."
    )
    parser.add_argument(
        "files",
        nargs="*",
        help="Migration .sql files to check.",
    )
    parser.add_argument(
        "--compat-file",
        type=Path,
        default=DEFAULT_COMPAT_PATH,
        help="Path to migration_compat.txt ledger (default: tools/migration_compat.txt).",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path("."),
        help="Repository root for resolving relative paths (default: current directory).",
    )
    parser.add_argument(
        "--verify-expand-ledger",
        action="store_true",
        help="Check every file labelled 'expand' in --compat-file in addition to positional files.",
    )
    args = parser.parse_args(argv)

    repo_root = args.repo_root.resolve()
    compat_path = (
        args.compat_file if args.compat_file.is_absolute() else repo_root / args.compat_file
    )
    compat = load_compat_ledger(compat_path)

    targets: list[Path] = []
    seen: set[Path] = set()

    if args.verify_expand_ledger:
        for entry in compat.values():
            if entry.label == "expand":
                p = (repo_root / entry.path).resolve()
                if p not in seen:
                    seen.add(p)
                    targets.append(p)

    for raw in args.files:
        p = Path(raw)
        if not p.is_absolute():
            p = (repo_root / p).resolve()
        if p not in seen:
            seen.add(p)
            targets.append(p)

    if not targets:
        print("No migration files specified; nothing to check.")
        return 0

    all_violations: list[Violation] = []
    checked = 0
    contract_allowed = 0

    for target in targets:
        if not target.is_file():
            print(f"ERROR: migration file not found: {target}", file=sys.stderr)
            return 2
        checked += 1
        status, violations = check_migration_file(target, compat, repo_root)
        rel = _repo_rel(target, repo_root)
        if status == "contract-allowed":
            contract_allowed += 1
            print(
                f"NOTICE [contract]: {rel} — explicitly declared contract migration; destructive DDL allowed."
            )
        elif status == "expand-ok":
            print(f"OK [expand]: {rel}")
        else:
            all_violations.extend(violations)

    if all_violations:
        print(
            "\nFAIL: Expand-only migration check found destructive (contract-phase) SQL:",
            file=sys.stderr,
        )
        for v in all_violations:
            print(f"  {v.path}:{v.line} [{v.rule}] {v.detail}", file=sys.stderr)
            print(f"    SQL: {v.snippet}", file=sys.stderr)
        print(
            "\nRemediation: rewrite as strictly additive (expand-only), OR explicitly declare "
            "'contract <sha256> <path>' in tools/migration_compat.txt (which invalidates prior "
            "rollback candidates per docs/runbooks/rollback.md §2).",
            file=sys.stderr,
        )
        return 1

    print(
        f"\nPASS: {checked} migration file(s) verified "
        f"({checked - contract_allowed} expand-only, {contract_allowed} explicit contract)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
