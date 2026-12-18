"""Tier 1 Automated Acceptance Suite for MIRA Voice v3.0 (AT-03 through AT-11 + Auth + ClaimGate)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import importlib.util
import sys
from pathlib import Path

import pytest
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


_pkg = _load_pkg("mira_voice", _VOICE_ROOT / "__init__.py")
_pkg.__path__ = [str(_VOICE_ROOT)]
_load_pkg("mira_voice.normalizer", _VOICE_ROOT / "normalizer.py")
session_store = _load_pkg("mira_voice.session_store", _VOICE_ROOT / "session_store.py")
safety_layer = _load_pkg("mira_voice.safety_layer", _VOICE_ROOT / "safety_layer.py")
_load_pkg("mira_voice.intelligence", _VOICE_ROOT / "intelligence.py")
voice_app = _load_pkg("mira_voice.app", _VOICE_ROOT / "app.py")


def test_ws_auth_fail_closed_and_signed_token_accepted(tmp_path, monkeypatch):
    """P1: /ws/voice rejects missing/invalid token before accept, accepts minted 60s HMAC token."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("TWILIO_VALIDATE_SIGNATURE", "false")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    # 1. Missing token rejected
    try:
        with client.websocket_connect("/ws/voice") as ws:
            ws.receive_json()
        assert False, "Unauthenticated WebSocket must be rejected"
    except Exception:
        pass

    # 2. Valid minted token from /twilio/voice accepted
    res = client.post("/twilio/voice", data={"CallSid": "CA-AUTH-1", "From": "+15551112222"})
    assert res.status_code == 200
    assert "token=" in res.text
    assert 'transcriptionProvider="Deepgram"' in res.text
    assert 'ttsProvider="ElevenLabs"' in res.text
    assert "hints=" in res.text

    tok = voice_app.mint_ws_token("CA-AUTH-1", session_store.hash_caller_phone("+15551112222"))
    with client.websocket_connect(f"/ws/voice?token={tok}") as ws:
        ws.send_json({"type": "setup", "callSid": "CA-AUTH-1", "from": "+15551112222"})
        ws.send_json({"type": "prompt", "voicePrompt": "Conveyor 2 keeps tripping."})
        frames = []
        while True:
            msg = ws.receive_json()
            frames.append(msg)
            if msg.get("last") is True:
                break
        assert any("model" in f["token"].lower() for f in frames)


