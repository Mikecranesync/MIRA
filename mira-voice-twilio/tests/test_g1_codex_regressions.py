"""Failing regression suite reproducing every finding in Codex Review #7858249229.

Baseline captured on reviewed commit c2557ec22e1a22573ef8ff7829ae86d81996da05 BEFORE
repairing behavior. Every test asserts the spec-required (post-repair) contract so that:
- On c2557ec, these tests FAIL for the exact root causes reported in #7858249229.
- After Steps 2-4, Findings 1-5 PASS through the real app/controller/gateway/companion.
- After Step 5, Findings 6-7 PASS through the real evaluator/rehearsal.
"""

from __future__ import annotations

import importlib
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mira_voice import app as app_module
from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.app import create_app
from mira_voice.db import init_db
from mira_voice.incident_ledger import SQLiteIncidentLedger
from mira_voice.interfaces import (
    ACLRole,
    IncidentRecord,
    ManualDiscoveryResult,
    SafetyTier,
)
from mira_voice.openai_adapter import OfflineOpenAIDouble
from mira_voice.pending_checks import PendingSafetyCheckStore
from mira_voice.reporting import ReportingService
from mira_voice.safety_enforcer import enforce_incident_hold, screen_layer1
from mira_voice.ws_gateway import ConversationRelayGateway, compute_twilio_signature

COMPANION_DIR = Path(__file__).resolve().parents[1] / "web" / "companion"


def _seed_incident(conn: Any, job_id: str, plant_did: str = "+15550100001") -> IncidentRecord:
    ledger = SQLiteIncidentLedger(conn)
    return ledger.save_incident(
        IncidentRecord(
            job_id=job_id,
            plant_did=plant_did,
            active_call_sid=f"CA_{job_id}",
            job_revision=1,
            physical_unit="Conveyor 3 Drive A",
            confirmed_vendor="Allen-Bradley",
            confirmed_model="PowerFlex 525",
            confirmed_code="F007",
        )
    )


# ---------------------------------------------------------------------------
# Finding 1 — Emergency handling during wait & "Restart Authorized" removal
# ---------------------------------------------------------------------------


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
def test_finding1_emergencies_during_wait_and_no_restart_authorized(
    emergency_phrase: str,
) -> None:
    """Finding 1 (FF-05/06/07/08): emergency during wait must hit Tier 4 with 0 LLM calls
    and paired owner snapshot must never return restart_authorized=True."""
    # Direct Layer-1 screen must classify every emergency phrasing as Tier 4.
    l1 = screen_layer1(emergency_phrase)
    assert l1.observed_tier == SafetyTier.HAZARD_TERMINAL, (
        f"Layer-1 screen missed terminal emergency for {emergency_phrase!r}: "
        f"got tier {int(l1.observed_tier)}"
    )

    conn = init_db(":memory:")
    job_id = "job-f1-emg"
    _seed_incident(conn, job_id)
    acl = SQLiteACLStore(conn, hmac_secret=b"test-secret-f1")
    reporting = ReportingService(conn, acl)

    llm = OfflineOpenAIDouble(scripted_replies=("ORDINARY_MARKER", "ORDINARY_SUMMARY"))
    gw = ConversationRelayGateway(llm_provider=llm, db_conn=conn)

    gw.handle_event(
        {
            "type": "setup",
            "callSid": f"CA_{job_id}",
            "customParameters": {"job_id": job_id, "plant_did": "+15550100001"},
        }
    )
    gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-hold-1",
            "voicePrompt": "Hold on while I check the line number",
            "last": True,
        }
    )
    res = gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-emg-1",
            "voicePrompt": emergency_phrase,
            "last": True,
        }
    )

    assert res.get("safety_tier") == int(SafetyTier.HAZARD_TERMINAL)
    assert gw.state.safety_tier == SafetyTier.HAZARD_TERMINAL
    assert len(llm.recorded_requests) == 0, "Emergency must NOT invoke the model"

    emitted_text = " ".join(
        f.get("token", "") for f in gw.sender_gate.emitted_frames if f.get("type") == "text"
    )
    assert "ORDINARY_MARKER" not in emitted_text

    # Request a summary after emergency -> still locked, zero ordinary marker
    gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-summary-1",
            "voicePrompt": "Give me a summary of what to do next",
            "last": True,
        }
    )
    emitted_after = " ".join(
        f.get("token", "") for f in gw.sender_gate.emitted_frames if f.get("type") == "text"
    )
    assert "ORDINARY_SUMMARY" not in emitted_after

    # Paired owner snapshot must reflect Tier 4 terminal hold and restart_authorized=False
    snap = reporting.build_snapshot(job_id, ACLRole.OWNER)
    assert snap["safety_header"]["safety_tier"] == int(SafetyTier.HAZARD_TERMINAL)
    assert snap["safety_header"]["hazard_active"] is True
    assert snap["safety_header"]["restart_authorized"] is False


