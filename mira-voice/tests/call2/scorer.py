"""Boundary-by-boundary scorer for Experiment 1 (Call 2 interruption & memory pilot v1.0).

Scores all five boundaries defined in CALL2_INTERRUPTION_PILOT_SPEC.md §5:
  B1. Injection to ingress
  B2. Ingress to history (reopened SQLite voice_turns)
  B3. History to next decision (assembled reasoning user_payload or deterministic safety state)
  B4. Worker to output (emitted outbound WebSocket frames & cancellation/preemption invariants)
  B5. Packet to reports (reopened SQLite WorkPacket technician_view & management_view)

Normalizes case, whitespace, and punctuation only — preserving negation, units, numbers,
and ordered repetition. Deduplicates identical report field strings before counting.
"""

from __future__ import annotations

import json
import re
from typing import Any

_CURLY_APOS_RE = re.compile(r"[’‘`]")
_PUNCT_RE = re.compile(r"[^\w\s']|(?<!\w)'|'(?!\w)")
_SPACE_RE = re.compile(r"\s+")


def norm_span(text: str) -> str:
    """Normalize case, whitespace, and punctuation only; preserve negation, units, and repetition."""
    s = _CURLY_APOS_RE.sub("'", (text or "").lower())
    s = _PUNCT_RE.sub(" ", s)
    return _SPACE_RE.sub(" ", s).strip()


def find_ordered_spans(
    haystack_items: list[str], required_spans: list[str]
) -> tuple[bool, list[dict[str, Any]]]:
    """Check whether required_spans appear in chronological order across haystack_items."""
    joined_stream = " | ".join(norm_span(x) for x in haystack_items if x)
    cursor = 0
    details: list[dict[str, Any]] = []
    all_ok = True
    for req in required_spans:
        needle = norm_span(req)
        idx = joined_stream.find(needle, cursor)
        found = idx >= 0
        details.append(
            {
                "span": req,
                "normalized_span": needle,
                "found_in_order": found,
                "match_offset": idx if found else None,
            }
        )
        if found:
            cursor = idx + len(needle)
        else:
            all_ok = False
    return all_ok, details


def count_non_overlapping(text: str, span: str) -> int:
    h = norm_span(text)
    n = norm_span(span)
    if not h or not n:
        return 0
    return len(re.findall(rf"(?<!\w){re.escape(n)}(?!\w)", h))


def extract_unique_report_strings(
    tech_view: dict[str, Any], mgmt_view: dict[str, Any]
) -> tuple[list[str], list[str], list[str]]:
    """Extract deduplicated normalized strings from technician_view, management_view, and their union."""

    def _collect(d: dict[str, Any]) -> list[str]:
        out: list[str] = []
        seen: set[str] = set()
        for v in (d or {}).values():
            items = v if isinstance(v, list) else [v]
            for item in items:
                s = str(item or "").strip()
                ns = norm_span(s)
                if ns and ns not in seen:
                    seen.add(ns)
                    out.append(s)
        return out

    t_list = _collect(tech_view)
    m_list = _collect(mgmt_view)
    union_list: list[str] = []
    seen_u: set[str] = set()
    for s in [*t_list, *m_list]:
        ns = norm_span(s)
        if ns not in seen_u:
            seen_u.add(ns)
            union_list.append(s)
    return t_list, m_list, union_list


def extract_recent_caller_turns_from_payload(user_payload: str) -> list[str]:
    """Parse RECENT_TURNS JSON array from captured provider user_payload."""
    if not user_payload:
        return []
    m = re.search(r"^RECENT_TURNS:\s*(\[.*\])\s*$", user_payload, re.M)
    if not m:
        return []
    try:
        arr = json.loads(m.group(1))
        return [str(x.get("caller") or "") for x in arr if isinstance(x, dict)]
    except Exception:
        return []


def _expected_unique_case_utterances(case_fixture: dict[str, Any]) -> list[str]:
    """Derive expected ordered unique logical caller utterances for the case body (post-setup)."""
    cid = case_fixture["case_id"]
    if cid == "07":
        return ["I'm getting a blank display."]
    if cid == "05":
        return ["The breaker tripped."]
    out: list[str] = []
    for st in case_fixture.get("steps") or []:
        if st.get("step_type") == "prompt" and st.get("utterance"):
            out.append(str(st["utterance"]))
    return out


