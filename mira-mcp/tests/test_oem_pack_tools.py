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



@pytest.mark.parametrize(
    ("gs_model", "gs_doc", "acceleration", "deceleration", "false_accel", "false_decel"),
    [
        pytest.param(
            "GS10", "AUTOMATIONDIRECT-GS10-FULL", "P01.12", "P01.13",
            ("P01.44", "P06.00"), ("P01.19", "P01.44", "P06.00", "P01.12–P01.19"),
            id="gs10-full",
        ),
        pytest.param(
            "GS2", "AUTOMATIONDIRECT_GS2_DIRECT", "P 1.01", "P 1.02",
            ("P1.05", "P 1.02"), ("P1.06",),
            id="gs2-direct",
        ),
        pytest.param(
            "GS2", "AUTOMATIONDIRECT-GS2", "P 1.01", "P 1.02",
            ("P1.05", "P 1.02"), ("P1.06",),
            id="gs2-legacy",
        ),
    ],
)
def test_swap_limits_first_ramp_equivalence_for_audited_packs(
    tmp_path, gs_model, gs_doc, acceleration, deceleration, false_accel, false_decel,
):
    db = _build_fixture_db(tmp_path / "packs.db")
    with sqlite3.connect(db) as conn:
        conn.execute(
            "INSERT INTO canonical_concepts VALUES ('param:accel_time_1', 'parameter', 'Accelerate')"
        )
        # These rows sort ahead of the valid equivalence. A post-LIMIT
        # filter would let the stale candidates crowd out the cited result.
        rows = [
            ("param:accel_time_1", gs_doc, gs_model, code)
            for code in (*false_accel, *(f"BAD{i:02}" for i in range(51)), acceleration)
        ]
        rows += [
            ("param:decel_time_1", gs_doc, gs_model, code)
            for code in (*false_decel, deceleration)
        ]
        rows += [
            ("param:accel_time_1", "powerflex_525", "PowerFlex 525", "P041"),
            ("param:accel_time_1", "AUTOMATIONDIRECT_GS20", "GS20", "P01.12"),
        ]
        conn.executemany(
            """INSERT INTO concept_mappings
               (concept_id, doc_id, series, code, item_id, title, page_ref)
               VALUES (?, ?, ?, ?, 4, 'Test ramp', 'p. 4-69')""",
            rows,
        )

    expected = {(acceleration, "P041"), (deceleration, "P042")}
    forward = store.swap_equipment_crosswalk(gs_model, "PowerFlex 525", db_path=db)
    reverse = store.swap_equipment_crosswalk("PowerFlex 525", gs_model, db_path=db)
    assert {(p["source_code"], p["target_code"]) for p in forward["pairs"]} == expected
    assert {(p["target_code"], p["source_code"]) for p in reverse["pairs"]} == expected
    assert store.swap_equipment_crosswalk(gs_model, "PowerFlex 525", code=false_accel[0], db_path=db)[
        "status"
    ] == "not_found"
    gs20 = store.swap_equipment_crosswalk("GS20", "PowerFlex 525", db_path=db)
    assert [(p["source_code"], p["target_code"]) for p in gs20["pairs"]] == [("P01.12", "P041")]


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


