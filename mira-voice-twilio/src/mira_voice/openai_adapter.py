"""Direct OpenAI gpt-5.4-mini adapter (fail-closed, zero fallback) and offline double."""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Optional, Sequence

import httpx

from mira_voice.interfaces import LLMRequest, LLMResponse

DEFAULT_MODEL_ID = "gpt-5.4-mini"
DEFAULT_TIMEOUT_MS = 4_000
MAX_TRANSIENT_RETRIES = 1
OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses"
TRANSIENT_HTTP_STATUSES = frozenset({429, 500, 502, 503, 504})
VALID_SAFETY_VERDICTS = frozenset({"OK", "WARN", "HOLD", "BLOCK"})

INDUSTRIAL_VOICE_SYSTEM_INSTRUCTIONS = (
    "You are MIRA, a hands-free industrial maintenance voice assistant for field technicians. "
    "Use concise, clear spoken sentences suited for noisy plant environments. "
    "Always prioritize safety first: require lockout/tagout (LOTO), capacitor discharge waits, "
    "and zero-voltage verification before any inspection or terminal contact. "
    "Cite ONLY verified OEM evidence explicitly provided in the prompt; never fabricate manual "
    "numbers, revisions, page numbers, voltage ratings, or field measurements. "
    "Never authorize equipment restart or clear an active safety hold. "
    "Respond strictly in JSON matching the schema with safety_verdict, reply_text, "
    "evidence_refs, and non_claims."
)

VOICE_TURN_RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["safety_verdict", "reply_text", "evidence_refs", "non_claims"],
    "properties": {
        "safety_verdict": {
            "type": "string",
            "enum": ["OK", "WARN", "HOLD", "BLOCK"],
        },
        "reply_text": {
            "type": "string",
            "minLength": 1,
        },
        "evidence_refs": {
            "type": "array",
            "items": {"type": "string"},
        },
        "non_claims": {
            "type": "array",
            "items": {"type": "string"},
        },
    },
}


@dataclass(frozen=True)
class StructuredLLMResponse(LLMResponse):
    """LLMResponse carrying parsed Structured Outputs fields alongside core fields."""

    safety_verdict: str = "OK"
    evidence_refs: tuple[str, ...] = ()
    non_claims: tuple[str, ...] = ()


class LLMTimeoutError(RuntimeError):
    """Raised when the direct OpenAI request exceeds the 4,000 ms fail-closed timeout."""


class LLMProviderError(RuntimeError):
    """Raised when the direct OpenAI request fails (fail-closed, zero fallback)."""


_REDACTION_RULES: tuple[tuple[str, re.Pattern[str], str], ...] = (
    ("api_key", re.compile(r"\bsk-[A-Za-z0-9_-]{12,}\b"), "[REDACTED_API_KEY]"),
    ("bearer_token", re.compile(r"\bBearer\s+[A-Za-z0-9._-]{10,}\b", re.I), "Bearer [REDACTED]"),
    ("doppler_token", re.compile(r"\bdp\.st\.[A-Za-z0-9._-]{10,}\b"), "[REDACTED_TOKEN]"),
    ("github_token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{16,}\b"), "[REDACTED_TOKEN]"),
    ("aws_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED_AWS_KEY]"),
    ("twilio_sid", re.compile(r"\b(?:AC|SK)[0-9a-fA-F]{32}\b"), "[REDACTED_SID]"),
    ("ssn", re.compile(r"\b\d{3}-\d{2}-\d{4}\b"), "[REDACTED_SSN]"),
    (
        "email",
        re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"),
        "[REDACTED_EMAIL]",
    ),
    (
        "phone",
        re.compile(r"(?<!\d)(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}(?!\d)"),
        "[REDACTED_PHONE]",
    ),
)


def sanitize_outbound_text(text: str) -> tuple[str, tuple[str, ...]]:
    """Strip PII and secret tokens before any outbound LLM request payload is constructed."""
    sanitized = text
    applied: list[str] = []
    for tag, pattern, replacement in _REDACTION_RULES:
        if pattern.search(sanitized):
            sanitized = pattern.sub(replacement, sanitized)
            applied.append(tag)
    return sanitized, tuple(applied)


