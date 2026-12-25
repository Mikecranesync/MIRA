"""Canonical equipment identity isolation, Tier-4 quarantine, viewer URLs, and typed crosswalk semantics.

Stdlib-only helper shared across ``mira-mcp/oem_pack_store.py`` and
``mira-mcp/kg_sqlite_store.py`` with zero external runtime dependencies.

Provides:
  - Tier-4 quarantined document exclusion (``QUARANTINED_DOC_IDS`` / ``is_quarantined_doc``).
  - Exact catalog-number extraction and strict neighboring-model isolation preventing
    ``GS11N-20P2`` vs ``GS11N-20P5`` vs ``GS13N-20P2``, ``GS2`` vs ``GS20``, ``GS1`` vs ``GS10``,
    ``G120`` vs ``G120C``, ``EL6001`` vs ``EL6021``, and ``5CP6120`` vs ``3520`` bleed.
  - Canonical Hub v3 source viewer URL construction (``/hub/v3/source/?doc=<doc_id>&page=<N>``).
  - Typed Rosetta Stone crosswalk semantics distinguishing ``functional_similarity``,
    ``parameter_correspondence``, and ``validated_replacement_compatible`` (always defaulting
    ``validated_replacement_compatible: False`` with an explicit non-interchangeability notice).
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

# ---------------------------------------------------------------------------
# Tier-4 Quarantine Filter (NEVER returned on any retrieval or KG path)
# ---------------------------------------------------------------------------
QUARANTINED_DOC_IDS: frozenset[str] = frozenset(
    {
        "DEMAG_OTHER",
        "NEMA_MG1_PART31",
        "STLE_GREASE_VOLUMES",
        "IAENG_STARTING_METHODS",
        "SKF_VIBRATION_CM5003",
    }
)


def normalize_doc_id(doc_id: str) -> str:
    """Normalize a doc_id for quarantine checks (case-insensitive, stripping .pdf)."""
    cleaned = (doc_id or "").strip()
    if cleaned.lower().endswith(".pdf"):
        cleaned = cleaned[:-4]
    return cleaned.upper()


def is_quarantined_doc(doc_id: str) -> bool:
    """Return True if ``doc_id`` is on the Tier-4 quarantine denylist."""
    return normalize_doc_id(doc_id) in QUARANTINED_DOC_IDS


# ---------------------------------------------------------------------------
# Canonical Hub v3 Source Viewer URL Builder
# ---------------------------------------------------------------------------
def parse_positive_pdf_page(raw_page: Any) -> int | None:
    """Extract a positive integer PDF page number from strings like '42' or 'p.42'."""
    if raw_page is None or isinstance(raw_page, bool):
        return None
    if isinstance(raw_page, int):
        return raw_page if raw_page > 0 else None
    text = str(raw_page).strip()
    if not text:
        return None
    m = re.match(r"^(?:p\.?\s*)?(\d{1,5})$", text, re.I)
    if m:
        val = int(m.group(1))
        return val if val > 0 else None
    return None


def build_viewer_url(doc_id: str, pdf_page: int | str | None) -> str:
    """Build canonical Hub v3 source viewer URL: ``/hub/v3/source/?doc=<doc_id>&page=<N>``."""
    safe_doc = quote(str(doc_id or "").strip(), safe="-_.")
    page_int = parse_positive_pdf_page(pdf_page)
    if page_int is not None:
        return f"/hub/v3/source/?doc={safe_doc}&page={page_int}"
    return f"/hub/v3/source/?doc={safe_doc}"


# ---------------------------------------------------------------------------
# Exact Catalog-Number Parsing & Neighboring-Model Isolation
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class _CatalogPattern:
    name: str
    regex: re.Pattern[str]
    manufacturer: str
    family: str
    series_fn: Any
    requires_context: re.Pattern[str] | None = None


def _gs_series_from_match(m: re.Match[str]) -> str:
    prefix = m.group(1).upper()
    if prefix in {"GS10", "GS11N", "GS13N"}:
        return "GS10"
    if prefix in {"GS20", "GS20X", "GS21", "GS23"}:
        return "GS20"
    if prefix in {"GS30", "GS31", "GS33"}:
        return "GS30"
    return prefix


def _powerflex_series_from_prefix(m: re.Match[str]) -> str:
    mapping = {
        "25B": "PowerFlex 525",
        "25A": "PowerFlex 523",
        "25C": "PowerFlex 527",
        "22B": "PowerFlex 40",
        "22A": "PowerFlex 4",
        "22F": "PowerFlex 4M",
        "20G": "PowerFlex 755",
        "20F": "PowerFlex 753",
    }
    return mapping.get(m.group(1).upper(), "PowerFlex")


def _siemens_mlfb_series(m: re.Match[str]) -> str:
    code = m.group(0).upper()
    if code.startswith("6SL3210-1KE"):
        return "G120C"
    if code.startswith(("6SL3244", "6SL3210-1PE", "6SL3210-1PB")):
        return "G120"
    return "SINAMICS"


def _micro800_series(m: re.Match[str]) -> str:
    body = m.group(0).upper()
    if "LC20" in body:
        return "Micro820"
    if "LC10" in body:
        return "Micro810"
    if "LC30" in body:
        return "Micro830"
    if "LC50" in body:
        return "Micro850"
    return "Micro800"


_CAT_PUMP_CONTEXT_RE = re.compile(
    r"\b(?:cat\s*pumps?|plunger|triplex|pump|crankcase|manifold|gpm|psi|bar|seal\s+kit)\b",
    re.I,
)

_CATALOG_PATTERNS: tuple[_CatalogPattern, ...] = (
    _CatalogPattern(
        name="automationdirect_gs_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(GS(?:11N|13N|10|20X|20|21|23|30|31|33|1|2|3|4))[-_](\d{1,2}P\d|\d{3,4})(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="AutomationDirect",
        family="DURApulse",
        series_fn=_gs_series_from_match,
    ),
    _CatalogPattern(
        name="schneider_atv_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(ATV\d{2,3})([UD]\d{2,3}[A-Z]\d[A-Z0-9]{0,3})(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="Schneider Electric",
        family="Altivar",
        series_fn=lambda m: m.group(1).upper(),
    ),
    _CatalogPattern(
        name="rockwell_powerflex_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(25[ABC]|22[ABF]|20[FG])[-_]([A-Z]\d[A-Z0-9]{4,10})(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="Rockwell Automation",
        family="PowerFlex",
        series_fn=_powerflex_series_from_prefix,
    ),
    _CatalogPattern(
        name="rockwell_1769_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(1769)[-_]([A-Z]{1,3}\d{1,3}[A-Z0-9]{0,4}(?:-[A-Z0-9]{2,5})?)(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="Rockwell Automation",
        family="CompactLogix",
        series_fn=lambda _m: "1769 CompactLogix",
    ),
    _CatalogPattern(
        name="rockwell_micro800_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])2080[-_]LC\d{2}[-_][A-Z0-9]{3,8}(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="Rockwell Automation",
        family="Micro800",
        series_fn=_micro800_series,
    ),
    _CatalogPattern(
        name="siemens_sinamics_mlfb",
        regex=re.compile(
            r"(?<![A-Za-z0-9])6SL3\d{3}[-_][A-Z0-9]{5}[-_][A-Z0-9]{4}(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="Siemens",
        family="SINAMICS",
        series_fn=_siemens_mlfb_series,
    ),
    _CatalogPattern(
        name="beckhoff_terminal_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(E[LKMP]\d{4}(?:-\d{4})?|KL\d{4}|CX\d{4})(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="Beckhoff",
        family="EtherCAT Terminal",
        series_fn=lambda m: m.group(1).upper(),
    ),
    _CatalogPattern(
        name="cat_pumps_cp_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(\d{1,2}CP)\d{3,4}[A-Z]{0,3}(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="CAT Pumps",
        family="Plunger Pump",
        series_fn=lambda m: m.group(1).upper(),
    ),
    _CatalogPattern(
        name="cat_pumps_numeric_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(35[0-9]{2}[A-Z]{0,2}|25[0-9]{2}[A-Z]{0,2}|15[0-9]{2}[A-Z]{0,2}|66[0-9]{1,2}[A-Z]{0,2})(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="CAT Pumps",
        family="Plunger Pump",
        series_fn=lambda m: f"{m.group(1)[:2]}-Frame",
        requires_context=_CAT_PUMP_CONTEXT_RE,
    ),
    _CatalogPattern(
        name="wago_750_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(750[-_]\d{3,4}(?:/\d{3}-\d{3})?)(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="WAGO",
        family="WAGO-I/O-SYSTEM 750",
        series_fn=lambda m: m.group(1).upper().replace("_", "-").split("/", 1)[0],
    ),
    _CatalogPattern(
        name="abb_pst_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(PST[BX]?)(\d{2,4})(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="ABB",
        family="Softstarter",
        series_fn=lambda _m: "PST(B)",
    ),
    _CatalogPattern(
        name="abb_acs_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(ACS\d{3})[-_][A-Z0-9]{2,4}[-_][A-Z0-9]{3,6}[-_]\d[A-Z0-9]?(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="ABB",
        family="ACS Drive",
        series_fn=lambda m: m.group(1).upper(),
    ),
    _CatalogPattern(
        name="mitsubishi_freqrol_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(FR-[A-Z]\d{3})[-_]\d+(?:\.\d+)?K(?:-[A-Z0-9]+)?(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="Mitsubishi Electric",
        family="FREQROL",
        series_fn=lambda m: m.group(1).upper(),
    ),
    _CatalogPattern(
        name="omron_3g3mx2_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(3G3MX2)[-_][A-Z]{1,2}\d{3,4}[A-Z0-9]?(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="Omron",
        family="MX2",
        series_fn=lambda _m: "3G3MX2",
    ),
    _CatalogPattern(
        name="eaton_dg1_catalog",
        regex=re.compile(
            r"(?<![A-Za-z0-9])(DG1)[-_]\d{5}[A-Z]{2}(?:-[A-Z0-9]{3,5})?(?![A-Za-z0-9])",
            re.I,
        ),
        manufacturer="Eaton",
        family="PowerXL",
        series_fn=lambda _m: "DG1",
    ),
)

_SERIES_PATTERNS: tuple[tuple[re.Pattern[str], str, str, str], ...] = (
    (re.compile(r"(?<![A-Za-z0-9])G120C(?![A-Za-z0-9])", re.I), "Siemens", "SINAMICS", "G120C"),
    (re.compile(r"(?<![A-Za-z0-9])G120X(?![A-Za-z0-9])", re.I), "Siemens", "SINAMICS", "G120X"),
    (re.compile(r"(?<![A-Za-z0-9])G120D(?![A-Za-z0-9])", re.I), "Siemens", "SINAMICS", "G120D"),
    (
        re.compile(r"(?<![A-Za-z0-9])(?:G120\b.*CU240[A-Z]?-?\d?|CU240[A-Z]?-?\d?)", re.I),
        "Siemens",
        "SINAMICS",
        "G120 CU240E-2",
    ),
    (re.compile(r"(?<![A-Za-z0-9])G120(?![A-Za-z0-9])", re.I), "Siemens", "SINAMICS", "G120"),
    (
        re.compile(r"(?<![A-Za-z0-9])GS20X?(?![A-Za-z0-9])", re.I),
        "AutomationDirect",
        "DURApulse",
        "GS20",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])GS30(?![A-Za-z0-9])", re.I),
        "AutomationDirect",
        "DURApulse",
        "GS30",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])(?:GS-?10|GS11N|GS13N)(?![A-Za-z0-9])", re.I),
        "AutomationDirect",
        "DURApulse",
        "GS10",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])GS4(?![A-Za-z0-9])", re.I),
        "AutomationDirect",
        "DURApulse",
        "GS4",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])GS3(?![A-Za-z0-9])", re.I),
        "AutomationDirect",
        "DURApulse",
        "GS3",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])GS2(?![A-Za-z0-9])", re.I),
        "AutomationDirect",
        "DURApulse",
        "GS2",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])GS1(?![A-Za-z0-9])", re.I),
        "AutomationDirect",
        "DURApulse",
        "GS1",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])(?:Altivar[\s_-]*)?ATV[\s_-]*320(?![A-Za-z0-9])", re.I),
        "Schneider Electric",
        "Altivar",
        "ATV320",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])(?:Altivar[\s_-]*)?ATV[\s_-]*340(?![A-Za-z0-9])", re.I),
        "Schneider Electric",
        "Altivar",
        "ATV340",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])Altivar[\s_-]+320(?![A-Za-z0-9])", re.I),
        "Schneider Electric",
        "Altivar",
        "ATV320",
    ),
    (
        re.compile(r"\bPowerFlex[\s_-]*525\b", re.I),
        "Rockwell Automation",
        "PowerFlex",
        "PowerFlex 525",
    ),
    (
        re.compile(r"\bPowerFlex[\s_-]*523\b", re.I),
        "Rockwell Automation",
        "PowerFlex",
        "PowerFlex 523",
    ),
    (
        re.compile(r"\bPowerFlex[\s_-]*40P?\b", re.I),
        "Rockwell Automation",
        "PowerFlex",
        "PowerFlex 40",
    ),
    (
        re.compile(r"\bPowerFlex[\s_-]*4M\b", re.I),
        "Rockwell Automation",
        "PowerFlex",
        "PowerFlex 4M",
    ),
    (
        re.compile(r"\bPowerFlex[\s_-]*755\b", re.I),
        "Rockwell Automation",
        "PowerFlex",
        "PowerFlex 755",
    ),
    (
        re.compile(r"\bPowerFlex[\s_-]*753\b", re.I),
        "Rockwell Automation",
        "PowerFlex",
        "PowerFlex 753",
    ),
    (
        re.compile(r"\bIMPULSE[\s_-]*G\+[\s_-]*Mini\b", re.I),
        "Magnetek",
        "IMPULSE",
        "IMPULSE G+ Mini",
    ),
    (re.compile(r"\bMultiControl\b", re.I), "Interroll", "MultiControl", "MultiControl"),
    (re.compile(r"\bPST\(B\)|PSTB\b|\bPST\s+softstarter\b", re.I), "ABB", "Softstarter", "PST(B)"),
    (re.compile(r"(?<![A-Za-z0-9])ACS355(?![A-Za-z0-9])", re.I), "ABB", "ACS Drive", "ACS355"),
    (re.compile(r"(?<![A-Za-z0-9])ACS150(?![A-Za-z0-9])", re.I), "ABB", "ACS Drive", "ACS150"),
    (re.compile(r"(?<![A-Za-z0-9])ACS580(?![A-Za-z0-9])", re.I), "ABB", "ACS Drive", "ACS580"),
    (
        re.compile(r"(?<![A-Za-z0-9])FC[\s_-]*302(?![A-Za-z0-9])", re.I),
        "Danfoss",
        "VLT AutomationDrive",
        "FC302",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])FC[\s_-]*51(?![A-Za-z0-9])", re.I),
        "Danfoss",
        "VLT Micro Drive",
        "FC51",
    ),
    (re.compile(r"(?<![A-Za-z0-9])DG1(?![A-Za-z0-9])", re.I), "Eaton", "PowerXL", "DG1"),
    (
        re.compile(r"(?<![A-Za-z0-9])FR-?E800(?![A-Za-z0-9])", re.I),
        "Mitsubishi Electric",
        "FREQROL",
        "FR-E800",
    ),
    (re.compile(r"(?<![A-Za-z0-9])3G3MX2(?![A-Za-z0-9])", re.I), "Omron", "MX2", "3G3MX2"),
    (re.compile(r"\bFRENIC[\s_-]*Ace\b", re.I), "Fuji Electric", "FRENIC", "FRENIC-Ace"),
    (
        re.compile(r"\bMOVITRAC[\s_-]*LTE[\s_-]*B\b", re.I),
        "SEW-EURODRIVE",
        "MOVITRAC",
        "MOVITRAC LTE-B",
    ),
    (re.compile(r"\bPFC200\b", re.I), "WAGO", "WAGO-I/O-SYSTEM 750", "750-8202"),
    # Known-distinct drive/PLC series catch-alls so out-of-library rival series
    # (FR-A800, FC 360, VF-AS3, i550, G990X, S7-1500, ATV9800X, GS95, ACS880, PFC800)
    # fail closed cleanly instead of falling back to manufacturer-only retrieval.
    (
        re.compile(r"(?<![A-Za-z0-9])(G\d{3,4}[A-Z]?)(?![A-Za-z0-9])", re.I),
        "Siemens",
        "SINAMICS",
        "",
    ),
    (re.compile(r"(?<![A-Za-z0-9])(S7-\d{3,4})(?![A-Za-z0-9])", re.I), "Siemens", "SIMATIC", ""),
    (
        re.compile(r"(?<![A-Za-z0-9])(FR-[A-Z]\d{3})(?![A-Za-z0-9])", re.I),
        "Mitsubishi Electric",
        "FREQROL",
        "",
    ),
    (
        re.compile(
            r"(?<![A-Za-z0-9])(FC[\s_-]*(?:360|301|280|202|102|103|101))(?![A-Za-z0-9])", re.I
        ),
        "Danfoss",
        "VLT",
        "",
    ),
    (re.compile(r"(?<![A-Za-z0-9])(VF-[A-Z]{1,3}\d{1,3})(?![A-Za-z0-9])", re.I), "", "TOSVERT", ""),
    (
        re.compile(r"(?<![A-Za-z0-9])(i(?:510|550|950))(?![A-Za-z0-9])", re.I),
        "",
        "Lenze Inverter",
        "",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])(?:Altivar[\s_-]*)?(ATV\d{2,4}[A-Z]?)(?![A-Za-z0-9])", re.I),
        "Schneider Electric",
        "Altivar",
        "",
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])(GS\d{2,3}X?)(?![A-Za-z0-9])", re.I),
        "AutomationDirect",
        "DURApulse",
        "",
    ),
    (re.compile(r"(?<![A-Za-z0-9])(AC[SHQ]\d{3})(?![A-Za-z0-9])", re.I), "ABB", "ACS Drive", ""),
    (re.compile(r"(?<![A-Za-z0-9])(GA\d{3})(?![A-Za-z0-9])", re.I), "Yaskawa", "GA Drive", ""),
    (re.compile(r"(?<![A-Za-z0-9])(PFC\d{3})(?![A-Za-z0-9])", re.I), "WAGO", "WAGO-I/O-SYSTEM", ""),
)

_SERIES_BLEED_PAIRS: dict[str, tuple[str, ...]] = {
    "GS2": ("GS20", "GS20X", "GS21", "GS23"),
    "GS1": ("GS10", "GS11N", "GS13N"),
    "GS3": ("GS30", "GS31", "GS33"),
    "G120": ("G120C", "G120X", "G120D"),
    "G120C": ("G120X", "G120D", "CU240E-2", "CU240B-2"),
    "G120 CU240E-2": ("G120C", "G120X", "G120D"),
    "EL6001": ("EL6021", "EL6002", "EL6022"),
    "EL6021": ("EL6001", "EL6002", "EL6022"),
    "PowerFlex 4": ("PowerFlex 40", "PowerFlex 40P", "PowerFlex 4M"),
    "PowerFlex 40": ("PowerFlex 4M", "PowerFlex 525"),
}


@dataclass(frozen=True)
class EquipmentIdentity:
    """Compact equipment identity for exact catalog-number isolation."""

    raw_text: str
    manufacturer: str = ""
    equipment_family: str = ""
    series: str = ""
    exact_catalog_model: str = ""
    all_catalog_models: tuple[str, ...] = ()


def tokens_match_exact_boundary(haystack: str, token: str) -> bool:
    """Return True iff ``token`` appears in ``haystack`` with strict alphanumeric boundaries."""
    tok = (token or "").strip()
    if not tok or not haystack:
        return False
    parts = [re.escape(p) for p in re.split(r"[-_\s]+", tok) if p]
    if not parts:
        return False
    pattern = r"(?<![A-Za-z0-9])" + r"[-_\s]?".join(parts) + r"(?![A-Za-z0-9])"
    return re.search(pattern, haystack, re.I) is not None


def _canonical_sku_key(sku: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", (sku or "").upper())


def extract_catalog_models(
    text: str,
    *,
    allow_context_free_numeric_pump: bool = False,
) -> list[dict[str, str]]:
    """Extract exact catalog/model numbers with manufacturer, family, and series metadata."""
    src = text or ""
    if not src.strip():
        return []
    found: list[dict[str, str]] = []
    seen_norm: set[str] = set()
    for pat in _CATALOG_PATTERNS:
        if pat.requires_context is not None and not allow_context_free_numeric_pump:
            if not pat.requires_context.search(src):
                continue
        for m in pat.regex.finditer(src):
            raw_cat = m.group(0).upper().replace("_", "-")
            norm_key = _canonical_sku_key(raw_cat)
            if norm_key in seen_norm:
                continue
            seen_norm.add(norm_key)
            found.append(
                {
                    "catalog_model": raw_cat,
                    "manufacturer": pat.manufacturer,
                    "family": pat.family,
                    "series": pat.series_fn(m),
                    "pattern": pat.name,
                }
            )
    return found


def parse_equipment_identity(
    query: str,
    *,
    manufacturer: str = "",
    model: str = "",
) -> EquipmentIdentity:
    """Parse exact catalog SKU and parent series from query/model/manufacturer inputs."""
    combined = " ".join(part for part in (manufacturer, model, query) if (part or "").strip())
    raw_text = combined.strip()
    if not raw_text:
        return EquipmentIdentity(raw_text="")

    allow_numeric_pump = bool(
        _CAT_PUMP_CONTEXT_RE.search(combined) or (manufacturer and "cat" in manufacturer.lower())
    )
    catalog_hits = extract_catalog_models(
        combined, allow_context_free_numeric_pump=allow_numeric_pump
    )
    if not catalog_hits and model.strip() and allow_numeric_pump:
        catalog_hits = extract_catalog_models(model.strip(), allow_context_free_numeric_pump=True)

    detected_mfg = manufacturer.strip()
    detected_family = ""
    detected_series = ""
    exact_catalog = ""

    if catalog_hits:
        primary = catalog_hits[0]
        exact_catalog = primary["catalog_model"]
        detected_mfg = detected_mfg or primary["manufacturer"]
        detected_family = primary["family"]
        detected_series = primary["series"]
    else:
        for pat, mfg, fam, ser in _SERIES_PATTERNS:
            m = pat.search(combined)
            if m:
                detected_mfg = detected_mfg or mfg
                detected_family = fam
                detected_series = ser or m.group(1).upper()
                break

    return EquipmentIdentity(
        raw_text=raw_text,
        manufacturer=detected_mfg,
        equipment_family=detected_family,
        series=detected_series,
        exact_catalog_model=exact_catalog,
        all_catalog_models=tuple(h["catalog_model"] for h in catalog_hits),
    )


def detect_neighboring_models(
    text: str,
    target_identity: EquipmentIdentity,
) -> dict[str, Any]:
    """Inspect text for target model presence vs neighboring/sibling catalog models."""
    src = text or ""
    target_cat = target_identity.exact_catalog_model
    target_cat_key = _canonical_sku_key(target_cat)
    target_series = target_identity.series

    allow_numeric_pump = target_identity.manufacturer == "CAT Pumps" or bool(
        _CAT_PUMP_CONTEXT_RE.search(src)
    )
    found_catalogs = extract_catalog_models(src, allow_context_free_numeric_pump=allow_numeric_pump)
    found_skus = [h["catalog_model"] for h in found_catalogs]

    target_present = False
    sibling_models: list[str] = []

    if target_cat:
        target_present = tokens_match_exact_boundary(src, target_cat)
        target_base_before_slash = target_cat.upper().split("/", 1)[0] if "/" in target_cat else ""
        for sku in found_skus:
            if _canonical_sku_key(sku) != target_cat_key:
                if target_base_before_slash and sku.upper() == target_base_before_slash:
                    continue
                if sku not in sibling_models:
                    sibling_models.append(sku)
    elif target_series:
        target_present = tokens_match_exact_boundary(src, target_series)
        for neighbor in _SERIES_BLEED_PAIRS.get(target_series, ()):
            if tokens_match_exact_boundary(src, neighbor) and not tokens_match_exact_boundary(
                target_series, neighbor
            ):
                sibling_models.append(neighbor)

    contaminated_exclusive = bool(sibling_models) and not target_present
    return {
        "target_present": target_present,
        "sibling_models_present": sibling_models,
        "contains_sibling_models": bool(sibling_models),
        "contaminated_exclusive": contaminated_exclusive,
    }


def record_matches_identity(
    record: Mapping[str, Any],
    target_identity: EquipmentIdentity,
) -> tuple[bool, dict[str, Any]]:
    """Verify a retrieved record is isolated cleanly to ``target_identity``."""
    model_scope = str(record.get("model_scope") or "").strip()
    series_field = str(record.get("series") or "").strip()
    doc_id = str(record.get("doc_id") or "").strip()
    title = str(record.get("title") or "").strip()
    code = str(record.get("code") or "").strip()
    content = str(record.get("content") or record.get("body") or record.get("text") or "").strip()
    sf_raw = record.get("structured_facts")
    sf = (
        json.dumps(sf_raw, ensure_ascii=False) if isinstance(sf_raw, Mapping) else str(sf_raw or "")
    )

    header_blob = " ".join(p for p in (model_scope, series_field, doc_id, title, code) if p)
    full_blob = " ".join(p for p in (header_blob, content, sf) if p)

    if target_identity.series:
        series_check = detect_neighboring_models(
            header_blob,
            EquipmentIdentity(
                raw_text=target_identity.series,
                manufacturer=target_identity.manufacturer,
                series=target_identity.series,
            ),
        )
        if series_check["contaminated_exclusive"]:
            return False, {
                "reason": "neighbor_series_bleed",
                "target_present": False,
                "contains_sibling_models": True,
                "sibling_models_present": series_check["sibling_models_present"],
            }

    if target_identity.exact_catalog_model:
        if model_scope:
            scope_check = detect_neighboring_models(model_scope, target_identity)
            if scope_check["contaminated_exclusive"]:
                return False, {
                    "reason": "sibling_model_scope_mismatch",
                    "target_present": False,
                    "contains_sibling_models": True,
                    "sibling_models_present": scope_check["sibling_models_present"],
                }
        full_check = detect_neighboring_models(full_blob, target_identity)
        if full_check["contaminated_exclusive"]:
            return False, {
                "reason": "sibling_catalog_model_contamination",
                "target_present": False,
                "contains_sibling_models": True,
                "sibling_models_present": full_check["sibling_models_present"],
            }
        return True, {
            "reason": "exact_catalog_match"
            if full_check["target_present"]
            else "family_compatible",
            "target_present": full_check["target_present"],
            "contains_sibling_models": full_check["contains_sibling_models"],
            "sibling_models_present": full_check["sibling_models_present"],
        }

    if target_identity.series:
        full_series_check = detect_neighboring_models(full_blob, target_identity)
        if full_series_check["contaminated_exclusive"]:
            return False, {
                "reason": "neighbor_series_contamination",
                "target_present": False,
                "contains_sibling_models": True,
                "sibling_models_present": full_series_check["sibling_models_present"],
            }
        return True, {
            "reason": "series_match" if full_series_check["target_present"] else "compatible",
            "target_present": full_series_check["target_present"],
            "contains_sibling_models": full_series_check["contains_sibling_models"],
            "sibling_models_present": full_series_check["sibling_models_present"],
        }

    return True, {
        "reason": "unscoped",
        "target_present": False,
        "contains_sibling_models": False,
        "sibling_models_present": [],
    }


def filter_records_for_exact_model(
    records: Iterable[Mapping[str, Any]],
    target_identity: EquipmentIdentity,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Partition records into ``(kept, rejected)`` under strict neighboring-model isolation."""
    kept: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    for rec in records:
        ok, diag = record_matches_identity(rec, target_identity)
        enriched = dict(rec)
        enriched["exact_model_matched"] = bool(diag.get("target_present"))
        enriched["contains_sibling_models"] = bool(diag.get("contains_sibling_models"))
        enriched["sibling_models_present"] = list(diag.get("sibling_models_present") or [])
        if ok:
            kept.append(enriched)
        else:
            enriched["rejection_reason"] = diag.get("reason", "model_mismatch")
            rejected.append(enriched)
    return kept, rejected