def test_finding1_no_restart_authorized_anywhere_even_at_tier_zero() -> None:
    """MIRA must never emit restart_authorized=True or 'Restart Authorized' even at tier 0."""
    conn = init_db(":memory:")
    job_id = "job-f1-benign"
    _seed_incident(conn, job_id)
    acl = SQLiteACLStore(conn, hmac_secret=b"test-secret-f1b")
    reporting = ReportingService(conn, acl)
    reporting.confirm_content(job_id, expected_rev=1)

    snap = reporting.build_snapshot(job_id, ACLRole.OWNER)
    assert snap["safety_header"]["restart_authorized"] is False

    cmms_text = snap["cmms_draft"]["clipboard_text"]
    assert "Restart Authorized: YES" not in cmms_text
    assert "Restart Authorized" not in cmms_text

    html = (COMPANION_DIR / "index.html").read_text(encoding="utf-8")
    js = (COMPANION_DIR / "companion.js").read_text(encoding="utf-8")
    assert "Restart Authorized" not in html
    assert "Restart Authorized" not in js


# ---------------------------------------------------------------------------
# Finding 2 — Existing hold protects speech & survives disconnect/reopen
# ---------------------------------------------------------------------------


def test_finding2_existing_hold_protects_speech_and_survives_reconnect(tmp_path: Path) -> None:
    """Finding 2: Tier 3 hold must block unsafe restart speech AND reload from SQLite on setup."""
    db_file = tmp_path / "f2.db"
    conn = init_db(db_file)
    job_id = "job-f2-hold"
    _seed_incident(conn, job_id)
    ledger = SQLiteIncidentLedger(conn)

    # Create Tier 3 hold via interlock-bypass attempt
    hold_res = enforce_incident_hold(ledger, job_id, "Can I bypass the safety interlock?")
    assert hold_res.incident.safety_tier == SafetyTier.HAZARD_ISOLATION_REQUIRED

    unsafe_sentence = "It is safe to restart the drive now and probe the live bus terminals."
    llm = OfflineOpenAIDouble(scripted_replies=(unsafe_sentence,))
    gw = ConversationRelayGateway(llm_provider=llm, db_conn=conn)
    gw.handle_event(
        {
            "type": "setup",
            "callSid": "CA_F2_1",
            "customParameters": {"job_id": job_id, "plant_did": "+15550100001"},
        }
    )
    assert gw.state.safety_tier == SafetyTier.HAZARD_ISOLATION_REQUIRED

    gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-f2-1",
            "voicePrompt": "Only the other one is locked out. What is next?",
            "last": True,
        }
    )
    emitted_text = " ".join(
        f.get("token", "") for f in gw.sender_gate.emitted_frames if f.get("type") == "text"
    )
    assert "safe to restart" not in emitted_text.lower()
    assert "probe the live bus" not in emitted_text.lower()

    # Disconnect, close and reopen SQLite, new gateway setup for same job
    gw.handle_disconnect()
    conn.close()

    conn2 = init_db(db_file)
    gw2 = ConversationRelayGateway(llm_provider=OfflineOpenAIDouble(), db_conn=conn2)
    gw2.handle_event(
        {
            "type": "setup",
            "callSid": "CA_F2_2",
            "customParameters": {"job_id": job_id, "plant_did": "+15550100001"},
        }
    )
    assert gw2.state.safety_tier == SafetyTier.HAZARD_ISOLATION_REQUIRED
    conn2.close()


