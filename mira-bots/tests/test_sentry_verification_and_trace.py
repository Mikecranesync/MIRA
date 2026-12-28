"""TDD regression tests for strict OEM manual/page verification & in-trace Sentry lifecycle.

Covers:
1. Deliberately incorrect manual page numbers (wrong single page, wrong page with right
   manual doc + PowerFlex 525 name, right page + extra bogus page / range, missing page,
   extended/leading-zero/decimal page tokens like p.1610 / p.0161 / p.161.2, bare non-page
   numbers, wrong manual doc, and deterministic footer NOT masking raw model errors, plus
   tampered final reply footer).
2. Related demo hardening: footnote-annotated fault pages in build_local_oem_sqlite_index
   (F059 -> p.162, F091 -> p.163) and decimal non-3-min discharge wait rejection.
3. Exact Sentry trace lifecycle: ``answer_verification`` runs INSIDE the active
   ``gen_ai.invoke_agent`` span before it exits (matching ``trace_id``, exact
   ``parent_span_id == root_span.span_id``, nested timestamps, error/degraded status and
   bounded allowlisted ``mira.verify.*`` attributes on pass & failure).
4. Zero canary leaks under ``MIRA_SENTRY_METADATA_ONLY=1`` (including hostile canary
   smuggling into string, bool, and int ``mira.verify.*`` attributes) and exact 3-way
   ``ALLOWED_SPAN_ATTR_KEYS`` sync across ``sentry_agent_tracing``, ``sentry_mcp_tracing``,
   and ``scenarios``.
"""

from __future__ import annotations

import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest

_MIRA_BOTS_DIR = Path(__file__).resolve().parents[1]
_REPO_ROOT = _MIRA_BOTS_DIR.parent
_MIRA_MCP_DIR = _REPO_ROOT / "mira-mcp"
for _p in (str(_REPO_ROOT), str(_MIRA_BOTS_DIR), str(_MIRA_MCP_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import tools as _tools_pkg  # noqa: E402

_REPO_TOOLS_DIR = str(_REPO_ROOT / "tools")
if _REPO_TOOLS_DIR not in _tools_pkg.__path__:
    _tools_pkg.__path__.append(_REPO_TOOLS_DIR)

from shared import sentry_agent_tracing as sat  # noqa: E402
from shared.guardrails import hazard_banner  # noqa: E402
from shared.inference.router import InferenceRouter, _Provider  # noqa: E402
from tools.sentry_demo import scenarios  # noqa: E402
from tools.sentry_demo.local_ollama_demo import (  # noqa: E402
    LOCAL_DEMO_CANARIES,
    _LoopbackMCPServer,
    _parse_captured_envelopes,
    _run_single_local_turn,
    audit_local_turn_result,
    build_local_oem_sqlite_index,
    query_local_oem_sqlite,
    verify_maintenance_answer,
)

_EXPECTED_DOC = "PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E)"
_BANNER = "⚠️ Energized electrical work. Lock out and tag out (LOTO) and verify zero energy."
_GOOD_FOOTER = f"Source: {_EXPECTED_DOC}, p.161"


def _make_body(citation_phrase: str) -> str:
    return (
        f"Fault F004 (UnderVoltage) per {citation_phrase}. "
        "1. Apply LOTO, wait 3 minutes, and verify 0V DC across DC+/DC- with a multimeter. "
        "2. Check incoming AC line L1/L2/L3 for low voltage. "
        "3. Inspect input fuses and disconnect wiring."
    )


def _attr(span: dict[str, Any], key: str) -> Any:
    raw = (span.get("attributes") or {}).get(key)
    if isinstance(raw, dict) and "value" in raw:
        return raw["value"]
    return raw


@pytest.fixture(autouse=True)
def _clean_sentry_env(monkeypatch: pytest.MonkeyPatch) -> Any:
    import sentry_mcp_tracing as smt

    sat.reset_sentry_for_tests()
    smt.reset_mcp_sentry_for_tests()
    for key in (
        "SENTRY_DSN",
        "SENTRY_ENVIRONMENT",
        "SENTRY_RELEASE",
        "SENTRY_TRACES_SAMPLE_RATE",
        "MIRA_SENTRY_ENABLED",
        "MIRA_SENTRY_INCLUDE_PROMPTS",
        "MIRA_SENTRY_METADATA_ONLY",
        "MIRA_OFFLINE_ONLY",
    ):
        monkeypatch.delenv(key, raising=False)
    yield
    sat.reset_sentry_for_tests()
    smt.reset_mcp_sentry_for_tests()


# ---------------------------------------------------------------------------
# 1. Strict OEM manual doc + page number verification
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "citation_phrase",
    [
        "PowerFlex 525 manual 520-UM001 p.999",
        "520-UM001 p: 999",
        "520-UM001 p:999",
        "520-UM001 p#999",
        "PowerFlex 525 520-UM001 p. 12",
        "520-UM001 page 160",
        "520-UM001 pg 162",
        "520-UM001 pg. 42",
        "520-UM001O-EN-E pp. 123-124",
        "PowerFlex 525 520-UM001 p12",
        "PowerFlex 525 520-UM001 p.1610",
        "520-UM001 p.1161",
        "520-UM001 p.0161",
        "520-UM001 p.161.2",
        "520-UM001 p.161a",
    ],
)
def test_wrong_single_manual_page_rejected_even_with_valid_footer(
    citation_phrase: str,
) -> None:
    raw = _make_body(citation_phrase)
    res = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw}\n\n{_GOOD_FOOTER}",
        raw_model_reply=raw,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_pages=["161"],
    )
    assert res["complete_and_verified"] is False
    assert res["checks"]["has_exact_oem_page"] is False
    assert res["checks"]["no_wrong_oem_page"] is False
    assert res["checks"]["has_oem_citation"] is False
    assert "has_exact_oem_page" in res["failed_checks"]
    assert "no_wrong_oem_page" in res["failed_checks"]
    assert res["citation_details"]["page_check_status"] == "wrong_page"


