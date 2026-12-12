"""Unit tests for tools/generate_swap_catalog.py (clean-room Rosetta Stone exporter)."""

from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import generate_swap_catalog as gen


def _create_fixture_db(path: Path) -> Path:
    conn = sqlite3.connect(path)
    conn.executescript(
        """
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
            item_id INTEGER NOT NULL DEFAULT 0,
            code TEXT NOT NULL,
            title TEXT NOT NULL,
            page_ref TEXT,
            excerpt TEXT,
            provenance_tier TEXT
        );
        """
    )

    concepts = [
        ("fault:overcurrent", "fault", "Overcurrent Fault"),
        ("fault:overvoltage", "fault", "DC Bus Overvoltage"),
        ("fault:undervoltage", "fault", "DC Bus Undervoltage"),
        ("fault:ground_fault", "fault", "Ground Fault"),
        ("param:accel_time_1", "parameter", "Acceleration Time 1"),
        ("param:decel_time_1", "parameter", "Deceleration Time 1"),
        ("param:motor_np_fla", "parameter", "Motor Nameplate FLA"),
        ("param:max_freq", "parameter", "Maximum Output Frequency"),
    ]
    conn.executemany("INSERT INTO canonical_concepts VALUES (?, ?, ?)", concepts)

    # PowerFlex 525 (includes raw alias code "04 F04 F004" and secret excerpt that must never leak)
    pf_rows = [
        (
            "fault:overcurrent",
            "powerflex_525",
            "PowerFlex 525",
            "04 F04 F004",
            "OverCurrent",
            "p. 159",
        ),
        ("fault:overvoltage", "powerflex_525", "PowerFlex 525", "F005", "OverVoltage", "p. 159"),
        ("fault:undervoltage", "powerflex_525", "PowerFlex 525", "F004U", "UnderVoltage", "p. 159"),
        ("fault:ground_fault", "powerflex_525", "PowerFlex 525", "F013", "Ground Fault", "p. 160"),
        ("param:accel_time_1", "powerflex_525", "PowerFlex 525", "P041", "Accel Time 1", "p. 77"),
        ("param:decel_time_1", "powerflex_525", "PowerFlex 525", "P042", "Decel Time 1", "p. 77"),
        (
            "param:motor_np_fla",
            "powerflex_525",
            "PowerFlex 525",
            "P033",
            "Motor OL Current",
            "p. 68",
        ),
        ("param:max_freq", "powerflex_525", "PowerFlex 525", "P044", "Maximum Freq", "p. 78"),
    ]
    for cid, doc_id, series, code, title, pref in pf_rows:
        conn.execute(
            "INSERT INTO concept_mappings (concept_id, doc_id, series, code, title, page_ref, excerpt, provenance_tier) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                cid,
                doc_id,
                series,
                code,
                title,
                pref,
                "SECRET_OEM_EXCERPT_MUST_NOT_LEAK",
                "manual_cited",
            ),
        )

    # DURApulse GS10 split across 2 duplicate doc_ids (should merge onto durapulse-gs10)
    gs_rows = [
        (
            "fault:overcurrent",
            "durapulse_gs10",
            "GS10",
            "ocA",
            "Over-current during accel",
            "p. 6-17",
        ),
        ("fault:overvoltage", "durapulse_gs10", "GS10", "ovA", "Over-voltage", "p. 6-20"),
        ("fault:undervoltage", "durapulse_gs10", "GS10", "Lvn", "Low voltage", "p. 6-21"),
        ("fault:ground_fault", "durapulse_gs10", "GS10", "GFF", "Ground fault", "p. 6-19"),
        (
            "param:accel_time_1",
            "AUTOMATIONDIRECT-GS10-FULL",
            "GS10",
            "P01.12",
            "Acceleration time 1",
            "p. 4-69",
        ),
        (
            "param:decel_time_1",
            "AUTOMATIONDIRECT-GS10-FULL",
            "GS10",
            "P01.13",
            "Deceleration time 1",
            "p. 4-69",
        ),
        (
            "param:motor_np_fla",
            "AUTOMATIONDIRECT-GS10-FULL",
            "GS10",
            "P05.01",
            "Motor rated current",
            "p. 4-42",
        ),
        (
            "param:max_freq",
            "AUTOMATIONDIRECT-GS10-FULL",
            "GS10",
            "P01.00",
            "Max output freq",
            "p. 9902",
        ),
    ]
    for cid, doc_id, series, code, title, pref in gs_rows:
        conn.execute(
            "INSERT INTO concept_mappings (concept_id, doc_id, series, code, title, page_ref, excerpt, provenance_tier) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (cid, doc_id, series, code, title, pref, "SECRET_GS10_EXCERPT", "manual_cited"),
        )

    conn.commit()
    conn.close()
    return path


def test_swap_catalog_clean_room_canonical_direction_and_hygiene(tmp_path):
    db = _create_fixture_db(tmp_path / "packs.db")
    catalog = gen.generate_swap_catalog(
        db,
        min_model_concepts=4,
        min_indexed_shared=7,
        max_indexed_pairs=50,
        verified_date="2026-12-11",
    )

    assert [m["slug"] for m in catalog["models"]] == ["durapulse-gs10", "powerflex-525"]
    pf = catalog["models"][1]
    assert pf["mappings"]["fault:overcurrent"]["code"] == "F004"

    # A corrupt page reference cannot support a verified swap row.
    gs = catalog["models"][0]
    assert "param:max_freq" not in gs["mappings"]

    assert len(catalog["indexedPairs"]) == 1
    pair = catalog["indexedPairs"][0]
    assert pair["path"] == "/swap/durapulse-gs10-to-powerflex-525"
    assert pair["reversePath"] == "/swap/powerflex-525-to-durapulse-gs10"
    assert pair["sharedCount"] == 7
    assert "param:max_freq" not in pair["sharedConceptIds"]
    assert len(pair["title"]) <= 60
    assert 120 <= len(pair["metaDescription"]) <= 160
    assert len(pair["faqs"]) == 3

    serialized = str(catalog)
    assert "SECRET_OEM_EXCERPT_MUST_NOT_LEAK" not in serialized
    assert "SECRET_GS10_EXCERPT" not in serialized
