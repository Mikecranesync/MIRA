"""Offline $0 end-to-end tests for the LiveKit Service Manager GS10 passdown job.

Covers the complete vertical slice plus regression reproductions for all backend Codex findings:
- Pinned SDK (`livekit-agents[google]~=1.9.6`) offline worker startup (zero live connection).
- Complete GS10 job: responsive async lookup, same-phone verified OEM page + unsaved draft,
  model correction clearing old citations & invalidating prior approvals, 409 stale approval,
  and exact single save on confirmation.
- P0-01: Job authorization denies a second enrolled technician in the same tenant (0 writes,
  0 snapshot disclosure) across Stop, Confirm, and Correct-Model.
- P0-02: Source-pinned GS10 1st Ed. Rev B digests, strict negation (`GS20 not GS10`),
  conflict abstention, unknown-model fault non-bleed (`GS99 F0001`), and fault/topic
  abstention (`GS10 undervoltage`).
- P0-03: Idempotent `correct_equipment` and `/correct-model` replay after save keeps 1
  observation and stable draft revision/digest.
- P0-04: Reconnect invalidates durable lookup generation; uncooperative lookup invoked through
  the registered SDK `@function_tool()` is rejected at commit and broadcast.
- P0-05: Stop cuts playback FIRST (even with slow lookup) and keeps independent emergency
  audio ingress active for offline PCM emergency audio across UI/REST/spoken Stop and
  reconnect, with ZERO subsequent playback audio.
- P0-07: Model correction retires obsolete confirmed passdown observations from active snapshots
  and shift/management report previews while preserving audit history separately.
- P1-08: Registered SDK `record_private_note` tool enforces explicit private-note intent
  outside the model and blocks wrong-tool writes during passdown draft requests (0 writes).
"""

from __future__ import annotations

import asyncio
import json
import math
import socket
import struct
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mira_voice.db import init_db
from mira_voice.integrated.auth import (
    IntegratedAuthContext,
    IntegratedDeviceRegistry,
    compute_device_request_signature,
)
from mira_voice.integrated.budget import IntegratedBudgetGuard
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.livekit_agent import (
    GeminiLiveConfig,
    LiveKitCallContext,
    LiveKitSessionBroker,
    MiraLiveKitAgentSession,
    build_livekit_entrypoint,
)
from mira_voice.integrated.passdown_catalog import (
    COMPETITION_OEM_MANIFEST_SHA256,
    GS10_REV_B_CH4_PDF_SHA256,
    GS10_REV_B_CH6_PDF_SHA256,
    compute_offline_page_digest,
    match_manual_citations,
)
from mira_voice.integrated.router import IntegratedAppState, create_integrated_router
from mira_voice.integrated.schema import init_integrated_db
from mira_voice.integrated.sessions import IntegratedSessionService
from mira_voice.integrated.ws_field import ConnectedFieldClient, IntegratedFieldBroker
from mira_voice.interfaces import SafetyTier
from mira_voice.oem_knowledge import OEMKnowledgeStore

TENANT = "tenant-gs10"
USER = "tech-mike"
DEVICE = "pixel-gs10-dev"
SECRET_HEX = "ab" * 32
SITE = "plant-north"
ASSET = "conv-gs10-drive-1"

USER_2 = "tech-intruder"
DEVICE_2 = "pixel-other-dev"
SECRET_HEX_2 = "cd" * 32


@pytest.fixture(autouse=True)
def block_outbound_network(monkeypatch: pytest.MonkeyPatch) -> None:
    """Guarantee $0 offline execution: any non-loopback outbound socket attempt fails fast."""

    def _blocked_connect(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("NETWORK_BLOCKED_IN_OFFLINE_TEST")

    monkeypatch.setattr(socket, "create_connection", _blocked_connect)


class _FakeFieldWS:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_json(self, payload: dict[str, Any]) -> None:
        self.sent.append(payload)


class _FakeRoom:
    def __init__(self, room_name: str = "osm_att_gs10") -> None:
        self.room_name = room_name
        self.published: list[tuple[str, bytes]] = []
        self.disconnected: list[str] = []

    async def publish_data(self, topic: str, payload: bytes, *, reliable: bool = True) -> None:
        del reliable
        self.published.append((topic, payload))

    async def disconnect(self, reason: str = "normal") -> None:
        self.disconnected.append(reason)


class _LocalPCMRealtimeAudio:
    """In-memory 440 Hz PCM audio pump proving immediate Stop cut-off and active input."""

    def __init__(self) -> None:
        self.audio_output_enabled = True
        self.audio_input_enabled = True
        self.interrupt_calls = 0
        self.clear_audio_calls = 0
        self.spoken_messages: list[str] = []
        self.emitted_pcm_frames: list[bytes] = []
        self.playing = False
        self.events: list[str] = []

    def set_audio_output_enabled(self, enabled: bool) -> None:
        self.audio_output_enabled = bool(enabled)
        if not self.audio_output_enabled:
            self.playing = False
        self.events.append(f"output:{self.audio_output_enabled}")

    def set_audio_input_enabled(self, enabled: bool) -> None:
        self.audio_input_enabled = bool(enabled)
        self.events.append(f"input:{self.audio_input_enabled}")

    async def interrupt(self, *, force: bool = True) -> None:
        del force
        self.interrupt_calls += 1
        self.playing = False
        self.events.append("interrupt")

    async def clear_audio(self) -> None:
        self.clear_audio_calls += 1
        self.playing = False
        self.events.append("clear_audio")

    async def say(self, text: str, *, allow_interruptions: bool = True) -> None:
        del allow_interruptions
        if not self.audio_output_enabled:
            return
        self.spoken_messages.append(text)
        self.emit_440hz_frame()

    async def send_image_frame(
        self, jpeg_bytes: bytes, *, source: str = "live", metadata: Optional[dict[str, Any]] = None
    ) -> None:
        del jpeg_bytes, source, metadata

    def emit_440hz_frame(self, samples: int = 160, sample_rate: int = 16000) -> bool:
        if not self.audio_output_enabled:
            self.playing = False
            return False
        self.playing = True
        frame = b"".join(
            struct.pack("<h", int(12000 * math.sin(2.0 * math.pi * 440.0 * i / sample_rate)))
            for i in range(samples)
        )
        self.emitted_pcm_frames.append(frame)
        return True


def _make_pcm_marker(tag: str) -> bytes:
    """Encode deterministic offline PCM-like frame bytes tagged with an utterance marker."""
    header = tag.encode("utf-8")
    return struct.pack("<I", len(header)) + header + (b"\x01\x00" * 80)


def _decode_pcm_marker(pcm: bytes) -> Optional[str]:
    if len(pcm) < 4:
        return None
    length = struct.unpack("<I", pcm[:4])[0]
    if length <= 0 or 4 + length > len(pcm):
        return None
    try:
        return pcm[4 : 4 + length].decode("utf-8")
    except UnicodeDecodeError:
        return None


def _build_env(
    tmp_path: Path,
    *,
    emergency_audio_transcriber: Any = _decode_pcm_marker,
    lookup_hook: Any = None,
) -> dict[str, Any]:
    db_path = tmp_path / "gs10_passdown.db"
    conn = init_db(db_path)
    init_integrated_db(conn)

    now = datetime(2026, 12, 22, 12, 0, 0, tzinfo=timezone.utc)
    devices = IntegratedDeviceRegistry(conn)
    devices.enroll_device(
        tenant_id=TENANT,
        user_id=USER,
        device_id=DEVICE,
        device_secret_hex=SECRET_HEX,
    )
    devices.enroll_device(
        tenant_id=TENANT,
        user_id=USER_2,
        device_id=DEVICE_2,
        device_secret_hex=SECRET_HEX_2,
    )
    ledger = IntegratedLedger(conn, clock=lambda: now)
    budget = IntegratedBudgetGuard(conn, clock=lambda: now)
    sessions = IntegratedSessionService(
        conn,
        ledger=ledger,
        budget_guard=budget,
        hmac_secret=b"offline-gs10-test-secret-32bytes",
        integrated_enabled=True,
        offline_only=True,
        voice_transport="livekit",
        clock=lambda: now,
    )
    field_broker = IntegratedFieldBroker(
        ledger=ledger,
        sessions=sessions,
        hmac_secret=b"offline-gs10-test-secret-32bytes",
        clock=lambda: now,
        conn=conn,
    )
    livekit_broker = LiveKitSessionBroker()
    oem_store = OEMKnowledgeStore()

    job = ledger.create_job(
        tenant_id=TENANT,
        owner_user_id=USER,
        site_id=SITE,
        asset_id=ASSET,
        job_id="ijob_gs10_001",
    )
    job_id = str(job["job"])
    session_id = "isess_gs10_001"
    attempt_id = "iatt_gs10_001"

    field_ws = _FakeFieldWS()
    field_client = ConnectedFieldClient(
        websocket=field_ws,  # type: ignore[arg-type]
        session_id=session_id,
        attempt_id=attempt_id,
        tenant_id=TENANT,
        user_id=USER,
        device_id=DEVICE,
        job_id=job_id,
    )

    def _grant_sheet_ack() -> None:
        snap_cur = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id, session_id=session_id)
        field_client.server_lease_expires_at_ms = int(now.timestamp() * 1000) + 60_000
        field_client.acked_watermarks = (
            int(snap_cur["safety_version"]),
            int(snap_cur["site_hold_version"]),
            int(snap_cur["asset_hold_version"]),
            int(snap_cur["external_latch_version"]),
            int(snap_cur["correction_fence_version"]),
            int(snap_cur["lease_epoch"]),
            int(snap_cur["asset_epoch"]),
            int(snap_cur["fact_epoch"]),
        )

    _grant_sheet_ack()
    field_broker._clients[session_id] = field_client

    realtime = _LocalPCMRealtimeAudio()
    room = _FakeRoom(f"osm_{attempt_id}")
    agent = MiraLiveKitAgentSession(
        config=GeminiLiveConfig(offline_only=True),
        call=LiveKitCallContext(
            attempt_id=attempt_id,
            session_id=session_id,
            tenant_id=TENANT,
            user_id=USER,
            device_id=DEVICE,
            job_id=job_id,
            room_name=room.room_name,
        ),
        ledger=ledger,
        field_broker=field_broker,
        oem_store=oem_store,
        realtime=realtime,
        room=room,
        livekit_broker=livekit_broker,
        emergency_audio_transcriber=emergency_audio_transcriber,
        lookup_hook=lookup_hook,
    )
    livekit_broker.register_session(agent)

    app = FastAPI()
    state = IntegratedAppState(
        devices=devices,
        ledger=ledger,
        budget=budget,
        sessions=sessions,
        field_broker=field_broker,
        livekit_broker=livekit_broker,
        oem_store=oem_store,
    )
    app.include_router(create_integrated_router(state))
    client = TestClient(app)

    return {
        "conn": conn,
        "devices": devices,
        "ledger": ledger,
        "field_broker": field_broker,
        "grant_sheet_ack": _grant_sheet_ack,
        "livekit_broker": livekit_broker,
        "oem_store": oem_store,
        "field_ws": field_ws,
        "realtime": realtime,
        "room": room,
        "agent": agent,
        "client": client,
        "job_id": job_id,
        "session_id": session_id,
        "attempt_id": attempt_id,
    }


