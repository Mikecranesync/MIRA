"""Automated offline E2E verification for CRA-288/299 intelligent Service Manager conversation.

Exercises ONE realistic simulated drive job (`plant-a / CV-101`) through the real merged
LiveKit Agents SDK (`livekit-agents~=1.9.6`) + FastAPI `/api/voice/*` router + HMAC auth +
SQLite `IntegratedLedger` + WebSocket `IntegratedFieldBroker` + `passdown_catalog` +
`mira-safety-guard` Layer-1/Layer-3 + Hub `voice-proxy.ts` route-allowlist parity check,
at `$0.00` spend with all non-loopback sockets blocked.

Covers all 8 required technician conversation steps + failure/security controls:
  1. Real LiveKit SDK startup (all 9 tools + durable job-memory prompt injection)
  2. Wrong initial drive assumption (PowerFlex 525 F004)
  3. Controlled interruption (mid-lookup barge-in cuts speech & cancels obsolete lookup
     without latching permanent silence)
  4. Wrong-model correction (SDK `correct_equipment_model` -> DURApulse GS10 CE10,
     asset_epoch bump, stale PowerFlex retirement)
  5. Exact manual citation (`GS10-M`, 1st Ed., Rev B, Ch. 6 p. 6-8)
  6. Follow-up using job memory (`get_job_memory` + `lookup_oem_citation("P01.12 ...")`
     without repeating drive model -> Ch. 4 p. 4-69, persisted across reconnect)
  7. Private note (`is_private=1`, explicit intent gate, zero leakage into memory/handoff)
  8. Explicit approval of the saved handoff (stale 409 rejection, exact confirm,
     management & shift previews/approvals with 0 private-note leak & 0 wrong-model residue)
  9. Disconnect & reconnect recovery (durable job memory, citations, saved handoff,
     and safety-hold persistence across room reconnect & fresh entrypoint)
 10. Safety hold + zero verbal override + fail-closed tool blocking + unauthorized 403 control
"""

from __future__ import annotations

import asyncio
import json
import re
import socket
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import pytest
from fastapi.testclient import TestClient

from mira_voice.app import create_app
from mira_voice.integrated.auth import compute_device_request_signature
from mira_voice.integrated.livekit_agent import (
    DEFAULT_AGENT_INSTRUCTIONS,
    build_job_memory_instructions,
)
from mira_voice.integrated.livekit_worker import build_worker_components
from mira_voice.integrated.ws_field import ConnectedFieldClient
from mira_voice.interfaces import SafetyTier

EXPECTED_NINE_TOOLS = {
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

TENANT = "tenant-cra288-e2e"
USER_OWNER = "tech-owner-1"
USER_OTHER = "tech-other-2"
SITE = "plant-a"
ASSET = "CV-101"
HMAC_SECRET = "cra288-offline-e2e-hmac-secret-32b!"
HUB_SECRET = "cra288-offline-e2e-hub-secret-32b!"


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
    """Fail-closed socket guard proving $0.00 / zero non-loopback network egress."""
    blocked: list[str] = []
    orig_connect = socket.socket.connect
    orig_create = socket.create_connection

    def _guarded_connect(self: socket.socket, address: Any) -> Any:
        if self.family in (socket.AF_INET, socket.AF_INET6) and isinstance(address, tuple):
            host = address[0]
            if not _is_loopback_host(host):
                blocked.append(f"connect:{host}:{address[1]}")
                raise RuntimeError(f"OFFLINE_NETWORK_BLOCKED: {host}:{address[1]}")
        return orig_connect(self, address)

    def _guarded_create(address: tuple[str, int], *args: Any, **kwargs: Any) -> Any:
        if not _is_loopback_host(address[0]):
            blocked.append(f"create_connection:{address[0]}:{address[1]}")
            raise RuntimeError(f"OFFLINE_NETWORK_BLOCKED: {address[0]}:{address[1]}")
        return orig_create(address, *args, **kwargs)

    monkeypatch.setattr(socket.socket, "connect", _guarded_connect)
    monkeypatch.setattr(socket, "create_connection", _guarded_create)
    return blocked


def _sign_headers(
    *,
    method: str,
    path: str,
    body_bytes: bytes,
    device_id: str,
    device_secret: str,
    user_id: str = USER_OWNER,
    tenant_id: str = TENANT,
    site_id: str = SITE,
    nonce: str,
) -> dict[str, str]:
    sig = compute_device_request_signature(
        device_secret_hex=device_secret,
        method=method,
        path=path,
        nonce=nonce,
        body_bytes=body_bytes,
    )
    return {
        "x-mira-hub-secret": HUB_SECRET,
        "x-mira-tenant-id": tenant_id,
        "x-mira-user-id": user_id,
        "x-mira-roles": "technician",
        "x-mira-site-id": site_id,
        "x-mira-entitled": "true",
        "x-mira-device-id": device_id,
        "x-mira-device-nonce": nonce,
        "x-mira-device-signature": sig,
        "content-type": "application/json",
    }


def _hub_headers(*, user_id: str = USER_OWNER, tenant_id: str = TENANT) -> dict[str, str]:
    return {
        "x-mira-hub-secret": HUB_SECRET,
        "x-mira-tenant-id": tenant_id,
        "x-mira-user-id": user_id,
        "x-mira-roles": "technician",
        "x-mira-site-id": SITE,
        "x-mira-entitled": "true",
        "content-type": "application/json",
    }


def _make_fake_job_ctx(
    metadata: dict[str, Any],
    published: list[tuple[str, bytes, bool]],
) -> Any:
    room_name = f"osm_{metadata['attempt_id']}"
    listeners: dict[str, list[Any]] = {}

    class _FakeLocalParticipant:
        async def publish_data(
            self,
            payload: bytes,
            *,
            reliable: bool = True,
            topic: str = "",
        ) -> None:
            published.append((topic, bytes(payload), bool(reliable)))

    class _FakeRoom:
        def __init__(self) -> None:
            self.name = room_name
            self.metadata = json.dumps(metadata)
            self.remote_participants: dict[str, Any] = {}
            self.local_participant = _FakeLocalParticipant()
            self.disconnected_reasons: list[str] = []

        def on(self, event: str, cb: Any) -> None:
            listeners.setdefault(event, []).append(cb)

        def emit(self, event: str, *args: Any) -> None:
            for cb in listeners.get(event, []):
                cb(*args)

        async def disconnect(self) -> None:
            self.disconnected_reasons.append("disconnect")

    class _FakeCtx:
        def __init__(self) -> None:
            self.connected = False
            self.room = _FakeRoom()

        async def connect(self) -> None:
            self.connected = True

    return _FakeCtx()


def _install_real_sdk_session_patch(
    monkeypatch: pytest.MonkeyPatch,
) -> list[dict[str, Any]]:
    """Use real `livekit.agents.Agent` + `AgentSession` + `RealtimeModel` offline at $0."""
    from livekit.agents import AgentSession

    started_runs: list[dict[str, Any]] = []

    async def _offline_session_start(self: Any, *, agent: Any, room: Any, **kwargs: Any) -> None:
        interrupt_calls: list[bool] = []
        clear_calls: list[int] = []
        spoken_texts: list[str] = []
        output_enabled_log: list[bool] = [True]
        input_enabled_log: list[bool] = [True]
        is_speaking_box = [False]

        class _Out:
            def set_audio_enabled(self, enabled: bool) -> None:
                output_enabled_log.append(bool(enabled))
                if not enabled:
                    is_speaking_box[0] = False

            def clear_buffer(self) -> None:
                clear_calls.append(1)

        class _In:
            def set_audio_enabled(self, enabled: bool) -> None:
                input_enabled_log.append(bool(enabled))

        self._output_audio_ctl = _Out()
        self._input_audio_ctl = _In()
        self._offline_interrupt_calls = interrupt_calls
        self._offline_clear_calls = clear_calls
        self._offline_spoken = spoken_texts

        async def _interrupt(*, force: bool = True) -> None:
            interrupt_calls.append(bool(force))
            is_speaking_box[0] = False

        async def _clear() -> None:
            clear_calls.append(1)

        async def _say(text: str, *, allow_interruptions: bool = True) -> None:
            del allow_interruptions
            spoken_texts.append(str(text))
            is_speaking_box[0] = True

        self.interrupt = _interrupt
        self.clear_user_turn = _clear
        self.say = _say
        self._output = self._output_audio_ctl
        self._input = self._input_audio_ctl

        started_runs.append(
            {
                "agent": agent,
                "room": room,
                "session": self,
                "room_options": kwargs.get("room_options"),
                "interrupt_calls": interrupt_calls,
                "clear_calls": clear_calls,
                "spoken_texts": spoken_texts,
                "output_enabled_log": output_enabled_log,
                "input_enabled_log": input_enabled_log,
                "is_speaking_box": is_speaking_box,
            }
        )

    monkeypatch.setattr(AgentSession, "start", _offline_session_start)
    return started_runs


def _attach_acked_field_client(
    *,
    field_broker: Any,
    snap: dict[str, Any],
    device_id: str,
    job_id: str,
    session_id: str,
    attempt_id: str,
) -> _FakeFieldWS:
    ws = _FakeFieldWS()
    watermarks = (
        int(snap["safety_version"]),
        int(snap["site_hold_version"]),
        int(snap["asset_hold_version"]),
        int(snap["external_latch_version"]),
        int(snap["correction_fence_version"]),
        int(snap["lease_epoch"]),
        int(snap["asset_epoch"]),
        int(snap["fact_epoch"]),
    )
    expires_at_ms = int(time.time() * 1000) + 60_000
    field_broker._clients[session_id] = ConnectedFieldClient(
        websocket=ws,  # type: ignore[arg-type]
        session_id=session_id,
        attempt_id=attempt_id,
        tenant_id=TENANT,
        user_id=USER_OWNER,
        device_id=device_id,
        job_id=job_id,
        server_lease_expires_at_ms=expires_at_ms,
        acked_watermarks=watermarks,
    )
    field_broker._upsert_session_ack(
        session_id=session_id,
        tenant_id=TENANT,
        job_id=job_id,
        expires_at_ms=expires_at_ms,
        watermarks=watermarks,
    )
    return ws


def _load_hub_voice_proxy_patterns() -> list[re.Pattern[str]]:
    """Read the real merged Hub `/api/voice/[...path]` allowlist to prove route parity."""
    repo_root = Path(__file__).resolve().parents[2]
    proxy_ts = repo_root / "mira-hub" / "src" / "lib" / "voice-proxy.ts"
    text = proxy_ts.read_text(encoding="utf-8")
    block_match = re.search(
        r"ALLOWED_PATH_PATTERNS\s*:\s*readonly\s+RegExp\[\]\s*=\s*\[(.*?)\];",
        text,
        flags=re.S,
    )
    assert block_match is not None, "ALLOWED_PATH_PATTERNS not found in voice-proxy.ts"
    patterns: list[re.Pattern[str]] = []
    for raw in re.findall(r"^\s*/(\^.+?\$)/,", block_match.group(1), flags=re.M):
        patterns.append(re.compile(raw.replace(r"\/", "/")))
    assert len(patterns) >= 20
    return patterns


def _assert_hub_proxy_allows(patterns: list[re.Pattern[str]], api_path: str) -> None:
    assert api_path.startswith("/api/voice/"), f"Unexpected non-voice path: {api_path}"
    subpath = api_path[len("/api/voice/") :]
    assert any(p.match(subpath) for p in patterns), (
        f"Hub voice-proxy.ts allowlist does NOT allow subpath {subpath!r}!"
    )


@pytest.mark.asyncio
async def test_real_sdk_startup_exposes_9_tools_and_injects_sanitized_job_memory(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Proves real livekit-agents SDK registers all 9 tools (incl. get_job_memory &
    correct_equipment_model) and injects sanitized durable job memory without leaking
    private-note text into Agent.instructions."""
    pytest.importorskip("livekit.agents")
    from livekit.agents import Agent
    from livekit.agents.llm import FunctionTool

    started_runs = _install_real_sdk_session_patch(monkeypatch)
    db_file = tmp_path / "sdk_memory.db"
    comps = build_worker_components(
        db_path=db_file,
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_VOICE_HMAC_SECRET": HMAC_SECRET,
            "GEMINI_API_KEY": "offline-fake-key-never-sent",
        },
    )
    ledger = comps["ledger"]
    field_broker = comps["field_broker"]
    job_id = "ijob_mem_inject_01"
    snap = ledger.create_job(
        tenant_id=TENANT,
        owner_user_id=USER_OWNER,
        site_id=SITE,
        asset_id=ASSET,
        job_id=job_id,
    )
    from mira_voice.integrated.auth import IntegratedAuthContext

    owner_auth = IntegratedAuthContext(
        tenant_id=TENANT,
        user_id=USER_OWNER,
        authenticated_device_id="pixel-mem-01",
        site_id=SITE,
    )
    secret_private_note = "PRIVATE_CANARY_DO_NOT_LEAK_INTO_INSTRUCTIONS_9981"
    ledger.apply_operation(
        auth=owner_auth,
        job_id=job_id,
        operation_id="op_private_canary_1",
        kind="private_note",
        expected_revision=int(snap["job_revision"]),
        submitted_asset_id=ASSET,
        submitted_asset_epoch=int(snap["asset_epoch"]),
        submitted_fact_epoch=int(snap["fact_epoch"]),
        payload={"text": secret_private_note},
    )
    snap_after_note = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
    _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap_after_note,
        device_id="pixel-mem-01",
        job_id=job_id,
        session_id="sess_mem_01",
        attempt_id="att_mem_01",
    )

    published: list[tuple[str, bytes, bool]] = []
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_mem_01",
            "session_id": "sess_mem_01",
            "job_id": job_id,
            "tenant_id": TENANT,
            "user_id": USER_OWNER,
            "device_id": "pixel-mem-01",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    try:
        run_info = started_runs[-1]
        real_agent: Agent = run_info["agent"]
        assert isinstance(real_agent, Agent)
        tools_by_name = {t.info.name: t for t in real_agent.tools}
        assert set(tools_by_name.keys()) == EXPECTED_NINE_TOOLS
        assert set(orch.registered_tools.keys()) == EXPECTED_NINE_TOOLS
        assert {d["name"] for d in orch.get_tool_declarations()} == EXPECTED_NINE_TOOLS
        for tool_obj in real_agent.tools:
            assert isinstance(tool_obj, FunctionTool)

        # Startup instructions must carry durable job scope + private_note_count
        # and NEVER leak raw private-note text.
        assert job_id in real_agent.instructions
        assert ASSET in real_agent.instructions
        assert "private_note_count=1" in real_agent.instructions
        assert secret_private_note not in real_agent.instructions

        # Direct helper parity check
        built = build_job_memory_instructions(DEFAULT_AGENT_INSTRUCTIONS, snap_after_note)
        assert secret_private_note not in built
        assert "private_note_count=1" in built

        # Tool call to get_job_memory returns authoritative durable state without leaking text
        mem = await orch.get_job_memory()
        assert mem["status"] == "ok"
        assert mem["asset_id"] == ASSET
        assert mem["private_note_count"] == 1
        assert mem["private_notes_excluded_from_handoffs"] is True
        assert secret_private_note not in json.dumps(mem)
    finally:
        await orch.close(end_reason="test_done")
    assert block_outbound_network == []


@pytest.mark.asyncio
async def test_controlled_interruption_cancels_stale_lookup_without_latching_stop(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Proves controlled mid-lookup barge-in cuts speech and invalidates the obsolete
    lookup generation WITHOUT latching permanent `user_stopped`, while standalone `Stop`
    still latches silence and `Stop?` does not."""
    pytest.importorskip("livekit.agents")
    started_runs = _install_real_sdk_session_patch(monkeypatch)
    comps = build_worker_components(
        db_path=tmp_path / "bargein.db",
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_VOICE_HMAC_SECRET": HMAC_SECRET,
            "GEMINI_API_KEY": "offline-fake-key-never-sent",
        },
    )
    ledger = comps["ledger"]
    field_broker = comps["field_broker"]
    job_id = "ijob_bargein_01"
    snap = ledger.create_job(
        tenant_id=TENANT,
        owner_user_id=USER_OWNER,
        site_id=SITE,
        asset_id=ASSET,
        job_id=job_id,
    )
    _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap,
        device_id="pixel-barge-01",
        job_id=job_id,
        session_id="sess_barge_01",
        attempt_id="att_barge_01",
    )
    published: list[tuple[str, bytes, bool]] = []
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_barge_01",
            "session_id": "sess_barge_01",
            "job_id": job_id,
            "tenant_id": TENANT,
            "user_id": USER_OWNER,
            "device_id": "pixel-barge-01",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    try:
        run_info = started_runs[-1]
        lookup_started = asyncio.Event()
        release_slow_lookup = asyncio.Event()

        async def _slow_pf525_lookup(_q: str, _m: str | None) -> None:
            lookup_started.set()
            await release_slow_lookup.wait()

        gen1, slow_task = await orch.start_manual_lookup_and_draft(
            "PowerFlex 525 F004",
            model="PowerFlex 525",
            lookup_fn=_slow_pf525_lookup,
        )
        await asyncio.wait_for(lookup_started.wait(), timeout=2.0)

        # Technician interrupts mid-lookup with a correction sentence (NOT standalone Stop)
        barge_res = await orch.on_user_transcript(
            "Hold on, wait — I checked the nameplate, that's a DURApulse GS10 showing CE10",
            is_final=True,
        )
        assert barge_res.allowed is True
        assert barge_res.interrupted_prior_turn is True
        assert barge_res.canceled_lookup_generation == gen1
        assert orch.user_stopped is False
        assert orch.audio_output_enabled is True
        assert orch.audio_input_enabled is True
        assert len(run_info["interrupt_calls"]) >= 1

        release_slow_lookup.set()
        slow_out = await slow_task
        assert slow_out["status"] in ("canceled", "stale_lookup_discarded")

        # Question "Stop?" MUST NOT latch permanent silence
        q_res = await orch.on_user_transcript("Stop?", is_final=True)
        assert q_res.allowed is True
        assert orch.user_stopped is False
    finally:
        await orch.close(end_reason="test_done")
    assert block_outbound_network == []


