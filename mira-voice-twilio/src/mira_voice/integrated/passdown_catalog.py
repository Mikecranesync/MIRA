"""Integrated manual citation matching & unsaved passdown draft builder ($0 offline).

Reuses `OEMCitation`, `OEMKnowledgeStore`, and `_format_citation_for_field` without
modifying the 20-entry competition `oem_summaries_public.json` manifest.
Never fabricates OEM manual numbers, revisions, or page numbers for unsupported models.
"""

from __future__ import annotations

import re
from typing import Any, Optional, Sequence

from mira_voice.integrated.ws_relay import _format_citation_for_field, _match_oem_citations
from mira_voice.interfaces import EvidenceProvider
from mira_voice.oem_knowledge import OEMCitation, OEMKnowledgeStore

# Verified supplemental OEM manual entries for Integrated Service Manager jobs
# (kept separate from the frozen 20-entry competition fixture manifest).
SUPPLEMENTAL_OEM_CITATIONS: tuple[OEMCitation, ...] = (
    OEMCitation(
        entry_id="automationdirect-gs10-ch5-p214",
        manufacturer="AutomationDirect",
        model="DURApulse GS10",
        fault_code="OC",
        publication_id="GS10-M",
        revision="2nd Ed.",
        page_number=214,
        official_public_url=(
            "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf#page=214"
        ),
        original_cited_summary=(
            "DURApulse GS10 User Manual (GS10-M, Ch. 5 Troubleshooting & Fault Codes, p. 214): "
            "Review keypad fault history (P00.20-P00.25), verify motor nameplate FLA (P01.01) "
            "and acceleration ramp (P01.12), and inspect motor/load condition before reset."
        ),
        safety_notes=(
            "Apply full LOTO, disconnect all input power, wait for DC bus capacitor discharge "
            "per GS10-M safety warnings, and verify zero voltage before touching terminals."
        ),
        non_claims=(
            "Does not prove motor winding failure or authorize drive restart without field "
            "isolation and technician verification."
        ),
        record_type="FAULT",
        verified=True,
    ),
    OEMCitation(
        entry_id="automationdirect-gs20-ch5-p228",
        manufacturer="AutomationDirect",
        model="DURApulse GS20",
        fault_code="OC",
        publication_id="GS20-M",
        revision="2nd Ed.",
        page_number=228,
        official_public_url=(
            "https://cdn.automationdirect.com/static/manuals/gs20m/gs20m.pdf#page=228"
        ),
        original_cited_summary=(
            "DURApulse GS20 User Manual (GS20-M, Ch. 5 Troubleshooting & Fault Codes, p. 228): "
            "Check keypad fault log, verify motor parameters and STO/interlock inputs, and "
            "confirm mechanical load freedom before any reset."
        ),
        safety_notes=(
            "Apply full LOTO, wait for DC bus capacitor discharge, and confirm zero voltage "
            "with a rated meter before opening terminals."
        ),
        non_claims=(
            "Does not prove root cause or authorize restart without technician verification."
        ),
        record_type="FAULT",
        verified=True,
    ),
)

