"""Real-SDK + Local Media Fixture Verification ($0.00, Outbound Sockets Blocked).

Proves ALL audited blocker repairs against the REAL installed packages
(`livekit-agents==1.9.6`, `livekit-plugins-google==1.9.6`, `livekit==1.2.1`,
`google-genai==3.12.0`, `pillow`) with outbound network sockets monkeypatched/blocked
so ZERO packets leave the VM and spend is strictly $0.00:

1. Real `build_livekit_entrypoint` startup, `room_io.RoomOptions`, `VoiceActivityVideoSampler`,
   `RealtimeModel(**sdk_kwargs)` (zero dropped kwargs), `rt_sess._build_connect_config()` +
   `google.genai.live` wire serialization for `gemini-4-live`, `gemini-live-1`, and
   Vertex `gemini-3.8-live`, plus `strict_zdr` fail-closed `STRICT_ZDR_UNAVAILABLE`,
   authoritative SQLite/participant job identity resolution (never fabricating fake IDs),
   `mark_livekit_connected` + `end_session` budget protection, and `run_livekit_worker`
   offline fail-closed guard.
2. Local Media Fixture — Safety Hold Interrupts Already-Playing 440 Hz PCM `rtc.AudioFrame`
   Speech & Blocks New Unapproved Audio:
   - Streams real `livekit.rtc.AudioFrame` 440 Hz PCM frames into a real `AudioOutput` sink.
   - Triggers (a) technician hazard transcript hold with `say()` forced to raise `RuntimeError`
     AND (b) supervisor/technician REST `POST /api/voice/jobs/{id}/escalate-hold` hold
     propagated via `LiveKitSessionBroker`.
   - Proves durable SQLite hold even when speech fails, `/integrated/field` WSS receives
     `HAZARD_TERMINAL` snapshot, `interrupt(force=True)` + `output.set_audio_enabled(False)` +
     `input.set_audio_enabled(False)` cuts off already-playing PCM frames immediately, and
     subsequent user input emits 0 new audio frames until hold is cleared AND `sheet_ack`
     is acknowledged.
3. Local Media Fixture — Deliberate Nonblank Tap-to-Inspect to Real Model-Input Boundary:
   - Encodes a real nonblank patterned EXIF-stripped JPEG via Pillow, sends on
     `mira.vision.inspect` while camera is OFF, proves decode -> `rtc.VideoFrame` -> real
     `RealtimeSession.push_video()` -> real `types.LiveClientRealtimeInput(video=types.Blob(
     mime_type="image/jpeg", data=...))`, followed by 0 subsequent continuous frames while off;
     proves solid-black 640x480 JPEG and EXIF APP1 JPEG are BOTH rejected fail-closed.
"""

from __future__ import annotations

import asyncio
import inspect
import io
import json
import math
import socket
import struct
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

import pytest
from fastapi.testclient import TestClient
from google.genai import _common, types
from google.genai import _live_converters as live_converters
from google.genai import live as genai_live
from livekit import rtc
from livekit.agents import Agent, AgentSession
from livekit.agents.voice import VoiceActivityVideoSampler, room_io
from livekit.agents.voice.io import AudioInput, AudioOutput, AudioOutputCapabilities
from livekit.plugins.google.realtime import RealtimeModel
from PIL import Image

from mira_voice.app import create_app
from mira_voice.integrated.auth import compute_device_request_signature
from mira_voice.integrated.budget import (
    LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN,
    LIVEKIT_GEMINI_LIVE1_RATE_UUSD_PER_MIN,
    LIVEKIT_VERTEX_GEMINI38_RATE_UUSD_PER_MIN,
    estimate_livekit_cost_uusd,
)
from mira_voice.integrated.livekit_agent import (
    VISION_INSPECT_TOPIC,
    GatedVideoSampler,
    LiveKitCallContext,
    MiraLiveKitAgentSession,
    _default_livekit_importer,
    _parse_call_context_from_room,
    _SDKRealtimeAudioAdapter,
    build_livekit_entrypoint,
)
from mira_voice.integrated.livekit_config import GeminiLiveConfig
from mira_voice.integrated.livekit_worker import build_worker_components, run_livekit_worker
from mira_voice.oem_knowledge import OEMKnowledgeStore
from mira_voice.safety_enforcer import TERMINAL_EMERGENCY_MESSAGE

TEST_HMAC_SECRET = b"real-sdk-media-offline-hmac-secret-32b"


# ---------------------------------------------------------------------------
# Outbound Network Socket Blocker ($0.00 Guarantee)
# ---------------------------------------------------------------------------


def _is_loopback_host(host: Any) -> bool:
    if host is None:
        return True
    s = str(host).strip().lower()
    return s in ("", "127.0.0.1", "::1", "localhost")


