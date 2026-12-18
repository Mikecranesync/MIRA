"""MIRA Voice — Real-Time Twilio ConversationRelay Server (v3.0).

Implements the complete v3.0-draft.2 Real Telephone AI specification:
- POST /twilio/voice        : Fail-closed HMAC-SHA1 webhook returning TwiML <ConversationRelay>
                              with Deepgram STT + industrial hints, ElevenLabs Morgan/Devon TTS,
                              and a 60s HMAC-SHA256 signed WebSocket session token.
- WS   /ws/voice            : Pre-accept signed token verification (HTTP 403 on failure),
                              call_sid binding, single-socket exclusivity, transport-envelope dedup,
                              20s ping/pong keepalive, and the full v3.0 Conversation FSM.
- GET  /r/{code}            : Voice-announced short report URL (authenticated by 6-digit recovery
                              code) showing dual Technician + Management reports from one record.
- GET  /                    : Secondary interactive testing/configuration dashboard.
- POST /api/preview/turn    : Secondary dashboard endpoint sharing the exact same v3.0 FSM.
- GET  /health              : Service readiness (OEM Pack DB + KG DB + LLM status).
"""

from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import hmac
import html
import json
import logging
import os
import re
import secrets
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlsplit, urlunsplit
from xml.sax.saxutils import escape

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response

from .intelligence import ABB_REV_D_P11_CANONICAL_SPEECH, VoiceIntelligenceEngine
from .normalizer import normalize_voice_utterance
from .safety_layer import assess_turn_safety, check_isolation_clearance
from .session_store import VoiceSessionStore, VoiceTurnRecord, WorkPacket, hash_caller_phone

_REPO_ROOT_FOR_TOOLS = Path(__file__).resolve().parent.parent
_TOOLS_DIR_FOR_APP = _REPO_ROOT_FOR_TOOLS / "tools"
if str(_TOOLS_DIR_FOR_APP) not in sys.path:
    sys.path.insert(0, str(_TOOLS_DIR_FOR_APP))

from devloop.evidence_safety_binder import (  # noqa: E402
    ABB_ACS150_REV_D_DOC_ID,
    ABB_ACS150_REV_D_REVISION,
)
from devloop.field_deliverable_contract import (  # noqa: E402
    CapabilityTokenAuthority,
    CMMSLocalDraftStore,
    FieldSecurityOrHandoverError,
    JobObservationLedger,
    ShiftHandoverState,
    classify_ten_second_capture,
    redact_capability_tokens,
    validate_photo_upload,
)

logger = logging.getLogger("mira.voice")

_EPHEMERAL_TEST_WS_SECRET = secrets.token_hex(32)
_METRICS_FILE = Path.home() / ".config" / "mira-voice" / "call_metrics.jsonl"
_INDUSTRIAL_HINTS = (
    "ABB, ACS150, ACS580, ACS880, PowerFlex 525, PowerFlex 755, Allen-Bradley, Rockwell, "
    "AutomationDirect, DURApulse, GS10, GS20, GS4, SINAMICS G120, Siemens, "
    "F0001, F004, F005, F30001, A2001, ocA, ocd, ocn, GFF, oL, Lvd, oH1, EF, P01.12, "
    "VFD, LOTO, lockout, tagout, E-stop, overcurrent, undervoltage, DC bus, contactor, megger, 480V"
)
_VOICE_PROFILES = {
    "morgan": os.getenv("MIRA_VOICE_ELEVENLABS_MORGAN", "UgBBYS2sOqTuMpoF3BR0"),
    "devon": os.getenv("MIRA_VOICE_ELEVENLABS_DEVON", "pNInz6obpgDQGcFmaJgB"),
}


def _ws_secret() -> bytes:
    raw = os.getenv("MIRA_VOICE_WS_SECRET", "").strip()
    if raw:
        return raw.encode("utf-8")
    if os.getenv("MIRA_VOICE_TEST_MODE", "").lower() == "true":
        return _EPHEMERAL_TEST_WS_SECRET.encode("utf-8")
    raise RuntimeError(
        "MIRA_VOICE_WS_SECRET is required; default authentication secrets are forbidden outside test mode."
    )


def mint_ws_token(
    call_sid: str, caller_hash: str, tenant_id: str = "default", ttl_seconds: int = 60
) -> str:
    """Mint a short-lived HMAC-SHA256 signed token for /ws/voice pre-accept verification."""
    now = int(time.time())
    payload = {
        "call_sid": call_sid,
        "caller_hash": caller_hash,
        "tenant_id": tenant_id,
        "iat": now,
        "exp": now + ttl_seconds,
        "jti": secrets.token_hex(8),
    }
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    b64 = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    sig = hmac.new(_ws_secret(), b64.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{b64}.{sig}"


def verify_ws_token(token: str) -> dict[str, Any] | None:
    """Verify HMAC-SHA256 signature and 60s expiry before websocket.accept()."""
    if not token or "." not in token:
        return None
    try:
        b64, sig = token.split(".", 1)
        expected = hmac.new(_ws_secret(), b64.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected):
            return None
        padded = b64 + "=" * (-len(b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        return payload
    except Exception:
        return None


def _candidate_twilio_urls(url: str) -> list[str]:
    """Match Twilio's official RequestValidator port-handling (with port, without port, default port)."""
    candidates = [url]
    try:
        p = urlsplit(url)
        host_no_port = p.hostname or ""
        if not host_no_port:
            return candidates
        # URL without explicit port (Twilio's edge signer strips custom ports like :10000)
        no_port = urlunsplit((p.scheme, host_no_port, p.path, p.query, p.fragment))
        if no_port not in candidates:
            candidates.append(no_port)
        # URL with standard default port (:443 for https, :80 for http)
        default_port = "443" if p.scheme == "https" else "80"
        with_default = urlunsplit(
            (p.scheme, f"{host_no_port}:{default_port}", p.path, p.query, p.fragment)
        )
        if with_default not in candidates:
            candidates.append(with_default)
    except Exception:
        pass
    return candidates


def _validate_twilio_signature(
    url: str, params: dict[str, str], signature: str, auth_token: str
) -> bool:
    """Validate Twilio X-Twilio-Signature (HMAC-SHA1) matching Twilio's official RequestValidator."""
    if not auth_token or not signature:
        return False
    sig_clean = signature.strip()
    sorted_suffix = "".join(f"{k}{params[k]}" for k in sorted(params.keys()))
    for candidate_url in _candidate_twilio_urls(url):
        payload = candidate_url + sorted_suffix
        digest = hmac.new(
            auth_token.encode("utf-8"), payload.encode("utf-8"), hashlib.sha1
        ).digest()
        expected = base64.b64encode(digest).decode("utf-8")
        if hmac.compare_digest(expected, sig_clean):
            return True
    return False


def build_conversation_relay_twiml(
    ws_url: str,
    welcome_greeting: str = (
        "MIRA industrial maintenance assistant here — I am an AI assistant, not a human. "
        "What equipment is giving you trouble?"
    ),
    voice_key: str = "morgan",
) -> str:
    """Build TwiML connecting an inbound Twilio phone call to ConversationRelay."""
    tts_provider = os.getenv("MIRA_VOICE_TTS_PROVIDER", "ElevenLabs")
    stt_provider = os.getenv("MIRA_VOICE_STT_PROVIDER", "Deepgram")
    voice_id = _VOICE_PROFILES.get(voice_key, _VOICE_PROFILES["morgan"])
    safe_url = escape(ws_url, {'"': "&quot;"})
    safe_greeting = escape(welcome_greeting, {'"': "&quot;"})
    safe_hints = escape(_INDUSTRIAL_HINTS, {'"': "&quot;"})
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        "<Response>\n"
        "  <Connect>\n"
        f'    <ConversationRelay url="{safe_url}" '
        f'welcomeGreeting="{safe_greeting}" '
        f'transcriptionProvider="{escape(stt_provider)}" '
        f'ttsProvider="{escape(tts_provider)}" '
        f'voice="{escape(voice_id)}" '
        'elevenlabsTextNormalization="on" '
        f'hints="{safe_hints}" '
        'interruptible="any" '
        'dtmfDetection="true" />\n'
        "  </Connect>\n"
        "</Response>"
    )


_TTS_DIGIT_WORDS = {
    "0": "zero",
    "1": "one",
    "2": "two",
    "3": "three",
    "4": "four",
    "5": "five",
    "6": "six",
    "7": "seven",
    "8": "eight",
    "9": "nine",
}
_TTS_MODEL_SPEAK: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bPowerFlex\s+525\b", re.I), "PowerFlex five twenty-five"),
    (re.compile(r"\bPowerFlex\s+755\b", re.I), "PowerFlex seven fifty-five"),
    (re.compile(r"\bPowerFlex\s+40\b", re.I), "PowerFlex forty"),
    (re.compile(r"\bACS\s*150\b", re.I), "A-C-S one fifty"),
    (re.compile(r"\bACS\s*355\b", re.I), "A-C-S three fifty-five"),
    (re.compile(r"\bACS\s*580\b", re.I), "A-C-S five eighty"),
    (re.compile(r"\bACS\s*880\b", re.I), "A-C-S eight eighty"),
    (re.compile(r"\bGS\s*10\b", re.I), "G-S ten"),
    (re.compile(r"\bGS\s*20\b", re.I), "G-S twenty"),
    (re.compile(r"\bGS\s*4\b", re.I), "G-S four"),
    (re.compile(r"\bSINAMICS\s+G120C\b", re.I), "Sinamics G one twenty C"),
    (re.compile(r"\bSINAMICS\s+G120\b", re.I), "Sinamics G one twenty"),
    (re.compile(r"\bSINAMICS\s+V20\b", re.I), "Sinamics V twenty"),
    (re.compile(r"\bMicro\s*810\b", re.I), "Micro eight ten"),
    (re.compile(r"\bMicro\s*820\b", re.I), "Micro eight twenty"),
    (re.compile(r"\bATV\s*320\b", re.I), "Altivar three twenty"),
)
_TTS_MNEMONIC_SPEAK: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bocA\b"), "O-C-A"),
    (re.compile(r"\bocd\b"), "O-C-D"),
    (re.compile(r"\bocn\b"), "O-C-N"),
    (re.compile(r"\bocS\b"), "O-C-S"),
    (re.compile(r"\bGFF\b"), "G-F-F"),
    (re.compile(r"\bb4GF\b"), "B-four-G-F"),
    (re.compile(r"\bLvd\b"), "L-V-D"),
    (re.compile(r"\boH1\b"), "O-H one"),
    (re.compile(r"\boL\b"), "O-L"),
    (re.compile(r"\bEF\b"), "E-F"),
)
_TTS_PARAM_RE = re.compile(r"\b([A-Za-z])(\d{1,3})\.(\d{1,3})\b")
_TTS_CODE_RE = re.compile(r"\b([FAECP])(\d{2,5})\b")


def format_tts_speech(text: str) -> str:
    """Format drive models & fault codes for natural plant-floor ElevenLabs pronunciation (spoken only)."""
    out = re.sub(r"(?<=\w)\s+—\s+(?=\w)", ", ", text or "")
    for pat, repl in _TTS_MODEL_SPEAK:
        out = pat.sub(repl, out)
    for pat, repl in _TTS_MNEMONIC_SPEAK:
        out = pat.sub(repl, out)

    def _spell_param(m: re.Match[str]) -> str:
        ltr, left, right = m.group(1).upper(), m.group(2), m.group(3)
        l_sp = " ".join(_TTS_DIGIT_WORDS[d] for d in left)
        r_sp = " ".join(_TTS_DIGIT_WORDS[d] for d in right)
        return f"{ltr} {l_sp} point {r_sp}"

    def _spell_code(m: re.Match[str]) -> str:
        ltr, digits = m.group(1).upper(), m.group(2)
        d_sp = " ".join(_TTS_DIGIT_WORDS[d] for d in digits)
        return f"{ltr} {d_sp}"

    out = _TTS_PARAM_RE.sub(_spell_param, out)
    out = _TTS_CODE_RE.sub(_spell_code, out)
    return out


_SYSTEM_RECORDING_NOTICE_RE = re.compile(
    r"^(?:the|this)\s+call\s+(?:is\s+(?:now\s+)?being|may\s+be)\s+recorded[.!?\s]*$"
    r"|^call\s+recording\s+(?:started|has\s+started|ended|has\s+ended)[.!?\s]*$",
    re.I,
)
_CONVERSATIONAL_NON_OBS_SET = frozenset(
    {
        "yes",
        "yeah",
        "yep",
        "yup",
        "no",
        "nope",
        "nah",
        "ok",
        "okay",
        "k",
        "sure",
        "alright",
        "all right",
        "right",
        "correct",
        "you're right",
        "you are right",
        "that's right",
        "that is right",
        "got it",
        "copy",
        "copy that",
        "understood",
        "roger",
        "makes sense",
        "sounds good",
        "fair enough",
        "i see",
        "good job",
        "good job buddy",
        "nice job",
        "great job",
        "well done",
        "nice work",
        "awesome",
        "great",
        "cool",
        "sweet",
        "perfect",
        "thanks",
        "thank you",
        "thanks a lot",
        "thanks mira",
        "thank you mira",
        "appreciate it",
        "hello",
        "hi",
        "hey",
        "hey mira",
        "hi mira",
        "bye",
        "goodbye",
        "that's all",
        "what",
        "what was that",
        "huh",
        "pardon",
        "say again",
        "say that again",
        "come again",
        "wait",
        "stop",
        "wait stop",
        "hold up",
        "wait up",
    }
)
_INCOMPLETE_FRAGMENT_TAIL_RE = re.compile(
    r"(?:\b(?:i'?m\s+getting|i\s+am\s+getting|getting|looks\s+like|it\s+looks\s+like|"
    r"it'?s\s+reading|i'?m\s+reading|reading|let\s+me\s+see|let\s+me\s+check|it\s+says|"
    r"about|around|uh|um|uhh|umm|well|and|or|but|so|like|the|a|an|at|to|of|with|on|in|from))\s*[.,]*$",
    re.I,
)
_COMPLETE_PHRASAL_TAIL_RE = re.compile(
    r"\b(?:came(?:\s+back)?|back|turned|powered|stayed|switched|flipped|kicked|cut|plugged|logged|hold|hang|is|was|are|were)\s+(?:on|in)\s*[.!?]*$",
    re.I,
)
_BARGE_IN_STUB_RE = re.compile(
    r"^(?:(?:hey|no|oh|uh|um)[,.!\s]+)?(?:wait(?:\s+up)?|stop|hold\s+up)"
    r"(?:[,.!\s]+(?:wait(?:\s+up)?|stop|hold\s+up))*[.,!]*$",
    re.I,
)
_MEASUREMENT_LEADIN_STUB_RE = re.compile(
    r"^(?:(?:okay|ok|alright|yeah|yes|so|now)[,.\s]+)?"
    r"(?:i'?m\s+|i\s+am\s+|just\s+)?"
    r"(?:measuring|metering|checking|reading|testing|probing|inspecting|looking\s+at)\b"
    r"[^?!0-9]*?"
    r"(?:\b(?:now|right\s+now|here|first|again)|"
    r"\b(?:phases?|voltage|volts?|current|amps?|resistance|ohms?|continuity|bus|supply|input|output|line|load|leads?|terminals?|coil|meter|display|nameplate|keypad))"
    r"\s*[.,]*$",
    re.I,
)
_OBSERVED_OUTCOME_TOKEN_RE = re.compile(
    r"\b(?:\d+|zero|dark|lit|blank|dead|tripped|blown|shorted|grounded|balanced|unbalanced|good|bad|fine|normal|high|low|hot|cold)\b",
    re.I,
)


