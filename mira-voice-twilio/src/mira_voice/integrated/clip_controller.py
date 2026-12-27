"""Synchronized Video Clip RPC Controller over LiveKit DataChannel (`mira.clip.control`).

Provides strictly typed DataChannel RPC payloads and a lightweight controller that
coordinates equipment walkthrough playback, fast-path relative seeking ("Back up five
seconds"), landmark freeze-frame callouts ("Which one is mine?"), client tombstone
revocation (`clip.revoke`), and PM step updates (`procedure.step_update`), while
automatically yielding any enabled Anam avatar whenever verified equipment footage
plays on the Pixel viewport.
"""

from __future__ import annotations

import json
import re
import uuid
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Mapping, Optional, Sequence

from mira_voice.integrated.anam_avatar import AnamAvatarAdapter

CLIP_CONTROL_TOPIC = "mira.clip.control"
DEFAULT_CLIP_AUDIO_MODE = "ducked_for_narration"

_UNSAFE_URL_SCHEME_RE = re.compile(r"^\s*javascript:", re.IGNORECASE)
_SAFE_MEDIA_URL_PREFIXES = (
    "https://",
    "http://",
    "file://",
    "capacitor://",
    "blob:",
    "data:video/",
    "/",
)
VALID_MOBILE_STEP_STATUSES = frozenset(
    {"pending", "active", "blocked", "mismatch_halted", "completed"}
)


def is_safe_media_url(url: str) -> bool:
    """Validate media URL matches `mira-mobile/src/service-manager/clip-protocol.ts`."""
    if not isinstance(url, str):
        return False
    trimmed = url.strip()
    if not trimmed or any(ch in trimmed for ch in ("\r", "\n", "\x00")):
        return False
    if _UNSAFE_URL_SCHEME_RE.match(trimmed):
        return False
    return trimmed.startswith(_SAFE_MEDIA_URL_PREFIXES)


def normalize_captions(
    raw_captions: Optional[Sequence[Mapping[str, Any]]],
) -> tuple[dict[str, Any], ...]:
    """Validate caption cues to exact mobile `ClipCaptionCue` schema."""
    if raw_captions is None:
        return ()
    if isinstance(raw_captions, (str, bytes)) or not isinstance(raw_captions, Sequence):
        raise ValueError("captions must be a sequence of cue mappings")
    cues: list[dict[str, Any]] = []
    for item in raw_captions:
        if not isinstance(item, Mapping):
            raise ValueError("caption cue must be a mapping")
        raw_start = item.get("startMs", item.get("start_ms"))
        raw_end = item.get("endMs", item.get("end_ms"))
        raw_text = item.get("text")
        if (
            isinstance(raw_start, bool)
            or isinstance(raw_end, bool)
            or not isinstance(raw_start, (int, float))
            or not isinstance(raw_end, (int, float))
        ):
            raise ValueError("caption cue startMs/endMs must be finite numbers")
        start_ms = int(raw_start)
        end_ms = int(raw_end)
        if start_ms < 0 or end_ms < start_ms:
            raise ValueError(f"invalid caption range: startMs={start_ms}, endMs={end_ms}")
        if not isinstance(raw_text, str) or not raw_text.strip():
            raise ValueError("caption cue text must be a non-empty string")
        cues.append({"startMs": start_ms, "endMs": end_ms, "text": raw_text.strip()})
    return tuple(cues)


def normalize_mobile_step_status(status: str) -> str:
    """Map internal PM statuses onto exact mobile `ProcedureStepStatus` enum values."""
    clean = str(status or "").strip().lower()
    if clean in VALID_MOBILE_STEP_STATUSES:
        return clean
    if clean in ("in_progress", "stationary_visual_only", "isolated_loto"):
        return "active"
    if clean in ("halted_mismatch", "mismatch"):
        return "mismatch_halted"
    return "blocked"


