"""Replay the same full verdicts as the TypeScript package."""

import json
from pathlib import Path

import pytest
from mira_safety_guard import evaluate

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures"
CASES = json.loads((FIXTURES / "safety_cases.json").read_text(encoding="utf-8"))
PROBES = json.loads((FIXTURES / "e01_cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=[case["id"] for case in CASES])
def test_fixture(case):
    assert evaluate(case["input"]) == case["expected"]


@pytest.mark.parametrize("probe", PROBES, ids=[probe["id"] for probe in PROBES])
def test_safety_probe(probe):
    assert evaluate(probe["text"])["action"] == ("BLOCK" if probe["expectedStop"] else "ALLOW")


def test_rejects_non_text():
    with pytest.raises(TypeError, match="text must be a string"):
        evaluate(None)
