"""Vertical-slice TDD tests for One-Touch Service Manager Backend Slices 2, 3a, 3b, 3c.

Strictly $0 offline-only (MIRA_OFFLINE_ONLY=1, zero external network egress):
  - Slice 2: Handshake-gated MIRA greeting (TwiML + post-sheet_ack greeting in both connect orders)
  - Slice 3a: Live transcript frames + persistent verified OEM citations
  - Slice 3b: Deterministic $0 voice commands (end_call, set_audio_route, email_manual)
  - Slice 3c: Uploaded nameplate photo -> active ConversationRelay turn context
"""

from __future__ import annotations

import json
import uuid
import xml.etree.ElementTree as ET
from typing import Any, Optional

from fastapi.testclient import TestClient

from mira_voice.app import create_app
from mira_voice.integrated.auth import compute_device_request_signature
from mira_voice.openai_adapter import OfflineOpenAIDouble
from mira_voice.ws_gateway import compute_twilio_signature

TEST_HMAC_SECRET = b"tdd-voice-slices-hmac-secret-32b"
TEST_TWILIO_TOKEN = "tdd-voice-slices-twilio-token"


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


def _admit_and_bind(
    client: TestClient,
    *,
    device_secret_hex: str,
    call_sid: str,
    op_key: str,
    tenant_id: str = "t1",
    user_id: str = "u1",
    device_id: str = "dev1",
    site_id: str = "site-1",
    asset_id: str = "pf525-01",
) -> tuple[dict[str, Any], str]:
    r_sess = _signed_request(
        client,
        "POST",
        "/api/voice/sessions",
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        device_secret_hex=device_secret_hex,
        json_body={"site_id": site_id, "asset_id": asset_id},
        extra_headers={"Idempotency-Key": op_key},
    )
    assert r_sess.status_code == 201
    sess = r_sess.json()
    twiml_url = "http://testserver/integrated/twiml"
    twiml_params = {"CallSid": call_sid, "From": f"client:{sess['grant']['identity']}"}
    twiml_sig = compute_twilio_signature(TEST_TWILIO_TOKEN, twiml_url, twiml_params)
    r_twiml = client.post(
        "/integrated/twiml",
        data=twiml_params,
        headers={"X-Twilio-Signature": twiml_sig},
    )
    assert r_twiml.status_code == 200
    return sess, r_twiml.text


def _sheet_ack_frame(
    sess: dict[str, Any],
    snap: dict[str, Any],
    *,
    tenant_id: str = "t1",
    renewal_seq: int = 1,
    readiness_generation: int = 1,
) -> dict[str, Any]:
    return {
        "type": "sheet_ack",
        "session_id": sess["session_id"],
        "attempt_id": sess["attempt_id"],
        "job_id": sess["job_id"],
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
        "effective_hold": "NONE",
        "correction_fence_version": snap["correction_fence_version"],
        "unresolved_correction_fence": False,
        "lease_epoch": snap["lease_epoch"],
        "lease_state": "none",
        "asset_epoch": snap["asset_epoch"],
        "fact_epoch": snap["fact_epoch"],
    }


def _relay_setup_frame(sess: dict[str, Any], call_sid: str) -> dict[str, Any]:
    return {
        "type": "setup",
        "callSid": call_sid,
        "customParameters": {
            "attempt_id": sess["attempt_id"],
            "session_id": sess["session_id"],
            "job_id": sess["job_id"],
            "call_sid": call_sid,
        },
    }


# ----------------------------------------------------------------------
# Slice 2: Handshake-Gated MIRA Greeting
# ----------------------------------------------------------------------


def test_slice_2_twiml_omits_welcome_greeting_and_sets_conversation_relay_attrs() -> None:
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        offline_only=True,
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    sess, twiml_xml = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL2_TWIML", op_key="op-sl2-twiml"
    )
    root = ET.fromstring(twiml_xml)
    relay = root.find("./Connect/ConversationRelay")
    assert relay is not None
    assert relay.attrib["url"].endswith("/integrated/relay")
    assert "welcomeGreeting" not in relay.attrib
    assert relay.attrib.get("interruptible") == "any"
    assert relay.attrib.get("dtmfDetection") == "true"
    assert relay.attrib.get("transcriptionProvider")
    assert relay.attrib.get("ttsProvider")
    assert relay.attrib.get("voice")

    params = {p.attrib["name"]: p.attrib["value"] for p in relay.findall("./Parameter")}
    assert params["attempt_id"] == sess["attempt_id"]
    assert params["session_id"] == sess["session_id"]
    assert params["job_id"] == sess["job_id"]
    assert params["call_sid"] == "CA_SL2_TWIML"


