# `mira-solvers`

**Zero-dependency deterministic electrical and industrial engineering math solvers for Python.**

Built for maintenance diagnostics, PLC/SCADA tooling, air-gapped edge deployments, and AI agent / MCP verification pipelines where hallucinations and floating-point guesswork are unacceptable.

- **Zero runtime dependencies** — 100% Python 3.11+ standard library (`dataclasses`, `math`, `re`, `argparse`, `json`), PEP 561 typed (`py.typed`).
- **Zero LLM tokens & `< 1 ms` execution** — closed-form engineering formulas and standards-backed diagnostic bands; identical inputs always yield identical outputs.
- **Three composable interfaces**:
  1. **Typed numeric API** — frozen result dataclasses with strict physical validation (`ValueError` on `NaN`/`Inf`, zero/negative voltage or resistance, odd pole counts, zero analog span, sub-absolute-zero temperatures, or sub-vacuum pressures).
  2. **Zero-LLM natural-language & telemetry orchestrator** (`run_all_solvers`) — deterministic regex + structured telemetry extraction with no model calls.
  3. **Standalone CLI & Agent JSON mode** (`mira-solvers` / `python -m mira_solvers`) — live `--demo` sub-millisecond benchmark table, `--json` output for AI toolchains, and direct subcommands for every solver.

---

## Supported Solvers & Engineering Standards

| # | Solver Domain | Typed API | NL Extractor | Formulas & Standards Reference |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **Ohm's Law & DC/Resistive Power** | `ohms_law(...)` | `solve_ohms_law(text)` | `V = I * R`, `P = V * I = I² * R = V² / R`; solves any 2 of `(V, I, R, P)` and performs 3/4-value measurement consistency checks (`> 10%` discrepancy flag). |
| 2 | **3-Phase AC Motor FLA & Power** | `three_phase_fla(...)` | `solve_three_phase_fla(text)` | **NEMA MG 1**: `FLA = P_shaft_W / (√3 * V_LL * PF * η)`, `S_kVA = √3 * V_LL * FLA / 1000`, `1 HP = 745.7 W`; flags `> 100%` high load and `> 115%` overload. |
| 3 | **VFD Synchronous Speed & Slip** | `vfd_slip(...)` | `solve_vfd_slip(text)` | `N_sync = 120 * f / poles`, `slip% = (N_sync - N_actual) / N_sync * 100`; flags locked-rotor stall (`0 RPM`), excessive slip (`> 5%`), and regenerative overspeed (`< -0.5%`). |
| 4 | **4–20 mA Loop Scaling & Fault Bands** | `analog_4_20ma(...)` | `solve_4_20ma(text)` | **NAMUR NE43**: `span% = (mA - 4) / 16 * 100`, `PV = LRV + (span% / 100) * (URV - LRV)`; 7-band diagnostics: `<= 3.6 mA` wire-break fault (`FAULT_LOW`), `3.6–3.8 mA` low saturation, `3.8–4.0 mA` under-range, `4.0–20.0 mA` normal, `20.0–20.5 mA` over-range, `20.5–21.0 mA` high saturation, `>= 21.0 mA` short/over-range fault (`FAULT_HIGH`). |
| 5a | **Industrial Units & Thermal Classes** | `convert_industrial_units(...)` | `solve_unit_conversions(text)` | **IEC 60085 / NEMA MG 1**: Pressure (`psi` / `bar` / `kPa`, `1 bar = 14.5038 psi`, `< 4.0 bar` pneumatic check); Temperature (`°C` / `°F` / `K`) against motor insulation **Class B (`130 °C`)**, **Class F (`155 °C`)**, and **Class H (`180 °C`)** hot-spot limits plus `85 °C` / `105 °C` bearing/winding alarms and `480 VAC ±10%` (`432–528 V`) supply tolerance. |
| 5b | **Winding Balance & Megger IR** | `winding_impedance_check(...)` | `solve_winding_impedance(text)` | **NEMA MG 1** phase-to-phase resistance imbalance: `max(\|R_i - R_avg\|) / R_avg * 100` (`<= 2%` balanced, `> 2%` warning, `> 5%` fault). **IEEE Std 43-2013** Megger Insulation Resistance (40 °C reference): LV (`<= 1000 V`) `< 1.0 MΩ` critical `DO NOT ENERGIZE` / `< 5.0 MΩ` fail; MV (`> 1000 V`) `< (kV + 1) MΩ` critical / `< 100 MΩ` fail. |

---

## Installation

Requires Python 3.11 or later. Zero third-party packages are installed at runtime.

```bash
# From PyPI (once published)
pip install mira-solvers

# Or install locally from the package's python/ directory
pip install --no-deps .
```

---

## CLI Quickstart (`--demo`, `--json`, and Subcommands)

Run the built-in showcase across all deterministic solvers with live microsecond timing:

```bash
python -m mira_solvers --demo
# or, when installed via pip:
mira-solvers --demo
```

Example output:

