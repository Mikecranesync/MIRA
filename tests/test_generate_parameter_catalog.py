"""Unit tests for tools/generate_parameter_catalog.py (clean-room parameter exporter)."""

from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import generate_equipment_guides
import generate_parameter_catalog as gen


def _create_fixture_db(path: Path) -> Path:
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
            kind TEXT,
            label TEXT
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

    conn.execute(
        "INSERT INTO canonical_concepts VALUES (?, ?, ?)",
        ("param:accel_time_1", "parameter", "Acceleration Ramp Time 1"),
    )

    # 1. GS4 with 18 parameters (includes structured Range/Default + proprietary prose that must NOT leak)
    conn.execute(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        (
            "AUTOMATIONDIRECT_GS4",
            "AutomationDirect",
            "DURApulse GS4",
            "gs4sha123456",
            "verified",
            "gs4.pdf",
        ),
    )
    for i in range(1, 19):
        code = f"P01.{i:02d}"
        body = (
            "Range: 0.00–600.0 sec | Default: 10.00 | "
            "PROPRIETARY_MANUAL_PARAGRAPH_MUST_NOT_LEAK_INTO_PUBLIC_WEB."
        )
        if i == 2:
            body = "Range: 0–100 when PRIVATE_RANGE_PROSE | Default: consult PRIVATE_DEFAULT_PROSE | Units: sec PRIVATE_UNITS_PROSE"
        conn.execute(
            "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "AUTOMATIONDIRECT_GS4",
                "AutomationDirect",
                "DURApulse GS4",
                "parameter",
                code,
                "Activates PRIVATE_LABEL_PROSE in this mode"
                if i == 2
                else f"Acceleration Time {i}",
                body,
                str(40 + i),
                f"4-{i}",
                "COPYRIGHTED_EXCERPT_MUST_NOT_LEAK",
                "manual_cited",
                "param:accel_time_1" if i in (1, 3) else "",
            ),
        )
    conn.execute(
        "INSERT INTO concept_mappings (concept_id, doc_id, series, item_id, code, title, page_ref, excerpt, provenance_tier) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            "param:accel_time_1",
            "AUTOMATIONDIRECT_GS4",
            "GS4",
            1,
            "P01.01",
            "Accel Time 1",
            "p. 4-1",
            "SECRET",
            "manual_cited",
        ),
    )

    # 2. PowerFlex 525 with 16 parameters + matching concept mapping
    conn.execute(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        (
            "powerflex_525",
            "Rockwell Automation",
            "PowerFlex 525",
            "pf525sha1234",
            "verified",
            "pf525.pdf",
        ),
    )
    for i in range(1, 17):
        code = f"P{100 + i}"
        conn.execute(
            "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "powerflex_525",
                "Rockwell Automation",
                "PowerFlex 525",
                "parameter",
                code,
                "Accel Time 1" if i == 1 else f"Accel Parameter {i}",
                "",
                str(70 + i),
                "",
                "SECRET_PF525_EXCERPT",
                "manual_cited",
                "param:accel_time_1" if i == 1 else "",
            ),
        )
    conn.executemany(
        "INSERT INTO concept_mappings (concept_id, doc_id, series, item_id, code, title, page_ref, excerpt, provenance_tier) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                "param:accel_time_1",
                "powerflex_525",
                "PowerFlex 525",
                1,
                "P099",
                "Accel Time 1",
                "p. 70",
                "SECRET",
                "manual_cited",
            ),
            (
                "param:accel_time_1",
                "powerflex_525",
                "PowerFlex 525",
                1,
                "P101",
                "Accel Time 1",
                "p. 71",
                "SECRET",
                "manual_cited",
            ),
        ],
    )

    # 3. Thin pack (DANFOSS-FC51 with 4 params — must be excluded)
    conn.execute(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        ("DANFOSS-FC51", "Danfoss", "FC 51", "thinsha", "verified", "fc51.pdf"),
    )
    for i in range(1, 5):
        conn.execute(
            "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "DANFOSS-FC51",
                "Danfoss",
                "FC 51",
                "parameter",
                f"1-{i}",
                f"Motor Param {i}",
                "",
                str(i),
                "",
                "",
                "manual_cited",
                "",
            ),
        )

    conn.commit()
    conn.close()
    return path