def test_alias_matching_clean_room_structured_facts_and_multi_code_crosswalk(tmp_path, monkeypatch):
    """Prove brand/series alias normalization, clean-room numeric facts, and multi-code swaps."""
    db = tmp_path / "packs_v2.db"
    conn = sqlite3.connect(db)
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
          doc_id TEXT,
          manufacturer TEXT,
          series TEXT,
          kind TEXT,
          code TEXT,
          title TEXT,
          body TEXT,
          pdf_page TEXT,
          printed_page TEXT,
          excerpt TEXT,
          provenance_tier TEXT,
          concepts TEXT,
          structured_facts TEXT
        );
        CREATE VIRTUAL TABLE pack_items_fts USING fts5(
          doc_id, manufacturer, series, code, title, body, excerpt, concepts,
          content='pack_items', content_rowid='id'
        );
        CREATE TABLE canonical_concepts (
          concept_id TEXT PRIMARY KEY,
          kind TEXT,
          label TEXT
        );
        CREATE TABLE concept_mappings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          concept_id TEXT,
          doc_id TEXT,
          series TEXT,
          item_id INTEGER,
          code TEXT,
          title TEXT,
          page_ref TEXT,
          excerpt TEXT,
          provenance_tier TEXT
        );
        """
    )
    conn.execute(
        "INSERT INTO pack_manifests VALUES ('AUTOMATIONDIRECT_GS20','AutomationDirect','AutomationDirect GS20','abc','official_oem_pdf','gs20.pdf')"
    )
    conn.execute(
        "INSERT INTO pack_manifests VALUES ('MAGNETEK_IMPULSE_G_MINI','Magnetek','Magnetek Impulse G+ Mini','def','official_oem_pdf','mag.pdf')"
    )
    conn.execute(
        "INSERT INTO pack_items(doc_id,manufacturer,series,kind,code,title,body,pdf_page,printed_page,excerpt,provenance_tier,concepts,structured_facts) "
        "VALUES ('AUTOMATIONDIRECT_GS20','AutomationDirect','AutomationDirect GS20','fault','dEb','Deceleration energy backup error','Prose body text','417','6-42','Verbatim excerpt','manual_cited','power_loss','{\"reset_mode\":\"P07.13=2 auto-clear; P07.13=1 manual at 0 Hz\",\"related_codes\":[\"P07.13\"]}')"
    )
    conn.execute(
        "INSERT INTO pack_items(doc_id,manufacturer,series,kind,code,title,body,pdf_page,printed_page,excerpt,provenance_tier,concepts,structured_facts) "
        "VALUES ('MAGNETEK_IMPULSE_G_MINI','Magnetek','Magnetek Impulse G+ Mini','parameter','B05.08','Fast Stop Time','Decel time for external fault. Default: 1.0 sec. Range: 0.0-25.5 sec.','61','61','Verbatim','manual_cited','','{\"default_value\":\"1.0 sec\",\"setting_range\":\"0.0-25.5 sec\"}')"
    )
    conn.execute("INSERT INTO pack_items_fts(pack_items_fts) VALUES ('rebuild')")
    conn.execute(
        "INSERT INTO canonical_concepts VALUES ('output_phase_loss','fault','Output Phase Loss')"
    )
    conn.execute(
        "INSERT INTO concept_mappings(concept_id,doc_id,series,item_id,code,title,page_ref,excerpt,provenance_tier) "
        "VALUES ('output_phase_loss','MAGNETEK_IMPULSE_G_MINI','Impulse G+ Mini',1,'LF','Output Phase Loss','p.138','ex','manual_cited')"
    )
    for idx, (c, lbl, pg) in enumerate(
        [
            ("oPL1", "Output phase loss U", "p.6-45"),
            ("oPL2", "Output phase loss V", "p.6-45"),
            ("oPL3", "Output phase loss W", "p.6-46"),
        ],
        start=2,
    ):
        conn.execute(
            "INSERT INTO concept_mappings(concept_id,doc_id,series,item_id,code,title,page_ref,excerpt,provenance_tier) "
            "VALUES ('output_phase_loss','AUTOMATIONDIRECT_GS20','GS20',?,?,?,?,'ex','manual_cited')",
            (idx, c, lbl, pg),
        )
    conn.commit()
    conn.close()

    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")

    # 1. Alias matching: 'DURApulse GS20' matches DB series 'AutomationDirect GS20' even with noisy query words
    res = store.lookup_oem_fault(
        "packaging conveyor sag dEb",
        manufacturer="AutomationDirect",
        model="DURApulse GS20",
        code="dEb",
        db_path=db,
    )
    assert res["status"] == "ok"
    hit = res["hits"][0]
    assert hit["code"] == "dEb"
    assert hit["pdf_page"] == "417"
    assert "body" not in hit and "verbatim_excerpt" not in hit
    assert hit["structured_facts"]["related_codes"] == ["P07.13"]

    # 2. Spec exact code + clean-room numeric facts under external_readonly
    spec = store.lookup_oem_spec(
        "B05.08 default range",
        manufacturer="Magnetek",
        model="IMPULSE G+ Mini",
        code="B05.08",
        db_path=db,
    )
    assert spec["status"] == "ok"
    assert spec["hits"][0]["structured_facts"]["default_value"] == "1.0 sec"
    assert spec["hits"][0]["structured_facts"]["setting_range"] == "0.0-25.5 sec"
    assert "body" not in spec["hits"][0]

    # 3. Multi-code crosswalk returns ALL 3 phase codes (oPL1, oPL2, oPL3) via brand aliases
    swap = store.swap_equipment_crosswalk(
        "Magnetek IMPULSE G+ Mini", "AutomationDirect DURApulse GS20", code="LF", db_path=db
    )
    assert swap["status"] == "ok"
    tgt_codes = {p["target_code"] for p in swap["pairs"]}
    assert tgt_codes == {"oPL1", "oPL2", "oPL3"}
    assert all("source_excerpt" not in p and "target_excerpt" not in p for p in swap["pairs"])


def test_clean_room_structured_facts_searchable_and_pair_sanitizes_prose(
    tmp_path: Path, monkeypatch
) -> None:
    import sqlite3

    db_path = tmp_path / "clean_ext.db"
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE pack_manifests (doc_id TEXT PRIMARY KEY, manufacturer TEXT, series TEXT, pdf_sha256 TEXT, trust_tier TEXT, source_file TEXT);
        CREATE TABLE pack_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT, manufacturer TEXT, series TEXT, kind TEXT,
            code TEXT, title TEXT, body TEXT, pdf_page TEXT, printed_page TEXT, excerpt TEXT,
            provenance_tier TEXT, concepts TEXT DEFAULT '', structured_facts TEXT NOT NULL DEFAULT '{}'
        );
        CREATE VIRTUAL TABLE pack_items_fts USING fts5(
            doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts,
            content='pack_items', content_rowid='id'
        );
        CREATE TRIGGER pack_items_ai AFTER INSERT ON pack_items BEGIN
            INSERT INTO pack_items_fts(rowid, doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts)
            VALUES (new.id, new.doc_id, new.manufacturer, new.series, new.code, new.title, new.body, new.excerpt, new.concepts, new.structured_facts);
        END;
        CREATE TABLE canonical_concepts (concept_id TEXT PRIMARY KEY, kind TEXT, label TEXT);
        CREATE TABLE concept_mappings (
            id INTEGER PRIMARY KEY AUTOINCREMENT, concept_id TEXT, doc_id TEXT, series TEXT,
            item_id INTEGER, code TEXT, title TEXT, page_ref TEXT, excerpt TEXT, provenance_tier TEXT
        );
        """
    )
    conn.execute(
        "INSERT INTO pack_manifests VALUES ('ATV320', 'Schneider Electric', 'Altivar ATV320', '', 'manual_cited', 'atv320.pdf')"
    )
    conn.execute(
        "INSERT INTO pack_manifests VALUES ('G120C', 'Siemens', 'SINAMICS G120C', '', 'manual_cited', 'g120c.pdf')"
    )
    conn.execute(
        "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "ATV320",
            "Schneider Electric",
            "Altivar ATV320",
            "fault",
            "SOF",
            "[Motor Overspeed] SOF",
            "",
            "418",
            "418",
            "",
            "manual_cited",
            "Motor Overspeed",
            json.dumps(
                {
                    "code": "SOF",
                    "related_codes": ["TFR", "HSP"],
                    "prose": "LEAKED PROSE",
                    "body": "LEAKED BODY",
                }
            ),
        ),
    )
    conn.execute(
        "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "G120C",
            "Siemens",
            "SINAMICS G120C",
            "fault",
            "F07901",
            "Motor overspeed",
            "",
            "710",
            "710",
            "",
            "manual_cited",
            "Motor Overspeed",
            json.dumps({"code": "F07901", "reaction": "OFF2", "excerpt": "LEAKED EXCERPT"}),
        ),
    )
    conn.execute("INSERT INTO canonical_concepts VALUES ('fault:overspeed', 'fault', 'Overspeed')")
    conn.execute(
        "INSERT INTO concept_mappings (concept_id, doc_id, series, item_id, code, title, page_ref, excerpt, provenance_tier) VALUES ('fault:overspeed', 'ATV320', 'Altivar ATV320', 1, 'SOF', '[Motor Overspeed] SOF', 'p.418', '', 'manual_cited')"
    )
    conn.execute(
        "INSERT INTO concept_mappings (concept_id, doc_id, series, item_id, code, title, page_ref, excerpt, provenance_tier) VALUES ('fault:overspeed', 'G120C', 'SINAMICS G120C', 2, 'F07901', 'Motor overspeed', 'p.710', '', 'manual_cited')"
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    # 1. FTS5 must match clean-room structured_facts token ('TFR') even when body & excerpt are empty!
    res = store.lookup_oem_fault("ATV320 TFR", db_path=db_path)
    assert res["status"] == "ok"
    assert res["hits"][0]["code"] == "SOF"
    assert "prose" not in res["hits"][0]["structured_facts"]
    assert "body" not in res["hits"][0]["structured_facts"]

    # 2. _format_pair must strip prose/body/excerpt inside structured_facts AND match target code filter!
    sw = store.swap_equipment_crosswalk("ATV320", "G120C", code="F07901", db_path=db_path)
    assert sw["status"] == "ok"
    p0 = sw["pairs"][0]
    assert p0["target_code"] == "F07901"
    assert "prose" not in p0["source_facts"] and "body" not in p0["source_facts"]
    assert "excerpt" not in p0["target_facts"]


def test_fts5_or_fallback_recovers_multiword_clean_room_queries_without_cross_model_bleed(
    tmp_path: Path, monkeypatch
) -> None:
    """Bug 8B: multi-word queries that fail strict AND match via ranked OR scoped to mfg/model."""
    db_path = tmp_path / "or_fallback.db"
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE pack_manifests (doc_id TEXT PRIMARY KEY, manufacturer TEXT, series TEXT, pdf_sha256 TEXT, trust_tier TEXT, source_file TEXT);
        CREATE TABLE pack_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT, manufacturer TEXT, series TEXT, kind TEXT,
            code TEXT, title TEXT, body TEXT, pdf_page TEXT, printed_page TEXT, excerpt TEXT,
            provenance_tier TEXT, concepts TEXT DEFAULT '', structured_facts TEXT NOT NULL DEFAULT '{}'
        );
        CREATE VIRTUAL TABLE pack_items_fts USING fts5(
            doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts,
            content='pack_items', content_rowid='id'
        );
        CREATE TRIGGER pack_items_ai AFTER INSERT ON pack_items BEGIN
            INSERT INTO pack_items_fts(rowid, doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts)
            VALUES (new.id, new.doc_id, new.manufacturer, new.series, new.code, new.title, new.body, new.excerpt, new.concepts, new.structured_facts);
        END;
        """
    )
    conn.executemany(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        [
            ("WAGO_750_8202", "WAGO", "750-8202", "sha1", "official_oem_pdf", "wago.json"),
            (
                "INTERROLL_MULTICONTROL",
                "Interroll",
                "MultiControl Analog Interface",
                "sha2",
                "official_oem_pdf",
                "interroll.json",
            ),
            (
                "ABB-PST-SOFTSTARTER",
                "ABB",
                "PST Softstarter",
                "sha3",
                "official_oem_pdf",
                "abb.json",
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                "WAGO_750_8202",
                "WAGO",
                "WAGO 750-8202",
                "fault",
                "Error Code 4",
                "Error Code 4 — Explanation of Blink Codes",
                "",
                "240",
                "240",
                "",
                "manual_cited",
                "",
                json.dumps(
                    {
                        "code": "Error Code 4",
                        "module_offset_formula": "n+1",
                        "ignored_modules": "non_process_data_modules",
                    }
                ),
            ),
            (
                "INTERROLL_MULTICONTROL",
                "Interroll",
                "Interroll MultiControl Analog Interface",
                "fault",
                "90",
                "Error 90 (ApplErrTemperature)",
                "",
                "63",
                "63",
                "",
                "manual_cited",
                "",
                json.dumps(
                    {
                        "code": "90",
                        "short_name": "ApplErrTemperature",
                        "affected_component": "brake_resistor",
                        "condition": "overtemperature",
                    }
                ),
            ),
            (
                "ABB-PST-SOFTSTARTER",
                "ABB",
                "ABB PST Softstarter",
                "spec",
                "Ambient temperature derating",
                "Ambient temperature derating",
                "",
                "12",
                "12",
                "",
                "manual_cited",
                "",
                json.dumps({"derating_rule": "0.8% per °C above 40 °C"}),
            ),
        ],
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")

    # 1. WAGO verbose query with words absent from clean-room row ('red', 'argument', '5', 'slot')
    wago = store.lookup_oem_fault(
        "I/O LED red blink code 4 argument 5 slot offset",
        manufacturer="WAGO",
        model="750-8202",
        db_path=db_path,
    )
    assert wago["status"] == "ok"
    assert wago["hits"][0]["code"] == "Error Code 4"
    assert wago["hits"][0]["structured_facts"]["module_offset_formula"] == "n+1"
    assert "body" not in wago["hits"][0] and "verbatim_excerpt" not in wago["hits"][0]

    # 2. Interroll verbose query
    ir = store.lookup_oem_fault(
        "conveyor Error 90 brake resistor overheating",
        manufacturer="Interroll",
        model="MultiControl",
        db_path=db_path,
    )
    assert ir["status"] == "ok"
    assert ir["hits"][0]["code"] == "90"
    assert ir["hits"][0]["structured_facts"]["affected_component"] == "brake_resistor"

    # 3. ABB PST spec query with extra words
    abb = store.lookup_oem_spec(
        "cabinet ambient temperature derating formula 55C",
        manufacturer="ABB",
        model="PST300",
        db_path=db_path,
    )
    assert abb["status"] == "ok"
    assert abb["hits"][0]["code"] == "Ambient temperature derating"

    # 4. Strict zero cross-model / nonexistent-code substitution MUST still hold
    wrong_model = store.lookup_oem_fault(
        "blink code 4 offset", manufacturer="WAGO", model="750-8212", db_path=db_path
    )
    assert wrong_model["status"] == "not_found"
    bad_code = store.lookup_oem_fault(
        "Error 99999 nonexistent", manufacturer="Interroll", model="MultiControl", db_path=db_path
    )
    assert bad_code["status"] == "not_found"


def _create_full_schema_pack_db(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE pack_manifests (
            doc_id TEXT PRIMARY KEY,
            manufacturer TEXT,
            series TEXT,
            pdf_sha256 TEXT,
            trust_tier TEXT,
            source_json TEXT
        );
        CREATE TABLE pack_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT,
            manufacturer TEXT,
            series TEXT,
            kind TEXT,
            code TEXT,
            title TEXT,
            body TEXT,
            pdf_page TEXT,
            printed_page TEXT,
            excerpt TEXT,
            provenance_tier TEXT,
            concepts TEXT,
            structured_facts TEXT
        );
        CREATE VIRTUAL TABLE pack_items_fts USING fts5(
            doc_id, manufacturer, series, kind, code, title, body, concepts, structured_facts,
            content='pack_items', content_rowid='id'
        );
        CREATE TRIGGER pack_items_ai AFTER INSERT ON pack_items BEGIN
            INSERT INTO pack_items_fts(rowid, doc_id, manufacturer, series, kind, code, title, body, concepts, structured_facts)
            VALUES (new.id, new.doc_id, new.manufacturer, new.series, new.kind, new.code, new.title, new.body, new.concepts, new.structured_facts);
        END;
        CREATE TABLE canonical_concepts (
            concept_id TEXT PRIMARY KEY,
            kind TEXT,
            label TEXT
        );
        CREATE TABLE concept_mappings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            concept_id TEXT,
            doc_id TEXT,
            series TEXT,
            item_id INTEGER,
            code TEXT,
            title TEXT,
            page_ref TEXT,
            excerpt TEXT
        );
        """
    )
    return conn


