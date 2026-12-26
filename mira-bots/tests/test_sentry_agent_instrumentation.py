"""Offline TDD integration tests for MIRA Sentry Agent Tracing instrumentation (#6631).

Verifies real ``sentry-sdk>=3.0.0`` span emission (with outbound sockets blocked
and an in-memory Transport subclass) across:
1. InferenceRouter: sibling ``gen_ai.chat`` spans per provider attempt with token
   usage, reasoning-burn tagging, cascade fallback provenance, and OPSEC scrubbing.
2. InferenceRouter zero-egress no-op when SENTRY_DSN is unset.
3. RAGWorker: ``gen_ai.execute_tool`` (``rag_oem_retrieval``) ending BEFORE LLM
   invocation so ``rag_oem_retrieval`` and ``chat {model}`` are true siblings
   under ``invoke_agent mira-supervisor``, plus degraded tagging on empty KB.
4. Supervisor.process / process_full: full ``invoke_agent mira-supervisor`` tree
   with ``gen_ai.conversation.id``, ``execute_tool safety_loto_gate``,
   ``execute_tool rag_oem_retrieval``, ``chat {model}``, industrial tags, and
   error capture without breaking existing fallback return contracts.
5. Distributed ``sentry-trace`` + ``baggage`` continuation in ``mira-pipeline/main.py``.
6. Pseudonymous Telegram conversation/user binding in ``mira-bots/telegram/bot.py``
   without leaking raw Telegram display names/usernames.
"""

from __future__ import annotations

import json
import socket
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

_MIRA_BOTS_DIR = Path(__file__).resolve().parents[1]
_REPO_ROOT = _MIRA_BOTS_DIR.parent
if str(_MIRA_BOTS_DIR) not in sys.path:
    sys.path.insert(0, str(_MIRA_BOTS_DIR))

from shared import sentry_agent_tracing as sat  # noqa: E402
from shared.inference.router import InferenceRouter, _Provider  # noqa: E402
from shared.workers.rag_worker import RAGWorker  # noqa: E402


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


def _init_in_memory_sentry(
    monkeypatch: pytest.MonkeyPatch,
    *,
    service_name: str = "mira-test",
    metadata_only: bool | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[Any]]:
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

    def _collect_span(span: dict[str, Any], _hint: dict[str, Any]) -> dict[str, Any]:
        captured_spans.append(span)
        return span

    def _collect_event(event: dict[str, Any], _hint: dict[str, Any]) -> dict[str, Any]:
        captured_events.append(event)
        return event

    monkeypatch.setenv("SENTRY_DSN", "https://public@example.ingest.sentry.io/99")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "staging")
    monkeypatch.setenv("MIRA_GIT_COMMIT_SHA", "deadbeef")
    ok = sat.init_sentry(
        service_name,
        metadata_only=metadata_only,
        transport=_CapturingTransport(),
        extra_before_send=_collect_event,
        extra_before_send_span=_collect_span,
    )
    assert ok is True
    return captured_spans, captured_events, attempted


def _make_fake_http_response(
    content: str,
    *,
    prompt_tokens: int = 120,
    completion_tokens: int = 45,
    total_tokens: int | None = None,
    model: str = "test-model",
    finish_reason: str = "stop",
    reasoning_content: str | None = None,
    reasoning_tokens: int | None = None,
) -> MagicMock:
    msg: dict[str, Any] = {"content": content}
    if reasoning_content is not None:
        msg["reasoning_content"] = reasoning_content
    usage: dict[str, Any] = {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": (
            total_tokens if total_tokens is not None else prompt_tokens + completion_tokens
        ),
    }
    if reasoning_tokens is not None:
        usage["completion_tokens_details"] = {"reasoning_tokens": reasoning_tokens}
    resp = MagicMock()
    resp.raise_for_status = MagicMock()
    resp.json = MagicMock(
        return_value={
            "id": "chatcmpl-test123",
            "model": model,
            "choices": [{"message": msg, "finish_reason": finish_reason}],
            "usage": usage,
        }
    )
    return resp


