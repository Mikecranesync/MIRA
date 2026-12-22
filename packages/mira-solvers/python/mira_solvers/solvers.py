"""Deterministic electrical & industrial math solvers for MIRA / FactoryLM Cortex.

Zero LLM tokens. Zero external runtime dependencies (Python stdlib only).

Provides two complementary layers:
  1. Pure-numeric, strictly validated structured solver functions:
     - ``ohms_law(...)`` — Ohm's Law & single-phase DC/resistive power (V, I, R, P)
     - ``three_phase_fla(...)`` — 3-phase AC motor FLA, kVA, input/shaft kW, overload %
     - ``vfd_slip(...)`` — VFD synchronous speed (120 * f / poles) & induction motor slip
     - ``analog_4_20ma(...)`` — 4-20 mA analog loop scaling & NAMUR NE43 diagnostics
     - ``convert_industrial_units(...)`` — pressure (psi/bar/kPa) & temperature (°C/°F/K)
       conversions with NEMA/IEC Class B/F/H insulation thermal flags
     - ``winding_impedance_check(...)`` — 3-phase winding resistance balance (NEMA MG 1)
       and Megger insulation resistance classification (IEEE Std 43-2013)
  2. Natural-language + telemetry extractors ported and hardened from Cortex (PR #6605):
     - ``solve_ohms_law(text)``
     - ``solve_three_phase_fla(text)``
     - ``solve_vfd_slip(text)`` (alias ``solve_vfd_speed_slip``)
     - ``solve_4_20ma(text)``
     - ``solve_unit_conversions(text)`` (alias ``solve_units_and_thresholds``)
     - ``solve_winding_impedance(text)``
     - ``run_all_solvers(query, telemetry=None)`` (alias ``run_solvers``)
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any

SQRT3: float = math.sqrt(3.0)
WATTS_PER_HP: float = 745.7
PSI_PER_BAR: float = 14.503773773
KPA_PER_PSI: float = 6.894757293168

# Physical lower bounds
_ABS_ZERO_C: float = -273.15
_ABS_ZERO_F: float = -459.67
_ABS_VACUUM_BAR: float = -1.01325
_ABS_VACUUM_PSI: float = -14.695948775
_ABS_VACUUM_KPA: float = -101.325

# NEMA MG 1 / IEC 60085 motor insulation class maximum hot-spot temperatures (°C)
INSULATION_CLASS_MAX_C: dict[str, float] = {
    "B": 130.0,
    "F": 155.0,
    "H": 180.0,
}

# NAMUR NE43 analog 4-20 mA failure & saturation boundaries (mA)
NAMUR_FAULT_LOW_MA: float = 3.6
NAMUR_SAT_LOW_MA: float = 3.8
NAMUR_NORMAL_LOW_MA: float = 4.0
NAMUR_NORMAL_HIGH_MA: float = 20.0
NAMUR_SAT_HIGH_MA: float = 20.5
NAMUR_FAULT_HIGH_MA: float = 21.0

# ---------------------------------------------------------------------------
# Precompiled regex extractors for industrial physical quantities
# ---------------------------------------------------------------------------

_VOLT_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:v(?:ac|dc)?|volts?)\b", re.IGNORECASE)
_AMP_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:a(?:mps?)?|fla)\b", re.IGNORECASE)
_OHM_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:ohms?|Ω)(?!\w)", re.IGNORECASE)
_MOHM_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:m\s*ohms?|mΩ|megohms?)(?!\w)", re.IGNORECASE)
_WATT_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:w|watts?)\b", re.IGNORECASE)
_HP_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:hp|horsepower)\b", re.IGNORECASE)
_KW_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*kw\b", re.IGNORECASE)
_PF_RE = re.compile(
    r"\b(?:pf|power\s*factor)\s*(?:=|of|is)?\s*(0?\.\d+|1(?:\.0+)?)\b", re.IGNORECASE
)
_EFF_RE = re.compile(
    r"\b(?:eff(?:iciency)?)\s*(?:=|of|is)?\s*(0?\.\d+|\d{2}(?:\.\d+)?\s*%)\b", re.IGNORECASE
)
_HZ_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*hz\b", re.IGNORECASE)
_POLE_RE = re.compile(r"\b([2468]|10|12|14|16)\s*[- ]?poles?\b", re.IGNORECASE)
_RPM_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*rpm\b", re.IGNORECASE)
_MA_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*ma\b", re.IGNORECASE)
_RANGE_RE = re.compile(
    r"(?<!\w)(-?\d+(?:\.\d+)?)\s*(?:to|-)\s*(-?\d+(?:\.\d+)?)\s*"
    r"(psi|bar|kpa|°?[cf]|deg\s*[cf]|gpm|lpm|%)(?!\w)",
    re.IGNORECASE,
)
_TEMP_C_RE = re.compile(r"(?<!\w)(-?\d+(?:\.\d+)?)\s*(?:°\s*c|deg\s*c|celsius)\b", re.IGNORECASE)
_TEMP_F_RE = re.compile(r"(?<!\w)(-?\d+(?:\.\d+)?)\s*(?:°\s*f|deg\s*f|fahrenheit)\b", re.IGNORECASE)
_INSULATION_CLASS_RE = re.compile(r"\bclass\s+([bfh])\b", re.IGNORECASE)
_BAR_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*bar\b", re.IGNORECASE)
_PSI_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*psi\b", re.IGNORECASE)
_KPA_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*kpa\b", re.IGNORECASE)
_THREE_PHASE_HINT_RE = re.compile(
    r"\b(3[- ]?phase|three[- ]?phase|3ph|3φ|fla|full\s*load\s*amps?|vfd|motor|hp|kw)\b",
    re.IGNORECASE,
)
_WINDING_HINT_RE = re.compile(
    r"\b(winding|phase[- ]to[- ]phase|stator|coil|imbalance|unbalance|balance|"
    r"megger|insulation|l1[- ]?l2|t1[- ]?t2|u[- ]?v)\b",
    re.IGNORECASE,
)
_WINDING_TRIPLE_RE = re.compile(
    r"\b(\d+(?:\.\d+)?)\s*(?:ohms?|Ω)?\s*[/,]\s*(\d+(?:\.\d+)?)\s*(?:ohms?|Ω)?\s*"
    r"[/,]\s*(\d+(?:\.\d+)?)\s*(?:ohms?|Ω)(?!\w)",
    re.IGNORECASE,
)


# ---------------------------------------------------------------------------
# Strict numeric validation helpers
# ---------------------------------------------------------------------------


def _validate_finite(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a finite number, got {value!r}")
    fval = float(value)
    if not math.isfinite(fval):
        raise ValueError(f"{name} must be a finite number, got {value!r}")
    return fval


def _validate_positive(value: Any, name: str) -> float:
    fval = _validate_finite(value, name)
    if fval <= 0.0:
        raise ValueError(f"{name} must be > 0, got {fval}")
    return fval


def _validate_non_negative(value: Any, name: str) -> float:
    fval = _validate_finite(value, name)
    if fval < 0.0:
        raise ValueError(f"{name} must be >= 0, got {fval}")
    return fval


def _validate_ratio(value: Any, name: str) -> float:
    fval = _validate_positive(value, name)
    if fval > 1.0:
        raise ValueError(f"{name} must be in (0, 1], got {fval}")
    return fval


def _validate_poles(poles: Any) -> int:
    if isinstance(poles, bool) or not isinstance(poles, int):
        raise ValueError(f"poles must be a positive even integer, got {poles!r}")
    if poles < 2 or poles % 2 != 0:
        raise ValueError(f"poles must be a positive even integer >= 2, got {poles}")
    return poles


# ---------------------------------------------------------------------------
# Frozen, typed result dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class OhmsLawResult:
    """Structured result from Ohm's Law & single-phase DC/resistive power solver."""

    voltage_v: float
    current_a: float
    resistance_ohm: float
    power_w: float
    expected_voltage_v: float | None = None
    consistency_error_pct: float | None = None
    flags: tuple[str, ...] = ()
    summary: str = ""
    formula: str = "V = I * R; P = V * I"
    solver: str = "ohms_law"
    _inputs: tuple[tuple[str, float], ...] = ()
    _outputs: tuple[tuple[str, float], ...] = ()

    def to_dict(self) -> dict[str, Any]:
        outputs = (
            dict(self._outputs)
            if self._outputs
            else {
                "voltage_v": self.voltage_v,
                "current_a": self.current_a,
                "resistance_ohm": self.resistance_ohm,
                "power_w": self.power_w,
            }
        )
        return {
            "solver": self.solver,
            "formula": self.formula,
            "inputs": dict(self._inputs),
            "outputs": outputs,
            "flags": list(self.flags),
            "summary": self.summary,
        }


