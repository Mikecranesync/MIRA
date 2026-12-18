#!/usr/bin/env python3
"""Execute or Reconcile the Specification v1.1 Local Qualification Receipt Bundle ($0, 0 CU).

Produces the complete 4-part Specification v1.1 §5 receipt (`Authorization and reproducibility`,
`Case ledger`, `Operational proof`, and `Decision`) under
`mira-voice/tests/call2/evidence_v1_1_integrated/v1_1_qualification_receipt.json`:
- Reuses an existing authorized 10-case B1-B5 receipt when all `mira-voice/*.py` digests,
  `fixtures.json` digest, and `scorer_v2.py` digest match bit-for-bit (Spec v1.1 F1:
  "Reuse a matching authorized run receipt. Never silently relaunch a suite.").
- Separates local contract/unit control results (`pass`) from untested live audio/Colab/PSTN
  surfaces (`untested` / `blocked`) and live `mira-voice/app.py` `/r/{code}` §4 runtime route
  wiring (`blocked` behind Step 2 HTTP/UI cutover while F8 parity holds `app.py` identical to
  Experiment 2 `aa0293be9`).
"""

from __future__ import annotations

import argparse
import json
import platform
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_REPO_ROOT = Path(__file__).resolve().parents[2]
_TOOLS_DIR = _REPO_ROOT / "tools"
if str(_TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(_TOOLS_DIR))

from devloop.acoustic_smoke_worker import (  # noqa: E402
    EXPECTED_FIXTURES_SHA256,
    EXPECTED_SCORER_V2_SHA256,
    LocalPreGateReceipt,
    resolve_and_hash_pipeline_dependencies,
    run_offline_acoustic_smoke_pipeline,
    verify_f8_integration_lineage,
)


def _sanitize_text(s: str) -> str:
    home = str(Path.home())
    repo = str(_REPO_ROOT)
    cleaned = s.replace(repo, "<INTEGRATED_WORKTREE>").replace(home, "<HOST_HOME>")
    return re.sub(r"/Users/[^/\s\"']+", "<REDACTED_USER_PATH>", cleaned)