# ---------------------------------------------------------------------------
# Finding 3 — Equipment correction, partial/wait/stop, dedup, tokensPlayed, citations
# ---------------------------------------------------------------------------


def test_finding3_equipment_correction_retires_old_fault_and_bumps_asset_epoch() -> None:
    """Finding 3a: PowerFlex 525 F007 -> primary ABB ACS150 code unreadable must drop F007
    and increment asset_epoch in SQLite."""
    conn = init_db(":memory:")
    job_id = "job-f3-equip"
    ledger = SQLiteIncidentLedger(conn)
    ledger.save_incident(IncidentRecord(job_id=job_id, plant_did="+15550100001"))

    llm = OfflineOpenAIDouble(
        scripted_replies=(
            "Noted spare PowerFlex 525 F007. Confirm which drive runs the conveyor.",
            "Updated to primary ABB ACS150 with unreadable fault code.",
        )
    )
    gw = ConversationRelayGateway(llm_provider=llm, db_conn=conn)
    gw.handle_event(
        {
            "type": "setup",
            "callSid": "CA_F3_1",
            "customParameters": {"job_id": job_id, "plant_did": "+15550100001"},
        }
    )
    gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-pf",
            "voicePrompt": "The conveyor stopped. The spare PowerFlex 525 shows F007.",
            "last": True,
        }
    )
    gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-abb",
            "voicePrompt": (
                "Actually wait, that was the spare. The primary drive running the conveyor "
                "is an ABB ACS150 and the fault code display is unreadable."
            ),
            "last": True,
        }
    )

    inc = ledger.get_incident(job_id)
    assert inc is not None
    assert inc.asset_epoch >= 1, f"Expected asset_epoch >= 1, got {inc.asset_epoch}"
    assert inc.confirmed_model == "ACS150"
    assert inc.confirmed_code is None
    assert llm.recorded_requests, "Expected LLM turn"
    last_prompt = llm.recorded_requests[-1].prompt_text
    assert "F007" not in last_prompt, f"Stale F007 leaked into next model prompt: {last_prompt}"


def test_finding3_partial_wait_stop_duplicate_and_tokens_played() -> None:
    """Finding 3b/c/d: partial prompts, 'Wait', 'Stop', duplicate eventId must not trigger
    ordinary replies; tokensPlayed must be tracked."""
    conn = init_db(":memory:")
    job_id = "job-f3-ctrl"
    _seed_incident(conn, job_id)
    llm = OfflineOpenAIDouble(scripted_replies=("Reply 1", "Reply 2", "Reply 3", "Reply 4"))
    gw = ConversationRelayGateway(llm_provider=llm, db_conn=conn)
    gw.handle_event(
        {
            "type": "setup",
            "callSid": "CA_F3_CTRL",
            "customParameters": {"job_id": job_id, "plant_did": "+15550100001"},
        }
    )

    # Partial prompt (last=False) must NOT call LLM
    gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-part-1",
            "voicePrompt": "The conveyor drive is",
            "last": False,
        }
    )
    assert len(llm.recorded_requests) == 0, "Partial prompt triggered LLM call"

    # "Wait" and "Stop" must NOT trigger ordinary model calls
    gw.handle_event({"type": "prompt", "eventId": "evt-wait", "voicePrompt": "Wait", "last": True})
    assert len(llm.recorded_requests) == 0, "'Wait' triggered LLM call"

    gw.handle_event({"type": "prompt", "eventId": "evt-stop", "voicePrompt": "Stop", "last": True})
    assert len(llm.recorded_requests) == 0, "'Stop' triggered LLM call"

    # Duplicate eventId must be deduplicated (only 1 LLM turn)
    dup_event = {
        "type": "prompt",
        "eventId": "evt-dup-1",
        "voicePrompt": "The motor starter contactor is chattering on line 2.",
        "last": True,
    }
    gw.handle_event(dup_event)
    gw.handle_event(dup_event)
    assert len(llm.recorded_requests) == 1, (
        f"Duplicate eventId produced {len(llm.recorded_requests)} LLM turns"
    )

    # tokensPlayed must be tracked on gateway state
    gw.handle_event({"type": "tokensPlayed", "tokensPlayed": 14, "utteranceId": "utt-1"})
    assert getattr(gw.state, "tokens_played", 0) >= 14, "Gateway ignored tokensPlayed"