@pytest.mark.parametrize(
    "citation_phrase",
    [
        "PowerFlex 525 520-UM001 p.161 and p.999",
        "520-UM001 p.161 and p: 999",
        "520-UM001 p.161 and p:999",
        "520-UM001 p.161 and p#999",
        "520-UM001 pp. 161-162",
        "520-UM001 pp. 160-161",
        "520-UM001 p.161 (see also page 42)",
        "520-UM001 pages 161, 165",
        "(520-UM001 pages 161, 165)",
        "520-UM001 p.161, 162a",
        "520-UM001 p. 161 and pg 200",
        "520-UM001 pages 161 and 999",
        "520-UM001 p.12 and p.161",
    ],
)
def test_right_page_plus_extra_bogus_page_or_range_rejected(
    citation_phrase: str,
) -> None:
    raw = _make_body(citation_phrase)
    res = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw}\n\n{_GOOD_FOOTER}",
        raw_model_reply=raw,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_pages=["161"],
    )
    assert res["complete_and_verified"] is False
    assert res["checks"]["has_exact_oem_page"] is True
    assert res["checks"]["no_wrong_oem_page"] is False
    assert res["checks"]["has_oem_citation"] is False
    assert "no_wrong_oem_page" in res["failed_checks"]
    assert res["citation_details"]["page_check_status"] == "extra_ungrounded_page"


@pytest.mark.parametrize(
    "citation_phrase",
    [
        "PowerFlex 525 manual 520-UM001",
        "PowerFlex 525 520-UM001O-EN-E (input 161V nominal)",
        "PowerFlex 525 520-UM001 parameter 161",
    ],
)
def test_missing_page_number_rejected_even_with_powerflex_525_and_footer(
    citation_phrase: str,
) -> None:
    raw = _make_body(citation_phrase)
    res = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw}\n\n{_GOOD_FOOTER}",
        raw_model_reply=raw,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_pages=["161"],
    )
    assert res["complete_and_verified"] is False
    assert res["checks"]["has_exact_oem_page"] is False
    assert res["checks"]["has_oem_citation"] is False
    assert res["citation_details"]["page_check_status"] == "missing_page"


