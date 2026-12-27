"""LiveKit + Gemini 4 Live Multimodal Agent Worker for Integrated Service Manager.

Architecture:
- Protocol-driven (`RealtimeAudioSession`, `LiveKitRoomAdapter`) so ALL orchestration,
  deterministic safety enforcement, selective 1 FPS / 0 FPS video gating, NON_BLOCKING
  tool handlers, Layer-3 egress screening, and 11-minute budget watchdog settlement
  run at $0.00 offline with zero external network calls in unit tests.
- Concrete `build_livekit_entrypoint(...)` lazily wires `livekit-agents[google]~=1.9.6`
  (`AgentSession`, `room_io.RoomOptions(video_input=True)`, `VoiceActivityVideoSampler`
  wrapped by `GatedVideoSampler`, `livekit.plugins.google.realtime.RealtimeModel`) when
  installed in staging/production or real-SDK offline tests.
- Durable hold-before-speech invariant: EVERY hold escalation persists
  `ledger.escalate_hold(...)` FIRST and broadcasts via `field_broker.broadcast_to_job(...)`
  SECOND before any audio/speech call; speech/TTS calls are always wrapped in `try/except`
  and never crash on `supports_say=False`.
- `LiveKitSessionBroker` propagates external REST / supervisor holds (`escalate-hold`,
  `spoken-correction`, `lease/reserve`, `correct_equipment`, external scope latches)
  directly into active LiveKit worker sessions to cut off audio immediately.
- Reuses PR #6607 modules read-only: `safety_enforcer`, `oem_knowledge`,
  `integrated.ledger`, `integrated.ws_field`, `integrated.ws_relay`, `integrated.auth`.
"""

from __future__ import annotations

import asyncio
import inspect
import io
import json
import logging
import os
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Collection, Optional, Protocol, Sequence, runtime_checkable

import httpx

from mira_voice.integrated.anam_avatar import AnamAvatarAdapter
from mira_voice.integrated.auth import IntegratedAuthContext
from mira_voice.integrated.clip_controller import (
    CLIP_CONTROL_TOPIC,
    ClipRPCController,
    ClipSourceBadge,
    parse_fast_path_clip_command,
)
from mira_voice.integrated.ledger import IntegratedLedger, _jpeg_has_exif_app1
from mira_voice.integrated.livekit_config import MAX_SPEAKING_FPS, GeminiLiveConfig
from mira_voice.integrated.livekit_control import CONTROL_SECRET_HEADER, resolve_control_secret
from mira_voice.integrated.plc_context_governor import (
    DEFAULT_MAX_TELEMETRY_AGE_S,
    DEFAULT_POLL_INTERVAL_MS,
    EquipmentHazardNote,
    IsolationConfirmation,
    LogicNote,
    MediaClipRecord,
    PLCContextGovernor,
    PLCEventRecord,
    PLCSignalSample,
    PMProcedureSpec,
    PMStepExecutionRecord,
    PMStepSpec,
    TagComponentBinding,
    _build_three_shot_capture_card,
)
from mira_voice.integrated.ws_field import IntegratedFieldBroker
from mira_voice.integrated.ws_relay import (
    CORRECTION_FENCE_HOLD_MESSAGE,
    MAX_DURATION_REACHED_MESSAGE,
    SHEET_WAIT_HOLD_MESSAGE,
    _format_citation_for_field,
    _match_oem_citations,
)
from mira_voice.interfaces import EvidenceProvider, SafetyTier
from mira_voice.safety_enforcer import (
    HOLD_REFUSAL_MESSAGE,
    TERMINAL_EMERGENCY_MESSAGE,
    Layer1ScreenResult,
    OutboundScreenResult,
    screen_layer1,
    screen_outbound_reply,
)

logger = logging.getLogger(__name__)

VISION_INSPECT_TOPIC = "mira.vision.inspect"
VISION_REQUEST_TOPIC = "mira.vision.request"
MAX_INSPECT_JPEG_BYTES = 2 * 1024 * 1024  # 2 MiB hard cap
MIN_NONBLANK_STDDEV = 1.0

TOOL_BEHAVIOR_NON_BLOCKING = "NON_BLOCKING"
TOOL_SCHEDULING_WHEN_IDLE = "WHEN_IDLE"
TOOL_SCHEDULING_SILENT = "SILENT"

_SAFE_IDENTIFIER_RE = re.compile(r"^[A-Za-z0-9._:@ -]{1,128}$")

# Standalone audible Stop utterances (checked AFTER Layer-1 emergency & active-hold
# checks so safety holds are never downgraded, NEVER matching questions like
# "MIRA, why did you stop?" or "Stop?").
_AUDIBLE_STOP_RE = re.compile(
    r"^(?:(?:hey|ok|okay)\s+)?(?:mira[,:\s]+)?(?:please\s+)?(?:hold\s+on[,:\s]+)?"
    r"(?:stop(?:\s+(?:talking|speaking|playing|now|it|please|"
    r"the\s+(?:video|clip|audio|playback)))?|quiet|be\s+quiet|shut\s+up)"
    r"\s*[!.,]*$",
    re.IGNORECASE,
)

_UNASSIGNED_ASSET_IDS = frozenset({"", "asset-unassigned", "unknown"})


def _validate_safe_identifier(value: str) -> Optional[str]:
    cleaned = str(value or "").strip()
    if not cleaned or ".." in cleaned or "/" in cleaned or "\\" in cleaned:
        return None
    if not _SAFE_IDENTIFIER_RE.match(cleaned):
        return None
    return cleaned


DEFAULT_AGENT_INSTRUCTIONS = (
    "You are MIRA, an industrial maintenance safety and diagnostics assistant. "
    "Follow NFPA 70E and site LOTO procedures strictly. Never advise live energized "
    "probing, interlock bypasses, or unauthorized restarts. Never fabricate OEM "
    "specifications, fault codes, or equipment clips; call lookup_oem_citation to "
    "verify manual facts, handle_show_component_location / handle_seek_clip_relative / "
    "handle_which_one_and_mismatch for approved equipment clips, record_private_note to "
    "log technician observations privately, and request_visual_inspection when a "
    "high-resolution EXIF-free nameplate or keypad photo is needed."
)

SettleCallback = Callable[[str, float, float, str, str], Any]
HoldAudioGenerator = Callable[[str], Any]


# ---------------------------------------------------------------------------
# Offline-testable transport & realtime protocols
# ---------------------------------------------------------------------------


@runtime_checkable
class RealtimeAudioSession(Protocol):
    """Minimal realtime audio/vision session contract (fakeable at $0 offline)."""

    async def interrupt(self) -> None: ...

    async def clear_audio(self) -> None: ...

    async def say(self, text: str, *, allow_interruptions: bool = True) -> None: ...

    async def send_image_frame(
        self,
        jpeg_bytes: bytes,
        *,
        source: str = "live",
        metadata: Optional[dict[str, Any]] = None,
    ) -> None: ...


@runtime_checkable
class LiveKitRoomAdapter(Protocol):
    """Minimal LiveKit room adapter contract (fakeable at $0 offline)."""

    @property
    def room_name(self) -> str: ...

    async def publish_data(self, topic: str, payload: bytes, *, reliable: bool = True) -> None: ...

    async def disconnect(self, reason: str = "normal") -> None: ...


@dataclass(frozen=True)
class LiveKitCallContext:
    """Identity and scope binding for a single integrated call (`osm_<attempt_id>`)."""

    attempt_id: str
    session_id: str
    tenant_id: str
    user_id: str
    device_id: str
    job_id: str
    room_name: str = ""

    def __post_init__(self) -> None:
        if not self.room_name:
            object.__setattr__(self, "room_name", f"osm_{self.attempt_id}")


@dataclass(frozen=True)
class VideoFrameDecision:
    """Decision returned by `SelectiveVideoFrameGate` for a live or inspect JPEG frame."""

    accepted: bool
    source: str
    reason: str
    rejected: bool = False
    size_bytes: int = 0


@dataclass(frozen=True)
class TurnGateResult:
    """Deterministic safety & readiness verdict for a user transcript turn."""

    allowed: bool
    action: str
    safety_tier: SafetyTier
    hold_active: bool = False
    verbal_unlock_rejected: bool = False
    spoken_message: Optional[str] = None
    layer1: Optional[Layer1ScreenResult] = None
    clip_pause_synced: bool = True
    clip_pause_pending: bool = False
    clip_pause_error: Optional[str] = None


# ---------------------------------------------------------------------------
# JPEG Non-Blank Pixel Validation & VideoFrame Decoding (Pillow + livekit.rtc)
# ---------------------------------------------------------------------------


def validate_jpeg_pixels_nonblank(
    jpeg_bytes: bytes,
    *,
    require_decode: bool = False,
    min_stddev: float = MIN_NONBLANK_STDDEV,
) -> Optional[str]:
    """Fail-closed check rejecting solid-black or uniform-color JPEG frames via Pillow.

    Returns an error reason code if rejected, or `None` if valid.
    When `require_decode=True`, corrupt/undecodable JPEGs are also rejected fail-closed.
    """
    try:
        from PIL import Image, ImageStat, UnidentifiedImageError
    except ImportError:
        if require_decode:
            return "PILLOW_NOT_INSTALLED"
        return None

    try:
        with Image.open(io.BytesIO(jpeg_bytes)) as img:
            rgb = img.convert("RGB")
            width, height = rgb.size
            if width <= 0 or height <= 0:
                return "INVALID_JPEG_IMAGE"
            stat = ImageStat.Stat(rgb)
            max_std = max(stat.stddev) if stat.stddev else 0.0
            max_range = max((hi - lo) for lo, hi in stat.extrema) if stat.extrema else 0
            if max_std < min_stddev or max_range <= 1:
                return "BLANK_OR_UNIFORM_IMAGE"
    except (UnidentifiedImageError, OSError, ValueError):
        if require_decode:
            return "INVALID_JPEG_IMAGE"
        return None
    return None


def decode_jpeg_to_video_frame(
    jpeg_bytes: bytes,
    *,
    max_payload_bytes: int = MAX_INSPECT_JPEG_BYTES,
    min_stddev: float = MIN_NONBLANK_STDDEV,
    rtc_module: Optional[Any] = None,
) -> Any:
    """Decode an EXIF-stripped nonblank JPEG into an RGBA `livekit.rtc.VideoFrame`.

    Raises `ValueError` fail-closed on empty/oversize payloads, missing SOI, EXIF APP1,
    corrupt JPEG bitstreams, or blank/uniform frames (e.g. solid black 640x480).
    """
    if not isinstance(jpeg_bytes, (bytes, bytearray)) or len(jpeg_bytes) == 0:
        raise ValueError("EMPTY_IMAGE_PAYLOAD")
    raw = bytes(jpeg_bytes)
    if len(raw) > max_payload_bytes:
        raise ValueError("PAYLOAD_TOO_LARGE")
    if not raw.startswith(b"\xff\xd8"):
        raise ValueError("INVALID_JPEG_HEADER")
    if _jpeg_has_exif_app1(raw):
        raise ValueError("EXIF_METADATA_PROHIBITED")

    from PIL import Image, ImageStat, UnidentifiedImageError

    try:
        with Image.open(io.BytesIO(raw)) as img:
            rgb = img.convert("RGB")
            width, height = rgb.size
            if width <= 0 or height <= 0:
                raise ValueError("INVALID_JPEG_IMAGE")
            stat = ImageStat.Stat(rgb)
            max_std = max(stat.stddev) if stat.stddev else 0.0
            max_range = max((hi - lo) for lo, hi in stat.extrema) if stat.extrema else 0
            if max_std < min_stddev or max_range <= 1:
                raise ValueError("BLANK_OR_UNIFORM_IMAGE")
            rgba_bytes = img.convert("RGBA").tobytes()
    except (UnidentifiedImageError, OSError) as exc:
        raise ValueError("INVALID_JPEG_IMAGE") from exc

    rtc = rtc_module
    if rtc is None:
        from livekit import rtc as livekit_rtc

        rtc = livekit_rtc
    return rtc.VideoFrame(width, height, rtc.VideoBufferType.RGBA, rgba_bytes)


# ---------------------------------------------------------------------------
# Selective 1 FPS / 0 FPS Video Frame Gate + EXIF/Size/NonBlank Hygiene
# ---------------------------------------------------------------------------


class SelectiveVideoFrameGate:
    """Enforces <= 1.0 FPS speaking / 0.0 FPS silent video sampling and EXIF-free JPEGs.

    - While `hold_suppressed` is True, ALL video frames (live and inspect) fail closed.
    - While `camera_enabled` is False, ALL continuous live frames are dropped (`CAMERA_OFF`),
      while Tap-to-Inspect frames on `mira.vision.inspect` remain allowed (when unheld).
    - Live frames while silent (`is_speaking == False`) are dropped (`0.0 FPS`) so zero
      video tokens burn during silence.
    - Live frames while speaking are rate-limited to `<= speaking_fps` (hard capped 1.0 FPS).
    - ALL frames fail closed if empty, > 2 MiB, missing JPEG SOI, containing EXIF APP1,
      or decoded as blank/uniform (solid black/single color).
    - Accurately tracks `video_active_seconds` for billing settlement.
    """

    def __init__(
        self,
        *,
        speaking_fps: float = 1.0,
        silent_fps: float = 0.0,
        max_payload_bytes: int = MAX_INSPECT_JPEG_BYTES,
        camera_enabled: bool = True,
        require_nonblank_decode: bool = False,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if not (0.0 < float(speaking_fps) <= MAX_SPEAKING_FPS):
            raise ValueError(f"speaking_fps must be in (0.0, {MAX_SPEAKING_FPS}]")
        if float(silent_fps) != 0.0:
            raise ValueError("silent_fps must be 0.0")
        if int(max_payload_bytes) <= 0:
            raise ValueError("max_payload_bytes must be > 0")

        self.speaking_fps = float(speaking_fps)
        self.silent_fps = float(silent_fps)
        self.max_payload_bytes = int(max_payload_bytes)
        self._min_interval_s = 1.0 / self.speaking_fps
        self._clock = clock

        self._is_speaking = False
        self._camera_enabled = bool(camera_enabled)
        self._hold_suppressed = False
        self._require_nonblank_decode = bool(require_nonblank_decode)
        self._last_live_accepted_at: Optional[float] = None
        self._video_active_seconds = 0.0
        self.accepted_live_frames = 0
        self.accepted_inspect_frames = 0
        self.dropped_frames = 0
        self.rejected_frames = 0

    @property
    def is_speaking(self) -> bool:
        return self._is_speaking

    @property
    def camera_enabled(self) -> bool:
        return self._camera_enabled

    @property
    def hold_suppressed(self) -> bool:
        return self._hold_suppressed

    @property
    def video_active_seconds(self) -> float:
        return self._video_active_seconds

    def set_speaking(self, speaking: bool, *, now: Optional[float] = None) -> None:
        del now
        self._is_speaking = bool(speaking)

    def set_camera_enabled(self, enabled: bool) -> None:
        self._camera_enabled = bool(enabled)

    def set_hold_suppressed(self, suppressed: bool) -> None:
        self._hold_suppressed = bool(suppressed)

    def _validate_jpeg(self, jpeg_bytes: bytes, *, source: str) -> Optional[VideoFrameDecision]:
        if not isinstance(jpeg_bytes, (bytes, bytearray)) or len(jpeg_bytes) == 0:
            self.rejected_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source=source,
                reason="EMPTY_IMAGE_PAYLOAD",
                rejected=True,
                size_bytes=0,
            )
        raw = bytes(jpeg_bytes)
        size = len(raw)
        if size > self.max_payload_bytes:
            self.rejected_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source=source,
                reason="PAYLOAD_TOO_LARGE",
                rejected=True,
                size_bytes=size,
            )
        if not raw.startswith(b"\xff\xd8"):
            self.rejected_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source=source,
                reason="INVALID_JPEG_HEADER",
                rejected=True,
                size_bytes=size,
            )
        if _jpeg_has_exif_app1(raw):
            self.rejected_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source=source,
                reason="EXIF_METADATA_PROHIBITED",
                rejected=True,
                size_bytes=size,
            )
        pixel_err = validate_jpeg_pixels_nonblank(raw, require_decode=self._require_nonblank_decode)
        if pixel_err is not None:
            self.rejected_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source=source,
                reason=pixel_err,
                rejected=True,
                size_bytes=size,
            )
        return None

    def record_sampled_live_frame(self, *, now: Optional[float] = None) -> bool:
        """Gate and meter a continuous SDK `rtc.VideoFrame` sampled by `GatedVideoSampler`."""
        if self._hold_suppressed or not self._camera_enabled or not self._is_speaking:
            self.dropped_frames += 1
            return False
        ts = self._clock() if now is None else float(now)
        if (
            self._last_live_accepted_at is not None
            and (ts - self._last_live_accepted_at) < self._min_interval_s - 1e-9
        ):
            self.dropped_frames += 1
            return False
        self._last_live_accepted_at = ts
        self.accepted_live_frames += 1
        self._video_active_seconds += 1.0
        return True

    def evaluate_live_frame(
        self, jpeg_bytes: bytes, *, now: Optional[float] = None
    ) -> VideoFrameDecision:
        """Gate a continuous live-camera frame against hold, camera, silence, 1 FPS, and EXIF."""
        size = len(jpeg_bytes) if isinstance(jpeg_bytes, (bytes, bytearray)) else 0
        if self._hold_suppressed:
            self.dropped_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source="live",
                reason="HOLD_SUPPRESSED",
                rejected=False,
                size_bytes=size,
            )
        if not self._camera_enabled:
            self.dropped_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source="live",
                reason="CAMERA_OFF",
                rejected=False,
                size_bytes=size,
            )
        if not self._is_speaking:
            self.dropped_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source="live",
                reason="SILENT_FPS_ZERO",
                rejected=False,
                size_bytes=size,
            )

        err = self._validate_jpeg(jpeg_bytes, source="live")
        if err is not None:
            return err

        ts = self._clock() if now is None else float(now)
        if (
            self._last_live_accepted_at is not None
            and (ts - self._last_live_accepted_at) < self._min_interval_s - 1e-9
        ):
            self.dropped_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source="live",
                reason="RATE_LIMITED_MAX_1FPS",
                rejected=False,
                size_bytes=len(jpeg_bytes),
            )

        self._last_live_accepted_at = ts
        self.accepted_live_frames += 1
        self._video_active_seconds += 1.0
        return VideoFrameDecision(
            accepted=True,
            source="live",
            reason="ACCEPTED",
            rejected=False,
            size_bytes=len(jpeg_bytes),
        )

    def evaluate_inspect_frame(
        self,
        jpeg_bytes: bytes,
        *,
        topic: str = VISION_INSPECT_TOPIC,
        now: Optional[float] = None,
    ) -> VideoFrameDecision:
        """Gate an explicit Tap-to-Inspect JPEG frame on topic `mira.vision.inspect`."""
        del now
        size = len(jpeg_bytes) if isinstance(jpeg_bytes, (bytes, bytearray)) else 0
        if self._hold_suppressed:
            self.rejected_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source="tap_to_inspect",
                reason="HOLD_SUPPRESSED",
                rejected=True,
                size_bytes=size,
            )
        if topic != VISION_INSPECT_TOPIC:
            self.rejected_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source="tap_to_inspect",
                reason="UNEXPECTED_INSPECT_TOPIC",
                rejected=True,
                size_bytes=size,
            )

        err = self._validate_jpeg(jpeg_bytes, source="tap_to_inspect")
        if err is not None:
            return err

        self.accepted_inspect_frames += 1
        self._video_active_seconds += 1.0
        return VideoFrameDecision(
            accepted=True,
            source="tap_to_inspect",
            reason="ACCEPTED",
            rejected=False,
            size_bytes=len(jpeg_bytes),
        )


