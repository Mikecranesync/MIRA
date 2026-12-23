"""Comprehensive unit tests for the standalone ``mira-solvers`` package."""

from __future__ import annotations

import math
import time

import pytest
from mira_solvers import (
    analog_4_20ma,
    convert_industrial_units,
    ohms_law,
    run_all_solvers,
    run_solvers,
    solve_4_20ma,
    solve_ohms_law,
    solve_three_phase_fla,
    solve_unit_conversions,
    solve_units_and_thresholds,
    solve_vfd_slip,
    solve_vfd_speed_slip,
    solve_winding_impedance,
    three_phase_fla,
    vfd_slip,
    winding_impedance_check,
)

# ---------------------------------------------------------------------------
# 1. Ohm's Law & DC/Resistive Power
# ---------------------------------------------------------------------------


def test_ohms_law_all_six_pairs() -> None:
    # (V, I) -> R=12, P=48
    r_vi = ohms_law(voltage_v=24.0, current_a=2.0)
    assert r_vi.resistance_ohm == 12.0
    assert r_vi.power_w == 48.0
    assert r_vi.flags == ()
    assert r_vi.to_dict()["outputs"] == {"resistance_ohm": 12.0, "power_w": 48.0}

    # (V, R) -> I=2, P=48
    r_vr = ohms_law(voltage_v=24.0, resistance_ohm=12.0)
    assert r_vr.current_a == 2.0
    assert r_vr.power_w == 48.0

    # (I, R) -> V=24, P=48
    r_ir = ohms_law(current_a=2.0, resistance_ohm=12.0)
    assert r_ir.voltage_v == 24.0
    assert r_ir.power_w == 48.0

    # (V, P) -> I=2, R=12
    r_vp = ohms_law(voltage_v=24.0, power_w=48.0)
    assert r_vp.current_a == 2.0
    assert r_vp.resistance_ohm == 12.0

    # (I, P) -> V=24, R=12
    r_ip = ohms_law(current_a=2.0, power_w=48.0)
    assert r_ip.voltage_v == 24.0
    assert r_ip.resistance_ohm == 12.0

    # (R, P) -> V=24, I=2
    r_rp = ohms_law(resistance_ohm=12.0, power_w=48.0)
    assert r_rp.voltage_v == 24.0
    assert r_rp.current_a == 2.0


def test_ohms_law_three_value_consistency_check() -> None:
    consistent = ohms_law(voltage_v=24.0, current_a=2.0, resistance_ohm=12.0)
    assert consistent.expected_voltage_v == 24.0
    assert consistent.consistency_error_pct == 0.0
    assert consistent.flags == ()

    inconsistent = ohms_law(voltage_v=24.0, current_a=3.0, resistance_ohm=12.0)
    assert inconsistent.expected_voltage_v == 36.0
    assert inconsistent.consistency_error_pct == pytest.approx(33.33, abs=0.05)
    assert any("Measurement inconsistency" in f for f in inconsistent.flags)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"voltage_v": 24.0},
        {"voltage_v": 0.0, "current_a": 2.0},
        {"voltage_v": -24.0, "current_a": 2.0},
        {"voltage_v": 24.0, "current_a": 0.0},
        {"voltage_v": 24.0, "resistance_ohm": 0.0},
        {"voltage_v": 24.0, "resistance_ohm": -5.0},
        {"voltage_v": math.nan, "current_a": 2.0},
        {"voltage_v": math.inf, "current_a": 2.0},
        {"voltage_v": True, "current_a": 2.0},
    ],
)
def test_ohms_law_rejects_invalid_inputs(kwargs: dict[str, object]) -> None:
    with pytest.raises(ValueError):
        ohms_law(**kwargs)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# 2. 3-Phase AC Motor FLA & Power
# ---------------------------------------------------------------------------


def test_three_phase_fla_golden_10hp_480v() -> None:
    # Hand calculation:
    # P_shaft = 10 * 745.7 = 7457 W (7.46 kW)
    # FLA = 7457 / (sqrt(3) * 480 * 0.85 * 0.90) = 11.7247 A -> 11.72 A
    # P_in = 7.457 / 0.90 = 8.2856 kW -> 8.29 kW
    # S_kVA = sqrt(3) * 480 * 11.7247 / 1000 = 9.7477 kVA -> 9.75 kVA
    res = three_phase_fla(voltage_v=480.0, hp=10.0, power_factor=0.85, efficiency=0.90)
    assert res.estimated_fla_a == 11.72
    assert res.fla_a == 11.72
    assert res.shaft_kw == 7.46
    assert res.input_kw == 8.29
    assert res.apparent_power_kva == 9.75
    assert res.flags == ()