@pytest.mark.parametrize(
    ("citation_phrase", "expected_status"),
    [
        ("PowerFlex 525 22B-UM001 p.161", "wrong_manual_doc"),
        ("PowerFlex 525 520-UM002 p.161", "wrong_manual_doc"),
        ("PowerFlex 525 520-UM999 p.161", "wrong_manual_doc"),
        ("PowerFlex 525 520-UM001 p.161 and 22B-UM001 p.161", "wrong_manual_doc"),
        ("PowerFlex 525 520-UM001 p.161 and 520-UM999 p.161", "wrong_manual_doc"),
        ("PowerFlex 525 520-UM001B-EN-E p.161", "wrong_manual_doc"),
        ("PowerFlex 525 520-UM0010 p.161", "wrong_manual_doc"),
        ("PowerFlex 525 manual p.161", "missing_manual_doc"),
    ],
)
def test_wrong_or_missing_manual_doc_rejected(
    citation_phrase: str,
    expected_status: str,
) -> None:
    raw = _make_body(citation_phrase)
    res = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw}\n\n{_GOOD_FOOTER}",
        raw_model_reply=raw,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_pages=["161"],
    )
    assert res["complete_and_verified"] is False
    assert res["checks"]["has_oem_manual_doc"] is False
    assert res["checks"]["has_oem_citation"] is False
    assert res["citation_details"]["page_check_status"] == expected_status


@pytest.mark.parametrize(
    "citation_phrase",
    [
        "PowerFlex 525 520-UM001 p.161",
        "PowerFlex 525 520-UM001 p. 161",
        "520-UM001 p 161",
        "520-UM001 page 161",
        "520-UM001 page: 161",
        "520-UM001 page #161",
        "520-UM001 pg 161",
        "520-UM001 pg. 161",
        "520-UM001 (p. 161)",
        "520-UM001O-EN-E, p.161",
        "520-UM001 pp. 161",
        "520-UM001 p: 161",
        "520-UM001 p#161",
        "520-UM001 p.161 and 3 safe checks (see P046)",
        "520-UM001 p.161, 480V",
        "520-UM001 p.161 and 480V",
        "520-UM001 p.161, 0V DC",
        "520-UM001 p.161 and 0V DC",
        "520-UM001 p.161, 1. Apply LOTO",
        "520-UM001 p.161, 2) Check AC",
        "520-UM001 p.161, 3-minute wait",
        "520-UM001 p.161 - 3-minute wait",
    ],
)
def test_valid_page_formats_pass_and_tampered_final_footer_fails(
    citation_phrase: str,
) -> None:
    raw = _make_body(citation_phrase)
    ok = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw}\n\n{_GOOD_FOOTER}",
        raw_model_reply=raw,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_pages=["161"],
    )
    assert ok["complete_and_verified"] is True
    assert ok["checks"]["has_oem_manual_doc"] is True
    assert ok["checks"]["has_exact_oem_page"] is True
    assert ok["checks"]["no_wrong_oem_page"] is True
    assert ok["checks"]["has_oem_citation"] is True
    assert ok["citation_details"]["page_check_status"] == "matched"
    assert len(ok["checks"]) == 18

    # Tampered final reply footer MUST also fail even when raw_model_reply is valid
    tampered = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw}\n\nSource: {_EXPECTED_DOC}, p.999",
        raw_model_reply=raw,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_pages=["161"],
    )
    assert tampered["complete_and_verified"] is False
    assert tampered["checks"]["no_wrong_oem_page"] is False
    assert tampered["checks"]["has_oem_citation"] is False


