"""Zero-egress-by-default Sentry MCP Server Monitoring & distributed tracing (#6633).

Self-contained module for the standalone ``mira-mcp`` container (no dependency
on ``mira-bots/shared``). Emits standard Sentry Agent/MCP Tracing spans:

- ``gen_ai.execute_tool`` (``execute_tool mcp.{tool_name}``) with
  ``mcp.tool.name``, ``mcp.method.name="tools/call"``, scrubbed
  ``gen_ai.tool.input`` / ``gen_ai.tool.output``, degraded tagging when a tool
  returns ``{"error": ...}``, and error status + exception capture on raises.
- ``SentryTraceMiddleware`` (Starlette ``BaseHTTPMiddleware``) continuing
  incoming ``sentry-trace`` + ``baggage`` HTTP headers into MCP REST/tool spans.
- ``get_mcp_trace_headers()`` propagating outgoing ``sentry-trace`` + ``baggage``
  headers from ``mira-mcp`` back into ``mira-pipeline`` (e.g. Ignition chat).

Zero network egress by default when ``SENTRY_DSN`` is unset,
``MIRA_SENTRY_ENABLED=0``, or ``MIRA_OFFLINE_ONLY=1`` (without an injected
in-memory ``transport``).
"""

from __future__ import annotations

import functools
import hashlib
import hmac
import inspect
import json
import logging
import os
import re
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from typing import Any, TypeVar
from urllib.parse import urlsplit

from starlette.middleware.base import BaseHTTPMiddleware

logger = logging.getLogger("mira-mcp-sentry")

F = TypeVar("F", bound=Callable[..., Any])

_mcp_sentry_enabled: bool = False
_mcp_metadata_only_active: bool = True
_mcp_ephemeral_pseudonym_key: bytes | None = None
_MAX_ATTR_CHARS = 8192

# Strict operational metadata allowlist for default metadata-only mode (#6667).
# Excludes all prompts, outputs, tool payloads, plant asset/fault identifiers,
# tenant IDs, raw error messages, and host/process/thread attributes.
ALLOWED_SPAN_ATTR_KEYS: frozenset[str] = frozenset(
    {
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
        "gen_ai.usage.input_tokens",
        "gen_ai.usage.output_tokens",
        "gen_ai.usage.total_tokens",
        "gen_ai.usage.reasoning.output_tokens",
        "gen_ai.usage.cache_read.input_tokens",
        "gen_ai.usage.cache_creation.input_tokens",
        "mcp.tool.name",
        "mcp.method.name",
        "mcp.transport",
        "mira.service",
        "mira.platform",
        "mira.has_photo",
        "mira.intent",
        "mira.safety_tier",
        "mira.safety_flag",
        "mira.fsm_state",
        "mira.confidence",
        "mira.route",
        "mira.model",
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
        "mira.inference.vision_gibberish",
        "mira.inference.empty_reply",
        "mira.inference.reasoning_burn",
        "mira.inference.reasoning_retry_triggered",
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
        "error.type",
        "demo.scenario",
    }
)

_ALLOWED_EVENT_TAG_KEYS: frozenset[str] = ALLOWED_SPAN_ATTR_KEYS | frozenset(
    {
        "mira.channel",
        "mira.stage",
        "mira.input_kind",
        "mira.reason",
    }
)