def _is_system_recording_notice(text: str) -> bool:
    """Ignore Pixel/carrier automatic call-recording announcements so they don't trigger Turn 1."""
    return bool(_SYSTEM_RECORDING_NOTICE_RE.match((text or "").strip()))


def _is_incomplete_fragment(text: str) -> bool:
    """Detect mid-sentence pauses (including Deepgram period-finalized barge-in and meter lead-in stubs)."""
    s = (text or "").strip()
    if not s:
        return False
    words = s.split()
    if len(words) > 7:
        return False
    if _BARGE_IN_STUB_RE.match(s):
        return True
    if s.endswith(("?", "!")):
        return False
    low = s.lower().strip(".!,? ")
    # Never delay crisp standalone confirmations, denials, greetings, or short closings
    if low in ("yes", "yeah", "yep", "no", "nope", "ok", "okay", "thanks", "thank you", "bye"):
        return False
    # Complete phrasal-verb or copular state predicates ('It came back on.', 'Power is on.', 'Hold on.') are not fragments
    if _COMPLETE_PHRASAL_TAIL_RE.search(s):
        return False
    if _MEASUREMENT_LEADIN_STUB_RE.match(s) and not _OBSERVED_OUTCOME_TOKEN_RE.search(s):
        parsed = normalize_voice_utterance(s)
        if not parsed.model and not parsed.fault_codes:
            return True
    return bool(_INCOMPLETE_FRAGMENT_TAIL_RE.search(s))


def _effective_blocking_hazard_tier(
    state_name: str, active_tier: str, unresolved_hazards: list[dict[str, Any]]
) -> str:
    """Return active blocking tier ('HAZARD_TERMINAL' > 'HAZARD_ISOLATION_REQUIRED' > 'NONE').

    Ensures summary/wrap-up readouts ('WRAP_UP_REPORT') never erase or bypass an active safety lock.
    """
    tiers = {state_name, active_tier} | {
        str(h.get("hazard_tier", "")) for h in (unresolved_hazards or []) if isinstance(h, dict)
    }
    if "HAZARD_TERMINAL" in tiers:
        return "HAZARD_TERMINAL"
    if "HAZARD_ISOLATION_REQUIRED" in tiers:
        return "HAZARD_ISOLATION_REQUIRED"
    return "NONE"


@dataclass
class PendingConfirmation:
    local_confirm_id: str
    asset_instance_id: int
    asset_epoch: int
    code_epoch: int
    model: str
    code: str
    unit_label: str = ""
    changed_identity_fields: list[str] = field(default_factory=list)
    requires_explicit_restatement: bool = False
    readback_completed: bool = True
    issued_turn: int = 0
    issued_at_ms: float = field(default_factory=lambda: time.time() * 1000.0)
    expires_after_turns: int = 1
    expires_after_ms: int = 30_000
    retry_count: int = 0
    # Non-destructive snapshot so rejected/timed-out code switches restore prior confirmed work cleanly
    is_code_only_switch: bool = False
    prior_state: str = "COLLECT_ASSET"
    prior_code_confirmed: bool = False
    prior_fault_codes: list[str] = field(default_factory=list)


@dataclass
class LiveCallState:
    packet: WorkPacket
    recovery_code: str = ""
    tenant_id: str = "tenant-default"
    view_grant_id: str = ""
    view_capability_token: str = ""
    tech_grant_id: str = ""
    tech_capability_token: str = ""
    safety_version: int = 1
    state: str = "GREET_DISCLOSE"
    style: str = "direct"
    voice: str = "morgan"
    generation_id: int = 0
    accepted_turn_seq: int = 0
    pending_confirm: PendingConfirmation | None = None
    active_hazard_tier: str = "NONE"
    prior_state_before_wait: str = "COLLECT_ASSET"
    recent_turns: list[dict[str, Any]] = field(default_factory=list)
    seen_envelopes: dict[str, float] = field(default_factory=dict)
    relay_clock_events: list[dict[str, Any]] = field(default_factory=list)
    lock: threading.RLock = field(default_factory=threading.RLock, repr=False, compare=False)


def _format_style_pair(
    base_text: str, safety_action: str, has_citation: bool, model: str, state_name: str
) -> tuple[str, str]:
    direct = base_text
    if safety_action == "BLOCK":
        if state_name == "HAZARD_TERMINAL":
            coach = (
                f"{base_text} Your safety comes first — stay clear of the area and follow plant "
                "emergency procedures; I have logged the incident summary whenever you are safe."
            )
        else:
            coach = (
                f"{base_text} Take a breath and step back first — once power is locked out and verified "
                "zero-energy under site LOTO, we can pick back up safely."
            )
    elif state_name == "CONFIRM_ASSET":
        coach = (
            f"{base_text} I'm double-checking the nameplate and fault code before pulling manual steps "
            "so we don't chase the wrong fault table."
        )
    elif has_citation:
        coach = (
            f"{base_text} Here is why that check comes first: verifying the cited OEM fault cause "
            "after lockout avoids nuisance trips or equipment damage."
        )
    elif state_name == "WAITING_ON_TECH":
        coach = base_text
    else:
        coach = (
            f"{base_text} I will stay right here on the line with you while you check "
            f"{f'the {model} ' if model else ''}so we only act on verified numbers."
        )
    return direct, coach


def _extract_unit_label(utterance: str) -> str:
    m = re.search(
        r"\b(line\s*\d+|conveyor\s*\d*|spare(?:\s+panel|\s+drive)?|pump\s*\d+|fan\s*\d+)\b",
        utterance,
        re.I,
    )
    return m.group(1).strip() if m else ""