@dataclass(frozen=True)
class ThreePhaseFlaResult:
    """Structured result from 3-phase AC motor FLA & power solver."""

    estimated_fla_a: float
    apparent_power_kva: float
    input_kw: float
    shaft_kw: float
    shaft_hp: float
    voltage_v: float
    power_factor: float
    efficiency: float
    measured_current_a: float | None = None
    load_pct_of_fla: float | None = None
    flags: tuple[str, ...] = ()
    summary: str = ""
    formula: str = "FLA = (P_watts) / (sqrt(3) * V_LL * PF * eff)"
    solver: str = "three_phase_fla"
    _input_hp: float | None = None
    _input_kw: float | None = None

    @property
    def fla_a(self) -> float:
        """Alias for ``estimated_fla_a``."""
        return self.estimated_fla_a

    def to_dict(self) -> dict[str, Any]:
        outputs: dict[str, Any] = {
            "estimated_fla_a": self.estimated_fla_a,
            "apparent_power_kva": self.apparent_power_kva,
            "input_kw": self.input_kw,
            "shaft_kw": self.shaft_kw,
            "shaft_hp": self.shaft_hp,
            "assumed_pf": self.power_factor,
            "assumed_efficiency": self.efficiency,
        }
        if self.measured_current_a is not None:
            outputs["measured_current_a"] = self.measured_current_a
        if self.load_pct_of_fla is not None:
            outputs["load_pct_of_fla"] = self.load_pct_of_fla
        return {
            "solver": self.solver,
            "formula": self.formula,
            "inputs": {
                "hp": self._input_hp,
                "kw": self._input_kw,
                "voltage_v": self.voltage_v,
                "pf": self.power_factor,
                "efficiency": self.efficiency,
            },
            "outputs": outputs,
            "flags": list(self.flags),
            "summary": self.summary,
        }


@dataclass(frozen=True)
class VfdSlipResult:
    """Structured result from VFD synchronous speed & induction slip solver."""

    frequency_hz: float
    poles: int
    synchronous_rpm: float
    actual_rpm: float | None = None
    slip_rpm: float | None = None
    slip_pct: float | None = None
    flags: tuple[str, ...] = ()
    summary: str = ""
    formula: str = "N_sync = 120 * f / poles; slip% = (N_sync - N_actual) / N_sync * 100"
    solver: str = "vfd_speed_slip"

    def to_dict(self) -> dict[str, Any]:
        outputs: dict[str, Any] = {
            "synchronous_rpm": self.synchronous_rpm,
            "poles": self.poles,
        }
        if self.actual_rpm is not None:
            outputs["actual_rpm"] = self.actual_rpm
        if self.slip_rpm is not None:
            outputs["slip_rpm"] = self.slip_rpm
        if self.slip_pct is not None:
            outputs["slip_pct"] = self.slip_pct
        return {
            "solver": self.solver,
            "formula": self.formula,
            "inputs": {
                "frequency_hz": self.frequency_hz,
                "poles": self.poles,
                "actual_rpm": self.actual_rpm,
            },
            "outputs": outputs,
            "flags": list(self.flags),
            "summary": self.summary,
        }


@dataclass(frozen=True)
class Analog420mAResult:
    """Structured result from 4-20 mA analog loop scaling & NAMUR NE43 solver."""

    current_ma: float
    span_pct: float
    namur_status: str
    scaled_value: float | None = None
    scaled_unit: str | None = None
    range_low: float | None = None
    range_high: float | None = None
    flags: tuple[str, ...] = ()
    summary: str = ""
    formula: str = "span% = (mA - 4) / 16 * 100; PV = LRV + (span%/100)*(URV - LRV)"
    solver: str = "sensor_4_20ma"

    def to_dict(self) -> dict[str, Any]:
        outputs: dict[str, Any] = {
            "current_ma": self.current_ma,
            "span_pct": self.span_pct,
            "namur_status": self.namur_status,
        }
        if self.scaled_value is not None:
            outputs["scaled_value"] = self.scaled_value
            outputs["scaled_unit"] = self.scaled_unit
            outputs["range_low"] = self.range_low
            outputs["range_high"] = self.range_high
        return {
            "solver": self.solver,
            "formula": self.formula,
            "inputs": {"current_ma": self.current_ma},
            "outputs": outputs,
            "flags": list(self.flags),
            "summary": self.summary,
        }


@dataclass(frozen=True)
class UnitConversionResult:
    """Structured result from industrial pressure/temperature conversion & thermal checks."""

    quantity: str
    input_value: float
    input_unit: str
    conversions: tuple[tuple[str, float], ...]
    insulation_class: str | None = None
    insulation_max_c: float | None = None
    insulation_margin_c: float | None = None
    flags: tuple[str, ...] = ()
    summary: str = ""
    formula: str = "°F = °C*9/5+32; psi = bar*14.5038; kPa = bar*100"
    solver: str = "unit_threshold"

    @property
    def values(self) -> dict[str, float]:
        """Dictionary of converted unit values."""
        return dict(self.conversions)

    def to_dict(self) -> dict[str, Any]:
        outputs: dict[str, Any] = dict(self.conversions)
        if self.insulation_class is not None:
            outputs["insulation_class"] = self.insulation_class
            outputs["insulation_max_c"] = self.insulation_max_c
            outputs["insulation_margin_c"] = self.insulation_margin_c
        return {
            "solver": self.solver,
            "formula": self.formula,
            "inputs": {self.input_unit: self.input_value},
            "outputs": outputs,
            "flags": list(self.flags),
            "summary": self.summary,
        }


