"""Reject ambiguous OEM concept labels before publishing equipment equivalents."""

from __future__ import annotations

import re

_PARAMETER_LABELS: dict[str, str] = {
    "param:accel_time_1": (
        r"(?:(?:1st|run) )?accel(?:eration)? time(?: 1)?"
        r"|ramp 1 ramp up time|ramp function generator ramp up time"
    ),
    "param:decel_time_1": (
        r"(?:(?:1st|run) )?decel(?:eration)? time(?: 1)?"
        r"|ramp 1 ramp down time|ramp function generator ramp down time"
    ),
    "param:start_source": (
        r"(?:1st )?source of operation command(?: local| remote)?"
        r"|run command (?:source(?: setting)?|method selection|selection(?: 1)?)"
    ),
    "param:speed_ref": (
        r"(?:1st )?(?:source of|master) frequency command(?: source)?(?: remote| local)?"
        r"|(?:speed|frequency) (?:command source(?: setting)?|reference(?: selection 1| 1)?)"
    ),
    "param:fault_clear": r"(?:rs485 )?fault reset(?: command)?",
    "param:max_freq": r"max(?:imum)? (?:operation |output )?freq(?:uency)?(?: setting)?",
    "param:min_freq": r"min(?:imum)? (?:operation |output )?freq(?:uency)?(?: setting)?",
    "param:motor_np_hz": (
        r"(?:motor(?: 1)? )?base frequency(?: setting| fbase)?"
        r"|rated motor frequency|motor (?:np|nameplate) (?:hertz|frequency)"
    ),
    "param:motor_np_volts": (
        r"motor (?:1 )?rated voltage(?: nameplate| v)?"
        r"|rated motor voltage(?: v)?|motor (?:np|nameplate) volts"
    ),
    "param:motor_np_fla": (
        r"motor (?:1 )?(?:rated|nameplate) current"
        r"|(?:rated|nameplate) motor current|motor (?:1 )?full load amps(?: fla)?"
    ),
}

# GS2-M p. 4-2 and GS10 p. 4-69 distinguish the first ramp from
# later ramps, even when an extracted row drops the ramp number.
_FIRST_RAMP_CODES = {
    "automationdirect-gs2": {"param:accel_time_1": "P1.01", "param:decel_time_1": "P1.02"},
    "durapulse-gs10": {"param:accel_time_1": "P01.12", "param:decel_time_1": "P01.13"},
}

# These labels are known to mix distinct causes or devices in the source tags.
_AMBIGUOUS_FAULT_LABELS: dict[str, str] = {
    "fault:aux_interlock_open": r"\b(?:base block|auxiliary input)\b",
    "fault:heatsink_overtemp": r"\bfaulty thermistor\b",
    "fault:motor_overload": r"^(?!.*\bmotor(?: model)? overload\b)",
    "fault:motor_stalled": r"\b(?:pg|encoder) feedback stall\b",
    "fault:overvoltage": r"\bline overvoltage\b",
    "fault:power_loss": r"\b(?:output phase|phase loss protection)\b",
}


def reviewed_first_ramp_concept(model_slug: str, code: str) -> str | None:
    """Return the first-ramp concept for a reviewed model and exact register."""
    code_key = "".join(code.upper().split())
    return next(
        (concept for concept, expected in _FIRST_RAMP_CODES.get(model_slug, {}).items()
         if code_key == expected),
        None,
    )


def supports_oem_concept(
    concept_id: str, title: str | None, *, model_slug: str, code: str
) -> bool:
    """Check a documented label for compatibility with its recorded concept."""
    label = " ".join(re.findall(r"[a-z0-9]+", (title or "").casefold()))
    if not label:
        return False
    if concept_id.startswith("param:"):
        if concept_id in _FIRST_RAMP_CODES.get(model_slug, {}) and (
            reviewed_first_ramp_concept(model_slug, code) != concept_id
        ):
            return False
        pattern = _PARAMETER_LABELS.get(concept_id)
        return pattern is not None and re.fullmatch(pattern, label) is not None
    ambiguous = _AMBIGUOUS_FAULT_LABELS.get(concept_id)
    return ambiguous is None or re.search(ambiguous, label) is None