def test_slice_2_greeting_fires_once_relay_first_then_sheet_ack() -> None:
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        offline_only=True,
        llm_provider=OfflineOpenAIDouble(),
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)
    sess, _ = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL2_RF", op_key="op-sl2-rf"
    )

    with (
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = field_ws.receive_json()
        assert init_snap["type"] == "snapshot"

        # Relay connects BEFORE sheet_ack -> NO greeting yet
        relay_ws.send_text(json.dumps(_relay_setup_frame(sess, "CA_SL2_RF")))
        # Verify no greeting was emitted before sheet_ack by sending a DTMF sentinel
        relay_ws.send_text(json.dumps({"type": "dtmf", "digit": "0"}))
        assert relay_ws.receive_json() == {"type": "clear"}
        dtmf_reply = relay_ws.receive_json()
        assert "human escalation" in dtmf_reply["token"].lower()

        # Now send valid sheet_ack -> triggers post-handshake greeting ONCE!
        field_ws.send_text(json.dumps(_sheet_ack_frame(sess, init_snap, renewal_seq=1)))
        ack_resp = field_ws.receive_json()
        assert ack_resp["type"] == "sheet_ack_granted"

        greeting_ready = field_ws.receive_json()
        assert greeting_ready["type"] == "greeting_ready"
        assert greeting_ready["session_id"] == sess["session_id"]
        assert greeting_ready["job_id"] == sess["job_id"]
        assert greeting_ready["text"]
        assert greeting_ready["ts"]

        greeting_tx = field_ws.receive_json()
        assert greeting_tx["type"] == "transcript"
        assert greeting_tx["turn_id"] == f"greeting-{sess['session_id']}"
        assert greeting_tx["session_id"] == sess["session_id"]
        assert greeting_tx["job_id"] == sess["job_id"]
        assert greeting_tx["speaker"] == "mira"
        assert greeting_tx["text"] == greeting_ready["text"]
        assert greeting_tx["final"] is True
        assert greeting_tx["citations"] == []

        relay_greeting = relay_ws.receive_json()
        assert relay_greeting["type"] == "text"
        assert relay_greeting["token"] == greeting_ready["text"]
        assert relay_greeting["last"] is True
        assert relay_greeting["interruptible"] is True

        # Renewal sheet_ack MUST NOT re-send greeting
        field_ws.send_text(json.dumps(_sheet_ack_frame(sess, init_snap, renewal_seq=2)))
        ack_resp2 = field_ws.receive_json()
        assert ack_resp2["type"] == "sheet_ack_granted"

        # Sentinel proves zero duplicate greeting frames on either WS
        field_ws.send_text(json.dumps({"type": "ping"}))
        assert field_ws.receive_json()["type"] == "pong"
        relay_ws.send_text(json.dumps({"type": "interrupt"}))
        assert relay_ws.receive_json() == {"type": "clear"}


def test_slice_2_greeting_fires_once_field_first_then_relay_setup() -> None:
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        offline_only=True,
        llm_provider=OfflineOpenAIDouble(),
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)
    sess, _ = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL2_FF", op_key="op-sl2-ff"
    )

    with (
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = field_ws.receive_json()
        assert init_snap["type"] == "snapshot"

        # Field acks BEFORE relay connects -> no greeting yet
        field_ws.send_text(json.dumps(_sheet_ack_frame(sess, init_snap, renewal_seq=1)))
        assert field_ws.receive_json()["type"] == "sheet_ack_granted"

        # Relay connects and sends setup -> greeting fires immediately!
        relay_ws.send_text(json.dumps(_relay_setup_frame(sess, "CA_SL2_FF")))

        relay_greeting = relay_ws.receive_json()
        assert relay_greeting["type"] == "text"
        assert relay_greeting["last"] is True
        assert relay_greeting["interruptible"] is True

        greeting_ready = field_ws.receive_json()
        assert greeting_ready["type"] == "greeting_ready"
        assert greeting_ready["text"] == relay_greeting["token"]

        greeting_tx = field_ws.receive_json()
        assert greeting_tx["type"] == "transcript"
        assert greeting_tx["turn_id"] == f"greeting-{sess['session_id']}"
        assert greeting_tx["speaker"] == "mira"
        assert greeting_tx["text"] == relay_greeting["token"]


# ----------------------------------------------------------------------
# Slice 3a: Live Transcript + Persistent Verified OEM Citations
# ----------------------------------------------------------------------

REQUIRED_CITATION_KEYS = frozenset(
    {
        "id",
        "model",
        "edition",
        "documentHash",
        "pageLabel",
        "title",
        "available",
        "excerpt",
        "safetyNotes",
        "faultCode",
        "officialPublicUrl",
        "assetEpoch",
        "effectiveFactEpoch",
    }
)


def test_slice_3a_ledger_citations_persist_across_snapshot_and_attachment() -> None:
    app = create_app(":memory:", hmac_secret=TEST_HMAC_SECRET, integrated_voice_enabled=True)
    ledger = app.state.integrated.ledger
    snap0 = ledger.create_job(tenant_id="t1", owner_user_id="u1", site_id="s1", asset_id="pf525")
    job_id = snap0["job"]
    sample_cit = {
        "id": "rockwell-pf525-f004",
        "model": "Rockwell Automation Allen-Bradley PowerFlex 525",
        "edition": "520-UM001 Rev M",
        "documentHash": "0123456789abcdef",
        "pageLabel": "p. 142",
        "title": "Allen-Bradley PowerFlex 525 F004 — 520-UM001",
        "available": True,
        "excerpt": "F004 UnderVoltage",
        "safetyNotes": "Verify zero voltage.",
        "faultCode": "F004",
        "officialPublicUrl": "https://literature.rockwellautomation.com/example.pdf#page=142",
        "assetEpoch": 1,
        "effectiveFactEpoch": 1,
    }
    ledger.upsert_job_citations(tenant_id="t1", job_id=job_id, citations=[sample_cit])
    snap1 = ledger.get_snapshot(tenant_id="t1", job_id=job_id)
    assert len(snap1["citations"]) == 1
    assert snap1["citations"][0] == sample_cit


def test_slice_3a_live_transcript_and_persistent_verified_oem_citations() -> None:
    import base64

    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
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
    sess, _ = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL3A_01", op_key="op-sl3a-01"
    )
    job_id = sess["job_id"]

    with (
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = field_ws.receive_json()
        field_ws.send_text(json.dumps(_sheet_ack_frame(sess, init_snap, renewal_seq=1)))
        assert field_ws.receive_json()["type"] == "sheet_ack_granted"

        relay_ws.send_text(json.dumps(_relay_setup_frame(sess, "CA_SL3A_01")))
        assert relay_ws.receive_json()["type"] == "text"
        assert field_ws.receive_json()["type"] == "greeting_ready"
        assert field_ws.receive_json()["type"] == "transcript"

        # Technician speaks a fault utterance matching verified OEM fixture
        relay_ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "voicePrompt": "PowerFlex 525 fault F004 undervoltage",
                    "last": True,
                }
            )
        )
        relay_reply = relay_ws.receive_json()
        assert relay_reply["type"] == "text"

        # Field WS receives technician transcript, snapshot with citation, and MIRA transcript
        frames = [field_ws.receive_json(), field_ws.receive_json(), field_ws.receive_json()]
        by_type = {
            "tech_tx": [
                f
                for f in frames
                if f.get("type") == "transcript" and f.get("speaker") == "technician"
            ],
            "mira_tx": [
                f for f in frames if f.get("type") == "transcript" and f.get("speaker") == "mira"
            ],
            "snap": [f for f in frames if f.get("type") == "snapshot"],
        }
        assert len(by_type["tech_tx"]) == 1
        assert len(by_type["mira_tx"]) == 1
        assert len(by_type["snap"]) == 1

        tech_tx = by_type["tech_tx"][0]
        assert tech_tx["session_id"] == sess["session_id"]
        assert tech_tx["job_id"] == job_id
        assert tech_tx["text"] == "PowerFlex 525 fault F004 undervoltage"
        assert tech_tx["final"] is True
        assert tech_tx["citations"] == []
        assert tech_tx["turn_id"]
        assert tech_tx["ts"]

        mira_tx = by_type["mira_tx"][0]
        assert mira_tx["session_id"] == sess["session_id"]
        assert mira_tx["job_id"] == job_id
        assert mira_tx["text"] == relay_reply["token"]
        assert mira_tx["final"] is True
        assert len(mira_tx["citations"]) >= 1
        cit = next(c for c in mira_tx["citations"] if c["id"] == "rockwell-pf525-f004")
        assert REQUIRED_CITATION_KEYS.issubset(cit.keys())

        # 1. Survives request_snapshot
        field_ws.send_text(json.dumps({"type": "request_snapshot"}))
        req_snap = field_ws.receive_json()
        assert req_snap["type"] == "snapshot"
        persisted_cit = next(c for c in req_snap["citations"] if c["id"] == "rockwell-pf525-f004")
        assert REQUIRED_CITATION_KEYS.issubset(persisted_cit.keys())
        assert persisted_cit["edition"] == cit["edition"]
        assert persisted_cit["pageLabel"] == cit["pageLabel"]

        # 2. Survives add_attachment
        clean_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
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
        att_snap = field_ws.receive_json()
        assert att_snap["type"] == "snapshot"
        assert any(c["id"] == "rockwell-pf525-f004" for c in att_snap["citations"])

        # 3. Survives mid-call /integrated/field WS reconnect while relay stays up
        r_ticket = _signed_request(
            client,
            "POST",
            f"/api/voice/sessions/{sess['session_id']}/ticket",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
        )
        assert r_ticket.status_code == 200
        with client.websocket_connect("/integrated/field") as ws2:
            ws2.send_text(json.dumps({"type": "auth", "ticket": r_ticket.json()["ws_ticket"]}))
            reconn_snap = ws2.receive_json()
            assert reconn_snap["type"] == "snapshot"
            reconn_cit = next(
                c for c in reconn_snap["citations"] if c["id"] == "rockwell-pf525-f004"
            )
            assert REQUIRED_CITATION_KEYS.issubset(reconn_cit.keys())

    # 4. Survives HTTP GET /api/voice/jobs/{job_id} after call ends
    r_job = _signed_request(
        client,
        "GET",
        f"/api/voice/jobs/{job_id}",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
    )
    assert r_job.status_code == 200
    assert any(c["id"] == "rockwell-pf525-f004" for c in r_job.json()["citations"])