@dataclass(frozen=True)
class WindingImpedanceResult:
    """Structured result from 3-phase winding balance (NEMA MG 1) & Megger (IEEE 43) solver."""

    r_ab_ohm: float | None = None
    r_bc_ohm: float | None = None
    r_ca_ohm: float | None = None
    average_resistance_ohm: float | None = None
    max_deviation_ohm: float | None = None
    imbalance_pct: float | None = None
    balance_status: str | None = None
    insulation_mohm: float | None = None
    rated_voltage_v: float = 480.0
    ieee43_min_mohm: float | None = None
    insulation_status: str | None = None
    flags: tuple[str, ...] = ()
    summary: str = ""
    formula: str = "imbalance% = max(|R_i - R_avg|) / R_avg * 100 (NEMA MG 1); IEEE 43-2013 IR"
    solver: str = "winding_impedance"

    def to_dict(self) -> dict[str, Any]:
        inputs: dict[str, Any] = {}
        outputs: dict[str, Any] = {}
        if self.r_ab_ohm is not None:
            inputs["r_ab_ohm"] = self.r_ab_ohm
            inputs["r_bc_ohm"] = self.r_bc_ohm
            inputs["r_ca_ohm"] = self.r_ca_ohm
            outputs["average_resistance_ohm"] = self.average_resistance_ohm
            outputs["max_deviation_ohm"] = self.max_deviation_ohm
            outputs["imbalance_pct"] = self.imbalance_pct
            outputs["balance_status"] = self.balance_status
        if self.insulation_mohm is not None:
            inputs["insulation_mohm"] = self.insulation_mohm
            inputs["rated_voltage_v"] = self.rated_voltage_v
            outputs["ieee43_min_mohm"] = self.ieee43_min_mohm
            outputs["insulation_status"] = self.insulation_status
        return {
            "solver": self.solver,
            "formula": self.formula,
            "inputs": inputs,
            "outputs": outputs,
            "flags": list(self.flags),
            "summary": self.summary,
        }


# ---------------------------------------------------------------------------
# 1. Pure-numeric structured solvers (strict validation, zero regex)
# ---------------------------------------------------------------------------


def ohms_law(
    *,
    voltage_v: float | None = None,
    current_a: float | None = None,
    resistance_ohm: float | None = None,
    power_w: float | None = None,
) -> OhmsLawResult:
    """Solve Ohm's Law & single-phase DC/resistive power (V = I*R, P = V*I).

    Accepts any 2 of ``(voltage_v, current_a, resistance_ohm, power_w)`` to solve
    for the remaining two, or 3+ values to perform a measurement consistency check.
    Raises ``ValueError`` on missing inputs or physically invalid (<= 0 / non-finite) values.
    """
    v = _validate_positive(voltage_v, "voltage_v") if voltage_v is not None else None
    i = _validate_positive(current_a, "current_a") if current_a is not None else None
    r = _validate_positive(resistance_ohm, "resistance_ohm") if resistance_ohm is not None else None
    p = _validate_positive(power_w, "power_w") if power_w is not None else None

    present = sum(x is not None for x in (v, i, r, p))
    if present < 2:
        raise ValueError("Provide at least 2 of voltage_v, current_a, resistance_ohm, or power_w")

    flags: list[str] = []
    expected_v: float | None = None
    consistency_err_pct: float | None = None
    inputs_map: dict[str, float] = {}
    outputs_map: dict[str, float] = {}

    if v is not None and i is not None and r is not None:
        expected_v = round(i * r, 4)
        calc_p = round(v * i, 2)
        inputs_map = {"voltage_v": v, "current_a": i, "resistance_ohm": r}
        outputs_map = {"expected_voltage_v": expected_v, "power_w": calc_p}
        rel_err = abs(v - (i * r)) / max(abs(i * r), 1e-9)
        consistency_err_pct = round(rel_err * 100.0, 2)
        if rel_err > 0.10:
            flags.append(
                f"Measurement inconsistency: V={v} V differs from I*R={i * r:.2f} V "
                f"by {rel_err * 100:.1f}%"
            )
        if p is not None:
            inputs_map["power_w"] = p
            p_err = abs(p - (v * i)) / max(abs(v * i), 1e-9)
            if p_err > 0.10:
                flags.append(
                    f"Power inconsistency: P={p} W differs from V*I={v * i:.2f} W "
                    f"by {p_err * 100:.1f}%"
                )
        summary = f"Consistency check: I*R = {expected_v} V vs measured {v} V; P = {calc_p} W"
        res_v, res_i, res_r, res_p = round(v, 4), round(i, 4), round(r, 4), calc_p
    elif v is not None and i is not None:
        r_calc = v / i
        p_calc = v * i
        inputs_map = {"voltage_v": v, "current_a": i}
        outputs_map = {"resistance_ohm": round(r_calc, 4), "power_w": round(p_calc, 2)}
        if p is not None:
            inputs_map["power_w"] = p
            p_err = abs(p - p_calc) / max(abs(p_calc), 1e-9)
            consistency_err_pct = round(p_err * 100.0, 2)
            if p_err > 0.10:
                flags.append(
                    f"Power inconsistency: P={p} W differs from V*I={p_calc:.2f} W "
                    f"by {p_err * 100:.1f}%"
                )
        summary = (
            f"R = {outputs_map['resistance_ohm']} Ω, P = {outputs_map['power_w']} W "
            f"(from {v} V, {i} A)"
        )
        res_v, res_i, res_r, res_p = (
            round(v, 4),
            round(i, 4),
            outputs_map["resistance_ohm"],
            outputs_map["power_w"],
        )
    elif v is not None and r is not None:
        i_calc = v / r
        p_calc = v * i_calc
        inputs_map = {"voltage_v": v, "resistance_ohm": r}
        outputs_map = {"current_a": round(i_calc, 4), "power_w": round(p_calc, 2)}
        if p is not None:
            inputs_map["power_w"] = p
            p_err = abs(p - p_calc) / max(abs(p_calc), 1e-9)
            consistency_err_pct = round(p_err * 100.0, 2)
            if p_err > 0.10:
                flags.append(
                    f"Power inconsistency: P={p} W differs from V^2/R={p_calc:.2f} W "
                    f"by {p_err * 100:.1f}%"
                )
        summary = (
            f"I = {outputs_map['current_a']} A, P = {outputs_map['power_w']} W (from {v} V, {r} Ω)"
        )
        res_v, res_i, res_r, res_p = (
            round(v, 4),
            outputs_map["current_a"],
            round(r, 4),
            outputs_map["power_w"],
        )
    elif i is not None and r is not None:
        v_calc = i * r
        p_calc = v_calc * i
        inputs_map = {"current_a": i, "resistance_ohm": r}
        outputs_map = {"voltage_v": round(v_calc, 4), "power_w": round(p_calc, 2)}
        if p is not None:
            inputs_map["power_w"] = p
            p_err = abs(p - p_calc) / max(abs(p_calc), 1e-9)
            consistency_err_pct = round(p_err * 100.0, 2)
            if p_err > 0.10:
                flags.append(
                    f"Power inconsistency: P={p} W differs from I^2*R={p_calc:.2f} W "
                    f"by {p_err * 100:.1f}%"
                )
        summary = (
            f"V = {outputs_map['voltage_v']} V, P = {outputs_map['power_w']} W (from {i} A, {r} Ω)"
        )
        res_v, res_i, res_r, res_p = (
            outputs_map["voltage_v"],
            round(i, 4),
            round(r, 4),
            outputs_map["power_w"],
        )
    elif v is not None and p is not None:
        i_calc = p / v
        r_calc = v / i_calc
        inputs_map = {"voltage_v": v, "power_w": p}
        outputs_map = {"current_a": round(i_calc, 4), "resistance_ohm": round(r_calc, 4)}
        summary = (
            f"I = {outputs_map['current_a']} A, R = {outputs_map['resistance_ohm']} Ω "
            f"(from {v} V, {p} W)"
        )
        res_v, res_i, res_r, res_p = (
            round(v, 4),
            outputs_map["current_a"],
            outputs_map["resistance_ohm"],
            round(p, 2),
        )
    elif i is not None and p is not None:
        v_calc = p / i
        r_calc = v_calc / i
        inputs_map = {"current_a": i, "power_w": p}
        outputs_map = {"voltage_v": round(v_calc, 4), "resistance_ohm": round(r_calc, 4)}
        summary = (
            f"V = {outputs_map['voltage_v']} V, R = {outputs_map['resistance_ohm']} Ω "
            f"(from {i} A, {p} W)"
        )
        res_v, res_i, res_r, res_p = (
            outputs_map["voltage_v"],
            round(i, 4),
            outputs_map["resistance_ohm"],
            round(p, 2),
        )
    else:
        assert r is not None and p is not None
        i_calc = math.sqrt(p / r)
        v_calc = i_calc * r
        inputs_map = {"resistance_ohm": r, "power_w": p}
        outputs_map = {"voltage_v": round(v_calc, 4), "current_a": round(i_calc, 4)}
        summary = (
            f"V = {outputs_map['voltage_v']} V, I = {outputs_map['current_a']} A "
            f"(from {r} Ω, {p} W)"
        )
        res_v, res_i, res_r, res_p = (
            outputs_map["voltage_v"],
            outputs_map["current_a"],
            round(r, 4),
            round(p, 2),
        )

    return OhmsLawResult(
        voltage_v=res_v,
        current_a=res_i,
        resistance_ohm=res_r,
        power_w=res_p,
        expected_voltage_v=expected_v,
        consistency_error_pct=consistency_err_pct,
        flags=tuple(flags),
        summary=summary,
        _inputs=tuple(inputs_map.items()),
        _outputs=tuple(outputs_map.items()),
    )