# Ordered canonical model recognizers -> (pattern, canonical_label, citation_model_substring)
_SUPPORTED_MODEL_PATTERNS: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (
        re.compile(r"\b(?:durapulse\s+)?gs[-\s]?10\b", re.I),
        "AutomationDirect DURApulse GS10",
        "gs10",
    ),
    (
        re.compile(r"\b(?:durapulse\s+)?gs[-\s]?20\b", re.I),
        "AutomationDirect DURApulse GS20",
        "gs20",
    ),
    (re.compile(r"\b(?:abb\s+)?acs[-\s]?150\b", re.I), "ABB ACS150", "acs150"),
    (re.compile(r"\b(?:abb\s+)?acs[-\s]?580\b", re.I), "ABB ACS580", "acs580"),
    (re.compile(r"\b(?:abb\s+)?acs[-\s]?880\b", re.I), "ABB ACS880", "acs880"),
    (
        re.compile(r"\b(?:allen[-\s]?bradley\s+)?(?:power\s*flex|pf)[-\s]?525\b", re.I),
        "Allen-Bradley PowerFlex 525",
        "powerflex 525",
    ),
    (
        re.compile(r"\b(?:siemens\s+)?(?:sinamics\s+)?g120\b", re.I),
        "Siemens SINAMICS G120",
        "g120",
    ),
    (
        re.compile(r"\b(?:siemens\s+)?(?:simatic\s+)?s7[-\s]?1200\b", re.I),
        "Siemens SIMATIC S7-1200",
        "s7-1200",
    ),
    (
        re.compile(r"\b(?:schneider\s+)?(?:altivar\s+)?atv[-\s]?320\b", re.I),
        "Schneider Electric Altivar Machine ATV320",
        "atv320",
    ),
    (re.compile(r"\b(?:yaskawa\s+)?ga[-\s]?500\b", re.I), "Yaskawa GA500", "ga500"),
    (
        re.compile(r"\b(?:danfoss\s+)?(?:vlt\s+)?fc[-\s]?302\b", re.I),
        "Danfoss VLT AutomationDrive FC 302",
        "fc 302",
    ),
    (
        re.compile(r"\b(?:allen[-\s]?bradley\s+)?controllogix\s*5580\b", re.I),
        "Allen-Bradley ControlLogix 5580",
        "controllogix 5580",
    ),
    (re.compile(r"\b(?:omron\s+)?(?:sysmac\s+)?nx1p2\b", re.I), "Omron SYSMAC NX1P2", "nx1p2"),
    (
        re.compile(r"\b(?:sew[-\s]?eurodrive\s+)?movidrive\b", re.I),
        "SEW-EURODRIVE MOVIDRIVE MDX60B/61B",
        "movidrive",
    ),
    (
        re.compile(r"\b(?:ifm\s+)?al1100\b", re.I),
        "ifm electronic AL1100 IO-Link Master",
        "al1100",
    ),
)

# Extracts an explicit model token for unsupported-model reporting (e.g. "GS99", "XYZ-9999").
_GENERIC_MODEL_TOKEN_RE = re.compile(
    r"\b([A-Z]{2,}[A-Z0-9]*(?:-[A-Z0-9]+)+|[A-Z]{2,}\d{2,}[A-Z0-9]*)\b",
    re.I,
)
_IGNORED_TOKENS = frozenset({"VFD", "PLC", "HMI", "OEM", "LOTO", "VAC", "VDC", "FLA", "PDF"})


def all_verified_citations(oem_store: EvidenceProvider) -> list[OEMCitation]:
    """Return all verified OEM citations (competition store + integrated supplemental)."""
    out: list[OEMCitation] = list(SUPPLEMENTAL_OEM_CITATIONS)
    if isinstance(oem_store, OEMKnowledgeStore):
        out.extend(oem_store.list_citations())
    return out


def extract_model_from_text(text: str) -> tuple[str, Optional[str]]:
    """Return `(display_model, supported_key)` where `supported_key` is None if unsupported."""
    clean = str(text or "").strip()
    if not clean:
        return ("Unspecified Equipment", None)
    for pat, label, key in _SUPPORTED_MODEL_PATTERNS:
        if pat.search(clean):
            return (label, key)
    # Check for explicit unrecognized model token (e.g. "XYZ-9999", "GS99", "ZetaTron 9999")
    for m in _GENERIC_MODEL_TOKEN_RE.finditer(clean):
        tok = m.group(1)
        if tok.upper() not in _IGNORED_TOKENS:
            return (tok, None)
    # Fall back to the trimmed text if short (e.g. direct model name passed by correction UI)
    if len(clean) <= 64 and "\n" not in clean:
        return (clean, None)
    return ("Unspecified Equipment", None)


