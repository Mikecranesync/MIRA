"""Cross-service distributed trace propagation tests: mira-bots -> mira-mcp (#6633).

Collected by CI's main ``mira-bots/tests/`` job to enforce end-to-end
``sentry-trace`` + ``baggage`` propagation from MIRA HTTP callers
(``AtlasCMMSClient``, ``Supervisor._extract_schematic``, Telegram ``/equipment``
and ``/faults``) into ``mira-mcp`` tool spans with zero network egress.
"""

from __future__ import annotations

import socket
import sys
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

_MIRA_BOTS_DIR = Path(__file__).resolve().parents[1]
_REPO_ROOT = _MIRA_BOTS_DIR.parent
if str(_MIRA_BOTS_DIR) not in sys.path:
    sys.path.insert(0, str(_MIRA_BOTS_DIR))

from shared import sentry_agent_tracing as sat  # noqa: E402
from shared.integrations.atlas_cmms import AtlasCMMSClient  # noqa: E402


@pytest.fixture(autouse=True)
def _reset_sentry(monkeypatch: pytest.MonkeyPatch) -> Any:
    sat.reset_sentry_for_tests()
    for key in (
        "SENTRY_DSN",
        "SENTRY_ENVIRONMENT",
        "SENTRY_RELEASE",
        "SENTRY_TRACES_SAMPLE_RATE",
        "MIRA_SENTRY_ENABLED",
        "MIRA_OFFLINE_ONLY",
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


def _init_in_memory_sentry(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[list[dict[str, Any]], list[Any]]:
    import sentry_sdk

    attempted = _install_socket_blocker(monkeypatch)
    captured_spans: list[dict[str, Any]] = []

    class _CapturingTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            del envelope

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/88")
    assert (
        sat.init_sentry(
            "mira-bots",
            transport=_CapturingTransport(),
            extra_before_send_span=lambda sp, _h: (captured_spans.append(sp), sp)[1],
        )
        is True
    )
    return captured_spans, attempted


def test_atlas_cmms_client_propagates_sentry_trace_headers_into_mira_mcp(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_spans, attempted = _init_in_memory_sentry(monkeypatch)
    monkeypatch.syspath_prepend(str(_REPO_ROOT / "mira-mcp"))
    import sentry_mcp_tracing as smt  # type: ignore[import-not-found]

    # Point mira-mcp helper at the same active in-memory Sentry client for
    # deterministic offline verification of cross-service trace_id continuity.
    monkeypatch.setattr(smt, "_mcp_sentry_enabled", True)

    client = AtlasCMMSClient(base_url="http://mira-mcp:8001", api_key="test-key")

    outbound_headers: dict[str, str] = {}
    with sat.agent_span("mira-supervisor", conversation_id="tg:501"):
        outbound_headers = client._headers()

    assert "Authorization" in outbound_headers
    assert "sentry-trace" in outbound_headers
    assert "baggage" in outbound_headers

    # Simulate mira-mcp receiving those exact headers and executing a wrapped tool
    @smt.wrap_mcp_tool
    def cmms_create_work_order(title: str) -> dict[str, Any]:
        return {"id": 101, "title": title}

    smt.continue_mcp_trace(outbound_headers)
    res = cmms_create_work_order("Inspect CV-101 VFD")
    sat.flush_sentry()

    assert res["id"] == 101
    assert attempted == []

    agent_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("sentry.op") == "gen_ai.invoke_agent"
    ]
    mcp_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("mcp.tool.name") == "cmms_create_work_order"
    ]
    assert len(agent_spans) == 1
    assert len(mcp_spans) == 1
    # Exact same distributed trace_id across caller -> mira-mcp boundary
    assert mcp_spans[0]["trace_id"] == agent_spans[0]["trace_id"]
    assert mcp_spans[0]["parent_span_id"] == agent_spans[0]["span_id"]


@pytest.mark.asyncio
async def test_supervisor_extract_schematic_sends_sentry_trace_headers(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from shared.engine import Supervisor

    _spans, attempted = _init_in_memory_sentry(monkeypatch)
    sup = Supervisor(
        db_path=str(tmp_path / "sup_mcp.db"),
        openwebui_url="http://localhost:8080",
        api_key="unused",
        collection_id="",
        tenant_id="tenant-demo",
        mcp_base_url="http://mira-mcp:8001",
    )

    seen_headers: dict[str, str] = {}

    class _FakeClient:
        async def __aenter__(self) -> _FakeClient:
            return self

        async def __aexit__(self, *_a: Any) -> bool:
            return False

        async def post(self, url: str, **kwargs: Any) -> MagicMock:
            del url
            seen_headers.update(kwargs.get("headers") or {})
            resp = MagicMock()
            resp.status_code = 200
            resp.json.return_value = {"ok": True, "result": {"entities": []}}
            return resp

    with patch("shared.engine.httpx.AsyncClient", return_value=_FakeClient()):
        with sat.agent_span("mira-supervisor", conversation_id="tg:502"):
            result = await sup._extract_schematic("ZmFrZS1pbWFnZQ==")

    assert result == {"entities": []}
    assert "sentry-trace" in seen_headers
    assert "baggage" in seen_headers
    assert attempted == []


def test_atlas_cmms_client_headers_have_no_sentry_headers_when_disabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempted = _install_socket_blocker(monkeypatch)
    assert sat.is_sentry_enabled() is False

    client = AtlasCMMSClient(base_url="http://mira-mcp:8001", api_key="test-key")
    headers = client._headers()
    assert headers == {
        "Content-Type": "application/json",
        "Authorization": "Bearer test-key",
    }
    assert attempted == []
