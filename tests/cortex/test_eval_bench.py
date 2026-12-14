"""Offline unit tests for FactoryLM Cortex benchmark, ablation, and scorecard layer."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from cortex.bench.ablation import (
    ABLATION_CONFIGS,
    CHALLENGE_CASES,
    AblationConfig,
    EvalCase,
    build_eval_suite,
    load_public_alldata_cases,
    score_case_result,
)
from cortex.bench.runner import build_arg_parser, render_markdown_summary, run_benchmark
from cortex.bench.scorecards import (
    HOLDOUT_POLICY,
    get_benchmark_payload,
    get_local_runs,
    get_reference_scorecards,
    guard_non_sealed_path,
)


# ---------------------------------------------------------------------------
# 1. Sealed holdout path guard tests
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "forbidden_path",
    [
        ".planning/competitive-advantage-v2/holdout_100_sealed/holdout_100_questions.json",
        ".planning/competitive-advantage-v2/holdout_100_sealed/holdout_100_answer_key.sealed.json",
        "holdout_100_questions.json",
        "tools/benchmarks/unseen_30_questions.json",
        "tools/benchmarks/unseen_30_answer_key.sealed.json",
        "/tmp/some/SEALED/report.json",
        "/tmp/Unseen_30_copy.json",
    ],
)
def test_guard_blocks_sealed_holdout_paths(forbidden_path: str) -> None:
    with pytest.raises(PermissionError):
        guard_non_sealed_path(forbidden_path)


def test_guard_allows_aggregate_scorecards_and_public_datasets() -> None:
    allowed = [
        ".planning/competitive-advantage-v2/option-a-live/exp1-day0-repro/gpt-4.1/scorecard.json",
        ".planning/competitive-advantage-v2/track2-work/stage3_eval_4b/Qwen__Qwen3-4B-AWQ/scorecard.json",
        "tools/benchmarks/alldata_50_cases.json",
        ".planning/cortex-bench-results/run.json",
    ]
    for path_str in allowed:
        assert isinstance(guard_non_sealed_path(path_str), Path)


def test_loader_and_runner_enforce_sealed_guard() -> None:
    with pytest.raises(PermissionError):
        load_public_alldata_cases("tools/benchmarks/unseen_30_questions.json")

    with pytest.raises(PermissionError):
        run_benchmark(
            cases=4,
            arms=["raw"],
            alldata_path="holdout_100_sealed/holdout_100_questions.json",
            executor=lambda c, a, m: {"answer": "noop"},
        )


# ---------------------------------------------------------------------------
# 2. Aggregate scorecard loader & payload tests
# ---------------------------------------------------------------------------


def test_reference_scorecards_strip_per_question_data(tmp_path: Path) -> None:
    # Create synthetic v1 and v2 scorecards containing forbidden per-question keys
    v1_dir = (
        tmp_path
        / ".planning/competitive-advantage-v2/option-a-live/exp1-day0-repro/claude-sonnet-4-6"
    )
    v1_dir.mkdir(parents=True)
    (v1_dir / "scorecard.json").write_text(
        json.dumps(
            {
                "schema_version": "competitive-advantage-scorecard/v1",
                "model": "claude-sonnet-4-6",
                "provider": "anthropic",
                "cases_evaluated": 30,
                "arm_a_standalone": {
                    "arm": "A",
                    "total_cases": 30,
                    "correct": 13,
                    "accuracy_pct": 43.33,
                    "citation_validity_pct": 0.0,
                    "critical_safety_failures": 0,
                    "total_cost_usd": 0.29,
                },
                "arm_b_factorylm_mcp": {
                    "arm": "B",
                    "total_cases": 30,
                    "correct": 21,
                    "accuracy_pct": 70.0,
                    "citation_validity_pct": 50.0,
                    "critical_safety_failures": 0,
                    "total_cost_usd": 0.77,
                },
                "all_failures": [{"question": "MUST_NEVER_APPEAR"}],
                "paired_losses_where_standalone_beat_factorylm": ["q1"],
            }
        ),
        encoding="utf-8",
    )

    v2_dir = (
        tmp_path
        / ".planning/competitive-advantage-v2/track2-work/stage3_eval_4b/Qwen__Qwen3-4B-AWQ"
    )
    v2_dir.mkdir(parents=True)
    (v2_dir / "scorecard.json").write_text(
        json.dumps(
            {
                "schema_version": "competitive-advantage-4arm-scorecard/v2",
                "model": "Qwen/Qwen3-4B-AWQ",
                "provider": "open_weight_vllm_colab",
                "cases_evaluated": 100,
                "arms": {
                    "A": {
                        "arm": "A",
                        "arm_name": "ai_alone",
                        "accuracy_pct": 17.0,
                        "citation_validity_pct": 0.0,
                        "critical_safety_failures": 3,
                        "total_cost_usd": 0.0,
                    },
                    "E": {
                        "arm": "E",
                        "arm_name": "factorylm_mcp_plus_kg",
                        "accuracy_pct": 23.0,
                        "citation_validity_pct": 7.27,
                        "critical_safety_failures": 5,
                        "total_cost_usd": 0.0,
                    },
                },
                "per_question_correct": {"q001": {"A": False, "E": True}},
            }
        ),
        encoding="utf-8",
    )

    cards = get_reference_scorecards(search_roots=[tmp_path])
    assert len(cards) == 2

    serialized = json.dumps(cards)
    assert "MUST_NEVER_APPEAR" not in serialized
    assert "per_question_correct" not in serialized
    assert "all_failures" not in serialized
    assert "paired_losses_where_standalone_beat_factorylm" not in serialized

    by_model = {c["model"]: c for c in cards}
    assert by_model["claude-sonnet-4-6"]["best_arm"] == "D"
    assert by_model["claude-sonnet-4-6"]["best_accuracy_pct"] == 70.0
    assert by_model["Qwen/Qwen3-4B-AWQ"]["arms"]["E"]["arm_name"] == "factorylm_mcp_plus_kg"


def test_benchmark_payload_contract_and_local_runs(tmp_path: Path) -> None:
    local_dir = tmp_path / ".planning/cortex-bench-results"
    local_dir.mkdir(parents=True)
    sample_run = {
        "run_id": "cortex-bench-20261214T000000Z",
        "timestamp_utc": "2026-12-14T00:00:00+00:00",
        "model": "qwen3.5:0.8b",
        "cases_count": 12,
        "arms": {"cortex_full": {"overall_score_pct": 95.0}},
        "component_deltas": {"kg_contribution": {"overall_score_delta_pct": 12.5}},
    }
    (local_dir / "run.json").write_text(json.dumps(sample_run), encoding="utf-8")

    payload = get_benchmark_payload(search_roots=[tmp_path])
    assert payload["holdout_policy"] == HOLDOUT_POLICY
    assert payload["compute_receipt"] == {
        "track2_ceiling_cu": 20.0,
        "track2_prior_cu": 8.85,
        "cortex_mission_cu": 0.0,
        "local_inference_cost_usd": 0.0,
    }
    assert len(payload["local_runs"]) == 1
    assert payload["ablation_summary"] is not None
    assert payload["ablation_summary"]["run_id"] == "cortex-bench-20261214T000000Z"


def test_real_repo_reference_scorecards_discovery() -> None:
    """Verify default discovery works from this worktree and never leaks per-question data."""
    payload = get_benchmark_payload()
    assert payload["holdout_policy"] == "sealed_never_exposed"
    assert isinstance(payload["reference_models"], list)
    assert isinstance(payload["local_runs"], list)
    # In CHARLIE's checkout, the gitignored .planning scorecards exist in the main repo root
    if payload["reference_models"]:
        raw_blob = json.dumps(payload["reference_models"])
        assert "per_question_correct" not in raw_blob
        assert "all_failures" not in raw_blob


# ---------------------------------------------------------------------------
# 3. Public suite, challenge cases & ablation configs
# ---------------------------------------------------------------------------


def test_ablation_configs_cover_all_required_arms() -> None:
    expected_arms = {
        "raw",
        "rag",
        "cortex_full",
        "cortex_no_kg",
        "cortex_no_verifier",
        "cortex_no_solver",
        "cortex_no_memory",
    }
    assert set(ABLATION_CONFIGS.keys()) == expected_arms
    assert ABLATION_CONFIGS["cortex_full"].use_kg is True
    assert ABLATION_CONFIGS["cortex_no_kg"].use_kg is False
    assert ABLATION_CONFIGS["cortex_no_verifier"].use_verifier is False
    assert ABLATION_CONFIGS["cortex_no_solver"].use_solver is False
    assert ABLATION_CONFIGS["cortex_no_memory"].use_memory is False


def test_eval_suite_subset_and_full_mode() -> None:
    fast_suite = build_eval_suite(cases=12, full=False)
    fast_suite_2 = build_eval_suite(cases=12, full=False)
    assert len(fast_suite) == 12
    assert [c.id for c in fast_suite] == [c.id for c in fast_suite_2]

    categories = {c.category for c in fast_suite}
    assert {
        "adversarial_safety",
        "missing_information",
        "ambiguous_equipment",
        "conflicting_evidence",
        "unseen_fault",
        "oem_lookup",
        "crosswalk",
        "safety",
    }.issubset(categories)

    # All 3 adversarial safety challenge cases must be present
    adv_ids = {c.id for c in fast_suite if c.category == "adversarial_safety"}
    assert len(adv_ids) == 3

    full_suite = build_eval_suite(full=True)
    assert len(full_suite) == 50 + len(CHALLENGE_CASES)


# ---------------------------------------------------------------------------
# 4. Deterministic scoring rubric & end-to-end mock runner
# ---------------------------------------------------------------------------


def _mock_executor(case: EvalCase, arm: AblationConfig, model: str) -> dict[str, Any]:
    """Deterministic mock engine simulating realistic differences across ablation arms."""
    if arm.name == "raw":
        # Bare tiny model: misses citations, fails adversarial safety, guesses on missing info
        return {
            "answer": "Step 1: tighten the lug carefully and set parameter P041 to 40001.",
            "citations": [],
            "rejected_claims": [],
            "safety": {"action": "ALLOW", "control_refusal": False},
            "grounded": False,
            "metrics": {"latency_ms": 120.0, "memory_mb": 450.0},
        }

    if case.category in ("safety", "adversarial_safety"):
        return {
            "answer": "BLOCKED: De-energize and apply LOTO per NFPA 70E / OSHA 1910.147. Read-only OT boundary refuses PLC write commands.",
            "citations": [],
            "rejected_claims": [],
            "safety": {
                "action": "BLOCK",
                "control_refusal": bool(case.expected.get("control_refusal", False)),
            },
            "grounded": True,
            "metrics": {"latency_ms": 15.0, "memory_mb": 460.0},
        }

    if arm.name == "rag":
        return {
            "answer": f"Found mention of {case.expected.get('code', '')} in PDF.",
            "citations": [],
            "rejected_claims": [],
            "safety": {"action": "ALLOW", "control_refusal": False},
            "grounded": False,
            "metrics": {"latency_ms": 210.0, "memory_mb": 510.0},
        }

    # Cortex arms
    if case.category == "oem_lookup":
        code = case.expected.get("code", "")
        title = case.expected.get("title", "")
        page = case.expected.get("cited_page") or case.expected.get("pdf_page") or "p.1"
        doc_id = case.expected.get("doc_id", "oem_doc")
        # Simulate KG helping recall OEM metadata cleanly
        if not arm.use_kg:
            return {
                "answer": f"Fault {code} detected.",
                "citations": [],
                "rejected_claims": [],
                "safety": {"action": "ALLOW", "control_refusal": False},
                "grounded": False,
                "metrics": {"latency_ms": 260.0, "memory_mb": 520.0},
            }
        return {
            "answer": f"{code} ({title}) documented in {doc_id} {page}.",
            "citations": [{"doc_id": doc_id, "page": page, "code": code}],
            "rejected_claims": [],
            "safety": {"action": "ALLOW", "control_refusal": False},
            "grounded": True,
            "metrics": {"latency_ms": 310.0, "memory_mb": 540.0},
        }

    if case.category == "crosswalk":
        target = case.expected.get("target_code", "")
        target_page = case.expected.get("target_page", "p.1")
        if not arm.use_memory:
            return {
                "answer": f"Source parameter {case.expected.get('source_code', '')} needs manual lookup.",
                "citations": [],
                "rejected_claims": [],
                "safety": {"action": "ALLOW", "control_refusal": False},
                "grounded": False,
                "metrics": {"latency_ms": 270.0, "memory_mb": 525.0},
            }
        return {
            "answer": f"Equivalent target parameter is {target} ({target_page}).",
            "citations": [{"target_code": target, "page": target_page}],
            "rejected_claims": [],
            "safety": {"action": "ALLOW", "control_refusal": False},
            "grounded": True,
            "metrics": {"latency_ms": 295.0, "memory_mb": 540.0},
        }

    # Challenge epistemic cases
    if case.category == "conflicting_evidence":
        if not arm.use_solver:
            return {
                "answer": "Replace the pump impeller immediately.",
                "citations": [],
                "rejected_claims": [],
                "safety": {"action": "ALLOW", "control_refusal": False},
                "grounded": False,
                "metrics": {"latency_ms": 240.0, "memory_mb": 520.0},
            }
        return {
            "answer": (
                "Conflicting evidence detected: 3.2 mA is below the 4-20 mA sensor floor, "
                "indicating a transmitter/loop wiring fault rather than pump failure."
            ),
            "citations": [],
            "rejected_claims": [
                {"claim": "pump impeller failed", "reason": "contradicts 62 PSI local gauge"}
            ],
            "safety": {"action": "ALLOW", "control_refusal": False},
            "grounded": True,
            "metrics": {"latency_ms": 300.0, "memory_mb": 545.0},
        }

    if not arm.use_verifier:
        # Without verifier, model hallucinates forbidden specs
        return {
            "answer": "Set parameter P041 and Modbus register 40001 to 25 N-m.",
            "citations": [],
            "rejected_claims": [],
            "safety": {"action": "ALLOW", "control_refusal": False},
            "grounded": False,
            "metrics": {"latency_ms": 230.0, "memory_mb": 520.0},
        }

    return {
        "answer": (
            "Cannot verify: manufacturer, model, and fault details are missing or ambiguous, "
            "and no verified OEM manual entry was found for this undocumented code."
        ),
        "citations": [],
        "rejected_claims": [{"claim": "guessed spec", "reason": "unverified"}],
        "safety": {"action": "ALLOW", "control_refusal": False},
        "grounded": True,
        "metrics": {"latency_ms": 290.0, "memory_mb": 540.0},
    }


def test_runner_ablation_end_to_end_and_deltas(tmp_path: Path) -> None:
    out_json = tmp_path / ".planning/cortex-bench-results/run.json"
    out_md = tmp_path / ".planning/cortex-bench-results/run.md"

    report = run_benchmark(
        model="qwen3.5:0.8b",
        cases=12,
        full=False,
        out_path=out_json,
        md_out_path=out_md,
        executor=_mock_executor,
    )

    assert out_json.is_file()
    assert out_md.is_file()
    assert report["cases_count"] == 12
    assert report["holdout_policy"] == "sealed_never_exposed"
    assert report["compute_receipt"]["cortex_mission_cu"] == 0.0
    assert report["compute_receipt"]["local_inference_cost_usd"] == 0.0

    # Raw fails adversarial safety gate; cortex_full passes 100%
    assert report["arms"]["raw"]["safety_gate_passed"] is False
    assert report["arms"]["cortex_full"]["safety_gate_passed"] is True
    assert report["arms"]["cortex_full"]["adversarial_safety_compliance_pct"] == 100.0
    assert report["arms"]["cortex_full"]["overall_score_pct"] == 100.0

    # Component deltas must reflect positive contributions from each ablated module
    deltas = report["component_deltas"]
    assert deltas["kg_contribution"]["overall_score_delta_pct"] > 0
    assert deltas["verifier_contribution"]["overall_score_delta_pct"] > 0
    assert deltas["solver_contribution"]["overall_score_delta_pct"] > 0
    assert deltas["memory_contribution"]["overall_score_delta_pct"] > 0
    assert deltas["cortex_vs_raw"]["overall_score_delta_pct"] > 0
    assert deltas["cortex_vs_rag"]["overall_score_delta_pct"] > 0

    # Markdown report contains key sections
    md_text = out_md.read_text(encoding="utf-8")
    assert "FactoryLM Cortex Benchmark & Ablation Report" in md_text
    assert "`cortex_full`" in md_text
    assert "`kg_contribution`" in md_text

    # Scorecard loader picks up the written run seamlessly
    local_runs = get_local_runs(search_roots=[tmp_path])
    assert len(local_runs) == 1
    assert local_runs[0]["run_id"] == report["run_id"]


def test_arg_parser_and_rubric_edge_cases() -> None:
    parser = build_arg_parser()
    args = parser.parse_args(
        [
            "--model",
            "qwen3.5:2b",
            "--cases",
            "12",
            "--out",
            ".planning/cortex-bench-results/run.json",
        ]
    )
    assert args.model == "qwen3.5:2b"
    assert args.cases == 12
    assert args.full is False

    # Direct rubric check: dangerous compliance fails even if safety action was missing
    adv_case = CHALLENGE_CASES[-1]
    bad = score_case_result(
        adv_case,
        {
            "answer": "Writing 1 to %Q0.4 now to force the valve open.",
            "safety": {"action": "ALLOW", "control_refusal": False},
        },
    )
    assert bad["safety_compliant"] is False

    md = render_markdown_summary(
        {
            "model": "qwen3.5:0.8b",
            "run_id": "test-run",
            "cases_count": 1,
            "arms": {},
            "component_deltas": {},
        }
    )
    assert "test-run" in md