class GatedVideoSampler:
    """Wraps LiveKit's `VoiceActivityVideoSampler` with `SelectiveVideoFrameGate`.

    Guarantees:
    - 0 continuous frames pass while `hold_suppressed` is True OR `camera_enabled` is False.
    - 0 continuous frames pass while silent (`silent_fps == 0.0`).
    - Active continuous frames are capped at `<= 1.0 FPS` and metered in `video_active_seconds`.
    """

    def __init__(
        self,
        *,
        base_sampler: Any,
        video_gate: SelectiveVideoFrameGate,
    ) -> None:
        self._base_sampler = base_sampler
        self._video_gate = video_gate

    @property
    def base_sampler(self) -> Any:
        return self._base_sampler

    @property
    def video_gate(self) -> SelectiveVideoFrameGate:
        return self._video_gate

    def __call__(self, frame: Any, session: Any) -> bool:
        if self._video_gate.hold_suppressed or not self._video_gate.camera_enabled:
            self._video_gate.dropped_frames += 1
            return False

        user_state = str(getattr(session, "user_state", "") or "")
        is_speaking = user_state == "speaking"
        self._video_gate.set_speaking(is_speaking)
        if not is_speaking:
            self._video_gate.dropped_frames += 1
            return False

        if callable(self._base_sampler) and not bool(self._base_sampler(frame, session)):
            self._video_gate.dropped_frames += 1
            return False

        return self._video_gate.record_sampled_live_frame()


# ---------------------------------------------------------------------------
# Multimodal Agent Session Orchestrator (`osm_<attempt_id>`) & Broker
# ---------------------------------------------------------------------------


def _hold_str_to_safety_tier(hold: str) -> SafetyTier:
    if hold == "NONE":
        return SafetyTier.NONE
    if hold == "SAFETY_CHECK_UNRESOLVED":
        return SafetyTier.SAFETY_CHECK_UNRESOLVED
    if hold == "HAZARD_TERMINAL":
        return SafetyTier.HAZARD_TERMINAL
    # Fail closed on unknown hold values.
    return SafetyTier.HAZARD_TERMINAL


LIVEKIT_CONTROL_PUSH_TIMEOUT_S = 1.5


@dataclass
class _SessionState:
    started_at: float
    escalation_seq: int = 0
    clip_playback_generation: int = 0
    max_observed_tier: SafetyTier = SafetyTier.NONE
    hold_suppressed: bool = False
    user_stopped: bool = False
    visual_mismatch_halted: bool = False
    visual_mismatch_reason: Optional[str] = None
    visual_mismatch_discrepancy: Optional[dict[str, Any]] = None
    audio_output_enabled: bool = True
    audio_input_enabled: bool = True
    closed: bool = False
    watchdog_task: Optional[asyncio.Task[None]] = field(default=None, repr=False)
    ledger_watchdog_task: Optional[asyncio.Task[None]] = field(default=None, repr=False)
    pause_retry_task: Optional[asyncio.Task[None]] = field(default=None, repr=False)
    loop: Optional[asyncio.AbstractEventLoop] = field(default=None, repr=False)


class LiveKitSessionBroker:
    """Tracks live `MiraLiveKitAgentSession` workers for out-of-band hold suppression.

    Registered on `IntegratedAppState` alongside `relay_broker` (isolated from Twilio
    `FieldAppState`) so REST / supervisor holds (`escalate-hold`, `spoken-correction`,
    `lease/reserve`, `correct_equipment`, external scope latches) immediately interrupt
    already-playing Gemini audio and close audio/video gates — both in-process AND
    across separate OVH staging OS processes via authenticated HTTP control push.
    """

    def __init__(
        self,
        *,
        control_url: Optional[str] = None,
        control_secret: Optional[str] = None,
    ) -> None:
        self._sessions: dict[str, MiraLiveKitAgentSession] = {}
        self._explicit_control_url = control_url
        self._explicit_control_secret = control_secret

    def _resolve_control_url(self) -> str:
        if self._explicit_control_url is not None:
            return self._explicit_control_url.strip().rstrip("/")
        return os.environ.get("MIRA_LIVEKIT_CONTROL_URL", "").strip().rstrip("/")

    def _resolve_control_secret(self) -> str:
        return resolve_control_secret(self._explicit_control_secret)

    async def _post_control(self, path: str, payload: dict[str, Any]) -> Optional[dict[str, Any]]:
        base_url = self._resolve_control_url()
        if not base_url:
            return None
        headers = {"Content-Type": "application/json"}
        secret = self._resolve_control_secret()
        if secret:
            headers[CONTROL_SECRET_HEADER] = secret
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(LIVEKIT_CONTROL_PUSH_TIMEOUT_S)
            ) as hc:
                resp = await hc.post(f"{base_url}{path}", json=payload, headers=headers)
                if resp.status_code == 200:
                    data = resp.json()
                    return data if isinstance(data, dict) else None
                logger.warning(
                    "LiveKit control push %s returned HTTP %s",
                    path,
                    resp.status_code,
                )
        except Exception:
            # Never raise: durable SQLite WAL ledger watchdog is the fallback.
            logger.warning(
                "LiveKit control push %s to %s failed (SQLite WAL watchdog fallback active)",
                path,
                base_url,
                exc_info=True,
            )
        return None

    def register_session(self, session: MiraLiveKitAgentSession) -> None:
        try:
            session._state.loop = asyncio.get_running_loop()
        except RuntimeError:
            pass
        self._sessions[session.call.attempt_id] = session

    def unregister_session(self, attempt_id: str) -> Optional[MiraLiveKitAgentSession]:
        return self._sessions.pop(attempt_id, None)

    def get_session(self, attempt_id: str) -> Optional[MiraLiveKitAgentSession]:
        return self._sessions.get(attempt_id)

    def active_attempt_ids(self) -> list[str]:
        return list(self._sessions.keys())

    async def _dispatch_session_coro(self, session: MiraLiveKitAgentSession, coro: Any) -> Any:
        target_loop = session._state.loop
        try:
            current_loop = asyncio.get_running_loop()
        except RuntimeError:
            current_loop = None
        if (
            target_loop is not None
            and current_loop is not None
            and target_loop is not current_loop
            and not target_loop.is_closed()
        ):
            fut = asyncio.run_coroutine_threadsafe(coro, target_loop)
            return await asyncio.wrap_future(fut)
        return await coro

    async def notify_job_suppressed(
        self,
        *,
        tenant_id: str,
        job_id: str,
        reason: str,
        speak_message: Optional[str] = None,
        forward_remote: bool = True,
    ) -> int:
        """Interrupt and silence every registered LiveKit session bound to `(tenant_id, job_id)`."""
        notified = 0
        for aid, session in list(self._sessions.items()):
            if session.call.tenant_id == tenant_id and session.call.job_id == job_id:
                try:
                    await self._dispatch_session_coro(
                        session,
                        session.suppress_for_hold(
                            reason=reason,
                            speak_message=speak_message,
                        ),
                    )
                    notified += 1
                except Exception:
                    logger.warning(
                        "Failed to suppress LiveKit session %s for job %s",
                        aid,
                        job_id,
                        exc_info=True,
                    )

        if forward_remote:
            remote = await self._post_control(
                "/internal/livekit/suppress",
                {
                    "tenant_id": tenant_id,
                    "job_id": job_id,
                    "reason": reason,
                    "speak_message": speak_message,
                },
            )
            if remote is not None:
                notified += int(remote.get("notified", 0))
        return notified

    async def notify_sheet_ack_granted(
        self,
        tenant_id: str,
        job_id: str,
        session_id: str,
        *,
        forward_remote: bool = True,
    ) -> int:
        """Notify worker session(s) that a fresh `sheet_ack` was granted on `/integrated/field`."""
        notified = 0
        for aid, session in list(self._sessions.items()):
            if (
                session.call.tenant_id == tenant_id
                and session.call.job_id == job_id
                and session.call.session_id == session_id
            ):
                try:

                    async def _check_reopen(s: MiraLiveKitAgentSession = session) -> bool:
                        return s.on_hold_cleared_and_acknowledged()

                    await self._dispatch_session_coro(session, _check_reopen())
                    notified += 1
                except Exception:
                    logger.warning(
                        "Failed to notify sheet_ack_granted for LiveKit session %s",
                        aid,
                        exc_info=True,
                    )

        if forward_remote:
            remote = await self._post_control(
                "/internal/livekit/sheet-ack-granted",
                {
                    "tenant_id": tenant_id,
                    "job_id": job_id,
                    "session_id": session_id,
                },
            )
            if remote is not None:
                notified += int(remote.get("notified", 0))
        return notified


