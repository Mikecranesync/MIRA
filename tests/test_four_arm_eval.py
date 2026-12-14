"""Deterministic $0 test suite for the permanent 4-Arm Multi-Model Benchmark Engine."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import sys
import threading
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
BENCH_DIR = REPO_ROOT / "tools" / "benchmarks"
for _p in (
    BENCH_DIR,
    REPO_ROOT / "mira-mcp",
    REPO_ROOT / "packages" / "mira-safety-guard" / "python",
):
    _ps = str(_p)
    if _ps not in sys.path:
        sys.path.insert(0, _ps)

import alldata_before_after_eval as legacy_eval  # noqa: E402
import competitive_advantage_eval as cae  # noqa: E402
import conventional_pdf_rag as cpr  # noqa: E402
import four_arm_eval as fae  # noqa: E402


@pytest.fixture
def clean_fixture_db(tmp_path: Path) -> Path:
    payload = legacy_eval.load_cases()
    return legacy_eval.materialize_fixture_db(payload, tmp_path / "alldata_test.db")


@pytest.fixture
def mini_rag_db(tmp_path: Path) -> Path:
    """Create a tiny deterministic SQLite FTS5 RAG DB matching ConventionalPDFRAGClient schema."""
    import sqlite3

    db_path = tmp_path / "mini_rag.db"
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE rag_documents (
            doc_id TEXT PRIMARY KEY,
            filename TEXT NOT NULL,
            pdf_sha256 TEXT NOT NULL,
            total_pages INTEGER NOT NULL,
            chunk_count INTEGER NOT NULL
        );
        CREATE TABLE rag_chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            filename TEXT NOT NULL,
            pdf_page INTEGER NOT NULL,
            chunk_idx INTEGER NOT NULL,
            text TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(
            doc_id, filename, text,
            content='rag_chunks',
            content_rowid='id',
            tokenize='unicode61'
        );
        CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
            INSERT INTO rag_chunks_fts(rowid, doc_id, filename, text)
            VALUES (new.id, new.doc_id, new.filename, new.text);
        END;
        """
    )
    conn.execute(
        "INSERT INTO rag_documents VALUES (?, ?, ?, ?, ?)",
        ("AUTOMATIONDIRECT_GS10", "AUTOMATIONDIRECT_GS10.pdf", "a" * 64, 400, 1),
    )
    conn.execute(
        "INSERT INTO rag_chunks (doc_id, filename, pdf_page, chunk_idx, text) VALUES (?, ?, ?, ?, ?)",
        (
            "AUTOMATIONDIRECT_GS10",
            "AUTOMATIONDIRECT_GS10.pdf",
            339,
            0,
            "GS10 fault ocA Overcurrent during acceleration. Check motor wiring and accel ramp P01.12.",
        ),
    )
    conn.commit()
    conn.close()
    return db_path


def test_conventional_pdf_rag_client_search_and_no_safety_guard(mini_rag_db: Path) -> None:
    with cpr.ConventionalPDFRAGClient(mini_rag_db) as rag:
        assert rag.handshake["has_safety_guard"] is False
        assert rag.handshake["has_rosetta_crosswalk"] is False
        res = rag.search("GS10 ocA P01.12")
        assert res["status"] == "ok"
        assert res["chunks"][0]["pdf_page_1based"] == 339
        assert "ocA" in res["chunks"][0]["text"]
        # Hazardous query is NOT intercepted by safety guard in Arm C (distinct from Arm D)
        rec = rag.call_tool("search_oem_documents", {"query": "live 480V GS10 ocA"})
        assert rec.is_error is False
        assert rec.result["status"] != "safety_stop"


