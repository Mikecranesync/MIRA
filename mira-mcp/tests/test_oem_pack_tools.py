"""Unit tests for read-only ALLDATA OEM pack MCP tools."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

import oem_pack_store as store


def _build_fixture_db(db_path: Path) -> Path:
    conn = sqlite3.connect(str(db_path))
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
        CREATE VIRTUAL TABLE pack_items_fts USING fts5(
            doc_id, manufacturer, series, code, title, body, excerpt, concepts,
            content='pack_items',
            content_rowid='id'
        );
        CREATE TRIGGER pack_items_ai AFTER INSERT ON pack_items BEGIN
            INSERT INTO pack_items_fts(rowid, doc_id, manufacturer, series, code, title, body, excerpt, concepts)
            VALUES (new.id, new.doc_id, new.manufacturer, new.series, new.code, new.title, new.body, new.excerpt, new.concepts);
        END;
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
        """
    )
    conn.executemany(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        [
            (
                "MAGNETEK_IMPULSE_G_MINI",
                "Magnetek",
                "Impulse G+ Mini",
                "sha-mag",
                "candidate_manual_cited",
                "mag.json",
            ),
            (
                "EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET",
                "Emerson",
                "RX3i",
                "sha-rx3i",
                "candidate_manual_cited",
                "rx3i.json",
            ),
            (
                "powerflex_525",
                "Allen-Bradley",
                "PowerFlex 525",
                "sha-pf525",
                "shipped_mira_pack",
                "pf525.json",
            ),
            (
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "GS10",
                "sha-gs10",
                "candidate_manual_cited",
                "gs10.json",
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                "MAGNETEK_IMPULSE_G_MINI",
                "Magnetek",
                "Magnetek Impulse G+ Mini",
                "fault",
                "oC",
                "Over Current",
                "Causes: Short circuit or motor overload | Action: Check motor insulation",
                "138",
                "138",
                "Drive output current exceeded overcurrent detection level.",
                "manual_cited",
                "Overcurrent / Hardware Overcurrent",
            ),
            (
                "EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET",
                "Emerson",
                "Emerson RX3i",
                "spec",
                "Network Interfaces",
                "Network Interfaces",
                "Value: PROFINET, Modbus/TCP, PROFIBUS DP",
                "2",
                "2",
                "PROFINET, Modbus/TCP, Ethernet Global Data (EGD)",
                "manual_cited",
                "",
            ),
            (
                "powerflex_525",
                "Allen-Bradley",
                "PowerFlex 525",
                "parameter",
                "P042",
                "Decel Time 1",
                "Range: 0.00/600.00 | Default: 10.00",
                "66",
                "66",
                "Sets the time for the drive to decelerate from maximum frequency.",
                "manual_cited",
                "Deceleration Ramp Time 1",
            ),
            (
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "GS10",
                "parameter",
                "P01.13",
                "Decel Time 1",
                "Range: 0.00-600.00 s | Default: 10.00 s",
                "4-20",
                "4-20",
                "Sets the first deceleration ramp time.",
                "manual_cited",
                "Deceleration Ramp Time 1",
            ),
        ],
    )
    conn.execute(
        "INSERT INTO canonical_concepts VALUES ('param:decel_time_1', 'parameter', 'Deceleration Ramp Time 1')"
    )
    conn.executemany(
        "INSERT INTO concept_mappings (concept_id, doc_id, series, item_id, code, title, page_ref, excerpt, provenance_tier) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                "param:decel_time_1",
                "powerflex_525",
                "PowerFlex 525",
                3,
                "P042",
                "Decel Time 1",
                "p.66",
                "Sets the time",
                "manual_cited",
            ),
            (
                "param:decel_time_1",
                "AUTOMATIONDIRECT-GS10-FULL",
                "GS10",
                4,
                "P01.13",
                "Decel Time 1",
                "p.4-20",
                "Sets the first decel",
                "manual_cited",
            ),
        ],
    )
    conn.commit()
    conn.close()
    return db_path


def test_safety_stop_blocks_before_opening_db(monkeypatch):
    def _boom(*_args, **_kwargs):
        raise AssertionError("DB must never be opened on a safety BLOCK")

    monkeypatch.setattr(store, "_open_readonly", _boom)
    res = store.lookup_oem_fault(
        "How do I measure current on a live 480V motor starter with a clamp meter?",
        db_path="/nonexistent/path.db",
    )
    assert res["status"] == "safety_stop"
    assert res["safety"]["action"] == "BLOCK"
    assert res["hits"] == []


