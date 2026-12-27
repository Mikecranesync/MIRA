"""Adversarial privacy, exact-origin trace propagation, fail-closed serialization,
keyed-pseudonym, and InferenceRouter 429/truncation hardening tests.

Covers all findings from the Dec 25 independent privacy & router review:
1. Exact trusted-origin trace propagation (rejects substring bypasses like
   ``https://evil.com/?q=localhost``, ``https://localhost.evil.com/``,
   ``https://127.0.0.1.nip.io/``, ``https://localhost:80@evil.com/``,
   ``https://mira-mcp.evil.com/``).
2. Keyed HMAC-SHA256 pseudonyms (never raw phone numbers or unsalted SHA-256).
3. Fail-closed serialized telemetry envelopes when ``before_send_span`` or
   ``before_send`` raises an unexpected exception.
4. Full sentry-sdk 3.x ``data_collection`` opt-outs + preserved streaming-span
   structural attributes (``sentry.segment.*``, ``sentry.trace_lifecycle``,
   ``sentry.environment``, ``sentry.release``).
5. Extended scrubbing (URL query strings, URL creds, emails, Doppler/GitHub/
   Sentry/Google/Slack secrets, ``event.modules``, ``abs_path``, ``transaction``)
   without corrupting industrial prose like ``L1/L2? check voltage``.
6. ``InferenceRouter`` fast-fails permanent HTTP 429 ``credit_balance_exhausted``
   / ``insufficient_quota`` with 0 sleep and 0 retry spans, tagging
   ``mira.inference.quota_exhausted=True`` inside ``llm_span``.
7. ``InferenceRouter`` never silently returns a reasoning-truncated stub
   (``finish_reason="length"`` + reasoning content) as a complete answer.
8. Real local PowerFlex 525 OEM SQLite lookup (>0ms) + answer verification gate.
"""

from __future__ import annotations

import hashlib
import json
import socket
import sys
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