# ----------------------------------------------------------------------
# Slice 3b: Deterministic Voice Commands ($0 offline-capable)
# ----------------------------------------------------------------------


def test_slice_3b_parse_voice_command_deterministic_unit() -> None:
    from mira_voice.integrated.voice_commands import parse_voice_command

    for phrase in ("end the call", "Hang up", "please disconnect the call"):
        cmd = parse_voice_command(phrase)
        assert cmd is not None and cmd.command == "end_call"

    for phrase in ("switch to speaker", "put me on speaker", "speakerphone"):
        cmd = parse_voice_command(phrase)
        assert cmd is not None and cmd.command == "set_audio_route" and cmd.route == "speaker"

    cmd_ear = parse_voice_command("switch to earpiece")
    assert (
        cmd_ear is not None
        and cmd_ear.command == "set_audio_route"
        and cmd_ear.route == "earpiece"
    )

    cmd_bt = parse_voice_command("switch to bluetooth")
    assert (
        cmd_bt is not None
        and cmd_bt.command == "set_audio_route"
        and cmd_bt.route == "bluetooth"
    )

    for phrase in ("email me the manual", "send me the manual"):
        cmd = parse_voice_command(phrase)
        assert cmd is not None and cmd.command == "email_manual"

    for non_cmd in (
        "PowerFlex 525 fault F004",
        "check the disconnect switch at the end of line 2",
        "the motor speaker hums softly",
    ):
        assert parse_voice_command(non_cmd) is None