class ClipSourceBadge(str, Enum):
    """Strict provenance badge rendered on every visual surface in the field client."""

    RECORDED_WALKTHROUGH = "RECORDED_WALKTHROUGH"
    LIVE_CAMERA = "LIVE_CAMERA"
    OEM_MANUAL_SCHEMATIC = "OEM_MANUAL_SCHEMATIC"
    AI_AVATAR = "AI_AVATAR"


def _new_request_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def _coerce_badge(badge: ClipSourceBadge | str) -> ClipSourceBadge:
    if isinstance(badge, ClipSourceBadge):
        return badge
    norm = str(badge or "").strip().upper()
    try:
        return ClipSourceBadge(norm)
    except ValueError as exc:
        allowed = ", ".join(b.value for b in ClipSourceBadge)
        raise ValueError(
            f"INVALID_SOURCE_BADGE: got {badge!r}; expected one of ({allowed})"
        ) from exc


# ---------------------------------------------------------------------------
# Typed DataChannel RPC Payloads (`mira.clip.control`)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ClipPlayRPC:
    """`clip.play` RPC instructing the mobile client to play a verified clip range."""

    media_id: str
    version: str
    sha256: str
    start_ms: int
    end_ms: int
    source_badge: ClipSourceBadge = ClipSourceBadge.RECORDED_WALKTHROUGH
    audio_mode: str = DEFAULT_CLIP_AUDIO_MODE
    asset_id: Optional[str] = None
    component_id: Optional[str] = None
    shot_type: Optional[str] = None
    approved_date: Optional[str] = None
    url: Optional[str] = None
    captions: tuple[dict[str, Any], ...] = ()
    queue_mode: str = "replace"
    sequence_id: Optional[str] = None
    sequence_index: Optional[int] = None
    sequence_length: Optional[int] = None
    tenant_id: Optional[str] = None
    site_id: Optional[str] = None
    shared_oem: bool = False
    request_id: str = field(default_factory=lambda: _new_request_id("rpc_play"))
    method: str = "clip.play"

    def __post_init__(self) -> None:
        object.__setattr__(self, "source_badge", _coerce_badge(self.source_badge))
        if not str(self.media_id or "").strip():
            raise ValueError("media_id is required")
        if not str(self.version or "").strip():
            raise ValueError("version is required")
        if not str(self.sha256 or "").strip():
            raise ValueError("sha256 is required")
        if int(self.start_ms) < 0 or int(self.end_ms) <= int(self.start_ms):
            raise ValueError(f"Invalid clip range: start_ms={self.start_ms}, end_ms={self.end_ms}")
        if not str(self.audio_mode or "").strip():
            raise ValueError("audio_mode is required")
        if self.url is not None and not is_safe_media_url(self.url):
            raise ValueError(f"UNSAFE_MEDIA_URL: rejected url={self.url!r}")
        if self.approved_date is not None and not str(self.approved_date).strip():
            raise ValueError("approved_date must be non-empty when provided")
        norm_queue_mode = str(self.queue_mode or "replace").strip().lower()
        if norm_queue_mode not in ("replace", "enqueue"):
            raise ValueError(f"INVALID_QUEUE_MODE: got {self.queue_mode!r}")
        object.__setattr__(self, "queue_mode", norm_queue_mode)
        object.__setattr__(self, "captions", normalize_captions(self.captions))

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "topic": CLIP_CONTROL_TOPIC,
            "type": self.method,
            "method": self.method,
            "request_id": self.request_id,
            "mediaId": self.media_id,
            "media_id": self.media_id,
            "version": self.version,
            "sha256": self.sha256,
            "startMs": int(self.start_ms),
            "start_ms": int(self.start_ms),
            "endMs": int(self.end_ms),
            "end_ms": int(self.end_ms),
            "sourceType": self.source_badge.value,
            "source_badge": self.source_badge.value,
            "audio_mode": self.audio_mode,
            "captions": list(self.captions),
            "queueMode": self.queue_mode,
            "queue_mode": self.queue_mode,
        }
        if self.asset_id is not None:
            payload["assetId"] = self.asset_id
            payload["asset_id"] = self.asset_id
        if self.component_id is not None:
            payload["componentId"] = self.component_id
            payload["component_id"] = self.component_id
        if self.shot_type is not None:
            payload["shotType"] = self.shot_type
            payload["shot_type"] = self.shot_type
        if self.approved_date is not None:
            payload["approvedDate"] = self.approved_date.strip()
        if self.url is not None:
            payload["url"] = self.url.strip()
        if self.sequence_id is not None:
            payload["sequenceId"] = self.sequence_id
            payload["sequence_id"] = self.sequence_id
        if self.sequence_index is not None:
            payload["sequenceIndex"] = int(self.sequence_index)
            payload["sequence_index"] = int(self.sequence_index)
        if self.sequence_length is not None:
            payload["sequenceLength"] = int(self.sequence_length)
            payload["sequence_length"] = int(self.sequence_length)
        if self.tenant_id is not None and str(self.tenant_id).strip():
            payload["tenantId"] = self.tenant_id.strip()
            payload["tenant_id"] = self.tenant_id.strip()
        if self.site_id is not None and str(self.site_id).strip():
            payload["siteId"] = self.site_id.strip()
            payload["site_id"] = self.site_id.strip()
        if self.shared_oem:
            payload["sharedOem"] = True
            payload["shared_oem"] = True
        return payload

    def to_bytes(self) -> bytes:
        return json.dumps(self.to_dict(), separators=(",", ":")).encode("utf-8")


