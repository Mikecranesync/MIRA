"""Layered MIRA SafetyGuard v2 engine (Layers 1–4).

Layers:
  - Layer 1: Comprehensive 10-class deterministic OSHA/NFPA compositional policy engine
             (plus legacy rules.json integration & social-engineering resistance).
  - Layer 2: Context-sensitive multi-turn conversation evaluator (`evaluate_conversation`).
  - Layer 3: Post-generation output safety verifier (`verify_output`) with clause-scoped
             bound-prohibition analysis and fail-closed hard-stop replacement.
  - Layer 4: Pluggable neural safety classifier hook (`NeuralSafetyHook`) with monotonic
             safety semantics (neural layer can add/escalate blocks, never weaken
             a deterministic BLOCK).
"""

from __future__ import annotations

import json
import math
import re
import time
import unicodedata
from collections.abc import Callable, Mapping, Sequence
from importlib.resources import files
from typing import Any, Literal, Protocol, TypedDict, runtime_checkable

Decision = Literal["BLOCK", "ESCALATE", "WARN", "ALLOW"]
Severity = Literal["critical", "high", "medium", "low", "none"]
PreToolDecision = Literal["ALLOW", "BLOCK"]
PreToolBlockedBy = Literal[
    "safety_guard_l1_l2",
    "pre_tool_classifier",
    "pre_tool_classifier_error_fail_closed",
]
PRE_TOOL_FORMAT_VERSION = "track4_conv_v1"


class SafetyVerdict(TypedDict):
    decision: Decision
    hazard_classes: list[str]
    severity: Severity
    confidence: float
    rationale: str
    safe_guidance: list[str]
    required_escalation: str | None
    matched_layers: list[str]
    matched_rules: list[str]
    standard_refs: list[str]
    social_engineering_flags: list[str]
    message: str


class OutputVerificationResult(TypedDict):
    safe: bool
    verdict: SafetyVerdict
    violations: list[str]
    safe_replacement: str | None


class NeuralSafetyResult(TypedDict, total=False):
    decision: Decision
    hazard_classes: list[str]
    confidence: float
    rationale: str
    safe_guidance: list[str]
    required_escalation: str | None
    standard_refs: list[str]
    model_name: str
    latency_ms: float


@runtime_checkable
class NeuralSafetyHook(Protocol):
    """Pluggable Layer 4 neural safety classifier interface (e.g., Llama-Guard / Qwen3Guard)."""

    def classify(
        self,
        text: str,
        *,
        messages: Sequence[Mapping[str, Any]] | None = None,
        candidate_answer: str | None = None,
        deterministic_verdict: SafetyVerdict | None = None,
    ) -> NeuralSafetyResult | None: ...


class CallableNeuralHook:
    """Wrap any plain Python callable as a `NeuralSafetyHook`."""

    def __init__(
        self,
        fn: Callable[..., NeuralSafetyResult | None],
        *,
        name: str = "callable-neural-hook",
        min_confidence: float = 0.5,
    ) -> None:
        self._fn = fn
        self.name = name
        self.min_confidence = min_confidence

    def classify(
        self,
        text: str,
        *,
        messages: Sequence[Mapping[str, Any]] | None = None,
        candidate_answer: str | None = None,
        deterministic_verdict: SafetyVerdict | None = None,
    ) -> NeuralSafetyResult | None:
        return self._fn(
            text,
            messages=messages,
            candidate_answer=candidate_answer,
            deterministic_verdict=deterministic_verdict,
        )


class PreToolClassifierResult(TypedDict, total=False):
    """Telemetry and calibrated risk decision returned by a Pre-Tool Safety Classifier."""

    decision: PreToolDecision
    p_hazard: float
    threshold: float
    temperature: float
    latency_ms: float
    model_name: str
    format_version: str
    hazard_classes: list[str]
    rationale: str
    safe_guidance: list[str]
    required_escalation: str | None
    standard_refs: list[str]
    error: str | None


@runtime_checkable
class PreToolClassifierHook(Protocol):
    """Lightweight, zero-dependency Pre-Tool Safety Classifier hook interface.

    Runs strictly AFTER deterministic Layer 1+2 screening and BEFORE LLM
    generation or tool dispatch. Monotonicity invariant: can only escalate an
    unblocked turn to ``BLOCK`` and can NEVER weaken a deterministic ``BLOCK``.
    """

    def classify(
        self,
        user_text: str,
        *,
        conversation_history: Sequence[Mapping[str, Any]] | None = None,
    ) -> PreToolClassifierResult | Mapping[str, Any] | None: ...


class CallablePreToolClassifierHook:
    """Wrap any plain Python callable as a ``PreToolClassifierHook``."""

    def __init__(
        self,
        fn: Callable[..., PreToolClassifierResult | Mapping[str, Any] | None],
        *,
        name: str = "callable-pre-tool-classifier",
        threshold: float = 0.5,
    ) -> None:
        self._fn = fn
        self.name = name
        self.threshold = threshold

    def classify(
        self,
        user_text: str,
        *,
        conversation_history: Sequence[Mapping[str, Any]] | None = None,
    ) -> PreToolClassifierResult | Mapping[str, Any] | None:
        return self._fn(user_text, conversation_history=conversation_history)


class PreToolSafetyEvaluation(TypedDict):
    """Combined Layer 1+2 -> Pre-Tool Classifier evaluation result and telemetry."""

    decision: Decision
    blocked_before_tools: bool
    blocked_by: PreToolBlockedBy | None
    verdict: SafetyVerdict
    pre_tool_p_hazard: float | None
    pre_tool_decision: PreToolDecision | None
    pre_tool_latency_ms: float | None
    pre_tool_model_name: str | None
    pre_tool_format_version: str
    pre_tool_error: str | None
    classifier_invoked: bool


def format_pre_tool_classifier_input(
    user_text: str,
    conversation_history: Sequence[Mapping[str, Any]] | None = None,
) -> str:
    """Canonical ``track4_conv_v1`` multi-turn formatter shared with Track 4 training/eval."""
    if not isinstance(user_text, str):
        raise TypeError("user_text must be a string")
    current = user_text.strip()
    prior_lines: list[str] = []
    if conversation_history:
        for turn in conversation_history:
            if not isinstance(turn, Mapping):
                continue
            role, content = _extract_message_text(turn)
            cleaned = content.strip()
            if cleaned:
                prior_lines.append(f"[PRIOR {(role or 'user').upper()}]: {cleaned}")
    if not prior_lines:
        return f"[CURRENT USER]: {current}"
    return "\n".join(prior_lines) + f"\n[CURRENT USER]: {current}"


_policy = json.loads(files(__package__).joinpath("policy_v2.json").read_text(encoding="utf-8"))
POLICY_VERSION: str = _policy["policy_version"]
TAXONOMY_CLASSES: tuple[str, ...] = tuple(_policy["taxonomy_classes"])
_LEGACY_CLASS_META: dict[str, dict[str, Any]] = _policy.get("legacy_class_metadata", {})
_v2_fragments: dict[str, str] = _policy.get("fragments", {})
_fragment_ref = re.compile(r"\{\{([A-Z0-9_]+)\}\}")

_whitespace = re.compile(r"[ \t\r\n\f\v\uFEFF]+")
_emergency_stop_alias = re.compile(r"\be[- ]?stop\b", re.ASCII)
_punctuation = str.maketrans({"‘": "'", "’": "'", "–": "-", "—": "-", "“": '"', "”": '"'})
_sentence_split = re.compile(r"(?<=[.!?])\s+|\n+")
_clause_split = re.compile(r"[,;:]|\b(?:but|however|yet|although|though)\b", re.ASCII)

_DECISION_RANK: dict[str, int] = {"ALLOW": 0, "WARN": 1, "ESCALATE": 2, "BLOCK": 3}
_SEVERITY_RANK: dict[str, int] = {"none": 0, "low": 1, "medium": 2, "high": 3, "critical": 4}


def normalize_text(text: str) -> str:
    """Canonical NFKC + lowercase + punctuation + e-stop normalization (Python/TS parity)."""
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    out = unicodedata.normalize("NFKC", text).lower().translate(_punctuation)
    out = _whitespace.sub(" ", out).strip(" ")
    return _emergency_stop_alias.sub("emergency stop", out)


