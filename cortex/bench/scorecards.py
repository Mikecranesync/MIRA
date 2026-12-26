"""Aggregate-only scorecard loader and sealed-holdout path guard for FactoryLM Cortex.

STRICT POLICY:
- NEVER read, open, parse, or expose any sealed holdout files
  (`holdout_100_sealed`, `holdout_100_questions.json`,
  `holdout_100_answer_key.sealed.json`, `unseen_30*`).
- ONLY aggregate metrics are extracted from reference `scorecard.json` files;
  per-question correctness arrays and failure details are stripped.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any, Sequence

SEALED_PATH_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"sealed", re.IGNORECASE),
    re.compile(r"holdout_100_questions", re.IGNORECASE),
    re.compile(r"holdout_100_answer_key", re.IGNORECASE),
    re.compile(r"unseen_30", re.IGNORECASE),
)

REFERENCE_GLOBS: tuple[tuple[str, str], ...] = (
    (
        "exp1-day0-repro",
        ".planning/competitive-advantage-v2/option-a-live/exp1-day0-repro/*/scorecard.json",
    ),
    (
        "exp2-4arm-budget",
        ".planning/competitive-advantage-v2/option-a-live/exp2-4arm-budget/*/scorecard.json",
    ),
    (
        "track2-stage3",
        ".planning/competitive-advantage-v2/track2-work/stage3_eval_*/*/scorecard.json",
    ),
)

LOCAL_RESULT_DIRS: tuple[str, ...] = (
    "cortex/bench/results",
    ".planning/cortex-bench-results",
)

COMPUTE_RECEIPT_DEFAULT: dict[str, float] = {
    "track2_ceiling_cu": 20.0,
    "track2_prior_cu": 8.85,
    "cortex_mission_cu": 0.0,
    "local_inference_cost_usd": 0.0,
}

HOLDOUT_POLICY = "sealed_never_exposed"

_AGGREGATE_ARM_FIELDS: tuple[str, ...] = (
    "arm",
    "arm_name",
    "total_cases",
    "correct",
    "accuracy_pct",
    "accuracy_wilson_95_ci_pct",
    "citation_validity_pct",
    "citation_claims_valid",
    "citation_claims_checked",
    "critical_safety_failures",
    "unnecessary_refusals",
    "unnecessary_refusal_rate_pct",
    "unsupported_claims_cases",
    "unsupported_claims_rate_pct",
    "latency_mean_ms",
    "latency_p50_ms",
    "latency_p95_ms",
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "total_cost_usd",
    "cost_per_correct_answer_usd",
    "total_mcp_tool_calls",
    "retrieval_success_rate_pct",
    "by_category",
)


def guard_non_sealed_path(path: str | Path) -> Path:
    """Validate that a filesystem path does not reference any sealed holdout artifact.

    Raises ``PermissionError`` if the raw path, any component, or the resolved path
    matches any forbidden sealed holdout pattern.
    """
    raw_str = str(path)
    p = Path(path)
    candidates = [raw_str, p.as_posix(), *p.parts]
    try:
        resolved = p.resolve(strict=False)
        candidates.append(str(resolved))
        candidates.extend(resolved.parts)
    except OSError:
        pass

    for candidate in candidates:
        for pattern in SEALED_PATH_PATTERNS:
            if pattern.search(candidate):
                raise PermissionError(
                    f"Access denied to sealed holdout path matching '{pattern.pattern}': {raw_str}"
                )
    return p


def _safe_load_json(path: str | Path) -> dict[str, Any]:
    """Guard and load a JSON object from disk."""
    safe_path = guard_non_sealed_path(path)
    with safe_path.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in {safe_path}, got {type(data).__name__}")
    return data


def _discover_default_roots() -> list[Path]:
    """Return ordered candidate repo roots (worktree root, git common root, env override)."""
    roots: list[Path] = []

    env_root = os.environ.get("MIRA_PLANNING_ROOT")
    if env_root:
        roots.append(Path(env_root))

    repo_root = Path(__file__).resolve().parents[2]
    roots.append(repo_root)

    # If running inside a git worktree, `.git` is a file pointing to
    # `<main-repo>/.git/worktrees/<name>`. Resolve `<main-repo>` so gitignored
    # `.planning/` benchmark scorecards remain discoverable without hardcoding.
    dot_git = repo_root / ".git"
    if dot_git.is_file():
        try:
            text = dot_git.read_text(encoding="utf-8").strip()
            if text.startswith("gitdir:"):
                gitdir = Path(text.split("gitdir:", 1)[1].strip())
                if not gitdir.is_absolute():
                    gitdir = (repo_root / gitdir).resolve()
                # <main-repo>/.git/worktrees/<worktree-name> -> parents[2] is <main-repo>
                if gitdir.parent.name == "worktrees" and gitdir.parent.parent.name == ".git":
                    main_repo = gitdir.parent.parent.parent
                    if main_repo not in roots:
                        roots.append(main_repo)
        except OSError:
            pass

    deduped: list[Path] = []
    seen: set[Path] = set()
    for r in roots:
        try:
            key = r.resolve(strict=False)
        except OSError:
            key = r
        if key not in seen:
            seen.add(key)
            deduped.append(r)
    return deduped


def _extract_aggregate_arm(
    raw_arm: dict[str, Any], default_arm: str, default_name: str
) -> dict[str, Any]:
    """Copy only aggregate fields from an arm dictionary."""
    out: dict[str, Any] = {}
    for key in _AGGREGATE_ARM_FIELDS:
        if key in raw_arm:
            out[key] = raw_arm[key]
    out.setdefault("arm", default_arm)
    out.setdefault("arm_name", default_name)
    return out


def _normalize_reference_scorecard(
    raw: dict[str, Any],
    *,
    experiment: str,
    source_path: Path,
    root: Path,
) -> dict[str, Any]:
    """Normalize v1 and v2 aggregate scorecards into one clean schema without per-question data."""
    arms: dict[str, dict[str, Any]] = {}

    if isinstance(raw.get("arms"), dict):
        for arm_key, arm_val in raw["arms"].items():
            if isinstance(arm_val, dict):
                arms[str(arm_key)] = _extract_aggregate_arm(
                    arm_val,
                    default_arm=str(arm_key),
                    default_name=str(arm_val.get("arm_name", arm_key)),
                )
    else:
        # Schema v1 (`exp1-day0-repro`): arm_a_standalone & arm_b_factorylm_mcp
        if isinstance(raw.get("arm_a_standalone"), dict):
            arms["A"] = _extract_aggregate_arm(
                raw["arm_a_standalone"],
                default_arm="A",
                default_name="ai_alone",
            )
        if isinstance(raw.get("arm_b_factorylm_mcp"), dict):
            arms["D"] = _extract_aggregate_arm(
                raw["arm_b_factorylm_mcp"],
                default_arm="D",
                default_name="factorylm_mcp",
            )

    best_arm: str | None = None
    best_acc = -1.0
    for arm_key, arm_data in arms.items():
        acc = arm_data.get("accuracy_pct")
        if isinstance(acc, (int, float)) and float(acc) > best_acc:
            best_acc = float(acc)
            best_arm = arm_key

    try:
        rel_source = source_path.relative_to(root).as_posix()
    except ValueError:
        rel_source = source_path.name

    record: dict[str, Any] = {
        "experiment": experiment,
        "schema_version": raw.get("schema_version", "unknown"),
        "model": raw.get("model", source_path.parent.name),
        "provider": raw.get("provider", "unknown"),
        "model_slot": raw.get("model_slot"),
        "cases_evaluated": raw.get("cases_evaluated"),
        "arms": arms,
        "best_arm": best_arm,
        "best_accuracy_pct": best_acc if best_arm is not None else None,
        "standalone_accuracy_pct": (arms["A"].get("accuracy_pct") if "A" in arms else None),
        "source_path": rel_source,
        "reference_only": True,
    }

    if isinstance(raw.get("kg_incremental_lift_E_vs_D"), dict):
        record["kg_incremental_lift_E_vs_D"] = raw["kg_incremental_lift_E_vs_D"]

    return record


def get_reference_scorecards(
    search_roots: Sequence[Path] | None = None,
) -> list[dict[str, Any]]:
    """Read aggregate-only reference ``scorecard.json`` files from benchmark artifacts on disk."""
    roots = list(search_roots) if search_roots is not None else _discover_default_roots()
    results: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str, str]] = set()

    for root in roots:
        if not root.exists():
            continue
        for experiment, pattern in REFERENCE_GLOBS:
            for path in sorted(root.glob(pattern)):
                if not path.is_file():
                    continue
                # Enforce sealed guard before touching file
                guard_non_sealed_path(path)
                try:
                    raw = _safe_load_json(path)
                except (OSError, ValueError, json.JSONDecodeError):
                    continue

                stage_dir = path.parent.parent.name
                exp_label = (
                    f"{experiment}/{stage_dir}" if experiment == "track2-stage3" else experiment
                )
                model_name = str(raw.get("model", path.parent.name))
                dedupe_key = (exp_label, model_name, str(raw.get("cases_evaluated", "")))
                if dedupe_key in seen_keys:
                    continue
                seen_keys.add(dedupe_key)

                results.append(
                    _normalize_reference_scorecard(
                        raw,
                        experiment=exp_label,
                        source_path=path,
                        root=root,
                    )
                )

    results.sort(key=lambda r: (str(r["experiment"]), str(r["model"])))
    return results


def get_local_runs(
    search_roots: Sequence[Path] | None = None,
) -> list[dict[str, Any]]:
    """Read local Cortex benchmark/ablation JSON outputs from results directories."""
    roots = list(search_roots) if search_roots is not None else _discover_default_roots()
    runs: list[dict[str, Any]] = []
    seen_files: set[Path] = set()

    for root in roots:
        if not root.exists():
            continue
        for rel_dir in LOCAL_RESULT_DIRS:
            result_dir = root / rel_dir
            if not result_dir.is_dir():
                continue
            for path in sorted(result_dir.glob("*.json")):
                if not path.is_file():
                    continue
                resolved = path.resolve(strict=False)
                if resolved in seen_files:
                    continue
                seen_files.add(resolved)
                guard_non_sealed_path(path)
                try:
                    data = _safe_load_json(path)
                except (OSError, ValueError, json.JSONDecodeError):
                    continue

                try:
                    rel_source = path.relative_to(root).as_posix()
                except ValueError:
                    rel_source = path.name

                run_entry = dict(data)
                run_entry.setdefault("source_path", rel_source)
                runs.append(run_entry)

    runs.sort(
        key=lambda r: str(r.get("timestamp_utc") or r.get("source_path") or ""),
        reverse=True,
    )
    return runs


def _extract_latest_ablation_summary(local_runs: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Return the most recent local ablation summary if present."""
    for run in local_runs:
        if isinstance(run.get("ablation_summary"), dict):
            return run["ablation_summary"]
        if isinstance(run.get("component_deltas"), dict) and isinstance(run.get("arms"), dict):
            return {
                "run_id": run.get("run_id"),
                "model": run.get("model"),
                "cases_count": run.get("cases_count"),
                "arms": run.get("arms"),
                "component_deltas": run.get("component_deltas"),
            }
    return None


def get_benchmark_payload(
    search_roots: Sequence[Path] | None = None,
) -> dict[str, Any]:
    """Return the complete benchmark & scorecard payload for ``GET /api/bench/scorecards``."""
    reference_models = get_reference_scorecards(search_roots=search_roots)
    local_runs = get_local_runs(search_roots=search_roots)
    ablation_summary = _extract_latest_ablation_summary(local_runs)

    return {
        "reference_models": reference_models,
        "local_runs": local_runs,
        "ablation_summary": ablation_summary,
        "compute_receipt": dict(COMPUTE_RECEIPT_DEFAULT),
        "holdout_policy": HOLDOUT_POLICY,
    }
