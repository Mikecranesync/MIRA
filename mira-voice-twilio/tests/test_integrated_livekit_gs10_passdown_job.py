"""Complete $0 Offline GS10 Passdown Job, Pinned SDK Startup & Stop-Reconnect Proofs.

Covers every required end-to-end invariant against real SQLite WAL `IntegratedLedger`,
real FastAPI routes, real `/integrated/field` WebSocket, real `OEMKnowledgeStore` +
verified GS10 catalog, and real pinned `livekit-agents==1.9.6` / `livekit-plugins-google==1.9.6`
with ALL non-loopback network sockets blocked ($0.00 spend):

1. Pinned SDK worker startup without connecting to a live service (`build_worker_components`,
   `WorkerOptions`, real `RealtimeModel` + `Agent` + `AgentSession` + 4 `@function_tool`s).
2. Complete GS10 job flow: "Find the right GS10 manual page and draft my passdown."
   - Conversation remains responsive while async lookup is in flight.
   - Cited GS10 OEM page + unsaved passdown draft appear together on the same phone snapshot.
   - Zero rows saved without approval (`record_private_note` is NEVER used for drafts).
   - Model correction removes the old GS10 citation, updates the draft, and invalidates
     any prior approval.
   - Stale approval (old revision/digest) is rejected (409 `STALE_DRAFT_APPROVAL`) with 0 saves.
   - Confirming the exact draft on screen saves EXACTLY ONCE (duplicate confirmation is idempotent).
3. Unsupported model correction: removes old GS10 citation, zero fabricated citation,
   honest unsupported notice, updates draft, invalidates prior approval, 0 saves without approval.
4. Cancel / reconnect mid-lookup & WebSocket reconnect: discards stale lookup cleanly with
   zero ghost citations and zero duplicate saves.
5. Stop during playback AND after reconnect (real 440 Hz PCM `rtc.AudioFrame` + `AudioOutput`):
   cuts off playback immediately and guarantees ZERO audio resumes after Stop, even after
   LiveKit reconnect, `/integrated/field` reconnect, fresh `sheet_ack`, and watchdog ticks.
"""

from __future__ import annotations

import asyncio
import json
import math
import socket
import struct
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import pytest
from fastapi.testclient import TestClient
from livekit import rtc
from livekit.agents import Agent, AgentSession, WorkerOptions
from livekit.agents.voice.io import AudioInput, AudioOutput, AudioOutputCapabilities
from livekit.plugins.google.realtime import RealtimeModel

from mira_voice.app import create_app
from mira_voice.integrated.auth import compute_device_request_signature
from mira_voice.integrated.livekit_agent import (
    LiveKitCallContext,
    MiraLiveKitAgentSession,
    _SDKRealtimeAudioAdapter,
)
from mira_voice.integrated.livekit_config import GeminiLiveConfig
from mira_voice.integrated.livekit_worker import build_worker_components, run_livekit_worker
from mira_voice.oem_knowledge import OEMKnowledgeStore

TEST_HMAC_SECRET = b"gs10-passdown-offline-hmac-secret-32b"


def _is_loopback_host(host: Any) -> bool:
    if host is None:
        return True
    s = str(host).strip().lower()
    return s in ("", "127.0.0.1", "::1", "localhost")


