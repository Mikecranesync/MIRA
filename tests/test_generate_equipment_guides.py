"""Unit tests for tools/generate_equipment_guides.py (clean-room SEO/GEO exporter)."""

from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import generate_equipment_guides as gen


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
        """
    )

    # 1. Valid rich pack (AUTOMATIONDIRECT_GS4) with 22 cited faults + SECRET_PROSE in excerpt/body
    conn.execute(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        (
            "AUTOMATIONDIRECT_GS4",
            "AutomationDirect",
            "DURApulse GS4",
            "abc1234567890",
            "verified",
            "gs4.pdf",
        ),
    )
    for i in range(1, 23):
        conn.execute(
            "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "AUTOMATIONDIRECT_GS4",
                "AutomationDirect",
                "DURApulse GS4",
                "fault",
                f"F{i:03d}",
                "The PRIVATE_OEM_LABEL_PROSE is a sentence."
                if i == 1
                else f"Overcurrent Fault {i}",
                "PROPRIETARY_BODY_PROSE_MUST_NOT_LEAK",
                str(10 + i),
                f"6-{i}",
                "COPYRIGHTED_VERBATIM_EXCERPT_MUST_NOT_LEAK",
                "manual_cited",
            ),
        )

    # 2. Duplicate GS2 packs (AUTOMATIONDIRECT-GS2 has 20 items, AUTOMATIONDIRECT_GS2_DIRECT has 25)
    for doc_id, count in (("AUTOMATIONDIRECT-GS2", 20), ("AUTOMATIONDIRECT_GS2_DIRECT", 25)):
        conn.execute(
            "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
            (doc_id, "AutomationDirect", "GS2", "def1234567890", "verified", "gs2.pdf"),
        )
        for i in range(1, count + 1):
            conn.execute(
                "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    doc_id,
                    "AutomationDirect",
                    "GS2",
                    "fault",
                    f"E{i:02d}",
                    f"Drive Fault {i}",
                    "",
                    str(i),
                    "",
                    "",
                    "manual_cited",
                ),
            )

    # 3. Thin pack (DANFOSS-FC51 with only 3 items — must be gated out)
    conn.execute(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        ("DANFOSS-FC51", "Danfoss", "FC 51", "thin12345", "verified", "fc51.pdf"),
    )
    for i in range(1, 4):
        conn.execute(
            "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "DANFOSS-FC51",
                "Danfoss",
                "FC 51",
                "fault",
                f"A{i}",
                f"Alarm {i}",
                "",
                str(i),
                "",
                "",
                "manual_cited",
            ),
        )

    # 4. Flagship pack (powerflex_525 — must be skipped so hand-crafted flagship is never duplicated)
    conn.execute(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        (
            "powerflex_525",
            "Rockwell Automation",
            "PowerFlex 525",
            "pf525sha",
            "verified",
            "pf525.pdf",
        ),
    )
    for i in range(1, 25):
        conn.execute(
            "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "powerflex_525",
                "Rockwell Automation",
                "PowerFlex 525",
                "fault",
                f"F{i}",
                f"PF Fault {i}",
                "",
                str(i),
                "",
                "",
                "manual_cited",
            ),
        )

    conn.commit()
    conn.close()
    return path


def test_generator_enforces_clean_room_dedup_and_anti_thin_gates(tmp_path):
    db = _create_fixture_db(tmp_path / "packs.db")
    guides = gen.generate_guides(db, min_entries=20, verified_date="2026-12-11")

    slugs = [g["slug"] for g in guides]
    assert slugs == ["durapulse-gs4", "automationdirect-gs2"]

    gs4 = guides[0]
    assert len(gs4["title"]) <= 60
    assert 120 <= len(gs4["metaDescription"]) <= 160
    assert len(gs4["faults"]) == 22
    assert gs4["faults"][0]["name"] == "Fault F001"
    assert gs4["faults"][0]["pageRef"] == "p. 6-1"
    assert len(gs4["faqs"]) == 3
    assert "not affiliated with or endorsed by" in gs4["source"]["scopeNote"]

    # Clean-room IP guarantee: neither excerpt nor body prose can appear anywhere in output
    serialized = str(guides)
    assert "COPYRIGHTED_VERBATIM_EXCERPT_MUST_NOT_LEAK" not in serialized
    assert "PROPRIETARY_BODY_PROSE_MUST_NOT_LEAK" not in serialized
    assert "PRIVATE_OEM_LABEL_PROSE" not in serialized

    # Canonical dedup kept the richer 25-item GS2 pack over the 20-item duplicate
    gs2 = guides[1]
    assert len(gs2["faults"]) == 25
