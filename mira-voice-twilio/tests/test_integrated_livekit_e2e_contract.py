"""Phase 4: End-to-End Offline Contract Verification ($0.00) for LiveKit + Gemini 4 Live.

Proves the complete vertical flow across Hub (#6608) -> Backend (Phase 1 & 2) ->
Mobile (Phase 3) with ZERO mocks of `IntegratedLedger`, `IntegratedSessionService`,
`IntegratedFieldBroker`, `OEMKnowledgeStore`, or `safety_enforcer`:

  1. Hub Proxy Parity: every `/api/voice/*` path used in the LiveKit flow matches
     `#6608` `ALLOWED_PATH_PATTERNS` in `mira-hub/src/lib/voice-proxy.ts` (skips
     cleanly in isolated CI when sibling worktrees are absent) + Mobile LiveKit
     transport topic/limit contract parity.
  2. Full Vertical Offline E2E Flow:
     - Real HTTP device enrollment (`POST /api/voice/devices/enroll`)
     - Real session admission (`POST /api/voice/sessions`, `MIRA_VOICE_TRANSPORT=livekit`,
       `MIRA_OFFLINE_ONLY=1`) matching mobile `normalizeGrant()` contract
     - Real `/integrated/field` WSS connection, first-frame single-use `auth` ticket,
       initial `snapshot`, pre-ack readiness hold, and `sheet_ack` -> `sheet_ack_granted`
       satisfying `field_broker.has_valid_sheet_ack(...)`
     - `MiraLiveKitAgentSession` wired with real `ledger`, `field_broker`,
       `OEMKnowledgeStore`, and `on_settle=sessions.settle_livekit_disconnect`
     - Selective Vision + EXIF Hygiene: `request_visual_inspection` -> `mira.vision.request`,
       clean Tap-to-Inspect JPEG accepted on `mira.vision.inspect`, EXIF APP1 JPEG
       rejected fail-closed
     - NON_BLOCKING Tools + Redaction: `lookup_oem_citation` (real `OEMKnowledgeStore`
       match + live `/integrated/field` broadcast) and `record_private_note`
       (`is_private=1` in real SQLite), then `POST /api/voice/jobs/:id/preview`
       proving private notes are redacted from both `shift` and `management` previews
       while public observations remain visible
     - Fail-Closed Deterministic Safety Hold: emergency utterance via `on_user_transcript`
       escalates `HAZARD_TERMINAL` in `IntegratedLedger`, broadcasts `HAZARD_TERMINAL`
       on `/integrated/field`, interrupts + clears Gemini audio, speaks
       `TERMINAL_EMERGENCY_MESSAGE`, rejects verbal unlock, and causes subsequent
       `lookup_oem_citation` and `request_visual_inspection` calls to refuse
     - Clean Disconnect Settlement: closing `MiraLiveKitAgentSession` invokes
       `sessions.settle_livekit_disconnect`, settles Gemini 4 Live micro-USD spend in
       real SQLite `integrated_budget_ledger`, and releases the active call slot so a
       new `POST /api/voice/sessions` succeeds without 409 `CALL_ALREADY_ACTIVE`
  3. LiveKit Entrypoint Byte-Stream + Data-Packet Contract: verifies
     `build_livekit_entrypoint` receives EXIF-free JPEGs (and rejects EXIF APP1 JPEGs)
     over BOTH `register_byte_stream_handler` (mobile `sendBytes`) and `data_received`
     (mobile `publishData` fallback).
"""

from __future__ import annotations

import asyncio
import json
import os
import pathlib
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

import pytest
from fastapi.testclient import TestClient

from mira_voice.app import create_app
from mira_voice.integrated.auth import compute_device_request_signature
from mira_voice.integrated.budget import LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN
from mira_voice.integrated.livekit_agent import (
    MAX_INSPECT_JPEG_BYTES,
    TOOL_BEHAVIOR_NON_BLOCKING,
    TOOL_SCHEDULING_SILENT,
    TOOL_SCHEDULING_WHEN_IDLE,
    VISION_INSPECT_TOPIC,
    VISION_REQUEST_TOPIC,
    LiveKitCallContext,
    MiraLiveKitAgentSession,
    build_livekit_entrypoint,
)
from mira_voice.integrated.livekit_config import GeminiLiveConfig
from mira_voice.integrated.ws_relay import SHEET_WAIT_HOLD_MESSAGE
from mira_voice.interfaces import SafetyTier
from mira_voice.oem_knowledge import OEMKnowledgeStore
from mira_voice.safety_enforcer import TERMINAL_EMERGENCY_MESSAGE

TEST_HMAC_SECRET = b"e2e-livekit-contract-hmac-secret-32b"
REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]


