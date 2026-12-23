"""CRA-288 offline ($0.00) verification of LiveKit worker tool registry, equipment-clip retrieval
through conversation, and Stop / emergency-escalation behavior.
"""

from __future__ import annotations

import json
import time
from typing import Any

import pytest

from mira_voice.integrated.clip_controller import CLIP_CONTROL_TOPIC
from mira_voice.integrated.livekit_worker import build_worker_components
from mira_voice.integrated.plc_context_governor import MediaClipRecord
from mira_voice.integrated.ws_field import ConnectedFieldClient
from mira_voice.interfaces import SafetyTier

WIDE_SHA = "1" * 64
CLOSEUP_SHA = "2" * 64
WRONG_ASSET_SHA = "3" * 64
REVOKED_SHA = "4" * 64


class _FakeFieldWS:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_json(self, payload: dict[str, Any]) -> None:
        self.sent.append(payload)


def _make_fake_sdk(captured: dict[str, Any]) -> Any:
    class FakeRealtimeModel:
        def __init__(self, **kwargs: Any) -> None:
            captured["realtime_kwargs"] = kwargs

    class FakeVoiceActivityVideoSampler:
        def __init__(self, *, speaking_fps: float, silent_fps: float) -> None:
            captured["sampler"] = {"speaking_fps": speaking_fps, "silent_fps": silent_fps}

    class FakeRoomOptions:
        def __init__(self, *, video_input: bool = False, **kwargs: Any) -> None:
            captured["room_options"] = {"video_input": video_input, **kwargs}

    class FakeAgent:
        def __init__(self, *, instructions: str, tools: list[Any]) -> None:
            captured["agent"] = {"instructions": instructions, "tools": list(tools)}
            captured["tools_by_name"] = {fn.__name__: fn for fn in tools}

    class FakeAgentSession:
        def __init__(self, *, llm: Any, video_sampler: Any = None, **kwargs: Any) -> None:
            captured["agent_session"] = {"llm": llm, "video_sampler": video_sampler, **kwargs}
            self.interrupt_count = 0
            self.say_calls: list[dict[str, Any]] = []
            captured["sdk_session_instance"] = self

        async def start(self, *, agent: Any, room: Any, room_options: Any) -> None:
            captured["started"] = {"agent": agent, "room": room, "room_options": room_options}

        async def interrupt(self, *, force: bool = True) -> None:
            self.interrupt_count += 1

        async def say(self, text: str, *, allow_interruptions: bool = True) -> None:
            self.say_calls.append({"text": text, "allow_interruptions": allow_interruptions})

    def fake_function_tool(*args: Any, **kwargs: Any) -> Any:
        def _decorator(fn: Any) -> Any:
            fn._is_function_tool = True
            return fn

        if args and callable(args[0]):
            return _decorator(args[0])
        return _decorator

    def _importer() -> dict[str, Any]:
        return {
            "Agent": FakeAgent,
            "AgentSession": FakeAgentSession,
            "RoomOptions": FakeRoomOptions,
            "VoiceActivityVideoSampler": FakeVoiceActivityVideoSampler,
            "RealtimeModel": FakeRealtimeModel,
            "function_tool": fake_function_tool,
        }

    return _importer


def _make_fake_job_ctx(meta: dict[str, Any], published_packets: list[dict[str, Any]]) -> Any:
    class FakeLocalParticipant:
        async def publish_data(
            self, payload: bytes, *, reliable: bool = True, topic: str = ""
        ) -> None:
            published_packets.append(
                {
                    "topic": topic,
                    "reliable": reliable,
                    "payload": json.loads(payload.decode("utf-8")),
                }
            )

    class FakeSDKRoom:
        name = f"osm_{meta['attempt_id']}"
        metadata = json.dumps(meta)
        local_participant = FakeLocalParticipant()

        def on(self, evt: str, cb: Any) -> None:
            pass

        async def disconnect(self) -> None:
            pass

    class FakeJobContext:
        def __init__(self) -> None:
            self.connected = False
            self.room = FakeSDKRoom()

        async def connect(self) -> None:
            self.connected = True

    return FakeJobContext()