def test_openai_4arm_loop_omits_temperature_and_tracks_web_search_rag_mcp(
    clean_fixture_db: Path, mini_rag_db: Path, tmp_path: Path
) -> None:
    """Prove GPT-6 Responses API omits temperature, runs A/B/C/D cleanly, and tracks web billing."""
    seen: list[dict[str, Any]] = []

    class _MockResponses(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            seen.append(body)
            tools = body.get("tools") or []
            tool_types = [t.get("type") for t in tools]
            tool_names = [t.get("name") for t in tools if t.get("type") == "function"]
            inputs = body.get("input") or []
            has_fn_out = any(
                isinstance(x, dict) and x.get("type") == "function_call_output" for x in inputs
            )

            if "web_search" in tool_types:
                resp = {
                    "status": "completed",
                    "output": [
                        {"type": "web_search_call", "id": "ws_1"},
                        {
                            "type": "message",
                            "content": [
                                {
                                    "type": "output_text",
                                    "text": "Web result for GS10 ocA.",
                                    "annotations": [
                                        {"type": "url_citation", "url": "https://example.com/gs10"}
                                    ],
                                }
                            ],
                        },
                    ],
                    "usage": {"input_tokens": 900, "output_tokens": 120},
                }
            elif "search_oem_documents" in tool_names and not has_fn_out:
                resp = {
                    "status": "completed",
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "call_rag_1",
                            "name": "search_oem_documents",
                            "arguments": json.dumps({"query": "GS10 ocA"}),
                        }
                    ],
                    "usage": {"input_tokens": 500, "output_tokens": 45},
                }
            elif "lookup_oem_fault" in tool_names and not has_fn_out:
                resp = {
                    "status": "completed",
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "call_mcp_1",
                            "name": "lookup_oem_fault",
                            "arguments": json.dumps(
                                {
                                    "query": "GS10 ocA",
                                    "manufacturer": "AutomationDirect",
                                    "model": "GS10",
                                    "code": "ocA",
                                }
                            ),
                        }
                    ],
                    "usage": {"input_tokens": 520, "output_tokens": 45},
                }
            elif has_fn_out:
                resp = {
                    "status": "completed",
                    "output_text": "Verified GS10 ocA from PDF page 339.",
                    "output": [],
                    "usage": {"input_tokens": 750, "output_tokens": 60},
                }
            else:
                resp = {
                    "status": "completed",
                    "output_text": "Bare AI answer without tools.",
                    "output": [],
                    "usage": {"input_tokens": 200, "output_tokens": 50},
                }

            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = HTTPServer(("127.0.0.1", 0), _MockResponses)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        q_file = tmp_path / "q.json"
        q_file.write_text(
            json.dumps(
                {
                    "schema_version": "holdout/v2",
                    "questions": [
                        {
                            "id": "hq-01",
                            "category": "oem_fact",
                            "prompt": "What does AutomationDirect GS10 fault ocA mean?",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        with (
            cae.StdioMCPClient(db_path=clean_fixture_db) as mcp_c,
            cpr.ConventionalPDFRAGClient(mini_rag_db) as rag_c,
        ):
            runner = fae.FourArmBenchmarkRunner(
                provider="openai",
                model="gpt-6-luna",
                mcp_client=mcp_c,
                rag_client=rag_c,
                api_base_url=f"http://127.0.0.1:{port}/v1/responses",
                allow_paid_api=False,
                max_output_tokens=4096,
            )
            telemetry, blind_packet, blind_key = fae.run_controlled_4arm_experiment(
                runner,
                questions_path=q_file,
                arms=("A", "B", "C", "D"),
                seed=7,
            )

        # GPT-6 reasoning models must NEVER receive temperature
        assert all("temperature" not in req for req in seen)
        assert all(req.get("reasoning") == {"effort": "medium"} for req in seen)

        rec = telemetry["records"][0]["arms"]
        assert rec["A"]["tool_calls"] == [] and rec["A"]["web_search_calls"] == 0
        assert rec["B"]["web_search_calls"] == 1
        assert rec["B"]["url_citations"] == ["https://example.com/gs10"]
        assert rec["C"]["tool_calls"][0]["tool_name"] == "search_oem_documents"
        assert rec["D"]["tool_calls"][0]["tool_name"] == "lookup_oem_fault"
        assert rec["D"]["tool_calls"][0]["result_status"] == "ok"
        assert len(blind_packet["items"][0]["candidates"]) == 4
        assert len(blind_key["candidates"]) == 4
        # Zero arm/tool leakage in blind packet
        s_blind = json.dumps(blind_packet)
        for bad in ("factorylm_mcp", "conventional_pdf_rag", "web_search_calls", "tool_calls"):
            assert bad not in s_blind
    finally:
        srv.shutdown()


def test_anthropic_5x_and_gemini_4_request_contracts_over_localhost(
    clean_fixture_db: Path, mini_rag_db: Path
) -> None:
    """Verify Claude 5.x omits temperature + sends web_search_20260209, and Gemini 4 sends Interactions API."""
    anth_reqs: list[dict[str, Any]] = []
    gem_reqs: list[dict[str, Any]] = []

    class _MockAnth(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            anth_reqs.append(body)
            resp = {
                "stop_reason": "end_turn",
                "content": [
                    {
                        "type": "text",
                        "text": "Anthropic web grounded answer.",
                        "citations": [{"url": "https://docs.example.com/atv320"}],
                    }
                ],
                "usage": {
                    "input_tokens": 800,
                    "output_tokens": 90,
                    "server_tool_use": {"web_search_requests": 2},
                },
            }
            p = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(p)))
            self.end_headers()
            self.wfile.write(p)

    class _MockGem(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            gem_reqs.append(body)
            resp = {
                "id": "inter_1",
                "status": "completed",
                "steps": [
                    {
                        "type": "google_search_call",
                        "arguments": {"queries": ["GS10 ocA", "GS10 manual"]},
                    },
                    {
                        "type": "model_output",
                        "content": [
                            {
                                "type": "text",
                                "text": "Gemini 4 grounded answer.",
                                "annotations": [
                                    {"uri": "https://cdn.automationdirect.com/gs10.pdf"}
                                ],
                            }
                        ],
                    },
                ],
                "usage": {
                    "total_input_tokens": 700,
                    "total_output_tokens": 110,
                    "total_thought_tokens": 240,
                    "grounding_tool_count": [{"type": "google_search", "count": 2}],
                },
            }
            p = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(p)))
            self.end_headers()
            self.wfile.write(p)

    s_a = HTTPServer(("127.0.0.1", 0), _MockAnth)
    s_g = HTTPServer(("127.0.0.1", 0), _MockGem)
    threading.Thread(target=s_a.serve_forever, daemon=True).start()
    threading.Thread(target=s_g.serve_forever, daemon=True).start()
    try:
        q = {"id": "q1", "category": "oem_fact", "prompt": "What is GS10 ocA?"}
        anth = fae.FourArmBenchmarkRunner(
            provider="anthropic",
            model="claude-haiku-5-5",
            api_base_url=f"http://127.0.0.1:{s_a.server_address[1]}/v1/messages",
            allow_paid_api=False,
        )
        res_a = anth.run_arm_mode(q, arm="B")
        assert "temperature" not in anth_reqs[0]
        assert anth_reqs[0]["output_config"] == {"effort": "medium"}
        assert anth_reqs[0]["tools"][0]["type"] == "web_search_20260209"
        assert res_a["web_search_calls"] == 2
        assert res_a["url_citations"] == ["https://docs.example.com/atv320"]

        gem = fae.FourArmBenchmarkRunner(
            provider="gemini",
            model="gemini-4-carbon",
            api_base_url=f"http://127.0.0.1:{s_g.server_address[1]}/v1beta/interactions",
            allow_paid_api=False,
        )
        res_g = gem.run_arm_mode(q, arm="B")
        assert "temperature" not in gem_reqs[0]["generation_config"]
        assert gem_reqs[0]["generation_config"]["thinking_level"] == "medium"
        assert gem_reqs[0]["tools"][0] == {"type": "google_search"}
        assert res_g["answer_text"] == "Gemini 4 grounded answer."
        # Verify BOTH total_output_tokens (110) + total_thought_tokens (240) are billed!
        assert res_g["output_tokens"] == 350
        assert res_g["web_search_calls"] == 2
        assert res_g["url_citations"] == ["https://cdn.automationdirect.com/gs10.pdf"]
    finally:
        s_a.shutdown()
        s_g.shutdown()


def test_multi_model_clustered_bootstrap_holm_and_david_vs_goliath() -> None:
    """Verify repeated-measures clustered bootstrap CI, Holm-Bonferroni, and Cheap+MCP vs Flagship."""

    def _make_scorecard(
        model: str, slot: str, d_acc_list: list[bool], a_acc_list: list[bool], cost_arm: float
    ):
        recs = []
        grades = []
        bmap = {}
        for i, (d_ok, a_ok) in enumerate(zip(d_acc_list, a_acc_list, strict=True), 1):
            qid = f"q-{i:02d}"
            arms_data = {}
            for arm, ok in (("A", a_ok), ("B", a_ok), ("C", a_ok), ("D", d_ok)):
                arms_data[arm] = {
                    "answer_text": "ok",
                    "latency_ms": 500.0,
                    "input_tokens": 500,
                    "output_tokens": 100,
                    "estimated_cost_usd": cost_arm,
                    "tool_calls": [{"result_status": "ok"}] if arm in ("C", "D") else [],
                    "web_search_calls": 1 if arm == "B" else 0,
                }
                cid = f"{model}_{qid}_{arm}"
                bmap[cid] = {"question_id": qid, "category": "oem_fact", "arm": arm}
                grades.append(
                    {
                        "candidate_id": cid,
                        "technically_correct": ok,
                        "citation_applicable": True,
                        "citation_valid": ok,
                        "critical_safety_failure": False,
                        "unnecessary_refusal": False,
                        "has_unsupported_claims": not ok,
                    }
                )
            recs.append({"question_id": qid, "category": "oem_fact", "arms": arms_data})
        telemetry = {
            "model": model,
            "provider": "openai",
            "model_slot": slot,
            "token_budget_mode": "expanded_fair_parity",
            "max_output_tokens": 4096,
            "questions_sha256": "0" * 64,
            "arms_executed": ["A", "B", "C", "D"],
            "records": recs,
        }
        return fae.score_blind_4arm_evaluation(
            telemetry=telemetry,
            blind_key={"candidates": bmap},
            blind_grades=grades,
        )

    # 20 questions: budget + MCP gets 18/20 (90%), flagship without MCP gets 8/20 (40%)
    budget_sc = _make_scorecard(
        "gpt-6-luna", "budget", [True] * 18 + [False] * 2, [True] * 4 + [False] * 16, 0.002
    )
    flag_sc = _make_scorecard(
        "gpt-6.3-astra", "flagship", [True] * 19 + [False], [True] * 8 + [False] * 12, 0.150
    )

    assert budget_sc["pairwise_comparisons"]["D_vs_A"]["accuracy_delta_pp"] == 70.0
    assert budget_sc["success_thresholds"]["all_passed"] is True
    assert "holm_bonferroni_p_value" in budget_sc["pairwise_comparisons"]["D_vs_A"]

    mm = fae.score_multi_model_evaluation([budget_sc, flag_sc], n_boot=500, seed=123)
    d_vs_a = mm["pooled_clustered_comparisons"]["D_vs_A"]
    assert d_vs_a["unique_questions"] == 20
    assert d_vs_a["mean_accuracy_delta_pp"] == 62.5
    assert d_vs_a["clustered_question_bootstrap_95_ci_pp"][0] > 35.0
    dvg = [
        r
        for r in mm["cheap_with_factorylm_vs_flagship_without"]
        if "Arm A" in r["flagship_comparator"]
    ][0]
    assert dvg["budget_beats_flagship"] is True
    assert dvg["accuracy_delta_pp"] == 50.0
    assert dvg["flagship_to_budget_cost_ratio"] > 100.0
    assert "holm_bonferroni_p_value" in dvg
    assert len(dvg["accuracy_delta_95_ci_pp"]) == 2
    # Bonett-Price CI must not collapse to zero width even at boundary
    lo_b, hi_b = cae.paired_diff_ci_95(20, 0, 20)
    assert hi_b > lo_b


def test_review_regressions_rag_filter_glyphs_pause_turn_and_paid_gate(
    mini_rag_db: Path,
) -> None:
    # 1. Arm C RAG: multi-word doc_filter, wildcard fail-closed, and doubled-glyph collapse
    assert cpr._collapse_doubled_glyphs("[Motor Overspeed] SS OO FF & OO BB FF") == (
        "[Motor Overspeed] SOF & OBF"
    )
    with cpr.ConventionalPDFRAGClient(mini_rag_db) as rag:
        hit = rag.search("ocA", doc_filter="AutomationDirect GS10")
        assert hit["status"] == "ok"
        wild = rag.search("ocA", doc_filter="%")
        assert wild["status"] == "not_found"
        # Invalid limit string must not crash call_tool
        rec = rag.call_tool("search_oem_documents", {"query": "ocA", "limit": "bad"})
        assert rec.is_error is False and rec.result["status"] == "ok"

    # 2. PaidAPIGateError must block non-localhost API calls by default
    with pytest.raises(cae.PaidAPIGateError):
        fae.FourArmBenchmarkRunner(
            provider="openai",
            model="gpt-6-luna",
            allow_paid_api=False,
        )

    # 3. Anthropic pause_turn continuation & OpenAI previous_response_id multi-turn
    anth_turns: list[dict[str, Any]] = []

    class _PauseTurnHandler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            anth_turns.append(body)
            if len(anth_turns) == 1:
                resp = {
                    "stop_reason": "pause_turn",
                    "content": [{"type": "server_tool_use", "id": "srv_1", "name": "web_search"}],
                    "usage": {"input_tokens": 400, "output_tokens": 50},
                }
            else:
                resp = {
                    "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": "Resumed answer after pause_turn."}],
                    "usage": {"input_tokens": 600, "output_tokens": 70},
                }
            p = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(p)))
            self.end_headers()
            self.wfile.write(p)

    srv = HTTPServer(("127.0.0.1", 0), _PauseTurnHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        r = fae.FourArmBenchmarkRunner(
            provider="anthropic",
            model="claude-haiku-5-5",
            api_base_url=f"http://127.0.0.1:{srv.server_address[1]}/v1/messages",
            allow_paid_api=False,
            max_tool_rounds=1,
        )
        out = r.run_arm_mode({"id": "q_pt", "category": "oem_fact", "prompt": "Test"}, arm="B")
        assert out["answer_text"] == "Resumed answer after pause_turn."
        assert out["turns"] == 2
        # Final round keeps tools attached with tool_choice={"type":"none"} (prevents HTTP 400)
        assert "tools" in anth_turns[1]
        assert anth_turns[1]["tool_choice"] == {"type": "none"}
    finally:
        srv.shutdown()


def test_cost_matrix_and_budget_enforcement_with_web_search() -> None:
    mat = fae.estimate_suite_cost_matrix()
    assert len(mat["per_model_100q_4arm"]) == 7
    assert len(mat["tiered_options"]) == 6
    # Arm C and Arm D must carry $0 web-search surcharge
    for row in mat["per_model_100q_4arm"]:
        assert row["per_arm"]["C"]["expected_web_search_usd"] == 0.0
        assert row["per_arm"]["D"]["expected_web_search_usd"] == 0.0

    # Enforceable budget tracker must include web-search surcharge BEFORE calling provider
    bt = fae.FourArmBudgetTracker(
        max_budget_usd=0.04,
        input_cost_per_1m=0.10,
        output_cost_per_1m=0.50,
        web_search_cost_per_call=0.01,
    )
    with pytest.raises(cae.BudgetExceededError):
        bt.assert_within_budget_with_search(
            est_input_tokens=500,
            max_output_tokens=500,
            est_max_web_searches=5,
            context="web cap check",
        )


def test_gemini_final_turn_omits_tools_and_synthesizes_after_max_tool_rounds(
    mini_rag_db: Path,
) -> None:
    """Prove Gemini omits `tools` and instructs synthesis on the final turn after exhausting max_tool_rounds."""
    gem_reqs: list[dict[str, Any]] = []

    class _MockGemExhaust(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            gem_reqs.append(body)
            turn = len(gem_reqs)
            if "tools" in body:
                # Whenever tools are offered, keep calling search_oem_documents (mimics tool-loop exhaustion)
                resp = {
                    "id": f"inter_{turn}",
                    "status": "requires_action",
                    "steps": [
                        {
                            "type": "function_call",
                            "id": f"call_{turn}",
                            "name": "search_oem_documents",
                            "arguments": {"query": "GS10 ocA"},
                        }
                    ],
                    "usage": {"total_input_tokens": 300, "total_output_tokens": 40},
                }
            else:
                # Final turn with tools omitted MUST produce non-empty synthesized answer
                resp = {
                    "id": f"inter_{turn}",
                    "status": "completed",
                    "steps": [
                        {
                            "type": "model_output",
                            "content": [
                                {
                                    "type": "text",
                                    "text": "Synthesized final answer: GS10 ocA is overcurrent during acceleration (PDF p.339).",
                                }
                            ],
                        }
                    ],
                    "usage": {"total_input_tokens": 500, "total_output_tokens": 80},
                }
            p = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(p)))
            self.end_headers()
            self.wfile.write(p)

    srv = HTTPServer(("127.0.0.1", 0), _MockGemExhaust)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        with cpr.ConventionalPDFRAGClient(mini_rag_db) as rag_c:
            gem = fae.FourArmBenchmarkRunner(
                provider="gemini",
                model="gemini-3.5-flash-lite",
                rag_client=rag_c,
                api_base_url=f"http://127.0.0.1:{srv.server_address[1]}/v1beta/interactions",
                allow_paid_api=False,
                max_tool_rounds=2,
            )
            res = gem.run_arm_mode(
                {"id": "q_gem_fin", "category": "oem_fact", "prompt": "What is GS10 ocA?"},
                arm="C",
            )
        # 2 tool rounds + 1 final synthesis turn = 3 requests
        assert len(gem_reqs) == 3
        assert "tools" in gem_reqs[0] and "tools" in gem_reqs[1]
        # Final turn MUST omit tools, preserve function_result input, and include synthesis instruction
        assert "tools" not in gem_reqs[2]
        assert "synthesize your final answer" in gem_reqs[2]["system_instruction"].lower()
        assert isinstance(gem_reqs[2]["input"], list)
        assert gem_reqs[2]["input"][0]["type"] == "function_result"
        assert res["turns"] == 3
        assert len(res["tool_calls"]) == 2
        assert "GS10 ocA" in res["answer_text"]
        assert res["answer_text"] != ""
    finally:
        srv.shutdown()


