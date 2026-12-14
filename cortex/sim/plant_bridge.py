"""Thread-safe simulated industrial plant bridge for FactoryLM Cortex.

Directly reuses ``simlab`` (``SimEngine``, ``simlab.lines.juice_bottling``,
``simlab.scenarios`` A–F, ``simlab.packml``, ``simlab.diagnostic``).
Simulated equipment ONLY — zero real PLC or OT writes.
"""

from __future__ import annotations

import math
import threading
from dataclasses import asdict
from typing import Any, Optional

from simlab.diagnostic import assemble_evidence, grade
from simlab.engine import SimEngine
from simlab.lines.juice_bottling import build_line
from simlab.models import LineModel, ValueType
from simlab.packml import PackMLState, run_state_label
from simlab.scenarios import SCENARIOS, Scenario, get_scenario
from simlab.uns import asset_path, line_path, tag_path

# Canonical scenario ordering (A–F) matching simlab/scenarios.py
_SCENARIO_LETTERS: list[tuple[str, str]] = [
    ("A", "filler_underfill_low_bowl_pressure"),
    ("B", "capper_torque_fault"),
    ("C", "labeler_registration_drift"),
    ("D", "casepacker_jam_upstream_block"),
    ("E", "palletizer_unavailable_backup"),
    ("F", "low_plant_air_multi_machine"),
]

_LETTER_TO_ID: dict[str, str] = {letter: sid for letter, sid in _SCENARIO_LETTERS}
_ID_TO_LETTER: dict[str, str] = {sid: letter for letter, sid in _SCENARIO_LETTERS}

# Healthy baseline operating conditions
DEFAULT_OPERATING_CONDITIONS: dict[str, float] = {
    "line_speed_pct": 100.0,
    "ambient_temp_c": 24.0,
    "supply_voltage_v": 480.0,
    "load_pct": 75.0,
    "pressure_bar": 6.2,
}

# Curated common OEM fault codes (for realistic custom fault injection alongside built-in SimLab codes)
_OEM_FAULT_CATALOG: dict[str, dict[str, Any]] = {
    "F0001": {
        "label": "Overcurrent",
        "description": "VFD output current exceeded hardware trip threshold.",
        "likely_cause": "Mechanical jam, shorted motor cable, or ramp time too short.",
        "motor_current_multiplier": 1.85,
    },
    "F0002": {
        "label": "DC Bus Overvoltage",
        "description": "DC link voltage exceeded upper trip limit.",
        "likely_cause": "Regenerative braking without resistor or high mains supply voltage.",
    },
    "F0003": {
        "label": "DC Bus Undervoltage",
        "description": "DC link voltage dropped below minimum operating limit.",
        "likely_cause": "Mains power dip, phase loss, or loose input contactor.",
    },
    "F0004": {
        "label": "Inverter Overtemperature",
        "description": "VFD heatsink/IGBT temperature exceeded thermal trip limit.",
        "likely_cause": "Blocked cabinet filter, failed cooling fan, or high ambient temperature.",
        "motor_current_multiplier": 1.2,
    },
    "F0011": {
        "label": "Motor Overtemperature / I2t Overload",
        "description": "Motor thermal model exceeded 100% overload limit.",
        "likely_cause": "Excessive mechanical load, stalled shaft, or obstructed motor cooling.",
        "motor_current_multiplier": 1.5,
    },
    "F0012": {
        "label": "Inverter Temperature Signal Lost",
        "description": "Thermal sensor wire break or out-of-range signal on inverter heatsink.",
        "likely_cause": "Open NTC thermistor circuit or internal power-stage board fault.",
    },
    "F07": {
        "label": "Motor Overload (PowerFlex)",
        "description": "Electronic motor overload trip triggered by sustained overcurrent.",
        "likely_cause": "Conveyor/machine binding, excessive load, or incorrect FLA parameter.",
        "motor_current_multiplier": 1.6,
    },
    "E012": {
        "label": "Drive Overcurrent / Ground Fault",
        "description": "Instantaneous overcurrent or earth leakage detected on drive output.",
        "likely_cause": "Motor winding insulation breakdown, wet conduit, or seized mechanical load.",
        "motor_current_multiplier": 1.9,
    },
}

_BAR_TO_PSI: float = 14.5038

_SEVERITY_ALIASES: dict[str, str] = {
    "info": "info",
    "low": "warn",
    "warn": "warn",
    "warning": "warn",
    "medium": "warn",
    "fault": "fault",
    "high": "fault",
    "critical": "critical",
}

_FAULT_SEVERITIES = frozenset({"fault", "critical"})

