"""Deterministic industrial math & symbolic solvers for FactoryLM Cortex.

Zero LLM tokens. Triggered automatically when numeric values + engineering units
appear in the technician's query or live simulated plant telemetry.

Supported solvers:
  1. Ohm's Law & single-phase DC/resistive power (V, I, R, P)
  2. 3-Phase AC motor power & Full Load Amps (HP / kW, V_LL, PF, eff -> FLA & overload %)
  3. VFD synchronous speed & induction motor slip (Hz, poles, actual RPM)
  4. 4-20 mA analog loop scaling & NAMUR NE43 wire-break / short diagnostics
  5. Pressure / temperature / voltage unit conversions & industrial threshold checks
"""

from __future__ import annotations

import math
import re
from typing import Any

_SQRT3 = math.sqrt(3.0)

# Regex extractors for industrial physical quantities
_VOLT_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:v(?:ac|dc)?|volts?)\b", re.IGNORECASE)
_AMP_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:a(?:mps?)?|fla)\b", re.IGNORECASE)
_OHM_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:ohms?|Ω)\b", re.IGNORECASE)
_HP_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*(?:hp|horsepower)\b", re.IGNORECASE)
_KW_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*kw\b", re.IGNORECASE)
_PF_RE = re.compile(
    r"\b(?:pf|power\s*factor)\s*(?:=|of|is)?\s*(0?\.\d+|1(?:\.0+)?)\b", re.IGNORECASE
)
_EFF_RE = re.compile(
    r"\b(?:eff(?:iciency)?)\s*(?:=|of|is)?\s*(0?\.\d+|\d{2}(?:\.\d+)?\s*%)\b", re.IGNORECASE
)
_HZ_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*hz\b", re.IGNORECASE)
_POLE_RE = re.compile(r"\b([2468]|10|12)\s*[- ]?poles?\b", re.IGNORECASE)
_RPM_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*rpm\b", re.IGNORECASE)
_MA_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*ma\b", re.IGNORECASE)
_RANGE_RE = re.compile(
    r"\b(-?\d+(?:\.\d+)?)\s*(?:to|-)\s*(-?\d+(?:\.\d+)?)\s*(psi|bar|kpa|°?[cf]|deg\s*[cf]|gpm|lpm|%)\b",
    re.IGNORECASE,
)
_TEMP_C_RE = re.compile(r"\b(-?\d+(?:\.\d+)?)\s*(?:°\s*c|deg\s*c|celsius)\b", re.IGNORECASE)
_TEMP_F_RE = re.compile(r"\b(-?\d+(?:\.\d+)?)\s*(?:°\s*f|deg\s*f|fahrenheit)\b", re.IGNORECASE)
_BAR_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*bar\b", re.IGNORECASE)
_PSI_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*psi\b", re.IGNORECASE)
_KPA_RE = re.compile(r"\b(\d+(?:\.\d+)?)\s*kpa\b", re.IGNORECASE)
_THREE_PHASE_HINT_RE = re.compile(
    r"\b(3[- ]?phase|three[- ]?phase|3ph|3φ|fla|full\s*load\s*amps?|vfd|motor|hp|kw)\b",
    re.IGNORECASE,
)


def _first_float(pattern: re.Pattern[str], text: str) -> float | None:
    m = pattern.search(text)
    if not m:
        return None
    try:
        return float(m.group(1))
    except ValueError:
        return None


def _flatten_telemetry_text(telemetry: dict[str, Any] | None) -> tuple[str, dict[str, float]]:
    """Extract numeric telemetry values and a synthetic text snippet for solvers."""
    if not telemetry:
        return "", {}
    nums: dict[str, float] = {}
    parts: list[str] = []

    def _walk(obj: Any, prefix: str = "") -> None:
        if isinstance(obj, dict):
            for k, v in obj.items():
                key = f"{prefix}.{k}" if prefix else str(k)
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    nums[key.lower()] = float(v)
                elif isinstance(v, (dict, list)):
                    _walk(v, key)
        elif isinstance(obj, list):
            for idx, item in enumerate(obj[:20]):
                _walk(item, f"{prefix}[{idx}]")

    _walk(telemetry)
    for k, val in nums.items():
        if "voltage" in k or k.endswith("_v"):
            parts.append(f"{val} V")
        elif "current" in k or "amps" in k or k.endswith("_a"):
            parts.append(f"{val} A")
        elif "freq" in k or k.endswith("_hz"):
            parts.append(f"{val} Hz")
        elif "rpm" in k or "speed_rpm" in k:
            parts.append(f"{val} RPM")
        elif "temp_c" in k or "temperature_c" in k:
            parts.append(f"{val} °C")
        elif "pressure_bar" in k:
            parts.append(f"{val} bar")
        elif "pressure_psi" in k:
            parts.append(f"{val} psi")
        elif k.endswith("_ma"):
            parts.append(f"{val} mA")
    return " ".join(parts), nums