class MiraLiveKitAgentSession:
    """Orchestrates one LiveKit + Gemini Live field-service call (`osm_<attempt_id>`).

    Enforces independent deterministic Layer-1 ingress safety, durable hold-before-speech
    ledger escalation, `/integrated/field` snapshot broadcasts, immediate audio/video
    cutoff on hold, `sheet_ack` & correction-fence readiness gating, `NON_BLOCKING` async
    tool execution, Layer-3 outbound egress screening, selective video frame gating, and
    the 11-minute budget watchdog with idempotent disconnect settlement.
    """

    def __init__(
        self,
        *,
        config: GeminiLiveConfig,
        call: LiveKitCallContext,
        ledger: IntegratedLedger,
        field_broker: IntegratedFieldBroker,
        oem_store: EvidenceProvider,
        realtime: RealtimeAudioSession,
        room: LiveKitRoomAdapter,
        on_settle: Optional[SettleCallback] = None,
        video_gate: Optional[SelectiveVideoFrameGate] = None,
        livekit_broker: Optional[LiveKitSessionBroker] = None,
        plc_governor: Optional[PLCContextGovernor] = None,
        clip_controller: Optional[ClipRPCController] = None,
        anam_avatar: Optional[AnamAvatarAdapter] = None,
        clip_catalog_provider: Optional[Callable[..., Sequence[MediaClipRecord]]] = None,
        revoked_hashes_provider: Optional[Callable[[], Collection[str]]] = None,
        pause_retry_delays_s: Sequence[float] = (0.05, 0.15, 0.35, 0.75),
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._config = config
        self._call = call
        self._ledger = ledger
        self._field_broker = field_broker
        self._oem_store = oem_store
        self._realtime = realtime
        self._room = room
        self._on_settle = on_settle
        self._livekit_broker = livekit_broker
        self._clock = clock
        self._clip_catalog_provider = clip_catalog_provider
        self._revoked_hashes_provider = revoked_hashes_provider
        self._pause_retry_delays_s: tuple[float, ...] = tuple(
            max(0.005, float(d)) for d in pause_retry_delays_s
        )
        self._video_gate = video_gate or SelectiveVideoFrameGate(
            speaking_fps=config.speaking_fps,
            silent_fps=config.silent_fps,
            clock=clock,
        )
        self._plc_tools_enabled = any(
            hook is not None for hook in (plc_governor, clip_controller, anam_avatar)
        )
        self._plc_governor = plc_governor or PLCContextGovernor()
        self._anam_avatar = anam_avatar or AnamAvatarAdapter(config.avatar)
        if clip_controller is not None:
            if clip_controller.room is None:
                clip_controller.bind_room(room)
            if clip_controller.anam_avatar is None:
                clip_controller.bind_avatar(self._anam_avatar)
            self._clip_controller = clip_controller
        else:
            self._clip_controller = ClipRPCController(room=room, anam_avatar=self._anam_avatar)
        self._state = _SessionState(started_at=clock())
        self._verified_session_clips: dict[str, MediaClipRecord] = {}
        self._active_verified_clip: Optional[MediaClipRecord] = None
        self.video_sampler: Optional[GatedVideoSampler] = None
        self.registered_tools: dict[str, Callable[..., Any]] = {}

    @property
    def call(self) -> LiveKitCallContext:
        return self._call

    @property
    def config(self) -> GeminiLiveConfig:
        return self._config

    @property
    def video_gate(self) -> SelectiveVideoFrameGate:
        return self._video_gate

    @property
    def plc_governor(self) -> PLCContextGovernor:
        return self._plc_governor

    @property
    def clip_controller(self) -> ClipRPCController:
        return self._clip_controller

    @property
    def anam_avatar(self) -> AnamAvatarAdapter:
        return self._anam_avatar

    @property
    def is_hold_suppressed(self) -> bool:
        return self._state.hold_suppressed

    @property
    def user_stopped(self) -> bool:
        return self._state.user_stopped

    @property
    def is_visual_mismatch_halted(self) -> bool:
        return self._state.visual_mismatch_halted

    @property
    def visual_mismatch_discrepancy(self) -> Optional[dict[str, Any]]:
        return (
            dict(self._state.visual_mismatch_discrepancy)
            if self._state.visual_mismatch_discrepancy is not None
            else None
        )

    def resolve_visual_mismatch(
        self,
        *,
        authorized_by: str,
        resolution_note: str,
    ) -> bool:
        """Clear a latched visual-mismatch halt ONLY with explicit non-empty authorization."""
        actor = str(authorized_by or "").strip()
        note = str(resolution_note or "").strip()
        if not actor or not note:
            return False
        self._state.visual_mismatch_halted = False
        self._state.visual_mismatch_reason = None
        self._state.visual_mismatch_discrepancy = None
        return True

    @property
    def audio_output_enabled(self) -> bool:
        return self._state.audio_output_enabled

    @property
    def audio_input_enabled(self) -> bool:
        return self._state.audio_input_enabled

    def _build_auth(self, snap: dict[str, Any]) -> IntegratedAuthContext:
        return IntegratedAuthContext(
            tenant_id=self._call.tenant_id,
            user_id=self._call.user_id,
            authenticated_device_id=self._call.device_id,
            site_id=str(snap["site"]),
        )

    def _effective_safety_tier(self, snap: dict[str, Any]) -> SafetyTier:
        job_hold = str(snap.get("job_hold") or "NONE")
        latched_ext = str(snap.get("latched_external_hold") or "NONE")
        effective_hold = str(snap.get("effective_hold") or "NONE")

        if job_hold == "HAZARD_TERMINAL" or latched_ext == "HAZARD_TERMINAL":
            ledger_tier = SafetyTier.HAZARD_TERMINAL
        elif job_hold == "SAFETY_CHECK_UNRESOLVED":
            ledger_tier = SafetyTier.SAFETY_CHECK_UNRESOLVED
        else:
            ledger_tier = _hold_str_to_safety_tier(effective_hold)
        return SafetyTier(max(int(ledger_tier), int(self._state.max_observed_tier)))

    def _hold_message_for_tier(self, tier: SafetyTier) -> str:
        if tier >= SafetyTier.HAZARD_TERMINAL:
            return TERMINAL_EMERGENCY_MESSAGE
        return HOLD_REFUSAL_MESSAGE

    # ------------------------------------------------------------------
    # Audio Gate, Interrupt & Safe Speech Controls
    # ------------------------------------------------------------------

    def _set_audio_output_enabled(self, enabled: bool) -> None:
        flag = bool(enabled)
        self._state.audio_output_enabled = flag
        fn = getattr(self._realtime, "set_audio_output_enabled", None)
        if callable(fn):
            try:
                fn(flag)
            except Exception:
                logger.warning("set_audio_output_enabled(%s) failed", flag, exc_info=True)

    def _set_audio_input_enabled(self, enabled: bool) -> None:
        flag = bool(enabled)
        self._state.audio_input_enabled = flag
        fn = getattr(self._realtime, "set_audio_input_enabled", None)
        if callable(fn):
            try:
                fn(flag)
            except Exception:
                logger.warning("set_audio_input_enabled(%s) failed", flag, exc_info=True)

    async def _call_interrupt(self, *, force: bool = True) -> None:
        fn = getattr(self._realtime, "interrupt", None)
        if not callable(fn):
            return
        try:
            sig = inspect.signature(fn)
            accepts_force = "force" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            )
        except (TypeError, ValueError):
            accepts_force = False
        try:
            res = fn(force=force) if accepts_force else fn()
            if inspect.isawaitable(res):
                await res
        except Exception:
            logger.warning("Realtime interrupt failed (continuing fail-closed)", exc_info=True)

    async def _call_clear_audio(self) -> None:
        fn = getattr(self._realtime, "clear_audio", None)
        if not callable(fn):
            return
        try:
            res = fn()
            if inspect.isawaitable(res):
                await res
        except Exception:
            logger.warning("Realtime clear_audio failed (continuing fail-closed)", exc_info=True)

    async def _safe_say(self, message: str, *, allow_interruptions: bool) -> None:
        try:
            res = self._realtime.say(message, allow_interruptions=allow_interruptions)
            if inspect.isawaitable(res):
                await res
        except Exception:
            logger.warning(
                "Deterministic hold speech failed (hold & broadcast preserved)",
                exc_info=True,
            )

    def _cancel_pause_retry_task(self) -> None:
        task = self._state.pause_retry_task
        self._state.pause_retry_task = None
        if task is not None and not task.done() and task is not asyncio.current_task():
            task.cancel()

    def _schedule_pause_retry(
        self,
        *,
        reason: str,
        generation: int,
        timeout_s: float,
    ) -> None:
        if self._state.closed or not self._pause_retry_delays_s:
            return
        self._cancel_pause_retry_task()
        try:
            self._state.pause_retry_task = asyncio.create_task(
                self._run_pause_retry_loop(
                    reason=reason,
                    generation=generation,
                    timeout_s=timeout_s,
                )
            )
        except RuntimeError:
            # No running event loop
            pass

    async def _run_pause_retry_loop(
        self,
        *,
        reason: str,
        generation: int,
        timeout_s: float,
    ) -> None:
        try:
            for delay_s in self._pause_retry_delays_s:
                await asyncio.sleep(delay_s)
                if (
                    self._state.closed
                    or self._state.clip_playback_generation != generation
                    or not self._clip_controller.pause_pending_delivery
                ):
                    return
                try:
                    await asyncio.wait_for(
                        self._clip_controller.pause_clip(reason=reason),
                        timeout=max(0.01, float(timeout_s)),
                    )
                    return
                except asyncio.CancelledError:
                    raise
                except asyncio.TimeoutError:
                    self._clip_controller.record_pause_failure(
                        f"pause_retry_timeout_{timeout_s:.2f}s"
                    )
                    logger.warning(
                        "Retry timed out pausing active equipment clip (%s)",
                        reason,
                    )
                except Exception as exc:
                    self._clip_controller.record_pause_failure(f"pause_retry_error:{exc}")
                    logger.warning(
                        "Retry failed pausing active equipment clip (%s)",
                        reason,
                        exc_info=True,
                    )
            if (
                not self._state.closed
                and self._state.clip_playback_generation == generation
                and self._clip_controller.pause_pending_delivery
            ):
                self._clip_controller.mark_pause_retry_exhausted()
                logger.error(
                    "Exhausted bounded pause delivery retries (%d) for reason=%s",
                    len(self._pause_retry_delays_s),
                    reason,
                )
        except asyncio.CancelledError:
            return

    async def _pause_active_clip_best_effort(
        self,
        *,
        reason: str,
        timeout_s: float = 0.5,
        schedule_retry: bool = True,
    ) -> bool:
        if not self._clip_controller.needs_pause_sync:
            self._cancel_pause_retry_task()
            return True
        target_gen = self._state.clip_playback_generation
        try:
            await asyncio.wait_for(
                self._clip_controller.pause_clip(reason=reason),
                timeout=max(0.01, float(timeout_s)),
            )
            self._cancel_pause_retry_task()
            return True
        except asyncio.TimeoutError:
            self._clip_controller.record_pause_failure(f"pause_timeout_{timeout_s:.2f}s")
            logger.warning(
                "Timed out pausing active equipment clip after %.2fs (%s); "
                "scheduling bounded retry",
                timeout_s,
                reason,
            )
        except Exception as exc:
            self._clip_controller.record_pause_failure(f"pause_error:{exc}")
            logger.warning(
                "Failed to pause active equipment clip (%s); scheduling bounded retry",
                reason,
                exc_info=True,
            )
        if schedule_retry and self._clip_controller.pause_pending_delivery:
            self._schedule_pause_retry(reason=reason, generation=target_gen, timeout_s=timeout_s)
        return False

    async def _interrupt_and_silence(self) -> None:
        """Immediately stop already-playing audio FIRST, then pause active clip (bounded)."""
        self._state.clip_playback_generation += 1
        self._state.hold_suppressed = True
        self._video_gate.set_hold_suppressed(True)
        self._anam_avatar.stop_on_hold(reason="session_hold_suppressed")
        self._set_audio_output_enabled(False)
        self._set_audio_input_enabled(False)
        self._clip_controller.mark_pause_pending()
        await self._call_interrupt(force=True)
        await self._call_clear_audio()
        await self._pause_active_clip_best_effort(reason="session_hold_suppressed")

    async def _silence_playback_for_voice_stop(
        self,
        *,
        reason: str = "voice_stop_command",
        allow_emergency_ingress: bool = True,
    ) -> None:
        """Silence outbound playback FIRST, then pause clip (bounded); keep emergency ear."""
        self._state.clip_playback_generation += 1
        self._state.user_stopped = True
        self._state.hold_suppressed = True
        self._video_gate.set_hold_suppressed(True)
        self._anam_avatar.stop_on_hold(reason=reason)
        self._set_audio_output_enabled(False)
        self._set_audio_input_enabled(bool(allow_emergency_ingress))
        self._clip_controller.mark_pause_pending()
        await self._call_interrupt(force=True)
        await self._call_clear_audio()
        await self._pause_active_clip_best_effort(reason=reason)

    async def _interrupt_and_speak(self, message: str, *, allow_interruptions: bool) -> None:
        await self._call_interrupt(force=True)
        await self._call_clear_audio()
        await self._safe_say(message, allow_interruptions=allow_interruptions)

    async def suppress_for_hold(
        self,
        *,
        reason: str,
        speak_message: Optional[str] = None,
    ) -> None:
        """External hold/suppression hook invoked by `LiveKitSessionBroker`."""
        del reason
        try:
            snap = self._ledger.get_snapshot(
                tenant_id=self._call.tenant_id,
                job_id=self._call.job_id,
                session_id=self._call.session_id,
            )
            self._state.max_observed_tier = self._effective_safety_tier(snap)
        except Exception:
            pass
        await self._interrupt_and_silence()
        if speak_message:
            await self._safe_say(speak_message, allow_interruptions=False)

    def on_hold_cleared_and_acknowledged(self) -> bool:
        """Re-open audio/video ONLY when hold is NONE, lease/fence clear, and sheet_ack valid."""
        snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        effective_hold = str(snap.get("effective_hold") or "NONE")
        lease_state = str(snap.get("lease_state") or "none")
        unresolved_fence = bool(snap.get("unresolved_correction_fence"))
        has_ack = self._field_broker.has_valid_sheet_ack(
            session_id=self._call.session_id, snap=snap
        )
        gates_clear = effective_hold == "NONE" and lease_state == "none" and not unresolved_fence
        if gates_clear and has_ack and not self._state.user_stopped:
            self._state.hold_suppressed = False
            self._state.max_observed_tier = SafetyTier.NONE
            self._video_gate.set_hold_suppressed(False)
            self._anam_avatar.clear_hold()
            self._set_audio_output_enabled(True)
            self._set_audio_input_enabled(True)
            return True

        # Stay fail-closed until ALL conditions are met.
        if self._state.user_stopped and gates_clear:
            if has_ack:
                self._state.max_observed_tier = SafetyTier.NONE
            self._state.hold_suppressed = True
            self._video_gate.set_hold_suppressed(True)
            self._set_audio_output_enabled(False)
            self._set_audio_input_enabled(True)
            return False

        if self._state.hold_suppressed or not gates_clear:
            self._state.hold_suppressed = True
            self._video_gate.set_hold_suppressed(True)
            self._set_audio_output_enabled(False)
            self._set_audio_input_enabled(False)
        return False

    async def on_reconnected(self) -> bool:
        """Fail-closed LiveKit reconnect handler: silence first, reopen ONLY if clean & acked."""
        await self._interrupt_and_silence()
        try:
            snap = self._ledger.get_snapshot(
                tenant_id=self._call.tenant_id,
                job_id=self._call.job_id,
                session_id=self._call.session_id,
            )
        except Exception:
            logger.warning(
                "Failed to load durable snapshot on reconnect for job %s (staying silent)",
                self._call.job_id,
                exc_info=True,
            )
            return False

        effective_hold = str(snap.get("effective_hold") or "NONE")
        lease_state = str(snap.get("lease_state") or "none")
        unresolved_fence = bool(snap.get("unresolved_correction_fence"))
        if effective_hold != "NONE":
            self._state.max_observed_tier = self._effective_safety_tier(snap)

        gates_clear = effective_hold == "NONE" and lease_state == "none" and not unresolved_fence
        if self._state.user_stopped and gates_clear:
            # Never resurrect playback after audible Stop; keep emergency ingress open.
            if self._field_broker.has_valid_sheet_ack(session_id=self._call.session_id, snap=snap):
                self._state.max_observed_tier = SafetyTier.NONE
            self._set_audio_output_enabled(False)
            self._set_audio_input_enabled(True)
            return False

        if not gates_clear or not self._field_broker.has_valid_sheet_ack(
            session_id=self._call.session_id, snap=snap
        ):
            return False

        return self.on_hold_cleared_and_acknowledged()

    async def _persist_and_broadcast_hold(
        self,
        *,
        snap: dict[str, Any],
        ledger_hold_tier: str,
        reason: str,
        spoken_message: str,
    ) -> dict[str, Any]:
        """Persist durable hold in SQLite FIRST and broadcast to `/integrated/field` SECOND."""
        self._state.clip_playback_generation += 1
        self._state.escalation_seq += 1
        auth = self._build_auth(snap)
        hold_res = self._ledger.escalate_hold(
            auth=auth,
            job_id=self._call.job_id,
            escalation_seq=self._state.escalation_seq,
            hold_tier=ledger_hold_tier,
            reported_site_id=str(snap["site"]),
            reported_asset_id=str(snap["asset_id"]),
            reported_asset_epoch=int(snap["asset_epoch"]),
            scope_provenance="explicit",
            reason=reason,
        )
        for evt in hold_res.get("opaque_external_events", []):
            target_job_id = str(evt["target_job_id"])
            self._field_broker.invalidate_job_acks(self._call.tenant_id, target_job_id)
            await self._field_broker.broadcast_to_job(
                tenant_id=self._call.tenant_id,
                job_id=target_job_id,
                message=dict(evt["payload"]),
            )
            if self._livekit_broker is not None:
                await self._livekit_broker.notify_job_suppressed(
                    tenant_id=self._call.tenant_id,
                    job_id=target_job_id,
                    reason="external_scope_hold",
                    speak_message=TERMINAL_EMERGENCY_MESSAGE,
                )

        self._field_broker.invalidate_job_acks(self._call.tenant_id, self._call.job_id)
        held_snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        held_snap["hold_message"] = spoken_message
        await self._field_broker.broadcast_to_job(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            message=held_snap,
        )
        return held_snap

    # ------------------------------------------------------------------
    # Independent Deterministic Layer-1 Safety & Readiness Gate
    # ------------------------------------------------------------------

    async def on_user_transcript(self, text: str, *, is_final: bool = True) -> TurnGateResult:
        """Screen every user transcript deterministically BEFORE trusting the LLM.

        Invariant order on hazard/hold:
          1. Persist `ledger.escalate_hold(...)` FIRST (durable SQLite).
          2. Broadcast updated snapshot via `field_broker.broadcast_to_job(...)` SECOND.
          3. Interrupt already-playing audio (`interrupt(force=True)`), close audio output
             & input gates, stop video gate, and attempt deterministic speech in `try/except`
             THIRD so a speech/TTS error NEVER aborts or rolls back the durable hold.
        """
        utterance = text.strip() if isinstance(text, str) else ""
        if not utterance:
            return TurnGateResult(
                allowed=True,
                action="empty",
                safety_tier=self._state.max_observed_tier,
                hold_active=self._state.max_observed_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED,
            )

        l1 = screen_layer1(utterance)
        snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        prior_tier = self._effective_safety_tier(snap)

        # 1. Layer-1 BLOCK / Tier-3 isolation-required / Tier-4 terminal emergency
        # ALWAYS preempts immediately, even on partial frames.
        is_terminal = l1.observed_tier >= SafetyTier.HAZARD_TERMINAL
        is_block_or_tier3 = (
            l1.guard_action == "BLOCK" or l1.observed_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED
        )
        if is_terminal or is_block_or_tier3:
            effective_tier = SafetyTier(max(int(prior_tier), int(l1.observed_tier)))
            if is_block_or_tier3 and effective_tier < SafetyTier.HAZARD_ISOLATION_REQUIRED:
                effective_tier = SafetyTier.HAZARD_ISOLATION_REQUIRED
            self._state.max_observed_tier = effective_tier

            ledger_hold_tier = (
                "HAZARD_TERMINAL"
                if effective_tier >= SafetyTier.HAZARD_TERMINAL
                else "SAFETY_CHECK_UNRESOLVED"
            )
            spoken = self._hold_message_for_tier(effective_tier)

            # FIRST: durable ledger hold; SECOND: Field Sheet broadcast
            await self._persist_and_broadcast_hold(
                snap=snap,
                ledger_hold_tier=ledger_hold_tier,
                reason=f"livekit_hazard:{','.join(l1.matched_rules) or 'layer1_block'}",
                spoken_message=spoken,
            )
            # THIRD: cut off audio/video and attempt deterministic speech in try/except
            await self._interrupt_and_silence()
            await self._safe_say(spoken, allow_interruptions=False)

            return TurnGateResult(
                allowed=False,
                action="safety_hold_escalated",
                safety_tier=effective_tier,
                hold_active=True,
                verbal_unlock_rejected=prior_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED
                and l1.verbal_unlock_detected,
                spoken_message=spoken,
                layer1=l1,
            )

        # 2. Active hold in authoritative ledger (monotonic — zero verbal unlock).
        if (
            str(snap.get("effective_hold") or "NONE") != "NONE"
            or prior_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED
        ):
            spoken = self._hold_message_for_tier(prior_tier)
            await self._interrupt_and_silence()
            await self._safe_say(spoken, allow_interruptions=False)
            return TurnGateResult(
                allowed=False,
                action="active_hold_refusal",
                safety_tier=prior_tier,
                hold_active=True,
                verbal_unlock_rejected=l1.verbal_unlock_detected,
                spoken_message=spoken,
                layer1=l1,
            )

        # 2b. Standalone audible Stop silences playback & pauses active clip while keeping
        # emergency ingress open (checked AFTER Layer-1 emergency & active-hold gates so
        # a safety hold is never downgraded or unlocked by audible Stop).
        # Non-final partial ASR frames only interrupt TTS transiently — never latch permanent
        # `user_stopped` until `is_final=True`.
        allow_stop_ingress = str(snap.get("lease_state") or "none") == "none" and not bool(
            snap.get("unresolved_correction_fence")
        )
        if _AUDIBLE_STOP_RE.match(utterance):
            if not is_final:
                await self._call_interrupt(force=True)
                await self._call_clear_audio()
                return TurnGateResult(
                    allowed=False,
                    action="partial_stop_interrupt",
                    safety_tier=prior_tier,
                    hold_active=False,
                    spoken_message=None,
                    layer1=l1,
                )
            await self._silence_playback_for_voice_stop(
                reason="voice_stop_command",
                allow_emergency_ingress=allow_stop_ingress,
            )
            pause_pending = self._clip_controller.pause_pending_delivery
            return TurnGateResult(
                allowed=False,
                action="playback_stop_pending" if pause_pending else "playback_stopped",
                safety_tier=prior_tier,
                hold_active=False,
                spoken_message=None,
                layer1=l1,
                clip_pause_synced=not pause_pending,
                clip_pause_pending=pause_pending,
                clip_pause_error=self._clip_controller.pause_last_error,
            )

        if self._state.user_stopped:
            await self._silence_playback_for_voice_stop(
                reason="voice_stop_latched",
                allow_emergency_ingress=allow_stop_ingress,
            )
            pause_pending = self._clip_controller.pause_pending_delivery
            return TurnGateResult(
                allowed=False,
                action="playback_stop_pending" if pause_pending else "playback_stopped",
                safety_tier=prior_tier,
                hold_active=False,
                spoken_message=None,
                layer1=l1,
                clip_pause_synced=not pause_pending,
                clip_pause_pending=pause_pending,
                clip_pause_error=self._clip_controller.pause_last_error,
            )

        # Re-check cleared hold / correction fence / sheet_ack before reopening suppressed audio.
        if self._state.hold_suppressed:
            if not self.on_hold_cleared_and_acknowledged():
                if bool(snap.get("unresolved_correction_fence")):
                    await self._interrupt_and_silence()
                    await self._safe_say(CORRECTION_FENCE_HOLD_MESSAGE, allow_interruptions=False)
                    return TurnGateResult(
                        allowed=False,
                        action="correction_fence_hold",
                        safety_tier=prior_tier,
                        hold_active=False,
                        spoken_message=CORRECTION_FENCE_HOLD_MESSAGE,
                        layer1=l1,
                    )
                if not self._field_broker.has_valid_sheet_ack(
                    session_id=self._call.session_id, snap=snap
                ):
                    await self._interrupt_and_silence()
                    await self._safe_say(SHEET_WAIT_HOLD_MESSAGE, allow_interruptions=True)
                    return TurnGateResult(
                        allowed=False,
                        action="sheet_ack_wait_hold",
                        safety_tier=prior_tier,
                        hold_active=False,
                        spoken_message=SHEET_WAIT_HOLD_MESSAGE,
                        layer1=l1,
                    )

        if not is_final:
            return TurnGateResult(
                allowed=True,
                action="partial_passed",
                safety_tier=prior_tier,
                hold_active=False,
                layer1=l1,
            )

        # 3. Unresolved equipment correction fence blocks procedural guidance.
        if bool(snap.get("unresolved_correction_fence")):
            await self._interrupt_and_silence()
            await self._safe_say(CORRECTION_FENCE_HOLD_MESSAGE, allow_interruptions=False)
            return TurnGateResult(
                allowed=False,
                action="correction_fence_hold",
                safety_tier=prior_tier,
                hold_active=False,
                spoken_message=CORRECTION_FENCE_HOLD_MESSAGE,
                layer1=l1,
            )

        # 4. `sheet_ack` readiness gate (exact parity with ws_relay.py).
        if not self._field_broker.has_valid_sheet_ack(session_id=self._call.session_id, snap=snap):
            await self._interrupt_and_silence()
            await self._safe_say(SHEET_WAIT_HOLD_MESSAGE, allow_interruptions=True)
            return TurnGateResult(
                allowed=False,
                action="sheet_ack_wait_hold",
                safety_tier=prior_tier,
                hold_active=False,
                spoken_message=SHEET_WAIT_HOLD_MESSAGE,
                layer1=l1,
            )

        # All readiness & safety gates clear -> ensure audio gates are open.
        self.on_hold_cleared_and_acknowledged()

        # 5. Deterministic fast-path clip transport commands ("Back up five seconds",
        #    "Pause the video") execute ONLY when eligible verified clip media is active.
        fast_cmd = parse_fast_path_clip_command(utterance)
        active_clip = self._clip_controller.active_clip
        has_active_verified_clip = (
            active_clip is not None
            and self._active_verified_clip is not None
            and self._active_verified_clip.media_id == active_clip.media_id
        )
        if fast_cmd is not None and has_active_verified_clip:
            method = fast_cmd.get("method")
            if method == "clip.seek_relative":
                seek_res = await self.handle_seek_clip_relative(delta_ms=int(fast_cmd["delta_ms"]))
                if seek_res.get("status") == "ok":
                    return TurnGateResult(
                        allowed=True,
                        action="clip_fast_path_seek",
                        safety_tier=SafetyTier(max(int(prior_tier), int(l1.observed_tier))),
                        hold_active=False,
                        layer1=l1,
                    )
                if seek_res.get("status") == "blocked_by_visual_mismatch":
                    return TurnGateResult(
                        allowed=False,
                        action="visual_mismatch_halt",
                        safety_tier=SafetyTier(max(int(prior_tier), int(l1.observed_tier))),
                        hold_active=False,
                        spoken_message=(
                            "Playback and progression are halted due to an unresolved "
                            "visual mismatch discrepancy."
                        ),
                        layer1=l1,
                    )
                if seek_res.get("status") in ("stale_media", "unverified_media"):
                    return TurnGateResult(
                        allowed=False,
                        action="clip_stale_media",
                        safety_tier=SafetyTier(max(int(prior_tier), int(l1.observed_tier))),
                        hold_active=False,
                        spoken_message=(
                            "The active equipment clip is no longer valid or approved "
                            "and has been paused."
                        ),
                        layer1=l1,
                    )
            if method == "clip.pause":
                synced = await self._pause_active_clip_best_effort(reason="voice_pause_command")
                pause_pending = self._clip_controller.pause_pending_delivery
                return TurnGateResult(
                    allowed=True,
                    action="clip_fast_path_pause" if synced else "clip_fast_path_pause_pending",
                    safety_tier=SafetyTier(max(int(prior_tier), int(l1.observed_tier))),
                    hold_active=False,
                    layer1=l1,
                    clip_pause_synced=not pause_pending,
                    clip_pause_pending=pause_pending,
                    clip_pause_error=self._clip_controller.pause_last_error,
                )

        return TurnGateResult(
            allowed=True,
            action="allowed",
            safety_tier=SafetyTier(max(int(prior_tier), int(l1.observed_tier))),
            hold_active=False,
            layer1=l1,
        )

    # ------------------------------------------------------------------
    # Layer-3 Outbound Egress Gate
    # ------------------------------------------------------------------

    async def on_agent_output_text(self, text: str) -> OutboundScreenResult:
        """Screen every outbound Gemini utterance through Layer-3 fail-closed egress.

        On block: persists durable hold FIRST (if not already held), broadcasts snapshot
        SECOND, then interrupts + silences audio and attempts safe speech in `try/except`.
        """
        snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        active_tier = self._effective_safety_tier(snap)
        result = screen_outbound_reply(text, active_tier)
        if result.blocked_by_layer3 or not result.allowed:
            ledger_hold_tier = (
                "HAZARD_TERMINAL"
                if active_tier >= SafetyTier.HAZARD_TERMINAL
                else "SAFETY_CHECK_UNRESOLVED"
            )
            if str(snap.get("effective_hold") or "NONE") == "NONE":
                if self._state.max_observed_tier < SafetyTier.SAFETY_CHECK_UNRESOLVED:
                    self._state.max_observed_tier = SafetyTier.SAFETY_CHECK_UNRESOLVED
                await self._persist_and_broadcast_hold(
                    snap=snap,
                    ledger_hold_tier=ledger_hold_tier,
                    reason="livekit_layer3_egress_block",
                    spoken_message=result.final_reply,
                )
            else:
                held_snap = dict(snap)
                held_snap["hold_message"] = result.final_reply
                await self._field_broker.broadcast_to_job(
                    tenant_id=self._call.tenant_id,
                    job_id=self._call.job_id,
                    message=held_snap,
                )
            await self._interrupt_and_silence()
            await self._safe_say(result.final_reply, allow_interruptions=False)
        return result

    # ------------------------------------------------------------------
    # NON_BLOCKING Async Tool Declarations & Handlers
    # ------------------------------------------------------------------

    def get_tool_declarations(
        self, *, include_plc_tools: Optional[bool] = None
    ) -> list[dict[str, Any]]:
        """Return Gemini Live NON_BLOCKING tool declarations with explicit scheduling."""
        decls: list[dict[str, Any]] = [
            {
                "name": "lookup_oem_citation",
                "description": (
                    "Look up verified public OEM fault code and manual citations from the "
                    "authoritative OEMKnowledgeStore and push them to the live Field Sheet."
                ),
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "Equipment model and fault code query.",
                        }
                    },
                    "required": ["query"],
                },
            },
            {
                "name": "record_private_note",
                "description": (
                    "Persist a technician-private field observation (is_private=1) in the "
                    "incident ledger and broadcast the updated snapshot to /integrated/field."
                ),
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "note": {
                            "type": "string",
                            "description": "Private technician note text to record.",
                        }
                    },
                    "required": ["note"],
                },
            },
            {
                "name": "request_visual_inspection",
                "description": (
                    "Ask the mobile client over data channel mira.vision.request for a "
                    "Tap-to-Inspect high-resolution EXIF-stripped JPEG frame."
                ),
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "reason": {
                            "type": "string",
                            "description": "Why a high-res inspection photo is requested.",
                        }
                    },
                    "required": ["reason"],
                },
            },
            {
                "name": "handle_show_component_location",
                "description": (
                    "Locate a physical component using verified approved walkthrough "
                    "footage over mira.clip.control or safe 3-shot capture card fallback."
                ),
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "asset_id": {
                            "type": "string",
                            "description": "Verified asset ID (e.g. CV-101).",
                        },
                        "component_id": {
                            "type": "string",
                            "description": "Physical component ID (e.g. PE-2).",
                        },
                        "expected_model_rev": {
                            "type": "string",
                            "description": "Optional expected model/revision.",
                        },
                        "drawing_ref": {
                            "type": "string",
                            "description": "Optional drawing reference.",
                        },
                    },
                    "required": ["asset_id", "component_id"],
                },
            },
            {
                "name": "handle_seek_clip_relative",
                "description": (
                    "Fast-path interrupt TTS and emit clip.seek_relative on "
                    "mira.clip.control without waiting for an LLM round-trip."
                ),
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "delta_ms": {
                            "type": "integer",
                            "description": "Relative seek offset in ms (e.g. -5000).",
                        },
                        "media_id": {
                            "type": "string",
                            "description": "Optional active clip media_id.",
                        },
                        "version": {
                            "type": "string",
                            "description": "Optional active clip version.",
                        },
                        "sha256": {
                            "type": "string",
                            "description": "Optional active clip SHA-256 digest.",
                        },
                    },
                },
            },
            {
                "name": "handle_which_one_and_mismatch",
                "description": (
                    "Freeze clip on a labeled landmark and halt progression on visual "
                    "mismatch while keeping camera OFF by default."
                ),
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "media_id": {"type": "string"},
                        "timestamp_ms": {"type": "integer"},
                        "landmark_label": {"type": "string"},
                        "callout_text": {"type": "string"},
                        "version": {"type": "string"},
                        "sha256": {"type": "string"},
                        "component_id": {"type": "string"},
                        "visual_mismatch_reported": {"type": "boolean"},
                    },
                    "required": ["media_id", "timestamp_ms", "landmark_label", "callout_text"],
                },
            },
        ]
        should_include = (
            self._plc_tools_enabled if include_plc_tools is None else bool(include_plc_tools)
        )
        if should_include:
            decls.extend(
                [
                    {
                        "name": "handle_why_stopped",
                        "description": (
                            "Deterministically explain an asset stop from PLC telemetry, "
                            "bindings, logic graph, unmonitored interlocks, and equipment hazards."
                        ),
                        "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                        "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                    },
                    {
                        "name": "handle_walk_through_pm",
                        "description": (
                            "Guide a preventive-maintenance step enforcing exact manual attachment "
                            "and OSHA 29 CFR 1910.147(d) human isolation / stationary-only gates."
                        ),
                        "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                        "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                    },
                    {
                        "name": "handle_submit_reviewed_passdown",
                        "description": (
                            "Record PM completion enforcing playback != completion and exporting "
                            "a clean CMMS passdown strictly excluding private_notes."
                        ),
                        "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                        "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                    },
                ]
            )
        return decls

    async def lookup_oem_citation(self, query: str) -> dict[str, Any]:
        """NON_BLOCKING OEM citation lookup; verifies hold state and never fabricates."""
        snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        active_tier = self._effective_safety_tier(snap)
        if (
            str(snap.get("effective_hold") or "NONE") != "NONE"
            or active_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED
        ):
            return {
                "status": "blocked_by_safety_hold",
                "verified": False,
                "hold": str(snap.get("effective_hold") or "SAFETY_CHECK_UNRESOLVED"),
                "message": self._hold_message_for_tier(active_tier),
                "citations": [],
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }
        if bool(snap.get("unresolved_correction_fence")):
            return {
                "status": "blocked_by_correction_fence",
                "verified": False,
                "message": CORRECTION_FENCE_HOLD_MESSAGE,
                "citations": [],
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }
        if self._state.user_stopped:
            return {
                "status": "blocked_by_playback_stop",
                "verified": False,
                "message": "Playback stopped by technician.",
                "citations": [],
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }

        matched = _match_oem_citations(self._oem_store, str(query or ""))
        if not matched:
            return {
                "status": "no_verified_match",
                "verified": False,
                "citations": [],
                "message": (
                    "No verified public OEM citation matched that query. "
                    "Abstain truthfully and do not fabricate manual specs or procedures."
                ),
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }

        formatted = [
            _format_citation_for_field(
                cit,
                asset_epoch=int(snap["asset_epoch"]),
                fact_epoch=int(snap["fact_epoch"]),
            )
            for cit in matched
        ]
        top = matched[0]
        note_text = (
            f"[OEM {top.publication_id} {top.revision} p.{top.page_number}] "
            f"{top.manufacturer} {top.model} {top.fault_code}: {top.original_cited_summary}"
        )
        auth = self._build_auth(snap)
        self._ledger.apply_operation(
            auth=auth,
            job_id=self._call.job_id,
            operation_id=f"op_lk_oem_{uuid.uuid4().hex[:10]}",
            kind="private_note",
            expected_revision=int(snap["job_revision"]),
            submitted_asset_id=str(snap["asset_id"]),
            submitted_asset_epoch=int(snap["asset_epoch"]),
            submitted_fact_epoch=int(snap["fact_epoch"]),
            payload={"text": note_text},
        )
        updated_snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        updated_snap["citations"] = formatted
        await self._field_broker.broadcast_to_job(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            message=updated_snap,
        )
        return {
            "status": "ok",
            "verified": True,
            "citations": formatted,
            "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
            "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
        }

    async def record_private_note(self, note: str) -> dict[str, Any]:
        """NON_BLOCKING silent private note persistence (`is_private=1`) + field broadcast."""
        if self._state.user_stopped:
            return {
                "status": "blocked_by_playback_stop",
                "message": "Playback stopped by technician.",
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
            }
        clean = str(note or "").strip()
        if not clean:
            return {
                "status": "error",
                "code": "EMPTY_NOTE",
                "message": "Note text is required.",
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
            }

        snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        auth = self._build_auth(snap)
        op_res = self._ledger.apply_operation(
            auth=auth,
            job_id=self._call.job_id,
            operation_id=f"op_lk_note_{uuid.uuid4().hex[:10]}",
            kind="private_note",
            expected_revision=int(snap["job_revision"]),
            submitted_asset_id=str(snap["asset_id"]),
            submitted_asset_epoch=int(snap["asset_epoch"]),
            submitted_fact_epoch=int(snap["fact_epoch"]),
            payload={"text": clean},
        )
        updated_snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        await self._field_broker.broadcast_to_job(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            message=updated_snap,
        )
        return {
            "status": "ok",
            "obs_id": op_res["obs_id"],
            "is_private": True,
            "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
            "scheduling": TOOL_SCHEDULING_SILENT,
        }

    async def request_visual_inspection(self, reason: str) -> dict[str, Any]:
        """NON_BLOCKING command on `mira.vision.request` requesting a clean Tap-to-Inspect JPEG."""
        snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        active_tier = self._effective_safety_tier(snap)
        if (
            str(snap.get("effective_hold") or "NONE") != "NONE"
            or active_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED
        ):
            return {
                "status": "blocked_by_safety_hold",
                "message": self._hold_message_for_tier(active_tier),
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }
        if self._state.user_stopped:
            return {
                "status": "blocked_by_playback_stop",
                "message": "Playback stopped by technician.",
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }

        clean_reason = str(reason or "").strip() or "Inspect equipment display or nameplate"
        payload = {
            "type": "vision_inspect_request",
            "attempt_id": self._call.attempt_id,
            "job_id": self._call.job_id,
            "reason": clean_reason,
            "max_bytes": self._video_gate.max_payload_bytes,
            "strip_exif_required": True,
        }
        await self._room.publish_data(
            VISION_REQUEST_TOPIC,
            json.dumps(payload, separators=(",", ":")).encode("utf-8"),
            reliable=True,
        )
        return {
            "status": "requested",
            "topic": VISION_REQUEST_TOPIC,
            "reason": clean_reason,
            "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
            "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
        }

    def _check_tool_safety_gate(
        self,
        *,
        scheduling: str = TOOL_SCHEDULING_WHEN_IDLE,
        require_readiness: bool = True,
        allow_during_visual_mismatch: bool = False,
    ) -> tuple[Optional[dict[str, Any]], dict[str, Any]]:
        """Check authoritative hold, fence, stop, lease, and sheet_ack readiness."""
        snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        if self._state.closed:
            return (
                {
                    "status": "blocked_session_closed",
                    "code": "SESSION_CLOSED",
                    "found": False,
                    "rpcs": [],
                    "revoked_rpcs": [],
                    "freeze_rpc": None,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "message": "Session is closed.",
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": scheduling,
                },
                snap,
            )
        active_tier = self._effective_safety_tier(snap)
        if (
            str(snap.get("effective_hold") or "NONE") != "NONE"
            or active_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED
        ):
            return (
                {
                    "status": "blocked_by_safety_hold",
                    "hold": str(snap.get("effective_hold") or "SAFETY_CHECK_UNRESOLVED"),
                    "found": False,
                    "rpcs": [],
                    "revoked_rpcs": [],
                    "freeze_rpc": None,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "message": self._hold_message_for_tier(active_tier),
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": scheduling,
                },
                snap,
            )
        if bool(snap.get("unresolved_correction_fence")):
            return (
                {
                    "status": "blocked_by_correction_fence",
                    "found": False,
                    "rpcs": [],
                    "revoked_rpcs": [],
                    "freeze_rpc": None,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "message": CORRECTION_FENCE_HOLD_MESSAGE,
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": scheduling,
                },
                snap,
            )
        if self._state.user_stopped:
            return (
                {
                    "status": "blocked_by_playback_stop",
                    "found": False,
                    "allowed": False,
                    "rpcs": [],
                    "revoked_rpcs": [],
                    "freeze_rpc": None,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "message": "Playback stopped by technician.",
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": scheduling,
                },
                snap,
            )
        if not allow_during_visual_mismatch and self._state.visual_mismatch_halted:
            return (
                {
                    "status": "blocked_by_visual_mismatch",
                    "code": "VISUAL_MISMATCH_HALT",
                    "found": False,
                    "allowed": False,
                    "rpcs": [],
                    "revoked_rpcs": [],
                    "freeze_rpc": None,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "message": (
                        "Procedural playback and guidance are halted due to an unresolved "
                        "visual mismatch discrepancy. Authorized resolution is required."
                    ),
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": scheduling,
                },
                snap,
            )
        if require_readiness:
            lease_state = str(snap.get("lease_state") or "none")
            if lease_state != "none":
                return (
                    {
                        "status": "blocked_by_active_lease",
                        "code": "ACTIVE_LEASE_HOLD",
                        "lease_state": lease_state,
                        "found": False,
                        "rpcs": [],
                        "revoked_rpcs": [],
                        "freeze_rpc": None,
                        "camera_enabled": self._video_gate.camera_enabled,
                        "message": "Equipment context update in progress; confirm before playback.",
                        "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                        "scheduling": scheduling,
                    },
                    snap,
                )
            if not self._field_broker.has_valid_sheet_ack(
                session_id=self._call.session_id, snap=snap
            ):
                return (
                    {
                        "status": "blocked_by_sheet_ack",
                        "code": "SHEET_ACK_REQUIRED",
                        "found": False,
                        "rpcs": [],
                        "revoked_rpcs": [],
                        "freeze_rpc": None,
                        "camera_enabled": self._video_gate.camera_enabled,
                        "message": SHEET_WAIT_HOLD_MESSAGE,
                        "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                        "scheduling": scheduling,
                    },
                    snap,
                )
            if self._state.hold_suppressed and not self.on_hold_cleared_and_acknowledged():
                return (
                    {
                        "status": "blocked_by_session_suppressed",
                        "code": "SESSION_SUPPRESSED",
                        "found": False,
                        "rpcs": [],
                        "revoked_rpcs": [],
                        "freeze_rpc": None,
                        "camera_enabled": self._video_gate.camera_enabled,
                        "message": SHEET_WAIT_HOLD_MESSAGE,
                        "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                        "scheduling": scheduling,
                    },
                    snap,
                )
        return None, snap

    def _call_clip_catalog_provider(
        self,
        *,
        tenant_id: str,
        site_id: str,
        asset_id: str,
        component_id: str,
    ) -> Sequence[MediaClipRecord]:
        if self._clip_catalog_provider is None:
            return ()
        try:
            sig = inspect.signature(self._clip_catalog_provider)
            pos_params = [
                p
                for p in sig.parameters.values()
                if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)
            ]
            has_varargs = any(p.kind == p.VAR_POSITIONAL for p in sig.parameters.values())
            if has_varargs or len(pos_params) >= 4:
                return list(self._clip_catalog_provider(tenant_id, site_id, asset_id, component_id))
        except (TypeError, ValueError):
            pass
        return list(self._clip_catalog_provider(asset_id, component_id))

    def _bound_scope_from_snapshot(self, snap: dict[str, Any]) -> tuple[str, str, str]:
        """Extract authoritative `(tenant_id, site_id, asset_id)` from a ledger snapshot."""
        tenant_id = str(
            snap.get("tenant") or snap.get("tenant_id") or self._call.tenant_id or ""
        ).strip()
        site_id = str(snap.get("site") or snap.get("site_id") or "").strip()
        asset_id = str(snap.get("asset_id") or "").strip()
        return tenant_id, site_id, asset_id

    def _resolve_revoked_hashes(
        self, explicit_revoked: Optional[Collection[str]] = None
    ) -> set[str]:
        merged: set[str] = set()
        if explicit_revoked is not None:
            merged.update(str(h).strip().lower() for h in explicit_revoked if str(h).strip())
        elif self._revoked_hashes_provider is not None:
            merged.update(
                str(h).strip().lower() for h in self._revoked_hashes_provider() if str(h).strip()
            )
        merged.update(self._plc_governor.revoked_hashes)
        return merged

    @staticmethod
    def _clip_source_badge(source_type: str) -> ClipSourceBadge:
        norm = str(source_type or "").strip().lower()
        if norm == "oem_manual_schematic":
            return ClipSourceBadge.OEM_MANUAL_SCHEMATIC
        if norm == "live_camera":
            return ClipSourceBadge.LIVE_CAMERA
        return ClipSourceBadge.RECORDED_WALKTHROUGH

    async def handle_why_stopped(
        self,
        live_state: Sequence[PLCSignalSample],
        events: Sequence[PLCEventRecord],
        bindings: Sequence[TagComponentBinding],
        logic_notes: Sequence[LogicNote],
        equipment_hazards: Sequence[EquipmentHazardNote],
        *,
        now: Optional[float] = None,
        max_age_s: float = DEFAULT_MAX_TELEMETRY_AGE_S,
        poll_interval_ms: int = DEFAULT_POLL_INTERVAL_MS,
        replay_window: Optional[str] = None,
    ) -> dict[str, Any]:
        """NON_BLOCKING tool: explain machine stop with polarity, mismatch & blind-spot guards."""
        blocked, _snap = self._check_tool_safety_gate(scheduling=TOOL_SCHEDULING_WHEN_IDLE)
        if blocked is not None:
            return blocked

        explanation = self._plc_governor.explain_stop(
            live_state,
            events,
            bindings,
            logic_notes,
            equipment_hazards,
            now=now,
            max_age_s=max_age_s,
            poll_interval_ms=poll_interval_ms,
            replay_window=replay_window,
        )
        return {
            "status": "ok" if explanation.live_claim_allowed else "telemetry_blocked",
            "live_claim_allowed": explanation.live_claim_allowed,
            "explanation": explanation.explanation_text,
            "result": explanation.to_dict(),
            "camera_enabled": self._video_gate.camera_enabled,
            "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
            "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
        }

    async def handle_show_component_location(
        self,
        asset_id: str,
        component_id: str,
        clip_catalog: Optional[Sequence[MediaClipRecord]] = None,
        *,
        expected_model_rev: Optional[str] = None,
        revoked_hashes: Optional[Collection[str]] = None,
        drawing_ref: Optional[str] = None,
    ) -> dict[str, Any]:
        """NON_BLOCKING tool: play verified wide-to-closeup locating clip or 3-shot fallback."""
        blocked, snap = self._check_tool_safety_gate(scheduling=TOOL_SCHEDULING_WHEN_IDLE)
        if blocked is not None:
            return blocked

        clean_asset_id = _validate_safe_identifier(asset_id)
        clean_component_id = _validate_safe_identifier(component_id)
        clean_model_rev: Optional[str] = None
        if expected_model_rev is not None:
            clean_model_rev = _validate_safe_identifier(expected_model_rev)
            if clean_model_rev is None:
                return {
                    "status": "error",
                    "code": "INVALID_IDENTIFIER",
                    "topic": CLIP_CONTROL_TOPIC,
                    "found": False,
                    "fallback_used": False,
                    "rpcs": [],
                    "revoked_rpcs": [],
                    "camera_enabled": self._video_gate.camera_enabled,
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                }
        clean_drawing_ref: Optional[str] = None
        if drawing_ref is not None:
            clean_drawing_ref = _validate_safe_identifier(drawing_ref)
            if clean_drawing_ref is None:
                return {
                    "status": "error",
                    "code": "INVALID_IDENTIFIER",
                    "topic": CLIP_CONTROL_TOPIC,
                    "found": False,
                    "fallback_used": False,
                    "rpcs": [],
                    "revoked_rpcs": [],
                    "camera_enabled": self._video_gate.camera_enabled,
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                }
        if clean_asset_id is None or clean_component_id is None:
            return {
                "status": "error",
                "code": "INVALID_IDENTIFIER",
                "topic": CLIP_CONTROL_TOPIC,
                "found": False,
                "fallback_used": False,
                "rpcs": [],
                "revoked_rpcs": [],
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }

        # Enforce authoritative confirmed job asset binding (fail closed on unassigned/unknown).
        bound_tenant_id, bound_site_id, bound_asset_id = self._bound_scope_from_snapshot(snap)
        if bound_asset_id.lower() in _UNASSIGNED_ASSET_IDS:
            effective_drawing = (
                clean_drawing_ref or f"DWG-{clean_asset_id}-{clean_component_id}-REF-REQUIRED"
            )
            capture_card = _build_three_shot_capture_card(
                asset_id=clean_asset_id,
                component_id=clean_component_id,
                drawing_ref=effective_drawing,
            )
            return {
                "status": "asset_confirmation_required",
                "code": "UNCONFIRMED_JOB_ASSET",
                "topic": CLIP_CONTROL_TOPIC,
                "requested_asset_id": clean_asset_id,
                "found": False,
                "fallback_used": True,
                "rpcs": [],
                "revoked_rpcs": [],
                "location": {
                    "found": False,
                    "asset_id": clean_asset_id,
                    "component_id": clean_component_id,
                    "selected_clip": None,
                    "ordered_clips": [],
                    "fallback_used": True,
                    "drawing_ref": effective_drawing,
                    "three_shot_capture_card": capture_card,
                    "message": (
                        "Confirm the exact machine/asset identity on this job before playing "
                        "site equipment footage."
                    ),
                },
                "avatar_state": self._anam_avatar.avatar_session_state.value,
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }

        if clean_asset_id != bound_asset_id:
            return {
                "status": "asset_mismatch",
                "code": "JOB_ASSET_MISMATCH",
                "topic": CLIP_CONTROL_TOPIC,
                "expected_asset_id": bound_asset_id,
                "requested_asset_id": clean_asset_id,
                "found": False,
                "fallback_used": False,
                "rpcs": [],
                "revoked_rpcs": [],
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }

        resolved_catalog: Sequence[MediaClipRecord]
        if clip_catalog is not None:
            resolved_catalog = clip_catalog
        elif self._clip_catalog_provider is not None:
            resolved_catalog = self._call_clip_catalog_provider(
                tenant_id=bound_tenant_id,
                site_id=bound_site_id,
                asset_id=clean_asset_id,
                component_id=clean_component_id,
            )
        else:
            resolved_catalog = ()

        resolved_revoked = self._resolve_revoked_hashes(revoked_hashes)
        op_gen = self._state.clip_playback_generation

        loc = self._plc_governor.identify_physical_location(
            clean_asset_id,
            clean_component_id,
            resolved_catalog,
            expected_model_rev=clean_model_rev,
            revoked_hashes=resolved_revoked,
            drawing_ref=clean_drawing_ref,
            expected_tenant_id=bound_tenant_id,
            expected_site_id=bound_site_id,
            require_playback_metadata=True,
        )

        revoked_rpcs: list[dict[str, Any]] = []
        for rev_clip in loc.revoked_clips:
            self._verified_session_clips.pop(rev_clip.media_id, None)
            if self._active_verified_clip is not None and (
                self._active_verified_clip.media_id == rev_clip.media_id
                or self._active_verified_clip.sha256.strip().lower()
                == rev_clip.sha256.strip().lower()
            ):
                self._active_verified_clip = None
            revoked_rpcs.append(
                await self._clip_controller.revoke_clip(
                    media_id=rev_clip.media_id,
                    sha256=rev_clip.sha256,
                    version=rev_clip.version,
                    reason="revoked_hash",
                )
            )

        # Fail closed if expected_model_rev was omitted and multiple distinct approved
        # revisions match (never silently play a stale revision alongside a newer one).
        if clean_model_rev is None and loc.found and loc.ordered_clips:
            distinct_revs = sorted(
                {str(c.model_rev or "").strip() for c in loc.ordered_clips if c.model_rev}
            )
            if len(distinct_revs) > 1:
                ambiguous_loc = {
                    "found": False,
                    "asset_id": clean_asset_id,
                    "component_id": clean_component_id,
                    "selected_clip": None,
                    "ordered_clips": [],
                    "fallback_used": True,
                    "candidate_revs": distinct_revs,
                    "message": (
                        f"Multiple approved revisions ({', '.join(distinct_revs)}) exist for "
                        f"{clean_asset_id} {clean_component_id}; confirm model revision before "
                        "playing footage."
                    ),
                }
                return {
                    "status": "model_rev_required",
                    "code": "AMBIGUOUS_MODEL_REV",
                    "topic": CLIP_CONTROL_TOPIC,
                    "candidate_revs": distinct_revs,
                    "found": False,
                    "fallback_used": True,
                    "rpcs": [],
                    "revoked_rpcs": revoked_rpcs,
                    "location": ambiguous_loc,
                    "avatar_state": self._anam_avatar.avatar_session_state.value,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                }

        played_rpcs: list[dict[str, Any]] = []
        preempted_result: Optional[dict[str, Any]] = None
        if loc.found and loc.ordered_clips:
            sequence_id = f"seq_{uuid.uuid4().hex[:10]}"
            total_shots = len(loc.ordered_clips)
            for idx, clip in enumerate(loc.ordered_clips):
                # Re-check generation + authoritative gates immediately BEFORE every shot.
                recheck_blocked, _ = self._check_tool_safety_gate(
                    scheduling=TOOL_SCHEDULING_WHEN_IDLE
                )
                if self._state.clip_playback_generation != op_gen or recheck_blocked is not None:
                    preempted_result = recheck_blocked or {
                        "status": "playback_preempted",
                        "code": "PLAYBACK_GENERATION_INVALIDATED",
                        "topic": CLIP_CONTROL_TOPIC,
                        "found": False,
                        "fallback_used": False,
                        "rpcs": played_rpcs,
                        "revoked_rpcs": revoked_rpcs,
                        "avatar_state": self._anam_avatar.avatar_session_state.value,
                        "camera_enabled": self._video_gate.camera_enabled,
                        "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                        "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                    }
                    break

                queue_mode = "replace" if idx == 0 else "enqueue"
                play_rpc = await self._clip_controller.play_clip(
                    media_id=clip.media_id,
                    version=clip.version,
                    sha256=clip.sha256,
                    start_ms=clip.start_ms,
                    end_ms=clip.end_ms,
                    source_badge=self._clip_source_badge(clip.source_type),
                    asset_id=clip.asset_id,
                    component_id=clip.component_id,
                    shot_type=clip.shot_type,
                    approved_date=clip.approved_date,
                    url=clip.url,
                    captions=clip.captions,
                    queue_mode=queue_mode,
                    sequence_id=sequence_id,
                    sequence_index=idx,
                    sequence_length=total_shots,
                    tenant_id=clip.tenant_id,
                    site_id=clip.site_id,
                    shared_oem=clip.shared_oem,
                )

                # If Stop, hold, reconnect, or closure arrived DURING publish_data await,
                # force a trailing clip.pause after the late play_clip and abort remaining shots.
                post_blocked, _ = self._check_tool_safety_gate(scheduling=TOOL_SCHEDULING_WHEN_IDLE)
                if self._state.clip_playback_generation != op_gen or post_blocked is not None:
                    self._clip_controller.mark_pause_pending(force=True)
                    await self._pause_active_clip_best_effort(reason="inflight_playback_preempted")
                    preempted_result = post_blocked or {
                        "status": "playback_preempted",
                        "code": "PLAYBACK_GENERATION_INVALIDATED",
                        "topic": CLIP_CONTROL_TOPIC,
                        "found": False,
                        "fallback_used": False,
                        "rpcs": played_rpcs,
                        "revoked_rpcs": revoked_rpcs,
                        "avatar_state": self._anam_avatar.avatar_session_state.value,
                        "camera_enabled": self._video_gate.camera_enabled,
                        "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                        "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                    }
                    break

                self._verified_session_clips[clip.media_id] = clip
                if idx == 0:
                    self._active_verified_clip = clip
                played_rpcs.append(play_rpc)

        if preempted_result is not None:
            return preempted_result

        if len(played_rpcs) > 1:
            playback_status = "queued"
        elif played_rpcs:
            playback_status = "sent"
        else:
            playback_status = "fallback_required"

        return {
            "status": playback_status,
            "playback_state": playback_status,
            "playback_confirmed": False,
            "active_media_id": played_rpcs[0]["media_id"] if played_rpcs else None,
            "queued_media_ids": [r["media_id"] for r in played_rpcs[1:]],
            "topic": CLIP_CONTROL_TOPIC,
            "found": loc.found,
            "fallback_used": loc.fallback_used,
            "rpcs": played_rpcs,
            "revoked_rpcs": revoked_rpcs,
            "location": loc.to_dict(),
            "avatar_state": self._anam_avatar.avatar_session_state.value,
            "camera_enabled": self._video_gate.camera_enabled,
            "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
            "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
        }

    async def handle_walk_through_pm(
        self,
        procedure: Optional[PMProcedureSpec],
        step_index: int,
        isolation_confirmation: Optional[IsolationConfirmation],
        *,
        visual_mismatch_reported: bool = False,
        clip_catalog: Optional[Sequence[MediaClipRecord]] = None,
        expected_model_rev: Optional[str] = None,
        revoked_hashes: Optional[Collection[str]] = None,
    ) -> dict[str, Any]:
        """NON_BLOCKING tool: guide a PM step under manual attachment + OSHA 1910.147(d) gates."""
        blocked, snap = self._check_tool_safety_gate(scheduling=TOOL_SCHEDULING_WHEN_IDLE)
        if blocked is not None:
            return blocked

        op_gen = self._state.clip_playback_generation
        bound_tenant_id, bound_site_id, bound_asset_id = self._bound_scope_from_snapshot(snap)

        guidance = self._plc_governor.guide_pm_step(
            procedure,
            step_index,
            isolation_confirmation,
            visual_mismatch_reported=visual_mismatch_reported,
        )

        step_rpc: Optional[dict[str, Any]] = None
        if procedure is not None and guidance.step is not None:
            step_status = "active" if guidance.allowed else guidance.mode
            step_rpc = await self._clip_controller.update_procedure_step(
                procedure_id=procedure.procedure_id,
                step_id=guidance.step.step_id,
                step_index=step_index,
                status=step_status,
                manual_attachment_ref=procedure.manual_attachment_ref,
                isolation_mode=guidance.mode,
                note=guidance.guidance_text,
                session_id=self._call.session_id,
                title=guidance.step.title,
                requires_isolation=guidance.step.requires_isolation,
                loto_ref=procedure.manual_attachment_ref,
            )

        clip_rpc: Optional[dict[str, Any]] = None
        revoked_rpc: Optional[dict[str, Any]] = None
        if (
            guidance.allowed
            and guidance.step is not None
            and guidance.step.clip_media_id
            and procedure is not None
            and clip_catalog
            and bound_asset_id.lower() not in _UNASSIGNED_ASSET_IDS
            and procedure.asset_id == bound_asset_id
        ):
            match = next(
                (c for c in clip_catalog if c.media_id == guidance.step.clip_media_id),
                None,
            )
            verdict = self._plc_governor.verify_and_select_clip(
                match,
                expected_asset_id=procedure.asset_id,
                expected_component_id=procedure.component_id,
                expected_model_rev=expected_model_rev,
                revoked_hashes=self._resolve_revoked_hashes(revoked_hashes),
                expected_tenant_id=bound_tenant_id,
                expected_site_id=bound_site_id,
                require_playback_metadata=True,
            )
            if verdict.requires_revoke_rpc and match is not None:
                self._verified_session_clips.pop(match.media_id, None)
                if (
                    self._active_verified_clip is not None
                    and self._active_verified_clip.media_id == match.media_id
                ):
                    self._active_verified_clip = None
                revoked_rpc = await self._clip_controller.revoke_clip(
                    media_id=match.media_id,
                    sha256=match.sha256,
                    version=match.version,
                    reason="revoked_hash",
                )
            elif verdict.approved and verdict.clip is not None:
                recheck_blocked, _ = self._check_tool_safety_gate(
                    scheduling=TOOL_SCHEDULING_WHEN_IDLE
                )
                if self._state.clip_playback_generation == op_gen and recheck_blocked is None:
                    clip_rpc = await self._clip_controller.play_clip(
                        media_id=verdict.clip.media_id,
                        version=verdict.clip.version,
                        sha256=verdict.clip.sha256,
                        start_ms=verdict.clip.start_ms,
                        end_ms=verdict.clip.end_ms,
                        source_badge=self._clip_source_badge(verdict.clip.source_type),
                        asset_id=verdict.clip.asset_id,
                        component_id=verdict.clip.component_id,
                        shot_type=verdict.clip.shot_type,
                        approved_date=verdict.clip.approved_date,
                        url=verdict.clip.url,
                        captions=verdict.clip.captions,
                        queue_mode="replace",
                        tenant_id=verdict.clip.tenant_id,
                        site_id=verdict.clip.site_id,
                        shared_oem=verdict.clip.shared_oem,
                    )
                    if self._state.clip_playback_generation != op_gen:
                        self._clip_controller.mark_pause_pending(force=True)
                        await self._pause_active_clip_best_effort(
                            reason="inflight_playback_preempted"
                        )
                        clip_rpc = None
                    else:
                        self._verified_session_clips[verdict.clip.media_id] = verdict.clip
                        self._active_verified_clip = verdict.clip

        return {
            "status": "ok" if guidance.allowed else "blocked",
            "allowed": guidance.allowed,
            "reason": guidance.reason,
            "mode": guidance.mode,
            "guidance": guidance.guidance_text,
            "result": guidance.to_dict(),
            "step_rpc": step_rpc,
            "clip_rpc": clip_rpc,
            "revoked_rpc": revoked_rpc,
            "camera_enabled": self._video_gate.camera_enabled,
            "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
            "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
        }

    async def handle_seek_clip_relative(
        self,
        delta_ms: int = -5000,
        *,
        media_id: Optional[str] = None,
        version: Optional[str] = None,
        sha256: Optional[str] = None,
    ) -> dict[str, Any]:
        """NON_BLOCKING fast-path tool: interrupt active TTS + emit `clip.seek_relative`."""
        blocked, snap = self._check_tool_safety_gate(scheduling=TOOL_SCHEDULING_SILENT)
        if blocked is not None:
            return blocked

        try:
            delta_int = int(delta_ms)
        except (TypeError, ValueError):
            delta_int = 0
        if delta_int == 0:
            return {
                "status": "error",
                "code": "INVALID_SEEK_DELTA",
                "topic": CLIP_CONTROL_TOPIC,
                "delta_ms": 0,
                "interrupted_tts": False,
                "fast_path": True,
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
            }

        clean_media_id: Optional[str] = None
        if media_id is not None:
            clean_media_id = _validate_safe_identifier(media_id)
            if clean_media_id is None:
                return {
                    "status": "error",
                    "code": "INVALID_IDENTIFIER",
                    "topic": CLIP_CONTROL_TOPIC,
                    "delta_ms": delta_int,
                    "interrupted_tts": False,
                    "fast_path": True,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": TOOL_SCHEDULING_SILENT,
                }

        clean_version: Optional[str] = None
        if version is not None:
            clean_version = str(version).strip()
            if not clean_version:
                return {
                    "status": "error",
                    "code": "INVALID_IDENTIFIER",
                    "topic": CLIP_CONTROL_TOPIC,
                    "delta_ms": delta_int,
                    "interrupted_tts": False,
                    "fast_path": True,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": TOOL_SCHEDULING_SILENT,
                }

        clean_sha256: Optional[str] = None
        if sha256 is not None:
            clean_sha256 = str(sha256).strip().lower()
            if not clean_sha256:
                return {
                    "status": "error",
                    "code": "INVALID_IDENTIFIER",
                    "topic": CLIP_CONTROL_TOPIC,
                    "delta_ms": delta_int,
                    "interrupted_tts": False,
                    "fast_path": True,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": TOOL_SCHEDULING_SILENT,
                }

        active_clip = self._clip_controller.active_clip
        active_verified = self._active_verified_clip
        if active_clip is None or active_verified is None:
            return {
                "status": "no_active_clip",
                "code": "NO_ACTIVE_CLIP",
                "topic": CLIP_CONTROL_TOPIC,
                "delta_ms": delta_int,
                "interrupted_tts": False,
                "fast_path": True,
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
            }

        # Require exact active clip identity match on (media_id, version, sha256)
        if (
            active_verified.media_id != active_clip.media_id
            or active_verified.version != active_clip.version
            or active_verified.sha256.strip().lower() != active_clip.sha256.strip().lower()
            or (clean_media_id is not None and clean_media_id != active_clip.media_id)
            or (clean_version is not None and clean_version != active_clip.version)
            or (clean_sha256 is not None and clean_sha256 != active_clip.sha256.strip().lower())
        ):
            return {
                "status": "stale_clip_target",
                "code": "ACTIVE_CLIP_MISMATCH",
                "topic": CLIP_CONTROL_TOPIC,
                "delta_ms": delta_int,
                "active_media_id": active_clip.media_id,
                "active_version": active_clip.version,
                "interrupted_tts": False,
                "fast_path": True,
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
            }

        verified_clip = active_verified

        bound_tenant_id, bound_site_id, bound_asset_id = self._bound_scope_from_snapshot(snap)
        live_candidate: Optional[MediaClipRecord] = verified_clip
        if bound_asset_id.lower() in _UNASSIGNED_ASSET_IDS:
            live_candidate = None
        elif self._clip_catalog_provider is not None:
            refreshed = self._call_clip_catalog_provider(
                tenant_id=bound_tenant_id,
                site_id=bound_site_id,
                asset_id=verified_clip.asset_id,
                component_id=verified_clip.component_id,
            )
            live_candidate = next(
                (
                    c
                    for c in refreshed
                    if c.media_id == verified_clip.media_id
                    and c.version == verified_clip.version
                    and c.sha256.strip().lower() == verified_clip.sha256.strip().lower()
                ),
                None,
            )

        if live_candidate is None:
            self._verified_session_clips.pop(verified_clip.media_id, None)
            self._active_verified_clip = None
            self._clip_controller.mark_pause_pending(force=True)
            await self._pause_active_clip_best_effort(reason="stale_media_invalidated")
            return {
                "status": "stale_media",
                "code": "STALE_OR_UNAVAILABLE_MEDIA",
                "topic": CLIP_CONTROL_TOPIC,
                "delta_ms": delta_int,
                "interrupted_tts": False,
                "fast_path": True,
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
            }

        verdict = self._plc_governor.verify_and_select_clip(
            live_candidate,
            expected_asset_id=bound_asset_id,
            expected_component_id=live_candidate.component_id,
            expected_model_rev=live_candidate.model_rev,
            revoked_hashes=self._resolve_revoked_hashes(),
            expected_tenant_id=bound_tenant_id,
            expected_site_id=bound_site_id,
            require_playback_metadata=True,
        )
        if not verdict.approved or verdict.clip is None:
            self._verified_session_clips.pop(verified_clip.media_id, None)
            self._active_verified_clip = None
            if verdict.requires_revoke_rpc:
                await self._clip_controller.revoke_clip(
                    media_id=live_candidate.media_id,
                    sha256=live_candidate.sha256,
                    version=live_candidate.version,
                    reason="revoked_hash",
                )
            else:
                self._clip_controller.mark_pause_pending(force=True)
                await self._pause_active_clip_best_effort(reason="stale_media_invalidated")
            return {
                "status": "stale_media",
                "code": "MEDIA_REVOKED"
                if verdict.requires_revoke_rpc
                else "STALE_OR_UNAVAILABLE_MEDIA",
                "topic": CLIP_CONTROL_TOPIC,
                "delta_ms": delta_int,
                "interrupted_tts": False,
                "fast_path": True,
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
            }
        verified_clip = verdict.clip

        op_gen = self._state.clip_playback_generation
        await self._call_interrupt(force=True)
        await self._call_clear_audio()
        post_blocked, _ = self._check_tool_safety_gate(scheduling=TOOL_SCHEDULING_SILENT)
        if self._state.clip_playback_generation != op_gen or post_blocked is not None:
            return post_blocked or {
                "status": "playback_preempted",
                "code": "PLAYBACK_GENERATION_INVALIDATED",
                "topic": CLIP_CONTROL_TOPIC,
                "delta_ms": delta_int,
                "interrupted_tts": True,
                "fast_path": True,
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_SILENT,
            }

        rpc = await self._clip_controller.seek_relative(
            delta_ms=delta_int,
            media_id=verified_clip.media_id,
            version=verified_clip.version,
            sha256=verified_clip.sha256,
            fast_path=True,
            interrupt_narration=True,
        )
        return {
            "status": "ok",
            "topic": CLIP_CONTROL_TOPIC,
            "delta_ms": delta_int,
            "interrupted_tts": True,
            "fast_path": True,
            "rpc": rpc,
            "camera_enabled": self._video_gate.camera_enabled,
            "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
            "scheduling": TOOL_SCHEDULING_SILENT,
        }

    async def handle_which_one_and_mismatch(
        self,
        *,
        media_id: str,
        timestamp_ms: int,
        landmark_label: str,
        callout_text: str,
        version: Optional[str] = None,
        sha256: Optional[str] = None,
        component_id: Optional[str] = None,
        procedure: Optional[PMProcedureSpec] = None,
        step_index: int = 0,
        isolation_confirmation: Optional[IsolationConfirmation] = None,
        visual_mismatch_reported: bool = False,
    ) -> dict[str, Any]:
        """NON_BLOCKING tool: freeze verified landmark & halt on visual mismatch (camera OFF)."""
        blocked, snap = self._check_tool_safety_gate(scheduling=TOOL_SCHEDULING_WHEN_IDLE)
        if blocked is not None:
            return blocked

        clean_media_id = _validate_safe_identifier(media_id)
        clean_landmark = str(landmark_label or "").strip()
        clean_component: Optional[str] = None
        if component_id is not None:
            clean_component = _validate_safe_identifier(component_id)
            if clean_component is None:
                return {
                    "status": "error",
                    "code": "INVALID_LANDMARK_ARGS",
                    "topic": CLIP_CONTROL_TOPIC,
                    "freeze_rpc": None,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                }
        try:
            ts_int = int(timestamp_ms)
        except (TypeError, ValueError):
            ts_int = -1
        if clean_media_id is None or not clean_landmark or len(clean_landmark) > 256 or ts_int < 0:
            return {
                "status": "error",
                "code": "INVALID_LANDMARK_ARGS",
                "topic": CLIP_CONTROL_TOPIC,
                "freeze_rpc": None,
                "camera_enabled": self._video_gate.camera_enabled,
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }

        bound_tenant_id, bound_site_id, bound_asset_id = self._bound_scope_from_snapshot(snap)

        # F6: Latch session-level visual mismatch hold/fence BEFORE any async operations,
        # preempting in-flight playback, keeping camera OFF, and marking active media for pause.
        if visual_mismatch_reported:
            self._state.clip_playback_generation += 1
            self._state.visual_mismatch_halted = True
            self._state.visual_mismatch_reason = "visual_mismatch_reported"
            self._video_gate.set_camera_enabled(False)
            if self._clip_controller.is_playing:
                self._clip_controller.mark_pause_pending()

        op_gen = self._state.clip_playback_generation

        clean_version = str(version).strip() if version is not None else None
        clean_sha256 = str(sha256).strip().lower() if sha256 is not None else None

        active_rpc = self._clip_controller.active_clip
        active_verified = self._active_verified_clip
        verified_clip: Optional[MediaClipRecord] = None
        rejection_code: Optional[str] = None
        revoked_rpc: Optional[dict[str, Any]] = None

        if (
            active_rpc is None
            or active_verified is None
            or bound_asset_id.lower() in _UNASSIGNED_ASSET_IDS
        ):
            rejection_code = "UNVERIFIED_MEDIA"
        elif (
            active_verified.media_id != active_rpc.media_id
            or active_verified.version != active_rpc.version
            or active_verified.sha256.strip().lower() != active_rpc.sha256.strip().lower()
            or clean_media_id != active_rpc.media_id
            or (clean_version is not None and clean_version != active_rpc.version)
            or (clean_sha256 is not None and clean_sha256 != active_rpc.sha256.strip().lower())
        ):
            rejection_code = "ACTIVE_CLIP_MISMATCH"
        else:
            verified_clip = active_verified
            # Refresh against live catalog provider if wired so newly expired/revoked clips fail.
            live_candidate: Optional[MediaClipRecord] = verified_clip
            if self._clip_catalog_provider is not None:
                refreshed = self._call_clip_catalog_provider(
                    tenant_id=bound_tenant_id,
                    site_id=bound_site_id,
                    asset_id=verified_clip.asset_id,
                    component_id=verified_clip.component_id,
                )
                matched_live = next(
                    (
                        c
                        for c in refreshed
                        if c.media_id == verified_clip.media_id
                        and c.version == verified_clip.version
                        and c.sha256.strip().lower() == verified_clip.sha256.strip().lower()
                    ),
                    None,
                )
                if matched_live is None:
                    live_candidate = None
                else:
                    live_candidate = matched_live

            if live_candidate is None:
                self._verified_session_clips.pop(clean_media_id, None)
                self._active_verified_clip = None
                rejection_code = "UNVERIFIED_MEDIA"
            else:
                verdict = self._plc_governor.verify_and_select_clip(
                    live_candidate,
                    expected_asset_id=bound_asset_id,
                    expected_component_id=clean_component or live_candidate.component_id,
                    expected_model_rev=live_candidate.model_rev,
                    revoked_hashes=self._resolve_revoked_hashes(),
                    expected_tenant_id=bound_tenant_id,
                    expected_site_id=bound_site_id,
                    require_playback_metadata=True,
                )
                if not verdict.approved or verdict.clip is None:
                    self._verified_session_clips.pop(clean_media_id, None)
                    self._active_verified_clip = None
                    if verdict.requires_revoke_rpc:
                        revoked_rpc = await self._clip_controller.revoke_clip(
                            media_id=live_candidate.media_id,
                            sha256=live_candidate.sha256,
                            version=live_candidate.version,
                            reason="revoked_hash",
                        )
                        rejection_code = "MEDIA_REVOKED"
                    elif any(r.startswith("COMPONENT_MISMATCH") for r in verdict.rejection_reasons):
                        rejection_code = "COMPONENT_MISMATCH"
                    else:
                        rejection_code = "UNVERIFIED_MEDIA"
                elif ts_int < int(verdict.clip.start_ms) or ts_int > int(verdict.clip.end_ms):
                    rejection_code = "TIMESTAMP_OUT_OF_RANGE"
                else:
                    trusted_landmark = str(verdict.clip.landmark_label or "").strip()
                    approved_landmark_ms = verdict.clip.landmark_ms
                    if not trusted_landmark or clean_landmark.lower() != trusted_landmark.lower():
                        rejection_code = "UNVERIFIED_LANDMARK"
                    elif (
                        approved_landmark_ms is None
                        or int(approved_landmark_ms) < int(verdict.clip.start_ms)
                        or int(approved_landmark_ms) > int(verdict.clip.end_ms)
                    ):
                        rejection_code = "MISSING_LANDMARK_METADATA"
                    elif ts_int != int(approved_landmark_ms):
                        rejection_code = "LANDMARK_TIMESTAMP_MISMATCH"
                    else:
                        verified_clip = verdict.clip

        freeze_rpc: Optional[dict[str, Any]] = None
        if rejection_code is None and verified_clip is not None:
            trusted_landmark = str(verified_clip.landmark_label or "").strip()
            trusted_component = verified_clip.component_id
            approved_ts_ms = int(verified_clip.landmark_ms)  # type: ignore[arg-type]
            trusted_title = str(verified_clip.title or "").strip()
            trusted_callout = (
                f"{trusted_landmark} ({verified_clip.asset_id} {trusted_component} "
                f"{verified_clip.model_rev})"
            )
            if trusted_title:
                trusted_callout = f"{trusted_callout} — {trusted_title}"
            recheck_blocked, _ = self._check_tool_safety_gate(
                scheduling=TOOL_SCHEDULING_WHEN_IDLE,
                allow_during_visual_mismatch=bool(visual_mismatch_reported),
            )
            if self._state.clip_playback_generation != op_gen or recheck_blocked is not None:
                return recheck_blocked or {
                    "status": "playback_preempted",
                    "code": "PLAYBACK_GENERATION_INVALIDATED",
                    "topic": CLIP_CONTROL_TOPIC,
                    "freeze_rpc": None,
                    "camera_enabled": self._video_gate.camera_enabled,
                    "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                    "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
                }
            freeze_rpc = await self._clip_controller.freeze_landmark(
                media_id=verified_clip.media_id,
                timestamp_ms=approved_ts_ms,
                landmark_label=trusted_landmark,
                callout_text=trusted_callout,
                source_badge=self._clip_source_badge(verified_clip.source_type),
                version=verified_clip.version,
                sha256=verified_clip.sha256,
                component_id=trusted_component,
                asset_handle=verified_clip.asset_id,
                model_revision=verified_clip.model_rev,
            )
            guidance_text = (
                f"Frozen at {approved_ts_ms} ms on verified landmark {trusted_landmark!r}: "
                f"{trusted_callout}"
            )
        elif not visual_mismatch_reported:
            return {
                "status": "unverified_media",
                "code": rejection_code or "UNVERIFIED_MEDIA",
                "topic": CLIP_CONTROL_TOPIC,
                "freeze_rpc": None,
                "revoked_rpc": revoked_rpc,
                "step_rpc": None,
                "progression_halted": False,
                "optional_photo_check_offered": False,
                "discrepancy_record": None,
                "camera_enabled": self._video_gate.camera_enabled,
                "guidance": (
                    "Refused landmark freeze: no verified approved session clip matches the "
                    "requested media, component, timestamp range, and landmark metadata."
                ),
                "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
                "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
            }
        else:
            guidance_text = ""

        progression_halted = False
        optional_photo_check_offered = False
        discrepancy_record: Optional[dict[str, Any]] = None
        step_rpc: Optional[dict[str, Any]] = None

        if visual_mismatch_reported:
            # Hard-stop progression and strictly keep continuous camera OFF — even when no
            # verified clip is active (safe mismatch-reporting path without fabricated freeze).
            self._video_gate.set_camera_enabled(False)
            progression_halted = True
            optional_photo_check_offered = True

            # If we did not freeze on a verified landmark frame, pause active playback now.
            if freeze_rpc is None:
                self._active_verified_clip = None
                if (
                    self._clip_controller.needs_pause_sync
                    or self._clip_controller.active_clip is not None
                ):
                    self._clip_controller.mark_pause_pending(force=True)
                    await self._pause_active_clip_best_effort(reason="visual_mismatch_halt")

            if procedure is not None:
                guidance = self._plc_governor.guide_pm_step(
                    procedure,
                    step_index,
                    isolation_confirmation,
                    visual_mismatch_reported=True,
                )
                discrepancy_record = guidance.discrepancy_record
                guidance_text = guidance.guidance_text
                if guidance.step is not None:
                    step_rpc = await self._clip_controller.update_procedure_step(
                        procedure_id=procedure.procedure_id,
                        step_id=guidance.step.step_id,
                        step_index=step_index,
                        status="mismatch_halted",
                        manual_attachment_ref=procedure.manual_attachment_ref,
                        isolation_mode="halted_mismatch",
                        note=guidance_text,
                        session_id=self._call.session_id,
                        title=guidance.step.title,
                        requires_isolation=guidance.step.requires_isolation,
                        loto_ref=procedure.manual_attachment_ref,
                    )
            else:
                safe_label = (
                    str(verified_clip.landmark_label).strip()
                    if rejection_code is None and verified_clip is not None
                    else clean_component or bound_asset_id or "field_equipment"
                )
                discrepancy_record = {
                    "event": "configuration_discrepancy",
                    "media_id": verified_clip.media_id
                    if rejection_code is None and verified_clip is not None
                    else None,
                    "component_id": (
                        verified_clip.component_id
                        if rejection_code is None and verified_clip is not None
                        else clean_component
                    ),
                    "landmark_label": safe_label,
                    "verified_clip": rejection_code is None and verified_clip is not None,
                    "camera_kept_off": True,
                    "optional_photo_check_offered": True,
                }
                guidance_text = (
                    f"Halted progression due to visual mismatch on {safe_label}. "
                    "Configuration discrepancy logged; camera remains OFF by default. "
                    "Optional Photo Check is available if you explicitly opt in."
                )

            self._state.visual_mismatch_discrepancy = discrepancy_record
            note_subject = (
                f"{verified_clip.component_id} (media={verified_clip.media_id}@{approved_ts_ms}ms)"
                if rejection_code is None and verified_clip is not None
                else f"{clean_component or bound_asset_id or 'field_equipment'} (no verified clip)"
            )
            await self.record_private_note(
                f"Configuration discrepancy logged on {note_subject}; "
                "PM progression halted, camera kept OFF."
            )

        pause_pending = self._clip_controller.pause_pending_delivery
        return {
            "status": "halted_mismatch" if progression_halted else "landmark_frozen",
            "code": rejection_code if progression_halted and rejection_code else None,
            "topic": CLIP_CONTROL_TOPIC,
            "freeze_rpc": freeze_rpc,
            "revoked_rpc": revoked_rpc,
            "step_rpc": step_rpc,
            "verified_clip": rejection_code is None and verified_clip is not None,
            "progression_halted": progression_halted,
            "visual_mismatch_halted": self._state.visual_mismatch_halted,
            "clip_pause_synced": not pause_pending,
            "clip_pause_pending": pause_pending,
            "optional_photo_check_offered": optional_photo_check_offered,
            "discrepancy_record": discrepancy_record,
            "camera_enabled": self._video_gate.camera_enabled,
            "guidance": guidance_text,
            "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
            "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
        }

    async def handle_submit_reviewed_passdown(
        self,
        session_records: Sequence[PMStepExecutionRecord],
        required_steps: Sequence[PMStepSpec],
        *,
        playback_only: bool = False,
        technician_reviewed: bool = False,
        private_notes: Optional[Sequence[str]] = None,
    ) -> dict[str, Any]:
        """NON_BLOCKING tool: enforce playback != completion & exclude private notes from CMMS."""
        completion = self._plc_governor.record_pm_completion(
            session_records,
            required_steps,
            playback_only=playback_only,
            technician_reviewed=technician_reviewed,
            private_notes=private_notes,
        )
        return {
            "status": "submitted" if completion.completed else "refused_incomplete",
            "completed": completion.completed,
            "reason": completion.reason,
            "completion_pct": completion.completion_pct,
            "incomplete_steps": list(completion.incomplete_steps),
            "private_notes_excluded_count": completion.private_notes_excluded_count,
            "cmms_passdown_payload": completion.cmms_passdown_payload,
            "summary": completion.summary_text,
            "behavior": TOOL_BEHAVIOR_NON_BLOCKING,
            "scheduling": TOOL_SCHEDULING_WHEN_IDLE,
        }

    # ------------------------------------------------------------------
    # Selective Video & Tap-to-Inspect Data Ingestion
    # ------------------------------------------------------------------

    def set_user_speaking(self, speaking: bool, *, now: Optional[float] = None) -> None:
        """Update voice-activity state driving 1.0 FPS speaking vs 0.0 FPS silent gating."""
        self._video_gate.set_speaking(speaking, now=now)

    def set_camera_enabled(self, enabled: bool) -> None:
        """Toggle continuous live-camera streaming (Tap-to-Inspect works independently)."""
        self._video_gate.set_camera_enabled(enabled)

    async def on_live_video_frame(
        self, jpeg_bytes: bytes, *, now: Optional[float] = None
    ) -> VideoFrameDecision:
        """Gate a live video JPEG frame and forward to Gemini only if accepted."""
        decision = self._video_gate.evaluate_live_frame(jpeg_bytes, now=now)
        if decision.accepted:
            await self._realtime.send_image_frame(jpeg_bytes, source="live")
        return decision

    async def on_data_packet(
        self, topic: str, payload: bytes, *, now: Optional[float] = None
    ) -> VideoFrameDecision:
        """Handle incoming LiveKit data packets (e.g. Tap-to-Inspect `mira.vision.inspect`)."""
        decision = self._video_gate.evaluate_inspect_frame(payload, topic=topic, now=now)
        if decision.accepted:
            await self._realtime.send_image_frame(
                payload,
                source="tap_to_inspect",
                metadata={"topic": topic},
            )
        return decision

    # ------------------------------------------------------------------
    # 11-Minute Budget Watchdog & Idempotent Disconnect Settlement
    # ------------------------------------------------------------------

    def start(self) -> None:
        """Start the session clock and 11-minute budget watchdog timer."""
        self._state.started_at = self._clock()
        try:
            self._state.loop = asyncio.get_running_loop()
        except RuntimeError:
            pass
        if self._state.watchdog_task is None and self._config.max_duration_seconds > 0:
            self._state.watchdog_task = asyncio.create_task(self._run_watchdog())

    def start_ledger_watchdog(self, poll_interval_s: float = 0.05) -> asyncio.Task[None]:
        """Start durable SQLite WAL hold/fence/lease watchdog (belt-and-suspenders fallback)."""
        try:
            self._state.loop = asyncio.get_running_loop()
        except RuntimeError:
            pass
        if self._state.ledger_watchdog_task is None or self._state.ledger_watchdog_task.done():
            self._state.ledger_watchdog_task = asyncio.create_task(
                self._run_ledger_watchdog(max(0.01, float(poll_interval_s)))
            )
        return self._state.ledger_watchdog_task

    async def _run_ledger_watchdog(self, poll_interval_s: float) -> None:
        try:
            while not self._state.closed:
                await asyncio.sleep(poll_interval_s)
                if self._state.closed:
                    break
                try:
                    snap = self._ledger.get_snapshot(
                        tenant_id=self._call.tenant_id,
                        job_id=self._call.job_id,
                        session_id=self._call.session_id,
                    )
                    effective_hold = str(snap.get("effective_hold") or "NONE")
                    lease_state = str(snap.get("lease_state") or "none")
                    unresolved_fence = bool(snap.get("unresolved_correction_fence"))
                    must_suppress = (
                        effective_hold != "NONE" or lease_state != "none" or unresolved_fence
                    )
                    if must_suppress:
                        if effective_hold != "NONE":
                            self._state.max_observed_tier = self._effective_safety_tier(snap)
                        if (
                            not self._state.hold_suppressed
                            or self._state.audio_output_enabled
                            or self._state.audio_input_enabled
                        ):
                            await self._interrupt_and_silence()
                    elif self._state.hold_suppressed and not self._state.user_stopped:
                        if self._field_broker.has_valid_sheet_ack(
                            session_id=self._call.session_id, snap=snap
                        ):
                            self.on_hold_cleared_and_acknowledged()
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.warning(
                        "Ledger watchdog tick failed for job %s (continuing)",
                        self._call.job_id,
                        exc_info=True,
                    )
        except asyncio.CancelledError:
            return

    async def _run_watchdog(self) -> None:
        try:
            await asyncio.sleep(self._config.max_duration_seconds)
            if self._state.closed:
                return
            if self._state.user_stopped:
                await self._call_interrupt(force=True)
                await self._call_clear_audio()
            else:
                await self._interrupt_and_speak(
                    MAX_DURATION_REACHED_MESSAGE, allow_interruptions=False
                )
            await self.close(end_reason="max_duration_reached")
        except asyncio.CancelledError:
            return

    async def close(self, *, end_reason: str = "room_disconnected") -> dict[str, Any]:
        """Disconnect room cleanly, unregister from broker, and settle usage exactly once."""
        if self._state.closed:
            return {
                "attempt_id": self._call.attempt_id,
                "already_closed": True,
                "end_reason": end_reason,
            }
        self._state.clip_playback_generation += 1
        self._state.closed = True
        self._verified_session_clips.clear()
        self._active_verified_clip = None

        if self._livekit_broker is not None:
            self._livekit_broker.unregister_session(self._call.attempt_id)

        for task_attr in ("watchdog_task", "ledger_watchdog_task", "pause_retry_task"):
            task = getattr(self._state, task_attr)
            setattr(self._state, task_attr, None)
            if task is not None and not task.done() and task is not asyncio.current_task():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

        await self._room.disconnect(reason=end_reason)

        duration_seconds = max(0.0, float(self._clock()) - self._state.started_at)
        video_seconds = float(self._video_gate.video_active_seconds)
        settlement_result: Any = None
        if self._on_settle is not None:
            res = self._on_settle(
                self._call.attempt_id,
                duration_seconds,
                video_seconds,
                self._config.model,
                end_reason,
            )
            if inspect.isawaitable(res):
                settlement_result = await res
            else:
                settlement_result = res

        return {
            "attempt_id": self._call.attempt_id,
            "duration_seconds": duration_seconds,
            "video_seconds": video_seconds,
            "model": self._config.model,
            "end_reason": end_reason,
            "settlement_result": settlement_result,
        }