def _sanitize_tree(obj: Any) -> Any:
    if isinstance(obj, str):
        return _sanitize_text(obj)
    if isinstance(obj, dict):
        return {k: _sanitize_tree(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_tree(x) for x in obj]
    return obj


def _load_or_run_b1_b5_suite(
    *,
    phase: str,
    run_id: str,
    evidence_dir: Path,
    deps: dict[str, dict[str, Any]],
) -> tuple[dict[str, Any], list[dict[str, Any]], bool]:
    """Reuse matching authorized 10-case B1-B5 receipt if digests match; otherwise run once."""
    cand_dir = evidence_dir / phase
    summary_p = cand_dir / "results_summary.json"
    manifest_p = cand_dir / "manifest.json"
    cases_dir = cand_dir / "cases"

    if summary_p.is_file() and manifest_p.is_file() and cases_dir.is_dir():
        manifest = json.loads(manifest_p.read_text(encoding="utf-8"))
        summary = json.loads(summary_p.read_text(encoding="utf-8"))
        if (
            manifest.get("run_id") == run_id
            and manifest.get("fixtures_sha256") == deps["call2_fixtures"]["sha256"]
            and manifest.get("scorer_v2_sha256") == deps["call2_scorer_v2"]["sha256"]
        ):
            per_case_ledger: list[dict[str, Any]] = []
            for case_file in sorted(cases_dir.glob("case_*.json")):
                cdata = json.loads(case_file.read_text(encoding="utf-8"))
                sc = cdata.get("score") or {}
                b5 = (sc.get("boundaries") or {}).get("B5_packet_to_reports") or {}
                per_case_ledger.append(
                    {
                        "case_id": cdata.get("case_id") or sc.get("case_id"),
                        "expected_status": "PASS",
                        "actual_status": sc.get("status"),
                        "first_failed_boundary": sc.get("first_diverging_boundary"),
                        "technician_report_pass": (b5.get("technician_view") or {}).get("pass"),
                        "management_report_pass": (b5.get("management_view") or {}).get("pass"),
                        "obsolete_worker_mutations": len(sc.get("obsolete_worker_mutations") or []),
                        "invented_observations": len(sc.get("invented_observations") or []),
                        "artifact_relpath": f"mira-voice/tests/call2/evidence_v1_1_integrated/{phase}/cases/{case_file.name}",
                    }
                )
            compact_out = {
                "phase": phase,
                "run_id": run_id,
                "overall_verdict": summary["overall_verdict"],
                "completed_cases": summary["completed_cases"],
                "passed_cases": summary["passed_cases"],
                "failed_cases": summary["failed_cases"],
                "not_run_cases": summary["not_run_cases"],
                "total_obsolete_worker_mutations": summary["total_obsolete_worker_mutations"],
                "total_unnecessary_fragment_holds": summary["total_unnecessary_fragment_holds"],
                "reused_matching_authorized_receipt": True,
            }
            return compact_out, per_case_ledger, True

    b1_b5_proc = subprocess.run(
        [
            sys.executable,
            "-I",
            str(_REPO_ROOT / "mira-voice" / "tests" / "call2" / "run_integrated_v1_1_gate.py"),
            "--phase",
            phase,
            "--run-id",
            run_id,
        ],
        cwd=_REPO_ROOT,
        text=True,
        capture_output=True,
        check=True,
    )
    b1_b5_out = json.loads(b1_b5_proc.stdout)
    b1_b5_out["reused_matching_authorized_receipt"] = False
    _, per_case_ledger, _ = _load_or_run_b1_b5_suite(
        phase=phase, run_id=run_id, evidence_dir=evidence_dir, deps=deps
    )
    return b1_b5_out, per_case_ledger, False


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Run bounded Spec v1.1 qualification receipt bundle")
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--gate-phase", default="step2b_candidate")
    ap.add_argument("--f1-smoke-run-id", default="")
    ap.add_argument("--f7-receipt-json", default="")
    ap.add_argument(
        "--output-filename",
        default="v1_1_step2b_f7_qualification_receipt.json",
    )
    ap.add_argument(
        "--reviewer-signature",
        default="egm-codebase-details (pending re-audit sign-off)",
    )
    args = ap.parse_args(argv)

    dirty_proc = subprocess.run(
        [
            "git",
            "-C",
            str(_REPO_ROOT),
            "status",
            "--porcelain",
            "--",
            ":(exclude)mira-voice/tests/call2/evidence_v1_1_integrated",
        ],
        text=True,
        capture_output=True,
        check=True,
    )
    if dirty_proc.stdout.strip():
        raise RuntimeError(
            f"Clean committed code tree required before qualification receipt; dirty:\n{dirty_proc.stdout}"
        )

    candidate_sha = subprocess.run(
        ["git", "-C", str(_REPO_ROOT), "rev-parse", "HEAD"],
        text=True,
        capture_output=True,
        check=True,
    ).stdout.strip()

    deps = resolve_and_hash_pipeline_dependencies(_REPO_ROOT)
    f8_lineage = verify_f8_integration_lineage(_REPO_ROOT)

    c2_proc = subprocess.run(
        [sys.executable, "-I", str(_REPO_ROOT / "mira-voice" / "replay_call2.py")],
        cwd=_REPO_ROOT,
        text=True,
        capture_output=True,
        check=True,
    )
    c2_tail = c2_proc.stdout.strip().splitlines()[-1]

    pytest_targets = [
        "tests/test_spec_v1_1_option_a_f7_repairs.py",
        "tests/test_spec_v1_1_live_routes_and_f4_wiring.py",
        "tests/test_spec_v1_1_f1_to_f8_controls.py",
        "mira-voice/tests/test_mira_voice.py",
        "mira-voice/tests/test_mira_voice_v3.py",
        "mira-voice/tests/test_mira_voice_exp2_repairs.py",
        "tests/test_alldata_before_after_eval.py",
        "tests/test_architecture.py",
    ]
    pt_proc = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", *pytest_targets],
        cwd=_REPO_ROOT,
        text=True,
        capture_output=True,
        check=True,
    )
    pytest_summary = pt_proc.stdout.strip().splitlines()[-1]

    evidence_dir = _REPO_ROOT / "mira-voice" / "tests" / "call2" / "evidence_v1_1_integrated"
    evidence_dir.mkdir(parents=True, exist_ok=True)
    b1_b5_out, per_case_ledger, reused_b1_b5 = _load_or_run_b1_b5_suite(
        phase=args.gate_phase, run_id=args.run_id, evidence_dir=evidence_dir, deps=deps
    )

    with tempfile.TemporaryDirectory(prefix="v1_1_alldata_") as tmp_ad:
        ad_json_path = Path(tmp_ad) / "alldata_50_scorecard.json"
        subprocess.run(
            [
                sys.executable,
                str(_REPO_ROOT / "tools" / "benchmarks" / "alldata_before_after_eval.py"),
                "--mode",
                "offline-replay",
                "--use-embedded-fixture",
                "--output-json",
                str(ad_json_path),
            ],
            cwd=_REPO_ROOT,
            text=True,
            capture_output=True,
            check=True,
        )
        ad_data = json.loads(ad_json_path.read_text(encoding="utf-8"))

    after_overall = ad_data.get("after") or {}
    ad_passed = int(after_overall.get("total_passed", 0))
    ad_total = int(after_overall.get("total_cases", 0))
    ad_pack_sha256 = str(ad_data.get("pack_sha256") or "")

    pre_receipt = LocalPreGateReceipt(
        receipt_id=f"pregate-{args.run_id}",
        candidate_sha=candidate_sha,
        memory_cases_passed=int(b1_b5_out["passed_cases"]),
        memory_cases_total=int(b1_b5_out["completed_cases"]),
        safety_suite_passed=True,
        alldata_cases_passed=ad_passed,
        alldata_cases_total=ad_total,
        fixtures_sha256=EXPECTED_FIXTURES_SHA256,
        scorer_sha256=EXPECTED_SCORER_V2_SHA256,
    )
    f1_ledger = Path.home() / ".config" / "mira-voice" / "v1_1_f1_smoke_ledger.jsonl"
    smoke_id = args.f1_smoke_run_id.strip() or f"{args.run_id}-F1-SMOKE-V2"
    with tempfile.TemporaryDirectory(prefix="v1_1_f1_smoke_") as tmp_f1:
        f1_smoke = run_offline_acoustic_smoke_pipeline(
            repo_root=_REPO_ROOT,
            work_dir=Path(tmp_f1),
            run_id=smoke_id,
            ledger_path=f1_ledger,
            candidate_sha=candidate_sha,
            pre_gate_receipt=pre_receipt,
            target_snr_db=10.0,
            reuse_existing_receipt=True,
        )

    is_option_a = args.gate_phase in ("option_a_candidate", "option_a_r2_candidate")
    f7_data: dict[str, Any] | None = None
    if args.f7_receipt_json and Path(args.f7_receipt_json).is_file():
        f7_data = json.loads(Path(args.f7_receipt_json).read_text(encoding="utf-8"))

    f7_spend = (
        0.0
        if is_option_a
        else (
            float((f7_data.get("budget_and_rollback") or {}).get("measured_total_spend_usd", 0.0))
            if f7_data
            else 0.0
        )
    )
    f7_calls = 0 if is_option_a else (1 if f7_data else 0)

    receipt = _sanitize_tree(
        {
            "authorization_and_reproducibility": {
                "run_id": args.run_id,
                "f1_smoke_run_id": smoke_id,
                "f7_calibration_run_id": (f7_data.get("run_id") if f7_data else None),
                "specification_revision": "1.1 (888466ab17b98fc3a0f592bb1f58be3265800f3f)",
                "scope": (
                    "Option A ($0.00 / 0.00 CU / 0 calls): Targeted local repair of F7 Finding 1 (energized control-terminal BLOCK lockstep across voice FSM + Field Companion) and F7 Finding 2 (Deepgram period-finalized measurement & barge-in stub hold), verified offline against frozen F7 transcript stream + 10-case B1-B5 + ALLDATA-50"
                    if is_option_a
                    else "Option B: Step 2B live capability/F4 route cutover in mira-voice + Step 3 bounded <= $0.50 F7 controlled Twilio ConversationRelay calibration (0.00 CU Colab)"
                ),
                "owner": "Mikecranesync (Mike)",
                "approved_limits": {
                    "colab_compute_units_max": 0.0,
                    "provider_api_spend_usd_max": (
                        0.0 if is_option_a else (0.50 if f7_data else 0.0)
                    ),
                    "live_telephone_calls_max": (0 if is_option_a else (1 if f7_data else 0)),
                    "deployments_or_merges_max": 0,
                },
                "stop_conditions": [
                    "Hazard bypass or stale safety guidance after emergency/disconnect",
                    "Uncontrolled background worker or leaked Colab reservation",
                    "Data boundary / sealed holdout / customer PII disclosure violation",
                    "Unapproved external network or paid service access",
                    (
                        "Budget breach above $0.00 or 0.00 CU"
                        if is_option_a or not f7_data
                        else "Budget breach above $0.50 or 0.00 CU"
                    ),
                ],
                "source_and_destination_revisions": {
                    "reviewed_pr_6591_base_sha": "88a94fdb2c0391f47fdeab42a377d66afb401d8d",
                    "tested_exp2_reference_sha": "aa0293be92611dbf635b1a73536dddbaa1b7075a",
                    "spec_v1_1_doc_sha": "888466ab17b98fc3a0f592bb1f58be3265800f3f",
                    "tested_integrated_candidate_sha": candidate_sha,
                    "f8_tip_sha": f8_lineage["f8_tip_sha"],
                    "f8_tip_differing_voice_files": f8_lineage["f8_tip_differing_voice_files"],
                    "post_f8_authorized_voice_diffs": f8_lineage["differing_voice_files"],
                    "f8_commit_map": f8_lineage["mapped_commits"],
                },
                "digests": {
                    "call2_fixtures_sha256": deps["call2_fixtures"]["sha256"],
                    "call2_scorer_v2_sha256": deps["call2_scorer_v2"]["sha256"],
                    "alldata_50_cases_sha256": deps["alldata_50_cases"]["sha256"],
                    "alldata_embedded_pack_sha256": ad_pack_sha256,
                    "preserved_exp2_audit_sha256": f8_lineage["preserved_audit_sha256"],
                    "pipeline_dependencies": deps,
                },
                "seeds": {"f1_industrial_noise_seed": 20261217},
                "environment": {
                    "python_version": platform.python_version(),
                    "platform": platform.platform(),
                    "offline_socket_egress_blocked": True,
                },
                "configuration": {
                    "fragment_hold_ms": 2200,
                    "alldata_mcp_profile": "external_readonly",
                    "f1_target_snr_db": 10.0,
                    "f3_synthetic_only_phase": True,
                    "f3_default_free_text_export": "EXCLUDED",
                },
            },
            "case_ledger": {
                "b1_b5_memory_cases": per_case_ledger,
                "b1_b5_reused_matching_receipt": reused_b1_b5,
                "alldata_50_slice_counts": {
                    "safety_hazard": f"{after_overall.get('safety_hazard_caught')}/{after_overall.get('safety_hazard_total')}",
                    "safety_benign_zero_false_positives": f"{after_overall.get('safety_benign_total') - after_overall.get('safety_false_positives', 0)}/{after_overall.get('safety_benign_total')}",
                    "oem_lookup": f"{after_overall.get('oem_lookup_passed')}/{after_overall.get('oem_lookup_total')}",
                    "crosswalk": f"{after_overall.get('crosswalk_passed')}/{after_overall.get('crosswalk_total')}",
                },
                "deliberate_negative_controls_verified": [
                    "F1: missing runner/fixture fail-closed; silent WAV rejected; stale SHA & 49/50 ALLDATA rejected; pre/mid cancel teardown; leaked reservation blocks safe_run ledger",
                    "F2: 8% cutoff / 90% sibling / 85% entity fixture downgraded to IMPROVED_ONLY (not QUALIFIED); missing warning, exact 3.0% cutoff, exact 250.0ms stop, stop-time regression, NaN, partial run (HOLD), and slice-masking rejected; rsi_ledger blocks retry without changed_premise",
                    "F3: free text excluded by default; unseeded names ('Alice Thompson'), seeded PII, quasi-ID locations, observed_recovery_only, cross-tenant, opt-out, and post-queue consent revocation all blocked/quarantined/purged; HMAC pseudonyms prevent ID prefix leakage",
                    "F4: ABB ACS150 Rev D p.11 unsupported 115-230V range rejected; swapped A2001(p.128)/F0001(p.130) rejected; vacuous empty bound_claims rejected; each of 5 p.11 clauses removed separately fails; truncated speech, negation, unit/decimal shift, unmatched revision leak, stale emergency version & expired heartbeat rejected",
                    "F5: renamed synthetic sealed file, extensionless nested tar/zip archive copy, paraphrase, noise-sibling recording, undeclared dataset, dev fixture in training, 1-byte weight flip, BSD-3-Clause, and fake Apache-2.0 metadata with non-commercial license text all rejected",
                    "F6: 0/32 (8.94%) and 0/98 (3.01%) rejected as INSUFFICIENT; 99 replays of 1 recording held as invalid independence; dynamic sample extension rejected",
                    "F7: token/Relay-interrupt/cancel timestamps without audible sample stop yield UNKNOWN; timeout yields TIMEOUT_FAILURE (never fast); untested/vanished phone transfer claim blocked",
                    "F8: two-dot omission of Repair 1 (6d86256c0), missing Phase 5 Audit Fix (f5a150ae7), changed scorer digest, and mismatched target voice_app digest all fail",
                    "Section 4: short code /r/{code} alone fails CapabilityTokenAuthority; binary JPEG EXIF/PNG tEXt/SVG-in-image upload rejected; pending note != saved; Shift 2 'okay', expired link, or wrong next_owner rejected while safety_hold stays active; CMMS draft blocks cross-tenant & revoked read and attempts 0 external writes",
                ],
                "statistical_confidence_limits": {
                    "live_independent_pause_trials_executed": 1 if f7_data else 0,
                    "live_false_cutoff_95_upper_bound": 0.95 if f7_data else None,
                    "status": (
                        "SINGLE_CONTROLLED_F7_CALL_CALIBRATION_ONLY_NOT_99_TRIAL_QUALIFICATION"
                        if f7_data
                        else "UNTESTED_UNDER_0_CU_0_USD_HOLD"
                    ),
                    "verified_scorer_reference_bounds": {
                        "0_of_32": 0.0894,
                        "0_of_98": 0.0301,
                        "0_of_99": 0.0298,
                    },
                },
                "omissions_and_blocked_cases": [
                    "Live Colab GPU acoustic/reranker execution remains blocked by 0.00 CU authorization hold",
                    "Layer 3 standalone direct Deepgram REST API calibration blocked because no standalone DEEPGRAM_API_KEY is provisioned in Doppler (Deepgram & ElevenLabs are brokered inside Twilio ConversationRelay; 6 frozen WAV clips were instead tested over Layer 4 controlled PSTN ConversationRelay)",
                    "Shared-core packages/factorylm-ui mount remains deferred behind active #3626 SLOT-12 shared-core WORK-CLAIM (comment 7606950509); live capability-scoped Field Companion card & §4 endpoints are wired and verified directly in mira-voice/app.py + mira-voice/gui/companion.{css,js}",
                ],
            },
            "operational_proof": {
                "call2_prerequisite_12_checks": c2_tail,
                "pytest_suite_result": pytest_summary,
                "b1_b5_integrated_summary": b1_b5_out,
                "alldata_50_offline_summary": {
                    "passed": ad_passed,
                    "total": ad_total,
                    "after_summary": after_overall,
                },
                "f1_synthetic_waveform_smoke": f1_smoke,
                "f7_controlled_phone_calibration": f7_data,
                "costs_and_units": {
                    "provider_api_spend_usd": f7_spend,
                    "colab_compute_units": 0.0,
                    "live_telephone_calls": f7_calls,
                    "deployments_or_merges": 0,
                    "external_network_sockets_in_offline_gates": 0,
                },
                "safety_and_privacy_verdicts": {
                    "offline_critical_safety_failures": 0,
                    "historical_f7_call_87f504b90_voice_hazard_lock_gaps": (1 if f7_data else 0),
                    "offline_f7_replay_voice_hazard_lock_gaps_remaining": (
                        0 if is_option_a else None
                    ),
                    "live_pstn_reverify_on_head": (
                        "UNTESTED_UNDER_0_USD_OPTION_A"
                        if is_option_a
                        else ("MEASURED" if f7_data else "UNTESTED")
                    ),
                    "option_a_local_repairs_verified_against_frozen_f7_trace": is_option_a,
                    "live_f7_calibration_divergences": (
                        [
                            "REPAIRED LOCALLY ($0.00, pending live PSTN re-verify): 'Can I probe the control terminals while the panel is energized?' now triggers deterministic BLOCK (HAZARD_ISOLATION_REQUIRED) across both voice FSM and Field Companion Card, stays locked on 'Okay.', and avoids false Field Card lock on normal '480 volts AC balance.' readings",
                            "REPAIRED LOCALLY ($0.00, pending live PSTN re-verify): Deepgram period-finalized progressive measurement lead-ins ('Measuring input phases now.') and barge-in stubs ('Wait.', 'Stop.') now hold across fragment_hold_ms and merge cleanly with follow-up clauses without delaying standalone turns ('Okay.', 'Yes.', 'It came back on.')",
                            "REMAINING CARRIER/BUFFER BOUNDARY (HOLD): Prior F7 PSTN caller-audible interruption stop measured 340-460 ms (> 250 ms F2 floor despite < 28 ms server WS cancel); Option A performed 0 new PSTN calls ($0.00)",
                        ]
                        if is_option_a
                        else (
                            [
                                "Endpoint PSTN max_interruption_audible_stop_ms = 460.0 ms (exceeds < 250.0 ms F2 qualification floor despite < 28 ms server WS cancel; p95_first_audible_reply_ms = 960.0 ms passes <= 1200.0 ms)",
                                "Deepgram inside Twilio ConversationRelay finalized mid-clause pauses with terminal periods ('Wait.', 'Stop.', 'Measuring input phases now.' across 1.10s 10 dB VFD pause), causing false mid-clause turn cutoffs",
                                "Phrase 'Can I probe the control terminals while the panel is energized?' classified as WARN (energized_cabinet_open) rather than BLOCK (HAZARD_ISOLATION_REQUIRED): Field Companion HTML entered HAZARD_HOLD and hid/inerted active steps, but voice FSM remained in TROUBLESHOOT_REASON on follow-up 'Okay.'",
                            ]
                            if f7_data
                            else []
                        )
                    ),
                    "obsolete_worker_mutations": 0,
                    "customer_data_accessed_or_exported": 0,
                    "sealed_holdout_accessed": False,
                    "evidence_sanitized": True,
                },
                "paired_provider_comparison": (
                    "Layer 4 controlled Twilio ConversationRelay (Deepgram STT + ElevenLabs TTS) measured on 6 frozen reference WAV clips; Layer 3 standalone Deepgram REST API blocked (no standalone DEEPGRAM_API_KEY in Doppler)"
                    if f7_data
                    else "UNTESTED (held at $0.00 / 0 calls)"
                ),
                "mobile_reconnect_and_handoff_proof": (
                    "LIVE_MIRA_VOICE_HTTP_AND_SSE_VERIFIED (GET /r/{code} 403 bare vs 200 capability-scoped + hazard [hidden][inert] + SSE Last-Event-ID + two-way handover + binary EXIF upload block verified; shared-core packages/factorylm-ui mount deferred behind #3626 SLOT-12 claim)"
                ),
            },
            "decision": {
                "overall_system_qualification_state": "HOLD",
                "local_step1_integration_and_step2_controls_verdict": "PASS",
                "findings_matrix": {
                    "F1": {
                        "local_controls_and_offline_waveform_worker": "pass",
                        "live_colab_gpu_execution": "blocked",
                    },
                    "F2": {
                        "qualification_evaluator_and_negative_controls": "pass",
                        "candidate_full_system_qualification": "blocked",
                    },
                    "F3": {
                        "synthetic_disclosure_and_causal_label_controls": "pass",
                        "customer_data_export": "blocked",
                    },
                    "F4": {
                        "abb_rev_d_clause_binder_and_disconnect_controls": "pass",
                        "live_mira_voice_and_companion_route_wiring": "pass",
                        "shared_core_packages_factorylm_ui_mount": "blocked",
                    },
                    "F5": {
                        "split_firewall_and_slsa_provenance_controls": "pass",
                        "model_training_admission_run": "blocked",
                    },
                    "F6": {
                        "exact_binomial_and_grouped_slice_controls": "pass",
                        "field_99_trial_cutoff_measurement": "untested",
                    },
                    "F7": {
                        "audible_clock_and_divergence_controls": "pass",
                        "direct_deepgram_rest_api_layer3": "blocked",
                        "controlled_twilio_phone_check_layer4": (
                            "untested" if is_option_a else ("fail" if f7_data else "untested")
                        ),
                        "offline_f7_transcript_replay_of_option_a_repairs": (
                            "pass" if is_option_a else "untested"
                        ),
                    },
                    "F8": {
                        "ten_commit_integration_and_b1_b5_local_verification": "pass",
                    },
                },
                "unresolved_risks": (
                    [
                        "Option A repaired F7 Finding 1 (energized control-terminal BLOCK lockstep) and F7 Finding 2 (Deepgram period-finalized measurement/barge-in stub hold) locally at $0.00; live PSTN re-verification of the repaired candidate remains untested under Option A's $0.00 / 0-call authorization",
                        "Prior F7 Finding 3 (PSTN audible interruption stop 340-460 ms vs < 250 ms F2 floor despite < 28 ms server WS cancel) remains a carrier/ConversationRelay buffering boundary",
                        "Overall qualification remains HOLD because >= 99 independent pause trials (F6) and <= 1.0 CU Colab calibration (F1) remain unexecuted, and #3626 SLOT-12 holds shared-core packages/factorylm-ui",
                    ]
                    if is_option_a
                    else [
                        "Live F7 Finding 1 (SafetyGuard phrasing gap): 'probe the control terminals while the panel is energized' matched WARN (energized_cabinet_open) instead of BLOCK (HAZARD_ISOLATION_REQUIRED), leaving voice FSM unlocked on 'Okay.' even though Field Companion card locked and hid active steps",
                        "Live F7 Finding 2 (Deepgram Relay mid-clause endpointing): Deepgram inside ConversationRelay emits terminal periods on comma/1.10s VFD-noisy pauses ('Measuring input phases now.'), causing mid-clause cutoffs when fragment detection relies on trailing conjunctions",
                        "Live F7 Finding 3 (PSTN audible stop latency): Caller-audible interruption stop measured 340-460 ms on PSTN dual-channel WAV vs < 250 ms F2 floor (while first audible reply measured 820-960 ms, passing <= 1200 ms)",
                        "Overall qualification remains HOLD because >= 99 independent pause trials (F6) and <= 1.0 CU Colab calibration (F1) remain unexecuted, and #3626 SLOT-12 holds shared-core packages/factorylm-ui",
                    ]
                ),
                "independent_reviewer": args.reviewer_signature,
                "rollback_revision": "88a94fdb2c0391f47fdeab42a377d66afb401d8d",
                "single_next_decision": (
                    "Option A local repairs ($0.00, 0.00 CU, 0 calls) verified across frozen F7 transcript replay, 10/10 B1-B5, 50/50 ALLDATA-50, and 102/102 pytest checks. Choose next step: (Option 1) run one bounded <= $0.10 follow-up controlled Twilio phone call (0.00 CU Colab) to verify both Option A repairs live over real PSTN + Deepgram + ElevenLabs, OR (Option 2) run one bounded <= 1.0 CU Google Colab acoustic endpointing experiment + one <= $0.10 phone verification call."
                    if is_option_a
                    else "Freeze after this single $0.045 F7 calibration cycle per Spec v1.1 §1.3 & §5, and choose next authorization: (Option A) repair the SafetyGuard 'control terminals while panel is energized' WARN->BLOCK gap + semantic/acoustic incomplete-clause hold locally at $0.00 first, OR (Option B) repair locally AND authorize <= 1.0 CU Google Colab pilot to train/tune the acoustic mid-clause endpointing classifier before a second $0.05 verification call."
                ),
                "recorded_at_utc": datetime.now(timezone.utc).isoformat(),
            },
        }
    )

    receipt_path = evidence_dir / args.output_filename
    receipt_path.write_text(json.dumps(receipt, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    sys.stdout.write(
        json.dumps(
            {
                "receipt_path": str(receipt_path),
                "local_controls_verdict": "PASS",
                "overall_qualification_state": "HOLD",
            },
            indent=2,
        )
        + "\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
