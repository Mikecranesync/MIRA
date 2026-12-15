#!/usr/bin/env python3
"""Generate clean-room SEO/GEO EquipmentGuide JSON from mira_offline_packs.db.

Reads the canonical FactoryLM OEM pack SQLite database in strict read-only URI
mode (``?mode=ro``), applies anti-thin-content and canonical-slug deduplication
gates, strips all verbatim OEM prose (``pack_items.excerpt`` is never read),
and emits ``mira-web/src/factorylm-ui/pack-equipment-guides.generated.json``
conforming to ``EquipmentGuide`` and ``validateEquipmentGuide()``.

Usage:
    python3 tools/generate_equipment_guides.py \
        --db /Users/charlienode/factorylm/tools/colab/results/mira_offline_packs.db \
        --out mira-web/src/factorylm-ui/pack-equipment-guides.generated.json
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

if __package__:
    from .generate_oem_mapping_checks import reviewed_first_ramp_concept, supports_oem_concept
else:
    from generate_oem_mapping_checks import reviewed_first_ramp_concept, supports_oem_concept

DEFAULT_DB = Path("/Users/charlienode/factorylm/tools/colab/results/mira_offline_packs.db")
DEFAULT_OUT = (
    Path(__file__).resolve().parents[1]
    / "mira-web/src/factorylm-ui/pack-equipment-guides.generated.json"
)

# Hand-crafted flagship pages already published in equipment-guides-data.ts /
# powerflex-525-fault-codes.html. Never overwrite or duplicate these slugs.
FLAGSHIP_SKIP_DOC_IDS: frozenset[str] = frozenset(
    {
        "powerflex_525",
        "POWERFLEX-525",
        "powerflex_755",
        "POWERFLEX-755",
        "AUTOMATIONDIRECT-GS10-FULL",
        "siemens_g120",
        "SIEMENS-G120C",
        "SIEMENS_SINAMICS_G120C_LIST",
        "SIEMENS_SINAMICS_G120_CU240",
        "abb_acs580",
        "ABB-ACS580",
    }
)

# Generic, multi-family, or unattributed packs that should never become
# standalone equipment model SEO pages.
NON_MODEL_SKIP_DOC_IDS: frozenset[str] = frozenset(
    {
        "neon_generic_fault_codes",
        "neon_fc_automationdirect",
        "neon_fc_automationdirect_drives_g_vg_4_manual",
        "DEMAG_OTHER",
    }
)


@dataclass(frozen=True)
class ModelMeta:
    slug: str
    manufacturer: str
    exact_model: str
    series: str
    category: str
    pub_number: str
    manual_title: str
    official_url: str | None = None


# Canonical normalization for compiled packs (fixes raw archive slugs like
# "OEM Archive / siemens-sirius-3rw44" and collapses duplicate doc_ids onto one
# canonical slug so Google never sees duplicate pages).
CANONICAL_MODEL_META: dict[str, ModelMeta] = {
    "AUTOMATIONDIRECT_GS4": ModelMeta(
        slug="durapulse-gs4",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS4",
        series="DURApulse GS4 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS4-UMW",
        manual_title="DURApulse GS4 AC Drive User Manual",
        official_url="https://cdn.automationdirect.com/static/manuals/gs4m/gs4umw.pdf",
    ),
    "AUTOMATIONDIRECT_HVAC_DRIVES": ModelMeta(
        slug="durapulse-gs30",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS30",
        series="DURApulse GS30 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS30-UMW",
        manual_title="DURApulse GS30 AC Drive User Manual",
    ),
    "AUTOMATIONDIRECT_GS3": ModelMeta(
        slug="durapulse-gs3",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS3",
        series="DURApulse GS3 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS3-M",
        manual_title="DURApulse GS3 AC Drive User Manual",
        official_url="https://cdn.automationdirect.com/static/manuals/gs3m/gs3m.pdf",
    ),
    "AUTOMATIONDIRECT_GS2_DIRECT": ModelMeta(
        slug="automationdirect-gs2",
        manufacturer="AutomationDirect",
        exact_model="GS2 AC Drive",
        series="GS2 Series AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS2-M",
        manual_title="AutomationDirect GS2 AC Drive User Manual",
        official_url="https://cdn.automationdirect.com/static/manuals/gs2m/gs2m.pdf",
    ),
    "AUTOMATIONDIRECT-GS2": ModelMeta(
        slug="automationdirect-gs2",
        manufacturer="AutomationDirect",
        exact_model="GS2 AC Drive",
        series="GS2 Series AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS2-M",
        manual_title="AutomationDirect GS2 AC Drive User Manual",
        official_url="https://cdn.automationdirect.com/static/manuals/gs2m/gs2m.pdf",
    ),
    "AUTOMATIONDIRECT_GS20": ModelMeta(
        slug="durapulse-gs20",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS20",
        series="DURApulse GS20 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS20-UMW",
        manual_title="DURApulse GS20 AC Drive User Manual",
    ),
    "MAGNETEK_IMPULSE_G_MINI": ModelMeta(
        slug="magnetek-impulse-g-mini",
        manufacturer="Magnetek",
        exact_model="IMPULSE G+ Mini",
        series="IMPULSE G+ Mini Crane Drive",
        category="Crane & Hoist VFD",
        pub_number="IMPULSE-G-MINI-TM",
        manual_title="Magnetek IMPULSE G+ Mini Technical Manual",
    ),
    "ROCKWELL-SMC-50": ModelMeta(
        slug="allen-bradley-smc-50",
        manufacturer="Rockwell Automation",
        exact_model="SMC-50 Soft Starter",
        series="Bulletin 150 SMC-50",
        category="Solid-State Soft Starter",
        pub_number="150-UM011",
        manual_title="Allen-Bradley SMC-50 Smart Motor Controller User Manual",
    ),
    "ROCKWELL-MICRO820": ModelMeta(
        slug="allen-bradley-micro820",
        manufacturer="Rockwell Automation",
        exact_model="Micro820 PLC",
        series="Bulletin 2080 Micro820",
        category="Programmable Logic Controller (PLC)",
        pub_number="2080-UM005",
        manual_title="Allen-Bradley Micro820 Programmable Controllers User Manual",
    ),
    "OEM-MANUAL-MICRO810": ModelMeta(
        slug="allen-bradley-micro810",
        manufacturer="Rockwell Automation",
        exact_model="Micro810 PLC",
        series="Bulletin 2080 Micro810",
        category="Programmable Logic Controller (PLC)",
        pub_number="2080-UM001",
        manual_title="Allen-Bradley Micro810 Programmable Controllers User Manual",
    ),
    "ROCKWELL-KINETIX-300": ModelMeta(
        slug="allen-bradley-kinetix-300",
        manufacturer="Rockwell Automation",
        exact_model="Kinetix 300",
        series="Bulletin 2097 Kinetix 300",
        category="EtherNet/IP Indexing Servo Drive",
        pub_number="2097-UM001",
        manual_title="Allen-Bradley Kinetix 300 EtherNet/IP Indexing Servo Drives User Manual",
    ),
    "powerflex_40": ModelMeta(
        slug="powerflex-40",
        manufacturer="Rockwell Automation",
        exact_model="PowerFlex 40",
        series="PowerFlex 40 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="22B-UM001",
        manual_title="Allen-Bradley PowerFlex 40 Adjustable Frequency AC Drive User Manual",
    ),
    "neon_fc_rockwell_automation_powerflex_700": ModelMeta(
        slug="powerflex-700",
        manufacturer="Rockwell Automation",
        exact_model="PowerFlex 700",
        series="PowerFlex 700 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="20B-UM002",
        manual_title="Allen-Bradley PowerFlex 700 Adjustable Frequency AC Drive User Manual",
    ),
    "neon_fc_rockwell_automation_bulletin_193_overload_relay": ModelMeta(
        slug="allen-bradley-e300-193-overload",
        manufacturer="Rockwell Automation",
        exact_model="Bulletin 193 Overload",
        series="Bulletin 193 E300 Electronic Overload Relay",
        category="Electronic Overload Relay",
        pub_number="193-UM015",
        manual_title="Allen-Bradley Bulletin 193 E300 Electronic Overload Relay User Manual",
    ),
    "neon_fc_rockwell_automation_1756_um001_en_p": ModelMeta(
        slug="allen-bradley-controllogix-1756",
        manufacturer="Rockwell Automation",
        exact_model="ControlLogix 1756",
        series="Bulletin 1756 ControlLogix",
        category="Programmable Automation Controller (PLC)",
        pub_number="1756-UM001",
        manual_title="Allen-Bradley ControlLogix System User Manual",
    ),
    "neon_fc_rockwell_automation_guardmaster": ModelMeta(
        slug="allen-bradley-guardmaster",
        manufacturer="Rockwell Automation",
        exact_model="GuardMaster Safety",
        series="Bulletin 440R GuardMaster Safety Relays",
        category="Safety Relay",
        pub_number="440R-UM013",
        manual_title="Allen-Bradley GuardMaster Safety Relay User Manual",
    ),
    "1785-RM001_-EN-P": ModelMeta(
        slug="allen-bradley-plc-5",
        manufacturer="Rockwell Automation",
        exact_model="PLC-5 Controller",
        series="Bulletin 1785 PLC-5",
        category="Programmable Logic Controller (PLC)",
        pub_number="1785-RM001",
        manual_title="Allen-Bradley PLC-5 Programmable Controllers Reference Manual",
    ),
    "DANFOSS-FC302": ModelMeta(
        slug="danfoss-vlt-fc302",
        manufacturer="Danfoss",
        exact_model="VLT FC 302",
        series="VLT AutomationDrive FC 302",
        category="Variable Frequency Drive (VFD)",
        pub_number="MG33U",
        manual_title="Danfoss VLT AutomationDrive FC 301/FC 302 Programming Guide",
    ),
    "DANFOSS-FC51": ModelMeta(
        slug="danfoss-vlt-fc51",
        manufacturer="Danfoss",
        exact_model="VLT Micro FC 51",
        series="VLT Micro Drive FC 51",
        category="Variable Frequency Drive (VFD)",
        pub_number="MG02K",
        manual_title="Danfoss VLT Micro Drive FC 51 Programming Guide",
    ),
    "SIEMENS-SIRIUS-3RW44": ModelMeta(
        slug="siemens-sirius-3rw44",
        manufacturer="Siemens",
        exact_model="SIRIUS 3RW44",
        series="SIRIUS 3RW44 Soft Starter",
        category="Solid-State Soft Starter",
        pub_number="3ZX1012-0RW44",
        manual_title="Siemens SIRIUS 3RW44 Soft Starter Manual",
    ),
    "SIEMENS-V20": ModelMeta(
        slug="siemens-sinamics-v20",
        manufacturer="Siemens",
        exact_model="SINAMICS V20",
        series="SINAMICS V20 Inverter",
        category="Variable Frequency Drive (VFD)",
        pub_number="A5E34559884",
        manual_title="Siemens SINAMICS V20 Operating Instructions",
    ),
    "SIEMENS-S7-1200": ModelMeta(
        slug="siemens-s7-1200",
        manufacturer="Siemens",
        exact_model="SIMATIC S7-1200",
        series="SIMATIC S7-1200 PLC",
        category="Programmable Logic Controller (PLC)",
        pub_number="A5E02486680",
        manual_title="Siemens SIMATIC S7-1200 Programmable Controller System Manual",
    ),
    "ABB-ACS150": ModelMeta(
        slug="abb-acs150",
        manufacturer="ABB",
        exact_model="ACS150",
        series="ACS150 Component Drive",
        category="Variable Frequency Drive (VFD)",
        pub_number="3AFE68576032",
        manual_title="ABB ACS150 Drives User's Manual",
    ),
    "ABB-ACS355": ModelMeta(
        slug="abb-acs355",
        manufacturer="ABB",
        exact_model="ACS355",
        series="ACS355 Machinery Drive",
        category="Variable Frequency Drive (VFD)",
        pub_number="3AUA0000066143",
        manual_title="ABB ACS355 Drives User's Manual",
    ),
    "ABB-PST-SOFTSTARTER": ModelMeta(
        slug="abb-pst-softstarter",
        manufacturer="ABB",
        exact_model="PST Softstarter",
        series="PST / PSTB Softstarters",
        category="Solid-State Soft Starter",
        pub_number="1SFC132003M0201",
        manual_title="ABB Softstarters Type PST30–PSTB1050 Installation and Commissioning Manual",
    ),
    "OMRON_3G3MX2_EN": ModelMeta(
        slug="omron-3g3mx2",
        manufacturer="Omron",
        exact_model="3G3MX2",
        series="MX2 Series VFD (3G3MX2)",
        category="Variable Frequency Drive (VFD)",
        pub_number="I570-E2",
        manual_title="Omron MX2 Series (3G3MX2) Multi-Function Compact Inverter User's Manual",
    ),
    "OMRON-MX2": ModelMeta(
        slug="omron-3g3mx2",
        manufacturer="Omron",
        exact_model="3G3MX2",
        series="MX2 Series VFD (3G3MX2)",
        category="Variable Frequency Drive (VFD)",
        pub_number="I570-E2",
        manual_title="Omron MX2 Series (3G3MX2) Multi-Function Compact Inverter User's Manual",
    ),
    "OMRON-CP1E": ModelMeta(
        slug="omron-cp1e",
        manufacturer="Omron",
        exact_model="CP1E PLC",
        series="SYSMAC CP1E CPU Units",
        category="Programmable Logic Controller (PLC)",
        pub_number="W480-E1",
        manual_title="Omron SYSMAC CP1E CPU Unit Hardware & Software User's Manual",
    ),
    "YASKAWA-GA500": ModelMeta(
        slug="yaskawa-ga500",
        manufacturer="Yaskawa",
        exact_model="GA500",
        series="GA500 AC Micro Drive",
        category="Variable Frequency Drive (VFD)",
        pub_number="TOEP-C7106173T",
        manual_title="Yaskawa GA500 AC Drive Installation & Primary Operation Manual",
    ),
    "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING": ModelMeta(
        slug="schneider-altivar-atv320",
        manufacturer="Schneider Electric",
        exact_model="Altivar ATV320",
        series="Altivar Machine ATV320",
        category="Variable Frequency Drive (VFD)",
        pub_number="NVE41295",
        manual_title="Schneider Electric Altivar Machine ATV320 Programming Manual",
    ),
    "SEW_MOVITRAC_LTE_B": ModelMeta(
        slug="sew-movitrac-lte-b",
        manufacturer="SEW-EURODRIVE",
        exact_model="MOVITRAC LTE-B",
        series="MOVITRAC LTE-B Frequency Inverter",
        category="Variable Frequency Drive (VFD)",
        pub_number="20045344-EN",
        manual_title="SEW-EURODRIVE MOVITRAC LTE-B Operating Instructions",
        official_url="https://download.sew-eurodrive.com/download/pdf_u/20045344.pdf",
    ),
    "WAGO_750_8202": ModelMeta(
        slug="wago-750-8202-pfc200",
        manufacturer="WAGO",
        exact_model="750-8202 PFC200",
        series="PFC200 Controller (750-8202)",
        category="Programmable Fieldbus Controller (PLC)",
        pub_number="m07508202",
        manual_title="WAGO-I/O-SYSTEM 750 PFC200 Controller 750-8202 Manual",
    ),
}

_WS_RE = re.compile(r"\s+")
_CODE_CLEAN_RE = re.compile(r"[^A-Za-z0-9._/\- +]+")
_PAGE_NUM_RE = re.compile(r"(\d+)")
_PROSE_START_RE = re.compile(
    r"^(?:activates|adjusts|allows|can|defines|describes|disables|enables|"
    r"if|must|sets|specifies|the|this|use|when)\b",
    re.IGNORECASE,
)

KIND_LABEL = {
    "fault": "Fault",
    "parameter": "Parameter",
    "spec": "Specification",
    "safety_caution": "Safety Caution",
    "procedure": "Procedure",
    "guide": "Guide",
}


def _clean_text(value: str | None, max_len: int = 140) -> str:
    """Normalize whitespace and bound text length for clean-room factual display."""
    text = _WS_RE.sub(" ", (value or "").strip())
    text = text.replace("<", "").replace(">", "")
    if len(text) <= max_len:
        return text
    cut = text[: max_len - 1].rsplit(" ", 1)[0].rstrip(" ,;:-")
    return f"{cut}…" if cut else text[: max_len - 1] + "…"


def _entry_label(title: str, kind: str, code: str) -> str:
    """Keep short factual labels and fall back to the cited entry identifier."""
    label = _WS_RE.sub(" ", title.strip()).replace("<", "").replace(">", "")
    if (
        not label
        or len(label) > 80
        or len(label.split()) > 9
        or re.search(r"[!?…]|[.;]\s|\.\s*$", label)
        or _PROSE_START_RE.match(label)
    ):
        return f"{KIND_LABEL.get(kind, 'Entry')} {code}"
    return label


def _normalize_code(raw: str) -> str:
    """Collapse search-index alias strings like '101 F101 F101' or 'F2 F002' to one canonical code."""
    cleaned = _WS_RE.sub(" ", _CODE_CLEAN_RE.sub("", (raw or "").strip())).strip()
    tokens = cleaned.split()
    if len(tokens) >= 2 and all(re.fullmatch(r"[A-Za-z]?\d+", t) for t in tokens):
        # Match patterns like ['101', 'F101', 'F101'], ['0', 'F0', 'F000'], ['F2', 'F002']
        nums = {int(re.sub(r"^[A-Za-z]+", "", t)) for t in tokens}
        if len(nums) == 1:
            prefixed = [t for t in tokens if t[0].isalpha()]
            if prefixed:
                return max(prefixed, key=len)
            return max(tokens, key=len)
    return cleaned


def _parse_int_page(val: str | None) -> int | None:
    s = (val or "").strip()
    if re.fullmatch(r"\d+", s):
        n = int(s)
        if 1 <= n <= 1500:
            return n
    return None


def _format_page_ref(printed_page: str | None, pdf_page: str | None) -> str:
    pp = (printed_page or "").strip()
    pdfp = (pdf_page or "").strip()
    pdf_num = _parse_int_page(pdfp)

    # Reject corrupt numeric printed_page values (e.g. parameter IDs 2203/9902 leaking into printed_page).
    if pp and pp.lower() not in {"none", "null", "n/a", "-"}:
        if re.fullmatch(r"\d+", pp):
            pp_num = int(pp)
            if pp_num > 1500 or (pdf_num is not None and pp_num > max(pdf_num * 4, pdf_num + 250)):
                pp = ""
    if pp and pp.lower() not in {"none", "null", "n/a", "-"}:
        return pp if pp.lower().startswith("p") else f"p. {pp}"
    if pdfp and pdfp.lower() not in {"none", "null", "n/a", "-"}:
        return f"PDF p. {pdfp}" if not pdfp.lower().startswith("pdf") else pdfp
    return ""


def _summarize_pages(pdf_pages: list[str], printed_pages: list[str]) -> str:
    """Summarize real PDF page numbers as 'PDF pp.', or printed pages as 'pp.' (never mix)."""
    pdf_nums = [n for p in pdf_pages if (n := _parse_int_page(p)) is not None]
    if pdf_nums:
        lo, hi = min(pdf_nums), max(pdf_nums)
        return f"PDF pp. {lo}–{hi}" if lo != hi else f"PDF p. {lo}"
    printed_nums = [n for p in printed_pages if (n := _parse_int_page(p)) is not None]
    if printed_nums:
        lo, hi = min(printed_nums), max(printed_nums)
        return f"pp. {lo}–{hi}" if lo != hi else f"p. {lo}"
    return "Verified manual pages"


def _build_title(meta: ModelMeta) -> str:
    candidates = [
        f"{meta.exact_model} Fault Codes & Specs | FactoryLM",
        f"{meta.exact_model} Fault Codes | FactoryLM",
        f"{meta.exact_model} Reference | FactoryLM",
        f"{meta.exact_model} | FactoryLM",
    ]
    for c in candidates:
        if len(c) <= 60:
            return c
    return f"{meta.exact_model[:46].rstrip()} | FactoryLM"


def _build_meta_description(
    meta: ModelMeta, entry_count: int, fault_count: int, top_codes: list[str], pages: str
) -> str:
    codes_str = ", ".join(top_codes[:3])
    label = f"{fault_count} fault codes" if fault_count >= 5 else f"{entry_count} cited entries"
    desc = (
        f"{meta.manufacturer} {meta.exact_model} reference: {label} "
        f"({codes_str}) with {pages} citations ({meta.pub_number}) and LOTO checks. FactoryLM."
    )
    if len(desc) > 160:
        desc = (
            f"{meta.manufacturer} {meta.exact_model} guide: {label} ({codes_str}) "
            f"with exact manual citations ({meta.pub_number}) and LOTO checks. FactoryLM."
        )
    if len(desc) > 160:
        desc = (
            f"{meta.exact_model} reference: {label} ({codes_str}) with OEM manual "
            f"page citations ({meta.pub_number}) and LOTO safety checks on FactoryLM."
        )
    if len(desc) > 160:
        desc = desc[:159].rstrip(" ,;.") + "."
    if len(desc) < 120:
        pad = " Free lookup for maintenance technicians on FactoryLM."
        desc = (desc + pad)[:160].rstrip()
        if len(desc) < 120:
            desc = (desc + " Verify against the official OEM manual.")[:160].rstrip()
    return desc


def _build_clean_room_checks(
    kind: str, code: str, title: str, page_ref: str, meta: ModelMeta
) -> list[str]:
    """Emit concise, non-prose factual verification pointers citing the OEM page."""
    if kind == "fault":
        return [
            f"Verify {meta.exact_model} code {code} ({title}) against {meta.pub_number} ({page_ref}) before resetting.",
            "Confirm zero-energy isolation (OSHA 1910.147 LOTO) and inspect power/control wiring before cabinet entry.",
        ]
    if kind == "parameter":
        return [
            f"Check {meta.exact_model} parameter {code} ({title}) in {meta.pub_number} ({page_ref}) and record the as-found value before editing.",
        ]
    if kind == "spec":
        return [
            f"Confirm {meta.exact_model} rating for {title} in {meta.pub_number} ({page_ref}) against the equipment nameplate.",
        ]
    return [
        f"Follow the OEM safety requirement for {title} in {meta.pub_number} ({page_ref}) and site LOTO procedures.",
    ]


def _extract_factual_summary(
    kind: str, code: str, title: str, page_ref: str, meta: ModelMeta
) -> str:
    """Clean-room factual summary — never reproduces verbatim OEM manual prose."""
    kind_word = KIND_LABEL.get(kind, "Entry")
    return _clean_text(
        f"{meta.exact_model} {kind_word.lower()} {code}: {title}. Cited in {meta.pub_number} ({page_ref}).",
        max_len=155,
    )


def _open_readonly(db_path: Path) -> sqlite3.Connection:
    uri = f"{db_path.resolve().as_uri()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def generate_guides(
    db_path: Path,
    *,
    min_entries: int = 20,
    max_entries_per_guide: int = 60,
    verified_date: str | None = None,
) -> list[dict[str, Any]]:
    """Build clean-room EquipmentGuide dicts from mira_offline_packs.db."""
    today_iso = verified_date or date.today().isoformat()
    conn = _open_readonly(db_path)
    try:
        manifests = conn.execute(
            "SELECT doc_id, manufacturer, series, pdf_sha256, trust_tier FROM pack_manifests ORDER BY doc_id"
        ).fetchall()

        # Group by canonical slug so duplicate doc_ids collapse cleanly.
        candidates_by_slug: dict[str, tuple[int, dict[str, Any]]] = {}

        for mf in manifests:
            doc_id = mf["doc_id"]
            if doc_id in FLAGSHIP_SKIP_DOC_IDS or doc_id in NON_MODEL_SKIP_DOC_IDS:
                continue
            meta = CANONICAL_MODEL_META.get(doc_id)
            if meta is None:
                continue

            # Strictly read ONLY structured columns — never select `excerpt` or long `body` prose.
            rows = conn.execute(
                """
                SELECT kind, code, title, pdf_page, printed_page
                FROM pack_items
                WHERE doc_id = ?
                  AND (nullif(trim(pdf_page), '') IS NOT NULL
                       OR nullif(trim(printed_page), '') IS NOT NULL)
                ORDER BY
                  CASE kind
                    WHEN 'fault' THEN 0
                    WHEN 'spec' THEN 1
                    WHEN 'parameter' THEN 2
                    WHEN 'safety_caution' THEN 3
                    ELSE 4
                  END,
                  id
                """,
                (doc_id,),
            ).fetchall()

            entries: list[dict[str, Any]] = []
            seen_codes: set[str] = set()
            pdf_pages: list[str] = []
            printed_pages: list[str] = []
            fault_count = 0
            param_count = 0
            spec_count = 0

            for r in rows:
                kind = (r["kind"] or "fault").strip().lower()
                raw_code = _normalize_code(r["code"] or "")
                page_ref = _format_page_ref(r["printed_page"], r["pdf_page"])
                if not page_ref or not (r["title"] or "").strip():
                    continue
                if not raw_code or (len(raw_code) > 24 and " " in raw_code):
                    prefix = {"spec": "SPEC", "safety_caution": "SAFE", "parameter": "PARAM"}.get(
                        kind, "REF"
                    )
                    raw_code = f"{prefix}-{len(entries) + 1}"
                code_val = raw_code[:32].strip()
                code_key = code_val.upper()
                if not code_val or code_key in seen_codes:
                    continue
                ramp = reviewed_first_ramp_concept(meta.slug, code_val) if kind == "parameter" else None
                if ramp and not supports_oem_concept(ramp, r["title"], model_slug=meta.slug, code=code_val):
                    continue
                title = _entry_label(r["title"], kind, code_val)
                seen_codes.add(code_key)
                if r["pdf_page"]:
                    pdf_pages.append(str(r["pdf_page"]))
                if r["printed_page"]:
                    printed_pages.append(str(r["printed_page"]))

                if kind == "fault":
                    fault_count += 1
                elif kind == "parameter":
                    param_count += 1
                elif kind == "spec":
                    spec_count += 1

                entries.append(
                    {
                        "code": code_val,
                        "name": title,
                        "faultType": KIND_LABEL.get(kind, "Entry"),
                        "pageRef": page_ref,
                        "summary": _extract_factual_summary(kind, code_val, title, page_ref, meta),
                        "oemChecks": _build_clean_room_checks(
                            kind, code_val, title, page_ref, meta
                        ),
                    }
                )
                if len(entries) >= max_entries_per_guide:
                    break

            if len(entries) < min_entries:
                continue

            pages_summary = _summarize_pages(pdf_pages, printed_pages)
            sha_short = (mf["pdf_sha256"] or "")[:10]
            revision = f"Pack SHA {sha_short}" if sha_short else "Verified OEM Pack"
            top_codes = [e["code"] for e in entries[:5]]
            path = f"/{meta.slug}-fault-codes"

            # Build 3 deterministic, 1:1 visible/schema-grounded FAQs.
            first, second = entries[0], entries[1]
            faqs = [
                {
                    "question": f"What does {meta.exact_model} {first['code']} ({first['name']}) refer to?",
                    "answer": (
                        f"In {meta.manufacturer} {meta.pub_number} ({first['pageRef']}), "
                        f"{first['code']} maps to {first['name']} ({first['faultType']}). "
                        f"Confirm the exact equipment nameplate and manual revision before acting."
                    ),
                },
                {
                    "question": f"Where is {meta.exact_model} {second['code']} documented?",
                    "answer": (
                        f"{meta.exact_model} entry {second['code']} ({second['name']}) is cited at "
                        f"{second['pageRef']} of {meta.manual_title} ({meta.pub_number})."
                    ),
                },
                {
                    "question": f"What safety checks apply before resetting a {meta.exact_model}?",
                    "answer": (
                        f"Record the active code and follow your site lockout/tagout (OSHA 1910.147) "
                        f"and NFPA 70E zero-energy verification procedures before opening enclosures "
                        f"or servicing {meta.exact_model} power circuits."
                    ),
                },
            ]

            count_parts = []
            if fault_count:
                count_parts.append(f"{fault_count} faults")
            if param_count:
                count_parts.append(f"{param_count} parameters")
            if spec_count:
                count_parts.append(f"{spec_count} specs")
            count_summary = ", ".join(count_parts) or f"{len(entries)} entries"

            source_obj: dict[str, Any] = {
                "title": meta.manual_title,
                "publicationNumber": meta.pub_number,
                "revision": revision,
                "publishedDate": "OEM Pack",
                "section": "Verified Faults, Parameters & Technical Specs",
                "pages": pages_summary,
                "verifiedDate": today_iso,
                "scopeNote": (
                    f"Structured technical index extracted from {meta.manufacturer} public documentation "
                    f"for interoperability; FactoryLM is not affiliated with or endorsed by {meta.manufacturer}. "
                    f"Confirm the exact model and revision before servicing."
                ),
            }
            if meta.official_url:
                source_obj["officialUrl"] = meta.official_url

            guide: dict[str, Any] = {
                "slug": meta.slug,
                "path": path,
                "aliases": [f"/equipment/{meta.slug}", f"/equipment/{meta.slug}/"],
                "manufacturer": meta.manufacturer,
                "exactModel": meta.exact_model,
                "series": meta.series,
                "equipmentCategory": meta.category,
                "title": _build_title(meta),
                "metaDescription": _build_meta_description(
                    meta, len(entries), fault_count, top_codes, pages_summary
                ),
                "eyebrow": f"{meta.manufacturer} · {meta.pub_number}",
                "h1": f"{meta.manufacturer} {meta.exact_model} Fault Codes & Reference",
                "lede": (
                    f"Page-cited {meta.manufacturer} {meta.exact_model} index covering {count_summary} "
                    f"from {meta.pub_number} ({pages_summary})."
                ),
                "updated": today_iso,
                "source": source_obj,
                "faults": entries,
                "clearing": {
                    "heading": f"Before resetting a {meta.exact_model}",
                    "pageRef": f"{meta.pub_number}, {pages_summary}",
                    "safetyNote": (
                        f"Follow site lockout/tagout (OSHA 1910.147) and NFPA 70E arc-flash rules "
                        f"before opening enclosures or testing live {meta.exact_model} circuits. "
                        f"Verify zero energy and wait for DC bus discharge where applicable."
                    ),
                    "steps": [
                        f"Record the exact {meta.exact_model} fault or parameter code and machine operating state before clearing.",
                        f"Cross-check the cited page in {meta.pub_number} ({pages_summary}) for model-specific prerequisites.",
                        "Resolve the underlying mechanical, wiring, or supply condition before issuing a reset.",
                        "Confirm personnel are clear and the driven equipment is safe to restart.",
                    ],
                },
                "cautionNote": (
                    f"Structured factual index for {meta.manufacturer} {meta.exact_model}; "
                    f"FactoryLM is independent of {meta.manufacturer}. Always verify against the OEM manual."
                ),
                "faqs": faqs,
                "relatedLinks": [
                    {
                        "href": "/equipment",
                        "title": "OEM Equipment Library",
                        "subtitle": "Browse all page-cited drives, PLCs, and soft starters",
                    },
                    {
                        "href": "/powerflex-525-fault-codes",
                        "title": "PowerFlex 525 Fault Codes",
                        "subtitle": "48 verified codes from 520-UM001O-EN-E",
                    },
                    {
                        "href": "/start",
                        "title": f"Ask MIRA about {meta.exact_model}",
                        "subtitle": "Free workspace for maintenance technicians",
                    },
                ],
                "_codeCountLabel": f"{len(entries)} cited entries",
            }

            prev = candidates_by_slug.get(meta.slug)
            if prev is None or len(rows) > prev[0]:
                candidates_by_slug[meta.slug] = (len(rows), guide)

        guides = [item[1] for item in candidates_by_slug.values()]
        guides.sort(key=lambda g: (g["manufacturer"].lower(), g["exactModel"].lower()))

        # Enrich relatedLinks with same-manufacturer sibling guides where available.
        by_mfg: dict[str, list[dict[str, Any]]] = {}
        for g in guides:
            by_mfg.setdefault(g["manufacturer"], []).append(g)
        for g in guides:
            siblings = [s for s in by_mfg.get(g["manufacturer"], []) if s["slug"] != g["slug"]]
            if siblings:
                sib = siblings[0]
                g["relatedLinks"][1] = {
                    "href": sib["path"],
                    "title": f"{sib['exactModel']} Fault Codes & Specs",
                    "subtitle": f"{sib['manufacturer']} · {sib['source']['publicationNumber']}",
                }

        # Strip internal helper keys not in EquipmentGuide interface.
        for g in guides:
            g.pop("_codeCountLabel", None)

        return guides
    finally:
        conn.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="Path to mira_offline_packs.db")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Output JSON file path")
    parser.add_argument(
        "--min-entries", type=int, default=20, help="Minimum cited entries per page"
    )
    parser.add_argument(
        "--max-entries", type=int, default=60, help="Maximum cited entries per page"
    )
    parser.add_argument("--verified-date", type=str, default=None, help="Override ISO YYYY-MM-DD")
    args = parser.parse_args()

    guides = generate_guides(
        args.db,
        min_entries=args.min_entries,
        max_entries_per_guide=args.max_entries,
        verified_date=args.verified_date,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(guides, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    sys.stdout.write(f"Generated {len(guides)} clean-room equipment guides -> {args.out}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