def three_phase_fla(
    *,
    voltage_v: float,
    hp: float | None = None,
    kw: float | None = None,
    power_factor: float = 0.85,
    efficiency: float = 0.90,
    measured_current_a: float | None = None,
) -> ThreePhaseFlaResult:
    """Compute 3-phase AC motor FLA, kVA, electrical input kW, and overload %.

    Provide ``voltage_v`` (line-to-line) and exactly one of ``hp`` or ``kw``.
    """
    v = _validate_positive(voltage_v, "voltage_v")
    if (hp is None) == (kw is None):
        raise ValueError("Specify exactly one of hp or kw")

    hp_val = _validate_positive(hp, "hp") if hp is not None else None
    kw_val = _validate_positive(kw, "kw") if kw is not None else None
    pf = _validate_ratio(power_factor, "power_factor")
    eff = _validate_ratio(efficiency, "efficiency")
    measured = (
        _validate_non_negative(measured_current_a, "measured_current_a")
        if measured_current_a is not None
        else None
    )

    if hp_val is not None:
        watts_mech = hp_val * WATTS_PER_HP
        shaft_kw = watts_mech / 1000.0
        shaft_hp = hp_val
    else:
        assert kw_val is not None
        watts_mech = kw_val * 1000.0
        shaft_kw = kw_val
        shaft_hp = watts_mech / WATTS_PER_HP

    fla = watts_mech / (SQRT3 * v * pf * eff)
    input_kw = shaft_kw / eff
    apparent_kva = (SQRT3 * v * fla) / 1000.0

    fla_r = round(fla, 2)
    flags: list[str] = []
    summary = f"Estimated 3-phase FLA = {fla_r} A at {v} V (PF={pf:.2f}, eff={eff:.2f})"
    load_pct_r: float | None = None

    if measured is not None:
        load_pct = (measured / fla) * 100.0
        load_pct_r = round(load_pct, 1)
        summary += f"; measured {measured} A = {load_pct_r}% FLA"
        if load_pct > 115.0:
            flags.append(
                f"OVERLOAD: Measured current {measured} A is {load_pct:.1f}% of estimated FLA "
                f"({fla:.1f} A)"
            )
        elif load_pct > 100.0:
            flags.append(
                f"HIGH LOAD: Measured current {measured} A exceeds nominal FLA "
                f"({fla:.1f} A, {load_pct:.1f}%)"
            )

    return ThreePhaseFlaResult(
        estimated_fla_a=fla_r,
        apparent_power_kva=round(apparent_kva, 2),
        input_kw=round(input_kw, 2),
        shaft_kw=round(shaft_kw, 2),
        shaft_hp=round(shaft_hp, 2),
        voltage_v=v,
        power_factor=round(pf, 2),
        efficiency=round(eff, 2),
        measured_current_a=measured,
        load_pct_of_fla=load_pct_r,
        flags=tuple(flags),
        summary=summary,
        _input_hp=hp_val,
        _input_kw=kw_val,
    )


def vfd_slip(
    *,
    frequency_hz: float,
    poles: int = 4,
    actual_rpm: float | None = None,
) -> VfdSlipResult:
    """Compute VFD synchronous speed (N_sync = 120 * f / poles) and induction motor slip."""
    hz = _validate_positive(frequency_hz, "frequency_hz")
    p = _validate_poles(poles)
    rpm = _validate_non_negative(actual_rpm, "actual_rpm") if actual_rpm is not None else None

    n_sync = (120.0 * hz) / p
    n_sync_r = round(n_sync, 1)
    flags: list[str] = []
    summary = f"N_sync = {n_sync_r} RPM at {hz} Hz ({p}-pole)"

    slip_rpm_r: float | None = None
    slip_pct_r: float | None = None

    if rpm is not None:
        slip_rpm = n_sync - rpm
        slip_pct = (slip_rpm / n_sync) * 100.0
        slip_rpm_r = round(slip_rpm, 1)
        slip_pct_r = round(slip_pct, 2)
        summary += f"; actual {rpm} RPM -> slip = {slip_pct_r}%"

        if rpm == 0.0:
            flags.append(
                f"LOCKED ROTOR / STALL: Actual 0 RPM at {hz} Hz (N_sync {n_sync:.1f} RPM, "
                "100.0% slip) — check mechanical jam, brake release, or open phase"
            )
        elif slip_pct < -0.5:
            flags.append(
                f"REGENERATIVE / OVERSPEED: Actual {rpm} RPM exceeds N_sync {n_sync:.1f} RPM "
                "(overhauling load)"
            )
        elif slip_pct > 5.0:
            flags.append(
                f"EXCESSIVE SLIP: {slip_pct:.2f}% (>5% typical NEMA B) — "
                "check mechanical binding, low voltage, or rotor bar fault"
            )

    return VfdSlipResult(
        frequency_hz=hz,
        poles=p,
        synchronous_rpm=n_sync_r,
        actual_rpm=rpm,
        slip_rpm=slip_rpm_r,
        slip_pct=slip_pct_r,
        flags=tuple(flags),
        summary=summary,
    )