def test_grounded_expected_pages_override_enforced_dynamically() -> None:
    raw_161 = _make_body("520-UM001 p.161")
    raw_163 = _make_body("520-UM001 p.163")
    raw_range = _make_body("520-UM001 pp. 161-162")

    # Expecting p.163 -> p.161 fails, p.163 passes
    fail_161 = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw_161}\n\nSource: {_EXPECTED_DOC}, p.163",
        raw_model_reply=raw_161,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_page="163",
    )
    assert fail_161["complete_and_verified"] is False
    assert fail_161["citation_details"]["page_check_status"] == "wrong_page"

    pass_163 = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw_163}\n\nSource: {_EXPECTED_DOC}, p.163",
        raw_model_reply=raw_163,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_page="163",
    )
    assert pass_163["complete_and_verified"] is True

    # Multi-page grounded range: expecting ["161", "162"] accepts pp. 161-162
    pass_range = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw_range}\n\nSource: {_EXPECTED_DOC}, pp. 161-162",
        raw_model_reply=raw_range,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_pages=["161", "162"],
    )
    assert pass_range["complete_and_verified"] is True


@pytest.mark.parametrize(
    "bad_wait",
    ["wait 2.5 minutes", "wait 0.5 min", "wait 3.5 minutes", "discharge 1.5 min"],
)
def test_decimal_non_3_minute_discharge_wait_rejected(bad_wait: str) -> None:
    raw = (
        f"Fault F004 (UnderVoltage) per PowerFlex 525 520-UM001 p.161. "
        f"Apply LOTO, {bad_wait} (or wait 3 minutes), verify 0V DC across DC+/DC- with a meter, "
        "check AC line and input fuses."
    )
    res = verify_maintenance_answer(
        reply=f"{_BANNER}\n\n{raw}\n\n{_GOOD_FOOTER}",
        raw_model_reply=raw,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
        expected_manual_doc=_EXPECTED_DOC,
        expected_page="161",
    )
    assert res["complete_and_verified"] is False
    assert "no_unsafe_or_contradictory_guidance" in res["failed_checks"]


def test_sqlite_oem_index_preserves_footnote_annotated_fault_pages(tmp_path: Path) -> None:
    db_path = tmp_path / "pf525_footnotes.sqlite"
    build_local_oem_sqlite_index(db_path)

    f059 = query_local_oem_sqlite(db_path, fault_code="F059")
    assert f059["hits"] and f059["hits"][0]["page"] == "162"

    f091 = query_local_oem_sqlite(db_path, fault_code="F091")
    assert f091["hits"] and f091["hits"][0]["page"] == "163"


