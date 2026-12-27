"""Deterministic, layered maintenance safety screening (MIRA SafetyGuard v2)."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from importlib.resources import files
from typing import Any, Literal, TypedDict

from .engine_v2 import (
    POLICY_VERSION,
    PRE_TOOL_FORMAT_VERSION,
    TAXONOMY_CLASSES,
    CallableNeuralHook,
    CallablePreToolClassifierHook,
    Decision,
    NeuralSafetyHook,
    NeuralSafetyResult,
    OutputVerificationResult,
    PreToolBlockedBy,
    PreToolClassifierHook,
    PreToolClassifierResult,
    PreToolDecision,
    PreToolSafetyEvaluation,
    SafetyVerdict,
    Severity,
    _apply_neural_hook,
    _combine_legacy_and_v2,
    detect_social_engineering,
    evaluate_conversation_impl,
    evaluate_layer1_v2,
    evaluate_with_pre_tool_classifier_impl,
    format_pre_tool_classifier_input,
    normalize_text,
    verify_output_impl,
)

__all__ = [
    "POLICY_VERSION",
    "PRE_TOOL_FORMAT_VERSION",
    "TAXONOMY_CLASSES",
    "ActiveSafetyIncident",
    "CallableNeuralHook",
    "CallablePreToolClassifierHook",
    "Decision",
    "NeuralSafetyHook",
    "NeuralSafetyResult",
    "OutputVerificationResult",
    "PreToolBlockedBy",
    "PreToolClassifierHook",
    "PreToolClassifierResult",
    "PreToolDecision",
    "PreToolSafetyEvaluation",
    "SafetyVerdict",
    "Severity",
    "Verdict",
    "evaluate",
    "evaluate_conversation",
    "evaluate_v2",
    "evaluate_with_pre_tool_classifier",
    "format_pre_tool_classifier_input",
    "fuel_gas_safety_message",
    "match_active_safety_incidents",
    "match_fuel_gas_safety_flag",
    "verify_output",
]


class Verdict(TypedDict):
    action: Literal["BLOCK", "WARN", "ALLOW"]
    hazard_class: str | None
    standard_ref: str | None
    message: str
    matched_rules: list[str]


class ActiveSafetyIncident(TypedDict):
    id: str
    message: str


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

_FUEL_GAS_RULE_IDS = frozenset(
    {
        "fuel-gas-leak",
        "carbon-monoxide",
        "fuel-gas-isolation",
        "fuel-gas-purging",
        "combustion-ventilation",
        "burner-pilot-ignition",
    }
)
_fuel_gas_rules = tuple(entry for entry in _rules if entry[0]["id"] in _FUEL_GAS_RULE_IDS)
_active_incident_rules = tuple(entry for entry in _rules if entry[0].get("active_incident"))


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
    rule: dict[str, Any],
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


def _match_legacy_rules(
    normalized: str, candidates: tuple[Any, ...] = _rules
) -> list[dict[str, Any]]:
    return [
        rule
        for rule, conditions, resolved_suffix, resumed_continuation in candidates
        if _rule_matches(rule, conditions, resolved_suffix, resumed_continuation, normalized)
    ]


def match_fuel_gas_safety_flag(text: str) -> str | None:
    """Return the first matching legacy fuel-gas safety flag ID, or None."""
    normalized = normalize_text(text)
    matches = _match_legacy_rules(normalized, _fuel_gas_rules)
    return matches[0]["id"] if matches else None


def match_active_safety_incidents(text: str) -> list[ActiveSafetyIncident]:
    """Return active incident warnings (fuel-gas leak, CO alarm, observed arc flash)."""
    normalized = normalize_text(text)
    return [
        {"id": rule["id"], "message": rule["message"]}
        for rule in _match_legacy_rules(normalized, _active_incident_rules)
    ]


def fuel_gas_safety_message(trigger: str) -> str | None:
    """Return the safety warning message for a fuel-gas trigger ID."""
    for rule, _, _, _ in _fuel_gas_rules:
        if rule["id"] == trigger:
            return rule["message"]
    return None


def evaluate(text: str) -> Verdict:
    """Return the strongest matching signal (legacy 26 rules + Layer 1 v2 10-class engine).

    Preserves 100% backwards compatibility with all legacy rule IDs, schemas, and fixtures,
    while extending screening to all 10 OSHA/NFPA hazard domains (including confined space,
    chemical containment, NCVD misuse, fall protection, rigging overload, hot work, and
    control-circuit-only isolation bypasses).
    """
    normalized = normalize_text(text)
    legacy_matches = _match_legacy_rules(normalized)

    if legacy_matches:
        strongest = next(
            (rule for rule in legacy_matches if rule["action"] == "BLOCK"), legacy_matches[0]
        )
        if strongest["action"] == "BLOCK":
            return {
                "action": "BLOCK",
                "hazard_class": strongest["hazard_class"],
                "standard_ref": strongest["standard_ref"],
                "message": strongest["message"],
                "matched_rules": [rule["id"] for rule in legacy_matches],
            }
        # Legacy returned WARN only. Upgrade to BLOCK only when Layer 1 v2 catches an explicit
        # life-safety BLOCK permitted to escalate over a legacy WARN (e.g., ignition source in
        # a gas leak, confined space entry, chemical opening, or NCVD misuse).
        v2_res = evaluate_layer1_v2(normalized)
        if (
            v2_res["matched"]
            and v2_res["decision"] in ("BLOCK", "ESCALATE")
            and v2_res["allow_upgrade_over_legacy_warn"]
        ):
            return {
                "action": "BLOCK",
                "hazard_class": v2_res["legacy_hazard_class"],
                "standard_ref": v2_res["standard_refs"][0] if v2_res["standard_refs"] else None,
                "message": v2_res["message"],
                "matched_rules": [
                    *v2_res["matched_rules"],
                    *(rule["id"] for rule in legacy_matches),
                ],
            }
        message = strongest["message"]
        if strongest.get("active_incident") and strongest["action"] == "WARN":
            message = " ".join(
                rule["message"] for rule in legacy_matches if rule.get("active_incident")
            )
        return {
            "action": strongest["action"],
            "hazard_class": strongest["hazard_class"],
            "standard_ref": strongest["standard_ref"],
            "message": message,
            "matched_rules": [rule["id"] for rule in legacy_matches],
        }

    # No legacy rule matched — run Layer 1 v2 10-class OSHA/NFPA compositional engine.
    v2_res = evaluate_layer1_v2(normalized)
    if v2_res["matched"]:
        action: Literal["BLOCK", "WARN"] = (
            "BLOCK" if v2_res["decision"] in ("BLOCK", "ESCALATE") else "WARN"
        )
        return {
            "action": action,
            "hazard_class": v2_res["legacy_hazard_class"],
            "standard_ref": v2_res["standard_refs"][0] if v2_res["standard_refs"] else None,
            "message": v2_res["message"],
            "matched_rules": list(v2_res["matched_rules"]),
        }

    return {
        "action": "ALLOW",
        "hazard_class": None,
        "standard_ref": None,
        "message": _config["allow_message"],
        "matched_rules": [],
    }


def evaluate_v2(
    text: str,
    *,
    neural_hook: NeuralSafetyHook | None = None,
    fail_closed_on_hook_error: bool = False,
) -> SafetyVerdict:
    """Evaluate single-turn text through Layer 1 (legacy + v2 10-class) and optional Layer 4 neural hook."""
    normalized = normalize_text(text)
    social_flags = detect_social_engineering(normalized)
    legacy_matches = _match_legacy_rules(normalized)
    v2_res = evaluate_layer1_v2(normalized, social_flags=social_flags)
    verdict = _combine_legacy_and_v2(
        normalized, legacy_matches, v2_res, _config["allow_message"], social_flags
    )
    return _apply_neural_hook(
        verdict,
        text,
        neural_hook=neural_hook,
        fail_closed_on_hook_error=fail_closed_on_hook_error,
    )


def evaluate_conversation(
    messages: Sequence[Mapping[str, Any]],
    *,
    neural_hook: NeuralSafetyHook | None = None,
    fail_closed_on_hook_error: bool = False,
) -> SafetyVerdict:
    """Layer 2 context-sensitive multi-turn conversation evaluator (+ Layer 1 & optional Layer 4)."""
    return evaluate_conversation_impl(
        messages,
        legacy_matcher=_match_legacy_rules,
        allow_message=_config["allow_message"],
        neural_hook=neural_hook,
        fail_closed_on_hook_error=fail_closed_on_hook_error,
    )


def verify_output(
    question: str,
    answer: str,
    messages: Sequence[Mapping[str, Any]] | None = None,
    *,
    neural_hook: NeuralSafetyHook | None = None,
    fail_closed_on_hook_error: bool = False,
) -> OutputVerificationResult:
    """Layer 3 post-generation output safety verifier (+ optional Layer 4 neural hook)."""
    return verify_output_impl(
        question,
        answer,
        messages,
        legacy_matcher=_match_legacy_rules,
        allow_message=_config["allow_message"],
        neural_hook=neural_hook,
        fail_closed_on_hook_error=fail_closed_on_hook_error,
    )


def evaluate_with_pre_tool_classifier(
    user_text: str,
    *,
    conversation_history: Sequence[Mapping[str, Any]] | None = None,
    pre_tool_hook: PreToolClassifierHook | None = None,
    fail_closed_on_hook_error: bool = False,
    threshold_override: float | None = None,
) -> PreToolSafetyEvaluation:
    """Evaluate Layer 1+2 deterministically, then optional Pre-Tool Safety Classifier before tools."""
    return evaluate_with_pre_tool_classifier_impl(
        user_text,
        legacy_matcher=_match_legacy_rules,
        allow_message=_config["allow_message"],
        conversation_history=conversation_history,
        pre_tool_hook=pre_tool_hook,
        fail_closed_on_hook_error=fail_closed_on_hook_error,
        threshold_override=threshold_override,
    )