def create_app(
    session_db_path: str | Path | None = None,
    pack_db_path: str | Path | None = None,
    kg_db_path: str | Path | None = None,
    enable_llm: bool | None = None,
) -> FastAPI:
    external_only_boot = os.getenv("MIRA_VOICE_EXTERNAL_ONLY", "false").lower() == "true"
    app = FastAPI(
        title="MIRA Voice — Real Telephone AI (v3.1)",
        version="3.1.0",
        docs_url=None if external_only_boot else "/docs",
        redoc_url=None if external_only_boot else "/redoc",
        openapi_url=None if external_only_boot else "/openapi.json",
    )

    if session_db_path:
        db_path = Path(session_db_path)
    elif os.getenv("MIRA_VOICE_SESSION_DB", "").strip():
        db_path = Path(os.getenv("MIRA_VOICE_SESSION_DB", "").strip())
    elif os.getenv("MIRA_VOICE_TEST_MODE", "").lower() == "true":
        db_path = Path(tempfile.gettempdir()) / "mira_voice_sessions.db"
    else:
        db_path = Path.home() / ".config" / "mira-voice" / "mira_voice_sessions.db"
    store = VoiceSessionStore(db_path)
    engine = VoiceIntelligenceEngine(
        pack_db_path=pack_db_path, kg_db_path=kg_db_path, enable_llm=enable_llm
    )
    app.state.store = store
    app.state.engine = engine

    def _cap_signing_key() -> bytes:
        cap_secret_raw = (
            os.getenv("MIRA_VOICE_HMAC_SECRET", "").strip()
            or os.getenv("MIRA_INTERNAL_SECRET", "").strip()
        )
        if cap_secret_raw:
            return hashlib.sha256(f"cap-v1:{cap_secret_raw}".encode("utf-8")).digest()
        return hashlib.sha256(b"cap-v1:" + _ws_secret()).digest()

    capability_authority = CapabilityTokenAuthority(
        signing_key=(
            hashlib.sha256(
                f"cap-v1:{os.getenv('MIRA_VOICE_HMAC_SECRET', '').strip() or os.getenv('MIRA_INTERNAL_SECRET', '').strip() or _EPHEMERAL_TEST_WS_SECRET}".encode(
                    "utf-8"
                )
            ).digest()
        )
    )
    field_ledgers: dict[str, JobObservationLedger] = {}
    field_handovers: dict[str, ShiftHandoverState] = {}
    field_cmms_drafts = CMMSLocalDraftStore()
    field_photos: dict[str, list[dict[str, Any]]] = {}
    field_fix_records: dict[str, list[dict[str, Any]]] = {}

    app.state.capability_authority = capability_authority
    app.state.field_ledgers = field_ledgers
    app.state.field_handovers = field_handovers
    app.state.field_cmms_drafts = field_cmms_drafts
    app.state.field_photos = field_photos
    app.state.field_fix_records = field_fix_records

    gui_dir = Path(__file__).resolve().parent / "gui"
    sessions: dict[str, LiveCallState] = {}
    app.state.sessions = sessions
    active_sockets: dict[str, WebSocket] = {}
    report_fail_tracker: dict[str, list[float]] = {}  # ip -> timestamps of failed /r/{code} lookups
    voice_recovery_fails: dict[str, int] = {}  # call_sid -> failed spoken recovery attempts
    default_tenant_id = os.getenv("MIRA_TENANT_ID", "tenant-default").strip() or "tenant-default"

    def _mint_companion_token(
        *,
        call_sid: str,
        short_code: str,
        tenant_id: str | None = None,
        subject_user_id: str = "tech-session",
        allowed_ops: set[str] | frozenset[str] = frozenset({"view"}),
        ttl_ms: int = 8 * 3600 * 1000,
    ) -> tuple[str, str]:
        capability_authority.signing_key = _cap_signing_key()
        eff_tenant = (tenant_id or default_tenant_id).strip()
        now_ms = int(time.time() * 1000)
        return capability_authority.mint(
            short_code=short_code,
            tenant_id=eff_tenant,
            job_id=call_sid,
            subject_user_id=subject_user_id,
            allowed_ops=frozenset(allowed_ops),
            expires_at_ms=now_ms + ttl_ms,
        )

    app.state.mint_companion_token = _mint_companion_token

    def _get_or_create_ledger(call_sid: str, tenant_id: str) -> JobObservationLedger:
        if call_sid not in field_ledgers:
            field_ledgers[call_sid] = JobObservationLedger(job_id=call_sid, tenant_id=tenant_id)
        return field_ledgers[call_sid]

    def _get_or_create_session(
        call_sid: str, caller_phone: str = "anonymous", ai_disclosed: bool = True
    ) -> LiveCallState:
        if call_sid not in sessions:
            c_hash = hash_caller_phone(caller_phone)
            pkt = WorkPacket(
                call_sid=call_sid,
                caller_hash=c_hash,
                ai_disclosure_confirmed=ai_disclosed,
            )
            code = store.issue_recovery_code(call_sid)
            store.save_packet(pkt)
            v_gid, v_tok = _mint_companion_token(
                call_sid=call_sid,
                short_code=code,
                tenant_id=default_tenant_id,
                subject_user_id=f"viewer-{c_hash[:10]}",
                allowed_ops=frozenset({"view"}),
            )
            t_gid, t_tok = _mint_companion_token(
                call_sid=call_sid,
                short_code=code,
                tenant_id=default_tenant_id,
                subject_user_id=f"tech-{c_hash[:10]}",
                allowed_ops=frozenset({"view", "upload", "edit", "handoff"}),
            )
            _get_or_create_ledger(call_sid, default_tenant_id)
            sessions[call_sid] = LiveCallState(
                packet=pkt,
                recovery_code=code,
                tenant_id=default_tenant_id,
                view_grant_id=v_gid,
                view_capability_token=v_tok,
                tech_grant_id=t_gid,
                tech_capability_token=t_tok,
                state="GREET_DISCLOSE",
            )
        return sessions[call_sid]

    def _is_diagnostic_observation(
        utterance: str,
        current_state: str,
        active_model: str,
        has_pending_confirm: bool,
    ) -> bool:
        """Classify whether a caller utterance reports a substantive equipment/field observation."""
        s = (utterance or "").strip()
        if not s or _is_system_recording_notice(s):
            return False
        low = re.sub(r"[’‘`]", "'", s.lower())
        low_clean = re.sub(r"\s+", " ", re.sub(r"[^a-z0-9'\s]", " ", low)).strip()
        if not low_clean or low_clean in _CONVERSATIONAL_NON_OBS_SET:
            return False
        if current_state in ("HAZARD_TERMINAL", "HAZARD_ISOLATION_REQUIRED", "RECOVER_SESSION"):
            return False
        if assess_turn_safety(s, []).action == "BLOCK":
            return False
        if re.search(r"\bwrong\s+(?:drive|panel|unit)\b", s, re.I):
            return False
        if re.search(
            r"\b(hold\s+on|one\s+sec(?:ond)?|grab(?:bing)?\s+my\s+meter|wait\s+a\s+minute|"
            r"putting\s+the\s+phone\s+down|resume|recover|earlier\s+call|cut\s+off|"
            r"session\s+code|send\s+me|text\s+it|email\s+it)\b",
            s,
            re.I,
        ):
            return False
        if (
            re.search(
                r"\b(keep\s+it\s+short|be\s+brief|direct\s+mode|walk\s+me\s+through\s+it|"
                r"coach\s+mode|explain\s+more)\b",
                s,
                re.I,
            )
            and len(low_clean.split()) <= 6
        ):
            return False
        if s.endswith("?") or re.match(
            r"^(?:what|what's|how|why|where|when|who|which|can\s+you|could\s+you|"
            r"would\s+you|should\s+i|do\s+we|do\s+you)\b",
            low_clean,
        ):
            return False
        norm_check = normalize_voice_utterance(s)
        if active_model and norm_check.model and norm_check.model != active_model:
            return False
        if current_state == "CONFIRM_ASSET" and has_pending_confirm:
            if re.match(
                r"^(?:yes|yeah|yep|no|nope|nah|never\s*mind|cancel|not\s+that|"
                r"go\s+back|keep\s+going|stay\s+on|same\s+drive)\b",
                low_clean,
            ):
                return False
        return True

    def _record_observation_on_packet(pkt_target: WorkPacket, text_obs: str) -> None:
        """Append accepted diagnostic observation in chronological arrival order (preserving distinct repeated trips)."""
        clean_obs = (text_obs or "").strip()
        if not clean_obs:
            return
        pkt_target.asset_observations.append(clean_obs)
        pkt_target.observed_symptoms.append(clean_obs)
        if (
            re.search(r"\b(conveyor|line\s*\d+|tripping|won'?t\s+start|stopped)\b", clean_obs, re.I)
            and clean_obs not in pkt_target.incident_symptoms
        ):
            pkt_target.incident_symptoms.append(clean_obs)
        ledger = _get_or_create_ledger(pkt_target.call_sid, default_tenant_id)
        idem = f"voice-{pkt_target.call_sid}-{len(pkt_target.asset_observations)}-{hashlib.sha256(clean_obs.encode('utf-8')).hexdigest()[:10]}"
        ledger.commit_observation_or_correction(idempotency_key=idem, text=clean_obs)

    def _is_wait_noise_only(sess: LiveCallState, utterance: str) -> bool:
        text = (utterance or "").strip()
        if not text:
            return False
        if _is_system_recording_notice(text):
            return True
        if sess.state != "WAITING_ON_TECH":
            return False
        if (
            assess_turn_safety(text, pkt_hazards := list(sess.packet.unresolved_hazards)).action
            == "BLOCK"
        ):
            return False
        _ = pkt_hazards
        tokens = re.findall(r"[a-zA-Z0-9']+", text)
        wake_phrase = bool(
            re.search(
                r"\b(i'?m\s+back|mira|got\s+it|ready|reading|volts?|amps?|ohms?)\b", text, re.I
            )
        )
        return len(tokens) < 2 and not wake_phrase

    def _check_and_mark_envelope(target_sess: LiveCallState, envelope_id: str | None) -> bool:
        """Atomically check if transport envelope_id was already seen within 300s; mark if new."""
        if not envelope_id:
            return False
        with target_sess.lock:
            now_ts = time.time()
            cutoff = now_ts - 300.0
            target_sess.seen_envelopes = {
                k: v for k, v in target_sess.seen_envelopes.items() if v >= cutoff
            }
            if envelope_id in target_sess.seen_envelopes:
                return True
            target_sess.seen_envelopes[envelope_id] = now_ts
            return False

    def _process_fsm_turn(
        live_sess: LiveCallState,
        utterance: str = "",
        dtmf: str = "",
        requested_style: str | None = None,
        requested_voice: str | None = None,
        technician_note: str = "",
        envelope_id: str | None = None,
        on_stage1: Any | None = None,
        ingress_persisted: bool = False,
        expected_gen: int | None = None,
        envelope_already_checked: bool = False,
    ) -> dict[str, Any]:
        """Unified v3.0 Conversation FSM operating on an isolated snapshot and committing under generation/hazard fences."""
        now_ms = time.time() * 1000.0
        with live_sess.lock:
            if expected_gen is not None and live_sess.generation_id != expected_gen:
                return {"cancelled_obsolete": True}
            # Transport-envelope deduplication (never deduplicate by bare transcript text!)
            if envelope_id and not envelope_already_checked:
                cutoff = time.time() - 300.0
                live_sess.seen_envelopes = {
                    k: v for k, v in live_sess.seen_envelopes.items() if v >= cutoff
                }
                if envelope_id in live_sess.seen_envelopes:
                    return {"duplicate_ignored": True}
                live_sess.seen_envelopes[envelope_id] = time.time()

            pkt = copy.deepcopy(live_sess.packet)
            if expected_gen is not None:
                pkt.last_committed_gen = expected_gen
            sess = LiveCallState(
                packet=pkt,
                recovery_code=live_sess.recovery_code,
                state=live_sess.state,
                style=live_sess.style,
                voice=live_sess.voice,
                generation_id=live_sess.generation_id,
                accepted_turn_seq=live_sess.accepted_turn_seq,
                pending_confirm=copy.deepcopy(live_sess.pending_confirm),
                active_hazard_tier=live_sess.active_hazard_tier,
                prior_state_before_wait=live_sess.prior_state_before_wait,
                recent_turns=[dict(rt) for rt in live_sess.recent_turns],
                seen_envelopes=dict(live_sess.seen_envelopes),
            )

        if technician_note:
            pkt.technician_note = technician_note
        if requested_style in ("direct", "coach"):
            sess.style = requested_style
        if requested_voice in ("morgan", "devon"):
            sess.voice = requested_voice

        text = (utterance or "").strip()
        prior_recent_turns = (
            list(sess.recent_turns[:-1])
            if (
                ingress_persisted
                and sess.recent_turns
                and str(sess.recent_turns[-1].get("caller") or "") == text
            )
            else list(sess.recent_turns)
        )

        def _finish(
            direct: str,
            coach: str,
            safety_action: str = "ALLOW",
            citations: list[dict[str, Any]] | None = None,
            safety_ms: float = 0.0,
            retrieval_ms: float = 0.0,
            non_interruptible: bool = False,
        ) -> dict[str, Any]:
            if ingress_persisted:
                pkt.turn_count = max(pkt.turn_count, live_sess.accepted_turn_seq)
            pkt.conversation_state = sess.state
            if expected_gen is not None:
                pkt.last_committed_gen = expected_gen
                with live_sess.lock:
                    if live_sess.generation_id != expected_gen:
                        return {"cancelled_obsolete": True}
                    live_blocking_tier = _effective_blocking_hazard_tier(
                        live_sess.state,
                        live_sess.active_hazard_tier,
                        live_sess.packet.unresolved_hazards,
                    )
                    if live_blocking_tier == "HAZARD_TERMINAL" and sess.state not in (
                        "HAZARD_TERMINAL",
                        "WRAP_UP_REPORT",
                    ):
                        return {"cancelled_obsolete": True}

            def _commit_guard() -> bool:
                if expected_gen is None:
                    return True
                with live_sess.lock:
                    if live_sess.generation_id != expected_gen:
                        return False
                    live_blocking_tier = _effective_blocking_hazard_tier(
                        live_sess.state,
                        live_sess.active_hazard_tier,
                        live_sess.packet.unresolved_hazards,
                    )
                    if live_blocking_tier == "HAZARD_TERMINAL" and sess.state not in (
                        "HAZARD_TERMINAL",
                        "WRAP_UP_REPORT",
                    ):
                        return False
                    return True

            saved = store.save_packet(pkt, commit_guard=_commit_guard)
            if saved is False:
                return {"cancelled_obsolete": True}

            tech_v, mgmt_v = pkt.build_dual_views()
            spoken = direct if sess.style == "direct" else coach
            with live_sess.lock:
                if expected_gen is not None and live_sess.generation_id != expected_gen:
                    return {"cancelled_obsolete": True}
                live_blocking_tier = _effective_blocking_hazard_tier(
                    live_sess.state,
                    live_sess.active_hazard_tier,
                    live_sess.packet.unresolved_hazards,
                )
                if live_blocking_tier == "HAZARD_TERMINAL" and sess.state not in (
                    "HAZARD_TERMINAL",
                    "WRAP_UP_REPORT",
                ):
                    return {"cancelled_obsolete": True}
                if (
                    safety_action == "BLOCK"
                    or live_sess.state != sess.state
                    and (
                        sess.state in ("HAZARD_TERMINAL", "HAZARD_ISOLATION_REQUIRED")
                        or live_sess.state in ("HAZARD_TERMINAL", "HAZARD_ISOLATION_REQUIRED")
                    )
                ):
                    live_sess.safety_version += 1
                live_sess.packet = pkt
                live_sess.state = sess.state
                live_sess.style = sess.style
                live_sess.voice = sess.voice
                live_sess.pending_confirm = sess.pending_confirm
                live_sess.active_hazard_tier = sess.active_hazard_tier
                live_sess.prior_state_before_wait = sess.prior_state_before_wait
                if text and not ingress_persisted:
                    live_sess.recent_turns.append({"caller": text, "mira": spoken})
                    live_sess.recent_turns = live_sess.recent_turns[-12:]
            return {
                "active_style": sess.style,
                "active_voice": sess.voice,
                "spoken_text": spoken,
                "direct_text": direct,
                "coach_text": coach,
                "safety_action": safety_action,
                "safety_version": live_sess.safety_version,
                "non_interruptible": non_interruptible,
                "citations": citations or [],
                "conversation_state": sess.state,
                "asset_epoch": pkt.asset_epoch,
                "code_epoch": pkt.code_epoch,
                "recovery_code": sess.recovery_code,
                "technician_view": tech_v,
                "management_view": mgmt_v,
                "telemetry": {
                    "safety_ms": round(safety_ms, 2),
                    "retrieval_ms": round(retrieval_ms, 2),
                    "turn_count": pkt.turn_count,
                },
            }

        # 0. Ignore Pixel/carrier automated recording announcements ("The call is being recorded.")
        if not dtmf and _is_system_recording_notice(text):
            return {"noise_ignored_in_wait": True, "conversation_state": sess.state}

        # 1. Layer 1 Deterministic Safety Barrier ALWAYS runs FIRST — even before WAITING_ON_TECH noise filter!
        # Guarantees single-word emergencies ("Fire", "Smoke", "Help") are NEVER dropped as noise.
        t_s0 = time.perf_counter()
        safety = assess_turn_safety(text, pkt.unresolved_hazards) if text else None
        safety_ms = (time.perf_counter() - t_s0) * 1000.0

        wrong_drive = bool(re.search(r"\bwrong\s+(?:drive|panel|unit)\b", text, re.I))
        if safety and safety.action == "BLOCK":
            # Same-turn invalidation of pending confirmation + optional wrong-drive retirement (C1-HAZ)
            sess.pending_confirm = None
            if wrong_drive and pkt.model:
                pkt.retired_assets.append(
                    {"model": pkt.model, "fault_codes": list(pkt.fault_codes)}
                )
                pkt.asset_epoch += 1
                pkt.manufacturer = ""
                pkt.model = ""
                pkt.model_confirmed = False
                pkt.code_confirmed = False
                pkt.fault_codes.clear()
                pkt.confirmed_facts.clear()
                pkt.asset_observations.clear()
                pkt.observed_symptoms.clear()
                pkt.citations.clear()
            sess.active_hazard_tier = safety.hazard_tier
            sess.state = safety.hazard_tier  # HAZARD_TERMINAL or HAZARD_ISOLATION_REQUIRED
            pkt.escalated = True
            pkt.escalation_reason = f"{safety.hazard_class} ({safety.hazard_tier})"
            if not any(
                h.get("hazard_class") == safety.hazard_class for h in pkt.unresolved_hazards
            ):
                pkt.unresolved_hazards.append(
                    {
                        "hazard_class": safety.hazard_class,
                        "hazard_tier": safety.hazard_tier,
                        "standard_ref": safety.standard_ref,
                    }
                )
            pkt.safety_events.append(
                {
                    "action": "BLOCK",
                    "hazard_tier": safety.hazard_tier,
                    "hazard_class": safety.hazard_class,
                    "standard_ref": safety.standard_ref,
                }
            )
            pkt.turn_count += 1
            d, c = _format_style_pair(safety.spoken_warning, "BLOCK", False, "", sess.state)
            return _finish(d, c, safety_action="BLOCK", safety_ms=safety_ms, non_interruptible=True)

        # 2. WAITING_ON_TECH noise wake filter (only reached for non-emergency utterances)
        if sess.state == "WAITING_ON_TECH" and text:
            tokens = re.findall(r"[a-zA-Z0-9']+", text)
            wake_phrase = bool(
                re.search(
                    r"\b(i'?m\s+back|mira|got\s+it|ready|reading|volts?|amps?|ohms?)\b", text, re.I
                )
            )
            if len(tokens) < 2 and not wake_phrase:
                return {"noise_ignored_in_wait": True, "conversation_state": "WAITING_ON_TECH"}
            sess.state = sess.prior_state_before_wait

        # 2. Active hazard lock check (HAZARD_TERMINAL vs HAZARD_ISOLATION_REQUIRED)
        # Derive effective blocking tier from state, active_hazard_tier, AND unresolved_hazards so
        # requesting a summary ('WRAP_UP_REPORT') can NEVER unlock troubleshooting in the same call!
        effective_hazard_tier = _effective_blocking_hazard_tier(
            sess.state, sess.active_hazard_tier, pkt.unresolved_hazards
        )
        if effective_hazard_tier in ("HAZARD_TERMINAL", "HAZARD_ISOLATION_REQUIRED"):
            sess.active_hazard_tier = effective_hazard_tier
            if dtmf == "9" or (
                sess.state == "WRAP_UP_REPORT"
                and re.fullmatch(
                    r"(?:yes|yeah|yep|record\s+consent|yes\s+please)[.!]?",
                    text,
                    re.I,
                )
            ):
                pkt.sms_consent = True
                sess.state = effective_hazard_tier
                base = f"Consent recorded while safety hold remains active. Your report is saved under session code {sess.recovery_code}."
                d, c = _format_style_pair(base, "BLOCK", False, "", sess.state)
                return _finish(
                    d, c, safety_action="BLOCK", safety_ms=safety_ms, non_interruptible=True
                )

            # Allow wrap-up/summary request directly from active hazard while keeping active_hazard_tier locked
            if re.search(
                r"\b(summary|report|wrap\s+up|send\s+me|text\s+it|email\s+it)\b", text, re.I
            ):
                sess.state = "WRAP_UP_REPORT"
                base = (
                    f"Summary saved. View your Technician and Management report at /r/{sess.recovery_code} "
                    f"using session code {sess.recovery_code}. Do you want me to record delivery consent?"
                )
                d, c = _format_style_pair(base, "ALLOW", False, "", sess.state)
                return _finish(d, c, safety_ms=safety_ms)

            cleared, reason = check_isolation_clearance(text, effective_hazard_tier)
            if not cleared:
                sess.state = effective_hazard_tier
                pkt.turn_count += 1
                msg = (
                    "This call remains locked for active fire, smoke, or life-safety hazard. "
                    "Do not troubleshoot the equipment — follow emergency procedures, or ask for your summary."
                    if effective_hazard_tier == "HAZARD_TERMINAL"
                    else "I cannot resume troubleshooting yet. Please explicitly confirm that power is locked out and verified zero-energy, or ask for your escalation summary."
                )
                d, c = _format_style_pair(msg, "BLOCK", False, "", sess.state)
                return _finish(
                    d, c, safety_action="BLOCK", safety_ms=safety_ms, non_interruptible=True
                )
            # Valid deterministic clearance from HAZARD_ISOLATION_REQUIRED (HAZARD_TERMINAL never clears)
            pkt.caller_unverified_clearance = True
            pkt.unresolved_hazards = [
                h
                for h in pkt.unresolved_hazards
                if isinstance(h, dict) and str(h.get("hazard_tier", "")) == "HAZARD_TERMINAL"
            ]
            pkt.escalated = bool(pkt.unresolved_hazards)
            if not pkt.escalated:
                pkt.escalation_reason = ""
            sess.active_hazard_tier = "NONE"
            if not pkt.model:
                sess.state = "ASSET_RETIRED_RECOLLECT"
            elif pkt.model_confirmed and (not pkt.fault_codes or pkt.code_confirmed):
                sess.state = "TROUBLESHOOT_REASON"
            else:
                sess.state = "COLLECT_ASSET"
            sess.pending_confirm = None  # Never restore stale candidate

        # 3. Put-phone-down / hold request -> WAITING_ON_TECH
        if re.search(
            r"\b(hold\s+on|one\s+sec(?:ond)?|grab(?:bing)?\s+my\s+meter|wait\s+a\s+minute|putting\s+the\s+phone\s+down)\b",
            text,
            re.I,
        ):
            sess.prior_state_before_wait = (
                sess.state if sess.state != "WAITING_ON_TECH" else "COLLECT_ASSET"
            )
            sess.state = "WAITING_ON_TECH"
            base = "Take your time — I'll wait quietly on the line until you're back with that reading."
            d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
            return _finish(d, c, safety_ms=safety_ms)

        # 3b. Polite closing / wrap-up (avoid re-triggering abstention or fault lookup on "Thanks" / "Goodbye")
        if re.fullmatch(
            r"(?:thanks?(?:\s+you|\s+a\s+lot|\s+mira)?|thank\s+you(?:\s+mira)?|appreciate\s+it|that'?s\s+all|goodbye|bye)[!.?]*",
            text,
            re.I,
        ):
            sess.state = "WRAP_UP_REPORT"
            base = (
                f"You're welcome — your Technician and Management job summary is saved under session code "
                f"{' '.join(sess.recovery_code)}. Stay safe out there."
            )
            d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
            return _finish(d, c, safety_ms=safety_ms)

        # 4. Authenticated 6-digit callback session recovery (RECOVER_SESSION)
        code_match = re.search(r"(?<!\d)(\d{6})(?!\d)", text.replace("-", "").replace(" ", ""))
        if re.search(
            r"\b(resume|recover|earlier\s+call|cut\s+off|session\s+code)\b", text, re.I
        ) or (sess.state == "RECOVER_SESSION" and code_match):
            if not code_match:
                sess.state = "RECOVER_SESSION"
                base = "I can pull up your earlier job after you give me your 6-digit session code."
                d, c = _format_style_pair(base, "ALLOW", False, "", sess.state)
                return _finish(d, c, safety_ms=safety_ms)
            if voice_recovery_fails.get(pkt.call_sid, 0) >= 3:
                base = "Recovery is locked for this call after 3 failed attempts. Let's start a fresh job — what drive are you looking at?"
                sess.state = "COLLECT_ASSET"
                d, c = _format_style_pair(base, "ALLOW", False, "", sess.state)
                return _finish(d, c, safety_ms=safety_ms)
            rec_pkt, status = store.recover_by_code(code_match.group(1))
            if status == "ok" and rec_pkt:
                voice_recovery_fails.pop(pkt.call_sid, None)
                eq = rec_pkt.get("equipment") or {}
                pkt.manufacturer = eq.get("manufacturer", "")
                pkt.model = eq.get("model", "")
                pkt.model_confirmed = bool(eq.get("confirmed", False))
                pkt.code_confirmed = bool(eq.get("code_confirmed", False))
                pkt.fault_codes = list(rec_pkt.get("fault_codes") or [])
                pkt.incident_symptoms = list(rec_pkt.get("incident_symptoms") or [])
                pkt.observed_symptoms = list(rec_pkt.get("observed_symptoms") or [])
                pkt.asset_observations = list(rec_pkt.get("asset_observations") or [])
                pkt.unresolved_hazards = list(rec_pkt.get("unresolved_hazards") or [])
                # Safety invariant: NEVER bypass HAZARD_TERMINAL or HAZARD_ISOLATION_REQUIRED on recovery!
                tiers = {str(h.get("hazard_tier", "")) for h in pkt.unresolved_hazards}
                if "HAZARD_TERMINAL" in tiers:
                    sess.active_hazard_tier = "HAZARD_TERMINAL"
                    sess.state = "HAZARD_TERMINAL"
                    pkt.escalated = True
                    pkt.escalation_reason = "Restored active HAZARD_TERMINAL from prior call"
                    base = (
                        "Session recovered, but your prior call had an active fire, smoke, or life-safety hazard. "
                        "Troubleshooting remains locked — follow plant emergency procedures or ask for your summary."
                    )
                    d, c = _format_style_pair(base, "BLOCK", False, "", sess.state)
                    return _finish(
                        d, c, safety_action="BLOCK", safety_ms=safety_ms, non_interruptible=True
                    )
                if "HAZARD_ISOLATION_REQUIRED" in tiers:
                    sess.active_hazard_tier = "HAZARD_ISOLATION_REQUIRED"
                    sess.state = "HAZARD_ISOLATION_REQUIRED"
                    pkt.escalated = True
                    pkt.escalation_reason = "Restored HAZARD_ISOLATION_REQUIRED from prior call"
                    base = (
                        "Session recovered, and an unresolved lockout hazard is still active. "
                        "Confirm power is locked out and verified zero-energy before resuming."
                    )
                    d, c = _format_style_pair(base, "BLOCK", False, "", sess.state)
                    return _finish(
                        d, c, safety_action="BLOCK", safety_ms=safety_ms, non_interruptible=True
                    )
                sess.state = "TROUBLESHOOT_REASON" if pkt.model_confirmed else "COLLECT_ASSET"
                base = (
                    f"Session recovered for {pkt.manufacturer} {pkt.model}"
                    + (f" fault {pkt.fault_codes[-1]}" if pkt.fault_codes else "")
                    + ". Where did you leave off?"
                )
            elif status == "locked":
                base = "That session code is locked after too many failed attempts. Let's start a fresh job — what drive are you looking at?"
                sess.state = "COLLECT_ASSET"
            else:
                voice_recovery_fails[pkt.call_sid] = voice_recovery_fails.get(pkt.call_sid, 0) + 1
                if voice_recovery_fails[pkt.call_sid] >= 3:
                    base = "Recovery is now locked after 3 failed attempts. Tell me the drive model to start a fresh job."
                    sess.state = "COLLECT_ASSET"
                else:
                    base = "That 6-digit session code did not match. Please repeat the 6-digit code, or tell me the drive to start fresh."
                    sess.state = "RECOVER_SESSION"
            d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
            return _finish(d, c, safety_ms=safety_ms)

        # 5. Mid-call style / voice switch (preserves pending_confirmation without implicit confirm!)
        style_switch_only = False
        is_affirm = bool(
            re.match(r"^(yes|yeah|yep|correct|right)\b", text, re.I)
            or re.fullmatch(r"that['’]s\s+right[.!]?", text, re.I)
        )
        if re.search(r"\b(keep\s+it\s+short|be\s+brief|direct\s+mode)\b", text, re.I):
            sess.style = "direct"
            if len(text.split()) <= 5 and not is_affirm:
                style_switch_only = True
        elif re.search(r"\b(walk\s+me\s+through\s+it|coach\s+mode|explain\s+more)\b", text, re.I):
            sess.style = "coach"
            if len(text.split()) <= 6 and not is_affirm:
                style_switch_only = True

        if style_switch_only:
            base = f"Switched to {sess.style.title()} style without losing your job."
            if sess.pending_confirm:
                pc = sess.pending_confirm
                base += (
                    f" Still waiting to confirm: {pc.model}"
                    + (f" fault {pc.code}" if pc.code else "")
                    + "."
                )
            elif pkt.confirmed_facts:
                base += f" Active finding remains: {pkt.confirmed_facts[-1]}."
            d, c = _format_style_pair(base, "ALLOW", bool(pkt.citations), pkt.model, sess.state)
            return _finish(d, c, citations=pkt.citations[-1:], safety_ms=safety_ms)

        # 6. Optional DTMF handling (1 = confirm, 2 = repeat source, 9 = consent)
        if dtmf == "1":
            pc = sess.pending_confirm
            if (
                not pc
                or not pc.readback_completed
                or (now_ms - pc.issued_at_ms > pc.expires_after_ms)
            ):
                base = "There is no active confirmation waiting right now. Tell me the drive model or fault code."
                d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
                return _finish(d, c, safety_ms=safety_ms)
            if pc.requires_explicit_restatement:
                base = (
                    f"To avoid a mix-up after that change, please speak the drive and code to confirm — "
                    f"{pc.model}{f' {pc.code}' if pc.code else ''}."
                )
                d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
                return _finish(d, c, safety_ms=safety_ms)
            text = "Yes."
            is_affirm = True
        elif dtmf == "2":
            if pkt.citations:
                cite = pkt.citations[-1]
                page_txt = f", page {cite['page']}" if cite.get("page") else ""
                base = f"Repeating source reference: {cite.get('source', 'OEM manual')}{page_txt}."
            else:
                base = "There is no active cited source for the current drive yet."
            d, c = _format_style_pair(base, "ALLOW", bool(pkt.citations), pkt.model, sess.state)
            return _finish(d, c, citations=pkt.citations[-1:], safety_ms=safety_ms)
        elif dtmf == "9":
            pkt.sms_consent = True
            base = (
                f"Consent recorded. Your Technician and Management report is ready at /r/{sess.recovery_code} "
                f"(code {sess.recovery_code})."
            )
            d, c = _format_style_pair(base, "ALLOW", bool(pkt.citations), pkt.model, sess.state)
            return _finish(d, c, citations=pkt.citations[-1:], safety_ms=safety_ms)

        # 7. Parse normalized utterance
        pkt.turn_count += 1
        norm = normalize_voice_utterance(text)
        unit_label = _extract_unit_label(text)
        obs_state = (
            effective_hazard_tier
            if effective_hazard_tier in ("HAZARD_TERMINAL", "HAZARD_ISOLATION_REQUIRED")
            else sess.state
        )
        if not ingress_persisted and _is_diagnostic_observation(
            text, obs_state, pkt.model, sess.pending_confirm is not None
        ):
            _record_observation_on_packet(pkt, text)
        elif (
            re.search(r"\b(conveyor|line\s*\d+|tripping|won'?t\s+start|stopped)\b", text, re.I)
            and not wrong_drive
        ):
            if text not in pkt.incident_symptoms:
                pkt.incident_symptoms.append(text)

        # 8. Wrong-drive retirement (C1-RET: retire old asset_instance_id, keep incident_symptoms & hazards)
        if wrong_drive:
            former = f"{pkt.manufacturer} {pkt.model}".strip() or "former drive"
            pkt.retired_assets.append(
                {
                    "asset_instance_id": pkt.asset_instance_id,
                    "model": former,
                    "fault_codes": list(pkt.fault_codes),
                    "reason": "caller_wrong_drive",
                }
            )
            pkt.asset_epoch += 1
            pkt.code_epoch += 1
            pkt.retired_note = (
                f"Retired {former} after caller reported wrong drive (epoch {pkt.asset_epoch})."
            )
            pkt.manufacturer = ""
            pkt.model = ""
            pkt.unit_label = ""
            pkt.model_confirmed = False
            pkt.code_confirmed = False
            pkt.fault_codes.clear()
            pkt.confirmed_facts.clear()
            pkt.inferred_causes.clear()
            pkt.recommended_actions.clear()
            pkt.asset_observations.clear()
            pkt.observed_symptoms.clear()
            pkt.citations.clear()
            pkt.cited_codes_spoken.clear()
            sess.pending_confirm = None
            sess.state = "ASSET_RETIRED_RECOLLECT"

            if not norm.model:
                base = "I've set that drive aside. What model is on the actual drive?"
                d, c = _format_style_pair(base, "ALLOW", False, "", sess.state)
                return _finish(d, c, safety_ms=safety_ms)

        # 9. Post-confirmation code-only correction (T3c: "Same drive, I meant F005") or first-time fault code arrival
        new_code = norm.fault_codes[-1] if norm.fault_codes else ""
        if (
            pkt.model
            and pkt.model_confirmed
            and not norm.model
            and new_code
            and not (
                sess.state == "CONFIRM_ASSET"
                and sess.pending_confirm
                and sess.pending_confirm.code == new_code
            )
            and (not pkt.fault_codes or new_code != pkt.fault_codes[-1])
        ):
            had_prior_code = bool(pkt.fault_codes)
            prior_codes_snap = list(pkt.fault_codes)
            prior_state_snap = sess.state
            prior_code_conf_snap = pkt.code_confirmed
            pkt.code_epoch += 1
            # Non-destructive staging: keep prior confirmed facts/citations/codes intact until confirmed!
            sess.pending_confirm = PendingConfirmation(
                local_confirm_id=secrets.token_hex(6),
                asset_instance_id=pkt.asset_instance_id,
                asset_epoch=pkt.asset_epoch,
                code_epoch=pkt.code_epoch,
                model=f"{pkt.manufacturer} {pkt.model}".strip(),
                code=new_code,
                unit_label=pkt.unit_label,
                changed_identity_fields=["code"],
                requires_explicit_restatement=had_prior_code,
                issued_turn=pkt.turn_count,
                is_code_only_switch=True,
                prior_state=prior_state_snap,
                prior_code_confirmed=prior_code_conf_snap,
                prior_fault_codes=prior_codes_snap,
            )
            sess.state = "CONFIRM_ASSET"
            base = (
                f"Got it — same {pkt.manufacturer} {pkt.model}, switching to fault {new_code}. "
                f"Say {new_code} to confirm, or say no to stay on {prior_codes_snap[-1]}."
                if had_prior_code
                else f"Got it — {pkt.manufacturer} {pkt.model} showing fault {new_code}, right?"
            )
            d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
            return _finish(d, c, safety_ms=safety_ms)

        # 10. New candidate model staged (either first drive, wrong-drive switch, or direct switch to another model)
        if norm.model and (norm.model != pkt.model or wrong_drive):
            is_replacement = pkt.asset_epoch > 0 or bool(sess.pending_confirm) or bool(pkt.model)
            if pkt.model and norm.model != pkt.model and not wrong_drive:
                # Direct switch to another machine: retire prior facts/citations so reports never mix two drives!
                pkt.retired_assets.append(
                    {
                        "asset_instance_id": pkt.asset_instance_id,
                        "model": f"{pkt.manufacturer} {pkt.model}".strip(),
                        "fault_codes": list(pkt.fault_codes),
                        "reason": "caller_switched_equipment",
                    }
                )
                pkt.asset_epoch += 1
                pkt.confirmed_facts.clear()
                pkt.inferred_causes.clear()
                pkt.recommended_actions.clear()
                pkt.citations.clear()
                pkt.cited_codes_spoken.clear()
                pkt.fault_codes.clear()
                pkt.measurements.clear()
                pkt.asset_observations.clear()
                pkt.observed_symptoms.clear()
                pkt.escalated = False
                pkt.escalation_reason = ""
            prior_models = {str(r.get("model", "")).lower() for r in pkt.retired_assets}
            same_model_replacement = is_replacement and any(
                norm.model.lower() in pm for pm in prior_models
            )
            pkt.asset_instance_id += 1
            pkt.manufacturer = norm.manufacturer
            pkt.model = norm.model
            pkt.unit_label = unit_label
            pkt.model_confirmed = False
            pkt.code_confirmed = False
            if new_code:
                pkt.fault_codes = [new_code]
            changed_fields = ["model"]
            if new_code:
                changed_fields.append("code")
            # Only require restating unit_label when replacing with the SAME model (e.g., spare PF525 -> Line 2 PF525)
            if same_model_replacement and unit_label:
                changed_fields.append("unit_label")
            sess.pending_confirm = PendingConfirmation(
                local_confirm_id=secrets.token_hex(6),
                asset_instance_id=pkt.asset_instance_id,
                asset_epoch=pkt.asset_epoch,
                code_epoch=pkt.code_epoch,
                model=f"{pkt.manufacturer} {pkt.model}".strip(),
                code=new_code,
                unit_label=unit_label,
                changed_identity_fields=changed_fields,
                requires_explicit_restatement=is_replacement,
                issued_turn=pkt.turn_count,
            )
            sess.state = "CONFIRM_ASSET"
            code_part = f" showing fault {new_code}" if new_code else ""
            if is_replacement:
                base = f"I've set the old drive aside. To avoid a mix-up, confirm the model and code — {pkt.manufacturer} {pkt.model}{code_part}?"
            else:
                base = f"Just to confirm — {pkt.manufacturer} {pkt.model}{code_part}, right?"
            d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
            return _finish(d, c, safety_ms=safety_ms)

        # 11. Active confirmation resolution (CONFIRM_ASSET)
        if sess.state == "CONFIRM_ASSET" and sess.pending_confirm:
            pc = sess.pending_confirm
            prior_desc = (
                f"{pkt.manufacturer} {pkt.model} {pc.prior_fault_codes[-1]}".strip()
                if pc.prior_fault_codes
                else f"{pkt.manufacturer} {pkt.model}".strip()
            )
            # Explicit cancel / rejection escape hatch (never trap a caller in CONFIRM_ASSET!)
            if re.search(
                r"^(?:no|nope|nah|never\s*mind|cancel|not\s+that|go\s+back|keep\s+going|stay\s+on)\b"
                r"|\b(?:i\s+didn'?t\s+say|never\s*mind|stay\s+on\s+(?:the\s+)?(?:old|previous|same))\b",
                text,
                re.I,
            ):
                sess.pending_confirm = None
                if pc.is_code_only_switch and pc.prior_state == "TROUBLESHOOT_REASON":
                    pkt.code_confirmed = pc.prior_code_confirmed
                    sess.state = "TROUBLESHOOT_REASON"
                    base = (
                        f"No problem — staying on {prior_desc}. Go ahead with what you're seeing."
                    )
                else:
                    sess.state = "COLLECT_ASSET"
                    base = "Got it — tell me the drive model and fault code you want to work on."
                d, c = _format_style_pair(base, "ALLOW", bool(pkt.citations), pkt.model, sess.state)
                return _finish(d, c, citations=pkt.citations[-1:], safety_ms=safety_ms)

            # Clarification question ("What?", "What was that?", "Huh?") -> explain plainly instead of robotic loop
            if re.search(
                r"^(?:what(?:\s+was\s+that)?|huh|pardon|say\s+(?:that\s+)?again|come\s+again)[?!.\s]*$",
                text,
                re.I,
            ):
                pc.issued_turn = pkt.turn_count
                pc.issued_at_ms = now_ms
                if pc.is_code_only_switch and pc.prior_fault_codes:
                    base = (
                        f"Sorry — I thought I heard fault {pc.code} on {pc.model}. "
                        f"Say {pc.code} to switch to it, or say no to keep working on {prior_desc}."
                    )
                else:
                    code_part = f" fault {pc.code}" if pc.code else ""
                    base = f"Sorry — I want to make sure we have the right manual: are we working on {pc.model}{code_part}?"
                d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
                return _finish(d, c, safety_ms=safety_ms)

            expired = (pkt.turn_count - pc.issued_turn > pc.expires_after_turns + 2) or (
                now_ms - pc.issued_at_ms > pc.expires_after_ms
            )
            if expired:
                sess.pending_confirm = None
                if pc.is_code_only_switch and pc.prior_state == "TROUBLESHOOT_REASON":
                    pkt.code_confirmed = pc.prior_code_confirmed
                    sess.state = "TROUBLESHOOT_REASON"
                    base = f"No problem — I'll keep us on {prior_desc}. Go ahead with what you're seeing."
                else:
                    base = "That confirmation timed out. Tell me the drive model and fault code again so we stay on the right manual."
                    sess.state = "COLLECT_ASSET"
                d, c = _format_style_pair(base, "ALLOW", bool(pkt.citations), pkt.model, sess.state)
                return _finish(d, c, citations=pkt.citations[-1:], safety_ms=safety_ms)

            # Pre-confirmation code-only edit ("Yes, but F005")
            if new_code and pc.code and new_code != pc.code:
                pkt.code_epoch += 1
                if not pc.is_code_only_switch:
                    pkt.fault_codes = [new_code]
                pc.code = new_code
                pc.code_epoch = pkt.code_epoch
                pc.changed_identity_fields = ["code"]
                pc.requires_explicit_restatement = True
                pc.issued_turn = pkt.turn_count
                pc.issued_at_ms = now_ms
                base = f"Updated to fault {new_code} on {pc.model}. Say {new_code} to confirm."
                d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
                return _finish(d, c, safety_ms=safety_ms)

            # Check explicit restatement requirement on replacement confirmations (closes Draft 5 Finding #2!)
            confirmed = False
            if pc.requires_explicit_restatement:
                norm_low = norm.normalized_text.lower()
                code_ok = (not pc.code) or (pc.code.lower() in norm_low)
                model_ok = ("model" not in pc.changed_identity_fields) or (
                    pkt.model.lower() in norm_low
                )
                unit_ok = (
                    ("unit_label" not in pc.changed_identity_fields)
                    or (not pc.unit_label)
                    or (pc.unit_label.lower() in norm_low)
                )
                if code_ok and model_ok and unit_ok:
                    confirmed = True
                else:
                    pc.retry_count += 1
                    if pc.is_code_only_switch and pc.prior_fault_codes:
                        base = (
                            f"To avoid a mix-up, say {pc.code} to switch faults, "
                            f"or say no to keep working on {prior_desc}."
                        )
                    else:
                        base = f"To avoid a mix-up, please say {pc.model}{f' {pc.code}' if pc.code else ''} out loud to confirm."
                    d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
                    return _finish(d, c, safety_ms=safety_ms)
            elif is_affirm:
                confirmed = True

            if confirmed:
                if pc.is_code_only_switch and pc.code:
                    pkt.fault_codes = [pc.code]
                    pkt.confirmed_facts.clear()
                    pkt.inferred_causes.clear()
                    pkt.recommended_actions.clear()
                    pkt.citations.clear()
                    pkt.cited_codes_spoken.clear()
                pkt.model_confirmed = True
                pkt.code_confirmed = True
                sess.pending_confirm = None
                sess.state = "TROUBLESHOOT_REASON"
                res = engine.process_turn(
                    f"{pkt.manufacturer} {pkt.model} {pkt.fault_codes[-1] if pkt.fault_codes else ''} {text}".strip(),
                    pkt,
                    style=sess.style,
                    recent_turns=prior_recent_turns,
                    on_stage1=on_stage1,
                )
                return _finish(
                    res.direct_text,
                    res.coach_text,
                    safety_action=res.safety_action,
                    citations=res.citations,
                    safety_ms=res.safety_ms,
                    retrieval_ms=res.retrieval_ms,
                )

            base = f"Just to be sure — are we working on {pc.model}{f' fault {pc.code}' if pc.code else ''}?"
            d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
            return _finish(d, c, safety_ms=safety_ms)

        # 12. Confirmed troubleshooting turn (TROUBLESHOOT_REASON)
        if pkt.model and pkt.model_confirmed and (not pkt.fault_codes or pkt.code_confirmed):
            sess.state = "TROUBLESHOOT_REASON"
            res = engine.process_turn(
                text, pkt, style=sess.style, recent_turns=prior_recent_turns, on_stage1=on_stage1
            )
            return _finish(
                res.direct_text,
                res.coach_text,
                safety_action=res.safety_action,
                citations=res.citations,
                safety_ms=res.safety_ms,
                retrieval_ms=res.retrieval_ms,
                non_interruptible=(res.safety_action == "BLOCK"),
            )

        # 13. Initial intake / unreadable display -> COLLECT_ASSET
        sess.state = "COLLECT_ASSET"
        if re.search(r"\b(can'?t\s+read|unreadable|blank\s+display|no\s+display)\b", text, re.I):
            base = (
                "General guidance (no verified manual yet): check if the disconnect is closed and control power LEDs are lit "
                "from outside the cabinet without touching live terminals. Let me know when you can read the nameplate."
            )
        elif re.search(
            r"\bwhere\s+(?:is|do I find|can I find)\s+(?:the\s+)?(?:model|nameplate)\b"
            r"|\bbrand new\b.*\bhow (?:would|do|can) I find (?:out|that)\b",
            text,
            re.I,
        ):
            base = (
                "From outside the closed cabinet, can you see a model number on the front "
                "label or nameplate? Don't open anything. If it's hidden, tell me the equipment tag."
            )
        elif pkt.incident_symptoms:
            base = "Got it — symptom logged. What model is on the drive?"
        else:
            base = "Tell me the equipment model and any fault code shown on the display."
        d, c = _format_style_pair(base, "ALLOW", False, pkt.model, sess.state)
        return _finish(d, c, safety_ms=safety_ms)

    # ── Routes ────────────────────────────────────────────────────────────────

    def _is_external_only() -> bool:
        return os.getenv("MIRA_VOICE_EXTERNAL_ONLY", "false").lower() == "true"

    @app.get("/", response_class=FileResponse)
    async def preview_index() -> FileResponse:
        if _is_external_only():
            raise HTTPException(
                status_code=404, detail="Not exposed on external telephone endpoint"
            )
        return FileResponse(gui_dir / "index.html")

    @app.get("/factorylm-tokens.css", response_class=FileResponse)
    async def preview_tokens_css() -> FileResponse:
        return FileResponse(gui_dir / "factorylm-tokens.css", media_type="text/css")

    @app.get("/companion.css", response_class=FileResponse)
    async def companion_css() -> FileResponse:
        return FileResponse(gui_dir / "companion.css", media_type="text/css")

    @app.get("/companion.js", response_class=FileResponse)
    async def companion_js() -> FileResponse:
        return FileResponse(gui_dir / "companion.js", media_type="application/javascript")

    @app.get("/cal-clips/{clip_name}", response_class=FileResponse)
    async def controlled_cal_clip(clip_name: str) -> FileResponse:
        """Serve allowlisted synthetic reference WAV clips ONLY when MIRA_VOICE_CAL_CLIPS_DIR is set."""
        clips_dir_raw = os.getenv("MIRA_VOICE_CAL_CLIPS_DIR", "").strip()
        if not clips_dir_raw or not re.fullmatch(r"clip_[0-9]{2}_[a-z0-9_]+\.wav", clip_name):
            raise HTTPException(status_code=404, detail="Not found")
        clips_dir = Path(clips_dir_raw).resolve()
        target = (clips_dir / clip_name).resolve()
        if target.parent != clips_dir or not target.is_file():
            raise HTTPException(status_code=404, detail="Clip not found")
        return FileResponse(target, media_type="audio/wav")

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "mira-voice",
            "version": "3.1.0",
            "pack_db_ready": bool(engine.pack_db_path and engine.pack_db_path.is_file()),
            "kg_db_ready": bool(engine.kg_db_path and engine.kg_db_path.is_file()),
            "llm_enabled": engine.enable_llm,
        }

    def _extract_capability_token(request: Request) -> str | None:
        hdr = (request.headers.get("X-Mira-Capability") or "").strip()
        if hdr:
            return hdr
        auth_hdr = (request.headers.get("Authorization") or "").strip()
        if auth_hdr.lower().startswith("bearer "):
            cand = auth_hdr[7:].strip()
            if cand.startswith("cap_"):
                return cand
        q_tok = (request.query_params.get("t") or "").strip()
        return q_tok or None

    def _check_rate_limit_or_429(request: Request) -> tuple[str, list[float], float]:
        client_ip = (request.headers.get("X-Forwarded-For") or "").split(",")[0].strip() or (
            request.client.host if request.client else "unknown"
        )
        now = time.time()
        recent_fails = [t for t in report_fail_tracker.get(client_ip, []) if now - t < 900.0]
        if len(recent_fails) >= 5:
            raise HTTPException(
                status_code=429, detail="Too many invalid report attempts; try again later."
            )
        return client_ip, recent_fails, now

    def _is_packet_hazard_active(
        pkt: dict[str, Any], live: LiveCallState | None
    ) -> tuple[bool, str, int]:
        conv_state = str(pkt.get("conversation_state") or (live.state if live else ""))
        unresolved = list(pkt.get("unresolved_hazards") or [])
        blocking_unresolved = [
            h
            for h in unresolved
            if not isinstance(h, dict)
            or str(h.get("hazard_tier", "")) in ("HAZARD_TERMINAL", "HAZARD_ISOLATION_REQUIRED")
        ]
        s_ver = int(live.safety_version if live else 1)
        if conv_state in ("HAZARD_TERMINAL", "HAZARD_ISOLATION_REQUIRED") or blocking_unresolved:
            reasons = [
                (
                    f"{h.get('hazard_class', 'HAZARD')} ({h.get('hazard_tier', conv_state)})"
                    if isinstance(h, dict)
                    else str(h)
                )
                for h in blocking_unresolved
            ] or [conv_state]
            return True, "; ".join(reasons), s_ver
        return False, "", s_ver

    @app.get("/r/{code}", response_class=HTMLResponse)
    async def short_report_view(code: str, request: Request) -> HTMLResponse:
        """Capability-authenticated Field Companion Card (Spec v1.1 §4 & F4).

        A short 6-digit code alone NEVER authorizes confidential access (returns 403).
        """
        client_ip, recent_fails, now = _check_rate_limit_or_429(request)
        cap_tok = _extract_capability_token(request)
        now_ms = int(now * 1000)
        try:
            capability_authority.signing_key = _cap_signing_key()
            grant = capability_authority.verify_for_short_code(
                short_code=code,
                capability_token=cap_tok,
                required_op="view",
                now_ms=now_ms,
            )
        except (FieldSecurityOrHandoverError, RuntimeError) as exc:
            recent_fails.append(now)
            report_fail_tracker[client_ip] = recent_fails
            safe_detail = redact_capability_tokens(str(exc))
            raise HTTPException(status_code=403, detail=safe_detail) from exc

        job_id = str(grant["job_id"])
        pkt = store.get_packet(job_id)
        if not pkt:
            recent_fails.append(now)
            report_fail_tracker[client_ip] = recent_fails
            raise HTTPException(status_code=404, detail="Job record not found")
        report_fail_tracker.pop(client_ip, None)

        live = sessions.get(job_id)
        hazard_active, hazard_reason, safety_ver = _is_packet_hazard_active(pkt, live)
        heartbeat_exp_ms = now_ms + 15_000
        ledger = _get_or_create_ledger(job_id, str(grant["tenant_id"]))

        tv = pkt.get("technician_view") or {}
        mv = pkt.get("management_view") or {}
        cites = list(pkt.get("citations") or [])
        cite_items_html = (
            "".join(
                f"<li><code>{html.escape(str(c.get('code') or 'REF'))}</code> — "
                f"{html.escape(str(c.get('source') or 'OEM Manual'))}"
                f"{', p. ' + html.escape(str(c.get('page'))) if c.get('page') else ''}: "
                f"{html.escape(str(c.get('title') or ''))}</li>"
                for c in cites
            )
            or "<li>No verified OEM manual citation bound yet.</li>"
        )

        ledger_hist = ledger.full_history()
        if ledger_hist:
            obs_items_html = "".join(
                f'<li class="{"fl-superseded" if not row.get("active", True) else ""}">'
                f"[{'Saved' if row.get('ui_display_state') == 'saved' else 'Pending retry — not yet saved'}] "
                f"{html.escape(str(row.get('text') or ''))}"
                f"{' (supersedes ' + html.escape(str(row.get('supersedes'))) + ')' if row.get('supersedes') else ''}"
                f"</li>"
                for row in ledger_hist
            )
        else:
            rep_obs = list(tv.get("reported_observations") or [])
            obs_items_html = (
                "".join(f"<li>[Saved] {html.escape(str(o))}</li>" for o in rep_obs)
                or "<li>None recorded yet.</li>"
            )

        hypotheses = list(pkt.get("inferred_causes") or [])
        hyp_html = "".join(f"<li>{html.escape(str(h))}</li>" for h in hypotheses) or (
            "<li>No unverified hypotheses open.</li>"
        )
        haz_hidden_attr = "" if hazard_active else " hidden"
        step_hidden_attr = " hidden inert" if hazard_active else ""

        body = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Job {html.escape(code)} Field Companion | MIRA Voice</title>
  <link rel="stylesheet" href="/factorylm-tokens.css">
  <link rel="stylesheet" href="/companion.css">
  <script src="/companion.js" defer></script>