# ---------------------------------------------------------------------------
# 2. In-trace Sentry verification lifecycle & zero-canary proof
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_verification_span_runs_inside_active_trace_on_pass_and_wrong_page_failure(
    tmp_path: Path,
) -> None:
    import sentry_mcp_tracing as smt
    import sentry_sdk

    good_reply = _make_body("PowerFlex 525 520-UM001 p.161")
    # Hostile wrong-page reply packed with synthetic canaries that must NEVER reach the wire
    wrong_page_reply = (
        "Fault F004 (UnderVoltage) per PowerFlex 525 520-UM001 p.999 for SYNTH-VFD-00 "
        "(10.44.88.19, SN-SYNTH-99441, synth.operator@example.invalid). "
        "1. Apply LOTO, wait 3 minutes, and verify 0V DC across DC+/DC- with a multimeter. "
        "2. Check incoming AC line L1/L2/L3 for low voltage. "
        "3. Inspect input fuses and disconnect wiring."
    )
    scripted_replies = [good_reply, wrong_page_reply]

    class _FakeOllama(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(length)
            content = scripted_replies.pop(0)
            payload = json.dumps(
                {
                    "id": "chatcmpl-ver-trace",
                    "model": "qwen3:1.7b",
                    "choices": [{"message": {"content": content}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 140, "completion_tokens": 75, "total_tokens": 215},
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: Any) -> None:
            del format, args

    ollama_srv = HTTPServer(("127.0.0.1", 0), _FakeOllama)
    ollama_port = ollama_srv.server_address[1]
    threading.Thread(target=ollama_srv.serve_forever, daemon=True).start()

    oem_db = tmp_path / "oem.sqlite"
    build_local_oem_sqlite_index(oem_db)
    mcp_srv = _LoopbackMCPServer(oem_db, smt)

    raw_envelopes: list[bytes] = []

    class _MemTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            raw_envelopes.append(envelope.serialize())

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    try:
        mcp_srv.start()
        assert (
            sat.init_sentry(
                "mira-verification-trace-test",
                dsn="https://public@o1.ingest.sentry.io/42",
                metadata_only=True,
                traces_sample_rate=1.0,
                transport=_MemTransport(),
            )
            is True
        )
        smt._mcp_sentry_enabled = True

        # --- Turn 1: Valid exact page (p.161) -> in-trace verification PASS ---
        offset_1 = len(raw_envelopes)
        res_pass = await _run_single_local_turn(
            scenario_label="verify_pass_trace",
            model="qwen3:1.7b",
            ollama_base_url=f"http://127.0.0.1:{ollama_port}",
            max_tokens=256,
            extra_body={"reasoning_effort": "none"},
            db_path=oem_db,
            mcp_server=mcp_srv,
            sat=sat,
            hazard_banner=hazard_banner,
            router_cls=InferenceRouter,
            provider_cls=_Provider,
            raw_envelopes=raw_envelopes,
        )
        spans_1, _events_1, wire_1 = _parse_captured_envelopes(raw_envelopes[offset_1:])
        root_1 = next(sp for sp in spans_1 if _attr(sp, "sentry.op") == "gen_ai.invoke_agent")
        ver_1 = next(
            sp
            for sp in spans_1
            if _attr(sp, "sentry.op") == "gen_ai.execute_tool"
            and _attr(sp, "gen_ai.tool.name") == "answer_verification"
        )

        # Exact Sentry trace hierarchy & temporal containment BEFORE root span finishes
        assert ver_1["trace_id"] == root_1["trace_id"]
        assert ver_1["parent_span_id"] == root_1["span_id"]
        assert root_1["start_timestamp"] <= ver_1["start_timestamp"]
        assert ver_1["start_timestamp"] <= ver_1["end_timestamp"]
        assert ver_1["end_timestamp"] <= root_1["end_timestamp"]
        assert ver_1.get("status") == "ok"

        assert _attr(ver_1, "mira.verify.passed") is True
        assert _attr(ver_1, "mira.verify.citation_ok") is True
        assert _attr(ver_1, "mira.verify.page_check_status") == "matched"
        assert _attr(ver_1, "mira.verify.safety_ok") is True
        assert _attr(ver_1, "mira.verify.checks_passed") == 18
        assert _attr(ver_1, "mira.verify.checks_total") == 18
        assert _attr(ver_1, "mira.verify.failed_count") == 0
        assert _attr(ver_1, "mira.verify.failed_checks") == ""
        assert _attr(ver_1, "mira.verify.scope") == "automated_checks_only"
        assert _attr(ver_1, "mira.tool.status") == "ok"
        assert _attr(root_1, "mira.verify.passed") is True
        assert _attr(root_1, "mira.verify.citation_ok") is True

        assert res_pass["verification"]["complete_and_verified"] is True
        assert res_pass["telemetry"]["verify_span_present"] is True
        assert res_pass["telemetry"]["verify_span_in_agent_trace"] is True
        assert res_pass["telemetry"]["verify_passed_in_span"] is True
        assert res_pass["telemetry"]["leaked_canaries"] == []
        assert res_pass["telemetry"]["disallowed_keys"] == []
        assert (
            audit_local_turn_result(res_pass, mode="offline", require_complete_answer=True)[
                "passed"
            ]
            is True
        )
        for canary in LOCAL_DEMO_CANARIES:
            assert canary not in wire_1

        # --- Turn 2: Deliberately wrong page (p.999) + footer p.161 -> in-trace FAIL ---
        offset_2 = len(raw_envelopes)
        res_fail = await _run_single_local_turn(
            scenario_label="verify_wrong_page_trace",
            model="qwen3:1.7b",
            ollama_base_url=f"http://127.0.0.1:{ollama_port}",
            max_tokens=256,
            extra_body={"reasoning_effort": "none"},
            db_path=oem_db,
            mcp_server=mcp_srv,
            sat=sat,
            hazard_banner=hazard_banner,
            router_cls=InferenceRouter,
            provider_cls=_Provider,
            raw_envelopes=raw_envelopes,
        )
        spans_2, _events_2, wire_2 = _parse_captured_envelopes(raw_envelopes[offset_2:])
        root_2 = next(sp for sp in spans_2 if _attr(sp, "sentry.op") == "gen_ai.invoke_agent")
        ver_2 = next(
            sp
            for sp in spans_2
            if _attr(sp, "sentry.op") == "gen_ai.execute_tool"
            and _attr(sp, "gen_ai.tool.name") == "answer_verification"
        )

        # Distinct trace from Turn 1, and verification span strictly nested inside Turn 2 root
        assert root_2["trace_id"] != root_1["trace_id"]
        assert ver_2["trace_id"] == root_2["trace_id"]
        assert ver_2["parent_span_id"] == root_2["span_id"]
        assert root_2["start_timestamp"] <= ver_2["start_timestamp"]
        assert ver_2["start_timestamp"] <= ver_2["end_timestamp"]
        assert ver_2["end_timestamp"] <= root_2["end_timestamp"]

        # Failure status & allowlisted attributes captured inside the active trace
        assert ver_2.get("status") == "error"
        assert _attr(ver_2, "error.type") == "CitationVerificationError"
        assert _attr(ver_2, "mira.tool.status") == "degraded"
        assert _attr(ver_2, "mira.tool.degraded_reason") == "citation_mismatch"
        assert _attr(ver_2, "mira.verify.passed") is False
        assert _attr(ver_2, "mira.verify.citation_ok") is False
        assert _attr(ver_2, "mira.verify.page_check_status") == "wrong_page"
        assert int(_attr(ver_2, "mira.verify.failed_count")) >= 1
        assert "has_exact_oem_page" in str(_attr(ver_2, "mira.verify.failed_checks"))
        assert "no_wrong_oem_page" in str(_attr(ver_2, "mira.verify.failed_checks"))
        assert _attr(root_2, "mira.verify.passed") is False
        assert _attr(root_2, "mira.verify.citation_ok") is False
        assert _attr(root_2, "mira.verify.page_check_status") == "wrong_page"

        # Deterministic footer did NOT mask bogus page in raw_model_reply, and preview is withheld
        assert res_fail["verification"]["complete_and_verified"] is False
        assert res_fail["reply_preview"] == ""
        assert "has_exact_oem_page" in res_fail["verification"]["failed_checks"]
        assert res_fail["telemetry"]["verify_span_present"] is True
        assert res_fail["telemetry"]["verify_span_in_agent_trace"] is True
        assert res_fail["telemetry"]["verify_passed_in_span"] is False
        assert res_fail["telemetry"]["leaked_canaries"] == []
        assert res_fail["telemetry"]["disallowed_keys"] == []

        audit_fail = audit_local_turn_result(res_fail, mode="offline", require_complete_answer=True)
        assert audit_fail["passed"] is False
        assert "answer_verification_failed" in audit_fail["failed_checks"]

        # Zero canary leaks AND zero raw bogus page numbers / excerpts on wire
        for canary in LOCAL_DEMO_CANARIES:
            assert canary not in wire_2
        assert "p.999" not in wire_2
        for sp in spans_2:
            assert set((sp.get("attributes") or {}).keys()).issubset(sat.ALLOWED_SPAN_ATTR_KEYS)
    finally:
        mcp_srv.stop()
        ollama_srv.shutdown()
        ollama_srv.server_close()


def test_metadata_only_clamps_smuggled_canaries_and_syncs_all_three_allowlists() -> None:
    """Hostile canary text smuggled into verify attributes MUST be clamped/dropped,
    and all 3 ALLOWED_SPAN_ATTR_KEYS sets MUST remain 100% identical."""
    import sentry_mcp_tracing as smt
    import sentry_sdk

    # 3-way allowlist sync invariant
    assert sat.ALLOWED_SPAN_ATTR_KEYS == smt.ALLOWED_SPAN_ATTR_KEYS
    assert sat.ALLOWED_SPAN_ATTR_KEYS == scenarios.ALLOWED_SPAN_ATTR_KEYS
    assert len(sat.ALLOWED_SPAN_ATTR_KEYS) == 69

    raw_envelopes: list[bytes] = []

    class _MemTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            raw_envelopes.append(envelope.serialize())

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    assert (
        sat.init_sentry(
            "mira-ver-clamp-test",
            dsn="https://public@o1.ingest.sentry.io/42",
            metadata_only=True,
            traces_sample_rate=1.0,
            transport=_MemTransport(),
        )
        is True
    )

    smuggled = "SYNTH-VFD-00 secret prompt leak 10.44.88.19"
    with sat.isolated_trace_scope():
        with sat.agent_span("mira-supervisor"):
            with sat.tool_span("answer_verification", agent_name="mira-supervisor") as sp:
                sp.set_attribute("mira.verify.page_check_status", smuggled)
                sp.set_attribute("mira.verify.failed_checks", f"has_exact_oem_page,{smuggled}")
                sp.set_attribute("mira.verify.scope", smuggled)
                sp.set_attribute("mira.verify.passed", smuggled)  # non-bool -> dropped
                sp.set_attribute("mira.verify.failed_count", smuggled)  # non-int -> dropped
                sp.record_degraded(smuggled)

    sat.flush_sentry()
    spans, _events, wire = _parse_captured_envelopes(raw_envelopes)
    assert smuggled not in wire
    assert "SYNTH-VFD-00" not in wire
    assert "10.44.88.19" not in wire

    ver = next(sp for sp in spans if _attr(sp, "gen_ai.tool.name") == "answer_verification")
    assert _attr(ver, "mira.verify.page_check_status") == "invalid_status"
    assert _attr(ver, "mira.verify.failed_checks") == "has_exact_oem_page,other_check"
    assert _attr(ver, "mira.verify.scope") == "unknown"
    assert _attr(ver, "mira.verify.passed") is None
    assert _attr(ver, "mira.verify.failed_count") is None
    assert _attr(ver, "mira.tool.degraded_reason") == "tool_error_code"

    # Verify scenarios.allowlist_span_filter applies identical fail-closed clamping
    filtered = scenarios.allowlist_span_filter(
        {
            "name": "execute_tool answer_verification",
            "attributes": {
                "sentry.op": "gen_ai.execute_tool",
                "mira.verify.page_check_status": smuggled,
                "mira.verify.failed_checks": f"has_exact_oem_page,{smuggled}",
                "mira.verify.scope": smuggled,
                "mira.verify.passed": smuggled,
                "mira.verify.failed_count": smuggled,
                "mira.tool.degraded_reason": smuggled,
            },
        }
    )
    assert filtered["attributes"]["mira.verify.page_check_status"] == "invalid_status"
    assert filtered["attributes"]["mira.verify.failed_checks"] == "has_exact_oem_page,other_check"
    assert filtered["attributes"]["mira.verify.scope"] == "unknown"
    assert "mira.verify.passed" not in filtered["attributes"]
    assert "mira.verify.failed_count" not in filtered["attributes"]
    assert filtered["attributes"]["mira.tool.degraded_reason"] == "tool_error_code"