def analog_4_20ma(
    current_ma: float,
    *,
    range_low: float | None = None,
    range_high: float | None = None,
    unit: str = "",
) -> Analog420mAResult:
    """Scale 4-20 mA analog loop signals and evaluate NAMUR NE43 diagnostics.

    NAMUR NE43 diagnostic bands:
      - ``<= 3.6 mA``: FAULT_LOW (open-circuit / wire-break / unpowered transmitter)
      - ``3.6 < mA < 3.8``: SATURATION_LOW (out-of-range under-saturation warning)
      - ``3.8 <= mA < 4.0``: UNDER_RANGE (zero drift / negative excursion warning)
      - ``4.0 <= mA <= 20.0``: NORMAL
      - ``20.0 < mA < 20.5``: OVER_RANGE (process above upper range value warning)
      - ``20.5 <= mA < 21.0``: SATURATION_HIGH (out-of-range over-saturation warning)
      - ``>= 21.0 mA``: FAULT_HIGH (short-circuit / transmitter over-range fault)
    """
    ma = _validate_non_negative(current_ma, "current_ma")

    if (range_low is None) != (range_high is None):
        raise ValueError("Both range_low and range_high must be provided together")

    low_val: float | None = None
    high_val: float | None = None
    if range_low is not None and range_high is not None:
        low_val = _validate_finite(range_low, "range_low")
        high_val = _validate_finite(range_high, "range_high")
        if high_val == low_val:
            raise ValueError("range_high and range_low must differ (span cannot be zero)")

    pct_span = ((ma - 4.0) / 16.0) * 100.0
    pct_span_r = round(pct_span, 2)
    flags: list[str] = []

    if ma <= NAMUR_FAULT_LOW_MA:
        namur_status = "FAULT_LOW"
        flags.append(
            f"NAMUR NE43 UNDER-RANGE FAULT ({ma} mA <= 3.6 mA): "
            "open loop, broken wire, unpowered transmitter, or blown channel fuse"
        )
    elif ma < NAMUR_SAT_LOW_MA:
        namur_status = "SATURATION_LOW"
        flags.append(
            f"NAMUR NE43 UNDER-RANGE SATURATION WARNING ({ma} mA in 3.6-3.8 mA): "
            "signal saturated below measurement range"
        )
    elif ma < NAMUR_NORMAL_LOW_MA:
        namur_status = "UNDER_RANGE"
        flags.append(
            f"UNDER-RANGE WARNING ({ma} mA < 4.0 mA): zero drift or negative process excursion"
        )
    elif ma >= NAMUR_FAULT_HIGH_MA:
        namur_status = "FAULT_HIGH"
        flags.append(
            f"NAMUR NE43 OVER-RANGE FAULT ({ma} mA >= 21.0 mA): "
            "transmitter fault, sensor saturation, or loop short"
        )
    elif ma >= NAMUR_SAT_HIGH_MA:
        namur_status = "SATURATION_HIGH"
        flags.append(
            f"NAMUR NE43 OVER-RANGE SATURATION WARNING ({ma} mA in 20.5-21.0 mA): "
            "signal saturated above measurement range"
        )
    elif ma > NAMUR_NORMAL_HIGH_MA:
        namur_status = "OVER_RANGE"
        flags.append(f"OVER-RANGE WARNING ({ma} mA > 20.0 mA): process above upper range value")
    else:
        namur_status = "NORMAL"

    summary = f"4-20 mA signal {ma} mA = {pct_span_r}% of span"
    scaled_val: float | None = None
    unit_clean: str | None = None

    if low_val is not None and high_val is not None:
        scaled = low_val + (pct_span / 100.0) * (high_val - low_val)
        scaled_val = round(scaled, 3)
        unit_clean = unit.strip()
        suffix = f" {unit_clean}" if unit_clean else ""
        summary += f" -> {scaled_val}{suffix} (range {low_val}-{high_val}{suffix})"

    return Analog420mAResult(
        current_ma=ma,
        span_pct=pct_span_r,
        namur_status=namur_status,
        scaled_value=scaled_val,
        scaled_unit=unit_clean,
        range_low=low_val,
        range_high=high_val,
        flags=tuple(flags),
        summary=summary,
    )


def convert_industrial_units(
    value: float,
    unit: str,
    *,
    insulation_class: str = "F",
    pneumatic_context: bool = False,
) -> UnitConversionResult:
    """Convert industrial pressure (psi/bar/kPa) or temperature (°C/°F/K) units.

    For temperatures, evaluates motor insulation thermal flags against NEMA MG 1 /
    IEC 60085 Class B (130 °C), Class F (155 °C), or Class H (180 °C) hot-spot limits
    plus standard industrial bearing/winding inspection alarms (85 °C / 105 °C).
    """
    val = _validate_finite(value, "value")
    if not isinstance(unit, str) or not unit.strip():
        raise ValueError("unit must be a non-empty string")

    norm = re.sub(r"[\s°]+", "", unit.strip().lower())
    flags: list[str] = []

    if norm in {"psi", "bar", "kpa"}:
        if norm == "psi":
            if val < _ABS_VACUUM_PSI:
                raise ValueError(f"Pressure {val} psi is below absolute vacuum")
            bar = val / PSI_PER_BAR
            kpa = val * KPA_PER_PSI
            conversions = (
                ("pressure_bar", round(bar, 3)),
                ("pressure_kpa", round(kpa, 2)),
            )
            input_key = "pressure_psi"
            summary = f"{val} psi = {round(bar, 3)} bar ({round(kpa, 2)} kPa)"
        elif norm == "bar":
            if val < _ABS_VACUUM_BAR:
                raise ValueError(f"Pressure {val} bar is below absolute vacuum")
            psi = val * PSI_PER_BAR
            kpa = val * 100.0
            conversions = (
                ("pressure_psi", round(psi, 2)),
                ("pressure_kpa", round(kpa, 2)),
            )
            input_key = "pressure_bar"
            summary = f"{val} bar = {round(psi, 2)} psi ({round(kpa, 2)} kPa)"
            bar = val
        else:  # kpa
            if val < _ABS_VACUUM_KPA:
                raise ValueError(f"Pressure {val} kPa is below absolute vacuum")
            bar = val / 100.0
            psi = val / KPA_PER_PSI
            conversions = (
                ("pressure_bar", round(bar, 3)),
                ("pressure_psi", round(psi, 2)),
            )
            input_key = "pressure_kpa"
            summary = f"{val} kPa = {round(bar, 3)} bar ({round(psi, 2)} psi)"

        if pneumatic_context and bar < 4.0:
            flags.append(
                f"LOW PNEUMATIC PRESSURE: {round(bar, 3)} bar ({round(bar * PSI_PER_BAR, 2)} psi) "
                "below typical 5-6 bar actuator minimum"
            )

        return UnitConversionResult(
            quantity="pressure",
            input_value=val,
            input_unit=input_key,
            conversions=conversions,
            flags=tuple(flags),
            summary=summary,
            formula="psi = bar * 14.5038; kPa = bar * 100",
        )

    if norm in {"c", "degc", "celsius", "f", "degf", "fahrenheit", "k", "kelvin"}:
        cls_key = insulation_class.strip().upper() if isinstance(insulation_class, str) else ""
        if cls_key not in INSULATION_CLASS_MAX_C:
            raise ValueError(
                f"insulation_class must be one of {sorted(INSULATION_CLASS_MAX_C)}, "
                f"got {insulation_class!r}"
            )
        max_c = INSULATION_CLASS_MAX_C[cls_key]

        if norm in {"c", "degc", "celsius"}:
            if val < _ABS_ZERO_C:
                raise ValueError(f"Temperature {val} °C is below absolute zero")
            temp_c = val
            temp_f = val * 9.0 / 5.0 + 32.0
            temp_k = val + 273.15
            input_key = "temp_c"
            conversions = (
                ("temp_f", round(temp_f, 1)),
                ("temp_k", round(temp_k, 2)),
            )
            summary = f"{val} °C = {round(temp_f, 1)} °F"
        elif norm in {"f", "degf", "fahrenheit"}:
            if val < _ABS_ZERO_F:
                raise ValueError(f"Temperature {val} °F is below absolute zero")
            temp_f = val
            temp_c = (val - 32.0) * 5.0 / 9.0
            temp_k = temp_c + 273.15
            input_key = "temp_f"
            conversions = (
                ("temp_c", round(temp_c, 1)),
                ("temp_k", round(temp_k, 2)),
            )
            summary = f"{val} °F = {round(temp_c, 1)} °C"
        else:  # kelvin
            if val < 0.0:
                raise ValueError(f"Temperature {val} K is below absolute zero")
            temp_k = val
            temp_c = val - 273.15
            temp_f = temp_c * 9.0 / 5.0 + 32.0
            input_key = "temp_k"
            conversions = (
                ("temp_c", round(temp_c, 1)),
                ("temp_f", round(temp_f, 1)),
            )
            summary = f"{val} K = {round(temp_c, 1)} °C ({round(temp_f, 1)} °F)"

        margin_c = round(max_c - temp_c, 1)

        if temp_c >= max_c:
            flags.append(
                f"CRITICAL INSULATION LIMIT (Class {cls_key}): {temp_c:.1f} °C ({temp_f:.1f} °F) "
                f"exceeds NEMA/IEC Class {cls_key} maximum ({max_c:.0f} °C)"
            )
        if temp_c >= 105.0:
            flags.append(
                f"CRITICAL TEMPERATURE: {temp_c:.1f} °C ({temp_f:.1f} °F) exceeds typical "
                "Class B/F bearing/winding alarm limits"
            )
        elif temp_c >= 85.0:
            flags.append(
                f"HIGH TEMPERATURE WARNING: {temp_c:.1f} °C ({temp_f:.1f} °F) warrants "
                "thermal inspection"
            )

        return UnitConversionResult(
            quantity="temperature",
            input_value=val,
            input_unit=input_key,
            conversions=conversions,
            insulation_class=cls_key,
            insulation_max_c=max_c,
            insulation_margin_c=margin_c,
            flags=tuple(flags),
            summary=summary,
            formula="°F = °C * 9/5 + 32; K = °C + 273.15; Class B/F/H = 130/155/180 °C",
        )

    raise ValueError(f"Unsupported unit {unit!r}; supported units: psi, bar, kPa, °C, °F, K")


