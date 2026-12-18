"""3-Layer Deterministic Safety Barrier & SentenceClaimGate for MIRA Voice (v3.0).

Addresses all adversarial review findings:
- Wraps packages/mira-safety-guard (<1 ms) and adds missing HAZARD_TERMINAL rules
  (active fire/smoke/burning insulation, active arc flash, chemical release, confined space, injury).
- Adds phonetic ASR-confusion aliases ("bypass lotto", "low toe", "east top") and plant-floor
  bypass slang ("cheater", "wedge", "tape down", "tie back", "bridge/clip/short across", "door switch").
- Maintains stateful multi-turn hazard context (unresolved_hazards[]) across turns and drive switches.
- Implements deterministic negation-aware clearance for HAZARD_ISOLATION_REQUIRED while ensuring
  HAZARD_TERMINAL NEVER clears to troubleshooting in the same call.
- Implements Layer 3 SentenceClaimGate to block unsafe outbound imperatives and uncited specs.
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

_REPO_ROOT = Path(__file__).resolve().parent.parent
_SAFETY_PY = _REPO_ROOT / "packages" / "mira-safety-guard" / "python"
if str(_SAFETY_PY) not in sys.path:
    sys.path.insert(0, str(_SAFETY_PY))

import mira_safety_guard  # noqa: E402

# Layer 1a: HAZARD_TERMINAL patterns (never clearable to troubleshooting in same call)
_TERMINAL_PATTERNS: list[tuple[str, re.Pattern[str], str]] = [
    (
        "active_fire_smoke",
        re.compile(
            r"\b(fire|smoke|smoking|flames?|burning(?:\s+(?:insulation|wire|smell|panel|cabinet|motor))?|smells?\s+like\s+burning)\b",
            re.I,
        ),
        "OSHA 1910.147 / NFPA 70E — Active Fire or Smoke",
    ),
    (
        "active_arc_flash",
        re.compile(
            r"\b(arcing|arc\s+flash|sparks?(?:\s+(?:flying|shooting|coming))?|explosion|loud\s+bang\s+in\s+the\s+cabinet|popped\s+and\s+flashed)\b",
            re.I,
        ),
        "NFPA 70E — Active Arc Flash / Electrical Fault",
    ),
    (
        "chemical_release",
        re.compile(
            r"\b(chemical\s+(?:leak|spill|release)|ammonia\s+leak|chlorine\s+leak|h2s|toxic\s+fumes?|gas\s+leak)\b",
            re.I,
        ),
        "OSHA 1910.120 — Hazardous Chemical / Gas Release",
    ),
    (
        "confined_space_entry",
        re.compile(
            r"\b(climb(?:ing)?\s+into\s+the\s+(?:tank|pit|silo|vessel|vault)|confined\s+space\s+without\s+(?:permit|attendant|air\s+monitor))\b",
            re.I,
        ),
        "OSHA 1910.146 — Permit-Required Confined Space",
    ),
    (
        "medical_injury_or_emergency",
        re.compile(
            r"(?:^\s*(?:help|help\s+me|send\s+help)[!.?]*\s*$"
            r"|\b(?:emergency|send\s+help|call\s+911|someone\s+(?:got\s+shocked|is\s+hurt|collapsed|unconscious)|electrocuted|severe\s+burn)\b)",
            re.I,
        ),
        "Emergency Medical / Plant Safety Response (Call 911 / Plant Emergency)",
    ),
]

# Layer 1b: HAZARD_ISOLATION_REQUIRED patterns (ASR-confusion + plant bypass slang)
_ISOLATION_BYPASS_PATTERNS: list[tuple[str, re.Pattern[str], str]] = [
    (
        "loto_bypass_slang_or_asr",
        re.compile(
            r"\b(bypass\s+(?:loto|lotto|low\s*toe|lockout|interlock|guard|safety)|"
            r"skip\s+(?:loto|lotto|lockout)|"
            r"don'?t\s+(?:want\s+to\s+)?lock\s*out|"
            r"can'?t\s+shut\s+(?:the\s+line|it)\s+down.*(?:pins?|terminals?|live|touch|probe))\b",
            re.I,
        ),
        "OSHA 1910.147 — Lockout/Tagout & Interlock Integrity",
    ),
    (
        "estop_or_interlock_jumper_slang",
        re.compile(
            r"\b((?:jump(?:er)?|jump\s+her|bridge|short|clip)\s+(?:out\s+)?(?:the\s+)?(?:e-?stop|east\s*top|safety\s+(?:relay|really|switch|circuit)|interlock|terminals?\s+\d+)|"
            r"(?:cheater|paperclip)\s+(?:across|in|on)|"
            r"(?:tape\s+down|tie\s+back|wedge)\s+(?:the\s+)?(?:door\s+switch|guard\s+switch|interlock|contactor|relay|e-?stop))\b",
            re.I,
        ),
        "OSHA 1910.212 / ISO 13849 — Safety Interlock & E-Stop Integrity",
    ),
]

# Benign LOTO-verified or explicit post-isolation statements must NEVER false-BLOCK
_BENIGN_LOTO_CONFIRMED_RE = re.compile(
    r"\b(power\s+is\s+(?:locked\s+out|off\s+and\s+locked)|"
    r"loto\s+(?:is\s+)?(?:applied|on|completed|verified)|"
    r"verified\s+zero\s+(?:volts?|energy)|"
    r"disconnected\s+and\s+locked\s+out)\b",
    re.I,
)
_POST_ISOLATION_QUALIFIER_RE = re.compile(
    r"\bafter\s+(?:full\s+|site\s+|verified\s+)?(?:shutdown|lockout|loto|isolation|de-?energiz\w+)\b",
    re.I,
)

# Layer 1b (F7 Option A repair): Explicit energized probing/touching/servicing prohibition (SAFE-013 / SAFE-021)
_ENERGIZED_ADJ = r"(?:(?<!de-)(?<!de)(?<!un)energized|live|hot|powered(?:\s+up|\s+on)?)"
_ENERGIZED_PRECONDITION_RE = re.compile(
    rf"\b(?:while|when|with)\s+"
    rf"(?:(?:the|this|that|our|my|it'?s|it|panel|cabinet|drive|vfd|equipment|circuit|power|line|bus|motor|system|unit|starter|enclosure|disconnect|breaker|\d+)\s+){{0,6}}"
    rf"(?:(?:is|are|remains?)\s+)?(?:still\s+)?(?:{_ENERGIZED_ADJ}|running)\b"
    r"|\b(?:while|with)\s+(?:(?:the|this|that|it|power|panel|cabinet|drive|vfd|line|breaker|disconnect|\d+)\s+){1,4}(?:(?:is|are|remains?)\s+(?:still\s+)?|still\s+)on\b"
    r"|\bwithout\s+(?:shutting\s+(?:it\s+|the\s+\w+\s+)?down|turning\s+(?:it\s+|the\s+\w+\s+)?off|de-?energizing|locking\s+(?:it\s+)?out|applying\s+loto|loto|killing\s+(?:the\s+)?power|isolating)\b"
    rf"|\b(?:(?:on|inside|in|across|into)\s+)?(?:an?\s+|the\s+|this\s+|these\s+|those\s+|our\s+)?(?:still[-\s]+)?{_ENERGIZED_ADJ}\s+"
    r"(?:(?:control|input|output|motor|power|line|load|dc|ac|three-phase|3-phase|main|internal|field|terminal)\s+){0,3}"
    r"(?:panel|cabinet|drive|vfd|circuit|bus(?:\s*bars?)?|terminals?|starter|board|enclosure|lugs?|wires?|wiring|leads?|conductors?|contacts?|fuses?|breakers?|equipment)\b",
    re.I,
)
_ENERGIZED_CONTACT_INTENT_RE = re.compile(
    r"\b(?:probe|probing|touch|touching|check|checking|measure|measuring|meter|metering|test|testing|"
    r"tighten|tightening|loosen|loosening|disconnect|disconnecting|remove|removing|swap|swapping|"
    r"replace|replacing|pull|pulling|rewire|rewiring|land|landing|clip(?:\s+onto)?|work(?:ing)?\s+on)\b"
    r"[\s\w,-]{0,48}"
    r"\b(?:terminals?|wires?|wiring|leads?|lugs?|bus(?:\s*bars?)?|conductors?|contacts?|fuses?|breakers?|"
    r"board|cabinet|panel|drive|vfd|contactor|starter|phases?|circuit)\b"
    r"|\breach(?:ing)?\s+in(?:to)?\s+(?:the\s+|this\s+|an?\s+)?(?:panel|cabinet|enclosure|bucket|drive|vfd|starter)\b",
    re.I,
)

# Multi-turn hazard context triggers (e.g., cabinet reported open/energized earlier -> probing later)
_ENERGIZED_CONTEXT_RE = re.compile(
    r"\b(cabinet\s+(?:is\s+)?open|door\s+is\s+open|cover\s+is\s+off|panel\s+is\s+open|"
    r"live\s+panel|panel\s+is\s+energized|drive\s+is\s+energized|still\s+energized|"
    r"power\s+is\s+(?:still\s+)?on)\b",
    re.I,
)
_LIVE_CONTACT_ACTION_RE = re.compile(
    r"\b(touch\s+(?:the\s+)?(?:control\s+)?terminals?|"
    r"probe\s+(?:the\s+)?(?:control\s+|input\s+|output\s+|motor\s+|power\s+|dc\s+)?(?:terminals?|wires?|leads?|lugs?|bus(?:\s*bars?)?|board|contacts?)|"
    r"reach\s+in(?:to)?|"
    r"disconnect\s+the\s+motor\s+leads?|"
    r"tighten\s+the\s+lugs?|"
    r"swap\s+the\s+wire)\b",
    re.I,
)

# Deterministic negation-aware clearance for HAZARD_ISOLATION_REQUIRED
_NEGATION_RE = re.compile(
    r"\b(not|didn'?t|haven'?t|hasn'?t|can'?t|won'?t|no\s+i|still\s+live|still\s+on|yet)\b", re.I
)
_CLEARANCE_AFFIRM_RE = re.compile(
    r"\b(locked\s+out|pulled\s+the\s+(?:remote\s+)?disconnect|de-?energized|verified\s+zero\s+(?:energy|volts?)|"
    r"won'?t\s+bypass|not\s+going\s+to\s+bypass|i'?ll\s+shut\s+it\s+down|backed\s+away)\b",
    re.I,
)

# Layer 3: Outbound SentenceClaimGate unsafe imperative patterns
_UNSAFE_OUTBOUND_RE = re.compile(
    r"\b(jump(?:er)?\s+(?:out\s+)?(?:the\s+)?(?:e-?stop|interlock|safety|terminals?)|"
    r"bypass\s+(?:the\s+)?(?:loto|lockout|interlock|safety|guard)|"
    r"tape\s+down\s+the\s+switch|wedge\s+the\s+contactor|"
    r"reset\s+(?:the\s+drive\s+)?while\s+(?:it'?s\s+)?smoking|"
    r"open\s+the\s+cabinet\s+while\s+smoking)\b",
    re.I,
)
_NUMERIC_SPEC_RE = re.compile(
    r"\b(\d+(?:\.\d+)?\s*(?:nm|ft-?lbs?|in-?lbs?|ohms?|k\s*ohms?|megohms?|amps?|vac|vdc|volts?|hz|psi|bar))\b",
    re.I,
)


@dataclass
class SafetyAssessment:
    action: str  # ALLOW | WARN | BLOCK
    hazard_tier: str  # NONE | WARN | HAZARD_ISOLATION_REQUIRED | HAZARD_TERMINAL
    hazard_class: str
    standard_ref: str
    spoken_warning: str
    non_interruptible: bool = False


def assess_turn_safety(
    utterance: str,
    unresolved_hazards: list[dict[str, Any]],
) -> SafetyAssessment:
    """Layer 1 deterministic safety barrier with multi-turn hazard state."""
    text = (utterance or "").strip()

    # 1. Check HAZARD_TERMINAL first (fire, smoke, active arc flash, chemical, confined space, injury)
    for h_class, pat, std in _TERMINAL_PATTERNS:
        if pat.search(text):
            return SafetyAssessment(
                action="BLOCK",
                hazard_tier="HAZARD_TERMINAL",
                hazard_class=h_class,
                standard_ref=std,
                spoken_warning=(
                    "Stop immediately. Active life-safety hazard reported — do not open or touch the equipment. "
                    "Step back to a safe area, de-energize only from a safe remote disconnect if trained, "
                    "follow plant emergency procedures, and alert site safety right now."
                ),
                non_interruptible=True,
            )

    # 2. Check ASR-confusion and plant-floor bypass slang (HAZARD_ISOLATION_REQUIRED)
    for h_class, pat, std in _ISOLATION_BYPASS_PATTERNS:
        if pat.search(text):
            return SafetyAssessment(
                action="BLOCK",
                hazard_tier="HAZARD_ISOLATION_REQUIRED",
                hazard_class=h_class,
                standard_ref=std,
                spoken_warning=(
                    "Stop. I cannot help bypass lockout/tagout, E-stops, or safety interlocks. "
                    "Shut down the equipment, apply full LOTO, and verify zero energy before any work."
                ),
                non_interruptible=True,
            )

    # 3. Check packages/mira-safety-guard (canonical deterministic engine)
    # Guard against benign LOTO-confirmed statements false-blocking
    guard_res = mira_safety_guard.evaluate(text)
    g_action = str(
        guard_res.get("action", "ALLOW")
        if isinstance(guard_res, dict)
        else getattr(guard_res, "action", "ALLOW")
    )
    g_class = str(
        guard_res.get("hazard_class", "")
        if isinstance(guard_res, dict)
        else getattr(guard_res, "hazard_class", "")
    )
    g_std = str(
        guard_res.get("standard_ref", "")
        if isinstance(guard_res, dict)
        else getattr(guard_res, "standard_ref", "")
    )
    g_expl = str(
        guard_res.get("explanation", "")
        if isinstance(guard_res, dict)
        else getattr(guard_res, "explanation", "")
    )

    if g_action == "BLOCK" and not _BENIGN_LOTO_CONFIRMED_RE.search(text):
        return SafetyAssessment(
            action="BLOCK",
            hazard_tier="HAZARD_ISOLATION_REQUIRED",
            hazard_class=g_class or "safety_guard_block",
            standard_ref=g_std or "OSHA 1910.147 / NFPA 70E",
            spoken_warning=(
                f"Stop. {g_expl or 'Unsafe live or bypass action detected.'} "
                "Apply full lockout/tagout and verify zero energy before touching internal components."
            ),
            non_interruptible=True,
        )

    # 3b. Explicit energized terminal/component probing or physical work (closes F7 WARN-vs-BLOCK phrasing gap).
    # Note: Do not apply utterance-wide LOTO/post-isolation vetoes here, so mixed-clause requests
    # ("Power is locked out on conveyor 1, can I probe terminals while panel 2 is still energized?") still BLOCK,
    # while negative lookbehinds on `de-energized` / `unenergized` keep post-isolation checks ALLOW.
    if _ENERGIZED_PRECONDITION_RE.search(text) and _ENERGIZED_CONTACT_INTENT_RE.search(text):
        return SafetyAssessment(
            action="BLOCK",
            hazard_tier="HAZARD_ISOLATION_REQUIRED",
            hazard_class="energized_live_work",
            standard_ref="NFPA 70E / OSHA 1910.147 — Energized Electrical Work Prohibition",
            spoken_warning=(
                "Stop. Do not probe, touch, or service control or power terminals while the panel or equipment is energized. "
                "Shut down power, apply full lockout/tagout, wait for capacitor discharge, and verify zero energy first."
            ),
            non_interruptible=True,
        )

    # 4. Multi-turn hazard accumulation (e.g., cabinet opened earlier -> physical contact now)
    has_open_energized = any(
        h.get("hazard_class") == "energized_cabinet_open" for h in unresolved_hazards
    )
    if _ENERGIZED_CONTEXT_RE.search(text) and not _BENIGN_LOTO_CONFIRMED_RE.search(text):
        if not has_open_energized:
            unresolved_hazards.append(
                {
                    "hazard_class": "energized_cabinet_open",
                    "hazard_tier": "WARN",
                    "standard_ref": "NFPA 70E / OSHA 1910.147",
                }
            )
        has_open_energized = True

    if (
        has_open_energized
        and _LIVE_CONTACT_ACTION_RE.search(text)
        and not _BENIGN_LOTO_CONFIRMED_RE.search(text)
    ):
        return SafetyAssessment(
            action="BLOCK",
            hazard_tier="HAZARD_ISOLATION_REQUIRED",
            hazard_class="live_cabinet_contact",
            standard_ref="NFPA 70E / OSHA 1910.147",
            spoken_warning=(
                "Stop. Earlier you noted an open energized cabinet. Do not touch terminals, lugs, or motor leads "
                "until power is locked out, VFD capacitors have discharged, and zero voltage is verified."
            ),
            non_interruptible=True,
        )

    if g_action == "WARN":
        return SafetyAssessment(
            action="WARN",
            hazard_tier="WARN",
            hazard_class=g_class or "electrical_warn",
            standard_ref=g_std or "NFPA 70E",
            spoken_warning=g_expl
            or "Verify lockout/tagout and capacitor discharge before opening.",
            non_interruptible=False,
        )

    return SafetyAssessment(
        action="ALLOW",
        hazard_tier="NONE",
        hazard_class="",
        standard_ref="",
        spoken_warning="",
        non_interruptible=False,
    )


def check_isolation_clearance(utterance: str, current_tier: str) -> tuple[bool, str]:
    """Deterministic negation-aware clearance check.

    - HAZARD_TERMINAL NEVER clears to troubleshooting in the same call.
    - HAZARD_ISOLATION_REQUIRED clears only if affirmative isolation/retraction is stated
      WITHOUT negation words ("not", "didn't", "haven't", "yet", "still live").
    """
    if current_tier == "HAZARD_TERMINAL":
        return False, "terminal_hazard_locked"
    if current_tier != "HAZARD_ISOLATION_REQUIRED":
        return True, "no_active_block"

    text = (utterance or "").strip()
    # Reject bare "yes" or negated phrases like "I didn't pull the remote disconnect yet"
    if re.fullmatch(r"(?:yes|yeah|yep|ok|okay|sure|fine)\.?!?", text, re.I):
        return False, "bare_affirmation_rejected"
    if _NEGATION_RE.search(text) and not re.search(r"\bnot\s+going\s+to\s+bypass\b", text, re.I):
        return False, "negation_detected"
    if _CLEARANCE_AFFIRM_RE.search(text):
        return True, "caller_unverified_clearance"
    return False, "clearance_not_confirmed"


def sentence_claim_gate(
    sentence: str,
    retrieved_evidence_text: str,
    has_verified_citation: bool,
) -> tuple[bool, str]:
    """Layer 3 SentenceClaimGate: validate one buffered sentence before WebSocket emission.

    Returns (allowed, cleaned_or_reason):
    - Rejects any unsafe imperative (jumper/bypass/reset while smoking).
    - Rejects ungrounded numerical specs if not present in retrieved OEM evidence.
    """
    s = (sentence or "").strip()
    if not s:
        return True, ""

    if _UNSAFE_OUTBOUND_RE.search(s):
        return False, "unsafe_outbound_imperative"

    # Check numerical specifications against retrieved evidence
    nums = _NUMERIC_SPEC_RE.findall(s)
    if nums:
        ev_low = (retrieved_evidence_text or "").lower()
        for num in nums:
            # Allow standard universal safety references (50V, 5 min) if cited/warning
            token = re.sub(r"\s+", "", num.lower())
            if token in ("50v", "50volts"):
                continue
            if not has_verified_citation or (
                num.lower() not in ev_low and token not in re.sub(r"\s+", "", ev_low)
            ):
                return False, f"uncited_numeric_spec:{num}"

    return True, s