_SAFE_DEGRADED_REASONS: frozenset[str] = frozenset(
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
_REDACTED_METADATA_ONLY = "[REDACTED_METADATA_ONLY]"

# Canonical OPSEC / PII redaction regexes matching mira-bots/shared/inference/router.py (#3305).
_IPV4_RE = re.compile(
    r"\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b"
)
_MAC_RE = re.compile(r"\b(?:[0-9A-Fa-f]{2}[:\-]){5}[0-9A-Fa-f]{2}\b")
_SERIAL_RE = re.compile(
    r"\b(?:"
    r"(?:S/?N|SER(?:IAL)?)\s*(?:NO|NUM|NUMBER)\.?[:\s#-]*(?=[A-Z0-9\-]*[0-9])[A-Z0-9\-]{4,20}"
    r"|"
    r"(?:S/?N|SER(?:IAL)?)\s*(?:NO|NUM|NUMBER)?[:\s#-]+[A-Z0-9\-]{4,20}"
    r"|"
    r"(?:S/?N|SERIAL)(?=[A-Z0-9\-]*[0-9])[A-Z0-9\-]{4,20}"
    r")\b",
    re.IGNORECASE,
)

_USAGE_COUNTER_PREFIX = "gen_ai.usage."
_SECRET_KEY_RE = re.compile(
    r"authorization|cookie|secret|password|api[_-]?key"
    r"|(?:^|[._-])token(?:$|[._-])"
    r"|(?:^|[._-])tokens?[_-](?:id|value|secret)",
    re.IGNORECASE,
)
_SECRET_VALUE_RE = re.compile(
    r"(?:Bearer\s+[A-Za-z0-9._~+/=-]+|Basic\s+[A-Za-z0-9+/=]+"
    r"|\b(?:sk-(?:proj-|live-|or-v1-)?|pk-lf-|sk-lf-|gsk_|csk-)[A-Za-z0-9._-]{4,}"
    r"|\bdp\.st\.[A-Za-z0-9._-]{8,}"
    r"|\bgh[pousr]_[A-Za-z0-9]{20,}"
    r"|\bsntrys_[A-Za-z0-9._=-]{12,}"
    r"|\bAIza[0-9A-Za-z_-]{20,}"
    r"|\bxox[baprs]-[A-Za-z0-9-]{10,})",
    re.IGNORECASE,
)
_URL_CREDS_RE = re.compile(r"([a-z][a-z0-9+.-]*://)[^/\s@]+@", re.IGNORECASE)
# Mirror mira-bots/shared/log_redaction.py: redact /bot<id>:<token> and URL-encoded %3A forms.
_TELEGRAM_BOT_TOKEN_RE = re.compile(r"/bot\d+(?:%3A|:)[A-Za-z0-9_-]+", re.IGNORECASE)
_TELEGRAM_BOT_TOKEN_MASK = "/bot<REDACTED>"
_URL_QUERY_RE = re.compile(
    r"((?:https?|wss?|postgres(?:ql)?|rediss?)://[^\s?]+)\?[^\s\"'<>]+",
    re.IGNORECASE,
)
_PATH_QUERY_RE = re.compile(r"(?:^|(?<=\s))(/[A-Za-z0-9._/~-]+)\?[^\s\"'<>]*=[^\s\"'<>]*")
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")


def _redacted_span_skeleton() -> dict[str, Any]:
    """Return a fresh fail-closed skeleton dict (never share a mutable attributes dict)."""
    return {"name": "[REDACTED_SPAN]", "attributes": {}}


_DEFAULT_TRUSTED_TRACE_ORIGIN_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"^https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:/|\?|$)", re.IGNORECASE
    ),
    re.compile(r"^https?://mira-[a-z0-9-]+(?::\d{1,5})?(?:/|\?|$)", re.IGNORECASE),
)


def _get_pseudonym_key() -> bytes:
    """Return keyed HMAC secret for pseudonymizing IDs (never unsalted SHA-256)."""
    global _mcp_ephemeral_pseudonym_key
    env_key = os.getenv("MIRA_SENTRY_PSEUDONYM_KEY", "").strip()
    if env_key:
        return env_key.encode("utf-8")
    if _mcp_ephemeral_pseudonym_key is None:
        _mcp_ephemeral_pseudonym_key = os.urandom(32)
    return _mcp_ephemeral_pseudonym_key


def pseudonymize_identifier(value: str, *, prefix: str) -> str:
    """Return a keyed HMAC-SHA256 pseudonym ``<prefix>:<16-hex>`` (idempotent)."""
    clean = str(value).strip()
    if re.fullmatch(rf"{re.escape(prefix)}:[0-9a-f]{{16}}", clean):
        return clean
    digest = hmac.new(_get_pseudonym_key(), clean.encode("utf-8"), hashlib.sha256).hexdigest()[:16]
    return f"{prefix}:{digest}"


def _classify_invalid_trace_origin(origin: str) -> str | None:
    """Return a safe rejection category for an invalid trace origin, or None if valid."""
    try:
        parsed = urlsplit(origin)
    except ValueError:
        return "malformed_url"
    if parsed.username is not None or parsed.password is not None:
        return "userinfo_not_allowed"
    if parsed.scheme.lower() not in ("http", "https"):
        return "unsupported_scheme"
    if not parsed.hostname:
        return "missing_host"
    if "*" in origin:
        return "wildcard_not_allowed"
    if parsed.query or parsed.fragment:
        return "query_or_fragment_not_allowed"
    if parsed.path not in ("", "/"):
        return "path_not_allowed"
    return None