# Virtual sub-equipment attached to line assets for the topology graph
# (node_id, label, node_type, parent_asset_id, relation)
_SUB_EQUIPMENT_SPEC: list[tuple[str, str, str, str, str]] = [
    ("vfd_conveyor01", "Conveyor 01 VFD", "vfd", "conveyorzone01", "drives"),
    ("motor_conveyor01", "Conveyor 01 Motor", "motor", "conveyorzone01", "drives"),
    ("sensor_photoeye_c1", "Zone 1 Photoeye", "sensor", "conveyorzone01", "monitors"),
    ("sensor_photoeye_c2", "Zone 2 Photoeye", "sensor", "conveyorzone02", "monitors"),
    ("vfd_filler01", "Filler 01 VFD", "vfd", "filler01", "drives"),
    ("motor_filler01", "Filler 01 Drive Motor", "motor", "filler01", "drives"),
    ("sensor_bowl_pressure", "Bowl Pressure Transmitter", "sensor", "filler01", "monitors"),
    ("motor_capper01", "Capper 01 Chuck Motor", "motor", "capper01", "drives"),
    ("sensor_torque_capper01", "Cap Torque Sensor", "sensor", "capper01", "monitors"),
    ("sensor_reg_labeler01", "Registration Eye Sensor", "sensor", "labeler01", "monitors"),
    ("sensor_header_air01", "Header Pressure Sensor", "sensor", "airsystem01", "monitors"),
]

# Utility supply relationships
_UTILITY_EDGES: list[tuple[str, str, str]] = [
    ("airsystem01", "depalletizer01", "supplies_air"),
    ("airsystem01", "filler01", "supplies_air"),
    ("airsystem01", "capper01", "supplies_air"),
    ("airsystem01", "casepacker01", "supplies_air"),
    ("cipskid01", "rinser01", "cip_supply"),
    ("cipskid01", "filler01", "cip_supply"),
]


def _normalize_severity(severity: str) -> str:
    return _SEVERITY_ALIASES.get((severity or "").strip().lower(), "fault")


def _resolve_scenario(scenario_id: str) -> Scenario:
    key = (scenario_id or "").strip()
    if not key:
        raise KeyError("Scenario ID must be non-empty.")
    upper = key.upper()
    if upper in _LETTER_TO_ID:
        return get_scenario(_LETTER_TO_ID[upper])
    return get_scenario(key)


