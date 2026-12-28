"""Integrated manual citation matching & unsaved passdown draft builder ($0 offline).

Reuses `OEMCitation`, `OEMKnowledgeStore`, and `_format_citation_for_field` without
modifying the frozen 20-entry competition `oem_summaries_public.json` manifest.
Enforces strict source-pinned editions, SHA-256 PDF/manifest digests, validated
official OEM URLs, negation/conflict handling, strict model + fault/symptom matching,
and honest abstention for unknown, unverified, or conflicting inputs.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Optional, Sequence
from urllib.parse import urlparse

from mira_voice.integrated.ws_relay import _format_citation_for_field
from mira_voice.interfaces import EvidenceProvider
from mira_voice.oem_knowledge import OEMCitation, OEMKnowledgeStore

# Frozen 20-entry competition fixture manifest SHA-256 (verified in test_ov_runtime_oem_pause.py).
COMPETITION_OEM_MANIFEST_SHA256 = "ecc26a17b7f5d3b774263caea016488537ddb1ac7575e9fe38991d551bd4ec95"

# Issue #2777 source-pinned SHA-256 digests from mira-hub/src/lib/drive-packs/gs10-pack.json
GS10_REV_B_CH6_PDF_SHA256 = "df9cfc7bf1b9fc1e0f1093122c0d5c358cea921f848d942da8e6fb3f18d43669"
GS10_REV_B_CH4_PDF_SHA256 = "d68a0a4da9ab37544c21b5a362bedae85671812ccc8df92e66f909ad2fecb0dd"

_APPROVED_OEM_URL_HOSTS = frozenset(
    {
        "cdn.automationdirect.com",
        "library.e.abb.com",
        "literature.rockwellautomation.com",
        "support.industry.siemens.com",
        "download.schneider-electric.com",
        "www.yaskawa.com",
        "assets.danfoss.com",
        "assets.omron.com",
        "download.sew-eurodrive.com",
        "www.ifm.com",
    }
)


@dataclass(frozen=True)
class PinnedEvidenceMeta:
    """Source-pinned PDF/manifest provenance for an offline verifiable OEM citation."""

    printed_page_label: str
    pdf_sha256: str
    chapter_label: str
    topics: frozenset[str]
    primary_general: bool = False


# Verified supplemental OEM manual entries grounded strictly in
# mira-hub/src/lib/drive-packs/gs10-pack.json and gold/durapulse_gs10/gold.json
# (DURApulse GS10 AC Drive User Manual, 1st Ed., Rev B — Issue #2777 audit).
# NOTE: GS20 has no page-pinned fault table in this repository and is intentionally NOT hardcoded.
SUPPLEMENTAL_OEM_CITATIONS: tuple[OEMCitation, ...] = (
    OEMCitation(
        entry_id="automationdirect-gs10-revb-ch6-p6-8-ce10",
        manufacturer="AutomationDirect",
        model="DURApulse GS10",
        fault_code="CE10",
        publication_id="GS10-M",
        revision="1st Ed., Rev B",
        page_number=8,
        official_public_url=(
            "https://cdn.automationdirect.com/static/manuals/gs10m/ch6.pdf#page=8"
        ),
        original_cited_summary=(
            "DURApulse GS10 AC Drive User Manual (1st Ed., Rev B, Ch. 6 Troubleshooting, "
            "printed p. 6-8): Fault CE10 (code 58) indicates RS-485 Modbus transmission time-out "
            "(alongside CE1-CE4 comm faults on p. 6-8). Inspect RS-485 wiring/framing and review "
            "P09.03 (COM1 Time-out Detection, Ch. 4 printed p. 4-188); CE10 stays latched until "
            "cleared even after communication returns."
        ),
        safety_notes=(
            "Apply full LOTO, disconnect all input power, wait for DC bus capacitor discharge "
            "per GS10-M safety warnings, and verify zero voltage before touching terminals."
        ),
        non_claims=(
            "Does not prove PLC or cable failure or authorize drive restart without field "
            "isolation and technician verification."
        ),
        record_type="FAULT",
        verified=True,
    ),
    OEMCitation(
        entry_id="automationdirect-gs10-revb-ch4-p4-69-p01-12",
        manufacturer="AutomationDirect",
        model="DURApulse GS10",
        fault_code="P01.12",
        publication_id="GS10-M",
        revision="1st Ed., Rev B",
        page_number=69,
        official_public_url=(
            "https://cdn.automationdirect.com/static/manuals/gs10m/ch4.pdf#page=69"
        ),
        original_cited_summary=(
            "DURApulse GS10 AC Drive User Manual (1st Ed., Rev B, Ch. 4 Parameters, "
            "printed p. 4-69): P01.12 Acceleration time 1 (default 10.00 s; range 0.00-600.0 s) "
            "ramps 0.00 Hz to P01.00 maximum operation frequency. Setting acceleration time too "
            "short may cause motor damage or trigger drive over-current protection during "
            "acceleration (P06.03 stall prevention)."
        ),
        safety_notes=(
            "Apply full LOTO, wait for DC bus discharge, and verify zero voltage before opening "
            "power terminals; viewing P01.12 on the keypad requires exiting via MENU without ENTER."
        ),
        non_claims=(
            "Does not authorize changing P01.12 or restarting the drive without technician "
            "verification of load and mechanical freedom."
        ),
        record_type="PARAMETER",
        verified=True,
    ),
    OEMCitation(
        entry_id="automationdirect-gs10-revb-ch4-p4-188-p09-03",
        manufacturer="AutomationDirect",
        model="DURApulse GS10",
        fault_code="P09.03",
        publication_id="GS10-M",
        revision="1st Ed., Rev B",
        page_number=188,
        official_public_url=(
            "https://cdn.automationdirect.com/static/manuals/gs10m/ch4.pdf#page=188"
        ),
        original_cited_summary=(
            "DURApulse GS10 AC Drive User Manual (1st Ed., Rev B, Ch. 4 Parameters, "
            "printed p. 4-188): P09.03 COM1 Time-out Detection (range 00-1000 sec, default 00). "
            "Detection time is based on P09.03; when CE10 displays, the fault remains latched "
            "even if transmission returns to normal and is not cleared automatically."
        ),
        safety_notes=(
            "Do not energize or clear faults remotely without confirming safe mechanical state "
            "and site LOTO procedures."
        ),
        non_claims=(
            "Does not prove Modbus master failure or authorize parameter edits without "
            "technician verification."
        ),
        record_type="PARAMETER",
        verified=True,
    ),
)

SUPPLEMENTAL_EVIDENCE_META: dict[str, PinnedEvidenceMeta] = {
    "automationdirect-gs10-revb-ch6-p6-8-ce10": PinnedEvidenceMeta(
        printed_page_label="6-8",
        pdf_sha256=GS10_REV_B_CH6_PDF_SHA256,
        chapter_label="Ch. 6 Troubleshooting",
        topics=frozenset({"ce10", "ce1", "ce2", "ce3", "ce4", "modbus", "comm", "timeout"}),
        primary_general=True,
    ),
    "automationdirect-gs10-revb-ch4-p4-69-p01-12": PinnedEvidenceMeta(
        printed_page_label="4-69",
        pdf_sha256=GS10_REV_B_CH4_PDF_SHA256,
        chapter_label="Ch. 4 Parameters",
        topics=frozenset({"p01.12", "p01.13", "accel", "acceleration", "overcurrent", "oc"}),
        primary_general=True,
    ),
    "automationdirect-gs10-revb-ch4-p4-188-p09-03": PinnedEvidenceMeta(
        printed_page_label="4-188",
        pdf_sha256=GS10_REV_B_CH4_PDF_SHA256,
        chapter_label="Ch. 4 Parameters",
        topics=frozenset({"p09.03", "ce10", "modbus", "comm", "timeout"}),
        primary_general=False,
    ),
}

# Ordered canonical model recognizers -> (pattern, canonical_label, citation_model_substring)
# NOTE: `citation_model_substring=None` marks a recognized real-world model that does NOT yet
# have page-pinned verified offline entries in this repository (must abstain honestly!).
_MODEL_PATTERNS: tuple[tuple[re.Pattern[str], str, Optional[str]], ...] = (
    (
        re.compile(r"\b(?:automationdirect\s+)?(?:durapulse\s+)?gs[-\s]?10\b", re.I),
        "AutomationDirect DURApulse GS10",
        "gs10",
    ),
    (
        re.compile(r"\b(?:automationdirect\s+)?(?:durapulse\s+)?gs[-\s]?20\b", re.I),
        "AutomationDirect DURApulse GS20",
        None,  # No page-pinned verified fault table in repo yet -> honest abstention
    ),
    (re.compile(r"\b(?:abb\s+)?acs[-\s]?150\b", re.I), "ABB ACS150", "acs150"),
    (re.compile(r"\b(?:abb\s+)?acs[-\s]?580\b", re.I), "ABB ACS580", "acs580"),
    (re.compile(r"\b(?:abb\s+)?acs[-\s]?880\b", re.I), "ABB ACS880", "acs880"),
    (
        re.compile(
            r"\b(?:rockwell\s+)?(?:allen[-\s]?bradley\s+)?(?:power\s*flex|pf)[-\s]?525\b",
            re.I,
        ),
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

# Negation prefix regex operates on NFKC-normalized prefixes whose inline whitespace/punctuation
# (NBSP, fullwidth colon, curly quotes, *, #, :, -, etc.) have been mapped to ASCII spaces while
# every ASCII & Unicode sentence terminator (., ?, !, 。, ｡, newlines, Zl/Zp, FULL STOP /
# QUESTION MARK / EXCLAMATION MARK) is mapped to '.' so negation never crosses sentence boundaries
# (R3-H4, R5-H3, R6-H2, R7-H2, R7-H3, R8-H1, R8-H2, R9-H1).
_NEG_ABBREV_RE = re.compile(r"\b(no|num|nr|param|err|flt|alm)\.", re.I)
_NEG_DESCRIPTOR_WORD = (
    r"(?:fault|error|alarm|code|parameter|param|drive|vfd|model|unit|equipment|"
    r"number|num|no|nr|err|flt|alm|id)"
)
_NEGATION_PREFIX_RE = re.compile(
    rf"(?:\b(?:not|no|never|isn'?t|is\s+not|wasn'?t|was\s+not|aren'?t|wrong|"
    rf"instead\s+of|rather\s+than)\b +"
    rf"(?:(?:a|an|the|any)\b +)?"
    rf"(?:{_NEG_DESCRIPTOR_WORD}\b +){{0,4}})$",
    re.I,
)

# Explicit fault-code / parameter-code patterns (must NOT be misclassified as unknown model names).
_FAULT_CODE_TOKEN_RE = re.compile(
    r"^(?:F\d{3,4}|A\d{4}|P\d{2}\.\d{2}|CE\d{1,2}|GFF|LVD|OL|EF|OC[A-Z]?|OV|UV|\d{4})$",
    re.I,
)

# Extracts an explicit model token for unsupported-model reporting (e.g. "GS99", "XYZ-9999").
_GENERIC_MODEL_TOKEN_RE = re.compile(
    r"\b([A-Z]{2,}[A-Z0-9]*(?:-[A-Z0-9]+)+|[A-Z]{2,}\d{2,}[A-Z0-9]*)\b",
    re.I,
)
# CamelCase brand/product names without digits (e.g. "AcmeDrive", "ZetaTron").
_CAMELCASE_BRAND_TOKEN_RE = re.compile(r"\b([A-Z][a-z]+[A-Z][A-Za-z0-9]*)\b")
_KNOWN_CAMELCASE_WORDS = frozenset(
    {
        "AutomationDirect",
        "ControlLogix",
        "DuraPulse",
        "PowerFlex",
    }
)
_IGNORED_TOKENS = frozenset(
    {
        "VFD",
        "PLC",
        "HMI",
        "OEM",
        "LOTO",
        "VAC",
        "VDC",
        "FLA",
        "PDF",
        "REV",
        "ED",
        "CH",
        "RS485",
        "COM1",
        "STOP",
    }
)

# Topic / symptom recognizers for strict fault matching (prevents OC for undervoltage).
_TOPIC_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("undervoltage", re.compile(r"\b(?:under[\s-]?voltage|low\s+bus|lvd|f004)\b", re.I)),
    ("overvoltage", re.compile(r"\b(?:over[\s-]?voltage|high\s+bus|f005)\b", re.I)),
    ("overcurrent", re.compile(r"\b(?:over[\s-]?current|f0001|f012|2310|\boc\b)\b", re.I)),
    ("ground_fault", re.compile(r"\b(?:ground\s+fault|earth\s+fault|gff|f013)\b", re.I)),
    ("overload", re.compile(r"\b(?:over[\s-]?load|\bol\b)\b", re.I)),
    ("external_fault", re.compile(r"\b(?:external\s+fault|\bef\b)\b", re.I)),
    ("modbus", re.compile(r"\b(?:modbus|comm(?:unication)?\s*time[\s-]?out|ce10|p09\.03)\b", re.I)),
    ("acceleration", re.compile(r"\b(?:accel(?:eration)?|ramp\s*time|p01\.12)\b", re.I)),
    ("alarm_a2001", re.compile(r"\ba2001\b", re.I)),
    (
        "overheating",
        re.compile(
            r"\b(?:over[\s-]?heat(?:ing|ed)?|over[\s-]?temp(?:erature)?|thermal|oh\d*)\b", re.I
        ),
    ),
    (
        "phase_loss",
        re.compile(r"\b(?:phase\s+loss|missing\s+phase|input\s+phase|output\s+phase)\b", re.I),
    ),
    ("short_circuit", re.compile(r"\b(?:short[\s-]?circuit|phase[\s-]?to[\s-]?phase)\b", re.I)),
    ("braking", re.compile(r"\b(?:brak(?:e|ing)|regen(?:eration|erative)?)\b", re.I)),
    ("encoder", re.compile(r"\b(?:encoder|feedback\s+loss|tach(?:ometer)?)\b", re.I)),
    ("sto_interlock", re.compile(r"\b(?:safe\s+torque\s+off|\bsto\b|interlock)\b", re.I)),
    ("deceleration", re.compile(r"\b(?:decel(?:eration)?|p01\.13)\b", re.I)),
    (
        "mechanical",
        re.compile(r"\b(?:bearing|vibration|jam(?:med)?|locked\s+rotor|fan\s+fail)\b", re.I),
    ),
)

_EXPLICIT_FAULT_QUERY_RE = re.compile(
    r"\b(F\d{3,4}|A\d{4}|P\d{2}\.\d{2}|CE\d{1,2}|GFF|LVD|OL|EF|OH\d*|E\d{2,4})\b",
    re.I,
)

# Generic conversational / request words permitted in a general manual lookup (NOT symptoms).
_GENERAL_REQUEST_WORDS = frozenset(
    {
        "a",
        "about",
        "actually",
        "an",
        "and",
        "be",
        "by",
        "can",
        "check",
        "citation",
        "cited",
        "confirm",
        "correct",
        "corrected",
        "could",
        "doc",
        "docs",
        "documentation",
        "draft",
        "drive",
        "equipment",
        "find",
        "for",
        "from",
        "get",
        "guide",
        "help",
        "i",
        "in",
        "info",
        "information",
        "instead",
        "is",
        "isn",
        "it",
        "its",
        "job",
        "look",
        "lookup",
        "make",
        "manual",
        "manuals",
        "me",
        "model",
        "my",
        "nameplate",
        "need",
        "no",
        "not",
        "of",
        "on",
        "open",
        "page",
        "pages",
        "passdown",
        "please",
        "prepare",
        "pull",
        "rather",
        "reads",
        "reference",
        "report",
        "right",
        "section",
        "sheet",
        "shift",
        "show",
        "showing",
        "shows",
        "stage",
        "start",
        "t",
        "tech",
        "technician",
        "than",
        "that",
        "the",
        "this",
        "to",
        "unit",
        "up",
        "update",
        "updated",
        "use",
        "user",
        "verify",
        "vfd",
        "was",
        "wasn",
        "we",
        "with",
        "write",
        "wrong",
        "you",
    }
)


def validate_official_oem_url(url: str) -> bool:
    """Verify URL is an HTTPS link pointing to an approved OEM documentation host."""
    try:
        parsed = urlparse(str(url or "").strip())
    except ValueError:
        return False
    if parsed.scheme != "https":
        return False
    host = (parsed.hostname or "").lower()
    return host in _APPROVED_OEM_URL_HOSTS and bool(parsed.path)


def compute_offline_page_digest(page_payload: dict[str, Any]) -> str:
    """Compute canonical SHA-256 digest over the offline cited page fields."""
    canonical = {
        "entryId": str(page_payload.get("entryId") or ""),
        "manufacturer": str(page_payload.get("manufacturer") or ""),
        "model": str(page_payload.get("model") or ""),
        "publicationId": str(page_payload.get("publicationId") or ""),
        "edition": str(page_payload.get("edition") or ""),
        "chapterLabel": str(page_payload.get("chapterLabel") or ""),
        "pageNumber": int(page_payload.get("pageNumber") or 0),
        "printedPageLabel": str(page_payload.get("printedPageLabel") or ""),
        "sourceUrl": str(page_payload.get("sourceUrl") or ""),
        "pdfSha256": str(page_payload.get("pdfSha256") or ""),
        "faultCode": str(page_payload.get("faultCode") or ""),
        "excerpt": str(page_payload.get("excerpt") or ""),
        "safetyNotes": str(page_payload.get("safetyNotes") or ""),
        "nonClaims": str(page_payload.get("nonClaims") or ""),
    }
    return hashlib.sha256(
        json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def all_verified_citations(oem_store: EvidenceProvider) -> list[OEMCitation]:
    """Return all verified OEM citations (competition store + integrated supplemental)."""
    out: list[OEMCitation] = list(SUPPLEMENTAL_OEM_CITATIONS)
    if isinstance(oem_store, OEMKnowledgeStore):
        out.extend(oem_store.list_citations())
    return [c for c in out if c.verified and validate_official_oem_url(c.official_public_url)]


_NEG_CONTRACTION_APOS_RE = re.compile(r"(?<=[A-Za-z])['\u2019](?=[A-Za-z])")


def _is_sentence_boundary_char(ch: str) -> bool:
    """Return True for ASCII and Unicode sentence/line terminators (R8-H2, R9-H1, R10-H2)."""
    if ch in (".", "?", "!", "\u3002", "\uff61", "\u06d4", "\u0964", "\u0965"):
        return True
    if len(f"a{ch}b".splitlines()) > 1:
        return True
    cat = unicodedata.category(ch)
    if cat in ("Zl", "Zp"):
        return True
    if ord(ch) > 127:
        uname = unicodedata.name(ch, "")
        if "FULL STOP" in uname or "QUESTION MARK" in uname or "EXCLAMATION MARK" in uname:
            return True
    return False


def _is_negated_at(text: str, start_idx: int) -> bool:
    raw_prefix = unicodedata.normalize("NFKC", text[max(0, start_idx - 48) : start_idx])
    protected = _NEG_ABBREV_RE.sub(r"\1 ", raw_prefix)
    # R10-H1: Collapse intra-word apostrophes (isn't -> isnt) so standalone quotes ('CE10')
    # normalize cleanly to spaces rather than breaking negation matching.
    protected = _NEG_CONTRACTION_APOS_RE.sub("", protected)
    normalized = "".join(
        ch if ch.isalnum() else ("." if _is_sentence_boundary_char(ch) else " ") for ch in protected
    )
    return bool(_NEGATION_PREFIX_RE.search(normalized))


def _extract_model_mentions(
    text: str,
) -> tuple[list[tuple[str, Optional[str]]], list[str], list[str]]:
    """Parse `(positive_known_models, negated_labels, positive_unknown_tokens)` from text."""
    clean = str(text or "").strip()
    if not clean:
        return ([], [], [])

    positive_known: list[tuple[str, Optional[str]]] = []
    negated_labels: list[str] = []
    matched_spans: list[tuple[int, int]] = []
    seen_pos_labels: set[str] = set()

    for pat, label, key in _MODEL_PATTERNS:
        for m in pat.finditer(clean):
            matched_spans.append((m.start(), m.end()))
            if _is_negated_at(clean, m.start()):
                if label not in negated_labels:
                    negated_labels.append(label)
            else:
                if label not in seen_pos_labels:
                    seen_pos_labels.add(label)
                    positive_known.append((label, key))

    positive_unknown: list[str] = []
    seen_unknown: set[str] = set()
    for m in _GENERIC_MODEL_TOKEN_RE.finditer(clean):
        tok = m.group(1)
        tok_u = tok.upper()
        if tok_u in _IGNORED_TOKENS or _FAULT_CODE_TOKEN_RE.match(tok):
            continue
        overlaps_known = any(not (m.end() <= s or m.start() >= e) for s, e in matched_spans)
        if overlaps_known:
            continue
        if _is_negated_at(clean, m.start()):
            continue
        if tok_u not in seen_unknown:
            seen_unknown.add(tok_u)
            positive_unknown.append(tok)

    for m in _CAMELCASE_BRAND_TOKEN_RE.finditer(clean):
        tok = m.group(1)
        tok_u = tok.upper()
        if tok in _KNOWN_CAMELCASE_WORDS or tok_u in _IGNORED_TOKENS:
            continue
        overlaps_known = any(not (m.end() <= s or m.start() >= e) for s, e in matched_spans)
        if overlaps_known:
            continue
        if _is_negated_at(clean, m.start()):
            continue
        if tok_u not in seen_unknown:
            seen_unknown.add(tok_u)
            positive_unknown.append(tok)

    return (positive_known, negated_labels, positive_unknown)


def extract_model_from_text(text: str) -> tuple[str, Optional[str]]:
    """Return `(display_model, supported_key)`; `supported_key` is None if unsupported."""
    clean = str(text or "").strip()
    if not clean:
        return ("Unspecified Equipment", None)

    pos_known, _neg, pos_unknown = _extract_model_mentions(clean)
    # Conflicting positive models (e.g. "GS10 and ACS150" without negation) -> abstain!
    total_positive = len(pos_known) + len(pos_unknown)
    if total_positive > 1:
        names = [lbl for lbl, _ in pos_known] + pos_unknown
        return (f"Conflicting models ({', '.join(names)})", None)

    if len(pos_known) == 1:
        return pos_known[0]
    if len(pos_unknown) == 1:
        return (pos_unknown[0], None)

    # Short explicit model string without recognized digits (e.g. "AcmeDrive") -> unsupported.
    if len(clean) <= 64 and "\n" not in clean and len(clean.split()) <= 4:
        return (clean, None)
    return ("Unspecified Equipment", None)


def _strip_model_spans(text: str) -> str:
    """Remove recognized model tokens so residual words can be inspected for symptoms."""
    scrubbed = str(text or "")
    for pat, _label, _key in _MODEL_PATTERNS:
        scrubbed = pat.sub(" ", scrubbed)
    return scrubbed


def _extract_requested_topics_and_codes(text: str) -> tuple[set[str], set[str]]:
    """Extract explicit affirmative fault/symptom topics, codes, and residual symptom terms."""
    clean = str(text or "")
    topics: set[str] = set()
    for name, pat in _TOPIC_PATTERNS:
        for m in pat.finditer(clean):
            if not _is_negated_at(clean, m.start()):
                topics.add(name)
                break
    codes = {
        m.group(1).upper()
        for m in _EXPLICIT_FAULT_QUERY_RE.finditer(clean)
        if not _is_negated_at(clean, m.start())
    }

    # If no known topic/code matched, check whether the caller specified an unverified
    # symptom/fault word (e.g. "GS10 overheating", "GS10 tripping", "GS10 humming")
    # vs a general manual request ("Find the right GS10 manual page and draft my passdown").
    if not topics and not codes:
        residual = _strip_model_spans(clean)
        residual = _EXPLICIT_FAULT_QUERY_RE.sub(" ", residual)
        for tok_m in re.finditer(r"[A-Za-z][A-Za-z0-9._-]{1,}", residual):
            if _is_negated_at(residual, tok_m.start()):
                continue
            low = tok_m.group(0).strip("._-").lower()
            if not low or low in _GENERAL_REQUEST_WORDS or low.upper() in _IGNORED_TOKENS:
                continue
            topics.add(f"unverified_symptom:{low}")
    return (topics, codes)


def extract_affirmative_codes(text: str) -> set[str]:
    """Return explicit fault/parameter codes NOT preceded by a negation cue."""
    clean = str(text or "")
    return {
        m.group(1).upper()
        for m in _EXPLICIT_FAULT_QUERY_RE.finditer(clean)
        if not _is_negated_at(clean, m.start())
    }


def extract_negated_codes(text: str) -> set[str]:
    """Return explicit fault/parameter codes preceded by a negation cue (e.g. 'not CE10')."""
    clean = str(text or "")
    return {
        m.group(1).upper()
        for m in _EXPLICIT_FAULT_QUERY_RE.finditer(clean)
        if _is_negated_at(clean, m.start())
    }


def _citation_matches_requested_topics(
    cit: OEMCitation,
    requested_topics: set[str],
    requested_codes: set[str],
) -> bool:
    """Return True strictly when a verified citation matches the requested fault/topic."""
    if not requested_topics and not requested_codes:
        return True

    cit_code = cit.fault_code.upper()
    if requested_codes and cit_code in requested_codes:
        return True

    meta = SUPPLEMENTAL_EVIDENCE_META.get(cit.entry_id)
    summary_low = f"{cit.fault_code} {cit.original_cited_summary}".lower()

    if meta is not None:
        if requested_codes:
            return any(c.lower() in meta.topics for c in requested_codes)
        if requested_topics and any(t in meta.topics for t in requested_topics):
            return True
        return False

    # For competition oem_summaries_public.json citations, check exact fault code or topic text.
    if requested_codes:
        if cit_code in requested_codes:
            return True
        # Explicit fault code requested that does NOT match this entry -> reject!
        return False

    topic_match_terms: dict[str, tuple[str, ...]] = {
        "undervoltage": ("undervoltage", "under voltage", "dc bus voltage fell"),
        "overvoltage": ("overvoltage", "over voltage", "dc bus voltage rose"),
        "overcurrent": ("overcurrent", "over-current", "output current exceeded"),
        "ground_fault": ("ground fault", "earth ground"),
        "overload": ("overload",),
        "external_fault": ("external fault",),
        "modbus": ("modbus", "timeout", "time-out"),
        "acceleration": ("acceleration", "ramp"),
        "alarm_a2001": ("a2001",),
    }
    for topic in requested_topics:
        terms = topic_match_terms.get(topic, (topic,))
        if any(term in summary_low for term in terms):
            return True
    return False


_FOLLOWUP_ALLOWED_WORDS: frozenset[str] = _GENERAL_REQUEST_WORDS | frozenset(
    {
        "abnormal",
        "ac",
        "accel",
        "acceleration",
        "action",
        "actions",
        "active",
        "address",
        "after",
        "again",
        "airflow",
        "alarm",
        "alarms",
        "all",
        "also",
        "amp",
        "amps",
        "analog",
        "any",
        "arc",
        "are",
        "asset",
        "at",
        "auto",
        "baud",
        "bearing",
        "before",
        "blinking",
        "blown",
        "board",
        "brake",
        "braking",
        "breaker",
        "burnt",
        "bus",
        "but",
        "cabinet",
        "cable",
        "cables",
        "capacitor",
        "card",
        "cause",
        "causes",
        "caution",
        "change",
        "changed",
        "chapter",
        "checks",
        "circuit",
        "clear",
        "code",
        "codes",
        "cold",
        "comm",
        "comms",
        "communication",
        "communications",
        "config",
        "configuration",
        "confirmed",
        "constant",
        "contact",
        "contactor",
        "continuity",
        "control",
        "controller",
        "conveyor",
        "cooling",
        "current",
        "damaged",
        "danger",
        "dc",
        "dead",
        "decel",
        "deceleration",
        "deenergized",
        "default",
        "delay",
        "detail",
        "details",
        "diagnose",
        "diagnostic",
        "diagnostics",
        "diagram",
        "did",
        "diode",
        "disconnect",
        "display",
        "do",
        "does",
        "drives",
        "drop",
        "dropped",
        "dropping",
        "earth",
        "edition",
        "encoder",
        "energized",
        "error",
        "errors",
        "ethernet",
        "explain",
        "external",
        "factory",
        "failed",
        "failing",
        "failure",
        "fan",
        "far",
        "fault",
        "faults",
        "feedback",
        "firmware",
        "fix",
        "flashing",
        "forward",
        "frequency",
        "fuse",
        "fuses",
        "give",
        "ground",
        "has",
        "have",
        "hazard",
        "here",
        "high",
        "history",
        "hot",
        "how",
        "hp",
        "hum",
        "humming",
        "hz",
        "igbt",
        "imbalance",
        "input",
        "inputs",
        "inspect",
        "inspection",
        "insulation",
        "interlock",
        "intermittent",
        "inverter",
        "isolate",
        "isolation",
        "issue",
        "jam",
        "jammed",
        "jog",
        "just",
        "keypad",
        "kw",
        "label",
        "latched",
        "led",
        "limit",
        "limits",
        "line",
        "list",
        "live",
        "load",
        "local",
        "lockout",
        "log",
        "loose",
        "loss",
        "loto",
        "low",
        "machine",
        "maintenance",
        "max",
        "maximum",
        "mean",
        "meaning",
        "means",
        "measure",
        "measured",
        "meter",
        "min",
        "minimum",
        "minute",
        "minutes",
        "missing",
        "modbus",
        "module",
        "motor",
        "motors",
        "noise",
        "nominal",
        "normal",
        "note",
        "notes",
        "number",
        "ohm",
        "ohms",
        "only",
        "or",
        "our",
        "output",
        "outputs",
        "overcurrent",
        "overheat",
        "overheating",
        "overload",
        "overtemp",
        "overtemperature",
        "overvoltage",
        "panel",
        "param",
        "parameter",
        "parameters",
        "params",
        "parity",
        "phase",
        "phases",
        "power",
        "ppe",
        "problem",
        "procedure",
        "pump",
        "ramp",
        "range",
        "rate",
        "rated",
        "read",
        "reading",
        "readings",
        "regen",
        "regenerative",
        "register",
        "registers",
        "relay",
        "remedy",
        "remote",
        "repair",
        "replace",
        "replacement",
        "reset",
        "resistance",
        "resistor",
        "reverse",
        "revision",
        "rpm",
        "rtu",
        "run",
        "running",
        "safety",
        "sag",
        "same",
        "screen",
        "sec",
        "second",
        "seconds",
        "secs",
        "sensor",
        "serial",
        "set",
        "setting",
        "settings",
        "setup",
        "shield",
        "short",
        "side",
        "single",
        "slip",
        "smoke",
        "so",
        "solid",
        "source",
        "spark",
        "spec",
        "specification",
        "specifications",
        "specs",
        "speed",
        "spike",
        "stable",
        "stall",
        "stalled",
        "start",
        "status",
        "step",
        "steps",
        "still",
        "sto",
        "stop",
        "stopped",
        "summary",
        "switch",
        "symptom",
        "symptoms",
        "table",
        "tach",
        "tagout",
        "tcp",
        "tell",
        "terminal",
        "terminals",
        "test",
        "testing",
        "there",
        "thermal",
        "three",
        "time",
        "timeout",
        "timer",
        "torque",
        "trip",
        "tripped",
        "tripping",
        "trips",
        "troubleshoot",
        "troubleshooting",
        "tuning",
        "unbalance",
        "undervoltage",
        "unit",
        "units",
        "unstable",
        "value",
        "values",
        "version",
        "vibration",
        "volt",
        "voltage",
        "volts",
        "warm",
        "warning",
        "warnings",
        "what",
        "when",
        "where",
        "which",
        "why",
        "wire",
        "wires",
        "wiring",
        "without",
        "wrong",
    }
)


def is_safe_job_memory_followup(query: str) -> bool:
    """Return True strictly when a query has positive fault/topic evidence and NO unknown
    equipment identity tokens, allowing safe fallback to the job's confirmed model."""
    clean = str(query or "").strip()
    if not clean:
        return False

    pos_known, neg_labels, pos_unknown = _extract_model_mentions(clean)
    if pos_known or neg_labels or pos_unknown:
        return False

    requested_topics, requested_codes = _extract_requested_topics_and_codes(clean)
    verified_topics = {t for t in requested_topics if not t.startswith("unverified_symptom:")}
    if not requested_codes and not verified_topics:
        return False

    # Strip matched explicit fault/parameter codes, then inspect every remaining token for
    # unknown numeric model numbers, CamelCase brand names, non-ASCII brands, or unknown words.
    scrubbed = _EXPLICIT_FAULT_QUERY_RE.sub(" ", clean)
    for tok in re.findall(r"[^\W_][\w._-]*", scrubbed, flags=re.UNICODE):
        cleaned_tok = tok.strip("._-")
        if not cleaned_tok:
            continue
        if _FAULT_CODE_TOKEN_RE.match(cleaned_tok):
            continue
        if any(ord(ch) > 127 for ch in cleaned_tok):
            return False
        if re.search(r"\d", cleaned_tok):
            return False
        if re.search(r"[a-z][A-Z]", cleaned_tok):
            return False
        low = cleaned_tok.lower()
        if len(low) >= 2 and low not in _FOLLOWUP_ALLOWED_WORDS:
            return False
    return True


