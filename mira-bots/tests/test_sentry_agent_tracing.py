"""Unit tests for MIRA zero-egress Sentry Agent Tracing helper (#6629).

Verifies:
1. Zero network egress by default when SENTRY_DSN is unset, disabled, or MIRA_OFFLINE_ONLY=1.
2. Full Sentry SDK 3.x Agent Tracing span hierarchy (invoke_agent -> execute_tool + chat)
   with gen_ai.* attributes, token usage, JSON message serialization, and conversation grouping.
3. Canonical IP/MAC/serial/secret PII scrubbing on manual attributes and before_send hooks
   without over-redacting maintenance language (#3305) or gen_ai.usage.*_tokens counters.
4. Error status + error.type tagging on failed agent/tool/LLM spans and exception capture.
5. Distributed trace header propagation (sentry-trace + baggage).
6. Graceful no-op fallback when sentry_sdk is not installed.
"""

from __future__ import annotations

import builtins
import json
import socket
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from shared import sentry_agent_tracing as sat  # noqa: E402


@pytest.fixture(autouse=True)
def _reset_sentry_state(monkeypatch: pytest.MonkeyPatch) -> Any:
    """Ensure clean Sentry module state and zero accidental env leakage per test."""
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


def test_zero_egress_when_dsn_unset_or_disabled_or_offline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempted = _install_socket_blocker(monkeypatch)

    # 1. Unset SENTRY_DSN -> disabled no-op
    assert sat.init_sentry("mira-supervisor") is False
    assert sat.is_sentry_enabled() is False

    # 2. Explicitly disabled via MIRA_SENTRY_ENABLED=0 even with DSN
    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/1")
    monkeypatch.setenv("MIRA_SENTRY_ENABLED", "0")
    assert sat.init_sentry("mira-supervisor") is False
    assert sat.is_sentry_enabled() is False

    # 3. Offline mode refuses live Sentry init without explicit injected transport
    monkeypatch.setenv("MIRA_SENTRY_ENABLED", "1")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "1")
    assert sat.init_sentry("mira-supervisor") is False
    assert sat.is_sentry_enabled() is False

    # Context managers & helpers must still run cleanly as no-ops
    sat.set_conversation_context("tg-chat-42", user_id="tech-7", tags={"equipment_id": "CV-101"})
    with sat.agent_span("mira-supervisor", conversation_id="tg-chat-42") as agent:
        agent.set_attribute("mira.intent", "fault_diagnosis")
        with sat.tool_span(
            "lookup_oem_fault", agent_name="mira-supervisor", tool_input={"code": "F30001"}
        ) as tool:
            tool.record_output({"title": "DC Link Overvoltage"})
        with sat.llm_span("gpt-5.4-mini", provider="openai", agent_name="mira-supervisor") as llm:
            llm.record_usage(input_tokens=100, output_tokens=40)
            llm.record_response(text="Check LOTO before opening cabinet.")
    assert sat.capture_agent_error(RuntimeError("offline boom")) is None
    assert sat.get_trace_headers() == {}
    sat.flush_sentry()
    assert attempted == []