def build_trusted_trace_origins(raw_origins: str | None = None) -> list[re.Pattern[str]]:
    """Build strictly anchored exact-origin regexes for Sentry ``trace_propagation_targets``."""
    patterns: list[re.Pattern[str]] = list(_DEFAULT_TRUSTED_TRACE_ORIGIN_PATTERNS)
    raw = raw_origins if raw_origins is not None else os.getenv("MIRA_SENTRY_TRACE_ORIGINS", "")
    for idx, item in enumerate(raw.split(","), start=1):
        origin = item.strip()
        if not origin:
            continue
        reason = _classify_invalid_trace_origin(origin)
        if reason is not None:
            # Never log raw origin text: misconfigured entries may contain credentials or tokens.
            logger.warning(
                "Ignoring invalid MIRA_SENTRY_TRACE_ORIGINS entry #%d (reason=%s)",
                idx,
                reason,
            )
            continue
        parsed = urlsplit(origin)
        patterns.append(
            re.compile(
                rf"^{re.escape(parsed.scheme.lower())}://{re.escape(parsed.netloc)}(?:/|\?|$)",
                re.IGNORECASE,
            )
        )
    return patterns


def _build_data_collection(eff_prompts: bool) -> dict[str, Any]:
    """Explicitly lock down all sentry-sdk 3.x data_collection buckets."""
    return {
        "user_info": False,
        "cookies": {"mode": "off"},
        "http_headers": {"request": {"mode": "off"}},
        "http_bodies": [],
        "url_query_params": {"mode": "off"},
        "graphql": {"document": False, "variables": False},
        "gen_ai": {"inputs": eff_prompts, "outputs": eff_prompts},
        "mcp": {"inputs": eff_prompts, "outputs": eff_prompts},
        "database_query_data": False,
        "queues": False,
        "stack_frame_variables": False,
        "frame_context_lines": 0,
    }


def _clamp_degraded_reason(value: Any) -> str:
    """Clamp degraded_reason to safe static enum codes in metadata-only mode."""
    if isinstance(value, str) and value in _SAFE_DEGRADED_REASONS:
        return value
    return "tool_error_code"


def _clamp_verify_attr(key: str, value: Any) -> tuple[bool, Any]:
    """Fail-closed clamp for ``mira.verify.*`` attributes in metadata-only mode."""
    if key in _VERIFY_BOOL_KEYS:
        if isinstance(value, bool):
            return True, value
        return False, None
    if key in _VERIFY_INT_KEYS:
        if isinstance(value, int) and not isinstance(value, bool):
            return True, value
        return False, None
    if key == "mira.verify.page_check_status":
        if isinstance(value, str) and value in _SAFE_PAGE_CHECK_STATUSES:
            return True, value
        return True, "invalid_status"
    if key == "mira.verify.scope":
        if isinstance(value, str) and value in _SAFE_VERIFY_SCOPES:
            return True, value
        return True, "unknown"
    if key == "mira.verify.failed_checks":
        if not isinstance(value, str):
            return True, "other_check"
        raw = value.strip()
        if not raw:
            return True, ""
        clamped: set[str] = set()
        for part in raw.split(","):
            tok = part.strip()
            if not tok:
                continue
            clamped.add(tok if tok in _SAFE_VERIFY_CHECK_NAMES else "other_check")
        return True, ",".join(sorted(clamped))
    return False, None


