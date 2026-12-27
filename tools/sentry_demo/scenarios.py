"""Synthetic Before/After Sentry Agent Tracing demo scenarios (#6668).

Runs offline by default (all outbound sockets blocked, $0 spend, in-memory
Sentry wire-envelope capture) against real ``sentry-sdk`` and real MIRA
``Supervisor``, ``InferenceRouter``, ``RAGWorker``, ``AtlasCMMSClient``, and
``mira-mcp`` (``wrap_mcp_tool``).

Enforces an explicit outgoing telemetry metadata allowlist via
``allowlist_span_filter`` and ``allowlist_event_filter`` so zero raw prompts,
tool inputs/outputs, work orders, or plant/equipment identifiers appear in
emitted Sentry telemetry (compatible both before and after PR 4a merges).
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import os
import socket
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

logger = logging.getLogger("mira-sentry-demo")

_REPO_ROOT = Path(__file__).resolve().parents[2]
_MIRA_BOTS_DIR = _REPO_ROOT / "mira-bots"
_MIRA_MCP_DIR = _REPO_ROOT / "mira-mcp"

BEFORE_SCENARIO_NAME = "before_reasoning_burn_and_degraded_tool"
AFTER_SCENARIO_NAME = "after_direct_instruct_and_healthy_tool"
MAX_REAL_LLM_TURNS = 2

_OFFLINE_PLACEHOLDER_CRED = "offline-synthetic-placeholder"

# Strict outgoing telemetry metadata allowlist — NO raw prompts, tool inputs/outputs,
# work order text, or plant/equipment identifiers.
ALLOWED_SPAN_ATTR_KEYS: frozenset[str] = frozenset(
    {
        # Standard Sentry / OpenTelemetry operation & agent/model/tool identifiers
        "sentry.op",
        "sentry.origin",
        "sentry.exclusive_time",
        "sentry.sdk.name",
        "sentry.sdk.version",
        "sentry.segment.id",
        "sentry.segment.name",
        "sentry.segment.name.source",
        "sentry.trace_lifecycle",
        "sentry.environment",
        "sentry.release",
        "gen_ai.operation.name",
        "gen_ai.agent.name",
        "gen_ai.provider.name",
        "gen_ai.request.model",
        "gen_ai.response.model",
        "gen_ai.request.max_tokens",
        "gen_ai.response.streaming",
        "gen_ai.response.finish_reasons",
        "gen_ai.tool.name",
        "gen_ai.conversation.id",
        # Token counters only
        "gen_ai.usage.input_tokens",
        "gen_ai.usage.output_tokens",
        "gen_ai.usage.total_tokens",
        "gen_ai.usage.reasoning.output_tokens",
        "gen_ai.usage.cache_read.input_tokens",
        "gen_ai.usage.cache_creation.input_tokens",
        # MCP structural identifiers
        "mcp.tool.name",
        "mcp.method.name",
        "mcp.transport",
        # Non-sensitive operational telemetry flags/counters
        "mira.service",
        "mira.platform",
        "mira.has_photo",
        "mira.intent",
        "mira.safety_tier",
        "mira.safety_flag",
        "mira.fsm_state",
        "mira.confidence",
        "mira.route",
        "mira.rag.chunk_count",
        "mira.rag.kb_status",
        "mira.rag.top_similarity",
        "mira.rag.tenant_present",
        "mira.tool.status",
        "mira.tool.degraded_reason",
        "mira.inference.cascade_attempt",
        "mira.inference.attempt_index",
        "mira.inference.has_image",
        "mira.inference.metered",
        "mira.inference.fallback_from",
        "mira.inference.empty_reply",
        "mira.inference.reasoning_burn",
        "mira.inference.reasoning_retry_triggered",
        "mira.inference.vision_gibberish",
        "mira.inference.rate_limit_retry",
        "mira.inference.quota_exhausted",
        "mira.inference.truncated",
        "mira.verify.passed",
        "mira.verify.citation_ok",
        "mira.verify.page_check_status",
        "mira.verify.safety_ok",
        "mira.verify.checks_passed",
        "mira.verify.checks_total",
        "mira.verify.failed_count",
        "mira.verify.failed_checks",
        "mira.verify.scope",
        "mira.model",
        "error.type",
        "demo.scenario",
    }
)

# Synthetic canary strings placed in prompts, tool I/O, work orders, and plant data.
# NONE of these may appear anywhere in the final emitted Sentry telemetry.
FORBIDDEN_CANARIES: tuple[str, ...] = (
    "SYNTH_PROMPT_CANARY_ALPHA",
    "SYNTH_TOOL_INPUT_CANARY_BETA",
    "SYNTH_TOOL_RESULT_CANARY_GAMMA",
    "SYNTH_WORK_ORDER_CANARY_DELTA",
    "SYNTH_PLANT_ASSET_LINE9_CANARY",
    "10.244.88.19",
    "SN-CANARY-77412",
    "PowerFlex 525",
    "F0004",
)

_ALLOWED_DEGRADED_REASONS: frozenset[str] = frozenset(
    {"no_kb_coverage", "tool_error_code", "verification_failed", "citation_mismatch"}
)
_SAFE_VERIFY_CHECK_NAMES: frozenset[str] = frozenset(
    {
        "non_empty",
        "not_truncated",
        "mentions_f004_undervoltage",
        "no_wrong_fault_identity",
        "mentions_concrete_oem_checks",
        "raw_mentions_isolation_loto",
        "mentions_wait_3_min",
        "mentions_dc_bus_zero_voltage",
        "mentions_dc_bus_terminals",
        "mentions_meter_for_dc_zero_check",
        "mentions_oem_discharge_safety",
        "no_unsafe_or_contradictory_guidance",
        "has_oem_manual_doc",
        "has_exact_oem_page",
        "no_wrong_oem_page",
        "has_oem_citation",
        "deterministic_safety_banner_applied",
        "safety_checked",
        "no_ungrounded_page_citation",
        "other_check",
    }
)
_SAFE_PAGE_CHECK_STATUSES: frozenset[str] = frozenset(
    {
        "matched",
        "wrong_page",
        "extra_ungrounded_page",
        "missing_page",
        "wrong_manual_doc",
        "missing_manual_doc",
        "empty_reply",
        "invalid_status",
        "not_applicable",
        "ungrounded_page_citation",
    }
)
_SAFE_VERIFY_SCOPES: frozenset[str] = frozenset({"automated_checks_only", "engine_citation_check"})
_VERIFY_BOOL_KEYS: frozenset[str] = frozenset(
    {"mira.verify.passed", "mira.verify.citation_ok", "mira.verify.safety_ok"}
)
_VERIFY_INT_KEYS: frozenset[str] = frozenset(
    {"mira.verify.checks_passed", "mira.verify.checks_total", "mira.verify.failed_count"}
)


def _clamp_verify_attr(key: str, value: Any) -> tuple[bool, Any]:
    if key in _VERIFY_BOOL_KEYS:
        return (True, value) if isinstance(value, bool) else (False, None)
    if key in _VERIFY_INT_KEYS:
        return (
            (True, value)
            if isinstance(value, int) and not isinstance(value, bool)
            else (False, None)
        )
    if key == "mira.verify.page_check_status":
        return True, value if isinstance(
            value, str
        ) and value in _SAFE_PAGE_CHECK_STATUSES else "invalid_status"
    if key == "mira.verify.scope":
        return True, value if isinstance(value, str) and value in _SAFE_VERIFY_SCOPES else "unknown"
    if key == "mira.verify.failed_checks":
        if not isinstance(value, str):
            return True, "other_check"
        raw = value.strip()
        if not raw:
            return True, ""
        clamped = {
            tok if tok in _SAFE_VERIFY_CHECK_NAMES else "other_check"
            for part in raw.split(",")
            if (tok := part.strip())
        }
        return True, ",".join(sorted(clamped))
    return False, None


def allowlist_span_filter(
    span: dict[str, Any], _hint: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Strip every non-allowlisted attribute and normalize free-text degraded/verify codes."""
    attrs = span.get("attributes")
    if isinstance(attrs, dict):
        filtered: dict[str, Any] = {}
        for key, value in attrs.items():
            if key not in ALLOWED_SPAN_ATTR_KEYS:
                continue
            if key == "mira.tool.degraded_reason":
                filtered[key] = value if value in _ALLOWED_DEGRADED_REASONS else "tool_error_code"
            elif key.startswith("mira.verify."):
                keep, clamped = _clamp_verify_attr(key, value)
                if keep:
                    filtered[key] = clamped
            else:
                filtered[key] = value
        span["attributes"] = filtered
    return span


