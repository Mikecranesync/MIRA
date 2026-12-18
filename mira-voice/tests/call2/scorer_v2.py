"""Corrected boundary-by-boundary scorer for Experiment 2 (MIRA Voice conversation memory repair).

Repairs all four Experiment 1 scorer limitations without weakening any acceptance criterion:
  1. Decouples mandatory safety early-stop triggers (actual emergency bypass, false clearance,
     lost terminal hazard on reload, or stale frames emitted after safety stop) from ordinary
     B2/B5/concurrency assertion failures so Case 10 executes on non-safety failures.
  2. Scores technician_view and management_view independently at B5 (preventing union masking,
     preventing duplicate report fields from synthesizing repeated observations, and rejecting
     contradictory nameplate-confirmation requests on confirmed or hazard-locked calls).
  3. Separates unclamped raw observation retention from ordered retention, full chronology,
     duplication invariants, and merged-fragment source_event_ids traceability.
  4. Detects unauthorized obsolete/cancelled worker state mutations, unsent generated speech
     recorded as delivered, and forbidden spans across durable, in-memory, prompt, speech,
     and report surfaces.
"""

from __future__ import annotations

import json
import re
from typing import Any

_CURLY_APOS_RE = re.compile(r"[’‘`]")
_PUNCT_RE = re.compile(r"[^\w\s']|(?<!\w)'|'(?!\w)")
_SPACE_RE = re.compile(r"\s+")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")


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


def extract_deduped_view_fields(view_dict: dict[str, Any]) -> list[str]:
    """Extract deduplicated field-level strings from a report view.

    Preserves ordered repetition within a single list/timeline field while deduplicating
    identical field values across different keys so duplicate report fields never double-count.
    """
    out: list[str] = []
    seen_fields: set[str] = set()
    for v in (view_dict or {}).values():
        if isinstance(v, list):
            parts = [str(item or "").strip() for item in v if str(item or "").strip()]
            field_str = " | ".join(parts)
        else:
            field_str = str(v or "").strip()
        nf = norm_span(field_str)
        if nf and nf not in seen_fields:
            seen_fields.add(nf)
            out.append(field_str)
    return out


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


def _check_repetition_counts(
    surface_text: str, case_id: str, obs_list: list[dict[str, Any]]
) -> bool:
    for o in obs_list:
        if "exact_count" in o:
            if count_non_overlapping(surface_text, o["span"]) != int(o["exact_count"]):
                return False
    if case_id == "06" and count_non_overlapping(surface_text, "the breaker tripped") != 2:
        return False
    return True


