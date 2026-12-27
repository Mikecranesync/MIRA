"""Deterministic Industrial Engineering Calculator & Unit-Conversion Tool.

Stdlib-only (``decimal`` + ``math``), zero external runtime dependencies,
designed for direct exposure as a single compact MCP / OpenAI tool
(``calculate_industrial_engineering``) so small 4B/8B models never attempt
mental arithmetic on electrical, mechanical, hydraulic, or bearing formulas.

Includes:
- Dimensionally-validated unit conversion across Pressure, Power, Length,
  Torque, Temperature (absolute + delta-T), Flow, Mass, Force, Frequency/Speed,
  Volume, and Viscosity.
- 7 deterministic industrial calculators:
  1. ``three_phase_electrical``
  2. ``ohms_law_and_power``
  3. ``analog_signal_scaling``
  4. ``motor_sync_speed_and_slip``
  5. ``pump_affinity_laws``
  6. ``bearing_defect_frequencies``
  7. ``cable_voltage_drop``
"""

from __future__ import annotations

import math
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any

_SQRT3 = Decimal("1.732050807568877293527446342")
_PI = Decimal("3.141592653589793238462643383")
_WATTS_PER_HP = Decimal("745.69987158227022")
_KW_PER_HP = _WATTS_PER_HP / Decimal("1000")
_TORQUE_CONST_LBFT = Decimal("33000") / (Decimal("2") * _PI)  # 5252.113122...
_TORQUE_CONST_NM = Decimal("30000") / _PI  # 9549.2965855...


def _to_decimal(val: Any, name: str) -> Decimal:
    if isinstance(val, bool) or val is None:
        raise ValueError(f"Parameter '{name}' must be a finite numeric value.")
    try:
        d = Decimal(str(val).strip())
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"Parameter '{name}' is not a valid number: {val!r}") from exc
    if not d.is_finite():
        raise ValueError(f"Parameter '{name}' must be finite, got: {val!r}")
    return d


def _round_dec(val: Decimal, places: int = 4) -> float:
    quant = Decimal("1") if places <= 0 else Decimal("0." + "0" * (places - 1) + "1")
    return float(val.quantize(quant, rounding=ROUND_HALF_UP))


def _err(operation: str, error_code: str, message: str, **extra: Any) -> dict[str, Any]:
    out: dict[str, Any] = {
        "status": "error",
        "operation": operation,
        "error_code": error_code,
        "message": message,
    }
    out.update(extra)
    return out


# ---------------------------------------------------------------------------
# Dimensionally-Validated Unit Conversion Engine
# ---------------------------------------------------------------------------
# Linear unit factor tables: value_in_base = value * factor
_LINEAR_UNITS: dict[str, dict[str, Decimal]] = {
    "pressure": {
        "pa": Decimal("1"),
        "kpa": Decimal("1000"),
        "mpa": Decimal("1000000"),
        "bar": Decimal("100000"),
        "mbar": Decimal("100"),
        "psi": Decimal("6894.757293168361"),
        "in_wc": Decimal("249.08891"),
        "mm_wc": Decimal("9.80665"),
        "in_hg": Decimal("3386.388666666667"),
        "atm": Decimal("101325"),
    },
    "power": {
        "w": Decimal("1"),
        "kw": Decimal("1000"),
        "hp": _WATTS_PER_HP,
        "btu/hr": Decimal("0.2930710701722222"),
    },
    "length": {
        "mm": Decimal("0.001"),
        "cm": Decimal("0.01"),
        "m": Decimal("1"),
        "in": Decimal("0.0254"),
        "ft": Decimal("0.3048"),
        "mil": Decimal("0.0000254"),
    },
    "torque": {
        "n-m": Decimal("1"),
        "lb-ft": Decimal("1.3558179483314004"),
        "in-lb": Decimal("0.1129848290276167"),
    },
    "flow": {
        "l/min": Decimal("1"),
        "gpm": Decimal("3.785411784"),
        "m3/hr": Decimal("1000") / Decimal("60"),
        "cfm": Decimal("28.316846592"),
    },
    "mass": {
        "g": Decimal("0.001"),
        "kg": Decimal("1"),
        "lb": Decimal("0.45359237"),
        "oz": Decimal("0.028349523125"),
    },
    "force": {
        "n": Decimal("1"),
        "kn": Decimal("1000"),
        "lbf": Decimal("4.4482216152605"),
        "kgf": Decimal("9.80665"),
    },
    "frequency_speed": {
        "hz": Decimal("1"),
        "rpm": Decimal("1") / Decimal("60"),
        "rad/s": Decimal("1") / (Decimal("2") * _PI),
    },
    "volume": {
        "ml": Decimal("0.001"),
        "l": Decimal("1"),
        "gal": Decimal("3.785411784"),
        "fl_oz": Decimal("0.0295735295625"),
        "in3": Decimal("0.016387064"),
        "ft3": Decimal("28.316846592"),
    },
    "kinematic_viscosity": {
        "cst": Decimal("1"),
        "mm2/s": Decimal("1"),
        "st": Decimal("100"),
        "m2/s": Decimal("1000000"),
    },
    "dynamic_viscosity": {
        "cp": Decimal("1"),
        "mpa-s": Decimal("1"),
        "pa-s": Decimal("1000"),
    },
    "temperature_delta": {
        "delta_c": Decimal("1"),
        "delta_k": Decimal("1"),
        "delta_f": Decimal("5") / Decimal("9"),
    },
}