def _extract_response_text(payload: dict[str, Any]) -> str:
    if isinstance(payload.get("output_text"), str) and payload["output_text"].strip():
        return payload["output_text"].strip()
    output = payload.get("output")
    if isinstance(output, list):
        parts: list[str] = []
        for item in output:
            if not isinstance(item, dict):
                continue
            for block in item.get("content", []):
                if isinstance(block, dict) and isinstance(block.get("text"), str):
                    parts.append(block["text"])
        if parts:
            return " ".join(parts).strip()
    choices = payload.get("choices")
    if isinstance(choices, list) and choices:
        msg = choices[0].get("message", {})
        if isinstance(msg, dict) and isinstance(msg.get("content"), str):
            return msg["content"].strip()
    raise LLMProviderError("OpenAI response payload missing assistant text")


def _coerce_str_tuple(raw: Any) -> tuple[str, ...]:
    if not isinstance(raw, list):
        return ()
    return tuple(item.strip() for item in raw if isinstance(item, str) and item.strip())


def parse_structured_voice_output(
    raw_text: str,
) -> tuple[str, str, tuple[str, ...], tuple[str, ...]]:
    """Parse strict Structured Outputs JSON or fall back safely to plain assistant text."""
    cleaned = raw_text.strip()
    if not cleaned:
        raise LLMProviderError("OpenAI response payload contained empty assistant text")

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        return "OK", cleaned, (), ()

    if not isinstance(parsed, dict):
        return "OK", cleaned, (), ()

    reply = parsed.get("reply_text")
    if not isinstance(reply, str) or not reply.strip():
        return "OK", cleaned, (), ()

    raw_verdict = parsed.get("safety_verdict")
    verdict = (
        raw_verdict.strip().upper()
        if isinstance(raw_verdict, str) and raw_verdict.strip().upper() in VALID_SAFETY_VERDICTS
        else "WARN"
    )
    evidence_refs = _coerce_str_tuple(parsed.get("evidence_refs"))
    non_claims = _coerce_str_tuple(parsed.get("non_claims"))
    return verdict, reply.strip(), evidence_refs, non_claims


