"""Statistical Sample Sizing, Grouped Slice Accounting & Exact Binomial Bounds (Spec v1.1 F6).

Implements NIST exact one-sided binomial upper confidence limits (Clopper-Pearson):
- For k = 0 failures in n independent Bernoulli trials: `p_upper = 1 - alpha**(1 / n)`.
- For k > 0 failures in n independent Bernoulli trials: exact root `p_upper` satisfying
  `sum_{j=0..k} comb(n, j) * p**j * (1 - p)**(n - j) == alpha`.

Enforces pre-registered sample size (no dynamic stopping/extension), strictly one primary
designated pause per independent conversation/recording for the primary cutoff bound,
grouped diagnostic separation for repeated scripts/SNR variants, and per-slice reporting.
"""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass
from typing import Any


class StatisticalSizingError(ValueError):
    """Raised when sampling assumptions, denominators, or stopping rules are violated."""


@dataclass(frozen=True)
class PauseObservation:
    """Single pause-handling observation from synthetic acoustic or telephone evaluation."""

    observation_id: str
    conversation_id: str
    recording_source_id: str
    script_family_id: str
    speaker_id: str
    scenario_id: str
    snr_db: int
    code_family: str
    provider: str
    is_designated_primary_pause: bool
    eligible_within_turn_pause: bool
    false_cutoff_occurred: bool | None  # None = missing observation


@dataclass(frozen=True)
class PreRegisteredSamplingFrame:
    """Frozen sampling plan registered before observing trial outcomes."""

    plan_id: str
    planned_independent_trials: int
    alpha: float = 0.05
    target_upper_bound: float = 0.03


@dataclass(frozen=True)
class CutoffSizingReport:
    """Statistical verdict, exact one-sided upper bound, and slice diagnostics for F6."""

    n_independent: int
    k_failures: int
    missing_primary_observations: int
    grouped_diagnostic_count: int
    one_sided_95_upper_bound: float | None
    decision: (
        str  # "MEETS_BOUND_IF_ASSUMPTIONS_HOLD" | "INSUFFICIENT" | "HOLD" | "REJECT_STOPPING_RULE"
    )
    reasons: tuple[str, ...]
    slice_counts: dict[str, dict[str, dict[str, int]]]
    worst_slices: tuple[dict[str, Any], ...]


def binomial_cdf(k: int, n: int, p: float) -> float:
    """Exact cumulative probability P(X <= k) for X ~ Binomial(n, p)."""
    if p <= 0.0:
        return 1.0
    if p >= 1.0:
        return 1.0 if k >= n else 0.0
    total = 0.0
    for j in range(0, k + 1):
        total += math.comb(n, j) * (p**j) * ((1.0 - p) ** (n - j))
    return min(1.0, max(0.0, total))


def exact_one_sided_binomial_upper_bound(k: int, n: int, *, alpha: float = 0.05) -> float:
    """NIST / Clopper-Pearson exact one-sided `(1 - alpha)` upper bound on failure probability."""
    if n <= 0:
        raise StatisticalSizingError(f"Number of independent trials n must be > 0, got {n}")
    if k < 0 or k > n:
        raise StatisticalSizingError(f"Failure count k={k} out of range [0, {n}]")
    if not (0.0 < alpha < 1.0):
        raise StatisticalSizingError(f"alpha={alpha} must be in (0, 1)")
    if k == n:
        return 1.0
    if k == 0:
        return 1.0 - (alpha ** (1.0 / float(n)))

    lo = float(k) / float(n)
    hi = 1.0
    for _ in range(96):
        mid = 0.5 * (lo + hi)
        if binomial_cdf(k, n, mid) > alpha:
            lo = mid
        else:
            hi = mid
    return hi


