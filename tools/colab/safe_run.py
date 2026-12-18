#!/usr/bin/env python3
"""Repo-local guarded Google Colab runner with Metering & Teardown Reconciliation (Spec v1.1 F1).

Defaults strictly to `--dry-run` (0.00 CU, $0.00). Live execution is blocked unless
`--allow-colab-spend` is explicitly supplied, `~/.mira/STOP_INGEST` is absent, a single-use
`--run-id` is unconsumed, both primary and fallback GPUs pass allowlist and budget checks,
and before/after usage plus active-session teardown reconcile cleanly. Unknown metering or
unconfirmed teardown marks the ledger as blocked to prevent another run.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SAFE_GPUS: frozenset[str] = frozenset({"T4", "L4"})
EXPENSIVE_GPUS: frozenset[str] = frozenset({"A100", "H100", "G4"})
GPU_CU_PER_HOUR: dict[str, float] = {
    "T4": 1.2,
    "L4": 2.8,
    "G4": 4.0,
    "A100": 13.0,
    "H100": 25.0,
}
MAX_WALL_SECONDS_CEILING = 7200


class SafeRunError(RuntimeError):
    """Raised when a Colab runner guardrail or reconciliation check fails."""


def estimate_worst_case_cu(gpu: str, wall_seconds: int, fallback_gpu: str = "") -> float:
    """Return conservative worst-case Compute Units across primary and fallback GPUs."""
    gpus = [gpu.strip().upper()]
    if fallback_gpu.strip():
        gpus.append(fallback_gpu.strip().upper())
    for candidate in gpus:
        if candidate not in GPU_CU_PER_HOUR:
            raise SafeRunError(f"Unknown GPU type in budget check: {candidate!r}")
    worst_rate = max(GPU_CU_PER_HOUR[g] for g in gpus)
    return round((max(0, wall_seconds) / 3600.0) * worst_rate, 4)


def parse_colab_usage_output(raw_text: str) -> dict[str, Any]:
    """Parse `colab usage` output; fail closed if any required metering field is missing."""
    bal_m = re.search(r"Current balance:\s*([0-9]+(?:\.[0-9]+)?)", raw_text)
    rate_m = re.search(r"Usage rate:\s*([0-9]+(?:\.[0-9]+)?)", raw_text)
    act_m = re.search(r"Active assignments:\s*(\d+)", raw_text)
    if not (bal_m and rate_m and act_m):
        raise SafeRunError("Unable to parse Colab usage metering; failing closed.")
    return {
        "balance_cu": float(bal_m.group(1)),
        "rate_cu_per_hr": float(rate_m.group(1)),
        "active_assignments": int(act_m.group(1)),
    }


def reconcile_usage_and_teardown(
    before: dict[str, Any] | None,
    after: dict[str, Any] | None,
    *,
    teardown_confirmed: bool,
    max_cu_budget: float,
) -> dict[str, Any]:
    """Reconcile before/after metering and active reservations; block future runs on uncertainty."""
    if before is None or after is None:
        raise SafeRunError("Missing before/after Colab usage snapshot; blocking further runs.")
    if not teardown_confirmed:
        raise SafeRunError("Colab VM teardown unconfirmed; blocking further runs.")
    if after["active_assignments"] > before["active_assignments"]:
        raise SafeRunError(
            f"Leaked Colab reservation detected: active_assignments {before['active_assignments']} -> "
            f"{after['active_assignments']}"
        )
    cu_delta = round(float(before["balance_cu"]) - float(after["balance_cu"]), 4)
    if cu_delta < -1e-6:
        raise SafeRunError(f"Invalid negative CU delta ({cu_delta}); metering untrusted.")
    if cu_delta > max_cu_budget + 1e-6:
        raise SafeRunError(
            f"Measured CU burn {cu_delta:.4f} exceeded max_cu_budget={max_cu_budget:.4f}"
        )
    return {
        "before": before,
        "after": after,
        "measured_cu_delta": cu_delta,
        "teardown_confirmed": True,
        "reservation_reconciled": True,
    }


def validate_safe_run_args(
    *,
    run_id: str,
    gpu: str,
    fallback_gpu: str,
    allow_expensive: bool,
    max_wall_seconds: int,
    idle_timeout_seconds: int,
    max_cu_budget: float,
    dry_run: bool,
    allow_colab_spend: bool,
    stop_flag_path: Path,
    ledger_path: Path,
) -> dict[str, Any]:
    """Validate all F1 execution parameters before allocating or simulating compute."""
    if not run_id.strip():
        raise SafeRunError("Non-empty one-use --run-id is mandatory.")
    if ledger_path.exists():
        for line in ledger_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            entry = json.loads(line)
            if entry.get("run_id") == run_id:
                raise SafeRunError(f"One-use run_id {run_id!r} was already consumed.")
            if entry.get("blocked_due_to_unknown_teardown", False):
                raise SafeRunError(
                    f"Ledger blocked by unresolved teardown/metering on run {entry.get('run_id')!r}."
                )

    primary = gpu.strip().upper()
    fallback = fallback_gpu.strip().upper() if fallback_gpu.strip() else ""
    for candidate in (primary, *([fallback] if fallback else [])):
        if candidate not in SAFE_GPUS and candidate not in EXPENSIVE_GPUS:
            raise SafeRunError(f"Unsupported GPU {candidate!r}")
        if candidate in EXPENSIVE_GPUS and not allow_expensive:
            raise SafeRunError(f"GPU {candidate!r} requires --allow-expensive.")

    if not (0 < max_wall_seconds <= MAX_WALL_SECONDS_CEILING):
        raise SafeRunError(f"max_wall_seconds={max_wall_seconds} must be in (0, 7200].")
    if idle_timeout_seconds <= 0:
        raise SafeRunError("idle_timeout_seconds must be > 0.")
    if max_cu_budget <= 0:
        raise SafeRunError("max_cu_budget must be > 0.")

    worst_cu = estimate_worst_case_cu(primary, max_wall_seconds, fallback)
    if worst_cu > max_cu_budget:
        raise SafeRunError(
            f"Worst-case CU {worst_cu:.4f} exceeds max_cu_budget={max_cu_budget:.4f}."
        )

    if stop_flag_path.exists() and not dry_run:
        raise SystemExit(5)

    if not dry_run and not allow_colab_spend:
        raise SafeRunError("Live Colab run refused without --allow-colab-spend.")

    return {
        "run_id": run_id,
        "gpu": primary,
        "fallback_gpu": fallback,
        "max_wall_seconds": max_wall_seconds,
        "idle_timeout_seconds": idle_timeout_seconds,
        "max_cu_budget": max_cu_budget,
        "conservative_worst_case_cu": worst_cu,
        "mode": "DRY_RUN_0_CU" if dry_run else "LIVE_COLAB",
        "validated_at_utc": datetime.now(timezone.utc).isoformat(),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Guarded Google Colab runner (F1 compliant)")
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--gpu", default="L4")
    ap.add_argument("--fallback-gpu", default="T4")
    ap.add_argument("--allow-expensive", action="store_true")
    ap.add_argument("--max-wall-seconds", type=int, default=1200)
    ap.add_argument("--timeout", type=int, default=300)
    ap.add_argument("--max-cu-budget", type=float, default=1.0)
    ap.add_argument("--min-cu-balance", type=float, default=500.0)
    ap.add_argument("--dry-run", action="store_true", default=False)
    ap.add_argument("--allow-colab-spend", action="store_true", default=False)
    ap.add_argument(
        "--stop-flag",
        default=str(Path.home() / ".mira" / "STOP_INGEST"),
    )
    ap.add_argument(
        "--ledger-path",
        default=str(Path.home() / ".config" / "mira-voice" / "safe_run_ledger.jsonl"),
    )
    ap.add_argument("worker_cmd", nargs=argparse.REMAINDER)
    args = ap.parse_args(argv)

    worker = [tok for tok in args.worker_cmd if tok != "--"]
    if not worker:
        raise SafeRunError("A non-empty worker command after '--' is required.")

    summary = validate_safe_run_args(
        run_id=args.run_id,
        gpu=args.gpu,
        fallback_gpu=args.fallback_gpu,
        allow_expensive=args.allow_expensive,
        max_wall_seconds=args.max_wall_seconds,
        idle_timeout_seconds=args.timeout,
        max_cu_budget=args.max_cu_budget,
        dry_run=args.dry_run,
        allow_colab_spend=args.allow_colab_spend,
        stop_flag_path=Path(args.stop_flag),
        ledger_path=Path(args.ledger_path),
    )
    if args.dry_run:
        summary["worker_cmd"] = worker
        sys.stdout.write(json.dumps(summary, indent=2, sort_keys=True) + "\n")
        return 0

    # Live Colab invocation is intentionally not authorized in local-only mode.
    proc = subprocess.run(
        ["colab", "usage"], text=True, capture_output=True, timeout=30, check=True
    )
    before = parse_colab_usage_output(proc.stdout + "\n" + proc.stderr)
    if before["balance_cu"] < args.min_cu_balance:
        raise SafeRunError(
            f"Colab balance {before['balance_cu']} below floor {args.min_cu_balance}"
        )
    raise SafeRunError("Live Colab VM provisioning remains locked until explicitly unlocked.")


if __name__ == "__main__":
    raise SystemExit(main())