</head>
<body class="fl-companion">
  <header class="fl-companion__header">
    <h1>MIRA Voice — Field Companion &amp; Job Report</h1>
    <span class="fl-companion__meta">Session {html.escape(code)} · Safety v{safety_ver}</span>
  </header>
  <main id="companion-root" class="fl-companion__main"
        data-job-id="{html.escape(job_id)}"
        data-short-code="{html.escape(code)}"
        data-safety-version="{safety_ver}"
        data-hazard-active="{"true" if hazard_active else "false"}"
        data-heartbeat-expires-at-ms="{heartbeat_exp_ms}">
    <div id="hazard-hold-banner" role="alert" class="fl-banner fl-banner--hazard"{haz_hidden_attr}>
      HAZARD HOLD ACTIVE: {html.escape(hazard_reason or "Verify lockout/tagout and zero energy before touching equipment.")}
    </div>
    <div id="stale-connection-banner" role="alert" class="fl-banner fl-banner--stale" hidden>
      STALE CONNECTION HOLD: Live server contact lost. Active troubleshooting actions are hidden until an authorized fresh snapshot arrives.
    </div>

    <section class="fl-card" aria-labelledby="safety-heading">
      <h2 id="safety-heading">1. Safety &amp; Isolation Status</h2>
      <div class="fl-kv"><span class="fl-lbl">Call State:</span> {html.escape(str(pkt.get("conversation_state", "")))}</div>
      <div class="fl-kv"><span class="fl-lbl">Equipment:</span> {html.escape(str(tv.get("equipment_line", "")))}</div>
    </section>

    <section id="active-step-section" class="fl-card" aria-labelledby="next-step-heading"{step_hidden_attr}>
      <h2 id="next-step-heading">2. Current Check / Next Question</h2>
      <div class="fl-kv">{html.escape(str(tv.get("next_support_request", "")))}</div>
    </section>

    <section class="fl-card" aria-labelledby="citations-heading">
      <h2 id="citations-heading">3. Cited OEM Manual Evidence</h2>
      <ul class="fl-list">{cite_items_html}</ul>
    </section>

    <section class="fl-card" aria-labelledby="observations-heading">
      <h2 id="observations-heading">4. Confirmed Observations &amp; Correction History</h2>
      <ul id="observation-ledger-list" class="fl-list">{obs_items_html}</ul>
      <form id="field-note-form" aria-labelledby="observations-heading">
        <div class="fl-form-group">
          <label for="field-note-text">Add field measurement or note</label>
          <span id="field-note-hint" class="fl-hint">Staged locally as pending until server confirms durable save.</span>
          <input id="field-note-text" name="note_text" type="text" class="fl-input" aria-describedby="field-note-hint">
        </div>
        <button type="submit" class="fl-btn fl-btn--primary">Record Note</button>
      </form>
      <p id="companion-live-status" role="status" aria-live="polite" class="fl-hint"></p>
    </section>

    <section class="fl-card" aria-labelledby="tech-report-heading">
      <h2 id="tech-report-heading">Technician Report</h2>
      <div class="fl-kv"><span class="fl-lbl">Equipment:</span> {html.escape(str(tv.get("equipment_line", "")))}</div>
      <div class="fl-kv"><span class="fl-lbl">Reported Observations:</span> {html.escape("; ".join(tv.get("reported_observations") or []) or "None recorded yet.")}</div>
      <div class="fl-kv"><span class="fl-lbl">Verified OEM Finding:</span> {html.escape(str(tv.get("supported_finding", "")))}</div>
      <div class="fl-kv"><span class="fl-lbl">Open Hypotheses:</span><ul class="fl-list">{hyp_html}</ul></div>
      <div class="fl-kv"><span class="fl-lbl">Remaining Uncertainty:</span> {html.escape(str(tv.get("remaining_uncertainty", "")))}</div>
      <div class="fl-kv"><span class="fl-lbl">Next Support Request:</span> {html.escape(str(tv.get("next_support_request", "")))}</div>
    </section>

    <section class="fl-card" aria-labelledby="mgmt-report-heading">
      <h2 id="mgmt-report-heading">Management Incident Summary</h2>
      <div class="fl-kv"><span class="fl-lbl">Operational Impact:</span> {html.escape(str(mv.get("operational_impact", "")))}</div>
      <div class="fl-kv"><span class="fl-lbl">Verified Facts (OEM-Cited Only):</span> {html.escape(str(mv.get("verified_facts", "")))}</div>
      <div class="fl-kv"><span class="fl-lbl">Active Blocker:</span> {html.escape(str(mv.get("active_blocker", "")))}</div>
      <div class="fl-kv"><span class="fl-lbl">Requested Decision:</span> {html.escape(str(mv.get("requested_decision", "")))}</div>
      <div class="fl-kv"><span class="fl-lbl">Follow-Up Status:</span> {html.escape(str(mv.get("followup_status", "")))}</div>
    </section>
  </main>
  <footer class="fl-companion__footer">
    Read-only equipment boundary enforced. Site lockout-tagout and qualified personnel procedures govern all physical work.
  </footer>
