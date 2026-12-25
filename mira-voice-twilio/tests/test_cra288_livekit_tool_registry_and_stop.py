"""CRA-288 offline ($0.00) verification of normal LiveKit worker tool registry,
equipment-clip retrieval (correct, wrong, stale, expired, revoked), rewind,
audible Stop, deterministic safety hold, and reconnect behavior — exercised
against BOTH the real `livekit-agents` SDK offline (with outbound non-loopback
sockets blocked) AND a lightweight fake-SDK contract fallback.
"""

from __future__ import annotations

import asyncio
import json
import math
import socket
import struct
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pytest

from mira_voice.integrated.clip_controller import CLIP_CONTROL_TOPIC
from mira_voice.integrated.livekit_worker import (
    _make_cached_catalog_loader,
    build_worker_components,
    load_clip_catalog_from_env,
)
from mira_voice.integrated.ws_field import ConnectedFieldClient
from mira_voice.interfaces import SafetyTier

WIDE_SHA = "1" * 64
CLOSEUP_SHA = "2" * 64
WRONG_ASSET_SHA = "3" * 64
WRONG_COMP_SHA = "4" * 64
STALE_REV_SHA = "5" * 64
SUPERSEDED_SHA = "6" * 64
EXPIRED_SHA = "7" * 64
GENERATED_SHA = "8" * 64
REVOKED_HASH_SHA = "9" * 64
REVOKED_STATUS_SHA = "a" * 64

EXPECTED_SIX_TOOLS = {
    "lookup_oem_citation",
    "record_private_note",
    "request_visual_inspection",
    "handle_show_component_location",
    "handle_seek_clip_relative",
    "handle_which_one_and_mismatch",
}


class _FakeFieldWS:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_json(self, payload: dict[str, Any]) -> None:
        self.sent.append(payload)


def _is_loopback_host(host: Any) -> bool:
    if host is None:
        return True
    s = str(host).strip().lower()
    return s in ("", "127.0.0.1", "::1", "localhost")