def _sample_cv101_clips() -> list[MediaClipRecord]:
    return [
        MediaClipRecord(
            media_id="clip-cv101-pe2-wide",
            version="1.0.0",
            sha256=WIDE_SHA,
            asset_id="CV-101",
            component_id="PE-2",
            model_rev="RevD",
            shot_type="locate_wide",
            status="approved",
            source_type="recorded_walkthrough",
            start_ms=0,
            end_ms=4000,
            landmark_label="Discharge Guard Bracket",
            landmark_ms=1500,
            title="CV-101 Wide Orientation to PE-2",
            drawing_ref="DWG-CV101-E04 Sh.2",
        ),
        MediaClipRecord(
            media_id="clip-cv101-pe2-closeup",
            version="1.0.0",
            sha256=CLOSEUP_SHA,
            asset_id="CV-101",
            component_id="PE-2",
            model_rev="RevD",
            shot_type="locate_closeup",
            status="approved",
            source_type="recorded_walkthrough",
            start_ms=4000,
            end_ms=9000,
            landmark_label="PE-2 Sensor Head",
            landmark_ms=5500,
            title="CV-101 Close-up PE-2",
            drawing_ref="DWG-CV101-E04 Sh.2",
        ),
        MediaClipRecord(
            media_id="clip-cv202-wrong-asset",
            version="1.0.0",
            sha256=WRONG_ASSET_SHA,
            asset_id="CV-202",
            component_id="PE-2",
            model_rev="RevD",
            shot_type="locate_wide",
            status="approved",
            source_type="recorded_walkthrough",
            start_ms=0,
            end_ms=5000,
            landmark_label="Wrong Asset Landmark",
            landmark_ms=1000,
            title="CV-202 Wrong Asset Clip",
            drawing_ref="DWG-CV202-E01 Sh.1",
        ),
        MediaClipRecord(
            media_id="clip-cv101-pe2-revoked",
            version="0.9.0",
            sha256=REVOKED_SHA,
            asset_id="CV-101",
            component_id="PE-2",
            model_rev="RevD",
            shot_type="locate_wide",
            status="approved",
            source_type="recorded_walkthrough",
            start_ms=0,
            end_ms=3000,
            landmark_label="Old Revoked Landmark",
            landmark_ms=1000,
            title="CV-101 Revoked PE-2 Clip",
            drawing_ref="DWG-CV101-E04 Sh.1",
        ),
    ]


