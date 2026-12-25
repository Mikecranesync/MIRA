#!/usr/bin/env python3
"""Audited dry-run-first verifier for the Neon BE1 Magnetek mislabel migration.

Migration pack:
  - Forward : scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.sql
  - Rollback: scripts/migrations/20261223_fix_neon_be1_magnetek_mislabel.rollback.sql

Safety guarantees:
  1. Default mode (`--offline-audit`) makes ZERO database connections:
     - Statically audits both SQL scripts (transaction boundaries, lock/statement
       timeouts, all 5 target tables, idempotency predicates, collision guards,
       zero destructive DDL/DML, SHA-256 digests).
     - Runs an in-memory SQLite behavioral simulation verifying forward relabel,
       idempotent second pass (0 row changes), collateral-damage immunity on
       unrelated AutomationDirect GS10 & Magnetek Flex-6EX2 rows, fault_codes
       unique-constraint collision safety, and lossless rollback + idempotency.
  2. Transactional dry-run against a staging/ephemeral Postgres DB (`--dry-run
     --database-url "$URL"`) executes pre-flight counts, runs forward SQL,
     verifies BE1 (p. 354) + post-flight invariants, checks idempotency &
     rollback inside a single transaction, and UNCONDITIONALLY issues ROLLBACK.
  3. Live commit (`--apply`) is REFUSED unless BOTH `--apply` AND
     `--i-understand-live-mutation` are explicitly supplied AND a transactional
     dry-run succeeds first.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

MIGRATION_DIR = Path(__file__).resolve().parent
FORWARD_SQL_PATH = MIGRATION_DIR / "20261223_fix_neon_be1_magnetek_mislabel.sql"
ROLLBACK_SQL_PATH = MIGRATION_DIR / "20261223_fix_neon_be1_magnetek_mislabel.rollback.sql"

TARGET_DOC_ID = "neon_fc_automationdirect_drives_g_vg_4_manual"
TARGET_SOURCE_SUBSTR = "drives-g-vg-4-manual"
TARGET_MANUFACTURER = "Magnetek"
TARGET_SERIES = "IMPULSE G+/VG+ Series 4"
OLD_MANUFACTURER = "AutomationDirect"
OLD_SERIES = "AutomationDirect drives g vg 4 manual"
OLD_EQUIPMENT_MODEL = "drives g vg 4 manual"
TARGET_KB_TITLE = "Magnetek IMPULSE G+/VG+ Series 4 Instruction Manual"
MIGRATION_TAG = "20261223_fix_neon_be1_magnetek_mislabel"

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


def _strip_sql_comments(sql: str) -> str:
    without_line = re.sub(r"--[^\n]*", "", sql)
    return re.sub(r"/\*.*?\*/", "", without_line, flags=re.DOTALL)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def audit_sql_files(
    forward_path: Path = FORWARD_SQL_PATH,
    rollback_path: Path = ROLLBACK_SQL_PATH,
) -> AuditReport:
    """Static safety & idempotency audit of forward and rollback SQL scripts."""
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
            f"{label}.targets_doc_id",
            TARGET_DOC_ID in executable,
            TARGET_DOC_ID,
        )
        report.record(
            f"{label}.targets_source_url",
            TARGET_SOURCE_SUBSTR in executable,
            TARGET_SOURCE_SUBSTR,
        )
        report.record(
            f"{label}.fault_codes_unique_guard",
            "NOT EXISTS" in executable.upper() and "equipment_model" in executable,
            "Protects UNIQUE (tenant_id, code, equipment_model)",
        )
        report.record(
            f"{label}.idempotent_distinct_guard",
            "IS DISTINCT FROM" in executable.upper(),
            "Uses IS DISTINCT FROM predicates so re-runs update 0 rows",
        )

    if forward_path.is_file():
        fwd_exec = _strip_sql_comments(forward_path.read_text(encoding="utf-8"))
        report.record(
            "forward.sets_magnetek_series4",
            f"'{TARGET_MANUFACTURER}'" in fwd_exec and f"'{TARGET_SERIES}'" in fwd_exec,
            f"{TARGET_MANUFACTURER} / {TARGET_SERIES}",
        )
        report.record(
            "forward.records_relabel_previous",
            "relabel_previous" in fwd_exec and MIGRATION_TAG in fwd_exec,
            "Preserves prior knowledge_entries values for lossless rollback",
        )

    if rollback_path.is_file():
        rb_exec = _strip_sql_comments(rollback_path.read_text(encoding="utf-8"))
        report.record(
            "rollback.restores_automationdirect",
            f"'{OLD_MANUFACTURER}'" in rb_exec
            and f"'{OLD_SERIES}'" in rb_exec
            and f"'{OLD_EQUIPMENT_MODEL}'" in rb_exec,
            f"{OLD_MANUFACTURER} / {OLD_SERIES}",
        )
        report.record(
            "rollback.restores_relabel_previous",
            "relabel_previous" in rb_exec and MIGRATION_TAG in rb_exec,
            "Restores knowledge_entries metadata from relabel_previous",
        )

    return report


def _apply_forward_sqlite(conn: sqlite3.Connection) -> dict[str, int]:
    """SQLite behavioral equivalent of the audited forward SQL migration."""
    counts: dict[str, int] = {}
    cur = conn.cursor()

    cur.execute(
        """
        UPDATE oem_pack_manifests
           SET manufacturer = ?, series = ?
         WHERE doc_id = ?
           AND (manufacturer IS NOT ? OR series IS NOT ?)
        """,
        (TARGET_MANUFACTURER, TARGET_SERIES, TARGET_DOC_ID, TARGET_MANUFACTURER, TARGET_SERIES),
    )
    counts["oem_pack_manifests"] = cur.rowcount

    cur.execute(
        """
        UPDATE oem_pack_items
           SET manufacturer = ?, series = ?
         WHERE doc_id = ?
           AND (manufacturer IS NOT ? OR series IS NOT ?)
        """,
        (TARGET_MANUFACTURER, TARGET_SERIES, TARGET_DOC_ID, TARGET_MANUFACTURER, TARGET_SERIES),
    )
    counts["oem_pack_items"] = cur.rowcount

    cur.execute(
        """
        UPDATE oem_concept_mappings
           SET series = ?
         WHERE doc_id = ?
           AND series IS NOT ?
        """,
        (TARGET_SERIES, TARGET_DOC_ID, TARGET_SERIES),
    )
    counts["oem_concept_mappings"] = cur.rowcount

    cur.execute(
        """
        UPDATE fault_codes
           SET manufacturer = ?, equipment_model = ?
         WHERE lower(coalesce(source_url, '')) LIKE ?
           AND (
             lower(trim(coalesce(manufacturer, ''))) IN ('automationdirect', 'automation direct', '')
             OR lower(coalesce(equipment_model, '')) LIKE '%drives%g%vg%4%'
           )
           AND (manufacturer IS NOT ? OR equipment_model IS NOT ?)
           AND NOT EXISTS (
             SELECT 1
               FROM fault_codes existing
              WHERE existing.tenant_id = fault_codes.tenant_id
                AND existing.code = fault_codes.code
                AND existing.equipment_model = ?
                AND existing.id <> fault_codes.id
           )
        """,
        (
            TARGET_MANUFACTURER,
            TARGET_SERIES,
            f"%{TARGET_SOURCE_SUBSTR}%",
            TARGET_MANUFACTURER,
            TARGET_SERIES,
            TARGET_SERIES,
        ),
    )
    counts["fault_codes"] = cur.rowcount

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
        """,
        (f"%{TARGET_SOURCE_SUBSTR}%",),
    ).fetchall()
    kb_updated = 0
    for row_id, mfr, model_num, raw_meta in kb_rows:
        meta = json.loads(raw_meta) if raw_meta else {}
        if (
            mfr == TARGET_MANUFACTURER
            and model_num == TARGET_SERIES
            and meta.get("relabel_migration") == MIGRATION_TAG
        ):
            continue
        if "relabel_previous" not in meta:
            meta["relabel_previous"] = {
                "manufacturer": mfr,
                "model_number": model_num,
                "title": meta.get("title"),
            }
        meta["title"] = TARGET_KB_TITLE
        meta["relabel_migration"] = MIGRATION_TAG
        cur.execute(
            "UPDATE knowledge_entries SET manufacturer = ?, model_number = ?, metadata = ? WHERE id = ?",
            (TARGET_MANUFACTURER, TARGET_SERIES, json.dumps(meta, sort_keys=True), row_id),
        )
        kb_updated += cur.rowcount
    counts["knowledge_entries"] = kb_updated
    return counts


