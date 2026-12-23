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