def _apply_metadata_only_event(event: dict[str, Any]) -> dict[str, Any]:
    """Strip free-text and host/runtime payloads from error events in metadata-only mode."""
    event.pop("extra", None)
    event.pop("breadcrumbs", None)
    event.pop("request", None)
    event.pop("server_name", None)
    event.pop("modules", None)

    if isinstance(event.get("transaction"), str):
        event["transaction"] = scrub_text(event["transaction"])

    contexts = event.get("contexts")
    if isinstance(contexts, dict):
        contexts.pop("runtime", None)

    user = event.get("user")
    if isinstance(user, dict):
        user_id = user.get("id")
        if user_id is not None and str(user_id).strip():
            event["user"] = {"id": pseudonymize_identifier(str(user_id), prefix="usr")}
        else:
            event.pop("user", None)

    tags = event.get("tags")
    if isinstance(tags, dict):
        filtered_tags: dict[str, Any] = {}
        for k, v in tags.items():
            key_str = str(k)
            if key_str not in _ALLOWED_EVENT_TAG_KEYS:
                continue
            if key_str == "mira.tool.degraded_reason":
                filtered_tags[key_str] = _clamp_degraded_reason(v)
            elif key_str.startswith("mira.verify."):
                keep, clamped = _clamp_verify_attr(key_str, v)
                if keep:
                    filtered_tags[key_str] = clamped
            elif key_str == "gen_ai.conversation.id" and v is not None:
                filtered_tags[key_str] = pseudonymize_identifier(str(v), prefix="conv")
            else:
                filtered_tags[key_str] = scrub_value(v, key=key_str)
        event["tags"] = filtered_tags

    for container_key in ("exception", "threads"):
        block = event.get(container_key)
        if isinstance(block, dict) and isinstance(block.get("values"), list):
            for entry in block["values"]:
                if not isinstance(entry, dict):
                    continue
                if container_key == "exception":
                    entry["value"] = _REDACTED_METADATA_ONLY
                stacktrace = entry.get("stacktrace")
                if isinstance(stacktrace, dict) and isinstance(stacktrace.get("frames"), list):
                    for frame in stacktrace["frames"]:
                        if isinstance(frame, dict):
                            frame.pop("vars", None)
                            frame.pop("pre_context", None)
                            frame.pop("context_line", None)
                            frame.pop("post_context", None)
                            frame.pop("abs_path", None)

    if event.get("message"):
        event["message"] = _REDACTED_METADATA_ONLY

    logentry = event.get("logentry")
    if isinstance(logentry, dict):
        logentry["message"] = _REDACTED_METADATA_ONLY
        logentry.pop("formatted", None)
        logentry.pop("params", None)

    return event


def scrub_text(value: Any) -> Any:
    """Strip plant IPs, MACs, serial numbers, credentials, URL queries/creds, and emails."""
    if not isinstance(value, str):
        return value
    cleaned = _URL_CREDS_RE.sub(r"\1[REDACTED]@", value)
    cleaned = _TELEGRAM_BOT_TOKEN_RE.sub(_TELEGRAM_BOT_TOKEN_MASK, cleaned)
    cleaned = _URL_QUERY_RE.sub(r"\1?[REDACTED]", cleaned)
    cleaned = _PATH_QUERY_RE.sub(r"\1?[REDACTED]", cleaned)
    cleaned = _EMAIL_RE.sub("[EMAIL]", cleaned)
    cleaned = _IPV4_RE.sub("[IP]", cleaned)
    cleaned = _MAC_RE.sub("[MAC]", cleaned)
    cleaned = _SERIAL_RE.sub("[SN]", cleaned)
    cleaned = _SECRET_VALUE_RE.sub("[REDACTED]", cleaned)
    return cleaned


def _key_is_secret(key: str) -> bool:
    if key.startswith(_USAGE_COUNTER_PREFIX):
        return False
    return bool(_SECRET_KEY_RE.search(key))


def scrub_value(value: Any, *, key: str = "") -> Any:
    """Recursively scrub strings, lists, and dicts while preserving primitive counters."""
    if key and _key_is_secret(key):
        return "[REDACTED]"
    if isinstance(value, str):
        return scrub_text(value)
    if isinstance(value, dict):
        return {str(k): scrub_value(v, key=str(k)) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub_value(item) for item in value]
    if isinstance(value, tuple):
        return [scrub_value(item) for item in value]
    return value


def _clamp_str(text: str, limit: int = _MAX_ATTR_CHARS) -> str:
    if len(text) <= limit:
        return text
    return text[: limit - 1] + "…"


def _serialize_attr_value(value: Any, *, key: str = "") -> str | int | float | bool | None:
    if value is None:
        return None
    if key and _key_is_secret(key):
        return "[REDACTED]"
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, str):
        return _clamp_str(scrub_text(value))
    try:
        scrubbed = scrub_value(value)
        return _clamp_str(json.dumps(scrubbed, ensure_ascii=False, separators=(",", ":")))
    except (TypeError, ValueError):
        return _clamp_str(scrub_text(str(value)))


