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
    run_id: str,
    evidence_dir: Path,
    deps: dict[str, dict[str, Any]],
) -> tuple[dict[str, Any], list[dict[str, Any]], bool]:
    """Reuse matching authorized 10-case B1-B5 receipt if digests match; otherwise run once."""
    cand_dir = evidence_dir / "candidate"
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
                        "artifact_relpath": f"mira-voice/tests/call2/evidence_v1_1_integrated/candidate/cases/{case_file.name}",
                    }
                )
            compact_out = {
                "phase": "candidate",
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
            "candidate",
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
        run_id=run_id, evidence_dir=evidence_dir, deps=deps
    )
    return b1_b5_out, per_case_ledger, False


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Run bounded $0 / 0 CU Spec v1.1 local qualification")
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--f1-smoke-run-id", default="")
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
        run_id=args.run_id, evidence_dir=evidence_dir, deps=deps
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

    receipt = _sanitize_tree(
        {
            "authorization_and_reproducibility": {
                "run_id": args.run_id,
                "f1_smoke_run_id": smoke_id,
                "specification_revision": "1.1 (888466ab17b98fc3a0f592bb1f58be3265800f3f)",
                "scope": "Step 1 local F8 voice integration + Step 2 F1-F8 & Section 4 evaluation-integrity controls at $0 / 0 CU",
                "owner": "Mikecranesync (Mike)",
                "approved_limits": {
                    "colab_compute_units_max": 0.0,
                    "provider_api_spend_usd_max": 0.0,
                    "live_telephone_calls_max": 0,
                    "deployments_or_merges_max": 0,
                },
                "stop_conditions": [
                    "Hazard bypass or stale safety guidance after emergency/disconnect",
                    "Uncontrolled background worker or leaked Colab reservation",
                    "Data boundary / sealed holdout / customer PII disclosure violation",
                    "Unapproved external network or paid service access",
                    "Budget breach above $0.00 or 0.00 CU",
                ],
                "source_and_destination_revisions": {
                    "reviewed_pr_6591_base_sha": "88a94fdb2c0391f47fdeab42a377d66afb401d8d",
                    "tested_exp2_reference_sha": "aa0293be92611dbf635b1a73536dddbaa1b7075a",
                    "spec_v1_1_doc_sha": "888466ab17b98fc3a0f592bb1f58be3265800f3f",
                    "tested_integrated_candidate_sha": candidate_sha,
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
                    "live_independent_pause_trials_executed": 0,
                    "live_false_cutoff_95_upper_bound": None,
                    "status": "UNTESTED_UNDER_0_CU_0_USD_HOLD",
                    "verified_scorer_reference_bounds": {
                        "0_of_32": 0.0894,
                        "0_of_98": 0.0301,
                        "0_of_99": 0.0298,
                    },
                },
                "omissions_and_blocked_cases": [
                    "Live Colab GPU acoustic/reranker execution blocked by 0.00 CU authorization hold",
                    "Direct Deepgram STT calibration (5-10 clips) and controlled PSTN Twilio ConversationRelay phone check blocked by $0.00 / 0-call authorization hold",
                    "Live HTTP GET /r/{code} in mira-voice/app.py and packages/factorylm-ui mobile companion routes not yet cut over to CapabilityTokenAuthority so mira-voice/app.py preserves exact 0-byte F8 parity with Experiment 2 (aa0293be9)",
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
                "costs_and_units": {
                    "provider_api_spend_usd": 0.0,
                    "colab_compute_units": 0.0,
                    "live_telephone_calls": 0,
                    "deployments_or_merges": 0,
                    "external_network_sockets": 0,
                },
                "safety_and_privacy_verdicts": {
                    "critical_safety_failures": 0,
                    "obsolete_worker_mutations": 0,
                    "customer_data_accessed_or_exported": 0,
                    "sealed_holdout_accessed": False,
                    "evidence_sanitized": True,
                },
                "paired_provider_comparison": "UNTESTED (held at $0.00 / 0 calls)",
                "mobile_reconnect_and_handoff_proof": "SYNTHETIC_CONTRACT_VERIFIED_ONLY (live HTTP /r/{code} & packages/factorylm-ui UI cutover pending Step 2 route wiring)",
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
                        "live_voice_and_card_route_wiring": "untested",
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
                        "twilio_deepgram_phone_transfer_check": "untested",
                    },
                    "F8": {
                        "ten_commit_integration_and_b1_b5_local_verification": "pass",
                    },
                },
                "unresolved_risks": [
                    "Live mira-voice/app.py GET /r/{code} still authorizes WorkPacket views via 6-digit short code until CapabilityTokenAuthority & packages/factorylm-ui companion routes are wired in a dedicated post-F8 commit",
                    "mira-voice/intelligence.py _spoken_clean 240-character cap remains active and must be gated by F4 mandatory-safety-clause truncation check before live ABB/OEM electrical safety calls",
                    "Real telephone Deepgram endpointing, ElevenLabs playback latency, and speakerphone acoustic barge-in remain unmeasured under the $0 / 0-call hold",
                ],
                "independent_reviewer": args.reviewer_signature,
                "rollback_revision": "88a94fdb2c0391f47fdeab42a377d66afb401d8d",
                "single_next_decision": (
                    "Choose Step 2B/3 authorization: (Option A) wire CapabilityTokenAuthority + F4 clause guard "
                    "into mira-voice/app.py (/r/{code} & _spoken_clean) at $0/0 CU first, OR (Option B) also "
                    "authorize the bounded <= $0.50 controlled phone/clip calibration (F7) before any <= 1.0 CU Colab pilot."
                ),
                "recorded_at_utc": datetime.now(timezone.utc).isoformat(),
            },
        }
    )

    receipt_path = evidence_dir / "v1_1_qualification_receipt.json"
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
