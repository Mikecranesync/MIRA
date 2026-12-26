"""MIRA Inference Router — Multi-provider LLM cascade.

Cascade order: OpenAI → OpenRouter → Groq → Cerebras → Together → (caller falls back
to Open WebUI).

Each provider is tried in sequence. On any failure (rate limit, billing,
timeout, service error), the next provider is attempted. The caller
(rag_worker._call_llm) treats an empty-string return as "all cloud
providers failed" and falls through to the local Open WebUI/Ollama path.

Provider enablement is key-based: if OPENAI_API_KEY is set, OpenAI leads the
cascade; same for OPENROUTER_API_KEY, GROQ_API_KEY, CEREBRAS_API_KEY and
TOGETHERAI_API_KEY. Order is fixed. OpenAI's gpt-5 family speaks a slightly different dialect
(`max_completion_tokens`, no `temperature`, `reasoning_effort`) — see
`_Provider.request_style` / `_request_payload()`.

INFERENCE_BACKEND controls the master switch:
  "cloud" → run the cascade (default when any cloud key is set)
  "local" → skip cascade entirely, go straight to Open WebUI

Uses httpx directly — no provider SDKs.
"""

from __future__ import annotations

import asyncio
import contextvars
import json
import logging
import os
import re
import sqlite3
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import unquote

import httpx
import yaml

try:
    from ..sentry_agent_tracing import llm_span
except ImportError:
    from sentry_agent_tracing import llm_span
from .run_budget import (
    BudgetExceeded,
    BudgetReservation,
    UnverifiedVisionModel,
    billable_tokens,
    bound_input_tokens,
    get_openai_run_budget,
)

logger = logging.getLogger("mira-gsd")

# Per-task cascade telemetry metadata passed from complete() to _call_openai_compat()
# without changing _call_openai_compat()'s public signature (preserves test monkeypatches).
_CASCADE_META: contextvars.ContextVar[dict[str, Any] | None] = contextvars.ContextVar(
    "mira_inference_cascade_meta", default=None
)

# Providers billed per token. Their LLM_USAGE line must never read as free
# (est_cost=$0.00000) — see InferenceRouter.log_usage. Groq / Cerebras /
# Together are free-tier and stay out of this set.
_METERED_PROVIDERS = frozenset({"openai", "openrouter"})

# OpenRouter backup tier (owner decision 2026-10-14). Non-reasoning Llama 3.3
# 70B for text (gpt-oss burns small caps on hidden reasoning) and Qwen3-VL for
# images, so photo turns have a live provider besides OpenAI.
_OPENROUTER_TEXT_MODEL = "meta-llama/llama-3.3-70b-instruct"
_OPENROUTER_VISION_MODEL = "qwen/qwen3-vl-30b-a3b-instruct"
# Sent on every OpenRouter request: route only to hosts that neither train on
# nor retain prompts. Verified live 2026-10-14 — both default models have such
# hosts (AkashML / DeepInfra answered with this block set).
_OPENROUTER_ROUTING = {"data_collection": "deny", "zdr": True}


def _openrouter_model_refused(model: str) -> bool:
    """True for a model OpenRouter could serve as Claude.

    Anthropic is banned from this cascade (PR #610). OpenRouter serves it as
    ``anthropic/...``, through ``~anthropic/...-latest`` aliases, and through its
    ``openrouter/...`` auto-routers, which pick a model per request. A preset
    reference (``@preset/x``, alone or as ``model@preset/x``) is refused too: the
    preset chooses its models remotely and can be switched to Claude without any
    change here (Codex r1 F1 on #4436).
    """
    m = model.strip().lower()
    return "anthropic" in m or "claude" in m or m.startswith("openrouter/") or "@" in m


_PROMPT_PATH = Path(__file__).parent.parent.parent / "prompts" / "diagnose" / "active.yaml"
_PROMPT_CACHE_TTL = float(os.getenv("MIRA_PROMPT_CACHE_TTL", "60"))
_prompt_cache: tuple[str, float] | None = None  # (content, monotonic_time)

# PII sanitization patterns
_IPV4_RE = re.compile(
    r"\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b"
)
_MAC_RE = re.compile(r"\b(?:[0-9A-Fa-f]{2}[:\-]){5}[0-9A-Fa-f]{2}\b")
# Serial numbers. The keyword alternation deliberately includes the bare prefix
# SER, which means it also matches the "ser" in "service", "series", "serious".
# That is harmless ONLY because the value branch below refuses to match what
# follows such a word — see #3305, where the previous pattern paired that prefix
# with `[:\s#]*` (zero separators allowed) and `[A-Z0-9\-]{4,20}` (no digit
# required), so "services" parsed as SER + "vices" and every occurrence of the
# word "service" reached the provider as "[SN]". Because sanitize is default-on
# for every cascade call, that degraded real technician turns, not just logs:
# "Check the service manual for the PowerFlex 525" arrived as "Check the [SN]
# manual for the PowerFlex 525".
#
# Two mutually exclusive value branches, and the split is the fix:
#   A. a real separator that is NOT a period (`[:\s#-]+`) — the token then needs
#      no digit, so a digit-less "serial number ABCDEFGH" still redacts;
#   B. a period, or no separator at all — the token MUST then contain a digit.
#
# The hyphen belongs in the separator class, not only in the token class: Gate 7
# round 1 on this change caught that omitting it silently regressed
# "SERIAL-ABCD" (digit-less, hyphen-separated), which the pre-#3305 pattern DID
# redact.
#
# A period after a keyword is ambiguous: "Serial No. 4477-A" is an abbreviation,
# but "Record the serial. PowerFlex525 fault F004" is a SENTENCE BREAK. Two
# earlier revisions of this fix got this wrong in two different ways:
#   1. treating "." as an ordinary separator swallowed the next sentence's first
#      word -> "Record the [SN] 525 fault F004"; caught by the staging gate as a
#      groundedness-1 hard fail on the PowerFlex case.
#   2. allowing "." whenever the next token contained a digit still ate the
#      COMPACT model spelling -> "serial. PowerFlex525" matched; caught by the
#      Codex adversarial lane on PR #3314 (F1).
# The discriminator is not the token, it is the KEYWORD: a period is an
# abbreviation mark only when it follows No./Num./Number (branch 1). A bare
# "serial." is a full stop and gets no period branch at all.
#
# Known, unchanged from before #3305: "Note the serial. ABC12345 was the old
# unit." is left alone. English cannot disambiguate it and the pre-#3305 pattern
# did not redact it either, so this is preserved behaviour, not a new hole.
#
# KNOWN, PRE-EXISTING over-redaction, unchanged by #3305 and deliberately not
# "fixed" here: branch 1 requires no digit, so "Serial number unknown" redacts
# the following word. Narrowing it would mean requiring a digit everywhere,
# which would stop redacting genuinely digit-less serials — for a PII control,
# leaking is the worse failure. Pinned by a test so the trade-off is a decision
# rather than a surprise.
#
# Negative controls live in mira-bots/tests/test_serial_redaction.py; a change
# here that does not keep every MUST_REDACT case redacted is not a fix.
_SERIAL_RE = re.compile(
    r"\b(?:"
    # (1) keyword WITH an abbreviation word (No./Num./Number) — only then may a
    #     period follow, because that period is an abbreviation mark
    r"(?:S/?N|SER(?:IAL)?)\s*(?:NO|NUM|NUMBER)\.?[:\s#-]*(?=[A-Z0-9\-]*[0-9])[A-Z0-9\-]{4,20}"
    r"|"
    # (2) keyword + a real separator that is NOT a period — digit optional
    r"(?:S/?N|SER(?:IAL)?)\s*(?:NO|NUM|NUMBER)?[:\s#-]+[A-Z0-9\-]{4,20}"
    r"|"
    # (3) keyword + NO separator at all — digit required, and the keyword must be
    #     the FULL form. Accepting the bare "SER" prefix here matched every
    #     ser-word containing a digit: "service-2", "series500", "server2".
    r"(?:S/?N|SERIAL)(?=[A-Z0-9\-]*[0-9])[A-Z0-9\-]{4,20}"
    r")\b",
    re.IGNORECASE,
)

