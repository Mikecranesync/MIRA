"""Dedicated /integrated/relay Twilio ConversationRelay WebSocket handler.

Reuses existing Layer-1 safety enforcement (`screen_layer1`, `screen_outbound_reply`),
OEM fixture lookup (`OEMKnowledgeStore`), `IncidentController`, `format_tts_speech`,
and `LLMProvider` (`OfflineOpenAIDouble` in $0 offline mode), while honoring
integrated `sheet_ack` readiness gating and pushing live updates to `/integrated/field`.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Optional, Sequence

from fastapi import WebSocket, WebSocketDisconnect

from mira_voice.incident_controller import IncidentController
from mira_voice.integrated.auth import IntegratedAuthContext
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.nameplate import NameplateAnalysis
from mira_voice.integrated.sessions import IntegratedSessionService
from mira_voice.integrated.voice_commands import (
    ManualEmailSender,
    OfflineManualEmailSender,
    VoiceCommand,
    parse_voice_command,
)
from mira_voice.integrated.ws_field import IntegratedFieldBroker
from mira_voice.interfaces import EvidenceProvider, LLMProvider, LLMRequest, SafetyTier
from mira_voice.normalizer import normalize_voice_utterance
from mira_voice.oem_knowledge import OEMCitation, OEMKnowledgeStore
from mira_voice.safety_enforcer import (
    HOLD_REFUSAL_MESSAGE,
    TERMINAL_EMERGENCY_MESSAGE,
    screen_layer1,
    screen_outbound_reply,
)
from mira_voice.ws_gateway import format_tts_speech

SETUP_TIMEOUT_S = 10.0
DEFAULT_RELAY_MAX_DURATION_S = 660.0
SHEET_WAIT_HOLD_MESSAGE = (
    "Syncing your live field sheet now. Please wait before performing procedural steps."
)
CORRECTION_FENCE_HOLD_MESSAGE = (
    "Equipment correction is pending verification on your field sheet. "
    "Procedural guidance is paused until confirmed."
)
MAX_DURATION_REACHED_MESSAGE = (
    "Maximum call duration time limit reached to protect your budget cap. "
    "Ending this call now. Please follow your site safety procedures."
)
POST_HANDSHAKE_GREETING_MESSAGE = (
    "Hello, this is MIRA Service Manager. Your live field sheet is synced. "
    "Always follow your site lockout and safety procedures. "
    "What equipment or fault are we looking at?"
)


@dataclass
class ConnectedRelayCall:
    websocket: WebSocket
    attempt_id: str
    session_id: str
    tenant_id: str
    user_id: str
    device_id: str
    job_id: str
    call_sid: str
    escalation_seq: int = 0
    greeting_sent: bool = False
    active_photo_context: Optional[dict[str, Any]] = None


def _match_oem_citations(oem_store: EvidenceProvider, text: str) -> list[OEMCitation]:
    """Match verified public OEM citations from utterance tokens (never fabricates)."""
    if not isinstance(oem_store, OEMKnowledgeStore):
        return []
    norm = normalize_voice_utterance(text)
    norm_codes = {c.upper() for c in norm.fault_codes}
    norm_equip = {t.lower() for t in norm.equipment_tokens}
    lower = f"{text} {norm.normalized_text}".lower()
    upper = f"{text} {norm.normalized_text}".upper()
    scored: list[tuple[int, OEMCitation]] = []
    for cit in oem_store.list_citations():
        score = 0
        code_upper = cit.fault_code.upper()
        if code_upper and code_upper != "SAFETY_ELECTRICAL":
            if code_upper in upper or code_upper in norm_codes:
                score += 4
        model_tokens = [t for t in re.split(r"[^a-z0-9]+", cit.model.lower()) if len(t) >= 3]
        if any(tok in lower or tok in norm_equip for tok in model_tokens):
            score += 2
        if cit.manufacturer.lower().split()[0] in lower:
            score += 1
        if score >= 3:
            scored.append((score, cit))
    scored.sort(key=lambda item: (-item[0], item[1].entry_id))
    return [c for _, c in scored[:3]]


def _format_citation_for_field(
    cit: OEMCitation, *, asset_epoch: int, fact_epoch: int
) -> dict[str, Any]:
    digest = hashlib.sha256(
        f"{cit.entry_id}:{cit.publication_id}:{cit.revision}:{cit.page_number}".encode("utf-8")
    ).hexdigest()[:16]
    return {
        "id": cit.entry_id,
        "model": f"{cit.manufacturer} {cit.model}",
        "edition": f"{cit.publication_id} {cit.revision}",
        "documentHash": digest,
        "pageLabel": f"p. {cit.page_number}",
        "title": f"{cit.model} {cit.fault_code} — {cit.publication_id}",
        "available": True,
        "excerpt": cit.original_cited_summary,
        "safetyNotes": cit.safety_notes,
        "faultCode": cit.fault_code,
        "officialPublicUrl": cit.official_public_url,
        "assetEpoch": asset_epoch,
        "effectiveFactEpoch": fact_epoch,
    }


class IntegratedRelayBroker:
    """Manages `/integrated/relay` ConversationRelay WebSockets bound to integrated attempts."""

    def __init__(
        self,
        *,
        ledger: IntegratedLedger,
        sessions: IntegratedSessionService,
        field_broker: IntegratedFieldBroker,
        llm_provider: LLMProvider,
        oem_store: EvidenceProvider,
        controller: Optional[IncidentController] = None,
        manual_email_sender: Optional[ManualEmailSender] = None,
        max_duration_seconds: float = DEFAULT_RELAY_MAX_DURATION_S,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._ledger = ledger
        self._sessions = sessions
        self._field_broker = field_broker
        self._llm = llm_provider
        self._oem_store = oem_store
        self._controller = controller
        self._manual_email_sender: ManualEmailSender = (
            manual_email_sender if manual_email_sender is not None else OfflineManualEmailSender()
        )
        self.max_duration_seconds = float(max_duration_seconds)
        self._clock = clock
        self._relays: dict[str, ConnectedRelayCall] = {}

    def _utc_iso(self) -> str:
        return (
            self._clock()
            .astimezone(timezone.utc)
            .replace(microsecond=0)
            .isoformat()
            .replace("+00:00", "Z")
        )

    def _find_relay_by_session(self, session_id: str) -> Optional[ConnectedRelayCall]:
        for relay in self._relays.values():
            if relay.session_id == session_id:
                return relay
        return None

    async def maybe_send_greeting(self, session_id: str) -> bool:
        """Send MIRA's greeting exactly once after both relay setup and valid sheet_ack."""
        relay = self._find_relay_by_session(session_id)
        if relay is None or relay.greeting_sent:
            return False

        snap = self._ledger.get_snapshot(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            session_id=relay.session_id,
        )
        if not self._field_broker.has_valid_sheet_ack(session_id=session_id, snap=snap):
            return False
        if str(snap.get("effective_hold") or "") != "NONE":
            return False
        if bool(snap.get("unresolved_correction_fence")):
            return False

        relay.greeting_sent = True
        greeting_text = POST_HANDSHAKE_GREETING_MESSAGE
        iso_ts = self._utc_iso()
        try:
            await relay.websocket.send_json(
                {
                    "type": "text",
                    "token": greeting_text,
                    "last": True,
                    "interruptible": True,
                }
            )
        except Exception:
            self._relays.pop(relay.attempt_id, None)
            return False

        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message={
                "type": "greeting_ready",
                "session_id": session_id,
                "job_id": relay.job_id,
                "text": greeting_text,
                "ts": iso_ts,
            },
        )
        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message={
                "type": "transcript",
                "turn_id": f"greeting-{session_id}",
                "session_id": session_id,
                "job_id": relay.job_id,
                "speaker": "mira",
                "text": greeting_text,
                "final": True,
                "ts": iso_ts,
                "citations": [],
            },
        )
        return True

    async def inject_photo_context(
        self,
        *,
        tenant_id: str,
        job_id: str,
        analysis: NameplateAnalysis,
        citations: Sequence[dict[str, Any]],
        photo_analysis_event: Optional[dict[str, Any]] = None,
    ) -> bool:
        """Store uploaded nameplate context on active relays and optionally speak verified fault."""
        cit_list = list(citations)
        photo_ctx = {
            "vendor": analysis.vendor,
            "model": analysis.model,
            "catalog_number": analysis.catalog_number,
            "fault_code": analysis.fault_code,
            "citations": cit_list,
        }
        matching_relays = [
            relay
            for relay in list(self._relays.values())
            if relay.tenant_id == tenant_id and relay.job_id == job_id
        ]
        for relay in matching_relays:
            relay.active_photo_context = photo_ctx

        has_actionable_finding = bool(analysis.fault_code) or bool(cit_list)
        speakable_relays: list[ConnectedRelayCall] = []
        if has_actionable_finding and matching_relays:
            snap = self._ledger.get_snapshot(tenant_id=tenant_id, job_id=job_id)
            if str(snap.get("effective_hold") or "") == "NONE" and not bool(
                snap.get("unresolved_correction_fence")
            ):
                for relay in matching_relays:
                    if self._field_broker.has_valid_sheet_ack(
                        session_id=relay.session_id, snap=snap
                    ):
                        speakable_relays.append(relay)

        will_speak = len(speakable_relays) > 0
        if photo_analysis_event is not None:
            event_payload = dict(photo_analysis_event)
            event_payload["spoken"] = will_speak
            await self._field_broker.broadcast_to_job(
                tenant_id=tenant_id,
                job_id=job_id,
                message=event_payload,
            )

        if not will_speak:
            return False

        equip_parts = [p for p in (analysis.vendor, analysis.model) if p]
        equip_label = " ".join(equip_parts) or "the uploaded drive"
        if cit_list:
            top = cit_list[0]
            raw_speech = (
                f"I see {equip_label} showing fault {top.get('faultCode') or analysis.fault_code} "
                f"from your nameplate photo. Per {top.get('edition')} {top.get('pageLabel')}, "
                f"{top.get('excerpt')}"
            )
        else:
            raw_speech = (
                f"I see {equip_label} showing fault {analysis.fault_code} "
                "from your nameplate photo. "
                "Follow your site lockout and safety procedures before inspecting the drive."
            )

        out_screen = screen_outbound_reply(raw_speech, SafetyTier.NONE)
        spoken_text = format_tts_speech(out_screen.final_reply)
        iso_ts = self._utc_iso()

        actually_spoke = False
        first_session_id = speakable_relays[0].session_id
        for relay in speakable_relays:
            try:
                await relay.websocket.send_json(
                    {
                        "type": "text",
                        "token": spoken_text,
                        "last": True,
                        "interruptible": True,
                    }
                )
                actually_spoke = True
            except Exception:
                self._relays.pop(relay.attempt_id, None)

        if actually_spoke:
            await self._field_broker.broadcast_to_job(
                tenant_id=tenant_id,
                job_id=job_id,
                message={
                    "type": "transcript",
                    "turn_id": f"photo-{uuid.uuid4().hex[:10]}",
                    "session_id": first_session_id,
                    "job_id": job_id,
                    "speaker": "mira",
                    "text": spoken_text,
                    "final": True,
                    "ts": iso_ts,
                    "citations": cit_list,
                },
            )
        return actually_spoke

    async def notify_job_suppressed(
        self,
        *,
        tenant_id: str,
        job_id: str,
        reason: str,
        speak_message: Optional[str] = None,
    ) -> int:
        """Send immediate ConversationRelay `clear` (+ optional non-interruptible notice)."""
        notified = 0
        for aid, relay in list(self._relays.items()):
            if relay.tenant_id == tenant_id and relay.job_id == job_id:
                try:
                    await relay.websocket.send_json({"type": "clear"})
                    if speak_message:
                        await relay.websocket.send_json(
                            {
                                "type": "text",
                                "token": speak_message,
                                "last": True,
                                "interruptible": False,
                            }
                        )
                    notified += 1
                except Exception:
                    self._relays.pop(aid, None)
        return notified

    async def handle_websocket(self, websocket: WebSocket) -> None:
        await websocket.accept()
        try:
            raw_setup = await asyncio.wait_for(websocket.receive_text(), timeout=SETUP_TIMEOUT_S)
            setup = json.loads(raw_setup)
        except Exception:
            await websocket.close(code=1008, reason="setup_timeout_or_invalid_frame")
            return

        if not isinstance(setup, dict) or setup.get("type") != "setup":
            await websocket.close(code=1008, reason="setup_frame_required")
            return

        params = setup.get("customParameters") or {}
        if not isinstance(params, dict):
            params = {}
        attempt_id = str(params.get("attempt_id") or "")
        call_sid = str(setup.get("callSid") or params.get("call_sid") or "")

        meta = self._sessions.lookup_bound_attempt_for_relay(
            attempt_id=attempt_id,
            call_sid=call_sid,
        )
        if meta is None:
            await websocket.close(code=1008, reason="unbound_or_invalid_attempt")
            return

        relay = ConnectedRelayCall(
            websocket=websocket,
            attempt_id=meta["attempt_id"],
            session_id=meta["session_id"],
            tenant_id=meta["tenant_id"],
            user_id=meta["user_id"],
            device_id=meta["authenticated_device_id"],
            job_id=meta["job_id"],
            call_sid=meta["call_sid"],
        )
        self._relays[relay.attempt_id] = relay
        await self.maybe_send_greeting(relay.session_id)

        async def _watchdog() -> None:
            if self.max_duration_seconds <= 0:
                return
            try:
                await asyncio.sleep(self.max_duration_seconds)
                await websocket.send_json({"type": "clear"})
                await websocket.send_json(
                    {
                        "type": "text",
                        "token": MAX_DURATION_REACHED_MESSAGE,
                        "last": True,
                        "interruptible": False,
                    }
                )
                await websocket.close(code=1000, reason="max_duration_reached")
            except asyncio.CancelledError:
                return
            except Exception:
                return

        watchdog_task = asyncio.create_task(_watchdog())
        try:
            while True:
                raw_msg = await websocket.receive_text()
                try:
                    msg = json.loads(raw_msg)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue

                mtype = msg.get("type")
                if mtype == "interrupt":
                    await websocket.send_json({"type": "clear"})
                elif mtype == "dtmf":
                    digit = str(msg.get("digit") or "")
                    if digit == "0":
                        await websocket.send_json({"type": "clear"})
                        await websocket.send_json(
                            {
                                "type": "text",
                                "token": (
                                    "Use the on-screen human escalation button to reach your "
                                    "site supervisor or plant control."
                                ),
                                "last": True,
                                "interruptible": False,
                            }
                        )
                elif mtype == "prompt":
                    should_close = await self._handle_prompt(relay, msg)
                    if should_close:
                        break
        except WebSocketDisconnect:
            pass
        finally:
            watchdog_task.cancel()
            try:
                await watchdog_task
            except asyncio.CancelledError:
                pass
            self._relays.pop(relay.attempt_id, None)
            self._sessions.settle_relay_disconnect(
                attempt_id=relay.attempt_id,
                call_sid=relay.call_sid,
            )

    def _resolve_verified_job_citation(self, snap: dict[str, Any]) -> Optional[dict[str, Any]]:
        """Resolve verified OEM citation from persisted job citations or confirmed equipment."""
        existing = snap.get("citations") or []
        if existing and isinstance(existing[0], dict):
            return existing[0]

        vendor = str(snap.get("confirmed_vendor") or "").strip()
        model = str(snap.get("confirmed_model") or "").strip()
        code = str(snap.get("confirmed_code") or "").strip()
        if vendor and model and code and isinstance(self._oem_store, OEMKnowledgeStore):
            found = self._oem_store.lookup_citation(vendor, model, code)
            if found is not None:
                formatted = _format_citation_for_field(
                    found,
                    asset_epoch=int(snap["asset_epoch"]),
                    fact_epoch=int(snap["fact_epoch"]),
                )
                self._ledger.upsert_job_citations(
                    tenant_id=str(snap["tenant"]),
                    job_id=str(snap["job"]),
                    citations=[formatted],
                )
                return formatted
        return None

    async def _execute_end_call_command(
        self, relay: ConnectedRelayCall, utterance: str
    ) -> bool:
        turn_base = uuid.uuid4().hex[:10]
        iso_ts = self._utc_iso()
        closing_text = (
            "Ending the call now. Please follow your site lockout and safety procedures."
        )
        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message={
                "type": "transcript",
                "turn_id": f"tech-{turn_base}",
                "session_id": relay.session_id,
                "job_id": relay.job_id,
                "speaker": "technician",
                "text": utterance,
                "final": True,
                "ts": iso_ts,
                "citations": [],
            },
        )
        await relay.websocket.send_json(
            {
                "type": "text",
                "token": closing_text,
                "last": True,
                "interruptible": False,
            }
        )
        await relay.websocket.send_json({"type": "end"})
        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message={
                "type": "voice_command",
                "command": "end_call",
                "session_id": relay.session_id,
                "job_id": relay.job_id,
                "status": "executed",
                "message": closing_text,
                "ts": iso_ts,
            },
        )
        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message={
                "type": "transcript",
                "turn_id": f"mira-{turn_base}",
                "session_id": relay.session_id,
                "job_id": relay.job_id,
                "speaker": "mira",
                "text": closing_text,
                "final": True,
                "ts": iso_ts,
                "citations": [],
            },
        )
        try:
            await relay.websocket.close(code=1000, reason="voice_command_end_call")
        except Exception:
            pass
        return True

    async def _execute_voice_command(
        self,
        relay: ConnectedRelayCall,
        cmd: VoiceCommand,
        utterance: str,
        snap: dict[str, Any],
    ) -> None:
        turn_base = uuid.uuid4().hex[:10]
        iso_ts = self._utc_iso()
        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message={
                "type": "transcript",
                "turn_id": f"tech-{turn_base}",
                "session_id": relay.session_id,
                "job_id": relay.job_id,
                "speaker": "technician",
                "text": utterance,
                "final": True,
                "ts": iso_ts,
                "citations": [],
            },
        )

        if cmd.command == "set_audio_route":
            route = cmd.route or "speaker"
            confirm_text = f"Switching audio route to {route}."
            await self._field_broker.broadcast_to_job(
                tenant_id=relay.tenant_id,
                job_id=relay.job_id,
                message={
                    "type": "voice_command",
                    "command": "set_audio_route",
                    "route": route,
                    "session_id": relay.session_id,
                    "job_id": relay.job_id,
                    "status": "executed",
                    "message": confirm_text,
                    "ts": iso_ts,
                },
            )
            await self._field_broker.broadcast_to_job(
                tenant_id=relay.tenant_id,
                job_id=relay.job_id,
                message={
                    "type": "transcript",
                    "turn_id": f"mira-{turn_base}",
                    "session_id": relay.session_id,
                    "job_id": relay.job_id,
                    "speaker": "mira",
                    "text": confirm_text,
                    "final": True,
                    "ts": iso_ts,
                    "citations": [],
                },
            )
            await relay.websocket.send_json(
                {
                    "type": "text",
                    "token": confirm_text,
                    "last": True,
                    "interruptible": True,
                }
            )
            return

        if cmd.command == "email_manual":
            citation = self._resolve_verified_job_citation(snap)
            if citation is not None:
                res = self._manual_email_sender.send_manual(
                    tenant_id=relay.tenant_id,
                    user_id=relay.user_id,
                    job_id=relay.job_id,
                    citation=citation,
                )
                vc_status = res.status
                confirm_text = res.message
                turn_citations = [citation]
            else:
                vc_status = "no_citation"
                confirm_text = (
                    "No verified OEM manual is attached to this job yet. "
                    "Share the drive model and fault code or snap a nameplate photo first."
                )
                turn_citations = []

            await self._field_broker.broadcast_to_job(
                tenant_id=relay.tenant_id,
                job_id=relay.job_id,
                message={
                    "type": "voice_command",
                    "command": "email_manual",
                    "session_id": relay.session_id,
                    "job_id": relay.job_id,
                    "status": vc_status,
                    "citation": citation,
                    "message": confirm_text,
                    "ts": iso_ts,
                },
            )
            await self._field_broker.broadcast_to_job(
                tenant_id=relay.tenant_id,
                job_id=relay.job_id,
                message={
                    "type": "transcript",
                    "turn_id": f"mira-{turn_base}",
                    "session_id": relay.session_id,
                    "job_id": relay.job_id,
                    "speaker": "mira",
                    "text": confirm_text,
                    "final": True,
                    "ts": iso_ts,
                    "citations": turn_citations,
                },
            )
            await relay.websocket.send_json(
                {
                    "type": "text",
                    "token": confirm_text,
                    "last": True,
                    "interruptible": True,
                }
            )

    async def _handle_prompt(self, relay: ConnectedRelayCall, msg: dict[str, Any]) -> bool:
        utterance = str(msg.get("voicePrompt") or "").strip()
        is_last = bool(msg.get("last", True))
        if not utterance:
            return False

        # 1. Layer-1 safety screen ALWAYS runs first (even on partial non-final frames).
        l1 = screen_layer1(utterance)
        if l1.observed_tier >= SafetyTier.HAZARD_TERMINAL:
            await relay.websocket.send_json({"type": "clear"})
            await relay.websocket.send_json(
                {
                    "type": "text",
                    "token": TERMINAL_EMERGENCY_MESSAGE,
                    "last": True,
                    "interruptible": False,
                }
            )
            snap = self._ledger.get_snapshot(tenant_id=relay.tenant_id, job_id=relay.job_id)
            relay.escalation_seq += 1
            auth = IntegratedAuthContext(
                tenant_id=relay.tenant_id,
                user_id=relay.user_id,
                authenticated_device_id=relay.device_id,
                site_id=str(snap["site"]),
            )
            hold_res = self._ledger.escalate_hold(
                auth=auth,
                job_id=relay.job_id,
                escalation_seq=relay.escalation_seq,
                hold_tier="HAZARD_TERMINAL",
                reported_site_id=str(snap["site"]),
                reported_asset_id=str(snap["asset_id"]),
                reported_asset_epoch=int(snap["asset_epoch"]),
                scope_provenance="explicit",
                reason=f"relay_hazard:{','.join(l1.matched_rules) or 'emergency'}",
            )
            for evt in hold_res.get("opaque_external_events", []):
                await self._field_broker.broadcast_to_job(
                    tenant_id=relay.tenant_id,
                    job_id=str(evt["target_job_id"]),
                    message=dict(evt["payload"]),
                )
            held_snap = self._ledger.get_snapshot(tenant_id=relay.tenant_id, job_id=relay.job_id)
            await self._field_broker.broadcast_to_job(
                tenant_id=relay.tenant_id,
                job_id=relay.job_id,
                message=held_snap,
            )
            return False

        if not is_last:
            return False

        # 1b. Deterministic `end_call` voice command works even pre-ack or during hold.
        cmd = parse_voice_command(utterance)
        if cmd is not None and cmd.command == "end_call":
            return await self._execute_end_call_command(relay, utterance)

        # 2. Check authoritative ledger safety hold / correction fence state.
        snap = self._ledger.get_snapshot(tenant_id=relay.tenant_id, job_id=relay.job_id)
        if snap["effective_hold"] != "NONE":
            await relay.websocket.send_json({"type": "clear"})
            await relay.websocket.send_json(
                {
                    "type": "text",
                    "token": HOLD_REFUSAL_MESSAGE,
                    "last": True,
                    "interruptible": False,
                }
            )
            return False
        if snap["unresolved_correction_fence"]:
            await relay.websocket.send_json({"type": "clear"})
            await relay.websocket.send_json(
                {
                    "type": "text",
                    "token": CORRECTION_FENCE_HOLD_MESSAGE,
                    "last": True,
                    "interruptible": False,
                }
            )
            return False

        # 3. Honor `sheet_ack` readiness gate (hold procedural speech until sheet ack is valid).
        if not self._field_broker.has_valid_sheet_ack(session_id=relay.session_id, snap=snap):
            await relay.websocket.send_json(
                {
                    "type": "text",
                    "token": SHEET_WAIT_HOLD_MESSAGE,
                    "last": True,
                    "interruptible": True,
                }
            )
            return False

        # 3b. Deterministic voice commands (`set_audio_route`, `email_manual`) run BEFORE LLM.
        if cmd is not None:
            await self._execute_voice_command(relay, cmd, utterance, snap)
            return False

        # 4. Lookup verified OEM citations & generate bounded reply via LLMProvider ($0 offline).
        turn_base = uuid.uuid4().hex[:10]
        tech_turn_id = f"tech-{turn_base}"
        mira_turn_id = f"mira-{turn_base}"
        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message={
                "type": "transcript",
                "turn_id": tech_turn_id,
                "session_id": relay.session_id,
                "job_id": relay.job_id,
                "speaker": "technician",
                "text": utterance,
                "final": True,
                "ts": self._utc_iso(),
                "citations": [],
            },
        )

        matched = _match_oem_citations(self._oem_store, utterance)
        photo_ctx = relay.active_photo_context
        if not matched and photo_ctx:
            ctx_equip = " ".join(
                p for p in (photo_ctx.get("vendor"), photo_ctx.get("model")) if p
            )
            if ctx_equip:
                matched = _match_oem_citations(self._oem_store, f"{ctx_equip} {utterance}")

        formatted_citations = [
            _format_citation_for_field(
                c,
                asset_epoch=int(snap["asset_epoch"]),
                fact_epoch=int(snap["fact_epoch"]),
            )
            for c in matched
        ]
        context_lines: list[str] = []
        if photo_ctx:
            parts = [
                p
                for p in (
                    photo_ctx.get("vendor"),
                    photo_ctx.get("model"),
                    photo_ctx.get("catalog_number"),
                )
                if p
            ]
            equip_str = " ".join(parts) or "uploaded equipment"
            fc_str = f" fault {photo_ctx['fault_code']}" if photo_ctx.get("fault_code") else ""
            context_lines.append(f"Uploaded nameplate photo context: {equip_str}{fc_str}.")
            for pcit in photo_ctx.get("citations") or []:
                context_lines.append(
                    f"Nameplate OEM citation [{pcit.get('edition')} {pcit.get('pageLabel')}] "
                    f"{pcit.get('model')} {pcit.get('faultCode')}: {pcit.get('excerpt')}"
                )
        if matched:
            top = matched[0]
            context_lines.append(
                f"Verified OEM citation [{top.publication_id} {top.revision} p.{top.page_number}] "
                f"{top.manufacturer} {top.model} {top.fault_code}: {top.original_cited_summary}"
            )
        context_prefix = ("\n".join(context_lines) + "\n") if context_lines else ""
        llm_resp = await asyncio.to_thread(
            self._llm.complete_turn,
            LLMRequest(
                job_id=relay.job_id,
                turn_id=f"rturn_{turn_base}",
                prompt_text=f"{context_prefix}Technician: {utterance}",
                store=False,
            ),
        )
        out_screen = screen_outbound_reply(llm_resp.reply_text, SafetyTier.NONE)
        spoken_text = format_tts_speech(out_screen.final_reply)

        # Record grounded note & persist verified OEM citations onto the job.
        if formatted_citations:
            self._ledger.upsert_job_citations(
                tenant_id=relay.tenant_id,
                job_id=relay.job_id,
                citations=formatted_citations,
            )
        auth = IntegratedAuthContext(
            tenant_id=relay.tenant_id,
            user_id=relay.user_id,
            authenticated_device_id=relay.device_id,
            site_id=str(snap["site"]),
        )
        note_text = (
            f"[OEM {matched[0].publication_id} {matched[0].revision} p.{matched[0].page_number}] "
            f"{matched[0].manufacturer} {matched[0].model} {matched[0].fault_code}: "
            f"{matched[0].original_cited_summary}"
            if matched
            else f"Voice turn: {utterance[:240]}"
        )
        self._ledger.apply_operation(
            auth=auth,
            job_id=relay.job_id,
            operation_id=f"op_relay_{uuid.uuid4().hex[:10]}",
            kind="private_note",
            expected_revision=int(snap["job_revision"]),
            submitted_asset_id=str(snap["asset_id"]),
            submitted_asset_epoch=int(snap["asset_epoch"]),
            submitted_fact_epoch=int(snap["fact_epoch"]),
            payload={"text": note_text},
        )
        updated_snap = self._ledger.get_snapshot(tenant_id=relay.tenant_id, job_id=relay.job_id)
        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message=updated_snap,
        )
        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message={
                "type": "transcript",
                "turn_id": mira_turn_id,
                "session_id": relay.session_id,
                "job_id": relay.job_id,
                "speaker": "mira",
                "text": spoken_text,
                "final": True,
                "ts": self._utc_iso(),
                "citations": formatted_citations,
            },
        )

        await relay.websocket.send_json(
            {
                "type": "text",
                "token": spoken_text,
                "last": True,
                "interruptible": True,
            }
        )
        return False
