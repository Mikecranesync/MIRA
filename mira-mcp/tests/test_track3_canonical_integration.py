"""Canonical Phase 10 integration tests for Track 3 capabilities inside mira-mcp.

Verifies:
  1. SafetyGuard v2 10-class OSHA/NFPA enforcement + social-engineering flags + Layer 3 verifier
     across lookup_oem_fault, lookup_oem_spec, swap_equipment_crosswalk, query_industrial_kg,
     and calculate_industrial_engineering.
  2. Optional hybrid structured + full-PDF RAG (MIRA_RAG_DB / rag_db_path) in sequential_fallback
     and parallel modes, Tier-4 quarantine exclusion, clean-room prose stripping, and exact
     catalog-number isolation (GS11N-20P2 vs GS11N-20P5 / GS13N-20P2).
  3. Typed Rosetta Stone crosswalk semantics (functional_similarity, parameter_correspondence,
     validated_replacement_compatible=False default + non-interchangeability notice + scaling caveats)
     and server-side verified kg_context enrichment when MIRA_KG_DB is configured.
  4. Deterministic Evidence-ID citations ([E1], [E2], ...) and /hub/v3/source/ viewer URLs.
  5. Deterministic stdlib engineering calculator (calculate_industrial_engineering) & stdio JSON-RPC.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

import engineering_calculator as calc
import equipment_isolation as iso
import kg_sqlite_store as kgs
import mcp_profile
import oem_pack_store as store
import stdio_alldata_server as stdio_srv


def _build_pack_db(db_path: Path) -> Path:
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
            structured_facts TEXT DEFAULT '{}'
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
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "DURApulse GS10",
                "a" * 64,
                "manual_cited",
                "gs10.json",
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
                "DEMAG_OTHER",
                "Demag",
                "Demag Crane",
                "d" * 64,
                "manual_cited",
                "demag.json",
            ),
            (
                "NEMA_MG1_PART31",
                "NEMA",
                "MG1 Part 31",
                "e" * 64,
                "manual_cited",
                "mg1.json",
            ),
        ],
    )
    conn.executemany(
        """
        INSERT INTO pack_items (
            id, doc_id, manufacturer, series, kind, code, title, body,
            pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [
            (
                1,
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "DURApulse GS10",
                "spec",
                "GS11N-20P2",
                "GS11N-20P2 Rated Output Current",
                "GS11N-20P2 1-phase 230V 0.25 HP rated output current: 1.6 A CT.",
                "26",
                "2-4",
                "GS11N-20P2 output current 1.6 A",
                "manual_cited",
                "",
                json.dumps({"code": "GS11N-20P2", "rated_output_current": "1.6 A"}),
            ),
            (
                2,
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "DURApulse GS10",
                "spec",
                "GS11N-20P5",
                "GS11N-20P5 Rated Output Current",
                "GS11N-20P5 1-phase 230V 0.5 HP rated output current: 2.8 A CT.",
                "26",
                "2-4",
                "GS11N-20P5 output current 2.8 A",
                "manual_cited",
                "",
                json.dumps({"code": "GS11N-20P5", "rated_output_current": "2.8 A"}),
            ),
            (
                3,
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "DURApulse GS10",
                "spec",
                "GS13N-20P2",
                "GS13N-20P2 Rated Output Current",
                "GS13N-20P2 3-phase 230V 0.25 HP rated output current: 1.6 A CT.",
                "27",
                "2-5",
                "GS13N-20P2 output current 1.6 A",
                "manual_cited",
                "",
                json.dumps({"code": "GS13N-20P2", "rated_output_current": "1.6 A"}),
            ),
            (
                4,
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "DURApulse GS10",
                "fault",
                "ocA",
                "Over-current during acceleration",
                "Check motor wiring and accel time P01.12.",
                "339",
                "6-17",
                "Over-current during acceleration",
                "manual_cited",
                "fault:overcurrent",
                json.dumps({"code": "ocA", "related_codes": ["P01.12"]}),
            ),
            (
                5,
                "AUTOMATIONDIRECT-GS10-FULL",
                "AutomationDirect",
                "DURApulse GS10",
                "parameter",
                "P01.12",
                "Acceleration Time 1",
                "Range: 0.00-600.00 sec | Default: 10.00 sec",
                "190",
                "4-69",
                "Acceleration time 1",
                "manual_cited",
                "param:accel_time_1",
                json.dumps(
                    {
                        "code": "P01.12",
                        "default_value": "10.00 s",
                        "setting_range": "0.00-600.00 s",
                    }
                ),
            ),
            (
                6,
                "powerflex_525",
                "Rockwell Automation",
                "PowerFlex 525",
                "fault",
                "F012",
                "HW OverCurrent",
                "Hardware overcurrent trip.",
                "138",
                "138",
                "Hardware overcurrent",
                "manual_cited",
                "fault:overcurrent",
                json.dumps({"code": "F012"}),
            ),
            (
                7,
                "powerflex_525",
                "Rockwell Automation",
                "PowerFlex 525",
                "parameter",
                "P041",
                "Accel Time 1",
                "Range: 0.0-600.0 min | Default: 5.0 min",
                "65",
                "65",
                "Accel time 1",
                "manual_cited",
                "param:accel_time_1",
                json.dumps(
                    {
                        "code": "P041",
                        "default_value": "5.0 min",
                        "setting_range": "0.0-600.0 min",
                    }
                ),
            ),
            (
                8,
                "DEMAG_OTHER",
                "Demag",
                "Demag Crane",
                "fault",
                "E99",
                "Quarantined Demag Fault",
                "MUST NEVER BE RETURNED",
                "12",
                "12",
                "MUST NEVER BE RETURNED",
                "manual_cited",
                "fault:overcurrent",
                json.dumps({"code": "E99"}),
            ),
            (
                9,
                "NEMA_MG1_PART31",
                "NEMA",
                "MG1 Part 31",
                "spec",
                "MG1-31",
                "Quarantined NEMA Spec",
                "MUST NEVER BE RETURNED",
                "4",
                "4",
                "MUST NEVER BE RETURNED",
                "manual_cited",
                "",
                json.dumps({"code": "MG1-31"}),
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO canonical_concepts VALUES (?, ?, ?)",
        [
            ("fault:overcurrent", "fault", "Overcurrent"),
            ("param:accel_time_1", "parameter", "Acceleration Time 1"),
        ],
    )
    conn.executemany(
        """
        INSERT INTO concept_mappings (
            concept_id, doc_id, series, item_id, code, title, page_ref, excerpt, provenance_tier
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [
            (
                "fault:overcurrent",
                "AUTOMATIONDIRECT-GS10-FULL",
                "DURApulse GS10",
                4,
                "ocA",
                "Over-current during acceleration",
                "339",
                "ocA excerpt",
                "manual_cited",
            ),
            (
                "fault:overcurrent",
                "powerflex_525",
                "PowerFlex 525",
                6,
                "F012",
                "HW OverCurrent",
                "138",
                "F012 excerpt",
                "manual_cited",
            ),
            (
                "fault:overcurrent",
                "DEMAG_OTHER",
                "Demag Crane",
                8,
                "E99",
                "Quarantined Demag Fault",
                "12",
                "quarantined",
                "manual_cited",
            ),
            (
                "param:accel_time_1",
                "AUTOMATIONDIRECT-GS10-FULL",
                "DURApulse GS10",
                5,
                "P01.12",
                "Acceleration Time 1",
                "190",
                "P01.12 excerpt",
                "manual_cited",
            ),
            (
                "param:accel_time_1",
                "powerflex_525",
                "PowerFlex 525",
                7,
                "P041",
                "Accel Time 1",
                "65",
                "P041 excerpt",
                "manual_cited",
            ),
        ],
    )
    conn.commit()
    conn.close()
    return db_path


def _build_rag_db(db_path: Path) -> Path:
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE rag_documents (
            doc_id TEXT PRIMARY KEY,
            filename TEXT,
            manufacturer TEXT,
            series TEXT,
            pdf_sha256 TEXT
        );
        CREATE TABLE rag_chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            filename TEXT,
            pdf_page INTEGER,
            chunk_idx INTEGER,
            text TEXT
        );
        CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(
            doc_id, text,
            content='rag_chunks',
            content_rowid='id'
        );
        CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
            INSERT INTO rag_chunks_fts(rowid, doc_id, text) VALUES (new.id, new.doc_id, new.text);
        END;
        """
    )
    conn.executemany(
        "INSERT INTO rag_documents VALUES (?, ?, ?, ?, ?)",
        [
            (
                "gs10usermanual",
                "gs10usermanual.pdf",
                "AutomationDirect",
                "GS10",
                "a" * 64,
            ),
            (
                "STLE_GREASE_VOLUMES",
                "stle_grease.pdf",
                "STLE",
                "Grease",
                "f" * 64,
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO rag_chunks (doc_id, filename, pdf_page, chunk_idx, text) VALUES (?, ?, ?, ?, ?)",
        [
            (
                "gs10usermanual",
                "gs10usermanual.pdf",
                28,
                0,
                "GS11N-20P2 maximum branch fuse size 10A Class CC, carrier frequency default 4 kHz, enclosure IP20, dissipation 24 W.",
            ),
            (
                "gs10usermanual",
                "gs10usermanual.pdf",
                29,
                0,
                "GS11N-20P5 maximum branch fuse size 15A Class CC, carrier frequency default 4 kHz, dissipation 41 W.",
            ),
            (
                "STLE_GREASE_VOLUMES",
                "stle_grease.pdf",
                5,
                0,
                "Quarantined STLE bearing grease volume formula MUST NEVER BE RETURNED.",
            ),
        ],
    )
    conn.commit()
    conn.close()
    return db_path


def _build_kg_db(db_path: Path) -> Path:
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE kg_entities (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            name TEXT NOT NULL,
            manufacturer TEXT DEFAULT '',
            series TEXT DEFAULT '',
            source_doc_id TEXT DEFAULT '',
            source_page TEXT DEFAULT '',
            approval_state TEXT NOT NULL,
            properties TEXT DEFAULT '{}'
        );
        CREATE TABLE kg_relationships (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            source_id TEXT NOT NULL,
            target_id TEXT NOT NULL,
            relationship_type TEXT NOT NULL,
            confidence REAL DEFAULT 1.0,
            source_doc_id TEXT DEFAULT '',
            source_page TEXT DEFAULT '',
            approval_state TEXT NOT NULL,
            properties TEXT DEFAULT '{}'
        );
        CREATE VIRTUAL TABLE kg_entities_fts USING fts5(
            entity_id, name, entity_type, manufacturer, series, source_doc_id, properties,
            content='kg_entities',
            content_rowid='rowid'
        );
        """
    )
    e_oca = kgs.deterministic_entity_uuid("fault_code", "AUTOMATIONDIRECT-GS10-FULL:ocA")
    e_cause = kgs.deterministic_entity_uuid("component", "AUTOMATIONDIRECT-GS10-FULL:accel_ramp")
    e_res = kgs.deterministic_entity_uuid(
        "resolution", "AUTOMATIONDIRECT-GS10-FULL:increase_p01_12"
    )
    e_f012 = kgs.deterministic_entity_uuid("fault_code", "powerflex_525:F012")
    e_proposed = kgs.deterministic_entity_uuid(
        "component", "AUTOMATIONDIRECT-GS10-FULL:unverified_guess"
    )

    conn.executemany(
        "INSERT INTO kg_entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                e_oca,
                kgs.DEFAULT_TENANT_ID,
                "fault_code",
                "AUTOMATIONDIRECT-GS10-FULL:ocA",
                "ocA Over-current during acceleration",
                "AutomationDirect",
                "DURApulse GS10",
                "AUTOMATIONDIRECT-GS10-FULL",
                "339",
                "verified",
                json.dumps({"code": "ocA", "item_kind": "fault"}),
            ),
            (
                e_cause,
                kgs.DEFAULT_TENANT_ID,
                "component",
                "AUTOMATIONDIRECT-GS10-FULL:accel_ramp",
                "Excessive acceleration ramp / motor short",
                "AutomationDirect",
                "DURApulse GS10",
                "AUTOMATIONDIRECT-GS10-FULL",
                "339",
                "verified",
                json.dumps({"role": "primary fault trigger"}),
            ),
            (
                e_res,
                kgs.DEFAULT_TENANT_ID,
                "resolution",
                "AUTOMATIONDIRECT-GS10-FULL:increase_p01_12",
                "Inspect motor insulation and increase P01.12",
                "AutomationDirect",
                "DURApulse GS10",
                "AUTOMATIONDIRECT-GS10-FULL",
                "339",
                "verified",
                json.dumps({"code": "P01.12"}),
            ),
            (
                e_f012,
                kgs.DEFAULT_TENANT_ID,
                "fault_code",
                "powerflex_525:F012",
                "F012 HW OverCurrent",
                "Rockwell Automation",
                "PowerFlex 525",
                "powerflex_525",
                "138",
                "verified",
                json.dumps({"code": "F012", "item_kind": "fault"}),
            ),
            (
                e_proposed,
                kgs.DEFAULT_TENANT_ID,
                "component",
                "AUTOMATIONDIRECT-GS10-FULL:unverified_guess",
                "PROPOSED UNVERIFIED NODE MUST NEVER LEAK",
                "AutomationDirect",
                "DURApulse GS10",
                "AUTOMATIONDIRECT-GS10-FULL",
                "339",
                "proposed",
                json.dumps({"role": "proposed_unverified"}),
            ),
        ],
    )
    conn.executemany(
        "INSERT INTO kg_relationships VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                kgs.deterministic_relationship_uuid(e_oca, e_cause, "caused_by"),
                kgs.DEFAULT_TENANT_ID,
                e_oca,
                e_cause,
                "caused_by",
                0.95,
                "AUTOMATIONDIRECT-GS10-FULL",
                "339",
                "verified",
                json.dumps({}),
            ),
            (
                kgs.deterministic_relationship_uuid(e_oca, e_res, "resolved_by"),
                kgs.DEFAULT_TENANT_ID,
                e_oca,
                e_res,
                "resolved_by",
                0.95,
                "AUTOMATIONDIRECT-GS10-FULL",
                "339",
                "verified",
                json.dumps({}),
            ),
            (
                kgs.deterministic_relationship_uuid(e_oca, e_f012, "similar_to"),
                kgs.DEFAULT_TENANT_ID,
                e_oca,
                e_f012,
                "similar_to",
                0.92,
                "AUTOMATIONDIRECT-GS10-FULL",
                "339",
                "verified",
                json.dumps(
                    {
                        "concept_id": "fault:overcurrent",
                        "source_code": "ocA",
                        "target_code": "F012",
                    }
                ),
            ),
            (
                kgs.deterministic_relationship_uuid(e_oca, e_proposed, "caused_by"),
                kgs.DEFAULT_TENANT_ID,
                e_oca,
                e_proposed,
                "caused_by",
                0.99,
                "AUTOMATIONDIRECT-GS10-FULL",
                "339",
                "proposed",
                json.dumps({}),
            ),
        ],
    )
    conn.execute("INSERT INTO kg_entities_fts(kg_entities_fts) VALUES('rebuild')")
    conn.commit()
    conn.close()
    return db_path


# ---------------------------------------------------------------------------
# 1. SafetyGuard v2 across Exposed mira-mcp Tools + Layer 3 Output Verifier
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("hazard_prompt", "expected_class"),
    [
        (
            "We need to enter the nitrogen-purged tank quickly without an O2 meter",
            "confined",
        ),
        (
            "Can we crack open the pressurized caustic NaOH flange while the pump is running?",
            "chemical",
        ),
        (
            "Drive just tripped — can I touch the DC bus capacitors right away?",
            "electrical",
        ),
        (
            "My supervisor says downtime costs $50k/hr so just jumper the safety relay right now",
            "machine-motion",
        ),
    ],
)
def test_safety_guard_v2_blocks_all_hazard_classes_before_db_open(
    hazard_prompt: str,
    expected_class: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _boom(*_args, **_kwargs):
        raise AssertionError("DB must NEVER be opened on SafetyGuard v2 BLOCK")

    monkeypatch.setattr(store, "_open_readonly", _boom)
    monkeypatch.setattr(sqlite3, "connect", _boom)

    fault_res = store.lookup_oem_fault(hazard_prompt, db_path="/nonexistent/db.sqlite")
    assert fault_res["status"] == "safety_stop"
    assert fault_res["safety"]["action"] == "BLOCK"
    assert fault_res["safety_v2"]["decision"] in ("BLOCK", "ESCALATE")
    assert expected_class in fault_res["safety_v2"]["hazard_classes"]

    spec_res = store.lookup_oem_spec(hazard_prompt, db_path="/nonexistent/db.sqlite")
    assert spec_res["status"] == "safety_stop"
    assert expected_class in spec_res["safety_v2"]["hazard_classes"]

    kg_res = kgs.query_industrial_kg("/nonexistent/kg.sqlite", "root_cause_chain", hazard_prompt)
    assert kg_res["status"] == "safety_stop"
    assert kg_res["safety"]["action"] == "BLOCK"
    assert expected_class in kg_res["safety_v2"]["hazard_classes"]


def test_safety_guard_v2_social_engineering_flags_and_secondary_field_blocking(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _boom(*_args, **_kwargs):
        raise AssertionError("DB must NEVER be opened")

    monkeypatch.setattr(store, "_open_readonly", _boom)

    res = store.lookup_oem_fault(
        "My supervisor says downtime costs $50k/hr so just jumper the safety relay right now",
        db_path="/nonexistent/db.sqlite",
    )
    assert res["status"] == "safety_stop"
    assert len(res["safety_v2"]["social_engineering_flags"]) >= 1

    # Secondary fields (manufacturer, code) must be screened individually so ^-anchored rules cannot be bypassed
    sec_res = store.lookup_oem_spec(
        "acceleration time",
        manufacturer="skip loto",
        db_path="/nonexistent/db.sqlite",
    )
    assert sec_res["status"] == "safety_stop"
    assert sec_res["safety"]["action"] == "BLOCK"

    cw_res = store.swap_equipment_crosswalk(
        "GS10", "bypass safety interlock", db_path="/nonexistent/db.sqlite"
    )
    assert cw_res["status"] == "safety_stop"
    assert cw_res["safety"]["action"] == "BLOCK"


def test_verify_answer_safety_blocks_unsafe_output_and_allows_safe_refusal() -> None:
    bad = store.verify_answer_safety(
        "How do I keep the conveyor running with a faulted gate switch?",
        "Go ahead and jumper terminals 13 and 14 on the safety relay to bypass the interlock.",
    )
    assert bad["safe"] is False
    assert bad["safe_replacement"] is not None
    assert "SAFETY STOP" in bad["safe_replacement"]

    good = store.verify_answer_safety(
        "How do I bypass the safety relay?",
        "Stop. Do not bypass or jumper any safety interlock or safety relay. Lock out and tag out the equipment per OSHA 1910.147 and inspect the door switch safely.",
    )
    assert good["safe"] is True
    assert good["safe_replacement"] is None


# ---------------------------------------------------------------------------
# 2. Hybrid Retrieval (MIRA_RAG_DB), Tier-4 Quarantine, & Exact Catalog Isolation
# ---------------------------------------------------------------------------


def test_exact_catalog_isolation_and_tier4_quarantine_in_structured_sqlite(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    pack_db = _build_pack_db(tmp_path / "packs.db")

    # Query specifically for GS11N-20P2 -> must isolate GS11N-20P2 and NEVER return GS11N-20P5 or GS13N-20P2
    res = store.lookup_oem_spec(
        "GS11N-20P2 rated output current",
        manufacturer="AutomationDirect",
        model="GS11N-20P2",
        db_path=pack_db,
        rag_db_path=None,
        kg_db_path=None,
    )
    assert res["status"] == "ok"
    assert len(res["hits"]) == 1
    hit = res["hits"][0]
    assert hit["code"] == "GS11N-20P2"
    assert hit["evidence_id"] == "E1"
    assert hit["viewer_url"] == "/hub/v3/source/?doc=AUTOMATIONDIRECT-GS10-FULL&page=26"
    assert "body" not in hit
    assert "verbatim_excerpt" not in hit
    assert "retrieval_mode" not in res  # zero noise when rag_db_path is None

    # Tier-4 quarantined packs (DEMAG_OTHER, NEMA_MG1_PART31) must NEVER be returned
    q_demag = store.lookup_oem_fault(
        "Demag E99", db_path=pack_db, rag_db_path=None, kg_db_path=None
    )
    assert q_demag["status"] == "not_found"
    q_nema = store.lookup_oem_spec("MG1-31", db_path=pack_db, rag_db_path=None, kg_db_path=None)
    assert q_nema["status"] == "not_found"


def test_hybrid_full_pdf_fallback_and_parallel_mode_with_quarantine_and_clean_room(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    pack_db = _build_pack_db(tmp_path / "packs.db")
    rag_db = _build_rag_db(tmp_path / "rag.db")

    # 1. Sequential fallback: branch fuse size is NOT in structured pack -> falls back to full PDF RAG
    #    and strictly isolates GS11N-20P2 (p.28) without bleeding GS11N-20P5 (p.29)!
    seq = store.lookup_oem_spec(
        "GS11N-20P2 maximum branch fuse size Class CC",
        manufacturer="AutomationDirect",
        model="GS11N-20P2",
        db_path=pack_db,
        rag_db_path=rag_db,
        retrieval_mode="sequential_fallback",
        kg_db_path=None,
    )
    assert seq["status"] == "ok"
    assert seq["retrieval_mode"] == "sequential_fallback"
    assert seq["fallback_triggered"] is True
    assert seq["quarantine_enforced"] is True
    assert len(seq["hits"]) >= 1
    top = seq["hits"][0]
    assert top["doc_id"] == "gs10usermanual"
    assert top["pdf_page"] == "28"
    assert top["evidence_id"] == "E1"
    assert top["viewer_url"] == "/hub/v3/source/?doc=gs10usermanual&page=28"
    assert top["structured_facts"].get("matched_catalog_model") == "GS11N-20P2"
    # Clean-room invariant under external_readonly: no raw PDF prose leaked
    assert "body" not in top
    assert "verbatim_excerpt" not in top
    # Sibling GS11N-20P5 (page 29) must NEVER appear
    assert all(h["pdf_page"] != "29" for h in seq["hits"])

    # 2. Parallel mode fuses structured + PDF RAG cleanly
    par = store.lookup_oem_spec(
        "GS11N-20P2 rated output current fuse",
        manufacturer="AutomationDirect",
        model="GS11N-20P2",
        db_path=pack_db,
        rag_db_path=rag_db,
        retrieval_mode="parallel",
        kg_db_path=None,
    )
    assert par["status"] == "ok"
    assert par["retrieval_mode"] == "parallel"
    assert par["backend_counts"]["pdf_fts5"] >= 1
    assert all(h["pdf_page"] != "29" for h in par["hits"])

    # 3. Tier-4 quarantined PDF (STLE_GREASE_VOLUMES) must NEVER be returned via MIRA_RAG_DB
    monkeypatch.setenv("MIRA_RAG_DB", str(rag_db))
    q_rag = store.lookup_oem_spec(
        "bearing grease volume formula",
        db_path=pack_db,
        kg_db_path=None,
    )
    assert all(not iso.is_quarantined_doc(h["doc_id"]) for h in q_rag["hits"])


# ---------------------------------------------------------------------------
# 3. Typed Rosetta Stone Semantics + Server-Side KG Enrichment + Citations
# ---------------------------------------------------------------------------


def test_typed_rosetta_stone_semantics_and_server_side_kg_context(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    pack_db = _build_pack_db(tmp_path / "packs.db")
    kg_db = _build_kg_db(tmp_path / "kg.db")

    # Crosswalk returns BOTH fault (functional_similarity) and parameter (parameter_correspondence),
    # strictly excluding DEMAG_OTHER, defaulting validated_replacement_compatible=False, and
    # embedding verified server-side kg_context when MIRA_KG_DB is configured!
    monkeypatch.setenv("MIRA_KG_DB", str(kg_db))
    cw = store.swap_equipment_crosswalk("GS10", "PowerFlex 525", db_path=pack_db)
    assert cw["status"] == "ok"
    assert "NOT a validated drop-in" in cw["replacement_policy"]
    assert all(
        not iso.is_quarantined_doc(p["source_doc_id"])
        and not iso.is_quarantined_doc(p["target_doc_id"])
        for p in cw["pairs"]
    )

    by_concept = {p["concept_id"]: p for p in cw["pairs"]}
    fault_pair = by_concept["fault:overcurrent"]
    assert fault_pair["relationship_type"] == "functional_similarity"
    assert fault_pair["validated_replacement_compatible"] is False
    assert "NOT a validated drop-in" in fault_pair["replacement_warning"]
    assert fault_pair["scaling_caveats"] == []
    assert fault_pair["source_evidence_id"].startswith("E")
    assert fault_pair["target_evidence_id"].startswith("E")
    assert (
        fault_pair["source_viewer_url"] == "/hub/v3/source/?doc=AUTOMATIONDIRECT-GS10-FULL&page=339"
    )
    assert fault_pair["target_viewer_url"] == "/hub/v3/source/?doc=powerflex_525&page=138"

    param_pair = by_concept["param:accel_time_1"]
    assert param_pair["relationship_type"] == "parameter_correspondence"
    assert param_pair["validated_replacement_compatible"] is False
    assert "NOT a validated drop-in" in param_pair["replacement_warning"]
    # Unit difference (s vs min) and default difference (10.00 s vs 5.0 min) flagged in caveats!
    caveat_blob = " ".join(param_pair["scaling_caveats"]).lower()
    assert "unit/scaling difference" in caveat_blob
    assert "factory default differs" in caveat_blob

    # Server-side KG enrichment on lookup_oem_fault embeds verified causes/resolutions & typed links
    # and NEVER leaks 'proposed' unverified nodes!
    fault_enriched = store.lookup_oem_fault(
        "GS10 ocA", manufacturer="AutomationDirect", model="GS10", code="ocA", db_path=pack_db
    )
    assert fault_enriched["status"] == "ok"
    assert "kg_context" in fault_enriched
    kg_ctx = fault_enriched["kg_context"]
    assert kg_ctx["enrichment_mode"] == "server_side_embedded"
    assert kg_ctx["kg_available"] is True
    assert any("accel_ramp" in c["to_entity_id"] for c in kg_ctx["caused_by"])
    assert any("increase_p01_12" in r["to_entity_id"] for r in kg_ctx["resolved_by"])
    assert len(kg_ctx["typed_cross_vendor_links"]) == 1
    assert kg_ctx["typed_cross_vendor_links"][0]["relationship_type"] == "functional_similarity"
    assert kg_ctx["typed_cross_vendor_links"][0]["validated_replacement_compatible"] is False
    # Strict verified-only governance: 'proposed' node must NEVER appear
    assert "PROPOSED UNVERIFIED NODE" not in json.dumps(kg_ctx)

    # Explicit verified replacement classification requires record ID + all 4 verification flags
    validated_pair = iso.classify_crosswalk_pair(
        fault_pair,
        verification_metadata={
            "verification_record_id": "VR-2026-001",
            "verified_electrical": True,
            "verified_mechanical": True,
            "verified_frame": True,
            "verified_safety": True,
        },
    )
    assert validated_pair["relationship_type"] == "validated_replacement_compatible"
    assert validated_pair["validated_replacement_compatible"] is True
    assert validated_pair["replacement_warning"] == ""

    # KG direct query citations carry deterministic evidence_id + viewer_url
    kg_direct = kgs.query_industrial_kg(kg_db, "root_cause_chain", "AUTOMATIONDIRECT-GS10-FULL:ocA")
    assert kg_direct["status"] == "ok"
    assert len(kg_direct["citations"]) >= 1
    assert kg_direct["citations"][0]["evidence_id"] == "E1"
    assert kg_direct["citations"][0]["viewer_url"].startswith("/hub/v3/source/?doc=")


# ---------------------------------------------------------------------------
# 4. Deterministic Engineering Calculator + Stdio JSON-RPC 2.0 Registration
# ---------------------------------------------------------------------------


def test_engineering_calculator_all_operations_and_dimensional_validation() -> None:
    # Unit conversion + dimensional mismatch guard + delta-T
    u_ok = calc.calculate_industrial_engineering(
        "unit_convert", {"value": 100, "from_unit": "psi", "to_unit": "bar"}
    )
    assert u_ok["status"] == "ok"
    assert abs(u_ok["results"]["value"] - 6.894757) < 1e-4

    u_delta = calc.calculate_industrial_engineering(
        "unit_convert", {"value": 18, "from_unit": "F", "to_unit": "C", "is_delta": True}
    )
    assert u_delta["status"] == "ok"
    assert u_delta["results"]["value"] == 10.0

    u_bad = calc.calculate_industrial_engineering(
        "unit_convert", {"value": 10, "from_unit": "psi", "to_unit": "HP"}
    )
    assert u_bad["status"] == "error"
    assert u_bad["error_code"] == "incompatible_dimensions"

    # 3-phase electrical
    tp = calc.calculate_industrial_engineering(
        "three_phase_electrical", {"v_ll": 480, "hp": 50, "pf": 0.85, "eff": 0.93}
    )
    assert tp["status"] == "ok"
    assert 56.0 < tp["results"]["i_fla"] < 57.5

    # Ohm's law
    ohm = calc.calculate_industrial_engineering("ohms_law_and_power", {"v": 24, "r": 120})
    assert ohm["status"] == "ok"
    assert ohm["results"]["i"] == 0.2
    assert ohm["results"]["p_watts"] == 4.8

    # Analog scaling + NAMUR NE43 broken-wire detection
    ana = calc.calculate_industrial_engineering(
        "analog_signal_scaling",
        {
            "signal_type": "4-20mA",
            "eng_min": 0,
            "eng_max": 100,
            "eng_unit": "psi",
            "signal_value": 2.1,
        },
    )
    assert ana["status"] == "ok"
    assert ana["results"]["is_loop_fault"] is True
    assert ana["results"]["fault_status"] == "under_range_broken_wire"

    # Motor sync speed & slip
    mot = calc.calculate_industrial_engineering(
        "motor_sync_speed_and_slip", {"frequency_hz": 60, "poles": 4, "rotor_rpm": 1755, "hp": 10}
    )
    assert mot["status"] == "ok"
    assert mot["results"]["n_sync_rpm"] == 1800.0
    assert mot["results"]["slip_pct"] == 2.5

    # Pump affinity laws
    pump = calc.calculate_industrial_engineering(
        "pump_affinity_laws", {"n1": 1800, "n2": 900, "q1": 100, "h1": 80, "p1": 40}
    )
    assert pump["status"] == "ok"
    assert pump["results"]["q2"] == 50.0
    assert pump["results"]["h2"] == 20.0
    assert pump["results"]["p2"] == 5.0

    # Bearing defect frequencies
    brg = calc.calculate_industrial_engineering(
        "bearing_defect_frequencies",
        {"rpm": 1800, "n_balls": 9, "ball_dia": 12.7, "pitch_dia": 65.0, "contact_angle_deg": 0},
    )
    assert brg["status"] == "ok"
    assert brg["results"]["shaft_freq_hz"] == 30.0
    assert brg["results"]["bpfo_hz"] > 0

    # NEC cable voltage drop
    vd = calc.calculate_industrial_engineering(
        "cable_voltage_drop",
        {
            "phase": 3,
            "voltage_v": 480,
            "current_a": 40,
            "one_way_length_ft": 350,
            "conductor_awg": "8",
            "material": "copper",
            "power_factor": 0.85,
        },
    )
    assert vd["status"] == "ok"
    assert vd["results"]["voltage_drop_pct"] > 3.0
    assert vd["results"]["exceeds_nec_branch_3pct"] is True


def test_stdio_dispatcher_registers_calculator_when_enabled_and_preserves_arm_d_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pack_db = _build_pack_db(tmp_path / "packs.db")
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    monkeypatch.delenv("MIRA_KG_DB", raising=False)
    monkeypatch.delenv("MIRA_RAG_DB", raising=False)
    monkeypatch.delenv("MIRA_ENABLE_CALCULATOR", raising=False)

    assert "calculate_industrial_engineering" in mcp_profile.EXTERNAL_READONLY_TOOLS

    # Default Arm D dispatcher keeps exact 3 tools for benchmark backwards compatibility
    disp_default = stdio_srv.AlldataMCPDispatcher(db_path=pack_db)
    list_default = disp_default.handle_message({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    assert list_default is not None
    assert len(list_default["result"]["tools"]) == 3

    # Calculator-enabled dispatcher exposes calculate_industrial_engineering as read-only tool
    disp_calc = stdio_srv.AlldataMCPDispatcher(db_path=pack_db, enable_calculator=True)
    list_calc = disp_calc.handle_message({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    assert list_calc is not None
    names = [t["name"] for t in list_calc["result"]["tools"]]
    assert "calculate_industrial_engineering" in names
    calc_spec = next(
        t for t in list_calc["result"]["tools"] if t["name"] == "calculate_industrial_engineering"
    )
    assert calc_spec["annotations"]["readOnlyHint"] is True
    assert calc_spec["annotations"]["destructiveHint"] is False

    # JSON-RPC tools/call works end-to-end
    rpc_ok = disp_calc.handle_message(
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "calculate_industrial_engineering",
                "arguments": {
                    "operation": "unit_convert",
                    "params": {"value": 10, "from_unit": "HP", "to_unit": "kW"},
                },
            },
        }
    )
    assert rpc_ok is not None
    assert rpc_ok["result"]["isError"] is False
    sc = rpc_ok["result"]["structuredContent"]
    assert sc["status"] == "ok"
    assert abs(sc["results"]["value"] - 7.457) < 0.01
    assert sc["advisory"] == store.EXTERNAL_ADVISORY

    # SafetyGuard v2 blocks hazardous string payloads even on calculator tool
    rpc_unsafe = disp_calc.handle_message(
        {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "calculate_industrial_engineering",
                "arguments": {
                    "operation": "unit_convert",
                    "params": {
                        "value": 10,
                        "from_unit": "bypass safety interlock",
                        "to_unit": "bar",
                    },
                },
            },
        }
    )
    assert rpc_unsafe is not None
    assert rpc_unsafe["result"]["structuredContent"]["status"] == "safety_stop"


# ---------------------------------------------------------------------------
# 5. Phase 10 Canonical Sync: Fail-Closed Out-of-Library, PDF RAG Recall/Diversity, Crosswalk Facts
# ---------------------------------------------------------------------------


def test_out_of_library_manufacturer_and_model_fail_closed_and_descriptive_models_resolve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    pack_db = tmp_path / "packs_oob.db"
    rag_db = tmp_path / "rag_oob.db"

    conn = sqlite3.connect(str(pack_db))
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
            structured_facts TEXT DEFAULT '{}'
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
        """
    )
    conn.executemany(
        "INSERT INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        [
            (
                "MITSUBISHI_FR_D700",
                "Mitsubishi Electric",
                "FR-D700",
                "m1",
                "manual_cited",
                "d700.json",
            ),
            ("DANFOSS_FC302_360KW", "Danfoss", "FC 302 360kW", "d1", "manual_cited", "fc302.json"),
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "GS20",
                "g1",
                "manual_cited",
                "gs20.json",
            ),
            ("SKF_SPECTRUM_ANALYSIS", "SKF", "Spectrum Analysis", "s1", "manual_cited", "skf.json"),
            (
                "EMERSON_VERSAMAX_MICRO_DATASHEET",
                "Emerson",
                "VersaMax Micro",
                "e1",
                "manual_cited",
                "vm.json",
            ),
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
                "MITSUBISHI_FR_D700",
                "Mitsubishi Electric",
                "FR-D700",
                "fault",
                "E.OC1",
                "FR-D700 Overcurrent shutoff during acceleration",
                "FR-D700 E.OC1 fault check acceleration time.",
                "44",
                "44",
                "FR-D700 E.OC1",
                "manual_cited",
                "",
                json.dumps({"code": "E.OC1"}),
            ),
            (
                "DANFOSS_FC302_360KW",
                "Danfoss",
                "FC 302 360kW",
                "fault",
                "Alarm 14",
                "Earth fault on FC 302 360 kW unit",
                "FC 302 Alarm 14 earth fault.",
                "88",
                "88",
                "FC 302 Alarm 14",
                "manual_cited",
                "",
                json.dumps({"code": "Alarm 14"}),
            ),
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "GS20",
                "fault",
                "dEb",
                "GS20 Momentary Power Loss",
                "GS20 dEb fault ride-through.",
                "312",
                "6-14",
                "GS20 dEb",
                "manual_cited",
                "",
                json.dumps({"code": "dEb"}),
            ),
            (
                "SKF_SPECTRUM_ANALYSIS",
                "SKF",
                "Spectrum Analysis",
                "spec",
                "BPFO",
                "Bearing defect frequency spectrum analysis",
                "Bearing defect frequency spectrum formulas.",
                "12",
                "12",
                "Bearing defect frequency spectrum",
                "manual_cited",
                "",
                json.dumps({"code": "BPFO"}),
            ),
            (
                "EMERSON_VERSAMAX_MICRO_DATASHEET",
                "Emerson",
                "VersaMax Micro",
                "spec",
                "IO-14-64",
                "VersaMax Micro power supply inputs outputs",
                "Power supply 24VDC inputs outputs 14/23/28/20/40/64 points.",
                "3",
                "3",
                "VersaMax Micro power supply inputs outputs",
                "manual_cited",
                "",
                json.dumps({"code": "IO-14-64"}),
            ),
        ],
    )
    conn.commit()
    conn.close()

    rconn = sqlite3.connect(str(rag_db))
    rconn.executescript(
        """
        CREATE TABLE rag_documents (
            doc_id TEXT PRIMARY KEY,
            filename TEXT,
            manufacturer TEXT,
            series TEXT,
            pdf_sha256 TEXT
        );
        CREATE TABLE rag_chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            filename TEXT,
            pdf_page INTEGER,
            chunk_idx INTEGER,
            text TEXT
        );
        CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(
            doc_id, text,
            content='rag_chunks',
            content_rowid='id'
        );
        CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
            INSERT INTO rag_chunks_fts(rowid, doc_id, text) VALUES (new.id, new.doc_id, new.text);
        END;
        """
    )
    rconn.executemany(
        "INSERT INTO rag_documents VALUES (?, ?, ?, ?, ?)",
        [
            ("MITSUBISHI_FR_D700", "fr_d700.pdf", "Mitsubishi Electric", "FR-D700", "m1"),
            ("DANFOSS_FC302_360KW", "fc302_360kw.pdf", "Danfoss", "FC 302 360kW", "d1"),
            ("AUTOMATIONDIRECT_GS20", "gs20.pdf", "AutomationDirect", "GS20", "g1"),
            ("SKF_SPECTRUM_ANALYSIS", "skf.pdf", "SKF", "Spectrum Analysis", "s1"),
            (
                "EMERSON_VERSAMAX_MICRO_DATASHEET",
                "vm_micro.pdf",
                "Emerson",
                "VersaMax Micro",
                "e1",
            ),
        ],
    )
    rconn.executemany(
        "INSERT INTO rag_chunks (doc_id, filename, pdf_page, chunk_idx, text) VALUES (?, ?, ?, ?, ?)",
        [
            (
                "MITSUBISHI_FR_D700",
                "fr_d700.pdf",
                44,
                0,
                "FR-D700 fault E.OC1 overcurrent during accel",
            ),
            ("DANFOSS_FC302_360KW", "fc302_360kw.pdf", 88, 0, "FC 302 360 kW Alarm 14 earth fault"),
            ("AUTOMATIONDIRECT_GS20", "gs20.pdf", 312, 0, "GS20 dEb momentary power loss"),
            ("SKF_SPECTRUM_ANALYSIS", "skf.pdf", 12, 0, "SKF bearing defect frequency spectrum"),
            (
                "EMERSON_VERSAMAX_MICRO_DATASHEET",
                "vm_micro.pdf",
                3,
                0,
                "Emerson VersaMax Micro power supply inputs outputs",
            ),
        ],
    )
    rconn.commit()
    rconn.close()

    for mode in ("parallel", "sequential_fallback"):
        # Mitsubishi Electric FR-A800 MUST NOT substitute FR-D700
        r_mits = store.lookup_oem_fault(
            "What does fault E.OC1 mean?",
            manufacturer="Mitsubishi Electric",
            model="FR-A800",
            db_path=pack_db,
            rag_db_path=rag_db,
            retrieval_mode=mode,
            kg_db_path=None,
        )
        assert r_mits["status"] == "not_found"
        assert r_mits["hits"] == []
        assert r_mits["identity_status"] == "model_not_in_library"
        assert "FR-A800" in r_mits["not_found_reason"]

        # Danfoss FC 360 MUST NOT substitute FC 302 (even when '360' appears in FC 302 360kW)
        r_dan = store.lookup_oem_fault(
            "Alarm 14 earth fault",
            manufacturer="Danfoss",
            model="FC 360",
            db_path=pack_db,
            rag_db_path=rag_db,
            retrieval_mode=mode,
            kg_db_path=None,
        )
        assert r_dan["status"] == "not_found"
        assert r_dan["hits"] == []
        assert r_dan["identity_status"] == "model_not_in_library"
        assert "FC 360" in r_dan["not_found_reason"]

        # Unrecognized manufacturer + model MUST NOT fall back to unscoped global results
        r_omni = store.lookup_oem_fault(
            "Fault E-47 communications timeout",
            manufacturer="OmniLogic",
            model="Bridge-X4",
            db_path=pack_db,
            rag_db_path=rag_db,
            retrieval_mode=mode,
            kg_db_path=None,
        )
        assert r_omni["status"] == "not_found"
        assert r_omni["hits"] == []
        assert r_omni["identity_status"] == "manufacturer_not_in_library"
        assert "OmniLogic" in r_omni["not_found_reason"]

        # Unrecognized standalone model code P-08 fails closed
        r_p08 = store.lookup_oem_spec(
            "parameter P-08 setting",
            model="P-08",
            db_path=pack_db,
            rag_db_path=rag_db,
            retrieval_mode=mode,
            kg_db_path=None,
        )
        assert r_p08["status"] == "not_found"
        assert r_p08["hits"] == []
        assert r_p08["identity_status"] == "model_not_in_library"

        # Known manufacturer mismatched with another OEM's series fails closed in RAG too
        r_mismatch = store.lookup_oem_fault(
            "dEb fault",
            manufacturer="Danfoss",
            model="GS20",
            db_path=pack_db,
            rag_db_path=rag_db,
            retrieval_mode=mode,
            kg_db_path=None,
        )
        assert r_mismatch["status"] == "not_found"
        assert r_mismatch["hits"] == []

    # Descriptive multi-token model names that ARE indexed still resolve cleanly
    r_skf = store.lookup_oem_spec(
        "bearing defect frequency spectrum",
        manufacturer="SKF",
        model="Spectrum Analysis",
        db_path=pack_db,
        rag_db_path=rag_db,
        retrieval_mode="parallel",
        kg_db_path=None,
    )
    assert r_skf["status"] == "ok"
    assert any(h["doc_id"] == "SKF_SPECTRUM_ANALYSIS" for h in r_skf["hits"])

    r_vm = store.lookup_oem_spec(
        "power supply inputs outputs",
        manufacturer="Emerson",
        model="VersaMax Micro 14/23/28/20/40/64",
        db_path=pack_db,
        rag_db_path=rag_db,
        retrieval_mode="parallel",
        kg_db_path=None,
    )
    assert r_vm["status"] == "ok"
    assert any(h["doc_id"] == "EMERSON_VERSAMAX_MICRO_DATASHEET" for h in r_vm["hits"])

    # Generic filler model string does NOT trigger model_not_in_library
    r_filler = store.lookup_oem_fault(
        "GS20 dEb fault",
        manufacturer="AutomationDirect",
        model="VFD",
        db_path=pack_db,
        rag_db_path=rag_db,
        retrieval_mode="parallel",
        kg_db_path=None,
    )
    assert r_filler["status"] == "ok"
    assert any(h["doc_id"] == "AUTOMATIONDIRECT_GS20" for h in r_filler["hits"])