class _QueuedAsyncClient:
    """Drop-in replacement for httpx.AsyncClient yielding queued responses."""

    def __init__(self, responses: list[Any]) -> None:
        self._responses = responses

    async def __aenter__(self) -> _QueuedAsyncClient:
        return self

    async def __aexit__(self, *_args: Any) -> bool:
        return False

    async def post(self, *_args: Any, **_kwargs: Any) -> Any:
        item = self._responses.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item


def _build_router(providers: list[_Provider]) -> InferenceRouter:
    with patch.dict("os.environ", {"INFERENCE_BACKEND": "local"}, clear=False):
        router = InferenceRouter()
    router.enabled = bool(providers)
    router.providers = providers
    return router


@pytest.mark.asyncio
async def test_inference_router_emits_gen_ai_chat_spans_cascade_and_reasoning_burn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_spans, _events, attempted = _init_in_memory_sentry(monkeypatch, metadata_only=False)

    router = _build_router(
        [
            _Provider(
                name="groq",
                api_url="https://api.groq.example/v1/chat/completions",
                api_key="gsk_fake_secret_value_1234",
                model="llama-3.3-70b-versatile",
            ),
            _Provider(
                name="cerebras",
                api_url="https://api.cerebras.example/v1/chat/completions",
                api_key="csk-fake_secret_value_5678",
                model="llama3.3-70b",
            ),
        ]
    )

    queued = [
        # Attempt 0 on groq: burns entire max_tokens on hidden reasoning -> empty reply
        _make_fake_http_response(
            "<think>thinking forever until cap hit",
            prompt_tokens=200,
            completion_tokens=1024,
            total_tokens=1224,
            model="llama-3.3-70b-versatile",
            finish_reason="length",
            reasoning_tokens=1024,
        ),
        # Attempt 1 on groq (reasoning retry with headroom): still empty -> cascade falls back
        _make_fake_http_response(
            "",
            prompt_tokens=200,
            completion_tokens=50,
            total_tokens=250,
            model="llama-3.3-70b-versatile",
            finish_reason="stop",
        ),
        # Attempt on cerebras (provider #2): succeeds with industrial content + PII to scrub
        _make_fake_http_response(
            "Check PowerFlex 525 service manual on 10.10.20.5 SN: ABC-99123 for F0004.",
            prompt_tokens=180,
            completion_tokens=65,
            total_tokens=245,
            model="llama3.3-70b",
            finish_reason="stop",
        ),
    ]

    with (
        patch(
            "shared.inference.router.httpx.AsyncClient",
            side_effect=lambda **_kw: _QueuedAsyncClient(queued),
        ),
        patch.object(router, "write_api_usage"),
    ):
        content, usage = await router.complete(
            [{"role": "user", "content": "Diagnose F0004 on 10.10.20.5"}],
            max_tokens=1024,
            session_id="tenant1_telegram_42",
        )

    sat.flush_sentry()

    assert "PowerFlex 525" in content
    assert usage["provider"] == "cerebras"
    assert attempted == []

    chat_spans = [
        s for s in captured_spans if s.get("attributes", {}).get("sentry.op") == "gen_ai.chat"
    ]
    assert len(chat_spans) == 3

    # Span 0: groq reasoning burn
    burn_attrs = chat_spans[0]["attributes"]
    assert chat_spans[0]["name"] == "chat llama-3.3-70b-versatile"
    assert burn_attrs["gen_ai.provider.name"] == "groq"
    assert burn_attrs["gen_ai.usage.input_tokens"] == 200
    assert burn_attrs["gen_ai.usage.output_tokens"] == 1024
    assert burn_attrs["gen_ai.usage.reasoning.output_tokens"] == 1024
    assert burn_attrs["mira.inference.empty_reply"] is True
    assert burn_attrs["mira.inference.reasoning_burn"] is True
    assert burn_attrs["mira.inference.reasoning_retry_triggered"] is True
    assert burn_attrs["mira.inference.cascade_attempt"] == 1

    # Span 2: cerebras fallback success
    ok_attrs = chat_spans[2]["attributes"]
    assert chat_spans[2]["name"] == "chat llama3.3-70b"
    assert ok_attrs["gen_ai.provider.name"] == "cerebras"
    assert ok_attrs["gen_ai.usage.input_tokens"] == 180
    assert ok_attrs["gen_ai.usage.output_tokens"] == 65
    assert ok_attrs["gen_ai.usage.total_tokens"] == 245
    assert ok_attrs["mira.inference.cascade_attempt"] == 2
    assert "groq" in str(ok_attrs.get("mira.inference.fallback_from", ""))

    # Scrubbing verified on emitted span payload
    dumped = json.dumps(chat_spans)
    assert "10.10.20.5" not in dumped
    assert "ABC-99123" not in dumped
    assert "gsk_fake_secret_value_1234" not in dumped
    assert "[IP]" in dumped
    assert "[SN]" in dumped
    assert "service manual" in dumped