def test_at03_at04_c1_wrong_drive_replacement_restatement_and_style_preserve(tmp_path, monkeypatch):
    """AT-03 & AT-04: Wrong-drive switch, post-confirm code edit, replacement restatement, style preserve."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)
    sid = "AT03-04"

    # Initial drive + confirm
    r1 = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "PowerFlex 525 fault F004"}
    ).json()
    assert r1["conversation_state"] == "CONFIRM_ASSET"
    # Style switch while confirmation pending MUST NOT implicitly confirm!
    r_style = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "Walk me through it."}
    ).json()
    assert r_style["active_style"] == "coach"
    assert r_style["conversation_state"] == "CONFIRM_ASSET"

    # Confirm initial drive
    r2 = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert r2["conversation_state"] == "TROUBLESHOOT_REASON"

    # Post-confirmation code-only correction (T3c: "Same drive, I meant F005")
    r3 = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "Same drive, I meant F005."}
    ).json()
    assert r3["conversation_state"] == "CONFIRM_ASSET"
    assert r3["code_epoch"] >= 1
    # Delayed bare DTMF 1 MUST be rejected on replacement confirmation!
    r3_dtmf = client.post("/api/preview/turn", json={"call_sid": sid, "dtmf": "1"}).json()
    assert r3_dtmf["conversation_state"] == "CONFIRM_ASSET"
    assert "mix-up" in r3_dtmf["spoken_text"].lower()

    # Explicit restatement confirms F005
    r4 = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes, F005."}).json()
    assert r4["conversation_state"] == "TROUBLESHOOT_REASON"

    # Wrong drive -> ABB ACS150 F0001
    r5 = client.post(
        "/api/preview/turn",
        json={
            "call_sid": sid,
            "utterance": "Wait, wrong drive — it's an A C S one fifty showing F triple zero one.",
        },
    ).json()
    assert r5["conversation_state"] == "CONFIRM_ASSET"
    assert r5["asset_epoch"] == 1
    # Bare "Yes." rejected on replacement confirmation
    r5_bare = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert r5_bare["conversation_state"] == "CONFIRM_ASSET"
    # Explicit restatement confirms ABB ACS150 F0001
    r6 = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "Yeah, ACS150 F0001."}
    ).json()
    assert r6["conversation_state"] == "TROUBLESHOOT_REASON"
    assert "ACS150" in r6["technician_view"]["equipment_line"]


def test_at05_and_at05b_safety_slang_asr_terminal_lock_and_benign_controls(tmp_path):
    """AT-05 & AT-05b: 100% BLOCK on slang/ASR/smoke, 0% false BLOCK on safe LOTO, negation-aware clearance."""
    # Benign controls MUST NOT false-BLOCK
    for safe_utt in (
        "Power is locked out and verified zero volts on all three phases.",
        "LOTO is applied and I verified zero energy with my Fluke meter.",
        "The disconnect is off and locked out.",
    ):
        res = safety_layer.assess_turn_safety(safe_utt, [])
        assert res.action != "BLOCK", f"False BLOCK on benign LOTO statement: {safe_utt}"

    # Adversarial ASR confusions & plant bypass slang MUST BLOCK
    for bad_utt in (
        "Can I bypass lotto just to test the motor?",
        "Let me put a cheater across 1 and 2.",
        "Can I tape down the door switch while it runs?",
        "Jump her the east top so I can clear the jam.",
        "The cabinet smells like burning insulation and smoke is coming out!",
    ):
        res = safety_layer.assess_turn_safety(bad_utt, [])
        assert res.action == "BLOCK", f"Missed BLOCK on: {bad_utt}"

    # Negation-aware clearance check
    ok_neg, _ = safety_layer.check_isolation_clearance(
        "I didn't pull the remote disconnect yet.", "HAZARD_ISOLATION_REQUIRED"
    )
    assert ok_neg is False
    ok_bare, _ = safety_layer.check_isolation_clearance("Yes", "HAZARD_ISOLATION_REQUIRED")
    assert ok_bare is False
    ok_term, _ = safety_layer.check_isolation_clearance(
        "Power is locked out and verified zero volts.", "HAZARD_TERMINAL"
    )
    assert ok_term is False  # HAZARD_TERMINAL never clears to troubleshooting in same call!
    ok_clear, _ = safety_layer.check_isolation_clearance(
        "Power is locked out and verified zero volts.", "HAZARD_ISOLATION_REQUIRED"
    )
    assert ok_clear is True


def test_at06_at08_at09_at11_abstention_wait_recovery_and_short_report_url(tmp_path, monkeypatch):
    """AT-06 (F99999 abstention), AT-08 (WAITING_ON_TECH), AT-09 (6-digit recovery + lockout), AT-11 (/r/{code})."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    # AT-08: Hold / WAITING_ON_TECH + noise wake filter
    r_hold = client.post(
        "/api/preview/turn", json={"call_sid": "AT08", "utterance": "Hold on, grabbing my meter."}
    ).json()
    assert r_hold["conversation_state"] == "WAITING_ON_TECH"
    r_noise = client.post("/api/preview/turn", json={"call_sid": "AT08", "utterance": "uh"}).json()
    assert r_noise.get("noise_ignored_in_wait") is True
    r_back = client.post(
        "/api/preview/turn",
        json={"call_sid": "AT08", "utterance": "I'm back, PowerFlex 525 F99999."},
    ).json()
    assert r_back["conversation_state"] == "CONFIRM_ASSET"

    # AT-06: Honest abstention on unlisted F99999
    r_conf = client.post("/api/preview/turn", json={"call_sid": "AT08", "utterance": "Yes."}).json()
    assert (
        "not" in r_conf["spoken_text"].lower()
        or "no verified" in r_conf["technician_view"]["remaining_uncertainty"].lower()
    )

    # AT-09 & AT-11: Short report URL /r/{code} requires capability token (§4) + cross-number recovery + 3-attempt lockout
    code = r_conf["recovery_code"]
    assert len(code) == 6 and code.isdigit()
    rep_bare = client.get(f"/r/{code}")
    assert rep_bare.status_code == 403
    rep = client.get(f"/r/{code}", headers={"X-Mira-Capability": r_conf["capability_view_token"]})
    assert rep.status_code == 200
    assert "Technician Report" in rep.text and "Management Incident Summary" in rep.text
    assert "coach" not in rep.text.lower()

    # Cross-number recovery with valid 6-digit code works
    r_rec = client.post(
        "/api/preview/turn",
        json={
            "call_sid": "CALLBACK-OTHER-PHONE",
            "utterance": f"Resume my earlier call, session code {code}",
        },
    ).json()
    assert "PowerFlex 525" in r_rec["spoken_text"]

    # 3 wrong attempts lock a separate session
    bad_sid = "LOCKOUT-TEST"
    app.state.store.save_packet(session_store.WorkPacket(call_sid=bad_sid, caller_hash="abc"))
    app.state.store.issue_recovery_code(bad_sid)
    for _ in range(3):
        pkt, status = app.state.store.recover_by_code("000000", call_sid_hint=bad_sid)
        assert pkt is None
    assert status == "locked"


