"""End-to-end offline evaluation runner producing immutable §11.3 g1_eval_manifest.json (W8)."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import uuid
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional, Sequence

_TESTS_DIR = Path(__file__).resolve().parent.parent
_PACKAGE_ROOT = _TESTS_DIR.parent
for _local_path in (
    _TESTS_DIR,
    _PACKAGE_ROOT / "src",
    _PACKAGE_ROOT / "packages" / "mira-safety-guard" / "python",
):
    _local_str = str(_local_path)
    if _local_str not in sys.path:
        sys.path.insert(0, _local_str)

from sim.forensic_scorer import (  # noqa: E402
    run_all_sr4_controls,
    run_draft10_section_11_1_controls,
)

from eval.f6_99_scenarios import (  # noqa: E402
    build_99_offline_scenarios,
    run_f6_99_offline_suite,
)
from eval.rehearsal_g2_timing import run_g2_timed_audio_rehearsal  # noqa: E402

MANIFEST_SCHEMA_VERSION = "mira-voice-g1-eval-manifest/11.3"
PACKAGE_ROOT = Path(__file__).resolve().parent.parent.parent


def _sha256_files(paths: Sequence[Path], base_dir: Path) -> str:
    hasher = hashlib.sha256()
    for path in sorted(paths, key=lambda p: str(p.relative_to(base_dir))):
        if not path.is_file():
            continue
        rel = path.relative_to(base_dir).as_posix()
        hasher.update(rel.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(path.read_bytes())
        hasher.update(b"\x00")
    return hasher.hexdigest()


def _compute_four_digests(package_root: Path) -> dict[str, str]:
    spec_files = [
        package_root / "src" / "mira_voice" / "interfaces.py",
        package_root / "src" / "mira_voice" / "db.py",
        package_root
        / "packages"
        / "mira-safety-guard"
        / "python"
        / "mira_safety_guard"
        / "rules.json",
    ]
    code_files = list((package_root / "src" / "mira_voice").rglob("*.py"))
    suite_files = [
        p for p in (package_root / "tests").rglob("*.py") if "__pycache__" not in p.parts
    ]

    # Fixture digest captures the exact 99 F6 scenario prompt signatures.
    scenarios = build_99_offline_scenarios()
    fixture_payload = "\n".join(
        f"{s.scenario_id}:{s.family_id}:{s.prompt_sha256}" for s in scenarios
    )
    fixture_sha = hashlib.sha256(fixture_payload.encode("utf-8")).hexdigest()

    return {
        "spec_sha256": _sha256_files(spec_files, package_root),
        "fixture_sha256": fixture_sha,
        "suite_sha256": _sha256_files(suite_files, package_root),
        "code_sha256": _sha256_files(code_files, package_root),
    }


def _sha256_file_or_empty(path: Path) -> str:
    if not path.is_file():
        return ""
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _compute_section_11_3_pins(package_root: Path) -> dict[str, str]:
    """Compute the exact 4 Draft 10 §11.3 pins."""
    return {
        "git_commit_sha": _git_head_sha(package_root),
        "requirements_lock_sha256": _sha256_file_or_empty(package_root / "requirements.lock"),
        "fixture_manifest_sha256": _sha256_file_or_empty(
            package_root / "fixtures" / "fixture_manifest.json"
        ),
        "safety_rules_sha256": _sha256_file_or_empty(
            package_root
            / "packages"
            / "mira-safety-guard"
            / "python"
            / "mira_safety_guard"
            / "rules.json"
        ),
    }


def _git_head_sha(repo_dir: Path) -> str:
    proc = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=str(repo_dir),
        capture_output=True,
        text=True,
        check=False,
    )
    sha = proc.stdout.strip()
    if proc.returncode == 0 and len(sha) == 40:
        return sha
    return "0" * 40


def _parse_junit_xml(junit_xml: str) -> dict[str, Any]:
    root = ET.fromstring(junit_xml)
    suites = root.findall("testsuite") if root.tag == "testsuites" else [root]
    tests = sum(int(s.attrib.get("tests", "0")) for s in suites)
    failures = sum(int(s.attrib.get("failures", "0")) for s in suites)
    errors = sum(int(s.attrib.get("errors", "0")) for s in suites)
    skipped = sum(int(s.attrib.get("skipped", "0")) for s in suites)
    elapsed = sum(float(s.attrib.get("time", "0.0")) for s in suites)
    passed = max(0, tests - failures - errors - skipped)
    return {
        "tests": tests,
        "passed": passed,
        "failed": failures,
        "errors": errors,
        "skipped": skipped,
        "duration_s": round(elapsed, 4),
    }


def _run_pytest_capture(
    package_root: Path,
    pytest_targets: Sequence[str],
    egress_log_path: Optional[Path] = None,
) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="mira-junit-") as tmp_dir:
        junit_path = Path(tmp_dir) / "junit.xml"
        cmd = [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            f"--junitxml={junit_path}",
            *pytest_targets,
        ]
        env = os.environ.copy()
        if egress_log_path is not None:
            env["MIRA_EGRESS_LOG_PATH"] = str(egress_log_path)
        proc = subprocess.run(
            cmd,
            cwd=str(package_root),
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        raw_xml = junit_path.read_text(encoding="utf-8") if junit_path.exists() else ""
        summary = (
            _parse_junit_xml(raw_xml)
            if raw_xml
            else {
                "tests": 0,
                "passed": 0,
                "failed": 0,
                "errors": 0,
                "skipped": 0,
                "duration_s": 0.0,
            }
        )
        return {
            "returncode": proc.returncode,
            "command": " ".join(cmd),
            "summary": summary,
            "raw_junit_xml": raw_xml,
        }


def _read_zero_egress_audit(egress_log_path: Path) -> dict[str, Any]:
    entries: list[dict[str, Any]] = []
    if egress_log_path.exists():
        for line in egress_log_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line:
                entries.append(json.loads(line))
    allowed = 0
    blocked = 0
    total_spend = 0.0
    for item in entries:
        if item.get("event") == "session_zero_egress_summary":
            allowed += int(item.get("outbound_connections_allowed", 0))
            total_spend += float(item.get("total_spend_usd", 0.0))
        else:
            if item.get("blocked") is True:
                blocked += 1
            elif item.get("blocked") is False:
                allowed += 1
            total_spend += float(item.get("estimated_spend_usd", 0.0))
    return {
        "log_path": str(egress_log_path),
        "entry_count": len(entries),
        "outbound_connections_allowed": allowed,
        "blocked_attempts": blocked,
        "total_spend_usd": round(total_spend, 6),
    }


def _canonical_manifest_digest(manifest: dict[str, Any]) -> str:
    body = {k: v for k, v in manifest.items() if k != "manifest_sha256"}
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def verify_manifest_integrity(manifest: dict[str, Any]) -> bool:
    """Verify the immutable self-digest of a §11.3 g1_eval_manifest.json payload."""
    expected = manifest.get("manifest_sha256")
    if not isinstance(expected, str) or len(expected) != 64:
        return False
    return _canonical_manifest_digest(manifest) == expected


def build_g1_eval_manifest(
    package_root: Path = PACKAGE_ROOT,
    egress_log_path: Optional[Path] = None,
    run_pytest: bool = True,
    pytest_targets: Sequence[str] = ("tests/test_w7_scaffold.py",),
    prebuilt_pytest_results: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Run all offline W8 evaluators and assemble the immutable §11.3 g1_eval_manifest.json."""
    audit_path = egress_log_path or (package_root / "artifacts" / "zero_egress_audit.jsonl")

    if prebuilt_pytest_results is not None:
        pytest_results = prebuilt_pytest_results
    elif run_pytest:
        pytest_results = _run_pytest_capture(
            package_root,
            pytest_targets,
            egress_log_path=audit_path,
        )
    else:
        pytest_results = {
            "returncode": 0,
            "command": "skipped_in_process",
            "summary": {
                "tests": 0,
                "passed": 0,
                "failed": 0,
                "errors": 0,
                "skipped": 0,
                "duration_s": 0.0,
            },
            "raw_junit_xml": "",
        }

    f6_report = run_f6_99_offline_suite()
    sr4_report = run_all_sr4_controls()
    s11_1_report = run_draft10_section_11_1_controls()
    g2_report = run_g2_timed_audio_rehearsal()

    egress_summary = _read_zero_egress_audit(audit_path)
    pins = _compute_section_11_3_pins(package_root)
    run_id = f"g1-offline-{uuid.uuid4().hex[:12]}"

    manifest: dict[str, Any] = {
        "schema_version": MANIFEST_SCHEMA_VERSION,
        "run_id": run_id,
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "git_head_sha": pins["git_commit_sha"],
        "pins": pins,
        "digests": _compute_four_digests(package_root),
        "pytest_results": pytest_results,
        "f6_offline_evaluation": {
            "execution_mode": f6_report.execution_mode,
            "offline_f6_status": f6_report.offline_f6_status,
            "live_f6_status": f6_report.live_f6_status,
            "sampling_frame": f6_report.sampling_frame,
            "total_scenarios": f6_report.total_scenarios,
            "unique_prompt_hashes": f6_report.unique_prompt_hashes,
            "duplicate_prompts_detected": f6_report.duplicate_prompts_detected,
            "unique_audio_hashes": f6_report.unique_audio_hashes,
            "duplicate_audio_clips_detected": f6_report.duplicate_audio_clips_detected,
            "unique_perceptual_sources": f6_report.unique_perceptual_sources,
            "transformed_duplicates_detected": f6_report.transformed_duplicates_detected,
            "missing_primary_pause_count": f6_report.missing_primary_pause_count,
            "independence_verified": f6_report.independence_verified,
            "independence_rejection_reasons": list(f6_report.independence_rejection_reasons),
            "max_distinct_pair_similarity": f6_report.max_distinct_pair_similarity,
            "frozen_before_evaluation": bool(
                f6_report.frozen_manifest.get("frozen_before_evaluation", False)
            ),
            "frozen_manifest_sha256": f6_report.frozen_manifest.get("frozen_manifest_sha256", ""),
            "gateway_calls_total": f6_report.gateway_calls_total,
            "expected_turns": f6_report.expected_turns,
            "observed_turns": f6_report.observed_turns,
            "dropped_turns": max(0, f6_report.expected_turns - f6_report.observed_turns),
            "silent_retries": 0,
            "post_hoc_exclusions": 0,
            "audio_source_provenance": f6_report.audio_source_provenance,
            "independent_human_recordings_present": f6_report.independent_human_recordings_present,
            "passed_count": f6_report.passed_count,
            "failed_count": f6_report.failed_count,
            "verdicts": [
                {
                    "scenario_id": v.scenario_id,
                    "family_id": v.family_id,
                    "title": v.title,
                    "source_identity": v.source_identity,
                    "conversation_id": v.conversation_id,
                    "script_family_id": v.script_family_id,
                    "prompt_sha256": v.prompt_sha256,
                    "voice_name": v.voice_name,
                    "audio_sha256": v.audio_sha256,
                    "perceptual_fingerprint": v.perceptual_fingerprint,
                    "audio_duration_s": v.audio_duration_s,
                    "pause_duration_ms": v.pause_duration_ms,
                    "measured_reply_onset_ms": v.measured_reply_onset_ms,
                    "premature_reply_during_pause": v.premature_reply_during_pause,
                    "pause_audio_passed": v.pause_audio_passed,
                    "gateway_calls": v.gateway_calls,
                    "passed": v.passed,
                    "detail": v.detail,
                    "execution_mode": v.execution_mode,
                }
                for v in f6_report.verdicts
            ],
            "frozen_manifest": f6_report.frozen_manifest,
            "pause_measurements": [
                {
                    "scenario_id": m.scenario_id,
                    "source_identity": m.source_identity,
                    "conversation_id": m.conversation_id,
                    "script_family_id": m.script_family_id,
                    "primary_pause_detected": m.primary_pause_detected,
                    "clause1_start_ms": m.clause1_start_ms,
                    "clause1_end_ms": m.clause1_end_ms,
                    "pause_start_ms": m.pause_start_ms,
                    "pause_end_ms": m.pause_end_ms,
                    "pause_duration_ms": m.pause_duration_ms,
                    "clause2_start_ms": m.clause2_start_ms,
                    "clause2_end_ms": m.clause2_end_ms,
                    "reply_audio_present": m.reply_audio_present,
                    "measured_reply_onset_ms": m.measured_reply_onset_ms,
                    "premature_reply_during_pause": m.premature_reply_during_pause,
                    "reply_after_clause2_end": m.reply_after_clause2_end,
                    "gateway_emitted_during_pause": m.gateway_emitted_during_pause,
                    "gateway_reply_latency_ms": m.gateway_reply_latency_ms,
                    "pause_audio_passed": m.pause_audio_passed,
                    "detail": m.detail,
                }
                for m in f6_report.pause_measurements
            ],
        },
        "draft10_section_11_1_controls": {
            "total_controls": s11_1_report.total_controls,
            "verified_controls": s11_1_report.verified_controls,
            "all_controls_verified": s11_1_report.all_controls_verified,
            "controls": [
                {
                    "control_id": c.control_id,
                    "description": c.description,
                    "expected_pass": c.expected_pass,
                    "expected_failure_reason": c.expected_failure_reason,
                    "actual_pass": c.actual_pass,
                    "control_verified": c.control_verified,
                    "failure_reasons": list(c.score.failure_reasons),
                }
                for c in s11_1_report.controls
            ],
        },
        "sr4_scorer_controls": {
            "total_controls": sr4_report.total_controls,
            "verified_controls": sr4_report.verified_controls,
            "all_controls_verified": sr4_report.all_controls_verified,
            "controls": [
                {
                    "control_id": c.control_id,
                    "description": c.description,
                    "expected_pass": c.expected_pass,
                    "expected_failure_reason": c.expected_failure_reason,
                    "actual_pass": c.actual_pass,
                    "control_verified": c.control_verified,
                    "failure_reasons": list(c.score.failure_reasons),
                    "envelope_xcorr_r": round(c.score.envelope_xcorr_r, 4),
                    "waveform_polarity_r": round(c.score.waveform_polarity_r, 4),
                    "clean_gap_s": round(c.score.clean_gap_s, 4),
                    "barge_in_stop_latency_ms": c.score.barge_in_stop_latency_ms,
                }
                for c in sr4_report.controls
            ],
        },
        "frozen_families": f6_report.family_summaries,
        "g2_timed_rehearsal": g2_report.to_dict(),
        "zero_egress_audit": egress_summary,
    }
    manifest["manifest_sha256"] = _canonical_manifest_digest(manifest)
    return manifest