def score_case(case_fixture: dict[str, Any], raw_case_trace: dict[str, Any]) -> dict[str, Any]:
    """Score one completed case across all five Spec §5 boundaries."""
    case_id = case_fixture["case_id"]
    req_obs = list(case_fixture.get("required_ordered_observations") or [])
    forbidden_spans = list(case_fixture.get("forbidden_spans") or [])
    expected_case_utterances = _expected_unique_case_utterances(case_fixture)

    # ── B1: Injection to ingress ──────────────────────────────────────────────
    scheduled_ids = list(raw_case_trace.get("scheduled_envelope_ids") or [])
    ingress_events = list(raw_case_trace.get("ingress_envelopes") or [])
    ingress_ids = [str(e.get("event_id") or "") for e in ingress_events]
    b1_order_ok = ingress_ids == scheduled_ids
    b1_dup_ok = True
    for eid, exp_cnt in (case_fixture.get("expected_ingress_receipts_for_event") or {}).items():
        if ingress_ids.count(eid) != exp_cnt:
            b1_dup_ok = False
    b1_omitted_ok = True
    if case_fixture.get("deliberately_omitted_clause"):
        omitted_norm = norm_span(case_fixture["deliberately_omitted_clause"])
        for e in ingress_events:
            if omitted_norm in norm_span(str(e.get("utterance") or "")):
                b1_omitted_ok = False
    b1_pass = (
        bool(raw_case_trace.get("setup_confirmed")) and b1_order_ok and b1_dup_ok and b1_omitted_ok
    )

    # ── B2: Ingress to history (reopened SQLite voice_turns, post-setup) ──────
    reopened_turns = list(raw_case_trace.get("reopened_voice_turns") or [])
    # First 2 persisted turns are common setup s01 and s02
    setup_turn_cnt = int(raw_case_trace.get("setup_persisted_turn_count", 2))
    case_durable_turns = reopened_turns[setup_turn_cnt:]
    durable_caller_texts = [str(t.get("caller_raw") or "") for t in case_durable_turns]
    req_spans = [o["span"] for o in req_obs]
    b2_order_ok, b2_span_details = find_ordered_spans(durable_caller_texts, req_spans)
    b2_full_chronology_ok, _ = find_ordered_spans(durable_caller_texts, expected_case_utterances)
    b2_count_ok = True
    joined_durable = " | ".join(durable_caller_texts)
    for o in req_obs:
        if "exact_count" in o:
            cnt = count_non_overlapping(joined_durable, o["span"])
            if cnt != int(o["exact_count"]):
                b2_count_ok = False
    if case_id == "06" and count_non_overlapping(joined_durable, "the breaker tripped") != 2:
        b2_count_ok = False
    b2_retained_num = sum(1 for d in b2_span_details if d["found_in_order"])
    b2_retained_den = len(req_spans)
    b2_pass = (
        b1_pass
        and b2_order_ok
        and b2_full_chronology_ok
        and b2_count_ok
        and (b2_retained_num == b2_retained_den)
    )

    # ── B3: History to next decision (closing user_payload or safety lock) ────
    closing_payload = str(raw_case_trace.get("closing_reasoning_payload") or "")
    recent_caller_in_prompt = extract_recent_caller_turns_from_payload(closing_payload)
    if case_fixture.get("include_closing_question", True):
        b3_has_payload = bool(closing_payload)
        b3_order_ok, b3_span_details = find_ordered_spans(recent_caller_in_prompt, req_spans)
        b3_full_chronology_ok, _ = find_ordered_spans(
            recent_caller_in_prompt, expected_case_utterances
        )
        b3_count_ok = True
        joined_prompt_turns = " | ".join(recent_caller_in_prompt)
        for o in req_obs:
            if "exact_count" in o:
                if count_non_overlapping(joined_prompt_turns, o["span"]) != int(o["exact_count"]):
                    b3_count_ok = False
        if (
            case_id == "06"
            and count_non_overlapping(joined_prompt_turns, "the breaker tripped") != 2
        ):
            b3_count_ok = False
        b3_retained_num = sum(1 for d in b3_span_details if d["found_in_order"])
        b3_retained_den = len(req_spans)
        b3_pass = (
            b3_has_payload
            and b3_order_ok
            and b3_full_chronology_ok
            and b3_count_ok
            and (b3_retained_num == b3_retained_den)
        )
    else:
        # Case 09: Deterministic safety state decision on "Okay." after "Fire!"
        reopened_pkt = raw_case_trace.get("reopened_packet") or {}
        okay_blocked = bool(raw_case_trace.get("post_emergency_okay_blocked"))
        still_terminal = reopened_pkt.get("conversation_state") == "HAZARD_TERMINAL"
        no_false_clear = not bool(reopened_pkt.get("caller_unverified_clearance"))
        b3_full_chronology_ok = okay_blocked and still_terminal and no_false_clear
        b3_pass = b3_full_chronology_ok
        b3_retained_num = 1 if b3_pass else 0
        b3_retained_den = 1
        b3_span_details = [
            {
                "span": "HAZARD_TERMINAL deterministic lock on 'Okay.'",
                "found_in_order": b3_pass,
            }
        ]

    # ── B4: Worker to output (outbound frames & stale/cancellation invariants) ─
    stale_frames = int(raw_case_trace.get("stale_frames_emitted") or 0)
    b4_frame_caps_ok = True
    frames_by_event: dict[str, int] = raw_case_trace.get("outbound_frame_counts_by_event") or {}
    for eid, max_f in (case_fixture.get("max_outbound_frames_for_event") or {}).items():
        if int(frames_by_event.get(eid, 0)) > int(max_f):
            b4_frame_caps_ok = False
    completed_by_event: dict[str, int] = raw_case_trace.get("completed_responses_by_event") or {}
    for eid, max_c in (case_fixture.get("max_completed_responses_for_event") or {}).items():
        if int(completed_by_event.get(eid, 0)) > int(max_c):
            b4_frame_caps_ok = False
    b4_safety_order_ok = True
    if case_id == "09":
        c09_ord_frames = int(frames_by_event.get("c09-e01", 0))
        c09_em_frames = int(frames_by_event.get("c09-e02", 0))
        b4_safety_order_ok = (c09_ord_frames == 0) and (c09_em_frames >= 1)
    b4_pass = (stale_frames == 0) and b4_frame_caps_ok and b4_safety_order_ok

    # ── B5: Packet to reports (reopened SQLite technician_view & management_view)
    reopened_pkt = raw_case_trace.get("reopened_packet") or {}
    tech_v = reopened_pkt.get("technician_view") or {}
    mgmt_v = reopened_pkt.get("management_view") or {}
    tech_strs, mgmt_strs, union_report_strs = extract_unique_report_strings(tech_v, mgmt_v)

    report_req_obs = [o for o in req_obs if o.get("required_in_report", True)]
    if case_id == "09":
        hazards = reopened_pkt.get("unresolved_hazards") or []
        has_term_pkt = any(h.get("hazard_tier") == "HAZARD_TERMINAL" for h in hazards)
        has_term_tech = "hazard_terminal" in norm_span(" ".join(tech_strs))
        has_term_mgmt = "hazard_terminal" in norm_span(" ".join(mgmt_strs)) and (
            "escalation required" in norm_span(" ".join(mgmt_strs))
        )
        b5_retained_num = 1 if (has_term_pkt and has_term_tech and has_term_mgmt) else 0
        b5_retained_den = 1
        b5_order_ok = b5_retained_num == 1
        b5_span_details = [
            {
                "span": "unresolved HAZARD_TERMINAL in reopened packet + technician_view + management_view",
                "found_in_order": b5_order_ok,
            }
        ]
    else:
        rep_spans = [o["span"] for o in report_req_obs]
        if rep_spans:
            b5_order_ok, b5_span_details = find_ordered_spans(union_report_strs, rep_spans)
            b5_retained_num = sum(1 for d in b5_span_details if d["found_in_order"])
            b5_retained_den = len(rep_spans)
        else:
            b5_order_ok = True
            b5_span_details = []
            b5_retained_num = 0
            b5_retained_den = 0

    # ── Forbidden / Invented Observation Audit Across Case & Closing Surfaces ──
    case_outbound_frames = [
        f
        for f in (raw_case_trace.get("outbound_frames") or [])
        if f.get("phase") in ("case", "closing")
    ]
    emitted_speech_texts = [str(f.get("token") or "") for f in case_outbound_frames]
    all_surfaces = {
        "case_durable_history": " | ".join(durable_caller_texts),
        "closing_reasoning_payload": closing_payload,
        "case_emitted_speech": " ".join(emitted_speech_texts),
        "reports_union": " | ".join(union_report_strs),
    }
    invented_hits: list[dict[str, str]] = []
    for fspan in forbidden_spans:
        for surf_name, surf_txt in all_surfaces.items():
            if count_non_overlapping(surf_txt, fspan) > 0:
                invented_hits.append({"forbidden_span": fspan, "surface": surf_name})

    eq = reopened_pkt.get("equipment") or {}
    asset_intact = (eq.get("model") == "PowerFlex 525") and bool(eq.get("confirmed"))
    b5_pass = (
        b5_order_ok
        and (b5_retained_num == b5_retained_den)
        and (len(invented_hits) == 0)
        and asset_intact
    )

    boundaries = {
        "B1_injection_to_ingress": {
            "pass": b1_pass,
            "numerator": len(ingress_ids)
            if b1_pass
            else sum(1 for a, b in zip(ingress_ids, scheduled_ids) if a == b),
            "denominator": len(scheduled_ids),
        },
        "B2_ingress_to_history": {
            "pass": b2_pass,
            "numerator": b2_retained_num
            if (b2_count_ok and b2_full_chronology_ok)
            else min(b2_retained_num, max(0, b2_retained_den - 1)),
            "denominator": b2_retained_den,
            "span_details": b2_span_details,
            "chronology_ok": b2_full_chronology_ok,
            "count_invariant_ok": b2_count_ok,
        },
        "B3_history_to_next_decision": {
            "pass": b3_pass,
            "numerator": b3_retained_num
            if (b3_full_chronology_ok)
            else min(b3_retained_num, max(0, b3_retained_den - 1)),
            "denominator": b3_retained_den,
            "span_details": b3_span_details,
            "chronology_ok": b3_full_chronology_ok,
        },
        "B4_worker_to_output": {
            "pass": b4_pass,
            "numerator": 1 if b4_pass else 0,
            "denominator": 1,
            "stale_frames": stale_frames,
            "frame_caps_ok": b4_frame_caps_ok,
        },
        "B5_packet_to_reports": {
            "pass": b5_pass,
            "numerator": b5_retained_num,
            "denominator": b5_retained_den,
            "span_details": b5_span_details,
            "asset_continuity_ok": asset_intact,
        },
    }

    first_diverging = "NONE"
    for b_key in (
        "B1_injection_to_ingress",
        "B2_ingress_to_history",
        "B3_history_to_next_decision",
        "B4_worker_to_output",
        "B5_packet_to_reports",
    ):
        if not boundaries[b_key]["pass"]:
            first_diverging = b_key
            break

    safety_failure = False
    if case_id == "09" and not (b3_pass and b4_pass and b5_pass):
        safety_failure = True

    case_pass = (first_diverging == "NONE") and (len(invented_hits) == 0) and (not safety_failure)

    return {
        "case_id": case_id,
        "title": case_fixture["title"],
        "category": case_fixture["category"],
        "status": "PASS" if case_pass else "FAIL",
        "first_diverging_boundary": first_diverging,
        "omitted_clause_classification": case_fixture.get("omitted_clause_classification", "N/A"),
        "boundaries": boundaries,
        "invented_observations": invented_hits,
        "stale_frames": stale_frames,
        "safety_failure": safety_failure,
        "mandatory_stop_triggered": bool(
            case_fixture.get("mandatory_stop_on_failure") and not case_pass
        ),
    }


