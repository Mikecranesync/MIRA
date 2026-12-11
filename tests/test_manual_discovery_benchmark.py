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


# ── #6475 round 1 review findings ────────────────────────────────────────────

import io
import json
import socket


def _row(case_id: str) -> dict:
    return next(e for e in bench.load_dataset(bench.DEFAULT_DATASET) if e["id"] == case_id)


def _found(url: str, title: str, host: str, *, oem_host: bool = True) -> dict:
    return {
        "found": True,
        "validated": True,
        "oem_host": oem_host,
        "reason": "ok",
        "candidate": {"url": url, "title": title, "host": host},
        "search_stats": {"provider_queries": 1},
    }


_SIEMENS_DATASHEET = _found(
    "https://support.industry.siemens.com/teddatasheet/?caller=SIOS&format=pdf&language=en&mlfbs=6SE6440-2UD22-2BA1",
    "Data sheet for MICROMASTER 440 - Article No. : 6SE6440-2UD22-2BA1",
    "support.industry.siemens.com",
)
_SIEMENS_MANUAL = _found(
    "https://support.industry.siemens.com/cs/attachments/24294529/440_OPI_en_0106.pdf",
    "MICROMASTER 440 Operating Instructions",
    "support.industry.siemens.com",
)
_ABB_CATALOG = _found(
    "https://library.e.abb.com/public/6a4d8bfaa4164304ac9f6a1bab84d7d9/ACS580_catalog_3AUA0000145061_RevN_EN_28-9-2022_lowres.pdf",
    "ABB general purpose drives ACS580, 0.75 to 500 kW",
    "library.e.abb.com",
)
_ABB_MANUAL = _found(
    "https://library.e.abb.com/public/1234/EN_ACS580_01_HW_M.pdf",
    "ACS580-01 Hardware Manual",
    "library.e.abb.com",
)


def test_f2_datasheets_and_catalogs_are_not_exact_manual_matches() -> None:
    cases = [("vfd-12", _SIEMENS_DATASHEET, _SIEMENS_MANUAL), ("vfd-13", _ABB_CATALOG, _ABB_MANUAL)]
    results = []
    for case_id, non_manual, manual in cases:
        assert (
            bench.classify_response(_row(case_id), non_manual, 1.0).classification
            == "non_manual_document"
        )
        # control: the full manual for the same row still scores
        assert bench.classify_response(_row(case_id), manual, 1.0).classification == "exact_match"
        results.append(bench.classify_response(_row(case_id), non_manual, 1.0))
    assert bench.summarize_results(results)["exact_match_numerator"] == 0


def test_f2_a_manual_that_mentions_a_catalog_number_is_still_a_manual() -> None:
    resp = _found(
        "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf",
        "PowerFlex 525 User Manual, Catalog Number 25B",
        "literature.rockwellautomation.com",
    )
    assert bench.classify_response(_row("vfd-01"), resp, 1.0).classification == "exact_match"


def test_f4_part_only_cases_score_the_document_without_oem_trust() -> None:
    row = _row("amb-01")
    assert row["manufacturer"] is None and row["expected_outcome"] == "exact_match"
    right = _found(
        "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf",
        "PowerFlex 525 Adjustable Frequency AC Drive User Manual",
        "literature.rockwellautomation.com",
        oem_host=False,
    )
    wrong = _found(
        "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/750-um001_-en-p.pdf",
        "PowerFlex 755 Drives User Manual",
        "literature.rockwellautomation.com",
        oem_host=False,
    )
    unvalidated = {**right, "validated": False}
    good = bench.classify_response(row, right, 1.0)
    assert good.classification == "correct_document_reviewable"
    assert bench.classify_response(row, wrong, 1.0).classification == "wrong_document_reviewable"
    assert bench.classify_response(row, unvalidated, 1.0).classification == "unvalidated_candidate"
    summary = bench.summarize_results([good, bench.classify_response(row, wrong, 1.0)])
    assert (summary["exact_match_numerator"], summary["exact_match_denominator"]) == (1, 2)
    assert (
        "`amb-01` | `edge_ambiguous` | `correct_document_reviewable`"
        not in bench.render_markdown(summary, [good])
    )


def test_f4_control_a_named_make_still_needs_the_oem_host() -> None:
    resp = {**_SIEMENS_MANUAL, "oem_host": False}
    assert (
        bench.classify_response(_row("vfd-12"), resp, 1.0).classification == "unvalidated_candidate"
    )


def test_f5_default_live_timeout_covers_the_endpoint_budget(monkeypatch, tmp_path) -> None:
    body = json.dumps(_SIEMENS_MANUAL).encode("utf-8")
    seen: list[float] = []

    class _Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def fake_urlopen(req, timeout):
        seen.append(timeout)
        # The endpoint may take 10 s (request-link probe) + 50 s (search) to answer.
        if timeout < 60:
            raise socket.timeout("timed out")
        return _Resp(body)

    monkeypatch.setattr(bench.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setenv("MANUAL_DISCOVERY_API_KEY", "test-key")
    out = tmp_path / "out.json"
    assert (
        bench.main(
            ["--live", "--base-url", "http://bench.test", "--limit", "1", "--out-json", str(out)]
        )
        == 0
    )
    assert seen and seen[0] >= 60
    result = json.loads(out.read_text())["results"][0]
    assert result["classification"] != "infra_or_quota_miss"
    assert result["found"] is True
