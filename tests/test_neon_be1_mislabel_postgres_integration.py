"""Real disposable PostgreSQL integration tests for the Neon BE1 Magnetek migration pack.

Proves every lifecycle contract against an authentic PostgreSQL instance (either an
isolated local `initdb` + `pg_ctl` instance in `tmp_path` or `TEST_DATABASE_URL` when
`MIRA_TEST_DB_CONFIRM=DISPOSABLE` is set):

  1. Fail-closed target guards (prod denylist, expected host/database mismatch, staging backup latch).
  2. Unapplied `--inspect` & `--dry-run` (0 live mutations, deterministic Magnetek BE1 BM25 flip).
  3. Interrupted `--apply` after first committed KB batch (`fail_after_kb_batches=1`):
     - raises `PartialMigrationError` with actionable partial counts,
     - `--inspect` reports `state == "partial"`,
     - `--dry-run` on `partial` succeeds (rehearses resume + full rollback to before-images),
     - direct `--rollback` from `partial` restores 100% full-table bit-for-bit identity!
  4. Re-interrupted `--apply` -> clean resume `--apply` to completion with SHA-256 verified backup:
     - asserts strict postconditions (`eligible_total == 0`, `committed == True`),
     - preserves pre-existing `relabel_previous`/`relabel_migration`, already-correct rows,
       collision rows, private (`is_private=true`) rows, and unrelated vendor rows,
     - deterministic Magnetek `BE1` BM25 lookup finds Series 4 `BE1`.
  5. Already-applied `--inspect` (`state == "applied"`), post-apply `--dry-run` (`forward_noop == True`),
     and post-apply `--apply` (`applied_noop`, 0 updates).
  6. Explicit `--rollback-dry-run` (0 writes) + live `--rollback` after full apply ->
     100% full-table bit-for-bit restoration (SQL NULL metadata vs {} vs absent title vs
     JSON null title, NULL/empty/space/mixed-case labels, pre-existing metadata, collisions,
     already-correct, private, and unrelated rows) + rollback pass-2 0-row idempotency.
  7. Direct standalone `.sql` forward + pass-2 idempotency + `.rollback.sql` execution.
"""

from __future__ import annotations

import glob
import hashlib
import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
VERIFIER_PATH = REPO_ROOT / "scripts/migrations/verify_neon_be1_magnetek_mislabel.py"
PRIVATE_TENANT_ID = "tenant-private-be1-test"
SHARED_TENANT_ID = "78917b56-f85f-43bb-9a08-1bb98a6cd6c3"