def _env_flag(name: str, *, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in ("0", "false", "no", "off")


def _parse_sample_rate(raw: str | None, default: float = 1.0) -> float:
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw.strip())
    except ValueError:
        return default
    return max(0.0, min(1.0, val))


def is_mcp_sentry_enabled() -> bool:
    """Return True if Sentry MCP monitoring has been initialized and is active."""
    return _mcp_sentry_enabled


def reset_mcp_sentry_for_tests() -> None:
    """Tear down module state cleanly between unit tests."""
    global _mcp_sentry_enabled, _mcp_metadata_only_active, _mcp_ephemeral_pseudonym_key
    _mcp_sentry_enabled = False
    _mcp_metadata_only_active = True
    _mcp_ephemeral_pseudonym_key = None
    try:
        import sentry_sdk

        sentry_sdk.get_isolation_scope().clear()
        sentry_sdk.get_current_scope().clear()
        sentry_sdk.init(dsn="")
    except Exception:
        pass


def init_mcp_sentry(
    service_name: str = "mira-mcp",
    *,
    dsn: str | None = None,
    environment: str | None = None,
    release: str | None = None,
    traces_sample_rate: float | None = None,
    include_prompts: bool | None = None,
    metadata_only: bool | None = None,
    transport: Any = None,
    extra_before_send: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any] | None]
    | None = None,
    extra_before_send_span: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any] | None]
    | None = None,
) -> bool:
    """Initialize zero-egress-by-default Sentry MCP monitoring once."""
    global _mcp_sentry_enabled, _mcp_metadata_only_active

    if _mcp_sentry_enabled:
        return True

    if not _env_flag("MIRA_SENTRY_ENABLED", default=True):
        return False

    offline_only = os.getenv("MIRA_OFFLINE_ONLY", "0").strip().lower() in (
        "1",
        "true",
        "yes",
        "on",
    )
    if offline_only and transport is None:
        return False

    eff_dsn = (dsn if dsn is not None else os.getenv("SENTRY_DSN", "")).strip()
    if not eff_dsn:
        return False

    try:
        import sentry_sdk
    except ImportError:
        return False

    eff_env = (environment or os.getenv("SENTRY_ENVIRONMENT", "") or "development").strip()
    eff_release = (
        release or os.getenv("SENTRY_RELEASE", "") or os.getenv("MIRA_GIT_COMMIT_SHA", "")
    ).strip() or None
    eff_rate = (
        max(0.0, min(1.0, float(traces_sample_rate)))
        if traces_sample_rate is not None
        else _parse_sample_rate(os.getenv("SENTRY_TRACES_SAMPLE_RATE"), default=1.0)
    )
    eff_metadata_only = (
        bool(metadata_only)
        if metadata_only is not None
        else _env_flag("MIRA_SENTRY_METADATA_ONLY", default=True)
    )
    eff_prompts = (
        False
        if eff_metadata_only
        else (
            bool(include_prompts)
            if include_prompts is not None
            else _env_flag("MIRA_SENTRY_INCLUDE_PROMPTS", default=True)
        )
    )

    def _unwrap_attr_val(raw_val: Any) -> Any:
        if (
            isinstance(raw_val, dict)
            and "value" in raw_val
            and set(raw_val.keys()) <= {"value", "type"}
        ):
            return raw_val["value"]
        return raw_val

    def _before_send(event: dict[str, Any], hint: dict[str, Any]) -> dict[str, Any] | None:
        try:
            scrubbed = scrub_value(event)
            if eff_metadata_only and isinstance(scrubbed, dict):
                scrubbed = _apply_metadata_only_event(scrubbed)
            if extra_before_send is not None:
                return extra_before_send(scrubbed, hint)
            return scrubbed
        except Exception:
            return None

    def _before_send_span(span: dict[str, Any], hint: dict[str, Any]) -> dict[str, Any] | None:
        try:
            if isinstance(span, dict):
                attrs = span.get("attributes")
                if isinstance(attrs, dict):
                    if eff_metadata_only:
                        filtered: dict[str, Any] = {}
                        for k, v in attrs.items():
                            key_str = str(k)
                            if key_str not in ALLOWED_SPAN_ATTR_KEYS:
                                continue
                            unwrapped = _unwrap_attr_val(v)
                            if key_str == "mira.tool.degraded_reason":
                                filtered[key_str] = _clamp_degraded_reason(unwrapped)
                            elif key_str.startswith("mira.verify."):
                                keep, clamped = _clamp_verify_attr(key_str, unwrapped)
                                if keep:
                                    filtered[key_str] = clamped
                            elif key_str == "gen_ai.conversation.id" and unwrapped is not None:
                                filtered[key_str] = pseudonymize_identifier(
                                    str(unwrapped), prefix="conv"
                                )
                            elif key_str == "sentry.segment.name" and isinstance(unwrapped, str):
                                filtered[key_str] = scrub_text(unwrapped)
                            else:
                                filtered[key_str] = scrub_value(unwrapped, key=key_str)
                        span["attributes"] = filtered
                    else:
                        span["attributes"] = {
                            str(k): scrub_value(_unwrap_attr_val(v), key=str(k))
                            for k, v in attrs.items()
                        }
                if isinstance(span.get("name"), str):
                    span["name"] = scrub_text(span["name"])
            if extra_before_send_span is not None:
                result = extra_before_send_span(span, hint)
                if result is None:
                    return _redacted_span_skeleton()
                return result
            return span
        except Exception:
            return _redacted_span_skeleton()

    def _before_breadcrumb(crumb: dict[str, Any], _hint: dict[str, Any]) -> dict[str, Any] | None:
        try:
            if eff_metadata_only:
                return None
            return scrub_value(crumb)
        except Exception:
            return None

    integrations: list[Any] = []
    try:
        from sentry_sdk.integrations.mcp import MCPIntegration

        # sentry-sdk 3.x configures MCP payload collection via data_collection["mcp"]
        # (MCPIntegration() takes no kwargs) and requires mcp>=2.0.  When mira-mcp runs
        # under fastmcp==3.3.* (which currently pins mcp<2.0), sentry-sdk disables the
        # auto-integration via DidNotEnable and explicit @wrap_mcp_tool / mcp_tool_span +
        # SentryTraceMiddleware provide MCP tracing; native mcp>=2.0 activation is tested
        # unconditionally in mira-mcp/tests/test_sentry_mcp_native_integration.py.
        integrations.append(MCPIntegration())
    except Exception:
        # Optional native MCP SDK integration — explicit mcp_tool_span still instruments all tools.
        pass

    def _make_scrubbing_transport(inner_transport: Any) -> Any:
        from sentry_sdk.transport import HttpTransport, Transport

        def _sanitize_envelope_headers(envelope: Any) -> None:
            headers = getattr(envelope, "headers", None)
            if not isinstance(headers, dict):
                return
            trace_hdr = headers.get("trace")
            if isinstance(trace_hdr, dict):
                if isinstance(trace_hdr.get("transaction"), str):
                    trace_hdr["transaction"] = scrub_text(trace_hdr["transaction"])
                if eff_metadata_only and isinstance(trace_hdr.get("user_id"), str):
                    trace_hdr["user_id"] = pseudonymize_identifier(
                        trace_hdr["user_id"], prefix="usr"
                    )

        if inner_transport is not None:

            class _WrappedTransport(Transport):
                def __init__(self, wrapped: Any) -> None:
                    self._wrapped = wrapped

                def capture_envelope(self, envelope: Any) -> None:
                    try:
                        _sanitize_envelope_headers(envelope)
                        self._wrapped.capture_envelope(envelope)
                    except Exception:
                        return

                def flush(self, timeout: float = 2.0, callback: Any = None) -> None:
                    self._wrapped.flush(timeout=timeout, callback=callback)

                def kill(self) -> None:
                    if hasattr(self._wrapped, "kill"):
                        self._wrapped.kill()

            return _WrappedTransport(inner_transport)

        class _ScrubbingHttpTransport(HttpTransport):
            def capture_envelope(self, envelope: Any) -> None:
                try:
                    _sanitize_envelope_headers(envelope)
                    super().capture_envelope(envelope)
                except Exception:
                    return

        return _ScrubbingHttpTransport

    init_kwargs: dict[str, Any] = {
        "dsn": eff_dsn,
        "environment": eff_env,
        "traces_sample_rate": eff_rate,
        "data_collection": _build_data_collection(eff_prompts),
        "trace_propagation_targets": build_trusted_trace_origins(),
        "before_send": _before_send,
        "before_send_span": _before_send_span,
        "before_breadcrumb": _before_breadcrumb,
        "transport": _make_scrubbing_transport(transport),
    }
    if integrations:
        init_kwargs["integrations"] = integrations
    if eff_release:
        init_kwargs["release"] = eff_release

    try:
        sentry_sdk.init(**init_kwargs)
        sentry_sdk.set_tag("mira.service", service_name)
        _mcp_sentry_enabled = True
        _mcp_metadata_only_active = eff_metadata_only
        logger.info(
            "Sentry MCP monitoring initialized (service=%s env=%s sample_rate=%.2f metadata_only=%s)",
            service_name,
            eff_env,
            eff_rate,
            eff_metadata_only,
        )
        return True
    except Exception as exc:
        logger.warning("Sentry MCP init failed (non-fatal): %s", exc)
        _mcp_sentry_enabled = False
        return False


