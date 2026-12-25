#!/usr/bin/env python3
"""Audited, state-aware, row-by-row lossless migration tool for Neon BE1 Magnetek relabeling.

Migration pack:
  - Forward : scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.sql
  - Rollback: scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql

Safety & correctness guarantees:
  1. Offline audit (`--offline-audit`, default when no `--database-url`):
     - Zero database connections.
     - Statically audits forward & rollback SQL (transaction boundaries, bounded
       lock/statement timeouts, atomic `FOR UPDATE` write-time locking,
       `public.migration_relabel_before_images` lossless journal, `is_private = false`
       guard, intra-batch & pre-existing `fault_codes` UNIQUE collision safety,
       zero destructive DDL/DML, SHA-256 digests).
     - Runs an in-memory SQLite torture simulation covering NULLs, empty strings,
       mixed-case labels, SQL NULL metadata vs {} vs absent title vs JSON null title,
       pre-existing `relabel_previous`/`relabel_migration` metadata keys, already-correct
       Magnetek rows, UNIQUE collisions, private rows, unrelated vendor rows, multi-batch
       chunking, idempotency, and bit-for-bit row-by-row lossless rollback.
  2. Programmatic fail-closed target verification (all Postgres modes):
     - Requires explicit `--target-env` (`staging` or `disposable-test`; production is
       refused unconditionally by this staging-scoped tool).
     - Hard production host denylist (`purple-hall`), exact `--expected-host` check on
       `staging`, loopback-only restriction on `disposable-test`, plus live Postgres
       server metadata verification (`current_database()`, `current_user`,
       `pg_is_in_recovery()`, `has_schema_privilege('public', 'CREATE')`,
       `neon.project_id`, `neon.branch_id`).
     - Live `--apply` on `staging` programmatically requires BOTH
       `--i-understand-live-mutation` AND a verified SHA-256 `--backup-file` written
       before any mutation.
  3. Explicit state-aware lifecycle modes:
     - `--inspect`          : Read-only target verification, state classification
                              (`unapplied | partial | applied | empty`), and
                              deterministic Magnetek `BE1` lookup probe.
     - `--dry-run`          : State-aware transactional rehearsal with unconditional
                              `ROLLBACK` (handles `unapplied`, `partial` resume,
                              `applied` no-op + rollback readiness, and `empty`) with
                              row-by-row SHA-256 identity+value verification.
     - `--rollback-dry-run` : Transactional selective rollback rehearsal with
                              unconditional `ROLLBACK` verifying exact restoration of
                              every journaled row to its saved `before_row`.
     - `--apply`            : Runs state-aware `--dry-run` first, writes verified
                              pre-mutation backup, commits small tables + 50-row
                              idempotent `knowledge_entries` batches (safe to resume
                              after interruption), asserts strict postconditions
                              (`remaining_eligible == 0`), and emits actionable
                              partial status on any interruption.
     - `--rollback`         : Runs `--rollback-dry-run` first, then commits batched
                              selective rollback from `partial` or `applied` state and
                              asserts strict restoration postconditions.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypeVar
from urllib.parse import urlparse

T = TypeVar("T")

MIGRATION_DIR = Path(__file__).resolve().parent
FORWARD_SQL_PATH = MIGRATION_DIR / "20261223_fix_neon_be1_magnetek_mislabel.sql"
ROLLBACK_SQL_PATH = MIGRATION_DIR / "20261223_fix_neon_be1_magnetek_mislabel.rollback.sql"

TARGET_DOC_ID = "neon_fc_automationdirect_drives_g_vg_4_manual"
TARGET_SOURCE_SUBSTR = "drives-g-vg-4-manual"
TARGET_MANUFACTURER = "Magnetek"
TARGET_SERIES = "IMPULSE G+/VG+ Series 4"
TARGET_KB_TITLE = "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022)"
MIGRATION_TAG = "20261223_fix_neon_be1_magnetek_mislabel"
JOURNAL_TABLE = "migration_relabel_before_images"

DEFAULT_BATCH_SIZE = 50
MIN_BATCH_SIZE = 1
MAX_BATCH_SIZE = 500
BATCH_LOCK_TIMEOUT = "5s"
BATCH_STATEMENT_TIMEOUT = "30s"
SMALL_TABLES_MARKER = "-- [STEP 1-4: SMALL OEM TABLES]"
KB_STEP_MARKER = "-- [STEP 5: KNOWLEDGE_ENTRIES]"

ALLOWED_TARGET_ENVS = ("staging", "disposable-test")
PRODUCTION_HOST_DENYLIST_SUBSTRINGS = ("purple-hall",)
LOOPBACK_HOSTS = frozenset({"", "localhost", "127.0.0.1", "::1"})

REQUIRED_TABLES = (
    "oem_pack_manifests",
    "oem_pack_items",
    "oem_concept_mappings",
    "fault_codes",
    "knowledge_entries",
)

FORBIDDEN_DESTRUCTIVE_RE = re.compile(
    r"\b(?:DROP\s+TABLE|TRUNCATE\s+TABLE?|DELETE\s+FROM|ALTER\s+TABLE\s+\w+\s+DROP)\b",
    re.IGNORECASE,
)


class TargetVerificationError(RuntimeError):
    """Raised fail-closed when target environment/host/server checks fail."""


class PartialMigrationError(RuntimeError):
    """Raised when live apply or rollback stops mid-flight or fails postconditions."""

    def __init__(self, message: str, detail: dict[str, Any]) -> None:
        super().__init__(message)
        self.detail = detail


@dataclass
class AuditReport:
    ok: bool = True
    checks: list[dict[str, Any]] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    digests: dict[str, str] = field(default_factory=dict)

    def record(self, name: str, passed: bool, detail: str = "") -> None:
        self.checks.append({"name": name, "passed": passed, "detail": detail})
        if not passed:
            self.ok = False
            self.errors.append(f"{name}: {detail}")


@dataclass(frozen=True)
class TargetSpec:
    target_env: str
    expected_host: str | None = None
    expected_database: str | None = None
    expected_neon_project: str | None = None
    expected_neon_branch: str | None = None


def _strip_sql_comments(sql: str) -> str:
    without_line = re.sub(r"--[^\n]*", "", sql)
    return re.sub(r"/\*.*?\*/", "", without_line, flags=re.DOTALL)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256_obj(obj: Any) -> str:
    return hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _iter_batches(items: Sequence[T], batch_size: int) -> Iterator[list[T]]:
    """Yield deterministic fixed-size slices of `items`."""
    if not (MIN_BATCH_SIZE <= batch_size <= MAX_BATCH_SIZE):
        raise ValueError(
            f"batch_size must be between {MIN_BATCH_SIZE} and {MAX_BATCH_SIZE}, got {batch_size}"
        )
    for start in range(0, len(items), batch_size):
        yield list(items[start : start + batch_size])


def _extract_small_tables_sql(sql: str) -> str:
    """Extract Steps 1-4 (small tables + journal DDL) from an audited SQL file."""
    if SMALL_TABLES_MARKER not in sql or KB_STEP_MARKER not in sql:
        raise ValueError("SQL file is missing required step section markers")
    start_idx = sql.index(SMALL_TABLES_MARKER)
    end_idx = sql.index(KB_STEP_MARKER)
    if end_idx <= start_idx:
        raise ValueError("Invalid step section marker order in SQL file")
    return sql[start_idx:end_idx].strip()


def parse_database_host(database_url: str) -> str:
    """Extract normalized hostname from a Postgres URL without exposing credentials."""
    raw = (database_url or "").strip()
    if not raw:
        raise TargetVerificationError("Empty database URL")
    if "://" in raw:
        parsed = urlparse(raw)
        return (parsed.hostname or "").strip().lower()
    # Handle libpq key=value conninfo strings (e.g. "host=127.0.0.1 dbname=test")
    match = re.search(r"(?:^|\s)host=([^\s]+)", raw)
    if match:
        host = match.group(1).strip().strip("'\"")
        return "" if host.startswith("/") else host.lower()
    return ""


def validate_target_url_pre_connect(database_url: str, target: TargetSpec) -> str:
    """Fail-closed pre-connection check of target_env, production denylist, and expected host."""
    if target.target_env not in ALLOWED_TARGET_ENVS:
        raise TargetVerificationError(
            f"Unsupported target_env={target.target_env!r}; allowed={ALLOWED_TARGET_ENVS}"
        )

    host = parse_database_host(database_url)
    for banned in PRODUCTION_HOST_DENYLIST_SUBSTRINGS:
        if banned in host:
            raise TargetVerificationError(
                f"ABORT: target host {host!r} matches production denylist token {banned!r}"
            )

    if target.target_env == "staging":
        if not target.expected_host or not target.expected_host.strip():
            raise TargetVerificationError(
                "ABORT: --target-env staging requires --expected-host <exact-staging-host>"
            )
        expected = target.expected_host.strip().lower()
        for banned in PRODUCTION_HOST_DENYLIST_SUBSTRINGS:
            if banned in expected:
                raise TargetVerificationError(
                    f"ABORT: --expected-host {expected!r} matches production denylist token {banned!r}"
                )
        if host in LOOPBACK_HOSTS:
            raise TargetVerificationError(
                f"ABORT: --target-env staging refuses loopback/local host {host!r}"
            )
        if host != expected:
            raise TargetVerificationError(
                f"ABORT: target host mismatch: url_host={host!r} != expected_host={expected!r}"
            )
    elif target.target_env == "disposable-test":
        if host not in LOOPBACK_HOSTS:
            raise TargetVerificationError(
                f"ABORT: --target-env disposable-test only permits loopback/socket hosts, got {host!r}"
            )
        if target.expected_host is not None and host != target.expected_host.strip().lower():
            raise TargetVerificationError(
                f"ABORT: disposable-test host mismatch: url_host={host!r} != expected_host={target.expected_host!r}"
            )

    return host


def audit_sql_files(
    forward_path: Path = FORWARD_SQL_PATH,
    rollback_path: Path = ROLLBACK_SQL_PATH,
) -> AuditReport:
    """Static safety, lossless-journal, and idempotency audit of forward and rollback SQL."""
    report = AuditReport()

    for label, path in (("forward", forward_path), ("rollback", rollback_path)):
        exists = path.is_file()
        report.record(f"{label}.exists", exists, str(path))
        if not exists:
            continue

        raw = path.read_text(encoding="utf-8")
        executable = _strip_sql_comments(raw)
        report.digests[path.name] = sha256_file(path)

        report.record(
            f"{label}.single_transaction",
            bool(re.search(r"\bBEGIN\s*;", executable, re.IGNORECASE))
            and bool(re.search(r"\bCOMMIT\s*;", executable, re.IGNORECASE)),
            "Must wrap execution in BEGIN; ... COMMIT;",
        )
        report.record(
            f"{label}.bounded_lock_timeout",
            bool(re.search(r"SET\s+LOCAL\s+lock_timeout\s*=", executable, re.IGNORECASE)),
            "Must set bounded transaction-local lock_timeout",
        )
        report.record(
            f"{label}.bounded_statement_timeout",
            bool(re.search(r"SET\s+LOCAL\s+statement_timeout\s*=", executable, re.IGNORECASE)),
            "Must set bounded transaction-local statement_timeout",
        )
        destructive = FORBIDDEN_DESTRUCTIVE_RE.findall(executable)
        report.record(
            f"{label}.zero_destructive_sql",
            len(destructive) == 0,
            f"Unexpected destructive statements: {destructive}" if destructive else "none",
        )
        for tbl in REQUIRED_TABLES:
            has_regclass = f"to_regclass('public.{tbl}')" in executable
            has_update = bool(re.search(rf"\bUPDATE\s+{tbl}\b", executable, re.IGNORECASE))
            report.record(
                f"{label}.table_{tbl}",
                has_regclass and has_update,
                f"to_regclass={has_regclass}, update={has_update}",
            )
        report.record(
            f"{label}.public_only_kb_guard",
            bool(re.search(r"ke\.is_private\s*=\s*false", executable, re.IGNORECASE)),
            "Restricts knowledge_entries updates to public OEM rows (is_private = false)",
        )
        report.record(
            f"{label}.step_section_markers",
            SMALL_TABLES_MARKER in raw and KB_STEP_MARKER in raw,
            "Separates small-table updates (Steps 1-4) from batched knowledge_entries (Step 5)",
        )
        report.record(
            f"{label}.write_time_row_locking",
            bool(re.search(r"\bFOR\s+UPDATE\b", executable, re.IGNORECASE)),
            "Locks candidate rows with FOR UPDATE at write time",
        )
        report.record(
            f"{label}.before_image_journal",
            f"public.{JOURNAL_TABLE}" in executable and MIGRATION_TAG in executable,
            f"Uses public.{JOURNAL_TABLE} scoped to {MIGRATION_TAG}",
        )
        report.record(
            f"{label}.fault_codes_unique_guard",
            "NOT EXISTS" in executable.upper() and "equipment_model" in executable,
            "Protects UNIQUE (tenant_id, code, equipment_model)",
        )
        report.record(
            f"{label}.preserves_null_metadata_distinction",
            "metadata_is_null" in executable,
            "Distinguishes SQL NULL metadata from {} / JSON null / absent keys",
        )

    if forward_path.is_file():
        fwd_exec = _strip_sql_comments(forward_path.read_text(encoding="utf-8"))
        report.record(
            "forward.targets_doc_id",
            TARGET_DOC_ID in fwd_exec,
            TARGET_DOC_ID,
        )
        report.record(
            "forward.targets_source_url",
            TARGET_SOURCE_SUBSTR in fwd_exec,
            TARGET_SOURCE_SUBSTR,
        )
        report.record(
            "forward.idempotent_distinct_guard",
            "IS DISTINCT FROM" in fwd_exec.upper(),
            "Uses IS DISTINCT FROM predicates so re-runs update 0 rows",
        )
        report.record(
            "forward.sets_magnetek_series4",
            f"'{TARGET_MANUFACTURER}'" in fwd_exec and f"'{TARGET_SERIES}'" in fwd_exec,
            f"{TARGET_MANUFACTURER} / {TARGET_SERIES}",
        )
        report.record(
            "forward.creates_journal_if_not_exists",
            f"CREATE TABLE IF NOT EXISTS public.{JOURNAL_TABLE}" in fwd_exec,
            "Creates lossless before-image journal idempotently",
        )
        report.record(
            "forward.intra_batch_fault_codes_dedup",
            "DISTINCT ON" in fwd_exec.upper(),
            "Prevents intra-batch UNIQUE collisions in fault_codes",
        )
        report.record(
            "forward.no_kb_metadata_tag_clobber",
            "relabel_previous" not in fwd_exec and "relabel_migration" not in fwd_exec,
            "Stores before-images in journal table instead of overwriting KB metadata keys",
        )

    if rollback_path.is_file():
        rb_exec = _strip_sql_comments(rollback_path.read_text(encoding="utf-8"))
        report.record(
            "rollback.restores_only_applied_journal",
            "status = 'applied'" in rb_exec and "status         = 'rolled_back'" in rb_exec,
            "Restores strictly rows actively journaled by this migration",
        )
        report.record(
            "rollback.no_hardcoded_fallback_labels",
            "AutomationDirect" not in rb_exec and "drives g vg 4 manual" not in rb_exec,
            "Restores exact per-row saved values (including NULL/empty/mixed-case) with zero hardcoded fallback labels",
        )

    return report


# ---------------------------------------------------------------------------
# Offline SQLite torture simulation (mirrors journaled Postgres semantics)
# ---------------------------------------------------------------------------


def _sqlite_full_snapshot(conn: sqlite3.Connection) -> dict[str, Any]:
    """Capture exact row-by-row identity+value snapshot across all 5 tables in SQLite."""
    cur = conn.cursor()
    return {
        "oem_pack_manifests": cur.execute(
            "SELECT doc_id, manufacturer, series FROM oem_pack_manifests ORDER BY doc_id"
        ).fetchall(),
        "oem_pack_items": cur.execute(
            "SELECT id, doc_id, manufacturer, series, code, title, pdf_page FROM oem_pack_items ORDER BY id"
        ).fetchall(),
        "oem_concept_mappings": cur.execute(
            "SELECT id, doc_id, series, item_id, code FROM oem_concept_mappings ORDER BY id"
        ).fetchall(),
        "fault_codes": cur.execute(
            "SELECT id, tenant_id, code, description, equipment_model, manufacturer, source_url, page_num FROM fault_codes ORDER BY id"
        ).fetchall(),
        "knowledge_entries": cur.execute(
            "SELECT id, manufacturer, model_number, source_url, source_page, is_private, metadata FROM knowledge_entries WHERE (is_private = false OR tenant_id = 'tenant-private-1') ORDER BY id"
        ).fetchall(),
    }


def _sqlite_record_journal(
    cur: sqlite3.Cursor, table_name: str, row_pk: str, before_row: dict[str, Any]
) -> bool:
    existing = cur.execute(
        f"SELECT status FROM {JOURNAL_TABLE} WHERE migration_tag = ? AND table_name = ? AND row_pk = ?",
        (MIGRATION_TAG, table_name, row_pk),
    ).fetchone()
    payload = _canonical_json(before_row)
    if existing is None:
        cur.execute(
            f"INSERT INTO {JOURNAL_TABLE} (migration_tag, table_name, row_pk, before_row, status) VALUES (?, ?, ?, ?, 'applied')",
            (MIGRATION_TAG, table_name, row_pk, payload),
        )
        return True
    if existing[0] == "rolled_back":
        cur.execute(
            f"UPDATE {JOURNAL_TABLE} SET before_row = ?, status = 'applied' WHERE migration_tag = ? AND table_name = ? AND row_pk = ?",
            (payload, MIGRATION_TAG, table_name, row_pk),
        )
        return True
    return False


def _apply_forward_sqlite(
    conn: sqlite3.Connection, *, batch_size: int = DEFAULT_BATCH_SIZE
) -> dict[str, int]:
    """SQLite behavioral mirror of the journaled forward SQL migration."""
    counts: dict[str, int] = {t: 0 for t in REQUIRED_TABLES}
    cur = conn.cursor()

    # 1. oem_pack_manifests
    for doc_id, mfr, series in cur.execute(
        """
        SELECT doc_id, manufacturer, series
          FROM oem_pack_manifests
         WHERE doc_id = ?
           AND (manufacturer IS NOT ? OR series IS NOT ?)
        """,
        (TARGET_DOC_ID, TARGET_MANUFACTURER, TARGET_SERIES),
    ).fetchall():
        if _sqlite_record_journal(
            cur, "oem_pack_manifests", doc_id, {"manufacturer": mfr, "series": series}
        ):
            cur.execute(
                "UPDATE oem_pack_manifests SET manufacturer = ?, series = ? WHERE doc_id = ?",
                (TARGET_MANUFACTURER, TARGET_SERIES, doc_id),
            )
            counts["oem_pack_manifests"] += cur.rowcount

    # 2. oem_pack_items
    for row_id, mfr, series in cur.execute(
        """
        SELECT id, manufacturer, series
          FROM oem_pack_items
         WHERE doc_id = ?
           AND (manufacturer IS NOT ? OR series IS NOT ?)
        """,
        (TARGET_DOC_ID, TARGET_MANUFACTURER, TARGET_SERIES),
    ).fetchall():
        if _sqlite_record_journal(
            cur, "oem_pack_items", str(row_id), {"manufacturer": mfr, "series": series}
        ):
            cur.execute(
                "UPDATE oem_pack_items SET manufacturer = ?, series = ? WHERE id = ?",
                (TARGET_MANUFACTURER, TARGET_SERIES, row_id),
            )
            counts["oem_pack_items"] += cur.rowcount

    # 3. oem_concept_mappings
    for row_id, series in cur.execute(
        """
        SELECT id, series
          FROM oem_concept_mappings
         WHERE doc_id = ?
           AND series IS NOT ?
        """,
        (TARGET_DOC_ID, TARGET_SERIES),
    ).fetchall():
        if _sqlite_record_journal(cur, "oem_concept_mappings", str(row_id), {"series": series}):
            cur.execute(
                "UPDATE oem_concept_mappings SET series = ? WHERE id = ?",
                (TARGET_SERIES, row_id),
            )
            counts["oem_concept_mappings"] += cur.rowcount

    # 4. fault_codes (with existing + intra-batch UNIQUE dedup)
    seen_fc_keys: set[tuple[str, str]] = set()
    for row_id, tenant_id, code, mfr, eq_model in cur.execute(
        """
        SELECT fc.id, fc.tenant_id, fc.code, fc.manufacturer, fc.equipment_model
          FROM fault_codes fc
         WHERE lower(coalesce(fc.source_url, '')) LIKE ?
           AND (
             lower(trim(coalesce(fc.manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
             OR lower(coalesce(fc.equipment_model, '')) LIKE '%drives%g%vg%4%'
           )
           AND (fc.manufacturer IS NOT ? OR fc.equipment_model IS NOT ?)
           AND NOT EXISTS (
             SELECT 1
               FROM fault_codes existing
              WHERE existing.tenant_id = fc.tenant_id
                AND existing.code = fc.code
                AND existing.equipment_model = ?
                AND existing.id <> fc.id
           )
         ORDER BY fc.tenant_id, fc.code, fc.id
        """,
        (f"%{TARGET_SOURCE_SUBSTR}%", TARGET_MANUFACTURER, TARGET_SERIES, TARGET_SERIES),
    ).fetchall():
        if (tenant_id, code) in seen_fc_keys:
            continue
        seen_fc_keys.add((tenant_id, code))
        if _sqlite_record_journal(
            cur, "fault_codes", str(row_id), {"manufacturer": mfr, "equipment_model": eq_model}
        ):
            cur.execute(
                "UPDATE fault_codes SET manufacturer = ?, equipment_model = ? WHERE id = ?",
                (TARGET_MANUFACTURER, TARGET_SERIES, row_id),
            )
            counts["fault_codes"] += cur.rowcount

    # 5. knowledge_entries (batched, public-only)
    kb_rows = cur.execute(
        """
        SELECT id, manufacturer, model_number, metadata
          FROM knowledge_entries
         WHERE is_private = false
           AND lower(coalesce(source_url, '')) LIKE ?
           AND (
             lower(trim(coalesce(manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
             OR lower(coalesce(model_number, '')) LIKE '%drives%g%vg%4%'
           )
           AND (manufacturer IS NOT ? OR model_number IS NOT ?)
         ORDER BY id
        """,
        (f"%{TARGET_SOURCE_SUBSTR}%", TARGET_MANUFACTURER, TARGET_SERIES),
    ).fetchall()
    for batch in _iter_batches(kb_rows, batch_size):
        for row_id, mfr, model_num, raw_meta in batch:
            meta_is_null = raw_meta is None
            parsed_meta = None if meta_is_null else json.loads(raw_meta)
            before_row = {
                "manufacturer": mfr,
                "model_number": model_num,
                "metadata_is_null": meta_is_null,
                "metadata": parsed_meta,
            }
            if _sqlite_record_journal(cur, "knowledge_entries", str(row_id), before_row):
                new_meta = dict(parsed_meta) if isinstance(parsed_meta, dict) else {}
                new_meta["title"] = TARGET_KB_TITLE
                cur.execute(
                    "UPDATE knowledge_entries SET manufacturer = ?, model_number = ?, metadata = ? WHERE id = ? AND is_private = false",
                    (TARGET_MANUFACTURER, TARGET_SERIES, _canonical_json(new_meta), row_id),
                )
                counts["knowledge_entries"] += cur.rowcount

    return counts


def _apply_rollback_sqlite(
    conn: sqlite3.Connection, *, batch_size: int = DEFAULT_BATCH_SIZE
) -> dict[str, int]:
    """SQLite behavioral mirror of the journal-driven lossless rollback."""
    counts: dict[str, int] = {t: 0 for t in REQUIRED_TABLES}
    cur = conn.cursor()

    def _active(tbl: str) -> list[tuple[str, dict[str, Any]]]:
        rows = cur.execute(
            f"SELECT row_pk, before_row FROM {JOURNAL_TABLE} WHERE migration_tag = ? AND table_name = ? AND status = 'applied' ORDER BY row_pk",
            (MIGRATION_TAG, tbl),
        ).fetchall()
        return [(pk, json.loads(raw)) for pk, raw in rows]

    def _mark_rb(tbl: str, pk: str) -> None:
        cur.execute(
            f"UPDATE {JOURNAL_TABLE} SET status = 'rolled_back' WHERE migration_tag = ? AND table_name = ? AND row_pk = ? AND status = 'applied'",
            (MIGRATION_TAG, tbl, pk),
        )

    for pk, before in _active("oem_pack_manifests"):
        cur.execute(
            "UPDATE oem_pack_manifests SET manufacturer = ?, series = ? WHERE doc_id = ?",
            (before["manufacturer"], before["series"], pk),
        )
        if cur.rowcount:
            _mark_rb("oem_pack_manifests", pk)
            counts["oem_pack_manifests"] += cur.rowcount

    for pk, before in _active("oem_pack_items"):
        cur.execute(
            "UPDATE oem_pack_items SET manufacturer = ?, series = ? WHERE id = ?",
            (before["manufacturer"], before["series"], int(pk)),
        )
        if cur.rowcount:
            _mark_rb("oem_pack_items", pk)
            counts["oem_pack_items"] += cur.rowcount

    for pk, before in _active("oem_concept_mappings"):
        cur.execute(
            "UPDATE oem_concept_mappings SET series = ? WHERE id = ?",
            (before["series"], int(pk)),
        )
        if cur.rowcount:
            _mark_rb("oem_concept_mappings", pk)
            counts["oem_concept_mappings"] += cur.rowcount

    for pk, before in _active("fault_codes"):
        cur.execute(
            """
            UPDATE fault_codes
               SET manufacturer = ?, equipment_model = ?
             WHERE id = ?
               AND NOT EXISTS (
                 SELECT 1 FROM fault_codes existing
                  WHERE existing.tenant_id = fault_codes.tenant_id
                    AND existing.code = fault_codes.code
                    AND existing.equipment_model IS ?
                    AND existing.id <> fault_codes.id
               )
            """,
            (before["manufacturer"], before["equipment_model"], pk, before["equipment_model"]),
        )
        if cur.rowcount:
            _mark_rb("fault_codes", pk)
            counts["fault_codes"] += cur.rowcount

    for batch in _iter_batches(_active("knowledge_entries"), batch_size):
        for pk, before in batch:
            restored_meta = (
                None if before["metadata_is_null"] else _canonical_json(before["metadata"])
            )
            cur.execute(
                "UPDATE knowledge_entries SET manufacturer = ?, model_number = ?, metadata = ? WHERE id = ? AND is_private = false",
                (before["manufacturer"], before["model_number"], restored_meta, pk),
            )
            if cur.rowcount:
                _mark_rb("knowledge_entries", pk)
                counts["knowledge_entries"] += cur.rowcount

    return counts


def run_sqlite_simulation() -> AuditReport:
    """Verify forward, idempotency, edge cases, multi-batching, and bit-for-bit lossless rollback."""
    report = AuditReport()
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON")

    conn.executescript(
        f"""
        CREATE TABLE {JOURNAL_TABLE} (
            migration_tag TEXT NOT NULL,
            table_name TEXT NOT NULL,
            row_pk TEXT NOT NULL,
            before_row TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'applied',
            PRIMARY KEY (migration_tag, table_name, row_pk)
        );
        CREATE TABLE oem_pack_manifests (
            doc_id TEXT PRIMARY KEY,
            manufacturer TEXT NOT NULL,
            series TEXT NOT NULL
        );
        CREATE TABLE oem_pack_items (
            id INTEGER PRIMARY KEY,
            doc_id TEXT NOT NULL REFERENCES oem_pack_manifests(doc_id) ON DELETE CASCADE,
            manufacturer TEXT NOT NULL,
            series TEXT NOT NULL,
            code TEXT NOT NULL,
            title TEXT NOT NULL,
            pdf_page TEXT NOT NULL
        );
        CREATE TABLE oem_concept_mappings (
            id INTEGER PRIMARY KEY,
            doc_id TEXT NOT NULL REFERENCES oem_pack_manifests(doc_id) ON DELETE CASCADE,
            series TEXT NOT NULL,
            item_id INTEGER NOT NULL REFERENCES oem_pack_items(id) ON DELETE CASCADE,
            code TEXT NOT NULL
        );
        CREATE TABLE fault_codes (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            code TEXT NOT NULL,
            description TEXT NOT NULL,
            equipment_model TEXT,
            manufacturer TEXT,
            source_url TEXT NOT NULL,
            page_num INTEGER,
            UNIQUE (tenant_id, code, equipment_model)
        );
        CREATE TABLE knowledge_entries (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            manufacturer TEXT,
            model_number TEXT,
            source_url TEXT,
            source_page INTEGER,
            is_private INTEGER NOT NULL DEFAULT 0,
            metadata TEXT
        );
        """
    )

    conn.executemany(
        "INSERT INTO oem_pack_manifests VALUES (?, ?, ?)",
        [
            (TARGET_DOC_ID, "AutomationDirect", "AutomationDirect drives g vg 4 manual"),
            ("AUTOMATIONDIRECT_GS10", "AutomationDirect", "GS10"),
            ("MAGNETEK_IMPULSE_G_MINI", TARGET_MANUFACTURER, "IMPULSE G+ Mini"),
        ],
    )
    conn.executemany(
        "INSERT INTO oem_pack_items VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
            (
                6225,
                TARGET_DOC_ID,
                "AutomationDirect",
                "AutomationDirect drives g vg 4 manual",
                "BE0-2",
                "Brake2Ans Lost",
                "698",
            ),
            (
                6226,
                TARGET_DOC_ID,
                "AutomationDirect",
                "AutomationDirect drives g vg 4 manual",
                "BE1",
                "Rollback Detect",
                "206",
            ),
            (
                1001,
                "AUTOMATIONDIRECT_GS10",
                "AutomationDirect",
                "GS10",
                "EF",
                "External Fault",
                "33",
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO oem_concept_mappings VALUES (?, ?, ?, ?, ?)",
        [
            (866, TARGET_DOC_ID, "AutomationDirect drives g vg 4 manual", 6226, "BE1"),
            (900, "AUTOMATIONDIRECT_GS10", "GS10", 1001, "EF"),
        ],
    )
    conn.executemany(
        "INSERT INTO fault_codes VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                "fc-be1",
                "shared",
                "BE1",
                "Rollback Detect",
                "drives g vg 4 manual",
                "AutomationDirect",
                "gdrive://drives-g-vg-4-manual.pdf",
                354,
            ),
            (
                "fc-null-mfr",
                "shared",
                "BE3",
                "Seized Brake",
                "Drives G VG 4 Manual",
                None,
                "gdrive://drives-g-vg-4-manual.pdf",
                207,
            ),
            (
                "fc-space-mfr",
                "shared",
                "BE4",
                "Brake Feedback",
                "drives g vg 4 manual",
                "Automation Direct",
                "gdrive://drives-g-vg-4-manual.pdf",
                208,
            ),
            # Pre-existing UNIQUE collision on OV
            (
                "fc-ov-old",
                "shared",
                "OV",
                "DC Bus Overvolt",
                "drives g vg 4 manual",
                "AutomationDirect",
                "gdrive://drives-g-vg-4-manual.pdf",
                1074,
            ),
            (
                "fc-ov-new",
                "shared",
                "OV",
                "DC Bus Overvolt",
                TARGET_SERIES,
                TARGET_MANUFACTURER,
                "gdrive://drives-g-vg-4-manual.pdf",
                1074,
            ),
            # Intra-batch duplicate on BE9 (only fc-be9-a should migrate; fc-be9-b safely skipped)
            (
                "fc-be9-a",
                "shared",
                "BE9",
                "Dup A",
                "drives g vg 4 manual",
                "AutomationDirect",
                "gdrive://drives-g-vg-4-manual.pdf",
                210,
            ),
            (
                "fc-be9-b",
                "shared",
                "BE9",
                "Dup B",
                "Drives G VG 4 Manual",
                "",
                "gdrive://drives-g-vg-4-manual.pdf",
                210,
            ),
            # Already-correct Magnetek row matching the same manual URL
            (
                "fc-already-ok",
                "shared",
                "OH1",
                "Heatsink Overtemp",
                TARGET_SERIES,
                TARGET_MANUFACTURER,
                "gdrive://drives-g-vg-4-manual.pdf",
                215,
            ),
            # Unrelated vendor row
            (
                "fc-gs10-ef",
                "shared",
                "EF",
                "External Fault",
                "GS10",
                "AutomationDirect",
                "gdrive://gs10-manual.pdf",
                33,
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO knowledge_entries (id, tenant_id, manufacturer, model_number, source_url, source_page, is_private, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
            # 1. Absent 'title' key
            (
                "ke-1-no-title",
                "shared",
                "AutomationDirect",
                "drives g vg 4 manual",
                "gdrive://drives-g-vg-4-manual.pdf",
                102,
                0,
                _canonical_json({"chunk_index": 102, "section": None}),
            ),
            # 2. Explicit JSON null 'title' key
            (
                "ke-2-json-null-title",
                "shared",
                "AutomationDirect",
                "drives g vg 4 manual",
                "gdrive://drives-g-vg-4-manual.pdf",
                103,
                0,
                _canonical_json({"chunk_index": 103, "title": None}),
            ),
            # 3. SQL NULL metadata + SQL NULL manufacturer
            (
                "ke-3-sql-null-meta",
                "shared",
                None,
                "drives g vg 4 manual",
                "gdrive://drives-g-vg-4-manual.pdf",
                104,
                0,
                None,
            ),
            # 4. Pre-existing relabel_previous & relabel_migration metadata (must NOT be clobbered!)
            (
                "ke-4-preexisting-meta",
                "shared",
                "Automation Direct",
                "drives g vg 4 manual",
                "gdrive://drives-g-vg-4-manual.pdf",
                105,
                0,
                _canonical_json(
                    {
                        "chunk_index": 105,
                        "title": "Legacy",
                        "relabel_previous": {"origin": "keep_me"},
                        "relabel_migration": "20250101_prior",
                    }
                ),
            ),
            # 5. Empty metadata object {}
            (
                "ke-5-empty-meta",
                "shared",
                "",
                "Drives G VG 4 Manual",
                "gdrive://drives-g-vg-4-manual.pdf",
                106,
                0,
                _canonical_json({}),
            ),
            # Already-correct Magnetek row (must NOT be modified or rolled back!)
            (
                "ke-already-ok",
                "shared",
                TARGET_MANUFACTURER,
                TARGET_SERIES,
                "gdrive://drives-g-vg-4-manual.pdf",
                200,
                0,
                _canonical_json({"chunk_index": 200, "title": "Custom OEM Title"}),
            ),
            # Private tenant row matching URL (must NOT be modified!)
            (
                "ke-private",
                "tenant-private-1",
                "AutomationDirect",
                "drives g vg 4 manual",
                "gdrive://drives-g-vg-4-manual.pdf",
                300,
                1,
                _canonical_json({"chunk_index": 300}),
            ),
            # Unrelated rows
            (
                "ke-gs10",
                "shared",
                "AutomationDirect",
                "GS10",
                "gdrive://gs10-manual.pdf",
                33,
                0,
                _canonical_json({"chunk_index": 4, "title": "DURApulse GS10"}),
            ),
            (
                "ke-flex",
                "shared",
                TARGET_MANUFACTURER,
                "FLEX 6EX2",
                "https://example.invalid/Flex-6EX2.pdf",
                14,
                0,
                _canonical_json({"chunk_index": 2, "title": "Flex-6EX2"}),
            ),
        ],
    )

    pre_full = _sqlite_full_snapshot(conn)
    pre_hash = _sha256_obj(pre_full)

    # Pass 1: Forward migration with multi-batch chunking (batch_size=2 across 5 KB rows -> 3 batches)
    fwd1 = _apply_forward_sqlite(conn, batch_size=2)
    report.record(
        "sim.forward_pass_counts",
        fwd1
        == {
            "oem_pack_manifests": 1,
            "oem_pack_items": 2,
            "oem_concept_mappings": 1,
            "fault_codes": 4,  # fc-be1, fc-null-mfr, fc-space-mfr, fc-be9-a (OV + fc-be9-b safely skipped)
            "knowledge_entries": 5,
        },
        json.dumps(fwd1),
    )

    # Verify pre-existing relabel_previous & relabel_migration were NOT clobbered during forward apply
    ke4_after = json.loads(
        conn.execute(
            "SELECT metadata FROM knowledge_entries WHERE is_private = false AND id = 'ke-4-preexisting-meta'"
        ).fetchone()[0]
    )
    report.record(
        "sim.preexisting_metadata_preserved_on_apply",
        ke4_after.get("relabel_previous") == {"origin": "keep_me"}
        and ke4_after.get("relabel_migration") == "20250101_prior"
        and ke4_after.get("title") == TARGET_KB_TITLE,
        json.dumps(ke4_after),
    )

    # Verify already-correct, private, collision, and unrelated rows are 100% untouched
    ke_ok = conn.execute(
        "SELECT manufacturer, model_number, metadata FROM knowledge_entries WHERE is_private = false AND id = 'ke-already-ok'"
    ).fetchone()
    ke_priv = conn.execute(
        "SELECT manufacturer, model_number, metadata FROM knowledge_entries WHERE is_private = true AND tenant_id = 'tenant-private-1' AND id = 'ke-private'"
    ).fetchone()
    fc_ok = conn.execute(
        "SELECT manufacturer, equipment_model FROM fault_codes WHERE id = 'fc-already-ok'"
    ).fetchone()
    fc_ov_old = conn.execute(
        "SELECT manufacturer, equipment_model FROM fault_codes WHERE id = 'fc-ov-old'"
    ).fetchone()
    report.record(
        "sim.already_correct_private_and_collision_untouched",
        ke_ok
        == (
            TARGET_MANUFACTURER,
            TARGET_SERIES,
            _canonical_json({"chunk_index": 200, "title": "Custom OEM Title"}),
        )
        and ke_priv
        == ("AutomationDirect", "drives g vg 4 manual", _canonical_json({"chunk_index": 300}))
        and fc_ok == (TARGET_MANUFACTURER, TARGET_SERIES)
        and fc_ov_old == ("AutomationDirect", "drives g vg 4 manual"),
        f"ke_ok={ke_ok}, ke_priv={ke_priv}, fc_ok={fc_ok}, fc_ov_old={fc_ov_old}",
    )

    # Pass 2: Forward idempotency (must update 0 rows)
    fwd2 = _apply_forward_sqlite(conn, batch_size=2)
    report.record(
        "sim.forward_idempotent_zero_updates",
        all(v == 0 for v in fwd2.values()),
        json.dumps(fwd2),
    )

    # Pass 3: Rollback restores EVERY row in EVERY table bit-for-bit (including NULLs, absent vs JSON null)
    rb1 = _apply_rollback_sqlite(conn, batch_size=2)
    report.record(
        "sim.rollback_pass_counts",
        rb1 == fwd1,
        json.dumps(rb1),
    )
    post_rb_full = _sqlite_full_snapshot(conn)
    post_rb_hash = _sha256_obj(post_rb_full)
    report.record(
        "sim.full_table_bit_for_bit_lossless_rollback",
        post_rb_full == pre_full and post_rb_hash == pre_hash,
        f"pre_sha256={pre_hash[:16]} post_rb_sha256={post_rb_hash[:16]}",
    )

    # Pass 4: Rollback idempotency (0 rows updated)
    rb2 = _apply_rollback_sqlite(conn, batch_size=2)
    report.record(
        "sim.rollback_idempotent_zero_updates",
        all(v == 0 for v in rb2.values()),
        json.dumps(rb2),
    )

    conn.close()
    return report


# ---------------------------------------------------------------------------
# PostgreSQL state-aware, journaled, row-by-row verified engine
# ---------------------------------------------------------------------------

_PG_ENSURE_JOURNAL_DDL = f"""
CREATE TABLE IF NOT EXISTS public.{JOURNAL_TABLE} (
  migration_tag  TEXT NOT NULL,
  table_name     TEXT NOT NULL,
  row_pk         TEXT NOT NULL,
  before_row     JSONB NOT NULL,
  status         TEXT NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'rolled_back')),
  applied_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  rolled_back_at TIMESTAMPTZ,
  PRIMARY KEY (migration_tag, table_name, row_pk)
)
"""

_PG_KB_SELECT_FORWARD_IDS = """
SELECT ke.id
  FROM knowledge_entries ke
 WHERE ke.is_private = false
   AND lower(coalesce(ke.source_url, '')) LIKE %s::text
   AND (
     lower(btrim(coalesce(ke.manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
     OR lower(coalesce(ke.model_number, '')) LIKE '%%drives%%g%%vg%%4%%'
   )
   AND (
     ke.manufacturer IS DISTINCT FROM %s::text
     OR ke.model_number IS DISTINCT FROM %s::text
   )
 ORDER BY ke.id
"""

_PG_KB_UPDATE_FORWARD_BATCH = f"""
WITH candidates AS (
  SELECT ke.id, ke.manufacturer, ke.model_number, ke.metadata
    FROM knowledge_entries ke
   WHERE ke.id = ANY(%s::uuid[])
     AND ke.is_private = false
     AND lower(coalesce(ke.source_url, '')) LIKE %s::text
     AND (
       lower(btrim(coalesce(ke.manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
       OR lower(coalesce(ke.model_number, '')) LIKE '%%drives%%g%%vg%%4%%'
     )
     AND (
       ke.manufacturer IS DISTINCT FROM %s::text
       OR ke.model_number IS DISTINCT FROM %s::text
     )
   FOR UPDATE
),
journaled AS (
  INSERT INTO public.{JOURNAL_TABLE}
    (migration_tag, table_name, row_pk, before_row, status, applied_at, rolled_back_at)
  SELECT %s::text,
         'knowledge_entries',
         c.id::text,
         jsonb_build_object(
           'manufacturer',     c.manufacturer,
           'model_number',     c.model_number,
           'metadata_is_null', (c.metadata IS NULL),
           'metadata',         c.metadata
         ),
         'applied',
         now(),
         NULL
    FROM candidates c
  ON CONFLICT (migration_tag, table_name, row_pk) DO UPDATE
    SET before_row     = EXCLUDED.before_row,
        status         = 'applied',
        applied_at     = now(),
        rolled_back_at = NULL
  WHERE {JOURNAL_TABLE}.status = 'rolled_back'
  RETURNING row_pk
)
UPDATE knowledge_entries ke
   SET manufacturer = %s::text,
       model_number = %s::text,
       metadata     = coalesce(ke.metadata, '{{}}'::jsonb) || jsonb_build_object(
         'title', %s::text
       )
  FROM journaled j
 WHERE ke.id = j.row_pk::uuid
   AND ke.is_private = false
"""

_PG_KB_SELECT_ROLLBACK_PKS = f"""
SELECT j.row_pk
  FROM public.{JOURNAL_TABLE} j
 WHERE j.migration_tag = %s::text
   AND j.table_name = 'knowledge_entries'
   AND j.status = 'applied'
 ORDER BY j.row_pk
"""

_PG_KB_UPDATE_ROLLBACK_BATCH = f"""
WITH target_journal AS (
  SELECT j.row_pk, j.before_row
    FROM public.{JOURNAL_TABLE} j
   WHERE j.migration_tag = %s::text
     AND j.table_name = 'knowledge_entries'
     AND j.status = 'applied'
     AND j.row_pk = ANY(%s::text[])
   FOR UPDATE
),
restored AS (
  UPDATE knowledge_entries ke
     SET manufacturer = tj.before_row->>'manufacturer',
         model_number = tj.before_row->>'model_number',
         metadata = CASE
           WHEN (tj.before_row->>'metadata_is_null')::boolean THEN NULL
           ELSE tj.before_row->'metadata'
         END
    FROM target_journal tj
   WHERE ke.id = tj.row_pk::uuid
     AND ke.is_private = false
  RETURNING ke.id::text AS row_pk
)
UPDATE public.{JOURNAL_TABLE} j
   SET status         = 'rolled_back',
       rolled_back_at = now()
  FROM restored r
 WHERE j.migration_tag = %s::text
   AND j.table_name = 'knowledge_entries'
   AND j.row_pk = r.row_pk
   AND j.status = 'applied'
"""


def _connect_postgres(database_url: str) -> Any:
    try:
        import psycopg  # type: ignore[import-not-found]

        return psycopg.connect(database_url)
    except ImportError:
        try:
            import psycopg2  # type: ignore[import-not-found]

            return psycopg2.connect(database_url)
        except ImportError as exc:
            raise RuntimeError(
                "Neither psycopg nor psycopg2 is installed; install one to run Postgres operations."
            ) from exc


def _set_bounded_timeouts_pg(cur: Any) -> None:
    cur.execute(f"SET LOCAL lock_timeout = '{BATCH_LOCK_TIMEOUT}'")
    cur.execute(f"SET LOCAL statement_timeout = '{BATCH_STATEMENT_TIMEOUT}'")


def _table_exists_pg(cur: Any, table_name: str) -> bool:
    cur.execute("SELECT to_regclass(%s) IS NOT NULL", (f"public.{table_name}",))
    return bool(cur.fetchone()[0])


def _column_exists_pg(cur: Any, table_name: str, column_name: str) -> bool:
    cur.execute(
        """
        SELECT EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = %s AND column_name = %s
        )
        """,
        (table_name, column_name),
    )
    return bool(cur.fetchone()[0])


def verify_target_server_pg(
    cur: Any,
    target: TargetSpec,
    *,
    url_host: str,
    require_writable: bool,
) -> dict[str, Any]:
    """Verify server-side Postgres / Neon identity fail-closed."""
    cur.execute(
        """
        SELECT current_database(),
               current_user,
               pg_is_in_recovery(),
               has_schema_privilege(current_user, 'public', 'CREATE'),
               current_setting('server_version'),
               current_setting('neon.project_id', true),
               current_setting('neon.branch_id', true)
        """
    )
    db_name, db_user, in_recovery, can_create, srv_ver, neon_proj, neon_branch = cur.fetchone()
    info = {
        "target_env": target.target_env,
        "url_host": url_host,
        "database": db_name,
        "user": db_user,
        "in_recovery": bool(in_recovery),
        "can_create_in_public": bool(can_create),
        "server_version": srv_ver,
        "neon_project_id": neon_proj,
        "neon_branch_id": neon_branch,
    }

    if target.expected_database and db_name != target.expected_database:
        raise TargetVerificationError(
            f"ABORT: database mismatch: actual={db_name!r} != expected={target.expected_database!r}"
        )
    if target.expected_neon_project and neon_proj != target.expected_neon_project:
        raise TargetVerificationError(
            f"ABORT: neon.project_id mismatch: actual={neon_proj!r} != expected={target.expected_neon_project!r}"
        )
    if target.expected_neon_branch and neon_branch != target.expected_neon_branch:
        raise TargetVerificationError(
            f"ABORT: neon.branch_id mismatch: actual={neon_branch!r} != expected={target.expected_neon_branch!r}"
        )
    if target.target_env == "staging" and not (neon_proj or neon_branch):
        # Still permit non-Neon staging only if expected_neon_* were not required;
        # when Neon host is used, neon_proj/neon_branch are populated.
        if url_host.endswith(".neon.tech"):
            raise TargetVerificationError(
                "ABORT: staging Neon host did not expose neon.project_id / neon.branch_id"
            )
    if require_writable and in_recovery:
        raise TargetVerificationError("ABORT: target Postgres server is in recovery (read-only)")
    if require_writable and not can_create:
        raise TargetVerificationError(
            f"ABORT: user {db_user!r} lacks CREATE privilege on public schema for lossless journal"
        )
    return info


def classify_state_pg(cur: Any) -> dict[str, Any]:
    """Read-only state classification across all 5 tables + lossless before-image journal."""
    eligible: dict[str, int] = {t: 0 for t in REQUIRED_TABLES}
    skipped_collisions = 0
    journal_active: dict[str, int] = {t: 0 for t in REQUIRED_TABLES}
    journal_rolled_back: dict[str, int] = {t: 0 for t in REQUIRED_TABLES}
    target_present = 0

    if _table_exists_pg(cur, "oem_pack_manifests"):
        cur.execute(
            """
            SELECT COUNT(*) FROM oem_pack_manifests
             WHERE doc_id = %s
               AND (manufacturer IS DISTINCT FROM %s OR series IS DISTINCT FROM %s)
            """,
            (TARGET_DOC_ID, TARGET_MANUFACTURER, TARGET_SERIES),
        )
        eligible["oem_pack_manifests"] = int(cur.fetchone()[0])
        cur.execute(
            "SELECT COUNT(*) FROM oem_pack_manifests WHERE doc_id = %s AND manufacturer = %s AND series = %s",
            (TARGET_DOC_ID, TARGET_MANUFACTURER, TARGET_SERIES),
        )
        target_present += int(cur.fetchone()[0])

    if _table_exists_pg(cur, "oem_pack_items"):
        cur.execute(
            """
            SELECT COUNT(*) FROM oem_pack_items
             WHERE doc_id = %s
               AND (manufacturer IS DISTINCT FROM %s OR series IS DISTINCT FROM %s)
            """,
            (TARGET_DOC_ID, TARGET_MANUFACTURER, TARGET_SERIES),
        )
        eligible["oem_pack_items"] = int(cur.fetchone()[0])
        cur.execute(
            "SELECT COUNT(*) FROM oem_pack_items WHERE doc_id = %s AND manufacturer = %s AND series = %s",
            (TARGET_DOC_ID, TARGET_MANUFACTURER, TARGET_SERIES),
        )
        target_present += int(cur.fetchone()[0])

    if _table_exists_pg(cur, "oem_concept_mappings"):
        cur.execute(
            "SELECT COUNT(*) FROM oem_concept_mappings WHERE doc_id = %s AND series IS DISTINCT FROM %s",
            (TARGET_DOC_ID, TARGET_SERIES),
        )
        eligible["oem_concept_mappings"] = int(cur.fetchone()[0])
        cur.execute(
            "SELECT COUNT(*) FROM oem_concept_mappings WHERE doc_id = %s AND series = %s",
            (TARGET_DOC_ID, TARGET_SERIES),
        )
        target_present += int(cur.fetchone()[0])

    if _table_exists_pg(cur, "fault_codes"):
        cur.execute(
            """
            WITH matching AS (
              SELECT fc.id, fc.tenant_id, fc.code,
                     EXISTS (
                       SELECT 1 FROM fault_codes ex
                        WHERE ex.tenant_id = fc.tenant_id
                          AND ex.code = fc.code
                          AND ex.equipment_model = %s
                          AND ex.id <> fc.id
                     ) AS pre_collision,
                     ROW_NUMBER() OVER (PARTITION BY fc.tenant_id, fc.code ORDER BY fc.id) AS rn
                FROM fault_codes fc
               WHERE lower(coalesce(fc.source_url, '')) LIKE %s
                 AND (
                   lower(btrim(coalesce(fc.manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
                   OR lower(coalesce(fc.equipment_model, '')) LIKE '%%drives%%g%%vg%%4%%'
                 )
                 AND (fc.manufacturer IS DISTINCT FROM %s OR fc.equipment_model IS DISTINCT FROM %s)
            )
            SELECT COUNT(*) FILTER (WHERE NOT pre_collision AND rn = 1) AS actionable,
                   COUNT(*) FILTER (WHERE pre_collision OR rn > 1) AS collisions
              FROM matching
            """,
            (TARGET_SERIES, f"%{TARGET_SOURCE_SUBSTR}%", TARGET_MANUFACTURER, TARGET_SERIES),
        )
        act, col = cur.fetchone()
        eligible["fault_codes"] = int(act or 0)
        skipped_collisions = int(col or 0)
        cur.execute(
            """
            SELECT COUNT(*) FROM fault_codes
             WHERE lower(coalesce(source_url, '')) LIKE %s
               AND manufacturer = %s AND equipment_model = %s
            """,
            (f"%{TARGET_SOURCE_SUBSTR}%", TARGET_MANUFACTURER, TARGET_SERIES),
        )
        target_present += int(cur.fetchone()[0])

    if _table_exists_pg(cur, "knowledge_entries"):
        cur.execute(
            """
            SELECT COUNT(*) FROM knowledge_entries ke
             WHERE ke.is_private = false
               AND lower(coalesce(ke.source_url, '')) LIKE %s
               AND (
                 lower(btrim(coalesce(ke.manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
                 OR lower(coalesce(ke.model_number, '')) LIKE '%%drives%%g%%vg%%4%%'
               )
               AND (ke.manufacturer IS DISTINCT FROM %s OR ke.model_number IS DISTINCT FROM %s)
            """,
            (f"%{TARGET_SOURCE_SUBSTR}%", TARGET_MANUFACTURER, TARGET_SERIES),
        )
        eligible["knowledge_entries"] = int(cur.fetchone()[0])
        cur.execute(
            """
            SELECT COUNT(*) FROM knowledge_entries ke
             WHERE ke.is_private = false
               AND lower(coalesce(ke.source_url, '')) LIKE %s
               AND ke.manufacturer = %s AND ke.model_number = %s
            """,
            (f"%{TARGET_SOURCE_SUBSTR}%", TARGET_MANUFACTURER, TARGET_SERIES),
        )
        target_present += int(cur.fetchone()[0])

    journal_exists = _table_exists_pg(cur, JOURNAL_TABLE)
    if journal_exists:
        cur.execute(
            f"""
            SELECT table_name, status, COUNT(*)
              FROM public.{JOURNAL_TABLE}
             WHERE migration_tag = %s
             GROUP BY 1, 2
            """,
            (MIGRATION_TAG,),
        )
        for tbl, status, cnt in cur.fetchall():
            if tbl in journal_active:
                if status == "applied":
                    journal_active[tbl] = int(cnt)
                elif status == "rolled_back":
                    journal_rolled_back[tbl] = int(cnt)

    eligible_total = sum(eligible.values())
    active_total = sum(journal_active.values())

    if eligible_total > 0 and active_total == 0:
        state = "unapplied"
    elif eligible_total > 0 and active_total > 0:
        state = "partial"
    elif eligible_total == 0 and (active_total > 0 or target_present > 0):
        state = "applied"
    else:
        state = "empty"

    return {
        "state": state,
        "journal_exists": journal_exists,
        "eligible_by_table": eligible,
        "eligible_total": eligible_total,
        "fault_codes_skipped_unique_collisions": skipped_collisions,
        "journal_active_by_table": journal_active,
        "journal_active_total": active_total,
        "journal_rolled_back_by_table": journal_rolled_back,
        "target_rows_present": target_present,
    }


def _row_fingerprints_pg(cur: Any) -> dict[str, Any]:
    """Compute exact per-row identity+value SHA-256 digests across all 5 tables.

    Hashes exact PK + column values (preserving SQL NULL vs empty string vs JSON null
    vs absent keys) for every row in small tables and every public target-manual row
    in `knowledge_entries`, plus an unrelated public control digest to detect any
    collateral damage.
    """
    digests: dict[str, Any] = {}
    row_counts: dict[str, int] = {}

    if _table_exists_pg(cur, "oem_pack_manifests"):
        cur.execute("SELECT doc_id, manufacturer, series FROM oem_pack_manifests ORDER BY doc_id")
        rows = [list(r) for r in cur.fetchall()]
        row_counts["oem_pack_manifests"] = len(rows)
        digests["oem_pack_manifests"] = _sha256_obj(rows)

    if _table_exists_pg(cur, "oem_pack_items"):
        cur.execute(
            "SELECT id, doc_id, manufacturer, series, code, title, pdf_page FROM oem_pack_items ORDER BY id"
        )
        rows = [list(r) for r in cur.fetchall()]
        row_counts["oem_pack_items"] = len(rows)
        digests["oem_pack_items"] = _sha256_obj(rows)

    if _table_exists_pg(cur, "oem_concept_mappings"):
        cur.execute(
            "SELECT id, doc_id, series, item_id, code FROM oem_concept_mappings ORDER BY id"
        )
        rows = [list(r) for r in cur.fetchall()]
        row_counts["oem_concept_mappings"] = len(rows)
        digests["oem_concept_mappings"] = _sha256_obj(rows)

    if _table_exists_pg(cur, "fault_codes"):
        cur.execute(
            """
            SELECT id::text, tenant_id, code, equipment_model, manufacturer, source_url, page_num
              FROM fault_codes
             ORDER BY id
            """
        )
        rows = [list(r) for r in cur.fetchall()]
        row_counts["fault_codes"] = len(rows)
        digests["fault_codes"] = _sha256_obj(rows)

    if _table_exists_pg(cur, "knowledge_entries"):
        cur.execute(
            """
            SELECT ke.id::text, ke.manufacturer, ke.model_number, ke.source_url,
                   (ke.metadata IS NULL) AS metadata_is_null, ke.metadata
              FROM knowledge_entries ke
             WHERE ke.is_private = false
               AND lower(coalesce(ke.source_url, '')) LIKE %s
             ORDER BY ke.id
            """,
            (f"%{TARGET_SOURCE_SUBSTR}%",),
        )
        target_kb_rows = [list(r) for r in cur.fetchall()]
        row_counts["knowledge_entries_target_public"] = len(target_kb_rows)
        digests["knowledge_entries_target_public"] = _sha256_obj(target_kb_rows)

        cur.execute(
            """
            SELECT ke.manufacturer, ke.model_number, COUNT(*)
              FROM knowledge_entries ke
             WHERE ke.is_private = false
               AND lower(coalesce(ke.source_url, '')) NOT LIKE %s
             GROUP BY 1, 2
             ORDER BY 1 NULLS FIRST, 2 NULLS FIRST
            """,
            (f"%{TARGET_SOURCE_SUBSTR}%",),
        )
        unrelated_kb = [list(r) for r in cur.fetchall()]
        row_counts["knowledge_entries_unrelated_public_groups"] = len(unrelated_kb)
        digests["knowledge_entries_unrelated_public_groups"] = _sha256_obj(unrelated_kb)

    return {
        "combined_sha256": _sha256_obj(digests),
        "table_sha256": digests,
        "row_counts": row_counts,
    }


def _snapshot_summary_pg(cur: Any) -> dict[str, Any]:
    """Human-readable summary counts grouped by table + BE1 spot check."""
    snap: dict[str, Any] = {}
    for tbl in REQUIRED_TABLES:
        exists = _table_exists_pg(cur, tbl)
        snap[f"{tbl}_exists"] = exists
        if not exists:
            continue
        if tbl in ("oem_pack_manifests", "oem_pack_items"):
            cur.execute(
                f"SELECT manufacturer, series, COUNT(*) FROM {tbl} WHERE doc_id = %s GROUP BY 1, 2 ORDER BY 1 NULLS FIRST, 2 NULLS FIRST",
                (TARGET_DOC_ID,),
            )
            snap[tbl] = [list(r) for r in cur.fetchall()]
        elif tbl == "oem_concept_mappings":
            cur.execute(
                "SELECT series, COUNT(*) FROM oem_concept_mappings WHERE doc_id = %s GROUP BY 1 ORDER BY 1 NULLS FIRST",
                (TARGET_DOC_ID,),
            )
            snap[tbl] = [list(r) for r in cur.fetchall()]
        elif tbl == "fault_codes":
            cur.execute(
                """
                SELECT manufacturer, equipment_model, COUNT(*)
                  FROM fault_codes
                 WHERE lower(coalesce(source_url, '')) LIKE %s
                 GROUP BY 1, 2 ORDER BY 1 NULLS FIRST, 2 NULLS FIRST
                """,
                (f"%{TARGET_SOURCE_SUBSTR}%",),
            )
            snap[tbl] = [list(r) for r in cur.fetchall()]
            cur.execute(
                """
                SELECT code, manufacturer, equipment_model, page_num
                  FROM fault_codes
                 WHERE upper(code) = 'BE1'
                   AND lower(coalesce(source_url, '')) LIKE %s
                 ORDER BY id
                """,
                (f"%{TARGET_SOURCE_SUBSTR}%",),
            )
            snap["fault_codes_be1"] = [list(r) for r in cur.fetchall()]
        elif tbl == "knowledge_entries":
            cur.execute(
                """
                SELECT manufacturer, model_number, COUNT(*)
                  FROM knowledge_entries
                 WHERE is_private = false
                   AND lower(coalesce(source_url, '')) LIKE %s
                 GROUP BY 1, 2 ORDER BY 1 NULLS FIRST, 2 NULLS FIRST
                """,
                (f"%{TARGET_SOURCE_SUBSTR}%",),
            )
            snap[tbl] = [list(r) for r in cur.fetchall()]
    return snap


def _load_active_journal_pg(cur: Any) -> dict[str, dict[str, dict[str, Any]]]:
    """Read all currently 'applied' journal entries keyed by table_name -> row_pk -> before_row."""
    out: dict[str, dict[str, dict[str, Any]]] = {t: {} for t in REQUIRED_TABLES}
    if not _table_exists_pg(cur, JOURNAL_TABLE):
        return out
    cur.execute(
        f"""
        SELECT table_name, row_pk, before_row
          FROM public.{JOURNAL_TABLE}
         WHERE migration_tag = %s
           AND status = 'applied'
         ORDER BY table_name, row_pk
        """,
        (MIGRATION_TAG,),
    )
    for tbl, pk, before in cur.fetchall():
        if tbl in out:
            out[tbl][str(pk)] = before
    return out


def _verify_rows_match_journal_before_images_pg(
    cur: Any, expected: dict[str, dict[str, dict[str, Any]]]
) -> dict[str, Any]:
    """Prove every row in `expected` matches its saved per-row `before_row` bit-for-bit."""
    mismatches: list[dict[str, Any]] = []
    checked = 0

    if expected["oem_pack_manifests"] and _table_exists_pg(cur, "oem_pack_manifests"):
        pks = list(expected["oem_pack_manifests"].keys())
        cur.execute(
            "SELECT doc_id, manufacturer, series FROM oem_pack_manifests WHERE doc_id = ANY(%s::text[])",
            (pks,),
        )
        found = {str(r[0]): {"manufacturer": r[1], "series": r[2]} for r in cur.fetchall()}
        for pk, exp in expected["oem_pack_manifests"].items():
            checked += 1
            if found.get(pk) != exp:
                mismatches.append(
                    {
                        "table": "oem_pack_manifests",
                        "pk": pk,
                        "expected": exp,
                        "actual": found.get(pk),
                    }
                )

    if expected["oem_pack_items"] and _table_exists_pg(cur, "oem_pack_items"):
        pks = [int(k) for k in expected["oem_pack_items"]]
        cur.execute(
            "SELECT id::text, manufacturer, series FROM oem_pack_items WHERE id = ANY(%s::bigint[])",
            (pks,),
        )
        found = {str(r[0]): {"manufacturer": r[1], "series": r[2]} for r in cur.fetchall()}
        for pk, exp in expected["oem_pack_items"].items():
            checked += 1
            if found.get(pk) != exp:
                mismatches.append(
                    {"table": "oem_pack_items", "pk": pk, "expected": exp, "actual": found.get(pk)}
                )

    if expected["oem_concept_mappings"] and _table_exists_pg(cur, "oem_concept_mappings"):
        pks = [int(k) for k in expected["oem_concept_mappings"]]
        cur.execute(
            "SELECT id::text, series FROM oem_concept_mappings WHERE id = ANY(%s::bigint[])",
            (pks,),
        )
        found = {str(r[0]): {"series": r[1]} for r in cur.fetchall()}
        for pk, exp in expected["oem_concept_mappings"].items():
            checked += 1
            if found.get(pk) != exp:
                mismatches.append(
                    {
                        "table": "oem_concept_mappings",
                        "pk": pk,
                        "expected": exp,
                        "actual": found.get(pk),
                    }
                )

    if expected["fault_codes"] and _table_exists_pg(cur, "fault_codes"):
        pks = list(expected["fault_codes"].keys())
        cur.execute(
            "SELECT id::text, manufacturer, equipment_model FROM fault_codes WHERE id::text = ANY(%s::text[])",
            (pks,),
        )
        found = {str(r[0]): {"manufacturer": r[1], "equipment_model": r[2]} for r in cur.fetchall()}
        for pk, exp in expected["fault_codes"].items():
            checked += 1
            if found.get(pk) != exp:
                mismatches.append(
                    {"table": "fault_codes", "pk": pk, "expected": exp, "actual": found.get(pk)}
                )

    if expected["knowledge_entries"] and _table_exists_pg(cur, "knowledge_entries"):
        pks = list(expected["knowledge_entries"].keys())
        cur.execute(
            """
            SELECT ke.id::text, ke.manufacturer, ke.model_number,
                   (ke.metadata IS NULL) AS metadata_is_null, ke.metadata
              FROM knowledge_entries ke
             WHERE ke.is_private = false
               AND ke.id::text = ANY(%s::text[])
            """,
            (pks,),
        )
        found = {
            str(r[0]): {
                "manufacturer": r[1],
                "model_number": r[2],
                "metadata_is_null": bool(r[3]),
                "metadata": r[4],
            }
            for r in cur.fetchall()
        }
        for pk, exp in expected["knowledge_entries"].items():
            checked += 1
            if found.get(pk) != exp:
                mismatches.append(
                    {
                        "table": "knowledge_entries",
                        "pk": pk,
                        "expected": exp,
                        "actual": found.get(pk),
                    }
                )

    return {
        "ok": len(mismatches) == 0,
        "checked_rows": checked,
        "mismatch_count": len(mismatches),
        "mismatches": mismatches[:10],
    }


def deterministic_be1_lookup_pg(cur: Any) -> dict[str, Any]:
    """Zero-LLM deterministic Magnetek + BE1 retrieval check mirroring MIRA's BM25 & fault_codes queries."""
    out: dict[str, Any] = {
        "fault_codes_magnetek_be1": [],
        "knowledge_entries_magnetek_be1_bm25": [],
    }
    if _table_exists_pg(cur, "fault_codes"):
        cur.execute(
            """
            SELECT code, manufacturer, equipment_model, page_num, left(description, 120)
              FROM fault_codes
             WHERE upper(code) = 'BE1'
               AND lower(coalesce(manufacturer, '')) = 'magnetek'
             ORDER BY id
             LIMIT 5
            """
        )
        out["fault_codes_magnetek_be1"] = [list(r) for r in cur.fetchall()]

    if (
        _table_exists_pg(cur, "knowledge_entries")
        and _column_exists_pg(cur, "knowledge_entries", "content_tsv")
        and _column_exists_pg(cur, "knowledge_entries", "verified")
    ):
        cur.execute(
            """
            SELECT ke.id::text, ke.manufacturer, ke.model_number, ke.source_page,
                   ke.metadata->>'title' AS title,
                   round(ts_rank_cd(ke.content_tsv, plainto_tsquery('english', 'BE1'))::numeric, 4)::float AS rank,
                   left(ke.content, 160)
              FROM knowledge_entries ke
             WHERE ke.is_private = false
               AND ke.verified = true
               AND lower(coalesce(ke.manufacturer, '')) = 'magnetek'
               AND ke.content_tsv @@ plainto_tsquery('english', 'BE1')
             ORDER BY rank DESC, ke.id
             LIMIT 5
            """
        )
        out["knowledge_entries_magnetek_be1_bm25"] = [list(r) for r in cur.fetchall()]
    return out


def _write_exclusive_json(path: Path, payload: dict[str, Any]) -> tuple[bytes, str]:
    """Atomically write + link a new JSON file (never overwrites existing files; no half-written file on crash)."""
    encoded = json.dumps(payload, indent=2, sort_keys=True, default=str).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(str(path)):
        raise TargetVerificationError(
            f"ABORT: refusing to overwrite existing backup file {str(path)!r}"
        )
    tmp_path = path.parent / f".{path.name}.tmp.{os.getpid()}.{time.time_ns()}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    fd = os.open(str(tmp_path), flags, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(encoded)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.link(str(tmp_path), str(path))
        except FileExistsError as exc:
            raise TargetVerificationError(
                f"ABORT: refusing to overwrite existing backup file {str(path)!r}"
            ) from exc
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
    try:
        dir_fd = os.open(str(path.parent), os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except OSError:
        pass
    written_sha256 = sha256_file(path)
    expected_sha256 = hashlib.sha256(encoded).hexdigest()
    if written_sha256 != expected_sha256:
        raise RuntimeError(f"Backup SHA-256 verification failed for {path}")
    return encoded, written_sha256


_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")


def _compute_backup_integrity_sha256(payload: dict[str, Any]) -> str:
    """Compute canonical manifest digest binding schema, capture_state, target, row counts, and data/journal digests."""
    envelope = {
        "schema": payload.get("schema"),
        "migration_tag": payload.get("migration_tag"),
        "capture_state": payload.get("capture_state"),
        "target": payload.get("target"),
        "row_counts": payload.get("row_counts"),
        "rows_sha256": payload.get("rows_sha256"),
        "journal_before_images_sha256": payload.get("journal_before_images_sha256"),
    }
    return _sha256_obj(envelope)


def _validate_journal_map_structure(
    journal_rows: Any, *, backup_path: Path
) -> dict[str, dict[str, dict[str, Any]]]:
    if not isinstance(journal_rows, dict) or not all(
        tbl in journal_rows and isinstance(journal_rows[tbl], dict) for tbl in REQUIRED_TABLES
    ):
        raise TargetVerificationError(
            f"ABORT: backup {str(backup_path)!r} has invalid or incomplete active_journal_before_images"
        )
    if set(journal_rows.keys()) != set(REQUIRED_TABLES):
        raise TargetVerificationError(
            f"ABORT: backup {str(backup_path)!r} has unexpected tables in active_journal_before_images"
        )
    total_entries = 0
    for tbl in REQUIRED_TABLES:
        for pk, before_row in journal_rows[tbl].items():
            if not isinstance(pk, str) or not pk or not isinstance(before_row, dict):
                raise TargetVerificationError(
                    f"ABORT: backup {str(backup_path)!r} has malformed journal before-image entry in {tbl!r}"
                )
            total_entries += 1
    if total_entries == 0:
        raise TargetVerificationError(
            f"ABORT: partial_resume backup {str(backup_path)!r} contains zero active journal before-images"
        )
    return journal_rows


def verify_existing_backup_file(
    backup_path: Path,
    *,
    target_info: dict[str, Any],
    live_journal: dict[str, dict[str, dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Verify integrity, schema, rows_sha256, partial-recovery journal & digest, manifest digest, and target match without modifying the file."""
    try:
        raw_bytes = backup_path.read_bytes()
        payload = json.loads(raw_bytes.decode("utf-8"))
    except Exception as exc:
        raise TargetVerificationError(
            f"ABORT: existing backup file {str(backup_path)!r} is unreadable or corrupt JSON: {exc}"
        ) from exc

    if not isinstance(payload, dict):
        raise TargetVerificationError(
            f"ABORT: existing backup file {str(backup_path)!r} must contain a JSON object"
        )
    if payload.get("schema") != "factorylm.be1-relabel-backup/1":
        raise TargetVerificationError(
            f"ABORT: backup schema mismatch in {str(backup_path)!r}: {payload.get('schema')!r}"
        )
    if payload.get("migration_tag") != MIGRATION_TAG:
        raise TargetVerificationError(
            f"ABORT: backup migration_tag mismatch in {str(backup_path)!r}: {payload.get('migration_tag')!r}"
        )
    capture_state = payload.get("capture_state")
    if capture_state not in ("unapplied", "partial_resume"):
        raise TargetVerificationError(
            f"ABORT: invalid backup capture_state in {str(backup_path)!r}: {capture_state!r}"
        )

    rows = payload.get("rows")
    if not isinstance(rows, dict) or not all(
        tbl in rows and isinstance(rows[tbl], list) for tbl in REQUIRED_TABLES
    ):
        raise TargetVerificationError(
            f"ABORT: backup {str(backup_path)!r} is missing required table row arrays"
        )

    recomputed_rows_sha256 = _sha256_obj(rows)
    stored_rows_sha256 = payload.get("rows_sha256")
    if (
        not isinstance(stored_rows_sha256, str)
        or not _SHA256_HEX_RE.match(stored_rows_sha256)
        or stored_rows_sha256 != recomputed_rows_sha256
    ):
        raise TargetVerificationError(
            f"ABORT: backup integrity failure in {str(backup_path)!r}: "
            f"stored rows_sha256={stored_rows_sha256!r} != computed {recomputed_rows_sha256!r}"
        )

    verified_journal_sha256: str | None = None
    if capture_state == "partial_resume":
        if "active_journal_before_images" not in payload:
            raise TargetVerificationError(
                f"ABORT: partial_resume backup {str(backup_path)!r} is missing required active_journal_before_images"
            )
        journal_rows = _validate_journal_map_structure(
            payload.get("active_journal_before_images"), backup_path=backup_path
        )
        stored_j_sha = payload.get("journal_before_images_sha256")
        if not isinstance(stored_j_sha, str) or not _SHA256_HEX_RE.match(stored_j_sha):
            raise TargetVerificationError(
                f"ABORT: partial_resume backup {str(backup_path)!r} is missing valid journal_before_images_sha256"
            )
        recomputed_j_sha = _sha256_obj(journal_rows)
        if stored_j_sha != recomputed_j_sha:
            raise TargetVerificationError(
                f"ABORT: backup integrity failure in {str(backup_path)!r}: "
                f"stored journal_before_images_sha256={stored_j_sha!r} != computed {recomputed_j_sha!r}"
            )
        verified_journal_sha256 = recomputed_j_sha

        if live_journal is not None:
            live_total = sum(len(live_journal.get(tbl, {})) for tbl in REQUIRED_TABLES)
            if live_total == 0:
                raise TargetVerificationError(
                    f"ABORT: live DB has zero active journal before-images while resuming with partial_resume backup {str(backup_path)!r}"
                )
            for tbl in REQUIRED_TABLES:
                live_tbl = live_journal.get(tbl, {})
                for pk, expected_before in journal_rows[tbl].items():
                    if pk not in live_tbl or live_tbl[pk] != expected_before:
                        raise TargetVerificationError(
                            f"ABORT: partial_resume backup journal mismatch in {str(backup_path)!r} "
                            f"for {tbl}.{pk} against live migration_relabel_before_images"
                        )
    else:
        if (
            "active_journal_before_images" in payload
            or payload.get("journal_before_images_sha256") is not None
        ):
            raise TargetVerificationError(
                f"ABORT: unapplied backup {str(backup_path)!r} must not carry partial_resume journal metadata"
            )

    actual_counts = {tbl: len(rows[tbl]) for tbl in REQUIRED_TABLES}
    if payload.get("row_counts") != actual_counts:
        raise TargetVerificationError(
            f"ABORT: backup row_counts mismatch in {str(backup_path)!r}: "
            f"stored={payload.get('row_counts')!r} != actual={actual_counts!r}"
        )

    bk_target = payload.get("target")
    if not isinstance(bk_target, dict):
        raise TargetVerificationError(
            f"ABORT: backup {str(backup_path)!r} is missing target metadata"
        )
    for key in ("url_host", "database", "neon_project_id", "neon_branch_id"):
        if bk_target.get(key) != target_info.get(key):
            raise TargetVerificationError(
                f"ABORT: backup target mismatch on {key!r} in {str(backup_path)!r}: "
                f"backup={bk_target.get(key)!r} != current={target_info.get(key)!r}"
            )

    stored_manifest_sha = payload.get("backup_integrity_sha256")
    recomputed_manifest_sha = _compute_backup_integrity_sha256(payload)
    if (
        not isinstance(stored_manifest_sha, str)
        or not _SHA256_HEX_RE.match(stored_manifest_sha)
        or stored_manifest_sha != recomputed_manifest_sha
    ):
        raise TargetVerificationError(
            f"ABORT: backup integrity failure in {str(backup_path)!r}: "
            f"stored backup_integrity_sha256={stored_manifest_sha!r} != computed {recomputed_manifest_sha!r}"
        )

    return {
        "status": "preserved_existing_verified",
        "written": False,
        "preserved_existing": True,
        "capture_state": capture_state,
        "path": str(backup_path),
        "bytes": len(raw_bytes),
        "file_sha256": hashlib.sha256(raw_bytes).hexdigest(),
        "rows_sha256": recomputed_rows_sha256,
        "journal_before_images_sha256": verified_journal_sha256,
        "backup_integrity_sha256": recomputed_manifest_sha,
        "row_counts": actual_counts,
    }


def export_verified_backup_pg(
    cur: Any,
    backup_path: Path,
    *,
    target_info: dict[str, Any],
    capture_state: str = "unapplied",
) -> dict[str, Any]:
    """Write a canonical row-by-row pre-mutation JSON backup via O_CREAT|O_EXCL and verify SHA-256."""
    rows: dict[str, list[dict[str, Any]]] = {t: [] for t in REQUIRED_TABLES}

    if _table_exists_pg(cur, "oem_pack_manifests"):
        cur.execute(
            "SELECT doc_id, manufacturer, series FROM oem_pack_manifests WHERE doc_id = %s ORDER BY doc_id",
            (TARGET_DOC_ID,),
        )
        rows["oem_pack_manifests"] = [
            {"doc_id": r[0], "manufacturer": r[1], "series": r[2]} for r in cur.fetchall()
        ]

    if _table_exists_pg(cur, "oem_pack_items"):
        cur.execute(
            "SELECT id, doc_id, manufacturer, series, code FROM oem_pack_items WHERE doc_id = %s ORDER BY id",
            (TARGET_DOC_ID,),
        )
        rows["oem_pack_items"] = [
            {"id": r[0], "doc_id": r[1], "manufacturer": r[2], "series": r[3], "code": r[4]}
            for r in cur.fetchall()
        ]

    if _table_exists_pg(cur, "oem_concept_mappings"):
        cur.execute(
            "SELECT id, doc_id, series, item_id, code FROM oem_concept_mappings WHERE doc_id = %s ORDER BY id",
            (TARGET_DOC_ID,),
        )
        rows["oem_concept_mappings"] = [
            {"id": r[0], "doc_id": r[1], "series": r[2], "item_id": r[3], "code": r[4]}
            for r in cur.fetchall()
        ]

    if _table_exists_pg(cur, "fault_codes"):
        cur.execute(
            """
            SELECT id::text, tenant_id, code, manufacturer, equipment_model, source_url, page_num
              FROM fault_codes
             WHERE lower(coalesce(source_url, '')) LIKE %s
             ORDER BY id
            """,
            (f"%{TARGET_SOURCE_SUBSTR}%",),
        )
        rows["fault_codes"] = [
            {
                "id": r[0],
                "tenant_id": r[1],
                "code": r[2],
                "manufacturer": r[3],
                "equipment_model": r[4],
                "source_url": r[5],
                "page_num": r[6],
            }
            for r in cur.fetchall()
        ]

    if _table_exists_pg(cur, "knowledge_entries"):
        cur.execute(
            """
            SELECT ke.id::text, ke.manufacturer, ke.model_number, ke.source_url,
                   (ke.metadata IS NULL) AS metadata_is_null, ke.metadata
              FROM knowledge_entries ke
             WHERE ke.is_private = false
               AND lower(coalesce(ke.source_url, '')) LIKE %s
             ORDER BY ke.id
            """,
            (f"%{TARGET_SOURCE_SUBSTR}%",),
        )
        rows["knowledge_entries"] = [
            {
                "id": r[0],
                "manufacturer": r[1],
                "model_number": r[2],
                "source_url": r[3],
                "metadata_is_null": bool(r[4]),
                "metadata": r[5],
            }
            for r in cur.fetchall()
        ]

    payload: dict[str, Any] = {
        "schema": "factorylm.be1-relabel-backup/1",
        "migration_tag": MIGRATION_TAG,
        "capture_state": capture_state,
        "captured_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "target": target_info,
        "row_counts": {k: len(v) for k, v in rows.items()},
        "rows_sha256": _sha256_obj(rows),
        "journal_before_images_sha256": None,
        "rows": rows,
    }
    live_journal: dict[str, dict[str, dict[str, Any]]] | None = None
    if capture_state == "partial_resume":
        journal_rows = _load_active_journal_pg(cur)
        if sum(len(v) for v in journal_rows.values()) == 0:
            raise TargetVerificationError(
                "ABORT: cannot create partial_resume backup without active journal before-images "
                f"in public.{JOURNAL_TABLE}"
            )
        payload["active_journal_before_images"] = journal_rows
        payload["journal_before_images_sha256"] = _sha256_obj(journal_rows)
        live_journal = journal_rows

    payload["backup_integrity_sha256"] = _compute_backup_integrity_sha256(payload)

    encoded, written_sha256 = _write_exclusive_json(backup_path, payload)
    verified = verify_existing_backup_file(
        backup_path, target_info=target_info, live_journal=live_journal
    )
    if verified["file_sha256"] != written_sha256:
        raise RuntimeError(f"Post-write backup verification mismatch for {backup_path}")
    return {
        "status": "created_verified",
        "written": True,
        "preserved_existing": False,
        "capture_state": capture_state,
        "path": str(backup_path),
        "bytes": len(encoded),
        "file_sha256": written_sha256,
        "rows_sha256": payload["rows_sha256"],
        "journal_before_images_sha256": payload["journal_before_images_sha256"],
        "backup_integrity_sha256": payload["backup_integrity_sha256"],
        "row_counts": payload["row_counts"],
    }


def handle_apply_backup_pg(
    cur: Any,
    backup_path: Path,
    *,
    initial_state_name: str,
    target_info: dict[str, Any],
) -> dict[str, Any]:
    """Never overwrite an existing backup; enforce integrity on resume/no-op and O_EXCL on initial apply."""
    exists = os.path.lexists(str(backup_path))
    if initial_state_name == "unapplied":
        if exists:
            raise TargetVerificationError(
                f"ABORT: backup file {str(backup_path)!r} already exists before initial apply; "
                "refusing to overwrite existing backup — pass a fresh --backup-file path."
            )
        return export_verified_backup_pg(
            cur, backup_path, target_info=target_info, capture_state="unapplied"
        )

    if initial_state_name == "partial":
        if exists:
            return verify_existing_backup_file(
                backup_path,
                target_info=target_info,
                live_journal=_load_active_journal_pg(cur),
            )
        return export_verified_backup_pg(
            cur, backup_path, target_info=target_info, capture_state="partial_resume"
        )

    # initial_state_name in ("applied", "empty"): no-op MUST NEVER overwrite or create a fake pre-apply backup
    if exists:
        return verify_existing_backup_file(backup_path, target_info=target_info)
    return {
        "status": "skipped_noop_no_mutation",
        "written": False,
        "preserved_existing": False,
        "capture_state": initial_state_name,
        "path": str(backup_path),
    }


def _select_kb_forward_ids_pg(cur: Any) -> list[str]:
    if not _table_exists_pg(cur, "knowledge_entries"):
        return []
    _set_bounded_timeouts_pg(cur)
    cur.execute(
        _PG_KB_SELECT_FORWARD_IDS,
        (f"%{TARGET_SOURCE_SUBSTR}%", TARGET_MANUFACTURER, TARGET_SERIES),
    )
    return [str(row[0]) for row in cur.fetchall()]


def _select_kb_rollback_pks_pg(cur: Any) -> list[str]:
    if not (_table_exists_pg(cur, "knowledge_entries") and _table_exists_pg(cur, JOURNAL_TABLE)):
        return []
    _set_bounded_timeouts_pg(cur)
    cur.execute(_PG_KB_SELECT_ROLLBACK_PKS, (MIGRATION_TAG,))
    return [str(row[0]) for row in cur.fetchall()]


def _run_kb_batches_pg(
    cur: Any,
    keys: Sequence[Any],
    *,
    batch_size: int,
    direction: str,
    per_batch_commit_conn: Any | None = None,
    fail_after_batches: int | None = None,
) -> dict[str, Any]:
    """Execute bounded-timeout `knowledge_entries` batches (forward or journal rollback)."""
    t_total_start = time.monotonic()
    batches_run = 0
    rows_updated = 0
    max_batch_s = 0.0

    for batch_keys in _iter_batches(keys, batch_size):
        t0 = time.monotonic()
        normalized_keys = [str(k) for k in batch_keys]
        _set_bounded_timeouts_pg(cur)
        if direction == "forward":
            cur.execute(
                _PG_KB_UPDATE_FORWARD_BATCH,
                (
                    normalized_keys,
                    f"%{TARGET_SOURCE_SUBSTR}%",
                    TARGET_MANUFACTURER,
                    TARGET_SERIES,
                    MIGRATION_TAG,
                    TARGET_MANUFACTURER,
                    TARGET_SERIES,
                    TARGET_KB_TITLE,
                ),
            )
        elif direction == "rollback":
            cur.execute(
                _PG_KB_UPDATE_ROLLBACK_BATCH,
                (MIGRATION_TAG, normalized_keys, MIGRATION_TAG),
            )
        else:
            raise ValueError(f"Unknown direction: {direction}")
        rows_updated += max(0, int(cur.rowcount or 0))
        if per_batch_commit_conn is not None:
            per_batch_commit_conn.commit()
        elapsed = time.monotonic() - t0
        if elapsed > max_batch_s:
            max_batch_s = elapsed
        batches_run += 1

        if fail_after_batches is not None and batches_run >= fail_after_batches:
            raise RuntimeError(
                f"Injected interruption after KB batch {batches_run} ({rows_updated} rows committed)"
            )

    return {
        "candidate_keys": len(keys),
        "batch_size": batch_size,
        "batches_run": batches_run,
        "rows_updated": rows_updated,
        "max_batch_seconds": round(max_batch_s, 3),
        "total_seconds": round(time.monotonic() - t_total_start, 3),
    }


def _rehearse_forward_and_rollback_tx(
    cur: Any,
    *,
    forward_small_sql: str,
    rollback_small_sql: str,
    batch_size: int,
) -> dict[str, Any]:
    """State-aware transactional rehearsal (caller MUST unconditionally ROLLBACK)."""
    initial_state = classify_state_pg(cur)
    pre_summary = _snapshot_summary_pg(cur)
    pre_fp = _row_fingerprints_pg(cur)
    be1_before = deterministic_be1_lookup_pg(cur)

    # Forward pass 1 (completes unapplied OR resumes partial OR no-ops on applied/empty)
    _set_bounded_timeouts_pg(cur)
    cur.execute(forward_small_sql)
    fwd1_kb_ids = _select_kb_forward_ids_pg(cur)
    fwd1_kb_stats = _run_kb_batches_pg(cur, fwd1_kb_ids, batch_size=batch_size, direction="forward")
    post_fwd1_state = classify_state_pg(cur)
    post_fwd1_summary = _snapshot_summary_pg(cur)
    post_fwd1_fp = _row_fingerprints_pg(cur)
    be1_after_forward = deterministic_be1_lookup_pg(cur)

    # Forward pass 2 (strict idempotency check)
    _set_bounded_timeouts_pg(cur)
    cur.execute(forward_small_sql)
    fwd2_kb_ids = _select_kb_forward_ids_pg(cur)
    fwd2_kb_stats = _run_kb_batches_pg(cur, fwd2_kb_ids, batch_size=batch_size, direction="forward")
    post_fwd2_fp = _row_fingerprints_pg(cur)

    # Snapshot all active journal before-images right before rehearsing rollback
    active_before_images = _load_active_journal_pg(cur)

    # Selective rollback rehearsal (restores ALL journaled rows to exact saved before_row)
    _set_bounded_timeouts_pg(cur)
    cur.execute(rollback_small_sql)
    rb_kb_pks = _select_kb_rollback_pks_pg(cur)
    rb_kb_stats = _run_kb_batches_pg(cur, rb_kb_pks, batch_size=batch_size, direction="rollback")
    post_rb_state = classify_state_pg(cur)
    post_rb_fp = _row_fingerprints_pg(cur)
    be1_after_rollback = deterministic_be1_lookup_pg(cur)
    before_image_match = _verify_rows_match_journal_before_images_pg(cur, active_before_images)

    # Rollback pass 2 idempotency check
    _set_bounded_timeouts_pg(cur)
    cur.execute(rollback_small_sql)
    rb2_kb_pks = _select_kb_rollback_pks_pg(cur)
    rb2_kb_stats = _run_kb_batches_pg(cur, rb2_kb_pks, batch_size=batch_size, direction="rollback")

    # State-aware invariant evaluation
    remaining_after_forward = post_fwd1_state["eligible_total"]
    forward_converged = remaining_after_forward == 0
    forward_idempotent = (
        post_fwd1_fp["combined_sha256"] == post_fwd2_fp["combined_sha256"]
        and fwd2_kb_stats["rows_updated"] == 0
    )
    unrelated_untouched_forward = pre_fp["table_sha256"].get(
        "knowledge_entries_unrelated_public_groups"
    ) == post_fwd1_fp["table_sha256"].get("knowledge_entries_unrelated_public_groups")
    unrelated_untouched_rollback = pre_fp["table_sha256"].get(
        "knowledge_entries_unrelated_public_groups"
    ) == post_rb_fp["table_sha256"].get("knowledge_entries_unrelated_public_groups")
    rollback_cleared_journal = post_rb_state["journal_active_total"] == 0
    rollback_idempotent = rb2_kb_stats["rows_updated"] == 0 and len(rb2_kb_pks) == 0

    # State-specific contracts:
    # - unapplied: pre IS the original state, so post_rb_fp MUST equal pre_fp bit-for-bit!
    # - partial  : pre is half-migrated; rollback MUST match every saved before_row bit-for-bit
    #              and clear all active journal rows (NOT revert to the half-migrated partial state!).
    # - applied  : forward pass MUST be a 0-row no-op (post_fwd1_fp == pre_fp), AND rollback
    #              rehearsal MUST match every saved before_row bit-for-bit!
    # - empty    : forward & rollback are 0-row no-ops, pre_fp == post_fwd1_fp == post_rb_fp.
    state_name = initial_state["state"]
    if state_name == "unapplied":
        rollback_contract_ok = (
            post_rb_fp["combined_sha256"] == pre_fp["combined_sha256"]
            and before_image_match["ok"]
            and rollback_cleared_journal
            and rollback_idempotent
        )
        forward_noop = False
    elif state_name == "partial":
        rollback_contract_ok = (
            before_image_match["ok"]
            and rollback_cleared_journal
            and rollback_idempotent
            and unrelated_untouched_rollback
        )
        forward_noop = False
    elif state_name == "applied":
        forward_noop = (
            post_fwd1_fp["combined_sha256"] == pre_fp["combined_sha256"]
            and fwd1_kb_stats["rows_updated"] == 0
        )
        rollback_contract_ok = (
            forward_noop
            and before_image_match["ok"]
            and rollback_cleared_journal
            and rollback_idempotent
            and unrelated_untouched_rollback
        )
    else:  # empty
        forward_noop = (
            post_fwd1_fp["combined_sha256"] == pre_fp["combined_sha256"]
            and fwd1_kb_stats["rows_updated"] == 0
        )
        rollback_contract_ok = (
            forward_noop
            and post_rb_fp["combined_sha256"] == pre_fp["combined_sha256"]
            and rollback_cleared_journal
            and rollback_idempotent
        )

    invariants_ok = (
        forward_converged
        and forward_idempotent
        and unrelated_untouched_forward
        and rollback_contract_ok
    )

    return {
        "initial_state": initial_state,
        "post_forward_state": post_fwd1_state,
        "post_rollback_state": post_rb_state,
        "pre_summary": pre_summary,
        "post_forward_summary": post_fwd1_summary,
        "fingerprints": {
            "pre_sha256": pre_fp["combined_sha256"],
            "post_forward_sha256": post_fwd1_fp["combined_sha256"],
            "post_forward_second_sha256": post_fwd2_fp["combined_sha256"],
            "post_rollback_sha256": post_rb_fp["combined_sha256"],
            "row_counts": pre_fp["row_counts"],
        },
        "deterministic_be1_lookup": {
            "before": be1_before,
            "after_forward": be1_after_forward,
            "after_rollback": be1_after_rollback,
        },
        "kb_batches": {
            "forward_pass_1": fwd1_kb_stats,
            "forward_pass_2_idempotency": fwd2_kb_stats,
            "rollback_verification": rb_kb_stats,
            "rollback_pass_2_idempotency": rb2_kb_stats,
        },
        "invariants": {
            "ok": invariants_ok,
            "state_contract": state_name,
            "forward_converged_zero_remaining": forward_converged,
            "forward_idempotent": forward_idempotent,
            "forward_noop": forward_noop,
            "unrelated_untouched_forward": unrelated_untouched_forward,
            "unrelated_untouched_rollback": unrelated_untouched_rollback,
            "rollback_cleared_journal": rollback_cleared_journal,
            "rollback_idempotent": rollback_idempotent,
            "rollback_before_images_exact": before_image_match,
            "rollback_matches_pre": post_rb_fp["combined_sha256"] == pre_fp["combined_sha256"],
            "rollback_contract_ok": rollback_contract_ok,
        },
    }


def _rehearse_rollback_only_tx(
    cur: Any, *, rollback_small_sql: str, batch_size: int
) -> dict[str, Any]:
    """Transactional selective rollback rehearsal (caller MUST unconditionally ROLLBACK)."""
    initial_state = classify_state_pg(cur)
    pre_fp = _row_fingerprints_pg(cur)
    active_before_images = _load_active_journal_pg(cur)

    _set_bounded_timeouts_pg(cur)
    cur.execute(rollback_small_sql)
    rb1_pks = _select_kb_rollback_pks_pg(cur)
    rb1_stats = _run_kb_batches_pg(cur, rb1_pks, batch_size=batch_size, direction="rollback")
    post_rb1_state = classify_state_pg(cur)
    post_rb1_fp = _row_fingerprints_pg(cur)
    before_image_match = _verify_rows_match_journal_before_images_pg(cur, active_before_images)

    # Pass 2 idempotency
    _set_bounded_timeouts_pg(cur)
    cur.execute(rollback_small_sql)
    rb2_pks = _select_kb_rollback_pks_pg(cur)
    rb2_stats = _run_kb_batches_pg(cur, rb2_pks, batch_size=batch_size, direction="rollback")
    post_rb2_fp = _row_fingerprints_pg(cur)

    unrelated_untouched = pre_fp["table_sha256"].get(
        "knowledge_entries_unrelated_public_groups"
    ) == post_rb1_fp["table_sha256"].get("knowledge_entries_unrelated_public_groups")
    cleared = post_rb1_state["journal_active_total"] == 0
    idempotent = (
        post_rb1_fp["combined_sha256"] == post_rb2_fp["combined_sha256"]
        and rb2_stats["rows_updated"] == 0
        and len(rb2_pks) == 0
    )
    ok = before_image_match["ok"] and cleared and idempotent and unrelated_untouched

    return {
        "initial_state": initial_state,
        "post_rollback_state": post_rb1_state,
        "kb_batches": {"rollback_pass_1": rb1_stats, "rollback_pass_2_idempotency": rb2_stats},
        "invariants": {
            "ok": ok,
            "rollback_cleared_journal": cleared,
            "rollback_idempotent": idempotent,
            "unrelated_untouched": unrelated_untouched,
            "rollback_before_images_exact": before_image_match,
        },
    }


def run_postgres_operation(
    database_url: str,
    *,
    mode: str,
    target: TargetSpec,
    batch_size: int = DEFAULT_BATCH_SIZE,
    backup_file: Path | None = None,
    connect_fn: Any | None = None,
    fail_after_kb_batches: int | None = None,
) -> dict[str, Any]:
    """Execute fail-closed Postgres inspect, dry-run, rollback-dry-run, apply, or rollback."""
    if mode not in ("inspect", "dry_run", "rollback_dry_run", "apply", "rollback"):
        raise ValueError(f"Unsupported mode: {mode!r}")
    if not (MIN_BATCH_SIZE <= batch_size <= MAX_BATCH_SIZE):
        raise ValueError(
            f"batch_size must be between {MIN_BATCH_SIZE} and {MAX_BATCH_SIZE}, got {batch_size}"
        )

    url_host = validate_target_url_pre_connect(database_url, target)
    if mode == "apply" and target.target_env == "staging" and backup_file is None:
        raise TargetVerificationError(
            "ABORT: --apply on --target-env staging requires --backup-file <path> for verified pre-mutation backup"
        )

    connector = connect_fn or _connect_postgres
    forward_small_sql = _extract_small_tables_sql(FORWARD_SQL_PATH.read_text(encoding="utf-8"))
    rollback_small_sql = _extract_small_tables_sql(ROLLBACK_SQL_PATH.read_text(encoding="utf-8"))

    if mode == "inspect":
        with connector(database_url) as conn:
            conn.autocommit = True
            with conn.cursor() as cur:
                target_info = verify_target_server_pg(
                    cur, target, url_host=url_host, require_writable=False
                )
                state = classify_state_pg(cur)
                summary = _snapshot_summary_pg(cur)
                be1 = deterministic_be1_lookup_pg(cur)
        return {
            "mode": "inspect",
            "committed": False,
            "target": target_info,
            "state": state,
            "summary": summary,
            "deterministic_be1_lookup": be1,
        }

    if mode == "rollback_dry_run":
        with connector(database_url) as conn:
            conn.autocommit = False
            try:
                with conn.cursor() as cur:
                    target_info = verify_target_server_pg(
                        cur, target, url_host=url_host, require_writable=False
                    )
                    rehearsal = _rehearse_rollback_only_tx(
                        cur, rollback_small_sql=rollback_small_sql, batch_size=batch_size
                    )
            finally:
                conn.rollback()
        if not rehearsal["invariants"]["ok"]:
            raise RuntimeError(
                f"Rollback dry-run invariant failed: {json.dumps(rehearsal['invariants'], sort_keys=True)}"
            )
        return {
            "mode": "rollback_dry_run_rolled_back",
            "committed": False,
            "batch_size": batch_size,
            "lock_timeout": BATCH_LOCK_TIMEOUT,
            "statement_timeout_per_batch": BATCH_STATEMENT_TIMEOUT,
            "target": target_info,
            **rehearsal,
        }

    if mode == "rollback":
        # Step 1: Transactional rollback dry-run FIRST (unconditional ROLLBACK)
        with connector(database_url) as conn:
            conn.autocommit = False
            try:
                with conn.cursor() as cur:
                    target_info = verify_target_server_pg(
                        cur, target, url_host=url_host, require_writable=True
                    )
                    rehearsal = _rehearse_rollback_only_tx(
                        cur, rollback_small_sql=rollback_small_sql, batch_size=batch_size
                    )
            finally:
                conn.rollback()
        if not rehearsal["invariants"]["ok"]:
            raise RuntimeError(
                f"Rollback dry-run invariant failed before live rollback: {json.dumps(rehearsal['invariants'], sort_keys=True)}"
            )

        # Step 2: Live batched selective rollback + postcondition assertions
        with connector(database_url) as conn:
            conn.autocommit = False
            try:
                with conn.cursor() as cur:
                    expected_before_images = _load_active_journal_pg(cur)
                    rb_kb_pks = _select_kb_rollback_pks_pg(cur)
                    rb_kb_stats = _run_kb_batches_pg(
                        cur,
                        rb_kb_pks,
                        batch_size=batch_size,
                        direction="rollback",
                        per_batch_commit_conn=conn,
                    )
                    _set_bounded_timeouts_pg(cur)
                    cur.execute(rollback_small_sql)
                conn.commit()

                with conn.cursor() as cur:
                    post_state = classify_state_pg(cur)
                    restored_check = _verify_rows_match_journal_before_images_pg(
                        cur, expected_before_images
                    )
                    post_summary = _snapshot_summary_pg(cur)
                conn.commit()
            except Exception as exc:
                conn.rollback()
                with conn.cursor() as cur:
                    partial_state = classify_state_pg(cur)
                raise PartialMigrationError(
                    f"Live rollback interrupted: {exc}",
                    {
                        "mode": "rollback_partial_failure",
                        "committed_complete": False,
                        "error": str(exc),
                        "current_state": partial_state,
                        "action": "Re-run with --rollback --i-understand-live-mutation to complete selective rollback.",
                    },
                ) from exc

        if post_state["journal_active_total"] != 0 or not restored_check["ok"]:
            raise PartialMigrationError(
                "Rollback postcondition failed: active journal rows remain or restored values mismatch",
                {
                    "mode": "rollback_postcondition_failed",
                    "committed_complete": False,
                    "post_state": post_state,
                    "restored_check": restored_check,
                },
            )

        return {
            "mode": "rolled_back",
            "committed": True,
            "postconditions_verified": True,
            "batch_size": batch_size,
            "target": target_info,
            "dry_run": rehearsal,
            "live_kb_rollback_batches": rb_kb_stats,
            "post_state": post_state,
            "restored_before_images_exact": restored_check,
            "post_summary": post_summary,
        }

    # mode in ("dry_run", "apply")
    # Step 1: ALWAYS run full state-aware transactional rehearsal with unconditional ROLLBACK.
    with connector(database_url) as conn:
        conn.autocommit = False
        try:
            with conn.cursor() as cur:
                target_info = verify_target_server_pg(
                    cur, target, url_host=url_host, require_writable=(mode == "apply")
                )
                rehearsal = _rehearse_forward_and_rollback_tx(
                    cur,
                    forward_small_sql=forward_small_sql,
                    rollback_small_sql=rollback_small_sql,
                    batch_size=batch_size,
                )
        finally:
            conn.rollback()

    if not rehearsal["invariants"]["ok"]:
        raise RuntimeError(
            f"Dry-run invariant failed: {json.dumps(rehearsal['invariants'], sort_keys=True)}"
        )

    if mode == "dry_run":
        return {
            "mode": "dry_run_rolled_back",
            "committed": False,
            "batch_size": batch_size,
            "lock_timeout": BATCH_LOCK_TIMEOUT,
            "statement_timeout_per_batch": BATCH_STATEMENT_TIMEOUT,
            "target": target_info,
            **rehearsal,
        }

    # mode == "apply"
    # Step 2: Enforce non-overwrite pre-mutation backup & integrity verification.
    initial_state_name = rehearsal["initial_state"]["state"]
    backup_receipt: dict[str, Any] | None = None
    if backup_file is not None:
        with connector(database_url) as conn:
            conn.autocommit = True
            with conn.cursor() as cur:
                backup_receipt = handle_apply_backup_pg(
                    cur,
                    backup_file,
                    initial_state_name=initial_state_name,
                    target_info=target_info,
                )

    # Step 3: If already applied / empty, complete cleanly as verified 0-row no-op.
    if initial_state_name in ("applied", "empty"):
        with connector(database_url) as conn:
            conn.autocommit = True
            with conn.cursor() as cur:
                post_state = classify_state_pg(cur)
                post_summary = _snapshot_summary_pg(cur)
                be1_post = deterministic_be1_lookup_pg(cur)
        if post_state["eligible_total"] != 0:
            raise PartialMigrationError(
                "Postcondition failed on already-applied state: eligible rows unexpectedly appeared",
                {
                    "mode": "apply_postcondition_failed",
                    "committed_complete": False,
                    "post_state": post_state,
                },
            )
        return {
            "mode": "applied_noop",
            "committed": True,
            "postconditions_verified": True,
            "batch_size": batch_size,
            "target": target_info,
            "backup": backup_receipt,
            "dry_run": rehearsal,
            "apply_kb_batches": {
                "candidate_keys": 0,
                "batch_size": batch_size,
                "batches_run": 0,
                "rows_updated": 0,
                "max_batch_seconds": 0.0,
                "total_seconds": 0.0,
            },
            "post_state": post_state,
            "post_summary": post_summary,
            "deterministic_be1_lookup": be1_post,
        }

    # Step 4: Live apply / resume (small tables + bounded 50-row idempotent KB batches)
    with connector(database_url) as conn:
        conn.autocommit = False
        try:
            with conn.cursor() as cur:
                _set_bounded_timeouts_pg(cur)
                cur.execute(_PG_ENSURE_JOURNAL_DDL)
                cur.execute(forward_small_sql)
            conn.commit()

            with conn.cursor() as cur:
                apply_kb_ids = _select_kb_forward_ids_pg(cur)
                apply_kb_stats = _run_kb_batches_pg(
                    cur,
                    apply_kb_ids,
                    batch_size=batch_size,
                    direction="forward",
                    per_batch_commit_conn=conn,
                    fail_after_batches=fail_after_kb_batches,
                )
            conn.commit()
        except Exception as exc:
            conn.rollback()
            with conn.cursor() as cur:
                partial_state = classify_state_pg(cur)
            raise PartialMigrationError(
                f"Live apply interrupted mid-migration: {exc}",
                {
                    "mode": "apply_partial_failure",
                    "committed_complete": False,
                    "error": str(exc),
                    "target": target_info,
                    "backup": backup_receipt,
                    "current_state": partial_state,
                    "next_actions": {
                        "resume_dry_run": "Re-run with --dry-run to verify partial-state resume rehearsal.",
                        "resume_apply": "Re-run with --apply --i-understand-live-mutation to complete remaining batches.",
                        "rollback": "Run with --rollback --i-understand-live-mutation to restore all committed rows to exact pre-migration state.",
                    },
                },
            ) from exc

    # Step 5: Strict postcondition verification on fresh read before returning committed=True
    with connector(database_url) as conn:
        conn.autocommit = True
        with conn.cursor() as cur:
            post_state = classify_state_pg(cur)
            post_summary = _snapshot_summary_pg(cur)
            be1_post = deterministic_be1_lookup_pg(cur)

    if post_state["eligible_total"] != 0:
        raise PartialMigrationError(
            f"Postcondition failed after apply: {post_state['eligible_total']} eligible mislabeled row(s) still remain",
            {
                "mode": "apply_postcondition_failed",
                "committed_complete": False,
                "target": target_info,
                "backup": backup_receipt,
                "apply_kb_batches": apply_kb_stats,
                "post_state": post_state,
            },
        )

    return {
        "mode": "applied" if initial_state_name == "unapplied" else "applied_resumed",
        "committed": True,
        "postconditions_verified": True,
        "batch_size": batch_size,
        "target": target_info,
        "backup": backup_receipt,
        "dry_run": rehearsal,
        "apply_kb_batches": apply_kb_stats,
        "post_state": post_state,
        "post_summary": post_summary,
        "deterministic_be1_lookup": be1_post,
    }


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Audited, state-aware, lossless verifier & runner for Neon BE1 Magnetek migration."
    )
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--offline-audit",
        action="store_true",
        help="Run static SQL audit + SQLite torture simulation with zero DB connections (default).",
    )
    mode_group.add_argument(
        "--inspect",
        action="store_true",
        help="Read-only target verification, state classification, and deterministic BE1 lookup check.",
    )
    mode_group.add_argument(
        "--dry-run",
        action="store_true",
        help="State-aware transactional rehearsal against --database-url with unconditional ROLLBACK.",
    )
    mode_group.add_argument(
        "--rollback-dry-run",
        action="store_true",
        help="Transactional selective rollback rehearsal with unconditional ROLLBACK.",
    )
    mode_group.add_argument(
        "--apply",
        action="store_true",
        help="Commit migration/resume AFTER dry-run passes (requires --i-understand-live-mutation and target guards).",
    )
    mode_group.add_argument(
        "--rollback",
        action="store_true",
        help="Commit selective rollback AFTER rollback-dry-run passes (requires --i-understand-live-mutation and target guards).",
    )
    parser.add_argument(
        "--database-url",
        default=None,
        help="Postgres connection URL. Never mutated unless --apply/--rollback + --i-understand-live-mutation.",
    )
    parser.add_argument(
        "--target-env",
        choices=ALLOWED_TARGET_ENVS,
        default=None,
        help="Explicit non-production target environment ('staging' or 'disposable-test'). Required with --database-url.",
    )
    parser.add_argument(
        "--expected-host",
        default=None,
        help="Exact expected Postgres hostname (REQUIRED when --target-env staging).",
    )
    parser.add_argument(
        "--expected-database",
        default=None,
        help="Expected Postgres current_database() (e.g. 'neondb'). Aborts on mismatch.",
    )
    parser.add_argument(
        "--expected-neon-project",
        default=None,
        help="Expected Neon project ID from current_setting('neon.project_id', true). Aborts on mismatch.",
    )
    parser.add_argument(
        "--expected-neon-branch",
        default=None,
        help="Expected Neon branch ID from current_setting('neon.branch_id', true). Aborts on mismatch.",
    )
    parser.add_argument(
        "--backup-file",
        default=None,
        help="Path for SHA-256 verified pre-mutation JSON row backup (REQUIRED for --target-env staging --apply).",
    )
    parser.add_argument(
        "--i-understand-live-mutation",
        action="store_true",
        help="Explicit safety latch required alongside --apply or --rollback.",
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=DEFAULT_BATCH_SIZE,
        help=(
            f"Rows per bounded knowledge_entries UPDATE statement ({MIN_BATCH_SIZE}-{MAX_BATCH_SIZE}, "
            f"default {DEFAULT_BATCH_SIZE}) to avoid HNSW index statement_timeout."
        ),
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit machine-readable JSON output.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if not (MIN_BATCH_SIZE <= args.batch_size <= MAX_BATCH_SIZE):
        parser.error(f"--batch-size must be between {MIN_BATCH_SIZE} and {MAX_BATCH_SIZE}")

    pg_mode: str | None = None
    if args.inspect:
        pg_mode = "inspect"
    elif args.dry_run:
        pg_mode = "dry_run"
    elif args.rollback_dry_run:
        pg_mode = "rollback_dry_run"
    elif args.apply:
        pg_mode = "apply"
    elif args.rollback:
        pg_mode = "rollback"

    if pg_mode in ("apply", "rollback") and not args.i_understand_live_mutation:
        parser.error(f"--{pg_mode} requires --i-understand-live-mutation")
    if pg_mode is not None and not args.database_url:
        parser.error(f"--{pg_mode.replace('_', '-')} requires --database-url")
    if pg_mode is not None and not args.target_env:
        parser.error(
            f"--{pg_mode.replace('_', '-')} requires --target-env ({', '.join(ALLOWED_TARGET_ENVS)})"
        )
    if pg_mode is not None and args.target_env == "staging" and not args.expected_host:
        parser.error("--target-env staging requires --expected-host")
    if pg_mode == "apply" and args.target_env == "staging" and not args.backup_file:
        parser.error("--apply on --target-env staging requires --backup-file")

    sql_audit = audit_sql_files()
    sim_audit = run_sqlite_simulation()

    output: dict[str, Any] = {
        "sql_audit": {
            "ok": sql_audit.ok,
            "checks_passed": sum(1 for c in sql_audit.checks if c["passed"]),
            "checks_total": len(sql_audit.checks),
            "digests": sql_audit.digests,
            "errors": sql_audit.errors,
        },
        "sqlite_simulation": {
            "ok": sim_audit.ok,
            "checks_passed": sum(1 for c in sim_audit.checks if c["passed"]),
            "checks_total": len(sim_audit.checks),
            "errors": sim_audit.errors,
        },
    }

    overall_ok = sql_audit.ok and sim_audit.ok

    if overall_ok and pg_mode is not None and args.database_url:
        target = TargetSpec(
            target_env=args.target_env,
            expected_host=args.expected_host,
            expected_database=args.expected_database,
            expected_neon_project=args.expected_neon_project,
            expected_neon_branch=args.expected_neon_branch,
        )
        try:
            pg_result = run_postgres_operation(
                args.database_url,
                mode=pg_mode,
                target=target,
                batch_size=args.batch_size,
                backup_file=Path(args.backup_file) if args.backup_file else None,
            )
            output["postgres_operation"] = pg_result
        except PartialMigrationError as exc:
            output["postgres_operation"] = exc.detail
            overall_ok = False
        except TargetVerificationError as exc:
            output["target_verification_error"] = str(exc)
            overall_ok = False

    if args.json:
        print(json.dumps(output, indent=2, sort_keys=True, default=str))
    else:
        print(
            f"[SQL Audit] {'PASS' if sql_audit.ok else 'FAIL'} "
            f"({output['sql_audit']['checks_passed']}/{output['sql_audit']['checks_total']})"
        )
        for name, digest in sorted(sql_audit.digests.items()):
            print(f"  sha256 {name}: {digest}")
        print(
            f"[SQLite Behavioral Simulation] {'PASS' if sim_audit.ok else 'FAIL'} "
            f"({output['sqlite_simulation']['checks_passed']}/{output['sqlite_simulation']['checks_total']})"
        )
        if "target_verification_error" in output:
            print(
                f"[Target Guard] REJECTED: {output['target_verification_error']}", file=sys.stderr
            )
        elif "postgres_operation" in output:
            pg = output["postgres_operation"]
            print(f"[Postgres] mode={pg.get('mode')} committed={pg.get('committed')}")
        if not overall_ok:
            for err in [*sql_audit.errors, *sim_audit.errors]:
                print(f"  ERROR: {err}", file=sys.stderr)

    return 0 if overall_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
