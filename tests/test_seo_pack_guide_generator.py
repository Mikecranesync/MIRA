"""The exporter accepts only reviewed facts and never transfers pack prose."""

from __future__ import annotations

import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools" / "seo"))
from export_web_guides_from_packs import export_guides, main


@pytest.fixture
def pack_files(tmp_path):
    sources = tmp_path / "source-manifest.json"
    database = tmp_path / "pack #17.db"
    manual = {
        "manufacturer": "Example OEM",
        "model": "Example GX10",
        "series": "GX10 Series",
        "category": "Variable frequency drive",
        "slug": "example-gx10",
        "title": "GX10 Operating Guide",
        "publication": "GX10-014",
        "revision": "Rev A",
        "published": "2026-11",
        "section": "Faults",
        "url": "https://example.com/gx10.pdf",
        "pdf_sha256": "a" * 64,
        "verified": "2026-12-10",
        "verified_codes_by_pdf_page": {"41": ["F-04", "F10", "F11"], "42": ["O-I", "F12"]},
    }
    sources.write_text(json.dumps({"gx10": manual}))
    with closing(sqlite3.connect(database)) as db, db:
        db.executescript("""
            CREATE TABLE pack_manifests (
                doc_id TEXT PRIMARY KEY, manufacturer TEXT, series TEXT, pdf_sha256 TEXT,
                source_file TEXT
            );
            CREATE TABLE pack_items (
                doc_id TEXT, manufacturer TEXT, series TEXT, kind TEXT, provenance_tier TEXT,
                code TEXT, pdf_page TEXT, title TEXT, body TEXT, excerpt TEXT, printed_page TEXT
            );
        """)
        db.executemany(
            "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?)",
            [
                ("gx10", "Example OEM", "GX10 Series", "a" * 64, "PRIVATE_PATH_SENTINEL"),
                ("gx11", "Example OEM", "GX11 Series", "a" * 64, "PRIVATE_PATH_SENTINEL"),
            ],
        )
        rows = [
            ("gx10", "Example OEM", "GX10 Series", "fault", "manual_cited", "F-04", "41"),
            ("gx10", "Example OEM", "GX10 Series", "fault", "manual_cited", "F-04", "41"),
            (
                "gx10",
                "Example OEM",
                "Example OEM GX10 Series",
                "fault",
                "manual_cited",
                "O-I",
                "42",
            ),
            # Ambiguous PDF pages, wrong models and missing provenance cannot publish.
            ("gx10", "Example OEM", "GX10 Series", "fault", "manual_cited", "F10", "41"),
            ("gx10", "Example OEM", "GX10 Series", "fault", "manual_cited", "F10", "42"),
            ("gx10", "Example OEM", "GX10 Series", "fault", "manual_cited", "F11", ""),
            ("gx10", "Example OEM", "GX10 Series", "fault", "manual_cited", "F12", "43"),
            ("gx10", "Example OEM", "GX11 Series", "fault", "manual_cited", "F11", "41"),
            ("gx10", "Other Brand", "GX10 Series", "fault", "manual_cited", "F11", "41"),
            ("gx10", "Example OEM", "GX10 Series", "fault", "shipped_pack", "F11", "41"),
            ("gx10", "Example OEM", "GX10 Series", "parameter", "manual_cited", "F11", "41"),
            ("gx11", "Example OEM", "GX11 Series", "fault", "manual_cited", "F11", "41"),
            ("gx10", "Example OEM", "GX10 Series", "fault", "manual_cited", "F999", "42"),
        ]
        db.executemany(
            "INSERT INTO pack_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                (*row, "OEM_TITLE_SENTINEL", "OEM_BODY_SENTINEL", "OEM_EXCERPT_SENTINEL", "13")
                for row in rows
            ],
        )
    return database, sources


def test_emits_only_verified_codes_with_disambiguated_pdf_citations(pack_files):
    guides = export_guides(*pack_files)
    assert [guide["faults"][0]["code"] for guide in guides] == ["F-04", "O-I"]
    for guide, page in zip(guides, (41, 42), strict=True):
        assert guide["kind"] == "fault"
        assert guide["path"] == f"/equipment/{guide['slug']}"
        assert guide["manufacturer"] == "Example OEM"
        assert guide["exactModel"] == "Example GX10"
        assert len(guide["title"]) <= 60
        assert 120 <= len(guide["metaDescription"]) <= 160
        assert guide["updated"] == guide["source"]["verifiedDate"] == "2026-12-10"
        assert guide["source"]["publicationNumber"] == "GX10-014"
        assert guide["source"]["revision"] == "Rev A"
        assert guide["source"]["officialUrl"] == f"https://example.com/gx10.pdf#page={page}"
        assert guide["faults"][0]["manualUrl"] == guide["source"]["officialUrl"]
        assert guide["faults"][0]["pdf_page"] == page
        assert guide["faults"][0]["pageRef"] == guide["source"]["pages"] == f"PDF page {page}"
        assert guide["faults"][0]["oemChecks"]
        assert "pageRef" not in guide["clearing"]
        assert len(guide["faqs"]) == 3
    assert "SENTINEL" not in json.dumps(guides)


def test_dry_run_and_both_export_formats_leave_database_unchanged(pack_files, capsys):
    database, sources = pack_files
    original = database.read_bytes()
    database.chmod(0o444)
    args = [str(database), "--sources", str(sources)]
    assert main([*args, "--dry-run"]) == 0
    dry_run = capsys.readouterr().out
    assert "Verified 2 guide entries across 1 model" in dry_run
    assert "GX10-014" not in dry_run
    assert main(args) == 0
    json_result = capsys.readouterr().out
    assert json.loads(json_result) == export_guides(*pack_files)
    assert main([*args, "--format", "ts"]) == 0
    ts = capsys.readouterr().out
    assert 'from "./content-system.js";' in ts
    assert json_result.strip() in ts
    assert database.read_bytes() == original
    assert sorted(p.name for p in database.parent.iterdir()) == sorted(
        [database.name, sources.name]
    )


def test_requires_exact_manual_sha256(pack_files):
    database, sources = pack_files
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("UPDATE pack_manifests SET pdf_sha256 = ?", ("b" * 64,))
    with pytest.raises(ValueError, match="No pack rows matched"):
        export_guides(database, sources)


def test_rejects_database_with_uncheckpointed_journal(pack_files):
    database, sources = pack_files
    database.with_name(database.name + "-wal").touch()
    with pytest.raises(ValueError, match="sealed SQLite snapshot"):
        export_guides(database, sources)


def test_rejects_ambiguous_source_manifest(pack_files):
    database, sources = pack_files
    manifest = json.loads(sources.read_text())
    manifest["gx10"]["verified_codes_by_pdf_page"]["42"].append("f-04")
    sources.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="ambiguous code"):
        export_guides(database, sources)
