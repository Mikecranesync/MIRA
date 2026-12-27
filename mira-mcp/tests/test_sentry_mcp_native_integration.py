"""Unconditional wire-level tests for native sentry-sdk 3.x MCPIntegration (mcp>=2.0).

This test suite runs in an isolated virtualenv with ``mcp>=2.0,<3`` and
``sentry-sdk>=3.0.0,<4.0`` (separate from ``mira-bots``, which pins
``pydantic<2.12``).  It contains **zero skips** and **zero ``DidNotEnable``
exception bypasses**: if ``mcp>=2.0`` is missing or incompatible, this suite
fails loudly.

Note on runtime dependency split:
``mira-mcp/requirements.txt`` currently pins ``fastmcp==3.3.*``, which caps
``mcp<2.0,>=1.24.0``.  In production ``mira-mcp`` containers today, explicit
``@wrap_mcp_tool`` / ``mcp_tool_span`` + ``SentryTraceMiddleware`` provide all
MCP span tracing, while ``init_mcp_sentry()`` automatically activates native
``MCPIntegration`` as soon as ``mcp>=2.0`` is present.  This test proves the
native ``MCPIntegration`` path end-to-end against real ``mcp>=2.0`` wire bytes.
"""

from __future__ import annotations

import importlib.metadata
import json
import socket
import sys
from pathlib import Path
from types import SimpleNamespace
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


def _parse_wire_envelopes(
    wire_envelopes: list[bytes],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
    spans: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    chunks: list[str] = []
    for raw in wire_envelopes:
        text = raw.decode("utf-8", errors="replace")
        chunks.append(text)
        lines = [line for line in text.splitlines() if line.strip()]
        idx = 1
        while idx + 1 < len(lines):
            item_hdr = json.loads(lines[idx])
            item_body = json.loads(lines[idx + 1])
            item_type = item_hdr.get("type")
            if item_type == "span" and isinstance(item_body.get("items"), list):
                spans.extend(item_body["items"])
            elif item_type == "event":
                events.append(item_body)
            idx += 2
    return spans, events, "\n".join(chunks)


def _attr_val(span: dict[str, Any], key: str) -> Any:
    raw = (span.get("attributes") or {}).get(key)
    if isinstance(raw, dict) and "value" in raw:
        return raw["value"]
    return raw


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


@pytest.mark.asyncio
async def test_native_mcp_integration_registers_and_strips_tool_payloads_on_wire(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify native MCPIntegration constructs, activates inside init_mcp_sentry(),
    patches mcp.server.lowlevel.Server, emits a native mcp.server span, and leaks
    zero synthetic tool inputs/outputs or disallowed attributes onto the wire."""
    import mcp.server.lowlevel as mcp_lowlevel
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
    import sentry_sdk
    from sentry_sdk.integrations.mcp import MCPIntegration, _sentry_middleware

    # 1. Confirm real mcp>=2.0 is installed (no skip, no DidNotEnable catch).
    mcp_ver_str = importlib.metadata.version("mcp")
    major = int(mcp_ver_str.split(".")[0])
    assert major >= 2, f"Expected mcp>=2.0 for native MCPIntegration, got {mcp_ver_str}"

    # 2. Constructor takes zero kwargs in sentry-sdk 3.x (removed include_prompts).
    direct_integration = MCPIntegration()
    assert isinstance(direct_integration, MCPIntegration)

    # 3. init_mcp_sentry() registers native MCPIntegration with metadata-only data_collection.
    attempted = _install_socket_blocker(monkeypatch)
    wire_envelopes: list[bytes] = []

    class _WireCapturingTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            wire_envelopes.append(envelope.serialize())

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/6689")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "offline-native-mcp-test")

    assert smt.init_mcp_sentry("mira-mcp", transport=_WireCapturingTransport()) is True

    client = sentry_sdk.get_client()
    assert "mcp" in client.integrations, f"MCPIntegration not active: {sorted(client.integrations)}"
    assert isinstance(client.integrations["mcp"], MCPIntegration)
    assert client.options["data_collection"]["mcp"] == {"inputs": False, "outputs": False}

    # 4. Real mcp.server.lowlevel.Server gets patched with _sentry_middleware automatically.
    server = mcp_lowlevel.Server("synth-mira-mcp-server")
    assert _sentry_middleware in server.middleware

    # 5. Execute native patched middleware on a synthetic tools/call carrying PII/secret canaries.
    synth_secret = "sk-" + "live-nativemcpcanary999"
    canaries = (
        "CANARY_NATIVE_MCP_ARG_4411",
        "CANARY_NATIVE_MCP_RESULT_7722",
        "10.77.66.55",
        synth_secret,
    )

    ctx = SimpleNamespace(
        method="tools/call",
        request_id="req-synth-99",
        request=None,
        params={
            "name": "synth_fault_lookup",
            "arguments": {
                "asset_id": "CANARY_NATIVE_MCP_ARG_4411",
                "host_ip": "10.77.66.55",
                "token": synth_secret,
            },
        },
    )

    async def _call_next(_ctx: Any) -> dict[str, Any]:
        return {
            "structuredContent": {
                "notes": f"CANARY_NATIVE_MCP_RESULT_7722 {synth_secret}",
                "fault_code": "F004",
            }
        }

    with smt.isolated_mcp_trace_scope():
        result = await _sentry_middleware(ctx, _call_next)
    assert result["structuredContent"]["fault_code"] == "F004"

    smt.flush_mcp_sentry()
    assert attempted == []

    # 6. Audit exact serialized wire bytes: native span present, 0 canaries, 0 disallowed keys.
    wire_spans, wire_events, full_wire_text = _parse_wire_envelopes(wire_envelopes)
    assert wire_events == []
    assert len(wire_spans) >= 1

    native_spans = [
        sp
        for sp in wire_spans
        if _attr_val(sp, "sentry.op") == "mcp.server"
        and _attr_val(sp, "sentry.origin") == "auto.ai.mcp"
    ]
    assert len(native_spans) == 1, f"Expected 1 native mcp.server span, got {wire_spans}"

    native_sp = native_spans[0]
    assert native_sp["name"] == "tools/call synth_fault_lookup"
    assert _attr_val(native_sp, "gen_ai.tool.name") == "synth_fault_lookup"
    assert _attr_val(native_sp, "mcp.method.name") == "tools/call"
    assert _attr_val(native_sp, "mcp.transport") == "stdio"

    for canary in canaries:
        assert canary not in full_wire_text, f"Native MCP canary leaked onto wire: {canary}"

    for sp in wire_spans:
        attr_keys = set((sp.get("attributes") or {}).keys())
        disallowed = attr_keys - smt.ALLOWED_SPAN_ATTR_KEYS
        assert disallowed == set(), f"Disallowed native MCP span keys on wire: {disallowed}"
        assert not any(k.startswith("mcp.request.argument.") for k in attr_keys)
        assert "gen_ai.tool.call.result" not in attr_keys