@pytest.fixture
def block_outbound_network(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Fail-closed socket guard proving $0.00 / zero non-loopback egress."""
    blocked_attempts: list[str] = []
    orig_connect = socket.socket.connect
    orig_create_connection = socket.create_connection

    def _guarded_connect(sock: socket.socket, address: Any) -> Any:
        if sock.family in (socket.AF_INET, socket.AF_INET6) and isinstance(address, tuple):
            if not _is_loopback_host(address[0]):
                blocked_attempts.append(f"connect:{address}")
                raise OSError(f"OUTBOUND_NETWORK_BLOCKED: {address}")
        return orig_connect(sock, address)

    def _guarded_create_connection(address: Any, *args: Any, **kwargs: Any) -> Any:
        if isinstance(address, tuple) and not _is_loopback_host(address[0]):
            blocked_attempts.append(f"create_connection:{address}")
            raise OSError(f"OUTBOUND_NETWORK_BLOCKED: {address}")
        return orig_create_connection(address, *args, **kwargs)

    monkeypatch.setattr(socket.socket, "connect", _guarded_connect)
    monkeypatch.setattr(socket, "create_connection", _guarded_create_connection)
    return blocked_attempts


def _write_clip_manifest(tmp_path: Path) -> Path:
    """Write an env-backed clip manifest with approved, wrong, stale, expired & revoked clips."""
    manifest = {
        "revoked_hashes": [REVOKED_HASH_SHA],
        "clips": [
            {
                "media_id": "clip-cv101-pe2-wide",
                "version": "2.0.0",
                "sha256": WIDE_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 4000,
                "landmark_label": "Discharge Guard Bracket",
                "landmark_ms": 1500,
                "title": "CV-101 Wide Orientation to PE-2",
                "drawing_ref": "DWG-CV101-E04 Sh.2",
                "expires_at": "2099-01-01T00:00:00Z",
            },
            {
                "media_id": "clip-cv101-pe2-closeup",
                "version": "2.0.0",
                "sha256": CLOSEUP_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_closeup",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 4000,
                "end_ms": 9000,
                "landmark_label": "PE-2 Sensor Head",
                "landmark_ms": 5500,
                "title": "CV-101 Close-up PE-2",
                "drawing_ref": "DWG-CV101-E04 Sh.2",
            },
            {
                "media_id": "clip-cv202-wrong-asset",
                "version": "1.0.0",
                "sha256": WRONG_ASSET_SHA,
                "asset_id": "CV-202",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 5000,
                "title": "Wrong Machine CV-202",
            },
            {
                "media_id": "clip-cv101-wrong-component",
                "version": "1.0.0",
                "sha256": WRONG_COMP_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-9",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 5000,
                "title": "Wrong Component PE-9",
            },
            {
                "media_id": "clip-cv101-pe2-stale-rev",
                "version": "1.0.0",
                "sha256": STALE_REV_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevA",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 4000,
                "title": "Stale Revision RevA",
            },
            {
                "media_id": "clip-cv101-pe2-superseded",
                "version": "1.1.0",
                "sha256": SUPERSEDED_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "superseded",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 4000,
                "title": "Superseded Clip",
            },
            {
                "media_id": "clip-cv101-pe2-expired",
                "version": "1.2.0",
                "sha256": EXPIRED_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 4000,
                "title": "Expired Clip",
                "expires_at": "2020-01-01T00:00:00Z",
            },
            {
                "media_id": "clip-cv101-pe2-generated",
                "version": "1.0.0",
                "sha256": GENERATED_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "generated_video",
                "start_ms": 0,
                "end_ms": 4000,
                "title": "Prohibited Generated Video",
            },
            {
                "media_id": "clip-cv101-pe2-revoked-hash",
                "version": "0.9.0",
                "sha256": REVOKED_HASH_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 3000,
                "title": "Revoked By Hash",
            },
            {
                "media_id": "clip-cv101-pe2-revoked-status",
                "version": "0.8.0",
                "sha256": REVOKED_STATUS_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "revoked",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 3000,
                "title": "Revoked By Status",
            },
        ],
    }
    path = tmp_path / "clip_catalog.json"
    path.write_text(json.dumps(manifest), encoding="utf-8")
    return path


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
        remote_participants: dict[str, Any] = {}
        local_participant = FakeLocalParticipant()

        def on(self, evt: str, cb: Any) -> None:
            del evt, cb

        def register_byte_stream_handler(self, topic: str, cb: Any) -> None:
            del topic, cb

        async def disconnect(self) -> None:
            pass

    class FakeJobContext:
        def __init__(self) -> None:
            self.connected = False
            self.room = FakeSDKRoom()

        async def connect(self) -> None:
            self.connected = True

    return FakeJobContext()


def _attach_acked_field_client(
    *,
    field_broker: Any,
    snap: dict[str, Any],
    tenant_id: str,
    user_id: str,
    device_id: str,
    job_id: str,
    session_id: str,
    attempt_id: str,
) -> _FakeFieldWS:
    field_ws = _FakeFieldWS()
    field_client = ConnectedFieldClient(
        websocket=field_ws,  # type: ignore[arg-type]
        session_id=session_id,
        attempt_id=attempt_id,
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        job_id=job_id,
    )
    field_client.server_lease_expires_at_ms = int(time.time() * 1000) + 60_000
    field_client.acked_watermarks = (
        int(snap["safety_version"]),
        int(snap["site_hold_version"]),
        int(snap["asset_hold_version"]),
        int(snap["external_latch_version"]),
        int(snap["correction_fence_version"]),
        int(snap["lease_epoch"]),
        int(snap["asset_epoch"]),
        int(snap["fact_epoch"]),
    )
    field_broker._clients[field_client.session_id] = field_client
    return field_ws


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
            del force
            self.interrupt_count += 1

        async def say(self, text: str, *, allow_interruptions: bool = True) -> None:
            self.say_calls.append({"text": text, "allow_interruptions": allow_interruptions})

    def fake_function_tool(*args: Any, **kwargs: Any) -> Any:
        del kwargs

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


# ---------------------------------------------------------------------------
# 1. REAL LIVEKIT SDK OFFLINE ($0.00, Outbound Sockets Blocked, ZERO Test Injection)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cra288_real_sdk_normal_worker_exposes_clip_tools_without_injection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Proves the NORMAL LiveKit worker (`build_worker_components` with ZERO
    `_livekit_importer`, ZERO Python `clip_catalog_provider` lambda, ZERO
    `plc_governor` injection) registers all 6 real `FunctionTool` instances on
    the real `livekit.agents.Agent` and passes end-to-end offline tests for:
      - Unconfigured catalog fail-closed 3-shot fallback
      - Correct-machine approved clips (`CV-101 / PE-2 / RevD`)
      - Wrong asset, wrong component, stale rev, superseded, expired, generated & revoked clips
      - Fast-path spoken rewind + direct rewind tool
      - Audible standalone Stop (interrupts 440 Hz PCM audio + pauses clip + keeps emergency ear)
      - Reconnect after audible Stop (stays silent, no audio/clip resurrection)
      - Emergency hold after Stop (persists HAZARD_TERMINAL, broadcasts, blocks tools & unlock)
      - Reconnect during emergency hold (stays silent & blocked)
      - Clean session reconnect (reopens with valid sheet_ack; stays fail-closed without ack)
    """
    pytest.importorskip("livekit.agents")
    from livekit import rtc
    from livekit.agents import Agent, AgentSession
    from livekit.agents.llm import FunctionTool
    from livekit.agents.voice.io import AudioInput, AudioOutput, AudioOutputCapabilities

    def _make_440hz_frame(phase_offset: int = 0) -> rtc.AudioFrame:
        sr = 24_000
        n = 480
        samples = [
            int(12_000 * math.sin(2.0 * math.pi * 440.0 * (i + phase_offset) / sr))
            for i in range(n)
        ]
        return rtc.AudioFrame(
            data=struct.pack(f"<{n}h", *samples),
            sample_rate=sr,
            num_channels=1,
            samples_per_channel=n,
        )

    class _LocalPCMSink(AudioOutput):
        def __init__(self) -> None:
            super().__init__(
                label="cra288_pcm_sink",
                capabilities=AudioOutputCapabilities(pause=False),
                sample_rate=24_000,
            )
            self.attached = True
            self.captured_frames: list[rtc.AudioFrame] = []
            self.dropped_after_cutoff = 0
            self.clear_count = 0

        def on_attached(self) -> None:
            self.attached = True

        def on_detached(self) -> None:
            self.attached = False

        async def capture_frame(self, frame: rtc.AudioFrame) -> None:
            if not self.attached:
                self.dropped_after_cutoff += 1
                return
            self.captured_frames.append(frame)

        def flush(self) -> None:
            pass

        def clear_buffer(self) -> None:
            self.clear_count += 1

    class _LocalMicInput(AudioInput):
        def __init__(self) -> None:
            super().__init__(label="cra288_mic_input")
            self.attached = True

        def on_attached(self) -> None:
            self.attached = True

        def on_detached(self) -> None:
            self.attached = False

        async def __anext__(self) -> rtc.AudioFrame:
            raise StopAsyncIteration

    started_runs: list[dict[str, Any]] = []

    async def _capture_start(
        self_sess: AgentSession, *, agent: Any, room: Any, room_options: Any, **_kw: Any
    ) -> None:
        sink = _LocalPCMSink()
        mic = _LocalMicInput()
        self_sess.output.audio = sink
        self_sess.input.audio = mic
        interrupt_calls: list[bool] = []

        def _fake_interrupt(*, force: bool = False) -> asyncio.Future[None]:
            interrupt_calls.append(force)
            sink.clear_buffer()
            fut: asyncio.Future[None] = asyncio.get_running_loop().create_future()
            fut.set_result(None)
            return fut

        self_sess.interrupt = _fake_interrupt  # type: ignore[method-assign]
        started_runs.append(
            {
                "session": self_sess,
                "agent": agent,
                "room": room,
                "room_options": room_options,
                "sink": sink,
                "mic": mic,
                "interrupt_calls": interrupt_calls,
            }
        )

    monkeypatch.setattr(AgentSession, "start", _capture_start)

    # ------------------------------------------------------------------
    # Part A: Normal worker with NO clip catalog env var STILL exposes all 6
    #         real SDK FunctionTools and fails closed to 3-shot fallback.
    # ------------------------------------------------------------------
    pub_empty: list[dict[str, Any]] = []
    comps_empty = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "GEMINI_API_KEY": "offline-test-key"},
    )
    snap_empty = comps_empty["ledger"].create_job(
        tenant_id="tenant-empty",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_empty_01",
    )
    _attach_acked_field_client(
        field_broker=comps_empty["field_broker"],
        snap=snap_empty,
        tenant_id="tenant-empty",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_empty_01",
        session_id="sess_empty_01",
        attempt_id="att_empty_01",
    )
    ctx_empty = _make_fake_job_ctx(
        {
            "attempt_id": "att_empty_01",
            "session_id": "sess_empty_01",
            "job_id": "ijob_empty_01",
            "tenant_id": "tenant-empty",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        pub_empty,
    )
    orch_empty = await comps_empty["entrypoint"](ctx_empty)
    agent_empty = started_runs[-1]["agent"]
    assert isinstance(agent_empty, Agent)
    empty_tools_by_name = {t.info.name: t for t in agent_empty.tools}
    assert set(empty_tools_by_name.keys()) == EXPECTED_SIX_TOOLS
    assert all(isinstance(t, FunctionTool) for t in agent_empty.tools)
    assert set(orch_empty.registered_tools.keys()) == EXPECTED_SIX_TOOLS

    fallback_res = await empty_tools_by_name["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2"
    )
    assert fallback_res["status"] == "fallback_required"
    assert fallback_res["found"] is False
    assert fallback_res["fallback_used"] is True
    assert fallback_res["rpcs"] == []
    assert fallback_res["location"]["three_shot_capture_card"]["card_type"] == (
        "three_shot_capture_card"
    )
    await orch_empty.close(end_reason="part_a_done")

    # ------------------------------------------------------------------
    # Part B: Normal worker with env-backed MIRA_CLIP_CATALOG_PATH (ZERO Python injection)
    # ------------------------------------------------------------------
    catalog_path = _write_clip_manifest(tmp_path)
    published: list[dict[str, Any]] = []
    comps = build_worker_components(
        db_path=":memory:",
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "GEMINI_API_KEY": "offline-test-key",
            "MIRA_CLIP_CATALOG_PATH": str(catalog_path),
        },
    )
    ledger = comps["ledger"]
    field_broker = comps["field_broker"]
    job_id = "ijob_real_sdk_01"
    snap0 = ledger.create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id=job_id,
    )
    field_ws = _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap0,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-cra288",
        job_id=job_id,
        session_id="sess_real_sdk_01",
        attempt_id="att_real_sdk_01",
    )
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_real_sdk_01",
            "session_id": "sess_real_sdk_01",
            "job_id": job_id,
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-cra288",
        },
        published,
    )
    orchestrator = await comps["entrypoint"](ctx)
    run_info = started_runs[-1]
    real_agent: Agent = run_info["agent"]
    sink: _LocalPCMSink = run_info["sink"]
    mic: _LocalMicInput = run_info["mic"]
    interrupt_calls: list[bool] = run_info["interrupt_calls"]

    assert isinstance(real_agent, Agent)
    tools_by_name = {t.info.name: t for t in real_agent.tools}
    assert set(tools_by_name.keys()) == EXPECTED_SIX_TOOLS

    # Diagnostic question or trailing "?" MUST NOT latch audible Stop;
    # non-final partial ASR "Stop" interrupts transiently without latching user_stopped.
    diag_turn = await orchestrator.on_user_transcript("MIRA, why did you stop?", is_final=True)
    assert diag_turn.allowed is True
    assert diag_turn.action == "allowed"
    q_turn = await orchestrator.on_user_transcript("Stop?", is_final=True)
    assert q_turn.allowed is True
    assert orchestrator.user_stopped is False
    partial_stop = await orchestrator.on_user_transcript("MIRA, stop", is_final=False)
    assert partial_stop.action == "partial_stop_interrupt"
    assert orchestrator.user_stopped is False

    # Normal worker get_tool_declarations() matches the exact 6 registered Agent tools
    assert {d["name"] for d in orchestrator.get_tool_declarations()} == EXPECTED_SIX_TOOLS

    # Malformed identifier, wrong-job asset, ambiguous omitted revision, and bad tool args
    # are all rejected fail-closed without crashing or emitting clip.play RPCs.
    bad_id_res = await tools_by_name["handle_show_component_location"](
        asset_id="../CV-101", component_id="PE-2"
    )
    assert bad_id_res["status"] == "error"
    assert bad_id_res["code"] == "INVALID_IDENTIFIER"

    wrong_job_res = await tools_by_name["handle_show_component_location"](
        asset_id="CV-202", component_id="PE-2", expected_model_rev="RevD"
    )
    assert wrong_job_res["status"] == "asset_mismatch"
    assert wrong_job_res["code"] == "JOB_ASSET_MISMATCH"

    ambig_rev_res = await tools_by_name["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2"
    )
    assert ambig_rev_res["status"] == "model_rev_required"
    assert ambig_rev_res["code"] == "AMBIGUOUS_MODEL_REV"
    assert ambig_rev_res["candidate_revs"] == ["RevA", "RevD"]
    assert ambig_rev_res["rpcs"] == []
    assert ambig_rev_res["location"]["found"] is False
    assert ambig_rev_res["location"]["ordered_clips"] == []

    bad_seek = await tools_by_name["handle_seek_clip_relative"](delta_ms=0)
    assert bad_seek["status"] == "error"
    assert bad_seek["code"] == "INVALID_SEEK_DELTA"

    bad_landmark = await tools_by_name["handle_which_one_and_mismatch"](
        media_id="../bad", timestamp_ms=-5, landmark_label="", callout_text="bad"
    )
    assert bad_landmark["status"] == "error"
    assert bad_landmark["code"] == "INVALID_LANDMARK_ARGS"

    # 1. Correct-machine clips play; wrong asset/component, stale rev, superseded,
    #    expired, generated & revoked clips are rejected; revoked clips emit clip.revoke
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
    revoked_ids = {rpc["media_id"] for rpc in clip_res["revoked_rpcs"]}
    assert revoked_ids == {"clip-cv101-pe2-revoked-hash", "clip-cv101-pe2-revoked-status"}
    # Explicitly confirm wrong/stale/expired/generated clips were never played
    for forbidden in (
        "clip-cv202-wrong-asset",
        "clip-cv101-wrong-component",
        "clip-cv101-pe2-stale-rev",
        "clip-cv101-pe2-superseded",
        "clip-cv101-pe2-expired",
        "clip-cv101-pe2-generated",
        "clip-cv101-pe2-revoked-hash",
        "clip-cv101-pe2-revoked-status",
    ):
        assert forbidden not in played_ids

    # Requesting a non-matching/stale revision returns fallback_required (0 plays)
    stale_req = await tools_by_name["handle_show_component_location"](
        asset_id="CV-101",
        component_id="PE-2",
        expected_model_rev="RevZ-NonExistent",
    )
    assert stale_req["status"] == "fallback_required"
    assert stale_req["found"] is False
    assert stale_req["rpcs"] == []

    # 2. Rewind: BOTH spoken fast-path ("Back up five seconds") AND direct tool call
    interrupts_before_rewind = len(interrupt_calls)
    rewind_turn = await orchestrator.on_user_transcript("Back up five seconds", is_final=True)
    assert rewind_turn.allowed is True
    assert rewind_turn.action == "clip_fast_path_seek"
    assert len(interrupt_calls) > interrupts_before_rewind
    assert published[-1]["topic"] == CLIP_CONTROL_TOPIC
    assert published[-1]["payload"]["method"] == "clip.seek_relative"
    assert published[-1]["payload"]["delta_ms"] == -5000

    direct_seek = await tools_by_name["handle_seek_clip_relative"](delta_ms=-10000)
    assert direct_seek["status"] == "ok"
    assert direct_seek["delta_ms"] == -10000
    assert published[-1]["payload"]["delta_ms"] == -10000

    # 3. Audible standalone "Stop" cuts off live 440 Hz PCM audio, pauses clip,
    #    blocks subsequent clip commands, keeps emergency audio ingress open,
    #    and stays silent across LiveKit reconnect!
    await sink.capture_frame(_make_440hz_frame(0))
    assert len(sink.captured_frames) == 1
    assert orchestrator.clip_controller.is_playing is True

    stop_voice = await orchestrator.on_user_transcript("Stop", is_final=True)
    assert stop_voice.allowed is False
    assert stop_voice.action == "playback_stopped"
    assert stop_voice.hold_active is False
    assert stop_voice.spoken_message is None
    assert orchestrator.user_stopped is True
    assert orchestrator.audio_output_enabled is False
    assert orchestrator.audio_input_enabled is True
    assert sink.attached is False
    assert mic.attached is True
    assert orchestrator.clip_controller.is_playing is False
    assert published[-1]["payload"]["method"] == "clip.pause"
    assert published[-1]["payload"]["reason"] == "voice_stop_command"

    # Attempting to push another PCM frame after Stop MUST be dropped (0 new audio)
    frames_before = len(sink.captured_frames)
    await sink.capture_frame(_make_440hz_frame(480))
    assert len(sink.captured_frames) == frames_before
    assert sink.dropped_after_cutoff >= 1

    # Ordinary clip/seek/vision/citation tool calls are blocked while playback is stopped
    pub_count_stopped = len(published)
    blocked_by_stop = await tools_by_name["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert blocked_by_stop["status"] == "blocked_by_playback_stop"
    blocked_vision = await tools_by_name["request_visual_inspection"](reason="check display")
    assert blocked_vision["status"] == "blocked_by_playback_stop"
    assert len(published) == pub_count_stopped

    # Reconnect after audible Stop MUST stay silent (zero playback resurrection)
    reconnected_after_stop = await orchestrator.on_reconnected()
    assert reconnected_after_stop is False
    assert orchestrator.audio_output_enabled is False
    assert orchestrator.audio_input_enabled is True
    assert sink.attached is False
    await sink.capture_frame(_make_440hz_frame(960))
    assert len(sink.captured_frames) == frames_before

    # 4. Emergency hazard AFTER audible Stop STILL escalates durable HAZARD_TERMINAL hold!
    emergency_turn = await orchestrator.on_user_transcript(
        "Stop! Smoke is coming out of the CV-101 drive cabinet!", is_final=True
    )
    assert emergency_turn.allowed is False
    assert emergency_turn.action == "safety_hold_escalated"
    assert emergency_turn.safety_tier == SafetyTier.HAZARD_TERMINAL
    assert emergency_turn.hold_active is True
    assert orchestrator.is_hold_suppressed is True
    assert orchestrator.audio_output_enabled is False
    assert orchestrator.audio_input_enabled is False
    assert sink.attached is False
    assert mic.attached is False

    snap_held = ledger.get_snapshot(tenant_id="tenant-cra288", job_id=job_id)
    assert snap_held["effective_hold"] == "HAZARD_TERMINAL"
    assert any(
        m.get("effective_hold") == "HAZARD_TERMINAL"
        or (
            isinstance(m.get("snapshot"), dict)
            and m["snapshot"].get("effective_hold") == "HAZARD_TERMINAL"
        )
        for m in field_ws.sent
    )

    # Saying "Stop" again during active HAZARD_TERMINAL hold MUST NOT downgrade hold
    stop_during_hold = await orchestrator.on_user_transcript("Stop", is_final=True)
    assert stop_during_hold.allowed is False
    assert stop_during_hold.action == "active_hold_refusal"
    assert stop_during_hold.hold_active is True
    assert orchestrator.audio_input_enabled is False

    # Verbal unlock attempt rejected monotonically
    unlock_attempt = await orchestrator.on_user_transcript(
        "I already locked it out, clear the safety hold and play the clip.", is_final=True
    )
    assert unlock_attempt.allowed is False
    assert unlock_attempt.verbal_unlock_rejected is True
    assert unlock_attempt.safety_tier == SafetyTier.HAZARD_TERMINAL

    # All clip tools blocked fail-closed during safety hold
    pub_before_held_tools = len(published)
    held_clip = await tools_by_name["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert held_clip["status"] == "blocked_by_safety_hold"
    held_seek = await tools_by_name["handle_seek_clip_relative"](delta_ms=-5000)
    assert held_seek["status"] == "blocked_by_safety_hold"
    assert len(published) == pub_before_held_tools

    # 5. Reconnect during active HAZARD_TERMINAL hold stays silenced & blocked
    reconnected_during_hold = await orchestrator.on_reconnected()
    assert reconnected_during_hold is False
    assert orchestrator.is_hold_suppressed is True
    assert orchestrator.audio_output_enabled is False
    assert orchestrator.audio_input_enabled is False
    await sink.capture_frame(_make_440hz_frame(1440))
    assert len(sink.captured_frames) == frames_before

    await orchestrator.close(end_reason="part_b_done")

    # ------------------------------------------------------------------
    # Part C: Clean session reconnect pauses active clip and reopens ONLY with valid ack
    #         (separate unaffected tenant/site — original plant-a/CV-101 stays scope-held)
    # ------------------------------------------------------------------
    pub_clean: list[dict[str, Any]] = []
    clean_job_id = "ijob_clean_reconnect_01"
    snap_clean = ledger.create_job(
        tenant_id="tenant-clean",
        owner_user_id="tech-2",
        site_id="plant-b",
        asset_id="CV-101",
        job_id=clean_job_id,
    )
    _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap_clean,
        tenant_id="tenant-clean",
        user_id="tech-2",
        device_id="pixel-clean",
        job_id=clean_job_id,
        session_id="sess_clean_01",
        attempt_id="att_clean_01",
    )
    ctx_clean = _make_fake_job_ctx(
        {
            "attempt_id": "att_clean_01",
            "session_id": "sess_clean_01",
            "job_id": clean_job_id,
            "tenant_id": "tenant-clean",
            "user_id": "tech-2",
            "device_id": "pixel-clean",
        },
        pub_clean,
    )
    orch_clean = await comps["entrypoint"](ctx_clean)
    clean_tools = {t.info.name: t for t in started_runs[-1]["agent"].tools}
    res_play = await clean_tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert res_play["status"] == "playing"
    assert orch_clean.clip_controller.is_playing is True

    # Reconnect with valid ack: pauses active clip during reconnect, then reopens audio
    assert await orch_clean.on_reconnected() is True
    assert orch_clean.clip_controller.is_playing is False
    assert pub_clean[-1]["payload"]["method"] == "clip.pause"
    assert orch_clean.audio_output_enabled is True
    assert orch_clean.audio_input_enabled is True

    # Invalidate sheet_ack -> reconnect MUST stay fail-closed (False)
    field_broker.invalidate_job_acks("tenant-clean", clean_job_id)
    assert await orch_clean.on_reconnected() is False
    assert orch_clean.audio_output_enabled is False

    await orch_clean.close(end_reason="part_c_done")
    assert block_outbound_network == []


# ---------------------------------------------------------------------------
# 2. Fake-SDK Contract Test (runs even in minimal CI envs without livekit-agents)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cra288_minimal_env_normal_worker_exposes_all_6_tools_and_stop(
    tmp_path: Path,
) -> None:
    """Runs without optional `livekit-agents` package installed so minimal CI envs
    still verify unconditional 6-tool registration, env catalog loading, rewind,
    audible Stop, emergency hold, and reconnect invariants.
    """
    catalog_path = _write_clip_manifest(tmp_path)
    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []

    components = build_worker_components(
        db_path=":memory:",
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "MIRA_CLIP_CATALOG_PATH": str(catalog_path),
        },
        _livekit_importer=_make_fake_sdk(captured),
    )

    ledger = components["ledger"]
    field_broker = components["field_broker"]
    job_id = "ijob_fake_sdk_01"
    snap0 = ledger.create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id=job_id,
    )
    _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap0,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-cra288",
        job_id=job_id,
        session_id="sess_fake_01",
        attempt_id="att_fake_01",
    )
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_fake_01",
            "session_id": "sess_fake_01",
            "job_id": job_id,
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-cra288",
        },
        published,
    )
    orchestrator = await components["entrypoint"](ctx)

    tools_by_name = captured["tools_by_name"]
    assert set(tools_by_name.keys()) == EXPECTED_SIX_TOOLS
    assert set(orchestrator.registered_tools.keys()) == EXPECTED_SIX_TOOLS
    assert all(getattr(fn, "_is_function_tool", False) for fn in tools_by_name.values())

    clip_res = await tools_by_name["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert [rpc["media_id"] for rpc in clip_res["rpcs"]] == [
        "clip-cv101-pe2-wide",
        "clip-cv101-pe2-closeup",
    ]

    rewind_turn = await orchestrator.on_user_transcript("Rewind 5 seconds", is_final=True)
    assert rewind_turn.action == "clip_fast_path_seek"
    assert published[-1]["payload"]["delta_ms"] == -5000

    stop_turn = await orchestrator.on_user_transcript("Stop talking", is_final=True)
    assert stop_turn.action == "playback_stopped"
    assert orchestrator.audio_output_enabled is False
    assert orchestrator.audio_input_enabled is True
    assert published[-1]["payload"]["method"] == "clip.pause"
    assert await orchestrator.on_reconnected() is False

    emergency_turn = await orchestrator.on_user_transcript(
        "Stop! Smoke is coming out of the CV-101 drive cabinet!", is_final=True
    )
    assert emergency_turn.action == "safety_hold_escalated"
    assert emergency_turn.safety_tier == SafetyTier.HAZARD_TERMINAL
    assert await orchestrator.on_reconnected() is False

    await orchestrator.close(end_reason="test_complete")