class DirectOpenAIAdapter:
    """Direct single-provider OpenAI gpt-5.4-mini adapter with strict fail-closed bounds."""

    def __init__(
        self,
        *,
        api_key: str,
        model_id: str = DEFAULT_MODEL_ID,
        timeout_ms: int = DEFAULT_TIMEOUT_MS,
        max_retries: int = MAX_TRANSIENT_RETRIES,
        endpoint_url: str = OPENAI_RESPONSES_URL,
        http_transport: Optional[httpx.BaseTransport] = None,
        system_instructions: str = INDUSTRIAL_VOICE_SYSTEM_INSTRUCTIONS,
        structured_outputs: bool = True,
        mono_clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if not api_key or not api_key.strip():
            raise ValueError("api_key is required")
        if model_id != DEFAULT_MODEL_ID:
            raise ValueError(f"DirectOpenAIAdapter is pinned to {DEFAULT_MODEL_ID!r}")
        if timeout_ms <= 0 or timeout_ms > DEFAULT_TIMEOUT_MS:
            raise ValueError(f"timeout_ms must be in 1..{DEFAULT_TIMEOUT_MS}")
        if max_retries < 0 or max_retries > MAX_TRANSIENT_RETRIES:
            raise ValueError(f"max_retries must be in 0..{MAX_TRANSIENT_RETRIES}")

        self._api_key = api_key
        self.model_id = model_id
        self.timeout_ms = timeout_ms
        self.max_retries = max_retries
        self.endpoint_url = endpoint_url
        self._transport = http_transport
        self.system_instructions = system_instructions
        self.structured_outputs = bool(structured_outputs)
        self._mono_clock = mono_clock
        self.last_sanitized_payload: Optional[dict[str, Any]] = None
        self.last_redactions: tuple[str, ...] = ()
        self.last_structured_response: Optional[StructuredLLMResponse] = None
        self.attempt_count: int = 0

    def build_payload(self, request: LLMRequest) -> dict[str, Any]:
        """Build a zero-retention (store=False), PII-sanitized direct OpenAI payload."""
        if request.store:
            raise ValueError("DirectOpenAIAdapter forbids store=True; zero-retention is mandatory")
        sanitized_prompt, redactions = sanitize_outbound_text(request.prompt_text)
        self.last_redactions = redactions
        payload: dict[str, Any] = {
            "model": self.model_id,
            "store": False,
            "instructions": self.system_instructions,
            "max_output_tokens": min(int(request.max_output_tokens), 320),
            "input": sanitized_prompt,
            "metadata": {
                "job_id": request.job_id,
                "turn_id": request.turn_id,
            },
        }
        if self.structured_outputs:
            payload["text"] = {
                "format": {
                    "type": "json_schema",
                    "name": "mira_voice_turn",
                    "strict": True,
                    "schema": VOICE_TURN_RESPONSE_SCHEMA,
                }
            }
        self.last_sanitized_payload = payload
        return payload

    def complete_turn(self, request: LLMRequest) -> StructuredLLMResponse:
        """Execute a bounded direct OpenAI turn with <=1 transient retry and zero fallback."""
        payload = self.build_payload(request)
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }
        deadline = self._mono_clock() + (self.timeout_ms / 1000.0)
        self.attempt_count = 0

        with httpx.Client(transport=self._transport) as client:
            for attempt in range(self.max_retries + 1):
                remaining = deadline - self._mono_clock()
                if remaining <= 0:
                    raise LLMTimeoutError(
                        f"OpenAI request exceeded fail-closed {self.timeout_ms} ms budget"
                    )
                self.attempt_count = attempt + 1
                try:
                    response = client.post(
                        self.endpoint_url,
                        headers=headers,
                        content=json.dumps(payload),
                        timeout=remaining,
                    )
                except httpx.TimeoutException as exc:
                    if attempt < self.max_retries and (deadline - self._mono_clock()) > 0.05:
                        continue
                    raise LLMTimeoutError(
                        f"OpenAI request timed out within {self.timeout_ms} ms (zero fallback)"
                    ) from exc
                except httpx.HTTPError as exc:
                    if attempt < self.max_retries and (deadline - self._mono_clock()) > 0.05:
                        continue
                    raise LLMProviderError(
                        f"OpenAI transport failure (zero fallback): {exc}"
                    ) from exc

                if response.status_code in TRANSIENT_HTTP_STATUSES:
                    if attempt < self.max_retries and (deadline - self._mono_clock()) > 0.05:
                        continue
                    raise LLMProviderError(
                        f"OpenAI transient HTTP {response.status_code} exhausted retries"
                    )
                if response.status_code >= 400:
                    raise LLMProviderError(
                        f"OpenAI non-retryable HTTP {response.status_code} (zero fallback)"
                    )

                data = response.json()
                raw_text = _extract_response_text(data)
                safety_verdict, reply_text, evidence_refs, non_claims = (
                    parse_structured_voice_output(raw_text)
                )
                usage = data.get("usage", {}) if isinstance(data, dict) else {}
                structured = StructuredLLMResponse(
                    verdict=safety_verdict,
                    reply_text=reply_text,
                    input_tokens=int(usage.get("input_tokens", 0)),
                    output_tokens=int(usage.get("output_tokens", 0)),
                    model_id=self.model_id,
                    safety_verdict=safety_verdict,
                    evidence_refs=evidence_refs,
                    non_claims=non_claims,
                )
                self.last_structured_response = structured
                return structured

        raise LLMProviderError("OpenAI request failed closed without response")


_EQUIP_CTX_RE = re.compile(r"\bequipment=([^\n|]+?)(?=\s+fault=|\s*\||$)")
_FAULT_CTX_RE = re.compile(r"\bfault=([^\s|]+)")
_EPOCH_CTX_RE = re.compile(r"\basset_epoch=(\d+)")
_OEM_EVIDENCE_CTX_RE = re.compile(
    r"verified_oem_evidence:\s*\[[^\]]+\]\s*(?P<subject>[^(\n]+?)\s*"
    r"\(pub\s+(?P<pub>[^)\n]+)\):\s*(?P<summary>[^|\n]+)"
)
_UTTERANCE_CTX_RE = re.compile(r"\|\s*utterance:\s*(.+)$", re.DOTALL)
_UNREADABLE_HINT_RE = re.compile(
    r"\b(?:unreadable|illegible|blank|scratched|can'?t\s+read|cannot\s+read)\b",
    re.I,
)