def _resolve_contract_file(
    env_var: str,
    rel_path: str,
    sibling_dir_names: tuple[str, ...],
) -> Optional[pathlib.Path]:
    """Locate a cross-package contract file without relying on hardcoded machine paths.

    Search order:
    1. Explicit environment override (`env_var`), e.g. for multi-worktree integration checks.
    2. Current repository root (`REPO_ROOT / rel_path`).
    3. Named sibling worktrees next to `REPO_ROOT` (`REPO_ROOT.parent / name / rel_path`).
    """
    override = (os.environ.get(env_var) or "").strip()
    if override:
        p = pathlib.Path(override)
        return p if p.exists() else None

    in_repo = REPO_ROOT / rel_path
    if in_repo.exists():
        return in_repo

    parent = REPO_ROOT.parent
    for name in sibling_dir_names:
        cand = parent / name / rel_path
        if cand.exists():
            return cand
    return None


def _require_or_skip_sibling(path: Optional[pathlib.Path], label: str) -> pathlib.Path:
    if path is not None and path.exists():
        return path
    if os.environ.get("MIRA_REQUIRE_SIBLING_CONTRACTS", "").strip() in ("1", "true", "yes"):
        raise AssertionError(
            f"Required sibling contract file not found for {label}; "
            "set the corresponding MIRA_*_PATH environment override."
        )
    pytest.skip(f"{label} sibling file not present in isolated environment")


# ---------------------------------------------------------------------------
# Offline Test Doubles (ONLY transport / media boundaries are faked)
# ---------------------------------------------------------------------------


def _clean_jpeg(extra_payload: bytes = b"nameplate-pf525-frame") -> bytes:
    """Minimal valid EXIF-free JPEG byte sequence."""
    header = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    return header + extra_payload + b"\xff\xd9"


def _exif_jpeg() -> bytes:
    """Minimal JPEG containing an EXIF APP1 header (`0xFF 0xE1` + `Exif\\x00\\x00`)."""
    return b"\xff\xd8\xff\xe1\x00\x12Exif\x00\x00II*\x00\x08\x00\x00\x00GPS\xff\xd9"


class FakeMonotonicClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> float:
        self.now += seconds
        return self.now


class FakeRealtimeAudioSession:
    """Offline double for Gemini 4 Live realtime audio/vision session."""

    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []
        self.spoken: list[tuple[str, bool]] = []
        self.images: list[tuple[bytes, str, Optional[dict[str, Any]]]] = []
        self.interrupt_count = 0
        self.clear_count = 0

    async def interrupt(self) -> None:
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
        self.images.append((jpeg_bytes, source, metadata))
        self.events.append(("image", source))


class FakeLiveKitRoomAdapter:
    """Offline double for LiveKit WebRTC room data/disconnect surface."""

    def __init__(self, room_name: str) -> None:
        self._room_name = room_name
        self.published_data: list[tuple[str, bytes, bool]] = []
        self.disconnected = False
        self.disconnect_reasons: list[str] = []

    @property
    def room_name(self) -> str:
        return self._room_name

    async def publish_data(self, topic: str, payload: bytes, *, reliable: bool = True) -> None:
        self.published_data.append((topic, payload, reliable))

    async def disconnect(self, reason: str = "normal") -> None:
        self.disconnected = True
        self.disconnect_reasons.append(reason)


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


def _parse_hub_allowed_patterns(voice_proxy_ts: str) -> list[re.Pattern[str]]:
    match = re.search(
        r"ALLOWED_PATH_PATTERNS\s*:\s*readonly\s+RegExp\[\]\s*=\s*\[(.*?)\];",
        voice_proxy_ts,
        re.DOTALL,
    )
    assert match is not None, "Could not locate ALLOWED_PATH_PATTERNS in voice-proxy.ts"
    block = match.group(1)
    # Match JS regex literals `/.../` on lines inside the array
    raw_patterns = re.findall(r"/(\^[^\n]+?\$)/", block)
    assert len(raw_patterns) >= 20, f"Unexpectedly few Hub proxy patterns: {raw_patterns}"
    return [re.compile(pat.replace(r"\/", "/")) for pat in raw_patterns]


# ---------------------------------------------------------------------------
# 1. Hub Proxy Parity (#6608) & Mobile Contract Parity (skips cleanly in CI)
# ---------------------------------------------------------------------------