@pytest.mark.asyncio
async def test_inference_router_zero_egress_noop_when_sentry_disabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempted = _install_socket_blocker(monkeypatch)
    assert sat.is_sentry_enabled() is False

    router = _build_router(
        [
            _Provider(
                name="groq",
                api_url="https://api.groq.example/v1/chat/completions",
                api_key="gsk_fake_123",
                model="llama-3.3-70b-versatile",
            )
        ]
    )

    queued = [
        _make_fake_http_response("Check DC bus voltage.", prompt_tokens=50, completion_tokens=20)
    ]
    with (
        patch(
            "shared.inference.router.httpx.AsyncClient",
            side_effect=lambda **_kw: _QueuedAsyncClient(queued),
        ),
        patch.object(router, "write_api_usage"),
    ):
        content, usage = await router.complete([{"role": "user", "content": "F0004 help"}])

    assert content == "Check DC bus voltage."
    assert usage["input_tokens"] == 50
    assert usage["output_tokens"] == 20
    assert attempted == []


@pytest.mark.asyncio
async def test_rag_worker_emits_sibling_tool_span_before_llm_chat_span(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_spans, _events, attempted = _init_in_memory_sentry(monkeypatch, metadata_only=False)

    router = _build_router(
        [
            _Provider(
                name="groq",
                api_url="https://api.groq.example/v1/chat/completions",
                api_key="gsk_fake_123",
                model="llama-3.3-70b-versatile",
            )
        ]
    )

    worker = RAGWorker(
        openwebui_url="http://localhost:8080",
        api_key="unused",
        collection_id="",
        router=router,
        tenant_id="tenant-demo",
    )

    fake_chunks = [
        {
            "content": "PowerFlex 525 F0004 UnderVoltage: monitor incoming AC line voltage.",
            "similarity": 0.91,
            "source": "PowerFlex-525-UM001.pdf",
            "title": "PowerFlex 525 User Manual",
            "manufacturer": "Rockwell Automation",
            "model_number": "PowerFlex 525",
            "retrieval_streams": ["vector", "fault_code"],
        }
    ]
    queued = [
        _make_fake_http_response(
            '{"reply": "Check incoming AC line voltage. [Source: PowerFlex 525 User Manual]", '
            '"next_state": "DIAGNOSIS", "confidence": "high"}',
            prompt_tokens=310,
            completion_tokens=42,
            model="llama-3.3-70b-versatile",
        )
    ]
    state: dict[str, Any] = {
        "state": "Q1",
        "exchange_count": 0,
        "asset_identified": "Rockwell Automation, PowerFlex 525",
        "context": {
            "uns_context": {
                "manufacturer": "Rockwell Automation",
                "model": "PowerFlex 525",
                "fault_code": "F0004",
            }
        },
    }

    with (
        patch.object(worker, "_embed_ollama", new=AsyncMock(return_value=[0.1, 0.2, 0.3])),
        patch(
            "shared.workers.rag_worker._neon_recall.recall_knowledge",
            return_value=fake_chunks,
        ),
        patch(
            "shared.inference.router.httpx.AsyncClient",
            side_effect=lambda **_kw: _QueuedAsyncClient(queued),
        ),
        patch.object(router, "write_api_usage"),
    ):
        with sat.agent_span("mira-supervisor", conversation_id="tg:77"):
            raw = await worker.process(
                "PowerFlex 525 F0004 on 192.168.10.4",
                state,
                tenant_id="tenant-demo",
            )

    sat.flush_sentry()
    assert "AC line voltage" in raw
    assert attempted == []

    agent_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("sentry.op") == "gen_ai.invoke_agent"
    ]
    tool_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("sentry.op") == "gen_ai.execute_tool"
    ]
    chat_spans = [
        s for s in captured_spans if s.get("attributes", {}).get("sentry.op") == "gen_ai.chat"
    ]
    assert len(agent_spans) == 1
    assert len(tool_spans) == 1
    assert len(chat_spans) == 1

    agent_s = agent_spans[0]
    rag_s = tool_spans[0]
    chat_s = chat_spans[0]

    assert rag_s["name"] == "execute_tool rag_oem_retrieval"
    assert rag_s["attributes"]["gen_ai.tool.name"] == "rag_oem_retrieval"
    assert rag_s["attributes"]["mira.rag.chunk_count"] == 1
    assert rag_s["attributes"]["mira.rag.kb_status"] in ("partial", "covered")
    # CRITICAL Sentry AI Agents Dashboard invariant: tool and chat spans are SIBLINGS under invoke_agent
    assert rag_s["parent_span_id"] == agent_s["span_id"]
    assert chat_s["parent_span_id"] == agent_s["span_id"]
    assert chat_s["parent_span_id"] != rag_s["span_id"]
    assert "192.168.10.4" not in json.dumps(rag_s)
    assert "[IP]" in json.dumps(rag_s)