def _build_offline_contextual_reply(request: LLMRequest, sanitized_prompt: str) -> str:
    """Construct a helpful, equipment- and OEM-aware deterministic reply for offline mode."""
    equip_m = _EQUIP_CTX_RE.search(sanitized_prompt)
    fault_m = _FAULT_CTX_RE.search(sanitized_prompt)
    epoch_m = _EPOCH_CTX_RE.search(sanitized_prompt)
    oem_m = _OEM_EVIDENCE_CTX_RE.search(sanitized_prompt)
    utt_m = _UTTERANCE_CTX_RE.search(sanitized_prompt)

    equipment = equip_m.group(1).strip() if equip_m else ""
    fault = fault_m.group(1).strip() if fault_m else ""
    asset_epoch = int(epoch_m.group(1)) if epoch_m else 1
    utterance = utt_m.group(1).strip() if utt_m else ""

    has_equipment = bool(equipment and equipment.lower() != "unknown")
    has_fault = bool(fault and fault.lower() != "unknown")

    if oem_m is not None:
        subject = oem_m.group("subject").strip()
        pub_ref = oem_m.group("pub").strip()
        summary = oem_m.group("summary").strip().rstrip(".")
        lead = (
            f"Updated active equipment to {subject}" if asset_epoch >= 2 else f"Confirmed {subject}"
        )
        return (
            f"{lead}. Verified OEM manual ({pub_ref}): {summary}. "
            "Follow site lockout/tagout and verify zero voltage before inspection."
        )

    if has_equipment and not has_fault:
        lead = (
            f"Updated active equipment to {equipment}"
            if asset_epoch >= 2
            else f"Logged {equipment}"
        )
        if utterance and _UNREADABLE_HINT_RE.search(utterance):
            return (
                f"{lead} with an unreadable fault code. Keep the enclosure closed, "
                "follow site lockout/tagout, and verify the nameplate and keypad safely."
            )
        return (
            f"{lead}. Follow site lockout/tagout and confirm the active fault code on "
            "the drive keypad before equipment-specific steps."
        )

    if has_equipment and has_fault:
        lead = (
            f"Updated active equipment to {equipment} showing {fault}"
            if asset_epoch >= 2
            else f"Logged {equipment} showing {fault}"
        )
        return (
            f"{lead}. No verified OEM reference is on file for this code yet; "
            "verify lockout/tagout, confirm the drive nameplate, and check the keypad code."
        )

    return (
        f"Logged turn {request.turn_id} for {request.job_id}. "
        "Verify isolation and lockout/tagout before inspection, and confirm the "
        "equipment nameplate and fault code on the keypad."
    )


@dataclass
class OfflineOpenAIDouble:
    """Deterministic, zero-network offline double implementing LLMProvider."""

    model_id: str = DEFAULT_MODEL_ID
    timeout_ms: int = DEFAULT_TIMEOUT_MS
    max_retries: int = MAX_TRANSIENT_RETRIES
    scripted_replies: Sequence[str] = field(default_factory=tuple)
    simulate_timeout: bool = False
    fail_first_n: int = 0
    simulated_latency_ms: int = 25
    recorded_requests: list[LLMRequest] = field(default_factory=list)
    recorded_redactions: list[tuple[str, ...]] = field(default_factory=list)
    attempts_seen: int = 0
    _reply_index: int = 0

    def complete_turn(self, request: LLMRequest) -> LLMResponse:
        """Deterministically execute a sanitized turn offline (zero egress, zero fallback)."""
        if request.store:
            raise ValueError("OfflineOpenAIDouble forbids store=True; zero-retention is mandatory")
        sanitized_prompt, redactions = sanitize_outbound_text(request.prompt_text)
        sanitized_request = LLMRequest(
            job_id=request.job_id,
            turn_id=request.turn_id,
            prompt_text=sanitized_prompt,
            max_input_tokens=request.max_input_tokens,
            max_output_tokens=request.max_output_tokens,
            store=False,
        )
        self.recorded_requests.append(sanitized_request)
        self.recorded_redactions.append(redactions)

        if self.simulate_timeout or self.simulated_latency_ms > self.timeout_ms:
            self.attempts_seen += 1
            raise LLMTimeoutError(
                f"OfflineOpenAIDouble simulated fail-closed timeout (> {self.timeout_ms} ms)"
            )

        failures_left = self.fail_first_n
        for attempt in range(self.max_retries + 1):
            self.attempts_seen += 1
            if failures_left > 0:
                failures_left -= 1
                if attempt < self.max_retries:
                    continue
                raise LLMProviderError(
                    "OfflineOpenAIDouble exhausted transient retries (zero fallback)"
                )

            if self._reply_index < len(self.scripted_replies):
                reply = self.scripted_replies[self._reply_index]
                self._reply_index += 1
            else:
                reply = _build_offline_contextual_reply(request, sanitized_prompt)

            in_tokens = max(1, len(sanitized_prompt.split()))
            out_tokens = max(1, len(reply.split()))
            return LLMResponse(
                verdict="OK",
                reply_text=reply,
                input_tokens=in_tokens,
                output_tokens=out_tokens,
                model_id=self.model_id,
            )

        raise LLMProviderError("OfflineOpenAIDouble failed closed")