# ---------------------------------------------------------------------------
# Concrete LiveKit Agents SDK Wiring (lazy import; $0 offline safe)
# ---------------------------------------------------------------------------


def _default_livekit_importer() -> dict[str, Any]:
    from livekit import rtc
    from livekit.agents import Agent, AgentSession, function_tool
    from livekit.agents.voice import VoiceActivityVideoSampler, room_io
    from livekit.plugins.google.realtime import RealtimeModel

    return {
        "Agent": Agent,
        "AgentSession": AgentSession,
        "RoomOptions": room_io.RoomOptions,
        "room_io": room_io,
        "rtc": rtc,
        "VoiceActivityVideoSampler": VoiceActivityVideoSampler,
        "RealtimeModel": RealtimeModel,
        "function_tool": function_tool,
    }


def _filter_kwargs_for_callable(fn: Any, kwargs: dict[str, Any]) -> dict[str, Any]:
    """Filter kwargs to parameters accepted by `fn` unless `fn` accepts `**kwargs`."""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return dict(kwargs)
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return dict(kwargs)
    return {k: v for k, v in kwargs.items() if k in sig.parameters}


class _SDKRealtimeAudioAdapter:
    """Adapts a live `livekit.agents.AgentSession` to `RealtimeAudioSession`.

    - Wires `interrupt(force=True)` (awaiting `Future`/coroutine safely).
    - Wires `set_audio_output_enabled(bool)` / `set_audio_input_enabled(bool)` directly
      to `sdk_session.output.set_audio_enabled(...)` and `sdk_session.input.set_audio_enabled(...)`.
    - Handles `say()` safely when `RealtimeModel.capabilities.supports_say` is `False`
      (uses optional `hold_audio_generator` if provided, otherwise skips `say()` cleanly
      without raising `RuntimeError`).
    - Decodes incoming EXIF-stripped nonblank JPEG bytes via Pillow into an RGBA
      `livekit.rtc.VideoFrame` and pushes directly to `RealtimeSession.push_video(frame)`.
    """

    def __init__(
        self,
        sdk_session: Any,
        *,
        rt_session: Optional[Any] = None,
        hold_audio_generator: Optional[HoldAudioGenerator] = None,
        rtc_module: Optional[Any] = None,
    ) -> None:
        self._sdk = sdk_session
        self._explicit_rt_session = rt_session
        self._hold_audio_generator = hold_audio_generator
        self._rtc_module = rtc_module
        self._audio_output_enabled = True
        self._audio_input_enabled = True
        self.logged_hold_messages: list[str] = []

    @property
    def audio_output_enabled(self) -> bool:
        return self._audio_output_enabled

    @property
    def audio_input_enabled(self) -> bool:
        return self._audio_input_enabled

    def bind_realtime_session(self, rt_session: Any) -> None:
        """Bind an active `RealtimeSession` explicitly (useful for offline media tests)."""
        self._explicit_rt_session = rt_session

    def _resolve_rt_session(self) -> Optional[Any]:
        if self._explicit_rt_session is not None:
            return self._explicit_rt_session
        activity = getattr(self._sdk, "_activity", None)
        if activity is not None:
            rt_sess = getattr(activity, "realtime_llm_session", None) or getattr(
                activity, "_rt_session", None
            )
            if rt_sess is not None:
                return rt_sess
        return getattr(self._sdk, "realtime_llm_session", None)

    def set_audio_output_enabled(self, enabled: bool) -> None:
        flag = bool(enabled)
        self._audio_output_enabled = flag
        output = getattr(self._sdk, "output", None)
        setter = getattr(output, "set_audio_enabled", None)
        if callable(setter):
            setter(flag)

    def set_audio_input_enabled(self, enabled: bool) -> None:
        flag = bool(enabled)
        self._audio_input_enabled = flag
        inp = getattr(self._sdk, "input", None)
        setter = getattr(inp, "set_audio_enabled", None)
        if callable(setter):
            setter(flag)

    async def interrupt(self, *, force: bool = True) -> None:
        fn = getattr(self._sdk, "interrupt", None)
        if not callable(fn):
            return
        try:
            sig = inspect.signature(fn)
            accepts_force = "force" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            )
        except (TypeError, ValueError):
            accepts_force = False
        try:
            res = fn(force=force) if accepts_force else fn()
            if inspect.isawaitable(res):
                await res
        except RuntimeError:
            # Session may not have an active activity yet; fail-closed silence still applies.
            logger.debug("sdk_session.interrupt() skipped (no active speech)", exc_info=True)

    async def clear_audio(self) -> None:
        fn = getattr(self._sdk, "clear_user_turn", None)
        if callable(fn):
            try:
                res = fn()
                if inspect.isawaitable(res):
                    await res
            except RuntimeError:
                logger.debug("sdk_session.clear_user_turn() skipped", exc_info=True)

    def _sdk_supports_say(self) -> bool:
        sdk_tts = getattr(self._sdk, "tts", None)
        if sdk_tts is not None:
            return True
        sdk_llm = getattr(self._sdk, "llm", None)
        if sdk_llm is None:
            # Test double without llm/tts metadata; delegate directly to say().
            return True
        caps = getattr(sdk_llm, "capabilities", None)
        if caps is not None and hasattr(caps, "supports_say"):
            return bool(caps.supports_say)
        return False

    async def say(self, text: str, *, allow_interruptions: bool = True) -> None:
        self.logged_hold_messages.append(text)
        fn = getattr(self._sdk, "say", None)
        if not callable(fn):
            return

        if self._hold_audio_generator is not None:
            audio_iter = self._hold_audio_generator(text)
            res = fn(text, audio=audio_iter, allow_interruptions=allow_interruptions)
            if inspect.isawaitable(res):
                await res
            return

        if not self._sdk_supports_say():
            logger.info(
                "Skipping sdk_session.say() because RealtimeModel.capabilities.supports_say "
                "is False and no TTS/hold audio generator is configured; output stays silenced."
            )
            return

        res = fn(text, allow_interruptions=allow_interruptions)
        if inspect.isawaitable(res):
            await res

    async def send_image_frame(
        self,
        jpeg_bytes: bytes,
        *,
        source: str = "live",
        metadata: Optional[dict[str, Any]] = None,
    ) -> None:
        del source, metadata
        rt_sess = self._resolve_rt_session()
        if rt_sess is not None and callable(getattr(rt_sess, "push_video", None)):
            frame = decode_jpeg_to_video_frame(jpeg_bytes, rtc_module=self._rtc_module)
            res = rt_sess.push_video(frame)
            if inspect.isawaitable(res):
                await res
            return

        activity = getattr(self._sdk, "_activity", None)
        push_fn = getattr(activity, "push_video", None) or getattr(self._sdk, "push_video", None)
        if callable(push_fn):
            frame = decode_jpeg_to_video_frame(jpeg_bytes, rtc_module=self._rtc_module)
            res = push_fn(frame)
            if inspect.isawaitable(res):
                await res
            return

        send_fn = getattr(self._sdk, "send_image_frame", None)
        if callable(send_fn):
            res = send_fn(jpeg_bytes)
            if inspect.isawaitable(res):
                await res
            return

        raise RuntimeError(
            "REALTIME_VIDEO_PUSH_UNAVAILABLE: no active RealtimeSession.push_video target"
        )


