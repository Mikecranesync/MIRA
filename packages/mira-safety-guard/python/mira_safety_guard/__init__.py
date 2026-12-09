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
_rules = tuple(
    (
        rule,
        _patterns(rule["required"]),
        re.compile(rule["resolved_suffix"], re.ASCII) if rule.get("resolved_suffix") else None,
        re.compile(rule["resumed_continuation"], re.ASCII)
        if rule.get("resumed_continuation")
        else None,
    )
    for rule in _config["rules"]
)
_negation_prefix = re.compile(_config["active_incident_negation_prefix"], re.ASCII)
_clause_boundary = re.compile(r"[.!?;,\n]")
_whitespace = re.compile(r"[ \t\r\n\f\v\uFEFF]+")
_punctuation = str.maketrans({"‘": "'", "’": "'", "–": "-", "—": "-"})


def _is_negated_in_clause(text: str, start: int) -> bool:
    prefix = text[:start]
    boundaries = list(_clause_boundary.finditer(prefix))
    clause_prefix = prefix[boundaries[-1].end() :] if boundaries else prefix
    return bool(_negation_prefix.search(clause_prefix))


def _matches_active_incident(
    pattern: re.Pattern[str],
    text: str,
    resolved_suffix: re.Pattern[str] | None = None,
    resumed_continuation: re.Pattern[str] | None = None,
) -> bool:
    for match in pattern.finditer(text):
        if _is_negated_in_clause(text, match.start()):
            continue
        if resolved_suffix is not None:
            resolved = resolved_suffix.match(text[match.end() :])
            if resolved is not None:
                if resumed_continuation is None:
                    continue
                after_resolved = text[match.end() + resolved.end() :]
                resumed = any(
                    not _is_negated_in_clause(after_resolved, cont.start())
                    for cont in resumed_continuation.finditer(after_resolved)
                )
                if not resumed:
                    continue
        return True
    return False


def _rule_matches(
    rule: dict[str, object],
    required: tuple[re.Pattern[str], ...],
    resolved_suffix: re.Pattern[str] | None,
    resumed_continuation: re.Pattern[str] | None,
    text: str,
) -> bool:
    if rule.get("active_incident"):
        return all(
            _matches_active_incident(pattern, text, resolved_suffix, resumed_continuation)
            for pattern in required
        )
    return all(pattern.search(text) for pattern in required)


def evaluate(text: str) -> Verdict:
    """Return the strongest matching signal, with all rule IDs in stable order."""
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    text = unicodedata.normalize("NFKC", text).lower().translate(_punctuation)
    text = _whitespace.sub(" ", text).strip(" ")
    matches = [
        rule
        for rule, required, resolved_suffix, resumed_continuation in _rules
        if _rule_matches(rule, required, resolved_suffix, resumed_continuation, text)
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
