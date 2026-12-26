"""Optional, Default-OFF Anam Avatar Adapter for Integrated MIRA LiveKit Sessions.

Safety, compliance, and cost invariants:
- `MIRA_AVATAR_PROVIDER` defaults strictly to `"none"` (zero import cost, zero runtime
  dependency on `livekit-plugins-anam`, zero extra spend when disabled).
- When `MIRA_AVATAR_PROVIDER="anam"`, configuration fails closed if `ANAM_API_KEY` or
  `ANAM_AVATAR_ID` is missing, or if `show_ai_avatar_disclosure` is disabled.
- Enforces `show_ai_avatar_disclosure=True` (EU AI Act Art. 50 burnt-in disclosure
  watermark) and `auto_hide_during_equipment_clip=True` (automatically yields/hides
  the avatar whenever `clip.play` is active so verified equipment footage owns the
  Pixel viewport).
- Records documented 480 ms audio start buffer metadata (`ANAM_AUDIO_START_BUFFER_MS`).
- Tracks deterministic `AvatarSessionState` transitions:
  `hidden_by_default` -> `idle_presenter` -> `yielded_for_equipment_clip` -> `stopped_on_hold`.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import os
from dataclasses import dataclass
from enum import Enum
from typing import Any, Callable, Mapping, Optional

logger = logging.getLogger(__name__)

DEFAULT_AVATAR_PROVIDER = "none"
ALLOWED_AVATAR_PROVIDERS: frozenset[str] = frozenset({"none", "anam"})
ANAM_AUDIO_START_BUFFER_MS = 480
DEFAULT_AVATAR_STOP_TIMEOUT_S = 0.25
EU_AI_ACT_ART50_WATERMARK = "AI Avatar — Synthetic Presenter (EU AI Act Art. 50)"

_FALSY = frozenset({"0", "false", "no", "off"})


def _parse_bool_default_true(raw: Optional[str]) -> bool:
    if raw is None:
        return True
    return raw.strip().lower() not in _FALSY


class AvatarSessionState(str, Enum):
    """Deterministic lifecycle state of the optional Anam avatar viewport presenter."""

    HIDDEN_BY_DEFAULT = "hidden_by_default"
    IDLE_PRESENTER = "idle_presenter"
    YIELDED_FOR_EQUIPMENT_CLIP = "yielded_for_equipment_clip"
    STOPPED_ON_HOLD = "stopped_on_hold"


@dataclass(frozen=True)
class AnamAvatarConfig:
    """Validated, fail-closed configuration for optional Anam avatar integration."""

    provider: str = DEFAULT_AVATAR_PROVIDER
    api_key: Optional[str] = None
    avatar_id: Optional[str] = None
    avatar_name: str = "MIRA"
    show_ai_avatar_disclosure: bool = True
    auto_hide_during_equipment_clip: bool = True
    audio_start_buffer_ms: int = ANAM_AUDIO_START_BUFFER_MS

    def __post_init__(self) -> None:
        norm_provider = str(self.provider or DEFAULT_AVATAR_PROVIDER).strip().lower()
        if norm_provider not in ALLOWED_AVATAR_PROVIDERS:
            raise ValueError(
                f"UNSUPPORTED_AVATAR_PROVIDER: got {self.provider!r}; "
                f"expected one of {sorted(ALLOWED_AVATAR_PROVIDERS)}"
            )
        if norm_provider != self.provider:
            object.__setattr__(self, "provider", norm_provider)

        if int(self.audio_start_buffer_ms) < 0:
            raise ValueError(
                f"audio_start_buffer_ms must be >= 0; got {self.audio_start_buffer_ms!r}"
            )

        if norm_provider == "anam":
            clean_key = (self.api_key or "").strip()
            clean_avatar_id = (self.avatar_id or "").strip()
            if not clean_key:
                raise ValueError(
                    "ANAM_API_KEY_REQUIRED: ANAM_API_KEY must be set when "
                    "MIRA_AVATAR_PROVIDER='anam'"
                )
            if not clean_avatar_id:
                raise ValueError(
                    "ANAM_AVATAR_ID_REQUIRED: ANAM_AVATAR_ID must be set when "
                    "MIRA_AVATAR_PROVIDER='anam'"
                )
            if self.show_ai_avatar_disclosure is not True:
                raise ValueError(
                    "EU_AI_ACT_ART50_DISCLOSURE_REQUIRED: show_ai_avatar_disclosure is "
                    "locked True for Anam avatar sessions"
                )
            object.__setattr__(self, "api_key", clean_key)
            object.__setattr__(self, "avatar_id", clean_avatar_id)

    @property
    def enabled(self) -> bool:
        return self.provider == "anam"

    @classmethod
    def from_env(cls, env: Optional[Mapping[str, str]] = None) -> AnamAvatarConfig:
        """Load and strictly validate AnamAvatarConfig from environment variables."""
        source = os.environ if env is None else env
        provider = (source.get("MIRA_AVATAR_PROVIDER") or DEFAULT_AVATAR_PROVIDER).strip().lower()
        api_key = (source.get("ANAM_API_KEY") or "").strip() or None
        avatar_id = (source.get("ANAM_AVATAR_ID") or "").strip() or None
        avatar_name = (source.get("ANAM_AVATAR_NAME") or "MIRA").strip() or "MIRA"
        show_disclosure = _parse_bool_default_true(source.get("MIRA_AVATAR_SHOW_DISCLOSURE"))
        auto_hide = _parse_bool_default_true(source.get("MIRA_AVATAR_AUTO_HIDE_DURING_CLIP"))
        raw_buf = (source.get("MIRA_AVATAR_AUDIO_START_BUFFER_MS") or "").strip()
        audio_start_buffer_ms = int(raw_buf) if raw_buf else ANAM_AUDIO_START_BUFFER_MS

        return cls(
            provider=provider,
            api_key=api_key,
            avatar_id=avatar_id,
            avatar_name=avatar_name,
            show_ai_avatar_disclosure=show_disclosure,
            auto_hide_during_equipment_clip=auto_hide,
            audio_start_buffer_ms=audio_start_buffer_ms,
        )

    def safe_metadata(self) -> dict[str, Any]:
        """Return non-secret compliance & timing metadata (never exposes `api_key`)."""
        return {
            "provider": self.provider,
            "enabled": self.enabled,
            "avatar_id": self.avatar_id if self.enabled else None,
            "avatar_name": self.avatar_name if self.enabled else None,
            "show_ai_avatar_disclosure": self.show_ai_avatar_disclosure,
            "disclosure_watermark": EU_AI_ACT_ART50_WATERMARK if self.enabled else None,
            "auto_hide_during_equipment_clip": self.auto_hide_during_equipment_clip,
            "audio_start_buffer_ms": self.audio_start_buffer_ms,
        }


def _default_anam_plugin_importer() -> Any:
    from livekit.plugins import anam

    return anam


class AnamAvatarAdapter:
    """Lazy, optional Anam avatar session controller with deterministic viewport yield."""

    def __init__(
        self,
        config: Optional[AnamAvatarConfig] = None,
        *,
        stop_timeout_s: float = DEFAULT_AVATAR_STOP_TIMEOUT_S,
        _plugin_importer: Optional[Callable[[], Any]] = None,
    ) -> None:
        self._config = config or AnamAvatarConfig()
        self._stop_timeout_s = max(0.01, float(stop_timeout_s))
        self._plugin_importer = _plugin_importer or _default_anam_plugin_importer
        self._state: AvatarSessionState = AvatarSessionState.HIDDEN_BY_DEFAULT
        self._state_history: list[AvatarSessionState] = [AvatarSessionState.HIDDEN_BY_DEFAULT]
        self._active_clip_media_id: Optional[str] = None
        self._sdk_avatar_session: Optional[Any] = None
        self._last_hold_reason: Optional[str] = None
        self._last_stop_timed_out: bool = False

    @property
    def config(self) -> AnamAvatarConfig:
        return self._config

    @property
    def enabled(self) -> bool:
        return self._config.enabled

    @property
    def avatar_session_state(self) -> AvatarSessionState:
        return self._state

    @property
    def state_history(self) -> tuple[AvatarSessionState, ...]:
        return tuple(self._state_history)

    @property
    def active_clip_media_id(self) -> Optional[str]:
        return self._active_clip_media_id

    @property
    def is_visible(self) -> bool:
        return self._config.enabled and self._state == AvatarSessionState.IDLE_PRESENTER

    @property
    def viewport_owner(self) -> str:
        if self._state == AvatarSessionState.STOPPED_ON_HOLD:
            return "safety_hold"
        if self._state == AvatarSessionState.YIELDED_FOR_EQUIPMENT_CLIP:
            return "equipment_clip"
        if self._state == AvatarSessionState.IDLE_PRESENTER and self._config.enabled:
            return "ai_avatar"
        if self._active_clip_media_id is not None:
            return "equipment_clip"
        return "audio_only_or_field_sheet"

    def _transition(self, target: AvatarSessionState) -> AvatarSessionState:
        if target != self._state:
            self._state = target
            self._state_history.append(target)
        return self._state

    def activate_presenter(self) -> AvatarSessionState:
        """Transition from `hidden_by_default` to `idle_presenter` when Anam is enabled."""
        if not self._config.enabled:
            return self._state
        if self._state == AvatarSessionState.STOPPED_ON_HOLD:
            return self._state
        if self._active_clip_media_id is not None and self._config.auto_hide_during_equipment_clip:
            return self._transition(AvatarSessionState.YIELDED_FOR_EQUIPMENT_CLIP)
        return self._transition(AvatarSessionState.IDLE_PRESENTER)

    def on_equipment_clip_started(self, media_id: str) -> AvatarSessionState:
        """Yield/hide avatar so verified equipment footage owns the Pixel viewport."""
        self._active_clip_media_id = str(media_id or "").strip() or "unknown_clip"
        if not self._config.enabled:
            return self._state
        if self._state == AvatarSessionState.STOPPED_ON_HOLD:
            return self._state
        if self._config.auto_hide_during_equipment_clip:
            return self._transition(AvatarSessionState.YIELDED_FOR_EQUIPMENT_CLIP)
        return self._state

    def on_equipment_clip_stopped(self) -> AvatarSessionState:
        """Release viewport yield after equipment clip finishes/pauses (if not on hold)."""
        self._active_clip_media_id = None
        if not self._config.enabled:
            return self._state
        if self._state == AvatarSessionState.YIELDED_FOR_EQUIPMENT_CLIP:
            return self._transition(AvatarSessionState.IDLE_PRESENTER)
        return self._state

    def stop_on_hold(self, *, reason: str = "safety_hold") -> AvatarSessionState:
        """Immediately hide/stop avatar on safety hold or suppression."""
        self._last_hold_reason = reason
        if self._config.enabled or self._state != AvatarSessionState.HIDDEN_BY_DEFAULT:
            return self._transition(AvatarSessionState.STOPPED_ON_HOLD)
        return self._state

    def clear_hold(self) -> AvatarSessionState:
        """Return from `stopped_on_hold` to `hidden_by_default` (never auto-pops avatar)."""
        self._last_hold_reason = None
        if self._state == AvatarSessionState.STOPPED_ON_HOLD:
            return self._transition(AvatarSessionState.HIDDEN_BY_DEFAULT)
        return self._state

    @staticmethod
    async def _teardown_sdk_handle(sess: Any) -> None:
        """Invoke best-effort buffer clear + close on an Anam AvatarSession handle."""
        for clear_name in ("clear_buffer", "interrupt"):
            clear_fn = getattr(sess, clear_name, None)
            if callable(clear_fn):
                res = clear_fn()
                if inspect.isawaitable(res):
                    await res
                break
        for stop_name in ("stop", "aclose", "close"):
            stop_fn = getattr(sess, stop_name, None)
            if callable(stop_fn):
                res = stop_fn()
                if inspect.isawaitable(res):
                    await res
                break

    async def stop_sdk_session_bounded(
        self,
        *,
        reason: str = "user_stop",
        timeout_s: Optional[float] = None,
    ) -> dict[str, Any]:
        """Synchronously hold/hide & detach SDK avatar, then bound teardown to avoid #8469 lockups.

        LiveKit #8469: a stalled avatar output stream can block teardown or lock an
        AgentSession in `thinking`. By transitioning to `STOPPED_ON_HOLD` and detaching
        `self._sdk_avatar_session` BEFORE any `await`, and bounding any SDK close/clear
        calls with `asyncio.wait_for`, Stop and safety holds always complete promptly.
        """
        self.stop_on_hold(reason=reason)
        sess = self._sdk_avatar_session
        self._sdk_avatar_session = None

        if sess is None:
            return {
                "stopped": True,
                "had_sdk_session": False,
                "timed_out": False,
                "error": None,
                "avatar_session_state": self._state.value,
            }

        eff_timeout = self._stop_timeout_s if timeout_s is None else max(0.01, float(timeout_s))
        timed_out = False
        error: Optional[str] = None
        try:
            await asyncio.wait_for(self._teardown_sdk_handle(sess), timeout=eff_timeout)
        except asyncio.TimeoutError:
            timed_out = True
            self._last_stop_timed_out = True
            logger.warning(
                "Anam avatar SDK teardown timed out after %.2fs (reason=%s); "
                "detached session handle to prevent LiveKit #8469 thinking-state freeze",
                eff_timeout,
                reason,
            )
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
            logger.warning(
                "Anam avatar SDK teardown failed (reason=%s): %s",
                reason,
                error,
                exc_info=True,
            )

        return {
            "stopped": True,
            "had_sdk_session": True,
            "timed_out": timed_out,
            "error": error,
            "avatar_session_state": self._state.value,
        }

    async def start_sdk_session(self, sdk_session: Any, sdk_room: Any) -> Optional[Any]:
        """Lazily import `livekit.plugins.anam` and attach avatar ONLY when enabled."""
        if not self._config.enabled:
            return None
        if self._state == AvatarSessionState.STOPPED_ON_HOLD:
            return None

        try:
            anam_mod = self._plugin_importer()
        except ImportError as exc:
            raise RuntimeError(
                "LIVEKIT_ANAM_PLUGIN_NOT_INSTALLED: install `livekit-plugins-anam` "
                "or set MIRA_AVATAR_PROVIDER=none"
            ) from exc

        persona_cls = getattr(anam_mod, "PersonaConfig", None)
        avatar_session_cls = getattr(anam_mod, "AvatarSession", None)
        if persona_cls is None or avatar_session_cls is None:
            raise RuntimeError("LIVEKIT_ANAM_PLUGIN_INVALID: missing PersonaConfig/AvatarSession")

        persona = persona_cls(
            name=self._config.avatar_name,
            avatarId=self._config.avatar_id,
        )
        avatar_session = avatar_session_cls(
            persona_config=persona,
            api_key=self._config.api_key,
        )
        start_res = avatar_session.start(sdk_session, room=sdk_room)
        if inspect.isawaitable(start_res):
            await start_res

        # Guard against a Stop or safety hold arriving while avatar startup awaited.
        if self._state == AvatarSessionState.STOPPED_ON_HOLD:
            self._sdk_avatar_session = avatar_session
            await self.stop_sdk_session_bounded(reason="stopped_during_avatar_start")
            return None

        self._sdk_avatar_session = avatar_session
        self.activate_presenter()
        logger.info(
            "Anam avatar started (avatar_id=%s, audio_start_buffer_ms=%d, disclosure=%s)",
            self._config.avatar_id,
            self._config.audio_start_buffer_ms,
            self._config.show_ai_avatar_disclosure,
        )
        return avatar_session

    def status_snapshot(self) -> dict[str, Any]:
        """Return safe status payload for telemetry, Field Sheet, and tests."""
        meta = self._config.safe_metadata()
        meta.update(
            {
                "avatar_session_state": self._state.value,
                "is_visible": self.is_visible,
                "viewport_owner": self.viewport_owner,
                "active_clip_media_id": self._active_clip_media_id,
                "last_hold_reason": self._last_hold_reason,
                "sdk_session_active": self._sdk_avatar_session is not None,
                "last_stop_timed_out": self._last_stop_timed_out,
                "state_history": [s.value for s in self._state_history],
            }
        )
        return meta
