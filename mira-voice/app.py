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
import tempfile
import time
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response

from .intelligence import VoiceIntelligenceEngine
from .session_store import VoiceSessionStore, VoiceTurnRecord, WorkPacket, hash_caller_phone

logger = logging.getLogger("mira.voice")

WELCOME_GREETING = (
    "MIRA industrial maintenance assistant here. I am an AI assistant, not a human. "
    "Tell me the equipment model and fault or symptom you are seeing."
)


def _validate_twilio_signature(url: str, form_params: dict[str, str], signature: str, auth_token: str) -> bool:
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
    db_file = Path(session_db_path) if session_db_path else Path(os.getenv("MIRA_VOICE_DB", str(Path(tempfile.gettempdir()) / "mira_voice_sessions.db")))
    store = VoiceSessionStore(db_file)
    engine = VoiceIntelligenceEngine(pack_db_path=pack_db_path, kg_db_path=kg_db_path)
    app.state.store = store
    app.state.engine = engine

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
                packet = WorkPacket(call_sid=f"anon-{int(time.time())}", caller_hash=hash_caller_phone("anonymous"))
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
                        packet = WorkPacket(call_sid=f"anon-{int(time.time())}", caller_hash=hash_caller_phone("anonymous"))
                    if digit == "1" and packet.model:
                        packet.model_confirmed = True
                        store.save_packet(packet)
                        await _send_spoken_stream([f"Confirmed {packet.model}. Ready for your next question."])
                    elif digit == "9":
                        packet.sms_consent = True
                        store.save_packet(packet)
                        await _send_spoken_stream(
                            ["Consent recorded. I have saved your structured maintenance work packet and digital evidence summary."]
                        )
                    elif digit == "2" and packet.citations:
                        last_cite = packet.citations[-1]
                        page_txt = f", page {last_cite['page']}" if last_cite.get("page") else ""
                        await _send_spoken_stream(
                            [f"Repeating source reference: {last_cite.get('source', 'OEM manual')}{page_txt}."]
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
