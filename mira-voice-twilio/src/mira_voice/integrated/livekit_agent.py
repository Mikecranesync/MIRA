"""LiveKit + Gemini 4 Live Multimodal Agent Worker for Integrated Service Manager.

Architecture:
- Protocol-driven (`RealtimeAudioSession`, `LiveKitRoomAdapter`) so ALL orchestration,
  deterministic safety enforcement, selective 1 FPS / 0 FPS video gating, NON_BLOCKING
  tool handlers, Layer-3 egress screening, and 11-minute budget watchdog settlement
  run at $0.00 offline with zero external network calls in unit tests.
- Concrete `build_livekit_entrypoint(...)` lazily wires `livekit-agents[google]`
  (`AgentSession`, `RoomOptions(video_input=True)`, `VoiceActivityVideoSampler`,
  `livekit.plugins.google.realtime.RealtimeModel`) when installed in staging/production.
- Reuses PR #6607 modules read-only: `safety_enforcer`, `oem_knowledge`,
  `integrated.ledger`, `integrated.ws_field`, `integrated.ws_relay`, `integrated.auth`.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Optional, Protocol, runtime_checkable

from mira_voice.integrated.auth import IntegratedAuthContext
from mira_voice.integrated.ledger import IntegratedLedger, _jpeg_has_exif_app1
from mira_voice.integrated.livekit_config import MAX_SPEAKING_FPS, GeminiLiveConfig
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

VISION_INSPECT_TOPIC = "mira.vision.inspect"
VISION_REQUEST_TOPIC = "mira.vision.request"
MAX_INSPECT_JPEG_BYTES = 2 * 1024 * 1024  # 2 MiB hard cap

TOOL_BEHAVIOR_NON_BLOCKING = "NON_BLOCKING"
TOOL_SCHEDULING_WHEN_IDLE = "WHEN_IDLE"
TOOL_SCHEDULING_SILENT = "SILENT"

DEFAULT_AGENT_INSTRUCTIONS = (
    "You are MIRA, an industrial maintenance safety and diagnostics assistant. "
    "Follow NFPA 70E and site LOTO procedures strictly. Never advise live energized "
    "probing, interlock bypasses, or unauthorized restarts. Never fabricate OEM "
    "specifications or fault codes; call lookup_oem_citation to verify facts, "
    "record_private_note to log technician observations privately, and "
    "request_visual_inspection when a high-resolution EXIF-free nameplate or keypad "
    "photo is needed."
)

SettleCallback = Callable[[str, float, float, str, str], Any]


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

    async def publish_data(
        self, topic: str, payload: bytes, *, reliable: bool = True
    ) -> None: ...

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


# ---------------------------------------------------------------------------
# Selective 1 FPS / 0 FPS Video Frame Gate + EXIF/Size Privacy Hygiene
# ---------------------------------------------------------------------------


class SelectiveVideoFrameGate:
    """Enforces <= 1.0 FPS speaking / 0.0 FPS silent video sampling and EXIF-free JPEGs.

    - Live frames while silent (`is_speaking == False`) are dropped (`0.0 FPS`) so zero
      video tokens burn during silence.
    - Live frames while speaking are rate-limited to `<= speaking_fps` (hard capped 1.0 FPS).
    - Tap-to-Inspect JPEG frames arriving on topic `"mira.vision.inspect"` bypass the
      silence gate so the technician can share a nameplate/fault display on demand.
    - ALL frames (live and Tap-to-Inspect) fail closed if:
      - payload is empty or exceeds `max_payload_bytes` (default 2 MiB),
      - JPEG SOI header (`0xFF 0xD8`) is missing,
      - EXIF APP1 header (`0xFF 0xE1` + `Exif\\x00\\x00`) is present.
    - Accurately tracks `video_active_seconds` for billing settlement.
    """

    def __init__(
        self,
        *,
        speaking_fps: float = 1.0,
        silent_fps: float = 0.0,
        max_payload_bytes: int = MAX_INSPECT_JPEG_BYTES,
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
    def video_active_seconds(self) -> float:
        return self._video_active_seconds

    def set_speaking(self, speaking: bool, *, now: Optional[float] = None) -> None:
        del now
        self._is_speaking = bool(speaking)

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
        return None

    def evaluate_live_frame(
        self, jpeg_bytes: bytes, *, now: Optional[float] = None
    ) -> VideoFrameDecision:
        """Gate a continuous live-camera frame against silence, 1 FPS cap, and EXIF/size rules."""
        if not self._is_speaking:
            self.dropped_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source="live",
                reason="SILENT_FPS_ZERO",
                rejected=False,
                size_bytes=len(jpeg_bytes) if isinstance(jpeg_bytes, (bytes, bytearray)) else 0,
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
        if topic != VISION_INSPECT_TOPIC:
            self.rejected_frames += 1
            return VideoFrameDecision(
                accepted=False,
                source="tap_to_inspect",
                reason="UNEXPECTED_INSPECT_TOPIC",
                rejected=True,
                size_bytes=len(jpeg_bytes) if isinstance(jpeg_bytes, (bytes, bytearray)) else 0,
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


# ---------------------------------------------------------------------------
# Multimodal Agent Session Orchestrator (`osm_<attempt_id>`)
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


@dataclass
class _SessionState:
    started_at: float
    escalation_seq: int = 0
    max_observed_tier: SafetyTier = SafetyTier.NONE
    closed: bool = False
    watchdog_task: Optional[asyncio.Task[None]] = field(default=None, repr=False)


class MiraLiveKitAgentSession:
    """Orchestrates one LiveKit + Gemini Live field-service call (`osm_<attempt_id>`).

    Enforces independent deterministic Layer-1 ingress safety, ledger hold escalation,
    `/integrated/field` snapshot broadcasts, `sheet_ack` & correction-fence readiness
    gating, `NON_BLOCKING` async tool execution, Layer-3 outbound egress screening,
    selective video frame gating, and the 11-minute budget watchdog with idempotent
    disconnect settlement.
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
        self._clock = clock
        self._video_gate = video_gate or SelectiveVideoFrameGate(
            speaking_fps=config.speaking_fps,
            silent_fps=config.silent_fps,
            clock=clock,
        )
        self._state = _SessionState(started_at=clock())

    @property
    def call(self) -> LiveKitCallContext:
        return self._call

    @property
    def config(self) -> GeminiLiveConfig:
        return self._config

    @property
    def video_gate(self) -> SelectiveVideoFrameGate:
        return self._video_gate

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
    # Independent Deterministic Layer-1 Safety & Readiness Gate
    # ------------------------------------------------------------------

    async def _interrupt_and_speak(self, message: str, *, allow_interruptions: bool) -> None:
        await self._realtime.interrupt()
        await self._realtime.clear_audio()
        await self._realtime.say(message, allow_interruptions=allow_interruptions)

    async def on_user_transcript(self, text: str, *, is_final: bool = True) -> TurnGateResult:
        """Screen every user transcript deterministically BEFORE trusting the LLM.

        Runs `screen_layer1` immediately on both partial and final transcripts, escalates
        authoritative ledger holds, broadcasts updated snapshots to `/integrated/field`,
        interrupts Gemini audio, and enforces `sheet_ack` and correction-fence gates.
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
            l1.guard_action == "BLOCK"
            or l1.observed_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED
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
            await self._interrupt_and_speak(spoken, allow_interruptions=False)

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
                reason=f"livekit_hazard:{','.join(l1.matched_rules) or 'layer1_block'}",
            )
            for evt in hold_res.get("opaque_external_events", []):
                await self._field_broker.broadcast_to_job(
                    tenant_id=self._call.tenant_id,
                    job_id=str(evt["target_job_id"]),
                    message=dict(evt["payload"]),
                )
            held_snap = self._ledger.get_snapshot(
                tenant_id=self._call.tenant_id,
                job_id=self._call.job_id,
                session_id=self._call.session_id,
            )
            await self._field_broker.broadcast_to_job(
                tenant_id=self._call.tenant_id,
                job_id=self._call.job_id,
                message=held_snap,
            )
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
            await self._interrupt_and_speak(spoken, allow_interruptions=False)
            return TurnGateResult(
                allowed=False,
                action="active_hold_refusal",
                safety_tier=prior_tier,
                hold_active=True,
                verbal_unlock_rejected=l1.verbal_unlock_detected,
                spoken_message=spoken,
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
            await self._interrupt_and_speak(
                CORRECTION_FENCE_HOLD_MESSAGE, allow_interruptions=False
            )
            return TurnGateResult(
                allowed=False,
                action="correction_fence_hold",
                safety_tier=prior_tier,
                hold_active=False,
                spoken_message=CORRECTION_FENCE_HOLD_MESSAGE,
                layer1=l1,
            )

        # 4. `sheet_ack` readiness gate (exact parity with ws_relay.py).
        if not self._field_broker.has_valid_sheet_ack(
            session_id=self._call.session_id, snap=snap
        ):
            await self._interrupt_and_speak(SHEET_WAIT_HOLD_MESSAGE, allow_interruptions=True)
            return TurnGateResult(
                allowed=False,
                action="sheet_ack_wait_hold",
                safety_tier=prior_tier,
                hold_active=False,
                spoken_message=SHEET_WAIT_HOLD_MESSAGE,
                layer1=l1,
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
        """Screen every outbound Gemini utterance through Layer-3 fail-closed egress."""
        snap = self._ledger.get_snapshot(
            tenant_id=self._call.tenant_id,
            job_id=self._call.job_id,
            session_id=self._call.session_id,
        )
        active_tier = self._effective_safety_tier(snap)
        result = screen_outbound_reply(text, active_tier)
        if result.blocked_by_layer3 or not result.allowed:
            await self._interrupt_and_speak(result.final_reply, allow_interruptions=False)
        return result

    # ------------------------------------------------------------------
    # NON_BLOCKING Async Tool Declarations & Handlers
    # ------------------------------------------------------------------

    def get_tool_declarations(self) -> list[dict[str, Any]]:
        """Return Gemini Live NON_BLOCKING tool declarations with explicit scheduling."""
        return [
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
        ]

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

    # ------------------------------------------------------------------
    # Selective Video & Tap-to-Inspect Data Ingestion
    # ------------------------------------------------------------------

    def set_user_speaking(self, speaking: bool, *, now: Optional[float] = None) -> None:
        """Update voice-activity state driving 1.0 FPS speaking vs 0.0 FPS silent gating."""
        self._video_gate.set_speaking(speaking, now=now)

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
        if self._state.watchdog_task is None and self._config.max_duration_seconds > 0:
            self._state.watchdog_task = asyncio.create_task(self._run_watchdog())

    async def _run_watchdog(self) -> None:
        try:
            await asyncio.sleep(self._config.max_duration_seconds)
            if self._state.closed:
                return
            await self._interrupt_and_speak(
                MAX_DURATION_REACHED_MESSAGE, allow_interruptions=False
            )
            await self.close(end_reason="max_duration_reached")
        except asyncio.CancelledError:
            return

    async def close(self, *, end_reason: str = "room_disconnected") -> dict[str, Any]:
        """Disconnect room cleanly and settle actual audio + video usage exactly once."""
        if self._state.closed:
            return {
                "attempt_id": self._call.attempt_id,
                "already_closed": True,
                "end_reason": end_reason,
            }
        self._state.closed = True

        task = self._state.watchdog_task
        self._state.watchdog_task = None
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
    from livekit.agents import Agent, AgentSession, RoomOptions, function_tool
    from livekit.agents.voice import VoiceActivityVideoSampler
    from livekit.plugins.google.realtime import RealtimeModel

    return {
        "Agent": Agent,
        "AgentSession": AgentSession,
        "RoomOptions": RoomOptions,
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
    """Adapts a live `livekit.agents.AgentSession` to `RealtimeAudioSession`."""

    def __init__(self, sdk_session: Any) -> None:
        self._sdk = sdk_session

    async def interrupt(self) -> None:
        fn = getattr(self._sdk, "interrupt", None)
        if callable(fn):
            res = fn()
            if inspect.isawaitable(res):
                await res

    async def clear_audio(self) -> None:
        fn = getattr(self._sdk, "clear_user_turn", None) or getattr(self._sdk, "interrupt", None)
        if callable(fn):
            res = fn()
            if inspect.isawaitable(res):
                await res

    async def say(self, text: str, *, allow_interruptions: bool = True) -> None:
        fn = getattr(self._sdk, "say", None)
        if callable(fn):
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
        send_fn = getattr(self._sdk, "send_image_frame", None)
        if callable(send_fn):
            res = send_fn(jpeg_bytes)
            if inspect.isawaitable(res):
                await res


class _SDKRoomAdapter:
    """Adapts a live `livekit.rtc.Room` to `LiveKitRoomAdapter`."""

    def __init__(self, sdk_room: Any) -> None:
        self._room = sdk_room

    @property
    def room_name(self) -> str:
        return str(getattr(self._room, "name", "") or "")

    async def publish_data(
        self, topic: str, payload: bytes, *, reliable: bool = True
    ) -> None:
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


def _parse_call_context_from_room(room: Any) -> LiveKitCallContext:
    room_name = str(getattr(room, "name", "") or "")
    raw_meta = str(getattr(room, "metadata", "") or "").strip()
    meta: dict[str, Any] = {}
    if raw_meta:
        try:
            parsed = json.loads(raw_meta)
            if isinstance(parsed, dict):
                meta = parsed
        except json.JSONDecodeError:
            meta = {}

    attempt_id = str(meta.get("attempt_id") or "")
    if not attempt_id and room_name.startswith("osm_"):
        attempt_id = room_name[4:]
    if not attempt_id:
        attempt_id = f"att_{uuid.uuid4().hex[:10]}"

    return LiveKitCallContext(
        attempt_id=attempt_id,
        session_id=str(meta.get("session_id") or f"sess_{attempt_id}"),
        tenant_id=str(meta.get("tenant_id") or "tenant-default"),
        user_id=str(meta.get("user_id") or "user-unknown"),
        device_id=str(meta.get("device_id") or "device-unknown"),
        job_id=str(meta.get("job_id") or f"ijob_{attempt_id}"),
        room_name=room_name or f"osm_{attempt_id}",
    )


def build_livekit_entrypoint(
    *,
    config: GeminiLiveConfig,
    ledger: IntegratedLedger,
    field_broker: IntegratedFieldBroker,
    oem_store: EvidenceProvider,
    on_settle: Optional[SettleCallback] = None,
    instructions: str = DEFAULT_AGENT_INSTRUCTIONS,
    _livekit_importer: Optional[Callable[[], dict[str, Any]]] = None,
) -> Callable[[Any], Any]:
    """Build a LiveKit Agents worker entrypoint wiring Gemini Live + MIRA safety & tools.

    Lazily imports `livekit-agents[google]` inside the returned coroutine so importing
    this module and running offline unit tests require zero LiveKit SDK packages.
    """
    importer = _livekit_importer or _default_livekit_importer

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
        call_ctx = _parse_call_context_from_room(sdk_room)

        realtime_cls = sdk["RealtimeModel"]
        raw_model_kwargs = config.build_realtime_model_kwargs(instructions=instructions)
        realtime_model = realtime_cls(
            **_filter_kwargs_for_callable(realtime_cls, raw_model_kwargs)
        )

        sampler_cls = sdk["VoiceActivityVideoSampler"]
        video_sampler = sampler_cls(
            speaking_fps=config.speaking_fps,
            silent_fps=config.silent_fps,
        )

        agent_session_cls = sdk["AgentSession"]
        sdk_session = agent_session_cls(
            **_filter_kwargs_for_callable(
                agent_session_cls,
                {"llm": realtime_model, "video_sampler": video_sampler},
            )
        )

        orchestrator = MiraLiveKitAgentSession(
            config=config,
            call=call_ctx,
            ledger=ledger,
            field_broker=field_broker,
            oem_store=oem_store,
            realtime=_SDKRealtimeAudioAdapter(sdk_session),
            room=_SDKRoomAdapter(sdk_room),
            on_settle=on_settle,
        )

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

        agent_cls = sdk["Agent"]
        agent = agent_cls(
            instructions=instructions,
            tools=[lookup_oem_citation, record_private_note, request_visual_inspection],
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

            room_on("data_received", _on_data_received)
            room_on("disconnected", _on_disconnected)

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
        await sdk_session.start(agent=agent, room=sdk_room, room_options=room_options)
        return orchestrator

    return entrypoint
