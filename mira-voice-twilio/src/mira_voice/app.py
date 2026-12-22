"""FastAPI application factory & Uvicorn entry point for MIRA Voice G1."""

from __future__ import annotations

import math
import os
import sqlite3
import time
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Optional, Union
from urllib.parse import urlsplit

from fastapi import FastAPI, Request, Response, WebSocket
from fastapi.responses import JSONResponse

from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.db import init_db
from mira_voice.incident_controller import IncidentController, ManualDiscoveryProvider
from mira_voice.interfaces import EvidenceProvider, EvidenceRecord, LLMProvider
from mira_voice.oem_knowledge import OEMKnowledgeStore
from mira_voice.openai_adapter import DirectOpenAIAdapter, OfflineOpenAIDouble
from mira_voice.reporting import ReportingService
from mira_voice.routes_field import FieldAppState, create_field_router
from mira_voice.run_budget import (
    VALID_WINDOWS,
    RunBudgetGuard,
    TwilioDIDPauseHook,
    compute_call_cost_uusd,
)
from mira_voice.sse_broker import DEFAULT_HEARTBEAT_INTERVAL_S, SSEBroker
from mira_voice.ws_gateway import (
    ConversationRelayGateway,
    build_conversation_relay_twiml,
    validate_twilio_signature,
)


