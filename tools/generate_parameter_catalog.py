#!/usr/bin/env python3
"""Generate clean-room Universal Parameter Lookup JSON from mira_offline_packs.db.

Reads ``pack_items`` (``kind='parameter'``), ``pack_manifests``, and
``concept_mappings`` in strict read-only URI mode (``?mode=ro``), applies
anti-thin-content (>= 15 unique cited parameters) and canonical-slug
deduplication gates, NEVER reads ``excerpt`` or copies raw OEM prose, and
emits ``mira-web/src/factorylm-ui/pack-parameters.generated.json``.

Usage:
    python3 tools/generate_parameter_catalog.py \
        --db /Users/charlienode/factorylm/tools/colab/results/mira_offline_packs.db \
        --out mira-web/src/factorylm-ui/pack-parameters.generated.json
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
    Path(__file__).resolve().parents[1] / "mira-web/src/factorylm-ui/pack-parameters.generated.json"
)


@dataclass(frozen=True)
class ParamModelMeta:
    slug: str
    manufacturer: str
    exact_model: str
    series: str
    category: str
    pub_number: str
    manual_title: str
    fault_guide_path: str | None = None
    official_url: str | None = None


# Canonical normalization for every drive / PLC / soft-starter pack with
# indexed commissioning parameters. Duplicate archive doc_ids collapse onto the
# same slug, keeping the richest pack.
CANONICAL_PARAM_META: dict[str, ParamModelMeta] = {
    "powerflex_525": ParamModelMeta(
        slug="powerflex-525",
        manufacturer="Rockwell Automation",
        exact_model="PowerFlex 525",
        series="PowerFlex 520-Series AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="520-UM001O-EN-E",
        manual_title="PowerFlex 520-series Adjustable Frequency AC Drive User Manual",
        fault_guide_path="/powerflex-525-fault-codes",
        official_url="https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf",
    ),
    "AUTOMATIONDIRECT-GS10-FULL": ParamModelMeta(
        slug="durapulse-gs10",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS10",
        series="DURApulse GS10 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS10_UMW",
        manual_title="DURApulse GS10 AC Drive User Manual",
        fault_guide_path="/durapulse-gs10-fault-codes",
    ),
    "durapulse_gs10": ParamModelMeta(
        slug="durapulse-gs10",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS10",
        series="DURApulse GS10 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS10_UMW",
        manual_title="DURApulse GS10 AC Drive User Manual",
        fault_guide_path="/durapulse-gs10-fault-codes",
    ),
    "AUTOMATIONDIRECT_GS4": ParamModelMeta(
        slug="durapulse-gs4",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS4",
        series="DURApulse GS4 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS4-UMW",
        manual_title="DURApulse GS4 AC Drive User Manual",
        official_url="https://cdn.automationdirect.com/static/manuals/gs4m/gs4umw.pdf",
    ),
    "AUTOMATIONDIRECT_HVAC_DRIVES": ParamModelMeta(
        slug="durapulse-gs30",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS30",
        series="DURApulse GS30 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS30-UMW",
        manual_title="DURApulse GS30 AC Drive User Manual",
    ),
    "AUTOMATIONDIRECT_GS3": ParamModelMeta(
        slug="durapulse-gs3",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS3",
        series="DURApulse GS3 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS3-M",
        manual_title="DURApulse GS3 AC Drive User Manual",
        official_url="https://cdn.automationdirect.com/static/manuals/gs3m/gs3m.pdf",
    ),
    "AUTOMATIONDIRECT_GS2_DIRECT": ParamModelMeta(
        slug="automationdirect-gs2",
        manufacturer="AutomationDirect",
        exact_model="GS2 AC Drive",
        series="GS2 Series AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS2-M",
        manual_title="AutomationDirect GS2 AC Drive User Manual",
        official_url="https://cdn.automationdirect.com/static/manuals/gs2m/gs2m.pdf",
    ),
    "AUTOMATIONDIRECT-GS2": ParamModelMeta(
        slug="automationdirect-gs2",
        manufacturer="AutomationDirect",
        exact_model="GS2 AC Drive",
        series="GS2 Series AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS2-M",
        manual_title="AutomationDirect GS2 AC Drive User Manual",
        official_url="https://cdn.automationdirect.com/static/manuals/gs2m/gs2m.pdf",
    ),
    "AUTOMATIONDIRECT_GS20": ParamModelMeta(
        slug="durapulse-gs20",
        manufacturer="AutomationDirect",
        exact_model="DURApulse GS20",
        series="DURApulse GS20 AC Drives",
        category="Variable Frequency Drive (VFD)",
        pub_number="GS20-UMW",
        manual_title="DURApulse GS20 AC Drive User Manual",
    ),
    "MAGNETEK_IMPULSE_G_MINI": ParamModelMeta(
        slug="magnetek-impulse-g-mini",
        manufacturer="Magnetek",
        exact_model="IMPULSE G+ Mini",
        series="IMPULSE G+ Mini Crane Drive",
        category="Crane & Hoist VFD",
        pub_number="IMPULSE-G-MINI-TM",
        manual_title="Magnetek IMPULSE G+ Mini Technical Manual",
    ),
    "ROCKWELL-SMC-50": ParamModelMeta(
        slug="allen-bradley-smc-50",
        manufacturer="Rockwell Automation",
        exact_model="SMC-50 Soft Starter",
        series="Bulletin 150 SMC-50",
        category="Solid-State Soft Starter",
        pub_number="150-UM011",
        manual_title="Allen-Bradley SMC-50 Smart Motor Controller User Manual",
    ),
    "ROCKWELL-MICRO820": ParamModelMeta(
        slug="allen-bradley-micro820",
        manufacturer="Rockwell Automation",
        exact_model="Micro820 PLC",
        series="Bulletin 2080 Micro820",
        category="Programmable Logic Controller (PLC)",
        pub_number="2080-UM005",
        manual_title="Allen-Bradley Micro820 Programmable Controllers User Manual",
    ),
    "MICRO820-MODBUS-MAP": ParamModelMeta(
        slug="allen-bradley-micro820",
        manufacturer="Rockwell Automation",
        exact_model="Micro820 PLC",
        series="Bulletin 2080 Micro820",
        category="Programmable Logic Controller (PLC)",
        pub_number="2080-UM005",
        manual_title="Allen-Bradley Micro820 Programmable Controllers User Manual",
    ),
    "1785-RM001_-EN-P": ParamModelMeta(
        slug="allen-bradley-plc-5",
        manufacturer="Rockwell Automation",
        exact_model="PLC-5 Controller",
        series="Bulletin 1785 PLC-5",
        category="Programmable Logic Controller (PLC)",
        pub_number="1785-RM001",
        manual_title="Allen-Bradley PLC-5 Programmable Controllers Reference Manual",
    ),
    "DANFOSS-FC302": ParamModelMeta(
        slug="danfoss-vlt-fc302",
        manufacturer="Danfoss",
        exact_model="VLT FC 302",
        series="VLT AutomationDrive FC 302",
        category="Variable Frequency Drive (VFD)",
        pub_number="MG33U",
        manual_title="Danfoss VLT AutomationDrive FC 301/FC 302 Programming Guide",
    ),
    "DANFOSS-FC51": ParamModelMeta(
        slug="danfoss-vlt-fc51",
        manufacturer="Danfoss",
        exact_model="VLT Micro FC 51",
        series="VLT Micro Drive FC 51",
        category="Variable Frequency Drive (VFD)",
        pub_number="MG02K",
        manual_title="Danfoss VLT Micro Drive FC 51 Programming Guide",
    ),
    "SIEMENS-SIRIUS-3RW44": ParamModelMeta(
        slug="siemens-sirius-3rw44",
        manufacturer="Siemens",
        exact_model="SIRIUS 3RW44",
        series="SIRIUS 3RW44 Soft Starter",
        category="Solid-State Soft Starter",
        pub_number="3ZX1012-0RW44",
        manual_title="Siemens SIRIUS 3RW44 Soft Starter Manual",
    ),
    "SIEMENS-V20": ParamModelMeta(
        slug="siemens-sinamics-v20",
        manufacturer="Siemens",
        exact_model="SINAMICS V20",
        series="SINAMICS V20 Inverter",
        category="Variable Frequency Drive (VFD)",
        pub_number="A5E34559884",
        manual_title="Siemens SINAMICS V20 Operating Instructions",
    ),
    "SIEMENS-S7-1200": ParamModelMeta(
        slug="siemens-s7-1200",
        manufacturer="Siemens",
        exact_model="SIMATIC S7-1200",
        series="SIMATIC S7-1200 PLC",
        category="Programmable Logic Controller (PLC)",
        pub_number="A5E02486680",
        manual_title="Siemens SIMATIC S7-1200 Programmable Controller System Manual",
    ),
    "SIEMENS_SINAMICS_G120_CU240": ParamModelMeta(
        slug="siemens-sinamics-g120",
        manufacturer="Siemens",
        exact_model="SINAMICS G120",
        series="SINAMICS G120 / CU240",
        category="Variable Frequency Drive (VFD)",
        pub_number="A5E34263257B",
        manual_title="Siemens SINAMICS G120 Control Units CU240B-2 / CU240E-2 List Manual",
        fault_guide_path="/siemens-sinamics-g120-fault-codes",
    ),
    "SIEMENS_SINAMICS_G120C_LIST": ParamModelMeta(
        slug="siemens-sinamics-g120c",
        manufacturer="Siemens",
        exact_model="SINAMICS G120C",
        series="SINAMICS G120C Compact Converter",
        category="Variable Frequency Drive (VFD)",
        pub_number="A5E34263257B",
        manual_title="Siemens SINAMICS G120C Parameter List Manual",
        fault_guide_path="/siemens-sinamics-g120-fault-codes",
    ),
    "SIEMENS-G120C": ParamModelMeta(
        slug="siemens-sinamics-g120c",
        manufacturer="Siemens",
        exact_model="SINAMICS G120C",
        series="SINAMICS G120C Compact Converter",
        category="Variable Frequency Drive (VFD)",
        pub_number="A5E34263257B",
        manual_title="Siemens SINAMICS G120C Parameter List Manual",
        fault_guide_path="/siemens-sinamics-g120-fault-codes",
    ),
    "siemens_g120": ParamModelMeta(
        slug="siemens-sinamics-g120",
        manufacturer="Siemens",
        exact_model="SINAMICS G120",
        series="SINAMICS G120 / CU240",
        category="Variable Frequency Drive (VFD)",
        pub_number="A5E34263257B",
        manual_title="Siemens SINAMICS G120 Operating Instructions",
        fault_guide_path="/siemens-sinamics-g120-fault-codes",
    ),
    "ABB-ACS150": ParamModelMeta(
        slug="abb-acs150",
        manufacturer="ABB",
        exact_model="ACS150",
        series="ACS150 Component Drive",
        category="Variable Frequency Drive (VFD)",
        pub_number="3AFE68576032",
        manual_title="ABB ACS150 Drives User's Manual",
    ),
    "ABB-ACS355": ParamModelMeta(
        slug="abb-acs355",
        manufacturer="ABB",
        exact_model="ACS355",
        series="ACS355 Machinery Drive",
        category="Variable Frequency Drive (VFD)",
        pub_number="3AUA0000066143",
        manual_title="ABB ACS355 Drives User's Manual",
    ),
    "ABB-PST-SOFTSTARTER": ParamModelMeta(
        slug="abb-pst-softstarter",
        manufacturer="ABB",
        exact_model="PST Softstarter",
        series="PST / PSTB Softstarters",
        category="Solid-State Soft Starter",
        pub_number="1SFC132003M0201",
        manual_title="ABB Softstarters Type PST30–PSTB1050 Commissioning Manual",
    ),
    "OMRON_3G3MX2_EN": ParamModelMeta(
        slug="omron-3g3mx2",
        manufacturer="Omron",
        exact_model="3G3MX2",
        series="MX2 Series VFD (3G3MX2)",
        category="Variable Frequency Drive (VFD)",
        pub_number="I570-E2",
        manual_title="Omron MX2 Series (3G3MX2) Multi-Function Inverter User's Manual",
    ),
    "OMRON-MX2": ParamModelMeta(
        slug="omron-3g3mx2",
        manufacturer="Omron",
        exact_model="3G3MX2",
        series="MX2 Series VFD (3G3MX2)",
        category="Variable Frequency Drive (VFD)",
        pub_number="I570-E2",
        manual_title="Omron MX2 Series (3G3MX2) Multi-Function Inverter User's Manual",
    ),
    "OMRON-CP1E": ParamModelMeta(
        slug="omron-cp1e",
        manufacturer="Omron",
        exact_model="CP1E PLC",
        series="SYSMAC CP1E CPU Units",
        category="Programmable Logic Controller (PLC)",
        pub_number="W480-E1",
        manual_title="Omron SYSMAC CP1E CPU Unit User's Manual",
    ),
    "YASKAWA-GA500": ParamModelMeta(
        slug="yaskawa-ga500",
        manufacturer="Yaskawa",
        exact_model="GA500",
        series="GA500 AC Micro Drive",
        category="Variable Frequency Drive (VFD)",
        pub_number="TOEP-C7106173T",
        manual_title="Yaskawa GA500 AC Drive Installation & Primary Operation Manual",
    ),
    "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING": ParamModelMeta(
        slug="schneider-altivar-atv320",
        manufacturer="Schneider Electric",
        exact_model="Altivar ATV320",
        series="Altivar Machine ATV320",
        category="Variable Frequency Drive (VFD)",
        pub_number="NVE41295",
        manual_title="Schneider Electric Altivar Machine ATV320 Programming Manual",
    ),
    "SE-LXM32A-CANOPEN-0198441113779": ParamModelMeta(
        slug="schneider-lexium-32a",
        manufacturer="Schneider Electric",
        exact_model="Lexium 32A Servo",
        series="Lexium 32A CANopen Servo Drive",
        category="Servo Drive",
        pub_number="0198441113779",
        manual_title="Schneider Electric Lexium 32A CANopen Servo Drive Manual",
    ),
    "SEW_MOVITRAC_LTE_B": ParamModelMeta(
        slug="sew-movitrac-lte-b",
        manufacturer="SEW-EURODRIVE",
        exact_model="MOVITRAC LTE-B",
        series="MOVITRAC LTE-B Frequency Inverter",
        category="Variable Frequency Drive (VFD)",
        pub_number="20045344-EN",
        manual_title="SEW-EURODRIVE MOVITRAC LTE-B Operating Instructions",
        official_url="https://download.sew-eurodrive.com/download/pdf_u/20045344.pdf",
    ),
    "WAGO_750_8202": ParamModelMeta(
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
_RANGE_RE = re.compile(r"(?:^|\|\s*)Range:\s*([^|]+)", re.IGNORECASE)
_DEFAULT_RE = re.compile(r"(?:^|\|\s*)Default:\s*([^|]+)", re.IGNORECASE)
_UNITS_RE = re.compile(r"(?:^|\|\s*)Units?:\s*([^|]+)", re.IGNORECASE)
_UNIT = (
    r"(?:%|hz|khz|rpm|r/min|s|sec|ms|min|h|v|mv|a|ma|kw|w|hp|nm|n·m|°c|°f|db|bps|kbps|mbps|ohm|Ω)"
)
_NUMBER = r"[+\-−]?(?:\d+(?:\.\d+)?|\.\d+)"
_VALUE = rf"{_NUMBER}(?:\s*{_UNIT})?"
_VALUE_RE = re.compile(
    rf"(?:{_VALUE}(?:\s*(?:[-–—~…/]|\.{{2,3}}|to|,)\s*{_VALUE})*|"
    r"on|off|on/off|off/on|enabled|disabled|true|false|auto|manual)",
    re.IGNORECASE,
)
_UNIT_RE = re.compile(_UNIT, re.IGNORECASE)
_PROSE_START_RE = re.compile(
    r"^(?:activates|deactivates|adjusts|allows|can|defines|determines|"
    r"disables|enables|if|must|sets|specifies|the|this|use|when)\b",
    re.IGNORECASE,
)


def _clean_text(value: str | None, max_len: int = 120) -> str:
    text = _WS_RE.sub(" ", (value or "").strip()).replace("<", "").replace(">", "")
    if len(text) <= max_len:
        return text
    cut = text[: max_len - 1].rsplit(" ", 1)[0].rstrip(" ,;:-")
    return f"{cut}…" if cut else text[: max_len - 1] + "…"


def _clean_title(value: str | None, max_len: int = 84) -> str:
    text = _WS_RE.sub(" ", (value or "").strip()).replace("<", "").replace(">", "")
    if ". " in text:
        head = text.split(". ", 1)[0].strip()
        if len(head) >= 8:
            text = head
    return _clean_text(text, max_len=max_len)


def _parameter_label(value: str | None, code: str) -> str:
    label = _WS_RE.sub(" ", (value or "").strip())
    if (
        not label
        or len(label) > 84
        or len(label.split()) > 9
        or re.search(r"[!?]|[.;]\s|\.\s*$", label)
        or _PROSE_START_RE.match(label)
    ):
        return f"Parameter {code}"
    return _clean_title(label)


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
    pdf_nums = [n for p in pdf_pages if (n := _parse_int_page(p)) is not None]
    if pdf_nums:
        lo, hi = min(pdf_nums), max(pdf_nums)
        return f"PDF pp. {lo}–{hi}" if lo != hi else f"PDF p. {lo}"
    printed_nums = [n for p in printed_pages if (n := _parse_int_page(p)) is not None]
    if printed_nums:
        lo, hi = min(printed_nums), max(printed_nums)
        return f"pp. {lo}–{hi}" if lo != hi else f"p. {lo}"
    return "Verified manual pages"


def _parse_structured_fields(
    body: str | None, structured_facts: str | None
) -> tuple[str | None, str | None, str | None]:
    """Accept only factual range, default, and unit tokens from either pack format."""
    try:
        facts = json.loads(structured_facts or "{}")
    except json.JSONDecodeError:
        facts = {}
    if not isinstance(facts, dict):
        facts = {}

    def _norm(
        keys: tuple[str, ...], legacy: re.Pattern[str], pattern: re.Pattern[str], limit: int
    ) -> str | None:
        values = [facts.get(key) for key in keys]
        if match := legacy.search(body or ""):
            values.append(match.group(1))
        for raw in values:
            if isinstance(raw, str):
                value = _WS_RE.sub(" ", raw.strip())
                if len(value) <= limit and pattern.fullmatch(value):
                    return value
        return None

    return (
        _norm(("setting_range", "range"), _RANGE_RE, _VALUE_RE, 64),
        _norm(("default_value", "default"), _DEFAULT_RE, _VALUE_RE, 40),
        _norm(("units", "unit"), _UNITS_RE, _UNIT_RE, 24),
    )


def _build_clean_room_explanation(
    meta: ParamModelMeta,
    code: str,
    name: str,
    rng: str | None,
    dfl: str | None,
    units: str | None,
    page_ref: str,
    concept_label: str | None,
) -> str:
    """Deterministic 1-2 sentence factual explanation derived strictly from structured fields."""
    details: list[str] = []
    if rng:
        details.append(f"range {rng}")
    if dfl:
        details.append(f"default {dfl}")
    if units and (not rng or units.lower() not in rng.lower()):
        details.append(f"units {units}")

    if details:
        s1 = f"Configures {name} ({code}) on {meta.exact_model} ({'; '.join(details)})."
    else:
        s1 = f"Configures {name} ({code}) on {meta.exact_model}; see OEM {page_ref} for range and default."

    if concept_label:
        s2 = f" Standard role: {concept_label}. Verify prerequisites in {meta.pub_number} ({page_ref})."
    else:
        s2 = f" Verify prerequisites and operating mode in {meta.pub_number} ({page_ref})."
    return _clean_text(s1 + s2, max_len=240)


def _build_title(meta: ParamModelMeta) -> str:
    candidates = [
        f"{meta.exact_model} Parameter List & Lookup | FactoryLM",
        f"{meta.exact_model} Parameters & Specs | FactoryLM",
        f"{meta.exact_model} Parameters | FactoryLM",
        f"{meta.exact_model} Params | FactoryLM",
    ]
    for c in candidates:
        if len(c) <= 60:
            return c
    return f"{meta.exact_model[:46].rstrip()} | FactoryLM"


def _build_meta_description(
    meta: ParamModelMeta, count: int, top_codes: list[str], pages: str
) -> str:
    codes_str = ", ".join(top_codes[:3])
    desc = (
        f"Search {count} cited {meta.manufacturer} {meta.exact_model} parameters "
        f"({codes_str}) with range, default, and {pages} citations ({meta.pub_number}). FactoryLM."
    )
    if len(desc) > 160:
        desc = (
            f"Search {count} {meta.exact_model} parameters ({codes_str}) with ranges, "
            f"defaults, and OEM page citations ({meta.pub_number}) on FactoryLM."
        )
    if len(desc) > 160:
        desc = desc[:159].rstrip(" ,;.") + "."
    if len(desc) < 120:
        desc = (desc + " Free commissioning lookup for maintenance technicians.")[:160].rstrip()
        if len(desc) < 120:
            desc = (desc + " Verify against the official OEM manual.")[:160].rstrip()
    return desc


def _slugify_anchor(code: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", code.lower()).strip("-") or "entry"


def _open_readonly(db_path: Path) -> sqlite3.Connection:
    uri = f"{db_path.resolve().as_uri()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def generate_parameter_catalog(
    db_path: Path,
    *,
    min_params: int = 15,
    max_params_per_model: int = 260,
    verified_date: str | None = None,
) -> list[dict[str, Any]]:
    """Build clean-room ParameterGuide dicts from mira_offline_packs.db."""
    today_iso = verified_date or date.today().isoformat()
    conn = _open_readonly(db_path)
    try:
        # Load canonical concept labels + parameter mappings for cross-vendor links.
        concepts: dict[str, str] = {}
        try:
            for r in conn.execute("SELECT concept_id, label FROM canonical_concepts"):
                concepts[r["concept_id"]] = r["label"]
        except sqlite3.OperationalError:
            pass

        columns = {row["name"] for row in conn.execute("PRAGMA table_info(pack_items)")}
        facts_column = "structured_facts" if "structured_facts" in columns else "NULL AS structured_facts"

        # Keep cited concept associations whose labels agree with the concept.
        doc_code_concept: dict[tuple[str, str], str] = {}
        try:
            for r in conn.execute(
                """
                SELECT cm.concept_id, cm.doc_id, cm.code, cm.title
                FROM concept_mappings AS cm
                JOIN canonical_concepts AS c ON c.concept_id = cm.concept_id
                WHERE c.kind = 'parameter' AND nullif(trim(cm.code), '') IS NOT NULL
                  AND cm.provenance_tier = 'manual_cited'
                ORDER BY cm.id
                """
            ):
                doc_id = r["doc_id"]
                if doc_id not in CANONICAL_PARAM_META:
                    continue
                code_clean = _CODE_CLEAN_RE.sub("", (r["code"] or "").strip())[:32].strip()
                if not code_clean:
                    continue
                cid = r["concept_id"]
                if supports_oem_concept(
                    cid, r["title"], model_slug=CANONICAL_PARAM_META[doc_id].slug, code=code_clean
                ):
                    doc_code_concept.setdefault((doc_id, code_clean.lower()), cid)
        except sqlite3.OperationalError:
            pass

        manifests = conn.execute(
            "SELECT doc_id, pdf_sha256 FROM pack_manifests ORDER BY doc_id"
        ).fetchall()

        # First pass: build candidate parameter lists per canonical slug, keeping the richest pack.
        candidates_by_slug: dict[str, tuple[int, dict[str, Any]]] = {}

        for mf in manifests:
            doc_id = mf["doc_id"]
            meta = CANONICAL_PARAM_META.get(doc_id)
            if meta is None:
                continue

            # Read structured facts and legacy tagged values without the source excerpt.
            rows = conn.execute(
                f"""
                SELECT code, title, body, pdf_page, printed_page, concepts, {facts_column}
                FROM pack_items
                WHERE doc_id = ?
                  AND kind = 'parameter'
                  AND (nullif(trim(pdf_page), '') IS NOT NULL
                       OR nullif(trim(printed_page), '') IS NOT NULL)
                ORDER BY id
                """,
                (doc_id,),
            ).fetchall()

            entries: list[dict[str, Any]] = []
            seen_codes: set[str] = set()
            pdf_pages: list[str] = []
            printed_pages: list[str] = []

            for r in rows:
                raw_code = _CODE_CLEAN_RE.sub("", (r["code"] or "").strip())
                page_ref = _format_page_ref(r["printed_page"], r["pdf_page"])
                if not raw_code or not r["title"] or not page_ref:
                    continue
                if len(raw_code) > 24 and " " in raw_code:
                    continue
                code_val = raw_code[:32].strip()
                code_key = code_val.upper()
                if not code_val or code_key in seen_codes:
                    continue
                ramp = reviewed_first_ramp_concept(meta.slug, code_val)
                if ramp and not supports_oem_concept(ramp, r["title"], model_slug=meta.slug, code=code_val):
                    continue
                title = _parameter_label(r["title"], code_val)
                seen_codes.add(code_key)
                if r["pdf_page"]:
                    pdf_pages.append(str(r["pdf_page"]))
                if r["printed_page"]:
                    printed_pages.append(str(r["printed_page"]))

                # The GS2 first-ramp table has unconditional ranges and defaults.
                # Other packs can store a partial range from a conditional table.
                facts = r["structured_facts"] if meta.slug == "automationdirect-gs2" and ramp else None
                rng, dfl, units = _parse_structured_fields(r["body"], facts)
                cid = doc_code_concept.get((doc_id, code_val.lower()))
                if cid and not supports_oem_concept(cid, r["title"], model_slug=meta.slug, code=code_val):
                    cid = None
                if not cid and r["concepts"]:
                    for tok in str(r["concepts"]).split():
                        if (
                            tok.startswith("param:")
                            and tok in concepts
                            and supports_oem_concept(tok, r["title"], model_slug=meta.slug, code=code_val)
                        ):
                            cid = tok
                            break
                concept_label = concepts.get(cid) if cid else None

                entry: dict[str, Any] = {
                    "code": code_val,
                    "anchor": f"param-{_slugify_anchor(code_val)}",
                    "name": title,
                    "range": rng,
                    "defaultValue": dfl,
                    "units": units,
                    "whatItDoes": _build_clean_room_explanation(
                        meta, code_val, title, rng, dfl, units, page_ref, concept_label
                    ),
                    "pageRef": page_ref,
                }
                if cid:
                    entry["conceptId"] = cid
                    if concept_label:
                        entry["conceptLabel"] = concept_label
                entries.append(entry)
                if len(entries) >= max_params_per_model:
                    break

            if len(entries) < min_params:
                continue

            pages_summary = _summarize_pages(pdf_pages, printed_pages)
            sha_short = (mf["pdf_sha256"] or "")[:10]
            revision = f"Pack SHA {sha_short}" if sha_short else "Verified OEM Pack"
            top_codes = [e["code"] for e in entries[:5]]
            first, second = entries[0], entries[1]

            faqs = [
                {
                    "question": f"What does {meta.exact_model} parameter {first['code']} ({first['name']}) control?",
                    "answer": first["whatItDoes"],
                },
                {
                    "question": f"Where is {meta.exact_model} parameter {second['code']} documented?",
                    "answer": (
                        f"{meta.exact_model} parameter {second['code']} ({second['name']}) is cited at "
                        f"{second['pageRef']} of {meta.manual_title} ({meta.pub_number})."
                    ),
                },
                {
                    "question": f"What safety steps apply before changing {meta.exact_model} parameters?",
                    "answer": (
                        f"Record as-found values before editing {meta.exact_model} commissioning parameters, "
                        f"confirm the machine is stopped and personnel are clear, and follow site lockout/tagout "
                        f"(OSHA 1910.147) and NFPA 70E procedures before opening enclosures."
                    ),
                },
            ]

            guide: dict[str, Any] = {
                "slug": meta.slug,
                "path": f"/parameters/{meta.slug}",
                "faultGuidePath": meta.fault_guide_path,
                "manufacturer": meta.manufacturer,
                "exactModel": meta.exact_model,
                "series": meta.series,
                "equipmentCategory": meta.category,
                "pubNumber": meta.pub_number,
                "manualTitle": meta.manual_title,
                "revision": revision,
                "pages": pages_summary,
                "updated": today_iso,
                "title": _build_title(meta),
                "metaDescription": _build_meta_description(
                    meta, len(entries), top_codes, pages_summary
                ),
                "scopeNote": (
                    f"Structured commissioning parameter index extracted from {meta.manufacturer} public "
                    f"documentation for interoperability; FactoryLM is not affiliated with or endorsed by "
                    f"{meta.manufacturer}. Confirm exact model and firmware revision before editing parameters."
                ),
                "parameters": entries,
                "faqs": faqs,
            }
            if meta.official_url:
                guide["officialUrl"] = meta.official_url

            prev = candidates_by_slug.get(meta.slug)
            if prev is None or len(entries) > prev[0]:
                candidates_by_slug[meta.slug] = (len(entries), guide)

        guides = [item[1] for item in candidates_by_slug.values()]
        guides.sort(key=lambda g: (g["manufacturer"].lower(), g["exactModel"].lower()))

        # Index only published rows so every equivalent points to a real cited anchor.
        published_equivalents: dict[str, dict[str, dict[str, str]]] = {}
        for guide in guides:
            for entry in guide["parameters"]:
                if cid := entry.get("conceptId"):
                    published_equivalents.setdefault(cid, {}).setdefault(
                        guide["slug"],
                        {
                            "slug": guide["slug"],
                            "manufacturer": guide["manufacturer"],
                            "exactModel": guide["exactModel"],
                            "code": entry["code"],
                            "pageRef": entry["pageRef"],
                            "href": f"{guide['path']}#{entry['anchor']}",
                        },
                    )
        for g in guides:
            for entry in g["parameters"]:
                cid = entry.get("conceptId")
                if not cid:
                    continue
                equivs = [
                    eq for slug, eq in published_equivalents[cid].items() if slug != g["slug"]
                ][:4]
                if equivs:
                    entry["equivalents"] = equivs

        return guides
    finally:
        conn.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="Path to mira_offline_packs.db")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Output JSON file path")
    parser.add_argument("--min-params", type=int, default=15, help="Minimum cited params per model")
    parser.add_argument(
        "--max-params", type=int, default=260, help="Maximum cited params per model"
    )
    parser.add_argument("--verified-date", type=str, default=None, help="Override ISO YYYY-MM-DD")
    args = parser.parse_args()

    guides = generate_parameter_catalog(
        args.db,
        min_params=args.min_params,
        max_params_per_model=args.max_params,
        verified_date=args.verified_date,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(guides, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    total_params = sum(len(g["parameters"]) for g in guides)
    sys.stdout.write(
        f"Generated {len(guides)} parameter guides ({total_params} parameters) -> {args.out}\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