def test_pass5_or_fallback_fails_closed_for_nonexistent_dotted_and_embedded_codes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-1: Pass 5 OR-fallback must fail closed on nonexistent dotted/embedded OEM codes."""
    db_path = tmp_path / "p1_1_clean_room.db"
    conn = _create_full_schema_pack_db(db_path)
    conn.executemany(
        "INSERT INTO pack_manifests VALUES (?,?,?,?,?,?)",
        [
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "GS20",
                "s1",
                "official_oem_pdf",
                "gs20.json",
            ),
            (
                "AUTOMATIONDIRECT_GS2_DIRECT",
                "AutomationDirect",
                "GS2 AC Drive",
                "s2",
                "official_oem_pdf",
                "gs2.json",
            ),
            (
                "MAGNETEK_IMPULSE_G_MINI",
                "Magnetek",
                "Impulse G+ Mini",
                "s3",
                "official_oem_pdf",
                "mag.json",
            ),
            (
                "SIEMENS_SINAMICS_G120_CU240",
                "Siemens",
                "SINAMICS-G120-CU240",
                "s4",
                "official_oem_pdf",
                "cu240.json",
            ),
            (
                "INTERROLL_MULTICONTROL",
                "Interroll",
                "MultiControl Analog Interface",
                "s5",
                "official_oem_pdf",
                "ir.json",
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "AutomationDirect GS20",
                "parameter",
                "P08.42",
                "Some Parameter 42",
                "",
                "100",
                "4-42",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "P08.42", "default_value": "42"}),
            ),
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "AutomationDirect GS20",
                "fault",
                "oPL1",
                "Output Phase Loss Phase U",
                "",
                "200",
                "6-45",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "oPL1", "trigger_tags": ["output_phase_loss"]}),
            ),
            (
                "AUTOMATIONDIRECT_GS2_DIRECT",
                "AutomationDirect",
                "AutomationDirect GS2 AC Drive",
                "parameter",
                "P9.11",
                "Block Transfer Parameter 1 P0.00 to P8.01, P9.99 P9.99",
                "",
                "80",
                "4-10",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "P9.11", "default_value": "P9.99"}),
            ),
            (
                "MAGNETEK_IMPULSE_G_MINI",
                "Magnetek",
                "Magnetek Impulse G+ Mini",
                "parameter",
                "A1-01",
                "Access Level Selection",
                "",
                "50",
                "50",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "A1-01", "default_value": "2"}),
            ),
            (
                "SIEMENS_SINAMICS_G120_CU240",
                "Siemens",
                "Siemens SINAMICS-G120-CU240",
                "parameter",
                "p9601",
                "SI enable functions integrated in the drive",
                "",
                "300",
                "300",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "p9601", "default_value": "0"}),
            ),
            (
                "SIEMENS_SINAMICS_G120_CU240",
                "Siemens",
                "Siemens SINAMICS-G120-CU240",
                "fault",
                "F01600",
                "SI P1: STOP A initiated",
                "",
                "836",
                "836",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "F01600", "fault_values_r0949": {"1005": "sto_dip_on"}}),
            ),
            (
                "INTERROLL_MULTICONTROL",
                "Interroll",
                "Interroll MultiControl Analog Interface",
                "fault",
                "90",
                "Error 90 (ApplErrTemperature)",
                "",
                "63",
                "63",
                "",
                "manual_cited",
                "",
                json.dumps(
                    {
                        "code": "90",
                        "affected_component": "brake_resistor",
                        "condition": "overtemperature",
                        "voltage": "24 V",
                    }
                ),
            ),
        ],
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")

    # All 7 adversarial nonexistent-code queries + extra numeric/mixed checks MUST fail closed
    not_found_cases = [
        (store.lookup_oem_spec, "P99.99", "AutomationDirect", "GS20"),
        (store.lookup_oem_spec, "P88.42", "AutomationDirect", "GS20"),
        (store.lookup_oem_spec, "P9.99", "AutomationDirect", "GS2"),
        (store.lookup_oem_spec, "A99.99", "Magnetek", "IMPULSE"),
        (store.lookup_oem_spec, "p9999.7", "Siemens", "CU240"),
        (store.lookup_oem_fault, "F99999 STOP A", "Siemens", "CU240"),
        (store.lookup_oem_fault, "Error 99999 brake resistor", "Interroll", "MultiControl"),
        (store.lookup_oem_fault, "Error 24 brake resistor", "Interroll", "MultiControl"),
        (store.lookup_oem_spec, "P99.99 default setting", "AutomationDirect", "GS20"),
    ]
    for fn, query, mfg, model in not_found_cases:
        res = fn(query, manufacturer=mfg, model=model, db_path=db_path)
        assert res["status"] == "not_found", (
            f"Expected not_found for {query!r} ({model}), got {res}"
        )

    # Positive checks: real codes with extra words & model aliases still succeed
    ir_ok = store.lookup_oem_fault(
        "Error 90 brake resistor overheating",
        manufacturer="Interroll",
        model="MultiControl AI/BI",
        db_path=db_path,
    )
    assert ir_ok["status"] == "ok" and ir_ok["hits"][0]["code"] == "90"

    cu_ok = store.lookup_oem_fault(
        "F01600 STOP A", manufacturer="Siemens", model="CU240E-2", db_path=db_path
    )
    assert cu_ok["status"] == "ok" and cu_ok["hits"][0]["code"] == "F01600"

    gs20x_ok = store.lookup_oem_fault(
        "oPL1", manufacturer="AutomationDirect", model="GS20X", db_path=db_path
    )
    assert gs20x_ok["status"] == "ok" and gs20x_ok["hits"][0]["code"] == "oPL1"


def test_series_matching_prevents_cross_model_substring_bleed_and_preserves_aliases(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-2: Whole-token series matching prevents GS2->GS20 and GS1->GS10 bleed in lookups and crosswalk."""
    db_path = tmp_path / "p1_2_series_isolation.db"
    conn = _create_full_schema_pack_db(db_path)
    conn.executemany(
        "INSERT INTO pack_manifests VALUES (?,?,?,?,?,?)",
        [
            (
                "AUTOMATIONDIRECT_GS2_DIRECT",
                "AutomationDirect",
                "GS2 AC Drive",
                "s1",
                "official_oem_pdf",
                "gs2.json",
            ),
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "GS20",
                "s2",
                "official_oem_pdf",
                "gs20.json",
            ),
            (
                "neon_fc_automationdirect_gs1_45p0",
                "AutomationDirect",
                "AutomationDirect GS1-45P0",
                "s3",
                "official_oem_pdf",
                "gs1.json",
            ),
            (
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "DuraPulse GS10 AC Drive (Full Manual)",
                "s4",
                "official_oem_pdf",
                "gs10.json",
            ),
            (
                "SIEMENS_SINAMICS_G120C_LIST",
                "Siemens",
                "SINAMICS-G120C",
                "s5",
                "official_oem_pdf",
                "g120c.json",
            ),
            (
                "ABB-PST-SOFTSTARTER",
                "ABB",
                "abb-pst-softstarter",
                "s6",
                "official_oem_pdf",
                "pst.json",
            ),
            (
                "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",
                "Schneider Electric",
                "Altivar-ATV320",
                "s7",
                "official_oem_pdf",
                "atv.json",
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO pack_items (id, doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                1,
                "AUTOMATIONDIRECT_GS2_DIRECT",
                "AutomationDirect",
                "AutomationDirect GS2 AC Drive",
                "parameter",
                "P1.01",
                "Acceleration Time",
                "",
                "40",
                "3-12",
                "",
                "manual_cited",
                "param:accel_time_1",
                json.dumps({"code": "P1.01", "default_value": "10.0 sec"}),
            ),
            (
                2,
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "AutomationDirect GS20",
                "fault",
                "oPL1",
                "Output Phase Loss U",
                "",
                "200",
                "6-45",
                "",
                "manual_cited",
                "fault:output_phase_loss",
                json.dumps({"code": "oPL1"}),
            ),
            (
                3,
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "AutomationDirect GS20",
                "fault",
                "dEb",
                "Deceleration Energy Backup",
                "",
                "201",
                "6-46",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "dEb"}),
            ),
            (
                4,
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "AutomationDirect GS20",
                "parameter",
                "P05.01",
                "Full-load Current Motor 1",
                "",
                "140",
                "4-140",
                "",
                "manual_cited",
                "param:accel_time_1",
                json.dumps({"code": "P05.01", "default_value": "90% rated"}),
            ),
            (
                5,
                "neon_fc_automationdirect_gs1_45p0",
                "AutomationDirect",
                "AutomationDirect GS1-45P0",
                "fault",
                "oL",
                "Overload",
                "",
                "10",
                "10",
                "",
                "manual_cited",
                "fault:motor_overload",
                json.dumps({"code": "oL"}),
            ),
            (
                6,
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "AutomationDirect DuraPulse GS10 AC Drive",
                "fault",
                "ocA",
                "Overcurrent during accel",
                "",
                "339",
                "6-10",
                "",
                "manual_cited",
                "fault:motor_overload",
                json.dumps({"code": "ocA"}),
            ),
            (
                7,
                "SIEMENS_SINAMICS_G120C_LIST",
                "Siemens",
                "Siemens SINAMICS-G120C",
                "parameter",
                "p1120",
                "Ramp-up time",
                "",
                "120",
                "120",
                "",
                "manual_cited",
                "param:accel_time_1",
                json.dumps({"code": "p1120", "default_value": "10.0 s"}),
            ),
            (
                8,
                "SIEMENS_SINAMICS_G120C_LIST",
                "Siemens",
                "Siemens SINAMICS-G120C",
                "fault",
                "F30005",
                "Power unit overload I2t",
                "",
                "400",
                "400",
                "",
                "manual_cited",
                "fault:motor_overload",
                json.dumps({"code": "F30005"}),
            ),
            (
                9,
                "ABB-PST-SOFTSTARTER",
                "ABB",
                "ABB abb-pst-softstarter",
                "fault",
                "SC SCR",
                "Thyristor short circuit fault",
                "",
                "182",
                "182",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "SC SCR"}),
            ),
            (
                10,
                "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",
                "Schneider Electric",
                "Schneider Electric Altivar-ATV320",
                "parameter",
                "CLI",
                "Current limitation",
                "",
                "110",
                "110",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "CLI"}),
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO canonical_concepts VALUES (?,?,?)",
        [
            ("param:accel_time_1", "parameter", "Acceleration Time 1"),
            ("fault:motor_overload", "fault", "Motor Overload"),
        ],
    )
    conn.executemany(
        "INSERT INTO concept_mappings (concept_id, doc_id, series, item_id, code, title, page_ref, excerpt) VALUES (?,?,?,?,?,?,?,?)",
        [
            (
                "param:accel_time_1",
                "AUTOMATIONDIRECT_GS2_DIRECT",
                "GS2 AC Drive",
                1,
                "P1.01",
                "Acceleration Time",
                "3-12",
                "",
            ),
            (
                "param:accel_time_1",
                "AUTOMATIONDIRECT_GS20",
                "GS20",
                4,
                "P05.01",
                "GS20 decoy",
                "4-140",
                "",
            ),
            (
                "param:accel_time_1",
                "SIEMENS_SINAMICS_G120C_LIST",
                "SINAMICS-G120C",
                7,
                "p1120",
                "Ramp-up time",
                "120",
                "",
            ),
            (
                "fault:motor_overload",
                "neon_fc_automationdirect_gs1_45p0",
                "AutomationDirect GS1-45P0",
                5,
                "oL",
                "Overload",
                "10",
                "",
            ),
            (
                "fault:motor_overload",
                "AUTOMATIONDIRECT-GS10-FULL",
                "DuraPulse GS10 AC Drive (Full Manual)",
                6,
                "ocA",
                "Overcurrent",
                "6-10",
                "",
            ),
            (
                "fault:motor_overload",
                "SIEMENS_SINAMICS_G120C_LIST",
                "SINAMICS-G120C",
                8,
                "F30005",
                "Power unit overload",
                "400",
                "",
            ),
        ],
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")

    # GS2 must NEVER match GS20 items
    for fn, q in (
        (store.lookup_oem_fault, "oPL1"),
        (store.lookup_oem_fault, "dEb"),
        (store.lookup_oem_spec, "P05.01"),
    ):
        res = fn(q, manufacturer="AutomationDirect", model="GS2", db_path=db_path)
        assert res["status"] == "not_found", f"GS2 bled into GS20 on {q!r}: {res}"

    # GS2 still finds its own parameter
    gs2_ok = store.lookup_oem_spec(
        "P1.01", manufacturer="AutomationDirect", model="GS2", db_path=db_path
    )
    assert gs2_ok["status"] == "ok" and gs2_ok["hits"][0]["doc_id"] == "AUTOMATIONDIRECT_GS2_DIRECT"

    # GS1 must NEVER match GS10 items
    gs1_no_gs10 = store.lookup_oem_fault(
        "ocA", manufacturer="AutomationDirect", model="GS1", db_path=db_path
    )
    assert gs1_no_gs10["status"] == "not_found"
    gs1_ok = store.lookup_oem_fault(
        "oL", manufacturer="AutomationDirect", model="GS1", db_path=db_path
    )
    assert (
        gs1_ok["status"] == "ok"
        and gs1_ok["hits"][0]["doc_id"] == "neon_fc_automationdirect_gs1_45p0"
    )

    # Crosswalk GS2 -> G120C must return zero GS20 rows
    xw_gs2 = store.swap_equipment_crosswalk("GS2", "G120C", db_path=db_path)
    assert xw_gs2["status"] == "ok"
    assert len(xw_gs2["pairs"]) == 1
    assert xw_gs2["pairs"][0]["source_doc_id"] == "AUTOMATIONDIRECT_GS2_DIRECT"
    assert all("GS20" not in p["source_doc_id"] for p in xw_gs2["pairs"])

    # Crosswalk GS1 -> G120C must return zero GS10 rows
    xw_gs1 = store.swap_equipment_crosswalk("GS1", "G120C", db_path=db_path)
    assert xw_gs1["status"] == "ok"
    assert all("GS10" not in p["source_doc_id"] for p in xw_gs1["pairs"])
    assert xw_gs1["pairs"][0]["source_doc_id"] == "neon_fc_automationdirect_gs1_45p0"

    # Family aliases still resolve cleanly
    assert (
        store.lookup_oem_fault(
            "oPL1", manufacturer="AutomationDirect", model="GS20X", db_path=db_path
        )["hits"][0]["doc_id"]
        == "AUTOMATIONDIRECT_GS20"
    )
    assert (
        store.lookup_oem_fault("SC SCR", manufacturer="ABB", model="PST300", db_path=db_path)[
            "hits"
        ][0]["doc_id"]
        == "ABB-PST-SOFTSTARTER"
    )
    assert (
        store.lookup_oem_spec(
            "CLI", manufacturer="Schneider", model="ATV320U40N4B", db_path=db_path
        )["hits"][0]["doc_id"]
        == "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING"
    )


def test_ranking_boosts_rich_structured_facts_and_exact_series_over_empty_presets(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2-1: Rows with concrete structured_facts + exact manifest series rank #0 over empty presets."""
    db_path = tmp_path / "p2_1_ranking.db"
    conn = _create_full_schema_pack_db(db_path)
    conn.executemany(
        "INSERT INTO pack_manifests VALUES (?,?,?,?,?,?)",
        [
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "GS20",
                "s1",
                "official_oem_pdf",
                "gs20.json",
            ),
            (
                "AUTOMATIONDIRECT_HVAC_DRIVES",
                "AutomationDirect",
                "GS30",
                "s2",
                "official_oem_pdf",
                "gs30.json",
            ),
            ("siemens_g120", "Siemens", "SINAMICS G120", "s3", "official_oem_pdf", "g120.json"),
            (
                "SIEMENS_SINAMICS_G120C_LIST",
                "Siemens",
                "SINAMICS-G120C",
                "s4",
                "official_oem_pdf",
                "g120c.json",
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO pack_items (doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            # GS20 P05.01: empty-facts "Default setting" preset + "Model dependent" summary + rich detail + P05.05 decoy
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "AutomationDirect GS20",
                "parameter",
                "P05.01",
                "Full-load current for induction motor 1 (A) Default setting",
                "",
                "238",
                "4-238",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "P05.01", "item_kind": "parameter"}),
            ),
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "AutomationDirect GS20",
                "parameter",
                "P05.01",
                "Induction Motor 1, Full-load amps",
                "",
                "24",
                "4-24",
                "",
                "manual_cited",
                "",
                json.dumps(
                    {
                        "code": "P05.01",
                        "default_value": "Model dependent",
                        "setting_range": "10-120%",
                    }
                ),
            ),
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "AutomationDirect GS20",
                "parameter",
                "P05.05",
                "No-load Current for Induction Motor 1 (A)",
                "",
                "141",
                "4-141",
                "",
                "manual_cited",
                "",
                json.dumps(
                    {
                        "code": "P05.05",
                        "default_value": "40% rated",
                        "related_codes": ["P05.01"],
                        "setting_range": "0.00-P05.01 default Model dependent",
                    }
                ),
            ),
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "AutomationDirect GS20",
                "parameter",
                "P05.01",
                "Full-load Current for Induction Motor 1 (A)",
                "",
                "140",
                "4-140",
                "",
                "manual_cited",
                "",
                json.dumps(
                    {"code": "P05.01", "default_value": "90% rated", "setting_range": "10-120%"}
                ),
            ),
            # GS30 P00.17: empty-facts "Default setting" preset vs rich 4 kHz detail
            (
                "AUTOMATIONDIRECT_HVAC_DRIVES",
                "AutomationDirect",
                "AutomationDirect GS30",
                "parameter",
                "P00.17",
                "Carrier Frequency Default setting",
                "",
                "283",
                "4-283",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "P00.17", "item_kind": "parameter"}),
            ),
            (
                "AUTOMATIONDIRECT_HVAC_DRIVES",
                "AutomationDirect",
                "AutomationDirect GS30",
                "parameter",
                "P00.17",
                "Carrier Frequency",
                "",
                "6",
                "4-6",
                "",
                "manual_cited",
                "",
                json.dumps(
                    {"code": "P00.17", "default_value": "4 kHz", "setting_range": "2-15 kHz"}
                ),
            ),
            # Siemens G120C p0305: generic row with g120c alias vs exact G120C list manual p.60
            (
                "siemens_g120",
                "Siemens",
                "Siemens SINAMICS G120 G120C",
                "parameter",
                "p0305",
                "Rated motor current",
                "",
                "53",
                "53",
                "",
                "manual_cited",
                "",
                "{}",
            ),
            (
                "SIEMENS_SINAMICS_G120C_LIST",
                "Siemens",
                "Siemens SINAMICS-G120C",
                "parameter",
                "p0305",
                "Rated motor current",
                "",
                "60",
                "60",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "p0305", "default_value": "0.00 [Arms]"}),
            ),
        ],
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")

    for q in ("P05.01", "P05.01 default setting"):
        res = store.lookup_oem_spec(
            q, manufacturer="AutomationDirect", model="GS20", db_path=db_path
        )
        assert res["hits"][0]["code"] == "P05.01"
        assert res["hits"][0]["printed_page"] == "4-140"
        assert res["hits"][0]["structured_facts"]["default_value"] == "90% rated"

    for q in ("P00.17", "P00.17 default setting"):
        res = store.lookup_oem_spec(
            q, manufacturer="AutomationDirect", model="GS30", db_path=db_path
        )
        assert res["hits"][0]["printed_page"] == "4-6"
        assert res["hits"][0]["structured_facts"]["default_value"] == "4 kHz"

    g120c = store.lookup_oem_spec(
        "p0305 rated motor current", manufacturer="Siemens", model="G120C", db_path=db_path
    )
    assert g120c["hits"][0]["doc_id"] == "SIEMENS_SINAMICS_G120C_LIST"
    assert g120c["hits"][0]["printed_page"] == "60"
    assert g120c["hits"][0]["structured_facts"]["default_value"] == "0.00 [Arms]"


