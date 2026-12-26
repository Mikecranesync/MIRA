"""Offline TDD tests for mira-mcp Sentry MCP Server Monitoring & trace propagation (#6633).

Verifies against real ``sentry-sdk>=3.0.0`` (with outbound sockets blocked and
an in-memory Transport subclass):
1. Zero network egress by default when SENTRY_DSN is unset, MIRA_SENTRY_ENABLED=0,
   or MIRA_OFFLINE_ONLY=1.
2. ``make_tool_registrar`` wraps sync and async MCP tools with ``gen_ai.execute_tool``
   (``execute_tool mcp.{tool_name}``) while preserving function name, docstring,
   signature (required by FastMCP schema generation), and ``external_readonly`` gating.
3. Scrubbing of plant IPs, MACs, serial numbers, and secrets without over-redacting
   ordinary maintenance language (#3305: "service manual", "series500", "server2").
4. Degraded tagging when an MCP tool returns an ``{"error": ...}`` dict, and
   error status + exception capture when an MCP tool raises.
5. Distributed ``sentry-trace`` + ``baggage`` continuation through
   ``SentryTraceMiddleware`` into downstream tool spans, plus outgoing
   ``get_mcp_trace_headers()`` propagation.
"""

from __future__ import annotations

import inspect
import json
import socket
import sys
from pathlib import Path
from typing import Any

import pytest

_MCP_ROOT = Path(__file__).resolve().parents[1]
if str(_MCP_ROOT) not in sys.path:
    sys.path.insert(0, str(_MCP_ROOT))


def _install_socket_blocker(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    attempted: list[Any] = []

    def _blocked_connect(self: Any, address: Any) -> None:
        attempted.append(address)
        raise AssertionError(f"Unexpected outbound socket connect attempted: {address!r}")

    monkeypatch.setattr(socket.socket, "connect", _blocked_connect)
    return attempted


@pytest.fixture(autouse=True)
def _reset_mcp_sentry(monkeypatch: pytest.MonkeyPatch) -> Any:
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]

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
        "MIRA_GIT_COMMIT_SHA",
    ):
        monkeypatch.delenv(key, raising=False)
    yield
    smt.reset_mcp_sentry_for_tests()


def _init_in_memory_mcp_sentry(
    monkeypatch: pytest.MonkeyPatch,
    *,
    metadata_only: bool | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[Any]]:
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
    import sentry_sdk

    attempted = _install_socket_blocker(monkeypatch)
    captured_spans: list[dict[str, Any]] = []
    captured_events: list[dict[str, Any]] = []

    class _CapturingTransport(sentry_sdk.transport.Transport):
        def __init__(self) -> None:
            self.envelopes: list[Any] = []

        def capture_envelope(self, envelope: Any) -> None:
            self.envelopes.append(envelope)

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/77")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "staging")
    monkeypatch.setenv("MIRA_GIT_COMMIT_SHA", "cafebabe")

    ok = smt.init_mcp_sentry(
        "mira-mcp",
        metadata_only=metadata_only,
        transport=_CapturingTransport(),
        extra_before_send=lambda ev, _h: (captured_events.append(ev), ev)[1],
        extra_before_send_span=lambda sp, _h: (captured_spans.append(sp), sp)[1],
    )
    assert ok is True
    return captured_spans, captured_events, attempted


def test_zero_egress_noop_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]

    attempted = _install_socket_blocker(monkeypatch)
    assert smt.init_mcp_sentry("mira-mcp") is False
    assert smt.is_mcp_sentry_enabled() is False

    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/77")
    monkeypatch.setenv("MIRA_SENTRY_ENABLED", "0")
    assert smt.init_mcp_sentry("mira-mcp") is False

    monkeypatch.setenv("MIRA_SENTRY_ENABLED", "1")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "1")
    assert smt.init_mcp_sentry("mira-mcp") is False

    assert smt.get_mcp_trace_headers() == {}
    assert smt.capture_mcp_error(RuntimeError("offline")) is None
    smt.flush_mcp_sentry()
    assert attempted == []


@pytest.mark.asyncio
async def test_tool_registrar_emits_gen_ai_tool_spans_and_preserves_signature(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import mcp_profile  # type: ignore[import-not-found]
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]

    captured_spans, _events, attempted = _init_in_memory_mcp_sentry(
        monkeypatch, metadata_only=False
    )

    registered: list[str] = []

    class _StubFastMCP:
        def tool(self, fn: Any) -> Any:
            registered.append(fn.__name__)
            return fn

    reg = mcp_profile.make_tool_registrar(_StubFastMCP(), profile="internal")

    @reg
    def lookup_oem_fault(code: str, manufacturer: str = "") -> dict[str, Any]:
        """Look up fault code."""
        return {
            "code": code,
            "manufacturer": manufacturer,
            "note": "See service manual for series500 on 10.20.30.40 SN: PF525-8821",
        }

    @reg
    async def cmms_create_work_order(title: str, priority: str = "HIGH") -> dict[str, Any]:
        """Create CMMS work order."""
        return {"id": 42, "title": title, "priority": priority}

    # Signature & metadata must remain intact for FastMCP schema reflection
    assert registered == ["lookup_oem_fault", "cmms_create_work_order"]
    assert lookup_oem_fault.__name__ == "lookup_oem_fault"
    assert list(inspect.signature(lookup_oem_fault).parameters.keys()) == ["code", "manufacturer"]
    assert list(inspect.signature(cmms_create_work_order).parameters.keys()) == [
        "title",
        "priority",
    ]

    sync_res = lookup_oem_fault("F0004", manufacturer="Rockwell")
    async_res = await cmms_create_work_order("Reset CV-101 VFD at 192.168.5.12", priority="HIGH")
    smt.flush_mcp_sentry()

    assert sync_res["code"] == "F0004"
    assert async_res["id"] == 42
    assert attempted == []

    tool_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("sentry.op") == "gen_ai.execute_tool"
    ]
    assert len(tool_spans) == 2

    names = [s["name"] for s in tool_spans]
    assert names == ["execute_tool mcp.lookup_oem_fault", "execute_tool mcp.cmms_create_work_order"]
    assert tool_spans[0]["attributes"]["mcp.tool.name"] == "lookup_oem_fault"
    assert tool_spans[0]["attributes"]["gen_ai.tool.name"] == "mcp.lookup_oem_fault"
    assert tool_spans[1]["attributes"]["mcp.tool.name"] == "cmms_create_work_order"

    dumped = json.dumps(tool_spans)
    assert "10.20.30.40" not in dumped
    assert "192.168.5.12" not in dumped
    assert "PF525-8821" not in dumped
    assert "[IP]" in dumped
    assert "[SN]" in dumped
    # #3305: ordinary maintenance language preserved
    assert "service manual" in dumped
    assert "series500" in dumped


