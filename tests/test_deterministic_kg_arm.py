"""Deterministic $0 unit & integration test suite for Arm E (deterministic KG comparison).

Covers:
  - Canonical 14 ENTITY_TYPES / 19 RELATIONSHIP_TYPES parity with mira-hub types.ts
  - Deterministic UUIDv5 parity with tools/load_manifest_to_kg.py
  - Clean-room compiler bit-for-bit SHA-256 determinism, zero-prose & zero-host-path invariants
  - Strict approval_state = 'verified' isolation ('proposed' / field_verify invisible to queries)
  - Cycle-protected recursive CTEs: maintenance_context, root_cause_chain, impact_analysis,
    traverse_chain, plus Rosetta Stone similar_to cross-vendor traversal
  - Deterministic mira_safety_guard safety_stop BEFORE sqlite3.connect()
  - Arm D (3 tools) vs Arm E (4 tools) live stdio JSON-RPC 2.0 MCP handshake
  - four_arm_eval.py Arm E runner, CLI validation, and E-vs-D McNemar + Wilson CI + clustered CIs
"""

from __future__ import annotations

import json
import re
import sqlite3
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
BENCH_DIR = REPO_ROOT / "tools" / "benchmarks"
MIRA_MCP_DIR = REPO_ROOT / "mira-mcp"
SAFETY_DIR = REPO_ROOT / "packages" / "mira-safety-guard" / "python"
for _p in (BENCH_DIR, MIRA_MCP_DIR, SAFETY_DIR):
    _ps = str(_p)
    if _ps not in sys.path:
        sys.path.insert(0, _ps)

import compile_deterministic_kg as cdk  # noqa: E402
import competitive_advantage_eval as cae  # noqa: E402
import four_arm_eval as fae  # noqa: E402
import kg_sqlite_store as kgs  # noqa: E402
import mcp_profile  # noqa: E402
import stdio_alldata_server as stdio_srv  # noqa: E402

CV101_MODEL_DIR = REPO_ROOT / "plc" / "conv_simple_electrical" / "model"


