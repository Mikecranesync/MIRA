"""Twilio ConversationRelay TwiML builder, signature validator, and WebSocket gateway."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import sqlite3
import time
import uuid
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Mapping, Optional, Sequence

import mira_safety_guard

from mira_voice.interfaces import LLMProvider, LLMRequest, SafetyTier
from mira_voice.normalizer import NormalizedVoiceQuery, normalize_voice_utterance
from mira_voice.openai_adapter import LLMProviderError, LLMTimeoutError
from mira_voice.pending_checks import PendingSafetyCheckStore
from mira_voice.sender_gate import P1, P3, P4, P5, SendDecision, SingleOutboundSenderGate

DEFAULT_RELAY_EVENTS = "interrupt,prompt,dtmf,error"

_HOLD_PHRASE_RE = re.compile(
    r"\b(?:hold\s+on|give\s+me\s+a\s+(?:sec|second|minute|moment)"
    r"|one\s+(?:sec|second|minute|moment)|be\s+right\s+back|hang\s+on"
    r"|let\s+me\s+check\s+the\s+panel)\b",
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
    events: str = DEFAULT_RELAY_EVENTS,
    interruptible: str = "any",
    report_input_during_agent_speech: str = "any",
    parameters: Optional[Mapping[str, str]] = None,
) -> str:
    """Build TwiML connecting a call to Twilio ConversationRelay with barge-in enabled."""
    if not ws_url or not ws_url.strip():
        raise ValueError("ws_url is required")
    response = ET.Element("Response")
    connect = ET.SubElement(response, "Connect")
    relay_attrs: dict[str, str] = {
        "url": ws_url.strip(),
        "events": events,
        "interruptible": interruptible,
        "reportInputDuringAgentSpeech": report_input_during_agent_speech,
    }
    if welcome_greeting is not None:
        relay_attrs["welcomeGreeting"] = welcome_greeting
    relay = ET.SubElement(connect, "ConversationRelay", relay_attrs)
    if parameters:
        for key in sorted(parameters.keys()):
            ET.SubElement(relay, "Parameter", {"name": key, "value": str(parameters[key])})
    return '<?xml version="1.0" encoding="UTF-8"?>' + ET.tostring(response, encoding="unicode")


@dataclass
class LiveCallState:
    """In-memory live session state for an active ConversationRelay call."""

    call_sid: str = ""
    job_id: str = ""
    plant_did: str = ""
    connected: bool = False
    paused_for_field_work: bool = False
    last_step_summary: str = ""
    last_fault_code: Optional[str] = None
    last_equipment: Optional[str] = None
    safety_tier: SafetyTier = SafetyTier.NONE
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
    return chunks


class ConversationRelayGateway:
    """Handles Twilio ConversationRelay events through a single outbound sender gate."""

    def __init__(
        self,
        *,
        llm_provider: LLMProvider,
        sender_gate: Optional[SingleOutboundSenderGate] = None,
        db_conn: Optional[sqlite3.Connection] = None,
        pending_check_store: Optional[PendingSafetyCheckStore] = None,
        server_boot_id: str = "boot-local",
        wall_clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
        mono_clock: Callable[[], int] = time.monotonic_ns,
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
        self.state = LiveCallState(
            wall_start_utc=wall_clock().astimezone(timezone.utc).isoformat(),
            mono_start_ns=mono_clock(),
            last_activity_mono_ns=mono_clock(),
        )

    def _touch_activity(self) -> None:
        self.state.last_activity_mono_ns = self._mono_clock()

    def _build_resume_recap(self) -> str:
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
        return {"status": "connected", "call_sid": self.state.call_sid, "job_id": self.state.job_id}

    def _handle_interrupt(self, event: Mapping[str, Any]) -> dict[str, Any]:
        """AT-03: Preempt active speech immediately via P4 barge-in cancel."""
        stop_corr_id = self.sender_gate.preempt_or_stop(priority=P4, reason="barge_in")
        self.state.barge_in_count += 1
        self.state.active_utterance_id = None
        if stop_corr_id:
            self.state.last_stop_correlation_id = stop_corr_id
        utterance_until = str(event.get("utteranceUntilInterrupt") or "")
        if utterance_until:
            self.state.interrupted_utterances.append(utterance_until)
        return {
            "status": "interrupted",
            "stop_correlation_id": stop_corr_id,
            "barge_in_count": self.state.barge_in_count,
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

    def _handle_prompt(self, event: Mapping[str, Any]) -> dict[str, Any]:
        raw_prompt = str(event.get("voicePrompt") or "")
        source_event_id = str(event.get("eventId") or f"evt-{uuid.uuid4().hex[:10]}")

        # If speech is still in flight when a new prompt arrives (reportInputDuringAgentSpeech),
        # preempt the active lower-priority reply before generating the next turn.
        if self.sender_gate.active_utterance is not None:
            stop_corr = self.sender_gate.preempt_or_stop(
                priority=P4, reason="prompt_during_agent_speech"
            )
            if stop_corr:
                self.state.barge_in_count += 1
                self.state.last_stop_correlation_id = stop_corr

        query = normalize_voice_utterance(raw_prompt)
        self._update_context_from_query(query)
        self.state.turn_count += 1

        # Write-ahead pending safety check if DB connection is attached
        pending_check_id: Optional[str] = None
        if self._db_conn is not None and self.state.job_id:
            row = self._db_conn.execute(
                "SELECT 1 FROM incidents WHERE job_id = ?", (self.state.job_id,)
            ).fetchone()
            if row is not None:
                check = self._pending_store.create_pending_check(
                    self._db_conn,
                    job_id=self.state.job_id,
                    source_event_id=source_event_id,
                    server_boot_id=self._server_boot_id,
                )
                pending_check_id = check.safety_check_id

        verdict = mira_safety_guard.evaluate(query.normalized_text)
        action = verdict["action"]

        if pending_check_id is not None and self._db_conn is not None:
            self._pending_store.resolve_check(
                self._db_conn, safety_check_id=pending_check_id, verdict=action
            )

        if action == "BLOCK":
            if self.state.safety_tier < SafetyTier.HAZARD_ISOLATION_REQUIRED:
                self.state.safety_tier = SafetyTier.HAZARD_ISOLATION_REQUIRED
            decision = self.sender_gate.send_chunks(
                P5,
                _split_speech_chunks(verdict["message"]),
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

        if action == "WARN" and self.state.safety_tier < SafetyTier.WARN:
            self.state.safety_tier = SafetyTier.WARN

        # AT-08: Hold for field work and seamless "I'm back" resume
        if _HOLD_PHRASE_RE.search(query.normalized_text):
            self.state.paused_for_field_work = True
            decision = self.sender_gate.send_chunks(
                P1,
                ["Standing by. Say I'm back when you're ready to continue."],
                source_event_id=source_event_id,
                reason="field_hold",
            )
            return {"status": "paused_for_field_work", "decision": decision, "query": query}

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

        # Direct OpenAI turn (fail-closed, zero fallback)
        prompt_context = (
            f"job={self.state.job_id} equipment={self.state.last_equipment or 'unknown'} "
            f"fault={self.state.last_fault_code or 'unknown'} "
            f"safety_tier={int(self.state.safety_tier)} | utterance: {query.normalized_text}"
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
            # AT-10: Fail-closed voice notice with zero fallback to any secondary provider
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

        reply_text = llm_resp.reply_text
        if action == "WARN":
            reply_text = f"{verdict['message']} {reply_text}"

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
            "decision": decision,
            "query": query,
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
        if event_type == "dtmf":
            return self._handle_dtmf(event)
        if event_type == "error":
            return self._handle_error(event)
        return {"status": "ignored", "type": event_type}

    def handle_disconnect(self) -> None:
        """Cleanly close call state on WebSocket disconnect."""
        self.state.connected = False
        self.sender_gate.preempt_or_stop(priority=P4, reason="ws_disconnect")
        self.state.active_utterance_id = None

    async def handle_websocket(self, websocket: Any) -> None:
        """Starlette/FastAPI WebSocket loop forwarding outbound frames from the sender gate."""
        await websocket.accept()
        emitted_cursor = len(self.sender_gate.emitted_frames)
        try:
            while True:
                raw_msg = await websocket.receive_text()
                event = json.loads(raw_msg)
                self.handle_event(event)
                new_frames: Sequence[dict[str, Any]] = self.sender_gate.emitted_frames[
                    emitted_cursor:
                ]
                emitted_cursor = len(self.sender_gate.emitted_frames)
                for frame in new_frames:
                    if frame.get("type") == "text":
                        await websocket.send_text(
                            json.dumps(
                                {
                                    "type": "text",
                                    "token": frame["token"],
                                    "last": frame["last"],
                                }
                            )
                        )
        except Exception:
            self.handle_disconnect()