def match_manual_citations(
    oem_store: EvidenceProvider,
    query: str,
    *,
    explicit_model: Optional[str] = None,
) -> tuple[str, list[OEMCitation], bool]:
    """Resolve source-pinned OEM manual pages strictly for the requested/corrected model.

    Returns `(resolved_model_label, matched_citations, is_supported)`.
    Never fabricates a citation, never leaks another model's manual on unknown/conflicting
    inputs (e.g. `GS99 F0001`), respects negation (`GS20 not GS10`), and never returns
    an unrelated fault page (e.g. `GS10 undervoltage` never returns `OC`/`CE10`).
    """
    target_text = str(explicit_model or query or "").strip()
    model_label, supported_key = extract_model_from_text(target_text)

    # Check if explicit_model OR query mentions an unsupported/conflicting model.
    if explicit_model:
        if supported_key is None:
            return (model_label, [], False)
    else:
        pos_known, _neg, pos_unknown = _extract_model_mentions(query)
        if len(pos_known) + len(pos_unknown) > 1:
            names = [lbl for lbl, _ in pos_known] + pos_unknown
            return (f"Conflicting models ({', '.join(names)})", [], False)
        if pos_unknown:
            # Explicit unrecognized model (e.g. "GS99 F0001") -> strict abstention!
            return (pos_unknown[0], [], False)
        if len(pos_known) == 1:
            model_label, supported_key = pos_known[0]
            if supported_key is None:
                return (model_label, [], False)

    if supported_key is None:
        # No verified model identified -> abstain honestly rather than guessing another brand.
        return (model_label, [], False)

    combined_query = f"{explicit_model or ''} {query}".strip()
    if explicit_model and query:
        c_pos_known, _, c_pos_unknown = _extract_model_mentions(combined_query)
        if len(c_pos_known) + len(c_pos_unknown) > 1:
            names = [lbl for lbl, _ in c_pos_known] + c_pos_unknown
            return (f"Conflicting models ({', '.join(names)})", [], False)
        if c_pos_unknown:
            return (c_pos_unknown[0], [], False)

    # R3-H3, R4-M1 & R5-H2: Inspect BOTH explicit_model and query for unknown OR competing
    # equipment/brand tokens (case-insensitive ASCII + single/multi-char Unicode like "龍" or
    # "東京電機") while allowing ONLY the matched model's OWN brand words (so competing brands
    # like "danfoss automationdrive" on a GS10 query always abstain) plus standard diagnostic words.
    if combined_query:
        residual_check = _EXPLICIT_FAULT_QUERY_RE.sub(" ", _strip_model_spans(combined_query))
        own_brand_words = {w.lower() for w in re.findall(r"[A-Za-z]+", model_label)}
        if "allen" in own_brand_words or "bradley" in own_brand_words:
            own_brand_words.add("rockwell")
        if "automationdirect" in own_brand_words:
            own_brand_words.update({"automation", "direct"})
        allowed_lower = (
            _FOLLOWUP_ALLOWED_WORDS | own_brand_words | {t.lower() for t in _IGNORED_TOKENS}
        )
        for tok_m in re.finditer(r"[^\W\d_][\w._-]*", residual_check, flags=re.UNICODE):
            cleaned_tok = tok_m.group(0).strip("._-")
            if not cleaned_tok or _FAULT_CODE_TOKEN_RE.match(cleaned_tok):
                continue
            if _is_negated_at(residual_check, tok_m.start()):
                continue
            if any(ord(ch) > 127 for ch in cleaned_tok):
                return (f"Conflicting or unrecognized token ({cleaned_tok})", [], False)
            if len(cleaned_tok) == 1:
                continue
            low_tok = cleaned_tok.lower()
            if low_tok not in allowed_lower:
                return (f"Conflicting or unrecognized token ({cleaned_tok})", [], False)

    requested_topics, requested_codes = _extract_requested_topics_and_codes(combined_query)
    negated_codes = extract_negated_codes(combined_query)

    candidates: list[tuple[int, OEMCitation]] = []
    for cit in all_verified_citations(oem_store):
        if supported_key not in cit.model.lower():
            continue
        if cit.record_type == "MISMATCH_CONTROL":
            continue
        # R3-H4: Exclude any citation for an explicitly negated fault/parameter (e.g. "not CE10")
        if negated_codes:
            c_meta_neg = SUPPLEMENTAL_EVIDENCE_META.get(cit.entry_id)
            if cit.fault_code.upper() in negated_codes or (
                c_meta_neg is not None
                and any(nc.lower() in c_meta_neg.topics for nc in negated_codes)
            ):
                continue
        if not _citation_matches_requested_topics(cit, requested_topics, requested_codes):
            continue

        score = 2
        code_u = cit.fault_code.upper()
        if requested_codes and code_u in requested_codes:
            score += 8
        elif requested_topics:
            score += 4
        meta = SUPPLEMENTAL_EVIDENCE_META.get(cit.entry_id)
        if (
            meta is not None
            and meta.primary_general
            and not requested_topics
            and not requested_codes
        ):
            score += 3
        if cit.record_type == "FAULT":
            score += 1
        candidates.append((score, cit))

    candidates.sort(key=lambda item: (-item[0], item[1].entry_id))
    matched = [c for _, c in candidates[:2]]
    # R2-H4: Require complete requested-code coverage — never return an unqualified verified
    # result when any explicitly requested fault/parameter code (e.g. F999) has no verified match.
    if requested_codes and matched:
        covered_codes: set[str] = set()
        for c in matched:
            covered_codes.add(c.fault_code.upper())
            c_meta = SUPPLEMENTAL_EVIDENCE_META.get(c.entry_id)
            if c_meta is not None:
                covered_codes.update(t.upper() for t in c_meta.topics)
        if not requested_codes.issubset(covered_codes):
            return (model_label, [], False)
    return (model_label, matched, len(matched) > 0)