```text
mira-solvers v0.1.0 — Deterministic Industrial Math Solvers (0 LLM tokens | 0 runtime deps)
==================================================================================================================
#   Solver               Standard             Result                                              Flags  Time (ms)
------------------------------------------------------------------------------------------------------------------
1   Ohm's Law & Power    V=I*R; P=V*I         R=12.0 Ω, P=48.0 W (24 V, 2 A)                          0     0.1132
2   3-Phase Motor FLA    NEMA MG 1            FLA=11.72 A, 9.75 kVA (153.5% FLA)                      1     0.0408
3   VFD Speed & Slip     N_sync=120*f/p       N_sync=1800 RPM, slip=2.78% (1750 RPM)                  0     0.0667
4   4-20 mA Scaling      NAMUR NE43           3.2 mA -> -5.0% span [FAULT_LOW]                        1     0.0271
5   Units & Thermal      IEC 60085 Class F    160 °C = 320.0 °F (Class F margin -5.0 °C)              2     0.1868
6   Winding & Megger IR  NEMA MG 1 / IEEE 43  imbalance=7.71% (FAULT), IR=0.8 MΩ (FAIL_CRITICAL)      2     0.0781
------------------------------------------------------------------------------------------------------------------
Total: 6 deterministic checks | 6 diagnostic flags raised | 0.5127 ms total (0 LLM tokens)
```

### Agent & MCP Pipeline JSON Mode

Add `--json` to `--demo`, `--query`, or any solver subcommand for machine-readable JSON:

```bash
python -m mira_solvers --demo --json
```

### Individual Solver Subcommands

```bash
# Ohm's Law & DC power (provide any 2+ of -v, -i, -r, -p)
mira-solvers ohms -v 24 -i 2 --json

# 3-phase motor FLA & overload check (NEMA MG 1)
mira-solvers fla -v 480 --hp 10 -m 18

# VFD synchronous speed & slip
mira-solvers vfd -f 60 --poles 4 --rpm 1650

# 4-20 mA scaling & NAMUR NE43 fault-band detection
mira-solvers ma 3.2 --low 0 --high 100 --unit psi

# Industrial unit conversion & IEC 60085 insulation class thermal check
mira-solvers units 160 C --insulation-class F

# 3-phase winding balance (NEMA MG 1) & Megger IR (IEEE Std 43-2013)
mira-solvers winding --r-ab 1.20 --r-bc 1.21 --r-ca 1.35 --megger 0.8 --rated-voltage 480

# Natural-language + optional JSON telemetry extraction (0 LLM tokens)
mira-solvers solve "4-pole motor at 60 Hz reading 1650 RPM, 3.2 mA" --json
```

---

## Python Quickstart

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

# 1. Ohm's Law & DC/Resistive Power
r1 = ohms_law(voltage_v=24.0, current_a=2.0)
assert r1.resistance_ohm == 12.0 and r1.power_w == 48.0

# 2. 3-Phase AC Motor FLA & Overload Check (NEMA MG 1: 10 HP, 480 V, measured 18 A)
r2 = three_phase_fla(voltage_v=480.0, hp=10.0, measured_current_a=18.0)
assert r2.estimated_fla_a == 11.72 and r2.apparent_power_kva == 9.75
assert any("OVERLOAD" in flag for flag in r2.flags)

# 3. VFD Synchronous Speed & Induction Slip (60 Hz, 4-pole, 1750 RPM)
r3 = vfd_slip(frequency_hz=60.0, poles=4, actual_rpm=1750.0)
assert r3.synchronous_rpm == 1800.0 and r3.slip_pct == 2.78

# 4. 4-20 mA Analog Loop Scaling & NAMUR NE43 Diagnostics
r4 = analog_4_20ma(12.0, range_low=0.0, range_high=100.0, unit="psi")
assert r4.span_pct == 50.0 and r4.scaled_value == 50.0 and r4.namur_status == "NORMAL"

r4_fault = analog_4_20ma(3.2)
assert r4_fault.namur_status == "FAULT_LOW"

# 5a. Industrial Unit Conversion & IEC 60085 Class F Thermal Limit
r5 = convert_industrial_units(160.0, "C", insulation_class="F")
assert r5.values["temp_f"] == 320.0 and r5.insulation_margin_c == -5.0

# 5b. 3-Phase Winding Balance (NEMA MG 1) & Megger IR (IEEE Std 43-2013)
r6 = winding_impedance_check(
    r_ab_ohm=1.20,
    r_bc_ohm=1.21,
    r_ca_ohm=1.35,
    insulation_mohm=0.8,
    rated_voltage_v=480.0,
)
assert r6.imbalance_pct == 7.71 and r6.balance_status == "FAULT"
assert r6.insulation_status == "FAIL_CRITICAL"
```

### Natural-Language & Telemetry Orchestrator (Zero-LLM)

```python
from mira_solvers import run_all_solvers

results = run_all_solvers(
    "4-pole motor running at 60 Hz, tachometer reads 1650 RPM, bearing 110 °C",
    telemetry={"line_voltage_v": 410.0, "loop_current_ma": 3.2},
)
for item in results:
    print(item["solver"], "->", item["summary"], item["flags"])
```

---

## Deterministic `< 1 ms` Execution & Zero-Dependency Verification

`mira-solvers` enforces two automated engineering guarantees in its test suite:

1. **Stdlib-only AST import guard** — every source file in `mira_solvers/` is parsed via Python's `ast` module and verified to import exclusively from `sys.stdlib_module_names` (and `mira_solvers` itself), matching `dependencies = []`.
2. **Sub-millisecond determinism check** — repeated invocations of `run_all_solvers(...)` and all 6 structured solvers are verified for bit-identical outputs and `< 1.0 ms` average latency using `time.perf_counter()`, with zero network I/O and zero LLM calls.

> **Engineering Safety Scope:** Deterministic solver outputs assist qualified technicians and engineers with calculations and standard threshold checks. They do not replace physical lockout/tagout (LOTO), calibrated test instruments, nameplate verification, or site electrical safety procedures (OSHA 1910.147 / NFPA 70E).

---

## License

Standalone distribution license attribution for `mira-solvers` is pending final repository owner sign-off.
