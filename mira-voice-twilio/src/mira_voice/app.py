"""FastAPI application factory & Uvicorn entry point for MIRA Voice G1."""

from __future__ import annotations

import os
import sqlite3
import uuid
from pathlib import Path
from typing import Optional, Union

from fastapi import FastAPI, Request, Response, WebSocket
from fastapi.responses import JSONResponse

from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.db import init_db
from mira_voice.incident_controller import IncidentController, ManualDiscoveryProvider
from mira_voice.interfaces import LLMProvider
from mira_voice.openai_adapter import OfflineOpenAIDouble
from mira_voice.reporting import ReportingService
from mira_voice.routes_field import FieldAppState, create_field_router
from mira_voice.run_budget import RunBudgetGuard
from mira_voice.sse_broker import DEFAULT_HEARTBEAT_INTERVAL_S, SSEBroker
from mira_voice.ws_gateway import (
    ConversationRelayGateway,
    build_conversation_relay_twiml,
    validate_twilio_signature,
)


def create_app(
    db_path: Union[str, Path] = ":memory:",
    *,
    conn: Optional[sqlite3.Connection] = None,
    hmac_secret: Optional[bytes] = None,
    heartbeat_interval_s: float = DEFAULT_HEARTBEAT_INTERVAL_S,
    secure_cookies: bool = False,
    twilio_auth_token: Optional[str] = None,
    llm_provider: Optional[LLMProvider] = None,
    manual_discovery: Optional[ManualDiscoveryProvider] = None,
    server_boot_id: Optional[str] = None,
    budget_window: str = "dev_qa",
    default_call_minutes: int = 4,
) -> FastAPI:
    """Create a configured FastAPI app backed by durable SQLite WAL storage."""
    db_conn = conn if conn is not None else init_db(db_path)
    boot_id = server_boot_id or f"boot-{uuid.uuid4().hex[:8]}"
    acl_store = SQLiteACLStore(db_conn, hmac_secret=hmac_secret)
    reporting = ReportingService(db_conn, acl_store)
    sse_broker = SSEBroker(heartbeat_interval_s=heartbeat_interval_s)
    budget_guard = RunBudgetGuard(db_conn)
    controller = IncidentController(
        conn=db_conn,
        acl_store=acl_store,
        reporting=reporting,
        sse_broker=sse_broker,
        manual_discovery=manual_discovery,
        server_boot_id=boot_id,
        hmac_secret=hmac_secret,
    )
    provider: LLMProvider = llm_provider or OfflineOpenAIDouble()
    effective_twilio_token = (
        twilio_auth_token
        if twilio_auth_token is not None
        else os.environ.get("TWILIO_AUTH_TOKEN", "")
    )

    field_state = FieldAppState(
        acl_store=acl_store,
        reporting=reporting,
        sse_broker=sse_broker,
        controller=controller,
        secure_cookies=secure_cookies,
    )

    app = FastAPI(title="MIRA Voice Standalone", version="0.1.0")
    app.state.conn = db_conn
    app.state.field = field_state
    app.state.controller = controller
    app.state.budget_guard = budget_guard
    app.state.llm_provider = provider
    app.state.twilio_auth_token = effective_twilio_token
    app.state.gateways = []
    app.include_router(create_field_router(field_state))

    @app.post("/twilio/voice")
    async def twilio_voice_webhook(request: Request) -> Response:
        """Signed Twilio inbound voice webhook: validates signature, reserves budget, returns TwiML."""
        form_data = await request.form()
        params = {str(k): str(v) for k, v in form_data.items()}
        provided_sig = request.headers.get("X-Twilio-Signature", "")
        full_url = str(request.url)

        if not validate_twilio_signature(
            auth_token=app.state.twilio_auth_token,
            url=full_url,
            provided_signature=provided_sig,
            params=params,
        ):
            return JSONResponse(status_code=403, content={"detail": "invalid_twilio_signature"})

        call_sid = params.get("CallSid") or f"CA_{uuid.uuid4().hex[:16]}"
        plant_did = params.get("To") or ""
        job_id = params.get("job_id") or f"job-{uuid.uuid4().hex[:10]}"

        # Reserve pre-dial budget atomically before accepting the call
        reservation = budget_guard.reserve_call(call_sid, budget_window, default_call_minutes)
        if not reservation.admitted:
            return JSONResponse(
                status_code=402,
                content={
                    "detail": "budget_exceeded",
                    "reason": reservation.reason,
                    "remaining_uusd": reservation.remaining_uusd,
                },
            )

        # Ensure authoritative incident exists & issue single-use WS session token
        controller.load_or_create_incident(
            job_id=job_id,
            plant_did=plant_did,
            call_sid=call_sid,
        )
        ws_token = controller.issue_ws_token(
            call_sid=call_sid,
            job_id=job_id,
            plant_did=plant_did,
        )

        scheme = "wss" if request.url.scheme == "https" else "ws"
        host = request.headers.get("host") or request.url.netloc or "localhost:8000"
        ws_url = f"{scheme}://{host}/ws/voice?token={ws_token}"
        twiml = build_conversation_relay_twiml(
            ws_url=ws_url,
            welcome_greeting=(
                "Hello, this is MIRA, an AI maintenance assistant. "
                "Always follow your site lockout and safety procedures. How can I help?"
            ),
            parameters={"job_id": job_id, "plant_did": plant_did, "call_sid": call_sid},
        )
        return Response(content=twiml, media_type="application/xml", status_code=200)

    @app.websocket("/ws/voice")
    async def voice_websocket(websocket: WebSocket) -> None:
        """Pre-authenticated ConversationRelay WebSocket bound to one IncidentController."""
        token = websocket.query_params.get("token", "")
        session_meta = controller.consume_ws_token(token)
        if session_meta is None:
            await websocket.close(code=1008, reason="invalid_or_consumed_ws_token")
            return

        gw = ConversationRelayGateway(
            llm_provider=app.state.llm_provider,
            db_conn=db_conn,
            controller=controller,
            server_boot_id=boot_id,
        )
        # Pre-seed call state from validated token before setup frame arrives
        gw.state.call_sid = session_meta["call_sid"]
        gw.state.job_id = session_meta["job_id"]
        gw.state.plant_did = session_meta["plant_did"]
        app.state.gateways.append(gw)
        await gw.handle_websocket(websocket)

    return app


def _default_db_path() -> str:
    return os.environ.get("MIRA_VOICE_DB_PATH", ":memory:")


# Module-level ASGI target for `uvicorn mira_voice.app:app` (Dockerfile CMD)
app: FastAPI = create_app(_default_db_path())
