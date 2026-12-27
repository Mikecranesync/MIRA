"""Wave 2 TDD tests for live Supervisor (engine.py) in-trace exact-page validation.

Proves:
1. Single source of truth: ``shared.citation_verifier`` owns all citation/page regexes;
   ``tools.sentry_demo.local_ollama_demo`` imports it with zero duplicated regex definitions.
2. Live ``Supervisor.process_full()`` emits ``execute_tool answer_verification`` INSIDE the
   active ``invoke_agent mira-supervisor`` span before it finishes (exact ``trace_id``,
   ``parent_span_id == root.span_id``, nested timestamps) across:
   - Grounded RAG turn with matching exact page -> ``page_check_status="matched"``, OK
   - Grounded RAG turn with wrong page, extra/range page, wrong manual doc, or missing page
     (even when a deterministic footer appends the valid page) -> ``status="error"``,
     ``mira.tool.status="degraded"``, ``mira.tool.degraded_reason="citation_mismatch"``,
     ``error.type="CitationVerificationError"``, while preserving ADR-0040 non-blocking reply
   - ADR-0040 general help with NO grounded manual page context -> ``not_applicable`` (OK)
     when uncited, and ``ungrounded_page_citation`` (error/degraded) when a page is fabricated
   - Drive-pack fast-path turn -> ``page_check_status="matched"``, OK
3. Zero canary leaks under ``MIRA_SENTRY_METADATA_ONLY=1`` and 3-way enum/allowlist sync.
"""

from __future__ import annotations

import inspect
import json
import sys
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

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

from shared import citation_verifier as cv  # noqa: E402
from shared import sentry_agent_tracing as sat  # noqa: E402
from shared.engine import Supervisor  # noqa: E402
from shared.inference.router import _Provider  # noqa: E402
from tools.sentry_demo import local_ollama_demo, scenarios  # noqa: E402


def _attr(span: dict[str, Any], key: str) -> Any:
    raw = (span.get("attributes") or {}).get(key)
    if isinstance(raw, dict) and "value" in raw:
        return raw["value"]
    return raw


def _parse_envelopes(raw_envelopes: list[bytes]) -> tuple[list[dict[str, Any]], str]:
    spans: list[dict[str, Any]] = []
    parts: list[str] = []
    for raw in raw_envelopes:
        text = raw.decode("utf-8", errors="replace")
        parts.append(text)
        lines = text.splitlines()
        idx = 1
        while idx + 1 < len(lines):
            try:
                hdr = json.loads(lines[idx])
                body = json.loads(lines[idx + 1])
            except json.JSONDecodeError:
                idx += 1
                continue
            if hdr.get("type") == "span" and isinstance(body, dict):
                items = body.get("items") if isinstance(body.get("items"), list) else [body]
                spans.extend(sp for sp in items if isinstance(sp, dict))
            idx += 2
    return spans, "\n".join(parts)