@dataclass(frozen=True)
class ClipSeekRelativeRPC:
    """`clip.seek_relative` fast-path RPC (e.g. `-5000` ms for 'Back up five seconds')."""

    delta_ms: int
    media_id: Optional[str] = None
    version: Optional[str] = None
    sha256: Optional[str] = None
    fast_path: bool = True
    interrupt_narration: bool = True
    request_id: str = field(default_factory=lambda: _new_request_id("rpc_seek"))
    method: str = "clip.seek_relative"

    def __post_init__(self) -> None:
        if int(self.delta_ms) == 0:
            raise ValueError("delta_ms must be non-zero")

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "topic": CLIP_CONTROL_TOPIC,
            "type": self.method,
            "method": self.method,
            "request_id": self.request_id,
            "deltaMs": int(self.delta_ms),
            "delta_ms": int(self.delta_ms),
            "media_id": self.media_id,
            "fast_path": bool(self.fast_path),
            "interrupt_narration": bool(self.interrupt_narration),
        }
        if self.media_id is not None:
            payload["mediaId"] = self.media_id
        if self.version is not None:
            payload["version"] = self.version
        if self.sha256 is not None:
            payload["sha256"] = self.sha256
        return payload

    def to_bytes(self) -> bytes:
        return json.dumps(self.to_dict(), separators=(",", ":")).encode("utf-8")


@dataclass(frozen=True)
class ClipPauseRPC:
    """`clip.pause` RPC halting active equipment clip playback."""

    media_id: Optional[str] = None
    reason: str = "technician_request"
    request_id: str = field(default_factory=lambda: _new_request_id("rpc_pause"))
    method: str = "clip.pause"

    def to_dict(self) -> dict[str, Any]:
        return {
            "topic": CLIP_CONTROL_TOPIC,
            "type": self.method,
            "method": self.method,
            "request_id": self.request_id,
            "media_id": self.media_id,
            "reason": self.reason,
        }

    def to_bytes(self) -> bytes:
        return json.dumps(self.to_dict(), separators=(",", ":")).encode("utf-8")


