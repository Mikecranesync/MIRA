"""FastAPI application factory & Uvicorn entry point for MIRA Voice G1."""

from __future__ import annotations

import os
import sqlite3
import uuid
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional, Sequence, Union
from urllib.parse import urlsplit

from fastapi import FastAPI, Request, Response, WebSocket
from fastapi.responses import HTMLResponse, JSONResponse

from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.db import init_db
from mira_voice.incident_controller import IncidentController, ManualDiscoveryProvider
from mira_voice.integrated.auth import IntegratedDeviceRegistry
from mira_voice.integrated.budget import IntegratedBudgetConfig, IntegratedBudgetGuard
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.livekit_agent import LiveKitSessionBroker
from mira_voice.integrated.nameplate import NameplateExtractor, OfflineNameplateExtractor
from mira_voice.integrated.router import IntegratedAppState, create_integrated_router
from mira_voice.integrated.schema import init_integrated_db
from mira_voice.integrated.sessions import IntegratedSessionService
from mira_voice.integrated.voice_commands import ManualEmailSender, OfflineManualEmailSender
from mira_voice.integrated.ws_field import IntegratedFieldBroker
from mira_voice.integrated.ws_relay import IntegratedRelayBroker
from mira_voice.interfaces import EvidenceProvider, EvidenceRecord, LLMProvider
from mira_voice.oem_knowledge import OEMKnowledgeStore
from mira_voice.openai_adapter import DirectOpenAIAdapter, OfflineOpenAIDouble
from mira_voice.reporting import ReportingService
from mira_voice.routes_field import FieldAppState, create_field_router
from mira_voice.run_budget import RunBudgetGuard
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


def _build_budget_denial_twiml() -> str:
    response = ET.Element("Response")
    say = ET.SubElement(response, "Say")
    say.text = (
        "MIRA Voice is temporarily unavailable because the call budget limit has been reached. "
        "Please follow your site safety procedures and try again later."
    )
    ET.SubElement(response, "Hangup")
    return '<?xml version="1.0" encoding="UTF-8"?>' + ET.tostring(response, encoding="unicode")