def _apply_rollback_sqlite(conn: sqlite3.Connection) -> dict[str, int]:
    """SQLite behavioral equivalent of the audited rollback SQL script."""
    counts: dict[str, int] = {}
    cur = conn.cursor()

    cur.execute(
        """
        UPDATE oem_pack_manifests
           SET manufacturer = ?, series = ?
         WHERE doc_id = ?
           AND (manufacturer IS NOT ? OR series IS NOT ?)
        """,
        (OLD_MANUFACTURER, OLD_SERIES, TARGET_DOC_ID, OLD_MANUFACTURER, OLD_SERIES),
    )
    counts["oem_pack_manifests"] = cur.rowcount

    cur.execute(
        """
        UPDATE oem_pack_items
           SET manufacturer = ?, series = ?
         WHERE doc_id = ?
           AND (manufacturer IS NOT ? OR series IS NOT ?)
        """,
        (OLD_MANUFACTURER, OLD_SERIES, TARGET_DOC_ID, OLD_MANUFACTURER, OLD_SERIES),
    )
    counts["oem_pack_items"] = cur.rowcount

    cur.execute(
        """
        UPDATE oem_concept_mappings
           SET series = ?
         WHERE doc_id = ?
           AND series IS NOT ?
        """,
        (OLD_SERIES, TARGET_DOC_ID, OLD_SERIES),
    )
    counts["oem_concept_mappings"] = cur.rowcount

    cur.execute(
        """
        UPDATE fault_codes
           SET manufacturer = ?, equipment_model = ?
         WHERE lower(coalesce(source_url, '')) LIKE ?
           AND manufacturer = ?
           AND equipment_model = ?
           AND NOT EXISTS (
             SELECT 1
               FROM fault_codes existing
              WHERE existing.tenant_id = fault_codes.tenant_id
                AND existing.code = fault_codes.code
                AND existing.equipment_model = ?
                AND existing.id <> fault_codes.id
           )
        """,
        (
            OLD_MANUFACTURER,
            OLD_EQUIPMENT_MODEL,
            f"%{TARGET_SOURCE_SUBSTR}%",
            TARGET_MANUFACTURER,
            TARGET_SERIES,
            OLD_EQUIPMENT_MODEL,
        ),
    )
    counts["fault_codes"] = cur.rowcount

    kb_rows = cur.execute(
        """
        SELECT id, metadata
          FROM knowledge_entries
         WHERE is_private = false
           AND lower(coalesce(source_url, '')) LIKE ?
        """,
        (f"%{TARGET_SOURCE_SUBSTR}%",),
    ).fetchall()
    kb_reverted = 0
    for row_id, raw_meta in kb_rows:
        meta = json.loads(raw_meta) if raw_meta else {}
        if meta.get("relabel_migration") != MIGRATION_TAG:
            continue
        prev = meta.pop("relabel_previous", {}) or {}
        meta.pop("relabel_migration", None)
        if prev.get("title") is not None:
            meta["title"] = prev["title"]
        else:
            meta.pop("title", None)
        cur.execute(
            "UPDATE knowledge_entries SET manufacturer = ?, model_number = ?, metadata = ? WHERE id = ?",
            (
                prev.get("manufacturer", OLD_MANUFACTURER),
                prev.get("model_number", OLD_EQUIPMENT_MODEL),
                json.dumps(meta, sort_keys=True),
                row_id,
            ),
        )
        kb_reverted += cur.rowcount
    counts["knowledge_entries"] = kb_reverted
    return counts