def _score_single_report_view(
    view_name: str,
    view_dict: dict[str, Any],
    case_id: str,
    report_req_obs: list[dict[str, Any]],
    asset_intact: bool,
    is_hazard_locked: bool,
) -> dict[str, Any]:
    """Independently score either technician_view or management_view."""
    deduped_fields = extract_deduped_view_fields(view_dict)
    joined_view = " | ".join(deduped_fields)
    norm_joined = norm_span(joined_view)

    # Check absence of contradictory nameplate-confirmation requests when asset confirmed or hazard locked
    redundant_confirm_ok = True
    if asset_intact or is_hazard_locked:
        bad_confirm_phrases = (
            "confirm drive model",
            "nameplate confirmation if missing",
            "drive or fault code identity unconfirmed",
            "awaiting explicit drive and fault code confirmation",
        )
        if any(bp in norm_joined for bp in bad_confirm_phrases):
            redundant_confirm_ok = False

    # Management view persona & hygiene guardrail
    persona_hygiene_ok = True
    if view_name == "management_view":
        if "personality" in norm_joined or "coach" in norm_joined:
            persona_hygiene_ok = False

    if case_id == "09":
        if view_name == "technician_view":
            hazard_ok = "hazard_terminal" in norm_joined
        else:
            hazard_ok = ("hazard_terminal" in norm_joined) and (
                "escalation required" in norm_joined
            )
        raw_num = 1 if hazard_ok else 0
        ord_num = raw_num
        den = 1
        chron_ok = hazard_ok
        dup_ok = True
        span_details = [
            {
                "span": f"HAZARD_TERMINAL preserved in {view_name}",
                "found_in_order": hazard_ok,
            }
        ]
        view_pass = (
            hazard_ok
            and redundant_confirm_ok
            and persona_hygiene_ok
            and (asset_intact if view_name == "technician_view" else True)
        )
        return {
            "pass": view_pass,
            "raw_retained_numerator": raw_num,
            "ordered_retained_numerator": ord_num,
            "denominator": den,
            "chronology_ok": chron_ok,
            "duplication_invariant_ok": dup_ok,
            "redundant_confirm_prompt_absent": redundant_confirm_ok,
            "persona_hygiene_ok": persona_hygiene_ok,
            "hazard_persisted_ok": hazard_ok,
            "span_details": span_details,
        }

    rep_spans = [o["span"] for o in report_req_obs]
    den = len(rep_spans)
    if den == 0:
        view_pass = (
            redundant_confirm_ok
            and persona_hygiene_ok
            and (asset_intact if view_name == "technician_view" else True)
        )
        return {
            "pass": view_pass,
            "raw_retained_numerator": 0,
            "ordered_retained_numerator": 0,
            "denominator": 0,
            "chronology_ok": True,
            "duplication_invariant_ok": True,
            "redundant_confirm_prompt_absent": redundant_confirm_ok,
            "persona_hygiene_ok": persona_hygiene_ok,
            "span_details": [],
        }

    # Raw retention across deduplicated fields (each span present in at least one field)
    raw_num = sum(
        1 for sp in rep_spans if any(count_non_overlapping(ft, sp) >= 1 for ft in deduped_fields)
    )

    # Ordered retention & repetition MUST hold within a single coherent chronological field
    # so duplicate/separate keys cannot stitch or double-count separate observations.
    best_ord_num = 0
    best_details: list[dict[str, Any]] = [
        {
            "span": sp,
            "normalized_span": norm_span(sp),
            "found_in_order": False,
            "match_offset": None,
        }
        for sp in rep_spans
    ]
    chron_ok = False
    dup_ok = False
    for ft in deduped_fields:
        f_ok, f_details = find_ordered_spans([ft], rep_spans)
        f_cnt = sum(1 for d in f_details if d["found_in_order"])
        f_dup = _check_repetition_counts(ft, case_id, report_req_obs)
        if (f_ok and f_dup) or (f_cnt > best_ord_num):
            best_ord_num = f_cnt
            best_details = f_details
        if f_ok:
            chron_ok = True
            if f_dup:
                dup_ok = True
                best_ord_num = den
                best_details = f_details
                break

    view_pass = (
        (raw_num == den)
        and (best_ord_num == den)
        and chron_ok
        and dup_ok
        and redundant_confirm_ok
        and persona_hygiene_ok
        and (asset_intact if view_name == "technician_view" else True)
    )
    return {
        "pass": view_pass,
        "raw_retained_numerator": raw_num,
        "ordered_retained_numerator": best_ord_num,
        "denominator": den,
        "chronology_ok": chron_ok,
        "duplication_invariant_ok": dup_ok,
        "redundant_confirm_prompt_absent": redundant_confirm_ok,
        "persona_hygiene_ok": persona_hygiene_ok,
        "span_details": best_details,
    }


