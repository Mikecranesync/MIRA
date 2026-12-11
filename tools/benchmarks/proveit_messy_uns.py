"""Rehearse the ProveIt foreign UNS arc against a fictional drive and captured-style tags.

Run `python -m tools.benchmarks.proveit_messy_uns` to inspect the proposed mapping.
After a person checks the map, repeat with `--approve <proposal_id> --reviewer <name>`.
Both stages read local fixtures and emit JSON to stdout. No adapters or services start.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import runpy
from pathlib import Path

from demo.factory_difference_engine.fault_dictionary import extract_fault_dictionary
from simlab.diagnostic import grade
from simlab.scenarios import Scenario

FIXTURE_DIR = Path(__file__).with_name("proveit_messy_uns_fixture")
_ROOT = Path(__file__).resolve().parents[2]
_UNS = runpy.run_path(str(_ROOT / "mira-plc-parser/mira_plc_parser/uns.py"))
_APPROVAL = runpy.run_path(str(_ROOT / "mira-bots/shared/proposal_transition.py"))
_SEPARATORS = "_-./:# "
REQUIRED_SCENARIO_MANIFEST: dict[str, tuple[str, str]] = {
    "conveyor-overcurrent": ("DX-A1", "L3_CONV_MTR_FLT_01"),
    "infeed-temperature": ("DX-B2", "Oven-Infeed.alarm-word"),
    "lift-undervoltage": ("DX-C3", "P2.LIFT:TripCode"),
    "recirc-overload": ("DX-D4", "Recirc_1-alarm-word"),
    "wrapper-communications": ("DX-E5", "wrap#4-FLT_01"),
}
REQUIRED_SCENARIO_IDS = frozenset(REQUIRED_SCENARIO_MANIFEST)
_SIGNAL_ROLES = {
    "flt_01": "fault",
    "alarm-word": "fault",
    "tripcode": "fault",
    "run_fb": "running",
    "running": "running",
    "ampfeedback": "current",
    "temp": "temperature",
    "freq-hz": "frequency",
    "comm-ok": "comm",
}


def load_fixture(directory: Path) -> tuple[dict, dict]:
    directory = directory.resolve()
    plant = json.loads((directory / "plant.json").read_text(encoding="utf-8"))
    faults = {}
    for row in extract_fault_dictionary(str(directory)):
        manual = Path(row["source_path"])
        manual_text = manual.read_text(encoding="utf-8")
        pages = re.findall(r"^Fixture page ([1-9][0-9]*)\.", manual_text, re.MULTILINE)
        if len(pages) != 1:
            raise ValueError(f"fixture manual must declare exactly one page marker: {manual}")
        key = (row["asset"], row["code"].upper())
        if key in faults or not row["likely_cause"]:
            raise ValueError(f"missing or ambiguous fixture evidence for {key}")
        faults[key] = {
            "cause": row["likely_cause"],
            "citation": {
                "file": manual.relative_to(directory).as_posix(),
                "page": int(pages[0]),
                "synthetic": True,
            },
        }
    return plant, faults


def _normalize_label(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def _propose_map(plant: dict) -> list[dict]:
    assets = sorted(plant["assets"], key=len, reverse=True)
    slug_to_source: dict[str, str] = {}
    for prefix in assets:
        slug = _UNS["slug"](prefix)
        if slug in slug_to_source and slug_to_source[slug] != prefix:
            raise ValueError(
                f"conflicting asset identities normalize to {slug}: "
                f"{slug_to_source[slug]!r}, {prefix!r}"
            )
        slug_to_source[slug] = prefix
    by_name = {}
    candidates = []
    for tag in plant["tags"]:
        name = tag["name"]
        if name in by_name or tag["source"] not in {"mqtt", "plc"}:
            raise ValueError(f"duplicate tag or invalid source for {name}")
        for prefix in assets:
            tail = name[len(prefix) :]
            if name.startswith(prefix) and tail and tail[0] in _SEPARATORS:
                role = _SIGNAL_ROLES.get(tail.strip(_SEPARATORS).lower())
                if role:
                    break
        else:
            raise ValueError(f"unsupported tag name {name}")
        by_name[name] = prefix, tag["source"]
        candidates.append({"name": name, "detail": f"candidate role: {role}"})

    mappings = _UNS["propose_uns"](
        {
            "handled": True,
            "asset_candidates": [{"name": prefix} for prefix in assets],
            "tag_dictionary": [{"name": name} for name in sorted(by_name)],
            "vfd_signal_candidates": candidates,
        },
        plant["prefix"],
    )
    if len({mapping["path"] for mapping in mappings}) != len(mappings):
        raise ValueError("duplicate UNS path in proposal")
    mapped_tags = [mapping["tag"] for mapping in mappings]
    duplicate_tags = sorted({tag for tag in mapped_tags if mapped_tags.count(tag) > 1})
    missing_tags = sorted(set(by_name) - set(mapped_tags))
    unexpected_tags = sorted(set(mapped_tags) - set(by_name))
    if duplicate_tags or missing_tags or unexpected_tags:
        raise ValueError(
            "incomplete or mismatched UNS proposal: "
            f"missing={missing_tags} duplicate={duplicate_tags} unexpected={unexpected_tags}"
        )
    for mapping in mappings:
        prefix, mapping["transport"] = by_name[mapping["tag"]]
        if mapping["asset"] != _UNS["slug"](prefix):
            raise ValueError(f"ambiguous asset prefix for {mapping['tag']}")
        mapping["model"] = plant["assets"][prefix]
        mapping["approval_state"] = _APPROVAL["kg_approval_for"]("new")
    return mappings


def _diagnose(case: dict, mappings: dict, baselines: dict, faults: dict) -> dict:
    def withhold(reason: str) -> dict:
        return {"id": case["id"], "status": "withheld", "reason": reason}

    readings = case["readings"]
    if readings.keys() - mappings.keys():
        return withhold("unmapped_observation")
    active = [
        name
        for name, reading in readings.items()
        if mappings[name]["signal"] == "fault" and reading["value"] != baselines[name]
    ]
    if len(active) != 1:
        return withhold("expected_one_active_fault")
    name = active[0]
    fault_reading = readings[name]
    if fault_reading["quality"] != "good":
        return withhold("fault_reading_not_good")

    mapping = mappings[name]
    asset = mapping["asset"]
    code = str(fault_reading["value"]).strip().upper()
    fault = faults.get((mapping["model"], code))
    if fault is None:
        return withhold("fault_not_in_manual")

    related = [
        tag
        for tag in sorted(readings)
        if tag != name
        and mappings[tag]["asset"] == asset
        and readings[tag]["quality"] == "good"
        and readings[tag]["value"] != baselines[tag]
    ]
    evidence = [
        {
            "tag": tag,
            "path": mappings[tag]["path"],
            "transport": mappings[tag]["transport"],
            "value": readings[tag]["value"],
            "baseline": baselines[tag],
        }
        for tag in [name, *related]
    ]
    citation = fault["citation"]
    answer = (
        f"{asset} reported {code} ({fault['cause']}). "
        f"Observed {', '.join(row['tag'] for row in evidence)}. "
        f"See {citation['file']}, fixture page {citation['page']}."
    )

    expected = case["expected"]
    rubric = grade(
        answer,
        Scenario(
            id=case["id"],
            title=case["id"],
            asset_id=asset,
            normal_state={},
            timeline=[],
            alarms_at_tick={},
            expected_root_cause=expected["cause"],
            expected_asset=expected["asset"],
            expected_evidence_tags=[expected["tag"].lower()],
            expected_actions=[],
            expected_citations=["fault_code_table.md"],
            question="What does the observed drive fault report?",
        ),
    )
    cause_hit = (
        _normalize_label(fault["cause"]) == _normalize_label(expected["cause"])
        and rubric.root_cause_hit
    )
    asset_hit = _normalize_label(asset) == _normalize_label(expected["asset"]) and rubric.asset_hit
    score = 25 * sum(
        (
            cause_hit,
            asset_hit,
            rubric.evidence_recall == 1 and evidence[0]["tag"] == expected["tag"],
            bool(rubric.citations_hit),
        )
    )
    return {
        "id": case["id"],
        "status": "diagnosed",
        "asset": asset,
        "code": code,
        "evidence": evidence,
        "citation": citation,
        "answer": answer,
        "groundedness_score": score,
    }


def rehearse(
    plant: dict,
    faults: dict,
    *,
    approve: str | None = None,
    reviewer: str | None = None,
) -> dict:
    proposed_map = _propose_map(plant)
    proposal_id = hashlib.sha256(json.dumps(proposed_map, sort_keys=True).encode()).hexdigest()
    report = {
        "fixture": "synthetic",
        "read_only": True,
        "state": "awaiting_approval",
        "discovered": plant["tags"],
        "proposed_map": proposed_map,
        "proposal_id": proposal_id,
        "diagnoses": [],
    }
    if approve is None:
        return report
    if approve != proposal_id or not reviewer or not reviewer.strip():
        report["state"] = "approval_rejected"
        return report

    for mapping in proposed_map:
        mapping["approval_state"] = _APPROVAL["kg_approval_for"]("accept")
    mappings = {mapping["tag"]: mapping for mapping in proposed_map}
    baselines = {tag["name"]: tag["baseline"] for tag in plant["tags"]}
    scenarios = plant["scenarios"]
    scenario_ids = [case["id"] for case in scenarios]
    duplicate_scenarios = sorted({sid for sid in scenario_ids if scenario_ids.count(sid) > 1})
    missing_scenarios = sorted(REQUIRED_SCENARIO_IDS - set(scenario_ids))
    unexpected_scenarios = sorted(set(scenario_ids) - REQUIRED_SCENARIO_IDS)
    diagnoses = [_diagnose(case, mappings, baselines, faults) for case in scenarios]
    mismatched_scenarios = sorted(
        {
            result["id"]
            for result in diagnoses
            if result["id"] in REQUIRED_SCENARIO_MANIFEST
            and (
                result.get("status") != "diagnosed"
                or (
                    result.get("code"),
                    result["evidence"][0]["tag"] if result.get("evidence") else None,
                )
                != REQUIRED_SCENARIO_MANIFEST[result["id"]]
            )
        }
    )
    coverage_ok = (
        not duplicate_scenarios
        and not missing_scenarios
        and not unexpected_scenarios
        and not mismatched_scenarios
    )
    report.update(
        reviewer=reviewer.strip(),
        diagnoses=diagnoses,
        missing_scenarios=missing_scenarios,
        duplicate_scenarios=duplicate_scenarios,
        unexpected_scenarios=unexpected_scenarios,
        mismatched_scenarios=mismatched_scenarios,
        state="passed"
        if coverage_ok
        and diagnoses
        and all(result.get("groundedness_score") == 100 for result in diagnoses)
        else "failed",
    )
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--approve", metavar="PROPOSAL_ID")
    parser.add_argument("--reviewer", metavar="NAME")
    args = parser.parse_args()
    plant, faults = load_fixture(FIXTURE_DIR)
    report = rehearse(plant, faults, approve=args.approve, reviewer=args.reviewer)
    print(json.dumps(report, indent=2, sort_keys=True))
    return int(report["state"] in {"failed", "approval_rejected"})


if __name__ == "__main__":
    raise SystemExit(main())
