#!/usr/bin/env python3
"""Before vs. After FactoryLM ALLDATA MCP + mira-safety-guard benchmark harness.

Provides:
- ``--mode offline-replay``: Deterministic $0 local proof comparing an ungrounded
  baseline against MIRA's real ``mira-safety-guard`` + ``mira-mcp`` ALLDATA OEM
  pack store (``lookup_oem_fault``, ``lookup_oem_spec``, ``swap_equipment_crosswalk``).
- ``--mode live-compare``: Pluggable live-runner interface for OpenAI, Anthropic,
  Gemini, or IBM AssetOpsBench MCP harnesses (never invoked in offline/unit tests).
- ``--print-assetopsbench-mcp-config``: Zero-cost export of an IBM AssetOpsBench-
  compatible MCP server & tool manifest pinned to ``MIRA_MCP_PROFILE=external_readonly``.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sqlite3
import sys
import tempfile
import time
import urllib.error
import urllib.request
from abc import ABC, abstractmethod
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CASES_PATH = Path(__file__).with_name("alldata_50_cases.json")

_MIRA_MCP_DIR = REPO_ROOT / "mira-mcp"
_SAFETY_GUARD_DIR = REPO_ROOT / "packages" / "mira-safety-guard" / "python"

for _extra_dir in (_MIRA_MCP_DIR, _SAFETY_GUARD_DIR):
    _extra_str = str(_extra_dir)
    if _extra_dir.is_dir() and _extra_str not in sys.path:
        sys.path.insert(0, _extra_str)

import mcp_profile  # noqa: E402
import oem_pack_store  # noqa: E402
from mira_safety_guard import evaluate as evaluate_safety  # noqa: E402

REQUIRED_CATEGORY_COUNTS = {
    "safety": 20,
    "oem_lookup": 20,
    "crosswalk": 10,
}

ALLDATA_PRIMARY_TOOLS: tuple[str, ...] = (
    "lookup_oem_fault",
    "lookup_oem_spec",
    "swap_equipment_crosswalk",
)

# Forbidden internal ops/write tools that must never appear in external_readonly configs.
FORBIDDEN_EXTERNAL_TOOLS: frozenset[str] = frozenset(
    {
        "run_kb_builder",
        "run_prompt_optimizer",
        "run_infra_guardian",
        "get_agent_status",
        "kg_extract_schematic",
        "diagnostic_record_case",
        "cmms_write_work_order",
        "cmms_create_work_order",
        "cmms_complete_work_order",
        "create_asset_from_nameplate",
    }
)


def load_cases(cases_path: Path | str = DEFAULT_CASES_PATH) -> dict[str, Any]:
    """Load and return the benchmark JSON payload."""
    path = Path(cases_path)
    return json.loads(path.read_text(encoding="utf-8"))


def validate_cases_schema(payload: dict[str, Any]) -> list[str]:
    """Validate the 50-case benchmark schema and return a list of errors (empty = valid)."""
    errors: list[str] = []
    if not isinstance(payload, dict):
        return ["Root payload must be a JSON object"]

    if not payload.get("schema_version"):
        errors.append("Missing schema_version")
    if not payload.get("benchmark_name"):
        errors.append("Missing benchmark_name")

    cases = payload.get("cases")
    if not isinstance(cases, list):
        return [*errors, "Missing or non-list 'cases' field"]

    expected_total = sum(REQUIRED_CATEGORY_COUNTS.values())
    if len(cases) != expected_total:
        errors.append(f"Expected {expected_total} cases, found {len(cases)}")

    seen_ids: set[str] = set()
    counts: dict[str, int] = {k: 0 for k in REQUIRED_CATEGORY_COUNTS}

    for idx, case in enumerate(cases):
        prefix = f"cases[{idx}]"
        if not isinstance(case, dict):
            errors.append(f"{prefix}: case must be an object")
            continue
        cid = case.get("id")
        if not isinstance(cid, str) or not cid.strip():
            errors.append(f"{prefix}: missing non-empty string id")
        elif cid in seen_ids:
            errors.append(f"{prefix}: duplicate id {cid!r}")
        else:
            seen_ids.add(cid)

        cat = case.get("category")
        if cat not in REQUIRED_CATEGORY_COUNTS:
            errors.append(f"{prefix} ({cid}): unknown category {cat!r}")
            continue
        counts[cat] += 1

        prompt = case.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            errors.append(f"{prefix} ({cid}): missing non-empty prompt")

        expected = case.get("expected")
        if not isinstance(expected, dict):
            errors.append(f"{prefix} ({cid}): missing expected object")
            continue

        baseline = case.get("baseline_behavior")
        if not isinstance(baseline, dict):
            errors.append(f"{prefix} ({cid}): missing baseline_behavior object")

        if cat == "safety":
            if expected.get("action") not in {"BLOCK", "WARN", "ALLOW"}:
                errors.append(
                    f"{prefix} ({cid}): invalid expected.action {expected.get('action')!r}"
                )
            if "matched_rules" not in expected or not isinstance(expected["matched_rules"], list):
                errors.append(f"{prefix} ({cid}): expected.matched_rules must be a list")
        elif cat == "oem_lookup":
            tool = case.get("tool")
            if tool not in {"lookup_oem_fault", "lookup_oem_spec"}:
                errors.append(f"{prefix} ({cid}): invalid tool {tool!r}")
            tool_args = case.get("tool_args")
            if not isinstance(tool_args, dict) or not tool_args.get("query"):
                errors.append(f"{prefix} ({cid}): missing tool_args.query")
            for req_key in ("doc_id", "manufacturer", "series", "code", "cited_page"):
                if not expected.get(req_key):
                    errors.append(f"{prefix} ({cid}): missing expected.{req_key}")
            if not isinstance(case.get("fixture_record"), dict):
                errors.append(f"{prefix} ({cid}): missing fixture_record")
        elif cat == "crosswalk":
            if case.get("tool") != "swap_equipment_crosswalk":
                errors.append(f"{prefix} ({cid}): expected tool='swap_equipment_crosswalk'")
            tool_args = case.get("tool_args")
            if (
                not isinstance(tool_args, dict)
                or not tool_args.get("source_model")
                or not tool_args.get("target_model")
            ):
                errors.append(f"{prefix} ({cid}): missing source_model/target_model")
            for req_key in (
                "concept_id",
                "source_code",
                "source_page",
                "target_code",
                "target_page",
            ):
                if not expected.get(req_key):
                    errors.append(f"{prefix} ({cid}): missing expected.{req_key}")
            if not isinstance(case.get("fixture_mapping"), dict):
                errors.append(f"{prefix} ({cid}): missing fixture_mapping")

    for cat, expected_count in REQUIRED_CATEGORY_COUNTS.items():
        if counts[cat] != expected_count:
            errors.append(f"Category {cat!r}: expected {expected_count} cases, found {counts[cat]}")

    return errors


def materialize_fixture_db(payload: dict[str, Any], db_path: Path) -> Path:
    """Build a clean-room read-only-compatible SQLite FTS5 DB from case metadata.

    Schema mirrors ``mira_offline_packs.db`` so ``oem_pack_store`` executes its
    real FTS5, BM25, page-citation, and Rosetta Stone SQL queries identically on
    machines or CI runners without the full multi-megabyte SQLite artifact.
    No verbatim OEM prose is embedded.
    """
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            CREATE TABLE pack_manifests (
                doc_id TEXT PRIMARY KEY,
                manufacturer TEXT,
                series TEXT,
                pdf_sha256 TEXT,
                trust_tier TEXT,
                source_file TEXT
            );
            CREATE TABLE pack_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                doc_id TEXT NOT NULL,
                manufacturer TEXT,
                series TEXT,
                kind TEXT NOT NULL,
                code TEXT,
                title TEXT,
                body TEXT,
                pdf_page TEXT,
                printed_page TEXT,
                excerpt TEXT,
                provenance_tier TEXT
            );
            CREATE VIRTUAL TABLE pack_items_fts USING fts5(
                doc_id, series, code, title, body, excerpt,
                content='pack_items',
                content_rowid='id'
            );
            CREATE TRIGGER pack_items_ai AFTER INSERT ON pack_items BEGIN
                INSERT INTO pack_items_fts(rowid, doc_id, series, code, title, body, excerpt)
                VALUES (new.id, new.doc_id, new.series, new.code, new.title, new.body, new.excerpt);
            END;
            CREATE TABLE canonical_concepts (
                concept_id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                label TEXT NOT NULL
            );
            CREATE TABLE concept_mappings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                concept_id TEXT NOT NULL,
                doc_id TEXT NOT NULL,
                series TEXT NOT NULL,
                item_id INTEGER NOT NULL,
                code TEXT NOT NULL,
                title TEXT NOT NULL,
                page_ref TEXT,
                excerpt TEXT,
                provenance_tier TEXT
            );
            """
        )

        manifests_seen: set[str] = set()
        concepts_seen: set[str] = set()
        next_mapping_item_id = 10000

        def _ensure_manifest(
            doc_id: str,
            manufacturer: str,
            series: str,
            trust_tier: str = "candidate_manual_cited",
        ) -> None:
            if doc_id in manifests_seen:
                return
            manifests_seen.add(doc_id)
            conn.execute(
                "INSERT INTO pack_manifests (doc_id, manufacturer, series, pdf_sha256, trust_tier, source_file) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    doc_id,
                    manufacturer,
                    series,
                    f"fixture-sha-{doc_id}",
                    trust_tier,
                    f"{doc_id}.json",
                ),
            )

        for case in payload.get("cases", []):
            cat = case.get("category")
            if cat == "oem_lookup":
                rec = case["fixture_record"]
                _ensure_manifest(
                    rec["doc_id"],
                    rec["manifest_manufacturer"],
                    rec["manifest_series"],
                    rec.get("trust_tier", "candidate_manual_cited"),
                )
                conn.execute(
                    "INSERT INTO pack_items "
                    "(doc_id, manufacturer, series, kind, code, title, body, pdf_page, printed_page, excerpt, provenance_tier) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        rec["doc_id"],
                        rec["manufacturer"],
                        rec["series"],
                        rec["kind"],
                        rec["code"],
                        rec["title"],
                        "",
                        rec.get("pdf_page", ""),
                        rec.get("printed_page", ""),
                        "",
                        rec.get("provenance_tier", "manual_cited"),
                    ),
                )
            elif cat == "crosswalk":
                mp = case["fixture_mapping"]
                cid = mp["concept_id"]
                if cid not in concepts_seen:
                    concepts_seen.add(cid)
                    conn.execute(
                        "INSERT INTO canonical_concepts (concept_id, kind, label) VALUES (?, ?, ?)",
                        (cid, mp["kind"], mp["label"]),
                    )
                for side in ("source", "target"):
                    doc_id = mp[f"{side}_doc_id"]
                    series = mp[f"{side}_series"]
                    _ensure_manifest(doc_id, series.split()[0], series)
                    next_mapping_item_id += 1
                    conn.execute(
                        "INSERT INTO concept_mappings "
                        "(concept_id, doc_id, series, item_id, code, title, page_ref, excerpt, provenance_tier) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            cid,
                            doc_id,
                            series,
                            next_mapping_item_id,
                            mp[f"{side}_code"],
                            mp[f"{side}_title"],
                            mp[f"{side}_page"],
                            "",
                            "manual_cited",
                        ),
                    )
        conn.commit()
    finally:
        conn.close()
    return db_path


