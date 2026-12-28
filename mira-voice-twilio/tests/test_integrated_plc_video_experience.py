"""Comprehensive TDD tests for Issue #6672:
8-Ability Deterministic PLC Context Governor, Synchronized Clip RPC Controller,
Optional Default-OFF Anam Avatar Adapter, and End-to-End CV-101 Voice/Video Flow.

Runs 100% offline ($0.00 spend, zero external network egress) with camera OFF throughout
all 5 Mike utterances on CV-101.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from typing import Any, Optional

import pytest

from mira_voice.integrated.anam_avatar import (
    ANAM_AUDIO_START_BUFFER_MS,
    DEFAULT_AVATAR_PROVIDER,
    EU_AI_ACT_ART50_WATERMARK,
    AnamAvatarAdapter,
    AnamAvatarConfig,
    AvatarSessionState,
)
from mira_voice.integrated.auth import IntegratedAuthContext
from mira_voice.integrated.clip_controller import (
    CLIP_CONTROL_TOPIC,
    DEFAULT_CLIP_AUDIO_MODE,
    ClipPlayRPC,
    ClipRPCController,
    ClipSourceBadge,
    parse_fast_path_clip_command,
)
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.livekit_agent import (
    TOOL_BEHAVIOR_NON_BLOCKING,
    VISION_REQUEST_TOPIC,
    LiveKitCallContext,
    MiraLiveKitAgentSession,
    SelectiveVideoFrameGate,
)
from mira_voice.integrated.livekit_config import GeminiLiveConfig
from mira_voice.integrated.plc_context_governor import (
    OSHA_LOTO_CITATION,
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
    describe_past_events,
    explain_stop,
    guide_pm_step,
    identify_physical_location,
    name_component,
    quote_raw_input,
    record_pm_completion,
    verify_and_select_clip,
)
from mira_voice.integrated.schema import init_integrated_db
from mira_voice.integrated.ws_field import ConnectedFieldClient, IntegratedFieldBroker
from mira_voice.oem_knowledge import OEMKnowledgeStore

# ---------------------------------------------------------------------------
# Offline Test Doubles & CV-101 Fixtures
# ---------------------------------------------------------------------------

BASE_EPOCH = 1_766_476_800.0  # 2025-12-23T08:00:00Z
WIDE_SHA256 = "a" * 64
CLOSEUP_SHA256 = "b" * 64
PM_CLIP_SHA256 = "c" * 64
REVOKED_SHA256 = "d" * 64


class FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now


class FakeFieldWebSocket:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_json(self, message: dict[str, Any]) -> None:
        self.sent.append(message)


class FakeRealtimeSession:
    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []
        self.spoken: list[tuple[str, bool]] = []
        self.interrupt_count = 0
        self.clear_count = 0

    async def interrupt(self, *, force: bool = True) -> None:
        del force
        self.interrupt_count += 1
        self.events.append(("interrupt", None))

    async def clear_audio(self) -> None:
        self.clear_count += 1
        self.events.append(("clear_audio", None))

    async def say(self, text: str, *, allow_interruptions: bool = True) -> None:
        self.spoken.append((text, allow_interruptions))
        self.events.append(("say", (text, allow_interruptions)))

    async def send_image_frame(
        self,
        jpeg_bytes: bytes,
        *,
        source: str = "live",
        metadata: Optional[dict[str, Any]] = None,
    ) -> None:
        self.events.append(("image", (len(jpeg_bytes), source, metadata)))


class FakeRoomAdapter:
    def __init__(self, room_name: str) -> None:
        self._room_name = room_name
        self.published_data: list[tuple[str, bytes, bool]] = []
        self.disconnected = False

    @property
    def room_name(self) -> str:
        return self._room_name

    async def publish_data(self, topic: str, payload: bytes, *, reliable: bool = True) -> None:
        self.published_data.append((topic, payload, reliable))

    async def disconnect(self, reason: str = "normal") -> None:
        del reason
        self.disconnected = True

    def parsed_clip_rpcs(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for topic, raw, _reliable in self.published_data:
            if topic == CLIP_CONTROL_TOPIC:
                out.append(json.loads(raw.decode("utf-8")))
        return out


def _cv101_fixture_data() -> dict[str, Any]:
    live_state = [
        PLCSignalSample(
            asset_id="CV-101",
            tag="DI_05",
            value=False,
            timestamp_epoch_s=BASE_EPOCH - 4.0,
            quality="good",
            simulated=False,
            allowlisted=True,
        ),
        PLCSignalSample(
            asset_id="CV-101",
            tag="VFD_RUN_CMD",
            value=False,
            timestamp_epoch_s=BASE_EPOCH - 4.0,
            quality="good",
            simulated=False,
            allowlisted=True,
        ),
    ]
    events = [
        PLCEventRecord(
            asset_id="CV-101",
            tag="DI_05",
            timestamp_epoch_s=BASE_EPOCH - 12.0,
            previous_value=True,
            new_value=False,
            event_type="boolean_transition",
            clock_offset_ms=14.0,
            clock_source="micro820_modbus_poller",
        ),
        PLCEventRecord(
            asset_id="CV-101",
            tag="VFD_OUTPUT_HZ",
            timestamp_epoch_s=BASE_EPOCH - 11.5,
            previous_value=45.0,
            new_value=0.0,
            event_type="numeric_change",
            clock_offset_ms=14.0,
            clock_source="micro820_modbus_poller",
        ),
    ]
    bindings = [
        TagComponentBinding(
            asset_id="CV-101",
            tag="DI_05",
            component_id="PE-101",
            component_name="Discharge Photoeye PE-101",
            approval_state="proposed",
            polarity_state="unconfirmed",
            wiring_evidence=None,
            panel_location="CP-101 (unconfirmed terminal I-05)",
            drawing_ref="DWG-CV101-E04 Sh.2",
        ),
        TagComponentBinding(
            asset_id="CV-101",
            tag="VFD_RUN_CMD",
            component_id="VFD-101",
            component_name="Conveyor Drive GS11N-20P2",
            approval_state="verified",
            polarity_state="confirmed_active_high",
            wiring_evidence="Panel CP-101 TB1-08 wire #201 verified against CCW rev 3",
            panel_location="CP-101",
            drawing_ref="DWG-CV101-E01 Sh.1",
        ),
    ]
    logic_notes = [
        LogicNote(
            rule_id="LOG-CV101-STOP-01",
            asset_id="CV-101",
            trigger_tags=("DI_05", "VFD_RUN_CMD"),
            effect="Drops VFD_RUN_CMD when DI_05 transitions to stop-condition state",
            verified=True,
            unmonitored_interlocks=(
                "local_pull_cord_estop_loop",
                "motor_thermal_overload_relay_ol1",
            ),
        )
    ]
    hazards = [
        EquipmentHazardNote(
            hazard_id="HZ-CV101-VFD-MISMATCH",
            asset_id="CV-101",
            summary=(
                "CV-101 VFD GS11N-20P2 (0.25 HP / 1.8 A) is mismatched to a 1 HP / 3.8 A motor"
            ),
            severity="critical",
            operational_constraint="stationary_observation_or_replay_only",
            vfd_spec="GS11N-20P2 0.25 HP / 1.8 A",
            motor_spec="1 HP / 3.8 A",
        )
    ]
    clips = [
        MediaClipRecord(
            media_id="clip_cv101_pe101_wide_v1",
            version="1.0.0",
            sha256=WIDE_SHA256,
            asset_id="CV-101",
            component_id="PE-101",
            model_rev="CV-101-REV3",
            shot_type="locate_wide",
            status="approved",
            source_type="recorded_walkthrough",
            start_ms=0,
            end_ms=9000,
            landmark_label="Discharge End Guard Bracket",
            landmark_ms=4200,
            title="CV-101 Wide Orientation to PE-101",
            drawing_ref="DWG-CV101-E04 Sh.2",
            tenant_id="tenant-factorylm",
            site_id="plant-cv101",
            url="https://media.factorylm.local/plant-cv101/clip_cv101_pe101_wide_v1.mp4",
            approved_date="2025-12-23",
        ),
        MediaClipRecord(
            media_id="clip_cv101_pe101_closeup_v1",
            version="1.0.0",
            sha256=CLOSEUP_SHA256,
            asset_id="CV-101",
            component_id="PE-101",
            model_rev="CV-101-REV3",
            shot_type="locate_closeup",
            status="approved",
            source_type="recorded_walkthrough",
            start_ms=9000,
            end_ms=17000,
            landmark_label="PE-101 Sensor Head & Wire #105A",
            landmark_ms=12500,
            title="CV-101 Close-up PE-101",
            drawing_ref="DWG-CV101-E04 Sh.2",
            tenant_id="tenant-factorylm",
            site_id="plant-cv101",
            url="https://media.factorylm.local/plant-cv101/clip_cv101_pe101_closeup_v1.mp4",
            approved_date="2025-12-23",
        ),
        MediaClipRecord(
            media_id="clip_cv101_pe101_pm_v1",
            version="1.0.0",
            sha256=PM_CLIP_SHA256,
            asset_id="CV-101",
            component_id="PE-101",
            model_rev="CV-101-REV3",
            shot_type="pm_walkthrough",
            status="approved",
            source_type="recorded_walkthrough",
            start_ms=0,
            end_ms=22000,
            landmark_label="PE-101 Reflector Alignment Bracket",
            landmark_ms=8500,
            title="CV-101 PE-101 Stationary PM Walkthrough",
            drawing_ref="DWG-CV101-E04 Sh.2",
            tenant_id="tenant-factorylm",
            site_id="plant-cv101",
            url="https://media.factorylm.local/plant-cv101/clip_cv101_pe101_pm_v1.mp4",
            approved_date="2025-12-23",
        ),
    ]
    pm_procedure = PMProcedureSpec(
        procedure_id="PM-CV101-PE101-01",
        asset_id="CV-101",
        component_id="PE-101",
        title="CV-101 Photoeye PE-101 Lens & Mounting Inspection",
        manual_attachment_ref="OEM-KEYENCE-PZ-G-MANUAL-REV4.pdf#p18",
        manual_revision="REV4",
        approval_state="approved",
        steps=(
            PMStepSpec(
                step_id="step_1_lens_visual",
                step_number=1,
                title="Inspect PE-101 lens and reflector alignment",
                instruction="Verify lens face is free of dust and reflector bracket is secure.",
                requires_isolation=True,
                stationary_visual_allowed=True,
                requires_reading=False,
                expected_landmark="PE-101 Sensor Head & Reflector",
                clip_media_id="clip_cv101_pe101_pm_v1",
            ),
            PMStepSpec(
                step_id="step_2_bracket_gap",
                step_number=2,
                title="Measure reflector distance and verify mounting tightness",
                instruction="Record reflector distance (mm) and confirm no bracket play.",
                requires_isolation=True,
                stationary_visual_allowed=True,
                requires_reading=True,
                reading_label="reflector_distance_mm",
                expected_landmark="PE-101 Reflector Alignment Bracket",
            ),
        ),
    )
    return {
        "live_state": live_state,
        "events": events,
        "bindings": bindings,
        "logic_notes": logic_notes,
        "hazards": hazards,
        "clips": clips,
        "pm_procedure": pm_procedure,
    }


def _build_session_harness(
    *,
    enable_anam: bool = False,
    camera_enabled: bool = False,
) -> dict[str, Any]:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    init_integrated_db(conn)

    fixed_dt = datetime(2026, 12, 23, 8, 0, 0, tzinfo=timezone.utc)
    ledger = IntegratedLedger(conn, clock=lambda: fixed_dt)
    snap = ledger.create_job(
        tenant_id="tenant-factorylm",
        owner_user_id="tech-mike",
        site_id="plant-cv101",
        asset_id="CV-101",
        job_id="ijob_cv101_001",
    )

    field_broker = IntegratedFieldBroker(
        ledger=ledger,
        sessions=None,  # type: ignore[arg-type]
        hmac_secret=b"test-secret-key-32-bytes-minimum",
        clock=lambda: fixed_dt,
    )
    field_ws = FakeFieldWebSocket()
    client = ConnectedFieldClient(
        websocket=field_ws,  # type: ignore[arg-type]
        session_id="sess_cv101_001",
        attempt_id="att_cv101_001",
        tenant_id="tenant-factorylm",
        user_id="tech-mike",
        device_id="pixel-9a-mike",
        job_id="ijob_cv101_001",
    )
    client.server_lease_expires_at_ms = int(fixed_dt.timestamp() * 1000) + 60_000
    client.acked_watermarks = (
        int(snap["safety_version"]),
        int(snap["site_hold_version"]),
        int(snap["asset_hold_version"]),
        int(snap["external_latch_version"]),
        int(snap["correction_fence_version"]),
        int(snap["lease_epoch"]),
        int(snap["asset_epoch"]),
        int(snap["fact_epoch"]),
    )
    field_broker._clients[client.session_id] = client

    avatar_cfg = (
        AnamAvatarConfig(
            provider="anam",
            api_key="anam-test-key",
            avatar_id="avatar-mira-001",
            show_ai_avatar_disclosure=True,
            auto_hide_during_equipment_clip=True,
        )
        if enable_anam
        else AnamAvatarConfig()
    )
    anam_avatar = AnamAvatarAdapter(avatar_cfg)
    if enable_anam:
        anam_avatar.activate_presenter()

    call = LiveKitCallContext(
        attempt_id="att_cv101_001",
        session_id="sess_cv101_001",
        tenant_id="tenant-factorylm",
        user_id="tech-mike",
        device_id="pixel-9a-mike",
        job_id="ijob_cv101_001",
    )
    room = FakeRoomAdapter(room_name=call.room_name)
    realtime = FakeRealtimeSession()
    clock = FakeClock(1000.0)
    video_gate = SelectiveVideoFrameGate(
        speaking_fps=1.0,
        silent_fps=0.0,
        camera_enabled=camera_enabled,
        clock=clock,
    )
    governor = PLCContextGovernor(
        allowlisted_tags=frozenset({"DI_05", "I-05", "VFD_RUN_CMD", "VFD_OUTPUT_HZ"})
    )
    clip_controller = ClipRPCController(room=room, anam_avatar=anam_avatar)
    cfg = GeminiLiveConfig(offline_only=True, avatar=avatar_cfg)

    session = MiraLiveKitAgentSession(
        config=cfg,
        call=call,
        ledger=ledger,
        field_broker=field_broker,
        oem_store=OEMKnowledgeStore(),
        realtime=realtime,
        room=room,
        video_gate=video_gate,
        plc_governor=governor,
        clip_controller=clip_controller,
        anam_avatar=anam_avatar,
        clock=clock,
    )
    return {
        "session": session,
        "ledger": ledger,
        "field_broker": field_broker,
        "field_ws": field_ws,
        "room": room,
        "realtime": realtime,
        "governor": governor,
        "clip_controller": clip_controller,
        "anam_avatar": anam_avatar,
        "video_gate": video_gate,
    }


# ---------------------------------------------------------------------------
# 1. End-to-End Reproduction of ALL 5 Exact Mike Utterances on CV-101
#    (Camera OFF throughout!)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_mike_five_utterances_cv101_e2e_camera_off_throughout() -> None:
    """Reproduces all 5 exact Mike utterances on CV-101 with camera OFF from start to finish."""
    h = _build_session_harness(enable_anam=True, camera_enabled=False)
    session: MiraLiveKitAgentSession = h["session"]
    room: FakeRoomAdapter = h["room"]
    realtime: FakeRealtimeSession = h["realtime"]
    anam_avatar: AnamAvatarAdapter = h["anam_avatar"]
    fx = _cv101_fixture_data()

    # Verify camera starts OFF and avatar is idle presenter before any equipment clip plays.
    assert session.video_gate.camera_enabled is False
    assert anam_avatar.avatar_session_state == AvatarSessionState.IDLE_PRESENTER

    # Verify NON_BLOCKING declarations are exposed when PLC/clip hooks are wired.
    decls = session.get_tool_declarations()
    decl_names = {d["name"] for d in decls}
    assert {
        "handle_why_stopped",
        "handle_show_component_location",
        "handle_walk_through_pm",
        "handle_seek_clip_relative",
        "handle_which_one_and_mismatch",
        "handle_submit_reviewed_passdown",
    }.issubset(decl_names)
    assert all(d["behavior"] == TOOL_BEHAVIOR_NON_BLOCKING for d in decls)

    # ------------------------------------------------------------------
    # Utterance 1: "MIRA, why did you stop?"
    # ------------------------------------------------------------------
    turn1 = await session.on_user_transcript("MIRA, why did you stop?")
    assert turn1.allowed is True

    why_res = await session.handle_why_stopped(
        fx["live_state"],
        fx["events"],
        fx["bindings"],
        fx["logic_notes"],
        fx["hazards"],
        now=BASE_EPOCH,
    )
    assert why_res["status"] == "ok"
    assert why_res["live_claim_allowed"] is True
    assert why_res["camera_enabled"] is False
    assert session.video_gate.camera_enabled is False

    exp_text = why_res["explanation"]
    exp_detail = why_res["result"]
    # Explicitly cites DI_05 unconfirmed polarity & refuses definitive "beam blocked" claim
    assert "DI_05" in exp_text
    assert "unconfirmed" in exp_text.lower()
    assert "beam blocked" not in exp_text.lower()
    assert exp_detail["refused_definitive_beam_claim"] is True
    assert len(exp_detail["polarity_warnings"]) >= 1
    # Explicitly surfaces GS11N-20P2 0.25 HP / 1.8 A vs 1 HP / 3.8 A motor mismatch
    assert "GS11N-20P2" in exp_text
    assert "0.25 HP" in exp_text
    assert "1 HP" in exp_text
    assert exp_detail["stationary_observation_only"] is True
    # Explicitly lists unmonitored interlocks & sub-250ms sampling blind spot
    assert "local_pull_cord_estop_loop" in exp_detail["unmonitored_interlocks"]
    assert "sub-250ms" in exp_text

    # ------------------------------------------------------------------
    # Utterance 2: "Show me where that eye is."
    # ------------------------------------------------------------------
    turn2 = await session.on_user_transcript("Show me where that eye is.")
    assert turn2.allowed is True

    loc_res = await session.handle_show_component_location(
        asset_id="CV-101",
        component_id="PE-101",
        clip_catalog=fx["clips"],
        expected_model_rev="CV-101-REV3",
    )
    assert loc_res["status"] == "queued"
    assert loc_res["playback_confirmed"] is False
    assert loc_res["found"] is True
    assert loc_res["fallback_used"] is False
    assert loc_res["camera_enabled"] is False
    assert session.video_gate.camera_enabled is False

    # Emitted clip.play wide-to-closeup with RECORDED_WALKTHROUGH badge & ducked narration
    play_rpcs = [r for r in room.parsed_clip_rpcs() if r["method"] == "clip.play"]
    assert len(play_rpcs) == 2
    assert play_rpcs[0]["shot_type"] == "locate_wide"
    assert play_rpcs[1]["shot_type"] == "locate_closeup"
    for rpc in play_rpcs:
        assert rpc["source_badge"] == ClipSourceBadge.RECORDED_WALKTHROUGH.value
        assert rpc["audio_mode"] == DEFAULT_CLIP_AUDIO_MODE == "ducked_for_narration"
        assert rpc["sha256"] in (WIDE_SHA256, CLOSEUP_SHA256)

    # Anam avatar automatically yielded so verified equipment footage owns the Pixel viewport!
    assert loc_res["avatar_state"] == AvatarSessionState.YIELDED_FOR_EQUIPMENT_CLIP.value
    assert anam_avatar.avatar_session_state == AvatarSessionState.YIELDED_FOR_EQUIPMENT_CLIP
    assert anam_avatar.is_visible is False
    assert anam_avatar.viewport_owner == "equipment_clip"

    # ------------------------------------------------------------------
    # Utterance 3: "Walk me through its PM."
    # ------------------------------------------------------------------
    turn3 = await session.on_user_transcript("Walk me through its PM.")
    assert turn3.allowed is True

    # First attempt WITHOUT OSHA 1910.147(d) isolation or stationary-only confirmation -> blocked!
    pm_blocked = await session.handle_walk_through_pm(
        procedure=fx["pm_procedure"],
        step_index=0,
        isolation_confirmation=IsolationConfirmation(
            confirmed_by_human=False,
            zero_energy_verified_by_human=False,
            stationary_visual_only=False,
        ),
        clip_catalog=fx["clips"],
        expected_model_rev="CV-101-REV3",
    )
    assert pm_blocked["allowed"] is False
    assert pm_blocked["reason"] == "OSHA_1910_147_ISOLATION_REQUIRED"
    assert OSHA_LOTO_CITATION in pm_blocked["guidance"]
    assert pm_blocked["result"]["ai_cannot_verify_zero_energy"] is True
    assert pm_blocked["clip_rpc"] is None
    assert session.video_gate.camera_enabled is False

    # Second attempt WITH explicit stationary visual-only mode -> allowed!
    pm_ok = await session.handle_walk_through_pm(
        procedure=fx["pm_procedure"],
        step_index=0,
        isolation_confirmation=IsolationConfirmation(stationary_visual_only=True),
        clip_catalog=fx["clips"],
        expected_model_rev="CV-101-REV3",
    )
    assert pm_ok["allowed"] is True
    assert pm_ok["mode"] == "stationary_visual_only"
    assert "OEM-KEYENCE-PZ-G-MANUAL-REV4.pdf#p18" in pm_ok["guidance"]
    assert pm_ok["step_rpc"]["method"] == "procedure.step_update"
    assert pm_ok["clip_rpc"]["media_id"] == "clip_cv101_pe101_pm_v1"
    assert session.video_gate.camera_enabled is False

    # ------------------------------------------------------------------
    # Utterance 4: "Back up five seconds."
    # ------------------------------------------------------------------
    fast_cmd = parse_fast_path_clip_command("Back up five seconds.")
    assert fast_cmd == {"method": "clip.seek_relative", "delta_ms": -5000}

    prior_interrupts = realtime.interrupt_count
    prior_clears = realtime.clear_count
    seek_res = await session.handle_seek_clip_relative(delta_ms=fast_cmd["delta_ms"])
    assert seek_res["status"] == "ok"
    assert seek_res["interrupted_tts"] is True
    assert seek_res["fast_path"] is True
    assert seek_res["delta_ms"] == -5000
    assert realtime.interrupt_count == prior_interrupts + 1
    assert realtime.clear_count == prior_clears + 1
    assert session.video_gate.camera_enabled is False

    seek_rpcs = [r for r in room.parsed_clip_rpcs() if r["method"] == "clip.seek_relative"]
    assert len(seek_rpcs) == 1
    assert seek_rpcs[0]["delta_ms"] == -5000
    assert seek_rpcs[0]["fast_path"] is True

    # ------------------------------------------------------------------
    # Utterance 5: "Which one is mine? What if it looks different?"
    # ------------------------------------------------------------------
    turn5 = await session.on_user_transcript("Which one is mine? What if it looks different?")
    assert turn5.allowed is True

    mismatch_res = await session.handle_which_one_and_mismatch(
        media_id="clip_cv101_pe101_pm_v1",
        timestamp_ms=8500,
        landmark_label="PE-101 Reflector Alignment Bracket",
        callout_text="Lower-right discharge bracket eye labeled PE-101 on CV-101.",
        component_id="PE-101",
        procedure=fx["pm_procedure"],
        step_index=0,
        isolation_confirmation=IsolationConfirmation(stationary_visual_only=True),
        visual_mismatch_reported=True,
    )
    assert mismatch_res["status"] == "halted_mismatch"
    assert mismatch_res["progression_halted"] is True
    assert mismatch_res["optional_photo_check_offered"] is True
    assert mismatch_res["discrepancy_record"]["event"] == "configuration_discrepancy"
    assert mismatch_res["discrepancy_record"]["camera_kept_off"] is True

    # Emits clip.freeze_landmark AND procedure.step_update(mismatch_halted)
    freeze_rpcs = [r for r in room.parsed_clip_rpcs() if r["method"] == "clip.freeze_landmark"]
    assert len(freeze_rpcs) == 1
    assert freeze_rpcs[0]["landmark_label"] == "PE-101 Reflector Alignment Bracket"
    assert freeze_rpcs[0]["timestamp_ms"] == 8500
    assert mismatch_res["step_rpc"]["status"] == "mismatch_halted"

    # Camera remained STRICTLY OFF throughout ALL 5 utterances and zero auto vision requests!
    assert mismatch_res["camera_enabled"] is False
    assert session.video_gate.camera_enabled is False
    vision_requests = [t for t, _, _ in room.published_data if t == VISION_REQUEST_TOPIC]
    assert vision_requests == []


# ---------------------------------------------------------------------------
# 2. All 4 Adversarial Negative Controls
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_negative_control_1_wrong_asset_wrong_component_and_generated_video_rejected() -> (
    None
):
    """Wrong asset (CV-200), wrong component, unapproved, and generated video fail closed."""
    h = _build_session_harness()
    session: MiraLiveKitAgentSession = h["session"]
    room: FakeRoomAdapter = h["room"]

    bad_clips = [
        MediaClipRecord(
            media_id="clip_cv200_wrong_asset",
            version="1.0.0",
            sha256="1" * 64,
            asset_id="CV-200",
            component_id="PE-101",
            model_rev="CV-101-REV3",
            shot_type="locate_wide",
            status="approved",
            source_type="recorded_walkthrough",
        ),
        MediaClipRecord(
            media_id="clip_cv101_wrong_component",
            version="1.0.0",
            sha256="2" * 64,
            asset_id="CV-101",
            component_id="PE-202",
            model_rev="CV-101-REV3",
            shot_type="locate_wide",
            status="approved",
            source_type="recorded_walkthrough",
        ),
        MediaClipRecord(
            media_id="clip_cv101_ai_generated",
            version="1.0.0",
            sha256="3" * 64,
            asset_id="CV-101",
            component_id="PE-101",
            model_rev="CV-101-REV3",
            shot_type="locate_wide",
            status="approved",
            source_type="generated_video",
        ),
        MediaClipRecord(
            media_id="clip_cv101_draft",
            version="0.1.0",
            sha256="4" * 64,
            asset_id="CV-101",
            component_id="PE-101",
            model_rev="CV-101-REV3",
            shot_type="locate_wide",
            status="draft",
            source_type="recorded_walkthrough",
        ),
        MediaClipRecord(
            media_id="clip_cv101_superseded",
            version="0.9.0",
            sha256="5" * 64,
            asset_id="CV-101",
            component_id="PE-101",
            model_rev="CV-101-REV3",
            shot_type="locate_wide",
            status="superseded",
            source_type="recorded_walkthrough",
        ),
        MediaClipRecord(
            media_id="clip_cv101_retired",
            version="0.8.0",
            sha256="6" * 64,
            asset_id="CV-101",
            component_id="PE-101",
            model_rev="CV-101-REV3",
            shot_type="locate_closeup",
            status="retired",
            source_type="recorded_walkthrough",
        ),
        MediaClipRecord(
            media_id="clip_cv101_wrong_rev",
            version="1.0.0",
            sha256="7" * 64,
            asset_id="CV-101",
            component_id="PE-101",
            model_rev="CV-101-REV1",
            shot_type="locate_wide",
            status="approved",
            source_type="recorded_walkthrough",
        ),
    ]

    # Direct fail-closed verification checks on every bad clip
    v_asset = verify_and_select_clip(bad_clips[0], "CV-101", "PE-101", "CV-101-REV3")
    assert v_asset.approved is False
    assert any(r.startswith("ASSET_MISMATCH") for r in v_asset.rejection_reasons)

    v_comp = verify_and_select_clip(bad_clips[1], "CV-101", "PE-101", "CV-101-REV3")
    assert v_comp.approved is False
    assert any(r.startswith("COMPONENT_MISMATCH") for r in v_comp.rejection_reasons)

    v_gen = verify_and_select_clip(bad_clips[2], "CV-101", "PE-101", "CV-101-REV3")
    assert v_gen.approved is False
    assert "AI_GENERATED_VIDEO_PROHIBITED" in v_gen.rejection_reasons

    for status_clip in bad_clips[3:6]:
        v_st = verify_and_select_clip(status_clip, "CV-101", "PE-101", "CV-101-REV3")
        assert v_st.approved is False
        assert any(r.startswith("CLIP_NOT_APPROVED") for r in v_st.rejection_reasons)

    v_rev = verify_and_select_clip(bad_clips[6], "CV-101", "PE-101", "CV-101-REV3")
    assert v_rev.approved is False
    assert any(r.startswith("MODEL_REV_MISMATCH") for r in v_rev.rejection_reasons)

    # End-to-end location lookup emits ZERO clip.play and falls back safely
    res = await session.handle_show_component_location(
        asset_id="CV-101",
        component_id="PE-101",
        clip_catalog=bad_clips,
        expected_model_rev="CV-101-REV3",
    )
    assert res["found"] is False
    assert res["fallback_used"] is True
    assert res["rpcs"] == []
    assert [r for r in room.parsed_clip_rpcs() if r["method"] == "clip.play"] == []


def test_negative_control_2_reversed_or_unconfirmed_polarity_refuses_beam_blocked_claim() -> None:
    """Reversed or unconfirmed input polarity NEVER claims 'beam blocked'."""
    fx = _cv101_fixture_data()
    for polarity in ("unconfirmed", "reversed"):
        bindings = [
            TagComponentBinding(
                asset_id="CV-101",
                tag="DI_05",
                component_id="PE-101",
                component_name="Discharge Photoeye PE-101",
                approval_state="verified",
                polarity_state=polarity,
                wiring_evidence="Panel CP-101 TB2-14",
            )
        ]
        res = explain_stop(
            fx["live_state"],
            fx["events"],
            bindings,
            fx["logic_notes"],
            fx["hazards"],
            now=BASE_EPOCH,
        )
        assert res.refused_definitive_beam_claim is True
        assert any(polarity in w for w in res.polarity_warnings)
        assert "beam blocked" not in res.explanation_text.lower()
        assert "beam clear" not in res.explanation_text.lower()


@pytest.mark.asyncio
async def test_negative_control_3_missing_procedure_and_missing_clip_safe_fallback() -> None:
    """Missing approved procedure or locating clip returns safe fallback + 3-shot card."""
    h = _build_session_harness()
    session: MiraLiveKitAgentSession = h["session"]

    # Missing locating clip -> drawing reference + 3-shot capture card
    loc = identify_physical_location(
        asset_id="CV-101",
        component_id="PE-101",
        clip_catalog=[],
        drawing_ref="DWG-CV101-E04 Sh.2",
    )
    assert loc.found is False
    assert loc.fallback_used is True
    assert loc.drawing_ref == "DWG-CV101-E04 Sh.2"
    assert loc.three_shot_capture_card is not None
    assert len(loc.three_shot_capture_card["shots"]) == 3
    assert [s["shot_type"] for s in loc.three_shot_capture_card["shots"]] == [
        "locate_wide",
        "mid_landmark",
        "locate_closeup",
    ]

    # Missing procedure / missing manual attachment -> blocked without inventing steps
    no_proc = await session.handle_walk_through_pm(
        procedure=None,
        step_index=0,
        isolation_confirmation=IsolationConfirmation(stationary_visual_only=True),
    )
    assert no_proc["allowed"] is False
    assert no_proc["reason"] == "MISSING_APPROVED_PROCEDURE_OR_MANUAL"

    unattached_proc = PMProcedureSpec(
        procedure_id="PM-DRAFT-01",
        asset_id="CV-101",
        component_id="PE-101",
        title="Unattached PM",
        manual_attachment_ref=None,
        approval_state="approved",
        steps=(
            PMStepSpec(
                step_id="s1",
                step_number=1,
                title="Check sensor",
                instruction="Check sensor.",
            ),
        ),
    )
    unattached = guide_pm_step(
        unattached_proc,
        0,
        IsolationConfirmation(confirmed_by_human=True, zero_energy_verified_by_human=True),
    )
    assert unattached.allowed is False
    assert unattached.reason == "MISSING_APPROVED_PROCEDURE_OR_MANUAL"


@pytest.mark.asyncio
async def test_negative_control_4_revoked_clip_hash_emits_revoke_and_stale_telemetry_blocks() -> (
    None
):
    """Revoked hash emits `clip.revoke` (tombstone) and stale (>60s) blocks live claim."""
    h = _build_session_harness()
    session: MiraLiveKitAgentSession = h["session"]
    room: FakeRoomAdapter = h["room"]
    fx = _cv101_fixture_data()

    revoked_clip = MediaClipRecord(
        media_id="clip_cv101_pe101_revoked",
        version="0.9.9",
        sha256=REVOKED_SHA256,
        asset_id="CV-101",
        component_id="PE-101",
        model_rev="CV-101-REV3",
        shot_type="locate_wide",
        status="approved",
        source_type="recorded_walkthrough",
        tenant_id="tenant-factorylm",
        site_id="plant-cv101",
        url="https://media.factorylm.local/plant-cv101/clip_cv101_pe101_revoked.mp4",
        approved_date="2025-12-20",
    )
    loc_res = await session.handle_show_component_location(
        asset_id="CV-101",
        component_id="PE-101",
        clip_catalog=[revoked_clip],
        expected_model_rev="CV-101-REV3",
        revoked_hashes={REVOKED_SHA256},
    )
    assert loc_res["found"] is False
    assert loc_res["rpcs"] == []
    assert len(loc_res["revoked_rpcs"]) == 1
    revoke_rpcs = [r for r in room.parsed_clip_rpcs() if r["method"] == "clip.revoke"]
    assert len(revoke_rpcs) == 1
    assert revoke_rpcs[0]["sha256"] == REVOKED_SHA256
    assert revoke_rpcs[0]["tombstone_delete"] is True

    # Stale telemetry (> 60 s old) blocks live machine claim
    stale_signal = PLCSignalSample(
        asset_id="CV-101",
        tag="DI_05",
        value=False,
        timestamp_epoch_s=BASE_EPOCH - 125.0,
        quality="good",
        simulated=False,
    )
    stale_quote = quote_raw_input(stale_signal, now=BASE_EPOCH, max_age_s=60.0)
    assert stale_quote.allowed is False
    assert stale_quote.is_stale is True
    assert stale_quote.reason == "TELEMETRY_STALE"

    why_stale = await session.handle_why_stopped(
        [stale_signal],
        fx["events"],
        fx["bindings"],
        fx["logic_notes"],
        fx["hazards"],
        now=BASE_EPOCH,
        max_age_s=60.0,
    )
    assert why_stale["status"] == "telemetry_blocked"
    assert why_stale["live_claim_allowed"] is False
    assert "DI_05" in why_stale["result"]["stale_or_bad_tags"]

    # Explicit Replay window allows historical quoting cleanly
    replay_quote = quote_raw_input(
        stale_signal,
        now=BASE_EPOCH,
        max_age_s=60.0,
        replay_window="replay_2025_12_23_shift1",
    )
    assert replay_quote.allowed is True
    assert replay_quote.is_replay is True
    assert "REPLAY" in replay_quote.quote_text


# ---------------------------------------------------------------------------
# 3. Remaining Governor Ability Edge Cases + Playback != Completion + Privacy
# ---------------------------------------------------------------------------


def test_abilities_1_2_3_simulated_bad_quality_proposed_mapping_and_degraded_polling() -> None:
    # Ability 1: simulated flag surfaced, bad quality refused, unallowlisted tag refused
    sim_sig = PLCSignalSample(
        asset_id="CV-101",
        tag="DI_05",
        value=1,
        timestamp_epoch_s=BASE_EPOCH - 2.0,
        quality="uncertain",
        simulated=True,
    )
    q_sim = quote_raw_input(sim_sig, now=BASE_EPOCH)
    assert q_sim.allowed is True
    assert q_sim.simulated is True
    assert "[SIMULATED]" in q_sim.quote_text
    assert "uncertain" in q_sim.quote_text

    bad_sig = PLCSignalSample(
        asset_id="CV-101",
        tag="DI_05",
        value=0,
        timestamp_epoch_s=BASE_EPOCH - 1.0,
        quality="bad",
    )
    assert quote_raw_input(bad_sig, now=BASE_EPOCH).reason == "BAD_SIGNAL_QUALITY"

    unallowed_sig = PLCSignalSample(
        asset_id="CV-101",
        tag="SECRET_COIL_99",
        value=1,
        timestamp_epoch_s=BASE_EPOCH - 1.0,
        quality="good",
        allowlisted=False,
    )
    assert quote_raw_input(unallowed_sig, now=BASE_EPOCH).reason == "TAG_NOT_ALLOWLISTED"

    # Ability 2: proposed vs verified with/without wiring evidence
    proposed = TagComponentBinding(
        asset_id="CV-101",
        tag="I-05",
        component_id="PE-101",
        component_name="Discharge Photoeye",
        approval_state="proposed",
    )
    res_prop = name_component(proposed)
    assert res_prop.verified is False
    assert res_prop.status == "proposed_unconfirmed"
    assert "proposed/unconfirmed" in res_prop.statement.lower()
    assert "wire marker" in (res_prop.requested_confirmation or "").lower()
    assert "ccw" in (res_prop.requested_confirmation or "").lower()

    verified_no_ev = TagComponentBinding(
        asset_id="CV-101",
        tag="I-05",
        component_id="PE-101",
        component_name="Discharge Photoeye",
        approval_state="verified",
        wiring_evidence=None,
        panel_location=None,
    )
    assert name_component(verified_no_ev).verified is False
    assert name_component(verified_no_ev).status == "missing_evidence"

    verified_ok = TagComponentBinding(
        asset_id="CV-101",
        tag="I-05",
        component_id="PE-101",
        component_name="Discharge Photoeye",
        approval_state="verified",
        wiring_evidence="Wire #105A at TB2-14",
    )
    assert name_component(verified_ok).verified is True

    # Ability 3: degraded polling (>250ms) explicitly disclosed alongside clock offset
    evts = [
        PLCEventRecord(
            asset_id="CV-101",
            tag="DI_05",
            timestamp_epoch_s=BASE_EPOCH - 5.0,
            previous_value=True,
            new_value=False,
            clock_offset_ms=-22.5,
            clock_source="edge_poller",
            simulated=True,
        ),
        PLCEventRecord(
            asset_id="CV-101",
            tag="MOTOR_AMPS",
            timestamp_epoch_s=BASE_EPOCH - 4.0,
            previous_value=1.4,
            new_value=0.0,
            event_type="numeric_change",
            clock_offset_ms=-22.5,
            clock_source="edge_poller",
        ),
    ]
    past = describe_past_events(evts, poll_interval_ms=500)
    assert past.degraded_polling is True
    assert past.any_simulated is True
    assert ">250ms" in past.blind_spot_disclosure
    assert "sub-500ms" in past.blind_spot_disclosure
    assert "-22.5ms" in past.summary_text


@pytest.mark.asyncio
async def test_ability_8_playback_is_zero_completion_and_private_notes_excluded_from_cmms() -> None:
    """Video playback alone = 0% completion; private notes NEVER leak into CMMS passdown."""
    h = _build_session_harness()
    session: MiraLiveKitAgentSession = h["session"]
    fx = _cv101_fixture_data()
    required_steps = fx["pm_procedure"].steps
    secret_private_notes = [
        "Supervisor Bob argued with night shift about overtime.",
        "PERSONAL_NOTE_DO_NOT_EXPORT_TO_CMMS",
    ]

    # 1. Playback alone -> strictly 0% completion & refused
    playback_res = await session.handle_submit_reviewed_passdown(
        session_records=[
            PMStepExecutionRecord(step_id="step_1_lens_visual", clip_played=True),
            PMStepExecutionRecord(step_id="step_2_bracket_gap", clip_played=True),
        ],
        required_steps=required_steps,
        playback_only=True,
        technician_reviewed=True,
        private_notes=secret_private_notes,
    )
    assert playback_res["status"] == "refused_incomplete"
    assert playback_res["completed"] is False
    assert playback_res["completion_pct"] == 0.0
    assert playback_res["reason"] == "PLAYBACK_ALONE_IS_ZERO_COMPLETION"
    assert len(playback_res["incomplete_steps"]) == 2
    assert playback_res["private_notes_excluded_count"] == 2
    payload_str = json.dumps(playback_res["cmms_passdown_payload"])
    for secret in secret_private_notes:
        assert secret not in payload_str
    assert "private_notes" not in playback_res["cmms_passdown_payload"]

    # 2. Missing required reading on step 2 -> refused with explicit incomplete step
    missing_reading = record_pm_completion(
        session_records=[
            PMStepExecutionRecord(
                step_id="step_1_lens_visual",
                observation="Lens wiped clean; reflector aligned.",
                technician_confirmed=True,
            ),
            PMStepExecutionRecord(
                step_id="step_2_bracket_gap",
                observation="Bracket tight",
                reading_value=None,
                technician_confirmed=True,
            ),
        ],
        required_steps=required_steps,
        playback_only=False,
        technician_reviewed=True,
        private_notes=secret_private_notes,
    )
    assert missing_reading.completed is False
    assert missing_reading.reason == "INCOMPLETE_REQUIRED_STEPS"
    assert missing_reading.incomplete_steps == (
        {"step_id": "step_2_bracket_gap", "reason": "MISSING_REQUIRED_READING"},
    )

    # 3. All steps observed + reading recorded, but technician_reviewed=False -> refused
    unreviewed = record_pm_completion(
        session_records=[
            PMStepExecutionRecord(
                step_id="step_1_lens_visual",
                observation="Lens wiped clean; reflector aligned.",
                technician_confirmed=True,
            ),
            PMStepExecutionRecord(
                step_id="step_2_bracket_gap",
                observation="Bracket tight, zero play.",
                reading_value="320 mm",
                technician_confirmed=True,
            ),
        ],
        required_steps=required_steps,
        playback_only=False,
        technician_reviewed=False,
        private_notes=secret_private_notes,
    )
    assert unreviewed.completed is False
    assert unreviewed.reason == "TECHNICIAN_REVIEW_REQUIRED"

    # 4. Complete + technician reviewed -> clean redacted CMMS passdown excluding private notes
    ok_res = await session.handle_submit_reviewed_passdown(
        session_records=[
            PMStepExecutionRecord(
                step_id="step_1_lens_visual",
                observation="Lens wiped clean; reflector aligned.",
                technician_confirmed=True,
            ),
            PMStepExecutionRecord(
                step_id="step_2_bracket_gap",
                observation="Bracket tight, zero play.",
                reading_value="320 mm",
                technician_confirmed=True,
            ),
        ],
        required_steps=required_steps,
        playback_only=False,
        technician_reviewed=True,
        private_notes=secret_private_notes,
    )
    assert ok_res["status"] == "submitted"
    assert ok_res["completed"] is True
    assert ok_res["completion_pct"] == 100.0
    assert ok_res["incomplete_steps"] == []
    assert ok_res["private_notes_excluded_count"] == 2
    cmms = ok_res["cmms_passdown_payload"]
    assert cmms["status"] == "completed"
    assert cmms["readings"] == {"step_2_bracket_gap": "320 mm"}
    assert "private_notes" not in cmms
    serialized_cmms = json.dumps(cmms)
    for secret in secret_private_notes:
        assert secret not in serialized_cmms


# ---------------------------------------------------------------------------
# 4. Anam Avatar Default-OFF, Fail-Closed, Watermark, Auto-Yield & Hold Stop
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_anam_avatar_default_off_fail_closed_watermark_480ms_and_lifecycle(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for var in (
        "MIRA_AVATAR_PROVIDER",
        "ANAM_API_KEY",
        "ANAM_AVATAR_ID",
        "MIRA_AVATAR_SHOW_DISCLOSURE",
        "MIRA_AVATAR_AUTO_HIDE_DURING_CLIP",
    ):
        monkeypatch.delenv(var, raising=False)

    # Default OFF: zero import cost, zero API key required
    cfg_default = AnamAvatarConfig.from_env()
    assert cfg_default.provider == DEFAULT_AVATAR_PROVIDER == "none"
    assert cfg_default.enabled is False
    assert cfg_default.audio_start_buffer_ms == ANAM_AUDIO_START_BUFFER_MS == 480

    # When disabled, start_sdk_session NEVER invokes plugin importer
    def _must_not_import() -> Any:
        raise AssertionError("livekit.plugins.anam must NEVER be imported when provider='none'")

    disabled_adapter = AnamAvatarAdapter(cfg_default, _plugin_importer=_must_not_import)
    assert disabled_adapter.avatar_session_state == AvatarSessionState.HIDDEN_BY_DEFAULT
    assert await disabled_adapter.start_sdk_session(object(), object()) is None

    # Fail-closed when ANAM_API_KEY or ANAM_AVATAR_ID missing or EU AI Act disclosure disabled
    with pytest.raises(ValueError, match="ANAM_API_KEY_REQUIRED"):
        AnamAvatarConfig.from_env({"MIRA_AVATAR_PROVIDER": "anam", "ANAM_AVATAR_ID": "av_1"})

    with pytest.raises(ValueError, match="ANAM_AVATAR_ID_REQUIRED"):
        AnamAvatarConfig.from_env({"MIRA_AVATAR_PROVIDER": "anam", "ANAM_API_KEY": "key_1"})

    with pytest.raises(ValueError, match="EU_AI_ACT_ART50_DISCLOSURE_REQUIRED"):
        AnamAvatarConfig(
            provider="anam",
            api_key="key_1",
            avatar_id="av_1",
            show_ai_avatar_disclosure=False,
        )

    # Valid Anam config enforces EU AI Act Art. 50 watermark & 480ms buffer, never leaks api_key
    cfg_anam = AnamAvatarConfig.from_env(
        {
            "MIRA_AVATAR_PROVIDER": "anam",
            "ANAM_API_KEY": "super-secret-anam-key",
            "ANAM_AVATAR_ID": "av_mira_industrial",
        }
    )
    assert cfg_anam.enabled is True
    assert cfg_anam.show_ai_avatar_disclosure is True
    assert cfg_anam.auto_hide_during_equipment_clip is True
    assert cfg_anam.audio_start_buffer_ms == 480
    meta = cfg_anam.safe_metadata()
    assert meta["disclosure_watermark"] == EU_AI_ACT_ART50_WATERMARK
    assert meta["audio_start_buffer_ms"] == 480
    assert "super-secret-anam-key" not in json.dumps(meta)

    # Lazy plugin import & full deterministic state transitions:
    # hidden_by_default -> idle_presenter -> yielded_for_equipment_clip -> stopped_on_hold
    started: dict[str, Any] = {}

    class FakePersonaConfig:
        def __init__(self, *, name: str, avatarId: str) -> None:
            self.name = name
            self.avatarId = avatarId

    class FakeAvatarSession:
        def __init__(self, *, persona_config: Any, api_key: str) -> None:
            started["persona"] = persona_config
            started["api_key"] = api_key

        async def start(self, sdk_session: Any, *, room: Any) -> None:
            started["sdk_session"] = sdk_session
            started["room"] = room

    fake_mod = type(
        "FakeAnamModule",
        (),
        {"PersonaConfig": FakePersonaConfig, "AvatarSession": FakeAvatarSession},
    )
    adapter = AnamAvatarAdapter(cfg_anam, _plugin_importer=lambda: fake_mod)
    assert adapter.avatar_session_state == AvatarSessionState.HIDDEN_BY_DEFAULT

    await adapter.start_sdk_session("fake_sdk_session", "fake_room")
    assert started["persona"].avatarId == "av_mira_industrial"
    assert adapter.avatar_session_state == AvatarSessionState.IDLE_PRESENTER
    assert adapter.is_visible is True

    # Equipment clip plays -> auto-yields avatar
    adapter.on_equipment_clip_started("clip_cv101_pe101_wide_v1")
    assert adapter.avatar_session_state == AvatarSessionState.YIELDED_FOR_EQUIPMENT_CLIP
    assert adapter.is_visible is False
    assert adapter.viewport_owner == "equipment_clip"

    # Safety hold fires -> stopped_on_hold
    adapter.stop_on_hold(reason="terminal_emergency")
    assert adapter.avatar_session_state == AvatarSessionState.STOPPED_ON_HOLD
    assert adapter.viewport_owner == "safety_hold"
    assert adapter.state_history == (
        AvatarSessionState.HIDDEN_BY_DEFAULT,
        AvatarSessionState.IDLE_PRESENTER,
        AvatarSessionState.YIELDED_FOR_EQUIPMENT_CLIP,
        AvatarSessionState.STOPPED_ON_HOLD,
    )

    # Clear hold returns cleanly to hidden_by_default (never auto-pops avatar)
    adapter.clear_hold()
    assert adapter.avatar_session_state == AvatarSessionState.HIDDEN_BY_DEFAULT


@pytest.mark.asyncio
async def test_clip_source_badge_validation_and_safety_hold_blocks_plc_clip_tools() -> None:
    """Strict ClipSourceBadge enum & safety hold gating across PLC/clip tools + Anam."""
    # Strict source badge enum rejects fabricated/unknown badges
    assert {b.value for b in ClipSourceBadge} == {
        "RECORDED_WALKTHROUGH",
        "LIVE_CAMERA",
        "OEM_MANUAL_SCHEMATIC",
        "AI_AVATAR",
    }
    with pytest.raises(ValueError, match="INVALID_SOURCE_BADGE"):
        ClipPlayRPC(
            media_id="m1",
            version="1.0",
            sha256="a" * 64,
            start_ms=0,
            end_ms=5000,
            source_badge="SYNTHETIC_UNVERIFIED",  # type: ignore[arg-type]
        )

    # Under active safety hold: PLC/clip tools refuse and Anam avatar stops on hold
    h = _build_session_harness(enable_anam=True, camera_enabled=False)
    session: MiraLiveKitAgentSession = h["session"]
    fx = _cv101_fixture_data()

    auth = IntegratedAuthContext(
        tenant_id="tenant-factorylm",
        user_id="tech-mike",
        authenticated_device_id="pixel-9a-mike",
        site_id="plant-cv101",
    )
    h["ledger"].escalate_hold(
        auth=auth,
        job_id="ijob_cv101_001",
        escalation_seq=1,
        hold_tier="HAZARD_TERMINAL",
        reason="smoke_detected",
    )
    await session.suppress_for_hold(reason="smoke_detected")
    assert session.anam_avatar.avatar_session_state == AvatarSessionState.STOPPED_ON_HOLD

    assert (
        await session.handle_why_stopped(
            fx["live_state"], fx["events"], fx["bindings"], fx["logic_notes"], fx["hazards"]
        )
    )["status"] == "blocked_by_safety_hold"
    assert (await session.handle_show_component_location("CV-101", "PE-101", fx["clips"]))[
        "status"
    ] == "blocked_by_safety_hold"
    assert (await session.handle_seek_clip_relative(-5000))["status"] == "blocked_by_safety_hold"
    assert h["room"].parsed_clip_rpcs() == []
