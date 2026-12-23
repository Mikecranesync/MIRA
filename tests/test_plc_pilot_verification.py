"""Tests for the $0 offline Milestone-1 PLC pilot verification CLI harness."""

from __future__ import annotations

import ast
import importlib.util
import json
import socket
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
PILOT_DIR = REPO_ROOT / "tools" / "plc_pilot"


def _load_pilot_module():
    name = "mira_plc_pilot_verification_mod"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, PILOT_DIR / "run_pilot_verification.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


pilot = _load_pilot_module()


def test_tools_plc_pilot_has_zero_print_calls():
    """Production Python under tools/plc_pilot/ must use sys.stdout.write/logging, never print()."""
    for py_file in sorted(PILOT_DIR.glob("*.py")):
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                assert node.func.id != "print", f"{py_file.name}:{node.lineno} uses print()"


def test_block_outbound_network_hard_blocks_socket_connect():
    with pilot.block_outbound_network():
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            with pytest.raises(pilot.OfflineNetworkBlockedError):
                sock.connect(("1.1.1.1", 443))
        with pytest.raises(pilot.OfflineNetworkBlockedError):
            socket.create_connection(("example.com", 443), timeout=1.0)


def test_run_pilot_verification_passes_all_seven_gates_offline():
    scorecard = pilot.run_pilot_verification()
    assert scorecard["pilot_milestone"] == "M1_OFFLINE_ZERO_COST"
    assert scorecard["cost_usd"] == 0.0
    assert scorecard["network_egress_blocked"] is True
    assert scorecard["all_passed"] is True
    assert scorecard["passed_count"] == 7
    assert scorecard["total_count"] == 7
    assert all(gate["passed"] is True for gate in scorecard["gates"])

    by_name = {g["gate"]: g["details"] for g in scorecard["gates"]}
    assert by_name["1_cv101_replay_and_rating_guard"]["di05_recall"] >= 0.99
    assert by_name["1_cv101_replay_and_rating_guard"]["motor_running_recall"] >= 0.99
    assert by_name["1_cv101_replay_and_rating_guard"]["operating_envelope"] == "stationary_only"
    assert by_name["2_second_plc_family_portability_click_plus"]["accepted"] == 4
    assert (
        by_name["2_second_plc_family_portability_click_plus"]["rejected_reason"]
        == "not_allowlisted"
    )
    assert (
        by_name["3_adversarial_unconfirmed_or_reversed_polarity"]["unconfirmed_true_claim_allowed"]
        is False
    )
    assert (
        by_name["4_adversarial_intentionally_wrong_clip"]["generated_video_reason"]
        == "generated_video_forbidden"
    )
    assert by_name["5_adversarial_missing_approved_procedure"]["three_shot_count"] == 3
    assert (
        by_name["6_adversarial_revoked_permissions_and_stale_collector"]["hmac_revoked_http_status"]
        == 401
    )
    assert (
        by_name["6_adversarial_revoked_permissions_and_stale_collector"]["freshness_at_65s"]
        == "STALE"
    )
    assert (
        by_name["7_playback_not_completion_and_private_note_exclusion"]["playback_only_completed"]
        is False
    )
    assert (
        by_name["7_playback_not_completion_and_private_note_exclusion"]["private_canary_leaked"]
        is False
    )


def test_cli_exits_zero_and_emits_valid_json_scorecard(tmp_path: Path):
    out_file = tmp_path / "scorecard.json"
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "tools.plc_pilot.run_pilot_verification",
            "--output-json",
            str(out_file),
        ],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    parsed = json.loads(proc.stdout)
    assert parsed["all_passed"] is True
    assert parsed["passed_count"] == 7
    assert json.loads(out_file.read_text(encoding="utf-8")) == parsed


def test_policy_helpers_edge_cases():
    assert (
        pilot.validate_clip_attachment(
            {
                "clip_id": "c1",
                "asset_id": "CV-101",
                "component_id": "PE-101",
                "source_kind": "verified_field_recording",
                "approval_status": "draft",
            },
            target_asset_id="CV-101",
            target_component_id="PE-101",
        )["reason"]
        == "clip_not_approved"
    )
    fb = pilot.resolve_procedure_or_fallback("CV-101", "jam", {})
    assert len(fb["three_shot_capture_card"]["required_shots"]) == 3

    cache = pilot.LocalClipCache()
    cache.store("c2", {"asset_id": "CV-101"})
    cache.apply_manifest([{"clip_id": "c2", "revoked": True}])
    assert cache.get_for_playback("c2")["tombstoned"] is True

    assert pilot.evaluate_collector_freshness(last_seen_s=0.0, now_s=60.0)["status"] == "LIVE"
    assert pilot.evaluate_collector_freshness(last_seen_s=0.0, now_s=60.1)["status"] == "STALE"
    assert (
        pilot.evaluate_work_order_completion(clip_played=True, step_records=[])["completed"]
        is False
    )

    passdown = pilot.build_cmms_passdown(
        "WO-1",
        [
            {"author_id": "a", "body": "Public fix", "is_private": False},
            {"author_id": "a", "body": "SECRET_NOTE", "is_private": True},
        ],
    )
    assert "SECRET_NOTE" not in json.dumps(passdown)