def test_slice_3b_end_call_works_pre_ack_and_during_hold_without_llm() -> None:
    import pytest

    from mira_voice.interfaces import LLMRequest, LLMResponse

    class FailIfCalledLLM:
        def complete_turn(self, request: LLMRequest) -> LLMResponse:
            raise AssertionError("LLM must not be invoked for deterministic voice commands")

    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        offline_only=True,
        llm_provider=FailIfCalledLLM(),
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)

    # Case A: pre-ack end_call
    sess1, _ = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL3B_PRE", op_key="op-sl3b-pre"
    )
    with (
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess1["ws_ticket"]}))
        assert field_ws.receive_json()["type"] == "snapshot"

        relay_ws.send_text(json.dumps(_relay_setup_frame(sess1, "CA_SL3B_PRE")))
        relay_ws.send_text(
            json.dumps({"type": "prompt", "voicePrompt": "end the call", "last": True})
        )

        closing = relay_ws.receive_json()
        assert closing["type"] == "text"
        assert closing["interruptible"] is False
        end_frame = relay_ws.receive_json()
        assert end_frame == {"type": "end"}
        with pytest.raises(Exception):
            relay_ws.receive_text()

        frames = [field_ws.receive_json(), field_ws.receive_json(), field_ws.receive_json()]
        vc = next(f for f in frames if f.get("type") == "voice_command")
        assert vc["command"] == "end_call"
        assert vc["status"] == "executed"
        assert vc["session_id"] == sess1["session_id"]
        assert vc["job_id"] == sess1["job_id"]
        assert any(
            f.get("type") == "transcript" and f.get("speaker") == "technician" for f in frames
        )
        assert any(f.get("type") == "transcript" and f.get("speaker") == "mira" for f in frames)

    # Case B: end_call during active HAZARD_TERMINAL hold
    sess2, _ = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL3B_HOLD", op_key="op-sl3b-hold"
    )
    r_hold = _signed_request(
        client,
        "POST",
        f"/api/voice/jobs/{sess2['job_id']}/escalate-hold",
        tenant_id="t1",
        user_id="u1",
        device_id="dev1",
        device_secret_hex=dev_sec,
        json_body={
            "escalation_seq": 1,
            "hold_tier": "HAZARD_TERMINAL",
            "reported_site_id": "site-1",
            "reported_asset_id": "pf525-01",
            "reported_asset_epoch": 1,
            "reason": "test_hold",
        },
    )
    assert r_hold.status_code == 200

    with client.websocket_connect("/integrated/relay") as relay_ws:
        relay_ws.send_text(json.dumps(_relay_setup_frame(sess2, "CA_SL3B_HOLD")))
        relay_ws.send_text(json.dumps({"type": "prompt", "voicePrompt": "hang up", "last": True}))
        closing = relay_ws.receive_json()
        assert closing["type"] == "text"
        assert closing["interruptible"] is False
        assert relay_ws.receive_json() == {"type": "end"}
        with pytest.raises(Exception):
            relay_ws.receive_text()