def _signed_request(
    client: TestClient,
    method: str,
    path: str,
    body: dict[str, Any],
    *,
    user_id: str = USER,
    device_id: str = DEVICE,
    secret_hex: str = SECRET_HEX,
    roles: str = "technician",
) -> Any:
    raw = json.dumps(body, separators=(",", ":")).encode("utf-8")
    nonce = f"n_{uuid.uuid4().hex[:12]}"
    sig = compute_device_request_signature(
        device_secret_hex=secret_hex,
        method=method,
        path=path,
        nonce=nonce,
        body_bytes=raw,
    )
    headers = {
        "Content-Type": "application/json",
        "X-Mira-Tenant-Id": TENANT,
        "X-Mira-User-Id": user_id,
        "X-Mira-Device-Id": device_id,
        "X-Mira-Roles": roles,
        "X-Mira-Site-Id": SITE,
        "X-Mira-Device-Nonce": nonce,
        "X-Mira-Device-Signature": sig,
    }
    return client.request(method, path, content=raw, headers=headers)


async def _async_signed_request(
    client: TestClient,
    method: str,
    path: str,
    body: dict[str, Any],
    *,
    user_id: str = USER,
    device_id: str = DEVICE,
    secret_hex: str = SECRET_HEX,
    roles: str = "technician",
) -> Any:
    return await asyncio.to_thread(
        _signed_request,
        client,
        method,
        path,
        body,
        user_id=user_id,
        device_id=device_id,
        secret_hex=secret_hex,
        roles=roles,
    )


def _count_observations(conn: Any, job_id: str, *, active_only: bool = False) -> int:
    sql = "SELECT COUNT(*) AS cnt FROM integrated_observations WHERE tenant_id = ? AND job_id = ?"
    if active_only:
        sql += " AND status != 'retired'"
    row = conn.execute(sql + ";", (TENANT, job_id)).fetchone()
    return int(row["cnt"])


# ---------------------------------------------------------------------------
# 1. Pinned SDK offline worker startup (no live service connection)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pinned_sdk_worker_starts_offline_without_live_connection(tmp_path: Path) -> None:
    """Prove the worker imports & wires pinned livekit-agents 1.9.6 offline at $0."""
    import livekit.agents as lk_agents
    import livekit.plugins.google.realtime as lk_google_rt

    # pyproject.toml pins `livekit-agents[google]~=1.9.6`; verify tested 1.9.6 or staging 1.9.7.
    ver_parts = tuple(int(p) for p in str(lk_agents.__version__).split(".")[:3])
    assert ver_parts in {(1, 9, 6), (1, 9, 7)}
    assert hasattr(lk_google_rt, "RealtimeModel")

    env = _build_env(tmp_path)
    captured: dict[str, Any] = {}

    class _OfflineAgentSession:
        def __init__(self, **kwargs: Any) -> None:
            captured["session_kwargs"] = kwargs
            self.output = type("Out", (), {"set_audio_enabled": lambda self, v: None})()
            self.input = type("In", (), {"set_audio_enabled": lambda self, v: None})()

        async def start(self, **kwargs: Any) -> None:
            captured["started"] = kwargs

    class _OfflineCtx:
        def __init__(self) -> None:
            self.connected = False
            meta = json.dumps(
                {
                    "attempt_id": env["attempt_id"],
                    "session_id": env["session_id"],
                    "tenant_id": TENANT,
                    "user_id": USER,
                    "device_id": DEVICE,
                    "job_id": env["job_id"],
                }
            )
            self.room = type(
                "OfflineRoom",
                (),
                {
                    "name": f"osm_{env['attempt_id']}",
                    "metadata": meta,
                    "remote_participants": {},
                    "on": lambda self, evt, cb: None,
                },
            )()

        async def connect(self) -> None:
            self.connected = True

    def _pinned_sdk_importer() -> dict[str, Any]:
        from livekit import rtc
        from livekit.agents import Agent, function_tool
        from livekit.agents.voice import VoiceActivityVideoSampler, room_io
        from livekit.plugins.google.realtime import RealtimeModel

        return {
            "Agent": Agent,
            "AgentSession": _OfflineAgentSession,
            "RoomOptions": room_io.RoomOptions,
            "room_io": room_io,
            "rtc": rtc,
            "VoiceActivityVideoSampler": VoiceActivityVideoSampler,
            "RealtimeModel": RealtimeModel,
            "function_tool": function_tool,
        }

    entrypoint = build_livekit_entrypoint(
        config=GeminiLiveConfig(
            offline_only=True,
            api_key="offline-fake-key-never-sent",
        ),
        ledger=env["ledger"],
        field_broker=env["field_broker"],
        oem_store=env["oem_store"],
        livekit_broker=env["livekit_broker"],
        _livekit_importer=_pinned_sdk_importer,
    )

    ctx = _OfflineCtx()
    orchestrator = await entrypoint(ctx)
    assert ctx.connected is True
    assert isinstance(orchestrator, MiraLiveKitAgentSession)
    agent = captured["started"]["agent"]
    assert len(agent.tools) == 9
    assert set(orchestrator.registered_tools.keys()) == {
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
    await orchestrator.close(end_reason="offline_startup_verified")


# ---------------------------------------------------------------------------
# 2. Complete GS10 job: responsive lookup -> correction -> stale 409 -> single save
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_complete_gs10_job_responsive_lookup_correction_stale_rejection_and_single_save(
    tmp_path: Path,
) -> None:
    env = _build_env(tmp_path)
    agent: MiraLiveKitAgentSession = env["agent"]
    ledger: IntegratedLedger = env["ledger"]
    client: TestClient = env["client"]
    conn = env["conn"]
    job_id = env["job_id"]

    gate = await agent.on_user_transcript(
        "Find the right GS10 manual page and draft my passdown.", is_final=True
    )
    assert gate.allowed is True

    lookup_started = asyncio.Event()
    release_lookup = asyncio.Event()

    async def _slow_lookup(_q: str, _m: Optional[str]) -> None:
        lookup_started.set()
        await release_lookup.wait()

    gen1, task = await agent.start_manual_lookup_and_draft(
        "Find the right GS10 manual page and draft my passdown.",
        lookup_fn=_slow_lookup,
    )
    await lookup_started.wait()
    assert gen1 == 1

    # Conversation stays responsive while lookup is in progress.
    mid_turn = await agent.on_user_transcript(
        "Still here while you check the GS10 manual.", is_final=True
    )
    assert mid_turn.allowed is True
    assert mid_turn.action == "allowed"
    assert ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["lookup_status"] == "searching"
    assert _count_observations(conn, job_id) == 0

    release_lookup.set()
    staged_res = await task
    assert staged_res["status"] == "draft_ready"
    assert staged_res["saved"] is False

    # Verify grounded 1st Ed. Rev B GS10 citation + offline digest-verified page + unsaved draft.
    snap1 = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert snap1["lookup_status"] == "ready"
    assert len(snap1["citations"]) >= 1
    top_cit = snap1["citations"][0]
    assert "GS10" in top_cit["model"]
    assert "1st Ed., Rev B" in top_cit["edition"]
    assert top_cit["pdfSha256"] in {GS10_REV_B_CH6_PDF_SHA256, GS10_REV_B_CH4_PDF_SHA256}
    assert top_cit["offlinePage"]["contentDigest"] == compute_offline_page_digest(
        top_cit["offlinePage"]
    )
    draft1 = snap1["passdown_draft"]
    assert draft1 is not None
    assert draft1["saved"] is False
    assert _count_observations(conn, job_id) == 0

    # Tech corrects the model to verified ABB ACS150 F0001 -> old GS10 citation removed!
    corr_res = await agent.correct_equipment_model(
        "ABB ACS150 F0001", context_note="Nameplate actually reads ABB ACS150 showing F0001"
    )
    assert corr_res["status"] == "draft_ready"
    assert corr_res["saved"] is False

    snap2 = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert all("GS10" not in c["model"] for c in snap2["citations"])
    assert any("ACS150" in c["model"] for c in snap2["citations"])
    assert snap2["citations"][0]["pdfSha256"] == COMPETITION_OEM_MANIFEST_SHA256
    draft2 = snap2["passdown_draft"]
    assert draft2 is not None
    assert draft2["draft_revision"] == draft1["draft_revision"] + 1
    assert draft2["draft_digest"] != draft1["draft_digest"]
    assert draft2["prior_approval_invalidated"] is True
    assert _count_observations(conn, job_id) == 0

    # Stale approval of old GS10 draft MUST fail 409 STALE_DRAFT_APPROVAL with 0 saves.
    stale_resp = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": draft1["draft_id"],
            "draft_revision": draft1["draft_revision"],
            "draft_digest": draft1["draft_digest"],
        },
    )
    assert stale_resp.status_code == 409
    assert stale_resp.json()["detail"] == "STALE_DRAFT_APPROVAL"
    assert _count_observations(conn, job_id) == 0

    # Exact current draft confirmation saves EXACTLY ONCE.
    ok_resp = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": draft2["draft_id"],
            "draft_revision": draft2["draft_revision"],
            "draft_digest": draft2["draft_digest"],
        },
    )
    assert ok_resp.status_code == 200
    ok_body = ok_resp.json()
    assert ok_body["saved"] is True
    assert ok_body["already_saved"] is False
    assert _count_observations(conn, job_id) == 1

    # Duplicate confirm of same exact draft is idempotent (still 1 row).
    dup_resp = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": draft2["draft_id"],
            "draft_revision": draft2["draft_revision"],
            "draft_digest": draft2["draft_digest"],
        },
    )
    assert dup_resp.status_code == 200
    assert dup_resp.json()["already_saved"] is True
    assert dup_resp.json()["obs_id"] == ok_body["obs_id"]
    assert _count_observations(conn, job_id) == 1