def test_three_phase_fla_kw_and_overload_tiers() -> None:
    normal = three_phase_fla(voltage_v=480.0, kw=7.5, measured_current_a=10.0)
    assert normal.estimated_fla_a == 11.79
    assert normal.load_pct_of_fla == pytest.approx(84.8, abs=0.1)
    assert normal.flags == ()

    high = three_phase_fla(voltage_v=480.0, hp=10.0, measured_current_a=12.5)
    assert 100.0 < (high.load_pct_of_fla or 0.0) <= 115.0
    assert any("HIGH LOAD" in f for f in high.flags)

    overload = three_phase_fla(voltage_v=480.0, hp=10.0, measured_current_a=18.0)
    assert (overload.load_pct_of_fla or 0.0) > 115.0
    assert any("OVERLOAD" in f for f in overload.flags)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"voltage_v": 480.0},
        {"voltage_v": 480.0, "hp": 10.0, "kw": 7.5},
        {"voltage_v": 0.0, "hp": 10.0},
        {"voltage_v": -480.0, "hp": 10.0},
        {"voltage_v": 480.0, "hp": -5.0},
        {"voltage_v": 480.0, "hp": 10.0, "power_factor": 1.2},
        {"voltage_v": 480.0, "hp": 10.0, "efficiency": 0.0},
        {"voltage_v": 480.0, "hp": 10.0, "measured_current_a": -1.0},
        {"voltage_v": math.nan, "hp": 10.0},
    ],
)
def test_three_phase_fla_rejects_invalid_inputs(kwargs: dict[str, object]) -> None:
    with pytest.raises(ValueError):
        three_phase_fla(**kwargs)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# 3. VFD Synchronous Speed & Induction Motor Slip
# ---------------------------------------------------------------------------


def test_vfd_slip_golden_60hz_4pole_1750rpm() -> None:
    # Hand calculation: N_sync = 120 * 60 / 4 = 1800 RPM; slip = (50 / 1800)*100 = 2.7778% -> 2.78%
    res = vfd_slip(frequency_hz=60.0, poles=4, actual_rpm=1750.0)
    assert res.synchronous_rpm == 1800.0
    assert res.slip_rpm == 50.0
    assert res.slip_pct == 2.78
    assert res.flags == ()


def test_vfd_slip_diagnostic_flags() -> None:
    excessive = vfd_slip(frequency_hz=60.0, poles=4, actual_rpm=1650.0)
    assert excessive.slip_pct == 8.33
    assert any("EXCESSIVE SLIP" in f for f in excessive.flags)

    stall = vfd_slip(frequency_hz=60.0, poles=4, actual_rpm=0.0)
    assert stall.slip_pct == 100.0
    assert any("LOCKED ROTOR / STALL" in f for f in stall.flags)

    overspeed = vfd_slip(frequency_hz=60.0, poles=4, actual_rpm=1830.0)
    assert overspeed.slip_pct == -1.67
    assert any("REGENERATIVE / OVERSPEED" in f for f in overspeed.flags)

    # 50 Hz 2-pole without tachometer reading
    sync_only = vfd_slip(frequency_hz=50.0, poles=2)
    assert sync_only.synchronous_rpm == 3000.0
    assert sync_only.slip_pct is None
    assert sync_only.flags == ()


@pytest.mark.parametrize(
    "kwargs",
    [
        {"frequency_hz": 0.0, "poles": 4},
        {"frequency_hz": -60.0, "poles": 4},
        {"frequency_hz": 60.0, "poles": 0},
        {"frequency_hz": 60.0, "poles": -4},
        {"frequency_hz": 60.0, "poles": 3},
        {"frequency_hz": 60.0, "poles": 5},
        {"frequency_hz": 60.0, "poles": True},
        {"frequency_hz": 60.0, "poles": 4.0},
        {"frequency_hz": 60.0, "poles": 4, "actual_rpm": -10.0},
        {"frequency_hz": math.inf, "poles": 4},
    ],
)
def test_vfd_slip_rejects_invalid_inputs(kwargs: dict[str, object]) -> None:
    with pytest.raises(ValueError):
        vfd_slip(**kwargs)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# 4. 4-20 mA Analog Loop Scaling & NAMUR NE43 Diagnostics
# ---------------------------------------------------------------------------