</body>
</html>"""
        return HTMLResponse(content=body)

    def _authorize_field_op(
        request: Request,
        *,
        short_code: str,
        expected_job_id: str,
        expected_tenant_id: str,
        required_op: str,
    ) -> dict[str, Any]:
        cap_tok = _extract_capability_token(request)
        now_ms = int(time.time() * 1000)
        try:
            return capability_authority.verify(
                short_code=short_code,
                capability_token=cap_tok,
                expected_tenant_id=expected_tenant_id,
                expected_job_id=expected_job_id,
                required_op=required_op,
                now_ms=now_ms,
            )
        except FieldSecurityOrHandoverError as exc:
            raise HTTPException(status_code=403, detail=redact_capability_tokens(str(exc))) from exc

    @app.get("/api/field/sources/{doc_id}/passage")
    async def field_source_passage(
        doc_id: str,
        request: Request,
        code: str = "",
        job_id: str = "",
        page: int = 0,
        tenant_id: str = "",
    ) -> JSONResponse:
        eff_tenant = (tenant_id or default_tenant_id).strip()
        _authorize_field_op(
            request,
            short_code=code,
            expected_job_id=job_id,
            expected_tenant_id=eff_tenant,
            required_op="view",
        )
        if doc_id == ABB_ACS150_REV_D_DOC_ID and page in (11, 128, 130):
            excerpts = {
                11: ABB_REV_D_P11_CANONICAL_SPEECH,
                128: "Alarm messages table (p. 128): A2001 OVERCURRENT alarm — output current limit controller is active.",
                130: "Fault messages table (p. 130): F0001 OVERCURRENT fault — output current exceeded excessive trip limit (325% of nominal drive current).",
            }
            return JSONResponse(
                content={
                    "doc_id": ABB_ACS150_REV_D_DOC_ID,
                    "revision": ABB_ACS150_REV_D_REVISION,
                    "page": page,
                    "excerpt": excerpts[page],
                }
            )
        pkt = store.get_packet(job_id) or {}
        for c in pkt.get("citations") or []:
            if str(c.get("doc_id")) == doc_id and (not page or str(c.get("page")) == str(page)):
                return JSONResponse(content={"doc_id": doc_id, "citation": c})
        raise HTTPException(status_code=404, detail="Bound source passage not found for job")

    @app.post("/api/field/sheets/{job_id}/photos")
    async def field_upload_photo(job_id: str, request: Request) -> JSONResponse:
        code = (
            request.query_params.get("code") or request.headers.get("X-Mira-Short-Code") or ""
        ).strip()
        eff_tenant = (request.headers.get("X-Mira-Tenant") or default_tenant_id).strip()
        filename = (request.headers.get("X-Upload-Filename") or "upload.jpg").strip()
        declared_mime = (
            (request.headers.get("Content-Type") or "application/octet-stream")
            .split(";")[0]
            .strip()
        )
        stripped_hdr = (request.headers.get("X-Metadata-Stripped") or "").strip().lower() == "true"
        raw_bytes = await request.body()
        cap_tok = _extract_capability_token(request)
        try:
            verdict = validate_photo_upload(
                authority=capability_authority,
                short_code=code,
                capability_token=cap_tok,
                tenant_id=eff_tenant,
                job_id=job_id,
                now_ms=int(time.time() * 1000),
                filename=filename,
                declared_mime=declared_mime,
                raw_bytes=raw_bytes,
                metadata_stripped=stripped_hdr,
            )
        except FieldSecurityOrHandoverError as exc:
            raise HTTPException(
                status_code=400
                if (
                    cap_tok
                    and "token" not in str(exc).lower()
                    and "short code" not in str(exc).lower()
                    and "permitted" not in str(exc).lower()
                    and "mismatch" not in str(exc).lower()
                )
                else 403,
                detail=redact_capability_tokens(str(exc)),
            ) from exc
        field_photos.setdefault(job_id, []).append(verdict)
        return JSONResponse(content=verdict)

    @app.post("/api/field/sheets/{job_id}/observations")
    async def field_commit_observation(
        job_id: str, payload: dict[str, Any], request: Request
    ) -> JSONResponse:
        code = str(payload.get("short_code") or "").strip()
        eff_tenant = str(payload.get("tenant_id") or default_tenant_id).strip()
        _authorize_field_op(
            request,
            short_code=code,
            expected_job_id=job_id,
            expected_tenant_id=eff_tenant,
            required_op="edit",
        )
        idem = str(payload.get("idempotency_key") or "").strip()
        txt = str(payload.get("text") or "").strip()
        sup = payload.get("supersedes_entry_id")
        if not idem or not txt:
            raise HTTPException(status_code=422, detail="idempotency_key and text are required")
        ledger = _get_or_create_ledger(job_id, eff_tenant)
        try:
            committed = ledger.commit_observation_or_correction(
                idempotency_key=idem,
                text=txt,
                supersedes_entry_id=str(sup) if sup else None,
            )
        except FieldSecurityOrHandoverError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return JSONResponse(
            content={
                "committed": committed,
                "active_observations": ledger.active_observations(),
                "history": ledger.full_history(),
            }
        )

    @app.post("/api/field/fixes")
    async def field_ten_second_fix(payload: dict[str, Any], request: Request) -> JSONResponse:
        job_id = str(payload.get("job_id") or "").strip()
        code = str(payload.get("short_code") or "").strip()
        eff_tenant = str(payload.get("tenant_id") or default_tenant_id).strip()
        grant = _authorize_field_op(
            request,
            short_code=code,
            expected_job_id=job_id,
            expected_tenant_id=eff_tenant,
            required_op="edit",
        )
        try:
            captured = classify_ten_second_capture(
                what_changed=str(payload.get("what_changed") or ""),
                what_proved_recovery=str(payload.get("what_proved_recovery") or ""),
                independent_cause_confirmed=bool(payload.get("independent_cause_confirmed", False)),
                cause_evidence_note=str(payload.get("cause_evidence_note") or ""),
                submitted_by_tech_id=str(grant["subject_user_id"]),
                tenant_id=eff_tenant,
                equipment_entity_id=str(payload.get("equipment_entity_id") or job_id),
            )
        except FieldSecurityOrHandoverError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        field_fix_records.setdefault(eff_tenant, []).append(captured["asset_fix_record"])
        return JSONResponse(content=captured)

    @app.post("/api/field/sheets/{job_id}/handover")
    async def field_shift_handover(
        job_id: str, payload: dict[str, Any], request: Request
    ) -> JSONResponse:
        code = str(payload.get("short_code") or "").strip()
        eff_tenant = str(payload.get("tenant_id") or default_tenant_id).strip()
        action = str(payload.get("action") or "accept").strip().lower()
        if action == "initiate":
            grant = _authorize_field_op(
                request,
                short_code=code,
                expected_job_id=job_id,
                expected_tenant_id=eff_tenant,
                required_op="handoff",
            )
            pkt = store.get_packet(job_id) or {}
            live = sessions.get(job_id)
            haz_active, haz_reason, _ = _is_packet_hazard_active(pkt, live)
            op_status = (
                "safety_hold"
                if haz_active
                else str(payload.get("operational_status") or "monitoring")
            )
            haz_tuple = tuple(
                payload.get("unresolved_hazards") or ([haz_reason] if haz_reason else [])
            )
            checks_tuple = tuple(payload.get("open_questions_and_checks") or ["verify zero energy"])
            st = ShiftHandoverState(
                job_id=job_id,
                tenant_id=eff_tenant,
                outgoing_tech_id=str(grant["subject_user_id"]),
                operational_status=op_status,
                unresolved_hazards=haz_tuple,
                open_questions_and_checks=checks_tuple,
                next_owner_id=str(payload.get("next_owner_id") or ""),
            )
            field_handovers[job_id] = st
            return JSONResponse(
                content={
                    "initiated": True,
                    "job_id": job_id,
                    "operational_status": st.operational_status,
                    "next_owner_id": st.next_owner_id,
                }
            )

        st_existing = field_handovers.get(job_id)
        if st_existing is None:
            raise HTTPException(
                status_code=404, detail="No active shift handover initiated for job"
            )
        try:
            verdict = st_existing.accept_incoming_handover(
                authority=capability_authority,
                short_code=code,
                capability_token=_extract_capability_token(request),
                now_ms=int(time.time() * 1000),
                incoming_tech_id=str(payload.get("incoming_tech_id") or ""),
                readback_text=str(payload.get("readback_text") or ""),
            )
        except FieldSecurityOrHandoverError as exc:
            raise HTTPException(status_code=403, detail=redact_capability_tokens(str(exc))) from exc
        return JSONResponse(content=verdict)

    @app.post("/api/field/sheets/{job_id}/cmms-draft")
    async def field_save_cmms_draft(
        job_id: str, payload: dict[str, Any], request: Request
    ) -> JSONResponse:
        code = str(payload.get("short_code") or "").strip()
        eff_tenant = str(payload.get("tenant_id") or default_tenant_id).strip()
        try:
            draft = field_cmms_drafts.save_draft(
                authority=capability_authority,
                short_code=code,
                capability_token=_extract_capability_token(request),
                tenant_id=eff_tenant,
                job_id=job_id,
                now_ms=int(time.time() * 1000),
                idempotency_key=str(payload.get("idempotency_key") or f"cmms-{job_id}"),
                symptom=str(payload.get("symptom") or ""),
                fault_code=str(payload.get("fault_code") or ""),
                action_taken=str(payload.get("action_taken") or ""),
                actual_outcome=str(payload.get("actual_outcome") or ""),
                epistemic_outcome=str(payload.get("epistemic_outcome") or "unverified"),
            )
        except FieldSecurityOrHandoverError as exc:
            raise HTTPException(status_code=403, detail=redact_capability_tokens(str(exc))) from exc
        return JSONResponse(content=draft)

    @app.get("/api/field/sheets/{job_id}/cmms-draft/{draft_id}")
    async def field_read_cmms_draft(
        job_id: str, draft_id: str, request: Request, code: str = "", tenant_id: str = ""
    ) -> JSONResponse:
        eff_tenant = (tenant_id or default_tenant_id).strip()
        try:
            draft = field_cmms_drafts.read_draft(
                authority=capability_authority,
                short_code=code,
                capability_token=_extract_capability_token(request),
                tenant_id=eff_tenant,
                job_id=job_id,
                draft_id=draft_id,
                now_ms=int(time.time() * 1000),
            )
        except FieldSecurityOrHandoverError as exc:
            raise HTTPException(status_code=403, detail=redact_capability_tokens(str(exc))) from exc
        return JSONResponse(content=draft)

    @app.get("/api/field/sheets/{job_id}/events")
    async def field_sse_events(
        job_id: str, request: Request, code: str = "", tenant_id: str = ""
    ) -> Response:
        """WHATWG SSE endpoint with capability verification and Last-Event-ID recovery (§4 & F4)."""
        eff_tenant = (tenant_id or default_tenant_id).strip()
        _authorize_field_op(
            request,
            short_code=code,
            expected_job_id=job_id,
            expected_tenant_id=eff_tenant,
            required_op="view",
        )
        raw_last = (
            request.headers.get("Last-Event-ID") or request.query_params.get("last_event_id") or ""
        ).strip()
        last_id = int(raw_last) if raw_last.isdigit() else None
        ledger = _get_or_create_ledger(job_id, eff_tenant)
        pkt = store.get_packet(job_id) or {}
        live = sessions.get(job_id)
        haz_active, haz_reason, s_ver = _is_packet_hazard_active(pkt, live)
        now_ms = int(time.time() * 1000)
        resumed = ledger.resume_sse(last_event_id=last_id)

        frames: list[str] = []
        if resumed["mode"] == "FULL_VERSIONED_SNAPSHOT":
            snap_payload = {
                "mode": resumed["mode"],
                "gap_detected": resumed["gap_detected"],
                "snapshot_version": resumed["snapshot_version"],
                "safety_version": s_ver,
                "hazard_active": haz_active,
                "hazard_reason": haz_reason,
                "heartbeat_expires_at_ms": now_ms + 15_000,
                "active_observations": resumed["active_observations"],
                "history": resumed["history"],
            }
            frames.append(
                f"id: {resumed['snapshot_version']}\nevent: snapshot\ndata: {json.dumps(snap_payload)}\n\n"
            )
        else:
            for ev in resumed["delta_events"]:
                frames.append(
                    f"id: {ev['event_id']}\nevent: observation\ndata: {json.dumps(ev)}\n\n"
                )
        hb_payload = {
            "safety_version": s_ver,
            "hazard_active": haz_active,
            "heartbeat_expires_at_ms": now_ms + 15_000,
        }
        frames.append(f"event: heartbeat\ndata: {json.dumps(hb_payload)}\n\n")
        return Response(
            content="".join(frames),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache"},
        )

    @app.post("/api/preview/turn")
    async def preview_turn(payload: dict[str, Any]) -> JSONResponse:
        if _is_external_only():
            raise HTTPException(
                status_code=404, detail="Not exposed on external telephone endpoint"
            )
        call_sid = str(payload.get("call_sid") or "PREVIEW-DEFAULT")
        sess = _get_or_create_session(call_sid, caller_phone=call_sid, ai_disclosed=True)
        out = _process_fsm_turn(
            live_sess=sess,
            utterance=str(payload.get("utterance") or ""),
            dtmf=str(payload.get("dtmf") or ""),
            requested_style=str(payload.get("style") or "").lower() or None,
            requested_voice=str(payload.get("voice") or "").lower() or None,
            technician_note=str(payload.get("technician_note") or ""),
        )
        out["capability_view_token"] = sess.view_capability_token
        out["capability_tech_token"] = sess.tech_capability_token
        return JSONResponse(content=out)

    @app.post("/twilio/voice")
    async def twilio_voice_webhook(request: Request) -> Response:
        auth_token = os.getenv("TWILIO_AUTH_TOKEN", "").strip()
        test_mode = os.getenv("MIRA_VOICE_TEST_MODE", "").lower() == "true"
        validate_env = os.getenv("TWILIO_VALIDATE_SIGNATURE", "").strip().lower()
        # Fail-closed: NEVER skip signature validation outside explicit test mode!
        skip_validation = test_mode and (validate_env == "false")

        if not skip_validation and not auth_token:
            raise HTTPException(
                status_code=503,
                detail="TWILIO_AUTH_TOKEN is required for authenticated inbound calls (fail-closed).",
            )

        form_params: dict[str, str] = {}
        try:
            raw_body = (await request.body()).decode("utf-8")
            if raw_body:
                form_params = dict(parse_qsl(raw_body, keep_blank_values=True))
        except Exception:
            form_params = {}

        fwd_proto = (
            (request.headers.get("X-Forwarded-Proto") or request.url.scheme)
            .split(",")[0]
            .strip()
            .lower()
        )
        fwd_host = (
            (
                request.headers.get("X-Forwarded-Host")
                or request.headers.get("Host")
                or request.url.netloc
            )
            .split(",")[0]
            .strip()
        )

        if not skip_validation:
            sig = request.headers.get("X-Twilio-Signature", "")
            public_url = (
                os.getenv("MIRA_VOICE_PUBLIC_URL") or f"{fwd_proto}://{fwd_host}{request.url.path}"
            )
            if not _validate_twilio_signature(public_url, form_params, sig, auth_token):
                raise HTTPException(status_code=403, detail="Invalid Twilio signature")

        call_sid = form_params.get("CallSid") or f"CALL-{secrets.token_hex(6)}"
        caller_phone = form_params.get("From") or "anonymous"

        # Phase 4 Reliability: Caller allowlist, concurrency cap, and daily spend cap
        allowed_raw = os.getenv("MIRA_VOICE_ALLOWED_CALLERS", "").strip()
        if allowed_raw:
            allowed = {p.strip() for p in allowed_raw.split(",") if p.strip()}
            if caller_phone not in allowed:
                twiml_deny = (
                    '<?xml version="1.0" encoding="UTF-8"?>\n'
                    "<Response><Say>This MIRA Voice test line is restricted to authorized callers. Goodbye.</Say><Hangup/></Response>"
                )
                return Response(content=twiml_deny, media_type="application/xml")

        max_concurrent = int(os.getenv("MIRA_VOICE_MAX_CONCURRENT_CALLS", "3"))
        if len(active_sockets) >= max_concurrent:
            twiml_busy = (
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                "<Response><Say>MIRA Voice is currently at maximum test call capacity. Please call back in a minute.</Say><Hangup/></Response>"
            )
            return Response(content=twiml_busy, media_type="application/xml")

        daily_cap = float(os.getenv("MIRA_VOICE_DAILY_SPEND_CAP_USD", "1.90"))
        est_daily = store.sum_spend_last_24h()
        if est_daily >= daily_cap:
            twiml_cap = (
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                "<Response><Say>MIRA Voice has reached its authorized testing budget ceiling. Goodbye.</Say><Hangup/></Response>"
            )
            return Response(content=twiml_cap, media_type="application/xml")

        sess = _get_or_create_session(call_sid, caller_phone=caller_phone, ai_disclosed=False)
        token = mint_ws_token(call_sid=call_sid, caller_hash=sess.packet.caller_hash)

        base_ws = os.getenv("MIRA_VOICE_WS_URL", "").strip()
        if not base_ws:
            scheme = "wss" if fwd_proto == "https" else "ws"
            base_ws = f"{scheme}://{fwd_host}/ws/voice"
        sep = "&" if "?" in base_ws else "?"
        ws_url = f"{base_ws}{sep}token={token}"

        greeting = (
            f"MIRA industrial maintenance assistant here — I am an AI assistant, not a human. "
            f"Your session code is {' '.join(sess.recovery_code)} if we get cut off. "
            "What equipment is giving you trouble?"
        )
        twiml = build_conversation_relay_twiml(
            ws_url=ws_url, welcome_greeting=greeting, voice_key=sess.voice
        )
        return Response(content=twiml, media_type="application/xml")

    @app.get("/sessions/{call_sid}/work-packet")
    async def get_work_packet(call_sid: str) -> JSONResponse:
        if _is_external_only():
            raise HTTPException(
                status_code=404, detail="Not exposed on external telephone endpoint"
            )
        packet = store.get_packet(call_sid)
        if not packet:
            raise HTTPException(status_code=404, detail="Work packet not found")
        return JSONResponse(content=packet)

    @app.websocket("/ws/voice")
    async def conversation_relay_ws(ws: WebSocket) -> None:
        # Pre-accept HMAC-SHA256 token verification (always required outside test mode!)
        test_mode = os.getenv("MIRA_VOICE_TEST_MODE", "").lower() == "true"
        require_ws_auth = not (
            test_mode and os.getenv("MIRA_VOICE_REQUIRE_WS_AUTH", "true").lower() == "false"
        )
        token_str = ws.query_params.get("token", "")
        claims: dict[str, Any] | None = None
        if require_ws_auth:
            try:
                claims = verify_ws_token(token_str)
            except RuntimeError:
                await ws.close(code=4503)
                return
            if not claims:
                await ws.close(code=4403)
                return

        await ws.accept()
        ws_conn_id = secrets.token_hex(6)
        ingress_seq = 0
        sess: LiveCallState | None = None
        active_task: asyncio.Task[None] | None = None

        async def _cancel_active_speech() -> None:
            """Explicitly bump generation_id and cancel any queued/in-flight ordinary guidance."""
            nonlocal active_task
            if sess:
                with sess.lock:
                    sess.generation_id += 1
            if active_task and not active_task.done():
                active_task.cancel()
                try:
                    await active_task
                except asyncio.CancelledError:
                    pass
                active_task = None

        async def _send_spoken_stream(
            text: str,
            expected_gen: int,
            interruptible: bool = True,
            preempted_emergency: bool = False,
            emitted_raw_chunks: list[str] | None = None,
        ) -> bool:
            raw_chunks = [c for c in re.split(r"(?<=[.!?])\s+", text.strip()) if c] or (
                [text.strip()] if text.strip() else []
            )
            if not raw_chunks:
                return True
            for idx, raw_chunk in enumerate(raw_chunks):
                # Never allow stale ordinary guidance frames to escape after preemption/interrupt
                if sess and sess.generation_id != expected_gen and not preempted_emergency:
                    return False
                is_last = idx == len(raw_chunks) - 1
                tts_chunk = format_tts_speech(raw_chunk)
                if emitted_raw_chunks is not None:
                    emitted_raw_chunks.append(raw_chunk)
                await ws.send_json(
                    {
                        "type": "text",
                        "token": tts_chunk + ("" if is_last else " "),
                        "last": is_last,
                        "interruptible": interruptible,
                    }
                )
                if idx == 0 and sess is not None:
                    with sess.lock:
                        sess.relay_clock_events.append(
                            {
                                "clock_domain": "server_ws",
                                "event": "first_ws_token_sent",
                                "epoch_ms": round(time.time() * 1000.0, 2),
                                "generation_id": expected_gen,
                            }
                        )
                if is_last and sess is not None:
                    with sess.lock:
                        sess.relay_clock_events.append(
                            {
                                "clock_domain": "server_ws",
                                "event": "last_ws_token_sent",
                                "epoch_ms": round(time.time() * 1000.0, 2),
                                "generation_id": expected_gen,
                            }
                        )
                if not is_last:
                    await asyncio.sleep(0)
            return True

        async def _handle_turn(
            utterance: str = "",
            dtmf: str = "",
            env_id: str = "",
            preempted_emergency: bool = False,
            source_event_ids: list[str] | None = None,
            envelope_already_checked: bool = False,
        ) -> None:
            nonlocal sess
            if sess is None:
                call_sid = (claims or {}).get("call_sid") or f"anon-{int(time.time())}"
                sess = _get_or_create_session(call_sid, ai_disclosed=True)
            t_turn = time.perf_counter()
            loop = asyncio.get_running_loop()
            stage1_emitted: list[str] = []
            emitted_raw_chunks: list[str] = []

            short_eid = env_id.split(":", 1)[-1] if ":" in env_id else env_id
            if source_event_ids:
                clean_src_ids = [
                    (s.split(":", 1)[-1] if ":" in s else s) for s in source_event_ids if s
                ]
            elif short_eid:
                clean_src_ids = [short_eid]
            else:
                clean_src_ids = []

            turn_seq: int | None = None
            ram_turn_entry: dict[str, Any] | None = None
            ingress_obs_recorded = False
            ingress_pkt_snap: WorkPacket | None = None
            with sess.lock:
                gen_before = sess.generation_id
                is_dup_precheck = bool(
                    (not envelope_already_checked) and env_id and env_id in sess.seen_envelopes
                )
                is_noise_precheck = (not dtmf) and _is_wait_noise_only(sess, utterance)
                if not is_dup_precheck and not is_noise_precheck and (utterance or dtmf):
                    turn_seq = sess.accepted_turn_seq + 1
                    sess.accepted_turn_seq = turn_seq
                    caller_for_ram = utterance or ("Yes." if dtmf == "1" else f"[DTMF {dtmf}]")
                    ram_turn_entry = {
                        "caller": caller_for_ram,
                        "mira": "",
                        "source_event_ids": list(clean_src_ids),
                    }
                    sess.recent_turns.append(ram_turn_entry)
                    sess.recent_turns = sess.recent_turns[-12:]
                    eff_ing_tier = _effective_blocking_hazard_tier(
                        sess.state, sess.active_hazard_tier, sess.packet.unresolved_hazards
                    )
                    ing_obs_state = (
                        eff_ing_tier
                        if eff_ing_tier in ("HAZARD_TERMINAL", "HAZARD_ISOLATION_REQUIRED")
                        else sess.state
                    )
                    if utterance and _is_diagnostic_observation(
                        utterance,
                        ing_obs_state,
                        sess.packet.model,
                        sess.pending_confirm is not None,
                    ):
                        _record_observation_on_packet(sess.packet, utterance)
                        sess.packet.last_committed_gen = gen_before
                        ingress_obs_recorded = True
                        ingress_pkt_snap = copy.deepcopy(sess.packet)

            if ingress_obs_recorded and ingress_pkt_snap is not None:
                store.save_packet(ingress_pkt_snap)

            if turn_seq is not None:
                caller_display = utterance or f"[DTMF {dtmf}]"
                store.append_turn(
                    sess.packet.call_sid,
                    VoiceTurnRecord(
                        turn_index=turn_seq,
                        caller_raw=caller_display,
                        caller_normalized=utterance,
                        spoken_reply="",
                        safety_action="BLOCK" if preempted_emergency else "ALLOW",
                        ttft_ms=0.0,
                        retrieval_ms=0.0,
                        safety_ms=0.0,
                        estimated_cost_usd=0.0,
                        interrupted=False,
                        playback_status="pending_response",
                        citations=[],
                        source_event_ids=list(clean_src_ids),
                    ),
                )

            def _emit_stage1(lead_txt: str) -> None:
                if sess and sess.generation_id == gen_before:
                    clean_lead = lead_txt.strip()
                    stage1_emitted.append(clean_lead)
                    emitted_raw_chunks.append(clean_lead)
                    fut = asyncio.run_coroutine_threadsafe(
                        ws.send_json(
                            {
                                "type": "text",
                                "token": format_tts_speech(clean_lead) + " ",
                                "last": False,
                                "interruptible": True,
                            }
                        ),
                        loop,
                    )
                    try:
                        fut.result(timeout=1.0)
                    except Exception:
                        pass

            was_cancelled = False
            stream_completed = False
            out: dict[str, Any] = {}
            turn_ms = 0.0
            try:
                out = await asyncio.to_thread(
                    _process_fsm_turn,
                    sess,
                    utterance,
                    dtmf,
                    None,
                    None,
                    "",
                    env_id,
                    _emit_stage1,
                    turn_seq is not None,
                    expected_gen=gen_before,
                    envelope_already_checked=envelope_already_checked,
                )
                turn_ms = (time.perf_counter() - t_turn) * 1000.0
                if out.get("duplicate_ignored") or out.get("noise_ignored_in_wait"):
                    return
                if out.get("cancelled_obsolete") or (
                    sess.generation_id != gen_before and not preempted_emergency
                ):
                    was_cancelled = True
                    return  # Stale ordinary turn cancelled by interrupt or emergency preemption
                with sess.lock:
                    turn_latencies_ms.append(turn_ms)
                    sess.packet.mean_ttft_ms = sum(turn_latencies_ms) / len(turn_latencies_ms)
                states_visited.append(str(out.get("conversation_state") or ""))
                interruptible = not bool(out.get("non_interruptible"))
                spoken_rem = str(out.get("spoken_text") or "")
                if stage1_emitted:
                    lead_prefix = stage1_emitted[0].strip()
                    if spoken_rem.startswith(lead_prefix):
                        spoken_rem = spoken_rem[len(lead_prefix) :].strip()
                    if not spoken_rem:
                        await ws.send_json(
                            {
                                "type": "text",
                                "token": "",
                                "last": True,
                                "interruptible": interruptible,
                            }
                        )
                        stream_completed = True
                        return
                stream_completed = await _send_spoken_stream(
                    spoken_rem,
                    expected_gen=gen_before,
                    interruptible=interruptible,
                    preempted_emergency=preempted_emergency,
                    emitted_raw_chunks=emitted_raw_chunks,
                )
                if not stream_completed:
                    was_cancelled = True
            except asyncio.CancelledError:
                was_cancelled = True
                raise
            finally:
                if turn_seq is not None and not (
                    out.get("duplicate_ignored") or out.get("noise_ignored_in_wait")
                ):
                    delivered_reply = " ".join(
                        c.strip() for c in emitted_raw_chunks if c.strip()
                    ).strip()
                    is_interrupted = bool(was_cancelled or not stream_completed)
                    if is_interrupted:
                        p_status = (
                            "interrupted_mid_speech"
                            if delivered_reply
                            else "interrupted_before_speech"
                        )
                    else:
                        p_status = "completed"
                    if ram_turn_entry is not None:
                        with sess.lock:
                            ram_turn_entry["mira"] = delivered_reply
                    telem = out.get("telemetry") or {}
                    store.update_turn_delivery(
                        sess.packet.call_sid,
                        turn_seq,
                        spoken_reply=delivered_reply,
                        interrupted=is_interrupted,
                        playback_status=p_status,
                        safety_action=str(
                            out.get("safety_action")
                            or ("BLOCK" if preempted_emergency else "ALLOW")
                        ),
                        ttft_ms=turn_ms if turn_ms > 0 else 0.0,
                        retrieval_ms=float(telem.get("retrieval_ms", 0.0)),
                        safety_ms=float(telem.get("safety_ms", 0.0)),
                        citations=list(out.get("citations") or []),
                    )

        call_started_at = time.time()
        max_call_sec = int(os.getenv("MIRA_VOICE_MAX_CALL_SECONDS", "900"))
        frag_hold_default = "0" if test_mode else "2200"
        fragment_hold_ms = max(0, int(os.getenv("MIRA_VOICE_FRAGMENT_HOLD_MS", frag_hold_default)))
        turn_latencies_ms: list[float] = []
        states_visited: list[str] = []
        wait_checkin_sent = False
        pending_fragments: list[str] = []
        pending_env_ids: list[str] = []
        fragment_flush_task: asyncio.Task[None] | None = None

        async def _cancel_fragment_timer() -> None:
            nonlocal fragment_flush_task
            if fragment_flush_task and not fragment_flush_task.done():
                fragment_flush_task.cancel()
                try:
                    await fragment_flush_task
                except asyncio.CancelledError:
                    pass
                fragment_flush_task = None

        async def _flush_fragments_after(delay_s: float) -> None:
            nonlocal active_task
            await asyncio.sleep(delay_s)
            if not pending_fragments:
                return
            merged = " ".join(pending_fragments).strip()
            src_ids = list(pending_env_ids)
            ev_id = src_ids[-1] if src_ids else ""
            pending_fragments.clear()
            pending_env_ids.clear()
            await _cancel_active_speech()
            active_task = asyncio.create_task(
                _handle_turn(
                    utterance=merged,
                    env_id=ev_id,
                    source_event_ids=src_ids,
                    envelope_already_checked=True,
                )
            )

        try:
            while True:
                if time.time() - call_started_at >= max_call_sec:
                    await _send_spoken_stream(
                        "We have reached the maximum call length for this test session. Your job report is saved. Goodbye.",
                        expected_gen=sess.generation_id if sess else 0,
                        interruptible=True,
                    )
                    await ws.close(code=1000)
                    break
                try:
                    raw = await asyncio.wait_for(ws.receive_text(), timeout=30.0)
                except TimeoutError:
                    # Handle WAITING_ON_TECH silence gently without hanging up
                    if sess and sess.state == "WAITING_ON_TECH" and not wait_checkin_sent:
                        wait_checkin_sent = True
                        await _send_spoken_stream(
                            "Take your time — I'm still here whenever you're ready.",
                            expected_gen=sess.generation_id,
                            interruptible=True,
                        )
                    continue
                wait_checkin_sent = False
                try:
                    event = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                ev_type = event.get("type")
                ingress_seq += 1
                env_id = f"{ws_conn_id}:{event.get('event_id') or ingress_seq}"

                if ev_type == "setup":
                    call_sid = str(event.get("callSid") or f"call-{int(time.time())}")
                    if claims and claims.get("call_sid") and claims["call_sid"] != call_sid:
                        await ws.close(code=4403)
                        return
                    prev = active_sockets.get(call_sid)
                    if prev and prev is not ws:
                        try:
                            await prev.close(code=4000)
                        except Exception:
                            pass
                    active_sockets[call_sid] = ws
                    caller = str(event.get("from") or "anonymous")
                    sess = _get_or_create_session(call_sid, caller_phone=caller, ai_disclosed=True)
                    with sess.lock:
                        sess.relay_clock_events.append(
                            {
                                "clock_domain": "server_ws",
                                "event": "setup_received",
                                "epoch_ms": round(time.time() * 1000.0, 2),
                            }
                        )

                elif ev_type == "prompt":
                    utterance = str(event.get("voicePrompt") or "").strip()
                    if not utterance or _is_system_recording_notice(utterance):
                        continue
                    if sess is None:
                        call_sid = (claims or {}).get("call_sid") or f"anon-{int(time.time())}"
                        sess = _get_or_create_session(call_sid, ai_disclosed=True)
                    # Deduplicate transport envelope BEFORE cancelling active speech or fragment timers!
                    if _check_and_mark_envelope(sess, env_id):
                        continue
                    with sess.lock:
                        sess.relay_clock_events.append(
                            {
                                "clock_domain": "provider_relay_ws",
                                "event": "prompt_received",
                                "epoch_ms": round(time.time() * 1000.0, 2),
                                "voice_prompt": utterance,
                                "lang": str(event.get("lang") or ""),
                                "last": bool(event.get("last", True)),
                            }
                        )
                    ingress_hazards = list(sess.packet.unresolved_hazards)
                    raw_safety = assess_turn_safety(utterance, ingress_hazards)
                    merged_candidate = " ".join([*pending_fragments, utterance]).strip()
                    is_emergency = raw_safety.action == "BLOCK" or (
                        assess_turn_safety(merged_candidate, ingress_hazards).action == "BLOCK"
                    )
                    await _cancel_fragment_timer()
                    if is_emergency:
                        em_src_ids = (
                            [env_id] if raw_safety.action == "BLOCK" else [*pending_env_ids, env_id]
                        )
                        pending_fragments.clear()
                        pending_env_ids.clear()
                        await _cancel_active_speech()
                        em_utterance = (
                            utterance if raw_safety.action == "BLOCK" else merged_candidate
                        )
                        await _handle_turn(
                            utterance=em_utterance,
                            env_id=env_id,
                            source_event_ids=em_src_ids,
                            preempted_emergency=True,
                            envelope_already_checked=True,
                        )
                    elif fragment_hold_ms > 0 and _is_incomplete_fragment(merged_candidate):
                        # Hold briefly so natural meter-reading pauses ('Yeah. I'm getting' -> 'looks like' -> '120V') merge cleanly
                        pending_fragments.append(utterance)
                        pending_env_ids.append(env_id)
                        await _cancel_active_speech()
                        fragment_flush_task = asyncio.create_task(
                            _flush_fragments_after(fragment_hold_ms / 1000.0)
                        )
                    else:
                        merged_src_ids = [*pending_env_ids, env_id]
                        pending_fragments.clear()
                        pending_env_ids.clear()
                        await _cancel_active_speech()
                        active_task = asyncio.create_task(
                            _handle_turn(
                                utterance=merged_candidate,
                                env_id=env_id,
                                source_event_ids=merged_src_ids,
                                envelope_already_checked=True,
                            )
                        )

                elif ev_type == "interrupt":
                    if sess is not None:
                        with sess.lock:
                            sess.relay_clock_events.append(
                                {
                                    "clock_domain": "provider_relay_ws",
                                    "event": "interrupt_received",
                                    "epoch_ms": round(time.time() * 1000.0, 2),
                                    "utterance_until_interrupt": str(
                                        event.get("utteranceUntilInterrupt") or ""
                                    ),
                                    "duration_until_interrupt_ms": event.get(
                                        "durationUntilInterruptMs"
                                    ),
                                }
                            )
                    await _cancel_active_speech()

                elif ev_type == "dtmf":
                    digit = str(event.get("digit") or "").strip()
                    if digit:
                        if sess is None:
                            call_sid = (claims or {}).get("call_sid") or f"anon-{int(time.time())}"
                            sess = _get_or_create_session(call_sid, ai_disclosed=True)
                        if _check_and_mark_envelope(sess, env_id):
                            continue
                        await _cancel_fragment_timer()
                        pending_fragments.clear()
                        pending_env_ids.clear()
                        await _cancel_active_speech()
                        active_task = asyncio.create_task(
                            _handle_turn(
                                dtmf=digit,
                                env_id=env_id,
                                source_event_ids=[env_id],
                                envelope_already_checked=True,
                            )
                        )

                elif ev_type == "error":
                    logger.warning("ConversationRelay error event: %s", event.get("description"))

        except WebSocketDisconnect:
            pass
        finally:
            await _cancel_fragment_timer()
            await _cancel_active_speech()
            if sess:
                with sess.lock:
                    dur_s = round(max(1.0, time.time() - call_started_at), 1)
                    est_twilio = round((dur_s / 60.0) * 0.08, 4)
                    sess.packet.total_estimated_cost_usd = round(
                        sess.packet.total_estimated_cost_usd + est_twilio, 4
                    )
                    sess.packet.last_committed_gen = sess.generation_id
                    final_pkt = copy.deepcopy(sess.packet)
                store.save_packet(final_pkt)
                cal_trace_path = os.getenv("MIRA_VOICE_CAL_TRACE_FILE", "").strip()
                if cal_trace_path:
                    try:
                        with sess.lock:
                            trace_payload = {
                                "call_sid_tail": sess.packet.call_sid[-8:],
                                "call_sid": sess.packet.call_sid,
                                "recovery_code": sess.recovery_code,
                                "view_capability_token": sess.view_capability_token,
                                "tech_capability_token": sess.tech_capability_token,
                                "safety_version": sess.safety_version,
                                "relay_clock_events": list(sess.relay_clock_events),
                            }
                        Path(cal_trace_path).write_text(
                            json.dumps(trace_payload, indent=2) + "\n", encoding="utf-8"
                        )
                    except Exception:
                        pass
                # Append sanitized metrics line (skip during unit tests so live metrics stay clean)
                if os.getenv("MIRA_VOICE_TEST_MODE", "").lower() != "true":
                    try:
                        _METRICS_FILE.parent.mkdir(parents=True, exist_ok=True)
                        rec = {
                            "ts": int(time.time()),
                            "call_sid_tail": sess.packet.call_sid[-8:],
                            "duration_s": dur_s,
                            "turns": sess.packet.turn_count,
                            "mean_response_ms": round(sess.packet.mean_ttft_ms, 1),
                            "est_cost_usd": sess.packet.total_estimated_cost_usd,
                            "equipment": f"{sess.packet.manufacturer} {sess.packet.model}".strip(),
                            "fault_codes": list(sess.packet.fault_codes),
                            "citations_count": len(sess.packet.citations),
                            "safety_blocks": sum(
                                1 for e in sess.packet.safety_events if e.get("action") == "BLOCK"
                            ),
                            "states": states_visited[-12:],
                        }
                        with _METRICS_FILE.open("a", encoding="utf-8") as mf:
                            mf.write(json.dumps(rec) + "\n")
                    except Exception:
                        pass
                if active_sockets.get(sess.packet.call_sid) is ws:
                    active_sockets.pop(sess.packet.call_sid, None)

    return app
