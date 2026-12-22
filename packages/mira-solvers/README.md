# `mira-solvers`

Zero-dependency deterministic electrical and industrial math solvers for MIRA / FactoryLM Cortex.

- **Zero LLM tokens** — pure deterministic physics & instrumentation formulas executing in `< 1 ms`.
- **Zero external dependencies** — 100% Python stdlib (`dataclasses`, `math`, `re`, `typing`).
- **Two API layers**:
  1. **Structured numeric solvers** with strict physical input validation (`ValueError` on non-finite, zero/negative voltage/resistance, odd/invalid poles, zero span, etc.).
  2. **Zero-LLM natural-language + telemetry extractors** (`run_all_solvers`) matching the Cortex solver interface.

## Supported Solvers & Formula References

| # | Solver | Structured API | NL Extractor | Formula / Standard |
|---|--------|---------------|--------------|--------------------|
| 1 | Ohm's Law & DC/Resistive Power | `ohms_law(...)` | `solve_ohms_law(text)` | `V = I * R`, `P = V * I = I^2 * R = V^2 / R`, 3-value consistency check (`>10%` error flag) |
| 2 | 3-Phase AC Motor FLA & Power | `three_phase_fla(...)` | `solve_three_phase_fla(text)` | `FLA = P_shaft_W / (sqrt(3) * V_LL * PF * eff)`, `S_kVA = sqrt(3) * V_LL * FLA / 1000`, `1 HP = 745.7 W`, `>100%` high-load / `>115%` overload flags |
| 3 | VFD Synchronous Speed & Slip | `vfd_slip(...)` | `solve_vfd_slip(text)` | `N_sync = 120 * f / poles`, `slip% = (N_sync - N_actual) / N_sync * 100`, stall (`0 RPM`), excessive slip (`>5%`), regenerative overspeed (`<-0.5%`) |
| 4 | 4–20 mA Scaling & NAMUR NE43 | `analog_4_20ma(...)` | `solve_4_20ma(text)` | `span% = (mA - 4) / 16 * 100`, `PV = LRV + (span%/100) * (URV - LRV)`; NAMUR NE43: `<= 3.6 mA` wire-break fault, `3.6–3.8 mA` low saturation, `20.5–21.0 mA` high saturation, `>= 21.0 mA` short/over-range fault |
| 5 | Industrial Units & Winding/Impedance | `convert_industrial_units(...)`, `winding_impedance_check(...)` | `solve_unit_conversions(text)`, `solve_winding_impedance(text)` | Pressure (`psi` / `bar` / `kPa`, `1 bar = 14.5038 psi`), Temperature (`°C` / `°F` / `K`) + NEMA/IEC Class B (`130 °C`), F (`155 °C`), H (`180 °C`) limits, 480VAC `±10%` (`[432V, 528V]`), NEMA MG 1 winding imbalance (`>2%` warn, `>5%` fault), IEEE Std 43-2013 Megger IR thresholds |

## Installation

```bash
pip install --no-build-isolation -e packages/mira-solvers/python
```

## Python Usage

### Structured Numeric Solvers

```python
from mira_solvers import (
    analog_4_20ma,
    convert_industrial_units,
    ohms_law,
    three_phase_fla,
    vfd_slip,
    winding_impedance_check,
)

# 1. Ohm's Law
r1 = ohms_law(voltage_v=24.0, current_a=2.0)
assert r1.resistance_ohm == 12.0 and r1.power_w == 48.0

# 2. 3-Phase AC Motor FLA (10 HP, 480V, measured 18 A)
r2 = three_phase_fla(voltage_v=480.0, hp=10.0, measured_current_a=18.0)
print(r2.estimated_fla_a, r2.apparent_power_kva, r2.flags)

# 3. VFD Synchronous Speed & Slip (60 Hz, 4-pole, 1750 RPM)
r3 = vfd_slip(frequency_hz=60.0, poles=4, actual_rpm=1750.0)
assert r3.synchronous_rpm == 1800.0 and r3.slip_pct == 2.78

# 4. 4-20 mA Analog Loop Scaling & NAMUR NE43
r4 = analog_4_20ma(12.0, range_low=0.0, range_high=100.0, unit="psi")
assert r4.span_pct == 50.0 and r4.scaled_value == 50.0

r4_fault = analog_4_20ma(3.2)
assert r4_fault.namur_status == "FAULT_LOW"

# 5a. Industrial Unit Conversion & Class F Thermal Limits
r5 = convert_industrial_units(160.0, "C", insulation_class="F")
print(r5.values, r5.flags)

# 5b. 3-Phase Winding Resistance Balance & Megger IR
r6 = winding_impedance_check(r_ab_ohm=1.20, r_bc_ohm=1.21, r_ca_ohm=1.35, insulation_mohm=0.8)
assert r6.balance_status == "FAULT" and r6.insulation_status == "FAIL_CRITICAL"
```

### Zero-LLM Cortex Orchestrator Entrypoint

```python
from mira_solvers import run_all_solvers

results = run_all_solvers(
    "4-pole motor running at 60 Hz, tachometer reads 1650 RPM, bearing 110 °C",
    telemetry={"line_voltage_v": 410.0, "loop_current_ma": 3.2},
)
for item in results:
    print(item["solver"], "->", item["summary"], item["flags"])
```

## Testing

```bash
pytest -v packages/mira-solvers/python/tests/test_solvers.py tests/test_mira_solvers.py
```