def solve_ohms_law(text: str) -> dict[str, Any] | None:
    """Solve Ohm's Law (V = I * R, P = V * I) when at least 2 of V, I, R are present."""
    v = _first_float(_VOLT_RE, text)
    i = _first_float(_AMP_RE, text)
    r = _first_float(_OHM_RE, text)

    present = sum(x is not None for x in (v, i, r))
    if present < 2:
        return None
    # Skip if this is purely a 3-phase motor sizing query (no resistance given, HP/kW present)
    if r is None and (_HP_RE.search(text) or _KW_RE.search(text)):
        return None

    inputs: dict[str, float] = {}
    outputs: dict[str, float] = {}
    flags: list[str] = []

    if v is not None and i is not None and r is None:
        if i == 0:
            return None
        r = v / i
        p = v * i
        inputs = {"voltage_v": v, "current_a": i}
        outputs = {"resistance_ohm": round(r, 4), "power_w": round(p, 2)}
        summary = (
            f"R = {outputs['resistance_ohm']} Ω, P = {outputs['power_w']} W (from {v} V, {i} A)"
        )
    elif v is not None and r is not None and i is None:
        if r == 0:
            return None
        i = v / r
        p = v * i
        inputs = {"voltage_v": v, "resistance_ohm": r}
        outputs = {"current_a": round(i, 4), "power_w": round(p, 2)}
        summary = f"I = {outputs['current_a']} A, P = {outputs['power_w']} W (from {v} V, {r} Ω)"
    elif i is not None and r is not None and v is None:
        v = i * r
        p = v * i
        inputs = {"current_a": i, "resistance_ohm": r}
        outputs = {"voltage_v": round(v, 4), "power_w": round(p, 2)}
        summary = f"V = {outputs['voltage_v']} V, P = {outputs['power_w']} W (from {i} A, {r} Ω)"
    else:
        assert v is not None and i is not None and r is not None
        expected_v = i * r
        p = v * i
        inputs = {"voltage_v": v, "current_a": i, "resistance_ohm": r}
        outputs = {"expected_voltage_v": round(expected_v, 4), "power_w": round(p, 2)}
        rel_err = abs(v - expected_v) / max(abs(expected_v), 1e-6)
        if rel_err > 0.10:
            flags.append(
                f"Measurement inconsistency: V={v} V differs from I*R={expected_v:.2f} V by {rel_err * 100:.1f}%"
            )
        summary = f"Consistency check: I*R = {outputs['expected_voltage_v']} V vs measured {v} V; P = {outputs['power_w']} W"

    return {
        "solver": "ohms_law",
        "formula": "V = I * R; P = V * I",
        "inputs": inputs,
        "outputs": outputs,
        "flags": flags,
        "summary": summary,
    }


def solve_three_phase_fla(text: str) -> dict[str, Any] | None:
    """Compute 3-phase motor FLA and overload % from HP or kW and line voltage."""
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

    if hp is not None:
        watts_mech = hp * 745.7
        fla = watts_mech / (_SQRT3 * v * pf * eff)
        kw_calc = watts_mech / 1000.0
    else:
        assert kw is not None
        watts_mech = kw * 1000.0
        fla = watts_mech / (_SQRT3 * v * pf * eff)
        kw_calc = kw

    measured_a = _first_float(_AMP_RE, text)
    outputs: dict[str, Any] = {
        "estimated_fla_a": round(fla, 2),
        "shaft_kw": round(kw_calc, 2),
        "assumed_pf": round(pf, 2),
        "assumed_efficiency": round(eff, 2),
    }
    flags: list[str] = []
    summary = f"Estimated 3-phase FLA = {outputs['estimated_fla_a']} A at {v} V (PF={pf:.2f}, eff={eff:.2f})"

    if measured_a is not None and fla > 0:
        load_pct = (measured_a / fla) * 100.0
        outputs["measured_current_a"] = measured_a
        outputs["load_pct_of_fla"] = round(load_pct, 1)
        summary += f"; measured {measured_a} A = {outputs['load_pct_of_fla']}% FLA"
        if load_pct > 115.0:
            flags.append(
                f"OVERLOAD: Measured current {measured_a} A is {load_pct:.1f}% of estimated FLA ({fla:.1f} A)"
            )
        elif load_pct > 100.0:
            flags.append(
                f"HIGH LOAD: Measured current {measured_a} A exceeds nominal FLA ({fla:.1f} A, {load_pct:.1f}%)"
            )

    return {
        "solver": "three_phase_fla",
        "formula": "FLA = (P_watts) / (sqrt(3) * V_LL * PF * eff)",
        "inputs": {"hp": hp, "kw": kw, "voltage_v": v, "pf": pf, "efficiency": eff},
        "outputs": outputs,
        "flags": flags,
        "summary": summary,
    }


