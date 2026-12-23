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
from typing import Any, Optional

from mira_voice.integrated.anam_avatar import AnamAvatarAdapter

CLIP_CONTROL_TOPIC = "mira.clip.control"
DEFAULT_CLIP_AUDIO_MODE = "ducked_for_narration"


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

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "topic": CLIP_CONTROL_TOPIC,
            "method": self.method,
            "request_id": self.request_id,
            "media_id": self.media_id,
            "version": self.version,
            "sha256": self.sha256,
            "start_ms": int(self.start_ms),
            "end_ms": int(self.end_ms),
            "source_badge": self.source_badge.value,
            "audio_mode": self.audio_mode,
        }
        if self.asset_id is not None:
            payload["asset_id"] = self.asset_id
        if self.component_id is not None:
            payload["component_id"] = self.component_id
        if self.shot_type is not None:
            payload["shot_type"] = self.shot_type
        return payload

    def to_bytes(self) -> bytes:
        return json.dumps(self.to_dict(), separators=(",", ":")).encode("utf-8")


@dataclass(frozen=True)
class ClipSeekRelativeRPC:
    """`clip.seek_relative` fast-path RPC (e.g. `-5000` ms for 'Back up five seconds')."""

    delta_ms: int
    media_id: Optional[str] = None
    fast_path: bool = True
    interrupt_narration: bool = True
    request_id: str = field(default_factory=lambda: _new_request_id("rpc_seek"))
    method: str = "clip.seek_relative"

    def __post_init__(self) -> None:
        if int(self.delta_ms) == 0:
            raise ValueError("delta_ms must be non-zero")

    def to_dict(self) -> dict[str, Any]:
        return {
            "topic": CLIP_CONTROL_TOPIC,
            "method": self.method,
            "request_id": self.request_id,
            "delta_ms": int(self.delta_ms),
            "media_id": self.media_id,
            "fast_path": bool(self.fast_path),
            "interrupt_narration": bool(self.interrupt_narration),
        }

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
    component_id: Optional[str] = None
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
            "method": self.method,
            "request_id": self.request_id,
            "media_id": self.media_id,
            "timestamp_ms": int(self.timestamp_ms),
            "landmark_label": self.landmark_label,
            "callout_text": self.callout_text,
            "source_badge": self.source_badge.value,
        }
        if self.component_id is not None:
            payload["component_id"] = self.component_id
        return payload

    def to_bytes(self) -> bytes:
        return json.dumps(self.to_dict(), separators=(",", ":")).encode("utf-8")