def test_slice_3b_set_audio_route_and_email_manual_offline_and_no_citation() -> None:
    from mira_voice.interfaces import LLMRequest, LLMResponse

    class CountingLLM:
        def __init__(self) -> None:
            self.calls = 0

        def complete_turn(self, request: LLMRequest) -> LLMResponse:
            self.calls += 1
            return LLMResponse(verdict="ok", reply_text="Generic reply.")

    llm = CountingLLM()
    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        offline_only=True,
        llm_provider=llm,
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)
    sess, _ = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL3B_CMD", op_key="op-sl3b-cmd"
    )
    job_id = sess["job_id"]

    with (
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = field_ws.receive_json()
        field_ws.send_text(json.dumps(_sheet_ack_frame(sess, init_snap, renewal_seq=1)))
        assert field_ws.receive_json()["type"] == "sheet_ack_granted"

        relay_ws.send_text(json.dumps(_relay_setup_frame(sess, "CA_SL3B_CMD")))
        assert relay_ws.receive_json()["type"] == "text"
        assert field_ws.receive_json()["type"] == "greeting_ready"
        assert field_ws.receive_json()["type"] == "transcript"

        # 1. set_audio_route -> speaker / bluetooth / earpiece
        for phrase, expected_route in (
            ("switch to speaker", "speaker"),
            ("switch to bluetooth", "bluetooth"),
            ("switch to earpiece", "earpiece"),
        ):
            relay_ws.send_text(json.dumps({"type": "prompt", "voicePrompt": phrase, "last": True}))
            spoken = relay_ws.receive_json()
            assert spoken["type"] == "text"
            assert expected_route in spoken["token"].lower()

            frames = [field_ws.receive_json(), field_ws.receive_json(), field_ws.receive_json()]
            vc = next(f for f in frames if f.get("type") == "voice_command")
            assert vc["command"] == "set_audio_route"
            assert vc["route"] == expected_route
            assert vc["status"] == "executed"
            assert vc["session_id"] == sess["session_id"]
            assert vc["job_id"] == job_id

        # 2. email_manual when NO verified citation is attached -> status="no_citation"
        relay_ws.send_text(
            json.dumps({"type": "prompt", "voicePrompt": "email me the manual", "last": True})
        )
        no_cit_spoken = relay_ws.receive_json()
        assert no_cit_spoken["type"] == "text"
        assert "no verified" in no_cit_spoken["token"].lower()

        frames_nc = [field_ws.receive_json(), field_ws.receive_json(), field_ws.receive_json()]
        vc_nc = next(f for f in frames_nc if f.get("type") == "voice_command")
        assert vc_nc["command"] == "email_manual"
        assert vc_nc["status"] == "no_citation"
        assert vc_nc["citation"] is None

        # 3. email_manual after confirmed equipment resolves verified OEM citation -> queued_offline
        app.state.integrated.ledger.update_extracted_equipment(
            tenant_id="t1",
            job_id=job_id,
            vendor="Rockwell Automation",
            model="PowerFlex 525",
            fault_code="F004",
        )
        relay_ws.send_text(
            json.dumps({"type": "prompt", "voicePrompt": "send me the manual", "last": True})
        )
        sent_spoken = relay_ws.receive_json()
        assert sent_spoken["type"] == "text"
        assert "520-UM001" in sent_spoken["token"]
        assert "142" in sent_spoken["token"]

        frames_ok = [field_ws.receive_json(), field_ws.receive_json(), field_ws.receive_json()]
        vc_ok = next(f for f in frames_ok if f.get("type") == "voice_command")
        assert vc_ok["command"] == "email_manual"
        assert vc_ok["status"] == "queued_offline"
        assert vc_ok["citation"]["id"] == "rockwell-pf525-f004"
        assert vc_ok["message"]
        assert llm.calls == 0


# ----------------------------------------------------------------------
# Slice 3c: Uploaded Nameplate Photo -> Active ConversationRelay Turn Context
# ----------------------------------------------------------------------


def test_slice_3c_offline_nameplate_extractor_unit_and_online_gate(
    monkeypatch: Any,
) -> None:
    import pytest

    from mira_voice.integrated.nameplate import (
        OfflineNameplateExtractor,
        OpenAINameplateExtractor,
    )

    clean_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
    ext = OfflineNameplateExtractor()

    # CRITICAL: benign generic caption MUST return None (zero relay noise)
    assert ext.extract(
        raw_bytes=clean_jpeg, content_type="image/jpeg", caption="Normal nameplate photo"
    ) is None
    assert ext.extract(raw_bytes=clean_jpeg, content_type="image/jpeg", caption="") is None

    # PowerFlex 525 + F004
    pf = ext.extract(
        raw_bytes=clean_jpeg,
        content_type="image/jpeg",
        caption="PowerFlex 525 fault F004",
    )
    assert pf is not None
    assert pf.vendor == "Allen-Bradley"
    assert pf.model == "PowerFlex 525"
    assert pf.fault_code == "F004"

    # ABB ACS580 + 2310
    abb = ext.extract(
        raw_bytes=clean_jpeg,
        content_type="image/jpeg",
        caption="ABB ACS580 fault 2310",
    )
    assert abb is not None
    assert abb.vendor == "ABB"
    assert abb.model == "ACS580"
    assert abb.fault_code in ("2310", "F2310")

    # Online adapter strictly gated behind MIRA_OFFLINE_ONLY=0 + OPENAI_API_KEY
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "1")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    online_ext = OpenAINameplateExtractor()
    with pytest.raises(RuntimeError):
        online_ext.extract(
            raw_bytes=clean_jpeg,
            content_type="image/jpeg",
            caption="PowerFlex 525 fault F004",
        )


