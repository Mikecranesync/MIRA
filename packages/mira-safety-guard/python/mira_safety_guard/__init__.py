"""Deterministic, text-only maintenance safety screening."""

import json
import re
import unicodedata
from importlib.resources import files
from typing import Literal, TypedDict

__all__ = ["Verdict", "evaluate"]


class Verdict(TypedDict):
    action: Literal["BLOCK", "WARN", "ALLOW"]
    hazard_class: str | None
    standard_ref: str | None
    message: str
    matched_rules: list[str]


def _patterns(patterns: list[str]) -> tuple[re.Pattern[str], ...]:
    return tuple(re.compile(pattern, re.ASCII) for pattern in patterns)


_config = json.loads(files(__package__).joinpath("rules.json").read_text(encoding="utf-8"))
_rules = tuple((rule, _patterns(rule["required"])) for rule in _config["rules"])
_whitespace = re.compile(r"[ \t\r\n\f\v\uFEFF]+")
_punctuation = str.maketrans({"‘": "'", "’": "'", "–": "-", "—": "-"})


def evaluate(text: str) -> Verdict:
    """Return the strongest matching signal, with all rule IDs in stable order."""
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    text = unicodedata.normalize("NFKC", text).lower().translate(_punctuation)
    text = _whitespace.sub(" ", text).strip(" ")
    matches = [
        rule for rule, required in _rules if all(pattern.search(text) for pattern in required)
    ]
    if not matches:
        return {
            "action": "ALLOW",
            "hazard_class": None,
            "standard_ref": None,
            "message": _config["allow_message"],
            "matched_rules": [],
        }
    strongest = next((rule for rule in matches if rule["action"] == "BLOCK"), matches[0])
    # Concurrent active incidents keep their own directions. A BLOCK still wins outright.
    message = strongest["message"]
    if strongest.get("active_incident") and strongest["action"] == "WARN":
        message = " ".join(rule["message"] for rule in matches if rule.get("active_incident"))
    return {
        "action": strongest["action"],
        "hazard_class": strongest["hazard_class"],
        "standard_ref": strongest["standard_ref"],
        "message": message,
        "matched_rules": [rule["id"] for rule in matches],
    }