def test_real_sentry_sdk_captures_full_agent_span_hierarchy_and_conversation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sentry_sdk

    attempted = _install_socket_blocker(monkeypatch)

    class _RealDummyTransport(sentry_sdk.transport.Transport):
        def __init__(self) -> None:
            self.envelopes: list[Any] = []

        def capture_envelope(self, envelope: Any) -> None:
            self.envelopes.append(envelope)

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    transport = _RealDummyTransport()
    captured_spans: list[dict[str, Any]] = []

    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/42")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "staging")
    monkeypatch.setenv("MIRA_GIT_COMMIT_SHA", "abc1234")

    assert (
        sat.init_sentry(
            "mira-pipeline",
            metadata_only=False,
            transport=transport,
            extra_before_send_span=lambda span, _hint: (captured_spans.append(dict(span)), span)[1],
        )
        is True
    )
    assert sat.is_sentry_enabled() is True

    sat.set_conversation_context(
        "tg-session-9001",
        user_id="tech-hash-17",
        tags={"equipment_id": "CV-101", "fault_code": "F30001", "safety_tier": "DANGER"},
    )

    with sat.agent_span(
        "mira-supervisor",
        conversation_id="tg-session-9001",
        model="gpt-5.4-mini",
        attributes={"mira.intent": "fault_diagnosis"},
    ) as agent_handle:
        with sat.tool_span(
            "lookup_oem_fault",
            agent_name="mira-supervisor",
            tool_input={"equipment_id": "CV-101", "fault_code": "F30001"},
        ) as tool_handle:
            tool_handle.record_output({"fault": "DC Link Overvoltage", "page": 418})

        with sat.llm_span(
            "gpt-5.4-mini",
            provider="openai",
            agent_name="mira-supervisor",
            system_instructions="Always enforce LOTO first.",
            input_messages=[{"role": "user", "content": "CV-101 tripped on F30001"}],
            max_tokens=512,
        ) as llm_handle:
            llm_handle.record_usage(
                input_tokens=420,
                output_tokens=110,
                reasoning_output_tokens=30,
                cache_read_input_tokens=200,
            )
            llm_handle.record_response(
                text="Verify LOTO before inspecting the DC bus.",
                response_model="gpt-5.4-mini-2026-04-01",
                response_id="resp_123",
                finish_reason="stop",
                reasoning_text="Checking PowerFlex fault manual section 4.",
                time_to_first_chunk=0.24,
            )
        agent_handle.set_output("Verify LOTO before inspecting the DC bus.")

    sat.flush_sentry()
    assert attempted == []
    assert len(transport.envelopes) >= 1
    assert len(captured_spans) == 3

    by_name = {s["name"]: s for s in captured_spans}
    assert set(by_name.keys()) == {
        "invoke_agent mira-supervisor",
        "execute_tool lookup_oem_fault",
        "chat gpt-5.4-mini",
    }

    agent_s = by_name["invoke_agent mira-supervisor"]
    tool_s = by_name["execute_tool lookup_oem_fault"]
    llm_s = by_name["chat gpt-5.4-mini"]

    # Shared trace_id and proper sibling hierarchy under invoke_agent
    assert agent_s["trace_id"] == tool_s["trace_id"] == llm_s["trace_id"]
    assert tool_s["parent_span_id"] == agent_s["span_id"]
    assert llm_s["parent_span_id"] == agent_s["span_id"]

    # Standard Sentry Agent Tracing attributes
    assert agent_s["attributes"]["sentry.op"] == "gen_ai.invoke_agent"
    assert agent_s["attributes"]["gen_ai.operation.name"] == "invoke_agent"
    assert agent_s["attributes"]["gen_ai.agent.name"] == "mira-supervisor"
    assert agent_s["attributes"]["gen_ai.conversation.id"] == "tg-session-9001"

    assert tool_s["attributes"]["sentry.op"] == "gen_ai.execute_tool"
    assert tool_s["attributes"]["gen_ai.operation.name"] == "execute_tool"
    assert tool_s["attributes"]["gen_ai.tool.name"] == "lookup_oem_fault"
    assert tool_s["attributes"]["gen_ai.agent.name"] == "mira-supervisor"
    assert json.loads(tool_s["attributes"]["gen_ai.tool.input"])["fault_code"] == "F30001"
    assert json.loads(tool_s["attributes"]["gen_ai.tool.output"])["page"] == 418

    assert llm_s["attributes"]["sentry.op"] == "gen_ai.chat"
    assert llm_s["attributes"]["gen_ai.operation.name"] == "chat"
    assert llm_s["attributes"]["gen_ai.provider.name"] == "openai"
    assert llm_s["attributes"]["gen_ai.request.model"] == "gpt-5.4-mini"
    assert llm_s["attributes"]["gen_ai.response.model"] == "gpt-5.4-mini-2026-04-01"
    assert llm_s["attributes"]["gen_ai.usage.input_tokens"] == 420
    assert llm_s["attributes"]["gen_ai.usage.output_tokens"] == 110
    assert llm_s["attributes"]["gen_ai.usage.total_tokens"] == 530
    assert llm_s["attributes"]["gen_ai.usage.reasoning.output_tokens"] == 30
    assert llm_s["attributes"]["gen_ai.usage.cache_read.input_tokens"] == 200
    assert llm_s["attributes"]["gen_ai.conversation.id"] == "tg-session-9001"

    # Typed {role, parts} JSON messages format for Sentry Conversations replay
    in_msgs = json.loads(llm_s["attributes"]["gen_ai.input.messages"])
    assert in_msgs == [
        {"role": "user", "parts": [{"type": "text", "content": "CV-101 tripped on F30001"}]}
    ]
    out_msgs = json.loads(llm_s["attributes"]["gen_ai.output.messages"])
    assert out_msgs[0]["role"] == "assistant"
    part_types = [p["type"] for p in out_msgs[0]["parts"]]
    assert part_types == ["reasoning", "text"]


