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
from typing import Any, Callable, Optional

from fastapi import WebSocket, WebSocketDisconnect

from mira_voice.incident_controller import IncidentController
from mira_voice.integrated.auth import IntegratedAuthContext
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.sessions import IntegratedSessionService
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
        max_duration_seconds: float = DEFAULT_RELAY_MAX_DURATION_S,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._ledger = ledger
        self._sessions = sessions
        self._field_broker = field_broker
        self._llm = llm_provider
        self._oem_store = oem_store
        self._controller = controller
        self.max_duration_seconds = float(max_duration_seconds)
        self._clock = clock
        self._relays: dict[str, ConnectedRelayCall] = {}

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
                    await self._handle_prompt(relay, msg)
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

    async def _handle_prompt(self, relay: ConnectedRelayCall, msg: dict[str, Any]) -> None:
        utterance = str(msg.get("voicePrompt") or "").strip()
        is_last = bool(msg.get("last", True))
        if not utterance:
            return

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
            return

        if not is_last:
            return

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
            return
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
            return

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
            return

        # 4. Lookup verified OEM citations & generate bounded reply via LLMProvider ($0 offline).
        matched = _match_oem_citations(self._oem_store, utterance)
        formatted_citations = [
            _format_citation_for_field(
                c,
                asset_epoch=int(snap["asset_epoch"]),
                fact_epoch=int(snap["fact_epoch"]),
            )
            for c in matched
        ]
        context_prefix = ""
        if matched:
            top = matched[0]
            context_prefix = (
                f"Verified OEM citation [{top.publication_id} {top.revision} p.{top.page_number}] "
                f"{top.manufacturer} {top.model} {top.fault_code}: {top.original_cited_summary}\n"
            )
        llm_resp = await asyncio.to_thread(
            self._llm.complete_turn,
            LLMRequest(
                job_id=relay.job_id,
                turn_id=f"rturn_{uuid.uuid4().hex[:10]}",
                prompt_text=f"{context_prefix}Technician: {utterance}",
                store=False,
            ),
        )
        out_screen = screen_outbound_reply(llm_resp.reply_text, SafetyTier.NONE)
        spoken_text = format_tts_speech(out_screen.final_reply)

        # Record grounded note & push live citations/observations to /integrated/field subscribers.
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
        updated_snap["citations"] = formatted_citations
        await self._field_broker.broadcast_to_job(
            tenant_id=relay.tenant_id,
            job_id=relay.job_id,
            message=updated_snap,
        )

        await relay.websocket.send_json(
            {
                "type": "text",
                "token": spoken_text,
                "last": True,
                "interruptible": True,
            }
        )