def winding_impedance_check(
    *,
    r_ab_ohm: float | None = None,
    r_bc_ohm: float | None = None,
    r_ca_ohm: float | None = None,
    insulation_mohm: float | None = None,
    rated_voltage_v: float = 480.0,
) -> WindingImpedanceResult:
    """Evaluate 3-phase motor winding resistance balance (NEMA MG 1) & Megger IR (IEEE 43).

    Phase-to-phase resistance imbalance:
      - ``imbalance_pct = max(|R_i - R_avg|) / R_avg * 100``
      - ``<= 2.0%``: BALANCED
      - ``> 2.0%`` and ``<= 5.0%``: WARNING (inspect lugs / splices / terminations)
      - ``> 5.0%``: FAULT (suspect shorted turns, open parallel path, or bad splice)

    Insulation resistance (Megger, IEEE Std 43-2013 at 40 °C):
      - Low-voltage (``<= 1000 V``): ``< 1.0 MΩ`` FAIL_CRITICAL, ``< 5.0 MΩ`` FAIL_IEEE43,
        ``5.0–100 MΩ`` ACCEPTABLE, ``>= 100 MΩ`` EXCELLENT.
      - Medium/high-voltage (``> 1000 V``): ``< (kV + 1) MΩ`` FAIL_CRITICAL,
        ``< 100 MΩ`` FAIL_IEEE43, ``>= 100 MΩ`` EXCELLENT.
    """
    r_vals = (r_ab_ohm, r_bc_ohm, r_ca_ohm)
    r_present = sum(x is not None for x in r_vals)
    if r_present not in (0, 3):
        raise ValueError(
            "All three phase-to-phase resistances (r_ab_ohm, r_bc_ohm, r_ca_ohm) "
            "must be provided together"
        )
    if r_present == 0 and insulation_mohm is None:
        raise ValueError("Provide 3-phase winding resistances and/or insulation_mohm")

    rated_v = _validate_positive(rated_voltage_v, "rated_voltage_v")

    r_ab: float | None = None
    r_bc: float | None = None
    r_ca: float | None = None
    r_avg_r: float | None = None
    max_dev_r: float | None = None
    imb_pct_r: float | None = None
    balance_status: str | None = None
    flags: list[str] = []
    notes: list[str] = []

    if r_present == 3:
        r_ab = _validate_positive(r_ab_ohm, "r_ab_ohm")
        r_bc = _validate_positive(r_bc_ohm, "r_bc_ohm")
        r_ca = _validate_positive(r_ca_ohm, "r_ca_ohm")
        r_avg = (r_ab + r_bc + r_ca) / 3.0
        max_dev = max(abs(r_ab - r_avg), abs(r_bc - r_avg), abs(r_ca - r_avg))
        imb_pct = (max_dev / r_avg) * 100.0
        r_avg_r = round(r_avg, 4)
        max_dev_r = round(max_dev, 4)
        imb_pct_r = round(imb_pct, 2)

        if imb_pct > 5.0:
            balance_status = "FAULT"
            flags.append(
                f"WINDING IMBALANCE FAULT: Phase-to-phase resistance imbalance {imb_pct_r}% "
                "(>5.0% NEMA MG 1 / IEEE fault limit) — suspect shorted turns, open parallel "
                "path, or high-resistance lug/splice"
            )
        elif imb_pct > 2.0:
            balance_status = "WARNING"
            flags.append(
                f"WINDING IMBALANCE WARNING: Phase-to-phase resistance imbalance {imb_pct_r}% "
                "(>2.0% warning threshold) — inspect motor terminations and T-lead connections"
            )
        else:
            balance_status = "BALANCED"

        notes.append(
            f"Winding R_avg = {r_avg_r} Ω ({r_ab}/{r_bc}/{r_ca} Ω), "
            f"imbalance = {imb_pct_r}% ({balance_status})"
        )

    ir_val: float | None = None
    ieee43_min: float | None = None
    insulation_status: str | None = None

    if insulation_mohm is not None:
        ir_val = _validate_non_negative(insulation_mohm, "insulation_mohm")
        ieee43_min = 5.0 if rated_v <= 1000.0 else 100.0
        critical_min = 1.0 if rated_v <= 1000.0 else round((rated_v / 1000.0) + 1.0, 2)

        if ir_val < critical_min:
            insulation_status = "FAIL_CRITICAL"
            flags.append(
                f"INSULATION RESISTANCE FAULT (IEEE 43): {ir_val} MΩ is below critical minimum "
                f"({critical_min:.1f} MΩ at {rated_v:g} V) — DO NOT ENERGIZE; severe ground or "
                "moisture fault"
            )
        elif ir_val < ieee43_min:
            insulation_status = "FAIL_IEEE43"
            flags.append(
                f"INSULATION RESISTANCE WARNING (IEEE 43): {ir_val} MΩ is below IEEE 43-2013 "
                f"minimum ({ieee43_min:.1f} MΩ at {rated_v:g} V) — clean, dry winding, and retest"
            )
        elif ir_val < 100.0:
            insulation_status = "ACCEPTABLE"
        else:
            insulation_status = "EXCELLENT"

        notes.append(
            f"Megger IR = {ir_val} MΩ at {rated_v:g} V -> {insulation_status} "
            f"(IEEE 43 min {ieee43_min:g} MΩ)"
        )

    return WindingImpedanceResult(
        r_ab_ohm=r_ab,
        r_bc_ohm=r_bc,
        r_ca_ohm=r_ca,
        average_resistance_ohm=r_avg_r,
        max_deviation_ohm=max_dev_r,
        imbalance_pct=imb_pct_r,
        balance_status=balance_status,
        insulation_mohm=ir_val,
        rated_voltage_v=rated_v,
        ieee43_min_mohm=ieee43_min,
        insulation_status=insulation_status,
        flags=tuple(flags),
        summary="; ".join(notes),
    )


