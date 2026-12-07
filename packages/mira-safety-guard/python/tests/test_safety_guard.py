"""Replay the same full verdicts as the TypeScript package."""

import json
from pathlib import Path

import pytest
from mira_safety_guard import evaluate

CASES = json.loads(
    (Path(__file__).resolve().parents[2] / "fixtures" / "safety_cases.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize("case", CASES, ids=[case["id"] for case in CASES])
def test_fixture(case):
    assert evaluate(case["input"]) == case["expected"]


def test_rejects_non_text():
    with pytest.raises(TypeError, match="text must be a string"):
        evaluate(None)