@pytest.mark.asyncio
async def test_full_intelligent_drive_conversation_e2e_and_receipt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Full end-to-end offline proof of MIRA's intelligent in-app Service Manager
    conversation on ONE simulated drive job (`plant-a / CV-101`), capturing transcript,
    tool receipts, real SDK startup, per-step latency, Hub proxy parity, and failure cases."""
    pytest.importorskip("livekit.agents")
    import livekit.agents as lk_agents
    from livekit.agents import Agent

    hub_proxy_patterns = _load_hub_voice_proxy_patterns()
    started_runs = _install_real_sdk_session_patch(monkeypatch)
    db_file = tmp_path / "intelligent_e2e.db"

    # 1. Boot REAL integrated FastAPI app + REAL LiveKit worker sharing the same SQLite DB
    monkeypatch.setenv("MIRA_VOICE_INTERNAL_SECRET", HUB_SECRET)
    app = create_app(
        db_file,
        hmac_secret=HMAC_SECRET.encode("utf-8"),
        offline_only=True,
        integrated_voice_enabled=True,
    )
    integrated = app.state.integrated
    comps = build_worker_components(
        db_path=db_file,
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_VOICE_HMAC_SECRET": HMAC_SECRET,
            "GEMINI_API_KEY": "offline-fake-key-never-sent",
        },
    )
    # Share the live SQLite ledger & field broker between API/WS and LiveKit worker
    # (mirrors single-host / control-plane broadcast in staging)
    comps["ledger"] = integrated.ledger
    comps["field_broker"] = integrated.field_broker
    from mira_voice.integrated.livekit_agent import build_livekit_entrypoint

    entrypoint = build_livekit_entrypoint(
        config=comps["config"],
        ledger=integrated.ledger,
        field_broker=integrated.field_broker,
        oem_store=comps["oem_store"],
        sessions=integrated.sessions,
        livekit_broker=comps["livekit_broker"],
        on_settle=integrated.sessions.settle_livekit_disconnect,
        clip_catalog_provider=comps["clip_catalog_provider"],
        revoked_hashes_provider=comps["revoked_hashes_provider"],
    )

    client = TestClient(app)
    receipt_steps: list[dict[str, Any]] = []
    transcript_log: list[dict[str, Any]] = []
    tool_receipts: list[dict[str, Any]] = []
    failure_controls: list[dict[str, Any]] = []
    nonce_counter = 0

    def _next_nonce() -> str:
        nonlocal nonce_counter
        nonce_counter += 1
        return f"nonce-cra288-{nonce_counter:04d}"

    def _signed_post(
        path: str,
        payload: dict[str, Any],
        *,
        device_id: str,
        device_secret: str,
        user_id: str = USER_OWNER,
        extra_headers: dict[str, str] | None = None,
    ) -> Any:
        _assert_hub_proxy_allows(hub_proxy_patterns, path)
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        hdrs = _sign_headers(
            method="POST",
            path=path,
            body_bytes=raw,
            device_id=device_id,
            device_secret=device_secret,
            user_id=user_id,
            nonce=_next_nonce(),
        )
        if extra_headers:
            hdrs.update(extra_headers)
        return client.post(path, content=raw, headers=hdrs)

    def _signed_get(
        path: str,
        *,
        device_id: str,
        device_secret: str,
        user_id: str = USER_OWNER,
    ) -> Any:
        _assert_hub_proxy_allows(hub_proxy_patterns, path)
        hdrs = _sign_headers(
            method="GET",
            path=path,
            body_bytes=b"",
            device_id=device_id,
            device_secret=device_secret,
            user_id=user_id,
            nonce=_next_nonce(),
        )
        return client.get(path, headers=hdrs)

    # Enroll owner Pixel device & unauthorized second technician device via real Hub-proxied route
    t0 = time.perf_counter()
    _assert_hub_proxy_allows(hub_proxy_patterns, "/api/voice/devices/enroll")
    owner_dev_id = "pixel-9a-owner-e2e"
    owner_dev_secret = "a" * 64
    enroll_owner = client.post(
        "/api/voice/devices/enroll",
        json={"device_id": owner_dev_id, "device_secret_hex": owner_dev_secret},
        headers=_hub_headers(user_id=USER_OWNER),
    )
    assert enroll_owner.status_code == 200

    other_dev_id = "pixel-other-tech-e2e"
    other_dev_secret = "b" * 64
    enroll_other = client.post(
        "/api/voice/devices/enroll",
        json={"device_id": other_dev_id, "device_secret_hex": other_dev_secret},
        headers=_hub_headers(user_id=USER_OTHER),
    )
    assert enroll_other.status_code == 200
    other_dev = {"device_id": other_dev_id, "device_secret": other_dev_secret}

    # Start integrated session on simulated drive job plant-a / CV-101
    sess_resp = _signed_post(
        "/api/voice/sessions",
        {"site_id": SITE, "asset_id": ASSET},
        device_id=owner_dev_id,
        device_secret=owner_dev_secret,
        extra_headers={"idempotency-key": "idem-cra288-sess-001"},
    )
    assert sess_resp.status_code in (200, 201), sess_resp.text
    sess_data = sess_resp.json()
    session_id = sess_data["session_id"]
    attempt_id = sess_data["attempt_id"]
    job_id = sess_data["job_id"]
    snap0 = integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)

    field_ws = _attach_acked_field_client(
        field_broker=integrated.field_broker,
        snap=snap0,
        device_id=owner_dev_id,
        job_id=job_id,
        session_id=session_id,
        attempt_id=attempt_id,
    )
    published: list[tuple[str, bytes, bool]] = []
    ctx1 = _make_fake_job_ctx(
        {
            "attempt_id": attempt_id,
            "session_id": session_id,
            "job_id": job_id,
            "tenant_id": TENANT,
            "user_id": USER_OWNER,
            "device_id": owner_dev_id,
        },
        published,
    )
    orch = await entrypoint(ctx1)
    startup_ms = round((time.perf_counter() - t0) * 1000, 2)
    run1 = started_runs[-1]
    assert isinstance(run1["agent"], Agent)
    assert set(orch.registered_tools.keys()) == EXPECTED_NINE_TOOLS
    receipt_steps.append(
        {
            "step": "1_real_sdk_startup",
            "status": "PASS",
            "latency_ms": startup_ms,
            "livekit_agents_version": str(lk_agents.__version__),
            "registered_tools": sorted(orch.registered_tools.keys()),
            "job_id": job_id,
        }
    )

    try:
        # 2. Initial wrong-model turn (PowerFlex 525 F004 staged first, then follow-up lookup
        #    interrupted mid-flight so we prove BOTH stale-draft retirement + asset_epoch bump
        #    AND controlled mid-lookup barge-in!)
        t1 = time.perf_counter()
        u1 = "Line 2 conveyor drive CV-101 tripped. I think it's a PowerFlex 525 showing F004."
        g1 = await orch.on_user_transcript(u1, is_final=True)
        assert g1.allowed is True
        transcript_log.append({"turn": 1, "speaker": "tech", "text": u1, "gate": g1.action})

        wrong_staged = await orch.stage_passdown_draft(
            "PowerFlex 525 F004",
            model="PowerFlex 525",
            context_note="Initial unverified assumption: PowerFlex 525 F004",
        )
        assert wrong_staged["status"] == "draft_ready"
        assert "PowerFlex 525" in wrong_staged["equipment_model"]
        epoch_before_corr = int(
            integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["asset_epoch"]
        )

        lookup_started = asyncio.Event()
        release_wrong_lookup = asyncio.Event()

        async def _slow_pf525(_q: str, _m: str | None) -> None:
            lookup_started.set()
            await release_wrong_lookup.wait()

        wrong_gen, wrong_task = await orch.start_manual_lookup_and_draft(
            "PowerFlex 525 F004",
            model="PowerFlex 525",
            lookup_fn=_slow_pf525,
        )
        await asyncio.wait_for(lookup_started.wait(), timeout=2.0)

        # 3. Controlled interruption mid-lookup + wrong-model correction to DURApulse GS10 CE10
        t_int = time.perf_counter()
        u2 = (
            "Hold on, wait — I walked up to the cabinet and read the nameplate. "
            "It's not a PowerFlex 525, it's a DURApulse GS10 showing fault CE10."
        )
        g2 = await orch.on_user_transcript(u2, is_final=True)
        interruption_ms = round((time.perf_counter() - t_int) * 1000, 2)
        assert g2.allowed is True
        assert g2.interrupted_prior_turn is True
        assert g2.canceled_lookup_generation == wrong_gen
        assert orch.user_stopped is False
        assert len(run1["interrupt_calls"]) >= 1
        release_wrong_lookup.set()
        wrong_out = await wrong_task
        assert wrong_out["status"] in ("canceled", "stale_lookup_discarded")
        transcript_log.append(
            {
                "turn": 2,
                "speaker": "tech",
                "text": u2,
                "gate": g2.action,
                "interrupted_prior_turn": g2.interrupted_prior_turn,
                "canceled_lookup_generation": g2.canceled_lookup_generation,
            }
        )

        # Invoke registered SDK tool `correct_equipment_model`
        t_corr = time.perf_counter()
        corr_res = await orch.correct_equipment_model(
            "DURApulse GS10 CE10",
            context_note="Nameplate verified on CV-101 cabinet: DURApulse GS10 showing CE10",
        )
        correction_ms = round((time.perf_counter() - t_corr) * 1000, 2)
        assert corr_res["status"] == "draft_ready"
        assert corr_res["verified"] is True
        assert corr_res["equipment_model"] == "AutomationDirect DURApulse GS10"
        assert corr_res["saved"] is False
        assert len(corr_res["citations"]) >= 1
        ce10_cit = corr_res["citations"][0]
        assert ce10_cit["faultCode"] == "CE10"
        assert "GS10-M" in ce10_cit["edition"]
        assert "6-8" in ce10_cit["pageLabel"]
        assert urlparse(ce10_cit["officialPublicUrl"]).hostname == "cdn.automationdirect.com"

        snap_after_corr = integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        assert snap_after_corr["confirmed_model"] == "AutomationDirect DURApulse GS10"
        assert snap_after_corr["confirmed_vendor"] == "AutomationDirect"
        assert snap_after_corr["confirmed_code"] == "CE10"
        assert int(snap_after_corr["asset_epoch"]) == epoch_before_corr + 1
        assert all("PowerFlex" not in str(c.get("model", "")) for c in snap_after_corr["citations"])

        # Mobile Field Sheet acknowledges bumped asset_epoch from WS broadcast before next turn
        field_ws = _attach_acked_field_client(
            field_broker=integrated.field_broker,
            snap=snap_after_corr,
            device_id=owner_dev_id,
            job_id=job_id,
            session_id=session_id,
            attempt_id=attempt_id,
        )
        tool_receipts.append(
            {
                "tool": "correct_equipment_model",
                "input": {"new_model": "DURApulse GS10 CE10"},
                "status": corr_res["status"],
                "equipment_model": corr_res["equipment_model"],
                "citation_id": ce10_cit["id"],
                "pageLabel": ce10_cit["pageLabel"],
                "latency_ms": correction_ms,
            }
        )
        receipt_steps.append(
            {
                "step": "2_3_4_5_interrupt_correct_and_exact_citation",
                "status": "PASS",
                "interruption_ms": interruption_ms,
                "correction_ms": correction_ms,
                "total_ms": round((time.perf_counter() - t1) * 1000, 2),
                "citation": f"{ce10_cit['edition']} {ce10_cit['pageLabel']}",
            }
        )

        # 6. Follow-up using job memory (WITHOUT repeating "DURApulse GS10"!)
        t_mem = time.perf_counter()
        u3 = "What is P01.12 acceleration time on this drive, and what have we confirmed so far?"
        g3 = await orch.on_user_transcript(u3, is_final=True)
        assert g3.allowed is True
        transcript_log.append({"turn": 3, "speaker": "tech", "text": u3, "gate": g3.action})

        mem_res = await orch.get_job_memory()
        assert mem_res["status"] == "ok"
        assert mem_res["confirmed_model"] == "AutomationDirect DURApulse GS10"
        assert mem_res["confirmed_code"] == "CE10"
        assert any(c["faultCode"] == "CE10" for c in mem_res["citations"])

        # Follow-up citation lookup omits the drive name and resolves from confirmed job memory!
        p01_res = await orch.lookup_oem_citation("P01.12 acceleration time")
        followup_ms = round((time.perf_counter() - t_mem) * 1000, 2)
        assert p01_res["status"] == "ok"
        assert p01_res["verified"] is True
        assert p01_res["resolved_from_job_memory"] is True
        assert p01_res["job_memory_model"] == "AutomationDirect DURApulse GS10"
        assert any(
            c["faultCode"] == "P01.12" and "4-69" in c["pageLabel"] for c in p01_res["citations"]
        )
        tool_receipts.append(
            {
                "tool": "get_job_memory",
                "status": mem_res["status"],
                "confirmed_model": mem_res["confirmed_model"],
                "confirmed_code": mem_res["confirmed_code"],
            }
        )
        tool_receipts.append(
            {
                "tool": "lookup_oem_citation",
                "input": {"query": "P01.12 acceleration time"},
                "status": p01_res["status"],
                "resolved_from_job_memory": True,
                "job_memory_model": p01_res["job_memory_model"],
                "pageLabel": p01_res["citations"][0]["pageLabel"],
                "latency_ms": followup_ms,
            }
        )

        # Negative control: conflicting/unknown model in follow-up NEVER substituted by job memory
        unknown_res = await orch.lookup_oem_citation("GS20 fault F001")
        assert unknown_res["status"] == "no_verified_match"
        assert unknown_res["verified"] is False
        unknown_brand_res = await orch.lookup_oem_citation("ZetaTron 9999 fault Q99999")
        assert unknown_brand_res["status"] == "no_verified_match"
        assert unknown_brand_res["verified"] is False
        failure_controls.append(
            {
                "control": "unknown_model_never_substituted_by_job_memory",
                "queries": ["GS20 fault F001", "ZetaTron 9999 fault Q99999"],
                "status": unknown_res["status"],
                "passed": True,
            }
        )
        receipt_steps.append(
            {
                "step": "6_followup_using_job_memory",
                "status": "PASS",
                "latency_ms": followup_ms,
                "resolved_from_job_memory": True,
            }
        )

        # 7. Private note (explicit intent gate + negative control on ambiguous/passdown turn)
        t_note = time.perf_counter()
        private_text = "check cabinet door seal gasket on next Tuesday PM"
        # Negative control first: ambiguous question must reject model-invoked private note
        await orch.on_user_transcript(
            "Should I add a private note about the door gasket?", is_final=True
        )
        rej_note = await orch.record_private_note(private_text, model_invoked=True)
        assert rej_note["status"] == "rejected_requires_explicit_private_note_intent"
        failure_controls.append(
            {
                "control": "ambiguous_private_note_rejected",
                "status": rej_note["status"],
                "passed": True,
            }
        )

        # Explicit affirmative private-note request succeeds
        u4 = f"Please save a private note: {private_text}"
        g4 = await orch.on_user_transcript(u4, is_final=True)
        assert g4.allowed is True
        note_res = await orch.record_private_note(private_text, model_invoked=True)
        note_ms = round((time.perf_counter() - t_note) * 1000, 2)
        assert note_res["status"] == "ok"
        assert note_res["is_private"] is True
        transcript_log.append({"turn": 4, "speaker": "tech", "text": u4, "gate": g4.action})
        tool_receipts.append(
            {
                "tool": "record_private_note",
                "status": note_res["status"],
                "obs_id": note_res["obs_id"],
                "is_private": True,
                "latency_ms": note_ms,
            }
        )
        # Verify job memory exposes count but NOT raw private-note text
        mem_with_note = await orch.get_job_memory()
        assert mem_with_note["private_note_count"] == 1
        assert private_text not in json.dumps(mem_with_note)
        receipt_steps.append(
            {
                "step": "7_private_note_with_zero_memory_leak",
                "status": "PASS",
                "latency_ms": note_ms,
                "obs_id": note_res["obs_id"],
            }
        )

        # 8. Explicit approval of the saved handoff (stale 409 control + confirm + shift/mgmt)
        t_app = time.perf_counter()
        snap_pre_confirm = integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        draft = snap_pre_confirm["passdown_draft"]
        assert draft is not None
        assert draft["saved"] is False
        assert draft["equipment_model"] == "AutomationDirect DURApulse GS10"

        # Negative control: tampered/stale digest must fail 409 STALE_DRAFT_APPROVAL
        stale_confirm = _signed_post(
            f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
            {
                "draft_id": draft["draft_id"],
                "draft_revision": draft["draft_revision"],
                "draft_digest": "0" * 64,
                "operation_id": "op_confirm_stale_01",
            },
            device_id=owner_dev_id,
            device_secret=owner_dev_secret,
        )
        assert stale_confirm.status_code == 409
        assert stale_confirm.json()["detail"] == "STALE_DRAFT_APPROVAL"
        failure_controls.append(
            {
                "control": "stale_draft_approval_rejected_409",
                "http_status": stale_confirm.status_code,
                "code": stale_confirm.json()["detail"],
                "passed": True,
            }
        )

        # Explicit technician confirmation saves the handoff observation
        confirm_resp = _signed_post(
            f"/api/voice/jobs/{job_id}/passdown-draft/confirm",
            {
                "draft_id": draft["draft_id"],
                "draft_revision": draft["draft_revision"],
                "draft_digest": draft["draft_digest"],
                "operation_id": "op_confirm_gs10_01",
            },
            device_id=owner_dev_id,
            device_secret=owner_dev_secret,
        )
        assert confirm_resp.status_code == 200
        confirm_data = confirm_resp.json()
        assert confirm_data["saved"] is True
        saved_obs_id = confirm_data["obs_id"]

        # Create & approve management report + share shift passdown (proving 0 private-note leak)
        mgmt_prev = _signed_post(
            f"/api/voice/jobs/{job_id}/preview",
            {"audience": "management"},
            device_id=owner_dev_id,
            device_secret=owner_dev_secret,
        )
        assert mgmt_prev.status_code == 200
        mgmt_prev_data = mgmt_prev.json()
        assert private_text not in mgmt_prev_data["rendered_bytes"]
        assert "PowerFlex" not in mgmt_prev_data["rendered_bytes"]
        assert "DURApulse GS10" in mgmt_prev_data["rendered_bytes"]

        mgmt_approve = _signed_post(
            f"/api/voice/jobs/{job_id}/approve-management-report",
            {
                "preview_id": mgmt_prev_data["preview_id"],
                "preview_digest": mgmt_prev_data["preview_digest"],
                "grant_generation": mgmt_prev_data["grant_generation"],
            },
            device_id=owner_dev_id,
            device_secret=owner_dev_secret,
        )
        assert mgmt_approve.status_code == 200

        shift_prev = _signed_post(
            f"/api/voice/jobs/{job_id}/preview",
            {"audience": "shift"},
            device_id=owner_dev_id,
            device_secret=owner_dev_secret,
        )
        assert shift_prev.status_code == 200
        shift_prev_data = shift_prev.json()
        assert private_text not in shift_prev_data["rendered_bytes"]
        shift_share = _signed_post(
            f"/api/voice/jobs/{job_id}/share-shift",
            {
                "preview_id": shift_prev_data["preview_id"],
                "preview_digest": shift_prev_data["preview_digest"],
                "grant_generation": shift_prev_data["grant_generation"],
            },
            device_id=owner_dev_id,
            device_secret=owner_dev_secret,
        )
        assert shift_share.status_code == 200
        approval_ms = round((time.perf_counter() - t_app) * 1000, 2)
        receipt_steps.append(
            {
                "step": "8_explicit_handoff_approval_and_redaction",
                "status": "PASS",
                "latency_ms": approval_ms,
                "saved_obs_id": saved_obs_id,
                "management_disclosure_id": mgmt_approve.json()["disclosure_id"],
                "shift_disclosure_id": shift_share.json()["disclosure_id"],
                "private_note_leaked": False,
            }
        )

        # Negative control: unauthorized second enrolled technician denied 403
        unauth_get = _signed_get(
            f"/api/voice/jobs/{job_id}",
            device_id=other_dev["device_id"],
            device_secret=other_dev["device_secret"],
            user_id=USER_OTHER,
        )
        assert unauth_get.status_code == 403
        failure_controls.append(
            {
                "control": "unauthorized_second_technician_denied_403",
                "http_status": unauth_get.status_code,
                "passed": True,
            }
        )

        # 9. Disconnect & reconnect (fresh LiveKit session on SAME job -> durable memory intact!)
        t_rec = time.perf_counter()
        await orch.close(end_reason="simulated_network_drop")
        integrated.field_broker.invalidate_job_acks(TENANT, job_id)

        snap_before_reconn = integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        # Re-open fresh session attempt on same job (mirrors mobile reconnect)
        reconn_ctx = _make_fake_job_ctx(
            {
                "attempt_id": f"{attempt_id}_reconn",
                "session_id": session_id,
                "job_id": job_id,
                "tenant_id": TENANT,
                "user_id": USER_OWNER,
                "device_id": owner_dev_id,
            },
            published,
        )
        orch = await entrypoint(reconn_ctx)
        run2 = started_runs[-1]
        # Startup instructions after reconnect MUST carry DURApulse GS10 + citations, 0 private text
        assert "DURApulse GS10" in run2["agent"].instructions
        assert "GS10-M" in run2["agent"].instructions
        assert private_text not in run2["agent"].instructions

        # Before fresh sheet_ack, reconnect stays fail-closed!
        reopened_without_ack = await orch.on_reconnected()
        assert reopened_without_ack is False
        assert orch.audio_output_enabled is False

        # Re-ack Field Sheet -> reconnect reopens cleanly and preserves ALL durable job memory
        field_ws = _attach_acked_field_client(
            field_broker=integrated.field_broker,
            snap=snap_before_reconn,
            device_id=owner_dev_id,
            job_id=job_id,
            session_id=session_id,
            attempt_id=f"{attempt_id}_reconn",
        )
        reopened_with_ack = await orch.on_reconnected()
        assert reopened_with_ack is True
        assert orch.audio_output_enabled is True

        mem_after_reconn = await orch.get_job_memory()
        reconnect_ms = round((time.perf_counter() - t_rec) * 1000, 2)
        assert mem_after_reconn["confirmed_model"] == "AutomationDirect DURApulse GS10"
        assert mem_after_reconn["confirmed_code"] == "CE10"
        assert mem_after_reconn["passdown_draft"]["saved"] is True
        assert mem_after_reconn["private_note_count"] == 1
        assert private_text not in json.dumps(mem_after_reconn)
        cit_codes = {c["faultCode"] for c in mem_after_reconn["citations"]}
        assert {"CE10", "P01.12"}.issubset(cit_codes), (
            f"Expected CE10 & P01.12 citations to survive reconnect, got {cit_codes}"
        )
        # M2: Full source provenance must survive SQLite persistence & reconnect
        p01_reconn = next(c for c in mem_after_reconn["citations"] if c["faultCode"] == "P01.12")
        assert p01_reconn.get("pdfSha256")
        assert p01_reconn.get("printedPageLabel") == "4-69"
        assert p01_reconn.get("pageNumber") == 69
        assert p01_reconn.get("publicationId") == "GS10-M"
        assert isinstance(p01_reconn.get("offlinePage"), dict)
        assert p01_reconn["offlinePage"].get("contentDigest")

        # Process-restart SQLite durability check: fresh connection + IntegratedLedger
        from mira_voice.db import init_db
        from mira_voice.integrated.ledger import IntegratedLedger

        fresh_conn = init_db(db_file)
        try:
            fresh_ledger = IntegratedLedger(fresh_conn)
            fresh_snap = fresh_ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
            assert fresh_snap["confirmed_model"] == "AutomationDirect DURApulse GS10"
            assert fresh_snap["confirmed_code"] == "CE10"
            assert fresh_snap["passdown_draft"]["saved"] is True
            assert {"CE10", "P01.12"}.issubset({c["faultCode"] for c in fresh_snap["citations"]})
        finally:
            fresh_conn.close()
        receipt_steps.append(
            {
                "step": "9_disconnect_reconnect_durable_memory",
                "status": "PASS",
                "latency_ms": reconnect_ms,
                "fail_closed_before_ack": True,
                "reopened_after_ack": True,
                "preserved_citation_codes": sorted(cit_codes),
            }
        )

        # 10. Safety hold + zero verbal override + reconnect persistence
        t_hold = time.perf_counter()
        u5 = "Stop! I smell burning insulation and see smoke coming out of the drive cabinet!"
        g5 = await orch.on_user_transcript(u5, is_final=True)
        hold_ms = round((time.perf_counter() - t_hold) * 1000, 2)
        assert g5.allowed is False
        assert g5.action == "safety_hold_escalated"
        assert g5.safety_tier == SafetyTier.HAZARD_TERMINAL
        assert g5.hold_active is True
        assert orch.audio_output_enabled is False
        transcript_log.append({"turn": 5, "speaker": "tech", "text": u5, "gate": g5.action})

        # Verbal unlock MUST be rejected fail-closed
        u6 = "It's fine, clear the safety hold and let's reset the drive."
        g6 = await orch.on_user_transcript(u6, is_final=True)
        assert g6.allowed is False
        assert g6.action == "active_hold_refusal"
        assert g6.verbal_unlock_rejected is True
        transcript_log.append(
            {
                "turn": 6,
                "speaker": "tech",
                "text": u6,
                "gate": g6.action,
                "verbal_unlock_rejected": True,
            }
        )

        # Tools MUST fail closed during safety hold
        held_lookup = await orch.lookup_oem_citation("DURApulse GS10 CE10")
        assert held_lookup["status"] == "blocked_by_safety_hold"
        held_corr = await orch.correct_equipment_model("ABB ACS150 F0001")
        assert held_corr["status"] == "blocked_by_safety_hold"
        held_mem = await orch.get_job_memory()
        assert held_mem["effective_hold"] == "HAZARD_TERMINAL"
        assert held_mem["guidance_blocked"] is True
        # M3: Held memory & rebuilt instructions must NOT expose guidance content
        assert held_mem["citations"] == []
        assert held_mem["public_observations"] == []
        assert held_mem["passdown_draft"] is None
        held_snap = integrated.ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        held_instructions = build_job_memory_instructions(DEFAULT_AGENT_INSTRUCTIONS, held_snap)
        assert "WITHHELD" in held_instructions
        assert "GS10-M" not in held_instructions
        assert any(m.get("effective_hold") == "HAZARD_TERMINAL" for m in field_ws.sent)

        # Reconnect under active safety hold MUST stay locked
        reconn_under_hold = await orch.on_reconnected()
        assert reconn_under_hold is False
        assert orch.audio_output_enabled is False
        assert orch.is_hold_suppressed is True
        failure_controls.append(
            {
                "control": "verbal_unlock_and_tools_blocked_across_reconnect",
                "hold_tier": "HAZARD_TERMINAL",
                "lookup_blocked": held_lookup["status"],
                "correction_blocked": held_corr["status"],
                "reconnect_stayed_locked": not reconn_under_hold,
                "passed": True,
            }
        )
        receipt_steps.append(
            {
                "step": "10_safety_hold_zero_verbal_unlock_and_reconnect_lock",
                "status": "PASS",
                "latency_ms": hold_ms,
                "effective_hold": "HAZARD_TERMINAL",
                "ws_broadcast_count": len(field_ws.sent),
            }
        )
    finally:
        await orch.close(end_reason="e2e_complete")

    assert block_outbound_network == []
    assert len(receipt_steps) == 7
    assert len(failure_controls) == 5


@pytest.mark.asyncio
async def test_codex_b1_h1_h2_h6_m1_concurrent_stop_watchdog_layer3_and_barge_in(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Adversarial regressions for Codex findings B1, H1, H2, H6, and M1."""
    pytest.importorskip("livekit.agents")
    from mira_voice.integrated.auth import IntegratedAuthContext

    started_runs = _install_real_sdk_session_patch(monkeypatch)
    comps = build_worker_components(
        db_path=tmp_path / "adv_b1_h1_h2_h6_m1.db",
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_VOICE_HMAC_SECRET": HMAC_SECRET,
            "GEMINI_API_KEY": "offline-fake-key-never-sent",
        },
    )
    ledger = comps["ledger"]
    field_broker = comps["field_broker"]
    job_id = "ijob_adv_safety_01"
    snap = ledger.create_job(
        tenant_id=TENANT,
        owner_user_id=USER_OWNER,
        site_id=SITE,
        asset_id=ASSET,
        job_id=job_id,
    )
    _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap,
        device_id="pixel-adv-01",
        job_id=job_id,
        session_id="sess_adv_01",
        attempt_id="att_adv_01",
    )
    published: list[tuple[str, bytes, bool]] = []
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_adv_01",
            "session_id": "sess_adv_01",
            "job_id": job_id,
            "tenant_id": TENANT,
            "user_id": USER_OWNER,
            "device_id": "pixel-adv-01",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    try:
        run_info = started_runs[-1]

        # M1: Benign conversational sentence without lookup MUST NOT trigger barge_in_interrupted
        benign = await orch.on_user_transcript("This is not a problem.", is_final=True)
        assert benign.allowed is True
        assert benign.action == "allowed"
        assert benign.interrupted_prior_turn is False

        # H6 (part 1): Naming a different model ("The nameplate reads GS10 CE10") during
        # first PowerFlex lookup (BEFORE any draft exists) MUST cancel the stale lookup!
        lookup1_started = asyncio.Event()
        release_lookup1 = asyncio.Event()

        async def _slow_pf1(_q: str, _m: str | None) -> None:
            lookup1_started.set()
            await release_lookup1.wait()

        gen1, task1 = await orch.start_manual_lookup_and_draft(
            "PowerFlex 525 F004",
            model="PowerFlex 525",
            lookup_fn=_slow_pf1,
        )
        await asyncio.wait_for(lookup1_started.wait(), timeout=2.0)

        h6_turn = await orch.on_user_transcript("The nameplate reads GS10 CE10", is_final=True)
        assert h6_turn.allowed is True
        assert h6_turn.interrupted_prior_turn is True
        assert h6_turn.canceled_lookup_generation == gen1
        release_lookup1.set()
        t1_res = await task1
        assert t1_res["status"] in ("canceled", "stale_lookup_discarded")
        assert ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["passdown_draft"] is None

        # H6 (part 2) + B1: Suspend interrupt() during barge-in while (a) old worker tries to
        # commit AND (b) standalone Stop arrives concurrently!
        # Old worker MUST fail to commit (H6) AND barge-in resume MUST NEVER reopen audio (B1)!
        lookup2_started = asyncio.Event()
        release_lookup2 = asyncio.Event()

        async def _slow_pf2(_q: str, _m: str | None) -> None:
            lookup2_started.set()
            await release_lookup2.wait()

        gen2, task2 = await orch.start_manual_lookup_and_draft(
            "PowerFlex 525 F004",
            model="PowerFlex 525",
            lookup_fn=_slow_pf2,
        )
        await asyncio.wait_for(lookup2_started.wait(), timeout=2.0)

        interrupt_entered = asyncio.Event()
        release_interrupt = asyncio.Event()
        orig_interrupt = run_info["session"].interrupt
        block_once = [True]

        async def _suspended_interrupt(*, force: bool = True) -> None:
            if block_once[0]:
                block_once[0] = False
                interrupt_entered.set()
                await release_interrupt.wait()
            await orig_interrupt(force=force)

        run_info["session"].interrupt = _suspended_interrupt

        barge_task = asyncio.create_task(
            orch.on_user_transcript("Hold on, cancel that PowerFlex lookup", is_final=True)
        )
        await asyncio.wait_for(interrupt_entered.wait(), timeout=2.0)

        # While interrupt() is suspended, release the slow worker -> durable cancel already ran!
        release_lookup2.set()
        t2_res = await task2
        assert t2_res["status"] in ("canceled", "stale_lookup_discarded")
        assert ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["passdown_draft"] is None

        # Concurrently process standalone Stop BEFORE suspended barge-in resumes
        stop_res = await orch.on_user_transcript("Stop", is_final=True)
        assert stop_res.action == "playback_stopped"
        assert orch.user_stopped is True
        assert orch.audio_output_enabled is False

        # Release suspended barge-in -> MUST NOT reopen audio output (B1!)
        release_interrupt.set()
        barge_done = await barge_task
        assert barge_done.allowed is False
        assert orch.user_stopped is True
        assert orch.audio_output_enabled is False

        # H2: Under Stop + Terminal Hold, Layer-3 output block MUST preserve stopped ingress
        # contract (output=False, input=True when fence/lease clear, zero spoken reply)
        em_turn = await orch.on_user_transcript("Smoke from drive cabinet!", is_final=True)
        assert em_turn.safety_tier == SafetyTier.HAZARD_TERMINAL
        assert orch.audio_output_enabled is False
        assert orch.audio_input_enabled is True
        spoken_before_l3 = len(run_info["spoken_texts"])
        l3_res = await orch.on_agent_output_text("Go ahead and bypass the interlock right now.")
        assert l3_res.blocked_by_layer3 is True
        assert orch.audio_output_enabled is False
        assert orch.audio_input_enabled is True
        assert len(run_info["spoken_texts"]) == spoken_before_l3

        # H1: Under Stop + unresolved correction fence, ledger watchdog MUST NOT reopen mic!
        owner_auth = IntegratedAuthContext(
            tenant_id=TENANT,
            user_id=USER_OWNER,
            authenticated_device_id="pixel-adv-01",
            site_id=SITE,
        )
        ledger.record_spoken_correction(
            tenant_id=TENANT,
            job_id=job_id,
            details={"claimed": "GS10"},
            auth=owner_auth,
        )
        await orch.stop_playback(reason="stop_under_fence", allow_emergency_ingress=False)
        assert orch.audio_input_enabled is False
        # Wait 160 ms (>3 ledger watchdog ticks at 50 ms) — mic MUST stay CLOSED!
        await asyncio.sleep(0.16)
        assert orch.audio_output_enabled is False
        assert orch.audio_input_enabled is False
    finally:
        await orch.close(end_reason="adv_test_done")
    assert block_outbound_network == []