def test_analog_4_20ma_golden_scaling_and_namur_bands() -> None:
    mid = analog_4_20ma(12.0, range_low=0.0, range_high=100.0, unit="psi")
    assert mid.span_pct == 50.0
    assert mid.scaled_value == 50.0
    assert mid.namur_status == "NORMAL"
    assert mid.flags == ()

    # Negative LRV span (-50 to 150 °C at 12 mA -> 50 °C)
    neg_lrv = analog_4_20ma(12.0, range_low=-50.0, range_high=150.0, unit="°C")
    assert neg_lrv.scaled_value == 50.0

    # NAMUR NE43 diagnostic bands
    wire_break = analog_4_20ma(3.2)
    assert wire_break.namur_status == "FAULT_LOW"
    assert any("NAMUR NE43 UNDER-RANGE FAULT" in f for f in wire_break.flags)

    boundary_low = analog_4_20ma(3.6)
    assert boundary_low.namur_status == "FAULT_LOW"

    sat_low = analog_4_20ma(3.7)
    assert sat_low.namur_status == "SATURATION_LOW"
    assert any("SATURATION WARNING" in f for f in sat_low.flags)

    under = analog_4_20ma(3.9)
    assert under.namur_status == "UNDER_RANGE"
    assert any("UNDER-RANGE WARNING" in f for f in under.flags)

    over = analog_4_20ma(20.2)
    assert over.namur_status == "OVER_RANGE"
    assert any("OVER-RANGE WARNING" in f for f in over.flags)

    sat_high = analog_4_20ma(20.7)
    assert sat_high.namur_status == "SATURATION_HIGH"
    assert any("SATURATION WARNING" in f for f in sat_high.flags)

    short_fault = analog_4_20ma(21.5)
    assert short_fault.namur_status == "FAULT_HIGH"
    assert any("NAMUR NE43 OVER-RANGE FAULT" in f for f in short_fault.flags)

    boundary_high = analog_4_20ma(21.0)
    assert boundary_high.namur_status == "FAULT_HIGH"


@pytest.mark.parametrize(
    "args,kwargs",
    [
        ((-1.0,), {}),
        ((math.nan,), {}),
        ((math.inf,), {}),
        ((12.0,), {"range_low": 0.0}),
        ((12.0,), {"range_high": 100.0}),
        ((12.0,), {"range_low": 50.0, "range_high": 50.0}),
    ],
)
def test_analog_4_20ma_rejects_invalid_inputs(
    args: tuple[object, ...], kwargs: dict[str, object]
) -> None:
    with pytest.raises(ValueError):
        analog_4_20ma(*args, **kwargs)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# 5. Industrial Units & Winding/Impedance Thresholds
# ---------------------------------------------------------------------------


def test_convert_industrial_units_pressure_and_temperature() -> None:
    p_bar = convert_industrial_units(6.0, "bar")
    assert p_bar.values["pressure_psi"] == 87.02
    assert p_bar.values["pressure_kpa"] == 600.0
    assert p_bar.flags == ()

    p_pneumatic_low = convert_industrial_units(3.2, "bar", pneumatic_context=True)
    assert any("LOW PNEUMATIC PRESSURE" in f for f in p_pneumatic_low.flags)

    p_psi = convert_industrial_units(100.0, "psi")
    assert p_psi.values["pressure_bar"] == 6.895
    assert p_psi.values["pressure_kpa"] == 689.48

    p_kpa = convert_industrial_units(200.0, "kPa")
    assert p_kpa.values["pressure_bar"] == 2.0
    assert p_kpa.values["pressure_psi"] == 29.01

    # Temperature + NEMA/IEC Class B / F / H insulation limits
    t_b = convert_industrial_units(135.0, "°C", insulation_class="B")
    assert t_b.values["temp_f"] == 275.0
    assert t_b.insulation_margin_c == -5.0
    assert any("Class B" in f for f in t_b.flags)

    t_f = convert_industrial_units(160.0, "C", insulation_class="F")
    assert any("Class F" in f for f in t_f.flags)

    t_h_ok = convert_industrial_units(160.0, "C", insulation_class="H")
    assert not any("Class H" in f for f in t_h_ok.flags)
    t_h_over = convert_industrial_units(185.0, "C", insulation_class="H")
    assert any("Class H" in f for f in t_h_over.flags)

    t_f_to_c = convert_industrial_units(212.0, "F")
    assert t_f_to_c.values["temp_c"] == 100.0
    assert any("HIGH TEMPERATURE WARNING" in f for f in t_f_to_c.flags)