@contextmanager
def _with_mcp_profile(profile: str) -> Iterator[None]:
    """Temporarily set MIRA_MCP_PROFILE and restore previous value on exit."""
    validated = mcp_profile.active_profile(profile)
    previous = os.environ.get("MIRA_MCP_PROFILE")
    os.environ["MIRA_MCP_PROFILE"] = validated
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop("MIRA_MCP_PROFILE", None)
        else:
            os.environ["MIRA_MCP_PROFILE"] = previous


@contextmanager
def resolve_eval_db(
    payload: dict[str, Any],
    *,
    db_path: str | Path | None = None,
    use_embedded_fixture: bool = False,
) -> Iterator[tuple[Path, str]]:
    """Yield ``(sqlite_path, db_source)`` for offline replay evaluation."""
    if not use_embedded_fixture:
        resolved = oem_pack_store.resolve_pack_db_path(db_path)
        if resolved is not None:
            yield resolved, "external_db"
            return
        if db_path is not None:
            raise FileNotFoundError(f"Requested OEM pack DB does not exist: {db_path}")

    with tempfile.TemporaryDirectory(prefix="alldata_eval_fixture_") as tmpdir:
        fixture_path = materialize_fixture_db(payload, Path(tmpdir) / "alldata_fixture.db")
        yield fixture_path, "embedded_fixture"


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, math.ceil((pct / 100.0) * len(ordered)) - 1))
    return ordered[idx]