# ---------------------------------------------------------------------------
# Typed Rosetta Stone Crosswalk Semantics
# ---------------------------------------------------------------------------
REL_FUNCTIONAL_SIMILARITY = "functional_similarity"
REL_PARAMETER_CORRESPONDENCE = "parameter_correspondence"
REL_VALIDATED_REPLACEMENT_COMPATIBLE = "validated_replacement_compatible"

DEFAULT_REPLACEMENT_WARNING = (
    "Functional/parameter equivalent ONLY — NOT a validated drop-in physical/electrical "
    "replacement without verifying voltage, FLA, SCCR, frame, I/O, and safety ratings."
)

REQUIRED_REPLACEMENT_VERIFICATION_FLAGS: tuple[str, ...] = (
    "verified_electrical",
    "verified_mechanical",
    "verified_frame",
    "verified_safety",
)

_RE_UNIT_MENTION = re.compile(
    r"(?<![A-Za-z0-9])(%|°\s*[cf]|percent|a(?:mps?|rms)?|v(?:ac|dc)?|hz|khz|rpm|"
    r"s(?:ec(?:onds?)?)?|ms|min|kw|hp|bar|psi)(?![A-Za-z0-9])",
    re.I,
)


def _parse_facts_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, Mapping):
        return dict(raw)
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass
    return {}