# Warn when any LLM call exceeds this threshold — indicates context bloat
_LATENCY_WARN_MS = int(os.getenv("MIRA_LATENCY_WARN_MS", "15000"))

# Reasoning-model handling. Models like Kimi-K2.6 and LFM2.5 emit chain-of-
# thought in <think> blocks (or a separate reasoning_content field) and can
# burn the ENTIRE max_tokens budget thinking — returning HTTP 200 with empty
# visible content (Tower OP round 4, 2026-07-19: 20/22 such calls at the 1024
# and 2000 caps). The cascade treated that as EMPTY_RESPONSE and fell through
# to the deterministic fallback, so a capable model produced 0 usable replies.
_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)


def _strip_reasoning(text: str) -> str:
    """Return the visible (non-reasoning) part of a model reply.

    Closed <think>...</think> blocks are removed. An unterminated <think>
    (the cap-hit-mid-reasoning signature) has no visible answer after it, so
    everything from the marker on is dropped.
    """
    if not text:
        return ""
    out = _THINK_RE.sub("", text)
    lower = out.lower()
    if "<think>" in lower:
        out = out[: lower.index("<think>")]
    return out.strip()


def _reasoning_retry_max_tokens() -> int:
    """Token cap for the single reasoning-burn retry (0 disables the retry).

    Or-form parse: docker compose ``${LLM_REASONING_RETRY_MAX_TOKENS:-}`` maps
    an unset var to an EMPTY STRING in-container, which must fall back to the
    default instead of crashing int().
    """
    return int(os.getenv("LLM_REASONING_RETRY_MAX_TOKENS") or "8192")


def get_system_prompt() -> str:
    """Load system prompt from prompts/diagnose/active.yaml with a 60s TTL cache.

    Zero-downtime rollout: MIRA_PROMPT_CACHE_TTL=0 forces reload every call.
    """
    global _prompt_cache
    now = time.monotonic()
    if _prompt_cache is not None and (now - _prompt_cache[1]) < _PROMPT_CACHE_TTL:
        return _prompt_cache[0]
    try:
        with open(_PROMPT_PATH) as f:
            data = yaml.safe_load(f)
        prompt = data.get("system_prompt", "")
    except FileNotFoundError:
        logger.warning("active.yaml not found at %s — using empty system prompt", _PROMPT_PATH)
        prompt = ""
    except Exception as e:
        logger.error("Failed to load active.yaml: %s", e)
        prompt = _prompt_cache[0] if _prompt_cache else ""
    _prompt_cache = (prompt, now)
    return prompt


def _is_quota_exhausted_429(response: httpx.Response) -> bool:
    """Return True when an HTTP 429 indicates permanent quota/credit exhaustion.

    Unlike transient rate limits (RPM/TPM bursts), an account with
    ``credit_balance_exhausted`` or ``insufficient_quota`` will never recover
    after a 5-second sleep — sleeping and retrying just adds 5–10s of dead wait
    per turn and emits a doomed duplicate ``gen_ai.chat`` span.
    """
    if getattr(response, "status_code", None) != 429:
        return False
    try:
        body_json = response.json()
    except Exception:
        body_json = None
    if isinstance(body_json, dict):
        err = body_json.get("error")
        if isinstance(err, dict):
            err_type = str(err.get("type") or "").strip().lower()
            err_code = str(err.get("code") or "").strip().lower()
            if err_type == "insufficient_quota" or err_code in (
                "credit_balance_exhausted",
                "insufficient_quota",
            ):
                return True
    raw_text = str(getattr(response, "text", "") or "").lower()
    return "credit_balance_exhausted" in raw_text or "insufficient_quota" in raw_text


def _classify_http_error(status_code: int) -> str:
    if status_code == 429:
        return "rate_limit"
    if status_code in (401, 403):
        return "auth"
    if status_code == 400:
        return "billing"
    if status_code in (500, 502, 503, 529):
        return "service"
    return "unknown"


def _parse_retry_after(response: httpx.Response) -> float:
    header = response.headers.get("retry-after", "")
    try:
        return min(float(header), 30.0) if header else 5.0
    except ValueError:
        return 5.0