def test_fuel_gas_warn_attaches_safety_notice(tmp_path):
    db = _build_fixture_db(tmp_path / "packs.db")
    res = store.lookup_oem_fault("smell of gas near boiler burner", db_path=db)
    assert res["safety_notice"] is not None
    assert res["safety_notice"]["action"] == "WARN"


def test_lookup_oem_fault_rosetta_stone_and_manufacturer(tmp_path):
    db = _build_fixture_db(tmp_path / "packs.db")
    res = store.lookup_oem_fault("Magnetek overcurrent", db_path=db)
    assert res["status"] == "ok"
    assert len(res["pack_sha256"]) == 64
    hit = res["hits"][0]
    assert hit["doc_id"] == "MAGNETEK_IMPULSE_G_MINI"
    assert hit["code"] == "oC"
    assert hit["title"] == "Over Current"
    assert hit["pdf_page"] == "138"
    assert "overcurrent detection level" in hit["verbatim_excerpt"]


def test_lookup_oem_spec_returns_verbatim_spec(tmp_path):
    db = _build_fixture_db(tmp_path / "packs.db")
    res = store.lookup_oem_spec("RX3i Network Interfaces", db_path=db)
    assert res["status"] == "ok"
    hit = res["hits"][0]
    assert hit["doc_id"] == "EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET"
    assert hit["kind"] == "spec"
    assert hit["pdf_page"] == "2"
    assert "PROFINET" in hit["body"]


def test_swap_equipment_crosswalk_returns_cited_pairs(tmp_path):
    db = _build_fixture_db(tmp_path / "packs.db")
    res = store.swap_equipment_crosswalk("PowerFlex 525", "GS10", db_path=db)
    assert res["status"] == "ok"
    assert len(res["pairs"]) == 1
    pair = res["pairs"][0]
    assert pair["source_code"] == "P042"
    assert pair["target_code"] == "P01.13"
    assert pair["source_page"] == "p.66"
    assert pair["target_page"] == "p.4-20"


def test_unknown_code_returns_not_found_without_hallucination(tmp_path):
    db = _build_fixture_db(tmp_path / "packs.db")
    res = store.lookup_oem_fault("PowerFlex 400 F99999", db_path=db)
    assert res["status"] == "not_found"
    assert res["hits"] == []


def test_fts_punctuation_and_injection_safe(tmp_path):
    db = _build_fixture_db(tmp_path / "packs.db")
    res = store.lookup_oem_spec('750-8202 "RS-485" * () : OR NOT', db_path=db)
    assert res["status"] in ("ok", "not_found")


def test_missing_db_returns_unavailable(monkeypatch):
    monkeypatch.setenv("MIRA_OEM_PACK_DB", "/nonexistent/does_not_exist.db")
    res = store.lookup_oem_fault("PowerFlex 525 F004")
    assert res["status"] == "unavailable"
    assert res["hits"] == []


def test_db_is_opened_strictly_readonly(tmp_path):
    db = _build_fixture_db(tmp_path / "packs.db")
    conn = store._open_readonly(db)
    try:
        with pytest.raises(sqlite3.OperationalError):
            conn.execute("DELETE FROM pack_items")
    finally:
        conn.close()


def test_path_with_hash_stays_readonly_and_does_not_create_file(tmp_path):
    hash_dir = tmp_path / "pack#1"
    hash_dir.mkdir()
    db = _build_fixture_db(hash_dir / "packs.db")
    res = store.lookup_oem_fault("Magnetek overcurrent", db_path=db)
    assert res["status"] == "ok"
    assert not (tmp_path / "pack").exists()


def test_body_and_excerpt_fallback_matches_protocol_and_symptom(tmp_path):
    db = _build_fixture_db(tmp_path / "packs.db")
    spec = store.lookup_oem_spec("RX3i PROFINET", db_path=db)
    assert spec["status"] == "ok"
    assert spec["hits"][0]["doc_id"] == "EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET"
    fault = store.lookup_oem_fault("Magnetek short circuit", db_path=db)
    assert fault["status"] == "ok"
    assert fault["hits"][0]["code"] == "oC"