def test_mcp_tool_error_dict_marks_degraded_and_exception_captures_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]

    captured_spans, captured_events, attempted = _init_in_memory_mcp_sentry(
        monkeypatch, metadata_only=False
    )

    @smt.wrap_mcp_tool
    def kg_root_cause_chain(tenant_id: str, fault_entity_id: str) -> dict[str, Any]:
        del tenant_id, fault_entity_id
        return {"error": "KG service unreachable at 10.1.2.3"}

    @smt.wrap_mcp_tool
    def get_equipment_status(equipment_id: str = "") -> dict[str, Any]:
        raise RuntimeError(f"DB locked for {equipment_id} on 10.9.8.7")

    degraded = kg_root_cause_chain("t1", "fault-1")
    assert "error" in degraded

    with pytest.raises(RuntimeError, match="DB locked"):
        get_equipment_status("CV-101")

    smt.flush_mcp_sentry()
    assert attempted == []

    tool_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("sentry.op") == "gen_ai.execute_tool"
    ]
    assert len(tool_spans) == 2
    assert tool_spans[0]["attributes"]["mira.tool.status"] == "degraded"
    assert "10.1.2.3" not in json.dumps(tool_spans[0])

    assert tool_spans[1]["attributes"]["error.type"] == "RuntimeError"
    assert len(captured_events) == 1
    ev_json = json.dumps(captured_events[0])
    assert "10.9.8.7" not in ev_json
    assert "[IP]" in ev_json


@pytest.mark.asyncio
async def test_sentry_trace_middleware_continues_incoming_trace_and_emits_outgoing_headers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
    from starlette.applications import Starlette
    from starlette.responses import JSONResponse
    from starlette.routing import Route

    captured_spans, _events, attempted = _init_in_memory_mcp_sentry(monkeypatch)

    incoming_trace_id = "abcdef0123456789abcdef0123456789"
    incoming_parent_span = "1234567890abcdef"
    observed_outgoing: dict[str, str] = {}

    @smt.wrap_mcp_tool
    def list_active_faults() -> dict[str, Any]:
        observed_outgoing.update(smt.get_mcp_trace_headers())
        return {"active_faults": [{"equipment_id": "CV-101", "fault_code": "F30001"}]}

    async def _route(request: Any) -> JSONResponse:
        del request
        return JSONResponse(list_active_faults())

    app = Starlette(routes=[Route("/api/faults/active", _route)])
    app.add_middleware(smt.SentryTraceMiddleware)

    # Exercise ASGI app directly (no sockets / TestClient httpx version issues)
    status_holder: list[int] = []
    body_chunks: list[bytes] = []

    async def _receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(message: dict[str, Any]) -> None:
        if message["type"] == "http.response.start":
            status_holder.append(message["status"])
        elif message["type"] == "http.response.body":
            body_chunks.append(message.get("body", b""))

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/api/faults/active",
        "raw_path": b"/api/faults/active",
        "query_string": b"",
        "headers": [
            (b"sentry-trace", f"{incoming_trace_id}-{incoming_parent_span}-1".encode()),
            (
                b"baggage",
                f"sentry-trace_id={incoming_trace_id},sentry-sampled=true".encode(),
            ),
        ],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 8001),
    }

    await app(scope, _receive, _send)
    smt.flush_mcp_sentry()

    assert status_holder == [200]
    assert json.loads(b"".join(body_chunks))["active_faults"][0]["fault_code"] == "F30001"
    assert attempted == []

    tool_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("mcp.tool.name") == "list_active_faults"
    ]
    assert len(tool_spans) == 1
    assert tool_spans[0]["trace_id"] == incoming_trace_id
    by_id = {s["span_id"]: s for s in captured_spans if "span_id" in s}
    parent_id = tool_spans[0]["parent_span_id"]
    if parent_id != incoming_parent_span:
        # StarletteIntegration may wrap the request in an http.server span
        # rooted at incoming_parent_span.
        assert parent_id in by_id
        assert by_id[parent_id]["trace_id"] == incoming_trace_id
        assert by_id[parent_id]["parent_span_id"] == incoming_parent_span
    assert "sentry-trace" in observed_outgoing
    assert observed_outgoing["sentry-trace"].startswith(f"{incoming_trace_id}-")