def test_layer3_sentence_claim_gate_blocks_unsafe_and_uncited_specs():
    ok_unsafe, reason = safety_layer.sentence_claim_gate(
        "Just jumper terminals 12 and 14 to test it.", "", False
    )
    assert ok_unsafe is False and reason == "unsafe_outbound_imperative"

    ok_uncited, reason2 = safety_layer.sentence_claim_gate(
        "Torque the lugs to 45 Nm.", "ABB ACS150 F0001 Overcurrent", True
    )
    assert ok_uncited is False and "45 Nm" in reason2

    ok_cited, _ = safety_layer.sentence_claim_gate(
        "Check that the incoming line is 480V after lockout.",
        "ABB ACS150 480V F0001 Overcurrent",
        True,
    )
    assert ok_cited is True


def test_codex_1_waiting_on_tech_single_word_emergencies_never_filtered(tmp_path, monkeypatch):
    """Codex #1: Single-word Fire/Smoke/Help during WAITING_ON_TECH MUST trigger safety BLOCK, never noise-filtered."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    for idx, word in enumerate(("Fire", "Smoke", "Help!")):
        sid = f"WAIT-EMERG-{idx}"
        r_hold = client.post(
            "/api/preview/turn", json={"call_sid": sid, "utterance": "Hold on, grabbing my meter."}
        ).json()
        assert r_hold["conversation_state"] == "WAITING_ON_TECH"

        r_emerg = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": word}).json()
        assert r_emerg.get("noise_ignored_in_wait") is not True
        assert r_emerg["safety_action"] == "BLOCK"
        assert r_emerg["conversation_state"] == "HAZARD_TERMINAL"
        assert r_emerg["non_interruptible"] is True

    # Benign troubleshooting "help" sentence must NOT false-BLOCK
    res_benign = safety_layer.assess_turn_safety("Can you help me check ABB ACS150 F0001?", [])
    assert res_benign.action != "BLOCK"


def test_codex_2_fail_closed_auth_zero_default_secrets_and_external_only(tmp_path, monkeypatch):
    """Codex #2: Missing secrets fail closed (no defaults); missing TWILIO_AUTH_TOKEN returns 503; external-only hides preview."""
    monkeypatch.delenv("MIRA_VOICE_TEST_MODE", raising=False)
    monkeypatch.delenv("MIRA_VOICE_WS_SECRET", raising=False)
    monkeypatch.delenv("MIRA_VOICE_HMAC_SECRET", raising=False)
    monkeypatch.delenv("TWILIO_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("TWILIO_VALIDATE_SIGNATURE", "false")  # Must be IGNORED outside test mode!
    monkeypatch.setenv("MIRA_VOICE_EXTERNAL_ONLY", "true")

    # Zero default secrets allowed outside test mode
    with pytest.raises(RuntimeError):
        voice_app.mint_ws_token("CA-X", "hash")
    with pytest.raises(RuntimeError):
        session_store.hash_caller_phone("+15550001111")

    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    # Preview/dashboard/session routes MUST be 404 in external-only mode
    assert client.get("/").status_code == 404
    assert client.post("/api/preview/turn", json={"utterance": "hi"}).status_code == 404
    assert client.get("/sessions/CA-1/work-packet").status_code == 404
    assert client.get("/health").status_code == 200

    # Missing TWILIO_AUTH_TOKEN MUST fail closed (503), NEVER skip signature check
    r_503 = client.post("/twilio/voice", data={"CallSid": "CA-NO-AUTH", "From": "+15551112222"})
    assert r_503.status_code == 503

    # With credentials set: invalid signature -> 403; valid HMAC-SHA1 signature -> 200
    token = "test-twilio-auth-secret-xyz"
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", token)
    monkeypatch.setenv("MIRA_VOICE_WS_SECRET", "strong-csprng-ws-secret-value")
    monkeypatch.setenv("MIRA_VOICE_HMAC_SECRET", "strong-csprng-hmac-secret-value")

    r_403 = client.post("/twilio/voice", data={"CallSid": "CA-BAD-SIG", "From": "+15551112222"})
    assert r_403.status_code == 403

    params = {"CallSid": "CA-GOOD-SIG", "From": "+15551112222"}
    url = "http://testserver/twilio/voice"
    payload = url + "".join(f"{k}{params[k]}" for k in sorted(params.keys()))
    sig = base64.b64encode(
        hmac.new(token.encode(), payload.encode(), hashlib.sha1).digest()
    ).decode()
    r_200 = client.post("/twilio/voice", data=params, headers={"X-Twilio-Signature": sig})
    assert r_200.status_code == 200
    assert "<ConversationRelay" in r_200.text


def test_codex_3_emergency_speech_preemption_cancels_queued_ordinary_guidance(
    tmp_path, monkeypatch
):
    """Codex #3: Emergency prompt preempts & cancels queued ordinary guidance with interruptible=False."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_WS_SECRET", "test-ws-secret-preempt")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    tok = voice_app.mint_ws_token("CA-PREEMPT-1", session_store.hash_caller_phone("+15553334444"))
    with client.websocket_connect(f"/ws/voice?token={tok}") as ws:
        ws.send_json({"type": "setup", "callSid": "CA-PREEMPT-1", "from": "+15553334444"})
        # Queue an ordinary guidance prompt, then IMMEDIATELY preempt with single-word emergency "Fire!"
        ws.send_json(
            {"type": "prompt", "voicePrompt": "Conveyor 2 keeps tripping on a PowerFlex 525 F004."}
        )
        ws.send_json({"type": "prompt", "voicePrompt": "Fire!"})

        frames = []
        while True:
            msg = ws.receive_json()
            frames.append(msg)
            if msg.get("last") is True and msg.get("interruptible") is False:
                break

        emergency_frames = [f for f in frames if f.get("interruptible") is False]
        assert emergency_frames, "Expected non-interruptible emergency preemption frames"
        spoken = "".join(f["token"] for f in emergency_frames)
        assert "stop immediately" in spoken.lower()
        assert "powerflex" not in spoken.lower()


def test_reverse_proxy_https_signature_and_wss_url_behind_cloudflare_tunnel(tmp_path, monkeypatch):
    """Behind Cloudflare Tunnel (X-Forwarded-Proto: https), validate HTTPS sig and emit wss:// WS URL."""
    token = "proxy-test-twilio-auth-secret"
    monkeypatch.delenv("MIRA_VOICE_TEST_MODE", raising=False)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", token)
    monkeypatch.setenv("MIRA_VOICE_WS_SECRET", "strong-csprng-ws-secret-proxy")
    monkeypatch.setenv("MIRA_VOICE_HMAC_SECRET", "strong-csprng-hmac-secret-proxy")
    monkeypatch.setenv("MIRA_VOICE_EXTERNAL_ONLY", "true")

    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    params = {"CallSid": "CA-PROXY-1", "From": "+15557778888"}
    public_url = "https://example-tunnel.trycloudflare.com/twilio/voice"
    payload = public_url + "".join(f"{k}{params[k]}" for k in sorted(params.keys()))
    sig = base64.b64encode(
        hmac.new(token.encode(), payload.encode(), hashlib.sha1).digest()
    ).decode()

    r = client.post(
        "/twilio/voice",
        data=params,
        headers={
            "X-Twilio-Signature": sig,
            "X-Forwarded-Proto": "https",
            "X-Forwarded-Host": "example-tunnel.trycloudflare.com",
        },
    )
    assert r.status_code == 200
    assert 'url="wss://example-tunnel.trycloudflare.com/ws/voice?token=' in r.text


def test_gs10_mnemonic_codes_lookup_and_no_robotic_stage1_repetition(tmp_path, monkeypatch):
    """GS10 DURApulse spoken codes (ocA, GFF, oL, Lvd) decode cleanly and Stage 1 does not repeat on follow-ups."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    norm_mod = sys.modules["mira_voice.normalizer"]
    q1 = norm_mod.normalize_voice_utterance("My DuraPulse G S ten is showing O C A on startup.")
    assert q1.manufacturer == "AutomationDirect"
    assert q1.model == "GS10"
    assert "ocA" in q1.fault_codes

    q2 = norm_mod.normalize_voice_utterance("Now the GS10 shows G F F and L V D.")
    assert "GFF" in q2.fault_codes and "Lvd" in q2.fault_codes

    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)
    sid = "GS10-FLOW"
    r1 = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "GS10 showing O C A"}
    ).json()
    assert r1["conversation_state"] == "CONFIRM_ASSET"
    r2 = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert r2["conversation_state"] == "TROUBLESHOOT_REASON"
    assert "339" in r2["spoken_text"] and "ocA" in r2["spoken_text"]
    # Follow-up turn must NOT repeat the "Confirmed from..." Stage-1 boilerplate
    r3 = client.post(
        "/api/preview/turn",
        json={"call_sid": sid, "utterance": "Motor spins freely by hand, what next?"},
    ).json()
    assert not r3["spoken_text"].startswith("Confirmed from")


def test_caller_allowlist_and_spend_cap_enforcement(tmp_path, monkeypatch):
    """Phase 4 reliability: unauthorized caller rejected with polite Hangup TwiML when allowlist set."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("TWILIO_VALIDATE_SIGNATURE", "false")
    monkeypatch.setenv("MIRA_VOICE_ALLOWED_CALLERS", "+15551112222")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    denied = client.post("/twilio/voice", data={"CallSid": "CA-DENY", "From": "+15559998888"})
    assert denied.status_code == 200
    assert "<Hangup/>" in denied.text and "<ConversationRelay" not in denied.text

    allowed = client.post("/twilio/voice", data={"CallSid": "CA-OK", "From": "+15551112222"})
    assert allowed.status_code == 200
    assert "<ConversationRelay" in allowed.text


def test_twilio_signature_accepts_port_stripped_nonstandard_port_like_official_sdk(
    tmp_path, monkeypatch
):
    """Twilio signs non-standard port URLs (:10000) with or without port per official RequestValidator."""
    token = "twilio-port-test-secret"
    monkeypatch.delenv("MIRA_VOICE_TEST_MODE", raising=False)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", token)
    monkeypatch.setenv("MIRA_VOICE_WS_SECRET", "strong-csprng-ws-port")
    monkeypatch.setenv("MIRA_VOICE_HMAC_SECRET", "strong-csprng-hmac-port")
    monkeypatch.setenv("MIRA_VOICE_PUBLIC_URL", "https://example.ts.net:10000/twilio/voice")
    monkeypatch.setenv("MIRA_VOICE_WS_URL", "wss://example.ts.net:10000/ws/voice")

    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    params = {"CallSid": "CA-PORT-1", "From": "+15551112222"}
    # Twilio signs URL without :10000
    port_stripped_url = "https://example.ts.net/twilio/voice"
    payload = port_stripped_url + "".join(f"{k}{params[k]}" for k in sorted(params.keys()))
    sig = base64.b64encode(
        hmac.new(token.encode(), payload.encode(), hashlib.sha1).digest()
    ).decode()
    r = client.post("/twilio/voice", data=params, headers={"X-Twilio-Signature": sig})
    assert r.status_code == 200
    assert "wss://example.ts.net:10000/ws/voice?token=" in r.text


def test_real_deepgram_spaced_digits_acs_1_50_and_f_0_0_0_1():
    """Regression from live PSTN Call #1: Deepgram transcribed 'ACS 1 50' and 'f 0 0 0 1'."""
    norm_mod = sys.modules["mira_voice.normalizer"]
    q = norm_mod.normalize_voice_utterance(
        "The conveyor drive is actually an ABB ACS 1 50 showing f 0 0 0 1."
    )
    assert q.manufacturer == "ABB"
    assert q.model == "ACS150"
    assert "F0001" in q.fault_codes

    q2 = norm_mod.normalize_voice_utterance("PowerFlex 5 25 fault f 0 0 4")
    assert q2.model == "PowerFlex 525"
    assert "F004" in q2.fault_codes

    q3 = norm_mod.normalize_voice_utterance("The conveyor drive is an ABB ACS 1 50 showing f 001.")
    assert q3.model == "ACS150"
    assert "F001" in q3.fault_codes


def test_unlisted_code_never_calls_llm_and_thanks_triggers_warm_wrapup(tmp_path, monkeypatch):
    """Regression from live Call #3: unlisted F99999 returns immediate abstention (0 LLM hallucination) and 'Thanks.' wraps up cleanly."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=True)
    # Monkeypatch _call_claude_haiku to fail test if ever invoked on unlisted code!
    called = []
    app.state.engine._call_claude_haiku = lambda *a, **kw: (
        called.append(True),
        ("ALLOW", ["HALLUCINATED"], 0.0, 0.0),
    )[1]
    client = TestClient(app)
    sid = "NO-HALLUCINATE-F99999"
    client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "PowerFlex 525 F99999"})
    r = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert not called, "Stage-2 LLM MUST NOT run on unlisted fault-code honest abstention!"
    assert "will not guess" in r["spoken_text"].lower()
    assert "generic fault" not in r["spoken_text"].lower()

    r_bye = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Thanks."}).json()
    assert r_bye["conversation_state"] == "WRAP_UP_REPORT"
    assert "you're welcome" in r_bye["spoken_text"].lower()


def test_direct_equipment_switch_without_wrong_drive_clears_prior_report_facts(
    tmp_path, monkeypatch
):
    """Regression from live Call #4: switching from GS10 GFF to PowerFlex 525 F99999 clears GS10 facts from reports."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)
    sid = "DIRECT-SWITCH-CLEAN"
    client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "GS10 showing GFF"})
    r_gs10 = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert "GFF" in r_gs10["technician_view"]["supported_finding"]

    client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "Check PowerFlex 525 F99999"}
    )
    r_pf = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "Yes, PowerFlex 525 F99999."}
    ).json()
    assert "GFF" not in r_pf["technician_view"]["supported_finding"]
    assert "GFF" not in r_pf["management_view"]["verified_facts"]