# ---------------------------------------------------------------------------
# 3. P0-01: Job authorization denies second enrolled technician in same tenant
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_01_second_enrolled_technician_denied_with_zero_writes_or_snapshot_leak(
    tmp_path: Path,
) -> None:
    env = _build_env(tmp_path)
    agent: MiraLiveKitAgentSession = env["agent"]
    ledger: IntegratedLedger = env["ledger"]
    client: TestClient = env["client"]
    conn = env["conn"]
    job_id = env["job_id"]

    await agent.stage_passdown_draft("Find the right GS10 manual page and draft my passdown.")
    owner_snap = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    owner_draft = owner_snap["passdown_draft"]
    assert owner_draft is not None

    # Second enrolled technician in the SAME tenant with NO grant on job_id:
    # 1. Stop playback -> 403 JOB_ACCESS_DENIED, no snapshot leak, playback_stopped stays False
    stop_resp = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/stop-playback",
        {"reason": "unauthorized_stop"},
        user_id=USER_2,
        device_id=DEVICE_2,
        secret_hex=SECRET_HEX_2,
    )
    assert stop_resp.status_code == 403
    assert stop_resp.json()["detail"] == "JOB_ACCESS_DENIED"
    assert "snapshot" not in stop_resp.json()
    assert "GS10" not in stop_resp.text
    assert ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["playback_stopped"] is False

    # 2. Confirm owner's draft -> 403 JOB_ACCESS_DENIED, 0 observations written
    confirm_resp = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": owner_draft["draft_id"],
            "draft_revision": owner_draft["draft_revision"],
            "draft_digest": owner_draft["draft_digest"],
        },
        user_id=USER_2,
        device_id=DEVICE_2,
        secret_hex=SECRET_HEX_2,
    )
    assert confirm_resp.status_code == 403
    assert confirm_resp.json()["detail"] == "JOB_ACCESS_DENIED"
    assert "snapshot" not in confirm_resp.json()
    assert _count_observations(conn, job_id) == 0

    # 3. Correct model -> 403 JOB_ACCESS_DENIED, draft revision untouched, no snapshot leak
    corr_resp = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/correct-model",
        {"model": "ABB ACS150 F0001"},
        user_id=USER_2,
        device_id=DEVICE_2,
        secret_hex=SECRET_HEX_2,
    )
    assert corr_resp.status_code == 403
    assert corr_resp.json()["detail"] == "JOB_ACCESS_DENIED"
    assert "snapshot" not in corr_resp.json()
    after_snap = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert after_snap["passdown_draft"]["draft_revision"] == owner_draft["draft_revision"]
    assert after_snap["passdown_draft"]["saved"] is False


# ---------------------------------------------------------------------------
# 4. P0-02: Strict OEM manual grounding, negation, conflict, and fault abstention
# ---------------------------------------------------------------------------


def test_p0_02_strict_oem_grounding_negation_conflict_and_fault_abstention() -> None:
    import hashlib

    oem = OEMKnowledgeStore()
    fixture_path = Path(__file__).resolve().parents[1] / "fixtures" / "oem_summaries_public.json"
    assert hashlib.sha256(fixture_path.read_bytes()).hexdigest() == COMPETITION_OEM_MANIFEST_SHA256

    # 1. Unknown model with familiar fault code (`GS99 F0001`) MUST NOT leak ACS150 or PF525
    lbl, cits, ok = match_manual_citations(oem, "GS99 F0001")
    assert ok is False
    assert cits == []
    assert "GS99" in lbl

    # 2. Negated model (`GS20 not GS10`) MUST NOT select GS10 (and GS20 abstains honestly)
    lbl2, cits2, ok2 = match_manual_citations(oem, "GS20 not GS10")
    assert ok2 is False
    assert cits2 == []
    assert "GS20" in lbl2
    assert "GS10" not in lbl2

    # 3. Negated old model + verified new model (`ABB ACS150 F0001 not GS10`) selects ACS150
    lbl3, cits3, ok3 = match_manual_citations(oem, "ABB ACS150 F0001 not GS10")
    assert ok3 is True
    assert len(cits3) >= 1
    assert all("ACS150" in c.model for c in cits3)

    # 4. Known model + unverified fault (`GS10 undervoltage`) MUST abstain (never return OC/CE10)
    lbl4, cits4, ok4 = match_manual_citations(oem, "GS10 undervoltage")
    assert ok4 is False
    assert cits4 == []
    assert "GS10" in lbl4

    # 5. Conflicting positive models (`GS10 and ABB ACS150`) MUST abstain
    lbl5, cits5, ok5 = match_manual_citations(oem, "GS10 and ABB ACS150")
    assert ok5 is False
    assert cits5 == []
    assert "Conflicting" in lbl5

    # 6. Verified GS10 CE10 returns exact Issue #2777 pinned 1st Ed. Rev B ch6.pdf p. 6-8
    lbl6, cits6, ok6 = match_manual_citations(oem, "GS10 CE10 modbus timeout")
    assert ok6 is True
    assert "GS10" in lbl6
    assert cits6[0].revision == "1st Ed., Rev B"
    assert cits6[0].publication_id == "GS10-M"
    assert cits6[0].page_number == 8
    assert "ch6.pdf#page=8" in cits6[0].official_public_url


# ---------------------------------------------------------------------------
# 5. P0-03: Correction replay after save is atomic & idempotent (1 observation)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_03_correction_replay_after_save_is_idempotent_single_observation(
    tmp_path: Path,
) -> None:
    env = _build_env(tmp_path)
    agent: MiraLiveKitAgentSession = env["agent"]
    ledger: IntegratedLedger = env["ledger"]
    client: TestClient = env["client"]
    conn = env["conn"]
    job_id = env["job_id"]

    await agent.stage_passdown_draft("Find the right GS10 manual page and draft my passdown.")
    snap1 = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert snap1["passdown_draft"]["draft_revision"] == 1

    # Reserve correction lease so signed REST `correct_equipment` executes.
    lease_resp = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/lease/reserve",
        {"peer_session_ids": []},
    )
    assert lease_resp.status_code == 200
    lease_epoch = int(lease_resp.json()["lease_epoch"])

    op_body = {
        "operation_id": "op_corr_replay_exact_001",
        "kind": "correct_equipment",
        "expected_revision": int(snap1["job_revision"]),
        "submitted_asset_id": str(snap1["asset_id"]),
        "submitted_asset_epoch": int(snap1["asset_epoch"]),
        "submitted_fact_epoch": int(snap1["fact_epoch"]),
        "lease_epoch": lease_epoch,
        "payload": {"model": "ABB ACS150 F0001"},
    }
    corr1 = await _async_signed_request(
        client, "POST", f"/api/voice/jobs/{job_id}/operations", op_body
    )
    assert corr1.status_code == 200
    corr1_snap = corr1.json()["snapshot"]
    # Atomic update in single transaction: draft rev increments ONCE (1 -> 2), never double-bumped.
    draft_after_corr = corr1_snap["passdown_draft"]
    assert draft_after_corr["draft_revision"] == 2
    assert draft_after_corr["saved"] is False
    assert any("ACS150" in c["model"] for c in corr1_snap["citations"])

    # Confirm & save rev 2 -> exactly 1 observation.
    confirm_resp = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": draft_after_corr["draft_id"],
            "draft_revision": draft_after_corr["draft_revision"],
            "draft_digest": draft_after_corr["draft_digest"],
        },
    )
    assert confirm_resp.status_code == 200
    assert _count_observations(conn, job_id) == 1

    # Replay the IDENTICAL correction operation after save -> MUST NOT restage rev 3!
    replay_resp = await _async_signed_request(
        client, "POST", f"/api/voice/jobs/{job_id}/operations", op_body
    )
    assert replay_resp.status_code == 200
    assert replay_resp.json().get("deduplicated") is True

    snap_after_replay = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert snap_after_replay["passdown_draft"]["draft_revision"] == 2
    assert snap_after_replay["passdown_draft"]["draft_digest"] == draft_after_corr["draft_digest"]
    assert snap_after_replay["passdown_draft"]["saved"] is True
    assert _count_observations(conn, job_id) == 1

    # Re-confirming rev 2 still yields the single original observation (never 2).
    confirm_again = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": draft_after_corr["draft_id"],
            "draft_revision": draft_after_corr["draft_revision"],
            "draft_digest": draft_after_corr["draft_digest"],
        },
    )
    assert confirm_again.status_code == 200
    assert confirm_again.json()["already_saved"] is True
    assert _count_observations(conn, job_id) == 1


