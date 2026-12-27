"""Zero-egress-by-default Sentry Agent Tracing helper for MIRA (#6629).

Provides a thin, crash-safe wrapper around ``sentry-sdk>=3.0.0`` emitting
standard Sentry Agent Tracing spans so MIRA turns populate Sentry's
Dashboards -> AI Agents (Overview, Models, Tools), AI Spans waterfall, and
Conversations replay:

- ``gen_ai.invoke_agent`` (``invoke_agent {agent_name}``)
- ``gen_ai.execute_tool`` (``execute_tool {tool_name}``)
- ``gen_ai.chat`` (``chat {model}``) with token usage & typed ``{role, parts}`` messages

Safety & privacy guarantees:
- **Zero network egress by default:** ``init_sentry()`` is a complete no-op
  when ``SENTRY_DSN`` is unset, ``MIRA_SENTRY_ENABLED=0``, or
  ``MIRA_OFFLINE_ONLY=1`` (unless an explicit in-memory ``transport`` is passed
  for offline tests).
- **Plant OPSEC & PII scrubbing:** Every manual span attribute, event,
  breadcrumb, and streamed span passes through MIRA's canonical IP/MAC/serial
  scrubber (imported from ``shared.inference.router`` — zero regex drift) plus
  secret-key / credential-value redaction, while preserving ``gen_ai.usage.*``
  token counters and ordinary maintenance terminology (#3305).
- **Non-fatal:** Missing ``sentry_sdk`` or SDK errors are logged and never
  interrupt maintenance diagnostics.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import re
from contextlib import contextmanager
from typing import Any, Callable, Iterator, Mapping, Sequence
from urllib.parse import urlsplit

logger = logging.getLogger("mira-sentry")

_sentry_enabled: bool = False
_initialized_service: str = ""
_metadata_only_active: bool = True
_ephemeral_pseudonym_key: bytes | None = None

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

# Redact secret-shaped keys, but NEVER gen_ai.usage.* token counters.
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
# Mirror mira-bots/shared/log_redaction.py without importing it (keeps the
# router import closure for the print_of_day Docker image unchanged).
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


# Anchored exact-origin regexes for trace propagation (NEVER plain substring strings —
# sentry-sdk's should_propagate_trace uses substring_matching=True on str entries!).
_DEFAULT_TRUSTED_TRACE_ORIGIN_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"^https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:/|\?|$)", re.IGNORECASE
    ),
    # Strict single-label internal Compose/container hostname (no dots -> rejects mira-mcp.evil.com)
    re.compile(r"^https?://mira-[a-z0-9-]+(?::\d{1,5})?(?:/|\?|$)", re.IGNORECASE),
)


def _get_pseudonym_key() -> bytes:
    """Return HMAC key for pseudonymizing conversation/user IDs (never unsalted SHA-256).

    Uses ``MIRA_SENTRY_PSEUDONYM_KEY`` when explicitly configured; otherwise
    generates a fresh per-process 32-byte random key so phone numbers and chat IDs
    cannot be reversed offline via rainbow tables.
    """
    global _ephemeral_pseudonym_key
    env_key = os.getenv("MIRA_SENTRY_PSEUDONYM_KEY", "").strip()
    if env_key:
        return env_key.encode("utf-8")
    if _ephemeral_pseudonym_key is None:
        _ephemeral_pseudonym_key = os.urandom(32)
    return _ephemeral_pseudonym_key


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
    """Build strictly anchored exact-origin regexes for Sentry ``trace_propagation_targets``.

    Rejects userinfo, wildcards, paths, queries, or non-http(s) schemes so an
    attacker-controlled URL containing ``localhost`` or ``127.0.0.1`` as a
    subdomain, path segment, or query parameter can never receive trace headers.
    """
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
        netloc = parsed.netloc
        patterns.append(
            re.compile(
                rf"^{re.escape(parsed.scheme.lower())}://{re.escape(netloc)}(?:/|\?|$)",
                re.IGNORECASE,
            )
        )
    return patterns


def is_trusted_trace_url(url: str, *, raw_origins: str | None = None) -> bool:
    """Return True iff ``url`` matches an exact trusted origin (never substring match)."""
    if not isinstance(url, str) or not url:
        return False
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    return any(pat.search(url) is not None for pat in build_trusted_trace_origins(raw_origins))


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
    """Fail-closed clamp for ``mira.verify.*`` attributes in metadata-only mode.

    Returns ``(keep, clamped_value)`` so arbitrary strings/PII can never sneak through.
    """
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


def _load_canonical_redactors() -> tuple[re.Pattern[str], re.Pattern[str], re.Pattern[str]]:
    """Load canonical IPv4, MAC, and serial regexes from InferenceRouter (single source)."""
    try:
        from .inference.router import _IPV4_RE, _MAC_RE, _SERIAL_RE
    except ImportError:
        from inference.router import _IPV4_RE, _MAC_RE, _SERIAL_RE

    return (_IPV4_RE, _MAC_RE, _SERIAL_RE)


def scrub_text(value: Any) -> Any:
    """Strip IPs, MACs, serials, credentials, URL queries/creds, and emails from text."""
    if not isinstance(value, str):
        return value
    ipv4_re, mac_re, serial_re = _load_canonical_redactors()
    cleaned = _URL_CREDS_RE.sub(r"\1[REDACTED]@", value)
    cleaned = _TELEGRAM_BOT_TOKEN_RE.sub(_TELEGRAM_BOT_TOKEN_MASK, cleaned)
    cleaned = _URL_QUERY_RE.sub(r"\1?[REDACTED]", cleaned)
    cleaned = _PATH_QUERY_RE.sub(r"\1?[REDACTED]", cleaned)
    cleaned = _EMAIL_RE.sub("[EMAIL]", cleaned)
    cleaned = ipv4_re.sub("[IP]", cleaned)
    cleaned = mac_re.sub("[MAC]", cleaned)
    cleaned = serial_re.sub("[SN]", cleaned)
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
    """Convert a value into a scrubbed Sentry primitive span attribute."""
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


def _format_gen_ai_messages(messages: Sequence[Mapping[str, Any]]) -> str:
    """Serialize messages into Sentry's typed `{role, parts}` JSON string, scrubbed."""
    formatted: list[dict[str, Any]] = []
    for msg in messages:
        role = str(msg.get("role") or "user")
        if "parts" in msg and isinstance(msg["parts"], list):
            parts = []
            for part in msg["parts"]:
                if isinstance(part, Mapping):
                    p_copy = {str(k): scrub_value(v, key=str(k)) for k, v in part.items()}
                    parts.append(p_copy)
            formatted.append({"role": role, "parts": parts})
            continue
        content = msg.get("content", "")
        if isinstance(content, list):
            parts = []
            for block in content:
                if isinstance(block, Mapping) and block.get("type") == "text":
                    parts.append(
                        {"type": "text", "content": scrub_text(str(block.get("text", "")))}
                    )
                elif isinstance(block, Mapping):
                    parts.append({"type": str(block.get("type", "text")), "content": "[MEDIA]"})
            formatted.append({"role": role, "parts": parts})
        else:
            formatted.append(
                {"role": role, "parts": [{"type": "text", "content": scrub_text(str(content))}]}
            )
    return _clamp_str(json.dumps(formatted, ensure_ascii=False, separators=(",", ":")))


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
        logger.warning("Invalid SENTRY_TRACES_SAMPLE_RATE=%r — defaulting to %.2f", raw, default)
        return default
    return max(0.0, min(1.0, val))


