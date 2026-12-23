"""Vertical TDD tests for Phase 1: Backend LiveKit Grants & Budget Metering.

Covers:
  - MIRA_VOICE_TRANSPORT selector ("twilio" default vs "livekit", fail-closed validation)
  - Pure-stdlib RFC 7519 HS256 LiveKit Room AccessToken JWT + offline synthetic grant
  - Fail-closed 503 LIVEKIT_NOT_CONFIGURED in live mode with zero leaked reservations
  - LiveKit + Gemini Live micro-USD rate constants and IntegratedBudgetConfig.from_env()
  - IntegratedSessionService.settle_livekit_disconnect() settlement & slot release
  - pyproject.toml optional dependency group `livekit`
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import pathlib
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

import pytest
import tomllib
from fastapi.testclient import TestClient

from mira_voice.app import create_app
from mira_voice.integrated.auth import compute_device_request_signature
from mira_voice.integrated.budget import (
    DEFAULT_ATTEMPT_RESERVE_UUSD,
    DEFAULT_INTEGRATED_RATE_UUSD_PER_MIN,
    LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN,
    LIVEKIT_GEMINI_LIVE1_RATE_UUSD_PER_MIN,
    LIVEKIT_VERTEX_GEMINI38_RATE_UUSD_PER_MIN,
    IntegratedBudgetConfig,
    IntegratedBudgetGuard,
    rate_uusd_per_min_for_transport,
)
from mira_voice.integrated.ledger import IntegratedLedger
from mira_voice.integrated.sessions import (
    DEFAULT_GRANT_TTL_SECONDS,
    IntegratedSessionError,
    IntegratedSessionService,
)
from mira_voice.openai_adapter import OfflineOpenAIDouble

TEST_HMAC_SECRET = b"tdd-livekit-integrated-hmac-secret-32b"


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode(segment + pad)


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


# ----------------------------------------------------------------------
# 1. Transport Selector & Fail-Closed Validation
# ----------------------------------------------------------------------


def test_transport_default_is_twilio_and_invalid_transport_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MIRA_VOICE_TRANSPORT", raising=False)
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    # Default transport remains Twilio (mira_grant_v1.*)
    r_default = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "asset-1"},
        extra_headers={"Idempotency-Key": "op-default-twilio-1"},
    )
    assert r_default.status_code == 201
    assert r_default.json()["grant"]["token"].startswith("mira_grant_v1.")
    assert r_default.json()["reserved_uusd"] == DEFAULT_ATTEMPT_RESERVE_UUSD

    # Constructor rejects invalid voice_transport with ValueError
    with pytest.raises(ValueError):
        IntegratedSessionService(
            app.state.conn,
            ledger=IntegratedLedger(app.state.conn),
            budget_guard=IntegratedBudgetGuard(app.state.conn),
            hmac_secret=TEST_HMAC_SECRET,
            voice_transport="invalid_transport",
        )

    # Invalid MIRA_VOICE_TRANSPORT at request time fails closed with HTTP 400
    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "bogus_webrtc")
    r_bad = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "asset-1"},
        extra_headers={"Idempotency-Key": "op-invalid-transport-1"},
    )
    assert r_bad.status_code == 400
    assert r_bad.json()["detail"] == "INVALID_VOICE_TRANSPORT"

    # Invalid transport in IntegratedBudgetConfig.from_env() and rate lookup fails closed
    with pytest.raises(ValueError):
        IntegratedBudgetConfig.from_env()
    with pytest.raises(ValueError):
        rate_uusd_per_min_for_transport("bogus_webrtc")


# ----------------------------------------------------------------------
# 2. Pure-Stdlib HS256 LiveKit Room AccessToken JWT + Offline Synthetic Grant
# ----------------------------------------------------------------------


def test_livekit_offline_synthetic_grant_and_constructor_override(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    monkeypatch.delenv("LIVEKIT_URL", raising=False)
    monkeypatch.delenv("LIVEKIT_API_KEY", raising=False)
    monkeypatch.delenv("LIVEKIT_API_SECRET", raising=False)

    fixed_now = datetime(2026, 12, 21, 10, 0, 0, tzinfo=timezone.utc)
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
        integrated_clock=lambda: fixed_now,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t-lk", user_id="u-lk", device_id="dev-lk-1"
    )
    client = TestClient(app)

    r_off = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t-lk",
        user_id="u-lk",
        device_id="dev-lk-1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-alpha", "asset_id": "chiller-7"},
        extra_headers={"Idempotency-Key": "op-lk-off-1"},
    )
    assert r_off.status_code == 201
    body = r_off.json()
    grant = body["grant"]
    attempt_id = body["attempt_id"]
    assert grant["transport"] == "livekit"
    assert grant["token"].startswith(f"mira_lk_grant_v1.{grant['identity']}.")
    assert grant["outgoing_only"] is True
    assert grant["url"] == "wss://offline.livekit.invalid"
    assert grant["room_name"] == f"osm_{attempt_id}"
    assert grant["expires_at"] == body["expires_at"]
    assert body["reserved_uusd"] == 11 * LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN == 385_000

    # Even with LIVEKIT_* env vars set, offline_only=True keeps synthetic grant and echoes URL
    monkeypatch.setenv("LIVEKIT_URL", "wss://staging.livekit.example.com")
    monkeypatch.setenv("LIVEKIT_API_KEY", "APIkey123")
    monkeypatch.setenv("LIVEKIT_API_SECRET", "super-secret-livekit-signing-key-32b")

    direct_svc = IntegratedSessionService(
        app.state.conn,
        ledger=app.state.integrated.ledger,
        budget_guard=app.state.integrated.budget,
        hmac_secret=TEST_HMAC_SECRET,
        integrated_enabled=True,
        offline_only=True,
        voice_transport="livekit",
        clock=lambda: fixed_now,
    )
    # Backwards-compatible direct call to _mint_sdk_grant without optional metadata kwargs
    g_direct = direct_svc._mint_sdk_grant(
        attempt_id="iatt_direct123",
        sdk_identity="mira_sdk_direct",
        expires_at="2026-12-21T10:02:00Z",
        now=fixed_now,
    )
    assert g_direct["transport"] == "livekit"
    assert g_direct["token"].startswith("mira_lk_grant_v1.mira_sdk_direct.")
    assert g_direct["url"] == "wss://staging.livekit.example.com"
    assert g_direct["room_name"] == "osm_iatt_direct123"


def test_livekit_online_hs256_jwt_claims_and_signature(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    livekit_url = "wss://mira-staging.livekit.cloud"
    api_key = "APIkLiveKitTestKey99"
    api_secret = "livekit-test-hmac-secret-key-at-least-32-chars!"

    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "0")
    monkeypatch.setenv("LIVEKIT_URL", livekit_url)
    monkeypatch.setenv("LIVEKIT_API_KEY", api_key)
    monkeypatch.setenv("LIVEKIT_API_SECRET", api_secret)

    fixed_now = datetime(2026, 12, 21, 12, 30, 0, tzinfo=timezone.utc)
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=False,
        llm_provider=OfflineOpenAIDouble(),
        integrated_voice_enabled=True,
        integrated_clock=lambda: fixed_now,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="tenant-42", user_id="tech-9", device_id="pixel-9a"
    )
    client = TestClient(app)

    r_on = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="tenant-42",
        user_id="tech-9",
        device_id="pixel-9a",
        device_secret_hex=dev_sec,
        json_body={"site_id": "plant-north", "asset_id": "vfd-12"},
        extra_headers={"Idempotency-Key": "op-lk-jwt-1"},
    )
    assert r_on.status_code == 201
    body = r_on.json()
    attempt_id = body["attempt_id"]
    session_id = body["session_id"]
    job_id = body["job_id"]
    grant = body["grant"]

    assert grant["transport"] == "livekit"
    assert grant["url"] == livekit_url
    assert grant["room_name"] == f"osm_{attempt_id}"
    assert grant["outgoing_only"] is True

    token = grant["token"]
    parts = token.split(".")
    assert len(parts) == 3

    header = json.loads(_b64url_decode(parts[0]))
    payload = json.loads(_b64url_decode(parts[1]))
    sig_bytes = _b64url_decode(parts[2])

    nbf_ts = int(fixed_now.timestamp())
    assert header == {"alg": "HS256", "typ": "JWT"}
    assert payload["iss"] == api_key
    assert payload["sub"] == grant["identity"]
    assert payload["jti"] == f"{api_key}-{nbf_ts}-{attempt_id}"
    assert payload["nbf"] == nbf_ts
    assert payload["exp"] == nbf_ts + DEFAULT_GRANT_TTL_SECONDS
    assert payload["video"] == {
        "roomJoin": True,
        "room": f"osm_{attempt_id}",
        "canPublish": True,
        "canSubscribe": True,
        "canPublishData": True,
    }
    meta = json.loads(payload["metadata"])
    assert meta == {
        "attempt_id": attempt_id,
        "session_id": session_id,
        "job_id": job_id,
        "tenant_id": "tenant-42",
        "site_id": "plant-north",
        "asset_id": "vfd-12",
        "user_id": "tech-9",
        "device_id": "pixel-9a",
    }

    expected_sig = hmac.new(
        api_secret.encode("utf-8"),
        f"{parts[0]}.{parts[1]}".encode("ascii"),
        hashlib.sha256,
    ).digest()
    assert hmac.compare_digest(sig_bytes, expected_sig)

    # Idempotent replay (200) must NOT replay grant or ws_ticket
    r_replay = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="tenant-42",
        user_id="tech-9",
        device_id="pixel-9a",
        device_secret_hex=dev_sec,
        json_body={"site_id": "plant-north", "asset_id": "vfd-12"},
        extra_headers={"Idempotency-Key": "op-lk-jwt-1"},
    )
    assert r_replay.status_code == 200
    assert "grant" not in r_replay.json()
    assert "ws_ticket" not in r_replay.json()


@pytest.mark.parametrize(
    ("url", "key", "secret"),
    [
        ("", "APIkey", "secret-32-chars-minimum-value!!"),
        ("wss://", "APIkey", "secret-32-chars-minimum-value!!"),
        ("https://not-websocket.example.com", "APIkey", "secret-32-chars-minimum-value!!"),
        ("wss://ok.livekit.cloud", "", "secret-32-chars-minimum-value!!"),
        ("wss://ok.livekit.cloud", "APIkey", ""),
    ],
)
def test_livekit_online_missing_or_invalid_creds_fail_closed_without_leaking_slot(
    monkeypatch: pytest.MonkeyPatch,
    url: str,
    key: str,
    secret: str,
) -> None:
    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "0")
    monkeypatch.setenv("LIVEKIT_URL", url)
    monkeypatch.setenv("LIVEKIT_API_KEY", key)
    monkeypatch.setenv("LIVEKIT_API_SECRET", secret)

    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=False,
        llm_provider=OfflineOpenAIDouble(),
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t-fc", user_id="u-fc", device_id="dev-fc"
    )
    client = TestClient(app)

    r_fail = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t-fc",
        user_id="u-fc",
        device_id="dev-fc",
        device_secret_hex=dev_sec,
        json_body={"site_id": "s1", "asset_id": "a1"},
        extra_headers={"Idempotency-Key": "op-fail-closed-1"},
    )
    assert r_fail.status_code == 503
    assert r_fail.json()["detail"] == "LIVEKIT_NOT_CONFIGURED"

    # Zero leaked sessions or budget reservations in SQLite
    sess_count = app.state.conn.execute(
        "SELECT COUNT(*) AS cnt FROM integrated_sessions;"
    ).fetchone()["cnt"]
    ledger_count = app.state.conn.execute(
        "SELECT COUNT(*) AS cnt FROM integrated_budget_ledger;"
    ).fetchone()["cnt"]
    assert sess_count == 0
    assert ledger_count == 0

    # Direct _mint_sdk_grant call also fails closed with 503 LIVEKIT_NOT_CONFIGURED
    with pytest.raises(IntegratedSessionError) as exc_info:
        app.state.integrated.sessions._mint_sdk_grant(
            attempt_id="iatt_fc",
            sdk_identity="mira_sdk_fc",
            expires_at="2026-12-21T12:32:00Z",
        )
    assert exc_info.value.status_code == 503
    assert exc_info.value.code == "LIVEKIT_NOT_CONFIGURED"

    # Once valid credentials (including ws:// local dev) are configured, admission succeeds
    monkeypatch.setenv("LIVEKIT_URL", "ws://127.0.0.1:7880")
    monkeypatch.setenv("LIVEKIT_API_KEY", "APIdevkey")
    monkeypatch.setenv("LIVEKIT_API_SECRET", "dev-secret-at-least-32-chars-long!")
    r_ok = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t-fc",
        user_id="u-fc",
        device_id="dev-fc",
        device_secret_hex=dev_sec,
        json_body={"site_id": "s1", "asset_id": "a1"},
        extra_headers={"Idempotency-Key": "op-fail-closed-2"},
    )
    assert r_ok.status_code == 201
    assert r_ok.json()["grant"]["url"] == "ws://127.0.0.1:7880"


# ----------------------------------------------------------------------
# 3. LiveKit + Gemini Live Budget Rates, from_env(), and Disconnect Settlement
# ----------------------------------------------------------------------


def test_budget_rates_and_from_env_for_twilio_and_livekit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert DEFAULT_INTEGRATED_RATE_UUSD_PER_MIN == 97_000
    assert LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN == 35_000
    assert LIVEKIT_GEMINI_LIVE1_RATE_UUSD_PER_MIN == 40_000
    assert LIVEKIT_VERTEX_GEMINI38_RATE_UUSD_PER_MIN == 38_500

    assert rate_uusd_per_min_for_transport("twilio") == 97_000
    assert rate_uusd_per_min_for_transport("livekit") == 35_000
    assert rate_uusd_per_min_for_transport("livekit", "gemini-4-live") == 35_000
    assert rate_uusd_per_min_for_transport("livekit", "gemini-live-1") == 40_000
    assert rate_uusd_per_min_for_transport("livekit", "gemini-3.8-live") == 38_500

    for var in (
        "MIRA_VOICE_TRANSPORT",
        "MIRA_GEMINI_LIVE_MODEL",
        "MIRA_PER_ATTEMPT_CAP_UUSD",
        "MIRA_ATTEMPT_RESERVE_UUSD",
    ):
        monkeypatch.delenv(var, raising=False)

    cfg_twilio = IntegratedBudgetConfig.from_env()
    assert cfg_twilio.per_attempt_cap_uusd == 1_067_000
    assert cfg_twilio.attempt_reserve_uusd == 1_067_000

    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    cfg_lk_default = IntegratedBudgetConfig.from_env()
    assert cfg_lk_default.per_attempt_cap_uusd == 11 * 35_000
    assert cfg_lk_default.attempt_reserve_uusd == 11 * 35_000

    monkeypatch.setenv("MIRA_GEMINI_LIVE_MODEL", "gemini-live-1")
    cfg_lk_live1 = IntegratedBudgetConfig.from_env()
    assert cfg_lk_live1.per_attempt_cap_uusd == 11 * 40_000
    assert cfg_lk_live1.attempt_reserve_uusd == 11 * 40_000

    monkeypatch.setenv("MIRA_GEMINI_LIVE_MODEL", "gemini-3.8-live")
    cfg_lk_v38 = IntegratedBudgetConfig.from_env()
    assert cfg_lk_v38.per_attempt_cap_uusd == 11 * 38_500
    assert cfg_lk_v38.attempt_reserve_uusd == 11 * 38_500

    # Explicit overrides take precedence
    monkeypatch.setenv("MIRA_PER_ATTEMPT_CAP_UUSD", "500000")
    monkeypatch.setenv("MIRA_ATTEMPT_RESERVE_UUSD", "300000")
    cfg_override = IntegratedBudgetConfig.from_env()
    assert cfg_override.per_attempt_cap_uusd == 500_000
    assert cfg_override.attempt_reserve_uusd == 300_000


def test_settle_livekit_disconnect_meters_spend_and_releases_active_slot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MIRA_VOICE_TRANSPORT", "livekit")
    monkeypatch.delenv("MIRA_PER_ATTEMPT_CAP_UUSD", raising=False)
    monkeypatch.delenv("MIRA_ATTEMPT_RESERVE_UUSD", raising=False)
    monkeypatch.delenv("MIRA_GEMINI_LIVE_MODEL", raising=False)

    fixed_now = datetime(2026, 12, 21, 14, 0, 0, tzinfo=timezone.utc)
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
        integrated_clock=lambda: fixed_now,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t-settle", user_id="u-settle", device_id="dev-settle"
    )
    client = TestClient(app)

    # 1. Create first LiveKit session (reserves 385,000 uUSD = 11 * $0.035/min)
    r1 = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t-settle",
        user_id="u-settle",
        device_id="dev-settle",
        device_secret_hex=dev_sec,
        json_body={"site_id": "s1", "asset_id": "a1"},
        extra_headers={"Idempotency-Key": "op-lk-settle-1"},
    )
    assert r1.status_code == 201
    s1 = r1.json()
    attempt1 = s1["attempt_id"]
    job_id = s1["job_id"]
    assert s1["reserved_uusd"] == 385_000

    # While active, a second session hits 409 CALL_ALREADY_ACTIVE
    r_conflict = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t-settle",
        user_id="u-settle",
        device_id="dev-settle",
        device_secret_hex=dev_sec,
        json_body={"job_id": job_id},
        extra_headers={"Idempotency-Key": "op-lk-conflict"},
    )
    assert r_conflict.status_code == 409
    assert r_conflict.json()["detail"] == "CALL_ALREADY_ACTIVE"

    # 2. Settle via positional args (matching LiveKit agent on_settle callback):
    #    60s voice-only (0s video) on gemini-4-live -> 22,500 uUSD
    res_voice = app.state.integrated.sessions.settle_livekit_disconnect(
        attempt1, 60.0, 0.0, "gemini-4-live", "room_disconnected"
    )
    assert res_voice["settled"] is True
    assert res_voice["attempt_id"] == attempt1
    assert res_voice["settled_uusd"] == 22_500

    # Verify DB session state and budget ledger
    sess_row = app.state.conn.execute(
        (
            "SELECT state, media_status, settlement_status "
            "FROM integrated_sessions WHERE attempt_id = ?;"
        ),
        (attempt1,),
    ).fetchone()
    assert sess_row["state"] == "settled"
    assert sess_row["media_status"] == "room_disconnected"
    assert sess_row["settlement_status"] == "settled"

    led_row = app.state.conn.execute(
        (
            "SELECT settlement_status, settled_uusd "
            "FROM integrated_budget_ledger WHERE attempt_id = ?;"
        ),
        (attempt1,),
    ).fetchone()
    assert led_row["settlement_status"] == "SETTLED"
    assert led_row["settled_uusd"] == res_voice["settled_uusd"]

    # Unused reserved micro-USD is freed back to the daily budget ceiling
    committed_after_1 = app.state.integrated.budget._committed_uusd_locked(
        tenant_id="t-settle", user_id="u-settle"
    )
    assert committed_after_1 == res_voice["settled_uusd"]
    assert committed_after_1 < 385_000

    # Idempotent repeat settlement does not double-mutate
    res_repeat = app.state.integrated.sessions.settle_livekit_disconnect(
        attempt1, 120.0, 60.0, "gemini-4-live", "room_disconnected"
    )
    assert res_repeat["settled"] is False
    led_after = app.state.conn.execute(
        "SELECT settled_uusd FROM integrated_budget_ledger WHERE attempt_id = ?;",
        (attempt1,),
    ).fetchone()
    assert led_after["settled_uusd"] == res_voice["settled_uusd"]

    # 3. Active slot is released -> immediate second session on same job succeeds (no 409!)
    r2 = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t-settle",
        user_id="u-settle",
        device_id="dev-settle",
        device_secret_hex=dev_sec,
        json_body={"job_id": job_id},
        extra_headers={"Idempotency-Key": "op-lk-settle-2"},
    )
    assert r2.status_code == 201
    attempt2 = r2.json()["attempt_id"]

    # 60s with full 60s video costs strictly more than voice-only (22,500 + 2,000 = 24,500 uUSD)
    res_video = app.state.integrated.sessions.settle_livekit_disconnect(
        attempt_id=attempt2,
        duration_seconds=60.0,
        video_seconds=60.0,
        model="gemini-4-live",
        end_reason="watchdog_timeout",
    )
    assert res_video["settled"] is True
    assert res_video["settled_uusd"] == 24_500
    assert (
        res_voice["settled_uusd"]
        < res_video["settled_uusd"]
        <= LIVEKIT_GEMINI4_RATE_UUSD_PER_MIN
    )

    # 4. Zero-duration disconnect settles cleanly at 0 uUSD and releases slot
    r3 = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t-settle",
        user_id="u-settle",
        device_id="dev-settle",
        device_secret_hex=dev_sec,
        json_body={"job_id": job_id},
        extra_headers={"Idempotency-Key": "op-lk-settle-3"},
    )
    assert r3.status_code == 201
    res_zero = app.state.integrated.sessions.settle_livekit_disconnect(
        r3.json()["attempt_id"], 0.0, 0.0, "gemini-live-1", "client_aborted"
    )
    assert res_zero["settled"] is True
    assert res_zero["settled_uusd"] == 0


# ----------------------------------------------------------------------
# 4. pyproject.toml optional dependency group
# ----------------------------------------------------------------------


def test_pyproject_declares_livekit_optional_dependency_group() -> None:
    pyproject_path = pathlib.Path(__file__).resolve().parent.parent / "pyproject.toml"
    data = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
    opt_deps = data["project"]["optional-dependencies"]
    assert "livekit" in opt_deps
    assert "livekit-agents[google]~=1.9.6; python_version >= '3.10'" in opt_deps["livekit"]
    assert "pillow>=10.0.0" in opt_deps["livekit"]
