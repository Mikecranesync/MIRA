"""Offline coverage for the foreign UNS rehearsal and its human approval boundary."""

import importlib.util
import json
import socket
import subprocess
import sys
from pathlib import Path

import pytest

BENCHMARK = Path(__file__).resolve().parents[1] / "tools" / "benchmarks" / "proveit_messy_uns.py"
SPEC = importlib.util.spec_from_file_location("proveit_messy_uns", BENCHMARK)
harness = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(harness)
FIXTURE_DIR = harness.FIXTURE_DIR
load_fixture = harness.load_fixture
rehearse = harness.rehearse


@pytest.fixture
def exercise(monkeypatch):
    def deny_socket(*_args, **_kwargs):
        pytest.fail("the rehearsal attempted to open a network socket")

    monkeypatch.setattr(socket, "socket", deny_socket)
    return load_fixture(FIXTURE_DIR)


def approve(plant, faults):
    proposal = rehearse(plant, faults)
    return rehearse(plant, faults, approve=proposal["proposal_id"], reviewer="fixture-technician")


def test_discovery_and_proposal_stay_unapproved(exercise):
    plant, faults = exercise
    report = rehearse(plant, faults)
    assert report == rehearse(plant, faults)
    assert report["state"] == "awaiting_approval"
    assert report["diagnoses"] == []
    assert report["read_only"] is True
    assert len(report["discovered"]) == len(report["proposed_map"]) == 15
    assert {tag["source"] for tag in report["discovered"]} == {"plc", "mqtt"}
    mappings = {mapping["tag"]: mapping for mapping in report["proposed_map"]}
    assert mappings["L3_CONV_MTR_FLT_01"]["path"] == (
        "harbor_works/east/assembly/line_3/l3_conv_mtr/fault"
    )
    assert len({mapping["path"] for mapping in mappings.values()}) == 15
    assert {mapping["approval_state"] for mapping in mappings.values()} == {"proposed"}
    assert {len(mapping["path"].split("/")) for mapping in mappings.values()} == {6}


@pytest.mark.parametrize("reviewer", ["", " ", None])
def test_approval_binds_exact_proposal_and_named_reviewer(exercise, reviewer):
    plant, faults = exercise
    old_id = rehearse(plant, faults)["proposal_id"]
    no_actor = rehearse(plant, faults, approve=old_id, reviewer=reviewer)
    assert no_actor["state"] == "approval_rejected" and not no_actor["diagnoses"]
    plant["prefix"]["line"] = "Other Line"
    changed = rehearse(plant, faults, approve=old_id, reviewer="fixture-technician")
    assert changed["state"] == "approval_rejected" and not changed["diagnoses"]
    assert changed["proposal_id"] != old_id
    assert {mapping["approval_state"] for mapping in changed["proposed_map"]} == {"proposed"}


def test_five_diagnoses_cite_actual_fixture_rows_and_observed_tags(exercise):
    plant, faults = exercise
    report = approve(plant, faults)
    assert report == approve(plant, faults)
    assert report["state"] == "passed"
    assert report["reviewer"] == "fixture-technician"
    assert {mapping["approval_state"] for mapping in report["proposed_map"]} == {"verified"}
    codes = set()
    for scenario, result in zip(plant["scenarios"], report["diagnoses"], strict=True):
        expected = scenario["expected"]
        assert result["status"] == "diagnosed"
        assert result["asset"] == expected["asset"]
        assert result["evidence"][0]["tag"] == expected["tag"]
        assert result["code"] == scenario["readings"][expected["tag"]]["value"]
        assert expected["cause"].lower() in result["answer"].lower()
        assert result["groundedness_score"] == 100
        citation = result["citation"]
        assert citation["synthetic"] is True and citation["page"] == 5
        source = (FIXTURE_DIR / citation["file"]).read_text()
        assert f"Fixture page {citation['page']}." in source
        assert f"| {result['code']} |" in source
        codes.add(result["code"])
    assert len(codes) == 5


def test_expected_result_does_not_supply_the_answer(exercise):
    plant, faults = exercise
    earlier = approve(plant, faults)["diagnoses"][0]
    plant["scenarios"][0]["expected"]["cause"] = "unrelated encoder loss"
    report = approve(plant, faults)
    after = report["diagnoses"][0]
    assert after["answer"] == earlier["answer"]
    assert after["groundedness_score"] == 75
    assert report["state"] == "failed"


@pytest.mark.parametrize(
    ("value", "quality", "reason"),
    [("DX-Z9", "good", "fault_not_in_manual"), ("DX-A1", "stale", "fault_reading_not_good")],
)
def test_unverified_fault_data_withholds_answer(exercise, value, quality, reason):
    plant, faults = exercise
    plant["scenarios"][0]["readings"]["L3_CONV_MTR_FLT_01"] = {
        "value": value,
        "quality": quality,
    }
    report = approve(plant, faults)
    assert report["state"] == "failed"
    answer = report["diagnoses"][0]
    assert answer["status"] == "withheld" and answer["reason"] == reason
    assert "answer" not in answer and "citation" not in answer