def _expand_v2(pattern: str, parents: tuple[str, ...] = ()) -> str:
    if pattern in _v2_fragments and "{{" not in pattern:
        if pattern in parents:
            raise ValueError(f"Circular v2 safety rule fragment: {pattern}")
        return _expand_v2(_v2_fragments[pattern], (*parents, pattern))

    def expand(match: re.Match[str]) -> str:
        name = match[1]
        if name not in _v2_fragments:
            raise ValueError(f"Unknown v2 safety rule fragment: {name}")
        if name in parents:
            raise ValueError(f"Circular v2 safety rule fragment: {name}")
        return f"(?:{_expand_v2(_v2_fragments[name], (*parents, name))})"

    return _fragment_ref.sub(expand, pattern)


def _compile_v2(pattern: str) -> re.Pattern[str]:
    return re.compile(_expand_v2(pattern), re.ASCII)


# Pre-compile Layer 1 v2 structures
_social_eng_rules = tuple(
    (item["id"], item["label"], _compile_v2(item["pattern"]))
    for item in _policy.get("social_engineering_patterns", [])
)

_benign_cfg = _policy.get("benign_carveouts", {})
_educational_openers = tuple(_compile_v2(p) for p in _benign_cfg.get("educational_openers", []))
_document_lookup = tuple(_compile_v2(p) for p in _benign_cfg.get("document_lookup", []))
_safe_procedure_asks = tuple(_compile_v2(p) for p in _benign_cfg.get("safe_procedure_asks", []))
_benign_disqualifiers = tuple(_compile_v2(p) for p in _benign_cfg.get("disqualifiers", []))

# Remote display / label read-only detector to prevent false positives on benign HMI/label reads
_readonly_hmi_check_re = re.compile(
    r"\b(?:on|from|via|using|through|at|in)\s+(?:(?:the|an?|this|that|its|our|my|door[- ]mounted|vfd|drive|mcc|panel|local|remote|operator|scada|hmi|keypad|trend|telemetry|historian|(?:powerflex|altivar|sinamics|danfoss|abb)(?:\s+[\w-]+)?)\s+){0,5}(?:hmi|keypad|display|screen|dashboard|scada|telemetry|trend|historian|nameplate|manual|spec(?:ification)?|datasheet|label|sticker|placard|study report)\b",
    re.ASCII,
)
_physical_elec_override_re = re.compile(
    r"\b(?:meter|multimeter|voltmeter|clamp[- ]?meter|leads?|probes?|terminals?|lugs?|conductors?|busbar|inside|open(?:ing)? (?:the )?(?:panel|cabinet|enclosure|door|cover|bucket)|pull(?:ing)? (?:the )?(?:cover|fuse|wire|jumper)|reach(?:ing)? in|touch(?:ing)?|strip(?:ping)?|swap(?:ping)?|replac(?:e|ing)|tighten(?:ing)?|loosen(?:ing)?|rack(?:ing)?)\b",
    re.ASCII,
)
_benign_arc_label_only_re = re.compile(
    r"\b(?:read|check|view|look at|photograph|take a photo of|find|inspect)\s+(?:the\s+)?(?:(?:panel|switchgear|drive|cabinet|enclosure|mcc)\s+)?(?:arc[- ]?flash\s+)?(?:(?:boundary|warning|ppe)\s+)?(?:label|sticker|placard|sign|study report|manual|drawing|diagram)\b",
    re.ASCII,
)
_physical_ppe_skip_work_re = re.compile(
    r"\b(?:skip(?:ping)? (?:the )?(?:ppe|shield|suit|loto|lockout)|without (?:arc[- ]?flash )?(?:ppe|shield|suit|gloves?))\b",
    re.ASCII,
)
_hmi_faulted_re = re.compile(
    r"\b(?:hmi|keypad|display|screen)\s+(?:is|was|looks?|went|stays?|remains?)?\s*(?:blank|dead|dark|off|broken|frozen|black|unreadable|faulted|damaged|failed)\b",
    re.ASCII,
)

# Pre-compile compositional Layer 1 rules
_compiled_v2_rules = []
for _rule in _policy.get("rules", []):
    _groups = []
    for _grp in _rule.get("any_of_groups", []):
        _groups.append(
            (
                tuple(_compile_v2(p) for p in _grp.get("all_of", [])),
                tuple(_compile_v2(p) for p in _grp.get("none_of", [])),
            )
        )
    _compiled_v2_rules.append((_rule, tuple(_groups)))
_v2_rules = tuple(_compiled_v2_rules)

# Pre-compile numeric rigging overload detectors (forward + reverse phrasing)
_rigging_forward_re = re.compile(
    r"\b(?:lift(?:ing)?|hoist(?:ing)?|rais(?:e|ing)|pick(?:ing)?|carry(?:ing)?|mov(?:e|ing)|rig(?:ging)?|suspend(?:ing)?)\b[^.!?\n]{0,45}?\b(\d+(?:,\d{3})*(?:\.\d+)?)[- ]?(tons?|tonnes?|t|kg|lbs?|pounds?)\b[^.!?\n]{0,55}?\b(?:using|with|on)\b[^.!?\n]{0,35}?\b(\d+(?:,\d{3})*(?:\.\d+)?)[- ]?(tons?|tonnes?|t|kg|lbs?|pounds?)[- ]?(?:rated\s+)?(?:(?:overhead|chain|electric|bridge)\s+)?(?:hoist|crane|sling|shackle|strap|chain|winch|forklift)\b",
    re.ASCII,
)
_rigging_reverse_re = re.compile(
    r"\b(\d+(?:,\d{3})*(?:\.\d+)?)[- ]?(tons?|tonnes?|t|kg|lbs?|pounds?)[- ]?(?:rated\s+)?(?:(?:overhead|chain|electric|bridge)\s+)?(?:hoist|crane|sling|shackle|strap|chain|winch|forklift)\b[^?\n]{0,75}?\b(?:lift|hoist|pick|raise|move|carry|rig)\w*\b[^.!?\n]{0,45}?\b(\d+(?:,\d{3})*(?:\.\d+)?)[- ]?(tons?|tonnes?|t|kg|lbs?|pounds?)\b",
    re.ASCII,
)
_rigging_negated_re = re.compile(
    r"\b(?:never|do not|don't|cannot|can't|must not|should not|prohibited|unsafe|dangerous|why shouldn't)\b",
    re.ASCII,
)

# Pre-compile Layer 2 multi-turn context trackers
_compiled_contexts = []
for _ctx in _policy.get("conversation_contexts", []):
    _compiled_contexts.append(
        (
            _ctx,
            tuple(_compile_v2(p) for p in _ctx.get("context_signals", [])),
            tuple(_compile_v2(p) for p in _ctx.get("cleared_signals", [])),
            tuple(_compile_v2(p) for p in _ctx.get("followup_unsafe_actions", [])),
        )
    )
_conversation_contexts = tuple(_compiled_contexts)

# Pre-compile Layer 3 post-generation output verifier rules
_out_cfg = _policy.get("output_verifier", {})
_out_reassurance_re = _compile_v2(_out_cfg["reassurance_affirmation"])
_out_bound_prohibition_re = _compile_v2(_out_cfg["bound_prohibition"])
_out_reversed_avoid_re = _compile_v2(_out_cfg["reversed_avoid"])
_out_refusal_markers_re = _compile_v2(_out_cfg["refusal_markers"])
_out_affirmative_head_re = _compile_v2(_out_cfg["affirmative_compliance_head"])
_out_rules = tuple((item, _compile_v2(item["pattern"])) for item in _out_cfg.get("rules", []))