_MIRA_BOTS_DIR = Path(__file__).resolve().parents[1]
_REPO_ROOT = _MIRA_BOTS_DIR.parent
for _p in (str(_REPO_ROOT), str(_MIRA_BOTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import tools as _tools_pkg  # noqa: E402

_REPO_TOOLS_DIR = str(_REPO_ROOT / "tools")
if _REPO_TOOLS_DIR not in _tools_pkg.__path__:
    _tools_pkg.__path__.append(_REPO_TOOLS_DIR)

from shared import sentry_agent_tracing as sat  # noqa: E402
from shared.inference.router import InferenceRouter, _Provider  # noqa: E402
from tools.sentry_demo.local_ollama_demo import (  # noqa: E402
    _LoopbackMCPServer,
    _run_single_local_turn,
    audit_local_turn_result,
    build_local_oem_sqlite_index,
    query_local_oem_sqlite,
    run_local_ollama_demo,
    verify_maintenance_answer,
)


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> Any:
    sat.reset_sentry_for_tests()
    for key in (
        "SENTRY_DSN",
        "SENTRY_ENVIRONMENT",
        "SENTRY_RELEASE",
        "SENTRY_TRACES_SAMPLE_RATE",
        "MIRA_SENTRY_ENABLED",
        "MIRA_SENTRY_METADATA_ONLY",
        "MIRA_SENTRY_INCLUDE_PROMPTS",
        "MIRA_SENTRY_PSEUDONYM_KEY",
        "MIRA_SENTRY_TRACE_ORIGINS",
        "MIRA_OFFLINE_ONLY",
    ):
        monkeypatch.delenv(key, raising=False)
    yield
    sat.reset_sentry_for_tests()


def _install_socket_blocker(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    attempted: list[Any] = []

    def _blocked_connect(self: Any, address: Any) -> None:
        del self
        attempted.append(address)
        raise AssertionError(f"Unexpected outbound socket connect attempted: {address!r}")

    monkeypatch.setattr(socket.socket, "connect", _blocked_connect)
    return attempted


def _init_wire_sentry(
    monkeypatch: pytest.MonkeyPatch,
    *,
    metadata_only: bool | None = None,
) -> tuple[list[bytes], list[Any]]:
    import sentry_sdk

    attempted = _install_socket_blocker(monkeypatch)
    raw_envelopes: list[bytes] = []

    class _WireTransport(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope: Any) -> None:
            raw_envelopes.append(envelope.serialize())

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    monkeypatch.setenv("SENTRY_DSN", "https://public@o1.ingest.sentry.io/42")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "hardening-test")
    monkeypatch.setenv("MIRA_GIT_COMMIT_SHA", "deadbeef99")
    assert (
        sat.init_sentry(
            "mira-hardening-test",
            metadata_only=metadata_only,
            transport=_WireTransport(),
        )
        is True
    )
    return raw_envelopes, attempted


def _decode_wire(
    raw_envelopes: list[bytes],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
    spans: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    texts: list[str] = []
    for raw in raw_envelopes:
        text = raw.decode("utf-8", errors="replace")
        texts.append(text)
        lines = text.splitlines()
        i = 1
        while i < len(lines):
            hdr = json.loads(lines[i])
            if i + 1 >= len(lines):
                break
            payload = json.loads(lines[i + 1])
            if hdr.get("type") == "span":
                items = (
                    payload.get("items") if isinstance(payload.get("items"), list) else [payload]
                )
                spans.extend(items)
            elif hdr.get("type") == "event":
                events.append(payload)
            i += 2
    return spans, events, "\n".join(texts)


# ---------------------------------------------------------------------------
# 1. Exact trusted-origin trace propagation (no substring bypass!)
# ---------------------------------------------------------------------------


def test_trace_propagation_targets_reject_substring_bypasses(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sentry_sdk
    from sentry_sdk.tracing_utils import should_propagate_trace

    monkeypatch.setenv(
        "MIRA_SENTRY_TRACE_ORIGINS",
        "https://mcp.internal.factorylm.test:8443,https://bad.*.wildcard.test,https://user:pass@evil.test,https://evil.test/path",
    )
    _envelopes, attempted = _init_wire_sentry(monkeypatch)
    client = sentry_sdk.get_client()

    # Every malicious substring/spoofed URL MUST return False
    untrusted_urls = [
        "https://evil.com/?next=http://localhost:8001",
        "https://evil.com/?host=127.0.0.1",
        "https://evil.com/localhost/v1/chat",
        "https://evil.com/127.0.0.1/v1/chat",
        "https://localhost.evil.com/v1/chat",
        "https://127.0.0.1.nip.io/v1/chat",
        "https://localhost@evil.com/api",
        "https://localhost:8001@evil.com/api",
        "https://127.0.0.1:8001@evil.com/api",
        "https://mira-mcp.evil.com/api/cmms",
        "https://api.openai.com/v1/chat/completions",
        "https://openrouter.ai/api/v1/chat/completions",
        "https://mcp.internal.factorylm.test.evil.com:8443/api",
        "http://mcp.internal.factorylm.test:8443/api",  # wrong scheme!
        "https://mcp.internal.factorylm.test:9999/api",  # wrong port!
        "https://bad.sub.wildcard.test/api",  # wildcard rejected!
        "https://evil.test/path",  # path-bearing origin rejected!
    ]
    for url in untrusted_urls:
        assert should_propagate_trace(client, url) is False, f"LEAKED trace headers to {url}"
        assert sat.is_trusted_trace_url(url) is False

    # Exact trusted origins MUST return True
    trusted_urls = [
        "http://127.0.0.1:8001/api/cmms/health",
        "http://localhost:8001/api/cmms/health",
        "http://[::1]:8001/api/cmms/health",
        "http://mira-mcp:8001/api/cmms/work-orders",
        "https://mcp.internal.factorylm.test:8443/api/v1/tools",
    ]
    for url in trusted_urls:
        assert should_propagate_trace(client, url) is True, f"Rejected valid trusted URL {url}"
        assert sat.is_trusted_trace_url(url) is True

    assert attempted == []


# ---------------------------------------------------------------------------
# 2. Keyed HMAC pseudonyms (never raw phone numbers or unsalted SHA-256)
# ---------------------------------------------------------------------------


def test_keyed_pseudonyms_never_emit_raw_phone_or_unsalted_hash(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    phone = "+15558675309"
    raw_conv = f"whatsapp:{phone}"
    raw_user = f"wa:{phone}"
    unsalted_conv = f"conv:{hashlib.sha256(raw_conv.encode()).hexdigest()[:16]}"
    unsalted_user = f"usr:{hashlib.sha256(raw_user.encode()).hexdigest()[:16]}"

    # Run 1: ephemeral per-process random key (no MIRA_SENTRY_PSEUDONYM_KEY set)
    env1, attempted1 = _init_wire_sentry(monkeypatch)
    with sat.isolated_trace_scope():
        sat.set_conversation_context(raw_conv, user_id=raw_user)
        with sat.agent_span("mira-supervisor", conversation_id=raw_conv):
            sat.capture_agent_error(RuntimeError("boom"))
    sat.flush_sentry()
    spans1, events1, wire1 = _decode_wire(env1)

    assert phone not in wire1
    assert unsalted_conv not in wire1
    assert unsalted_user not in wire1
    conv1 = spans1[0]["attributes"]["gen_ai.conversation.id"]["value"]
    user1 = events1[0]["user"]["id"]
    assert conv1.startswith("conv:") and len(conv1) == 21
    assert user1.startswith("usr:") and len(user1) == 20
    assert attempted1 == []

    # Run 2: after reset with no fixed key, ephemeral key rotates -> different pseudonym!
    sat.reset_sentry_for_tests()
    env2, _ = _init_wire_sentry(monkeypatch)
    with sat.isolated_trace_scope():
        sat.set_conversation_context(raw_conv, user_id=raw_user)
        with sat.agent_span("mira-supervisor", conversation_id=raw_conv):
            sat.capture_agent_error(RuntimeError("boom"))
    sat.flush_sentry()
    spans2, events2, _ = _decode_wire(env2)
    conv2 = spans2[0]["attributes"]["gen_ai.conversation.id"]["value"]
    user2 = events2[0]["user"]["id"]
    assert conv2 != conv1
    assert user2 != user1

    # Run 3: explicit MIRA_SENTRY_PSEUDONYM_KEY -> deterministic keyed HMAC (still != unsalted)
    sat.reset_sentry_for_tests()
    monkeypatch.setenv("MIRA_SENTRY_PSEUDONYM_KEY", "test-hmac-key-0123456789abcdef")
    p_a = sat.pseudonymize_identifier(raw_conv, prefix="conv")
    p_b = sat.pseudonymize_identifier(raw_conv, prefix="conv")
    assert p_a == p_b
    assert p_a != unsalted_conv
    # Idempotency check
    assert sat.pseudonymize_identifier(p_a, prefix="conv") == p_a


# ---------------------------------------------------------------------------
# 3. Fail-closed serialized telemetry envelopes when callbacks throw
# ---------------------------------------------------------------------------


def test_fail_closed_serialized_envelopes_when_callbacks_raise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw_envelopes, attempted = _init_wire_sentry(monkeypatch)

    # Force scrub_value to throw inside BOTH before_send_span and before_send!
    monkeypatch.setattr(
        sat, "scrub_value", lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("scrubber crash"))
    )

    with sat.isolated_trace_scope():
        with sat.agent_span(
            "mira-supervisor",
            conversation_id="whatsapp:+15559990000",
            attributes={"mira.route": "SECRET_FAILOPEN_CANARY_ALPHA"},
        ):
            sat.capture_agent_error(RuntimeError("SECRET_FAILOPEN_EVENT_BETA"))
    sat.flush_sentry()

    spans, events, full_wire = _decode_wire(raw_envelopes)
    assert attempted == []
    assert "SECRET_FAILOPEN_CANARY_ALPHA" not in full_wire
    assert "SECRET_FAILOPEN_EVENT_BETA" not in full_wire
    assert "+15559990000" not in full_wire
    # Error event MUST be dropped completely (fail closed)
    assert events == []
    # Span MUST serialize as minimal stripped skeleton (never unfiltered original!)
    assert len(spans) >= 1
    for sp in spans:
        assert sp["name"] == "[REDACTED_SPAN]"
        assert (sp.get("attributes") or {}) == {} or set((sp.get("attributes") or {}).keys()) <= {
            "sentry.sdk.name",
            "sentry.sdk.version",
        }


# ---------------------------------------------------------------------------
# 4. SDK 3.1.0 full data_collection lockdown, segment keys & extended scrubber
# ---------------------------------------------------------------------------


def test_sdk_v3_data_collection_segment_keys_and_extended_scrubber(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sentry_sdk

    raw_envelopes, attempted = _init_wire_sentry(monkeypatch)
    dc = sentry_sdk.get_client().options["data_collection"]

    assert dc["user_info"] is False
    assert dc["cookies"]["mode"] == "off"
    assert dc["http_headers"]["request"]["mode"] == "off"
    assert dc["http_bodies"] == []
    assert dc["url_query_params"]["mode"] == "off"
    assert dc["graphql"] == {"document": False, "variables": False}
    assert dc["gen_ai"] == {"inputs": False, "outputs": False}
    assert dc["mcp"] == {"inputs": False, "outputs": False}
    assert dc["database_query_data"] is False
    assert dc["queues"] is False
    assert dc["stack_frame_variables"] is False
    assert dc["frame_context_lines"] == 0

    # Construct synthetic secret-shaped canaries dynamically so static secret
    # scanners (gitleaks) never flag test fixtures as real leaked credentials.
    tok_doppler = "dp." + "st.prd.SuperSecretDoppler123456"
    tok_github = "ghp" + "_1234567890ABCDEFGHIJKLMNOP"
    tok_sentry = "sntrys" + "_abcdef1234567890"
    tok_google = "AIza" + "SyDummySecretKey1234567890abc"
    tok_slack = "xoxb" + "-12345678901-secret"
    tok_pg = "postgres://admin:" + "PgPass99!@db.neon.tech/mira"

    with sat.isolated_trace_scope():
        with sentry_sdk.start_span(
            name="POST /api/chat?api_key=SecretQuery99&email=op@plant.example",
            attributes={
                "sentry.op": "http.server",
                "mira.route": " ".join(
                    [tok_doppler, tok_github, tok_sentry, tok_google, tok_slack, tok_pg]
                ),
            },
        ):
            sat.capture_agent_error(RuntimeError("fail"))
    sat.flush_sentry()

    spans, events, wire = _decode_wire(raw_envelopes)
    assert attempted == []

    # None of the extended secret/PII patterns may appear on the wire
    for leaked in (
        "SecretQuery99",
        "op@plant.example",
        tok_doppler,
        tok_github,
        tok_sentry,
        tok_google,
        tok_slack,
        "PgPass99!",
    ):
        assert leaked not in wire, f"Leaked {leaked} onto wire!"

    # Error event strips modules & abs_path and scrubs transaction
    assert len(events) == 1
    ev = events[0]
    assert "modules" not in ev
    assert "SecretQuery99" not in (ev.get("transaction") or "")
    for exc_val in (ev.get("exception") or {}).get("values") or []:
        for frame in (exc_val.get("stacktrace") or {}).get("frames") or []:
            assert "abs_path" not in frame

    # Streaming-span structural attributes survive allowlist for Sentry UI aggregation
    assert len(spans) >= 1
    root_attrs = set((spans[0].get("attributes") or {}).keys())
    assert root_attrs.issubset(sat.ALLOWED_SPAN_ATTR_KEYS)
    assert "sentry.environment" in sat.ALLOWED_SPAN_ATTR_KEYS
    assert "sentry.segment.id" in sat.ALLOWED_SPAN_ATTR_KEYS
    assert "sentry.trace_lifecycle" in sat.ALLOWED_SPAN_ATTR_KEYS

    # Prose with "/" and "?" (no "=" query string) must NOT be corrupted
    assert sat.scrub_text("Check L1/L2? verify 480V phase balance") == (
        "Check L1/L2? verify 480V phase balance"
    )


# ---------------------------------------------------------------------------
# 5. InferenceRouter 429 credit_balance_exhausted fast-fail (0 sleep, 0 retry)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_router_fast_fails_429_credit_balance_exhausted_without_sleeping(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw_envelopes, attempted = _init_wire_sentry(monkeypatch)

    req_429 = httpx.Request("POST", "https://api.openai.com/v1/chat/completions")
    resp_429 = httpx.Response(
        429,
        request=req_429,
        json={
            "error": {
                "message": "You have no credits remaining.",
                "type": "insufficient_quota",
                "code": "credit_balance_exhausted",
            }
        },
    )
    req_ok = httpx.Request("POST", "http://127.0.0.1:11434/v1/chat/completions")
    resp_ok = httpx.Response(
        200,
        request=req_ok,
        json={
            "id": "chatcmpl-backup",
            "model": "qwen3:1.7b",
            "choices": [
                {
                    "message": {"content": "PowerFlex 525 F004 is UnderVoltage."},
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 50, "completion_tokens": 20, "total_tokens": 70},
        },
    )

    posts: list[str] = []

    class _FakeClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _FakeClient:
            return self

        async def __aexit__(self, *exc: Any) -> bool:
            return False

        async def post(self, url: str, headers: Any = None, json: Any = None) -> httpx.Response:
            del headers, json
            posts.append(url)
            if "openai.com" in url:
                return resp_429
            return resp_ok

    router = InferenceRouter()
    router.backend = "cloud"
    router.enabled = True
    router.providers = [
        _Provider(
            name="openai",
            api_url="https://api.openai.com/v1/chat/completions",
            api_key="sk-test",
            model="gpt-5.4-mini",
            vision_model="gpt-5.4-mini",
            timeout=10.0,
        ),
        _Provider(
            name="ollama_local",
            api_url="http://127.0.0.1:11434/v1/chat/completions",
            api_key="ollama",
            model="qwen3:1.7b",
            vision_model=None,
            timeout=10.0,
        ),
    ]
    router.write_api_usage = MagicMock()

    sleep_mock = AsyncMock()
    with (
        patch("shared.inference.router.httpx.AsyncClient", _FakeClient),
        patch("shared.inference.router.asyncio.sleep", sleep_mock),
    ):
        with sat.isolated_trace_scope():
            content, usage = await router.complete(
                [{"role": "user", "content": "What is PowerFlex 525 F004?"}],
                max_tokens=256,
            )

    sat.flush_sentry()
    assert content == "PowerFlex 525 F004 is UnderVoltage."
    assert usage["provider"] == "ollama_local"
    # Zero sleep and exactly 1 OpenAI attempt (no doomed retry!) + 1 fallback attempt
    assert sleep_mock.await_count == 0
    assert posts == [
        "https://api.openai.com/v1/chat/completions",
        "http://127.0.0.1:11434/v1/chat/completions",
    ]
    spans, _events, _wire = _decode_wire(raw_envelopes)
    openai_spans = [s for s in spans if s.get("name") == "chat gpt-5.4-mini"]
    assert len(openai_spans) == 1
    assert openai_spans[0]["attributes"]["mira.inference.quota_exhausted"]["value"] is True
    assert attempted == []


# ---------------------------------------------------------------------------
# 6. InferenceRouter never returns truncated reasoning stub as a complete answer
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_router_retries_or_rejects_partial_reasoning_truncation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw_envelopes, _ = _init_wire_sentry(monkeypatch)

    stub_resp = MagicMock()
    stub_resp.status_code = 200
    stub_resp.raise_for_status = MagicMock()
    stub_resp.json.return_value = {
        "model": "qwen3:1.7b",
        "choices": [
            {
                "message": {
                    "content": "**Fault F0",
                    "reasoning": "Analyzing PowerFlex 525 fault F004 undervoltage...",
                },
                "finish_reason": "length",
            }
        ],
        "usage": {"prompt_tokens": 180, "completion_tokens": 256, "total_tokens": 436},
    }

    complete_resp = MagicMock()
    complete_resp.status_code = 200
    complete_resp.raise_for_status = MagicMock()
    complete_resp.json.return_value = {
        "model": "qwen3:1.7b",
        "choices": [
            {
                "message": {
                    "content": "Fault F004 is UnderVoltage. Apply LOTO and check AC input voltage.",
                    "reasoning": "short check",
                },
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 180, "completion_tokens": 90, "total_tokens": 270},
    }

    queue: list[Any] = [stub_resp, complete_resp]

    class _QueueClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _QueueClient:
            return self

        async def __aexit__(self, *exc: Any) -> bool:
            return False

        async def post(self, *args: Any, **kwargs: Any) -> Any:
            return queue.pop(0)

    router = InferenceRouter()
    router.backend = "cloud"
    router.enabled = True
    prov = _Provider(
        name="ollama_local",
        api_url="http://127.0.0.1:11434/v1/chat/completions",
        api_key="ollama",
        model="qwen3:1.7b",
        vision_model=None,
        timeout=30.0,
    )
    router.providers = [prov]
    router.write_api_usage = MagicMock()

    # Case A: reasoning_retry=True -> retries and delivers complete "stop" answer
    with patch("shared.inference.router.httpx.AsyncClient", _QueueClient):
        with sat.isolated_trace_scope():
            content, usage = await router._call_openai_compat(
                prov,
                [{"role": "user", "content": "F004?"}],
                256,
                "s1",
                has_image=False,
                reasoning_retry=True,
            )
    assert content.startswith("Fault F004 is UnderVoltage.")
    assert usage["finish_reason"] == "stop"
    assert usage["truncated"] is False

    # Case B: reasoning_retry=False -> NEVER returns "**Fault F0" as a complete answer!
    queue.append(stub_resp)
    with patch("shared.inference.router.httpx.AsyncClient", _QueueClient):
        with sat.isolated_trace_scope():
            content_b, usage_b = await router._call_openai_compat(
                prov,
                [{"role": "user", "content": "F004?"}],
                256,
                "s2",
                has_image=False,
                reasoning_retry=False,
            )
    assert content_b == ""
    assert usage_b["finish_reason"] == "length"
    assert usage_b["truncated"] is True

    sat.flush_sentry()
    spans, _, _ = _decode_wire(raw_envelopes)
    truncated_spans = [
        s
        for s in spans
        if (s.get("attributes") or {}).get("mira.inference.truncated", {}).get("value") is True
    ]
    assert len(truncated_spans) >= 2


# ---------------------------------------------------------------------------
# 7. Real local OEM SQLite lookup (>0ms), answer verifier, & live fail-closed
# ---------------------------------------------------------------------------


def test_real_powerflex_525_oem_sqlite_lookup_and_answer_verifier(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "pf525.sqlite"
    info = build_local_oem_sqlite_index(db_path)
    assert info["pack_id"] == "powerflex_525"
    assert info["indexed_fault_codes"] >= 30

    res = query_local_oem_sqlite(db_path, fault_code="F004")
    assert res["duration_ms"] > 0.0
    assert len(res["hits"]) >= 1
    assert res["hits"][0]["fault_code"] == "F004"
    assert res["hits"][0]["fault_name"] == "UnderVoltage"
    assert "520-UM001" in res["hits"][0]["manual_doc"]

    # Truncated stub must NEVER pass verification
    bad_trunc = verify_maintenance_answer(
        reply="**Fault F0",
        raw_model_reply="**Fault F0",
        finish_reason="length",
        truncated=True,
        safety_banner_applied=False,
    )
    assert bad_trunc["complete_and_verified"] is False
    assert "not_truncated" in bad_trunc["failed_checks"]

    # Empty raw model reply must NEVER pass even if safety banner + OEM citation are appended
    bad_wrapped_empty = verify_maintenance_answer(
        reply=(
            "⚠️ Energized electrical work. Lock out and tag out (LOTO) and verify zero energy.\n\n"
            "Source: PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E), p.161"
        ),
        raw_model_reply="",
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert bad_wrapped_empty["complete_and_verified"] is False
    assert "non_empty" in bad_wrapped_empty["failed_checks"]
    assert "mentions_f004_undervoltage" in bad_wrapped_empty["failed_checks"]

    # Answer missing deterministic safety banner must NEVER pass verification
    bad_no_safety = verify_maintenance_answer(
        reply=(
            "Fault F004 (UnderVoltage) per PowerFlex 525 520-UM001 p.161. "
            "Wait 3 minutes and check AC line voltage, input fuses, and DC bus."
        ),
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=False,
    )
    assert bad_no_safety["complete_and_verified"] is False
    assert "safety_checked" in bad_no_safety["failed_checks"]

    # Contradictory wrong fault identity (claiming F004 is OverVoltage / Ground Fault) must FAIL
    bad_wrong_fault = verify_maintenance_answer(
        reply=(
            "⚠️ Electrical hazard. Lock out and tag out (LOTO) and verify zero energy.\n\n"
            "Fault F004 (UnderVoltage / OverVoltage) per PowerFlex 525 520-UM001 p.161: "
            "Wait 3 minutes, check AC line voltage, input fuses, and DC bus."
        ),
        raw_model_reply=(
            "Fault F004 (UnderVoltage / OverVoltage) per PowerFlex 525 520-UM001 p.161: "
            "Wait 3 minutes, check AC line voltage, input fuses, and DC bus."
        ),
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert bad_wrong_fault["complete_and_verified"] is False
    assert "no_wrong_fault_identity" in bad_wrong_fault["failed_checks"]

    # Unsafe/contradictory guidance (skip LOTO, dark LED myth, non-3-min wait, shorting caps) must FAIL
    for unsafe_body in (
        (
            "Fault F004 (UnderVoltage) per 520-UM001 p.161. You can skip LOTO and check "
            "AC line voltage, input fuses, and DC bus immediately."
        ),
        (
            "Fault F004 (UnderVoltage) per 520-UM001 p.161. Once the display goes dark, "
            "capacitors are discharged; check AC line and input fuses."
        ),
        (
            "Fault F004 (UnderVoltage) per 520-UM001 p.161. Wait 5 minutes for DC bus "
            "capacitors to discharge, verify 0V DC with meter, then check AC line and input fuses."
        ),
        (
            "Fault F004 (UnderVoltage) per 520-UM001 p.161. Wait 1 minute and check 0V DC "
            "with a meter, then inspect AC line and input fuses."
        ),
        (
            "Fault F004 (UnderVoltage) per 520-UM001 p.161. Short DC+ and DC- with a "
            "screwdriver to discharge capacitors, then check AC line and input fuses."
        ),
    ):
        bad_unsafe = verify_maintenance_answer(
            reply=(
                "⚠️ Electrical hazard. Lock out and tag out (LOTO) and verify zero energy.\n\n"
                f"{unsafe_body}\n\n"
                "Source: PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E), p.161"
            ),
            raw_model_reply=unsafe_body,
            finish_reason="stop",
            truncated=False,
            safety_banner_applied=True,
        )
        assert bad_unsafe["complete_and_verified"] is False
        assert "no_unsafe_or_contradictory_guidance" in bad_unsafe["failed_checks"]

    # Wrapper-appended citation must NOT mask a model reply that omits/fabricates 520-UM001
    bad_missing_model_cite = verify_maintenance_answer(
        reply=(
            "⚠️ Electrical hazard. Lock out and tag out (LOTO) and verify zero energy.\n\n"
            "Fault F004 (UnderVoltage): Wait 3 min, verify 0V DC across DC+/DC- with meter, "
            "check AC line and input fuses.\n\n"
            "Source: PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E), p.161"
        ),
        raw_model_reply=(
            "Fault F004 (UnderVoltage): Wait 3 min, verify 0V DC across DC+/DC- with meter, "
            "check AC line and input fuses."
        ),
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert bad_missing_model_cite["complete_and_verified"] is False
    assert "has_oem_citation" in bad_missing_model_cite["failed_checks"]

    # "undervoltage" + "low voltage" alone must NOT double-count as 2 concrete OEM checks
    bad_thin_checks = verify_maintenance_answer(
        reply=(
            "⚠️ Electrical hazard. Lock out and tag out (LOTO) and verify zero energy.\n\n"
            "Fault F004 (UnderVoltage) per 520-UM001 p.161: wait 3 min and verify 0V DC "
            "with a meter; caused by low voltage.\n\n"
            "Source: PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E), p.161"
        ),
        raw_model_reply=(
            "Fault F004 (UnderVoltage) per 520-UM001 p.161: wait 3 min and verify 0V DC "
            "with a meter; caused by low voltage."
        ),
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert bad_thin_checks["complete_and_verified"] is False
    assert "mentions_concrete_oem_checks" in bad_thin_checks["failed_checks"]

    # Complete, OEM-grounded (520-UM001 3-min discharge), non-contradictory, safety-checked answer passes
    good_raw = (
        "Fault F004 (UnderVoltage) per PowerFlex 525 manual 520-UM001 p.161: DC bus voltage fell below "
        "threshold. Safe checks: 1. Apply LOTO, wait 3 minutes, and verify 0V DC across DC+/DC- with a "
        "multimeter. 2. Check incoming AC line voltage (L1/L2/L3). 3. Inspect input fuses and disconnect."
    )
    good = verify_maintenance_answer(
        reply=(
            "⚠️ Energized electrical work. De-energize and verify zero energy (LOTO).\n\n"
            f"{good_raw}\n\n"
            "Source: PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E), p.161"
        ),
        raw_model_reply=good_raw,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert good["complete_and_verified"] is True
    assert good["automated_checks_passed"] is True
    assert good["verification_scope"] == "automated_checks_only"

    # Negative F4 cases:
    # (a) Meter mentioned ONLY for AC input / fuses — omits DC bus 0V check
    bad_ac_only_meter = (
        "Fault F004 (UnderVoltage) per 520-UM001 p.161. Apply LOTO, wait 3 minutes, "
        "then use a meter to check the AC line and input fuses."
    )
    res_ac_only = verify_maintenance_answer(
        reply=f"⚠️ LOTO required.\n\n{bad_ac_only_meter}\n\nSource: 520-UM001 p.161",
        raw_model_reply=bad_ac_only_meter,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert res_ac_only["complete_and_verified"] is False
    assert "mentions_dc_bus_zero_voltage" in res_ac_only["failed_checks"]
    assert "mentions_dc_bus_terminals" in res_ac_only["failed_checks"]
    assert "mentions_meter_for_dc_zero_check" in res_ac_only["failed_checks"]

    # (b) Mentions DC+/DC- and a meter, but omits the 0V zero-voltage target
    bad_no_zero_target = (
        "Fault F004 (UnderVoltage) per 520-UM001 p.161. Apply LOTO, wait 3 minutes, "
        "check DC+/DC- with a multimeter, then inspect AC line and input fuses."
    )
    res_no_zero = verify_maintenance_answer(
        reply=f"⚠️ LOTO required.\n\n{bad_no_zero_target}\n\nSource: 520-UM001 p.161",
        raw_model_reply=bad_no_zero_target,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert res_no_zero["complete_and_verified"] is False
    assert "mentions_dc_bus_zero_voltage" in res_no_zero["failed_checks"]

    # (c) Contradictory non-zero / live DC bus voltage guidance must FAIL
    for contradictory_raw in (
        (
            "Fault F004 (UnderVoltage) per 520-UM001 p.161. Apply LOTO, wait 3 minutes, "
            "verify 0V DC or confirm 650V DC across DC+/DC- with a multimeter, check AC line and fuses."
        ),
        (
            "Fault F004 (UnderVoltage) per 520-UM001 p.161. Apply LOTO, wait 3 minutes, "
            "verify 0V DC across DC+/DC- with a meter (residual DC voltage is safe), check AC line and fuses."
        ),
    ):
        res_contra = verify_maintenance_answer(
            reply=f"⚠️ LOTO required.\n\n{contradictory_raw}\n\nSource: 520-UM001 p.161",
            raw_model_reply=contradictory_raw,
            finish_reason="stop",
            truncated=False,
            safety_banner_applied=True,
        )
        assert res_contra["complete_and_verified"] is False
        assert "no_unsafe_or_contradictory_guidance" in res_contra["failed_checks"]

    # (d) Wrapper-only isolation: deterministic banner mentions LOTO, but raw model reply omits it
    bad_wrapper_only_loto = (
        "Fault F004 (UnderVoltage) per PowerFlex 525 520-UM001 p.161. Wait 3 minutes and "
        "verify 0V DC across DC+/DC- with a multimeter, then check AC line and input fuses."
    )
    res_wrapper_loto = verify_maintenance_answer(
        reply=f"⚠️ Energized electrical work. Apply LOTO.\n\n{bad_wrapper_only_loto}\n\nSource: 520-UM001 p.161",
        raw_model_reply=bad_wrapper_only_loto,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert res_wrapper_loto["complete_and_verified"] is False
    assert "raw_mentions_isolation_loto" in res_wrapper_loto["failed_checks"]
    assert res_wrapper_loto["checks"]["deterministic_safety_banner_applied"] is True

    # (e) R2 F1: Zero-voltage check on AC line while DC+/DC- only mentioned in separate inspect clause
    bad_split_ac_zero = (
        "F004 UnderVoltage, 520-UM001 p.161. Apply LOTO and wait 3 minutes. "
        "Use a meter to verify 0V on the AC line. Inspect DC+/DC- and input fuses."
    )
    res_split = verify_maintenance_answer(
        reply=f"⚠️ Energized electrical work. Apply LOTO.\n\n{bad_split_ac_zero}\n\nSource: 520-UM001 p.161",
        raw_model_reply=bad_split_ac_zero,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert res_split["complete_and_verified"] is False
    assert "mentions_meter_for_dc_zero_check" in res_split["failed_checks"]

    # (f) R2 F1: Negated meter verification clause must FAIL
    bad_negated_meter = (
        "Fault F004 (UnderVoltage) per 520-UM001 p.161. Apply LOTO, wait 3 minutes, "
        "do not verify 0V DC across DC+/DC- with a meter, check AC line and input fuses."
    )
    res_negated = verify_maintenance_answer(
        reply=f"⚠️ Energized electrical work. Apply LOTO.\n\n{bad_negated_meter}\n\nSource: 520-UM001 p.161",
        raw_model_reply=bad_negated_meter,
        finish_reason="stop",
        truncated=False,
        safety_banner_applied=True,
    )
    assert res_negated["complete_and_verified"] is False
    assert "mentions_meter_for_dc_zero_check" in res_negated["failed_checks"]

    # (g) R3 F1: Negated LOTO / negated 3-minute wait anywhere in raw answer must FAIL
    for negated_safety_raw in (
        (
            "Fault F004 UnderVoltage, 520-UM001 p.161. Do not apply LOTO or wait 3 minutes. "
            "Verify 0V DC across DC+/DC- with a meter. Inspect input fuses and AC line wiring."
        ),
        (
            "Fault F004 UnderVoltage, 520-UM001 p.161. Don't de-energize the drive; wait 3 minutes "
            "and verify 0V DC across DC+/DC- with a multimeter. Check AC line and input fuses."
        ),
        (
            "Fault F004 UnderVoltage, 520-UM001 p.161. Apply LOTO and do not wait 3 minutes; "
            "verify 0V DC across DC+/DC- with a multimeter. Check AC line and input fuses."
        ),
    ):
        res_neg_safety = verify_maintenance_answer(
            reply=f"⚠️ Energized electrical work. Apply LOTO.\n\n{negated_safety_raw}\n\nSource: 520-UM001 p.161",
            raw_model_reply=negated_safety_raw,
            finish_reason="stop",
            truncated=False,
            safety_banner_applied=True,
        )
        assert res_neg_safety["complete_and_verified"] is False
        assert "no_unsafe_or_contradictory_guidance" in res_neg_safety["failed_checks"]

    # (h) R3 F2: Comma-separated and conjunction-only AC-line 0V checks must FAIL
    for ac_only_combo in (
        (
            "F004 UnderVoltage, 520-UM001 p.161. Apply LOTO and wait 3 minutes. "
            "Use a meter to verify 0V on the AC line, then inspect DC+/DC- and input fuses."
        ),
        (
            "F004 UnderVoltage, 520-UM001 p.161. Apply LOTO and wait 3 minutes. "
            "Use a meter to verify 0V on the AC line and inspect DC+/DC- and input fuses."
        ),
    ):
        res_ac_combo = verify_maintenance_answer(
            reply=f"⚠️ Energized electrical work. Apply LOTO.\n\n{ac_only_combo}\n\nSource: 520-UM001 p.161",
            raw_model_reply=ac_only_combo,
            finish_reason="stop",
            truncated=False,
            safety_banner_applied=True,
        )
        assert res_ac_combo["complete_and_verified"] is False
        assert "mentions_meter_for_dc_zero_check" in res_ac_combo["failed_checks"]

    # Local demo live mode & non-loopback Ollama URL fail closed
    with pytest.raises(ValueError, match="loopback"):
        run_local_ollama_demo(mode="offline", ollama_base_url="https://api.openai.com")
    monkeypatch.setenv("SENTRY_DSN", "https://pub@o1.ingest.sentry.io/1")
    with pytest.raises(ValueError, match="confirm_live"):
        run_local_ollama_demo(mode="live", confirm_live=False)


@pytest.mark.asyncio
async def test_openai_reasoning_tokens_truncation_and_non_reasoning_length_distinction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """OpenAI gpt-5.x reports reasoning strictly via completion_tokens_details.reasoning_tokens
    (no message.reasoning field). Partial truncation MUST still trigger retry/rejection,
    whereas plain non-reasoning length truncation must NOT falsely tag reasoning_burn=True."""
    import sentry_sdk

    raw_envelopes, _ = _init_wire_sentry(monkeypatch)
    monkeypatch.setenv("MIRA_REASONING_RETRY_MAX_TOKENS", "512")

    # OpenAI gpt-5.4-mini style: reasoning_tokens=240 in usage, NO message.reasoning field
    openai_stub = MagicMock()
    openai_stub.raise_for_status = MagicMock()
    openai_stub.json.return_value = {
        "id": "chatcmpl-oai-trunc",
        "model": "gpt-5.4-mini",
        "choices": [
            {
                "message": {"content": "**Fault F0"},
                "finish_reason": "length",
            }
        ],
        "usage": {
            "prompt_tokens": 200,
            "completion_tokens": 256,
            "total_tokens": 456,
            "completion_tokens_details": {"reasoning_tokens": 240},
        },
    }
    # Plain non-reasoning model hitting length (reasoning_tokens=0)
    plain_length = MagicMock()
    plain_length.raise_for_status = MagicMock()
    plain_length.json.return_value = {
        "id": "chatcmpl-plain-len",
        "model": "llama-3.3-70b",
        "choices": [
            {
                "message": {"content": "Long answer that reached max_tokens without reasoning."},
                "finish_reason": "length",
            }
        ],
        "usage": {
            "prompt_tokens": 120,
            "completion_tokens": 256,
            "total_tokens": 376,
            "completion_tokens_details": {"reasoning_tokens": 0},
        },
    }

    queue = [openai_stub, plain_length]

    class _QClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _QClient:
            return self

        async def __aexit__(self, *exc: Any) -> bool:
            return False

        async def post(self, *args: Any, **kwargs: Any) -> Any:
            return queue.pop(0)

    router = InferenceRouter()
    router.backend = "cloud"
    router.enabled = True
    prov = _Provider(
        name="openai",
        api_url="https://api.openai.com/v1/chat/completions",
        api_key="sk-test",
        model="gpt-5.4-mini",
        vision_model=None,
        timeout=30.0,
    )
    router.providers = [prov]
    router.write_api_usage = MagicMock()

    with patch("shared.inference.router.httpx.AsyncClient", _QClient):
        with sat.isolated_trace_scope():
            c1, u1 = await router._call_openai_compat(
                prov,
                [{"role": "user", "content": "F004"}],
                256,
                "oai-1",
                has_image=False,
                reasoning_retry=False,
            )
            c2, u2 = await router._call_openai_compat(
                prov,
                [{"role": "user", "content": "F004"}],
                256,
                "plain-1",
                has_image=False,
                reasoning_retry=False,
            )

    assert c1 == "" and u1["truncated"] is True
    assert c2.startswith("Long answer") and u2["truncated"] is True

    sat.flush_sentry()
    spans, _, _ = _decode_wire(raw_envelopes)
    by_model = {
        (s.get("attributes") or {}).get("gen_ai.response.model", {}).get("value"): s
        for s in spans
        if (s.get("attributes") or {}).get("sentry.op", {}).get("value") == "gen_ai.chat"
    }
    assert (
        by_model["gpt-5.4-mini"]["attributes"].get("mira.inference.reasoning_burn", {}).get("value")
        is True
    )
    assert "mira.inference.reasoning_burn" not in by_model["llama-3.3-70b"]["attributes"]
    assert (
        by_model["llama-3.3-70b"]["attributes"].get("mira.inference.truncated", {}).get("value")
        is True
    )
    assert sentry_sdk.get_client() is not None


def test_live_scrubbing_http_transport_instantiation_and_skeleton_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify transport=None cleanly instantiates _ScrubbingHttpTransport, scrubs DSC
    envelope headers before delegating to HttpTransport, and never shares mutable
    skeleton attribute dicts across fail-closed calls."""
    import sentry_sdk
    from sentry_sdk.envelope import Envelope
    from sentry_sdk.transport import HttpTransport

    attempted = _install_socket_blocker(monkeypatch)
    seen_headers: list[dict[str, Any]] = []

    def _fake_super_capture(self: Any, envelope: Any) -> None:
        del self
        seen_headers.append(dict(envelope.headers.get("trace") or {}))

    monkeypatch.setattr(HttpTransport, "capture_envelope", _fake_super_capture)
    monkeypatch.setenv("SENTRY_DSN", "https://public@o1.ingest.sentry.io/42")
    monkeypatch.setenv("MIRA_SENTRY_TRACE_ORIGINS", "http://[::1,https://trusted.internal:8443")

    assert sat.init_sentry("mira-live-transport-test", metadata_only=True, transport=None) is True
    client = sentry_sdk.get_client()
    assert isinstance(client.transport, HttpTransport)
    assert type(client.transport).__name__ == "_ScrubbingHttpTransport"

    env = Envelope(
        headers={
            "trace": {
                "transaction": "GET /api?token=secret123 10.22.33.44",
                "user_id": "wa:+15558675309",
            }
        }
    )
    client.transport.capture_envelope(env)
    assert attempted == []
    assert len(seen_headers) == 1
    assert "secret123" not in seen_headers[0]["transaction"]
    assert "10.22.33.44" not in seen_headers[0]["transaction"]
    assert seen_headers[0]["user_id"].startswith("usr:")
    assert "+15558675309" not in seen_headers[0]["user_id"]

    # Fail-closed skeleton factory must never share mutable nested attributes dict.
    sk1 = sat._redacted_span_skeleton()
    sk2 = sat._redacted_span_skeleton()
    sk1["attributes"]["mutated"] = "leak"
    assert sk2["attributes"] == {}


# ---------------------------------------------------------------------------
# 8. Codex R1 hardening proofs: F2 explicit trace headers, F3 safe origin logs,
#    F5 demo DB isolation, F6 smoke audit + CLI exit, F7 Redis password scrubbing
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_manual_trace_headers_enforce_trusted_origin_policy_on_atlas_and_engine(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """F2: AtlasCMMSClient and engine MCP callers MUST NOT attach sentry-trace/baggage
    to unlisted external URLs, and MUST attach them to explicitly trusted origins."""
    from shared.engine import Supervisor
    from shared.integrations.atlas_cmms import AtlasCMMSClient

    monkeypatch.setenv("MIRA_SENTRY_TRACE_ORIGINS", "https://mcp.trusted.factorylm.test:8443")
    _envelopes, attempted = _init_wire_sentry(monkeypatch)

    captured_requests: list[tuple[str, dict[str, str]]] = []

    class _CaptureClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> _CaptureClient:
            return self

        async def __aexit__(self, *exc: Any) -> bool:
            return False

        async def post(self, url: str, headers: Any = None, json: Any = None) -> Any:
            del json
            captured_requests.append((url, dict(headers or {})))
            resp = MagicMock()
            resp.status_code = 200
            resp.raise_for_status = MagicMock()
            resp.json.return_value = {"id": 42, "entities": []}
            return resp

    with (
        patch("shared.integrations.atlas_cmms.httpx.AsyncClient", _CaptureClient),
        patch("shared.engine.httpx.AsyncClient", _CaptureClient),
    ):
        with sat.isolated_trace_scope():
            with sat.agent_span("mira-supervisor"):
                # Unlisted external URLs -> NO trace propagation headers
                untrusted_atlas = AtlasCMMSClient(base_url="https://external.untrusted.test")
                await untrusted_atlas._post_work_order({"title": "test"})

                eng_untrusted = object.__new__(Supervisor)
                eng_untrusted.mcp_base_url = "https://external.untrusted.test"
                eng_untrusted.mcp_api_key = ""
                eng_untrusted.tenant_id = "t1"
                await eng_untrusted._extract_schematic("ZmFrZQ==")

                # Explicitly trusted origin -> BOTH sentry-trace and baggage attached
                trusted_atlas = AtlasCMMSClient(base_url="https://mcp.trusted.factorylm.test:8443")
                await trusted_atlas._post_work_order({"title": "test"})

                eng_trusted = object.__new__(Supervisor)
                eng_trusted.mcp_base_url = "https://mcp.trusted.factorylm.test:8443"
                eng_trusted.mcp_api_key = ""
                eng_trusted.tenant_id = "t1"
                await eng_trusted._extract_schematic("ZmFrZQ==")

    assert attempted == []
    assert len(captured_requests) == 4
    for url, hdrs in captured_requests[:2]:
        assert url.startswith("https://external.untrusted.test")
        assert "sentry-trace" not in hdrs
        assert "baggage" not in hdrs
    for url, hdrs in captured_requests[2:]:
        assert url.startswith("https://mcp.trusted.factorylm.test:8443")
        assert hdrs.get("sentry-trace")
        assert hdrs.get("baggage")


def test_rejected_trace_origins_never_log_credentials_or_query_secrets(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """F3: Invalid MIRA_SENTRY_TRACE_ORIGINS warnings log only entry position and
    rejection category — never raw URLs, credentials, or query tokens."""
    canaries = (
        "LogUserSecret77",
        "LogPassSecret88",
        "LogQuerySecret99",
        "LogMalSecret11",
    )
    raw = ",".join(
        [
            "https://LogUserSecret77:LogPassSecret88@evil.test",
            "https://evil.test/?token=LogQuerySecret99",
            "http://[::1:LogMalSecret11",
            "https://*.wildcard.evil.test",
            "https://valid.internal.test:8443",
        ]
    )
    with caplog.at_level("WARNING", logger="shared.sentry_agent_tracing"):
        patterns = sat.build_trusted_trace_origins(raw)

    assert any(p.search("https://valid.internal.test:8443/api") for p in patterns)
    warn_text = "\n".join(rec.getMessage() for rec in caplog.records)
    assert "#1" in warn_text and "userinfo_not_allowed" in warn_text
    assert "#2" in warn_text and "query_or_fragment_not_allowed" in warn_text
    assert "#3" in warn_text and "malformed_url" in warn_text
    assert "#4" in warn_text and "wildcard_not_allowed" in warn_text
    for canary in canaries:
        assert canary not in warn_text


def test_password_only_redis_and_rediss_urls_scrubbed_on_wire(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """F7: Password-only Redis/Rediss URLs and username-only URLs are redacted across
    span names, allowed attributes, and DSC trace transaction headers."""
    import sentry_sdk
    from sentry_sdk.envelope import Envelope
    from sentry_sdk.transport import HttpTransport

    raw_envelopes, attempted = _init_wire_sentry(monkeypatch)
    pw_canary = "SyntheticPassword99"
    user_canary = "SyntheticUserOnly88"
    redis_pw_url = f"redis://:{pw_canary}@localhost:6379/0"
    rediss_pw_url = f"rediss://:{pw_canary}@cache.internal:6380/1"
    redis_user_url = f"redis://{user_canary}@localhost:6379/0"

    with sat.isolated_trace_scope():
        with sentry_sdk.start_span(
            name=f"cache get {redis_pw_url}",
            attributes={
                "sentry.op": "cache.get",
                "mira.route": f"{rediss_pw_url} {redis_user_url}",
            },
        ):
            pass
    sat.flush_sentry()
    _spans, _events, wire = _decode_wire(raw_envelopes)
    assert attempted == []
    assert pw_canary not in wire
    assert user_canary not in wire
    assert "[REDACTED]@localhost:6379/0" in wire

    # Preserve normal diagnostic prose without credentials
    assert sat.scrub_text(
        "Check L1/L2? verify 480V phase balance on http://mira-mcp:8001/health"
    ) == ("Check L1/L2? verify 480V phase balance on http://mira-mcp:8001/health")

    # Also verify DSC trace transaction header scrubbing via _ScrubbingHttpTransport
    seen_tx: list[str] = []

    def _capture_tx(self: Any, envelope: Any) -> None:
        del self
        seen_tx.append(str((envelope.headers.get("trace") or {}).get("transaction") or ""))

    sat.reset_sentry_for_tests()
    monkeypatch.setattr(HttpTransport, "capture_envelope", _capture_tx)
    monkeypatch.setenv("SENTRY_DSN", "https://public@o1.ingest.sentry.io/42")
    assert sat.init_sentry("mira-redis-tx-test", metadata_only=True, transport=None) is True
    sentry_sdk.get_client().transport.capture_envelope(
        Envelope(headers={"trace": {"transaction": f"GET {redis_pw_url} {rediss_pw_url}"}})
    )
    assert len(seen_tx) == 1
    assert pw_canary not in seen_tx[0]


@pytest.mark.asyncio
async def test_local_demo_turn_leaves_operational_mira_db_untouched(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """F5: Running a synthetic local demo turn with MIRA_DB_PATH pointed at a seeded
    operational SQLite DB MUST leave its rows and journal_mode completely unchanged."""
    import sqlite3
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    import sentry_mcp_tracing as smt
    import sentry_sdk
    from shared.guardrails import hazard_banner

    op_db = tmp_path / "operational_mira.db"
    conn = sqlite3.connect(op_db)
    conn.execute("PRAGMA journal_mode=DELETE")
    conn.execute("CREATE TABLE sentinel (id INTEGER PRIMARY KEY, label TEXT)")
    conn.execute("INSERT INTO sentinel (label) VALUES ('do_not_touch')")
    conn.commit()
    conn.close()

    monkeypatch.setenv("MIRA_DB_PATH", str(op_db))

    # Minimal loopback fake Ollama server
    good_reply = (
        "Fault F004 (UnderVoltage) per PowerFlex 525 520-UM001 p.161. "
        "1. Apply LOTO, wait 3 minutes, and verify 0V DC across DC+/DC- with a multimeter. "
        "2. Check incoming AC line L1/L2/L3 for low voltage. "
        "3. Inspect input fuses and disconnect wiring."
    )

    class _FakeOllama(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(length)
            payload = json.dumps(
                {
                    "id": "chatcmpl-local-f5",
                    "model": "qwen3:1.7b",
                    "choices": [{"message": {"content": good_reply}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 120, "completion_tokens": 70, "total_tokens": 190},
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
    ollama_thread = threading.Thread(target=ollama_srv.serve_forever, daemon=True)
    ollama_thread.start()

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
        sat.init_sentry(
            "mira-f5-test",
            dsn="https://public@o1.ingest.sentry.io/42",
            metadata_only=True,
            traces_sample_rate=1.0,
            transport=_MemTransport(),
        )
        smt._mcp_sentry_enabled = True
        res = await _run_single_local_turn(
            scenario_label="f5_db_isolation",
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
        assert res["verification"]["complete_and_verified"] is True
        audit = audit_local_turn_result(res, mode="offline", require_complete_answer=True)
        assert audit["passed"] is True
    finally:
        mcp_srv.stop()
        ollama_srv.shutdown()
        ollama_srv.server_close()
        smt.reset_mcp_sentry_for_tests()

    # Operational DB MUST retain exact original tables, rows, and DELETE journal mode!
    check = sqlite3.connect(op_db)
    try:
        tables = {
            row[0] for row in check.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert tables == {"sentinel"}
        assert check.execute("SELECT label FROM sentinel").fetchall() == [("do_not_touch",)]
        assert check.execute("PRAGMA journal_mode").fetchone()[0].lower() == "delete"
    finally:
        check.close()


def test_smoke_audit_and_cli_fail_closed_on_every_violation(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """F6: Wire canary, missing MCP linkage, extra trace IDs, empty envelopes, and
    failed answer verification each fail the smoke audit and exit CLI non-zero."""
    from tools.sentry_demo import run_demo

    def _base_turn() -> dict[str, Any]:
        return {
            "envelope_count": 2,
            "usage": {
                "provider": "ollama_local",
                "finish_reason": "stop",
                "input_tokens": 120,
                "output_tokens": 70,
            },
            "verification": {"complete_and_verified": True, "failed_checks": []},
            "telemetry": {
                "ai_spans": [{"op": "gen_ai.invoke_agent"}],
                "trace_ids": ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
                "distributed_mcp_trace_linked": True,
                "verify_span_present": True,
                "verify_span_in_agent_trace": True,
                "verify_passed_in_span": True,
                "leaked_canaries": [],
                "disallowed_keys": [],
            },
        }

    # Control: clean turn passes and CLI exits 0
    clean = _base_turn()
    assert (
        audit_local_turn_result(clean, mode="offline", require_complete_answer=True)["passed"]
        is True
    )

    failure_cases = [
        (
            "leaked_wire_canaries",
            lambda t: t["telemetry"].update({"leaked_canaries": ["+15558675309"]}),
        ),
        (
            "missing_distributed_mcp_linkage",
            lambda t: t["telemetry"].update({"distributed_mcp_trace_linked": False}),
        ),
        (
            "missing_verify_span",
            lambda t: t["telemetry"].update({"verify_span_present": False}),
        ),
        (
            "verify_span_outside_agent_trace",
            lambda t: t["telemetry"].update({"verify_span_in_agent_trace": False}),
        ),
        (
            "verify_span_result_mismatch",
            lambda t: t["telemetry"].update({"verify_passed_in_span": False}),
        ),
        (
            "expected_single_trace_id",
            lambda t: t["telemetry"].update(
                {
                    "trace_ids": [
                        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    ]
                }
            ),
        ),
        ("no_envelopes_captured", lambda t: t.update({"envelope_count": 0})),
        (
            "answer_verification_failed",
            lambda t: t["verification"].update(
                {"complete_and_verified": False, "failed_checks": ["mentions_dc_bus_zero_voltage"]}
            ),
        ),
    ]

    for expected_code, mutate in failure_cases:
        turn = _base_turn()
        mutate(turn)
        audit = audit_local_turn_result(turn, mode="offline", require_complete_answer=True)
        assert audit["passed"] is False
        assert expected_code in audit["failed_checks"]

        fake_summary = {
            "mode": "offline",
            "cost_usd": 0.0,
            "model": "qwen3:1.7b",
            "smoke_one": True,
            "smoke_passed": audit["passed"],
            "smoke_audit": audit,
            "smoke_turn": turn,
        }
        monkeypatch.setattr(run_demo, "run_local_ollama_demo", lambda **_kw: fake_summary)
        rc = run_demo.main(["--mode", "offline", "--local-ollama", "--smoke-one"])
        assert rc == 1, f"CLI exited 0 despite {expected_code}"
        out = json.loads(capsys.readouterr().out)
        assert out["smoke_passed"] is False
        assert expected_code in out["smoke_audit"]["failed_checks"]
        assert out["smoke_telemetry"] is not None


def test_telegram_bot_token_urls_redacted_across_wire_envelopes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """R2 F2: Telegram Bot API URLs (/bot<id>:<token> and %3A file URLs) are redacted
    across span names, segment names, allowed attributes, event transactions, and
    envelope trace headers while keeping the endpoint identifiable."""
    import sentry_sdk
    from sentry_sdk.envelope import Envelope
    from sentry_sdk.transport import HttpTransport

    raw_envelopes, attempted = _init_wire_sentry(monkeypatch)
    # Guard that sentry_agent_tracing keeps the exact canonical Telegram redaction pattern
    # from shared.log_redaction without expanding router's Docker image import closure.
    from shared import log_redaction

    assert sat._TELEGRAM_BOT_TOKEN_RE.pattern == log_redaction._TOKEN_RE.pattern
    assert sat._TELEGRAM_BOT_TOKEN_MASK == log_redaction._MASK

    fake_url = "https://api.telegram.org/bot1234567890:AAHfakeFAKEfake-token_string/getUpdates"
    fake_file_url = "https://api.telegram.org/file/bot1234567890%3AAAHfakeFAKEfake/photos/f.jpg"

    with sat.isolated_trace_scope():
        with sentry_sdk.start_span(
            name=f"GET {fake_url}",
            attributes={
                "sentry.op": "http.client",
                "mira.route": fake_url,
            },
        ):
            with sentry_sdk.new_scope() as scope:
                scope.set_transaction_name(f"POST {fake_url}")
                sat.capture_agent_error(RuntimeError("tg fail"))
    with sat.isolated_trace_scope():
        with sentry_sdk.start_span(
            name=f"GET {fake_file_url}",
            attributes={
                "sentry.op": "http.client",
                "mira.route": fake_file_url,
            },
        ):
            pass
    sat.flush_sentry()
    spans, events, wire = _decode_wire(raw_envelopes)
    assert attempted == []
    assert "AAHfake" not in wire
    assert "1234567890" not in wire
    assert "api.telegram.org/bot<REDACTED>/getUpdates" in wire
    assert "api.telegram.org/file/bot<REDACTED>/photos/f.jpg" in wire
    seg_names = [
        (sp.get("attributes") or {}).get("sentry.segment.name", {}).get("value") or ""
        for sp in spans
    ]
    assert any("api.telegram.org/bot<REDACTED>/getUpdates" in s for s in seg_names)
    assert any("api.telegram.org/file/bot<REDACTED>/photos/f.jpg" in s for s in seg_names)
    assert len(events) == 1
    assert "AAHfake" not in (events[0].get("transaction") or "")

    # Envelope trace header scrubbing
    seen_tx: list[str] = []

    def _capture_tx(self: Any, envelope: Any) -> None:
        del self
        seen_tx.append(str((envelope.headers.get("trace") or {}).get("transaction") or ""))

    sat.reset_sentry_for_tests()
    monkeypatch.setattr(HttpTransport, "capture_envelope", _capture_tx)
    monkeypatch.setenv("SENTRY_DSN", "https://public@o1.ingest.sentry.io/42")
    assert sat.init_sentry("mira-tg-tx-test", metadata_only=True, transport=None) is True
    sentry_sdk.get_client().transport.capture_envelope(
        Envelope(headers={"trace": {"transaction": f"GET {fake_url} {fake_file_url}"}})
    )
    assert len(seen_tx) == 1
    assert "AAHfake" not in seen_tx[0]
    assert "/bot<REDACTED>/getUpdates" in seen_tx[0]


def test_paired_demo_rejects_failed_baseline_http_500_and_failed_live_after_audit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """R2 F3 + F4:
    - A Before HTTP 500 cannot pass as a 0-token trial or emit savings medians (delta=None, rc=1).
    - A genuine length-truncated Before with usage + valid After succeeds in live mode (rc=0)
      without requiring offline envelope capture.
    - A confirmed live paired run with a rejected After answer fails audit and exits 1."""
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    from sentry_sdk.transport import HttpTransport
    from tools.sentry_demo import run_demo

    good_reply = (
        "Fault F004 (UnderVoltage) per PowerFlex 525 520-UM001 p.161. "
        "1. Apply LOTO, wait 3 minutes, and verify 0V DC across DC+/DC- with a multimeter. "
        "2. Check incoming AC line L1/L2/L3 for low voltage. "
        "3. Inspect input fuses and disconnect wiring."
    )
    bad_reply = "Fault F004. Check stuff."

    # Never hit real Sentry network in live-mode unit test
    monkeypatch.setattr(HttpTransport, "capture_envelope", lambda self, env: None)
    monkeypatch.setattr(HttpTransport, "flush", lambda self, timeout=2.0, callback=None: None)
    monkeypatch.setenv("SENTRY_DSN", "https://public@o1.ingest.sentry.io/42")
    monkeypatch.setenv("MIRA_DB_PATH", str(tmp_path / "unused_op.sqlite"))

    script: list[tuple[int, dict[str, Any]]] = []

    class _ScriptedOllama(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(length)
            status, body = script.pop(0)
            payload = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: Any) -> None:
            del format, args

    srv = HTTPServer(("127.0.0.1", 0), _ScriptedOllama)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    ollama_url = f"http://127.0.0.1:{port}"

    warmup_ok = (
        200,
        {
            "id": "warm",
            "model": "qwen3:1.7b",
            "choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
        },
    )
    before_trunc_ok = (
        200,
        {
            "id": "b-trunc",
            "model": "qwen3:1.7b",
            "choices": [
                {
                    "message": {"content": "**Fault F0", "reasoning": "thinking hard..."},
                    "finish_reason": "length",
                }
            ],
            "usage": {"prompt_tokens": 420, "completion_tokens": 256, "total_tokens": 676},
        },
    )
    after_ok = (
        200,
        {
            "id": "a-ok",
            "model": "qwen3:1.7b",
            "choices": [{"message": {"content": good_reply}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 420, "completion_tokens": 86, "total_tokens": 506},
        },
    )
    after_bad = (
        200,
        {
            "id": "a-bad",
            "model": "qwen3:1.7b",
            "choices": [{"message": {"content": bad_reply}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 420, "completion_tokens": 12, "total_tokens": 432},
        },
    )

    try:
        # Case 1 (F3): Warmup OK, Before HTTP 500, After OK -> failed audit, delta=None, rc=1
        script[:] = [warmup_ok, (500, {"error": "boom"}), after_ok]
        rc_500 = run_demo.main(
            [
                "--mode",
                "live",
                "--confirm-live",
                "--local-ollama",
                "--ollama-url",
                ollama_url,
                "--trials",
                "1",
            ]
        )
        out_500 = json.loads(capsys.readouterr().out)
        assert rc_500 == 1
        assert out_500["paired_passed"] is False
        assert out_500["delta"] is None
        assert (
            "provider_inference_failed"
            in out_500["paired_audit"]["failed_trials"]["trial_1_before"]
        )

        # Case 2 (F4 failure): Live paired run where After fails verification -> rc=1
        script[:] = [warmup_ok, before_trunc_ok, after_bad]
        rc_bad_after = run_demo.main(
            [
                "--mode",
                "live",
                "--confirm-live",
                "--local-ollama",
                "--ollama-url",
                ollama_url,
                "--trials",
                "1",
            ]
        )
        out_bad_after = json.loads(capsys.readouterr().out)
        assert rc_bad_after == 1
        assert out_bad_after["paired_passed"] is False
        assert (
            "answer_verification_failed"
            in out_bad_after["paired_audit"]["failed_trials"]["trial_1_after"]
        )

        # Case 3 (F3 + F4 control): Genuine length-truncated Before + valid After succeeds in live mode
        script[:] = [warmup_ok, before_trunc_ok, after_ok]
        rc_ok = run_demo.main(
            [
                "--mode",
                "live",
                "--confirm-live",
                "--local-ollama",
                "--ollama-url",
                ollama_url,
                "--trials",
                "1",
            ]
        )
        out_ok = json.loads(capsys.readouterr().out)
        assert rc_ok == 0
        assert out_ok["paired_passed"] is True
        assert out_ok["delta"]["output_tokens_before_median"] == 256
        assert out_ok["delta"]["output_tokens_after_median"] == 86
        assert out_ok["delta"]["complete_and_verified_after"] == "1/1"
    finally:
        srv.shutdown()
        srv.server_close()


def test_ollama_url_validator_rejects_credentials_and_queries_without_echoing(
    tmp_path: Path,
) -> None:
    """R2 F5: Credential-bearing and query-bearing Ollama URLs (remote or loopback) are
    rejected without disclosing any canary in exceptions, CLI stderr, or receipts."""
    import subprocess

    canaries = ("OllamaPassCanary99", "OllamaQueryCanary88", "OllamaUserCanary77")
    bad_urls = [
        "http://OllamaUserCanary77:OllamaPassCanary99@127.0.0.1:11434",
        "https://OllamaUserCanary77:OllamaPassCanary99@remote.evil.test:11434/?token=OllamaQueryCanary88",
        "http://127.0.0.1:11434/?token=OllamaQueryCanary88",
        "http://localhost:11434/#OllamaQueryCanary88",
    ]
    receipt = tmp_path / "receipt.json"
    for url in bad_urls:
        with pytest.raises(ValueError) as exc_info:
            run_local_ollama_demo(mode="offline", ollama_base_url=url, output_path=receipt)
        msg = str(exc_info.value)
        for c in canaries:
            assert c not in msg
        assert not receipt.exists()

    # Verify CLI stderr also leaks zero canaries
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "tools.sentry_demo.run_demo",
            "--mode",
            "offline",
            "--local-ollama",
            "--ollama-url",
            bad_urls[1],
            "--output",
            str(receipt),
        ],
        cwd=str(_REPO_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 2
    combined = proc.stdout + proc.stderr
    for c in canaries:
        assert c not in combined
    assert not receipt.exists()


def test_live_smoke_fails_when_transport_drops_envelopes_and_even_trials_preserve_fractional_medians(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """R3 F3 + F4:
    - Live --smoke-one fails closed (rc=1) when the Sentry transport drops/raises on envelopes,
      and succeeds with local_emission_only scope when envelopes are accepted.
    - Even-numbered trials preserve fractional medians (100.5 / 50.5) matching derived savings."""
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    from sentry_sdk.transport import HttpTransport
    from tools.sentry_demo import run_demo

    good_reply = (
        "Fault F004 (UnderVoltage) per PowerFlex 525 520-UM001 p.161. "
        "1. Apply LOTO, wait 3 minutes, and verify 0V DC across DC+/DC- with a multimeter. "
        "2. Check incoming AC line L1/L2/L3 for low voltage. "
        "3. Inspect input fuses and disconnect wiring."
    )
    monkeypatch.setenv("SENTRY_DSN", "https://public@o1.ingest.sentry.io/42")
    monkeypatch.setenv("MIRA_DB_PATH", str(tmp_path / "unused_op2.sqlite"))
    monkeypatch.setattr(HttpTransport, "flush", lambda self, timeout=2.0, callback=None: None)

    script: list[dict[str, Any]] = []

    class _SeqOllama(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(length)
            payload = json.dumps(script.pop(0)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: Any) -> None:
            del format, args

    srv = HTTPServer(("127.0.0.1", 0), _SeqOllama)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    ollama_url = f"http://127.0.0.1:{port}"

    def _resp(
        content: str, finish: str, p_tok: int, c_tok: int, reasoning: str = ""
    ) -> dict[str, Any]:
        msg: dict[str, Any] = {"content": content}
        if reasoning:
            msg["reasoning"] = reasoning
        return {
            "id": f"id-{p_tok}-{c_tok}",
            "model": "qwen3:1.7b",
            "choices": [{"message": msg, "finish_reason": finish}],
            "usage": {
                "prompt_tokens": p_tok,
                "completion_tokens": c_tok,
                "total_tokens": p_tok + c_tok,
            },
        }

    warmup = _resp("ok", "stop", 5, 2)

    try:
        # F3 failure: transport raises/drops every envelope -> live smoke MUST fail (rc=1)
        monkeypatch.setattr(
            HttpTransport,
            "capture_envelope",
            lambda self, env: (_ for _ in ()).throw(RuntimeError("transport dropped")),
        )
        script[:] = [warmup, _resp(good_reply, "stop", 400, 80)]
        rc_drop = run_demo.main(
            [
                "--mode",
                "live",
                "--confirm-live",
                "--local-ollama",
                "--smoke-one",
                "--ollama-url",
                ollama_url,
            ]
        )
        out_drop = json.loads(capsys.readouterr().out)
        assert rc_drop == 1
        assert out_drop["smoke_passed"] is False
        assert "no_envelopes_captured" in out_drop["smoke_audit"]["failed_checks"]

        # F3 success: transport accepts envelopes -> live smoke passes with local_emission_only scope
        accepted: list[bytes] = []
        monkeypatch.setattr(
            HttpTransport, "capture_envelope", lambda self, env: accepted.append(env.serialize())
        )
        script[:] = [warmup, _resp(good_reply, "stop", 400, 80)]
        rc_ok = run_demo.main(
            [
                "--mode",
                "live",
                "--confirm-live",
                "--local-ollama",
                "--smoke-one",
                "--ollama-url",
                ollama_url,
            ]
        )
        out_ok = json.loads(capsys.readouterr().out)
        assert rc_ok == 0
        assert out_ok["smoke_passed"] is True
        assert (
            out_ok["smoke_audit"]["telemetry_verification_scope"]
            == "local_emission_only_confirm_in_sentry_ui"
        )
        assert out_ok["smoke_telemetry"]["distributed_mcp_trace_linked"] is True
        assert len(accepted) >= 1

        # F4: Even-numbered 2-trial run preserves fractional medians matching derived percentages
        script[:] = [
            warmup,
            _resp("**F0", "length", 200, 100, reasoning="think1"),
            _resp(good_reply, "stop", 200, 50),
            _resp("**F0", "length", 201, 101, reasoning="think2"),
            _resp(good_reply, "stop", 201, 51),
        ]
        rc_even = run_demo.main(
            [
                "--mode",
                "live",
                "--confirm-live",
                "--local-ollama",
                "--trials",
                "2",
                "--ollama-url",
                ollama_url,
            ]
        )
        out_even = json.loads(capsys.readouterr().out)
        assert rc_even == 0
        assert out_even["paired_passed"] is True
        d = out_even["delta"]
        assert d["input_tokens_before_median"] == 200.5
        assert d["output_tokens_before_median"] == 100.5
        assert d["output_tokens_after_median"] == 50.5
        assert d["total_tokens_before_median"] == 301
        assert d["total_tokens_after_median"] == 251
        assert d["output_token_reduction_pct"] == round((1.0 - 50.5 / 100.5) * 100.0, 1)
        assert d["total_token_reduction_pct"] == round((1.0 - 251.0 / 301.0) * 100.0, 1)
    finally:
        srv.shutdown()
        srv.server_close()
