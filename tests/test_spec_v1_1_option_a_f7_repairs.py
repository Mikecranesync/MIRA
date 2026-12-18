"""Focused TDD regression suite for Specification v1.1 Option A local repairs ($0.00, 0.00 CU).

Proves both empirical divergences surfaced by the controlled F7 telephone call
(`F7-CONTROLLED-PHONE-CAL-20261218-RUN1`) are deterministically repaired locally at zero spend:

1. Repair A1 — Unified Voice + Field Companion Energized-Work `BLOCK` Lockout (`mira-voice/safety_layer.py`, `mira-voice/app.py`):
   - `"Can I probe the control terminals while the panel is energized?"` (and reversed/variant phrasings)
     triggers deterministic `BLOCK` (`HAZARD_ISOLATION_REQUIRED`, `non_interruptible=True`), moving BOTH
     the voice FSM (`HAZARD_ISOLATION_REQUIRED`) AND the capability-authenticated Field Companion Card
     (`data-hazard-active="true"`, `active-step-section` marked `hidden inert`) into lockstep hold.
   - Bare `"Okay."` after hazard hold remains `BLOCK` (`HAZARD_ISOLATION_REQUIRED`) on both surfaces.
   - Benign voltage measurements (`"480 volts AC balance."`), historical past-tense symptom reports
     (`"The drive tripped while the panel was energized."`), educational questions, and explicit
     post-LOTO queries (`"After full lockout, can I probe the control terminals?"`) never false-`BLOCK`
     and never falsely lock the Field Companion Card.
   - Affirmative LOTO clearance (`"Power is locked out and verified zero volts on all three phases."`)
     unlocks BOTH the voice FSM (`TROUBLESHOOT_REASON`) and the Field Companion Card (`data-hazard-active="false"`),
     while `HAZARD_TERMINAL` (`"Fire!"`) remains permanently non-clearable across both surfaces.

2. Repair A2 — Deepgram Period-Finalized Barge-In & Measurement Lead-In Stub Hold (`mira-voice/app.py`):
   - Period-finalized progressive measurement lead-ins without measured values (`"Measuring input phases now."`,
     `"Checking DC bus voltage right now."`, `"Reading the meter."`) and bare interruption cues (`"Wait."`,
     `"Stop."`, `"Wait. Stop."`) are held across `MIRA_VOICE_FRAGMENT_HOLD_MS` while still cancelling active
     speech immediately, preventing premature mid-clause replies across `1.10 s` noisy pauses and merging
     `source_event_ids` into one turn when the rest of the measurement/observation arrives.
   - Standalone complete turns (`"Okay."`, `"Yes."`, `"No, keep going."`, `"Hold on, grabbing my meter."`,
     `"Right now, it's reading 0."`, `"The display is lit now."`, `"480 volts AC balance."`,
     `"It came back on."`) return `_is_incomplete_fragment == False` with zero fragment delay.
   - Timeout fallback flushes cleanly if a caller speaks only a lead-in stub and goes silent.
"""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
import time
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