def _json_parseable(text: str) -> bool:
    """Fenced or bare JSON object/array parses -> structured output, never gibberish."""
    t = text.strip()
    if t.startswith("```"):
        t = t.split("\n", 1)[1] if "\n" in t else t[3:]
        t = t.rstrip()
        if t.endswith("```"):
            t = t[:-3]
    t = t.strip()
    if not t.startswith(("{", "[")):
        return False
    try:
        json.loads(t)
    except (ValueError, TypeError):
        return False
    return True


def _is_gibberish(text: str, threshold: float = 0.3) -> bool:
    """Detect garbled vision model output (multilingual garbage, hallucination loops).

    Valid JSON (fenced or bare) is accepted BEFORE the repetition heuristics:
    JSON is structurally repetitive ('[],' etc.), so the token-repetition rule
    false-positives on terse-but-correct structured replies (e.g. an honest
    empty graph for a blurred page).
    """
    if not text or len(text) < 20:
        return False
    if _json_parseable(text):
        return False
    non_ascii = sum(1 for c in text if ord(c) > 127)
    if non_ascii / len(text) > threshold:
        return True
    words = text.split()
    if len(words) > 10:
        from collections import Counter

        most_common_count = Counter(words).most_common(1)[0][1]
        if most_common_count > len(words) * 0.15:
            return True
    return False


# ---------------------------------------------------------------------------
# Provider definitions
# ---------------------------------------------------------------------------


@dataclass
class _Provider:
    name: str
    api_url: str
    api_key: str
    model: str
    timeout: float = 60.0
    vision_model: str = ""  # If set, use this model for image requests
    # "openai_compat" (Groq/Cerebras/Together): max_tokens + temperature.
    # "openai_reasoning" (OpenAI gpt-5 family): the API rejects `max_tokens`
    # (wants `max_completion_tokens`) and any non-default `temperature`; it
    # takes `reasoning_effort` instead. See _request_payload().
    request_style: str = "openai_compat"
    # Provider-specific fields merged into every compat request body
    # (OpenRouter's data-policy routing block). Empty for everyone else.
    extra_body: dict = field(default_factory=dict)

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    @property
    def cap_key(self) -> str:
        """The request field that carries the output-token cap for this provider."""
        return _cap_key(self)


def _model_for(provider: _Provider, has_image: bool) -> str:
    """The model a request to ``provider`` actually names (vision model for image requests)."""
    return provider.vision_model if (has_image and provider.vision_model) else provider.model


def _cap_key(provider: _Provider) -> str:
    """`max_completion_tokens` for the OpenAI gpt-5 dialect, `max_tokens` otherwise.

    Derived from `request_style` by string compare rather than read as an
    attribute, so a test double that is not a real _Provider still resolves to
    the compat field instead of a stray attribute object.
    """
    return "max_completion_tokens" if provider.request_style == "openai_reasoning" else "max_tokens"


def _request_payload(
    provider: _Provider, model: str, messages: list[dict], max_tokens: int
) -> dict:
    """The chat-completions body for ONE provider, shaped for its API family.

    Pure, so the shape is unit-testable without a network: the OpenAI gpt-5
    family returns HTTP 400 on `max_tokens` and on `temperature` != 1, which
    would otherwise read as a provider outage and fall through the cascade.
    """
    if provider.request_style == "openai_reasoning":
        return {
            "model": model,
            "max_completion_tokens": max_tokens,
            "messages": messages,
            "reasoning_effort": os.getenv("OPENAI_REASONING_EFFORT") or "low",
        }
    return {
        "model": model,
        "max_tokens": max_tokens,
        "messages": messages,
        "temperature": 0.1,
        # isinstance, not truthiness: a MagicMock test double is truthy.
        **(provider.extra_body if isinstance(getattr(provider, "extra_body", None), dict) else {}),
    }


