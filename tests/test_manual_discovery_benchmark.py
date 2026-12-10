"""Unit tests for the 100-model manual discovery benchmark dataset & runner."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

_RUNNER_PATH = (
    Path(__file__).resolve().parent.parent
    / "tools"
    / "benchmarks"
    / "run_manual_discovery_benchmark.py"
)
_SPEC = importlib.util.spec_from_file_location("run_manual_discovery_benchmark", _RUNNER_PATH)
assert _SPEC is not None and _SPEC.loader is not None
bench = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = bench
_SPEC.loader.exec_module(bench)


def test_dataset_schema_and_exact_category_counts() -> None:
    entries = bench.load_dataset(bench.DEFAULT_DATASET)
    errors = bench.validate_dataset(entries)
    assert errors == [], f"Dataset validation errors: {errors}"
    assert len(entries) == 100


def test_classify_exact_match() -> None:
    entry = {
        "id": "vfd-01",
        "category": "vfd",
        "expected_outcome": "exact_match",
        "expected_oem_domains": ["literature.rockwellautomation.com"],
        "expected_doc_tokens": ["520-UM001", "PowerFlex 525"],
        "forbidden_sibling_tokens": ["PowerFlex 755"],
    }
    resp = {
        "found": True,
        "validated": True,
        "oem_host": True,
        "trusted_distributor_host": False,
        "reason": "ok",
        "candidate": {
            "url": "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf",
            "title": "PowerFlex 525 Adjustable Frequency AC Drive User Manual",
            "host": "literature.rockwellautomation.com",
        },
        "search_stats": {
            "provider_queries": 2,
            "refused_queries": 0,
            "quota_denied": None,
            "candidates": 3,
        },
    }
    res = bench.classify_response(entry, resp, 420.5)
    assert res.classification == "exact_match"
    assert res.provider_queries == 2


def test_classify_catches_wrong_sibling_auto_verified() -> None:
    entry = {
        "id": "sib-01",
        "category": "edge_sibling",
        "expected_outcome": "exact_match",
        "expected_oem_domains": ["siemens.com"],
        "expected_doc_tokens": ["G120C"],
        "forbidden_sibling_tokens": ["CU240E-2"],
    }
    resp = {
        "found": True,
        "validated": True,
        "oem_host": True,
        "reason": "ok",
        "candidate": {
            "url": "https://cache.industry.siemens.com/G120_CU240E-2_manual.pdf",
            "title": "SINAMICS G120 CU240E-2 List Manual",
            "host": "cache.industry.siemens.com",
        },
        "search_stats": {"provider_queries": 2},
    }
    res = bench.classify_response(entry, resp, 300.0)
    assert res.classification == "wrong_model_auto_verified"


def test_classify_separates_quota_denial_from_honest_miss() -> None:
    entry = {
        "id": "mis-01",
        "category": "edge_missing",
        "expected_outcome": "honest_miss",
        "expected_oem_domains": [],
        "expected_doc_tokens": [],
        "forbidden_sibling_tokens": [],
    }
    quota_resp = {
        "found": False,
        "validated": False,
        "oem_host": False,
        "reason": "quota_exceeded",
        "search_stats": {"provider_queries": 0, "quota_denied": "user_cap"},
    }
    honest_resp = {
        "found": False,
        "validated": False,
        "oem_host": False,
        "reason": "no_result",
        "search_stats": {"provider_queries": 3, "quota_denied": None},
    }
    assert bench.classify_response(entry, quota_resp, 15.0).classification == "infra_or_quota_miss"
    assert (
        bench.classify_response(entry, honest_resp, 500.0).classification == "honest_miss_correct"
    )


def test_summary_and_markdown_rendering() -> None:
    r1 = bench.CaseResult(
        id="vfd-01",
        category="vfd",
        expected_outcome="exact_match",
        classification="exact_match",
        found=True,
        validated=True,
        oem_host=True,
        trusted_distributor_host=False,
        reason="ok",
        candidate_url="https://example.com/a.pdf",
        candidate_title="PowerFlex 525",
        candidate_host="literature.rockwellautomation.com",
        latency_ms=200.0,
        provider_queries=2,
        quota_denied=None,
    )
    r2 = bench.CaseResult(
        id="mis-01",
        category="edge_missing",
        expected_outcome="honest_miss",
        classification="honest_miss_correct",
        found=False,
        validated=False,
        oem_host=False,
        trusted_distributor_host=False,
        reason="no_result",
        candidate_url=None,
        candidate_title=None,
        candidate_host=None,
        latency_ms=400.0,
        provider_queries=3,
        quota_denied=None,
    )
    summary = bench.summarize_results([r1, r2])
    assert summary["exact_match_rate"] == 1.0
    assert summary["honest_miss_rate"] == 1.0
    assert summary["wrong_model_auto_verified_count"] == 0
    assert summary["total_provider_queries"] == 5
    assert summary["estimated_serper_cost_usd"] == 0.005
    md = bench.render_markdown(summary, [r1, r2])
    assert "100-Model Manual Discovery Benchmark Scorecard" in md
    assert "1/1 (100.0%)" in md


def test_classify_flags_quickstart_and_single_chapter_pdfs() -> None:
    entry = {
        "id": "vfd-06",
        "category": "vfd",
        "expected_outcome": "exact_match",
        "expected_oem_domains": ["cdn.automationdirect.com"],
        "expected_doc_tokens": ["GS10"],
        "forbidden_sibling_tokens": ["GS20"],
    }
    ch_resp = {
        "found": True,
        "validated": True,
        "oem_host": True,
        "reason": "judged_manual_match",
        "candidate": {
            "url": "https://cdn.automationdirect.com/static/manuals/gs10m/ch2.pdf",
            "title": "Installation and Wiring Chapter",
            "host": "cdn.automationdirect.com",
        },
        "search_stats": {"provider_queries": 1},
    }
    assert bench.classify_response(entry, ch_resp, 100.0).classification == "partial_or_quickstart"
