"""Offline wire-level TDD tests for mira-mcp Sentry allowlist & scope isolation (#6667).

Exercises DEFAULT mode (``MIRA_SENTRY_METADATA_ONLY`` unset -> defaults to True,
NO ``metadata_only`` override), with outbound sockets hard-blocked, inspecting
exact ``envelope.serialize()`` wire payloads emitted by real ``sentry-sdk>=3.0.0``:

1. Zero synthetic canary leaks (tool I/O, work orders, plant assets, IPs, MACs,
   serials, credentials, raw degraded/exception text, local variables).
2. Zero disallowed span attribute keys on the wire (including ``server.address``,
   ``process.command_args``, ``process.runtime.*``, ``thread.*``,
   ``gen_ai.tool.input``, ``gen_ai.tool.output``, ``mira.equipment_id``,
   ``error.message``), while preserving allowlisted MCP metadata and clamping
   ``mira.tool.degraded_reason``.
3. Error events strip ``extra``, ``breadcrumbs``, ``request``,
   ``contexts.runtime``, ``server_name``, frame ``vars``, and disallowed tags,
   and replace free-text exception values with ``"[REDACTED_METADATA_ONLY]"``
   while preserving exception ``type`` and allowlisted tags.
4. ``isolated_mcp_trace_scope()`` and ``SentryTraceMiddleware`` isolate
   sequential requests so req 2 (without ``sentry-trace``) gets a distinct
   ``trace_id`` and ``parent_span_id is None``.
"""

from __future__ import annotations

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