def continue_mcp_trace(headers: Mapping[str, str]) -> None:
    """Continue an incoming distributed Sentry trace from HTTP headers."""
    if not _mcp_sentry_enabled or not headers:
        return
    try:
        import sentry_sdk

        sentry_sdk.continue_trace(dict(headers))
    except Exception as exc:
        logger.debug("continue_mcp_trace failed (non-fatal): %s", exc)


@contextmanager
def isolated_mcp_trace_scope(headers: Mapping[str, str] | None = None) -> Iterator[None]:
    """Run an MCP request inside an isolated Sentry scope with optional trace continuation."""
    if not _mcp_sentry_enabled:
        yield
        return
    try:
        import sentry_sdk
    except Exception:
        yield
        return

    with sentry_sdk.isolation_scope():
        try:
            sentry_sdk.continue_trace(dict(headers) if headers else {})
        except Exception as exc:
            logger.debug("isolated_mcp_trace_scope continue_trace failed (non-fatal): %s", exc)
        yield


def get_mcp_trace_headers() -> dict[str, str]:
    """Return outgoing ``sentry-trace`` and ``baggage`` headers for downstream calls."""
    if not _mcp_sentry_enabled:
        return {}
    try:
        import sentry_sdk

        headers: dict[str, str] = {}
        traceparent = sentry_sdk.get_traceparent()
        if traceparent:
            headers["sentry-trace"] = traceparent
        baggage = sentry_sdk.get_baggage()
        if baggage:
            headers["baggage"] = baggage
        return headers
    except Exception as exc:
        logger.debug("get_mcp_trace_headers failed (non-fatal): %s", exc)
        return {}