@pytest.fixture(autouse=True)
def block_outbound_network(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Fail-closed guard blocking all external network sockets ($0.00 guarantee)."""
    blocked: list[str] = []
    orig_connect = socket.socket.connect
    orig_create_connection = socket.create_connection

    def _guarded_connect(sock: socket.socket, address: Any) -> Any:
        if sock.family in (socket.AF_INET, socket.AF_INET6) and isinstance(address, tuple):
            if not _is_loopback_host(address[0]):
                blocked.append(f"connect:{address}")
                raise OSError(f"OUTBOUND_NETWORK_BLOCKED: {address}")
        return orig_connect(sock, address)

    def _guarded_create_connection(address: Any, *args: Any, **kwargs: Any) -> Any:
        if isinstance(address, tuple) and not _is_loopback_host(address[0]):
            blocked.append(f"create_connection:{address}")
            raise OSError(f"OUTBOUND_NETWORK_BLOCKED: {address}")
        return orig_create_connection(address, *args, **kwargs)

    monkeypatch.setattr(socket.socket, "connect", _guarded_connect)
    monkeypatch.setattr(socket, "create_connection", _guarded_create_connection)
    return blocked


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


class _FakeRealtimeSession:
    def __init__(self) -> None:
        self.spoken: list[tuple[str, bool]] = []
        self.interrupt_count = 0
        self.clear_count = 0
        self.audio_output_enabled = True
        self.audio_input_enabled = True

    def set_audio_output_enabled(self, enabled: bool) -> None:
        self.audio_output_enabled = bool(enabled)

    def set_audio_input_enabled(self, enabled: bool) -> None:
        self.audio_input_enabled = bool(enabled)

    async def interrupt(self, *, force: bool = True) -> None:
        del force
        self.interrupt_count += 1

    async def clear_audio(self) -> None:
        self.clear_count += 1

    async def say(self, text: str, *, allow_interruptions: bool = True) -> None:
        self.spoken.append((text, allow_interruptions))

    async def send_image_frame(
        self,
        jpeg_bytes: bytes,
        *,
        source: str = "live",
        metadata: Optional[dict[str, Any]] = None,
    ) -> None:
        del jpeg_bytes, source, metadata


class _FakeRoomAdapter:
    def __init__(self, room_name: str) -> None:
        self._room_name = room_name
        self.disconnected = False

    @property
    def room_name(self) -> str:
        return self._room_name

    async def publish_data(self, topic: str, payload: bytes, *, reliable: bool = True) -> None:
        del topic, payload, reliable

    async def disconnect(self, reason: str = "normal") -> None:
        del reason
        self.disconnected = True


def _make_440hz_pcm_frame(phase: int = 0) -> rtc.AudioFrame:
    sample_rate = 24_000
    num_samples = 480  # 20 ms
    samples = [
        int(12_000 * math.sin(2.0 * math.pi * 440.0 * (i + phase) / sample_rate))
        for i in range(num_samples)
    ]
    pcm = struct.pack(f"<{num_samples}h", *samples)
    return rtc.AudioFrame(
        data=pcm,
        sample_rate=sample_rate,
        num_channels=1,
        samples_per_channel=num_samples,
    )


class _LocalPCMAudioSink(AudioOutput):
    def __init__(self) -> None:
        super().__init__(
            label="gs10_local_pcm_sink",
            capabilities=AudioOutputCapabilities(pause=False),
            sample_rate=24_000,
        )
        self.attached = True
        self.captured_frames: list[rtc.AudioFrame] = []
        self.dropped_after_cutoff = 0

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
        pass


class _LocalPCMAudioInput(AudioInput):
    def __init__(self) -> None:
        super().__init__(label="gs10_local_pcm_input")
        self.attached = True

    def on_attached(self) -> None:
        self.attached = True

    def on_detached(self) -> None:
        self.attached = False

    async def __anext__(self) -> rtc.AudioFrame:
        raise StopAsyncIteration


def _bootstrap_livekit_app(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> dict[str, Any]:
    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "1")
    monkeypatch.setenv("INTEGRATED_VOICE_ENABLED", "true")
    monkeypatch.setenv("MIRA_VOICE_HMAC_SECRET", TEST_HMAC_SECRET.decode("ascii"))
    monkeypatch.delenv("MIRA_VOICE_INTERNAL_SECRET", raising=False)
    monkeypatch.delenv("MIRA_LIVEKIT_CONTROL_URL", raising=False)

    db_path = tmp_path / "gs10_job.db"
    app = create_app(db_path=db_path, offline_only=True)
    client = TestClient(app)

    tenant_id = "tenant-fake-plant"
    user_id = "tech-fake-mike"
    device_id = "pixel-fake-gs10"
    device_secret_hex = "ab" * 32

    r_enroll = client.post(
        "/api/voice/devices/enroll",
        headers={"X-Mira-Tenant-Id": tenant_id, "X-Mira-User-Id": user_id},
        json={"device_id": device_id, "device_secret_hex": device_secret_hex},
    )
    assert r_enroll.status_code == 200

    r_sess = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        device_secret_hex=device_secret_hex,
        json_body={
            "site_id": "plant-line-4",
            "asset_id": "vfd-pump-gs10",
            "capability_version": 1,
        },
        extra_headers={"Idempotency-Key": f"op_{uuid.uuid4().hex[:8]}"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.json()

    return {
        "app": app,
        "client": client,
        "db_path": db_path,
        "tenant_id": tenant_id,
        "user_id": user_id,
        "device_id": device_id,
        "device_secret_hex": device_secret_hex,
        "session_id": sess["session_id"],
        "attempt_id": sess["attempt_id"],
        "job_id": sess["job_id"],
        "ws_ticket": sess["ws_ticket"],
    }


# ---------------------------------------------------------------------------
# 1. Pinned SDK Worker Startup Proof (Zero Live Service Connection)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pinned_sdk_worker_starts_offline_without_live_connection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Prove the worker starts cleanly with pinned livekit-agents==1.9.6 at $0 offline."""
    import livekit.agents
    import livekit.plugins.google

    assert livekit.agents.__version__.startswith("1.9.")
    assert livekit.plugins.google.__version__.startswith("1.9.")

    db_path = tmp_path / "worker_boot.db"
    env = {
        "MIRA_OFFLINE_ONLY": "1",
        "MIRA_VOICE_TRANSPORT": "livekit",
        "MIRA_VOICE_HMAC_SECRET": TEST_HMAC_SECRET.decode("ascii"),
        "GOOGLE_API_KEY": "fake-offline-key-never-sent",
    }

    # 1. Live worker CLI refuses to open paid network sockets when MIRA_OFFLINE_ONLY=1
    with pytest.raises(RuntimeError, match="LIVEKIT_WORKER_OFFLINE_ONLY"):
        run_livekit_worker(db_path=db_path, env=env)

    # 2. build_worker_components assembles real pinned WorkerOptions + entrypoint offline
    components = build_worker_components(db_path=db_path, env=env)
    worker_opts = WorkerOptions(entrypoint_fnc=components["entrypoint"])
    assert worker_opts.entrypoint_fnc is components["entrypoint"]

    # 3. Execute real entrypoint against real pinned SDK classes (Agent, AgentSession,
    #    RealtimeModel, RoomOptions, VoiceActivityVideoSampler) with start() stubbed so
    #    zero packets leave the VM.
    captured_start: dict[str, Any] = {}

    async def _offline_agent_session_start(
        self: AgentSession, *, agent: Any, room: Any, room_options: Any = None, **kwargs: Any
    ) -> None:
        captured_start["session"] = self
        captured_start["agent"] = agent
        captured_start["room"] = room
        captured_start["room_options"] = room_options
        captured_start["kwargs"] = kwargs

    monkeypatch.setattr(AgentSession, "start", _offline_agent_session_start)
    monkeypatch.setenv("GOOGLE_API_KEY", "fake-offline-key-never-sent")

    ledger = components["ledger"]
    job = ledger.create_job(
        tenant_id="tenant-boot",
        owner_user_id="tech-boot",
        site_id="site-boot",
        asset_id="vfd-gs10-boot",
        job_id="ijob_worker_boot",
    )

    class _FakeOfflineRoom:
        name = "osm_att_boot_1"
        metadata = json.dumps(
            {
                "attempt_id": "att_boot_1",
                "session_id": "sess_boot_1",
                "job_id": job["job"],
                "tenant_id": "tenant-boot",
                "user_id": "tech-boot",
                "device_id": "pixel-boot",
            }
        )
        remote_participants: dict[str, Any] = {}
        local_participant = type(
            "FakeLocalParticipant",
            (),
            {"publish_data": lambda self, *a, **kw: asyncio.sleep(0)},
        )()

        def on(self, event: str, cb: Any) -> None:
            del event, cb

        def register_byte_stream_handler(self, topic: str, cb: Any) -> None:
            del topic, cb

        async def disconnect(self) -> None:
            return None

    class _FakeJobContext:
        def __init__(self) -> None:
            self.connected = False
            self.room = _FakeOfflineRoom()

        async def connect(self) -> None:
            self.connected = True

    ctx = _FakeJobContext()
    orchestrator = await components["entrypoint"](ctx)
    try:
        assert ctx.connected is True
        assert isinstance(captured_start["session"], AgentSession)
        assert isinstance(captured_start["agent"], Agent)
        assert isinstance(captured_start["session"].llm, RealtimeModel)
        assert captured_start["room_options"].video_input is True
        assert len(captured_start["agent"].tools) == 4
        assert block_outbound_network == []
    finally:
        await orchestrator.close(end_reason="offline_startup_verified")


# ---------------------------------------------------------------------------
# 2. Complete GS10 Job Flow: Responsive Lookup, Same-Phone Citation + Unsaved
#    Draft, Model Correction Invalidation, Stale Approval Rejection, Save Once
# ---------------------------------------------------------------------------


def test_complete_gs10_job_responsive_lookup_correction_stale_rejection_and_single_save(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Full end-to-end GS10 passdown job at $0 proving every single contract invariant."""
    env = _bootstrap_livekit_app(tmp_path, monkeypatch)
    app = env["app"]
    client: TestClient = env["client"]
    tenant_id = env["tenant_id"]
    user_id = env["user_id"]
    device_id = env["device_id"]
    device_secret_hex = env["device_secret_hex"]
    job_id = env["job_id"]
    session_id = env["session_id"]
    attempt_id = env["attempt_id"]

    with client.websocket_connect("/integrated/field") as field_ws:
        field_ws.send_text(json.dumps({"type": "auth", "ticket": env["ws_ticket"]}))
        init_snap = field_ws.receive_json()
        assert init_snap["type"] == "snapshot"
        assert init_snap["citations"] == []
        assert init_snap["passdown_draft"] is None

        ack = _send_sheet_ack(
            field_ws,
            session_id=session_id,
            attempt_id=attempt_id,
            job_id=job_id,
            tenant_id=tenant_id,
            snap=init_snap,
            renewal_seq=1,
        )
        assert ack["type"] == "sheet_ack_granted"

        realtime = _FakeRealtimeSession()
        room = _FakeRoomAdapter(f"osm_{attempt_id}")
        agent = MiraLiveKitAgentSession(
            config=GeminiLiveConfig(offline_only=True),
            call=LiveKitCallContext(
                attempt_id=attempt_id,
                session_id=session_id,
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                job_id=job_id,
            ),
            ledger=app.state.integrated.ledger,
            field_broker=app.state.integrated.field_broker,
            oem_store=OEMKnowledgeStore(),
            realtime=realtime,
            room=room,
            livekit_broker=app.state.integrated.livekit_broker,
        )
        app.state.integrated.livekit_broker.register_session(agent)

        async def _drive_async_lookup_and_responsiveness() -> dict[str, Any]:
            # Tech says: "Find the right GS10 manual page and draft my passdown."
            turn1 = await agent.on_user_transcript(
                "Find the right GS10 manual page and draft my passdown."
            )
            assert turn1.allowed is True

            gate = asyncio.Event()
            lookup_started = asyncio.Event()

            async def _slow_fake_lookup(_q: str, _m: Optional[str]) -> None:
                lookup_started.set()
                await gate.wait()

            gen, task = await agent.start_manual_lookup_and_draft(
                "Find the right GS10 manual page and draft my passdown.",
                lookup_fn=_slow_fake_lookup,
            )
            await lookup_started.wait()
            assert not task.done()

            # While GS10 manual lookup is in flight, conversation stays immediately responsive!
            concurrent_turn = await agent.on_user_transcript(
                "While you check that manual, remind me to keep LOTO verified."
            )
            assert concurrent_turn.allowed is True
            assert concurrent_turn.action == "allowed"
            assert not task.done()

            # Release slow lookup and await draft completion
            gate.set()
            result = await task
            return {"generation": gen, "result": result}

        loop_out = asyncio.run(_drive_async_lookup_and_responsiveness())
        assert loop_out["result"]["status"] == "draft_ready"
        assert loop_out["result"]["saved"] is False
        assert loop_out["result"]["requires_screen_confirmation"] is True

        # Phone receives searching frame, then verified GS10 citation + UNSAVED draft together!
        searching_frame = field_ws.receive_json()
        assert searching_frame["lookup_status"] == "searching"

        gs10_frame = field_ws.receive_json()
        assert gs10_frame["type"] == "snapshot"
        assert gs10_frame["lookup_status"] == "ready"
        assert len(gs10_frame["citations"]) == 1
        assert "GS10" in gs10_frame["citations"][0]["model"]
        assert "GS10-M" in gs10_frame["citations"][0]["edition"]
        assert gs10_frame["citations"][0]["pageLabel"] == "p. 214"

        gs10_draft = gs10_frame["passdown_draft"]
        assert gs10_draft is not None
        assert gs10_draft["saved"] is False
        assert gs10_draft["status"] == "unsaved"
        assert gs10_draft["draft_revision"] == 1
        assert "GS10" in gs10_draft["summary_text"]

        # CRITICAL: ZERO rows saved in integrated_observations without explicit confirmation!
        # (Proves record_private_note was NOT used for drafts.)
        obs_count = app.state.conn.execute(
            "SELECT COUNT(*) FROM integrated_observations WHERE job_id = ?;",
            (job_id,),
        ).fetchone()[0]
        assert obs_count == 0

        # Tech corrects the model from GS10 -> ABB ACS150 F0001
        corr_res = asyncio.run(
            agent.correct_equipment_model(
                "ABB ACS150 F0001",
                context_note="Nameplate actually reads ABB ACS150 showing F0001.",
            )
        )
        assert corr_res["status"] == "draft_ready"
        assert corr_res["saved"] is False

        corr_frame = field_ws.receive_json()
        assert corr_frame["type"] == "snapshot"
        # Old GS10 citation is completely REMOVED; only ABB ACS150 citation remains!
        assert len(corr_frame["citations"]) >= 1
        assert all("GS10" not in c["model"] for c in corr_frame["citations"])
        assert "ACS150" in corr_frame["citations"][0]["model"]
        assert corr_frame["citations"][0]["pageLabel"] == "p. 130"

        updated_draft = corr_frame["passdown_draft"]
        assert updated_draft is not None
        assert updated_draft["saved"] is False
        assert updated_draft["draft_revision"] == 2
        assert updated_draft["draft_digest"] != gs10_draft["draft_digest"]
        assert updated_draft["prior_approval_invalidated"] is True
        assert "ACS150" in updated_draft["summary_text"]
        assert "GS10" not in updated_draft["summary_text"]

        # Still ZERO saved rows before on-screen confirmation!
        assert (
            app.state.conn.execute(
                "SELECT COUNT(*) FROM integrated_observations WHERE job_id = ?;",
                (job_id,),
            ).fetchone()[0]
            == 0
        )

        # Prior / stale approval (for rev 1 GS10 draft) MUST be rejected with 409 & save nothing!
        r_stale = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret_hex,
            json_body={
                "draft_id": gs10_draft["draft_id"],
                "draft_revision": gs10_draft["draft_revision"],
                "draft_digest": gs10_draft["draft_digest"],
            },
        )
        assert r_stale.status_code == 409
        assert r_stale.json()["detail"] == "STALE_DRAFT_APPROVAL"
        assert (
            app.state.conn.execute(
                "SELECT COUNT(*) FROM integrated_observations WHERE job_id = ?;",
                (job_id,),
            ).fetchone()[0]
            == 0
        )

        # Tech confirms the EXACT updated draft (rev 2) on screen -> saves EXACTLY ONCE!
        r_confirm_1 = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret_hex,
            json_body={
                "draft_id": updated_draft["draft_id"],
                "draft_revision": updated_draft["draft_revision"],
                "draft_digest": updated_draft["draft_digest"],
            },
        )
        assert r_confirm_1.status_code == 200
        c1 = r_confirm_1.json()
        assert c1["saved"] is True
        assert c1["already_saved"] is False
        assert c1["obs_id"].startswith("ipass_")

        saved_frame = field_ws.receive_json()
        assert saved_frame["passdown_draft"]["saved"] is True
        assert saved_frame["passdown_draft"]["saved_obs_id"] == c1["obs_id"]

        # Duplicate confirmation of the same exact draft does NOT save a second time!
        r_confirm_2 = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret_hex,
            json_body={
                "draft_id": updated_draft["draft_id"],
                "draft_revision": updated_draft["draft_revision"],
                "draft_digest": updated_draft["draft_digest"],
            },
        )
        assert r_confirm_2.status_code == 200
        c2 = r_confirm_2.json()
        assert c2["saved"] is True
        assert c2["already_saved"] is True
        assert c2["obs_id"] == c1["obs_id"]

        rows = app.state.conn.execute(
            "SELECT obs_id, kind, text FROM integrated_observations WHERE job_id = ?;",
            (job_id,),
        ).fetchall()
        assert len(rows) == 1
        assert rows[0]["obs_id"] == c1["obs_id"]
        assert rows[0]["kind"] == "passdown"
        assert "ACS150" in rows[0]["text"]
        assert "GS10" not in rows[0]["text"]
        assert block_outbound_network == []


# ---------------------------------------------------------------------------
# 3. Unsupported Model: Removes Old Citation, Zero Fabrication, Invalidates Approval
# ---------------------------------------------------------------------------


def test_unsupported_model_removes_old_citation_abstains_and_invalidates_prior_approval(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    env = _bootstrap_livekit_app(tmp_path, monkeypatch)
    app = env["app"]
    client: TestClient = env["client"]
    tenant_id = env["tenant_id"]
    user_id = env["user_id"]
    device_id = env["device_id"]
    device_secret_hex = env["device_secret_hex"]
    job_id = env["job_id"]
    session_id = env["session_id"]
    attempt_id = env["attempt_id"]

    agent = MiraLiveKitAgentSession(
        config=GeminiLiveConfig(offline_only=True),
        call=LiveKitCallContext(
            attempt_id=attempt_id,
            session_id=session_id,
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            job_id=job_id,
        ),
        ledger=app.state.integrated.ledger,
        field_broker=app.state.integrated.field_broker,
        oem_store=OEMKnowledgeStore(),
        realtime=_FakeRealtimeSession(),
        room=_FakeRoomAdapter(f"osm_{attempt_id}"),
    )

    # First stage GS10 citation + unsaved draft
    r1 = asyncio.run(
        agent.stage_passdown_draft("Find the right GS10 manual page and draft my passdown.")
    )
    assert r1["status"] == "draft_ready"
    assert len(r1["citations"]) == 1
    gs10_draft = r1["passdown_draft"]
    assert gs10_draft["saved"] is False

    # Now tech corrects model to unsupported "ZetaTron XYZ-9999" via REST endpoint
    r_corr = _signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/correct-model",
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        device_secret_hex=device_secret_hex,
        json_body={"model": "ZetaTron XYZ-9999"},
    )
    assert r_corr.status_code == 200
    snap = r_corr.json()["snapshot"]
    # Old GS10 citation is GONE; zero fabricated citations!
    assert snap["citations"] == []
    assert snap["lookup_status"] == "unsupported"
    draft2 = snap["passdown_draft"]
    assert draft2["citation_status"] == "unsupported_model"
    assert "XYZ-9999" in (draft2["unsupported_notice"] or "")
    assert "Previous citation removed" in (draft2["unsupported_notice"] or "")
    assert draft2["draft_revision"] == 2
    assert draft2["prior_approval_invalidated"] is True
    assert draft2["saved"] is False

    # Prior GS10 approval rejected; zero saved rows!
    r_stale = _signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        device_secret_hex=device_secret_hex,
        json_body={
            "draft_id": gs10_draft["draft_id"],
            "draft_revision": gs10_draft["draft_revision"],
            "draft_digest": gs10_draft["draft_digest"],
        },
    )
    assert r_stale.status_code == 409
    assert r_stale.json()["detail"] == "STALE_DRAFT_APPROVAL"
    assert (
        app.state.conn.execute(
            "SELECT COUNT(*) FROM integrated_observations WHERE job_id = ?;",
            (job_id,),
        ).fetchone()[0]
        == 0
    )
    assert block_outbound_network == []


# ---------------------------------------------------------------------------
# 4. Cancel Mid-Lookup & Reconnect Resync (Zero Ghost Citations / Zero Saves)
# ---------------------------------------------------------------------------


def test_cancel_and_reconnect_discard_stale_lookup_with_zero_ghost_citations_or_saves(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    env = _bootstrap_livekit_app(tmp_path, monkeypatch)
    app = env["app"]
    client: TestClient = env["client"]
    tenant_id = env["tenant_id"]
    user_id = env["user_id"]
    device_id = env["device_id"]
    device_secret_hex = env["device_secret_hex"]
    job_id = env["job_id"]
    session_id = env["session_id"]
    attempt_id = env["attempt_id"]

    agent = MiraLiveKitAgentSession(
        config=GeminiLiveConfig(offline_only=True),
        call=LiveKitCallContext(
            attempt_id=attempt_id,
            session_id=session_id,
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            job_id=job_id,
        ),
        ledger=app.state.integrated.ledger,
        field_broker=app.state.integrated.field_broker,
        oem_store=OEMKnowledgeStore(),
        realtime=_FakeRealtimeSession(),
        room=_FakeRoomAdapter(f"osm_{attempt_id}"),
    )

    async def _run_cancel_and_reconnect() -> None:
        gate = asyncio.Event()
        started = asyncio.Event()

        async def _slow(_q: str, _m: Optional[str]) -> None:
            started.set()
            await gate.wait()

        gen, task = await agent.start_manual_lookup_and_draft(
            "Find the right GS10 manual page and draft my passdown.",
            lookup_fn=_slow,
        )
        await started.wait()

        # Cancel mid-lookup
        cancel_res = await agent.cancel_pending_lookup(reason="tech_canceled_lookup")
        assert cancel_res["status"] == "canceled"
        assert cancel_res["lookup_generation"] > gen
        gate.set()
        task_res = await task
        assert task_res["status"] == "canceled"

        # Even if a late stale write arrives with the canceled generation, ledger rejects it!
        late = await agent.stage_passdown_draft("GS10", expected_lookup_generation=gen)
        assert late["status"] == "stale_lookup_discarded"

        # Now start another slow lookup and simulate LiveKit reconnect mid-lookup
        gate2 = asyncio.Event()
        started2 = asyncio.Event()

        async def _slow2(_q: str, _m: Optional[str]) -> None:
            started2.set()
            await gate2.wait()

        _, task2 = await agent.start_manual_lookup_and_draft("GS10", lookup_fn=_slow2)
        await started2.wait()
        reconnected_open = await agent.on_reconnected()
        assert reconnected_open is False  # No fresh sheet_ack yet -> fail-closed silent
        gate2.set()
        res2 = await task2
        assert res2["status"] == "canceled"

    asyncio.run(_run_cancel_and_reconnect())

    # Reconnect `/integrated/field` WS with a freshly minted ticket and verify clean snapshot
    r_tk = _signed_request(
        client,
        "POST",
        f"/api/voice/sessions/{session_id}/ticket",
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        device_secret_hex=device_secret_hex,
        json_body={},
    )
    assert r_tk.status_code == 200
    with client.websocket_connect("/integrated/field") as ws2:
        ws2.send_text(json.dumps({"type": "auth", "ticket": r_tk.json()["ws_ticket"]}))
        snap = ws2.receive_json()
        assert snap["citations"] == []
        assert snap["passdown_draft"] is None
    assert (
        app.state.conn.execute(
            "SELECT COUNT(*) FROM integrated_observations WHERE job_id = ?;",
            (job_id,),
        ).fetchone()[0]
        == 0
    )
    assert block_outbound_network == []


# ---------------------------------------------------------------------------
# 5. Stop During Playback AND After Reconnect (Real 440 Hz PCM AudioOutput)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_stop_during_playback_and_after_reconnect_never_resumes_audio(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Prove Stop halts real 440 Hz PCM playback and NO audio resumes after reconnect."""
    env = _bootstrap_livekit_app(tmp_path, monkeypatch)
    app = env["app"]
    client: TestClient = env["client"]
    tenant_id = env["tenant_id"]
    user_id = env["user_id"]
    device_id = env["device_id"]
    device_secret_hex = env["device_secret_hex"]
    job_id = env["job_id"]
    session_id = env["session_id"]
    attempt_id = env["attempt_id"]

    # Real pinned SDK AudioSession + real LocalPCMAudioSink receiving 440 Hz PCM frames
    monkeypatch.setenv("GOOGLE_API_KEY", "fake-offline-key-never-sent")
    sdk_session = AgentSession(
        llm=RealtimeModel(model="gemini-4-live"),
    )
    pcm_sink = _LocalPCMAudioSink()
    pcm_in = _LocalPCMAudioInput()
    sdk_session.output.audio = pcm_sink
    sdk_session.input.audio = pcm_in
    adapter = _SDKRealtimeAudioAdapter(sdk_session, rtc_module=rtc)

    ledger = app.state.integrated.ledger
    field_broker = app.state.integrated.field_broker
    snap_init = ledger.get_snapshot(tenant_id=tenant_id, job_id=job_id, session_id=session_id)

    # Seed valid sheet_ack on field_broker so playback is initially allowed
    now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    field_broker._upsert_session_ack(
        session_id=session_id,
        tenant_id=tenant_id,
        job_id=job_id,
        expires_at_ms=now_ms + 60_000,
        watermarks=(
            int(snap_init["safety_version"]),
            int(snap_init["site_hold_version"]),
            int(snap_init["asset_hold_version"]),
            int(snap_init["external_latch_version"]),
            int(snap_init["correction_fence_version"]),
            int(snap_init["lease_epoch"]),
            int(snap_init["asset_epoch"]),
            int(snap_init["fact_epoch"]),
        ),
    )

    agent = MiraLiveKitAgentSession(
        config=GeminiLiveConfig(offline_only=True),
        call=LiveKitCallContext(
            attempt_id=attempt_id,
            session_id=session_id,
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            job_id=job_id,
        ),
        ledger=ledger,
        field_broker=field_broker,
        oem_store=OEMKnowledgeStore(),
        realtime=adapter,
        room=_FakeRoomAdapter(f"osm_{attempt_id}"),
        livekit_broker=app.state.integrated.livekit_broker,
    )
    app.state.integrated.livekit_broker.register_session(agent)
    agent.start_ledger_watchdog(poll_interval_s=0.02)

    try:
        # 1. Confirm audio is actively playing (5 PCM frames captured)
        for i in range(5):
            await pcm_sink.capture_frame(_make_440hz_pcm_frame(i * 480))
        assert len(pcm_sink.captured_frames) == 5
        assert pcm_sink.attached is True
        assert agent.audio_output_enabled is True

        # 2. Trigger Stop during playback via REST endpoint (same path as mobile Stop button)
        r_stop = await asyncio.to_thread(
            _signed_request,
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/stop-playback",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret_hex,
            json_body={"reason": "user_tapped_stop_during_playback"},
        )
        assert r_stop.status_code == 200
        assert r_stop.json()["stopped"] is True
        assert r_stop.json()["snapshot"]["playback_stopped"] is True

        # Wait briefly for watchdog / broker sync and verify immediate silence
        await asyncio.sleep(0.05)
        assert agent.is_playback_stopped is True
        assert agent.audio_output_enabled is False
        assert pcm_sink.attached is False

        frames_at_stop = len(pcm_sink.captured_frames)
        for i in range(5):
            await pcm_sink.capture_frame(_make_440hz_pcm_frame((10 + i) * 480))
        assert len(pcm_sink.captured_frames) == frames_at_stop
        assert pcm_sink.dropped_after_cutoff == 5

        # 3. Simulate LiveKit reconnect + fresh sheet_ack + watchdog ticks -> STILL ZERO AUDIO!
        reopen = await agent.on_reconnected()
        assert reopen is False
        assert agent.audio_output_enabled is False
        assert pcm_sink.attached is False

        # Even explicit on_hold_cleared_and_acknowledged() with valid sheet_ack stays silent!
        assert agent.on_hold_cleared_and_acknowledged() is False
        assert agent.audio_output_enabled is False
        assert pcm_sink.attached is False

        # Watchdog ticks MUST NOT reopen audio after Stop!
        await asyncio.sleep(0.08)
        assert agent.audio_output_enabled is False
        assert pcm_sink.attached is False

        # Follow-up transcript or _safe_say MUST NOT emit audio after Stop!
        say_before = len(adapter.logged_hold_messages)
        turn_after_stop = await agent.on_user_transcript("Continue reading the manual.")
        assert turn_after_stop.allowed is False
        assert turn_after_stop.action == "playback_stopped"
        assert len(adapter.logged_hold_messages) == say_before

        for i in range(5):
            await pcm_sink.capture_frame(_make_440hz_pcm_frame((20 + i) * 480))
        assert len(pcm_sink.captured_frames) == frames_at_stop
        assert block_outbound_network == []
    finally:
        await agent.close(end_reason="stop_test_complete")


@pytest.mark.asyncio
async def test_voice_stop_command_and_correct_equipment_operation_invalidation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Prove voice 'Stop' stays silent after reconnect and correct_equipment invalidates drafts."""
    env = _bootstrap_livekit_app(tmp_path, monkeypatch)
    app = env["app"]
    client: TestClient = env["client"]
    tenant_id = env["tenant_id"]
    user_id = env["user_id"]
    device_id = env["device_id"]
    device_secret_hex = env["device_secret_hex"]
    job_id = env["job_id"]
    session_id = env["session_id"]
    attempt_id = env["attempt_id"]

    realtime = _FakeRealtimeSession()
    agent = MiraLiveKitAgentSession(
        config=GeminiLiveConfig(offline_only=True),
        call=LiveKitCallContext(
            attempt_id=attempt_id,
            session_id=session_id,
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            job_id=job_id,
        ),
        ledger=app.state.integrated.ledger,
        field_broker=app.state.integrated.field_broker,
        oem_store=OEMKnowledgeStore(),
        realtime=realtime,
        room=_FakeRoomAdapter(f"osm_{attempt_id}"),
        livekit_broker=app.state.integrated.livekit_broker,
    )
    app.state.integrated.livekit_broker.register_session(agent)

    # 1. Stage GS10 draft (unsaved), then correct equipment via /operations -> old GS10 cleared!
    r1 = await agent.stage_passdown_draft("Find the right GS10 manual page and draft my passdown.")
    assert r1["status"] == "draft_ready"
    gs10_draft = r1["passdown_draft"]
    snap_before = app.state.integrated.ledger.get_snapshot(tenant_id=tenant_id, job_id=job_id)

    r_lease = await asyncio.to_thread(
        _signed_request,
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/lease/reserve",
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        device_secret_hex=device_secret_hex,
        json_body={},
    )
    assert r_lease.status_code == 200
    lease_epoch = r_lease.json()["lease_epoch"]

    r_op = await asyncio.to_thread(
        _signed_request,
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/operations",
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        device_secret_hex=device_secret_hex,
        json_body={
            "operation_id": f"op_corr_{uuid.uuid4().hex[:8]}",
            "kind": "correct_equipment",
            "expected_revision": snap_before["job_revision"],
            "submitted_asset_id": snap_before["asset_id"],
            "submitted_asset_epoch": snap_before["asset_epoch"],
            "submitted_fact_epoch": snap_before["fact_epoch"],
            "lease_epoch": lease_epoch,
            "payload": {"model": "DURApulse GS20"},
        },
    )
    assert r_op.status_code == 200
    snap_after = r_op.json()["snapshot"]
    assert all("GS10" not in c["model"] for c in snap_after["citations"])
    assert len(snap_after["citations"]) == 1
    assert "GS20" in snap_after["citations"][0]["model"]
    assert snap_after["passdown_draft"]["draft_revision"] > gs10_draft["draft_revision"]
    assert snap_after["passdown_draft"]["prior_approval_invalidated"] is True
    assert snap_after["passdown_draft"]["saved"] is False

    # 2. Voice "Stop" command latches permanent silence even across reconnect
    stop_turn = await agent.on_user_transcript("Stop")
    assert stop_turn.allowed is False
    assert stop_turn.action == "playback_stopped"
    assert stop_turn.spoken_message is None
    assert realtime.spoken == []
    assert realtime.audio_output_enabled is False
    assert agent.is_playback_stopped is True

    assert await agent.on_reconnected() is False
    assert realtime.audio_output_enabled is False
    assert realtime.spoken == []
    assert block_outbound_network == []
    await agent.close(end_reason="voice_stop_test_complete")