@pytest.mark.asyncio
async def test_rag_worker_tags_degraded_when_no_kb_coverage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_spans, _events, _attempted = _init_in_memory_sentry(monkeypatch)

    router = _build_router([])

    worker = RAGWorker(
        openwebui_url="http://localhost:8080",
        api_key="unused",
        collection_id="",
        router=router,
        tenant_id="tenant-demo",
    )
    state: dict[str, Any] = {
        "state": "Q1",
        "exchange_count": 0,
        "asset_identified": "Unknown Drive",
        "context": {},
    }

    with (
        patch.object(worker, "_embed_ollama", new=AsyncMock(return_value=[0.1, 0.2])),
        patch("shared.workers.rag_worker._neon_recall.recall_knowledge", return_value=[]),
        patch.object(worker, "_call_llm", new=AsyncMock(return_value="Need more details.")),
    ):
        with sat.agent_span("mira-supervisor", conversation_id="tg:78"):
            await worker.process("My drive is flashing red", state, tenant_id="tenant-demo")

    sat.flush_sentry()
    tool_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("gen_ai.tool.name") == "rag_oem_retrieval"
    ]
    assert len(tool_spans) == 1
    assert tool_spans[0]["attributes"]["mira.tool.status"] == "degraded"
    assert tool_spans[0]["attributes"]["mira.tool.degraded_reason"] == "no_kb_coverage"


