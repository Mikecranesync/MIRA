"""Top-level offline tests for ``packages/mira-solvers`` (Phase 4 Item 1a).

Runs with zero optional dependencies under ``pytest tests/`` and ``Eval Offline``.
Verifies:
  1. All 5 structured numeric solvers against golden hand-verified industrial calculations.
  2. All natural-language + telemetry dict extractors via ``run_all_solvers`` (and PR #6605 aliases).
  3. Strict input validation (zero/negative voltage/resistance, odd poles, zero span, NaN/Inf).
  4. Stdlib-only AST import guard (zero third-party runtime imports).
  5. Repository hygiene: all files in ``packages/mira-solvers/`` stay well under 500 KB.
  6. Deterministic < 1 ms execution latency with zero LLM calls.
"""

from __future__ import annotations

import ast
import math
import sys
import time
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
SOLVERS_PKG_DIR = REPO_ROOT / "packages" / "mira-solvers"
SOLVERS_PYTHON_ROOT = SOLVERS_PKG_DIR / "python"
SOLVERS_SRC_DIR = SOLVERS_PYTHON_ROOT / "mira_solvers"
MAX_BLOB_BYTES = 500 * 1024

if str(SOLVERS_PYTHON_ROOT) not in sys.path:
    sys.path.insert(0, str(SOLVERS_PYTHON_ROOT))

import mira_solvers  # noqa: E402
from mira_solvers import (  # noqa: E402
    analog_4_20ma,
    convert_industrial_units,
    ohms_law,
    run_all_solvers,
    run_solvers,
    three_phase_fla,
    vfd_slip,
    winding_impedance_check,
)


def test_golden_engineering_calculations() -> None:
    """Verify hand-computed golden reference values across all 5 solvers."""
    # 1. Ohm's Law: 24 VDC control circuit drawing 2 A -> 12 Ohm, 48 W
    r1 = ohms_law(voltage_v=24.0, current_a=2.0)
    assert r1.resistance_ohm == 12.0
    assert r1.power_w == 48.0

    # 2. 3-Phase AC Motor: 10 HP, 480 V, PF=0.85, eff=0.90 -> 11.72 A FLA, 9.75 kVA
    r2 = three_phase_fla(voltage_v=480.0, hp=10.0, power_factor=0.85, efficiency=0.90)
    assert r2.estimated_fla_a == 11.72
    assert r2.shaft_kw == 7.46
    assert r2.input_kw == 8.29
    assert r2.apparent_power_kva == 9.75

    # 3. VFD Speed & Slip: 60 Hz, 4-pole, 1750 RPM -> 1800 RPM sync, 2.78% slip
    r3 = vfd_slip(frequency_hz=60.0, poles=4, actual_rpm=1750.0)
    assert r3.synchronous_rpm == 1800.0
    assert r3.slip_rpm == 50.0
    assert r3.slip_pct == 2.78
    assert r3.flags == ()

    # 4. 4-20 mA Scaling + NAMUR NE43 diagnostics
    r4_ok = analog_4_20ma(12.0, range_low=0.0, range_high=100.0, unit="psi")
    assert r4_ok.span_pct == 50.0
    assert r4_ok.scaled_value == 50.0
    assert r4_ok.namur_status == "NORMAL"
    assert r4_ok.flags == ()

    r4_low = analog_4_20ma(3.2)
    assert r4_low.namur_status == "FAULT_LOW"
    assert any("NAMUR NE43 UNDER-RANGE" in f for f in r4_low.flags)

    r4_high = analog_4_20ma(21.5)
    assert r4_high.namur_status == "FAULT_HIGH"
    assert any("NAMUR NE43 OVER-RANGE" in f for f in r4_high.flags)

    # 5a. Industrial unit conversions + Class B/F/H thermal flags
    r5_temp = convert_industrial_units(135.0, "C", insulation_class="B")
    assert r5_temp.values["temp_f"] == 275.0
    assert any("Class B" in f for f in r5_temp.flags)

    r5_press = convert_industrial_units(6.0, "bar")
    assert r5_press.values["pressure_psi"] == 87.02
    assert r5_press.values["pressure_kpa"] == 600.0

    # 5b. 3-phase winding resistance balance (1.20 / 1.21 / 1.35 Ohm -> 7.71% FAULT)
    r5_wind = winding_impedance_check(
        r_ab_ohm=1.20,
        r_bc_ohm=1.21,
        r_ca_ohm=1.35,
        insulation_mohm=0.8,
        rated_voltage_v=480.0,
    )
    assert r5_wind.imbalance_pct == 7.71
    assert r5_wind.balance_status == "FAULT"
    assert r5_wind.insulation_status == "FAIL_CRITICAL"
    assert any("WINDING IMBALANCE FAULT" in f for f in r5_wind.flags)
    assert any("INSULATION RESISTANCE FAULT" in f for f in r5_wind.flags)