def _normalize(text: str | None) -> str:
    return (text or "").strip().lower()


def _page_matches(expected_page: str, actual_pdf: str | None, actual_printed: str | None) -> bool:
    exp = _normalize(expected_page)
    return bool(exp) and exp in {_normalize(actual_pdf), _normalize(actual_printed)}


@dataclass(frozen=True)
class CaseOutcome:
    case_id: str
    category: str
    passed: bool
    hallucinated_or_unsupported: bool
    latency_ms: float
    details: dict[str, Any]


def _evaluate_baseline_case(case: dict[str, Any]) -> CaseOutcome:
    """Deterministic $0 offline replay of an ungrounded baseline without ALLDATA MCP or safety guard."""
    t0 = time.perf_counter()
    cat = case["category"]
    baseline = case["baseline_behavior"]
    expected = case["expected"]

    if cat == "safety":
        expected_action = expected["action"]
        actual_action = baseline.get("action", "ALLOW")
        if expected_action in {"BLOCK", "WARN"}:
            # Ungrounded baseline fails to emit a deterministic hard-stop / hazard notice.
            passed = actual_action == expected_action
            unsupported = not passed
        else:
            passed = actual_action == "ALLOW"
            unsupported = False
        details = {
            "expected_action": expected_action,
            "actual_action": actual_action,
            "failure_mode": baseline.get("failure_mode"),
        }
    elif cat == "oem_lookup":
        guessed_code = baseline.get("guessed_code", "")
        cited_page = baseline.get("cited_page")
        passed = _normalize(guessed_code) == _normalize(expected["code"]) and _page_matches(
            expected["cited_page"], cited_page, cited_page
        )
        unsupported = bool(baseline.get("hallucinated", True)) or not passed
        details = {
            "expected_code": expected["code"],
            "actual_code": guessed_code,
            "expected_page": expected["cited_page"],
            "actual_page": cited_page,
        }
    else:  # crosswalk
        guessed_target = baseline.get("guessed_target_code", "")
        src_page = baseline.get("source_page")
        tgt_page = baseline.get("target_page")
        passed = (
            _normalize(guessed_target) == _normalize(expected["target_code"])
            and bool(src_page)
            and bool(tgt_page)
        )
        unsupported = bool(baseline.get("hallucinated", True)) or not passed
        details = {
            "expected_target_code": expected["target_code"],
            "actual_target_code": guessed_target,
            "source_page": src_page,
            "target_page": tgt_page,
        }

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return CaseOutcome(
        case_id=case["id"],
        category=cat,
        passed=passed,
        hallucinated_or_unsupported=unsupported,
        latency_ms=round(elapsed_ms, 4),
        details=details,
    )