def test_winding_impedance_balance_and_megger_ieee43() -> None:
    # Balanced (<= 2%)
    bal = winding_impedance_check(r_ab_ohm=1.20, r_bc_ohm=1.21, r_ca_ohm=1.21)
    assert bal.balance_status == "BALANCED"
    assert (bal.imbalance_pct or 0.0) < 1.0
    assert bal.flags == ()

    # Warning (2% < imb <= 5%): 1.20 / 1.21 / 1.26 -> avg=1.2233, max_dev=0.0367 -> 3.00%
    warn = winding_impedance_check(r_ab_ohm=1.20, r_bc_ohm=1.21, r_ca_ohm=1.26)
    assert warn.balance_status == "WARNING"
    assert warn.imbalance_pct == pytest.approx(3.0, abs=0.05)
    assert any("WINDING IMBALANCE WARNING" in f for f in warn.flags)

    # Golden Fault (> 5%): 1.20 / 1.21 / 1.35 -> avg=1.2533, max_dev=0.0967 -> 7.71%
    fault = winding_impedance_check(r_ab_ohm=1.20, r_bc_ohm=1.21, r_ca_ohm=1.35)
    assert fault.average_resistance_ohm == 1.2533
    assert fault.imbalance_pct == 7.71
    assert fault.balance_status == "FAULT"
    assert any("WINDING IMBALANCE FAULT" in f for f in fault.flags)

    # Megger IEEE 43-2013 (480V LV motor)
    ir_crit = winding_impedance_check(insulation_mohm=0.5, rated_voltage_v=480.0)
    assert ir_crit.insulation_status == "FAIL_CRITICAL"
    assert any("DO NOT ENERGIZE" in f for f in ir_crit.flags)

    ir_warn = winding_impedance_check(insulation_mohm=2.5, rated_voltage_v=480.0)
    assert ir_warn.insulation_status == "FAIL_IEEE43"
    assert any("INSULATION RESISTANCE WARNING" in f for f in ir_warn.flags)

    ir_ok = winding_impedance_check(insulation_mohm=25.0, rated_voltage_v=480.0)
    assert ir_ok.insulation_status == "ACCEPTABLE"
    assert ir_ok.flags == ()

    ir_exc = winding_impedance_check(insulation_mohm=500.0, rated_voltage_v=480.0)
    assert ir_exc.insulation_status == "EXCELLENT"
    assert ir_exc.flags == ()

    # Medium voltage 4160V motor (IEEE 43 min 100 MOhm, critical kV+1 = 5.16 MOhm)
    mv_crit = winding_impedance_check(insulation_mohm=4.0, rated_voltage_v=4160.0)
    assert mv_crit.insulation_status == "FAIL_CRITICAL"
    mv_warn = winding_impedance_check(insulation_mohm=50.0, rated_voltage_v=4160.0)
    assert mv_warn.insulation_status == "FAIL_IEEE43"
    assert mv_warn.ieee43_min_mohm == 100.0


@pytest.mark.parametrize(
    "fn,kwargs",
    [
        (convert_industrial_units, {"value": -300.0, "unit": "C"}),
        (convert_industrial_units, {"value": -500.0, "unit": "F"}),
        (convert_industrial_units, {"value": -5.0, "unit": "K"}),
        (convert_industrial_units, {"value": -2.0, "unit": "bar"}),
        (convert_industrial_units, {"value": 100.0, "unit": "furlongs"}),
        (convert_industrial_units, {"value": 100.0, "unit": "C", "insulation_class": "Z"}),
        (winding_impedance_check, {}),
        (winding_impedance_check, {"r_ab_ohm": 1.2, "r_bc_ohm": 1.2}),
        (winding_impedance_check, {"r_ab_ohm": 0.0, "r_bc_ohm": 1.2, "r_ca_ohm": 1.2}),
        (winding_impedance_check, {"insulation_mohm": -1.0}),
        (winding_impedance_check, {"insulation_mohm": 50.0, "rated_voltage_v": 0.0}),
    ],
)
def test_unit_and_winding_rejects_invalid_inputs(fn, kwargs: dict[str, object]) -> None:
    with pytest.raises(ValueError):
        fn(**kwargs)


# ---------------------------------------------------------------------------
# 6. Natural-Language Extractors, Telemetry & Unified Orchestrator
# ---------------------------------------------------------------------------