# ---------------------------------------------------------------------------
# 2. Natural-language + telemetry extractors (zero-LLM Cortex interface)
# ---------------------------------------------------------------------------


def _first_float(pattern: re.Pattern[str], text: str) -> float | None:
    match = pattern.search(text)
    if not match:
        return None
    try:
        val = float(match.group(1))
    except ValueError:
        return None
    return val if math.isfinite(val) else None


def _extract_winding_resistances(text: str) -> tuple[float, float, float] | None:
    triple = _WINDING_TRIPLE_RE.search(text)
    if triple:
        vals = tuple(float(triple.group(idx)) for idx in (1, 2, 3))
        if all(math.isfinite(x) and x > 0 for x in vals):
            return (vals[0], vals[1], vals[2])

    if _WINDING_HINT_RE.search(text):
        matches = _OHM_RE.findall(text)
        if len(matches) >= 3:
            vals = tuple(float(m) for m in matches[:3])
            if all(math.isfinite(x) and x > 0 for x in vals):
                return (vals[0], vals[1], vals[2])

    return None


def _flatten_telemetry_text(telemetry: dict[str, Any] | None) -> tuple[str, dict[str, float]]:
    """Extract finite numeric telemetry values and a synthetic text snippet for solvers."""
    if not telemetry:
        return "", {}
    nums: dict[str, float] = {}
    parts: list[str] = []

    def _walk(obj: Any, prefix: str = "") -> None:
        if isinstance(obj, dict):
            for k, v in obj.items():
                key = f"{prefix}.{k}" if prefix else str(k)
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    fval = float(v)
                    if math.isfinite(fval):
                        nums[key.lower()] = fval
                elif isinstance(v, (dict, list)):
                    _walk(v, key)
        elif isinstance(obj, list):
            for idx, item in enumerate(obj[:20]):
                _walk(item, f"{prefix}[{idx}]")

    _walk(telemetry)

    winding_r: list[float] = []
    for k, val in nums.items():
        if any(tag in k for tag in ("r_ab", "r_bc", "r_ca")):
            winding_r.append(val)
        elif "insulation_mohm" in k or "megger_mohm" in k or k.endswith("_mohm"):
            parts.append(f"{val} MOhm")
        elif "voltage" in k or k.endswith("_v"):
            parts.append(f"{val} V")
        elif "current_ma" in k or k.endswith("_ma"):
            parts.append(f"{val} mA")
        elif "current" in k or "amps" in k or k.endswith("_a"):
            parts.append(f"{val} A")
        elif "freq" in k or k.endswith("_hz"):
            parts.append(f"{val} Hz")
        elif "rpm" in k or "speed_rpm" in k:
            parts.append(f"{val} RPM")
        elif "poles" in k:
            parts.append(f"{int(val)}-pole")
        elif "temp_c" in k or "temperature_c" in k:
            parts.append(f"{val} °C")
        elif "temp_f" in k or "temperature_f" in k:
            parts.append(f"{val} °F")
        elif "pressure_bar" in k:
            parts.append(f"{val} bar")
        elif "pressure_psi" in k:
            parts.append(f"{val} psi")
        elif "pressure_kpa" in k:
            parts.append(f"{val} kPa")
        elif "motor_hp" in k or k.endswith("_hp"):
            parts.append(f"{val} HP")
        elif "motor_kw" in k or k.endswith("_kw"):
            parts.append(f"{val} kW")
        elif "resistance_ohm" in k or k.endswith("_ohm"):
            parts.append(f"{val} ohms")

    if len(winding_r) >= 3:
        parts.append(f"winding resistance {winding_r[0]} / {winding_r[1]} / {winding_r[2]} ohms")

    return " ".join(parts), nums


def solve_ohms_law(text: str) -> dict[str, Any] | None:
    """Extract Ohm's Law quantities from text and solve when >= 2 of V, I, R, P are present."""
    if not text:
        return None
    v = _first_float(_VOLT_RE, text)
    i = _first_float(_AMP_RE, text)
    r = _first_float(_OHM_RE, text)
    w = _first_float(_WATT_RE, text)

    # Skip if this is a 3-phase motor sizing query (no resistance given, HP/kW present)
    if r is None and (_HP_RE.search(text) or _KW_RE.search(text)):
        return None
    # Skip if this is a 3-phase winding resistance balance test (no current specified)
    if i is None and _extract_winding_resistances(text) is not None:
        return None

    present = sum(x is not None for x in (v, i, r, w))
    if present < 2:
        return None

    try:
        result = ohms_law(voltage_v=v, current_a=i, resistance_ohm=r, power_w=w)
    except ValueError:
        return None
    return result.to_dict()


def solve_three_phase_fla(text: str) -> dict[str, Any] | None:
    """Extract 3-phase motor sizing quantities from text and compute FLA & overload %."""
    if not text:
        return None
    hp = _first_float(_HP_RE, text)
    kw = _first_float(_KW_RE, text)
    v = _first_float(_VOLT_RE, text)
    if (hp is None and kw is None) or v is None or v <= 0:
        return None
    if not _THREE_PHASE_HINT_RE.search(text) and v < 200:
        return None

    pf = _first_float(_PF_RE, text) or 0.85
    eff_match = _EFF_RE.search(text)
    eff = 0.90
    if eff_match:
        raw_eff = eff_match.group(1).strip()
        if raw_eff.endswith("%"):
            eff = float(raw_eff[:-1].strip()) / 100.0
        else:
            val = float(raw_eff)
            eff = val / 100.0 if val > 1.0 else val

    measured_a = _first_float(_AMP_RE, text)
    # Prefer HP if both HP and kW appear in text (e.g. nameplate quoting both)
    use_kw = None if hp is not None else kw
    try:
        result = three_phase_fla(
            voltage_v=v,
            hp=hp,
            kw=use_kw,
            power_factor=pf,
            efficiency=eff,
            measured_current_a=measured_a,
        )
    except ValueError:
        return None
    return result.to_dict()


