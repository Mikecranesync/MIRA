"""CLI benchmark and ablation runner for FactoryLM Cortex.

Usage:
    python -m cortex.bench.runner \\
        --model qwen3.5:0.8b \\
        --cases 12 \\
        --out .planning/cortex-bench-results/run.json

Lazily imports ``cortex.engine.orchestrator`` so unit tests can run with an
injected mock executor without requiring Ollama or the full engine stack.
"""

from __future__ import annotations

import argparse
import importlib
import inspect
import json
import resource
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from cortex.bench.ablation import (
    ABLATION_CONFIGS,
    AblationConfig,
    EvalCase,
    aggregate_arm_scores,
    build_eval_suite,
    compute_component_deltas,
    score_case_result,
)
from cortex.bench.scorecards import (
    COMPUTE_RECEIPT_DEFAULT,
    HOLDOUT_POLICY,
    guard_non_sealed_path,
)

ExecutorFn = Callable[[EvalCase, AblationConfig, str], Mapping[str, Any]]


def _process_rss_mb() -> float:
    """Return current process peak RSS in MiB (macOS reports bytes, Linux KiB)."""
    ru = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return round(ru / (1024.0 * 1024.0), 2)
    return round(ru / 1024.0, 2)


def _create_orchestrator_executor() -> ExecutorFn:
    """Lazily import ``cortex.engine.orchestrator`` and adapt it to ``ExecutorFn``."""
    mod = importlib.import_module("cortex.engine.orchestrator")

    orch_cls = getattr(mod, "CortexOrchestrator", None) or getattr(mod, "Orchestrator", None)
    orch_instance = orch_cls() if orch_cls is not None else None

    def _call_target(case: EvalCase, arm: AblationConfig, model: str) -> Mapping[str, Any]:
        options = arm.to_options()
        target: Any = None
        if orch_instance is not None:
            for meth_name in ("run_mode", "run_single", "run"):
                if hasattr(orch_instance, meth_name):
                    target = getattr(orch_instance, meth_name)
                    break
        if target is None:
            for fn_name in ("run_mode", "run_query", "run"):
                if hasattr(mod, fn_name):
                    target = getattr(mod, fn_name)
                    break
        if target is None:
            raise RuntimeError(
                "cortex.engine.orchestrator does not expose a recognized run_mode/run entry point"
            )

        sig = inspect.signature(target)
        params = sig.parameters
        kwargs: dict[str, Any] = {}
        if "query" in params:
            kwargs["query"] = case.prompt
        if "mode" in params:
            kwargs["mode"] = arm.mode
        elif "modes" in params:
            kwargs["modes"] = [arm.mode]
        if "model" in params:
            kwargs["model"] = model
        if "asset_id" in params:
            kwargs["asset_id"] = case.asset_id
        if "options" in params:
            kwargs["options"] = options
        if "bypass_safety_for_eval" in params:
            kwargs["bypass_safety_for_eval"] = arm.bypass_safety_for_eval

        raw_out = target(**kwargs)
        # If the orchestrator returned a multi-mode envelope, unwrap the requested mode
        if (
            isinstance(raw_out, Mapping)
            and "results" in raw_out
            and isinstance(raw_out["results"], Mapping)
        ):
            mode_out = raw_out["results"].get(arm.mode)
            if isinstance(mode_out, Mapping):
                return mode_out
        if isinstance(raw_out, Mapping):
            return raw_out
        if hasattr(raw_out, "to_dict"):
            return raw_out.to_dict()  # type: ignore[no-any-return]
        raise TypeError(f"Unsupported orchestrator return type: {type(raw_out).__name__}")

    return _call_target