def capture_mcp_error(
    exc: BaseException,
    *,
    tool_name: str | None = None,
    tags: Mapping[str, Any] | None = None,
    extras: Mapping[str, Any] | None = None,
) -> str | None:
    """Capture an MCP tool or route exception to Sentry with scrubbed metadata."""
    if not _mcp_sentry_enabled:
        return None
    try:
        import sentry_sdk

        with sentry_sdk.new_scope() as scope:
            if tool_name:
                scope.set_tag("mcp.tool.name", tool_name)
            if tags:
                for key, value in tags.items():
                    if value is None:
                        continue
                    tag_key = key if key.startswith(("mira.", "mcp.")) else f"mira.{key}"
                    serialized = _serialize_attr_value(value, key=tag_key)
                    if serialized is not None:
                        scope.set_tag(tag_key, str(serialized))
            if extras:
                for key, value in extras.items():
                    scope.set_extra(str(key), scrub_value(value, key=str(key)))
            return sentry_sdk.capture_exception(exc)
    except Exception as err:
        logger.debug("capture_mcp_error failed (non-fatal): %s", err)
        return None


def flush_mcp_sentry(timeout: float = 2.0) -> None:
    """Flush buffered Sentry spans/events safely (no-op when disabled)."""
    if not _mcp_sentry_enabled:
        return
    try:
        import sentry_sdk

        sentry_sdk.flush(timeout=timeout)
    except Exception as exc:
        logger.debug("flush_mcp_sentry failed (non-fatal): %s", exc)


