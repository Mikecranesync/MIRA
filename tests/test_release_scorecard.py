"""Unit tests for tools/release/scorecard.py (DORA Release Scorecard)."""

from __future__ import annotations

import importlib.util
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
_SCRIPT = REPO_ROOT / "tools" / "release" / "scorecard.py"
_SPEC = importlib.util.spec_from_file_location("release_scorecard", _SCRIPT)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = _MOD
_SPEC.loader.exec_module(_MOD)

DeployRun = _MOD.DeployRun
MergedPR = _MOD.MergedPR
OpenPR = _MOD.OpenPR
compute_dora_metrics = _MOD.compute_dora_metrics
main = _MOD.main
render_markdown = _MOD.render_markdown


def _dt(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(timezone.utc)


def test_compute_dora_metrics_calculates_all_four_metrics_and_wip_buckets() -> None:
    now = _dt("2026-12-11T12:00:00Z")
    prod_runs = [
        # Old run outside 14-day window (ignored)
        DeployRun(
            1,
            "deploy-vps.yml",
            "0" * 40,
            "success",
            _dt("2026-11-01T00:00:00Z"),
            _dt("2026-11-01T00:10:00Z"),
        ),
        # Healthy deploy #1
        DeployRun(
            10,
            "deploy-vps.yml",
            "a" * 40,
            "success",
            _dt("2026-12-05T10:00:00Z"),
            _dt("2026-12-05T10:15:00Z"),
        ),
        # Failed prod deploy -> recovered 45 min later by rollback run #12
        DeployRun(
            11,
            "deploy-vps.yml",
            "b" * 40,
            "failure",
            _dt("2026-12-08T10:00:00Z"),
            _dt("2026-12-08T10:10:00Z"),
        ),
        DeployRun(
            12,
            "deploy-vps.yml",
            "a" * 40,
            "success",
            _dt("2026-12-08T10:45:00Z"),
            _dt("2026-12-08T10:55:00Z"),
            is_rollback=True,
        ),
        # Healthy deploy #3
        DeployRun(
            13,
            "deploy-vps.yml",
            "c" * 40,
            "success",
            _dt("2026-12-10T10:00:00Z"),
            _dt("2026-12-10T10:15:00Z"),
        ),
        # Cancelled / in-progress runs (excluded from completed deploy totals)
        DeployRun(
            14,
            "deploy-vps.yml",
            "d" * 40,
            "cancelled",
            _dt("2026-12-10T11:00:00Z"),
            _dt("2026-12-10T11:02:00Z"),
        ),
        DeployRun(
            15,
            "deploy-vps.yml",
            "e" * 40,
            "",
            _dt("2026-12-11T11:55:00Z"),
            _dt("2026-12-11T11:55:00Z"),
        ),
    ]
    staging_runs = [
        DeployRun(
            20,
            "deploy-staging.yml",
            "b" * 40,
            "failure",
            _dt("2026-12-07T09:00:00Z"),
            _dt("2026-12-07T09:10:00Z"),
        ),
        DeployRun(
            21,
            "deploy-staging.yml",
            "c" * 40,
            "success",
            _dt("2026-12-10T08:00:00Z"),
            _dt("2026-12-10T08:10:00Z"),
        ),
    ]
    merged_prs = [
        # Shipped by deploy #10 (2.25h lead time)
        MergedPR(6401, _dt("2026-12-05T08:00:00Z")),
        # Merged before rollback #12 -> must skip rollback and map to forward deploy #13 (48.0h)
        MergedPR(6402, _dt("2026-12-08T10:15:00Z")),
        # Shipped by deploy #13 (4.25h lead time)
        MergedPR(6403, _dt("2026-12-10T06:00:00Z")),
        # Merged AFTER last prod deploy (not shipped yet -> excluded from lead time)
        MergedPR(6404, _dt("2026-12-11T01:00:00Z")),
    ]
    open_prs = [
        OpenPR(6430, _dt("2026-12-11T00:00:00Z"), False, ("train:v3.482",)),
        OpenPR(6000, _dt("2026-10-01T00:00:00Z"), False, ("keep",)),
        OpenPR(5900, _dt("2026-11-24T00:00:00Z"), True, ()),  # 17d idle -> stale 14-21d
        OpenPR(5100, _dt("2026-11-01T00:00:00Z"), True, ()),  # 40d idle -> close-eligible >21d
    ]

    m = compute_dora_metrics(
        prod_runs=prod_runs,
        staging_runs=staging_runs,
        merged_prs=merged_prs,
        open_prs=open_prs,
        window_days=14,
        now=now,
    )
    assert m.prod_deploys_total == 4
    assert m.prod_deploys_success == 3
    assert m.prod_deploys_failed == 1
    assert m.prod_rollbacks == 1
    assert m.staging_deploys_total == 2
    assert m.staging_deploys_failed == 1
    assert m.deploys_per_week == 1.5
    assert m.prs_shipped == 3
    assert m.lead_time_median_hours == 4.25
    assert m.change_failure_rate_pct == 50.0  # run 11 (failed) + run 12 (rollback) out of 4
    assert m.mttr_median_minutes == 45.0
    assert m.open_prs_total == 4
    assert m.open_prs_train == 1
    assert m.open_prs_stale_14_21d == 1
    assert m.open_prs_close_eligible_gt_21d == 1


def test_cli_offline_json_and_markdown_output(tmp_path: Path) -> None:
    snap = {
        "now": "2026-12-11T12:00:00Z",
        "prod_runs": [
            {
                "databaseId": 100,
                "headSha": "a" * 40,
                "conclusion": "success",
                "createdAt": "2026-12-10T09:00:00Z",
                "updatedAt": "2026-12-10T09:15:00Z",
                "displayTitle": "Deploy to VPS",
            }
        ],
        "staging_runs": [],
        "merged_prs": [{"number": 6465, "mergedAt": "2026-12-10T07:15:00Z"}],
        "open_prs": [
            {
                "number": 6430,
                "updatedAt": "2026-12-11T01:00:00Z",
                "isDraft": False,
                "labels": [{"name": "train:v3.482"}],
            }
        ],
    }
    snap_path = tmp_path / "snapshot.json"
    out_md = tmp_path / "scorecard.md"
    out_json = tmp_path / "scorecard.json"
    snap_path.write_text(json.dumps(snap), encoding="utf-8")

    assert (
        main(
            [
                "--from-json",
                str(snap_path),
                "--train",
                "v3.482.0",
                "--days",
                "7",
                "--output",
                str(out_md),
            ]
        )
        == 0
    )
    md = out_md.read_text(encoding="utf-8")
    assert "# Release Scorecard — v3.482.0" in md
    assert "`1.0/week`" in md
    assert "`2.00 h` median" in md
    assert "`0.0%`" in md

    assert (
        main(
            [
                "--from-json",
                str(snap_path),
                "--train",
                "v3.482.0",
                "--days",
                "7",
                "--format",
                "json",
                "--output",
                str(out_json),
            ]
        )
        == 0
    )
    parsed = json.loads(out_json.read_text(encoding="utf-8"))
    assert parsed["prod_deploys_success"] == 1
    assert parsed["lead_time_median_hours"] == 2.0


def test_rejects_non_positive_window_days() -> None:
    with pytest.raises(ValueError, match="positive"):
        compute_dora_metrics(
            prod_runs=[], staging_runs=[], merged_prs=[], open_prs=[], window_days=0
        )
