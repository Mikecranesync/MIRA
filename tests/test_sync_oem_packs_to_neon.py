"""Unit tests for tools/sync_oem_packs_to_neon.py."""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
from pathlib import Path

import pytest

_MOD_PATH = Path(__file__).resolve().parents[1] / "tools" / "sync_oem_packs_to_neon.py"
_SPEC = importlib.util.spec_from_file_location("sync_oem_packs_to_neon", _MOD_PATH)
assert _SPEC and _SPEC.loader
sync_mod = importlib.util.module_from_spec(_SPEC)
sys.modules["sync_oem_packs_to_neon"] = sync_mod
_SPEC.loader.exec_module(sync_mod)


def _make_sample_db(path: Path) -> Path:
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE pack_manifests (
            doc_id TEXT PRIMARY KEY,
            manufacturer TEXT,
            series TEXT,
            pdf_sha256 TEXT,
            trust_tier TEXT,
            source_file TEXT
        );
        CREATE TABLE pack_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            manufacturer TEXT,
            series TEXT,
            kind TEXT NOT NULL,
            code TEXT,
            title TEXT,
            body TEXT,
            pdf_page TEXT,
            printed_page TEXT,
            excerpt TEXT,
            provenance_tier TEXT,
            concepts TEXT DEFAULT ''
        );
        CREATE TABLE canonical_concepts (
            concept_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            label TEXT NOT NULL
        );
        CREATE TABLE concept_mappings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            concept_id TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            series TEXT NOT NULL,
            item_id INTEGER NOT NULL,
            code TEXT NOT NULL,
            title TEXT NOT NULL,
            page_ref TEXT,
            excerpt TEXT,
            provenance_tier TEXT
        );
        INSERT INTO pack_manifests VALUES
            ('MAGNETEK_G_MINI', 'Magnetek', 'IMPULSE G+ Mini', 'abc123', 'colab_verified', 'gmini.pdf');
        INSERT INTO pack_items VALUES
            (1, 'MAGNETEK_G_MINI', 'Magnetek', 'IMPULSE G+ Mini', 'fault', 'OC',
             'Overcurrent', 'Output current exceeded limit.', '41', '4-3',
             'OC Overcurrent', 'colab_verified', 'fault:overcurrent');
        INSERT INTO canonical_concepts VALUES
            ('fault:overcurrent', 'fault', 'Overcurrent');
        INSERT INTO concept_mappings VALUES
            (10, 'fault:overcurrent', 'MAGNETEK_G_MINI', 'IMPULSE G+ Mini', 1, 'OC',
             'Overcurrent', 'p.41', 'OC Overcurrent', 'colab_verified');
        """
    )
    conn.commit()
    conn.close()
    return path


def test_load_sqlite_snapshot_reads_all_four_tables(tmp_path: Path) -> None:
    db = _make_sample_db(tmp_path / "packs.db")
    snap = sync_mod.load_sqlite_snapshot(db)
    assert len(snap.manifests) == 1
    assert len(snap.items) == 1
    assert snap.items[0][2] == "Magnetek"
    assert len(snap.concepts) == 1
    assert len(snap.mappings) == 1


def test_main_dry_run_prints_counts(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    db = _make_sample_db(tmp_path / "packs.db")
    rc = sync_mod.main(["--sqlite-path", str(db), "--dry-run"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["mode"] == "dry_run"
    assert payload["manifests"] == 1
    assert payload["items"] == 1
    assert payload["concepts"] == 1
    assert payload["mappings"] == 1


def test_main_errors_cleanly_without_neon_dsn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = _make_sample_db(tmp_path / "packs.db")
    monkeypatch.delenv("NEON_DATABASE_URL", raising=False)
    rc = sync_mod.main(["--sqlite-path", str(db)])
    assert rc == 2


def test_validate_snapshot_rejects_dangling_mapping_item_id() -> None:
    bad = sync_mod.PackSnapshot(
        manifests=[("DOC1", "Magnetek", "G+ Mini", "sha", "colab_verified", "g.pdf")],
        items=[
            (
                1,
                "DOC1",
                "Magnetek",
                "G+ Mini",
                "fault",
                "OC",
                "Overcurrent",
                "body",
                "41",
                "4-3",
                "ex",
                "colab_verified",
                "",
            )
        ],
        concepts=[("fault:overcurrent", "fault", "Overcurrent")],
        mappings=[
            (
                10,
                "fault:overcurrent",
                "DOC1",
                "G+ Mini",
                999,
                "OC",
                "Overcurrent",
                "p.41",
                "ex",
                "colab_verified",
            )
        ],
    )
    with pytest.raises(ValueError, match="missing item_id 999"):
        sync_mod.validate_snapshot(bad)


def test_validate_snapshot_rejects_empty_build(tmp_path: Path) -> None:
    """F5: an empty SQLite build must fail validation and never erase live rows."""
    empty = sync_mod.PackSnapshot(manifests=[], items=[], concepts=[], mappings=[])
    with pytest.raises(ValueError, match="no pack_manifests"):
        sync_mod.validate_snapshot(empty)

    db = tmp_path / "empty.db"
    conn = sqlite3.connect(db)
    conn.executescript(
        """
        CREATE TABLE pack_manifests (doc_id TEXT, manufacturer TEXT, series TEXT, pdf_sha256 TEXT, trust_tier TEXT, source_file TEXT);
        CREATE TABLE pack_items (id INT, doc_id TEXT, manufacturer TEXT, series TEXT, kind TEXT, code TEXT, title TEXT, body TEXT, pdf_page TEXT, printed_page TEXT, excerpt TEXT, provenance_tier TEXT, concepts TEXT);
        CREATE TABLE canonical_concepts (concept_id TEXT, kind TEXT, label TEXT);
        CREATE TABLE concept_mappings (id INT, concept_id TEXT, doc_id TEXT, series TEXT, item_id INT, code TEXT, title TEXT, page_ref TEXT, excerpt TEXT, provenance_tier TEXT);
        """
    )
    conn.commit()
    conn.close()
    assert sync_mod.main(["--sqlite-path", str(db), "--dry-run"]) == 1


def test_dry_run_rejects_dangling_references(tmp_path: Path) -> None:
    """F7: --dry-run must validate references and exit non-zero on dangling links."""
    db = _make_sample_db(tmp_path / "dangling.db")
    conn = sqlite3.connect(db)
    conn.execute("UPDATE concept_mappings SET item_id = 999 WHERE id = 10")
    conn.commit()
    conn.close()
    assert sync_mod.main(["--sqlite-path", str(db), "--dry-run"]) == 1


def test_sync_acquires_advisory_lock_before_delete() -> None:
    """F3: publication must acquire pg_advisory_xact_lock before the first DELETE."""
    src = _MOD_PATH.read_text(encoding="utf-8")
    lock_pos = src.index("pg_advisory_xact_lock")
    delete_pos = src.index("DELETE FROM oem_concept_mappings")
    assert lock_pos < delete_pos
    assert "DELETE FROM oem_pack_approvals" not in src


def test_partial_build_cannot_shrink_published_catalog_without_allow_shrink(tmp_path: Path) -> None:
    """F5: a referentially valid 1-doc build must fail before DELETE when live DB has more rows."""
    db = _make_sample_db(tmp_path / "partial.db")
    snap = sync_mod.load_sqlite_snapshot(db)

    executed: list[str] = []

    class FakeCursor:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, sql: str, _params=None) -> None:
            executed.append(sql.strip())

        def fetchone(self):
            # Seeded multi-document live catalog (5 manifests, 50 items, 10 concepts, 20 mappings)
            return (5, 50, 10, 20)

    class FakeConn:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def cursor(self):
            return FakeCursor()

        def close(self) -> None:
            pass

    with pytest.raises(ValueError, match="Refusing to replace live OEM catalog"):
        sync_mod.sync_snapshot_to_postgres(
            snap,
            "postgres://unused",
            connect_fn=lambda _dsn: FakeConn(),
            execute_values_fn=lambda *_a, **_kw: None,
        )
    assert not any(sql.startswith("DELETE ") for sql in executed)

    # Explicit --allow-shrink authorizes an intentional catalog reduction.
    result = sync_mod.sync_snapshot_to_postgres(
        snap,
        "postgres://unused",
        allow_shrink=True,
        connect_fn=lambda _dsn: FakeConn(),
        execute_values_fn=lambda *_a, **_kw: None,
    )
    assert result["manifests"] == 1
    assert any(sql.startswith("DELETE FROM oem_pack_manifests") for sql in executed)


def test_expected_inventory_rejects_incomplete_build_in_dry_run(tmp_path: Path) -> None:
    """F5: --expected-inventory catches missing documents before any DB write."""
    db = _make_sample_db(tmp_path / "partial.db")
    inv = tmp_path / "inventory.json"
    inv.write_text(
        json.dumps(
            {"doc_ids": ["MAGNETEK_G_MINI", "ROCKWELL_PF525"], "min_manifests": 2, "min_items": 10}
        ),
        encoding="utf-8",
    )
    assert (
        sync_mod.main(["--sqlite-path", str(db), "--expected-inventory", str(inv), "--dry-run"])
        == 1
    )


def test_extraction_digest_changes_when_body_or_page_changes(tmp_path: Path) -> None:
    """F2: changing an extracted body or page invalidates the prior extraction_sha256."""
    db = _make_sample_db(tmp_path / "base.db")
    snap_a = sync_mod.load_sqlite_snapshot(db)
    digest_a = sync_mod.compute_extraction_digests(snap_a)["MAGNETEK_G_MINI"]

    conn = sqlite3.connect(db)
    conn.execute("UPDATE pack_items SET pdf_page = '99' WHERE id = 1")
    conn.commit()
    conn.close()
    snap_b = sync_mod.load_sqlite_snapshot(db)
    digest_b = sync_mod.compute_extraction_digests(snap_b)["MAGNETEK_G_MINI"]
    assert digest_a != digest_b


def test_same_size_doc_swap_is_rejected_without_allow_remove_doc() -> None:
    """F5: replacing DOC_B with DOC_C at the same aggregate row count must fail."""
    snap = sync_mod.PackSnapshot(
        manifests=[
            ("DOC_A", "Mfr", "SeriesA", "a" * 64, "candidate_manual_cited", "a.pdf"),
            ("DOC_C", "Mfr", "SeriesC", "c" * 64, "candidate_manual_cited", "c.pdf"),
        ],
        items=[
            (
                1,
                "DOC_A",
                "Mfr",
                "SeriesA",
                "fault",
                "F1",
                "T1",
                "B1",
                "10",
                "10",
                "E1",
                "manual_cited",
                "",
            ),
            (
                2,
                "DOC_C",
                "Mfr",
                "SeriesC",
                "fault",
                "F2",
                "T2",
                "B2",
                "11",
                "11",
                "E2",
                "manual_cited",
                "",
            ),
        ],
        concepts=[],
        mappings=[],
    )

    class SwapCursor:
        def __init__(self) -> None:
            self.last_sql = ""
            self.executed: list[str] = []

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, sql: str, _params=None) -> None:
            self.last_sql = sql.strip()
            self.executed.append(self.last_sql)

        def fetchone(self):
            if "SELECT COUNT(*)" in self.last_sql and "oem_pack_approvals" in self.last_sql:
                return (0,)
            return (2, 2, 0, 0)

        def fetchall(self):
            return [("DOC_A", 1), ("DOC_B", 1)]

    cursor = SwapCursor()

    class SwapConn:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def cursor(self):
            return cursor

        def close(self) -> None:
            pass

    with pytest.raises(ValueError, match="removed doc_id\\(s\\): DOC_B"):
        sync_mod.sync_snapshot_to_postgres(
            snap,
            "postgres://unused",
            connect_fn=lambda _dsn: SwapConn(),
            execute_values_fn=lambda *_a, **_kw: None,
        )
    assert not any(sql.startswith("DELETE ") for sql in cursor.executed)

    res = sync_mod.sync_snapshot_to_postgres(
        snap,
        "postgres://unused",
        allow_remove_docs=frozenset({"DOC_B"}),
        connect_fn=lambda _dsn: SwapConn(),
        execute_values_fn=lambda *_a, **_kw: None,
    )
    assert res["manifests"] == 2
    assert res["approval_eligible_items"] == 2
    assert res["eligible_approved_items"] == 0


def test_approve_oem_pack_revision_writes_extraction_bound_approval() -> None:
    """F10: operator workflow records (doc_id, pdf_sha256, extraction_sha256) approval."""
    written: list[tuple[str, tuple[str, ...]]] = []

    class ApproveCursor:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, sql: str, params=None) -> None:
            written.append((sql.strip(), params))

        def fetchone(self):
            return ("a" * 64, "b" * 64, "candidate_manual_cited")

    class ApproveConn:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def cursor(self):
            return ApproveCursor()

        def close(self) -> None:
            pass

    receipt = sync_mod.approve_oem_pack_revision(
        "postgres://unused",
        doc_id="AUTOMATIONDIRECT-GS10-FULL",
        approved_by="mike",
        approval_source="human_review",
        connect_fn=lambda _dsn: ApproveConn(),
    )
    assert receipt["mode"] == "approved"
    assert receipt["doc_id"] == "AUTOMATIONDIRECT-GS10-FULL"
    assert receipt["extraction_sha256"] == "b" * 64
    assert any("INSERT INTO oem_pack_approvals" in sql for sql, _ in written)