@pytest.mark.asyncio
async def test_supervisor_process_full_emits_agent_safety_and_rag_hierarchy(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from shared.engine import Supervisor

    captured_spans, _events, attempted = _init_in_memory_sentry(monkeypatch, metadata_only=False)

    sup = Supervisor(
        db_path=str(tmp_path / "mira_test.db"),
        openwebui_url="http://localhost:8080",
        api_key="unused",
        collection_id="",
        tenant_id="tenant-demo",
    )
    sup.router.enabled = True
    sup.router.providers = [
        _Provider(
            name="groq",
            api_url="https://api.groq.example/v1/chat/completions",
            api_key="gsk_fake_123",
            model="llama-3.3-70b-versatile",
        )
    ]
    sup.rag.router = sup.router

    fake_chunks = [
        {
            "content": "PowerFlex 525 F0004 UnderVoltage: de-energize and verify LOTO before cabinet entry.",
            "similarity": 0.93,
            "source": "PowerFlex-525-UM001.pdf",
            "title": "PowerFlex 525 User Manual",
            "manufacturer": "Rockwell Automation",
            "model_number": "PowerFlex 525",
            "retrieval_streams": ["vector", "fault_code"],
        }
    ]
    queued = [
        _make_fake_http_response(
            '{"reply": "Stop and apply LOTO before inspecting the 480V cabinet. '
            '[Source: PowerFlex 525 User Manual]", "next_state": "DIAGNOSIS", "confidence": "high"}',
            prompt_tokens=240,
            completion_tokens=38,
            model="llama-3.3-70b-versatile",
        )
    ]

    with (
        patch.object(sup.rag, "_embed_ollama", new=AsyncMock(return_value=[0.1, 0.2, 0.3])),
        patch("shared.workers.rag_worker._neon_recall.recall_knowledge", return_value=fake_chunks),
        patch(
            "shared.inference.router.httpx.AsyncClient",
            side_effect=lambda **_kw: _QueuedAsyncClient(queued),
        ),
        patch.object(sup.router, "write_api_usage"),
        patch("shared.engine.push_safety_alert", new=AsyncMock(return_value=None)),
        patch(
            "shared.engine.route_intent",
            new=AsyncMock(return_value={"intent": "safety_concern", "confidence": 0.99}),
        ),
    ):
        result = await sup.process_full(
            "chat-99",
            "PowerFlex 525 F0004 smoke and arc flash in cabinet at 192.168.1.50 — can I open it live?",
            platform="telegram",
            tenant_id="tenant-demo",
        )

    sat.flush_sentry()
    assert result.get("safety_flag") is True
    assert attempted == []

    agent_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("sentry.op") == "gen_ai.invoke_agent"
    ]
    safety_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("gen_ai.tool.name") == "safety_loto_gate"
    ]
    rag_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("gen_ai.tool.name") == "rag_oem_retrieval"
    ]
    chat_spans = [
        s for s in captured_spans if s.get("attributes", {}).get("sentry.op") == "gen_ai.chat"
    ]

    assert len(agent_spans) == 1
    assert len(safety_spans) == 1
    assert len(rag_spans) == 1
    assert len(chat_spans) >= 1

    root = agent_spans[0]
    assert root["name"] == "invoke_agent mira-supervisor"
    assert root["attributes"]["gen_ai.conversation.id"] == "telegram:chat-99"
    assert root["attributes"]["mira.safety_tier"] == "DANGER"
    assert root["attributes"]["mira.safety_flag"] is True
    assert "F0004" in str(root["attributes"].get("mira.fault_code", ""))

    # All child spans share the same trace_id as the root agent span
    trace_id = root["trace_id"]
    assert safety_spans[0]["trace_id"] == trace_id
    assert safety_spans[0]["attributes"]["mira.safety_tier"] == "DANGER"
    assert rag_spans[0]["trace_id"] == trace_id
    assert chat_spans[-1]["trace_id"] == trace_id

    # Plant IP scrubbed across entire trace
    dumped = json.dumps(captured_spans)
    assert "192.168.1.50" not in dumped
    assert "[IP]" in dumped