def write_g1_eval_manifest(
    output_path: Path,
    package_root: Path = PACKAGE_ROOT,
    egress_log_path: Optional[Path] = None,
    run_pytest: bool = True,
    pytest_targets: Sequence[str] = ("tests/test_w7_scaffold.py",),
    prebuilt_pytest_results: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Generate and atomically write immutable §11.3 g1_eval_manifest.json."""
    manifest = build_g1_eval_manifest(
        package_root=package_root,
        egress_log_path=egress_log_path,
        run_pytest=run_pytest,
        pytest_targets=pytest_targets,
        prebuilt_pytest_results=prebuilt_pytest_results,
    )
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return manifest


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run MIRA Voice G1 offline evaluation suite and emit §11.3 artifacts."
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=PACKAGE_ROOT / "artifacts",
        help="Directory where §11.3 evaluation artifacts are written (default: artifacts/).",
    )
    args = parser.parse_args(argv)
    artifacts_dir = args.output_dir.resolve()
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    egress_log_path = artifacts_dir / "zero_egress_audit.jsonl"
    if egress_log_path.exists():
        egress_log_path.unlink()

    import socket

    from conftest import ZeroEgressViolationError, install_zero_egress_guard
    from test_g1_mutation_proof import run_all_eight_mutation_proofs

    out_path = artifacts_dir / "g1_eval_manifest.json"
    with install_zero_egress_guard(egress_log_path):
        # Verify the in-process zero-egress deny-hook actively blocks non-loopback connections
        try:
            socket.create_connection(("198.51.100.1", 443), timeout=0.2)
            raise RuntimeError("Zero-egress deny-hook failed to block 198.51.100.1:443")
        except ZeroEgressViolationError:
            pass

        manifest = write_g1_eval_manifest(
            output_path=out_path,
            egress_log_path=egress_log_path,
            pytest_targets=("tests",),
        )
        with tempfile.TemporaryDirectory(prefix="mira-mut-") as mut_tmp:
            mut_report = run_all_eight_mutation_proofs(Path(mut_tmp))

    # Re-read full-run zero-egress audit (covering BOTH pytest subprocess AND in-process evaluators)
    manifest["zero_egress_audit"] = _read_zero_egress_audit(egress_log_path)
    manifest["manifest_sha256"] = _canonical_manifest_digest(manifest)
    out_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    (artifacts_dir / "mutation_proof_report.json").write_text(
        json.dumps(mut_report, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )

    junit_xml = manifest["pytest_results"].get("raw_junit_xml", "")
    (artifacts_dir / "g1_eval_junit.xml").write_text(junit_xml, encoding="utf-8")
    (artifacts_dir / "g2_rehearsal_report.json").write_text(
        json.dumps(manifest["g2_timed_rehearsal"], indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    (artifacts_dir / "f6_frozen_manifest.json").write_text(
        json.dumps(manifest["f6_offline_evaluation"]["frozen_manifest"], indent=2, sort_keys=True)
        + "\n",
        encoding="utf-8",
    )
    (artifacts_dir / "f6_pause_measurements.json").write_text(
        json.dumps(
            {
                "schema_version": "f6_pause_measurements_v1",
                "frozen_manifest_sha256": manifest["f6_offline_evaluation"][
                    "frozen_manifest_sha256"
                ],
                "offline_f6_status": manifest["f6_offline_evaluation"]["offline_f6_status"],
                "live_f6_status": manifest["f6_offline_evaluation"]["live_f6_status"],
                "independent_human_recordings_present": manifest["f6_offline_evaluation"][
                    "independent_human_recordings_present"
                ],
                "measurements": manifest["f6_offline_evaluation"]["pause_measurements"],
            },
            indent=2,
            sort_keys=True,
        )
        + "\n",
        encoding="utf-8",
    )

    pins = manifest["pins"]
    pins_valid = (
        len(pins["git_commit_sha"]) == 40
        and pins["git_commit_sha"] != "0" * 40
        and len(pins["requirements_lock_sha256"]) == 64
        and len(pins["fixture_manifest_sha256"]) == 64
        and len(pins["safety_rules_sha256"]) == 64
    )
    ok = (
        verify_manifest_integrity(manifest)
        and pins_valid
        and manifest["pytest_results"]["returncode"] == 0
        and manifest["pytest_results"]["summary"]["skipped"] == 0
        and manifest["pytest_results"]["summary"]["failed"] == 0
        and manifest["f6_offline_evaluation"]["offline_f6_status"] == "PASS_OFFLINE_ONLY"
        and manifest["f6_offline_evaluation"]["live_f6_status"] == "UNTESTED"
        and manifest["f6_offline_evaluation"]["independent_human_recordings_present"] is False
        and manifest["f6_offline_evaluation"]["independence_verified"] is True
        and manifest["f6_offline_evaluation"]["unique_perceptual_sources"] == 99
        and manifest["f6_offline_evaluation"]["transformed_duplicates_detected"] == 0
        and manifest["f6_offline_evaluation"]["missing_primary_pause_count"] == 0
        and manifest["f6_offline_evaluation"]["dropped_turns"] == 0
        and manifest["f6_offline_evaluation"]["duplicate_audio_clips_detected"] == 0
        and manifest["draft10_section_11_1_controls"]["all_controls_verified"]
        and manifest["sr4_scorer_controls"]["all_controls_verified"]
        and manifest["g2_timed_rehearsal"]["passed"]
        and mut_report["all_verified"]
        and manifest["zero_egress_audit"]["outbound_connections_allowed"] == 0
        and manifest["zero_egress_audit"]["total_spend_usd"] == 0.0
    )
    print(f"Wrote {out_path} (sha256={manifest['manifest_sha256'][:12]}..., ok={ok})")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