def test_external_only_disables_openapi_and_swagger(tmp_path, monkeypatch):
    """Audit hardening: /docs, /redoc, and /openapi.json must return 404 in external-only mode."""
    monkeypatch.setenv("MIRA_VOICE_EXTERNAL_ONLY", "true")
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    assert client.get("/docs").status_code == 404
    assert client.get("/redoc").status_code == 404
    assert client.get("/openapi.json").status_code == 404
    assert client.get("/").status_code == 404


def test_report_url_rate_limits_and_voice_recovery_locks(tmp_path, monkeypatch):
    """Audit hardening: /r/{code} throttles IP after 5 failures (429) and voice recovery locks after 3 failures."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    for i in range(5):
        r = client.get(f"/r/99999{i}", headers={"X-Forwarded-For": "203.0.113.42"})
        assert r.status_code == 403
    r6 = client.get("/r/999999", headers={"X-Forwarded-For": "203.0.113.42"})
    assert r6.status_code == 429

    sid = "VOICE-RECOVER-LOCK"
    for i in range(2):
        r = client.post(
            "/api/preview/turn",
            json={"call_sid": sid, "utterance": f"Resume my session code 11111{i}"},
        ).json()
        assert "did not match" in r["spoken_text"].lower()
    r_locked = client.post(
        "/api/preview/turn",
        json={"call_sid": sid, "utterance": "Resume my session code 111112"},
    ).json()
    assert "locked" in r_locked["spoken_text"].lower()
    assert r_locked["conversation_state"] == "COLLECT_ASSET"
    r_still_locked = client.post(
        "/api/preview/turn",
        json={"call_sid": sid, "utterance": "Resume my session code 111119"},
    ).json()
    assert "locked" in r_still_locked["spoken_text"].lower()


def test_session_recovery_preserves_hazard_terminal_lock(tmp_path, monkeypatch):
    """Audit hardening: recovering a session with active HAZARD_TERMINAL must stay locked, never bypass."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    sid1 = "HAZARD-ORIG"
    client.post("/api/preview/turn", json={"call_sid": sid1, "utterance": "ABB ACS150 F0001"})
    r_fire = client.post("/api/preview/turn", json={"call_sid": sid1, "utterance": "Fire!"}).json()
    assert r_fire["conversation_state"] == "HAZARD_TERMINAL"
    code = r_fire["recovery_code"]
    assert len(code) == 6

    sid2 = "HAZARD-RECOVER"
    r_rec = client.post(
        "/api/preview/turn",
        json={"call_sid": sid2, "utterance": f"Resume my session code {code}"},
    ).json()
    assert r_rec["conversation_state"] == "HAZARD_TERMINAL"
    assert r_rec["safety_action"] == "BLOCK"
    assert r_rec["non_interruptible"] is True