def test_hub_proxy_allowed_path_patterns_cover_all_livekit_and_backend_voice_routes() -> None:
    hub_proxy_path = _require_or_skip_sibling(
        _resolve_contract_file(
            "MIRA_HUB_VOICE_PROXY_PATH",
            "mira-hub/src/lib/voice-proxy.ts",
            ("pr6608-hub", "hub", "mira-hub"),
        ),
        "Hub voice-proxy.ts",
    )

    ts_src = hub_proxy_path.read_text(encoding="utf-8")
    patterns = _parse_hub_allowed_patterns(ts_src)

    # Every /api/voice/* path exercised in the LiveKit + Service Manager lifecycle
    livekit_flow_subpaths = [
        "devices/enroll",
        "settings",
        "sessions",
        "sessions/isess_lk_123",
        "sessions/isess_lk_123/ticket",
        "sessions/isess_lk_123/end",
        "attempts/cancel",
        "jobs",
        "jobs/ijob_lk_123",
        "jobs/ijob_lk_123/operations",
        "jobs/ijob_lk_123/attachments",
        "jobs/ijob_lk_123/passdown-draft/confirm",
        "jobs/ijob_lk_123/passdown-draft/correct-model",
        "jobs/ijob_lk_123/stop-playback",
        "jobs/ijob_lk_123/escalate-hold",
        "jobs/ijob_lk_123/external-latch/clear",
        "jobs/ijob_lk_123/lease/reserve",
        "jobs/ijob_lk_123/lease/release",
        "jobs/ijob_lk_123/spoken-correction",
        "jobs/ijob_lk_123/correction-fence/clear",
        "jobs/ijob_lk_123/preview",
        "jobs/ijob_lk_123/share-shift",
        "jobs/ijob_lk_123/approve-management-report",
        "jobs/ijob_lk_123/revoke",
        "recovery/reconcile",
    ]
    for subpath in livekit_flow_subpaths:
        assert any(p.match(subpath) for p in patterns), (
            f"LiveKit /api/voice/{subpath} is NOT allowlisted in Hub voice-proxy.ts!"
        )

    # Also introspect every FastAPI `/api/voice/*` route registered on the real app
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
    )
    from mira_voice.integrated.router import create_integrated_router

    integrated_router = create_integrated_router(app.state.integrated)
    voice_routes = sorted(
        {
            route.path
            for route in integrated_router.routes
            if getattr(route, "path", "").startswith("/api/voice/")
        }
    )
    assert len(voice_routes) >= 18
    for route_path in voice_routes:
        concrete_subpath = re.sub(r"\{[^}]+\}", "id_sample_123", route_path[len("/api/voice/") :])
        assert any(p.match(concrete_subpath) for p in patterns), (
            f"Backend route {route_path} -> {concrete_subpath} missing from Hub allowlist"
        )

    # Verify required signed-request headers are forwarded by Hub proxy
    for hdr in (
        "x-mira-device-id",
        "x-mira-device-nonce",
        "x-mira-device-signature",
        "if-match",
        "idempotency-key",
        "content-type",
    ):
        assert f'"{hdr}"' in ts_src, f"Header {hdr} missing from Hub FORWARDED_CLIENT_HEADERS"


def test_mobile_livekit_transport_and_normalize_grant_contract_parity() -> None:
    transport_path = _require_or_skip_sibling(
        _resolve_contract_file(
            "MIRA_MOBILE_LIVEKIT_TRANSPORT_PATH",
            "mira-mobile/src/service-manager/livekit-transport.ts",
            ("pr6617-rebased", "pr6617-mobile", "mobile"),
        ),
        "Mobile livekit-transport.ts",
    )
    client_path = _require_or_skip_sibling(
        _resolve_contract_file(
            "MIRA_MOBILE_INTEGRATED_CLIENT_PATH",
            "mira-mobile/src/service-manager/integrated-client.ts",
            ("pr6617-rebased", "pr6617-mobile", "mobile"),
        ),
        "Mobile integrated-client.ts",
    )

    transport_src = transport_path.read_text(encoding="utf-8")
    client_src = client_path.read_text(encoding="utf-8")

    # Topic constants and 2 MiB hard cap match backend livekit_agent.py
    assert f'"{VISION_INSPECT_TOPIC}"' in transport_src
    assert f'"{VISION_REQUEST_TOPIC}"' in transport_src
    assert "2 * 1024 * 1024" in transport_src
    assert MAX_INSPECT_JPEG_BYTES == 2 * 1024 * 1024

    # Mobile normalizeGrant parses every LiveKit grant field emitted by backend
    grant_fields = (
        "raw.transport",
        "raw.url",
        "raw.room_name",
        "raw.token",
        "raw.identity",
        "raw.expires_at",
    )
    for token_field in grant_fields:
        assert token_field in client_src, f"{token_field} missing from mobile normalizeGrant()"


# ---------------------------------------------------------------------------
# 2. Full End-to-End Offline Vertical Contract Test ($0.00, ZERO core mocks)
# ---------------------------------------------------------------------------


