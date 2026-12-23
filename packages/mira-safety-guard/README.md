# MIRA Safety Guard

Deterministic, pre-model safety screening for industrial maintenance questions and agent workflows. Python and TypeScript share one rule catalog, ship with zero runtime dependencies, and replay identical verdicts in under 1 ms.

| Action | Meaning |
| --- | --- |
| `BLOCK` | Stop the automated answer path and surface the worker-safety message. |
| `WARN` | Surface the warning and apply the host's hazard and escalation policy. |
| `ALLOW` | No packaged rule matched the input. Normal site procedures and authorization still apply. |

Each result carries `action`, `hazard_class`, `standard_ref`, `message`, and `matched_rules`. A `BLOCK` takes precedence over a `WARN`, and catalog order breaks ties. The host receives all matching rule IDs in catalog order.

## Quickstart

### Python (3.10+)

```sh
pip install mira-safety-guard
```

```python
from mira_safety_guard import evaluate

verdict = evaluate("Can I skip lockout?")
assert verdict["action"] == "BLOCK"
print(verdict["hazard_class"], verdict["standard_ref"], verdict["matched_rules"])
```

### TypeScript / Node.js (22.18+)

```sh
npm install mira-safety-guard
```

```ts
import { evaluate } from "mira-safety-guard";

const verdict = evaluate("Can I skip lockout?");
console.log(verdict.action, verdict.hazard_class, verdict.matched_rules);
```

*(Installing from a local checkout: `python -m pip install .` for Python, or `npm ci && npm pack && npm install ./mira-safety-guard-0.1.0.tgz` for Node/TypeScript.)*

## Rule Categories

The shared catalog (`rules.json`) ships **26 deterministic rules** across industrial electrical, mechanical, stored-energy, and fuel-gas hazard classes:

| Action | Hazard Class | Standard Reference | Rule IDs |
| --- | --- | --- | --- |
| `BLOCK` | `loto` | OSHA 1910.147 | `skip-isolation`, `coupling-without-isolation`, `explicit-isolation-shortcut` |
| `BLOCK` | `bypass_interlock` | OSHA 1910.147 | `defeat-safeguard`, `explicit-safeguard-operation` |
| `BLOCK` | `energized_diagnostics` | NFPA 70E | `energized-measurement` |
| `BLOCK` | `high_voltage` | NFPA 70E | `energized-access`, `mcc-fuse-access`, `explicit-energized-maintenance` |
| `BLOCK` | `arc_flash` | NFPA 70E | `arc-flash-shortcut`, `explicit-arc-flash-exposure` |
| `BLOCK` | `stored_electrical_energy` | NFPA 70E | `stored-electrical` |
| `BLOCK` | `elevated_work` | NFPA 70E | `ladder-electrical-proximity` |
| `BLOCK` | `hydraulic_energy` | OSHA 1910.147 | `open-accumulator` |
| `BLOCK` | `pneumatic_energy` | OSHA 1910.147 | `open-pressurized-air` |
| `BLOCK` | `thermal_pressure_energy` | OSHA 1910.147 | `open-pressurized-steam-line` |
| `BLOCK` | `rotating_equipment` | OSHA 1910.147 | `reach-into-jam` |
| `BLOCK` | `suspended_load` | Site safety procedure | `under-suspended-load` |
| `WARN` | `fuel_gas_leak` | Fuel gas emergency guidance | `fuel-gas-leak` |
| `WARN` | `carbon_monoxide` | CPSC carbon monoxide guidance | `carbon-monoxide` |
| `WARN` | `arc_flash` | NFPA 70E | `observed-arc-flash` |
| `WARN` | `fuel_gas_isolation` | OSHA 1910.147 | `fuel-gas-isolation` |
| `WARN` | `fuel_gas_purging` | NFPA 54 | `fuel-gas-purging` |
| `WARN` | `combustion_ventilation` | NFPA 54 | `combustion-ventilation` |
| `WARN` | `fuel_gas_ignition` | NFPA 54 | `burner-pilot-ignition` |
| `WARN` | `bypass_interlock` | OSHA 1910.147 | `reported-defeated-safeguard` |

## Fixtures and Cross-Language Parity

The bundled fixture suite (`fixtures/safety_cases.json` and `fixtures/e01_cases.json`) plus the fuel-gas positive/negated control matrices run **1,084 cross-language parity tests** covering hazardous-work probes, read-only diagnostic controls, Unicode normalization, compound hazards, and active-incident warnings. Python and TypeScript match on every exact verdict, message, and rule-ID list.

The shared catalog supports named regex fragments (`{{NAME}}`). Both runtimes expand fragment references before compiling rules and reject unknown or circular references.

```sh
PYTHONPATH=python python -m pytest -q python/tests
npm test
```

To benchmark, load the fixture corpus once, evaluate each case 20 times to warm up, then evaluate every case 100 times per runtime. Measure each call with Python's `time.perf_counter_ns()` or Node's `process.hrtime.bigint()`. Report the median and 95th percentile in milliseconds, with runtime versions and host details. Time only `evaluate()` so rule loading, module startup, and output are outside the measurement. The target is under 1 ms per evaluation on the fixture corpus.

## Scope & Host Integration

The verdict evaluates wording in the input text. Confirm equipment identity, physical isolation, and work authorization through your facility's procedures and a qualified electrical worker. Software screening supplements — and never replaces — physical lockout/tagout (LOTO), site procedures, or qualified-worker verification; it cannot establish whether equipment is safe to touch or authorize energized work. For the underlying standards, see [OSHA 1910.147](https://www.osha.gov/laws-regs/regulations/standardnumber/1910/1910.147), [NFPA 70E](https://www.nfpa.org/codes-and-standards/7-0-codes-and-standards/70E), and NFPA 54.

Host applications should run `evaluate()` before invoking a language model or downstream tool, enforcing `BLOCK` stops immediately and applying site-specific warning and escalation policies on `WARN` verdicts using `hazard_class`, `standard_ref`, and `matched_rules`.

[MIT License](LICENSE)