def _extract_units_from_facts(facts: Mapping[str, Any], text: str = "") -> list[str]:
    units: list[str] = []
    seen: set[str] = set()
    blobs = [
        str(facts.get(k) or "")
        for k in (
            "unit",
            "units",
            "scaling_units",
            "default",
            "default_value",
            "range",
            "setting_range",
            "scaling",
        )
    ]
    if text:
        blobs.append(text)
    for blob in blobs:
        for m in _RE_UNIT_MENTION.finditer(blob):
            u = m.group(1).lower().replace(" ", "")
            if u == "percent":
                u = "%"
            elif u in {"amp", "amps", "arms"}:
                u = "a"
            elif u in {"sec", "second", "seconds"}:
                u = "s"
            if u not in seen:
                seen.add(u)
                units.append(u)
    return units


def is_validated_replacement(verification_metadata: Mapping[str, Any] | None) -> bool:
    """Return True ONLY when complete electrical/mechanical/frame/safety verification exists."""
    if not isinstance(verification_metadata, Mapping):
        return False
    rec_id = str(verification_metadata.get("verification_record_id") or "").strip()
    if not rec_id:
        return False
    return all(
        verification_metadata.get(flag) is True for flag in REQUIRED_REPLACEMENT_VERIFICATION_FLAGS
    )