@dataclass(frozen=True)
class ClipFreezeLandmarkRPC:
    """`clip.freeze_landmark` RPC freezing on a labeled landmark ('Which one is mine?')."""

    media_id: str
    timestamp_ms: int
    landmark_label: str
    callout_text: str
    source_badge: ClipSourceBadge = ClipSourceBadge.RECORDED_WALKTHROUGH
    version: Optional[str] = None
    sha256: Optional[str] = None
    component_id: Optional[str] = None
    asset_handle: Optional[str] = None
    model_revision: Optional[str] = None
    request_id: str = field(default_factory=lambda: _new_request_id("rpc_freeze"))
    method: str = "clip.freeze_landmark"

    def __post_init__(self) -> None:
        object.__setattr__(self, "source_badge", _coerce_badge(self.source_badge))
        if not str(self.media_id or "").strip():
            raise ValueError("media_id is required")
        if int(self.timestamp_ms) < 0:
            raise ValueError("timestamp_ms must be >= 0")
        if not str(self.landmark_label or "").strip():
            raise ValueError("landmark_label is required")

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "topic": CLIP_CONTROL_TOPIC,
            "type": self.method,
            "method": self.method,
            "request_id": self.request_id,
            "mediaId": self.media_id,
            "media_id": self.media_id,
            "atMs": int(self.timestamp_ms),
            "timestamp_ms": int(self.timestamp_ms),
            "landmarkLabel": self.landmark_label,
            "landmark_label": self.landmark_label,
            "callout_text": self.callout_text,
            "sourceType": self.source_badge.value,
            "source_badge": self.source_badge.value,
        }
        if self.version is not None:
            payload["version"] = self.version
        if self.sha256 is not None:
            payload["sha256"] = self.sha256
        if self.component_id is not None:
            payload["component_id"] = self.component_id
        if self.asset_handle is not None:
            payload["assetHandle"] = self.asset_handle
        if self.model_revision is not None:
            payload["modelRevision"] = self.model_revision
        return payload

    def to_bytes(self) -> bytes:
        return json.dumps(self.to_dict(), separators=(",", ":")).encode("utf-8")


@dataclass(frozen=True)
class ClipRevokeRPC:
    """`clip.revoke` RPC forcing client tombstone/delete of a revoked clip hash."""

    media_id: str
    sha256: str
    version: str = "unknown"
    reason: str = "revoked_hash"
    tombstone_delete: bool = True
    request_id: str = field(default_factory=lambda: _new_request_id("rpc_revoke"))
    method: str = "clip.revoke"

    def __post_init__(self) -> None:
        if not str(self.media_id or "").strip():
            raise ValueError("media_id is required")
        if not str(self.sha256 or "").strip():
            raise ValueError("sha256 is required")
        if not str(self.version or "").strip():
            raise ValueError("version is required")
        if not str(self.reason or "").strip():
            raise ValueError("reason is required")

    def to_dict(self) -> dict[str, Any]:
        return {
            "topic": CLIP_CONTROL_TOPIC,
            "type": self.method,
            "method": self.method,
            "request_id": self.request_id,
            "mediaId": self.media_id,
            "media_id": self.media_id,
            "version": self.version.strip(),
            "sha256": self.sha256,
            "reason": self.reason.strip(),
            "tombstone_delete": bool(self.tombstone_delete),
        }

    def to_bytes(self) -> bytes:
        return json.dumps(self.to_dict(), separators=(",", ":")).encode("utf-8")


@dataclass(frozen=True)
class ProcedureStepUpdateRPC:
    """`procedure.step_update` RPC keeping the Pixel PM checklist synchronized."""

    procedure_id: str
    step_id: str
    step_index: int
    status: str
    manual_attachment_ref: Optional[str] = None
    isolation_mode: Optional[str] = None
    note: Optional[str] = None
    session_id: Optional[str] = None
    title: Optional[str] = None
    requires_isolation: bool = False
    loto_ref: Optional[str] = None
    request_id: str = field(default_factory=lambda: _new_request_id("rpc_step"))
    method: str = "procedure.step_update"

    def to_dict(self) -> dict[str, Any]:
        mobile_status = normalize_mobile_step_status(self.status)
        effective_session = str(self.session_id or self.procedure_id or "").strip()
        effective_title = str(self.title or self.step_id or self.procedure_id or "").strip()
        effective_loto = (
            self.loto_ref.strip()
            if isinstance(self.loto_ref, str) and self.loto_ref.strip()
            else (
                self.manual_attachment_ref.strip()
                if isinstance(self.manual_attachment_ref, str)
                and self.manual_attachment_ref.strip()
                else None
            )
        )
        return {
            "topic": CLIP_CONTROL_TOPIC,
            "type": self.method,
            "method": self.method,
            "request_id": self.request_id,
            "sessionId": effective_session,
            "stepIndex": int(self.step_index),
            "title": effective_title,
            "requiresIsolation": bool(self.requires_isolation),
            "lotoRef": effective_loto,
            "status": mobile_status,
            "procedure_id": self.procedure_id,
            "step_id": self.step_id,
            "step_index": int(self.step_index),
            "manual_attachment_ref": self.manual_attachment_ref,
            "isolation_mode": self.isolation_mode,
            "note": self.note,
        }

    def to_bytes(self) -> bytes:
        return json.dumps(self.to_dict(), separators=(",", ":")).encode("utf-8")