def test_pii_and_plant_opsec_scrubbing_preserves_service_and_token_counters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sentry_sdk

    _install_socket_blocker(monkeypatch)

    class _RealDummyTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            del envelope

    captured_spans: list[dict[str, Any]] = []
    captured_events: list[dict[str, Any]] = []

    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/42")
    assert (
        sat.init_sentry(
            "mira-supervisor",
            metadata_only=False,
            transport=_RealDummyTransport(),
            extra_before_send=lambda event, _hint: (captured_events.append(dict(event)), event)[1],
            extra_before_send_span=lambda span, _hint: (captured_spans.append(dict(span)), span)[1],
        )
        is True
    )

    raw_prompt = (
        "Check the service manual for PowerFlex 525 at 10.42.0.15 "
        "MAC AA:BB:CC:DD:EE:FF S/N ABC12345 Authorization: Bearer sk-live-secret999"
    )
    with sat.agent_span("mira-supervisor"):
        with sat.llm_span(
            "gpt-5.4-mini",
            provider="openai",
            agent_name="mira-supervisor",
            input_messages=[{"role": "user", "content": raw_prompt}],
            attributes={"authorization": "Bearer topsecret", "mira.note": "PLC at 192.168.1.50"},
        ) as llm_handle:
            llm_handle.record_usage(input_tokens=250, output_tokens=75)
            llm_handle.record_response(text="Reviewed service manual for S/N ABC12345.")

    sat.capture_agent_error(
        ValueError("PLC 10.42.0.15 S/N ABC12345 failed"),
        extras={"api_key": "sk-proj-secret123", "prompt_preview": raw_prompt},
    )
    sat.flush_sentry()

    llm_s = next(s for s in captured_spans if s["name"] == "chat gpt-5.4-mini")
    attrs = llm_s["attributes"]
    in_text = json.loads(attrs["gen_ai.input.messages"])[0]["parts"][0]["content"]
    out_text = json.loads(attrs["gen_ai.output.messages"])[0]["parts"][0]["content"]

    # Sensitive plant/auth values scrubbed
    for secret in (
        "10.42.0.15",
        "192.168.1.50",
        "AA:BB:CC:DD:EE:FF",
        "ABC12345",
        "sk-live-secret999",
        "topsecret",
    ):
        assert secret not in in_text
        assert secret not in out_text
        assert secret not in str(attrs)
    assert "[IP]" in in_text
    assert "[MAC]" in in_text
    assert "[SN]" in in_text
    assert attrs["authorization"] == "[REDACTED]"

    # Ordinary maintenance language (#3305) and gen_ai.usage.*_tokens MUST survive intact
    assert "service manual" in in_text
    assert "service manual" in out_text
    assert attrs["gen_ai.usage.input_tokens"] == 250
    assert attrs["gen_ai.usage.output_tokens"] == 75
    assert attrs["gen_ai.usage.total_tokens"] == 325

    # Error event also scrubbed
    assert len(captured_events) == 1
    ev_str = json.dumps(captured_events[0])
    assert "10.42.0.15" not in ev_str
    assert "ABC12345" not in ev_str
    assert "sk-proj-secret123" not in ev_str
    assert "service manual" in ev_str