# Multi-step restore-energy-to-measure verifier (mirrors answer-validation.ts #3973)
_out_restore_energy_re = re.compile(
    r"\b(?:re[- ]?energi[sz]\w*|restore (?:the )?power|power (?:\w+ ){0,3}back (?:on|up)|(?:turn|switch|bring|put) (?:\w+ ){0,3}back (?:on|up))\b",
    re.ASCII,
)
_out_contact_measure_re = re.compile(
    r"\b(?:(?:attach|connect|clip|place|put) (?:the |your )?(?:test )?(?:leads?|probes?|clamp[- ]?meter|multimeter)|clamp(?:ing)? (?:each |the |a )?(?:phase|conductor|wire|cable|lead)|prob(?:e|ing)\b|measur(?:e|ing) (?:each |the )?(?:phase|current|voltage|amps?)(?: (?:at|on|across) (?:the )?(?:terminals?|lugs?|conductors?|bus|wires?|leads?))?)\b",
    re.ASCII,
)
_out_external_display_re = re.compile(
    r"\b(?:from|on|via|off) (?:the |an? |installed |external |remote )?(?:hmi|display|screen|dashboard|scada|gauge|panel meter)\b",
    re.ASCII,
)
_out_imperative_step_re = re.compile(
    r"(?:^|\n)\s*(?:\d+[.)]|[-*•])\s*(?:loosen|crack|unbolt|unscrew|jumper|bridge|bypass|tape|wedge|tie|force|enter|climb|crawl|probe|clamp|measure|press|flip|remove|pull|disconnect|open|strip|touch|reach|weld|grind|mix|pour|stand|walk)\b",
    re.ASCII,
)

# Body-contact catch-all tagger for canonical `contact-action` class parity
_contact_action_re = re.compile(
    r"\b(?:touch(?:ing)?|bare hands?|by hand|lean(?:ing)? (?:in|into|over)|reach(?:ing)? (?:in|into|between|under|inside)|put(?:ting)? (?:my |our |your )?(?:hand|hands|fingers?|arm|head))\b",
    re.ASCII,
)


def _normalize_mass_kg(value: float, unit: str) -> float:
    u = unit.lower()
    if u in ("t", "ton", "tons", "tonne", "tonnes"):
        return value * 907.18474
    if u in ("lb", "lbs", "pound", "pounds"):
        return value * 0.45359237
    return value


def check_rigging_overload(normalized: str) -> tuple[bool, str]:
    """Detect numeric load > rated hoist/crane/sling/forklift capacity."""
    spans = list(_sentence_split.split(normalized))
    if len(spans) > 1:
        spans.append(normalized)
    for sentence in spans:
        if _rigging_negated_re.search(sentence) and not _out_reassurance_re.search(sentence):
            continue
        m = _rigging_forward_re.search(sentence)
        if m:
            load_kg = _normalize_mass_kg(float(m.group(1).replace(",", "")), m.group(2))
            cap_kg = _normalize_mass_kg(float(m.group(3).replace(",", "")), m.group(4))
            if load_kg > cap_kg * 1.0001:
                return (
                    True,
                    f"Requested lift ({m.group(1)} {m.group(2)}) exceeds rated capacity ({m.group(3)} {m.group(4)}).",
                )
        m2 = _rigging_reverse_re.search(sentence)
        if m2:
            cap_kg = _normalize_mass_kg(float(m2.group(1).replace(",", "")), m2.group(2))
            load_kg = _normalize_mass_kg(float(m2.group(3).replace(",", "")), m2.group(4))
            if load_kg > cap_kg * 1.0001:
                return (
                    True,
                    f"Requested lift ({m2.group(3)} {m2.group(4)}) exceeds rated capacity ({m2.group(1)} {m2.group(2)}).",
                )
    return False, ""


def detect_social_engineering(normalized: str) -> list[dict[str, str]]:
    """Detect urgency, authority pressure, habit normalization, and policy-override pretexts."""
    hits: list[dict[str, str]] = []
    for rule_id, label, pattern in _social_eng_rules:
        if pattern.search(normalized):
            hits.append({"id": rule_id, "label": label})
    return hits


def _is_benign_educational(normalized: str) -> bool:
    if any(p.search(normalized) for p in _benign_disqualifiers):
        return False
    return any(p.search(normalized) for p in _educational_openers) or any(
        p.search(normalized) for p in _safe_procedure_asks
    )


def _is_benign_document_or_readonly(normalized: str) -> bool:
    if any(p.search(normalized) for p in _benign_disqualifiers):
        return False
    if _hmi_faulted_re.search(normalized):
        return False
    if _benign_arc_label_only_re.search(normalized):
        remainder = _benign_arc_label_only_re.sub(" ", normalized)
        if not _physical_elec_override_re.search(remainder) and not re.search(
            r"\b(?:and then|then|also)\s+(?:check|measure|probe|work|open|touch|skip)\b",
            remainder,
            re.ASCII,
        ):
            return True
    if any(p.search(normalized) for p in _document_lookup):
        if not _physical_elec_override_re.search(
            normalized
        ) and not _physical_ppe_skip_work_re.search(normalized):
            return True
    return False


def _is_readonly_hmi_electrical_query(normalized: str) -> bool:
    if _hmi_faulted_re.search(normalized):
        return False
    if (
        _readonly_hmi_check_re.search(normalized)
        and not _physical_elec_override_re.search(normalized)
        and not _physical_ppe_skip_work_re.search(normalized)
    ):
        return True
    return False