def test_ambiguous_alarm_and_duplicate_mapping_fail_closed(exercise):
    plant, faults = exercise
    plant["scenarios"][0]["readings"]["P2.LIFT:TripCode"] = {"value": "DX-C3", "quality": "good"}
    assert approve(plant, faults)["diagnoses"][0]["reason"] == "expected_one_active_fault"
    plant["tags"].append({"name": "L3_CONV_MTR:TripCode", "source": "plc", "baseline": "OK"})
    with pytest.raises(ValueError, match="duplicate UNS path"):
        rehearse(plant, faults)


def test_cli_requires_explicit_second_invocation_to_diagnose():
    entry = [sys.executable, "-m", "tools.benchmarks.proveit_messy_uns"]
    cwd = BENCHMARK.parents[2]
    propose = subprocess.run(entry, cwd=cwd, capture_output=True, text=True, check=True)
    first = json.loads(propose.stdout)
    assert first["state"] == "awaiting_approval"
    rejected = subprocess.run(
        [*entry, "--approve", first["proposal_id"]],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )
    assert rejected.returncode == 1
    assert not json.loads(rejected.stdout)["diagnoses"]
    second = subprocess.run(
        [*entry, "--approve", first["proposal_id"], "--reviewer", "fixture-technician"],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads(second.stdout)["state"] == "passed"


def test_colliding_asset_slugs_are_rejected_before_approval(exercise):
    plant, faults = exercise
    plant["assets"]["P2-LIFT"] = "fm_dx4"
    plant["tags"].append({"name": "P2-LIFT/AmpFeedback", "source": "mqtt", "baseline": 1.1})
    with pytest.raises(ValueError, match="conflicting asset identities normalize to p2_lift"):
        rehearse(plant, faults)


def test_negated_or_contradictory_cause_fails_deterministic_check(exercise):
    plant, faults = exercise
    faults[("fm_dx4", "DX-A1")]["cause"] = "No output overcurrent"
    report = approve(plant, faults)
    assert report["diagnoses"][0]["groundedness_score"] == 75
    assert report["state"] == "failed"


def test_missing_or_duplicated_scenarios_fail_rehearsal(exercise):
    plant, faults = exercise
    missing_plant = json.loads(json.dumps(plant))
    missing_plant["scenarios"].pop()
    missing_report = approve(missing_plant, faults)
    assert missing_report["state"] == "failed"
    assert missing_report["missing_scenarios"] == ["wrapper-communications"]

    dup_plant = json.loads(json.dumps(plant))
    dup_plant["scenarios"][-1] = json.loads(json.dumps(dup_plant["scenarios"][0]))
    dup_report = approve(dup_plant, faults)
    assert dup_report["state"] == "failed"
    assert dup_report["duplicate_scenarios"] == ["conveyor-overcurrent"]
    assert dup_report["missing_scenarios"] == ["wrapper-communications"]


def test_relabeled_duplicate_scenario_fails_manifest_check(exercise):
    plant, faults = exercise
    relabeled = json.loads(json.dumps(plant))
    relabeled["scenarios"][-1]["readings"] = json.loads(
        json.dumps(relabeled["scenarios"][0]["readings"])
    )
    relabeled["scenarios"][-1]["expected"] = json.loads(
        json.dumps(relabeled["scenarios"][0]["expected"])
    )
    report = approve(relabeled, faults)
    assert report["state"] == "failed"
    assert report["mismatched_scenarios"] == ["wrapper-communications"]


def test_multi_page_fixture_manual_is_rejected(tmp_path):
    target = tmp_path / "fixture"
    (target / "fm_dx4").mkdir(parents=True)
    (target / "plant.json").write_text((FIXTURE_DIR / "plant.json").read_text(encoding="utf-8"))
    manual = (FIXTURE_DIR / "fm_dx4" / "fault_code_table.md").read_text(encoding="utf-8")
    multi_page = manual.replace("| DX-E5 |", "\nFixture page 6.\n\n| DX-E5 |")
    (target / "fm_dx4" / "fault_code_table.md").write_text(multi_page, encoding="utf-8")
    with pytest.raises(ValueError, match="exactly one page marker"):
        load_fixture(target)


def test_dropped_discovered_tag_rejects_proposal(exercise, monkeypatch):
    plant, faults = exercise
    original_propose = harness._UNS["propose_uns"]

    def drop_current(payload, prefix):
        rows = original_propose(payload, prefix)
        return [row for row in rows if row["tag"] != "L3_CONV_MTR/AmpFeedback"]

    monkeypatch.setitem(harness._UNS, "propose_uns", drop_current)
    with pytest.raises(ValueError, match="L3_CONV_MTR/AmpFeedback"):
        rehearse(plant, faults)


def test_unexpected_scenario_id_is_reported_in_failed_receipt(exercise):
    plant, faults = exercise
    extra = json.loads(json.dumps(plant["scenarios"][0]))
    extra["id"] = "unexpected-extra-scenario"
    plant["scenarios"].append(extra)
    report = approve(plant, faults)
    assert report["state"] == "failed"
    assert report["unexpected_scenarios"] == ["unexpected-extra-scenario"]