def match_manual_citations(
    oem_store: EvidenceProvider,
    query: str,
    *,
    explicit_model: Optional[str] = None,
) -> tuple[str, list[OEMCitation], bool]:
    """Resolve verified OEM manual pages strictly for the requested/corrected model.

    Returns `(resolved_model_label, matched_citations, is_supported)`.
    Never fabricates a citation and never leaks a citation from a different model.
    """
    target_text = str(explicit_model or query or "").strip()
    model_label, supported_key = extract_model_from_text(target_text)
    if supported_key is None and explicit_model:
        # Caller explicitly named an unsupported model -> strict abstention!
        return (model_label, [], False)

    if supported_key is None:
        # Try extracting a supported model from the broader query if explicit_model wasn't set.
        q_label, q_key = extract_model_from_text(query)
        if q_key is not None:
            model_label, supported_key = q_label, q_key

    if supported_key is not None:
        upper = f"{explicit_model or ''} {query}".upper()
        candidates: list[tuple[int, OEMCitation]] = []
        for cit in all_verified_citations(oem_store):
            if supported_key not in cit.model.lower():
                continue
            if cit.record_type == "MISMATCH_CONTROL":
                continue
            score = 2
            code_u = cit.fault_code.upper()
            if code_u and code_u != "SAFETY_ELECTRICAL" and code_u in upper:
                score += 4
            if cit.record_type == "FAULT":
                score += 1
            candidates.append((score, cit))
        candidates.sort(key=lambda item: (-item[0], item[1].entry_id))
        matched = [c for _, c in candidates[:2]]
        return (model_label, matched, len(matched) > 0)

    # Fallback to existing fault+model matcher only when no unrecognized model was explicitly given.
    fallback = _match_oem_citations(oem_store, query)
    if fallback:
        top = fallback[0]
        return (f"{top.manufacturer} {top.model}", fallback[:2], True)
    return (model_label, [], False)


def format_citations_for_field_sheet(
    citations: Sequence[OEMCitation],
    *,
    asset_epoch: int,
    fact_epoch: int,
) -> list[dict[str, Any]]:
    """Format verified OEMCitation objects for the mobile Field Sheet & Manual Viewer."""
    formatted: list[dict[str, Any]] = []
    for cit in citations:
        item = _format_citation_for_field(cit, asset_epoch=asset_epoch, fact_epoch=fact_epoch)
        item["pageNumber"] = cit.page_number
        item["fileUrl"] = cit.official_public_url
        formatted.append(item)
    return formatted


def build_passdown_draft_text(
    *,
    equipment_model: str,
    citations: Sequence[dict[str, Any]],
    job_id: str,
    asset_id: str,
    context_note: str = "",
) -> str:
    """Build a concise, honest, unsaved technician passdown draft (never auto-saved)."""
    lines: list[str] = [
        f"Shift Passdown Draft (UNSAVED) — Job {job_id} | Asset: {asset_id}",
        f"Equipment Model: {equipment_model}",
    ]
    if citations:
        top = citations[0]
        lines.append(
            f"Cited OEM Manual: {top.get('model')} · {top.get('edition')} · {top.get('pageLabel')}"
        )
        excerpt = str(top.get("excerpt") or "").strip()
        if excerpt:
            lines.append(f"Manual Guidance: {excerpt}")
        safety = str(top.get("safetyNotes") or "").strip()
        if safety:
            lines.append(f"Safety Requirement: {safety}")
    else:
        lines.append(
            f"Cited OEM Manual: None — {equipment_model} is not in the verified OEM manual "
            "library. Verify the physical nameplate and official OEM manual before work."
        )
    clean_note = str(context_note or "").strip()
    if clean_note:
        lines.append(f"Technician Request / Context: {clean_note}")
    lines.append(
        "Status: Draft only — requires explicit technician confirmation on screen to save."
    )
    return "\n".join(lines)