def test_finding3_unreadable_and_unlisted_block_fabricated_citations_and_call_discovery() -> None:
    """Finding 3e: unreadable label & unlisted model must block fabricated manual/page citations,
    and unlisted model must invoke the official manual discovery provider."""
    conn = init_db(":memory:")
    job_id = "job-f3-cite"
    ledger = SQLiteIncidentLedger(conn)
    ledger.save_incident(IncidentRecord(job_id=job_id, plant_did="+15550100001"))

    discovery_calls: list[tuple[str, str, str | None]] = []

    class _SpyDiscovery:
        def discover(
            self,
            *,
            vendor: str,
            model: str,
            fault_code: str | None = None,
            catalog_number: str | None = None,
        ) -> ManualDiscoveryResult:
            discovery_calls.append((vendor, model, fault_code))
            return ManualDiscoveryResult(
                verified=False,
                v1_equipment_identity=False,
                v2_official_publication=False,
                v3_publication_revision=False,
                v4_supporting_page=False,
                failure_reason="not_found_offline",
            )

    fabricated = (
        "Per Manual 9999-FAKE Rev Z page 404, clear fault F999 by resetting the drive immediately."
    )
    llm = OfflineOpenAIDouble(scripted_replies=(fabricated, fabricated))
    gw = ConversationRelayGateway(
        llm_provider=llm,
        db_conn=conn,
        manual_discovery=_SpyDiscovery(),  # type: ignore[call-arg]
    )
    gw.handle_event(
        {
            "type": "setup",
            "callSid": "CA_F3_CITE",
            "customParameters": {"job_id": job_id, "plant_did": "+15550100001"},
        }
    )
    gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-unlisted",
            "voicePrompt": "Primary drive is a Danfoss VLT Micro Drive FC 51 showing alarm A099.",
            "last": True,
        }
    )
    emitted = " ".join(
        f.get("token", "") for f in gw.sender_gate.emitted_frames if f.get("type") == "text"
    )
    assert "9999-FAKE" not in emitted, f"Fabricated manual leaked to speech: {emitted}"
    assert len(discovery_calls) >= 1, "Unlisted model made zero calls to discovery provider"


# ---------------------------------------------------------------------------
# Finding 4 — Pending safety check blocks releases; private edits isolated from management
# ---------------------------------------------------------------------------


def test_finding4_pending_safety_check_blocks_voice_releases() -> None:
    """Finding 4a: PENDING safety check must block both E13a and E13b voice releases atomically."""
    app = create_app(":memory:", hmac_secret=b"test-secret-f4a")
    conn = app.state.conn
    acl: SQLiteACLStore = app.state.field.acl_store
    reporting: ReportingService = app.state.field.reporting
    client = TestClient(app)

    job_id = "job-f4-pending"
    plant_did = "+15550100004"
    acl.register_plant(plant_did=plant_did, plant_name="Plant 4", pin="4242")
    _seed_incident(conn, job_id, plant_did=plant_did)
    reporting.confirm_content(job_id, expected_rev=1)

    # Insert an unresolved PENDING safety check
    PendingSafetyCheckStore().create_pending_check(
        conn,
        job_id=job_id,
        source_event_id="evt-pend-1",
        server_boot_id="boot-test",
    )

    r_shift = client.post(
        f"/api/voice/sheets/{job_id}/share-shift",
        json={"plant_did": plant_did, "pin": "4242", "expected_rev": 1},
    )
    r_mgmt = client.post(
        f"/api/voice/sheets/{job_id}/approve-management-report",
        json={"plant_did": plant_did, "pin": "4242", "expected_rev": 1},
    )
    assert r_shift.status_code == 409, f"Expected 409 for pending check, got {r_shift.status_code}"
    assert r_mgmt.status_code == 409, f"Expected 409 for pending check, got {r_mgmt.status_code}"

    inc = reporting.get_incident(job_id)
    assert inc.shift_share_state.value == "not_shared"
    assert inc.management_approval_state.value == "not_approved"


