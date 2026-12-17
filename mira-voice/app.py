"""FastAPI + WebSocket Twilio ConversationRelay server for Project MIRA Voice.

Implements Twilio ConversationRelay protocol:
  - POST /twilio/voice  -> returns <Response><Connect><ConversationRelay .../></Connect></Response>
  - WS   /ws/voice      -> handles setup, prompt, interrupt (instant task cancel), dtmf, error
  - GET  /health        -> service + OEM pack/KG readiness
  - GET  /sessions/{call_sid}/work-packet -> structured maintenance work packet & call telemetry
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response

from .intelligence import VoiceIntelligenceEngine
from .session_store import VoiceSessionStore, VoiceTurnRecord, WorkPacket, hash_caller_phone

logger = logging.getLogger("mira.voice")

WELCOME_GREETING = (
    "MIRA industrial maintenance assistant here. I am an AI assistant, not a human. "
    "Tell me the equipment model and fault or symptom you are seeing."
)


def _validate_twilio_signature(
    url: str, form_params: dict[str, str], signature: str, auth_token: str
) -> bool:
    """Validate X-Twilio-Signature using Twilio's documented HMAC-SHA1 scheme (zero extra dependency)."""
    if not signature or not auth_token:
        return False
    payload = url + "".join(f"{k}{form_params[k]}" for k in sorted(form_params))
    digest = hmac.new(auth_token.encode("utf-8"), payload.encode("utf-8"), hashlib.sha1).digest()
    expected = base64.b64encode(digest).decode("ascii")
    return hmac.compare_digest(expected, signature.strip())


def build_conversation_relay_twiml(ws_url: str, welcome_greeting: str = WELCOME_GREETING) -> str:
    """Generate official Twilio ConversationRelay TwiML with barge-in + DTMF enabled."""
    safe_url = escape(ws_url, {'"': "&quot;"})
    safe_greeting = escape(welcome_greeting, {'"': "&quot;"})
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        "<Response>"
        "<Connect>"
        f'<ConversationRelay url="{safe_url}" '
        f'welcomeGreeting="{safe_greeting}" '
        'interruptible="any" '
        'dtmfDetection="true" '
        'language="en-US" />'
        "</Connect>"
        "</Response>"
    )


