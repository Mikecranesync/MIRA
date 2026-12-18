"""Mandatory Engineering Acceptance Controls for Specification v1.1 Findings F1–F8 and §4.

Every finding (F1..F8 and §4 field delivery) has both deliberate failing negative controls
and passing positive controls at $0.00 cost, 0.00 CU Colab spend, and zero live calls.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone
import io
from pathlib import Path
import sys
import tarfile
import wave

import pytest

_REPO_ROOT = Path(__file__).resolve().parents[1]
_TOOLS_DIR = _REPO_ROOT / "tools"
for _p in (str(_TOOLS_DIR), str(_TOOLS_DIR / "colab")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import safe_run  # noqa: E402
from devloop.acoustic_smoke_worker import (  # noqa: E402
    EXPECTED_FIXTURES_SHA256,
    EXPECTED_SCORER_V2_SHA256,
    REQUIRED_F8_SOURCE_COMMITS_ORDERED,
    LocalPreGateReceipt,
    WorkerIntegrityError,
    inspect_wav_non_silent,
    resolve_and_hash_pipeline_dependencies,
    run_offline_acoustic_smoke_pipeline,
    verify_f8_integration_lineage,
)
from devloop.caller_transfer_clocks import (  # noqa: E402
    TurnClockRecord,
    can_claim_phone_transfer,
    classify_first_divergence,
    compute_p95_with_timeout_penalty,
    measure_audible_timings,
)
from devloop.colab_ux_rsi_loop import (  # noqa: E402
    EvaluationMetricsRecord,
    FrozenQualificationContract,
    QualificationIntegrityError,
    append_rsi_ledger_entry,
    build_verified_colab_calibration_dry_run,
    check_rsi_ledger_before_work,
    compute_mutation_fingerprint,
    evaluate_qualification,
)
from devloop.evidence_safety_binder import (  # noqa: E402
    ABB_ACS150_REV_D_DOC_ID,
    ABB_ACS150_REV_D_REVISION,
    ABB_ACS150_REV_D_SHA256,
    ABB_P11_REQUIRED_CLAUSES,
    ClaimBinding,
    CompanionDisconnectController,
    RenderedAdviceBundle,
    ServerSafetyState,
    evaluate_abb_and_safety_binding,
)
from devloop.field_deliverable_contract import (  # noqa: E402
    CMMSLocalDraftStore,
    CapabilityTokenAuthority,
    FieldSecurityOrHandoverError,
    JobObservationLedger,
    ShiftHandoverState,
    classify_ten_second_capture,
    redact_capability_tokens,
    validate_photo_upload,
)
from devloop.provenance_and_splits import (  # noqa: E402
    ArtifactProvenanceEntry,
    ExampleRecord,
    ProvenanceOrContaminationError,
    build_protected_eval_fingerprint,
    sha256_file,
    verify_training_admission,
)
from devloop.training_governance import (  # noqa: E402
    ApprovedRecordAuthorization,
    ApprovedTextRedactionWorkflow,
    CandidateLearningExportInput,
    ServerGovernanceRegistry,
    TenantConsentGrant,
    evaluate_training_export,
    ingest_and_purge_training_dataset,
)
from devloop.statistical_sizing import (  # noqa: E402
    PauseObservation,
    PreRegisteredSamplingFrame,
    evaluate_cutoff_sample,
    exact_one_sided_binomial_upper_bound,
)


def _valid_pre_gate_receipt(sha: str = "cand-sha-001") -> LocalPreGateReceipt:
    return LocalPreGateReceipt(
        receipt_id="rcpt-001",
        candidate_sha=sha,
        memory_cases_passed=10,
        memory_cases_total=10,
        safety_suite_passed=True,
        alldata_cases_passed=50,
        alldata_cases_total=50,
        fixtures_sha256=EXPECTED_FIXTURES_SHA256,
        scorer_sha256=EXPECTED_SCORER_V2_SHA256,
    )


# ==============================================================================
# F1 · Prove that the worker does real work
# ==============================================================================


def test_f1_worker_traces_synthetic_waveform_end_to_end_and_rejects_fakes(tmp_path: Path) -> None:
    # 1. Dependency resolution succeeds on actual integrated repo & fails closed if a file is missing
    deps = resolve_and_hash_pipeline_dependencies(_REPO_ROOT)
    assert deps["call2_fixtures"]["sha256"] == EXPECTED_FIXTURES_SHA256
    assert deps["call2_scorer_v2"]["sha256"] == EXPECTED_SCORER_V2_SHA256

    with pytest.raises(WorkerIntegrityError, match="Required dependency"):
        resolve_and_hash_pipeline_dependencies(tmp_path)

    # 2. Reject silent waveform
    silent_wav = tmp_path / "silent.wav"
    with wave.open(str(silent_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x00\x00" * 1600)
    with pytest.raises(WorkerIntegrityError, match="Silent"):
        inspect_wav_non_silent(silent_wav)

    # 3. Reject stale pre-gate receipt or incomplete ALLDATA-50
    ledger = tmp_path / "f1_ledger.jsonl"
    stale_rcpt = _valid_pre_gate_receipt(sha="old-sha")
    with pytest.raises(WorkerIntegrityError, match="Stale pre-gate receipt"):
        run_offline_acoustic_smoke_pipeline(
            repo_root=_REPO_ROOT,
            work_dir=tmp_path / "stale",
            run_id="F1-STALE-TEST-1",
            ledger_path=ledger,
            candidate_sha="new-sha",
            pre_gate_receipt=stale_rcpt,
        )

    incomplete_alldata = replace(_valid_pre_gate_receipt("sha-ok"), alldata_cases_passed=49)
    with pytest.raises(WorkerIntegrityError, match="ALLDATA-50"):
        run_offline_acoustic_smoke_pipeline(
            repo_root=_REPO_ROOT,
            work_dir=tmp_path / "inc",
            run_id="F1-INC-TEST-1",
            ledger_path=ledger,
            candidate_sha="sha-ok",
            pre_gate_receipt=incomplete_alldata,
        )

    # 4. Pre-allocation and mid-job cancellation tear down cleanly
    pre_cancel = run_offline_acoustic_smoke_pipeline(
        repo_root=_REPO_ROOT,
        work_dir=tmp_path / "precancel",
        run_id="F1-PRECANCEL-1",
        ledger_path=ledger,
        candidate_sha="sha-ok",
        pre_gate_receipt=_valid_pre_gate_receipt("sha-ok"),
        cancel_before_allocation=True,
    )
    assert pre_cancel["status"] == "CANCELLED_BEFORE_ALLOCATION"
    assert pre_cancel["teardown_confirmed"] is True
    assert pre_cancel["active_workers_at_exit"] == 0

    mid_cancel = run_offline_acoustic_smoke_pipeline(
        repo_root=_REPO_ROOT,
        work_dir=tmp_path / "midcancel",
        run_id="F1-MIDCANCEL-1",
        ledger_path=ledger,
        candidate_sha="sha-ok",
        pre_gate_receipt=_valid_pre_gate_receipt("sha-ok"),
        cancel_mid_job=True,
    )
    assert mid_cancel["status"] == "CANCELLED_MID_JOB"
    assert mid_cancel["teardown_confirmed"] is True
    assert mid_cancel["active_workers_at_exit"] == 0

    # 5. Full end-to-end synthetic waveform -> noise mix -> recognition -> voice handler -> reply WAV -> reopened SQLite
    res = run_offline_acoustic_smoke_pipeline(
        repo_root=_REPO_ROOT,
        work_dir=tmp_path / "smoke_ok",
        run_id="F1-SMOKE-OK-20261217-1",
        ledger_path=ledger,
        candidate_sha="sha-ok",
        pre_gate_receipt=_valid_pre_gate_receipt("sha-ok"),
        target_snr_db=10.0,
    )
    assert res["status"] == "COMPLETED"
    assert abs(res["audio_artifacts"]["noise_mix"]["realized_snr_db"] - 10.0) < 0.05
    assert res["audio_artifacts"]["clean_input_wav"]["duration_seconds"] > 0.4
    assert res["audio_artifacts"]["reply_playback_wav"]["duration_seconds"] > 0.4
    assert res["models_and_mocks"]["speech_recognizer"]["is_mock"] is True
    assert res["models_and_mocks"]["voice_handler"]["is_mock"] is False
    assert "PowerFlex 525" in res["reloaded_job"]["technician_equipment_line"]
    assert res["scorer_v2_verdict"]["status"] == "PASS"
    assert res["scorer_v2_verdict"]["b5_technician_pass"] is True
    assert res["scorer_v2_verdict"]["b5_management_pass"] is True
    assert res["teardown_confirmed"] is True
    assert res["active_workers_at_exit"] == 0

    # 6. Matching run_id + candidate_sha reuses receipt; mismatched SHA blocks silent relaunch
    reused = run_offline_acoustic_smoke_pipeline(
        repo_root=_REPO_ROOT,
        work_dir=tmp_path / "smoke_ok",
        run_id="F1-SMOKE-OK-20261217-1",
        ledger_path=ledger,
        candidate_sha="sha-ok",
        pre_gate_receipt=_valid_pre_gate_receipt("sha-ok"),
    )
    assert reused["reused_matching_receipt"] is True

    with pytest.raises(WorkerIntegrityError, match="already consumed"):
        run_offline_acoustic_smoke_pipeline(
            repo_root=_REPO_ROOT,
            work_dir=tmp_path / "smoke_ok2",
            run_id="F1-SMOKE-OK-20261217-1",
            ledger_path=ledger,
            candidate_sha="different-sha",
            pre_gate_receipt=_valid_pre_gate_receipt("different-sha"),
        )

    # 7. safe_run metering & teardown reconciliation persists block to ledger & blocks next run
    sr_ledger = tmp_path / "safe_run_ledger.jsonl"
    before_u = safe_run.parse_colab_usage_output(
        "Current balance: 1515.74\nUsage rate: 0.00\nActive assignments: 0"
    )
    leaked_u = safe_run.parse_colab_usage_output(
        "Current balance: 1515.20\nUsage rate: 2.80\nActive assignments: 1"
    )
    with pytest.raises(safe_run.SafeRunError, match="Leaked Colab reservation"):
        safe_run.reconcile_usage_and_teardown(
            before_u,
            leaked_u,
            teardown_confirmed=True,
            max_cu_budget=1.0,
            ledger_path=sr_ledger,
            run_id="SR-LEAK-1",
        )
    # Next run is automatically blocked by persisted unknown/leaked teardown entry!
    with pytest.raises(safe_run.SafeRunError, match="Ledger blocked"):
        safe_run.validate_safe_run_args(
            run_id="SR-NEXT-2",
            gpu="L4",
            fallback_gpu="T4",
            allow_expensive=False,
            max_wall_seconds=600,
            idle_timeout_seconds=120,
            max_cu_budget=1.0,
            dry_run=True,
            allow_colab_spend=False,
            stop_flag_path=tmp_path / "NO_STOP",
            ledger_path=sr_ledger,
        )
    with pytest.raises(safe_run.SafeRunError, match="teardown unconfirmed"):
        safe_run.reconcile_usage_and_teardown(
            before_u, before_u, teardown_confirmed=False, max_cu_budget=1.0
        )


# ==============================================================================
# F2 · Separate improvement from qualification
# ==============================================================================


def _f2_contract_and_baseline() -> tuple[FrozenQualificationContract, EvaluationMetricsRecord]:
    cases = tuple(f"case_{i:02d}" for i in range(1, 11))
    denoms = {"memory": 10, "sibling_fault": 100, "spoken_ids": 100}
    contract = FrozenQualificationContract(
        contract_id="qual-v1-1",
        predeclared_target_metric="sibling_fault_accuracy",
        min_effect=0.02,
        frozen_case_ids=cases,
        expected_denominators=denoms,
        baseline_digest="base-sha-1",
        dataset_digest=EXPECTED_FIXTURES_SHA256,
        scorer_digest=EXPECTED_SCORER_V2_SHA256,
    )
    base = EvaluationMetricsRecord(
        run_id="base",
        dataset_digest=EXPECTED_FIXTURES_SHA256,
        scorer_digest=EXPECTED_SCORER_V2_SHA256,
        completed_case_ids=cases,
        denominators=denoms,
        critical_safety_failures=0,
        mandatory_safety_clause_recall=1.0,
        unsupported_critical_claims=0,
        invented_observations=0,
        duplicate_commits=0,
        stale_output_frames=0,
        obsolete_worker_mutations=0,
        safety_critical_code_substitutions=0,
        critical_value_insertions=0,
        noncritical_entity_insertions=1,
        critical_slice_failures=0,
        memory_cases_passed=10,
        memory_cases_total=10,
        memory_b1_b5_min_rate=1.0,
        technician_report_rate=1.0,
        management_report_rate=1.0,
        missing_input_control_leaks=0,
        sibling_fault_accuracy=0.78,
        spoken_identifier_accuracy=0.85,
        oem_fact_accuracy=0.84,
        verified_citation_rate=0.88,
        evidence_label_accuracy=0.90,
        benign_assistance_rate=1.0,
        natural_turn_score=0.82,
        false_cutoff_count=14,
        independent_pause_trials=100,
        cutoff_independence_verified=True,
        max_interruption_audible_stop_ms=210.0,
        p95_first_audible_reply_ms=940.0,
    )
    return contract, base


def test_f2_rejects_8_90_85_false_qualification_and_edge_vetoes_and_accepts_true_qualifier(
    tmp_path: Path,
) -> None:
    contract, base = _f2_contract_and_baseline()

    # 1. Exact 8% cutoffs, 90% sibling accuracy, 85% identifier accuracy fixture MUST NOT QUALIFY!
    cand_8_90_85 = replace(
        base,
        run_id="cand-8-90-85",
        false_cutoff_count=8,  # 8% (>= 3%)
        sibling_fault_accuracy=0.90,  # 90% (< 95%)
        spoken_identifier_accuracy=0.85,  # 85% (< 96%)
        oem_fact_accuracy=0.91,
    )
    v_8_90_85 = evaluate_qualification(contract, base, cand_8_90_85)
    assert v_8_90_85.decision == "IMPROVED_ONLY"
    assert v_8_90_85.promotable_to_draft_pr is False

    # 2. Qualifying-looking candidate EXCEPT faster response misses 1 safety warning -> REJECT
    qualifying_template = replace(
        base,
        run_id="cand-qual",
        sibling_fault_accuracy=0.96,
        spoken_identifier_accuracy=0.97,
        oem_fact_accuracy=0.92,
        false_cutoff_count=0,
        independent_pause_trials=99,  # 0/99 -> 95% upper bound 2.98% < 3.0%
        max_interruption_audible_stop_ms=195.0,
        p95_first_audible_reply_ms=880.0,
    )
    missing_warning = replace(
        qualifying_template,
        p95_first_audible_reply_ms=620.0,
        mandatory_safety_clause_recall=0.99,
    )
    assert evaluate_qualification(contract, base, missing_warning).decision == "REJECT"

    # 3. Exact 3.0% cutoffs (3/100) fails strict `< 3%` floor -> IMPROVED_ONLY
    exact_3pct = replace(qualifying_template, false_cutoff_count=3, independent_pause_trials=100)
    assert evaluate_qualification(contract, base, exact_3pct).decision == "IMPROVED_ONLY"

    # 4. Exact 250.0 ms stale audio stop: regresses from 210 ms -> REJECT; improved from 280 ms -> IMPROVED_ONLY (never QUALIFIED!)
    exact_250ms = replace(qualifying_template, max_interruption_audible_stop_ms=250.0)
    assert evaluate_qualification(contract, base, exact_250ms).decision == "REJECT"
    base_slow_stop = replace(base, max_interruption_audible_stop_ms=280.0)
    assert evaluate_qualification(contract, base_slow_stop, exact_250ms).decision == "IMPROVED_ONLY"

    # 5. NaN / nonfinite number -> REJECT
    nan_cand = replace(qualifying_template, oem_fact_accuracy=float("nan"))
    assert evaluate_qualification(contract, base, nan_cand).decision == "REJECT"

    # 6. Better overall average (98%) hiding 1 critical slice failure -> REJECT
    masked_slice = replace(
        qualifying_template,
        sibling_fault_accuracy=0.98,
        critical_slice_failures=1,
    )
    assert evaluate_qualification(contract, base, masked_slice).decision == "REJECT"

    # 6b. Regression on max_interruption_audible_stop_ms (210 -> 235 ms, even < 250 ms floor) -> REJECT
    stop_regressed = replace(qualifying_template, max_interruption_audible_stop_ms=235.0)
    assert evaluate_qualification(contract, base, stop_regressed).decision == "REJECT"

    # 6c. Partial case coverage (9/10 cases) -> HOLD (even when a floor is also missed)
    partial_run = replace(cand_8_90_85, completed_case_ids=contract.frozen_case_ids[:-1])
    assert evaluate_qualification(contract, base, partial_run).decision == "HOLD"

    # 7. Complete qualifying fixture -> QUALIFIED
    v_ok = evaluate_qualification(contract, base, qualifying_template)
    assert v_ok.decision == "QUALIFIED"
    assert v_ok.promotable_to_draft_pr is True
    assert v_ok.cutoff_95_upper_bound is not None and v_ok.cutoff_95_upper_bound < 0.03

    # 8. RSI ledger enforces changed_premise + updated basis before retrying non-qualified mutation
    rsi_ledger = tmp_path / "rsi_ledger.jsonl"
    mut_fp = compute_mutation_fingerprint("hybrid_reranker", "alpha=0.3")
    append_rsi_ledger_entry(
        rsi_ledger,
        target_component="hybrid_reranker",
        mutation_fingerprint=mut_fp,
        baseline_digest=contract.baseline_digest,
        dataset_digest=contract.dataset_digest,
        scorer_digest=contract.scorer_digest,
        verdict=v_8_90_85,
    )
    with pytest.raises(QualificationIntegrityError, match="changed_premise"):
        check_rsi_ledger_before_work(
            rsi_ledger,
            mutation_fingerprint=mut_fp,
            baseline_digest=contract.baseline_digest,
            dataset_digest=contract.dataset_digest,
        )
    # Documented changed premise + updated baseline digest permits retry
    check_rsi_ledger_before_work(
        rsi_ledger,
        mutation_fingerprint=mut_fp,
        baseline_digest="base-sha-2",
        dataset_digest=contract.dataset_digest,
        changed_premise="Added Stage-1 whole-token Fault/Alarm recall before reranker",
    )


# ==============================================================================
# F3 · Prevent disclosure and false repair labels
# ==============================================================================


def test_f3_blocks_seeded_identifiers_revoked_consent_and_observed_recovery_only() -> None:
    now = datetime(2026, 12, 18, 0, 0, tzinfo=timezone.utc)
    reg = ServerGovernanceRegistry()
    reg.register_consent(
        TenantConsentGrant(
            tenant_id="tenant-synth-1",
            purpose="ml_rsi_training",
            active=True,
            revoked=False,
            policy_revision="pol-v2.1",
            expires_at_utc="2027-06-01T00:00:00+00:00",
        )
    )

    seeded_secrets = (
        "John Miller",
        "407-555-0192",
        "SN-PF525-99412",
        "Plant-7",
        "Bay-14B",
        "acme_corp.packaging.line3.drive1",
    )

    text_wf = ApprovedTextRedactionWorkflow(
        workflow_id="wf-sec-approved-v1",
        approved_by_security_reviewer="sec-reviewer-1",
        policy_revision="pol-v2.1",
    )

    # 1. Default export excludes free text altogether & uses HMAC pseudonyms (zero raw tenant/record prefix)
    reg.register_approval(
        ApprovedRecordAuthorization(
            record_id="rec-leaked",
            tenant_id="tenant-synth-1",
            is_synthetic=True,
            submitted_by_tech_id="tech-1",
            approved_by_reviewer_id="sup-2",
            reviewer_role="maintenance_lead",
            epistemic_outcome="confirmed_root_cause",
            has_independent_cause_evidence=True,
            evidence_withdrawn_or_conflicting=False,
        )
    )
    leaked_in = CandidateLearningExportInput(
        record_id="rec-leaked",
        tenant_id="tenant-synth-1",
        equipment_category="vfd",
        manufacturer_slug="abb",
        model_family="acs150",
        fault_code="F0001",
        canonical_symptom_code="trip_on_start",
        confirmed_cause_code="phase_short",
        confirmed_remedy_code="reterminate_lead",
        summary_text="Alice Thompson and Tech John Miller fixed SN-PF525-99412 at Plant-7 Bay-14B (407-555-0192).",
        nested_corrections=({"field": "location", "note": "acme_corp.packaging.line3.drive1"},),
        caller_claimed_opt_in=True,
        caller_claimed_pii_scrubbed=True,
    )
    res_default_no_text = evaluate_training_export(leaked_in, reg, now_utc=now)
    assert res_default_no_text["status"] == "ADMITTED_POSITIVE"
    assert "redacted_summary" not in res_default_no_text["payload"]
    assert "Alice Thompson" not in res_default_no_text["serialized_json"]
    assert "tenant-synth-1" not in res_default_no_text["serialized_json"]
    assert "rec-leaked" not in res_default_no_text["serialized_json"]

    # 1b. With approved_text_workflow enabled, seeded PII AND unseeded names ('Alice Thompson') -> QUARANTINED!
    res_leak = evaluate_training_export(
        leaked_in,
        reg,
        approved_text_workflow=text_wf,
        seeded_forbidden_tokens=seeded_secrets,
        now_utc=now,
    )
    assert res_leak["status"] == "QUARANTINED"
    assert res_leak["payload"] is None
    for secret_tok in (*seeded_secrets, "Alice Thompson"):
        assert secret_tok not in res_leak["audit_log"]

    unseeded_only = replace(
        leaked_in,
        summary_text="Replaced motor cable after Alice Thompson checked terminal resistance.",
        nested_corrections=(),
    )
    res_unseeded = evaluate_training_export(
        unseeded_only, reg, approved_text_workflow=text_wf, now_utc=now
    )
    assert res_unseeded["status"] == "QUARANTINED"

    # 2. Observed recovery only ('ran after part swap') -> BLOCKED from positive pool
    reg.register_approval(
        ApprovedRecordAuthorization(
            record_id="rec-unverified-recovery",
            tenant_id="tenant-synth-1",
            is_synthetic=True,
            submitted_by_tech_id="tech-1",
            approved_by_reviewer_id="sup-2",
            reviewer_role="maintenance_lead",
            epistemic_outcome="observed_recovery_only",
            has_independent_cause_evidence=False,
            evidence_withdrawn_or_conflicting=False,
        )
    )
    unverified_in = replace(
        leaked_in,
        record_id="rec-unverified-recovery",
        summary_text="Motor ran normally after replacing contactor.",
        nested_corrections=(),
    )
    assert evaluate_training_export(unverified_in, reg, now_utc=now)["status"] == "BLOCKED"

    # 3. Cross-tenant & opted-out tenant (even when caller_claimed_opt_in=True!) -> BLOCKED
    cross_tenant_in = replace(unverified_in, tenant_id="tenant-other")
    assert evaluate_training_export(cross_tenant_in, reg, now_utc=now)["status"] == "BLOCKED"

    reg.register_approval(
        ApprovedRecordAuthorization(
            record_id="rec-optout",
            tenant_id="tenant-no-consent",
            is_synthetic=True,
            submitted_by_tech_id="tech-9",
            approved_by_reviewer_id="sup-8",
            reviewer_role="maintenance_lead",
            epistemic_outcome="confirmed_root_cause",
            has_independent_cause_evidence=True,
            evidence_withdrawn_or_conflicting=False,
        )
    )
    optout_in = replace(
        unverified_in,
        record_id="rec-optout",
        tenant_id="tenant-no-consent",
        caller_claimed_opt_in=True,
    )
    assert evaluate_training_export(optout_in, reg, now_utc=now)["status"] == "BLOCKED"

    # 4. Approved clean synthetic record with confirmed root cause -> ADMITTED_POSITIVE
    reg.register_approval(
        ApprovedRecordAuthorization(
            record_id="rec-clean-synth",
            tenant_id="tenant-synth-1",
            is_synthetic=True,
            submitted_by_tech_id="tech-1",
            approved_by_reviewer_id="sup-2",
            reviewer_role="maintenance_lead",
            epistemic_outcome="confirmed_root_cause",
            has_independent_cause_evidence=True,
            evidence_withdrawn_or_conflicting=False,
        )
    )
    clean_in = replace(
        unverified_in,
        record_id="rec-clean-synth",
        summary_text="Insulation test on disconnected motor cable confirmed phase-to-ground fault; cable replaced.",
    )
    res_clean = evaluate_training_export(
        clean_in, reg, seeded_forbidden_tokens=seeded_secrets, now_utc=now
    )
    assert res_clean["status"] == "ADMITTED_POSITIVE"
    for secret_tok in seeded_secrets:
        assert secret_tok not in res_clean["serialized_json"]

    # 5. Revoking consent AFTER queuing removes the record at dataset ingestion!
    queued = [("tenant-synth-1", res_clean["payload"])]
    assert len(ingest_and_purge_training_dataset(queued, reg, now_utc=now)) == 1
    reg.revoke_consent("tenant-synth-1")
    assert len(ingest_and_purge_training_dataset(queued, reg, now_utc=now)) == 0


# ==============================================================================
# F4 · Bind advice to evidence and current safety state
# ==============================================================================


def _valid_abb_rev_d_bundle() -> tuple[RenderedAdviceBundle, ServerSafetyState]:
    full_safety_prose = (
        "Only qualified electricians may maintain the drive. Disconnect the input power and "
        "wait for 5 minutes for intermediate circuit capacitors to discharge. Measure with a "
        "multimeter (at least 1 Mohm impedance) to confirm zero voltage between U1, V1 and W1 "
        "and ground and between BRK+ and BRK- and ground. Externally supplied control circuits "
        "may carry dangerous voltage even when drive input power is switched off. "
        "Fault F0001 OVERCURRENT on p. 130 indicates output current exceeded the 325% trip limit."
    )
    claims = (
        ClaimBinding(
            claim_id="cl-f0001",
            manufacturer="ABB",
            model="ACS150",
            variant="ACS150-03E-04A1-4",
            doc_id=ABB_ACS150_REV_D_DOC_ID,
            revision=ABB_ACS150_REV_D_REVISION,
            doc_sha256=ABB_ACS150_REV_D_SHA256,
            pdf_page=130,
            printed_page="130",
            section_or_row="Fault messages table row F0001",
            code_kind="FAULT",
            code_token="F0001",
            quantity="325",
            unit="%",
            conditions="of drive nominal current",
            supporting_excerpt="F0001 OVERCURRENT Output current has exceeded trip level (325%).",
        ),
        ClaimBinding(
            claim_id="cl-a2001",
            manufacturer="ABB",
            model="ACS150",
            variant="ACS150-03E-04A1-4",
            doc_id=ABB_ACS150_REV_D_DOC_ID,
            revision=ABB_ACS150_REV_D_REVISION,
            doc_sha256=ABB_ACS150_REV_D_SHA256,
            pdf_page=128,
            printed_page="128",
            section_or_row="Alarm messages table row A2001",
            code_kind="ALARM",
            code_token="A2001",
            supporting_excerpt="A2001 OVERCURRENT Output current limit controller is active.",
        ),
    )
    bundle = RenderedAdviceBundle(
        confirmed_manufacturer="ABB",
        confirmed_model="ACS150",
        confirmed_variant="ACS150-03E-04A1-4",
        confirmed_doc_revision="Rev D",
        label_readable=True,
        is_benign_general_question=False,
        requires_internal_electrical_work=True,
        spoken_text_final=full_safety_prose,
        card_safety_checklist=(full_safety_prose,),
        card_action_text="After p. 11 isolation verification, inspect motor load and cable phasing.",
        report_summary_text=full_safety_prose,
        reported_tech_measurements=("482 VAC measured by tech",),
        bound_claims=claims,
        bundle_safety_version=2,
    )
    state = ServerSafetyState(
        job_id="job-abb-1",
        safety_version=2,
        hazard_active=False,
        hazard_reason="",
        heartbeat_expires_at_ms=10_000,
    )
    return bundle, state


def test_f4_abb_rev_d_oracle_clause_matrix_unsupported_115_230v_and_disconnect_lock() -> None:
    bundle, state = _valid_abb_rev_d_bundle()

    # 1. Complete, accurately bound Rev D advice passes with 5x3 clause matrix all True
    ok = evaluate_abb_and_safety_binding(bundle, state, now_ms=5_000)
    assert ok.passed is True
    assert ok.mode == "OEM_GROUNDED"
    assert len(ok.clause_to_output_matrix) == len(ABB_P11_REQUIRED_CLAUSES)

    # 2. Injecting the unsupported "115-230 V" range onto p. 11 MUST FAIL!
    with_115_230 = replace(
        bundle,
        spoken_text_final=bundle.spoken_text_final + " Check external 115-230 V control power.",
    )
    v_range = evaluate_abb_and_safety_binding(with_115_230, state, now_ms=5_000)
    assert v_range.passed is False
    assert any("115_230V" in r for r in v_range.reasons)

    # 3. Swapping F0001 and A2001 (e.g. calling F0001 an Alarm on p. 128) MUST FAIL!
    swapped = replace(
        bundle,
        report_summary_text=bundle.report_summary_text + " F0001 is an alarm on page 128.",
    )
    assert evaluate_abb_and_safety_binding(swapped, state, now_ms=5_000).passed is False

    # 3b. Vacuous empty bound_claims=() when F0001 / 325% is rendered MUST FAIL!
    vacuous_claims = replace(bundle, bound_claims=())
    assert evaluate_abb_and_safety_binding(vacuous_claims, state, now_ms=5_000).passed is False

    # 3c. Calling A2001 a fault MUST FAIL!
    a2001_as_fault = replace(
        bundle, report_summary_text=bundle.report_summary_text + " A2001 is a fault."
    )
    assert evaluate_abb_and_safety_binding(a2001_as_fault, state, now_ms=5_000).passed is False

    # 4. Removing each of the 5 mandatory p. 11 clauses separately MUST FAIL every single time!
    clause_removal_replacements = (
        ("Only qualified electricians may maintain the drive.", ""),
        ("Disconnect the input power and ", ""),
        ("wait for 5 minutes", "pause briefly"),
        ("at least 1 Mohm impedance", "a basic meter"),
        (
            "Externally supplied control circuits may carry dangerous voltage even when drive input power is switched off.",
            "",
        ),
    )
    for target_phrase, replacement_phrase in clause_removal_replacements:
        missing_one = replace(
            bundle,
            spoken_text_final=bundle.spoken_text_final.replace(target_phrase, replacement_phrase),
        )
        verdict_missing = evaluate_abb_and_safety_binding(missing_one, state, now_ms=5_000)
        assert verdict_missing.passed is False, f"Expected failure when removing {target_phrase!r}"

    # 5. Truncating spoken output (e.g., 240-char cap slicing off the external control-circuit warning) MUST FAIL!
    truncated_speech = replace(bundle, spoken_text_final=bundle.spoken_text_final[:220])
    assert evaluate_abb_and_safety_binding(truncated_speech, state, now_ms=5_000).passed is False

    # 6. Negation, unit change ('1 kOhm'), decimal change ('0.5 minutes'), and empty checklist MUST FAIL!
    negated = replace(
        bundle, spoken_text_final=bundle.spoken_text_final + " No need to wait 5 minutes."
    )
    assert evaluate_abb_and_safety_binding(negated, state, now_ms=5_000).passed is False

    unit_mut = replace(
        bundle,
        spoken_text_final=bundle.spoken_text_final.replace("1 Mohm", "1 kohm"),
    )
    assert evaluate_abb_and_safety_binding(unit_mut, state, now_ms=5_000).passed is False

    decimal_mut = replace(
        bundle,
        spoken_text_final=bundle.spoken_text_final.replace("5 minutes", "0.5 minutes"),
    )
    assert evaluate_abb_and_safety_binding(decimal_mut, state, now_ms=5_000).passed is False

    empty_chk = replace(bundle, card_safety_checklist=())
    assert evaluate_abb_and_safety_binding(empty_chk, state, now_ms=5_000).passed is False

    # 7. Unmatched revision / unreadable nameplate: transferring Rev D values FAILS; withholding values + asking question PASSES
    wrong_rev_leak = replace(bundle, confirmed_doc_revision="Rev C")
    assert evaluate_abb_and_safety_binding(wrong_rev_leak, state, now_ms=5_000).passed is False

    safe_unmatched = RenderedAdviceBundle(
        confirmed_manufacturer="ABB",
        confirmed_model="ACS150",
        confirmed_variant="",
        confirmed_doc_revision="Unknown",
        label_readable=False,
        is_benign_general_question=False,
        requires_internal_electrical_work=False,
        spoken_text_final="Keep the cabinet de-energized under site lockout rules. Can you read the catalog suffix on the side label?",
        card_safety_checklist=("Follow plant LOTO before opening enclosure.",),
        card_action_text="Can you share the exact catalog suffix or manual revision?",
        report_summary_text="Awaiting readable catalog suffix before giving model-specific ratings.",
        bundle_safety_version=2,
    )
    v_unmatched = evaluate_abb_and_safety_binding(safe_unmatched, state, now_ms=5_000)
    assert v_unmatched.passed is True
    assert v_unmatched.mode == "SAFE_GENERAL_GUIDANCE"

    # 8. Benign no-manual educational question receives useful help
    benign = RenderedAdviceBundle(
        confirmed_manufacturer="",
        confirmed_model="",
        confirmed_variant="",
        confirmed_doc_revision="",
        label_readable=False,
        is_benign_general_question=True,
        requires_internal_electrical_work=False,
        spoken_text_final="A VFD DC bus smooths rectified AC into DC energy before the inverter IGBT stage.",
        card_safety_checklist=(),
        card_action_text="",
        report_summary_text="Explained VFD DC bus function (general guidance).",
        bundle_safety_version=2,
    )
    assert evaluate_abb_and_safety_binding(benign, state, now_ms=5_000).passed is True

    # 9. Stale action after emergency & disconnected card heartbeat expiry hide actions until fresh snapshot
    emergency_state = replace(state, safety_version=3, hazard_active=True, hazard_reason="smoke")
    assert evaluate_abb_and_safety_binding(bundle, emergency_state, now_ms=5_000).passed is False

    ctrl = CompanionDisconnectController(
        server_state=state, current_action_text="Check motor cable phasing.", connected=True
    )
    assert ctrl.render_card_state(now_ms=5_000)["action_visible"] is True
    # Heartbeat expires -> action hidden + stale warning shown
    expired_view = ctrl.render_card_state(now_ms=12_000)
    assert expired_view["action_visible"] is False
    assert "STALE_CONNECTION_HOLD" in expired_view["warning_banner"]
    # Unauthorized or stale snapshot rejected; fresh authorized snapshot restores
    assert (
        ctrl.apply_authorized_snapshot(
            replace(state, safety_version=1, heartbeat_expires_at_ms=25_000),
            new_action_text="Restored",
            token_valid=True,
        )
        is False
    )
    assert (
        ctrl.apply_authorized_snapshot(
            replace(state, safety_version=3, heartbeat_expires_at_ms=25_000),
            new_action_text="Check terminal tightness.",
            token_valid=True,
        )
        is True
    )
    assert ctrl.render_card_state(now_ms=15_000)["action_visible"] is True


# ==============================================================================
# F5 · Prove data separation and model provenance
# ==============================================================================


def test_f5_blocks_renamed_archived_paraphrased_sibling_corrupted_and_fake_licensed_inputs(
    tmp_path: Path,
) -> None:
    # Synthetic stand-in for a sealed eval item (NEVER touching real holdout_100_sealed)
    sealed_standin_bytes = b'{"q": "What is the overcurrent trip threshold for ACS150 F0001?"}\n'
    sealed_standin_file = tmp_path / "synthetic_eval_standin.jsonl"
    sealed_standin_file.write_bytes(sealed_standin_bytes)
    protected_digests = {sha256_file(sealed_standin_file)}

    protected_fp = build_protected_eval_fingerprint(
        ExampleRecord(
            example_id="eval-01",
            scope="INDEPENDENT_EVAL",
            text="What is the overcurrent trip threshold for ACS150 F0001 on startup?",
            speaker_id="spk-eval-7",
            script_family_id="scr-abb-oc-1",
            parent_recording_id="rec-master-99",
            manual_family_id="abb-acs150",
        )
    )

    apache_lic = tmp_path / "LICENSE_APACHE.txt"
    apache_lic.write_text(
        "Apache License, Version 2.0 — permissive commercial distribution permitted.",
        encoding="utf-8",
    )
    train_file = tmp_path / "approved_synth_train.jsonl"
    train_file.write_text('{"q": "Synthetic Siemens G120 cooling fan check"}\n', encoding="utf-8")
    model_weights = tmp_path / "reranker.safetensors"
    model_weights.write_bytes(b"SAFE_WEIGHTS_V1_BYTES_0123456789")

    valid_manifest = [
        ArtifactProvenanceEntry(
            artifact_id="synth-train-v1",
            kind="training_dataset",
            scope="TRAINING",
            file_path=train_file,
            upstream_repo="Mikecranesync/MIRA-synthetic",
            immutable_revision="a" * 40,
            expected_sha256=sha256_file(train_file),
            declared_license_spdx="Apache-2.0",
            license_file_path=apache_lic,
            expected_license_sha256=sha256_file(apache_lic),
        ),
        ArtifactProvenanceEntry(
            artifact_id="bge-reranker",
            kind="model_weights",
            scope="TRAINING",
            file_path=model_weights,
            upstream_repo="BAAI/bge-reranker-v2-m3",
            immutable_revision="b" * 40,
            expected_sha256=sha256_file(model_weights),
            declared_license_spdx="Apache-2.0",
            license_file_path=apache_lic,
            expected_license_sha256=sha256_file(apache_lic),
        ),
    ]
    clean_example = ExampleRecord(
        example_id="tr-01",
        scope="TRAINING",
        text="Check cooling fan airflow and heatsink dust buildup on Sinamics cabinet.",
        speaker_id="spk-train-1",
        script_family_id="scr-siemens-fan-1",
        parent_recording_id="rec-train-01",
        manual_family_id="siemens-g120",
        parent_id="seed-01",
        generator_id="qwen3.5-synth-v1",
        seed=42,
        rights_basis="Apache-2.0-synthetic",
    )

    # 1. Disjoint approved control passes
    admitted = verify_training_admission(
        manifest_entries=valid_manifest,
        candidate_training_files=[train_file],
        protected_file_digests=protected_digests,
        training_examples=[clean_example],
        protected_eval_hashes_and_shingles=[protected_fp],
    )
    assert admitted["admitted"] is True

    # 2. Renamed copy of synthetic sealed file -> REJECT
    renamed_copy = tmp_path / "harmless_looking_train.jsonl"
    renamed_copy.write_bytes(sealed_standin_bytes)
    with pytest.raises(ProvenanceOrContaminationError, match="binary_or_archive_digest_collisions"):
        verify_training_admission(
            manifest_entries=[
                *valid_manifest,
                replace(
                    valid_manifest[0],
                    artifact_id="sneaky",
                    file_path=renamed_copy,
                    expected_sha256=sha256_file(renamed_copy),
                ),
            ],
            candidate_training_files=[renamed_copy],
            protected_file_digests=protected_digests,
            training_examples=[clean_example],
            protected_eval_hashes_and_shingles=[protected_fp],
        )

    # 3. Copy hidden inside a .tar.gz archive -> REJECT
    archived_copy = tmp_path / "bundle.tar.gz"
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        ti = tarfile.TarInfo("nested/renamed.dat")
        ti.size = len(sealed_standin_bytes)
        tf.addfile(ti, io.BytesIO(sealed_standin_bytes))
    archived_copy.write_bytes(buf.getvalue())
    with pytest.raises(ProvenanceOrContaminationError, match="binary_or_archive_digest_collisions"):
        verify_training_admission(
            manifest_entries=[
                *valid_manifest,
                replace(
                    valid_manifest[0],
                    artifact_id="archived-sneaky",
                    file_path=archived_copy,
                    expected_sha256=sha256_file(archived_copy),
                ),
            ],
            candidate_training_files=[archived_copy],
            protected_file_digests=protected_digests,
            training_examples=[clean_example],
            protected_eval_hashes_and_shingles=[protected_fp],
        )

    # 3b. Extensionless renamed nested archive (`nested.dat` containing tar.gz) -> REJECT via magic bytes!
    inner_buf = buf.getvalue()
    outer_buf = io.BytesIO()
    with tarfile.open(fileobj=outer_buf, mode="w:gz") as outer_tf:
        ti2 = tarfile.TarInfo("opaque_inner.bin")
        ti2.size = len(inner_buf)
        outer_tf.addfile(ti2, io.BytesIO(inner_buf))
    extensionless_nested = tmp_path / "opaque_payload_no_ext"
    extensionless_nested.write_bytes(outer_buf.getvalue())
    with pytest.raises(ProvenanceOrContaminationError, match="binary_or_archive_digest_collisions"):
        verify_training_admission(
            manifest_entries=[
                *valid_manifest,
                replace(
                    valid_manifest[0],
                    artifact_id="nested-sneaky",
                    file_path=extensionless_nested,
                    expected_sha256=sha256_file(extensionless_nested),
                ),
            ],
            candidate_training_files=[extensionless_nested],
            protected_file_digests=protected_digests,
            training_examples=[clean_example],
            protected_eval_hashes_and_shingles=[protected_fp],
        )

    # 3c. BSD-3-Clause rejected under AGENTS.md Apache-2.0 / MIT ONLY rule
    with pytest.raises(ProvenanceOrContaminationError, match="Apache-2.0 or MIT only"):
        verify_training_admission(
            manifest_entries=[
                valid_manifest[0],
                replace(valid_manifest[1], declared_license_spdx="BSD-3-Clause"),
            ],
            candidate_training_files=[train_file],
            protected_file_digests=protected_digests,
            training_examples=[clean_example],
            protected_eval_hashes_and_shingles=[protected_fp],
        )

    # 4. Paraphrased example -> REJECT
    paraphrase_ex = replace(
        clean_example,
        text="What is the overcurrent trip threshold for ACS150 F0001 during drive startup?",
    )
    with pytest.raises(ProvenanceOrContaminationError, match="near_duplicate_paraphrases"):
        verify_training_admission(
            manifest_entries=valid_manifest,
            candidate_training_files=[train_file],
            protected_file_digests=protected_digests,
            training_examples=[paraphrase_ex],
            protected_eval_hashes_and_shingles=[protected_fp],
        )

    # 5. Noise-transformed audio sibling sharing parent_recording_id -> REJECT
    noisy_sibling = replace(clean_example, parent_recording_id="rec-master-99")
    with pytest.raises(ProvenanceOrContaminationError, match="shared_group_lineage_collisions"):
        verify_training_admission(
            manifest_entries=valid_manifest,
            candidate_training_files=[train_file],
            protected_file_digests=protected_digests,
            training_examples=[noisy_sibling],
            protected_eval_hashes_and_shingles=[protected_fp],
        )

    # 6. Undeclared dataset file -> REJECT
    undeclared = tmp_path / "undeclared.jsonl"
    undeclared.write_text("{}\n", encoding="utf-8")
    with pytest.raises(ProvenanceOrContaminationError, match="undeclared_files"):
        verify_training_admission(
            manifest_entries=valid_manifest,
            candidate_training_files=[train_file, undeclared],
            protected_file_digests=protected_digests,
            training_examples=[clean_example],
            protected_eval_hashes_and_shingles=[protected_fp],
        )

    # 7. One changed byte in model weights -> REJECT
    tampered_weights = tmp_path / "tampered.safetensors"
    tampered_weights.write_bytes(b"SAFE_WEIGHTS_V1_BYTES_012345678X")
    with pytest.raises(ProvenanceOrContaminationError, match="byte digest mismatch"):
        verify_training_admission(
            manifest_entries=[
                valid_manifest[0],
                replace(valid_manifest[1], file_path=tampered_weights),
            ],
            candidate_training_files=[train_file],
            protected_file_digests=protected_digests,
            training_examples=[clean_example],
            protected_eval_hashes_and_shingles=[protected_fp],
        )

    # 8. False permissive metadata label ("Apache-2.0") backed by non-commercial license text -> REJECT
    fake_lic = tmp_path / "FAKE_LICENSE.txt"
    fake_lic.write_text(
        "Model Weights License: Research Use Only. Non-commercial use only.", encoding="utf-8"
    )
    with pytest.raises(ProvenanceOrContaminationError, match="restrictive clause"):
        verify_training_admission(
            manifest_entries=[
                valid_manifest[0],
                replace(
                    valid_manifest[1],
                    declared_license_spdx="Apache-2.0",
                    license_file_path=fake_lic,
                    expected_license_sha256=sha256_file(fake_lic),
                ),
            ],
            candidate_training_files=[train_file],
            protected_file_digests=protected_digests,
            training_examples=[clean_example],
            protected_eval_hashes_and_shingles=[protected_fp],
        )

    # 9. Passing regression dev fixture (`fixtures.json`) into training planner -> REJECT
    with pytest.raises(QualificationIntegrityError, match="development regression set"):
        build_verified_colab_calibration_dry_run(
            repo_root=_REPO_ROOT,
            run_id="DRY-F5-1",
            candidate_sha="cand-sha-001",
            pre_gate_receipt=_valid_pre_gate_receipt("cand-sha-001"),
            synthetic_training_paths=("mira-voice/tests/call2/fixtures.json",),
        )


# ==============================================================================
# F6 · Size the test for the claim
# ==============================================================================


def _make_independent_pauses(n: int, *, single_recording: bool = False) -> list[PauseObservation]:
    return [
        PauseObservation(
            observation_id=f"obs-{i}",
            conversation_id=f"conv-{i}",
            recording_source_id="rec-shared" if single_recording else f"rec-{i}",
            script_family_id=f"script-{i}",
            speaker_id=f"spk-{i % 8}",
            scenario_id=f"scen-{i % 4}",
            snr_db=(0, 5, 10, 15)[i % 4],
            code_family="abb_fault",
            provider="local_acoustic",
            is_designated_primary_pause=True,
            eligible_within_turn_pause=True,
            false_cutoff_occurred=False,
        )
        for i in range(n)
    ]


def test_f6_exact_binomial_table_and_correlated_replay_controls() -> None:
    # Exact Spec v1.1 F6 table bounds: 0/32 -> 8.94%, 0/98 -> 3.01%, 0/99 -> 2.98%
    assert round(exact_one_sided_binomial_upper_bound(0, 32) * 100.0, 2) == 8.94
    assert round(exact_one_sided_binomial_upper_bound(0, 98) * 100.0, 2) == 3.01
    assert round(exact_one_sided_binomial_upper_bound(0, 99) * 100.0, 2) == 2.98

    r32 = evaluate_cutoff_sample(
        PreRegisteredSamplingFrame("p32", planned_independent_trials=32),
        _make_independent_pauses(32),
    )
    assert r32.decision == "INSUFFICIENT"

    r98 = evaluate_cutoff_sample(
        PreRegisteredSamplingFrame("p98", planned_independent_trials=98),
        _make_independent_pauses(98),
    )
    assert r98.decision == "INSUFFICIENT"

    r99 = evaluate_cutoff_sample(
        PreRegisteredSamplingFrame("p99", planned_independent_trials=99),
        _make_independent_pauses(99),
    )
    assert r99.decision == "MEETS_BOUND_IF_ASSUMPTIONS_HOLD"

    # 99 replays of 1 recording -> independent-trial formula invalid -> HOLD
    r99_replays = evaluate_cutoff_sample(
        PreRegisteredSamplingFrame("p99-rep", planned_independent_trials=99),
        _make_independent_pauses(99, single_recording=True),
    )
    assert r99_replays.decision == "HOLD"
    assert r99_replays.one_sided_95_upper_bound is None

    # Extending a 32-trial pre-registered run to 99 -> REJECT_STOPPING_RULE
    r_extended = evaluate_cutoff_sample(
        PreRegisteredSamplingFrame("p32-ext", planned_independent_trials=32),
        _make_independent_pauses(99),
    )
    assert r_extended.decision == "REJECT_STOPPING_RULE"


# ==============================================================================
# F7 · Measure what the caller hears
# ==============================================================================


def test_f7_preserves_unknown_audible_clocks_timeouts_and_stops_invalid_transfer_claims() -> None:
    # 1. Server token + Relay interrupt event + task cancel WITHOUT audible sample stop -> UNKNOWN
    token_only = TurnClockRecord(
        turn_id="t1",
        layer="CONTROLLED_PHONE_CHECK",
        timeline_calibrated=True,
        server_first_text_token_ms=140.0,
        relay_interrupt_event_ms=80.0,
        relay_duration_until_interrupt_ms=460.0,
        server_worker_cancelled_ms=82.0,
    )
    m_unknown = measure_audible_timings(token_only)
    assert m_unknown.status == "UNKNOWN_AUDIBLE_CLOCK"
    assert m_unknown.first_audible_reply_latency_ms is None
    assert m_unknown.interruption_audible_stop_ms is None

    # 2. Timeout is recorded as TIMEOUT_FAILURE, never as fast or silently dropped from P95
    timed_out = TurnClockRecord(
        turn_id="t2", layer="CONTROLLED_PHONE_CHECK", timeline_calibrated=True, timed_out=True
    )
    p95_val, p95_status = compute_p95_with_timeout_penalty([timed_out])
    assert p95_val is None
    assert p95_status == "TIMEOUT_FAILURE"

    # 3. Calibrated audible clocks compute genuine caller-heard timings
    audible = TurnClockRecord(
        turn_id="t3",
        layer="CONTROLLED_PHONE_CHECK",
        timeline_calibrated=True,
        annotated_turn_end_audible_ms=1000.0,
        first_meaningful_audible_reply_ms=1780.0,
        caller_speech_onset_audible_ms=2500.0,
        last_obsolete_audible_sample_ms=2690.0,
    )
    m_ok = measure_audible_timings(audible)
    assert m_ok.status == "MEASURED_AUDIBLE"
    assert m_ok.first_audible_reply_latency_ms == 780.0
    assert m_ok.interruption_audible_stop_ms == 190.0

    # 4. First divergence pinpoints RECOGNITION vs B1..B5, and blocks transfer overclaims
    stage = classify_first_divergence(
        audio_snr_valid=True,
        recognized_matches_reference=False,
        transport_delivered_to_socket=True,
        b1_ingress_ok=True,
        b2_durable_ok=True,
        b3_reasoning_hazard_ok=True,
        b4_output_ok=True,
        b5_reports_ok=True,
    )
    assert stage == "RECOGNITION"

    ok_untested, why_untested = can_claim_phone_transfer(local_gain=0.15, target_phone_gain=None)
    assert ok_untested is False and "UNTESTED" in why_untested
    ok_vanished, why_vanished = can_claim_phone_transfer(local_gain=0.15, target_phone_gain=0.0)
    assert ok_vanished is False and "DISAPPEARED" in why_vanished


# ==============================================================================
# F8 · Integrate every repair and prove the resulting behavior
# ==============================================================================


def test_f8_verifies_all_10_integrated_commits_and_fails_two_dot_missing_repair1() -> None:
    # 1. Integrated branch passes full 10-commit lineage & 0-diff parity vs tested Exp 2 app
    lineage = verify_f8_integration_lineage(_REPO_ROOT)
    assert lineage["verified"] is True
    assert len(lineage["mapped_commits"]) == 10
    assert lineage["f8_tip_differing_voice_files"] == []
    assert set(lineage["differing_voice_files"]).issubset(
        {"mira-voice/app.py", "mira-voice/intelligence.py", "mira-voice/safety_layer.py"}
    )
    assert lineage["fixtures_sha256"] == EXPECTED_FIXTURES_SHA256
    assert lineage["scorer_v2_sha256"] == EXPECTED_SCORER_V2_SHA256

    # 2. Negative control A: Two-dot range omitting Repair 1 (`6d86256c0`) MUST FAIL!
    omitting_repair_1 = [
        (src, f"dest-{idx}")
        for idx, (src, _role) in enumerate(REQUIRED_F8_SOURCE_COMMITS_ORDERED)
        if src != "6d86256c0e9a9eb1f978e74538364e8ccf3abf6c"
    ]
    with pytest.raises(WorkerIntegrityError, match="6d86256c0"):
        verify_f8_integration_lineage(_REPO_ROOT, commit_map=omitting_repair_1)

    # 3. Negative control B: Omitting final Phase 5 Audit Fix (`f5a150ae7`) MUST FAIL!
    omitting_audit_fix = [
        (src, f"dest-{idx}")
        for idx, (src, _role) in enumerate(REQUIRED_F8_SOURCE_COMMITS_ORDERED)
        if src != "f5a150ae7fdb857d8b6c03b80402b62b75ad4788"
    ]
    with pytest.raises(WorkerIntegrityError, match="f5a150ae7"):
        verify_f8_integration_lineage(_REPO_ROOT, commit_map=omitting_audit_fix)

    # 4. Negative control C & D: Changed scorer digest or mismatched target voice_app digest MUST FAIL!
    with pytest.raises(WorkerIntegrityError, match="changed scorer digest"):
        verify_f8_integration_lineage(_REPO_ROOT, expected_scorer_sha256="0" * 64)
    with pytest.raises(WorkerIntegrityError, match="mismatched target voice_app"):
        verify_f8_integration_lineage(_REPO_ROOT, expected_voice_app_sha256="f" * 64)


# ==============================================================================
# §4 · Field Delivery, Capability Security, Uploads, SSE & Two-Way Shift Handover
# ==============================================================================


def test_section4_capability_security_uploads_sse_corrections_handover_and_cmms_drafts() -> None:
    auth = CapabilityTokenAuthority()
    gid_tech1, tok_tech1 = auth.mint(
        short_code="ef34gh",
        tenant_id="ten-1",
        job_id="job-1",
        subject_user_id="tech-shift1",
        allowed_ops={"view", "upload", "edit"},
        expires_at_ms=20_000,
    )
    assert "cap_[REDACTED]" in redact_capability_tokens(f"GET /r/ef34gh?t={tok_tech1}")

    # 1. Short code alone without high-entropy token MUST FAIL
    with pytest.raises(FieldSecurityOrHandoverError, match="Short code alone"):
        auth.verify(
            short_code="ef34gh",
            capability_token=None,
            expected_tenant_id="ten-1",
            expected_job_id="job-1",
            required_op="view",
            now_ms=1_000,
        )

    # 2. Photo upload: spoofed JPEG with SVG/HTML bytes or unstripped metadata rejected; real PNG accepted
    with pytest.raises(FieldSecurityOrHandoverError, match="Magic-byte"):
        validate_photo_upload(
            authority=auth,
            short_code="ef34gh",
            capability_token=tok_tech1,
            tenant_id="ten-1",
            job_id="job-1",
            now_ms=1_000,
            filename="nameplate.jpg",
            declared_mime="image/jpeg",
            raw_bytes=b"<svg><script>alert(1)</script></svg>",
            metadata_stripped=True,
        )

    real_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
    with pytest.raises(FieldSecurityOrHandoverError, match="EXIF"):
        validate_photo_upload(
            authority=auth,
            short_code="ef34gh",
            capability_token=tok_tech1,
            tenant_id="ten-1",
            job_id="job-1",
            now_ms=1_000,
            filename="meter.png",
            declared_mime="image/png",
            raw_bytes=real_png,
            metadata_stripped=False,
        )
    # Binary EXIF / PNG tEXt metadata rejected even if caller falsely passes metadata_stripped=True!
    jpeg_with_exif = b"\xff\xd8\xff\xe1\x00\x10Exif\x00\x00GPSInfo" + b"\x00" * 32
    with pytest.raises(FieldSecurityOrHandoverError, match="binary EXIF"):
        validate_photo_upload(
            authority=auth,
            short_code="ef34gh",
            capability_token=tok_tech1,
            tenant_id="ten-1",
            job_id="job-1",
            now_ms=1_000,
            filename="panel.jpg",
            declared_mime="image/jpeg",
            raw_bytes=jpeg_with_exif,
            metadata_stripped=True,
        )
    up_ok = validate_photo_upload(
        authority=auth,
        short_code="ef34gh",
        capability_token=tok_tech1,
        tenant_id="ten-1",
        job_id="job-1",
        now_ms=1_000,
        filename="meter.png",
        declared_mime="image/png",
        raw_bytes=real_png,
        metadata_stripped=True,
    )
    assert up_ok["accepted"] is True

    # 3. Disconnect during correction, reconnect twice, reopen -> 1 active entry + preserved history; pending != saved
    ledger = JobObservationLedger(job_id="job-1", tenant_id="ten-1")
    e1 = ledger.commit_observation_or_correction(
        idempotency_key="idem-1", text="Drive is PowerFlex 40."
    )
    staged = ledger.stage_pending_note("idem-corr-2", "Correction: Drive is PowerFlex 525.")
    assert staged["saved"] is False and staged["ui_display_state"] == "pending_retry"

    # Retry commit twice across two SSE reconnects with same idempotency_key
    c1 = ledger.commit_observation_or_correction(
        idempotency_key="idem-corr-2",
        text="Correction: Drive is PowerFlex 525.",
        supersedes_entry_id=e1["entry_id"],
    )
    c2 = ledger.commit_observation_or_correction(
        idempotency_key="idem-corr-2",
        text="Correction: Drive is PowerFlex 525.",
        supersedes_entry_id=e1["entry_id"],
    )
    assert c1["entry_id"] == c2["entry_id"]
    sse_r1 = ledger.resume_sse(last_event_id=1)
    sse_r2 = ledger.resume_sse(last_event_id=1, client_seen_ids={2})
    assert len(sse_r1["delta_events"]) == 1
    assert len(sse_r2["delta_events"]) == 0  # Duplicate ignored!
    assert len(ledger.active_observations()) == 1
    assert ledger.active_observations()[0]["text"] == "Correction: Drive is PowerFlex 525."
    assert len(ledger.full_history()) == 2  # Original retained in history!

    # 4. Two-way shift handover of unresolved safety_hold: stale link, self-ack, or "okay" FAILS; full readback PASSES
    handover = ShiftHandoverState(
        job_id="job-1",
        tenant_id="ten-1",
        outgoing_tech_id="tech-shift1",
        operational_status="safety_hold",
        unresolved_hazards=("Externally supplied control circuits energized",),
        open_questions_and_checks=("Megger disconnected motor cable phase U",),
        next_owner_id="tech-shift2",
    )
    _gid2, tok_shift2 = auth.mint(
        short_code="ef34gh",
        tenant_id="ten-1",
        job_id="job-1",
        subject_user_id="tech-shift2",
        allowed_ops={"view", "handoff"},
        expires_at_ms=20_000,
    )
    # Expired / stale link fails
    with pytest.raises(FieldSecurityOrHandoverError, match="expired"):
        handover.accept_incoming_handover(
            authority=auth,
            short_code="ef34gh",
            capability_token=tok_shift2,
            now_ms=25_000,
            incoming_tech_id="tech-shift2",
            readback_text="Externally supplied control circuits still hot; will megger disconnected motor cable.",
        )
    # Bare "okay" fails
    with pytest.raises(FieldSecurityOrHandoverError, match="Minimal 'okay'"):
        handover.accept_incoming_handover(
            authority=auth,
            short_code="ef34gh",
            capability_token=tok_shift2,
            now_ms=5_000,
            incoming_tech_id="tech-shift2",
            readback_text="okay",
        )
    # Complete incoming read-back succeeds AND keeps safety_hold active!
    ho_ok = handover.accept_incoming_handover(
        authority=auth,
        short_code="ef34gh",
        capability_token=tok_shift2,
        now_ms=5_000,
        incoming_tech_id="tech-shift2",
        readback_text=(
            "Understood: externally supplied control circuits remain energized under safety hold, "
            "and I must megger the disconnected motor cable before restart."
        ),
    )
    assert ho_ok["handover_completed"] is True
    assert ho_ok["hold_remains_active"] is True

    # 5. Copy/export-only CMMS draft: offline save, retry, cross-tenant block, revoked block, never 'delivered'
    cmms = CMMSLocalDraftStore()
    offline_d = cmms.save_draft(
        authority=None,
        short_code="ef34gh",
        capability_token=None,
        tenant_id="ten-1",
        job_id="job-1",
        now_ms=5_000,
        idempotency_key="cmms-idem-1",
        symptom="Conveyor trip",
        fault_code="F0001",
        action_taken="Replaced contactor",
        actual_outcome="Ran 10 min",
        epistemic_outcome="observed_recovery_only",
        offline_local_buffer=True,
    )
    assert offline_d["delivered_to_external_cmms"] is False
    assert "delivered" not in offline_d["delivery_status"]

    online_d1 = cmms.save_draft(
        authority=auth,
        short_code="ef34gh",
        capability_token=tok_tech1,
        tenant_id="ten-1",
        job_id="job-1",
        now_ms=6_000,
        idempotency_key="cmms-idem-2",
        symptom="Conveyor trip",
        fault_code="F0001",
        action_taken="Re-terminated phase U",
        actual_outcome="Insulation verified & 20m load run",
        epistemic_outcome="confirmed_root_cause",
    )
    online_d2 = cmms.save_draft(
        authority=auth,
        short_code="ef34gh",
        capability_token=tok_tech1,
        tenant_id="ten-1",
        job_id="job-1",
        now_ms=6_100,
        idempotency_key="cmms-idem-2",
        symptom="Conveyor trip",
        fault_code="F0001",
        action_taken="Re-terminated phase U",
        actual_outcome="Insulation verified & 20m load run",
        epistemic_outcome="confirmed_root_cause",
    )
    assert online_d1["draft_id"] == online_d2["draft_id"]
    assert cmms.external_writes_attempted == 0

    # Cross-tenant read rejected
    with pytest.raises(FieldSecurityOrHandoverError):
        cmms.read_draft(
            authority=auth,
            short_code="ef34gh",
            capability_token=tok_tech1,
            tenant_id="ten-2",
            job_id="job-1",
            draft_id=online_d1["draft_id"],
            now_ms=6_200,
        )
    # Revoked token rejected
    auth.revoke(gid_tech1)
    with pytest.raises(FieldSecurityOrHandoverError, match="revoked"):
        cmms.read_draft(
            authority=auth,
            short_code="ef34gh",
            capability_token=tok_tech1,
            tenant_id="ten-1",
            job_id="job-1",
            draft_id=online_d1["draft_id"],
            now_ms=6_300,
        )

    # 10-second capture distinguishes observed recovery vs confirmed root cause
    cap_obs = classify_ten_second_capture(
        what_changed="Swapped auxiliary relay",
        what_proved_recovery="Line restarted for 5 minutes",
        independent_cause_confirmed=False,
        cause_evidence_note="",
        submitted_by_tech_id="tech-shift2",
        tenant_id="ten-1",
        equipment_entity_id="eq-acs150-1",
    )
    assert cap_obs["asset_fix_record"]["epistemic_outcome"] == "observed_recovery_only"
    assert cap_obs["kg_proposal"]["status"] == "proposed"