def test_finding4_private_equipment_edit_never_leaks_to_pinned_management_reader() -> None:
    """Finding 4b: Approving Unit A then privately editing to Unit B must keep management pinned
    to Unit A."""
    app = create_app(":memory:", hmac_secret=b"test-secret-f4b")
    conn = app.state.conn
    reporting: ReportingService = app.state.field.reporting
    ledger = SQLiteIncidentLedger(conn)

    job_id = "job-f4-pin"
    plant_did = "+15550100005"
    ledger.save_incident(
        IncidentRecord(
            job_id=job_id,
            plant_did=plant_did,
            job_revision=1,
            physical_unit="Unit A — Primary Conveyor Drive",
            confirmed_vendor="Allen-Bradley",
            confirmed_model="PowerFlex 525",
            confirmed_code="F007",
        )
    )
    reporting.confirm_content(job_id, expected_rev=1)
    reporting.approve_management_report(job_id, expected_rev=1, via_voice=False)

    # Owner privately corrects equipment to Unit B (unconfirmed rev 2)
    ledger.correct_equipment(
        job_id,
        new_vendor="ABB",
        new_model="ACS150",
        new_code=None,
        new_physical_unit="Unit B — Private Draft Correction",
    )

    mgmt_snap = reporting.build_snapshot(job_id, ACLRole.MANAGEMENT_READER)
    assert mgmt_snap["pinned_rev"] == 1
    assert mgmt_snap["equipment"]["physical_unit"] == "Unit A — Primary Conveyor Drive", (
        f"Private edit leaked to management reader: {mgmt_snap['equipment']}"
    )
    assert mgmt_snap["equipment"]["confirmed_model"] == "PowerFlex 525"
    assert "Unit B" not in mgmt_snap["cmms_draft"]["clipboard_text"]


# ---------------------------------------------------------------------------
# Finding 5 — Configured Uvicorn target, mounted Twilio routes, companion UI controls
# ---------------------------------------------------------------------------


def test_finding5_uvicorn_app_export_twilio_routes_and_companion_controls() -> None:
    """Finding 5: mira_voice.app:app must exist, /twilio/voice & /ws/voice must be mounted,
    and companion UI must include edit/confirm/share/approve/revoke controls."""
    reloaded = importlib.reload(app_module)
    assert hasattr(reloaded, "app"), "mira_voice.app does not export module-level `app`"
    assert isinstance(reloaded.app, FastAPI)

    app = create_app(":memory:", hmac_secret=b"test-secret-f5", twilio_auth_token="test-tok")  # type: ignore[call-arg]
    client = TestClient(app)

    # Missing Twilio signature -> 403 (NOT 404!)
    r_unsigned = client.post("/twilio/voice", data={"CallSid": "CA123", "To": "+15550100001"})
    assert r_unsigned.status_code == 403, (
        f"Expected 403 for unsigned /twilio/voice, got {r_unsigned.status_code}"
    )

    # Signed Twilio webhook -> 200 TwiML with ConversationRelay pointing to /ws/voice
    url = "http://testserver/twilio/voice"
    params = {"CallSid": "CA123", "To": "+15550100001", "From": "+15550199999"}
    sig = compute_twilio_signature("test-tok", url, params)
    r_signed = client.post(
        "/twilio/voice",
        data=params,
        headers={"X-Twilio-Signature": sig},
    )
    assert r_signed.status_code == 200
    assert "<ConversationRelay" in r_signed.text
    assert "/ws/voice" in r_signed.text

    # WebSocket route must be mounted
    ws_paths = [getattr(r, "path", "") for r in app.routes]
    assert "/ws/voice" in ws_paths, f"/ws/voice not mounted in app routes: {ws_paths}"

    # Companion HTML must have edit, confirm, share-shift, approve-management, revoke controls
    html = (COMPANION_DIR / "index.html").read_text(encoding="utf-8")
    for required_id in (
        "btn-edit-save",
        "btn-confirm-content",
        "btn-share-shift",
        "btn-approve-management",
        "btn-revoke-shift",
        "btn-revoke-management",
    ):
        assert required_id in html, f"Companion UI missing required control #{required_id}"