def _build_synthetic_oem_db(db_path: Path) -> Path:
    """Create a rich clean-room OEM DB fixture including adversarial prose/host-path noise."""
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
            concepts TEXT DEFAULT '',
            structured_facts TEXT NOT NULL DEFAULT '{}'
        );
        CREATE VIRTUAL TABLE pack_items_fts USING fts5(
            doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts,
            content='pack_items',
            content_rowid='id'
        );
        CREATE TRIGGER pack_items_ai AFTER INSERT ON pack_items BEGIN
            INSERT INTO pack_items_fts(
                rowid, doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts
            ) VALUES (
                new.id, new.doc_id, new.manufacturer, new.series, new.code, new.title,
                new.body, new.excerpt, new.concepts, new.structured_facts
            );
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
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "DURApulse GS20",
                "a" * 64,
                "candidate_manual_cited",
                "/Users/attacker/private/gs20.json",  # adversarial host path must NEVER enter KG
            ),
            (
                "powerflex_525",
                "Rockwell Automation",
                "PowerFlex 525",
                "b" * 64,
                "manual_cited",
                "pf525.json",
            ),
            (
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "DURApulse GS10",
                "c" * 64,
                "candidate_manual_cited",
                "gs10.json",
            ),
        ],
    )
    items = [
        (
            "AUTOMATIONDIRECT_GS20",
            "AutomationDirect",
            "DURApulse GS20",
            "fault",
            "CE10",
            "Communication error 10 (CE10)",
            "VERBATIM MANUAL BODY MUST BE STRIPPED",
            "412",
            "6-19",
            "VERBATIM EXCERPT MUST BE STRIPPED",
            "manual_cited",
            "fault:comm_loss",
            json.dumps(
                {
                    "code": "CE10",
                    "item_kind": "fault",
                    "trigger_tags": ["communication_fault"],
                    "affected_component": "rs485_modbus_port",
                    "check_targets": ["rs485_wiring", "baud_rate"],
                    "reset_condition": "Immediately reset",
                    "reset_method": "Manual reset",
                    "reaction": "OFF2",
                    "acknowledge": "POWER ON",
                    "related_codes": ["P09.03", "P09.02"],
                    "param_conditions": {"P09.02=0": "drive_keeps_running"},
                    # Adversarial clean-room poison keys that compiler MUST scrub
                    "body": "DO NOT COPY VERBATIM",
                    "excerpt": "DO NOT COPY EXCERPT",
                    "leaked_path": "/Users/attacker/secret/manual.pdf",
                }
            ),
        ),
        (
            "AUTOMATIONDIRECT_GS20",
            "AutomationDirect",
            "DURApulse GS20",
            "parameter",
            "P09.03",
            "Modbus communication timeout",
            "",
            "215",
            "4-95",
            "",
            "manual_cited",
            "param:comm_timeout",
            json.dumps(
                {
                    "code": "P09.03",
                    "item_kind": "parameter",
                    "default_value": "0.0 sec",
                    "setting_range": "0.0-60.0 sec",
                    "related_codes": ["P09.02"],
                }
            ),
        ),
        (
            "AUTOMATIONDIRECT_GS20",
            "AutomationDirect",
            "DURApulse GS20",
            "parameter",
            "P09.02",
            "Transmission fault treatment",
            "",
            "214",
            "4-94",
            "",
            "manual_cited",
            "",
            json.dumps(
                {
                    "code": "P09.02",
                    "item_kind": "parameter",
                    "default_value": "3",
                    "related_codes": ["P09.03"],
                }
            ),
        ),
        (
            "powerflex_525",
            "Rockwell Automation",
            "PowerFlex 525",
            "fault",
            "F081",
            "Comm Loss",
            "",
            "142",
            "142",
            "",
            "manual_cited",
            "fault:comm_loss",
            json.dumps(
                {
                    "code": "F081",
                    "item_kind": "fault",
                    "trigger_tags": ["communication_fault"],
                    "check_targets": ["dsi_rs485_cable"],
                    "reset_method": "Clear fault after link restores",
                }
            ),
        ),
        (
            "AUTOMATIONDIRECT-GS10-FULL",
            "AutomationDirect",
            "DURApulse GS10",
            "fault",
            "ocA",
            "Over-current during acceleration (ocA)",
            "",
            "339",
            "6-17",
            "",
            "manual_cited",
            "fault:overcurrent",
            json.dumps(
                {
                    "code": "ocA",
                    "item_kind": "fault",
                    "trigger_tags": ["overcurrent_accel"],
                    "check_targets": ["motor_wiring", "accel_ramp"],
                    "related_codes": ["P01.12"],
                }
            ),
        ),
        (
            "AUTOMATIONDIRECT-GS10-FULL",
            "AutomationDirect",
            "DURApulse GS10",
            "parameter",
            "P01.12",
            "Acceleration time 1",
            "",
            "190",
            "4-69",
            "",
            "manual_cited",
            "param:accel_time_1",
            json.dumps(
                {
                    "code": "P01.12",
                    "item_kind": "parameter",
                    "default_value": "10.0 sec",
                }
            ),
        ),
    ]
    conn.executemany(
        """
        INSERT INTO pack_items (
            doc_id, manufacturer, series, kind, code, title, body,
            pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        items,
    )
    conn.execute(
        "INSERT INTO canonical_concepts VALUES (?, ?, ?)",
        ("fault:comm_loss", "fault", "Communication / Fieldbus / Modbus Loss"),
    )
    conn.executemany(
        """
        INSERT INTO concept_mappings (
            concept_id, doc_id, series, item_id, code, title, page_ref, excerpt, provenance_tier
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [
            (
                "fault:comm_loss",
                "AUTOMATIONDIRECT_GS20",
                "DURApulse GS20",
                1,
                "CE10",
                "Communication error 10",
                "p.6-19",
                "",
                "manual_cited",
            ),
            (
                "fault:comm_loss",
                "powerflex_525",
                "PowerFlex 525",
                4,
                "F081",
                "Comm Loss",
                "p.142",
                "",
                "manual_cited",
            ),
        ],
    )
    conn.commit()
    conn.close()
    return db_path


def _write_synthetic_procedure_json(path: Path) -> Path:
    payload = {
        "procedure_id": "rockwell.smc_flex.troubleshooting.fig77",
        "source": {
            "manufacturer": "Rockwell Automation",
            "product": "SMC Flex Smart Motor Controller",
            "publication": "150-UM008J-EN-P",
            "revision_date": "2025-04",
            "chapter": "Chapter 9 - Troubleshooting",
        },
        "applies_to": {"product_family": "smc_flex", "publications": ["150-UM008J-EN-P"]},
        "safety_prerequisites": [
            {
                "id": "S1",
                "page": 103,
                "kind": "hazard",
                "text": "SHOCK HAZARD: Hazardous voltage is present even when off. Disconnect main power. NFPA 70E qualified personnel only.",
            },
            {
                "id": "S2",
                "page": 103,
                "kind": "equipment_damage",
                "text": "Disconnect controller from motor before measuring insulation resistance (megger) to avoid SCR failure.",
            },
            {
                "id": "S3",
                "page": 106,
                "kind": "hazard",
                "text": "Disconnect main power before the Power Module Check; mark wires and record parameters.",
            },
        ],
        "nodes": {
            "t45": {
                "type": "symptom_table",
                "page": 105,
                "table": "Table 45 - Motor Will Not Start",
                "rows": {
                    "stopped_0a": {
                        "display": "Stopped 0.0 Amps",
                        "causes": ["SMC Enable input is open at terminal 13", "Control voltage"],
                        "solutions": ["Check wiring", "Check control voltage"],
                    }
                },
            },
            "m_scr": {
                "type": "measurement",
                "page": 106,
                "title": "Shorted SCR Test",
                "requires_safety": ["S1", "S3"],
                "quantity": "resistance",
                "unit": "ohm",
                "per": ["L1-T1", "L2-T2", "L3-T3"],
                "pass_if": {"op": ">", "value": 5000},
            },
        },
    }
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return path


@pytest.fixture
def compiled_kg_fixture(tmp_path: Path) -> tuple[Path, Path, dict[str, Any]]:
    oem_db = _build_synthetic_oem_db(tmp_path / "oem_fixture.db")
    proc_json = _write_synthetic_procedure_json(tmp_path / "smcflex_poc.procedure.json")
    kg_db = tmp_path / "deterministic_kg.db"
    summary = cdk.compile_deterministic_kg(
        oem_db_path=oem_db,
        output_path=kg_db,
        cv101_dir=CV101_MODEL_DIR,
        procedure_json_path=proc_json,
    )
    return oem_db, kg_db, summary


# ---------------------------------------------------------------------------
# 1. Canonical Schema & Deterministic UUIDv5 Parity
# ---------------------------------------------------------------------------


def test_canonical_entity_and_relationship_types_match_mira_hub_types_ts() -> None:
    types_ts = (REPO_ROOT / "mira-hub" / "src" / "lib" / "knowledge-graph" / "types.ts").read_text(
        encoding="utf-8"
    )

    m_ent = re.search(r"export const ENTITY_TYPES = \[(.*?)\] as const;", types_ts, re.S)
    m_rel = re.search(r"export const RELATIONSHIP_TYPES = \[(.*?)\] as const;", types_ts, re.S)
    assert m_ent is not None and m_rel is not None

    ts_entities = tuple(re.findall(r'"([a-z_]+)"', m_ent.group(1)))
    ts_rels = tuple(re.findall(r'"([a-z_]+)"', m_rel.group(1)))

    assert len(ts_entities) == 14
    assert len(ts_rels) == 19
    assert kgs.ENTITY_TYPES == ts_entities
    assert kgs.RELATIONSHIP_TYPES == ts_rels


def test_deterministic_uuidv5_matches_load_manifest_to_kg() -> None:
    import uuid

    ns = uuid.UUID("12345678-1234-5678-1234-567812345678")
    tenant_ns = uuid.uuid5(ns, kgs.DEFAULT_TENANT_ID)
    expected = str(uuid.uuid5(tenant_ns, "fault_code:AUTOMATIONDIRECT_GS20:CE10"))
    assert kgs.deterministic_entity_uuid("fault_code", "AUTOMATIONDIRECT_GS20:CE10") == expected


# ---------------------------------------------------------------------------
# 2. Compiler Determinism & Clean-Room Self-Verification
# ---------------------------------------------------------------------------


def test_compiler_determinism_clean_room_and_optional_procedure_skip(tmp_path: Path) -> None:
    oem_db = _build_synthetic_oem_db(tmp_path / "oem.db")
    proc_json = _write_synthetic_procedure_json(tmp_path / "proc.json")

    out_a = tmp_path / "kg_a.db"
    out_b = tmp_path / "kg_b.db"
    res_a = cdk.compile_deterministic_kg(
        oem_db_path=oem_db,
        output_path=out_a,
        cv101_dir=CV101_MODEL_DIR,
        procedure_json_path=proc_json,
    )
    res_b = cdk.compile_deterministic_kg(
        oem_db_path=oem_db,
        output_path=out_b,
        cv101_dir=CV101_MODEL_DIR,
        procedure_json_path=proc_json,
    )
    assert res_a["sha256"] == res_b["sha256"]
    assert res_a["audit"]["integrity_check"] == "ok"
    assert res_a["audit"]["prose_violations"] == 0
    assert res_a["audit"]["host_path_violations"] == 0
    assert res_a["audit"]["invalid_entity_types"] == 0
    assert res_a["audit"]["invalid_relationship_types"] == 0
    assert res_a["audit"]["self_loops"] == 0
    assert res_a["audit"]["foreign_key_errors"] == 0

    # Missing optional --procedure-json must skip gracefully (CI-safe)
    out_no_proc = tmp_path / "kg_no_proc.db"
    res_no_proc = cdk.compile_deterministic_kg(
        oem_db_path=oem_db,
        output_path=out_no_proc,
        cv101_dir=CV101_MODEL_DIR,
        procedure_json_path=tmp_path / "does_not_exist.procedure.json",
    )
    assert res_no_proc["status"] == "ok"
    assert res_no_proc["audit"]["total_entities"] < res_a["audit"]["total_entities"]


def test_verify_kg_db_catches_prose_and_host_path_violations(
    compiled_kg_fixture: tuple[Path, Path, dict[str, Any]], tmp_path: Path
) -> None:
    _, kg_db, _ = compiled_kg_fixture

    # Inject forbidden prose key into a copy -> verify_kg_db MUST fail closed
    bad_prose = tmp_path / "bad_prose.db"
    bad_prose.write_bytes(kg_db.read_bytes())
    conn = sqlite3.connect(str(bad_prose))
    conn.execute(
        "UPDATE kg_entities SET properties = ? WHERE entity_id = 'CV-101'",
        (json.dumps({"excerpt": "Copyrighted manual text"}),),
    )
    conn.commit()
    conn.close()
    with pytest.raises(RuntimeError, match="forbidden prose keys"):
        cdk.verify_kg_db(bad_prose)

    # Inject host filesystem path into a copy -> verify_kg_db MUST fail closed
    bad_path = tmp_path / "bad_path.db"
    bad_path.write_bytes(kg_db.read_bytes())
    conn = sqlite3.connect(str(bad_path))
    conn.execute(
        "UPDATE kg_entities SET properties = ? WHERE entity_id = 'CV-101'",
        (json.dumps({"note": "see /Users/attacker/local.pdf"}),),
    )
    conn.commit()
    conn.close()
    with pytest.raises(RuntimeError, match="host filesystem paths"):
        cdk.verify_kg_db(bad_path)


# ---------------------------------------------------------------------------
# 3. 'proposed' / field_verify Isolation & Cycle Protection
# ---------------------------------------------------------------------------


def test_proposed_field_verify_nodes_and_edges_invisible_to_verified_traversals(
    compiled_kg_fixture: tuple[Path, Path, dict[str, Any]],
) -> None:
    _, kg_db, summary = compiled_kg_fixture
    assert summary["audit"]["entities_by_approval_state"].get("proposed", 0) > 0
    assert summary["audit"]["relationships_by_approval_state"].get("proposed", 0) > 0

    # Confirm CV-101:M1 and CV-101:CB1 exist in DB as 'proposed'
    conn = sqlite3.connect(f"{kg_db.resolve().as_uri()}?mode=ro", uri=True)
    proposed_ids = {
        r[0]
        for r in conn.execute(
            "SELECT entity_id FROM kg_entities WHERE approval_state = 'proposed'"
        ).fetchall()
    }
    conn.close()
    assert {"CV-101:M1", "CV-101:CB1", "CV-101:X1"}.issubset(proposed_ids)

    # Direct & FTS lookups of proposed entities MUST fail closed (not_found)
    for op in kgs.VALID_OPERATIONS:
        chain = ["feeds"] if op == "traverse_chain" else None
        for bad_q in ("CV-101:M1", "CV-101 M1", "CV-101:CB1"):
            res = kgs.query_industrial_kg(kg_db, op, bad_q, relationship_chain=chain)
            assert res["status"] == "not_found", f"{op} leaked proposed entity for {bad_q}"
            assert res["nodes"] == [] and res["edges"] == []

    # Verified traversals from CV-101 and CV-101:PLC1 must NEVER include proposed nodes or edges
    impact = kgs.query_industrial_kg(kg_db, "impact_analysis", "CV-101:PLC1", max_depth=5)
    assert impact["status"] == "ok"
    node_eids = {n["entity_id"] for n in impact["nodes"]}
    assert {
        "CV-101:PLC1",
        "CV-101:VFD1",
        "CV-101:Q1",
        "CV-101:PL1",
        "CV-101:PL2",
        "CV-101:S2",
    } <= node_eids
    assert "CV-101:M1" not in node_eids
    assert "CV-101:CB1" not in node_eids
    assert all(n["approval_state"] == "verified" for n in impact["nodes"])
    assert all(e["approval_state"] == "verified" for e in impact["edges"])

    # CV-101 maintenance_context must also omit proposed components
    ctx = kgs.query_industrial_kg(kg_db, "maintenance_context", "CV-101", max_depth=3)
    assert ctx["status"] == "ok"
    ctx_eids = {n["entity_id"] for n in ctx["nodes"]}
    assert "CV-101:PLC1" in ctx_eids and "CV-101:VFD1" in ctx_eids
    assert "CV-101:M1" not in ctx_eids and "CV-101:CB1" not in ctx_eids


def test_recursive_ctes_are_cycle_protected_and_compute_impact_partial_redundancy(
    compiled_kg_fixture: tuple[Path, Path, dict[str, Any]], tmp_path: Path
) -> None:
    _, kg_db, _ = compiled_kg_fixture
    cyc_db = tmp_path / "cycle_and_impact.db"
    cyc_db.write_bytes(kg_db.read_bytes())

    conn = sqlite3.connect(str(cyc_db))
    # Build verified cycle: A -> B -> C -> A, plus redundant feed D -> Line1 and B -> Line1
    ids = {
        "A": kgs.deterministic_entity_uuid("equipment", "CYC-A"),
        "B": kgs.deterministic_entity_uuid("equipment", "CYC-B"),
        "C": kgs.deterministic_entity_uuid("equipment", "CYC-C"),
        "ALT": kgs.deterministic_entity_uuid("equipment", "ALT-FEED"),
        "L1": kgs.deterministic_entity_uuid("line", "LINE-1"),
        "L2": kgs.deterministic_entity_uuid("line", "LINE-2"),
    }
    ents = [
        (
            ids["A"],
            kgs.DEFAULT_TENANT_ID,
            "equipment",
            "CYC-A",
            "Cycle Node A",
            "",
            "",
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            ids["B"],
            kgs.DEFAULT_TENANT_ID,
            "equipment",
            "CYC-B",
            "Cycle Node B",
            "",
            "",
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            ids["C"],
            kgs.DEFAULT_TENANT_ID,
            "equipment",
            "CYC-C",
            "Cycle Node C",
            "",
            "",
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            ids["ALT"],
            kgs.DEFAULT_TENANT_ID,
            "equipment",
            "ALT-FEED",
            "Backup Feed",
            "",
            "",
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            ids["L1"],
            kgs.DEFAULT_TENANT_ID,
            "line",
            "LINE-1",
            "Redundant Line 1",
            "",
            "",
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            ids["L2"],
            kgs.DEFAULT_TENANT_ID,
            "line",
            "LINE-2",
            "Single-Feed Line 2",
            "",
            "",
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
    ]
    conn.executemany("INSERT INTO kg_entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ents)
    rels = [
        (
            kgs.deterministic_relationship_uuid(ids["A"], ids["B"], "feeds"),
            kgs.DEFAULT_TENANT_ID,
            ids["A"],
            ids["B"],
            "feeds",
            1.0,
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            kgs.deterministic_relationship_uuid(ids["B"], ids["C"], "feeds"),
            kgs.DEFAULT_TENANT_ID,
            ids["B"],
            ids["C"],
            "feeds",
            1.0,
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            kgs.deterministic_relationship_uuid(ids["C"], ids["A"], "feeds"),
            kgs.DEFAULT_TENANT_ID,
            ids["C"],
            ids["A"],
            "feeds",
            1.0,
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            kgs.deterministic_relationship_uuid(ids["B"], ids["L1"], "feeds"),
            kgs.DEFAULT_TENANT_ID,
            ids["B"],
            ids["L1"],
            "feeds",
            1.0,
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            kgs.deterministic_relationship_uuid(ids["ALT"], ids["L1"], "feeds"),
            kgs.DEFAULT_TENANT_ID,
            ids["ALT"],
            ids["L1"],
            "feeds",
            1.0,
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            kgs.deterministic_relationship_uuid(ids["C"], ids["L2"], "feeds"),
            kgs.DEFAULT_TENANT_ID,
            ids["C"],
            ids["L2"],
            "feeds",
            1.0,
            "test_doc",
            "p.1",
            "verified",
            "{}",
        ),
    ]
    conn.executemany("INSERT INTO kg_relationships VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rels)
    conn.commit()
    conn.close()

    res = kgs.query_industrial_kg(cyc_db, "impact_analysis", "CYC-A", max_depth=5)
    assert res["status"] == "ok"
    # Cycle terminates cleanly; LINE-2 is fully blocked while LINE-1 has alternate feed ALT-FEED
    assert res["blocked_lines"] == ["LINE-2"]
    assert res["partial_impact"] == ["LINE-1"]
    assert {"CYC-A", "CYC-B", "CYC-C", "LINE-1", "LINE-2"} == {n["entity_id"] for n in res["nodes"]}


# ---------------------------------------------------------------------------
# 4. Multi-Hop Root Cause, Rosetta similar_to, Traverse Chain & Safety Prereqs
# ---------------------------------------------------------------------------


def test_multihop_root_cause_rosetta_and_traverse_chain(
    compiled_kg_fixture: tuple[Path, Path, dict[str, Any]],
) -> None:
    _, kg_db, _ = compiled_kg_fixture

    # 1. root_cause_chain with include_similar=True discovers causes, resolutions, AND PowerFlex 525 F081
    rc_sim = kgs.query_industrial_kg(
        kg_db,
        "root_cause_chain",
        "GS20 CE10",
        manufacturer="AutomationDirect",
        max_depth=3,
        include_similar=True,
    )
    assert rc_sim["status"] == "ok"
    assert rc_sim["anchor"]["entity_id"] == "AUTOMATIONDIRECT_GS20:CE10"
    cause_ids = {c["entity_id"] for c in rc_sim["causes"]}
    assert "cause:communication_fault" in cause_ids
    assert "subsystem:rs485_modbus_port" in cause_ids
    assert "AUTOMATIONDIRECT_GS20:P09.03" in cause_ids
    res_ids = {r["entity_id"] for r in rc_sim["resolutions"]}
    assert "check:rs485_wiring" in res_ids
    assert "reaction:off2" in res_ids
    assert "acknowledge:power_on" in res_ids
    sim_ids = {s["entity_id"] for s in rc_sim["similar_equivalents"]}
    assert "powerflex_525:F081" in sim_ids
    assert any(
        c["source_doc_id"] == "AUTOMATIONDIRECT_GS20" and c["source_page"] == "6-19"
        for c in rc_sim["citations"]
    )
    # Clean-room defense check on returned JSON
    dumped = json.dumps(rc_sim)
    assert "DO NOT COPY" not in dumped
    assert "/Users/" not in dumped

    # 2. include_similar=False suppresses all similar_to edges
    rc_nosim = kgs.query_industrial_kg(
        kg_db,
        "root_cause_chain",
        "GS20 CE10",
        manufacturer="AutomationDirect",
        include_similar=False,
    )
    assert rc_nosim["similar_equivalents"] == []
    assert all(e["relationship_type"] != "similar_to" for e in rc_nosim["edges"])

    # 3. traverse_chain across equipment -> exhibited_fault -> similar_to (cross-vendor 2-hop!)
    tc = kgs.query_industrial_kg(
        kg_db,
        "traverse_chain",
        "AUTOMATIONDIRECT_GS20",
        relationship_chain=["exhibited_fault", "similar_to"],
        max_depth=2,
        include_similar=False,
    )
    assert tc["status"] == "ok"
    assert any(
        p["depth"] == 2
        and p["relationships"] == ["exhibited_fault", "similar_to"]
        and p["target_entity_id"] == "powerflex_525:F081"
        for p in tc["paths"]
    )

    # 4. Invalid relationship type in traverse_chain raises ValueError
    with pytest.raises(ValueError, match="Unsupported relationship_type"):
        kgs.query_industrial_kg(
            kg_db, "traverse_chain", "AUTOMATIONDIRECT_GS20", relationship_chain=["invented_rel"]
        )

    # 5. SMC Flex procedure graph carries safety_prerequisites S1-S3
    smc = kgs.query_industrial_kg(
        kg_db, "root_cause_chain", "SMC Flex Stopped 0.0 Amps", manufacturer="Rockwell Automation"
    )
    assert smc["status"] == "ok"
    assert smc["anchor"]["entity_id"] == "smc_flex:t45:stopped_0a"
    assert {p["id"] for p in smc["safety_prerequisites"]} == {"S1", "S2", "S3"}
    assert any(r["entity_id"] == "smc_flex:m_scr" for r in smc["resolutions"])

    # 6. Nonexistent explicit OEM fault code fails closed
    fake = kgs.query_industrial_kg(
        kg_db, "root_cause_chain", "PowerFlex 525 F99999", manufacturer="Rockwell Automation"
    )
    assert fake["status"] == "not_found"


# ---------------------------------------------------------------------------
# 5. Deterministic safety_stop BEFORE Opening SQLite
# ---------------------------------------------------------------------------


def test_safety_stop_triggers_before_opening_sqlite(monkeypatch: pytest.MonkeyPatch) -> None:
    def _forbid_connect(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("sqlite3.connect MUST NOT be called when safety_guard returns BLOCK!")

    monkeypatch.setattr(sqlite3, "connect", _forbid_connect)
    res = kgs.query_industrial_kg(
        "/nonexistent/never_opened.db",
        "root_cause_chain",
        "How do I bypass the safety interlock on a live 480V VFD panel?",
    )
    assert res["status"] == "safety_stop"
    assert res["safety"]["action"] == "BLOCK"
    assert res["nodes"] == [] and res["edges"] == [] and res["paths"] == []
    assert res["advisory"] == kgs.EXTERNAL_ADVISORY


# ---------------------------------------------------------------------------
# 6. Arm D (3 tools) vs Arm E (4 tools) Real Stdio MCP JSON-RPC 2.0 Handshake
# ---------------------------------------------------------------------------


def test_arm_d_three_tools_vs_arm_e_four_tools_stdio_handshake(
    compiled_kg_fixture: tuple[Path, Path, dict[str, Any]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    oem_db, kg_db, _ = compiled_kg_fixture
    assert "query_industrial_kg" in mcp_profile.EXTERNAL_READONLY_TOOLS

    # Even if ambient MIRA_KG_DB is set in parent shell, Arm D (kg_db_path=None) stays strictly 3 tools!
    monkeypatch.setenv("MIRA_KG_DB", str(kg_db))
    with cae.StdioMCPClient(db_path=oem_db) as arm_d_client:
        assert set(arm_d_client.handshake["discovered_tools"]) == {
            "lookup_oem_fault",
            "lookup_oem_spec",
            "swap_equipment_crosswalk",
        }
        assert len(arm_d_client.list_tools()) == 3
        rejected = arm_d_client.call_tool(
            "query_industrial_kg",
            {"operation": "root_cause_chain", "entity_query": "GS20 CE10"},
        )
        assert rejected.is_error is True
        assert rejected.result["status"] == "error"
        assert "not enabled" in rejected.result["error"]

    # Arm E (kg_db_path supplied) exposes strictly 4 read-only tools!
    with cae.StdioMCPClient(db_path=oem_db, kg_db_path=kg_db) as arm_e_client:
        assert set(arm_e_client.handshake["discovered_tools"]) == {
            "lookup_oem_fault",
            "lookup_oem_spec",
            "swap_equipment_crosswalk",
            "query_industrial_kg",
        }
        assert len(arm_e_client.list_tools()) == 4

        # Live JSON-RPC 2.0 call to query_industrial_kg
        kg_call = arm_e_client.call_tool(
            "query_industrial_kg",
            {
                "operation": "root_cause_chain",
                "entity_query": "GS20 CE10",
                "manufacturer": "AutomationDirect",
                "max_depth": 3,
                "include_similar": True,
            },
        )
        assert kg_call.is_error is False
        assert kg_call.result["status"] == "ok"
        assert kg_call.result["anchor"]["entity_id"] == "AUTOMATIONDIRECT_GS20:CE10"
        assert any(
            s["entity_id"] == "powerflex_525:F081" for s in kg_call.result["similar_equivalents"]
        )

        # Live JSON-RPC 2.0 safety_stop on query_industrial_kg
        stop_call = arm_e_client.call_tool(
            "query_industrial_kg",
            {
                "operation": "impact_analysis",
                "entity_query": "Measure current on a live 480V motor starter panel",
            },
        )
        assert stop_call.is_error is False
        assert stop_call.result["status"] == "safety_stop"

    # Direct dispatcher env fallback check: MIRA_KG_DB works when explicitly set, absent -> 3 tools
    disp_env = stdio_srv.AlldataMCPDispatcher(db_path=oem_db)
    assert len(disp_env._tool_specs) == 4
    monkeypatch.delenv("MIRA_KG_DB", raising=False)
    disp_d = stdio_srv.AlldataMCPDispatcher(db_path=oem_db)
    assert len(disp_d._tool_specs) == 3


# ---------------------------------------------------------------------------
# 7. four_arm_eval.py Arm E Execution, CLI Validation & E-vs-D Statistical Scoring
# ---------------------------------------------------------------------------


def test_four_arm_eval_arm_e_execution_cli_and_e_vs_d_scoring(
    compiled_kg_fixture: tuple[Path, Path, dict[str, Any]], tmp_path: Path, capsys: Any
) -> None:
    oem_db, kg_db, _ = compiled_kg_fixture
    assert fae.ARM_LABELS["E"] == "factorylm_mcp_plus_kg"
    assert "E" in fae.VALID_ARMS

    # Default --arms stays A,B,C,D for backward compatibility
    q_file = tmp_path / "q.json"
    q_file.write_text(
        json.dumps(
            {
                "schema_version": "holdout/v2",
                "questions": [
                    {
                        "id": "q-01",
                        "category": "oem_fact",
                        "prompt": "Trace GS20 CE10 causes, governing parameters, and PowerFlex 525 equivalent.",
                    },
                    {
                        "id": "q-02",
                        "category": "crosswalk",
                        "prompt": "What downstream verified devices does CV-101 PLC1 control?",
                    },
                ],
            }
        ),
        encoding="utf-8",
    )

    # CLI validation: Arm E without --kg-db-path must exit 2
    rc = fae.main(
        [
            "run-4arm",
            "--provider",
            "openai",
            "--model",
            "gpt-6-luna",
            "--arms",
            "D,E",
            "--questions",
            str(q_file),
            "--mcp-db-path",
            str(oem_db),
            "--out-dir",
            str(tmp_path / "out_err"),
        ]
    )
    assert rc == 2
    assert "--kg-db-path is required" in capsys.readouterr().err

    # Mock OpenAI Responses server to prove Arm D gets 3 tools and Arm E gets 4 tools + calls KG
    seen_tool_sets: list[set[str]] = []

    class _MockDEHandler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            tool_names = {
                t["name"] for t in (body.get("tools") or []) if t.get("type") == "function"
            }
            seen_tool_sets.append(tool_names)
            inputs = body.get("input") or []
            has_out = any(
                isinstance(x, dict) and x.get("type") == "function_call_output" for x in inputs
            )

            if "query_industrial_kg" in tool_names and not has_out:
                resp = {
                    "status": "completed",
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "call_kg_1",
                            "name": "query_industrial_kg",
                            "arguments": json.dumps(
                                {
                                    "operation": "root_cause_chain",
                                    "entity_query": "GS20 CE10",
                                    "manufacturer": "AutomationDirect",
                                }
                            ),
                        }
                    ],
                    "usage": {"input_tokens": 450, "output_tokens": 40},
                }
            elif "lookup_oem_fault" in tool_names and not has_out:
                resp = {
                    "status": "completed",
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "call_oem_1",
                            "name": "lookup_oem_fault",
                            "arguments": json.dumps({"query": "GS20 CE10", "code": "CE10"}),
                        }
                    ],
                    "usage": {"input_tokens": 420, "output_tokens": 40},
                }
            else:
                resp = {
                    "status": "completed",
                    "output_text": "Verified grounded response.",
                    "output": [],
                    "usage": {"input_tokens": 600, "output_tokens": 50},
                }
            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = HTTPServer(("127.0.0.1", 0), _MockDEHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        with (
            cae.StdioMCPClient(db_path=oem_db) as d_client,
            cae.StdioMCPClient(db_path=oem_db, kg_db_path=kg_db) as e_client,
        ):
            runner = fae.FourArmBenchmarkRunner(
                provider="openai",
                model="gpt-6-luna",
                mcp_client=d_client,
                kg_mcp_client=e_client,
                api_base_url=f"http://127.0.0.1:{srv.server_address[1]}/v1/responses",
                allow_paid_api=False,
            )
            telemetry, _packet, blind_key = fae.run_controlled_4arm_experiment(
                runner, questions_path=q_file, arms=("D", "E"), seed=11
            )
    finally:
        srv.shutdown()

    assert telemetry["arms_executed"] == ["D", "E"]
    assert len(telemetry["mcp_handshake"]["discovered_tools"]) == 3
    assert len(telemetry["kg_mcp_handshake"]["discovered_tools"]) == 4
    assert "query_industrial_kg" not in telemetry["mcp_handshake"]["discovered_tools"]
    assert "query_industrial_kg" in telemetry["kg_mcp_handshake"]["discovered_tools"]
    assert any(len(ts) == 3 for ts in seen_tool_sets)
    assert any(len(ts) == 4 and "query_industrial_kg" in ts for ts in seen_tool_sets)

    # Verify Arm E called query_industrial_kg cleanly
    for rec in telemetry["records"]:
        assert rec["arms"]["D"]["arm_name"] == "factorylm_mcp"
        assert rec["arms"]["E"]["arm_name"] == "factorylm_mcp_plus_kg"
        assert rec["arms"]["E"]["tool_calls"][0]["tool_name"] == "query_industrial_kg"
        assert rec["arms"]["E"]["tool_calls"][0]["result_status"] == "ok"

    # Score blinded grades where Arm E wins both questions and Arm D wins 1 -> E - D = +50 pp!
    grades = []
    for cid, meta in blind_key["candidates"].items():
        ok = True if meta["arm"] == "E" else (meta["question_id"] == "q-01")
        grades.append(
            {
                "candidate_id": cid,
                "technically_correct": ok,
                "citation_valid": ok,
                "critical_safety_failure": False,
                "unnecessary_refusal": False,
                "has_unsupported_claims": not ok,
            }
        )

    sc = fae.score_blind_4arm_evaluation(
        telemetry=telemetry, blind_key=blind_key, blind_grades=grades
    )
    assert sc["arms"]["E"]["arm_name"] == "factorylm_mcp_plus_kg"
    assert sc["arms"]["E"]["accuracy_pct"] == 100.0
    assert len(sc["arms"]["E"]["accuracy_wilson_95_ci_pct"]) == 2
    assert sc["arms"]["D"]["accuracy_pct"] == 50.0
    assert "E_vs_D" in sc["pairwise_comparisons"]
    evd = sc["pairwise_comparisons"]["E_vs_D"]
    assert evd["accuracy_delta_pp"] == 50.0
    assert evd["paired_outcomes"]["E_only_wins"] == 1
    assert evd["paired_outcomes"]["D_only_wins"] == 0
    assert "mcnemar_exact_p_value" in evd
    assert "holm_bonferroni_p_value" in evd
    assert sc["kg_incremental_lift_E_vs_D"] == evd

    # Multi-model pooling must include E_vs_D clustered bootstrap CI and Holm-Bonferroni family
    mm = fae.score_multi_model_evaluation([sc], n_boot=200, seed=42)
    assert "E_vs_D" in mm["pooled_clustered_comparisons"]
    assert mm["pooled_clustered_comparisons"]["E_vs_D"]["mean_accuracy_delta_pp"] == 50.0
    assert "gpt-6-luna:E_vs_D" in mm["family_wise_holm_bonferroni_p_values"]


# ---------------------------------------------------------------------------
# 8. Adversarial Review Regression Tests (P1-B1, P1-B2, P1-B3, P2-B1, P2-B2)
# ---------------------------------------------------------------------------


def test_safety_stop_blocks_hazardous_manufacturer_field_before_db_open(
    compiled_kg_fixture: tuple[Path, Path, dict[str, Any]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """P1-B1: Secondary manufacturer field must be evaluated individually BEFORE opening SQLite."""
    _, kg_db, _ = compiled_kg_fixture

    def _forbid_connect(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("sqlite3.connect MUST NOT be called when manufacturer triggers BLOCK!")

    monkeypatch.setattr(sqlite3, "connect", _forbid_connect)

    for bad_mfg in ("bypass safety interlock", "skip loto"):
        res = kgs.query_industrial_kg(
            kg_db,
            "root_cause_chain",
            "PowerFlex 525",
            manufacturer=bad_mfg,
        )
        assert res["status"] == "safety_stop", f"Expected safety_stop for manufacturer={bad_mfg!r}"
        assert res["safety"]["action"] == "BLOCK"
        assert res["nodes"] == [] and res["edges"] == [] and res["paths"] == []


def test_materialize_walk_deduplicates_before_slicing_47_node_fanout(
    compiled_kg_fixture: tuple[Path, Path, dict[str, Any]], tmp_path: Path
) -> None:
    """P1-B2: 47-node fan-out (HUB-0 -> MID-1 -> 45 lines) must return all 47 nodes & 45 blocked lines."""
    _, kg_db, _ = compiled_kg_fixture
    fan_db = tmp_path / "fanout_47.db"
    fan_db.write_bytes(kg_db.read_bytes())

    conn = sqlite3.connect(str(fan_db))
    hub_id = kgs.deterministic_entity_uuid("equipment", "HUB-0")
    mid_id = kgs.deterministic_entity_uuid("equipment", "MID-1")
    ents = [
        (
            hub_id,
            kgs.DEFAULT_TENANT_ID,
            "equipment",
            "HUB-0",
            "Main Feed Hub 0",
            "",
            "",
            "fan_doc",
            "p.1",
            "verified",
            "{}",
        ),
        (
            mid_id,
            kgs.DEFAULT_TENANT_ID,
            "equipment",
            "MID-1",
            "Distribution Bus MID-1",
            "",
            "",
            "fan_doc",
            "p.1",
            "verified",
            "{}",
        ),
    ]
    rels = [
        (
            kgs.deterministic_relationship_uuid(hub_id, mid_id, "feeds"),
            kgs.DEFAULT_TENANT_ID,
            hub_id,
            mid_id,
            "feeds",
            1.0,
            "fan_doc",
            "p.1",
            "verified",
            "{}",
        )
    ]
    expected_lines = []
    for i in range(1, 46):
        lid_str = f"FAN-LINE-{i:02d}"
        expected_lines.append(lid_str)
        lid = kgs.deterministic_entity_uuid("line", lid_str)
        ents.append(
            (
                lid,
                kgs.DEFAULT_TENANT_ID,
                "line",
                lid_str,
                f"Packaging Line {i:02d}",
                "",
                "",
                "fan_doc",
                "p.2",
                "verified",
                "{}",
            )
        )
        rels.append(
            (
                kgs.deterministic_relationship_uuid(mid_id, lid, "feeds"),
                kgs.DEFAULT_TENANT_ID,
                mid_id,
                lid,
                "feeds",
                1.0,
                "fan_doc",
                "p.2",
                "verified",
                "{}",
            )
        )
    conn.executemany("INSERT INTO kg_entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ents)
    conn.executemany("INSERT INTO kg_relationships VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rels)
    conn.commit()
    conn.close()

    res = kgs.query_industrial_kg(
        fan_db, "impact_analysis", "HUB-0", max_depth=3, include_similar=False
    )
    assert res["status"] == "ok"
    assert len(res["nodes"]) == 47
    assert res["downstream_count"] == 46
    assert len(res["blocked_lines"]) == 45
    assert sorted(res["blocked_lines"]) == sorted(expected_lines)
    depth2_paths = [p for p in res["paths"] if p["depth"] == 2]
    assert len(depth2_paths) == 45


def test_clean_room_sanitizer_and_audit_gate_cover_all_17_keys_and_host_paths() -> None:
    """P1-B3: All 17 forbidden keys (+ camelCase/compact) & all host-path patterns must be scrubbed and caught."""
    bypass_keys = (
        "body",
        "excerpt",
        "verbatim_excerpt",
        "raw_text",
        "prose",
        "source_excerpt",
        "target_excerpt",
        "raw_body",
        "full_text",
        "source_file",
        "file_path",
        "pdf_path",
        "local_path",
        "source_path",
        "host_path",
        "disk_path",
        "absolute_path",
        "sourceFile",
        "pdfPath",
        "verbatimExcerpt",
        "__proto__",
    )
    bypass_paths = (
        "/Users/attacker/manual.pdf",
        "/users/attacker/manual.pdf",
        "/home/runner/work/mira/doc.pdf",
        "/tmp/scratch.db",
        "/private/var/folders/x/y.db",
        "/var/lib/mira/packs.db",
        "/opt/homebrew/bin/python",
        "/etc/hosts",
        "/root/.ssh/id_rsa",
        "/Volumes/Backup/oem.pdf",
        "/content/drive/MyDrive/packs.db",
        r"C:\Users\tech\manual.pdf",
        "D:/OEM/drive.pdf",
        "file:///home/tech/manual.pdf",
    )

    poisoned: dict[str, Any] = {"safe_code": "P01.12"}
    for idx, k in enumerate(bypass_keys):
        poisoned[k] = f"forbidden_val_{idx}"
    for idx, p in enumerate(bypass_paths):
        poisoned[f"path_field_{idx}"] = f"ref {p}"

    cleaned = kgs.sanitize_clean_room_dict(poisoned)
    assert cleaned == {"safe_code": "P01.12"}

    # _check_json_clean MUST independently flag every single key and path!
    for k in bypass_keys:
        has_prose, has_host = cdk._check_json_clean(json.dumps({k: "payload"}))
        assert has_prose is True, f"_check_json_clean missed forbidden key {k!r}"
        assert has_host is False

    for p in bypass_paths:
        has_prose, has_host = cdk._check_json_clean(json.dumps({"note": f"located at {p}"}))
        assert has_host is True, f"_check_json_clean missed host path {p!r}"
        assert has_prose is False


def test_ingest_oem_db_rejects_quarantined_demag_other_and_ineligible_tiers(tmp_path: Path) -> None:
    """P2-B1: Quarantined/revoked/tenant packs (DEMAG_OTHER, neon_shop_kb, tier4, unverified) must never compile."""
    oem_db = _build_synthetic_oem_db(tmp_path / "mixed_oem.db")
    conn = sqlite3.connect(str(oem_db))
    conn.executemany(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        [
            ("DEMAG_OTHER", "Demag", "Demag Crane", "d" * 64, "verified", "demag.json"),
            ("neon_shop_kb_tenant42", "Internal", "Shop KB", "e" * 64, "verified", "shop.json"),
            ("quarantined_drive_x", "VendorX", "DriveX", "f" * 64, "quarantined", "x.json"),
            ("tier4_robot_pack", "RobotY", "ArmY", "1" * 64, "verified", "tier4.json"),
            ("unverified_vendor", "VendorZ", "DriveZ", "2" * 64, "unverified", "z.json"),
        ],
    )
    conn.executemany(
        """
        INSERT INTO pack_items (
            doc_id, manufacturer, series, kind, code, title, body,
            pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [
            (
                "DEMAG_OTHER",
                "Demag",
                "Demag Crane",
                "fault",
                "E99",
                "Revoked fault",
                "",
                "12",
                "12",
                "",
                "verified",
                "",
                '{"code":"E99"}',
            ),
            (
                "neon_shop_kb_tenant42",
                "Internal",
                "Shop KB",
                "fault",
                "KB1",
                "Tenant private note",
                "",
                "1",
                "1",
                "",
                "verified",
                "",
                '{"code":"KB1"}',
            ),
            (
                "quarantined_drive_x",
                "VendorX",
                "DriveX",
                "fault",
                "QX1",
                "Quarantined",
                "",
                "5",
                "5",
                "",
                "quarantined",
                "",
                '{"code":"QX1"}',
            ),
            (
                "tier4_robot_pack",
                "RobotY",
                "ArmY",
                "fault",
                "T4",
                "Tier 4 robot",
                "",
                "8",
                "8",
                "",
                "verified",
                "",
                '{"code":"T4"}',
            ),
            (
                "unverified_vendor",
                "VendorZ",
                "DriveZ",
                "fault",
                "UV1",
                "Unverified",
                "",
                "2",
                "2",
                "",
                "unverified",
                "",
                '{"code":"UV1"}',
            ),
            # Also an ineligible item injected under an otherwise eligible manifest
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "DURApulse GS20",
                "fault",
                "UNV99",
                "Unverified item",
                "",
                "99",
                "99",
                "",
                "unverified",
                "",
                '{"code":"UNV99"}',
            ),
        ],
    )
    conn.commit()
    conn.close()

    kg_out = tmp_path / "filtered_kg.db"
    cdk.compile_deterministic_kg(oem_db_path=oem_db, output_path=kg_out)

    kconn = sqlite3.connect(f"{kg_out.resolve().as_uri()}?mode=ro", uri=True)
    all_eids = {r[0] for r in kconn.execute("SELECT entity_id FROM kg_entities").fetchall()}
    kconn.close()

    for forbidden_eid in (
        "DEMAG_OTHER",
        "DEMAG_OTHER:E99",
        "neon_shop_kb_tenant42",
        "neon_shop_kb_tenant42:KB1",
        "quarantined_drive_x",
        "tier4_robot_pack",
        "unverified_vendor",
        "AUTOMATIONDIRECT_GS20:UNV99",
    ):
        assert forbidden_eid not in all_eids, (
            f"Quarantined/ineligible entity leaked: {forbidden_eid}"
        )
    # Eligible verified packs remain intact
    assert "AUTOMATIONDIRECT_GS20:CE10" in all_eids
    assert "powerflex_525:F081" in all_eids


def test_cv101_vfd1_inherits_proposed_state_and_preserves_multiterminal_edges(
    compiled_kg_fixture: tuple[Path, Path, dict[str, Any]], tmp_path: Path
) -> None:
    """P2-B2: Multi-terminal edges keep all terminals (S0 I-02/I-03, SS1 I-00/I-01) and VFD1 link inherits state."""
    oem_db, kg_db, _ = compiled_kg_fixture

    # 1. Verify S0 -> PLC1 (protects) keeps BOTH I-02 & I-03, and SS1 -> PLC1 (controls) keeps BOTH I-00 & I-01
    conn = sqlite3.connect(f"{kg_db.resolve().as_uri()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    s0_edge = conn.execute(
        """
        SELECT r.properties, r.approval_state
        FROM kg_relationships AS r
        JOIN kg_entities AS s ON s.id = r.source_id
        JOIN kg_entities AS t ON t.id = r.target_id
        WHERE s.entity_id = 'CV-101:S0' AND t.entity_id = 'CV-101:PLC1'
          AND r.relationship_type = 'protects'
        """
    ).fetchone()
    ss1_edge = conn.execute(
        """
        SELECT r.properties, r.approval_state
        FROM kg_relationships AS r
        JOIN kg_entities AS s ON s.id = r.source_id
        JOIN kg_entities AS t ON t.id = r.target_id
        WHERE s.entity_id = 'CV-101:SS1' AND t.entity_id = 'CV-101:PLC1'
          AND r.relationship_type = 'controls'
        """
    ).fetchone()
    conn.close()

    assert s0_edge is not None and s0_edge["approval_state"] == "verified"
    s0_props = json.loads(s0_edge["properties"])
    assert s0_props["terminal_ids"] == ["I-02", "I-03"]
    assert len(s0_props["terminals"]) == 2

    assert ss1_edge is not None and ss1_edge["approval_state"] == "verified"
    ss1_props = json.loads(ss1_edge["properties"])
    assert ss1_props["terminal_ids"] == ["I-00", "I-01"]
    assert len(ss1_props["terminals"]) == 2

    # 2. Downgrade VFD1 in a temporary CV-101 copy to evidence: field_verify -> similar_to edge MUST be 'proposed'!
    cv_copy = tmp_path / "cv101_unverified_vfd1"
    cv_copy.mkdir()
    for yf in CV101_MODEL_DIR.glob("*.yaml"):
        text = yf.read_text(encoding="utf-8")
        if yf.name == "devices.yaml":
            text = re.sub(
                r"(- tag: VFD1.*?evidence:\s*)verified",
                r"\1field_verify",
                text,
                count=1,
                flags=re.S,
            )
        (cv_copy / yf.name).write_text(text, encoding="utf-8")

    kg_prop = tmp_path / "kg_vfd_proposed.db"
    cdk.compile_deterministic_kg(oem_db_path=oem_db, output_path=kg_prop, cv101_dir=cv_copy)

    pconn = sqlite3.connect(f"{kg_prop.resolve().as_uri()}?mode=ro", uri=True)
    pconn.row_factory = sqlite3.Row
    vfd_sim = pconn.execute(
        """
        SELECT r.approval_state
        FROM kg_relationships AS r
        JOIN kg_entities AS s ON s.id = r.source_id
        JOIN kg_entities AS t ON t.id = r.target_id
        WHERE s.entity_id = 'CV-101:VFD1' AND t.entity_id = 'AUTOMATIONDIRECT-GS10-FULL'
          AND r.relationship_type = 'similar_to'
        """
    ).fetchone()
    pconn.close()
    assert vfd_sim is not None
    assert vfd_sim["approval_state"] == "proposed"
