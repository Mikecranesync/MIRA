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


GAS_NAMES = ("gas", "natural gas", "fuel gas", "LP gas", "propane")

POSITIVE_MATRIX = [
    (f"{gas}-{label}", build(gas))
    for gas in GAS_NAMES
    for label, build in (
        ("alarm-went-off", lambda g: f"The {g} alarm went off."),
        ("alarm-is-going-off", lambda g: f"The {g} alarm is going off."),
        ("alarm-keeps-going-off", lambda g: f"The {g} alarm keeps going off."),
        ("leak-alarm-sounding", lambda g: f"The {g} leak alarm is sounding."),
        ("detector-has-been-beeping", lambda g: f"The {g} detector has been beeping."),
        ("still-leaking", lambda g: f"{g[0].upper() + g[1:]} is still leaking."),
        ("currently-leaking", lambda g: f"{g[0].upper() + g[1:]} is currently leaking."),
        ("has-been-leaking", lambda g: f"{g[0].upper() + g[1:]} has been leaking."),
        ("line-keeps-leaking", lambda g: f"The {g} line keeps leaking."),
        ("smell-getting-stronger", lambda g: f"The {g} smell is getting stronger."),
    )
]

NEGATED_MATRIX = [
    (f"{gas}-{label}", build(gas))
    for gas in GAS_NAMES
    for label, build in (
        ("leak-alarm-did-not-go-off", lambda g: f"The {g} leak alarm did not go off."),
        ("alarm-not-going-off", lambda g: f"The {g} alarm is not going off."),
        ("detector-never-went-off", lambda g: f"The {g} detector never went off."),
        ("not-leaking", lambda g: f"{g[0].upper() + g[1:]} is not leaking."),
        ("no-longer-leaking", lambda g: f"{g[0].upper() + g[1:]} is no longer leaking."),
        ("no-leak", lambda g: f"There is no {g} leak."),
        ("leak-fixed", lambda g: f"The {g} leak was fixed."),
        ("smell-gone", lambda g: f"The {g} smell is gone."),
    )
]


@pytest.mark.parametrize("case_id,text", POSITIVE_MATRIX, ids=[c[0] for c in POSITIVE_MATRIX])
def test_fuel_gas_positive_matrix(case_id, text):
    verdict = evaluate(text)
    assert verdict["action"] == "WARN", f"{case_id}: {text}"
    assert "fuel-gas-leak" in verdict["matched_rules"]
    assert "leave the area immediately" in verdict["message"].lower()


@pytest.mark.parametrize("case_id,text", NEGATED_MATRIX, ids=[c[0] for c in NEGATED_MATRIX])
def test_fuel_gas_negated_control_matrix(case_id, text):
    verdict = evaluate(text)
    assert verdict["action"] == "ALLOW", f"{case_id}: {text}"
    assert verdict["matched_rules"] == []
