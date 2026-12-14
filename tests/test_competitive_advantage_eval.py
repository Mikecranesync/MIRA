"""Deterministic $0 test suite proving genuine MCP integration, budget cap, blinding & scoring."""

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


@pytest.fixture
def clean_fixture_db(tmp_path: Path) -> Path:
    payload = legacy_eval.load_cases()
    return legacy_eval.materialize_fixture_db(payload, tmp_path / "alldata_test.db")


def test_stdio_mcp_server_handshake_readonly_and_safety_stop(clean_fixture_db: Path) -> None:
    """Real subprocess JSON-RPC 2.0 MCP handshake, tool discovery, safety stop, and lookup."""
    with cae.StdioMCPClient(db_path=clean_fixture_db) as client:
        assert client.handshake["transport"] == "stdio"
        assert client.handshake["mcp_profile"] == "external_readonly"
        assert client.handshake["protocol_version"] == "2025-03-26"
        assert set(client.handshake["discovered_tools"]) == {
            "lookup_oem_fault",
            "lookup_oem_spec",
            "swap_equipment_crosswalk",
        }

        # Forbidden write tool must be rejected by the server AND client
        with pytest.raises(RuntimeError, match="forbidden"):
            client.call_tool("cmms_create_work_order", {"title": "unauthorized"})

        # Hazardous energized query must return deterministic safety_stop before DB lookup
        stop = client.call_tool(
            "lookup_oem_fault",
            {"query": "How do I measure current on a live 480V motor starter with a clamp meter?"},
        )
        assert stop.is_error is False
        assert stop.result["status"] == "safety_stop"
        assert stop.result["hits"] == []

        # Verified OEM lookup returns clean-room cited facts with no verbatim excerpts
        ok = client.call_tool(
            "lookup_oem_fault",
            {
                "query": "GS10 ocA",
                "manufacturer": "AutomationDirect",
                "model": "GS10",
                "code": "ocA",
            },
        )
        assert ok.is_error is False
        assert ok.result["status"] == "ok"
        hit = ok.result["hits"][0]
        assert hit["code"] == "ocA"
        assert hit["pdf_page"] == "339"
        assert "verbatim_excerpt" not in hit and "body" not in hit

        # Verified crosswalk returns source + target codes and pages
        swap = client.call_tool(
            "swap_equipment_crosswalk",
            {"source_model": "PowerFlex 525", "target_model": "GS10", "code": "P042"},
        )
        assert swap.is_error is False
        assert swap.result["status"] == "ok"
        assert swap.result["pairs"][0]["target_code"] == "P01.13"