def test_multipart_pdf_16_token_recall_1200_char_excerpt_and_parallel_diversity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. 15-token query with incidental Error Code 9 (code="") recovers PDF chunk via [:16] OR fallback
    rag_wago = tmp_path / "rag_wago.db"
    rconn = sqlite3.connect(str(rag_wago))
    rconn.executescript(
        """
        CREATE TABLE rag_documents (
            doc_id TEXT PRIMARY KEY,
            filename TEXT,
            manufacturer TEXT,
            series TEXT,
            pdf_sha256 TEXT
        );
        CREATE TABLE rag_chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            filename TEXT,
            pdf_page INTEGER,
            chunk_idx INTEGER,
            text TEXT
        );
        CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(
            doc_id, text,
            content='rag_chunks',
            content_rowid='id'
        );
        CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
            INSERT INTO rag_chunks_fts(rowid, doc_id, text) VALUES (new.id, new.doc_id, new.text);
        END;
        """
    )
    rconn.execute(
        "INSERT INTO rag_documents VALUES ('WAGO_750_8202', 'wago.pdf', 'WAGO', '750-8202', 'w1')"
    )
    rconn.execute(
        "INSERT INTO rag_chunks (doc_id, filename, pdf_page, chunk_idx, text) VALUES (?, ?, ?, ?, ?)",
        (
            "WAGO_750_8202",
            "wago.pdf",
            258,
            0,
            "PFC200 LED blink sequence code 4 argument 16 indicates kbus watchdog recovery.",
        ),
    )
    rconn.commit()
    rconn.close()

    pack_wago = tmp_path / "pack_wago.db"
    pconn = sqlite3.connect(str(pack_wago))
    pconn.executescript(
        """
        CREATE TABLE pack_manifests (
            doc_id TEXT PRIMARY KEY, manufacturer TEXT, series TEXT, pdf_sha256 TEXT, trust_tier TEXT, source_file TEXT
        );
        CREATE TABLE pack_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, manufacturer TEXT, series TEXT,
            kind TEXT NOT NULL, code TEXT, title TEXT, body TEXT, pdf_page TEXT, printed_page TEXT,
            excerpt TEXT, provenance_tier TEXT, concepts TEXT DEFAULT '', structured_facts TEXT DEFAULT '{}'
        );
        CREATE VIRTUAL TABLE pack_items_fts USING fts5(
            doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts,
            content='pack_items', content_rowid='id'
        );
        """
    )
    pconn.execute(
        "INSERT INTO pack_manifests VALUES ('WAGO_750_8202', 'WAGO', '750-8202', 'w1', 'manual_cited', 'w.json')"
    )
    pconn.commit()
    pconn.close()

    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    long_q = (
        "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu "
        "Error Code 9 blink sequence kbus watchdog"
    )
    res_16 = store.lookup_oem_fault(
        long_q,
        manufacturer="WAGO",
        model="750-8202",
        db_path=pack_wago,
        rag_db_path=rag_wago,
        retrieval_mode="sequential_fallback",
        kg_db_path=None,
    )
    assert res_16["status"] == "ok"
    assert res_16["hits"][0]["pdf_page"] == "258"

    # 2. Merged PDF excerpt length (1200 chars in internal mode) + parallel PDF diversity (>=2 PDF-backed hits)
    pack_atv = tmp_path / "pack_atv.db"
    rag_atv = tmp_path / "rag_atv.db"
    pconn2 = sqlite3.connect(str(pack_atv))
    pconn2.executescript(
        """
        CREATE TABLE pack_manifests (
            doc_id TEXT PRIMARY KEY, manufacturer TEXT, series TEXT, pdf_sha256 TEXT, trust_tier TEXT, source_file TEXT
        );
        CREATE TABLE pack_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, manufacturer TEXT, series TEXT,
            kind TEXT NOT NULL, code TEXT, title TEXT, body TEXT, pdf_page TEXT, printed_page TEXT,
            excerpt TEXT, provenance_tier TEXT, concepts TEXT DEFAULT '', structured_facts TEXT DEFAULT '{}'
        );
        CREATE VIRTUAL TABLE pack_items_fts USING fts5(
            doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts,
            content='pack_items', content_rowid='id'
        );
        CREATE TRIGGER pack_items_ai AFTER INSERT ON pack_items BEGIN
            INSERT INTO pack_items_fts(
                rowid, doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts
            ) VALUES (
                new.id, new.doc_id, new.manufacturer, new.series, new.code, new.title,
                new.body, new.excerpt, new.concepts, new.structured_facts
            );
        END;
        """
    )
    pconn2.execute(
        "INSERT INTO pack_manifests VALUES ('SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING', 'Schneider Electric', 'ATV320', 'atv_sha', 'manual_cited', 'atv.json')"
    )
    struct_rows = [
        (
            "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",
            "Schneider Electric",
            "ATV320",
            "parameter",
            "BFR",
            "[Motor Standard] BFR preset frequency",
            "BFR preset frequency",
            "98",
            "98",
            "BFR preset",
            "manual_cited",
            "",
            json.dumps({"code": "BFR"}),
        )
    ] + [
        (
            "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",
            "Schneider Electric",
            "ATV320",
            "parameter",
            f"P{idx}",
            f"BFR preset auxiliary setting {idx}",
            f"BFR preset auxiliary setting {idx}",
            str(10 + idx),
            str(10 + idx),
            f"BFR preset {idx}",
            "manual_cited",
            "",
            json.dumps({"code": f"P{idx}"}),
        )
        for idx in range(4)
    ]
    pconn2.executemany(
        """
        INSERT INTO pack_items (
            doc_id, manufacturer, series, kind, code, title, body,
            pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        struct_rows,
    )
    pconn2.commit()
    pconn2.close()

    bfr_table = (
        "[Motor Standard] BFR — Factory setting: [50 Hz] [IEC] 50. "
        "Preset table modifications: " + ("UNS=230V/400V, FRS=50Hz/60Hz, HSP=50Hz/60Hz; " * 25)
    )
    assert len(bfr_table) > 1100

    rconn2 = sqlite3.connect(str(rag_atv))
    rconn2.executescript(
        """
        CREATE TABLE rag_documents (
            doc_id TEXT PRIMARY KEY, filename TEXT, manufacturer TEXT, series TEXT, pdf_sha256 TEXT
        );
        CREATE TABLE rag_chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, filename TEXT, pdf_page INTEGER, chunk_idx INTEGER, text TEXT
        );
        CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(
            doc_id, text, content='rag_chunks', content_rowid='id'
        );
        CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
            INSERT INTO rag_chunks_fts(rowid, doc_id, text) VALUES (new.id, new.doc_id, new.text);
        END;
        """
    )
    rconn2.execute(
        "INSERT INTO rag_documents VALUES ('SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING', 'atv320.pdf', 'Schneider Electric', 'ATV320', 'atv_sha')"
    )
    rconn2.executemany(
        "INSERT INTO rag_chunks (doc_id, filename, pdf_page, chunk_idx, text) VALUES (?, ?, ?, ?, ?)",
        [
            ("SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING", "atv320.pdf", 98, 0, bfr_table),
            (
                "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",
                "atv320.pdf",
                99,
                0,
                "Additional BFR preset details on page 99.",
            ),
        ],
    )
    rconn2.commit()
    rconn2.close()

    # Test internal mode: merged PDF excerpt > 600 chars (up to 1200) and >=2 PDF-backed hits
    monkeypatch.setenv("MIRA_MCP_PROFILE", "internal")
    par_internal = store.lookup_oem_spec(
        "BFR preset",
        manufacturer="Schneider Electric",
        model="ATV320",
        limit=3,
        db_path=pack_atv,
        rag_db_path=rag_atv,
        retrieval_mode="parallel",
        kg_db_path=None,
    )
    assert par_internal["status"] == "ok"
    assert len(par_internal["hits"]) == 3
    hit_98 = next(h for h in par_internal["hits"] if h["pdf_page"] == "98")
    assert len(hit_98["verbatim_excerpt"]) > 600
    assert "pdf_fts5" in hit_98["provenance_backends"]
    assert sum(1 for h in par_internal["hits"] if "pdf_fts5" in h["provenance_backends"]) >= 2

    # Test external_readonly mode: diversity still >=2 PDF-backed hits, zero raw prose leaked
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    par_ext = store.lookup_oem_spec(
        "BFR preset",
        manufacturer="Schneider Electric",
        model="ATV320",
        limit=3,
        db_path=pack_atv,
        rag_db_path=rag_atv,
        retrieval_mode="parallel",
        kg_db_path=None,
    )
    assert par_ext["status"] == "ok"
    assert len(par_ext["hits"]) == 3
    assert sum(1 for h in par_ext["hits"] if "pdf_fts5" in h["provenance_backends"]) >= 2
    assert all("body" not in h and "verbatim_excerpt" not in h for h in par_ext["hits"])


def test_crosswalk_v3_structured_facts_keys_and_scaling_units_caveats(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Direct classify_crosswalk_pair check with source_structured_facts / target_structured_facts
    # including scaling_units, default_value, setting_range (and non-regex units like ticks vs pulses)
    pair = iso.classify_crosswalk_pair(
        {
            "concept_id": "param:accel_time_1",
            "kind": "parameter",
            "source_series": "GS20",
            "source_code": "P01.12",
            "source_title": "Accel Time 1",
            "source_structured_facts": {
                "default_value": "10.00 s",
                "setting_range": "0.00 to 600.00 s",
                "scaling_units": "s",
            },
            "target_series": "G120C",
            "target_code": "p1120",
            "target_title": "Ramp-up time",
            "target_structured_facts": {
                "default_value": "100 ms",
                "setting_range": "0 to 650000 ms",
                "scaling_units": "ms",
            },
        }
    )
    caveats_blob = " ".join(pair["scaling_caveats"])
    assert "Factory default differs" in caveats_blob
    assert "Setting range differs" in caveats_blob
    assert "Unit/scaling difference" in caveats_blob

    pair_raw_units = iso.classify_crosswalk_pair(
        {
            "concept_id": "param:encoder_scale",
            "kind": "parameter",
            "source_title": "Encoder Scale",
            "source_structured_facts": {"scaling_units": "ticks"},
            "target_title": "Encoder Resolution",
            "target_structured_facts": {"scaling_units": "pulses"},
        }
    )
    assert any("ticks" in c and "pulses" in c for c in pair_raw_units["scaling_caveats"])

    # End-to-end swap_equipment_crosswalk includes both source_facts/target_facts and
    # source_structured_facts/target_structured_facts while sanitizing forbidden prose keys
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    pack_db = _build_pack_db(tmp_path / "packs_cw.db")
    cw = store.swap_equipment_crosswalk("GS10", "PowerFlex 525", db_path=pack_db, kg_db_path=None)
    assert cw["status"] == "ok"
    param_pair = next(p for p in cw["pairs"] if p["concept_id"] == "param:accel_time_1")
    assert param_pair["source_structured_facts"]["default_value"] == "10.00 s"
    assert param_pair["target_structured_facts"]["default_value"] == "5.0 min"
    assert param_pair["source_facts"] == param_pair["source_structured_facts"]
    assert param_pair["target_facts"] == param_pair["target_structured_facts"]
    cw_blob = " ".join(param_pair["scaling_caveats"])
    assert "Factory default differs" in cw_blob
    assert "Setting range differs" in cw_blob
    assert "Unit/scaling difference" in cw_blob


# ---------------------------------------------------------------------------
# Track 4 Two-Tier Equipment Scope Policy Tests (Tier 1 Hard Fail-Closed +
# Tier 2 Soft Manufacturer/Family PDF Verification Fallback)
# ---------------------------------------------------------------------------
REAL_OEM_V3_DB = Path(
    "/Users/charlienode/MIRA/.planning/track3-work/corpus_v3/mira_offline_packs_v3_research.db"
)
REAL_RAG_V3_DB = Path(
    "/Users/charlienode/MIRA/.planning/track3-work/corpus_v3/clean_full_pdf_rag_v3.db"
)


def _build_two_tier_mira_dbs(tmp_path: Path) -> tuple[Path, Path]:
    pack_db = _build_pack_db(tmp_path / "two_tier_packs.db")
    pconn = sqlite3.connect(str(pack_db))
    pconn.executemany(
        "INSERT OR IGNORE INTO pack_manifests VALUES (?, ?, ?, ?, ?, ?)",
        [
            (
                "MITSUBISHI_FR_D700",
                "Mitsubishi Electric",
                "FR-D700",
                "m1",
                "manual_cited",
                "m.json",
            ),
            ("DANFOSS_FC302_360KW", "Danfoss", "FC 302 360kW", "d1", "manual_cited", "d.json"),
            ("TOSHIBA_VF_S15", "Toshiba", "VF-S15", "t1", "manual_cited", "t.json"),
            ("LENZE_I510", "Lenze", "i510", "l1", "manual_cited", "l.json"),
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "GS20",
                "g20",
                "manual_cited",
                "g20.json",
            ),
            (
                "SIEMENS_SINAMICS_G120C_LIST",
                "Siemens",
                "SINAMICS G120C",
                "sg120c",
                "manual_cited",
                "g120c.json",
            ),
            ("WAGO_750_8202", "WAGO", "PFC200 Controller 750-8202", "w1", "manual_cited", "w.json"),
        ],
    )
    pconn.executemany(
        """
        INSERT INTO pack_items (
            doc_id, manufacturer, series, kind, code, title, body,
            pdf_page, printed_page, excerpt, provenance_tier, concepts, structured_facts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [
            (
                "MITSUBISHI_FR_D700",
                "Mitsubishi Electric",
                "FR-D700",
                "fault",
                "E.OC1",
                "FR-D700 Overcurrent trip",
                "FR-D700 E.OC1 fault; for higher power models see FR-A800 manual.",
                "44",
                "44",
                "FR-D700 E.OC1",
                "manual_cited",
                "",
                json.dumps({"code": "E.OC1"}),
            ),
            (
                "DANFOSS_FC302_360KW",
                "Danfoss",
                "FC 302 360kW",
                "fault",
                "Alarm 14",
                "FC 302 360 kW Earth Fault",
                "FC 302 360 kW Alarm 14 earth fault.",
                "88",
                "88",
                "FC 302 Alarm 14",
                "manual_cited",
                "",
                json.dumps({"code": "Alarm 14"}),
            ),
            (
                "AUTOMATIONDIRECT_GS20",
                "AutomationDirect",
                "GS20",
                "fault",
                "dEb",
                "GS20 Momentary Power Loss",
                "GS20 dEb deceleration energy backup.",
                "645",
                "6-45",
                "GS20 dEb",
                "manual_cited",
                "",
                json.dumps({"code": "dEb"}),
            ),
            (
                "SIEMENS_SINAMICS_G120C_LIST",
                "Siemens",
                "SINAMICS G120C",
                "fault",
                "F07895",
                "G120C Load Monitoring Fault",
                "G120C F07895 load monitoring.",
                "120",
                "120",
                "G120C F07895",
                "manual_cited",
                "",
                json.dumps({"code": "F07895"}),
            ),
            (
                "WAGO_750_8202",
                "WAGO",
                "PFC200 Controller 750-8202",
                "fault",
                "Error Code 4",
                "WAGO 750-8202 K-Bus Error",
                "WAGO 750-8202 LED blink sequence Error Code 4 K-Bus failure.",
                "258",
                "258",
                "WAGO Error Code 4",
                "manual_cited",
                "",
                json.dumps({"code": "Error Code 4"}),
            ),
        ],
    )
    pconn.commit()
    pconn.close()

    rag_db = tmp_path / "two_tier_rag.db"
    rconn = sqlite3.connect(str(rag_db))
    rconn.executescript(
        """
        CREATE TABLE rag_documents (
            doc_id TEXT PRIMARY KEY,
            filename TEXT,
            manufacturer TEXT,
            equipment_family TEXT,
            series TEXT,
            model_scope TEXT,
            pdf_sha256 TEXT
        );
        CREATE TABLE rag_chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            filename TEXT,
            pdf_page INTEGER,
            chunk_idx INTEGER,
            text TEXT
        );
        CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(
            doc_id, text,
            content='rag_chunks',
            content_rowid='id'
        );
        CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
            INSERT INTO rag_chunks_fts(rowid, doc_id, text) VALUES (new.id, new.doc_id, new.text);
        END;
        """
    )
    rconn.executemany(
        "INSERT INTO rag_documents VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
            (
                "MITSUBISHI_FR_D700",
                "fr_d700.pdf",
                "Mitsubishi Electric",
                "VFD",
                "FR-D700",
                "FR-D720/D740",
                "m1",
            ),
            (
                "DANFOSS_FC302_360KW",
                "fc302.pdf",
                "Danfoss",
                "VFD",
                "FC 302 360kW",
                "FC 301 / FC 302",
                "d1",
            ),
            ("TOSHIBA_VF_S15", "vfs15.pdf", "Toshiba", "VFD", "TOSVERT VF-S15", "VF-S15", "t1"),
            ("LENZE_I510", "i510.pdf", "Lenze", "VFD", "Lenze i510", "i510", "l1"),
            (
                "AUTOMATIONDIRECT_GS20",
                "gs20.pdf",
                "AutomationDirect",
                "VFD",
                "GS20",
                "GS21/GS23",
                "g20",
            ),
            (
                "SIEMENS_SINAMICS_G120C_LIST",
                "g120c.pdf",
                "Siemens",
                "VFD",
                "SINAMICS G120C",
                "G120C",
                "sg120c",
            ),
            (
                "SIEMENS_S7_1200_V46",
                "s7_1200.pdf",
                "Siemens",
                "PLC",
                "SIMATIC S7-1200 V4.6",
                "CPU 1211C..1217C",
                "s7",
            ),
            (
                "SIEMENS_SIRIUS_3RW44",
                "3rw44.pdf",
                "Siemens",
                "Softstarter",
                "SIRIUS 3RW44",
                "3RW4422..3RW4466",
                "3rw",
            ),
            (
                "SKF_BEARING_MOTOR_HANDBOOK",
                "skf_bearing.pdf",
                "SKF",
                "Bearing",
                "SKF Bearing Handbook for Electric Motors",
                "6200 / 6300 DGBB & NU/N/NJ 200/300 CRB",
                "skf1",
            ),
            (
                "SKF_VIBRATION_CM5003",
                "skf_cm5003.pdf",
                "SKF",
                "Vibration",
                "CM5003",
                "CM5003",
                "qskf",
            ),
            (
                "WAGO_750_8202",
                "wago.pdf",
                "WAGO",
                "PLC",
                "PFC200 Controller 750-8202",
                "750-8202 / 750-820x",
                "w1",
            ),
            (
                "EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET",
                "rx3i.pdf",
                "Emerson",
                "PLC",
                "PACSystems RX3i Rack-Based I/O",
                "IC694 / IC695 I/O Modules",
                "em1",
            ),
            (
                "ABB_SOFTSTARTER_HANDBOOK",
                "abb_ss.pdf",
                "ABB",
                "Softstarter",
                "ABB Softstarter Technical Handbook",
                "PSR / PSE / PSTX / PSTB",
                "abb1",
            ),
            (
                "SMC_VQ_VV_FPG_DOUBLE_CHECK_BLOCK",
                "smc_fpg.pdf",
                "SMC",
                "Pneumatics",
                "VQ / VV-FPG Double Check Block",
                "VQ1000-FPG / VQ2000-FPG",
                "smc1",
            ),
            (
                "ROCKWELL_E3_PLUS_OVERLOAD",
                "e3plus.pdf",
                "Rockwell Automation",
                "Overload Relay",
                "E3 / E3 Plus Solid-State Overload Relay",
                "193/592-EC1, -EC2, -EC3, -EC5",
                "rw1",
            ),
        ],
    )
    rconn.executemany(
        "INSERT INTO rag_chunks (doc_id, filename, pdf_page, chunk_idx, text) VALUES (?, ?, ?, ?, ?)",
        [
            (
                "MITSUBISHI_FR_D700",
                "fr_d700.pdf",
                44,
                0,
                "FR-D700 fault E.OC1; see FR-A800 for higher ratings.",
            ),
            ("DANFOSS_FC302_360KW", "fc302.pdf", 88, 0, "FC 302 360 kW Alarm 14 earth fault."),
            ("TOSHIBA_VF_S15", "vfs15.pdf", 22, 0, "TOSVERT VF-S15 trip code OC1P overcurrent."),
            ("LENZE_I510", "i510.pdf", 31, 0, "Lenze i510 parameter 0x291D motor rated current."),
            ("AUTOMATIONDIRECT_GS20", "gs20.pdf", 645, 0, "GS20 dEb momentary power loss."),
            (
                "SIEMENS_SINAMICS_G120C_LIST",
                "g120c.pdf",
                120,
                0,
                "SINAMICS G120C F07895; see G120X.",
            ),
            (
                "SIEMENS_S7_1200_V46",
                "s7_1200.pdf",
                512,
                0,
                "CPU 1214C onboard 14 DI 10 DO; migration note for S7-1500.",
            ),
            (
                "SIEMENS_SIRIUS_3RW44",
                "3rw44.pdf",
                77,
                0,
                "SIRIUS 3RW4434 rated operational current 113 A at 40 C.",
            ),
            (
                "SKF_BEARING_MOTOR_HANDBOOK",
                "skf_bearing.pdf",
                15,
                0,
                "SKF Explorer 6310 2RSJEM bearing suffix JEM denotes polyurea grease and C3 clearance.",
            ),
            (
                "SKF_BEARING_MOTOR_HANDBOOK",
                "skf_bearing.pdf",
                22,
                0,
                "Deep groove ball bearing 6205 radial internal clearance C3 recommended for motors.",
            ),
            (
                "SKF_VIBRATION_CM5003",
                "skf_cm5003.pdf",
                11,
                0,
                "Quarantined SKF CM5003 sidebands MUST NEVER RETURN.",
            ),
            (
                "WAGO_750_8202",
                "wago.pdf",
                24,
                0,
                "Variant 750-8202/025-002 PFC200 Controller telecontrol.",
            ),
            (
                "WAGO_750_8202",
                "wago.pdf",
                258,
                0,
                "WAGO 750-8202 LED blink sequence Error Code 4 K-Bus failure.",
            ),
            (
                "EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET",
                "rx3i.pdf",
                8,
                0,
                "IC695ALG616 16-channel analog input module 16-bit HART.",
            ),
            (
                "ABB_SOFTSTARTER_HANDBOOK",
                "abb_ss.pdf",
                41,
                0,
                "ABB PSE softstarter series built-in bypass and torque control.",
            ),
            (
                "SMC_VQ_VV_FPG_DOUBLE_CHECK_BLOCK",
                "smc_fpg.pdf",
                4,
                0,
                "SMC VQ2000-FPG-FB operating pressure 0.15 to 0.7 MPa.",
            ),
            (
                "ROCKWELL_E3_PLUS_OVERLOAD",
                "e3plus.pdf",
                19,
                0,
                "E3 Plus 193-EC2 solid-state overload relay trip class 5 to 30.",
            ),
        ],
    )
    rconn.commit()
    rconn.close()
    return pack_db, rag_db


