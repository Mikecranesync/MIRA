"""Offline evidence-boundary tests for the DORA scorecard."""

from __future__ import annotations

import importlib.util
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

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
Incident = _MOD.Incident
compute = _MOD.compute_dora_metrics
parse = _MOD._parse_snapshot
main = _MOD.main
render = _MOD.render_markdown


def dt(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def test_metrics_require_swap_receipt_inclusion_and_incident_evidence(monkeypatch) -> None:
    now = dt("2026-12-11T12:00:00Z")
    runs = [
        # Authorization failure did not reach swap; excluded from all deploy rates.
        DeployRun(
            9,
            "deploy-vps.yml",
            "x" * 40,
            "failure",
            dt("2026-12-10T07:00:00Z"),
            dt("2026-12-10T07:01:00Z"),
        ),
        # Receipt verifies inclusion at 09:00. A later workflow hygiene failure
        # must not erase the proven shipment; lead time ends at receipt, not swap.
        DeployRun(
            10,
            "deploy-vps.yml",
            "a" * 40,
            "failure",
            dt("2026-12-10T07:59:00Z"),
            dt("2026-12-10T09:00:00Z"),
            False,
            swap_at=dt("2026-12-10T08:30:00Z"),
            receipt_at=dt("2026-12-10T09:00:00Z"),
            receipt_verified=True,
            services=("mira-hub", "mira-web"),
            runtime_shas={
                "mira-hub": "40b71544f5f9cd7d77331f9d16b364e2bb2a9045",
                "mira-web": "40b71544f5f9cd7d77331f9d16b364e2bb2a9045",
            },
            evidence_complete=True,
        ),
        # This successful deploy is beyond snapshot `now` and cannot be counted.
        DeployRun(
            11,
            "deploy-vps.yml",
            "c" * 40,
            "success",
            dt("2026-12-11T12:01:00Z"),
            dt("2026-12-11T12:05:00Z"),
            False,
            swap_at=dt("2026-12-11T12:02:00Z"),
            evidence_complete=True,
        ),
    ]
    prs = [
        MergedPR(
            100,
            dt("2026-12-10T08:00:00Z"),
            merge_commit_sha="c6477adf6b75486f5396208b82b3563c8b8a2cbb",
            affected_services=("mira-hub", "mira-web"),
        ),
        # A PR merged after the candidate was pinned is outside the swap event.
        MergedPR(
            101,
            dt("2026-12-10T08:45:00Z"),
            merge_commit_sha="135289decc1ce6424bd6ec9ad9704cd7d7b813bd",
            affected_services=("mira-hub",),
        ),
        # This PR merged before swap and targets the right service, but its merge
        # commit is a sibling to the service's runtime SHA, so it was never shipped.
        MergedPR(
            102,
            dt("2026-12-10T08:10:00Z"),
            merge_commit_sha="135289decc1ce6424bd6ec9ad9704cd7d7b813bd",
            affected_services=("mira-hub",),
        ),
    ]
    incident = Incident(
        dt("2026-12-10T08:35:00Z"), dt("2026-12-10T09:05:00Z"), 10, 1, ("mira-hub",)
    )
    ancestry = {
        (
            "c6477adf6b75486f5396208b82b3563c8b8a2cbb",
            "40b71544f5f9cd7d77331f9d16b364e2bb2a9045",
        ): True,
        (
            "135289decc1ce6424bd6ec9ad9704cd7d7b813bd",
            "40b71544f5f9cd7d77331f9d16b364e2bb2a9045",
        ): False,
    }
    monkeypatch.setattr(
        _MOD,
        "_is_commit_ancestor",
        lambda ancestor, descendant: ancestry.get((ancestor, descendant), False),
    )
    result = compute(
        prod_runs=runs,
        staging_runs=[],
        merged_prs=prs,
        open_prs=[],
        incidents=[incident],
        incidents_complete=True,
        window_days=2,
        now=now,
        coverage_complete=True,
    )
    assert result.prod_deploys_total == 1
    assert result.prod_deploys_success == 0
    assert result.prod_deploys_failed == 1
    assert result.prs_shipped == 1
    assert result.lead_time_median_hours == 1.0
    assert result.change_failure_rate_pct == 100.0
    assert result.mttr_median_minutes == 30.0


def test_incident_dedup_uses_run_attempt_and_open_incident_is_not_recovered() -> None:
    now = dt("2026-12-11T12:00:00Z")
    run = DeployRun(
        7,
        "deploy-vps.yml",
        "a" * 40,
        "success",
        dt("2026-12-10T10:00:00Z"),
        dt("2026-12-10T10:05:00Z"),
        False,
        attempt=2,
        swap_at=dt("2026-12-10T10:02:00Z"),
        services=("mira-hub",),
        evidence_complete=True,
    )
    incidents = [
        Incident(dt("2026-12-10T10:03:00Z"), None, 7, 2, ("mira-hub",)),
        Incident(dt("2026-12-10T10:04:00Z"), None, 7, 2, ("mira-hub",)),
    ]
    result = compute(
        prod_runs=[run],
        staging_runs=[],
        merged_prs=[],
        open_prs=[],
        incidents=incidents,
        incidents_complete=True,
        window_days=2,
        now=now,
        coverage_complete=True,
    )
    assert result.change_failure_rate_pct == 100.0  # two incidents, one deploy event
    assert result.mttr_median_minutes is None
    assert result.open_incidents == 2
    assert "n/a (recovery evidence unavailable)" in render(result, train="test", generated_at=now)


def test_cfr_requires_complete_incident_feed_and_triaged_attribution() -> None:
    now = dt("2026-12-11T12:00:00Z")
    run = DeployRun(
        21,
        "deploy-vps.yml",
        "a" * 40,
        "success",
        dt("2026-12-10T10:00:00Z"),
        dt("2026-12-10T10:05:00Z"),
        False,
        swap_at=dt("2026-12-10T10:02:00Z"),
        services=("mira-hub",),
        evidence_complete=True,
    )

    def result_for(incidents, *, complete: bool):
        return compute(
            prod_runs=[run],
            staging_runs=[],
            merged_prs=[],
            open_prs=[],
            incidents=incidents,
            incidents_complete=complete,
            window_days=2,
            now=now,
            coverage_complete=True,
        )

    # Absent feed is not equivalent to a verified empty feed.
    assert result_for(None, complete=False).change_failure_rate_pct is None
    # An incident awaiting run/service attribution makes the feed incomplete.
    untriaged = Incident(dt("2026-12-10T10:03:00Z"), None, None, None, ())
    assert result_for([untriaged], complete=True).change_failure_rate_pct is None
    # Only an explicitly complete and empty incident feed supports a 0% rate.
    assert result_for([], complete=True).change_failure_rate_pct == 0.0


def test_cli_requires_boolean_receipt_evidence_and_explicit_complete_collections(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setattr(_MOD, "_is_commit_ancestor", lambda ancestor, descendant: True)
    snapshot = {
        "now": "2026-12-11T12:00:00Z",
        "coverage_complete": True,
        "incidents_complete": True,
        "incidents": [],
        "prod_runs": [
            {
                "databaseId": 31,
                "createdAt": "2026-12-10T08:00:00Z",
                "updatedAt": "2026-12-10T09:00:00Z",
                "conclusion": "success",
                "isRollback": False,
                "swapAt": "2026-12-10T08:30:00Z",
                "receiptAt": "2026-12-10T09:00:00Z",
                "receiptVerified": True,
                "services": ["mira-hub"],
                "runtimeShas": {"mira-hub": "a" * 40},
                "evidenceComplete": True,
            }
        ],
        "staging_runs": [],
        "merged_prs": [
            {
                "number": 31,
                "mergedAt": "2026-12-10T08:00:00Z",
                "mergeCommit": {"oid": "b" * 40},
                "affectedServices": ["mira-hub"],
            }
        ],
        "open_prs": [],
    }

    def run_snapshot(value, name: str):
        source = tmp_path / f"{name}.json"
        output = tmp_path / f"{name}.out.json"
        candidate = json.loads(json.dumps(snapshot))
        candidate["prod_runs"][0]["receiptVerified"] = value
        source.write_text(json.dumps(candidate), encoding="utf-8")
        return main(
            ["--from-json", str(source), "--format", "json", "--output", str(output)]
        ), output

    code_true, out_true = run_snapshot(True, "true")
    code_false, out_false = run_snapshot(False, "false")
    code_string, _ = run_snapshot("false", "string-false")
    assert code_true == code_false == 0
    assert json.loads(out_true.read_text(encoding="utf-8"))["prs_shipped"] == 1
    assert json.loads(out_false.read_text(encoding="utf-8"))["prs_shipped"] == 0
    assert code_string == 1

    incomplete = json.loads(json.dumps(snapshot))
    del incomplete["prod_runs"]
    source = tmp_path / "missing-runs.json"
    source.write_text(json.dumps(incomplete), encoding="utf-8")
    assert main(["--from-json", str(source), "--train", "test"]) == 1


def test_complete_snapshot_rejects_unknown_swap_and_live_metrics_mark_it_unknown(
    tmp_path: Path, capsys
) -> None:
    snapshot = {
        "now": "2026-12-11T12:00:00Z",
        "coverage_complete": True,
        "incidents_complete": True,
        "incidents": [],
        "prod_runs": [
            {
                "databaseId": 41,
                "createdAt": "2026-12-10T08:00:00Z",
                "updatedAt": "2026-12-10T09:00:00Z",
                "conclusion": "success",
                "isRollback": False,
                "receiptVerified": False,
                "services": ["mira-hub"],
                "evidenceComplete": True,
            }
        ],
        "staging_runs": [],
        "merged_prs": [],
        "open_prs": [],
    }
    source = tmp_path / "unknown-swap.json"
    source.write_text(json.dumps(snapshot), encoding="utf-8")
    assert main(["--from-json", str(source), "--train", "test"]) == 1
    assert "lacks swapAt or proven preSwapRefusal" in capsys.readouterr().err

    # In an incomplete live snapshot, an unknown failure remains unknown and
    # does not become a refusal or a zero-rollback claim.
    snapshot["coverage_complete"] = False
    snapshot["prod_runs"][0]["conclusion"] = "failure"
    output = tmp_path / "unknown-output.json"
    source.write_text(json.dumps(snapshot), encoding="utf-8")
    assert main(["--from-json", str(source), "--format", "json", "--output", str(output)]) == 0
    metrics = json.loads(output.read_text(encoding="utf-8"))
    assert metrics["prod_pre_swap_refusals"] is None
    assert metrics["prod_swap_state_unknown"] == 1
    assert metrics["prod_rollbacks"] is None

    # A documented, failed pre-swap refusal remains countable in a complete feed.
    snapshot["coverage_complete"] = True
    snapshot["prod_runs"][0]["preSwapRefusal"] = True
    source.write_text(json.dumps(snapshot), encoding="utf-8")
    assert main(["--from-json", str(source), "--format", "json", "--output", str(output)]) == 0
    metrics = json.loads(output.read_text(encoding="utf-8"))
    assert metrics["prod_pre_swap_refusals"] == 1
    assert metrics["prod_swap_state_unknown"] == 0


def test_missing_swap_or_receipt_evidence_fails_closed_and_rollback_title_is_not_signal() -> None:
    raw = {
        "prod_runs": [
            {
                "databaseId": 1,
                "displayTitle": "Rollback production now",
                "createdAt": "2026-12-10T00:00:00Z",
                "updatedAt": "2026-12-10T01:00:00Z",
                "conclusion": "success",
                "receiptAt": "2026-12-10T00:30:00Z",
                "receiptVerified": True,
            }
        ],
        "staging_runs": [],
        "merged_prs": [],
        "open_prs": [],
    }
    prod, _, _, _ = parse(raw)
    assert prod[0].is_rollback is None
    assert prod[0].swap_at is None
    assert prod[0].receipt_at == dt("2026-12-10T00:30:00Z")
    assert prod[0].receipt_verified is True
    result = compute(
        prod_runs=prod,
        staging_runs=[],
        merged_prs=[],
        open_prs=[],
        window_days=2,
        now=dt("2026-12-11T00:00:00Z"),
        coverage_complete=False,
        evidence_gaps=("swap proof unavailable",),
    )
    assert result.prod_deploys_total == 0
    assert result.change_failure_rate_pct is None
    assert not result.coverage_complete


def test_wip_uses_authentic_warning_grace_and_counts_train_independently() -> None:
    now = dt("2026-12-11T12:00:00Z")
    prs = [
        OpenPR(1, dt("2026-10-01T00:00:00Z"), False, (), dt("2026-10-01T00:00:00Z")),
        OpenPR(2, dt("2026-10-01T00:00:00Z"), False, ("train:v3.1",), dt("2026-10-01T00:00:00Z")),
        OpenPR(
            3,
            dt("2026-10-01T00:00:00Z"),
            False,
            (),
            dt("2026-10-01T00:00:00Z"),
            dt("2026-12-04T12:00:00Z"),
        ),
        OpenPR(
            4,
            dt("2026-10-01T00:00:00Z"),
            False,
            ("keep",),
            dt("2026-10-01T00:00:00Z"),
            dt("2026-12-01T00:00:00Z"),
        ),
    ]
    result = compute(
        prod_runs=[],
        staging_runs=[],
        merged_prs=[],
        open_prs=prs,
        window_days=14,
        now=now,
        coverage_complete=True,
    )
    assert result.open_prs_train == 1
    assert result.open_prs_stale_14_21d == 2  # unwarned PRs still need a warning
    assert result.open_prs_close_eligible_gt_21d == 1


def test_cli_offline_preserves_missing_evidence_as_incomplete(tmp_path: Path) -> None:
    snapshot = {
        "now": "2026-12-11T12:00:00Z",
        "coverage_complete": False,
        "evidence_gaps": ["swap proof unavailable"],
        "prod_runs": [],
        "staging_runs": [],
        "merged_prs": [],
        "open_prs": [],
    }
    source, output = tmp_path / "input.json", tmp_path / "scorecard.md"
    source.write_text(json.dumps(snapshot), encoding="utf-8")
    assert main(["--from-json", str(source), "--train", "v3.1", "--output", str(output)]) == 0
    text = output.read_text(encoding="utf-8")
    assert "`incomplete`" in text
    assert "1 evidence gap" in text