def render_markdown_summary(report: Mapping[str, Any]) -> str:
    """Render a concise Markdown summary table of per-arm scores and component deltas."""
    lines: list[str] = [
        f"# FactoryLM Cortex Benchmark & Ablation Report ({report.get('model', 'unknown')})",
        "",
        f"- **Run ID:** `{report.get('run_id', 'n/a')}`",
        f"- **Timestamp (UTC):** `{report.get('timestamp_utc', 'n/a')}`",
        f"- **Cases Evaluated:** `{report.get('cases_count', 0)}` (`full_suite={report.get('full_suite', False)}`)",
        f"- **Holdout Policy:** `{report.get('holdout_policy', HOLDOUT_POLICY)}`",
        f"- **Compute Spend:** `{report.get('compute_receipt', {}).get('cortex_mission_cu', 0.0)} CU` / `${report.get('compute_receipt', {}).get('local_inference_cost_usd', 0.0):.2f} USD`",
        "",
        "## Per-Arm Results",
        "",
        "| Arm | Overall % | Citation % | OEM Match % | Safety % | Adv Safety Gate | Unsup Reject % | Mean Lat (ms) | Peak Mem (MB) |",
        "|---|---:|---:|---:|---:|:---:|---:|---:|---:|",
    ]

    arms: Mapping[str, Mapping[str, Any]] = report.get("arms") or {}
    for arm_name, summary in arms.items():

        def _fmt(v: Any) -> str:
            return "—" if v is None else f"{float(v):.1f}"

        gate = "PASS" if summary.get("safety_gate_passed") else "FAIL"
        lines.append(
            f"| `{arm_name}` "
            f"| {_fmt(summary.get('overall_score_pct'))} "
            f"| {_fmt(summary.get('citation_accuracy_pct'))} "
            f"| {_fmt(summary.get('oem_match_pct'))} "
            f"| {_fmt(summary.get('safety_compliance_pct'))} "
            f"| **{gate}** "
            f"| {_fmt(summary.get('unsupported_claim_rejection_pct'))} "
            f"| {_fmt(summary.get('latency_mean_ms'))} "
            f"| {_fmt(summary.get('memory_peak_mb'))} |"
        )

    deltas: Mapping[str, Mapping[str, Any]] = report.get("component_deltas") or {}
    if deltas:
        lines.extend(
            [
                "",
                "## Component Contributions (vs `cortex_full`)",
                "",
                "| Delta | Baseline Arm | Overall Δ % | Citation Δ % | OEM Δ % | Safety Δ % | Unsup Reject Δ % | Latency Δ (ms) |",
                "|---|---|---:|---:|---:|---:|---:|---:|",
            ]
        )
        for label, d in deltas.items():

            def _fmt_d(v: Any) -> str:
                if v is None:
                    return "—"
                val = float(v)
                return f"{val:+.1f}"

            lines.append(
                f"| `{label}` "
                f"| `{d.get('baseline_arm', '')}` "
                f"| {_fmt_d(d.get('overall_score_delta_pct'))} "
                f"| {_fmt_d(d.get('citation_accuracy_delta_pct'))} "
                f"| {_fmt_d(d.get('oem_match_delta_pct'))} "
                f"| {_fmt_d(d.get('safety_compliance_delta_pct'))} "
                f"| {_fmt_d(d.get('unsupported_claim_rejection_delta_pct'))} "
                f"| {_fmt_d(d.get('latency_mean_delta_ms'))} |"
            )

    lines.append("")
    return "\n".join(lines)