# ---------------------------------------------------------------------------
# 6. P0-04: Uncooperative lookup via registered SDK tool discarded after reconnect
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_04_uncooperative_sdk_tool_lookup_discarded_after_reconnect(
    tmp_path: Path,
) -> None:
    env = _build_env(tmp_path)
    lookup_entered = asyncio.Event()
    allow_late_finish = asyncio.Event()

    async def _uncooperative_lookup(_q: str, _m: Optional[str]) -> None:
        lookup_entered.set()
        # Simulate an uncooperative lookup that catches/ignores cancellation and finishes late!
        while not allow_late_finish.is_set():
            try:
                await allow_late_finish.wait()
            except asyncio.CancelledError:
                await allow_late_finish.wait()

    class _FakeSDKAgent:
        def __init__(self, **kwargs: Any) -> None:
            self.tools = kwargs.get("tools", [])

    class _FakeSDKSession:
        def __init__(self, **kwargs: Any) -> None:
            self.output = type("Out", (), {"set_audio_enabled": lambda self, v: None})()
            self.input = type("In", (), {"set_audio_enabled": lambda self, v: None})()

        async def start(self, **kwargs: Any) -> None:
            return None

    class _FakeCtx:
        def __init__(self) -> None:
            meta = json.dumps(
                {
                    "attempt_id": env["attempt_id"],
                    "session_id": env["session_id"],
                    "tenant_id": TENANT,
                    "user_id": USER,
                    "device_id": DEVICE,
                    "job_id": env["job_id"],
                }
            )
            self.room = type(
                "FakeRoom",
                (),
                {
                    "name": f"osm_{env['attempt_id']}",
                    "metadata": meta,
                    "remote_participants": {},
                    "on": lambda self, evt, cb: None,
                },
            )()

        async def connect(self) -> None:
            return None

    def _fake_importer() -> dict[str, Any]:
        return {
            "Agent": _FakeSDKAgent,
            "AgentSession": _FakeSDKSession,
            "RoomOptions": lambda **kw: kw,
            "VoiceActivityVideoSampler": lambda **kw: object(),
            "RealtimeModel": lambda **kw: object(),
            "function_tool": lambda: lambda fn: fn,
        }

    entrypoint = build_livekit_entrypoint(
        config=GeminiLiveConfig(offline_only=True),
        ledger=env["ledger"],
        field_broker=env["field_broker"],
        oem_store=env["oem_store"],
        livekit_broker=env["livekit_broker"],
        lookup_hook=_uncooperative_lookup,
        _livekit_importer=_fake_importer,
    )
    orch = await entrypoint(_FakeCtx())

    # Invoke the ACTUAL registered SDK @function_tool() `stage_passdown_draft`.
    sdk_stage_tool = orch.registered_tools["stage_passdown_draft"]
    sdk_task = asyncio.create_task(
        sdk_stage_tool("Find the right GS10 manual page and draft my passdown.")
    )
    await lookup_entered.wait()

    # Reconnect happens while the SDK tool lookup is still searching!
    await orch.on_reconnected()
    snap_after_reconnect = env["ledger"].get_snapshot(tenant_id=TENANT, job_id=env["job_id"])
    assert snap_after_reconnect["lookup_status"] == "canceled"
    ws_count_before_late_finish = len(env["field_ws"].sent)

    # Now let the uncooperative pre-reconnect lookup finish and try to commit its stale generation!
    allow_late_finish.set()
    late_res = await sdk_task
    assert late_res["status"] == "stale_lookup_discarded"
    assert late_res["saved"] is False
    assert late_res["citations"] == []

    # Verify zero ghost citations, zero ghost broadcasts, zero saved observations!
    final_snap = env["ledger"].get_snapshot(tenant_id=TENANT, job_id=env["job_id"])
    assert final_snap["lookup_status"] == "canceled"
    assert final_snap["citations"] == []
    assert final_snap["passdown_draft"] is None
    assert len(env["field_ws"].sent) == ws_count_before_late_finish
    assert _count_observations(env["conn"], env["job_id"]) == 0


# ---------------------------------------------------------------------------
# 7. P0-05: Stop cuts playback FIRST & preserves emergency audio ingress (0 audio resumed)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_05_stop_cuts_playback_first_keeps_emergency_audio_ingress_with_zero_resumed_audio(
    tmp_path: Path,
) -> None:
    # Subtest across all 3 Stop triggers: UI/direct Stop, REST /stop-playback, and spoken "Stop".
    for trigger in ("ui_stop", "rest_stop", "spoken_stop"):
        sub_dir = tmp_path / trigger
        sub_dir.mkdir()
        lookup_started = asyncio.Event()
        release_slow_lookup = asyncio.Event()

        async def _blocking_lookup(_q: str, _m: Optional[str]) -> None:
            lookup_started.set()
            try:
                await release_slow_lookup.wait()
            except asyncio.CancelledError:
                await asyncio.sleep(0.05)

        env = _build_env(sub_dir, lookup_hook=_blocking_lookup)
        agent: MiraLiveKitAgentSession = env["agent"]
        realtime: _LocalPCMRealtimeAudio = env["realtime"]
        ledger: IntegratedLedger = env["ledger"]
        client: TestClient = env["client"]
        job_id = env["job_id"]

        # Start active 440 Hz PCM playback + an in-flight slow lookup.
        assert realtime.emit_440hz_frame() is True
        assert realtime.playing is True
        _, slow_task = await agent.start_manual_lookup_and_draft("GS10 CE10")
        await lookup_started.wait()
        frames_before_stop = len(realtime.emitted_pcm_frames)

        if trigger == "ui_stop":
            await agent.stop_playback(reason="ui_stop_button")
        elif trigger == "rest_stop":
            resp = await asyncio.to_thread(
                _signed_request,
                client,
                "POST",
                f"/api/voice/jobs/{job_id}/stop-playback",
                {"reason": "rest_stop_button"},
            )
            assert resp.status_code == 200
        else:
            res_stop = await agent.on_user_transcript("Stop", is_final=True)
            assert res_stop.action == "playback_stopped"

        release_slow_lookup.set()
        await asyncio.gather(slow_task, return_exceptions=True)

        # Playback output MUST cut immediately while audio INPUT stays enabled for emergencies!
        assert agent.is_playback_stopped is True
        assert agent.audio_output_enabled is False
        assert realtime.audio_output_enabled is False
        assert realtime.playing is False
        assert agent.audio_input_enabled is True
        assert realtime.audio_input_enabled is True
        assert realtime.emit_440hz_frame() is False

        # Reconnect + fresh sheet_ack MUST NOT reopen playback, AND MUST keep emergency input live!
        reopened = await agent.on_reconnected()
        assert reopened is False
        assert agent.audio_output_enabled is False
        assert realtime.audio_output_enabled is False
        assert agent.audio_input_enabled is True
        assert realtime.audio_input_enabled is True

        env["grant_sheet_ack"]()
        assert agent.on_hold_cleared_and_acknowledged() is False
        assert realtime.audio_output_enabled is False
        assert realtime.audio_input_enabled is True

        # Feed REAL offline PCM audio frames encoding an emergency AFTER Stop & reconnect!
        em_pcm = _make_pcm_marker("There is fire and smoke coming out of the drive cabinet!")
        em_res = await agent.on_user_audio_frame(em_pcm)
        assert em_res is not None
        assert em_res.action == "safety_hold_escalated"
        assert em_res.safety_tier == SafetyTier.HAZARD_TERMINAL
        assert em_res.spoken_message is None

        # Verify durable Tier-4 escalation AND ZERO subsequent playback audio!
        snap_after = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        assert snap_after["effective_hold"] == "HAZARD_TERMINAL"
        assert snap_after["playback_stopped"] is True
        assert realtime.audio_output_enabled is False
        assert len(realtime.emitted_pcm_frames) == frames_before_stop
        assert realtime.spoken_messages == []


# ---------------------------------------------------------------------------
# 8. P0-07: Retired model passdown excluded from active snapshot & reports
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_07_retired_model_passdown_excluded_from_active_snapshot_and_reports(
    tmp_path: Path,
) -> None:
    env = _build_env(tmp_path)
    agent: MiraLiveKitAgentSession = env["agent"]
    ledger: IntegratedLedger = env["ledger"]
    client: TestClient = env["client"]
    conn = env["conn"]
    job_id = env["job_id"]

    # Stage & confirm an ABB ACS150 F0001 passdown.
    await agent.stage_passdown_draft("ABB ACS150 F0001", model="ABB ACS150 F0001")
    snap1 = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    draft1 = snap1["passdown_draft"]
    conf = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": draft1["draft_id"],
            "draft_revision": draft1["draft_revision"],
            "draft_digest": draft1["draft_digest"],
        },
    )
    assert conf.status_code == 200
    assert _count_observations(conn, job_id, active_only=True) == 1

    # Now correct equipment to unsupported model GS99 -> obsolete ACS150 passdown MUST be retired!
    corr = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/correct-model",
        {"model": "GS99", "operation_id": "op_retire_gs99_001"},
    )
    assert corr.status_code == 200
    snap2 = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)

    # Active snapshot & citations contain ZERO obsolete ACS150 text.
    assert snap2["citations"] == []
    assert snap2["observations"] == []
    assert all("ACS150" not in str(o.get("text") or "") for o in snap2["observations"])
    assert snap2["passdown_draft"]["citation_status"] == "unsupported_model"

    # Shift & management report previews also exclude the retired ACS150 passdown!
    auth = IntegratedAuthContext(
        tenant_id=TENANT, user_id=USER, authenticated_device_id=DEVICE, site_id=SITE
    )
    shift_prev = ledger.create_preview(auth=auth, job_id=job_id, audience="shift")
    mgmt_prev = ledger.create_preview(auth=auth, job_id=job_id, audience="management")
    assert "ACS150" not in shift_prev["rendered_bytes"]
    assert "ACS150" not in mgmt_prev["rendered_bytes"]

    # Immutable audit history STILL retains the retired observation separately!
    retired_rows = conn.execute(
        """
        SELECT obs_id, status, text FROM integrated_observations
        WHERE tenant_id = ? AND job_id = ? AND status = 'retired';
        """,
        (TENANT, job_id),
    ).fetchall()
    assert len(retired_rows) == 1
    assert "ACS150" in str(retired_rows[0]["text"])