def solve_vfd_speed_slip(text: str) -> dict[str, Any] | None:
    """Compute VFD synchronous speed (N_sync = 120 * f / poles) and induction slip."""
    hz = _first_float(_HZ_RE, text)
    rpm = _first_float(_RPM_RE, text)
    poles_f = _first_float(_POLE_RE, text)
    if hz is None:
        return None
    if poles_f is None and rpm is None:
        return None

    poles = int(poles_f) if poles_f is not None else 4
    if poles <= 0 or poles % 2 != 0:
        poles = 4

    n_sync = (120.0 * hz) / poles
    outputs: dict[str, Any] = {
        "synchronous_rpm": round(n_sync, 1),
        "poles": poles,
    }
    flags: list[str] = []
    summary = f"N_sync = {outputs['synchronous_rpm']} RPM at {hz} Hz ({poles}-pole)"

    if rpm is not None and n_sync > 0:
        slip_rpm = n_sync - rpm
        slip_pct = (slip_rpm / n_sync) * 100.0
        outputs["actual_rpm"] = rpm
        outputs["slip_rpm"] = round(slip_rpm, 1)
        outputs["slip_pct"] = round(slip_pct, 2)
        summary += f"; actual {rpm} RPM -> slip = {outputs['slip_pct']}%"
        if slip_pct < -0.5:
            flags.append(
                f"REGENERATIVE / OVERSPEED: Actual {rpm} RPM exceeds N_sync {n_sync:.1f} RPM (overhauling load)"
            )
        elif slip_pct > 5.0:
            flags.append(
                f"EXCESSIVE SLIP: {slip_pct:.2f}% (>5% typical NEMA B) — check mechanical binding, low voltage, or rotor bar fault"
            )

    return {
        "solver": "vfd_speed_slip",
        "formula": "N_sync = 120 * f / poles; slip% = (N_sync - N_actual) / N_sync * 100",
        "inputs": {"frequency_hz": hz, "poles": poles, "actual_rpm": rpm},
        "outputs": outputs,
        "flags": flags,
        "summary": summary,
    }


def solve_4_20ma(text: str) -> dict[str, Any] | None:
    """Scale 4-20 mA analog loop signals and detect NAMUR NE43 wire-break / short faults."""
    ma = _first_float(_MA_RE, text)
    if ma is None:
        return None

    pct_span = ((ma - 4.0) / 16.0) * 100.0
    outputs: dict[str, Any] = {
        "current_ma": ma,
        "span_pct": round(pct_span, 2),
    }
    flags: list[str] = []

    if ma < 3.6:
        flags.append(
            f"NAMUR NE43 UNDER-RANGE FAULT ({ma} mA < 3.6 mA): open loop, broken wire, unpowered transmitter, or blown channel fuse"
        )
    elif ma < 4.0:
        flags.append(
            f"UNDER-RANGE WARNING ({ma} mA < 4.0 mA): zero drift or negative process excursion"
        )
    elif ma > 20.5:
        flags.append(
            f"NAMUR NE43 OVER-RANGE FAULT ({ma} mA > 20.5 mA): transmitter fault, sensor saturation, or loop short"
        )
    elif ma > 20.0:
        flags.append(f"OVER-RANGE WARNING ({ma} mA > 20.0 mA): process above upper range value")

    summary = f"4-20 mA signal {ma} mA = {outputs['span_pct']}% of span"

    range_match = _RANGE_RE.search(text)
    if range_match:
        low = float(range_match.group(1))
        high = float(range_match.group(2))
        unit = range_match.group(3)
        scaled = low + (pct_span / 100.0) * (high - low)
        outputs["scaled_value"] = round(scaled, 3)
        outputs["scaled_unit"] = unit
        outputs["range_low"] = low
        outputs["range_high"] = high
        summary += f" -> {outputs['scaled_value']} {unit} (range {low}-{high} {unit})"

    return {
        "solver": "sensor_4_20ma",
        "formula": "span% = (mA - 4) / 16 * 100; PV = LRV + (span%/100)*(URV - LRV)",
        "inputs": {"current_ma": ma},
        "outputs": outputs,
        "flags": flags,
        "summary": summary,
    }