def evaluate_cutoff_sample(
    frame: PreRegisteredSamplingFrame,
    observations: list[PauseObservation],
) -> CutoffSizingReport:
    """Evaluate pause cutoff trials under F6 independence, stopping, and binomial bound rules."""
    if frame.planned_independent_trials <= 0:
        raise StatisticalSizingError("planned_independent_trials must be > 0")

    primary = [
        obs
        for obs in observations
        if obs.is_designated_primary_pause and obs.eligible_within_turn_pause
    ]
    grouped_diag = [obs for obs in observations if not obs.is_designated_primary_pause]

    # Slice accounting across all observations (primary + grouped diagnostics)
    slice_axes = ("speaker_id", "scenario_id", "snr_db", "code_family", "provider")
    slice_counts: dict[str, dict[str, dict[str, int]]] = {axis: {} for axis in slice_axes}
    slice_fail_rates: list[dict[str, Any]] = []

    for axis in slice_axes:
        grouped_by_val: dict[str, list[PauseObservation]] = defaultdict(list)
        for obs in observations:
            if not obs.eligible_within_turn_pause:
                continue
            grouped_by_val[str(getattr(obs, axis))].append(obs)
        for key_val, items in sorted(grouped_by_val.items()):
            n_val = len(items)
            missing_val = sum(1 for x in items if x.false_cutoff_occurred is None)
            fail_val = sum(1 for x in items if x.false_cutoff_occurred is True)
            slice_counts[axis][key_val] = {
                "eligible": n_val,
                "failures": fail_val,
                "missing": missing_val,
            }
            observed_n = n_val - missing_val
            rate = (fail_val / observed_n) if observed_n > 0 else 1.0
            slice_fail_rates.append(
                {
                    "axis": axis,
                    "slice": key_val,
                    "eligible": n_val,
                    "failures": fail_val,
                    "missing": missing_val,
                    "observed_failure_rate": round(rate, 6),
                }
            )

    worst_slices = tuple(
        sorted(
            slice_fail_rates,
            key=lambda row: (
                -row["observed_failure_rate"],
                -row["missing"],
                row["axis"],
                row["slice"],
            ),
        )[:5]
    )

    missing_primary = sum(1 for obs in primary if obs.false_cutoff_occurred is None)

    # Check independence: each primary trial must come from a unique conversation,
    # unique recording source, and unique script family.
    seen_convs: set[str] = set()
    seen_recordings: set[str] = set()
    seen_scripts: set[str] = set()
    independence_violations: list[str] = []
    for obs in primary:
        if obs.conversation_id in seen_convs:
            independence_violations.append(
                f"Duplicate primary pause in conversation_id={obs.conversation_id!r}"
            )
        if obs.recording_source_id in seen_recordings:
            independence_violations.append(
                f"Repeated recording_source_id={obs.recording_source_id!r} violates independent Bernoulli assumption"
            )
        if obs.script_family_id in seen_scripts:
            independence_violations.append(
                f"Correlated script_family_id={obs.script_family_id!r} pooled into primary binomial sample"
            )
        seen_convs.add(obs.conversation_id)
        seen_recordings.add(obs.recording_source_id)
        seen_scripts.add(obs.script_family_id)

    if independence_violations:
        return CutoffSizingReport(
            n_independent=len(primary),
            k_failures=sum(1 for obs in primary if obs.false_cutoff_occurred is True),
            missing_primary_observations=missing_primary,
            grouped_diagnostic_count=len(grouped_diag),
            one_sided_95_upper_bound=None,
            decision="HOLD",
            reasons=tuple(independence_violations[:5]),
            slice_counts=slice_counts,
            worst_slices=worst_slices,
        )

    if missing_primary > 0:
        return CutoffSizingReport(
            n_independent=len(primary),
            k_failures=sum(1 for obs in primary if obs.false_cutoff_occurred is True),
            missing_primary_observations=missing_primary,
            grouped_diagnostic_count=len(grouped_diag),
            one_sided_95_upper_bound=None,
            decision="HOLD",
            reasons=(
                f"{missing_primary} primary pause observations missing; coverage incomplete.",
            ),
            slice_counts=slice_counts,
            worst_slices=worst_slices,
        )

    # Dynamic sample extension ("extend until passing") or partial run check
    if len(primary) > frame.planned_independent_trials:
        return CutoffSizingReport(
            n_independent=len(primary),
            k_failures=sum(1 for obs in primary if obs.false_cutoff_occurred is True),
            missing_primary_observations=0,
            grouped_diagnostic_count=len(grouped_diag),
            one_sided_95_upper_bound=None,
            decision="REJECT_STOPPING_RULE",
            reasons=(
                f"Observed {len(primary)} primary trials > pre-registered {frame.planned_independent_trials} "
                "(run extension / optional stopping prohibited).",
            ),
            slice_counts=slice_counts,
            worst_slices=worst_slices,
        )

    if len(primary) < frame.planned_independent_trials:
        return CutoffSizingReport(
            n_independent=len(primary),
            k_failures=sum(1 for obs in primary if obs.false_cutoff_occurred is True),
            missing_primary_observations=0,
            grouped_diagnostic_count=len(grouped_diag),
            one_sided_95_upper_bound=None,
            decision="HOLD",
            reasons=(
                f"Partial run: {len(primary)}/{frame.planned_independent_trials} pre-registered trials completed.",
            ),
            slice_counts=slice_counts,
            worst_slices=worst_slices,
        )

    k_fail = sum(1 for obs in primary if obs.false_cutoff_occurred is True)
    upper = exact_one_sided_binomial_upper_bound(k_fail, len(primary), alpha=frame.alpha)

    if upper < frame.target_upper_bound:
        return CutoffSizingReport(
            n_independent=len(primary),
            k_failures=k_fail,
            missing_primary_observations=0,
            grouped_diagnostic_count=len(grouped_diag),
            one_sided_95_upper_bound=upper,
            decision="MEETS_BOUND_IF_ASSUMPTIONS_HOLD",
            reasons=(
                f"One-sided {int((1.0 - frame.alpha) * 100)}% upper bound {upper:.6f} < {frame.target_upper_bound:.4f} "
                f"({k_fail}/{len(primary)} failures).",
            ),
            slice_counts=slice_counts,
            worst_slices=worst_slices,
        )

    return CutoffSizingReport(
        n_independent=len(primary),
        k_failures=k_fail,
        missing_primary_observations=0,
        grouped_diagnostic_count=len(grouped_diag),
        one_sided_95_upper_bound=upper,
        decision="INSUFFICIENT",
        reasons=(
            f"One-sided {int((1.0 - frame.alpha) * 100)}% upper bound {upper:.6f} >= {frame.target_upper_bound:.4f} "
            f"({k_fail}/{len(primary)} failures).",
        ),
        slice_counts=slice_counts,
        worst_slices=worst_slices,
    )