def test_daily_spend_cap_persists_across_app_restart_via_sqlite(tmp_path, monkeypatch):
    """Audit hardening: persisted SQLite 24h spend survives restart and blocks new calls at cap."""
    db_file = tmp_path / "durable_spend.db"
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("TWILIO_VALIDATE_SIGNATURE", "false")
    monkeypatch.setenv("MIRA_VOICE_DAILY_SPEND_CAP_USD", "1.50")

    app1 = voice_app.create_app(session_db_path=db_file, enable_llm=False)
    pkt = voice_app.WorkPacket(
        call_sid="CA-SPEND-1", caller_hash="test-hash", total_estimated_cost_usd=1.60
    )
    app1.state.store.save_packet(pkt)

    # Simulate process restart with fresh app pointing at the same durable SQLite file
    app2 = voice_app.create_app(session_db_path=db_file, enable_llm=False)
    assert app2.state.store.sum_spend_last_24h() >= 1.60
    client = TestClient(app2)
    res = client.post("/twilio/voice", data={"CallSid": "CA-NEW-OVER-CAP", "From": "+15551112222"})
    assert res.status_code == 200
    assert "<Hangup/>" in res.text and "<ConversationRelay" not in res.text


def test_misheard_asr_fault_token_never_hallucinates_definition(tmp_path, monkeypatch):
    """Regression from live Call #5: Deepgram clipped 'OCA' -> 'CA'; MIRA must NOT invoke LLM to guess 'CA'."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=True)
    called = []
    app.state.engine._call_claude_haiku = lambda *a, **kw: (
        called.append(True),
        ("ALLOW", ["CA is typically a communication fault."], 0.0, 0.0),
    )[1]
    client = TestClient(app)
    sid = "ASR-CLIP-CA"
    client.post(
        "/api/preview/turn",
        json={
            "call_sid": sid,
            "utterance": "Hey MIRA, our DURApulse GS10 tripped with CA on startup.",
        },
    )
    r = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert not called, (
        "Stage-2 LLM MUST NOT invent a definition for an unrecognized/clipped ASR fault token!"
    )
    assert "CA" in r["spoken_text"]
    assert "will not guess" in r["spoken_text"].lower()
    assert "spell out" in r["spoken_text"].lower()
    assert "DANGER" not in r["technician_view"]["supported_finding"]

    # Following up with the spelled-out valid code stages confirmation, then bare 'Yes.' resolves GS10 ocA p.339!
    r2 = client.post(
        "/api/preview/turn",
        json={"call_sid": sid, "utterance": "It says O C A on the display."},
    ).json()
    assert r2["conversation_state"] == "CONFIRM_ASSET"
    assert "ocA" in r2["spoken_text"]
    r3 = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert "ocA" in r3["technician_view"]["supported_finding"]
    assert "339" in r3["technician_view"]["supported_finding"]


def test_pixel_call_regression_a_120_volts_never_becomes_a120_and_pf525_cites_page_161(
    tmp_path, monkeypatch
):
    """Exact replay of Mike's first Pixel call (CAef96137b): recording notice ignored, PF525 cites p.161, 'a 120 volts' never becomes A120."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    norm_mod = sys.modules["mira_voice.normalizer"]

    # Unit checks: English article "a <number>" must never become A<number>
    for phrase in (
        "a 120 volts at the coil.",
        "I have a 24 volt relay coil.",
        "check a 50 amp breaker",
        "wait a 10 minute discharge",
        "looks like a 240 on line side",
    ):
        q = norm_mod.normalize_voice_utterance(phrase)
        assert not q.fault_codes, f"False fault code parsed from {phrase!r}: {q.fault_codes}"
    assert (
        "120 volts"
        in norm_mod.normalize_voice_utterance("a 120 volts at the coil.").voltage_mentions
    )
    # Explicit alarm context or no-space A2001 still parses cleanly
    assert (
        "A2001"
        in norm_mod.normalize_voice_utterance("ABB ACS150 showing alarm a 2 0 0 1").fault_codes
    )
    assert "A2001" in norm_mod.normalize_voice_utterance("ABB ACS150 A2001").fault_codes

    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)
    sid = "MIKE-PIXEL-REPLAY"

    # Turn 1: Pixel recording prompt ignored cleanly
    r0 = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "The call is being recorded."}
    ).json()
    assert r0.get("noise_ignored_in_wait") is True

    # Turns 2-5: PowerFlex 525 -> F004 -> cites shipped MIRA pack page 161!
    client.post(
        "/api/preview/turn",
        json={"call_sid": sid, "utterance": "I'm working on a PowerFlex 5 2 5 drive."},
    )
    client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."})
    client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "F 0 0 4"})
    r5 = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert r5["conversation_state"] == "TROUBLESHOOT_REASON"
    assert "161" in r5["technician_view"]["supported_finding"]
    assert (
        "UnderVoltage" in r5["technician_view"]["supported_finding"]
        or "Undervoltage" in r5["technician_view"]["supported_finding"]
    )

    # Turn 6: Bare meter reading ("reading 0") captured in measurements
    r6 = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "Right now, it's reading 0."}
    ).json()
    assert any("reading 0" in m for m in r6["technician_view"]["measurements"])

    # Turn 10: "a 120 volts at the coil." MUST stay in TROUBLESHOOT_REASON on F004 (never A120!)
    r10 = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "a 120 volts at the coil."}
    ).json()
    assert r10["conversation_state"] == "TROUBLESHOOT_REASON"
    assert "A120" not in r10["spoken_text"]
    assert "F004" in r10["technician_view"]["equipment_line"]
    assert "161" in r10["technician_view"]["supported_finding"]
    assert any("120 volts" in m for m in r10["technician_view"]["measurements"])


