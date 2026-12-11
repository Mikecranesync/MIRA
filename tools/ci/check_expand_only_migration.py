#!/usr/bin/env python3
"""Enforce expand-only (additive, rollback-safe) SQL for non-contract migrations.

MIRA tracks migration rollback compatibility in ``tools/migration_compat.txt``
(``<label> <sha256> <path>`` where ``label`` is ``expand``, ``contract``, or
``unreviewed``; see ``docs/runbooks/rollback.md`` §2 and
``tools/rollback_candidates.py``). Previously no CI step parsed SQL to verify
that an ``expand`` (or unlabelled) migration is actually additive.

The checker masks data literals and quoted identifiers before inspecting SQL
and supported PL/pgSQL DO bodies. Unproved changes to existing write
constraints and opaque procedure execution require an exact contract label.
The release baseline preserves specific checks already reviewed on main.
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

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from rollback_candidates import parse_labels  # noqa: E402

DEFAULT_COMPAT_PATH = Path("tools/migration_compat.txt")

# These exact migrations were already reviewed as expand before this gate.
# Keep the exceptions scoped to their recorded operations, not other SQL rules.
_HISTORICAL_RULES = {
    "105_guided_procedure_sessions.sql": (
        "dec6f6b5612c83c5652c935ba2793ee336b685a3e532b07c23436f09710b1100",
        {"change-existing-access"},
    ),
    "106_guided_procedure_sessions_one_running.sql": (
        "05c91799a624d73d7bf72c5730ae79b82e8af17f9ef783bfdaeab91f21e72460",
        {"drop-constraint-unpaired", "add-write-constraint", "create-unique-index"},
    ),
    "107_pilot_access.sql": (
        "bd2be38f413af32db8ce92b0ec7ad02e8bad12b542b63d52af402ebc0549ab26",
        {"add-write-constraint"},
    ),
    "111_notebook_domain_events_outbox.sql": (
        "a89e032d2b81d84700d1cd2399ea5a81ff9594ceb9baa779cb8cb36e2fec28ce",
        {"change-existing-access"},
    ),
    "112_notebook_domain_events_notebook_fk.sql": (
        "0b0d67ad8726b7fc85dc082bc16cefca09aabc978952e391eb9b5b66630333dd",
        {"add-write-constraint", "change-existing-data"},
    ),
    "113_asset_observations.sql": (
        "70014dde587a875ad7028ea7ce16cff9865d14f798d4929ad08d7aede1e51fdb",
        {"drop-constraint-unpaired", "add-write-constraint", "change-existing-access"},
    ),
    "114_living_work_sheet.sql": (
        "4bb2bcf9b2be0eae299ccdeb6eb531ddbf2d502d552de17e1a869211c22a079a",
        {"drop-constraint-unpaired", "add-write-constraint", "change-existing-access"},
    ),
    "115_bench_components.sql": (
        "4b23ca7facb0a884fa09e753e0288d30168cb13a01205e467302d768577e9c25",
        {"add-write-constraint", "change-existing-access"},
    ),
    "120_shift_passdown_evidence.sql": (
        "01fa16a0cd80484c2ccdb64cc7f4925107309a5c114a8da810e0c301297c229b",
        {"add-write-constraint", "change-existing-access"},
    ),
}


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
_IDENT = r'(?:[^\W\d][\w$]*|"(?:[a-f0-9]*|!)")'
_QUAL_IDENT = rf"{_IDENT}(?:\s*\.\s*{_IDENT})?(?![\w$])"
_DO_HEAD_RE = re.compile(r"\s*DO(?:\s+LANGUAGE\s+plpgsql)?\s*", re.IGNORECASE)
_DO_TAIL_RE = re.compile(r"\s*(?:LANGUAGE\s+plpgsql\s*)?", re.IGNORECASE)
_PROCEDURE_CALL_RE = re.compile(r"\b(?:CALL|EXECUTE)\b", re.IGNORECASE)
_UNINSPECTED_SQL_RE = re.compile(r"^\s*(?:DO|CALL|EXECUTE)\b", re.IGNORECASE)
_QUOTED_PREFIX_RE = re.compile(r"(?:[eEnNbBxX]|[uU]&)\x27")
_UNICODE_ESCAPE_RE = re.compile(r"\s+UESCAPE\s+'(?:[^']|'')*'", re.IGNORECASE)
_DO_SCOPE_START = "__mira_do_start__"
_DO_SCOPE_END = "__mira_do_end__"
_UNBOUND_UNICODE_ESCAPE_RE = re.compile(r"\bUESCAPE\s+''", re.IGNORECASE)


_DROP_TABLE_RE = re.compile(r"\bDROP\s+TABLE\b", re.IGNORECASE)
_DROP_SCHEMA_RE = re.compile(r"\bDROP\s+SCHEMA\b", re.IGNORECASE)
_DROP_VIEW_RE = re.compile(r"\bDROP\s+(?:MATERIALIZED\s+)?VIEW\b", re.IGNORECASE)
_DROP_TYPE_RE = re.compile(r"\bDROP\s+TYPE\b", re.IGNORECASE)
_TRUNCATE_RE = re.compile(r"\bTRUNCATE\b", re.IGNORECASE)

_ALTER_TABLE_HEAD_RE = re.compile(
    rf"\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?P<table>{_QUAL_IDENT})",
    re.IGNORECASE,
)
_RENAME_OBJECT_RE = re.compile(
    r"\bALTER\s+(?:TABLE|INDEX|(?:MATERIALIZED\s+)?VIEW|TYPE|SCHEMA)\b[^;]*?\bRENAME\b",
    re.IGNORECASE | re.DOTALL,
)
_DROP_COLUMN_EXPLICIT_RE = re.compile(r"\bDROP\s+COLUMN\b", re.IGNORECASE)
_DROP_COLUMN_SHORTHAND_RE = re.compile(
    r"\bDROP\s+(?:IF\s+EXISTS\s+)?(?!CONSTRAINT\b|DEFAULT\b|NOT\s+NULL\b|EXPRESSION\b|IDENTITY\b|STATISTICS\b)"
    rf"{_IDENT}(?![\w$])",
    re.IGNORECASE,
)
_DROP_CONSTRAINT_RE = re.compile(
    rf"\bDROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?(?P<name>{_IDENT})(?![\w$])",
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
    rf"\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|CHECK\b|FOREIGN\b|EXCLUDE\b){_IDENT}(?![\w$])",
    re.IGNORECASE,
)
_NOT_NULL_RE = re.compile(r"\bNOT\s+NULL\b", re.IGNORECASE)
_ADD_CONSTRAINT_RE = re.compile(
    r"\bADD\s+(?:CONSTRAINT|UNIQUE|PRIMARY\s+KEY|FOREIGN\s+KEY|CHECK|EXCLUDE)\b",
    re.IGNORECASE,
)
_INLINE_CONSTRAINT_RE = re.compile(
    r"\b(?:CONSTRAINT|UNIQUE|PRIMARY\s+KEY|REFERENCES|CHECK|EXCLUDE)\b", re.IGNORECASE
)
_NEW_TABLE_RE = re.compile(
    rf"^CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)(?P<table>{_QUAL_IDENT})\s*\(",
    re.IGNORECASE,
)
_QUALIFIED_CONTEXT_CHANGE_RE = re.compile(
    r"\b(?:SET\s+(?:(?:LOCAL|SESSION)\s+)?(?:SEARCH_PATH|SCHEMA|ROLE|SESSION\s+AUTHORIZATION)"
    r"|RESET\s+(?:SEARCH_PATH|ROLE|ALL)|SET_CONFIG\s*\()"
    r"|^(?:DISCARD|COMMIT|ROLLBACK|ABORT|END|CREATE\s+(?:LOCAL\s+)?TEMP(?:ORARY)?\s+TABLE)\b",
    re.IGNORECASE,
)
_INSERT_RE = re.compile(rf"\bINSERT\s+INTO\s+(?P<table>{_QUAL_IDENT})", re.IGNORECASE)
_REWRITE_RE = re.compile(
    rf"\b(?:DELETE\s+FROM|MERGE\s+INTO)\s+{_QUAL_IDENT}"
    rf"|\bUPDATE\s+(?:ONLY\s+)?{_QUAL_IDENT}(?:\s*\*)?(?:\s+(?:AS\s+)?{_IDENT})?\s+SET\b"
    r"|(?:^|\b(?:BEGIN|THEN|ELSE|LOOP)\s+)(?:COPY|REFRESH\s+MATERIALIZED\s+VIEW)\b",
    re.IGNORECASE,
)
_POLICY_RE = re.compile(
    rf"\b(?:CREATE|ALTER|DROP)\s+POLICY\s+(?:IF\s+EXISTS\s+)?{_IDENT}"
    rf"\s+ON\s+(?P<table>{_QUAL_IDENT})",
    re.IGNORECASE,
)
_RLS_RE = re.compile(
    r"\b(?:ENABLE|DISABLE|FORCE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\b", re.IGNORECASE
)
_UNIQUE_INDEX_RE = re.compile(r"\bCREATE\s+UNIQUE\s+INDEX\b", re.IGNORECASE)

_CONSTANT_DEFAULT_RE = re.compile(
    r"\bDEFAULT\s+(?:''|TRUE|FALSE|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)"
    r"(?:\s*::\s*(?:pg_catalog\.)?(?:jsonb?|text|integer|bigint|numeric|boolean))?"
    r"(?=\s*(?:NOT\s+NULL\s*)?$)",
    re.IGNORECASE,
)
_IDENTITY_RE = re.compile(r"\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b", re.IGNORECASE)


def _relation_name(table: str) -> tuple[str, ...] | None:
    """Resolve identifier spelling without assuming an implicit schema."""
    name = []
    for match in re.finditer(_IDENT, table):
        token = match.group()
        if token == '"!"':
            return None
        name.append(bytes.fromhex(token[1:-1]).decode() if token.startswith('"') else token.lower())
    return tuple(name)


def _preserve_newlines(text: str) -> str:
    return "".join("\n" if ch == "\n" else " " for ch in text)


def _quote_end(sql: str, start: int, quote: str, *, escapes: bool = False) -> int:
    position = start + 1
    while position < len(sql):
        if escapes and sql[position] == "\\":
            position += 2
        elif sql[position : position + 2] == quote * 2:
            position += 2
        elif sql[position] == quote:
            return position + 1
        else:
            position += 1
    return len(sql)


def strip_sql_non_code(sql: str, *, inspect_do: bool = True) -> str:
    """Mask non-code tokens, retaining one-based SQL locations for findings.

    A quoted identifier becomes a harmless identifier token so punctuation or
    keywords inside it cannot affect the SQL checks. Plain PL/pgSQL DO bodies
    are scanned recursively. Unsupported bodies and dynamic execution remain
    visible as contract requirements.
    """
    out: list[str] = []
    statement_start = 0
    i = 0
    while i < len(sql):
        ch = sql[i]
        if sql.startswith("--", i):
            end = sql.find("\n", i)
            end = len(sql) if end == -1 else end
            out.append(_preserve_newlines(sql[i:end]))
            i = end
            continue

        if sql.startswith("/*", i):
            depth = 1
            end = i + 2
            while end < len(sql) and depth:
                if sql.startswith("/*", end):
                    depth += 1
                    end += 2
                elif sql.startswith("*/", end):
                    depth -= 1
                    end += 2
                else:
                    end += 1
            out.append(_preserve_newlines(sql[i:end]))
            i = end
            continue

        identifier_quote = i + 2 if sql[i : i + 3].lower() == 'u&"' else i
        if sql[identifier_quote] == '"':
            end = _quote_end(sql, identifier_quote, '"')
            if identifier_quote != i:
                suffix = _UNICODE_ESCAPE_RE.match(sql, end)
                if suffix:
                    end = suffix.end()
                encoded = "!"
            else:
                name = sql[identifier_quote + 1 : end - 1].replace('""', '"')
                encoded = name.encode().hex()
            out.append(f'"{encoded}"' + _preserve_newlines(sql[i:end]))
            i = end
            continue

        word_boundary = i == 0 or not (sql[i - 1].isalnum() or sql[i - 1] in "_$")
        prefix = _QUOTED_PREFIX_RE.match(sql, i) if word_boundary else None
        tag = _DOLLAR_TAG_RE.match(sql, i) if ch == "$" and word_boundary else None
        if not (ch == "'" or prefix or tag):
            out.append(ch)
            i += 1
            if ch == ";":
                statement_start = len(out)
            continue

        if tag:
            delimiter = tag.group(0)
            opening_end = tag.end()
            closing = sql.find(delimiter, opening_end)
            end = closing + len(delimiter) if closing != -1 else len(sql)
            body = sql[opening_end:closing] if closing != -1 else None
            literal_mask = "''" + _preserve_newlines(sql[i + 2 : end])
        else:
            opening = prefix.end() - 1 if prefix else i
            end = _quote_end(sql, opening, "'", escapes=bool(prefix and ch.lower() == "e"))
            raw_body = sql[opening + 1 : end - 1]
            body = (
                raw_body.replace("''", "'")
                if not prefix or (ch.lower() == "e" and "\\" not in raw_body)
                else None
            )
            literal_mask = "''" + _preserve_newlines(sql[i + 2 : end])

        prior = "".join(out[statement_start:]) if inspect_do else ""
        if inspect_do and _DO_HEAD_RE.fullmatch(prior) and body is not None:
            tail_end = sql.find(";", end)
            tail = sql[end : len(sql) if tail_end == -1 else tail_end]
            if _DO_TAIL_RE.fullmatch(strip_sql_non_code(tail, inspect_do=False)):
                cleaned = strip_sql_non_code(body, inspect_do=False)
                if _PROCEDURE_CALL_RE.search(cleaned):
                    cleaned = "DO " + cleaned
                out[statement_start:] = [
                    _preserve_newlines(prior),
                    f" {_DO_SCOPE_START}; ",
                    cleaned,
                    f"; {_DO_SCOPE_END} ",
                ]
                i = end
                continue
        out.append(literal_mask)
        i = end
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

    new_tables: set[tuple[str, ...]] = set()
    in_do = False
    for stmt_line, stmt in statements:
        if stmt == _DO_SCOPE_START:
            in_do = True
            new_tables.clear()
            continue
        if stmt.startswith(_DO_SCOPE_END):
            in_do = False
            continue
        if _QUALIFIED_CONTEXT_CHANGE_RE.search(stmt):
            new_tables.clear()

        created = _NEW_TABLE_RE.match(stmt) if not in_do else None
        relation = _relation_name(created.group("table")) if created else None
        if relation:
            new_tables.add(relation)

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
                "opaque-procedural-sql",
                _UNINSPECTED_SQL_RE,
                "Opaque procedural SQL requires an exact contract label",
            ),
            (
                "change-existing-data",
                _REWRITE_RE,
                "Data rewrites require an exact contract label",
            ),
            (
                "unsupported-identifier",
                _UNBOUND_UNICODE_ESCAPE_RE,
                "An unclassified Unicode identifier escape requires an exact contract label",
            ),
            (
                "create-unique-index",
                _UNIQUE_INDEX_RE,
                "A unique index can reject writes accepted by the prior release",
            ),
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

        for rule, operation, detail in (
            (
                "change-existing-data",
                _INSERT_RE,
                "An insert into an existing relation requires an exact contract label",
            ),
            (
                "change-existing-access",
                _POLICY_RE,
                "Changing a policy on an existing relation requires an exact contract label",
            ),
        ):
            for match in operation.finditer(stmt):
                if _relation_name(match.group("table")) not in new_tables:
                    violations.append(
                        Violation(
                            path=path,
                            line=_line_offset(stmt_line, stmt, match.start()),
                            rule=rule,
                            detail=detail,
                            snippet=_compact_snippet(stmt),
                        )
                    )

        # 2. ALTER TABLE sub-action checks (split cleanly across comma-separated actions)
        head = _ALTER_TABLE_HEAD_RE.search(stmt)
        if not head:
            continue
        table = head.group("table")
        body_start = head.end()
        body = stmt[body_start:]

        for clause_rel_offset, clause in _split_top_level_commas(body):
            clause_base_pos = body_start + clause_rel_offset

            m_rls = _RLS_RE.search(clause)
            if m_rls and _relation_name(table) not in new_tables:
                violations.append(
                    Violation(
                        path=path,
                        line=_line_offset(stmt_line, stmt, clause_base_pos + m_rls.start()),
                        rule="change-existing-access",
                        detail=f"Changing row-level security on {table!r} can reject prior writes",
                        snippet=_compact_snippet(clause),
                    )
                )

            # Naming a replacement does not prove it preserves the prior write contract.
            m_drop_con = _DROP_CONSTRAINT_RE.search(clause)
            if m_drop_con:
                violations.append(
                    Violation(
                        path=path,
                        line=_line_offset(stmt_line, stmt, clause_base_pos + m_drop_con.start()),
                        rule="drop-constraint-unpaired",
                        detail=f"Changing a constraint on {table!r} requires a verified prior definition or a contract label",
                        snippet=_compact_snippet(clause),
                    )
                )
                continue

            m_add_col = _ADD_COLUMN_HEAD_RE.search(clause)
            m_add_constraint = _ADD_CONSTRAINT_RE.search(clause)
            if m_add_col and not m_add_constraint:
                m_add_constraint = _INLINE_CONSTRAINT_RE.search(clause, m_add_col.end())
            if m_add_constraint:
                violations.append(
                    Violation(
                        path=path,
                        line=_line_offset(
                            stmt_line, stmt, clause_base_pos + m_add_constraint.start()
                        ),
                        rule="add-write-constraint",
                        detail=f"A constraint on {table!r} can reject writes from the prior release",
                        snippet=_compact_snippet(clause),
                    )
                )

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

            # A required new column must support older INSERTs that omit it.
            if m_add_col:
                if (
                    _NOT_NULL_RE.search(clause)
                    and not _CONSTANT_DEFAULT_RE.search(clause)
                    and not _IDENTITY_RE.search(clause)
                ):
                    violations.append(
                        Violation(
                            path=path,
                            line=_line_offset(stmt_line, stmt, clause_base_pos + m_add_col.start()),
                            rule="add-column-not-null-no-default",
                            detail=(
                                f"ADD COLUMN ... NOT NULL without a proved non-NULL default on {table!r} breaks "
                                "older INSERTs that do not specify the new column"
                            ),
                            snippet=_compact_snippet(clause),
                        )
                    )

    return violations


def load_compat_ledger(compat_path: Path) -> dict[str, CompatEntry]:
    labels = parse_labels(compat_path.read_text(encoding="utf-8"))
    return {
        path: CompatEntry(label=label, sha256=sha, path=path)
        for path, (label, sha) in labels.items()
    }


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
    sql_bytes = file_path.read_bytes()
    actual_sha = hashlib.sha256(sql_bytes).hexdigest()
    entry = compat.get(rel)

    if entry and entry.sha256 != actual_sha:
        return (
            "failed",
            [
                Violation(
                    path=rel,
                    line=1,
                    rule=f"{entry.label}-sha-mismatch",
                    detail=(
                        f"Marked {entry.label!r} in {DEFAULT_COMPAT_PATH}, but SHA-256 "
                        f"{actual_sha[:12]} != ledger {entry.sha256[:12]}. "
                        "Renew the ledger entry after editing."
                    ),
                    snippet=rel,
                )
            ],
        )
    if entry and entry.label == "contract":
        return "contract-allowed", []

    violations = check_sql_expand_only(sql_bytes.decode("utf-8"), rel)
    migration_dir, _, filename = rel.rpartition("/")
    historical = _HISTORICAL_RULES.get(filename)
    if (
        entry
        and entry.label == "expand"
        and migration_dir == "mira-hub/db/migrations"
        and historical
        and historical[0] == actual_sha
    ):
        violations = [violation for violation in violations if violation.rule not in historical[1]]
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
    parser.add_argument(
        "--require-reviewed",
        action="store_true",
        help="Require an exact reviewed expand or contract entry for each positional migration.",
    )
    args = parser.parse_args(argv)

    repo_root = args.repo_root.resolve()
    compat_path = (
        args.compat_file if args.compat_file.is_absolute() else repo_root / args.compat_file
    )
    try:
        compat = load_compat_ledger(compat_path)
    except (OSError, ValueError) as error:
        print(f"ERROR: {compat_path}: {error}", file=sys.stderr)
        return 2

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
        p = (repo_root / raw).resolve()
        if args.require_reviewed:
            rel = _repo_rel(p, repo_root)
            entry = compat.get(rel)
            if not entry or entry.label not in {"expand", "contract"}:
                print(
                    f"ERROR: {rel}: manual replay requires a reviewed expand or contract entry",
                    file=sys.stderr,
                )
                return 1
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