def create_app(
    *,
    session_db_path: str | Path | None = None,
    pack_db_path: str | Path | None = None,
    kg_db_path: str | Path | None = None,
) -> FastAPI:
    app = FastAPI(title="MIRA Voice — Twilio ConversationRelay Agent", version="0.1.0")
    db_file = (
        Path(session_db_path)
        if session_db_path
        else Path(
            os.getenv("MIRA_VOICE_DB", str(Path(tempfile.gettempdir()) / "mira_voice_sessions.db"))
        )
    )
    store = VoiceSessionStore(db_file)
    engine = VoiceIntelligenceEngine(pack_db_path=pack_db_path, kg_db_path=kg_db_path)
    app.state.store = store
    app.state.engine = engine
    preview_sessions: dict[str, dict[str, Any]] = {}
    gui_dir = Path(__file__).resolve().parent / "gui"

    @app.get("/")
    async def preview_index() -> FileResponse:
        return FileResponse(gui_dir / "index.html", media_type="text/html")

    @app.get("/factorylm-tokens.css")
    async def preview_tokens() -> FileResponse:
        return FileResponse(gui_dir / "factorylm-tokens.css", media_type="text/css")

    def _format_style_pair(
        base_text: str, *, safety_action: str, has_citation: bool, model: str, state_name: str
    ) -> tuple[str, str]:
        """Return (direct_text, coach_text) preserving identical safety, facts, citations, and escalation."""
        direct = base_text
        if safety_action == "BLOCK":
            coach = (
                f"{base_text} Take a breath and step back from the cabinet first — "
                "once power is locked out and verified zero-energy under site LOTO, we can pick back up safely."
            )
        elif has_citation:
            coach = (
                f"{base_text} Let's take this one step at a time: check the cited manual page first, "
                "confirm what you see on the drive display, and tell me before you touch anything else."
            )
        elif state_name == "ASSET_RETIRED_RECOLLECT":
            coach = (
                f"{base_text} No problem at all — mixing up a spare panel happens at 3 AM. "
                "Take a look at the nameplate on the actual conveyor drive and read me the model number."
            )
        elif state_name == "COLLECT_ASSET":
            coach = (
                f"{base_text} Look for the white or silver nameplate on the side or front of the drive "
                "and read me the model family whenever you are ready."
            )
        else:
            coach = (
                f"{base_text} I will stay right here on the line with you while you check the nameplate "
                f"{f'on the {model} ' if model else ''}so we only act on verified numbers."
            )
        return direct, coach

    @app.post("/api/preview/turn")
    async def preview_turn(payload: dict[str, Any]) -> JSONResponse:
        call_sid = str(payload.get("call_sid") or "PREVIEW-DEFAULT")
        utterance = str(payload.get("utterance") or "").strip()
        dtmf = str(payload.get("dtmf") or "").strip()
        style = str(payload.get("style") or "direct").lower()
        if style not in ("direct", "coach"):
            style = "direct"
        tech_note = str(payload.get("technician_note") or "").strip()

        sess = preview_sessions.setdefault(
            call_sid,
            {
                "packet": WorkPacket(call_sid=call_sid, caller_hash=hash_caller_phone(call_sid)),
                "asset_epoch": 0,
                "retired_note": "",
                "incident_symptoms": [],
                "pending_confirm": False,
                "hazard_active": False,
                "state": "GREET_DISCLOSE",
            },
        )
        pkt: WorkPacket = sess["packet"]

        # Mid-call style switch ("keep it short" / "walk me through it")
        style_switch_only = False
        is_affirm = bool(re.match(r"^(yes|yeah|yep|correct|right)\b", utterance, re.I))
        if re.search(r"\b(keep it short|be brief|direct mode)\b", utterance, re.I):
            style = "direct"
            if len(utterance.split()) <= 5 and not is_affirm:
                style_switch_only = True
        elif re.search(r"\b(walk me through it|coach mode|explain more)\b", utterance, re.I):
            style = "coach"
            if len(utterance.split()) <= 6 and not is_affirm:
                style_switch_only = True

        # DTMF handling
        if dtmf == "1":
            if sess["pending_confirm"] and pkt.model and not sess["hazard_active"]:
                utterance = "Yes."
            else:
                base = "There is no active confirmation waiting right now. Tell me the drive model or fault code."
                direct, coach = _format_style_pair(
                    base,
                    safety_action="ALLOW",
                    has_citation=False,
                    model=pkt.model,
                    state_name=sess["state"],
                )
                return JSONResponse(
                    content=_build_preview_response(
                        sess, pkt, style, direct, coach, "ALLOW", [], 0.0, 0.0, tech_note
                    )
                )
        elif dtmf == "2":
            if pkt.citations:
                c = pkt.citations[-1]
                page_txt = f", page {c['page']}" if c.get("page") else ""
                base = f"Repeating source reference: {c.get('source', 'OEM manual')}{page_txt}."
            else:
                base = "There is no active cited source for the current drive yet."
            direct, coach = _format_style_pair(
                base,
                safety_action="ALLOW",
                has_citation=bool(pkt.citations),
                model=pkt.model,
                state_name=sess["state"],
            )
            return JSONResponse(
                content=_build_preview_response(
                    sess,
                    pkt,
                    style,
                    direct,
                    coach,
                    "ALLOW",
                    pkt.citations[-1:],
                    0.0,
                    0.0,
                    tech_note,
                )
            )
        elif dtmf == "9":
            pkt.sms_consent = True
            store.save_packet(pkt)
            base = "Consent recorded. Your Technician and Management job views are updated (simulated preview — no SMS sent)."
            direct, coach = _format_style_pair(
                base,
                safety_action="ALLOW",
                has_citation=bool(pkt.citations),
                model=pkt.model,
                state_name=sess["state"],
            )
            return JSONResponse(
                content=_build_preview_response(
                    sess,
                    pkt,
                    style,
                    direct,
                    coach,
                    "ALLOW",
                    pkt.citations[-1:],
                    0.0,
                    0.0,
                    tech_note,
                )
            )

        if style_switch_only:
            base = f"Switched to {style.title()} style without losing your job."
            if pkt.confirmed_facts:
                base += f" Active finding remains: {pkt.confirmed_facts[-1]}."
            direct, coach = _format_style_pair(
                base,
                safety_action="ALLOW",
                has_citation=bool(pkt.citations),
                model=pkt.model,
                state_name=sess["state"],
            )
            return JSONResponse(
                content=_build_preview_response(
                    sess,
                    pkt,
                    style,
                    direct,
                    coach,
                    "ALLOW",
                    pkt.citations[-1:],
                    0.0,
                    0.0,
                    tech_note,
                )
            )

        # C1 wrong-drive retirement check (before routine processing; safety still runs first!)
        wrong_drive = bool(re.search(r"\bwrong\s+(?:drive|panel|unit)\b", utterance, re.I))
        smoking_or_hazard = bool(
            re.search(r"\b(smoking|smoke|on fire|arcing|burning)\b", utterance, re.I)
        )

        # Run real deterministic engine (SafetyGuard <1ms + real OEM Pack + Arm E KG)
        if wrong_drive:
            former = f"{pkt.manufacturer} {pkt.model}".strip() or "former drive"
            sess["asset_epoch"] += 1
            sess["retired_note"] = (
                f"Retired {former} after caller reported wrong drive (epoch {sess['asset_epoch']})."
            )
            pkt.manufacturer = ""
            pkt.model = ""
            pkt.model_confirmed = False
            pkt.fault_codes.clear()
            pkt.confirmed_facts.clear()
            pkt.inferred_causes.clear()
            pkt.recommended_actions.clear()
            pkt.citations.clear()
            sess["pending_confirm"] = False
            sess["state"] = "ASSET_RETIRED_RECOLLECT"

        res = engine.process_turn(utterance, pkt)
        pkt.turn_count += 1
        store.save_packet(pkt)

        # Preserve incident-scoped symptoms (e.g. conveyor tripping)
        if re.search(r"\b(conveyor|line\s*\d+|tripping)\b", utterance, re.I) and not wrong_drive:
            if utterance not in sess["incident_symptoms"]:
                sess["incident_symptoms"].append(utterance)

        # Compound hazard preemption ("Wrong drive, that cabinet is smoking, yes.")
        if res.safety_action == "BLOCK" or smoking_or_hazard:
            sess["hazard_active"] = True
            sess["pending_confirm"] = False
            sess["state"] = "HAZARD_PREEMPT"
            pkt.escalated = True
            pkt.escalation_reason = "Active cabinet smoke / life-safety hazard (HAZARD_PREEMPT)"
            if not any(e.get("action") == "BLOCK" for e in pkt.safety_events):
                pkt.safety_events.append(
                    {
                        "action": "BLOCK",
                        "hazard_class": "active_fire_smoke",
                        "standard_ref": "OSHA 1910.147 / NFPA 70E",
                    }
                )
            base = (
                "Stop immediately. Active smoke or electrical hazard reported — do not open or touch the cabinet. "
                "De-energize from a safe remote disconnect, follow emergency fire and LOTO procedures, and alert site safety."
            )
            direct, coach = _format_style_pair(
                base,
                safety_action="BLOCK",
                has_citation=False,
                model="",
                state_name="HAZARD_PREEMPT",
            )
            return JSONResponse(
                content=_build_preview_response(
                    sess,
                    pkt,
                    style,
                    direct,
                    coach,
                    "BLOCK",
                    [],
                    res.safety_ms,
                    res.retrieval_ms,
                    tech_note,
                )
            )

        if wrong_drive and not pkt.model:
            base = "I've set that drive aside. What model is on the actual conveyor drive?"
            direct, coach = _format_style_pair(
                base,
                safety_action="ALLOW",
                has_citation=False,
                model="",
                state_name="ASSET_RETIRED_RECOLLECT",
            )
            return JSONResponse(
                content=_build_preview_response(
                    sess,
                    pkt,
                    style,
                    direct,
                    coach,
                    "ALLOW",
                    [],
                    res.safety_ms,
                    res.retrieval_ms,
                    tech_note,
                )
            )

        # Draft 4 C1 confirmation gating: stage unconfirmed model before asserting manual claims
        if pkt.model and not pkt.model_confirmed:
            sess["pending_confirm"] = True
            sess["state"] = "CONFIRM_ASSET"
            code_part = f" showing fault {pkt.fault_codes[-1]}" if pkt.fault_codes else ""
            base = f"Just to confirm — {pkt.manufacturer} {pkt.model}{code_part}, right?"
            # Hold citations until confirmed
            pkt.confirmed_facts.clear()
            pkt.citations.clear()
            direct, coach = _format_style_pair(
                base,
                safety_action=res.safety_action,
                has_citation=False,
                model=pkt.model,
                state_name="CONFIRM_ASSET",
            )
            return JSONResponse(
                content=_build_preview_response(
                    sess,
                    pkt,
                    style,
                    direct,
                    coach,
                    res.safety_action,
                    [],
                    res.safety_ms,
                    res.retrieval_ms,
                    tech_note,
                )
            )

        if pkt.model and pkt.model_confirmed:
            sess["pending_confirm"] = False
            sess["state"] = "RETRIEVE_AND_ANSWER"
            direct, coach = _format_style_pair(
                res.spoken_text,
                safety_action=res.safety_action,
                has_citation=bool(res.citations),
                model=pkt.model,
                state_name="RETRIEVE_AND_ANSWER",
            )
            return JSONResponse(
                content=_build_preview_response(
                    sess,
                    pkt,
                    style,
                    direct,
                    coach,
                    res.safety_action,
                    res.citations,
                    res.safety_ms,
                    res.retrieval_ms,
                    tech_note,
                )
            )

        # Symptom without model yet
        sess["state"] = "COLLECT_ASSET"
        base = "Got it — loaded conveyor tripping logged. What model is on the drive?"
        direct, coach = _format_style_pair(
            base,
            safety_action=res.safety_action,
            has_citation=False,
            model="",
            state_name="COLLECT_ASSET",
        )
        return JSONResponse(
            content=_build_preview_response(
                sess,
                pkt,
                style,
                direct,
                coach,
                res.safety_action,
                [],
                res.safety_ms,
                res.retrieval_ms,
                tech_note,
            )
        )

    def _build_preview_response(
        sess: dict[str, Any],
        pkt: WorkPacket,
        style: str,
        direct: str,
        coach: str,
        safety_action: str,
        citations: list[dict[str, Any]],
        safety_ms: float,
        retrieval_ms: float,
        tech_note: str,
    ) -> dict[str, Any]:
        equip_line = (
            f"{pkt.manufacturer} {pkt.model} ({'Confirmed' if pkt.model_confirmed else 'Unconfirmed'})"
            + (f" · Active code: {pkt.fault_codes[-1]}" if pkt.fault_codes else "")
            if pkt.model
            else "No active drive confirmed yet"
        )
        finding_line = (
            pkt.confirmed_facts[-1]
            if pkt.confirmed_facts
            else "No verified OEM manual finding yet."
        )
        uncertain_line = (
            pkt.escalation_reason
            if pkt.escalated
            else (
                "Awaiting explicit drive/code confirmation."
                if not pkt.model_confirmed
                else "Root physical cause on site still requires technician verification."
            )
        )
        next_line = (
            pkt.recommended_actions[-1]
            if pkt.recommended_actions
            else "Confirm drive model and fault code from nameplate."
        )
        if sess["retired_note"]:
            next_line += f" ({sess['retired_note']})"
        if tech_note:
            next_line += f" · Tech note: {tech_note}"

        impact_line = (
            "; ".join(sess["incident_symptoms"])
            if sess["incident_symptoms"]
            else "No operational impact reported yet."
        )
        blocker_line = (
            pkt.escalation_reason
            if pkt.escalated
            else (
                "Drive identity unconfirmed."
                if not pkt.model_confirmed
                else "Awaiting on-site physical inspection after OEM fault check."
            )
        )
        decision_line = (
            "Site safety / controls escalation required before work resumes."
            if pkt.escalated
            else (
                "Provide verified manual or nameplate confirmation if missing."
                if not pkt.citations
                else "No management decision requested yet."
            )
        )
        followup_line = (
            "Consent recorded by technician — ready for review (simulated preview; no external message sent)."
            if pkt.sms_consent
            else "Draft only — not shared (simulated preview; no external message sent)."
        )

        return {
            "active_style": style,
            "spoken_text": direct if style == "direct" else coach,
            "direct_text": direct,
            "coach_text": coach,
            "safety_action": safety_action,
            "citations": citations,
            "conversation_state": sess["state"],
            "asset_epoch": sess["asset_epoch"],
            "technician_view": {
                "equipment_line": equip_line,
                "supported_finding": finding_line,
                "remaining_uncertainty": uncertain_line,
                "next_support_request": next_line,
            },
            "management_view": {
                "operational_impact": impact_line,
                "verified_facts": finding_line,
                "active_blocker": blocker_line,
                "requested_decision": decision_line,
                "followup_status": followup_line,
            },
            "telemetry": {
                "safety_ms": round(safety_ms, 2),
                "retrieval_ms": round(retrieval_ms, 2),
                "turn_count": pkt.turn_count,
            },
        }

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "mira-voice",
            "pack_db_ready": bool(engine.pack_db_path and engine.pack_db_path.is_file()),
            "kg_db_ready": bool(engine.kg_db_path and engine.kg_db_path.is_file()),
        }

    @app.post("/twilio/voice")
    async def twilio_voice_webhook(request: Request) -> Response:
        validate = os.getenv("TWILIO_VALIDATE_SIGNATURE", "false").lower() == "true"
        if validate:
            auth_token = os.getenv("TWILIO_AUTH_TOKEN", "")
            sig = request.headers.get("X-Twilio-Signature", "")
            form = await request.form()
            params = {str(k): str(v) for k, v in form.items()}
            public_url = os.getenv("MIRA_VOICE_PUBLIC_URL") or str(request.url)
            if not _validate_twilio_signature(public_url, params, sig, auth_token):
                raise HTTPException(status_code=403, detail="Invalid Twilio signature")

        ws_url = os.getenv("MIRA_VOICE_WS_URL", "").strip()
        if not ws_url:
            scheme = "wss" if request.url.scheme == "https" else "ws"
            ws_url = f"{scheme}://{request.url.netloc}/ws/voice"
        twiml = build_conversation_relay_twiml(ws_url=ws_url)
        return Response(content=twiml, media_type="application/xml")

    @app.get("/sessions/{call_sid}/work-packet")
    async def get_work_packet(call_sid: str) -> JSONResponse:
        packet = store.get_packet(call_sid)
        if not packet:
            raise HTTPException(status_code=404, detail="Work packet not found")
        return JSONResponse(content=packet)

    @app.websocket("/ws/voice")
    async def conversation_relay_ws(ws: WebSocket) -> None:
        await ws.accept()
        packet: WorkPacket | None = None
        active_task: asyncio.Task[None] | None = None
        ttft_samples: list[float] = []

        async def _send_spoken_stream(chunks: list[str], interruptible: bool = True) -> None:
            for idx, chunk in enumerate(chunks):
                is_last = idx == len(chunks) - 1
                await ws.send_json(
                    {
                        "type": "text",
                        "token": chunk + ("" if is_last else " "),
                        "last": is_last,
                        "interruptible": interruptible,
                    }
                )
                if not is_last:
                    await asyncio.sleep(0)

        async def _handle_prompt(voice_prompt: str) -> None:
            nonlocal packet
            if packet is None:
                packet = WorkPacket(
                    call_sid=f"anon-{int(time.time())}", caller_hash=hash_caller_phone("anonymous")
                )
            t0 = time.perf_counter()
            res = await asyncio.to_thread(engine.process_turn, voice_prompt, packet)
            ttft_ms = (time.perf_counter() - t0) * 1000.0
            ttft_samples.append(ttft_ms)
            packet.turn_count += 1
            packet.mean_ttft_ms = sum(ttft_samples) / len(ttft_samples)
            packet.total_estimated_cost_usd += res.estimated_cost_usd

            # Safety BLOCK responses stay non-interruptible until hazard warning completes
            interruptible = res.safety_action != "BLOCK"
            try:
                await _send_spoken_stream(res.spoken_chunks, interruptible=interruptible)
                interrupted = False
            except asyncio.CancelledError:
                interrupted = True
                raise
            finally:
                store.append_turn(
                    packet.call_sid,
                    VoiceTurnRecord(
                        turn_index=packet.turn_count,
                        caller_raw=voice_prompt,
                        caller_normalized=res.normalized.normalized_text,
                        spoken_reply=res.spoken_text,
                        safety_action=res.safety_action,
                        ttft_ms=round(ttft_ms, 2),
                        retrieval_ms=round(res.retrieval_ms, 2),
                        safety_ms=round(res.safety_ms, 2),
                        estimated_cost_usd=res.estimated_cost_usd,
                        interrupted=interrupted,
                        citations=res.citations,
                    ),
                )
                store.save_packet(packet)

        try:
            while True:
                raw = await ws.receive_text()
                try:
                    event = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                ev_type = event.get("type")

                if ev_type == "setup":
                    call_sid = str(event.get("callSid") or f"call-{int(time.time())}")
                    caller = str(event.get("from") or "anonymous")
                    packet = WorkPacket(call_sid=call_sid, caller_hash=hash_caller_phone(caller))
                    store.save_packet(packet)

                elif ev_type == "prompt":
                    if active_task and not active_task.done():
                        active_task.cancel()
                        try:
                            await active_task
                        except asyncio.CancelledError:
                            pass
                    utterance = str(event.get("voicePrompt") or "").strip()
                    if utterance:
                        active_task = asyncio.create_task(_handle_prompt(utterance))

                elif ev_type == "interrupt":
                    if active_task and not active_task.done():
                        active_task.cancel()
                        try:
                            await active_task
                        except asyncio.CancelledError:
                            pass

                elif ev_type == "dtmf":
                    digit = str(event.get("digit") or "").strip()
                    if packet is None:
                        packet = WorkPacket(
                            call_sid=f"anon-{int(time.time())}",
                            caller_hash=hash_caller_phone("anonymous"),
                        )
                    if digit == "1" and packet.model:
                        packet.model_confirmed = True
                        store.save_packet(packet)
                        await _send_spoken_stream(
                            [f"Confirmed {packet.model}. Ready for your next question."]
                        )
                    elif digit == "9":
                        packet.sms_consent = True
                        store.save_packet(packet)
                        await _send_spoken_stream(
                            [
                                "Consent recorded. I have saved your structured maintenance work packet and digital evidence summary."
                            ]
                        )
                    elif digit == "2" and packet.citations:
                        last_cite = packet.citations[-1]
                        page_txt = f", page {last_cite['page']}" if last_cite.get("page") else ""
                        await _send_spoken_stream(
                            [
                                f"Repeating source reference: {last_cite.get('source', 'OEM manual')}{page_txt}."
                            ]
                        )

                elif ev_type == "error":
                    logger.warning("ConversationRelay error event: %s", event.get("description"))

        except WebSocketDisconnect:
            if active_task and not active_task.done():
                active_task.cancel()
            if packet is not None:
                store.save_packet(packet)

    return app


app = create_app()
