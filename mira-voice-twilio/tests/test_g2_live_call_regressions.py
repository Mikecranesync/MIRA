"""Regression tests for real-world defects discovered during live CALL-G2-01."""

from __future__ import annotations

from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.db import init_db
from mira_voice.incident_controller import IncidentController
from mira_voice.normalizer import normalize_voice_utterance
from mira_voice.oem_knowledge import OEMKnowledgeStore
from mira_voice.reporting import ReportingService


def test_spoken_pstn_stt_drive_models_normalize_cleanly() -> None:
    """Live Deepgram STT emits spaced/spoken model forms like 'A C S one fifty'."""
    q1 = normalize_voice_utterance(
        "Wrong drive, it is actually an A B B A C S one fifty showing F zero zero zero one."
    )
    assert "ACS150" in q1.normalized_text
    assert "ACS150" in q1.equipment_tokens
    assert "F0001" in q1.fault_codes

    q2 = normalize_voice_utterance("PowerFlex five twenty five showing F zero zero four.")
    assert "PowerFlex 525" in q2.normalized_text
    assert "PF525" in q2.equipment_tokens
    assert "F004" in q2.fault_codes

    q3 = normalize_voice_utterance("A C S 1 50 tripped on overcurrent.")
    assert "ACS150" in q3.normalized_text


def test_cross_vendor_switch_never_retains_stale_old_vendor_model() -> None:
    """Switching vendor (Allen-Bradley -> ABB) with no model must clear PowerFlex 525."""
    conn = init_db(":memory:")
    try:
        acl = SQLiteACLStore(conn, hmac_secret=b"g2-reg-secret")
        rep = ReportingService(conn, acl)
        oem = OEMKnowledgeStore()
        ctrl = IncidentController(conn=conn, acl_store=acl, reporting=rep, oem_store=oem)

        # Turn 1: Allen-Bradley PowerFlex 525 F004
        ctrl.process_equipment_and_observations(
            job_id="job-g2-reg",
            utterance=normalize_voice_utterance(
                "Conveyor drive is a PowerFlex five twenty five showing F zero zero four."
            ).normalized_text,
        )
        # Turn 2a: Switch to ABB with no model recognized -> MUST NOT produce "ABB PowerFlex 525"
        inc_vendor_only, _, _, corrected = ctrl.process_equipment_and_observations(
            job_id="job-g2-reg",
            utterance=normalize_voice_utterance(
                "Wrong drive, that is actually an ABB cabinet showing F zero zero zero one."
            ).normalized_text,
        )
        assert corrected is True
        assert inc_vendor_only.confirmed_vendor == "ABB"
        assert inc_vendor_only.confirmed_model in (None, "")
        assert inc_vendor_only.confirmed_code == "F0001"

        # Turn 2b: Spoken "A C S one fifty" -> resolves ABB ACS150 F0001 + Rev D p.130 citation!
        inc_abb, _, _, _ = ctrl.process_equipment_and_observations(
            job_id="job-g2-reg",
            utterance=normalize_voice_utterance(
                "It is an ABB A C S one fifty showing F zero zero zero one."
            ).normalized_text,
        )
        assert inc_abb.confirmed_vendor == "ABB"
        assert inc_abb.confirmed_model == "ACS150"
        assert inc_abb.confirmed_code == "F0001"
        cites = ctrl.citations_by_job.get("job-g2-reg") or []
        assert any(c.manual_number == "3AFE68576032" and c.printed_page == 130 for c in cites)
    finally:
        conn.close()
