"""Offline wire-level TDD tests for Sentry metadata-only allowlist & scope isolation (#6667).

Exercises DEFAULT mode (``MIRA_SENTRY_METADATA_ONLY`` unset -> defaults to True,
NO ``metadata_only`` override), with outbound sockets hard-blocked, inspecting
exact ``envelope.serialize()`` wire payloads emitted by real ``sentry-sdk>=3.0.0``:

1. Zero synthetic canary leaks (prompts, tool I/O, work orders, plant assets,
   IPs, MACs, serials, credentials, raw exception text, local variables).
2. Zero disallowed span attribute keys on the wire (including ``server.address``,
   ``process.command_args``, ``process.runtime.*``, ``thread.*``,
   ``gen_ai.input.messages``, ``gen_ai.output.messages``, ``gen_ai.tool.input``,
   ``gen_ai.tool.output``, ``mira.equipment_id``, ``mira.fault_code``,
   ``mira.tenant_id``, ``error.message``), while preserving allowlisted
   operational metadata and clamping ``mira.tool.degraded_reason``.
3. Error events strip ``extra``, ``breadcrumbs``, ``request``,
   ``contexts.runtime``, ``server_name``, frame ``vars``, and disallowed tags,
   and replace free-text exception values with ``"[REDACTED_METADATA_ONLY]"``
   while preserving exception ``type`` and allowlisted tags.
4. Per-request ``isolated_trace_scope()`` and ``mira-pipeline/main.py``
   ``chat_completions`` ensure sequential requests never inherit a prior
   request's ``trace_id`` or ``parent_span_id``.
"""

from __future__ import annotations

import importlib.util
import json
import socket
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

_MIRA_BOTS_DIR = Path(__file__).resolve().parents[1]
_REPO_ROOT = _MIRA_BOTS_DIR.parent
if str(_MIRA_BOTS_DIR) not in sys.path:
    sys.path.insert(0, str(_MIRA_BOTS_DIR))

from shared import sentry_agent_tracing as sat  # noqa: E402


@pytest.fixture(autouse=True)
def _reset_sentry_state(monkeypatch: pytest.MonkeyPatch) -> Any:
    sat.reset_sentry_for_tests()
    for key in (
        "SENTRY_DSN",
        "SENTRY_ENVIRONMENT",
        "SENTRY_RELEASE",
        "SENTRY_TRACES_SAMPLE_RATE",
        "MIRA_SENTRY_ENABLED",
        "MIRA_SENTRY_INCLUDE_PROMPTS",
        "MIRA_SENTRY_METADATA_ONLY",
        "MIRA_OFFLINE_ONLY",
        "MIRA_GIT_COMMIT_SHA",
    ):
        monkeypatch.delenv(key, raising=False)
    yield
    sat.reset_sentry_for_tests()