def test_parameter_catalog_clean_room_equivalents_and_anti_thin(tmp_path):
    db = _create_fixture_db(tmp_path / "packs.db")
    guides = gen.generate_parameter_catalog(db, min_params=15, verified_date="2026-12-11")

    slugs = [g["slug"] for g in guides]
    assert slugs == ["durapulse-gs4", "powerflex-525"]

    gs4 = guides[0]
    assert len(gs4["title"]) <= 60
    assert 120 <= len(gs4["metaDescription"]) <= 160
    assert len(gs4["parameters"]) == 18
    p1 = gs4["parameters"][0]
    assert p1["range"] == "0.00–600.0 sec"
    assert p1["defaultValue"] == "10.00"
    assert p1["conceptId"] == "param:accel_time_1"
    assert p1["equivalents"][0]["slug"] == "powerflex-525"
    assert p1["equivalents"][0]["href"] == "/parameters/powerflex-525#param-p101"
    assert p1["equivalents"][0]["pageRef"] == "PDF p. 71"
    p2 = gs4["parameters"][1]
    assert p2["name"] == "Parameter P01.02"
    assert p2["range"] is p2["defaultValue"] is p2["units"] is None
    assert p2["pageRef"] == "p. 4-2"
    assert "equivalents" not in gs4["parameters"][2]
    assert "conceptId" not in gs4["parameters"][2]

    # Missing range/default falls back cleanly to OEM page pointer
    pf = guides[1]
    assert "see OEM PDF p. 71 for range and default" in pf["parameters"][0]["whatItDoes"]

    # Clean-room IP guarantee: zero raw prose or excerpts leaked
    serialized = str(guides)
    assert "PROPRIETARY_MANUAL_PARAGRAPH_MUST_NOT_LEAK_INTO_PUBLIC_WEB" not in serialized
    assert "COPYRIGHTED_EXCERPT_MUST_NOT_LEAK" not in serialized
    assert "SECRET_PF525_EXCERPT" not in serialized
    assert not any(
        f"PRIVATE_{field}_PROSE" in serialized for field in ("RANGE", "DEFAULT", "UNITS", "LABEL")
    )


def test_first_ramp_equivalents_use_registered_codes_and_clean_room_facts(tmp_path):
    db = _create_fixture_db(tmp_path / "packs.db")
    with sqlite3.connect(db) as conn:
        conn.execute("ALTER TABLE pack_items ADD COLUMN structured_facts TEXT")
        concept = "param:decel_time_1"
        conn.execute(
            "INSERT INTO canonical_concepts VALUES (?, ?, ?)",
            (concept, "parameter", "Deceleration Ramp Time 1"),
        )
        gs2 = "AUTOMATIONDIRECT_GS2_DIRECT"
        gs10 = "AUTOMATIONDIRECT-GS10-FULL"
        conn.executemany(
            "INSERT INTO pack_manifests VALUES (?, 'AutomationDirect', '', ?, 'verified', '')",
            [(gs2, "a" * 64), (gs10, "b" * 64)],
        )
        conn.executemany(
            """INSERT INTO pack_items (doc_id, kind, code, title, body, pdf_page, printed_page,
                                       provenance_tier, concepts, structured_facts)
               VALUES (?, 'parameter', ?, ?, '', ?, ?, 'manual_cited', ?, ?)""",
            [
                (gs2, "P 1.01", "Volts/Hertz Settings", "40", "40", "", "{}"),
                (gs2, "P 1.02", "Acceleration Time", "40", "40", "", "{}"),
                (gs2, "P1.01", "Acceleration Time 1", "44", "4-2", "param:accel_time_1", "{}"),
                (gs2, "P1.02", "Deceleration Time 1", "44", "4-2", concept, json.dumps({
                    "setting_range": "0.1 to 600.0 sec",
                    "default_value": "30.0 sec",
                    "units": "sec PROPRIETARY_PROSE",
                })),
                (gs10, "P01.19", "Deceleration time", "335", "6-13", concept, "[]"),
                (gs10, "P01.13", "Deceleration time", "139", "4-69", concept, "{}"),
            ],
        )
    guides = {guide["slug"]: guide for guide in gen.generate_parameter_catalog(db, min_params=2)}
    gs2_row = next(row for row in guides["automationdirect-gs2"]["parameters"] if row["code"] == "P1.02")
    assert (gs2_row["range"], gs2_row["defaultValue"], gs2_row["units"]) == (
        "0.1 to 600.0 sec", "30.0 sec", None
    )
    assert [row["code"] for row in gs2_row["equivalents"]] == ["P01.13"]
    fourth_ramp = guides["durapulse-gs10"]["parameters"][0]
    assert fourth_ramp["code"] == "P01.19"
    assert "conceptId" not in fourth_ramp and "equivalents" not in fourth_ramp
    equipment = generate_equipment_guides.generate_guides(db, min_entries=2)
    gs2_guide = next(guide for guide in equipment if guide["slug"] == "automationdirect-gs2")
    assert [(row["code"], row["name"]) for row in gs2_guide["faults"]] == [
        ("P1.01", "Acceleration Time 1"), ("P1.02", "Deceleration Time 1")
    ]