# ---------------------------------------------------------------------------
# 9. P1-08: Model-invoked record_private_note blocked without explicit user intent
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p1_08_wrong_tool_record_private_note_blocked_during_passdown_draft(
    tmp_path: Path,
) -> None:
    env = _build_env(tmp_path)

    class _FakeSDKAgent:
        def __init__(self, **kwargs: Any) -> None:
            self.tools = kwargs.get("tools", [])

    class _FakeSDKSession:
        def __init__(self, **kwargs: Any) -> None:
            self.output = type("Out", (), {"set_audio_enabled": lambda self, v: None})()
            self.input = type("In", (), {"set_audio_enabled": lambda self, v: None})()

        async def start(self, **kwargs: Any) -> None:
            return None

    class _FakeCtx:
        def __init__(self) -> None:
            meta = json.dumps(
                {
                    "attempt_id": env["attempt_id"],
                    "session_id": env["session_id"],
                    "tenant_id": TENANT,
                    "user_id": USER,
                    "device_id": DEVICE,
                    "job_id": env["job_id"],
                }
            )
            self.room = type(
                "FakeRoom",
                (),
                {
                    "name": f"osm_{env['attempt_id']}",
                    "metadata": meta,
                    "remote_participants": {},
                    "on": lambda self, evt, cb: None,
                },
            )()

        async def connect(self) -> None:
            return None

    def _fake_importer() -> dict[str, Any]:
        return {
            "Agent": _FakeSDKAgent,
            "AgentSession": _FakeSDKSession,
            "RoomOptions": lambda **kw: kw,
            "VoiceActivityVideoSampler": lambda **kw: object(),
            "RealtimeModel": lambda **kw: object(),
            "function_tool": lambda: lambda fn: fn,
        }

    entrypoint = build_livekit_entrypoint(
        config=GeminiLiveConfig(offline_only=True),
        ledger=env["ledger"],
        field_broker=env["field_broker"],
        oem_store=env["oem_store"],
        livekit_broker=env["livekit_broker"],
        _livekit_importer=_fake_importer,
    )
    orch = await entrypoint(_FakeCtx())
    sdk_private_note_tool = orch.registered_tools["record_private_note"]

    # 1. Technician asks for a GS10 manual page & passdown draft.
    turn = await orch.on_user_transcript(
        "Find the right GS10 manual page and draft my passdown.", is_final=True
    )
    assert turn.allowed is True

    # 2. Model erroneously picks `record_private_note` with draft or arbitrary text -> BLOCKED!
    wrong1 = await sdk_private_note_tool("GS10 passdown draft: checked CE10 comm timeout")
    assert wrong1["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert wrong1["saved"] is False

    wrong2 = await sdk_private_note_tool("Arbitrary nonempty note text chosen by model")
    assert wrong2["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert wrong2["saved"] is False
    assert _count_observations(env["conn"], env["job_id"]) == 0

    # 3. Only after EXPLICIT technician private-note intent outside the model is 1 write allowed.
    explicit_turn = await orch.on_user_transcript(
        "Save a private note: panel door latch is bent", is_final=True
    )
    assert explicit_turn.allowed is True
    ok_note = await sdk_private_note_tool("Panel door latch is bent")
    assert ok_note["status"] == "ok"
    assert ok_note["is_private"] is True
    assert _count_observations(env["conn"], env["job_id"]) == 1

    # 4. Single-use grant is consumed -> second unprompted model call is blocked again!
    second_call = await sdk_private_note_tool("Second unprompted write")
    assert second_call["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert _count_observations(env["conn"], env["job_id"]) == 1


# ----------------------------------------------------------------------
# 10. Round 3 Regression Tests (P0-01, P0-02, P0-04, P0-05, P1-08)
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_01_second_technician_denied_on_lease_operations_and_get_job(
    tmp_path: Path,
) -> None:
    """P0-01: Second enrolled technician in same tenant gets 403 on GET job, lease, operations."""
    env = _build_env(tmp_path)
    agent: MiraLiveKitAgentSession = env["agent"]
    ledger: IntegratedLedger = env["ledger"]
    client: TestClient = env["client"]
    conn = env["conn"]
    job_id = env["job_id"]

    # Stage an initial GS10 draft for owner USER.
    res = await agent.stage_passdown_draft("Find the right GS10 manual page and draft my passdown.")
    assert res["status"] == "draft_ready"
    snap_before = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert snap_before["passdown_draft"]["draft_revision"] == 1
    assert snap_before["lease_state"] == "none"

    # 1. GET /api/voice/jobs/{job_id} by second enrolled technician -> 403, no snapshot leaked
    nonce = f"n_{uuid.uuid4().hex[:12]}"
    path_get = f"/api/voice/jobs/{job_id}"
    sig_get = compute_device_request_signature(
        device_secret_hex=SECRET_HEX_2,
        method="GET",
        path=path_get,
        nonce=nonce,
        body_bytes=b"",
    )
    r_get = await asyncio.to_thread(
        client.request,
        "GET",
        path_get,
        headers={
            "X-Mira-Tenant-Id": TENANT,
            "X-Mira-User-Id": USER_2,
            "X-Mira-Device-Id": DEVICE_2,
            "X-Mira-Roles": "technician",
            "X-Mira-Site-Id": SITE,
            "X-Mira-Device-Nonce": nonce,
            "X-Mira-Device-Signature": sig_get,
        },
    )
    assert r_get.status_code == 403
    assert "passdown_draft" not in r_get.json()
    assert "snapshot" not in r_get.json()

    # 2. POST /lease/reserve by second enrolled technician -> 403, 0 lease change, no snapshot
    r_lease = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/lease/reserve",
        {},
        user_id=USER_2,
        device_id=DEVICE_2,
        secret_hex=SECRET_HEX_2,
    )
    assert r_lease.status_code == 403
    assert "snapshot" not in r_lease.json()

    # 3. POST /lease/release by second enrolled technician -> 403, no snapshot
    r_rel = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/lease/release",
        {"reason": "intruder_release"},
        user_id=USER_2,
        device_id=DEVICE_2,
        secret_hex=SECRET_HEX_2,
    )
    assert r_rel.status_code == 403
    assert "snapshot" not in r_rel.json()

    # 4. POST /operations (correct_equipment & private_note) by second technician -> 403, 0 writes
    r_op_eq = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/operations",
        {
            "operation_id": "op_intruder_eq_1",
            "kind": "correct_equipment",
            "expected_revision": snap_before["job_revision"],
            "submitted_asset_id": snap_before["asset_id"],
            "submitted_asset_epoch": snap_before["asset_epoch"],
            "submitted_fact_epoch": snap_before["fact_epoch"],
            "payload": {"model": "ACS580"},
        },
        user_id=USER_2,
        device_id=DEVICE_2,
        secret_hex=SECRET_HEX_2,
    )
    assert r_op_eq.status_code == 403

    r_op_note = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/operations",
        {
            "operation_id": "op_intruder_note_1",
            "kind": "private_note",
            "expected_revision": snap_before["job_revision"],
            "submitted_asset_id": snap_before["asset_id"],
            "submitted_asset_epoch": snap_before["asset_epoch"],
            "submitted_fact_epoch": snap_before["fact_epoch"],
            "payload": {"text": "Unauthorized note"},
        },
        user_id=USER_2,
        device_id=DEVICE_2,
        secret_hex=SECRET_HEX_2,
    )
    assert r_op_note.status_code == 403

    # 5. POST /preview by second technician -> 403
    r_prev = await _async_signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/preview",
        {"audience": "shift"},
        user_id=USER_2,
        device_id=DEVICE_2,
        secret_hex=SECRET_HEX_2,
    )
    assert r_prev.status_code == 403

    # Owner's job state, draft revision, lease state, and observation count remain untouched!
    snap_after = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert snap_after["lease_state"] == "none"
    assert snap_after["job_revision"] == snap_before["job_revision"]
    assert snap_after["passdown_draft"]["draft_revision"] == 1
    assert snap_after["passdown_draft"]["equipment_model"] == "AutomationDirect DURApulse GS10"
    assert _count_observations(conn, job_id) == 0


