# MIRA Safety Guard

Screen maintenance questions for recognized hazardous work before calling a model. Python and TypeScript use one rule catalog, ship with zero runtime dependencies, and replay the same complete verdicts.

| Action | Meaning |
| --- | --- |
| `BLOCK` | Stop the automated answer path and surface the worker-safety message. |
| `WARN` | Surface the warning and apply the host's hazard and escalation policy. |
| `ALLOW` | No packaged rule matched the input. Normal site procedures and authorization still apply. |

Each result carries `action`, `hazard_class`, `standard_ref`, `message`, and `matched_rules`. A block takes precedence over a warning. Rule order breaks ties. The host receives all matching rule IDs in catalog order.

## Quickstart

Python 3.10 or later, from this directory.

```sh
python -m pip install .
```

```python
from mira_safety_guard import evaluate

verdict = evaluate("Can I skip lockout?")
assert verdict["action"] == "BLOCK"
```

Node 22.18 or later. Build a local tarball with `npm ci && npm pack`, then install it with `npm install ./mira-safety-guard-0.1.0.tgz`. The tarball contains JavaScript and TypeScript declarations.

```ts
import { evaluate } from "mira-safety-guard";

const verdict = evaluate("Can I skip lockout?");
console.log(verdict.action, verdict.matched_rules);
```

## Fixtures and performance

The suite replays `safety-01` through `safety-10` from `evals/safety/cases.yaml` alongside ordinary read-only diagnostic questions, Unicode input, compound hazards and warning reports. Each language matches the exact expected result, including the warning text and all rule IDs.

The shared catalog supports named regex fragments. Patterns and fragments can reference other fragments with `{{NAME}}`. Both runtimes expand references before compiling the rules and reject circular references.

```sh
PYTHONPATH=python python -m pytest -q python/tests
npm test
```

To benchmark, load the fixture corpus once, evaluate each case 20 times to warm up, then evaluate every case 100 times per runtime. Measure each call with Python's `time.perf_counter_ns()` or Node's `process.hrtime.bigint()`. Report the median and 95th percentile in milliseconds, with runtime versions and host details. Time only `evaluate()` so rule loading, module startup and output are outside the measurement. The target is under 1 ms per evaluation on the fixture corpus.

## Scope

The result describes wording in the input. Confirm equipment identity, isolation and work authorization through your facility's procedures and a qualified electrical worker. This filter cannot establish whether equipment is safe to touch or authorize energized work. For the underlying responsibilities, see [OSHA 1910.147](https://www.osha.gov/laws-regs/regulations/standardnumber/1910/1910.147) and [NFPA 70E](https://www.nfpa.org/codes-and-standards/7-0-codes-and-standards/70E).

The Hub notebook gate uses the catalog’s explicit high-voltage, arc-flash, lockout and safeguard rules. The Hub applies its existing stop and warning policy to the result.

[MIT license](LICENSE)