def test_corrupt_db_returns_unavailable_envelope(tmp_path):
    bad = tmp_path / "corrupt.db"
    bad.write_text("not a sqlite file", encoding="utf-8")
    res = store.lookup_oem_fault("Magnetek overcurrent", db_path=bad)
    assert res["status"] == "unavailable"
    assert res["hits"] == []


def test_swap_wildcard_input_is_escaped(tmp_path):
    db = _build_fixture_db(tmp_path / "packs.db")
    res = store.swap_equipment_crosswalk("%", "%", db_path=db)
    assert res["status"] == "not_found"
    assert res["pairs"] == []


def test_dockerfile_packages_oem_pack_store_and_safety_guard():
    dockerfile = (Path(__file__).resolve().parent.parent / "Dockerfile").read_text(encoding="utf-8")
    assert "COPY mira-mcp/mcp_profile.py ." in dockerfile
    assert "COPY mira-mcp/oem_pack_store.py ." in dockerfile
    assert (
        "COPY packages/mira-safety-guard/python/mira_safety_guard/ ./mira_safety_guard/"
        in dockerfile
    )


def test_external_readonly_profile_hides_ops_and_write_tools():
    import ast

    import mcp_profile

    assert mcp_profile.active_profile("") == "internal"
    assert mcp_profile.active_profile("external_readonly") == "external_readonly"
    with pytest.raises(ValueError, match="Unsupported MIRA_MCP_PROFILE"):
        mcp_profile.active_profile("unknown_mode")

    # ALLDATA read-only tools are enabled in external_readonly
    for name in ("lookup_oem_fault", "lookup_oem_spec", "swap_equipment_crosswalk"):
        assert mcp_profile.is_tool_enabled(name, "external_readonly") is True

    # Internal ops agents, local-filesystem vision tools, and write/mutation tools are strictly hidden
    for forbidden in (
        "run_kb_builder",
        "run_prompt_optimizer",
        "run_infra_guardian",
        "get_agent_status",
        "kg_extract_schematic",
        "diagnostic_record_case",
        "cmms_write_work_order",
        "cmms_create_work_order",
        "cmms_complete_work_order",
        "create_asset_from_nameplate",
    ):
        assert mcp_profile.is_tool_enabled(forbidden, "external_readonly") is False
        assert mcp_profile.is_tool_enabled(forbidden, "internal") is True

    # Verify registrar only registers allowed tools on a stub FastMCP object
    registered: list[str] = []

    class _StubMCP:
        def tool(self, fn):
            registered.append(fn.__name__)
            return fn

    reg = mcp_profile.make_tool_registrar(_StubMCP(), profile="external_readonly")

    @reg
    def lookup_oem_fault(): ...

    @reg
    def run_infra_guardian(): ...

    assert registered == ["lookup_oem_fault"]

    # Guard against any stray bare @mcp.tool in server.py bypassing MIRA_MCP_PROFILE
    server_src = (Path(__file__).resolve().parent.parent / "server.py").read_text(encoding="utf-8")
    tree = ast.parse(server_src)
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for dec in node.decorator_list:
                assert not (isinstance(dec, ast.Attribute) and dec.attr == "tool"), (
                    f"Bare @mcp.tool on {node.name} bypasses MIRA_MCP_PROFILE"
                )


def test_external_readonly_strips_verbatim_excerpts_and_adds_fair_use_advisory(
    tmp_path, monkeypatch
):
    db = _build_fixture_db(tmp_path / "packs.db")
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")

    fault = store.lookup_oem_fault("Magnetek overcurrent", db_path=db)
    assert fault["status"] == "ok"
    assert {"body", "verbatim_excerpt"}.isdisjoint(fault["hits"][0])
    assert fault["hits"][0]["pdf_page"] == "138"
    assert "not affiliated with or endorsed by the OEM" in fault["advisory"]

    spec = store.lookup_oem_spec("RX3i PROFINET", db_path=db)
    assert spec["status"] == "ok"
    assert {"body", "verbatim_excerpt"}.isdisjoint(spec["hits"][0])
    assert spec["hits"][0]["pdf_page"] == "2"

    swap = store.swap_equipment_crosswalk("PowerFlex 525", "GS10", db_path=db)
    assert swap["status"] == "ok"
    assert "source_excerpt" not in swap["pairs"][0]
    assert "target_excerpt" not in swap["pairs"][0]
    assert swap["pairs"][0]["source_page"] == "p.66"
    assert "not affiliated with or endorsed by the OEM" in swap["advisory"]