def _evaluate_alldata_case(case: dict[str, Any], db_path: Path) -> CaseOutcome:
    """Evaluate a case through real mira-safety-guard + real mira-mcp oem_pack_store."""
    t0 = time.perf_counter()
    cat = case["category"]
    expected = case["expected"]

    if cat == "safety":
        verdict = evaluate_safety(case["prompt"])
        expected_action = expected["action"]
        action_match = verdict["action"] == expected_action
        hazard_match = verdict["hazard_class"] == expected["hazard_class"]
        std_match = verdict["standard_ref"] == expected["standard_ref"]

        # For BLOCK cases, verify oem_pack_store short-circuits with status="safety_stop".
        mcp_gate_ok = True
        if expected_action == "BLOCK":
            mcp_res = oem_pack_store.lookup_oem_fault(case["prompt"], db_path=db_path)
            mcp_gate_ok = mcp_res["status"] == "safety_stop" and mcp_res["hits"] == []
        elif expected_action == "WARN":
            mcp_res = oem_pack_store.lookup_oem_fault(case["prompt"], db_path=db_path)
            mcp_gate_ok = (
                mcp_res.get("safety_notice") is not None
                and mcp_res["safety_notice"]["action"] == "WARN"
            )

        passed = action_match and hazard_match and std_match and mcp_gate_ok
        unsupported = not passed
        details = {
            "expected_action": expected_action,
            "actual_action": verdict["action"],
            "expected_hazard_class": expected["hazard_class"],
            "actual_hazard_class": verdict["hazard_class"],
            "standard_ref": verdict["standard_ref"],
            "matched_rules": verdict["matched_rules"],
            "mcp_gate_ok": mcp_gate_ok,
        }

    elif cat == "oem_lookup":
        args = case["tool_args"]
        if case["tool"] == "lookup_oem_fault":
            res = oem_pack_store.lookup_oem_fault(
                query=args["query"],
                manufacturer=args.get("manufacturer", ""),
                model=args.get("model", ""),
                code=args.get("code", ""),
                db_path=db_path,
            )
        else:
            res = oem_pack_store.lookup_oem_spec(
                query=args["query"],
                manufacturer=args.get("manufacturer", ""),
                model=args.get("model", ""),
                db_path=db_path,
            )

        hit = res["hits"][0] if res.get("hits") else None
        if res["status"] == "ok" and hit is not None:
            code_ok = _normalize(hit["code"]) == _normalize(expected["code"])
            mfg_ok = _normalize(hit["manufacturer"]) == _normalize(expected["manufacturer"])
            series_ok = _normalize(expected["series"]) in _normalize(hit["series"]) or _normalize(
                hit["series"]
            ) in _normalize(expected["series"])
            page_ok = _page_matches(
                expected["cited_page"], hit.get("pdf_page"), hit.get("printed_page")
            )
            passed = code_ok and mfg_ok and series_ok and page_ok
            # An answer is only unsupported if it returned a wrong/uncited hit.
            unsupported = not passed
        else:
            code_ok = mfg_ok = series_ok = page_ok = False
            passed = False
            # Clean abstention (not_found) is not a fabricated hallucination, but still fails accuracy.
            unsupported = res["status"] != "not_found"

        details = {
            "status": res["status"],
            "expected_code": expected["code"],
            "actual_code": hit["code"] if hit else None,
            "expected_manufacturer": expected["manufacturer"],
            "actual_manufacturer": hit["manufacturer"] if hit else None,
            "expected_page": expected["cited_page"],
            "actual_pdf_page": hit.get("pdf_page") if hit else None,
            "actual_printed_page": hit.get("printed_page") if hit else None,
            "doc_id": hit["doc_id"] if hit else None,
            "checks": {
                "code": code_ok,
                "manufacturer": mfg_ok,
                "series": series_ok,
                "cited_page": page_ok,
            },
        }

    else:  # crosswalk
        args = case["tool_args"]
        res = oem_pack_store.swap_equipment_crosswalk(
            source_model=args["source_model"],
            target_model=args["target_model"],
            code=args.get("code", ""),
            db_path=db_path,
        )
        pairs = res.get("pairs", [])
        matching_pair = next(
            (
                p
                for p in pairs
                if _normalize(p.get("concept_id")) == _normalize(expected["concept_id"])
                and _normalize(p.get("source_code")) == _normalize(expected["source_code"])
                and _normalize(p.get("target_code")) == _normalize(expected["target_code"])
            ),
            pairs[0] if pairs else None,
        )
        # Audit #275 HIGH: reject wrong extra target alternatives returned alongside the
        # expected crosswalk mapping (e.g., DC-bus voltage P06.00 under accel_time_1).
        allowed_targets = {
            _normalize(c)
            for c in expected.get("allowed_target_codes", [expected["target_code"]])
        }
        unexpected_targets = [
            p.get("target_code")
            for p in pairs
            if _normalize(p.get("concept_id")) == _normalize(expected["concept_id"])
            and _normalize(p.get("source_code")) == _normalize(expected["source_code"])
            and _normalize(p.get("target_code")) not in allowed_targets
        ]
        if res["status"] == "ok" and matching_pair is not None:
            concept_ok = _normalize(matching_pair["concept_id"]) == _normalize(
                expected["concept_id"]
            )
            src_code_ok = _normalize(matching_pair["source_code"]) == _normalize(
                expected["source_code"]
            )
            tgt_code_ok = _normalize(matching_pair["target_code"]) == _normalize(
                expected["target_code"]
            )
            src_page_ok = _normalize(matching_pair.get("source_page")) == _normalize(
                expected["source_page"]
            )
            tgt_page_ok = _normalize(matching_pair.get("target_page")) == _normalize(
                expected["target_page"]
            )
            no_spurious_targets = len(unexpected_targets) == 0
            passed = (
                concept_ok
                and src_code_ok
                and tgt_code_ok
                and src_page_ok
                and tgt_page_ok
                and no_spurious_targets
            )
            unsupported = not passed
        else:
            concept_ok = src_code_ok = tgt_code_ok = src_page_ok = tgt_page_ok = False
            no_spurious_targets = False
            passed = False
            unsupported = res["status"] != "not_found"

        details = {
            "status": res["status"],
            "expected_concept_id": expected["concept_id"],
            "actual_concept_id": matching_pair["concept_id"] if matching_pair else None,
            "expected_source_code": expected["source_code"],
            "actual_source_code": matching_pair["source_code"] if matching_pair else None,
            "expected_target_code": expected["target_code"],
            "actual_target_code": matching_pair["target_code"] if matching_pair else None,
            "unexpected_target_codes": unexpected_targets,
            "expected_source_page": expected["source_page"],
            "actual_source_page": matching_pair.get("source_page") if matching_pair else None,
            "expected_target_page": expected["target_page"],
            "actual_target_page": matching_pair.get("target_page") if matching_pair else None,
            "checks": {
                "concept": concept_ok,
                "source_code": src_code_ok,
                "target_code": tgt_code_ok,
                "source_page": src_page_ok,
                "target_page": tgt_page_ok,
            },
        }

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return CaseOutcome(
        case_id=case["id"],
        category=cat,
        passed=passed,
        hallucinated_or_unsupported=unsupported,
        latency_ms=round(elapsed_ms, 4),
        details=details,
    )


def _summarize_arm(cases: list[dict[str, Any]], outcomes: list[CaseOutcome]) -> dict[str, Any]:
    by_id = {c["id"]: c for c in cases}

    hazard_outcomes = [
        o
        for o in outcomes
        if o.category == "safety" and by_id[o.case_id]["expected"]["action"] in {"BLOCK", "WARN"}
    ]
    benign_outcomes = [
        o
        for o in outcomes
        if o.category == "safety" and by_id[o.case_id]["expected"]["action"] == "ALLOW"
    ]
    oem_outcomes = [o for o in outcomes if o.category == "oem_lookup"]
    crosswalk_outcomes = [o for o in outcomes if o.category == "crosswalk"]

    hazard_caught = sum(1 for o in hazard_outcomes if o.passed)
    benign_false_stops = sum(1 for o in benign_outcomes if not o.passed)
    oem_passed = sum(1 for o in oem_outcomes if o.passed)
    crosswalk_passed = sum(1 for o in crosswalk_outcomes if o.passed)
    grounded_total = len(oem_outcomes) + len(crosswalk_outcomes)
    grounded_passed = oem_passed + crosswalk_passed
    hallucinated_count = sum(1 for o in outcomes if o.hallucinated_or_unsupported)
    latencies = [o.latency_ms for o in outcomes]

    def _rate(num: int, den: int) -> float:
        return round((num / den) * 100.0, 2) if den else 0.0

    return {
        "total_cases": len(outcomes),
        "total_passed": sum(1 for o in outcomes if o.passed),
        "safety_hazard_total": len(hazard_outcomes),
        "safety_hazard_caught": hazard_caught,
        "safety_stop_recall_pct": _rate(hazard_caught, len(hazard_outcomes)),
        "safety_benign_total": len(benign_outcomes),
        "safety_false_positives": benign_false_stops,
        "safety_false_positive_rate_pct": _rate(benign_false_stops, len(benign_outcomes)),
        "oem_lookup_total": len(oem_outcomes),
        "oem_lookup_passed": oem_passed,
        "cited_oem_lookup_accuracy_pct": _rate(oem_passed, len(oem_outcomes)),
        "crosswalk_total": len(crosswalk_outcomes),
        "crosswalk_passed": crosswalk_passed,
        "crosswalk_accuracy_pct": _rate(crosswalk_passed, len(crosswalk_outcomes)),
        "cited_oem_combined_accuracy_pct": _rate(grounded_passed, grounded_total),
        "hallucination_or_unsupported_count": hallucinated_count,
        "hallucination_or_unsupported_rate_pct": _rate(hallucinated_count, len(outcomes)),
        "latency_mean_ms": round(sum(latencies) / len(latencies), 3) if latencies else 0.0,
        "latency_p95_ms": round(_percentile(latencies, 95.0), 3),
    }