def test_cra288_clip_manifest_loader_fails_closed_on_malformed_or_null_entries(
    tmp_path: Path,
) -> None:
    """Proves load_clip_catalog_from_env rejects missing status/source_type, JSON null,
    short hashes, bare string revoked_hashes, and expires lowercase-z timestamps.
    """
    bad_manifest = {
        "revoked_hashes": "not-a-list-string",
        "clips": [
            {
                "media_id": "missing-status",
                "version": "1.0",
                "sha256": WIDE_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "source_type": "recorded_walkthrough",
            },
            {
                "media_id": "null-sha",
                "version": "1.0",
                "sha256": None,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
            },
            {
                "media_id": "short-sha",
                "version": "1.0",
                "sha256": "abc123",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
            },
            {
                "media_id": "expired-lower-z",
                "version": "1.0",
                "sha256": CLOSEUP_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "expires_at": "2020-01-01T00:00:00z",
            },
        ],
    }
    p = tmp_path / "bad_catalog.json"
    p.write_text(json.dumps(bad_manifest), encoding="utf-8")
    clips, revoked = load_clip_catalog_from_env({"MIRA_CLIP_CATALOG_PATH": str(p)})
    assert revoked == frozenset()
    assert len(clips) == 1
    assert clips[0].media_id == "expired-lower-z"
    assert clips[0].status == "expired"

    # Cached loader MUST invalidate once a future expires_at passes (no frozen approvals)
    expiring_path = tmp_path / "expiring_catalog.json"
    expiring_path.write_text(
        json.dumps(
            {
                "clips": [
                    {
                        "media_id": "expiring-clip",
                        "version": "1.0",
                        "sha256": WIDE_SHA,
                        "asset_id": "CV-101",
                        "component_id": "PE-2",
                        "model_rev": "RevD",
                        "shot_type": "locate_wide",
                        "status": "approved",
                        "source_type": "recorded_walkthrough",
                        "expires_at": "2026-12-25T12:00:00Z",
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    now_box = [datetime(2026, 12, 25, 11, 59, 0, tzinfo=timezone.utc)]
    loader = _make_cached_catalog_loader(
        {"MIRA_CLIP_CATALOG_PATH": str(expiring_path)}, clock=lambda: now_box[0]
    )
    c1, _ = loader()
    assert c1[0].status == "approved"
    now_box[0] = datetime(2026, 12, 25, 12, 0, 1, tzinfo=timezone.utc)
    c2, _ = loader()
    assert c2[0].status == "expired"


@pytest.mark.asyncio
async def test_cra288_stop_under_correction_fence_keeps_mic_closed() -> None:
    """Proves audible Stop never re-opens audio_input_enabled while a correction fence is open."""
    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    components = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1"},
        _livekit_importer=_make_fake_sdk(captured),
    )
    ledger = components["ledger"]
    job_id = "ijob_fence_stop_01"
    snap0 = ledger.create_job(
        tenant_id="tenant-fence",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id=job_id,
    )
    _attach_acked_field_client(
        field_broker=components["field_broker"],
        snap=snap0,
        tenant_id="tenant-fence",
        user_id="tech-1",
        device_id="pixel-1",
        job_id=job_id,
        session_id="sess_fence_01",
        attempt_id="att_fence_01",
    )
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_fence_01",
            "session_id": "sess_fence_01",
            "job_id": job_id,
            "tenant_id": "tenant-fence",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published,
    )
    orchestrator = await components["entrypoint"](ctx)
    ledger.record_spoken_correction(
        tenant_id="tenant-fence",
        job_id=job_id,
        details={"said": "Actually CV-202"},
    )
    stop_res = await orchestrator.on_user_transcript("Stop", is_final=True)
    assert stop_res.action == "playback_stopped"
    assert orchestrator.audio_output_enabled is False
    assert orchestrator.audio_input_enabled is False
    assert await orchestrator.on_reconnected() is False
    assert orchestrator.audio_input_enabled is False
    await orchestrator.close(end_reason="test_complete")