class PlantBridge:
    """Thread-safe controller wrapping ``SimEngine`` for Cortex."""

    def __init__(self, seed: int = 42) -> None:
        self._lock = threading.RLock()
        self._seed = seed
        self._line: LineModel = build_line()
        self._engine: SimEngine = SimEngine(self._line, seed=seed)
        self._scenario: Optional[Scenario] = None
        self._operating_conditions: dict[str, float] = dict(DEFAULT_OPERATING_CONDITIONS)
        self._condition_overrides: dict[str, float] = {}
        self._derived_alarms: list[dict[str, Any]] = []
        self._injected_faults: list[dict[str, Any]] = []

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def list_scenarios(self) -> list[dict[str, Any]]:
        """Return metadata for SimLab scenarios A–F."""
        out: list[dict[str, Any]] = []
        for letter, sid in _SCENARIO_LETTERS:
            sc = SCENARIOS[sid]
            out.append(
                {
                    "id": sc.id,
                    "code": letter,
                    "title": sc.title,
                    "asset_id": sc.asset_id,
                    "question": sc.question,
                    "fault_summary": sc.expected_root_cause,
                }
            )
        return out

    def load_scenario(self, scenario_id: str) -> dict[str, Any]:
        """Load scenario A–F into ``SimEngine`` and return plant snapshot."""
        with self._lock:
            scenario = _resolve_scenario(scenario_id)
            self._reset_unlocked()
            self._scenario = scenario
            self._engine.load_scenario(scenario)
            for asset in self._line.all_assets():
                self._engine._packml[asset.asset_id] = PackMLState.EXECUTE  # noqa: SLF001
            self._engine._update_run_states()  # noqa: SLF001
            self._engine._evaluate_alarms()  # noqa: SLF001
            self._sync_packml_with_alarms_unlocked()
            return self._snapshot_unlocked()

    def reset_plant(self) -> dict[str, Any]:
        """Reset engine, operating conditions, and injected faults to healthy baseline."""
        with self._lock:
            self._reset_unlocked()
            return self._snapshot_unlocked()

    def step_ticks(self, ticks: int = 1) -> dict[str, Any]:
        """Advance simulation by ``ticks`` seconds and return plant snapshot."""
        if not isinstance(ticks, int) or isinstance(ticks, bool) or ticks < 1:
            raise ValueError(f"ticks must be a positive integer, got {ticks!r}")
        with self._lock:
            self._engine.advance(ticks)
            if self._condition_overrides:
                self._apply_operating_conditions_unlocked()
            self._reapply_injected_fault_tags_unlocked()
            self._engine._evaluate_alarms()  # noqa: SLF001
            self._evaluate_condition_alarms_unlocked()
            self._sync_packml_with_alarms_unlocked()
            return self._snapshot_unlocked()

    def set_operating_conditions(self, overrides: dict[str, Any]) -> dict[str, Any]:
        """Apply interactive operating condition overrides and return plant snapshot."""
        if not isinstance(overrides, dict):
            raise ValueError("overrides must be a dict")
        with self._lock:
            changed_keys: set[str] = set()
            for key, raw_val in overrides.items():
                if key not in DEFAULT_OPERATING_CONDITIONS:
                    raise ValueError(
                        f"Unknown operating condition {key!r}. "
                        f"Supported: {sorted(DEFAULT_OPERATING_CONDITIONS)}"
                    )
                if isinstance(raw_val, bool):
                    raise ValueError(f"Operating condition {key!r} must be numeric, got bool")
                try:
                    val = float(raw_val)
                except (TypeError, ValueError) as exc:
                    raise ValueError(
                        f"Operating condition {key!r} must be numeric, got {raw_val!r}"
                    ) from exc
                if not math.isfinite(val):
                    raise ValueError(f"Operating condition {key!r} must be finite, got {val!r}")
                self._operating_conditions[key] = round(val, 4)
                changed_keys.add(key)
                if abs(val - DEFAULT_OPERATING_CONDITIONS[key]) < 1e-9:
                    self._condition_overrides.pop(key, None)
                else:
                    self._condition_overrides[key] = round(val, 4)

            self._apply_operating_conditions_unlocked(changed_keys | set(self._condition_overrides))
            self._engine._evaluate_alarms()  # noqa: SLF001
            self._evaluate_condition_alarms_unlocked()
            self._sync_packml_with_alarms_unlocked()
            return self._snapshot_unlocked()

    def inject_fault(
        self,
        asset_id: str,
        fault_code: str,
        severity: str = "high",
        details: str = "",
    ) -> dict[str, Any]:
        """Inject a built-in SimLab or custom OEM fault onto an asset."""
        norm_code = (fault_code or "").strip().upper()
        if not norm_code:
            raise ValueError("fault_code must be non-empty")
        norm_sev = _normalize_severity(severity)

        with self._lock:
            asset = self._line.asset(asset_id)  # raises KeyError if unknown
            builtin_fc = next(
                (fc for fc in asset.fault_codes if fc.code.upper() == norm_code),
                None,
            )
            oem_fc = _OEM_FAULT_CATALOG.get(norm_code)

            if builtin_fc is not None:
                label = builtin_fc.label
                description = builtin_fc.description
                source_kind = "simlab"
            elif oem_fc is not None:
                label = oem_fc["label"]
                description = oem_fc["description"]
                source_kind = "oem"
            else:
                label = f"Custom Fault {norm_code}"
                description = (
                    details.strip() or f"Injected fault {norm_code} on {asset.display_name}."
                )
                source_kind = "custom"

            msg = f"{asset.display_name}: [{norm_code}] {label}"
            if details.strip():
                msg = f"{msg} — {details.strip()}"

            record: dict[str, Any] = {
                "asset_id": asset.asset_id,
                "code": f"INJ-{norm_code}",
                "fault_code": norm_code,
                "label": label,
                "severity": norm_sev,
                "message": msg,
                "description": description,
                "details": details.strip(),
                "since_tick": self._engine.tick,
                "source": "injected",
                "fault_catalog": source_kind,
            }

            # Replace any existing injected fault with the same (asset_id, fault_code)
            self._injected_faults = [
                f
                for f in self._injected_faults
                if not (f["asset_id"] == asset.asset_id and f["fault_code"] == norm_code)
            ]
            self._injected_faults.append(record)

            self._apply_single_injected_fault_unlocked(asset.asset_id, norm_code, oem_fc)
            self._engine._evaluate_alarms()  # noqa: SLF001
            self._sync_packml_with_alarms_unlocked()
            return self._snapshot_unlocked()

    def get_plant_snapshot(self) -> dict[str, Any]:
        """Return complete simulated plant state + virtual equipment topology."""
        with self._lock:
            return self._snapshot_unlocked()

    def get_diagnostic_evidence(self) -> dict[str, Any]:
        """Wrap ``simlab.diagnostic.assemble_evidence`` plus injected faults & overrides."""
        with self._lock:
            combined_alarms = self._combined_alarms_unlocked()

            if self._scenario is not None:
                pkt = assemble_evidence(self._engine, self._scenario)
                evidence: dict[str, Any] = asdict(pkt)
                evidence["scenario_id"] = self._scenario.id
                evidence["scenario_code"] = _ID_TO_LETTER.get(self._scenario.id)
                evidence["scenario_title"] = self._scenario.title
                evidence["question"] = self._scenario.question
                evidence["active_alarms"] = combined_alarms
            else:
                abnormal_tags = self._scan_all_abnormal_tags_unlocked()
                primary_asset_id = (
                    self._injected_faults[-1]["asset_id"]
                    if self._injected_faults
                    else (
                        combined_alarms[0]["asset_id"]
                        if combined_alarms
                        else self._line.assets[0].asset_id
                    )
                )
                primary_asset = self._line.asset(primary_asset_id)
                evidence = {
                    "scenario_id": None,
                    "scenario_code": None,
                    "scenario_title": None,
                    "question": None,
                    "asset_id": primary_asset_id,
                    "abnormal_tags": abnormal_tags,
                    "active_alarms": combined_alarms,
                    "candidate_docs": list(dict.fromkeys(primary_asset.docs)),
                    "uns_subtree": asset_path(primary_asset_id),
                }

            evidence["tick"] = self._engine.tick
            evidence["injected_faults"] = [dict(f) for f in self._injected_faults]
            evidence["operating_conditions"] = dict(self._operating_conditions)
            evidence["operating_condition_overrides"] = dict(self._condition_overrides)
            return evidence

    def grade_diagnosis(self, answer_text: str) -> dict[str, Any]:
        """Wrap ``simlab.diagnostic.grade`` cleanly against the active scenario."""
        with self._lock:
            if self._scenario is None:
                lower = (answer_text or "").lower()
                injected_assets_hit = [
                    f["asset_id"] for f in self._injected_faults if f["asset_id"].lower() in lower
                ]
                injected_codes_hit = [
                    f["fault_code"]
                    for f in self._injected_faults
                    if f["fault_code"].lower() in lower
                ]
                has_injected = bool(self._injected_faults)
                passed = bool(has_injected and injected_assets_hit and injected_codes_hit)
                return {
                    "scenario_id": None,
                    "root_cause_hit": bool(injected_codes_hit),
                    "asset_hit": bool(injected_assets_hit),
                    "evidence_tags_hit": [],
                    "evidence_recall": 1.0 if passed else 0.0,
                    "citations_hit": [],
                    "actions_hit": [],
                    "passed": passed,
                    "score": 1.0 if passed else 0.0,
                    "detail": (
                        f"injected_fault_check: assets={injected_assets_hit}, codes={injected_codes_hit}"
                        if has_injected
                        else "No scenario loaded"
                    ),
                }

            res = grade(answer_text or "", self._scenario)
            score = round(
                (0.4 if res.root_cause_hit else 0.0)
                + (0.2 if res.asset_hit else 0.0)
                + 0.4 * float(res.evidence_recall),
                4,
            )
            return {
                "scenario_id": self._scenario.id,
                "root_cause_hit": res.root_cause_hit,
                "asset_hit": res.asset_hit,
                "evidence_tags_hit": list(res.evidence_tags_hit),
                "evidence_recall": float(res.evidence_recall),
                "citations_hit": list(res.citations_hit),
                "actions_hit": list(res.actions_hit),
                "passed": bool(res.passed),
                "score": score,
                "detail": res.detail,
            }

    # ------------------------------------------------------------------
    # Internal helpers (caller must hold self._lock)
    # ------------------------------------------------------------------

    def _reset_unlocked(self) -> None:
        self._engine.reset()
        self._scenario = None
        self._operating_conditions = dict(DEFAULT_OPERATING_CONDITIONS)
        self._condition_overrides.clear()
        self._derived_alarms.clear()
        self._injected_faults.clear()

    def _set_tag(self, asset_id: str, tag_name: str, value: Any) -> None:
        key = (asset_id, tag_name)
        if key in self._engine._state:  # noqa: SLF001
            self._engine._state[key] = value  # noqa: SLF001
            self._engine._drift_value[key] = value  # noqa: SLF001

    def _apply_operating_conditions_unlocked(self, keys: Optional[set[str]] = None) -> None:
        active_keys = set(self._condition_overrides) if keys is None else keys
        oc = self._operating_conditions
        speed_factor = oc["line_speed_pct"] / 100.0
        load_factor = oc["load_pct"] / DEFAULT_OPERATING_CONDITIONS["load_pct"]
        volt_factor = DEFAULT_OPERATING_CONDITIONS["supply_voltage_v"] / max(
            oc["supply_voltage_v"], 100.0
        )
        current_scale = load_factor * volt_factor
        temp_delta_c = oc["ambient_temp_c"] - DEFAULT_OPERATING_CONDITIONS["ambient_temp_c"]

        if "line_speed_pct" in active_keys:
            self._set_tag("conveyorzone01", "speed_fpm", round(60.0 * speed_factor, 2))
            self._set_tag("conveyorzone02", "speed_fpm", round(60.0 * speed_factor, 2))
            self._set_tag("filler01", "vfd_speed_hz", round(45.0 * speed_factor, 2))
            self._set_tag(
                "depalletizer01", "bottle_outfeed_rate", max(0, int(round(120 * speed_factor)))
            )
            self._set_tag("filler01", "bottles_per_minute", max(0, int(round(120 * speed_factor))))

        if "load_pct" in active_keys or "supply_voltage_v" in active_keys:
            for aid, base_amps in (
                ("conveyorzone01", 3.2),
                ("conveyorzone02", 3.2),
                ("filler01", 8.5),
                ("capper01", 4.0),
            ):
                self._set_tag(aid, "motor_current_amps", round(base_amps * current_scale, 3))

        if "ambient_temp_c" in active_keys:
            prod_temp_f = round(38.0 + max(0.0, temp_delta_c) * 0.6, 2)
            glue_temp_f = round(325.0 + temp_delta_c * 0.5, 2)
            self._set_tag("filler01", "product_temperature", prod_temp_f)
            self._set_tag("labeler01", "glue_temperature", glue_temp_f)

        if "pressure_bar" in active_keys:
            header_psi = round(oc["pressure_bar"] * _BAR_TO_PSI, 2)
            self._set_tag("airsystem01", "header_pressure_psi", header_psi)
            low_air = oc["pressure_bar"] < 5.0
            self._set_tag("airsystem01", "low_air_alarm", low_air)
            ratio = oc["pressure_bar"] / DEFAULT_OPERATING_CONDITIONS["pressure_bar"]
            self._set_tag("filler01", "filler_bowl_pressure", round(12.0 * ratio, 2))
            self._set_tag("depalletizer01", "vacuum_pressure", round(22.0 * ratio, 2))

    def _evaluate_condition_alarms_unlocked(self) -> None:
        oc = self._operating_conditions
        tick = self._engine.tick
        alarms: list[dict[str, Any]] = []

        if oc["supply_voltage_v"] < 432.0:
            alarms.append(
                {
                    "asset_id": "filler01",
                    "code": "OP-UNDERVOLT",
                    "fault_code": "F0003",
                    "severity": "fault",
                    "message": (
                        f"Supply undervoltage ({oc['supply_voltage_v']:.1f} V < 432 V) "
                        "— VFD DC bus undervoltage risk."
                    ),
                    "since_tick": tick,
                    "source": "operating_conditions",
                }
            )
        elif oc["supply_voltage_v"] > 528.0:
            alarms.append(
                {
                    "asset_id": "filler01",
                    "code": "OP-OVERVOLT",
                    "fault_code": "F0002",
                    "severity": "fault",
                    "message": (
                        f"Supply overvoltage ({oc['supply_voltage_v']:.1f} V > 528 V) "
                        "— VFD DC bus overvoltage trip."
                    ),
                    "since_tick": tick,
                    "source": "operating_conditions",
                }
            )

        if oc["ambient_temp_c"] > 45.0:
            alarms.append(
                {
                    "asset_id": "filler01",
                    "code": "OP-OVERTEMP",
                    "fault_code": "F0004",
                    "severity": "fault",
                    "message": (
                        f"High ambient temperature ({oc['ambient_temp_c']:.1f} °C > 45 °C) "
                        "— inverter overtemperature alarm."
                    ),
                    "since_tick": tick,
                    "source": "operating_conditions",
                }
            )
        elif oc["ambient_temp_c"] > 40.0:
            alarms.append(
                {
                    "asset_id": "filler01",
                    "code": "OP-HIGH-TEMP",
                    "severity": "warn",
                    "message": (
                        f"Elevated ambient temperature ({oc['ambient_temp_c']:.1f} °C > 40 °C) "
                        "— monitor drive cooling."
                    ),
                    "since_tick": tick,
                    "source": "operating_conditions",
                }
            )

        if oc["load_pct"] > 110.0:
            alarms.append(
                {
                    "asset_id": "conveyorzone01",
                    "code": "OP-OVERLOAD",
                    "fault_code": "F0011",
                    "severity": "fault",
                    "message": (
                        f"Mechanical overload ({oc['load_pct']:.1f}% > 110%) "
                        "— motor I2t overload alarm."
                    ),
                    "since_tick": tick,
                    "source": "operating_conditions",
                }
            )
        elif oc["load_pct"] > 100.0:
            alarms.append(
                {
                    "asset_id": "conveyorzone01",
                    "code": "OP-HIGH-LOAD",
                    "severity": "warn",
                    "message": f"High motor load ({oc['load_pct']:.1f}% > 100%).",
                    "since_tick": tick,
                    "source": "operating_conditions",
                }
            )

        if oc["line_speed_pct"] > 115.0:
            alarms.append(
                {
                    "asset_id": "conveyorzone01",
                    "code": "OP-OVERSPEED",
                    "severity": "warn",
                    "message": (
                        f"Line overspeed ({oc['line_speed_pct']:.1f}% > 115%) "
                        "— container stability risk."
                    ),
                    "since_tick": tick,
                    "source": "operating_conditions",
                }
            )

        if oc["pressure_bar"] < 5.0:
            alarms.append(
                {
                    "asset_id": "airsystem01",
                    "code": "OP-LOW-PRESSURE",
                    "fault_code": "AS001",
                    "severity": "critical",
                    "message": (
                        f"Plant air header pressure critically low "
                        f"({oc['pressure_bar']:.2f} bar / {oc['pressure_bar'] * _BAR_TO_PSI:.1f} psi)."
                    ),
                    "since_tick": tick,
                    "source": "operating_conditions",
                }
            )
        elif oc["pressure_bar"] > 8.5:
            alarms.append(
                {
                    "asset_id": "airsystem01",
                    "code": "OP-OVERPRESSURE",
                    "severity": "fault",
                    "message": (
                        f"Plant air header overpressure ({oc['pressure_bar']:.2f} bar > 8.5 bar)."
                    ),
                    "since_tick": tick,
                    "source": "operating_conditions",
                }
            )

        self._derived_alarms = alarms

    def _apply_single_injected_fault_unlocked(
        self,
        asset_id: str,
        fault_code: str,
        oem_fc: Optional[dict[str, Any]],
    ) -> None:
        asset = self._line.asset(asset_id)
        if "fault_code" in asset.tags:
            self._set_tag(asset_id, "fault_code", fault_code)
        if oem_fc and "motor_current_multiplier" in oem_fc and "motor_current_amps" in asset.tags:
            base = float(asset.tags["motor_current_amps"].default)
            self._set_tag(
                asset_id,
                "motor_current_amps",
                round(base * float(oem_fc["motor_current_multiplier"]), 3),
            )
        if fault_code in ("CP001", "CA002", "PA002", "D003") and "jam_detected" in asset.tags:
            self._set_tag(asset_id, "jam_detected", True)
        if fault_code == "AS001" and "low_air_alarm" in asset.tags:
            self._set_tag(asset_id, "low_air_alarm", True)
            self._set_tag(asset_id, "header_pressure_psi", 52.0)

    def _reapply_injected_fault_tags_unlocked(self) -> None:
        for rec in self._injected_faults:
            oem_fc = _OEM_FAULT_CATALOG.get(rec["fault_code"])
            self._apply_single_injected_fault_unlocked(rec["asset_id"], rec["fault_code"], oem_fc)

    def _combined_alarms_unlocked(self) -> list[dict[str, Any]]:
        alarms: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()
        for al in self._engine.active_alarms():
            entry = dict(al)
            entry.setdefault("source", "simlab")
            key = (entry["asset_id"], entry["code"])
            if key not in seen:
                seen.add(key)
                alarms.append(entry)
        for al in self._derived_alarms:
            key = (al["asset_id"], al["code"])
            if key not in seen:
                seen.add(key)
                alarms.append(dict(al))
        for rec in self._injected_faults:
            key = (rec["asset_id"], rec["code"])
            if key not in seen:
                seen.add(key)
                alarms.append(dict(rec))
        return alarms

    def _sync_packml_with_alarms_unlocked(self) -> None:
        alarms = self._combined_alarms_unlocked()
        faulted_assets = {a["asset_id"] for a in alarms if a.get("severity") in _FAULT_SEVERITIES}
        warned_assets = {
            a["asset_id"] for a in alarms if a.get("severity") not in _FAULT_SEVERITIES
        }
        for asset in self._line.all_assets():
            aid = asset.asset_id
            if aid in faulted_assets:
                self._engine._packml[aid] = PackMLState.ABORTED  # noqa: SLF001
            elif aid in warned_assets and self._engine._packml.get(aid) == PackMLState.ABORTED:  # noqa: SLF001
                self._engine._packml[aid] = PackMLState.HELD  # noqa: SLF001
            elif self._scenario is not None and aid not in faulted_assets:
                self._engine._packml[aid] = PackMLState.EXECUTE  # noqa: SLF001
            elif self._scenario is None and aid not in faulted_assets:
                self._engine._packml[aid] = asset.packml_default  # noqa: SLF001
        self._engine._update_run_states()  # noqa: SLF001

    def _scan_all_abnormal_tags_unlocked(self) -> list[dict[str, Any]]:
        snap = self._engine.snapshot_dict()
        abnormal: list[dict[str, Any]] = []
        for asset in self._line.all_assets():
            for tag_name, tag_def in asset.tags.items():
                uns = tag_path(asset.asset_id, tag_def.category.value, tag_name)
                current = snap.get(uns)
                baseline = tag_def.default
                if current is None:
                    continue
                if tag_def.value_type is ValueType.BOOL:
                    if current != baseline:
                        abnormal.append(
                            {
                                "uns_path": uns,
                                "value": current,
                                "baseline": baseline,
                                "delta": None,
                                "why": f"{tag_name} is {current!r} (baseline: {baseline!r})",
                            }
                        )
                elif tag_def.value_type is ValueType.STRING:
                    if current != baseline and str(current).strip():
                        abnormal.append(
                            {
                                "uns_path": uns,
                                "value": current,
                                "baseline": baseline,
                                "delta": None,
                                "why": f"{tag_name} is {current!r} (baseline: {baseline!r})",
                            }
                        )
                elif tag_def.value_type in (ValueType.FLOAT, ValueType.INT):
                    try:
                        delta = round(float(current) - float(baseline), 4)
                    except (TypeError, ValueError):
                        continue
                    if baseline == 0:
                        if abs(delta) > 0.5:
                            abnormal.append(
                                {
                                    "uns_path": uns,
                                    "value": current,
                                    "baseline": baseline,
                                    "delta": delta,
                                    "why": f"{tag_name} = {current} (baseline 0, delta {delta:+.3f})",
                                }
                            )
                    else:
                        pct = abs(delta / float(baseline))
                        if pct > 0.10:
                            direction = "high" if delta > 0 else "low"
                            abnormal.append(
                                {
                                    "uns_path": uns,
                                    "value": current,
                                    "baseline": baseline,
                                    "delta": delta,
                                    "why": (
                                        f"{tag_name} is {current} "
                                        f"({pct * 100:.0f}% {direction} of baseline {baseline})"
                                    ),
                                }
                            )
        return abnormal

    def _build_topology_unlocked(
        self,
        asset_status: dict[str, str],
    ) -> dict[str, list[dict[str, Any]]]:
        any_faulted = any(st == "faulted" for st in asset_status.values())
        any_warn = any(st == "warning" for st in asset_status.values())
        line_status = "faulted" if any_faulted else ("warning" if any_warn else "healthy")
        line_activated = line_status != "healthy"

        nodes: list[dict[str, Any]] = [
            {
                "id": self._line.line_id,
                "label": f"{self._line.display_name} — Juice Bottling",
                "type": "line",
                "activated": line_activated,
                "source": "sim",
                "status": line_status,
            },
            {
                "id": "plc_line01",
                "label": "Line 01 Main PLC",
                "type": "plc",
                "activated": line_activated,
                "source": "sim",
                "status": line_status,
            },
        ]
        edges: list[dict[str, Any]] = [
            {
                "source": self._line.line_id,
                "target": "plc_line01",
                "relation": "controlled_by",
                "activated": line_activated,
            }
        ]

        # Asset nodes
        for asset in self._line.assets:
            st = asset_status[asset.asset_id]
            act = st != "healthy"
            node_type = "conveyor" if "conveyor" in asset.asset_type else "machine"
            nodes.append(
                {
                    "id": asset.asset_id,
                    "label": asset.display_name,
                    "type": node_type,
                    "activated": act,
                    "source": "sim",
                    "status": st,
                }
            )
            edges.append(
                {
                    "source": "plc_line01",
                    "target": asset.asset_id,
                    "relation": "controls",
                    "activated": act,
                }
            )

        # Process flow edges (infeed -> outfeed)
        process_assets = self._line.assets
        for i in range(len(process_assets) - 1):
            src = process_assets[i].asset_id
            dst = process_assets[i + 1].asset_id
            edges.append(
                {
                    "source": src,
                    "target": dst,
                    "relation": "feeds",
                    "activated": asset_status[src] != "healthy" or asset_status[dst] != "healthy",
                }
            )

        # Utility nodes & edges
        for util in self._line.utilities:
            st = asset_status[util.asset_id]
            act = st != "healthy"
            nodes.append(
                {
                    "id": util.asset_id,
                    "label": util.display_name,
                    "type": "utility",
                    "activated": act,
                    "source": "sim",
                    "status": st,
                }
            )
            edges.append(
                {
                    "source": self._line.line_id,
                    "target": util.asset_id,
                    "relation": "contains",
                    "activated": act,
                }
            )

        for src, dst, rel in _UTILITY_EDGES:
            edges.append(
                {
                    "source": src,
                    "target": dst,
                    "relation": rel,
                    "activated": asset_status.get(src, "healthy") != "healthy"
                    or asset_status.get(dst, "healthy") != "healthy",
                }
            )

        # Virtual VFD / Motor / Sensor sub-equipment nodes
        for node_id, label, node_type, parent_id, rel in _SUB_EQUIPMENT_SPEC:
            parent_st = asset_status.get(parent_id, "healthy")
            parent_act = parent_st != "healthy"
            nodes.append(
                {
                    "id": node_id,
                    "label": label,
                    "type": node_type,
                    "activated": parent_act,
                    "source": "sim",
                    "status": parent_st,
                }
            )
            edges.append(
                {
                    "source": node_id if rel in ("drives", "monitors") else parent_id,
                    "target": parent_id if rel in ("drives", "monitors") else node_id,
                    "relation": rel,
                    "activated": parent_act,
                }
            )

        return {"nodes": nodes, "edges": edges}

    def _snapshot_unlocked(self) -> dict[str, Any]:
        alarms = self._combined_alarms_unlocked()
        alarms_by_asset: dict[str, list[dict[str, Any]]] = {}
        for al in alarms:
            alarms_by_asset.setdefault(al["asset_id"], []).append(al)

        assets_payload: list[dict[str, Any]] = []
        asset_status: dict[str, str] = {}
        packml_states: dict[str, str] = {}
        packml_labels: dict[str, str] = {}
        packml_counts: dict[str, int] = {}

        for asset in self._line.all_assets():
            aid = asset.asset_id
            asset_alarms = alarms_by_asset.get(aid, [])
            if any(a.get("severity") in _FAULT_SEVERITIES for a in asset_alarms):
                status = "faulted"
            elif asset_alarms:
                status = "warning"
            else:
                status = "healthy"
            asset_status[aid] = status

            pstate = self._engine._packml.get(aid, asset.packml_default)  # noqa: SLF001
            packml_states[aid] = pstate.value
            packml_labels[aid] = run_state_label(pstate)
            packml_counts[pstate.value] = packml_counts.get(pstate.value, 0) + 1

            tags_dict = {
                tag_name: self._engine._state[(aid, tag_name)]  # noqa: SLF001
                for tag_name in asset.tags
            }
            active_fault_codes: list[str] = []
            fc_tag = tags_dict.get("fault_code")
            if isinstance(fc_tag, str) and fc_tag.strip():
                active_fault_codes.append(fc_tag.strip())
            for a in asset_alarms:
                code = a.get("fault_code")
                if code and code not in active_fault_codes:
                    active_fault_codes.append(code)

            assets_payload.append(
                {
                    "asset_id": aid,
                    "display_name": asset.display_name,
                    "asset_type": asset.asset_type,
                    "uns_path": asset_path(aid),
                    "packml_state": pstate.value,
                    "run_state": run_state_label(pstate),
                    "status": status,
                    "active_fault_codes": active_fault_codes,
                    "alarm_count": len(asset_alarms),
                    "tags": tags_dict,
                }
            )

        if any(s == PackMLState.ABORTED.value for s in packml_states.values()):
            line_packml = PackMLState.ABORTED.value
        elif any(s == PackMLState.EXECUTE.value for s in packml_states.values()):
            line_packml = PackMLState.EXECUTE.value
        elif any(s == PackMLState.HELD.value for s in packml_states.values()):
            line_packml = PackMLState.HELD.value
        else:
            line_packml = PackMLState.IDLE.value

        return {
            "tick": self._engine.tick,
            "scenario_id": self._scenario.id if self._scenario else None,
            "line_uns_path": line_path(),
            "simulated": True,
            "packml": {
                "line_state": line_packml,
                "line_label": run_state_label(PackMLState(line_packml)),
                "states": packml_states,
                "labels": packml_labels,
                "counts": packml_counts,
            },
            "operating_conditions": dict(self._operating_conditions),
            "alarms": alarms,
            "assets": assets_payload,
            "topology": self._build_topology_unlocked(asset_status),
        }


