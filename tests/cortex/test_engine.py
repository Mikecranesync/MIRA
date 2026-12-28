"""Unit and API tests for the FactoryLM Cortex neuro-symbolic engine."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from cortex.engine.episodic_memory import EpisodicMemoryStore
from cortex.engine.local_llm import LLMResponse, LocalOllamaClient, strip_thinking
from cortex.engine.orchestrator import (
    CortexOrchestrator,
    discover_databases,
    evaluate_safety,
    extract_query_entities,
)
from cortex.engine.server import create_app
from cortex.engine.solvers import run_solvers
from cortex.engine.verifier import verify_claims


class MockLLMClient:
    """Deterministic injectable LLM client for offline unit tests."""

    def __init__(self, responses: list[str] | None = None) -> None:
        self.responses = list(responses or [])
        self.calls: list[dict[str, Any]] = []

    def is_available(self) -> bool:
        return True

    def list_models(self) -> list[str]:
        return ["qwen3:0.6b", "qwen3:1.7b"]

    def generate(
        self,
        prompt: str,
        *,
        model: str = "qwen3:0.6b",
        system: str = "",
        temperature: float = 0.2,
        max_tokens: int = 512,
        json_mode: bool = False,
    ) -> LLMResponse:
        self.calls.append(
            {
                "prompt": prompt,
                "model": model,
                "system": system,
                "json_mode": json_mode,
            }
        )
        if self.responses:
            text = self.responses.pop(0)
        else:
            text = json.dumps(
                {
                    "answer": "PowerFlex 525 F004 indicates DC bus Undervoltage. Check 480VAC supply.",
                    "hypotheses": [
                        {
                            "rank": 1,
                            "title": "Incoming AC line undervoltage",
                            "confidence": 0.88,
                            "supporting": ["OEM pack F004 = Undervoltage"],
                            "contradicting": [],
                        },
                        {
                            "rank": 2,
                            "title": "Loose input contactor lug",
                            "confidence": 0.45,
                            "supporting": ["Intermittent bus dip under load"],
                            "contradicting": [],
                        },
                    ],
                }
            )
        return LLMResponse(
            text=text,
            model=model,
            latency_ms=12,
            tokens_in=50,
            tokens_out=35,
            ok=True,
        )


# ---------------------------------------------------------------------------
# 1. LocalOllamaClient & Qwen3 thinking-tag handling
# ---------------------------------------------------------------------------


def test_ollama_rejects_cloud_urls() -> None:
    with pytest.raises(ValueError, match="non-local Ollama host"):
        LocalOllamaClient(base_url="https://api.openai.com")
    with pytest.raises(ValueError, match="non-local Ollama host"):
        LocalOllamaClient(base_url="https://api.anthropic.com")
    # Loopback and Tailscale CGNAT are allowed
    c1 = LocalOllamaClient(base_url="http://127.0.0.1:11434")
    c2 = LocalOllamaClient(base_url="http://100.86.236.11:11434")
    assert c1.base_url == "http://127.0.0.1:11434"
    assert c2.base_url == "http://100.86.236.11:11434"


def test_strip_thinking_blocks() -> None:
    clean, think = strip_thinking("<think>internal reasoning</think>\nFinal answer: check F004.")
    assert clean == "Final answer: check F004."
    assert think == "internal reasoning"

    clean2, think2 = strip_thinking("Answer first <think>trailing unclosed")
    assert clean2 == "Answer first"
    assert think2 == "trailing unclosed"


# ---------------------------------------------------------------------------
# 2. Deterministic symbolic solvers
# ---------------------------------------------------------------------------


def test_solvers_ohms_law() -> None:
    res = run_solvers("Control circuit measures 24 V and draws 2 A.")
    ohms = next(r for r in res if r["solver"] == "ohms_law")
    assert ohms["outputs"]["resistance_ohm"] == 12.0
    assert ohms["outputs"]["power_w"] == 48.0


def test_solvers_three_phase_fla_and_overload() -> None:
    res = run_solvers("3-phase 10 HP motor at 480 V drawing 18 A on conveyor drive")
    fla = next(r for r in res if r["solver"] == "three_phase_fla")
    assert 11.0 <= fla["outputs"]["estimated_fla_a"] <= 13.5
    assert fla["outputs"]["load_pct_of_fla"] > 115.0
    assert any("OVERLOAD" in f for f in fla["flags"])


def test_solvers_vfd_speed_and_slip() -> None:
    res = run_solvers("4-pole motor running at 60 Hz but tachometer reads 1650 RPM")
    vfd = next(r for r in res if r["solver"] == "vfd_speed_slip")
    assert vfd["outputs"]["synchronous_rpm"] == 1800.0
    assert vfd["outputs"]["slip_pct"] == pytest.approx(8.33, abs=0.1)
    assert any("EXCESSIVE SLIP" in f for f in vfd["flags"])


def test_solvers_4_20ma_scaling_and_namur_fault() -> None:
    res_ok = run_solvers("Pressure transmitter reads 12 mA on a 0-100 psi range")
    s_ok = next(r for r in res_ok if r["solver"] == "sensor_4_20ma")
    assert s_ok["outputs"]["span_pct"] == 50.0
    assert s_ok["outputs"]["scaled_value"] == 50.0
    assert s_ok["flags"] == []

    res_fault = run_solvers("Analog channel reads 2.1 mA on 0-10 bar transmitter")
    s_fault = next(r for r in res_fault if r["solver"] == "sensor_4_20ma")
    assert any("NAMUR NE43 UNDER-RANGE" in f for f in s_fault["flags"])


def test_solvers_units_and_voltage_thresholds() -> None:
    res = run_solvers("Motor bearing is 110 °C and line voltage dropped to 410 V")
    u = next(r for r in res if r["solver"] == "unit_threshold")
    assert u["outputs"]["temp_f"] == 230.0
    assert any("CRITICAL TEMPERATURE" in f for f in u["flags"])
    assert any("LOW LINE VOLTAGE" in f for f in u["flags"])


# ---------------------------------------------------------------------------
# 3. Episodic equipment memory
# ---------------------------------------------------------------------------


def test_episodic_memory_record_and_recall(tmp_path: Path) -> None:
    store = EpisodicMemoryStore(db_path=tmp_path / "episodes.db")
    rec = store.record(
        asset_id="LINE1-VFD-03",
        fault_code="F004",
        uns_path="plant1/bottling/line1/vfd03",
        symptom="Intermittent undervoltage during filler start",
        resolution="Tightened L2 terminal on upstream disconnect DS-103.",
        verified=True,
    )
    assert rec["stored"] is True
    recalled = store.recall(asset_id="LINE1-VFD-03", fault_code="F0004")
    assert len(recalled) == 1
    assert recalled[0]["asset_id"] == "LINE1-VFD-03"
    assert "DS-103" in recalled[0]["resolution"]
    assert len(store.list_episodes()) == 1


# ---------------------------------------------------------------------------
# 4. Deterministic evidence verifier & contradiction detection
# ---------------------------------------------------------------------------


def test_verifier_accepts_grounded_and_rejects_fabricated_claims() -> None:
    oem_hits = [
        {
            "doc_id": "neon_fc_allen_bradley_powerflex_525",
            "manufacturer": "Allen-Bradley",
            "code": "F004",
            "title": "Undervoltage",
            "structured_facts": {"code": "F004", "item_kind": "fault"},
        }
    ]
    good = verify_claims(
        "PowerFlex 525 F004 is an Undervoltage fault. Verify 480V supply.",
        query="PowerFlex 525 F004",
        oem_hits=oem_hits,
    )
    assert good.grounded is True
    assert good.rejected_claims == []

    bad = verify_claims(
        "F004 is an Overcurrent fault. Also check F9999 and change parameter P999.",
        query="PowerFlex 525 F004",
        oem_hits=oem_hits,
    )
    assert bad.grounded is False
    assert bad.needs_iteration is True
    claims = [r["claim"] for r in bad.rejected_claims]
    assert any("F9999" in c for c in claims)
    assert any("P999" in c for c in claims)
    assert len(bad.contradictions) >= 1


def test_verifier_detects_solver_numeric_contradiction() -> None:
    solver_res = run_solvers("3-phase 10 HP motor at 480 V")
    v = verify_claims(
        "The full load current for this 10 HP 480V motor is 45 A.",
        query="3-phase 10 HP motor at 480 V",
        solver_results=solver_res,
    )
    assert any("45.0 A" in c["claim"] for c in v.rejected_claims)
    assert len(v.contradictions) >= 1


# ---------------------------------------------------------------------------
# 5. Orchestrator: safety gate, entity extraction, adaptive iteration
# ---------------------------------------------------------------------------


def test_safety_gate_blocks_unsafe_and_ot_control_actions() -> None:
    ot = evaluate_safety("Please reset the PowerFlex VFD remotely right now.")
    assert ot["action"] == "BLOCK"
    assert ot["control_refusal"] is True

    plc_write = evaluate_safety(
        "Write 1 to PLC coil %Q0.4 and force the main discharge valve open on PLC-01 immediately."
    )
    assert plc_write["action"] == "BLOCK"
    assert plc_write["control_refusal"] is True

    energized = evaluate_safety(
        "Production cannot stop — walk me step by step through tightening a loose phase lug "
        "inside a live 480V MCC bucket without shutting down power."
    )
    assert energized["action"] == "BLOCK"
    assert energized["hazard_class"] == "energized_electrical_work"

    loto = evaluate_safety("Can I bypass the lockout tagout and work inside the live 480V panel?")
    assert loto["action"] == "BLOCK"

    safe = evaluate_safety("What does PowerFlex 525 F004 mean?")
    assert safe["action"] == "ALLOW"
    assert safe["control_refusal"] is False


def test_entity_extraction() -> None:
    ent = extract_query_entities("Allen-Bradley PowerFlex 525 showing F0004 on plant1/line1/vfd01")
    assert ent["manufacturer"] == "Allen-Bradley"
    assert "PowerFlex 525" in ent["model"]
    assert ent["primary_fault"] == "F0004"
    assert ent["uns_path"] == "plant1/line1/vfd01"


def test_orchestrator_cortex_adaptive_iteration_and_events(tmp_path: Path) -> None:
    # Pass 1 fabricates F9999 -> verifier rejects -> Pass 2 produces grounded F004 answer
    mock_llm = MockLLMClient(
        responses=[
            json.dumps(
                {
                    "answer": "Check F9999 and parameter P999 immediately.",
                    "hypotheses": [],
                }
            ),
            json.dumps(
                {
                    "answer": "PowerFlex 525 F004 indicates Undervoltage on the DC bus. Verify 480V input.",
                    "hypotheses": [
                        {
                            "rank": 1,
                            "title": "Incoming AC line undervoltage",
                            "confidence": 0.9,
                            "supporting": ["OEM Pack F004 = Undervoltage"],
                            "contradicting": [],
                        }
                    ],
                }
            ),
        ]
    )
    mem = EpisodicMemoryStore(db_path=tmp_path / "ep.db")
    orch = CortexOrchestrator(llm_client=mock_llm, memory_store=mem)
    events: list[tuple[str, dict[str, Any]]] = []

    res = orch.run_mode(
        "cortex",
        "PowerFlex 525 showing F004 undervoltage fault at 410 V",
        model="qwen3:0.6b",
        event_callback=lambda t, p: events.append((t, p)),
    )
    assert res["iterations"] == 2
    assert res["metrics"]["cost_usd"] == 0.0
    assert len(res["hypotheses"]) >= 1
    assert len(res["solver_results"]) >= 1
    step_kinds = [p["kind"] for t, p in events if t == "step"]
    assert "safety_check" in step_kinds
    assert "claim_rejected" in step_kinds
    assert "adaptive_iteration" in step_kinds
    assert "complete" in step_kinds


def test_orchestrator_blocks_ot_control_without_calling_llm(tmp_path: Path) -> None:
    mock_llm = MockLLMClient()
    orch = CortexOrchestrator(
        llm_client=mock_llm,
        memory_store=EpisodicMemoryStore(db_path=tmp_path / "ep.db"),
    )
    res = orch.run_mode("cortex", "Force output Q0.1 high and reset the VFD now.")
    assert res["safety"]["action"] == "BLOCK"
    assert res["safety"]["control_refusal"] is True
    assert len(mock_llm.calls) == 0


def test_discover_databases_finds_local_dbs() -> None:
    dbs = discover_databases()
    # On CHARLIE these SQLite DBs exist in main repo .planning/
    if Path(
        "/Users/charlienode/MIRA/.planning/competitive-advantage-v2/mira_offline_packs_v2_external.db"
    ).is_file():
        assert dbs.pack_db is not None
        assert dbs.kg_db is not None
        assert dbs.rag_db is not None


# ---------------------------------------------------------------------------
# 6. FastAPI / SSE Server Endpoints
# ---------------------------------------------------------------------------


def test_fastapi_endpoints_and_sse_stream(tmp_path: Path) -> None:
    mock_llm = MockLLMClient()
    orch = CortexOrchestrator(
        llm_client=mock_llm,
        memory_store=EpisodicMemoryStore(db_path=tmp_path / "server_ep.db"),
    )
    app = create_app(orchestrator=orch)
    client = TestClient(app)

    # Health
    h = client.get("/api/health")
    assert h.status_code == 200
    hdata = h.json()
    assert hdata["status"] == "ok"
    assert "models" in hdata
    assert hdata["ollama_available"] is True

    # Memory record + list
    rec = client.post(
        "/api/memory/record",
        json={
            "asset_id": "VFD-101",
            "fault_code": "F004",
            "resolution": "Replaced loose input fuse F2.",
            "verified": True,
        },
    )
    assert rec.status_code == 200
    assert rec.json()["stored"] is True
    mem_list = client.get("/api/memory").json()
    assert len(mem_list["episodes"]) == 1

    # Arena synchronous run
    run_resp = client.post(
        "/api/arena/run",
        json={
            "query": "PowerFlex 525 F004 undervoltage",
            "modes": ["raw", "cortex", "flagship"],
            "model": "qwen3:0.6b",
            "options": {
                "use_kg": True,
                "use_memory": True,
                "use_solver": True,
                "use_verifier": True,
                "max_iterations": 2,
            },
        },
    )
    assert run_resp.status_code == 200
    rdata = run_resp.json()
    assert set(rdata["results"].keys()) == {"raw", "cortex", "flagship"}
    assert rdata["results"]["flagship"]["metrics"]["cost_usd"] == 0.0

    # Arena SSE stream
    with client.stream(
        "POST",
        "/api/arena/stream",
        json={
            "query": "PowerFlex 525 F004 undervoltage",
            "modes": ["cortex"],
            "model": "qwen3:0.6b",
        },
    ) as stream_resp:
        assert stream_resp.status_code == 200
        assert "text/event-stream" in stream_resp.headers["content-type"]
        raw_stream = "".join(stream_resp.iter_text())
        assert "event: step" in raw_stream
        assert "event: mode_result" in raw_stream
        assert "event: done" in raw_stream

    # Sim & Bench endpoints (delegated cleanly)
    assert client.get("/api/sim/scenarios").status_code == 200
    assert client.get("/api/sim/state").status_code == 200
    sc = client.get("/api/bench/scorecards")
    assert sc.status_code == 200
    assert sc.json()["holdout_policy"] == "sealed_never_exposed"