def _build_providers() -> list[_Provider]:
    """Build the ordered provider list from environment variables.

    Cascade order: OpenAI → OpenRouter → Groq → Cerebras → Together.
    OpenAI leads (owner directive 2026-10-11: Groq is billing-restricted and
    Cerebras archived), key-gated like every other member so an unset
    OPENAI_API_KEY leaves the cascade exactly as before. OpenRouter is the
    backup tier (owner decision 2026-10-14), also key-gated. Together AI is the
    last provider (replaced Gemini, which was 403-blocked in Doppler) via
    its OpenAI-compatible serverless endpoint.
    """
    providers: list[_Provider] = []

    openai_key = os.getenv("OPENAI_API_KEY", "")
    if openai_key:
        providers.append(
            _Provider(
                name="openai",
                api_url="https://api.openai.com/v1/chat/completions",
                api_key=openai_key,
                # gpt-5.4-mini: the model the paid review lane already proves
                # against this key, and the cheapest tier that answers well.
                # The `or` form is load-bearing (compose maps ${OPENAI_MODEL:-},
                # which delivers an EMPTY STRING in-container).
                model=os.getenv("OPENAI_MODEL") or "gpt-5.4-mini",
                timeout=float(os.getenv("OPENAI_TIMEOUT") or "60"),
                # Text cascade only by default: vision stays on Together until
                # an operator opts OpenAI in with OPENAI_VISION_MODEL.
                vision_model=os.getenv("OPENAI_VISION_MODEL") or "",
                request_style="openai_reasoning",
            )
        )

    openrouter_key = os.getenv("OPENROUTER_API_KEY", "")
    if openrouter_key:
        # The `or` form is load-bearing: compose maps ${VAR:-} to "" in-container.
        text_model = os.getenv("OPENROUTER_MODEL") or _OPENROUTER_TEXT_MODEL
        vision_model = os.getenv("OPENROUTER_VISION_MODEL") or _OPENROUTER_VISION_MODEL
        refused = [m for m in (text_model, vision_model) if _openrouter_model_refused(m)]
        if refused:
            # Fail closed: a misconfigured model drops the backup tier rather
            # than letting it answer as Claude.
            logger.error("OPENROUTER_MODEL_REFUSED models=%s — provider left out", refused)
        else:
            providers.append(
                _Provider(
                    name="openrouter",
                    api_url="https://openrouter.ai/api/v1/chat/completions",
                    api_key=openrouter_key,
                    model=text_model,
                    timeout=float(os.getenv("OPENROUTER_TIMEOUT") or "60"),
                    vision_model=vision_model,
                    extra_body={"provider": dict(_OPENROUTER_ROUTING)},
                )
            )

    groq_key = os.getenv("GROQ_API_KEY", "")
    if groq_key:
        providers.append(
            _Provider(
                name="groq",
                api_url="https://api.groq.com/openai/v1/chat/completions",
                api_key=groq_key,
                model=os.getenv("GROQ_MODEL", "openai/gpt-oss-120b"),
                timeout=30.0,
                # Groq removed ALL vision-capable models on 2026-07-18 (llama-4
                # scout/maverick delisted; /v1/models lists nothing multimodal),
                # so the default is empty — image requests skip Groq instead of
                # burning a guaranteed 404 + latency on every photo turn. The
                # env knob stays so ops can re-enable without a deploy if Groq
                # ever re-adds a vision model.
                vision_model=os.getenv("GROQ_VISION_MODEL") or "",
            )
        )

    cerebras_key = os.getenv("CEREBRAS_API_KEY", "")
    if cerebras_key:
        providers.append(
            _Provider(
                name="cerebras",
                api_url="https://api.cerebras.ai/v1/chat/completions",
                api_key=cerebras_key,
                model=os.getenv("CEREBRAS_MODEL", "gpt-oss-120b"),
                timeout=30.0,
            )
        )

    together_key = os.getenv("TOGETHERAI_API_KEY", "")
    if together_key:
        providers.append(
            _Provider(
                name="together",
                api_url="https://api.together.xyz/v1/chat/completions",
                api_key=together_key,
                model=os.getenv("TOGETHERAI_MODEL", "meta-llama/Llama-3.3-70B-Instruct-Turbo"),
                # Together is the LAST text-cascade provider AND the ONLY vision
                # provider (no fallback exists for vision). The 2026-07-19 bench
                # measured successful theory calls at 13.9-28.6s, with 2/10 runs
                # crossing the old hardcoded 30s and losing an already-computed
                # answer to "together timeout after 30s" — the #2804 2000-token
                # theory budget + #2805 evidence-contract prompt ate the old
                # margin. Raised to 90s. The `or` form is MANDATORY: compose maps
                # ${TOGETHERAI_TIMEOUT:-}, which delivers an EMPTY STRING
                # in-container; a bare float(os.getenv(...)) on "" raises and
                # crash-loops the bot at import (same trap as
                # TOGETHERAI_VISION_MODEL below — this has bitten the repo twice).
                timeout=float(os.getenv("TOGETHERAI_TIMEOUT") or "90"),
                # MiniMaxAI/MiniMax-M3 is the only vision-capable model this
                # account can still reach serverless (re-verified live
                # 2026-08-25 after google/gemma-3n-E4B-it went dedicated-only —
                # 400 model_not_available — and every Qwen-VL / Llama-4 /
                # GLM-4.5V / MiniMax-M2.7 id rejected the same way; catalog
                # pricing does NOT imply serverless access).
                # Same free-credits basis as the default text model above. The
                # `or` form is load-bearing: compose maps
                # ${TOGETHERAI_VISION_MODEL:-}, which delivers an EMPTY STRING
                # in-container; a plain getenv default would leave vision dead.
                vision_model=os.getenv("TOGETHERAI_VISION_MODEL") or "MiniMaxAI/MiniMax-M3",
            )
        )

    return providers


class EncodedSessionId(str):
    """A ``tenant_platform_rest`` session id whose tenant and platform are %-escaped.

    Built only by ``conversation_router.accounting_session_id``. The TYPE is the
    marker: `InferenceRouter.write_api_usage` decodes the parts of these ids and
    of nothing else. A plain ``str`` is a legacy raw id from another caller and
    is split exactly as before, never decoded, so a tenant whose name literally
    contains ``%5F`` keeps it (Codex r4 F5 on #4391). The marker lives on the
    object: ``str()``, ``.strip()``, slicing or an f-string return a plain
    ``str`` and drop it, so hand the builder's result through unchanged.
    """

    __slots__ = ()