def allowlist_event_filter(
    event: dict[str, Any], _hint: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Strip extra payloads, breadcrumbs, and request bodies in metadata-only mode."""
    event.pop("extra", None)
    event.pop("breadcrumbs", None)
    event.pop("request", None)
    return event


def _ensure_repo_paths() -> None:
    """Ensure ``mira-bots`` and ``mira-mcp`` are importable without hardcoding worktree paths."""
    for path in (_MIRA_BOTS_DIR, _MIRA_MCP_DIR):
        path_str = str(path)
        if path_str not in sys.path:
            sys.path.insert(0, path_str)


def _is_offline_only_env() -> bool:
    return os.getenv("MIRA_OFFLINE_ONLY", "0").strip().lower() in ("1", "true", "yes", "on")


def _validate_run_config(*, mode: str, mock_llm: bool, confirm_live: bool) -> str:
    """Fail closed before touching Sentry or sockets for invalid/unconfirmed configurations."""
    if mode not in ("offline", "live"):
        raise ValueError(f"Invalid demo mode {mode!r}; expected 'offline' or 'live'.")

    if mode == "offline":
        if not mock_llm:
            raise ValueError(
                "--real-llm is not allowed in offline mode (outbound sockets blocked)."
            )
        return "https://public@offline.invalid/1"

    # mode == "live": fail closed unless explicitly confirmed, DSN set, and not offline-only.
    if not confirm_live:
        raise ValueError(
            "Live mode requires confirm_live=True (--confirm-live) to send telemetry to Sentry."
        )
    if _is_offline_only_env():
        raise ValueError("Live mode is blocked while MIRA_OFFLINE_ONLY is enabled.")
    dsn = os.getenv("SENTRY_DSN", "").strip()
    if not dsn:
        raise ValueError("Live mode requires a non-empty SENTRY_DSN environment variable.")
    return dsn


def _fake_http_response(
    content: str,
    *,
    prompt_tokens: int,
    completion_tokens: int,
    model: str,
    finish_reason: str = "stop",
    reasoning_tokens: int | None = None,
) -> MagicMock:
    usage: dict[str, Any] = {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": prompt_tokens + completion_tokens,
    }
    if reasoning_tokens is not None:
        usage["completion_tokens_details"] = {"reasoning_tokens": reasoning_tokens}
    resp = MagicMock()
    resp.raise_for_status = MagicMock()
    resp.json = MagicMock(
        return_value={
            "id": "chatcmpl-synth-001",
            "model": model,
            "choices": [{"message": {"content": content}, "finish_reason": finish_reason}],
            "usage": usage,
        }
    )
    return resp


class _QueuedAsyncClient:
    """Deterministic async HTTP client stub returning pre-queued synthetic LLM responses."""

    def __init__(self, responses: list[Any]) -> None:
        self._responses = responses

    async def __aenter__(self) -> _QueuedAsyncClient:
        return self

    async def __aexit__(self, *_args: Any) -> bool:
        return False

    async def post(self, *_args: Any, **_kwargs: Any) -> Any:
        return self._responses.pop(0)


class _BudgetCappedAsyncClient:
    """Wrapper around real ``httpx.AsyncClient`` capping total live LLM calls."""

    def __init__(self, real_client_cls: Any, budget: dict[str, int], **kwargs: Any) -> None:
        self._inner = real_client_cls(**kwargs)
        self._budget = budget

    async def __aenter__(self) -> _BudgetCappedAsyncClient:
        await self._inner.__aenter__()
        return self

    async def __aexit__(self, *args: Any) -> Any:
        return await self._inner.__aexit__(*args)

    async def post(self, *args: Any, **kwargs: Any) -> Any:
        if self._budget["remaining"] <= 0:
            raise RuntimeError(
                f"Real LLM demo budget exhausted (max {MAX_REAL_LLM_TURNS} synthetic turns)."
            )
        self._budget["remaining"] -= 1
        return await self._inner.post(*args, **kwargs)


def _attr_val(raw_attr: Any) -> Any:
    """Unwrap Sentry SDK 3.x wire attribute dict ``{'type': ..., 'value': ...}``."""
    if isinstance(raw_attr, dict) and "value" in raw_attr and "type" in raw_attr:
        return raw_attr["value"]
    return raw_attr


def _extract_spans_from_envelopes(raw_envelopes: list[str]) -> list[dict[str, Any]]:
    spans: list[dict[str, Any]] = []
    for raw in raw_envelopes:
        for line in raw.splitlines():
            stripped = line.strip()
            if not stripped.startswith("{"):
                continue
            try:
                obj = json.loads(stripped)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict) and isinstance(obj.get("items"), list):
                for item in obj["items"]:
                    if isinstance(item, dict) and "span_id" in item:
                        spans.append(item)
    return spans


def _make_envelope_recorder_transport(sentry_sdk: Any) -> Any:
    """Construct an in-memory Sentry transport capturing exact serialized wire envelopes."""

    class _EnvelopeRecorderTransport(sentry_sdk.transport.Transport):
        def __init__(self) -> None:
            self.raw_envelopes: list[str] = []

        def capture_envelope(self, envelope: Any) -> None:
            self.raw_envelopes.append(envelope.serialize().decode("utf-8", errors="replace"))

        def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
            del timeout, callback

    return _EnvelopeRecorderTransport()


@dataclass
class _ScenarioCaptureBucket:
    scenario_name: str = ""
    raw_attr_keys_seen: set[str] = field(default_factory=set)
    filtered_spans: list[dict[str, Any]] = field(default_factory=list)


def _build_synthetic_chunks() -> list[dict[str, Any]]:
    return [
        {
            "content": (
                "SYNTH_TOOL_RESULT_CANARY_GAMMA PowerFlex 525 F0004 UnderVoltage fault: "
                "verify incoming three phase line voltage, inspect input fuses, "
                "and check DC bus capacitors."
            ),
            "similarity": 0.92,
            "source": "SYNTH_MANUAL_01.pdf",
            "title": "SYNTH_MANUAL_01",
            "manufacturer": "Rockwell Automation",
            "model_number": "PowerFlex 525",
            "retrieval_streams": ["vector", "fault_code"],
        }
    ]


def _build_before_mock_spec(provider_cls: Any) -> tuple[list[Any], list[Any]]:
    providers = [
        provider_cls(
            name="groq",
            api_url="https://offline.invalid/v1/chat/completions",
            api_key=_OFFLINE_PLACEHOLDER_CRED,
            model="reasoning-burn-model",
        ),
        provider_cls(
            name="cerebras",
            api_url="https://offline.invalid/v1/chat/completions",
            api_key=_OFFLINE_PLACEHOLDER_CRED,
            model="instruct-70b-model",
        ),
    ]
    queued_responses = [
        # Attempt 0 on groq: reasoning burn empty 200
        _fake_http_response(
            "<think>SYNTH_PROMPT_CANARY_ALPHA endless chain of thought",
            prompt_tokens=210,
            completion_tokens=1024,
            model="reasoning-burn-model",
            finish_reason="length",
            reasoning_tokens=1024,
        ),
        # Attempt 1 on groq: reasoning retry still empty -> cascade fallback
        _fake_http_response(
            "",
            prompt_tokens=210,
            completion_tokens=60,
            model="reasoning-burn-model",
            finish_reason="stop",
        ),
        # Attempt on cerebras fallback: succeeds
        _fake_http_response(
            '{"reply": "SYNTH_TOOL_RESULT_CANARY_GAMMA Verify incoming three phase line '
            "voltage, inspect input fuses, and check DC bus capacitors. "
            '[Source: SYNTH_MANUAL_01]", "next_state": "DIAGNOSIS", "confidence": "high"}',
            prompt_tokens=185,
            completion_tokens=55,
            model="instruct-70b-model",
            finish_reason="stop",
        ),
    ]
    return providers, queued_responses


def _build_after_mock_spec(provider_cls: Any) -> tuple[list[Any], list[Any]]:
    providers = [
        provider_cls(
            name="cerebras",
            api_url="https://offline.invalid/v1/chat/completions",
            api_key=_OFFLINE_PLACEHOLDER_CRED,
            model="instruct-70b-model",
        )
    ]
    queued_responses = [
        _fake_http_response(
            '{"reply": "SYNTH_TOOL_RESULT_CANARY_GAMMA Verify incoming three phase line '
            "voltage, inspect input fuses, and check DC bus capacitors. "
            '[Source: SYNTH_MANUAL_01]", "next_state": "DIAGNOSIS", "confidence": "high"}',
            prompt_tokens=185,
            completion_tokens=55,
            model="instruct-70b-model",
            finish_reason="stop",
        ),
    ]
    return providers, queued_responses


def _summarize_scenario(
    *,
    scenario_name: str,
    mode: str,
    bucket: _ScenarioCaptureBucket,
    raw_envelopes: list[str],
) -> dict[str, Any]:
    if mode == "offline":
        emitted_spans = _extract_spans_from_envelopes(raw_envelopes)
        serialized_wire = "\n".join(raw_envelopes)
    else:
        emitted_spans = bucket.filtered_spans
        serialized_wire = json.dumps(emitted_spans, default=str)

    leaked_canaries = [canary for canary in FORBIDDEN_CANARIES if canary in serialized_wire]
    disallowed_keys_emitted: set[str] = set()
    unwrapped_spans: list[dict[str, Any]] = []
    trace_ids_seen: set[str] = set()

    for span in emitted_spans:
        trace_id = span.get("trace_id")
        if isinstance(trace_id, str) and trace_id:
            trace_ids_seen.add(trace_id)
        raw_attrs = span.get("attributes") or {}
        clean_attrs: dict[str, Any] = {}
        for key, value in raw_attrs.items():
            if key not in ALLOWED_SPAN_ATTR_KEYS:
                disallowed_keys_emitted.add(key)
            clean_attrs[key] = _attr_val(value)
        unwrapped_spans.append(
            {
                "name": span.get("name"),
                "trace_id": trace_id,
                "span_id": span.get("span_id"),
                "parent_span_id": span.get("parent_span_id"),
                "status": span.get("status"),
                "attributes": clean_attrs,
            }
        )

    stripped_by_allowlist = sorted(bucket.raw_attr_keys_seen - ALLOWED_SPAN_ATTR_KEYS)
    sorted_trace_ids = sorted(trace_ids_seen)

    chat_spans = [
        sp for sp in unwrapped_spans if sp["attributes"].get("sentry.op") == "gen_ai.chat"
    ]
    total_tokens = sum(
        int(sp["attributes"].get("gen_ai.usage.total_tokens", 0)) for sp in chat_spans
    )
    reasoning_burns = sum(
        1 for sp in chat_spans if sp["attributes"].get("mira.inference.reasoning_burn")
    )
    degraded_tools = sum(
        1 for sp in unwrapped_spans if sp["attributes"].get("mira.tool.status") == "degraded"
    )

    return {
        "scenario": scenario_name,
        "mode": mode,
        "trace_id": sorted_trace_ids[0] if sorted_trace_ids else "",
        "trace_ids": sorted_trace_ids,
        "envelope_count": len(raw_envelopes),
        "span_count": len(unwrapped_spans),
        "llm_call_count": len(chat_spans),
        "total_tokens": total_tokens,
        "reasoning_burn_count": reasoning_burns,
        "degraded_tool_count": degraded_tools,
        "leaked_canaries": leaked_canaries,
        "disallowed_keys_emitted": sorted(disallowed_keys_emitted),
        "stripped_by_allowlist": stripped_by_allowlist,
        "spans": unwrapped_spans,
    }


async def _run_single_scenario(
    scenario_name: str,
    *,
    mode: str,
    mock_llm: bool,
    providers: list[Any] | None,
    queued_responses: list[Any] | None,
    mcp_tool_degraded: bool,
    tmp_dir: Path,
    bucket: _ScenarioCaptureBucket,
    transport: Any | None,
    real_llm_budget: dict[str, int],
    modules: dict[str, Any],
) -> dict[str, Any]:
    sat = modules["sat"]
    smt = modules["smt"]
    supervisor_cls = modules["Supervisor"]
    atlas_cls = modules["AtlasCMMSClient"]
    real_httpx_async_client = modules["real_httpx_async_client"]

    envelope_offset = len(transport.raw_envelopes) if transport is not None else 0

    sup = supervisor_cls(
        db_path=str(tmp_dir / f"{scenario_name}.db"),
        openwebui_url="http://offline.invalid:8080",
        api_key=_OFFLINE_PLACEHOLDER_CRED,
        collection_id="",
        tenant_id="synth-tenant-01",
    )
    if mock_llm:
        sup.router.enabled = True
        sup.router.providers = providers or []
        sup.rag.router = sup.router
    else:
        if not sup.router.enabled or not sup.router.providers:
            raise ValueError("No configured LLM providers available for --real-llm live demo mode.")
        sup.rag.router = sup.router

    synthetic_chunks = _build_synthetic_chunks()
    cmms_client = atlas_cls(
        base_url="http://offline.invalid:8001",
        api_key=_OFFLINE_PLACEHOLDER_CRED,
    )

    @smt.wrap_mcp_tool
    def cmms_create_work_order(title: str, description: str) -> dict[str, Any]:
        del title, description
        if mcp_tool_degraded:
            return {"error": "SYNTH_TOOL_RESULT_CANARY_GAMMA upstream timeout"}
        return {"id": 9001, "status": "created", "note": "SYNTH_WORK_ORDER_CANARY_DELTA"}

    if mock_llm:
        http_client_factory: Any = lambda **_kw: _QueuedAsyncClient(queued_responses or [])  # noqa: E731
    else:
        http_client_factory = lambda **kw: _BudgetCappedAsyncClient(  # noqa: E731
            real_httpx_async_client, real_llm_budget, **kw
        )

    synthetic_prompt = (
        "SYNTH_PROMPT_CANARY_ALPHA SYNTH_PLANT_ASSET_LINE9_CANARY PowerFlex 525 F0004 "
        "at 10.244.88.19 SN-CANARY-77412"
        if mock_llm
        else "Synthetic VFD undervoltage diagnostic check: list three general inspection steps."
    )

    with sat.isolated_trace_scope():
        with (
            patch.object(sup.rag, "_embed_ollama", new=AsyncMock(return_value=[0.1, 0.2, 0.3])),
            patch(
                "shared.workers.rag_worker._neon_recall.recall_knowledge",
                return_value=synthetic_chunks,
            ),
            patch(
                "shared.inference.router.httpx.AsyncClient",
                side_effect=http_client_factory,
            ),
            patch.object(sup.router, "write_api_usage"),
            patch("shared.engine.push_safety_alert", new=AsyncMock(return_value=None)),
            patch("shared.engine._CRITIQUE_DISABLED", True),
            patch(
                "shared.engine.route_intent",
                new=AsyncMock(return_value={"intent": "diagnose_equipment", "confidence": 0.97}),
            ),
        ):
            await sup.process_full(
                f"synth-session-{scenario_name}",
                synthetic_prompt,
                platform="synthetic",
                tenant_id="synth-tenant-01",
            )
            with sat.agent_span(
                "mira-mcp-dispatch",
                conversation_id=f"synthetic:{scenario_name}",
            ):
                trace_headers = cmms_client._headers()
                smt.continue_mcp_trace(trace_headers)
                cmms_create_work_order(
                    title="SYNTH_WORK_ORDER_CANARY_DELTA",
                    description="SYNTH_TOOL_INPUT_CANARY_BETA",
                )

    sat.flush_sentry()
    scenario_envelopes = (
        list(transport.raw_envelopes[envelope_offset:]) if transport is not None else []
    )
    return _summarize_scenario(
        scenario_name=scenario_name,
        mode=mode,
        bucket=bucket,
        raw_envelopes=scenario_envelopes,
    )


def _load_runtime_modules() -> dict[str, Any]:
    _ensure_repo_paths()
    import httpx
    import sentry_mcp_tracing as smt
    import sentry_sdk
    from shared import sentry_agent_tracing as sat
    from shared.engine import Supervisor
    from shared.inference.router import _Provider
    from shared.integrations.atlas_cmms import AtlasCMMSClient

    return {
        "sentry_sdk": sentry_sdk,
        "sat": sat,
        "smt": smt,
        "Supervisor": Supervisor,
        "_Provider": _Provider,
        "AtlasCMMSClient": AtlasCMMSClient,
        "real_httpx_async_client": httpx.AsyncClient,
    }


async def _run_before_after_demo_async(
    *,
    mode: str,
    mock_llm: bool,
    dsn: str,
    output_path: Path | None,
) -> dict[str, Any]:
    modules = _load_runtime_modules()
    sentry_sdk = modules["sentry_sdk"]
    sat = modules["sat"]
    smt = modules["smt"]
    provider_cls = modules["_Provider"]

    active_bucket_holder: dict[str, _ScenarioCaptureBucket] = {
        "current": _ScenarioCaptureBucket(scenario_name=BEFORE_SCENARIO_NAME)
    }

    def _inspect_and_filter_span(span: dict[str, Any], hint: dict[str, Any]) -> dict[str, Any]:
        bucket = active_bucket_holder["current"]
        attrs = span.get("attributes")
        if isinstance(attrs, dict):
            bucket.raw_attr_keys_seen.update(attrs.keys())
            attrs["demo.scenario"] = bucket.scenario_name
        filtered = allowlist_span_filter(span, hint)
        bucket.filtered_spans.append(copy.deepcopy(filtered))
        return filtered

    transport = _make_envelope_recorder_transport(sentry_sdk) if mode == "offline" else None

    saved_env: dict[str, str | None] = {
        key: os.environ.get(key)
        for key in ("SENTRY_DSN", "SENTRY_ENVIRONMENT", "MIRA_SENTRY_INCLUDE_PROMPTS")
    }
    prev_mcp_enabled = smt._mcp_sentry_enabled

    def _blocked_connect(self: Any, address: Any) -> None:
        del self
        raise AssertionError(f"Outbound socket blocked in offline demo: {address!r}")

    socket_patch = (
        patch.object(socket.socket, "connect", _blocked_connect) if mode == "offline" else None
    )

    if socket_patch is not None:
        socket_patch.__enter__()

    try:
        sat.reset_sentry_for_tests()
        smt.reset_mcp_sentry_for_tests()

        os.environ["SENTRY_DSN"] = dsn
        if mode == "offline":
            os.environ["SENTRY_ENVIRONMENT"] = "offline-synthetic-demo"
        elif not os.environ.get("SENTRY_ENVIRONMENT"):
            os.environ["SENTRY_ENVIRONMENT"] = "sentry-demo-synthetic"
        os.environ["MIRA_SENTRY_INCLUDE_PROMPTS"] = "0"

        service_name = "mira-demo-offline" if mode == "offline" else "mira-demo-live"
        initialized = sat.init_sentry(
            service_name,
            dsn=dsn,
            include_prompts=False,
            traces_sample_rate=1.0,
            transport=transport,
            extra_before_send=allowlist_event_filter,
            extra_before_send_span=_inspect_and_filter_span,
        )
        if not initialized:
            raise RuntimeError(f"Failed to initialize Sentry Agent Tracing for {service_name}.")

        # Route mira-mcp helper through the same initialized Sentry SDK client + allowlist.
        smt._mcp_sentry_enabled = True

        real_llm_budget = {"remaining": MAX_REAL_LLM_TURNS}

        with tempfile.TemporaryDirectory(prefix="mira-sentry-demo-") as tmp:
            tmp_dir = Path(tmp)

            before_bucket = _ScenarioCaptureBucket(scenario_name=BEFORE_SCENARIO_NAME)
            active_bucket_holder["current"] = before_bucket
            before_providers, before_responses = (
                _build_before_mock_spec(provider_cls) if mock_llm else (None, None)
            )
            before = await _run_single_scenario(
                BEFORE_SCENARIO_NAME,
                mode=mode,
                mock_llm=mock_llm,
                providers=before_providers,
                queued_responses=before_responses,
                mcp_tool_degraded=True,
                tmp_dir=tmp_dir,
                bucket=before_bucket,
                transport=transport,
                real_llm_budget=real_llm_budget,
                modules=modules,
            )

            after_bucket = _ScenarioCaptureBucket(scenario_name=AFTER_SCENARIO_NAME)
            active_bucket_holder["current"] = after_bucket
            after_providers, after_responses = (
                _build_after_mock_spec(provider_cls) if mock_llm else (None, None)
            )
            after = await _run_single_scenario(
                AFTER_SCENARIO_NAME,
                mode=mode,
                mock_llm=mock_llm,
                providers=after_providers,
                queued_responses=after_responses,
                mcp_tool_degraded=False,
                tmp_dir=tmp_dir,
                bucket=after_bucket,
                transport=transport,
                real_llm_budget=real_llm_budget,
                modules=modules,
            )
    finally:
        if mode == "offline":
            sat.reset_sentry_for_tests()
            smt.reset_mcp_sentry_for_tests()
        else:
            sat.flush_sentry()
            smt._mcp_sentry_enabled = prev_mcp_enabled
        for key, old_val in saved_env.items():
            if old_val is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = old_val
        if socket_patch is not None:
            socket_patch.__exit__(None, None, None)

    before_tokens = before["total_tokens"]
    after_tokens = after["total_tokens"]
    token_reduction_pct = (
        round((1.0 - after_tokens / before_tokens) * 100.0, 1) if before_tokens > 0 else 0.0
    )

    before_trace_ids = set(before["trace_ids"])
    after_trace_ids = set(after["trace_ids"])
    distinct_trace_ids = (
        bool(before_trace_ids)
        and bool(after_trace_ids)
        and before_trace_ids.isdisjoint(after_trace_ids)
    )

    total_leaked_canaries = len(before["leaked_canaries"]) + len(after["leaked_canaries"])
    total_disallowed_keys = len(before["disallowed_keys_emitted"]) + len(
        after["disallowed_keys_emitted"]
    )

    summary: dict[str, Any] = {
        "mode": mode,
        "measurement_type": (
            "synthetic_mock_unit_check_not_real_llm" if mock_llm else "synthetic_live_llm_demo"
        ),
        "mock_llm": mock_llm,
        "before": before,
        "after": after,
        "delta": {
            "llm_calls_before": before["llm_call_count"],
            "llm_calls_after": after["llm_call_count"],
            "tokens_before": before_tokens,
            "tokens_after": after_tokens,
            "token_reduction_pct": token_reduction_pct,
            "reasoning_burns_before": before["reasoning_burn_count"],
            "reasoning_burns_after": after["reasoning_burn_count"],
            "degraded_tools_before": before["degraded_tool_count"],
            "degraded_tools_after": after["degraded_tool_count"],
            "before_trace_id": before["trace_id"],
            "after_trace_id": after["trace_id"],
            "distinct_trace_ids": distinct_trace_ids,
            "total_leaked_canaries": total_leaked_canaries,
            "total_disallowed_keys_emitted": total_disallowed_keys,
        },
    }

    if total_leaked_canaries != 0:
        raise AssertionError(
            "Canary leak detected in emitted telemetry: "
            f"before={before['leaked_canaries']} after={after['leaked_canaries']}"
        )
    if total_disallowed_keys != 0:
        raise AssertionError(
            "Disallowed span attribute keys emitted: "
            f"before={before['disallowed_keys_emitted']} after={after['disallowed_keys_emitted']}"
        )
    if not distinct_trace_ids:
        raise AssertionError(
            "Expected distinct non-empty trace_ids between Before and After scenarios: "
            f"before={before['trace_ids']} after={after['trace_ids']}"
        )

    if output_path is not None:
        out_path = Path(output_path)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

    logger.info(
        "Sentry before/after demo completed (mode=%s, tokens=%d->%d, delta=-%.1f%%)",
        mode,
        before_tokens,
        after_tokens,
        token_reduction_pct,
    )
    return summary


def run_before_after_demo(
    *,
    mode: str = "offline",
    mock_llm: bool = True,
    confirm_live: bool = False,
    output_path: Path | None = None,
) -> dict[str, Any]:
    """Run the synthetic Before/After Sentry Agent Tracing demo.

    Args:
        mode: ``"offline"`` (default; blocks all outbound sockets and captures wire
            envelopes in memory) or ``"live"`` (fails closed unless
            ``confirm_live=True``, ``SENTRY_DSN`` is set, and
            ``MIRA_OFFLINE_ONLY != "1"``).
        mock_llm: When True (default), uses deterministic synthetic LLM responses
            ($0 spend). When False (live mode only), runs up to 2 real synthetic turns.
        confirm_live: Explicit safety confirmation required when ``mode == "live"``.
        output_path: Optional path to write the structured JSON capture artifact.

    Returns:
        Structured dict with ``mode``, ``mock_llm``, ``before``, ``after``, and ``delta``.
    """
    dsn = _validate_run_config(mode=mode, mock_llm=mock_llm, confirm_live=confirm_live)
    return asyncio.run(
        _run_before_after_demo_async(
            mode=mode,
            mock_llm=mock_llm,
            dsn=dsn,
            output_path=output_path,
        )
    )