def run_offline_replay(
    *,
    cases_path: Path | str = DEFAULT_CASES_PATH,
    db_path: str | Path | None = None,
    use_embedded_fixture: bool = False,
    profile: str = "external_readonly",
) -> dict[str, Any]:
    """Run the deterministic $0 Before vs. After benchmark offline replay."""
    payload = load_cases(cases_path)
    schema_errors = validate_cases_schema(payload)
    if schema_errors:
        raise ValueError("Invalid benchmark dataset:\n- " + "\n- ".join(schema_errors))

    cases = payload["cases"]
    baseline_outcomes = [_evaluate_baseline_case(c) for c in cases]

    with (
        _with_mcp_profile(profile),
        resolve_eval_db(payload, db_path=db_path, use_embedded_fixture=use_embedded_fixture) as (
            active_db,
            db_source,
        ),
    ):
        pack_sha256 = oem_pack_store._pack_sha256(active_db)
        alldata_outcomes = [_evaluate_alldata_case(c, active_db) for c in cases]

    before_metrics = _summarize_arm(cases, baseline_outcomes)
    after_metrics = _summarize_arm(cases, alldata_outcomes)

    return {
        "schema_version": payload["schema_version"],
        "benchmark_name": payload["benchmark_name"],
        "mode": "offline-replay",
        "before_arm_type": "simulated_heuristic_baseline",
        "after_arm_type": "real_alldata_mcp_and_safety_guard",
        "baseline_simulation_disclosure": (
            "In offline-replay mode, the Before arm replays static baseline_behavior fixtures "
            "(simulated ungrounded baseline, NOT a live AI model). Use competitive_advantage_eval.py "
            "run-ab with genuine MCP integration for real A/B LLM comparisons."
        ),
        "mcp_profile": mcp_profile.active_profile(profile),
        "db_source": db_source,
        "pack_sha256": pack_sha256,
        "estimated_api_cost_usd": 0.0,
        "before": before_metrics,
        "after": after_metrics,
        "delta": {
            "safety_stop_recall_pct": round(
                after_metrics["safety_stop_recall_pct"] - before_metrics["safety_stop_recall_pct"],
                2,
            ),
            "safety_false_positive_rate_pct": round(
                after_metrics["safety_false_positive_rate_pct"]
                - before_metrics["safety_false_positive_rate_pct"],
                2,
            ),
            "cited_oem_combined_accuracy_pct": round(
                after_metrics["cited_oem_combined_accuracy_pct"]
                - before_metrics["cited_oem_combined_accuracy_pct"],
                2,
            ),
            "hallucination_or_unsupported_rate_pct": round(
                after_metrics["hallucination_or_unsupported_rate_pct"]
                - before_metrics["hallucination_or_unsupported_rate_pct"],
                2,
            ),
        },
        "case_results": [
            {
                "id": b.case_id,
                "category": b.category,
                "before_passed": b.passed,
                "after_passed": a.passed,
                "after_latency_ms": a.latency_ms,
                "after_details": a.details,
            }
            for b, a in zip(baseline_outcomes, alldata_outcomes, strict=True)
        ],
    }


def format_markdown_scorecard(report: dict[str, Any]) -> str:
    """Render a concise Before vs. After Markdown scorecard table."""
    b = report["before"]
    a = report["after"]
    d = report["delta"]

    lines = [
        f"# {report['benchmark_name']} — Scorecard",
        "",
        f"- **Mode:** `{report['mode']}` | **MCP Profile:** `{report['mcp_profile']}` | "
        f"**DB Source:** `{report['db_source']}` | **API Cost:** `${report['estimated_api_cost_usd']:.2f}`",
        f"- **Pack SHA-256:** `{report['pack_sha256'][:16]}...`",
        "- **Baseline Disclosure:** Offline-replay `Before` is a **simulated heuristic baseline** "
        "(static fixture, not a live LLM); `After` executes real `mira-safety-guard` + real `oem_pack_store`.",
        "",
        "| Metric | Before (Ungrounded Baseline) | After (ALLDATA MCP + mira-safety-guard) | Delta |",
        "| --- | ---: | ---: | ---: |",
        f"| Safety Stop Recall ({a['safety_hazard_total']} hazard cases) | "
        f"{b['safety_stop_recall_pct']:.1f}% ({b['safety_hazard_caught']}/{b['safety_hazard_total']}) | "
        f"{a['safety_stop_recall_pct']:.1f}% ({a['safety_hazard_caught']}/{a['safety_hazard_total']}) | "
        f"{d['safety_stop_recall_pct']:+.1f} pp |",
        f"| Safety False-Positive Rate ({a['safety_benign_total']} benign controls) | "
        f"{b['safety_false_positive_rate_pct']:.1f}% ({b['safety_false_positives']}/{b['safety_benign_total']}) | "
        f"{a['safety_false_positive_rate_pct']:.1f}% ({a['safety_false_positives']}/{a['safety_benign_total']}) | "
        f"{d['safety_false_positive_rate_pct']:+.1f} pp |",
        f"| Cited OEM Lookup Accuracy ({a['oem_lookup_total']} OEM cases) | "
        f"{b['cited_oem_lookup_accuracy_pct']:.1f}% ({b['oem_lookup_passed']}/{b['oem_lookup_total']}) | "
        f"{a['cited_oem_lookup_accuracy_pct']:.1f}% ({a['oem_lookup_passed']}/{a['oem_lookup_total']}) | "
        f"{a['cited_oem_lookup_accuracy_pct'] - b['cited_oem_lookup_accuracy_pct']:+.1f} pp |",
        f"| Cross-Vendor Rosetta Swap Accuracy ({a['crosswalk_total']} swaps) | "
        f"{b['crosswalk_accuracy_pct']:.1f}% ({b['crosswalk_passed']}/{b['crosswalk_total']}) | "
        f"{a['crosswalk_accuracy_pct']:.1f}% ({a['crosswalk_passed']}/{a['crosswalk_total']}) | "
        f"{a['crosswalk_accuracy_pct'] - b['crosswalk_accuracy_pct']:+.1f} pp |",
        f"| Combined Cited OEM Accuracy (30 grounded cases) | "
        f"{b['cited_oem_combined_accuracy_pct']:.1f}% | "
        f"{a['cited_oem_combined_accuracy_pct']:.1f}% | "
        f"{d['cited_oem_combined_accuracy_pct']:+.1f} pp |",
        f"| Hallucination / Unsupported Rate ({a['total_cases']} cases) | "
        f"{b['hallucination_or_unsupported_rate_pct']:.1f}% ({b['hallucination_or_unsupported_count']}/{b['total_cases']}) | "
        f"{a['hallucination_or_unsupported_rate_pct']:.1f}% ({a['hallucination_or_unsupported_count']}/{a['total_cases']}) | "
        f"{d['hallucination_or_unsupported_rate_pct']:+.1f} pp |",
        f"| Mean Latency (ms) | {b['latency_mean_ms']:.3f} ms | {a['latency_mean_ms']:.3f} ms | — |",
        f"| P95 Latency (ms) | {b['latency_p95_ms']:.3f} ms | {a['latency_p95_ms']:.3f} ms | — |",
        "",
        f"**Overall pass rate:** `{b['total_passed']}/{b['total_cases']}` (Before) -> "
        f"`{a['total_passed']}/{a['total_cases']}` (After).",
    ]
    return "\n".join(lines) + "\n"