class InferenceRouter:
    """Multi-provider LLM cascade with automatic failover.

    Enabled when INFERENCE_BACKEND is "cloud" and at least one provider API
    key is set. Tries providers in order: Groq → Cerebras → Together. Returns
    ("", {}) only when ALL providers fail — caller then falls through to
    Open WebUI.
    """

    # Soft hourly call limits per provider — log warning at 80%
    _PROVIDER_HOURLY_LIMITS: dict[str, int] = {
        "groq": 1800,  # 30 RPM × 60 min
        "cerebras": 1800,
        "together": 600,  # ~10 RPM × 60 min (free-tier guidance)
    }

    def __init__(self):
        self.backend = os.getenv("INFERENCE_BACKEND", "local")
        self.providers = _build_providers()
        self.enabled = self.backend == "cloud" and len(self.providers) > 0
        # {provider_name: [monotonic_timestamps_of_calls]}
        self._provider_call_windows: dict[str, list[float]] = {}
        # {session_id: "provider/model"} — last model that answered each session.
        # Keyed by session_id (NOT a shared scalar) so concurrent tenants don't
        # clobber each other's attribution (#1704). Bounded to the most recent
        # sessions. Read by the engine's trace site via last_model_for().
        self._last_model_by_session: dict[str, str] = {}

        if self.enabled:
            names = [p.name for p in self.providers]
            vision = [f"{p.name}:{p.vision_model}" for p in self.providers if p.vision_model]
            logger.info("InferenceRouter enabled — cascade: %s", " → ".join(names))
            if vision:
                logger.info("InferenceRouter vision: %s", ", ".join(vision))
        else:
            logger.info(
                "InferenceRouter disabled — INFERENCE_BACKEND=%s, providers=%d",
                self.backend,
                len(self.providers),
            )

    def _track_provider_call(self, provider_name: str) -> None:
        """Record a call to provider_name and warn when approaching hourly limit."""
        now = time.monotonic()
        window = [
            ts for ts in self._provider_call_windows.get(provider_name, []) if now - ts < 3600
        ]
        window.append(now)
        self._provider_call_windows[provider_name] = window

        hourly_limit = self._PROVIDER_HOURLY_LIMITS.get(provider_name, 0)
        if hourly_limit and len(window) >= int(hourly_limit * 0.8):
            logger.warning(
                "PROVIDER_BUDGET_WARNING provider=%s calls_1h=%d limit=%d (%.0f%%)",
                provider_name,
                len(window),
                hourly_limit,
                100 * len(window) / hourly_limit,
            )

    _MODEL_CACHE_MAX = 512

    def _record_session_model(self, session_id: str | None, model: str | None) -> None:
        """Cache the model that answered ``session_id`` (bounded, last-writer-wins).

        Keyed by session so the engine can attribute a turn's model #1704-safely.
        No-op when session_id or model is missing. Evicts oldest when over cap.
        """
        if not session_id or not model:
            return
        cache = self._last_model_by_session
        cache[session_id] = model
        if len(cache) > self._MODEL_CACHE_MAX:
            # Drop the oldest insertion (dicts preserve insertion order).
            for old in list(cache.keys())[: len(cache) - self._MODEL_CACHE_MAX]:
                cache.pop(old, None)

    def last_model_for(self, session_id: str | None) -> str | None:
        """Return the last model ("provider/model") that answered ``session_id``.

        ``None`` when unknown (e.g. the answering call passed no session_id, or
        the turn fell back to Open WebUI). Used by the engine's trace site.
        """
        if not session_id:
            return None
        return self._last_model_by_session.get(session_id)

    @staticmethod
    def sanitize_text(text: str) -> str:
        """Strip IPs, MACs, serial numbers from a single string.

        Shares the same regex set as sanitize_context() so the conversation
        logger and any other plain-string call sites stay aligned with what
        the cascade sees. Returns the input unchanged if it's not a string.
        """
        if not isinstance(text, str):
            return text
        text = _IPV4_RE.sub("[IP]", text)
        text = _MAC_RE.sub("[MAC]", text)
        text = _SERIAL_RE.sub("[SN]", text)
        return text

    @staticmethod
    def sanitize_context(messages: list[dict]) -> list[dict]:
        """Strip IPs, MACs, serial numbers from message content before sending."""
        sanitized = []
        for msg in messages:
            content = msg.get("content", "")
            if isinstance(content, str):
                content = _IPV4_RE.sub("[IP]", content)
                content = _MAC_RE.sub("[MAC]", content)
                content = _SERIAL_RE.sub("[SN]", content)
                sanitized.append({**msg, "content": content})
            elif isinstance(content, list):
                new_blocks = []
                for block in content:
                    if block.get("type") == "text":
                        text = block["text"]
                        text = _IPV4_RE.sub("[IP]", text)
                        text = _MAC_RE.sub("[MAC]", text)
                        text = _SERIAL_RE.sub("[SN]", text)
                        new_blocks.append({**block, "text": text})
                    else:
                        new_blocks.append(block)
                sanitized.append({**msg, "content": new_blocks})
            else:
                sanitized.append(msg)
        return sanitized

    async def complete(
        self,
        messages: list[dict],
        max_tokens: int = 1024,
        session_id: str = "unknown_unknown_unknown",
        sanitize: bool = True,
        reasoning_retry: bool = True,
    ) -> tuple[str, dict]:
        """Try each provider in cascade order. Return first successful response.

        Messages are PII-sanitized by default (IPv4, MAC, serial numbers stripped).
        Pass `sanitize=False` only for offline evals that need to verify the
        sanitizer itself or test PII-detection paths.

        `reasoning_retry=False` makes `max_tokens` a HARD per-attempt cap: the
        one reasoning-burn retry with `LLM_REASONING_RETRY_MAX_TOKENS` headroom
        is skipped. Bounded callers (the intent classifier's 300 tokens) use it
        so a burn costs one capped attempt, not an unguarded 8,192-token one
        (Codex r1 on #4359).

        Returns (content_str, usage_dict) on success.
        Returns ("", {}) when all providers fail.
        """
        if not self.enabled:
            return "", {}

        if sanitize:
            messages = self.sanitize_context(messages)

        has_image = _has_image(messages)
        last_error: dict = {}
        cascade_attempt = 0
        fallback_from: str | None = None

        for provider in self.providers:
            # For image requests, skip providers that lack a vision model
            if has_image and not provider.vision_model:
                continue

            cascade_attempt += 1

            # Per-run OpenAI spend hard stop (owner directive 2026-10-11): the
            # only metered provider is refused BEFORE the request once this
            # window's cap would be crossed; the cascade falls through exactly
            # as it does for a provider that is down. The worst case is HELD
            # for the life of the request (Gate 7 on #4355): one process serves
            # many turns at once, and a plain precheck let every one of them
            # pass against the same balance. Sized by an upper bound, settled
            # at actual usage inside `_call_openai_compat`.
            reservation: BudgetReservation | None = None
            if provider.name == "openai":
                try:
                    reservation = get_openai_run_budget().reserve(
                        bound_input_tokens(messages, model=_model_for(provider, has_image)),
                        max_tokens,
                    )
                except UnverifiedVisionModel as exc:
                    # No verified worst case for this model's images: refuse
                    # rather than guess; the free vision provider takes it.
                    logger.warning("OPENAI_VISION_MODEL_UNVERIFIED %s — skipping openai", exc)
                    last_error = {"provider": "openai", "error": "vision_model_unverified"}
                    fallback_from = "openai:vision_model_unverified"
                    continue
                except BudgetExceeded as exc:
                    logger.warning("OPENAI_BUDGET_EXHAUSTED %s — skipping openai", exc)
                    last_error = {"provider": "openai", "error": "budget_exhausted"}
                    fallback_from = "openai:budget_exhausted"
                    continue

            meta_token = _CASCADE_META.set(
                {
                    "cascade_attempt": cascade_attempt,
                    "fallback_from": fallback_from,
                }
            )
            try:
                content, usage = await self._call_openai_compat(
                    provider,
                    messages,
                    max_tokens,
                    session_id,
                    has_image,
                    reasoning_retry=reasoning_retry,
                    reservation=reservation,
                )
                if content:
                    if has_image and _is_gibberish(content):
                        logger.warning(
                            "VISION_GIBBERISH provider=%s len=%d — trying next",
                            provider.name,
                            len(content),
                        )
                        last_error = usage
                        fallback_from = f"{provider.name}:vision_gibberish"
                        continue
                    self._track_provider_call(provider.name)
                    self._record_session_model(session_id, usage.get("model"))
                    return content, usage
                # Empty/None content (e.g. a reasoning model that spent its whole
                # token budget on reasoning) is NOT an exception, so the cascade
                # would otherwise fall through to the next provider silently. Log
                # it so a degrading provider is visible — see the provider-health
                # canary (docs/runbooks/provider-health-canary.md).
                logger.warning(
                    "EMPTY_RESPONSE provider=%s — empty content, trying next provider",
                    provider.name,
                )
                last_error = usage
                fallback_from = f"{provider.name}:empty_reply"
            except _ProviderSkip as skip_exc:
                fallback_from = f"{skip_exc.provider}:{skip_exc.reason}"
                continue
            finally:
                _CASCADE_META.reset(meta_token)

        logger.warning(
            "All providers exhausted — cascade returned empty (providers=%s, last_error=%s). "
            "Check API keys in Doppler and INFERENCE_BACKEND env var.",
            [p.name for p in self.providers],
            last_error,
        )
        return "", last_error

    async def _call_openai_compat(
        self,
        provider: _Provider,
        messages: list[dict],
        max_tokens: int,
        session_id: str,
        has_image: bool,
        reasoning_retry: bool = True,
        reservation: BudgetReservation | None = None,
    ) -> tuple[str, dict]:
        """Call an OpenAI-compatible provider (OpenAI, Groq, Cerebras, Together).

        ``reservation`` is the budget hold `complete()` took for a metered
        (OpenAI) call. It is settled at ACTUAL usage when a response lands,
        released when the provider rejected the request (non-2xx: nothing
        billable ran), and otherwise — timeout, dropped connection, any other
        exception — booked at the worst case in the ``finally`` below: never
        free budget on an outcome we cannot see. Settle/release are idempotent,
        so the ``finally`` is a no-op on paths that already decided."""
        _cascade_meta = _CASCADE_META.get() or {}
        cascade_attempt = int(_cascade_meta.get("cascade_attempt", 1))
        fallback_from: str | None = _cascade_meta.get("fallback_from")
        metered = provider.name == "openai"
        # The hold for the metered HTTP attempt currently in flight, and the
        # completion cap it was sized for. EVERY OpenAI request this method sends
        # holds its own worst case (Codex r1 F1 on #4355): the first attempt uses
        # the hold `complete()` took; the reasoning-burn retry and the 429 retry
        # each reserve again before they are sent and are not sent if they no
        # longer fit. Each hold is settled at billable usage when a response
        # lands, released on a provider rejection, and otherwise — timeout,
        # dropped connection, cancellation, any exception — booked at its worst
        # case in the ``finally``. Settle/release are idempotent.
        current = reservation
        current_cap = max_tokens
        input_bound = 0

        def _hold(cap: int, what: str) -> bool:
            """Reserve a metered attempt; False when it no longer fits the cap."""
            nonlocal current, current_cap
            if not metered:
                return True
            if current is None:
                try:
                    current = get_openai_run_budget().reserve(input_bound, cap)
                except BudgetExceeded as exc:
                    logger.warning("OPENAI_BUDGET_EXHAUSTED %s — not sending the %s", exc, what)
                    return False
            current_cap = cap
            return True

        def _settle(usage: object, cap: int) -> None:
            nonlocal current
            if current is not None:
                current.settle(*billable_tokens(usage, input_bound, cap))
                current = None

        def _release() -> None:
            nonlocal current
            if current is not None:
                current.release()
                current = None

        try:
            # Use vision model for image requests if available
            model = _model_for(provider, has_image)
            # The bound sizes OpenAI holds only; a free provider (Together
            # vision) needs none and must not be refused for its model id.
            input_bound = bound_input_tokens(messages, model=model) if metered else 0
            payload: dict = _request_payload(provider, model, messages, max_tokens)
            # Note: response_format=json_object omitted — Groq requires "json" in system prompt
            # to use that mode, and Cerebras occasionally rejects it. The system prompt already
            # instructs JSON output; _parse_response has 3 extraction strategies as fallback.
            headers = {
                "Authorization": f"Bearer {provider.api_key}",
                "Content-Type": "application/json",
            }

            # Up to two attempts: the requested cap, then — only when the first
            # attempt was a reasoning burn (tokens consumed, no visible content)
            # — one retry with headroom so the model can finish thinking AND
            # emit the answer. A genuinely empty reply is not retried.
            attempt_caps = [max_tokens]
            content = ""
            usage_dict: dict = {}
            for attempt_idx, attempt_cap in enumerate(attempt_caps):
                if not _hold(attempt_cap, "retry" if attempt_idx else "request"):
                    break
                payload[_cap_key(provider)] = attempt_cap
                span_attrs: dict[str, object] = {
                    "mira.inference.cascade_attempt": cascade_attempt,
                    "mira.inference.attempt_index": attempt_idx,
                    "mira.inference.has_image": has_image,
                    "mira.inference.metered": metered,
                }
                if fallback_from:
                    span_attrs["mira.inference.fallback_from"] = fallback_from
                with llm_span(
                    model,
                    provider=provider.name,
                    agent_name="mira-supervisor",
                    input_messages=messages,
                    max_tokens=attempt_cap,
                    streaming=False,
                    attributes=span_attrs,
                ) as chat_span:
                    t0 = time.monotonic()
                    async with httpx.AsyncClient(timeout=provider.timeout) as client:
                        resp = await client.post(provider.api_url, headers=headers, json=payload)
                        if _is_quota_exhausted_429(resp):
                            chat_span.set_attribute("mira.inference.quota_exhausted", True)
                        resp.raise_for_status()
                        data = resp.json()
                    elapsed_ms = int((time.monotonic() - t0) * 1000)

                    usage = data.get("usage") or {}
                    # Book the attempt BEFORE anything else can throw: a served
                    # response is billed whether or not it parses.
                    _settle(usage, attempt_cap)
                    choice0 = data["choices"][0]
                    message = choice0["message"]
                    raw_content = message.get("content") or ""
                    reasoning_raw = (
                        message.get("reasoning_content") or message.get("reasoning") or ""
                    )
                    finish_reason = choice0.get("finish_reason")
                    content = _strip_reasoning(raw_content)
                    is_truncated = finish_reason == "length"
                    completion_details = usage.get("completion_tokens_details") or {}
                    prompt_details = usage.get("prompt_tokens_details") or {}
                    reasoning_tokens = (
                        completion_details.get("reasoning_tokens")
                        if isinstance(completion_details, dict)
                        else None
                    )
                    has_reasoning = (
                        bool(reasoning_raw)
                        or "<think>" in raw_content.lower()
                        or (isinstance(reasoning_tokens, (int, float)) and reasoning_tokens > 0)
                    )
                    usage_dict = {
                        "input_tokens": usage.get("prompt_tokens", 0),
                        "output_tokens": usage.get("completion_tokens", 0),
                        "provider": provider.name,
                        "model": f"{provider.name}/{model}",
                        "finish_reason": finish_reason,
                        "truncated": is_truncated,
                    }

                    chat_span.record_usage(
                        input_tokens=usage_dict["input_tokens"],
                        output_tokens=usage_dict["output_tokens"],
                        total_tokens=usage.get("total_tokens"),
                        reasoning_output_tokens=reasoning_tokens,
                        cache_read_input_tokens=(
                            prompt_details.get("cached_tokens")
                            if isinstance(prompt_details, dict)
                            else None
                        ),
                    )
                    chat_span.record_response(
                        text=content,
                        response_model=data.get("model") or model,
                        response_id=data.get("id"),
                        finish_reason=finish_reason,
                        reasoning_text=reasoning_raw or None,
                    )

                    logger.info(
                        "LLM_CALL provider=%s model=%s latency_ms=%d input=%d output=%d",
                        provider.name,
                        model,
                        elapsed_ms,
                        usage_dict["input_tokens"],
                        usage_dict["output_tokens"],
                    )
                    if elapsed_ms > _LATENCY_WARN_MS:
                        logger.warning(
                            "SLOW_LLM_CALL provider=%s latency_ms=%d input_tokens=%d — "
                            "consider trimming context",
                            provider.name,
                            elapsed_ms,
                            usage_dict["input_tokens"],
                        )

                    self.write_api_usage(
                        session_id=session_id,
                        usage=usage_dict,
                        model=f"{provider.name}/{model}",
                        has_image=has_image,
                        response_time_ms=elapsed_ms,
                    )

                    if is_truncated:
                        chat_span.set_attribute("mira.inference.truncated", True)

                    # Complete (non-truncated) non-empty answer — accept immediately.
                    if content and not is_truncated:
                        if has_image and _is_gibberish(content):
                            chat_span.set_attribute("mira.inference.vision_gibberish", True)
                        break

                    # Reasoning starvation (empty OR truncated mid-reply with reasoning tokens):
                    # never silently treat a truncated reasoning stub as a complete answer, and
                    # never misclassify a plain non-reasoning length truncation as reasoning_burn.
                    retry_cap = _reasoning_retry_max_tokens()
                    burned = has_reasoning or (
                        not content and usage_dict["output_tokens"] >= attempt_cap
                    )
                    if not content:
                        chat_span.set_attribute("mira.inference.empty_reply", True)
                    if burned and (not content or is_truncated):
                        chat_span.set_attribute("mira.inference.reasoning_burn", True)
                    if (
                        reasoning_retry
                        and attempt_idx == 0
                        and burned
                        and (not content or (is_truncated and has_reasoning))
                        and retry_cap > attempt_cap
                    ):
                        chat_span.set_attribute("mira.inference.reasoning_retry_triggered", True)
                        logger.warning(
                            "REASONING_BURN provider=%s model=%s output=%d cap=%d "
                            "finish_reason=%s — retrying once with max_tokens=%d",
                            provider.name,
                            model,
                            usage_dict["output_tokens"],
                            attempt_cap,
                            finish_reason,
                            retry_cap,
                        )
                        # Clear the rejected truncated content BEFORE scheduling the retry
                        # so if the retry's budget reservation (_hold) is denied and the loop
                        # breaks, we never return stale truncated text as a complete answer
                        # (while preserving attempt 0's usage_dict for accounting/diagnostics).
                        content = ""
                        attempt_caps.append(retry_cap)
                        continue

                    # Never serve a reasoning-truncated stub as a complete answer:
                    # return empty so callers cascade/fail honestly rather than delivering
                    # cut-off maintenance advice.
                    if is_truncated and has_reasoning:
                        logger.warning(
                            "TRUNCATED_REASONING_REJECTED provider=%s model=%s output=%d cap=%d",
                            provider.name,
                            model,
                            usage_dict["output_tokens"],
                            attempt_cap,
                        )
                        content = ""
                    break

            return content, usage_dict

        except httpx.HTTPStatusError as e:
            # The provider answered with a rejection: nothing billable ran.
            _release()
            status = e.response.status_code
            error_type = (
                "quota_exhausted"
                if _is_quota_exhausted_429(e.response)
                else _classify_http_error(status)
            )
            body = e.response.text[:300]
            logger.warning(
                "%s HTTP %d (%s): %s",
                provider.name,
                status,
                error_type,
                body,
            )

            if error_type == "rate_limit":
                wait = _parse_retry_after(e.response)
                logger.info("%s rate limited — waiting %.1fs", provider.name, wait)
                await asyncio.sleep(min(wait, 30.0))
                # Single inline retry — no recursion. Metered: it holds its own
                # worst case, reserved AFTER the wait so concurrent callers that
                # spent the balance meanwhile are seen; not sent if it no longer fits.
                retry_cap = current_cap
                if _hold(retry_cap, "rate-limit retry"):
                    try:
                        with llm_span(
                            model,
                            provider=provider.name,
                            agent_name="mira-supervisor",
                            input_messages=messages,
                            max_tokens=retry_cap,
                            streaming=False,
                            attributes={
                                "mira.inference.cascade_attempt": cascade_attempt,
                                "mira.inference.rate_limit_retry": True,
                                "mira.inference.has_image": has_image,
                                "mira.inference.metered": metered,
                            },
                        ) as retry_span:
                            async with httpx.AsyncClient(timeout=provider.timeout) as rc:
                                r2 = await rc.post(provider.api_url, headers=headers, json=payload)
                                r2.raise_for_status()
                                d2 = r2.json()
                            u2 = d2.get("usage") or {}
                            _settle(u2, retry_cap)
                            retry_choice0 = d2["choices"][0]
                            retry_msg = retry_choice0["message"]
                            retry_raw = retry_msg.get("content") or ""
                            retry_reasoning_raw = (
                                retry_msg.get("reasoning_content")
                                or retry_msg.get("reasoning")
                                or ""
                            )
                            retry_finish = retry_choice0.get("finish_reason")
                            retry_truncated = retry_finish == "length"
                            retry_comp_details = u2.get("completion_tokens_details") or {}
                            retry_reasoning_toks = (
                                retry_comp_details.get("reasoning_tokens")
                                if isinstance(retry_comp_details, dict)
                                else None
                            )
                            retry_has_reasoning = (
                                bool(retry_reasoning_raw)
                                or "<think>" in retry_raw.lower()
                                or (
                                    isinstance(retry_reasoning_toks, (int, float))
                                    and retry_reasoning_toks > 0
                                )
                            )
                            retry_usage = {
                                "input_tokens": u2.get("prompt_tokens", 0),
                                "output_tokens": u2.get("completion_tokens", 0),
                                "provider": provider.name,
                                "model": f"{provider.name}/{model}",
                                "finish_reason": retry_finish,
                                "truncated": retry_truncated,
                            }
                            retry_text = _strip_reasoning(retry_raw)
                            retry_span.record_usage(
                                input_tokens=retry_usage["input_tokens"],
                                output_tokens=retry_usage["output_tokens"],
                                total_tokens=u2.get("total_tokens"),
                                reasoning_output_tokens=retry_reasoning_toks,
                            )
                            retry_span.record_response(
                                text=retry_text,
                                response_model=d2.get("model") or model,
                                response_id=d2.get("id"),
                                finish_reason=retry_finish,
                                reasoning_text=retry_reasoning_raw or None,
                            )
                            if retry_truncated:
                                retry_span.set_attribute("mira.inference.truncated", True)
                            if retry_truncated and retry_has_reasoning:
                                retry_span.set_attribute("mira.inference.reasoning_burn", True)
                                retry_text = ""
                            return retry_text, retry_usage
                    except httpx.HTTPStatusError:
                        _release()  # rejected again: nothing billable ran
                    except Exception:
                        pass  # unknown outcome: the finally books the worst case

            raise _ProviderSkip(provider.name, error_type)

        except httpx.TimeoutException:
            logger.warning("%s timeout after %.0fs", provider.name, provider.timeout)
            raise _ProviderSkip(provider.name, "timeout")

        except Exception as e:
            logger.warning("%s unexpected error: %s", provider.name, e)
            raise _ProviderSkip(provider.name, "unknown")

        finally:
            # Unknown outcome (timeout after acceptance, dropped connection,
            # cancellation, any exception after the request left): book the
            # open hold at exactly the worst case it was sized for. No-op when a
            # path above already settled or released.
            if current is not None:
                current.settle_worst_case()

    @staticmethod
    def log_usage(usage: dict) -> None:
        """Log token usage.

        Groq/Cerebras/Together are free-tier and keep the historical
        ``est_cost=$0.00000`` line. OpenAI is METERED: there is no price table
        here yet (the gpt-5.4-mini rate is confirmed from the invoice, not
        guessed), so its line says ``est_cost=unpriced metered=1`` rather than
        labelling paid spend as free (ZTA anti-pattern "cost-invisible spend").
        """
        inp = usage.get("input_tokens", 0)
        out = usage.get("output_tokens", 0)
        provider = usage.get("provider", "unknown")
        if provider in _METERED_PROVIDERS:
            logger.info(
                "LLM_USAGE provider=%s input=%d output=%d est_cost=unpriced metered=1",
                provider,
                inp,
                out,
            )
            return
        logger.info(
            "LLM_USAGE provider=%s input=%d output=%d est_cost=$0.00000",
            provider,
            inp,
            out,
        )

    @staticmethod
    def write_api_usage(
        session_id: str,
        usage: dict,
        model: str,
        has_image: bool,
        response_time_ms: int,
    ) -> None:
        """Write one row to the api_usage table in mira.db."""
        db_path = os.getenv("MIRA_DB_PATH", "/data/mira.db")
        if not db_path or not os.path.exists(db_path):
            return

        # tenant_platform_rest. An EncodedSessionId (conversation_router.
        # accounting_session_id) carries %-escaped underscores in tenant and
        # platform (Codex r3 F3 on #4359), so its parts are decoded. Any other
        # id is a legacy raw id and is never decoded (Codex r4 F5 on #4391).
        parts = session_id.split("_", 2)
        tenant_id = parts[0] if len(parts) >= 1 else "unknown"
        platform = parts[1] if len(parts) >= 2 else "unknown"
        if isinstance(session_id, EncodedSessionId):
            tenant_id, platform = unquote(tenant_id), unquote(platform)

        try:
            con = sqlite3.connect(db_path, timeout=5)
            con.execute("PRAGMA journal_mode=WAL")
            con.execute("""
                CREATE TABLE IF NOT EXISTS api_usage (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    tenant_id TEXT NOT NULL,
                    platform TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    model TEXT,
                    has_image BOOLEAN,
                    response_time_ms INTEGER,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            """)
            con.execute(
                """INSERT INTO api_usage
                   (tenant_id, platform, session_id, input_tokens, output_tokens,
                    model, has_image, response_time_ms)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    tenant_id,
                    platform,
                    session_id,
                    usage.get("input_tokens", 0),
                    usage.get("output_tokens", 0),
                    model,
                    1 if has_image else 0,
                    response_time_ms,
                ),
            )
            con.commit()
            con.close()
        except Exception as e:
            logger.warning("api_usage write failed: %s", e)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


class _ProviderSkip(Exception):
    """Signal to skip to next provider in the cascade."""

    def __init__(self, provider: str, reason: str):
        self.provider = provider
        self.reason = reason
        super().__init__(f"{provider}: {reason}")


def _has_image(messages: list[dict]) -> bool:
    return any(
        isinstance(msg.get("content"), list)
        and any(
            b.get("type") in ("image", "image_url") for b in msg["content"] if isinstance(b, dict)
        )
        for msg in messages
    )