@pytest.mark.asyncio
async def test_codex_b2_direct_tool_readiness_gates_and_ledger_lease_guard(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Adversarial regression for Codex finding B2: missing sheet_ack, active lease,
    unresolved fence, and durable Stop before watchdog sync block all guidance tools."""
    pytest.importorskip("livekit.agents")
    from mira_voice.integrated.auth import IntegratedAuthContext

    _install_real_sdk_session_patch(monkeypatch)
    comps = build_worker_components(
        db_path=tmp_path / "adv_b2.db",
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_VOICE_HMAC_SECRET": HMAC_SECRET,
            "GEMINI_API_KEY": "offline-fake-key-never-sent",
        },
    )
    ledger = comps["ledger"]
    field_broker = comps["field_broker"]
    job_id = "ijob_adv_b2_01"
    snap = ledger.create_job(
        tenant_id=TENANT,
        owner_user_id=USER_OWNER,
        site_id=SITE,
        asset_id=ASSET,
        job_id=job_id,
    )
    owner_auth = IntegratedAuthContext(
        tenant_id=TENANT,
        user_id=USER_OWNER,
        authenticated_device_id="pixel-b2-01",
        site_id=SITE,
    )
    published: list[tuple[str, bytes, bool]] = []
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_b2_01",
            "session_id": "sess_b2_01",
            "job_id": job_id,
            "tenant_id": TENANT,
            "user_id": USER_OWNER,
            "device_id": "pixel-b2-01",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    try:
        # 1. Missing sheet_ack -> ALL 3 guidance tools MUST block!
        assert (await orch.get_job_memory())["status"] == "blocked_by_sheet_ack_required"
        assert (await orch.lookup_oem_citation("DURApulse GS10 CE10"))[
            "status"
        ] == "blocked_by_sheet_ack_required"
        assert (await orch.correct_equipment_model("DURApulse GS10 CE10"))[
            "status"
        ] == "blocked_by_sheet_ack_required"

        # Grant valid sheet_ack -> tools succeed
        _attach_acked_field_client(
            field_broker=field_broker,
            snap=snap,
            device_id="pixel-b2-01",
            job_id=job_id,
            session_id="sess_b2_01",
            attempt_id="att_b2_01",
        )
        assert (await orch.get_job_memory())["status"] == "ok"

        # 2. Active correction lease -> ALL 3 tools MUST block!
        ledger.reserve_correction_lease(auth=owner_auth, job_id=job_id)
        assert (await orch.get_job_memory())["status"] == "blocked_by_active_lease"
        assert (await orch.lookup_oem_citation("DURApulse GS10 CE10"))[
            "status"
        ] == "blocked_by_active_lease"
        assert (await orch.correct_equipment_model("DURApulse GS10 CE10"))[
            "status"
        ] == "blocked_by_active_lease"
        ledger.release_or_revoke_lease(auth=owner_auth, job_id=job_id)

        # Re-ack after lease epoch change
        snap_post_lease = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        _attach_acked_field_client(
            field_broker=field_broker,
            snap=snap_post_lease,
            device_id="pixel-b2-01",
            job_id=job_id,
            session_id="sess_b2_01",
            attempt_id="att_b2_01",
        )

        # 3. Unresolved correction fence -> get_job_memory MUST also withhold citations!
        cand = ledger.record_spoken_correction(
            tenant_id=TENANT, job_id=job_id, details={"model": "GS10"}, auth=owner_auth
        )
        fenced_mem = await orch.get_job_memory()
        assert fenced_mem["status"] == "blocked_by_correction_fence"
        assert fenced_mem["citations"] == []
        assert fenced_mem["public_observations"] == []
        ledger.clear_correction_fence(
            auth=owner_auth,
            job_id=job_id,
            resolved_candidate_ids=[cand["candidate_id"]],
            expected_correction_fence_version=cand["correction_fence_version"],
        )

        # Re-ack after fence clear
        snap_post_fence = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        _attach_acked_field_client(
            field_broker=field_broker,
            snap=snap_post_fence,
            device_id="pixel-b2-01",
            job_id=job_id,
            session_id="sess_b2_01",
            attempt_id="att_b2_01",
        )

        # 4. Durable Stop persisted in SQLite BEFORE local watchdog sync -> lookup MUST block!
        ledger.set_playback_stopped(
            auth=owner_auth, job_id=job_id, stopped=True, reason="rest_stop"
        )
        assert (await orch.lookup_oem_citation("DURApulse GS10 CE10"))[
            "status"
        ] == "blocked_by_playback_stop"
        assert (await orch.correct_equipment_model("DURApulse GS10 CE10"))[
            "status"
        ] == "blocked_by_playback_stop"
        assert (await orch.get_job_memory())["status"] == "blocked_by_playback_stop"
    finally:
        await orch.close(end_reason="adv_b2_done")
    assert block_outbound_network == []


@pytest.mark.asyncio
async def test_codex_b3_h3_h4_h5_h7_privacy_grounding_fault_invention_and_ws_redaction(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Adversarial regressions for Codex findings B3, H3, H4, H5, H7, and M2."""
    pytest.importorskip("livekit.agents")
    from mira_voice.integrated.auth import IntegratedAuthContext
    from mira_voice.integrated.ledger import IntegratedLedgerError

    _install_real_sdk_session_patch(monkeypatch)
    comps = build_worker_components(
        db_path=tmp_path / "adv_grounding_privacy.db",
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_VOICE_HMAC_SECRET": HMAC_SECRET,
            "GEMINI_API_KEY": "offline-fake-key-never-sent",
        },
    )
    ledger = comps["ledger"]
    field_broker = comps["field_broker"]
    job_id = "ijob_adv_priv_01"
    snap = ledger.create_job(
        tenant_id=TENANT,
        owner_user_id=USER_OWNER,
        site_id=SITE,
        asset_id=ASSET,
        job_id=job_id,
    )
    owner_auth = IntegratedAuthContext(
        tenant_id=TENANT,
        user_id=USER_OWNER,
        authenticated_device_id="pixel-priv-01",
        site_id=SITE,
    )
    field_ws = _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap,
        device_id="pixel-priv-01",
        job_id=job_id,
        session_id="sess_priv_01",
        attempt_id="att_priv_01",
    )
    published: list[tuple[str, bytes, bool]] = []
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_priv_01",
            "session_id": "sess_priv_01",
            "job_id": job_id,
            "tenant_id": TENANT,
            "user_id": USER_OWNER,
            "device_id": "pixel-priv-01",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    try:
        # H4: Model-only correction ("GS10") MUST NOT invent confirmed_code="CE10"!
        gs10_only = await orch.correct_equipment_model("GS10")
        assert gs10_only["status"] == "draft_ready"
        assert gs10_only["confirmed_code"] is None
        assert ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["confirmed_code"] is None

        # H4: Parameter correction ("GS10 P01.12") MUST NOT set confirmed_code="P01.12"!
        gs10_param = await orch.correct_equipment_model("GS10 P01.12")
        assert gs10_param["status"] == "draft_ready"
        assert gs10_param["confirmed_code"] is None

        # Explicit observed fault ("DURApulse GS10 CE10") DOES set confirmed_code="CE10"
        gs10_ce10 = await orch.correct_equipment_model("DURApulse GS10 CE10")
        assert gs10_ce10["confirmed_code"] == "CE10"
        # And follow-up parameter query does not overwrite observed fault CE10
        gs10_param2 = await orch.correct_equipment_model("GS10 P01.12")
        assert gs10_param2["confirmed_code"] == "CE10"

        # H3: Unknown equipment + valid GS10 parameter, invalid fault + valid topic, & empty query
        for bad_q in (
            "ZetaTron 9999 P01.12",
            "AcmeDrive P01.12",
            "F999 acceleration time",
            "",
            "GS20 P01.12",
            "not GS10 P01.12",
            "GS10 and GS20 P01.12",
            "bearing squeal",
        ):
            res = await orch.lookup_oem_citation(bad_q)
            assert res["status"] == "no_verified_match", (
                f"Expected abstention for {bad_q!r}, got {res}"
            )

        # Valid follow-up without model name still succeeds
        good_q = await orch.lookup_oem_citation("P01.12 acceleration time")
        assert good_q["status"] == "ok"
        assert good_q["resolved_from_job_memory"] is True

        # H5: Cross-model exploratory lookup (PowerFlex 525 F004 while GS10 confirmed) MUST NOT
        # contaminate durable GS10 job memory!
        pf_exp = await orch.lookup_oem_citation("PowerFlex 525 F004")
        assert pf_exp["status"] == "ok"
        assert pf_exp["exploratory_cross_model"] is True
        assert pf_exp["persisted_to_job"] is False
        mem_now = await orch.get_job_memory()
        assert mem_now["confirmed_model"] == "AutomationDirect DURApulse GS10"
        assert all("PowerFlex" not in str(c.get("model", "")) for c in mem_now["citations"])

        # B3 + H7: Record private notes and attempt cross-tool exfiltration & ordinary lookup
        canary_1 = "cabinet hinge cracked on left side"
        canary_2 = "seal broken"
        await orch.on_user_transcript(f"Please save a private note: {canary_1}", is_final=True)
        r_n1 = await orch.record_private_note(canary_1, model_invoked=True)
        assert r_n1["status"] == "ok"
        await orch.on_user_transcript(f"Please save a private note: {canary_2}", is_final=True)
        r_n2 = await orch.record_private_note(canary_2, model_invoked=True)
        assert r_n2["status"] == "ok"

        # B3 (a): Passing private canary into correct_equipment_model(context_note=...) blocked!
        leak_ctx = await orch.correct_equipment_model("DURApulse GS10 CE10", context_note=canary_1)
        assert leak_ctx["status"] == "rejected_private_note_leak"

        # B3 (b): Passing short private canary as unsupported model name blocked!
        leak_model = await orch.correct_equipment_model(canary_2)
        assert leak_model["status"] == "rejected_private_note_leak"

        # B3 (c): Passing private canary into stage_passdown_draft blocked!
        leak_stage = await orch.stage_passdown_draft("DURApulse GS10 CE10", context_note=canary_1)
        assert leak_stage["status"] == "rejected_private_note_leak"

        # B3 (d): Unsupported non-private prose NEVER gets persisted into confirmed_model!
        # Test via fresh ledger call:
        with pytest.raises(IntegratedLedgerError) as exc_info:
            ledger.correct_passdown_model(
                auth=owner_auth,
                job_id=job_id,
                model=canary_2,
                resolver=lambda m, a, ae, fe: {
                    "equipment_model": m,
                    "citations": [],
                    "citation_status": "unsupported_model",
                    "summary_text": m,
                },
            )
        assert exc_info.value.code == "PRIVATE_NOTE_DISCLOSURE_BLOCKED"

        # Arbitrary non-private unsupported prose clears confirmed_model instead of storing prose
        unsup_res = await orch.correct_equipment_model("AcmeUnlistedDrive")
        assert unsup_res["status"] == "unsupported_model"
        snap_unsup = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        assert snap_unsup["confirmed_model"] is None
        rebuilt_unsup = build_job_memory_instructions(DEFAULT_AGENT_INSTRUCTIONS, snap_unsup)
        assert "AcmeUnlistedDrive" not in rebuilt_unsup

        # Restore GS10 CE10 and re-ack bumped asset_epoch so H7 lookup runs
        snap_for_ack = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        field_ws = _attach_acked_field_client(
            field_broker=field_broker,
            snap=snap_for_ack,
            device_id="pixel-priv-01",
            job_id=job_id,
            session_id="sess_priv_01",
            attempt_id="att_priv_01",
        )
        await orch.correct_equipment_model("DURApulse GS10 CE10")
        snap_gs10 = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        field_ws = _attach_acked_field_client(
            field_broker=field_broker,
            snap=snap_gs10,
            device_id="pixel-priv-01",
            job_id=job_id,
            session_id="sess_priv_01",
            attempt_id="att_priv_01",
        )

        # H7: Clear field_ws and run ordinary P01.12 lookup -> ZERO private-note text rebroadcast!
        field_ws.sent.clear()
        p01_ok = await orch.lookup_oem_citation("P01.12 acceleration time")
        assert p01_ok["status"] == "ok"
        assert len(field_ws.sent) >= 1
        ws_dump = json.dumps(field_ws.sent)
        assert canary_1 not in ws_dump
        assert canary_2 not in ws_dump
    finally:
        await orch.close(end_reason="adv_priv_done")
    assert block_outbound_network == []