def _fake_http_resp(content: str) -> MagicMock:
    resp = MagicMock()
    resp.raise_for_status = MagicMock()
    resp.json = MagicMock(
        return_value={
            "id": "chatcmpl-engine-ver",
            "model": "gpt-5.4-mini",
            "choices": [{"message": {"content": content}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 160, "completion_tokens": 45, "total_tokens": 205},
        }
    )
    return resp


class _QueuedClient:
    def __init__(self, responses: list[Any]) -> None:
        self._responses = responses

    async def __aenter__(self) -> _QueuedClient:
        return self

    async def __aexit__(self, *_args: Any) -> bool:
        return False

    async def post(self, *_args: Any, **_kwargs: Any) -> Any:
        return self._responses.pop(0)


@pytest.fixture(autouse=True)
def _clean_sentry(monkeypatch: pytest.MonkeyPatch) -> Any:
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


def _init_wire_sentry() -> list[bytes]:
    import sentry_sdk

    raw_envelopes: list[bytes] = []

    class _MemTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            raw_envelopes.append(envelope.serialize())

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    assert (
        sat.init_sentry(
            "mira-engine-wave2-test",
            dsn="https://public@o1.ingest.sentry.io/42",
            metadata_only=True,
            traces_sample_rate=1.0,
            transport=_MemTransport(),
        )
        is True
    )
    return raw_envelopes


def _build_supervisor(tmp_path: Path, name: str) -> Supervisor:
    sup = Supervisor(
        db_path=str(tmp_path / f"{name}.db"),
        openwebui_url="http://offline.invalid:8080",
        api_key="offline-test",
        collection_id="",
        tenant_id="tenant-wave2",
    )
    sup.router.enabled = True
    sup.router.providers = [
        _Provider(
            name="openai",
            api_url="https://offline.invalid/v1/chat/completions",
            api_key="sk-offline-test",
            model="gpt-5.4-mini",
        )
    ]
    sup.rag.router = sup.router
    return sup


def test_single_source_of_truth_and_three_way_enum_parity() -> None:
    import sentry_mcp_tracing as smt

    demo_src = inspect.getsource(local_ollama_demo)
    assert "_PAGE_CITATION_RE =" not in demo_src
    assert "_MANUAL_PUB_TOKEN_RE =" not in demo_src
    assert "from shared.citation_verifier import" in demo_src

    # 3-way parity across agent, mcp, and demo allowlists & clamping enums
    assert (
        sat.ALLOWED_SPAN_ATTR_KEYS == smt.ALLOWED_SPAN_ATTR_KEYS == scenarios.ALLOWED_SPAN_ATTR_KEYS
    )
    assert len(sat.ALLOWED_SPAN_ATTR_KEYS) == 69
    assert (
        sat._SAFE_PAGE_CHECK_STATUSES
        == smt._SAFE_PAGE_CHECK_STATUSES
        == scenarios._SAFE_PAGE_CHECK_STATUSES
    )
    assert len(sat._SAFE_PAGE_CHECK_STATUSES) == 10
    assert {"not_applicable", "ungrounded_page_citation"} <= sat._SAFE_PAGE_CHECK_STATUSES
    assert sat._SAFE_VERIFY_SCOPES == smt._SAFE_VERIFY_SCOPES == scenarios._SAFE_VERIFY_SCOPES
    assert sat._SAFE_VERIFY_SCOPES == frozenset({"automated_checks_only", "engine_citation_check"})
    assert (
        sat._SAFE_VERIFY_CHECK_NAMES
        == smt._SAFE_VERIFY_CHECK_NAMES
        == scenarios._SAFE_VERIFY_CHECK_NAMES
    )
    assert len(sat._SAFE_VERIFY_CHECK_NAMES) == 20
    assert "no_ungrounded_page_citation" in sat._SAFE_VERIFY_CHECK_NAMES


def test_extract_grounded_evidence_reads_all_production_chunk_and_citation_shapes() -> None:
    evidence = {
        "chunks": [
            {
                "manual_doc": "PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E)",
                "source_page": 161,
            },
            {
                "source": "520-UM001O-EN-E.pdf",
                "metadata": {"page_num": "162", "document": "520-UM001O-EN-E"},
            },
        ],
        "kb_status": {
            "citations": [
                {"doc": "520-UM001O-EN-E", "page_num": 163},
            ]
        },
        "raw_model_reply": "Fault F004 per 520-UM001 p.161.",
    }
    extracted = cv.extract_grounded_evidence(evidence)
    assert extracted["expected_pages"] == ["161", "162", "163"]
    assert any("520-UM001O-EN-E" in d for d in extracted["expected_manual_docs"])
    assert extracted["raw_model_reply"] == "Fault F004 per 520-UM001 p.161."


@pytest.mark.asyncio
async def test_engine_process_full_valid_page_emits_passing_in_trace_verification_span(
    tmp_path: Path,
) -> None:
    raw_envelopes = _init_wire_sentry()
    sup = _build_supervisor(tmp_path, "engine_pass")

    grounded_chunks = [
        {
            "content": "PowerFlex 525 F004 UnderVoltage: check AC line voltage, fuses, and DC bus.",
            "similarity": 0.94,
            "source": "PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E)",
            "title": "PowerFlex 525 User Manual (520-UM001O-EN-E)",
            "manufacturer": "Rockwell Automation",
            "model_number": "PowerFlex 525",
            "metadata": {"page_num": 161, "section": "Fault Codes"},
            "retrieval_streams": ["vector", "fault_code"],
        }
    ]
    llm_json = json.dumps(
        {
            "reply": (
                "Fault F004 is UnderVoltage (520-UM001 p.161). Apply LOTO, wait 3 minutes, "
                "verify 0V DC across DC+/DC-, and inspect incoming AC line and fuses. "
                "[Source: Rockwell Automation PowerFlex 525 — Fault Codes, p. 161]"
            ),
            "next_state": "DIAGNOSIS",
            "confidence": "high",
        }
    )

    with sat.isolated_trace_scope():
        with (
            patch.object(sup.rag, "_embed_ollama", new=AsyncMock(return_value=[0.1, 0.2, 0.3])),
            patch(
                "shared.workers.rag_worker._neon_recall.recall_knowledge",
                return_value=grounded_chunks,
            ),
            patch(
                "shared.inference.router.httpx.AsyncClient",
                side_effect=lambda **_kw: _QueuedClient([_fake_http_resp(llm_json)]),
            ),
            patch.object(sup.router, "write_api_usage"),
            patch("shared.engine.push_safety_alert", new=AsyncMock(return_value=None)),
            patch("shared.engine._CRITIQUE_DISABLED", True),
            patch("shared.engine.resolve_pack", return_value=None),
            patch(
                "shared.engine.route_intent",
                new=AsyncMock(return_value={"intent": "diagnose_equipment", "confidence": 0.96}),
            ),
        ):
            result = await sup.process_full(
                "chat-pass",
                "PowerFlex 525 F004 undervoltage on line 9 10.44.88.19 SN-SYNTH-99441",
                platform="telegram",
                tenant_id="tenant-wave2",
            )

    sat.flush_sentry()
    spans, wire = _parse_envelopes(raw_envelopes)
    root = next(sp for sp in spans if _attr(sp, "sentry.op") == "gen_ai.invoke_agent")
    ver = next(
        sp
        for sp in spans
        if _attr(sp, "sentry.op") == "gen_ai.execute_tool"
        and _attr(sp, "gen_ai.tool.name") == "answer_verification"
    )

    assert ver["trace_id"] == root["trace_id"]
    assert ver["parent_span_id"] == root["span_id"]
    assert (
        root["start_timestamp"]
        <= ver["start_timestamp"]
        <= ver["end_timestamp"]
        <= root["end_timestamp"]
    )
    assert ver.get("status") == "ok"
    assert _attr(ver, "mira.tool.status") == "ok"
    assert _attr(ver, "mira.verify.passed") is True
    assert _attr(ver, "mira.verify.citation_ok") is True
    assert _attr(ver, "mira.verify.page_check_status") == "matched"
    assert _attr(ver, "mira.verify.scope") == "engine_citation_check"
    assert _attr(ver, "mira.verify.failed_count") == 0
    assert _attr(root, "mira.verify.passed") is True
    assert result["verification"]["passed"] is True
    assert result["verification"]["page_check_status"] == "matched"
    assert "10.44.88.19" not in wire
    assert "SN-SYNTH-99441" not in wire


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("llm_reply_text", "expected_status", "expected_failed_check"),
    [
        (
            "Fault F004 is UnderVoltage per 520-UM001 p.999. Check incoming AC line and fuses.",
            "wrong_page",
            "has_exact_oem_page",
        ),
        (
            "Fault F004 is UnderVoltage per 520-UM001 p.161 and p.999. Check AC line and fuses.",
            "extra_ungrounded_page",
            "no_wrong_oem_page",
        ),
        (
            "Fault F004 is UnderVoltage per 520-UM999 p.161. Check incoming AC line and fuses.",
            "wrong_manual_doc",
            "has_oem_manual_doc",
        ),
        (
            "Fault F004 is UnderVoltage. Check incoming AC line voltage and input fuses.",
            "missing_page",
            "has_exact_oem_page",
        ),
    ],
)
async def test_engine_process_full_catches_citation_errors_in_trace_without_blocking_adr0040(
    tmp_path: Path,
    llm_reply_text: str,
    expected_status: str,
    expected_failed_check: str,
) -> None:
    raw_envelopes = _init_wire_sentry()
    sup = _build_supervisor(tmp_path, f"engine_fail_{expected_status}")

    grounded_chunks = [
        {
            "content": "PowerFlex 525 F004 UnderVoltage CANARY_CHUNK_SECRET_7788: check AC line.",
            "similarity": 0.94,
            "source": "PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E)",
            "title": "PowerFlex 525 User Manual (520-UM001O-EN-E)",
            "manufacturer": "Rockwell Automation",
            "model_number": "PowerFlex 525",
            "metadata": {"page_num": 161, "section": "Fault Codes"},
            "retrieval_streams": ["vector", "fault_code"],
        }
    ]
    llm_json = json.dumps(
        {
            "reply": f"{llm_reply_text} (asset SYNTH-VFD-00 10.44.88.19)",
            "next_state": "DIAGNOSIS",
            "confidence": "high",
        }
    )

    with sat.isolated_trace_scope():
        with (
            patch.object(sup.rag, "_embed_ollama", new=AsyncMock(return_value=[0.1, 0.2, 0.3])),
            patch(
                "shared.workers.rag_worker._neon_recall.recall_knowledge",
                return_value=grounded_chunks,
            ),
            patch(
                "shared.inference.router.httpx.AsyncClient",
                side_effect=lambda **_kw: _QueuedClient([_fake_http_resp(llm_json)]),
            ),
            patch.object(sup.router, "write_api_usage"),
            patch("shared.engine.push_safety_alert", new=AsyncMock(return_value=None)),
            patch("shared.engine._CRITIQUE_DISABLED", True),
            patch("shared.engine.resolve_pack", return_value=None),
            patch(
                "shared.engine.route_intent",
                new=AsyncMock(return_value={"intent": "diagnose_equipment", "confidence": 0.96}),
            ),
        ):
            result = await sup.process_full(
                f"chat-{expected_status}",
                "PowerFlex 525 F004 on 480V drive at 10.44.88.19 SN-SYNTH-99441",
                platform="telegram",
                tenant_id="tenant-wave2",
            )

    sat.flush_sentry()
    spans, wire = _parse_envelopes(raw_envelopes)
    root = next(sp for sp in spans if _attr(sp, "sentry.op") == "gen_ai.invoke_agent")
    ver = next(
        sp
        for sp in spans
        if _attr(sp, "sentry.op") == "gen_ai.execute_tool"
        and _attr(sp, "gen_ai.tool.name") == "answer_verification"
    )

    # Strictly inside active trace BEFORE root span finishes
    assert ver["trace_id"] == root["trace_id"]
    assert ver["parent_span_id"] == root["span_id"]
    assert (
        root["start_timestamp"]
        <= ver["start_timestamp"]
        <= ver["end_timestamp"]
        <= root["end_timestamp"]
    )

    # Degraded/error in-trace telemetry caught before flush
    assert ver.get("status") == "error"
    assert _attr(ver, "mira.tool.status") == "degraded"
    assert _attr(ver, "mira.tool.degraded_reason") == "citation_mismatch"
    assert _attr(ver, "error.type") == "CitationVerificationError"
    assert _attr(ver, "mira.verify.passed") is False
    assert _attr(ver, "mira.verify.citation_ok") is False
    assert _attr(ver, "mira.verify.page_check_status") == expected_status
    assert _attr(ver, "mira.verify.scope") == "engine_citation_check"
    assert expected_failed_check in str(_attr(ver, "mira.verify.failed_checks"))
    assert _attr(root, "mira.verify.passed") is False

    # ADR-0040: never blocks or blanks live technician reply (and safety banner stays intact)
    assert result["reply"].strip() != ""
    assert result["verification"]["passed"] is False
    assert result["verification"]["page_check_status"] == expected_status

    # Zero canary leaks on wire
    for canary in (
        "CANARY_CHUNK_SECRET_7788",
        "SYNTH-VFD-00",
        "10.44.88.19",
        "SN-SYNTH-99441",
        "p.999",
    ):
        assert canary not in wire
    for sp in spans:
        assert set((sp.get("attributes") or {}).keys()).issubset(sat.ALLOWED_SPAN_ATTR_KEYS)