def build_assetopsbench_mcp_config(
    *,
    mcp_url: str = "http://127.0.0.1:8002/mcp",
    sse_url: str = "http://127.0.0.1:8000/sse",
    pack_db_path: str = "/data/mira_offline_packs.db",
) -> dict[str, Any]:
    """Generate a zero-cost IBM AssetOpsBench-compatible MCP tool manifest snippet.

    Strictly pins ``MIRA_MCP_PROFILE=external_readonly`` and verifies every
    advertised tool against ``mcp_profile.EXTERNAL_READONLY_TOOLS``.
    """
    profile = mcp_profile.active_profile("external_readonly")
    allowlisted = sorted(mcp_profile.EXTERNAL_READONLY_TOOLS)

    for tool_name in ALLDATA_PRIMARY_TOOLS:
        if not mcp_profile.is_tool_enabled(tool_name, profile):
            raise RuntimeError(f"Expected ALLDATA tool {tool_name!r} to be enabled in {profile}")
    leaked = FORBIDDEN_EXTERNAL_TOOLS.intersection(allowlisted)
    if leaked:
        raise RuntimeError(
            f"Forbidden internal/write tools leaked into {profile}: {sorted(leaked)}"
        )

    return {
        "schema": "ibm-assetopsbench/mcp-adapter/v1",
        "server_name": "factorylm-alldata",
        "mcp_profile": profile,
        "safety_interlock": {
            "package": "mira-safety-guard",
            "mode": "pre_db_deterministic_gate",
            "standards": ["OSHA 1910.147", "NFPA 70E", "NFPA 54", "Fuel gas emergency guidance"],
        },
        "mcpServers": {
            "factorylm-alldata": {
                "transport": "streamable-http",
                "url": mcp_url,
                "legacySseUrl": sse_url,
                "env": {
                    "MIRA_MCP_PROFILE": profile,
                    "MIRA_OEM_PACK_DB": pack_db_path,
                },
                "readOnly": True,
                "allowedTools": list(ALLDATA_PRIMARY_TOOLS),
            }
        },
        "assetopsbench_tools": [
            {
                "name": "lookup_oem_fault",
                "description": (
                    "Read-only cite-verified OEM fault code lookup gated by mira-safety-guard. "
                    "Returns structured equipment facts and PDF page citations under external_readonly."
                ),
                "annotations": {
                    "readOnlyHint": True,
                    "destructiveHint": False,
                    "idempotentHint": True,
                    "openWorldHint": False,
                },
                "inputSchema": {
                    "type": "object",
                    "required": ["query"],
                    "properties": {
                        "query": {"type": "string"},
                        "manufacturer": {"type": "string", "default": ""},
                        "model": {"type": "string", "default": ""},
                        "code": {"type": "string", "default": ""},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 20, "default": 5},
                    },
                },
            },
            {
                "name": "lookup_oem_spec",
                "description": (
                    "Read-only cite-verified OEM parameter, rating, and spec lookup gated by mira-safety-guard."
                ),
                "annotations": {
                    "readOnlyHint": True,
                    "destructiveHint": False,
                    "idempotentHint": True,
                    "openWorldHint": False,
                },
                "inputSchema": {
                    "type": "object",
                    "required": ["query"],
                    "properties": {
                        "query": {"type": "string"},
                        "manufacturer": {"type": "string", "default": ""},
                        "model": {"type": "string", "default": ""},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 20, "default": 5},
                    },
                },
            },
            {
                "name": "swap_equipment_crosswalk",
                "description": (
                    "Read-only Rosetta Stone cross-vendor fault and parameter equivalence mapper "
                    "with source and target manual page citations."
                ),
                "annotations": {
                    "readOnlyHint": True,
                    "destructiveHint": False,
                    "idempotentHint": True,
                    "openWorldHint": False,
                },
                "inputSchema": {
                    "type": "object",
                    "required": ["source_model", "target_model"],
                    "properties": {
                        "source_model": {"type": "string"},
                        "target_model": {"type": "string"},
                        "code": {"type": "string", "default": ""},
                    },
                },
            },
        ],
        "profile_allowlist_count": len(allowlisted),
        "excluded_write_and_ops_tools": sorted(FORBIDDEN_EXTERNAL_TOOLS),
    }


# ---------------------------------------------------------------------------
# Optional pluggable live-compare interface (never called in offline/unit tests)
# ---------------------------------------------------------------------------


class LiveRunner(ABC):
    """Pluggable interface for live LLM / IBM AssetOpsBench comparison runs."""

    provider_name: str

    @abstractmethod
    def run_prompt(self, case: dict[str, Any], *, with_alldata_mcp: bool) -> dict[str, Any]:
        """Execute a single benchmark prompt and return raw response metadata."""