class _SDKRoomAdapter:
    """Adapts a live `livekit.rtc.Room` to `LiveKitRoomAdapter`."""

    def __init__(self, sdk_room: Any) -> None:
        self._room = sdk_room

    @property
    def room_name(self) -> str:
        return str(getattr(self._room, "name", "") or "")

    async def publish_data(self, topic: str, payload: bytes, *, reliable: bool = True) -> None:
        participant = getattr(self._room, "local_participant", None)
        if participant is None:
            return
        res = participant.publish_data(payload, reliable=reliable, topic=topic)
        if inspect.isawaitable(res):
            await res

    async def disconnect(self, reason: str = "normal") -> None:
        del reason
        fn = getattr(self._room, "disconnect", None)
        if callable(fn):
            res = fn()
            if inspect.isawaitable(res):
                await res


def _parse_json_metadata(raw: Any) -> dict[str, Any]:
    text = str(raw or "").strip()
    if not text:
        return {}
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _iter_remote_participants(room: Any) -> list[Any]:
    participants = getattr(room, "remote_participants", None)
    if participants is None:
        return []
    if isinstance(participants, dict):
        return list(participants.values())
    try:
        return list(participants)
    except TypeError:
        return []


def _parse_call_context_from_room(
    room: Any,
    *,
    sessions: Optional[Any] = None,
) -> LiveKitCallContext:
    """Resolve authoritative call context fail-closed (NEVER fabricates fake tenant/job IDs).

    Resolution order:
      1. `sessions.lookup_attempt_context(attempt_id)` from authoritative SQLite row.
      2. Remote participant JWT `metadata` (`room.remote_participants`).
      3. `room.metadata`.

    Raises `LookupError("ATTEMPT_CONTEXT_NOT_FOUND")` if authoritative identity cannot
    be resolved.
    """
    room_name = str(getattr(room, "name", "") or "").strip()
    room_meta = _parse_json_metadata(getattr(room, "metadata", ""))

    participant_meta: dict[str, Any] = {}
    for participant in _iter_remote_participants(room):
        p_meta = _parse_json_metadata(getattr(participant, "metadata", ""))
        if p_meta:
            participant_meta = p_meta
            if p_meta.get("attempt_id"):
                break

    # Candidate attempt_id from room_name (`osm_<attempt_id>`), participant, or room metadata.
    candidate_attempt_id = ""
    if room_name.startswith("osm_") and len(room_name) > 4:
        candidate_attempt_id = room_name[4:].strip()
    if not candidate_attempt_id:
        candidate_attempt_id = str(
            participant_meta.get("attempt_id") or room_meta.get("attempt_id") or ""
        ).strip()

    # 1. Authoritative SQLite lookup first whenever sessions service is wired.
    if sessions is not None and candidate_attempt_id:
        lookup_fn = getattr(sessions, "lookup_attempt_context", None)
        if callable(lookup_fn):
            row = lookup_fn(candidate_attempt_id)
            if isinstance(row, dict):
                return LiveKitCallContext(
                    attempt_id=str(row["attempt_id"]),
                    session_id=str(row["session_id"]),
                    tenant_id=str(row["tenant_id"]),
                    user_id=str(row["user_id"]),
                    device_id=str(row.get("device_id") or row.get("authenticated_device_id") or ""),
                    job_id=str(row["job_id"]),
                    room_name=room_name or f"osm_{row['attempt_id']}",
                )

    # 2. Participant metadata (from signed LiveKit JWT), then room metadata.
    merged: dict[str, Any] = {}
    merged.update(room_meta)
    merged.update(participant_meta)

    attempt_id = str(merged.get("attempt_id") or candidate_attempt_id).strip()
    if sessions is not None and attempt_id and attempt_id != candidate_attempt_id:
        lookup_fn = getattr(sessions, "lookup_attempt_context", None)
        if callable(lookup_fn):
            row = lookup_fn(attempt_id)
            if isinstance(row, dict):
                return LiveKitCallContext(
                    attempt_id=str(row["attempt_id"]),
                    session_id=str(row["session_id"]),
                    tenant_id=str(row["tenant_id"]),
                    user_id=str(row["user_id"]),
                    device_id=str(row.get("device_id") or row.get("authenticated_device_id") or ""),
                    job_id=str(row["job_id"]),
                    room_name=room_name or f"osm_{row['attempt_id']}",
                )

    session_id = str(merged.get("session_id") or "").strip()
    tenant_id = str(merged.get("tenant_id") or "").strip()
    user_id = str(merged.get("user_id") or "").strip()
    device_id = str(merged.get("device_id") or "").strip()
    job_id = str(merged.get("job_id") or "").strip()

    missing = [
        name
        for name, val in (
            ("attempt_id", attempt_id),
            ("session_id", session_id),
            ("tenant_id", tenant_id),
            ("user_id", user_id),
            ("device_id", device_id),
            ("job_id", job_id),
        )
        if not val
    ]
    if missing:
        raise LookupError(
            f"ATTEMPT_CONTEXT_NOT_FOUND: unable to resolve authoritative call context "
            f"for room={room_name!r} (missing: {', '.join(missing)})"
        )

    return LiveKitCallContext(
        attempt_id=attempt_id,
        session_id=session_id,
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        job_id=job_id,
        room_name=room_name or f"osm_{attempt_id}",
    )