def test_p1_1_altivar_commercial_model_aliases_match_atv320_without_cross_model_bleed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-1: Official commercial names like 'Altivar 320' resolve to SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING with zero bleed."""
    assert store._series_match_tokens("Altivar 320") == ["atv320"]
    assert store._series_match_tokens("Altivar 340") == ["atv340"]
    assert store._series_match_tokens("Altivar Machine 320") == ["atv320"]
    assert store._series_match_tokens("Altivar-ATV320") == ["atv320"]
    assert store._series_match_tokens("ATV 320") == ["atv320"]
    assert store._series_match_tokens("SINAMICS 120") == ["sinamics", "120"]

    db_path = tmp_path / "p1_1_altivar.db"
    conn = _create_full_schema_pack_db(db_path)
    conn.executemany(
        "INSERT INTO pack_manifests VALUES (?,?,?,?,?,?)",
        [
            (
                "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",
                "Schneider Electric",
                "Altivar-ATV320",
                "s1",
                "official_oem_pdf",
                "atv320.json",
            ),
            (
                "SIEMENS_SINAMICS_G120C_LIST",
                "Siemens",
                "SINAMICS-G120C",
                "s2",
                "official_oem_pdf",
                "g120c.json",
            ),
            (
                "OTHER_VENDOR_320",
                "OtherVendor",
                "OtherDrive 320",
                "s3",
                "official_oem_pdf",
                "other320.json",
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO pack_items (id, doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                1,
                "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",
                "Schneider Electric",
                "Schneider Electric Altivar-ATV320",
                "fault",
                "SOF",
                "[Motor Overspeed] SOF",
                "",
                "418",
                "418",
                "",
                "manual_cited",
                "fault:overspeed",
                json.dumps({"code": "SOF", "related_codes": ["TFR", "HSP"]}),
            ),
            (
                2,
                "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",
                "Schneider Electric",
                "Schneider Electric Altivar-ATV320",
                "parameter",
                "CLI",
                "Current limitation",
                "",
                "110",
                "110",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "CLI", "default_value": "1.5 In"}),
            ),
            (
                3,
                "SIEMENS_SINAMICS_G120C_LIST",
                "Siemens",
                "Siemens SINAMICS-G120C",
                "fault",
                "F07901",
                "Motor overspeed",
                "",
                "710",
                "710",
                "",
                "manual_cited",
                "fault:overspeed",
                json.dumps({"code": "F07901"}),
            ),
            (
                4,
                "OTHER_VENDOR_320",
                "OtherVendor",
                "OtherDrive 320",
                "fault",
                "E320",
                "Unrelated 320 fault",
                "",
                "12",
                "12",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "E320"}),
            ),
        ],
    )
    conn.execute("INSERT INTO canonical_concepts VALUES ('fault:overspeed', 'fault', 'Overspeed')")
    conn.executemany(
        "INSERT INTO concept_mappings (concept_id, doc_id, series, item_id, code, title, page_ref, excerpt) VALUES (?,?,?,?,?,?,?,?)",
        [
            (
                "fault:overspeed",
                "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",
                "Altivar-ATV320",
                1,
                "SOF",
                "[Motor Overspeed] SOF",
                "p.418",
                "",
            ),
            (
                "fault:overspeed",
                "SIEMENS_SINAMICS_G120C_LIST",
                "SINAMICS-G120C",
                3,
                "F07901",
                "Motor overspeed",
                "p.710",
                "",
            ),
        ],
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")

    for model_variant in (
        "Altivar 320",
        "Altivar-320",
        "Altivar Machine 320",
        "ATV 320",
        "Altivar-ATV320",
    ):
        fault = store.lookup_oem_fault(
            "SOF", manufacturer="Schneider Electric", model=model_variant, db_path=db_path
        )
        assert fault["status"] == "ok", f"Failed for model={model_variant!r}: {fault}"
        assert fault["hits"][0]["doc_id"] == "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING"
        assert fault["hits"][0]["code"] == "SOF"

        spec = store.lookup_oem_spec(
            "CLI", manufacturer="Schneider", model=model_variant, db_path=db_path
        )
        assert spec["status"] == "ok", f"Spec failed for model={model_variant!r}: {spec}"
        assert spec["hits"][0]["doc_id"] == "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING"

    # Query-only lookup (without explicit model param) also resolves 'Altivar 320'
    query_only = store.lookup_oem_fault("Altivar 320 SOF", db_path=db_path)
    assert query_only["status"] == "ok"
    assert query_only["hits"][0]["doc_id"] == "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING"

    # Crosswalk using commercial model name 'Altivar 320'
    swap = store.swap_equipment_crosswalk("Altivar 320", "SINAMICS G120C", db_path=db_path)
    assert swap["status"] == "ok"
    assert swap["pairs"][0]["source_doc_id"] == "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING"
    assert swap["pairs"][0]["target_doc_id"] == "SIEMENS_SINAMICS_G120C_LIST"

    # Zero cross-model bleed: Altivar 340 must NEVER match ATV320, and Altivar 320 must NEVER match OtherDrive 320
    no_340 = store.lookup_oem_fault(
        "SOF", manufacturer="Schneider Electric", model="Altivar 340", db_path=db_path
    )
    assert no_340["status"] == "not_found"
    no_other = store.lookup_oem_fault("E320", model="Altivar 320", db_path=db_path)
    assert no_other["status"] == "not_found"


def test_p2_a2_two_way_altivar_atv_parity_without_sibling_collision(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2-A2: ATV320 recalls Altivar 320 / Altivar320 packs symmetrically with zero collision against ATV312/ATV340/ATV630."""
    assert store._series_match_tokens("Altivar320") == ["atv320"]

    db_path = tmp_path / "p2_a2_altivar_two_way.db"
    conn = _create_full_schema_pack_db(db_path)
    conn.executemany(
        "INSERT INTO pack_manifests VALUES (?,?,?,?,?,?)",
        [
            (
                "SCHNEIDER_ALTIVAR_320_COMMERCIAL",
                "Schneider Electric",
                "Altivar 320",
                "s1",
                "official_oem_pdf",
                "altivar320.json",
            ),
            (
                "SCHNEIDER_ALTIVAR320_COMPACT",
                "Schneider Electric",
                "Altivar320",
                "s2",
                "official_oem_pdf",
                "altivar320c.json",
            ),
            (
                "SCHNEIDER_ATV312",
                "Schneider Electric",
                "Altivar-ATV312",
                "s3",
                "official_oem_pdf",
                "atv312.json",
            ),
            (
                "SCHNEIDER_ATV340",
                "Schneider Electric",
                "Altivar-ATV340",
                "s4",
                "official_oem_pdf",
                "atv340.json",
            ),
            (
                "SCHNEIDER_ATV630",
                "Schneider Electric",
                "Altivar-ATV630",
                "s5",
                "official_oem_pdf",
                "atv630.json",
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO pack_items (id, doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                1,
                "SCHNEIDER_ALTIVAR_320_COMMERCIAL",
                "Schneider Electric",
                "Altivar 320",
                "fault",
                "SOF",
                "Motor Overspeed",
                "",
                "418",
                "418",
                "",
                "manual_cited",
                "fault:overspeed",
                json.dumps({"code": "SOF"}),
            ),
            (
                2,
                "SCHNEIDER_ALTIVAR320_COMPACT",
                "Schneider Electric",
                "Altivar320",
                "parameter",
                "CLI",
                "Current limitation",
                "",
                "110",
                "110",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "CLI"}),
            ),
            (
                3,
                "SCHNEIDER_ATV312",
                "Schneider Electric",
                "Altivar-ATV312",
                "fault",
                "SOF",
                "ATV312 Overspeed",
                "",
                "50",
                "50",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "SOF"}),
            ),
            (
                4,
                "SCHNEIDER_ATV340",
                "Schneider Electric",
                "Altivar-ATV340",
                "fault",
                "SOF",
                "ATV340 Overspeed",
                "",
                "60",
                "60",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "SOF"}),
            ),
            (
                5,
                "SCHNEIDER_ATV630",
                "Schneider Electric",
                "Altivar-ATV630",
                "fault",
                "SOF",
                "ATV630 Overspeed",
                "",
                "70",
                "70",
                "",
                "manual_cited",
                "",
                json.dumps({"code": "SOF"}),
            ),
        ],
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")

    # Reverse direction: querying 'ATV320' recalls both 'Altivar 320' and 'Altivar320' rows!
    rev_fault = store.lookup_oem_fault(
        "SOF", manufacturer="Schneider Electric", model="ATV320", db_path=db_path
    )
    assert rev_fault["status"] == "ok"
    assert [h["doc_id"] for h in rev_fault["hits"]] == ["SCHNEIDER_ALTIVAR_320_COMMERCIAL"]

    rev_query_only = store.lookup_oem_fault("ATV320 SOF", db_path=db_path)
    assert rev_query_only["status"] == "ok"
    assert [h["doc_id"] for h in rev_query_only["hits"]] == ["SCHNEIDER_ALTIVAR_320_COMMERCIAL"]

    rev_spec = store.lookup_oem_spec(
        "CLI", manufacturer="Schneider Electric", model="ATV320", db_path=db_path
    )
    assert rev_spec["status"] == "ok"
    assert [h["doc_id"] for h in rev_spec["hits"]] == ["SCHNEIDER_ALTIVAR320_COMPACT"]

    # Zero sibling collision against ATV312 / ATV340 / ATV630
    for sibling_model, expected_doc in (
        ("Altivar 312", "SCHNEIDER_ATV312"),
        ("ATV312", "SCHNEIDER_ATV312"),
        ("Altivar 340", "SCHNEIDER_ATV340"),
        ("ATV340", "SCHNEIDER_ATV340"),
        ("Altivar 630", "SCHNEIDER_ATV630"),
        ("ATV630", "SCHNEIDER_ATV630"),
    ):
        sib = store.lookup_oem_fault(
            "SOF", manufacturer="Schneider Electric", model=sibling_model, db_path=db_path
        )
        assert sib["status"] == "ok"
        assert [h["doc_id"] for h in sib["hits"]] == [expected_doc]