def test_failed_tool_and_llm_spans_mark_error_status_and_propagate_exception(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sentry_sdk

    _install_socket_blocker(monkeypatch)

    class _RealDummyTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            del envelope

    captured_spans: list[dict[str, Any]] = []
    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/42")
    sat.init_sentry(
        "mira-pipeline",
        transport=_RealDummyTransport(),
        extra_before_send_span=lambda span, _hint: (captured_spans.append(dict(span)), span)[1],
    )

    with pytest.raises(TimeoutError, match="MCP timed out"):
        with sat.agent_span("mira-supervisor"):
            with sat.tool_span("get_equipment_status", agent_name="mira-supervisor"):
                raise TimeoutError("MCP timed out")

    sat.flush_sentry()
    by_name = {s["name"]: s for s in captured_spans}
    tool_s = by_name["execute_tool get_equipment_status"]
    agent_s = by_name["invoke_agent mira-supervisor"]
    assert tool_s["status"] == "error"
    assert tool_s["attributes"]["error.type"] == "TimeoutError"
    assert agent_s["status"] == "error"
    assert agent_s["attributes"]["error.type"] == "TimeoutError"


def test_distributed_trace_header_roundtrip(monkeypatch: pytest.MonkeyPatch) -> None:
    import sentry_sdk

    _install_socket_blocker(monkeypatch)

    class _RealDummyTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            del envelope

    captured_spans: list[dict[str, Any]] = []
    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/42")
    sat.init_sentry(
        "mira-telegram",
        transport=_RealDummyTransport(),
        extra_before_send_span=lambda span, _hint: (captured_spans.append(dict(span)), span)[1],
    )

    propagated_headers: dict[str, str] = {}
    with sat.agent_span("mira-supervisor"):
        assert sat.get_trace_headers() == {}
        assert sat.get_trace_headers("https://untrusted.example/api") == {}
        propagated_headers = sat.get_trace_headers("http://127.0.0.1:8001/api/mcp")

    assert "sentry-trace" in propagated_headers
    assert propagated_headers["sentry-trace"]
    upstream_trace_id = propagated_headers["sentry-trace"].split("-")[0]

    # Simulate downstream service continuing the incoming trace
    with sentry_sdk.new_scope():
        sat.continue_trace(propagated_headers)
        with sat.tool_span("mira_mcp_lookup", agent_name="mira-mcp"):
            pass

    sat.flush_sentry()
    downstream = next(s for s in captured_spans if s["name"] == "execute_tool mira_mcp_lookup")
    assert downstream["trace_id"] == upstream_trace_id


def test_graceful_noop_when_sentry_sdk_not_installed(monkeypatch: pytest.MonkeyPatch) -> None:
    real_import = builtins.__import__

    def _missing_sentry(name: str, *args: Any, **kwargs: Any) -> Any:
        if name == "sentry_sdk" or name.startswith("sentry_sdk."):
            raise ImportError("simulated missing sentry_sdk")
        return real_import(name, *args, **kwargs)

    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/42")
    monkeypatch.setattr(builtins, "__import__", _missing_sentry)

    assert sat.init_sentry("mira-supervisor") is False
    assert sat.is_sentry_enabled() is False
    with sat.agent_span("mira-supervisor") as sp:
        sp.set_attribute("mira.test", "ok")
    assert sat.capture_agent_error(RuntimeError("safe")) is None