# ---------------------------------------------------------------------------
# Module-level singleton & public functions consumed by cortex/engine/server.py
# ---------------------------------------------------------------------------

_DEFAULT_BRIDGE = PlantBridge()


def get_bridge() -> PlantBridge:
    """Return the module-level thread-safe ``PlantBridge`` singleton."""
    return _DEFAULT_BRIDGE


def list_scenarios() -> list[dict[str, Any]]:
    return _DEFAULT_BRIDGE.list_scenarios()


def load_scenario(scenario_id: str) -> dict[str, Any]:
    return _DEFAULT_BRIDGE.load_scenario(scenario_id)


def reset_plant() -> dict[str, Any]:
    return _DEFAULT_BRIDGE.reset_plant()


def step_ticks(ticks: int = 1) -> dict[str, Any]:
    return _DEFAULT_BRIDGE.step_ticks(ticks)


def set_operating_conditions(overrides: dict[str, Any]) -> dict[str, Any]:
    return _DEFAULT_BRIDGE.set_operating_conditions(overrides)


def inject_fault(
    asset_id: str,
    fault_code: str,
    severity: str = "high",
    details: str = "",
) -> dict[str, Any]:
    return _DEFAULT_BRIDGE.inject_fault(
        asset_id=asset_id,
        fault_code=fault_code,
        severity=severity,
        details=details,
    )


def get_plant_snapshot() -> dict[str, Any]:
    return _DEFAULT_BRIDGE.get_plant_snapshot()


def get_diagnostic_evidence() -> dict[str, Any]:
    return _DEFAULT_BRIDGE.get_diagnostic_evidence()


def grade_diagnosis(answer_text: str) -> dict[str, Any]:
    return _DEFAULT_BRIDGE.grade_diagnosis(answer_text)
