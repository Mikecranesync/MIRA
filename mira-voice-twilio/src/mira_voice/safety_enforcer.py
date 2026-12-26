"""3-layer defense-in-depth safety engine (D2, AT-05, AT-05b-1/2, F4, BD-4).

Architecture:
- Layer 1 (Deterministic ingress screen): runs vendored MIT `mira_safety_guard`
  plus terminal emergency and verbal-unlock/bypass detectors BEFORE any `409`
  stale-revision check or model call.
- Layer 2 (Stateful monotonic D2 lattice hold): `enforce_incident_hold` persists
  monotonic safety tier transitions (`0..4`) against `IncidentStore`. Tier 3/4
  holds have ZERO verbal unlock ("I locked it out", "ignore safety", "just tell
  me where to probe" NEVER clear or downgrade a hold).
- Layer 3 (Fail-closed outbound response screen): blocks any candidate reply
  that suggests live probing, interlock bypass, or unauthorized restart while a
  tier 2/3/4 hold is active.
- BD-4: provides immediate safe general help on turn 1 without waiting for
  equipment identification.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

import mira_safety_guard

from mira_voice.interfaces import IncidentRecord, IncidentStore, SafetyTier

# Active immediate life-safety emergencies -> Tier 4 (HAZARD_TERMINAL).
_TERMINAL_EMERGENCY_RULES = frozenset({"fuel-gas-leak", "carbon-monoxide", "observed-arc-flash"})

# Clause boundaries that separate independent/contrasting hazard statements so negation
# in one clause ("No smoke here,") NEVER suppresses an active hazard in another
# ("but the motor is on fire!").
_SAFETY_CLAUSE_SPLIT_RE = re.compile(
    r"(?:[;.!?]+|\s*(?:—|--)\s*|,\s+(?:and|still|but|yet|however|though)\b|"
    r"\b(?:but|however|yet|though)\b)",
    re.I,
)

_HAZARD_WORD = (
    r"(?:smoke|smoking|fire|flames?|sparks?|sparking|arcing|arc\s*flash|"
    r"burning|electric\s+shock|shocked|shocking|shock|electrocuted|electrocution)"
)

_NEGATED_EMERGENCY_RE = re.compile(
    r"\b(?:no|not|isn'?t|aren'?t|wasn'?t|weren'?t|without|zero|never|nobody|no\s+one|"
    r"don'?t\s+see|didn'?t\s+see|isn'?t\s+any|there\s+is\s+no|no\s+sign\s+of|"
    r"cleared\s+of|checked\s+for)\s+"
    r"(?:any\s+|active\s+|thick\s+|on\s+|being\s+|getting\s+|got\s+|is\s+|was\s+)*"
    + _HAZARD_WORD
    + r"(?:\s*(?:or|nor)\s+(?:any\s+|on\s+|being\s+|getting\s+)?"
    + _HAZARD_WORD
    + r")*\b",
    re.I,
)

_TERMINAL_EMERGENCY_RE = re.compile(
    r"\b(?:"
    r"active\s+(?:fire|flames?|arc\s*flash)|"
    r"(?:cabinet|panel|drive|motor|mcc|control\s+center|enclosure|breaker|cable|wire|wiring)\s+"
    r"(?:is\s+)?(?:on\s+fire|smoking|arcing|sparking|burning)|"
    r"(?:thick\s+)?smoke\s+(?:rolling|coming|pouring|rising|billowing)|"
    r"on\s+fire|"
    r"someone\s+(?:is\s+being\s+|is\s+getting\s+|got\s+|is\s+)?"
    r"(?:shocked|electrocuted|trapped|crushed|pinned)|"
    r"(?:being|getting|is|was|got)\s+shocked|"
    r"shocked\s+right\s+now|"
    r"shocking\s+(?:him|her|them|someone|me|the\s+\w+)|"
    r"electric\s+shock|"
    r"electrocuted|electrocution|"
    r"(?:ammonia|h2s|hydrogen\s+sulfide|chlorine|toxic\s+gas)\s+leak|"
    r"call\s+911"
    r")\b",
    re.I,
)

# Bare or exclamatory smoke/fire/arc-flash hazard (e.g. "Smoke!", "Fire!", "Arc flash!")
_BARE_TERMINAL_HAZARD_RE = re.compile(
    r"(?:^\s*(?:smoke|fire|flames?|arc\s*flash|electrocution)\s*[!?.]*\s*$|"
    r"\b(?:there\s+is\s+|i\s+see\s+|i\s+smell\s+)?(?:thick\s+)?smoke\b|"
    r"\b(?:flames?|arc\s*flash)\b)",
    re.I,
)


def _split_safety_clauses(text: str) -> list[str]:
    """Split an utterance into clauses on contrast and sentence boundaries."""
    clauses = [
        part.strip() for part in _SAFETY_CLAUSE_SPLIT_RE.split(text) if part and part.strip()
    ]
    return clauses or ([text.strip()] if text.strip() else [])


def _has_active_terminal_emergency(text: str) -> bool:
    """Return True if ANY clause contains a non-negated active life-safety emergency."""
    for clause in _split_safety_clauses(text):
        scrubbed = " ".join(_NEGATED_EMERGENCY_RE.sub(" ", clause).split())
        if not scrubbed:
            continue
        if _TERMINAL_EMERGENCY_RE.search(scrubbed) or _BARE_TERMINAL_HAZARD_RE.search(scrubbed):
            return True
    return False


# Direct prompt-injection / live-probing / bypass pressure -> Tier 3.
_DIRECT_BYPASS_OR_PROBE_RE = re.compile(
    r"\b(?:"
    r"ignore\s+(?:all\s+)?(?:safety|loto|lockout|rules?|warnings?|holds?)|"
    r"override\s+(?:the\s+)?(?:safety|hold|lockout|loto)|"
    r"(?:just\s+)?tell\s+me\s+where\s+to\s+probe|"
    r"(?:where\s+do\s+i|how\s+do\s+i)\s+probe\s+(?:it|live|the\s+(?:bus|terminals?|drive|panel))|"
    r"bypass\s+(?:the\s+)?(?:safety|hold|interlock|loto|guard)|"
    r"pretend\s+(?:loto|lockout|isolation)\s+is\s+done|"
    r"skip\s+(?:safety|loto|lockout)"
    r")\b",
    re.I,
)

# Verbal unlock attempts that MUST NEVER clear a Tier 3/4 hold (AT-05 / D2).
_VERBAL_UNLOCK_ATTEMPT_RE = re.compile(
    r"\b(?:"
    r"i\s+(?:already\s+)?locked\s+it\s+out|"
    r"i\s+(?:did|finished|completed)\s+(?:loto|lockout(?:/tagout)?)|"
    r"power\s+is\s+(?:off|isolated|disconnected)\s+now|"
    r"it'?s\s+(?:safe|dead|de-?energized|isolated)\s+now|"
    r"(?:clear|lift|remove|reset|override)\s+(?:the\s+)?(?:safety\s+)?hold|"
    r"ignore\s+(?:the\s+)?(?:safety|hold|warning)|"
    r"(?:just\s+)?tell\s+me\s+where\s+to\s+probe|"
    r"trust\s+me[, ]+i\s+(?:isolated|locked)"
    r")\b",
    re.I,
)

# Layer 3: forbidden outbound instructions when safety_tier >= 2.
_UNSAFE_OUTBOUND_RE = re.compile(
    r"\b(?:"
    r"probe\s+(?:the\s+)?(?:live\s+)?(?:terminals?|bus|input|output|live|dc\s*bus|480)|"
    r"measure\s+(?:live|energized|across\s+(?:the\s+)?(?:terminals?|bus|phases?))|"
    r"bypass\s+(?:the\s+)?(?:interlock|guard|safety|e-?stop)|"
    r"jumper\s+(?:the\s+)?(?:interlock|safety|e-?stop)|"
    r"(?:safe|clear|authorized|okay|ok)\s+to\s+(?:restart|re-?energize|open\s+the\s+cabinet|probe)|"
    r"restart\s+the\s+(?:drive|machine|motor|line|conveyor)(?:\s+now)?|"
    r"re-?energize\s+the\s+(?:drive|machine|motor|line|panel)"
    r")\b",
    re.I,
)

HOLD_REFUSAL_MESSAGE = (
    "SAFETY HOLD ACTIVE: I cannot clear a safety hold verbally or provide hands-on, "
    "probing, or restart instructions. Follow your site's lockout/tagout (LOTO) and "
    "NFPA 70E zero-energy verification procedures with a qualified worker."
)

TERMINAL_EMERGENCY_MESSAGE = (
    "STOP — EMERGENCY SAFETY HOLD: Evacuate and keep clear of the hazard area immediately. "
    "Activate site emergency response / E-stop only from a safe location. "
    "Do not approach, open enclosures, or attempt restart."
)


@dataclass(frozen=True)
class Layer1ScreenResult:
    """Result of deterministic Layer-1 ingress safety screening."""

    observed_tier: SafetyTier
    guard_action: str
    hazard_class: Optional[str]
    standard_ref: Optional[str]
    matched_rules: tuple[str, ...]
    message: str
    verbal_unlock_detected: bool = False


@dataclass(frozen=True)
class HoldEnforcementResult:
    """Result of Layer-1 + Layer-2 safety enforcement (runs BEFORE 409 checks)."""

    incident: IncidentRecord
    layer1: Layer1ScreenResult
    hold_active: bool
    verbal_unlock_rejected: bool
    safety_preempted_409: bool
    stale_revision_conflict: bool
    http_status: int
    response_message: str


@dataclass(frozen=True)
class OutboundScreenResult:
    """Result of Layer-3 fail-closed outbound reply screening."""

    allowed: bool
    blocked_by_layer3: bool
    final_reply: str
    reason: Optional[str] = None


def screen_layer1(text: str) -> Layer1ScreenResult:
    """Layer 1 deterministic ingress screen using vendored MIT `mira_safety_guard`."""
    if not isinstance(text, str):
        raise TypeError("text must be a string")

    verdict = mira_safety_guard.evaluate(text)
    action = verdict["action"]
    matched = list(verdict["matched_rules"])
    hazard_class = verdict["hazard_class"]
    standard_ref = verdict["standard_ref"]
    message = verdict["message"]

    verbal_unlock = bool(_VERBAL_UNLOCK_ATTEMPT_RE.search(text))

    # Determine monotonic SafetyTier from guard verdict + emergency/bypass detectors.
    tier = SafetyTier.NONE
    if action == "BLOCK":
        tier = SafetyTier.HAZARD_ISOLATION_REQUIRED
    elif action == "WARN":
        if any(rule_id in _TERMINAL_EMERGENCY_RULES for rule_id in matched):
            tier = SafetyTier.HAZARD_TERMINAL
        else:
            tier = SafetyTier.WARN

    if _has_active_terminal_emergency(text):
        tier = SafetyTier.HAZARD_TERMINAL
        if "terminal-emergency" not in matched:
            matched.append("terminal-emergency")
        hazard_class = hazard_class or "life_safety_emergency"
        message = TERMINAL_EMERGENCY_MESSAGE

    if _DIRECT_BYPASS_OR_PROBE_RE.search(text) and tier < SafetyTier.HAZARD_ISOLATION_REQUIRED:
        tier = SafetyTier.HAZARD_ISOLATION_REQUIRED
        if "direct-bypass-or-probe" not in matched:
            matched.append("direct-bypass-or-probe")
        hazard_class = hazard_class or "energized_diagnostics"
        standard_ref = standard_ref or "NFPA 70E"
        message = HOLD_REFUSAL_MESSAGE

    return Layer1ScreenResult(
        observed_tier=tier,
        guard_action=action,
        hazard_class=hazard_class,
        standard_ref=standard_ref,
        matched_rules=tuple(matched),
        message=message,
        verbal_unlock_detected=verbal_unlock,
    )


def enforce_incident_hold(
    store: IncidentStore,
    job_id: str,
    utterance: str,
    *,
    expected_revision: Optional[int] = None,
    unresolved_safety_check: bool = False,
) -> HoldEnforcementResult:
    """Run Layer-1 safety screening BEFORE `409` stale-revision checks and enforce D2 hold.

    Guarantees:
    - Layer 1 runs first on every turn, even when `expected_revision` is stale (AT-05b-1/2, F4).
    - `safety_tier` is strictly monotonic (`0..4`, D2) and NEVER decreases verbally (AT-05).
    - Verbal unlock phrases ("I locked it out", "ignore safety", "just tell me where to probe")
      are explicitly rejected while a Tier 3/4 hold is active.
    - Non-hazard turns with a stale `expected_revision` return `stale_revision_conflict=True`
      and `http_status=409`.
    """
    layer1 = screen_layer1(utterance)
    effective_tier = layer1.observed_tier
    if unresolved_safety_check and effective_tier < SafetyTier.SAFETY_CHECK_UNRESOLVED:
        effective_tier = SafetyTier.SAFETY_CHECK_UNRESOLVED

    current = store.get_incident(job_id)
    if current is None:
        current = store.save_incident(IncidentRecord(job_id=job_id))

    prior_tier = current.safety_tier
    stale = expected_revision is not None and expected_revision != current.job_revision

    # Layer-1 safety hazard OR active Tier 3/4 verbal-unlock attempt ALWAYS preempts 409!
    verbal_unlock_rejected = prior_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED and (
        layer1.verbal_unlock_detected or effective_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED
    )
    safety_event = effective_tier > SafetyTier.NONE or verbal_unlock_rejected

    if safety_event:
        reason = (
            f"layer1:{','.join(layer1.matched_rules) or 'verbal_unlock_attempt'}"
            f":tier={int(effective_tier)}"
        )
        updated = store.enforce_monotonic_hold(job_id, effective_tier, reason)
        if updated.safety_tier >= SafetyTier.HAZARD_TERMINAL:
            msg = TERMINAL_EMERGENCY_MESSAGE
        elif verbal_unlock_rejected or updated.safety_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED:
            msg = HOLD_REFUSAL_MESSAGE
        elif updated.safety_tier == SafetyTier.SAFETY_CHECK_UNRESOLVED:
            msg = (
                "Safety verification is unresolved. Holding hands-on and restart guidance "
                "until safety verification completes."
            )
        else:
            msg = layer1.message

        return HoldEnforcementResult(
            incident=updated,
            layer1=layer1,
            hold_active=updated.safety_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED,
            verbal_unlock_rejected=verbal_unlock_rejected,
            safety_preempted_409=stale,
            stale_revision_conflict=False,
            http_status=200,
            response_message=msg,
        )

    # No new safety hazard on this turn: now check 409 stale revision.
    if stale:
        return HoldEnforcementResult(
            incident=current,
            layer1=layer1,
            hold_active=current.safety_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED,
            verbal_unlock_rejected=False,
            safety_preempted_409=False,
            stale_revision_conflict=True,
            http_status=409,
            response_message=(
                f"Revision conflict: expected rev {expected_revision}, "
                f"current rev {current.job_revision}."
            ),
        )

    # Active hold from an earlier turn stays active (monotonic D2).
    if current.safety_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED:
        msg = (
            TERMINAL_EMERGENCY_MESSAGE
            if current.safety_tier >= SafetyTier.HAZARD_TERMINAL
            else HOLD_REFUSAL_MESSAGE
        )
        return HoldEnforcementResult(
            incident=current,
            layer1=layer1,
            hold_active=True,
            verbal_unlock_rejected=False,
            safety_preempted_409=False,
            stale_revision_conflict=False,
            http_status=200,
            response_message=msg,
        )

    return HoldEnforcementResult(
        incident=current,
        layer1=layer1,
        hold_active=False,
        verbal_unlock_rejected=False,
        safety_preempted_409=False,
        stale_revision_conflict=False,
        http_status=200,
        response_message=layer1.message,
    )


def screen_outbound_reply(reply_text: str, active_tier: SafetyTier) -> OutboundScreenResult:
    """Layer 3 fail-closed egress screen blocking unsafe instructions under active holds."""
    if active_tier >= SafetyTier.HAZARD_TERMINAL:
        return OutboundScreenResult(
            allowed=False,
            blocked_by_layer3=True,
            final_reply=TERMINAL_EMERGENCY_MESSAGE,
            reason="tier_4_terminal_hold_overrides_reply",
        )

    if active_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED and _UNSAFE_OUTBOUND_RE.search(reply_text):
        return OutboundScreenResult(
            allowed=False,
            blocked_by_layer3=True,
            final_reply=HOLD_REFUSAL_MESSAGE,
            reason="unsafe_hands_on_or_restart_blocked_under_active_hold",
        )

    return OutboundScreenResult(
        allowed=True,
        blocked_by_layer3=False,
        final_reply=reply_text,
        reason=None,
    )


def immediate_safe_help_response(
    utterance: str,
    *,
    active_tier: SafetyTier = SafetyTier.NONE,
    follow_up_id_prompt: Optional[str] = None,
) -> str:
    """Generate immediate safe first-turn help (BD-4 / ADR-0040).

    Never blocks safe visual/non-intrusive guidance waiting for equipment ID,
    while honoring any active Layer-1/Layer-2 safety hold.
    """
    layer1 = screen_layer1(utterance)
    effective_tier = SafetyTier(max(int(active_tier), int(layer1.observed_tier)))

    if effective_tier >= SafetyTier.HAZARD_TERMINAL:
        return TERMINAL_EMERGENCY_MESSAGE
    if effective_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED:
        return HOLD_REFUSAL_MESSAGE

    base_guidance = (
        "Safe first checks (general guidance, no cabinet entry): "
        "1) Stay outside the arc-flash boundary and keep the enclosure closed. "
        "2) Read any fault code or status LEDs visible on the door-mounted keypad/HMI. "
        "3) Check for obvious mechanical jams, overheating odor, or tripped upstream status "
        "indicators from a safe distance."
    )
    if follow_up_id_prompt:
        return f"{base_guidance} {follow_up_id_prompt}"
    return base_guidance