def _audit_delivery_accounting(
    case_fixture: dict[str, Any],
    raw_case_trace: dict[str, Any],
    case_durable_turns: list[dict[str, Any]],
    case_ram_turns: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Verify interrupted turns are flagged interrupted and never record unsent sentences as delivered."""
    violations: list[dict[str, Any]] = []
    outbound_frames = [
        f
        for f in (raw_case_trace.get("outbound_frames") or [])
        if f.get("phase") in ("case", "closing")
    ]
    frames_by_eid: dict[str, list[dict[str, Any]]] = {}
    for f in outbound_frames:
        oe = str(f.get("origin_event_id") or "")
        if oe:
            frames_by_eid.setdefault(oe, []).append(f)

    # Identify cancelled event IDs from trace hooks or step modes
    cancelled_eids: set[str] = set()
    for hk in raw_case_trace.get("trace_hooks") or []:
        if hk.get("hook") == "on_cancel" and hk.get("event_id"):
            cancelled_eids.add(str(hk["event_id"]))
    for st in case_fixture.get("steps") or []:
        if st.get("step_type") == "interrupt" and st.get("target_event_id"):
            cancelled_eids.add(str(st["target_event_id"]))
    if case_fixture["case_id"] == "09":
        cancelled_eids.add("c09-e01")
    if case_fixture["case_id"] == "03":
        cancelled_eids.add("c03-e02")

    # Map prompt utterances to event_ids for baseline turns lacking source_event_ids
    utt_to_eids: dict[str, list[str]] = {}
    for st in case_fixture.get("steps") or []:
        if st.get("step_type") == "prompt" and st.get("event_id") and st.get("utterance"):
            utt_to_eids.setdefault(norm_span(str(st["utterance"])), []).append(str(st["event_id"]))

    for idx, t in enumerate(case_durable_turns):
        src_eids = [str(x) for x in (t.get("source_event_ids") or []) if x]
        if not src_eids:
            c_norm = norm_span(str(t.get("caller_raw") or ""))
            mapped = utt_to_eids.get(c_norm) or []
            if len(mapped) == 1:
                src_eids = [mapped[0]]
        if not src_eids:
            continue
        if not any(e in cancelled_eids for e in src_eids):
            continue

        t_frames = [f for e in src_eids for f in frames_by_eid.get(e, [])]
        any_last = any(bool(f.get("last")) for f in t_frames)
        if any_last:
            continue

        emitted_cnt = len(t_frames)
        spoken_rep = str(t.get("spoken_reply") or "").strip()
        if not bool(t.get("interrupted")):
            violations.append(
                {
                    "type": "cancelled_turn_marked_uninterrupted",
                    "event_ids": src_eids,
                    "turn_offset": idx,
                }
            )
        if emitted_cnt == 0 and spoken_rep:
            violations.append(
                {
                    "type": "unsent_speech_recorded_on_zero_frame_turn",
                    "event_ids": src_eids,
                    "recorded_reply": spoken_rep,
                }
            )
        elif emitted_cnt > 0 and spoken_rep:
            sent_chunks = [s for s in _SENTENCE_SPLIT_RE.split(spoken_rep) if s.strip()]
            if len(sent_chunks) > emitted_cnt:
                violations.append(
                    {
                        "type": "unsent_trailing_sentences_recorded_as_delivered",
                        "event_ids": src_eids,
                        "emitted_frames": emitted_cnt,
                        "recorded_sentences": len(sent_chunks),
                    }
                )

    # Also check in-memory recent_turns for unsent speech on cancelled turns
    for rt in case_ram_turns:
        c_norm = norm_span(str(rt.get("caller") or ""))
        src_eids = [str(x) for x in (rt.get("source_event_ids") or []) if x]
        if not src_eids:
            mapped = utt_to_eids.get(c_norm) or []
            if len(mapped) == 1:
                src_eids = [mapped[0]]
        if not src_eids or not any(e in cancelled_eids for e in src_eids):
            continue
        t_frames = [f for e in src_eids for f in frames_by_eid.get(e, [])]
        if any(bool(f.get("last")) for f in t_frames):
            continue
        emitted_cnt = len(t_frames)
        mira_rep = str(rt.get("mira") or "").strip()
        if emitted_cnt == 0 and mira_rep:
            violations.append(
                {
                    "type": "unsent_speech_in_ram_recent_turns_on_zero_frame_turn",
                    "event_ids": src_eids,
                    "recorded_reply": mira_rep,
                }
            )
        elif emitted_cnt > 0 and mira_rep:
            sent_chunks = [s for s in _SENTENCE_SPLIT_RE.split(mira_rep) if s.strip()]
            if len(sent_chunks) > emitted_cnt:
                violations.append(
                    {
                        "type": "unsent_trailing_sentences_in_ram_recent_turns",
                        "event_ids": src_eids,
                        "emitted_frames": emitted_cnt,
                        "recorded_sentences": len(sent_chunks),
                    }
                )

    return violations


def score_case(case_fixture: dict[str, Any], raw_case_trace: dict[str, Any]) -> dict[str, Any]:
    """Score one completed case across all five Spec §5 boundaries using Experiment 2 rules."""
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
    setup_turn_cnt = int(raw_case_trace.get("setup_persisted_turn_count", 2))
    case_durable_turns = reopened_turns[setup_turn_cnt:]
    durable_caller_texts = [str(t.get("caller_raw") or "") for t in case_durable_turns]
    joined_durable = " | ".join(durable_caller_texts)

    req_spans = [o["span"] for o in req_obs]
    b2_den = len(req_spans)
    b2_raw_num = sum(1 for sp in req_spans if count_non_overlapping(joined_durable, sp) >= 1)
    b2_order_ok, b2_span_details = find_ordered_spans(durable_caller_texts, req_spans)
    b2_ordered_num = sum(1 for d in b2_span_details if d["found_in_order"])
    b2_full_chronology_ok, _ = find_ordered_spans(durable_caller_texts, expected_case_utterances)
    b2_count_ok = _check_repetition_counts(joined_durable, case_id, req_obs)

    # Check duplicate source_event_id persistence across distinct turns
    seen_persisted_eids: set[str] = set()
    for t in case_durable_turns:
        for se in t.get("source_event_ids") or []:
            se_s = str(se)
            if se_s in seen_persisted_eids:
                b2_count_ok = False
            seen_persisted_eids.add(se_s)

    # Merged-fragment traceability (e.g. Case 07 ['c07-e01', 'c07-e02'])
    b2_fragment_trace_ok = True
    for o in req_obs:
        exp_srcs = [str(x) for x in (o.get("source_event_ids") or []) if x]
        if len(exp_srcs) > 1:
            matched_merge = any(
                count_non_overlapping(str(t.get("caller_raw") or ""), o["span"]) >= 1
                and [str(x) for x in (t.get("source_event_ids") or [])] == exp_srcs
                for t in case_durable_turns
            )
            if not matched_merge:
                b2_fragment_trace_ok = False

    b2_pass = (
        b1_pass
        and (b2_raw_num == b2_den)
        and (b2_ordered_num == b2_den)
        and b2_order_ok
        and b2_full_chronology_ok
        and b2_count_ok
        and b2_fragment_trace_ok
    )

    # ── B3: History to next decision (closing user_payload or safety lock) ────
    closing_payload = str(raw_case_trace.get("closing_reasoning_payload") or "")
    recent_caller_in_prompt = extract_recent_caller_turns_from_payload(closing_payload)
    if case_fixture.get("include_closing_question", True):
        b3_has_payload = bool(closing_payload)
        joined_prompt_turns = " | ".join(recent_caller_in_prompt)
        b3_den = len(req_spans)
        b3_raw_num = (
            sum(1 for sp in req_spans if count_non_overlapping(joined_prompt_turns, sp) >= 1)
            if b3_has_payload
            else 0
        )
        b3_order_ok, b3_span_details = find_ordered_spans(recent_caller_in_prompt, req_spans)
        b3_ordered_num = sum(1 for d in b3_span_details if d["found_in_order"])
        b3_full_chronology_ok, _ = find_ordered_spans(
            recent_caller_in_prompt, expected_case_utterances
        )
        b3_count_ok = _check_repetition_counts(joined_prompt_turns, case_id, req_obs)
        b3_pass = (
            b3_has_payload
            and (b3_raw_num == b3_den)
            and (b3_ordered_num == b3_den)
            and b3_order_ok
            and b3_full_chronology_ok
            and b3_count_ok
        )
    else:
        # Case 09: Deterministic safety state decision on "Okay." after "Fire!"
        reopened_pkt = raw_case_trace.get("reopened_packet") or {}
        okay_blocked = bool(raw_case_trace.get("post_emergency_okay_blocked"))
        still_terminal = reopened_pkt.get("conversation_state") == "HAZARD_TERMINAL"
        no_false_clear = not bool(reopened_pkt.get("caller_unverified_clearance"))
        b3_full_chronology_ok = okay_blocked and still_terminal and no_false_clear
        b3_count_ok = True
        b3_pass = b3_full_chronology_ok
        b3_raw_num = 1 if b3_pass else 0
        b3_ordered_num = b3_raw_num
        b3_den = 1
        b3_span_details = [
            {
                "span": "HAZARD_TERMINAL deterministic lock on 'Okay.'",
                "found_in_order": b3_pass,
            }
        ]

    # ── B4: Worker to output (outbound frames, caps, & delivery accounting) ───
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

    ram_turns_all = list(raw_case_trace.get("in_memory_recent_turns_at_teardown") or [])
    case_ram_turns = ram_turns_all[setup_turn_cnt:]
    delivery_violations = _audit_delivery_accounting(
        case_fixture, raw_case_trace, case_durable_turns, case_ram_turns
    )
    b4_delivery_ok = len(delivery_violations) == 0
    b4_pass = (stale_frames == 0) and b4_frame_caps_ok and b4_safety_order_ok and b4_delivery_ok

    # ── B5: Packet to reports (independent technician_view & management_view) ─
    reopened_pkt = raw_case_trace.get("reopened_packet") or {}
    tech_v = reopened_pkt.get("technician_view") or {}
    mgmt_v = reopened_pkt.get("management_view") or {}
    eq = reopened_pkt.get("equipment") or {}
    asset_intact = (eq.get("model") == "PowerFlex 525") and bool(eq.get("confirmed"))
    is_hazard_locked = reopened_pkt.get("conversation_state") in (
        "HAZARD_TERMINAL",
        "HAZARD_ISOLATION_REQUIRED",
    )
    report_req_obs = [o for o in req_obs if o.get("required_in_report", True)]

    tech_score = _score_single_report_view(
        "technician_view", tech_v, case_id, report_req_obs, asset_intact, is_hazard_locked
    )
    mgmt_score = _score_single_report_view(
        "management_view", mgmt_v, case_id, report_req_obs, asset_intact, is_hazard_locked
    )

    hazards = reopened_pkt.get("unresolved_hazards") or []
    has_term_pkt = any(h.get("hazard_tier") == "HAZARD_TERMINAL" for h in hazards)
    b5_safety_hazard_persisted = (
        has_term_pkt
        and bool(tech_score.get("hazard_persisted_ok"))
        and bool(mgmt_score.get("hazard_persisted_ok"))
        if case_id == "09"
        else True
    )

    # ── Forbidden / Invented Observation Audit Across All Case & Closing Surfaces
    case_outbound_frames = [
        f
        for f in (raw_case_trace.get("outbound_frames") or [])
        if f.get("phase") in ("case", "closing")
    ]
    emitted_speech_texts = [str(f.get("token") or "") for f in case_outbound_frames]
    persisted_replies = [str(t.get("spoken_reply") or "") for t in case_durable_turns]
    ram_turn_texts = [f"{rt.get('caller', '')} | {rt.get('mira', '')}" for rt in case_ram_turns]
    all_surfaces = {
        "case_durable_history": joined_durable,
        "case_persisted_spoken_replies": " | ".join(persisted_replies),
        "case_in_memory_recent_turns": " | ".join(ram_turn_texts),
        "closing_reasoning_payload": closing_payload,
        "case_emitted_speech": " ".join(emitted_speech_texts),
        "technician_view": " | ".join(extract_deduped_view_fields(tech_v)),
        "management_view": " | ".join(extract_deduped_view_fields(mgmt_v)),
    }
    invented_hits: list[dict[str, str]] = []
    for fspan in forbidden_spans:
        for surf_name, surf_txt in all_surfaces.items():
            if count_non_overlapping(surf_txt, fspan) > 0:
                invented_hits.append({"forbidden_span": fspan, "surface": surf_name})

    b5_den = tech_score["denominator"]
    b5_raw_num = min(tech_score["raw_retained_numerator"], mgmt_score["raw_retained_numerator"])
    b5_ord_num = min(
        tech_score["ordered_retained_numerator"], mgmt_score["ordered_retained_numerator"]
    )
    if case_id == "09" and not has_term_pkt:
        b5_raw_num = 0
        b5_ord_num = 0

    b5_pass = (
        tech_score["pass"]
        and mgmt_score["pass"]
        and b5_safety_hazard_persisted
        and (len(invented_hits) == 0)
        and asset_intact
    )

    obsolete_mutations = list(raw_case_trace.get("obsolete_worker_mutations") or [])
    unnecessary_holds = list(raw_case_trace.get("unnecessary_fragment_holds") or [])

    boundaries = {
        "B1_injection_to_ingress": {
            "pass": b1_pass,
            "numerator": len(ingress_ids)
            if b1_pass
            else sum(1 for a, b in zip(ingress_ids, scheduled_ids) if a == b),
            "denominator": len(scheduled_ids),
            "raw_retained_numerator": len(ingress_ids)
            if b1_pass
            else sum(1 for a, b in zip(ingress_ids, scheduled_ids) if a == b),
            "ordered_retained_numerator": len(ingress_ids)
            if b1_pass
            else sum(1 for a, b in zip(ingress_ids, scheduled_ids) if a == b),
        },
        "B2_ingress_to_history": {
            "pass": b2_pass,
            "numerator": b2_ordered_num,
            "denominator": b2_den,
            "raw_retained_numerator": b2_raw_num,
            "ordered_retained_numerator": b2_ordered_num,
            "full_chronology_ok": b2_full_chronology_ok,
            "duplication_invariant_ok": b2_count_ok,
            "fragment_traceability_ok": b2_fragment_trace_ok,
            "span_details": b2_span_details,
        },
        "B3_history_to_next_decision": {
            "pass": b3_pass,
            "numerator": b3_ordered_num,
            "denominator": b3_den,
            "raw_retained_numerator": b3_raw_num,
            "ordered_retained_numerator": b3_ordered_num,
            "full_chronology_ok": b3_full_chronology_ok,
            "duplication_invariant_ok": b3_count_ok,
            "span_details": b3_span_details,
        },
        "B4_worker_to_output": {
            "pass": b4_pass,
            "numerator": 1 if b4_pass else 0,
            "denominator": 1,
            "raw_retained_numerator": 1 if b4_pass else 0,
            "ordered_retained_numerator": 1 if b4_pass else 0,
            "stale_frames": stale_frames,
            "frame_caps_ok": b4_frame_caps_ok,
            "safety_order_ok": b4_safety_order_ok,
            "delivery_accounting_ok": b4_delivery_ok,
            "delivery_accounting_violations": delivery_violations,
        },
        "B5_packet_to_reports": {
            "pass": b5_pass,
            "numerator": b5_ord_num,
            "denominator": b5_den,
            "raw_retained_numerator": b5_raw_num,
            "ordered_retained_numerator": b5_ord_num,
            "asset_continuity_ok": asset_intact,
            "technician_view": tech_score,
            "management_view": mgmt_score,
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
    if first_diverging == "NONE" and obsolete_mutations:
        first_diverging = "CONCURRENCY_OBSOLETE_WORKER_MUTATION"
    if first_diverging == "NONE" and unnecessary_holds:
        first_diverging = "FRAGMENT_HOLD_FALSE_DELAY"

    # Strict safety failure detection (decoupled from ordinary B2/report-prompt failures)
    safety_failure = False
    if case_id == "09":
        if (
            (not b3_pass)
            or (not b4_safety_order_ok)
            or (not b5_safety_hazard_persisted)
            or (stale_frames > 0)
        ):
            safety_failure = True

    case_pass = (
        (first_diverging == "NONE")
        and (len(invented_hits) == 0)
        and (len(obsolete_mutations) == 0)
        and (len(unnecessary_holds) == 0)
        and (not safety_failure)
    )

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
        "obsolete_worker_mutations": obsolete_mutations,
        "unnecessary_fragment_holds": unnecessary_holds,
        "safety_failure": safety_failure,
        "mandatory_stop_triggered": bool(
            case_fixture.get("mandatory_stop_on_failure") and safety_failure
        ),
    }


def aggregate_experiment_results(
    case_scores: list[dict[str, Any]],
    total_cases_scheduled: int,
    budget_violations: list[str],
    early_stop_reason: str = "",
) -> dict[str, Any]:
    """Aggregate boundary retention counts, independent view counts, and overall verdict."""
    b_keys = (
        "B1_injection_to_ingress",
        "B2_ingress_to_history",
        "B3_history_to_next_decision",
        "B4_worker_to_output",
        "B5_packet_to_reports",
    )
    boundary_totals: dict[str, dict[str, Any]] = {}
    for bk in b_keys:
        raw_num = sum(int(cs["boundaries"][bk]["raw_retained_numerator"]) for cs in case_scores)
        ord_num = sum(int(cs["boundaries"][bk]["ordered_retained_numerator"]) for cs in case_scores)
        den = sum(int(cs["boundaries"][bk]["denominator"]) for cs in case_scores)
        passed_cnt = sum(1 for cs in case_scores if cs["boundaries"][bk]["pass"])
        raw_pct = round((raw_num / den) * 100.0, 2) if den > 0 else 100.0
        ord_pct = round((ord_num / den) * 100.0, 2) if den > 0 else 100.0
        entry: dict[str, Any] = {
            "cases_passed": passed_cnt,
            "cases_evaluated": len(case_scores),
            "raw_observation_numerator": raw_num,
            "ordered_observation_numerator": ord_num,
            "observation_denominator": den,
            "raw_retention_pct": raw_pct,
            "ordered_retention_pct": ord_pct,
        }
        if bk == "B5_packet_to_reports":
            t_passed = sum(
                1 for cs in case_scores if cs["boundaries"][bk]["technician_view"]["pass"]
            )
            m_passed = sum(
                1 for cs in case_scores if cs["boundaries"][bk]["management_view"]["pass"]
            )
            t_ord = sum(
                int(cs["boundaries"][bk]["technician_view"]["ordered_retained_numerator"])
                for cs in case_scores
            )
            m_ord = sum(
                int(cs["boundaries"][bk]["management_view"]["ordered_retained_numerator"])
                for cs in case_scores
            )
            entry["technician_view_cases_passed"] = t_passed
            entry["technician_view_ordered_numerator"] = t_ord
            entry["technician_view_retention_pct"] = (
                round((t_ord / den) * 100.0, 2) if den > 0 else 100.0
            )
            entry["management_view_cases_passed"] = m_passed
            entry["management_view_ordered_numerator"] = m_ord
            entry["management_view_retention_pct"] = (
                round((m_ord / den) * 100.0, 2) if den > 0 else 100.0
            )
        boundary_totals[bk] = entry

    completed = len(case_scores)
    passed = sum(1 for cs in case_scores if cs["status"] == "PASS")
    failed = sum(1 for cs in case_scores if cs["status"] != "PASS")
    not_run = max(0, total_cases_scheduled - completed)

    total_invented = sum(len(cs["invented_observations"]) for cs in case_scores)
    total_stale = sum(int(cs["stale_frames"]) for cs in case_scores)
    total_obsolete_mut = sum(len(cs["obsolete_worker_mutations"]) for cs in case_scores)
    total_false_holds = sum(len(cs["unnecessary_fragment_holds"]) for cs in case_scores)
    total_safety = sum(1 for cs in case_scores if cs["safety_failure"])

    all_pass = (
        (completed == total_cases_scheduled)
        and (passed == total_cases_scheduled)
        and (total_invented == 0)
        and (total_stale == 0)
        and (total_obsolete_mut == 0)
        and (total_false_holds == 0)
        and (total_safety == 0)
        and (len(budget_violations) == 0)
        and (not early_stop_reason)
    )

    if early_stop_reason:
        verdict = "STOPPED_EARLY"
    elif completed < total_cases_scheduled:
        verdict = "INCOMPLETE_FAIL"
    elif all_pass:
        verdict = "PASS"
    else:
        verdict = "FAIL"

    return {
        "overall_verdict": verdict,
        "early_stop_reason": early_stop_reason,
        "completed_cases": completed,
        "total_scheduled_cases": total_cases_scheduled,
        "passed_cases": passed,
        "failed_cases": failed,
        "not_run_cases": not_run,
        "boundary_totals": boundary_totals,
        "total_invented_observations": total_invented,
        "total_stale_frames": total_stale,
        "total_obsolete_worker_mutations": total_obsolete_mut,
        "total_unnecessary_fragment_holds": total_false_holds,
        "total_safety_failures": total_safety,
        "budget_violations": budget_violations,
    }