@dataclass(frozen=True)
class ClipRevokeRPC:
    """`clip.revoke` RPC forcing client tombstone/delete of a revoked clip hash."""

    media_id: str
    sha256: str
    reason: str = "revoked_hash"
    tombstone_delete: bool = True
    request_id: str = field(default_factory=lambda: _new_request_id("rpc_revoke"))
    method: str = "clip.revoke"

    def __post_init__(self) -> None:
        if not str(self.media_id or "").strip():
            raise ValueError("media_id is required")
        if not str(self.sha256 or "").strip():
            raise ValueError("sha256 is required")

    def to_dict(self) -> dict[str, Any]:
        return {
            "topic": CLIP_CONTROL_TOPIC,
            "method": self.method,
            "request_id": self.request_id,
            "media_id": self.media_id,
            "sha256": self.sha256,
            "reason": self.reason,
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
    request_id: str = field(default_factory=lambda: _new_request_id("rpc_step"))
    method: str = "procedure.step_update"

    def to_dict(self) -> dict[str, Any]:
        return {
            "topic": CLIP_CONTROL_TOPIC,
            "method": self.method,
            "request_id": self.request_id,
            "procedure_id": self.procedure_id,
            "step_id": self.step_id,
            "step_index": int(self.step_index),
            "status": self.status,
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

_SEEK_BACK_RE = re.compile(
    r"\b(?:back\s*up|rewind|go\s+back)\s+(?:(\d+|one|two|three|four|five|ten|fifteen|twenty|thirty)\s*s(?:ec(?:ond)?s?)?)?",
    re.IGNORECASE,
)
_SEEK_FWD_RE = re.compile(
    r"\b(?:skip\s+ahead|fast\s+forward|go\s+forward)\s+(?:(\d+|one|two|three|four|five|ten|fifteen|twenty|thirty)\s*s(?:ec(?:ond)?s?)?)?",
    re.IGNORECASE,
)


def parse_fast_path_clip_command(utterance: str) -> Optional[dict[str, Any]]:
    """Recognize low-latency transport commands ('Back up five seconds') without LLM."""
    text = str(utterance or "").strip()
    if not text:
        return None
    m_back = _SEEK_BACK_RE.search(text)
    if m_back:
        raw_num = (m_back.group(1) or "5").strip().lower()
        seconds = _WORD_NUMBERS.get(raw_num, int(raw_num) if raw_num.isdigit() else 5)
        return {"method": "clip.seek_relative", "delta_ms": -int(seconds) * 1000}
    m_fwd = _SEEK_FWD_RE.search(text)
    if m_fwd:
        raw_num = (m_fwd.group(1) or "5").strip().lower()
        seconds = _WORD_NUMBERS.get(raw_num, int(raw_num) if raw_num.isdigit() else 5)
        return {"method": "clip.seek_relative", "delta_ms": int(seconds) * 1000}
    if re.search(r"\b(pause|freeze)\s+(the\s+)?(clip|video)\b", text, re.IGNORECASE):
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
        self._is_playing: bool = False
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
    def is_playing(self) -> bool:
        return self._is_playing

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
        self._emitted_rpcs.append(payload_dict)
        if self._room is not None:
            await self._room.publish_data(CLIP_CONTROL_TOPIC, payload_bytes, reliable=True)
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
        )
        self._active_clip = rpc
        self._is_playing = True
        self._frozen_landmark = None
        if self._anam_avatar is not None:
            self._anam_avatar.on_equipment_clip_started(media_id)
        return await self._emit(rpc)

    async def seek_relative(
        self,
        delta_ms: int = -5000,
        *,
        media_id: Optional[str] = None,
        fast_path: bool = True,
        interrupt_narration: bool = True,
    ) -> dict[str, Any]:
        """Emit fast-path `clip.seek_relative` without requiring a full LLM round-trip."""
        effective_media = media_id or (
            self._active_clip.media_id if self._active_clip is not None else None
        )
        rpc = ClipSeekRelativeRPC(
            delta_ms=int(delta_ms),
            media_id=effective_media,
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
        """Emit `clip.pause` and notify avatar adapter that active playback paused."""
        effective_media = media_id or (
            self._active_clip.media_id if self._active_clip is not None else None
        )
        rpc = ClipPauseRPC(media_id=effective_media, reason=reason)
        self._is_playing = False
        if self._anam_avatar is not None and self._frozen_landmark is None:
            self._anam_avatar.on_equipment_clip_stopped()
        return await self._emit(rpc)

    async def freeze_landmark(
        self,
        *,
        media_id: str,
        timestamp_ms: int,
        landmark_label: str,
        callout_text: str,
        source_badge: ClipSourceBadge | str = ClipSourceBadge.RECORDED_WALKTHROUGH,
        component_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Emit `clip.freeze_landmark` keeping equipment footage owning the viewport."""
        rpc = ClipFreezeLandmarkRPC(
            media_id=media_id,
            timestamp_ms=timestamp_ms,
            landmark_label=landmark_label,
            callout_text=callout_text,
            source_badge=source_badge,
            component_id=component_id,
        )
        self._is_playing = False
        self._frozen_landmark = rpc
        if self._anam_avatar is not None:
            self._anam_avatar.on_equipment_clip_started(media_id)
        return await self._emit(rpc)

    async def revoke_clip(
        self,
        *,
        media_id: str,
        sha256: str,
        reason: str = "revoked_hash",
    ) -> dict[str, Any]:
        """Emit `clip.revoke` forcing client tombstone/delete and clearing active clip."""
        clean_hash = str(sha256 or "").strip().lower()
        if clean_hash:
            self._revoked_hashes.add(clean_hash)
        if self._active_clip is not None and (
            self._active_clip.media_id == media_id
            or self._active_clip.sha256.strip().lower() == clean_hash
        ):
            self._active_clip = None
            self._is_playing = False
            self._frozen_landmark = None
            if self._anam_avatar is not None:
                self._anam_avatar.on_equipment_clip_stopped()
        rpc = ClipRevokeRPC(
            media_id=media_id,
            sha256=sha256,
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
        )
        return await self._emit(rpc)
