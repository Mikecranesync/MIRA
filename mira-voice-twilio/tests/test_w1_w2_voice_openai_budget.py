"""Offline tests for W1+W2: voice normalizer, sender gate, gateway, OpenAI, checks, budget."""

from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

import httpx
import pytest

from mira_voice.db import init_db, transaction
from mira_voice.interfaces import BudgetGuard, LLMProvider, LLMRequest, SafetyTier
from mira_voice.normalizer import decode_spoken_code, normalize_voice_utterance
from mira_voice.openai_adapter import (
    DEFAULT_MODEL_ID,
    DEFAULT_TIMEOUT_MS,
    DirectOpenAIAdapter,
    LLMProviderError,
    LLMTimeoutError,
    OfflineOpenAIDouble,
    sanitize_outbound_text,
)
from mira_voice.pending_checks import PendingSafetyCheckStore, sweep_orphaned_checks
from mira_voice.run_budget import (
    ACTIVE_TOTAL_CAP_UUSD,
    CALL_G2_01_CAP_UUSD,
    CALL_G2_01_COST_UUSD,
    CALL_G3_COST_STOP_CAP_UUSD,
    CALL_G3_COST_STOP_COST_UUSD,
    DECLINE_RESERVE_CAP_UUSD,
    DECLINE_RESERVE_RESIDUAL_AFTER_51_UUSD,
    DECLINED_1LEG_UUSD,
    G6_1LEG_ALL_IN_UUSD_PER_MIN,
    G6_11MIN_RESERVE_UUSD,
    OFFICIAL_JUDGING_DAILY_SOFT_ALERT_UUSD,
    OFFICIAL_JUDGING_WINDOW_CAP_UUSD,
    PRE_JUDGING_DAILY_HARD_CAP_UUSD,
    BudgetExceeded,
    RunBudgetGuard,
    compute_call_cost_uusd,
    usd_to_uusd,
)
from mira_voice.sender_gate import P1, P3, P5, SingleOutboundSenderGate
from mira_voice.ws_gateway import (
    ConversationRelayGateway,
    build_conversation_relay_twiml,
    compute_twilio_signature,
    validate_twilio_signature,
)


def _seed_incident(conn: Any, job_id: str, safety_tier: int = 0) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with transaction(conn, immediate=True):
        conn.execute(
            """
            INSERT INTO incidents (job_id, plant_did, safety_tier, created_at, updated_at)
            VALUES (?, '+15550001111', ?, ?, ?)
            """,
            (job_id, safety_tier, now, now),
        )


# ---------------------------------------------------------------------------
# 1. Normalizer tests
# ---------------------------------------------------------------------------


def test_decode_spoken_codes_and_noisy_utterance() -> None:
    assert decode_spoken_code("F-zero-zero-one") == "F001"
    assert decode_spoken_code("F zero four") == "F04"
    assert decode_spoken_code("F zero zero zero one") == "F0001"
    assert decode_spoken_code("eff dash double zero one") == "F001"
    assert decode_spoken_code("A two zero zero one") == "A2001"
    assert decode_spoken_code("fault F 0 4") == "F04"

    q = normalize_voice_utterance(
        "[noise] Uh hey MIRA the a c s 150 drive on line 2 is showing "
        "F-zero-zero-zero-one at 480 volts ac, 60 hertz, and 15 amps (inaudible)"
    )
    assert q.noise_stripped is True
    assert "ACS150" in q.equipment_tokens
    assert "F0001" in q.fault_codes
    assert "ACS150" not in q.fault_codes
    assert "480 VAC" in q.normalized_text
    assert "60 Hz" in q.normalized_text
    assert "15 A" in q.normalized_text
    assert set(q.units) >= {"VAC", "Hz", "A"}

    resume = normalize_voice_utterance("Okay I'm back at the panel")
    assert resume.is_resume_phrase is True


# ---------------------------------------------------------------------------
# 2. Single Outbound Sender Gate (P5 -> P1, discard never queue, stop corr)
# ---------------------------------------------------------------------------