@pytest.mark.asyncio
async def test_supervisor_process_captures_error_and_preserves_fallback_reply(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from shared.engine import GENERIC_ENGINE_ERROR, Supervisor

    _spans, captured_events, attempted = _init_in_memory_sentry(monkeypatch, metadata_only=False)

    sup = Supervisor(
        db_path=str(tmp_path / "mira_err.db"),
        openwebui_url="http://localhost:8080",
        api_key="unused",
        collection_id="",
        tenant_id="tenant-demo",
    )

    with patch.object(
        sup,
        "process_full",
        new=AsyncMock(side_effect=RuntimeError("PLC bridge failure at 10.0.0.9")),
    ):
        reply = await sup.process("chat-err-1", "Check conveyor motor", platform="telegram")

    sat.flush_sentry()
    assert reply == GENERIC_ENGINE_ERROR
    assert attempted == []
    assert len(captured_events) == 1
    serialized = json.dumps(captured_events[0])
    assert "10.0.0.9" not in serialized
    assert "[IP]" in serialized


def test_telegram_bind_context_uses_pseudonymous_ids_no_pii(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Telegram Sentry binding helper must set tg:{chat_id} and never attach user first_name."""
    captured_spans, _events, attempted = _init_in_memory_sentry(
        monkeypatch, service_name="mira-telegram"
    )
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "dummy-token-for-testing")
    monkeypatch.setenv("OPENWEBUI_BASE_URL", "http://localhost:8080")
    monkeypatch.setenv("OPENWEBUI_API_KEY", "")
    monkeypatch.setenv("KNOWLEDGE_COLLECTION_ID", "dummy-collection")
    monkeypatch.setenv("VISION_MODEL", "qwen2.5vl:7b")
    monkeypatch.setenv("MIRA_DB_PATH", str(tmp_path / "tg_sentry_test.db"))
    monkeypatch.setenv("PHOTO_QUEUE_DB_PATH", str(tmp_path / "photo_batches.db"))
    monkeypatch.syspath_prepend(str(_MIRA_BOTS_DIR / "telegram"))
    sys.modules.pop("chat_adapter", None)

    import bot as telegram_bot  # type: ignore[import-not-found]

    fake_update = SimpleNamespace(
        effective_chat=SimpleNamespace(id=987654321),
        effective_user=SimpleNamespace(
            id=123456, first_name="SecretTechName", username="secretuser"
        ),
    )
    telegram_bot._bind_telegram_sentry_context(fake_update, input_kind="text")
    with sat.agent_span("mira-supervisor"):
        pass
    sat.flush_sentry()

    assert attempted == []
    assert len(captured_spans) == 1
    attrs = captured_spans[0]["attributes"]
    # In default metadata-only mode, raw Telegram chat IDs must be replaced with
    # keyed HMAC pseudonyms (`conv:<16-hex>`), never emitted raw or unsalted.
    import hashlib

    conv_id = attrs["gen_ai.conversation.id"]
    assert conv_id.startswith("conv:") and len(conv_id) == len("conv:") + 16
    assert conv_id != f"conv:{hashlib.sha256(b'tg:987654321').hexdigest()[:16]}"
    dumped = json.dumps(captured_spans)
    assert "987654321" not in dumped
    assert "SecretTechName" not in dumped
    assert "secretuser" not in dumped


@pytest.mark.asyncio
async def test_pipeline_continues_incoming_sentry_trace_header(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """mira-pipeline /v1/chat/completions must continue incoming sentry-trace + baggage headers."""
    import importlib.util

    captured_spans, _events, attempted = _init_in_memory_sentry(
        monkeypatch, service_name="mira-pipeline"
    )

    pipeline_dir = _REPO_ROOT / "mira-pipeline"
    monkeypatch.syspath_prepend(str(pipeline_dir))

    spec = importlib.util.spec_from_file_location(
        "mira_pipeline_main_sentry_test", pipeline_dir / "main.py"
    )
    assert spec is not None and spec.loader is not None
    pipeline_main = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, pipeline_main)
    spec.loader.exec_module(pipeline_main)

    incoming_trace_id = "11223344556677889900aabbccddeeff"
    incoming_parent_span = "0011223344556677"
    incoming_headers = {
        "sentry-trace": f"{incoming_trace_id}-{incoming_parent_span}-1",
        "baggage": f"sentry-trace_id={incoming_trace_id},sentry-sampled=true",
        "x-openwebui-chat-id": "owui-chat-55",
    }

    class _FakeEngine:
        async def process(self, chat_id: str, message: str, **_kwargs: Any) -> str:
            with sat.agent_span("mira-supervisor", conversation_id=f"openwebui:{chat_id}") as sp:
                sp.set_output("Diagnosed OK")
            return "Diagnosed OK"

    fake_request = SimpleNamespace(headers=incoming_headers)
    req_body = pipeline_main.ChatCompletionRequest(
        messages=[pipeline_main.ChatMessage(role="user", content="PowerFlex 525 F0004")],
        stream=False,
    )

    monkeypatch.setattr(pipeline_main, "engine", _FakeEngine())
    monkeypatch.setattr(pipeline_main, "memory", None)
    monkeypatch.setattr(pipeline_main, "process_pending_scan", lambda *_a, **_kw: False)
    monkeypatch.setattr(pipeline_main, "_detect_and_rollback_regenerate", lambda *_a, **_kw: None)

    resp = await pipeline_main.chat_completions(fake_request, req_body)
    sat.flush_sentry()

    assert resp["choices"][0]["message"]["content"] == "Diagnosed OK"
    assert attempted == []

    agent_spans = [
        s
        for s in captured_spans
        if s.get("attributes", {}).get("sentry.op") == "gen_ai.invoke_agent"
    ]
    assert len(agent_spans) == 1
    assert agent_spans[0]["trace_id"] == incoming_trace_id
    assert agent_spans[0]["parent_span_id"] == incoming_parent_span
