"""Deterministic $0 offline voice command parsing and manual email delivery.

Parses high-frequency hands-free technician commands (`end_call`, `set_audio_route`,
`email_manual`) without any LLM call or external network egress.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from typing import Any, Literal, Optional, Protocol

logger = logging.getLogger(__name__)

VoiceCommandKind = Literal["end_call", "set_audio_route", "email_manual"]
AudioRoute = Literal["speaker", "earpiece", "bluetooth"]

_END_CALL_RE = re.compile(
    r"\b(?:"
    r"end\s+(?:the\s+|this\s+)?call|"
    r"hang\s+up(?:\s+(?:the\s+|this\s+)?call)?|"
    r"disconnect\s+(?:the\s+|this\s+)?call"
    r")\b",
    re.IGNORECASE,
)

_SPEAKER_ROUTE_RE = re.compile(
    r"\b(?:"
    r"switch\s+(?:me\s+)?to\s+(?:the\s+)?speaker(?:phone)?|"
    r"put\s+(?:me|this|the\s+call|call)\s+on\s+(?:the\s+)?speaker(?:phone)?|"
    r"turn\s+on\s+(?:the\s+)?speaker(?:phone)?|"
    r"use\s+(?:the\s+)?speaker(?:phone)?|"
    r"speakerphone"
    r")\b",
    re.IGNORECASE,
)

_EARPIECE_ROUTE_RE = re.compile(
    r"\b(?:"
    r"switch\s+(?:me\s+)?to\s+(?:the\s+)?(?:earpiece|handset|phone\s+earpiece)|"
    r"put\s+(?:me|this|the\s+call|call)\s+on\s+(?:the\s+)?(?:earpiece|handset)|"
    r"use\s+(?:the\s+)?(?:earpiece|handset)"
    r")\b",
    re.IGNORECASE,
)

_BLUETOOTH_ROUTE_RE = re.compile(
    r"\b(?:"
    r"switch\s+(?:me\s+)?to\s+(?:the\s+)?bluetooth(?:\s+headset)?|"
    r"put\s+(?:me|this|the\s+call|call)\s+on\s+(?:the\s+)?bluetooth(?:\s+headset)?|"
    r"use\s+(?:the\s+)?bluetooth(?:\s+headset)?"
    r")\b",
    re.IGNORECASE,
)

_EMAIL_MANUAL_RE = re.compile(
    r"\b(?:email|e-mail|send)\s+(?:me\s+)?(?:the\s+|that\s+|this\s+)?(?:oem\s+)?manual"
    r"(?:\s+to\s+(?:me|my\s+email))?\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class VoiceCommand:
    """Structured deterministic voice command extracted from a technician utterance."""

    command: VoiceCommandKind
    route: Optional[AudioRoute] = None
    raw_utterance: str = ""


def parse_voice_command(utterance: str) -> Optional[VoiceCommand]:
    """Deterministically parse a hands-free voice command without any LLM call."""
    cleaned = re.sub(r"\s+", " ", (utterance or "").strip())
    if not cleaned:
        return None

    if _END_CALL_RE.search(cleaned):
        return VoiceCommand(command="end_call", raw_utterance=cleaned)

    if _SPEAKER_ROUTE_RE.search(cleaned):
        return VoiceCommand(command="set_audio_route", route="speaker", raw_utterance=cleaned)

    if _EARPIECE_ROUTE_RE.search(cleaned):
        return VoiceCommand(command="set_audio_route", route="earpiece", raw_utterance=cleaned)

    if _BLUETOOTH_ROUTE_RE.search(cleaned):
        return VoiceCommand(command="set_audio_route", route="bluetooth", raw_utterance=cleaned)

    if _EMAIL_MANUAL_RE.search(cleaned):
        return VoiceCommand(command="email_manual", raw_utterance=cleaned)

    return None


@dataclass(frozen=True)
class ManualEmailResult:
    """Outcome of sending or queuing a verified OEM manual email."""

    status: str
    message: str
    recipient: Optional[str] = None
    citation_id: Optional[str] = None


class ManualEmailSender(Protocol):
    """Protocol for delivering verified OEM manual citations to the technician."""

    def send_manual(
        self,
        *,
        tenant_id: str,
        user_id: str,
        job_id: str,
        citation: dict[str, Any],
    ) -> ManualEmailResult: ...


class OfflineManualEmailSender:
    """$0 offline-only manual email sender: queues locally with zero external egress."""

    def __init__(self) -> None:
        self.queued: list[dict[str, Any]] = []

    def send_manual(
        self,
        *,
        tenant_id: str,
        user_id: str,
        job_id: str,
        citation: dict[str, Any],
    ) -> ManualEmailResult:
        cit_id = str(citation.get("id") or "")
        edition = str(citation.get("edition") or "verified manual").strip()
        page_label = str(citation.get("pageLabel") or "").strip()
        model = str(citation.get("model") or "equipment").strip()
        self.queued.append(
            {
                "tenant_id": tenant_id,
                "user_id": user_id,
                "job_id": job_id,
                "citation_id": cit_id,
                "edition": edition,
                "page_label": page_label,
                "official_public_url": str(citation.get("officialPublicUrl") or ""),
            }
        )
        logger.info(
            "Queued OEM manual email offline (job=%s citation=%s user=%s)",
            job_id,
            cit_id,
            user_id,
        )
        page_part = f" {page_label}" if page_label else ""
        msg = (
            f"Queued {model} manual {edition}{page_part} for offline email delivery. "
            "External email is disabled in offline mode."
        )
        return ManualEmailResult(
            status="queued_offline",
            message=msg,
            recipient=user_id,
            citation_id=cit_id,
        )