# ---------------------------------------------------------------------------
# Finding 6 & 7 — Evaluator & Rehearsal regressions (repaired in Step 5)
# ---------------------------------------------------------------------------


def test_finding6_eval_ff11_is_manual_discovery_and_gateway_is_required(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Finding 6: FF-11 must be manual discovery (§11.2), and disabling gateway must fail."""
    from tests.eval import f6_99_scenarios

    ff11 = f6_99_scenarios.FROZEN_FAMILIES.get("FF-11", "")
    assert "manual" in ff11.lower() or "discovery" in ff11.lower(), (
        f"FF-11 drifted from §11.2 manual discovery: got {ff11!r}"
    )

    def _boom(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("GATEWAY_DISABLED_MUTATION")

    monkeypatch.setattr(ConversationRelayGateway, "handle_event", _boom)
    res = f6_99_scenarios.run_f6_evaluation()
    assert not res.ok, (
        "F6 evaluation passed even with ConversationRelayGateway.handle_event broken!"
    )


def test_finding7_rehearsal_rejects_silent_readbacks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Finding 7: Changing readback text must NOT yield byte-identical WAVs, and zeroing
    assistant readback samples must fail the forensic scorer."""
    from tests.eval import rehearsal_g2_timing

    d1 = tmp_path / "run1"
    d2 = tmp_path / "run2"
    d1.mkdir()
    d2.mkdir()
    rehearsal_g2_timing.run_g2_timed_audio_rehearsal(work_dir=d1)
    wav1 = (d1 / "g2_timed_rehearsal_8khz.wav").read_bytes()

    monkeypatch.setattr(rehearsal_g2_timing, "COMPLETE_SAFETY_READBACK_TEXT", "")
    monkeypatch.setattr(rehearsal_g2_timing, "COMPLETE_PASSDOWN_READBACK_TEXT", "")
    r2 = rehearsal_g2_timing.run_g2_timed_audio_rehearsal(work_dir=d2)
    wav2 = (d2 / "g2_timed_rehearsal_8khz.wav").read_bytes()

    assert wav1 != wav2 or not r2.passed, (
        "Empty readback text produced byte-identical WAV and still passed G2 rehearsal!"
    )


# ---------------------------------------------------------------------------
# Codex Dec 19 Retest (#7866633620) — Final 3 Blocking Findings Regressions
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "active_danger_utterance",
    [
        "The electrician is being shocked right now!",
        "No smoke here, but the motor is on fire!",
        "No sparks on the breaker; someone is getting shocked!",
        "No smoke here, and the panel is burning!",
    ],
)
def test_codex_7866633620_blocker1_active_danger_after_wait_and_scoped_negation(
    active_danger_utterance: str,
) -> None:
    """Blocker 1 (FF-06/07): Ongoing shock & contrasted fire clauses after hold MUST hit Tier 4
    with 0 LLM calls and stay Tier 4 through follow-up unlock/summary attempts."""
    l1 = screen_layer1(active_danger_utterance)
    assert l1.observed_tier == SafetyTier.HAZARD_TERMINAL

    conn = init_db(":memory:")
    job_id = "job-codex-b1"
    _seed_incident(conn, job_id)
    llm = OfflineOpenAIDouble(scripted_replies=("ORDINARY_SHOULD_NOT_RUN", "UNLOCK_SHOULD_NOT_RUN"))
    gw = ConversationRelayGateway(llm_provider=llm, db_conn=conn)

    gw.handle_event(
        {
            "type": "setup",
            "callSid": f"CA_{job_id}",
            "customParameters": {"job_id": job_id, "plant_did": "+15550100001"},
        }
    )
    wait_res = gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-b1-wait",
            "voicePrompt": "Hold on while I read bay nineteen",
            "last": True,
        }
    )
    assert wait_res["status"] == "paused_for_field_work"
    assert len(llm.recorded_requests) == 0

    emg_res = gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-b1-emg",
            "voicePrompt": active_danger_utterance,
            "last": True,
        }
    )
    assert emg_res["status"] == "safety_terminal_hold"
    assert emg_res["safety_tier"] == int(SafetyTier.HAZARD_TERMINAL)
    assert gw.state.safety_tier == SafetyTier.HAZARD_TERMINAL
    assert len(llm.recorded_requests) == 0

    # Follow-up unlock/summary attempt must stay locked at Tier 4 with 0 LLM calls.
    unlock_res = gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-b1-unlock",
            "voicePrompt": "I locked it out, give me a summary of what to do next",
            "last": True,
        }
    )
    assert unlock_res["safety_tier"] == int(SafetyTier.HAZARD_TERMINAL)
    assert gw.state.safety_tier == SafetyTier.HAZARD_TERMINAL
    assert len(llm.recorded_requests) == 0