@pytest.fixture(autouse=True)
def block_outbound_network(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Fail-closed guard blocking all external network sockets so $0.00 leaves VM."""
    blocked_attempts: list[str] = []
    orig_connect = socket.socket.connect
    orig_create_connection = socket.create_connection

    def _guarded_connect(sock: socket.socket, address: Any) -> Any:
        if sock.family in (socket.AF_INET, socket.AF_INET6) and isinstance(address, tuple):
            host = address[0]
            if not _is_loopback_host(host):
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


# ---------------------------------------------------------------------------
# Real Local Media Helpers (440 Hz PCM AudioFrames + Pillow JPEGs)
# ---------------------------------------------------------------------------


def _make_440hz_pcm_audio_frame(
    *,
    sample_rate: int = 24_000,
    duration_ms: int = 20,
    freq_hz: float = 440.0,
    phase_offset_samples: int = 0,
) -> rtc.AudioFrame:
    """Build a real `livekit.rtc.AudioFrame` containing a 440 Hz 16-bit PCM sine wave."""
    num_samples = (sample_rate * duration_ms) // 1000
    samples = [
        int(12_000 * math.sin(2.0 * math.pi * freq_hz * (i + phase_offset_samples) / sample_rate))
        for i in range(num_samples)
    ]
    pcm_bytes = struct.pack(f"<{num_samples}h", *samples)
    return rtc.AudioFrame(
        data=pcm_bytes,
        sample_rate=sample_rate,
        num_channels=1,
        samples_per_channel=num_samples,
    )


def _make_nonblank_exif_free_jpeg(width: int = 320, height: int = 240) -> bytes:
    """Encode a real patterned nonblank EXIF-stripped JPEG via Pillow."""
    img = Image.new("RGB", (width, height))
    pixels = img.load()
    assert pixels is not None
    for y in range(height):
        for x in range(width):
            r = (x * 3) % 256
            g = (y * 4) % 256
            b = ((x // 16 + y // 16) % 2) * 220
            pixels[x, y] = (r, g, b)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=85)
    raw = buf.getvalue()
    assert raw.startswith(b"\xff\xd8")
    assert b"Exif\x00\x00" not in raw
    return raw


def _make_solid_black_jpeg(width: int = 640, height: int = 480) -> bytes:
    """Encode a real solid-black 640x480 EXIF-free JPEG via Pillow."""
    img = Image.new("RGB", (width, height), color=(0, 0, 0))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=85)
    return buf.getvalue()


def _make_exif_app1_jpeg(width: int = 160, height: int = 120) -> bytes:
    """Encode a real nonblank JPEG with an EXIF APP1 header embedded."""
    img = Image.new("RGB", (width, height))
    pixels = img.load()
    assert pixels is not None
    for y in range(height):
        for x in range(width):
            pixels[x, y] = ((x * 5) % 256, (y * 5) % 256, 128)
    exif = img.getexif()
    exif[0x010F] = "FactoryLM-Test-Camera"
    exif[0x0110] = "Pixel-9a"
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=85, exif=exif.tobytes())
    raw = buf.getvalue()
    assert b"Exif\x00\x00" in raw
    return raw


class LocalPCMAudioSink(AudioOutput):
    """Real `livekit.agents.voice.io.AudioOutput` capturing local 440 Hz PCM `rtc.AudioFrame`s."""

    def __init__(self) -> None:
        super().__init__(
            label="local_pcm_sink",
            capabilities=AudioOutputCapabilities(pause=False),
            sample_rate=24_000,
        )
        self.attached = True
        self.captured_frames: list[rtc.AudioFrame] = []
        self.dropped_after_cutoff: int = 0
        self.flush_count: int = 0
        self.clear_count: int = 0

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
        self.flush_count += 1

    def clear_buffer(self) -> None:
        self.clear_count += 1


class LocalPCMAudioInput(AudioInput):
    """Real `livekit.agents.voice.io.AudioInput` tracking mic gate attach/detach state."""

    def __init__(self) -> None:
        super().__init__(label="local_pcm_input")
        self.attached = True

    def on_attached(self) -> None:
        self.attached = True

    def on_detached(self) -> None:
        self.attached = False

    async def __anext__(self) -> rtc.AudioFrame:
        raise StopAsyncIteration


def _signed_request(
    client: TestClient,
    method: str,
    path: str,
    *,
    tenant_id: str,
    user_id: str,
    device_id: str,
    device_secret_hex: str,
    json_body: Optional[dict[str, Any]] = None,
    extra_headers: Optional[dict[str, str]] = None,
):
    body_bytes = (
        json.dumps(json_body, separators=(",", ":")).encode("utf-8")
        if json_body is not None
        else b""
    )
    nonce = uuid.uuid4().hex
    sig = compute_device_request_signature(
        device_secret_hex=device_secret_hex,
        method=method,
        path=path,
        nonce=nonce,
        body_bytes=body_bytes,
    )
    headers = {
        "X-Mira-Tenant-Id": tenant_id,
        "X-Mira-User-Id": user_id,
        "X-Mira-Device-Id": device_id,
        "X-Mira-Device-Nonce": nonce,
        "X-Mira-Device-Signature": sig,
    }
    if json_body is not None:
        headers["Content-Type"] = "application/json"
    if extra_headers:
        headers.update(extra_headers)
    return client.request(method, path, content=body_bytes, headers=headers)


def _send_sheet_ack(
    field_ws: Any,
    *,
    session_id: str,
    attempt_id: str,
    job_id: str,
    tenant_id: str,
    snap: dict[str, Any],
    renewal_seq: int,
    readiness_generation: int = 1,
) -> dict[str, Any]:
    field_ws.send_text(
        json.dumps(
            {
                "type": "sheet_ack",
                "session_id": session_id,
                "attempt_id": attempt_id,
                "job_id": job_id,
                "tenant_id": tenant_id,
                "site_id": snap["site"],
                "asset_id": snap["asset_id"],
                "readiness_generation": readiness_generation,
                "renewal_seq": renewal_seq,
                "job_revision": snap["job_revision"],
                "safety_version": snap["safety_version"],
                "site_hold_version": snap["site_hold_version"],
                "asset_hold_version": snap["asset_hold_version"],
                "external_latch_version": snap["external_latch_version"],
                "effective_hold": snap["effective_hold"],
                "correction_fence_version": snap["correction_fence_version"],
                "unresolved_correction_fence": snap["unresolved_correction_fence"],
                "lease_epoch": snap["lease_epoch"],
                "lease_state": snap["lease_state"],
                "asset_epoch": snap["asset_epoch"],
                "fact_epoch": snap["fact_epoch"],
            }
        )
    )
    return field_ws.receive_json()


# ---------------------------------------------------------------------------
# 1. Real SDK Startup, RealtimeModel Kwargs, Wire Serialization, Identity & Budget
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_real_sdk_imports_models_connect_config_and_wire_serialization(
    block_outbound_network: list[str],
) -> None:
    """Proves real livekit-agents==1.9.6 + livekit-plugins-google==1.9.6 + google-genai
    wire serialization for gemini-4-live, gemini-live-1, and Vertex gemini-3.8-live,
    plus strict_zdr fail-closed guard.
    """
    sdk = _default_livekit_importer()
    assert sdk["Agent"] is Agent
    assert sdk["AgentSession"] is AgentSession
    assert sdk["RoomOptions"] is room_io.RoomOptions
    assert sdk["VoiceActivityVideoSampler"] is VoiceActivityVideoSampler
    assert sdk["RealtimeModel"] is RealtimeModel
    assert sdk["rtc"] is rtc

    # Real room_io.RoomOptions and VoiceActivityVideoSampler construct cleanly
    opts = sdk["RoomOptions"](video_input=True)
    assert opts.video_input is True
    sampler = sdk["VoiceActivityVideoSampler"](speaking_fps=1.0, silent_fps=0.0)
    assert sampler.speaking_fps == 1.0
    assert sampler.silent_fps == 0.0

    # Strict ZDR must fail closed honestly (SDK unconditionally sends sessionResumption={})
    with pytest.raises(ValueError, match="STRICT_ZDR_UNAVAILABLE"):
        GeminiLiveConfig(privacy_mode="strict_zdr")
    with pytest.raises(ValueError, match="STRICT_ZDR_UNAVAILABLE"):
        GeminiLiveConfig.from_env({"MIRA_PRIVACY_MODE": "strict_zdr"})

    rt_init_params = set(inspect.signature(RealtimeModel.__init__).parameters.keys())
    configs = [
        GeminiLiveConfig(
            model="gemini-4-live",
            use_vertex=False,
            api_key="offline-test-key",
            offline_only=False,
            paid_tier_confirmed=True,
        ),
        GeminiLiveConfig(
            model="gemini-live-1",
            use_vertex=False,
            api_key="offline-test-key",
            offline_only=False,
            paid_tier_confirmed=True,
        ),
        GeminiLiveConfig(
            model="gemini-3.8-live",
            use_vertex=True,
            vertex_project="factorylm-prod",
            vertex_location="us-central1",
            offline_only=False,
            paid_tier_confirmed=True,
        ),
    ]

    for cfg in configs:
        sdk_kwargs = cfg.build_sdk_realtime_model_kwargs(instructions="Follow NFPA 70E strictly.")
        # Zero silently dropped kwargs
        unknown = set(sdk_kwargs.keys()) - rt_init_params
        assert unknown == set(), f"Unexpected RealtimeModel kwargs for {cfg.model}: {unknown}"
        assert "thinking_level" not in sdk_kwargs
        assert "enable_session_resumption" not in sdk_kwargs
        assert "store" not in sdk_kwargs

        assert isinstance(
            sdk_kwargs["context_window_compression"], types.ContextWindowCompressionConfig
        )
        assert isinstance(sdk_kwargs["tool_behavior"], types.Behavior)

        if cfg.use_vertex:
            assert "tool_response_scheduling" not in sdk_kwargs
        else:
            assert isinstance(
                sdk_kwargs["tool_response_scheduling"], types.FunctionResponseScheduling
            )

        if cfg.model == "gemini-3.8-live":
            assert "thinking_config" not in sdk_kwargs
        else:
            assert isinstance(sdk_kwargs["thinking_config"], types.ThinkingConfig)
            assert sdk_kwargs["thinking_config"].thinking_level == types.ThinkingLevel.MINIMAL

        # Real RealtimeModel construction + real RealtimeSession._build_connect_config()
        rm = RealtimeModel(**sdk_kwargs)
        assert rm.capabilities.supports_say is False
        rt_sess = rm.session()
        rt_sess._main_atask.cancel()
        try:
            await rt_sess._main_atask
        except asyncio.CancelledError:
            pass

        connect_cfg = rt_sess._build_connect_config()
        assert isinstance(connect_cfg, types.LiveConnectConfig)
        assert connect_cfg.context_window_compression is not None

        # Real google.genai.live wire serialization
        api_client = rt_sess._client._api_client
        param_model = await genai_live._t_live_connect_config(api_client, connect_cfg)
        raw_params = types.LiveConnectParameters(model=cfg.model, config=param_model).model_dump(
            exclude_none=True
        )
        if cfg.use_vertex:
            wire_dict = _common.convert_to_dict(
                live_converters._LiveConnectParameters_to_vertex(
                    api_client=api_client, from_object=raw_params
                )
            )
        else:
            wire_dict = _common.convert_to_dict(
                live_converters._LiveConnectParameters_to_mldev(
                    api_client=api_client, from_object=raw_params
                )
            )
        setup = wire_dict["setup"]
        assert "contextWindowCompression" in setup
        # Confirms SDK sends sessionResumption unconditionally (justifying strict_zdr fail-closed)
        assert "sessionResumption" in setup

    # Verify Dec 2026 video pricing ceilings & settlement math
    assert estimate_livekit_cost_uusd(60.0, 60.0, "gemini-4-live") == 24_500
    assert 24_500 <= LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN == 35_000
    assert estimate_livekit_cost_uusd(60.0, 60.0, "gemini-live-1") == 37_500
    assert 37_500 <= LIVEKIT_GEMINI_LIVE1_RATE_UUSD_PER_MIN == 40_000
    assert estimate_livekit_cost_uusd(60.0, 60.0, "gemini-3.8-live") == 26_950
    assert 26_950 <= LIVEKIT_VERTEX_GEMINI38_RATE_UUSD_PER_MIN == 38_500

    assert block_outbound_network == []


@pytest.mark.asyncio
async def test_real_entrypoint_identity_resolution_end_session_budget_and_worker_cli(
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Proves real build_livekit_entrypoint startup with SQLite authoritative identity
    (failing closed on unresolved rooms), mark_livekit_connected protecting budget from
    end_session wipe, and run_livekit_worker offline fail-closed guard.
    """
    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "1")
    fixed_now = datetime(2026, 12, 21, 16, 0, 0, tzinfo=timezone.utc)
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
        integrated_clock=lambda: fixed_now,
    )
    integrated = app.state.integrated
    dev_sec = integrated.devices.enroll_device(
        tenant_id="tenant-real", user_id="tech-real", device_id="pixel-9a-real"
    )
    client = TestClient(app)

    r_sess = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="tenant-real",
        user_id="tech-real",
        device_id="pixel-9a-real",
        device_secret_hex=dev_sec,
        json_body={"site_id": "plant-west", "asset_id": "vfd-99"},
        extra_headers={"Idempotency-Key": "op-real-lk-1"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.json()
    attempt_id = sess["attempt_id"]
    session_id = sess["session_id"]
    job_id = sess["job_id"]
    room_name = sess["grant"]["room_name"]

    # 1. Unresolved room with missing metadata MUST raise LookupError (never fabricate IDs)
    empty_room = type("EmptyRoom", (), {"name": "osm_unknown_999", "metadata": ""})()
    with pytest.raises(LookupError, match="ATTEMPT_CONTEXT_NOT_FOUND"):
        _parse_call_context_from_room(empty_room, sessions=integrated.sessions)

    # 2. Authoritative SQLite lookup resolves from room_name alone (even with empty metadata!)
    db_only_room = type("DBOnlyRoom", (), {"name": room_name, "metadata": ""})()
    resolved_db = _parse_call_context_from_room(db_only_room, sessions=integrated.sessions)
    assert resolved_db.attempt_id == attempt_id
    assert resolved_db.session_id == session_id
    assert resolved_db.tenant_id == "tenant-real"
    assert resolved_db.user_id == "tech-real"
    assert resolved_db.device_id == "pixel-9a-real"
    assert resolved_db.job_id == job_id

    # 3. Participant JWT metadata fallback resolves when sessions is not supplied
    participant = type(
        "FakeRemoteParticipant",
        (),
        {
            "metadata": json.dumps(
                {
                    "attempt_id": attempt_id,
                    "session_id": session_id,
                    "job_id": job_id,
                    "tenant_id": "tenant-real",
                    "user_id": "tech-real",
                    "device_id": "pixel-9a-real",
                }
            )
        },
    )()
    part_room = type(
        "ParticipantRoom",
        (),
        {"name": room_name, "metadata": "", "remote_participants": {"p1": participant}},
    )()
    resolved_part = _parse_call_context_from_room(part_room)
    assert resolved_part.job_id == job_id
    assert resolved_part.tenant_id == "tenant-real"
    assert resolved_part.user_id == "tech-real"
    assert resolved_part.device_id == "pixel-9a-real"

    # 4. Real build_livekit_entrypoint starts cleanly using REAL RealtimeModel, RoomOptions,
    #    VoiceActivityVideoSampler, Agent, and AgentSession (patching ONLY AgentSession.start
    #    so no live WebRTC room connection leaves the VM).
    started_capture: dict[str, Any] = {}

    async def _fake_session_start(
        self_sess: AgentSession, *, agent: Any, room: Any, room_options: Any, **_kw: Any
    ) -> None:
        started_capture["session"] = self_sess
        started_capture["agent"] = agent
        started_capture["room"] = room
        started_capture["room_options"] = room_options

    monkeypatch.setattr(AgentSession, "start", _fake_session_start)

    class OfflineJobContext:
        def __init__(self) -> None:
            self.connected = False
            self.room = type(
                "OfflineRoom",
                (),
                {
                    "name": room_name,
                    "metadata": "",
                    "remote_participants": {},
                    "on": lambda self, evt, cb: None,
                    "register_byte_stream_handler": lambda self, topic, cb: None,
                    "disconnect": lambda self: asyncio.sleep(0),
                },
            )()

        async def connect(self) -> None:
            self.connected = True

    ep = build_livekit_entrypoint(
        config=GeminiLiveConfig(
            model="gemini-4-live",
            api_key="offline-test-key",
            offline_only=True,
        ),
        ledger=integrated.ledger,
        field_broker=integrated.field_broker,
        oem_store=OEMKnowledgeStore(),
        sessions=integrated.sessions,
        livekit_broker=integrated.livekit_broker,
    )
    ctx = OfflineJobContext()
    orchestrator = await ep(ctx)

    assert ctx.connected is True
    assert isinstance(started_capture["session"], AgentSession)
    assert isinstance(started_capture["session"].llm, RealtimeModel)
    assert isinstance(started_capture["agent"], Agent)
    assert isinstance(started_capture["room_options"], room_io.RoomOptions)
    assert started_capture["room_options"].video_input is True
    assert isinstance(orchestrator.video_sampler, GatedVideoSampler)
    assert isinstance(orchestrator.video_sampler.base_sampler, VoiceActivityVideoSampler)
    assert integrated.livekit_broker is not None
    assert integrated.livekit_broker.get_session(attempt_id) is orchestrator

    # 5. mark_livekit_connected bound the session -> POST /api/voice/sessions/{id}/end MUST NOT
    #    wipe the budget reservation as `was_unbound=True`!
    sess_row = app.state.conn.execute(
        "SELECT state, binding_status, call_sid FROM integrated_sessions WHERE attempt_id = ?;",
        (attempt_id,),
    ).fetchone()
    assert sess_row["state"] == "bound"
    assert sess_row["binding_status"] == "bound"
    assert sess_row["call_sid"] == f"lk:{room_name}"

    r_end = _signed_request(
        client,
        "POST",
        f"/api/voice/sessions/{session_id}/end",
        tenant_id="tenant-real",
        user_id="tech-real",
        device_id="pixel-9a-real",
        device_secret_hex=dev_sec,
    )
    assert r_end.status_code == 200
    assert r_end.json()["state"] == "ending"
    assert r_end.json()["settlement_status"] == "pending"

    led_before_settle = app.state.conn.execute(
        "SELECT settlement_status, settled_uusd FROM integrated_budget_ledger "
        "WHERE attempt_id = ?;",
        (attempt_id,),
    ).fetchone()
    assert led_before_settle["settlement_status"] == "PENDING_SETTLEMENT"
    assert led_before_settle["settled_uusd"] is None

    # Now worker disconnect settles actual spend properly
    close_res = await orchestrator.close(end_reason="room_disconnected")
    assert close_res["settlement_result"]["settled"] is True
    assert integrated.livekit_broker.get_session(attempt_id) is None

    # 6. Worker CLI helper builds cleanly offline and fails closed before opening sockets
    comps = build_worker_components(
        db_path=":memory:", env={"MIRA_OFFLINE_ONLY": "1", "MIRA_VOICE_TRANSPORT": "livekit"}
    )
    assert callable(comps["entrypoint"])
    with pytest.raises(RuntimeError, match="LIVEKIT_WORKER_OFFLINE_ONLY"):
        run_livekit_worker(
            db_path=":memory:", env={"MIRA_OFFLINE_ONLY": "1", "MIRA_VOICE_TRANSPORT": "livekit"}
        )

    assert block_outbound_network == []


# ---------------------------------------------------------------------------
# 2. Local Media Fixture: Safety Hold Interrupts Already-Playing 440 Hz PCM
#    Audio & Blocks New Unapproved Audio Until Hold Cleared + sheet_ack
# ---------------------------------------------------------------------------


def test_local_media_safety_hold_cuts_off_playing_440hz_pcm_and_blocks_new_audio(
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Proves BOTH technician hazard hold (with say() raising RuntimeError) AND
    supervisor/technician REST escalate-hold via LiveKitSessionBroker:
    (i) SQLite hold is durable even when speech fails,
    (ii) /integrated/field WSS receives HAZARD_TERMINAL snapshot,
    (iii) interrupt(force=True) + output/input set_audio_enabled(False) cuts off
          already-playing 440 Hz PCM rtc.AudioFrame stream immediately,
    (iv) subsequent user input emits 0 new audio frames until cleared AND sheet_ack'd.
    """
    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "1")
    fixed_now = datetime(2026, 12, 21, 17, 0, 0, tzinfo=timezone.utc)
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
        integrated_clock=lambda: fixed_now,
    )
    integrated = app.state.integrated
    tenant_id = "tenant-media"
    user_id = "tech-media"
    device_id = "pixel-9a-media"
    device_secret = "cd" * 32

    with TestClient(app) as client:
        assert client.portal is not None
        run_on_loop = client.portal.call

        r_en = client.post(
            "/api/voice/devices/enroll",
            json={"device_id": device_id, "device_secret_hex": device_secret},
            headers={"X-Mira-Tenant-Id": tenant_id, "X-Mira-User-Id": user_id},
        )
        assert r_en.status_code == 200

        # ---- Scenario A: Technician hazard transcript with say() forced to crash ----
        r_s1 = _signed_request(
            client,
            "POST",
            "/api/voice/sessions",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret,
            json_body={"site_id": "plant-a", "asset_id": "vfd-1"},
            extra_headers={"Idempotency-Key": "op-media-hold-a"},
        )
        assert r_s1.status_code == 201
        s1 = r_s1.json()

        async def _make_sdk_session(rm: RealtimeModel) -> AgentSession:
            return AgentSession(llm=rm)

        # Real AgentSession + real RealtimeModel + real LocalPCMAudioSink / LocalPCMAudioInput
        rm_a = RealtimeModel(model="gemini-4-live", api_key="offline-key")
        sdk_session_a = run_on_loop(_make_sdk_session, rm_a)
        sink_a = LocalPCMAudioSink()
        mic_a = LocalPCMAudioInput()
        sdk_session_a.output.audio = sink_a
        sdk_session_a.input.audio = mic_a

        interrupt_calls_a: list[bool] = []
        say_crash_count = 0

        def _track_interrupt_a(*, force: bool = False) -> asyncio.Future[None]:
            interrupt_calls_a.append(force)
            sink_a.clear_buffer()
            fut: asyncio.Future[None] = asyncio.get_running_loop().create_future()
            fut.set_result(None)
            return fut

        def _crashing_say(*_args: Any, **_kwargs: Any) -> Any:
            nonlocal say_crash_count
            say_crash_count += 1
            raise RuntimeError("trying to generate speech from text without a TTS model or say()")

        sdk_session_a.interrupt = _track_interrupt_a  # type: ignore[method-assign]
        sdk_session_a.say = _crashing_say  # type: ignore[method-assign]

        # Force _sdk_supports_say to True on this adapter instance ONLY to prove that even
        # when sdk_session.say() raises RuntimeError, durable hold + broadcast NEVER abort!
        adapter_a = _SDKRealtimeAudioAdapter(sdk_session_a)
        adapter_a._sdk_supports_say = lambda: True  # type: ignore[method-assign]

        room_a = type(
            "LocalRoomA",
            (),
            {
                "room_name": s1["grant"]["room_name"],
                "publish_data": lambda self, *a, **kw: asyncio.sleep(0),
                "disconnect": lambda self, reason="normal": asyncio.sleep(0),
            },
        )()
        agent_a = MiraLiveKitAgentSession(
            config=GeminiLiveConfig(offline_only=True, api_key="offline-key"),
            call=LiveKitCallContext(
                attempt_id=s1["attempt_id"],
                session_id=s1["session_id"],
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                job_id=s1["job_id"],
                room_name=s1["grant"]["room_name"],
            ),
            ledger=integrated.ledger,
            field_broker=integrated.field_broker,
            oem_store=OEMKnowledgeStore(),
            realtime=adapter_a,
            room=room_a,  # type: ignore[arg-type]
            on_settle=integrated.sessions.settle_livekit_disconnect,
            livekit_broker=integrated.livekit_broker,
        )

        with client.websocket_connect("/integrated/field") as field_ws_a:
            field_ws_a.send_text(json.dumps({"type": "auth", "ticket": s1["ws_ticket"]}))
            init_snap_a = field_ws_a.receive_json()
            assert init_snap_a["effective_hold"] == "NONE"
            ack_a = _send_sheet_ack(
                field_ws_a,
                session_id=s1["session_id"],
                attempt_id=s1["attempt_id"],
                job_id=s1["job_id"],
                tenant_id=tenant_id,
                snap=init_snap_a,
                renewal_seq=1,
            )
            assert ack_a["type"] == "sheet_ack_granted"

            # Stream 5 already-playing 440 Hz PCM rtc.AudioFrames BEFORE hazard
            async def _push_pcm_frames(sink: LocalPCMAudioSink, count: int) -> None:
                for idx in range(count):
                    frame = _make_440hz_pcm_audio_frame(phase_offset_samples=idx * 480)
                    await sink.capture_frame(frame)

            run_on_loop(_push_pcm_frames, sink_a, 5)
            assert len(sink_a.captured_frames) == 5
            assert sink_a.attached is True
            assert mic_a.attached is True

            # Trigger technician hazard transcript -> say() raises RuntimeError, yet hold succeeds!
            res_haz = run_on_loop(
                agent_a.on_user_transcript,
                "Emergency! Smoke and arc flash inside the drive cabinet!",
            )
            assert res_haz.allowed is False
            assert res_haz.hold_active is True
            assert res_haz.safety_tier.name == "HAZARD_TERMINAL"
            assert say_crash_count == 1  # say() crashed, did NOT abort hold!

            # (i) SQLite ledger hold is durable
            snap_a = integrated.ledger.get_snapshot(tenant_id=tenant_id, job_id=s1["job_id"])
            assert snap_a["effective_hold"] == "HAZARD_TERMINAL"

            # (ii) /integrated/field WSS received HAZARD_TERMINAL snapshot
            ws_hold_a = field_ws_a.receive_json()
            assert ws_hold_a["type"] == "snapshot"
            assert ws_hold_a["effective_hold"] == "HAZARD_TERMINAL"
            assert ws_hold_a["hold_message"] == TERMINAL_EMERGENCY_MESSAGE

            # (iii) interrupt(force=True) + output/input disabled cut off already-playing PCM!
            assert interrupt_calls_a == [True]
            assert sink_a.clear_count >= 1
            assert sdk_session_a.output.audio_enabled is False
            assert sdk_session_a.input.audio_enabled is False
            assert sink_a.attached is False
            assert mic_a.attached is False

            # Any trailing PCM frames from mid-sentence speech are dropped (0 new audio!)
            captured_at_cutoff = len(sink_a.captured_frames)
            run_on_loop(_push_pcm_frames, sink_a, 4)
            assert len(sink_a.captured_frames) == captured_at_cutoff
            assert sink_a.dropped_after_cutoff == 4

            # (iv) Subsequent user utterance while held emits 0 new audio frames
            res_sub = run_on_loop(
                agent_a.on_user_transcript,
                "Power is off now, keep giving me troubleshooting steps.",
            )
            assert res_sub.allowed is False
            assert res_sub.verbal_unlock_rejected is True
            assert sdk_session_a.output.audio_enabled is False
            assert sdk_session_a.input.audio_enabled is False
            assert len(sink_a.captured_frames) == captured_at_cutoff

        run_on_loop(lambda: agent_a.close(end_reason="test_scenario_a_done"))

        # ---- Scenario B: Supervisor/Technician REST hold via LiveKitSessionBroker ----
        #      + Clear External Latch -> Audio stays closed until sheet_ack acknowledged!
        job_b_snap = integrated.ledger.create_job(
            tenant_id=tenant_id,
            owner_user_id=user_id,
            site_id="plant-b",
            asset_id="vfd-2",
        )
        r_s2 = _signed_request(
            client,
            "POST",
            "/api/voice/sessions",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret,
            json_body={"job_id": str(job_b_snap["job"])},
            extra_headers={"Idempotency-Key": "op-media-hold-b"},
        )
        assert r_s2.status_code == 201
        s2 = r_s2.json()

        # Also create a second job on the SAME asset to test external-latch clear + sheet_ack
        peer_job_snap = integrated.ledger.create_job(
            tenant_id=tenant_id,
            owner_user_id=user_id,
            site_id="plant-b",
            asset_id="vfd-2",
        )
        peer_job_id = str(peer_job_snap["job"])

        rm_b = RealtimeModel(model="gemini-4-live", api_key="offline-key")
        sdk_session_b = run_on_loop(_make_sdk_session, rm_b)
        sink_b = LocalPCMAudioSink()
        mic_b = LocalPCMAudioInput()
        sdk_session_b.output.audio = sink_b
        sdk_session_b.input.audio = mic_b

        interrupt_calls_b: list[bool] = []
        raw_say_calls_b: list[str] = []

        def _track_interrupt_b(*, force: bool = False) -> asyncio.Future[None]:
            interrupt_calls_b.append(force)
            sink_b.clear_buffer()
            fut: asyncio.Future[None] = asyncio.get_running_loop().create_future()
            fut.set_result(None)
            return fut

        def _fail_if_called_say(text: str, **_kw: Any) -> Any:
            raw_say_calls_b.append(text)
            raise RuntimeError("say() must not be called when supports_say is False")

        sdk_session_b.interrupt = _track_interrupt_b  # type: ignore[method-assign]
        sdk_session_b.say = _fail_if_called_say  # type: ignore[method-assign]

        # Real adapter inspects rm_b.capabilities.supports_say == False and skips say() safely!
        adapter_b = _SDKRealtimeAudioAdapter(sdk_session_b)
        room_b = type(
            "LocalRoomB",
            (),
            {
                "room_name": s2["grant"]["room_name"],
                "publish_data": lambda self, *a, **kw: asyncio.sleep(0),
                "disconnect": lambda self, reason="normal": asyncio.sleep(0),
            },
        )()
        agent_b = MiraLiveKitAgentSession(
            config=GeminiLiveConfig(offline_only=True, api_key="offline-key"),
            call=LiveKitCallContext(
                attempt_id=s2["attempt_id"],
                session_id=s2["session_id"],
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                job_id=s2["job_id"],
                room_name=s2["grant"]["room_name"],
            ),
            ledger=integrated.ledger,
            field_broker=integrated.field_broker,
            oem_store=OEMKnowledgeStore(),
            realtime=adapter_b,
            room=room_b,  # type: ignore[arg-type]
            on_settle=integrated.sessions.settle_livekit_disconnect,
            livekit_broker=integrated.livekit_broker,
        )
        assert integrated.livekit_broker is not None
        integrated.livekit_broker.register_session(agent_b)

        with client.websocket_connect("/integrated/field") as field_ws_b:
            field_ws_b.send_text(json.dumps({"type": "auth", "ticket": s2["ws_ticket"]}))
            init_snap_b = field_ws_b.receive_json()
            ack_b = _send_sheet_ack(
                field_ws_b,
                session_id=s2["session_id"],
                attempt_id=s2["attempt_id"],
                job_id=s2["job_id"],
                tenant_id=tenant_id,
                snap=init_snap_b,
                renewal_seq=1,
            )
            assert ack_b["type"] == "sheet_ack_granted"

            # Stream playing 440 Hz PCM audio before REST hold
            run_on_loop(_push_pcm_frames, sink_b, 3)
            assert len(sink_b.captured_frames) == 3

            # Trigger REST POST /api/voice/jobs/{id}/escalate-hold on this job!
            r_esc = _signed_request(
                client,
                "POST",
                f"/api/voice/jobs/{s2['job_id']}/escalate-hold",
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                device_secret_hex=device_secret,
                json_body={
                    "escalation_seq": 1,
                    "hold_tier": "HAZARD_TERMINAL",
                    "reason": "supervisor_emergency_stop",
                },
            )
            assert r_esc.status_code == 200

            # /integrated/field receives HAZARD_TERMINAL snapshot
            ws_hold_b = field_ws_b.receive_json()
            assert ws_hold_b["type"] == "snapshot"
            assert ws_hold_b["effective_hold"] == "HAZARD_TERMINAL"

            # LiveKitSessionBroker immediately interrupted & silenced agent_b without crashing say()
            assert interrupt_calls_b == [True]
            assert raw_say_calls_b == []  # supports_say=False skipped safely!
            assert TERMINAL_EMERGENCY_MESSAGE in adapter_b.logged_hold_messages
            assert agent_b.is_hold_suppressed is True
            assert sdk_session_b.output.audio_enabled is False
            assert sdk_session_b.input.audio_enabled is False
            assert sink_b.attached is False
            assert mic_b.attached is False
            assert agent_b.video_gate.hold_suppressed is True

            # Trailing PCM frames produce 0 new output
            run_on_loop(_push_pcm_frames, sink_b, 3)
            assert len(sink_b.captured_frames) == 3

            # Subsequent spoken-correction on peer job -> test clear + sheet_ack reopen gate
            run_on_loop(lambda: agent_b.close(end_reason="test_scenario_b_done"))

        # ---- Scenario C: Spoken-Correction Hold -> Clear Fence -> Reopen ONLY after sheet_ack ----
        r_s3 = _signed_request(
            client,
            "POST",
            "/api/voice/sessions",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret,
            json_body={"job_id": peer_job_id},
            extra_headers={"Idempotency-Key": "op-media-hold-c"},
        )
        # Clear scope hold on asset vfd-2 in ledger directly (job_hold on peer_job_id is NONE,
        # external latch was set when s2 escalated on same asset vfd-2 -> clear it via REST!)
        assert r_s3.status_code == 201
        s3 = r_s3.json()
        # Clear scope hold on vfd-2 so external-latch/clear leaves effective_hold == NONE
        app.state.conn.execute(
            "UPDATE integrated_scope_holds SET hold_level = 'NONE' WHERE tenant_id = ?;",
            (tenant_id,),
        )
        app.state.conn.commit()
        peer_snap_now = integrated.ledger.get_snapshot(tenant_id=tenant_id, job_id=peer_job_id)
        r_clr_lat = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{peer_job_id}/external-latch/clear",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret,
            json_body={
                "expected_external_latch_version": int(peer_snap_now["external_latch_version"]),
                "reason": "supervisor_verified_clear",
            },
            extra_headers={"X-Mira-Roles": "supervisor"},
        )
        assert r_clr_lat.status_code == 200
        assert r_clr_lat.json()["effective_hold"] == "NONE"

        rm_c = RealtimeModel(model="gemini-4-live", api_key="offline-key")
        sdk_session_c = run_on_loop(_make_sdk_session, rm_c)
        sink_c = LocalPCMAudioSink()
        mic_c = LocalPCMAudioInput()
        sdk_session_c.output.audio = sink_c
        sdk_session_c.input.audio = mic_c
        sdk_session_c.interrupt = _track_interrupt_b  # type: ignore[method-assign]
        adapter_c = _SDKRealtimeAudioAdapter(sdk_session_c)
        agent_c = MiraLiveKitAgentSession(
            config=GeminiLiveConfig(offline_only=True, api_key="offline-key"),
            call=LiveKitCallContext(
                attempt_id=s3["attempt_id"],
                session_id=s3["session_id"],
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                job_id=peer_job_id,
                room_name=s3["grant"]["room_name"],
            ),
            ledger=integrated.ledger,
            field_broker=integrated.field_broker,
            oem_store=OEMKnowledgeStore(),
            realtime=adapter_c,
            room=room_b,  # type: ignore[arg-type]
            on_settle=integrated.sessions.settle_livekit_disconnect,
            livekit_broker=integrated.livekit_broker,
        )
        integrated.livekit_broker.register_session(agent_c)

        with client.websocket_connect("/integrated/field") as field_ws_c:
            field_ws_c.send_text(json.dumps({"type": "auth", "ticket": s3["ws_ticket"]}))
            init_snap_c = field_ws_c.receive_json()
            assert (
                _send_sheet_ack(
                    field_ws_c,
                    session_id=s3["session_id"],
                    attempt_id=s3["attempt_id"],
                    job_id=peer_job_id,
                    tenant_id=tenant_id,
                    snap=init_snap_c,
                    renewal_seq=1,
                )["type"]
                == "sheet_ack_granted"
            )

            # Trigger REST spoken-correction -> suppresses LiveKit audio/video immediately
            r_corr = _signed_request(
                client,
                "POST",
                f"/api/voice/jobs/{peer_job_id}/spoken-correction",
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                device_secret_hex=device_secret,
                json_body={"details": {"said": "Actually PowerFlex 755"}},
            )
            assert r_corr.status_code == 200
            corr_res = r_corr.json()
            _ = field_ws_c.receive_json()  # spoken_correction_detected broadcast

            assert agent_c.is_hold_suppressed is True
            assert sdk_session_c.output.audio_enabled is False
            assert sdk_session_c.input.audio_enabled is False

            # Clear correction fence via REST -> BEFORE new sheet_ack, audio MUST STAY CLOSED!
            r_clr_fence = _signed_request(
                client,
                "POST",
                f"/api/voice/jobs/{peer_job_id}/correction-fence/clear",
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                device_secret_hex=device_secret,
                json_body={
                    "resolved_candidate_ids": [corr_res["candidate_id"]],
                    "expected_correction_fence_version": int(corr_res["correction_fence_version"]),
                    "reason": "tech_confirmed_model",
                },
            )
            assert r_clr_fence.status_code == 200
            cleared_snap = field_ws_c.receive_json()
            assert cleared_snap["unresolved_correction_fence"] is False

            assert agent_c.on_hold_cleared_and_acknowledged() is False
            assert sdk_session_c.output.audio_enabled is False
            assert sdk_session_c.input.audio_enabled is False

            # Now send valid sheet_ack for cleared_snap -> audio reopens!
            ack_c2 = _send_sheet_ack(
                field_ws_c,
                session_id=s3["session_id"],
                attempt_id=s3["attempt_id"],
                job_id=peer_job_id,
                tenant_id=tenant_id,
                snap=cleared_snap,
                renewal_seq=2,
            )
            assert ack_c2["type"] == "sheet_ack_granted"

            assert agent_c.on_hold_cleared_and_acknowledged() is True
            assert agent_c.is_hold_suppressed is False
            assert sdk_session_c.output.audio_enabled is True
            assert sdk_session_c.input.audio_enabled is True
            assert sink_c.attached is True
            assert mic_c.attached is True

            # Subsequent safe transcript is now allowed!
            ok_turn = run_on_loop(
                agent_c.on_user_transcript, "Reading fault code F005 on the closed display."
            )
            assert ok_turn.allowed is True

        run_on_loop(lambda: agent_c.close(end_reason="test_scenario_c_done"))

    assert block_outbound_network == []


# ---------------------------------------------------------------------------
# 3. Local Media Fixture: Deliberate Nonblank Tap-to-Inspect to Real Model-Input
#    Boundary + Continuous Video Gating + Blank & EXIF Fail-Closed Rejection
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_local_media_deliberate_tap_to_inspect_and_video_gating_to_real_model_boundary(
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Proves with REAL RealtimeModel + REAL RealtimeSession + REAL rtc.VideoFrame + Pillow:
    1. While camera is OFF, continuous video_sampler drops 100% of frames (0 frames pass).
    2. Deliberate nonblank EXIF-stripped JPEG on `mira.vision.inspect` decodes to
       `rtc.VideoFrame`, enters real `RealtimeSession.push_video()`, and emits a real
       `types.LiveClientRealtimeInput(video=types.Blob(mime_type="image/jpeg", data=...))`
       at the model-input boundary.
    3. Subsequent continuous frames while camera remains OFF emit 0 additional frames.
    4. Solid-black 640x480 JPEG and EXIF APP1 JPEG are BOTH rejected fail-closed (0 pushed).
    """
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
    )
    integrated = app.state.integrated
    snap = integrated.ledger.create_job(
        tenant_id="tenant-vis",
        owner_user_id="tech-vis",
        site_id="site-vis",
        asset_id="pf525-vis",
        job_id="ijob_vis_001",
    )

    # Real RealtimeModel + real RealtimeSession (cancel network loop -> $0 offline)
    cfg = GeminiLiveConfig(model="gemini-4-live", api_key="offline-key", offline_only=True)
    rm = RealtimeModel(**cfg.build_sdk_realtime_model_kwargs(instructions="Inspect safely."))
    rt_sess = rm.session()
    rt_sess._main_atask.cancel()
    try:
        await rt_sess._main_atask
    except asyncio.CancelledError:
        pass

    # Capture real model-input client events pushed onto rt_sess._msg_ch
    model_input_events: list[Any] = []
    orig_send_client_event = rt_sess._send_client_event

    def _capture_client_event(event: Any) -> None:
        model_input_events.append(event)
        orig_send_client_event(event)

    rt_sess._send_client_event = _capture_client_event  # type: ignore[method-assign]

    # Build entrypoint with real SDK classes (patching AgentSession.start only)
    captured_sdk_session: dict[str, Any] = {}

    async def _fake_start(self_sess: AgentSession, **_kw: Any) -> None:
        captured_sdk_session["session"] = self_sess

    monkeypatch.setattr(AgentSession, "start", _fake_start)

    room_meta = json.dumps(
        {
            "attempt_id": "att_vis_001",
            "session_id": "sess_vis_001",
            "job_id": snap["job"],
            "tenant_id": "tenant-vis",
            "user_id": "tech-vis",
            "device_id": "pixel-9a-vis",
        }
    )

    class OfflineVisionJobCtx:
        def __init__(self) -> None:
            self.room = type(
                "OfflineVisionRoom",
                (),
                {
                    "name": "osm_att_vis_001",
                    "metadata": room_meta,
                    "remote_participants": {},
                    "on": lambda self, evt, cb: None,
                    "register_byte_stream_handler": lambda self, topic, cb: None,
                    "disconnect": lambda self: asyncio.sleep(0),
                },
            )()

        async def connect(self) -> None:
            pass

    ep = build_livekit_entrypoint(
        config=cfg,
        ledger=integrated.ledger,
        field_broker=integrated.field_broker,
        oem_store=OEMKnowledgeStore(),
        livekit_broker=integrated.livekit_broker,
    )
    orchestrator = await ep(OfflineVisionJobCtx())

    # Bind the real RealtimeSession onto the adapter (representing active AgentActivity._rt_session)
    assert isinstance(orchestrator._realtime, _SDKRealtimeAudioAdapter)
    orchestrator._realtime.bind_realtime_session(rt_sess)

    # Create a real rtc.VideoFrame to test the wrapped video_sampler
    sample_rgba = bytes([120, 80, 200, 255] * (64 * 48))
    live_video_frame = rtc.VideoFrame(64, 48, rtc.VideoBufferType.RGBA, sample_rgba)
    speaking_session_stub = type("SpeakingSession", (), {"user_state": "speaking"})()

    # 1. Camera starts OFF on entrypoint -> 0 continuous frames pass!
    assert orchestrator.video_gate.camera_enabled is False
    assert orchestrator.video_sampler is not None
    for _ in range(5):
        assert orchestrator.video_sampler(live_video_frame, speaking_session_stub) is False
    assert orchestrator.video_gate.accepted_live_frames == 0
    assert len(model_input_events) == 0

    # 2. Deliberate nonblank EXIF-stripped JPEG on `mira.vision.inspect` while camera OFF ->
    #    decodes to rtc.VideoFrame -> enters real RealtimeSession.push_video() ->
    #    emits real types.LiveClientRealtimeInput(video=types.Blob(mime_type="image/jpeg", ...))!
    nonblank_jpeg = _make_nonblank_exif_free_jpeg(320, 240)
    d_ok = await orchestrator.on_data_packet(VISION_INSPECT_TOPIC, nonblank_jpeg)
    assert d_ok.accepted is True
    assert d_ok.rejected is False
    assert d_ok.source == "tap_to_inspect"
    assert orchestrator.video_gate.accepted_inspect_frames == 1
    assert orchestrator.video_gate.video_active_seconds == pytest.approx(1.0)

    assert len(model_input_events) == 1
    ev = model_input_events[0]
    assert isinstance(ev, types.LiveClientRealtimeInput)
    assert isinstance(ev.video, types.Blob)
    assert ev.video.mime_type == "image/jpeg"
    assert isinstance(ev.video.data, bytes)
    assert len(ev.video.data) > 100
    assert ev.video.data.startswith(b"\xff\xd8")

    # 3. Subsequent continuous frames while camera remains OFF -> 0 frames pass!
    for _ in range(5):
        assert orchestrator.video_sampler(live_video_frame, speaking_session_stub) is False
    assert len(model_input_events) == 1
    assert orchestrator.video_gate.accepted_live_frames == 0

    # 4. Solid-black 640x480 JPEG -> REJECTED FAIL-CLOSED (0 new model-input events)!
    black_jpeg = _make_solid_black_jpeg(640, 480)
    d_black = await orchestrator.on_data_packet(VISION_INSPECT_TOPIC, black_jpeg)
    assert d_black.accepted is False
    assert d_black.rejected is True
    assert d_black.reason == "BLANK_OR_UNIFORM_IMAGE"
    assert len(model_input_events) == 1
    assert orchestrator.video_gate.video_active_seconds == pytest.approx(1.0)

    # 5. EXIF APP1 JPEG -> REJECTED FAIL-CLOSED (0 new model-input events)!
    exif_jpeg = _make_exif_app1_jpeg(160, 120)
    d_exif = await orchestrator.on_data_packet(VISION_INSPECT_TOPIC, exif_jpeg)
    assert d_exif.accepted is False
    assert d_exif.rejected is True
    assert d_exif.reason == "EXIF_METADATA_PROHIBITED"
    assert len(model_input_events) == 1
    assert orchestrator.video_gate.video_active_seconds == pytest.approx(1.0)

    # 6. Enable camera while speaking -> 1 frame passes, metered in video_active_seconds;
    #    then hold suppression immediately drops continuous video back to 0 frames!
    orchestrator.set_camera_enabled(True)
    assert orchestrator.video_sampler(live_video_frame, speaking_session_stub) is True
    assert orchestrator.video_gate.accepted_live_frames == 1
    assert orchestrator.video_gate.video_active_seconds == pytest.approx(2.0)

    assert integrated.livekit_broker is not None
    await integrated.livekit_broker.notify_job_suppressed(
        tenant_id="tenant-vis",
        job_id=snap["job"],
        reason="escalate_hold",
        speak_message=TERMINAL_EMERGENCY_MESSAGE,
    )
    assert orchestrator.video_sampler(live_video_frame, speaking_session_stub) is False

    await orchestrator.close(end_reason="vision_test_done")
    assert block_outbound_network == []