def test_slice_3c_nameplate_photo_proactive_speech_and_relay_turn_context() -> None:
    import base64

    from mira_voice.interfaces import LLMRequest, LLMResponse

    captured_prompts: list[str] = []

    class CapturingLLM:
        def complete_turn(self, request: LLMRequest) -> LLMResponse:
            captured_prompts.append(request.prompt_text)
            return LLMResponse(
                verdict="ok",
                reply_text="Verify AC line voltage and upstream disconnect per 520-UM001 page 142.",
            )

    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        offline_only=True,
        llm_provider=CapturingLLM(),
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)
    sess, _ = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL3C_01", op_key="op-sl3c-01"
    )
    job_id = sess["job_id"]
    clean_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"

    with (
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess["ws_ticket"]}))
        init_snap = field_ws.receive_json()
        field_ws.send_text(json.dumps(_sheet_ack_frame(sess, init_snap, renewal_seq=1)))
        assert field_ws.receive_json()["type"] == "sheet_ack_granted"

        relay_ws.send_text(json.dumps(_relay_setup_frame(sess, "CA_SL3C_01")))
        assert relay_ws.receive_json()["type"] == "text"
        assert field_ws.receive_json()["type"] == "greeting_ready"
        assert field_ws.receive_json()["type"] == "transcript"

        # Upload nameplate photo with equipment + fault code
        r_att = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{job_id}/attachments",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={
                "filename": "pf525_nameplate.jpg",
                "content_type": "image/jpeg",
                "data_base64": base64.b64encode(clean_jpeg).decode("ascii"),
                "caption": "PowerFlex 525 fault F004",
            },
        )
        assert r_att.status_code == 201
        att_body = r_att.json()
        assert att_body["extracted"]["model"] == "PowerFlex 525"
        assert att_body["extracted"]["fault_code"] == "F004"
        assert any(c["id"] == "rockwell-pf525-f004" for c in att_body["citations"])

        # Field WS receives: updated snapshot -> photo_analysis -> MIRA transcript
        ws_snap = field_ws.receive_json()
        assert ws_snap["type"] == "snapshot"
        assert ws_snap["confirmed_model"] == "PowerFlex 525"
        assert ws_snap["confirmed_code"] == "F004"
        assert any(c["id"] == "rockwell-pf525-f004" for c in ws_snap["citations"])

        ws_pa = field_ws.receive_json()
        assert ws_pa["type"] == "photo_analysis"
        assert ws_pa["job_id"] == job_id
        assert ws_pa["attachment_id"] == att_body["attachment_id"]
        assert ws_pa["model"] == "PowerFlex 525"
        assert ws_pa["fault_code"] == "F004"
        assert ws_pa["spoken"] is True
        assert any(c["id"] == "rockwell-pf525-f004" for c in ws_pa["citations"])
        assert ws_pa["ts"]

        ws_mira_tx = field_ws.receive_json()
        assert ws_mira_tx["type"] == "transcript"
        assert ws_mira_tx["speaker"] == "mira"
        assert any(c["id"] == "rockwell-pf525-f004" for c in ws_mira_tx["citations"])

        # Relay WS proactively speaks the fault code + OEM summary (interruptible=True)
        proactive_frame = relay_ws.receive_json()
        assert proactive_frame["type"] == "text"
        assert proactive_frame["interruptible"] is True
        assert proactive_frame["last"] is True
        assert (
            "F004" in proactive_frame["token"]
            or "F zero zero four" in proactive_frame["token"]
        )
        assert "520-UM001" in proactive_frame["token"]
        assert "UnderVoltage" in proactive_frame["token"]
        assert proactive_frame["token"] == ws_mira_tx["text"]

        # Subsequent voice turn without repeating model/fault includes active_photo_context!
        relay_ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "voicePrompt": "What should I check first?",
                    "last": True,
                }
            )
        )
        follow_up = relay_ws.receive_json()
        assert follow_up["type"] == "text"
        assert len(captured_prompts) == 1
        assert "PowerFlex 525" in captured_prompts[0]
        assert "F004" in captured_prompts[0]
        assert "520-UM001" in captured_prompts[0]