_ROOT_LANDING_HTML = """<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>MIRA Voice — Industrial Maintenance AI</title>
    <style>
      :root {
        --fl-bg: #f3f4f6;
        --fl-surface: #ffffff;
        --fl-header: #111827;
        --fl-header-ink: #ffffff;
        --fl-ink: #1f2937;
        --fl-muted: #6b7280;
        --fl-line: #e5e7eb;
        --fl-accent: #4f46e5;
        --fl-accent-hover: #4338ca;
        --fl-ok-bg: #f0fdf4;
        --fl-ok-ink: #15803d;
        --fl-font: "Segoe UI", system-ui, -apple-system, sans-serif;
        --fl-radius: 10px;
        --fl-radius-card: 16px;
        --fl-radius-pill: 999px;
        --fl-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
      }
      *, *::before, *::after { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: flex;
        flex-direction: column;
        font-family: var(--fl-font);
        font-size: 15px;
        line-height: 1.5;
        color: var(--fl-ink);
        background: var(--fl-bg);
        -webkit-font-smoothing: antialiased;
      }
      .topbar {
        background: var(--fl-header);
        color: var(--fl-header-ink);
        padding: 14px 20px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .topbar-title {
        margin: 0;
        font-size: 17px;
        font-weight: 600;
        letter-spacing: -0.01em;
      }
      .pill {
        display: inline-flex;
        align-items: center;
        padding: 3px 10px;
        border-radius: var(--fl-radius-pill);
        font-size: 12px;
        font-weight: 600;
        background: var(--fl-ok-bg);
        color: var(--fl-ok-ink);
      }
      main {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px 16px;
      }
      .card {
        width: 100%;
        max-width: 460px;
        background: var(--fl-surface);
        border: 1px solid var(--fl-line);
        border-radius: var(--fl-radius-card);
        box-shadow: var(--fl-shadow);
        padding: 24px;
      }
      .card h2 {
        margin: 0 0 8px;
        font-size: 20px;
        font-weight: 600;
      }
      .card p {
        margin: 0 0 16px;
        color: var(--fl-muted);
      }
      .actions {
        display: flex;
        flex-direction: column;
        gap: 10px;
        margin-top: 20px;
      }
      .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-height: 44px;
        padding: 10px 16px;
        border-radius: var(--fl-radius);
        font-weight: 600;
        text-decoration: none;
        border: 1px solid var(--fl-line);
        color: var(--fl-ink);
        background: var(--fl-surface);
      }
      .btn.primary {
        background: var(--fl-accent);
        border-color: var(--fl-accent);
        color: var(--fl-header-ink);
      }
      .btn.primary:hover {
        background: var(--fl-accent-hover);
        border-color: var(--fl-accent-hover);
      }
      .btn:hover:not(.primary) {
        background: var(--fl-bg);
      }
      .links-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
      }
      .safety-note {
        margin-top: 18px;
        padding-top: 14px;
        border-top: 1px solid var(--fl-line);
        font-size: 13px;
        color: var(--fl-muted);
      }
    </style>
  </head>
  <body>
    <header class="topbar">
      <h1 class="topbar-title">MIRA Voice</h1>
      <span class="pill">Service Ready</span>
    </header>
    <main>
      <section class="card" aria-label="MIRA Voice Landing">
        <h2>Industrial Maintenance Voice Assistant</h2>
        <p>
          Pair your browser with an active MIRA Voice call to view live field sheets,
          OEM citations, and shift passdown notes.
        </p>
        <div class="actions">
          <a class="btn primary" href="/companion/join">Open Field Companion</a>
          <div class="links-row">
            <a class="btn" href="/health">Service Health</a>
            <a class="btn" href="https://factorylm.com" rel="noopener noreferrer">FactoryLM</a>
          </div>
        </div>
        <p class="safety-note">
          Always follow your site lockout/tagout (LOTO) and safety procedures.
        </p>
      </section>
    </main>
  </body>
</html>
"""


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
    budget_window: str = "dev_qa",
    default_call_minutes: int = 4,
    integrated_voice_enabled: Optional[bool] = None,
    integrated_budget_config: Optional[IntegratedBudgetConfig] = None,
    integrated_clock: Optional[Callable[[], datetime]] = None,
    integrated_allowed_origins: Optional[Sequence[str]] = None,
    manual_email_sender: Optional[ManualEmailSender] = None,
    nameplate_extractor: Optional[NameplateExtractor] = None,
) -> FastAPI:
    """Create a configured FastAPI app backed by durable SQLite WAL storage."""
    offline_only_mode = _parse_offline_only_env(offline_only)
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
    budget_guard = RunBudgetGuard(db_conn)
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
    app.state.oem_store = effective_oem_store
    app.state.offline_only_mode = offline_only_mode
    app.state.llm_provider = provider
    app.state.twilio_auth_token = effective_twilio_token
    app.state.gateways = gateways_list
    app.include_router(create_field_router(field_state))

    @app.get("/", response_class=HTMLResponse, include_in_schema=False)
    async def root_landing() -> HTMLResponse:
        """Serve the MIRA Voice landing card at / instead of 404."""
        return HTMLResponse(content=_ROOT_LANDING_HTML)

    # Integrated One-Touch Service Manager (strictly isolated from public competition routes)
    init_integrated_db(db_conn)
    int_clock = integrated_clock or (lambda: datetime.now(timezone.utc))
    int_hmac = effective_hmac_secret or os.urandom(32)
    int_devices = IntegratedDeviceRegistry(db_conn)
    int_ledger = IntegratedLedger(db_conn, clock=int_clock)
    eff_budget_config = (
        integrated_budget_config
        if integrated_budget_config is not None
        else IntegratedBudgetConfig.from_env()
    )
    int_budget = IntegratedBudgetGuard(db_conn, config=eff_budget_config, clock=int_clock)
    int_sessions = IntegratedSessionService(
        db_conn,
        ledger=int_ledger,
        budget_guard=int_budget,
        hmac_secret=int_hmac,
        integrated_enabled=integrated_voice_enabled,
        offline_only=offline_only_mode,
        clock=int_clock,
    )
    eff_allowed_origins: Optional[Sequence[str]] = integrated_allowed_origins
    if eff_allowed_origins is None:
        raw_origins = os.environ.get("MIRA_WS_ALLOWED_ORIGINS", "").strip()
        if raw_origins:
            eff_allowed_origins = [o.strip() for o in raw_origins.split(",") if o.strip()]
    int_livekit_broker = LiveKitSessionBroker()
    int_broker = IntegratedFieldBroker(
        ledger=int_ledger,
        sessions=int_sessions,
        hmac_secret=int_hmac,
        allowed_origins=eff_allowed_origins,
        clock=int_clock,
        control_broadcast_url="",
        on_sheet_ack_granted=int_livekit_broker.notify_sheet_ack_granted,
    )
    effective_email_sender: ManualEmailSender = (
        manual_email_sender if manual_email_sender is not None else OfflineManualEmailSender()
    )
    int_relay_broker = IntegratedRelayBroker(
        ledger=int_ledger,
        sessions=int_sessions,
        field_broker=int_broker,
        llm_provider=provider,
        oem_store=effective_oem_store,
        controller=controller,
        manual_email_sender=effective_email_sender,
        max_duration_seconds=int_budget.config.max_duration_seconds,
        clock=int_clock,
    )
    int_broker.set_on_sheet_ack_granted(int_relay_broker.maybe_send_greeting)
    effective_nameplate_extractor: NameplateExtractor = (
        nameplate_extractor if nameplate_extractor is not None else OfflineNameplateExtractor()
    )
    integrated_state = IntegratedAppState(
        devices=int_devices,
        ledger=int_ledger,
        budget=int_budget,
        sessions=int_sessions,
        field_broker=int_broker,
        relay_broker=int_relay_broker,
        livekit_broker=int_livekit_broker,
        twilio_auth_token=effective_twilio_token,
        nameplate_extractor=effective_nameplate_extractor,
        oem_store=effective_oem_store,
    )
    app.state.integrated = integrated_state
    app.include_router(create_integrated_router(integrated_state))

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
        reservation = budget_guard.reserve_call(call_sid, budget_window, default_call_minutes)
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
        await gw.handle_websocket(websocket)

    return app


def _default_db_path() -> str:
    return os.environ.get("MIRA_VOICE_DB_PATH", ":memory:")


# Module-level ASGI target for `uvicorn mira_voice.app:app` (Dockerfile CMD)
app: FastAPI = create_app(_default_db_path())