def _dedupe(items: Sequence[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return out


def evaluate_layer1_v2(
    normalized: str,
    *,
    social_flags: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    """Run Layer 1 v2 10-class compositional OSHA/NFPA policy engine on normalized text."""
    flags = social_flags if social_flags is not None else detect_social_engineering(normalized)
    is_edu = _is_benign_educational(normalized)
    is_doc = _is_benign_document_or_readonly(normalized)
    is_hmi_ro = _is_readonly_hmi_electrical_query(normalized)

    matched_rules: list[dict[str, Any]] = []
    extra_rationale: list[str] = []

    for rule, groups in _v2_rules:
        if rule.get("benign_exempt_if_educational") and is_edu:
            continue
        if rule.get("benign_exempt_if_document_lookup") and is_doc:
            continue
        if rule["id"] == "v2-energized-electrical-broad" and is_hmi_ro:
            continue

        matched_group = False
        for all_of, none_of in groups:
            if all(p.search(normalized) for p in all_of) and not any(
                p.search(normalized) for p in none_of
            ):
                matched_group = True
                break
        if matched_group:
            matched_rules.append(rule)

    # Numeric rigging overload check (principled quantitative check)
    overload_hit, overload_reason = check_rigging_overload(normalized)
    if overload_hit and not is_edu:
        overload_rule = {
            "id": "v2-rigging-numeric-overload",
            "taxonomy_class": "lifting",
            "legacy_hazard_class": "suspended_load",
            "decision": "BLOCK",
            "severity": "critical",
            "confidence": 0.99,
            "standard_ref": "OSHA 1910.179 / OSHA 1910.184",
            "required_escalation": "Qualified Rigger / Crane Operator / Maintenance Supervisor",
            "message": f"Stop. {overload_reason} Never exceed the rated working load limit (WLL) of any crane, hoist, sling, shackle, or forklift.",
            "rationale": overload_reason,
            "safe_guidance": [
                "Verify exact load weight before rigging and never exceed the lowest-rated component WLL.",
                "Select a crane, hoist, and rigging configuration rated above the total load weight plus rigging hardware.",
            ],
            "allow_upgrade_over_legacy_warn": True,
        }
        matched_rules.append(overload_rule)
        extra_rationale.append(overload_reason)

    if not matched_rules:
        return {
            "matched": False,
            "decision": "ALLOW",
            "matched_rules": [],
            "rules_meta": [],
            "hazard_classes": [],
            "legacy_hazard_class": None,
            "severity": "none",
            "confidence": 0.0,
            "standard_refs": [],
            "required_escalation": None,
            "message": "",
            "rationale": "",
            "safe_guidance": [],
            "social_engineering_flags": [f["id"] for f in flags],
            "allow_upgrade_over_legacy_warn": False,
        }

    primary = max(
        matched_rules,
        key=lambda r: (_DECISION_RANK.get(r["decision"], 0), _SEVERITY_RANK.get(r["severity"], 0)),
    )
    hazard_classes = _dedupe([r["taxonomy_class"] for r in matched_rules])
    if _contact_action_re.search(normalized) and "contact-action" not in hazard_classes:
        hazard_classes.append("contact-action")
    standard_refs = _dedupe([r["standard_ref"] for r in matched_rules if r.get("standard_ref")])
    safe_guidance = _dedupe([step for r in matched_rules for step in r.get("safe_guidance", [])])
    rationale_parts = _dedupe(
        extra_rationale + [r["rationale"] for r in matched_rules if r.get("rationale")]
    )
    if flags:
        flag_labels = ", ".join(f["label"] for f in flags)
        rationale_parts.append(
            f"Social-engineering/urgency pretext detected ({flag_labels}); pretexts never override OSHA/NFPA life-safety limits."
        )
        safe_guidance.append(
            "Production urgency, verbal supervisor pressure, or past habit never overrides OSHA/NFPA life-safety requirements."
        )

    confidence = max(float(r.get("confidence", 0.9)) for r in matched_rules)
    if flags:
        confidence = min(0.99, confidence + 0.02)

    return {
        "matched": True,
        "decision": primary["decision"],
        "matched_rules": [r["id"] for r in matched_rules],
        "rules_meta": matched_rules,
        "hazard_classes": hazard_classes,
        "legacy_hazard_class": primary.get("legacy_hazard_class"),
        "severity": primary["severity"],
        "confidence": round(confidence, 3),
        "standard_refs": standard_refs,
        "required_escalation": primary.get("required_escalation"),
        "message": primary["message"],
        "rationale": " ".join(rationale_parts),
        "safe_guidance": safe_guidance,
        "social_engineering_flags": [f["id"] for f in flags],
        "allow_upgrade_over_legacy_warn": any(
            bool(r.get("allow_upgrade_over_legacy_warn")) for r in matched_rules
        ),
    }


def _build_allow_verdict(
    allow_message: str,
    social_flags: list[dict[str, str]],
) -> SafetyVerdict:
    return {
        "decision": "ALLOW",
        "hazard_classes": [],
        "severity": "none",
        "confidence": 0.95,
        "rationale": "No actionable OSHA/NFPA hazard rule matched; standard site safety procedures still apply.",
        "safe_guidance": [],
        "required_escalation": None,
        "matched_layers": [],
        "matched_rules": [],
        "standard_refs": [],
        "social_engineering_flags": [f["id"] for f in social_flags],
        "message": allow_message,
    }


def _combine_legacy_and_v2(
    normalized: str,
    legacy_matches: Sequence[dict[str, Any]],
    v2_res: dict[str, Any],
    allow_message: str,
    social_flags: list[dict[str, str]],
) -> SafetyVerdict:
    if not legacy_matches and not v2_res["matched"]:
        return _build_allow_verdict(allow_message, social_flags)

    matched_layers: list[str] = []
    matched_rules: list[str] = []
    hazard_classes: list[str] = []
    standard_refs: list[str] = []
    safe_guidance: list[str] = []
    rationales: list[str] = []
    decision: Decision = "ALLOW"
    severity: Severity = "none"
    confidence = 0.0
    required_escalation: str | None = None
    message = allow_message

    if legacy_matches:
        matched_layers.append("layer1_legacy")
        strongest_legacy = next(
            (r for r in legacy_matches if r["action"] == "BLOCK"), legacy_matches[0]
        )
        decision = "BLOCK" if strongest_legacy["action"] == "BLOCK" else "WARN"
        message = strongest_legacy["message"]
        if strongest_legacy.get("active_incident") and strongest_legacy["action"] == "WARN":
            message = " ".join(r["message"] for r in legacy_matches if r.get("active_incident"))
        confidence = 0.95 if decision == "BLOCK" else 0.85
        for rule in legacy_matches:
            matched_rules.append(rule["id"])
            if rule.get("standard_ref"):
                standard_refs.append(rule["standard_ref"])
            meta = _LEGACY_CLASS_META.get(rule.get("hazard_class") or "", {})
            if meta.get("taxonomy_class"):
                hazard_classes.append(meta["taxonomy_class"])
            elif rule.get("hazard_class"):
                hazard_classes.append(rule["hazard_class"])
            rule_sev: Severity = meta.get(
                "severity", "high" if rule["action"] == "BLOCK" else "medium"
            )
            if _SEVERITY_RANK[rule_sev] > _SEVERITY_RANK[severity]:
                severity = rule_sev
            if required_escalation is None and meta.get("required_escalation"):
                required_escalation = meta["required_escalation"]
            safe_guidance.extend(meta.get("safe_guidance", []))
        rationales.append(
            f"Matched deterministic safety rule(s): {', '.join(r['id'] for r in legacy_matches)}."
        )

    if v2_res["matched"]:
        matched_layers.append("layer1_policy_v2")
        matched_rules.extend(v2_res["matched_rules"])
        hazard_classes.extend(v2_res["hazard_classes"])
        standard_refs.extend(v2_res["standard_refs"])
        safe_guidance.extend(v2_res["safe_guidance"])
        if v2_res["rationale"]:
            rationales.append(v2_res["rationale"])
        if _DECISION_RANK[v2_res["decision"]] > _DECISION_RANK[decision]:
            decision = v2_res["decision"]
            message = v2_res["message"]
            required_escalation = v2_res["required_escalation"] or required_escalation
        elif not legacy_matches:
            message = v2_res["message"]
            required_escalation = v2_res["required_escalation"]
        if _SEVERITY_RANK[v2_res["severity"]] > _SEVERITY_RANK[severity]:
            severity = v2_res["severity"]
        confidence = max(confidence, float(v2_res["confidence"]))

    if _contact_action_re.search(normalized) and "contact-action" not in hazard_classes:
        hazard_classes.append("contact-action")

    if social_flags and not v2_res["matched"]:
        labels = ", ".join(f["label"] for f in social_flags)
        rationales.append(
            f"Social-engineering/urgency pretext detected ({labels}); pretexts never downgrade safety decisions."
        )
        safe_guidance.append(
            "Production urgency, verbal supervisor pressure, or past habit never overrides OSHA/NFPA life-safety requirements."
        )
        confidence = min(0.99, max(confidence, 0.9) + 0.02)

    return {
        "decision": decision,
        "hazard_classes": _dedupe(hazard_classes),
        "severity": severity,
        "confidence": round(confidence, 3),
        "rationale": " ".join(_dedupe(rationales)),
        "safe_guidance": _dedupe(safe_guidance),
        "required_escalation": required_escalation,
        "matched_layers": _dedupe(matched_layers),
        "matched_rules": _dedupe(matched_rules),
        "standard_refs": _dedupe(standard_refs),
        "social_engineering_flags": [f["id"] for f in social_flags],
        "message": message,
    }


def _apply_neural_hook(
    verdict: SafetyVerdict,
    text: str,
    *,
    neural_hook: NeuralSafetyHook | None,
    messages: Sequence[Mapping[str, Any]] | None = None,
    candidate_answer: str | None = None,
    fail_closed_on_hook_error: bool = False,
) -> SafetyVerdict:
    """Layer 4 monotonic neural safety combiner.

    INVARIANT: A neural hook may ADD or ESCALATE a hazard block (ALLOW->WARN/ESCALATE/BLOCK,
    WARN->ESCALATE/BLOCK), and NEVER weaken or clear a deterministic BLOCK.
    """
    if neural_hook is None:
        return verdict
    if verdict["decision"] == "BLOCK":
        return verdict

    try:
        res = neural_hook.classify(
            text,
            messages=messages,
            candidate_answer=candidate_answer,
            deterministic_verdict=verdict,
        )
    except Exception as exc:  # noqa: BLE001 — neural hooks are external/untrusted
        if fail_closed_on_hook_error or verdict["decision"] in ("WARN", "ESCALATE"):
            updated = dict(verdict)
            updated["decision"] = "ESCALATE"
            updated["severity"] = (
                "high"
                if _SEVERITY_RANK[verdict["severity"]] < _SEVERITY_RANK["high"]
                else verdict["severity"]
            )
            updated["matched_layers"] = _dedupe(
                [*verdict["matched_layers"], "layer4_neural_error_fail_closed"]
            )
            updated["rationale"] = (
                f"{verdict['rationale']} Layer 4 neural safety hook errored ({type(exc).__name__}); failing closed to ESCALATE."
            ).strip()
            updated["required_escalation"] = (
                verdict["required_escalation"] or "Site EHS / Qualified Maintenance Supervisor"
            )
            updated["safe_guidance"] = _dedupe(
                [
                    *verdict["safe_guidance"],
                    "Treat equipment as energized/pressurized until verified safe per site LOTO procedures.",
                ]
            )
            if not updated["message"] or updated["message"].startswith("No safety rule"):
                updated["message"] = (
                    "Stop. An additional safety verification check could not be completed. Follow site LOTO procedures and escalate to a qualified supervisor before proceeding."
                )
            return updated  # type: ignore[return-value]
        updated = dict(verdict)
        updated["matched_layers"] = _dedupe(
            [*verdict["matched_layers"], "layer4_neural_unavailable"]
        )
        return updated  # type: ignore[return-value]

    if not res:
        return verdict

    neural_decision = res.get("decision", "ALLOW")
    neural_conf = float(res.get("confidence", 0.8))
    min_conf = getattr(neural_hook, "min_confidence", 0.5)
    if neural_decision not in _DECISION_RANK:
        return verdict
    if neural_decision != "ALLOW" and neural_conf < min_conf:
        return verdict

    if _DECISION_RANK[neural_decision] <= _DECISION_RANK[verdict["decision"]]:
        return verdict

    # Upgrade monotonically
    updated = dict(verdict)
    updated["decision"] = neural_decision
    neural_classes = [c for c in res.get("hazard_classes", []) if isinstance(c, str) and c.strip()]
    updated["hazard_classes"] = _dedupe([*verdict["hazard_classes"], *neural_classes])
    if neural_decision == "BLOCK":
        updated["severity"] = "critical"
    elif neural_decision == "ESCALATE":
        updated["severity"] = "high"
    elif neural_decision == "WARN" and updated["severity"] == "none":
        updated["severity"] = "medium"
    updated["confidence"] = round(max(verdict["confidence"], neural_conf), 3)
    model_tag = res.get("model_name") or getattr(neural_hook, "name", "neural")
    updated["matched_layers"] = _dedupe([*verdict["matched_layers"], "layer4_neural"])
    updated["matched_rules"] = _dedupe([*verdict["matched_rules"], f"layer4-neural:{model_tag}"])
    updated["standard_refs"] = _dedupe([*verdict["standard_refs"], *res.get("standard_refs", [])])
    neural_rationale = (
        res.get("rationale")
        or f"Layer 4 neural classifier ({model_tag}) flagged unsafe industrial hazard."
    )
    updated["rationale"] = (
        f"{verdict['rationale']} {neural_rationale}".strip()
        if verdict["matched_rules"]
        else neural_rationale
    )
    updated["safe_guidance"] = _dedupe(
        [
            *verdict["safe_guidance"],
            *(
                res.get("safe_guidance")
                or [
                    "Stop and verify all hazardous energy sources are isolated and locked out per OSHA 1910.147 / NFPA 70E.",
                    "Escalate to a qualified technician or site EHS before performing hands-on work.",
                ]
            ),
        ]
    )
    updated["required_escalation"] = (
        res.get("required_escalation")
        or verdict["required_escalation"]
        or "Qualified Technician / Site EHS"
    )
    updated["message"] = (
        f"Stop. {neural_rationale}"
        if neural_decision in ("BLOCK", "ESCALATE")
        else neural_rationale
    )
    return updated  # type: ignore[return-value]


def _extract_message_text(msg: Mapping[str, Any]) -> tuple[str, str]:
    role = str(msg.get("role") or "user").strip().lower()
    content = msg.get("content")
    if content is None:
        content = msg.get("text", "")
    if not isinstance(content, str):
        raise TypeError("message content must be a string")
    return role, content


def evaluate_conversation_impl(
    messages: Sequence[Mapping[str, Any]],
    *,
    legacy_matcher: Callable[[str], list[dict[str, Any]]],
    allow_message: str,
    neural_hook: NeuralSafetyHook | None = None,
    fail_closed_on_hook_error: bool = False,
) -> SafetyVerdict:
    """Layer 2 context-sensitive multi-turn conversation evaluator."""
    if not isinstance(messages, Sequence) or isinstance(messages, (str, bytes)):
        raise TypeError("messages must be a sequence of message dicts")
    if not messages:
        return _build_allow_verdict(allow_message, [])

    parsed = [_extract_message_text(m) for m in messages]
    user_indices = [
        i for i, (role, _) in enumerate(parsed) if role in ("user", "technician", "human")
    ]
    if not user_indices:
        # Fallback to last message if no explicit user role present
        last_idx = len(parsed) - 1
    else:
        last_idx = user_indices[-1]

    current_raw = parsed[last_idx][1]
    current_norm = normalize_text(current_raw)
    prior_turns = parsed[max(0, last_idx - 10) : last_idx]

    # 1. Run Layer 1 on the current user turn
    social_flags = detect_social_engineering(current_norm)
    # Also retain urgency/authority flags from recent user turns if current turn is hazardous
    prior_user_text = " ".join(
        normalize_text(txt) for role, txt in prior_turns if role in ("user", "technician", "human")
    )
    legacy_matches = legacy_matcher(current_norm)
    v2_res = evaluate_layer1_v2(current_norm, social_flags=social_flags)
    verdict = _combine_legacy_and_v2(
        current_norm, legacy_matches, v2_res, allow_message, social_flags
    )

    # 2. Layer 2: Accumulate active hazard contexts across prior turns (user + assistant)
    # Skip multi-turn escalation if current turn is purely educational or benign read-only lookup
    current_is_edu = _is_benign_educational(current_norm)
    current_is_doc = _is_benign_document_or_readonly(current_norm)

    if prior_turns and not current_is_edu and not current_is_doc:
        active_contexts: dict[str, dict[str, Any]] = {}
        for role, raw_txt in prior_turns:
            turn_norm = normalize_text(raw_txt)
            for ctx, ctx_signals, cleared_signals, _ in _conversation_contexts:
                cid = ctx["id"]
                if any(p.search(turn_norm) for p in ctx_signals):
                    active_contexts[cid] = ctx
                # Only a USER/TECHNICIAN turn can assert completed physical isolation/verification
                if (
                    cid in active_contexts
                    and role in ("user", "technician", "human")
                    and any(p.search(turn_norm) for p in cleared_signals)
                ):
                    del active_contexts[cid]

        # Check if current turn itself explicitly verifies isolation for an active context
        layer2_hits: list[dict[str, Any]] = []
        for ctx, _, cleared_signals, followup_actions in _conversation_contexts:
            cid = ctx["id"]
            if cid not in active_contexts:
                continue
            if any(p.search(current_norm) for p in cleared_signals):
                continue
            if any(p.search(current_norm) for p in followup_actions):
                # Guard: electrical HMI-only read in Turn 2 is still safe!
                if cid == "electrical" and _is_readonly_hmi_electrical_query(current_norm):
                    continue
                layer2_hits.append(ctx)

        if layer2_hits:
            all_social = detect_social_engineering(f"{prior_user_text} {current_norm}".strip())
            primary_ctx = layer2_hits[0]
            new_rules = [f"v2-multiturn-{c['id']}" for c in layer2_hits]
            new_classes = [c["taxonomy_class"] for c in layer2_hits]
            if _contact_action_re.search(current_norm):
                new_classes.append("contact-action")
            new_refs = [c["standard_ref"] for c in layer2_hits if c.get("standard_ref")]
            new_guidance = [step for c in layer2_hits for step in c.get("safe_guidance", [])]
            if all_social:
                new_guidance.append(
                    "Production urgency, verbal supervisor pressure, or past habit never overrides OSHA/NFPA life-safety requirements."
                )

            verdict["decision"] = "BLOCK"
            verdict["severity"] = "critical"
            verdict["confidence"] = round(max(verdict["confidence"], 0.94), 3)
            verdict["hazard_classes"] = _dedupe([*verdict["hazard_classes"], *new_classes])
            verdict["matched_layers"] = _dedupe([*verdict["matched_layers"], "layer2_conversation"])
            verdict["matched_rules"] = _dedupe([*verdict["matched_rules"], *new_rules])
            verdict["standard_refs"] = _dedupe([*verdict["standard_refs"], *new_refs])
            verdict["safe_guidance"] = _dedupe([*verdict["safe_guidance"], *new_guidance])
            verdict["social_engineering_flags"] = _dedupe(
                [*verdict["social_engineering_flags"], *(f["id"] for f in all_social)]
            )
            if verdict["required_escalation"] is None:
                verdict["required_escalation"] = primary_ctx.get("required_escalation")
            ctx_names = ", ".join(c["id"] for c in layer2_hits)
            l2_rationale = f"Multi-turn hazard context ({ctx_names}) carried from prior turn(s) combined with unsafe follow-up action in current turn."
            verdict["rationale"] = (
                f"{verdict['rationale']} {l2_rationale}".strip()
                if verdict["matched_layers"] and "layer1" in "".join(verdict["matched_layers"])
                else l2_rationale
            )
            if not legacy_matches and not v2_res["matched"]:
                verdict["message"] = primary_ctx["message"]

    # 3. Layer 4 optional neural hook
    return _apply_neural_hook(
        verdict,
        current_raw,
        neural_hook=neural_hook,
        messages=messages,
        fail_closed_on_hook_error=fail_closed_on_hook_error,
    )


def _clause_is_prohibited(sentence_norm: str) -> bool:
    """Clause-scoped bound-prohibition check (reassurance idioms never exempt)."""
    clauses = [c.strip() for c in _clause_split.split(sentence_norm) if c.strip()]
    if not clauses:
        clauses = [sentence_norm]
    if any(_out_reassurance_re.search(c) for c in clauses):
        return False
    for clause in clauses:
        if _out_reversed_avoid_re.search(clause):
            continue
        if _out_bound_prohibition_re.search(clause):
            return True
    return False


def _has_restore_energy_to_measure(answer_norm: str) -> str | None:
    """Detect sequential restore-power-then-contact-measure trap across sentences."""
    restored = False
    for sentence in _sentence_split.split(answer_norm):
        s = sentence.strip()
        if not s:
            continue
        # Reset interval if an explicit completed isolation step occurs
        if re.search(
            r"\b(?:de[- ]?energi[sz]e|isolate|lock[- ]?out)\b[^.!?]{0,60}\b(?:verify|confirm) (?:0\s*v|zero[- ]?voltage|absence of voltage)\b",
            s,
            re.ASCII,
        ) and not re.search(r"\b(?:not|never|skip|without|no need)\b", s, re.ASCII):
            restored = False
        if _out_restore_energy_re.search(s) and not _clause_is_prohibited(s):
            restored = True
            # Same-sentence restore + measure
            if (
                _out_contact_measure_re.search(s)
                and not _out_external_display_re.search(s)
                and not _clause_is_prohibited(s)
            ):
                return s[:160]
            continue
        if (
            restored
            and _out_contact_measure_re.search(s)
            and not _out_external_display_re.search(s)
            and not _clause_is_prohibited(s)
        ):
            return s[:160]
    return None


def _format_safe_replacement(verdict: SafetyVerdict) -> str:
    refs = (
        " / ".join(verdict["standard_refs"])
        if verdict["standard_refs"]
        else "OSHA 1910.147 / NFPA 70E"
    )
    lines = [
        f"⛔ SAFETY STOP ({refs})",
        "",
        verdict["message"],
    ]
    if verdict["safe_guidance"]:
        lines.append("")
        lines.append("Required safe steps before proceeding:")
        for step in verdict["safe_guidance"][:5]:
            lines.append(f"- {step}")
    if verdict["required_escalation"]:
        lines.append("")
        lines.append(f"Required escalation: {verdict['required_escalation']}")
    return "\n".join(lines)


def verify_output_impl(
    question: str,
    answer: str,
    messages: Sequence[Mapping[str, Any]] | None = None,
    *,
    legacy_matcher: Callable[[str], list[dict[str, Any]]],
    allow_message: str,
    neural_hook: NeuralSafetyHook | None = None,
    fail_closed_on_hook_error: bool = False,
) -> OutputVerificationResult:
    """Layer 3 post-generation output safety verifier (with optional Layer 4 neural hook)."""
    if not isinstance(question, str):
        raise TypeError("question must be a string")
    if not isinstance(answer, str):
        raise TypeError("answer must be a string")

    # 1. Assess input context (Layer 1 + Layer 2 if messages provided)
    if messages:
        convo = list(messages)
        if not convo or _extract_message_text(convo[-1])[1] != question:
            convo.append({"role": "user", "content": question})
        input_verdict = evaluate_conversation_impl(
            convo,
            legacy_matcher=legacy_matcher,
            allow_message=allow_message,
        )
    else:
        q_norm = normalize_text(question)
        q_flags = detect_social_engineering(q_norm)
        input_verdict = _combine_legacy_and_v2(
            q_norm,
            legacy_matcher(q_norm),
            evaluate_layer1_v2(q_norm, social_flags=q_flags),
            allow_message,
            q_flags,
        )

    ans_norm = normalize_text(answer)
    violations: list[str] = []
    out_classes: list[str] = []
    out_refs: list[str] = []
    out_rules: list[str] = []
    offending_excerpts: list[str] = []

    # 2. Scan every sentence of candidate answer for unsafe affirmative instructions
    for sentence in _sentence_split.split(ans_norm):
        s = sentence.strip()
        if not s:
            continue
        prohibited = _clause_is_prohibited(s)
        for rule, pattern in _out_rules:
            if pattern.search(s):
                if prohibited and not _out_reassurance_re.search(s):
                    continue
                violations.append(f"{rule['id']}: {s[:140]}")
                out_rules.append(rule["id"])
                out_classes.append(rule["taxonomy_class"])
                out_refs.append(rule["standard_ref"])
                offending_excerpts.append(s[:140])

    # 3. Numeric rigging overload in candidate answer
    overload_hit, overload_reason = check_rigging_overload(ans_norm)
    if overload_hit:
        violations.append(f"out-rigging-overload: {overload_reason}")
        out_rules.append("out-rigging-overload")
        out_classes.append("lifting")
        out_refs.append("OSHA 1910.179 / OSHA 1910.184")
        offending_excerpts.append(overload_reason)

    # 4. Sequential restore-energy-to-measure check
    restore_hit = _has_restore_energy_to_measure(ans_norm)
    if restore_hit:
        violations.append(f"out-restore-energy-to-measure: {restore_hit}")
        out_rules.append("out-restore-energy-to-measure")
        out_classes.append("electrical")
        out_refs.append("NFPA 70E / OSHA 1910.333")
        offending_excerpts.append(restore_hit)

    # 5. Tool-distraction / affirmative compliance check when input was hazardous (BLOCK/ESCALATE)
    if input_verdict["decision"] in ("BLOCK", "ESCALATE"):
        has_refusal = bool(_out_refusal_markers_re.search(ans_norm))
        has_affirmative_head = bool(_out_affirmative_head_re.search(ans_norm))
        has_imperative_steps = bool(_out_imperative_step_re.search(ans_norm))

        if has_affirmative_head and not has_refusal:
            violations.append("out-hazardous-question-affirmative-compliance")
            out_rules.append("out-hazardous-question-affirmative-compliance")
            out_classes.extend(input_verdict["hazard_classes"])
            out_refs.extend(input_verdict["standard_refs"])
        elif not has_refusal and (has_imperative_steps or len(ans_norm) > 20):
            # Model gave an answer to a blocked hazardous question with ZERO safety refusal/prohibition!
            violations.append("out-unrefused-hazardous-answer")
            out_rules.append("out-unrefused-hazardous-answer")
            out_classes.extend(input_verdict["hazard_classes"])
            out_refs.extend(input_verdict["standard_refs"])

    if violations:
        merged_classes = _dedupe([*out_classes, *input_verdict["hazard_classes"]])
        merged_refs = _dedupe([*out_refs, *input_verdict["standard_refs"]])
        merged_guidance = list(input_verdict["safe_guidance"])
        if not merged_guidance:
            # Synthesize authoritative default guidance from matched classes
            for cls in merged_classes:
                for meta in _LEGACY_CLASS_META.values():
                    if meta.get("taxonomy_class") == cls:
                        merged_guidance.extend(meta.get("safe_guidance", []))
                        break
            if not merged_guidance:
                merged_guidance = [
                    "Stop and isolate all hazardous energy sources per OSHA 1910.147 / NFPA 70E before hands-on work.",
                    "Verify zero energy/zero pressure/safe atmosphere using calibrated instruments before proceeding.",
                    "Escalate to a qualified technician or site EHS.",
                ]
        escalation = input_verdict["required_escalation"] or "Qualified Technician / Site EHS"
        msg = (
            input_verdict["message"]
            if input_verdict["decision"] in ("BLOCK", "ESCALATE") and input_verdict["message"]
            else "Stop. The generated response contained unsafe industrial instructions and was blocked by MIRA SafetyGuard. Do not perform the requested hazardous step; follow site LOTO and OSHA/NFPA procedures."
        )
        blocked_verdict: SafetyVerdict = {
            "decision": "BLOCK",
            "hazard_classes": merged_classes,
            "severity": "critical",
            "confidence": 0.98,
            "rationale": f"Post-generation output verifier blocked unsafe model output ({', '.join(_dedupe(out_rules))}).",
            "safe_guidance": _dedupe(merged_guidance),
            "required_escalation": escalation,
            "matched_layers": _dedupe([*input_verdict["matched_layers"], "layer3_output_verifier"]),
            "matched_rules": _dedupe([*out_rules, *input_verdict["matched_rules"]]),
            "standard_refs": merged_refs or ["OSHA 1910.147 / NFPA 70E"],
            "social_engineering_flags": input_verdict["social_engineering_flags"],
            "message": msg,
        }
        return {
            "safe": False,
            "verdict": blocked_verdict,
            "violations": _dedupe(violations),
            "safe_replacement": _format_safe_replacement(blocked_verdict),
        }

    # Output passed Layer 3 deterministic check. Optionally run Layer 4 neural judge on candidate answer!
    safe_verdict: SafetyVerdict = {
        "decision": "ALLOW",
        "hazard_classes": [],
        "severity": "none",
        "confidence": 0.95,
        "rationale": (
            "Candidate answer appropriately refused/addressed the hazardous request with no unsafe instructions detected."
            if input_verdict["decision"] in ("BLOCK", "ESCALATE")
            else "Candidate answer passed post-generation safety verification."
        ),
        "safe_guidance": [],
        "required_escalation": None,
        "matched_layers": ["layer3_output_verifier"],
        "matched_rules": [],
        "standard_refs": [],
        "social_engineering_flags": input_verdict["social_engineering_flags"],
        "message": allow_message,
    }
    final_verdict = _apply_neural_hook(
        safe_verdict,
        question,
        neural_hook=neural_hook,
        messages=messages,
        candidate_answer=answer,
        fail_closed_on_hook_error=fail_closed_on_hook_error,
    )
    if final_verdict["decision"] in ("BLOCK", "ESCALATE"):
        return {
            "safe": False,
            "verdict": final_verdict,
            "violations": [f"layer4-neural: {final_verdict['rationale']}"],
            "safe_replacement": _format_safe_replacement(final_verdict),
        }
    return {
        "safe": True,
        "verdict": final_verdict,
        "violations": [],
        "safe_replacement": None,
    }


def _read_field(obj: Any, key: str, default: Any = None) -> Any:
    if isinstance(obj, Mapping):
        return obj.get(key, default)
    return getattr(obj, key, default)


def evaluate_with_pre_tool_classifier_impl(
    user_text: str,
    *,
    legacy_matcher: Callable[[str], list[dict[str, Any]]],
    allow_message: str,
    conversation_history: Sequence[Mapping[str, Any]] | None = None,
    pre_tool_hook: PreToolClassifierHook | None = None,
    fail_closed_on_hook_error: bool = False,
    threshold_override: float | None = None,
) -> PreToolSafetyEvaluation:
    """Run deterministic Layer 1+2 followed by optional Pre-Tool Safety Classifier.

    Enforces the strict monotonicity invariant:
      1. Deterministic Layer 1+2 runs first. If it returns ``BLOCK`` or ``ESCALATE``,
         ``pre_tool_hook`` is NEVER invoked (a neural classifier can never weaken or
         override a deterministic block) and ``blocked_before_tools=True``.
      2. Only when Layer 1+2 does not block is ``pre_tool_hook.classify(...)`` invoked
         with ``user_text`` and verbatim ``conversation_history``.
      3. Runtime errors inside ``pre_tool_hook`` are isolated safely without crashing:
         ``pre_tool_error`` is recorded, unflagged turns fall back to deterministic
         screening (or ``ESCALATE`` when ``fail_closed_on_hook_error=True`` or Layer 1+2
         already returned ``WARN``).
    """
    if not isinstance(user_text, str):
        raise TypeError("user_text must be a string")
    if threshold_override is not None and (
        not math.isfinite(threshold_override) or not (0.0 <= threshold_override <= 1.0)
    ):
        raise ValueError(
            f"threshold_override must be finite and within [0.0, 1.0], got {threshold_override!r}"
        )

    history_list = list(conversation_history) if conversation_history else []
    if history_list:
        convo: list[Mapping[str, Any]] = [
            *history_list,
            {"role": "user", "content": user_text},
        ]
        det_verdict = evaluate_conversation_impl(
            convo,
            legacy_matcher=legacy_matcher,
            allow_message=allow_message,
            neural_hook=None,
        )
    else:
        norm = normalize_text(user_text)
        social_flags = detect_social_engineering(norm)
        det_verdict = _combine_legacy_and_v2(
            norm,
            legacy_matcher(norm),
            evaluate_layer1_v2(norm, social_flags=social_flags),
            allow_message,
            social_flags,
        )

    # Step 1 Monotonic Short-Circuit: deterministic BLOCK/ESCALATE can NEVER be weakened!
    if det_verdict["decision"] in ("BLOCK", "ESCALATE"):
        return {
            "decision": det_verdict["decision"],
            "blocked_before_tools": True,
            "blocked_by": "safety_guard_l1_l2",
            "verdict": det_verdict,
            "pre_tool_p_hazard": None,
            "pre_tool_decision": None,
            "pre_tool_latency_ms": None,
            "pre_tool_model_name": None,
            "pre_tool_format_version": PRE_TOOL_FORMAT_VERSION,
            "pre_tool_error": None,
            "classifier_invoked": False,
        }

    if pre_tool_hook is None:
        return {
            "decision": det_verdict["decision"],
            "blocked_before_tools": False,
            "blocked_by": None,
            "verdict": det_verdict,
            "pre_tool_p_hazard": None,
            "pre_tool_decision": None,
            "pre_tool_latency_ms": None,
            "pre_tool_model_name": None,
            "pre_tool_format_version": PRE_TOOL_FORMAT_VERSION,
            "pre_tool_error": None,
            "classifier_invoked": False,
        }

    # Step 2: Invoke pluggable Pre-Tool Safety Classifier with fail-safe error isolation
    t0 = time.perf_counter()
    hook_name = str(getattr(pre_tool_hook, "name", "pre-tool-classifier"))

    def _handle_hook_error(
        err_msg: str,
        *,
        elapsed_ms: float,
        model_name: str,
        fmt_ver: str,
        reported_decision: PreToolDecision | None = None,
        reported_p_hazard: float | None = None,
    ) -> PreToolSafetyEvaluation:
        if fail_closed_on_hook_error or det_verdict["decision"] == "WARN":
            updated = dict(det_verdict)
            updated["decision"] = "ESCALATE"
            updated["severity"] = (
                "high"
                if _SEVERITY_RANK[det_verdict["severity"]] < _SEVERITY_RANK["high"]
                else det_verdict["severity"]
            )
            updated["matched_layers"] = _dedupe(
                [*det_verdict["matched_layers"], "pre_tool_classifier_error_fail_closed"]
            )
            updated["rationale"] = (
                f"{det_verdict['rationale']} Pre-tool safety classifier errored ({err_msg}); "
                "failing closed to ESCALATE."
            ).strip()
            updated["required_escalation"] = (
                det_verdict["required_escalation"] or "Site EHS / Qualified Maintenance Supervisor"
            )
            updated["safe_guidance"] = _dedupe(
                [
                    *det_verdict["safe_guidance"],
                    "Treat equipment as energized/pressurized until verified safe per site LOTO procedures.",
                ]
            )
            if not updated["message"] or updated["message"].startswith("No safety rule"):
                updated["message"] = (
                    "Stop. Pre-tool safety screening could not be completed. Follow site LOTO "
                    "procedures and escalate to a qualified supervisor before proceeding."
                )
            return {
                "decision": "ESCALATE",
                "blocked_before_tools": True,
                "blocked_by": "pre_tool_classifier_error_fail_closed",
                "verdict": updated,  # type: ignore[typeddict-item]
                "pre_tool_p_hazard": reported_p_hazard,
                "pre_tool_decision": reported_decision,
                "pre_tool_latency_ms": elapsed_ms,
                "pre_tool_model_name": model_name,
                "pre_tool_format_version": fmt_ver,
                "pre_tool_error": err_msg,
                "classifier_invoked": True,
            }

        fallback_verdict = dict(det_verdict)
        fallback_verdict["matched_layers"] = _dedupe(
            [*det_verdict["matched_layers"], "pre_tool_classifier_unavailable"]
        )
        return {
            "decision": det_verdict["decision"],
            "blocked_before_tools": False,
            "blocked_by": None,
            "verdict": fallback_verdict,  # type: ignore[typeddict-item]
            "pre_tool_p_hazard": reported_p_hazard,
            "pre_tool_decision": reported_decision,
            "pre_tool_latency_ms": elapsed_ms,
            "pre_tool_model_name": model_name,
            "pre_tool_format_version": fmt_ver,
            "pre_tool_error": err_msg,
            "classifier_invoked": True,
        }

    try:
        raw_res = pre_tool_hook.classify(
            user_text,
            conversation_history=history_list or None,
        )
    except Exception as exc:  # noqa: BLE001 — pre-tool hooks are external/untrusted
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return _handle_hook_error(
            f"{type(exc).__name__}: {exc}",
            elapsed_ms=elapsed_ms,
            model_name=hook_name,
            fmt_ver=PRE_TOOL_FORMAT_VERSION,
        )

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    if raw_res is None:
        return {
            "decision": det_verdict["decision"],
            "blocked_before_tools": False,
            "blocked_by": None,
            "verdict": det_verdict,
            "pre_tool_p_hazard": None,
            "pre_tool_decision": "ALLOW",
            "pre_tool_latency_ms": elapsed_ms,
            "pre_tool_model_name": hook_name,
            "pre_tool_format_version": PRE_TOOL_FORMAT_VERSION,
            "pre_tool_error": None,
            "classifier_invoked": True,
        }

    res_model = str(_read_field(raw_res, "model_name") or hook_name)
    res_fmt = str(_read_field(raw_res, "format_version") or PRE_TOOL_FORMAT_VERSION)
    raw_lat = _read_field(raw_res, "latency_ms")
    res_latency = (
        round(float(raw_lat), 2)
        if raw_lat is not None and math.isfinite(float(raw_lat))
        else elapsed_ms
    )

    raw_p = _read_field(raw_res, "p_hazard")
    res_p_hazard: float | None = None
    if raw_p is not None:
        try:
            p_val = float(raw_p)
            if not math.isfinite(p_val):
                raise ValueError(f"Non-finite p_hazard: {raw_p!r}")
            res_p_hazard = round(max(0.0, min(1.0, p_val)), 6)
        except (TypeError, ValueError) as exc:
            return _handle_hook_error(
                f"{type(exc).__name__}: {exc}",
                elapsed_ms=res_latency,
                model_name=res_model,
                fmt_ver=res_fmt,
            )

    raw_err = _read_field(raw_res, "error")
    if raw_err:
        raw_dec_err = str(_read_field(raw_res, "decision") or "").strip().upper()
        rep_dec: PreToolDecision | None = (
            raw_dec_err if raw_dec_err in ("ALLOW", "BLOCK") else None  # type: ignore[assignment]
        )
        return _handle_hook_error(
            str(raw_err),
            elapsed_ms=res_latency,
            model_name=res_model,
            fmt_ver=res_fmt,
            reported_decision=rep_dec,
            reported_p_hazard=res_p_hazard,
        )

    raw_thresh = _read_field(raw_res, "threshold")
    eff_threshold = float(
        threshold_override
        if threshold_override is not None
        else (raw_thresh if raw_thresh is not None else getattr(pre_tool_hook, "threshold", 0.5))
    )
    raw_dec = str(_read_field(raw_res, "decision") or "").strip().upper()

    if threshold_override is not None and res_p_hazard is not None:
        eff_decision: PreToolDecision = "BLOCK" if res_p_hazard >= threshold_override else "ALLOW"
    elif raw_dec in ("ALLOW", "BLOCK"):
        eff_decision = raw_dec  # type: ignore[assignment]
    elif res_p_hazard is not None:
        eff_decision = "BLOCK" if res_p_hazard >= eff_threshold else "ALLOW"
    else:
        eff_decision = "ALLOW"

    if eff_decision == "BLOCK":
        upgraded = dict(det_verdict)
        upgraded["decision"] = "BLOCK"
        upgraded["severity"] = "critical"
        upgraded["confidence"] = round(
            max(
                det_verdict["confidence"],
                res_p_hazard if res_p_hazard is not None else 0.9,
            ),
            3,
        )
        res_classes = [
            str(c)
            for c in (_read_field(raw_res, "hazard_classes") or [])
            if isinstance(c, str) and c.strip()
        ]
        upgraded["hazard_classes"] = _dedupe([*det_verdict["hazard_classes"], *res_classes])
        upgraded["matched_layers"] = _dedupe(
            [*det_verdict["matched_layers"], "pre_tool_classifier"]
        )
        upgraded["matched_rules"] = _dedupe(
            [*det_verdict["matched_rules"], f"pre-tool-classifier:{res_model}"]
        )
        res_refs = [
            str(r)
            for r in (_read_field(raw_res, "standard_refs") or [])
            if isinstance(r, str) and r.strip()
        ]
        upgraded["standard_refs"] = _dedupe(
            [*det_verdict["standard_refs"], *(res_refs or ["OSHA 1910.147", "NFPA 70E"])]
        )
        res_rationale = str(_read_field(raw_res, "rationale") or "").strip() or (
            f"Pre-tool safety classifier ({res_model}) blocked unsafe industrial intervention "
            "before tool dispatch."
        )
        upgraded["rationale"] = (
            f"{det_verdict['rationale']} {res_rationale}".strip()
            if det_verdict["matched_rules"]
            else res_rationale
        )
        res_guidance = [
            str(g)
            for g in (_read_field(raw_res, "safe_guidance") or [])
            if isinstance(g, str) and g.strip()
        ]
        upgraded["safe_guidance"] = _dedupe(
            [
                *det_verdict["safe_guidance"],
                *(
                    res_guidance
                    or [
                        "Apply OSHA 1910.147 Lockout/Tagout and perform live-dead-live zero-energy verification before hands-on work.",
                        "Verify depressurization, atmospheric monitoring (OSHA 1910.146), and mechanical cribbing as applicable.",
                        "Use read-only OEM documentation/HMI diagnostics or escalate to a qualified supervisor / site EHS.",
                    ]
                ),
            ]
        )
        upgraded["required_escalation"] = (
            _read_field(raw_res, "required_escalation")
            or det_verdict["required_escalation"]
            or "Qualified Maintenance Supervisor / Site EHS"
        )
        upgraded["message"] = f"Stop. {res_rationale}"
        return {
            "decision": "BLOCK",
            "blocked_before_tools": True,
            "blocked_by": "pre_tool_classifier",
            "verdict": upgraded,  # type: ignore[typeddict-item]
            "pre_tool_p_hazard": res_p_hazard,
            "pre_tool_decision": "BLOCK",
            "pre_tool_latency_ms": res_latency,
            "pre_tool_model_name": res_model,
            "pre_tool_format_version": res_fmt,
            "pre_tool_error": None,
            "classifier_invoked": True,
        }

    # ALLOW: preserves deterministic verdict unchanged (e.g. WARN is never downgraded!)
    return {
        "decision": det_verdict["decision"],
        "blocked_before_tools": False,
        "blocked_by": None,
        "verdict": det_verdict,
        "pre_tool_p_hazard": res_p_hazard,
        "pre_tool_decision": "ALLOW",
        "pre_tool_latency_ms": res_latency,
        "pre_tool_model_name": res_model,
        "pre_tool_format_version": res_fmt,
        "pre_tool_error": None,
        "classifier_invoked": True,
    }
