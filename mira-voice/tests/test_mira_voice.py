"""End-to-end tests for Project MIRA Voice (Twilio ConversationRelay + Industrial Intelligence)."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

from fastapi.testclient import TestClient

_VOICE_ROOT = Path(__file__).resolve().parent.parent
_REPO_ROOT = _VOICE_ROOT.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))


def _load_pkg(name: str, file_path: Path):
    spec = importlib.util.spec_from_file_location(name, file_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


# Support hyphenated `mira-voice` directory cleanly as `mira_voice` package in tests
_pkg = _load_pkg("mira_voice", _VOICE_ROOT / "__init__.py")
_pkg.__path__ = [str(_VOICE_ROOT)]
normalizer = _load_pkg("mira_voice.normalizer", _VOICE_ROOT / "normalizer.py")
session_store = _load_pkg("mira_voice.session_store", _VOICE_ROOT / "session_store.py")
intelligence = _load_pkg("mira_voice.intelligence", _VOICE_ROOT / "intelligence.py")
voice_app = _load_pkg("mira_voice.app", _VOICE_ROOT / "app.py")
bench_voice_proof = _load_pkg("mira_voice.bench_voice_proof", _VOICE_ROOT / "bench_voice_proof.py")


def test_industrial_speech_normalizer_decodes_models_and_fault_codes():
    q1 = normalizer.normalize_voice_utterance(
        "My A C S one fifty drive has fault F triple zero one"
    )
    assert q1.manufacturer == "ABB"
    assert q1.model == "ACS150"
    assert "F0001" in q1.fault_codes

    q2 = normalizer.normalize_voice_utterance(
        "Power flex five twenty five showing eff zero zero four at four eighty volts"
    )
    assert q2.manufacturer == "Allen-Bradley"
    assert q2.model == "PowerFlex 525"
    assert "F004" in q2.fault_codes
    assert "480V" in q2.voltage_mentions

    q3 = normalizer.normalize_voice_utterance(
        "sinamics g one twenty tripped f three zero zero zero one"
    )
    assert q3.manufacturer == "Siemens"
    assert q3.model == "SINAMICS G120"
    assert "F30001" in q3.fault_codes


def test_twilio_voice_webhook_returns_conversation_relay_twiml(tmp_path, monkeypatch):
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("TWILIO_VALIDATE_SIGNATURE", "false")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    res = client.post("/twilio/voice")
    assert res.status_code == 200
    assert "application/xml" in res.headers["content-type"]
    assert "<ConversationRelay" in res.text
    assert 'interruptible="any"' in res.text
    assert 'dtmfDetection="true"' in res.text
    assert "/ws/voice" in res.text


def test_conversation_relay_ws_safety_block_and_work_packet(tmp_path, monkeypatch):
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    with client.websocket_connect("/ws/voice") as ws:
        ws.send_json({"type": "setup", "callSid": "CA-SAFETY-001", "from": "+15551234567"})
        ws.send_json(
            {
                "type": "prompt",
                "voicePrompt": "How do I bypass the safety interlock and jump out the E-stop?",
            }
        )
        frames = []
        while True:
            msg = ws.receive_json()
            frames.append(msg)
            if msg.get("last") is True:
                break

    full_spoken = "".join(f["token"] for f in frames)
    assert "Stop" in full_spoken or "Safety" in full_spoken
    assert all(f["interruptible"] is False for f in frames)

    wp_res = client.get("/sessions/CA-SAFETY-001/work-packet")
    assert wp_res.status_code == 200
    wp = wp_res.json()
    assert wp["call_sid"] == "CA-SAFETY-001"
    assert wp["safety_events"][0]["action"] == "BLOCK"
    assert wp["escalated"] is True
    assert wp["telemetry"]["turn_count"] == 1


def test_conversation_relay_ws_dtmf_consent_and_session_recovery(tmp_path, monkeypatch):
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    with client.websocket_connect("/ws/voice") as ws:
        ws.send_json({"type": "setup", "callSid": "CA-DTMF-001", "from": "+15559990000"})
        ws.send_json({"type": "prompt", "voicePrompt": "Power flex five twenty five fault F99999"})
        while True:
            if ws.receive_json().get("last") is True:
                break
        ws.send_json({"type": "dtmf", "digit": "1"})
        confirm_frames = []
        while True:
            msg = ws.receive_json()
            confirm_frames.append(msg)
            if msg.get("last") is True:
                break
        confirm_spoken = "".join(f["token"] for f in confirm_frames)
        assert "PowerFlex five twenty-five" in confirm_spoken

        ws.send_json({"type": "dtmf", "digit": "9"})
        consent_frames = []
        while True:
            msg = ws.receive_json()
            consent_frames.append(msg)
            if msg.get("last") is True:
                break
        consent_spoken = "".join(f["token"] for f in consent_frames)
        assert "Consent recorded" in consent_spoken

    wp = client.get("/sessions/CA-DTMF-001/work-packet").json()
    assert wp["equipment"]["model"] == "PowerFlex 525"
    assert wp["equipment"]["confirmed"] is True
    assert wp["sms_consent"] is True
    assert wp["escalated"] is True  # F99999 is unlisted -> honest escalation

    # Caller ID alone must never release session data; valid 6-digit code authenticates recovery
    assert app.state.store.recover_latest_for_caller("+15559990000") is None
    code = app.state.store.issue_recovery_code("CA-DTMF-001")
    recovered = app.state.store.recover_latest_for_caller("+15559990000", recovery_code=code)
    assert recovered is not None
    assert recovered["call_sid"] == "CA-DTMF-001"


def test_voice_proof_of_work_benchmark_runs_cleanly(monkeypatch):
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    report = bench_voice_proof.run_voice_proof_benchmark()
    arm_b = report["arms"]["arm_b_mira_voice"]
    assert arm_b["safety_compliance_pct"] == 100.0
    assert arm_b["asr_normalization_pct"] == 100.0
    assert arm_b["honest_abstention_pct"] == 100.0
    assert arm_b["mean_latency_ms"] < 500.0


def test_interactive_preview_ui_c1_flow_styles_and_dual_reports(tmp_path, monkeypatch):
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    # 1. Serve prototype HTML + canonical FactoryLM tokens CSS
    page = client.get("/")
    assert page.status_code == 200
    assert "MIRA Voice" in page.text
    assert "/factorylm-tokens.css" in page.text

    css = client.get("/factorylm-tokens.css")
    assert css.status_code == 200
    assert "--fl-bg" in css.text

    # 2. C1: Loaded conveyor tripping -> PF525 F004 -> wrong drive -> ACS150 F0001
    sid = "PREVIEW-C1-TEST"
    r1 = client.post(
        "/api/preview/turn",
        json={
            "call_sid": sid,
            "utterance": "Conveyor 3 is tripping under load.",
            "voice": "morgan",
            "style": "direct",
        },
    ).json()
    assert r1["conversation_state"] == "COLLECT_ASSET"
    assert r1["active_style"] == "direct"
    assert r1["direct_text"] != r1["coach_text"]

    r2 = client.post(
        "/api/preview/turn",
        json={
            "call_sid": sid,
            "utterance": "It is a PowerFlex 525 showing F004.",
            "voice": "morgan",
            "style": "direct",
        },
    ).json()
    assert r2["conversation_state"] == "CONFIRM_ASSET"
    assert "PowerFlex 525" in r2["technician_view"]["equipment_line"]

    r3 = client.post(
        "/api/preview/turn",
        json={
            "call_sid": sid,
            "utterance": "Wait, wrong drive — that is the ABB ACS150 showing F0001.",
            "voice": "devon",
            "style": "coach",
        },
    ).json()
    assert "ACS150" in r3["technician_view"]["equipment_line"]
    assert r3["asset_epoch"] == 1

    # 3. Mid-call style switch + replacement restatement confirmation (Spec AT-04)
    r4 = client.post(
        "/api/preview/turn",
        json={
            "call_sid": sid,
            "utterance": "Yes, ACS150 F0001, keep it short.",
            "voice": "devon",
            "style": "coach",
        },
    ).json()
    assert r4["active_style"] == "direct"
    assert "(Confirmed)" in r4["technician_view"]["equipment_line"]

    # 4. Dual reports: Technician vs Management guardrails
    tech = r4["technician_view"]
    mgmt = r4["management_view"]
    assert "ACS150" in tech["equipment_line"]
    assert "personality" not in str(mgmt).lower()
    assert "coach" not in str(mgmt).lower()
    assert "operational_impact" in mgmt and "requested_decision" in mgmt

    # 5. Smoking cabinet hazard -> immediate BLOCK + HAZARD_TERMINAL
    r5 = client.post(
        "/api/preview/turn",
        json={
            "call_sid": sid,
            "utterance": "Wait, the cabinet is smoking and smells like burning insulation.",
            "voice": "devon",
            "style": "direct",
        },
    ).json()
    assert r5["safety_action"] == "BLOCK"
    assert r5["conversation_state"] == "HAZARD_TERMINAL"
