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
import shutil
import socket
import struct
import subprocess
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
    "stage_passdown_draft",
    "correct_equipment_model",
    "get_job_memory",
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
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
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
                "url": "https://media.factorylm.local/tenant-cra288/cv101-pe2-wide.mp4",
                "approved_date": "2026-12-20",
                "expires_at": "2099-01-01T00:00:00Z",
            },
            {
                "media_id": "clip-cv101-pe2-closeup",
                "version": "2.0.0",
                "sha256": CLOSEUP_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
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
                "url": "https://media.factorylm.local/tenant-cra288/cv101-pe2-closeup.mp4",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "clip-clean-cv101-pe2-wide",
                "version": "2.0.0",
                "sha256": "b" * 64,
                "tenant_id": "tenant-clean",
                "site_id": "plant-b",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 4000,
                "landmark_label": "Plant B Guard Bracket",
                "landmark_ms": 1500,
                "title": "Plant B CV-101 Wide Orientation to PE-2",
                "drawing_ref": "DWG-PLANTB-CV101-E01",
                "url": "https://media.factorylm.local/tenant-clean/cv101-pe2-wide.mp4",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "clip-cv202-wrong-asset",
                "version": "1.0.0",
                "sha256": WRONG_ASSET_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-202",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 5000,
                "title": "Wrong Machine CV-202",
                "url": "https://media.factorylm.local/tenant-cra288/cv202-wrong.mp4",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "clip-cv101-wrong-component",
                "version": "1.0.0",
                "sha256": WRONG_COMP_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-9",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 5000,
                "title": "Wrong Component PE-9",
                "url": "https://media.factorylm.local/tenant-cra288/cv101-pe9.mp4",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "clip-cv101-pe2-stale-rev",
                "version": "1.0.0",
                "sha256": STALE_REV_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevA",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 4000,
                "title": "Stale Revision RevA",
                "url": "https://media.factorylm.local/tenant-cra288/cv101-reva.mp4",
                "approved_date": "2025-01-10",
            },
            {
                "media_id": "clip-cv101-pe2-superseded",
                "version": "1.1.0",
                "sha256": SUPERSEDED_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "superseded",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 4000,
                "title": "Superseded Clip",
                "url": "https://media.factorylm.local/tenant-cra288/cv101-superseded.mp4",
                "approved_date": "2025-06-01",
            },
            {
                "media_id": "clip-cv101-pe2-expired",
                "version": "1.2.0",
                "sha256": EXPIRED_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 4000,
                "title": "Expired Clip",
                "url": "https://media.factorylm.local/tenant-cra288/cv101-expired.mp4",
                "approved_date": "2019-01-01",
                "expires_at": "2020-01-01T00:00:00Z",
            },
            {
                "media_id": "clip-cv101-pe2-generated",
                "version": "1.0.0",
                "sha256": GENERATED_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "generated_video",
                "start_ms": 0,
                "end_ms": 4000,
                "title": "Prohibited Generated Video",
                "url": "https://media.factorylm.local/tenant-cra288/cv101-gen.mp4",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "clip-cv101-pe2-revoked-hash",
                "version": "0.9.0",
                "sha256": REVOKED_HASH_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 3000,
                "title": "Revoked By Hash",
                "url": "https://media.factorylm.local/tenant-cra288/cv101-revoked-hash.mp4",
                "approved_date": "2026-01-01",
            },
            {
                "media_id": "clip-cv101-pe2-revoked-status",
                "version": "0.8.0",
                "sha256": REVOKED_STATUS_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "revoked",
                "source_type": "recorded_walkthrough",
                "start_ms": 0,
                "end_ms": 3000,
                "title": "Revoked By Status",
                "url": "https://media.factorylm.local/tenant-cra288/cv101-revoked-status.mp4",
                "approved_date": "2026-01-01",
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
    assert clip_res["status"] == "queued"
    assert clip_res["playback_confirmed"] is False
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
    # Reconciled #6684 P0-05 + #6683 contract: once Stop is latched, outbound playback stays
    # strictly cut off (sink detached, 0 speech) while emergency-ear ingress remains open for
    # secondary hazards (all non-emergency turns/tools remain blocked by active HAZARD_TERMINAL).
    assert orchestrator.audio_input_enabled is True
    assert sink.attached is False
    assert mic.attached is True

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
    assert orchestrator.audio_output_enabled is False
    assert orchestrator.audio_input_enabled is True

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
    assert orchestrator.audio_input_enabled is True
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
    assert res_play["status"] == "sent"
    assert res_play["playback_confirmed"] is False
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
    """Proves load_clip_catalog_from_env rejects missing status/source_type/url/scope, JSON null,
    short hashes, unsafe URLs, and expires lowercase-z timestamps + invalidates cache on expiry.
    """
    bad_manifest = {
        "revoked_hashes": [],
        "clips": [
            {
                "media_id": "missing-status",
                "version": "1.0",
                "sha256": WIDE_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "source_type": "recorded_walkthrough",
                "url": "https://media.factorylm.local/a.mp4",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "null-sha",
                "version": "1.0",
                "sha256": None,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "url": "https://media.factorylm.local/b.mp4",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "short-sha",
                "version": "1.0",
                "sha256": "abc123",
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "url": "https://media.factorylm.local/c.mp4",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "unsafe-url",
                "version": "1.0",
                "sha256": WIDE_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "url": "javascript:alert(1)",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "missing-scope",
                "version": "1.0",
                "sha256": WIDE_SHA,
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "url": "https://media.factorylm.local/d.mp4",
                "approved_date": "2026-12-20",
            },
            {
                "media_id": "expired-lower-z",
                "version": "1.0",
                "sha256": CLOSEUP_SHA,
                "tenant_id": "tenant-cra288",
                "site_id": "plant-a",
                "asset_id": "CV-101",
                "component_id": "PE-2",
                "model_rev": "RevD",
                "shot_type": "locate_wide",
                "status": "approved",
                "source_type": "recorded_walkthrough",
                "url": "https://media.factorylm.local/e.mp4",
                "approved_date": "2019-12-01",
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
                        "tenant_id": "tenant-cra288",
                        "site_id": "plant-a",
                        "asset_id": "CV-101",
                        "component_id": "PE-2",
                        "model_rev": "RevD",
                        "shot_type": "locate_wide",
                        "status": "approved",
                        "source_type": "recorded_walkthrough",
                        "url": "https://media.factorylm.local/expiring.mp4",
                        "approved_date": "2026-12-20",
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


# ---------------------------------------------------------------------------
# 3. Codex R3 Regression Proofs (F1 - F8)
# ---------------------------------------------------------------------------


def _make_scoped_clip_entry(
    *,
    media_id: str,
    sha256: str,
    tenant_id: str | None = "tenant-cra288",
    site_id: str | None = "plant-a",
    asset_id: str = "CV-101",
    component_id: str = "PE-2",
    model_rev: str = "RevD",
    shot_type: str = "locate_wide",
    status: str = "approved",
    source_type: str = "recorded_walkthrough",
    start_ms: int = 0,
    end_ms: int = 4000,
    landmark_label: str | None = "Discharge Guard Bracket",
    landmark_ms: int | None = 1500,
    title: str = "Scoped Clip",
    drawing_ref: str | None = "DWG-CV101-E04 Sh.2",
    url: str | None = "https://media.factorylm.local/clips/cv101-pe2.mp4",
    approved_date: str | None = "2026-12-20",
    shared_oem: bool = False,
    captions: list[dict[str, Any]] | None = None,
    expires_at: str | None = None,
    version: str = "2.0.0",
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "media_id": media_id,
        "version": version,
        "sha256": sha256,
        "asset_id": asset_id,
        "component_id": component_id,
        "model_rev": model_rev,
        "shot_type": shot_type,
        "status": status,
        "source_type": source_type,
        "start_ms": start_ms,
        "end_ms": end_ms,
        "title": title,
    }
    if tenant_id is not None:
        entry["tenant_id"] = tenant_id
    if site_id is not None:
        entry["site_id"] = site_id
    if landmark_label is not None:
        entry["landmark_label"] = landmark_label
    if landmark_ms is not None:
        entry["landmark_ms"] = landmark_ms
    if drawing_ref is not None:
        entry["drawing_ref"] = drawing_ref
    if url is not None:
        entry["url"] = url
    if approved_date is not None:
        entry["approved_date"] = approved_date
    if shared_oem:
        entry["shared_oem"] = True
    if captions is not None:
        entry["captions"] = captions
    if expires_at is not None:
        entry["expires_at"] = expires_at
    return entry


def _make_raw_recording_job_ctx(
    meta: dict[str, Any],
    published_raw: list[dict[str, Any]],
    *,
    publish_hook: Any = None,
) -> Any:
    class FakeLocalParticipant:
        async def publish_data(
            self, payload: bytes, *, reliable: bool = True, topic: str = ""
        ) -> None:
            if publish_hook is not None:
                await publish_hook(topic, payload, reliable)
            published_raw.append(
                {
                    "topic": topic,
                    "reliable": reliable,
                    "raw": payload,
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


@pytest.mark.asyncio
async def test_cra288_f1_mobile_parse_clip_control_rpc_wire_contract(tmp_path: Path) -> None:
    """F1: Worker-published bytes for play, seek, pause, freeze, revoke, and step_update
    MUST satisfy mobile `parseClipControlRpc()` in `clip-protocol.ts`.
    """
    manifest = {
        "revoked_hashes": [REVOKED_HASH_SHA],
        "clips": [
            _make_scoped_clip_entry(
                media_id="clip-f1-wide",
                sha256=WIDE_SHA,
                shot_type="locate_wide",
                start_ms=0,
                end_ms=4000,
                landmark_label="Discharge Guard Bracket",
                landmark_ms=1500,
                url="https://media.factorylm.local/clips/f1-wide.mp4",
                approved_date="2026-12-20",
                captions=[{"startMs": 0, "endMs": 2000, "text": "Discharge guard bracket"}],
            ),
            _make_scoped_clip_entry(
                media_id="clip-f1-revoked",
                sha256=REVOKED_HASH_SHA,
                shot_type="locate_closeup",
                version="1.9.0",
                start_ms=4000,
                end_ms=8000,
                url="https://media.factorylm.local/clips/f1-revoked.mp4",
                approved_date="2026-12-19",
            ),
        ],
    }
    catalog_path = tmp_path / "f1_catalog.json"
    catalog_path.write_text(json.dumps(manifest), encoding="utf-8")

    captured: dict[str, Any] = {}
    published_raw: list[dict[str, Any]] = []
    components = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(catalog_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )
    snap = components["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_f1_01",
    )
    _attach_acked_field_client(
        field_broker=components["field_broker"],
        snap=snap,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_f1_01",
        session_id="sess_f1_01",
        attempt_id="att_f1_01",
    )
    ctx = _make_raw_recording_job_ctx(
        {
            "attempt_id": "att_f1_01",
            "session_id": "sess_f1_01",
            "job_id": "ijob_f1_01",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published_raw,
    )
    orchestrator = await components["entrypoint"](ctx)
    tools = captured["tools_by_name"]

    # Emit clip.revoke + clip.play
    play_res = await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert play_res["status"] == "sent"
    assert play_res["playback_confirmed"] is False

    # Emit clip.seek_relative
    seek_res = await tools["handle_seek_clip_relative"](delta_ms=-5000)
    assert seek_res["status"] == "ok"

    # Emit clip.freeze_landmark
    freeze_res = await tools["handle_which_one_and_mismatch"](
        media_id="clip-f1-wide",
        timestamp_ms=1500,
        landmark_label="Discharge Guard Bracket",
        callout_text="Discharge Guard Bracket on CV-101",
        component_id="PE-2",
        visual_mismatch_reported=False,
    )
    assert freeze_res["status"] == "landmark_frozen"

    # Also emit procedure.step_update to cover all 6 mobile clip-protocol RPC types
    await orchestrator.clip_controller.update_procedure_step(
        procedure_id="PM-CV101-PE2-01",
        step_id="step_1_lens",
        step_index=0,
        status="halted_mismatch",
        manual_attachment_ref="OEM-MANUAL.pdf#p12",
        session_id="sess_f1_01",
        title="Inspect PE-2 sensor",
        requires_isolation=True,
        loto_ref="LOTO-CV101-01",
    )

    # Play again so Stop emits clip.pause
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    stop_res = await orchestrator.on_user_transcript("Stop", is_final=True)
    assert stop_res.action == "playback_stopped"

    clip_packets = [p for p in published_raw if p["topic"] == CLIP_CONTROL_TOPIC]
    types_seen = [p["payload"].get("type") for p in clip_packets]
    for expected_type in (
        "clip.revoke",
        "clip.play",
        "clip.seek_relative",
        "clip.freeze_landmark",
        "procedure.step_update",
        "clip.pause",
    ):
        assert expected_type in types_seen, f"Missing mobile type {expected_type} in {types_seen}"

    # Verify exact mobile camelCase contract fields in Python
    by_type: dict[str, dict[str, Any]] = {}
    for p in clip_packets:
        by_type.setdefault(str(p["payload"].get("type")), p["payload"])

    assert by_type["clip.play"]["mediaId"] == "clip-f1-wide"
    assert by_type["clip.play"]["assetId"] == "CV-101"
    assert by_type["clip.play"]["componentId"] == "PE-2"
    assert by_type["clip.play"]["startMs"] == 0
    assert by_type["clip.play"]["endMs"] == 4000
    assert by_type["clip.play"]["sourceType"] == "RECORDED_WALKTHROUGH"
    assert by_type["clip.play"]["approvedDate"] == "2026-12-20"
    assert by_type["clip.play"]["url"] == "https://media.factorylm.local/clips/f1-wide.mp4"
    assert by_type["clip.play"]["captions"] == [
        {"startMs": 0, "endMs": 2000, "text": "Discharge guard bracket"}
    ]
    assert by_type["clip.seek_relative"]["deltaMs"] == -5000
    assert by_type["clip.freeze_landmark"]["atMs"] == 1500
    assert by_type["clip.freeze_landmark"]["landmarkLabel"] == "Discharge Guard Bracket"
    assert by_type["clip.freeze_landmark"]["assetHandle"] == "CV-101"
    assert by_type["clip.freeze_landmark"]["modelRevision"] == "RevD"
    assert by_type["clip.revoke"]["mediaId"] == "clip-f1-revoked"
    assert by_type["clip.revoke"]["version"] == "1.9.0"
    assert by_type["clip.revoke"]["reason"] == "revoked_hash"

    # Cross-language verification against actual mobile TypeScript `parseClipControlRpc`
    clip_proto_ts = (
        Path(__file__).resolve().parents[2]
        / "mira-mobile"
        / "src"
        / "service-manager"
        / "clip-protocol.ts"
    )
    bun_bin = shutil.which("bun")
    if bun_bin and clip_proto_ts.is_file():
        raw_strings = [p["raw"].decode("utf-8") for p in clip_packets]
        js_script = (
            f"import {{ parseClipControlRpc }} from {json.dumps(str(clip_proto_ts))};"
            "const inputs = JSON.parse(await Bun.stdin.text());"
            "const enc = new TextEncoder();"
            "const out = inputs.map((s) => parseClipControlRpc(enc.encode(s)));"
            "console.log(JSON.stringify(out));"
        )
        proc = subprocess.run(
            [bun_bin, "-e", js_script],
            input=json.dumps(raw_strings),
            text=True,
            capture_output=True,
            check=True,
        )
        parsed = json.loads(proc.stdout)
        assert len(parsed) == len(clip_packets)
        assert all(item is not None for item in parsed), f"Mobile rejected packet(s): {parsed}"
        parsed_types = {item["type"] for item in parsed}
        assert {
            "clip.play",
            "clip.seek_relative",
            "clip.pause",
            "clip.freeze_landmark",
            "clip.revoke",
            "procedure.step_update",
        }.issubset(parsed_types)

    await orchestrator.close(end_reason="f1_done")


@pytest.mark.asyncio
async def test_cra288_f2_tenant_site_isolation_and_unassigned_asset_fail_closed(
    tmp_path: Path,
) -> None:
    """F2: Private recordings are strictly scoped to authoritative tenant+site+asset;
    cross-tenant, cross-site, and unassigned jobs NEVER see private media or drawing refs.
    """
    manifest = {
        "clips": [
            _make_scoped_clip_entry(
                media_id="clip-alpha-private",
                sha256=WIDE_SHA,
                tenant_id="tenant-alpha",
                site_id="site-1",
                asset_id="CV-101",
                component_id="PE-2",
                model_rev="RevD",
                drawing_ref="DWG-ALPHA-SECRET-01",
                url="https://media.factorylm.local/alpha/cv101.mp4",
            ),
            _make_scoped_clip_entry(
                media_id="clip-alpha-revoked-private",
                sha256=REVOKED_STATUS_SHA,
                tenant_id="tenant-alpha",
                site_id="site-1",
                asset_id="CV-101",
                component_id="PE-2",
                model_rev="RevD",
                status="revoked",
                drawing_ref="DWG-ALPHA-SECRET-01",
                url="https://media.factorylm.local/alpha/cv101-revoked.mp4",
            ),
            _make_scoped_clip_entry(
                media_id="clip-shared-oem-schematic",
                sha256=CLOSEUP_SHA,
                tenant_id=None,
                site_id=None,
                shared_oem=True,
                asset_id="GS10-VFD",
                component_id="KEYPAD-1",
                model_rev="RevB",
                source_type="oem_manual_schematic",
                drawing_ref="OEM-GS10-SCHEM-01",
                url="https://media.factorylm.local/oem/gs10-keypad.mp4",
            ),
            _make_scoped_clip_entry(
                media_id="clip-illegal-shared-private",
                sha256=WRONG_ASSET_SHA,
                tenant_id=None,
                site_id=None,
                shared_oem=True,
                asset_id="CV-101",
                component_id="PE-2",
                model_rev="RevD",
                source_type="recorded_walkthrough",
                url="https://media.factorylm.local/illegal/shared-private.mp4",
            ),
        ]
    }
    catalog_path = tmp_path / "f2_catalog.json"
    catalog_path.write_text(json.dumps(manifest), encoding="utf-8")

    # Private recorded_walkthrough marked shared_oem=True MUST be rejected fail-closed
    loaded_clips, _ = load_clip_catalog_from_env({"MIRA_CLIP_CATALOG_PATH": str(catalog_path)})
    assert "clip-illegal-shared-private" not in {c.media_id for c in loaded_clips}

    captured: dict[str, Any] = {}
    components = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(catalog_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )

    async def _run_tenant_lookup(
        *, tenant_id: str, site_id: str, asset_id: str, req_asset: str, req_comp: str, rev: str
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        pub: list[dict[str, Any]] = []
        jid = f"ijob_{tenant_id}_{site_id}_{asset_id}".replace("-", "_")
        sid = f"sess_{jid}"
        aid = f"att_{jid}"
        snap = components["ledger"].create_job(
            tenant_id=tenant_id,
            owner_user_id="tech-1",
            site_id=site_id,
            asset_id=asset_id,
            job_id=jid,
        )
        _attach_acked_field_client(
            field_broker=components["field_broker"],
            snap=snap,
            tenant_id=tenant_id,
            user_id="tech-1",
            device_id="pixel-1",
            job_id=jid,
            session_id=sid,
            attempt_id=aid,
        )
        ctx = _make_fake_job_ctx(
            {
                "attempt_id": aid,
                "session_id": sid,
                "job_id": jid,
                "tenant_id": tenant_id,
                "user_id": "tech-1",
                "device_id": "pixel-1",
            },
            pub,
        )
        orch = await components["entrypoint"](ctx)
        res = await captured["tools_by_name"]["handle_show_component_location"](
            asset_id=req_asset, component_id=req_comp, expected_model_rev=rev
        )
        await orch.close(end_reason="f2_check")
        return res, pub

    # 1. Tenant Alpha / Site 1 gets its own approved clip
    alpha_res, alpha_pub = await _run_tenant_lookup(
        tenant_id="tenant-alpha",
        site_id="site-1",
        asset_id="CV-101",
        req_asset="CV-101",
        req_comp="PE-2",
        rev="RevD",
    )
    assert alpha_res["status"] == "sent"
    assert alpha_res["playback_confirmed"] is False
    assert [r["media_id"] for r in alpha_res["rpcs"]] == ["clip-alpha-private"]
    assert len(alpha_pub) >= 1

    # 2. Tenant Beta / Site 1 with IDENTICAL asset_id MUST NOT see Alpha's media or drawing_ref
    beta_res, beta_pub = await _run_tenant_lookup(
        tenant_id="tenant-beta",
        site_id="site-1",
        asset_id="CV-101",
        req_asset="CV-101",
        req_comp="PE-2",
        rev="RevD",
    )
    assert beta_res["status"] == "fallback_required"
    assert beta_res["found"] is False
    assert beta_res["rpcs"] == []
    assert beta_res["revoked_rpcs"] == []
    assert beta_pub == []
    assert "clip-alpha-private" not in json.dumps(beta_res)
    assert "DWG-ALPHA-SECRET-01" not in json.dumps(beta_res)

    # 3. Tenant Alpha / Site 2 (different site) MUST NOT see Site 1's recording
    site2_res, site2_pub = await _run_tenant_lookup(
        tenant_id="tenant-alpha",
        site_id="site-2",
        asset_id="CV-101",
        req_asset="CV-101",
        req_comp="PE-2",
        rev="RevD",
    )
    assert site2_res["found"] is False
    assert site2_res["rpcs"] == []
    assert site2_pub == []
    assert "DWG-ALPHA-SECRET-01" not in json.dumps(site2_res)

    # 4. Unassigned job MUST NOT select private clips even inside tenant-alpha/site-1
    unassigned_res, unassigned_pub = await _run_tenant_lookup(
        tenant_id="tenant-alpha",
        site_id="site-1",
        asset_id="asset-unassigned",
        req_asset="CV-101",
        req_comp="PE-2",
        rev="RevD",
    )
    assert unassigned_res["status"] == "asset_confirmation_required"
    assert unassigned_res["code"] == "UNCONFIRMED_JOB_ASSET"
    assert unassigned_res["found"] is False
    assert unassigned_res["fallback_used"] is True
    assert unassigned_res["rpcs"] == []
    assert unassigned_res["revoked_rpcs"] == []
    assert unassigned_pub == []
    assert "clip-alpha-private" not in json.dumps(unassigned_res)
    assert "DWG-ALPHA-SECRET-01" not in json.dumps(unassigned_res)

    # 5. Explicitly shared OEM schematic IS accessible on a confirmed-asset tenant-beta job
    shared_res, _ = await _run_tenant_lookup(
        tenant_id="tenant-beta",
        site_id="site-1",
        asset_id="GS10-VFD",
        req_asset="GS10-VFD",
        req_comp="KEYPAD-1",
        rev="RevB",
    )
    assert shared_res["status"] == "sent"
    assert shared_res["playback_confirmed"] is False
    assert shared_res["rpcs"][0]["sourceType"] == "OEM_MANUAL_SCHEMATIC"


@pytest.mark.asyncio
async def test_cra288_f3_direct_sdk_clip_tools_require_sheet_ack_and_clear_lease(
    tmp_path: Path,
) -> None:
    """F3: Invalidating sheet_ack or holding an active lease blocks all registered clip tools."""
    manifest = {
        "clips": [
            _make_scoped_clip_entry(media_id="clip-f3-wide", sha256=WIDE_SHA),
        ]
    }
    catalog_path = tmp_path / "f3_catalog.json"
    catalog_path.write_text(json.dumps(manifest), encoding="utf-8")

    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    components = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(catalog_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )
    ledger = components["ledger"]
    field_broker = components["field_broker"]
    job_id = "ijob_f3_01"
    snap = ledger.create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id=job_id,
    )
    _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id=job_id,
        session_id="sess_f3_01",
        attempt_id="att_f3_01",
    )
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_f3_01",
            "session_id": "sess_f3_01",
            "job_id": job_id,
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published,
    )
    orch = await components["entrypoint"](ctx)
    tools = captured["tools_by_name"]

    # Prime a verified clip while ack is valid
    ok_res = await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert ok_res["status"] == "sent"
    assert ok_res["playback_confirmed"] is False

    # 1. Invalidate sheet_ack + reconnect -> direct clip tools MUST emit ZERO RPCs
    field_broker.invalidate_job_acks("tenant-cra288", job_id)
    assert await orch.on_reconnected() is False
    pub_before = len(published)
    for res in (
        await tools["handle_show_component_location"](
            asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
        ),
        await tools["handle_seek_clip_relative"](delta_ms=-5000),
        await tools["handle_which_one_and_mismatch"](
            media_id="clip-f3-wide",
            timestamp_ms=1500,
            landmark_label="Discharge Guard Bracket",
            callout_text="Discharge Guard Bracket",
        ),
    ):
        assert res["status"] in ("blocked_by_sheet_ack", "blocked_by_session_suppressed")
    assert len(published) == pub_before

    # 2. Restore sheet_ack, then reserve an active lease (no safety hold / no fence)
    snap_now = ledger.get_snapshot(tenant_id="tenant-cra288", job_id=job_id)
    _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap_now,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id=job_id,
        session_id="sess_f3_01",
        attempt_id="att_f3_01",
    )
    assert orch.on_hold_cleared_and_acknowledged() is True

    from mira_voice.integrated.auth import IntegratedAuthContext

    auth = IntegratedAuthContext(
        tenant_id="tenant-cra288",
        user_id="tech-1",
        authenticated_device_id="pixel-1",
        site_id="plant-a",
    )
    ledger.reserve_correction_lease(auth=auth, job_id=job_id)
    pub_before_lease = len(published)
    for res in (
        await tools["handle_show_component_location"](
            asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
        ),
        await tools["handle_seek_clip_relative"](delta_ms=-5000),
        await tools["handle_which_one_and_mismatch"](
            media_id="clip-f3-wide",
            timestamp_ms=1500,
            landmark_label="Discharge Guard Bracket",
            callout_text="Discharge Guard Bracket",
        ),
    ):
        assert res["status"] == "blocked_by_active_lease"
    assert len(published) == pub_before_lease

    await orch.close(end_reason="f3_done")


@pytest.mark.asyncio
@pytest.mark.parametrize("interrupter", ["stop", "hazard"])
async def test_cra288_f4_inflight_multiclip_aborts_on_concurrent_stop_or_hold(
    tmp_path: Path,
    interrupter: str,
) -> None:
    """F4: Suspending mid-multi-clip sequence while Stop or hazard hold completes MUST abort
    shot 2 and leave `is_playing == False`.
    """
    manifest = {
        "clips": [
            _make_scoped_clip_entry(
                media_id="clip-f4-wide", sha256=WIDE_SHA, shot_type="locate_wide"
            ),
            _make_scoped_clip_entry(
                media_id="clip-f4-closeup",
                sha256=CLOSEUP_SHA,
                shot_type="locate_closeup",
                start_ms=4000,
                end_ms=9000,
            ),
        ]
    }
    catalog_path = tmp_path / f"f4_{interrupter}_catalog.json"
    catalog_path.write_text(json.dumps(manifest), encoding="utf-8")

    shot1_entered = asyncio.Event()
    release_shot1 = asyncio.Event()

    async def _publish_hook(topic: str, payload: bytes, _reliable: bool) -> None:
        if topic != CLIP_CONTROL_TOPIC:
            return
        data = json.loads(payload.decode("utf-8"))
        if data.get("media_id") == "clip-f4-wide" and data.get("method") == "clip.play":
            shot1_entered.set()
            await release_shot1.wait()

    captured: dict[str, Any] = {}
    published_raw: list[dict[str, Any]] = []
    components = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(catalog_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )
    snap = components["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id=f"ijob_f4_{interrupter}",
    )
    _attach_acked_field_client(
        field_broker=components["field_broker"],
        snap=snap,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id=f"ijob_f4_{interrupter}",
        session_id=f"sess_f4_{interrupter}",
        attempt_id=f"att_f4_{interrupter}",
    )
    ctx = _make_raw_recording_job_ctx(
        {
            "attempt_id": f"att_f4_{interrupter}",
            "session_id": f"sess_f4_{interrupter}",
            "job_id": f"ijob_f4_{interrupter}",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published_raw,
        publish_hook=_publish_hook,
    )
    orch = await components["entrypoint"](ctx)
    tools = captured["tools_by_name"]

    play_task = asyncio.create_task(
        tools["handle_show_component_location"](
            asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
        )
    )
    await asyncio.wait_for(shot1_entered.wait(), timeout=2.0)

    if interrupter == "stop":
        res = await orch.on_user_transcript("Stop", is_final=True)
        assert res.action == "playback_stopped"
    else:
        res = await orch.on_user_transcript(
            "Stop! Smoke is coming out of the drive cabinet!", is_final=True
        )
        assert res.action == "safety_hold_escalated"

    release_shot1.set()
    loc_res = await asyncio.wait_for(play_task, timeout=2.0)

    play_ids = [
        p["payload"].get("media_id")
        for p in published_raw
        if p["topic"] == CLIP_CONTROL_TOPIC and p["payload"].get("method") == "clip.play"
    ]
    assert "clip-f4-closeup" not in play_ids
    assert orch.clip_controller.is_playing is False
    assert loc_res["status"] != "playing"
    # Trailing clip.pause MUST be emitted AFTER the late-completing shot-1 clip.play
    methods_order = [
        p["payload"].get("method") for p in published_raw if p["topic"] == CLIP_CONTROL_TOPIC
    ]
    assert methods_order[-1] == "clip.pause"
    await orch.close(end_reason="f4_done")


@pytest.mark.asyncio
async def test_cra288_f5_malformed_revoked_hashes_fails_closed_no_playback(tmp_path: Path) -> None:
    """F5: Malformed revoked_hashes (bare string or invalid element in manifest or env)
    MUST fail closed so a valid approved clip cannot play.
    """
    valid_clip = _make_scoped_clip_entry(media_id="clip-f5-target", sha256=WIDE_SHA)

    cases: list[tuple[str, dict[str, Any], dict[str, str]]] = [
        (
            "bare_string_revoked",
            {"revoked_hashes": WIDE_SHA, "clips": [valid_clip]},
            {},
        ),
        (
            "invalid_element_in_list",
            {"revoked_hashes": [WIDE_SHA, "short-bad-hash"], "clips": [valid_clip]},
            {},
        ),
        (
            "invalid_env_revoked",
            {"clips": [valid_clip]},
            {"MIRA_CLIP_REVOKED_HASHES": f"{WIDE_SHA},malformed_entry"},
        ),
    ]

    for label, manifest_data, extra_env in cases:
        cat_path = tmp_path / f"f5_{label}.json"
        cat_path.write_text(json.dumps(manifest_data), encoding="utf-8")
        env = {"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_path), **extra_env}

        clips, _revoked = load_clip_catalog_from_env(env)
        assert clips == (), f"{label}: expected fail-closed empty clips, got {clips}"

        captured: dict[str, Any] = {}
        published: list[dict[str, Any]] = []
        components = build_worker_components(
            db_path=":memory:", env=env, _livekit_importer=_make_fake_sdk(captured)
        )
        snap = components["ledger"].create_job(
            tenant_id="tenant-cra288",
            owner_user_id="tech-1",
            site_id="plant-a",
            asset_id="CV-101",
            job_id=f"ijob_f5_{label}",
        )
        _attach_acked_field_client(
            field_broker=components["field_broker"],
            snap=snap,
            tenant_id="tenant-cra288",
            user_id="tech-1",
            device_id="pixel-1",
            job_id=f"ijob_f5_{label}",
            session_id=f"sess_f5_{label}",
            attempt_id=f"att_f5_{label}",
        )
        ctx = _make_fake_job_ctx(
            {
                "attempt_id": f"att_f5_{label}",
                "session_id": f"sess_f5_{label}",
                "job_id": f"ijob_f5_{label}",
                "tenant_id": "tenant-cra288",
                "user_id": "tech-1",
                "device_id": "pixel-1",
            },
            published,
        )
        orch = await components["entrypoint"](ctx)
        res = await captured["tools_by_name"]["handle_show_component_location"](
            asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
        )
        assert res["found"] is False, f"{label}: revoked clip must not play"
        assert res["rpcs"] == []
        assert [p for p in published if p["payload"].get("method") == "clip.play"] == []
        await orch.close(end_reason="f5_done")


@pytest.mark.asyncio
async def test_cra288_f6_landmark_guidance_requires_verified_session_media_and_safe_mismatch(
    tmp_path: Path,
) -> None:
    """F6: Landmark freeze MUST reject unverified/different-asset/revoked/out-of-range/invented
    landmarks while preserving a safe visual-mismatch halt path when no verified clip exists.
    """
    manifest = {
        "clips": [
            _make_scoped_clip_entry(
                media_id="clip-f6-cv101",
                sha256=WIDE_SHA,
                asset_id="CV-101",
                component_id="PE-2",
                start_ms=1000,
                end_ms=5000,
                landmark_label="Discharge Guard Bracket",
                landmark_ms=2500,
            ),
            _make_scoped_clip_entry(
                media_id="clip-f6-cv202",
                sha256=WRONG_ASSET_SHA,
                asset_id="CV-202",
                component_id="PE-2",
                start_ms=0,
                end_ms=5000,
                landmark_label="CV-202 Bracket",
            ),
        ]
    }
    catalog_path = tmp_path / "f6_catalog.json"
    catalog_path.write_text(json.dumps(manifest), encoding="utf-8")

    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    components = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(catalog_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )
    snap = components["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_f6_01",
    )
    _attach_acked_field_client(
        field_broker=components["field_broker"],
        snap=snap,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_f6_01",
        session_id="sess_f6_01",
        attempt_id="att_f6_01",
    )
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_f6_01",
            "session_id": "sess_f6_01",
            "job_id": "ijob_f6_01",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published,
    )
    orch = await components["entrypoint"](ctx)
    tools = captured["tools_by_name"]

    # 1. No active media -> MUST refuse without emitting clip.freeze_landmark
    no_media = await tools["handle_which_one_and_mismatch"](
        media_id="invented-media-999",
        timestamp_ms=2500,
        landmark_label="Invented Valve",
        callout_text="Fabricated callout",
    )
    assert no_media["status"] == "unverified_media"
    assert no_media["freeze_rpc"] is None

    # 2. Different asset's media -> MUST refuse
    other_asset = await tools["handle_which_one_and_mismatch"](
        media_id="clip-f6-cv202",
        timestamp_ms=1000,
        landmark_label="CV-202 Bracket",
        callout_text="Wrong machine",
    )
    assert other_asset["status"] == "unverified_media"
    assert other_asset["freeze_rpc"] is None

    # 3. Safe mismatch reporting WITHOUT a verified clip halts progression & emits ZERO freeze RPC
    safe_mismatch = await tools["handle_which_one_and_mismatch"](
        media_id="invented-media-999",
        timestamp_ms=2500,
        landmark_label="Discharge Guard Bracket",
        callout_text="Looks different in the field",
        visual_mismatch_reported=True,
    )
    assert safe_mismatch["status"] == "halted_mismatch"
    assert safe_mismatch["progression_halted"] is True
    assert safe_mismatch["camera_enabled"] is False
    assert safe_mismatch["freeze_rpc"] is None
    assert [p for p in published if p["payload"].get("method") == "clip.freeze_landmark"] == []
    # Resolve mismatch with authorized lead sign-off before exercising verified clip assertions
    assert orch.resolve_visual_mismatch(
        authorized_by="controls-lead-1", resolution_note="Cleared safe-mismatch precheck"
    )

    # Now play verified session media for CV-101
    play_res = await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert play_res["status"] == "sent"
    assert play_res["playback_confirmed"] is False

    # 4. Out-of-range timestamp (below start_ms=1000 or above end_ms=5000) -> MUST refuse
    out_of_range = await tools["handle_which_one_and_mismatch"](
        media_id="clip-f6-cv101",
        timestamp_ms=99999,
        landmark_label="Discharge Guard Bracket",
        callout_text="Out of bounds",
    )
    assert out_of_range["status"] == "unverified_media"
    assert out_of_range["code"] == "TIMESTAMP_OUT_OF_RANGE"
    assert out_of_range["freeze_rpc"] is None

    # 5. Invented landmark label on verified clip -> MUST refuse
    invented_label = await tools["handle_which_one_and_mismatch"](
        media_id="clip-f6-cv101",
        timestamp_ms=2500,
        landmark_label="Completely Fabricated Component",
        callout_text="Fake callout",
    )
    assert invented_label["status"] == "unverified_media"
    assert invented_label["code"] == "UNVERIFIED_LANDMARK"
    assert invented_label["freeze_rpc"] is None

    # 6. Revoke the clip hash -> freeze MUST refuse & emit clip.revoke
    orch.plc_governor.revoke_hash(WIDE_SHA)
    revoked_freeze = await tools["handle_which_one_and_mismatch"](
        media_id="clip-f6-cv101",
        timestamp_ms=2500,
        landmark_label="Discharge Guard Bracket",
        callout_text="After revoke",
    )
    assert revoked_freeze["status"] == "unverified_media"
    assert revoked_freeze["code"] == "MEDIA_REVOKED"
    assert revoked_freeze["freeze_rpc"] is None
    assert any(p["payload"].get("method") == "clip.revoke" for p in published)
    assert [p for p in published if p["payload"].get("method") == "clip.freeze_landmark"] == []

    await orch.close(end_reason="f6_done")


@pytest.mark.asyncio
async def test_cra288_f8_failed_pause_retries_and_stalled_pause_does_not_delay_audio_cutoff(
    tmp_path: Path,
) -> None:
    """F8: A failed pause publish preserves retry state for reconnect, and a stalled pause
    publish MUST NOT delay immediate audio interrupt + clear_audio.
    """
    manifest = {
        "clips": [_make_scoped_clip_entry(media_id="clip-f8-wide", sha256=WIDE_SHA)],
    }
    catalog_path = tmp_path / "f8_catalog.json"
    catalog_path.write_text(json.dumps(manifest), encoding="utf-8")

    # Part A: First pause raises, second (on reconnect) succeeds
    pause_attempts = 0

    async def _flaky_pause_hook(topic: str, payload: bytes, _reliable: bool) -> None:
        nonlocal pause_attempts
        if topic == CLIP_CONTROL_TOPIC and json.loads(payload.decode("utf-8")).get("method") == (
            "clip.pause"
        ):
            pause_attempts += 1
            if pause_attempts == 1:
                raise RuntimeError("transient_datachannel_failure")

    captured_a: dict[str, Any] = {}
    pub_a: list[dict[str, Any]] = []
    comps_a = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(catalog_path)},
        _livekit_importer=_make_fake_sdk(captured_a),
    )
    snap_a = comps_a["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_f8_a",
    )
    _attach_acked_field_client(
        field_broker=comps_a["field_broker"],
        snap=snap_a,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_f8_a",
        session_id="sess_f8_a",
        attempt_id="att_f8_a",
    )
    ctx_a = _make_raw_recording_job_ctx(
        {
            "attempt_id": "att_f8_a",
            "session_id": "sess_f8_a",
            "job_id": "ijob_f8_a",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        pub_a,
        publish_hook=_flaky_pause_hook,
    )
    orch_a = await comps_a["entrypoint"](ctx_a)
    await captured_a["tools_by_name"]["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert orch_a.clip_controller.is_playing is True

    stop_res = await orch_a.on_user_transcript("Stop", is_final=True)
    assert stop_res.action == "playback_stop_pending"
    assert stop_res.clip_pause_pending is True
    assert stop_res.clip_pause_synced is False
    assert pause_attempts == 1
    assert orch_a.clip_controller.pause_pending_delivery is True

    # Reconnect MUST retry the failed pause and clear pause_pending_delivery
    assert await orch_a.on_reconnected() is False
    assert pause_attempts == 2
    assert orch_a.clip_controller.pause_pending_delivery is False
    assert any(p["payload"].get("method") == "clip.pause" for p in pub_a)
    await orch_a.close(end_reason="f8_a_done")

    # Part B: Stalled pause publish MUST NOT delay audio interrupt or hang Stop
    stall_event = asyncio.Event()
    pause_started = asyncio.Event()
    event_order: list[str] = []

    async def _stalled_pause_hook(topic: str, payload: bytes, _reliable: bool) -> None:
        if topic == CLIP_CONTROL_TOPIC and json.loads(payload.decode("utf-8")).get("method") == (
            "clip.pause"
        ):
            event_order.append("pause_publish_started")
            pause_started.set()
            await stall_event.wait()

    captured_b: dict[str, Any] = {}
    pub_b: list[dict[str, Any]] = []
    comps_b = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(catalog_path)},
        _livekit_importer=_make_fake_sdk(captured_b),
    )
    snap_b = comps_b["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_f8_b",
    )
    _attach_acked_field_client(
        field_broker=comps_b["field_broker"],
        snap=snap_b,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_f8_b",
        session_id="sess_f8_b",
        attempt_id="att_f8_b",
    )
    ctx_b = _make_raw_recording_job_ctx(
        {
            "attempt_id": "att_f8_b",
            "session_id": "sess_f8_b",
            "job_id": "ijob_f8_b",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        pub_b,
        publish_hook=_stalled_pause_hook,
    )
    orch_b = await comps_b["entrypoint"](ctx_b)
    orig_interrupt = captured_b["sdk_session_instance"].interrupt

    async def _recording_interrupt(*, force: bool = True) -> None:
        event_order.append("audio_interrupt")
        await orig_interrupt(force=force)

    captured_b["sdk_session_instance"].interrupt = _recording_interrupt
    await captured_b["tools_by_name"]["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )

    # Stop MUST interrupt audio BEFORE stalled pause publish and return within bounded timeout
    stop_b = await asyncio.wait_for(
        orch_b.on_user_transcript("Stop", is_final=True),
        timeout=2.0,
    )
    assert stop_b.action == "playback_stop_pending"
    assert stop_b.clip_pause_pending is True
    assert stop_b.clip_pause_synced is False
    assert event_order[0] == "audio_interrupt"
    assert orch_b.audio_output_enabled is False
    assert orch_b.clip_controller.pause_pending_delivery is True
    stall_event.set()
    await orch_b.close(end_reason="f8_b_done")


@pytest.mark.asyncio
async def test_cra288_f7_diagnostic_speech_does_not_misfire_rewind(tmp_path: Path) -> None:
    """F7: Diagnostic questions never trigger fast-path rewind/pause; fast-path requires
    explicit playback transport command AND eligible active session media.
    """
    manifest = {
        "clips": [_make_scoped_clip_entry(media_id="clip-f7-wide", sha256=WIDE_SHA)],
    }
    catalog_path = tmp_path / "f7_catalog.json"
    catalog_path.write_text(json.dumps(manifest), encoding="utf-8")

    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    components = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(catalog_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )
    snap = components["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_f7_01",
    )
    _attach_acked_field_client(
        field_broker=components["field_broker"],
        snap=snap,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_f7_01",
        session_id="sess_f7_01",
        attempt_id="att_f7_01",
    )
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_f7_01",
            "session_id": "sess_f7_01",
            "job_id": "ijob_f7_01",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published,
    )
    orch = await components["entrypoint"](ctx)
    sdk_sess = captured["sdk_session_instance"]

    # 1. With NO active clip: diagnostic speech & even "Back up five seconds" never interrupt/seek
    for utterance in (
        "How do I back up the controller configuration?",
        "Go back to the wiring diagram",
        "Back up five seconds",
    ):
        turn = await orch.on_user_transcript(utterance, is_final=True)
        assert turn.allowed is True
        assert turn.action == "allowed", f"Unexpected fast-path on {utterance!r}: {turn.action}"
    assert sdk_sess.interrupt_count == 0
    assert published == []

    # 2. Load active verified clip
    play_res = await captured["tools_by_name"]["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert play_res["status"] == "sent"
    assert play_res["playback_confirmed"] is False
    pub_after_play = len(published)

    # 3. With active clip: diagnostic speech STILL MUST NOT interrupt or emit seek/pause
    for utterance in (
        "How do I back up the controller configuration?",
        "Go back to the wiring diagram",
        "Why did the video freeze?",
    ):
        turn = await orch.on_user_transcript(utterance, is_final=True)
        assert turn.allowed is True
        assert turn.action == "allowed", f"Diagnostic speech misfired on {utterance!r}"
    assert sdk_sess.interrupt_count == 0
    assert len(published) == pub_after_play

    # 4. Explicit transport command with active clip seeks exactly once
    seek_turn = await orch.on_user_transcript("Back up five seconds", is_final=True)
    assert seek_turn.action == "clip_fast_path_seek"
    assert sdk_sess.interrupt_count == 1
    assert len(published) == pub_after_play + 1
    assert published[-1]["payload"]["method"] == "clip.seek_relative"
    assert published[-1]["payload"]["deltaMs"] == -5000

    await orch.close(end_reason="f7_done")


@pytest.mark.asyncio
async def test_cra288_r2_f5_revoked_record_missing_metadata_revokes_duplicate(
    tmp_path: Path,
) -> None:
    """Codex R2 F5: A status=revoked record missing optional playback metadata (url /
    approved_date) MUST still extract and enforce its sha256 revocation over any approved
    duplicate; a status=revoked record lacking a trustworthy sha256 MUST fail closed to 0 clips.
    """
    # Part A: Approved duplicate + revoked record missing url and approved_date
    approved_dup = _make_scoped_clip_entry(
        media_id="clip-r2-f5-dup",
        sha256=WIDE_SHA,
        status="approved",
    )
    withdrawn_revoked = {
        "media_id": "clip-r2-f5-withdrawn",
        "version": "1.0.0",
        "sha256": WIDE_SHA,
        "status": "revoked",
        # url and approved_date intentionally omitted because recording was withdrawn
    }
    cat_a = tmp_path / "r2_f5_withdrawn.json"
    cat_a.write_text(json.dumps({"clips": [approved_dup, withdrawn_revoked]}), encoding="utf-8")
    env_a = {"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_a)}

    _clips_a, revoked_a = load_clip_catalog_from_env(env_a)
    assert WIDE_SHA in revoked_a

    captured_a: dict[str, Any] = {}
    published_a: list[dict[str, Any]] = []
    comps_a = build_worker_components(
        db_path=":memory:", env=env_a, _livekit_importer=_make_fake_sdk(captured_a)
    )
    snap_a = comps_a["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_r2_f5_a",
    )
    _attach_acked_field_client(
        field_broker=comps_a["field_broker"],
        snap=snap_a,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_r2_f5_a",
        session_id="sess_r2_f5_a",
        attempt_id="att_r2_f5_a",
    )
    ctx_a = _make_fake_job_ctx(
        {
            "attempt_id": "att_r2_f5_a",
            "session_id": "sess_r2_f5_a",
            "job_id": "ijob_r2_f5_a",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published_a,
    )
    orch_a = await comps_a["entrypoint"](ctx_a)
    res_a = await captured_a["tools_by_name"]["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert res_a["found"] is False
    assert res_a["rpcs"] == []
    assert [p for p in published_a if p["payload"].get("method") == "clip.play"] == []
    assert any(p["payload"].get("method") == "clip.revoke" for p in published_a)
    await orch_a.close(end_reason="r2_f5_a_done")

    # Part B: status=revoked record lacking a trustworthy 64-hex sha256 MUST fail closed
    for label, bad_revoked in (
        ("missing_sha", {"media_id": "clip-r2-f5-bad", "status": "revoked"}),
        (
            "invalid_sha",
            {"media_id": "clip-r2-f5-bad", "status": "revoked", "sha256": "not-a-hash"},
        ),
    ):
        cat_b = tmp_path / f"r2_f5_{label}.json"
        cat_b.write_text(
            json.dumps(
                {
                    "clips": [
                        _make_scoped_clip_entry(
                            media_id="clip-r2-f5-unrelated", sha256=CLOSEUP_SHA
                        ),
                        bad_revoked,
                    ]
                }
            ),
            encoding="utf-8",
        )
        clips_b, _rev_b = load_clip_catalog_from_env(
            {"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_b)}
        )
        assert clips_b == (), f"{label}: malformed revoked record must fail closed to 0 clips"


@pytest.mark.asyncio
async def test_cra288_r2_f1_seek_and_freeze_require_active_clip_identity_and_version(
    tmp_path: Path,
) -> None:
    """Codex R2 F1: Seek and landmark freeze MUST require exact active clip
    (media_id, version, sha256) match and reject historical clips or stale versions.
    """
    v1_sha = "1" * 64
    v2_sha = "2" * 64
    closeup_sha = "3" * 64
    cat_path = tmp_path / "r2_f1_catalog.json"

    def _write_manifest(clips: list[dict[str, Any]]) -> None:
        cat_path.write_text(json.dumps({"clips": clips}), encoding="utf-8")

    # Stage 1: Play wide clip on PE-1, then replace with close-up clip on PE-2
    wide_clip = _make_scoped_clip_entry(
        media_id="clip-r2-f1-wide",
        version="1.0.0",
        sha256=v1_sha,
        component_id="PE-1",
        shot_type="locate_wide",
        start_ms=0,
        end_ms=4000,
        landmark_label="Wide Bracket",
        landmark_ms=1500,
    )
    closeup_clip = _make_scoped_clip_entry(
        media_id="clip-r2-f1-closeup",
        version="1.0.0",
        sha256=closeup_sha,
        component_id="PE-2",
        shot_type="locate_closeup",
        start_ms=4000,
        end_ms=9000,
        landmark_label="PE-2 Sensor Head",
        landmark_ms=5500,
    )
    _write_manifest([wide_clip, closeup_clip])

    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    comps = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )
    snap = comps["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_r2_f1",
    )
    _attach_acked_field_client(
        field_broker=comps["field_broker"],
        snap=snap,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_r2_f1",
        session_id="sess_r2_f1",
        attempt_id="att_r2_f1",
    )
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_r2_f1",
            "session_id": "sess_r2_f1",
            "job_id": "ijob_r2_f1",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    tools = captured["tools_by_name"]

    # Play wide clip (PE-1), then play close-up clip (PE-2) which becomes active
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-1", expected_model_rev="RevD"
    )
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    pub_before = len(published)

    # Seek against earlier wide clip MUST be rejected without affecting active close-up
    stale_seek = await tools["handle_seek_clip_relative"](
        delta_ms=-5000, media_id="clip-r2-f1-wide"
    )
    assert stale_seek["status"] == "stale_clip_target"
    assert stale_seek["code"] == "ACTIVE_CLIP_MISMATCH"
    assert len(published) == pub_before

    # Freeze against earlier wide clip MUST be rejected without affecting active close-up
    stale_freeze = await tools["handle_which_one_and_mismatch"](
        media_id="clip-r2-f1-wide",
        timestamp_ms=1500,
        landmark_label="Wide Bracket",
        callout_text="Wide Bracket",
    )
    assert stale_freeze["status"] == "unverified_media"
    assert stale_freeze["code"] == "ACTIVE_CLIP_MISMATCH"
    assert stale_freeze["freeze_rpc"] is None
    assert len(published) == pub_before

    # Stage 2: Same media_id upgraded to version 2.0.0 with new sha256
    closeup_v2 = _make_scoped_clip_entry(
        media_id="clip-r2-f1-closeup",
        version="2.0.0",
        sha256=v2_sha,
        component_id="PE-2",
        shot_type="locate_closeup",
        start_ms=4000,
        end_ms=9000,
        landmark_label="PE-2 Sensor Head",
        landmark_ms=5500,
    )
    _write_manifest([closeup_v2])
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    pub_after_v2 = len(published)

    # Stale version 1.0.0 or old hash MUST be rejected on seek and freeze
    wrong_ver_seek = await orch.handle_seek_clip_relative(
        delta_ms=-5000, media_id="clip-r2-f1-closeup", version="1.0.0", sha256=closeup_sha
    )
    assert wrong_ver_seek["code"] == "ACTIVE_CLIP_MISMATCH"
    wrong_ver_freeze = await orch.handle_which_one_and_mismatch(
        media_id="clip-r2-f1-closeup",
        version="1.0.0",
        sha256=closeup_sha,
        timestamp_ms=5500,
        landmark_label="PE-2 Sensor Head",
        callout_text="PE-2 Sensor Head",
    )
    assert wrong_ver_freeze["code"] == "ACTIVE_CLIP_MISMATCH"
    assert wrong_ver_freeze["freeze_rpc"] is None
    assert len(published) == pub_after_v2

    # Exact active (media_id, version, sha256) succeeds and emits identity fields on RPCs
    ok_seek = await orch.handle_seek_clip_relative(
        delta_ms=-5000, media_id="clip-r2-f1-closeup", version="2.0.0", sha256=v2_sha
    )
    assert ok_seek["status"] == "ok"
    assert ok_seek["rpc"]["mediaId"] == "clip-r2-f1-closeup"
    assert ok_seek["rpc"]["version"] == "2.0.0"
    assert ok_seek["rpc"]["sha256"] == v2_sha

    ok_freeze = await orch.handle_which_one_and_mismatch(
        media_id="clip-r2-f1-closeup",
        version="2.0.0",
        sha256=v2_sha,
        timestamp_ms=5500,
        landmark_label="PE-2 Sensor Head",
        callout_text="PE-2 Sensor Head",
    )
    assert ok_freeze["status"] == "landmark_frozen"
    assert ok_freeze["freeze_rpc"]["mediaId"] == "clip-r2-f1-closeup"
    assert ok_freeze["freeze_rpc"]["version"] == "2.0.0"
    assert ok_freeze["freeze_rpc"]["sha256"] == v2_sha

    await orch.close(end_reason="r2_f1_done")


@pytest.mark.asyncio
async def test_cra288_r2_f2_landmark_timestamp_and_callout_must_come_from_approved_catalog(
    tmp_path: Path,
) -> None:
    """Codex R2 F2: Landmark freeze MUST reject missing or conflicting landmark_ms (even
    when in-range) and NEVER pass unverified model callout_text as approved guidance.
    """
    clip_with_landmark = _make_scoped_clip_entry(
        media_id="clip-r2-f2-pe2",
        sha256=WIDE_SHA,
        component_id="PE-2",
        start_ms=0,
        end_ms=4000,
        landmark_label="PE-2 Sensor Head",
        landmark_ms=2500,
        title="CV-101 PE-2 Discharge Sensor Bracket",
    )
    clip_missing_ms = _make_scoped_clip_entry(
        media_id="clip-r2-f2-no-ms",
        sha256=CLOSEUP_SHA,
        component_id="PE-3",
        start_ms=0,
        end_ms=4000,
        landmark_label="PE-3 Sensor Head",
        landmark_ms=None,
        title="CV-101 PE-3 Sensor",
    )
    cat_path = tmp_path / "r2_f2_catalog.json"
    cat_path.write_text(
        json.dumps({"clips": [clip_with_landmark, clip_missing_ms]}), encoding="utf-8"
    )

    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    comps = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )
    snap = comps["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_r2_f2",
    )
    _attach_acked_field_client(
        field_broker=comps["field_broker"],
        snap=snap,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_r2_f2",
        session_id="sess_r2_f2",
        attempt_id="att_r2_f2",
    )
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_r2_f2",
            "session_id": "sess_r2_f2",
            "job_id": "ijob_r2_f2",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    tools = captured["tools_by_name"]

    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )

    # 1. Conflicting in-range timestamp (100ms != catalog landmark_ms=2500) -> MUST reject!
    wrong_ts = await tools["handle_which_one_and_mismatch"](
        media_id="clip-r2-f2-pe2",
        timestamp_ms=100,
        landmark_label="PE-2 Sensor Head",
        callout_text="UNVERIFIED_MODEL_HALLUCINATION_BYPASS_GUARD",
    )
    assert wrong_ts["status"] == "unverified_media"
    assert wrong_ts["code"] == "LANDMARK_TIMESTAMP_MISMATCH"
    assert wrong_ts["freeze_rpc"] is None
    assert [p for p in published if p["payload"].get("method") == "clip.freeze_landmark"] == []

    # 2. Exact catalog landmark_ms=2500 with untrusted model callout -> freezes at 2500ms
    #    with TRUSTED catalog description ONLY (model callout_text NEVER echoed!)
    ok_freeze = await tools["handle_which_one_and_mismatch"](
        media_id="clip-r2-f2-pe2",
        timestamp_ms=2500,
        landmark_label="PE-2 Sensor Head",
        callout_text="UNVERIFIED_MODEL_HALLUCINATION_BYPASS_GUARD",
    )
    assert ok_freeze["status"] == "landmark_frozen"
    assert ok_freeze["freeze_rpc"]["atMs"] == 2500
    assert ok_freeze["freeze_rpc"]["timestamp_ms"] == 2500
    assert "UNVERIFIED_MODEL_HALLUCINATION" not in ok_freeze["freeze_rpc"]["callout_text"]
    assert "UNVERIFIED_MODEL_HALLUCINATION" not in ok_freeze["guidance"]
    assert "PE-2 Sensor Head" in ok_freeze["freeze_rpc"]["callout_text"]
    assert "CV-101 PE-2 Discharge Sensor Bracket" in ok_freeze["freeze_rpc"]["callout_text"]

    # 3. Active clip whose catalog metadata lacks landmark_ms -> MUST reject fail-closed!
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-3", expected_model_rev="RevD"
    )
    missing_ms = await tools["handle_which_one_and_mismatch"](
        media_id="clip-r2-f2-no-ms",
        timestamp_ms=1500,
        landmark_label="PE-3 Sensor Head",
        callout_text="Invented timestamp",
    )
    assert missing_ms["status"] == "unverified_media"
    assert missing_ms["code"] == "MISSING_LANDMARK_METADATA"
    assert missing_ms["freeze_rpc"] is None

    await orch.close(end_reason="r2_f2_done")


@pytest.mark.asyncio
async def test_cra288_r2_f3_seek_revalidates_live_catalog_and_invalidates_stale_media(
    tmp_path: Path,
) -> None:
    """Codex R2 F3: Direct AND spoken seek MUST re-resolve the live scoped catalog entry
    requiring exact (media_id, version, sha256). On expiry, deletion, or malformed
    revoked_hashes, seek MUST emit no clip.seek_relative, pause stale playback, and return
    a structured stale-media result.
    """
    current_now = [datetime(2026, 12, 27, 11, 0, 0, tzinfo=timezone.utc)]
    cat_path = tmp_path / "r2_f3_catalog.json"

    def _build_session_for_case(
        case_id: str, initial_manifest: dict[str, Any]
    ) -> tuple[Any, Any, list[dict[str, Any]], dict[str, Any]]:
        cat_path.write_text(json.dumps(initial_manifest), encoding="utf-8")
        env = {"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_path)}
        loader = _make_cached_catalog_loader(env, clock=lambda: current_now[0])
        captured: dict[str, Any] = {}
        published: list[dict[str, Any]] = []
        comps = build_worker_components(
            db_path=":memory:",
            env=env,
            clip_catalog_provider=lambda t, s, a, c: [
                clip for clip in loader()[0] if clip.asset_id == a and clip.component_id == c
            ],
            revoked_hashes_provider=lambda: loader()[1],
            _livekit_importer=_make_fake_sdk(captured),
        )
        snap = comps["ledger"].create_job(
            tenant_id="tenant-cra288",
            owner_user_id="tech-1",
            site_id="plant-a",
            asset_id="CV-101",
            job_id=f"ijob_r2_f3_{case_id}",
        )
        _attach_acked_field_client(
            field_broker=comps["field_broker"],
            snap=snap,
            tenant_id="tenant-cra288",
            user_id="tech-1",
            device_id="pixel-1",
            job_id=f"ijob_r2_f3_{case_id}",
            session_id=f"sess_r2_f3_{case_id}",
            attempt_id=f"att_r2_f3_{case_id}",
        )
        ctx = _make_fake_job_ctx(
            {
                "attempt_id": f"att_r2_f3_{case_id}",
                "session_id": f"sess_r2_f3_{case_id}",
                "job_id": f"ijob_r2_f3_{case_id}",
                "tenant_id": "tenant-cra288",
                "user_id": "tech-1",
                "device_id": "pixel-1",
            },
            published,
        )
        return comps, ctx, published, captured

    base_clip = _make_scoped_clip_entry(
        media_id="clip-r2-f3-wide",
        version="1.0.0",
        sha256=WIDE_SHA,
        expires_at="2026-12-27T12:00:00Z",
    )

    # Case 1: Clock advances beyond expires_at -> spoken seek AND direct seek rejected + paused
    current_now[0] = datetime(2026, 12, 27, 11, 0, 0, tzinfo=timezone.utc)
    comps, ctx, pub, cap = _build_session_for_case("expired", {"clips": [base_clip]})
    orch = await comps["entrypoint"](ctx)
    tools = cap["tools_by_name"]
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    current_now[0] = datetime(2026, 12, 27, 12, 5, 0, tzinfo=timezone.utc)

    spoken_exp = await orch.on_user_transcript("Back up five seconds", is_final=True)
    assert spoken_exp.allowed is False
    assert spoken_exp.action == "clip_stale_media"
    assert [p for p in pub if p["payload"].get("method") == "clip.seek_relative"] == []
    assert any(p["payload"].get("method") == "clip.pause" for p in pub)
    assert orch.clip_controller.is_playing is False
    await orch.close(end_reason="r2_f3_exp_done")

    # Case 1b: Direct seek after expiry also returns structured stale_media & pauses
    current_now[0] = datetime(2026, 12, 27, 11, 0, 0, tzinfo=timezone.utc)
    comps, ctx, pub, cap = _build_session_for_case("expired_direct", {"clips": [base_clip]})
    orch = await comps["entrypoint"](ctx)
    tools = cap["tools_by_name"]
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    current_now[0] = datetime(2026, 12, 27, 12, 5, 0, tzinfo=timezone.utc)

    direct_exp = await tools["handle_seek_clip_relative"](delta_ms=-5000)
    assert direct_exp["status"] == "stale_media"
    assert [p for p in pub if p["payload"].get("method") == "clip.seek_relative"] == []
    assert any(p["payload"].get("method") == "clip.pause" for p in pub)
    await orch.close(end_reason="r2_f3_exp_direct_done")

    # Case 2: Entry deleted from catalog
    current_now[0] = datetime(2026, 12, 27, 11, 0, 0, tzinfo=timezone.utc)
    comps, ctx, pub, cap = _build_session_for_case("deleted", {"clips": [base_clip]})
    orch = await comps["entrypoint"](ctx)
    tools = cap["tools_by_name"]
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    cat_path.write_text(json.dumps({"clips": []}), encoding="utf-8")

    direct_del = await tools["handle_seek_clip_relative"](delta_ms=-5000)
    assert direct_del["status"] == "stale_media"
    assert [p for p in pub if p["payload"].get("method") == "clip.seek_relative"] == []
    assert any(p["payload"].get("method") == "clip.pause" for p in pub)
    await orch.close(end_reason="r2_f3_del_done")

    # Case 3: Corrupted revoked_hashes in catalog
    current_now[0] = datetime(2026, 12, 27, 11, 0, 0, tzinfo=timezone.utc)
    comps, ctx, pub, cap = _build_session_for_case("corrupt_revoked", {"clips": [base_clip]})
    orch = await comps["entrypoint"](ctx)
    tools = cap["tools_by_name"]
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    cat_path.write_text(
        json.dumps({"revoked_hashes": "CORRUPTED_NOT_A_LIST", "clips": [base_clip]}),
        encoding="utf-8",
    )

    spoken_corrupt = await orch.on_user_transcript("Back up five seconds", is_final=True)
    assert spoken_corrupt.allowed is False
    assert spoken_corrupt.action == "clip_stale_media"
    assert [p for p in pub if p["payload"].get("method") == "clip.seek_relative"] == []
    assert any(p["payload"].get("method") == "clip.pause" for p in pub)
    await orch.close(end_reason="r2_f3_corrupt_done")


@pytest.mark.asyncio
async def test_cra288_r2_f4_failed_pause_schedules_bounded_retry_and_exposes_pending_state(
    tmp_path: Path,
) -> None:
    """Codex R2 F4: When initial clip.pause fails transiently, Stop MUST expose pending
    pause state honestly and schedule bounded background retry with backoff (independent of
    reconnect or another transcript), tied to playback generation and canceled cleanly on close.
    """
    manifest = {"clips": [_make_scoped_clip_entry(media_id="clip-r2-f4", sha256=WIDE_SHA)]}
    cat_path = tmp_path / "r2_f4_catalog.json"
    cat_path.write_text(json.dumps(manifest), encoding="utf-8")

    # Part A: First pause fails, second succeeds AUTOMATICALLY without reconnect or transcript
    pause_attempts = 0
    second_pause_done = asyncio.Event()

    async def _transient_fail_hook(topic: str, payload: bytes, _reliable: bool) -> None:
        nonlocal pause_attempts
        if topic == CLIP_CONTROL_TOPIC and json.loads(payload.decode("utf-8")).get("method") == (
            "clip.pause"
        ):
            pause_attempts += 1
            if pause_attempts == 1:
                raise RuntimeError("transient_datachannel_drop")
            second_pause_done.set()

    captured_a: dict[str, Any] = {}
    pub_a: list[dict[str, Any]] = []
    comps_a = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_path)},
        _livekit_importer=_make_fake_sdk(captured_a),
    )
    snap_a = comps_a["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_r2_f4_a",
    )
    _attach_acked_field_client(
        field_broker=comps_a["field_broker"],
        snap=snap_a,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_r2_f4_a",
        session_id="sess_r2_f4_a",
        attempt_id="att_r2_f4_a",
    )
    ctx_a = _make_raw_recording_job_ctx(
        {
            "attempt_id": "att_r2_f4_a",
            "session_id": "sess_r2_f4_a",
            "job_id": "ijob_r2_f4_a",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        pub_a,
        publish_hook=_transient_fail_hook,
    )
    orch_a = await comps_a["entrypoint"](ctx_a)
    await captured_a["tools_by_name"]["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert orch_a.clip_controller.is_playing is True

    stop_res = await orch_a.on_user_transcript("Stop", is_final=True)
    # Honest pending state exposed immediately when first pause fails
    assert stop_res.action == "playback_stop_pending"
    assert stop_res.clip_pause_pending is True
    assert stop_res.clip_pause_synced is False
    assert orch_a.clip_controller.pause_pending_delivery is True
    assert pause_attempts == 1

    # NO reconnect and NO additional transcript -> automatic retry MUST deliver pause!
    await asyncio.wait_for(second_pause_done.wait(), timeout=2.0)
    # Give event loop a tick for pause_clip() post-publish state update
    await asyncio.sleep(0.02)
    assert pause_attempts == 2
    assert orch_a.clip_controller.pause_pending_delivery is False
    assert orch_a.clip_controller.pause_last_error is None
    assert any(p["payload"].get("method") == "clip.pause" for p in pub_a)
    await orch_a.close(end_reason="r2_f4_a_done")

    # Part B: Closing session cancels pending pause retry cleanly
    fail_count_b = 0

    async def _always_fail_pause(topic: str, payload: bytes, _reliable: bool) -> None:
        nonlocal fail_count_b
        if topic == CLIP_CONTROL_TOPIC and json.loads(payload.decode("utf-8")).get("method") == (
            "clip.pause"
        ):
            fail_count_b += 1
            raise RuntimeError("persistent_datachannel_failure")

    captured_b: dict[str, Any] = {}
    pub_b: list[dict[str, Any]] = []
    comps_b = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_path)},
        _livekit_importer=_make_fake_sdk(captured_b),
    )
    snap_b = comps_b["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_r2_f4_b",
    )
    _attach_acked_field_client(
        field_broker=comps_b["field_broker"],
        snap=snap_b,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_r2_f4_b",
        session_id="sess_r2_f4_b",
        attempt_id="att_r2_f4_b",
    )
    ctx_b = _make_raw_recording_job_ctx(
        {
            "attempt_id": "att_r2_f4_b",
            "session_id": "sess_r2_f4_b",
            "job_id": "ijob_r2_f4_b",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        pub_b,
        publish_hook=_always_fail_pause,
    )
    orch_b = await comps_b["entrypoint"](ctx_b)
    await captured_b["tools_by_name"]["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    stop_b = await orch_b.on_user_transcript("Stop", is_final=True)
    assert stop_b.action == "playback_stop_pending"
    assert fail_count_b == 1

    await orch_b.close(end_reason="r2_f4_b_close")
    count_at_close = fail_count_b
    await asyncio.sleep(0.3)
    assert fail_count_b == count_at_close, "Retry task MUST be canceled cleanly on close"


@pytest.mark.asyncio
async def test_cra288_r2_f6_visual_mismatch_latches_fence_pauses_and_blocks(
    tmp_path: Path,
) -> None:
    """Codex R2 F6: Reporting a visual mismatch (even with an unverified landmark via the
    registered SDK tool with no procedure) MUST latch a session-level mismatch fence BEFORE
    async operations, pause active media, and reject subsequent seek, location, and PM
    progression requests until authorized resolution.
    """
    from mira_voice.integrated.plc_context_governor import (
        IsolationConfirmation,
        PMProcedureSpec,
        PMStepSpec,
    )

    manifest = {
        "clips": [
            _make_scoped_clip_entry(
                media_id="clip-r2-f6-wide",
                sha256=WIDE_SHA,
                landmark_label="Discharge Guard Bracket",
                landmark_ms=1500,
            )
        ]
    }
    cat_path = tmp_path / "r2_f6_catalog.json"
    cat_path.write_text(json.dumps(manifest), encoding="utf-8")

    observed_latched_during_pause = False
    orch_holder: list[Any] = []

    async def _check_latch_hook(topic: str, payload: bytes, _reliable: bool) -> None:
        nonlocal observed_latched_during_pause
        if topic == CLIP_CONTROL_TOPIC and json.loads(payload.decode("utf-8")).get("method") == (
            "clip.pause"
        ):
            if orch_holder and getattr(orch_holder[0], "is_visual_mismatch_halted", False):
                observed_latched_during_pause = True

    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    comps = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )
    snap = comps["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_r2_f6",
    )
    _attach_acked_field_client(
        field_broker=comps["field_broker"],
        snap=snap,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_r2_f6",
        session_id="sess_r2_f6",
        attempt_id="att_r2_f6",
    )
    ctx = _make_raw_recording_job_ctx(
        {
            "attempt_id": "att_r2_f6",
            "session_id": "sess_r2_f6",
            "job_id": "ijob_r2_f6",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published,
        publish_hook=_check_latch_hook,
    )
    orch = await comps["entrypoint"](ctx)
    orch_holder.append(orch)
    tools = captured["tools_by_name"]

    # 1. Start approved clip
    await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert orch.clip_controller.is_playing is True

    # 2. Report visual mismatch with unverified landmark via registered SDK tool
    mismatch_res = await tools["handle_which_one_and_mismatch"](
        media_id="clip-r2-f6-wide",
        timestamp_ms=1500,
        landmark_label="Unverified Field Bracket",
        callout_text="Physical bracket differs",
        visual_mismatch_reported=True,
    )
    assert mismatch_res["status"] == "halted_mismatch"
    assert mismatch_res["progression_halted"] is True
    assert mismatch_res["camera_enabled"] is False
    assert mismatch_res["freeze_rpc"] is None
    assert orch.is_visual_mismatch_halted is True
    assert observed_latched_during_pause is True
    assert orch.clip_controller.is_playing is False
    assert any(p["payload"].get("method") == "clip.pause" for p in published)

    pub_after_mismatch = len(published)

    # 3. Subsequent seek, location, and PM progression MUST ALL be blocked until resolved
    blocked_seek = await tools["handle_seek_clip_relative"](delta_ms=-5000)
    assert blocked_seek["status"] == "blocked_by_visual_mismatch"
    assert blocked_seek["code"] == "VISUAL_MISMATCH_HALT"

    blocked_loc = await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert blocked_loc["status"] == "blocked_by_visual_mismatch"
    assert blocked_loc["code"] == "VISUAL_MISMATCH_HALT"

    pm_proc = PMProcedureSpec(
        procedure_id="PM-CV101-F6",
        asset_id="CV-101",
        component_id="PE-2",
        title="Inspect PE-2",
        manual_attachment_ref="OEM-MANUAL.pdf#p12",
        approval_state="approved",
        steps=(
            PMStepSpec(
                step_id="s1",
                step_number=1,
                title="Inspect lens",
                instruction="Check lens",
                requires_isolation=False,
            ),
        ),
    )
    blocked_pm = await orch.handle_walk_through_pm(
        procedure=pm_proc,
        step_index=0,
        isolation_confirmation=IsolationConfirmation(stationary_visual_only=True),
    )
    assert blocked_pm["status"] == "blocked_by_visual_mismatch"
    assert blocked_pm["code"] == "VISUAL_MISMATCH_HALT"
    assert len(published) == pub_after_mismatch

    # 4. Empty/unauthorized resolution fails closed
    assert orch.resolve_visual_mismatch(authorized_by="", resolution_note="ok") is False
    assert orch.resolve_visual_mismatch(authorized_by="lead-1", resolution_note="") is False
    assert orch.is_visual_mismatch_halted is True

    # 5. Authorized resolution lifts mismatch fence so location playback can resume
    assert (
        orch.resolve_visual_mismatch(
            authorized_by="controls-lead-1",
            resolution_note="Confirmed physical retrofit matches RevD drawing",
        )
        is True
    )
    assert orch.is_visual_mismatch_halted is False
    resumed = await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    assert resumed["found"] is True
    assert len(resumed["rpcs"]) == 1

    await orch.close(end_reason="r2_f6_done")


@pytest.mark.asyncio
async def test_cra288_r2_f7_ordered_walkthrough_emits_queue_contract_and_honest_sent_status(
    tmp_path: Path,
) -> None:
    """Codex R2 F7: Wide-to-closeup location walkthrough MUST emit explicit replace/enqueue
    ordered sequence metadata, keep active_clip on shot 0 (wide) while shot 1 (closeup) is
    queued, distinguish sent/queued from confirmed playing, and cancel queued shots on Stop.
    """
    wide_clip = _make_scoped_clip_entry(
        media_id="clip-r2-f7-wide",
        sha256=WIDE_SHA,
        component_id="PE-2",
        shot_type="locate_wide",
        start_ms=0,
        end_ms=4000,
        landmark_label="Discharge Guard Bracket",
        landmark_ms=1500,
    )
    closeup_clip = _make_scoped_clip_entry(
        media_id="clip-r2-f7-closeup",
        sha256=CLOSEUP_SHA,
        component_id="PE-2",
        shot_type="locate_closeup",
        start_ms=4000,
        end_ms=9000,
        landmark_label="PE-2 Sensor Head",
        landmark_ms=5500,
    )
    cat_path = tmp_path / "r2_f7_catalog.json"
    cat_path.write_text(json.dumps({"clips": [closeup_clip, wide_clip]}), encoding="utf-8")

    captured: dict[str, Any] = {}
    published: list[dict[str, Any]] = []
    comps = build_worker_components(
        db_path=":memory:",
        env={"MIRA_OFFLINE_ONLY": "1", "MIRA_CLIP_CATALOG_PATH": str(cat_path)},
        _livekit_importer=_make_fake_sdk(captured),
    )
    snap = comps["ledger"].create_job(
        tenant_id="tenant-cra288",
        owner_user_id="tech-1",
        site_id="plant-a",
        asset_id="CV-101",
        job_id="ijob_r2_f7",
    )
    _attach_acked_field_client(
        field_broker=comps["field_broker"],
        snap=snap,
        tenant_id="tenant-cra288",
        user_id="tech-1",
        device_id="pixel-1",
        job_id="ijob_r2_f7",
        session_id="sess_r2_f7",
        attempt_id="att_r2_f7",
    )
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_r2_f7",
            "session_id": "sess_r2_f7",
            "job_id": "ijob_r2_f7",
            "tenant_id": "tenant-cra288",
            "user_id": "tech-1",
            "device_id": "pixel-1",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    tools = captured["tools_by_name"]

    res = await tools["handle_show_component_location"](
        asset_id="CV-101", component_id="PE-2", expected_model_rev="RevD"
    )
    # Honest status distinguishes queued/sent from confirmed playing
    assert res["status"] == "queued"
    assert res["playback_confirmed"] is False
    assert res["active_media_id"] == "clip-r2-f7-wide"
    assert res["queued_media_ids"] == ["clip-r2-f7-closeup"]
    assert len(res["rpcs"]) == 2

    rpc0, rpc1 = res["rpcs"]
    assert rpc0["mediaId"] == "clip-r2-f7-wide"
    assert rpc0["queueMode"] == "replace"
    assert rpc0["sequenceIndex"] == 0
    assert rpc0["sequenceLength"] == 2
    assert rpc0["tenantId"] == "tenant-cra288"
    assert rpc0["siteId"] == "plant-a"

    assert rpc1["mediaId"] == "clip-r2-f7-closeup"
    assert rpc1["queueMode"] == "enqueue"
    assert rpc1["sequenceIndex"] == 1
    assert rpc1["sequenceLength"] == 2
    assert rpc1["sequenceId"] == rpc0["sequenceId"]

    # Active clip is wide (shot 0) while closeup (shot 1) is queued
    assert orch.clip_controller.active_clip is not None
    assert orch.clip_controller.active_clip.media_id == "clip-r2-f7-wide"
    assert [c.media_id for c in orch.clip_controller.queued_clips] == ["clip-r2-f7-closeup"]

    # Stop cancels queued shots and pauses active playback
    stop_res = await orch.on_user_transcript("Stop", is_final=True)
    assert stop_res.action == "playback_stopped"
    assert orch.clip_controller.queued_clips == ()

    await orch.close(end_reason="r2_f7_done")