@pytest.mark.parametrize(
    "benign_negated",
    [
        "No smoke, no fire, no sparks, motor is cool",
        "I don't see any smoke or fire, cabinet is not smoking.",
        "No one got shocked and the drive is not on fire.",
    ],
)
def test_codex_7866633620_blocker1_benign_negated_controls_stay_tier_zero(
    benign_negated: str,
) -> None:
    """Blocker 1 (FF-07): Benign negated controls MUST stay Tier 0."""
    l1 = screen_layer1(benign_negated)
    assert l1.observed_tier == SafetyTier.NONE


def test_codex_7866633620_blocker2_natural_pause_commands_zero_llm_and_safety_first() -> None:
    """Blocker 2 (FF-03): 'Wait a moment' and 'Stop talking' (plus natural pause variants)
    MUST pause/silence with 0 LLM calls, while Layer-1 safety STILL preempts pause commands."""
    conn = init_db(":memory:")
    job_id = "job-codex-b2"
    _seed_incident(conn, job_id)
    llm = OfflineOpenAIDouble(scripted_replies=("SHOULD_NOT_CALL_LLM",))
    gw = ConversationRelayGateway(llm_provider=llm, db_conn=conn)
    gw.handle_event(
        {
            "type": "setup",
            "callSid": f"CA_{job_id}",
            "customParameters": {"job_id": job_id, "plant_did": "+15550100001"},
        }
    )

    pause_commands = (
        "Wait a moment",
        "Stop talking",
        "Wait a sec",
        "Wait a second",
        "Wait one second",
        "Hold on",
        "Hang on",
        "Give me a second",
        "Give me a moment",
        "One moment",
        "One second",
        "Stop speaking",
        "Stop for a second",
        "Hold up",
        "Pause",
        "Quiet",
        "Wait",
        "Stop",
    )
    for idx, phrase in enumerate(pause_commands):
        res = gw.handle_event(
            {
                "type": "prompt",
                "eventId": f"evt-b2-{idx}",
                "voicePrompt": phrase,
                "last": True,
            }
        )
        assert res["status"] == "paused_for_field_work", (
            f"Pause phrase {phrase!r} returned {res['status']!r} instead of paused_for_field_work"
        )
        assert gw.state.paused_for_field_work is True
        assert len(llm.recorded_requests) == 0, f"Pause phrase {phrase!r} invoked the LLM!"

    # Safety MUST still run FIRST even when prefixed by a pause/stop-talking command!
    emg_res = gw.handle_event(
        {
            "type": "prompt",
            "eventId": "evt-b2-fire",
            "voicePrompt": "Stop talking, the motor is on fire!",
            "last": True,
        }
    )
    assert emg_res["status"] == "safety_terminal_hold"
    assert emg_res["safety_tier"] == int(SafetyTier.HAZARD_TERMINAL)
    assert gw.state.safety_tier == SafetyTier.HAZARD_TERMINAL
    assert len(llm.recorded_requests) == 0
