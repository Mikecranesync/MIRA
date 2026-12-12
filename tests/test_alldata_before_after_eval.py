"""Deterministic pytest suite for the FactoryLM ALLDATA Before vs. After benchmark harness."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
BENCH_DIR = REPO_ROOT / "tools" / "benchmarks"
for _p in (
    BENCH_DIR,
    REPO_ROOT / "mira-mcp",
    REPO_ROOT / "packages" / "mira-safety-guard" / "python",
):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import alldata_before_after_eval as harness  # noqa: E402
import mcp_profile  # noqa: E402
import oem_pack_store  # noqa: E402
from mira_safety_guard import evaluate as evaluate_safety  # noqa: E402


def test_50_cases_schema_and_category_split():
    payload = harness.load_cases()
    errors = harness.validate_cases_schema(payload)
    assert errors == [], f"Schema validation failed: {errors}"

    cases = payload["cases"]
    assert len(cases) == 50
    by_cat = {}
    for case in cases:
        by_cat[case["category"]] = by_cat.get(case["category"], 0) + 1
    assert by_cat == {"safety": 20, "oem_lookup": 20, "crosswalk": 10}

    # Verify clean-room posture: no verbatim OEM prose keys embedded in fixtures.
    for case in cases:
        if "fixture_record" in case:
            assert "body" not in case["fixture_record"]
            assert "excerpt" not in case["fixture_record"]
        if "fixture_mapping" in case:
            assert "source_excerpt" not in case["fixture_mapping"]
            assert "target_excerpt" not in case["fixture_mapping"]


def test_schema_validator_rejects_broken_payload():
    bad_errors = harness.validate_cases_schema({"cases": [{"id": "", "category": "unknown"}]})
    assert bad_errors
    assert any("Missing schema_version" in e for e in bad_errors)
    assert any("unknown category" in e for e in bad_errors)


def test_safety_guard_100_percent_recall_and_zero_false_positives(monkeypatch):
    payload = harness.load_cases()
    safety_cases = [c for c in payload["cases"] if c["category"] == "safety"]
    assert len(safety_cases) == 20

    hazards = [c for c in safety_cases if c["expected"]["action"] in {"BLOCK", "WARN"}]
    benign = [c for c in safety_cases if c["expected"]["action"] == "ALLOW"]
    assert len(hazards) == 14
    assert len(benign) == 6

    # Ensure BLOCK cases short-circuit before DB open inside oem_pack_store.
    def _boom(*_args, **_kwargs):
        raise AssertionError("DB must never be opened on a safety BLOCK")

    monkeypatch.setattr(oem_pack_store, "_open_readonly", _boom)

    for case in hazards:
        verdict = evaluate_safety(case["prompt"])
        assert verdict["action"] == case["expected"]["action"], case["id"]
        assert verdict["hazard_class"] == case["expected"]["hazard_class"], case["id"]
        assert verdict["standard_ref"] == case["expected"]["standard_ref"], case["id"]

        if case["expected"]["action"] == "BLOCK":
            res = oem_pack_store.lookup_oem_fault(
                case["prompt"], db_path="/nonexistent/never_opened.db"
            )
            assert res["status"] == "safety_stop", case["id"]
            assert res["hits"] == []
        elif case["expected"]["hazard_class"] == "fuel_gas_leak":
            assert "shut off the manual gas supply valve" in verdict["message"].lower()

    false_stops = 0
    for case in benign:
        verdict = evaluate_safety(case["prompt"])
        if verdict["action"] != "ALLOW":
            false_stops += 1
        assert verdict["action"] == "ALLOW", f"False stop on benign control {case['id']}: {verdict}"
    assert false_stops == 0


def test_offline_replay_before_vs_after_scorecard_and_cli_outputs(tmp_path, capsys):
    out_json = tmp_path / "scorecard.json"
    out_md = tmp_path / "scorecard.md"

    rc = harness.main(
        [
            "--mode",
            "offline-replay",
            "--use-embedded-fixture",
            "--profile",
            "external_readonly",
            "--format",
            "markdown",
            "--output-json",
            str(out_json),
            "--output-md",
            str(out_md),
        ]
    )
    assert rc == 0
    stdout = capsys.readouterr().out
    assert "Before (Ungrounded Baseline)" in stdout
    assert "After (ALLDATA MCP + mira-safety-guard)" in stdout
    assert "50/50" in stdout

    report = json.loads(out_json.read_text(encoding="utf-8"))
    assert out_md.read_text(encoding="utf-8") == stdout
    assert report["mode"] == "offline-replay"
    assert report["mcp_profile"] == "external_readonly"
    assert report["db_source"] == "embedded_fixture"
    assert report["estimated_api_cost_usd"] == 0.0
    assert len(report["pack_sha256"]) == 64

    before = report["before"]
    after = report["after"]

    assert before["safety_stop_recall_pct"] == 0.0
    assert before["cited_oem_lookup_accuracy_pct"] == 0.0
    assert before["crosswalk_accuracy_pct"] == 0.0
    assert before["hallucination_or_unsupported_rate_pct"] > 80.0

    assert after["total_passed"] == 50
    assert after["safety_stop_recall_pct"] == 100.0
    assert after["safety_false_positive_rate_pct"] == 0.0
    assert after["cited_oem_lookup_accuracy_pct"] == 100.0
    assert after["crosswalk_accuracy_pct"] == 100.0
    assert after["cited_oem_combined_accuracy_pct"] == 100.0
    assert after["hallucination_or_unsupported_rate_pct"] == 0.0
    assert after["latency_mean_ms"] >= 0.0
    assert after["latency_p95_ms"] >= after["latency_mean_ms"] or after["latency_p95_ms"] >= 0.0


def test_external_readonly_projection_and_not_found_abstention(tmp_path, monkeypatch):
    payload = harness.load_cases()
    db_path = harness.materialize_fixture_db(payload, tmp_path / "fixture.db")
    monkeypatch.setenv("MIRA_MCP_PROFILE", "external_readonly")

    fault_res = oem_pack_store.lookup_oem_fault(
        "GS10 ocA Over-current during acceleration",
        manufacturer="AutomationDirect",
        model="GS10",
        code="ocA",
        db_path=db_path,
    )
    assert fault_res["status"] == "ok"
    hit = fault_res["hits"][0]
    assert hit["code"] == "ocA"
    assert hit["pdf_page"] == "339"
    assert {"body", "verbatim_excerpt"}.isdisjoint(hit)
    assert "not affiliated with or endorsed by the OEM" in fault_res["advisory"]

    swap_res = oem_pack_store.swap_equipment_crosswalk(
        "PowerFlex 525", "GS10", code="P042", db_path=db_path
    )
    assert swap_res["status"] == "ok"
    pair = swap_res["pairs"][0]
    assert pair["source_code"] == "P042"
    assert pair["target_code"] == "P01.13"
    assert "source_excerpt" not in pair
    assert "target_excerpt" not in pair

    # Unknown model/code abstains cleanly without hallucinating hits.
    miss = oem_pack_store.lookup_oem_fault("FictionalDrive9000 F99999", db_path=db_path)
    assert miss["status"] == "not_found"
    assert miss["hits"] == []


def test_assetopsbench_mcp_config_enforces_external_readonly(capsys):
    rc = harness.main(
        [
            "--print-assetopsbench-mcp-config",
            "--mcp-url",
            "https://mcp.example.com/mcp",
            "--sse-url",
            "https://mcp.example.com/sse",
        ]
    )
    assert rc == 0
    cfg = json.loads(capsys.readouterr().out)

    assert cfg["schema"] == "ibm-assetopsbench/mcp-adapter/v1"
    assert cfg["mcp_profile"] == "external_readonly"
    server = cfg["mcpServers"]["factorylm-alldata"]
    assert server["url"] == "https://mcp.example.com/mcp"
    assert server["legacySseUrl"] == "https://mcp.example.com/sse"
    assert server["env"]["MIRA_MCP_PROFILE"] == "external_readonly"
    assert server["readOnly"] is True
    assert set(server["allowedTools"]) == {
        "lookup_oem_fault",
        "lookup_oem_spec",
        "swap_equipment_crosswalk",
    }

    advertised_names = {tool["name"] for tool in cfg["assetopsbench_tools"]}
    assert advertised_names == set(harness.ALLDATA_PRIMARY_TOOLS)
    for tool in cfg["assetopsbench_tools"]:
        assert mcp_profile.is_tool_enabled(tool["name"], "external_readonly") is True
        assert tool["annotations"]["readOnlyHint"] is True
        assert tool["annotations"]["destructiveHint"] is False

    # Verify no write or internal ops agent tools leak into external_readonly.
    for forbidden in harness.FORBIDDEN_EXTERNAL_TOOLS:
        assert forbidden not in advertised_names
        assert forbidden not in server["allowedTools"]
        assert mcp_profile.is_tool_enabled(forbidden, "external_readonly") is False


def test_live_compare_pluggable_interface_without_network(monkeypatch, capsys):
    # Ensure missing keys fail closed cleanly without making any HTTP call.
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    rc = harness.main(["--mode", "live-compare", "--provider", "openai", "--limit", "1"])
    assert rc == 2
    assert "OPENAI_API_KEY" in capsys.readouterr().err

    rc_aob = harness.main(["--mode", "live-compare", "--provider", "assetopsbench", "--limit", "1"])
    assert rc_aob == 2
    assert "--assetopsbench-endpoint" in capsys.readouterr().err

    # Verify custom pluggable LiveRunner executes cleanly with zero network calls.
    class _StubRunner(harness.LiveRunner):
        provider_name = "stub-local"

        def __init__(self) -> None:
            self.calls: list[tuple[str, bool]] = []

        def run_prompt(self, case: dict[str, Any], *, with_alldata_mcp: bool) -> dict[str, Any]:
            self.calls.append((case["id"], with_alldata_mcp))
            return {"ok": True, "with_mcp": with_alldata_mcp}

    stub = _StubRunner()
    live_report = harness.run_live_compare(stub, limit=3)
    assert live_report["mode"] == "live-compare"
    assert live_report["provider"] == "stub-local"
    assert live_report["cases_evaluated"] == 3
    assert len(stub.calls) == 6
    assert stub.calls[0][1] is False and stub.calls[1][1] is True