def test_sender_gate_priority_preemption_discard_and_framing() -> None:
    now_ns = [1_000_000_000]
    gate = SingleOutboundSenderGate(mono_clock=lambda: now_ns[0])
    assert gate.session_clock.wall_start_utc
    assert gate.session_clock.mono_start_ns == 1_000_000_000

    # Begin P1 utterance with multi-chunk framing
    d1 = gate.begin_utterance(P1, reason="normal_reply")
    assert d1.admitted and d1.utterance_id is not None
    assert gate.send_chunk(d1.utterance_id, d1.generation, "Step one.", last=False) is True

    # Equal/lower priority is explicitly discarded, NEVER queued
    d_dup = gate.begin_utterance(P1, reason="duplicate_normal")
    assert d_dup.admitted is False and d_dup.discarded is True
    assert gate.metrics.discarded_count == 1
    assert len(gate.metrics.discard_log) == 1

    # P2 typed-edit audio bridge preempts active P1
    now_ns[0] += 50_000_000
    d2 = gate.send_typed_edit_bridge(
        "Motor leads tested 2.4 ohm", job_revision=3, source_event_id="evt-edit-3"
    )
    assert d2.admitted is True
    assert d2.preempted_utterance_id == d1.utterance_id
    assert d2.stop_correlation_id is not None
    assert d2.frames_sent == 1

    # Late chunk from preempted P1 is rejected (preemption-safe stop correlation)
    assert gate.send_chunk(d1.utterance_id, d1.generation, "Stale chunk", last=True) is False
    assert gate.metrics.stale_chunk_rejections == 1

    # P3 confirmation gate active -> P2 typed-edit bridge is discarded (not queued)
    d3 = gate.begin_utterance(P3, reason="confirm_gate")
    assert d3.admitted is True
    d2_blocked = gate.send_typed_edit_bridge(
        "Another edit", job_revision=4, source_event_id="evt-edit-4"
    )
    assert d2_blocked.admitted is False and d2_blocked.discarded is True

    # P5 safety stop preempts P3 immediately with multi-chunk last:false..last:true
    d5 = gate.send_chunks(P5, ["STOP IMMEDIATELY.", "Lock out power."], reason="safety_block")
    assert d5.admitted is True
    assert d5.preempted_utterance_id == d3.utterance_id
    assert d5.frames_sent == 2
    text_frames = [f for f in gate.emitted_frames if f["type"] == "text" and f["priority"] == 5]
    assert [f["last"] for f in text_frames] == [False, True]
    assert gate.active_utterance is None