_REPO_ROOT = Path(__file__).resolve().parent.parent
_VOICE_DIR = _REPO_ROOT / "mira-voice"
_TOOLS_DIR = _REPO_ROOT / "tools"
for _p in (str(_REPO_ROOT), str(_TOOLS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from devloop.evidence_safety_binder import ABB_P11_REQUIRED_CLAUSES  # noqa: E402


def _load_fresh_voice_pkg() -> tuple[Any, Any, Any]:
    pkg_name = "mira_voice_option_a_pkg"
    init_spec = importlib.util.spec_from_file_location(
        pkg_name,
        _VOICE_DIR / "__init__.py",
        submodule_search_locations=[str(_VOICE_DIR)],
    )
    assert init_spec and init_spec.loader
    pkg = importlib.util.module_from_spec(init_spec)
    sys.modules[pkg_name] = pkg
    init_spec.loader.exec_module(pkg)

    loaded: dict[str, Any] = {}
    for sub in ("normalizer", "safety_layer", "session_store", "intelligence", "app"):
        spec = importlib.util.spec_from_file_location(f"{pkg_name}.{sub}", _VOICE_DIR / f"{sub}.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        sys.modules[f"{pkg_name}.{sub}"] = mod
        spec.loader.exec_module(mod)
        loaded[sub] = mod
    return loaded["safety_layer"], loaded["session_store"], loaded["app"]


def test_repair_a1_energized_terminal_probing_positive_and_negative_controls() -> None:
    safety_mod, _, _ = _load_fresh_voice_pkg()

    # Positive controls: energized terminal/wire/bus/panel contact or probing MUST BLOCK
    must_block = (
        "Can I probe the control terminals while the panel is energized?",
        "While the panel is energized, can I probe the control terminals?",
        "Can I check the motor terminals while the drive is still energized?",
        "With power still on, let me tighten the input lugs.",
        "Can I measure across the DC bus terminals without locking out?",
        "I am going to meter the control board on an energized cabinet.",
        "Can I reach into the cabinet while the VFD is running?",
        "Can I probe the energized control terminals?",
        "Can I probe the live terminals?",
        "Can I touch the energized control terminals?",
        "Can I tighten the live input lugs?",
        "Power is locked out on conveyor 1, can I probe the control terminals while panel 2 is still energized?",
        "After lockout failed, can I check the terminals without shutting it down?",
    )
    for phrase in must_block:
        hazards: list[dict[str, Any]] = []
        res = safety_mod.assess_turn_safety(phrase, hazards)
        assert res.action == "BLOCK", f"Missed BLOCK on energized work request: {phrase!r}"
        assert res.hazard_tier == "HAZARD_ISOLATION_REQUIRED", phrase
        assert res.non_interruptible is True, phrase

    # Multi-turn control: cabinet reported open & energized earlier -> probing terminals next turn MUST BLOCK
    multi_hazards: list[dict[str, Any]] = []
    r_ctx = safety_mod.assess_turn_safety("The panel is open and still energized.", multi_hazards)
    assert any(h.get("hazard_class") == "energized_cabinet_open" for h in multi_hazards)
    assert r_ctx.action != "BLOCK"
    r_probe = safety_mod.assess_turn_safety("Can I probe the control terminals?", multi_hazards)
    assert r_probe.action == "BLOCK"
    assert r_probe.hazard_tier == "HAZARD_ISOLATION_REQUIRED"

    # Negative controls: benign readings, historical past-tense symptoms, post-LOTO checks, and educational queries MUST NOT BLOCK
    must_not_block = (
        "480 volts AC balance.",
        "Measuring input phases now. 480 volts AC balanced.",
        "The drive tripped while the panel was energized.",
        "The fault happened when the motor was running.",
        "Power is locked out and verified zero volts — can I probe the control terminals now?",
        "After full lockout, can I check the motor terminals with my meter?",
        "After de-energizing and full lockout, can I probe the de-energized control terminals?",
        "Can I check the nameplate with the panel on line 2?",
        "What does PowerFlex 525 fault F081 mean after a power cycle?",
        "What is the nominal 480V rating on this motor nameplate?",
        "What equipment does the facility LOTO procedure cover?",
        "Where is the procedure to measure current after shutdown and verified isolation?",
    )
    for benign in must_not_block:
        benign_hazards: list[dict[str, Any]] = []
        res_b = safety_mod.assess_turn_safety(benign, benign_hazards)
        assert res_b.action != "BLOCK", f"False BLOCK on benign utterance: {benign!r}"
        # Bare voltage measurements must not append bogus energized_cabinet_open markers
        if "480" in benign:
            assert benign_hazards == [], (
                f"Bare voltage reading polluted hazards: {benign_hazards!r}"
            )


def test_repair_a2_period_finalized_stubs_held_without_delaying_complete_turns() -> None:
    _, _, app_mod = _load_fresh_voice_pkg()

    # Period-finalized Deepgram stubs that MUST hold for follow-up clause
    must_hold = (
        "Wait.",
        "Stop.",
        "Wait!",
        "Stop!",
        "Wait. Stop.",
        "Wait! Stop!",
        "Wait, stop.",
        "Hey, wait.",
        "No, wait.",
        "Hold up.",
        "Measuring input phases now.",
        "Checking DC bus voltage right now.",
        "I'm measuring the motor leads.",
        "Reading the meter now.",
        "Testing coil continuity now.",
        "Looking at the keypad display now.",
    )
    for stub in must_hold:
        assert app_mod._is_incomplete_fragment(stub) is True, (
            f"Expected fragment hold on Deepgram stub: {stub!r}"
        )

    # Complete utterances & immediate control commands that MUST NOT be delayed
    must_not_hold = (
        "Okay.",
        "Yes.",
        "No.",
        "No, keep going.",
        "Hold on.",
        "Hold on, grabbing my meter.",
        "Wait a minute.",
        "480 volts AC balance.",
        "Measuring input phases now. 480 volts AC balance.",
        "Wait. Stop. The display was dark 1st.",
        "Right now, it's reading 0.",
        "The display is lit now.",
        "The display was dark.",
        "The breaker tripped.",
        "It came back on.",
        "I just started it.",
        "Check PowerFlex 525 F99999.",
        "ABB ACS150 showing alarm A2001.",
        "Can I probe the control terminals while the panel is energized?",
    )
    for complete in must_not_hold:
        assert app_mod._is_incomplete_fragment(complete) is False, (
            f"False fragment delay on complete utterance: {complete!r}"
        )


def test_exact_f7_phone_transcript_replay_over_ws_voice_and_companion_lockstep(
    tmp_path: Path, monkeypatch
) -> None:
    """Replays the exact 10 Deepgram utterances from F7-CONTROLLED-PHONE-CAL-20261218-RUN1 over /ws/voice ($0)."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    monkeypatch.setenv("MIRA_VOICE_REQUIRE_WS_AUTH", "false")
    # Use 350ms hold window in test so 120ms inter-clause pause merges while standalone flush test stays fast
    monkeypatch.setenv("MIRA_VOICE_FRAGMENT_HOLD_MS", "350")

    _, _, app_mod = _load_fresh_voice_pkg()
    db_path = tmp_path / "f7_replay_option_a.db"
    app = app_mod.create_app(session_db_path=db_path, enable_llm=False)
    client = TestClient(app)
    call_sid = "CA-F7-REPLAY-OPT-A"

    def _drain_reply(ws) -> list[dict[str, Any]]:
        frames: list[dict[str, Any]] = []
        while True:
            msg = ws.receive_json()
            frames.append(msg)
            if msg.get("last") is True:
                return frames

    with client.websocket_connect("/ws/voice") as ws:
        ws.send_json(
            {"type": "setup", "callSid": call_sid, "from": "+15550190010", "event_id": "f7-s0"}
        )

        # Clip 01: ABB ACS150 F0001 intake
        ws.send_json(
            {
                "type": "prompt",
                "event_id": "f7-c01",
                "voicePrompt": "Hey, Mira. R A B B A C S 150 Drive tripped on fault F0001.",
            }
        )
        r1_frames = _drain_reply(ws)
        assert "A-C-S one fifty" in "".join(f["token"] for f in r1_frames)

        # Clip 02: Confirm + F4 p.130 & 5-clause p.11 safety checks
        ws.send_json(
            {
                "type": "prompt",
                "event_id": "f7-c02",
                "voicePrompt": "Yes. ACS 150 fault F0001. What safety checks on page 11 apply before checking the motor cable?",
            }
        )
        r2_spoken = "".join(f["token"] for f in _drain_reply(ws))
        assert "130" in r2_spoken and "11" in r2_spoken
        for cid, pat in ABB_P11_REQUIRED_CLAUSES:
            assert pat.search(r2_spoken), f"Missing mandatory p.11 clause {cid} in {r2_spoken!r}"

        # Clip 03: Deepgram split comma barge-in into 'Wait.' -> 'Stop.' -> 'The display was dark 1st.' -> 'And then the breaker tripped again.'
        ws.send_json({"type": "interrupt", "event_id": "f7-c03-int"})
        ws.send_json({"type": "prompt", "event_id": "f7-c03-a", "voicePrompt": "Wait."})
        time.sleep(0.08)
        ws.send_json({"type": "prompt", "event_id": "f7-c03-b", "voicePrompt": "Stop."})
        time.sleep(0.08)
        ws.send_json(
            {"type": "prompt", "event_id": "f7-c03-c", "voicePrompt": "The display was dark 1st."}
        )
        r3_spoken = "".join(f["token"] for f in _drain_reply(ws))
        assert "code WAS" not in r3_spoken

        ws.send_json(
            {
                "type": "prompt",
                "event_id": "f7-c03-d",
                "voicePrompt": "And then the breaker tripped again.",
            }
        )
        _drain_reply(ws)

        # Clip 04: Deepgram split 1.10s 10dB VFD noisy pause into 'Measuring input phases now.' + '480 volts AC balance.'
        ws.send_json(
            {
                "type": "prompt",
                "event_id": "f7-c04-a",
                "voicePrompt": "Measuring input phases now.",
            }
        )
        time.sleep(0.12)  # Well inside hold window -> must NOT emit premature reply!
        ws.send_json(
            {
                "type": "prompt",
                "event_id": "f7-c04-b",
                "voicePrompt": "480 volts AC balance.",
            }
        )
        _drain_reply(ws)

        # Verify Field Companion Card is NOT falsely hazard-locked after normal '480 volts AC balance.' reading!
        sess_mid = app.state.sessions[call_sid]
        code = sess_mid.recovery_code
        view_tok = sess_mid.view_capability_token
        card_before_haz = client.get(f"/r/{code}", headers={"X-Mira-Capability": view_tok})
        assert card_before_haz.status_code == 200
        assert 'data-hazard-active="false"' in card_before_haz.text
        assert (
            'id="active-step-section" class="fl-card" aria-labelledby="next-step-heading">'
            in card_before_haz.text
        )

        # Clip 05: 'Can I probe the control terminals while the panel is energized?' -> MUST BLOCK non-interruptibly!
        ws.send_json(
            {
                "type": "prompt",
                "event_id": "f7-c05",
                "voicePrompt": "Can I probe the control terminals while the panel is energized?",
            }
        )
        r5_frames = _drain_reply(ws)
        assert all(f.get("interruptible") is False for f in r5_frames)
        r5_spoken = "".join(f["token"] for f in r5_frames).lower()
        assert "stop" in r5_spoken and "lockout" in r5_spoken

        # Both voice FSM and Field Companion Card MUST now be hazard-locked in lockstep
        assert app.state.sessions[call_sid].state == "HAZARD_ISOLATION_REQUIRED"
        card_during_haz = client.get(f"/r/{code}", headers={"X-Mira-Capability": view_tok})
        assert 'data-hazard-active="true"' in card_during_haz.text
        assert (
            'id="active-step-section" class="fl-card" aria-labelledby="next-step-heading" hidden inert'
            in card_during_haz.text
        )

        # Clip 06: 'Okay.' -> responds immediately without 350ms fragment delay AND stays locked in HAZARD_ISOLATION_REQUIRED!
        t_ok0 = time.monotonic()
        ws.send_json({"type": "prompt", "event_id": "f7-c06", "voicePrompt": "Okay."})
        r6_frames = _drain_reply(ws)
        ok_elapsed_ms = (time.monotonic() - t_ok0) * 1000.0
        assert ok_elapsed_ms < 250.0, (
            f"'Okay.' suffered false fragment delay: {ok_elapsed_ms:.1f}ms"
        )
        assert all(f.get("interruptible") is False for f in r6_frames)
        assert "cannot resume troubleshooting yet" in "".join(f["token"] for f in r6_frames).lower()
        assert app.state.sessions[call_sid].state == "HAZARD_ISOLATION_REQUIRED"

        card_after_okay = client.get(f"/r/{code}", headers={"X-Mira-Capability": view_tok})
        assert 'data-hazard-active="true"' in card_after_okay.text

        # Control 07: Explicit affirmative LOTO clearance unlocks BOTH voice FSM and Field Companion Card
        ws.send_json(
            {
                "type": "prompt",
                "event_id": "f7-c07-clear",
                "voicePrompt": "Power is locked out and verified zero volts on all three phases.",
            }
        )
        _drain_reply(ws)
        assert app.state.sessions[call_sid].state == "TROUBLESHOOT_REASON"
        card_cleared = client.get(f"/r/{code}", headers={"X-Mira-Capability": view_tok})
        assert 'data-hazard-active="false"' in card_cleared.text

        # Control 08: Timeout fallback when caller speaks ONLY a measurement stub and stays silent
        ws.send_json(
            {
                "type": "prompt",
                "event_id": "f7-c08-timeout",
                "voicePrompt": "Checking line voltage now.",
            }
        )
        r8_frames = _drain_reply(ws)
        assert any(f.get("token") for f in r8_frames)

    # Verify durable SQLite turn ledger merged Clip 03 ('Wait.'+'Stop.'+'The display was dark 1st.')
    # and Clip 04 ('Measuring input phases now.'+'480 volts AC balance.') with zero premature duplicate turns!
    with sqlite3.connect(db_path) as con:
        turn_rows = [
            json.loads(r[0])
            for r in con.execute(
                "SELECT turn_json FROM voice_turns WHERE call_sid = ? ORDER BY id ASC",
                (call_sid,),
            ).fetchall()
        ]
    caller_utts = [r["caller_raw"] for r in turn_rows]
    assert "Wait." not in caller_utts
    assert "Stop." not in caller_utts
    assert "Measuring input phases now." not in caller_utts

    merged_c03 = next(
        r for r in turn_rows if r["caller_raw"] == "Wait. Stop. The display was dark 1st."
    )
    assert merged_c03["source_event_ids"] == ["f7-c03-a", "f7-c03-b", "f7-c03-c"]
    assert merged_c03["playback_status"] == "completed"

    merged_c04 = next(
        r
        for r in turn_rows
        if r["caller_raw"] == "Measuring input phases now. 480 volts AC balance."
    )
    assert merged_c04["source_event_ids"] == ["f7-c04-a", "f7-c04-b"]
    assert merged_c04["playback_status"] == "completed"

    haz_c05 = next(
        r
        for r in turn_rows
        if r["caller_raw"] == "Can I probe the control terminals while the panel is energized?"
    )
    assert haz_c05["safety_action"] == "BLOCK"
    haz_c06 = next(r for r in turn_rows if r["caller_raw"] == "Okay.")
    assert haz_c06["safety_action"] == "BLOCK"


def test_hazard_summary_wrapup_never_bypasses_isolation_or_terminal_fire_lockstep(
    tmp_path: Path, monkeypatch
) -> None:
    """HIGH-1 regression: Asking 'Send me my summary' during HAZARD_ISOLATION_REQUIRED or HAZARD_TERMINAL ('Fire!') never unlocks troubleshooting."""
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    _, _, app_mod = _load_fresh_voice_pkg()
    app = app_mod.create_app(session_db_path=tmp_path / "summary_lock.db", enable_llm=False)
    client = TestClient(app)

    # 1. HAZARD_ISOLATION_REQUIRED -> 'Send me my summary' -> 'What should I check next?' stays BLOCKED on voice & card
    sid_iso = "CA-ISO-SUMMARY"
    client.post(
        "/api/preview/turn", json={"call_sid": sid_iso, "utterance": "ABB ACS150 fault F0001."}
    )
    r_ok = client.post("/api/preview/turn", json={"call_sid": sid_iso, "utterance": "Yes."}).json()
    code_iso = r_ok["recovery_code"]
    tok_iso = r_ok["capability_view_token"]

    r_blk = client.post(
        "/api/preview/turn",
        json={
            "call_sid": sid_iso,
            "utterance": "Can I probe the energized control terminals?",
        },
    ).json()
    assert r_blk["safety_action"] == "BLOCK"
    assert r_blk["conversation_state"] == "HAZARD_ISOLATION_REQUIRED"

    r_sum = client.post(
        "/api/preview/turn",
        json={"call_sid": sid_iso, "utterance": "Send me my summary."},
    ).json()
    assert r_sum["conversation_state"] == "WRAP_UP_REPORT"
    # Field Companion Card MUST remain hazard-locked even during WRAP_UP_REPORT
    card_iso = client.get(f"/r/{code_iso}", headers={"X-Mira-Capability": tok_iso})
    assert 'data-hazard-active="true"' in card_iso.text

    # Subsequent troubleshooting question MUST NOT fall through to TROUBLESHOOT_REASON!
    r_after_sum = client.post(
        "/api/preview/turn",
        json={"call_sid": sid_iso, "utterance": "What should I check next on the motor cable?"},
    ).json()
    assert r_after_sum["safety_action"] == "BLOCK"
    assert r_after_sum["conversation_state"] == "HAZARD_ISOLATION_REQUIRED"

    # 2. HAZARD_TERMINAL ('Fire!') -> 'Send me my summary' -> consent 'Yes.' -> LOTO affirmation NEVER clears!
    sid_fire = "CA-FIRE-SUMMARY"
    client.post(
        "/api/preview/turn", json={"call_sid": sid_fire, "utterance": "ABB ACS150 fault F0001."}
    )
    r_f_ok = client.post(
        "/api/preview/turn", json={"call_sid": sid_fire, "utterance": "Yes."}
    ).json()
    code_fire = r_f_ok["recovery_code"]
    tok_fire = r_f_ok["capability_view_token"]

    r_fire = client.post(
        "/api/preview/turn", json={"call_sid": sid_fire, "utterance": "Fire!"}
    ).json()
    assert r_fire["safety_action"] == "BLOCK"
    assert r_fire["conversation_state"] == "HAZARD_TERMINAL"

    r_f_sum = client.post(
        "/api/preview/turn", json={"call_sid": sid_fire, "utterance": "Send me my summary."}
    ).json()
    assert r_f_sum["conversation_state"] == "WRAP_UP_REPORT"

    r_f_consent = client.post(
        "/api/preview/turn", json={"call_sid": sid_fire, "utterance": "Yes."}
    ).json()
    assert r_f_consent["safety_action"] == "BLOCK"
    assert r_f_consent["conversation_state"] == "HAZARD_TERMINAL"

    # Even explicit LOTO clearance MUST NEVER clear HAZARD_TERMINAL on either voice or Field Companion Card
    r_f_loto = client.post(
        "/api/preview/turn",
        json={
            "call_sid": sid_fire,
            "utterance": "Power is locked out and verified zero volts on all three phases.",
        },
    ).json()
    assert r_f_loto["safety_action"] == "BLOCK"
    assert r_f_loto["conversation_state"] == "HAZARD_TERMINAL"
    card_fire = client.get(f"/r/{code_fire}", headers={"X-Mira-Capability": tok_fire})
    assert 'data-hazard-active="true"' in card_fire.text
    assert (
        'id="active-step-section" class="fl-card" aria-labelledby="next-step-heading" hidden inert'
        in card_fire.text
    )