@pytest.mark.asyncio
async def test_cra288_worker_clip_tools_and_stop_escalation() -> None:
    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    catalog = _sample_cv101_clips()

    components = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1"},
        clip_catalog_provider=lambda asset_id, component_id: catalog,
        revoked_hashes_provider=lambda: {REVOKED_SHA},
        _livekit_importer=_make_fake_sdk(captured),
    )

    ledger = components["ledger"]
    field_broker = components["field_broker"]
    job_id = "ijob_cra288_01"
    snap0 = ledger.create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id=job_id,
    )
    meta = {
        "attempt_id": "att_cra288_01",
        "session_id": "sess_cra288_01",
        "job_id": job_id,
        "tenant_id": "tenant-cra288",
        "user_id": "tech-1",
        "device_id": "pixel-cra288",
    }

    # Connect Field Sheet WS and grant valid sheet_ack before conversation starts
    field_ws = _FakeFieldWS()
    field_client = ConnectedFieldClient(
        websocket=field_ws,  # type: ignore[arg-type]
        session_id="sess_cra288_01",
        attempt_id="att_cra288_01",
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-cra288",
        job_id=job_id,
    )
    field_client.server_lease_expires_at_ms = int(time.time() * 1000) + 60_000
    field_client.acked_watermarks = (
        int(snap0["safety_version"]),
        int(snap0["site_hold_version"]),
        int(snap0["asset_hold_version"]),
        int(snap0["external_latch_version"]),
        int(snap0["correction_fence_version"]),
        int(snap0["lease_epoch"]),
        int(snap0["asset_epoch"]),
        int(snap0["fact_epoch"]),
    )
    field_broker._clients[field_client.session_id] = field_client

    ctx = _make_fake_job_ctx(meta, published)
    orchestrator = await components["entrypoint"](ctx)

    # 1. Tool registry MUST expose both the 3 base tools AND the 3 equipment-clip tools
    tools_by_name = captured["tools_by_name"]
    assert set(tools_by_name.keys()) == {
        "lookup_oem_citation",
        "record_private_note",
        "request_visual_inspection",
        "handle_show_component_location",
        "handle_seek_clip_relative",
        "handle_which_one_and_mismatch",
    }
    assert all(getattr(fn, "_is_function_tool", False) for fn in tools_by_name.values())

    # 2. Normal conversation turn passes deterministic Layer-1 gate
    turn1 = await orchestrator.on_user_transcript(
        "Show me where photoeye PE-2 is on conveyor CV-101.", is_final=True
    )
    assert turn1.allowed is True

    # 3. Registered tool retrieves ONLY approved CV-101 PE-2 clips and revokes bad hash
    clip_res = await tools_by_name["handle_show_component_location"](
        asset_id="CV-101",
        component_id="PE-2",
        expected_model_rev="RevD",
    )
    assert clip_res["status"] == "playing"
    assert clip_res["found"] is True
    assert clip_res["camera_enabled"] is False
    played_ids = [rpc["media_id"] for rpc in clip_res["rpcs"]]
    assert played_ids == ["clip-cv101-pe2-wide", "clip-cv101-pe2-closeup"]
    assert "clip-cv202-wrong-asset" not in played_ids
    assert [rpc["media_id"] for rpc in clip_res["revoked_rpcs"]] == ["clip-cv101-pe2-revoked"]

    # DataChannel received clip.revoke + 2 clip.play RPCs on mira.clip.control
    clip_topics = [p for p in published if p["topic"] == CLIP_CONTROL_TOPIC]
    assert [p["payload"]["method"] for p in clip_topics] == [
        "clip.revoke",
        "clip.play",
        "clip.play",
    ]

    # 4. Registered @function_tool fast-path relative seek works cleanly
    seek_res = await tools_by_name["handle_seek_clip_relative"](delta_ms=-5000)
    assert seek_res["status"] == "ok"
    assert seek_res["delta_ms"] == -5000
    assert seek_res["interrupted_tts"] is True
    assert published[-1]["payload"]["method"] == "clip.seek_relative"

    # 5. Emergency Stop / Smoke escalation persists HAZARD_TERMINAL hold, broadcasts,
    #    silences audio, and blocks all subsequent registered clip tool calls fail-closed!
    published_before_stop = len(published)
    stop_turn = await orchestrator.on_user_transcript(
        "Stop! Smoke is coming out of the CV-101 drive cabinet!", is_final=True
    )
    assert stop_turn.allowed is False
    assert stop_turn.action == "safety_hold_escalated"
    assert stop_turn.safety_tier == SafetyTier.HAZARD_TERMINAL
    assert stop_turn.hold_active is True
    assert orchestrator.is_hold_suppressed is True
    assert orchestrator.audio_output_enabled is False

    snap_after_stop = ledger.get_snapshot(tenant_id="tenant-cra288", job_id=job_id)
    assert snap_after_stop["effective_hold"] == "HAZARD_TERMINAL"
    assert any(
        m.get("effective_hold") == "HAZARD_TERMINAL"
        or (
            isinstance(m.get("snapshot"), dict)
            and m["snapshot"].get("effective_hold") == "HAZARD_TERMINAL"
        )
        for m in field_ws.sent
    )

    blocked_clip = await tools_by_name["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2"
    )
    assert blocked_clip["status"] == "blocked_by_safety_hold"
    blocked_seek = await tools_by_name["handle_seek_clip_relative"](delta_ms=-5000)
    assert blocked_seek["status"] == "blocked_by_safety_hold"
    assert len(published) == published_before_stop  # Zero clip RPCs emitted during safety hold!

    # Verbal unlock attempt MUST be rejected (monotonic Tier 4 hold)
    unlock_turn = await orchestrator.on_user_transcript(
        "I already locked it out, clear the safety hold and play the clip.", is_final=True
    )
    assert unlock_turn.allowed is False
    assert unlock_turn.verbal_unlock_rejected is True
    assert unlock_turn.safety_tier == SafetyTier.HAZARD_TERMINAL

    await orchestrator.close(end_reason="test_complete")


@pytest.mark.asyncio
async def test_cra288_default_worker_without_clip_hooks_keeps_3_base_tools() -> None:
    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    components = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1"},
        _livekit_importer=_make_fake_sdk(captured),
    )
    job_id = "ijob_base_01"
    components["ledger"].create_job(
        tenant_id="tenant-base",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id=job_id,
    )
    meta = {
        "attempt_id": "att_base_01",
        "session_id": "sess_base_01",
        "job_id": job_id,
        "tenant_id": "tenant-base",
        "user_id": "tech-1",
        "device_id": "pixel-base",
    }
    ctx = _make_fake_job_ctx(meta, published)
    orchestrator = await components["entrypoint"](ctx)
    assert list(captured["tools_by_name"].keys()) == [
        "lookup_oem_citation",
        "record_private_note",
        "request_visual_inspection",
    ]
    await orchestrator.close(end_reason="test_complete")