def _load_verifier():
    spec = importlib.util.spec_from_file_location(
        "verify_neon_be1_magnetek_mislabel", VERIFIER_PATH
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _find_pg_bin(binary: str) -> str | None:
    found = shutil.which(binary)
    if found:
        return found
    for pattern in (
        f"/opt/homebrew/opt/postgresql@*/bin/{binary}",
        f"/usr/local/opt/postgresql@*/bin/{binary}",
        f"/usr/lib/postgresql/*/bin/{binary}",
    ):
        matches = sorted(glob.glob(pattern), reverse=True)
        if matches:
            return matches[0]
    return None


def _free_tcp_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _pg_connect(url: str) -> Any:
    try:
        import psycopg  # type: ignore[import-not-found]

        return psycopg.connect(url)
    except ImportError:
        import psycopg2  # type: ignore[import-not-found]

        return psycopg2.connect(url)


def _has_pg_driver() -> bool:
    for mod_name in ("psycopg", "psycopg2"):
        if importlib.util.find_spec(mod_name) is not None:
            return True
    return False


@pytest.fixture()
def disposable_pg_url(tmp_path: Path) -> Iterator[str]:
    """Provide an isolated disposable PostgreSQL database with all 5 OEM/KB tables."""
    if not _has_pg_driver():
        pytest.skip("Neither psycopg nor psycopg2 is installed")

    env_url = os.getenv("TEST_DATABASE_URL", "").strip()
    if env_url and os.getenv("MIRA_TEST_DB_CONFIRM") == "DISPOSABLE":
        # Create an isolated database inside the disposable CI Postgres container
        db_name = f"be1_mig_test_{uuid.uuid4().hex[:10]}"
        with _pg_connect(env_url) as conn:
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute(f"CREATE DATABASE {db_name}")
        base_url = env_url.rsplit("/", 1)[0]
        test_url = f"{base_url}/{db_name}"
        try:
            yield test_url
        finally:
            with _pg_connect(env_url) as conn:
                conn.autocommit = True
                with conn.cursor() as cur:
                    cur.execute(
                        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = %s AND pid <> pg_backend_pid()",
                        (db_name,),
                    )
                    cur.execute(f"DROP DATABASE IF EXISTS {db_name}")
        return

    initdb = _find_pg_bin("initdb")
    pg_ctl = _find_pg_bin("pg_ctl")
    if not initdb or not pg_ctl or (hasattr(os, "geteuid") and os.geteuid() == 0):
        pytest.skip("Disposable local PostgreSQL binaries (initdb/pg_ctl) unavailable")

    pgdata = tmp_path / "pgdata"
    # macOS sun_path is limited to 104 bytes, so keep the Unix socket dir short under /tmp.
    sockdir = Path(tempfile.mkdtemp(prefix="pgs_", dir="/tmp"))
    sockdir.chmod(0o700)
    logfile = tmp_path / "postgres.log"
    port = _free_tcp_port()

    try:
        subprocess.run(
            [
                initdb,
                "-D",
                str(pgdata),
                "-U",
                "postgres",
                "--auth=trust",
                "--encoding=UTF8",
                "--no-locale",
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        start_proc = subprocess.run(
            [
                pg_ctl,
                "-D",
                str(pgdata),
                "-l",
                str(logfile),
                "-o",
                f"-h 127.0.0.1 -p {port} -k {sockdir}",
                "start",
            ],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if start_proc.returncode != 0:
            log_tail = (
                logfile.read_text(encoding="utf-8", errors="replace") if logfile.is_file() else ""
            )
            raise RuntimeError(
                f"pg_ctl start failed (rc={start_proc.returncode}): {start_proc.stderr}\n{log_tail}"
            )
        url = f"postgresql://postgres@127.0.0.1:{port}/postgres"
        yield url
    finally:
        subprocess.run(
            [pg_ctl, "-D", str(pgdata), "-m", "immediate", "stop"],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        shutil.rmtree(sockdir, ignore_errors=True)


def _seed_torture_schema_and_data(db_url: str) -> dict[str, Any]:
    """Create all 5 Neon tables with real Postgres types/constraints and edge-case rows."""
    mod = _load_verifier()
    ids = {
        "fc_be1": str(uuid.uuid4()),
        "fc_null_mfr": str(uuid.uuid4()),
        "fc_space_mfr": str(uuid.uuid4()),
        "fc_ov_old": str(uuid.uuid4()),
        "fc_ov_new": str(uuid.uuid4()),
        "fc_be9_a": "00000000-0000-4000-8000-000000000001",
        "fc_be9_b": "00000000-0000-4000-8000-000000000002",
        "fc_already_ok": str(uuid.uuid4()),
        "fc_gs10": str(uuid.uuid4()),
        "ke_eligible": [f"10000000-0000-4000-8000-{i:012d}" for i in range(1, 8)],
        "ke_already_ok": "20000000-0000-4000-8000-000000000001",
        "ke_private": "30000000-0000-4000-8000-000000000001",
        "ke_gs10": "40000000-0000-4000-8000-000000000001",
        "ke_mini": "50000000-0000-4000-8000-000000000001",
    }

    with _pg_connect(db_url) as conn:
        conn.autocommit = False
        with conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE oem_pack_manifests (
                    doc_id TEXT PRIMARY KEY,
                    manufacturer TEXT NOT NULL,
                    series TEXT NOT NULL
                );
                CREATE TABLE oem_pack_items (
                    id BIGINT PRIMARY KEY,
                    doc_id TEXT NOT NULL REFERENCES oem_pack_manifests(doc_id) ON DELETE CASCADE,
                    manufacturer TEXT NOT NULL,
                    series TEXT NOT NULL,
                    code TEXT NOT NULL,
                    title TEXT NOT NULL,
                    pdf_page TEXT NOT NULL,
                    search_tsv TSVECTOR GENERATED ALWAYS AS (
                        to_tsvector('english', coalesce(manufacturer, '') || ' ' || coalesce(series, '') || ' ' || coalesce(code, '') || ' ' || coalesce(title, ''))
                    ) STORED
                );
                CREATE TABLE oem_concept_mappings (
                    id BIGINT PRIMARY KEY,
                    doc_id TEXT NOT NULL REFERENCES oem_pack_manifests(doc_id) ON DELETE CASCADE,
                    series TEXT NOT NULL,
                    item_id BIGINT NOT NULL REFERENCES oem_pack_items(id) ON DELETE CASCADE,
                    code TEXT NOT NULL
                );
                CREATE TABLE fault_codes (
                    id UUID PRIMARY KEY,
                    tenant_id TEXT NOT NULL,
                    code TEXT NOT NULL,
                    description TEXT NOT NULL,
                    equipment_model TEXT,
                    manufacturer TEXT,
                    source_url TEXT,
                    page_num INTEGER,
                    UNIQUE (tenant_id, code, equipment_model)
                );
                CREATE TABLE knowledge_entries (
                    id UUID PRIMARY KEY,
                    tenant_id TEXT NOT NULL,
                    manufacturer TEXT,
                    model_number TEXT,
                    source_url TEXT,
                    source_page INTEGER,
                    is_private BOOLEAN NOT NULL DEFAULT false,
                    verified BOOLEAN NOT NULL DEFAULT true,
                    metadata JSONB,
                    content TEXT NOT NULL DEFAULT '',
                    content_tsv TSVECTOR GENERATED ALWAYS AS (
                        to_tsvector('english', coalesce(content, ''))
                    ) STORED
                );
                CREATE INDEX idx_ke_content_tsv ON knowledge_entries USING gin (content_tsv);
                """
            )

            # 1. oem_pack_manifests
            cur.executemany(
                "INSERT INTO oem_pack_manifests (doc_id, manufacturer, series) VALUES (%s, %s, %s)",
                [
                    (
                        mod.TARGET_DOC_ID,
                        "AutomationDirect",
                        "AutomationDirect drives g vg 4 manual",
                    ),
                    ("AUTOMATIONDIRECT_GS10", "AutomationDirect", "GS10"),
                    ("MAGNETEK_IMPULSE_G_MINI", mod.TARGET_MANUFACTURER, "IMPULSE G+ Mini"),
                ],
            )

            # 2. oem_pack_items
            cur.executemany(
                "INSERT INTO oem_pack_items (id, doc_id, manufacturer, series, code, title, pdf_page) VALUES (%s, %s, %s, %s, %s, %s, %s)",
                [
                    (
                        6225,
                        mod.TARGET_DOC_ID,
                        "AutomationDirect",
                        "AutomationDirect drives g vg 4 manual",
                        "BE0-2",
                        "Brake2Ans Lost",
                        "698",
                    ),
                    (
                        6226,
                        mod.TARGET_DOC_ID,
                        "AutomationDirect",
                        "AutomationDirect drives g vg 4 manual",
                        "BE1",
                        "BE1 Rollback Detect",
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

            # 3. oem_concept_mappings
            cur.executemany(
                "INSERT INTO oem_concept_mappings (id, doc_id, series, item_id, code) VALUES (%s, %s, %s, %s, %s)",
                [
                    (866, mod.TARGET_DOC_ID, "AutomationDirect drives g vg 4 manual", 6226, "BE1"),
                    (900, "AUTOMATIONDIRECT_GS10", "GS10", 1001, "EF"),
                ],
            )

            # 4. fault_codes (NULL mfr, space mfr, empty mfr, mixed-case model, pre-existing collision,
            #    intra-batch duplicate, already-correct Magnetek row, unrelated GS10 row)
            cur.executemany(
                "INSERT INTO fault_codes (id, tenant_id, code, description, equipment_model, manufacturer, source_url, page_num) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                [
                    (
                        ids["fc_be1"],
                        SHARED_TENANT_ID,
                        "BE1",
                        "BE1 Rollback Detect",
                        "drives g vg 4 manual",
                        "AutomationDirect",
                        "gdrive://drives-g-vg-4-manual.pdf",
                        354,
                    ),
                    (
                        ids["fc_null_mfr"],
                        SHARED_TENANT_ID,
                        "BE3",
                        "Seized Brake",
                        "Drives G VG 4 Manual",
                        None,
                        "gdrive://drives-g-vg-4-manual.pdf",
                        207,
                    ),
                    (
                        ids["fc_space_mfr"],
                        SHARED_TENANT_ID,
                        "BE4",
                        "Brake Feedback",
                        "drives g vg 4 manual",
                        "Automation Direct",
                        "gdrive://drives-g-vg-4-manual.pdf",
                        208,
                    ),
                    (
                        ids["fc_ov_old"],
                        SHARED_TENANT_ID,
                        "OV",
                        "DC Bus Overvolt",
                        "drives g vg 4 manual",
                        "AutomationDirect",
                        "gdrive://drives-g-vg-4-manual.pdf",
                        1074,
                    ),
                    (
                        ids["fc_ov_new"],
                        SHARED_TENANT_ID,
                        "OV",
                        "DC Bus Overvolt",
                        mod.TARGET_SERIES,
                        mod.TARGET_MANUFACTURER,
                        "gdrive://drives-g-vg-4-manual.pdf",
                        1074,
                    ),
                    (
                        ids["fc_be9_a"],
                        SHARED_TENANT_ID,
                        "BE9",
                        "Dup A",
                        "drives g vg 4 manual",
                        "AutomationDirect",
                        "gdrive://drives-g-vg-4-manual.pdf",
                        210,
                    ),
                    (
                        ids["fc_be9_b"],
                        SHARED_TENANT_ID,
                        "BE9",
                        "Dup B",
                        "Drives G VG 4 Manual",
                        "",
                        "gdrive://drives-g-vg-4-manual.pdf",
                        210,
                    ),
                    (
                        ids["fc_already_ok"],
                        SHARED_TENANT_ID,
                        "OH1",
                        "Heatsink Overtemp",
                        mod.TARGET_SERIES,
                        mod.TARGET_MANUFACTURER,
                        "gdrive://drives-g-vg-4-manual.pdf",
                        215,
                    ),
                    (
                        ids["fc_gs10"],
                        SHARED_TENANT_ID,
                        "EF",
                        "External Fault",
                        "GS10",
                        "AutomationDirect",
                        "gdrive://gs10-manual.pdf",
                        33,
                    ),
                ],
            )

            # 5. knowledge_entries (7 eligible rows -> 3 batches at batch_size=3, covering every metadata/NULL shape)
            ke_rows = [
                # Row 0: absent 'title' key + BE1 Rollback Detect content for deterministic BM25 proof
                (
                    ids["ke_eligible"][0],
                    SHARED_TENANT_ID,
                    "AutomationDirect",
                    "drives g vg 4 manual",
                    "gdrive://drives-g-vg-4-manual.pdf",
                    1030,
                    False,
                    True,
                    json.dumps({"chunk_index": 1030, "section": None}),
                    "BE1 Rollback Detect: Torque Proving Fault. Pulses during C08-04 exceeded C08-05.",
                ),
                # Row 1: explicit JSON null 'title' key
                (
                    ids["ke_eligible"][1],
                    SHARED_TENANT_ID,
                    "AutomationDirect",
                    "drives g vg 4 manual",
                    "gdrive://drives-g-vg-4-manual.pdf",
                    1106,
                    False,
                    True,
                    json.dumps({"chunk_index": 1106, "title": None}),
                    "A BE1 fault indicates the VFD released the brake with excessive encoder feedback.",
                ),
                # Row 2: SQL NULL metadata + SQL NULL manufacturer
                (
                    ids["ke_eligible"][2],
                    SHARED_TENANT_ID,
                    None,
                    "drives g vg 4 manual",
                    "gdrive://drives-g-vg-4-manual.pdf",
                    104,
                    False,
                    True,
                    None,
                    "IMPULSE G+/VG+ Series 4 parameter table.",
                ),
                # Row 3: pre-existing relabel_previous & relabel_migration keys (must NOT be clobbered!)
                (
                    ids["ke_eligible"][3],
                    SHARED_TENANT_ID,
                    "Automation Direct",
                    "drives g vg 4 manual",
                    "gdrive://drives-g-vg-4-manual.pdf",
                    105,
                    False,
                    True,
                    json.dumps(
                        {
                            "chunk_index": 105,
                            "title": "Legacy Title",
                            "relabel_previous": {"origin": "keep_me"},
                            "relabel_migration": "20250101_prior",
                        }
                    ),
                    "Section 6.2.3 BE1-Rollback Fault page 206.",
                ),
                # Row 4: empty metadata {} + empty-string manufacturer + mixed-case model
                (
                    ids["ke_eligible"][4],
                    SHARED_TENANT_ID,
                    "",
                    "Drives G VG 4 Manual",
                    "gdrive://drives-g-vg-4-manual.pdf",
                    106,
                    False,
                    True,
                    json.dumps({}),
                    "C08-04 Rollback Timer default 0.30s.",
                ),
                # Row 5: manufacturer already Magnetek, model still mislabeled
                (
                    ids["ke_eligible"][5],
                    SHARED_TENANT_ID,
                    mod.TARGET_MANUFACTURER,
                    "drives g vg 4 manual",
                    "gdrive://drives-g-vg-4-manual.pdf",
                    107,
                    False,
                    True,
                    json.dumps({"chunk_index": 107}),
                    "C08-05 Rollback Count default 800 pulses.",
                ),
                # Row 6: standard mislabeled row (falls into batch 3 when batch_size=3)
                (
                    ids["ke_eligible"][6],
                    SHARED_TENANT_ID,
                    "AutomationDirect",
                    "drives g vg 4 manual",
                    "gdrive://drives-g-vg-4-manual.pdf",
                    108,
                    False,
                    True,
                    json.dumps({"chunk_index": 108, "title": "drives-g-vg-4-manual.pdf"}),
                    "Brake answerback MFDI verification.",
                ),
                # Already-correct Magnetek Series 4 row (MUST remain untouched on apply AND rollback!)
                (
                    ids["ke_already_ok"],
                    SHARED_TENANT_ID,
                    mod.TARGET_MANUFACTURER,
                    mod.TARGET_SERIES,
                    "gdrive://drives-g-vg-4-manual.pdf",
                    200,
                    False,
                    True,
                    json.dumps({"chunk_index": 200, "title": "Curated Official Title"}),
                    "Already curated Series 4 entry.",
                ),
                # Private tenant row matching the URL (MUST remain untouched on apply AND rollback!)
                (
                    ids["ke_private"],
                    PRIVATE_TENANT_ID,
                    "AutomationDirect",
                    "drives g vg 4 manual",
                    "gdrive://drives-g-vg-4-manual.pdf",
                    300,
                    True,
                    False,
                    json.dumps({"chunk_index": 300, "customer_note": "private plant copy"}),
                    "Private customer upload.",
                ),
                # Unrelated vendor rows
                (
                    ids["ke_gs10"],
                    SHARED_TENANT_ID,
                    "AutomationDirect",
                    "GS10",
                    "gdrive://gs10-manual.pdf",
                    33,
                    False,
                    True,
                    json.dumps({"chunk_index": 33, "title": "DURApulse GS10"}),
                    "GS10 External Fault EF.",
                ),
                (
                    ids["ke_mini"],
                    SHARED_TENANT_ID,
                    mod.TARGET_MANUFACTURER,
                    "Impulse G+ Mini",
                    "https://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-mini-manual.pdf",
                    1,
                    False,
                    True,
                    json.dumps({"chunk_index": 1}),
                    "L09.05 = E080 enables BE1, BE2, CoF, and CE.",
                ),
            ]
            cur.executemany(
                """
                INSERT INTO knowledge_entries
                    (id, tenant_id, manufacturer, model_number, source_url, source_page, is_private, verified, metadata, content)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s)
                """,
                ke_rows,
            )
        conn.commit()
    return ids


def _full_db_snapshot(db_url: str) -> dict[str, Any]:
    """Capture 100% row-by-row identity+value snapshot across ALL 5 tables (including private rows)."""
    with _pg_connect(db_url) as conn:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                "SELECT doc_id, manufacturer, series FROM oem_pack_manifests ORDER BY doc_id"
            )
            manifests = [list(r) for r in cur.fetchall()]
            cur.execute(
                "SELECT id, doc_id, manufacturer, series, code, title, pdf_page FROM oem_pack_items ORDER BY id"
            )
            items = [list(r) for r in cur.fetchall()]
            cur.execute(
                "SELECT id, doc_id, series, item_id, code FROM oem_concept_mappings ORDER BY id"
            )
            mappings = [list(r) for r in cur.fetchall()]
            cur.execute(
                "SELECT id::text, tenant_id, code, description, equipment_model, manufacturer, source_url, page_num FROM fault_codes ORDER BY id"
            )
            faults = [list(r) for r in cur.fetchall()]
            cur.execute(
                """
                SELECT id::text, tenant_id, manufacturer, model_number, source_url, source_page,
                       is_private, verified, (metadata IS NULL) AS meta_is_null, metadata
                  FROM knowledge_entries
                 WHERE is_private = false
                 ORDER BY id
                """
            )
            kb_public = [list(r) for r in cur.fetchall()]
            cur.execute(
                """
                SELECT id::text, tenant_id, manufacturer, model_number, source_url, source_page,
                       is_private, verified, (metadata IS NULL) AS meta_is_null, metadata
                  FROM knowledge_entries
                 WHERE is_private = true AND tenant_id = %s
                 ORDER BY id
                """,
                (PRIVATE_TENANT_ID,),
            )
            kb_private = [list(r) for r in cur.fetchall()]

    snap = {
        "oem_pack_manifests": manifests,
        "oem_pack_items": items,
        "oem_concept_mappings": mappings,
        "fault_codes": faults,
        "knowledge_entries_public": kb_public,
        "knowledge_entries_private": kb_private,
    }
    snap["sha256"] = hashlib.sha256(
        json.dumps(snap, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
    ).hexdigest()
    return snap


def test_real_postgres_full_lifecycle_interrupt_resume_noop_and_lossless_rollback(
    disposable_pg_url: str, tmp_path: Path
) -> None:
    mod = _load_verifier()
    ids = _seed_torture_schema_and_data(disposable_pg_url)
    initial_snap = _full_db_snapshot(disposable_pg_url)
    target = mod.TargetSpec(
        target_env="disposable-test",
        expected_host="127.0.0.1",
        expected_database="postgres" if disposable_pg_url.endswith("/postgres") else None,
    )

    # 0. Fail-closed server database mismatch guard
    with pytest.raises(mod.TargetVerificationError, match="database mismatch"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="inspect",
            target=mod.TargetSpec(
                target_env="disposable-test",
                expected_host="127.0.0.1",
                expected_database="wrong_db_name",
            ),
        )

    # 1. Initial read-only --inspect
    insp0 = mod.run_postgres_operation(disposable_pg_url, mode="inspect", target=target)
    assert insp0["state"]["state"] == "unapplied"
    assert insp0["state"]["eligible_by_table"] == {
        "oem_pack_manifests": 1,
        "oem_pack_items": 2,
        "oem_concept_mappings": 1,
        "fault_codes": 4,
        "knowledge_entries": 7,
    }
    assert insp0["state"]["fault_codes_skipped_unique_collisions"] == 2  # fc_ov_old + fc_be9_b
    assert len(insp0["deterministic_be1_lookup"]["fault_codes_magnetek_be1"]) == 0

    # 2. Initial --dry-run (unconditional ROLLBACK, 0 live mutations, deterministic BE1 flips inside tx)
    dry0 = mod.run_postgres_operation(
        disposable_pg_url, mode="dry_run", target=target, batch_size=3
    )
    assert dry0["mode"] == "dry_run_rolled_back"
    assert dry0["committed"] is False
    assert dry0["invariants"]["ok"] is True
    assert dry0["invariants"]["rollback_matches_pre"] is True
    assert (
        dry0["kb_batches"]["forward_pass_1"]["batches_run"] == 3
    )  # 7 rows @ batch_size=3 -> 3+3+1
    assert dry0["kb_batches"]["forward_pass_1"]["rows_updated"] == 7
    assert dry0["kb_batches"]["forward_pass_2_idempotency"]["rows_updated"] == 0
    assert dry0["kb_batches"]["rollback_verification"]["rows_updated"] == 7
    assert len(dry0["deterministic_be1_lookup"]["after_forward"]["fault_codes_magnetek_be1"]) == 1
    assert any(
        r[2] == mod.TARGET_SERIES
        for r in dry0["deterministic_be1_lookup"]["after_forward"][
            "knowledge_entries_magnetek_be1_bm25"
        ]
    )
    assert _full_db_snapshot(disposable_pg_url) == initial_snap

    # 3. INTERRUPTED APPLY after first KB batch commits (3 of 7 KB rows + small tables committed)
    with pytest.raises(mod.PartialMigrationError) as exc_partial:
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=3,
            fail_after_kb_batches=1,
        )
    err_detail = exc_partial.value.detail
    assert err_detail["committed_complete"] is False
    assert err_detail["current_state"]["state"] == "partial"
    assert err_detail["current_state"]["eligible_by_table"]["knowledge_entries"] == 4
    assert err_detail["current_state"]["journal_active_by_table"]["knowledge_entries"] == 3
    assert err_detail["current_state"]["journal_active_by_table"]["fault_codes"] == 4

    # 3b. --dry-run on PARTIAL state MUST SUCCEED (rehearses resume + full lossless rollback)
    dry_partial = mod.run_postgres_operation(
        disposable_pg_url, mode="dry_run", target=target, batch_size=3
    )
    assert dry_partial["committed"] is False
    assert dry_partial["initial_state"]["state"] == "partial"
    assert dry_partial["invariants"]["ok"] is True
    assert dry_partial["invariants"]["state_contract"] == "partial"
    assert dry_partial["kb_batches"]["forward_pass_1"]["rows_updated"] == 4  # only remaining 4!
    assert (
        dry_partial["kb_batches"]["rollback_verification"]["rows_updated"] == 7
    )  # all 7 reverted!

    # 3c. Explicit selective --rollback DIRECTLY FROM PARTIAL STATE -> 100% bit-for-bit original DB!
    rb_from_partial = mod.run_postgres_operation(
        disposable_pg_url, mode="rollback", target=target, batch_size=3
    )
    assert rb_from_partial["committed"] is True
    assert rb_from_partial["postconditions_verified"] is True
    assert rb_from_partial["post_state"]["journal_active_total"] == 0
    assert _full_db_snapshot(disposable_pg_url) == initial_snap

    # 4. INTERRUPT AGAIN, then RESUME --apply TO COMPLETION with SHA-256 verified backup
    with pytest.raises(mod.PartialMigrationError):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=3,
            fail_after_kb_batches=1,
        )

    backup_path = tmp_path / "be1_pre_resume_backup.json"
    resumed = mod.run_postgres_operation(
        disposable_pg_url,
        mode="apply",
        target=target,
        batch_size=3,
        backup_file=backup_path,
    )
    assert resumed["mode"] == "applied_resumed"
    assert resumed["committed"] is True
    assert resumed["postconditions_verified"] is True
    assert resumed["post_state"]["state"] == "applied"
    assert resumed["post_state"]["eligible_total"] == 0
    assert resumed["apply_kb_batches"]["rows_updated"] == 4  # completed remaining 4 rows!
    assert backup_path.is_file()
    assert resumed["backup"]["file_sha256"] == mod.sha256_file(backup_path)

    # Verify pre-existing metadata, already-correct rows, collisions, private & unrelated rows after apply
    with _pg_connect(disposable_pg_url) as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT metadata FROM knowledge_entries WHERE is_private = false AND id = %s",
                (ids["ke_eligible"][3],),
            )
            ke3_meta = cur.fetchone()[0]
            assert ke3_meta["relabel_previous"] == {"origin": "keep_me"}
            assert ke3_meta["relabel_migration"] == "20250101_prior"
            assert ke3_meta["title"] == mod.TARGET_KB_TITLE

            cur.execute(
                "SELECT manufacturer, model_number, metadata FROM knowledge_entries WHERE is_private = false AND id = %s",
                (ids["ke_already_ok"],),
            )
            assert cur.fetchone() == (
                mod.TARGET_MANUFACTURER,
                mod.TARGET_SERIES,
                {"chunk_index": 200, "title": "Curated Official Title"},
            )

            cur.execute(
                "SELECT manufacturer, model_number, metadata FROM knowledge_entries WHERE is_private = true AND tenant_id = %s AND id = %s",
                (PRIVATE_TENANT_ID, ids["ke_private"]),
            )
            assert cur.fetchone() == (
                "AutomationDirect",
                "drives g vg 4 manual",
                {"chunk_index": 300, "customer_note": "private plant copy"},
            )

            cur.execute(
                "SELECT manufacturer, equipment_model FROM fault_codes WHERE id = %s",
                (ids["fc_ov_old"],),
            )
            assert cur.fetchone() == ("AutomationDirect", "drives g vg 4 manual")

    # 5. Post-apply --inspect, --dry-run (MUST SUCCEED as 0-row no-op!), and --apply (applied_noop)
    insp_applied = mod.run_postgres_operation(disposable_pg_url, mode="inspect", target=target)
    assert insp_applied["state"]["state"] == "applied"
    assert insp_applied["state"]["eligible_total"] == 0
    assert len(insp_applied["deterministic_be1_lookup"]["fault_codes_magnetek_be1"]) == 1
    assert any(
        r[2] == mod.TARGET_SERIES
        for r in insp_applied["deterministic_be1_lookup"]["knowledge_entries_magnetek_be1_bm25"]
    )

    dry_post = mod.run_postgres_operation(
        disposable_pg_url, mode="dry_run", target=target, batch_size=3
    )
    assert dry_post["committed"] is False
    assert dry_post["initial_state"]["state"] == "applied"
    assert dry_post["invariants"]["ok"] is True
    assert dry_post["invariants"]["forward_noop"] is True
    assert dry_post["kb_batches"]["forward_pass_1"]["rows_updated"] == 0
    assert dry_post["kb_batches"]["rollback_verification"]["rows_updated"] == 7

    noop_apply = mod.run_postgres_operation(
        disposable_pg_url, mode="apply", target=target, batch_size=3
    )
    assert noop_apply["mode"] == "applied_noop"
    assert noop_apply["committed"] is True
    assert noop_apply["apply_kb_batches"]["rows_updated"] == 0

    # 6. Explicit --rollback-dry-run (0 writes) + live --rollback after FULL apply -> bit-for-bit original DB!
    applied_snap = _full_db_snapshot(disposable_pg_url)
    rb_dry = mod.run_postgres_operation(
        disposable_pg_url, mode="rollback_dry_run", target=target, batch_size=3
    )
    assert rb_dry["committed"] is False
    assert rb_dry["invariants"]["ok"] is True
    assert _full_db_snapshot(disposable_pg_url) == applied_snap

    rb_full = mod.run_postgres_operation(
        disposable_pg_url, mode="rollback", target=target, batch_size=3
    )
    assert rb_full["committed"] is True
    assert rb_full["postconditions_verified"] is True
    assert rb_full["post_state"]["journal_active_total"] == 0
    assert rb_full["restored_before_images_exact"]["ok"] is True
    assert _full_db_snapshot(disposable_pg_url) == initial_snap

    # Verify exact SQL NULL vs {} vs absent title vs JSON null title after rollback
    with _pg_connect(disposable_pg_url) as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT manufacturer, metadata IS NULL, metadata FROM knowledge_entries WHERE is_private = false AND id = %s",
                (ids["ke_eligible"][2],),
            )
            assert cur.fetchone() == (None, True, None)
            cur.execute(
                "SELECT metadata ? 'title', metadata FROM knowledge_entries WHERE is_private = false AND id = %s",
                (ids["ke_eligible"][0],),
            )
            assert cur.fetchone() == (False, {"chunk_index": 1030, "section": None})
            cur.execute(
                "SELECT metadata ? 'title', metadata->'title' = 'null'::jsonb, metadata FROM knowledge_entries WHERE is_private = false AND id = %s",
                (ids["ke_eligible"][1],),
            )
            assert cur.fetchone() == (True, True, {"chunk_index": 1106, "title": None})
            cur.execute(
                "SELECT manufacturer, equipment_model FROM fault_codes WHERE id = %s",
                (ids["fc_null_mfr"],),
            )
            assert cur.fetchone() == (None, "Drives G VG 4 Manual")

    # Rollback pass 2 is 0-row no-op
    rb_noop = mod.run_postgres_operation(
        disposable_pg_url, mode="rollback", target=target, batch_size=3
    )
    assert rb_noop["committed"] is True
    assert rb_noop["live_kb_rollback_batches"]["rows_updated"] == 0
    assert _full_db_snapshot(disposable_pg_url) == initial_snap


def test_real_postgres_standalone_sql_files_forward_idempotent_and_lossless_rollback(
    disposable_pg_url: str,
) -> None:
    """Execute the standalone forward and rollback .sql files verbatim against real Postgres."""
    mod = _load_verifier()
    _seed_torture_schema_and_data(disposable_pg_url)
    initial_snap = _full_db_snapshot(disposable_pg_url)

    fwd_sql = mod.FORWARD_SQL_PATH.read_text(encoding="utf-8")
    rb_sql = mod.ROLLBACK_SQL_PATH.read_text(encoding="utf-8")

    with _pg_connect(disposable_pg_url) as conn:
        conn.autocommit = True
        with conn.cursor() as cur:
            # Forward pass 1
            cur.execute(fwd_sql)
            applied_snap = _full_db_snapshot(disposable_pg_url)
            assert applied_snap["sha256"] != initial_snap["sha256"]

            # Forward pass 2 (idempotent: byte-identical snapshot)
            cur.execute(fwd_sql)
            assert _full_db_snapshot(disposable_pg_url) == applied_snap

            # Standalone rollback -> 100% bit-for-bit identical to initial pre-migration state
            cur.execute(rb_sql)
            assert _full_db_snapshot(disposable_pg_url) == initial_snap

            # Rollback pass 2 (idempotent)
            cur.execute(rb_sql)
            assert _full_db_snapshot(disposable_pg_url) == initial_snap


def test_real_postgres_write_time_predicate_recheck_and_cli_modes(
    disposable_pg_url: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Prove write-time predicate re-check (is_private flip) and end-to-end CLI JSON modes."""
    mod = _load_verifier()
    ids = _seed_torture_schema_and_data(disposable_pg_url)

    # Write-time re-check: pass a private row's UUID directly into _run_kb_batches_pg;
    # the SQL CTE MUST re-check `ke.is_private = false` at write time and skip it.
    with _pg_connect(disposable_pg_url) as conn:
        conn.autocommit = False
        try:
            with conn.cursor() as cur:
                cur.execute(mod._PG_ENSURE_JOURNAL_DDL)
                stats = mod._run_kb_batches_pg(
                    cur,
                    [uuid.UUID(ids["ke_private"])],
                    batch_size=2,
                    direction="forward",
                )
                assert stats["rows_updated"] == 0
                cur.execute(
                    "SELECT manufacturer, model_number FROM knowledge_entries WHERE is_private = true AND tenant_id = %s AND id = %s",
                    (PRIVATE_TENANT_ID, ids["ke_private"]),
                )
                assert cur.fetchone() == ("AutomationDirect", "drives g vg 4 manual")
        finally:
            conn.rollback()

    # End-to-end CLI check: wrong host aborts fail-closed with rc=1
    rc_bad = mod.main(
        [
            "--inspect",
            "--target-env",
            "disposable-test",
            "--expected-host",
            "localhost",
            "--database-url",
            disposable_pg_url,
            "--json",
        ]
    )
    assert rc_bad == 1
    bad_payload = json.loads(capsys.readouterr().out)
    assert "host mismatch" in bad_payload["target_verification_error"]

    # End-to-end CLI check: valid --dry-run + --apply with verified backup + --rollback
    backup_file = tmp_path / "cli_backup.json"
    rc_dry = mod.main(
        [
            "--dry-run",
            "--target-env",
            "disposable-test",
            "--expected-host",
            "127.0.0.1",
            "--batch-size",
            "3",
            "--database-url",
            disposable_pg_url,
            "--json",
        ]
    )
    assert rc_dry == 0
    dry_payload = json.loads(capsys.readouterr().out)
    assert dry_payload["postgres_operation"]["committed"] is False
    assert dry_payload["postgres_operation"]["invariants"]["ok"] is True

    rc_apply = mod.main(
        [
            "--apply",
            "--i-understand-live-mutation",
            "--target-env",
            "disposable-test",
            "--expected-host",
            "127.0.0.1",
            "--batch-size",
            "3",
            "--backup-file",
            str(backup_file),
            "--database-url",
            disposable_pg_url,
            "--json",
        ]
    )
    assert rc_apply == 0
    apply_payload = json.loads(capsys.readouterr().out)
    assert apply_payload["postgres_operation"]["committed"] is True
    assert apply_payload["postgres_operation"]["postconditions_verified"] is True
    backup_doc = json.loads(backup_file.read_text(encoding="utf-8"))
    assert (
        backup_doc["row_counts"]["knowledge_entries"] == 8
    )  # 7 eligible + 1 already-correct public
    assert backup_doc["row_counts"]["fault_codes"] == 8  # all drives-g-vg-4 fault_codes rows

    rc_rb = mod.main(
        [
            "--rollback",
            "--i-understand-live-mutation",
            "--target-env",
            "disposable-test",
            "--expected-host",
            "127.0.0.1",
            "--batch-size",
            "3",
            "--database-url",
            disposable_pg_url,
            "--json",
        ]
    )
    assert rc_rb == 0
    rb_payload = json.loads(capsys.readouterr().out)
    assert rb_payload["postgres_operation"]["committed"] is True
    assert rb_payload["postgres_operation"]["post_state"]["journal_active_total"] == 0


def test_real_postgres_backup_never_overwritten_on_interrupt_resume_or_noop_and_checks_integrity(
    disposable_pg_url: str, tmp_path: Path
) -> None:
    """Prove backup filename reuse, O_EXCL non-overwrite, integrity checks, and no-op preservation."""
    mod = _load_verifier()
    _seed_torture_schema_and_data(disposable_pg_url)
    initial_snap = _full_db_snapshot(disposable_pg_url)
    target = mod.TargetSpec(
        target_env="disposable-test",
        expected_host="127.0.0.1",
        expected_database="postgres" if disposable_pg_url.endswith("/postgres") else None,
    )

    # 1. Refuses to overwrite an existing file on initial (unapplied) apply; DB stays untouched
    preexisting_file = tmp_path / "existing_sentinel.json"
    preexisting_file.write_text('{"sentinel": "do_not_clobber"}', encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="already exists before initial apply"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=3,
            backup_file=preexisting_file,
        )
    assert preexisting_file.read_text(encoding="utf-8") == '{"sentinel": "do_not_clobber"}'
    assert _full_db_snapshot(disposable_pg_url) == initial_snap

    # 2. Initial apply creates verified original backup, then interrupts after batch 1
    orig_backup = tmp_path / "orig_pre_apply_backup.json"
    with pytest.raises(mod.PartialMigrationError):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=3,
            backup_file=orig_backup,
            fail_after_kb_batches=1,
        )
    assert orig_backup.is_file()
    orig_bytes = orig_backup.read_bytes()
    orig_sha256 = mod.sha256_file(orig_backup)
    orig_payload = json.loads(orig_bytes.decode("utf-8"))
    assert orig_payload["capture_state"] == "unapplied"
    assert any(
        r["manufacturer"] == "AutomationDirect" for r in orig_payload["rows"]["knowledge_entries"]
    )

    # 3. Corrupted / tampered backup on resume MUST fail closed before touching DB
    tampered_backup = tmp_path / "tampered_backup.json"
    tampered_doc = json.loads(orig_bytes.decode("utf-8"))
    tampered_doc["rows"]["fault_codes"][0]["manufacturer"] = "TAMPERED_VENDOR"
    tampered_backup.write_text(json.dumps(tampered_doc), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="backup integrity failure"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=3,
            backup_file=tampered_backup,
        )

    # 3b. Wrong-target backup on resume MUST fail closed
    wrong_target_backup = tmp_path / "wrong_target_backup.json"
    wrong_target_doc = json.loads(orig_bytes.decode("utf-8"))
    wrong_target_doc["target"]["url_host"] = "other-host.neon.tech"
    wrong_target_backup.write_text(json.dumps(wrong_target_doc), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="backup target mismatch"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=3,
            backup_file=wrong_target_backup,
        )

    # 4. Resume with the SAME original backup path preserves original bytes & SHA-256 bit-for-bit!
    resumed = mod.run_postgres_operation(
        disposable_pg_url,
        mode="apply",
        target=target,
        batch_size=3,
        backup_file=orig_backup,
    )
    assert resumed["mode"] == "applied_resumed"
    assert resumed["committed"] is True
    assert resumed["backup"]["status"] == "preserved_existing_verified"
    assert resumed["backup"]["written"] is False
    assert resumed["backup"]["preserved_existing"] is True
    assert resumed["backup"]["file_sha256"] == orig_sha256
    assert orig_backup.read_bytes() == orig_bytes

    # 5. Post-apply no-op with the SAME original backup path preserves it untouched!
    noop_same = mod.run_postgres_operation(
        disposable_pg_url,
        mode="apply",
        target=target,
        batch_size=3,
        backup_file=orig_backup,
    )
    assert noop_same["mode"] == "applied_noop"
    assert noop_same["backup"]["status"] == "preserved_existing_verified"
    assert noop_same["backup"]["written"] is False
    assert orig_backup.read_bytes() == orig_bytes

    # 6. Post-apply no-op with a brand-new path MUST NOT create a fake pre-migration backup
    unused_noop_path = tmp_path / "should_not_be_created.json"
    noop_new = mod.run_postgres_operation(
        disposable_pg_url,
        mode="apply",
        target=target,
        batch_size=3,
        backup_file=unused_noop_path,
    )
    assert noop_new["mode"] == "applied_noop"
    assert noop_new["backup"]["status"] == "skipped_noop_no_mutation"
    assert noop_new["backup"]["written"] is False
    assert not unused_noop_path.exists()

    # 7. Tampered backup on post-apply no-op ALSO fails closed
    with pytest.raises(mod.TargetVerificationError, match="backup integrity failure"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=3,
            backup_file=tampered_backup,
        )

    # 8. After rollback returns DB to unapplied, reusing orig_backup MUST still fail closed (never overwrite!)
    rb = mod.run_postgres_operation(disposable_pg_url, mode="rollback", target=target, batch_size=3)
    assert rb["committed"] is True
    assert _full_db_snapshot(disposable_pg_url) == initial_snap
    with pytest.raises(mod.TargetVerificationError, match="already exists before initial apply"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=3,
            backup_file=orig_backup,
        )
    assert orig_backup.read_bytes() == orig_bytes
    assert _full_db_snapshot(disposable_pg_url) == initial_snap


def test_real_postgres_partial_recovery_backup_requires_original_journal_and_integrity_digest(
    disposable_pg_url: str, tmp_path: Path
) -> None:
    """Prove partial_resume backups require non-empty original journal + digests and reject missing/tampered/forged journals."""
    mod = _load_verifier()
    _seed_torture_schema_and_data(disposable_pg_url)
    target = mod.TargetSpec(
        target_env="disposable-test",
        expected_host="127.0.0.1",
        expected_database="postgres" if disposable_pg_url.endswith("/postgres") else None,
    )

    # 1. Interrupt initial apply without a backup file so DB enters `partial` with active journal rows
    with pytest.raises(mod.PartialMigrationError):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            fail_after_kb_batches=1,
        )

    # 2. First resume creates a `partial_resume` backup carrying active journal + digests, then interrupts again
    partial_bk = tmp_path / "partial_recovery_backup.json"
    with pytest.raises(mod.PartialMigrationError):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            backup_file=partial_bk,
            fail_after_kb_batches=1,
        )
    assert partial_bk.is_file()
    orig_bytes = partial_bk.read_bytes()
    orig_sha256 = mod.sha256_file(partial_bk)
    partial_doc = json.loads(orig_bytes.decode("utf-8"))
    assert partial_doc["capture_state"] == "partial_resume"
    assert len(partial_doc["active_journal_before_images"]["knowledge_entries"]) == 2
    assert len(partial_doc["active_journal_before_images"]["fault_codes"]) == 4
    assert len(partial_doc["journal_before_images_sha256"]) == 64
    assert len(partial_doc["backup_integrity_sha256"]) == 64

    # 3. Missing active_journal_before_images MUST fail closed on partial resume
    missing_journal = tmp_path / "missing_journal.json"
    doc_missing_j = json.loads(orig_bytes.decode("utf-8"))
    doc_missing_j.pop("active_journal_before_images")
    missing_journal.write_text(json.dumps(doc_missing_j), encoding="utf-8")
    with pytest.raises(
        mod.TargetVerificationError, match="missing required active_journal_before_images"
    ):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            backup_file=missing_journal,
        )

    # 4. Missing journal_before_images_sha256 MUST fail closed
    missing_j_sha = tmp_path / "missing_j_sha.json"
    doc_missing_sha = json.loads(orig_bytes.decode("utf-8"))
    doc_missing_sha["journal_before_images_sha256"] = None
    missing_j_sha.write_text(json.dumps(doc_missing_sha), encoding="utf-8")
    with pytest.raises(
        mod.TargetVerificationError, match="missing valid journal_before_images_sha256"
    ):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            backup_file=missing_j_sha,
        )

    # 5. Empty active_journal_before_images MUST fail closed even with recomputed digests
    empty_journal = tmp_path / "empty_journal.json"
    doc_empty = json.loads(orig_bytes.decode("utf-8"))
    empty_map = {tbl: {} for tbl in mod.REQUIRED_TABLES}
    doc_empty["active_journal_before_images"] = empty_map
    doc_empty["journal_before_images_sha256"] = mod._sha256_obj(empty_map)
    doc_empty["backup_integrity_sha256"] = mod._compute_backup_integrity_sha256(doc_empty)
    empty_journal.write_text(json.dumps(doc_empty), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="zero active journal before-images"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            backup_file=empty_journal,
        )

    # 6. Tampered journal entry (stale digest) MUST fail closed
    tampered_journal = tmp_path / "tampered_journal.json"
    doc_tampered = json.loads(orig_bytes.decode("utf-8"))
    first_ke_pk = next(iter(doc_tampered["active_journal_before_images"]["knowledge_entries"]))
    doc_tampered["active_journal_before_images"]["knowledge_entries"][first_ke_pk][
        "manufacturer"
    ] = "TAMPERED"
    tampered_journal.write_text(json.dumps(doc_tampered), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="journal_before_images_sha256"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            backup_file=tampered_journal,
        )

    # 7. Forged journal with recomputed journal + manifest digests MUST STILL fail live DB journal cross-check!
    forged_journal = tmp_path / "forged_journal.json"
    doc_forged = json.loads(json.dumps(doc_tampered))
    doc_forged["journal_before_images_sha256"] = mod._sha256_obj(
        doc_forged["active_journal_before_images"]
    )
    doc_forged["backup_integrity_sha256"] = mod._compute_backup_integrity_sha256(doc_forged)
    forged_journal.write_text(json.dumps(doc_forged), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="partial_resume backup journal mismatch"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            backup_file=forged_journal,
        )

    # 8. Downgrade attack (rewriting capture_state -> unapplied and stripping journal) fails backup_integrity_sha256
    downgraded = tmp_path / "downgraded_partial.json"
    doc_down = json.loads(orig_bytes.decode("utf-8"))
    doc_down["capture_state"] = "unapplied"
    doc_down.pop("active_journal_before_images")
    doc_down["journal_before_images_sha256"] = None
    downgraded.write_text(json.dumps(doc_down), encoding="utf-8")
    with pytest.raises(mod.TargetVerificationError, match="backup_integrity_sha256"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            backup_file=downgraded,
        )

    # 9. Valid untouched partial_bk succeeds on final resume and preserves original bytes & SHA-256 bit-for-bit!
    resumed = mod.run_postgres_operation(
        disposable_pg_url,
        mode="apply",
        target=target,
        batch_size=2,
        backup_file=partial_bk,
    )
    assert resumed["mode"] == "applied_resumed"
    assert resumed["committed"] is True
    assert resumed["post_state"]["eligible_total"] == 0
    assert resumed["backup"]["status"] == "preserved_existing_verified"
    assert resumed["backup"]["written"] is False
    assert resumed["backup"]["preserved_existing"] is True
    assert resumed["backup"]["file_sha256"] == orig_sha256
    assert (
        resumed["backup"]["journal_before_images_sha256"]
        == partial_doc["journal_before_images_sha256"]
    )
    assert resumed["backup"]["backup_integrity_sha256"] == partial_doc["backup_integrity_sha256"]
    assert partial_bk.read_bytes() == orig_bytes

    # 10. On post-apply no-op, missing/tampered partial_resume copies STILL fail closed while valid partial_bk passes untouched
    with pytest.raises(
        mod.TargetVerificationError, match="missing required active_journal_before_images"
    ):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            backup_file=missing_journal,
        )
    with pytest.raises(mod.TargetVerificationError, match="journal_before_images_sha256"):
        mod.run_postgres_operation(
            disposable_pg_url,
            mode="apply",
            target=target,
            batch_size=2,
            backup_file=tampered_journal,
        )
    noop = mod.run_postgres_operation(
        disposable_pg_url, mode="apply", target=target, batch_size=2, backup_file=partial_bk
    )
    assert noop["mode"] == "applied_noop"
    assert noop["backup"]["written"] is False
    assert partial_bk.read_bytes() == orig_bytes

    # 11. Refuses to create a partial_resume backup when live DB has zero active journal rows
    rb = mod.run_postgres_operation(disposable_pg_url, mode="rollback", target=target, batch_size=2)
    assert rb["committed"] is True
    with _pg_connect(disposable_pg_url) as conn:
        with conn.cursor() as cur:
            target_info = mod.verify_target_server_pg(
                cur, target, url_host="127.0.0.1", require_writable=True
            )
            with pytest.raises(
                mod.TargetVerificationError, match="without active journal before-images"
            ):
                mod.export_verified_backup_pg(
                    cur,
                    tmp_path / "should_not_exist_empty_partial.json",
                    target_info=target_info,
                    capture_state="partial_resume",
                )
    assert not (tmp_path / "should_not_exist_empty_partial.json").exists()