@pytest.mark.asyncio
async def test_engine_process_full_adr0040_no_grounded_pages_not_applicable_and_ungrounded_page(
    tmp_path: Path,
) -> None:
    raw_envelopes = _init_wire_sentry()
    sup = _build_supervisor(tmp_path, "engine_adr0040")

    pageless_chunks = [
        {
            "content": "General VFD undervoltage check: measure incoming L1/L2/L3 line voltage.",
            "similarity": 0.85,
            "source": "general_vfd_notes.txt",
            "title": "General VFD Notes",
            "manufacturer": "Rockwell Automation",
            "model_number": "PowerFlex 525",
            "metadata": {},
            "retrieval_streams": ["vector"],
        }
    ]

    # (a) Uncited general reply when chunks have no page -> not_applicable, PASS (no false alert!)
    offset_1 = len(raw_envelopes)
    general_ok_json = json.dumps(
        {
            "reply": (
                "General VFD undervoltage guidance: apply LOTO, wait for DC bus discharge, "
                "verify 0V DC, and check incoming AC line voltage and fuses."
            ),
            "next_state": "DIAGNOSIS",
            "confidence": "medium",
        }
    )
    with sat.isolated_trace_scope():
        with (
            patch.object(sup.rag, "_embed_ollama", new=AsyncMock(return_value=[0.1, 0.2, 0.3])),
            patch(
                "shared.workers.rag_worker._neon_recall.recall_knowledge",
                return_value=pageless_chunks,
            ),
            patch(
                "shared.inference.router.httpx.AsyncClient",
                side_effect=lambda **_kw: _QueuedClient([_fake_http_resp(general_ok_json)]),
            ),
            patch.object(sup.router, "write_api_usage"),
            patch("shared.engine.push_safety_alert", new=AsyncMock(return_value=None)),
            patch("shared.engine._CRITIQUE_DISABLED", True),
            patch("shared.engine.resolve_pack", return_value=None),
            patch(
                "shared.engine.route_intent",
                new=AsyncMock(return_value={"intent": "diagnose_equipment", "confidence": 0.92}),
            ),
        ):
            res_ok = await sup.process_full(
                "chat-adr-ok",
                "PowerFlex 525 tripped on undervoltage, what general checks should I run?",
                platform="telegram",
                tenant_id="tenant-wave2",
            )
    sat.flush_sentry()
    spans_1, _ = _parse_envelopes(raw_envelopes[offset_1:])
    ver_1 = next(sp for sp in spans_1 if _attr(sp, "gen_ai.tool.name") == "answer_verification")
    assert ver_1.get("status") == "ok"
    assert _attr(ver_1, "mira.verify.passed") is True
    assert _attr(ver_1, "mira.verify.page_check_status") == "not_applicable"
    assert res_ok["reply"].strip() != ""

    # (b) Fabricated page citation (p.999) when NO grounded page exists -> ungrounded_page_citation!
    offset_2 = len(raw_envelopes)
    fabricated_json = json.dumps(
        {
            "reply": "Check incoming line voltage per manual p.999 and inspect input fuses.",
            "next_state": "DIAGNOSIS",
            "confidence": "medium",
        }
    )
    with sat.isolated_trace_scope():
        with (
            patch.object(sup.rag, "_embed_ollama", new=AsyncMock(return_value=[0.1, 0.2, 0.3])),
            patch(
                "shared.workers.rag_worker._neon_recall.recall_knowledge",
                return_value=pageless_chunks,
            ),
            patch(
                "shared.inference.router.httpx.AsyncClient",
                side_effect=lambda **_kw: _QueuedClient([_fake_http_resp(fabricated_json)]),
            ),
            patch.object(sup.router, "write_api_usage"),
            patch("shared.engine.push_safety_alert", new=AsyncMock(return_value=None)),
            patch("shared.engine._CRITIQUE_DISABLED", True),
            patch("shared.engine.resolve_pack", return_value=None),
            patch(
                "shared.engine.route_intent",
                new=AsyncMock(return_value={"intent": "diagnose_equipment", "confidence": 0.92}),
            ),
        ):
            res_fab = await sup.process_full(
                "chat-adr-fab",
                "PowerFlex 525 tripped on undervoltage, what general checks should I run?",
                platform="telegram",
                tenant_id="tenant-wave2",
            )
    sat.flush_sentry()
    spans_2, wire_2 = _parse_envelopes(raw_envelopes[offset_2:])
    root_2 = next(sp for sp in spans_2 if _attr(sp, "sentry.op") == "gen_ai.invoke_agent")
    ver_2 = next(sp for sp in spans_2 if _attr(sp, "gen_ai.tool.name") == "answer_verification")
    assert ver_2["trace_id"] == root_2["trace_id"]
    assert ver_2["parent_span_id"] == root_2["span_id"]
    assert ver_2.get("status") == "error"
    assert _attr(ver_2, "mira.tool.status") == "degraded"
    assert _attr(ver_2, "mira.tool.degraded_reason") == "citation_mismatch"
    assert _attr(ver_2, "error.type") == "CitationVerificationError"
    assert _attr(ver_2, "mira.verify.passed") is False
    assert _attr(ver_2, "mira.verify.page_check_status") == "ungrounded_page_citation"
    assert "no_ungrounded_page_citation" in str(_attr(ver_2, "mira.verify.failed_checks"))
    assert res_fab["reply"].strip() != ""
    assert "p.999" not in wire_2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("chat_id", "question"),
    [
        ("chat-dp-pf525", "What is P031 on PowerFlex 525?"),
        ("chat-dp-gs10", "what does CE10 mean on my gs10"),
    ],
)
async def test_engine_drive_pack_fastpath_emits_matched_in_trace_verification_span(
    tmp_path: Path,
    chat_id: str,
    question: str,
) -> None:
    raw_envelopes = _init_wire_sentry()
    sup = _build_supervisor(tmp_path, f"engine_{chat_id}")

    with sat.isolated_trace_scope():
        with (
            patch("shared.engine.push_safety_alert", new=AsyncMock(return_value=None)),
            patch(
                "shared.engine.route_intent",
                new=AsyncMock(return_value={"intent": "continue_current", "confidence": 0.98}),
            ),
        ):
            result = await sup.process_full(
                chat_id,
                question,
                platform="telegram",
                tenant_id="tenant-wave2",
            )

    sat.flush_sentry()
    assert result.get("dispatch_kind") == "drive_pack"
    spans, _ = _parse_envelopes(raw_envelopes)
    root = next(sp for sp in spans if _attr(sp, "sentry.op") == "gen_ai.invoke_agent")
    ver = next(sp for sp in spans if _attr(sp, "gen_ai.tool.name") == "answer_verification")
    assert ver["trace_id"] == root["trace_id"]
    assert ver["parent_span_id"] == root["span_id"]
    assert (
        root["start_timestamp"]
        <= ver["start_timestamp"]
        <= ver["end_timestamp"]
        <= root["end_timestamp"]
    )
    assert ver.get("status") == "ok"
    assert _attr(ver, "mira.verify.passed") is True
    assert _attr(ver, "mira.verify.citation_ok") is True
    assert _attr(ver, "mira.verify.page_check_status") == "matched"
    assert _attr(ver, "mira.verify.scope") == "engine_citation_check"