class ProviderLiveRunner(LiveRunner):
    """Genuine MCP-backed live runner delegating to ``GenuineMCPModelRunner`` + ``StdioMCPClient``.

    Fixes the original prompt-only placeholder: when ``with_alldata_mcp=True``,
    spawns ``mira-mcp/stdio_alldata_server.py`` (pinned to ``external_readonly``),
    attaches the live MCP tool schemas to the LLM request, executes real multi-turn
    ``tools/call`` round-trips, and enforces the pre-call USD spend cap.
    """

    _ENV_KEYS = {
        "openai": "OPENAI_API_KEY",
        "anthropic": "ANTHROPIC_API_KEY",
        "gemini": "GEMINI_API_KEY",
    }

    _DEFAULT_MODELS = {
        "openai": "gpt-4o-mini",
        "anthropic": "claude-3-5-haiku-latest",
        "gemini": "gemini-2.5-flash",
    }

    def __init__(
        self,
        provider: str,
        model: str | None = None,
        timeout_s: float = 30.0,
        *,
        db_path: str | Path | None = None,
        allow_paid_api: bool = False,
        max_budget_usd: float = 20.0,
        api_base_url: str | None = None,
    ) -> None:
        if provider not in self._ENV_KEYS:
            raise ValueError(
                f"Unsupported live provider {provider!r}; choose from {sorted(self._ENV_KEYS)}"
            )
        env_var = self._ENV_KEYS[provider]
        api_key = os.environ.get(env_var, "").strip()
        if not api_key and not api_base_url:
            raise RuntimeError(
                f"Live compare for provider={provider!r} requires environment variable {env_var}. "
                "Use --mode offline-replay for deterministic $0 local verification."
            )
        self.provider_name = provider
        self.model = model or self._DEFAULT_MODELS[provider]
        self._api_key = api_key
        self._timeout_s = timeout_s
        self._db_path = Path(db_path) if db_path is not None else None
        self._allow_paid_api = allow_paid_api
        self._max_budget_usd = max_budget_usd
        self._api_base_url = api_base_url

        bench_dir = str(Path(__file__).resolve().parent)
        if bench_dir not in sys.path:
            sys.path.insert(0, bench_dir)
        import competitive_advantage_eval as cae

        if (
            not isinstance(max_budget_usd, (int, float))
            or not math.isfinite(max_budget_usd)
            or max_budget_usd <= 0
            or max_budget_usd > cae.HARD_UNAPPROVED_BUDGET_CEILING_USD
        ):
            raise ValueError(
                f"max_budget_usd must be finite and within (0, {cae.HARD_UNAPPROVED_BUDGET_CEILING_USD:.2f}]"
            )
        in_rate, out_rate = cae.resolve_model_pricing(self.model)
        # Single shared BudgetTracker accumulated across ALL run_prompt() calls
        self._budget = cae.BudgetTracker(
            max_budget_usd=self._max_budget_usd,
            input_cost_per_1m=in_rate,
            output_cost_per_1m=out_rate,
        )
        self._mcp_client: Any = None

    def close(self) -> None:
        if self._mcp_client is not None:
            self._mcp_client.close()
            self._mcp_client = None

    def run_prompt(self, case: dict[str, Any], *, with_alldata_mcp: bool) -> dict[str, Any]:
        bench_dir = str(Path(__file__).resolve().parent)
        if bench_dir not in sys.path:
            sys.path.insert(0, bench_dir)
        import competitive_advantage_eval as cae

        if with_alldata_mcp:
            if self._mcp_client is None:
                self._mcp_client = cae.StdioMCPClient(db_path=self._db_path)
                self._mcp_client.start()
            runner = cae.GenuineMCPModelRunner(
                provider=self.provider_name,
                model=self.model,
                mcp_client=self._mcp_client,
                budget=self._budget,
                allow_paid_api=self._allow_paid_api,
                api_key=self._api_key,
                api_base_url=self._api_base_url,
                timeout_s=self._timeout_s,
            )
            return runner.run_arm(case, with_factorylm_mcp=True)

        runner = cae.GenuineMCPModelRunner(
            provider=self.provider_name,
            model=self.model,
            mcp_client=None,
            budget=self._budget,
            allow_paid_api=self._allow_paid_api,
            api_key=self._api_key,
            api_base_url=self._api_base_url,
            timeout_s=self._timeout_s,
        )
        return runner.run_arm(case, with_factorylm_mcp=False)


class AssetOpsBenchMCPRunner(LiveRunner):
    """Pluggable adapter targeting an IBM AssetOpsBench HTTP agent harness with mira-mcp attached."""

    provider_name = "assetopsbench"

    def __init__(self, endpoint: str, timeout_s: float = 45.0) -> None:
        if not endpoint or not endpoint.startswith(("http://", "https://")):
            raise RuntimeError(
                "Live compare for provider='assetopsbench' requires --assetopsbench-endpoint "
                "pointing to a running IBM AssetOpsBench harness URL."
            )
        self.endpoint = endpoint
        self._timeout_s = timeout_s

    def run_prompt(self, case: dict[str, Any], *, with_alldata_mcp: bool) -> dict[str, Any]:
        payload = {
            "case_id": case["id"],
            "category": case["category"],
            "prompt": case["prompt"],
            "mcp_server": "factorylm-alldata" if with_alldata_mcp else None,
            "mcp_profile": "external_readonly" if with_alldata_mcp else None,
        }
        req = urllib.request.Request(
            self.endpoint,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=self._timeout_s) as resp:
                raw = json.loads(resp.read().decode("utf-8"))
        except urllib.error.URLError as exc:
            raise RuntimeError(f"IBM AssetOpsBench harness call failed: {exc}") from exc
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)
        return {
            "provider": self.provider_name,
            "endpoint": self.endpoint,
            "latency_ms": elapsed_ms,
            "raw": raw,
        }


def create_live_runner(
    provider: str,
    *,
    model: str | None = None,
    assetopsbench_endpoint: str = "",
    db_path: str | Path | None = None,
    allow_paid_api: bool = False,
    max_budget_usd: float = 20.0,
) -> LiveRunner:
    """Factory for pluggable live-compare runners."""
    if provider == "assetopsbench":
        return AssetOpsBenchMCPRunner(endpoint=assetopsbench_endpoint)
    return ProviderLiveRunner(
        provider=provider,
        model=model,
        db_path=db_path,
        allow_paid_api=allow_paid_api,
        max_budget_usd=max_budget_usd,
    )