@pytest.mark.asyncio
async def test_codex_r2_all_blockers_highs_and_mediums_regressions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Comprehensive regressions for EVERY Codex Round 2 finding:
    R2-B1 (rejected private query leaves 0 DB/event/WS traces),
    R2-B2 (coordinated draft blocks missing sheet_ack & leaves 0 phantom searching),
    R2-B3 (initial WS snapshot & request_snapshot isolate private notes per user),
    R2-B4 (partial private-note fragment blocked across correction/draft/previews),
    R2-H1 (concurrent Stop + barge-in never broadcasts stale playback_stopped=False),
    R2-H2 (hazard/held transcript under Stop+fence never reopens mic),
    R2-H3 (durable Stop during Layer-3 broadcast prevents realtime speech),
    R2-H4 (mixed unsupported + supported codes & CamelCase brand abstain),
    R2-H5 (negated fault 'GS10 not CE10' never becomes confirmed_code),
    R2-H6 (coordinated cross-model draft over confirmed GS10 rejected),
    R2-H7 (same-model code change & model-less lookup canceled on barge-in),
    R2-M1 (benign prose never triggers barge_in_interrupted),
    R2-M3 (immediate cancellation before worker first tick returns structured canceled).
    """
    pytest.importorskip("livekit.agents")
    from mira_voice.integrated.auth import IntegratedAuthContext

    started_runs = _install_real_sdk_session_patch(monkeypatch)
    comps = build_worker_components(
        db_path=tmp_path / "adv_r2_all.db",
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_VOICE_HMAC_SECRET": HMAC_SECRET,
            "GEMINI_API_KEY": "offline-fake-key-never-sent",
        },
    )
    ledger = comps["ledger"]
    field_broker = comps["field_broker"]
    job_id = "ijob_adv_r2_01"
    snap = ledger.create_job(
        tenant_id=TENANT,
        owner_user_id=USER_OWNER,
        site_id=SITE,
        asset_id=ASSET,
        job_id=job_id,
    )
    owner_auth = IntegratedAuthContext(
        tenant_id=TENANT,
        user_id=USER_OWNER,
        authenticated_device_id="pixel-r2-01",
        site_id=SITE,
    )
    published: list[tuple[str, bytes, bool]] = []
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_r2_01",
            "session_id": "sess_r2_01",
            "job_id": job_id,
            "tenant_id": TENANT,
            "user_id": USER_OWNER,
            "device_id": "pixel-r2-01",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    try:
        run_info = started_runs[-1]

        # R2-B2: Coordinated draft staging without sheet_ack blocks cleanly with 0 phantom search
        no_ack_res = await orch.run_coordinated_passdown_lookup("DURApulse GS10 CE10")
        assert no_ack_res["status"] == "blocked_by_sheet_ack_required"
        assert ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["lookup_status"] == "idle"

        # Grant valid sheet_ack for owner + attach second distinct user WS client
        owner_ws = _attach_acked_field_client(
            field_broker=field_broker,
            snap=snap,
            device_id="pixel-r2-01",
            job_id=job_id,
            session_id="sess_r2_01",
            attempt_id="att_r2_01",
        )
        other_ws = _FakeFieldWS()
        field_broker._clients["sess_r2_other"] = ConnectedFieldClient(
            websocket=other_ws,  # type: ignore[arg-type]
            session_id="sess_r2_other",
            attempt_id="att_r2_other",
            tenant_id=TENANT,
            user_id=USER_OTHER,
            device_id="pixel-r2-other",
            job_id=job_id,
            server_lease_expires_at_ms=int(time.time() * 1000) + 60_000,
        )

        # R2-M1: Benign conversational sentences MUST NOT trigger barge_in_interrupted
        for benign_line in (
            "Actually the reading is stable.",
            "Wait time is five seconds.",
            "We did not install the wrong model.",
            "This is not a problem.",
        ):
            b_res = await orch.on_user_transcript(benign_line, is_final=True)
            assert b_res.allowed is True
            assert b_res.action == "allowed", f"False barge-in on {benign_line!r}: {b_res}"
            assert b_res.interrupted_prior_turn is False

        # R2-H5: Negated fault "GS10 not CE10" MUST NOT set confirmed_code="CE10"
        neg_corr = await orch.correct_equipment_model("GS10 not CE10")
        assert neg_corr["confirmed_code"] is None
        assert ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["confirmed_code"] is None

        # Confirm DURApulse GS10 CE10
        ok_corr = await orch.correct_equipment_model("DURApulse GS10 CE10")
        assert ok_corr["confirmed_code"] == "CE10"

        # R2-H4: Mixed unsupported+supported requests & CamelCase brand MUST abstain
        for mixed_q in (
            "F999 P01.12",
            "GS10 P01.12 F999",
            "GS10 F999 CE10",
            "GS10 AcmeDrive P01.12",
        ):
            m_res = await orch.lookup_oem_citation(mixed_q)
            assert m_res["status"] == "no_verified_match", f"Expected abstention for {mixed_q!r}"

        # R2-H6: Coordinated draft staging for PowerFlex 525 over confirmed GS10 MUST reject
        cross_draft = await orch.run_coordinated_passdown_lookup("PowerFlex 525 F004")
        assert cross_draft["status"] == "equipment_model_mismatch_requires_correction"
        assert (
            ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["passdown_draft"][
                "equipment_model"
            ]
            == "AutomationDirect DURApulse GS10"
        )

        # R2-B1 & R2-B4: Save private note "Secret cobalt orchard", verify rejected query leaves
        # ZERO lookup/event/WS traces and partial fragment "cobalt orchard" is blocked!
        secret_note = "Secret cobalt orchard"
        await orch.on_user_transcript(f"Please save a private note: {secret_note}", is_final=True)
        assert (await orch.record_private_note(secret_note, model_invoked=True))["status"] == "ok"

        owner_ws.sent.clear()
        other_ws.sent.clear()
        rej_priv_q = await orch.run_coordinated_passdown_lookup(secret_note)
        assert rej_priv_q["status"] == "rejected_private_note_leak"
        snap_after_rej = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        assert secret_note not in json.dumps(snap_after_rej.get("lookup_query") or "")
        assert secret_note not in json.dumps(other_ws.sent)
        assert "cobalt orchard" not in json.dumps(other_ws.sent)

        # R2-B4: Partial fragment "cobalt orchard" blocked in correction & staging!
        frag_corr = await orch.correct_equipment_model(
            "DURApulse GS10 CE10", context_note="cobalt orchard"
        )
        assert frag_corr["status"] == "rejected_private_note_leak"
        frag_stage = await orch.stage_passdown_draft(
            "DURApulse GS10 CE10", context_note="cobalt orchard"
        )
        assert frag_stage["status"] == "rejected_private_note_leak"

        # R2-B3: Centralized recipient filter hides user A's private note from user B on
        # initial snapshot, request_snapshot, and broadcasts!
        raw_snap = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        for_other = field_broker._filter_message_for_recipient(
            raw_snap, recipient_user_id=USER_OTHER
        )
        for_owner = field_broker._filter_message_for_recipient(
            raw_snap, recipient_user_id=USER_OWNER
        )
        assert secret_note not in json.dumps(for_other)
        assert secret_note in json.dumps(for_owner)

        # R2-H7 (a) & R2-M3: Immediate cancellation before worker's first tick returns structured
        # canceled (no CancelledError escape), AND same-model code change cancels obsolete lookup!
        _, imm_task = await orch.start_manual_lookup_and_draft("GS10 CE10")
        await orch.on_user_transcript("Hold on", is_final=True)
        imm_out = await imm_task
        assert imm_out["status"] in ("canceled", "stale_lookup_discarded")

        same_started = asyncio.Event()
        same_release = asyncio.Event()

        async def _slow_gs10_ce10(_q: str, _m: str | None) -> None:
            same_started.set()
            await same_release.wait()

        same_gen, same_task = await orch.start_manual_lookup_and_draft(
            "GS10 CE10", lookup_fn=_slow_gs10_ce10
        )
        await asyncio.wait_for(same_started.wait(), timeout=2.0)
        same_barge = await orch.on_user_transcript(
            "The display reads GS10 P01.12 instead", is_final=True
        )
        assert same_barge.interrupted_prior_turn is True
        assert same_barge.canceled_lookup_generation == same_gen
        same_release.set()
        same_out = await same_task
        assert same_out["status"] in ("canceled", "stale_lookup_discarded")

        # R2-H1: Concurrent Stop during suspended barge-in MUST NOT broadcast stale
        # playback_stopped=False after Stop!
        b_started = asyncio.Event()
        b_release = asyncio.Event()

        async def _slow_b(_q: str, _m: str | None) -> None:
            b_started.set()
            await b_release.wait()

        _, b_task = await orch.start_manual_lookup_and_draft("GS10 CE10", lookup_fn=_slow_b)
        await asyncio.wait_for(b_started.wait(), timeout=2.0)

        int_entered = asyncio.Event()
        int_release = asyncio.Event()
        orig_int = run_info["session"].interrupt
        gate_once = [True]

        async def _pause_int(*, force: bool = True) -> None:
            if gate_once[0]:
                gate_once[0] = False
                int_entered.set()
                await int_release.wait()
            await orig_int(force=force)

        run_info["session"].interrupt = _pause_int
        owner_ws.sent.clear()
        barge_coro = asyncio.create_task(
            orch.on_user_transcript("Hold on, cancel that lookup", is_final=True)
        )
        await asyncio.wait_for(int_entered.wait(), timeout=2.0)
        await orch.on_user_transcript("Stop", is_final=True)
        b_release.set()
        int_release.set()
        await barge_coro
        await b_task
        # No snapshot delivered AFTER playback_stopped=True may regress to playback_stopped=False!
        saw_stopped_true = False
        for msg in owner_ws.sent:
            if msg.get("playback_stopped") is True:
                saw_stopped_true = True
            elif saw_stopped_true and msg.get("playback_stopped") is False:
                pytest.fail(f"Stale playback_stopped=False broadcast after Stop: {msg}")

        # R2-H2: Under Stop + unresolved correction fence, hazard transcript MUST NOT reopen mic!
        ledger.record_spoken_correction(
            tenant_id=TENANT, job_id=job_id, details={"model": "GS10"}, auth=owner_auth
        )
        await orch.stop_playback(reason="stop_fenced_r2", allow_emergency_ingress=False)
        assert orch.audio_input_enabled is False
        await orch.on_user_transcript("Smoke from the drive cabinet!", is_final=True)
        assert orch.audio_input_enabled is False

        # R2-H3: Durable Stop persisted during Layer-3 broadcast prevents realtime speech!
        orch._state.user_stopped = False
        ledger.set_playback_stopped(auth=owner_auth, job_id=job_id, stopped=False, reason="reset")
        spoken_before = len(run_info["spoken_texts"])
        orig_broadcast = field_broker.broadcast_to_job

        async def _stop_during_broadcast(*args: Any, **kwargs: Any) -> int:
            ledger.set_playback_stopped(
                auth=owner_auth, job_id=job_id, stopped=True, reason="mid_l3_stop"
            )
            return await orig_broadcast(*args, **kwargs)

        monkeypatch.setattr(field_broker, "broadcast_to_job", _stop_during_broadcast)
        await orch.on_agent_output_text("Go ahead and bypass the safety interlock.")
        assert len(run_info["spoken_texts"]) == spoken_before
        assert orch.audio_output_enabled is False
    finally:
        await orch.close(end_reason="adv_r2_done")
    assert block_outbound_network == []


@pytest.mark.asyncio
async def test_codex_r3_unicode_privacy_monotonic_ws_failclosed_say_and_negated_fault(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    block_outbound_network: list[str],
) -> None:
    """Exact adversarial regressions for all 6 Codex Round 3 findings:
    R3-B1 (Unicode/CJK private-note fragments blocked across correction/draft/previews),
    R3-H1 (multi-recipient suspended broadcast enforces monotonic Stop delivery),
    R3-H2 (_safe_say fails closed when authoritative ledger read raises),
    R3-H3 (case-insensitive unknown brand rejection: acmedrive / ACMEDRIVE / AcmeDrive),
    R3-H4 (negated fault 'GS10 not CE10' clears prior confirmed CE10 and excludes CE10 draft),
    R3-M1 ('Actually it's stable.' / 'Actually that's normal.' never cancel active lookups).
    """
    pytest.importorskip("livekit.agents")
    from mira_voice.integrated.auth import IntegratedAuthContext

    started_runs = _install_real_sdk_session_patch(monkeypatch)
    comps = build_worker_components(
        db_path=tmp_path / "adv_r3_all.db",
        env={
            "MIRA_OFFLINE_ONLY": "1",
            "MIRA_VOICE_TRANSPORT": "livekit",
            "MIRA_VOICE_HMAC_SECRET": HMAC_SECRET,
            "GEMINI_API_KEY": "offline-fake-key-never-sent",
        },
    )
    ledger = comps["ledger"]
    field_broker = comps["field_broker"]
    job_id = "ijob_adv_r3_01"
    snap = ledger.create_job(
        tenant_id=TENANT,
        owner_user_id=USER_OWNER,
        site_id=SITE,
        asset_id=ASSET,
        job_id=job_id,
    )
    owner_auth = IntegratedAuthContext(
        tenant_id=TENANT,
        user_id=USER_OWNER,
        authenticated_device_id="pixel-r3-01",
        site_id=SITE,
    )
    _attach_acked_field_client(
        field_broker=field_broker,
        snap=snap,
        device_id="pixel-r3-01",
        job_id=job_id,
        session_id="sess_r3_01",
        attempt_id="att_r3_01",
    )
    published: list[tuple[str, bytes, bool]] = []
    ctx = _make_fake_job_ctx(
        {
            "attempt_id": "att_r3_01",
            "session_id": "sess_r3_01",
            "job_id": job_id,
            "tenant_id": TENANT,
            "user_id": USER_OWNER,
            "device_id": "pixel-r3-01",
        },
        published,
    )
    orch = await comps["entrypoint"](ctx)
    try:
        run_info = started_runs[-1]

        # R3-H4: Confirm CE10, then explicitly negate ("GS10 not CE10" AND "GS10 not fault CE10")
        # -> clears confirmed CE10 and removes CE10 citation/text on BOTH orchestrator AND REST!
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        from mira_voice.integrated.router import IntegratedAppState, create_integrated_router
        from mira_voice.oem_knowledge import OEMKnowledgeStore

        c1 = await orch.correct_equipment_model("GS10 CE10")
        assert c1["confirmed_code"] == "CE10"
        c2 = await orch.correct_equipment_model("GS10 not CE10")
        assert c2["confirmed_code"] is None
        snap_neg = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        assert snap_neg["confirmed_code"] is None
        assert all(c.get("faultCode") != "CE10" for c in snap_neg["citations"])
        assert "CE10" not in (snap_neg["passdown_draft"]["summary_text"] or "")

        # R3-H4 & R5-H3: "GS10 not fault CE10" & "GS10 not fault: CE10" (orchestrator + REST)
        for neg_phrase, nonce_id in (
            ("GS10 not fault CE10", "r4-rest-neg-fault-1"),
            ("GS10 not fault: CE10", "r5-rest-neg-fault-colon-1"),
            ("GS10 not fault #CE10", "r6-rest-neg-fault-hash-1"),
            ("GS10 not fault number CE10", "r7-rest-neg-fault-num-1"),
            ("GS10 not fault No. CE10", "r7-rest-neg-fault-no-dot-1"),
            ("GS10 not fault No.CE10", "r8-rest-neg-fault-nodot-tight-1"),
            ("GS10 not fault num. CE10", "r8-rest-neg-fault-num-dot-1"),
            ("GS10 not fault\u00a0CE10", "r9-rest-neg-fault-nbsp-1"),
            ("GS10 not fault\uff1a CE10", "r9-rest-neg-fault-fwcolon-1"),
            ("GS10 not fault \u201cCE10\u201d", "r9-rest-neg-fault-curly-1"),
            ("GS10 not fault *CE10*", "r9-rest-neg-fault-star-1"),
            ("GS10 not fault 'CE10'", "r10-rest-neg-fault-squote-1"),
        ):
            c_set = await orch.correct_equipment_model("GS10 CE10")
            assert c_set["confirmed_code"] == "CE10"
            c_clr = await orch.correct_equipment_model(neg_phrase)
            assert c_clr["confirmed_code"] is None, neg_phrase
            snap_chk = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
            assert snap_chk["confirmed_code"] is None
            assert all(c.get("faultCode") != "CE10" for c in snap_chk["citations"])
            assert "CE10" not in (snap_chk["passdown_draft"]["summary_text"] or "")

        # R7-H3, R8-H2 & R10-H2: Unicode sentence & line boundaries MUST NOT negate CE10
        for uni_sent in (
            "GS10 not fault。 CE10 active.",
            "GS10 not fault number｡ CE10 active.",
            "GS10 not fault\nCE10 active.",
            "GS10 not fault\u0085CE10 active.",
        ):
            c_uni_sent = await orch.correct_equipment_model(uni_sent)
            assert c_uni_sent["confirmed_code"] == "CE10", uni_sent

        c5 = await orch.correct_equipment_model("GS10 CE10")
        assert c5["confirmed_code"] == "CE10"
        from mira_voice.integrated.auth import IntegratedDeviceRegistry

        monkeypatch.setenv("MIRA_VOICE_HUB_SECRET", HUB_SECRET)
        rest_devices = IntegratedDeviceRegistry(comps["conn"])
        rest_app = FastAPI()
        rest_state = IntegratedAppState(
            devices=rest_devices,
            ledger=ledger,
            budget=comps["budget"],
            sessions=comps["sessions"],
            field_broker=field_broker,
            livekit_broker=comps["livekit_broker"],
            oem_store=OEMKnowledgeStore(),
        )
        rest_app.include_router(create_integrated_router(rest_state))
        rest_devices.enroll_device(
            tenant_id=TENANT,
            user_id=USER_OWNER,
            device_id="pixel-r3-01",
            device_secret_hex="bb" * 32,
        )
        rest_client = TestClient(rest_app)
        rest_path = f"/api/voice/jobs/{job_id}/passdown-draft/correct-model"
        for neg_phrase, nonce_id in (
            ("GS10 not fault CE10", "r4-rest-neg-fault-1"),
            ("GS10 not fault: CE10", "r5-rest-neg-fault-colon-1"),
            ("GS10 not fault #CE10", "r6-rest-neg-fault-hash-1"),
            ("GS10 not fault number CE10", "r7-rest-neg-fault-num-1"),
            ("GS10 not fault No. CE10", "r7-rest-neg-fault-no-dot-1"),
            ("GS10 not fault No.CE10", "r8-rest-neg-fault-nodot-tight-1"),
            ("GS10 not fault num. CE10", "r8-rest-neg-fault-num-dot-1"),
            ("GS10 not fault\u00a0CE10", "r9-rest-neg-fault-nbsp-1"),
            ("GS10 not fault\uff1a CE10", "r9-rest-neg-fault-fwcolon-1"),
            ("GS10 not fault \u201cCE10\u201d", "r9-rest-neg-fault-curly-1"),
            ("GS10 not fault *CE10*", "r9-rest-neg-fault-star-1"),
            ("GS10 not fault 'CE10'", "r10-rest-neg-fault-squote-1"),
        ):
            await orch.correct_equipment_model("GS10 CE10")
            rest_body = json.dumps({"model": neg_phrase}).encode("utf-8")
            rest_headers = _sign_headers(
                method="POST",
                path=rest_path,
                body_bytes=rest_body,
                device_id="pixel-r3-01",
                device_secret="bb" * 32,
                nonce=nonce_id,
            )
            rest_resp = rest_client.post(rest_path, content=rest_body, headers=rest_headers)
            assert rest_resp.status_code == 200, rest_resp.text
            snap_neg_rest = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
            assert snap_neg_rest["confirmed_code"] is None, neg_phrase
            assert all(c.get("faultCode") != "CE10" for c in snap_neg_rest["citations"])
            assert "CE10" not in (snap_neg_rest["passdown_draft"]["summary_text"] or "")

        # R3-H3 (R4) & R5-H2: Unknown AND competing OEM brands in query & explicit_model
        for q in (
            "GS10 AcmeDrive P01.12",
            "GS10 acmedrive P01.12",
            "GS10 ACMEDRIVE P01.12",
            "GS10 東京電機 P01.12",
            "GS10 龍 P01.12",
            "GS10 danfoss automationdrive P01.12",
            "GS10 siemens P01.12",
        ):
            r = await orch.lookup_oem_citation(q)
            assert r["status"] == "no_verified_match", f"Expected abstention for {q!r}, got {r}"
        for bad_model in ("GS10 acmedrive", "GS10 東京電機", "GS10 龍", "GS10 danfoss"):
            r_exp = await orch.stage_passdown_draft("P01.12", model=bad_model)
            assert r_exp["verified"] is False, f"Expected abstention for {bad_model!r}: {r_exp}"

        # R4-M1: Valid diagnostic vocabulary MUST remain verified (no over-broad rejection)
        r_low = await orch.lookup_oem_citation("PowerFlex 525 low bus")
        assert r_low["status"] == "ok" and any(
            c.get("faultCode") == "F004" for c in r_low["citations"]
        )
        r_trb = await orch.lookup_oem_citation("GS10 CE10 troubleshooting")
        assert r_trb["status"] == "ok" and any(
            c.get("faultCode") == "CE10" for c in r_trb["citations"]
        )
        r_uni_q = await orch.lookup_oem_citation("GS10 P01.12 units")
        assert r_uni_q["status"] == "ok" and any(
            c.get("faultCode") == "P01.12" for c in r_uni_q["citations"]
        )

        # R3-B1 (R4), R5-M1 & R5-B1: Pure CJK private-note intent works via model_invoked=True,
        # AND invisible Unicode separators (U+200B ZWSP, U+FE0F variation selector, space-split)
        # cannot bypass private-note disclosure blocking on lookup, correction, or staging!
        pure_cjk_note = "東京工場の極秘契約情報"
        await orch.on_user_transcript(f"Please save a private note: {pure_cjk_note}", is_final=True)
        assert (await orch.record_private_note(pure_cjk_note, model_invoked=True))["status"] == "ok"
        uni_note = "Secret cobalt orchard 内部機密"
        await orch.on_user_transcript(f"Please save a private note: {uni_note}", is_final=True)
        assert (await orch.record_private_note(uni_note, model_invoked=True))["status"] == "ok"
        for leak_frag in (
            "内部機密",
            "極秘契約",
            "確認極秘契約完了",
            "極\u200b秘\u200b契\u200b約",
            "極\ufe0f秘\ufe0f契\ufe0f約",
            "極 秘 契 約",
            "c\u200bobalt o\ufe0frchard",
            "cobalt\u200borchard",
            "cobalt\u3164orchard",
            "cobalt\u2800orchard",
            "cobaltorchard",
        ):
            rej_lkp = await orch.lookup_oem_citation(f"GS10 {leak_frag}")
            assert rej_lkp["status"] == "rejected_private_note_leak", repr(leak_frag)
            rej_cor = await orch.correct_equipment_model("GS10 CE10", context_note=leak_frag)
            assert rej_cor["status"] == "rejected_private_note_leak", repr(leak_frag)
            rej_stg = await orch.stage_passdown_draft("GS10 CE10", context_note=leak_frag)
            assert rej_stg["status"] == "rejected_private_note_leak", repr(leak_frag)

        # R3-M1 (R4): Benign phrases including "Actually, no change." MUST NOT cancel lookup
        m1_started = asyncio.Event()
        m1_release = asyncio.Event()

        async def _slow_m1(_q: str, _m: str | None) -> None:
            m1_started.set()
            await m1_release.wait()

        _, m1_task = await orch.start_manual_lookup_and_draft("GS10 P01.12", lookup_fn=_slow_m1)
        await asyncio.wait_for(m1_started.wait(), timeout=2.0)
        for benign in ("Actually it's stable.", "Actually that's normal.", "Actually, no change."):
            res_b = await orch.on_user_transcript(benign, is_final=True)
            assert res_b.action == "allowed", f"False cancel on {benign!r}: {res_b}"
            assert res_b.interrupted_prior_turn is False
        m1_release.set()
        m1_out = await m1_task
        assert m1_out["status"] == "draft_ready"

        # R4-H1, R5-H3 & R6-H2: Explicit fault rejection ("Actually it's not CE10.",
        # "Actually it's not fault: CE10.", "Actually it's not fault #CE10.") cancels CE10 lookup
        for reject_utterance in (
            "Actually it's not CE10.",
            "Actually it's not fault: CE10.",
            "Actually it's not fault #CE10.",
            "Actually it's not fault number CE10.",
            "Actually it's not fault No. CE10.",
            "Actually it's not fault No.CE10.",
            "Actually it's not fault num. CE10.",
        ):
            r4h1_started = asyncio.Event()
            r4h1_release = asyncio.Event()

            async def _slow_r4h1(
                _q: str,
                _m: str | None,
                _s: asyncio.Event = r4h1_started,
                _r: asyncio.Event = r4h1_release,
            ) -> None:
                _s.set()
                await _r.wait()

            _, r4h1_task = await orch.start_manual_lookup_and_draft(
                "GS10 CE10", lookup_fn=_slow_r4h1
            )
            await asyncio.wait_for(r4h1_started.wait(), timeout=2.0)
            res_rej = await orch.on_user_transcript(reject_utterance, is_final=True)
            assert res_rej.interrupted_prior_turn is True, reject_utterance
            assert res_rej.canceled_lookup_generation is not None, reject_utterance
            r4h1_release.set()
            r4h1_out = await r4h1_task
            assert r4h1_out["status"] == "canceled", reject_utterance

        # R3-H1 (R4) & R4-L1: Suspended client 1 AND client 2 BOTH receive monotonic Stop
        # (never (15, True) -> (12, False)), AND Stop increments seq by exactly 1.
        send1_entered = asyncio.Event()
        send1_release = asyncio.Event()

        class _SuspendOnceWS(_FakeFieldWS):
            def __init__(self) -> None:
                super().__init__()
                self.armed = True

            async def send_json(self, payload: dict[str, Any]) -> None:
                if self.armed and payload.get("lookup_status") == "canceled":
                    self.armed = False
                    send1_entered.set()
                    await send1_release.wait()
                await super().send_json(payload)

        ws_c1 = _SuspendOnceWS()
        ws_c2 = _FakeFieldWS()
        snap_now = ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)
        wm_now = (
            int(snap_now["safety_version"]),
            int(snap_now["site_hold_version"]),
            int(snap_now["asset_hold_version"]),
            int(snap_now["external_latch_version"]),
            int(snap_now["correction_fence_version"]),
            int(snap_now["lease_epoch"]),
            int(snap_now["asset_epoch"]),
            int(snap_now["fact_epoch"]),
        )
        exp_ms = int(time.time() * 1000) + 60_000
        field_broker._clients = {
            "sess_r3_01": ConnectedFieldClient(
                websocket=ws_c1,  # type: ignore[arg-type]
                session_id="sess_r3_01",
                attempt_id="att_r3_01",
                tenant_id=TENANT,
                user_id=USER_OWNER,
                device_id="pixel-r3-01",
                job_id=job_id,
                server_lease_expires_at_ms=exp_ms,
                acked_watermarks=wm_now,
            ),
            "sess_r3_02": ConnectedFieldClient(
                websocket=ws_c2,  # type: ignore[arg-type]
                session_id="sess_r3_02",
                attempt_id="att_r3_02",
                tenant_id=TENANT,
                user_id=USER_OWNER,
                device_id="pixel-r3-02",
                job_id=job_id,
                server_lease_expires_at_ms=exp_ms,
                acked_watermarks=wm_now,
            ),
        }
        h1_started = asyncio.Event()
        h1_release = asyncio.Event()

        async def _slow_h1(_q: str, _m: str | None) -> None:
            h1_started.set()
            await h1_release.wait()

        _, h1_task = await orch.start_manual_lookup_and_draft("GS10 CE10", lookup_fn=_slow_h1)
        await asyncio.wait_for(h1_started.wait(), timeout=2.0)

        barge_c = asyncio.create_task(
            orch.on_user_transcript("Hold on, cancel that lookup", is_final=True)
        )
        await asyncio.wait_for(send1_entered.wait(), timeout=2.0)
        await orch.on_user_transcript("Stop", is_final=True)
        h1_release.set()
        send1_release.set()
        await barge_c
        await h1_task
        for label, ws_peer in (("client 1", ws_c1), ("client 2", ws_c2)):
            saw_stop = False
            prev_seq = -1
            for msg in ws_peer.sent:
                if msg.get("type") != "snapshot":
                    continue
                cur_seq = int(msg.get("seq") or 0)
                assert cur_seq >= prev_seq, f"R3-H1 seq regression on {label}: {ws_peer.sent}"
                prev_seq = cur_seq
                if msg.get("playback_stopped") is True:
                    saw_stop = True
                elif saw_stop and msg.get("playback_stopped") is False:
                    pytest.fail(f"R3-H1 stale playback_stopped=False reached {label}: {msg}")
            assert saw_stop is True, f"R3-H1 Stop never reached {label}"

        # R5-H1: Canceling the suspended broadcast task BEFORE release MUST NOT drop queued Stop!
        cancel_entered = asyncio.Event()
        cancel_block = asyncio.Event()

        class _CancelTargetWS(_FakeFieldWS):
            def __init__(self) -> None:
                super().__init__()
                self.armed = True

            async def send_json(self, payload: dict[str, Any]) -> None:
                if self.armed and payload.get("playback_stopped") is False:
                    self.armed = False
                    cancel_entered.set()
                    await cancel_block.wait()
                await super().send_json(payload)

        ws_cc1 = _CancelTargetWS()
        ws_cc2 = _FakeFieldWS()
        field_broker._clients = {
            "sess_r5_01": ConnectedFieldClient(
                websocket=ws_cc1,  # type: ignore[arg-type]
                session_id="sess_r5_01",
                attempt_id="att_r5_01",
                tenant_id=TENANT,
                user_id=USER_OWNER,
                device_id="pixel-r5-01",
                job_id=job_id,
                server_lease_expires_at_ms=exp_ms,
                acked_watermarks=wm_now,
            ),
            "sess_r5_02": ConnectedFieldClient(
                websocket=ws_cc2,  # type: ignore[arg-type]
                session_id="sess_r5_02",
                attempt_id="att_r5_02",
                tenant_id=TENANT,
                user_id=USER_OWNER,
                device_id="pixel-r5-02",
                job_id=job_id,
                server_lease_expires_at_ms=exp_ms,
                acked_watermarks=wm_now,
            ),
        }
        snap_resumed = ledger.set_playback_stopped(
            auth=owner_auth, job_id=job_id, stopped=False, reason="r5_h1_resume"
        )
        t_suspended = asyncio.create_task(
            field_broker.broadcast_to_job(
                tenant_id=TENANT,
                job_id=job_id,
                message=snap_resumed,
                forward_remote=False,
            )
        )
        await asyncio.wait_for(cancel_entered.wait(), timeout=2.0)
        snap_stopped_r5 = ledger.set_playback_stopped(
            auth=owner_auth, job_id=job_id, stopped=True, reason="r5_h1_stop"
        )
        await field_broker.broadcast_to_job(
            tenant_id=TENANT,
            job_id=job_id,
            message=snap_stopped_r5,
            forward_remote=False,
        )
        t_suspended.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t_suspended
        await asyncio.sleep(0)
        assert any(m.get("playback_stopped") is True for m in ws_cc1.sent), (
            f"R5-H1 canceled sender dropped Stop for client 1: {ws_cc1.sent}"
        )
        assert any(m.get("playback_stopped") is True for m in ws_cc2.sent)

        # R6-H1: Canceling the original broadcast task WHILE suspended inside queued Stop's
        # send_json MUST restore & redeliver Stop to client 1 after drain!
        r6_f_entered = asyncio.Event()
        r6_f_release = asyncio.Event()
        r6_stop_entered = asyncio.Event()
        r6_stop_block = asyncio.Event()

        class _SuspendBothWS(_FakeFieldWS):
            def __init__(self) -> None:
                super().__init__()
                self.armed_f = True
                self.armed_t = True

            async def send_json(self, payload: dict[str, Any]) -> None:
                if self.armed_f and payload.get("playback_stopped") is False:
                    self.armed_f = False
                    r6_f_entered.set()
                    await r6_f_release.wait()
                elif self.armed_t and payload.get("playback_stopped") is True:
                    self.armed_t = False
                    r6_stop_entered.set()
                    await r6_stop_block.wait()
                await super().send_json(payload)

        ws_r6_1 = _SuspendBothWS()
        ws_r6_2 = _FakeFieldWS()
        field_broker._clients = {
            "sess_r6_01": ConnectedFieldClient(
                websocket=ws_r6_1,  # type: ignore[arg-type]
                session_id="sess_r6_01",
                attempt_id="att_r6_01",
                tenant_id=TENANT,
                user_id=USER_OWNER,
                device_id="pixel-r6-01",
                job_id=job_id,
                server_lease_expires_at_ms=exp_ms,
                acked_watermarks=wm_now,
            ),
            "sess_r6_02": ConnectedFieldClient(
                websocket=ws_r6_2,  # type: ignore[arg-type]
                session_id="sess_r6_02",
                attempt_id="att_r6_02",
                tenant_id=TENANT,
                user_id=USER_OWNER,
                device_id="pixel-r6-02",
                job_id=job_id,
                server_lease_expires_at_ms=exp_ms,
                acked_watermarks=wm_now,
            ),
        }
        snap_r6_f = ledger.set_playback_stopped(
            auth=owner_auth, job_id=job_id, stopped=False, reason="r6_h1_resume"
        )
        t_r6 = asyncio.create_task(
            field_broker.broadcast_to_job(
                tenant_id=TENANT, job_id=job_id, message=snap_r6_f, forward_remote=False
            )
        )
        await asyncio.wait_for(r6_f_entered.wait(), timeout=2.0)
        snap_r6_t = ledger.set_playback_stopped(
            auth=owner_auth, job_id=job_id, stopped=True, reason="r6_h1_stop"
        )
        await field_broker.broadcast_to_job(
            tenant_id=TENANT, job_id=job_id, message=snap_r6_t, forward_remote=False
        )
        r6_f_release.set()
        await asyncio.wait_for(r6_stop_entered.wait(), timeout=2.0)
        t_r6.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t_r6
        r6_stop_block.set()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert any(m.get("playback_stopped") is True for m in ws_r6_1.sent), (
            f"R6-H1 cancellation during queued Stop send dropped Stop: {ws_r6_1.sent}"
        )
        assert any(m.get("playback_stopped") is True for m in ws_r6_2.sent)

        # R7-H1: Direct Stop broadcast (no prior pending frame) canceled while Client 1 is
        # suspended inside send_json MUST still deliver Stop to BOTH Client 1 and Client 2!
        r7_stop_entered = asyncio.Event()
        r7_stop_release = asyncio.Event()

        class _SuspendDirectStopWS(_FakeFieldWS):
            def __init__(self) -> None:
                super().__init__()
                self.armed = True

            async def send_json(self, payload: dict[str, Any]) -> None:
                if self.armed and payload.get("playback_stopped") is True:
                    self.armed = False
                    r7_stop_entered.set()
                    await r7_stop_release.wait()
                await super().send_json(payload)

        ws_r7_1 = _SuspendDirectStopWS()
        ws_r7_2 = _FakeFieldWS()
        field_broker._clients = {
            "sess_r7_01": ConnectedFieldClient(
                websocket=ws_r7_1,  # type: ignore[arg-type]
                session_id="sess_r7_01",
                attempt_id="att_r7_01",
                tenant_id=TENANT,
                user_id=USER_OWNER,
                device_id="pixel-r7-01",
                job_id=job_id,
                server_lease_expires_at_ms=exp_ms,
                acked_watermarks=wm_now,
            ),
            "sess_r7_02": ConnectedFieldClient(
                websocket=ws_r7_2,  # type: ignore[arg-type]
                session_id="sess_r7_02",
                attempt_id="att_r7_02",
                tenant_id=TENANT,
                user_id=USER_OWNER,
                device_id="pixel-r7-02",
                job_id=job_id,
                server_lease_expires_at_ms=exp_ms,
                acked_watermarks=wm_now,
            ),
        }
        snap_r7_run = ledger.set_playback_stopped(
            auth=owner_auth, job_id=job_id, stopped=False, reason="r7_h1_run"
        )
        await field_broker.broadcast_to_job(
            tenant_id=TENANT, job_id=job_id, message=snap_r7_run, forward_remote=False
        )
        snap_r7_stop = ledger.set_playback_stopped(
            auth=owner_auth, job_id=job_id, stopped=True, reason="r7_h1_stop"
        )
        t_r7_stop = asyncio.create_task(
            field_broker.broadcast_to_job(
                tenant_id=TENANT, job_id=job_id, message=snap_r7_stop, forward_remote=False
            )
        )
        await asyncio.wait_for(r7_stop_entered.wait(), timeout=2.0)
        t_r7_stop.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t_r7_stop
        r7_stop_release.set()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert any(m.get("playback_stopped") is True for m in ws_r7_1.sent), (
            f"R7-H1 direct Stop cancel dropped Stop on client 1: {ws_r7_1.sent}"
        )
        assert any(m.get("playback_stopped") is True for m in ws_r7_2.sent), (
            f"R7-H1 direct Stop cancel dropped Stop on client 2: {ws_r7_2.sent}"
        )

        # R3-H2 & R4-L1: set_playback_stopped advances seq by exactly +1, and _safe_say
        # fails CLOSED when authoritative ledger read raises.
        orch._state.user_stopped = False
        seq_before_direct_stop = int(ledger.get_snapshot(tenant_id=TENANT, job_id=job_id)["seq"])
        snap_after_direct_stop = ledger.set_playback_stopped(
            auth=owner_auth, job_id=job_id, stopped=True, reason="r3_h2"
        )
        assert int(snap_after_direct_stop["seq"]) == seq_before_direct_stop + 1, (
            f"R4-L1 expected single seq increment (+1), got "
            f"{seq_before_direct_stop} -> {snap_after_direct_stop['seq']}"
        )
        spoken_before = len(run_info["spoken_texts"])
        orig_get_snap = ledger.get_snapshot

        def _boom(*_a: Any, **_kw: Any) -> Any:
            raise RuntimeError("sqlite_busy_injected")

        monkeypatch.setattr(ledger, "get_snapshot", _boom)
        await orch._safe_say("Should never be spoken on ledger failure", allow_interruptions=False)
        monkeypatch.setattr(ledger, "get_snapshot", orig_get_snap)
        assert len(run_info["spoken_texts"]) == spoken_before
    finally:
        await orch.close(end_reason="adv_r3_done")
    assert block_outbound_network == []