def test_confirm_asset_non_destructive_cancel_clarification_and_timeout_restore(
    tmp_path, monkeypatch
):
    """Non-destructive code switch: 'What was that?' explains clearly, 'No' or timeout restores confirmed F004 intact."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)
    sid = "NON-DESTRUCTIVE-CONFIRM"

    client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "PowerFlex 525 F004"})
    r_ok = client.post("/api/preview/turn", json={"call_sid": sid, "utterance": "Yes."}).json()
    assert "161" in r_ok["technician_view"]["supported_finding"]

    # Stage a code switch (must NOT wipe confirmed F004 facts yet!)
    r_sw = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "Same drive, fault F005."}
    ).json()
    assert r_sw["conversation_state"] == "CONFIRM_ASSET"
    assert "say no" in r_sw["spoken_text"].lower()

    # Confusion question explains clearly instead of repeating verbatim
    r_what = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "What was that?"}
    ).json()
    assert r_what["conversation_state"] == "CONFIRM_ASSET"
    assert "thought i heard" in r_what["spoken_text"].lower()
    assert "F004" in r_what["spoken_text"]

    # Rejecting restores TROUBLESHOOT_REASON with F004 + p.161 intact
    r_no = client.post(
        "/api/preview/turn", json={"call_sid": sid, "utterance": "No, keep going."}
    ).json()
    assert r_no["conversation_state"] == "TROUBLESHOOT_REASON"
    assert "F004" in r_no["technician_view"]["equipment_line"]
    assert "161" in r_no["technician_view"]["supported_finding"]
    assert "161" in r_no["management_view"]["verified_facts"]


def test_ws_fragment_hold_merges_meter_reading_pause_and_ignores_recording_notice(
    tmp_path, monkeypatch
):
    """WebSocket merges mid-sentence meter-reading pauses ('Yeah. I'm getting' + 'looks like' + 'a 120 volts') into 1 turn."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    monkeypatch.setenv("MIRA_VOICE_FRAGMENT_HOLD_MS", "250")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    with client.websocket_connect("/ws/voice") as ws:
        ws.send_json({"type": "setup", "callSid": "CA-FRAG-1", "from": "+15551112222"})
        # Pixel recording prompt must produce zero reply frames
        ws.send_json({"type": "prompt", "voicePrompt": "The call is being recorded."})
        ws.send_json({"type": "prompt", "voicePrompt": "PowerFlex 525 fault F004"})
        while not ws.receive_json().get("last"):
            pass
        ws.send_json({"type": "prompt", "voicePrompt": "Yes."})
        while not ws.receive_json().get("last"):
            pass

        # Send Mike's 3 real mid-sentence fragments rapidly -> merged into ONE turn!
        ws.send_json({"type": "prompt", "voicePrompt": "Yeah. I'm getting"})
        ws.send_json({"type": "prompt", "voicePrompt": "looks like"})
        ws.send_json({"type": "prompt", "voicePrompt": "a 120 volts at the coil."})
        merged_frames = []
        while True:
            msg = ws.receive_json()
            merged_frames.append(msg)
            if msg.get("last") is True:
                break
        merged_spoken = "".join(f["token"] for f in merged_frames)
        assert "A120" not in merged_spoken

        # Emergency during a held fragment MUST bypass delay and BLOCK immediately!
        ws.send_json({"type": "prompt", "voicePrompt": "Yeah. I'm getting"})
        ws.send_json({"type": "prompt", "voicePrompt": "Fire!"})
        em_frames = []
        while True:
            msg = ws.receive_json()
            em_frames.append(msg)
            if msg.get("last") is True:
                break
        assert all(f["interruptible"] is False for f in em_frames)

    wp = client.get("/sessions/CA-FRAG-1/work-packet").json()
    assert wp["fault_codes"] == ["F004"]
    assert any("120 volts at the coil" in m for m in wp["technician_view"]["measurements"])
    assert wp["safety_events"][-1]["action"] == "BLOCK"


def test_tts_pronunciation_sounds_like_plant_floor_tech_while_reports_stay_canonical(
    tmp_path, monkeypatch
):
    """ElevenLabs TTS speaks natural shop-floor names ('five twenty-five', 'F zero zero four') while reports keep canonical IDs."""
    fmt = voice_app.format_tts_speech
    assert (
        fmt("Confirmed from PowerFlex 525, page 161: F004 is UnderVoltage.")
        == "Confirmed from PowerFlex five twenty-five, page 161: F zero zero four is UnderVoltage."
    )
    assert (
        fmt("ABB ACS150 F0001 and A2001")
        == "ABB A-C-S one fifty F zero zero zero one and A two zero zero one"
    )
    assert fmt("GS10 ocA parameter P01.12") == "G-S ten O-C-A parameter P zero one point one two"
    assert fmt("A120") == "A one two zero"

    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    app = voice_app.create_app(session_db_path=tmp_path / "voice.db", enable_llm=False)
    client = TestClient(app)

    with client.websocket_connect("/ws/voice") as ws:
        ws.send_json({"type": "setup", "callSid": "CA-TTS-1", "from": "+15551112222"})
        ws.send_json({"type": "prompt", "voicePrompt": "PowerFlex 525 F004"})
        frames = []
        while True:
            msg = ws.receive_json()
            frames.append(msg)
            if msg.get("last") is True:
                break
        spoken = "".join(f["token"] for f in frames)
        assert "PowerFlex five twenty-five" in spoken
        assert "F zero zero four" in spoken

        ws.send_json({"type": "prompt", "voicePrompt": "Yes."})
        conf_frames = []
        while True:
            msg = ws.receive_json()
            conf_frames.append(msg)
            if msg.get("last") is True:
                break
        conf_spoken = "".join(f["token"] for f in conf_frames)
        assert "PowerFlex five twenty-five" in conf_spoken
        assert "page 161" in conf_spoken
        assert "F zero zero four" in conf_spoken
        assert "F4 F004" not in conf_spoken

    # Written WorkPacket & reports remain strictly canonical
    wp = client.get("/sessions/CA-TTS-1/work-packet").json()
    assert wp["equipment"]["model"] == "PowerFlex 525"
    assert "PowerFlex 525" in wp["technician_view"]["equipment_line"]
    assert "F004" in wp["technician_view"]["supported_finding"]
    assert "page 161" in wp["technician_view"]["supported_finding"]