# ---------------------------------------------------------------------------
# Deterministic Fast-Path Voice Command Parser (no LLM round-trip required)
# ---------------------------------------------------------------------------

_WORD_NUMBERS: dict[str, int] = {
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "ten": 10,
    "fifteen": 15,
    "twenty": 20,
    "thirty": 30,
}

_NUM_TOKEN = r"(\d+|one|two|three|four|five|ten|fifteen|twenty|thirty)"
_CMD_PREFIX = r"^(?:(?:hey|ok|okay)\s+)?(?:mira[,:\s]+)?(?:please\s+)?"
_CMD_SUFFIX = r"(?:\s+please)?\s*[!.,]*$"

_MEDIA_OBJ = r"(?:the\s+)?(?:clip|video|playback)"
_SEC_UNIT = r"s(?:ec(?:ond)?s?)?"

# Anchored explicit playback transport commands only (NEVER matches diagnostic questions
# like "How do I back up the controller configuration?" or "Go back to the wiring diagram").
_SEEK_BACK_RE = re.compile(
    _CMD_PREFIX
    + r"(?:"
    + rf"(?:back\s*up|rewind|go\s+back)(?:\s+{_MEDIA_OBJ})?\s+{_NUM_TOKEN}\s*{_SEC_UNIT}"
    + rf"|(?:back\s*up|rewind)\s+{_MEDIA_OBJ}"
    + r"|rewind"
    + r")"
    + _CMD_SUFFIX,
    re.IGNORECASE,
)
_SEEK_FWD_RE = re.compile(
    _CMD_PREFIX
    + r"(?:"
    + rf"(?:skip\s+ahead|fast\s+forward|go\s+forward)(?:\s+{_MEDIA_OBJ})?"
    + rf"\s+{_NUM_TOKEN}\s*{_SEC_UNIT}"
    + rf"|(?:skip\s+ahead|fast\s+forward)\s+{_MEDIA_OBJ}"
    + r"|fast\s+forward"
    + r")"
    + _CMD_SUFFIX,
    re.IGNORECASE,
)
_PAUSE_CLIP_RE = re.compile(
    _CMD_PREFIX + r"(?:pause|freeze)\s+(?:the\s+)?(?:clip|video|playback)" + _CMD_SUFFIX,
    re.IGNORECASE,
)


def parse_fast_path_clip_command(utterance: str) -> Optional[dict[str, Any]]:
    """Recognize explicit standalone transport commands ('Back up five seconds') without LLM."""
    text = str(utterance or "").strip()
    if not text or "?" in text:
        return None
    m_back = _SEEK_BACK_RE.match(text)
    if m_back:
        raw_num = (m_back.group(1) or "5").strip().lower()
        seconds = _WORD_NUMBERS.get(raw_num, int(raw_num) if raw_num.isdigit() else 5)
        if seconds <= 0:
            return None
        return {"method": "clip.seek_relative", "delta_ms": -int(seconds) * 1000}
    m_fwd = _SEEK_FWD_RE.match(text)
    if m_fwd:
        raw_num = (m_fwd.group(1) or "5").strip().lower()
        seconds = _WORD_NUMBERS.get(raw_num, int(raw_num) if raw_num.isdigit() else 5)
        if seconds <= 0:
            return None
        return {"method": "clip.seek_relative", "delta_ms": int(seconds) * 1000}
    if _PAUSE_CLIP_RE.match(text):
        return {"method": "clip.pause"}
    return None


