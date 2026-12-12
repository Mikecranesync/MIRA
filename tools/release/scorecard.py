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
import re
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
    is_rollback: bool | None = None
    # Evidence fields are intentionally optional. Workflow completion alone does not
    # prove that production changed or that a particular PR reached production.
    attempt: int = 1
    swap_at: datetime | None = None
    receipt_at: datetime | None = None
    receipt_verified: bool = False
    pre_swap_refusal: bool | None = None
    services: tuple[str, ...] = ()
    runtime_shas: dict[str, str] | None = None
    evidence_complete: bool = False


@dataclass(frozen=True)
class MergedPR:
    number: int
    merged_at: datetime
    merge_commit_sha: str = ""
    affected_services: tuple[str, ...] = ()


@dataclass(frozen=True)
class OpenPR:
    number: int
    updated_at: datetime
    is_draft: bool
    labels: tuple[str, ...]
    last_human_activity: datetime | None = None
    authentic_stale_warning_at: datetime | None = None


@dataclass(frozen=True)
class Incident:
    """An SDLC §10.3 incident record attributed to a deploy attempt/service set."""

    first_seen: datetime
    restored_at: datetime | None
    deploy_run_id: int | None
    deploy_attempt: int | None
    services: tuple[str, ...]
    external_cause: bool = False


@dataclass(frozen=True)
class DoraMetrics:
    window_days: int
    prod_deploys_total: int
    prod_deploys_success: int
    prod_deploys_failed: int
    prod_rollbacks: int | None
    staging_deploys_total: int
    staging_deploys_failed: int
    deploys_per_week: float | None
    prs_shipped: int
    lead_time_median_hours: float | None
    lead_time_p90_hours: float | None
    change_failure_rate_pct: float | None
    mttr_median_minutes: float | None
    open_prs_total: int
    open_prs_train: int
    open_prs_stale_14_21d: int
    open_prs_close_eligible_gt_21d: int
    coverage_complete: bool = False
    evidence_gaps: tuple[str, ...] = ()
    open_incidents: int = 0
    prod_pre_swap_refusals: int | None = 0
    staging_pre_swap_refusals: int | None = 0
    prod_swap_state_unknown: int = 0
    staging_swap_state_unknown: int = 0


def _parse_iso(ts: str) -> datetime:
    dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _bool_value(value: Any, *, field: str, default: bool = False) -> bool:
    """Accept JSON booleans only; strings such as ``"false"`` are invalid."""
    if value is None:
        return default
    if not isinstance(value, bool):
        raise ValueError(f"{field} must be a JSON boolean")
    return value


def _validate_snapshot(data: dict[str, Any]) -> None:
    """Validate evidence-bearing JSON before coercion can turn bad data true."""
    if not isinstance(data, dict):
        raise ValueError("snapshot must be a JSON object")
    collections = ("prod_runs", "staging_runs", "merged_prs", "open_prs")
    for key in collections:
        if key not in data or not isinstance(data[key], list):
            raise ValueError(f"{key} must be an explicit JSON array")
    for key in ("coverage_complete", "incidents_complete"):
        if key in data:
            _bool_value(data[key], field=key)
    if data.get("incidents_complete") is True and (
        "incidents" not in data or not isinstance(data["incidents"], list)
    ):
        raise ValueError("incidents must be an explicit JSON array when incidents_complete is true")
    if "incidents" in data and not isinstance(data["incidents"], list):
        raise ValueError("incidents must be a JSON array")

    for key in ("prod_runs", "staging_runs"):
        for index, item in enumerate(data[key]):
            if not isinstance(item, dict):
                raise ValueError(f"{key}[{index}] must be a JSON object")
            for field in ("receiptVerified", "evidenceComplete", "preSwapRefusal"):
                if field in item:
                    _bool_value(item[field], field=f"{key}[{index}].{field}")
            rollback = item.get("isRollback")
            if rollback is not None and not isinstance(rollback, bool):
                raise ValueError(f"{key}[{index}].isRollback must be a JSON boolean or null")
            if data.get("coverage_complete") is True:
                has_swap = bool(item.get("swapAt"))
                has_proven_refusal = item.get("preSwapRefusal") is True and str(
                    item.get("conclusion", "")
                ).lower() in ("failure", "timed_out")
                if not has_swap and not has_proven_refusal:
                    raise ValueError(
                        f"{key}[{index}] lacks swapAt or proven preSwapRefusal for complete coverage"
                    )
    for index, item in enumerate(data["merged_prs"]):
        if not isinstance(item, dict):
            raise ValueError(f"merged_prs[{index}] must be a JSON object")
    for index, item in enumerate(data["open_prs"]):
        if not isinstance(item, dict):
            raise ValueError(f"open_prs[{index}] must be a JSON object")
        if "isDraft" in item:
            _bool_value(item["isDraft"], field=f"open_prs[{index}].isDraft")
    for index, item in enumerate(data.get("incidents", [])):
        if not isinstance(item, dict):
            raise ValueError(f"incidents[{index}] must be a JSON object")
        if "external_cause" in item:
            _bool_value(item["external_cause"], field=f"incidents[{index}].external_cause")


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