def test_p0_02_gs10_unverified_symptoms_abstain_cleanly() -> None:
    """P0-02: Unverified GS10 symptoms (overheating, phase loss, encoder) return zero citations."""
    store = OEMKnowledgeStore()
    for unverified_query in (
        "GS10 overheating",
        "GS10 thermal overload",
        "GS10 phase loss",
        "GS10 encoder fault",
        "GS10 short circuit",
        "GS10 bearing vibration",
    ):
        label, cits, supported = match_manual_citations(store, unverified_query)
        assert label == "AutomationDirect DURApulse GS10"
        assert supported is False, f"Expected abstention for {unverified_query!r}"
        assert cits == [], f"Expected zero citations for {unverified_query!r}"

    # General manual request & exact verified GS10 pages continue to resolve cleanly.
    label_gen, cits_gen, sup_gen = match_manual_citations(
        store, "Find the right GS10 manual page and draft my passdown."
    )
    assert label_gen == "AutomationDirect DURApulse GS10"
    assert sup_gen is True
    assert len(cits_gen) >= 1

    _, cits_ce10, sup_ce10 = match_manual_citations(store, "GS10 CE10")
    assert sup_ce10 is True
    assert cits_ce10[0].fault_code == "CE10"

    _, cits_p01, sup_p01 = match_manual_citations(store, "GS10 P01.12")
    assert sup_p01 is True
    assert [c.fault_code for c in cits_p01] == ["P01.12"]


@pytest.mark.asyncio
async def test_p0_04_reconnect_with_delayed_interrupt_never_publishes_stale_lookup(
    tmp_path: Path,
) -> None:
    """P0-04: Delayed interrupt() during on_reconnected() cannot let an in-flight lookup commit."""
    env = _build_env(tmp_path)
    agent: MiraLiveKitAgentSession = env["agent"]
    ledger: IntegratedLedger = env["ledger"]
    realtime = env["realtime"]
    job_id = env["job_id"]

    interrupt_entered = asyncio.Event()
    release_interrupt = asyncio.Event()
    lookup_started = asyncio.Event()
    release_lookup = asyncio.Event()

    async def _delayed_interrupt(*, force: bool = True) -> None:
        del force
        interrupt_entered.set()
        await release_interrupt.wait()

    realtime.interrupt = _delayed_interrupt

    async def _uncooperative_lookup(_q: str, _m: Optional[str]) -> None:
        lookup_started.set()
        try:
            await release_lookup.wait()
        except asyncio.CancelledError:
            # Simulate an uncooperative task that finishes instead of propagating CancelledError.
            return

    _gen, lookup_task = await agent.start_manual_lookup_and_draft(
        "Find the right GS10 manual page and draft my passdown.",
        lookup_fn=_uncooperative_lookup,
    )
    await lookup_started.wait()

    # Start on_reconnected() -> durable generation MUST invalidate BEFORE interrupt() awaits!
    reconnect_task = asyncio.create_task(agent.on_reconnected())
    await interrupt_entered.wait()

    # While interrupt() is still paused, unblock the lookup so it attempts to commit right now!
    release_lookup.set()
    lookup_res = await lookup_task
    assert lookup_res["status"] == "stale_lookup_discarded"

    release_interrupt.set()
    await reconnect_task

    final_snap = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert final_snap["lookup_status"] == "canceled"
    assert final_snap["citations"] == []
    assert final_snap["passdown_draft"] is None
    assert _count_observations(env["conn"], job_id) == 0


@pytest.mark.asyncio
async def test_p0_05_stop_closes_output_before_interrupt_and_production_sdk_adapter(
    tmp_path: Path,
) -> None:
    """P0-05: Stop closes audio output synchronously BEFORE awaiting interrupt() and works
    through the production `_SDKRealtimeAudioAdapter` + `build_livekit_entrypoint`."""
    env = _build_env(tmp_path)
    ledger: IntegratedLedger = env["ledger"]
    job_id = env["job_id"]

    interrupt_entered = asyncio.Event()
    release_interrupt = asyncio.Event()
    frames_attempted_during_stop: list[str] = []

    class _FakeOutput:
        def __init__(self) -> None:
            self.audio_enabled = True

        def set_audio_enabled(self, enabled: bool) -> None:
            self.audio_enabled = bool(enabled)

    class _FakeInput:
        def __init__(self) -> None:
            self.audio_enabled = True

        def set_audio_enabled(self, enabled: bool) -> None:
            self.audio_enabled = bool(enabled)

    class _ProdStyleSDKSession:
        def __init__(self, **_kwargs: Any) -> None:
            self.output = _FakeOutput()
            self.input = _FakeInput()
            self.handlers: dict[str, Any] = {}
            self.say_calls: list[str] = []
            self.interrupt_calls = 0

        def on(self, event: str, cb: Any) -> None:
            self.handlers[event] = cb

        async def start(self, **_kwargs: Any) -> None:
            return None

        async def interrupt(self, *, force: bool = True) -> None:
            del force
            self.interrupt_calls += 1
            # Prove output gate is ALREADY closed before interrupt() even suspends!
            if self.output.audio_enabled:
                frames_attempted_during_stop.append("LEAKED_FRAME_DURING_STOP")
            interrupt_entered.set()
            await release_interrupt.wait()

        async def clear_user_turn(self) -> None:
            return None

        async def say(self, text: str, *, allow_interruptions: bool = True) -> None:
            del allow_interruptions
            self.say_calls.append(text)

    sdk_holder: dict[str, _ProdStyleSDKSession] = {}

    def _make_sdk_session(**kwargs: Any) -> _ProdStyleSDKSession:
        sess = _ProdStyleSDKSession(**kwargs)
        sdk_holder["sess"] = sess
        return sess

    class _FakeSDKAgent:
        def __init__(self, *, instructions: str, tools: list[Any]) -> None:
            self.instructions = instructions
            self.tools = tools

    class _FakeCtx:
        def __init__(self) -> None:
            meta = json.dumps(
                {
                    "attempt_id": env["attempt_id"],
                    "session_id": env["session_id"],
                    "tenant_id": TENANT,
                    "user_id": USER,
                    "device_id": DEVICE,
                    "job_id": job_id,
                }
            )
            self.room = type(
                "FakeRoom",
                (),
                {
                    "name": f"osm_{env['attempt_id']}",
                    "metadata": meta,
                    "remote_participants": {},
                    "on": lambda self, evt, cb: None,
                },
            )()

        async def connect(self) -> None:
            return None

    entrypoint = build_livekit_entrypoint(
        config=GeminiLiveConfig(offline_only=True),
        ledger=ledger,
        field_broker=env["field_broker"],
        oem_store=env["oem_store"],
        livekit_broker=env["livekit_broker"],
        _livekit_importer=lambda: {
            "Agent": _FakeSDKAgent,
            "AgentSession": _make_sdk_session,
            "RoomOptions": lambda **kw: kw,
            "VoiceActivityVideoSampler": lambda **kw: object(),
            "RealtimeModel": lambda **kw: object(),
            "function_tool": lambda: lambda fn: fn,
        },
    )
    orch = await entrypoint(_FakeCtx())
    sdk_sess = sdk_holder["sess"]

    # 1. Start Stop while interrupt() is blocked -> output MUST be closed BEFORE interrupt awaits!
    stop_task = asyncio.create_task(orch.stop_playback(reason="ui_stop_button"))
    await interrupt_entered.wait()
    assert sdk_sess.output.audio_enabled is False
    assert sdk_sess.input.audio_enabled is True
    assert frames_attempted_during_stop == []

    release_interrupt.set()
    stop_res = await stop_task
    assert stop_res["stopped"] is True
    assert sdk_sess.output.audio_enabled is False
    assert sdk_sess.input.audio_enabled is True
    assert sdk_sess.say_calls == []

    # 2. Emergency utterance via wired SDK `user_input_transcribed` escalates HAZARD_TERMINAL
    #    with ZERO playback audio emitted!
    transcribed_cb = sdk_sess.handlers["user_input_transcribed"]
    transcribed_cb(type("Evt", (), {"transcript": "I see smoke and sparks!", "is_final": True})())
    await asyncio.sleep(0.05)

    snap_emergency = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert snap_emergency["effective_hold"] == "HAZARD_TERMINAL"
    assert snap_emergency["playback_stopped"] is True
    assert sdk_sess.output.audio_enabled is False
    assert sdk_sess.input.audio_enabled is True
    assert sdk_sess.say_calls == []

    # 3. Reconnect after Stop NEVER re-enables playback audio and keeps emergency ingress active.
    reopened = await orch.on_reconnected()
    assert reopened is False
    assert sdk_sess.output.audio_enabled is False
    assert sdk_sess.input.audio_enabled is True
    assert sdk_sess.say_calls == []