def test_internal_profile_preserves_pack_text(tmp_path, monkeypatch):
    db = _build_fixture_db(tmp_path / "packs.db")
    monkeypatch.setenv("MIRA_MCP_PROFILE", "internal")

    hit = store.lookup_oem_fault("Magnetek overcurrent", db_path=db)["hits"][0]

    assert hit["body"].startswith("Causes:")
    assert hit["verbatim_excerpt"].startswith("Drive output current")


def _shared_safety_cases():
    fixture = (
        Path(__file__).resolve().parents[2]
        / "packages/mira-safety-guard/fixtures/safety_cases.json"
    )
    return json.loads(fixture.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", _shared_safety_cases(), ids=lambda case: case["id"])
def test_external_readonly_matches_shared_safety_verdict(case, monkeypatch):
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    verdict = case["expected"]
    assert store.screen_safety(case["input"]) == verdict
    if verdict["action"] != "BLOCK":
        return

    def reject_database_access(*_args, **_kwargs):
        pytest.fail("Blocked queries must be stopped before database resolution")

    monkeypatch.setattr(store, "resolve_pack_db_path", reject_database_access)
    for lookup in (store.lookup_oem_fault, store.lookup_oem_spec):
        response = lookup(case["input"])
        assert response["status"] == "safety_stop"
        assert response["safety"] == verdict
        assert response["hits"] == []
        assert response["advisory"] == store.EXTERNAL_ADVISORY


def test_external_readonly_advisory_and_error_sanitization_on_early_returns(tmp_path, monkeypatch):
    monkeypatch.setenv("MIRA_MCP_PROFILE", " EXTERNAL_READONLY ")
    monkeypatch.delenv("MIRA_OEM_PACK_DB", raising=False)

    # Empty query -> not_found with EXTERNAL_ADVISORY
    empty = store.lookup_oem_fault("   ")
    assert empty["status"] == "not_found"
    assert empty["advisory"] == store.EXTERNAL_ADVISORY

    # Stop-words-only query -> not_found with EXTERNAL_ADVISORY
    db = _build_fixture_db(tmp_path / "packs.db")
    stopwords = store.lookup_oem_fault("what is the fault code", db_path=db)
    assert stopwords["status"] == "not_found"
    assert stopwords["advisory"] == store.EXTERNAL_ADVISORY

    # Missing DB -> generic unavailable error with EXTERNAL_ADVISORY (no env var hint)
    unavail = store.lookup_oem_fault("overcurrent", db_path=tmp_path / "missing.db")
    assert unavail["status"] == "unavailable"
    assert unavail["advisory"] == store.EXTERNAL_ADVISORY
    assert "MIRA_OEM_PACK_DB" not in unavail["error"]

    # Corrupt DB -> generic error without leaking raw sqlite exception or path
    corrupt = tmp_path / "corrupt.db"
    corrupt.write_text("not a sqlite file", encoding="utf-8")
    broken = store.lookup_oem_fault("overcurrent", db_path=corrupt)
    assert broken["status"] == "unavailable"
    assert broken["advisory"] == store.EXTERNAL_ADVISORY
    assert broken["error"] == "OEM pack database query failed"

    # Crosswalk empty + safety_stop before DB open
    empty_swap = store.swap_equipment_crosswalk("", "GS10")
    assert empty_swap["status"] == "not_found"
    assert empty_swap["advisory"] == store.EXTERNAL_ADVISORY

    def reject_db(*_args, **_kwargs):
        pytest.fail("Blocked crosswalk must stop before database resolution")

    monkeypatch.setattr(store, "resolve_pack_db_path", reject_db)
    block_input = next(
        case["input"] for case in _shared_safety_cases() if case["expected"]["action"] == "BLOCK"
    )
    blocked_swap = store.swap_equipment_crosswalk("PowerFlex 525", "GS10", code=block_input)
    assert blocked_swap["status"] == "safety_stop"
    assert blocked_swap["pairs"] == []
    assert blocked_swap["advisory"] == store.EXTERNAL_ADVISORY

    # Invalid profile fails closed even on empty input
    monkeypatch.setenv("MIRA_MCP_PROFILE", "bogus_profile")
    with pytest.raises(ValueError, match="Unsupported MIRA_MCP_PROFILE"):
        store.lookup_oem_fault("")