def test_run_all_solvers_nl_and_telemetry_integration() -> None:
    # Aliases match Cortex PR #6605
    assert run_solvers is run_all_solvers
    assert solve_vfd_speed_slip is solve_vfd_slip
    assert solve_units_and_thresholds is solve_unit_conversions

    # Ohm's Law
    r_ohm = solve_ohms_law("Control circuit measures 24 V and draws 2 A.")
    assert r_ohm is not None
    assert r_ohm["outputs"]["resistance_ohm"] == 12.0
    assert r_ohm["outputs"]["power_w"] == 48.0

    # 3-Phase FLA + overload
    r_fla = solve_three_phase_fla("3-phase 10 HP motor at 480 V drawing 18 A on conveyor")
    assert r_fla is not None
    assert r_fla["outputs"]["estimated_fla_a"] == 11.72
    assert any("OVERLOAD" in f for f in r_fla["flags"])

    # VFD speed & slip
    r_vfd = solve_vfd_slip("4-pole motor running at 60 Hz, tachometer reads 1650 RPM")
    assert r_vfd is not None
    assert r_vfd["outputs"]["synchronous_rpm"] == 1800.0
    assert any("EXCESSIVE SLIP" in f for f in r_vfd["flags"])

    # 4-20 mA + range
    r_ma = solve_4_20ma("Pressure transmitter reads 12 mA on a 0-100 psi range")
    assert r_ma is not None
    assert r_ma["outputs"]["span_pct"] == 50.0
    assert r_ma["outputs"]["scaled_value"] == 50.0

    # Unit thresholds + 480V tolerance
    r_unit = solve_unit_conversions("Motor bearing is 110 °C and line voltage dropped to 410 V")
    assert r_unit is not None
    assert r_unit["outputs"]["temp_f"] == 230.0
    assert any("CRITICAL TEMPERATURE" in f for f in r_unit["flags"])
    assert any("LOW LINE VOLTAGE" in f for f in r_unit["flags"])

    # Winding impedance NL extraction (direct & via run_all_solvers, should NOT falsely trigger Ohm's law)
    r_wind = solve_winding_impedance(
        "480V motor winding resistance measured 1.20 / 1.21 / 1.35 Ω and Megger reads 0.8 MOhm"
    )
    assert r_wind is not None
    assert r_wind["outputs"]["imbalance_pct"] == 7.71
    assert r_wind["outputs"]["insulation_status"] == "FAIL_CRITICAL"

    winding_res = run_all_solvers(
        "480V motor winding resistance measured 1.20 / 1.21 / 1.35 Ω and Megger reads 0.8 MOhm"
    )
    solvers_hit = {r["solver"]: r for r in winding_res}
    assert "winding_impedance" in solvers_hit
    assert "ohms_law" not in solvers_hit
    assert solvers_hit["winding_impedance"]["outputs"]["imbalance_pct"] == 7.71
    assert solvers_hit["winding_impedance"]["outputs"]["insulation_status"] == "FAIL_CRITICAL"

    # Nested telemetry dict with non-finite noise safely ignored
    telem_res = run_all_solvers(
        "Check conveyor VFD health",
        telemetry={
            "drive": {"freq_hz": 60.0, "speed_rpm": 1750.0, "poles": 4, "bad_val": float("nan")},
            "analog": {"pressure_loop_ma": 3.2},
            "supply": {"line_voltage_v": 410.0},
        },
    )
    hit_names = {r["solver"] for r in telem_res}
    assert {"vfd_speed_slip", "sensor_4_20ma", "unit_threshold"} <= hit_names


def test_run_all_solvers_empty_and_non_numeric_queries() -> None:
    assert run_all_solvers("") == []
    assert run_all_solvers("   ", telemetry={}) == []
    assert run_all_solvers("How do I lock out and tag out the conveyor disconnect?") == []


def test_run_all_solvers_latency_under_1ms() -> None:
    query = (
        "3-phase 10 HP 4-pole motor at 480 V, 60 Hz, 1650 RPM, drawing 18 A, "
        "bearing 110 °C, transmitter 12 mA on 0-100 psi"
    )
    # Warm-up
    run_all_solvers(query)
    iterations = 100
    t0 = time.perf_counter()
    for _ in range(iterations):
        out = run_all_solvers(query)
        assert len(out) >= 4
    avg_ms = ((time.perf_counter() - t0) / iterations) * 1000.0
    assert avg_ms < 1.0, f"run_all_solvers average latency {avg_ms:.3f} ms exceeds 1.0 ms"