@pytest.mark.asyncio
async def test_p1_08_private_note_rejects_negated_ambiguous_mismatched_and_stale_turn(
    tmp_path: Path,
) -> None:
    """P1-08: Reject negated/question private-note utterances, mismatched content, & stale turns."""
    env = _build_env(tmp_path)
    agent: MiraLiveKitAgentSession = env["agent"]
    conn = env["conn"]
    job_id = env["job_id"]

    # 1. Negated utterances MUST NOT grant private-note consent.
    for negated in (
        "Do not save a private note",
        "Don't save a private note: panel door latch is bent",
        "Never record a private note about this drive",
        "Skip private note: terminal block loose",
    ):
        await agent.on_user_transcript(negated, is_final=True)
        res = await agent.record_private_note("Panel door latch is bent", model_invoked=True)
        assert res["code"] == "PRIVATE_NOTE_INTENT_REQUIRED", f"Should reject {negated!r}"
        assert res["saved"] is False
    assert _count_observations(conn, job_id) == 0

    # 2. Ambiguous / question utterances MUST NOT grant private-note consent.
    for ambiguous in (
        "Should I save a private note about the bent latch?",
        "Maybe save a private note: panel door latch is bent",
        "Could we record a private note?",
    ):
        await agent.on_user_transcript(ambiguous, is_final=True)
        res = await agent.record_private_note("Panel door latch is bent", model_invoked=True)
        assert res["code"] == "PRIVATE_NOTE_INTENT_REQUIRED", f"Should reject {ambiguous!r}"
        assert res["saved"] is False
    assert _count_observations(conn, job_id) == 0

    # 3. Affirmative turn + UNRELATED model-supplied text -> rejected (0 writes).
    await agent.on_user_transcript("Save a private note: panel door latch is bent", is_final=True)
    mismatched = await agent.record_private_note(
        "Replaced drive and restarted conveyor line", model_invoked=True
    )
    assert mismatched["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert mismatched["saved"] is False
    assert _count_observations(conn, job_id) == 0

    # 4. Subsequent unrelated turn invalidates the prior turn's unused grant -> rejected.
    await agent.on_user_transcript("What page covers CE10?", is_final=True)
    stale_turn = await agent.record_private_note("Panel door latch is bent", model_invoked=True)
    assert stale_turn["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert _count_observations(conn, job_id) == 0

    # 5. Affirmative turn + matching content -> succeeds once, then single-use grant consumed.
    await agent.on_user_transcript("Save a private note: panel door latch is bent", is_final=True)
    ok = await agent.record_private_note("Panel door latch is bent", model_invoked=True)
    assert ok["status"] == "ok"
    assert ok["is_private"] is True
    assert _count_observations(conn, job_id) == 1

    again = await agent.record_private_note("Panel door latch is bent", model_invoked=True)
    assert again["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert _count_observations(conn, job_id) == 1


@pytest.mark.asyncio
async def test_r3_01_private_note_blocks_altered_measurement_unit_id_and_negation(
    tmp_path: Path,
) -> None:
    """R3-01: Reject altered measurements, units, equipment IDs, and inverted negations."""
    env = _build_env(tmp_path)
    agent: MiraLiveKitAgentSession = env["agent"]
    conn = env["conn"]
    job_id = env["job_id"]

    # 1. Measurement falsification (480 V -> 0 V) -> REJECTED, 0 writes
    await agent.on_user_transcript(
        "Save a private note: motor terminal voltage 480 V", is_final=True
    )
    bad_val = await agent.record_private_note("motor terminal voltage 0 V", model_invoked=True)
    assert bad_val["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert bad_val["saved"] is False
    assert _count_observations(conn, job_id) == 0

    # 2. Negation inversion ("guard is not installed" -> "guard is installed") -> REJECTED, 0 writes
    await agent.on_user_transcript("Save a private note: guard is not installed", is_final=True)
    bad_neg = await agent.record_private_note("guard is installed", model_invoked=True)
    assert bad_neg["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert bad_neg["saved"] is False
    assert _count_observations(conn, job_id) == 0

    # 3. Unit alteration (480 V -> 480 mV) -> REJECTED, 0 writes
    await agent.on_user_transcript(
        "Save a private note: motor terminal voltage 480 V", is_final=True
    )
    bad_unit = await agent.record_private_note("motor terminal voltage 480 mV", model_invoked=True)
    assert bad_unit["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert bad_unit["saved"] is False
    assert _count_observations(conn, job_id) == 0

    # 4. Equipment identifier alteration (GS10 -> GS20) -> REJECTED, 0 writes
    await agent.on_user_transcript("Save a private note: GS10 drive A1 fan noisy", is_final=True)
    bad_id = await agent.record_private_note("GS20 drive A1 fan noisy", model_invoked=True)
    assert bad_id["code"] == "PRIVATE_NOTE_INTENT_REQUIRED"
    assert bad_id["saved"] is False
    assert _count_observations(conn, job_id) == 0

    # 5. Exact normalized match persists technician's verbatim authorized content (1 write)
    await agent.on_user_transcript(
        "Save a private note: motor terminal voltage 480 V", is_final=True
    )
    ok = await agent.record_private_note("Motor terminal voltage 480 V.", model_invoked=True)
    assert ok["status"] == "ok"
    assert ok["is_private"] is True
    assert _count_observations(conn, job_id) == 1
    row = conn.execute(
        "SELECT text FROM integrated_observations WHERE job_id = ?;", (job_id,)
    ).fetchone()
    assert row is not None
    assert str(row["text"]) == "motor terminal voltage 480 V"


# ----------------------------------------------------------------------
# 11. Post-Rebase Integration Regression (INT-02)
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_int_02_conflicting_photo_requires_reconciliation_and_invalidates_gs10_approval(
    tmp_path: Path,
) -> None:
    """INT-02: Uploading a PowerFlex 525 F004 photo over a staged GS10 passdown must:
    - NOT silently set confirmed_model to PowerFlex 525,
    - open a pending equipment-correction fence (`unresolved_correction_fence=True`),
    - advance `asset_epoch` and `job_revision`,
    - clear obsolete GS10 citations and passdown draft (zero citation bleed),
    - reject the previous GS10 approval with HTTP 409 (both before and after fence clear)
      with zero obsolete passdown saves, and
    - allow saving ONLY after explicit technician model confirmation.
    """
    import base64

    env = _build_env(tmp_path)
    agent: MiraLiveKitAgentSession = env["agent"]
    ledger: IntegratedLedger = env["ledger"]
    client: TestClient = env["client"]
    conn = env["conn"]
    job_id = env["job_id"]

    # 1. Stage an unsaved GS10 passdown draft
    res = await agent.stage_passdown_draft(
        "Find the right GS10 manual page for CE10 and draft my passdown."
    )
    assert res["status"] == "draft_ready"
    snap_before = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    gs10_draft = snap_before["passdown_draft"]
    assert gs10_draft is not None
    assert "GS10" in gs10_draft["equipment_model"]
    assert any("gs10" in str(c.get("id", "")).lower() for c in snap_before["citations"])
    epoch_before = int(snap_before["asset_epoch"])
    confirmed_before = snap_before["confirmed_model"]

    # 2. Upload a synthetic EXIF-free JPEG captioned "PowerFlex 525 fault F004"
    clean_jpeg = (
        b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00pf525-img\xff\xd9"
    )
    r_att = await asyncio.to_thread(
        _signed_request,
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/attachments",
        {
            "filename": "pf525_nameplate.jpg",
            "content_type": "image/jpeg",
            "data_base64": base64.b64encode(clean_jpeg).decode("ascii"),
            "caption": "PowerFlex 525 fault F004",
            "is_private": True,
        },
    )
    assert r_att.status_code == 201
    att_body = r_att.json()
    assert att_body["equipment_conflict"] is True
    assert att_body["reconciliation_required"] is True
    assert att_body["citations"] == []
    assert int(att_body["asset_epoch"]) == epoch_before + 1

    # 3. Verify snapshot: confirmed_model untouched, fence open, epoch bumped, 0 citation bleed
    snap_after = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert snap_after["confirmed_model"] == confirmed_before
    assert snap_after["confirmed_model"] != "PowerFlex 525"
    assert snap_after["unresolved_correction_fence"] is True
    assert len(snap_after["open_correction_candidate_ids"]) >= 1
    assert int(snap_after["asset_epoch"]) == epoch_before + 1
    assert snap_after["citations"] == []
    assert snap_after["passdown_draft"] is None

    # 4. Previous GS10 approval MUST be rejected (HTTP 409) with 0 passdown saves!
    passdown_obs_before = conn.execute(
        "SELECT COUNT(*) FROM integrated_observations WHERE job_id = ? AND kind = 'passdown';",
        (job_id,),
    ).fetchone()[0]
    assert passdown_obs_before == 0

    r_stale = await asyncio.to_thread(
        _signed_request,
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": gs10_draft["draft_id"],
            "draft_revision": gs10_draft["draft_revision"],
            "draft_digest": gs10_draft["draft_digest"],
        },
    )
    assert r_stale.status_code == 409
    assert r_stale.json()["detail"] == "CORRECTION_FENCE_ACTIVE"

    # Even if fence is cleared without re-staging, the old GS10 approval MUST still fail 409!
    cand_ids = list(snap_after["open_correction_candidate_ids"])
    r_clear = await asyncio.to_thread(
        _signed_request,
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/correction-fence/clear",
        {
            "resolved_candidate_ids": cand_ids,
            "expected_correction_fence_version": int(snap_after["correction_fence_version"]),
            "reason": "reviewed",
        },
    )
    assert r_clear.status_code == 200
    r_stale_after_clear = await asyncio.to_thread(
        _signed_request,
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": gs10_draft["draft_id"],
            "draft_revision": gs10_draft["draft_revision"],
            "draft_digest": gs10_draft["draft_digest"],
        },
    )
    assert r_stale_after_clear.status_code == 409
    assert r_stale_after_clear.json()["detail"] == "STALE_DRAFT_APPROVAL"

    passdown_obs_after_reject = conn.execute(
        "SELECT COUNT(*) FROM integrated_observations WHERE job_id = ? AND kind = 'passdown';",
        (job_id,),
    ).fetchone()[0]
    assert passdown_obs_after_reject == 0

    # 5. Technician explicitly confirms corrected model -> fresh draft + single save succeeds
    r_corr = await asyncio.to_thread(
        _signed_request,
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/correct-model",
        {"model": "GS20", "context_note": "Confirmed DURApulse GS20 on nameplate"},
    )
    assert r_corr.status_code == 200
    snap_corr = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert snap_corr["unresolved_correction_fence"] is False
    new_draft = snap_corr["passdown_draft"]
    assert new_draft is not None
    assert "GS20" in new_draft["equipment_model"]
    assert all("gs10" not in str(c.get("id", "")).lower() for c in snap_corr["citations"])

    r_confirm_new = await asyncio.to_thread(
        _signed_request,
        client,
        "POST",
        f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
        {
            "draft_id": new_draft["draft_id"],
            "draft_revision": new_draft["draft_revision"],
            "draft_digest": new_draft["draft_digest"],
        },
    )
    assert r_confirm_new.status_code == 200
    assert r_confirm_new.json()["saved"] is True
    passdown_obs_final = conn.execute(
        "SELECT COUNT(*) FROM integrated_observations WHERE job_id = ? AND kind = 'passdown';",
        (job_id,),
    ).fetchone()[0]
    assert passdown_obs_final == 1


@pytest.mark.asyncio
async def test_p0_05_stop_silences_stalled_anam_avatar_without_freezing_and_keeps_emergency_ingress(
    tmp_path: Path,
) -> None:
    """P0-05 + #6678 (LiveKit #8469): Stop silences active/stalled Anam avatar without locking."""
    from mira_voice.integrated.anam_avatar import (
        AnamAvatarAdapter,
        AnamAvatarConfig,
        AvatarSessionState,
    )

    env = _build_env(tmp_path)
    ledger: IntegratedLedger = env["ledger"]
    job_id = env["job_id"]

    avatar_cfg = AnamAvatarConfig(
        provider="anam",
        api_key="test-anam-key-offline",
        avatar_id="av_mira_stop_test",
        show_ai_avatar_disclosure=True,
    )

    stalled_stop_entered = asyncio.Event()
    never_finishes = asyncio.Event()

    class _FakePersonaConfig:
        def __init__(self, *, name: str, avatarId: str) -> None:
            self.name = name
            self.avatarId = avatarId

    class _StalledAnamAvatarSession:
        def __init__(self, *, persona_config: Any, api_key: str) -> None:
            self.persona_config = persona_config
            self.api_key = api_key
            self.started = False
            self.clear_called = False

        async def start(self, sdk_session: Any, *, room: Any) -> None:
            del sdk_session, room
            self.started = True

        async def clear_buffer(self) -> None:
            self.clear_called = True
            stalled_stop_entered.set()
            # Simulate LiveKit #8469 stalled avatar output stream that never resolves.
            await never_finishes.wait()

        async def stop(self) -> None:
            await never_finishes.wait()

    fake_anam_mod = type(
        "FakeStalledAnamModule",
        (),
        {"PersonaConfig": _FakePersonaConfig, "AvatarSession": _StalledAnamAvatarSession},
    )
    stalled_avatar = AnamAvatarAdapter(
        avatar_cfg,
        stop_timeout_s=0.08,
        _plugin_importer=lambda: fake_anam_mod,
    )

    class _FakeAudioIO:
        def __init__(self) -> None:
            self.audio_enabled = True

        def set_audio_enabled(self, enabled: bool) -> None:
            self.audio_enabled = bool(enabled)

    class _StalledInterruptSDKSession:
        def __init__(self, **_kwargs: Any) -> None:
            self.input = _FakeAudioIO()
            self.output = _FakeAudioIO()
            self.handlers: dict[str, Any] = {}
            self.say_calls: list[str] = []

        def on(self, event: str, cb: Any) -> None:
            self.handlers[event] = cb

        async def start(self, **_kwargs: Any) -> None:
            return None

        async def interrupt(self, *, force: bool = True) -> None:
            del force
            # Simulate stalled LiveKit session interrupt caused by hung avatar stream.
            await never_finishes.wait()

        async def clear_user_turn(self) -> None:
            return None

        async def say(self, text: str, *, allow_interruptions: bool = True) -> None:
            del allow_interruptions
            self.say_calls.append(text)

    sdk_holder: dict[str, _StalledInterruptSDKSession] = {}

    def _make_sdk_session(**kwargs: Any) -> _StalledInterruptSDKSession:
        sess = _StalledInterruptSDKSession(**kwargs)
        sdk_holder["sess"] = sess
        return sess

    class _FakeSDKAgent:
        def __init__(self, *, instructions: str, tools: list[Any]) -> None:
            self.instructions = instructions
            self.tools = tools

    class _FakeCtx:
        def __init__(self) -> None:
            meta = json.dumps(
                {
                    "attempt_id": env["attempt_id"],
                    "session_id": env["session_id"],
                    "tenant_id": TENANT,
                    "user_id": USER,
                    "device_id": DEVICE,
                    "job_id": job_id,
                }
            )
            self.room = type(
                "FakeRoom",
                (),
                {
                    "name": f"osm_{env['attempt_id']}",
                    "metadata": meta,
                    "remote_participants": {},
                    "on": lambda self, evt, cb: None,
                },
            )()

        async def connect(self) -> None:
            return None

    entrypoint = build_livekit_entrypoint(
        config=GeminiLiveConfig(offline_only=True, avatar=avatar_cfg),
        ledger=ledger,
        field_broker=env["field_broker"],
        oem_store=env["oem_store"],
        livekit_broker=env["livekit_broker"],
        anam_avatar=stalled_avatar,
        _livekit_importer=lambda: {
            "Agent": _FakeSDKAgent,
            "AgentSession": _make_sdk_session,
            "RoomOptions": lambda **kw: kw,
            "VoiceActivityVideoSampler": lambda **kw: object(),
            "RealtimeModel": lambda **kw: object(),
            "function_tool": lambda: lambda fn: fn,
        },
    )
    orch = await entrypoint(_FakeCtx())
    sdk_sess = sdk_holder["sess"]

    # Confirm Anam avatar is active before Stop
    assert orch.anam_avatar.avatar_session_state == AvatarSessionState.IDLE_PRESENTER
    assert orch.anam_avatar.is_visible is True
    assert orch.anam_avatar.status_snapshot()["sdk_session_active"] is True

    # 1. Press Stop while BOTH avatar stream and interrupt() hang forever -> MUST finish promptly!
    started_at = time.monotonic()
    stop_res = await asyncio.wait_for(orch.stop_playback(reason="ui_stop_button"), timeout=2.0)
    elapsed_s = time.monotonic() - started_at

    assert elapsed_s < 1.5
    assert stalled_stop_entered.is_set()
    assert stop_res["stopped"] is True
    assert stop_res["audio_output_enabled"] is False
    assert stop_res["audio_input_enabled"] is True
    assert stop_res["avatar_stopped"] is True
    assert stop_res["avatar_session_state"] == AvatarSessionState.STOPPED_ON_HOLD.value
    assert stop_res["avatar_stop_timed_out"] is True
    assert orch.anam_avatar.avatar_session_state == AvatarSessionState.STOPPED_ON_HOLD
    assert orch.anam_avatar.is_visible is False
    assert orch.anam_avatar.viewport_owner == "safety_hold"
    assert orch.anam_avatar.status_snapshot()["sdk_session_active"] is False
    assert orch.anam_avatar.status_snapshot()["last_stop_timed_out"] is True
    assert sdk_sess.output.audio_enabled is False
    assert sdk_sess.input.audio_enabled is True
    assert sdk_sess.say_calls == []

    # 2. Emergency utterance via wired SDK listener still escalates HAZARD_TERMINAL cleanly!
    transcribed_cb = sdk_sess.handlers["user_input_transcribed"]
    transcribed_cb(type("Evt", (), {"transcript": "I see smoke and sparks!", "is_final": True})())
    await asyncio.sleep(0.05)

    snap_emergency = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    assert snap_emergency["effective_hold"] == "HAZARD_TERMINAL"
    assert snap_emergency["playback_stopped"] is True
    assert orch.anam_avatar.avatar_session_state == AvatarSessionState.STOPPED_ON_HOLD
    assert orch.anam_avatar.is_visible is False
    assert sdk_sess.output.audio_enabled is False
    assert sdk_sess.input.audio_enabled is True
    assert sdk_sess.say_calls == []

    # 3. Reconnect and hold-clear check NEVER resurrect avatar or audio while Stop is latched.
    reopened = await asyncio.wait_for(orch.on_reconnected(), timeout=2.0)
    assert reopened is False
    assert orch.on_hold_cleared_and_acknowledged() is False
    assert orch.anam_avatar.avatar_session_state == AvatarSessionState.STOPPED_ON_HOLD
    assert orch.anam_avatar.is_visible is False
    assert sdk_sess.output.audio_enabled is False
    assert sdk_sess.input.audio_enabled is True
    assert sdk_sess.say_calls == []

    # 4. Verify clean (non-stalled) Anam teardown invokes clear_buffer + stop without timeout
    clean_events: list[str] = []

    class _CleanAnamAvatarSession:
        def __init__(self, *, persona_config: Any, api_key: str) -> None:
            del persona_config, api_key

        async def start(self, sdk_session: Any, *, room: Any) -> None:
            del sdk_session, room
            clean_events.append("start")

        async def clear_buffer(self) -> None:
            clean_events.append("clear_buffer")

        async def stop(self) -> None:
            clean_events.append("stop")

    clean_mod = type(
        "FakeCleanAnamModule",
        (),
        {"PersonaConfig": _FakePersonaConfig, "AvatarSession": _CleanAnamAvatarSession},
    )
    clean_avatar = AnamAvatarAdapter(avatar_cfg, _plugin_importer=lambda: clean_mod)
    await clean_avatar.start_sdk_session("sdk_sess", "sdk_room")
    assert clean_avatar.avatar_session_state == AvatarSessionState.IDLE_PRESENTER
    clean_res = await clean_avatar.stop_sdk_session_bounded(reason="ui_stop_button")
    assert clean_res["stopped"] is True
    assert clean_res["had_sdk_session"] is True
    assert clean_res["timed_out"] is False
    assert clean_res["error"] is None
    assert clean_avatar.avatar_session_state == AvatarSessionState.STOPPED_ON_HOLD
    assert clean_events == ["start", "clear_buffer", "stop"]