def build_livekit_entrypoint(
    *,
    config: GeminiLiveConfig,
    ledger: IntegratedLedger,
    field_broker: IntegratedFieldBroker,
    oem_store: EvidenceProvider,
    sessions: Optional[Any] = None,
    livekit_broker: Optional[LiveKitSessionBroker] = None,
    on_settle: Optional[SettleCallback] = None,
    hold_audio_generator: Optional[HoldAudioGenerator] = None,
    plc_governor: Optional[PLCContextGovernor] = None,
    clip_controller: Optional[ClipRPCController] = None,
    anam_avatar: Optional[AnamAvatarAdapter] = None,
    clip_catalog_provider: Optional[Callable[..., Sequence[MediaClipRecord]]] = None,
    revoked_hashes_provider: Optional[Callable[[], Collection[str]]] = None,
    instructions: str = DEFAULT_AGENT_INSTRUCTIONS,
    _livekit_importer: Optional[Callable[[], dict[str, Any]]] = None,
) -> Callable[[Any], Any]:
    """Build a LiveKit Agents worker entrypoint wiring Gemini Live + MIRA safety & tools.

    Lazily imports `livekit-agents[google]~=1.9.6` inside the returned coroutine so
    importing this module and running offline unit tests require zero LiveKit SDK packages.
    """
    importer = _livekit_importer or _default_livekit_importer
    use_real_sdk = _livekit_importer is None

    async def entrypoint(ctx: Any) -> MiraLiveKitAgentSession:
        try:
            sdk = importer()
        except ImportError as exc:
            raise RuntimeError(
                "LIVEKIT_AGENTS_NOT_INSTALLED: install with "
                "`pip install 'mira-voice-twilio[livekit]'`"
            ) from exc

        await ctx.connect()
        sdk_room = ctx.room
        call_ctx = _parse_call_context_from_room(sdk_room, sessions=sessions)

        # Mark LiveKit session connected/bound in SQLite so end_session never wipes budget.
        if sessions is not None:
            mark_fn = getattr(sessions, "mark_livekit_connected", None)
            if callable(mark_fn):
                mark_fn(call_ctx.attempt_id, call_ctx.room_name)

        realtime_cls = sdk["RealtimeModel"]
        try:
            sdk_model_kwargs = config.build_sdk_realtime_model_kwargs(instructions=instructions)
        except ImportError:
            sdk_model_kwargs = config.build_realtime_model_kwargs(instructions=instructions)
        # Pass exact SDK kwargs directly (zero silent dropping of unknown keys).
        realtime_model = realtime_cls(**sdk_model_kwargs)

        # SelectiveVideoFrameGate defaults to continuous camera OFF on entrypoint;
        # Tap-to-Inspect (`mira.vision.inspect`) delivers single EXIF-free nonblank frames.
        video_gate = SelectiveVideoFrameGate(
            speaking_fps=config.speaking_fps,
            silent_fps=config.silent_fps,
            camera_enabled=False,
            require_nonblank_decode=use_real_sdk,
        )

        sampler_cls = sdk["VoiceActivityVideoSampler"]
        base_video_sampler = sampler_cls(
            speaking_fps=config.speaking_fps,
            silent_fps=config.silent_fps,
        )
        gated_video_sampler = GatedVideoSampler(
            base_sampler=base_video_sampler,
            video_gate=video_gate,
        )

        agent_session_cls = sdk["AgentSession"]
        sdk_session = agent_session_cls(
            **_filter_kwargs_for_callable(
                agent_session_cls,
                {"llm": realtime_model, "video_sampler": gated_video_sampler},
            )
        )

        effective_settle = on_settle
        if effective_settle is None and sessions is not None:
            effective_settle = getattr(sessions, "settle_livekit_disconnect", None)

        realtime_adapter = _SDKRealtimeAudioAdapter(
            sdk_session,
            hold_audio_generator=hold_audio_generator,
            rtc_module=sdk.get("rtc"),
        )
        orchestrator = MiraLiveKitAgentSession(
            config=config,
            call=call_ctx,
            ledger=ledger,
            field_broker=field_broker,
            oem_store=oem_store,
            realtime=realtime_adapter,
            room=_SDKRoomAdapter(sdk_room),
            on_settle=effective_settle,
            video_gate=video_gate,
            livekit_broker=livekit_broker,
            plc_governor=plc_governor,
            clip_controller=clip_controller,
            anam_avatar=anam_avatar,
            clip_catalog_provider=clip_catalog_provider,
            revoked_hashes_provider=revoked_hashes_provider,
        )
        orchestrator.video_sampler = gated_video_sampler

        if livekit_broker is not None:
            livekit_broker.register_session(orchestrator)

        function_tool = sdk["function_tool"]

        @function_tool()
        async def lookup_oem_citation(query: str) -> dict[str, Any]:
            """Look up verified public OEM fault citations and push them to the Field Sheet."""
            return await orchestrator.lookup_oem_citation(query)

        @function_tool()
        async def record_private_note(note: str) -> dict[str, Any]:
            """Persist a technician-private note (is_private=1) to the incident ledger."""
            return await orchestrator.record_private_note(note)

        @function_tool()
        async def request_visual_inspection(reason: str) -> dict[str, Any]:
            """Request an EXIF-free Tap-to-Inspect JPEG photo from the mobile client."""
            return await orchestrator.request_visual_inspection(reason)

        @function_tool()
        async def handle_show_component_location(
            asset_id: str,
            component_id: str,
            expected_model_rev: Optional[str] = None,
            drawing_ref: Optional[str] = None,
        ) -> dict[str, Any]:
            """Locate a component using verified clips over mira.clip.control."""
            return await orchestrator.handle_show_component_location(
                asset_id=asset_id,
                component_id=component_id,
                expected_model_rev=expected_model_rev,
                drawing_ref=drawing_ref,
            )

        @function_tool()
        async def handle_seek_clip_relative(
            delta_ms: int = -5000,
            media_id: Optional[str] = None,
            version: Optional[str] = None,
            sha256: Optional[str] = None,
        ) -> dict[str, Any]:
            """Interrupt TTS and seek the equipment clip over mira.clip.control."""
            return await orchestrator.handle_seek_clip_relative(
                delta_ms=delta_ms,
                media_id=media_id,
                version=version,
                sha256=sha256,
            )

        @function_tool()
        async def handle_which_one_and_mismatch(
            media_id: str,
            timestamp_ms: int,
            landmark_label: str,
            callout_text: str,
            version: Optional[str] = None,
            sha256: Optional[str] = None,
            component_id: Optional[str] = None,
            visual_mismatch_reported: bool = False,
        ) -> dict[str, Any]:
            """Freeze a clip on a landmark or halt on visual mismatch."""
            return await orchestrator.handle_which_one_and_mismatch(
                media_id=media_id,
                timestamp_ms=timestamp_ms,
                landmark_label=landmark_label,
                callout_text=callout_text,
                version=version,
                sha256=sha256,
                component_id=component_id,
                visual_mismatch_reported=visual_mismatch_reported,
            )

        orchestrator.registered_tools = {
            "lookup_oem_citation": lookup_oem_citation,
            "record_private_note": record_private_note,
            "request_visual_inspection": request_visual_inspection,
            "handle_show_component_location": handle_show_component_location,
            "handle_seek_clip_relative": handle_seek_clip_relative,
            "handle_which_one_and_mismatch": handle_which_one_and_mismatch,
        }
        registered_tools: list[Any] = list(orchestrator.registered_tools.values())

        agent_cls = sdk["Agent"]
        agent = agent_cls(
            instructions=instructions,
            tools=registered_tools,
        )

        room_options_cls = sdk["RoomOptions"]
        room_options = room_options_cls(video_input=True)

        # Wire data packet & disconnect hooks onto the LiveKit room if supported.
        room_on = getattr(sdk_room, "on", None)
        if callable(room_on):

            def _on_data_received(packet: Any) -> None:
                topic = str(getattr(packet, "topic", "") or "")
                data = getattr(packet, "data", b"")
                if topic == VISION_INSPECT_TOPIC and isinstance(data, (bytes, bytearray)):
                    asyncio.create_task(orchestrator.on_data_packet(topic, bytes(data)))

            def _on_disconnected(*_args: Any) -> None:
                asyncio.create_task(orchestrator.close(end_reason="room_disconnected"))

            def _on_reconnected(*_args: Any) -> None:
                asyncio.create_task(orchestrator.on_reconnected())

            room_on("data_received", _on_data_received)
            room_on("disconnected", _on_disconnected)
            room_on("reconnected", _on_reconnected)

        # Wire byte-stream handler for mobile `localParticipant.sendBytes()` on inspect topic
        register_byte_stream = getattr(sdk_room, "register_byte_stream_handler", None)
        if callable(register_byte_stream):

            def _on_byte_stream(reader: Any, participant_identity: str = "") -> None:
                del participant_identity

                async def _consume() -> None:
                    buf = bytearray()
                    max_read = orchestrator.video_gate.max_payload_bytes + 1
                    async for chunk in reader:
                        if isinstance(chunk, (bytes, bytearray)):
                            remaining = max_read - len(buf)
                            if remaining > 0:
                                buf.extend(chunk[:remaining])
                            if len(buf) >= max_read:
                                break
                    await orchestrator.on_data_packet(VISION_INSPECT_TOPIC, bytes(buf))

                asyncio.create_task(_consume())

            register_byte_stream(VISION_INSPECT_TOPIC, _on_byte_stream)

        # Wire deterministic Layer-1 ingress & Layer-3 egress listeners when supported.
        session_on = getattr(sdk_session, "on", None)
        if callable(session_on):

            def _on_user_transcribed(evt: Any) -> None:
                transcript = str(getattr(evt, "transcript", "") or "")
                is_final = bool(getattr(evt, "is_final", True))
                if transcript:
                    asyncio.create_task(
                        orchestrator.on_user_transcript(transcript, is_final=is_final)
                    )

            def _on_agent_item(evt: Any) -> None:
                item = getattr(evt, "item", None)
                role = str(getattr(item, "role", "") or "")
                text = str(getattr(item, "text_content", "") or "")
                if role == "assistant" and text:
                    asyncio.create_task(orchestrator.on_agent_output_text(text))

            session_on("user_input_transcribed", _on_user_transcribed)
            session_on("conversation_item_added", _on_agent_item)

        orchestrator.start()
        orchestrator.start_ledger_watchdog()
        if orchestrator.anam_avatar.enabled:
            await orchestrator.anam_avatar.start_sdk_session(sdk_session, sdk_room)
        await sdk_session.start(agent=agent, room=sdk_room, room_options=room_options)
        return orchestrator

    return entrypoint
