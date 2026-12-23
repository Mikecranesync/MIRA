"""Vertical-slice TDD tests for Option 2 Staging Integrated Service Manager backend.

Covers Slices 2.1 through 2.5 strictly through public FastAPI HTTP & WebSocket interfaces:
  - Slice 2.1: Hub internal secret enforcement & POST /api/voice/devices/enroll
  - Slice 2.2: Pure-stdlib HS256 Twilio AccessToken + VoiceGrant JWT
  - Slice 2.3: POST /api/voice/jobs/{job_id}/attachments (size/MIME/EXIF/private/WS)
  - Slice 2.4: /integrated/relay ConversationRelay WebSocket bridge
  - Slice 2.5: kind="correct_equipment" operation & correction fence clear
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import pytest
from fastapi.testclient import TestClient

from mira_voice.app import create_app
from mira_voice.integrated.auth import compute_device_request_signature
from mira_voice.openai_adapter import OfflineOpenAIDouble
from mira_voice.ws_gateway import compute_twilio_signature

TEST_HMAC_SECRET = b"tdd-staging-integrated-hmac-secret-32b"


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
# Slice 2.1: Hub Internal Secret + Device Enrollment
# ----------------------------------------------------------------------


def test_slice_2_1_hub_internal_secret_and_device_enrollment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    hub_secret = "a" * 64
    monkeypatch.setenv("MIRA_VOICE_INTERNAL_SECRET", hub_secret)

    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, integrated_voice_enabled=True)
    client = TestClient(app)

    device_secret_hex = "12ab" * 16  # 64 hex chars

    # 1. Missing or wrong X-Mira-Hub-Secret on enroll -> 403 INTERNAL_PROXY_AUTH_FAILED
    r_missing = client.post(
        "/api/voice/devices/enroll",
        json={"device_id": "pixel-staging-1", "device_secret_hex": device_secret_hex},
        headers={"X-Mira-Tenant-Id": "t-stg", "X-Mira-User-Id": "u-mike"},
    )
    assert r_missing.status_code == 403
    assert r_missing.json()["detail"] == "INTERNAL_PROXY_AUTH_FAILED"

    r_wrong = client.post(
        "/api/voice/devices/enroll",
        json={"device_id": "pixel-staging-1", "device_secret_hex": device_secret_hex},
        headers={
            "X-Mira-Tenant-Id": "t-stg",
            "X-Mira-User-Id": "u-mike",
            "X-Mira-Hub-Secret": "wrong-secret",
        },
    )
    assert r_wrong.status_code == 403
    assert r_wrong.json()["detail"] == "INTERNAL_PROXY_AUTH_FAILED"

    # 2. Invalid device_secret_hex (not 64 hex chars) -> 400
    r_bad_hex = client.post(
        "/api/voice/devices/enroll",
        json={"device_id": "pixel-staging-1", "device_secret_hex": "not-hex"},
        headers={
            "X-Mira-Tenant-Id": "t-stg",
            "X-Mira-User-Id": "u-mike",
            "X-Mira-Hub-Secret": hub_secret,
        },
    )
    assert r_bad_hex.status_code == 400

    # 3. Valid enroll (NO prior device signature required) -> 200 idempotent
    for _ in range(2):
        r_ok = client.post(
            "/api/voice/devices/enroll",
            json={"device_id": "pixel-staging-1", "device_secret_hex": device_secret_hex},
            headers={
                "X-Mira-Tenant-Id": "t-stg",
                "X-Mira-User-Id": "u-mike",
                "X-Mira-Hub-Secret": hub_secret,
            },
        )
        assert r_ok.status_code == 200
        assert r_ok.json() == {
            "enrolled": True,
            "device_id": "pixel-staging-1",
            "tenant_id": "t-stg",
            "user_id": "u-mike",
        }

    # 4. Subsequent signed /api/voice/settings WITHOUT X-Mira-Hub-Secret -> 403
    r_no_hub = _signed_request(
        client,
        "GET",
        "/api/voice/settings",
        tenant_id="t-stg",
        user_id="u-mike",
        device_id="pixel-staging-1",
        device_secret_hex=device_secret_hex,
    )
    assert r_no_hub.status_code == 403
    assert r_no_hub.json()["detail"] == "INTERNAL_PROXY_AUTH_FAILED"

    # 5. Subsequent signed /api/voice/settings WITH matching X-Mira-Hub-Secret -> 200
    r_with_hub = _signed_request(
        client,
        "GET",
        "/api/voice/settings",
        tenant_id="t-stg",
        user_id="u-mike",
        device_id="pixel-staging-1",
        device_secret_hex=device_secret_hex,
        extra_headers={"X-Mira-Hub-Secret": hub_secret},
    )
    assert r_with_hub.status_code == 200
    assert r_with_hub.json()["tenant_id"] == "t-stg"


# ----------------------------------------------------------------------
# Slice 2.2: Pure-Stdlib HS256 Twilio AccessToken + VoiceGrant JWT
# ----------------------------------------------------------------------


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode(segment + pad)


def test_slice_2_2_twilio_voice_access_token_jwt_and_offline_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    account_sid = "AC" + "1" * 32
    api_key_sid = "SK" + "2" * 32
    api_key_secret = "twilio-test-signing-key-32-chars!"
    twiml_app_sid = "AP" + "3" * 32

    monkeypatch.setenv("TWILIO_ACCOUNT_SID", account_sid)
    monkeypatch.setenv("TWILIO_API_KEY_SID", api_key_sid)
    monkeypatch.setenv("TWILIO_API_KEY_SECRET", api_key_secret)
    monkeypatch.setenv("TWILIO_TWIML_APP_SID", twiml_app_sid)

    fixed_now = datetime(2026, 12, 20, 18, 0, 0, tzinfo=timezone.utc)

    # 1. Offline mode (offline_only=True) MUST keep mira_grant_v1.* even when Twilio env vars exist
    offline_app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
        integrated_clock=lambda: fixed_now,
    )
    dev_sec = offline_app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    r_off = _signed_request(
        TestClient(offline_app),
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "asset-1"},
        extra_headers={"Idempotency-Key": "op-jwt-off-1"},
    )
    assert r_off.status_code == 201
    assert r_off.json()["grant"]["token"].startswith("mira_grant_v1.")

    # 2. Online mode (offline_only=False + OfflineOpenAIDouble) MUST mint real HS256 Twilio JWT
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "0")
    online_app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=False,
        llm_provider=OfflineOpenAIDouble(),
        integrated_voice_enabled=True,
        integrated_clock=lambda: fixed_now,
    )
    dev_sec2 = online_app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    r_on = _signed_request(
        TestClient(online_app),
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec2,
        json_body={"site_id": "site-1", "asset_id": "asset-1"},
        extra_headers={"Idempotency-Key": "op-jwt-on-1"},
    )
    assert r_on.status_code == 201
    grant = r_on.json()["grant"]
    token = grant["token"]
    parts = token.split(".")
    assert len(parts) == 3

    header = json.loads(_b64url_decode(parts[0]))
    payload = json.loads(_b64url_decode(parts[1]))
    sig_bytes = _b64url_decode(parts[2])

    assert header == {"typ": "JWT", "alg": "HS256", "cty": "twilio-fpa;v=1"}
    assert payload["iss"] == api_key_sid
    assert payload["sub"] == account_sid
    assert payload["jti"].startswith(f"{api_key_sid}-")
    assert payload["nbf"] == int(fixed_now.timestamp())
    assert payload["exp"] == int(fixed_now.timestamp()) + 120
    assert payload["grants"] == {
        "identity": grant["identity"],
        "voice": {"outgoing": {"application_sid": twiml_app_sid}},
    }
    assert "incoming" not in payload["grants"]["voice"]

    expected_sig = hmac.new(
        api_key_secret.encode("utf-8"),
        f"{parts[0]}.{parts[1]}".encode("ascii"),
        hashlib.sha256,
    ).digest()
    assert hmac.compare_digest(sig_bytes, expected_sig)


# ----------------------------------------------------------------------
# Slice 2.3: POST /api/voice/jobs/{job_id}/attachments
# ----------------------------------------------------------------------


def test_slice_2_3_job_attachments_validation_exif_and_ws_broadcast() -> None:
    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, integrated_voice_enabled=True)
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    r_sess = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "vfd-101"},
        extra_headers={"Idempotency-Key": "op-att-sess-1"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.json()
    job_id = sess["job_id"]
    att_path = f"/api/voice/jobs/{job_id}/attachments"

    # 1. Unsupported MIME type -> 400
    r_mime = _signed_request(
        client,
        "POST",
        att_path,
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={
            "filename": "notes.pdf",
            "content_type": "application/pdf",
            "data_base64": base64.b64encode(b"%PDF-1.4").decode("ascii"),
        },
    )
    assert r_mime.status_code == 400

    # 2. Oversize payload (> 5 MiB) -> 413
    oversize_bytes = b"\x89PNG\r\n\x1a\n" + (b"\x00" * (5 * 1024 * 1024 + 1))
    r_big = _signed_request(
        client,
        "POST",
        att_path,
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={
            "filename": "huge.png",
            "content_type": "image/png",
            "data_base64": base64.b64encode(oversize_bytes).decode("ascii"),
        },
    )
    assert r_big.status_code == 413

    # 3. Raw JPEG with EXIF APP1 header (\xff\xe1 .. Exif\x00\x00) -> 400 EXIF_METADATA_PRESENT
    exif_jpeg = b"\xff\xd8\xff\xe1\x00\x10Exif\x00\x00MM\x00*\x00\x00\x00\x08\xff\xd9"
    r_exif = _signed_request(
        client,
        "POST",
        att_path,
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={
            "filename": "gps_photo.jpg",
            "content_type": "image/jpeg",
            "data_base64": base64.b64encode(exif_jpeg).decode("ascii"),
        },
    )
    assert r_exif.status_code == 400
    assert r_exif.json()["detail"] == "EXIF_METADATA_PRESENT"

    # 4. Clean EXIF-stripped JPEG -> 201 persisted + photo_attachment obs + WS snapshot seq bumped
    clean_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
    expected_sha = hashlib.sha256(clean_jpeg).hexdigest()

    with client.websocket_connect("/integrated/field") as ws:
        ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = ws.receive_json()
        assert init_snap["type"] == "snapshot"

        r_ok = _signed_request(
            client,
            "POST",
            att_path,
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={
                "filename": "nameplate.jpg",
                "content_type": "image/jpeg",
                "data_base64": base64.b64encode(clean_jpeg).decode("ascii"),
                "caption": "PowerFlex 525 nameplate",
            },
        )
        assert r_ok.status_code == 201
        att = r_ok.json()
        assert att["sha256"] == expected_sha
        assert att["size_bytes"] == len(clean_jpeg)
        assert att["is_private"] is True
        assert att["content_type"] == "image/jpeg"
        assert att["job_id"] == job_id

        ws_snap = ws.receive_json()
        assert ws_snap["type"] == "snapshot"
        assert ws_snap["seq"] > init_snap["seq"]
        assert any(
            o["kind"] == "photo_attachment"
            and o["is_private"] == 1
            and expected_sha[:12] in o["text"]
            for o in ws_snap["observations"]
        )


# ----------------------------------------------------------------------
# Slice 2.4: /integrated/relay ConversationRelay WebSocket Bridge
# ----------------------------------------------------------------------


def test_slice_2_4_integrated_relay_ws_readiness_oem_and_hazard_clear() -> None:
    twilio_token = "tdd-relay-twilio-auth-token"
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=twilio_token,
        offline_only=True,
        llm_provider=OfflineOpenAIDouble(
            scripted_replies=(
                "Per Rockwell 520-UM001 Rev M page 142, F004 indicates DC bus undervoltage.",
            )
        ),
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    # 1. Admit session and bind CallSid via signed /integrated/twiml
    r_sess = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "pf525-01"},
        extra_headers={"Idempotency-Key": "op-relay-1"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.json()
    sdk_identity = sess["grant"]["identity"]

    twiml_url = "http://testserver/integrated/twiml"
    twiml_params = {"CallSid": "CA_RELAY_001", "From": f"client:{sdk_identity}"}
    twiml_sig = compute_twilio_signature(twilio_token, twiml_url, twiml_params)
    r_twiml = client.post(
        "/integrated/twiml",
        data=twiml_params,
        headers={"X-Twilio-Signature": twiml_sig},
    )
    assert r_twiml.status_code == 200
    assert "/integrated/relay" in r_twiml.text

    # 2. Unknown/unbound attempt on /integrated/relay MUST be rejected (close 1008)
    with pytest.raises(Exception):
        with client.websocket_connect("/integrated/relay") as bad_ws:
            bad_ws.send_text(
                json.dumps(
                    {
                        "type": "setup",
                        "callSid": "CA_UNKNOWN",
                        "customParameters": {"attempt_id": "iatt_missing"},
                    }
                )
            )
            bad_ws.receive_text()

    # 3. Connect /integrated/field AND /integrated/relay on the bound attempt
    with (
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = field_ws.receive_json()
        assert init_snap["type"] == "snapshot"

        relay_ws.send_text(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": "CA_RELAY_001",
                    "customParameters": {
                        "attempt_id": sess["attempt_id"],
                        "session_id": sess["session_id"],
                        "job_id": sess["job_id"],
                        "call_sid": "CA_RELAY_001",
                    },
                }
            )
        )

        # 3a. Before sheet_ack -> procedural speech MUST be held (safe non-procedural notice only)
        relay_ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "voicePrompt": "PowerFlex 525 fault F004 undervoltage",
                    "last": True,
                }
            )
        )
        held_frame = relay_ws.receive_json()
        assert held_frame["type"] == "text"
        assert "F004" not in held_frame["token"]
        assert "520-UM001" not in held_frame["token"]

        # 3b. Send valid sheet_ack on /integrated/field -> procedural OEM response now allowed
        field_ws.send_text(
            json.dumps(
                {
                    "type": "sheet_ack",
                    "session_id": sess["session_id"],
                    "attempt_id": sess["attempt_id"],
                    "job_id": sess["job_id"],
                    "tenant_id": "t1",
                    "site_id": init_snap["site"],
                    "asset_id": init_snap["asset_id"],
                    "readiness_generation": 1,
                    "renewal_seq": 1,
                    "job_revision": init_snap["job_revision"],
                    "safety_version": init_snap["safety_version"],
                    "site_hold_version": init_snap["site_hold_version"],
                    "asset_hold_version": init_snap["asset_hold_version"],
                    "external_latch_version": init_snap["external_latch_version"],
                    "effective_hold": "NONE",
                    "correction_fence_version": init_snap["correction_fence_version"],
                    "unresolved_correction_fence": False,
                    "lease_epoch": init_snap["lease_epoch"],
                    "lease_state": "none",
                    "asset_epoch": init_snap["asset_epoch"],
                    "fact_epoch": init_snap["fact_epoch"],
                }
            )
        )
        ack_resp = field_ws.receive_json()
        assert ack_resp["type"] == "sheet_ack_granted"

        # Handshake-gated greeting fires once after sheet_ack_granted
        greeting_ready = field_ws.receive_json()
        assert greeting_ready["type"] == "greeting_ready"
        greeting_tx = field_ws.receive_json()
        assert greeting_tx["type"] == "transcript"
        assert greeting_tx["speaker"] == "mira"
        relay_greeting = relay_ws.receive_json()
        assert relay_greeting["type"] == "text"
        assert relay_greeting["token"] == greeting_ready["text"]

        relay_ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "voicePrompt": "PowerFlex 525 fault F004 undervoltage",
                    "last": True,
                }
            )
        )
        oem_frame = relay_ws.receive_json()
        assert oem_frame["type"] == "text"
        assert oem_frame["last"] is True
        assert oem_frame["interruptible"] is True

        # Field sheet receives technician transcript, grounded snapshot, and MIRA transcript
        tech_tx = field_ws.receive_json()
        assert tech_tx["type"] == "transcript"
        assert tech_tx["speaker"] == "technician"
        field_oem = field_ws.receive_json()
        assert field_oem["type"] == "snapshot"
        assert field_oem["seq"] > init_snap["seq"]
        assert any(c["id"] == "rockwell-pf525-f004" for c in field_oem["citations"])
        mira_tx = field_ws.receive_json()
        assert mira_tx["type"] == "transcript"
        assert mira_tx["speaker"] == "mira"
        assert any(c["id"] == "rockwell-pf525-f004" for c in mira_tx["citations"])

        # 3c. Interrupt frame -> emits clear
        relay_ws.send_text(json.dumps({"type": "interrupt", "utteranceUntilInterrupt": "Per"}))
        int_clear = relay_ws.receive_json()
        assert int_clear["type"] == "clear"

        # 3d. Emergency hazard prompt -> immediate {"type":"clear"} + non-interruptible hold speech
        #     + live HAZARD_TERMINAL broadcast to /integrated/field!
        relay_ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "voicePrompt": "Stop! The motor control panel is smoking right now!",
                    "last": True,
                }
            )
        )
        clear_frame = relay_ws.receive_json()
        assert clear_frame["type"] == "clear"
        hold_speech = relay_ws.receive_json()
        assert hold_speech["type"] == "text"
        assert hold_speech["interruptible"] is False
        assert "SAFETY HOLD" in hold_speech["token"].upper()

        field_hold = field_ws.receive_json()
        assert field_hold["type"] == "snapshot"
        assert field_hold["effective_hold"] == "HAZARD_TERMINAL"


# ----------------------------------------------------------------------
# Slice 2.5: kind="correct_equipment" Operation + Fence Clear + Live WS
# ----------------------------------------------------------------------


def test_slice_2_5_correct_equipment_manufacturer_epochs_fence_clear_and_ws() -> None:
    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, integrated_voice_enabled=True)
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    r_sess = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "acs580-01"},
        extra_headers={"Idempotency-Key": "op-corr-1"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.json()
    job_id = sess["job_id"]

    with client.websocket_connect("/integrated/field") as ws:
        ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = ws.receive_json()
        assert init_snap["type"] == "snapshot"

        # 1. Trigger a spoken correction -> raises unresolved_correction_fence
        r_spoken = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/spoken-correction",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={"details": {"utterance": "Actually this is a PowerFlex 525"}},
        )
        assert r_spoken.status_code == 200
        fence_ver = r_spoken.json()["correction_fence_version"]
        spoken_evt = ws.receive_json()
        assert spoken_evt["type"] == "spoken_correction_detected"

        # 2. Reserve correction lease (single participant -> immediate lease_active)
        r_lease = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/lease/reserve",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={},
        )
        assert r_lease.status_code == 200
        lease = r_lease.json()
        assert lease["lease_state"] == "lease_active"
        lease_evt = ws.receive_json()
        assert lease_evt["type"] == "lease_state_changed"

        # 3. Submit kind="correct_equipment" with manufacturer/model/fault_code
        #    and matching expected_correction_fence_version -> clears fence, updates
        #    equipment, bumps asset_epoch + fact_epoch + seq, broadcasts live snapshot!
        r_corr = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/operations",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={
                "operation_id": "op-correct-equip-1",
                "kind": "correct_equipment",
                "expected_revision": init_snap["job_revision"],
                "submitted_asset_id": init_snap["asset_id"],
                "submitted_asset_epoch": init_snap["asset_epoch"],
                "submitted_fact_epoch": init_snap["fact_epoch"],
                "lease_epoch": lease["lease_epoch"],
                "expected_correction_fence_version": fence_ver,
                "payload": {
                    "new_asset_id": "pf525-02",
                    "manufacturer": "Rockwell Automation",
                    "model": "PowerFlex 525",
                    "fault_code": "F004",
                },
            },
        )
        assert r_corr.status_code == 200
        body = r_corr.json()
        assert body["asset_epoch"] == init_snap["asset_epoch"] + 1
        assert body["fact_epoch"] == init_snap["fact_epoch"] + 1

        ws_snap = ws.receive_json()
        assert ws_snap["type"] == "snapshot"
        assert ws_snap["seq"] > init_snap["seq"]
        assert ws_snap["asset_id"] == "pf525-02"
        assert ws_snap["confirmed_vendor"] == "Rockwell Automation"
        assert ws_snap["confirmed_model"] == "PowerFlex 525"
        assert ws_snap["confirmed_code"] == "F004"
        assert ws_snap["asset_epoch"] == init_snap["asset_epoch"] + 1
        assert ws_snap["fact_epoch"] == init_snap["fact_epoch"] + 1
        assert ws_snap["unresolved_correction_fence"] is False
        assert ws_snap["correction_fence_version"] == fence_ver + 1


def test_staging_env_flags_mira_integrated_enabled_and_ws_allowed_origins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MIRA_INTEGRATED_ENABLED", "1")
    monkeypatch.setenv(
        "MIRA_WS_ALLOWED_ORIGINS",
        "https://app-staging.factorylm.com,https://localhost,capacitor://localhost",
    )
    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, offline_only=True)
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    r_sess = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "vfd-1"},
        extra_headers={"Idempotency-Key": "op-env-1"},
    )
    assert r_sess.status_code == 201
    ticket = r_sess.json()["ws_ticket"]

    # Disallowed origin is rejected by WS broker
    with pytest.raises(Exception):
        with client.websocket_connect(
            "/integrated/field", headers={"origin": "https://evil.example"}
        ) as bad_ws:
            bad_ws.send_text(json.dumps({"type": "auth", "ticket": ticket}))
            bad_ws.receive_text()

    # Allowed staging origin succeeds
    with client.websocket_connect(
        "/integrated/field", headers={"origin": "https://app-staging.factorylm.com"}
    ) as ok_ws:
        ok_ws.send_text(json.dumps({"type": "auth", "ticket": ticket}))
        snap = ok_ws.receive_json()
        assert snap["type"] == "snapshot"


# ----------------------------------------------------------------------
# F1 Regression Guard: notes & attachments MUST NOT trigger emergency speech on /integrated/relay
# ----------------------------------------------------------------------


def test_f1_notes_and_attachments_do_not_trigger_emergency_speech_on_relay() -> None:
    twilio_token = "tdd-f1-relay-twilio-token"
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=twilio_token,
        offline_only=True,
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    r_sess = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "pf525-01"},
        extra_headers={"Idempotency-Key": "op-f1-sess-1"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.json()
    job_id = sess["job_id"]
    sdk_identity = sess["grant"]["identity"]

    twiml_url = "http://testserver/integrated/twiml"
    twiml_params = {"CallSid": "CA_F1_001", "From": f"client:{sdk_identity}"}
    twiml_sig = compute_twilio_signature(twilio_token, twiml_url, twiml_params)
    assert (
        client.post(
            "/integrated/twiml",
            data=twiml_params,
            headers={"X-Twilio-Signature": twiml_sig},
        ).status_code
        == 200
    )

    clean_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"

    with client.websocket_connect("/integrated/relay") as relay_ws:
        relay_ws.send_text(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": "CA_F1_001",
                    "customParameters": {
                        "attempt_id": sess["attempt_id"],
                        "session_id": sess["session_id"],
                        "job_id": job_id,
                        "call_sid": "CA_F1_001",
                    },
                }
            )
        )

        # 1. private_note MUST NOT emit any frame on /integrated/relay
        r_note = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/operations",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={
                "operation_id": "op-f1-note-1",
                "kind": "private_note",
                "expected_revision": 1,
                "submitted_asset_id": "pf525-01",
                "submitted_asset_epoch": 1,
                "submitted_fact_epoch": 1,
                "payload": {"text": "Normal inspection note"},
            },
        )
        assert r_note.status_code == 200

        # 2. Photo attachment MUST NOT emit any frame on /integrated/relay
        r_att = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/attachments",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={
                "filename": "panel.jpg",
                "content_type": "image/jpeg",
                "data_base64": base64.b64encode(clean_jpeg).decode("ascii"),
                "caption": "Normal nameplate photo",
            },
        )
        assert r_att.status_code == 201

        # Send a benign DTMF "0" sentinel — if note or attachment emitted anything
        # (e.g., clear or TERMINAL_EMERGENCY_MESSAGE), we would see it BEFORE the DTMF reply!
        relay_ws.send_text(json.dumps({"type": "dtmf", "digit": "0"}))
        dtmf_clear = relay_ws.receive_json()
        assert dtmf_clear == {"type": "clear"}
        dtmf_text = relay_ws.receive_json()
        assert dtmf_text["type"] == "text"
        assert "SAFETY HOLD" not in dtmf_text["token"].upper()
        assert "human escalation" in dtmf_text["token"].lower()

        # 3. correct_equipment emits ONLY a silent {"type":"clear"} (NEVER emergency speech!)
        r_lease = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/lease/reserve",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={},
        )
        assert r_lease.status_code == 200
        lease_epoch = r_lease.json()["lease_epoch"]

        r_corr = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/operations",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={
                "operation_id": "op-f1-corr-1",
                "kind": "correct_equipment",
                "expected_revision": 1,
                "submitted_asset_id": "pf525-01",
                "submitted_asset_epoch": 1,
                "submitted_fact_epoch": 1,
                "lease_epoch": lease_epoch,
                "payload": {
                    "new_asset_id": "pf525-02",
                    "manufacturer": "Rockwell Automation",
                    "model": "PowerFlex 525",
                },
            },
        )
        assert r_corr.status_code == 200
        corr_clear = relay_ws.receive_json()
        assert corr_clear == {"type": "clear"}

        # Confirm NO emergency speech followed the silent clear (next frame is our DTMF sentinel)
        relay_ws.send_text(json.dumps({"type": "dtmf", "digit": "0"}))
        after_clear = relay_ws.receive_json()
        assert after_clear == {"type": "clear"}
        after_text = relay_ws.receive_json()
        assert "SAFETY HOLD" not in after_text["token"].upper()
        assert "human escalation" in after_text["token"].lower()


# ----------------------------------------------------------------------
# Live Staging Pre-Flight: Budget Env Config + Non-Blocking LLM + Watchdog
# ----------------------------------------------------------------------


def test_budget_config_from_env_and_app_default_wiring(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MIRA_INTEGRATED_ENABLED", "1")
    monkeypatch.setenv("MIRA_MAX_DURATION_SECONDS", "360")
    monkeypatch.setenv("MIRA_PER_ATTEMPT_CAP_UUSD", "600000")
    monkeypatch.setenv("MIRA_ATTEMPT_RESERVE_UUSD", "600000")
    monkeypatch.setenv("MIRA_USER_DAILY_CAP_UUSD", "2000000")
    monkeypatch.setenv("MIRA_TENANT_DAILY_CAP_UUSD", "5000000")
    monkeypatch.setenv("MIRA_GLOBAL_CAP_UUSD", "10000000")

    fixed_now = datetime(2026, 12, 20, 19, 0, 0, tzinfo=timezone.utc)
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_clock=lambda: fixed_now,
    )
    cfg = app.state.integrated.budget.config
    assert cfg.max_duration_seconds == 360
    assert cfg.per_attempt_cap_uusd == 600_000
    assert cfg.attempt_reserve_uusd == 600_000
    assert cfg.user_daily_cap_uusd == 2_000_000
    assert cfg.tenant_daily_cap_uusd == 5_000_000
    assert cfg.global_cap_uusd == 10_000_000

    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    r_sess = _signed_request(
        TestClient(app),
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "vfd-1"},
        extra_headers={"Idempotency-Key": "op-budget-env-1"},
    )
    assert r_sess.status_code == 201
    body = r_sess.json()
    assert body["reserved_uusd"] == 600_000
    expected_deadline = (
        (fixed_now + timedelta(seconds=360))
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )
    assert body["watchdog_deadline_at"] == expected_deadline


def test_relay_nonblocking_llm_and_max_duration_watchdog() -> None:
    import asyncio
    from unittest.mock import patch

    from mira_voice.interfaces import LLMRequest, LLMResponse

    twilio_token = "tdd-watchdog-twilio-token"

    class StubLLM:
        def complete_turn(self, request: LLMRequest) -> LLMResponse:
            return LLMResponse(
                verdict="ok",
                reply_text="Per Rockwell 520-UM001 page 142, F004 is DC bus undervoltage.",
            )

    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=twilio_token,
        offline_only=True,
        llm_provider=StubLLM(),
        integrated_voice_enabled=True,
    )
    # Short watchdog timeout for deterministic fast unit test
    app.state.integrated.relay_broker.max_duration_seconds = 0.25

    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    r_sess = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "pf525-01"},
        extra_headers={"Idempotency-Key": "op-wd-1"},
    )
    assert r_sess.status_code == 201
    sess = r_sess.json()
    sdk_identity = sess["grant"]["identity"]

    twiml_url = "http://testserver/integrated/twiml"
    twiml_params = {"CallSid": "CA_WD_001", "From": f"client:{sdk_identity}"}
    twiml_sig = compute_twilio_signature(twilio_token, twiml_url, twiml_params)
    assert (
        client.post(
            "/integrated/twiml",
            data=twiml_params,
            headers={"X-Twilio-Signature": twiml_sig},
        ).status_code
        == 200
    )

    with (
        patch.object(asyncio, "to_thread", wraps=asyncio.to_thread) as to_thread_spy,
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = field_ws.receive_json()
        field_ws.send_text(
            json.dumps(
                {
                    "type": "sheet_ack",
                    "session_id": sess["session_id"],
                    "attempt_id": sess["attempt_id"],
                    "job_id": sess["job_id"],
                    "tenant_id": "t1",
                    "site_id": init_snap["site"],
                    "asset_id": init_snap["asset_id"],
                    "readiness_generation": 1,
                    "renewal_seq": 1,
                    "job_revision": init_snap["job_revision"],
                    "safety_version": init_snap["safety_version"],
                    "site_hold_version": init_snap["site_hold_version"],
                    "asset_hold_version": init_snap["asset_hold_version"],
                    "external_latch_version": init_snap["external_latch_version"],
                    "effective_hold": "NONE",
                    "correction_fence_version": init_snap["correction_fence_version"],
                    "unresolved_correction_fence": False,
                    "lease_epoch": init_snap["lease_epoch"],
                    "lease_state": "none",
                    "asset_epoch": init_snap["asset_epoch"],
                    "fact_epoch": init_snap["fact_epoch"],
                }
            )
        )
        assert field_ws.receive_json()["type"] == "sheet_ack_granted"

        relay_ws.send_text(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": "CA_WD_001",
                    "customParameters": {
                        "attempt_id": sess["attempt_id"],
                        "session_id": sess["session_id"],
                        "job_id": sess["job_id"],
                        "call_sid": "CA_WD_001",
                    },
                }
            )
        )
        greeting = relay_ws.receive_json()
        assert greeting["type"] == "text"
        assert greeting["interruptible"] is True

        relay_ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "voicePrompt": "PowerFlex 525 fault F004",
                    "last": True,
                }
            )
        )
        reply = relay_ws.receive_json()
        assert reply["type"] == "text"
        # LLM ran via asyncio.to_thread so OpenAI latency never blocks the event loop
        assert to_thread_spy.call_count == 1

        # Wait for 0.25s watchdog to fire -> clear + polite time-limit speech + clean close
        wd_clear = relay_ws.receive_json()
        assert wd_clear == {"type": "clear"}
        wd_text = relay_ws.receive_json()
        assert wd_text["type"] == "text"
        assert wd_text["interruptible"] is False
        assert "time limit" in wd_text["token"].lower() or "duration" in wd_text["token"].lower()
        with pytest.raises(Exception):
            relay_ws.receive_text()


# ----------------------------------------------------------------------
# Live-Call 409 Fixes: Expired Unbound Sweep & Relay Disconnect Settle
# ----------------------------------------------------------------------


def test_expired_unbound_reservation_swept_on_new_session_no_409() -> None:
    clock_state = {"now": datetime(2026, 12, 20, 19, 10, 0, tzinfo=timezone.utc)}
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        offline_only=True,
        integrated_voice_enabled=True,
        integrated_clock=lambda: clock_state["now"],
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    # 1. Create an unbound reservation at t0 (expires at t0 + 120s)
    r1 = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "vfd-1"},
        extra_headers={"Idempotency-Key": "op-exp-1"},
    )
    assert r1.status_code == 201
    s1 = r1.json()

    # Still active before expiry -> 409 CALL_ALREADY_ACTIVE
    clock_state["now"] = clock_state["now"] + timedelta(seconds=60)
    r_mid = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "vfd-1"},
        extra_headers={"Idempotency-Key": "op-exp-mid"},
    )
    assert r_mid.status_code == 409
    assert r_mid.json()["detail"] == "CALL_ALREADY_ACTIVE"

    # 2. Advance past expires_at (t0 + 125s) -> expired unbound row swept & budget released -> 201!
    clock_state["now"] = clock_state["now"] + timedelta(seconds=65)
    r2 = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "vfd-1"},
        extra_headers={"Idempotency-Key": "op-exp-2"},
    )
    assert r2.status_code == 201
    assert r2.json()["attempt_id"] != s1["attempt_id"]

    # Verify old expired session was settled/released and budget row RELEASED (settled_uusd=0)
    r_old = _signed_request(
        client,
        "GET",
        f"/api/voice/sessions/{s1['session_id']}",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
    )
    assert r_old.status_code == 200
    old_data = r_old.json()
    assert old_data["state"] == "settled"
    assert old_data["media_status"] == "expired"
    assert old_data["settlement_status"] == "released"

    bud_row = app.state.conn.execute(
        "SELECT settlement_status, settled_uusd FROM integrated_budget_ledger "
        "WHERE attempt_id = ?;",
        (s1["attempt_id"],),
    ).fetchone()
    assert bud_row["settlement_status"] == "RELEASED"
    assert bud_row["settled_uusd"] == 0


def test_relay_disconnect_settles_bound_session_allowing_subsequent_call() -> None:
    twilio_token = "tdd-disconnect-twilio-token"
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=twilio_token,
        offline_only=True,
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    r1 = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "pf525-01"},
        extra_headers={"Idempotency-Key": "op-disc-1"},
    )
    assert r1.status_code == 201
    s1 = r1.json()
    sdk_identity = s1["grant"]["identity"]

    twiml_url = "http://testserver/integrated/twiml"
    twiml_params = {"CallSid": "CA_DISC_001", "From": f"client:{sdk_identity}"}
    twiml_sig = compute_twilio_signature(twilio_token, twiml_url, twiml_params)
    assert (
        client.post(
            "/integrated/twiml",
            data=twiml_params,
            headers={"X-Twilio-Signature": twiml_sig},
        ).status_code
        == 200
    )

    # Connect relay WS, then disconnect cleanly (simulating normal Twilio hang-up)
    with client.websocket_connect("/integrated/relay") as relay_ws:
        relay_ws.send_text(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": "CA_DISC_001",
                    "customParameters": {
                        "attempt_id": s1["attempt_id"],
                        "session_id": s1["session_id"],
                        "job_id": s1["job_id"],
                        "call_sid": "CA_DISC_001",
                    },
                }
            )
        )
        relay_ws.send_text(json.dumps({"type": "interrupt"}))
        assert relay_ws.receive_json() == {"type": "clear"}

    # After relay disconnect, session MUST be settled and a fresh call MUST succeed (201)
    r_chk = _signed_request(
        client,
        "GET",
        f"/api/voice/sessions/{s1['session_id']}",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
    )
    assert r_chk.status_code == 200
    assert r_chk.json()["state"] == "settled"
    assert r_chk.json()["media_status"] == "ended"
    assert r_chk.json()["settlement_status"] == "settled"

    r2 = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={"site_id": "site-1", "asset_id": "pf525-01"},
        extra_headers={"Idempotency-Key": "op-disc-2"},
    )
    assert r2.status_code == 201
    assert r2.json()["attempt_id"] != s1["attempt_id"]