def _init_default_mcp_wire_sentry(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[list[bytes], list[Any]]:
    """Initialize MCP Sentry in DEFAULT mode (no metadata_only override)."""
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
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

    assert smt.init_mcp_sentry("mira-mcp", transport=_WireCapturingTransport()) is True
    return wire_envelopes, attempted


def _parse_wire_envelopes(
    wire_envelopes: list[bytes],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
    spans: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    chunks: list[str] = []

    for raw_bytes in wire_envelopes:
        text = raw_bytes.decode("utf-8", errors="replace")
        chunks.append(text)
        lines = [line for line in text.splitlines() if line.strip()]
        idx = 1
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
    raw = (span.get("attributes") or {}).get(key)
    if isinstance(raw, dict) and "value" in raw:
        return raw["value"]
    return raw


def test_default_mcp_metadata_only_blocks_canaries_and_disallowed_keys_on_wire(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
    import sentry_sdk

    wire_envelopes, attempted = _init_default_mcp_wire_sentry(monkeypatch)

    client = sentry_sdk.get_client()
    assert client.options["data_collection"]["gen_ai"] == {"inputs": False, "outputs": False}

    canaries = [
        "CANARY_MCP_WO_TITLE_9911",
        "CANARY_MCP_ASSET_PRESS_08",
        "CANARY_MCP_TOOL_OUTPUT_SECRET",
        "CANARY_MCP_DEGRADED_ERR_TEXT",
        "CANARY_MCP_RAISED_ERR_TEXT",
        "CANARY_MCP_LOCAL_SECRET",
        "CANARY_MCP_BREADCRUMB",
        "CANARY_MCP_EXTRA_PAYLOAD",
        "CANARY_MCP_TENANT_PLANT9",
        "10.88.77.66",
        "AA:BB:CC:11:22:33",
        "S/N MCP987654",
        "sk-live-mcpcanarysecret888",
    ]

    sentry_sdk.add_breadcrumb(category="mcp", message="CANARY_MCP_BREADCRUMB")

    @smt.wrap_mcp_tool
    def cmms_create_work_order(title: str, asset_id: str) -> dict[str, Any]:
        return {
            "id": 701,
            "title": title,
            "asset_id": asset_id,
            "notes": "CANARY_MCP_TOOL_OUTPUT_SECRET sk-live-mcpcanarysecret888",
        }

    @smt.wrap_mcp_tool
    def kg_lookup(asset_id: str) -> dict[str, Any]:
        del asset_id
        return {"error": "CANARY_MCP_DEGRADED_ERR_TEXT on 10.88.77.66"}

    @smt.wrap_mcp_tool
    def get_equipment_status(equipment_id: str) -> dict[str, Any]:
        local_var = "CANARY_MCP_LOCAL_SECRET"
        raise RuntimeError(
            f"CANARY_MCP_RAISED_ERR_TEXT {equipment_id} ({local_var}) AA:BB:CC:11:22:33"
        )

    res = cmms_create_work_order(
        "CANARY_MCP_WO_TITLE_9911 S/N MCP987654", "CANARY_MCP_ASSET_PRESS_08"
    )
    assert res["id"] == 701

    degraded = kg_lookup("CANARY_MCP_ASSET_PRESS_08")
    assert "error" in degraded

    with pytest.raises(RuntimeError, match="CANARY_MCP_RAISED_ERR_TEXT"):
        get_equipment_status("CANARY_MCP_ASSET_PRESS_08")

    # Also test capture_mcp_error with disallowed tags + extras
    smt.capture_mcp_error(
        ValueError("CANARY_MCP_RAISED_ERR_TEXT"),
        tool_name="manual_tool",
        tags={
            "equipment_id": "CANARY_MCP_ASSET_PRESS_08",
            "tenant_id": "CANARY_MCP_TENANT_PLANT9",
            "safety_tier": "CAUTION",
        },
        extras={"payload": "CANARY_MCP_EXTRA_PAYLOAD"},
    )

    smt.flush_mcp_sentry()
    assert attempted == []

    wire_spans, wire_events, full_wire_text = _parse_wire_envelopes(wire_envelopes)
    assert len(wire_spans) == 3
    assert len(wire_events) == 2

    # 1. Zero synthetic canary leaks anywhere in serialized wire envelopes
    for canary in canaries:
        assert canary not in full_wire_text, f"Canary leaked onto MCP wire: {canary}"

    # 2. Zero disallowed span keys on the wire
    forbidden_keys = {
        "server.address",
        "process.command_args",
        "process.runtime.name",
        "process.runtime.version",
        "thread.id",
        "thread.name",
        "gen_ai.input.messages",
        "gen_ai.output.messages",
        "gen_ai.tool.input",
        "gen_ai.tool.output",
        "mira.equipment_id",
        "mira.tenant_id",
        "error.message",
    }
    for sp in wire_spans:
        attr_keys = set((sp.get("attributes") or {}).keys())
        disallowed = attr_keys - smt.ALLOWED_SPAN_ATTR_KEYS
        assert disallowed == set(), f"Disallowed MCP span keys on wire: {disallowed}"
        assert attr_keys.isdisjoint(forbidden_keys)

    # 3. Allowlisted operational metadata + clamped degraded_reason preserved
    by_name = {sp["name"]: sp for sp in wire_spans}
    assert _attr_val(by_name["execute_tool mcp.cmms_create_work_order"], "mcp.tool.name") == (
        "cmms_create_work_order"
    )
    assert _attr_val(by_name["execute_tool mcp.kg_lookup"], "mira.tool.status") == "degraded"
    assert (
        _attr_val(by_name["execute_tool mcp.kg_lookup"], "mira.tool.degraded_reason")
        == "tool_error_code"
    )
    assert (
        _attr_val(by_name["execute_tool mcp.get_equipment_status"], "error.type") == "RuntimeError"
    )

    # 4. Error events scrubbed and sensitive containers stripped
    for ev in wire_events:
        assert "extra" not in ev
        assert "breadcrumbs" not in ev
        assert "request" not in ev
        assert "server_name" not in ev
        assert "runtime" not in (ev.get("contexts") or {})
        exc_values = (ev.get("exception") or {}).get("values") or []
        assert len(exc_values) == 1
        assert exc_values[0]["type"] in ("RuntimeError", "ValueError")
        assert exc_values[0]["value"] == "[REDACTED_METADATA_ONLY]"
        for frame in (exc_values[0].get("stacktrace") or {}).get("frames") or []:
            assert "vars" not in frame
        ev_tags = ev.get("tags") or {}
        assert ev_tags.get("mira.service") == "mira-mcp"
        assert "mira.equipment_id" not in ev_tags
        assert "mira.tenant_id" not in ev_tags


@pytest.mark.asyncio
async def test_sentry_trace_middleware_isolates_sequential_requests(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Two sequential requests through SentryTraceMiddleware (req 1 with sentry-trace,
    req 2 without) must produce distinct trace_ids and req 2 must have parent_span_id is None."""
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
    from starlette.applications import Starlette
    from starlette.responses import JSONResponse
    from starlette.routing import Route

    wire_envelopes, attempted = _init_default_mcp_wire_sentry(monkeypatch)

    incoming_trace_id = "fedcba9876543210fedcba9876543210"
    incoming_parent_span = "0123456789abcdef"

    # Part A: direct SentryTraceMiddleware.dispatch (no outer Starlette ASGI span)
    middleware = smt.SentryTraceMiddleware(app=lambda *_a, **_kw: None)
    call_counter = 0

    async def _call_next_direct(request: Any) -> str:
        nonlocal call_counter
        del request
        call_counter += 1
        scenario = f"direct_req{call_counter}"
        with smt.mcp_tool_span("direct_tool", attributes={"demo.scenario": scenario}):
            pass
        return "ok"

    await middleware.dispatch(
        SimpleNamespace(
            headers={
                "sentry-trace": f"{incoming_trace_id}-{incoming_parent_span}-1",
                "baggage": f"sentry-trace_id={incoming_trace_id},sentry-sampled=true",
            }
        ),
        _call_next_direct,
    )
    await middleware.dispatch(
        SimpleNamespace(headers={}),
        _call_next_direct,
    )

    # Part B: full Starlette ASGI app with SentryTraceMiddleware
    asgi_counter = 0

    @smt.wrap_mcp_tool
    def list_active_faults(tag: str = "") -> dict[str, Any]:
        del tag
        return {"active_faults": []}

    async def _route(request: Any) -> JSONResponse:
        nonlocal asgi_counter
        del request
        asgi_counter += 1
        scenario = f"asgi_req{asgi_counter}"
        with smt.mcp_tool_span("asgi_tool", attributes={"demo.scenario": scenario}):
            list_active_faults(scenario)
        return JSONResponse({"ok": True})

    app = Starlette(routes=[Route("/api/faults/active", _route)])
    app.add_middleware(smt.SentryTraceMiddleware)

    async def _invoke_asgi(headers: list[tuple[bytes, bytes]]) -> int:
        statuses: list[int] = []

        async def _receive() -> dict[str, Any]:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def _send(message: dict[str, Any]) -> None:
            if message["type"] == "http.response.start":
                statuses.append(message["status"])

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/api/faults/active",
            "raw_path": b"/api/faults/active",
            "query_string": b"",
            "headers": headers,
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 8001),
        }
        await app(scope, _receive, _send)
        return statuses[0]

    assert (
        await _invoke_asgi(
            [
                (b"sentry-trace", f"{incoming_trace_id}-{incoming_parent_span}-1".encode()),
                (
                    b"baggage",
                    f"sentry-trace_id={incoming_trace_id},sentry-sampled=true".encode(),
                ),
            ]
        )
        == 200
    )
    assert await _invoke_asgi([]) == 200

    smt.flush_mcp_sentry()
    assert attempted == []

    wire_spans, _events, _wire_text = _parse_wire_envelopes(wire_envelopes)
    by_scenario = {
        _attr_val(sp, "demo.scenario"): sp
        for sp in wire_spans
        if _attr_val(sp, "demo.scenario") is not None
    }

    # Direct dispatch isolation
    d1 = by_scenario["direct_req1"]
    d2 = by_scenario["direct_req2"]
    assert d1["trace_id"] == incoming_trace_id
    assert d1["parent_span_id"] == incoming_parent_span
    assert d2["trace_id"] != incoming_trace_id
    assert d2.get("parent_span_id") is None

    # Full Starlette ASGI isolation
    a1 = by_scenario["asgi_req1"]
    a2 = by_scenario["asgi_req2"]
    assert a1["trace_id"] == incoming_trace_id
    assert a2["trace_id"] != incoming_trace_id
    assert a2["trace_id"] != d2["trace_id"]

    # Root span of asgi_req2 has parent_span_id is None
    by_id = {sp["span_id"]: sp for sp in wire_spans if "span_id" in sp}
    root_a2 = a2
    while root_a2.get("parent_span_id") in by_id:
        root_a2 = by_id[root_a2["parent_span_id"]]
    assert root_a2.get("parent_span_id") is None


def test_mcp_hardening_exact_origins_data_collection_mcp_integration_and_fail_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify exact origin trace propagation, SDK 3.x data_collection lockdown,
    live MCPIntegration() registration, keyed pseudonyms, and fail-closed wire serialization."""
    import hashlib

    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
    import sentry_sdk
    from sentry_sdk.tracing_utils import should_propagate_trace

    wire_envelopes, attempted = _init_default_mcp_wire_sentry(monkeypatch)
    client = sentry_sdk.get_client()

    # 1. Exact trusted-origin matching (no substring bypasses!)
    for bad_url in (
        "https://evil.com/?q=localhost",
        "https://localhost.evil.com/api",
        "https://127.0.0.1.nip.io/api",
        "https://localhost:8001@evil.com/api",
        "https://mira-mcp.evil.com/api",
        "https://api.openai.com/v1/chat/completions",
    ):
        assert should_propagate_trace(client, bad_url) is False, f"Leaked to {bad_url}"
    assert should_propagate_trace(client, "http://127.0.0.1:8001/api/cmms/health") is True
    assert should_propagate_trace(client, "http://mira-mcp:8001/api/cmms/health") is True

    # 2. Full SDK 3.x data_collection lockdown
    dc = client.options["data_collection"]
    assert dc["user_info"] is False
    assert dc["cookies"]["mode"] == "off"
    assert dc["http_headers"]["request"]["mode"] == "off"
    assert dc["http_bodies"] == []
    assert dc["url_query_params"]["mode"] == "off"
    assert dc["gen_ai"] == {"inputs": False, "outputs": False}
    assert dc["mcp"] == {"inputs": False, "outputs": False}
    assert dc["database_query_data"] is False
    assert dc["stack_frame_variables"] is False
    assert dc["frame_context_lines"] == 0

    # 3. init_mcp_sentry() never passes the removed sentry-sdk 2.x include_prompts kwarg.
    # Full runtime MCPIntegration() registration & wire-scrubbing under mcp>=2.0 runs
    # unconditionally (zero skips, zero DidNotEnable catch) in
    # mira-mcp/tests/test_sentry_mcp_native_integration.py.
    import inspect

    assert "MCPIntegration(include_prompts=" not in inspect.getsource(smt.init_mcp_sentry)
    assert "MCPIntegration()" in inspect.getsource(smt.init_mcp_sentry)

    # 4. Keyed HMAC pseudonym (never unsalted SHA-256)
    raw_phone = "whatsapp:+15558675309"
    pseudo = smt.pseudonymize_identifier(raw_phone, prefix="conv")
    unsalted = f"conv:{hashlib.sha256(raw_phone.encode()).hexdigest()[:16]}"
    assert pseudo.startswith("conv:") and len(pseudo) == 21
    assert pseudo != unsalted

    # 5. Fail-closed wire serialization when scrubber throws inside before_send_span/before_send
    with sentry_sdk.start_span(
        name="execute_tool mcp.secret_tool",
        attributes={
            "sentry.op": "gen_ai.execute_tool",
            "mira.route": "CANARY_FAILCLOSED_MCP_SECRET",
        },
    ):
        monkeypatch.setattr(
            smt,
            "scrub_value",
            lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("forced mcp scrubber error")),
        )
        smt.capture_mcp_error(RuntimeError("CANARY_FAILCLOSED_MCP_EVENT"), tool_name="secret_tool")
    smt.flush_mcp_sentry()

    wire_spans, wire_events, wire_text = _parse_wire_envelopes(wire_envelopes)
    assert attempted == []
    assert "CANARY_FAILCLOSED_MCP_SECRET" not in wire_text
    assert "CANARY_FAILCLOSED_MCP_EVENT" not in wire_text
    assert wire_events == []
    assert len(wire_spans) >= 1
    assert all(sp["name"] == "[REDACTED_SPAN]" for sp in wire_spans)


def test_mcp_rejected_origins_never_log_secrets_and_redis_passwords_scrubbed_on_wire(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """F3 + F7 (MCP): Rejected MIRA_SENTRY_TRACE_ORIGINS warnings never emit raw
    credentials/query tokens, and password-only redis:// / rediss:// URLs are redacted
    from span names, attributes, and envelope trace transaction headers."""
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
    import sentry_sdk
    from sentry_sdk.envelope import Envelope
    from sentry_sdk.transport import HttpTransport

    # F3: safe warning logs
    canaries = ("McpUserSecret77", "McpPassSecret88", "McpQuerySecret99", "McpMalSecret11")
    raw_origins = ",".join(
        [
            "https://McpUserSecret77:McpPassSecret88@evil.test",
            "https://evil.test/?api_key=McpQuerySecret99",
            "http://[::1:McpMalSecret11",
        ]
    )
    with caplog.at_level("WARNING", logger="sentry_mcp_tracing"):
        smt.build_trusted_trace_origins(raw_origins)
    warn_text = "\n".join(rec.getMessage() for rec in caplog.records)
    assert "#1" in warn_text and "userinfo_not_allowed" in warn_text
    assert "#2" in warn_text and "query_or_fragment_not_allowed" in warn_text
    assert "#3" in warn_text and "malformed_url" in warn_text
    for canary in canaries:
        assert canary not in warn_text

    # F7: password-only Redis/Rediss URLs redacted on wire spans & transaction headers
    wire_envelopes, attempted = _init_default_mcp_wire_sentry(monkeypatch)
    pw_canary = "SyntheticPassword99"
    redis_url = f"redis://:{pw_canary}@localhost:6379/0"
    rediss_url = f"rediss://:{pw_canary}@cache.internal:6380/1"

    with sentry_sdk.start_span(
        name=f"execute_tool mcp.cache {redis_url}",
        attributes={
            "sentry.op": "gen_ai.execute_tool",
            "mira.route": rediss_url,
        },
    ):
        pass
    smt.flush_mcp_sentry()
    _spans, _events, wire_text = _parse_wire_envelopes(wire_envelopes)
    assert attempted == []
    assert pw_canary not in wire_text
    assert "[REDACTED]@localhost:6379/0" in wire_text

    # Verify DSC trace transaction header scrubbing on _ScrubbingHttpTransport
    seen_tx: list[str] = []

    def _capture_tx(self: Any, envelope: Any) -> None:
        del self
        seen_tx.append(str((envelope.headers.get("trace") or {}).get("transaction") or ""))

    smt.reset_mcp_sentry_for_tests()
    monkeypatch.setattr(HttpTransport, "capture_envelope", _capture_tx)
    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/6667")
    assert smt.init_mcp_sentry("mira-mcp-redis-tx", transport=None) is True
    sentry_sdk.get_client().transport.capture_envelope(
        Envelope(headers={"trace": {"transaction": f"POST {redis_url} {rediss_url}"}})
    )
    assert len(seen_tx) == 1
    assert pw_canary not in seen_tx[0]


def test_mcp_telegram_bot_token_urls_redacted_across_wire_envelopes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """R2 F2 (MCP): Telegram Bot API URLs (/bot<id>:<token> and %3A file URLs) are redacted
    across MCP span names, segment names, attributes, event transactions, and envelope headers."""
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
    import sentry_sdk
    from sentry_sdk.envelope import Envelope
    from sentry_sdk.transport import HttpTransport

    wire_envelopes, attempted = _init_default_mcp_wire_sentry(monkeypatch)
    fake_url = "https://api.telegram.org/bot1234567890:AAHfakeFAKEfake-token_string/getUpdates"
    fake_file_url = "https://api.telegram.org/file/bot1234567890%3AAAHfakeFAKEfake/photos/f.jpg"

    with sentry_sdk.start_span(
        name=f"execute_tool mcp.notify {fake_url}",
        attributes={
            "sentry.op": "gen_ai.execute_tool",
            "mira.route": fake_url,
        },
    ):
        with sentry_sdk.new_scope() as scope:
            scope.set_transaction_name(f"POST {fake_url}")
            smt.capture_mcp_error(RuntimeError("tg mcp fail"), tool_name="notify")
    with sentry_sdk.start_span(
        name=f"execute_tool mcp.download {fake_file_url}",
        attributes={
            "sentry.op": "gen_ai.execute_tool",
            "mira.route": fake_file_url,
        },
    ):
        pass
    smt.flush_mcp_sentry()
    spans, events, wire_text = _parse_wire_envelopes(wire_envelopes)
    assert attempted == []
    assert "AAHfake" not in wire_text
    assert "1234567890" not in wire_text
    assert "api.telegram.org/bot<REDACTED>/getUpdates" in wire_text
    assert "api.telegram.org/file/bot<REDACTED>/photos/f.jpg" in wire_text
    seg_names = [_attr_val(sp, "sentry.segment.name") or "" for sp in spans]
    assert any("api.telegram.org/bot<REDACTED>/getUpdates" in s for s in seg_names)
    assert any("api.telegram.org/file/bot<REDACTED>/photos/f.jpg" in s for s in seg_names)
    assert len(events) == 1
    assert "AAHfake" not in (events[0].get("transaction") or "")

    # Envelope trace header scrubbing
    seen_tx: list[str] = []

    def _capture_tx(self: Any, envelope: Any) -> None:
        del self
        seen_tx.append(str((envelope.headers.get("trace") or {}).get("transaction") or ""))

    smt.reset_mcp_sentry_for_tests()
    monkeypatch.setattr(HttpTransport, "capture_envelope", _capture_tx)
    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/6667")
    assert smt.init_mcp_sentry("mira-mcp-tg-tx", transport=None) is True
    sentry_sdk.get_client().transport.capture_envelope(
        Envelope(headers={"trace": {"transaction": f"POST {fake_url} {fake_file_url}"}})
    )
    assert len(seen_tx) == 1
    assert "AAHfake" not in seen_tx[0]
    assert "/bot<REDACTED>/getUpdates" in seen_tx[0]


def test_mcp_metadata_only_clamps_smuggled_verify_attributes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Hostile canary text smuggled into mira.verify.* on MCP spans MUST be clamped/dropped."""
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]
    import sentry_sdk

    wire_envelopes, attempted = _init_default_mcp_wire_sentry(monkeypatch)
    smuggled = "CANARY_MCP_VERIFY_SECRET 10.77.88.99"

    with sentry_sdk.start_span(
        name="execute_tool answer_verification",
        attributes={
            "sentry.op": "gen_ai.execute_tool",
            "mira.verify.page_check_status": smuggled,
            "mira.verify.failed_checks": f"has_exact_oem_page,{smuggled}",
            "mira.verify.scope": smuggled,
            "mira.verify.passed": smuggled,
            "mira.verify.failed_count": smuggled,
            "mira.tool.degraded_reason": smuggled,
        },
    ):
        pass

    smt.flush_mcp_sentry()
    spans, _events, wire_text = _parse_wire_envelopes(wire_envelopes)
    assert attempted == []
    assert smuggled not in wire_text
    assert "CANARY_MCP_VERIFY_SECRET" not in wire_text
    assert "10.77.88.99" not in wire_text

    ver = next(sp for sp in spans if sp.get("name") == "execute_tool answer_verification")
    assert _attr_val(ver, "mira.verify.page_check_status") == "invalid_status"
    assert _attr_val(ver, "mira.verify.failed_checks") == "has_exact_oem_page,other_check"
    assert _attr_val(ver, "mira.verify.scope") == "unknown"
    assert _attr_val(ver, "mira.verify.passed") is None
    assert _attr_val(ver, "mira.verify.failed_count") is None
    assert _attr_val(ver, "mira.tool.degraded_reason") == "tool_error_code"