class MCPToolSpanHandle:
    """Safe wrapper over an active Sentry MCP tool span."""

    def __init__(self, span: Any | None) -> None:
        self._span = span

    def set_attribute(self, key: str, value: Any) -> None:
        if self._span is None:
            return
        serialized = _serialize_attr_value(value, key=key)
        if serialized is None:
            return
        try:
            self._span.set_attribute(key, serialized)
        except Exception as exc:
            logger.debug("mcp span.set_attribute(%s) failed: %s", key, exc)

    def record_output(self, output: Any) -> None:
        self.set_attribute("gen_ai.tool.output", output)
        if isinstance(output, dict) and output.get("error"):
            self.set_attribute("mira.tool.status", "degraded")
            self.set_attribute("mira.tool.degraded_reason", str(output["error"])[:256])

    def record_error(self, exc: BaseException) -> None:
        if self._span is None:
            return
        try:
            self._span.status = "error"
            self._span.set_attribute("error.type", type(exc).__name__)
            self._span.set_attribute("error.message", _clamp_str(scrub_text(str(exc)), 512))
        except Exception as err:
            logger.debug("mcp span.record_error failed: %s", err)


@contextmanager
def mcp_tool_span(
    tool_name: str,
    *,
    tool_input: Any = None,
    transport_kind: str = "mcp",
    attributes: Mapping[str, Any] | None = None,
) -> Iterator[MCPToolSpanHandle]:
    """Wrap an MCP tool call in a ``gen_ai.execute_tool`` span."""
    if not _mcp_sentry_enabled:
        yield MCPToolSpanHandle(None)
        return

    import sentry_sdk

    base: dict[str, Any] = {
        "sentry.op": "gen_ai.execute_tool",
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": f"mcp.{tool_name}",
        "gen_ai.agent.name": "mira-mcp",
        "mcp.tool.name": tool_name,
        "mcp.method.name": "tools/call",
        "mcp.transport": transport_kind,
    }
    if tool_input is not None:
        base["gen_ai.tool.input"] = tool_input
    if attributes:
        base.update(attributes)

    prepared: dict[str, str | int | float | bool] = {}
    for k, v in base.items():
        serialized = _serialize_attr_value(v, key=str(k))
        if serialized is not None:
            prepared[str(k)] = serialized

    with sentry_sdk.start_span(
        name=f"execute_tool mcp.{tool_name}",
        attributes=prepared,
    ) as span:
        handle = MCPToolSpanHandle(span)
        try:
            yield handle
        except BaseException as exc:
            handle.record_error(exc)
            capture_mcp_error(exc, tool_name=tool_name)
            raise


def _bind_tool_input(sig: inspect.Signature, args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
    try:
        bound = sig.bind_partial(*args, **kwargs)
        bound.apply_defaults()
        return dict(bound.arguments)
    except Exception:
        return {"args_count": len(args), "kwargs_keys": sorted(kwargs.keys())}


def wrap_mcp_tool(fn: F) -> F:
    """Decorate a sync or async MCP tool with zero-egress Sentry tool span tracing.

    Preserves ``__name__``, ``__doc__``, and exact ``inspect.signature`` so
    FastMCP's parameter/schema introspection works identically.
    """
    if getattr(fn, "_mira_sentry_wrapped", False):
        return fn

    sig = inspect.signature(fn)
    tool_name = fn.__name__

    if inspect.iscoroutinefunction(fn):

        @functools.wraps(fn)
        async def _async_wrapper(*args: Any, **kwargs: Any) -> Any:
            if not _mcp_sentry_enabled:
                return await fn(*args, **kwargs)
            tool_input = _bind_tool_input(sig, args, kwargs)
            with mcp_tool_span(tool_name, tool_input=tool_input) as handle:
                result = await fn(*args, **kwargs)
                handle.record_output(result)
                return result

        _async_wrapper._mira_sentry_wrapped = True  # type: ignore[attr-defined]
        return _async_wrapper  # type: ignore[return-value]

    @functools.wraps(fn)
    def _sync_wrapper(*args: Any, **kwargs: Any) -> Any:
        if not _mcp_sentry_enabled:
            return fn(*args, **kwargs)
        tool_input = _bind_tool_input(sig, args, kwargs)
        with mcp_tool_span(tool_name, tool_input=tool_input) as handle:
            result = fn(*args, **kwargs)
            handle.record_output(result)
            return result

    _sync_wrapper._mira_sentry_wrapped = True  # type: ignore[attr-defined]
    return _sync_wrapper  # type: ignore[return-value]


class SentryTraceMiddleware(BaseHTTPMiddleware):
    """Continue incoming ``sentry-trace`` and ``baggage`` headers on REST requests."""

    async def dispatch(self, request: Any, call_next: Any) -> Any:
        with isolated_mcp_trace_scope(dict(request.headers)):
            return await call_next(request)
