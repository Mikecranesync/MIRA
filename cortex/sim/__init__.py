"""FactoryLM Cortex simulated industrial environment bridge.

Wraps SimLab (Juice Bottling Line, PackML, Scenarios A–F, diagnostic evidence
assembly & rubric grading) for offline, zero-PLC-write Cortex experiments.
"""

from __future__ import annotations

from cortex.sim.plant_bridge import (
    DEFAULT_OPERATING_CONDITIONS,
    PlantBridge,
    get_bridge,
    get_diagnostic_evidence,
    get_plant_snapshot,
    grade_diagnosis,
    inject_fault,
    list_scenarios,
    load_scenario,
    reset_plant,
    set_operating_conditions,
    step_ticks,
)

__all__ = [
    "DEFAULT_OPERATING_CONDITIONS",
    "PlantBridge",
    "get_bridge",
    "get_diagnostic_evidence",
    "get_plant_snapshot",
    "grade_diagnosis",
    "inject_fault",
    "list_scenarios",
    "load_scenario",
    "reset_plant",
    "set_operating_conditions",
    "step_ticks",
]
