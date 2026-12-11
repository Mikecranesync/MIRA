#!/usr/bin/env python3
"""DORA Release Scorecard generator (Release Factory Slice 2).

Computes the four DORA engineering delivery metrics plus queue WIP health from
GitHub Actions deploy runs, merged PRs, and open PR queue snapshots — pure
Python standard library only (zero third-party dependencies).

Metrics emitted:
  1. Deployment Frequency — successful production deploys per week/day
  2. Lead Time for Changes — median & p90 hours from PR merge -> prod deploy
  3. Change Failure Rate (CFR) — % of prod deploys that failed or triggered rollback
  4. Mean Time to Recovery (MTTR) — median minutes from prod failure -> next healthy deploy
  5. Queue WIP Health — open PR count, train-labeled PRs, 14d/21d idle backlog

Shared-file safety: emits per-release fragments (e.g. ``docs/releases/scorecards/v3.482.0.md``)
instead of editing shared ``VERSION`` or ``CHANGELOG.md`` files.

Usage:
  python3 tools/release/scorecard.py --from-json snapshot.json --train v3.482.0
  python3 tools/release/scorecard.py --live --days 14 --train v3.482.0 --output scorecard.md
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class DeployRun:
    run_id: int
    workflow: str
    head_sha: str
    conclusion: str
    created_at: datetime
    updated_at: datetime
    is_rollback: bool = False


@dataclass(frozen=True)
class MergedPR:
    number: int
    merged_at: datetime
    merge_commit_sha: str = ""


@dataclass(frozen=True)
class OpenPR:
    number: int
    updated_at: datetime
    is_draft: bool
    labels: tuple[str, ...]


@dataclass(frozen=True)
class DoraMetrics:
    window_days: int
    prod_deploys_total: int
    prod_deploys_success: int
    prod_deploys_failed: int
    prod_rollbacks: int
    staging_deploys_total: int
    staging_deploys_failed: int
    deploys_per_week: float
    prs_shipped: int
    lead_time_median_hours: float | None
    lead_time_p90_hours: float | None
    change_failure_rate_pct: float | None
    mttr_median_minutes: float | None
    open_prs_total: int
    open_prs_train: int
    open_prs_stale_14_21d: int
    open_prs_close_eligible_gt_21d: int


def _parse_iso(ts: str) -> datetime:
    dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _percentile(values: list[float], pct: float) -> float:
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    k = (len(ordered) - 1) * pct
    lo = math.floor(k)
    hi = math.ceil(k)
    if lo == hi:
        return ordered[lo]
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (k - lo)


def compute_dora_metrics(
    *,
    prod_runs: list[DeployRun],
    staging_runs: list[DeployRun],
    merged_prs: list[MergedPR],
    open_prs: list[OpenPR],
    window_days: int,
    now: datetime | None = None,
) -> DoraMetrics:
    """Pure deterministic DORA + WIP computation over normalized inputs."""
    if window_days <= 0:
        raise ValueError(f"window_days must be positive, got {window_days}")
    ref_now = now or datetime.now(timezone.utc)
    cutoff = ref_now - timedelta(days=window_days)

    _COMPLETED = ("success", "failure", "timed_out")
    p_runs = sorted(
        (r for r in prod_runs if r.created_at >= cutoff and r.conclusion in _COMPLETED),
        key=lambda r: r.created_at,
    )
    s_runs = sorted(
        (r for r in staging_runs if r.created_at >= cutoff and r.conclusion in _COMPLETED),
        key=lambda r: r.created_at,
    )
    m_prs = [p for p in merged_prs if p.merged_at >= cutoff]

    p_success = [r for r in p_runs if r.conclusion == "success"]
    p_failed = [r for r in p_runs if r.conclusion in ("failure", "timed_out")]
    p_rollbacks = [r for r in p_runs if r.is_rollback]
    s_failed = [r for r in s_runs if r.conclusion in ("failure", "timed_out")]

    # Deployment frequency (successful production deploys per 7-day week)
    deploys_per_week = round(len(p_success) * 7.0 / window_days, 2)

    # Lead time: for each merged PR, find the first non-rollback successful prod deploy at/after merge.
    lead_hours: list[float] = []
    forward_success_times = sorted(r.updated_at for r in p_success if not r.is_rollback)
    for pr in m_prs:
        next_deploy = next((t for t in forward_success_times if t >= pr.merged_at), None)
        if next_deploy is not None:
            lead_hours.append((next_deploy - pr.merged_at).total_seconds() / 3600.0)

    lt_median = round(statistics.median(lead_hours), 2) if lead_hours else None
    lt_p90 = round(_percentile(lead_hours, 0.90), 2) if lead_hours else None

    # Change failure rate: failed prod deploys + rollback prod deploys (deduped by run_id).
    failed_or_rollback_ids = {r.run_id for r in p_failed} | {r.run_id for r in p_rollbacks}
    cfr = round(len(failed_or_rollback_ids) * 100.0 / len(p_runs), 1) if p_runs else None

    # MTTR: for each failed prod deploy, time until the next subsequent successful prod deploy.
    recovery_minutes: list[float] = []
    for fail_run in p_failed:
        next_ok = next((r for r in p_success if r.created_at > fail_run.created_at), None)
        if next_ok is not None:
            delta_min = (next_ok.updated_at - fail_run.updated_at).total_seconds() / 60.0
            recovery_minutes.append(max(0.0, delta_min))
    mttr = round(statistics.median(recovery_minutes), 1) if recovery_minutes else None

    # Open PR WIP & SDLC §1.5 idle hygiene buckets
    cut_14d = ref_now - timedelta(days=14)
    cut_21d = ref_now - timedelta(days=21)
    train_count = 0
    stale_14_21 = 0
    close_gt_21 = 0
    for pr in open_prs:
        label_set = set(pr.labels)
        if any(lbl.startswith("train:") for lbl in label_set):
            train_count += 1
        elif "keep" in label_set:
            continue
        elif pr.updated_at < cut_21d:
            close_gt_21 += 1
        elif pr.updated_at < cut_14d:
            stale_14_21 += 1

    return DoraMetrics(
        window_days=window_days,
        prod_deploys_total=len(p_runs),
        prod_deploys_success=len(p_success),
        prod_deploys_failed=len(p_failed),
        prod_rollbacks=len(p_rollbacks),
        staging_deploys_total=len(s_runs),
        staging_deploys_failed=len(s_failed),
        deploys_per_week=deploys_per_week,
        prs_shipped=len(lead_hours),
        lead_time_median_hours=lt_median,
        lead_time_p90_hours=lt_p90,
        change_failure_rate_pct=cfr,
        mttr_median_minutes=mttr,
        open_prs_total=len(open_prs),
        open_prs_train=train_count,
        open_prs_stale_14_21d=stale_14_21,
        open_prs_close_eligible_gt_21d=close_gt_21,
    )


def render_markdown(
    metrics: DoraMetrics,
    *,
    train: str,
    generated_at: datetime | None = None,
) -> str:
    """Render a compact Markdown scorecard fragment."""
    ts = (generated_at or datetime.now(timezone.utc)).strftime("%Y-%m-%d %H:%M UTC")
    lt_med = (
        f"{metrics.lead_time_median_hours:.2f} h"
        if metrics.lead_time_median_hours is not None
        else "n/a"
    )
    lt_p90 = (
        f"{metrics.lead_time_p90_hours:.2f} h" if metrics.lead_time_p90_hours is not None else "n/a"
    )
    cfr = (
        f"{metrics.change_failure_rate_pct:.1f}%"
        if metrics.change_failure_rate_pct is not None
        else "n/a"
    )
    mttr = (
        f"{metrics.mttr_median_minutes:.1f} min"
        if metrics.mttr_median_minutes is not None
        else "n/a (0 failures)"
    )

    lines = [
        f"# Release Scorecard — {train}",
        "",
        f"> **Generated:** {ts} | **Window:** last {metrics.window_days} days",
        "",
        "| DORA / Factory Metric | Value | Detail |",
        "|---|---|---|",
        f"| **Deployment Frequency** | `{metrics.deploys_per_week}/week` | {metrics.prod_deploys_success} successful / {metrics.prod_deploys_total} total prod deploys |",
        f"| **Lead Time for Changes** | `{lt_med}` median (`{lt_p90}` p90) | {metrics.prs_shipped} merged PRs observed through prod deploy |",
        f"| **Change Failure Rate (CFR)** | `{cfr}` | {metrics.prod_deploys_failed} failed prod, {metrics.prod_rollbacks} rollback(s) ({metrics.staging_deploys_failed}/{metrics.staging_deploys_total} staging catches) |",
        f"| **MTTR** | `{mttr}` | Median time from failed prod deploy to next healthy prod deploy |",
        f"| **Open PR WIP** | `{metrics.open_prs_total}` open (`{metrics.open_prs_train}` on active trains) | {metrics.open_prs_stale_14_21d} stale (14–21d), {metrics.open_prs_close_eligible_gt_21d} close-eligible (>21d, SDLC §1.5) |",
        "",
    ]
    return "\n".join(lines)


def _parse_snapshot(
    data: dict[str, Any],
) -> tuple[list[DeployRun], list[DeployRun], list[MergedPR], list[OpenPR]]:
    def _runs(items: list[dict[str, Any]], workflow: str) -> list[DeployRun]:
        out: list[DeployRun] = []
        for it in items:
            title = str(it.get("displayTitle", "") or "")
            is_rb = bool(it.get("isRollback")) or ("rollback" in title.lower())
            out.append(
                DeployRun(
                    run_id=int(it.get("databaseId", it.get("run_id", 0))),
                    workflow=workflow,
                    head_sha=str(it.get("headSha", "")),
                    conclusion=str(it.get("conclusion", "") or "").lower(),
                    created_at=_parse_iso(str(it["createdAt"])),
                    updated_at=_parse_iso(str(it.get("updatedAt") or it["createdAt"])),
                    is_rollback=is_rb,
                )
            )
        return out

    prod_runs = _runs(data.get("prod_runs", []), "deploy-vps.yml")
    staging_runs = _runs(data.get("staging_runs", []), "deploy-staging.yml")
    merged_prs = [
        MergedPR(
            number=int(p["number"]),
            merged_at=_parse_iso(str(p["mergedAt"])),
            merge_commit_sha=str((p.get("mergeCommit") or {}).get("oid", "")),
        )
        for p in data.get("merged_prs", [])
        if p.get("mergedAt")
    ]
    open_prs = [
        OpenPR(
            number=int(p["number"]),
            updated_at=_parse_iso(str(p["updatedAt"])),
            is_draft=bool(p.get("isDraft", False)),
            labels=tuple(
                lbl["name"] if isinstance(lbl, dict) else str(lbl) for lbl in p.get("labels", [])
            ),
        )
        for p in data.get("open_prs", [])
    ]
    return prod_runs, staging_runs, merged_prs, open_prs


def _fetch_live_snapshot() -> dict[str, Any]:
    def _gh_json(cmd: list[str]) -> Any:
        raw = subprocess.check_output(cmd, text=True)
        return json.loads(raw)

    prod = _gh_json(
        [
            "gh",
            "run",
            "list",
            "--workflow=deploy-vps.yml",
            "--limit=50",
            "--json",
            "databaseId,headSha,conclusion,createdAt,updatedAt,displayTitle",
        ]
    )
    staging = _gh_json(
        [
            "gh",
            "run",
            "list",
            "--workflow=deploy-staging.yml",
            "--limit=50",
            "--json",
            "databaseId,headSha,conclusion,createdAt,updatedAt,displayTitle",
        ]
    )
    merged = _gh_json(
        [
            "gh",
            "pr",
            "list",
            "--state=merged",
            "--limit=100",
            "--json",
            "number,mergedAt,mergeCommit",
        ]
    )
    opened = _gh_json(
        [
            "gh",
            "pr",
            "list",
            "--state=open",
            "--limit=500",
            "--json",
            "number,updatedAt,isDraft,labels",
        ]
    )
    return {
        "prod_runs": prod,
        "staging_runs": staging,
        "merged_prs": merged,
        "open_prs": opened,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate a DORA Release Scorecard fragment.")
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument(
        "--from-json", type=Path, help="Read snapshot JSON from disk (offline / deterministic)."
    )
    src.add_argument(
        "--live", action="store_true", help="Fetch live GitHub runs and PRs via gh CLI."
    )
    parser.add_argument("--train", default="current", help="Release train label (e.g. v3.482.0).")
    parser.add_argument(
        "--days", type=int, default=14, help="Lookback window in days (default: 14)."
    )
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown")
    parser.add_argument("--output", type=Path, default=None, help="Optional output file path.")
    args = parser.parse_args(argv)

    try:
        snapshot = (
            json.loads(args.from_json.read_text(encoding="utf-8"))
            if args.from_json
            else _fetch_live_snapshot()
        )
        prod_runs, staging_runs, merged_prs, open_prs = _parse_snapshot(snapshot)
        now = _parse_iso(snapshot["now"]) if "now" in snapshot else datetime.now(timezone.utc)
        metrics = compute_dora_metrics(
            prod_runs=prod_runs,
            staging_runs=staging_runs,
            merged_prs=merged_prs,
            open_prs=open_prs,
            window_days=args.days,
            now=now,
        )
    except (
        OSError,
        ValueError,
        KeyError,
        json.JSONDecodeError,
        subprocess.CalledProcessError,
    ) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if args.format == "json":
        rendered = json.dumps(metrics.__dict__, indent=2) + "\n"
    else:
        rendered = render_markdown(metrics, train=args.train, generated_at=now)

    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(rendered, encoding="utf-8")
    else:
        print(rendered, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