def _parse_offline_only_env(explicit: Optional[bool] = None) -> bool:
    if explicit is not None:
        return bool(explicit)
    raw = os.environ.get("MIRA_OFFLINE_ONLY", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def _resolve_budget_window(explicit: Optional[str] = None) -> str:
    candidate = (
        explicit
        if explicit is not None
        else os.environ.get("MIRA_VOICE_BUDGET_WINDOW", "dev_qa").strip()
    )
    return candidate if candidate in VALID_WINDOWS else "dev_qa"


def _resolve_did_pause_hook(
    *,
    offline_only_mode: bool,
    explicit_hook: Optional[TwilioDIDPauseHook] = None,
) -> Optional[TwilioDIDPauseHook]:
    if explicit_hook is not None:
        return explicit_hook
    if offline_only_mode:
        return None
    account_sid = os.environ.get("TWILIO_ACCOUNT_SID", "").strip()
    auth_token = os.environ.get("TWILIO_AUTH_TOKEN", "").strip()
    phone_number_sid = (
        os.environ.get("TWILIO_PHONE_NUMBER_SID", "").strip()
        or os.environ.get("TWILIO_DID_SID", "").strip()
    )
    if account_sid and auth_token and phone_number_sid:
        return TwilioDIDPauseHook(
            account_sid=account_sid,
            auth_token=auth_token,
            phone_number_sid=phone_number_sid,
        )
    return None


def _build_budget_denial_twiml() -> str:
    response = ET.Element("Response")
    say = ET.SubElement(response, "Say")
    say.text = (
        "MIRA Voice is temporarily unavailable because the call budget limit has been reached. "
        "Please follow your site safety procedures and try again later."
    )
    ET.SubElement(response, "Hangup")
    return '<?xml version="1.0" encoding="UTF-8"?>' + ET.tostring(response, encoding="unicode")


def _build_twilio_candidate_urls(request: Request) -> list[str]:
    """Build candidate URLs for Twilio HMAC-SHA1 validation behind reverse proxies."""
    candidates: list[str] = [str(request.url)]
    path = request.url.path
    query = f"?{request.url.query}" if request.url.query else ""

    fwd_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    fwd_host = (request.headers.get("x-forwarded-host") or "").split(",")[0].strip()
    if fwd_proto or fwd_host:
        eff_proto = fwd_proto or request.url.scheme
        eff_host = fwd_host or request.headers.get("host") or request.url.netloc
        if eff_host:
            forwarded_url = f"{eff_proto}://{eff_host}{path}{query}"
            if forwarded_url not in candidates:
                candidates.append(forwarded_url)

    public_base = os.environ.get("MIRA_VOICE_PUBLIC_URL", "").strip().rstrip("/")
    if public_base:
        parsed = urlsplit(public_base)
        if parsed.scheme and parsed.netloc:
            if parsed.path and parsed.path.rstrip("/") == path.rstrip("/"):
                pub_url = f"{public_base}{query}"
            else:
                pub_url = f"{public_base}{path}{query}"
            if pub_url not in candidates:
                candidates.append(pub_url)

    return candidates


def _resolve_public_ws_url(request: Request, ws_token: str) -> str:
    """Resolve the public ws:// or wss:// URL honoring reverse-proxy headers and public URL."""
    fwd_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    fwd_host = (request.headers.get("x-forwarded-host") or "").split(",")[0].strip()
    if fwd_proto or fwd_host:
        eff_proto = fwd_proto or request.url.scheme
        eff_host = fwd_host or request.headers.get("host") or request.url.netloc or "localhost:8000"
        scheme = "wss" if eff_proto == "https" else "ws"
        return f"{scheme}://{eff_host}/ws/voice?token={ws_token}"

    public_base = os.environ.get("MIRA_VOICE_PUBLIC_URL", "").strip().rstrip("/")
    if public_base:
        parsed = urlsplit(public_base)
        if parsed.scheme and parsed.netloc:
            scheme = "wss" if parsed.scheme.lower() == "https" else "ws"
            return f"{scheme}://{parsed.netloc}/ws/voice?token={ws_token}"

    scheme = "wss" if request.url.scheme == "https" else "ws"
    host = request.headers.get("host") or request.url.netloc or "localhost:8000"
    return f"{scheme}://{host}/ws/voice?token={ws_token}"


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
    oem_store: Optional[EvidenceProvider] = None,
    offline_only: Optional[bool] = None,
    server_boot_id: Optional[str] = None,
    budget_window: Optional[str] = None,
    default_call_minutes: int = 4,
    did_pause_hook: Optional[TwilioDIDPauseHook] = None,
) -> FastAPI:
    """Create a configured FastAPI app backed by durable SQLite WAL storage."""
    offline_only_mode = _parse_offline_only_env(offline_only)
    effective_budget_window = _resolve_budget_window(budget_window)
    effective_did_pause_hook = _resolve_did_pause_hook(
        offline_only_mode=offline_only_mode,
        explicit_hook=did_pause_hook,
    )
    if hmac_secret is not None:
        effective_hmac_secret: Optional[bytes] = hmac_secret
    else:
        env_hmac = os.environ.get("MIRA_VOICE_HMAC_SECRET", "").strip()
        effective_hmac_secret = env_hmac.encode("utf-8") if env_hmac else None

    if llm_provider is not None:
        provider: LLMProvider = llm_provider
    elif offline_only_mode:
        provider = OfflineOpenAIDouble()
    else:
        api_key = os.environ.get("OPENAI_API_KEY", "").strip()
        if not api_key:
            raise ValueError("OPENAI_API_KEY is required when MIRA_OFFLINE_ONLY=0")
        provider = DirectOpenAIAdapter(api_key=api_key)

    db_conn = conn if conn is not None else init_db(db_path)
    boot_id = server_boot_id or f"boot-{uuid.uuid4().hex[:8]}"
    acl_store = SQLiteACLStore(db_conn, hmac_secret=effective_hmac_secret)
    reporting = ReportingService(db_conn, acl_store)
    sse_broker = SSEBroker(heartbeat_interval_s=heartbeat_interval_s)
    budget_guard = RunBudgetGuard(
        db_conn,
        did_pause_hook=effective_did_pause_hook,
        g6_upstream_cutoff_verified=(effective_did_pause_hook is not None),
    )
    reservations_by_call_sid: dict[str, tuple[str, float]] = {}
    effective_oem_store: EvidenceProvider = (
        oem_store if oem_store is not None else OEMKnowledgeStore()
    )
    shared_citations_by_job: dict[str, list[EvidenceRecord]] = {}
    controller = IncidentController(
        conn=db_conn,
        acl_store=acl_store,
        reporting=reporting,
        sse_broker=sse_broker,
        manual_discovery=manual_discovery,
        oem_store=effective_oem_store,
        citations_by_job=shared_citations_by_job,
        server_boot_id=boot_id,
        hmac_secret=effective_hmac_secret,
    )
    effective_twilio_token = (
        twilio_auth_token
        if twilio_auth_token is not None
        else os.environ.get("TWILIO_AUTH_TOKEN", "")
    )
    gateways_list: list[ConversationRelayGateway] = []

    def _emit_p2_bridge(
        job_id: str,
        summary_text: str,
        job_revision: int,
        source_event_id: str,
    ) -> bool:
        emitted = False
        for gw in list(gateways_list):
            if gw.state.connected and gw.state.job_id == job_id:
                decision = gw.emit_typed_edit_bridge(
                    summary_text=summary_text,
                    job_revision=job_revision,
                    source_event_id=source_event_id,
                )
                if decision.admitted:
                    emitted = True
        return emitted

    field_state = FieldAppState(
        acl_store=acl_store,
        reporting=reporting,
        sse_broker=sse_broker,
        controller=controller,
        citations_by_job=shared_citations_by_job,
        secure_cookies=secure_cookies,
        offline_only_mode=offline_only_mode,
        emit_p2_bridge=_emit_p2_bridge,
    )

    app = FastAPI(title="MIRA Voice Standalone", version="0.1.0")
    app.state.conn = db_conn
    app.state.field = field_state
    app.state.controller = controller
    app.state.budget_guard = budget_guard
    app.state.budget_window = effective_budget_window
    app.state.did_pause_hook = effective_did_pause_hook
    app.state.reservations_by_call_sid = reservations_by_call_sid
    app.state.oem_store = effective_oem_store
    app.state.offline_only_mode = offline_only_mode
    app.state.llm_provider = provider
    app.state.twilio_auth_token = effective_twilio_token
    app.state.gateways = gateways_list
    app.include_router(create_field_router(field_state))

    @app.post("/twilio/voice")
    async def twilio_voice_webhook(request: Request) -> Response:
        """Signed Twilio inbound voice webhook: validates sig, reserves budget, returns TwiML."""
        form_data = await request.form()
        params = {str(k): str(v) for k, v in form_data.items()}
        provided_sig = request.headers.get("X-Twilio-Signature", "")
        candidate_urls = _build_twilio_candidate_urls(request)

        if not any(
            validate_twilio_signature(
                auth_token=app.state.twilio_auth_token,
                url=cand_url,
                provided_signature=provided_sig,
                params=params,
            )
            for cand_url in candidate_urls
        ):
            return JSONResponse(status_code=403, content={"detail": "invalid_twilio_signature"})

        call_sid = params.get("CallSid") or f"CA_{uuid.uuid4().hex[:16]}"
        plant_did = params.get("To") or ""
        job_id = params.get("job_id") or f"job-{uuid.uuid4().hex[:10]}"

        # Reserve pre-dial budget atomically before accepting the call
        reservation = budget_guard.reserve_call(
            call_sid, effective_budget_window, default_call_minutes
        )
        if not reservation.admitted:
            return Response(
                content=_build_budget_denial_twiml(),
                media_type="application/xml",
                status_code=200,
                headers={
                    "X-Mira-Budget-Denied": "1",
                    "X-Mira-Budget-Reason": str(reservation.reason or "budget_exceeded"),
                },
            )
        if reservation.reservation_id:
            reservations_by_call_sid[call_sid] = (
                reservation.reservation_id,
                time.monotonic(),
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

        ws_url = _resolve_public_ws_url(request, ws_token)
        twiml = build_conversation_relay_twiml(
            ws_url=ws_url,
            welcome_greeting=(
                "Hello, this is MIRA, an AI maintenance assistant. "
                "Always follow your site lockout and safety procedures. How can I help?"
            ),
            strict_twilio=not offline_only_mode,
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
        try:
            await gw.handle_websocket(websocket)
        finally:
            try:
                app.state.gateways.remove(gw)
            except ValueError:
                pass
            res_entry = reservations_by_call_sid.pop(session_meta["call_sid"], None)
            if res_entry is not None:
                reservation_id, started_at = res_entry
                elapsed_s = max(0.0, time.monotonic() - started_at)
                billed_minutes = max(1, math.ceil(elapsed_s / 60.0))
                settled_uusd = compute_call_cost_uusd(
                    billed_minutes, budget_guard.rate_uusd_per_min
                )
                try:
                    budget_guard.settle_call(reservation_id, settled_uusd)
                except Exception:
                    pass

    return app


def _default_db_path() -> str:
    return os.environ.get("MIRA_VOICE_DB_PATH", ":memory:")


# Module-level ASGI target for `uvicorn mira_voice.app:app` (Dockerfile CMD)
app: FastAPI = create_app(_default_db_path())