def _install_socket_blocker(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    attempted: list[Any] = []

    def _blocked_connect(self: Any, address: Any) -> None:
        attempted.append(address)
        raise AssertionError(f"Unexpected outbound socket connect attempted: {address!r}")

    monkeypatch.setattr(socket.socket, "connect", _blocked_connect)
    return attempted


def _init_default_wire_sentry(
    monkeypatch: pytest.MonkeyPatch,
    *,
    service_name: str = "mira-pipeline",
) -> tuple[list[bytes], list[Any]]:
    """Initialize Sentry in DEFAULT mode (no metadata_only override) capturing wire bytes."""
    import sentry_sdk

    attempted = _install_socket_blocker(monkeypatch)
    wire_envelopes: list[bytes] = []

    class _WireCapturingTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            wire_envelopes.append(envelope.serialize())

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/6667")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "production")
    monkeypatch.setenv("MIRA_GIT_COMMIT_SHA", "cafef00d")

    assert sat.init_sentry(service_name, transport=_WireCapturingTransport()) is True
    return wire_envelopes, attempted


def _parse_wire_envelopes(
    wire_envelopes: list[bytes],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
    """Decode raw Sentry wire envelopes into (span_items, event_items, full_wire_text)."""
    spans: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    chunks: list[str] = []

    for raw_bytes in wire_envelopes:
        text = raw_bytes.decode("utf-8", errors="replace")
        chunks.append(text)
        lines = [line for line in text.splitlines() if line.strip()]
        idx = 1  # skip envelope header at line 0
        while idx + 1 < len(lines):
            item_header = json.loads(lines[idx])
            item_body = json.loads(lines[idx + 1])
            item_type = item_header.get("type")
            if item_type == "span" and isinstance(item_body.get("items"), list):
                spans.extend(item_body["items"])
            elif item_type == "event":
                events.append(item_body)
            idx += 2

    return spans, events, "\n".join(chunks)


def _attr_val(span: dict[str, Any], key: str) -> Any:
    """Unwrap Sentry span v2 typed attribute envelope ``{'value': ..., 'type': ...}``."""
    raw = (span.get("attributes") or {}).get(key)
    if isinstance(raw, dict) and "value" in raw:
        return raw["value"]
    return raw


def test_default_metadata_only_blocks_all_canaries_and_disallowed_span_keys_on_wire(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sentry_sdk

    wire_envelopes, attempted = _init_default_wire_sentry(monkeypatch)

    # Default mode must disable SDK gen_ai prompt/output data collection.
    client = sentry_sdk.get_client()
    assert client.options["data_collection"]["gen_ai"] == {"inputs": False, "outputs": False}

    canaries = [
        "CANARY_PROMPT_LINE_42_OVERHEAT",
        "CANARY_SYS_INSTRUCTIONS_SECRET",
        "CANARY_TOOL_INPUT_WO_998811",
        "CANARY_TOOL_OUTPUT_SCHEMATIC_TEXT",
        "CANARY_LLM_REPLY_PROPRIETARY",
        "CANARY_PLANT_ASSET_TURBINE_7B",
        "CANARY_OEM_ACME_TURBINES",
        "CANARY_MODEL_XYZ9000",
        "CANARY_FAULT_F9942",
        "CANARY_TENANT_ACME_PLANT_04",
        "CANARY_DEGRADED_RAW_ERROR_DETAIL",
        "CANARY_RAW_EXCEPTION_DETAIL",
        "CANARY_LOCAL_VAR_PAYLOAD",
        "CANARY_BREADCRUMB_SECRET",
        "CANARY_EXTRA_WORK_ORDER_4455",
        "10.77.88.99",
        "DE:AD:BE:EF:11:22",
        "S/N ZZZ987654",
        "sk-live-canarysecret99999",
    ]

    sentry_sdk.add_breadcrumb(category="diag", message="CANARY_BREADCRUMB_SECRET")
    sat.set_conversation_context(
        "owui:conv-001",
        user_id="owui:tech-001",
        tags={
            "equipment_id": "CANARY_PLANT_ASSET_TURBINE_7B",
            "manufacturer": "CANARY_OEM_ACME_TURBINES",
            "model_number": "CANARY_MODEL_XYZ9000",
            "fault_code": "CANARY_FAULT_F9942",
            "tenant_id": "CANARY_TENANT_ACME_PLANT_04",
            "safety_tier": "DANGER",
        },
    )

    with sat.agent_span(
        "mira-supervisor",
        conversation_id="owui:conv-001",
        model="gpt-5.4-mini",
        attributes={
            "mira.intent": "fault_diagnosis",
            "mira.platform": "openwebui",
            "mira.has_photo": False,
            "mira.safety_tier": "DANGER",
            "mira.safety_flag": True,
            "mira.equipment_id": "CANARY_PLANT_ASSET_TURBINE_7B",
            "mira.manufacturer": "CANARY_OEM_ACME_TURBINES",
            "mira.model_number": "CANARY_MODEL_XYZ9000",
            "mira.fault_code": "CANARY_FAULT_F9942",
            "mira.tenant_id": "CANARY_TENANT_ACME_PLANT_04",
            "demo.scenario": "canary_audit",
        },
    ) as agent_handle:
        with sat.tool_span(
            "rag_oem_retrieval",
            agent_name="mira-supervisor",
            description="CANARY_TOOL_INPUT_WO_998811",
            tool_input={"work_order": "CANARY_TOOL_INPUT_WO_998811", "ip": "10.77.88.99"},
            attributes={"mira.rag.chunk_count": 0, "mira.rag.kb_status": "uncovered"},
        ) as rag_tool:
            rag_tool.record_output({"doc": "CANARY_TOOL_OUTPUT_SCHEMATIC_TEXT"})
            rag_tool.record_degraded("no_kb_coverage")

        with sat.tool_span(
            "cmms_lookup",
            agent_name="mira-supervisor",
            tool_input={"sn": "S/N ZZZ987654", "mac": "DE:AD:BE:EF:11:22"},
        ) as cmms_tool:
            cmms_tool.record_degraded("CANARY_DEGRADED_RAW_ERROR_DETAIL at 10.77.88.99")

        with sat.llm_span(
            "gpt-5.4-mini",
            provider="openai",
            agent_name="mira-supervisor",
            system_instructions="CANARY_SYS_INSTRUCTIONS_SECRET",
            input_messages=[
                {
                    "role": "user",
                    "content": "CANARY_PROMPT_LINE_42_OVERHEAT Bearer sk-live-canarysecret99999",
                }
            ],
            max_tokens=512,
            streaming=False,
            attributes={"mira.inference.cascade_attempt": 1},
        ) as llm_handle:
            llm_handle.record_usage(input_tokens=300, output_tokens=80)
            llm_handle.record_response(
                text="CANARY_LLM_REPLY_PROPRIETARY",
                response_model="gpt-5.4-mini-2026-04-01",
                finish_reason="stop",
            )

        agent_handle.set_output("CANARY_LLM_REPLY_PROPRIETARY")

    # Also raise and capture an error with local variable + extra + disallowed tag canaries
    def _failing_helper() -> None:
        local_secret = "CANARY_LOCAL_VAR_PAYLOAD"
        raise RuntimeError(f"CANARY_RAW_EXCEPTION_DETAIL ({local_secret}) 10.77.88.99")

    try:
        _failing_helper()
    except RuntimeError as exc:
        sat.capture_agent_error(
            exc,
            tags={
                "safety_tier": "DANGER",
                "equipment_id": "CANARY_PLANT_ASSET_TURBINE_7B",
                "fault_code": "CANARY_FAULT_F9942",
                "tenant_id": "CANARY_TENANT_ACME_PLANT_04",
                "stage": "unit_test",
            },
            extras={"work_order": "CANARY_EXTRA_WORK_ORDER_4455"},
        )

    sat.flush_sentry()
    assert attempted == []
    assert len(wire_envelopes) >= 2

    wire_spans, wire_events, full_wire_text = _parse_wire_envelopes(wire_envelopes)
    assert len(wire_spans) == 4
    assert len(wire_events) == 1

    # 1. Zero synthetic canary leaks anywhere in raw serialized wire envelopes
    for canary in canaries:
        assert canary not in full_wire_text, f"Canary leaked onto wire: {canary}"

    # 2. Zero disallowed span keys in every serialized wire span
    forbidden_keys = {
        "server.address",
        "process.command_args",
        "process.runtime.name",
        "process.runtime.version",
        "thread.id",
        "thread.name",
        "gen_ai.input.messages",
        "gen_ai.output.messages",
        "gen_ai.system_instructions",
        "gen_ai.tool.input",
        "gen_ai.tool.output",
        "gen_ai.tool.description",
        "mira.equipment_id",
        "mira.manufacturer",
        "mira.model_number",
        "mira.fault_code",
        "mira.tenant_id",
        "error.message",
    }
    for sp in wire_spans:
        attr_keys = set((sp.get("attributes") or {}).keys())
        disallowed = attr_keys - sat.ALLOWED_SPAN_ATTR_KEYS
        assert disallowed == set(), f"Disallowed span keys on wire: {disallowed}"
        assert attr_keys.isdisjoint(forbidden_keys)

    # 3. Allowlisted operational metadata and clamped degraded reasons survive intact
    by_name = {sp["name"]: sp for sp in wire_spans}
    assert _attr_val(by_name["invoke_agent mira-supervisor"], "mira.safety_tier") == "DANGER"
    assert _attr_val(by_name["invoke_agent mira-supervisor"], "demo.scenario") == "canary_audit"
    assert _attr_val(by_name["execute_tool rag_oem_retrieval"], "mira.tool.status") == "degraded"
    assert (
        _attr_val(by_name["execute_tool rag_oem_retrieval"], "mira.tool.degraded_reason")
        == "no_kb_coverage"
    )
    assert _attr_val(by_name["execute_tool cmms_lookup"], "mira.tool.status") == "degraded"
    assert (
        _attr_val(by_name["execute_tool cmms_lookup"], "mira.tool.degraded_reason")
        == "tool_error_code"
    )
    assert _attr_val(by_name["chat gpt-5.4-mini"], "gen_ai.usage.input_tokens") == 300
    assert _attr_val(by_name["chat gpt-5.4-mini"], "gen_ai.usage.output_tokens") == 80
    assert _attr_val(by_name["chat gpt-5.4-mini"], "gen_ai.usage.total_tokens") == 380

    # 4. Error event strips sensitive containers, scrubs exception value, keeps type + safe tags
    ev = wire_events[0]
    assert "extra" not in ev
    assert "breadcrumbs" not in ev
    assert "request" not in ev
    assert "server_name" not in ev
    assert "runtime" not in (ev.get("contexts") or {})

    exc_values = (ev.get("exception") or {}).get("values") or []
    assert len(exc_values) == 1
    assert exc_values[0]["type"] == "RuntimeError"
    assert exc_values[0]["value"] == "[REDACTED_METADATA_ONLY]"
    for frame in (exc_values[0].get("stacktrace") or {}).get("frames") or []:
        assert "vars" not in frame

    ev_tags = ev.get("tags") or {}
    assert ev_tags.get("mira.service") == "mira-pipeline"
    assert ev_tags.get("mira.safety_tier") == "DANGER"
    assert "mira.equipment_id" not in ev_tags
    assert "mira.fault_code" not in ev_tags
    assert "mira.tenant_id" not in ev_tags


def test_isolated_trace_scope_prevents_trace_leakage_across_sequential_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    wire_envelopes, attempted = _init_default_wire_sentry(monkeypatch)

    incoming_trace_id = "11223344556677889900aabbccddeeff"
    incoming_parent_span = "0011223344556677"

    with sat.isolated_trace_scope(
        {
            "sentry-trace": f"{incoming_trace_id}-{incoming_parent_span}-1",
            "baggage": f"sentry-trace_id={incoming_trace_id},sentry-sampled=true",
        }
    ):
        with sat.agent_span("mira-supervisor", attributes={"demo.scenario": "req1"}):
            pass

    with sat.isolated_trace_scope(None):
        with sat.agent_span("mira-supervisor", attributes={"demo.scenario": "req2"}):
            pass

    sat.flush_sentry()
    assert attempted == []

    wire_spans, _events, _text = _parse_wire_envelopes(wire_envelopes)
    by_scenario = {_attr_val(sp, "demo.scenario"): sp for sp in wire_spans}
    assert set(by_scenario.keys()) == {"req1", "req2"}

    req1 = by_scenario["req1"]
    req2 = by_scenario["req2"]
    assert req1["trace_id"] == incoming_trace_id
    assert req1["parent_span_id"] == incoming_parent_span
    assert req2["trace_id"] != incoming_trace_id
    assert req2.get("parent_span_id") is None


@pytest.mark.asyncio
async def test_pipeline_chat_completions_isolates_sequential_requests(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Two sequential /v1/chat/completions calls (req1 with sentry-trace, req2 without)
    must produce distinct trace_ids and req2 must have parent_span_id is None."""
    wire_envelopes, attempted = _init_default_wire_sentry(monkeypatch, service_name="mira-pipeline")

    pipeline_dir = _REPO_ROOT / "mira-pipeline"
    monkeypatch.syspath_prepend(str(pipeline_dir))

    spec = importlib.util.spec_from_file_location(
        "mira_pipeline_main_scope_isolation_test", pipeline_dir / "main.py"
    )
    assert spec is not None and spec.loader is not None
    pipeline_main = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, pipeline_main)
    spec.loader.exec_module(pipeline_main)

    class _FakeEngine:
        async def process(self, chat_id: str, message: str, **_kwargs: Any) -> str:
            with sat.agent_span(
                "mira-supervisor",
                conversation_id=f"openwebui:{chat_id}",
                attributes={"demo.scenario": chat_id},
            ):
                pass
            return f"ok:{chat_id}:{len(message)}"

    monkeypatch.setattr(pipeline_main, "engine", _FakeEngine())
    monkeypatch.setattr(pipeline_main, "memory", None)
    monkeypatch.setattr(pipeline_main, "process_pending_scan", lambda *_a, **_kw: False)
    monkeypatch.setattr(pipeline_main, "_detect_and_rollback_regenerate", lambda *_a, **_kw: None)

    incoming_trace_id = "abcdef11223344556677889900abcdef"
    incoming_parent_span = "1234567890abcdef"

    req1_http = SimpleNamespace(
        headers={
            "sentry-trace": f"{incoming_trace_id}-{incoming_parent_span}-1",
            "baggage": f"sentry-trace_id={incoming_trace_id},sentry-sampled=true",
            "x-openwebui-chat-id": "req-1",
        }
    )
    req2_http = SimpleNamespace(headers={})

    body1 = pipeline_main.ChatCompletionRequest(
        messages=[pipeline_main.ChatMessage(role="user", content="CANARY_PROMPT_REQ1")],
        stream=False,
    )
    body2 = pipeline_main.ChatCompletionRequest(
        messages=[pipeline_main.ChatMessage(role="user", content="CANARY_PROMPT_REQ2")],
        user="req-2",
        stream=False,
    )

    resp1 = await pipeline_main.chat_completions(req1_http, body1)
    resp2 = await pipeline_main.chat_completions(req2_http, body2)
    sat.flush_sentry()

    assert resp1["choices"][0]["message"]["content"].startswith("ok:req-1:")
    assert resp2["choices"][0]["message"]["content"].startswith("ok:req-2:")
    assert attempted == []

    wire_spans, _events, full_wire_text = _parse_wire_envelopes(wire_envelopes)
    assert "CANARY_PROMPT_REQ1" not in full_wire_text
    assert "CANARY_PROMPT_REQ2" not in full_wire_text

    agent_spans = [sp for sp in wire_spans if _attr_val(sp, "sentry.op") == "gen_ai.invoke_agent"]
    by_chat = {_attr_val(sp, "demo.scenario"): sp for sp in agent_spans}
    assert set(by_chat.keys()) == {"req-1", "req-2"}

    s1 = by_chat["req-1"]
    s2 = by_chat["req-2"]
    assert s1["trace_id"] == incoming_trace_id
    assert s1["parent_span_id"] == incoming_parent_span
    assert s2["trace_id"] != incoming_trace_id
    assert s2.get("parent_span_id") is None