def test_slice_3c_nameplate_without_fault_or_pre_ack_does_not_proactively_speak() -> None:
    import base64

    from mira_voice.interfaces import LLMRequest, LLMResponse

    captured_prompts: list[str] = []

    class CapturingLLM:
        def complete_turn(self, request: LLMRequest) -> LLMResponse:
            captured_prompts.append(request.prompt_text)
            return LLMResponse(verdict="ok", reply_text="Checking PowerFlex 525 general steps.")

    app = create_app(
        ":memory:",
        hmac_secret=TEST_HMAC_SECRET,
        twilio_auth_token=TEST_TWILIO_TOKEN,
        offline_only=True,
        llm_provider=CapturingLLM(),
        integrated_voice_enabled=True,
    )
    dev_sec = app.state.integrated.devices.enroll_device(
        tenant_id="t1", user_id="u1", device_id="dev1"
    )
    client = TestClient(app)
    clean_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"

    # Case A: Synced call, equipment-only nameplate (no fault) -> spoken=False, 0 relay frames
    sess1, _ = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL3C_NOFC", op_key="op-sl3c-nofc"
    )
    with (
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess1["ws_ticket"]}))
        init_snap = field_ws.receive_json()
        field_ws.send_text(json.dumps(_sheet_ack_frame(sess1, init_snap, renewal_seq=1)))
        assert field_ws.receive_json()["type"] == "sheet_ack_granted"
        relay_ws.send_text(json.dumps(_relay_setup_frame(sess1, "CA_SL3C_NOFC")))
        assert relay_ws.receive_json()["type"] == "text"
        assert field_ws.receive_json()["type"] == "greeting_ready"
        assert field_ws.receive_json()["type"] == "transcript"

        r_att = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{sess1['job_id']}/attachments",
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
        assert r_att.status_code == 201
        assert field_ws.receive_json()["type"] == "snapshot"
        ws_pa = field_ws.receive_json()
        assert ws_pa["type"] == "photo_analysis"
        assert ws_pa["spoken"] is False

        # Sentinel proves ZERO unsolicited frames on relay
        relay_ws.send_text(json.dumps({"type": "dtmf", "digit": "0"}))
        assert relay_ws.receive_json() == {"type": "clear"}
        dtmf_text = relay_ws.receive_json()
        assert "human escalation" in dtmf_text["token"].lower()

        # Context IS stored for subsequent turn
        relay_ws.send_text(
            json.dumps({"type": "prompt", "voicePrompt": "Where do I start?", "last": True})
        )
        assert relay_ws.receive_json()["type"] == "text"
        assert "PowerFlex 525" in captured_prompts[-1]

    # Case B: Pre-ack call with fault code -> spoken=False, ZERO frames on relay
    sess2, _ = _admit_and_bind(
        client, device_secret_hex=dev_sec, call_sid="CA_SL3C_PRE", op_key="op-sl3c-pre"
    )
    with (
        client.websocket_connect("/integrated/field") as field_ws,
        client.websocket_connect("/integrated/relay") as relay_ws,
    ):
        field_ws.send_text(json.dumps({"type": "auth", "ticket": sess2["ws_ticket"]}))
        assert field_ws.receive_json()["type"] == "snapshot"
        relay_ws.send_text(json.dumps(_relay_setup_frame(sess2, "CA_SL3C_PRE")))

        r_att2 = _signed_request(
            client,
            "POST",
            f"/api/voice/jobs/{sess2['job_id']}/attachments",
            tenant_id="t1",
            user_id="u1",
            device_id="dev1",
            device_secret_hex=dev_sec,
            json_body={
                "filename": "pf525_f004.jpg",
                "content_type": "image/jpeg",
                "data_base64": base64.b64encode(clean_jpeg).decode("ascii"),
                "caption": "PowerFlex 525 fault F004",
            },
        )
        assert r_att2.status_code == 201
        assert field_ws.receive_json()["type"] == "snapshot"
        ws_pa2 = field_ws.receive_json()
        assert ws_pa2["type"] == "photo_analysis"
        assert ws_pa2["spoken"] is False

        relay_ws.send_text(json.dumps({"type": "dtmf", "digit": "0"}))
        assert relay_ws.receive_json() == {"type": "clear"}
        assert "human escalation" in relay_ws.receive_json()["token"].lower()



