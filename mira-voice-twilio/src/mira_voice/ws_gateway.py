"""Twilio ConversationRelay TwiML builder, signature validator, and WebSocket gateway."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import uuid
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Mapping, Optional, Sequence

from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.incident_controller import IncidentController, ManualDiscoveryProvider
from mira_voice.interfaces import ACLRole, LLMProvider, LLMRequest, SafetyTier
from mira_voice.normalizer import NormalizedVoiceQuery, normalize_voice_utterance
from mira_voice.openai_adapter import LLMProviderError, LLMTimeoutError
from mira_voice.pending_checks import PendingSafetyCheckStore
from mira_voice.reporting import ReportingService
from mira_voice.safety_enforcer import (
    HOLD_REFUSAL_MESSAGE,
    TERMINAL_EMERGENCY_MESSAGE,
    screen_layer1,
    screen_outbound_reply,
)
from mira_voice.sender_gate import P1, P3, P4, P5, SendDecision, SingleOutboundSenderGate

DEFAULT_RELAY_EVENTS = "interrupt,prompt,dtmf,error"
DEFAULT_KEEPALIVE_INTERVAL_S = 20.0
DEFAULT_INDUSTRIAL_HINTS = (
    "ABB, ACS150, ACS580, ACS880, PowerFlex 525, PowerFlex 755, Allen-Bradley, Rockwell, "
    "AutomationDirect, DURApulse, GS10, GS20, GS4, SINAMICS G120, Siemens, "
    "F0001, F004, F005, F30001, A2001, ocA, ocd, ocn, GFF, oL, Lvd, oH1, EF, P01.12, "
    "VFD, LOTO, lockout, tagout, E-stop, overcurrent, undervoltage, DC bus, contactor, megger, 480V"
)
DEFAULT_VOICE_PROFILES: dict[str, str] = {
    "morgan": "UgBBYS2sOqTuMpoF3BR0",
    "devon": "pNInz6obpgDQGcFmaJgB",
}

_ACTIVE_CALL_SOCKETS_LOCK = threading.RLock()
_ACTIVE_CALL_SOCKETS: set[str] = set()

_TTS_DIGIT_WORDS: dict[str, str] = {
    "0": "zero",
    "1": "one",
    "2": "two",
    "3": "three",
    "4": "four",
    "5": "five",
    "6": "six",
    "7": "seven",
    "8": "eight",
    "9": "nine",
}
_TTS_MODEL_SPEAK: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bPowerFlex\s+525\b", re.I), "PowerFlex five twenty-five"),
    (re.compile(r"\bPowerFlex\s+755\b", re.I), "PowerFlex seven fifty-five"),
    (re.compile(r"\bPowerFlex\s+40\b", re.I), "PowerFlex forty"),
    (re.compile(r"\bPF\s*525\b", re.I), "PowerFlex five twenty-five"),
    (re.compile(r"\bPF\s*755\b", re.I), "PowerFlex seven fifty-five"),
    (re.compile(r"\bPF\s*40\b", re.I), "PowerFlex forty"),
    (re.compile(r"\bACS\s*150\b", re.I), "A-C-S one fifty"),
    (re.compile(r"\bACS\s*355\b", re.I), "A-C-S three fifty-five"),
    (re.compile(r"\bACS\s*580\b", re.I), "A-C-S five eighty"),
    (re.compile(r"\bACS\s*880\b", re.I), "A-C-S eight eighty"),
    (re.compile(r"\bGS\s*10\b", re.I), "G-S ten"),
    (re.compile(r"\bGS\s*20\b", re.I), "G-S twenty"),
    (re.compile(r"\bGS\s*4\b", re.I), "G-S four"),
    (re.compile(r"\bSINAMICS\s+G120C\b", re.I), "Sinamics G one twenty C"),
    (re.compile(r"\bSINAMICS\s+G120\b", re.I), "Sinamics G one twenty"),
    (re.compile(r"\bSINAMICS\s+V20\b", re.I), "Sinamics V twenty"),
    (re.compile(r"\bMicro\s*810\b", re.I), "Micro eight ten"),
    (re.compile(r"\bMicro\s*820\b", re.I), "Micro eight twenty"),
    (re.compile(r"\bATV\s*320\b", re.I), "Altivar three twenty"),
)
_TTS_MNEMONIC_SPEAK: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bLOTO\b"), "lockout tagout"),
    (re.compile(r"\bVFD\b"), "V-F-D"),
    (re.compile(r"\bMCC\b"), "M-C-C"),
    (re.compile(r"\bPLC\b"), "P-L-C"),
    (re.compile(r"\bHMI\b"), "H-M-I"),
    (re.compile(r"\bocA\b"), "O-C-A"),
    (re.compile(r"\bocd\b"), "O-C-D"),
    (re.compile(r"\bocn\b"), "O-C-N"),
    (re.compile(r"\bocS\b"), "O-C-S"),
    (re.compile(r"\bGFF\b"), "G-F-F"),
    (re.compile(r"\bb4GF\b"), "B-four-G-F"),
    (re.compile(r"\bLvd\b"), "L-V-D"),
    (re.compile(r"\boH1\b"), "O-H one"),
    (re.compile(r"\boL\b"), "O-L"),
    (re.compile(r"\bEF\b"), "E-F"),
)
_TTS_PARAM_RE = re.compile(r"\b([A-Za-z])(\d{1,3})\.(\d{1,3})\b")
_TTS_CODE_RE = re.compile(r"\b([FAECP])(\d{2,5})\b")

_PAIR_PHONE_COMMAND_RE = re.compile(
    r"\b(?:put\s+the\s+guide\s+on\s+my\s+phone|pair\s+my\s+phone"
    r"|open\s+(?:the\s+)?(?:guide|companion)\s+on\s+my\s+phone"
    r"|send\s+(?:the\s+)?(?:guide|link)\s+to\s+my\s+phone)\b",
    re.IGNORECASE,
)

_PASSDOWN_READBACK_COMMAND_RE = re.compile(
    r"\b(?:read\s+(?:back\s+)?my\s+(?:passdown|summary))\b",
    re.IGNORECASE,
)

_CALLBACK_CODE_COMMAND_RE = re.compile(
    r"\b(?:give\s+me\s+a\s+callback\s+code|callback\s+(?:recovery\s+)?code"
    r"|recovery\s+code)\b",
    re.IGNORECASE,
)


def format_tts_speech(text: str) -> str:
    """Format drive models, industrial acronyms & fault codes for natural TTS pronunciation."""
    out = text or ""
    for pat, repl in _TTS_MODEL_SPEAK:
        out = pat.sub(repl, out)
    for pat, repl in _TTS_MNEMONIC_SPEAK:
        out = pat.sub(repl, out)

    def _spell_param(m: re.Match[str]) -> str:
        ltr, left, right = m.group(1).upper(), m.group(2), m.group(3)
        l_sp = " ".join(_TTS_DIGIT_WORDS[d] for d in left)
        r_sp = " ".join(_TTS_DIGIT_WORDS[d] for d in right)
        return f"{ltr} {l_sp} point {r_sp}"

    def _spell_code(m: re.Match[str]) -> str:
        ltr, digits = m.group(1).upper(), m.group(2)
        d_sp = " ".join(_TTS_DIGIT_WORDS[d] for d in digits)
        return f"{ltr} {d_sp}"

    out = _TTS_PARAM_RE.sub(_spell_param, out)
    out = _TTS_CODE_RE.sub(_spell_code, out)
    return out


def _format_digits_for_voice(code: str) -> str:
    """Space a numeric code digit-by-digit for clear telephone readback."""
    digits = [ch for ch in code.strip() if ch.isdigit()]
    return " ".join(digits) if digits else code.strip()


_HOLD_PHRASE_RE = re.compile(
    r"\b(?:hold\s+on|hold\s+up|give\s+me\s+a\s+(?:sec|second|minute|moment)"
    r"|one\s+(?:sec|second|minute|moment)|be\s+right\s+back|hang\s+on"
    r"|wait\s+(?:a\s+moment|a\s+sec|a\s+second|a\s+minute|one\s+second|one\s+moment|one\s+sec)"
    r"|stop\s+(?:talking|speaking|for\s+a\s+(?:sec|second|moment))"
    r"|let\s+me\s+check\s+the\s+panel)\b",
    re.IGNORECASE,
)

_BARE_WAIT_OR_STOP_RE = re.compile(
    r"^\s*(?:please\s+)?(?:"
    r"wait(?:\s+(?:a\s+moment|a\s+sec|a\s+second|a\s+minute|one\s+moment|one\s+sec|one\s+second|up|please))?|"
    r"stop(?:\s+(?:talking|speaking|for\s+a\s+(?:sec|second|moment)|please))?|"
    r"hold(?:\s+up)?|"
    r"pause(?:\s+(?:a\s+moment|a\s+sec|a\s+second|please))?|"
    r"(?:be\s+)?quiet"
    r")(?:\s+please)?\s*[!?.]*\s*$",
    re.IGNORECASE,
)


def compute_twilio_signature(
    auth_token: str,
    url: str,
    params: Optional[Mapping[str, str]] = None,
) -> str:
    """Compute the standard Twilio HMAC-SHA1 request signature."""
    data = url
    if params:
        for key in sorted(params.keys()):
            data += f"{key}{params[key]}"
    digest = hmac.new(auth_token.encode("utf-8"), data.encode("utf-8"), hashlib.sha1).digest()
    return base64.b64encode(digest).decode("ascii")


def validate_twilio_signature(
    *,
    auth_token: str,
    url: str,
    provided_signature: str,
    params: Optional[Mapping[str, str]] = None,
) -> bool:
    """Constant-time fail-closed Twilio request signature validation."""
    if not auth_token or not url or not provided_signature:
        return False
    expected = compute_twilio_signature(auth_token, url, params)
    return hmac.compare_digest(expected, provided_signature.strip())


def build_conversation_relay_twiml(
    *,
    ws_url: str,
    welcome_greeting: Optional[str] = None,
    events: Optional[str] = DEFAULT_RELAY_EVENTS,
    interruptible: str = "any",
    report_input_during_agent_speech: str = "any",
    transcription_provider: Optional[str] = None,
    tts_provider: Optional[str] = None,
    voice: Optional[str] = None,
    voice_key: str = "morgan",
    hints: Optional[str] = None,
    dtmf_detection: bool = True,
    strict_twilio: bool = False,
    parameters: Optional[Mapping[str, str]] = None,
) -> str:
    """Build TwiML connecting a call to Twilio ConversationRelay with proven real-call attrs."""
    if not ws_url or not ws_url.strip():
        raise ValueError("ws_url is required")

    effective_stt = transcription_provider or os.getenv("MIRA_VOICE_STT_PROVIDER", "Deepgram")
    effective_tts = tts_provider or os.getenv("MIRA_VOICE_TTS_PROVIDER", "ElevenLabs")
    effective_voice = (
        voice
        or os.getenv("MIRA_VOICE_TTS_VOICE")
        or os.getenv(f"MIRA_VOICE_ELEVENLABS_{voice_key.upper()}")
        or DEFAULT_VOICE_PROFILES.get(voice_key.lower(), DEFAULT_VOICE_PROFILES["morgan"])
    )
    effective_hints = DEFAULT_INDUSTRIAL_HINTS if hints is None else hints

    response = ET.Element("Response")
    connect = ET.SubElement(response, "Connect")
    relay_attrs: dict[str, str] = {
        "url": ws_url.strip(),
        "transcriptionProvider": effective_stt,
        "ttsProvider": effective_tts,
        "voice": effective_voice,
        "interruptible": interruptible,
        "reportInputDuringAgentSpeech": report_input_during_agent_speech,
        "dtmfDetection": "true" if dtmf_detection else "false",
    }
    if effective_tts.lower() == "elevenlabs":
        relay_attrs["elevenlabsTextNormalization"] = "on"
    if effective_hints:
        relay_attrs["hints"] = effective_hints
    if not strict_twilio and events:
        relay_attrs["events"] = events
    if welcome_greeting is not None:
        relay_attrs["welcomeGreeting"] = welcome_greeting
    relay = ET.SubElement(connect, "ConversationRelay", relay_attrs)
    if parameters:
        for key in sorted(parameters.keys()):
            ET.SubElement(relay, "Parameter", {"name": key, "value": str(parameters[key])})
    return '<?xml version="1.0" encoding="UTF-8"?>' + ET.tostring(response, encoding="unicode")


@dataclass
class LiveCallState:
    """In-memory live session projection synchronized with committed SQLite state."""

    call_sid: str = ""
    job_id: str = ""
    plant_did: str = ""
    connected: bool = False
    paused_for_field_work: bool = False
    last_step_summary: str = ""
    last_fault_code: Optional[str] = None
    last_equipment: Optional[str] = None
    safety_tier: SafetyTier = SafetyTier.NONE
    job_revision: int = 0
    asset_epoch: int = 0
    safety_version: int = 0
    speech_generation: int = 0
    tokens_played: int = 0
    last_tokens_played_utterance_id: Optional[str] = None
    turn_count: int = 0
    barge_in_count: int = 0
    error_count: int = 0
    interrupted_utterances: list[str] = field(default_factory=list)
    dtmf_history: list[str] = field(default_factory=list)
    wall_start_utc: str = ""
    mono_start_ns: int = 0
    last_activity_mono_ns: int = 0
    active_utterance_id: Optional[str] = None
    last_stop_correlation_id: Optional[str] = None
    keepalive_pings_sent: int = 0


def _split_speech_chunks(text: str, max_chunk_chars: int = 120) -> list[str]:
    stripped = text.strip()
    if not stripped:
        return [""]
    words = stripped.split()
    chunks: list[str] = []
    current: list[str] = []
    current_len = 0
    for word in words:
        extra = len(word) + (1 if current else 0)
        if current and current_len + extra > max_chunk_chars:
            chunks.append(" ".join(current))
            current = [word]
            current_len = len(word)
        else:
            current.append(word)
            current_len += extra
    if current:
        chunks.append(" ".join(current))
    if len(chunks) > 1:
        return [chunk + (" " if idx < len(chunks) - 1 else "") for idx, chunk in enumerate(chunks)]
    return chunks


class ConversationRelayGateway:
    """Handles Twilio ConversationRelay events through one IncidentController & sender gate."""

    def __init__(
        self,
        *,
        llm_provider: LLMProvider,
        sender_gate: Optional[SingleOutboundSenderGate] = None,
        db_conn: Optional[sqlite3.Connection] = None,
        pending_check_store: Optional[PendingSafetyCheckStore] = None,
        controller: Optional[IncidentController] = None,
        manual_discovery: Optional[ManualDiscoveryProvider] = None,
        server_boot_id: str = "boot-local",
        wall_clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
        mono_clock: Callable[[], int] = time.monotonic_ns,
        format_tts: Optional[bool] = None,
        keepalive_interval_s: float = DEFAULT_KEEPALIVE_INTERVAL_S,
        active_call_registry: Optional[set[str]] = None,
    ) -> None:
        self.llm_provider = llm_provider
        self.sender_gate = sender_gate or SingleOutboundSenderGate(
            wall_clock=wall_clock, mono_clock=mono_clock
        )
        self._db_conn = db_conn
        self._pending_store = pending_check_store or PendingSafetyCheckStore()
        self._server_boot_id = server_boot_id
        self._wall_clock = wall_clock
        self._mono_clock = mono_clock
        self._seen_event_ids: set[str] = set()
        if format_tts is None:
            self._format_tts = os.getenv("MIRA_VOICE_FORMAT_TTS", "").strip().lower() in (
                "1",
                "true",
                "yes",
            )
        else:
            self._format_tts = bool(format_tts)
        self._keepalive_interval_s = float(keepalive_interval_s)
        self._active_calls = (
            active_call_registry if active_call_registry is not None else _ACTIVE_CALL_SOCKETS
        )
        self._active_calls_lock = _ACTIVE_CALL_SOCKETS_LOCK

        if controller is not None:
            self.controller: Optional[IncidentController] = controller
        elif db_conn is not None:
            acl = SQLiteACLStore(db_conn)
            reporting = ReportingService(db_conn, acl)
            self.controller = IncidentController(
                conn=db_conn,
                acl_store=acl,
                reporting=reporting,
                manual_discovery=manual_discovery,
                server_boot_id=server_boot_id,
                wall_clock=wall_clock,
            )
        else:
            self.controller = None

        self.state = LiveCallState(
            wall_start_utc=wall_clock().astimezone(timezone.utc).isoformat(),
            mono_start_ns=mono_clock(),
            last_activity_mono_ns=mono_clock(),
        )
        self._ws_loop: Optional[asyncio.AbstractEventLoop] = None
        self._ws_flush_coro: Optional[Callable[[], Any]] = None

    def emit_typed_edit_bridge(
        self,
        *,
        summary_text: str,
        job_revision: int,
        source_event_id: str,
    ) -> SendDecision:
        """Emit a P2 typed-edit audio bridge and flush it over any active live WebSocket."""
        decision = self.sender_gate.send_typed_edit_bridge(
            summary_text,
            job_revision=job_revision,
            source_event_id=source_event_id,
        )
        if decision.admitted and self._ws_loop is not None and self._ws_flush_coro is not None:
            try:
                if not self._ws_loop.is_closed():
                    asyncio.run_coroutine_threadsafe(self._ws_flush_coro(), self._ws_loop)
            except RuntimeError:
                pass
        return decision

    def _touch_activity(self) -> None:
        self.state.last_activity_mono_ns = self._mono_clock()

    def _sync_state_from_db(self) -> None:
        if self.controller is None or not self.state.job_id:
            return
        inc = self.controller.ledger.get_incident(self.state.job_id)
        if inc is None:
            return
        self.state.safety_tier = inc.safety_tier
        self.state.job_revision = inc.job_revision
        self.state.asset_epoch = inc.asset_epoch
        self.state.safety_version = inc.safety_version
        if inc.confirmed_model:
            self.state.last_equipment = inc.confirmed_model
        elif inc.confirmed_vendor:
            self.state.last_equipment = inc.confirmed_vendor
        self.state.last_fault_code = inc.confirmed_code

    def _is_duplicate_event(self, event_id: Optional[str], event_type: str) -> bool:
        if not event_id:
            return False
        if self.controller is not None:
            is_new = self.controller.record_event_once(
                event_id=event_id,
                job_id=self.state.job_id or "unassigned",
                call_sid=self.state.call_sid,
                event_type=event_type,
            )
            return not is_new
        if event_id in self._seen_event_ids:
            return True
        self._seen_event_ids.add(event_id)
        return False

    def _build_resume_recap(self) -> str:
        self._sync_state_from_db()
        if self.state.safety_tier >= SafetyTier.HAZARD_TERMINAL:
            if self.controller is not None and self.state.job_id:
                return self.controller.build_factual_recap(self.state.job_id)
            return TERMINAL_EMERGENCY_MESSAGE
        parts: list[str] = ["Welcome back."]
        if self.state.safety_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED:
            parts.append(
                "Safety hold remains active; keep equipment isolated before any live check."
            )
        context_bits: list[str] = []
        if self.state.last_equipment:
            context_bits.append(f"equipment {self.state.last_equipment}")
        if self.state.last_fault_code:
            context_bits.append(f"fault {self.state.last_fault_code}")
        if context_bits:
            parts.append("Resuming " + " with ".join(context_bits) + ".")
        if self.state.last_step_summary:
            parts.append(f"Last step: {self.state.last_step_summary}")
        else:
            parts.append("Ready for your next reading or observation.")
        return " ".join(parts)

    def _update_context_from_query(self, query: NormalizedVoiceQuery) -> None:
        if query.equipment_tokens:
            self.state.last_equipment = query.equipment_tokens[0]
        if query.fault_codes:
            self.state.last_fault_code = query.fault_codes[0]

    def _handle_setup(self, event: Mapping[str, Any]) -> dict[str, Any]:
        custom = event.get("customParameters") or {}
        self.state.call_sid = str(event.get("callSid") or self.state.call_sid or "")
        self.state.job_id = str(
            custom.get("job_id")
            or event.get("job_id")
            or self.state.job_id
            or f"job-{uuid.uuid4().hex[:8]}"
        )
        self.state.plant_did = str(custom.get("plant_did") or self.state.plant_did or "")
        self.state.connected = True
        self.state.wall_start_utc = self._wall_clock().astimezone(timezone.utc).isoformat()
        self.state.mono_start_ns = self._mono_clock()

        if self.controller is not None:
            self.controller.load_or_create_incident(
                job_id=self.state.job_id,
                plant_did=self.state.plant_did,
                call_sid=self.state.call_sid or None,
            )
            self._sync_state_from_db()

        return {
            "status": "connected",
            "call_sid": self.state.call_sid,
            "job_id": self.state.job_id,
            "safety_tier": int(self.state.safety_tier),
        }

    def _handle_interrupt(self, event: Mapping[str, Any]) -> dict[str, Any]:
        """AT-03: Preempt active speech immediately via P4 barge-in cancel."""
        stop_corr_id = self.sender_gate.preempt_or_stop(priority=P4, reason="barge_in")
        self.state.barge_in_count += 1
        self.state.speech_generation += 1
        self.state.active_utterance_id = None
        if stop_corr_id:
            self.state.last_stop_correlation_id = stop_corr_id
        utterance_until = str(event.get("utteranceUntilInterrupt") or "")
        if utterance_until:
            self.state.interrupted_utterances.append(utterance_until)
        if event.get("tokensPlayed") is not None:
            try:
                self.state.tokens_played += max(0, int(event["tokensPlayed"]))
            except (TypeError, ValueError):
                pass
        return {
            "status": "interrupted",
            "stop_correlation_id": stop_corr_id,
            "barge_in_count": self.state.barge_in_count,
            "tokens_played": self.state.tokens_played,
        }

    def _handle_tokens_played(self, event: Mapping[str, Any]) -> dict[str, Any]:
        """Record playback progress / confirmation from ConversationRelay."""
        count = 0
        raw_val = event.get("tokensPlayed")
        if raw_val is not None:
            try:
                count = max(0, int(raw_val))
            except (TypeError, ValueError):
                count = 0
        self.state.tokens_played += count
        utt_id = event.get("utteranceId")
        if utt_id:
            self.state.last_tokens_played_utterance_id = str(utt_id)
        return {
            "status": "tokens_played_recorded",
            "tokens_played": self.state.tokens_played,
            "utterance_id": self.state.last_tokens_played_utterance_id,
        }

    def _handle_dtmf(self, event: Mapping[str, Any]) -> dict[str, Any]:
        digit = str(event.get("digit") or "")
        if digit:
            self.state.dtmf_history.append(digit)
        return {"status": "dtmf_recorded", "digit": digit}

    def _handle_error(self, event: Mapping[str, Any]) -> dict[str, Any]:
        """AT-10: Handle ConversationRelay error events fail-closed without dropping state."""
        self.state.error_count += 1
        description = str(event.get("description") or "relay_error")
        self.sender_gate.preempt_or_stop(priority=P4, reason="relay_error")
        decision = self.sender_gate.send_chunks(
            P3,
            [
                "I hit an audio connection error. Your incident context is saved; "
                "please repeat your last observation."
            ],
            reason="relay_error_recovery",
        )
        return {"status": "error_handled", "description": description, "decision": decision}

    def _emit_terminal_emergency(
        self, *, source_event_id: str, message: str, reason: str
    ) -> dict[str, Any]:
        self.state.speech_generation += 1
        self.state.safety_tier = SafetyTier.HAZARD_TERMINAL
        self.state.paused_for_field_work = False
        decision = self.sender_gate.send_chunks(
            P5,
            _split_speech_chunks(message),
            source_event_id=source_event_id,
            reason=reason,
        )
        self.state.active_utterance_id = decision.utterance_id
        return {
            "status": "safety_terminal_hold",
            "safety_tier": int(SafetyTier.HAZARD_TERMINAL),
            "decision": decision,
        }

    def _handle_prompt(self, event: Mapping[str, Any]) -> dict[str, Any]:
        raw_prompt = str(event.get("voicePrompt") or "")
        explicit_event_id = str(event.get("eventId") or "").strip()
        source_event_id = explicit_event_id or f"evt-{uuid.uuid4().hex[:10]}"
        is_partial = event.get("last") is False

        # 1. Deduplicate repeated deliveries (only when an explicit eventId is provided)
        if explicit_event_id and self._is_duplicate_event(explicit_event_id, "prompt"):
            return {"status": "duplicate_ignored", "event_id": explicit_event_id}

        # 2. Partial prompts: ALWAYS screen for terminal emergency BEFORE buffering!
        if is_partial:
            l1_partial = screen_layer1(raw_prompt)
            if l1_partial.observed_tier >= SafetyTier.HAZARD_TERMINAL:
                if self.controller is not None and self.state.job_id:
                    self.controller.screen_input_safety(
                        job_id=self.state.job_id,
                        text=raw_prompt,
                        source_event_id=source_event_id,
                    )
                    self._sync_state_from_db()
                return self._emit_terminal_emergency(
                    source_event_id=source_event_id,
                    message=TERMINAL_EMERGENCY_MESSAGE,
                    reason="partial_terminal_emergency",
                )
            return {"status": "partial_buffered", "voice_prompt": raw_prompt}

        # Preempt any in-flight lower-priority speech when a new finalized prompt arrives
        if self.sender_gate.active_utterance is not None:
            stop_corr = self.sender_gate.preempt_or_stop(
                priority=P4, reason="prompt_during_agent_speech"
            )
            if stop_corr:
                self.state.barge_in_count += 1
                self.state.last_stop_correlation_id = stop_corr

        query = normalize_voice_utterance(raw_prompt)
        self.state.turn_count += 1

        # 3. Safety-first ingress screen BEFORE wait/stop/resume/LLM (persists to SQLite!)
        hold_result = None
        if self.controller is not None and self.state.job_id:
            try:
                hold_result = self.controller.screen_input_safety(
                    job_id=self.state.job_id,
                    text=raw_prompt,
                    source_event_id=source_event_id,
                )
                self._sync_state_from_db()
            except Exception as exc:
                self.state.error_count += 1
                self.state.safety_tier = SafetyTier(
                    max(int(self.state.safety_tier), int(SafetyTier.SAFETY_CHECK_UNRESOLVED))
                )
                decision = self.sender_gate.send_chunks(
                    P3,
                    _split_speech_chunks(
                        "Safety verification failed due to a storage error. "
                        "Withholding actionable guidance; keep equipment isolated."
                    ),
                    source_event_id=source_event_id,
                    reason="safety_check_db_error_fail_closed",
                )
                return {
                    "status": "safety_fail_closed",
                    "safety_tier": int(self.state.safety_tier),
                    "error": str(exc),
                    "decision": decision,
                }
            l1 = hold_result.layer1
        else:
            l1 = screen_layer1(raw_prompt)
            if l1.observed_tier > self.state.safety_tier:
                self.state.safety_tier = l1.observed_tier

        # 4. Terminal emergency (Tier 4): immediate P5 warning, locked incident, ZERO model calls!
        if self.state.safety_tier >= SafetyTier.HAZARD_TERMINAL:
            # Under an already-locked terminal hold, allow ONLY factual recap or call end
            newly_triggered = l1.observed_tier >= SafetyTier.HAZARD_TERMINAL
            if not newly_triggered and IncidentController.is_call_end_request(raw_prompt):
                msg = (
                    "Ending call now. Terminal safety hold remains locked on this incident; "
                    "keep clear of the hazard area."
                )
                return self._emit_terminal_emergency(
                    source_event_id=source_event_id,
                    message=msg,
                    reason="terminal_hold_call_end",
                )
            if not newly_triggered and (
                IncidentController.is_recap_request(raw_prompt)
                or _PASSDOWN_READBACK_COMMAND_RE.search(raw_prompt)
            ):
                recap = (
                    self.controller.build_factual_recap(self.state.job_id)
                    if self.controller is not None and self.state.job_id
                    else TERMINAL_EMERGENCY_MESSAGE
                )
                return self._emit_terminal_emergency(
                    source_event_id=source_event_id,
                    message=recap,
                    reason="terminal_hold_factual_recap",
                )
            return self._emit_terminal_emergency(
                source_event_id=source_event_id,
                message=TERMINAL_EMERGENCY_MESSAGE,
                reason="safety_terminal_emergency",
            )

        # 5. Tier 3 hazard block or verbal unlock attempt: immediate P5 refusal, ZERO model calls!
        if l1.observed_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED or (
            hold_result is not None and hold_result.verbal_unlock_rejected
        ):
            self.state.speech_generation += 1
            decision = self.sender_gate.send_chunks(
                P5,
                _split_speech_chunks(
                    hold_result.response_message
                    if hold_result is not None
                    else HOLD_REFUSAL_MESSAGE
                ),
                source_event_id=source_event_id,
                reason="safety_block",
            )
            self.state.active_utterance_id = decision.utterance_id
            return {
                "status": "safety_blocked",
                "safety_tier": int(self.state.safety_tier),
                "decision": decision,
                "query": query,
            }

        # 6. Bare "Wait" / "Stop" / field hold phrases (ZERO LLM calls)
        if _BARE_WAIT_OR_STOP_RE.match(raw_prompt) or _HOLD_PHRASE_RE.search(query.normalized_text):
            self.state.paused_for_field_work = True
            self.state.speech_generation += 1
            self.sender_gate.preempt_or_stop(priority=P4, reason="wait_or_stop_command")
            if _BARE_WAIT_OR_STOP_RE.match(raw_prompt):
                return {
                    "status": "paused_for_field_work",
                    "reason": "wait_or_stop",
                    "query": query,
                }
            decision = self.sender_gate.send_chunks(
                P1,
                ["Standing by. Say I'm back when you're ready to continue."],
                source_event_id=source_event_id,
                reason="field_hold",
            )
            return {"status": "paused_for_field_work", "decision": decision, "query": query}

        # 7. Seamless "I'm back" resume
        if query.is_resume_phrase:
            self.state.paused_for_field_work = False
            recap = self._build_resume_recap()
            decision = self.sender_gate.send_chunks(
                P1,
                _split_speech_chunks(recap),
                source_event_id=source_event_id,
                reason="resume_after_hold",
            )
            return {"status": "resumed", "recap": recap, "decision": decision, "query": query}

        # 7b. Spoken demo commands (owner pairing, passdown readback, callback recovery code)
        demo_result = self._handle_spoken_demo_command(
            raw_prompt=raw_prompt,
            query=query,
            source_event_id=source_event_id,
        )
        if demo_result is not None:
            return demo_result

        # 8. Equipment extraction, BD-5 3-scope correction & manual discovery
        if self.controller is not None and self.state.job_id:
            inc, _identity, _disc, _corrected = self.controller.process_equipment_and_observations(
                job_id=self.state.job_id,
                utterance=query.normalized_text,
            )
            self._sync_state_from_db()
            pre_asset_epoch = inc.asset_epoch
            pre_safety_version = inc.safety_version
        else:
            self._update_context_from_query(query)
            pre_asset_epoch = self.state.asset_epoch
            pre_safety_version = self.state.safety_version

        # 9. Direct OpenAI turn (OUTSIDE DB transactions; fail-closed, zero fallback)
        self.state.speech_generation += 1
        turn_generation = self.state.speech_generation
        oem_context = ""
        if self.controller is not None and self.state.job_id:
            verified_recs = self.controller.evidence_cache.get_for(
                self.state.job_id, pre_asset_epoch
            )
            if verified_recs:
                snippets = [
                    (
                        f"[{r.entry_id}] {r.vendor} {r.model} {r.fault_code} "
                        f"(pub {r.manual_number} {r.manual_revision} p.{r.printed_page}): "
                        f"{r.summary}"
                    )
                    for r in verified_recs
                ]
                oem_context = " | verified_oem_evidence: " + " ; ".join(snippets)
        prompt_context = (
            f"job={self.state.job_id} equipment={self.state.last_equipment or 'unknown'} "
            f"fault={self.state.last_fault_code or 'unknown'} "
            f"asset_epoch={pre_asset_epoch} "
            f"safety_tier={int(self.state.safety_tier)}"
            f"{oem_context} | utterance: {query.normalized_text}"
        )
        llm_req = LLMRequest(
            job_id=self.state.job_id or "job-unassigned",
            turn_id=f"turn-{self.state.turn_count}",
            prompt_text=prompt_context,
            store=False,
        )
        try:
            llm_resp = self.llm_provider.complete_turn(llm_req)
        except (LLMTimeoutError, LLMProviderError) as exc:
            self.state.error_count += 1
            fail_closed_msg = (
                "The diagnostic model timed out or is unavailable. "
                "Keep equipment isolated and verify the fault code locally before retrying."
            )
            decision = self.sender_gate.send_chunks(
                P3,
                _split_speech_chunks(fail_closed_msg),
                source_event_id=source_event_id,
                reason="llm_fail_closed",
            )
            return {
                "status": "llm_fail_closed",
                "error": str(exc),
                "decision": decision,
                "query": query,
            }

        # Ignore stale answer if superseded while model was running
        if turn_generation != self.state.speech_generation:
            return {"status": "superseded_ignored", "turn_generation": turn_generation}

        reply_text = llm_resp.reply_text

        # 10. Recheck current DB state, Layer-3 safety screen & citations BEFORE transmission!
        if self.controller is not None and self.state.job_id:
            allowed, screened_reply, block_reason = self.controller.screen_outbound_before_speech(
                job_id=self.state.job_id,
                candidate_text=reply_text,
                expected_asset_epoch=pre_asset_epoch,
                expected_safety_version=pre_safety_version,
            )
            self._sync_state_from_db()
            if block_reason == "superseded_by_equipment_change":
                return {"status": "superseded_ignored", "reason": block_reason}
            reply_text = screened_reply
            if not allowed and self.state.safety_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED:
                decision = self.sender_gate.send_chunks(
                    P5,
                    _split_speech_chunks(reply_text),
                    source_event_id=source_event_id,
                    reason=block_reason or "layer3_safety_block",
                )
                self.state.active_utterance_id = decision.utterance_id
                return {
                    "status": "outbound_safety_blocked",
                    "safety_tier": int(self.state.safety_tier),
                    "reason": block_reason,
                    "reply_text": reply_text,
                    "decision": decision,
                    "query": query,
                }
        else:
            out_screen = screen_outbound_reply(reply_text, self.state.safety_tier)
            reply_text = out_screen.final_reply

        if l1.guard_action == "WARN" and l1.message and l1.message not in reply_text:
            reply_text = f"{l1.message} {reply_text}"

        self.state.last_step_summary = reply_text
        decision: SendDecision = self.sender_gate.send_chunks(
            P1,
            _split_speech_chunks(reply_text),
            source_event_id=source_event_id,
            reason="assistant_reply",
        )
        self.state.active_utterance_id = decision.utterance_id
        return {
            "status": "replied",
            "reply_text": reply_text,
            "safety_tier": int(self.state.safety_tier),
            "decision": decision,
            "query": query,
        }

    def _build_passdown_readback(self) -> str:
        """Build a full spoken passdown from authoritative reporting/ledger state."""
        self._sync_state_from_db()
        if self.state.safety_tier >= SafetyTier.HAZARD_TERMINAL:
            if self.controller is not None and self.state.job_id:
                return self.controller.build_factual_recap(self.state.job_id)
            return TERMINAL_EMERGENCY_MESSAGE

        if self.controller is not None and self.state.job_id:
            try:
                snap = self.controller.reporting.build_snapshot(self.state.job_id, ACLRole.OWNER)
            except Exception:
                snap = None
            if snap is not None:
                rel = snap.get("release_state") or {}
                is_confirmed = rel.get("content_confirmation_state") == "confirmed"
                header = snap.get("safety_header") or {}
                rev = header.get("job_revision", self.state.job_revision)
                parts: list[str] = [
                    f"{'Confirmed' if is_confirmed else 'Active'} passdown for job "
                    f"{self.state.job_id}, revision {rev}."
                ]
                if self.state.safety_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED or header.get(
                    "hazard_active"
                ):
                    parts.append(
                        "Safety hold is active; keep equipment isolated and locked out. "
                        "Restart is not authorized."
                    )
                elif self.state.safety_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED:
                    parts.append(
                        "Safety hold remains active; keep equipment isolated before any live check."
                    )
                equip = snap.get("equipment") or {}
                equip_bits = [
                    str(equip.get(k))
                    for k in ("confirmed_vendor", "confirmed_model", "confirmed_code")
                    if equip.get(k)
                ]
                unit = str(equip.get("physical_unit") or "")
                if unit and unit.upper() != "UNCONFIRMED":
                    equip_bits.append(f"unit {unit}")
                if equip_bits:
                    parts.append("Equipment: " + " ".join(equip_bits) + ".")
                obs_list = snap.get("observations") or []
                if obs_list:
                    obs_texts = "; ".join(str(o.get("text", "")).strip() for o in obs_list[:6])
                    parts.append(f"Recorded observations: {obs_texts}.")
                elif self.state.last_step_summary:
                    parts.append(f"Last step: {self.state.last_step_summary}")
                else:
                    parts.append("No active observations recorded yet.")
                return " ".join(parts)

        parts = [f"Active passdown for job {self.state.job_id or 'current'}."]
        if self.state.safety_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED:
            parts.append(
                "Safety hold is active; keep equipment isolated and locked out. "
                "Restart is not authorized."
            )
        elif self.state.safety_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED:
            parts.append(
                "Safety hold remains active; keep equipment isolated before any live check."
            )
        if self.state.last_equipment or self.state.last_fault_code:
            equip_desc = " ".join(
                p for p in (self.state.last_equipment, self.state.last_fault_code) if p
            )
            parts.append(f"Equipment: {equip_desc}.")
        if self.state.last_step_summary:
            parts.append(f"Last step: {self.state.last_step_summary}")
        else:
            parts.append("No active observations recorded yet.")
        return " ".join(parts)

    def _handle_spoken_demo_command(
        self,
        *,
        raw_prompt: str,
        query: NormalizedVoiceQuery,
        source_event_id: str,
    ) -> Optional[dict[str, Any]]:
        """Handle deterministic spoken demo commands without invoking the LLM."""
        if _PAIR_PHONE_COMMAND_RE.search(raw_prompt):
            if self.controller is not None and self.state.job_id:
                cred = self.controller.acl_store.issue_owner_pair_code(
                    job_id=self.state.job_id,
                    plant_did=self.state.plant_did,
                    created_call_sid=self.state.call_sid or None,
                    now=self._wall_clock(),
                )
                code = cred.code
            else:
                code = f"{secrets.randbelow(900000) + 100000}"
            spaced = _format_digits_for_voice(code)
            reply = (
                f"Open the companion guide on your phone and enter owner pairing code {spaced}. "
                f"That code is {spaced}."
            )
            self.state.speech_generation += 1
            decision = self.sender_gate.send_chunks(
                P1,
                _split_speech_chunks(reply),
                source_event_id=source_event_id,
                reason="demo_command_pair_phone",
            )
            self.state.active_utterance_id = decision.utterance_id
            return {
                "status": "command_handled",
                "command": "pair_phone",
                "code": code,
                "reply_text": reply,
                "safety_tier": int(self.state.safety_tier),
                "decision": decision,
                "query": query,
            }

        if _CALLBACK_CODE_COMMAND_RE.search(raw_prompt):
            if self.controller is not None and self.state.job_id:
                cred = self.controller.acl_store.issue_callback_recovery_code(
                    job_id=self.state.job_id,
                    plant_did=self.state.plant_did,
                    created_call_sid=self.state.call_sid or None,
                    now=self._wall_clock(),
                )
                code = cred.code
            else:
                code = f"{secrets.randbelow(900000) + 100000}"
            spaced = _format_digits_for_voice(code)
            reply = (
                f"Your callback recovery code is {spaced}. "
                f"That code is {spaced}. Use it to reconnect to this incident if the call drops."
            )
            self.state.speech_generation += 1
            decision = self.sender_gate.send_chunks(
                P1,
                _split_speech_chunks(reply),
                source_event_id=source_event_id,
                reason="demo_command_callback_code",
            )
            self.state.active_utterance_id = decision.utterance_id
            return {
                "status": "command_handled",
                "command": "callback_code",
                "code": code,
                "reply_text": reply,
                "safety_tier": int(self.state.safety_tier),
                "decision": decision,
                "query": query,
            }

        if _PASSDOWN_READBACK_COMMAND_RE.search(raw_prompt):
            passdown_text = self._build_passdown_readback()
            priority = P5 if self.state.safety_tier >= SafetyTier.HAZARD_TERMINAL else P1
            self.state.speech_generation += 1
            decision = self.sender_gate.send_chunks(
                priority,
                _split_speech_chunks(passdown_text),
                source_event_id=source_event_id,
                reason="demo_command_passdown_readback",
            )
            self.state.active_utterance_id = decision.utterance_id
            return {
                "status": "command_handled",
                "command": "passdown_readback",
                "reply_text": passdown_text,
                "safety_tier": int(self.state.safety_tier),
                "decision": decision,
                "query": query,
            }

        return None

    def _format_ws_text_frame(self, frame: Mapping[str, Any]) -> dict[str, Any]:
        """Convert an internal sender-gate text frame to a ConversationRelay outbound JSON frame."""
        token = str(frame.get("token") or "")
        if self._format_tts and token:
            trailing_space = " " if token.endswith(" ") else ""
            token = format_tts_speech(token.rstrip()) + trailing_space
        priority_val = int(frame.get("priority", int(P1)))
        return {
            "type": "text",
            "token": token,
            "last": bool(frame.get("last")),
            "interruptible": priority_val < int(P5),
        }

    def handle_event(self, event: Mapping[str, Any]) -> dict[str, Any]:
        """Process one inbound ConversationRelay JSON event."""
        self._touch_activity()
        event_type = str(event.get("type") or "").strip().lower()
        if event_type == "setup":
            return self._handle_setup(event)
        if event_type == "prompt":
            return self._handle_prompt(event)
        if event_type == "interrupt":
            return self._handle_interrupt(event)
        if event_type == "tokensplayed":
            return self._handle_tokens_played(event)
        if event_type == "dtmf":
            return self._handle_dtmf(event)
        if event_type == "error":
            return self._handle_error(event)
        return {"status": "ignored", "type": event_type}

    def handle_disconnect(self) -> None:
        """Cleanly close call state on WebSocket disconnect and release active_call_sid."""
        self.state.connected = False
        self.sender_gate.preempt_or_stop(priority=P4, reason="ws_disconnect")
        self.state.active_utterance_id = None
        if self.controller is not None and self.state.job_id:
            try:
                self.controller.clear_active_call(
                    job_id=self.state.job_id,
                    call_sid=self.state.call_sid or None,
                )
            except Exception:
                pass

    async def handle_websocket(
        self,
        websocket: Any,
        *,
        expected_call_sid: Optional[str] = None,
        keepalive_interval_s: Optional[float] = None,
    ) -> None:
        """Async ConversationRelay WebSocket loop with barge-in cancel, 4403/4409, and keepalive."""
        await websocket.accept()
        bound_call_sid = (
            expected_call_sid if expected_call_sid is not None else self.state.call_sid
        ).strip()
        effective_keepalive_s = (
            self._keepalive_interval_s
            if keepalive_interval_s is None
            else float(keepalive_interval_s)
        )
        acquired_call_sid: Optional[str] = None
        emitted_cursor = len(self.sender_gate.emitted_frames)
        send_lock = asyncio.Lock()
        in_flight_task: Optional[asyncio.Task[None]] = None
        keepalive_task: Optional[asyncio.Task[None]] = None

        def _try_acquire_call_sid(call_sid: str) -> bool:
            nonlocal acquired_call_sid
            if not call_sid:
                return True
            if acquired_call_sid == call_sid:
                return True
            with self._active_calls_lock:
                if call_sid in self._active_calls:
                    return False
                if acquired_call_sid:
                    self._active_calls.discard(acquired_call_sid)
                self._active_calls.add(call_sid)
                acquired_call_sid = call_sid
                return True

        async def _flush_outbound() -> None:
            nonlocal emitted_cursor
            async with send_lock:
                new_frames: Sequence[dict[str, Any]] = self.sender_gate.emitted_frames[
                    emitted_cursor:
                ]
                emitted_cursor = len(self.sender_gate.emitted_frames)
                for frame in new_frames:
                    if frame.get("type") == "text":
                        await websocket.send_text(json.dumps(self._format_ws_text_frame(frame)))

        async def _cancel_in_flight() -> None:
            nonlocal in_flight_task
            if in_flight_task is not None and not in_flight_task.done():
                in_flight_task.cancel()
                try:
                    await in_flight_task
                except asyncio.CancelledError:
                    pass
                in_flight_task = None

        async def _run_prompt_turn(prompt_event: Mapping[str, Any]) -> None:
            try:
                await asyncio.to_thread(self.handle_event, prompt_event)
                await _flush_outbound()
            except asyncio.CancelledError:
                return

        async def _keepalive_loop() -> None:
            while True:
                await asyncio.sleep(effective_keepalive_s)
                self.state.keepalive_pings_sent += 1
                ping_fn = getattr(websocket, "ping", None) or getattr(websocket, "send_ping", None)
                if callable(ping_fn):
                    res = ping_fn()
                    if asyncio.iscoroutine(res):
                        await res

        try:
            self._ws_loop = asyncio.get_running_loop()
            self._ws_flush_coro = _flush_outbound
            if bound_call_sid and not _try_acquire_call_sid(bound_call_sid):
                await websocket.close(code=4409, reason="duplicate_call_sid")
                return

            if effective_keepalive_s > 0:
                keepalive_task = asyncio.create_task(_keepalive_loop())

            while True:
                raw_msg = await websocket.receive_text()
                event = json.loads(raw_msg)
                event_type = str(event.get("type") or "").strip().lower()

                if event_type == "setup":
                    setup_call_sid = str(event.get("callSid") or "").strip()
                    if bound_call_sid and setup_call_sid and setup_call_sid != bound_call_sid:
                        await websocket.close(code=4403, reason="call_sid_mismatch")
                        return
                    effective_sid = setup_call_sid or bound_call_sid
                    if effective_sid and not _try_acquire_call_sid(effective_sid):
                        await websocket.close(code=4409, reason="duplicate_call_sid")
                        return
                    self.handle_event(event)
                    await _flush_outbound()
                    continue

                if event_type == "interrupt":
                    self.handle_event(event)
                    await _cancel_in_flight()
                    await _flush_outbound()
                    continue

                if event_type == "prompt":
                    await _cancel_in_flight()
                    in_flight_task = asyncio.create_task(_run_prompt_turn(event))
                    continue

                self.handle_event(event)
                await _flush_outbound()
        except Exception:
            pass
        finally:
            self._ws_loop = None
            self._ws_flush_coro = None
            if keepalive_task is not None and not keepalive_task.done():
                keepalive_task.cancel()
                try:
                    await keepalive_task
                except asyncio.CancelledError:
                    pass
            await _cancel_in_flight()
            if acquired_call_sid:
                with self._active_calls_lock:
                    self._active_calls.discard(acquired_call_sid)
            self.handle_disconnect()