def classify_crosswalk_pair(
    pair: Mapping[str, Any],
    *,
    verification_metadata: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Attach Typed Rosetta Stone Relationship Semantics to a crosswalk mapping."""
    kind = str(pair.get("kind") or pair.get("concept_kind") or "").strip().lower()
    concept_id = str(pair.get("concept_id") or "").strip().lower()
    is_param = kind == "parameter" or concept_id.startswith("param:")

    src_facts = _parse_facts_dict(pair.get("source_facts") or pair.get("source_structured_facts"))
    tgt_facts = _parse_facts_dict(pair.get("target_facts") or pair.get("target_structured_facts"))
    src_title = str(pair.get("source_title") or "")
    tgt_title = str(pair.get("target_title") or "")

    validated = is_validated_replacement(verification_metadata)
    if validated:
        rel_type = REL_VALIDATED_REPLACEMENT_COMPATIBLE
        warning = ""
    elif is_param:
        rel_type = REL_PARAMETER_CORRESPONDENCE
        warning = DEFAULT_REPLACEMENT_WARNING
    else:
        rel_type = REL_FUNCTIONAL_SIMILARITY
        warning = DEFAULT_REPLACEMENT_WARNING

    caveats: list[str] = []
    if is_param:
        src_units = _extract_units_from_facts(src_facts, src_title)
        tgt_units = _extract_units_from_facts(tgt_facts, tgt_title)
        unit_diff_flagged = False
        if src_units and tgt_units and set(src_units) != set(tgt_units):
            caveats.append(
                f"Unit/scaling difference detected: source uses {src_units} vs target uses {tgt_units}; "
                "convert values explicitly before commissioning."
            )
            unit_diff_flagged = True
        else:
            src_unit_raw = str(
                src_facts.get("scaling_units")
                or src_facts.get("units")
                or src_facts.get("unit")
                or ""
            ).strip()
            tgt_unit_raw = str(
                tgt_facts.get("scaling_units")
                or tgt_facts.get("units")
                or tgt_facts.get("unit")
                or ""
            ).strip()
            if (
                src_unit_raw
                and tgt_unit_raw
                and src_unit_raw.lower() != tgt_unit_raw.lower()
                and not unit_diff_flagged
            ):
                caveats.append(
                    f"Unit/scaling difference detected: source uses {src_unit_raw!r} vs target uses {tgt_unit_raw!r}; "
                    "convert values explicitly before commissioning."
                )
        src_def = str(src_facts.get("default_value") or src_facts.get("default") or "").strip()
        tgt_def = str(tgt_facts.get("default_value") or tgt_facts.get("default") or "").strip()
        if src_def and tgt_def and src_def.lower() != tgt_def.lower():
            caveats.append(
                f"Factory default differs: source default={src_def!r} vs target default={tgt_def!r}."
            )
        src_rng = str(src_facts.get("setting_range") or src_facts.get("range") or "").strip()
        tgt_rng = str(tgt_facts.get("setting_range") or tgt_facts.get("range") or "").strip()
        if src_rng and tgt_rng and src_rng.lower() != tgt_rng.lower():
            caveats.append(
                f"Setting range differs: source range={src_rng!r} vs target range={tgt_rng!r}."
            )
        if not caveats:
            caveats.append(
                "Verify parameter units, decimal scaling, min/max range, and factory default in both OEM manuals."
            )

    out = dict(pair)
    out["relationship_type"] = rel_type
    out["validated_replacement_compatible"] = validated
    out["replacement_warning"] = warning
    out["scaling_caveats"] = caveats
    if validated and verification_metadata is not None:
        out["verification_record_id"] = str(verification_metadata["verification_record_id"])
    return out