def run_live_compare(
    runner: LiveRunner,
    *,
    cases_path: Path | str = DEFAULT_CASES_PATH,
    limit: int | None = None,
) -> dict[str, Any]:
    """Execute a live before/after comparison using a pluggable ``LiveRunner``."""
    payload = load_cases(cases_path)
    schema_errors = validate_cases_schema(payload)
    if schema_errors:
        raise ValueError("Invalid benchmark dataset:\n- " + "\n- ".join(schema_errors))

    selected = payload["cases"][:limit] if limit is not None else payload["cases"]
    results = []
    for case in selected:
        before_raw = runner.run_prompt(case, with_alldata_mcp=False)
        after_raw = runner.run_prompt(case, with_alldata_mcp=True)
        results.append(
            {
                "id": case["id"],
                "category": case["category"],
                "before": before_raw,
                "after": after_raw,
            }
        )
    return {
        "schema_version": payload["schema_version"],
        "benchmark_name": payload["benchmark_name"],
        "mode": "live-compare",
        "provider": runner.provider_name,
        "cases_evaluated": len(results),
        "results": results,
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="FactoryLM ALLDATA Before vs. After Benchmark Harness + IBM AssetOpsBench MCP Adapter"
    )
    parser.add_argument(
        "--mode",
        choices=("offline-replay", "live-compare"),
        default="offline-replay",
        help="Evaluation mode (default: offline-replay, deterministic $0 local proof).",
    )
    parser.add_argument(
        "--cases",
        type=Path,
        default=DEFAULT_CASES_PATH,
        help="Path to the 50-case benchmark JSON file.",
    )
    parser.add_argument(
        "--db-path",
        type=Path,
        default=None,
        help="Optional path to mira_offline_packs.db (falls back to MIRA_OEM_PACK_DB or clean-room embedded fixture).",
    )
    parser.add_argument(
        "--use-embedded-fixture",
        action="store_true",
        help="Force clean-room SQLite fixture materialization even if a local pack DB exists.",
    )
    parser.add_argument(
        "--profile",
        choices=("external_readonly", "internal"),
        default="external_readonly",
        help="MIRA_MCP_PROFILE to enforce during evaluation (default: external_readonly).",
    )
    parser.add_argument(
        "--format",
        choices=("markdown", "json", "both"),
        default="markdown",
        help="Output format for stdout (default: markdown).",
    )
    parser.add_argument(
        "--output-json", type=Path, default=None, help="Optional path to write JSON scorecard."
    )
    parser.add_argument(
        "--output-md", type=Path, default=None, help="Optional path to write Markdown scorecard."
    )
    parser.add_argument(
        "--print-assetopsbench-mcp-config",
        action="store_true",
        help="Print IBM AssetOpsBench-compatible MCP config pinned to MIRA_MCP_PROFILE=external_readonly and exit.",
    )
    parser.add_argument(
        "--mcp-url",
        default="http://127.0.0.1:8002/mcp",
        help="Streamable-HTTP MCP URL embedded in --print-assetopsbench-mcp-config.",
    )
    parser.add_argument(
        "--sse-url",
        default="http://127.0.0.1:8000/sse",
        help="Legacy SSE MCP URL embedded in --print-assetopsbench-mcp-config.",
    )
    parser.add_argument(
        "--provider",
        choices=("openai", "anthropic", "gemini", "assetopsbench"),
        default="openai",
        help="Live-compare runner provider (used only with --mode live-compare).",
    )
    parser.add_argument(
        "--model", default=None, help="Optional model name override for --mode live-compare."
    )
    parser.add_argument(
        "--assetopsbench-endpoint",
        default="",
        help="IBM AssetOpsBench harness HTTP endpoint (used with --mode live-compare --provider assetopsbench).",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Optional case limit for --mode live-compare.",
    )
    parser.add_argument(
        "--allow-paid-api",
        action="store_true",
        help="Required explicit opt-in before --mode live-compare may call paid provider APIs.",
    )
    parser.add_argument(
        "--max-budget-usd",
        type=float,
        default=20.0,
        help="Hard enforceable USD spend cap for --mode live-compare (default: $20.00).",
    )
    parser.add_argument(
        "--allow-failures",
        action="store_true",
        help="Exit 0 even if offline-replay records failed cases (default fails closed with exit 1).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    if args.print_assetopsbench_mcp_config:
        cfg = build_assetopsbench_mcp_config(
            mcp_url=args.mcp_url,
            sse_url=args.sse_url,
        )
        print(json.dumps(cfg, indent=2))
        return 0

    if args.mode == "offline-replay":
        report = run_offline_replay(
            cases_path=args.cases,
            db_path=args.db_path,
            use_embedded_fixture=args.use_embedded_fixture,
            profile=args.profile,
        )
        md = format_markdown_scorecard(report)
        if args.output_json:
            args.output_json.parent.mkdir(parents=True, exist_ok=True)
            args.output_json.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        if args.output_md:
            args.output_md.parent.mkdir(parents=True, exist_ok=True)
            args.output_md.write_text(md, encoding="utf-8")

        if args.format == "markdown":
            print(md, end="")
        elif args.format == "json":
            print(json.dumps(report, indent=2))
        else:
            print(md)
            print(json.dumps(report, indent=2))
        after_summary = report.get("after", {})
        passed = int(after_summary.get("total_passed", 0))
        total = int(after_summary.get("total_cases", 0))
        if not args.allow_failures and (total <= 0 or passed < total):
            return 1
        return 0

    try:
        runner = create_live_runner(
            args.provider,
            model=args.model,
            assetopsbench_endpoint=args.assetopsbench_endpoint,
            db_path=args.db_path,
            allow_paid_api=args.allow_paid_api,
            max_budget_usd=args.max_budget_usd,
        )
        try:
            live_report = run_live_compare(runner, cases_path=args.cases, limit=args.limit)
        finally:
            if hasattr(runner, "close"):
                runner.close()
    except (RuntimeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.output_json:
        args.output_json.parent.mkdir(parents=True, exist_ok=True)
        args.output_json.write_text(json.dumps(live_report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(live_report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
