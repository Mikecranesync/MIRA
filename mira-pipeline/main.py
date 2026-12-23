"""MIRA Pipeline — OpenAI-compatible API wrapping GSDEngine.

Open WebUI connects to this service as an additional model provider.
The pipeline appears as "MIRA Diagnostic" in the model selector.
All chat messages routed to this model go through the full GSD
diagnostic workflow (FSM, RAG, guardrails, safety keywords).
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import os
import sqlite3
import sys
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from PIL import Image
from pydantic import BaseModel
from starlette.responses import JSONResponse

# GSDEngine lives in shared/ — mounted at build time from mira-bots/
sys.path.insert(0, os.path.dirname(__file__))
import threading

from feedback_sync import run_loop as feedback_sync_loop
from memory import ConversationMemory
from qr_bridge import build_clear_cookie_header, process_pending_scan
from shared.engine import Supervisor
from shared.sentry_agent_tracing import (
    capture_agent_error,
    flush_sentry,
    init_sentry,
    isolated_trace_scope,
    set_conversation_context,
)
from shared.telemetry import flush as _telemetry_flush
from shared.telemetry import span as _telemetry_span
from shared.telemetry import trace as _telemetry_trace

# Explicit handler setup: logging.basicConfig() is a no-op once uvicorn has
# already installed its own handlers on the root logger, so we configure our
# named logger directly to guarantee PIPELINE_CALL lines appear in docker logs.
logger = logging.getLogger("mira-pipeline")
logger.setLevel(logging.INFO)
if not logger.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(asctime)s %(name)s %(levelname)s %(message)s"))
    logger.addHandler(_handler)
logger.propagate = True

# ── Configuration ────────────────────────────────────────────────────────────

PIPELINE_API_KEY = os.getenv("PIPELINE_API_KEY", "")
DB_PATH = os.getenv("MIRA_DB_PATH", "/data/mira.db")
_API_RATE_LIMIT_RPM = int(os.getenv("API_RATE_LIMIT_RPM", "100"))
_API_RATE_WINDOW = 60  # seconds

# {client_key: [monotonic_timestamp, ...]}
_api_rate_windows: dict[str, list[float]] = {}
OPENWEBUI_URL = os.getenv("OPENWEBUI_BASE_URL", "http://mira-core:8080")
OPENWEBUI_API_KEY = os.getenv("OPENWEBUI_API_KEY", "")
COLLECTION_ID = os.getenv("KNOWLEDGE_COLLECTION_ID", "")
VISION_MODEL = os.getenv("VISION_MODEL", "qwen2.5vl:7b")
TENANT_ID = os.getenv("MIRA_TENANT_ID", "")
INGEST_URL = os.getenv("INGEST_SERVICE_URL", "")
MAX_VISION_PX = int(os.getenv("MAX_VISION_PX", "1024"))


# ── Image resize + ingest helpers ────────────────────────────────────────────


def _resize_for_vision(photo_b64: str) -> str:
    """Downscale base64 image to MAX_VISION_PX longest side.

    Matches Telegram bot's _resize_for_vision — cuts vision model latency.
    Returns resized base64 string (no data: prefix). Falls back to original
    if the image can't be decoded.
    """
    try:
        raw = base64.b64decode(photo_b64)
        img = Image.open(io.BytesIO(raw))
        if max(img.size) <= MAX_VISION_PX:
            return photo_b64
        w, h = img.size
        ratio = MAX_VISION_PX / max(w, h)
        img = img.resize((int(w * ratio), int(h * ratio)), Image.LANCZOS)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=85)
        logger.info("IMAGE_RESIZE %dx%d → %dx%d", w, h, img.width, img.height)
        return base64.b64encode(buf.getvalue()).decode()
    except Exception as e:
        logger.warning("IMAGE_RESIZE skipped: %s", e)
        return photo_b64


async def _ingest_photo_background(photo_b64: str, asset_tag: str) -> None:
    """POST photo to mira-ingest for KB storage. Non-blocking — never raises."""
    if not INGEST_URL:
        return
    try:
        photo_bytes = base64.b64decode(photo_b64)
        async with httpx.AsyncClient(timeout=120) as client:
            resp = await client.post(
                f"{INGEST_URL}/ingest/photo",
                data={"asset_tag": asset_tag},
                files={"image": ("photo.jpg", photo_bytes, "image/jpeg")},
            )
            if resp.status_code == 200:
                logger.info("INGEST_PHOTO asset=%s id=%s", asset_tag, resp.json().get("id"))
            else:
                logger.warning("INGEST_PHOTO failed %s: %s", resp.status_code, resp.text[:200])
    except Exception as e:
        logger.error("INGEST_PHOTO error: %s", e)


# ── PDF ingest helper (P0-3) ─────────────────────────────────────────────────


async def _ingest_pdf_background(file_id: str, filename: str, tenant_id: str) -> None:
    """Fetch a PDF from OW's file API and forward it to mira-ingest.

    Runs as a background task — never raises, never blocks the chat response.
    OW stores uploaded files at GET /api/v1/files/{file_id}/content.
    mira-ingest's /ingest/document-kb handles Docling processing, collection
    routing, and NeonDB persistence.
    """
    if not INGEST_URL or not OPENWEBUI_URL:
        logger.debug("P0-3 PDF ingest skipped — INGEST_SERVICE_URL or OPENWEBUI_BASE_URL not set")
        return

    headers: dict[str, str] = {}
    if OPENWEBUI_API_KEY:
        headers["Authorization"] = f"Bearer {OPENWEBUI_API_KEY}"

    try:
        async with httpx.AsyncClient(timeout=60) as client:
            # Fetch raw PDF bytes from OW's file storage
            fetch_resp = await client.get(
                f"{OPENWEBUI_URL}/api/v1/files/{file_id}/content",
                headers=headers,
            )
            fetch_resp.raise_for_status()
            pdf_bytes = fetch_resp.content

        async with httpx.AsyncClient(timeout=120) as client:
            ingest_resp = await client.post(
                f"{INGEST_URL}/ingest/document-kb",
                files={"file": (filename, pdf_bytes, "application/pdf")},
                data={"equipment_type": tenant_id or ""},
            )
            if ingest_resp.status_code == 200:
                result = ingest_resp.json()
                logger.info(
                    "P0-3 PDF ingested: filename=%s collection=%s file_id=%s tenant=%s",
                    filename,
                    result.get("collection_name", "?"),
                    file_id,
                    tenant_id,
                )
            else:
                logger.warning(
                    "P0-3 PDF ingest returned %s for %s: %s",
                    ingest_resp.status_code,
                    filename,
                    ingest_resp.text[:200],
                )
    except Exception as exc:
        logger.error("P0-3 PDF ingest error for %s (file_id=%s): %s", filename, file_id, exc)


# ── Regenerate helpers (P0-2) ────────────────────────────────────────────────


def _detect_and_rollback_regenerate(db_path: str, chat_id: str, user_message: str) -> bool:
    """Detect an OW Regenerate and roll back FSM state if confirmed.

    Open WebUI's Regenerate button strips the last assistant message and
    resends the identical user query.  The GSD engine would then advance the
    FSM a second time for the same turn, corrupting diagnostic state.

    Detection: query the ``interactions`` table for the most recent entry for
    this chat_id.  If ``user_message`` matches, it is a regenerate.

    Rollback: find the FSM state from the interaction BEFORE the last one and
    write it back to ``conversation_state``.  The engine will then re-process
    the message starting from the correct prior state.

    Returns True if a rollback was performed, False otherwise.
    """
    try:
        db = sqlite3.connect(db_path)
        db.execute("PRAGMA journal_mode=WAL")
        db.row_factory = sqlite3.Row

        rows = db.execute(
            """SELECT id, user_message, fsm_state
               FROM interactions
               WHERE chat_id = ?
               ORDER BY id DESC
               LIMIT 2""",
            (chat_id,),
        ).fetchall()

        if not rows:
            db.close()
            return False

        last = rows[0]
        if last["user_message"].strip() != user_message.strip():
            db.close()
            return False

        # It's a regenerate.  Determine the state to restore:
        # rows[1] is the interaction *before* the one we're rolling back, so
        # its fsm_state is the FSM position we should restart from.
        # If there is no prior row the session started at IDLE.
        prior_state = rows[1]["fsm_state"] if len(rows) > 1 else "IDLE"
        prior_state = prior_state or "IDLE"

        db.execute(
            """UPDATE conversation_state
               SET state = ?, updated_at = CURRENT_TIMESTAMP
               WHERE chat_id = ?""",
            (prior_state, chat_id),
        )
        # Also remove the last interaction row so history stays consistent
        db.execute("DELETE FROM interactions WHERE id = ?", (last["id"],))
        db.commit()
        db.close()

        logger.info(
            "P0-2 REGENERATE chat_id=%s rolled back to state=%s (was: %s)",
            chat_id,
            prior_state,
            last["fsm_state"],
        )
        return True

    except Exception as exc:
        logger.warning("P0-2 regenerate check failed (non-fatal): %s", exc)
        return False


# ── App ──────────────────────────────────────────────────────────────────────


def _app_version() -> str:
    """Deploy identity for /health and the startup log.

    `/VERSION` was retired 2026-08-02 (#3064) — the version is derived from the
    git tag and baked in as MIRA_APP_VERSION at image-build time (Dockerfile ARG
    ← docker-compose build arg ← deploy-vps.yml). The legacy `/app/VERSION` read
    is kept as a fallback so an older image still reports its own version rather
    than "unknown"; both absent ⇒ "unknown", never an exception.
    """
    env = os.getenv("MIRA_APP_VERSION", "").strip()
    if env:
        return env
    try:
        return Path("/app/VERSION").read_text().strip() or "unknown"
    except OSError:
        return "unknown"


engine: Supervisor | None = None
memory: ConversationMemory | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    global engine, memory
    _ver = _app_version()
    init_sentry("mira-pipeline", release=_ver if _ver != "unknown" else None)
    engine = Supervisor(
        db_path=DB_PATH,
        openwebui_url=OPENWEBUI_URL,
        api_key=OPENWEBUI_API_KEY,
        collection_id=COLLECTION_ID,
        vision_model=VISION_MODEL,
        tenant_id=TENANT_ID or None,
    )
    try:
        memory = ConversationMemory()
        logger.info("ConversationMemory enabled")
    except Exception as e:
        logger.warning("ConversationMemory disabled: %s", e)
        memory = None
    # Start feedback sync background thread (polls Open WebUI DB for new ratings)
    sync_thread = threading.Thread(target=feedback_sync_loop, daemon=True)
    sync_thread.start()
    # Start PM midnight scheduler — fires daily at UTC midnight, creates WOs for due PMs
    from shared.pm_scheduler import run_midnight_scheduler

    asyncio.create_task(run_midnight_scheduler())
    logger.info("MIRA Pipeline started — version=%s db=%s", _ver, DB_PATH)
    yield
    flush_sentry()
    engine = None
    memory = None


app = FastAPI(title="MIRA Pipeline", docs_url=None, redoc_url=None, lifespan=lifespan)

from connector_import import router as _connector_import_router  # noqa: E402
from eval_api import router as _eval_router  # noqa: E402
from ignition_chat import build_router as _build_ignition_chat_router  # noqa: E402

app.include_router(_eval_router)
app.include_router(_connector_import_router)
# Ignition Module → Cloud chat endpoint (HMAC-verified, NOT bearer-authed).
# The endpoint runs the same Supervisor engine as /v1/chat/completions but
# behind HMAC instead of the OpenAI-compat bearer. Auth bypass for this path
# is wired into the _auth middleware below.
app.include_router(_build_ignition_chat_router(lambda: engine))


# ── Auth middleware ──────────────────────────────────────────────────────────


@app.middleware("http")
async def _auth(request: Request, call_next):
    if request.url.path in (
        "/health",
        "/v1/models",
        "/eval/latest",
        "/eval/list",
        "/webhook/signup",
        "/api/agents/public-status",
        # Ignition Module uses HMAC-SHA256, not bearer — enforced in the route itself.
        "/api/v1/ignition/chat",
        "/api/v1/audit",
    ):
        return await call_next(request)
    # Localhost requests (docker-exec eval, internal health checks) skip auth
    client_host = request.client.host if request.client else ""
    if PIPELINE_API_KEY and client_host not in ("127.0.0.1", "::1"):
        auth = request.headers.get("Authorization", "")
        expected = f"Bearer {PIPELINE_API_KEY}"
        if auth != expected:
            return JSONResponse(status_code=401, content={"error": "Unauthorized"})
    return await call_next(request)


@app.middleware("http")
async def _rate_limit(request: Request, call_next):
    """Per-client sliding-window rate limit: _API_RATE_LIMIT_RPM requests/minute."""
    if request.url.path in ("/health", "/v1/models"):
        return await call_next(request)

    # Key by Authorization header (tenant) or remote IP
    auth = request.headers.get("Authorization", "")
    client_key = auth or (request.client.host if request.client else "unknown")

    now = time.monotonic()
    window = [ts for ts in _api_rate_windows.get(client_key, []) if now - ts < _API_RATE_WINDOW]

    if len(window) >= _API_RATE_LIMIT_RPM:
        _api_rate_windows[client_key] = window
        reset_in = max(1, int(_API_RATE_WINDOW - (now - window[0])))
        logger.warning(
            "API_RATE_LIMIT_HIT client=%s requests=%d",
            client_key[:30],
            len(window),
        )
        return JSONResponse(
            status_code=429,
            content={"error": "Too Many Requests — slow down and retry"},
            headers={
                "X-RateLimit-Limit": str(_API_RATE_LIMIT_RPM),
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset": str(reset_in),
                "Retry-After": str(reset_in),
            },
        )

    window.append(now)
    _api_rate_windows[client_key] = window

    response = await call_next(request)
    # Attach rate-limit headers to all non-429 responses
    remaining = max(0, _API_RATE_LIMIT_RPM - len(window))
    response.headers["X-RateLimit-Limit"] = str(_API_RATE_LIMIT_RPM)
    response.headers["X-RateLimit-Remaining"] = str(remaining)
    return response


# ── Health ───────────────────────────────────────────────────────────────────


@app.get("/health")
async def health():
    return {"status": "ok", "engine": engine is not None, "version": _app_version()}


# ── OpenAI-compatible: GET /v1/models ────────────────────────────────────────


@app.get("/v1/models")
async def list_models():
    return {
        "object": "list",
        "data": [
            {
                "id": "mira-diagnostic",
                "object": "model",
                "created": 1700000000,
                "owned_by": "factorylm",
                "name": "MIRA Diagnostic",
                "info": {
                    "meta": {
                        "capabilities": {
                            "vision": True,
                        },
                    },
                },
            }
        ],
    }


# ── OpenAI-compatible: POST /v1/chat/completions ────────────────────────────


class ChatMessage(BaseModel):
    role: str
    content: str | list


class ChatCompletionRequest(BaseModel):
    model: str = "mira-diagnostic"
    messages: list[ChatMessage]
    stream: bool = False
    user: str | dict | None = None
    metadata: dict | None = None
    model_config = {"extra": "allow"}


@app.post("/v1/chat/completions")
async def chat_completions(request: Request, req: ChatCompletionRequest):
    if engine is None:
        raise HTTPException(503, "Supervisor not initialized")

    # Extract last user message (text + all images for multi-photo burst support)
    last_user_msg = ""
    photos_b64: list[str] = []
    for msg in reversed(req.messages):
        if msg.role != "user":
            continue
        if isinstance(msg.content, str):
            last_user_msg = msg.content
        elif isinstance(msg.content, list):
            for part in msg.content:
                if isinstance(part, dict):
                    if part.get("type") == "text":
                        last_user_msg = part.get("text", "")
                    elif part.get("type") == "image_url":
                        url = part.get("image_url", {}).get("url", "")
                        if url.startswith("data:") and "," in url:
                            photos_b64.append(url.split(",", 1)[-1])
        break
    # Single-photo backward-compat alias
    photo_b64 = photos_b64[0] if photos_b64 else None

    if not last_user_msg and not photo_b64:
        raise HTTPException(400, "No user message found")

    # ── Open WebUI synthetic-task filter ────────────────────────────────────
    # Open WebUI fires internal requests for: title generation, tag generation,
    # follow-up suggestions, web-search query building, and the Continue button.
    # These must NEVER reach the GSD engine (they would corrupt FSM state).
    #
    # Three detection layers:
    #  A) "### Task: Continue …" — Continue button; echo last assistant turn.
    #  B) Task directive anywhere in user message (OW appends after history too).
    #  C) System-role message containing title/tag generation instructions.

    def _owui_synthetic_reply(content: str = "") -> dict:
        return {
            "id": f"chatcmpl-{uuid.uuid4().hex[:12]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": "mira-diagnostic",
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": content},
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        }

    # Layer A — Continue button
    stripped_msg = last_user_msg.lstrip()
    if stripped_msg.startswith("### Task: Continue"):
        last_assistant = ""
        for msg in reversed(req.messages):
            if msg.role == "assistant":
                content = msg.content
                if isinstance(content, list):
                    last_assistant = " ".join(
                        p.get("text", "")
                        for p in content
                        if isinstance(p, dict) and p.get("type") == "text"
                    ).strip()
                else:
                    last_assistant = str(content)
                break
        logger.info(
            "OWUI Continue intercepted — echoing last assistant turn (%d chars)",
            len(last_assistant),
        )
        return _owui_synthetic_reply(last_assistant)

    # Layer B — task directive anywhere in the user message (start OR appended)
    _OWUI_TASK_PATTERNS = (
        "### Task:",
        "Suggest ",
        "Generate a title",
        "generate a title",
        "Create a concise",
        "create a concise",
        "Generate 1-3 broad tags",
        "generate 1-3 broad tags",
        "Generate 3 questions",
        "generate 3 questions",
        "generate follow-up",
        "Generate follow-up",
        "Analyze the chat history to determine",
        "analyze the chat history to determine",
    )
    if any(pat in last_user_msg for pat in _OWUI_TASK_PATTERNS):
        logger.info("OWUI synthetic task filtered (user msg): %.60s", last_user_msg)
        return _owui_synthetic_reply()

    # Layer C — system message contains title/tag/search generation directives
    _OWUI_SYSTEM_PATTERNS = (
        "concise, 3-5 word title",
        "Generate 1-3 broad tags",
        "generate 1-3 broad tags",
        "You are a title generator",
        "you are a title generator",
        "generate a search query",
        "Generate a search query",
    )
    for msg in req.messages:
        if msg.role != "system":
            continue
        sys_text = msg.content if isinstance(msg.content, str) else ""
        if any(pat in sys_text for pat in _OWUI_SYSTEM_PATTERNS):
            logger.info("OWUI synthetic task filtered (system msg): %.60s", sys_text)
            return _owui_synthetic_reply()
        break  # only inspect the first system message

    # Extract user identity from Open WebUI forwarded headers (per-conversation)
    chat_id = (
        request.headers.get("X-OpenWebUI-Chat-Id")
        or request.headers.get("x-openwebui-chat-id")
        or (req.user.get("id") if isinstance(req.user, dict) else None)
        or (req.user if isinstance(req.user, str) and req.user else None)
        or (req.metadata.get("chat_id") if req.metadata else None)
        or "openwebui_anonymous"
    )

    # Handle reset command — reset wins over any pending QR scan (Option B, #409).
    # If a tech explicitly resets they want a clean slate; the 5-min scan cookie
    # can be re-triggered by re-scanning the QR code.
    reset_phrases = (
        "/reset",
        "reset",
        "start over",
        "new session",
        "never mind",
        "nevermind",
        "wrong chat",
        "ignore that",
        "that wasn't for you",
        "that wasnt for you",
        "scratch that",
    )
    if last_user_msg.strip().lower() in reset_phrases or any(
        last_user_msg.strip().lower().startswith(p) for p in ("never mind", "nevermind", "wrong ")
    ):
        engine.reset(chat_id)
        logger.info("FSM_RESET chat_id=%s", chat_id)
        reset_body = {
            "id": f"chatcmpl-{uuid.uuid4().hex[:12]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": "mira-diagnostic",
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": "Conversation reset. What equipment needs help?",
                    },
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        }
        return JSONResponse(content=reset_body, headers={"Set-Cookie": build_clear_cookie_header()})

    # QR Bridge — if the request carries a mira_pending_scan cookie (set by the
    # scan redirect route in mira-web), look up the scan in NeonDB and seed
    # session_memory so the engine's IDLE-state load_session() hook picks up
    # the asset context on this turn. Runs AFTER reset check (reset wins, #409).
    cookie_header = request.headers.get("cookie")
    seeded = process_pending_scan(cookie_header, chat_id)
    if seeded:
        logger.info("QR_BRIDGE chat_id=%s seeded from pending-scan cookie", chat_id)

    # P0-3: Route PDF attachments to mira-ingest before touching the GSD engine.
    # OW passes uploaded files in the request body under a "files" key that is
    # outside the OpenAI spec — captured via model_extra (extra="allow").
    # Each entry looks like: {"type": "file", "file": {"id": ..., "name": ...}}
    # or the flat variant: {"id": ..., "name": ..., "type": "application/pdf"}.
    # We fire-and-forget ingest; the chat response is not held up.
    ow_files: list = req.model_extra.get("files", []) if req.model_extra else []
    for file_entry in ow_files:
        inner = file_entry.get("file", file_entry)  # unwrap nested "file" key if present
        fid = inner.get("id") or inner.get("file_id") or ""
        fname = inner.get("name") or inner.get("filename") or ""
        ftype = (inner.get("type") or inner.get("content_type") or "").lower()
        is_pdf = ftype == "application/pdf" or fname.lower().endswith(".pdf")
        if fid and is_pdf:
            asyncio.create_task(
                _ingest_pdf_background(fid, fname or "document.pdf", TENANT_ID or chat_id)
            )
            logger.info("P0-3 PDF queued for ingest: file_id=%s name=%s", fid, fname)

    # P0-2: Detect regenerate — if OW is replaying the same user message for
    # this chat session, roll the FSM back to its pre-turn state before calling
    # the engine so we don't advance the diagnostic state twice.
    _detect_and_rollback_regenerate(DB_PATH, chat_id, last_user_msg)

    # Resize all images for vision model (matches Telegram bot behavior)
    if photos_b64:
        photos_b64 = [_resize_for_vision(b) for b in photos_b64]
        photo_b64 = photos_b64[0]

    # Memory retrieval — inject past facts into the message context
    memory_block = ""
    if memory and chat_id != "openwebui_anonymous":
        try:
            memories = memory.search(chat_id, last_user_msg)
            memory_block = memory.format_memory_block(memories)
            if memory_block:
                logger.info("MEMORY_INJECT chat_id=%s memories=%d", chat_id, len(memories))
        except Exception as e:
            logger.warning("Memory search failed: %s", e)

    # Prepend memory context to the user message so the engine sees it
    effective_message = last_user_msg
    if memory_block:
        effective_message = (
            f"[MIRA MEMORY — facts from this session]\n{memory_block}\n"
            f"[END MEMORY]\n\n{last_user_msg}"
        )

    t0 = time.monotonic()
    with isolated_trace_scope(dict(request.headers)):
        set_conversation_context(
            conversation_id=f"openwebui:{chat_id}",
            user_id=f"owui:{chat_id}",
            tags={"channel": "openwebui", "has_photo": bool(photo_b64)},
        )
        _trace = _telemetry_trace(
            "chat_completion",
            user_id=chat_id,
            metadata={"has_photo": bool(photo_b64), "photo_count": len(photos_b64)},
        )
        try:
            with _telemetry_span(_trace, "engine_process", input={"message": last_user_msg[:200]}):
                if len(photos_b64) > 1:
                    logger.info("MULTI_PHOTO chat_id=%s count=%d", chat_id, len(photos_b64))
                    reply = await engine.process_multi_photo(
                        chat_id=chat_id,
                        message=effective_message,
                        photos_b64=photos_b64,
                        platform="openwebui",
                    )
                else:
                    reply = await engine.process(
                        chat_id=chat_id,
                        message=effective_message,
                        photo_b64=photo_b64,
                        platform="openwebui",
                    )
        except Exception as e:
            logger.error("ENGINE_ERROR chat_id=%s: %s", chat_id, e)
            capture_agent_error(
                e,
                tags={"channel": "openwebui", "stage": "chat_completions"},
                extras={"chat_id": chat_id},
            )
            reply = "MIRA encountered an error processing your request. Please try again."
    latency_ms = int((time.monotonic() - t0) * 1000)
    _trace.update(output={"reply_preview": reply[:200], "latency_ms": latency_ms})
    _telemetry_flush()
    logger.info("PIPELINE_CALL chat_id=%s latency_ms=%d len=%d", chat_id, latency_ms, len(reply))

    # Memory extraction — store facts from this turn (non-blocking)
    if memory and chat_id != "openwebui_anonymous":
        try:
            memory.extract_and_store(chat_id, last_user_msg, reply)
        except Exception as e:
            logger.warning("Memory extract failed: %s", e)

    # Queue photo for KB ingest in background (non-blocking)
    if photo_b64:
        asset_tag = last_user_msg.split()[0] if last_user_msg.strip() else "UNKNOWN"
        asyncio.create_task(_ingest_photo_background(photo_b64, asset_tag))

    completion_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"
    created = int(time.time())

    if req.stream:
        return _stream_response(reply, completion_id, created)

    response_dict = {
        "id": completion_id,
        "object": "chat.completion",
        "created": created,
        "model": "mira-diagnostic",
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": reply},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
    }

    # If a QR scan was seeded this turn, clear the one-shot cookie.
    if seeded:
        return JSONResponse(
            content=response_dict,
            headers={"Set-Cookie": build_clear_cookie_header()},
        )
    return response_dict


# ── Admin: Briefing Profiles ─────────────────────────────────────────────────


class BriefingProfileCreate(BaseModel):
    user_id: str
    tenant_id: str = "default"
    role: str = "technician"
    assigned_assets: list[str] = []
    shift: str = "day"
    preferred_channel: str = "push"
    preferred_time: str = "06:00"
    email: str = ""
    language: str = "en"
    include_kpis: bool = False
    include_open_wos: bool = True
    include_team_activity: bool = False
    digest_length: str = "short"


@app.post("/api/briefing/profiles", status_code=201)
async def create_briefing_profile(profile: BriefingProfileCreate):
    """Create or upsert a briefing profile in NeonDB."""
    neon_url = os.getenv("NEON_DATABASE_URL", "")
    if not neon_url:
        raise HTTPException(503, "NEON_DATABASE_URL not configured")
    try:
        from sqlalchemy import NullPool, create_engine, text

        engine_db = create_engine(
            neon_url,
            poolclass=NullPool,
            connect_args={"sslmode": "require"},
            pool_pre_ping=True,
        )
        with engine_db.begin() as conn:
            conn.execute(
                text(
                    """
                    INSERT INTO briefing_profiles
                        (user_id, tenant_id, role, assigned_assets, shift,
                         preferred_channel, preferred_time, email, language,
                         include_kpis, include_open_wos, include_team_activity, digest_length)
                    VALUES
                        (:user_id, :tenant_id, :role, :assigned_assets, :shift,
                         :preferred_channel, :preferred_time, :email, :language,
                         :include_kpis, :include_open_wos, :include_team_activity, :digest_length)
                    ON CONFLICT (user_id, tenant_id) DO UPDATE SET
                        role = EXCLUDED.role,
                        assigned_assets = EXCLUDED.assigned_assets,
                        shift = EXCLUDED.shift,
                        preferred_channel = EXCLUDED.preferred_channel,
                        preferred_time = EXCLUDED.preferred_time,
                        email = EXCLUDED.email,
                        language = EXCLUDED.language,
                        include_kpis = EXCLUDED.include_kpis,
                        include_open_wos = EXCLUDED.include_open_wos,
                        include_team_activity = EXCLUDED.include_team_activity,
                        digest_length = EXCLUDED.digest_length,
                        updated_at = NOW()
                    """
                ),
                {**profile.model_dump(), "assigned_assets": profile.assigned_assets},
            )
        return {"status": "ok", "user_id": profile.user_id, "tenant_id": profile.tenant_id}
    except Exception as exc:
        logger.error("create_briefing_profile failed: %s", exc)
        raise HTTPException(500, f"DB error: {exc}") from exc


@app.get("/api/briefing/profiles/{tenant_id}")
async def list_briefing_profiles(tenant_id: str):
    """List all briefing profiles for a tenant."""
    neon_url = os.getenv("NEON_DATABASE_URL", "")
    if not neon_url:
        raise HTTPException(503, "NEON_DATABASE_URL not configured")
    try:
        from sqlalchemy import NullPool, create_engine, text

        engine_db = create_engine(
            neon_url,
            poolclass=NullPool,
            connect_args={"sslmode": "require"},
            pool_pre_ping=True,
        )
        with engine_db.connect() as conn:
            rows = (
                conn.execute(
                    text("SELECT * FROM briefing_profiles WHERE tenant_id = :tid ORDER BY user_id"),
                    {"tid": tenant_id},
                )
                .mappings()
                .all()
            )
        return {"tenant_id": tenant_id, "profiles": [dict(r) for r in rows]}
    except Exception as exc:
        logger.error("list_briefing_profiles failed: %s", exc)
        raise HTTPException(500, f"DB error: {exc}") from exc


# ── Debug: Session Photo — GET /v1/debug/photo/{chat_id} ────────────────────


@app.get("/v1/debug/photo/{chat_id}")
async def get_session_photo(chat_id: str):
    """Return the session photo for a given chat_id (debugging)."""
    from starlette.responses import FileResponse

    photo_dir = Path(DB_PATH).parent / "session_photos"
    photo_path = photo_dir / f"{chat_id}.jpg"
    if not photo_path.exists():
        raise HTTPException(404, f"No session photo for chat {chat_id}")
    return FileResponse(str(photo_path), media_type="image/jpeg")


# ── Debug: Conversation State — GET /v1/debug/state/{chat_id} ───────────────


@app.get("/v1/debug/state/{chat_id}")
async def get_conversation_state(chat_id: str):
    """Return full conversation state for debugging."""
    import sqlite3 as _sqlite3

    db = _sqlite3.connect(DB_PATH)
    db.row_factory = _sqlite3.Row
    row = db.execute("SELECT * FROM conversation_state WHERE chat_id = ?", (chat_id,)).fetchone()
    db.close()
    if not row:
        raise HTTPException(404, f"No state for chat {chat_id}")
    import json as _json

    ctx = _json.loads(row["context"]) if row["context"] else {}
    return {
        "chat_id": row["chat_id"],
        "state": row["state"],
        "exchange_count": row["exchange_count"],
        "asset_identified": row["asset_identified"],
        "fault_category": row["fault_category"],
        "history": ctx.get("history", []),
        "session_context": ctx.get("session_context", {}),
        "photo_url": f"/v1/debug/photo/{chat_id}",
    }


# ── Debug: Recent Sessions — GET /v1/debug/sessions ─────────────────────────


@app.get("/v1/debug/sessions")
async def list_recent_sessions():
    """List recent conversation sessions for debugging."""
    import sqlite3 as _sqlite3

    db = _sqlite3.connect(DB_PATH)
    db.row_factory = _sqlite3.Row
    rows = db.execute(
        "SELECT chat_id, state, exchange_count, asset_identified, updated_at "
        "FROM conversation_state ORDER BY rowid DESC LIMIT 10"
    ).fetchall()
    db.close()
    photo_dir = Path(DB_PATH).parent / "session_photos"
    return [
        {
            "chat_id": r["chat_id"],
            "state": r["state"],
            "exchanges": r["exchange_count"],
            "asset": (r["asset_identified"] or "")[:80],
            "has_photo": (photo_dir / f"{r['chat_id']}.jpg").exists(),
        }
        for r in rows
    ]


# ── Debug: API Spend — GET /v1/debug/spend ──────────────────────────────────


@app.get("/v1/debug/spend")
async def api_spend():
    """Return API spend breakdown: today, 7-day, 30-day, by provider."""
    import sqlite3 as _sqlite3

    db = _sqlite3.connect(DB_PATH)
    db.execute("PRAGMA journal_mode=WAL")

    def _query(where: str) -> list[dict]:
        rows = db.execute(
            f"SELECT model, COUNT(*) as calls, "
            f"COALESCE(SUM(input_tokens),0) as input_tokens, "
            f"COALESCE(SUM(output_tokens),0) as output_tokens "
            f"FROM api_usage WHERE {where} GROUP BY model ORDER BY input_tokens DESC"
        ).fetchall()
        results = []
        for r in rows:
            model, calls, inp, out = r
            cost = 0.0  # All current providers (Groq/Cerebras/Gemini) are free-tier
            results.append(
                {
                    "model": model,
                    "calls": calls,
                    "input": inp,
                    "output": out,
                    "cost": round(cost, 4),
                }
            )
        return results

    today = _query("DATE(timestamp) = DATE('now')")
    week = _query("timestamp > datetime('now', '-7 days')")
    month = _query("timestamp > datetime('now', '-30 days')")

    total_row = db.execute(
        "SELECT COUNT(*), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0) "
        "FROM api_usage"
    ).fetchone()
    db.close()

    def _sum_cost(rows: list[dict]) -> float:
        return round(sum(r["cost"] for r in rows), 4)

    return {
        "today": {"providers": today, "total_cost": _sum_cost(today)},
        "7_day": {"providers": week, "total_cost": _sum_cost(week)},
        "30_day": {"providers": month, "total_cost": _sum_cost(month)},
        "all_time": {
            "calls": total_row[0],
            "input_tokens": total_row[1],
            "output_tokens": total_row[2],
        },
        "daily_cap": float(os.getenv("CLAUDE_DAILY_SPEND_CAP", "1.00")),
    }


# ── Feedback — POST /v1/feedback ────────────────────────────────────────────


class FeedbackRequest(BaseModel):
    chat_id: str
    rating: str  # "up" or "down"
    reason: str = ""
    model_config = {"extra": "allow"}


@app.post("/v1/feedback")
async def submit_feedback(req: FeedbackRequest):
    """Capture thumbs-up/down rating and write to mira.db feedback_log."""
    if engine is None:
        raise HTTPException(503, "Supervisor not initialized")

    feedback = "positive" if req.rating in ("up", "1", "positive") else "negative"
    engine.log_feedback(req.chat_id, feedback, req.reason)
    logger.info("FEEDBACK chat_id=%s rating=%s reason=%r", req.chat_id, feedback, req.reason)
    return {"ok": True, "chat_id": req.chat_id, "feedback": feedback}


# ── Learning Stats — GET /v1/learning-stats ─────────────────────────────────


@app.get("/v1/learning-stats")
async def learning_stats():
    """Return feedback counts and fine-tune readiness."""
    import sqlite3 as _sqlite3

    db = _sqlite3.connect(DB_PATH)
    db.execute("PRAGMA journal_mode=WAL")

    total_approved = db.execute(
        "SELECT COUNT(*) FROM feedback_log WHERE feedback = 'positive'"
    ).fetchone()[0]
    total_rejected = db.execute(
        "SELECT COUNT(*) FROM feedback_log WHERE feedback = 'negative'"
    ).fetchone()[0]
    approved_today = db.execute(
        "SELECT COUNT(*) FROM feedback_log WHERE feedback = 'positive' AND created_at >= date('now')"
    ).fetchone()[0]
    total_conversations = db.execute("SELECT COUNT(*) FROM conversation_state").fetchone()[0]
    db.close()

    min_examples = 50
    return {
        "total_approved": total_approved,
        "total_rejected": total_rejected,
        "approved_today": approved_today,
        "total_conversations": total_conversations,
        "current_model_version": "v0.6.0-base",
        "min_examples_needed": min_examples,
        "ready_to_finetune": total_approved >= min_examples,
        "days_until_finetune": max(0, min_examples - total_approved),
    }


# ── Memory Stats — GET /v1/memory-stats ─────────────────────────────────────


@app.get("/v1/memory-stats")
async def memory_stats():
    """Return memory store statistics."""
    if memory is None:
        return {"enabled": False}
    stats = memory.get_stats()
    stats["enabled"] = True
    return stats


def _stream_response(reply: str, completion_id: str, created: int):
    """Yield SSE chunks in OpenAI streaming format."""

    async def _generate():
        chunk = {
            "id": completion_id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": "mira-diagnostic",
            "choices": [
                {
                    "index": 0,
                    "delta": {"role": "assistant", "content": reply},
                    "finish_reason": None,
                }
            ],
        }
        yield f"data: {json.dumps(chunk)}\n\n"

        done_chunk = {
            "id": completion_id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": "mira-diagnostic",
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
        }
        yield f"data: {json.dumps(done_chunk)}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(_generate(), media_type="text/event-stream")


# ── Webhook: new user signup notification ───────────────────────────────────

_SMTP_HOST = "smtp.gmail.com"
_SMTP_PORT = 587
_GOOGLE_USER = os.getenv("GOOGLE_USER", "mike@cranesync.com")
_GOOGLE_APP_PASSWORD = os.getenv("GOOGLE_APP_PASSWORD", "")
_ADMIN_EMAIL = os.getenv("OPENWEBUI_ADMIN_EMAIL", "mike@cranesync.com")


@app.post("/webhook/signup")
async def webhook_signup(request: Request):
    """Receive Open WebUI signup webhook → email admin."""
    if not _GOOGLE_APP_PASSWORD:
        logger.warning("GOOGLE_APP_PASSWORD not set — signup notification skipped")
        return {"status": "skipped", "reason": "no smtp credentials"}

    try:
        body = await request.json()
    except Exception:
        return {"status": "error", "reason": "invalid json"}

    user_data = body.get("user", "{}")
    if isinstance(user_data, str):
        import json as _json

        try:
            user_data = _json.loads(user_data)
        except Exception:
            user_data = {}

    user_name = user_data.get("name", body.get("message", "Unknown"))
    user_email = user_data.get("email", "unknown")

    subject = f"New MIRA signup: {user_name}"
    text = (
        f"New user signed up for MIRA:\n\n"
        f"  Name:  {user_name}\n"
        f"  Email: {user_email}\n"
        f"  Role:  {user_data.get('role', 'user')}\n\n"
        f"Login at app.factorylm.com to manage users."
    )

    import smtplib
    from email.mime.text import MIMEText

    try:
        msg = MIMEText(text)
        msg["Subject"] = subject
        msg["From"] = _GOOGLE_USER
        msg["To"] = _ADMIN_EMAIL

        with smtplib.SMTP(_SMTP_HOST, _SMTP_PORT) as server:
            server.starttls()
            server.login(_GOOGLE_USER, _GOOGLE_APP_PASSWORD)
            server.sendmail(_GOOGLE_USER, _ADMIN_EMAIL, msg.as_string())

        logger.info("Signup notification sent to %s for user %s", _ADMIN_EMAIL, user_email)
        return {"status": "sent"}
    except Exception as e:
        logger.error("Failed to send signup notification: %s", e)
        return {"status": "error", "reason": str(e)}


# ── Identity Admin API ────────────────────────────────────────────────────────


def _get_identity_service():
    """Return IdentityService or raise 503."""
    import sys as _sys

    _sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "mira-bots"))
    try:
        from shared.identity.service import get_identity_service
    except ImportError as exc:
        raise HTTPException(status_code=503, detail=f"identity module unavailable: {exc}") from exc

    svc = get_identity_service()
    if svc is None:
        raise HTTPException(status_code=503, detail="NEON_DATABASE_URL not set")
    return svc


@app.get("/api/identity/users/{tenant_id}")
async def identity_list_users(tenant_id: str, request: Request):
    """List all canonical MIRA users for a tenant."""
    _require_pipeline_key(request)
    svc = _get_identity_service()
    try:
        users = await asyncio.to_thread(svc.list_users, tenant_id)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return {
        "tenant_id": tenant_id,
        "users": [{"id": u.id, "display_name": u.display_name, "email": u.email} for u in users],
    }


@app.get("/api/identity/user/{mira_user_id}")
async def identity_get_user(mira_user_id: str, request: Request):
    """Fetch a canonical user and all linked platform identities."""
    _require_pipeline_key(request)
    svc = _get_identity_service()
    try:
        user = await asyncio.to_thread(svc.get_user, mira_user_id)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    if user is None:
        raise HTTPException(status_code=404, detail="user not found")
    try:
        links = await asyncio.to_thread(svc.get_linked_platforms, mira_user_id)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return {
        "id": user.id,
        "tenant_id": user.tenant_id,
        "display_name": user.display_name,
        "email": user.email,
        "platforms": [
            {"platform": lk.platform, "external_user_id": lk.external_user_id} for lk in links
        ],
    }


class IdentityLinkRequest(BaseModel):
    mira_user_id: str
    platform: str
    external_user_id: str
    tenant_id: str


@app.post("/api/identity/link")
async def identity_link(body: IdentityLinkRequest, request: Request):
    """Manually link a platform identity to an existing MIRA user."""
    _require_pipeline_key(request)
    svc = _get_identity_service()
    try:
        link = await asyncio.to_thread(
            svc.link_identity,
            body.mira_user_id,
            body.platform,
            body.external_user_id,
            body.tenant_id,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return {"id": link.id, "mira_user_id": link.mira_user_id, "platform": link.platform}


def _require_pipeline_key(request: Request) -> None:
    if not PIPELINE_API_KEY:
        return
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer ") or auth[7:] != PIPELINE_API_KEY:
        raise HTTPException(status_code=401, detail="unauthorized")


# ── Autonomous Agents Dashboard ───────────────────────────────────────────────

_AGENT_LOG_DIR = Path(os.getenv("AGENT_LOG_DIR", "/opt/mira/data/agent-runs"))
_KNOWN_AGENTS = ["kb_builder", "prompt_optimizer", "infra_guardian"]


def _read_agent_ndjson(agent_name: str, limit: int = 10) -> list[dict]:
    """Read the last `limit` run records from an agent's NDJSON log."""
    path = _AGENT_LOG_DIR / f"{agent_name}.ndjson"
    if not path.exists():
        return []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
        runs = []
        for line in reversed(lines):
            line = line.strip()
            if line:
                try:
                    runs.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
            if len(runs) >= limit:
                break
        return runs
    except Exception:
        return []


@app.get("/api/agents/status")
async def agent_status(request: Request):
    """Dashboard: last 10 runs per agent with success/fail/escalation counts."""
    _require_pipeline_key(request)
    result = {}
    for agent_name in _KNOWN_AGENTS:
        runs = _read_agent_ndjson(agent_name, limit=10)
        if runs:
            latest = runs[0]
            result[agent_name] = {
                "last_run": latest.get("started"),
                "last_duration_s": latest.get("duration_s"),
                "last_detected": latest.get("detected", 0),
                "last_succeeded": latest.get("succeeded", 0),
                "last_failed": latest.get("failed", 0),
                "last_escalated": latest.get("escalated", 0),
                "total_runs": len(runs),
                "runs": runs,
            }
        else:
            result[agent_name] = {"last_run": None, "total_runs": 0, "runs": []}
    return result


@app.get("/api/agents/runs/{agent_name}")
async def agent_runs(agent_name: str, request: Request, limit: int = 50):
    """Detailed run history for one agent (up to 50 entries)."""
    _require_pipeline_key(request)
    if agent_name not in _KNOWN_AGENTS:
        raise HTTPException(status_code=404, detail=f"Unknown agent: {agent_name}")
    runs = _read_agent_ndjson(agent_name, limit=min(limit, 200))
    return {"agent": agent_name, "run_count": len(runs), "runs": runs}


@app.get("/api/agents/public-status")
async def agent_public_status():
    """Public (no-auth) summary of agent status — used by the /agents dashboard."""
    result = {}
    for agent_name in _KNOWN_AGENTS:
        runs = _read_agent_ndjson(agent_name, limit=10)
        if runs:
            latest = runs[0]
            result[agent_name] = {
                "last_run": latest.get("started"),
                "last_duration_s": latest.get("duration_s"),
                "last_detected": latest.get("detected", 0),
                "last_succeeded": latest.get("succeeded", 0),
                "last_failed": latest.get("failed", 0),
                "last_escalated": latest.get("escalated", 0),
                "total_runs": len(runs),
                "runs": [
                    {
                        "started": r.get("started"),
                        "succeeded": r.get("succeeded", 0),
                        "failed": r.get("failed", 0),
                        "detected": r.get("detected", 0),
                        "duration_s": r.get("duration_s"),
                    }
                    for r in runs
                ],
            }
        else:
            result[agent_name] = {
                "last_run": None,
                "total_runs": 0,
                "runs": [],
            }
    return result


@app.post("/api/agents/run/{agent_name}")
async def agent_run_now(agent_name: str, request: Request):
    """Trigger an agent run immediately. Returns AgentRunReport as JSON. Auth required."""
    _require_pipeline_key(request)
    if agent_name not in _KNOWN_AGENTS:
        raise HTTPException(status_code=404, detail=f"Unknown agent: {agent_name}")
    try:
        if agent_name == "kb_builder":
            from shared.agents.kb_builder import KBBuilderAgent

            agent = KBBuilderAgent()
        elif agent_name == "prompt_optimizer":
            from shared.agents.prompt_optimizer import PromptOptimizerAgent

            agent = PromptOptimizerAgent()
        elif agent_name == "infra_guardian":
            from shared.agents.infra_guardian import InfraGuardianAgent

            agent = InfraGuardianAgent()
        else:
            raise HTTPException(status_code=400, detail="Unknown agent")
        report = await asyncio.wait_for(agent.run(), timeout=300)
        return {
            "agent": report.agent_name,
            "started_at": report.started_at,
            "finished_at": report.finished_at,
            "duration_seconds": report.duration_seconds,
            "issues_detected": report.issues_detected,
            "actions_taken": report.actions_taken,
            "actions_succeeded": report.actions_succeeded,
            "actions_failed": report.actions_failed,
            "escalations": report.escalations,
            "details": report.details,
        }
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="Agent run timed out (300s)")
    except Exception as exc:
        logger.error("AGENT_RUN_ERROR agent=%s error=%s", agent_name, exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc


# ── PM Schedule Extractor — NORTH STAR FLYWHEEL CORE ────────────────────────
# Auto-PM Pipeline step 4: chunks → structured PM schedules → NeonDB storage
# POST /api/pm/extract  → run full extraction + store + return schedules
# GET  /api/pm/schedules → query stored schedules for a model


@app.post("/api/pm/extract")
async def pm_extract(request: Request):
    """Extract PM schedules from an equipment's indexed manual chunks.

    Body JSON: { "manufacturer": "Yaskawa", "model_number": "GA500",
                 "tenant_id": "mike", "equipment_id": null }
    """
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(400, "Invalid JSON body")

    manufacturer = str(body.get("manufacturer", "")).strip()
    model_number = str(body.get("model_number", "")).strip()
    tenant_id = str(body.get("tenant_id", "mike")).strip() or "mike"
    equipment_id = body.get("equipment_id")

    if not manufacturer or not model_number:
        raise HTTPException(400, "manufacturer and model_number are required")

    from shared.pm_extractor import (
        extract_pm_schedules,
        get_chunks_for_model,
        store_pm_schedules,
    )

    chunks = get_chunks_for_model(manufacturer, model_number, tenant_id=tenant_id)
    if not chunks:
        return {
            "manufacturer": manufacturer,
            "model_number": model_number,
            "chunks_found": 0,
            "schedules": [],
            "message": "No PM-relevant chunks found for this equipment model",
        }

    schedules = await extract_pm_schedules(chunks, manufacturer, model_number)
    stored = store_pm_schedules(
        schedules,
        manufacturer=manufacturer,
        model_number=model_number,
        tenant_id=tenant_id,
        equipment_id=equipment_id,
    )

    logger.info(
        "PM_EXTRACT manufacturer=%s model=%s chunks=%d schedules=%d stored=%d",
        manufacturer,
        model_number,
        len(chunks),
        len(schedules),
        stored,
    )

    return {
        "manufacturer": manufacturer,
        "model_number": model_number,
        "chunks_found": len(chunks),
        "schedules_extracted": len(schedules),
        "schedules_stored": stored,
        "schedules": schedules,
    }


@app.get("/api/pm/schedules")
async def pm_schedules_list(
    tenant_id: str = "mike",
    manufacturer: str = "",
    model_number: str = "",
    equipment_id: str = "",
):
    """Return stored PM schedules from NeonDB for a tenant."""
    from shared.pm_extractor import get_stored_pm_schedules

    schedules = get_stored_pm_schedules(
        tenant_id=tenant_id,
        manufacturer=manufacturer or None,
        model_number=model_number or None,
        equipment_id=equipment_id or None,
    )
    return {
        "tenant_id": tenant_id,
        "count": len(schedules),
        "schedules": schedules,
    }


# ── PM Work Order Auto-Generator — Auto-PM Pipeline step 5 ──────────────────
# POST /api/pm/generate-work-orders → check due PMs, create WOs, advance schedule


@app.post("/api/pm/generate-work-orders")
async def pm_generate_work_orders(request: Request):
    """Manually trigger PM work order generation for due schedules.

    Body JSON (optional): { "tenant_id": "mike" }
    """
    try:
        body = await request.json()
    except Exception:
        body = {}

    tenant_id: str | None = body.get("tenant_id") or None

    from shared.pm_scheduler import generate_due_work_orders

    result = await generate_due_work_orders(tenant_id=tenant_id)
    logger.info(
        "PM_GENERATE_WO_MANUAL tenant=%s created=%d due=%d",
        tenant_id,
        result["work_orders_created"],
        result["due_pms_found"],
    )
    return result
