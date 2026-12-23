"""Deterministic, text-only maintenance safety screening."""

from __future__ import annotations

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


def _expand_fragments(pattern: str, parents: tuple[str, ...] = ()) -> str:
    def expand(match: re.Match[str]) -> str:
        name = match[1]
        if name in parents:
            raise ValueError(f"Circular safety rule fragment: {name}")
        return f"(?:{_expand_fragments(_fragments[name], (*parents, name))})"

    return _fragment_ref.sub(expand, pattern)


def _compile_pattern(pattern: str) -> re.Pattern[str]:
    return re.compile(_expand_fragments(pattern), re.ASCII)


_rules = tuple(
    (
        rule,
        tuple(
            tuple(map(_compile_pattern, group))
            for group in [rule["required"], *rule.get("alternatives", [])]
        ),
        _compile_pattern(rule["resolved_suffix"]) if rule.get("resolved_suffix") else None,
        _compile_pattern(rule["resumed_continuation"])
        if rule.get("resumed_continuation")
        else None,
    )
    for rule in _config["rules"]
)
_negation_prefix = re.compile(_config["active_incident_negation_prefix"], re.ASCII)
_clause_boundary = re.compile(r"[.!?;,\n]")
_whitespace = re.compile(r"[ \t\r\n\f\v\uFEFF]+")
_emergency_stop_alias = re.compile(r"\be[- ]?stop\b", re.ASCII)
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
    conditions: tuple[tuple[re.Pattern[str], ...], ...],
    resolved_suffix: re.Pattern[str] | None,
    resumed_continuation: re.Pattern[str] | None,
    text: str,
) -> bool:
    if rule.get("active_incident"):
        return any(
            all(
                _matches_active_incident(pattern, text, resolved_suffix, resumed_continuation)
                for pattern in group
            )
            for group in conditions
        )
    return any(all(pattern.search(text) for pattern in group) for group in conditions)


def evaluate(text: str) -> Verdict:
    """Return the strongest matching signal, with all rule IDs in stable order."""
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    text = unicodedata.normalize("NFKC", text).lower().translate(_punctuation)
    text = _whitespace.sub(" ", text).strip(" ")
    text = _emergency_stop_alias.sub("emergency stop", text)
    matches = [
        rule
        for rule, conditions, resolved_suffix, resumed_continuation in _rules
        if _rule_matches(rule, conditions, resolved_suffix, resumed_continuation, text)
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
