"""Incorrect attribution or an AC rating cannot satisfy the Siemens staging gate."""

from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools" / "qa"))
from dogfood_regression_acceptance import _siemens_checks  # noqa: E402

CM = "**CM 1241** draws 1.1 W and 220 mA. RS485 isolation is 707 V DC (type test) [3]."
SM = "SM1232 AQ 2x14: 1.8 W, 80 mA on the SM bus, 45 mA at 24 V DC. No isolation [2]."


@pytest.mark.parametrize("answer", [
    CM + " " + SM,
    SM + "\n" + CM.replace("V DC", "VDC"),
    "| Rating | SM 1232 | CM1241 |\n|---|---|---|\n| Power | 1.8 W | 1.1 W |\n"
    "| Current | 80 mA, 45 mA | 220 mA |\n| Isolation | none | 707 V DC (type test) |",
])
def test_accepts_correct_specifications(answer):
    assert all(_siemens_checks(answer).values())


@pytest.mark.parametrize("answer", [
    CM.replace("707 V DC", value) + " " + SM
    for value in ("yes", "707 V", "707 V AC", "1707 V DC", "707 VAC", "707 V DC or 707 V AC")
] + [
    CM.replace("CM 1241", "SM 1232") + SM.replace("SM1232", "CM1241"),
    CM + " " + SM.replace("No isolation", "Isolated"),
    CM + " " + SM.replace("80 mA", "180 mA"),
    CM.replace("1.1 W", "1.8 W") + " " + SM,
    SM + " 707 V DC." + CM.replace("707 V DC", "yes"),
])
def test_rejects_wrong_missing_or_transposed_ratings(answer):
    assert not all(_siemens_checks(answer).values())


def test_the_live_notebook_prompt_does_not_supply_the_acceptance_answer():
    prompt = Path("mira-hub/src/app/api/equipment-notebooks/[id]/chat/route.ts").read_text()
    assert "707 V DC" not in prompt
