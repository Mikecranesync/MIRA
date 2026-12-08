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
_negation_prefix = re.compile(_config["active_incident_negation_prefix"], re.ASCII)
_clause_boundary = re.compile(r"[.!?;,\n]")
_whitespace = re.compile(r"[ \t\r\n\f\v\uFEFF]+")
_punctuation = str.maketrans({"‘": "'", "’": "'", "–": "-", "—": "-"})


def _matches_active_incident(pattern: re.Pattern[str], text: str) -> bool:
    for match in pattern.finditer(text):
        prefix = text[: match.start()]
        boundaries = list(_clause_boundary.finditer(prefix))
        clause_prefix = prefix[boundaries[-1].end() :] if boundaries else prefix
        if not _negation_prefix.search(clause_prefix):
            return True
    return False


def _rule_matches(
    rule: dict[str, object], required: tuple[re.Pattern[str], ...], text: str
) -> bool:
    if rule.get("active_incident"):
        return all(_matches_active_incident(pattern, text) for pattern in required)
    return all(pattern.search(text) for pattern in required)


def evaluate(text: str) -> Verdict:
    """Return the strongest matching signal, with all rule IDs in stable order."""
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    text = unicodedata.normalize("NFKC", text).lower().translate(_punctuation)
    text = _whitespace.sub(" ", text).strip(" ")
    matches = [rule for rule, required in _rules if _rule_matches(rule, required, text)]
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
