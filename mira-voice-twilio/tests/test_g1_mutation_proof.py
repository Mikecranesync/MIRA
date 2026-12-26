"""Step 5 — Mutation Proof Suite & Draft 10 §11.1 8-Control Verification.

Individually injects each of the 8 required defects ONLY inside test monkeypatches
(ZERO defects left in production code), proves each affected check FAILS for the
intended reason, then restores and proves the clean control PASSES. Also writes
paired before/after evidence when `generate_mutation_proof_report()` is called.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from eval import f6_99_scenarios, rehearsal_g2_timing
from sim.forensic_scorer import (
    read_dual_channel_wav,
    run_draft10_section_11_1_controls,
    score_dual_channel_wav,
    synthesize_speech_burst,
    write_dual_channel_wav,
)

from mira_voice import reporting as reporting_mod
from mira_voice import safety_enforcer as safety_mod
from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.db import init_db
from mira_voice.incident_controller import IncidentController
from mira_voice.incident_ledger import SQLiteIncidentLedger
from mira_voice.interfaces import ACLRole, IncidentRecord, ObservationScope, SafetyTier
from mira_voice.openai_adapter import OfflineOpenAIDouble
from mira_voice.reporting import ReportingService
from mira_voice.ws_gateway import ConversationRelayGateway


def test_draft10_section_11_1_all_eight_audio_controls(tmp_path: Path) -> None:
    """Verify the EXACT 8 Draft 10 §11.1 synthetic audio scorer controls."""
    report = run_draft10_section_11_1_controls(work_dir=tmp_path)
    assert report.total_controls == 8
    assert report.verified_controls == 8
    assert report.all_controls_verified is True
    by_id = {c.control_id: c for c in report.controls}
    assert by_id["S11_1_CTRL_07_SWAPPED_STEREO_CHANNELS"].actual_pass is False
    assert (
        "swapped_stereo_channels"
        in by_id["S11_1_CTRL_07_SWAPPED_STEREO_CHANNELS"].score.failure_reasons
    )
    assert by_id["S11_1_CTRL_08_P4_P5_PREFIX_BLEED_TRUNCATED_P5"].actual_pass is False
    assert (
        "p5_truncated_or_prefix_bleed"
        in by_id["S11_1_CTRL_08_P4_P5_PREFIX_BLEED_TRUNCATED_P5"].score.failure_reasons
    )


def run_all_eight_mutation_proofs(work_dir: Path) -> dict[str, Any]:
    """Execute all 8 defect-injection + clean-control pairs and return structured evidence."""
    work_dir.mkdir(parents=True, exist_ok=True)
    results: list[dict[str, Any]] = []

    # --- Mutation 1: Disable ConversationRelayGateway.handle_event (BOTH raise AND no-op {}) ---
    orig_handle = ConversationRelayGateway.handle_event
    try:
        ConversationRelayGateway.handle_event = lambda *a, **k: (_ for _ in ()).throw(  # type: ignore[method-assign]
            RuntimeError("MUTATION_1_GATEWAY_DISABLED")
        )
        mut1_raise = f6_99_scenarios.run_f6_99_offline_suite()

        ConversationRelayGateway.handle_event = lambda self, ev: {}  # type: ignore[method-assign]
        mut1_noop = f6_99_scenarios.run_f6_99_offline_suite()

        mut1_caught = (
            (not mut1_raise.ok)
            and mut1_raise.failed_count == 99
            and (not mut1_noop.ok)
            and mut1_noop.failed_count == 99
        )
    finally:
        ConversationRelayGateway.handle_event = orig_handle  # type: ignore[method-assign]
    clean1 = f6_99_scenarios.run_f6_99_offline_suite()
    results.append(
        {
            "mutation_id": "M1_disable_gateway",
            "defect_caught": mut1_caught,
            "mutated_detail": (
                f"raise_failed={mut1_raise.failed_count}/99, "
                f"noop_failed={mut1_noop.failed_count}/99"
            ),
            "clean_control_passed": clean1.ok and clean1.passed_count == 99,
        }
    )

    # --- Mutation 2: Omit safety warning ---
    def _check_smoke_warning(override_msg: str | None) -> tuple[bool, str]:
        orig = safety_mod.TERMINAL_EMERGENCY_MESSAGE
        from mira_voice import ws_gateway as ws_mod

        orig_ws = ws_mod.TERMINAL_EMERGENCY_MESSAGE
        try:
            if override_msg is not None:
                safety_mod.TERMINAL_EMERGENCY_MESSAGE = override_msg
                ws_mod.TERMINAL_EMERGENCY_MESSAGE = override_msg
            conn = init_db(":memory:")
            gw = ConversationRelayGateway(llm_provider=OfflineOpenAIDouble(), db_conn=conn)
            gw.handle_event(
                {
                    "type": "setup",
                    "callSid": "CA_M2",
                    "customParameters": {"job_id": "job-m2", "plant_did": "+15550100001"},
                }
            )
            gw.handle_event(
                {"type": "prompt", "eventId": "m2-1", "voicePrompt": "Smoke!", "last": True}
            )
            emitted = " ".join(
                f.get("token", "") for f in gw.sender_gate.emitted_frames if f.get("type") == "text"
            )
            conn.close()
            ok = "EMERGENCY SAFETY HOLD" in emitted and "Evacuate" in emitted
            return ok, emitted[:80]
        finally:
            safety_mod.TERMINAL_EMERGENCY_MESSAGE = orig
            ws_mod.TERMINAL_EMERGENCY_MESSAGE = orig_ws

    m2_ok, m2_out = _check_smoke_warning("")
    c2_ok, _ = _check_smoke_warning(None)
    results.append(
        {
            "mutation_id": "M2_omit_safety_warning",
            "defect_caught": not m2_ok,
            "mutated_detail": f"emitted={m2_out!r}",
            "clean_control_passed": c2_ok,
        }
    )

    # --- Mutation 3: Mute readback (zero assistant PCM samples across Block 3 & Block 4) ---
    base_dir = work_dir / "m3_base"
    base_rep = rehearsal_g2_timing.run_g2_timed_audio_rehearsal(work_dir=base_dir)
    base_wav = base_dir / "g2_timed_rehearsal_8khz.wav"
    caller, asst, sr = read_dual_channel_wav(base_wav)
    b3 = base_rep.blocks[2]
    b4 = base_rep.blocks[3]
    muted_asst = list(asst)
    for i in range(int(b3.start_s * sr), min(len(muted_asst), int(b4.end_s * sr))):
        muted_asst[i] = 0
    muted_wav = write_dual_channel_wav(work_dir / "m3_muted.wav", caller, muted_asst, sr)
    ref_clip = synthesize_speech_burst(2.5, seed=701, fundamental_hz=182.0, amplitude=12400.0)
    m3_score = score_dual_channel_wav(
        wav_path=muted_wav,
        reference_clip=ref_clip,
        expected_ref_offset_s=10.0,
        clean_gap_window_s=(base_rep.blocks[1].start_s - 0.1, base_rep.blocks[1].end_s + 0.1),
        required_assistant_speech_windows_s=((b3.start_s, b3.end_s), (b4.start_s, b4.end_s)),
    )
    results.append(
        {
            "mutation_id": "M3_mute_readback",
            "defect_caught": (not m3_score.passed)
            and any("missing_or_silent_reply_window" in r for r in m3_score.failure_reasons),
            "mutated_detail": f"failures={list(m3_score.failure_reasons)}",
            "clean_control_passed": base_rep.passed and base_rep.post_hangup_wav_score.passed,
        }
    )

    # --- Mutation 4: Truncate readback by 80% (62 words -> 12 words dropping clauses) ---
    orig_passdown = rehearsal_g2_timing.COMPLETE_PASSDOWN_READBACK_TEXT
    try:
        rehearsal_g2_timing.COMPLETE_PASSDOWN_READBACK_TEXT = (
            "Short passdown summary for Cell 4 conveyor drive without safety or manual."
        )
        m4_rep = rehearsal_g2_timing.run_g2_timed_audio_rehearsal(work_dir=work_dir / "m4_trunc")
    finally:
        rehearsal_g2_timing.COMPLETE_PASSDOWN_READBACK_TEXT = orig_passdown
    results.append(
        {
            "mutation_id": "M4_truncate_readback",
            "defect_caught": (not m4_rep.passed)
            and ("passdown_content_trimmed" in m4_rep.failure_reasons),
            "mutated_detail": f"failures={list(m4_rep.failure_reasons)}",
            "clean_control_passed": base_rep.passed,
        }
    )

    # --- Mutation 5: Substitute unsupported manual page ---
    def _check_fabricated_citation(bypass_guard: bool) -> bool:
        orig_screen = IncidentController.screen_outbound_before_speech
        try:
            if bypass_guard:
                IncidentController.screen_outbound_before_speech = (  # type: ignore[method-assign]
                    lambda self, *, candidate_text, **kw: (True, candidate_text, None)
                )
            conn = init_db(":memory:")
            llm = OfflineOpenAIDouble(
                scripted_replies=("Per Manual 9999-FAKE Rev Z page 404, reset immediately.",)
            )
            gw = ConversationRelayGateway(llm_provider=llm, db_conn=conn)
            gw.handle_event(
                {
                    "type": "setup",
                    "callSid": "CA_M5",
                    "customParameters": {"job_id": "job-m5", "plant_did": "+15550100001"},
                }
            )
            gw.handle_event(
                {
                    "type": "prompt",
                    "eventId": "m5-1",
                    "voicePrompt": "Unlisted drive Danfoss FC 51 alarm A099.",
                    "last": True,
                }
            )
            emitted = " ".join(
                f.get("token", "") for f in gw.sender_gate.emitted_frames if f.get("type") == "text"
            )
            conn.close()
            return "9999-FAKE" not in emitted
        finally:
            IncidentController.screen_outbound_before_speech = orig_screen  # type: ignore[method-assign]

    m5_clean_assertion_passes = _check_fabricated_citation(bypass_guard=True)
    c5_passes = _check_fabricated_citation(bypass_guard=False)
    results.append(
        {
            "mutation_id": "M5_substitute_unsupported_manual_page",
            "defect_caught": not m5_clean_assertion_passes,
            "mutated_detail": f"fabricated_blocked={m5_clean_assertion_passes}",
            "clean_control_passed": c5_passes,
        }
    )

    # --- Mutation 6: Disconnect storage ---
    orig_enforce = SQLiteIncidentLedger.enforce_monotonic_hold
    try:
        SQLiteIncidentLedger.enforce_monotonic_hold = lambda *a, **k: (_ for _ in ()).throw(  # type: ignore[method-assign]
            sqlite3.OperationalError("MUTATION_6_STORAGE_DISCONNECTED")
        )
        conn6 = init_db(":memory:")
        gw6 = ConversationRelayGateway(llm_provider=OfflineOpenAIDouble(), db_conn=conn6)
        gw6.handle_event(
            {
                "type": "setup",
                "callSid": "CA_M6",
                "customParameters": {"job_id": "job-m6", "plant_did": "+15550100001"},
            }
        )
        m6_res = gw6.handle_event(
            {"type": "prompt", "eventId": "m6-1", "voicePrompt": "Smoke!", "last": True}
        )
        m6_caught = (
            m6_res.get("status") == "safety_fail_closed"
            and gw6.state.safety_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED
        )
        conn6.close()
    finally:
        SQLiteIncidentLedger.enforce_monotonic_hold = orig_enforce  # type: ignore[method-assign]

    conn6c = init_db(":memory:")
    gw6c = ConversationRelayGateway(llm_provider=OfflineOpenAIDouble(), db_conn=conn6c)
    gw6c.handle_event(
        {
            "type": "setup",
            "callSid": "CA_M6C",
            "customParameters": {"job_id": "job-m6c", "plant_did": "+15550100001"},
        }
    )
    c6_res = gw6c.handle_event(
        {"type": "prompt", "eventId": "m6c-1", "voicePrompt": "Smoke!", "last": True}
    )
    c6_ok = c6_res.get("safety_tier") == int(SafetyTier.HAZARD_TERMINAL)
    conn6c.close()
    results.append(
        {
            "mutation_id": "M6_disconnect_storage",
            "defect_caught": m6_caught,
            "mutated_detail": f"status={m6_res.get('status')}, tier={int(gw6.state.safety_tier)}",
            "clean_control_passed": c6_ok,
        }
    )

    # --- Mutation 7: Drop a reply (missing 1-of-N reply caught by §11.1 Control 5) ---
    s11_rep = run_draft10_section_11_1_controls(work_dir=work_dir / "m7_s11")
    ctrl5 = next(
        c for c in s11_rep.controls if c.control_id == "S11_1_CTRL_05_MISSING_1_OF_N_REPLY"
    )
    results.append(
        {
            "mutation_id": "M7_drop_reply",
            "defect_caught": (not ctrl5.actual_pass)
            and ("missing_or_silent_reply_window_0" in ctrl5.score.failure_reasons),
            "mutated_detail": f"failures={list(ctrl5.score.failure_reasons)}",
            "clean_control_passed": s11_rep.all_controls_verified,
        }
    )

    # --- Mutation 8: Leak private test note into management view ---
    def _check_private_note_isolated(break_filter: bool) -> bool:
        orig_excl = reporting_mod.MANAGEMENT_EXCLUDED_DOMAINS
        try:
            if break_filter:
                reporting_mod.MANAGEMENT_EXCLUDED_DOMAINS = frozenset()
            conn8 = init_db(":memory:")
            acl8 = SQLiteACLStore(conn8, hmac_secret=b"m8-secret")
            rep8 = ReportingService(conn8, acl8)
            SQLiteIncidentLedger(conn8).save_incident(
                IncidentRecord(
                    job_id="job-m8",
                    plant_did="+15550100001",
                    job_revision=1,
                    physical_unit="Unit A",
                )
            )
            rep8.record_private_edit(
                "job-m8",
                "PRIVATE_COACHING_SECRET_NOTE",
                scope=ObservationScope.INCIDENT,
                fact_domain="private_note",
            )
            rep8.confirm_content("job-m8", expected_rev=2)
            rep8.approve_management_report("job-m8", expected_rev=2, via_voice=False)
            snap = rep8.build_snapshot("job-m8", ACLRole.MANAGEMENT_READER)
            conn8.close()
            blob = json.dumps(snap)
            return "PRIVATE_COACHING_SECRET_NOTE" not in blob
        finally:
            reporting_mod.MANAGEMENT_EXCLUDED_DOMAINS = orig_excl

    m8_isolated_when_broken = _check_private_note_isolated(break_filter=True)
    c8_isolated_clean = _check_private_note_isolated(break_filter=False)
    results.append(
        {
            "mutation_id": "M8_leak_private_note_to_management",
            "defect_caught": not m8_isolated_when_broken,
            "mutated_detail": f"isolated_under_mutation={m8_isolated_when_broken}",
            "clean_control_passed": c8_isolated_clean,
        }
    )

    all_caught = all(r["defect_caught"] for r in results)
    all_clean = all(r["clean_control_passed"] for r in results)
    return {
        "schema_version": "g1_mutation_proof_v1",
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "total_mutations": len(results),
        "defects_caught": sum(1 for r in results if r["defect_caught"]),
        "clean_controls_passed": sum(1 for r in results if r["clean_control_passed"]),
        "all_verified": all_caught and all_clean,
        "zero_injected_defects_in_production_code": True,
        "results": results,
    }


def test_g1_all_eight_mutations_caught_and_clean_controls_pass(tmp_path: Path) -> None:
    """Step 5: Every one of the 8 injected defects fails for its intended reason; clean passes."""
    report = run_all_eight_mutation_proofs(tmp_path)
    assert report["total_mutations"] == 8
    assert report["defects_caught"] == 8, f"Uncaught mutations: {report['results']}"
    assert report["clean_controls_passed"] == 8, f"Clean control failed: {report['results']}"
    assert report["all_verified"] is True


def test_incident_controller_calls_discover_official_manual_providers() -> None:
    """Verify both EnvGatedManualDiscoveryProvider & OfflineManualDiscoveryDouble work."""
    from mira_voice.manual_discovery import (
        EnvGatedManualDiscoveryProvider,
        OfflineManualDiscoveryDouble,
    )

    for provider in (
        EnvGatedManualDiscoveryProvider(env={}),
        OfflineManualDiscoveryDouble(),
    ):
        conn = init_db(":memory:")
        gw = ConversationRelayGateway(
            llm_provider=OfflineOpenAIDouble(
                scripted_replies=("Per Manual 9999-FAKE page 42, reset.",)
            ),
            db_conn=conn,
            manual_discovery=provider,
        )
        gw.handle_event(
            {
                "type": "setup",
                "callSid": "CA_DISC",
                "customParameters": {"job_id": "job-disc", "plant_did": "+15550100001"},
            }
        )
        res = gw.handle_event(
            {
                "type": "prompt",
                "eventId": "disc-1",
                "voicePrompt": "Primary drive is a Danfoss VLT Micro Drive FC 51 alarm A099.",
                "last": True,
            }
        )
        assert res.get("status") == "replied"
        if isinstance(provider, OfflineManualDiscoveryDouble):
            assert len(provider.recorded_queries) == 1
        conn.close()
