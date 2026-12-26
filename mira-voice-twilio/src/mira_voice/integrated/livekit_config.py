"""Zero-training Paid Tier & Vertex AI configuration guard for Gemini Live + LiveKit.

Enforces fail-closed invariants for industrial field-service voice + selective vision:
- Allowlisted paid Gemini Live models only (`gemini-4-live`, `gemini-live-1`, `gemini-3.8-live`).
- Free Tier is strictly prohibited in live mode (`MIRA_OFFLINE_ONLY=0`) unless
  `MIRA_GEMINI_PAID_TIER_CONFIRMED=1` is explicitly set (`ValueError("FREE_TIER_PROHIBITED")`).
- Vertex AI mode (`MIRA_GEMINI_USE_VERTEX=1`) validates `GOOGLE_CLOUD_PROJECT`,
  `GOOGLE_CLOUD_LOCATION` (default `"us-central1"`), and enforces Vertex-GA model
  `gemini-3.8-live` unless `MIRA_ALLOW_PREVIEW_VERTEX=1`.
- Locks `disable_session_resumption=True`, `store_developer_logs=False`, and
  `context_window_compression=True` (lifts Gemini Live's 2-minute audio+video ceiling).
- Enforces `thinking_level="minimal"` whenever `tool_response_scheduling` or `BLOCKING`
  tools are enabled, and caps video sampling at `<= 1.0 FPS` speaking / `0.0 FPS` silent.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any, Literal, Mapping, Optional

from mira_voice.integrated.anam_avatar import AnamAvatarConfig

ALLOWED_GEMINI_LIVE_MODELS: frozenset[str] = frozenset(
    {"gemini-4-live", "gemini-live-1", "gemini-3.8-live"}
)
VERTEX_GA_MODELS: frozenset[str] = frozenset({"gemini-3.8-live"})
MODELS_SUPPORTING_THINKING_LEVEL: frozenset[str] = frozenset({"gemini-4-live", "gemini-live-1"})
ALLOWED_PRIVACY_MODES: frozenset[str] = frozenset({"paid_zero_training", "strict_zdr"})
ALLOWED_THINKING_LEVELS: frozenset[str] = frozenset({"minimal", "low", "medium", "high"})
ALLOWED_TOOL_BEHAVIORS: frozenset[str] = frozenset({"NON_BLOCKING", "BLOCKING"})
ALLOWED_TOOL_RESPONSE_SCHEDULING: frozenset[str] = frozenset({"WHEN_IDLE", "SILENT", "INTERRUPT"})

DEFAULT_GEMINI_LIVE_MODEL = "gemini-4-live"
DEFAULT_VERTEX_LOCATION = "us-central1"
DEFAULT_MAX_DURATION_SECONDS = 660.0
DEFAULT_VOICE = "Puck"
DEFAULT_PRIVACY_MODE: Literal["paid_zero_training", "strict_zdr"] = "paid_zero_training"
MAX_SPEAKING_FPS = 1.0

_TRUTHY = frozenset({"1", "true", "yes", "on"})
_FALSY = frozenset({"0", "false", "no", "off"})


def _parse_bool_default_false(raw: Optional[str]) -> bool:
    if raw is None:
        return False
    return raw.strip().lower() in _TRUTHY


def _parse_bool_default_true(raw: Optional[str]) -> bool:
    if raw is None:
        return True
    return raw.strip().lower() not in _FALSY


@dataclass(frozen=True)
class GeminiLiveConfig:
    """Validated, fail-closed configuration for Gemini Live via LiveKit Agents."""

    model: str = DEFAULT_GEMINI_LIVE_MODEL
    use_vertex: bool = False
    vertex_project: Optional[str] = None
    vertex_location: str = DEFAULT_VERTEX_LOCATION
    allow_preview_vertex: bool = False
    paid_tier_confirmed: bool = False
    offline_only: bool = True
    privacy_mode: Literal["paid_zero_training", "strict_zdr"] = DEFAULT_PRIVACY_MODE
    disable_session_resumption: bool = True
    store_developer_logs: bool = False
    context_window_compression: bool = True
    thinking_level: str = "minimal"
    tool_behavior: str = "NON_BLOCKING"
    tool_response_scheduling: Optional[str] = "WHEN_IDLE"
    speaking_fps: float = 1.0
    silent_fps: float = 0.0
    max_duration_seconds: float = DEFAULT_MAX_DURATION_SECONDS
    voice: str = DEFAULT_VOICE
    api_key: Optional[str] = None
    avatar: AnamAvatarConfig = field(default_factory=AnamAvatarConfig)

    def __post_init__(self) -> None:
        # 0. Honest privacy-mode guard (strict_zdr fails closed until SDK + Vertex ZDR support it).
        norm_privacy = str(self.privacy_mode or "").strip().lower()
        if norm_privacy not in ALLOWED_PRIVACY_MODES:
            raise ValueError(
                f"Unsupported privacy_mode {self.privacy_mode!r}; "
                f"expected one of {sorted(ALLOWED_PRIVACY_MODES)}"
            )
        if norm_privacy != self.privacy_mode:
            object.__setattr__(self, "privacy_mode", norm_privacy)
        if norm_privacy == "strict_zdr":
            raise ValueError(
                "STRICT_ZDR_UNAVAILABLE: strict zero-data-retention is unavailable because "
                "(a) Gemini Developer API Paid Tier retains 55-day abuse logs and 12h evicted "
                "implicit cache SSD, and (b) livekit-plugins-google==1.9.6 unconditionally "
                "sends sessionResumption={} on wire. Use privacy_mode='paid_zero_training' "
                "or wait for an SDK/transport without unconditional session resumption plus "
                "an approved Vertex AI ZDR exemption."
            )

        # 1. Fail-closed Paid Tier guard in live mode.
        if not self.offline_only and not self.paid_tier_confirmed:
            raise ValueError("FREE_TIER_PROHIBITED")

        # 2. Allowlisted Gemini Live models only.
        if self.model not in ALLOWED_GEMINI_LIVE_MODELS:
            allowed = ", ".join(sorted(ALLOWED_GEMINI_LIVE_MODELS))
            raise ValueError(
                f"Model {self.model!r} is not in allowlisted paid Gemini Live models ({allowed})"
            )

        # 3. Vertex AI configuration & GA model guard.
        if self.use_vertex:
            if not self.vertex_project or not self.vertex_project.strip():
                raise ValueError(
                    "vertex_project (GOOGLE_CLOUD_PROJECT) is required when use_vertex=True"
                )
            if not self.vertex_location or not self.vertex_location.strip():
                raise ValueError(
                    "vertex_location (GOOGLE_CLOUD_LOCATION) is required when use_vertex=True"
                )
            if self.model not in VERTEX_GA_MODELS and not self.allow_preview_vertex:
                ga_list = ", ".join(sorted(VERTEX_GA_MODELS))
                raise ValueError(
                    f"Vertex AI enforces GA model ({ga_list}); got {self.model!r}. "
                    "Set MIRA_ALLOW_PREVIEW_VERTEX=1 to explicitly allow preview Vertex models."
                )

        # 4. Locked policy & 2-minute video ceiling compression invariants.
        if self.disable_session_resumption is not True:
            raise ValueError(
                "disable_session_resumption is locked True to prevent server-side state retention"
            )
        if self.store_developer_logs is not False:
            raise ValueError("store_developer_logs is locked False (paid zero-training posture)")
        if self.context_window_compression is not True:
            raise ValueError(
                "context_window_compression is locked True to lift the 2-minute audio+video ceiling"
            )

        # 5. Thinking level & tool scheduling compatibility guard.
        norm_thinking = self.thinking_level.strip().lower()
        if norm_thinking not in ALLOWED_THINKING_LEVELS:
            raise ValueError(f"Unsupported thinking_level: {self.thinking_level!r}")
        if norm_thinking != self.thinking_level:
            object.__setattr__(self, "thinking_level", norm_thinking)

        norm_behavior = self.tool_behavior.strip().upper()
        if norm_behavior not in ALLOWED_TOOL_BEHAVIORS:
            raise ValueError(f"Unsupported tool_behavior: {self.tool_behavior!r}")
        if norm_behavior != self.tool_behavior:
            object.__setattr__(self, "tool_behavior", norm_behavior)

        if self.tool_response_scheduling is not None:
            norm_sched = self.tool_response_scheduling.strip().upper()
            if norm_sched not in ALLOWED_TOOL_RESPONSE_SCHEDULING:
                raise ValueError(
                    f"Unsupported tool_response_scheduling: {self.tool_response_scheduling!r}"
                )
            if norm_sched != self.tool_response_scheduling:
                object.__setattr__(self, "tool_response_scheduling", norm_sched)
            if self.thinking_level != "minimal":
                raise ValueError(
                    "tool_response_scheduling requires thinking_level='minimal' on Gemini Live "
                    f"(got thinking_level={self.thinking_level!r}, "
                    f"scheduling={self.tool_response_scheduling!r})"
                )

        if self.tool_behavior == "BLOCKING" and self.thinking_level != "minimal":
            raise ValueError(
                "BLOCKING tool_behavior requires thinking_level='minimal' on Gemini Live"
            )

        # 6. Video FPS & budget watchdog bounds.
        if not (0.0 < float(self.speaking_fps) <= MAX_SPEAKING_FPS):
            raise ValueError(
                f"speaking_fps must be in (0.0, {MAX_SPEAKING_FPS}]; got {self.speaking_fps!r}"
            )
        if float(self.silent_fps) != 0.0:
            raise ValueError(
                f"silent_fps must be 0.0 (zero video tokens burned while silent); "
                f"got {self.silent_fps!r}"
            )
        if float(self.max_duration_seconds) <= 0.0:
            raise ValueError(
                f"max_duration_seconds must be > 0; got {self.max_duration_seconds!r}"
            )

    @classmethod
    def from_env(cls, env: Optional[Mapping[str, str]] = None) -> GeminiLiveConfig:
        """Load and strictly validate GeminiLiveConfig from process environment."""
        source = os.environ if env is None else env

        offline_only = _parse_bool_default_true(source.get("MIRA_OFFLINE_ONLY"))
        paid_tier_confirmed = _parse_bool_default_false(
            source.get("MIRA_GEMINI_PAID_TIER_CONFIRMED")
        )
        use_vertex = _parse_bool_default_false(source.get("MIRA_GEMINI_USE_VERTEX"))
        allow_preview_vertex = _parse_bool_default_false(source.get("MIRA_ALLOW_PREVIEW_VERTEX"))
        raw_privacy = (source.get("MIRA_PRIVACY_MODE") or "").strip().lower()
        privacy_mode: Any = raw_privacy or DEFAULT_PRIVACY_MODE

        raw_model = (source.get("MIRA_GEMINI_LIVE_MODEL") or "").strip()
        model = raw_model or DEFAULT_GEMINI_LIVE_MODEL

        raw_project = (source.get("GOOGLE_CLOUD_PROJECT") or "").strip()
        vertex_project = raw_project or None

        raw_location = (source.get("GOOGLE_CLOUD_LOCATION") or "").strip()
        vertex_location = raw_location or DEFAULT_VERTEX_LOCATION

        thinking_level = (source.get("MIRA_GEMINI_THINKING_LEVEL") or "minimal").strip().lower()
        tool_behavior = (source.get("MIRA_GEMINI_TOOL_BEHAVIOR") or "NON_BLOCKING").strip().upper()

        raw_sched = source.get("MIRA_GEMINI_TOOL_RESPONSE_SCHEDULING")
        if raw_sched is None:
            tool_response_scheduling: Optional[str] = "WHEN_IDLE"
        else:
            trimmed_sched = raw_sched.strip()
            if not trimmed_sched or trimmed_sched.lower() in ("none", "off", "disabled"):
                tool_response_scheduling = None
            else:
                tool_response_scheduling = trimmed_sched.upper()

        raw_speaking_fps = (source.get("MIRA_LIVEKIT_SPEAKING_FPS") or "").strip()
        speaking_fps = float(raw_speaking_fps) if raw_speaking_fps else 1.0

        raw_silent_fps = (source.get("MIRA_LIVEKIT_SILENT_FPS") or "").strip()
        silent_fps = float(raw_silent_fps) if raw_silent_fps else 0.0

        raw_max_dur = (source.get("MIRA_LIVEKIT_MAX_DURATION_SECONDS") or "").strip()
        max_duration_seconds = float(raw_max_dur) if raw_max_dur else DEFAULT_MAX_DURATION_SECONDS

        voice = (source.get("MIRA_GEMINI_LIVE_VOICE") or "").strip() or DEFAULT_VOICE
        api_key = (source.get("GEMINI_API_KEY") or source.get("GOOGLE_API_KEY") or "").strip()
        api_key_opt = api_key or None
        avatar = AnamAvatarConfig.from_env(source)

        return cls(
            model=model,
            use_vertex=use_vertex,
            vertex_project=vertex_project,
            vertex_location=vertex_location,
            allow_preview_vertex=allow_preview_vertex,
            paid_tier_confirmed=paid_tier_confirmed,
            offline_only=offline_only,
            privacy_mode=privacy_mode,
            disable_session_resumption=True,
            store_developer_logs=False,
            context_window_compression=True,
            thinking_level=thinking_level,
            tool_behavior=tool_behavior,
            tool_response_scheduling=tool_response_scheduling,
            speaking_fps=speaking_fps,
            silent_fps=silent_fps,
            max_duration_seconds=max_duration_seconds,
            voice=voice,
            api_key=api_key_opt,
            avatar=avatar,
        )

    def build_realtime_model_kwargs(
        self, *, instructions: Optional[str] = None
    ) -> dict[str, Any]:
        """Return pure-Python dict kwargs matching `RealtimeModel.__init__` without SDK imports.

        Emits ONLY real `RealtimeModel` parameters (no silently-dropped `thinking_level`,
        `enable_session_resumption`, or `store`), omits `tool_response_scheduling` when
        `use_vertex=True`, and omits `thinking_config` for `gemini-3.8-live`.
        """
        kwargs: dict[str, Any] = {
            "model": self.model,
            "vertexai": self.use_vertex,
            "voice": self.voice,
            "tool_behavior": self.tool_behavior,
            "context_window_compression": {"sliding_window": {}},
        }
        if not self.use_vertex and self.tool_response_scheduling is not None:
            kwargs["tool_response_scheduling"] = self.tool_response_scheduling
        if self.model in MODELS_SUPPORTING_THINKING_LEVEL:
            kwargs["thinking_config"] = {"thinking_level": self.thinking_level.upper()}
        if self.use_vertex:
            kwargs["project"] = self.vertex_project
            kwargs["location"] = self.vertex_location
        elif self.api_key:
            kwargs["api_key"] = self.api_key
        if instructions is not None:
            kwargs["instructions"] = instructions
        return kwargs

    def build_sdk_realtime_model_kwargs(
        self, *, instructions: Optional[str] = None
    ) -> dict[str, Any]:
        """Return exact typed `google.genai.types` kwargs for `RealtimeModel(**kwargs)`.

        Every key is an authentic `livekit.plugins.google.realtime.RealtimeModel.__init__`
        parameter (zero silently-dropped keys):
        - `context_window_compression`: `types.ContextWindowCompressionConfig(sliding_window=...)`
        - `tool_behavior`: `types.Behavior(self.tool_behavior)`
        - `tool_response_scheduling`: `types.FunctionResponseScheduling(...)` ONLY when
          `not self.use_vertex` (omitted on Vertex AI)
        - `thinking_config`: `types.ThinkingConfig(thinking_level=...)` ONLY for
          `gemini-4-live` and `gemini-live-1` (omitted completely for `gemini-3.8-live`)
        """
        from google.genai import types

        kwargs: dict[str, Any] = {
            "model": self.model,
            "vertexai": self.use_vertex,
            "voice": self.voice,
            "context_window_compression": types.ContextWindowCompressionConfig(
                sliding_window=types.SlidingWindow()
            ),
            "tool_behavior": types.Behavior(self.tool_behavior),
        }
        if not self.use_vertex and self.tool_response_scheduling is not None:
            kwargs["tool_response_scheduling"] = types.FunctionResponseScheduling(
                self.tool_response_scheduling
            )
        if self.model in MODELS_SUPPORTING_THINKING_LEVEL:
            kwargs["thinking_config"] = types.ThinkingConfig(
                thinking_level=types.ThinkingLevel(self.thinking_level.upper())
            )
        if self.use_vertex:
            kwargs["project"] = self.vertex_project
            kwargs["location"] = self.vertex_location
        elif self.api_key:
            kwargs["api_key"] = self.api_key
        if instructions is not None:
            kwargs["instructions"] = instructions
        return kwargs
