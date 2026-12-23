"""Real 2-Process OVH Staging Stop & Reconnect Hold Flow ($0.00 Offline).

Spawns TWO REAL SEPARATE OS PROCESSES sharing a real on-disk SQLite WAL `state.db`
on `127.0.0.1` with ALL outbound non-loopback network sockets blocked:

- Process 1 (API): Real `uvicorn mira_voice.app:app` serving `create_app(...)` on an
  ephemeral `127.0.0.1` port (`MIRA_VOICE_TRANSPORT=livekit`, `MIRA_OFFLINE_ONLY=1`,
  `INTEGRATED_VOICE_ENABLED=true`).
- Process 2 (LiveKit Worker): Real separate `subprocess.Popen` Python process running
  `build_worker_components(...)` against the SAME on-disk `state.db`, running an active
  `MiraLiveKitAgentSession` streaming real 440 Hz PCM `livekit.rtc.AudioFrame` frames
  every 20 ms to a local timestamped `AudioOutput` sink.
- Real `/integrated/field` WebSocket client connected to Process 1.

Tests:
1. Primary 2-process OVH staging flow (fast control push + durable SQLite WAL):
   supervisor Stop -> measured wall-clock silence (<500 ms) -> 0 frames during hold &
   after BOTH LiveKit session reconnect and `/integrated/field` WSS reconnect ->
   `sheet_ack` rejected while held (`EFFECTIVE_HOLD_ACTIVE`) -> move job to clean
   `asset-clean-202` -> supervisor `external-latch/clear` WITHOUT `sheet_ack` stays
   silent (0 frames) -> explicit fresh `sheet_ack` resumes 440 Hz PCM playback cleanly
   + worker-to-API reverse snapshot broadcast via `/internal/field/broadcast`.
2. Push-dropped fallback: `MIRA_LIVEKIT_CONTROL_URL` pointing to an unreachable port ->
   SQLite WAL ledger watchdog STILL silences Process 2 (<500 ms) and holds silence
   through reconnect.
3. Internal control auth (`401`/`403` fail-closed) and monotonic `job_hold` invariant.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import socket
import struct
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Optional

import httpx
import pytest
import websockets

REPO_ROOT = Path(__file__).resolve().parents[1]
TEST_HMAC_SECRET = "ovh-two-process-stop-hmac-secret-32b"
TEST_CONTROL_SECRET = "ovh-two-process-control-secret-32b"


# ---------------------------------------------------------------------------
# Shared Helpers (Port Allocation, Signed HTTP Requests, Outbound Net Guard)
# ---------------------------------------------------------------------------


def _is_loopback_host(host: Any) -> bool:
    if host is None:
        return True
    s = str(host).strip().lower()
    return s in ("", "127.0.0.1", "::1", "localhost")


def _install_outbound_network_blocker() -> list[str]:
    """Block all non-loopback TCP/UDP sockets in-process ($0.00 offline guarantee)."""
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

    socket.socket.connect = _guarded_connect  # type: ignore[method-assign]
    socket.create_connection = _guarded_create_connection  # type: ignore[assignment]
    return blocked


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _subprocess_pythonpath() -> str:
    parts = [
        str(REPO_ROOT / "src"),
        str(REPO_ROOT / "packages" / "mira-safety-guard" / "python"),
        str(REPO_ROOT),
    ]
    existing = os.environ.get("PYTHONPATH", "").strip()
    if existing:
        parts.append(existing)
    return os.pathsep.join(parts)


# ---------------------------------------------------------------------------
# Process 2: Standalone LiveKit Worker Subprocess Harness (--worker mode)
# ---------------------------------------------------------------------------


def _run_worker_subprocess(args: argparse.Namespace) -> None:
    """Entry point executed inside Process 2 (separate OS process)."""
    blocked_outbound = _install_outbound_network_blocker()

    from livekit import rtc
    from livekit.agents import AgentSession
    from livekit.agents.voice.io import AudioInput, AudioOutput, AudioOutputCapabilities
    from livekit.plugins.google.realtime import RealtimeModel

    from mira_voice.integrated.livekit_agent import (
        LiveKitCallContext,
        MiraLiveKitAgentSession,
        _SDKRealtimeAudioAdapter,
    )
    from mira_voice.integrated.livekit_worker import build_worker_components

    def _make_440hz_frame(phase_offset_samples: int) -> rtc.AudioFrame:
        sample_rate = 24_000
        num_samples = 480  # 20 ms
        samples = [
            int(
                12_000
                * math.sin(2.0 * math.pi * 440.0 * (i + phase_offset_samples) / sample_rate)
            )
            for i in range(num_samples)
        ]
        pcm = struct.pack(f"<{num_samples}h", *samples)
        return rtc.AudioFrame(
            data=pcm,
            sample_rate=sample_rate,
            num_channels=1,
            samples_per_channel=num_samples,
        )

    class TimestampedLocalPCMAudioSink(AudioOutput):
        def __init__(self) -> None:
            super().__init__(
                label="ovh_local_pcm_sink",
                capabilities=AudioOutputCapabilities(pause=False),
                sample_rate=24_000,
            )
            self.attached = True
            self.frame_timestamps_ms: list[float] = []
            self.last_audio_frame_at_ms: Optional[float] = None
            self.silenced_at_ms: Optional[float] = None
            self.resumed_at_ms: Optional[float] = None
            self.dropped_after_cutoff = 0
            self.clear_count = 0

        def on_attached(self) -> None:
            was_detached = not self.attached
            self.attached = True
            if was_detached:
                self.resumed_at_ms = time.time() * 1000.0

        def on_detached(self) -> None:
            was_attached = self.attached
            self.attached = False
            if was_attached:
                self.silenced_at_ms = time.time() * 1000.0

        async def capture_frame(self, frame: rtc.AudioFrame) -> None:
            del frame
            if not self.attached:
                self.dropped_after_cutoff += 1
                return
            now_ms = time.time() * 1000.0
            self.frame_timestamps_ms.append(now_ms)
            self.last_audio_frame_at_ms = now_ms

        def flush(self) -> None:
            pass

        def clear_buffer(self) -> None:
            self.clear_count += 1

    class LocalPCMAudioInput(AudioInput):
        def __init__(self) -> None:
            super().__init__(label="ovh_local_pcm_input")
            self.attached = True

        def on_attached(self) -> None:
            self.attached = True

        def on_detached(self) -> None:
            self.attached = False

        async def __anext__(self) -> rtc.AudioFrame:
            raise StopAsyncIteration

    class LocalRoomStub:
        def __init__(self, room_name: str) -> None:
            self._room_name = room_name

        @property
        def room_name(self) -> str:
            return self._room_name

        async def publish_data(
            self, topic: str, payload: bytes, *, reliable: bool = True
        ) -> None:
            del topic, payload, reliable

        async def disconnect(self, reason: str = "normal") -> None:
            del reason

    async def _main() -> None:
        components = build_worker_components(db_path=args.db_path, env=os.environ)
        control_server = components.get("control_server")
        if control_server is not None:
            await control_server.start()

        rm = RealtimeModel(model="gemini-4-live", api_key="offline-key")
        sdk_session = AgentSession(llm=rm)
        sink = TimestampedLocalPCMAudioSink()
        mic = LocalPCMAudioInput()
        sdk_session.output.audio = sink
        sdk_session.input.audio = mic

        interrupt_calls: list[bool] = []

        def _track_interrupt(*, force: bool = False) -> asyncio.Future[None]:
            interrupt_calls.append(force)
            sink.clear_buffer()
            fut: asyncio.Future[None] = asyncio.get_running_loop().create_future()
            fut.set_result(None)
            return fut

        sdk_session.interrupt = _track_interrupt  # type: ignore[method-assign]
        adapter = _SDKRealtimeAudioAdapter(sdk_session)

        call_ctx = LiveKitCallContext(
            attempt_id=args.attempt_id,
            session_id=args.session_id,
            tenant_id=args.tenant_id,
            user_id=args.user_id,
            device_id=args.device_id,
            job_id=args.job_id,
            room_name=args.room_name,
        )
        orchestrator = MiraLiveKitAgentSession(
            config=components["config"],
            call=call_ctx,
            ledger=components["ledger"],
            field_broker=components["field_broker"],
            oem_store=components["oem_store"],
            realtime=adapter,
            room=LocalRoomStub(args.room_name),
            on_settle=components["sessions"].settle_livekit_disconnect,
            livekit_broker=components["livekit_broker"],
        )
        components["livekit_broker"].register_session(orchestrator)
        orchestrator.start()
        if hasattr(orchestrator, "start_ledger_watchdog"):
            orchestrator.start_ledger_watchdog(poll_interval_s=0.05)

        stop_playback = asyncio.Event()

        async def _audio_loop() -> None:
            idx = 0
            while not stop_playback.is_set():
                frame = _make_440hz_frame(idx * 480)
                await sink.capture_frame(frame)
                idx += 1
                await asyncio.sleep(0.02)

        audio_task = asyncio.create_task(_audio_loop())

        def _emit(obj: dict[str, Any]) -> None:
            sys.stdout.write(json.dumps(obj) + "\n")
            sys.stdout.flush()

        def _snapshot_stats() -> dict[str, Any]:
            return {
                "pid": os.getpid(),
                "frames_captured": len(sink.frame_timestamps_ms),
                "last_audio_frame_at_ms": sink.last_audio_frame_at_ms,
                "silenced_at_ms": sink.silenced_at_ms,
                "resumed_at_ms": sink.resumed_at_ms,
                "dropped_after_cutoff": sink.dropped_after_cutoff,
                "clear_count": sink.clear_count,
                "interrupt_count": len(interrupt_calls),
                "audio_output_enabled": orchestrator.audio_output_enabled,
                "audio_input_enabled": orchestrator.audio_input_enabled,
                "sdk_output_audio_enabled": sdk_session.output.audio_enabled,
                "sdk_input_audio_enabled": sdk_session.input.audio_enabled,
                "sink_attached": sink.attached,
                "mic_attached": mic.attached,
                "is_hold_suppressed": orchestrator.is_hold_suppressed,
                "video_hold_suppressed": orchestrator.video_gate.hold_suppressed,
                "outbound_blocked": list(blocked_outbound),
                "has_control_server": control_server is not None,
                "control_port": getattr(control_server, "port", None),
            }

        # Wait until at least 3 PCM frames have played before announcing ready.
        while len(sink.frame_timestamps_ms) < 3:
            await asyncio.sleep(0.02)

        _emit({"event": "ready", **_snapshot_stats()})

        loop = asyncio.get_running_loop()
        while True:
            raw_line = await loop.run_in_executor(None, sys.stdin.readline)
            if not raw_line:
                break
            cmd_obj = json.loads(raw_line)
            cmd = cmd_obj.get("cmd")
            req_id = cmd_obj.get("id")

            if cmd == "stats":
                since_ms = cmd_obj.get("since_ms")
                stats = _snapshot_stats()
                if since_ms is not None:
                    stats["frames_since_ms"] = sum(
                        1 for ts in sink.frame_timestamps_ms if ts > float(since_ms)
                    )
                _emit({"id": req_id, "ok": True, **stats})

            elif cmd == "simulate_reconnect":
                if hasattr(orchestrator, "on_reconnected"):
                    reopened = await orchestrator.on_reconnected()
                    _emit(
                        {
                            "id": req_id,
                            "ok": True,
                            "has_on_reconnected": True,
                            "reopened": bool(reopened),
                            **_snapshot_stats(),
                        }
                    )
                else:
                    _emit(
                        {
                            "id": req_id,
                            "ok": True,
                            "has_on_reconnected": False,
                            "reopened": False,
                            **_snapshot_stats(),
                        }
                    )

            elif cmd == "record_private_note":
                note_res = await orchestrator.record_private_note(str(cmd_obj.get("note") or ""))
                _emit({"id": req_id, "ok": True, "result": note_res, **_snapshot_stats()})

            elif cmd == "user_transcript":
                turn_res = await orchestrator.on_user_transcript(str(cmd_obj.get("text") or ""))
                _emit(
                    {
                        "id": req_id,
                        "ok": True,
                        "allowed": turn_res.allowed,
                        "action": turn_res.action,
                        "hold_active": turn_res.hold_active,
                        "verbal_unlock_rejected": turn_res.verbal_unlock_rejected,
                        **_snapshot_stats(),
                    }
                )

            elif cmd == "shutdown":
                _emit({"id": req_id, "ok": True, **_snapshot_stats()})
                break

        stop_playback.set()
        audio_task.cancel()
        try:
            await audio_task
        except asyncio.CancelledError:
            pass
        await orchestrator.close(end_reason="test_shutdown")
        if control_server is not None:
            await control_server.stop()

    asyncio.run(_main())


# ---------------------------------------------------------------------------
# Process Management & HTTP/WS Test Helpers (Parent Pytest Process)
# ---------------------------------------------------------------------------


def _signed_headers(
    method: str,
    path: str,
    *,
    tenant_id: str,
    user_id: str,
    device_id: str,
    device_secret_hex: str,
    body_bytes: bytes,
    extra_headers: Optional[dict[str, str]] = None,
) -> dict[str, str]:
    from mira_voice.integrated.auth import compute_device_request_signature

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
    if body_bytes:
        headers["Content-Type"] = "application/json"
    if extra_headers:
        headers.update(extra_headers)
    return headers


async def _signed_http(
    client: httpx.AsyncClient,
    method: str,
    path: str,
    *,
    tenant_id: str,
    user_id: str,
    device_id: str,
    device_secret_hex: str,
    json_body: Optional[dict[str, Any]] = None,
    extra_headers: Optional[dict[str, str]] = None,
) -> httpx.Response:
    body_bytes = (
        json.dumps(json_body, separators=(",", ":")).encode("utf-8")
        if json_body is not None
        else b""
    )
    headers = _signed_headers(
        method,
        path,
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        device_secret_hex=device_secret_hex,
        body_bytes=body_bytes,
        extra_headers=extra_headers,
    )
    return await client.request(method, path, content=body_bytes, headers=headers)


async def _start_api_process(
    *,
    db_path: Path,
    api_port: int,
    control_url: str,
    control_secret: str,
) -> subprocess.Popen[str]:
    env = os.environ.copy()
    env.update(
        {
            "PYTHONPATH": _subprocess_pythonpath(),
            "MIRA_VOICE_DB_PATH": str(db_path),
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_OFFLINE_ONLY": "1",
            "INTEGRATED_VOICE_ENABLED": "true",
            "MIRA_VOICE_HMAC_SECRET": TEST_HMAC_SECRET,
            "MIRA_LIVEKIT_CONTROL_URL": control_url,
            "MIRA_LIVEKIT_CONTROL_SECRET": control_secret,
            "MIRA_VOICE_INTERNAL_SECRET": "",
        }
    )
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "mira_voice.app:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(api_port),
            "--log-level",
            "warning",
        ],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    deadline = time.monotonic() + 15.0
    async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{api_port}", timeout=1.0) as hc:
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                out, err = proc.communicate(timeout=2)
                raise RuntimeError(
                    f"API uvicorn exited early (rc={proc.returncode}): stdout={out} stderr={err}"
                )
            try:
                resp = await hc.get("/health")
                if resp.status_code == 200:
                    return proc
            except Exception:
                pass
            await asyncio.sleep(0.05)

    proc.terminate()
    out, err = proc.communicate(timeout=5)
    raise RuntimeError(f"API uvicorn failed to become healthy: stdout={out} stderr={err}")


class WorkerProcessHandle:
    """IPC controller for Process 2 (real separate LiveKit worker OS process)."""

    def __init__(self, proc: subprocess.Popen[str], ready_payload: dict[str, Any]) -> None:
        self.proc = proc
        self.ready = ready_payload
        self._req_seq = 0

    @property
    def pid(self) -> int:
        return int(self.proc.pid)

    async def call(self, cmd: str, **kwargs: Any) -> dict[str, Any]:
        assert self.proc.stdin is not None
        assert self.proc.stdout is not None
        self._req_seq += 1
        req_id = self._req_seq
        payload = {"id": req_id, "cmd": cmd, **kwargs}
        self.proc.stdin.write(json.dumps(payload) + "\n")
        self.proc.stdin.flush()

        loop = asyncio.get_running_loop()
        line = await asyncio.wait_for(
            loop.run_in_executor(None, self.proc.stdout.readline), timeout=10.0
        )
        if not line:
            stderr = self.proc.stderr.read() if self.proc.stderr else ""
            raise RuntimeError(f"Worker process died during cmd={cmd}: stderr={stderr}")
        resp = json.loads(line)
        assert resp.get("id") == req_id
        return resp

    async def shutdown(self) -> None:
        try:
            if self.proc.poll() is None:
                await self.call("shutdown")
                self.proc.wait(timeout=5)
        except Exception:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)


async def _start_worker_process(
    *,
    db_path: Path,
    api_port: int,
    worker_control_port: int,
    control_secret: str,
    attempt_id: str,
    session_id: str,
    tenant_id: str,
    user_id: str,
    device_id: str,
    job_id: str,
    room_name: str,
) -> WorkerProcessHandle:
    env = os.environ.copy()
    env.update(
        {
            "PYTHONPATH": _subprocess_pythonpath(),
            "MIRA_VOICE_DB_PATH": str(db_path),
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_OFFLINE_ONLY": "1",
            "INTEGRATED_VOICE_ENABLED": "true",
            "MIRA_VOICE_HMAC_SECRET": TEST_HMAC_SECRET,
            "MIRA_API_INTERNAL_URL": f"http://127.0.0.1:{api_port}",
            "MIRA_LIVEKIT_CONTROL_HOST": "127.0.0.1",
            "MIRA_LIVEKIT_CONTROL_PORT": str(worker_control_port),
            "MIRA_LIVEKIT_CONTROL_SECRET": control_secret,
            "MIRA_VOICE_INTERNAL_SECRET": "",
        }
    )
    proc = subprocess.Popen(
        [
            sys.executable,
            "-u",
            str(Path(__file__).resolve()),
            "--worker",
            "--db-path",
            str(db_path),
            "--attempt-id",
            attempt_id,
            "--session-id",
            session_id,
            "--tenant-id",
            tenant_id,
            "--user-id",
            user_id,
            "--device-id",
            device_id,
            "--job-id",
            job_id,
            "--room-name",
            room_name,
        ],
        cwd=str(REPO_ROOT),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    assert proc.stdout is not None
    loop = asyncio.get_running_loop()
    try:
        ready_line = await asyncio.wait_for(
            loop.run_in_executor(None, proc.stdout.readline), timeout=15.0
        )
    except asyncio.TimeoutError as exc:
        proc.terminate()
        out, err = proc.communicate(timeout=5)
        raise RuntimeError(f"Worker startup timed out: stdout={out} stderr={err}") from exc

    if not ready_line:
        out, err = proc.communicate(timeout=5)
        raise RuntimeError(f"Worker exited before ready: stdout={out} stderr={err}")
    ready = json.loads(ready_line)
    assert ready.get("event") == "ready", f"Unexpected worker ready payload: {ready}"
    return WorkerProcessHandle(proc, ready)


def _stop_process(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


async def _ws_send_sheet_ack(
    ws: Any,
    *,
    session_id: str,
    attempt_id: str,
    job_id: str,
    tenant_id: str,
    snap: dict[str, Any],
    renewal_seq: int,
    readiness_generation: int = 1,
) -> dict[str, Any]:
    await ws.send(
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
    return await _ws_recv_type(ws, {"sheet_ack_granted", "sheet_ack_rejected"})


async def _ws_recv_type(
    ws: Any, wanted_types: set[str], *, timeout_s: float = 5.0
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        remaining = max(0.05, deadline - time.monotonic())
        raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
        msg = json.loads(raw)
        if msg.get("type") in wanted_types:
            return msg
    raise TimeoutError(f"Did not receive WS message in {wanted_types} within {timeout_s}s")


async def _bootstrap_two_jobs(
    hc: httpx.AsyncClient,
    *,
    tenant_id: str,
    tech_user: str,
    tech_device: str,
    tech_secret: str,
    sup_user: str,
    sup_device: str,
    sup_secret: str,
    site_id: str = "site-ovh-stg",
    asset_id: str = "asset-cv101",
) -> tuple[str, dict[str, Any]]:
    """Enroll technician + supervisor and create origin_job + active target_job session."""
    for uid, did, sec in (
        (tech_user, tech_device, tech_secret),
        (sup_user, sup_device, sup_secret),
    ):
        r_en = await hc.post(
            "/api/voice/devices/enroll",
            json={"device_id": did, "device_secret_hex": sec},
            headers={"X-Mira-Tenant-Id": tenant_id, "X-Mira-User-Id": uid},
        )
        assert r_en.status_code == 200, r_en.text

    # Create origin_job on the same asset via supervisor session, then end the session
    r_origin = await _signed_http(
        hc,
        "POST",
        "/api/voice/sessions",
        tenant_id=tenant_id,
        user_id=sup_user,
        device_id=sup_device,
        device_secret_hex=sup_secret,
        json_body={"site_id": site_id, "asset_id": asset_id},
        extra_headers={
            "Idempotency-Key": f"origin-{uuid.uuid4().hex[:8]}",
            "X-Mira-Roles": "supervisor",
        },
    )
    assert r_origin.status_code == 201, r_origin.text
    origin_sess = r_origin.json()
    origin_job = origin_sess["job_id"]

    r_end_origin = await _signed_http(
        hc,
        "POST",
        f"/api/voice/sessions/{origin_sess['session_id']}/end",
        tenant_id=tenant_id,
        user_id=sup_user,
        device_id=sup_device,
        device_secret_hex=sup_secret,
        extra_headers={"X-Mira-Roles": "supervisor"},
    )
    assert r_end_origin.status_code == 200, r_end_origin.text

    # Create technician's active target_job session on asset-cv101
    r_target = await _signed_http(
        hc,
        "POST",
        "/api/voice/sessions",
        tenant_id=tenant_id,
        user_id=tech_user,
        device_id=tech_device,
        device_secret_hex=tech_secret,
        json_body={"site_id": site_id, "asset_id": asset_id},
        extra_headers={"Idempotency-Key": f"target-{uuid.uuid4().hex[:8]}"},
    )
    assert r_target.status_code == 201, r_target.text
    target_sess = r_target.json()
    assert target_sess["grant"]["transport"] == "livekit"
    assert target_sess["job_id"] != origin_job
    return origin_job, target_sess


# ---------------------------------------------------------------------------
# Test 1: Primary 2-Process OVH Staging Flow (Fast Push + Durable WAL)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ovh_two_process_supervisor_stop_reconnect_clear_and_sheet_ack_resume(
    tmp_path: Path,
) -> None:
    """Real 2-process OVH staging Stop -> silence -> reconnect -> clear -> sheet_ack resume."""
    db_path = tmp_path / "state.db"
    api_port = _find_free_port()
    worker_ctrl_port = _find_free_port()

    tenant_id = "tenant-ovh-stg"
    tech_user, tech_device, tech_secret = "tech-ovh", "pixel-9a-stg", "aa" * 32
    sup_user, sup_device, sup_secret = "sup-ovh", "tablet-sup-stg", "bb" * 32

    api_proc = await _start_api_process(
        db_path=db_path,
        api_port=api_port,
        control_url=f"http://127.0.0.1:{worker_ctrl_port}",
        control_secret=TEST_CONTROL_SECRET,
    )
    worker: Optional[WorkerProcessHandle] = None
    try:
        async with httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{api_port}", timeout=5.0
        ) as hc:
            origin_job, target_sess = await _bootstrap_two_jobs(
                hc,
                tenant_id=tenant_id,
                tech_user=tech_user,
                tech_device=tech_device,
                tech_secret=tech_secret,
                sup_user=sup_user,
                sup_device=sup_device,
                sup_secret=sup_secret,
            )
            target_job = target_sess["job_id"]
            session_id = target_sess["session_id"]
            attempt_id = target_sess["attempt_id"]
            room_name = target_sess["grant"]["room_name"]

            # Connect real /integrated/field WS client to Process 1 & grant initial sheet_ack
            ws_url = f"ws://127.0.0.1:{api_port}/integrated/field"
            async with websockets.connect(ws_url) as field_ws:
                await field_ws.send(
                    json.dumps({"type": "auth", "ticket": target_sess["ws_ticket"]})
                )
                init_snap = await _ws_recv_type(field_ws, {"snapshot"})
                assert init_snap["effective_hold"] == "NONE"
                ack1 = await _ws_send_sheet_ack(
                    field_ws,
                    session_id=session_id,
                    attempt_id=attempt_id,
                    job_id=target_job,
                    tenant_id=tenant_id,
                    snap=init_snap,
                    renewal_seq=1,
                )
                assert ack1["type"] == "sheet_ack_granted"

                # Spawn Process 2 (separate OS LiveKit worker sharing the SAME state.db)
                worker = await _start_worker_process(
                    db_path=db_path,
                    api_port=api_port,
                    worker_control_port=worker_ctrl_port,
                    control_secret=TEST_CONTROL_SECRET,
                    attempt_id=attempt_id,
                    session_id=session_id,
                    tenant_id=tenant_id,
                    user_id=tech_user,
                    device_id=tech_device,
                    job_id=target_job,
                    room_name=room_name,
                )
                assert api_proc.pid != worker.pid != os.getpid()

                # Confirm Process 2 is actively streaming 440 Hz PCM AudioFrames
                await asyncio.sleep(0.12)
                pre_stats = await worker.call("stats")
                assert pre_stats["frames_captured"] >= 5
                assert pre_stats["audio_output_enabled"] is True
                assert pre_stats["sink_attached"] is True

                # Trigger supervisor Stop on origin_job (asset-cv101) -> latches target_job!
                stop_sent_at_ms = time.time() * 1000.0
                r_stop = await _signed_http(
                    hc,
                    "POST",
                    f"/api/voice/jobs/{origin_job}/escalate-hold",
                    tenant_id=tenant_id,
                    user_id=sup_user,
                    device_id=sup_device,
                    device_secret_hex=sup_secret,
                    json_body={
                        "escalation_seq": 1,
                        "hold_tier": "HAZARD_TERMINAL",
                        "reported_site_id": "site-ovh-stg",
                        "reported_asset_id": "asset-cv101",
                        "scope_provenance": "explicit",
                        "reason": "ovh_supervisor_emergency_stop",
                    },
                    extra_headers={"X-Mira-Roles": "supervisor"},
                )
                assert r_stop.status_code == 200, r_stop.text

                # /integrated/field WS on Process 1 receives external hold event immediately
                ext_evt = await _ws_recv_type(field_ws, {"external_scope_hold", "snapshot"})
                assert ext_evt is not None

                # Wait up to 500 ms for Process 2 to silence 440 Hz PCM playback
                poll_deadline = time.monotonic() + 0.50
                post_stop_stats = await worker.call("stats")
                while (
                    time.monotonic() < poll_deadline
                    and not (
                        post_stop_stats["is_hold_suppressed"]
                        and not post_stop_stats["audio_output_enabled"]
                        and not post_stop_stats["sink_attached"]
                    )
                ):
                    await asyncio.sleep(0.01)
                    post_stop_stats = await worker.call("stats")

                assert post_stop_stats["is_hold_suppressed"] is True, (
                    f"Process 2 (PID={worker.pid}) was NOT silenced after supervisor Stop! "
                    f"stats={post_stop_stats}"
                )
                assert post_stop_stats["audio_output_enabled"] is False
                assert post_stop_stats["audio_input_enabled"] is False
                assert post_stop_stats["sdk_output_audio_enabled"] is False
                assert post_stop_stats["sdk_input_audio_enabled"] is False
                assert post_stop_stats["sink_attached"] is False
                assert post_stop_stats["mic_attached"] is False

                silenced_at_ms = post_stop_stats["silenced_at_ms"]
                last_frame_ms = post_stop_stats["last_audio_frame_at_ms"]
                assert silenced_at_ms is not None
                assert last_frame_ms is not None
                stop_to_silenced_ms = silenced_at_ms - stop_sent_at_ms
                stop_to_last_frame_ms = last_frame_ms - stop_sent_at_ms
                print(
                    f"\n[OVH-2PROC-FAST-PUSH] supervisor Stop -> worker silenced: "
                    f"silenced_delta={stop_to_silenced_ms:.2f} ms, "
                    f"last_audio_frame_delta={stop_to_last_frame_ms:.2f} ms "
                    f"(API PID={api_proc.pid}, Worker PID={worker.pid})"
                )
                assert stop_to_silenced_ms < 500.0
                assert stop_to_last_frame_ms < 500.0

                # Verify 0 new audio frames during active hold
                frames_at_cutoff = post_stop_stats["frames_captured"]
                await asyncio.sleep(0.16)
                during_hold = await worker.call("stats")
                assert during_hold["frames_captured"] == frames_at_cutoff
                assert during_hold["dropped_after_cutoff"] > post_stop_stats["dropped_after_cutoff"]

                # Simulate LiveKit worker reconnect while held -> MUST stay silent (0 frames)
                reconn_hold = await worker.call("simulate_reconnect")
                assert reconn_hold["has_on_reconnected"] is True
                assert reconn_hold["reopened"] is False
                assert reconn_hold["audio_output_enabled"] is False
                assert reconn_hold["sink_attached"] is False
                await asyncio.sleep(0.10)
                after_lk_reconn = await worker.call("stats")
                assert after_lk_reconn["frames_captured"] == frames_at_cutoff

            # Simulate /integrated/field WSS disconnect + fresh ticket reconnect while held!
            r_tkt = await _signed_http(
                hc,
                "POST",
                f"/api/voice/sessions/{session_id}/ticket",
                tenant_id=tenant_id,
                user_id=tech_user,
                device_id=tech_device,
                device_secret_hex=tech_secret,
            )
            assert r_tkt.status_code == 200, r_tkt.text
            fresh_ticket = r_tkt.json()["ws_ticket"]

            async with websockets.connect(ws_url) as field_ws2:
                await field_ws2.send(json.dumps({"type": "auth", "ticket": fresh_ticket}))
                held_snap = await _ws_recv_type(field_ws2, {"snapshot"})
                assert held_snap["effective_hold"] == "HAZARD_TERMINAL"
                assert held_snap["latched_external_hold"] == "HAZARD_TERMINAL"
                assert held_snap["job_hold"] == "NONE"

                # Attempt sheet_ack while hold is active -> MUST be rejected EFFECTIVE_HOLD_ACTIVE
                rej = await _ws_send_sheet_ack(
                    field_ws2,
                    session_id=session_id,
                    attempt_id=attempt_id,
                    job_id=target_job,
                    tenant_id=tenant_id,
                    snap=held_snap,
                    renewal_seq=1,
                )
                assert rej["type"] == "sheet_ack_rejected"
                assert rej["code"] == "EFFECTIVE_HOLD_ACTIVE"
                await asyncio.sleep(0.10)
                assert (await worker.call("stats"))["frames_captured"] == frames_at_cutoff

                # Move technician's target_job to clean asset-clean-202:
                # lease/reserve -> operations(correct_equipment) -> lease/release
                r_res = await _signed_http(
                    hc,
                    "POST",
                    f"/api/voice/jobs/{target_job}/lease/reserve",
                    tenant_id=tenant_id,
                    user_id=tech_user,
                    device_id=tech_device,
                    device_secret_hex=tech_secret,
                    json_body={},
                )
                assert r_res.status_code == 200, r_res.text
                lease_epoch = int(r_res.json()["lease_epoch"])

                r_op = await _signed_http(
                    hc,
                    "POST",
                    f"/api/voice/jobs/{target_job}/operations",
                    tenant_id=tenant_id,
                    user_id=tech_user,
                    device_id=tech_device,
                    device_secret_hex=tech_secret,
                    json_body={
                        "operation_id": f"op-move-clean-{uuid.uuid4().hex[:8]}",
                        "kind": "correct_equipment",
                        "expected_revision": int(held_snap["job_revision"]),
                        "submitted_asset_id": "asset-cv101",
                        "submitted_asset_epoch": int(held_snap["asset_epoch"]),
                        "submitted_fact_epoch": int(held_snap["fact_epoch"]),
                        "lease_epoch": lease_epoch,
                        "payload": {"new_asset_id": "asset-clean-202"},
                    },
                )
                assert r_op.status_code == 200, r_op.text

                r_rel = await _signed_http(
                    hc,
                    "POST",
                    f"/api/voice/jobs/{target_job}/lease/release",
                    tenant_id=tenant_id,
                    user_id=tech_user,
                    device_id=tech_device,
                    device_secret_hex=tech_secret,
                    json_body={"reason": "reassignment_complete"},
                )
                assert r_rel.status_code == 200, r_rel.text
                moved_snap = r_rel.json()
                assert moved_snap["asset_id"] == "asset-clean-202"
                assert moved_snap["latched_external_hold"] == "HAZARD_TERMINAL"

                # Supervisor explicitly clears external latch WITHOUT sheet_ack yet!
                r_clr = await _signed_http(
                    hc,
                    "POST",
                    f"/api/voice/jobs/{target_job}/external-latch/clear",
                    tenant_id=tenant_id,
                    user_id=sup_user,
                    device_id=sup_device,
                    device_secret_hex=sup_secret,
                    json_body={
                        "expected_external_latch_version": int(
                            moved_snap["external_latch_version"]
                        ),
                        "reason": "supervisor_verified_clean_asset",
                    },
                    extra_headers={"X-Mira-Roles": "supervisor"},
                )
                assert r_clr.status_code == 200, r_clr.text
                cleared_snap = r_clr.json()
                assert cleared_snap["effective_hold"] == "NONE"
                assert cleared_snap["latched_external_hold"] == "NONE"
                assert cleared_snap["lease_state"] == "none"

                # Wait across multiple watchdog ticks + simulate reconnect WITHOUT sheet_ack:
                # Playback MUST STILL stay completely silent (0 new audio frames)!
                await asyncio.sleep(0.16)
                reconn_unacked = await worker.call("simulate_reconnect")
                assert reconn_unacked["reopened"] is False
                assert reconn_unacked["audio_output_enabled"] is False
                assert reconn_unacked["sink_attached"] is False
                assert reconn_unacked["frames_captured"] == frames_at_cutoff

                # Now technician sends explicit fresh sheet_ack matching cleared snapshot!
                ack2 = await _ws_send_sheet_ack(
                    field_ws2,
                    session_id=session_id,
                    attempt_id=attempt_id,
                    job_id=target_job,
                    tenant_id=tenant_id,
                    snap=cleared_snap,
                    renewal_seq=1,
                )
                assert ack2["type"] == "sheet_ack_granted"

                # Playback resumes cleanly in Process 2 and captures NEW 440 Hz PCM frames!
                resume_deadline = time.monotonic() + 0.50
                resumed = await worker.call("stats")
                while time.monotonic() < resume_deadline and not (
                    resumed["audio_output_enabled"]
                    and resumed["sink_attached"]
                    and not resumed["is_hold_suppressed"]
                    and resumed["frames_captured"] >= frames_at_cutoff + 3
                ):
                    await asyncio.sleep(0.02)
                    resumed = await worker.call("stats")

                assert resumed["is_hold_suppressed"] is False
                assert resumed["audio_output_enabled"] is True
                assert resumed["audio_input_enabled"] is True
                assert resumed["sink_attached"] is True
                assert resumed["mic_attached"] is True
                assert resumed["frames_captured"] >= frames_at_cutoff + 3

                # Also verify reverse Process 2 -> Process 1 snapshot broadcast via
                # authenticated POST /internal/field/broadcast!
                note_reply = await worker.call(
                    "record_private_note", note="Verified clean asset-clean-202 drive"
                )
                assert note_reply["result"]["status"] == "ok"
                # Drain until we see the snapshot containing the private note
                deadline = time.monotonic() + 3.0
                saw_note = False
                while time.monotonic() < deadline:
                    msg = await _ws_recv_type(field_ws2, {"snapshot"}, timeout_s=1.0)
                    obs = msg.get("observations") or []
                    if any("asset-clean-202" in str(o.get("text", "")) for o in obs):
                        saw_note = True
                        break
                assert saw_note is True
                assert resumed["outbound_blocked"] == []
    finally:
        if worker is not None:
            await worker.shutdown()
        _stop_process(api_proc)


# ---------------------------------------------------------------------------
# Test 2: Push-Dropped Fallback (SQLite WAL Watchdog Catches Stop < 500 ms)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ovh_two_process_push_dropped_fallback_sqlite_wal_watchdog(
    tmp_path: Path,
) -> None:
    """When HTTP push fails (dead control port), SQLite WAL watchdog silences Process 2."""
    db_path = tmp_path / "state_fallback.db"
    api_port = _find_free_port()
    dead_ctrl_port = _find_free_port()  # Never bound! Push HTTP will fail!
    actual_worker_ctrl_port = _find_free_port()

    tenant_id = "tenant-ovh-fallback"
    tech_user, tech_device, tech_secret = "tech-fb", "pixel-9a-fb", "cc" * 32
    sup_user, sup_device, sup_secret = "sup-fb", "tablet-sup-fb", "dd" * 32

    api_proc = await _start_api_process(
        db_path=db_path,
        api_port=api_port,
        control_url=f"http://127.0.0.1:{dead_ctrl_port}",
        control_secret=TEST_CONTROL_SECRET,
    )
    worker: Optional[WorkerProcessHandle] = None
    try:
        async with httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{api_port}", timeout=5.0
        ) as hc:
            origin_job, target_sess = await _bootstrap_two_jobs(
                hc,
                tenant_id=tenant_id,
                tech_user=tech_user,
                tech_device=tech_device,
                tech_secret=tech_secret,
                sup_user=sup_user,
                sup_device=sup_device,
                sup_secret=sup_secret,
            )
            worker = await _start_worker_process(
                db_path=db_path,
                api_port=api_port,
                worker_control_port=actual_worker_ctrl_port,
                control_secret=TEST_CONTROL_SECRET,
                attempt_id=target_sess["attempt_id"],
                session_id=target_sess["session_id"],
                tenant_id=tenant_id,
                user_id=tech_user,
                device_id=tech_device,
                job_id=target_sess["job_id"],
                room_name=target_sess["grant"]["room_name"],
            )

            await asyncio.sleep(0.10)
            pre = await worker.call("stats")
            assert pre["frames_captured"] >= 4
            assert pre["audio_output_enabled"] is True

            # Trigger Stop while Process 1's control URL points at a dead port!
            stop_sent_at_ms = time.time() * 1000.0
            r_stop = await _signed_http(
                hc,
                "POST",
                f"/api/voice/jobs/{origin_job}/escalate-hold",
                tenant_id=tenant_id,
                user_id=sup_user,
                device_id=sup_device,
                device_secret_hex=sup_secret,
                json_body={
                    "escalation_seq": 1,
                    "hold_tier": "HAZARD_TERMINAL",
                    "reported_site_id": "site-ovh-stg",
                    "reported_asset_id": "asset-cv101",
                    "scope_provenance": "explicit",
                    "reason": "push_dropped_watchdog_test",
                },
                extra_headers={"X-Mira-Roles": "supervisor"},
            )
            assert r_stop.status_code == 200, r_stop.text

            # SQLite WAL ledger watchdog MUST catch the hold within <500 ms!
            poll_deadline = time.monotonic() + 0.50
            post = await worker.call("stats")
            while (
                time.monotonic() < poll_deadline
                and not (
                    post["is_hold_suppressed"]
                    and not post["audio_output_enabled"]
                    and not post["sink_attached"]
                )
            ):
                await asyncio.sleep(0.01)
                post = await worker.call("stats")

            assert post["is_hold_suppressed"] is True, f"Watchdog failed to silence: {post}"
            assert post["audio_output_enabled"] is False
            assert post["sink_attached"] is False

            stop_to_silenced_ms = post["silenced_at_ms"] - stop_sent_at_ms
            stop_to_last_frame_ms = post["last_audio_frame_at_ms"] - stop_sent_at_ms
            print(
                f"\n[OVH-2PROC-WAL-WATCHDOG] push-dropped fallback -> worker silenced: "
                f"silenced_delta={stop_to_silenced_ms:.2f} ms, "
                f"last_audio_frame_delta={stop_to_last_frame_ms:.2f} ms"
            )
            assert stop_to_silenced_ms < 500.0
            assert stop_to_last_frame_ms < 500.0

            # Stays silent through reconnect
            cutoff_frames = post["frames_captured"]
            reconn = await worker.call("simulate_reconnect")
            assert reconn["reopened"] is False
            assert reconn["audio_output_enabled"] is False
            await asyncio.sleep(0.12)
            assert (await worker.call("stats"))["frames_captured"] == cutoff_frames
            assert reconn["outbound_blocked"] == []
    finally:
        if worker is not None:
            await worker.shutdown()
        _stop_process(api_proc)


# ---------------------------------------------------------------------------
# Test 3: Internal Control Auth (401/403) & Monotonic job_hold Invariant
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ovh_two_process_internal_control_auth_and_monotonic_job_hold(
    tmp_path: Path,
) -> None:
    """Prove internal control endpoints fail closed (401/403) and job_hold stays monotonic."""
    db_path = tmp_path / "state_auth.db"
    api_port = _find_free_port()
    worker_ctrl_port = _find_free_port()

    tenant_id = "tenant-ovh-auth"
    tech_user, tech_device, tech_secret = "tech-auth", "pixel-9a-auth", "ee" * 32
    sup_user, sup_device, sup_secret = "sup-auth", "tablet-sup-auth", "ff" * 32

    api_proc = await _start_api_process(
        db_path=db_path,
        api_port=api_port,
        control_url=f"http://127.0.0.1:{worker_ctrl_port}",
        control_secret=TEST_CONTROL_SECRET,
    )
    worker: Optional[WorkerProcessHandle] = None
    try:
        async with httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{api_port}", timeout=5.0
        ) as hc, httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{worker_ctrl_port}", timeout=5.0
        ) as wc:
            origin_job, target_sess = await _bootstrap_two_jobs(
                hc,
                tenant_id=tenant_id,
                tech_user=tech_user,
                tech_device=tech_device,
                tech_secret=tech_secret,
                sup_user=sup_user,
                sup_device=sup_device,
                sup_secret=sup_secret,
            )
            worker = await _start_worker_process(
                db_path=db_path,
                api_port=api_port,
                worker_control_port=worker_ctrl_port,
                control_secret=TEST_CONTROL_SECRET,
                attempt_id=target_sess["attempt_id"],
                session_id=target_sess["session_id"],
                tenant_id=tenant_id,
                user_id=tech_user,
                device_id=tech_device,
                job_id=target_sess["job_id"],
                room_name=target_sess["grant"]["room_name"],
            )

            # 1. Worker health check succeeds & reports active_sessions == 1
            r_health = await wc.get("/internal/livekit/health")
            assert r_health.status_code == 200
            assert r_health.json() == {"status": "ok", "active_sessions": 1}

            # 2. /internal/livekit/suppress rejects missing/wrong secret with 401/403
            suppress_body = {
                "tenant_id": tenant_id,
                "job_id": target_sess["job_id"],
                "reason": "unauth_attempt",
            }
            r_no_sec = await wc.post("/internal/livekit/suppress", json=suppress_body)
            assert r_no_sec.status_code in (401, 403)
            r_bad_sec = await wc.post(
                "/internal/livekit/suppress",
                json=suppress_body,
                headers={"x-mira-control-secret": "wrong-secret"},
            )
            assert r_bad_sec.status_code in (401, 403)

            # /internal/livekit/sheet-ack-granted rejects missing/wrong secret
            ack_body = {
                "tenant_id": tenant_id,
                "job_id": target_sess["job_id"],
                "session_id": target_sess["session_id"],
            }
            assert (
                await wc.post("/internal/livekit/sheet-ack-granted", json=ack_body)
            ).status_code in (401, 403)
            assert (
                await wc.post(
                    "/internal/livekit/sheet-ack-granted",
                    json=ack_body,
                    headers={"x-mira-control-secret": "wrong-secret"},
                )
            ).status_code in (401, 403)

            # 3. API /internal/field/broadcast rejects missing/wrong secret with 401/403
            bcast_body = {
                "tenant_id": tenant_id,
                "job_id": target_sess["job_id"],
                "message": {"type": "snapshot"},
            }
            assert (
                await hc.post("/internal/field/broadcast", json=bcast_body)
            ).status_code in (401, 403)
            assert (
                await hc.post(
                    "/internal/field/broadcast",
                    json=bcast_body,
                    headers={"x-mira-control-secret": "wrong-secret"},
                )
            ).status_code in (401, 403)
            r_bcast_ok = await hc.post(
                "/internal/field/broadcast",
                json=bcast_body,
                headers={"x-mira-control-secret": TEST_CONTROL_SECRET},
            )
            assert r_bcast_ok.status_code == 200
            assert r_bcast_ok.json()["status"] == "ok"

            # 4. Monotonic job_hold invariant: direct job_hold on origin_job CANNOT be
            #    cleared by supervisor external-latch/clear even after moving to clean asset!
            r_esc = await _signed_http(
                hc,
                "POST",
                f"/api/voice/jobs/{origin_job}/escalate-hold",
                tenant_id=tenant_id,
                user_id=sup_user,
                device_id=sup_device,
                device_secret_hex=sup_secret,
                json_body={
                    "escalation_seq": 1,
                    "hold_tier": "HAZARD_TERMINAL",
                    "reported_site_id": "site-ovh-stg",
                    "reported_asset_id": "asset-cv101",
                    "scope_provenance": "explicit",
                    "reason": "direct_job_hold_test",
                },
                extra_headers={"X-Mira-Roles": "supervisor"},
            )
            assert r_esc.status_code == 200
            esc_snap = r_esc.json()["snapshot"]
            assert esc_snap["job_hold"] == "HAZARD_TERMINAL"

            # Reassign origin_job to a clean asset-clean-303
            r_res = await _signed_http(
                hc,
                "POST",
                f"/api/voice/jobs/{origin_job}/lease/reserve",
                tenant_id=tenant_id,
                user_id=sup_user,
                device_id=sup_device,
                device_secret_hex=sup_secret,
                json_body={},
                extra_headers={"X-Mira-Roles": "supervisor"},
            )
            assert r_res.status_code == 200
            r_op = await _signed_http(
                hc,
                "POST",
                f"/api/voice/jobs/{origin_job}/operations",
                tenant_id=tenant_id,
                user_id=sup_user,
                device_id=sup_device,
                device_secret_hex=sup_secret,
                json_body={
                    "operation_id": f"op-origin-clean-{uuid.uuid4().hex[:8]}",
                    "kind": "correct_equipment",
                    "expected_revision": int(esc_snap["job_revision"]),
                    "submitted_asset_id": "asset-cv101",
                    "submitted_asset_epoch": int(esc_snap["asset_epoch"]),
                    "submitted_fact_epoch": int(esc_snap["fact_epoch"]),
                    "lease_epoch": int(r_res.json()["lease_epoch"]),
                    "payload": {"new_asset_id": "asset-clean-303"},
                },
                extra_headers={"X-Mira-Roles": "supervisor"},
            )
            assert r_op.status_code == 200

            r_get = await _signed_http(
                hc,
                "GET",
                f"/api/voice/jobs/{origin_job}",
                tenant_id=tenant_id,
                user_id=sup_user,
                device_id=sup_device,
                device_secret_hex=sup_secret,
                extra_headers={"X-Mira-Roles": "supervisor"},
            )
            assert r_get.status_code == 200
            origin_clean = r_get.json()

            # Supervisor calls external-latch/clear on origin_job -> MUST NOT clear job_hold!
            r_clr = await _signed_http(
                hc,
                "POST",
                f"/api/voice/jobs/{origin_job}/external-latch/clear",
                tenant_id=tenant_id,
                user_id=sup_user,
                device_id=sup_device,
                device_secret_hex=sup_secret,
                json_body={
                    "expected_external_latch_version": int(origin_clean["external_latch_version"]),
                    "reason": "attempt_to_clear_direct_job_hold",
                },
                extra_headers={"X-Mira-Roles": "supervisor"},
            )
            assert r_clr.status_code == 200
            after_clr = r_clr.json()
            assert after_clr["job_hold"] == "HAZARD_TERMINAL"
            assert after_clr["effective_hold"] == "HAZARD_TERMINAL"
    finally:
        if worker is not None:
            await worker.shutdown()
        _stop_process(api_proc)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--db-path", required=True)
    parser.add_argument("--attempt-id", required=True)
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--tenant-id", required=True)
    parser.add_argument("--user-id", required=True)
    parser.add_argument("--device-id", required=True)
    parser.add_argument("--job-id", required=True)
    parser.add_argument("--room-name", required=True)
    parsed = parser.parse_args()
    if parsed.worker:
        _run_worker_subprocess(parsed)