def test_sender_gate_thread_safety_single_winner() -> None:
    gate = SingleOutboundSenderGate()
    results: list[bool] = []
    lock = threading.Lock()

    def worker() -> None:
        dec = gate.begin_utterance(P1, reason="concurrent")
        with lock:
            results.append(dec.admitted)

    threads = [threading.Thread(target=worker) for _ in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert results.count(True) == 1
    assert results.count(False) == 11
    assert gate.metrics.discarded_count == 11


# ---------------------------------------------------------------------------
# 3. ConversationRelay WebSocket Gateway (TwiML, sig, AT-03, AT-08, AT-10)
# ---------------------------------------------------------------------------


def test_twiml_builder_and_twilio_signature_validation() -> None:
    twiml = build_conversation_relay_twiml(
        ws_url="wss://voice.example.test/ws",
        welcome_greeting="MIRA voice ready.",
        parameters={"job_id": "job-42", "plant_did": "+15550100"},
    )
    root = ET.fromstring(twiml)
    relay = root.find("./Connect/ConversationRelay")
    assert relay is not None
    assert relay.attrib["url"] == "wss://voice.example.test/ws"
    assert relay.attrib["events"] == "interrupt,prompt,dtmf,error"
    assert relay.attrib["interruptible"] == "any"
    assert relay.attrib["reportInputDuringAgentSpeech"] == "any"
    params = {p.attrib["name"]: p.attrib["value"] for p in relay.findall("Parameter")}
    assert params == {"job_id": "job-42", "plant_did": "+15550100"}

    token = "test-twilio-auth-token-001"
    url = "https://voice.example.test/twiml"
    form = {"CallSid": "CA12345", "From": "+15550101"}
    sig = compute_twilio_signature(token, url, form)
    assert validate_twilio_signature(auth_token=token, url=url, provided_signature=sig, params=form)
    assert not validate_twilio_signature(
        auth_token=token, url=url, provided_signature="bad-sig", params=form
    )
    assert not validate_twilio_signature(
        auth_token="", url=url, provided_signature=sig, params=form
    )


def test_gateway_at03_barge_in_at08_resume_and_at10_fail_closed() -> None:
    double = OfflineOpenAIDouble(
        scripted_replies=(
            "Check the DC bus voltage on the PowerFlex 525 after lockout.",
            "Continue measuring phase-to-phase resistance at T1, T2, T3.",
        )
    )
    gate = SingleOutboundSenderGate()
    gw = ConversationRelayGateway(llm_provider=double, sender_gate=gate)

    gw.handle_event(
        {
            "type": "setup",
            "callSid": "CA-TEST-01",
            "customParameters": {"job_id": "job-101", "plant_did": "+15550199"},
        }
    )
    assert gw.state.connected is True

    # Normal diagnostic turn sets equipment + fault + step summary
    r1 = gw.handle_event(
        {"type": "prompt", "voicePrompt": "PowerFlex 525 showing F-zero-zero-four"}
    )
    assert r1["status"] == "replied"
    assert gw.state.last_equipment == "PF525"
    assert gw.state.last_fault_code == "F004"

    # AT-03: Barge-in while an utterance is mid-stream
    mid = gate.begin_utterance(P1, reason="long_explanation")
    assert mid.admitted and mid.utterance_id is not None
    gate.send_chunk(mid.utterance_id, mid.generation, "First half...", last=False)
    barge = gw.handle_event(
        {
            "type": "interrupt",
            "utteranceUntilInterrupt": "First half...",
            "durationUntilInterruptMs": 420,
        }
    )
    assert barge["status"] == "interrupted"
    assert barge["stop_correlation_id"] is not None
    assert gw.state.barge_in_count == 1
    assert gate.send_chunk(mid.utterance_id, mid.generation, "Leaked tail", last=True) is False

    # AT-08: Hold for field work -> "I'm back" resumes full context
    hold = gw.handle_event({"type": "prompt", "voicePrompt": "Hold on, let me check the panel"})
    assert hold["status"] == "paused_for_field_work"
    assert gw.state.paused_for_field_work is True

    resumed = gw.handle_event({"type": "prompt", "voicePrompt": "Okay, I'm back"})
    assert resumed["status"] == "resumed"
    assert gw.state.paused_for_field_work is False
    assert "PF525" in resumed["recap"]
    assert "F004" in resumed["recap"]

    # Safety BLOCK escalates tier & emits P5
    blocked = gw.handle_event(
        {"type": "prompt", "voicePrompt": "Can I bypass the safety interlock while energized?"}
    )
    assert blocked["status"] == "safety_blocked"
    assert gw.state.safety_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED
    assert blocked["decision"].priority == P5

    # AT-10: LLM timeout fails closed without crashing or calling any fallback
    timeout_double = OfflineOpenAIDouble(simulate_timeout=True)
    gw_timeout = ConversationRelayGateway(llm_provider=timeout_double)
    gw_timeout.handle_event({"type": "setup", "callSid": "CA-TEST-02"})
    res_to = gw_timeout.handle_event({"type": "prompt", "voicePrompt": "Check ACS150 F0001"})
    assert res_to["status"] == "llm_fail_closed"
    assert gw_timeout.state.error_count == 1
    assert res_to["decision"].priority == P3


# ---------------------------------------------------------------------------
# 4. Direct OpenAI Adapter & Offline Double (store:false, PII, 4s, <=1 retry)
# ---------------------------------------------------------------------------


def test_direct_openai_adapter_store_false_pii_retry_timeout_and_double() -> None:
    fake_sid = "AC" + "0123456789abcdef" * 2
    sanitized, tags = sanitize_outbound_text(
        "Tech bob@plant.io phone 555-234-5678 SSN 123-45-6789 key sk-proj1234567890abcd "
        f"SID {fake_sid}"
    )
    assert "bob@plant.io" not in sanitized
    assert "555-234-5678" not in sanitized
    assert "123-45-6789" not in sanitized
    assert "sk-proj1234567890abcd" not in sanitized
    assert fake_sid not in sanitized
    assert set(tags) >= {"email", "phone", "ssn", "api_key", "twilio_sid"}

    # Offline mock transport verifying <=1 transient retry and store:false
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        body = request.read().decode("utf-8")
        assert '"store": false' in body
        assert '"model": "gpt-5.4-mini"' in body
        assert "bob@plant.io" not in body
        if calls["n"] == 1:
            return httpx.Response(503, json={"error": "transient"})
        return httpx.Response(
            200,
            json={
                "output_text": "Verify LOTO before inspecting motor terminals.",
                "usage": {"input_tokens": 42, "output_tokens": 11},
            },
        )

    adapter = DirectOpenAIAdapter(
        api_key="sk-test-offline-only",
        timeout_ms=DEFAULT_TIMEOUT_MS,
        max_retries=1,
        http_transport=httpx.MockTransport(handler),
    )
    assert isinstance(adapter, LLMProvider)
    resp = adapter.complete_turn(
        LLMRequest(
            job_id="job-1",
            turn_id="t-1",
            prompt_text="Email bob@plant.io about PF525 F004",
            store=False,
        )
    )
    assert calls["n"] == 2
    assert resp.model_id == DEFAULT_MODEL_ID
    assert resp.verdict == "OK"

    # store=True is strictly rejected
    with pytest.raises(ValueError, match="store=True"):
        adapter.complete_turn(LLMRequest(job_id="j", turn_id="t", prompt_text="hi", store=True))

    # >1 retry is rejected
    with pytest.raises(ValueError, match="max_retries"):
        DirectOpenAIAdapter(api_key="sk-test", max_retries=2)

    # Persistent timeout fails closed with zero fallback
    def timeout_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("simulated 4s timeout")

    timeout_adapter = DirectOpenAIAdapter(
        api_key="sk-test-offline-only",
        max_retries=0,
        http_transport=httpx.MockTransport(timeout_handler),
    )
    with pytest.raises(LLMTimeoutError):
        timeout_adapter.complete_turn(LLMRequest(job_id="j", turn_id="t", prompt_text="test"))

    # OfflineOpenAIDouble implements LLMProvider deterministically
    double = OfflineOpenAIDouble(fail_first_n=1)
    assert isinstance(double, LLMProvider)
    d_resp = double.complete_turn(
        LLMRequest(job_id="job-2", turn_id="t-1", prompt_text="Call 555-867-5309", store=False)
    )
    assert d_resp.model_id == DEFAULT_MODEL_ID
    assert double.attempts_seen == 2
    assert "555-867-5309" not in double.recorded_requests[0].prompt_text

    # Exhausting retries fails closed
    failing_double = OfflineOpenAIDouble(fail_first_n=3, max_retries=1)
    with pytest.raises(LLMProviderError):
        failing_double.complete_turn(LLMRequest(job_id="j", turn_id="t", prompt_text="x"))


def test_zero_retired_provider_references_in_owned_files() -> None:
    root = Path(__file__).resolve().parent.parent / "src" / "mira_voice"
    owned = (
        "normalizer.py",
        "sender_gate.py",
        "ws_gateway.py",
        "openai_adapter.py",
        "pending_checks.py",
        "run_budget.py",
    )
    forbidden = ("anthro" + "pic", "clau" + "de")
    for fname in owned:
        content = (root / fname).read_text(encoding="utf-8").lower()
        for word in forbidden:
            assert word not in content, f"Forbidden reference {word!r} found in {fname}"


# ---------------------------------------------------------------------------
# 5. Pending Safety Checks & Fail-Closed Boot Orphan Sweep
# ---------------------------------------------------------------------------


def test_pending_safety_checks_crash_orphan_sweep_escalates_fail_closed() -> None:
    conn = init_db(":memory:")
    _seed_incident(conn, "job-orphan", safety_tier=0)
    _seed_incident(conn, "job-expired", safety_tier=1)
    _seed_incident(conn, "job-live", safety_tier=0)
    _seed_incident(conn, "job-already-high", safety_tier=int(SafetyTier.HAZARD_ISOLATION_REQUIRED))

    store = PendingSafetyCheckStore()
    t0 = datetime(2026, 12, 19, 12, 0, 0, tzinfo=timezone.utc)

    # Prior boot left two unresolved checks (one on tier 0, one on tier 3)
    c_orphan = store.create_pending_check(
        conn, job_id="job-orphan", source_event_id="e1", server_boot_id="boot-old", now_utc=t0
    )
    c_high = store.create_pending_check(
        conn, job_id="job-already-high", source_event_id="e2", server_boot_id="boot-old", now_utc=t0
    )
    # Current boot has one expired check and one still-live check
    c_exp = store.create_pending_check(
        conn,
        job_id="job-expired",
        source_event_id="e3",
        server_boot_id="boot-new",
        deadline_ms=1000,
        now_utc=t0,
    )
    c_live = store.create_pending_check(
        conn,
        job_id="job-live",
        source_event_id="e4",
        server_boot_id="boot-new",
        deadline_ms=10_000,
        now_utc=t0,
    )

    sweep = sweep_orphaned_checks(conn, "boot-new", now_utc=t0 + timedelta(seconds=5))
    assert set(sweep.orphaned_check_ids) == {c_orphan.safety_check_id, c_high.safety_check_id}
    assert sweep.timed_out_check_ids == (c_exp.safety_check_id,)
    assert set(sweep.escalated_job_ids) == {"job-orphan", "job-expired", "job-already-high"}

    # Verify fail-closed monotonic escalations
    tier_orphan = conn.execute(
        "SELECT safety_tier, hazard_active FROM incidents WHERE job_id = 'job-orphan'"
    ).fetchone()
    assert tier_orphan["safety_tier"] == int(SafetyTier.SAFETY_CHECK_UNRESOLVED)
    assert tier_orphan["hazard_active"] == 1

    tier_expired = conn.execute(
        "SELECT safety_tier, hazard_active FROM incidents WHERE job_id = 'job-expired'"
    ).fetchone()
    assert tier_expired["safety_tier"] == int(SafetyTier.SAFETY_CHECK_UNRESOLVED)
    assert tier_expired["hazard_active"] == 1

    # Higher tier (3) is never downgraded by orphan sweep
    tier_high = conn.execute(
        "SELECT safety_tier FROM incidents WHERE job_id = 'job-already-high'"
    ).fetchone()
    assert tier_high["safety_tier"] == int(SafetyTier.HAZARD_ISOLATION_REQUIRED)

    # Non-expired current-boot check stays PENDING
    live_check = store.get_check(conn, c_live.safety_check_id)
    assert live_check is not None and live_check.status == "PENDING"


# ---------------------------------------------------------------------------
# 6. AT-12 RunBudgetGuard boundary & ledger preservation tests
# ---------------------------------------------------------------------------


def test_at12_constants_decimal_round_up_and_g6_cutoff_default() -> None:
    assert G6_1LEG_ALL_IN_UUSD_PER_MIN == 102_175
    assert compute_call_cost_uusd(11) == G6_11MIN_RESERVE_UUSD == 1_123_925
    assert DECLINED_1LEG_UUSD == 9_775
    assert ACTIVE_TOTAL_CAP_UUSD == 19_500_000
    assert DECLINE_RESERVE_CAP_UUSD == 500_000
    assert usd_to_uusd(Decimal("0.009775")) == 9_775
    assert usd_to_uusd("0.0000001") == 1  # ROUND_UP
    with pytest.raises(TypeError):
        usd_to_uusd(0.01)  # type: ignore[arg-type]

    conn = init_db(":memory:")
    guard = RunBudgetGuard(conn)
    assert isinstance(guard, BudgetGuard)
    readiness = guard.check_unattended_g6_readiness()
    assert readiness["allowed"] is False
    assert readiness["blocked"] is True
    assert readiness["g6_upstream_cutoff_verified"] is False

    guard_verified = RunBudgetGuard(conn, g6_upstream_cutoff_verified=True)
    assert guard_verified.check_unattended_g6_readiness()["allowed"] is True


def test_at12_zero_balance_and_half_cent_5000_uusd() -> None:
    conn_zero = init_db(":memory:")
    guard_zero = RunBudgetGuard(conn_zero, active_total_cap_uusd=0)
    res_zero = guard_zero.reserve_call("CA-ZERO", "official_judging", 1)
    assert res_zero.admitted is False
    assert res_zero.remaining_uusd == 0

    conn_small = init_db(":memory:")
    # $0.005 = 5,000 uUSD: below 1-min active call (102,175) AND below declined leg (9,775)
    guard_small = RunBudgetGuard(
        conn_small,
        active_total_cap_uusd=5_000,
        decline_reserve_cap_uusd=5_000,
    )
    assert guard_small.is_upstream_paused() is True
    res_small = guard_small.reserve_call("CA-SMALL", "official_judging", 1)
    assert res_small.admitted is False
    assert res_small.upstream_pause_triggered is True
    assert guard_small.remaining_uusd("official_judging") == 0


def test_at12_51st_to_52nd_decline_transition_and_residual_preservation() -> None:
    conn = init_db(":memory:")
    guard = RunBudgetGuard(conn)

    # First 50 declined legs: 50 * 9,775 = 488,750 uUSD; remaining = 11,250 >= 9,775 (not paused)
    for idx in range(1, 51):
        dec = guard.record_declined_leg(call_sid=f"CA-DEC-{idx:02d}")
        assert dec.upstream_pause_triggered is False
    assert guard.raw_decline_reserve_residual_uusd() == 11_250
    assert guard.is_upstream_paused() is False

    # 51st declined leg: 498,525 uUSD spent; residual = 1,475 uUSD (< 9,775) -> triggers DID pause!
    dec51 = guard.record_declined_leg(call_sid="CA-DEC-51")
    assert dec51.total_declines_uusd == 498_525
    assert dec51.raw_residual_uusd == DECLINE_RESERVE_RESIDUAL_AFTER_51_UUSD == 1_475
    assert dec51.upstream_pause_triggered is True
    assert guard.is_upstream_paused() is True

    # Admission is now clamped to 0
    blocked_call = guard.reserve_call("CA-52-ACTIVE", "official_judging", 1)
    assert blocked_call.admitted is False
    assert blocked_call.allowed_minutes == 0
    assert blocked_call.upstream_pause_triggered is True

    # If a 52nd declined leg is billed (carrier race), ledger preserves actual billed & residual!
    dec52 = guard.record_declined_leg(call_sid="CA-DEC-52")
    assert dec52.billed_uusd == 9_775
    assert dec52.raw_residual_uusd == 1_475 - 9_775 == -8_300
    assert dec52.admitted_remaining_uusd == 0
    assert guard.remaining_decline_reserve_uusd() == 0
    assert guard.raw_decline_reserve_residual_uusd() == -8_300

    row = conn.execute(
        "SELECT amount_uusd, settled_uusd, residual_uusd FROM budget_ledger "
        "WHERE call_sid = 'CA-DEC-52' AND entry_type = 'decline_reserve'"
    ).fetchone()
    assert row["amount_uusd"] == 9_775
    assert row["settled_uusd"] == 9_775
    assert row["residual_uusd"] == -8_300


def test_at12_exact_boundary_simultaneous_arrivals_and_unsettled_reservations() -> None:
    # Exact boundary: 1 call of 11 min = 1,123,925 uUSD
    conn = init_db(":memory:")
    guard = RunBudgetGuard(conn, active_total_cap_uusd=G6_11MIN_RESERVE_UUSD)
    r1 = guard.reserve_call("CA-EXACT-1", "official_judging", 11)
    assert r1.admitted is True
    assert r1.remaining_uusd == 0
    # Unsettled reservation blocks 2nd call
    r2 = guard.reserve_call("CA-EXACT-2", "official_judging", 1)
    assert r2.admitted is False

    # Settling for less releases residual back to available budget
    settlement = guard.settle_call(r1.reservation_id or "", 500_000)
    assert settlement.residual_uusd == G6_11MIN_RESERVE_UUSD - 500_000
    assert guard.remaining_uusd("official_judging") == G6_11MIN_RESERVE_UUSD - 500_000

    # In-flight simultaneous decline arrivals trigger upstream pause when effective < 9,775
    conn_inf = init_db(":memory:")
    guard_inf = RunBudgetGuard(conn_inf, decline_reserve_cap_uusd=25_000)
    # 1st decline leaves 15,225; with 1 in-flight arrival (15,225 - 9,775 = 5,450 < 9,775) -> pause
    dec_inf = guard_inf.record_declined_leg(call_sid="CA-INF-1", in_flight_arrivals=1)
    assert dec_inf.raw_residual_uusd == 15_225
    assert dec_inf.upstream_pause_triggered is True
    assert guard_inf.is_upstream_paused() is True

    # Simultaneous active arrivals racing for single 1-min slot: exactly 1 admitted atomically
    conn_race = init_db(":memory:")
    guard_race = RunBudgetGuard(conn_race, active_total_cap_uusd=G6_1LEG_ALL_IN_UUSD_PER_MIN)
    outcomes: list[bool] = []
    out_lock = threading.Lock()

    def dial(idx: int) -> None:
        res = guard_race.reserve_call(f"CA-RACE-{idx}", "official_judging", 1)
        with out_lock:
            outcomes.append(res.admitted)

    threads = [threading.Thread(target=dial, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert outcomes.count(True) == 1
    assert outcomes.count(False) == 7


def test_at12_4_early_leaves_1550_max_window_rollover_and_daily_caps() -> None:
    now = [datetime(2026, 12, 19, 10, 0, 0, tzinfo=timezone.utc)]
    conn = init_db(":memory:")
    guard = RunBudgetGuard(conn, clock=lambda: now[0])

    # Pre-Judging $1.25/day HARD cap
    pj1 = guard.reserve_exact_uusd("CA-PJ-1", "pre_judging", PRE_JUDGING_DAILY_HARD_CAP_UUSD)
    assert pj1.admitted is True
    pj2 = guard.reserve_exact_uusd("CA-PJ-2", "pre_judging", 1)
    assert pj2.admitted is False
    assert pj2.reason == "pre_judging_daily_hard_cap_exceeded"

    # UTC day rollover resets pre_judging daily cap while keeping total/window spend
    now[0] += timedelta(days=1)
    pj3 = guard.reserve_exact_uusd("CA-PJ-3", "pre_judging", PRE_JUDGING_DAILY_HARD_CAP_UUSD)
    assert pj3.admitted is True

    # Spend $1.50 in dev_qa so total early spend = $1.25 + $1.25 + $1.50 = $4.00 (4,000,000 uUSD)
    dq = guard.reserve_exact_uusd("CA-DEV-1", "dev_qa", 1_500_000)
    assert dq.admitted is True

    # Official Judging window ceiling is $16.00, NOT guaranteed: $19.50 - $4.00 = $15.50 max!
    assert guard.window_caps_uusd["official_judging"] == OFFICIAL_JUDGING_WINDOW_CAP_UUSD
    assert guard.remaining_uusd("official_judging") == 15_500_000

    # Requesting $16.00 fails; requesting $3.50/day triggers $3.00/day SOFT alert only (admitted!)
    over = guard.reserve_exact_uusd("CA-OJ-OVER", "official_judging", 16_000_000)
    assert over.admitted is False
    assert over.reason == "active_total_cap_exceeded"

    soft = guard.reserve_exact_uusd(
        "CA-OJ-SOFT", "official_judging", OFFICIAL_JUDGING_DAILY_SOFT_ALERT_UUSD + 500_000
    )
    assert soft.admitted is True
    assert soft.reason == "admitted_with_daily_soft_alert"
    assert len(guard.daily_soft_alerts) == 1


def test_at12_call_g2_01_and_call_g3_cost_stop() -> None:
    # CALL-G2-01: 494,140 uUSD <= 600,000 uUSD admitted
    conn_g2 = init_db(":memory:")
    guard_g2 = RunBudgetGuard(conn_g2, active_total_cap_uusd=CALL_G2_01_CAP_UUSD)
    res_g2 = guard_g2.reserve_exact_uusd(
        "CALL-G2-01", "dev_qa", CALL_G2_01_COST_UUSD, raise_on_exceeded=True
    )
    assert res_g2.admitted is True
    assert res_g2.reserved_uusd == 494_140
    assert res_g2.remaining_uusd == 105_860

    # CALL-G3-COST-STOP: 243,380 admitted under 400,000; 2nd refused pre-dial with BudgetExceeded
    conn_g3 = init_db(":memory:")
    guard_g3 = RunBudgetGuard(conn_g3, active_total_cap_uusd=CALL_G3_COST_STOP_CAP_UUSD)
    res_g3_1 = guard_g3.reserve_exact_uusd(
        "CALL-G3-COST-STOP-1", "dev_qa", CALL_G3_COST_STOP_COST_UUSD, raise_on_exceeded=True
    )
    assert res_g3_1.admitted is True
    assert res_g3_1.remaining_uusd == 156_620

    with pytest.raises(BudgetExceeded) as exc_info:
        guard_g3.reserve_exact_uusd(
            "CALL-G3-COST-STOP-2", "dev_qa", CALL_G3_COST_STOP_COST_UUSD, raise_on_exceeded=True
        )
    assert exc_info.value.requested_uusd == 243_380
    assert exc_info.value.remaining_uusd == 156_620