def is_sentry_enabled() -> bool:
    """Return True if Sentry Agent Tracing has been initialized and is active."""
    return _sentry_enabled


def reset_sentry_for_tests() -> None:
    """Tear down module state cleanly between unit tests."""
    global _sentry_enabled, _initialized_service, _metadata_only_active, _ephemeral_pseudonym_key
    _sentry_enabled = False
    _initialized_service = ""
    _metadata_only_active = True
    _ephemeral_pseudonym_key = None
    try:
        import sentry_sdk

        sentry_sdk.get_isolation_scope().clear()
        sentry_sdk.get_current_scope().clear()
        sentry_sdk.init(dsn="")
    except Exception:
        pass


def init_sentry(
    service_name: str,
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
    """Initialize Sentry Agent Tracing once for ``service_name``.

    Strictly no-ops (zero network egress) if ``SENTRY_DSN`` is empty,
    ``MIRA_SENTRY_ENABLED=0``, or ``MIRA_OFFLINE_ONLY=1`` without an injected
    in-memory ``transport``.
    """
    global _sentry_enabled, _initialized_service, _metadata_only_active

    if _sentry_enabled:
        return True

    if not _env_flag("MIRA_SENTRY_ENABLED", default=True):
        logger.info("Sentry disabled via MIRA_SENTRY_ENABLED=0 (no-op)")
        return False

    offline_only = os.getenv("MIRA_OFFLINE_ONLY", "0").strip().lower() in ("1", "true", "yes", "on")
    if offline_only and transport is None:
        logger.info("Sentry disabled under MIRA_OFFLINE_ONLY=1 (zero egress)")
        return False

    eff_dsn = (dsn if dsn is not None else os.getenv("SENTRY_DSN", "")).strip()
    if not eff_dsn:
        logger.info("SENTRY_DSN not set — Sentry Agent Tracing disabled (no-op)")
        return False

    try:
        import sentry_sdk
    except ImportError:
        logger.info("sentry-sdk not installed — Sentry Agent Tracing disabled (no-op)")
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
            # Fail closed: drop the error event rather than risking unredacted egress.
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
            # Fail closed: sentry-sdk 3.x ignores None and reverts to the unfiltered span
            # if before_send_span raises; returning a fresh stripped skeleton guarantees zero leaks.
            return _redacted_span_skeleton()

    def _before_breadcrumb(crumb: dict[str, Any], _hint: dict[str, Any]) -> dict[str, Any] | None:
        try:
            if eff_metadata_only:
                return None
            return scrub_value(crumb)
        except Exception:
            return None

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
            def __init__(self, options: dict[str, Any]) -> None:
                super().__init__(options)
                self._envelope_observer: Callable[[bytes], None] | None = None

            def capture_envelope(self, envelope: Any) -> None:
                try:
                    _sanitize_envelope_headers(envelope)
                    res = super().capture_envelope(envelope)
                    if res is False:
                        return
                    if self._envelope_observer is not None:
                        self._envelope_observer(envelope.serialize())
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
    if eff_release:
        init_kwargs["release"] = eff_release

    try:
        sentry_sdk.init(**init_kwargs)
        sentry_sdk.set_tag("mira.service", service_name)
        _sentry_enabled = True
        _initialized_service = service_name
        _metadata_only_active = eff_metadata_only
        logger.info(
            "Sentry Agent Tracing initialized (service=%s env=%s sample_rate=%.2f metadata_only=%s)",
            service_name,
            eff_env,
            eff_rate,
            eff_metadata_only,
        )
        return True
    except Exception as exc:
        logger.warning("Sentry init failed (non-fatal): %s", exc)
        _sentry_enabled = False
        return False


def set_conversation_context(
    conversation_id: str | None = None,
    *,
    user_id: str | None = None,
    tags: Mapping[str, Any] | None = None,
) -> None:
    """Bind Sentry Conversations ID, pseudonymous user ID, and industrial tags to scope."""
    if not _sentry_enabled:
        return
    try:
        import sentry_sdk
        import sentry_sdk.ai

        if conversation_id and conversation_id.strip():
            cid = (
                pseudonymize_identifier(conversation_id.strip(), prefix="conv")
                if _metadata_only_active
                else scrub_text(conversation_id.strip())
            )
            sentry_sdk.ai.set_conversation_id(cid)
        if user_id and user_id.strip():
            uid = (
                pseudonymize_identifier(user_id.strip(), prefix="usr")
                if _metadata_only_active
                else scrub_text(user_id.strip())
            )
            sentry_sdk.set_user({"id": uid})
        if tags:
            for key, value in tags.items():
                if value is None:
                    continue
                tag_key = key if key.startswith("mira.") else f"mira.{key}"
                serialized = _serialize_attr_value(value, key=tag_key)
                if serialized is not None:
                    sentry_sdk.set_tag(tag_key, str(serialized))
    except Exception as exc:
        logger.debug("set_conversation_context failed (non-fatal): %s", exc)


class _BaseSpanHandle:
    """Safe wrapper over a Sentry Span that no-ops when Sentry is disabled."""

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
            logger.debug("span.set_attribute(%s) failed (non-fatal): %s", key, exc)

    def set_status(self, status: str) -> None:
        if self._span is None:
            return
        try:
            self._span.status = status
        except Exception as exc:
            logger.debug("span.set_status(%s) failed (non-fatal): %s", status, exc)

    def record_error(self, exc: BaseException) -> None:
        if self._span is None:
            return
        try:
            self._span.status = "error"
            self._span.set_attribute("error.type", type(exc).__name__)
            self._span.set_attribute("error.message", _clamp_str(scrub_text(str(exc)), 512))
        except Exception as err:
            logger.debug("span.record_error failed (non-fatal): %s", err)


class AgentSpanHandle(_BaseSpanHandle):
    """Handle yielded by ``agent_span()``."""

    def set_output(self, text: str) -> None:
        if not text:
            return
        self.set_attribute(
            "gen_ai.output.messages",
            _format_gen_ai_messages([{"role": "assistant", "content": text}]),
        )


class ToolSpanHandle(_BaseSpanHandle):
    """Handle yielded by ``tool_span()``."""

    def record_output(self, output: Any) -> None:
        self.set_attribute("gen_ai.tool.output", output)

    def record_degraded(self, reason: str) -> None:
        self.set_attribute("mira.tool.status", "degraded")
        self.set_attribute("mira.tool.degraded_reason", reason)


class LLMSpanHandle(_BaseSpanHandle):
    """Handle yielded by ``llm_span()``."""

    def record_usage(
        self,
        *,
        input_tokens: int | None = None,
        output_tokens: int | None = None,
        total_tokens: int | None = None,
        reasoning_output_tokens: int | None = None,
        cache_read_input_tokens: int | None = None,
        cache_creation_input_tokens: int | None = None,
    ) -> None:
        if input_tokens is not None:
            self.set_attribute("gen_ai.usage.input_tokens", int(input_tokens))
        if output_tokens is not None:
            self.set_attribute("gen_ai.usage.output_tokens", int(output_tokens))
        eff_total = (
            total_tokens
            if total_tokens is not None
            else (
                int(input_tokens) + int(output_tokens)
                if input_tokens is not None and output_tokens is not None
                else None
            )
        )
        if eff_total is not None:
            self.set_attribute("gen_ai.usage.total_tokens", int(eff_total))
        if reasoning_output_tokens is not None:
            self.set_attribute("gen_ai.usage.reasoning.output_tokens", int(reasoning_output_tokens))
        if cache_read_input_tokens is not None:
            self.set_attribute("gen_ai.usage.cache_read.input_tokens", int(cache_read_input_tokens))
        if cache_creation_input_tokens is not None:
            self.set_attribute(
                "gen_ai.usage.cache_creation.input_tokens", int(cache_creation_input_tokens)
            )

    def record_response(
        self,
        *,
        text: str | None = None,
        response_model: str | None = None,
        response_id: str | None = None,
        finish_reason: str | None = None,
        reasoning_text: str | None = None,
        time_to_first_chunk: float | None = None,
    ) -> None:
        if response_model:
            self.set_attribute("gen_ai.response.model", response_model)
        if response_id:
            self.set_attribute("gen_ai.response.id", response_id)
        if finish_reason:
            self.set_attribute(
                "gen_ai.response.finish_reasons",
                json.dumps([finish_reason], separators=(",", ":")),
            )
        if time_to_first_chunk is not None:
            self.set_attribute("gen_ai.response.time_to_first_chunk", float(time_to_first_chunk))
        parts: list[dict[str, str]] = []
        if reasoning_text:
            parts.append({"type": "reasoning", "content": scrub_text(reasoning_text)})
        if text is not None:
            parts.append({"type": "text", "content": scrub_text(text)})
        if parts:
            self.set_attribute(
                "gen_ai.output.messages",
                _clamp_str(
                    json.dumps(
                        [{"role": "assistant", "parts": parts}],
                        ensure_ascii=False,
                        separators=(",", ":"),
                    )
                ),
            )


def _prepare_initial_attrs(
    base: dict[str, Any], extra: Mapping[str, Any] | None
) -> dict[str, str | int | float | bool]:
    merged: dict[str, str | int | float | bool] = {}
    for src in (base, extra or {}):
        for key, value in src.items():
            serialized = _serialize_attr_value(value, key=str(key))
            if serialized is not None:
                merged[str(key)] = serialized
    return merged


@contextmanager
def agent_span(
    agent_name: str,
    *,
    conversation_id: str | None = None,
    model: str | None = None,
    attributes: Mapping[str, Any] | None = None,
) -> Iterator[AgentSpanHandle]:
    """Wrap an agent invocation in a Sentry ``gen_ai.invoke_agent`` span."""
    if not _sentry_enabled:
        yield AgentSpanHandle(None)
        return

    import sentry_sdk
    import sentry_sdk.ai

    if conversation_id and conversation_id.strip():
        eff_conv_id = (
            pseudonymize_identifier(conversation_id.strip(), prefix="conv")
            if _metadata_only_active
            else scrub_text(conversation_id.strip())
        )
        sentry_sdk.ai.set_conversation_id(eff_conv_id)
    else:
        eff_conv_id = None

    base_attrs: dict[str, Any] = {
        "sentry.op": "gen_ai.invoke_agent",
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": agent_name,
    }
    if model:
        base_attrs["gen_ai.request.model"] = model
    if eff_conv_id:
        base_attrs["gen_ai.conversation.id"] = eff_conv_id

    with sentry_sdk.start_span(
        name=f"invoke_agent {agent_name}",
        attributes=_prepare_initial_attrs(base_attrs, attributes),
    ) as span:
        handle = AgentSpanHandle(span)
        try:
            yield handle
        except BaseException as exc:
            handle.record_error(exc)
            raise


@contextmanager
def tool_span(
    tool_name: str,
    *,
    agent_name: str | None = None,
    tool_input: Any = None,
    description: str | None = None,
    attributes: Mapping[str, Any] | None = None,
) -> Iterator[ToolSpanHandle]:
    """Wrap a tool execution in a Sentry ``gen_ai.execute_tool`` span."""
    if not _sentry_enabled:
        yield ToolSpanHandle(None)
        return

    import sentry_sdk

    base_attrs: dict[str, Any] = {
        "sentry.op": "gen_ai.execute_tool",
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": tool_name,
    }
    if agent_name:
        base_attrs["gen_ai.agent.name"] = agent_name
    if description:
        base_attrs["gen_ai.tool.description"] = description
    if tool_input is not None:
        base_attrs["gen_ai.tool.input"] = tool_input

    with sentry_sdk.start_span(
        name=f"execute_tool {tool_name}",
        attributes=_prepare_initial_attrs(base_attrs, attributes),
    ) as span:
        handle = ToolSpanHandle(span)
        try:
            yield handle
        except BaseException as exc:
            handle.record_error(exc)
            raise


@contextmanager
def llm_span(
    model: str,
    *,
    provider: str,
    agent_name: str | None = None,
    system_instructions: str | None = None,
    input_messages: Sequence[Mapping[str, Any]] | None = None,
    max_tokens: int | None = None,
    streaming: bool | None = None,
    attributes: Mapping[str, Any] | None = None,
) -> Iterator[LLMSpanHandle]:
    """Wrap an LLM completion call in a Sentry ``gen_ai.chat`` span."""
    if not _sentry_enabled:
        yield LLMSpanHandle(None)
        return

    import sentry_sdk

    base_attrs: dict[str, Any] = {
        "sentry.op": "gen_ai.chat",
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": provider,
        "gen_ai.request.model": model,
    }
    if agent_name:
        base_attrs["gen_ai.agent.name"] = agent_name
    if system_instructions:
        base_attrs["gen_ai.system_instructions"] = system_instructions
    if input_messages:
        base_attrs["gen_ai.input.messages"] = _format_gen_ai_messages(input_messages)
    if max_tokens is not None:
        base_attrs["gen_ai.request.max_tokens"] = int(max_tokens)
    if streaming is not None:
        base_attrs["gen_ai.response.streaming"] = bool(streaming)

    with sentry_sdk.start_span(
        name=f"chat {model}",
        attributes=_prepare_initial_attrs(base_attrs, attributes),
    ) as span:
        handle = LLMSpanHandle(span)
        try:
            yield handle
        except BaseException as exc:
            handle.record_error(exc)
            raise


def capture_agent_error(
    exc: BaseException,
    *,
    tags: Mapping[str, Any] | None = None,
    extras: Mapping[str, Any] | None = None,
) -> str | None:
    """Capture an exception to Sentry with scrubbed tags and extras (no-op if disabled)."""
    if not _sentry_enabled:
        return None
    try:
        import sentry_sdk

        with sentry_sdk.new_scope() as scope:
            if tags:
                for key, value in tags.items():
                    if value is None:
                        continue
                    tag_key = key if key.startswith("mira.") else f"mira.{key}"
                    serialized = _serialize_attr_value(value, key=tag_key)
                    if serialized is not None:
                        scope.set_tag(tag_key, str(serialized))
            if extras:
                for key, value in extras.items():
                    scope.set_extra(str(key), scrub_value(value, key=str(key)))
            return sentry_sdk.capture_exception(exc)
    except Exception as err:
        logger.debug("capture_agent_error failed (non-fatal): %s", err)
        return None


def get_trace_headers(target_url: str | None = None) -> dict[str, str]:
    """Return ``sentry-trace`` and ``baggage`` headers ONLY for trusted propagation origins.

    Fails closed (returns ``{}``) when ``target_url`` is omitted/empty, fails
    :func:`is_trusted_trace_url`, or is rejected by Sentry SDK's own
    ``should_propagate_trace`` check.
    """
    if not _sentry_enabled or not target_url or not is_trusted_trace_url(target_url):
        return {}
    try:
        import sentry_sdk
        from sentry_sdk.tracing_utils import should_propagate_trace

        client = sentry_sdk.get_client()
        if client is not None and not should_propagate_trace(client, target_url):
            return {}

        headers: dict[str, str] = {}
        traceparent = sentry_sdk.get_traceparent()
        if traceparent:
            headers["sentry-trace"] = traceparent
        baggage = sentry_sdk.get_baggage()
        if baggage:
            headers["baggage"] = baggage
        return headers
    except Exception as exc:
        logger.debug("get_trace_headers failed (non-fatal): %s", exc)
        return {}


def continue_trace(headers: Mapping[str, str]) -> None:
    """Continue an incoming distributed Sentry trace from HTTP headers."""
    if not _sentry_enabled or not headers:
        return
    try:
        import sentry_sdk

        sentry_sdk.continue_trace(dict(headers))
    except Exception as exc:
        logger.debug("continue_trace failed (non-fatal): %s", exc)


@contextmanager
def isolated_trace_scope(headers: Mapping[str, str] | None = None) -> Iterator[None]:
    """Run a request inside an isolated Sentry scope with optional trace continuation.

    Prevents sequential requests handled by the same worker from inheriting a
    prior request's ``trace_id``, ``parent_span_id``, or scope tags/context.
    """
    if not _sentry_enabled:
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
            logger.debug("isolated_trace_scope continue_trace failed (non-fatal): %s", exc)
        yield


def flush_sentry(timeout: float = 2.0) -> None:
    """Flush buffered Sentry spans/events safely (no-op when disabled)."""
    if not _sentry_enabled:
        return
    try:
        import sentry_sdk

        sentry_sdk.flush(timeout=timeout)
    except Exception as exc:
        logger.debug("flush_sentry failed (non-fatal): %s", exc)