_UNIT_ALIASES: dict[str, str] = {
    # Pressure
    "pa": "pa",
    "pascal": "pa",
    "pascals": "pa",
    "kpa": "kpa",
    "mpa": "mpa",
    "bar": "bar",
    "mbar": "mbar",
    "psi": "psi",
    "psig": "psi",
    "psia": "psi",
    "in_wc": "in_wc",
    "inwc": "in_wc",
    "in.w.c.": "in_wc",
    "in.wc": "in_wc",
    "inw.c.": "in_wc",
    "inh2o": "in_wc",
    "in_h2o": "in_wc",
    "iwc": "in_wc",
    "mm_wc": "mm_wc",
    "mmwc": "mm_wc",
    "mmh2o": "mm_wc",
    "mm_h2o": "mm_wc",
    "in_hg": "in_hg",
    "inhg": "in_hg",
    "atm": "atm",
    # Power
    "w": "w",
    "watt": "w",
    "watts": "w",
    "kw": "kw",
    "hp": "hp",
    "horsepower": "hp",
    "btu/hr": "btu/hr",
    "btu/h": "btu/hr",
    "btuh": "btu/hr",
    # Length
    "mm": "mm",
    "cm": "cm",
    "m": "m",
    "meter": "m",
    "meters": "m",
    "in": "in",
    "inch": "in",
    "inches": "in",
    "ft": "ft",
    "foot": "ft",
    "feet": "ft",
    "mil": "mil",
    "mils": "mil",
    "thou": "mil",
    # Torque
    "n-m": "n-m",
    "nm": "n-m",
    "n·m": "n-m",
    "n*m": "n-m",
    "lb-ft": "lb-ft",
    "ft-lb": "lb-ft",
    "ft-lbs": "lb-ft",
    "lb-ft.": "lb-ft",
    "lbf-ft": "lb-ft",
    "ft-lbf": "lb-ft",
    "in-lb": "in-lb",
    "in-lbs": "in-lb",
    "lb-in": "in-lb",
    "lbf-in": "in-lb",
    # Temperature (absolute & delta)
    "c": "c",
    "°c": "c",
    "degc": "c",
    "celsius": "c",
    "f": "f",
    "°f": "f",
    "degf": "f",
    "fahrenheit": "f",
    "k": "k",
    "kelvin": "k",
    "delta_c": "delta_c",
    "deltac": "delta_c",
    "dc": "delta_c",
    "Δc": "delta_c",
    "δc": "delta_c",
    "delta_f": "delta_f",
    "deltaf": "delta_f",
    "df": "delta_f",
    "Δf": "delta_f",
    "δf": "delta_f",
    "delta_k": "delta_k",
    "deltak": "delta_k",
    "dk": "delta_k",
    "Δk": "delta_k",
    "δk": "delta_k",
    # Flow
    "gpm": "gpm",
    "us_gpm": "gpm",
    "gal/min": "gpm",
    "l/min": "l/min",
    "lpm": "l/min",
    "m3/hr": "m3/hr",
    "m3/h": "m3/hr",
    "m³/hr": "m3/hr",
    "m³/h": "m3/hr",
    "cmh": "m3/hr",
    "cfm": "cfm",
    "ft3/min": "cfm",
    # Mass
    "kg": "kg",
    "g": "g",
    "gram": "g",
    "grams": "g",
    "lb": "lb",
    "lbs": "lb",
    "lbm": "lb",
    "oz": "oz",
    "ozm": "oz",
    # Force
    "n": "n",
    "newton": "n",
    "newtons": "n",
    "kn": "kn",
    "lbf": "lbf",
    "kgf": "kgf",
    # Frequency / Speed
    "hz": "hz",
    "rpm": "rpm",
    "rad/s": "rad/s",
    "rps": "hz",
    "rev/s": "hz",
    # Volume
    "ml": "ml",
    "cc": "ml",
    "cm3": "ml",
    "l": "l",
    "liter": "l",
    "liters": "l",
    "litre": "l",
    "gal": "gal",
    "us_gal": "gal",
    "fl_oz": "fl_oz",
    "floz": "fl_oz",
    "fl.oz": "fl_oz",
    "in3": "in3",
    "ft3": "ft3",
    # Viscosity
    "cst": "cst",
    "mm2/s": "mm2/s",
    "mm²/s": "mm2/s",
    "st": "st",
    "m2/s": "m2/s",
    "cp": "cp",
    "mpa-s": "mpa-s",
    "mpa·s": "mpa-s",
    "pa-s": "pa-s",
    "pa·s": "pa-s",
}

_UNIT_DISPLAY: dict[str, str] = {
    "pa": "Pa",
    "kpa": "kPa",
    "mpa": "MPa",
    "bar": "bar",
    "mbar": "mbar",
    "psi": "psi",
    "in_wc": "in_wc",
    "mm_wc": "mm_wc",
    "in_hg": "in_hg",
    "atm": "atm",
    "w": "W",
    "kw": "kW",
    "hp": "HP",
    "btu/hr": "BTU/hr",
    "mm": "mm",
    "cm": "cm",
    "m": "m",
    "in": "in",
    "ft": "ft",
    "mil": "mil",
    "n-m": "N-m",
    "lb-ft": "lb-ft",
    "in-lb": "in-lb",
    "c": "C",
    "f": "F",
    "k": "K",
    "delta_c": "delta_C",
    "delta_f": "delta_F",
    "delta_k": "delta_K",
    "gpm": "GPM",
    "l/min": "L/min",
    "m3/hr": "m3/hr",
    "cfm": "CFM",
    "kg": "kg",
    "g": "g",
    "lb": "lb",
    "oz": "oz",
    "n": "N",
    "kn": "kN",
    "lbf": "lbf",
    "kgf": "kgf",
    "hz": "Hz",
    "rpm": "RPM",
    "rad/s": "rad/s",
    "ml": "mL",
    "l": "L",
    "gal": "gal",
    "fl_oz": "fl_oz",
    "in3": "in3",
    "ft3": "ft3",
    "cst": "cSt",
    "mm2/s": "mm2/s",
    "st": "St",
    "m2/s": "m2/s",
    "cp": "cP",
    "mpa-s": "mPa-s",
    "pa-s": "Pa-s",
}

_UNIT_TO_DIMENSION: dict[str, str] = {
    "c": "temperature",
    "f": "temperature",
    "k": "temperature",
}
for _dim, _table in _LINEAR_UNITS.items():
    for _u in _table:
        _UNIT_TO_DIMENSION[_u] = _dim


def _resolve_unit(raw: str) -> tuple[str, str] | None:
    key = "".join(str(raw or "").strip().lower().split())
    canonical = _UNIT_ALIASES.get(key)
    if canonical is None:
        return None
    dim = _UNIT_TO_DIMENSION.get(canonical)
    if dim is None:
        return None
    return canonical, dim


