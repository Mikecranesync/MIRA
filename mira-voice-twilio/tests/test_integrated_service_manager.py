"""Comprehensive offline tests for the Integrated One-Touch Service Manager backend.

Covers:
- $0 default spend gate (`INTEGRATED_VOICE_ENABLED=false`), micro-USD caps & 11-min watchdog
- Settings CRUD with E.164 validation, admin lock & If-Match concurrency control
- Hardware-signed device identity binding & anti-spoofing / nonce replay
- Session admission, idempotency replay (no secret replay), cancel tombstones & single-active races
- Dedicated /integrated/twiml signature validation & atomic CallSid binding
- Dedicated /integrated/field WebSocket auth, snapshot, sheet_ack + 17-tuple mediaBoundaryProof
- Unconditional monotonic safety escalation, historical scope latching & external latch clearance
- Two-phase offline_correction_lease (lease_reserved -> lease_active) & suppression_ack binding
- Atomic 3-tuple epoch operations, A->B->A stale rejection & private note redaction
- Spoken-correction candidates & combinable multi-disposition hazard_reconciliation_event CAS
- Device-bound previews, orthogonal shift/management disclosures & recovery-exempt revocation
- Public competition flow (/twilio/voice, /companion/join) isolation regression
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import pytest
from fastapi.testclient import TestClient

from mira_voice.app import create_app
from mira_voice.integrated.auth import (
    compute_device_request_signature,
    validate_e164,
    verify_media_boundary_proof,
)
from mira_voice.integrated.budget import IntegratedBudgetConfig
from mira_voice.ws_gateway import compute_twilio_signature

TEST_HMAC_SECRET = b"0123456789abcdef0123456789abcdef"
TEST_TWILIO_TOKEN = "test_twilio_auth_token_integrated"


class FakeClock:
    def __init__(self, start: Optional[datetime] = None) -> None:
        self.now = start or datetime(2026, 12, 20, 12, 0, 0, tzinfo=timezone.utc)

    def __call__(self) -> datetime:
        return self.now

    def advance(self, seconds: int) -> None:
        self.now = self.now + timedelta(seconds=seconds)


def _signed_headers(
    *,
    tenant_id: str,
    user_id: str,
    device_id: str,
    device_secret_hex: str,
    method: str,
    path: str,
    body_bytes: bytes = b"",
    roles: str = "technician",
    site_id: str = "site-1",
    entitled: str = "true",
    extra: Optional[dict[str, str]] = None,
) -> dict[str, str]:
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
        "X-Mira-Roles": roles,
        "X-Mira-Site-Id": site_id,
        "X-Mira-Entitled": entitled,
    }
    if extra:
        headers.update(extra)
    return headers


def _req(
    client: TestClient,
    method: str,
    path: str,
    *,
    tenant_id: str,
    user_id: str,
    device_id: str,
    secret: str,
    json_body: Optional[dict[str, Any]] = None,
    roles: str = "technician",
    site_id: str = "site-1",
    entitled: str = "true",
    extra_headers: Optional[dict[str, str]] = None,
):
    body_bytes = json.dumps(json_body).encode("utf-8") if json_body is not None else b""
    headers = _signed_headers(
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        device_secret_hex=secret,
        method=method,
        path=path,
        body_bytes=body_bytes,
        roles=roles,
        site_id=site_id,
        entitled=entitled,
        extra=extra_headers,
    )
    if json_body is not None:
        headers["Content-Type"] = "application/json"
    return client.request(
        method, path, content=body_bytes if json_body is not None else None, headers=headers
    )


# ----------------------------------------------------------------------
# 1. Default $0 spend gate, budget caps & 11-minute watchdog
# ----------------------------------------------------------------------


def test_default_flag_disabled_blocks_paid_sessions_with_zero_spend(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("INTEGRATED_VOICE_ENABLED", raising=False)
    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, twilio_auth_token=TEST_TWILIO_TOKEN)
    secret = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    resp = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=secret,
        json_body={"site_id": "site-1", "asset_id": "asset-a"},
        extra_headers={"Idempotency-Key": "op-disabled-1"},
    )
    assert resp.status_code == 503
    assert resp.json()["detail"] == "INTEGRATED_VOICE_DISABLED"
    assert resp.headers.get("cache-control") == "no-store"

    # Zero rows in integrated_budget_ledger
    cnt = app.state.conn.execute("SELECT COUNT(*) FROM integrated_budget_ledger;").fetchone()[0]
    assert cnt == 0


def test_budget_caps_and_11_min_watchdog() -> None:
    clock = FakeClock()
    cfg = IntegratedBudgetConfig(
        per_attempt_cap_uusd=1_100_000,
        user_daily_cap_uusd=1_500_000,  # allows 1 attempt (1_067_000), blocks 2nd
        tenant_daily_cap_uusd=5_000_000,
        global_cap_uusd=10_000_000,
        max_concurrent_calls=3,
        max_duration_seconds=660,
        attempt_reserve_uusd=1_067_000,
    )
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        integrated_voice_enabled=True,
        integrated_budget_config=cfg,
        integrated_clock=clock,
    )
    secret = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    # First session succeeds
    r1 = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=secret,
        json_body={"site_id": "site-1", "asset_id": "asset-a"},
        extra_headers={"Idempotency-Key": "op-cap-1"},
    )
    assert r1.status_code == 201
    s1 = r1.json()
    assert s1["reserved_uusd"] == 1_067_000

    # Bind via /integrated/twiml so ending does not release unused funds
    twiml_url = "http://testserver/integrated/twiml"
    params = {"CallSid": "CA_CAP_1", "From": f"client:{s1['grant']['identity']}"}
    sig = compute_twilio_signature(TEST_TWILIO_TOKEN, twiml_url, params)
    rt = client.post("/integrated/twiml", data=params, headers={"X-Twilio-Signature": sig})
    assert rt.status_code == 200

    # Advance 11 minutes -> watchdog terminates active session
    clock.advance(661)
    terminated = app.state.integrated.budget.enforce_watchdog()
    assert s1["attempt_id"] in terminated

    # Settle attempt 1 at 1_000_000 uUSD and mark session settled
    app.state.integrated.budget.settle_attempt(
        attempt_id=s1["attempt_id"],
        call_sid="CA_CAP_1",
        openai_gross_uusd=100_000,
        openai_credit_applied_uusd=0,
        openai_residual_cash_uusd=100_000,
        twilio_settled_all_in_uusd=900_000,
    )
    app.state.conn.execute(
        "UPDATE integrated_sessions SET state = 'settled' WHERE attempt_id = ?;",
        (s1["attempt_id"],),
    )

    # Second session same day exceeds user_daily_cap_uusd (1_000_000 + 1_067_000 > 1_500_000)
    r2 = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=secret,
        json_body={"site_id": "site-1", "asset_id": "asset-a"},
        extra_headers={"Idempotency-Key": "op-cap-2"},
    )
    assert r2.status_code == 429
    assert r2.json()["detail"] == "USER_DAILY_CAP_EXCEEDED"


# ----------------------------------------------------------------------
# 2. Settings, E.164 validation, admin lock & If-Match
# ----------------------------------------------------------------------


def test_e164_validation_and_settings_if_match_and_admin_lock() -> None:
    assert validate_e164("+1 (555) 234-5678") == "+15552345678"
    for bad in (
        "tel:+15552345678",
        "+15552345678 ext 9",
        "+15552345678,123",
        "*67#",
        "+05552345678",
        "5552345678",
    ):
        with pytest.raises(Exception):
            validate_e164(bad)

    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        integrated_voice_enabled=True,
    )
    tech_secret = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    admin_secret = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="admin1", device_id="dev_admin"
    )
    client = TestClient(app)

    # Missing If-Match -> 428
    r_missing = _req(
        client,
        "PUT",
        "/api/voice/settings",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=tech_secret,
        json_body={"scope": "user_personal", "primary_number": "+1 555-333-4444"},
    )
    assert r_missing.status_code == 428

    # Valid personal update at version 0 -> version 1
    r_ok = _req(
        client,
        "PUT",
        "/api/voice/settings",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=tech_secret,
        json_body={
            "scope": "user_personal",
            "display_name": "Line 4 Lead",
            "mode": "dialer",
            "primary_number": "+1 (555) 333-4444",
        },
        extra_headers={"If-Match": '"0"'},
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["primary_number"] == "+15553334444"
    assert r_ok.json()["version"] == 1

    # Stale If-Match -> 412
    r_stale = _req(
        client,
        "PUT",
        "/api/voice/settings",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=tech_secret,
        json_body={"scope": "user_personal", "primary_number": "+15553334445"},
        extra_headers={"If-Match": '"0"'},
    )
    assert r_stale.status_code == 412

    # Non-admin cannot edit tenant_managed -> 403
    r_nonadmin = _req(
        client,
        "PUT",
        "/api/voice/settings",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=tech_secret,
        json_body={"scope": "tenant_managed", "admin_locked": True},
        extra_headers={"If-Match": '"0"'},
    )
    assert r_nonadmin.status_code == 403

    # Admin locks tenant_managed settings
    r_lock = _req(
        client,
        "PUT",
        "/api/voice/settings",
        tenant_id="t1",
        user_id="admin1",
        device_id="dev_admin",
        secret=admin_secret,
        roles="admin",
        json_body={
            "scope": "tenant_managed",
            "mode": "integrated",
            "primary_number": "+15559990000",
            "admin_locked": True,
        },
        extra_headers={"If-Match": '"0"'},
    )
    assert r_lock.status_code == 200

    # Personal edit now blocked by admin lock -> 403
    r_blocked = _req(
        client,
        "PUT",
        "/api/voice/settings",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=tech_secret,
        json_body={"scope": "user_personal", "primary_number": "+15553334446"},
        extra_headers={"If-Match": '"1"'},
    )
    assert r_blocked.status_code == 403
    assert r_blocked.json()["detail"] == "SETTINGS_ADMIN_LOCKED"


# ----------------------------------------------------------------------
# 3. Session idempotency, cancellation tombstones, races & /integrated/twiml
# ----------------------------------------------------------------------


def test_session_lifecycle_cancel_tombstone_idempotency_and_twiml_binding() -> None:
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        integrated_voice_enabled=True,
    )
    secret = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    secret2 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev2"
    )
    client = TestClient(app)

    # Cancel BEFORE session creation (tombstone wins over late creation)
    r_cancel = _req(
        client,
        "POST",
        "/api/voice/attempts/cancel",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=secret,
        json_body={"operation_key": "op-precancel"},
    )
    assert r_cancel.status_code == 200
    r_late = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=secret,
        json_body={"site_id": "site-1", "asset_id": "asset-a"},
        extra_headers={"Idempotency-Key": "op-precancel"},
    )
    assert r_late.status_code == 409
    assert r_late.json()["detail"] == "OPERATION_CANCELED"

    # Normal creation -> 201 with grant + ws_ticket
    r1 = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=secret,
        json_body={"site_id": "site-1", "asset_id": "asset-a"},
        extra_headers={"Idempotency-Key": "op-live-1"},
    )
    assert r1.status_code == 201
    s1 = r1.json()
    assert "grant" in s1 and "ws_ticket" in s1

    # Same key + same body -> 200 status-only (NO grant or ws_ticket replayed!)
    r_replay = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=secret,
        json_body={"site_id": "site-1", "asset_id": "asset-a"},
        extra_headers={"Idempotency-Key": "op-live-1"},
    )
    assert r_replay.status_code == 200
    assert "grant" not in r_replay.json()
    assert "ws_ticket" not in r_replay.json()

    # Same key + different body -> 409 IDEMPOTENCY_CONFLICT
    r_conflict = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=secret,
        json_body={"site_id": "site-1", "asset_id": "asset-OTHER"},
        extra_headers={"Idempotency-Key": "op-live-1"},
    )
    assert r_conflict.status_code == 409
    assert r_conflict.json()["detail"] == "IDEMPOTENCY_CONFLICT"

    # Competing device for same user -> 409 CALL_ALREADY_ACTIVE
    r_compete = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev2",
        secret=secret2,
        json_body={"site_id": "site-1", "asset_id": "asset-a"},
        extra_headers={"Idempotency-Key": "op-live-2"},
    )
    assert r_compete.status_code == 409
    assert r_compete.json()["detail"] == "CALL_ALREADY_ACTIVE"

    # Foreign device cannot mint WSS ticket for dev1's session -> 403
    r_bad_ticket = _req(
        client,
        "POST",
        f"/api/voice/sessions/{s1['session_id']}/ticket",
        tenant_id="t1",
        user_id="u1",
        device_id="dev2",
        secret=secret2,
    )
    assert r_bad_ticket.status_code == 403

    # /integrated/twiml rejects unsigned request
    twiml_url = "http://testserver/integrated/twiml"
    params = {
        "CallSid": "CA_INT_001",
        "From": f"client:{s1['grant']['identity']}",
        "tenant_id": "evil-tenant",
        "job_id": "evil-job",
    }
    r_nosig = client.post("/integrated/twiml", data=params)
    assert r_nosig.status_code == 403

    # Validly signed /integrated/twiml binds CallSid atomically and ignores spoofed tenant/job
    sig = compute_twilio_signature(TEST_TWILIO_TOKEN, twiml_url, params)
    r_bind = client.post("/integrated/twiml", data=params, headers={"X-Twilio-Signature": sig})
    assert r_bind.status_code == 200
    assert s1["job_id"] in r_bind.text
    assert "evil-job" not in r_bind.text

    # Identical signed retry returns exact same recorded TwiML
    r_retry = client.post("/integrated/twiml", data=params, headers={"X-Twilio-Signature": sig})
    assert r_retry.status_code == 200
    assert r_retry.text == r_bind.text

    # Different CallSid on same sdk_identity -> 409 CALL_SID_CONFLICT
    params2 = {"CallSid": "CA_INT_002", "From": f"client:{s1['grant']['identity']}"}
    sig2 = compute_twilio_signature(TEST_TWILIO_TOKEN, twiml_url, params2)
    r_diff = client.post("/integrated/twiml", data=params2, headers={"X-Twilio-Signature": sig2})
    assert r_diff.status_code == 409
    assert r_diff.json()["detail"] == "CALL_SID_CONFLICT"

    # Idempotent end
    r_end1 = _req(
        client,
        "POST",
        f"/api/voice/sessions/{s1['session_id']}/end",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=secret,
    )
    assert r_end1.status_code == 200
    assert r_end1.json()["state"] == "ending"


# ----------------------------------------------------------------------
# 4. /integrated/field WebSocket, sheet_ack, mediaBoundaryProof & leases
# ----------------------------------------------------------------------


def test_field_ws_snapshot_sheet_ack_proof_and_two_phase_lease() -> None:
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        integrated_voice_enabled=True,
    )
    sec1 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    sec2 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u2", device_id="dev2"
    )
    client = TestClient(app)

    # Create session for u1 (dev1)
    r1 = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"site_id": "site-1", "asset_id": "asset-a"},
        extra_headers={"Idempotency-Key": "op-ws-1"},
    )
    assert r1.status_code == 201
    s1 = r1.json()

    # Query credentials must be rejected
    with pytest.raises(Exception):
        with client.websocket_connect(f"/integrated/field?ticket={s1['ws_ticket']}") as ws:
            ws.receive_text()

    # Connect with first-frame auth
    with client.websocket_connect("/integrated/field") as ws:
        ws.send_text(json.dumps({"type": "auth", "ticket": s1["ws_ticket"]}))
        snap = ws.receive_json()
        assert snap["type"] == "snapshot"
        assert snap["job"] == s1["job_id"]
        assert snap["effective_hold"] == "NONE"
        assert snap["lease_state"] == "none"
        assert snap["unresolved_correction_fence"] is False

        # Send valid sheet_ack -> receives mediaBoundaryProof
        ws.send_text(
            json.dumps(
                {
                    "type": "sheet_ack",
                    "session_id": s1["session_id"],
                    "attempt_id": s1["attempt_id"],
                    "job_id": s1["job_id"],
                    "tenant_id": "t1",
                    "site_id": "site-1",
                    "asset_id": "asset-a",
                    "readiness_generation": 1,
                    "renewal_seq": 1,
                    "job_revision": snap["job_revision"],
                    "safety_version": snap["safety_version"],
                    "site_hold_version": snap["site_hold_version"],
                    "asset_hold_version": snap["asset_hold_version"],
                    "external_latch_version": snap["external_latch_version"],
                    "effective_hold": "NONE",
                    "correction_fence_version": snap["correction_fence_version"],
                    "unresolved_correction_fence": False,
                    "lease_epoch": snap["lease_epoch"],
                    "lease_state": "none",
                    "asset_epoch": snap["asset_epoch"],
                    "fact_epoch": snap["fact_epoch"],
                }
            )
        )
        ack_res = ws.receive_json()
        assert ack_res["type"] == "sheet_ack_granted"
        assert ack_res["granted_audio_ttl_ms"] == 3000
        assert ack_res["granted_display_ttl_ms"] == 5000
        assert verify_media_boundary_proof(
            secret_key=TEST_HMAC_SECRET,
            proof=ack_res["mediaBoundaryProof"],
            attempt_id=s1["attempt_id"],
            tenant_id="t1",
            site_id="site-1",
            asset_id="asset-a",
            readiness_generation=1,
            job_revision=snap["job_revision"],
            safety_version=snap["safety_version"],
            site_hold_version=snap["site_hold_version"],
            asset_hold_version=snap["asset_hold_version"],
            external_latch_version=snap["external_latch_version"],
            effective_hold="NONE",
            correction_fence_version=snap["correction_fence_version"],
            unresolved_correction_fence=False,
            lease_epoch=snap["lease_epoch"],
            lease_state="none",
            asset_epoch=snap["asset_epoch"],
            fact_epoch=snap["fact_epoch"],
        )

        # Replaying same renewal_seq is rejected
        ws.send_text(
            json.dumps(
                {
                    "type": "sheet_ack",
                    "session_id": s1["session_id"],
                    "attempt_id": s1["attempt_id"],
                    "job_id": s1["job_id"],
                    "tenant_id": "t1",
                    "site_id": "site-1",
                    "asset_id": "asset-a",
                    "readiness_generation": 1,
                    "renewal_seq": 1,
                    "job_revision": snap["job_revision"],
                    "safety_version": snap["safety_version"],
                    "site_hold_version": snap["site_hold_version"],
                    "asset_hold_version": snap["asset_hold_version"],
                    "external_latch_version": snap["external_latch_version"],
                    "effective_hold": "NONE",
                    "correction_fence_version": snap["correction_fence_version"],
                    "unresolved_correction_fence": False,
                    "lease_epoch": snap["lease_epoch"],
                    "lease_state": "none",
                    "asset_epoch": snap["asset_epoch"],
                    "fact_epoch": snap["fact_epoch"],
                }
            )
        )
        assert ws.receive_json()["code"] == "STALE_RENEWAL_SEQ"

        # Unauthorized non-supervisor technician u2 (dev2) cannot reserve u1's job lease -> 403
        r_denied = _req(
            client,
            "POST",
            f"/api/voice/jobs/{s1['job_id']}/lease/reserve",
            tenant_id="t1",
            user_id="u2",
            device_id="dev2",
            secret=sec2,
            json_body={},
        )
        assert r_denied.status_code == 403

        # Supervisor u2 (dev2) reserves lease while u1 (dev1) is connected -> lease_reserved
        r_res = _req(
            client,
            "POST",
            f"/api/voice/jobs/{s1['job_id']}/lease/reserve",
            tenant_id="t1",
            user_id="u2",
            device_id="dev2",
            secret=sec2,
            roles="supervisor",
            json_body={},
        )
        assert r_res.status_code == 200
        lease = r_res.json()
        assert lease["lease_state"] == "lease_reserved"
        assert s1["session_id"] in lease["pending_peer_session_ids"]

        # Drain lease_state_changed broadcast
        evt = ws.receive_json()
        assert evt["type"] == "lease_state_changed"

        # sheet_ack during lease_reserved is rejected unconditionally
        ws.send_text(
            json.dumps(
                {
                    "type": "sheet_ack",
                    "session_id": s1["session_id"],
                    "attempt_id": s1["attempt_id"],
                    "job_id": s1["job_id"],
                    "tenant_id": "t1",
                    "site_id": "site-1",
                    "asset_id": "asset-a",
                    "readiness_generation": 2,
                    "renewal_seq": 2,
                    "job_revision": snap["job_revision"],
                    "safety_version": snap["safety_version"],
                    "site_hold_version": snap["site_hold_version"],
                    "asset_hold_version": snap["asset_hold_version"],
                    "external_latch_version": snap["external_latch_version"],
                    "effective_hold": "NONE",
                    "correction_fence_version": snap["correction_fence_version"],
                    "unresolved_correction_fence": False,
                    "lease_epoch": lease["lease_epoch"],
                    "lease_state": "lease_reserved",
                    "asset_epoch": snap["asset_epoch"],
                    "fact_epoch": snap["fact_epoch"],
                }
            )
        )
        assert ws.receive_json()["code"] == "LEASE_ACTIVE_OR_RESERVED"

        # Stale reservation_epoch suppression_ack is rejected
        ws.send_text(
            json.dumps(
                {
                    "type": "suppression_ack",
                    "job_id": s1["job_id"],
                    "reservation_epoch": lease["reservation_epoch"] - 1,
                    "peer_session_id": s1["session_id"],
                    "readiness_generation": 2,
                    "device_id": "dev1",
                    "lease_epoch": lease["lease_epoch"],
                }
            )
        )
        assert ws.receive_json()["accepted"] is False

        # Valid suppression_ack promotes lease_reserved -> lease_active!
        ws.send_text(
            json.dumps(
                {
                    "type": "suppression_ack",
                    "job_id": s1["job_id"],
                    "reservation_epoch": lease["reservation_epoch"],
                    "peer_session_id": s1["session_id"],
                    "readiness_generation": 2,
                    "device_id": "dev1",
                    "lease_epoch": lease["lease_epoch"],
                }
            )
        )
        sup_res = ws.receive_json()
        assert sup_res["accepted"] is True
        assert sup_res["lease_state"] == "lease_active"

    # Reusing already-consumed ticket must fail
    with pytest.raises(Exception):
        with client.websocket_connect("/integrated/field") as ws2:
            ws2.send_text(json.dumps({"type": "auth", "ticket": s1["ws_ticket"]}))
            ws2.receive_text()


# ----------------------------------------------------------------------
# 5. Unconditional safety hold, historical scope latching & external latch clear
# ----------------------------------------------------------------------


def test_unconditional_escalate_hold_historical_latch_and_supervisor_clear() -> None:
    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, integrated_voice_enabled=True)
    sec1 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    sec2 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u2", device_id="dev2"
    )
    sup_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="sup1", device_id="dev_sup"
    )
    client = TestClient(app)

    j1 = app.state.integrated.ledger.create_job(
        tenant_id="t1", owner_user_id="u1", site_id="site-1", asset_id="asset-A"
    )
    j2 = app.state.integrated.ledger.create_job(
        tenant_id="t1", owner_user_id="u2", site_id="site-1", asset_id="asset-A"
    )

    # Acquire lease on j1 and reassign A -> B BEFORE delayed escalation arrives for Asset A
    l1 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j1['job']}/lease/reserve",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={},
    ).json()
    op_switch = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j1['job']}/operations",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "operation_id": "op-switch-ab",
            "kind": "correct_equipment",
            "expected_revision": j1["job_revision"],
            "submitted_asset_id": "asset-A",
            "submitted_asset_epoch": j1["asset_epoch"],
            "submitted_fact_epoch": j1["fact_epoch"],
            "lease_epoch": l1["lease_epoch"],
            "payload": {"new_asset_id": "asset-B", "vendor": "ABB", "model": "ACS150"},
        },
    )
    assert op_switch.status_code == 200

    # Unconditional escalate-hold on j1 (even while dev1 holds lease!) reporting historical Asset A
    r_esc = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j1['job']}/escalate-hold",
        tenant_id="t1",
        user_id="u2",
        device_id="dev2",
        secret=sec2,
        json_body={
            "escalation_seq": 7,
            "hold_tier": "HAZARD_TERMINAL",
            "reported_site_id": "site-1",
            "reported_asset_id": "asset-A",
            "scope_provenance": "explicit",
        },
    )
    assert r_esc.status_code == 200
    assert r_esc.json()["escalation_seq"] == 7
    assert r_esc.json()["snapshot"]["job_hold"] == "HAZARD_TERMINAL"

    # Job 2 on Asset A is atomically latched even with zero connected clients!
    j2_after = app.state.integrated.ledger.get_snapshot(tenant_id="t1", job_id=j2["job"])
    assert j2_after["latched_external_hold"] == "HAZARD_TERMINAL"
    assert j2_after["effective_hold"] == "HAZARD_TERMINAL"
    assert j2_after["job_hold"] == "NONE"

    # Supervisor cannot clear j2's external latch while j2 is still on held Asset A -> 409
    r_clr_fail = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j2['job']}/external-latch/clear",
        tenant_id="t1",
        user_id="sup1",
        device_id="dev_sup",
        secret=sup_sec,
        roles="supervisor",
        json_body={"expected_external_latch_version": j2_after["external_latch_version"]},
    )
    assert r_clr_fail.status_code == 409
    assert r_clr_fail.json()["detail"] == "SCOPE_STILL_HELD"

    # Reassign j2 to unheld Asset C, then supervisor clears external latch
    l2 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j2['job']}/lease/reserve",
        tenant_id="t1",
        user_id="u2",
        device_id="dev2",
        secret=sec2,
        json_body={},
    ).json()
    _req(
        client,
        "POST",
        f"/api/voice/jobs/{j2['job']}/operations",
        tenant_id="t1",
        user_id="u2",
        device_id="dev2",
        secret=sec2,
        json_body={
            "operation_id": "op-j2-switch-c",
            "kind": "correct_equipment",
            "expected_revision": j2_after["job_revision"],
            "submitted_asset_id": "asset-A",
            "submitted_asset_epoch": j2_after["asset_epoch"],
            "submitted_fact_epoch": j2_after["fact_epoch"],
            "lease_epoch": l2["lease_epoch"],
            "payload": {"new_asset_id": "asset-C"},
        },
    )
    j2_on_c = app.state.integrated.ledger.get_snapshot(tenant_id="t1", job_id=j2["job"])
    assert j2_on_c["latched_external_hold"] == "HAZARD_TERMINAL"  # still latched until supervisor!

    r_clr_ok = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j2['job']}/external-latch/clear",
        tenant_id="t1",
        user_id="sup1",
        device_id="dev_sup",
        secret=sup_sec,
        roles="supervisor",
        json_body={"expected_external_latch_version": j2_on_c["external_latch_version"]},
    )
    assert r_clr_ok.status_code == 200
    assert r_clr_ok.json()["latched_external_hold"] == "NONE"
    assert r_clr_ok.json()["effective_hold"] == "NONE"


# ----------------------------------------------------------------------
# 6. 3-tuple epoch operations, spoken candidates & multi-disposition recovery
# ----------------------------------------------------------------------


def test_atomic_3tuple_operations_spoken_candidates_and_recovery_reconcile() -> None:
    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, integrated_voice_enabled=True)
    sec1 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    sec2 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev2"
    )
    client = TestClient(app)

    job_a = app.state.integrated.ledger.create_job(
        tenant_id="t1", owner_user_id="u1", site_id="site-1", asset_id="asset-A"
    )
    job_b = app.state.integrated.ledger.create_job(
        tenant_id="t1", owner_user_id="u1", site_id="site-1", asset_id="asset-B"
    )

    # Acquire lease on job_a with dev1
    lease = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job_a['job']}/lease/reserve",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={},
    ).json()

    # dev2 (same user!) trying to submit with dev1's lease -> 403 DEVICE_IDENTITY_MISMATCH
    r_spoof = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job_a['job']}/operations",
        tenant_id="t1",
        user_id="u1",
        device_id="dev2",
        secret=sec2,
        json_body={
            "operation_id": "op-spoof-1",
            "kind": "measurement",
            "expected_revision": job_a["job_revision"],
            "submitted_asset_id": "asset-A",
            "submitted_asset_epoch": job_a["asset_epoch"],
            "submitted_fact_epoch": job_a["fact_epoch"],
            "lease_epoch": lease["lease_epoch"],
            "payload": {"text": "480V", "value": "480", "unit": "V"},
        },
    )
    assert r_spoof.status_code == 403
    assert r_spoof.json()["detail"] == "DEVICE_IDENTITY_MISMATCH"

    # Valid measurement advances fact_epoch 1 -> 2 and stamps submitted=1, effective=2
    r_m1 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job_a['job']}/operations",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "operation_id": "op-m1",
            "kind": "measurement",
            "expected_revision": job_a["job_revision"],
            "submitted_asset_id": "asset-A",
            "submitted_asset_epoch": job_a["asset_epoch"],
            "submitted_fact_epoch": 1,
            "lease_epoch": lease["lease_epoch"],
            "payload": {"text": "DC bus 650V", "value": "650", "unit": "V"},
        },
    )
    assert r_m1.status_code == 200
    assert r_m1.json()["submitted_fact_epoch"] == 1
    assert r_m1.json()["effective_fact_epoch"] == 2

    # Concurrent second write submitted at stale fact_epoch=1 -> 409 STALE_EPOCH
    r_stale = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job_a['job']}/operations",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "operation_id": "op-m2-stale",
            "kind": "measurement",
            "expected_revision": r_m1.json()["job_revision"],
            "submitted_asset_id": "asset-A",
            "submitted_asset_epoch": job_a["asset_epoch"],
            "submitted_fact_epoch": 1,
            "lease_epoch": lease["lease_epoch"],
            "payload": {"text": "stale reading"},
        },
    )
    assert r_stale.status_code == 409
    assert r_stale.json()["detail"] == "STALE_EPOCH"

    # Spoken correction during active lease creates candidate WITHOUT disturbing lease_epoch!
    r_sc1 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job_a['job']}/spoken-correction",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"details": {"utterance": "Actually it is 460V"}},
    ).json()
    r_sc2 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job_a['job']}/spoken-correction",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"details": {"utterance": "And motor temp is 90C"}},
    ).json()
    assert r_sc2["snapshot"]["lease_epoch"] == lease["lease_epoch"]
    assert r_sc2["snapshot"]["lease_state"] == "lease_active"
    assert len(r_sc2["snapshot"]["open_correction_candidate_ids"]) == 2

    # Resolving ONLY sc1 leaves sc2 open (unresolved_correction_fence stays True)
    r_clr1 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job_a['job']}/correction-fence/clear",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "resolved_candidate_ids": [r_sc1["candidate_id"]],
            "expected_correction_fence_version": r_sc2["correction_fence_version"],
        },
    )
    assert r_clr1.status_code == 200
    assert r_clr1.json()["unresolved_correction_fence"] is True
    assert r_clr1.json()["open_correction_candidate_ids"] == [r_sc2["candidate_id"]]

    # Crash #1 (G1) then crash #2 (G2); replay of G1 fails with 409 STALE_RECOVERY_GENERATION
    g1 = app.state.integrated.devices.set_recovery_fence(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    g2 = app.state.integrated.devices.set_recovery_fence(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    r_old_g1 = _req(
        client,
        "POST",
        "/api/voice/recovery/reconcile",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"prior_boot_epoch": 0, "recovery_generation": g1, "confirmed_clean": True},
    )
    assert r_old_g1.status_code == 409
    assert r_old_g1.json()["detail"] == "STALE_RECOVERY_GENERATION"

    # confirmed_clean prohibited when pending_escalations_present=True
    r_bad_clean = _req(
        client,
        "POST",
        "/api/voice/recovery/reconcile",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "prior_boot_epoch": 0,
            "recovery_generation": g2,
            "confirmed_clean": True,
            "pending_escalations_present": True,
        },
    )
    assert r_bad_clean.status_code == 400

    # Combinable multi-disposition: hazard on job_a + lost correction on job_b in ONE transaction
    r_combo = _req(
        client,
        "POST",
        "/api/voice/recovery/reconcile",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "prior_boot_epoch": 0,
            "recovery_generation": g2,
            "confirmed_clean": False,
            "reported_hazards": [{"job_ids": [job_a["job"]], "details": "Arc flash smell"}],
            "reported_corrections": [{"job_ids": [job_b["job"]], "details": "Lost amp reading"}],
        },
    )
    assert r_combo.status_code == 200
    snap_a = app.state.integrated.ledger.get_snapshot(tenant_id="t1", job_id=job_a["job"])
    snap_b = app.state.integrated.ledger.get_snapshot(tenant_id="t1", job_id=job_b["job"])
    assert snap_a["job_hold"] == "HAZARD_TERMINAL"
    assert snap_b["unresolved_correction_fence"] is True
    assert len(snap_b["open_correction_candidate_ids"]) == 1


# ----------------------------------------------------------------------
# 7. Device-bound previews, orthogonal disclosures & recovery-exempt revoke
# ----------------------------------------------------------------------


def test_device_bound_previews_orthogonal_disclosures_and_recovery_exempt_revoke() -> None:
    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, integrated_voice_enabled=True)
    sec1 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    sec2 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev2"
    )
    client = TestClient(app)

    job = app.state.integrated.ledger.create_job(
        tenant_id="t1", owner_user_id="u1", site_id="site-1", asset_id="asset-A"
    )

    # Add a private note canary (no lease needed) — must NEVER appear in shift or management bytes
    r_priv = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job['job']}/operations",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "operation_id": "op-priv-1",
            "kind": "private_note",
            "expected_revision": job["job_revision"],
            "submitted_asset_id": "asset-A",
            "submitted_asset_epoch": job["asset_epoch"],
            "submitted_fact_epoch": job["fact_epoch"],
            "payload": {"text": "PRIVATE_CANARY_DO_NOT_LEAK"},
        },
    )
    assert r_priv.status_code == 200

    # Mint shift and management previews on dev1
    p_shift = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job['job']}/preview",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"audience": "shift"},
    ).json()
    p_mgmt = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job['job']}/preview",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"audience": "management"},
    ).json()
    assert "PRIVATE_CANARY_DO_NOT_LEAK" not in p_shift["rendered_bytes"]
    assert "PRIVATE_CANARY_DO_NOT_LEAK" not in p_mgmt["rendered_bytes"]

    # dev2 (same user!) cannot publish dev1's preview -> 403 DEVICE_IDENTITY_MISMATCH
    r_xdev = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job['job']}/share-shift",
        tenant_id="t1",
        user_id="u1",
        device_id="dev2",
        secret=sec2,
        json_body={
            "preview_id": p_shift["preview_id"],
            "preview_digest": p_shift["preview_digest"],
            "grant_generation": p_shift["grant_generation"],
        },
    )
    assert r_xdev.status_code == 403
    assert r_xdev.json()["detail"] == "DEVICE_IDENTITY_MISMATCH"

    # dev1 publishes shift & management independently
    r_sh = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job['job']}/share-shift",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "preview_id": p_shift["preview_id"],
            "preview_digest": p_shift["preview_digest"],
            "grant_generation": p_shift["grant_generation"],
        },
    )
    assert r_sh.status_code == 200

    # Put dev1 under recovery fence: preview & approve-management-report BLOCKED, but revoke EXEMPT!
    app.state.integrated.devices.set_recovery_fence(tenant_id="t1", user_id="u1", device_id="dev1")
    r_mgmt_blocked = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job['job']}/approve-management-report",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "preview_id": p_mgmt["preview_id"],
            "preview_digest": p_mgmt["preview_digest"],
            "grant_generation": p_mgmt["grant_generation"],
        },
    )
    assert r_mgmt_blocked.status_code == 409
    assert r_mgmt_blocked.json()["detail"] == "RECOVERY_FENCE_REQUIRED"

    # Revoke shift succeeds EVEN while under recovery fence!
    r_rev = _req(
        client,
        "POST",
        f"/api/voice/jobs/{job['job']}/revoke",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"audience": "shift"},
    )
    assert r_rev.status_code == 200
    assert r_rev.json()["revoked_count"] == 1
    assert r_rev.json()["grant_generation"] == p_shift["grant_generation"] + 1


def test_disclosure_races_lease_without_rev_change_and_cross_job_hold_and_aba_epoch() -> None:
    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, integrated_voice_enabled=True)
    sec1 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    sec2 = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u2", device_id="dev2"
    )
    sec_t2 = app.state.integrated.devices.enroll_device(
        tenant_id="t2", user_id="u_other", device_id="dev_other"
    )
    client = TestClient(app)

    j1 = app.state.integrated.ledger.create_job(
        tenant_id="t1", owner_user_id="u1", site_id="site-1", asset_id="asset-A"
    )
    j2 = app.state.integrated.ledger.create_job(
        tenant_id="t1", owner_user_id="u2", site_id="site-1", asset_id="asset-A"
    )

    # Cross-tenant isolation: t2 cannot read t1's job
    r_xtenant = _req(
        client,
        "GET",
        f"/api/voice/jobs/{j1['job']}",
        tenant_id="t2",
        user_id="u_other",
        device_id="dev_other",
        secret=sec_t2,
    )
    assert r_xtenant.status_code == 404

    # Nonce replay rejected with 403 DEVICE_NONCE_REPLAY
    hdrs = _signed_headers(
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=sec1,
        method="GET",
        path=f"/api/voice/jobs/{j1['job']}",
    )
    assert client.get(f"/api/voice/jobs/{j1['job']}", headers=hdrs).status_code == 200
    r_replay_nonce = client.get(f"/api/voice/jobs/{j1['job']}", headers=hdrs)
    assert r_replay_nonce.status_code == 403
    assert r_replay_nonce.json()["detail"] == "DEVICE_NONCE_REPLAY"

    # Lease reserve + revoke without changing job_revision invalidates pre-lease preview!
    p1 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j1['job']}/preview",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"audience": "shift"},
    ).json()
    _req(
        client,
        "POST",
        f"/api/voice/jobs/{j1['job']}/lease/reserve",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={},
    )
    _req(
        client,
        "POST",
        f"/api/voice/jobs/{j1['job']}/lease/release",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"reason": "aborted_without_edit"},
    )
    r_stale_share = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j1['job']}/share-shift",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "preview_id": p1["preview_id"],
            "preview_digest": p1["preview_digest"],
            "grant_generation": p1["grant_generation"],
        },
    )
    assert r_stale_share.status_code == 409

    # Fresh preview raced by separate job j2 raising asset hold on Asset A -> rejected!
    p2 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j1['job']}/preview",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={"audience": "management"},
    ).json()
    _req(
        client,
        "POST",
        f"/api/voice/jobs/{j2['job']}/escalate-hold",
        tenant_id="t1",
        user_id="u2",
        device_id="dev2",
        secret=sec2,
        json_body={
            "escalation_seq": 1,
            "hold_tier": "HAZARD_TERMINAL",
            "reported_site_id": "site-1",
            "reported_asset_id": "asset-A",
        },
    )
    r_raced_mgmt = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j1['job']}/approve-management-report",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "preview_id": p2["preview_id"],
            "preview_digest": p2["preview_digest"],
            "grant_generation": p2["grant_generation"],
        },
    )
    assert r_raced_mgmt.status_code == 409

    # A (epoch 1) -> B (epoch 2) -> A (epoch 3): delayed Asset A upload (epoch 1) -> 409 STALE_EPOCH
    j3 = app.state.integrated.ledger.create_job(
        tenant_id="t1", owner_user_id="u1", site_id="site-1", asset_id="asset-X"
    )
    l3 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j3['job']}/lease/reserve",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={},
    ).json()
    s_b = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j3['job']}/operations",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "operation_id": "op-x-to-y",
            "kind": "correct_equipment",
            "expected_revision": j3["job_revision"],
            "submitted_asset_id": "asset-X",
            "submitted_asset_epoch": 1,
            "submitted_fact_epoch": 1,
            "lease_epoch": l3["lease_epoch"],
            "payload": {"new_asset_id": "asset-Y"},
        },
    ).json()
    s_x3 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j3['job']}/operations",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "operation_id": "op-y-to-x",
            "kind": "correct_equipment",
            "expected_revision": s_b["job_revision"],
            "submitted_asset_id": "asset-Y",
            "submitted_asset_epoch": 2,
            "submitted_fact_epoch": 1,
            "lease_epoch": l3["lease_epoch"],
            "payload": {"new_asset_id": "asset-X"},
        },
    ).json()
    r_delayed_x1 = _req(
        client,
        "POST",
        f"/api/voice/jobs/{j3['job']}/operations",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        secret=sec1,
        json_body={
            "operation_id": "op-delayed-x1",
            "kind": "attachment",
            "expected_revision": s_x3["job_revision"],
            "submitted_asset_id": "asset-X",
            "submitted_asset_epoch": 1,  # stale asset_epoch even though asset_id is back to X!
            "submitted_fact_epoch": 1,
            "lease_epoch": l3["lease_epoch"],
            "payload": {"text": "old photo from epoch 1"},
        },
    )
    assert r_delayed_x1.status_code == 409
    assert r_delayed_x1.json()["detail"] == "STALE_EPOCH"


# ----------------------------------------------------------------------
# 8. Public Twilio competition isolation regression
# ----------------------------------------------------------------------


def test_public_competition_routes_remain_isolated_and_functional() -> None:
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        integrated_voice_enabled=False,
    )
    client = TestClient(app)

    # Public /companion/join works unaffected
    r_join = client.get("/companion/join")
    assert r_join.status_code == 200

    # Public /twilio/voice works unaffected
    pub_url = "http://testserver/twilio/voice"
    params = {"CallSid": "CA_PUBLIC_001", "To": "+15551112222"}
    sig = compute_twilio_signature(TEST_TWILIO_TOKEN, pub_url, params)
    r_pub = client.post("/twilio/voice", data=params, headers={"X-Twilio-Signature": sig})
    assert r_pub.status_code == 200
    assert "ConversationRelay" in r_pub.text

    # Public call created zero rows in integrated_sessions
    cnt = app.state.conn.execute("SELECT COUNT(*) FROM integrated_sessions;").fetchone()[0]
    assert cnt == 0


# ----------------------------------------------------------------------
# 9. Local $0 synthetic-fixture server & live WS snapshot broadcasts
# ----------------------------------------------------------------------


def test_local_fixture_server_cors_oem_evidence_wrong_equipment_and_emergency_hold() -> None:
    from scripts.run_local_integrated_fixture import (
        LOCAL_FIXTURE_DEVICE_ID,
        LOCAL_FIXTURE_TENANT_ID,
        LOCAL_FIXTURE_USER_ID,
        build_local_fixture_app,
        derive_local_fixture_device_seed,
    )

    app = build_local_fixture_app(db_path=":memory:")
    client = TestClient(app)
    seed = derive_local_fixture_device_seed()

    # Health & CORS preflight for Capacitor Android WebView origin
    r_health = client.get("/health")
    assert r_health.status_code == 200
    r_opt = client.options(
        "/api/voice/sessions",
        headers={
            "Origin": "https://localhost",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "x-mira-tenant-id,x-mira-device-signature",
        },
    )
    assert r_opt.status_code == 200
    assert r_opt.headers.get("access-control-allow-origin") == "https://localhost"

    # Admit session with pre-enrolled synthetic fixture device
    r_sess = _req(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id=LOCAL_FIXTURE_TENANT_ID,
        user_id=LOCAL_FIXTURE_USER_ID,
        device_id=LOCAL_FIXTURE_DEVICE_ID,
        secret=seed,
        json_body={"site_id": "site-demo", "asset_id": "cv-101-vfd"},
        extra_headers={"Idempotency-Key": "op-fixture-demo-1"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.json()
    assert sess["reserved_uusd"] == 1
    assert app.state.offline_only_mode is True

    with client.websocket_connect("/integrated/field") as ws:
        ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = ws.receive_json()
        assert init_snap["type"] == "snapshot"
        assert init_snap["effective_hold"] == "NONE"

        # 1. OEM evidence lookup on synthetic voice -> real fixture citation + WS broadcast
        r_oem = _req(
            client,
            "POST",
            "/api/voice/fixture/synthetic-voice-turn",
            tenant_id=LOCAL_FIXTURE_TENANT_ID,
            user_id=LOCAL_FIXTURE_USER_ID,
            device_id=LOCAL_FIXTURE_DEVICE_ID,
            secret=seed,
            json_body={
                "job_id": sess["job_id"],
                "utterance": "PowerFlex 525 shows fault F004 undervoltage on conveyor drive",
            },
        )
        assert r_oem.status_code == 200
        oem_body = r_oem.json()
        assert oem_body["action"] == "oem_evidence_matched"
        assert oem_body["spend_uusd"] == 0
        assert any(c["id"] == "rockwell-pf525-f004" for c in oem_body["citations"])
        ws_oem = ws.receive_json()
        assert ws_oem["type"] == "snapshot"
        assert ws_oem["seq"] > init_snap["seq"]
        assert any(c["id"] == "rockwell-pf525-f004" for c in ws_oem["citations"])

        # 1b. Direct private_note operation strictly increments WS seq without bumping job_revision
        r_note = _req(
            client,
            "POST",
            f"/api/voice/jobs/{sess['job_id']}/operations",
            tenant_id=LOCAL_FIXTURE_TENANT_ID,
            user_id=LOCAL_FIXTURE_USER_ID,
            device_id=LOCAL_FIXTURE_DEVICE_ID,
            secret=seed,
            json_body={
                "operation_id": "op-fixture-note-1",
                "kind": "private_note",
                "expected_revision": ws_oem["job_revision"],
                "submitted_asset_id": ws_oem["asset_id"],
                "submitted_asset_epoch": ws_oem["asset_epoch"],
                "submitted_fact_epoch": ws_oem["fact_epoch"],
                "payload": {"text": "Measured 412 VDC on DC bus"},
            },
        )
        assert r_note.status_code == 200
        ws_note = ws.receive_json()
        assert ws_note["type"] == "snapshot"
        assert ws_note["seq"] > ws_oem["seq"]
        assert ws_note["job_revision"] == ws_oem["job_revision"]

        # 2. Wrong-equipment spoken correction -> spoken_correction_detected + fence raised
        r_wrong = _req(
            client,
            "POST",
            "/api/voice/fixture/synthetic-voice-turn",
            tenant_id=LOCAL_FIXTURE_TENANT_ID,
            user_id=LOCAL_FIXTURE_USER_ID,
            device_id=LOCAL_FIXTURE_DEVICE_ID,
            secret=seed,
            json_body={
                "job_id": sess["job_id"],
                "utterance": (
                    "Wait, wrong drive — this is actually an ABB ACS580, not a PowerFlex 525"
                ),
            },
        )
        assert r_wrong.status_code == 200
        assert r_wrong.json()["action"] == "spoken_correction_fenced"
        assert r_wrong.json()["snapshot"]["unresolved_correction_fence"] is True
        ws_corr_evt = ws.receive_json()
        assert ws_corr_evt["type"] == "spoken_correction_detected"
        ws_corr_snap = ws.receive_json()
        assert ws_corr_snap["type"] == "snapshot"
        assert ws_corr_snap["seq"] > ws_note["seq"]
        assert ws_corr_snap["unresolved_correction_fence"] is True

        # 3. Emergency safety utterance -> immediate HAZARD_TERMINAL hold + WS snapshot broadcast
        r_emerg = _req(
            client,
            "POST",
            "/api/voice/fixture/synthetic-voice-turn",
            tenant_id=LOCAL_FIXTURE_TENANT_ID,
            user_id=LOCAL_FIXTURE_USER_ID,
            device_id=LOCAL_FIXTURE_DEVICE_ID,
            secret=seed,
            json_body={
                "job_id": sess["job_id"],
                "utterance": "Stop! The motor control panel is smoking right now!",
            },
        )
        assert r_emerg.status_code == 200
        assert r_emerg.json()["action"] == "hazard_hold"
        assert r_emerg.json()["snapshot"]["effective_hold"] == "HAZARD_TERMINAL"
        ws_hold = ws.receive_json()
        assert ws_hold["type"] == "snapshot"
        assert ws_hold["seq"] > ws_corr_snap["seq"]
        assert ws_hold["effective_hold"] == "HAZARD_TERMINAL"

        # 4. Subsequent procedural turn while held stays suppressed fail-closed
        r_after = _req(
            client,
            "POST",
            "/api/voice/fixture/synthetic-voice-turn",
            tenant_id=LOCAL_FIXTURE_TENANT_ID,
            user_id=LOCAL_FIXTURE_USER_ID,
            device_id=LOCAL_FIXTURE_DEVICE_ID,
            secret=seed,
            json_body={
                "job_id": sess["job_id"],
                "utterance": "PowerFlex 525 fault F004",
            },
        )
        assert r_after.status_code == 200
        assert r_after.json()["action"] == "hold_suppressed"
        assert r_after.json()["citations"] == []

    # 5. Reset endpoint clears synthetic fixture state cleanly
    r_reset = _req(
        client,
        "POST",
        "/api/voice/fixture/reset",
        tenant_id=LOCAL_FIXTURE_TENANT_ID,
        user_id=LOCAL_FIXTURE_USER_ID,
        device_id=LOCAL_FIXTURE_DEVICE_ID,
        secret=seed,
        json_body={},
    )
    assert r_reset.status_code == 200
    assert r_reset.json()["reset"] is True
    assert app.state.conn.execute("SELECT COUNT(*) FROM integrated_jobs;").fetchone()[0] == 0