def solve_units_and_thresholds(text: str) -> dict[str, Any] | None:
    """Convert temperature / pressure units and check standard industrial operating bounds."""
    outputs: dict[str, Any] = {}
    inputs: dict[str, Any] = {}
    flags: list[str] = []
    notes: list[str] = []

    temp_c = _first_float(_TEMP_C_RE, text)
    temp_f = _first_float(_TEMP_F_RE, text)
    if temp_c is not None:
        conv_f = temp_c * 9.0 / 5.0 + 32.0
        inputs["temp_c"] = temp_c
        outputs["temp_f"] = round(conv_f, 1)
        notes.append(f"{temp_c} °C = {outputs['temp_f']} °F")
        if temp_c >= 105.0:
            flags.append(
                f"CRITICAL TEMPERATURE: {temp_c} °C ({conv_f:.1f} °F) exceeds typical Class B/F bearing/winding alarm limits"
            )
        elif temp_c >= 85.0:
            flags.append(
                f"HIGH TEMPERATURE WARNING: {temp_c} °C ({conv_f:.1f} °F) warrants thermal inspection"
            )
    elif temp_f is not None:
        conv_c = (temp_f - 32.0) * 5.0 / 9.0
        inputs["temp_f"] = temp_f
        outputs["temp_c"] = round(conv_c, 1)
        notes.append(f"{temp_f} °F = {outputs['temp_c']} °C")
        if conv_c >= 105.0:
            flags.append(
                f"CRITICAL TEMPERATURE: {temp_f} °F ({conv_c:.1f} °C) exceeds typical bearing/winding alarm limits"
            )
        elif conv_c >= 85.0:
            flags.append(
                f"HIGH TEMPERATURE WARNING: {temp_f} °F ({conv_c:.1f} °C) warrants thermal inspection"
            )

    bar = _first_float(_BAR_RE, text)
    psi = _first_float(_PSI_RE, text)
    kpa = _first_float(_KPA_RE, text)
    if bar is not None:
        inputs["pressure_bar"] = bar
        outputs["pressure_psi"] = round(bar * 14.5038, 2)
        notes.append(f"{bar} bar = {outputs['pressure_psi']} psi")
        if bar < 4.0 and "pneumatic" in text.lower():
            flags.append(
                f"LOW PNEUMATIC PRESSURE: {bar} bar ({outputs['pressure_psi']} psi) below typical 5-6 bar actuator minimum"
            )
    elif psi is not None:
        inputs["pressure_psi"] = psi
        outputs["pressure_bar"] = round(psi / 14.5038, 3)
        notes.append(f"{psi} psi = {outputs['pressure_bar']} bar")
    elif kpa is not None:
        inputs["pressure_kpa"] = kpa
        outputs["pressure_psi"] = round(kpa * 0.145038, 2)
        outputs["pressure_bar"] = round(kpa / 100.0, 3)
        notes.append(f"{kpa} kPa = {outputs['pressure_bar']} bar ({outputs['pressure_psi']} psi)")

    # 480VAC line voltage tolerance check (±10%: 432V - 528V)
    v = _first_float(_VOLT_RE, text)
    if (
        v is not None
        and 350.0 <= v <= 600.0
        and "vdc" not in text.lower()
        and "dc bus" not in text.lower()
    ):
        if v < 432.0:
            flags.append(
                f"LOW LINE VOLTAGE ({v} V): below -10% tolerance for 480VAC nominal (432 V) — explains VFD undervoltage trips"
            )
            inputs["line_voltage_v"] = v
            outputs["nominal_480v_deviation_pct"] = round(((v - 480.0) / 480.0) * 100.0, 1)
            notes.append(f"{v} V is {outputs['nominal_480v_deviation_pct']}% vs 480VAC nominal")
        elif v > 528.0:
            flags.append(
                f"HIGH LINE VOLTAGE ({v} V): above +10% tolerance for 480VAC nominal (528 V) — risk of overvoltage trip"
            )
            inputs["line_voltage_v"] = v
            outputs["nominal_480v_deviation_pct"] = round(((v - 480.0) / 480.0) * 100.0, 1)
            notes.append(f"{v} V is +{outputs['nominal_480v_deviation_pct']}% vs 480VAC nominal")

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


def run_solvers(query: str, telemetry: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Run all applicable deterministic industrial math/symbolic solvers."""
    telem_text, _ = _flatten_telemetry_text(telemetry)
    combined = f"{query}\n{telem_text}".strip()
    if not combined:
        return []

    results: list[dict[str, Any]] = []
    for solver_fn in (
        solve_ohms_law,
        solve_three_phase_fla,
        solve_vfd_speed_slip,
        solve_4_20ma,
        solve_units_and_thresholds,
    ):
        res = solver_fn(combined)
        if res is not None:
            results.append(res)
    return results