def test_run_all_solvers_cortex_compatibility_and_telemetry() -> None:
    """Verify PR #6605 Cortex natural-language & telemetry scenarios."""
    assert run_solvers is run_all_solvers

    # Scenario 1: Ohm's law
    res_ohm = run_all_solvers("Control circuit measures 24 V and draws 2 A.")
    ohm = next(r for r in res_ohm if r["solver"] == "ohms_law")
    assert ohm["outputs"]["resistance_ohm"] == 12.0
    assert ohm["outputs"]["power_w"] == 48.0

    # Scenario 2: 3-phase FLA & overload
    res_fla = run_all_solvers("3-phase 10 HP motor at 480 V drawing 18 A on conveyor drive")
    fla = next(r for r in res_fla if r["solver"] == "three_phase_fla")
    assert 11.0 <= fla["outputs"]["estimated_fla_a"] <= 13.5
    assert fla["outputs"]["load_pct_of_fla"] > 115.0
    assert any("OVERLOAD" in f for f in fla["flags"])

    # Scenario 3: VFD speed & excessive slip
    res_vfd = run_all_solvers("4-pole motor running at 60 Hz but tachometer reads 1650 RPM")
    vfd = next(r for r in res_vfd if r["solver"] == "vfd_speed_slip")
    assert vfd["outputs"]["synchronous_rpm"] == 1800.0
    assert vfd["outputs"]["slip_pct"] == pytest.approx(8.33, abs=0.1)
    assert any("EXCESSIVE SLIP" in f for f in vfd["flags"])

    # Scenario 4: 4-20 mA scaling + NAMUR NE43 wire break
    res_ma = run_all_solvers("Analog channel reads 2.1 mA on 0-10 bar transmitter")
    s_ma = next(r for r in res_ma if r["solver"] == "sensor_4_20ma")
    assert any("NAMUR NE43 UNDER-RANGE" in f for f in s_ma["flags"])

    # Scenario 5: Temperature + 480VAC undervoltage
    res_unit = run_all_solvers("Motor bearing is 110 °C and line voltage dropped to 410 V")
    u = next(r for r in res_unit if r["solver"] == "unit_threshold")
    assert u["outputs"]["temp_f"] == 230.0
    assert any("CRITICAL TEMPERATURE" in f for f in u["flags"])
    assert any("LOW LINE VOLTAGE" in f for f in u["flags"])

    # Scenario 6: Telemetry dict feeding winding balance + Megger + VFD slip
    res_telem = run_all_solvers(
        "Inspect motor health",
        telemetry={
            "motor": {
                "r_ab_ohm": 1.20,
                "r_bc_ohm": 1.21,
                "r_ca_ohm": 1.35,
                "insulation_mohm": 3.0,
                "freq_hz": 60.0,
                "speed_rpm": 1750.0,
                "poles": 4,
            }
        },
    )
    by_solver = {r["solver"]: r for r in res_telem}
    assert by_solver["winding_impedance"]["outputs"]["balance_status"] == "FAULT"
    assert by_solver["winding_impedance"]["outputs"]["insulation_status"] == "FAIL_IEEE43"
    assert by_solver["vfd_speed_slip"]["outputs"]["slip_pct"] == 2.78


def test_edge_cases_and_invalid_inputs() -> None:
    """Reject physically invalid inputs and return [] on empty/non-numeric queries."""
    assert run_all_solvers("") == []
    assert run_all_solvers("No numbers or engineering units here.") == []

    with pytest.raises(ValueError):
        ohms_law(voltage_v=0.0, current_a=2.0)
    with pytest.raises(ValueError):
        ohms_law(voltage_v=24.0, resistance_ohm=-1.0)
    with pytest.raises(ValueError):
        ohms_law(voltage_v=math.nan, current_a=2.0)
    with pytest.raises(ValueError):
        three_phase_fla(voltage_v=-480.0, hp=10.0)
    with pytest.raises(ValueError):
        vfd_slip(frequency_hz=60.0, poles=3, actual_rpm=1750.0)
    with pytest.raises(ValueError):
        vfd_slip(frequency_hz=60.0, poles=0)
    with pytest.raises(ValueError):
        analog_4_20ma(12.0, range_low=10.0, range_high=10.0)
    with pytest.raises(ValueError):
        analog_4_20ma(math.inf)
    with pytest.raises(ValueError):
        convert_industrial_units(-300.0, "C")
    with pytest.raises(ValueError):
        winding_impedance_check(r_ab_ohm=1.2, r_bc_ohm=1.2, r_ca_ohm=0.0)


def test_mira_solvers_is_stdlib_only() -> None:
    """AST import guard: packages/mira-solvers must use Python stdlib only."""
    allowed = set(sys.stdlib_module_names) | {"mira_solvers"}
    py_files = sorted(SOLVERS_SRC_DIR.rglob("*.py"))
    assert py_files, f"No Python source files found under {SOLVERS_SRC_DIR}"
    for py_file in py_files:
        tree = ast.parse(py_file.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top = alias.name.split(".")[0]
                    assert top in allowed, f"{py_file.name} imports non-stdlib module {top!r}"
            elif isinstance(node, ast.ImportFrom) and node.module:
                top = node.module.split(".")[0]
                assert top in allowed, f"{py_file.name} imports non-stdlib module {top!r}"


def test_package_files_under_bloat_limit_and_py_typed_exists() -> None:
    """Every file in packages/mira-solvers/ must stay well under the 500 KB bloat cap."""
    assert (SOLVERS_SRC_DIR / "py.typed").is_file()
    assert hasattr(mira_solvers, "__all__") and len(mira_solvers.__all__) > 0
    for path in SOLVERS_PKG_DIR.rglob("*"):
        if path.is_file() and "__pycache__" not in path.parts:
            size = path.stat().st_size
            assert size < MAX_BLOB_BYTES, (
                f"{path.name} is {size} bytes (must be < {MAX_BLOB_BYTES})"
            )


def test_deterministic_sub_millisecond_execution() -> None:
    """Verify run_all_solvers is deterministic and executes in < 1 ms on average."""
    query = "3-phase 10 HP 4-pole motor at 480 V, 60 Hz, 1750 RPM, 12 mA on 0-100 psi"
    first = run_all_solvers(query)
    second = run_all_solvers(query)
    assert first == second

    iterations = 100
    t0 = time.perf_counter()
    for _ in range(iterations):
        run_all_solvers(query)
    avg_ms = ((time.perf_counter() - t0) / iterations) * 1000.0
    assert avg_ms < 1.0, f"Average execution time {avg_ms:.3f} ms exceeds 1.0 ms"
