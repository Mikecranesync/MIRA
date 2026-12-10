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