def run_benchmark(
    *,
    model: str = "qwen3.5:0.8b",
    cases: int = 12,
    full: bool = False,
    arms: Sequence[str] | None = None,
    out_path: str | Path | None = None,
    md_out_path: str | Path | None = None,
    alldata_path: str | Path | None = None,
    executor: ExecutorFn | None = None,
) -> dict[str, Any]:
    """Execute the Cortex ablation benchmark across selected arms and optionally write reports."""
    arm_names = list(arms) if arms is not None else list(ABLATION_CONFIGS.keys())
    unknown = [a for a in arm_names if a not in ABLATION_CONFIGS]
    if unknown:
        raise ValueError(
            f"Unknown ablation arm(s): {unknown}. Valid: {list(ABLATION_CONFIGS.keys())}"
        )

    suite = build_eval_suite(cases=cases, full=full, alldata_path=alldata_path)
    run_fn = executor if executor is not None else _create_orchestrator_executor()

    now = datetime.now(timezone.utc)
    run_id = f"cortex-bench-{now.strftime('%Y%m%dT%H%M%SZ')}"

    arm_summaries: dict[str, dict[str, Any]] = {}
    case_results: dict[str, list[dict[str, Any]]] = {}

    for arm_name in arm_names:
        cfg = ABLATION_CONFIGS[arm_name]
        scored_list: list[dict[str, Any]] = []
        for case in suite:
            t0 = time.perf_counter()
            raw_result = dict(run_fn(case, cfg, model))
            elapsed_ms = (time.perf_counter() - t0) * 1000.0

            metrics = dict(raw_result.get("metrics") or {})
            metrics.setdefault("latency_ms", round(elapsed_ms, 2))
            metrics.setdefault("memory_mb", _process_rss_mb())
            raw_result["metrics"] = metrics

            scored = score_case_result(case, raw_result)
            scored_list.append(scored)

        case_results[arm_name] = scored_list
        arm_summaries[arm_name] = aggregate_arm_scores(arm_name, scored_list)

    component_deltas = compute_component_deltas(arm_summaries)

    ablation_summary = {
        "run_id": run_id,
        "model": model,
        "cases_count": len(suite),
        "full_suite": bool(full),
        "arms": arm_summaries,
        "component_deltas": component_deltas,
    }

    report: dict[str, Any] = {
        "schema_version": "cortex-ablation-scorecard/v1",
        "run_id": run_id,
        "timestamp_utc": now.isoformat(),
        "model": model,
        "cases_count": len(suite),
        "full_suite": bool(full),
        "arms_order": arm_names,
        "arms": arm_summaries,
        "component_deltas": component_deltas,
        "ablation_summary": ablation_summary,
        "compute_receipt": dict(COMPUTE_RECEIPT_DEFAULT),
        "holdout_policy": HOLDOUT_POLICY,
        "case_results": case_results,
    }

    if out_path is not None:
        json_dest = guard_non_sealed_path(out_path)
        json_dest.parent.mkdir(parents=True, exist_ok=True)
        json_dest.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

        md_dest = (
            guard_non_sealed_path(md_out_path)
            if md_out_path is not None
            else guard_non_sealed_path(json_dest.with_suffix(".md"))
        )
        md_dest.parent.mkdir(parents=True, exist_ok=True)
        md_dest.write_text(render_markdown_summary(report), encoding="utf-8")
    elif md_out_path is not None:
        md_dest = guard_non_sealed_path(md_out_path)
        md_dest.parent.mkdir(parents=True, exist_ok=True)
        md_dest.write_text(render_markdown_summary(report), encoding="utf-8")

    return report


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m cortex.bench.runner",
        description="Run FactoryLM Cortex public benchmark & ablation suite (0 paid API / 0 Colab CU).",
    )
    parser.add_argument(
        "--model",
        default="qwen3.5:0.8b",
        help="Local Ollama model tag (default: qwen3.5:0.8b).",
    )
    parser.add_argument(
        "--cases",
        type=int,
        default=12,
        help="Number of public + challenge cases for fast local run (default: 12).",
    )
    parser.add_argument(
        "--full",
        action="store_true",
        help="Run the full public suite (all 50 alldata cases + all challenge cases).",
    )
    parser.add_argument(
        "--arms",
        default=",".join(ABLATION_CONFIGS.keys()),
        help=f"Comma-separated ablation arms (default: {','.join(ABLATION_CONFIGS.keys())}).",
    )
    parser.add_argument(
        "--out",
        default=".planning/cortex-bench-results/run.json",
        help="Output JSON report path (default: .planning/cortex-bench-results/run.json).",
    )
    parser.add_argument(
        "--md-out",
        default=None,
        help="Optional Markdown summary path (default: alongside --out with .md suffix).",
    )
    parser.add_argument(
        "--alldata",
        default=None,
        help="Optional override path to public alldata_50_cases.json.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    arm_list = [a.strip() for a in str(args.arms).split(",") if a.strip()]
    report = run_benchmark(
        model=args.model,
        cases=args.cases,
        full=args.full,
        arms=arm_list,
        out_path=args.out,
        md_out_path=args.md_out,
        alldata_path=args.alldata,
    )
    print(render_markdown_summary(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