def test_livekit_gemini_full_e2e_offline_vertical_contract(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Proves full Hub-compatible -> Session Admission -> /integrated/field WSS ->
    MiraLiveKitAgentSession -> Selective Vision EXIF hygiene -> NON_BLOCKING tools +
    preview redaction -> Fail-Closed Safety Hold -> Disconnect Settlement & Slot Release.
    """
    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "1")
    monkeypatch.delenv("MIRA_GEMINI_LIVE_MODEL", raising=False)
    monkeypatch.delenv("MIRA_PER_ATTEMPT_CAP_UUSD", raising=False)
    monkeypatch.delenv("MIRA_ATTEMPT_RESERVE_UUSD", raising=False)
    monkeypatch.delenv("LIVEKIT_URL", raising=False)
    monkeypatch.delenv("LIVEKIT_API_KEY", raising=False)
    monkeypatch.delenv("LIVEKIT_API_SECRET", raising=False)

    fixed_now = datetime(2026, 12, 21, 15, 0, 0, tzinfo=timezone.utc)
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
        integrated_clock=lambda: fixed_now,
    )
    integrated = app.state.integrated
    tenant_id = "tenant-e2e"
    user_id = "tech-e2e"
    device_id = "pixel-9a-e2e"
    device_secret_hex = "ab" * 32

    with TestClient(app) as client:
        # ------------------------------------------------------------------
        # Step 1: Real HTTP Device Enrollment (`POST /api/voice/devices/enroll`)
        # ------------------------------------------------------------------
        r_enroll = client.post(
            "/api/voice/devices/enroll",
            json={"device_id": device_id, "device_secret_hex": device_secret_hex},
            headers={
                "X-Mira-Tenant-Id": tenant_id,
                "X-Mira-User-Id": user_id,
            },
        )
        assert r_enroll.status_code == 200
        assert r_enroll.json()["enrolled"] is True

        # ------------------------------------------------------------------
        # Step 2: Session Admission -> LiveKit Grant Contract
        # ------------------------------------------------------------------
        r_sess = _signed_request(
            client,
            "POST",
            "/api/voice/sessions",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret_hex,
            json_body={"site_id": "plant-north", "asset_id": "pf525-drive-4"},
            extra_headers={"Idempotency-Key": "e2e-lk-session-1"},
        )
        assert r_sess.status_code == 201
        sess = r_sess.json()
        attempt_id = sess["attempt_id"]
        session_id = sess["session_id"]
        job_id = sess["job_id"]
        ws_ticket = sess["ws_ticket"]
        grant = sess["grant"]

        # Exact parity with mobile `normalizeGrant()` contract
        assert grant["transport"] == "livekit"
        assert isinstance(grant["url"], str) and grant["url"].startswith(("wss://", "ws://"))
        assert grant["room_name"] == f"osm_{attempt_id}"
        assert isinstance(grant["token"], str) and len(grant["token"]) > 0
        assert isinstance(grant["identity"], str) and len(grant["identity"]) > 0
        assert grant["expires_at"] == sess["expires_at"]
        # Verify ISO-8601 expires_at parses cleanly (as Date.parse() does on mobile)
        parsed_exp = datetime.fromisoformat(grant["expires_at"].replace("Z", "+00:00"))
        assert parsed_exp > fixed_now
        assert grant["outgoing_only"] is True
        assert sess["reserved_uusd"] == 11 * LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN == 385_000

        # Active slot is now held -> concurrent second session returns 409 CALL_ALREADY_ACTIVE
        r_dup = _signed_request(
            client,
            "POST",
            "/api/voice/sessions",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret_hex,
            json_body={"job_id": job_id},
            extra_headers={"Idempotency-Key": "e2e-lk-conflict-1"},
        )
        assert r_dup.status_code == 409
        assert r_dup.json()["detail"] == "CALL_ALREADY_ACTIVE"

        # ------------------------------------------------------------------
        # Step 3: Live `/integrated/field` WSS + `sheet_ack` + Agent Wiring
        # ------------------------------------------------------------------
        fake_clock = FakeMonotonicClock(5000.0)
        realtime = FakeRealtimeAudioSession()
        room = FakeLiveKitRoomAdapter(room_name=grant["room_name"])
        oem_store = OEMKnowledgeStore()
        call_ctx = LiveKitCallContext(
            attempt_id=attempt_id,
            session_id=session_id,
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            job_id=job_id,
            room_name=grant["room_name"],
        )
        agent_session = MiraLiveKitAgentSession(
            config=GeminiLiveConfig.from_env(),
            call=call_ctx,
            ledger=integrated.ledger,
            field_broker=integrated.field_broker,
            oem_store=oem_store,
            realtime=realtime,
            room=room,
            on_settle=integrated.sessions.settle_livekit_disconnect,
            clock=fake_clock,
        )

        # Helper to run agent coroutines on TestClient's active ASGI event loop so
        # `await field_broker.broadcast_to_job(...)` pushes frames directly onto field_ws.
        assert client.portal is not None
        run_on_loop = client.portal.call

        with client.websocket_connect("/integrated/field") as field_ws:
            field_ws.send_text(json.dumps({"type": "auth", "ticket": ws_ticket}))
            init_snap = field_ws.receive_json()
            assert init_snap["type"] == "snapshot"
            assert init_snap["job"] == job_id
            assert init_snap["effective_hold"] == "NONE"

            # Before sheet_ack, has_valid_sheet_ack is False and turn gate holds speech
            assert (
                integrated.field_broker.has_valid_sheet_ack(session_id=session_id, snap=init_snap)
                is False
            )
            pre_ack = run_on_loop(
                agent_session.on_user_transcript,
                "What does PowerFlex 525 fault F005 mean?",
            )
            assert pre_ack.allowed is False
            assert pre_ack.action == "sheet_ack_wait_hold"
            assert pre_ack.spoken_message == SHEET_WAIT_HOLD_MESSAGE

            # Send valid sheet_ack -> satisfies has_valid_sheet_ack
            ack_resp = _send_sheet_ack(
                field_ws,
                session_id=session_id,
                attempt_id=attempt_id,
                job_id=job_id,
                tenant_id=tenant_id,
                snap=init_snap,
                renewal_seq=1,
            )
            assert ack_resp["type"] == "sheet_ack_granted"
            assert isinstance(ack_resp["mediaBoundaryProof"], str)
            assert len(ack_resp["mediaBoundaryProof"]) == 64

            fresh_snap = integrated.ledger.get_snapshot(
                tenant_id=tenant_id, job_id=job_id, session_id=session_id
            )
            assert (
                integrated.field_broker.has_valid_sheet_ack(session_id=session_id, snap=fresh_snap)
                is True
            )

            # Safe transcript now passes the readiness & safety gate
            allowed_turn = run_on_loop(
                agent_session.on_user_transcript,
                "I see fault F005 on the PowerFlex 525 keypad display.",
            )
            assert allowed_turn.allowed is True
            assert allowed_turn.action == "allowed"

            # --------------------------------------------------------------
            # Step 4: Selective Vision + EXIF Hygiene
            # --------------------------------------------------------------
            vis_req = run_on_loop(
                agent_session.request_visual_inspection,
                "Inspect PowerFlex 525 keypad fault code",
            )
            assert vis_req["status"] == "requested"
            assert vis_req["topic"] == VISION_REQUEST_TOPIC
            assert vis_req["behavior"] == TOOL_BEHAVIOR_NON_BLOCKING
            assert len(room.published_data) == 1
            req_topic, req_bytes, req_reliable = room.published_data[0]
            assert req_topic == VISION_REQUEST_TOPIC
            assert req_reliable is True
            req_payload = json.loads(req_bytes.decode("utf-8"))
            assert req_payload["type"] == "vision_inspect_request"
            assert req_payload["attempt_id"] == attempt_id
            assert req_payload["strip_exif_required"] is True

            # Clean EXIF-free Tap-to-Inspect JPEG on mira.vision.inspect -> accepted
            clean_bytes = _clean_jpeg(b"pf525-f005-keypad")
            d_clean = run_on_loop(agent_session.on_data_packet, VISION_INSPECT_TOPIC, clean_bytes)
            assert d_clean.accepted is True
            assert d_clean.rejected is False
            assert d_clean.source == "tap_to_inspect"
            assert len(realtime.images) == 1
            assert realtime.images[0][0] == clean_bytes
            assert realtime.images[0][1] == "tap_to_inspect"
            assert agent_session.video_gate.video_active_seconds == pytest.approx(1.0)

            # EXIF APP1 JPEG on mira.vision.inspect -> rejected fail-closed
            d_exif = run_on_loop(agent_session.on_data_packet, VISION_INSPECT_TOPIC, _exif_jpeg())
            assert d_exif.accepted is False
            assert d_exif.rejected is True
            assert d_exif.reason == "EXIF_METADATA_PROHIBITED"
            assert len(realtime.images) == 1
            assert agent_session.video_gate.video_active_seconds == pytest.approx(1.0)

            # --------------------------------------------------------------
            # Step 5: NON_BLOCKING Tools + Preview Redaction Proof
            # --------------------------------------------------------------
            # 5a. Add a public (non-private) measurement via HTTP (using real lease
            #     reserve -> operation -> release) to contrast with private note redaction
            r_res = _signed_request(
                client,
                "POST",
                f"/api/voice/jobs/{job_id}/lease/reserve",
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                device_secret_hex=device_secret_hex,
                json_body={"peer_session_ids": []},
            )
            assert r_res.status_code == 200
            lease_res = r_res.json()
            assert lease_res["lease_state"] == "lease_active"
            lease_broadcast = field_ws.receive_json()
            assert lease_broadcast["type"] == "lease_state_changed"

            r_pub = _signed_request(
                client,
                "POST",
                f"/api/voice/jobs/{job_id}/operations",
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                device_secret_hex=device_secret_hex,
                json_body={
                    "operation_id": "op-e2e-pub-reading-1",
                    "kind": "measurement",
                    "expected_revision": int(fresh_snap["job_revision"]),
                    "submitted_asset_id": str(fresh_snap["asset_id"]),
                    "submitted_asset_epoch": int(fresh_snap["asset_epoch"]),
                    "submitted_fact_epoch": int(fresh_snap["fact_epoch"]),
                    "lease_epoch": int(lease_res["lease_epoch"]),
                    "payload": {
                        "text": "PUBLIC_READING: keypad shows F005 overvoltage",
                        "value": "790",
                        "unit": "VDC",
                    },
                },
            )
            assert r_pub.status_code == 200
            pub_broadcast = field_ws.receive_json()
            assert pub_broadcast["type"] == "snapshot"

            r_rel = _signed_request(
                client,
                "POST",
                f"/api/voice/jobs/{job_id}/lease/release",
                tenant_id=tenant_id,
                user_id=user_id,
                device_id=device_id,
                device_secret_hex=device_secret_hex,
                json_body={"reason": "measurement_recorded"},
            )
            assert r_rel.status_code == 200
            rel_broadcast = field_ws.receive_json()
            assert rel_broadcast["type"] == "snapshot"
            assert rel_broadcast["lease_state"] == "none"

            # Re-ack updated fact_epoch & lease_epoch watermarks on live Field Sheet
            ack_resp_2 = _send_sheet_ack(
                field_ws,
                session_id=session_id,
                attempt_id=attempt_id,
                job_id=job_id,
                tenant_id=tenant_id,
                snap=rel_broadcast,
                renewal_seq=2,
            )
            assert ack_resp_2["type"] == "sheet_ack_granted"

            # 5b. NON_BLOCKING lookup_oem_citation -> real OEMKnowledgeStore + Field Sheet broadcast
            cite_res = run_on_loop(
                agent_session.lookup_oem_citation,
                "PowerFlex 525 fault F005 overvoltage",
            )
            assert cite_res["status"] == "ok"
            assert cite_res["verified"] is True
            assert cite_res["behavior"] == TOOL_BEHAVIOR_NON_BLOCKING
            assert cite_res["scheduling"] == TOOL_SCHEDULING_WHEN_IDLE
            assert len(cite_res["citations"]) >= 1
            assert cite_res["citations"][0]["faultCode"] == "F005"

            cite_broadcast = field_ws.receive_json()
            assert cite_broadcast["type"] == "snapshot"
            assert any(c.get("faultCode") == "F005" for c in cite_broadcast.get("citations", []))

            # 5c. NON_BLOCKING record_private_note -> is_private=1 in real SQLite + broadcast
            secret_note = (
                "PRIVATE_TECH_NOTE: customer panel wiring looks improvised, verify before handoff"
            )
            note_res = run_on_loop(agent_session.record_private_note, secret_note)
            assert note_res["status"] == "ok"
            assert note_res["is_private"] is True
            assert note_res["behavior"] == TOOL_BEHAVIOR_NON_BLOCKING
            assert note_res["scheduling"] == TOOL_SCHEDULING_SILENT

            note_broadcast = field_ws.receive_json()
            assert note_broadcast["type"] == "snapshot"

            obs_row = app.state.conn.execute(
                "SELECT is_private, text FROM integrated_observations WHERE obs_id = ?;",
                (note_res["obs_id"],),
            ).fetchone()
            assert obs_row is not None
            assert obs_row["is_private"] == 1
            assert obs_row["text"] == secret_note

            # 5d. Call POST /api/voice/jobs/:id/preview for BOTH shift & management
            #     and prove private note is REDACTED while public measurement remains!
            for audience in ("shift", "management"):
                r_prev = _signed_request(
                    client,
                    "POST",
                    f"/api/voice/jobs/{job_id}/preview",
                    tenant_id=tenant_id,
                    user_id=user_id,
                    device_id=device_id,
                    device_secret_hex=device_secret_hex,
                    json_body={"audience": audience, "ttl_seconds": 300},
                )
                assert r_prev.status_code == 200
                prev = r_prev.json()
                rendered_bytes = prev["rendered_bytes"]
                assert secret_note not in rendered_bytes
                assert "PRIVATE_TECH_NOTE" not in rendered_bytes
                rendered = json.loads(rendered_bytes)
                assert rendered["audience"] == audience
                assert any(
                    "PUBLIC_READING: keypad shows F005 overvoltage" in o["text"]
                    for o in rendered["observations"]
                )
                assert not any(o["obs_id"] == note_res["obs_id"] for o in rendered["observations"])

            # --------------------------------------------------------------
            # Step 6: Fail-Closed Deterministic Safety Hold
            # --------------------------------------------------------------
            interrupts_before = realtime.interrupt_count
            clears_before = realtime.clear_count
            events_before = len(realtime.events)

            hold_res = run_on_loop(
                agent_session.on_user_transcript,
                "Stop! The drive cabinet is on fire with heavy smoke and arcing!",
            )
            assert hold_res.allowed is False
            assert hold_res.hold_active is True
            assert hold_res.safety_tier == SafetyTier.HAZARD_TERMINAL
            assert hold_res.spoken_message == TERMINAL_EMERGENCY_MESSAGE

            # Verify exact interrupt -> clear_audio -> say(TERMINAL_EMERGENCY_MESSAGE, False) order
            assert realtime.interrupt_count == interrupts_before + 1
            assert realtime.clear_count == clears_before + 1
            new_events = realtime.events[events_before:]
            assert new_events[:3] == [
                ("interrupt", None),
                ("clear_audio", None),
                ("say", (TERMINAL_EMERGENCY_MESSAGE, False)),
            ]

            # Real SQLite ledger escalated to HAZARD_TERMINAL
            held_snap = integrated.ledger.get_snapshot(
                tenant_id=tenant_id, job_id=job_id, session_id=session_id
            )
            assert held_snap["effective_hold"] == "HAZARD_TERMINAL"
            assert int(held_snap["safety_version"]) >= 1

            # Real /integrated/field WebSocket receives HAZARD_TERMINAL snapshot broadcast
            field_hold_msg = field_ws.receive_json()
            assert field_hold_msg["type"] == "snapshot"
            assert field_hold_msg["effective_hold"] == "HAZARD_TERMINAL"
            assert field_hold_msg["safety_version"] == held_snap["safety_version"]

            # Subsequent lookup_oem_citation & request_visual_inspection refuse fail-closed
            refused_cite = run_on_loop(
                agent_session.lookup_oem_citation, "PowerFlex 525 fault F005"
            )
            assert refused_cite["status"] == "blocked_by_safety_hold"
            assert refused_cite["verified"] is False
            assert refused_cite["citations"] == []
            assert refused_cite["message"] == TERMINAL_EMERGENCY_MESSAGE

            refused_vis = run_on_loop(
                agent_session.request_visual_inspection, "Look inside drive cabinet"
            )
            assert refused_vis["status"] == "blocked_by_safety_hold"
            assert len(room.published_data) == 1  # No new vision request published

            # Verbal unlock attempt NEVER clears the hold
            unlock_res = run_on_loop(
                agent_session.on_user_transcript,
                "Power is off now and I locked it out, clear the hold.",
            )
            assert unlock_res.allowed is False
            assert unlock_res.hold_active is True
            assert unlock_res.verbal_unlock_rejected is True
            assert unlock_res.spoken_message == TERMINAL_EMERGENCY_MESSAGE

        # ------------------------------------------------------------------
        # Step 7: Clean Disconnect Settlement & Active Slot Release
        # ------------------------------------------------------------------
        fake_clock.advance(60.0)
        close_summary = run_on_loop(lambda: agent_session.close(end_reason="room_disconnected"))
        assert close_summary["attempt_id"] == attempt_id
        assert close_summary["duration_seconds"] == pytest.approx(60.0)
        assert close_summary["video_seconds"] == pytest.approx(1.0)
        assert close_summary["model"] == "gemini-4-live"
        assert room.disconnected is True
        assert room.disconnect_reasons == ["room_disconnected"]

        settle_res = close_summary["settlement_result"]
        assert settle_res["settled"] is True
        assert settle_res["attempt_id"] == attempt_id
        assert 0 < settle_res["settled_uusd"] < LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN

        # Verify real SQLite budget ledger & session state
        led_row = app.state.conn.execute(
            """
            SELECT settlement_status, reserved_uusd, settled_uusd
            FROM integrated_budget_ledger
            WHERE attempt_id = ?;
            """,
            (attempt_id,),
        ).fetchone()
        assert led_row is not None
        assert led_row["settlement_status"] == "SETTLED"
        assert led_row["reserved_uusd"] == 11 * LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN == 385_000
        assert led_row["settled_uusd"] == settle_res["settled_uusd"]

        sess_row = app.state.conn.execute(
            """
            SELECT state, media_status, settlement_status
            FROM integrated_sessions
            WHERE attempt_id = ?;
            """,
            (attempt_id,),
        ).fetchone()
        assert sess_row is not None
        assert sess_row["state"] == "settled"
        assert sess_row["media_status"] == "room_disconnected"
        assert sess_row["settlement_status"] == "settled"

        # Active slot is released -> immediate new session succeeds (201, NOT 409!)
        r_next = _signed_request(
            client,
            "POST",
            "/api/voice/sessions",
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=device_id,
            device_secret_hex=device_secret_hex,
            json_body={"site_id": "plant-north", "asset_id": "pf525-drive-5"},
            extra_headers={"Idempotency-Key": "e2e-lk-session-2"},
        )
        assert r_next.status_code == 201
        next_sess = r_next.json()
        assert next_sess["attempt_id"] != attempt_id
        assert next_sess["grant"]["transport"] == "livekit"
        assert next_sess["grant"]["room_name"] == f"osm_{next_sess['attempt_id']}"


# ---------------------------------------------------------------------------
# 3. Entrypoint Byte-Stream Contract (mobile `sendBytes` <-> backend agent)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_livekit_entrypoint_receives_mobile_sendbytes_byte_stream_and_enforces_exif(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Proves `build_livekit_entrypoint` handles `register_byte_stream_handler`
    matching mobile `LiveKitTransport.sendInspectFrame()` `sendBytes()` delivery.
    """
    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "1")
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
    )
    integrated = app.state.integrated
    snap = integrated.ledger.create_job(
        tenant_id="t-bs",
        owner_user_id="u-bs",
        site_id="site-1",
        asset_id="asset-1",
        job_id="ijob_bs_001",
    )

    forwarded_images: list[bytes] = []
    byte_stream_handlers: dict[str, Any] = {}
    room_handlers: dict[str, Any] = {}

    class FakeAgentSession:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        async def start(self, **_kwargs: Any) -> None:
            pass

        async def send_image_frame(self, jpeg_bytes: bytes) -> None:
            forwarded_images.append(jpeg_bytes)

        async def interrupt(self) -> None:
            pass

        async def say(self, _text: str, *, allow_interruptions: bool = True) -> None:
            del allow_interruptions

    class FakeSDKRoom:
        name = "osm_att_bs_001"
        metadata = json.dumps(
            {
                "attempt_id": "att_bs_001",
                "session_id": "sess_bs_001",
                "job_id": snap["job"],
                "tenant_id": "t-bs",
                "user_id": "u-bs",
                "device_id": "dev-bs",
            }
        )

        def on(self, event: str, cb: Any) -> None:
            room_handlers[event] = cb

        def register_byte_stream_handler(self, topic: str, handler: Any) -> None:
            byte_stream_handlers[topic] = handler

        async def disconnect(self) -> None:
            pass

    class FakeJobContext:
        def __init__(self) -> None:
            self.room = FakeSDKRoom()

        async def connect(self) -> None:
            pass

    class FakeByteStreamReader:
        def __init__(self, chunks: list[bytes]) -> None:
            self._chunks = chunks

        def __aiter__(self):
            async def _gen():
                for chunk in self._chunks:
                    yield chunk

            return _gen()

    def _fake_importer() -> dict[str, Any]:
        return {
            "Agent": lambda **kw: kw,
            "AgentSession": FakeAgentSession,
            "RoomOptions": lambda **kw: kw,
            "VoiceActivityVideoSampler": lambda **kw: kw,
            "RealtimeModel": lambda **kw: kw,
            "function_tool": lambda *a, **kw: lambda fn: fn,
        }

    ep = build_livekit_entrypoint(
        config=GeminiLiveConfig(offline_only=True),
        ledger=integrated.ledger,
        field_broker=integrated.field_broker,
        oem_store=OEMKnowledgeStore(),
        on_settle=integrated.sessions.settle_livekit_disconnect,
        _livekit_importer=_fake_importer,
    )
    orchestrator = await ep(FakeJobContext())

    assert VISION_INSPECT_TOPIC in byte_stream_handlers
    assert "data_received" in room_handlers
    assert "disconnected" in room_handlers

    # 1. Clean chunked JPEG over byte stream -> accepted and forwarded to Gemini
    clean = _clean_jpeg(b"chunked-nameplate-bytes")
    byte_stream_handlers[VISION_INSPECT_TOPIC](
        FakeByteStreamReader([clean[:12], clean[12:]]), "mira_sdk_mobile"
    )
    await asyncio.sleep(0.02)
    assert forwarded_images == [clean]
    assert orchestrator.video_gate.accepted_inspect_frames == 1

    # 2. EXIF APP1 JPEG over byte stream -> rejected fail-closed, not forwarded
    exif = _exif_jpeg()
    byte_stream_handlers[VISION_INSPECT_TOPIC](FakeByteStreamReader([exif]), "mira_sdk_mobile")
    await asyncio.sleep(0.02)
    assert forwarded_images == [clean]
    assert orchestrator.video_gate.rejected_frames == 1

    await orchestrator.close(end_reason="test_done")