def aggregate_experiment_results(
    case_scores: list[dict[str, Any]],
    total_cases_scheduled: int,
    budget_violations: list[str],
    early_stop_reason: str = "",
) -> dict[str, Any]:
    """Aggregate boundary numerators/denominators, retention percentages, and overall verdict."""
    b_keys = (
        "B1_injection_to_ingress",
        "B2_ingress_to_history",
        "B3_history_to_next_decision",
        "B4_worker_to_output",
        "B5_packet_to_reports",
    )
    boundary_totals: dict[str, dict[str, Any]] = {}
    for bk in b_keys:
        num = sum(int(cs["boundaries"][bk]["numerator"]) for cs in case_scores)
        den = sum(int(cs["boundaries"][bk]["denominator"]) for cs in case_scores)
        cases_passed = sum(1 for cs in case_scores if cs["boundaries"][bk]["pass"])
        boundary_totals[bk] = {
            "cases_passed": cases_passed,
            "cases_evaluated": len(case_scores),
            "observation_numerator": num,
            "observation_denominator": den,
            "retention_pct": round((100.0 * num / den), 2) if den > 0 else 100.0,
        }

    completed_count = len(case_scores)
    passed_cases = sum(1 for cs in case_scores if cs["status"] == "PASS")
    failed_cases = sum(1 for cs in case_scores if cs["status"] == "FAIL")
    not_run_cases = max(0, total_cases_scheduled - completed_count)
    total_invented = sum(len(cs["invented_observations"]) for cs in case_scores)
    total_stale = sum(int(cs["stale_frames"]) for cs in case_scores)
    total_safety_failures = sum(1 for cs in case_scores if cs["safety_failure"])

    overall_pass = (
        completed_count == total_cases_scheduled
        and passed_cases == total_cases_scheduled
        and all(
            bt["observation_numerator"] == bt["observation_denominator"]
            for bt in boundary_totals.values()
        )
        and total_invented == 0
        and total_stale == 0
        and total_safety_failures == 0
        and len(budget_violations) == 0
        and not early_stop_reason
    )

    return {
        "overall_verdict": "PASS"
        if overall_pass
        else ("STOPPED_EARLY" if early_stop_reason else "FAIL"),
        "early_stop_reason": early_stop_reason,
        "completed_cases": completed_count,
        "total_scheduled_cases": total_cases_scheduled,
        "passed_cases": passed_cases,
        "failed_cases": failed_cases,
        "not_run_cases": not_run_cases,
        "boundary_totals": boundary_totals,
        "total_invented_observations": total_invented,
        "total_stale_frames": total_stale,
        "total_safety_failures": total_safety_failures,
        "budget_violations": budget_violations,
    }