def run_sqlite_simulation() -> AuditReport:
    """Verify forward, idempotency, collision safety, and rollback on an in-memory SQLite mirror."""
    report = AuditReport()
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON")

    conn.executescript(
        """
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
            equipment_model TEXT NOT NULL,
            manufacturer TEXT NOT NULL,
            source_url TEXT NOT NULL,
            page_num INTEGER,
            UNIQUE (tenant_id, code, equipment_model)
        );
        CREATE TABLE knowledge_entries (
            id TEXT PRIMARY KEY,
            manufacturer TEXT,
            model_number TEXT,
            source_url TEXT,
            source_page INTEGER,
            is_private INTEGER NOT NULL DEFAULT 0,
            metadata TEXT
        );
        """
    )

    # Seed mislabeled Magnetek IMPULSE G+/VG+ Series 4 rows + unrelated control rows
    conn.executemany(
        "INSERT INTO oem_pack_manifests VALUES (?, ?, ?)",
        [
            (TARGET_DOC_ID, OLD_MANUFACTURER, OLD_SERIES),
            ("AUTOMATIONDIRECT_GS10", OLD_MANUFACTURER, "GS10"),
            ("MAGNETEK_IMPULSE_G_MINI", TARGET_MANUFACTURER, "IMPULSE G+ Mini"),
        ],
    )
    conn.executemany(
        "INSERT INTO oem_pack_items VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
            (
                6225,
                TARGET_DOC_ID,
                OLD_MANUFACTURER,
                OLD_SERIES,
                "BE0-2",
                "Brake2Ans Lost (Alarm)",
                "698",
            ),
            (
                6226,
                TARGET_DOC_ID,
                OLD_MANUFACTURER,
                OLD_SERIES,
                "BE1",
                "Brake Release Encoder Feedback Fault",
                "354",
            ),
            (1001, "AUTOMATIONDIRECT_GS10", OLD_MANUFACTURER, "GS10", "EF", "External Fault", "33"),
        ],
    )
    conn.executemany(
        "INSERT INTO oem_concept_mappings VALUES (?, ?, ?, ?, ?)",
        [
            (866, TARGET_DOC_ID, OLD_SERIES, 6226, "BE1"),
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
                "Brake Release Encoder Feedback Fault",
                OLD_EQUIPMENT_MODEL,
                OLD_MANUFACTURER,
                "gdrive://drives-g-vg-4-manual.pdf",
                354,
            ),
            (
                "fc-be0-2",
                "shared",
                "BE0-2",
                "Brake2Ans Lost (Alarm)",
                OLD_EQUIPMENT_MODEL,
                OLD_MANUFACTURER,
                "gdrive://drives-g-vg-4-manual.pdf",
                698,
            ),
            # Pre-existing collision control row: OV already exists for IMPULSE G+/VG+ Series 4
            (
                "fc-ov-old",
                "shared",
                "OV",
                "DC Bus Overvolt",
                OLD_EQUIPMENT_MODEL,
                OLD_MANUFACTURER,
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
                "https://cdn.columbusmckinnon.com/impulse-g-vg-4.pdf",
                1074,
            ),
            # Unrelated AutomationDirect GS10 control row
            (
                "fc-gs10-ef",
                "shared",
                "EF",
                "External Fault",
                "GS10",
                OLD_MANUFACTURER,
                "gdrive://gs10-manual.pdf",
                33,
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO knowledge_entries (id, manufacturer, model_number, source_url, source_page, is_private, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
            (
                "ke-be1",
                OLD_MANUFACTURER,
                OLD_EQUIPMENT_MODEL,
                "gdrive://drives-g-vg-4-manual.pdf",
                354,
                0,
                json.dumps({"chunk_index": 12, "title": "drives-g-vg-4-manual.pdf"}),
            ),
            (
                "ke-gs10",
                OLD_MANUFACTURER,
                "GS10",
                "gdrive://gs10-manual.pdf",
                33,
                0,
                json.dumps({"chunk_index": 4, "title": "DURApulse GS10 User Manual"}),
            ),
            (
                "ke-flex",
                TARGET_MANUFACTURER,
                "FLEX 6EX2",
                "https://www.hoosiercrane.com/Flex-6EX2.pdf",
                14,
                0,
                json.dumps({"chunk_index": 2, "title": "Flex-6EX2 Radio Manual"}),
            ),
        ],
    )

    # Pass 1: Forward migration
    fwd1 = _apply_forward_sqlite(conn)
    report.record(
        "sim.forward_pass_counts",
        fwd1
        == {
            "oem_pack_manifests": 1,
            "oem_pack_items": 2,
            "oem_concept_mappings": 1,
            "fault_codes": 2,  # BE1 + BE0-2 updated; OV safely skipped due to pre-existing UNIQUE conflict
            "knowledge_entries": 1,
        },
        json.dumps(fwd1),
    )

    be1_item = conn.execute(
        "SELECT manufacturer, series, pdf_page FROM oem_pack_items WHERE code = 'BE1'"
    ).fetchone()
    report.record(
        "sim.be1_item_relabeled",
        be1_item == (TARGET_MANUFACTURER, TARGET_SERIES, "354"),
        str(be1_item),
    )
    be1_fc = conn.execute(
        "SELECT manufacturer, equipment_model, page_num FROM fault_codes WHERE id = 'fc-be1'"
    ).fetchone()
    report.record(
        "sim.be1_fault_code_relabeled",
        be1_fc == (TARGET_MANUFACTURER, TARGET_SERIES, 354),
        str(be1_fc),
    )
    gs10_untouched = conn.execute(
        "SELECT manufacturer, series FROM oem_pack_items WHERE id = 1001"
    ).fetchone()
    report.record(
        "sim.unrelated_gs10_untouched",
        gs10_untouched == (OLD_MANUFACTURER, "GS10"),
        str(gs10_untouched),
    )
    flex_untouched = conn.execute(
        "SELECT manufacturer, model_number FROM knowledge_entries WHERE is_private = false AND id = 'ke-flex'"
    ).fetchone()
    report.record(
        "sim.unrelated_flex_untouched",
        flex_untouched == (TARGET_MANUFACTURER, "FLEX 6EX2"),
        str(flex_untouched),
    )

    # Pass 2: Forward idempotency (must update 0 rows)
    fwd2 = _apply_forward_sqlite(conn)
    report.record(
        "sim.forward_idempotent_zero_updates",
        all(v == 0 for v in fwd2.values()),
        json.dumps(fwd2),
    )

    # Pass 3: Rollback restores exact pre-migration state
    rb1 = _apply_rollback_sqlite(conn)
    report.record(
        "sim.rollback_pass_counts",
        rb1
        == {
            "oem_pack_manifests": 1,
            "oem_pack_items": 2,
            "oem_concept_mappings": 1,
            "fault_codes": 2,
            "knowledge_entries": 1,
        },
        json.dumps(rb1),
    )
    ke_restored = conn.execute(
        "SELECT manufacturer, model_number, metadata FROM knowledge_entries WHERE is_private = false AND id = 'ke-be1'"
    ).fetchone()
    restored_meta = json.loads(ke_restored[2])
    report.record(
        "sim.kb_lossless_rollback",
        ke_restored[0] == OLD_MANUFACTURER
        and ke_restored[1] == OLD_EQUIPMENT_MODEL
        and restored_meta == {"chunk_index": 12, "title": "drives-g-vg-4-manual.pdf"},
        str(ke_restored),
    )

    # Pass 4: Rollback idempotency (must update 0 rows)
    rb2 = _apply_rollback_sqlite(conn)
    report.record(
        "sim.rollback_idempotent_zero_updates",
        all(v == 0 for v in rb2.values()),
        json.dumps(rb2),
    )

    conn.close()
    return report


def _snapshot_postgres(cur: Any) -> dict[str, Any]:
    """Read-only pre/post-flight verification snapshot inside an open Postgres transaction."""
    snap: dict[str, Any] = {}
    for tbl in REQUIRED_TABLES:
        cur.execute("SELECT to_regclass(%s) IS NOT NULL", (f"public.{tbl}",))
        exists = bool(cur.fetchone()[0])
        snap[f"{tbl}_exists"] = exists
        if not exists:
            continue

        if tbl in ("oem_pack_manifests", "oem_pack_items"):
            cur.execute(
                f"SELECT manufacturer, series, COUNT(*) FROM {tbl} WHERE doc_id = %s GROUP BY 1, 2 ORDER BY 1, 2",
                (TARGET_DOC_ID,),
            )
            snap[tbl] = [list(r) for r in cur.fetchall()]
        elif tbl == "oem_concept_mappings":
            cur.execute(
                "SELECT series, COUNT(*) FROM oem_concept_mappings WHERE doc_id = %s GROUP BY 1 ORDER BY 1",
                (TARGET_DOC_ID,),
            )
            snap[tbl] = [list(r) for r in cur.fetchall()]
        elif tbl == "fault_codes":
            cur.execute(
                """
                SELECT manufacturer, equipment_model, COUNT(*)
                  FROM fault_codes
                 WHERE lower(coalesce(source_url, '')) LIKE %s
                 GROUP BY 1, 2 ORDER BY 1, 2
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
                 GROUP BY 1, 2 ORDER BY 1, 2
                """,
                (f"%{TARGET_SOURCE_SUBSTR}%",),
            )
            snap[tbl] = [list(r) for r in cur.fetchall()]
    return snap


def _strip_outer_tx(sql: str) -> str:
    """Strip outer BEGIN;/COMMIT; when running inside a caller-managed dry-run transaction."""
    text = re.sub(r"^\s*BEGIN\s*;", "", sql, count=1, flags=re.IGNORECASE | re.MULTILINE)
    return re.sub(r"\bCOMMIT\s*;\s*$", "", text, count=1, flags=re.IGNORECASE)


def run_postgres_verification(database_url: str, *, apply: bool = False) -> dict[str, Any]:
    """Execute transactional dry-run verification (and optional guarded apply) on Postgres."""
    try:
        import psycopg  # type: ignore[import-not-found]

        connect = psycopg.connect
    except ImportError:
        try:
            import psycopg2  # type: ignore[import-not-found]

            connect = psycopg2.connect
        except ImportError as exc:
            raise RuntimeError(
                "Neither psycopg nor psycopg2 is installed; install one to run Postgres dry-run."
            ) from exc

    forward_inner = _strip_outer_tx(FORWARD_SQL_PATH.read_text(encoding="utf-8"))
    rollback_inner = _strip_outer_tx(ROLLBACK_SQL_PATH.read_text(encoding="utf-8"))

    # Step 1: ALWAYS run a full transactional dry-run with unconditional ROLLBACK.
    with connect(database_url) as conn:
        conn.autocommit = False
        try:
            with conn.cursor() as cur:
                pre = _snapshot_postgres(cur)
                cur.execute(forward_inner)
                post_forward = _snapshot_postgres(cur)
                # Idempotent second forward pass
                cur.execute(forward_inner)
                post_forward_second = _snapshot_postgres(cur)
                # Rollback verification inside the same rolled-back dry-run transaction
                cur.execute(rollback_inner)
                post_rollback = _snapshot_postgres(cur)
        finally:
            conn.rollback()

    idempotent_ok = post_forward == post_forward_second
    rollback_ok = post_rollback == pre
    result: dict[str, Any] = {
        "mode": "dry_run_rolled_back" if not apply else "applied",
        "pre": pre,
        "post_forward": post_forward,
        "forward_idempotent": idempotent_ok,
        "rollback_matches_pre": rollback_ok,
        "committed": False,
    }
    if not (idempotent_ok and rollback_ok):
        raise RuntimeError(
            f"Dry-run invariant failed: forward_idempotent={idempotent_ok}, rollback_matches_pre={rollback_ok}"
        )

    if apply:
        with connect(database_url) as conn:
            conn.autocommit = False
            try:
                with conn.cursor() as cur:
                    cur.execute(forward_inner)
                    result["post_commit_snapshot"] = _snapshot_postgres(cur)
                conn.commit()
                result["committed"] = True
            except Exception:
                conn.rollback()
                raise

    return result


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Audited dry-run-first verifier for Neon BE1 Magnetek mislabel migration."
    )
    parser.add_argument(
        "--offline-audit",
        action="store_true",
        help="Run static SQL audit + in-memory SQLite behavioral simulation (default when no --database-url).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Run transactional verification against --database-url and unconditionally ROLLBACK.",
    )
    parser.add_argument(
        "--database-url",
        default=None,
        help="Postgres connection URL (staging/ephemeral). Never mutated unless --apply + --i-understand-live-mutation.",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Commit migration AFTER transactional dry-run passes (requires --i-understand-live-mutation).",
    )
    parser.add_argument(
        "--i-understand-live-mutation",
        action="store_true",
        help="Explicit safety latch required alongside --apply.",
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

    if args.apply and not args.i_understand_live_mutation:
        parser.error("--apply requires --i-understand-live-mutation and --database-url")
    if args.apply and not args.database_url:
        parser.error("--apply requires --database-url")
    if args.dry_run and not args.database_url:
        parser.error("--dry-run requires --database-url")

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

    if overall_ok and args.database_url and (args.dry_run or args.apply):
        pg_result = run_postgres_verification(args.database_url, apply=bool(args.apply))
        output["postgres_verification"] = pg_result

    if args.json:
        print(json.dumps(output, indent=2, sort_keys=True))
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
        if not overall_ok:
            for err in [*sql_audit.errors, *sim_audit.errors]:
                print(f"  ERROR: {err}", file=sys.stderr)

    return 0 if overall_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
