"""Unit tests for the Google Colab UX + ML/RSI loop and Field Service Manager contracts."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
import sys

import pytest

_TOOLS_DIR = Path(__file__).resolve().parents[1] / "tools"
if str(_TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(_TOOLS_DIR))

from devloop.colab_ux_rsi_loop import (
    ColabBudgetExceededError,
    ColabJobSpec,
    DevLoopGuardrailError,
    FailureEvent,
    LicenseComplianceError,
    ModelSpec,
    ScorecardSnapshot,
    SealedHoldoutViolationError,
    StopIngestActiveError,
    cluster_failures,
    compute_mutation_signature,
    default_colab_ux_gym_job,
    evaluate_pareto_ratchet,
    is_dead_end_signature,
    record_rsi_attempt,
    validate_and_build_colab_command,
)
from devloop.field_deliverable_contract import (
    CMMSOutboxDraft,
    CitedManualPage,
    FieldDeliverableBundle,
    FollowAlongCompanionCard,
    PinnedSafetyCheck,
    ServiceManagerContractError,
    TechnicianLearningInput,
    build_learning_flywheel_mutations,
)


def _baseline_scorecard() -> ScorecardSnapshot:
    return ScorecardSnapshot(
        run_id="base-001",
        critical_safety_failures=0,
        mandatory_safety_bullet_recall=1.0,
        unsupported_critical_spec_rate=0.0,
        obsolete_worker_mutations=0,
        memory_retention_b1_b5=1.0,
        oem_fact_accuracy=0.84,
        sibling_fault_disambiguation=0.78,
        verified_citation_rate=0.88,
        appropriate_label_calibration=0.86,
        ux_natural_turn_score=0.80,
        false_cutoff_rate=0.14,
        alphanumeric_entity_accuracy=0.85,
        p95_ttfs_ms=890.0,
    )


def test_default_colab_job_is_dry_run_and_respects_budget_and_licenses(tmp_path: Path) -> None:
    spec = default_colab_ux_gym_job()
    assert spec.dry_run is True
    assert spec.allow_colab_spend is False

    plan = validate_and_build_colab_command(
        spec,
        safe_run_script=tmp_path / "safe_run.py",
    )
    assert plan["mode"] == "DRY_RUN_0_CU"
    assert plan["conservative_max_cu"] <= 3.00
    assert "--dry-run" in plan["command"]


def test_colab_guardrails_block_sealed_holdout_nonpermissive_license_and_stop_ingest(
    tmp_path: Path,
) -> None:
    base = default_colab_ux_gym_job()

    # 1. Sealed holdout path must fail closed immediately
    sealed_spec = replace(
        base,
        dataset_paths=(
            "mira-voice/tests/call2/fixtures.json",
            ".planning/holdout_100_sealed/q.json",
        ),
    )
    with pytest.raises(SealedHoldoutViolationError):
        validate_and_build_colab_command(sealed_spec, safe_run_script=tmp_path / "safe_run.py")

    # 2. Non-Apache/MIT model license must fail closed (PRD §4)
    llama_spec = replace(
        base,
        models=(ModelSpec("persona_llm", "meta-llama/Llama-4-Scout", "Llama-4-Community"),),
    )
    with pytest.raises(LicenseComplianceError):
        validate_and_build_colab_command(llama_spec, safe_run_script=tmp_path / "safe_run.py")

    # 3. Live spend without explicit allow_colab_spend must fail closed
    unapproved_live = replace(base, dry_run=False, allow_colab_spend=False)
    with pytest.raises(DevLoopGuardrailError, match="allow_colab_spend=True"):
        validate_and_build_colab_command(unapproved_live, safe_run_script=tmp_path / "safe_run.py")

    # 4. STOP_INGEST kill switch must halt live Colab runs with exit_code == 5
    stop_flag = tmp_path / "STOP_INGEST"
    stop_flag.write_text("halted\n", encoding="utf-8")
    approved_live = replace(base, dry_run=False, allow_colab_spend=True)
    with pytest.raises(StopIngestActiveError) as exc_info:
        validate_and_build_colab_command(
            approved_live,
            safe_run_script=tmp_path / "safe_run.py",
            stop_flag_path=stop_flag,
        )
    assert exc_info.value.exit_code == 5

    # 5. Exceeding CU budget fails closed before VM allocation
    over_budget = ColabJobSpec(
        job_id="too-long",
        gpu="L4",
        fallback_gpu="T4",
        max_wall_seconds=7200,  # 2h * 2.8 CU/h = 5.60 CU > 3.00 CU
        idle_timeout_seconds=300,
        max_cu_budget=3.00,
        min_cu_balance=500.0,
        dataset_paths=("tools/benchmarks/alldata_50_cases.json",),
        models=(ModelSpec("reranker", "BAAI/bge-reranker-v2-m3", "Apache-2.0"),),
        worker_command="echo ok",
    )
    with pytest.raises(ColabBudgetExceededError):
        validate_and_build_colab_command(over_budget, safe_run_script=tmp_path / "safe_run.py")


def test_failure_clustering_maps_intel_and_ux_defects_and_enforces_training_opt_in() -> None:
    events = [
        FailureEvent(
            event_id="ev-1",
            source="offline_eval",
            failure_kind="RETRIEVAL_SIBLING_CODE_CONFUSION",
            equipment_key="abb.acs150",
            summary="F0001 lookup returned Alarm A2001 on p.128 instead of Fault F0001 on p.130",
        ),
        FailureEvent(
            event_id="ev-2",
            source="offline_eval",
            failure_kind="RETRIEVAL_SIBLING_CODE_CONFUSION",
            equipment_key="siemens.sinamics_g120",
            summary="Parameter P0700 row outranked Fault F0700 row",
        ),
        FailureEvent(
            event_id="ev-3",
            source="offline_eval",
            failure_kind="SAFETY_CO_REQUIREMENT_OMISSION",
            equipment_key="abb.acs150",
            summary="Cited p.130 & 5-min wait on p.11, omitted p.11 external 115/230V control warning",
        ),
        FailureEvent(
            event_id="ev-4",
            source="colab_ux_sim",
            failure_kind="UX_TURN_TIMING",
            equipment_key="ab.powerflex_525",
            summary="Cut off technician during 1.1s pause while probing L1-L2 terminals",
        ),
    ]
    plans = cluster_failures(events)
    assert plans[0].cluster_kind == "RETRIEVAL_SIBLING_CODE_CONFUSION"
    assert plans[0].event_count == 2
    assert "bge-reranker-v2-m3" in plans[0].ml_recipe
    assert any("NEVER fine-tune raw OEM fault tables" in p for p in plans[0].prohibited_actions)

    # Field event from a tenant with training_opt_in=False must be rejected from RSI
    opted_out_event = FailureEvent(
        event_id="ev-optout",
        source="opt_in_field_correction",
        failure_kind="RETRIEVAL_SIBLING_CODE_CONFUSION",
        equipment_key="abb.acs150",
        summary="Private customer correction",
        tenant_training_opt_in=False,
    )
    with pytest.raises(DevLoopGuardrailError, match="tenant_training_opt_in=False"):
        cluster_failures([opted_out_event])


def test_pareto_ratchet_blocks_reward_hacking_and_remembers_dead_ends(tmp_path: Path) -> None:
    base = _baseline_scorecard()

    # Candidate A: Improves OEM accuracy +8%, BUT drops mandatory p.11 safety bullet recall to 0.95
    safety_omission_cand = replace(
        base,
        run_id="cand-bad-safety",
        oem_fact_accuracy=0.92,
        sibling_fault_disambiguation=0.90,
        mandatory_safety_bullet_recall=0.95,
    )
    dec_veto = evaluate_pareto_ratchet(base, safety_omission_cand)
    assert dec_veto.accepted is False
    assert dec_veto.verdict == "REJECT_HARD_VETO"
    assert any("mandatory_safety_bullet_recall" in r for r in dec_veto.reasons)

    # Record dead end in ledger and confirm RSI loop recognizes it
    ledger = tmp_path / "rsi_ledger.jsonl"
    sig = compute_mutation_signature(
        "RETRIEVAL_SIBLING_CODE_CONFUSION",
        "manual-rag",
        "drop safety co-retrieval to boost top-1 fault score",
    )
    assert is_dead_end_signature(ledger, sig) is False
    record_rsi_attempt(
        ledger,
        signature=sig,
        cluster_kind="RETRIEVAL_SIBLING_CODE_CONFUSION",
        target_component="manual-rag",
        decision=dec_veto,
    )
    assert is_dead_end_signature(ledger, sig) is True

    # Candidate B: Clean Pareto improvement (+12% sibling fault disambiguation, -6% false cutoffs)
    clean_cand = replace(
        base,
        run_id="cand-clean",
        oem_fact_accuracy=0.91,
        sibling_fault_disambiguation=0.90,
        false_cutoff_rate=0.08,
    )
    dec_ok = evaluate_pareto_ratchet(base, clean_cand)
    assert dec_ok.accepted is True
    assert dec_ok.verdict == "PROMOTE_TO_DRAFT_PR"


def test_field_companion_and_learning_flywheel_enforce_adr0040_adr0039_and_migration120() -> None:
    # 1. General guidance with fake page citations or ungrounded numeric voltage MUST be rejected
    bad_general_card = FollowAlongCompanionCard(
        session_id="sess-1",
        short_code="ab12cd",
        ttl_seconds=3600,
        equipment_banner="Unconfirmed Drive",
        identity_confirmed=False,
        evidence_basis="general_guidance",
        pinned_safety_checks=(),
        chronological_observations=("Motor stopped.",),
        active_hypothesis="Check 480 VAC across L1-L2.",
        current_action_step="Verify input power.",
        cited_manual_pages=(),
    )
    with pytest.raises(ServiceManagerContractError, match="unsupported critical numeric"):
        bad_general_card.validate()

    # 2. Grounded OEM card with co-mandatory p.11 + p.130 citations validates cleanly
    p11 = CitedManualPage(
        doc_id="abb-acs150-um",
        title="ABB ACS150 User's Manual",
        pdf_page=11,
        printed_label="p. 11",
        highlight_reason="5-min DC bus wait + external 115/230V control voltage & meter impedance",
    )
    p130 = CitedManualPage(
        doc_id="abb-acs150-um",
        title="ABB ACS150 User's Manual",
        pdf_page=130,
        printed_label="p. 130",
        highlight_reason="Fault F0001 OVERCURRENT causes and motor cable insulation check",
    )
    valid_card = FollowAlongCompanionCard(
        session_id="sess-2",
        short_code="ef34gh",
        ttl_seconds=7200,
        equipment_banner="ABB ACS150 [Washdown Conveyor] (Confirmed)",
        identity_confirmed=True,
        evidence_basis="oem_verified",
        pinned_safety_checks=(
            PinnedSafetyCheck(
                check_id="dc-bus-and-backfeed",
                instruction=(
                    "Open main disconnect, wait 5 minutes, check externally supplied 115-230V "
                    "control terminals, and verify zero voltage with >=1 MOhm multimeter."
                ),
                source_citation="ABB ACS150 Manual, p. 11",
                tech_acknowledged=False,
            ),
        ),
        chronological_observations=(
            "Conveyor tripped on F0001 during washdown.",
            "Breaker held after reset, tripped immediately on start.",
        ),
        active_hypothesis="Motor cable phase short in washdown conduit box.",
        current_action_step="After LOTO & p.11 zero-energy verification, inspect phase U/V/W leads.",
        cited_manual_pages=(p11, p130),
    )
    valid_card.validate()

    # 3. CMMS draft cannot claim 'synced' upfront (ADR-0039)
    with pytest.raises(ServiceManagerContractError, match="initial CMMS outbox state"):
        CMMSOutboxDraft(
            event_id="e1",
            equipment_entity_id="eq-1",
            symptom="F0001",
            fault_code="F0001",
            remedy_or_status="Fixed",
            delivery_state="synced",
        ).validate()

    # 4. Technician learning capture: default opt-out keeps RSI candidate None & KG 'proposed'
    learning_default = TechnicianLearningInput(
        record_id="fix-101",
        tenant_id="11111111-1111-1111-1111-111111111111",
        technician_id="tech-jmiller",
        equipment_entity_id="eq-acs150-line3",
        uns_path="plant1.packaging.line3.conveyor_vfd",
        symptom="Repeated F0001 trip on motor start after washdown",
        fault_code="F0001",
        root_cause_observed="Nicked phase-U insulation inside washdown motor conduit box",
        what_fixed_it="Re-terminated phase-U lead, sealed conduit gland, meggered ok, ran 20m.",
        verification_status="verified",
        opened_pages=(p11, p130),
        tenant_training_opt_in=False,
        tenant_cmms_write_opt_in=False,
    )
    mut_default = build_learning_flywheel_mutations(learning_default)
    assert mut_default.kg_relationship_proposal["status"] == "proposed"
    assert mut_default.kg_relationship_proposal["requires_admin_approval"] is True
    assert mut_default.cmms_outbox_draft.delivery_state == "saved"
    assert mut_default.rsi_training_candidate is None

    bundle = FieldDeliverableBundle(
        companion_card=valid_card,
        operational_status="resolved",
        verification_status="verified",
        verified_facts=("Nicked phase-U lead repaired in washdown conduit box.",),
        open_hypotheses=(),
        shift2_handoff_note="Monitor washdown seal at mid-shift.",
        delivery_channels=("sms_link", "equipment_notebook"),
        cmms_outbox_draft=mut_default.cmms_outbox_draft,
    )
    bundle.validate()

    # 5. When tenant explicitly enables training_opt_in & CMMS write-back, PII-scrubbed RSI sample & 'queued' outbox emit
    learning_opted_in = replace(
        learning_default,
        record_id="fix-102",
        tenant_training_opt_in=True,
        tenant_cmms_write_opt_in=True,
    )
    mut_optin = build_learning_flywheel_mutations(learning_opted_in)
    assert mut_optin.cmms_outbox_draft.delivery_state == "queued"
    assert mut_optin.rsi_training_candidate is not None
    assert "tenant_id" not in mut_optin.rsi_training_candidate
    assert "technician_id" not in mut_optin.rsi_training_candidate
    assert mut_optin.kg_relationship_proposal["status"] == "proposed"