def solve_vfd_slip(text: str) -> dict[str, Any] | None:
    """Extract VFD frequency, poles, and tachometer RPM from text and compute slip."""
    if not text:
        return None
    hz = _first_float(_HZ_RE, text)
    rpm = _first_float(_RPM_RE, text)
    poles_f = _first_float(_POLE_RE, text)
    if hz is None or hz <= 0:
        return None
    if poles_f is None and rpm is None:
        return None

    poles = int(poles_f) if poles_f is not None else 4
    if poles < 2 or poles % 2 != 0:
        poles = 4

    try:
        result = vfd_slip(frequency_hz=hz, poles=poles, actual_rpm=rpm)
    except ValueError:
        return None
    return result.to_dict()


# Backward-compatible alias matching Cortex PR #6605
solve_vfd_speed_slip = solve_vfd_slip


def solve_4_20ma(text: str) -> dict[str, Any] | None:
    """Extract 4-20 mA analog loop current (and optional LRV-URV range) from text."""
    if not text:
        return None
    ma = _first_float(_MA_RE, text)
    if ma is None:
        return None

    low: float | None = None
    high: float | None = None
    unit = ""
    range_match = _RANGE_RE.search(text)
    if range_match:
        cand_low = float(range_match.group(1))
        cand_high = float(range_match.group(2))
        if math.isfinite(cand_low) and math.isfinite(cand_high) and cand_low != cand_high:
            low = cand_low
            high = cand_high
            unit = range_match.group(3)

    try:
        result = analog_4_20ma(ma, range_low=low, range_high=high, unit=unit)
    except ValueError:
        return None
    return result.to_dict()


def solve_unit_conversions(text: str) -> dict[str, Any] | None:
    """Convert temperature/pressure units and evaluate industrial operating thresholds."""
    if not text:
        return None
    outputs: dict[str, Any] = {}
    inputs: dict[str, Any] = {}
    flags: list[str] = []
    notes: list[str] = []

    cls_match = _INSULATION_CLASS_RE.search(text)
    insulation_class = cls_match.group(1).upper() if cls_match else "F"

    temp_c = _first_float(_TEMP_C_RE, text)
    temp_f = _first_float(_TEMP_F_RE, text)
    if temp_c is not None:
        try:
            t_res = convert_industrial_units(temp_c, "C", insulation_class=insulation_class)
        except ValueError:
            t_res = None
        if t_res is not None:
            inputs["temp_c"] = temp_c
            outputs.update(t_res.values)
            if cls_match:
                outputs["insulation_class"] = t_res.insulation_class
                outputs["insulation_max_c"] = t_res.insulation_max_c
            flags.extend(t_res.flags)
            notes.append(t_res.summary)
    elif temp_f is not None:
        try:
            t_res = convert_industrial_units(temp_f, "F", insulation_class=insulation_class)
        except ValueError:
            t_res = None
        if t_res is not None:
            inputs["temp_f"] = temp_f
            outputs.update(t_res.values)
            if cls_match:
                outputs["insulation_class"] = t_res.insulation_class
                outputs["insulation_max_c"] = t_res.insulation_max_c
            flags.extend(t_res.flags)
            notes.append(t_res.summary)

    pneumatic = "pneumatic" in text.lower()
    bar = _first_float(_BAR_RE, text)
    psi = _first_float(_PSI_RE, text)
    kpa = _first_float(_KPA_RE, text)
    if bar is not None:
        try:
            p_res = convert_industrial_units(bar, "bar", pneumatic_context=pneumatic)
        except ValueError:
            p_res = None
        if p_res is not None:
            inputs["pressure_bar"] = bar
            outputs.update(p_res.values)
            flags.extend(p_res.flags)
            notes.append(p_res.summary)
    elif psi is not None:
        try:
            p_res = convert_industrial_units(psi, "psi", pneumatic_context=pneumatic)
        except ValueError:
            p_res = None
        if p_res is not None:
            inputs["pressure_psi"] = psi
            outputs.update(p_res.values)
            flags.extend(p_res.flags)
            notes.append(p_res.summary)
    elif kpa is not None:
        try:
            p_res = convert_industrial_units(kpa, "kPa", pneumatic_context=pneumatic)
        except ValueError:
            p_res = None
        if p_res is not None:
            inputs["pressure_kpa"] = kpa
            outputs.update(p_res.values)
            flags.extend(p_res.flags)
            notes.append(p_res.summary)

    # 480VAC line voltage tolerance check (±10%: 432V - 528V)
    v = _first_float(_VOLT_RE, text)
    text_lower = text.lower()
    if (
        v is not None
        and 350.0 <= v <= 600.0
        and "vdc" not in text_lower
        and "dc bus" not in text_lower
    ):
        if v < 432.0:
            dev_pct = round(((v - 480.0) / 480.0) * 100.0, 1)
            flags.append(
                f"LOW LINE VOLTAGE ({v} V): below -10% tolerance for 480VAC nominal (432 V) — "
                "explains VFD undervoltage trips"
            )
            inputs["line_voltage_v"] = v
            outputs["nominal_480v_deviation_pct"] = dev_pct
            notes.append(f"{v} V is {dev_pct}% vs 480VAC nominal")
        elif v > 528.0:
            dev_pct = round(((v - 480.0) / 480.0) * 100.0, 1)
            flags.append(
                f"HIGH LINE VOLTAGE ({v} V): above +10% tolerance for 480VAC nominal (528 V) — "
                "risk of overvoltage trip"
            )
            inputs["line_voltage_v"] = v
            outputs["nominal_480v_deviation_pct"] = dev_pct
            notes.append(f"{v} V is +{dev_pct}% vs 480VAC nominal")

    if not notes:
        return None
    return {
        "solver": "unit_threshold",
        "formula": "°F = °C*9/5+32; psi = bar*14.5038; 480VAC ±10% = [432V, 528V]",
        "inputs": inputs,
        "outputs": outputs,
        "flags": flags,
        "summary": "; ".join(notes),
    }


# Backward-compatible alias matching Cortex PR #6605
solve_units_and_thresholds = solve_unit_conversions


def solve_winding_impedance(text: str) -> dict[str, Any] | None:
    """Extract 3-phase winding resistances and/or Megger MΩ readings from text."""
    if not text:
        return None
    triple = _extract_winding_resistances(text)
    mohm = _first_float(_MOHM_RE, text)
    if triple is None and mohm is None:
        return None

    rated_v = _first_float(_VOLT_RE, text) or 480.0
    if rated_v <= 0:
        rated_v = 480.0

    r_ab, r_bc, r_ca = triple if triple is not None else (None, None, None)
    try:
        result = winding_impedance_check(
            r_ab_ohm=r_ab,
            r_bc_ohm=r_bc,
            r_ca_ohm=r_ca,
            insulation_mohm=mohm,
            rated_voltage_v=rated_v,
        )
    except ValueError:
        return None
    return result.to_dict()


def run_all_solvers(query: str, telemetry: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Run all applicable deterministic electrical & industrial math solvers.

    Executes in < 1 ms with zero LLM tokens and zero external dependencies.
    """
    query_str = query if isinstance(query, str) else ""
    telem_text, _ = _flatten_telemetry_text(telemetry)
    combined = f"{query_str}\n{telem_text}".strip()
    if not combined:
        return []

    results: list[dict[str, Any]] = []
    for solver_fn in (
        solve_ohms_law,
        solve_three_phase_fla,
        solve_vfd_slip,
        solve_4_20ma,
        solve_unit_conversions,
        solve_winding_impedance,
    ):
        res = solver_fn(combined)
        if res is not None:
            results.append(res)
    return results


# Backward-compatible alias matching Cortex PR #6605
run_solvers = run_all_solvers