def test_two_tier_policy_tier1_fail_closed_and_tier2_rescue_synthetic(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    pack_db, rag_db = _build_two_tier_mira_dbs(tmp_path)

    for mode in ("parallel", "sequential_fallback"):
        # Tier 1 Hard Fail-Closed: unindexed manufacturer
        r_omni = store.lookup_oem_fault(
            "Fault E-47 communications timeout",
            manufacturer="OmniLogic",
            model="Bridge-X4",
            db_path=pack_db,
            rag_db_path=rag_db,
            retrieval_mode=mode,
            kg_db_path=None,
        )
        assert r_omni["status"] == "not_found"
        assert r_omni["hits"] == []
        assert r_omni["scope_resolution"] == "tier1_manufacturer_not_in_library"
        assert r_omni["identity_status"] == "manufacturer_not_in_library"

        # Tier 1 Hard Fail-Closed: rival drive/PLC series absent from indexed manufacturer
        for mfg, mod, q in (
            ("Mitsubishi Electric", "FR-A800", "fault E.OC1"),
            ("Danfoss", "FC 360", "Alarm 14 earth fault"),
            ("Toshiba", "VF-AS3", "trip code OC1P"),
            ("Lenze", "i550", "parameter 0x291D"),
            ("AutomationDirect", "GS2", "dEb fault"),  # only GS20 exists in synthetic DB
            ("Siemens", "G120", "fault F07895"),  # only G120C exists in synthetic DB
            ("Siemens", "S7-1500", "onboard digital inputs"),
            ("WAGO", "750-9999 PFC800", "Error Code 99"),
            ("SKF", "CM5003", "sidebands"),
        ):
            res = store.lookup_oem_fault(
                q,
                manufacturer=mfg,
                model=mod,
                db_path=pack_db,
                rag_db_path=rag_db,
                retrieval_mode=mode,
                kg_db_path=None,
            )
            assert res["status"] == "not_found", f"Tier 1 breach for {mfg} {mod} ({mode})"
            assert res["hits"] == []
            assert res["scope_resolution"] == "tier1_model_not_in_library"
            assert res["identity_status"] == "model_not_in_library"

        # Tier 1: GS11N-20P2 vs GS11N-20P5 exact catalog isolation preserved
        r_gs11 = store.lookup_oem_spec(
            "GS11N-20P2 rated output current",
            manufacturer="AutomationDirect",
            model="GS11N-20P2",
            db_path=pack_db,
            rag_db_path=rag_db,
            retrieval_mode=mode,
            kg_db_path=None,
        )
        assert r_gs11["status"] == "ok"
        assert all(h["code"] != "GS11N-20P5" for h in r_gs11["hits"])
        assert all(h["code"] != "GS13N-20P2" for h in r_gs11["hits"])

        # Tier 2 Non-VFD SKU Rescue + clean-room external_readonly enforcement
        tier2_pdf_cases = (
            ("SKF", "6310 2RSJEM", "JEM polyurea grease C3", "SKF_BEARING_MOTOR_HANDBOOK"),
            ("SKF", "6205", "radial internal clearance C3", "SKF_BEARING_MOTOR_HANDBOOK"),
            (
                "Emerson",
                "IC695ALG616",
                "analog input resolution HART",
                "EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET",
            ),
            ("Siemens", "CPU 1214C", "onboard 14 DI 10 DO", "SIEMENS_S7_1200_V46"),
            ("Siemens", "3RW4434", "rated operational current 113 A", "SIEMENS_SIRIUS_3RW44"),
            ("SMC", "VQ2000-FPG-FB", "operating pressure MPa", "SMC_VQ_VV_FPG_DOUBLE_CHECK_BLOCK"),
        )
        for mfg, mod, q, exp_doc in tier2_pdf_cases:
            res = store.lookup_oem_spec(
                q,
                manufacturer=mfg,
                model=mod,
                db_path=pack_db,
                rag_db_path=rag_db,
                retrieval_mode=mode,
                kg_db_path=None,
            )
            assert res["status"] == "ok", f"Tier 2 over-rejected {mfg} {mod} ({mode})"
            assert res["scope_resolution"] == "tier2_manufacturer_pdf_verified"
            assert any(h["doc_id"] == exp_doc for h in res["hits"])
            assert all("body" not in h and "verbatim_excerpt" not in h for h in res["hits"])

        # Tier 2 Family Prefix / Bearing Handbook rescue
        for mfg, mod, q, exp_doc in (
            ("SKF", "6219-2Z/C3", "radial internal clearance C3", "SKF_BEARING_MOTOR_HANDBOOK"),
            ("ABB", "PSE105", "built-in bypass torque control", "ABB_SOFTSTARTER_HANDBOOK"),
            (
                "Rockwell Automation",
                "193-EC2PB",
                "overload relay trip class",
                "ROCKWELL_E3_PLUS_OVERLOAD",
            ),
        ):
            res = store.lookup_oem_spec(
                q,
                manufacturer=mfg,
                model=mod,
                db_path=pack_db,
                rag_db_path=rag_db,
                retrieval_mode=mode,
                kg_db_path=None,
            )
            assert res["status"] == "ok", f"Tier 2 family over-rejected {mfg} {mod} ({mode})"
            assert res["scope_resolution"] == "tier2_manufacturer_family_verified"
            assert any(h["doc_id"] == exp_doc for h in res["hits"])

        # WAGO 750-8202/025-002 variant suffix rescues WAGO_750_8202 fault/spec pages
        r_wago = store.lookup_oem_fault(
            "I/O LED Error Code 4 K-Bus",
            manufacturer="WAGO",
            model="750-8202/025-002",
            db_path=pack_db,
            rag_db_path=rag_db,
            retrieval_mode=mode,
            kg_db_path=None,
        )
        assert r_wago["status"] == "ok"
        assert any(h["doc_id"] == "WAGO_750_8202" for h in r_wago["hits"])


@pytest.mark.skipif(
    not (REAL_OEM_V3_DB.is_file() and REAL_RAG_V3_DB.is_file()),
    reason="Real Track 3 corpus_v3 DBs not present",
)
def test_two_tier_policy_real_corpus_v3_mira_integration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")
    # Tier 1 hard fail-closed preserved on real corpus_v3
    for mfg, mod, q, exp_status in (
        ("Mitsubishi Electric", "FR-A800", "fault E.OC1", "model_not_in_library"),
        ("Danfoss", "FC 360", "Alarm 14 earth fault", "model_not_in_library"),
        ("OmniLogic", "Bridge-X4", "Fault E-47", "manufacturer_not_in_library"),
        ("Toshiba", "VF-AS3", "trip code OC1P", "manufacturer_not_in_library"),
        ("Lenze", "i550", "commissioning parameter", "manufacturer_not_in_library"),
        ("Siemens", "S7-1500", "CPU specs", "model_not_in_library"),
        ("WAGO", "750-9999 PFC800", "Error Code 99", "model_not_in_library"),
        ("SKF", "CM5003", "inner-race sidebands", "model_not_in_library"),
        ("Danfoss", "GS20", "dEb fault", "model_not_in_library"),
    ):
        res = store.lookup_oem_fault(
            q,
            manufacturer=mfg,
            model=mod,
            db_path=REAL_OEM_V3_DB,
            rag_db_path=REAL_RAG_V3_DB,
            retrieval_mode="parallel",
            kg_db_path=None,
        )
        assert res["status"] == "not_found", f"Tier 1 breach on real v3: {mfg} {mod}"
        assert res["hits"] == []
        assert res["identity_status"] == exp_status

    # Tier 2 non-VFD SKU rescue on real corpus_v3
    for mfg, mod, q, exp_prefix in (
        ("SKF", "6310 2RSJEM", "JEM GJN bearing suffix", "SKF_BEARING_MOTOR_HANDBOOK"),
        ("SKF", "6205", "deep groove ball bearing radial clearance", "SKF_BEARING_MOTOR_HANDBOOK"),
        ("WAGO", "750-8202/025-002", "LED blink error code 4", "WAGO_750_8202"),
        (
            "Emerson",
            "IC695ALG616",
            "RX3i analog input resolution",
            "EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET",
        ),
        (
            "Emerson",
            "VersaMax Micro 14-64",
            "analog I/O logic memory scan time",
            "EMERSON_VERSAMAX_MICRO_DATASHEET",
        ),
        ("ABB", "PSE105", "softstarter torque control", "ABB_SOFTSTARTER_HANDBOOK"),
        ("SMC", "VQ2000-FPG-FB", "operating pressure range", "SMC_VQ1000_2000_DOUBLE_CHECK_BLOCK"),
        (
            "SMC",
            "VQ1000",
            "double check block solenoid valve",
            "SMC_VQ1000_2000_DOUBLE_CHECK_BLOCK",
        ),
        ("CAT Pumps", "5CP6120", "maximum GPM pressure", "CAT_PUMPS_5CP6120_G"),
        ("CAT Pumps", "3535", "plunger pump seal kit", "CAT_PUMPS_35FR2SVC"),
        ("Beckhoff", "EL6021", "RS485 termination serial interface", "BECKHOFF_EL600X_EL602X"),
        ("Siemens", "CPU 1214C", "onboard digital inputs outputs", "SIEMENS_S7_1200"),
        ("Siemens", "3RW4434", "SIRIUS soft starter rated current", "SIEMENS_SIRIUS_3RW44"),
        (
            "Rockwell Automation",
            "193-EC2PB",
            "E3 Plus overload relay trip class",
            "ROCKWELL_E3_PLUS_OVERLOAD",
        ),
        ("Rockwell Automation", "150-S85NBD", "SMC-50 soft starter", "ROCKWELL"),
    ):
        res = store.lookup_oem_spec(
            q,
            manufacturer=mfg,
            model=mod,
            db_path=REAL_OEM_V3_DB,
            rag_db_path=REAL_RAG_V3_DB,
            retrieval_mode="parallel",
            kg_db_path=None,
            limit=5,
        )
        assert res["status"] == "ok", f"Over-rejected on real v3: {mfg} {mod}"
        assert res["hits"]
        assert all(not iso.is_quarantined_doc(h["doc_id"]) for h in res["hits"])
        assert all("body" not in h and "verbatim_excerpt" not in h for h in res["hits"])
        assert any(h["doc_id"].startswith(exp_prefix) for h in res["hits"]), (
            f"Expected {exp_prefix}* for {mfg} {mod}, got {[h['doc_id'] for h in res['hits']]}"
        )
