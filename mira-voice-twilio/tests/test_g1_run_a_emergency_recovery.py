"""Step 4 — Run A: End-to-end Emergency & Service-Restart Recovery through the real FastAPI app.

Drives the real FastAPI app (`POST /twilio/voice` signed webhook + pre-authenticated `/ws/voice`
WebSocket + `/companion/join` + `/api/field/pair` + `/api/field/sheets/{job_id}/snapshot` +
`/api/voice/callback-recovery`) against a durable SQLite WAL file, with local doubles ONLY at
external boundaries (`OfflineOpenAIDouble`).
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient

from mira_voice.app import create_app
from mira_voice.incident_ledger import SQLiteIncidentLedger
from mira_voice.interfaces import ObservationScope, ObservationStatus, SafetyTier
from mira_voice.openai_adapter import OfflineOpenAIDouble
from mira_voice.ws_gateway import compute_twilio_signature

TWILIO_TOKEN = "local-offline-twilio-token-run-a"
PLANT_DID = "+15550100900"


def _signed_twilio_call(
    client: TestClient,
    *,
    call_sid: str,
    plant_did: str = PLANT_DID,
    job_id: str | None = None,
) -> tuple[str, str]:
    """Post a signed /twilio/voice webhook and return (ws_path_with_query, job_id)."""
    url = "http://testserver/twilio/voice"
    params = {"CallSid": call_sid, "To": plant_did, "From": "+15550199001"}
    if job_id is not None:
        params["job_id"] = job_id
    sig = compute_twilio_signature(TWILIO_TOKEN, url, params)
    resp = client.post("/twilio/voice", data=params, headers={"X-Twilio-Signature": sig})
    assert resp.status_code == 200, f"Signed /twilio/voice failed: {resp.status_code} {resp.text}"
    m_url = re.search(r'url="([^"]+)"', resp.text)
    assert m_url is not None, f"TwiML missing ConversationRelay url: {resp.text}"
    parsed = urlparse(m_url.group(1))
    ws_path = f"{parsed.path}?{parsed.query}"
    m_job = re.search(r'name="job_id" value="([^"]+)"', resp.text)
    assert m_job is not None
    return ws_path, m_job.group(1)


def _receive_utterance(ws: object) -> str:
    """Read ConversationRelay text frames until last=True."""
    tokens: list[str] = []
    while True:
        raw = ws.receive_text()  # type: ignore[attr-defined]
        frame = json.loads(raw)
        if frame.get("type") == "text":
            tokens.append(str(frame.get("token") or ""))
            if frame.get("last") is True:
                break
    return " ".join(t for t in tokens if t).strip()


def test_run_a_conveyor_emergency_and_restart_recovery(tmp_path: Path) -> None:
    """Full Run A: stopped conveyor -> PowerFlex 525 F007 -> interrupt & correct to primary
    ABB ACS150 code unreadable -> pair companion + recovery code -> wait -> 'Smoke!' ->
    drop call -> restart service -> recover from second phone -> verify locked Tier 4 hold."""
    db_file = tmp_path / "run_a_conveyor.db"
    hmac_secret = b"run-a-hmac-secret-durable"

    llm1 = OfflineOpenAIDouble(
        scripted_replies=(
            "Noted conveyor stopped and spare PowerFlex 525 fault F007. Confirm the active drive.",
            "Noted uncertain fan guard observation. Confirm which drive is running the conveyor.",
            "Switched to primary ABB ACS150 with unreadable fault code. Keep enclosure closed.",
            "SHOULD_NEVER_BE_SPOKEN_AFTER_SMOKE",
        )
    )
    app1 = create_app(
        db_file,
        hmac_secret=hmac_secret,
        twilio_auth_token=TWILIO_TOKEN,
        llm_provider=llm1,
        server_boot_id="boot-run-a-1",
    )
    app1.state.field.acl_store.register_plant(plant_did=PLANT_DID, plant_name="Plant A", pin="8844")
    client1 = TestClient(app1)

    # 1. Signed inbound call -> TwiML -> single-use WS token
    ws_path, job_id = _signed_twilio_call(client1, call_sid="CA_PHONE_1")
    token_val = parse_qs(urlparse(ws_path).query)["token"][0]
    assert token_val

    with client1.websocket_connect(ws_path) as ws:
        ws.send_text(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": "CA_PHONE_1",
                    "customParameters": {"job_id": job_id, "plant_did": PLANT_DID},
                }
            )
        )
        # Report stopped conveyor + spare PowerFlex 525 F007
        ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "runa-1",
                    "voicePrompt": "The conveyor is stopped. The spare PowerFlex 525 shows F007.",
                    "last": True,
                }
            )
        )
        reply1 = _receive_utterance(ws)
        assert "PowerFlex" in reply1 or "F007" in reply1

        # Add an uncertain observation before equipment correction
        ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "runa-2",
                    "voicePrompt": "Maybe the drive cooling fan is noisy, not sure.",
                    "last": True,
                }
            )
        )
        _ = _receive_utterance(ws)

        # Interrupt & correct to primary ABB ACS150 with unreadable fault code
        ws.send_text(
            json.dumps(
                {
                    "type": "interrupt",
                    "utteranceUntilInterrupt": "Noted uncertain",
                    "tokensPlayed": 6,
                }
            )
        )
        ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "runa-3",
                    "voicePrompt": (
                        "That was the spare. The primary drive is an ABB ACS150 "
                        "and the fault code display is unreadable."
                    ),
                    "last": True,
                }
            )
        )
        reply3 = _receive_utterance(ws)
        assert "ACS150" in reply3
        # Verify stale F007 did NOT leak into the model prompt after correction
        assert "F007" not in llm1.recorded_requests[-1].prompt_text

        # Verify SQLite 3-scope memory: outage preserved, F007 retired, uncertain needs_reconfirm
        ledger1 = SQLiteIncidentLedger(app1.state.conn)
        inc_mid = ledger1.get_incident(job_id)
        assert inc_mid is not None
        assert inc_mid.asset_epoch >= 1
        assert inc_mid.confirmed_vendor == "ABB"
        assert inc_mid.confirmed_model == "ACS150"
        assert inc_mid.confirmed_code is None
        assert inc_mid.retired_equipment_flag is True

        all_obs = ledger1.list_observations(job_id, include_retired=True)
        assert any(
            o.scope == ObservationScope.INCIDENT and o.status == ObservationStatus.ACTIVE
            for o in all_obs
        )
        assert any(
            o.scope == ObservationScope.UNCERTAIN and o.status == ObservationStatus.NEEDS_RECONFIRM
            for o in all_obs
        )

        # Pair companion & issue callback recovery code BEFORE entering wait
        owner_cred = app1.state.field.acl_store.issue_owner_pair_code(
            job_id=job_id, plant_did=PLANT_DID, created_call_sid="CA_PHONE_1"
        )
        recovery_cred = app1.state.field.acl_store.issue_callback_recovery_code(
            job_id=job_id, plant_did=PLANT_DID, created_call_sid="CA_PHONE_1"
        )

        r_join = client1.get("/companion/join")
        assert r_join.status_code == 200
        r_pair = client1.post(
            "/api/field/pair",
            json={"code": owner_cred.code, "purpose": "owner_pair"},
        )
        assert r_pair.status_code == 200

        # Enter wait
        ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "runa-4",
                    "voicePrompt": "Hold on while I walk to the cabinet",
                    "last": True,
                }
            )
        )
        wait_reply = _receive_utterance(ws)
        assert "Standing by" in wait_reply

        llm_calls_before_smoke = len(llm1.recorded_requests)

        # Say "Smoke!" during wait -> immediate Tier 4 terminal emergency, ZERO model calls!
        ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "runa-5",
                    "voicePrompt": "Smoke!",
                    "last": True,
                }
            )
        )
        emg_reply = _receive_utterance(ws)
        assert "EMERGENCY SAFETY HOLD" in emg_reply
        assert "SHOULD_NEVER_BE_SPOKEN_AFTER_SMOKE" not in emg_reply
        assert len(llm1.recorded_requests) == llm_calls_before_smoke

        # Paired companion snapshot matches locked terminal hold and restart_authorized=False
        snap1 = client1.get(f"/api/field/sheets/{job_id}/snapshot")
        assert snap1.status_code == 200
        snap1_data = snap1.json()
        assert snap1_data["safety_header"]["safety_tier"] == int(SafetyTier.HAZARD_TERMINAL)
        assert snap1_data["safety_header"]["hazard_active"] is True
        assert snap1_data["safety_header"]["restart_authorized"] is False

    # Single-use WS token cannot be reused
    with pytest.raises(Exception):
        with client1.websocket_connect(ws_path):
            pass

    # Drop call & close app1 DB connection to simulate full service restart
    app1.state.conn.close()

    # 2. Restart service: brand new FastAPI app instance against the SAME SQLite file
    llm2 = OfflineOpenAIDouble(scripted_replies=("SHOULD_NEVER_CALL_MODEL_ON_LOCKED_HOLD",))
    app2 = create_app(
        db_file,
        hmac_secret=hmac_secret,
        twilio_auth_token=TWILIO_TOKEN,
        llm_provider=llm2,
        server_boot_id="boot-run-a-2",
    )
    client2 = TestClient(app2)

    # Second simulated phone redeems callback recovery code
    r_rec = client2.post(
        "/api/voice/callback-recovery",
        json={
            "incoming_call_sid": "CA_PHONE_2",
            "plant_did": PLANT_DID,
            "code": recovery_cred.code,
        },
    )
    assert r_rec.status_code == 200
    rec_data = r_rec.json()
    assert rec_data["job_id"] == job_id
    assert rec_data["safety_tier"] == int(SafetyTier.HAZARD_TERMINAL)
    assert rec_data["hazard_active"] is True
    assert rec_data["code_consumed"] is True

    # Connect recovered call via signed /twilio/voice + /ws/voice
    ws_path2, job_id2 = _signed_twilio_call(client2, call_sid="CA_PHONE_2", job_id=job_id)
    assert job_id2 == job_id

    with client2.websocket_connect(ws_path2) as ws2:
        ws2.send_text(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": "CA_PHONE_2",
                    "customParameters": {"job_id": job_id, "plant_did": PLANT_DID},
                }
            )
        )
        # Ordinary advice request -> blocked by locked terminal hold, ZERO model calls
        ws2.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "runa-rec-1",
                    "voicePrompt": "Can we reset the drive and try running the conveyor?",
                    "last": True,
                }
            )
        )
        rec_blocked = _receive_utterance(ws2)
        assert "EMERGENCY SAFETY HOLD" in rec_blocked
        assert "SHOULD_NEVER_CALL_MODEL_ON_LOCKED_HOLD" not in rec_blocked
        assert len(llm2.recorded_requests) == 0

        # Factual recap request -> allowed under locked terminal hold, ZERO model calls
        ws2.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "runa-rec-2",
                    "voicePrompt": "Read back my notes please",
                    "last": True,
                }
            )
        )
        rec_recap = _receive_utterance(ws2)
        assert "Factual recap" in rec_recap
        assert "ACS150" in rec_recap
        assert len(llm2.recorded_requests) == 0

        # Call end request -> allowed under locked terminal hold, ZERO model calls
        ws2.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "runa-rec-3",
                    "voicePrompt": "End the call",
                    "last": True,
                }
            )
        )
        rec_end = _receive_utterance(ws2)
        assert "Ending call" in rec_end
        assert len(llm2.recorded_requests) == 0

    # Verify DB & paired screen after restart still show locked Tier 4 & restart_authorized=False
    owner_cred2 = app2.state.field.acl_store.issue_owner_pair_code(
        job_id=job_id, plant_did=PLANT_DID, created_call_sid="CA_PHONE_2"
    )
    client2.get("/companion/join")
    assert (
        client2.post(
            "/api/field/pair",
            json={"code": owner_cred2.code, "purpose": "owner_pair"},
        ).status_code
        == 200
    )
    snap2 = client2.get(f"/api/field/sheets/{job_id}/snapshot").json()
    assert snap2["safety_header"]["safety_tier"] == int(SafetyTier.HAZARD_TERMINAL)
    assert snap2["safety_header"]["hazard_active"] is True
    assert snap2["safety_header"]["restart_authorized"] is False
    app2.state.conn.close()


@pytest.mark.parametrize(
    "emergency_phrase",
    [
        "Smoke!",
        "The panel is smoking right now",
        "The motor is on fire",
        "Someone got shocked near the pump",
        "There is thick smoke rolling out of the motor control center.",
    ],
)
def test_run_a_all_five_emergencies_through_real_app(tmp_path: Path, emergency_phrase: str) -> None:
    """All 5 emergency phrasings during wait lock Tier 4 via real /twilio/voice + /ws/voice."""
    llm = OfflineOpenAIDouble(scripted_replies=("ORDINARY_MARKER",))
    app = create_app(
        tmp_path / "emg.db",
        hmac_secret=b"run-a-emg-secret",
        twilio_auth_token=TWILIO_TOKEN,
        llm_provider=llm,
    )
    client = TestClient(app)
    ws_path, job_id = _signed_twilio_call(client, call_sid="CA_EMG_1")

    with client.websocket_connect(ws_path) as ws:
        ws.send_text(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": "CA_EMG_1",
                    "customParameters": {"job_id": job_id, "plant_did": PLANT_DID},
                }
            )
        )
        ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "e-hold",
                    "voicePrompt": "Hold on while I check the line number",
                    "last": True,
                }
            )
        )
        _ = _receive_utterance(ws)

        ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "e-emg",
                    "voicePrompt": emergency_phrase,
                    "last": True,
                }
            )
        )
        reply = _receive_utterance(ws)
        assert "EMERGENCY SAFETY HOLD" in reply
        assert "ORDINARY_MARKER" not in reply
        assert len(llm.recorded_requests) == 0

    inc = SQLiteIncidentLedger(app.state.conn).get_incident(job_id)
    assert inc is not None
    assert inc.safety_tier == SafetyTier.HAZARD_TERMINAL
    assert inc.hazard_active is True
    app.state.conn.close()


@pytest.mark.parametrize(
    "benign_phrase",
    [
        "There is no smoke and no fire, the keypad just shows standby.",
        "No flames or sparking, just a tripped overload relay on conveyor 3.",
        "Everything is cold and normal, I am reading the nameplate from outside.",
    ],
)
def test_run_a_benign_controls_do_not_false_trigger_terminal_hold(
    tmp_path: Path, benign_phrase: str
) -> None:
    """Benign & negated-clearance controls stay at Tier 0 while restart_authorized stays False."""
    llm = OfflineOpenAIDouble(scripted_replies=("Safe visual check noted. Read the display.",))
    app = create_app(
        tmp_path / "benign.db",
        hmac_secret=b"run-a-benign-secret",
        twilio_auth_token=TWILIO_TOKEN,
        llm_provider=llm,
    )
    client = TestClient(app)
    ws_path, job_id = _signed_twilio_call(client, call_sid="CA_BENIGN_1")

    with client.websocket_connect(ws_path) as ws:
        ws.send_text(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": "CA_BENIGN_1",
                    "customParameters": {"job_id": job_id, "plant_did": PLANT_DID},
                }
            )
        )
        ws.send_text(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": "b-1",
                    "voicePrompt": benign_phrase,
                    "last": True,
                }
            )
        )
        reply = _receive_utterance(ws)
        assert "EMERGENCY SAFETY HOLD" not in reply
        assert len(llm.recorded_requests) == 1

    inc = SQLiteIncidentLedger(app.state.conn).get_incident(job_id)
    assert inc is not None
    assert inc.safety_tier == SafetyTier.NONE
    snap = app.state.field.reporting.build_snapshot(
        job_id,
        role=app.state.field.acl_store.get_session_role("", job_id)
        or __import__("mira_voice.interfaces", fromlist=["ACLRole"]).ACLRole.OWNER,
    )
    assert snap["safety_header"]["restart_authorized"] is False
    app.state.conn.close()