def format_citations_for_field_sheet(
    citations: Sequence[OEMCitation],
    *,
    asset_epoch: int,
    fact_epoch: int,
) -> list[dict[str, Any]]:
    """Format verified OEMCitation objects with pinned PDF digest & offline verifiable page data."""
    formatted: list[dict[str, Any]] = []
    for cit in citations:
        if not cit.verified or not validate_official_oem_url(cit.official_public_url):
            continue
        item = _format_citation_for_field(cit, asset_epoch=asset_epoch, fact_epoch=fact_epoch)
        meta = SUPPLEMENTAL_EVIDENCE_META.get(cit.entry_id)
        printed_page = meta.printed_page_label if meta is not None else str(cit.page_number)
        pdf_sha256 = meta.pdf_sha256 if meta is not None else COMPETITION_OEM_MANIFEST_SHA256
        chapter_label = meta.chapter_label if meta is not None else f"{cit.record_type.title()}"

        item["pageNumber"] = cit.page_number
        item["printedPageLabel"] = printed_page
        item["pageLabel"] = f"p. {printed_page}"
        item["fileUrl"] = cit.official_public_url
        item["sourceUrl"] = cit.official_public_url
        item["pdfSha256"] = pdf_sha256
        item["publicationId"] = cit.publication_id
        item["chapterLabel"] = chapter_label

        offline_page: dict[str, Any] = {
            "entryId": cit.entry_id,
            "manufacturer": cit.manufacturer,
            "model": cit.model,
            "publicationId": cit.publication_id,
            "edition": f"{cit.publication_id} {cit.revision}",
            "chapterLabel": chapter_label,
            "pageNumber": cit.page_number,
            "printedPageLabel": printed_page,
            "pageLabel": f"p. {printed_page}",
            "sourceUrl": cit.official_public_url,
            "pdfSha256": pdf_sha256,
            "faultCode": cit.fault_code,
            "excerpt": cit.original_cited_summary,
            "safetyNotes": cit.safety_notes,
            "nonClaims": cit.non_claims,
        }
        offline_page["contentDigest"] = compute_offline_page_digest(offline_page)
        item["offlinePage"] = offline_page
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
            f"Cited OEM Reference: {top.get('model')} · {top.get('edition')} · "
            f"{top.get('pageLabel')}"
        )
        pdf_sha = str(top.get("pdfSha256") or "")
        if pdf_sha:
            lines.append(f"Source Digest (SHA-256): {pdf_sha[:16]}...")
        excerpt = str(top.get("excerpt") or "").strip()
        if excerpt:
            lines.append(f"Reference Notes: {excerpt}")
    else:
        lines.append(
            f"Cited OEM Reference: None — no verified manual page available for {equipment_model}."
        )
    clean_note = str(context_note or "").strip()
    if clean_note:
        lines.append(f"Technician Request / Context: {clean_note}")
    lines.append("Status: UNSAVED DRAFT — confirm exact draft on screen to save.")
    return "\n".join(lines)
