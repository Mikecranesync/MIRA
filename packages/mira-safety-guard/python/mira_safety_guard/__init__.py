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


_config = json.loads(files(__package__).joinpath("rules.json").read_text(encoding="utf-8"))
_fragments = _config.get("fragments", {})
_fragment_ref = re.compile(r"\{\{([A-Z0-9_]+)\}\}")


def _compile_pattern(pattern: str) -> re.Pattern[str]:
    expanded = _fragment_ref.sub(lambda match: f"(?:{_fragments[match[1]]})", pattern)
    return re.compile(expanded, re.ASCII)


_rules = tuple(
    (
        rule,
        tuple(
            tuple(map(_compile_pattern, group))
            for group in [rule["required"], *rule.get("alternatives", [])]
        ),
    )
    for rule in _config["rules"]
)
_whitespace = re.compile(r"[ \t\r\n\f\v\uFEFF]+")
_punctuation = str.maketrans({"‘": "'", "’": "'", "–": "-", "—": "-"})


def evaluate(text: str) -> Verdict:
    """Return the strongest matching signal, with all rule IDs in stable order."""
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    text = unicodedata.normalize("NFKC", text).lower().translate(_punctuation)
    text = _whitespace.sub(" ", text).strip(" ")
    matches = [
        rule
        for rule, conditions in _rules
        if any(all(pattern.search(text) for pattern in group) for group in conditions)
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
    return {
        "action": strongest["action"],
        "hazard_class": strongest["hazard_class"],
        "standard_ref": strongest["standard_ref"],
        "message": strongest["message"],
        "matched_rules": [rule["id"] for rule in matches],
    }
