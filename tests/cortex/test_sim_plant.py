"""Offline unit tests for cortex.sim.plant_bridge (SimLab bridge for FactoryLM Cortex)."""

from __future__ import annotations

import concurrent.futures

import pytest

from cortex.sim import (
    DEFAULT_OPERATING_CONDITIONS,
    PlantBridge,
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


@pytest.fixture(autouse=True)
def _clean_singleton() -> None:
    reset_plant()


def test_list_scenarios_returns_all_six_simlab_scenarios() -> None:
    scenarios = list_scenarios()
    assert len(scenarios) == 6
    expected_keys = {"id", "title", "asset_id", "question", "fault_summary"}
    for sc in scenarios:
        assert expected_keys.issubset(sc.keys())
        assert sc["id"]
        assert sc["title"]
        assert sc["asset_id"]
        assert sc["question"]
        assert sc["fault_summary"]

    ids = [sc["id"] for sc in scenarios]
    assert ids == [
        "filler_underfill_low_bowl_pressure",
        "capper_torque_fault",
        "labeler_registration_drift",
        "casepacker_jam_upstream_block",
        "palletizer_unavailable_backup",
        "low_plant_air_multi_machine",
    ]


def test_load_scenario_by_id_and_letter_and_advance_ticks() -> None:
    snap_a = load_scenario("A")
    assert snap_a["scenario_id"] == "filler_underfill_low_bowl_pressure"
    assert snap_a["tick"] == 0
    assert snap_a["packml"]["line_state"] == "execute"

    snap_75 = step_ticks(75)
    assert snap_75["tick"] == 75
    alarm_codes_75 = {a["code"] for a in snap_75["alarms"]}
    assert "F-LOW-BOWL" in alarm_codes_75

    snap_110 = step_ticks(35)
    assert snap_110["tick"] == 110
    alarm_codes_110 = {a["code"] for a in snap_110["alarms"]}
    assert "F-LOW-BOWL" in alarm_codes_110
    assert "F-UNDERFILL" in alarm_codes_110
    assert snap_110["packml"]["states"]["filler01"] == "aborted"

    # Load by full ID resets tick & clears previous scenario
    snap_f = load_scenario("low_plant_air_multi_machine")
    assert snap_f["scenario_id"] == "low_plant_air_multi_machine"
    assert snap_f["tick"] == 0
    snap_f30 = step_ticks(30)
    assert "AS-LOW-PRESS" in {a["code"] for a in snap_f30["alarms"]}

    with pytest.raises(KeyError):
        load_scenario("nonexistent_scenario")

    with pytest.raises(ValueError):
        step_ticks(0)


def test_reset_plant_restores_healthy_baseline() -> None:
    load_scenario("A")
    step_ticks(80)
    set_operating_conditions({"ambient_temp_c": 52.0, "pressure_bar": 3.5})
    inject_fault("filler01", "F0004", severity="high", details="heatsink hot")

    snap = reset_plant()
    assert snap["tick"] == 0
    assert snap["scenario_id"] is None
    assert snap["alarms"] == []
    assert snap["operating_conditions"] == DEFAULT_OPERATING_CONDITIONS
    assert all(node["activated"] is False for node in snap["topology"]["nodes"])


def test_set_operating_conditions_updates_telemetry_and_derived_alarms() -> None:
    snap = set_operating_conditions(
        {
            "line_speed_pct": 125.0,
            "ambient_temp_c": 48.0,
            "supply_voltage_v": 410.0,
            "load_pct": 120.0,
            "pressure_bar": 4.0,
        }
    )
    assert snap["operating_conditions"]["line_speed_pct"] == 125.0
    assert snap["operating_conditions"]["ambient_temp_c"] == 48.0
    assert snap["operating_conditions"]["supply_voltage_v"] == 410.0
    assert snap["operating_conditions"]["load_pct"] == 120.0
    assert snap["operating_conditions"]["pressure_bar"] == 4.0

    assets_by_id = {a["asset_id"]: a for a in snap["assets"]}
    assert assets_by_id["conveyorzone01"]["tags"]["speed_fpm"] == pytest.approx(75.0, rel=1e-2)
    assert assets_by_id["filler01"]["tags"]["vfd_speed_hz"] == pytest.approx(56.25, rel=1e-2)
    assert assets_by_id["airsystem01"]["tags"]["header_pressure_psi"] == pytest.approx(
        4.0 * 14.5038, rel=1e-2
    )
    assert assets_by_id["filler01"]["tags"]["motor_current_amps"] > 12.0

    alarm_codes = {a["code"] for a in snap["alarms"]}
    assert "OP-UNDERVOLT" in alarm_codes
    assert "OP-OVERTEMP" in alarm_codes
    assert "OP-OVERLOAD" in alarm_codes
    assert "OP-OVERSPEED" in alarm_codes
    assert "OP-LOW-PRESSURE" in alarm_codes
    assert "AS-LOW-PRESS" in alarm_codes

    # Restoring normal operating conditions clears derived alarms
    snap_ok = set_operating_conditions(dict(DEFAULT_OPERATING_CONDITIONS))
    assert snap_ok["alarms"] == []

    with pytest.raises(ValueError):
        set_operating_conditions({"unknown_param": 10.0})

    with pytest.raises(ValueError):
        set_operating_conditions({"ambient_temp_c": "not-a-number"})


@pytest.mark.parametrize(
    ("asset_id", "fault_code"),
    [
        ("filler01", "F010"),  # built-in SimLab fault
        ("filler01", "F0004"),  # Siemens inverter overtemperature
        ("filler01", "F0012"),  # Siemens temp signal lost
        ("conveyorzone01", "F07"),  # PowerFlex motor overload
        ("capper01", "E012"),  # OEM drive overcurrent / ground fault
    ],
)
def test_inject_fault_builtin_and_oem_codes(asset_id: str, fault_code: str) -> None:
    snap = inject_fault(asset_id, fault_code, severity="high", details="bench fault test")
    alarm_codes = {a["code"] for a in snap["alarms"]}
    assert f"INJ-{fault_code}" in alarm_codes

    assets_by_id = {a["asset_id"]: a for a in snap["assets"]}
    assert assets_by_id[asset_id]["status"] == "faulted"
    assert fault_code in assets_by_id[asset_id]["active_fault_codes"]
    assert assets_by_id[asset_id]["tags"]["fault_code"] == fault_code
    assert snap["packml"]["states"][asset_id] == "aborted"

    nodes_by_id = {n["id"]: n for n in snap["topology"]["nodes"]}
    assert nodes_by_id[asset_id]["activated"] is True
    assert nodes_by_id[asset_id]["status"] == "faulted"


def test_inject_fault_unknown_asset_raises() -> None:
    with pytest.raises(KeyError):
        inject_fault("ghost_machine99", "F0004")


def test_plant_snapshot_schema_and_topology_structure() -> None:
    load_scenario("D")
    step_ticks(15)
    snap = get_plant_snapshot()

    for key in (
        "tick",
        "scenario_id",
        "packml",
        "operating_conditions",
        "alarms",
        "assets",
        "topology",
    ):
        assert key in snap

    topo = snap["topology"]
    assert "nodes" in topo and "edges" in topo
    assert len(topo["nodes"]) >= 15
    assert len(topo["edges"]) >= 15

    node_types = {n["type"] for n in topo["nodes"]}
    assert {"line", "plc", "vfd", "motor", "sensor", "conveyor", "machine", "utility"}.issubset(
        node_types
    )
    for node in topo["nodes"]:
        assert {"id", "label", "type", "activated", "source", "status"}.issubset(node.keys())
        assert node["source"] == "sim"

    for edge in topo["edges"]:
        assert {"source", "target", "relation", "activated"}.issubset(edge.keys())

    # Scenario D faults casepacker01 and blocks conveyorzone02
    nodes_by_id = {n["id"]: n for n in topo["nodes"]}
    assert nodes_by_id["casepacker01"]["activated"] is True
    assert nodes_by_id["conveyorzone02"]["activated"] is True
    assert nodes_by_id["sensor_photoeye_c2"]["activated"] is True


def test_diagnostic_evidence_and_grade_diagnosis() -> None:
    load_scenario("A")
    step_ticks(110)
    inject_fault("filler01", "F0004", severity="high", details="drive hot")
    set_operating_conditions({"ambient_temp_c": 46.0})

    evidence = get_diagnostic_evidence()
    assert evidence["scenario_id"] == "filler_underfill_low_bowl_pressure"
    assert evidence["asset_id"] == "filler01"
    assert evidence["tick"] == 110
    assert len(evidence["abnormal_tags"]) > 0
    assert any(f["fault_code"] == "F0004" for f in evidence["injected_faults"])
    assert evidence["operating_condition_overrides"]["ambient_temp_c"] == 46.0
    assert "troubleshooting.md" in evidence["candidate_docs"]

    good_reply = (
        "Root cause on filler01 is low filler bowl pressure causing underfill. "
        "Evidence: filler_bowl_pressure dropped, fill_level_oz is low, "
        "underfill_reject_count is rising, and fill_level_variance increased. "
        "Per troubleshooting.md and fault_code_table.md, check compressed-air header "
        "pressure at AirSystem01 and inspect the filler bowl pressure regulator."
    )
    graded_pass = grade_diagnosis(good_reply)
    assert graded_pass["scenario_id"] == "filler_underfill_low_bowl_pressure"
    assert graded_pass["passed"] is True
    assert graded_pass["root_cause_hit"] is True
    assert graded_pass["asset_hit"] is True
    assert graded_pass["evidence_recall"] >= 0.5
    assert graded_pass["score"] > 0.8

    graded_fail = grade_diagnosis("Everything looks fine, try rebooting.")
    assert graded_fail["passed"] is False
    assert graded_fail["root_cause_hit"] is False


def test_evidence_and_grading_without_scenario() -> None:
    reset_plant()
    inject_fault("conveyorzone01", "F07", severity="high", details="jammed belt")
    evidence = get_diagnostic_evidence()
    assert evidence["scenario_id"] is None
    assert evidence["asset_id"] == "conveyorzone01"
    assert any(f["fault_code"] == "F07" for f in evidence["injected_faults"])

    graded = grade_diagnosis("Motor overload F07 on conveyorzone01.")
    assert graded["scenario_id"] is None
    assert graded["passed"] is True


def test_thread_safety_under_concurrent_operations() -> None:
    bridge = PlantBridge(seed=7)
    bridge.load_scenario("F")

    def _worker(idx: int) -> dict:
        if idx % 3 == 0:
            return bridge.step_ticks(2)
        if idx % 3 == 1:
            return bridge.set_operating_conditions({"line_speed_pct": 95.0 + (idx % 10)})
        return bridge.get_plant_snapshot()

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(_worker, range(24)))

    assert len(results) == 24
    final_snap = bridge.get_plant_snapshot()
    assert final_snap["tick"] == 16  # 8 workers called step_ticks(2)
    assert final_snap["scenario_id"] == "low_plant_air_multi_machine"
