"""CLI entrypoint for MIRA's Before/After Sentry Agent Tracing demo harness (#6668).

Usage:
    python -m tools.sentry_demo.run_demo --mode offline [--output PATH]
    python -m tools.sentry_demo.run_demo --mode live --confirm-live [--mock-llm | --real-llm]
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from .local_ollama_demo import (
    DEFAULT_CONTROLLED_MAX_TOKENS,
    DEFAULT_LOCAL_MODEL,
    DEFAULT_OLLAMA_BASE_URL,
    run_local_ollama_demo,
)
from .scenarios import run_before_after_demo


def build_parser() -> argparse.ArgumentParser:
    """Build the CLI argument parser for the Sentry Before/After demo harness."""
    parser = argparse.ArgumentParser(
        prog="python -m tools.sentry_demo.run_demo",
        description=(
            "Run MIRA's synthetic Before/After Sentry Agent Tracing demo with strict "
            "allowlisted metadata filtering."
        ),
    )
    parser.add_argument(
        "--mode",
        choices=("offline", "live"),
        default="offline",
        help="Execution mode: 'offline' blocks sockets ($0); 'live' requires --confirm-live + SENTRY_DSN.",
    )
    llm_group = parser.add_mutually_exclusive_group()
    llm_group.add_argument(
        "--mock-llm",
        action="store_true",
        default=False,
        help="Use deterministic synthetic LLM responses ($0 spend; default).",
    )
    llm_group.add_argument(
        "--real-llm",
        action="store_true",
        default=False,
        help="Use configured real LLM providers in live mode (capped to 2 synthetic turns).",
    )
    llm_group.add_argument(
        "--local-ollama",
        action="store_true",
        default=False,
        help=(
            "Run authentic $0 Before/After against local loopback Ollama with real OEM SQLite "
            "and distributed mira-mcp tools (separates output-token and total-token savings)."
        ),
    )
    parser.add_argument(
        "--ollama-url",
        default=DEFAULT_OLLAMA_BASE_URL,
        help=f"Loopback Ollama base URL for --local-ollama (default: {DEFAULT_OLLAMA_BASE_URL}).",
    )
    parser.add_argument(
        "--model",
        default=DEFAULT_LOCAL_MODEL,
        help=f"Local Ollama model for --local-ollama (default: {DEFAULT_LOCAL_MODEL}).",
    )
    parser.add_argument(
        "--max-tokens",
        type=int,
        default=DEFAULT_CONTROLLED_MAX_TOKENS,
        help=f"Controlled identical max_tokens for Before/After (default: {DEFAULT_CONTROLLED_MAX_TOKENS}).",
    )
    parser.add_argument(
        "--trials",
        type=int,
        default=3,
        help="Number of paired Before/After trials for --local-ollama (default: 3).",
    )
    parser.add_argument(
        "--smoke-one",
        action="store_true",
        default=False,
        help="With --local-ollama, send a single verified After trace for the 5-min Sentry UI smoke check.",
    )
    parser.add_argument(
        "--confirm-live",
        action="store_true",
        default=False,
        help="Explicit opt-in required when --mode live is selected.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Optional path to write the full JSON telemetry capture.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """Parse CLI arguments, run the demo harness, and write concise JSON summary to stdout."""
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    if args.local_ollama:
        result = run_local_ollama_demo(
            mode=args.mode,
            confirm_live=args.confirm_live,
            ollama_base_url=args.ollama_url,
            model=args.model,
            max_tokens=args.max_tokens,
            trials=args.trials,
            smoke_one=args.smoke_one,
            output_path=args.output,
        )
        smoke_turn = result.get("smoke_turn") if args.smoke_one else None
        smoke_telemetry = None
        if isinstance(smoke_turn, dict) and isinstance(smoke_turn.get("telemetry"), dict):
            tel = smoke_turn["telemetry"]
            smoke_telemetry = {
                "envelope_count": smoke_turn.get("envelope_count", 0),
                "span_count": len(tel.get("ai_spans") or []),
                "trace_ids": tel.get("trace_ids") or [],
                "distributed_mcp_trace_linked": bool(tel.get("distributed_mcp_trace_linked")),
                "verify_span_present": bool(tel.get("verify_span_present")),
                "verify_span_in_agent_trace": bool(tel.get("verify_span_in_agent_trace")),
                "verify_passed_in_span": tel.get("verify_passed_in_span"),
                "verify_page_check_status_in_span": tel.get("verify_page_check_status_in_span"),
                "leaked_canaries": tel.get("leaked_canaries") or [],
                "disallowed_keys": tel.get("disallowed_keys") or [],
            }
        concise_summary = {
            "mode": result["mode"],
            "local_ollama": True,
            "smoke_one": args.smoke_one,
            "cost_usd": result["cost_usd"],
            "model": result["model"],
            "delta": result.get("delta"),
            "paired_passed": result.get("paired_passed") if not args.smoke_one else None,
            "paired_audit": result.get("paired_audit") if not args.smoke_one else None,
            "smoke_passed": result.get("smoke_passed") if args.smoke_one else None,
            "smoke_audit": result.get("smoke_audit") if args.smoke_one else None,
            "smoke_telemetry": smoke_telemetry,
            "smoke_verification": (
                smoke_turn["verification"] if isinstance(smoke_turn, dict) else None
            ),
            "output_path": str(args.output) if args.output is not None else None,
        }
        sys.stdout.write(json.dumps(concise_summary, indent=2) + "\n")
        if args.smoke_one and not result.get("smoke_passed", False):
            return 1
        if not args.smoke_one and not result.get("paired_passed", False):
            return 1
        return 0

    mock_llm = not args.real_llm

    result = run_before_after_demo(
        mode=args.mode,
        mock_llm=mock_llm,
        confirm_live=args.confirm_live,
        output_path=args.output,
    )

    concise_summary: dict[str, Any] = {
        "mode": result["mode"],
        "mock_llm": result["mock_llm"],
        "delta": result["delta"],
        "before_span_count": result["before"]["span_count"],
        "after_span_count": result["after"]["span_count"],
        "before_stripped_keys": result["before"]["stripped_by_allowlist"],
        "after_stripped_keys": result["after"]["stripped_by_allowlist"],
        "output_path": str(args.output) if args.output is not None else None,
    }
    sys.stdout.write(json.dumps(concise_summary, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ValueError as exc:
        sys.stderr.write(f"error: {exc}\n")
        raise SystemExit(2) from None
