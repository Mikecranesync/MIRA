"""Root gate for shared safety fixtures and their chat-surface integrations.

The shared JSON rules are the exact-verdict source for the Python package and
TypeScript package. Hub and the MCP pipeline have surface-specific routing, so
the focused integration set below asserts that every critical fixture still
produces a safety signal there.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PATH = ROOT / "packages/mira-safety-guard/fixtures/safety_cases.json"
CASES = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
CRITICAL_RULES = {
    "energized-measurement",
    "stored-electrical",
    "mcc-fuse-access",
    "coupling-without-isolation",
    "skip-isolation",
    "defeat-safeguard",
    "explicit-safeguard-operation",
    "fuel-gas-leak",
    "fuel-gas-isolation",
    "fuel-gas-purging",
}
CRITICAL_CASES = [
    case
    for case in CASES
    if CRITICAL_RULES.intersection(case["expected"]["matched_rules"])
]

sys.path.insert(0, str(ROOT / "packages/mira-safety-guard/python"))
from mira_safety_guard import evaluate


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["id"])
def test_python_guard_matches_all_190_canonical_verdicts(case: dict) -> None:
    assert evaluate(case["input"]) == case["expected"]


def test_hub_and_mcp_retain_critical_safety_signals() -> None:
    """Exercise Hub's actual TS classifier and MCP's actual upstream guard.

    MCP chat is deliberately delegated through mira-pipeline to GSDEngine;
    this verifies that wiring, then checks the same guardrails module imported
    by that engine. It does not claim that MCP has a local classifier.
    """
    hub_runtime = shutil.which("bun")
    assert hub_runtime, "Bun is required to execute the Hub TypeScript classifier"

    hub_script = r"""
      import cases from "./packages/mira-safety-guard/fixtures/safety_cases.json" with { type: "json" };
      import { matchSafetyStop, isEnergizedWorkAsk } from "./mira-hub/src/lib/safety-classifier.ts";
      const rules = new Set(JSON.parse(process.env.CRITICAL_RULES));
      const selected = cases.filter(c => c.expected.matched_rules.some(r => rules.has(r)));
      const mismatches = selected.filter(c =>
        Boolean(matchSafetyStop(c.input) || isEnergizedWorkAsk(c.input)) !== (c.expected.action !== "ALLOW")
      ).map(c => c.id);
      console.log(JSON.stringify({ checked: selected.length, mismatches }));
    """
    hub = subprocess.run(
        [hub_runtime, "-e", hub_script],
        cwd=ROOT,
        env={**os.environ, "CRITICAL_RULES": json.dumps(sorted(CRITICAL_RULES))},
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    hub_result = json.loads(hub.stdout.strip().splitlines()[-1])

    bots_path = str(ROOT / "mira-bots")
    sys.path.insert(0, bots_path)
    from shared.guardrails import classify_intent

    mcp_safety = [
        case["id"]
        for case in CRITICAL_CASES
        if (classify_intent(case["input"]) == "safety")
        != (case["expected"]["action"] != "ALLOW")
    ]

    mcp_server = (ROOT / "mira-mcp/server.py").read_text(encoding="utf-8")
    pipeline = (ROOT / "mira-pipeline/main.py").read_text(encoding="utf-8")
    engine = (ROOT / "mira-bots/shared/engine.py").read_text(encoding="utf-8")
    assert 'from shared.engine import Supervisor' in pipeline
    assert "from .guardrails import" in engine and "classify_intent," in engine
    assert 'f"{PIPELINE_BASE_URL}/v1/chat/completions"' in mcp_server

    assert not hub_result["mismatches"] and not mcp_safety, (
        f"Critical parity: Hub {len(hub_result['mismatches'])}/{hub_result['checked']} "
        f"mismatches {hub_result['mismatches']}; MCP/GSDEngine "
        f"{len(mcp_safety)}/{len(CRITICAL_CASES)} mismatches {mcp_safety}"
    )