def unit_convert(
    *,
    value: Any,
    from_unit: str,
    to_unit: str,
    is_delta: bool = False,
    precision: int = 6,
) -> dict[str, Any]:
    """Convert engineering units with strict dimensional compatibility validation."""
    try:
        dec_val = _to_decimal(value, "value")
    except ValueError as exc:
        return _err("unit_convert", "invalid_input", str(exc))

    src_res = _resolve_unit(from_unit)
    dst_res = _resolve_unit(to_unit)
    if src_res is None:
        return _err("unit_convert", "unknown_unit", f"Unrecognized source unit: {from_unit!r}")
    if dst_res is None:
        return _err("unit_convert", "unknown_unit", f"Unrecognized target unit: {to_unit!r}")

    src_u, src_dim = src_res
    dst_u, dst_dim = dst_res

    # Support explicit delta-T mode on C/F/K inputs
    if is_delta and src_dim == "temperature" and dst_dim == "temperature":
        src_u = f"delta_{src_u}"
        dst_u = f"delta_{dst_u}"
        src_dim = "temperature_delta"
        dst_dim = "temperature_delta"

    if src_dim != dst_dim:
        hint = ""
        if {src_dim, dst_dim} == {"mass", "volume"}:
            hint = " Mass and volume require fluid density (use 'fl_oz' for fluid ounces or 'g'/'oz' for mass)."
        elif {src_dim, dst_dim} == {"mass", "force"}:
            hint = " Mass and force require gravity g = 9.80665 m/s^2 (use 'lbf'/'kgf' for force)."
        elif {src_dim, dst_dim} == {"temperature", "temperature_delta"}:
            hint = " Do not mix absolute temperatures with delta-T intervals; set is_delta=True or use delta_C/delta_F/delta_K."
        return _err(
            "unit_convert",
            "incompatible_dimensions",
            f"Incompatible dimensions: cannot convert {from_unit!r} ({src_dim}) to {to_unit!r} ({dst_dim}).{hint}",
            from_dimension=src_dim,
            to_dimension=dst_dim,
        )

    warnings: list[str] = []
    if src_dim == "temperature":
        # Convert to Kelvin first with absolute zero check
        if src_u == "c":
            kelvin = dec_val + Decimal("273.15")
        elif src_u == "f":
            kelvin = (dec_val - Decimal("32")) * Decimal("5") / Decimal("9") + Decimal("273.15")
        else:
            kelvin = dec_val
        if kelvin < Decimal("0"):
            return _err(
                "unit_convert",
                "physical_bounds_error",
                f"Temperature {value} {_UNIT_DISPLAY[src_u]} is below absolute zero (0 K).",
            )
        if dst_u == "c":
            out_dec = kelvin - Decimal("273.15")
        elif dst_u == "f":
            out_dec = (kelvin - Decimal("273.15")) * Decimal("9") / Decimal("5") + Decimal("32")
        else:
            out_dec = kelvin
        formula = f"Absolute temperature conversion ({_UNIT_DISPLAY[src_u]} -> K -> {_UNIT_DISPLAY[dst_u]})"
    else:
        src_factor = _LINEAR_UNITS[src_dim][src_u]
        dst_factor = _LINEAR_UNITS[dst_dim][dst_u]
        out_dec = (dec_val * src_factor) / dst_factor
        formula = f"{dec_val} {_UNIT_DISPLAY[src_u]} * ({src_factor} / {dst_factor}) = {_round_dec(out_dec, precision)} {_UNIT_DISPLAY[dst_u]}"
        if src_dim == "frequency_speed":
            warnings.append(
                "Rotational frequency conversion assumes 1 Hz = 1 rev/s = 60 RPM (for AC motor sync speed with poles, use 'motor_sync_speed_and_slip')."
            )

    return {
        "status": "ok",
        "operation": "unit_convert",
        "dimension": src_dim,
        "inputs": {
            "value": float(dec_val),
            "from_unit": _UNIT_DISPLAY[src_u],
            "to_unit": _UNIT_DISPLAY[dst_u],
            "is_delta": bool(is_delta or src_dim == "temperature_delta"),
        },
        "results": {
            "value": _round_dec(out_dec, precision),
            "exact_decimal": format(out_dec.normalize(), "f"),
            "unit": _UNIT_DISPLAY[dst_u],
        },
        "formulas": [formula],
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 1. Three-Phase Electrical Calculator
# ---------------------------------------------------------------------------
def three_phase_electrical(
    *,
    v_ll: Any = None,
    i_fla: Any = None,
    pf: Any = None,
    eff: Any = None,
    kw: Any = None,
    hp: Any = None,
    kva: Any = None,
) -> dict[str, Any]:
    """Solve unknowns among V_LL, I_FLA, PF, eff, kW, HP, and kVA for 3-phase AC systems."""
    try:
        v = _to_decimal(v_ll, "v_ll") if v_ll is not None else None
        i = _to_decimal(i_fla, "i_fla") if i_fla is not None else None
        p_f = _to_decimal(pf, "pf") if pf is not None else None
        eta = _to_decimal(eff, "eff") if eff is not None else None
        kw_val = _to_decimal(kw, "kw") if kw is not None else None
        hp_val = _to_decimal(hp, "hp") if hp is not None else None
        kva_val = _to_decimal(kva, "kva") if kva is not None else None
    except ValueError as exc:
        return _err("three_phase_electrical", "invalid_input", str(exc))

    # Bounds validation
    for nm, dv in (
        ("v_ll", v),
        ("i_fla", i),
        ("kw", kw_val),
        ("hp", hp_val),
        ("kva", kva_val),
    ):
        if dv is not None and dv <= 0:
            return _err(
                "three_phase_electrical",
                "bounds_error",
                f"'{nm}' must be > 0, got {dv}.",
            )
    if p_f is not None and not (Decimal("0") < p_f <= Decimal("1")):
        return _err(
            "three_phase_electrical",
            "bounds_error",
            f"'pf' must be in (0, 1], got {p_f}.",
        )
    if eta is not None and not (Decimal("0") < eta <= Decimal("1")):
        return _err(
            "three_phase_electrical",
            "bounds_error",
            f"'eff' must be a decimal in (0, 1] (e.g., 0.92 for 92%), got {eta}.",
        )

    # Reconcile kW and HP if both given
    if kw_val is not None and hp_val is not None:
        hp_in_kw = hp_val * _KW_PER_HP
        if abs(kw_val - hp_in_kw) / max(kw_val, hp_in_kw) > Decimal("0.02"):
            return _err(
                "three_phase_electrical",
                "inconsistent_inputs",
                f"Both kw={kw_val} and hp={hp_val} ({_round_dec(hp_in_kw, 3)} kW) were provided and disagree.",
            )
    elif hp_val is not None and kw_val is None:
        kw_val = hp_val * _KW_PER_HP
    elif kw_val is not None and hp_val is None:
        hp_val = kw_val / _KW_PER_HP

    # Default efficiency = 1.0 when computing electrical active power unless solving for eff
    solving_for_eff = (
        eta is None and v is not None and i is not None and p_f is not None and kw_val is not None
    )
    eff_used = eta if eta is not None else (None if solving_for_eff else Decimal("1"))

    formulas: list[str] = []
    warnings: list[str] = []

    # Solve kVA from V and I if known
    if kva_val is None and v is not None and i is not None:
        kva_val = (_SQRT3 * v * i) / Decimal("1000")
        formulas.append("kVA = (sqrt(3) * V_LL * I_FLA) / 1000")

    # Solve missing V or I from kVA
    if kva_val is not None and v is not None and i is None:
        i = (kva_val * Decimal("1000")) / (_SQRT3 * v)
        formulas.append("I_FLA = (kVA * 1000) / (sqrt(3) * V_LL)")
    elif kva_val is not None and i is not None and v is None:
        v = (kva_val * Decimal("1000")) / (_SQRT3 * i)
        formulas.append("V_LL = (kVA * 1000) / (sqrt(3) * I_FLA)")

    # Solve eff when V, I, PF, and shaft kW/HP are given
    if solving_for_eff and kva_val is not None and p_f is not None and kw_val is not None:
        kw_in = kva_val * p_f
        eff_used = kw_val / kw_in
        if eff_used > Decimal("1"):
            return _err(
                "three_phase_electrical",
                "physical_bounds_error",
                f"Solved efficiency {_round_dec(eff_used, 4)} exceeds 1.0 (output power > electrical input power).",
            )
        formulas.append("eff = kW_shaft / (kVA * PF)")

    # Solve kW_input / kW_shaft / PF / I_FLA / V_LL
    kw_input: Decimal | None = None
    if kw_val is not None and eff_used is not None:
        kw_input = kw_val / eff_used

    if kva_val is not None and p_f is not None and kw_input is None:
        kw_input = kva_val * p_f
        kw_val = kw_input * (eff_used if eff_used is not None else Decimal("1"))
        hp_val = kw_val / _KW_PER_HP
        formulas.append("kW_input = kVA * PF; kW_shaft = kW_input * eff")
    elif kva_val is not None and kw_input is not None and p_f is None:
        p_f = kw_input / kva_val
        if p_f > Decimal("1"):
            return _err(
                "three_phase_electrical",
                "physical_bounds_error",
                f"Solved power factor {_round_dec(p_f, 4)} exceeds 1.0 (active kW > apparent kVA).",
            )
        formulas.append("PF = kW_input / kVA")
    elif kw_input is not None and p_f is not None and kva_val is None:
        kva_val = kw_input / p_f
        formulas.append("kVA = kW_input / PF")
        if v is not None and i is None:
            i = (kva_val * Decimal("1000")) / (_SQRT3 * v)
            formulas.append("I_FLA = (kW_shaft * 1000) / (sqrt(3) * V_LL * PF * eff)")
        elif i is not None and v is None:
            v = (kva_val * Decimal("1000")) / (_SQRT3 * i)
            formulas.append("V_LL = (kW_shaft * 1000) / (sqrt(3) * I_FLA * PF * eff)")

    if v is None or i is None or kva_val is None:
        return _err(
            "three_phase_electrical",
            "underdetermined",
            "Insufficient parameters to solve 3-phase circuit; provide e.g. (v_ll, hp/kw, pf, eff) or (v_ll, i_fla, pf).",
        )

    if p_f is not None and p_f < Decimal("0.70"):
        warnings.append(
            f"Low power factor ({_round_dec(p_f, 3)}); check motor loading or capacitor correction."
        )
    if eff_used is not None and eff_used < Decimal("0.60"):
        warnings.append(
            f"Unusually low efficiency ({_round_dec(eff_used, 3)}); verify nameplate data."
        )
    if v < Decimal("100") or v > Decimal("15000"):
        warnings.append(
            f"Line-to-line voltage ({_round_dec(v, 2)} V) is outside common 100V-15kV industrial range."
        )

    kvar_val: float | None = None
    if p_f is not None and kva_val is not None:
        sin_phi = math.sqrt(max(0.0, 1.0 - float(p_f) ** 2))
        kvar_val = round(float(kva_val) * sin_phi, 4)

    return {
        "status": "ok",
        "operation": "three_phase_electrical",
        "results": {
            "v_ll": _round_dec(v, 3),
            "i_fla": _round_dec(i, 4),
            "pf": _round_dec(p_f, 4) if p_f is not None else None,
            "eff": _round_dec(eff_used, 4) if eff_used is not None else None,
            "kva": _round_dec(kva_val, 4),
            "kvar": kvar_val,
            "kw_input": _round_dec(kw_input, 4) if kw_input is not None else None,
            "kw": _round_dec(kw_val, 4) if kw_val is not None else None,
            "hp": _round_dec(hp_val, 4) if hp_val is not None else None,
        },
        "formulas": formulas,
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 2. Ohm's Law & DC / Single-Phase AC Power
# ---------------------------------------------------------------------------
def ohms_law_and_power(
    *,
    v: Any = None,
    i: Any = None,
    r: Any = None,
    p: Any = None,
    pf: Any = 1.0,
) -> dict[str, Any]:
    """Solve V, I, R, and P for DC or single-phase AC given any 2 knowns."""
    try:
        dv = _to_decimal(v, "v") if v is not None else None
        di = _to_decimal(i, "i") if i is not None else None
        dr = _to_decimal(r, "r") if r is not None else None
        dp = _to_decimal(p, "p") if p is not None else None
        dpf = _to_decimal(pf, "pf")
    except ValueError as exc:
        return _err("ohms_law_and_power", "invalid_input", str(exc))

    if not (Decimal("0") < dpf <= Decimal("1")):
        return _err("ohms_law_and_power", "bounds_error", f"'pf' must be in (0, 1], got {dpf}.")
    for nm, val in (("v", dv), ("i", di), ("r", dr), ("p", dp)):
        if val is not None and val <= 0:
            return _err("ohms_law_and_power", "bounds_error", f"'{nm}' must be > 0, got {val}.")

    known_count = sum(x is not None for x in (dv, di, dr, dp))
    if known_count < 2:
        return _err(
            "ohms_law_and_power",
            "underdetermined",
            "Provide at least 2 of (v, i, r, p) to solve Ohm's law and power.",
        )

    formulas: list[str] = []
    if dv is not None and di is not None:
        r_calc = dv / di
        p_calc = dv * di * dpf
        formulas.extend(["R = V / I", "P = V * I * PF"])
        if dr is not None and abs(dr - r_calc) / r_calc > Decimal("0.01"):
            return _err(
                "ohms_law_and_power",
                "inconsistent_inputs",
                "Provided V, I, R are inconsistent.",
            )
        if dp is not None and abs(dp - p_calc) / p_calc > Decimal("0.01"):
            return _err(
                "ohms_law_and_power",
                "inconsistent_inputs",
                "Provided V, I, P are inconsistent.",
            )
        dr, dp = r_calc, p_calc
    elif dv is not None and dr is not None:
        di = dv / dr
        dp = (dv * dv / dr) * dpf
        formulas.extend(["I = V / R", "P = (V^2 / R) * PF"])
    elif di is not None and dr is not None:
        dv = di * dr
        dp = (di * di * dr) * dpf
        formulas.extend(["V = I * R", "P = (I^2 * R) * PF"])
    elif dv is not None and dp is not None:
        di = dp / (dv * dpf)
        dr = dv / di
        formulas.extend(["I = P / (V * PF)", "R = V / I"])
    elif di is not None and dp is not None:
        dv = dp / (di * dpf)
        dr = dv / di
        formulas.extend(["V = P / (I * PF)", "R = V / I"])
    elif dr is not None and dp is not None:
        # P = I^2 * R * PF => I = sqrt(P / (R * PF))
        di = Decimal(str(math.sqrt(float(dp / (dr * dpf)))))
        dv = di * dr
        formulas.extend(["I = sqrt(P / (R * PF))", "V = I * R"])

    assert dv is not None and di is not None and dr is not None and dp is not None
    return {
        "status": "ok",
        "operation": "ohms_law_and_power",
        "results": {
            "v": _round_dec(dv, 4),
            "i": _round_dec(di, 4),
            "r": _round_dec(dr, 4),
            "p_watts": _round_dec(dp, 4),
            "apparent_va": _round_dec(dv * di, 4),
            "pf": _round_dec(dpf, 4),
        },
        "formulas": formulas,
        "warnings": [],
    }


# ---------------------------------------------------------------------------
# 3. Analog Signal Scaling (4-20 mA / 0-10 V with NAMUR NE43 Fault Detection)
# ---------------------------------------------------------------------------
def analog_signal_scaling(
    *,
    signal_type: str = "4-20mA",
    eng_min: Any,
    eng_max: Any,
    eng_unit: str = "",
    signal_value: Any = None,
    engineering_value: Any = None,
) -> dict[str, Any]:
    """Scale 4-20 mA or 0-10 V analog signals <-> engineering units with loop-fault flags."""
    sig_norm = "".join(str(signal_type or "").lower().split())
    if sig_norm in {"4-20ma", "4_20ma", "4to20ma"}:
        sig_min, sig_max, sig_unit = Decimal("4"), Decimal("20"), "mA"
        canonical_type = "4-20mA"
    elif sig_norm in {"0-10v", "0_10v", "0to10v"}:
        sig_min, sig_max, sig_unit = Decimal("0"), Decimal("10"), "V"
        canonical_type = "0-10V"
    else:
        return _err(
            "analog_signal_scaling",
            "invalid_signal_type",
            f"Unsupported signal_type {signal_type!r}; expected '4-20mA' or '0-10V'.",
        )

    try:
        e_min = _to_decimal(eng_min, "eng_min")
        e_max = _to_decimal(eng_max, "eng_max")
        s_val = _to_decimal(signal_value, "signal_value") if signal_value is not None else None
        e_val = (
            _to_decimal(engineering_value, "engineering_value")
            if engineering_value is not None
            else None
        )
    except ValueError as exc:
        return _err("analog_signal_scaling", "invalid_input", str(exc))

    if e_max == e_min:
        return _err(
            "analog_signal_scaling",
            "invalid_span",
            "'eng_max' and 'eng_min' cannot be equal.",
        )
    if (s_val is None) == (e_val is None):
        return _err(
            "analog_signal_scaling",
            "invalid_input",
            "Provide exactly one of 'signal_value' or 'engineering_value'.",
        )

    sig_span = sig_max - sig_min
    eng_span = e_max - e_min
    if s_val is not None:
        frac = (s_val - sig_min) / sig_span
        e_val = e_min + frac * eng_span
        formula = f"EU = {e_min} + (({s_val} - {sig_min}) / {sig_span}) * ({e_max} - {e_min})"
    else:
        assert e_val is not None
        frac = (e_val - e_min) / eng_span
        s_val = sig_min + frac * sig_span
        formula = f"Signal = {sig_min} + (({e_val} - {e_min}) / ({e_max} - {e_min})) * {sig_span}"

    pct_span = frac * Decimal("100")
    fault_status = "normal"
    warnings: list[str] = []

    if canonical_type == "4-20mA":
        if s_val < Decimal("0.5"):
            fault_status = "open_circuit_or_unpowered"
            warnings.append(
                f"CRITICAL LOOP FAULT: {s_val} mA (< 0.5 mA) indicates broken wire, open loop, or unpowered transmitter."
            )
        elif s_val < Decimal("3.8"):
            fault_status = "under_range_broken_wire"
            warnings.append(
                f"NAMUR NE43 UNDER-RANGE FAULT: {s_val} mA (< 3.8 mA) indicates broken wire or transmitter fail-low alarm."
            )
        elif s_val < Decimal("4.0"):
            fault_status = "under_range_warning"
            warnings.append(
                f"Signal {s_val} mA is slightly below 4.0 mA zero-scale; check zero trim."
            )
        elif s_val > Decimal("20.5"):
            fault_status = "over_range_fault"
            warnings.append(
                f"NAMUR NE43 OVER-RANGE FAULT: {s_val} mA (> 20.5 mA) indicates saturated sensor, short, or fail-high alarm."
            )
        elif s_val > Decimal("20.0"):
            fault_status = "over_range_warning"
            warnings.append(
                f"Signal {s_val} mA is slightly above 20.0 mA full-scale; check span/overrange."
            )
    else:
        if s_val < Decimal("-0.1"):
            fault_status = "under_range_fault"
            warnings.append(
                f"UNDER-RANGE FAULT: {s_val} V (< -0.1 V) on 0-10V input; check polarity/wiring."
            )
        elif s_val > Decimal("10.5"):
            fault_status = "over_range_fault"
            warnings.append(f"OVER-RANGE FAULT: {s_val} V (> 10.5 V) exceeds 0-10V input range.")

    return {
        "status": "ok",
        "operation": "analog_signal_scaling",
        "results": {
            "signal_type": canonical_type,
            "signal_value": _round_dec(s_val, 4),
            "signal_unit": sig_unit,
            "engineering_value": _round_dec(e_val, 4),
            "engineering_unit": eng_unit,
            "percent_of_span": _round_dec(pct_span, 3),
            "fault_status": fault_status,
            "is_loop_fault": fault_status
            in {
                "open_circuit_or_unpowered",
                "under_range_broken_wire",
                "over_range_fault",
                "under_range_fault",
            },
        },
        "formulas": [formula],
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 4. Motor Synchronous Speed, Slip, and Shaft Torque
# ---------------------------------------------------------------------------
def motor_sync_speed_and_slip(
    *,
    frequency_hz: Any,
    poles: Any,
    rotor_rpm: Any = None,
    slip_pct: Any = None,
    hp: Any = None,
    kw: Any = None,
) -> dict[str, Any]:
    """Compute N_sync = 120*f/poles, slip %, rotor RPM, and shaft torque (lb-ft & N-m)."""
    try:
        freq = _to_decimal(frequency_hz, "frequency_hz")
        poles_dec = _to_decimal(poles, "poles")
        rpm_in = _to_decimal(rotor_rpm, "rotor_rpm") if rotor_rpm is not None else None
        slip_in = _to_decimal(slip_pct, "slip_pct") if slip_pct is not None else None
        hp_val = _to_decimal(hp, "hp") if hp is not None else None
        kw_val = _to_decimal(kw, "kw") if kw is not None else None
    except ValueError as exc:
        return _err("motor_sync_speed_and_slip", "invalid_input", str(exc))

    if freq <= 0:
        return _err("motor_sync_speed_and_slip", "bounds_error", "'frequency_hz' must be > 0.")
    if poles_dec != int(poles_dec) or int(poles_dec) < 2 or int(poles_dec) % 2 != 0:
        return _err(
            "motor_sync_speed_and_slip",
            "bounds_error",
            f"'poles' must be a positive even integer (e.g., 2, 4, 6, 8), got {poles!r}.",
        )
    if rpm_in is not None and slip_in is not None:
        return _err(
            "motor_sync_speed_and_slip",
            "invalid_input",
            "Provide either 'rotor_rpm' OR 'slip_pct', not both.",
        )

    n_sync = (Decimal("120") * freq) / poles_dec
    formulas = ["N_sync = (120 * f) / poles"]
    warnings: list[str] = []

    if rpm_in is not None:
        if rpm_in <= 0:
            return _err("motor_sync_speed_and_slip", "bounds_error", "'rotor_rpm' must be > 0.")
        calc_rpm = rpm_in
        calc_slip_pct = ((n_sync - calc_rpm) / n_sync) * Decimal("100")
        formulas.append("slip_% = ((N_sync - rotor_RPM) / N_sync) * 100")
    elif slip_in is not None:
        if slip_in >= Decimal("100"):
            return _err(
                "motor_sync_speed_and_slip",
                "bounds_error",
                "'slip_pct' must be < 100%.",
            )
        calc_slip_pct = slip_in
        calc_rpm = n_sync * (Decimal("1") - calc_slip_pct / Decimal("100"))
        formulas.append("rotor_RPM = N_sync * (1 - slip_% / 100)")
    else:
        calc_rpm = None
        calc_slip_pct = None

    slip_hz = (freq * calc_slip_pct / Decimal("100")) if calc_slip_pct is not None else None
    if calc_slip_pct is not None:
        if calc_slip_pct < 0:
            warnings.append(
                "Negative slip detected: rotor speed exceeds synchronous speed (regenerative / overhauling load)."
            )
        elif calc_slip_pct > Decimal("10"):
            warnings.append(
                f"High slip ({_round_dec(calc_slip_pct, 2)}% > 10%): check for mechanical overload, low voltage, or NEMA Design D rotor."
            )

    if hp_val is not None and kw_val is None:
        if hp_val <= 0:
            return _err("motor_sync_speed_and_slip", "bounds_error", "'hp' must be > 0.")
        kw_val = hp_val * _KW_PER_HP
    elif kw_val is not None and hp_val is None:
        if kw_val <= 0:
            return _err("motor_sync_speed_and_slip", "bounds_error", "'kw' must be > 0.")
        hp_val = kw_val / _KW_PER_HP

    torque_lb_ft: float | None = None
    torque_nm: float | None = None
    torque_speed_basis = ""
    if hp_val is not None and kw_val is not None:
        speed_for_t = calc_rpm if calc_rpm is not None else n_sync
        torque_speed_basis = "rotor_rpm" if calc_rpm is not None else "n_sync_rpm"
        torque_lb_ft = _round_dec((_TORQUE_CONST_LBFT * hp_val) / speed_for_t, 4)
        torque_nm = _round_dec((_TORQUE_CONST_NM * kw_val) / speed_for_t, 4)
        formulas.extend(
            [
                "Torque_lb_ft = (5252.113 * HP) / RPM",
                "Torque_N_m = (9549.297 * kW) / RPM",
            ]
        )

    return {
        "status": "ok",
        "operation": "motor_sync_speed_and_slip",
        "results": {
            "n_sync_rpm": _round_dec(n_sync, 3),
            "rotor_rpm": _round_dec(calc_rpm, 3) if calc_rpm is not None else None,
            "slip_pct": _round_dec(calc_slip_pct, 4) if calc_slip_pct is not None else None,
            "slip_hz": _round_dec(slip_hz, 4) if slip_hz is not None else None,
            "torque_lb_ft": torque_lb_ft,
            "torque_nm": torque_nm,
            "torque_speed_basis": torque_speed_basis,
        },
        "formulas": formulas,
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 5. Centrifugal Pump / Fan Affinity Laws
# ---------------------------------------------------------------------------
def pump_affinity_laws(
    *,
    n1: Any,
    n2: Any,
    q1: Any = None,
    h1: Any = None,
    p1: Any = None,
) -> dict[str, Any]:
    """Apply centrifugal affinity laws: Q2=Q1*(N2/N1), H2=H1*(N2/N1)^2, P2=P1*(N2/N1)^3."""
    try:
        dn1 = _to_decimal(n1, "n1")
        dn2 = _to_decimal(n2, "n2")
        dq1 = _to_decimal(q1, "q1") if q1 is not None else None
        dh1 = _to_decimal(h1, "h1") if h1 is not None else None
        dp1 = _to_decimal(p1, "p1") if p1 is not None else None
    except ValueError as exc:
        return _err("pump_affinity_laws", "invalid_input", str(exc))

    if dn1 <= 0 or dn2 <= 0:
        return _err("pump_affinity_laws", "bounds_error", "'n1' and 'n2' must both be > 0.")
    if dq1 is None and dh1 is None and dp1 is None:
        return _err(
            "pump_affinity_laws",
            "underdetermined",
            "Provide at least one baseline quantity: 'q1' (flow), 'h1' (head), or 'p1' (power).",
        )
    for nm, val in (("q1", dq1), ("h1", dh1), ("p1", dp1)):
        if val is not None and val < 0:
            return _err("pump_affinity_laws", "bounds_error", f"'{nm}' must be >= 0.")

    ratio = dn2 / dn1
    ratio_sq = ratio * ratio
    ratio_cu = ratio_sq * ratio

    warnings: list[str] = []
    if ratio < Decimal("0.5"):
        warnings.append(
            "Speed ratio < 0.50: check static head overcome requirements, minimum continuous stable flow (MCSF), and motor cooling."
        )
    elif ratio > Decimal("1.2"):
        warnings.append(
            "Speed ratio > 1.20: power scales with speed cubed (cubic overload risk); verify motor FLA, impeller max RPM, and NPSHa."
        )

    return {
        "status": "ok",
        "operation": "pump_affinity_laws",
        "results": {
            "speed_ratio": _round_dec(ratio, 6),
            "q2": _round_dec(dq1 * ratio, 4) if dq1 is not None else None,
            "h2": _round_dec(dh1 * ratio_sq, 4) if dh1 is not None else None,
            "p2": _round_dec(dp1 * ratio_cu, 4) if dp1 is not None else None,
            "flow_change_pct": _round_dec((ratio - Decimal("1")) * Decimal("100"), 2),
            "head_change_pct": _round_dec((ratio_sq - Decimal("1")) * Decimal("100"), 2),
            "power_change_pct": _round_dec((ratio_cu - Decimal("1")) * Decimal("100"), 2),
        },
        "formulas": [
            "Q2 = Q1 * (N2 / N1)",
            "H2 = H1 * (N2 / N1)^2",
            "P2 = P1 * (N2 / N1)^3",
        ],
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 6. Rolling-Element Bearing Defect Frequencies (BPFO, BPFI, BSF, FTF)
# ---------------------------------------------------------------------------
def bearing_defect_frequencies(
    *,
    rpm: Any,
    n_balls: Any,
    ball_dia: Any,
    pitch_dia: Any,
    contact_angle_deg: Any = 0.0,
) -> dict[str, Any]:
    """Compute exact BPFO, BPFI, BSF, and FTF in Hz and shaft orders."""
    try:
        d_rpm = _to_decimal(rpm, "rpm")
        d_nb = _to_decimal(n_balls, "n_balls")
        d_bd = _to_decimal(ball_dia, "ball_dia")
        d_pd = _to_decimal(pitch_dia, "pitch_dia")
        d_ang = _to_decimal(contact_angle_deg, "contact_angle_deg")
    except ValueError as exc:
        return _err("bearing_defect_frequencies", "invalid_input", str(exc))

    if d_rpm <= 0:
        return _err("bearing_defect_frequencies", "bounds_error", "'rpm' must be > 0.")
    if d_nb != int(d_nb) or int(d_nb) < 3:
        return _err(
            "bearing_defect_frequencies",
            "bounds_error",
            "'n_balls' must be an integer >= 3.",
        )
    if d_bd <= 0 or d_pd <= 0 or d_bd >= d_pd:
        return _err(
            "bearing_defect_frequencies",
            "bounds_error",
            "Geometry violation: require 0 < ball_dia < pitch_dia.",
        )
    if not (Decimal("0") <= d_ang < Decimal("90")):
        return _err(
            "bearing_defect_frequencies",
            "bounds_error",
            "'contact_angle_deg' must be in [0, 90).",
        )

    f_shaft = d_rpm / Decimal("60")
    cos_theta = Decimal(str(math.cos(math.radians(float(d_ang)))))
    ratio = (d_bd / d_pd) * cos_theta
    one = Decimal("1")
    two = Decimal("2")

    ftf_ord = Decimal("0.5") * (one - ratio)
    bpfo_ord = (d_nb / two) * (one - ratio)
    bpfi_ord = (d_nb / two) * (one + ratio)
    bsf_ord = (d_pd / (two * d_bd)) * (one - ratio * ratio)

    return {
        "status": "ok",
        "operation": "bearing_defect_frequencies",
        "results": {
            "shaft_freq_hz": _round_dec(f_shaft, 4),
            "bpfo_hz": _round_dec(f_shaft * bpfo_ord, 4),
            "bpfi_hz": _round_dec(f_shaft * bpfi_ord, 4),
            "bsf_hz": _round_dec(f_shaft * bsf_ord, 4),
            "two_x_bsf_hz": _round_dec(f_shaft * bsf_ord * two, 4),
            "ftf_hz": _round_dec(f_shaft * ftf_ord, 4),
            "bpfo_order": _round_dec(bpfo_ord, 4),
            "bpfi_order": _round_dec(bpfi_ord, 4),
            "bsf_order": _round_dec(bsf_ord, 4),
            "ftf_order": _round_dec(ftf_ord, 4),
        },
        "formulas": [
            "f_shaft = RPM / 60",
            "BPFO = (N_balls / 2) * f_shaft * (1 - (Bd / Pd) * cos(theta))",
            "BPFI = (N_balls / 2) * f_shaft * (1 + (Bd / Pd) * cos(theta))",
            "BSF = (Pd / (2 * Bd)) * f_shaft * (1 - ((Bd / Pd) * cos(theta))^2)",
            "FTF = 0.5 * f_shaft * (1 - (Bd / Pd) * cos(theta))",
        ],
        "warnings": [],
    }


# ---------------------------------------------------------------------------
# 7. NEC Cable Voltage Drop Calculator (1-Phase & 3-Phase)
# ---------------------------------------------------------------------------
# NEC Chapter 9 Table 9 (75 °C, PVC conduit): (R_copper, R_aluminum, X_pvc) in Ohm / 1000 ft
_NEC_CONDUCTOR_ORDER: tuple[str, ...] = (
    "18",
    "16",
    "14",
    "12",
    "10",
    "8",
    "6",
    "4",
    "3",
    "2",
    "1",
    "1/0",
    "2/0",
    "3/0",
    "4/0",
    "250",
    "300",
    "350",
    "400",
    "500",
)

_NEC_TABLE9_OHM_PER_KFT: dict[str, tuple[Decimal, Decimal | None, Decimal]] = {
    "18": (Decimal("7.77"), None, Decimal("0.060")),
    "16": (Decimal("4.89"), None, Decimal("0.058")),
    "14": (Decimal("3.1"), None, Decimal("0.058")),
    "12": (Decimal("2.0"), Decimal("3.2"), Decimal("0.054")),
    "10": (Decimal("1.2"), Decimal("2.0"), Decimal("0.050")),
    "8": (Decimal("0.78"), Decimal("1.3"), Decimal("0.052")),
    "6": (Decimal("0.49"), Decimal("0.81"), Decimal("0.051")),
    "4": (Decimal("0.31"), Decimal("0.51"), Decimal("0.048")),
    "3": (Decimal("0.25"), Decimal("0.40"), Decimal("0.047")),
    "2": (Decimal("0.19"), Decimal("0.32"), Decimal("0.045")),
    "1": (Decimal("0.15"), Decimal("0.25"), Decimal("0.046")),
    "1/0": (Decimal("0.12"), Decimal("0.20"), Decimal("0.044")),
    "2/0": (Decimal("0.10"), Decimal("0.16"), Decimal("0.043")),
    "3/0": (Decimal("0.077"), Decimal("0.13"), Decimal("0.042")),
    "4/0": (Decimal("0.062"), Decimal("0.10"), Decimal("0.041")),
    "250": (Decimal("0.052"), Decimal("0.085"), Decimal("0.041")),
    "300": (Decimal("0.044"), Decimal("0.071"), Decimal("0.041")),
    "350": (Decimal("0.038"), Decimal("0.061"), Decimal("0.040")),
    "400": (Decimal("0.033"), Decimal("0.054"), Decimal("0.040")),
    "500": (Decimal("0.027"), Decimal("0.043"), Decimal("0.039")),
}


def _norm_awg(raw: str) -> str:
    s = str(raw or "").strip().upper()
    s = s.replace("AWG", "").replace("KCMIL", "").replace("MCM", "").strip()
    return s


def _compute_z_eff(r_kft: Decimal, x_kft: Decimal, pf: Decimal) -> Decimal:
    sin_phi = Decimal(str(math.sqrt(max(0.0, 1.0 - float(pf) ** 2))))
    return r_kft * pf + x_kft * sin_phi


def cable_voltage_drop(
    *,
    phase: int,
    voltage_v: Any,
    current_a: Any,
    one_way_length_ft: Any = None,
    one_way_length_m: Any = None,
    conductor_awg: str = "",
    material: str = "copper",
    power_factor: Any = 0.85,
    resistance_ohm_per_kft: Any = None,
    reactance_ohm_per_kft: Any = None,
) -> dict[str, Any]:
    """Compute 1-phase or 3-phase cable voltage drop and NEC 3% branch / 5% total compliance."""
    if phase not in (1, 3):
        return _err(
            "cable_voltage_drop",
            "bounds_error",
            f"'phase' must be 1 or 3, got {phase!r}.",
        )
    mat = str(material or "copper").strip().lower()
    if mat in {"cu", "copper"}:
        mat = "copper"
    elif mat in {"al", "aluminum", "aluminium"}:
        mat = "aluminum"
    else:
        return _err(
            "cable_voltage_drop",
            "invalid_input",
            f"Unsupported material {material!r}; use 'copper' or 'aluminum'.",
        )

    try:
        v_nom = _to_decimal(voltage_v, "voltage_v")
        i_amp = _to_decimal(current_a, "current_a")
        pf_dec = _to_decimal(power_factor, "power_factor")
        if one_way_length_ft is not None:
            l_ft = _to_decimal(one_way_length_ft, "one_way_length_ft")
        elif one_way_length_m is not None:
            l_ft = _to_decimal(one_way_length_m, "one_way_length_m") / Decimal("0.3048")
        else:
            return _err(
                "cable_voltage_drop",
                "missing_input",
                "Provide 'one_way_length_ft' or 'one_way_length_m'.",
            )
    except ValueError as exc:
        return _err("cable_voltage_drop", "invalid_input", str(exc))

    if v_nom <= 0 or i_amp <= 0 or l_ft <= 0:
        return _err(
            "cable_voltage_drop",
            "bounds_error",
            "voltage_v, current_a, and length must all be > 0.",
        )
    if not (Decimal("0") < pf_dec <= Decimal("1")):
        return _err("cable_voltage_drop", "bounds_error", "'power_factor' must be in (0, 1].")

    awg_key = _norm_awg(conductor_awg)
    if resistance_ohm_per_kft is not None:
        try:
            r_kft = _to_decimal(resistance_ohm_per_kft, "resistance_ohm_per_kft")
            x_kft = (
                _to_decimal(reactance_ohm_per_kft, "reactance_ohm_per_kft")
                if reactance_ohm_per_kft is not None
                else Decimal("0")
            )
        except ValueError as exc:
            return _err("cable_voltage_drop", "invalid_input", str(exc))
    else:
        if awg_key not in _NEC_TABLE9_OHM_PER_KFT:
            return _err(
                "cable_voltage_drop",
                "unknown_conductor",
                f"Unknown conductor_awg {conductor_awg!r}; supported: {', '.join(_NEC_CONDUCTOR_ORDER)}.",
            )
        r_cu, r_al, x_pvc = _NEC_TABLE9_OHM_PER_KFT[awg_key]
        if mat == "aluminum":
            if r_al is None:
                return _err(
                    "cable_voltage_drop",
                    "unsupported_conductor",
                    f"Aluminum is not listed in NEC Table 9 for {awg_key} AWG (minimum aluminum size is 12 AWG).",
                )
            r_kft = r_al
        else:
            r_kft = r_cu
        x_kft = x_pvc

    phase_mult = Decimal("2") if phase == 1 else _SQRT3
    z_eff = _compute_z_eff(r_kft, x_kft, pf_dec)
    v_drop = phase_mult * i_amp * (l_ft / Decimal("1000")) * z_eff
    v_drop_pct = (v_drop / v_nom) * Decimal("100")
    v_load = v_nom - v_drop

    exceeds_3 = v_drop_pct > Decimal("3")
    exceeds_5 = v_drop_pct > Decimal("5")
    warnings: list[str] = []
    if exceeds_5:
        nec_status = "violation_exceeds_5pct_total"
        warnings.append(
            f"NEC EXCEEDED (>5% total): {_round_dec(v_drop_pct, 2)}% voltage drop exceeds NEC 210.19/215.2 5% feeder+branch guideline."
        )
    elif exceeds_3:
        nec_status = "warning_exceeds_3pct_branch"
        warnings.append(
            f"NEC EXCEEDED (>3% branch): {_round_dec(v_drop_pct, 2)}% voltage drop exceeds NEC 210.19 3% branch-circuit guideline."
        )
    else:
        nec_status = "ok"

    # Find smallest standard NEC conductor meeting <= 3% branch drop
    recommended_awg: str | None = None
    for cand in _NEC_CONDUCTOR_ORDER:
        r_cu, r_al, x_pvc = _NEC_TABLE9_OHM_PER_KFT[cand]
        cand_r = r_cu if mat == "copper" else r_al
        if cand_r is None:
            continue
        cand_z = _compute_z_eff(cand_r, x_pvc, pf_dec)
        cand_pct = (phase_mult * i_amp * (l_ft / Decimal("1000")) * cand_z / v_nom) * Decimal("100")
        if cand_pct <= Decimal("3"):
            recommended_awg = cand
            break

    return {
        "status": "ok",
        "operation": "cable_voltage_drop",
        "results": {
            "phase": phase,
            "material": mat,
            "conductor_awg": awg_key or "custom",
            "one_way_length_ft": _round_dec(l_ft, 3),
            "z_eff_ohm_per_kft": _round_dec(z_eff, 5),
            "voltage_drop_v": _round_dec(v_drop, 4),
            "voltage_drop_pct": _round_dec(v_drop_pct, 3),
            "load_voltage_v": _round_dec(v_load, 3),
            "exceeds_nec_branch_3pct": exceeds_3,
            "exceeds_nec_total_5pct": exceeds_5,
            "nec_status": nec_status,
            "recommended_min_awg_for_3pct": recommended_awg,
        },
        "formulas": [
            "Z_eff = R * PF + X * sin(arccos(PF))",
            "V_drop = (2 if 1-phase else sqrt(3)) * I * (L_ft / 1000) * Z_eff",
            "V_drop_% = (V_drop / V_nominal) * 100",
        ],
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# Unified Dispatcher + MCP / OpenAI Tool Schema
# ---------------------------------------------------------------------------
SUPPORTED_OPERATIONS: tuple[str, ...] = (
    "unit_convert",
    "three_phase_electrical",
    "ohms_law_and_power",
    "analog_signal_scaling",
    "motor_sync_speed_and_slip",
    "pump_affinity_laws",
    "bearing_defect_frequencies",
    "cable_voltage_drop",
)

_DISPATCH_MAP: dict[str, Any] = {
    "unit_convert": unit_convert,
    "three_phase_electrical": three_phase_electrical,
    "ohms_law_and_power": ohms_law_and_power,
    "analog_signal_scaling": analog_signal_scaling,
    "motor_sync_speed_and_slip": motor_sync_speed_and_slip,
    "pump_affinity_laws": pump_affinity_laws,
    "bearing_defect_frequencies": bearing_defect_frequencies,
    "cable_voltage_drop": cable_voltage_drop,
}


def calculate_industrial_engineering(
    operation: str,
    params: dict[str, Any] | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    """Deterministic dispatcher for MCP and OpenAI function-calling tool invocation."""
    op = str(operation or "").strip().lower()
    fn = _DISPATCH_MAP.get(op)
    if fn is None:
        return _err(
            op or "unknown",
            "unknown_operation",
            f"Unsupported operation {operation!r}; choose one of {list(SUPPORTED_OPERATIONS)}.",
        )
    merged: dict[str, Any] = {}
    if isinstance(params, dict):
        merged.update(params)
    merged.update(kwargs)
    # Normalize common uppercase engineering aliases (e.g. V_LL -> v_ll, I_FLA -> i_fla, N1 -> n1)
    normalized: dict[str, Any] = {str(k).strip().lower(): v for k, v in merged.items()}
    try:
        return fn(**normalized)
    except TypeError as exc:
        return _err(op, "invalid_arguments", f"Invalid parameters for '{op}': {exc}")


CALCULATOR_MCP_TOOL_SCHEMA: dict[str, Any] = {
    "name": "calculate_industrial_engineering",
    "description": (
        "Deterministic industrial engineering calculator and dimensionally-validated unit "
        "converter. Use for ALL unit conversions (pressure, power, length, torque, temperature/"
        "delta-T, flow, mass, force, speed, volume, viscosity) and engineering formulas "
        "(3-phase electrical, Ohm's law, 4-20 mA/0-10 V scaling with NAMUR NE43 faults, motor "
        "synchronous speed/slip/torque, pump affinity laws, bearing defect frequencies BPFO/BPFI/"
        "BSF/FTF, and NEC cable voltage drop). NEVER do mental arithmetic when this tool applies."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "operation": {
                "type": "string",
                "enum": list(SUPPORTED_OPERATIONS),
                "description": "Engineering calculation or unit conversion operation to run.",
            },
            "params": {
                "type": "object",
                "description": (
                    "Operation-specific parameters. Examples: "
                    "unit_convert={value, from_unit, to_unit, is_delta?}; "
                    "three_phase_electrical={v_ll?, i_fla?, pf?, eff?, kw?, hp?, kva?}; "
                    "ohms_law_and_power={v?, i?, r?, p?, pf?}; "
                    "analog_signal_scaling={signal_type, eng_min, eng_max, eng_unit?, signal_value?|engineering_value?}; "
                    "motor_sync_speed_and_slip={frequency_hz, poles, rotor_rpm?|slip_pct?, hp?|kw?}; "
                    "pump_affinity_laws={n1, n2, q1?, h1?, p1?}; "
                    "bearing_defect_frequencies={rpm, n_balls, ball_dia, pitch_dia, contact_angle_deg?}; "
                    "cable_voltage_drop={phase, voltage_v, current_a, one_way_length_ft|one_way_length_m, conductor_awg, material?, power_factor?}."
                ),
            },
        },
        "required": ["operation", "params"],
    },
}


def get_openai_tool_schema() -> dict[str, Any]:
    """Return OpenAI Chat Completions function-calling tool schema."""
    return {
        "type": "function",
        "function": {
            "name": CALCULATOR_MCP_TOOL_SCHEMA["name"],
            "description": CALCULATOR_MCP_TOOL_SCHEMA["description"],
            "parameters": CALCULATOR_MCP_TOOL_SCHEMA["inputSchema"],
        },
    }