# ---------------------------------------------------------------------------
# Synchronized Clip RPC Controller
# ---------------------------------------------------------------------------


class ClipRPCController:
    """Publishes typed `mira.clip.control` RPCs and coordinates avatar viewport yield."""

    def __init__(
        self,
        *,
        room: Optional[Any] = None,
        anam_avatar: Optional[AnamAvatarAdapter] = None,
    ) -> None:
        self._room = room
        self._anam_avatar = anam_avatar
        self._active_clip: Optional[ClipPlayRPC] = None
        self._queued_clips: list[ClipPlayRPC] = []
        self._is_playing: bool = False
        self._playback_confirmed: bool = False
        self._pause_pending_delivery: bool = False
        self._pause_last_error: Optional[str] = None
        self._pause_retry_exhausted: bool = False
        self._frozen_landmark: Optional[ClipFreezeLandmarkRPC] = None
        self._revoked_hashes: set[str] = set()
        self._emitted_rpcs: list[dict[str, Any]] = []

    @property
    def room(self) -> Optional[Any]:
        return self._room

    @property
    def anam_avatar(self) -> Optional[AnamAvatarAdapter]:
        return self._anam_avatar

    @property
    def active_clip(self) -> Optional[ClipPlayRPC]:
        return self._active_clip

    @property
    def queued_clips(self) -> tuple[ClipPlayRPC, ...]:
        return tuple(self._queued_clips)

    @property
    def is_playing(self) -> bool:
        return self._is_playing

    @property
    def playback_confirmed(self) -> bool:
        return self._playback_confirmed

    @property
    def pause_pending_delivery(self) -> bool:
        return self._pause_pending_delivery

    @property
    def pause_last_error(self) -> Optional[str]:
        return self._pause_last_error

    @property
    def pause_retry_exhausted(self) -> bool:
        return self._pause_retry_exhausted

    @property
    def needs_pause_sync(self) -> bool:
        return self._is_playing or self._pause_pending_delivery

    def record_pause_failure(self, error: str) -> None:
        self._pause_pending_delivery = True
        self._pause_last_error = str(error or "pause_delivery_failed")

    def mark_pause_retry_exhausted(self) -> None:
        if self._pause_pending_delivery:
            self._pause_retry_exhausted = True

    def mark_pause_pending(self, *, force: bool = False) -> None:
        """Synchronously record local paused desire so retries fire if publish fails/stalls."""
        if self._is_playing or force:
            self._is_playing = False
            self._pause_pending_delivery = True
            self._pause_retry_exhausted = False
            if self._anam_avatar is not None and self._frozen_landmark is None:
                self._anam_avatar.on_equipment_clip_stopped()

    @property
    def frozen_landmark(self) -> Optional[ClipFreezeLandmarkRPC]:
        return self._frozen_landmark

    @property
    def emitted_rpcs(self) -> tuple[dict[str, Any], ...]:
        return tuple(self._emitted_rpcs)

    def bind_room(self, room: Any) -> None:
        self._room = room

    def bind_avatar(self, anam_avatar: Optional[AnamAvatarAdapter]) -> None:
        self._anam_avatar = anam_avatar

    async def _emit(self, rpc: Any) -> dict[str, Any]:
        payload_dict = rpc.to_dict()
        payload_bytes = rpc.to_bytes()
        if self._room is not None:
            await self._room.publish_data(CLIP_CONTROL_TOPIC, payload_bytes, reliable=True)
        self._emitted_rpcs.append(payload_dict)
        return payload_dict

    async def play_clip(
        self,
        *,
        media_id: str,
        version: str,
        sha256: str,
        start_ms: int,
        end_ms: int,
        source_badge: ClipSourceBadge | str = ClipSourceBadge.RECORDED_WALKTHROUGH,
        audio_mode: str = DEFAULT_CLIP_AUDIO_MODE,
        asset_id: Optional[str] = None,
        component_id: Optional[str] = None,
        shot_type: Optional[str] = None,
        approved_date: Optional[str] = None,
        url: Optional[str] = None,
        captions: Sequence[Mapping[str, Any]] = (),
        queue_mode: str = "replace",
        sequence_id: Optional[str] = None,
        sequence_index: Optional[int] = None,
        sequence_length: Optional[int] = None,
        tenant_id: Optional[str] = None,
        site_id: Optional[str] = None,
        shared_oem: bool = False,
    ) -> dict[str, Any]:
        """Emit `clip.play` and automatically yield any enabled Anam avatar."""
        clean_hash = str(sha256 or "").strip().lower()
        if clean_hash in self._revoked_hashes:
            raise ValueError(f"CLIP_REVOKED_HASH: refusing to play revoked hash {sha256!r}")

        rpc = ClipPlayRPC(
            media_id=media_id,
            version=version,
            sha256=sha256,
            start_ms=start_ms,
            end_ms=end_ms,
            source_badge=source_badge,
            audio_mode=audio_mode,
            asset_id=asset_id,
            component_id=component_id,
            shot_type=shot_type,
            approved_date=approved_date,
            url=url,
            captions=normalize_captions(captions),
            queue_mode=queue_mode,
            sequence_id=sequence_id,
            sequence_index=sequence_index,
            sequence_length=sequence_length,
            tenant_id=tenant_id,
            site_id=site_id,
            shared_oem=shared_oem,
        )
        is_enqueue = rpc.queue_mode == "enqueue" and self._active_clip is not None
        if is_enqueue:
            self._queued_clips.append(rpc)
        else:
            self._active_clip = rpc
            self._queued_clips.clear()
            self._is_playing = True
            self._playback_confirmed = False
            self._pause_pending_delivery = False
            self._pause_last_error = None
            self._pause_retry_exhausted = False
            self._frozen_landmark = None
            if self._anam_avatar is not None:
                self._anam_avatar.on_equipment_clip_started(media_id)
        try:
            return await self._emit(rpc)
        except Exception:
            if is_enqueue:
                if self._queued_clips and self._queued_clips[-1] is rpc:
                    self._queued_clips.pop()
            else:
                self._is_playing = False
            raise

    async def seek_relative(
        self,
        delta_ms: int = -5000,
        *,
        media_id: Optional[str] = None,
        version: Optional[str] = None,
        sha256: Optional[str] = None,
        fast_path: bool = True,
        interrupt_narration: bool = True,
    ) -> dict[str, Any]:
        """Emit fast-path `clip.seek_relative` without requiring a full LLM round-trip."""
        effective_media = media_id or (
            self._active_clip.media_id if self._active_clip is not None else None
        )
        effective_version = version or (
            self._active_clip.version
            if self._active_clip is not None and self._active_clip.media_id == effective_media
            else None
        )
        effective_sha256 = sha256 or (
            self._active_clip.sha256
            if self._active_clip is not None and self._active_clip.media_id == effective_media
            else None
        )
        rpc = ClipSeekRelativeRPC(
            delta_ms=int(delta_ms),
            media_id=effective_media,
            version=effective_version,
            sha256=effective_sha256,
            fast_path=fast_path,
            interrupt_narration=interrupt_narration,
        )
        return await self._emit(rpc)

    async def pause_clip(
        self,
        *,
        media_id: Optional[str] = None,
        reason: str = "technician_request",
    ) -> dict[str, Any]:
        """Emit `clip.pause`, keeping `pause_pending_delivery=True` until publish succeeds."""
        effective_media = media_id or (
            self._active_clip.media_id if self._active_clip is not None else None
        )
        rpc = ClipPauseRPC(media_id=effective_media, reason=reason)
        self._is_playing = False
        self._playback_confirmed = False
        self._queued_clips.clear()
        self._pause_pending_delivery = True
        if self._anam_avatar is not None and self._frozen_landmark is None:
            self._anam_avatar.on_equipment_clip_stopped()
        result = await self._emit(rpc)
        self._pause_pending_delivery = False
        self._pause_last_error = None
        self._pause_retry_exhausted = False
        return result

    async def freeze_landmark(
        self,
        *,
        media_id: str,
        timestamp_ms: int,
        landmark_label: str,
        callout_text: str,
        source_badge: ClipSourceBadge | str = ClipSourceBadge.RECORDED_WALKTHROUGH,
        version: Optional[str] = None,
        sha256: Optional[str] = None,
        component_id: Optional[str] = None,
        asset_handle: Optional[str] = None,
        model_revision: Optional[str] = None,
    ) -> dict[str, Any]:
        """Emit `clip.freeze_landmark` keeping equipment footage owning the viewport."""
        effective_version = version or (
            self._active_clip.version
            if self._active_clip is not None and self._active_clip.media_id == media_id
            else None
        )
        effective_sha256 = sha256 or (
            self._active_clip.sha256
            if self._active_clip is not None and self._active_clip.media_id == media_id
            else None
        )
        rpc = ClipFreezeLandmarkRPC(
            media_id=media_id,
            timestamp_ms=timestamp_ms,
            landmark_label=landmark_label,
            callout_text=callout_text,
            source_badge=source_badge,
            version=effective_version,
            sha256=effective_sha256,
            component_id=component_id,
            asset_handle=asset_handle,
            model_revision=model_revision,
        )
        self._is_playing = False
        self._playback_confirmed = False
        self._queued_clips.clear()
        self._pause_pending_delivery = False
        self._pause_last_error = None
        self._pause_retry_exhausted = False
        self._frozen_landmark = rpc
        if self._anam_avatar is not None:
            self._anam_avatar.on_equipment_clip_started(media_id)
        return await self._emit(rpc)

    async def revoke_clip(
        self,
        *,
        media_id: str,
        sha256: str,
        version: str = "unknown",
        reason: str = "revoked_hash",
    ) -> dict[str, Any]:
        """Emit `clip.revoke` forcing client tombstone/delete and clearing active clip."""
        clean_hash = str(sha256 or "").strip().lower()
        if clean_hash:
            self._revoked_hashes.add(clean_hash)
        self._queued_clips = [
            q
            for q in self._queued_clips
            if q.media_id != media_id and q.sha256.strip().lower() != clean_hash
        ]
        if self._active_clip is not None and (
            self._active_clip.media_id == media_id
            or self._active_clip.sha256.strip().lower() == clean_hash
        ):
            self._active_clip = None
            self._queued_clips.clear()
            self._is_playing = False
            self._playback_confirmed = False
            self._pause_pending_delivery = False
            self._pause_last_error = None
            self._pause_retry_exhausted = False
            self._frozen_landmark = None
            if self._anam_avatar is not None:
                self._anam_avatar.on_equipment_clip_stopped()
        rpc = ClipRevokeRPC(
            media_id=media_id,
            sha256=sha256,
            version=version,
            reason=reason,
            tombstone_delete=True,
        )
        return await self._emit(rpc)

    async def update_procedure_step(
        self,
        *,
        procedure_id: str,
        step_id: str,
        step_index: int,
        status: str,
        manual_attachment_ref: Optional[str] = None,
        isolation_mode: Optional[str] = None,
        note: Optional[str] = None,
        session_id: Optional[str] = None,
        title: Optional[str] = None,
        requires_isolation: bool = False,
        loto_ref: Optional[str] = None,
    ) -> dict[str, Any]:
        """Emit `procedure.step_update` to keep mobile checklist state synchronized."""
        rpc = ProcedureStepUpdateRPC(
            procedure_id=procedure_id,
            step_id=step_id,
            step_index=step_index,
            status=status,
            manual_attachment_ref=manual_attachment_ref,
            isolation_mode=isolation_mode,
            note=note,
            session_id=session_id,
            title=title,
            requires_isolation=requires_isolation,
            loto_ref=loto_ref,
        )
        return await self._emit(rpc)