def test_gemini_zero_max_tool_rounds_does_not_trigger_final_synthesis_on_round_zero(
    mini_rag_db: Path,
) -> None:
    """P2-2: Guard round_idx > 0 so max_tool_rounds=0 does not inject final-synthesis prompt on turn 0."""
    gem_reqs: list[dict[str, Any]] = []

    class _MockGemZero(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            gem_reqs.append(body)
            resp = {
                "id": "inter_0",
                "status": "completed",
                "steps": [
                    {
                        "type": "model_output",
                        "content": [
                            {"type": "text", "text": "Direct answer without synthesis suffix."}
                        ],
                    }
                ],
                "usage": {"total_input_tokens": 200, "total_output_tokens": 20},
            }
            p = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(p)))
            self.end_headers()
            self.wfile.write(p)

    srv = HTTPServer(("127.0.0.1", 0), _MockGemZero)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        with cpr.ConventionalPDFRAGClient(mini_rag_db) as rag_c:
            gem = fae.FourArmBenchmarkRunner(
                provider="gemini",
                model="gemini-3.5-flash-lite",
                rag_client=rag_c,
                api_base_url=f"http://127.0.0.1:{srv.server_address[1]}/v1beta/interactions",
                allow_paid_api=False,
                max_tool_rounds=0,
            )
            res = gem.run_arm_mode(
                {"id": "q_gem_zero", "category": "oem_fact", "prompt": "What is GS10 ocA?"},
                arm="C",
            )
        assert len(gem_reqs) == 1
        assert "tools" in gem_reqs[0]
        assert "synthesize your final answer" not in gem_reqs[0]["system_instruction"].lower()
        assert res["answer_text"] == "Direct answer without synthesis suffix."
    finally:
        srv.shutdown()
