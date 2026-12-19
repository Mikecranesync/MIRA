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

from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.incident_controller import IncidentController, ManualDiscoveryProvider
from mira_voice.interfaces import LLMProvider, LLMRequest, SafetyTier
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

_HOLD_PHRASE_RE = re.compile(
    r"\b(?:hold\s+on|give\s+me\s+a\s+(?:sec|second|minute|moment)"
    r"|one\s+(?:sec|second|minute|moment)|be\s+right\s+back|hang\s+on"
    r"|let\s+me\s+check\s+the\s+panel)\b",
    re.IGNORECASE,
)

_BARE_WAIT_OR_STOP_RE = re.compile(
    r"^\s*(?:wait|stop|hold|pause)(?:\s+(?:a\s+sec|a\s+second|a\s+minute|one\s+sec|please))?\s*[!?.]*\s*$",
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
            if not newly_triggered and IncidentController.is_recap_request(raw_prompt):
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
        prompt_context = (
            f"job={self.state.job_id} equipment={self.state.last_equipment or 'unknown'} "
            f"fault={self.state.last_fault_code or 'unknown'} "
            f"asset_epoch={pre_asset_epoch} "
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