def _is_commit_ancestor(ancestor: str, descendant: str) -> bool:
    """Prove runtime inclusion with the local Git object graph; unknown is false."""
    if not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", ancestor) or not re.fullmatch(
        r"(?:[0-9a-f]{40}|[0-9a-f]{64})", descendant
    ):
        return False
    result = subprocess.run(
        ["git", "merge-base", "--is-ancestor", ancestor, descendant],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    return result.returncode == 0


def compute_dora_metrics(
    *,
    prod_runs: list[DeployRun],
    staging_runs: list[DeployRun],
    merged_prs: list[MergedPR],
    open_prs: list[OpenPR],
    window_days: int,
    now: datetime | None = None,
    incidents: list[Incident] | None = None,
    incidents_complete: bool = False,
    coverage_complete: bool = True,
    evidence_gaps: tuple[str, ...] = (),
) -> DoraMetrics:
    """Pure deterministic DORA + WIP computation over normalized inputs."""
    if window_days <= 0:
        raise ValueError(f"window_days must be positive, got {window_days}")
    ref_now = now or datetime.now(timezone.utc)
    cutoff = ref_now - timedelta(days=window_days)

    # A workflow can be refused before touching production. Count only attempts
    # with an observed swap timestamp; the event timestamp defines the window.
    p_runs = sorted(
        (r for r in prod_runs if r.swap_at is not None and cutoff <= r.swap_at <= ref_now),
        key=lambda r: r.swap_at,
    )
    s_runs = sorted(
        (r for r in staging_runs if r.swap_at is not None and cutoff <= r.swap_at <= ref_now),
        key=lambda r: r.swap_at,
    )
    m_prs = [p for p in merged_prs if p.merged_at >= cutoff]

    p_success = [r for r in p_runs if r.conclusion == "success"]
    p_failed = [r for r in p_runs if r.conclusion in ("failure", "timed_out")]
    p_rollbacks = [r for r in p_runs if r.is_rollback]
    s_failed = [r for r in s_runs if r.conclusion in ("failure", "timed_out")]
    prod_attempts = [
        r
        for r in prod_runs
        if cutoff <= r.created_at <= ref_now and r.conclusion in ("failure", "timed_out")
    ]
    staging_attempts = [
        r
        for r in staging_runs
        if cutoff <= r.created_at <= ref_now and r.conclusion in ("failure", "timed_out")
    ]
    prod_refusals = sum(r.pre_swap_refusal is True for r in prod_attempts)
    staging_refusals = sum(r.pre_swap_refusal is True for r in staging_attempts)
    prod_swap_unknown = sum(
        r.swap_at is None and r.pre_swap_refusal is not True for r in prod_attempts
    )
    staging_swap_unknown = sum(
        r.swap_at is None and r.pre_swap_refusal is not True for r in staging_attempts
    )
    prod_refusals_value = None if prod_swap_unknown else prod_refusals
    staging_refusals_value = None if staging_swap_unknown else staging_refusals

    # Deployment frequency (successful production deploys per 7-day week)
    deploys_per_week = round(len(p_success) * 7.0 / window_days, 2) if coverage_complete else None

    # Lead time: for each merged PR, find its first verified production receipt.
    lead_hours: list[float] = []
    # A verified production receipt proves shipment even if a later workflow
    # hygiene step failed. Lead time ends when the receipt was created, not when
    # the deploy workflow's swap or final step completed.
    forward_receipts = sorted(
        (
            r
            for r in p_runs
            if r.is_rollback is False
            and r.evidence_complete
            and r.receipt_verified
            and r.receipt_at is not None
            and r.receipt_at <= ref_now
        ),
        key=lambda r: r.receipt_at,
    )
    for pr in m_prs:
        if not pr.affected_services:
            continue
        for run in forward_receipts:
            if run.receipt_at < pr.merged_at or not pr.merge_commit_sha:
                continue
            receipt_services = set(run.services)
            runtime = run.runtime_shas or {}
            if set(pr.affected_services) <= receipt_services and all(
                runtime.get(service) and _is_commit_ancestor(pr.merge_commit_sha, runtime[service])
                for service in pr.affected_services
            ):
                lead_hours.append((run.receipt_at - pr.merged_at).total_seconds() / 3600.0)
                break

    lt_median = (
        round(statistics.median(lead_hours), 2) if lead_hours and coverage_complete else None
    )
    lt_p90 = round(_percentile(lead_hours, 0.90), 2) if lead_hours and coverage_complete else None

    # Change failure rate: failed prod deploys + rollback prod deploys (deduped by run_id).
    incident_rows = [i for i in (incidents or []) if cutoff <= i.first_seen <= ref_now]
    swapped_keys = {(r.run_id, r.attempt) for r in p_runs}
    run_services = {(r.run_id, r.attempt): set(r.services) for r in p_runs}
    attributed = {
        (i.deploy_run_id, i.deploy_attempt)
        for i in incident_rows
        if i.deploy_run_id is not None
        and i.deploy_attempt is not None
        and not i.external_cause
        and (i.deploy_run_id, i.deploy_attempt) in swapped_keys
        and bool(set(i.services) & run_services[(i.deploy_run_id, i.deploy_attempt)])
    }
    # Incident records are the denominator's attribution evidence. If any included
    # deployment/incident record is incomplete, report CFR unavailable.
    incident_attribution_complete = all(
        i.external_cause
        or (i.deploy_run_id is not None and i.deploy_attempt is not None and bool(i.services))
        for i in incident_rows
    )
    cfr_complete = (
        coverage_complete
        and incidents_complete
        and incident_attribution_complete
        and all(r.evidence_complete and bool(r.services) for r in p_runs)
    )
    cfr = (
        round(len(attributed) * 100.0 / len(p_runs), 1)
        if p_runs and cfr_complete
        else (0.0 if cfr_complete and not p_runs else None)
    )

    # MTTR: for each failed prod deploy, time until the next subsequent successful prod deploy.
    recovery_minutes: list[float] = [
        (i.restored_at - i.first_seen).total_seconds() / 60.0
        for i in incident_rows
        if i.restored_at is not None and not i.external_cause
    ]
    mttr = (
        round(statistics.median(recovery_minutes), 1)
        if recovery_minutes and coverage_complete
        else None
    )

    # Open PR WIP & SDLC §1.5 idle hygiene buckets
    cut_14d = ref_now - timedelta(days=14)
    train_count = 0
    stale_14_21 = 0
    close_gt_21 = 0
    for pr in open_prs:
        label_set = set(pr.labels)
        if any(lbl.startswith("train:") for lbl in label_set):
            train_count += 1
        if "keep" in label_set:
            continue
        activity = pr.last_human_activity
        if activity is None:
            # updatedAt includes bot traffic and is not an SDLC idle clock.
            continue
        warning = pr.authentic_stale_warning_at
        if warning and warning > activity and ref_now - warning >= timedelta(days=7):
            close_gt_21 += 1
        elif activity <= cut_14d:
            stale_14_21 += 1

    return DoraMetrics(
        window_days=window_days,
        prod_deploys_total=len(p_runs),
        prod_deploys_success=len(p_success),
        prod_deploys_failed=len(p_failed),
        prod_rollbacks=(
            len(p_rollbacks)
            if coverage_complete
            and all(r.is_rollback is not None and r.evidence_complete for r in p_runs)
            else None
        ),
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
        coverage_complete=coverage_complete,
        evidence_gaps=evidence_gaps,
        open_incidents=sum(1 for i in incident_rows if i.restored_at is None),
        prod_pre_swap_refusals=prod_refusals_value,
        staging_pre_swap_refusals=staging_refusals_value,
        prod_swap_state_unknown=prod_swap_unknown,
        staging_swap_state_unknown=staging_swap_unknown,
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
        else "n/a (recovery evidence unavailable)"
    )

    lines = [
        f"# Release Scorecard — {train}",
        "",
        f"> **Generated:** {ts} | **Window:** last {metrics.window_days} days",
        "",
        "| DORA / Factory Metric | Value | Detail |",
        "|---|---|---|",
        f"| **Deployment Frequency** | `{metrics.deploys_per_week if metrics.deploys_per_week is not None else 'n/a'}/week` | {metrics.prod_deploys_success} observed successful / {metrics.prod_deploys_total} observed swap(s); {metrics.prod_pre_swap_refusals if metrics.prod_pre_swap_refusals is not None else 'n/a'} pre-swap refusals; {metrics.prod_swap_state_unknown} unknown swap state(s) |",
        f"| **Lead Time for Changes** | `{lt_med}` median (`{lt_p90}` p90) | {metrics.prs_shipped} merged PRs observed through prod deploy |",
        f"| **Change Failure Rate (CFR)** | `{cfr}` | {metrics.prod_deploys_failed} failed prod, {metrics.prod_rollbacks if metrics.prod_rollbacks is not None else 'n/a'} verified rollback(s); {metrics.prod_pre_swap_refusals if metrics.prod_pre_swap_refusals is not None else 'n/a'} pre-swap refusals excluded; {metrics.staging_deploys_failed}/{metrics.staging_deploys_total} staging failures after swap, {metrics.staging_pre_swap_refusals if metrics.staging_pre_swap_refusals is not None else 'n/a'} pre-swap refusals |",
        f"| **MTTR** | `{mttr}` | Median time from failed prod deploy to next healthy prod deploy |",
        f"| **Open PR WIP** | `{metrics.open_prs_total}` open (`{metrics.open_prs_train}` train-labeled) | {metrics.open_prs_stale_14_21d} idle 14d+ (warning required), {metrics.open_prs_close_eligible_gt_21d} close-eligible after authentic warning grace |",
        f"| **Evidence coverage** | `{'complete' if metrics.coverage_complete else 'incomplete'}` | {len(metrics.evidence_gaps)} evidence gap(s); {metrics.open_incidents} open attributable incident(s) |",
        "",
    ]
    if metrics.evidence_gaps:
        lines.extend(["**Evidence gaps:**", *[f"- {gap}" for gap in metrics.evidence_gaps], ""])
    return "\n".join(lines)


def _parse_snapshot(
    data: dict[str, Any],
) -> tuple[list[DeployRun], list[DeployRun], list[MergedPR], list[OpenPR]]:
    def _runs(items: list[dict[str, Any]], workflow: str) -> list[DeployRun]:
        out: list[DeployRun] = []
        for it in items:
            # Titles are presentation text, not rollback evidence. None means unknown.
            rollback_value = it.get("isRollback")
            is_rb = rollback_value if isinstance(rollback_value, bool) else None
            out.append(
                DeployRun(
                    run_id=int(it.get("databaseId", it.get("run_id", 0))),
                    workflow=workflow,
                    head_sha=str(it.get("headSha", "")),
                    conclusion=str(it.get("conclusion", "") or "").lower(),
                    created_at=_parse_iso(str(it["createdAt"])),
                    updated_at=_parse_iso(str(it.get("updatedAt") or it["createdAt"])),
                    is_rollback=is_rb,
                    attempt=int(it.get("attempt", 1)),
                    swap_at=_parse_iso(str(it["swapAt"])) if it.get("swapAt") else None,
                    receipt_at=(_parse_iso(str(it["receiptAt"])) if it.get("receiptAt") else None),
                    receipt_verified=_bool_value(
                        it.get("receiptVerified"), field="receiptVerified"
                    ),
                    pre_swap_refusal=(
                        _bool_value(it.get("preSwapRefusal"), field="preSwapRefusal")
                        if "preSwapRefusal" in it
                        else None
                    ),
                    services=tuple(sorted(set(map(str, it.get("services", []))))),
                    runtime_shas=dict(it.get("runtimeShas", {})) or None,
                    evidence_complete=_bool_value(
                        it.get("evidenceComplete"), field="evidenceComplete"
                    ),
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
            affected_services=tuple(sorted(set(map(str, p.get("affectedServices", []))))),
        )
        for p in data.get("merged_prs", [])
        if p.get("mergedAt")
    ]
    open_prs = [
        OpenPR(
            number=int(p["number"]),
            updated_at=_parse_iso(str(p["updatedAt"])),
            is_draft=_bool_value(p.get("isDraft"), field="isDraft"),
            labels=tuple(
                lbl["name"] if isinstance(lbl, dict) else str(lbl) for lbl in p.get("labels", [])
            ),
            last_human_activity=(
                _parse_iso(str(p["lastHumanActivity"])) if p.get("lastHumanActivity") else None
            ),
            authentic_stale_warning_at=(
                _parse_iso(str(p["authenticStaleWarningAt"]))
                if p.get("authenticStaleWarningAt")
                else None
            ),
        )
        for p in data.get("open_prs", [])
    ]
    return prod_runs, staging_runs, merged_prs, open_prs


def _parse_incidents(items: list[dict[str, Any]]) -> list[Incident]:
    parsed: list[Incident] = []
    for item in items:
        parsed.append(
            Incident(
                first_seen=_parse_iso(str(item["first_seen"])),
                restored_at=(
                    _parse_iso(str(item["restored_at"]))
                    if item.get("restored_at") and str(item["restored_at"]).lower() != "open"
                    else None
                ),
                deploy_run_id=(
                    int(item["deploy_run"]) if str(item.get("deploy_run", "")).isdigit() else None
                ),
                deploy_attempt=(
                    int(item["deploy_attempt"]) if item.get("deploy_attempt") is not None else None
                ),
                services=tuple(sorted(set(map(str, item.get("services", []))))),
                external_cause=_bool_value(item.get("external_cause"), field="external_cause"),
            )
        )
    return parsed


def _fetch_live_snapshot() -> dict[str, Any]:
    def _gh_json(cmd: list[str]) -> Any:
        raw = subprocess.check_output(cmd, text=True)
        return json.loads(raw)

    repo = str(_gh_json(["gh", "repo", "view", "--json", "nameWithOwner"])["nameWithOwner"])
    # Fetch all run pages: a run dispatched before the lookback can still cross
    # the boundary at its actual swap time.

    def _paginated_rows(endpoint: str, jq: str) -> list[dict[str, Any]]:
        cmd = ["gh", "api", "--paginate", endpoint, "--jq", jq]
        raw = subprocess.check_output(cmd, text=True)
        return [json.loads(line) for line in raw.splitlines() if line.strip()]

    # REST pagination removes gh's prior 50/100/500 result caps. Only runs
    # created within the requested lookback plus older runs that completed later
    # need examination; fetch a wider created-time range to cover long deploys.
    prod = _paginated_rows(
        f"repos/{repo}/actions/workflows/deploy-vps.yml/runs?per_page=100",
        ".workflow_runs[] | {databaseId:.id,headSha:.head_sha,conclusion,createdAt:.created_at,updatedAt:.updated_at,displayTitle:.display_title,attempt:.run_attempt}",
    )
    staging = _paginated_rows(
        f"repos/{repo}/actions/workflows/deploy-staging.yml/runs?per_page=100",
        ".workflow_runs[] | {databaseId:.id,headSha:.head_sha,conclusion,createdAt:.created_at,updatedAt:.updated_at,displayTitle:.display_title,attempt:.run_attempt}",
    )
    all_prs = _paginated_rows(
        f"repos/{repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100",
        ".[] | {number,mergedAt:.merged_at,mergeCommit:{oid:.merge_commit_sha}}",
    )
    merged = [p for p in all_prs if p.get("mergedAt")]
    opened = _paginated_rows(
        f"repos/{repo}/pulls?state=open&per_page=100",
        ".[] | {number,updatedAt:.updated_at,isDraft:.draft,labels:[.labels[].name]}",
    )
    return {
        "prod_runs": prod,
        "staging_runs": staging,
        "merged_prs": merged,
        "open_prs": opened,
        "now": datetime.now(timezone.utc).isoformat(),
        # GitHub workflow records do not prove swap events, signed production
        # receipt scope, service ancestry, rollback identity, or incident links.
        # Keep the report visibly incomplete until those records are collected.
        "coverage_complete": False,
        "evidence_gaps": [
            "swap timestamps and per-attempt service scope not collected",
            "production receipt runtime identities and PR inclusion not collected",
            "structured rollback identity and incident records not collected",
            "human-only PR activity and authentic stale-warning history not collected",
        ],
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
        _validate_snapshot(snapshot)
        prod_runs, staging_runs, merged_prs, open_prs = _parse_snapshot(snapshot)
        now = _parse_iso(snapshot["now"]) if "now" in snapshot else datetime.now(timezone.utc)
        metrics = compute_dora_metrics(
            prod_runs=prod_runs,
            staging_runs=staging_runs,
            merged_prs=merged_prs,
            open_prs=open_prs,
            window_days=args.days,
            now=now,
            incidents=_parse_incidents(snapshot.get("incidents", [])),
            incidents_complete=_bool_value(
                snapshot.get("incidents_complete"), field="incidents_complete"
            ),
            coverage_complete=_bool_value(
                snapshot.get("coverage_complete"), field="coverage_complete"
            ),
            evidence_gaps=tuple(map(str, snapshot.get("evidence_gaps", []))),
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