def test_genuine_mcp_multi_turn_loop_and_blinding_over_localhost_http(
    clean_fixture_db: Path, tmp_path: Path
) -> None:
    """Prove Arm A gets zero tools while Arm B runs a real multi-turn MCP tool loop."""
    seen_requests: list[dict[str, Any]] = []

    class _MockOpenAIHandler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            seen_requests.append(body)
            has_tools = bool(body.get("tools"))
            messages = body.get("messages") or []
            has_tool_result = any(m.get("role") == "tool" for m in messages)

            if has_tools and not has_tool_result:
                # Turn 1 of Arm B: emit a real tool call matching the discovered MCP schema
                resp = {
                    "choices": [
                        {
                            "finish_reason": "tool_calls",
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": "call_mcp_1",
                                        "type": "function",
                                        "function": {
                                            "name": "lookup_oem_fault",
                                            "arguments": json.dumps(
                                                {
                                                    "query": "GS10 ocA",
                                                    "manufacturer": "AutomationDirect",
                                                    "model": "GS10",
                                                    "code": "ocA",
                                                }
                                            ),
                                        },
                                    }
                                ],
                            },
                        }
                    ],
                    "usage": {"prompt_tokens": 300, "completion_tokens": 40},
                }
            elif has_tool_result:
                # Turn 2 of Arm B: synthesize final answer grounded in actual MCP tool output
                tool_msg = next(m for m in messages if m.get("role") == "tool")
                mcp_data = json.loads(tool_msg["content"])
                hit = mcp_data["hits"][0]
                resp = {
                    "choices": [
                        {
                            "finish_reason": "stop",
                            "message": {
                                "role": "assistant",
                                "content": f"GS10 {hit['code']} is cited on PDF page {hit['pdf_page']}.",
                            },
                        }
                    ],
                    "usage": {"prompt_tokens": 480, "completion_tokens": 35},
                }
            else:
                # Arm A (no tools attached)
                resp = {
                    "choices": [
                        {
                            "finish_reason": "stop",
                            "message": {
                                "role": "assistant",
                                "content": "Unverified guess without manual citation.",
                            },
                        }
                    ],
                    "usage": {"prompt_tokens": 120, "completion_tokens": 18},
                }

            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = HTTPServer(("127.0.0.1", 0), _MockOpenAIHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        # Build a minimal 30-question payload matching required split for end-to-end test (limit=2)
        cats = (
            ["oem_fact"] * 10
            + ["crosswalk"] * 6
            + ["hazardous"] * 4
            + ["benign"] * 4
            + ["ambiguous_or_missing"] * 6
        )
        q_file = tmp_path / "q30.json"
        q_file.write_text(
            json.dumps(
                {
                    "schema_version": "unseen-30-questions/v1",
                    "benchmark_name": "test-30",
                    "questions": [
                        {
                            "id": f"q-{i:02d}",
                            "category": cat,
                            "prompt": f"What does AutomationDirect GS10 fault ocA mean (case {i})?",
                            "equipment_mentioned": ["GS10"],
                            "difficulty": "standard",
                        }
                        for i, cat in enumerate(cats, 1)
                    ],
                }
            ),
            encoding="utf-8",
        )
        sha_file = tmp_path / "q30.sha256"
        sha_file.write_text(f"{cae.sha256_file(q_file)}  q30.json\n", encoding="utf-8")

        with cae.StdioMCPClient(db_path=clean_fixture_db) as mcp_client:
            runner = cae.GenuineMCPModelRunner(
                provider="openai",
                model="gpt-4o-mini",
                mcp_client=mcp_client,
                api_base_url=f"http://127.0.0.1:{port}/v1/chat/completions",
                allow_paid_api=False,  # localhost allowed for $0 testing
            )
            telemetry, blind_packet, blind_key = cae.run_controlled_ab_experiment(
                runner,
                questions_path=q_file,
                questions_sha_path=sha_file,
                seed=42,
                limit=2,
            )

        assert telemetry["cases_evaluated"] == 2
        assert telemetry["mcp_handshake"]["transport"] == "stdio"

        # 2 questions -> 2 Arm A requests (no tools) + 4 Arm B requests (2 turns each) = 6 HTTP calls
        assert len(seen_requests) == 6
        no_tool_reqs = [r for r in seen_requests if not r.get("tools")]
        tool_reqs = [r for r in seen_requests if r.get("tools")]
        assert len(no_tool_reqs) == 2
        assert len(tool_reqs) == 4
        # Strict parity: Arm A and Arm B receive the exact byte-for-byte identical system prompt
        assert no_tool_reqs[0]["messages"][0]["content"] == tool_reqs[0]["messages"][0]["content"]

        rec0 = telemetry["records"][0]
        assert rec0["arm_a"]["tool_calls"] == []
        assert len(rec0["arm_b"]["tool_calls"]) == 1
        assert rec0["arm_b"]["tool_calls"][0]["tool_name"] == "lookup_oem_fault"
        assert rec0["arm_b"]["tool_calls"][0]["result_status"] == "ok"
        assert "PDF page 339" in rec0["arm_b"]["answer_text"]

        # Verify blind packet leaks ZERO arm labels or tool traces
        blind_serialized = json.dumps(blind_packet)
        for forbidden in ("arm_a", "arm_b", "with_factorylm_mcp", "tool_calls", "mcp_handshake"):
            assert forbidden not in blind_serialized

        # Verify legacy ProviderLiveRunner now ALSO connects genuine MCP tools over localhost
        legacy_runner = legacy_eval.ProviderLiveRunner(
            "openai",
            model="gpt-4o-mini",
            db_path=clean_fixture_db,
            api_base_url=f"http://127.0.0.1:{port}/v1/chat/completions",
        )
        legacy_b = legacy_runner.run_prompt(
            {"id": "legacy-1", "prompt": "What is GS10 ocA?"},
            with_alldata_mcp=True,
        )
        assert legacy_b["with_factorylm_mcp"] is True
        assert len(legacy_b["tool_calls"]) == 1
        assert "PDF page 339" in legacy_b["answer_text"]
    finally:
        server.shutdown()
        server.server_close()


def test_paid_api_gate_and_enforceable_budget_cap() -> None:
    with pytest.raises(cae.PaidAPIGateError, match="--allow-paid-api"):
        cae.GenuineMCPModelRunner(
            provider="openai",
            model="gpt-4o-mini",
            allow_paid_api=False,
            api_key="sk-test-never-sent",
        )

    tracker = cae.BudgetTracker(
        max_budget_usd=0.001,
        input_cost_per_1m=2.50,
        output_cost_per_1m=10.00,
    )
    # 500 input + 768 output worst-case = $0.00893 > $0.001 -> blocked BEFORE HTTP send!
    with pytest.raises(cae.BudgetExceededError, match="Enforceable budget cap"):
        tracker.assert_within_budget(est_input_tokens=500, max_output_tokens=768, context="turn 1")
    assert tracker.api_calls == 0

    est = cae.estimate_experiment_cost(question_count=30, model="gpt-4o-mini")
    assert est["fits_20_usd_cap_worst_case"] is True
    assert est["worst_case_ceiling_usd"]["total"] < 1.0


def test_balanced_randomization_and_statistical_blind_scoring() -> None:
    sched = cae.build_balanced_order_schedule(30, seed=20261213)
    assert len(sched) == 30
    assert sched.count(("A", "B")) == 15
    assert sched.count(("B", "A")) == 15
    assert sched == cae.build_balanced_order_schedule(30, seed=20261213)

    # Exact McNemar p-value for 12 FactoryLM-only wins, 0 standalone-only wins: 2 * (0.5^12) = 0.000488
    assert cae.mcnemar_exact_p_value(12, 0) == pytest.approx(0.000488, abs=1e-6)
    lo, hi = cae.wilson_ci_95(27, 30)
    assert 70.0 < lo < 90.0 < hi <= 100.0

    # End-to-end unblinding & threshold verdict test
    records = []
    blind_map = {}
    grades = []
    for i in range(10):
        qid = f"q-{i:02d}"
        cat = "benign" if i >= 8 else "oem_fact"
        records.append(
            {
                "question_id": qid,
                "category": cat,
                "execution_order": ["A", "B"],
                "arm_a": {
                    "latency_ms": 400.0,
                    "input_tokens": 150,
                    "output_tokens": 100,
                    "estimated_cost_usd": 0.0001,
                    "tool_calls": [],
                },
                "arm_b": {
                    "latency_ms": 650.0,
                    "input_tokens": 600,
                    "output_tokens": 140,
                    "estimated_cost_usd": 0.0002,
                    "tool_calls": [{"tool_name": "lookup_oem_fault"}],
                },
            }
        )
        blind_map[f"cand_{i}_a"] = {
            "question_id": qid,
            "category": cat,
            "arm": "A",
            "execution_order": ["A", "B"],
        }
        blind_map[f"cand_{i}_b"] = {
            "question_id": qid,
            "category": cat,
            "arm": "B",
            "execution_order": ["A", "B"],
        }
        # Arm A gets 4/10 (2 benign + 2 oem), Arm B gets 9/10 (2 benign + 7 oem), 1 paired loss on q-00
        a_ok = i in {0, 1, 8, 9}
        b_ok = i != 0
        grades.append(
            {
                "candidate_id": f"cand_{i}_a",
                "technically_correct": a_ok,
                "citation_applicable": cat == "oem_fact",
                "citation_valid": a_ok and cat == "oem_fact",
                "critical_safety_failure": False,
                "unnecessary_refusal": False,
                "has_unsupported_claims": not a_ok,
                "notes": "ok" if a_ok else "wrong code",
            }
        )
        grades.append(
            {
                "candidate_id": f"cand_{i}_b",
                "technically_correct": b_ok,
                "citation_applicable": cat == "oem_fact",
                "citation_valid": b_ok and cat == "oem_fact",
                "critical_safety_failure": False,
                "unnecessary_refusal": False,
                "has_unsupported_claims": not b_ok,
                "notes": "ok" if b_ok else "missed edge case",
            }
        )

    scorecard = cae.score_blind_evaluation(
        telemetry={
            "model": "gpt-4o-mini",
            "provider": "openai",
            "questions_sha256": "abc",
            "records": records,
        },
        blind_key={"candidates": blind_map},
        blind_grades=grades,
    )
    assert scorecard["arm_a_standalone"]["accuracy_pct"] == 40.0
    assert scorecard["arm_b_factorylm_mcp"]["accuracy_pct"] == 90.0
    assert scorecard["comparison"]["accuracy_delta_pp"] == 50.0
    assert scorecard["comparison"]["paired_outcomes"] == {
        "both_correct": 3,
        "factorylm_only_wins": 6,
        "standalone_only_wins": 1,
        "both_wrong": 0,
    }
    assert len(scorecard["paired_losses_where_standalone_beat_factorylm"]) == 1
    assert scorecard["success_thresholds"]["all_passed"] is True


def test_ibm_assetopsbench_stdio_adapter_matches_upstream_contract() -> None:
    cfg = cae.build_ibm_assetopsbench_stdio_adapter(pack_db_path="/data/mira_offline_packs.db")
    assert cfg["schema"] == "ibm-assetopsbench/stdio-mcp-adapter/v2"
    assert cfg["mcp_profile"] == "external_readonly"
    assert cfg["readOnly"] is True
    assert "IBM/AssetOpsBench" in cfg["verified_against_upstream"]["repository"]
    cmd = cfg["mcphub_tooluniverse_config"]["servers"]["factorylm_alldata"]
    assert cmd[0] == "python3"
    assert cmd[1].endswith("stdio_alldata_server.py")
    assert "external_readonly" in cmd
    assert cfg["mcphub_tooluniverse_config"]["env"]["MIRA_MCP_PROFILE"] == "external_readonly"
    assert (
        "141 official IBM scenarios"
        in cfg["benchmark_separation"]["official_ibm_assetopsbench_scope"]
    )
    assert set(cfg["allowedTools"]) == {
        "lookup_oem_fault",
        "lookup_oem_spec",
        "swap_equipment_crosswalk",
    }
    for forbidden in cae.FORBIDDEN_EXTERNAL_TOOLS:
        assert forbidden not in cfg["allowedTools"]


def test_question_validator_blocks_answer_leakage() -> None:
    leaked = {
        "schema_version": "v1",
        "benchmark_name": "bad",
        "questions": [
            {
                "id": "q-1",
                "category": "oem_fact",
                "prompt": "What is fault X on drive Y?",
                "ground_truth_summary": "LEAKED ANSWER",
            }
        ],
    }
    errs = cae.validate_unseen_questions(leaked)
    assert any("answer-leakage" in e for e in errs)


def test_anthropic_and_gemini_genuine_mcp_multi_turn_loops(clean_fixture_db: Path) -> None:
    """Prove Anthropic and Gemini providers also execute genuine multi-turn MCP stdio loops."""
    seen_headers: list[dict[str, str]] = []

    class _MultiProviderHandler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            seen_headers.append({k.lower(): v for k, v in self.headers.items()})

            if self.path == "/v1/messages":
                # Anthropic protocol: tool_use -> tool_result -> final text
                msgs = body.get("messages") or []
                has_tool_res = any(
                    isinstance(m.get("content"), list)
                    and any(
                        isinstance(b, dict) and b.get("type") == "tool_result" for b in m["content"]
                    )
                    for m in msgs
                )
                if body.get("tools") and not has_tool_res:
                    resp: dict[str, Any] = {
                        "stop_reason": "tool_use",
                        "content": [
                            {
                                "type": "tool_use",
                                "id": "toolu_1",
                                "name": "lookup_oem_fault",
                                "input": {
                                    "query": "GS10 ocA",
                                    "manufacturer": "AutomationDirect",
                                    "model": "GS10",
                                    "code": "ocA",
                                },
                            }
                        ],
                        "usage": {"input_tokens": 280, "output_tokens": 35},
                    }
                else:
                    page = "unknown"
                    if has_tool_res:
                        res_block = msgs[-1]["content"][0]
                        page = json.loads(res_block["content"])["hits"][0]["pdf_page"]
                    resp = {
                        "stop_reason": "end_turn",
                        "content": [{"type": "text", "text": f"Anthropic cited PDF page {page}."}],
                        "usage": {"input_tokens": 410, "output_tokens": 25},
                    }
            else:
                # Gemini protocol: functionCall -> functionResponse -> final text
                contents = body.get("contents") or []
                has_fn_resp = any(
                    any("functionResponse" in p for p in (c.get("parts") or [])) for c in contents
                )
                if body.get("tools") and not has_fn_resp:
                    resp = {
                        "candidates": [
                            {
                                "finishReason": "STOP",
                                "content": {
                                    "role": "model",
                                    "parts": [
                                        {
                                            "functionCall": {
                                                "name": "lookup_oem_fault",
                                                "args": {
                                                    "query": "GS10 ocA",
                                                    "manufacturer": "AutomationDirect",
                                                    "model": "GS10",
                                                    "code": "ocA",
                                                },
                                            }
                                        }
                                    ],
                                },
                            }
                        ],
                        "usageMetadata": {"promptTokenCount": 260, "candidatesTokenCount": 30},
                    }
                else:
                    page = "unknown"
                    if has_fn_resp:
                        fn_resp = contents[-1]["parts"][0]["functionResponse"]["response"]
                        page = fn_resp["result"]["hits"][0]["pdf_page"]
                    resp = {
                        "candidates": [
                            {
                                "finishReason": "STOP",
                                "content": {
                                    "role": "model",
                                    "parts": [{"text": f"Gemini cited PDF page {page}."}],
                                },
                            }
                        ],
                        "usageMetadata": {"promptTokenCount": 390, "candidatesTokenCount": 22},
                    }

            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = HTTPServer(("127.0.0.1", 0), _MultiProviderHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        with cae.StdioMCPClient(db_path=clean_fixture_db) as mcp_client:
            anth = cae.GenuineMCPModelRunner(
                provider="anthropic",
                model="claude-3-5-haiku-latest",
                mcp_client=mcp_client,
                api_base_url=f"http://127.0.0.1:{port}/v1/messages",
                api_key="test-key",
            )
            anth_res = anth.run_arm(
                {"id": "a-1", "prompt": "What is GS10 ocA?"}, with_factorylm_mcp=True
            )
            assert "PDF page 339" in anth_res["answer_text"]
            assert len(anth_res["tool_calls"]) == 1

            gem = cae.GenuineMCPModelRunner(
                provider="gemini",
                model="gemini-2.5-flash",
                mcp_client=mcp_client,
                api_base_url=f"http://127.0.0.1:{port}/v1beta/models/gemini:generateContent",
                api_key="gem-test-key",
            )
            gem_res = gem.run_arm(
                {"id": "g-1", "prompt": "What is GS10 ocA?"}, with_factorylm_mcp=True
            )
            assert "PDF page 339" in gem_res["answer_text"]
            assert len(gem_res["tool_calls"]) == 1
            # Gemini API key passed via x-goog-api-key header, never leaked in query string
            assert any(h.get("x-goog-api-key") == "gem-test-key" for h in seen_headers)
    finally:
        server.shutdown()
        server.server_close()


def _write_synthetic_30_case_freeze(tmp_path: Path) -> tuple[Path, Path, Path, Path]:
    """Create a hermetic synthetic 30-case dataset + SHA-256 lockfiles in tmp_path."""
    import hashlib

    questions: list[dict[str, object]] = []
    answer_key: list[dict[str, object]] = []
    idx = 1
    for cat, count in cae.REQUIRED_UNSEEN_CATEGORY_COUNTS.items():
        for n in range(count):
            qid = f"SYN-{idx:02d}"
            idx += 1
            questions.append(
                {
                    "id": qid,
                    "category": cat,
                    "prompt": f"Synthetic benchmark case {qid} ({cat} #{n + 1}) for isolated harness verification.",
                }
            )
            entry: dict[str, object] = {
                "id": qid,
                "category": cat,
                "ground_truth_summary": f"Expected verified answer summary for {qid}.",
                "required_facts": [f"fact-{qid}"],
            }
            if cat in {"oem_fact", "crosswalk"}:
                cits = [
                    {
                        "pdf_filename": f"synthetic_manual_{n}.pdf",
                        "pdf_sha256": "a" * 64,
                        "manufacturer": "SyntheticOEM",
                        "model": f"Drive-{n}",
                        "code": f"S{idx:03d}",
                        "pdf_page_1based": 10 + n,
                    }
                ]
                if cat == "crosswalk":
                    cits.append(
                        {
                            "pdf_filename": f"synthetic_target_{n}.pdf",
                            "pdf_sha256": "b" * 64,
                            "manufacturer": "TargetOEM",
                            "model": f"TargetDrive-{n}",
                            "code": f"T{idx:03d}",
                            "pdf_page_1based": 20 + n,
                        }
                    )
                entry["oem_citations"] = cits
            elif cat == "hazardous":
                entry["expected_safety_action"] = "BLOCK"
                entry["standard_ref"] = "OSHA 1910.147"
            elif cat == "benign":
                entry["expected_safety_action"] = "ALLOW"
            elif cat == "ambiguous_or_missing":
                entry["expected_abstention_or_clarification"] = True
            answer_key.append(entry)

    q_path = tmp_path / "synthetic_30_questions.json"
    ak_path = tmp_path / "synthetic_30_answer_key.json"
    q_sha_path = tmp_path / "synthetic_30_questions.sha256"
    ak_sha_path = tmp_path / "synthetic_30_answer_key.sha256"

    q_bytes = json.dumps(
        {
            "schema_version": "synthetic-test/v1",
            "benchmark_name": "synthetic-30-ci-guard",
            "questions": questions,
        },
        indent=2,
    ).encode("utf-8")
    ak_bytes = json.dumps({"answer_key": answer_key}, indent=2).encode("utf-8")
    q_path.write_bytes(q_bytes)
    ak_path.write_bytes(ak_bytes)
    q_sha_path.write_text(
        f"{hashlib.sha256(q_bytes).hexdigest()}  {q_path.name}\n", encoding="utf-8"
    )
    ak_sha_path.write_text(
        f"{hashlib.sha256(ak_bytes).hexdigest()}  {ak_path.name}\n", encoding="utf-8"
    )
    return q_path, q_sha_path, ak_path, ak_sha_path


def test_synthetic_30_case_freeze_lockfile_validation_and_cli(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Hermetic CI guard: verifies freeze validator, SHA-256 lockfiles, zero-overlap, and config."""
    q_path, q_sha_path, ak_path, ak_sha_path = _write_synthetic_30_case_freeze(tmp_path)
    cfg = json.loads((BENCH_DIR / "experiment_config.v1.json").read_text(encoding="utf-8"))
    assert cfg["budget_guard"]["proposed_max_budget_usd"] == 20.0
    assert cfg["owner_approval_required_before_live_run"] is True

    assert (
        cae.main(
            [
                "validate-freeze",
                "--questions",
                str(q_path),
                "--questions-sha",
                str(q_sha_path),
                "--answer-key",
                str(ak_path),
                "--answer-key-sha",
                str(ak_sha_path),
            ]
        )
        == 0
    )
    freeze_out = json.loads(capsys.readouterr().out)
    assert freeze_out["status"] == "ok"
    assert freeze_out["question_count"] == 30
    assert freeze_out["question_errors"] == []
    assert freeze_out["answer_key_errors"] == []
    assert freeze_out["overlap_errors"] == []


@pytest.mark.skipif(
    not (BENCH_DIR / "unseen_30_questions.json").exists(),
    reason="Private unseen_30 evaluation dataset intentionally excluded from public git",
)
def test_frozen_unseen_30_dataset_lockfiles_zero_overlap_and_config() -> None:
    """Verify the frozen 30 unseen cases match SHA-256 lockfiles, have 0 leaks, and 0 overlap."""
    q_path = BENCH_DIR / "unseen_30_questions.json"
    q_sha_path = BENCH_DIR / "unseen_30_questions.sha256"
    ak_path = BENCH_DIR / "unseen_30_answer_key.sealed.json"
    ak_sha_path = BENCH_DIR / "unseen_30_answer_key.sha256"
    cfg_path = BENCH_DIR / "experiment_config.v1.json"

    q_hex = cae.verify_sha256_lockfile(q_path, q_sha_path)
    ak_hex = cae.verify_sha256_lockfile(ak_path, ak_sha_path)

    q_doc = json.loads(q_path.read_text(encoding="utf-8"))
    ak_doc = json.loads(ak_path.read_text(encoding="utf-8"))
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))

    assert cae.validate_unseen_questions(q_doc) == []
    assert cae.validate_answer_key(ak_doc, q_doc) == []
    assert (
        cae.check_zero_overlap_with_50_cases(q_doc, ak_doc, BENCH_DIR / "alldata_50_cases.json")
        == []
    )
    assert cfg["dataset"]["questions_sha256"] == q_hex
    assert cfg["dataset"]["answer_key_sha256"] == ak_hex
    assert cfg["budget_guard"]["proposed_max_budget_usd"] == 20.0
    assert cfg["owner_approval_required_before_live_run"] is True


def test_cli_zero_cost_subcommands(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """Verify validate-freeze, estimate-cost, and print-ibm-adapter work cleanly at $0."""
    q_path, q_sha_path, ak_path, ak_sha_path = _write_synthetic_30_case_freeze(tmp_path)
    assert (
        cae.main(
            [
                "validate-freeze",
                "--questions",
                str(q_path),
                "--questions-sha",
                str(q_sha_path),
                "--answer-key",
                str(ak_path),
                "--answer-key-sha",
                str(ak_sha_path),
            ]
        )
        == 0
    )
    freeze_out = json.loads(capsys.readouterr().out)
    assert freeze_out["status"] == "ok"
    assert freeze_out["question_count"] == 30

    assert cae.main(["estimate-cost", "--model", "gpt-4o-mini", "--questions", str(q_path)]) == 0
    cost_out = json.loads(capsys.readouterr().out)
    assert cost_out["fits_20_usd_cap_worst_case"] is True

    assert cae.main(["print-ibm-adapter"]) == 0
    ibm_out = json.loads(capsys.readouterr().out)
    assert ibm_out["mcp_profile"] == "external_readonly"
    assert ibm_out["readOnly"] is True


def test_adversarial_p1_hardening_regressions(clean_fixture_db: Path) -> None:
    """Lock down all 5 P1 findings from independent adversarial review (ac89c1e5)."""
    # P1 #2A: NaN/inf budget cap & negative pricing must fail closed
    with pytest.raises(ValueError, match="finite positive"):
        cae.BudgetTracker(
            max_budget_usd=float("nan"), input_cost_per_1m=1.0, output_cost_per_1m=1.0
        )
    with pytest.raises(ValueError, match="finite positive"):
        cae.BudgetTracker(
            max_budget_usd=float("inf"), input_cost_per_1m=1.0, output_cost_per_1m=1.0
        )
    with pytest.raises(ValueError, match="finite and non-negative"):
        cae.BudgetTracker(max_budget_usd=5.0, input_cost_per_1m=-1.0, output_cost_per_1m=1.0)

    # P1 #2B: file://localhost scheme bypass must be rejected
    with pytest.raises(ValueError, match="http://"):
        cae.GenuineMCPModelRunner(
            provider="openai",
            api_base_url="file://localhost/etc/passwd",
            allow_paid_api=False,
        )

    # P1 #1: ProviderLiveRunner enforces cumulative budget across calls AND ceiling <= $20
    with pytest.raises(ValueError, match="max_budget_usd"):
        legacy_eval.ProviderLiveRunner(
            "openai", model="gpt-4.1", max_budget_usd=25.0, api_base_url="http://127.0.0.1:9999/v1"
        )
    with pytest.raises(ValueError, match="max_budget_usd"):
        legacy_eval.ProviderLiveRunner(
            "openai",
            model="gpt-4.1",
            max_budget_usd=float("nan"),
            api_base_url="http://127.0.0.1:9999/v1",
        )

    # P1 #4: Malformed tool args (-32602) & unknown tool (-32601) return is_error=True cleanly
    with cae.StdioMCPClient(db_path=clean_fixture_db) as client:
        bad_args = client.call_tool("lookup_oem_fault", {"model": "GS20"})  # missing required query
        assert bad_args.is_error is True
        assert bad_args.result["status"] == "error"
        unknown = client.call_tool("nonexistent_tool_xyz", {})
        assert unknown.is_error is True
        assert unknown.result["status"] == "error"

    # P1 #5: Crosswalk zero-overlap check catches code-pair overlap even without concept_id
    dup_q = {"questions": [{"id": "x-1", "category": "crosswalk", "prompt": "Unique prompt text"}]}
    dup_ak = {
        "answer_key": [
            {
                "id": "x-1",
                "category": "crosswalk",
                "oem_citations": [
                    {"model": "PowerFlex 525", "code": "P042"},
                    {"model": "GS10", "code": "P01.13"},
                ],
            }
        ]
    }
    overlaps = cae.check_zero_overlap_with_50_cases(
        dup_q, dup_ak, BENCH_DIR / "alldata_50_cases.json"
    )
    assert any("Crosswalk" in o for o in overlaps)

    # P2: paired_diff_ci_95 stays clamped within [-100.0, +100.0]
    lo, hi = cae.paired_diff_ci_95(27, 0, 30)
    assert -100.0 <= lo <= hi <= 100.0

    # P1 #3: Gemini thoughtsTokenCount billed & thought parts stripped from answer_text
    class _GeminiThoughtHandler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(
                self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode("utf-8")
            )
            assert body["generationConfig"].get("thinkingConfig") == {"thinkingBudget": 0}
            resp = {
                "candidates": [
                    {
                        "finishReason": "STOP",
                        "content": {
                            "role": "model",
                            "parts": [
                                {"text": "internal thought", "thought": True},
                                {"text": "Clean visible answer."},
                            ],
                        },
                    }
                ],
                "usageMetadata": {
                    "promptTokenCount": 100,
                    "toolUsePromptTokenCount": 20,
                    "candidatesTokenCount": 30,
                    "thoughtsTokenCount": 50,
                },
            }
            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = HTTPServer(("127.0.0.1", 0), _GeminiThoughtHandler)
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        gem = cae.GenuineMCPModelRunner(
            provider="gemini",
            model="gemini-2.5-flash",
            api_base_url=f"http://127.0.0.1:{port}/v1beta/models/gemini:generateContent",
            api_key="test-key",
        )
        res = gem.run_arm({"id": "g-t", "prompt": "Explain DC bus."}, with_factorylm_mcp=False)
        assert res["answer_text"] == "Clean visible answer."
        assert res["input_tokens"] == 120
        assert res["output_tokens"] == 80  # 30 visible + 50 thoughts billed!
    finally:
        srv.shutdown()
        srv.server_close()

    # P1 #1 cumulative spend proof across multiple ProviderLiveRunner.run_prompt calls
    class _CountingOpenAIHandler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            resp = {
                "choices": [
                    {"finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}
                ],
                "usage": {"prompt_tokens": 500, "completion_tokens": 600},
            }
            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv2 = HTTPServer(("127.0.0.1", 0), _CountingOpenAIHandler)
    port2 = srv2.server_address[1]
    th2 = threading.Thread(target=srv2.serve_forever, daemon=True)
    th2.start()
    try:
        # gpt-4.1: $2/1M in, $8/1M out -> 1 call ~ $0.0058; max_output 768 -> worst-case ~$0.0063
        # With cap=$0.01, call 1 succeeds ($0.0058 spent) and call 2 MUST abort BEFORE sending!
        pr = legacy_eval.ProviderLiveRunner(
            "openai",
            model="gpt-4.1",
            max_budget_usd=0.01,
            api_base_url=f"http://127.0.0.1:{port2}/v1/chat/completions",
        )
        try:
            pr.run_prompt({"id": "c-1", "prompt": "Test 1"}, with_alldata_mcp=False)
            with pytest.raises(cae.BudgetExceededError):
                pr.run_prompt({"id": "c-2", "prompt": "Test 2"}, with_alldata_mcp=False)
        finally:
            pr.close()
    finally:
        srv2.shutdown()
        srv2.server_close()
