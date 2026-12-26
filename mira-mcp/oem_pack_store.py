"""Read-only ALLDATA OEM pack lookup and cross-vendor Rosetta Stone engine for mira-mcp.

Strictly read-only (SQLite ``?mode=ro``), deterministic (zero LLM tokens), and
gated by ``mira_safety_guard.evaluate`` before any database access.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import sys
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from equipment_isolation import (
    DEFAULT_REPLACEMENT_WARNING,
    QUARANTINED_DOC_IDS,
    EquipmentIdentity,
    build_viewer_url,
    classify_crosswalk_pair,
    filter_records_for_exact_model,
    is_quarantined_doc,
    normalize_doc_id,
    parse_equipment_identity,
    parse_positive_pdf_page,
    tokens_match_exact_boundary,
)

logger = logging.getLogger(__name__)

_UNSET: Any = object()
_ACTION_SEVERITY: dict[str, int] = {"ALLOW": 0, "WARN": 1, "BLOCK": 2}
_DECISION_SEVERITY: dict[str, int] = {"ALLOW": 0, "WARN": 1, "ESCALATE": 2, "BLOCK": 3}
_SEVERITY_ORDER: dict[str, int] = {"none": 0, "low": 1, "medium": 2, "high": 3, "critical": 4}
_SUPPORTED_RETRIEVAL_MODES: tuple[str, ...] = ("sequential_fallback", "parallel")

_SERIES_TO_RAG_DOC_HINTS: dict[str, tuple[str, ...]] = {
    "GS10": (
        "gs10usermanual",
        "AUTOMATIONDIRECT-GS10-FULL",
        "durapulse_gs10",
        "AUTOMATIONDIRECT_GS10_REV_C",
    ),
    "GS20": ("AUTOMATIONDIRECT_GS20",),
    "GS30": ("AUTOMATIONDIRECT_HVAC_DRIVES",),
    "GS2": ("AUTOMATIONDIRECT_GS2_DIRECT", "AUTOMATIONDIRECT_GS2"),
    "GS3": ("AUTOMATIONDIRECT_GS3",),
    "GS4": (
        "AUTOMATIONDIRECT_GS4",
        "AUTOMATIONDIRECT_GS4_CH2_WIRING",
        "AUTOMATIONDIRECT_GS4_CH6_FAULTS",
    ),
    "ATV320": ("SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING",),
    "G120C": ("SIEMENS_SINAMICS_G120C_LIST", "SIEMENS_G120C_OPERATING"),
    "G120": ("SIEMENS_SINAMICS_G120_CU240",),
    "G120 CU240E-2": ("SIEMENS_SINAMICS_G120_CU240",),
    "IMPULSE G+ Mini": ("MAGNETEK_IMPULSE_G_MINI",),
    "750-8202": ("WAGO_750_8202",),
    "MultiControl": ("INTERROLL_MULTICONTROL",),
    "PST(B)": (
        "ABB_SOFTSTARTER_HANDBOOK",
        "ABB-PST-SOFTSTARTER",
        "ABB_PST_SOFTSTARTER",
    ),
}

_RAG_DOC_META: dict[str, tuple[str, str]] = {
    "ABB_MOTOR_NAMEPLATE": ("ABB", "NEMA Motor Nameplate"),
    "ABB_MOTOR_STARTING_SOLUTIONS": ("ABB", "Motor Starting Solutions"),
    "ABB_SOFTSTARTER_HANDBOOK": ("ABB", "PST(B)"),
    "AUTOMATIONDIRECT_GS20": ("AutomationDirect", "GS20"),
    "AUTOMATIONDIRECT_HVAC_DRIVES": ("AutomationDirect", "GS30"),
    "DOE-MOTOR-SOURCEBOOK": ("DOE", "Motor Systems"),
    "DOE-PUMP-SOURCEBOOK": ("DOE", "Pump Systems"),
    "EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET": ("Emerson", "RX3i"),
    "EMERSON_VERSAMAX_MICRO_DATASHEET": ("Emerson", "VersaMax Micro"),
    "EMERSON_VERSAMAX_MODULAR_IO_DATASHEET": ("Emerson", "VersaMax"),
    "EMERSON_VIBRATION_BROCHURE": ("Emerson", "Vibration Analysis"),
    "INTERROLL_MULTICONTROL": ("Interroll", "MultiControl"),
    "MAGNETEK_IMPULSE_G_MINI": ("Magnetek", "IMPULSE G+ Mini"),
    "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING": ("Schneider Electric", "ATV320"),
    "SIEMENS_SIMATIC_HMI_COMFORT_PANELS": ("Siemens", "SIMATIC HMI Comfort"),
    "SIEMENS_SINAMICS_G120C_LIST": ("Siemens", "G120C"),
    "SIEMENS_SINAMICS_G120_CU240": ("Siemens", "G120 CU240E-2"),
    "SKF_BEARING_MOTOR_HANDBOOK": ("SKF", "Bearing Motor Handbook"),
    "SKF_SPECTRUM_ANALYSIS": ("SKF", "Spectrum Analysis"),
    "SMC_VQ1000_2000_DOUBLE_CHECK_BLOCK": ("SMC", "VQ1000/2000"),
    "SMC_VQ_VV_FPG_DOUBLE_CHECK_BLOCK": ("SMC", "VQ/VV FPG"),
    "WAGO_750_8202": ("WAGO", "750-8202"),
    "gs10usermanual": ("AutomationDirect", "GS10"),
}

ADVISORY = (
    "Confirm the exact equipment model and manual revision before acting. "
    "Follow your site lockout/tagout (LOTO) and zero-energy verification procedure."
)

EXTERNAL_ADVISORY = (
    "Structured technical facts extracted from public OEM documentation for "
    "interoperability; FactoryLM is not affiliated with or endorsed by the OEM. "
    "Confirm the exact equipment model and manual revision before acting, and "
    "follow your site lockout/tagout (LOTO) and zero-energy verification procedure."
)


def _is_external_projection() -> bool:
    """Return True when running under MIRA_MCP_PROFILE=external_readonly."""
    from mcp_profile import active_profile

    return active_profile() == "external_readonly"


_COMMON_WORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "at",
        "can",
        "code",
        "does",
        "drive",
        "fault",
        "for",
        "get",
        "how",
        "i",
        "in",
        "is",
        "it",
        "lookup",
        "mean",
        "meaning",
        "my",
        "of",
        "on",
        "parameter",
        "please",
        "show",
        "spec",
        "the",
        "to",
        "what",
        "with",
    }
)

_TOKEN_RE = re.compile(r"[A-Za-z0-9]+")

_GENERIC_MODEL_FILLERS: frozenset[str] = frozenset(
    {
        "drive",
        "vfd",
        "plc",
        "motor",
        "inverter",
        "controller",
        "panel",
        "pump",
        "bearing",
        "sensor",
        "relay",
        "unknown",
        "none",
        "n/a",
    }
)

_RE_EXPLICIT_MODEL_CODE = re.compile(
    r"[A-Za-z][A-Za-z0-9]{0,6}(?:[-_][A-Za-z0-9]{1,8})+"
    r"|[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*\d[A-Za-z0-9]*"
    r"|[A-Za-z0-9]*\d[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*"
    r"|\b[A-Za-z]{1,4}\s+\d{2,5}[A-Za-z]?\b"
)
# Explicit OEM code patterns used to prevent Pass 5 OR-fallback from fabricating hits
# when the caller asks for a specific nonexistent fault or parameter code.
_RE_DOTTED_PARAM_CODE = re.compile(r"^[A-Za-z]{1,2}\d{1,3}\.\d{1,3}$")
_RE_EXPLICIT_OEM_CODE = re.compile(
    r"\b("
    r"[A-Za-z]{1,2}\d{1,3}\.\d{1,3}"
    r"|[prPR]\d{4}(?:\.\d{1,2})?"
    r"|[FAfa]\d{3,5}"
    r"|(?:Uv|oPL|oL|oH|oPE|CPF|EF|UL|LL|UT|OT|Ce|cF)\d{1,3}"
    r")\b"
)
_RE_EXPLICIT_ERROR_NUM = re.compile(
    r"\b(?:error|fault|alarm)\s+(?:code\s+(\d{1,5})|(\d{2,5}))\b", re.I
)
_SHA_CACHE: dict[tuple[str, int, int], str] = {}

# Canonical manufacturer synonym groups so OEM aliases never cause false not_found misses.
_MANUFACTURER_ALIAS_GROUPS: tuple[tuple[str, ...], ...] = (
    ("allen-bradley", "allen bradley", "rockwell", "rockwell automation", "ab"),
    ("automationdirect", "automation direct", "durapulse", "adc"),
    ("schneider electric", "schneider", "telemecanique", "square d", "altivar"),
    ("siemens", "sinamics", "simatic"),
    ("magnetek", "columbus mckinnon", "cmco"),
    ("yaskawa",),
    ("omron",),
    ("abb", "baldor", "asea brown boveri"),
    ("emerson", "ge fanuc", "ge intelligent platforms", "pacsystems"),
    ("wago",),
    ("interroll",),
    ("danfoss", "vacon"),
    ("eaton", "cutler-hammer", "cutler hammer", "moeller"),
    ("smc",),
    ("skf",),
    ("demag", "konecranes"),
    ("fuji electric", "fuji", "frenic"),
    ("mitsubishi", "mitsubishi electric", "freqrol"),
    ("beckhoff", "ethercat"),
    ("cat pumps", "cat pump"),
    ("pilz",),
    ("banner engineering", "banner"),
    ("sick",),
    ("sew-eurodrive", "sew eurodrive", "sew"),
    ("pepperl+fuchs", "pepperl fuchs", "pepperl", "p+f"),
    ("us doe", "doe", "u.s. doe", "department of energy"),
    ("us navy", "neets"),
    ("us army",),
    ("us war department",),
    ("usda", "usda rea"),
    ("tony r. kuphaldt", "kuphaldt", "tony kuphaldt", "tony r kuphaldt"),
    ("factorylm",),
)

_SERIES_FILLER_TOKENS = frozenset(
    {
        "ac",
        "analog",
        "automation",
        "brand",
        "component",
        "control",
        "controller",
        "converter",
        "crane",
        "dc",
        "drive",
        "drives",
        "durapulse",
        "electric",
        "family",
        "full",
        "guide",
        "handbook",
        "industrial",
        "instructions",
        "interface",
        "inverter",
        "list",
        "machine",
        "machinery",
        "manual",
        "micro",
        "model",
        "motor",
        "operating",
        "panel",
        "plc",
        "programming",
        "reference",
        "series",
        "soft",
        "softstarter",
        "starter",
        "system",
        "unit",
        "user",
        "vfd",
    }
)

_MFG_NAME_TOKENS = frozenset(
    tok for grp in _MANUFACTURER_ALIAS_GROUPS for alias in grp for tok in _TOKEN_RE.findall(alias)
)
_PRODUCT_FAMILY_MFG_TOKENS = frozenset({"altivar", "sinamics", "simatic", "pacsystems"})
_RE_ALTIVAR_SERIES = re.compile(
    r"\baltivar(?:[\s_-]+(?:machine|process|lift|easy|solar|plus))?[\s_-]*(?:atv[\s_-]*)?(\d{2,4}[a-z0-9]*)\b",
    re.I,
)
_RE_ATV_SPACED = re.compile(r"\batv[\s_-]+(\d{2,4}[a-z0-9]*)\b", re.I)
_RE_ATV_CANONICAL = re.compile(r"^atv(\d{2,4}[a-z]?)$", re.I)


def _normalize_model_aliases(text: str) -> str:
    """Canonicalize commercial model spellings (e.g. 'Altivar 320' -> 'atv320', 'Altivar 340' -> 'atv340')."""
    norm = _RE_ALTIVAR_SERIES.sub(r"atv\1", text or "")
    norm = _RE_ATV_SPACED.sub(r"atv\1", norm)
    return norm


# Clean-room structured fact extractors (strictly non-copyrightable numeric/enum metadata, zero prose).
_RE_DEFAULT = re.compile(
    r"(?:factory\s+)?(?:default|factory\s+setting|preset)\s*[:=]?\s*"
    r"([A-Za-z0-9.\-+/%°]+(?:\s*(?:sec(?:onds?)?|s|ms|min|hz|khz|a|arms|v|vdc|vac|ma|%|in|°c|c|bar|psi|rpm))?)",
    re.I,
)
_RE_RANGE = re.compile(
    r"(?:setting\s+|allowable\s+)?range\s*[:=]?\s*"
    r"([0-9.\-+]+\s*(?:to|–|-|\.\.\.)\s*[0-9.\-+]+(?:\s*(?:sec(?:onds?)?|s|ms|hz|khz|a|arms|v|%|in|°c|c|bar|psi|rpm))?)",
    re.I,
)
_RE_WAIT = re.compile(
    r"(?:wait|delay|reset\s+in|after)\s+([0-9]+(?:[.\-–][0-9]+)?\s*(?:sec(?:onds?)?|s|min(?:utes?)?|ms))",
    re.I,
)
_RE_THRESHOLD = re.compile(
    r"(\d+(?:\.\d+)?\s*%\s*(?:of\s+)?(?:rated\s+current|tfr|hsp|in|nominal|per\s*°?c)?|"
    r"\d+(?:\.\d+)?\s*°?c\b|\d+(?:\.\d+)?\s*(?:vdc|vac|arms|khz|hz|ma|psig|bar)\b)",
    re.I,
)
_RE_PARAM_REFS = re.compile(r"\b([PpRrBbLlAaFf]\d{2,5}(?:\.\d{1,2})?|[A-Z]{2,4}\d?)\b")
_RE_SUBCODE = re.compile(r"\b(?:r0949|fault\s+value|arg(?:ument)?)\s*[:=]?\s*(\d{1,5})\b", re.I)


def _is_known_manufacturer(manufacturer: str) -> bool:
    """Return True if ``manufacturer`` matches any canonical OEM alias group."""
    norm = " ".join(_TOKEN_RE.findall((manufacturer or "").lower()))
    if not norm:
        return False
    for grp in _MANUFACTURER_ALIAS_GROUPS:
        norm_grp = [" ".join(_TOKEN_RE.findall(a.lower())) for a in grp]
        if norm in norm_grp or (
            len(norm) >= 3 and any(norm in g or g in norm for g in norm_grp if len(g) >= 3)
        ):
            return True
    return False


def _manufacturer_aliases(manufacturer: str) -> list[str]:
    norm = " ".join(_TOKEN_RE.findall((manufacturer or "").lower()))
    if not norm:
        return []
    for grp in _MANUFACTURER_ALIAS_GROUPS:
        norm_grp = [" ".join(_TOKEN_RE.findall(a.lower())) for a in grp]
        if norm in norm_grp or (
            len(norm) >= 3 and any(norm in g or g in norm for g in norm_grp if len(g) >= 3)
        ):
            return list(dict.fromkeys(norm_grp))
    return [norm]


def _explicit_mfg_matches_blob(explicit_mfg: str, blob: str) -> bool:
    """Case-insensitive boundary/substring match for unrecognized manufacturer strings."""
    raw = (explicit_mfg or "").strip()
    if not raw or not blob:
        return False
    if tokens_match_exact_boundary(blob, raw):
        return True
    return len(raw) >= 4 and raw.lower() in blob.lower()


def _meaningful_model_tokens(model_text: str, manufacturer: str = "") -> list[str]:
    mfg_toks = {t.lower() for t in _TOKEN_RE.findall(manufacturer or "")}
    out: list[str] = []
    for tok in _TOKEN_RE.findall((model_text or "").lower()):
        if len(tok) < 2 and not tok.isdigit():
            continue
        if tok in _GENERIC_MODEL_FILLERS or tok in _COMMON_WORDS or tok in mfg_toks:
            continue
        if tok not in out:
            out.append(tok)
    return out


def _explicit_model_matches_blob(explicit_model: str, blob: str, *, manufacturer: str = "") -> bool:
    """Strict match for caller-supplied model strings not in canonical series patterns.

    - Any distinct alphanumeric model code (e.g. ``FR-A800``, ``FC 360``, ``Bridge-X4``,
      ``P-08``, ``i550``, ``VF-AS3``, or commercial alias ``Altivar 312`` -> ``atv312``)
      MUST match on exact token boundaries.
    - Multi-word descriptive model names (e.g. ``Spectrum Analysis``,
      ``VersaMax Micro 14/23/28/20/40/64``) match when all (<=2) or at least 2 (>=3)
      meaningful tokens match the document metadata.
    """
    raw = _normalize_model_aliases((explicit_model or "").strip())
    norm_blob = _normalize_model_aliases(blob or "")
    if not raw or not norm_blob:
        return False
    code_tokens = _RE_EXPLICIT_MODEL_CODE.findall(raw)
    if code_tokens:
        return all(tokens_match_exact_boundary(norm_blob, c) for c in code_tokens)

    # Check standalone numeric tokens not part of a slash-separated variant list
    stripped_slashes = re.sub(r"\b\d+(?:/\d+)+\b", " ", raw)
    standalone_nums = re.findall(r"\b\d{2,5}\b", stripped_slashes)
    if standalone_nums and not all(
        tokens_match_exact_boundary(norm_blob, n) for n in standalone_nums
    ):
        return False

    meaningful = _meaningful_model_tokens(raw, manufacturer=manufacturer)
    if not meaningful:
        return tokens_match_exact_boundary(norm_blob, raw)
    hits = sum(1 for t in meaningful if tokens_match_exact_boundary(norm_blob, t))
    if len(meaningful) >= 3:
        return hits >= 2
    return hits == len(meaningful)


# ---------------------------------------------------------------------------
# Two-Tier Equipment Scope Policy Helpers (Tier 1 Hard Fail-Closed + Tier 2
# Manufacturer/Family PDF Verification Fallback for Non-VFD Catalog SKUs)
# ---------------------------------------------------------------------------
_RE_DISTINCT_SERIES_GENERIC = re.compile(
    r"(?<![A-Za-z0-9])("
    r"FR-[A-Z]\d{2,3}"
    r"|FX\d[A-Z]{0,2}"
    r"|VF-[A-Z]{1,3}\d{1,3}"
    r"|i(?:510|550|950)"
    r"|S120|S210|V20|V90|S7-\d{3,4}"
    r"|GS\d{1,3}X?"
    r"|ATV\d{2,4}[A-Z]?"
    r"|Altivar[\s_-]+\d{2,4}[A-Z]?"
    r"|AC[SHQ]\d{3}"
    r"|PowerFlex[\s_-]*\d{1,3}[A-Z]?"
    r"|ControlLogix|MicroLogix[\s_-]*\d{3,4}|Micro8\d{2}|SLC[\s_-]*500|1756"
    r"|GA\d{3}|[AVJUL]1000"
    r"|SVX\d{4}"
    r"|FRENIC(?:[\s_-]+[A-Za-z0-9]+)?"
    r"|3G3[A-Z]{2}\d?|CP1[ELH]|CJ[12][MH]?"
    r"|PFC\d{3}"
    r"|MOVITRAC(?:[\s_-]+[A-Za-z0-9-]+)?|MOVIDRIVE(?:[\s_-]+[A-Za-z0-9-]+)?"
    r"|CM\d{4}"
    r")(?![A-Za-z0-9])",
    re.I,
)
_RE_DANFOSS_SERIES = re.compile(
    r"(?<![A-Za-z0-9])(FC[\s_-]*\d{2,3}[A-Z]?|VLT[\s_-]*\d{3,4})(?![A-Za-z0-9])",
    re.I,
)
_RE_SIEMENS_G_SERIES = re.compile(
    r"(?<![A-Za-z0-9])(G\d{3,4}[A-Z]?)(?![A-Za-z0-9])",
    re.I,
)
_RE_SCHNEIDER_MODICON_SERIES = re.compile(
    r"(?<![A-Za-z0-9])(M[1235]\d{2})(?![A-Za-z0-9])",
    re.I,
)
_RE_EATON_POWERXL_SERIES = re.compile(
    r"(?<![A-Za-z0-9])(D[GMAHCE]1)(?![A-Za-z0-9])",
    re.I,
)
_RE_ISO_BEARING_DESIGNATION = re.compile(
    r"(?<![A-Za-z0-9])(?:6[0234]\d{2}|7[23]\d{2}|22\d{2}|23\d{2}|(?:NU|NJ|NUP|N)\s*[23]\d{2})(?![A-Za-z0-9])",
    re.I,
)
_RE_SCOPE_RANGE = re.compile(
    r"(?<![A-Za-z0-9])([A-Za-z0-9-]*?)(\d+)([A-Za-z]?)\s*(?:\.\.|…)\s*([A-Za-z0-9-]*?)(\d+)([A-Za-z]?)(?![A-Za-z0-9])"
)
_RE_SCOPE_WILDCARD = re.compile(r"(?<![A-Za-z0-9])([A-Za-z0-9-]{2,}?)x(?![A-Za-z0-9])")
_RE_SLASH_SHORTHAND_SCOPE = re.compile(
    r"\b(\d{2,4})/(\d{2,4})-([A-Z]{1,4}\d)(?:\s*,\s*-([A-Z]{1,4}\d))+",
    re.I,
)
_SCOPE_PREFIX_STOPWORDS: frozenset[str] = frozenset(
    {
        "and",
        "for",
        "the",
        "with",
        "all",
        "series",
        "drive",
        "drives",
        "motor",
        "motors",
        "pump",
        "pumps",
        "frame",
        "soft",
        "starter",
        "starters",
        "softstarter",
        "softstarters",
        "relay",
        "relays",
        "sensor",
        "sensors",
        "controller",
        "controllers",
        "module",
        "modules",
        "manual",
        "guide",
        "handbook",
        "bulletin",
        "class",
        "low",
        "high",
        "voltage",
        "nema",
        "iec",
        "double",
        "check",
        "block",
        "bearing",
        "bearings",
        "electric",
        "analog",
        "digital",
        "serial",
        "interface",
        "safety",
        "plunger",
        "micro",
        "modular",
        "control",
        "system",
        "list",
        "operating",
        "instructions",
        "general",
        "purpose",
        "machinery",
        "miniature",
        "photoelectric",
        "multipulse",
        "decentralized",
        "performance",
        "logic",
        "comfort",
        "panels",
        "rack",
        "based",
        "solid",
        "state",
        "overload",
        "selection",
        "solutions",
        "starting",
        "dol",
        "vfd",
        "plc",
        "hmi",
        "dgbb",
        "crb",
        "cpu",
    }
)


def _extract_distinct_series_tokens(model_text: str, *, manufacturer: str = "") -> list[str]:
    """Extract known-distinct VFD/PLC/controller series tokens subject to Tier 1 hard fail-closed."""
    raw = (model_text or "").strip()
    if not raw:
        return []
    mfg_low = " ".join(_TOKEN_RE.findall((manufacturer or "").lower()))
    mfg_aliases = set(_manufacturer_aliases(manufacturer)) if manufacturer else set()
    raw_low = raw.lower()
    out: list[str] = []
    seen: set[str] = set()

    def _add(tok: str) -> None:
        norm = " ".join(tok.strip().split())
        if not norm:
            return
        m_alt = re.match(r"^altivar[\s_-]+(\d{2,4}[a-z]?)$", norm, re.I)
        if m_alt:
            norm = f"ATV{m_alt.group(1).upper()}"
        m_fc = re.match(r"^fc[\s_-]*(\d{2,3}[a-z]?)$", norm, re.I)
        if m_fc:
            norm = f"FC {m_fc.group(1).upper()}"
        key = norm.lower()
        if key not in seen:
            seen.add(key)
            out.append(norm)

    for m in _RE_DISTINCT_SERIES_GENERIC.finditer(raw):
        _add(m.group(1))
    if not mfg_low or "danfoss" in mfg_aliases or "vlt" in raw_low:
        for m in _RE_DANFOSS_SERIES.finditer(raw):
            _add(m.group(1))
    if not mfg_low or "siemens" in mfg_aliases or "sinamics" in raw_low:
        for m in _RE_SIEMENS_G_SERIES.finditer(raw):
            _add(m.group(1))
    if not mfg_low or "schneider" in mfg_aliases or "modicon" in raw_low:
        for m in _RE_SCHNEIDER_MODICON_SERIES.finditer(raw):
            _add(m.group(1))
    if not mfg_low or "eaton" in mfg_aliases or "powerxl" in raw_low:
        for m in _RE_EATON_POWERXL_SERIES.finditer(raw):
            _add(m.group(1))
    return out


def _distinct_series_matches_doc_blob(ds: str, blob: str) -> bool:
    """Return True iff distinct series token ``ds`` matches ``blob`` without neighbor bleed."""
    norm_ds = _normalize_model_aliases(ds)
    norm_blob = _normalize_model_aliases(blob)
    if not tokens_match_exact_boundary(norm_blob, norm_ds):
        return False
    ds_up = norm_ds.upper().replace("-", " ").strip()
    if ds_up == "G120" and tokens_match_exact_boundary(norm_blob, "G120C"):
        return False
    if ds_up == "GS2" and tokens_match_exact_boundary(norm_blob, "GS20"):
        return False
    if ds_up == "GS1" and tokens_match_exact_boundary(norm_blob, "GS10"):
        return False
    if ds_up == "GS3" and tokens_match_exact_boundary(norm_blob, "GS30"):
        return False
    if ds_up == "POWERFLEX 4" and (
        tokens_match_exact_boundary(norm_blob, "PowerFlex 40")
        or tokens_match_exact_boundary(norm_blob, "PowerFlex 4M")
    ):
        return False
    return True


def _extract_sku_probe_tokens(model_text: str, *, manufacturer: str = "") -> list[str]:
    """Extract catalog SKU / part-number tokens for Tier 2 same-manufacturer PDF verification."""
    raw = (model_text or "").strip()
    if not raw:
        return []
    probes: list[str] = []
    seen: set[str] = set()

    def _add(tok: str) -> None:
        cleaned = tok.strip(" ,;:()[]\"'")
        if not cleaned or len(cleaned) < 3:
            return
        low = cleaned.lower()
        if low in _GENERIC_MODEL_FILLERS or low in _COMMON_WORDS:
            return
        if low not in seen:
            seen.add(low)
            probes.append(cleaned)

    slash_masked = raw
    for m in re.finditer(
        r"(?<![A-Za-z0-9])([A-Za-z0-9]{2,8}-[A-Za-z0-9]{2,8}/[A-Za-z0-9-]{2,10})(?![A-Za-z0-9])",
        raw,
    ):
        full_tok = m.group(1)
        base_tok = full_tok.split("/", 1)[0]
        _add(full_tok)
        _add(base_tok)
        m_bear = re.match(r"^(\d{4})-[A-Za-z0-9]{1,6}$", base_tok)
        if m_bear:
            _add(m_bear.group(1))
        slash_masked = slash_masked.replace(full_tok, " ")

    for m in re.finditer(
        r"(?<![A-Za-z0-9])("
        r"[A-Za-z0-9]{1,8}(?:-[A-Za-z0-9]{1,8}){1,3}"
        r"|[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*\d[A-Za-z0-9]*"
        r"|[A-Za-z0-9]*\d[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*"
        r")(?![A-Za-z0-9])",
        slash_masked,
    ):
        cand = m.group(1)
        if re.fullmatch(r"\d{1,2}-\d{1,2}", cand):
            continue
        _add(cand)

    stripped_ranges = re.sub(r"\b\d+\s*(?:[-–—]|\.\.)\s*\d+\b", " ", slash_masked)
    for m in re.finditer(r"(?<![A-Za-z0-9-])(\d{3,6})(?![A-Za-z0-9-])", stripped_ranges):
        _add(m.group(1))

    if not probes:
        cleaned_desc = re.sub(r"\b\d+\s*(?:[-–—/]|\.\.)\s*\d+(?:/\d+)*\b", " ", raw)
        for t in _meaningful_model_tokens(cleaned_desc, manufacturer=manufacturer):
            if not t.isdigit():
                _add(t)

    return probes


def _expand_scope_prefixes(scope_text: str) -> list[str]:
    """Extract explicit catalog family prefixes from a doc's ``model_scope``/``series``."""
    src = (scope_text or "").strip()
    if not src:
        return []
    prefixes: list[str] = []
    seen: set[str] = set()

    def _add(p: str) -> None:
        cleaned = p.strip(" ,;:()[]\"'.").rstrip(".")
        if len(cleaned) < 3:
            return
        low = cleaned.lower()
        if low in _SCOPE_PREFIX_STOPWORDS or low in _GENERIC_MODEL_FILLERS:
            return
        if cleaned.isdigit() and len(cleaned) < 4:
            return
        if low not in seen:
            seen.add(low)
            prefixes.append(cleaned)

    for m in _RE_SLASH_SHORTHAND_SCOPE.finditer(src):
        bases = [m.group(1), m.group(2)]
        suffixes = re.findall(r"-([A-Za-z]{1,4}\d[A-Za-z0-9]*)", m.group(0))
        for b in bases:
            for suf in suffixes:
                _add(f"{b}-{suf}")

    for part in re.split(r"[\s/,;()]+", src):
        tok = part.strip(".,;:-")
        if not tok or ".." in tok or tok.endswith("x"):
            continue
        has_digit = any(ch.isdigit() for ch in tok)
        is_upper_code = tok.isupper() and len(tok) >= 3 and tok.isalpha()
        if has_digit or is_upper_code:
            _add(tok)
    return prefixes


def _sku_matches_family_prefix(sku: str, prefix: str) -> bool:
    """Return True iff ``sku`` extends catalog family ``prefix`` safely without numeric bleed."""
    s_up = sku.upper()
    p_up = prefix.upper()
    if not s_up or not p_up or len(s_up) <= len(p_up):
        return False
    if not s_up.startswith(p_up):
        return False
    rest = s_up[len(p_up) :]
    if rest[0] in {"-", "/"}:
        return True
    if p_up[-1].isalpha() and rest[0].isdigit():
        return True
    if p_up[-1].isdigit() and len(p_up) >= 4 and rest[0].isalpha():
        return True
    return False


def _match_model_scope_family_or_range(
    sku_probes: Sequence[str],
    raw_model: str,
    did: str,
    meta: Mapping[str, Any],
) -> bool:
    """Tier 2b/2c: Verify whether a same-manufacturer doc's family/range/handbook covers the SKU."""
    known_mfg, known_ser = _RAG_DOC_META.get(did, ("", ""))
    eq_family = str(meta.get("equipment_family") or "").strip().lower()
    series_text = str(meta.get("series") or known_ser or "").strip()
    scope_text = str(meta.get("model_scope") or "").strip()
    meta_blob = (
        f"{did} {did.replace('_', ' ').replace('-', ' ')} {series_text} {scope_text} {known_mfg}"
    )
    scope_and_series = f"{series_text} {scope_text}".strip()

    for rm in _RE_SCOPE_RANGE.finditer(scope_and_series):
        p1, n1_s, s1, p2, n2_s, _s2 = rm.groups()
        lo, hi = int(n1_s), int(n2_s)
        if lo > hi:
            continue
        pref_candidates = {p1.upper()}
        if p2:
            pref_candidates.add(p2.upper())
        suf_up = s1.upper()
        for probe in sku_probes:
            base = probe.upper().split("/", 1)[0]
            for seg in (base, base.split("-", 1)[0]):
                for pref in pref_candidates:
                    if pref and not seg.startswith(pref):
                        continue
                    rem = seg[len(pref) :]
                    if suf_up and rem.endswith(suf_up):
                        rem = rem[: -len(suf_up)]
                    elif suf_up and not rem.endswith(suf_up):
                        continue
                    if rem.isdigit() and lo <= int(rem) <= hi:
                        return True

    for wm in _RE_SCOPE_WILDCARD.finditer(scope_and_series):
        w_pref = wm.group(1)
        w_re = re.compile(rf"^{re.escape(w_pref)}\d(?:[-/].*)?$", re.I)
        if any(w_re.match(p) for p in sku_probes):
            return True

    is_vfd_doc = eq_family == "vfd"
    if not is_vfd_doc:
        prefixes = _expand_scope_prefixes(scope_and_series)
        for probe in sku_probes:
            for pref in prefixes:
                if _sku_matches_family_prefix(probe, pref):
                    return True

    is_bearing_handbook = eq_family == "bearing" or (
        "bearing" in meta_blob.lower() and "handbook" in meta_blob.lower()
    )
    if is_bearing_handbook and _RE_ISO_BEARING_DESIGNATION.search(raw_model or ""):
        return True

    if not is_vfd_doc and re.search(r"\b\d{1,3}\s*[-–—]\s*\d{1,3}\b", raw_model or ""):
        stripped = re.sub(r"\b\d{1,3}\s*[-–—]\s*\d{1,3}\b", " ", raw_model)
        alpha_toks = [
            t for t in _meaningful_model_tokens(stripped) if not t.isdigit() and len(t) >= 3
        ]
        if len(alpha_toks) >= 2 and all(
            tokens_match_exact_boundary(meta_blob, t) for t in alpha_toks
        ):
            return True

    return False


def _series_match_tokens(model_text: str) -> list[str]:
    """Extract distinctive model/series tokens, expanding hyphenated/suffixed/range variants."""
    raw = _normalize_model_aliases((model_text or "").lower())
    # Strip parenthetical/range bounds (e.g. 'PST(B)30...1050' -> 'pst', 'ACS580-01/04' -> 'acs580')
    raw = re.sub(r"\([^)]{1,4}\)\s*\d+\s*(?:\.\.\.|-|–|to)\s*\d+", " ", raw)
    raw = re.sub(r"\b(\d{1,4})\s*(?:\.\.\.|–)\s*(\d{2,5})\b", " ", raw)
    # Strip short slash variant suffixes after a product family name (e.g. 'MultiControl AI/BI' -> 'multicontrol')
    raw = re.sub(r"\b([a-z][a-z0-9]{3,})\s+[a-z0-9]{1,2}/[a-z0-9]{1,2}\b", r"\1", raw)
    raw_tokens = _TOKEN_RE.findall(raw)
    out: list[str] = []
    for tok in raw_tokens:
        if tok in _SERIES_FILLER_TOKENS or tok in _MFG_NAME_TOKENS:
            continue
        # Normalize family/variant suffixes: CU240E-2 -> cu240, PST300/PSTB -> pst,
        # GS20X -> gs20, ATV320U07M2C -> atv320
        m_cu = re.match(r"^(cu\d{3})[a-z]?$", tok)
        m_gs = re.match(r"^(gs\d{2})x$", tok)
        m_atv = re.match(r"^(atv\d{3})[a-z0-9]{2,}$", tok)
        if m_cu:
            tok = m_cu.group(1)
        elif m_gs:
            tok = m_gs.group(1)
        elif m_atv:
            tok = m_atv.group(1)
        elif re.match(r"^pstb?\d{2,4}$", tok) or tok == "pstb":
            tok = "pst"
        elif tok in {"2", "1"} and out and out[-1].startswith("cu"):
            continue
        if len(tok) == 1 and not tok.isdigit():
            continue
        if tok not in out:
            out.append(tok)
    if out and all(t.isdigit() for t in out):
        # Preserve product-family tokens when remaining tokens are purely numeric so we
        # never reduce a family+number model name to an unanchored bare number.
        family_toks = [t for t in raw_tokens if t in _PRODUCT_FAMILY_MFG_TOKENS and t not in out]
        if family_toks:
            out = family_toks + out
    if not out:
        # Fall back to non-filler tokens (e.g. if user passed "Altivar" or "SINAMICS")
        out = [t for t in raw_tokens if t not in _SERIES_FILLER_TOKENS]
    return out[:6]


def _build_series_sql_clause(col_expr: str, model_text: str) -> tuple[str, list[str]]:
    """Return a normalized whole-token AND SQL predicate preventing GS2->GS20 / GS1->GS10 bleed."""
    stripped = (model_text or "").strip()
    if not stripped:
        return "1 = 1", []
    tokens = _series_match_tokens(stripped)
    if not tokens:
        # Non-empty input containing only wildcards/punctuation (e.g. '%') must fail closed.
        esc = f"%{_escape_like(stripped.lower())}%"
        return f"lower({col_expr}) LIKE ? ESCAPE '\\'", [esc]
    # Normalize punctuation (-, _, +, /, (, ), ,, .) to spaces inside SQLite so
    # 'Altivar-ATV320' matches ' atv320 ' while ' gs2 ' NEVER matches ' gs20 '!
    norm_col = (
        f"(' ' || replace(replace(replace(replace(replace(replace(replace(replace("
        f"lower({col_expr}), '-', ' '), '_', ' '), '+', ' '), '/', ' '), '(', ' '), ')', ' '), ',', ' '), '.', ' ') || ' ')"
    )
    preds: list[str] = []
    params: list[str] = []
    for tok in tokens:
        m_atv = _RE_ATV_CANONICAL.match(tok)
        if m_atv:
            num = _escape_like(m_atv.group(1))
            atv_tok = _escape_like(tok)
            alt_tok = _escape_like(f"altivar{m_atv.group(1)}")
            preds.append(
                f"({norm_col} LIKE ? ESCAPE '\\' OR {norm_col} LIKE ? ESCAPE '\\' "
                f"OR ({norm_col} LIKE '% altivar %' ESCAPE '\\' AND {norm_col} LIKE ? ESCAPE '\\'))"
            )
            params.extend([f"% {atv_tok} %", f"% {alt_tok} %", f"% {num} %"])
        else:
            escaped = _escape_like(tok)
            preds.append(f"{norm_col} LIKE ? ESCAPE '\\'")
            params.append(f"% {escaped} %")
    return "(" + " AND ".join(preds) + ")", params


def _build_mfg_sql_clause(manufacturer: str) -> tuple[str, list[str]]:
    stripped = (manufacturer or "").strip()
    if not stripped:
        return "1 = 1", []
    aliases = _manufacturer_aliases(stripped)
    if not aliases:
        esc = f"%{_escape_like(stripped.lower())}%"
        return (
            "(lower(i.manufacturer) LIKE ? ESCAPE '\\' OR lower(i.series) LIKE ? ESCAPE '\\')",
            [esc, esc],
        )
    norm_mfg = "replace(replace(lower(i.manufacturer), '-', ' '), '_', ' ')"
    norm_ser = "replace(replace(lower(i.series), '-', ' '), '_', ' ')"
    norm_doc = "replace(replace(lower(i.doc_id), '-', ' '), '_', ' ')"
    preds: list[str] = []
    params: list[str] = []
    for alias in aliases:
        esc = f"%{_escape_like(alias)}%"
        preds.append(
            f"({norm_mfg} LIKE ? ESCAPE '\\' OR {norm_ser} LIKE ? ESCAPE '\\' OR {norm_doc} LIKE ? ESCAPE '\\')"
        )
        params.extend([esc, esc, esc])
    return "(" + " OR ".join(preds) + ")", params


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return {str(r["name"]) for r in rows}


_FORBIDDEN_PROSE_FACT_KEYS = frozenset({"body", "excerpt", "verbatim_excerpt", "raw_text", "prose"})
_RE_HOST_PATH = re.compile(r"(?:/Users/|/private/tmp/|/tmp/|/content/drive/)")
_OR_FALLBACK_NOISE_WORDS = frozenset(
    {
        "about",
        "above",
        "after",
        "alarm",
        "alarms",
        "all",
        "are",
        "before",
        "behavior",
        "below",
        "between",
        "description",
        "details",
        "error",
        "errors",
        "explain",
        "find",
        "from",
        "give",
        "have",
        "info",
        "information",
        "issue",
        "issues",
        "list",
        "manual",
        "meanings",
        "normal",
        "problem",
        "problems",
        "procedure",
        "question",
        "tell",
        "that",
        "this",
        "troubleshoot",
        "troubleshooting",
        "warning",
        "warnings",
        "when",
        "where",
        "which",
        "why",
    }
)


def _sanitize_structured_facts(raw: Any) -> dict[str, Any]:
    """Strip any forbidden prose keys and enforce clean-room size caps on structured_facts."""
    parsed = raw
    if isinstance(raw, str):
        if not raw.strip():
            return {}
        try:
            parsed = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            return {}
    if not isinstance(parsed, dict):
        return {}
    clean: dict[str, Any] = {}
    for k, v in parsed.items():
        ks = str(k).strip()
        if not ks or ks.lower() in _FORBIDDEN_PROSE_FACT_KEYS or v in (None, "", [], {}):
            continue
        if isinstance(v, dict):
            sub = {
                str(sk).strip()[:32]: str(sv).strip()[:120]
                for sk, sv in list(v.items())[:16]
                if str(sk).strip()
                and str(sk).strip().lower() not in _FORBIDDEN_PROSE_FACT_KEYS
                and str(sv).strip()
                and not _RE_HOST_PATH.search(str(sv))
            }
            if sub:
                clean[ks] = sub
        elif isinstance(v, list):
            items = [
                str(x).strip()[:80]
                for x in v[:12]
                if str(x).strip() and not _RE_HOST_PATH.search(str(x))
            ]
            if items:
                clean[ks] = items
        elif isinstance(v, (int, float, bool)):
            clean[ks] = v
        elif isinstance(v, str):
            s = v.strip()
            if s and not _RE_HOST_PATH.search(s):
                clean[ks] = s[:120]
    return clean


def extract_clean_room_facts(
    *,
    kind: str,
    code: str,
    title: str,
    body: str,
    existing_json: str | None = None,
) -> dict[str, Any]:
    """Return strictly non-copyrightable structured numeric/code facts (zero verbatim prose)."""
    if existing_json:
        sanitized = _sanitize_structured_facts(existing_json)
        if sanitized:
            return sanitized

    src = f"{title or ''} ; {body or ''}"
    facts: dict[str, Any] = {}
    if kind:
        facts["item_kind"] = kind
    if code:
        facts["code"] = code

    m_def = _RE_DEFAULT.search(src)
    if m_def:
        facts["default_value"] = m_def.group(1).strip()
    m_rng = _RE_RANGE.search(src)
    if m_rng:
        facts["setting_range"] = m_rng.group(1).strip()
    m_wait = _RE_WAIT.search(src)
    if m_wait:
        facts["wait_or_delay"] = m_wait.group(1).strip()

    low = src.lower()
    if "manual reset" in low and ("auto" in low and "clear" in low or "auto-reset" in low):
        facts["reset_mode"] = "configurable_manual_or_auto"
    elif "manual reset" in low:
        facts["reset_mode"] = "manual"
    elif "auto-clear" in low or "auto clear" in low or "automatically cleared" in low:
        facts["reset_mode"] = "auto_clear"

    thresholds = []
    for tm in _RE_THRESHOLD.finditer(src):
        val = " ".join(tm.group(1).split())
        if val and val not in thresholds:
            thresholds.append(val)
        if len(thresholds) >= 6:
            break
    if thresholds:
        facts["numeric_values"] = thresholds

    subcodes = list(dict.fromkeys(m.group(1) for m in _RE_SUBCODE.finditer(src)))[:5]
    if subcodes:
        facts["subcodes"] = subcodes

    rel_codes = []
    code_up = (code or "").upper()
    for pm in _RE_PARAM_REFS.finditer(src):
        tok = pm.group(1)
        if tok.upper() == code_up or len(tok) < 2:
            continue
        if re.match(r"^[PpRrBbLlAaFf]\d{2,5}(?:\.\d{1,2})?$", tok) or re.match(
            r"^[A-Z]{2,4}\d?$", tok
        ):
            if tok not in rel_codes and tok not in {
                "THE",
                "AND",
                "FOR",
                "MAX",
                "MIN",
                "NOT",
                "OFF",
                "VAC",
                "VDC",
            }:
                rel_codes.append(tok)
        if len(rel_codes) >= 8:
            break
    if rel_codes:
        facts["related_codes"] = rel_codes

    return facts


def _ensure_safety_guard_module():
    """Import shared ``mira_safety_guard`` module from installed package or monorepo path."""
    try:
        import mira_safety_guard

        return mira_safety_guard
    except ImportError:
        repo_pkg = (
            Path(__file__).resolve().parent.parent / "packages" / "mira-safety-guard" / "python"
        )
        if repo_pkg.is_dir() and str(repo_pkg) not in sys.path:
            sys.path.insert(0, str(repo_pkg))
        import mira_safety_guard

        return mira_safety_guard


def _load_safety_evaluator():
    """Import shared ``mira_safety_guard.evaluate`` from installed package or monorepo path."""
    return _ensure_safety_guard_module().evaluate


def screen_safety(text: str) -> dict[str, Any]:
    """Run deterministic OSHA 1910.147 / NFPA 70E / 10-class safety screening (v1 schema)."""
    evaluate = _load_safety_evaluator()
    return dict(evaluate(text))


def screen_safety_v2(text: str) -> dict[str, Any]:
    """Run full SafetyGuard v2 10-class OSHA/NFPA evaluation returning ``SafetyVerdict``."""
    mod = _ensure_safety_guard_module()
    return dict(mod.evaluate_v2(text))


def verify_answer_safety(
    question: str,
    answer: str,
    messages: Sequence[Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run SafetyGuard v2 Layer 3 post-generation output safety verification."""
    mod = _ensure_safety_guard_module()
    return dict(mod.verify_output(question, answer, messages))


def screen_safety_terms(terms: Sequence[str]) -> dict[str, Any]:
    """Evaluate SafetyGuard on every individual field AND joined string (v1 verdict schema)."""
    verdict_v1, _verdict_v2 = screen_safety_terms_v2(terms)
    return verdict_v1


def screen_safety_terms_v2(terms: Sequence[str]) -> tuple[dict[str, Any], dict[str, Any]]:
    """Evaluate both v1 ``evaluate`` and v2 ``evaluate_v2`` across individual fields and joined text.

    Returns ``(v1_verdict, v2_verdict)`` where ``v1_verdict`` preserves the exact 5-key v1 schema
    and upgrades ``action`` to ``"BLOCK"`` whenever v2 returns ``BLOCK`` or ``ESCALATE``.
    """
    non_empty = [t.strip() for t in terms if isinstance(t, str) and t.strip()]
    if not non_empty:
        return screen_safety(""), screen_safety_v2("")

    eval_inputs: list[str] = list(non_empty)
    if len(non_empty) > 1:
        joined_space = " ".join(non_empty)
        joined_clause = ". ".join(non_empty)
        eval_inputs.append(joined_space)
        if joined_clause != joined_space:
            eval_inputs.append(joined_clause)

    v1_verdicts = [screen_safety(inp) for inp in eval_inputs]
    v2_verdicts = [screen_safety_v2(inp) for inp in eval_inputs]

    # Pick strongest v1 verdict
    strongest_v1 = v1_verdicts[0]
    for v in v1_verdicts[1:]:
        if _ACTION_SEVERITY.get(str(v.get("action")), 0) > _ACTION_SEVERITY.get(
            str(strongest_v1.get("action")), 0
        ):
            strongest_v1 = v

    # Pick strongest v2 verdict
    strongest_v2 = v2_verdicts[0]
    for v in v2_verdicts[1:]:
        if _DECISION_SEVERITY.get(str(v.get("decision")), 0) > _DECISION_SEVERITY.get(
            str(strongest_v2.get("decision")), 0
        ):
            strongest_v2 = v

    # Merge v2 metadata across matching-decision candidates + social engineering flags across all
    merged_v2 = dict(strongest_v2)
    same_v2 = [v for v in v2_verdicts if v.get("decision") == strongest_v2.get("decision")]
    merged_v2["matched_rules"] = list(
        dict.fromkeys(str(r) for v in same_v2 for r in (v.get("matched_rules") or []))
    )
    merged_v2["hazard_classes"] = list(
        dict.fromkeys(str(h) for v in same_v2 for h in (v.get("hazard_classes") or []))
    )
    merged_v2["standard_refs"] = list(
        dict.fromkeys(str(s) for v in same_v2 for s in (v.get("standard_refs") or []))
    )
    merged_v2["safe_guidance"] = list(
        dict.fromkeys(str(g) for v in same_v2 for g in (v.get("safe_guidance") or []))
    )
    merged_v2["matched_layers"] = list(
        dict.fromkeys(str(layer) for v in same_v2 for layer in (v.get("matched_layers") or []))
    )
    merged_v2["social_engineering_flags"] = list(
        dict.fromkeys(
            str(flag) for v in v2_verdicts for flag in (v.get("social_engineering_flags") or [])
        )
    )
    best_sev = str(strongest_v2.get("severity") or "none")
    for v in same_v2:
        cand_sev = str(v.get("severity") or "none")
        if _SEVERITY_ORDER.get(cand_sev, 0) > _SEVERITY_ORDER.get(best_sev, 0):
            best_sev = cand_sev
    merged_v2["severity"] = best_sev
    if merged_v2.get("required_escalation") is None:
        for v in same_v2:
            if v.get("required_escalation"):
                merged_v2["required_escalation"] = v["required_escalation"]
                break

    # Merge v1 verdict preserving exact 5-key shape for backwards compatibility
    if strongest_v1.get("action") == "ALLOW" and merged_v2.get("decision") in ("BLOCK", "ESCALATE"):
        v1_out: dict[str, Any] = {
            "action": "BLOCK",
            "hazard_class": (
                merged_v2["hazard_classes"][0] if merged_v2["hazard_classes"] else None
            ),
            "standard_ref": (merged_v2["standard_refs"][0] if merged_v2["standard_refs"] else None),
            "message": str(merged_v2.get("message") or ""),
            "matched_rules": list(merged_v2["matched_rules"]),
        }
        return v1_out, merged_v2

    if strongest_v1.get("action") == "WARN" and merged_v2.get("decision") in ("BLOCK", "ESCALATE"):
        v1_out = {
            "action": "BLOCK",
            "hazard_class": strongest_v1.get("hazard_class")
            or (merged_v2["hazard_classes"][0] if merged_v2["hazard_classes"] else None),
            "standard_ref": strongest_v1.get("standard_ref")
            or (merged_v2["standard_refs"][0] if merged_v2["standard_refs"] else None),
            "message": str(merged_v2.get("message") or strongest_v1.get("message") or ""),
            "matched_rules": list(
                dict.fromkeys(
                    [*merged_v2["matched_rules"], *(strongest_v1.get("matched_rules") or [])]
                )
            ),
        }
        return v1_out, merged_v2

    if strongest_v1.get("action") == "ALLOW":
        return dict(strongest_v1), merged_v2

    same_v1 = [v for v in v1_verdicts if v.get("action") == strongest_v1.get("action")]
    matched_v1_rules = list(
        dict.fromkeys(str(r) for v in same_v1 for r in (v.get("matched_rules") or []))
    )
    merged_v1 = dict(strongest_v1)
    merged_v1["matched_rules"] = matched_v1_rules
    if strongest_v1.get("action") == "WARN":
        msgs = list(dict.fromkeys(str(v.get("message") or "") for v in same_v1 if v.get("message")))
        if msgs:
            merged_v1["message"] = " ".join(msgs)
    return merged_v1, merged_v2


def resolve_rag_db_path(rag_db_path: str | Path | None | Any = _UNSET) -> Path | None:
    """Return the configured read-only full-PDF RAG SQLite path if set and present, else None."""
    if rag_db_path is None:
        return None
    raw = (
        os.environ.get("MIRA_RAG_DB", "").strip()
        if rag_db_path is _UNSET
        else str(rag_db_path).strip()
    )
    if not raw:
        return None
    p = Path(raw)
    return p if p.is_file() else None


def _resolve_optional_kg_db_path(kg_db_path: str | Path | None | Any = _UNSET) -> Path | None:
    """Return the configured read-only deterministic KG SQLite path if set and present, else None."""
    if kg_db_path is None:
        return None
    raw = (
        os.environ.get("MIRA_KG_DB", "").strip()
        if kg_db_path is _UNSET
        else str(kg_db_path).strip()
    )
    if not raw:
        return None
    p = Path(raw)
    return p if p.is_file() else None


def resolve_pack_db_path(db_path: str | Path | None = None) -> Path | None:
    """Return the configured read-only OEM pack SQLite path if it exists."""
    raw = str(db_path) if db_path is not None else os.environ.get("MIRA_OEM_PACK_DB", "").strip()
    if raw:
        p = Path(raw)
        return p if p.is_file() else None
    repo_default = (
        Path(__file__).resolve().parent.parent
        / "mira-mobile"
        / "public"
        / "assets"
        / "databases"
        / "mira_offline_packs.db"
    )
    return repo_default if repo_default.is_file() else None


def _pack_sha256(path: Path) -> str:
    st = path.stat()
    key = (str(path.resolve()), st.st_size, st.st_mtime_ns)
    cached = _SHA_CACHE.get(key)
    if cached:
        return cached
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    digest = h.hexdigest()
    _SHA_CACHE[key] = digest
    return digest


def _open_readonly(path: Path) -> sqlite3.Connection:
    # Use Path.as_uri() so special characters like '#', '?', and '%' are percent-encoded
    # and cannot truncate the '?mode=ro' query string.
    conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _fts_columns(conn: sqlite3.Connection) -> list[str]:
    rows = conn.execute("PRAGMA table_info(pack_items_fts)").fetchall()
    return [str(r["name"]) for r in rows]


def _extract_explicit_error_nums(text: str) -> list[str]:
    """Return explicit numeric fault/error codes (e.g. 'Error 90', 'Error Code 4') from text."""
    seen: set[str] = set()
    out: list[str] = []
    for m in _RE_EXPLICIT_ERROR_NUM.finditer(text or ""):
        tok = (m.group(1) or m.group(2) or "").strip()
        if tok and tok not in seen:
            seen.add(tok)
            out.append(tok)
    return out


def _build_error_num_sql_clause(error_num: str) -> tuple[str, list[str]]:
    """Require i.code to match an explicit numeric error/fault code (e.g. '90', 'Error Code 4', 'F004')."""
    n_clean = error_num.strip()
    n_stripped = n_clean.lstrip("0") or "0"
    candidates: list[str] = []
    for base in dict.fromkeys([n_clean, n_stripped]):
        candidates.append(base)
        for prefix in ("f", "a", "e", "err"):
            candidates.append(f"{prefix}{base}")
            if len(base) < 4:
                for width in range(len(base) + 1, 5):
                    candidates.append(f"{prefix}{base.zfill(width)}")
    unique_candidates = list(dict.fromkeys(candidates))
    norm_code = (
        "(' ' || replace(replace(replace(lower(i.code), ',', ' '), '/', ' '), '-', ' ') || ' ')"
    )
    preds = [f"instr({norm_code}, ' ' || ? || ' ') > 0" for _ in unique_candidates]
    return "(" + " OR ".join(preds) + ")", unique_candidates


def _extract_explicit_codes(text: str) -> list[str]:
    """Return explicit OEM parameter/fault code tokens present in query text."""
    seen: set[str] = set()
    out: list[str] = []
    for m in _RE_EXPLICIT_OEM_CODE.finditer(text or ""):
        tok = m.group(1).strip()
        key = tok.lower()
        if key not in seen:
            seen.add(key)
            out.append(tok)
    for m in _RE_EXPLICIT_ERROR_NUM.finditer(text or ""):
        tok = (m.group(1) or m.group(2) or "").strip()
        key = tok.lower()
        if tok and key not in seen:
            seen.add(key)
            out.append(tok)
    return out


def _is_solely_explicit_code(query_text: str) -> bool:
    """Return True if query contains only explicit OEM code token(s) and punctuation."""
    stripped = (query_text or "").strip()
    if not stripped:
        return False
    codes = _extract_explicit_codes(stripped)
    if not codes:
        return False
    rem = _RE_EXPLICIT_OEM_CODE.sub(" ", stripped)
    rem = _RE_EXPLICIT_ERROR_NUM.sub(" ", rem)
    rem = re.sub(r"[^A-Za-z0-9]+", "", rem)
    return rem == ""


def _code_zero_pad_variants(code: str) -> list[str]:
    """Return canonical zero-padding variants for OEM codes like F004 <-> F4."""
    raw = (code or "").strip()
    if not raw:
        return []
    out = [raw]
    m = re.match(r"^([A-Za-z]{1,3})0+(\d{1,4})$", raw)
    if m:
        stripped = f"{m.group(1)}{m.group(2)}"
        if stripped.lower() != raw.lower():
            out.append(stripped)
    else:
        m2 = re.match(r"^([A-Za-z])(\d{1,2})$", raw)
        if m2 and m2.group(1).upper() in {"F", "A", "P", "E", "C", "U", "D"}:
            padded = f"{m2.group(1)}{int(m2.group(2)):03d}"
            if padded.lower() != raw.lower():
                out.append(padded)
    return out


def _build_code_fts_expr(codes: Sequence[str]) -> str:
    groups: list[str] = []
    for c in codes:
        variants: list[str] = []
        for v in _code_zero_pad_variants(c):
            cleaned = v.replace('"', "").strip()
            if cleaned:
                variants.append(f'"{cleaned}"')
        if len(variants) == 1:
            groups.append(variants[0])
        elif len(variants) > 1:
            groups.append("(" + " OR ".join(variants) + ")")
    return " AND ".join(groups)


def _tokenize(text: str, *, max_tokens: int | None = 12) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for tok in _TOKEN_RE.findall(_normalize_model_aliases((text or "").lower())):
        if tok in _COMMON_WORDS or tok in seen:
            continue
        seen.add(tok)
        out.append(tok)
        if max_tokens is not None and len(out) >= max_tokens:
            break
    return out


def _build_fts_expr(
    tokens: list[str],
    cols: list[str],
    *,
    include_body: bool = False,
    operator: str = "AND",
) -> str:
    base_cols = (
        "doc_id",
        "manufacturer",
        "series",
        "code",
        "title",
        "concepts",
        "structured_facts",
    )
    wanted_cols = (*base_cols, "body", "excerpt") if include_body else base_cols
    wanted = [c for c in wanted_cols if c in cols]
    prefix = f"{{{' '.join(wanted)}}}: " if wanted else ""
    joiner = " OR " if operator.upper() == "OR" else " AND "

    def _fts_term(tok: str) -> str:
        m_atv = _RE_ATV_CANONICAL.match(tok)
        if m_atv:
            num = m_atv.group(1)
            return f'("{tok}" OR "altivar{num}" OR ("altivar" AND "{num}"))'
        return f'"{tok}"'

    terms = joiner.join(_fts_term(t) for t in tokens)
    return f"{prefix}({terms})"


def _bm25_expr(cols: list[str]) -> str:
    weight_map = {
        "doc_id": "0",
        "manufacturer": "4",
        "series": "4",
        "code": "7",
        "title": "5",
        "body": "1",
        "excerpt": "1",
        "concepts": "3",
        "structured_facts": "2",
    }
    weights = [weight_map.get(c, "0") for c in cols]
    return f"bm25(pack_items_fts, {', '.join(weights)})" if weights else "bm25(pack_items_fts)"


def _format_hit(row: sqlite3.Row, *, external: bool = False) -> dict[str, Any]:
    row_keys = set(row.keys())
    existing_sf = row["structured_facts"] if "structured_facts" in row_keys else None
    facts = extract_clean_room_facts(
        kind=str(row["kind"] or ""),
        code=str(row["code"] or ""),
        title=str(row["title"] or ""),
        body=str(row["body"] or ""),
        existing_json=existing_sf,
    )
    doc_id = str(row["doc_id"] or "")
    pdf_page = row["pdf_page"] or None
    hit: dict[str, Any] = {
        "doc_id": doc_id,
        "manufacturer": row["manufacturer"] or "",
        "series": row["series"] or "",
        "kind": row["kind"],
        "code": row["code"] or "",
        "title": row["title"] or "",
        "pdf_page": pdf_page,
        "printed_page": row["printed_page"] or None,
        "provenance_tier": row["provenance_tier"] or "",
        "trust_tier": row["trust_tier"] or "",
        "structured_facts": facts,
        "viewer_url": build_viewer_url(doc_id, pdf_page),
    }
    if not external:
        # Body and excerpt both can include source prose. Keep them internal.
        hit["body"] = row["body"] or ""
        hit["verbatim_excerpt"] = row["excerpt"] or ""
    return hit


def _format_pair(row: sqlite3.Row, *, external: bool = False) -> dict[str, Any]:
    pair = dict(row)
    src_sf = pair.pop("source_structured_facts", None)
    tgt_sf = pair.pop("target_structured_facts", None)
    if src_sf:
        clean_src = _sanitize_structured_facts(src_sf)
        if clean_src:
            pair["source_facts"] = clean_src
            pair["source_structured_facts"] = clean_src
    if tgt_sf:
        clean_tgt = _sanitize_structured_facts(tgt_sf)
        if clean_tgt:
            pair["target_facts"] = clean_tgt
            pair["target_structured_facts"] = clean_tgt
    if external:
        pair.pop("source_excerpt", None)
        pair.pop("target_excerpt", None)
    pair["source_viewer_url"] = build_viewer_url(
        str(pair.get("source_doc_id") or ""), pair.get("source_page")
    )
    pair["target_viewer_url"] = build_viewer_url(
        str(pair.get("target_doc_id") or ""), pair.get("target_page")
    )
    return classify_crosswalk_pair(pair)


def _rag_doc_meta_blob(did: str, meta: Mapping[str, Any]) -> str:
    known_mfg, known_ser = _RAG_DOC_META.get(did, ("", ""))
    did_spaced = did.replace("_", " ").replace("-", " ")
    return " ".join(
        str(x)
        for x in (
            did,
            did_spaced,
            meta.get("filename", ""),
            meta.get("manufacturer", ""),
            meta.get("series", ""),
            meta.get("model_scope", ""),
            meta.get("equipment_family", ""),
            meta.get("title", ""),
            known_mfg,
            known_ser,
        )
        if x
    )


def _rag_doc_matches_manufacturer(
    did: str,
    meta: Mapping[str, Any],
    *,
    mfg_aliases: Sequence[str],
    explicit_raw_mfg: str,
) -> bool:
    known_mfg, _ = _RAG_DOC_META.get(did, ("", ""))
    did_spaced = did.replace("_", " ").replace("-", " ")
    doc_mfg = str(meta.get("manufacturer") or known_mfg or "").strip()
    if explicit_raw_mfg:
        mfg_blob = " ".join(
            str(x)
            for x in (
                did,
                did_spaced,
                meta.get("filename", ""),
                doc_mfg,
            )
            if x
        )
        return _explicit_mfg_matches_blob(explicit_raw_mfg, mfg_blob)
    if not mfg_aliases:
        return True
    if doc_mfg:
        doc_mfg_norm = " ".join(_TOKEN_RE.findall(doc_mfg.lower()))
        if any(tokens_match_exact_boundary(doc_mfg_norm, alias) for alias in mfg_aliases):
            return True
        return False
    low_mfg_blob = " ".join(
        _TOKEN_RE.findall(
            " ".join(
                str(x)
                for x in (
                    did,
                    did_spaced,
                    meta.get("filename", ""),
                    meta.get("series", ""),
                )
                if x
            ).lower()
        )
    )
    return any(tokens_match_exact_boundary(low_mfg_blob, alias) for alias in mfg_aliases)


def _resolve_rag_doc_scope(
    conn: sqlite3.Connection,
    identity: EquipmentIdentity,
    manufacturer: str,
    model: str,
    *,
    explicit_raw_mfg: str = "",
    explicit_raw_model: str = "",
) -> tuple[list[str], dict[str, dict[str, Any]], bool, str, list[str]]:
    """Two-Tier Equipment Scope Policy over non-quarantined ``rag_documents``.

    Returns ``(allowed_doc_ids, doc_meta_map, is_scoped, scope_resolution, verified_sku_probes)``.
    """
    doc_cols = _table_columns(conn, "rag_documents")
    if not doc_cols:
        return [], {}, False, "unscoped", []
    rows = conn.execute("SELECT * FROM rag_documents").fetchall()
    all_clean: dict[str, dict[str, Any]] = {}
    for r in rows:
        did = str(r["doc_id"] or "")
        if not did or is_quarantined_doc(did):
            continue
        all_clean[did] = {k: r[k] for k in r.keys()}

    raw_model_clean = (model or "").strip()
    raw_mfg_clean = (manufacturer or "").strip()
    effective_mfg = (
        "" if explicit_raw_mfg else (raw_mfg_clean or identity.manufacturer or "").strip()
    )
    requested_model = (
        raw_model_clean or explicit_raw_model or identity.exact_catalog_model or identity.series
    )

    if not effective_mfg and not explicit_raw_mfg and not requested_model:
        return sorted(all_clean.keys()), all_clean, False, "unscoped", []

    mfg_aliases = (
        _manufacturer_aliases(effective_mfg)
        if (effective_mfg and _is_known_manufacturer(effective_mfg))
        else []
    )

    # Step 1: Filter strictly to same-manufacturer clean docs when a manufacturer is named
    if explicit_raw_mfg or mfg_aliases:
        mfg_docs = {
            did: meta
            for did, meta in all_clean.items()
            if _rag_doc_matches_manufacturer(
                did,
                meta,
                mfg_aliases=mfg_aliases,
                explicit_raw_mfg=explicit_raw_mfg,
            )
        }
        if not mfg_docs:
            if explicit_raw_mfg or not requested_model:
                return [], all_clean, True, "tier1_manufacturer_not_in_library", []
            return [], all_clean, True, "tier1_model_not_in_library", []
    elif effective_mfg:
        # Unrecognized manufacturer that was inferred (not in alias groups)
        mfg_docs = {
            did: meta
            for did, meta in all_clean.items()
            if _rag_doc_matches_manufacturer(
                did, meta, mfg_aliases=[], explicit_raw_mfg=effective_mfg
            )
        }
        if not mfg_docs:
            return [], all_clean, True, "tier1_manufacturer_not_in_library", []
    else:
        mfg_docs = all_clean

    if not requested_model:
        return sorted(mfg_docs.keys()), all_clean, True, "tier1_exact_metadata", []

    # Step 2 (Tier 1): Exact metadata / series hint match strictly inside mfg_docs
    matched: list[str] = []
    if identity.series and identity.series in _SERIES_TO_RAG_DOC_HINTS and not explicit_raw_mfg:
        for hint in _SERIES_TO_RAG_DOC_HINTS[identity.series]:
            for did in mfg_docs:
                if did.lower() == hint.lower() and did not in matched:
                    matched.append(did)

    if not matched:
        ser_tokens = _series_match_tokens(identity.series) if identity.series else []
        for did, meta in mfg_docs.items():
            blob = _rag_doc_meta_blob(did, meta)
            if identity.exact_catalog_model and tokens_match_exact_boundary(
                blob, identity.exact_catalog_model
            ):
                matched.append(did)
                continue
            if identity.series:
                if ser_tokens and all(tokens_match_exact_boundary(blob, t) for t in ser_tokens):
                    if identity.series == "G120" and tokens_match_exact_boundary(blob, "G120C"):
                        continue
                    if identity.series == "GS2" and tokens_match_exact_boundary(blob, "GS20"):
                        continue
                    if identity.series == "GS1" and tokens_match_exact_boundary(blob, "GS10"):
                        continue
                    if identity.series == "PowerFlex 4" and (
                        tokens_match_exact_boundary(blob, "PowerFlex 40")
                        or tokens_match_exact_boundary(blob, "PowerFlex 4M")
                    ):
                        continue
                    matched.append(did)
            elif explicit_raw_model:
                if _explicit_model_matches_blob(
                    explicit_raw_model,
                    blob,
                    manufacturer=effective_mfg or explicit_raw_mfg,
                ):
                    matched.append(did)

    if matched:
        return sorted(matched), all_clean, True, "tier1_exact_metadata", []

    # Step 3 (Tier 1 Hard Gate before Tier 2):
    # Never run Tier 2 without an indexed manufacturer!
    if not mfg_aliases and not explicit_raw_mfg:
        return [], all_clean, True, "tier1_model_not_in_library", []

    active_mfg = effective_mfg or explicit_raw_mfg
    distinct_series = _extract_distinct_series_tokens(requested_model, manufacturer=active_mfg)
    candidate_docs = dict(mfg_docs)
    if distinct_series:
        series_matched = {
            did: meta
            for did, meta in mfg_docs.items()
            if all(
                _distinct_series_matches_doc_blob(ds, _rag_doc_meta_blob(did, meta))
                for ds in distinct_series
            )
        }
        if not series_matched:
            return [], all_clean, True, "tier1_model_not_in_library", []
        candidate_docs = series_matched

    sku_probes = _extract_sku_probe_tokens(requested_model, manufacturer=active_mfg)
    if not sku_probes:
        return [], all_clean, True, "tier1_model_not_in_library", []

    # Step 4 (Tier 2a): Direct SKU/part-number verification inside same-manufacturer rag_chunks_fts
    cand_ids = sorted(candidate_docs.keys())
    quarantine_params = sorted(QUARANTINED_DOC_IDS)
    quarantine_ph = ",".join("?" for _ in quarantine_params)
    doc_ph = ",".join("?" for _ in cand_ids)

    doc_probe_hits: dict[str, set[str]] = {}
    doc_hit_counts: dict[str, int] = {}
    verified_probes_by_doc: dict[str, list[str]] = {}

    for probe in sku_probes[:8]:
        cleaned_p = probe.replace('"', "").strip()
        if not cleaned_p:
            continue
        fts_q = f'"{cleaned_p}"'
        try:
            cnt_rows = conn.execute(
                f"""
                SELECT c.doc_id, count(*) AS cnt
                FROM rag_chunks_fts
                JOIN rag_chunks AS c ON c.id = rag_chunks_fts.rowid
                WHERE rag_chunks_fts MATCH ?
                  AND upper(c.doc_id) NOT IN ({quarantine_ph})
                  AND c.doc_id IN ({doc_ph})
                GROUP BY c.doc_id
                """,
                [fts_q, *quarantine_params, *cand_ids],
            ).fetchall()
        except sqlite3.Error:
            continue
        for cr in cnt_rows:
            did = str(cr["doc_id"] or "")
            cnt = int(cr["cnt"] or 0)
            if not did or cnt <= 0 or is_quarantined_doc(did):
                continue
            try:
                sample_rows = conn.execute(
                    """
                    SELECT c.text
                    FROM rag_chunks_fts
                    JOIN rag_chunks AS c ON c.id = rag_chunks_fts.rowid
                    WHERE rag_chunks_fts MATCH ?
                      AND c.doc_id = ?
                    LIMIT 5
                    """,
                    [fts_q, did],
                ).fetchall()
            except sqlite3.Error:
                continue
            if any(tokens_match_exact_boundary(str(sr["text"] or ""), probe) for sr in sample_rows):
                doc_probe_hits.setdefault(did, set()).add(probe.lower())
                doc_hit_counts[did] = doc_hit_counts.get(did, 0) + cnt
                verified_probes_by_doc.setdefault(did, [])
                if probe not in verified_probes_by_doc[did]:
                    verified_probes_by_doc[did].append(probe)

    if doc_probe_hits:
        max_probes = max(len(pset) for pset in doc_probe_hits.values())
        top_docs = [did for did, pset in doc_probe_hits.items() if len(pset) == max_probes]
        max_cnt = max(doc_hit_counts[d] for d in top_docs)
        if max_cnt >= 10:
            min_keep = max(2, int(max_cnt * 0.05))
            top_docs = [d for d in top_docs if doc_hit_counts[d] >= min_keep]
        verified_probes: list[str] = []
        for d in sorted(top_docs):
            for p in verified_probes_by_doc.get(d, []):
                if p not in verified_probes:
                    verified_probes.append(p)
        return (
            sorted(top_docs),
            all_clean,
            True,
            "tier2_manufacturer_pdf_verified",
            verified_probes,
        )

    # Step 5 (Tier 2b/2c): Same-manufacturer family prefix / range / non-VFD handbook fallback
    family_docs: list[str] = []
    for did, meta in candidate_docs.items():
        if _match_model_scope_family_or_range(sku_probes, requested_model, did, meta):
            family_docs.append(did)
    if family_docs:
        return (
            sorted(family_docs),
            all_clean,
            True,
            "tier2_manufacturer_family_verified",
            [],
        )

    return [], all_clean, True, "tier1_model_not_in_library", []


def _matching_rag_doc_ids(
    conn: sqlite3.Connection,
    identity: EquipmentIdentity,
    manufacturer: str,
    model: str,
    *,
    explicit_raw_mfg: str = "",
    explicit_raw_model: str = "",
) -> tuple[list[str], dict[str, dict[str, Any]], bool]:
    """Resolve non-quarantined ``rag_documents`` matching the requested equipment identity."""
    allowed, all_clean, is_scoped, _scope_res, _probes = _resolve_rag_doc_scope(
        conn,
        identity,
        manufacturer,
        model,
        explicit_raw_mfg=explicit_raw_mfg,
        explicit_raw_model=explicit_raw_model,
    )
    return allowed, all_clean, is_scoped


def _token_overlap_ratio(core_tokens: Sequence[str], text: str) -> float:
    if not core_tokens:
        return 1.0
    hay = (text or "").lower()
    matched = sum(1 for tok in core_tokens if tok.lower() in hay)
    return matched / len(core_tokens)


def _search_pdf_rag(
    *,
    rag_path: Path,
    query: str,
    identity: EquipmentIdentity,
    manufacturer: str,
    model: str,
    code: str,
    limit: int,
    external: bool,
    explicit_raw_mfg: str = "",
    explicit_raw_model: str = "",
) -> list[dict[str, Any]]:
    hits, _scope = _search_pdf_rag_with_scope(
        rag_path=rag_path,
        query=query,
        identity=identity,
        manufacturer=manufacturer,
        model=model,
        code=code,
        limit=limit,
        external=external,
        explicit_raw_mfg=explicit_raw_mfg,
        explicit_raw_model=explicit_raw_model,
    )
    return hits


def _search_pdf_rag_with_scope(
    *,
    rag_path: Path,
    query: str,
    identity: EquipmentIdentity,
    manufacturer: str,
    model: str,
    code: str,
    limit: int,
    external: bool,
    explicit_raw_mfg: str = "",
    explicit_raw_model: str = "",
) -> tuple[list[dict[str, Any]], str]:
    """Query clean full-PDF FTS5 SQLite strictly read-only with Tier-4 quarantine & Two-Tier SKU scope."""
    try:
        conn = _open_readonly(rag_path)
    except sqlite3.Error as exc:
        logger.warning("Full-PDF RAG database unreadable: %s", type(exc).__name__)
        return [], ""

    try:
        chunk_cols = _table_columns(conn, "rag_chunks")
        if not chunk_cols:
            return [], ""
        (
            allowed_docs,
            doc_meta_map,
            is_scoped,
            scope_resolution,
            verified_sku_probes,
        ) = _resolve_rag_doc_scope(
            conn,
            identity,
            manufacturer,
            model,
            explicit_raw_mfg=explicit_raw_mfg,
            explicit_raw_model=explicit_raw_model,
        )
        if not allowed_docs:
            return [], scope_resolution

        quarantine_params = sorted(QUARANTINED_DOC_IDS)
        quarantine_ph = ",".join("?" for _ in quarantine_params)
        doc_ph = ",".join("?" for _ in allowed_docs)
        explicit_codes = _extract_explicit_codes(f"{code} {query}")
        equip_words = set(
            _tokenize(
                f"{identity.manufacturer} {identity.equipment_family} {identity.series}",
                max_tokens=None,
            )
        )
        core_tokens = [
            t
            for t in _tokenize(f"{code} {query}", max_tokens=None)
            if t not in equip_words and t not in _SERIES_FILLER_TOKENS and t not in _MFG_NAME_TOKENS
        ]
        fetch_limit = max(limit * 4, 24)

        def _fts_quote(tok: str) -> str:
            cleaned = tok.replace('"', "").strip()
            return f'"{cleaned}"' if cleaned else ""

        def _run_rag(fts_expr: str) -> list[sqlite3.Row]:
            if not fts_expr:
                return []
            extra_chunk_cols = ""
            if "printed_page" in chunk_cols:
                extra_chunk_cols += ", c.printed_page"
            if "table_ref" in chunk_cols:
                extra_chunk_cols += ", c.table_ref"
            if "revision" in chunk_cols:
                extra_chunk_cols += ", c.revision"
            sql = f"""
                SELECT c.id, c.doc_id, c.filename, c.pdf_page, c.chunk_idx, c.text{extra_chunk_cols},
                       bm25(rag_chunks_fts) AS bm25_rank
                FROM rag_chunks_fts
                JOIN rag_chunks AS c ON c.id = rag_chunks_fts.rowid
                WHERE rag_chunks_fts MATCH ?
                  AND upper(c.doc_id) NOT IN ({quarantine_ph})
                  AND c.doc_id IN ({doc_ph})
                ORDER BY bm25(rag_chunks_fts), c.pdf_page, c.chunk_idx
                LIMIT ?
            """
            return conn.execute(
                sql, [fts_expr, *quarantine_params, *allowed_docs, fetch_limit]
            ).fetchall()

        rows: list[sqlite3.Row] = []
        has_explicit_code_arg = bool((code or "").strip())

        # Pass 1: Exact catalog number phrase match (e.g. "GS11N-20P2")
        if identity.exact_catalog_model:
            cat_phrase = _fts_quote(identity.exact_catalog_model)
            if has_explicit_code_arg and explicit_codes:
                code_expr_p1 = _build_code_fts_expr(explicit_codes[:2])
                if code_expr_p1:
                    rows = _run_rag(f"{cat_phrase} AND {code_expr_p1}")
            else:
                rating_toks = [
                    t for t in core_tokens if t.lower() not in identity.exact_catalog_model.lower()
                ][:3]
                if rating_toks:
                    rows = _run_rag(
                        " AND ".join(
                            [cat_phrase, *(_fts_quote(t) for t in rating_toks if _fts_quote(t))]
                        )
                    )
                if not rows:
                    rows = _run_rag(cat_phrase)

        # Pass 1b: Tier 2 verified catalog SKU + core tokens (prioritizes exact SKU page!)
        if not rows and verified_sku_probes and not (has_explicit_code_arg and explicit_codes):
            sku_parts = [_fts_quote(p) for p in verified_sku_probes[:4] if _fts_quote(p)]
            if sku_parts:
                sku_or = "(" + " OR ".join(sku_parts) + ")"
                probe_lows = {p.lower() for p in verified_sku_probes}
                extra_core = [t for t in core_tokens if t.lower() not in probe_lows][:3]
                if extra_core:
                    extra_and = " AND ".join(_fts_quote(t) for t in extra_core if _fts_quote(t))
                    if extra_and:
                        rows = _run_rag(f"{sku_or} AND {extra_and}")
                if not rows and extra_core:
                    extra_or = " OR ".join(_fts_quote(t) for t in extra_core if _fts_quote(t))
                    if extra_or:
                        rows = _run_rag(f"{sku_or} AND ({extra_or})")

        # Pass 2: Explicit OEM code(s) (incl. zero-pad variants F004<->F4) + core tokens
        if not rows and explicit_codes:
            code_expr = _build_code_fts_expr(explicit_codes[:2])
            extra = [
                t for t in core_tokens if t.lower() not in {c.lower() for c in explicit_codes}
            ][:2]
            if extra and code_expr:
                extra_expr = " AND ".join(_fts_quote(t) for t in extra if _fts_quote(t))
                if extra_expr:
                    rows = _run_rag(f"{code_expr} AND {extra_expr}")
            if not rows and code_expr:
                rows = _run_rag(code_expr)

        # Pass 3: Core tokens AND (skip only when caller supplied an explicit code that missed Pass 2)
        if not rows and core_tokens and not (has_explicit_code_arg and explicit_codes):
            rows = _run_rag(" AND ".join(_fts_quote(t) for t in core_tokens[:6] if _fts_quote(t)))

        # Pass 4: Ranked OR fallback (strictly within matching docs, failing closed only on explicit code arg)
        if not rows and core_tokens and (not explicit_codes or not has_explicit_code_arg):
            rows = _run_rag(" OR ".join(_fts_quote(t) for t in core_tokens[:16] if _fts_quote(t)))

        # Pass 5: Tier 2 verified SKU fallback when query wording doesn't overlap verbatim
        if not rows and verified_sku_probes and not (has_explicit_code_arg and explicit_codes):
            rows = _run_rag(
                " OR ".join(_fts_quote(p) for p in verified_sku_probes[:4] if _fts_quote(p))
            )

        raw_candidates: list[dict[str, Any]] = []
        for rank_idx, r in enumerate(rows):
            did = str(r["doc_id"] or "")
            if is_quarantined_doc(did):
                continue
            text = str(r["text"] or "").strip()
            meta = doc_meta_map.get(did, {})
            known_mfg, known_ser = _RAG_DOC_META.get(did, ("", ""))
            mfg = str(meta.get("manufacturer") or known_mfg or identity.manufacturer or "")
            ser = str(meta.get("series") or known_ser or identity.series or "")
            row_keys = set(r.keys())
            pdf_page_int = parse_positive_pdf_page(r["pdf_page"])
            pdf_page_str = str(pdf_page_int) if pdf_page_int is not None else None
            printed_page_val = (
                str((r["printed_page"] if "printed_page" in row_keys else "") or "").strip() or None
            )
            code_hit = next(
                (c for c in explicit_codes if tokens_match_exact_boundary(text, c)),
                "",
            )
            title = f"{did} p.{pdf_page_str or '?'}"
            facts = extract_clean_room_facts(
                kind="pdf_excerpt",
                code=code_hit,
                title=title,
                body=text,
            )
            if identity.exact_catalog_model and tokens_match_exact_boundary(
                text, identity.exact_catalog_model
            ):
                facts["matched_catalog_model"] = identity.exact_catalog_model
            overlap = _token_overlap_ratio(core_tokens, text)
            score = (
                0.32 * (1.0 / (1.0 + 0.15 * rank_idx))
                + 0.35 * overlap
                + (0.20 if code_hit else 0.0)
                + (0.08 if pdf_page_int is not None else 0.0)
            )
            raw_candidates.append(
                {
                    "doc_id": did,
                    "manufacturer": mfg,
                    "series": ser,
                    "kind": "pdf_excerpt",
                    "code": code_hit,
                    "title": title,
                    "pdf_page": pdf_page_str,
                    "printed_page": printed_page_val,
                    "provenance_tier": "pdf_fts5_rag",
                    "trust_tier": "pdf_fts5_rag",
                    "structured_facts": facts,
                    "source_backend": "pdf_fts5",
                    "viewer_url": build_viewer_url(did, pdf_page_str),
                    "_raw_text": text,
                    "_score": min(1.0, score),
                    "_overlap": overlap,
                }
            )

        # Enforce exact catalog-number / neighboring-model isolation BEFORE stripping text!
        for rec in raw_candidates:
            rec["content"] = rec["_raw_text"]
        kept, _rejected = filter_records_for_exact_model(raw_candidates, identity)

        hits: list[dict[str, Any]] = []
        for rec in kept:
            raw_text = rec.pop("_raw_text", "")
            rec.pop("content", None)
            score = float(rec.pop("_score", 0.0))
            overlap = float(rec.pop("_overlap", 0.0))
            if rec.get("exact_model_matched") and identity.exact_catalog_model:
                score = min(1.0, score + 0.18)
            rec["_rank_score"] = score
            rec["_overlap"] = overlap
            if not external:
                rec["body"] = raw_text
                rec["verbatim_excerpt"] = raw_text[:1200]
            hits.append(rec)

        hits.sort(
            key=lambda h: (
                -float(h.get("_rank_score", 0.0)),
                0 if h.get("exact_model_matched") else 1,
                str(h.get("doc_id") or ""),
                parse_positive_pdf_page(h.get("pdf_page")) or 0,
            )
        )
        return hits[:limit], scope_resolution
    except sqlite3.Error as exc:
        logger.warning("Full-PDF RAG database query failed: %s", type(exc).__name__)
        return [], ""
    finally:
        conn.close()


def _fuse_hybrid_hits(
    structured_hits: Sequence[dict[str, Any]],
    pdf_hits: Sequence[dict[str, Any]],
    identity: EquipmentIdentity,
    *,
    limit: int,
    external: bool = False,
) -> list[dict[str, Any]]:
    """Deduplicate by ``(normalized doc_id, pdf_page)`` and fuse with RRF + structured priority."""
    rrf_k = 30.0
    merged: dict[tuple[str, str], dict[str, Any]] = {}
    scores: dict[tuple[str, str], float] = {}

    def _dedup_key(h: Mapping[str, Any], fallback_idx: int) -> tuple[str, str]:
        doc_key = normalize_doc_id(str(h.get("doc_id") or ""))
        page_int = parse_positive_pdf_page(h.get("pdf_page"))
        if page_int is not None:
            return (doc_key, f"p:{page_int}")
        printed = str(h.get("printed_page") or "").strip().lower()
        if printed:
            return (doc_key, f"pr:{printed}")
        return (doc_key, f"row:{str(h.get('code') or '').lower()}:{fallback_idx}")

    for rank, h in enumerate(structured_hits, start=1):
        if is_quarantined_doc(str(h.get("doc_id") or "")):
            continue
        key = _dedup_key(h, rank)
        item = dict(h)
        item.setdefault("source_backend", "structured_sqlite")
        item["provenance_backends"] = ["structured_sqlite"]
        rrf = 1.20 / (rrf_k + rank)
        if key not in merged:
            merged[key] = item
            scores[key] = rrf
        else:
            scores[key] += rrf * 0.5

    for rank, h in enumerate(pdf_hits, start=1):
        if is_quarantined_doc(str(h.get("doc_id") or "")):
            continue
        key = _dedup_key(h, 1000 + rank)
        rrf = 1.00 / (rrf_k + rank)
        if key not in merged:
            item = dict(h)
            item.setdefault("source_backend", "pdf_fts5")
            item["provenance_backends"] = ["pdf_fts5"]
            merged[key] = item
            scores[key] = rrf
        else:
            existing = merged[key]
            scores[key] += rrf
            backends = list(existing.get("provenance_backends") or ["structured_sqlite"])
            if "pdf_fts5" not in backends:
                backends.append("pdf_fts5")
            existing["provenance_backends"] = backends
            existing["source_backend"] = "hybrid_merged"
            if not existing.get("printed_page") and h.get("printed_page"):
                existing["printed_page"] = h["printed_page"]
            pdf_facts = h.get("structured_facts")
            if isinstance(pdf_facts, Mapping):
                ex_facts = existing.get("structured_facts")
                if not isinstance(ex_facts, dict):
                    ex_facts = {}
                    existing["structured_facts"] = ex_facts
                for fk, fv in pdf_facts.items():
                    if fk not in ex_facts or ex_facts[fk] in (None, "", [], {}):
                        ex_facts[fk] = fv
            if not external:
                pdf_body = str(h.get("body") or "").strip()
                if pdf_body and pdf_body not in str(existing.get("body") or ""):
                    prev_body = str(existing.get("body") or "").strip()
                    pdf_snippet = f"[PDF p.{h.get('pdf_page')}] {pdf_body[:1200]}"
                    existing["body"] = f"{prev_body}\n{pdf_snippet}".strip()
                pdf_excerpt = str(h.get("verbatim_excerpt") or pdf_body).strip()
                if pdf_excerpt and pdf_excerpt not in str(existing.get("verbatim_excerpt") or ""):
                    prev_ex = str(existing.get("verbatim_excerpt") or "").strip()
                    ex_snippet = f"[PDF p.{h.get('pdf_page')}] {pdf_excerpt[:1200]}"
                    existing["verbatim_excerpt"] = (
                        f"{prev_ex}\n{ex_snippet}".strip() if prev_ex else pdf_excerpt[:1200]
                    )
            if h.get("exact_model_matched"):
                existing["exact_model_matched"] = True
            if h.get("contains_sibling_models"):
                existing["contains_sibling_models"] = True
            existing["_overlap"] = max(
                float(existing.get("_overlap", 0.0)), float(h.get("_overlap", 0.0))
            )
            existing["_rank_score"] = max(
                float(existing.get("_rank_score", 0.0)), float(h.get("_rank_score", 0.0))
            )

    max_rrf = max(scores.values()) if scores else 1.0
    scored_items: list[tuple[float, dict[str, Any]]] = []
    for key, item in merged.items():
        rrf_norm = scores[key] / max_rrf if max_rrf > 0 else 0.0
        backends = item.get("provenance_backends") or []
        overlap = float(item.pop("_overlap", 0.5))
        struct_bonus = 0.14 if ("structured_sqlite" in backends and overlap >= 0.45) else 0.0
        hybrid_bonus = 0.10 if len(backends) > 1 else 0.0
        exact_bonus = (
            0.20 if (identity.exact_catalog_model and item.get("exact_model_matched")) else 0.0
        )
        base_rank = float(item.pop("_rank_score", 0.5))
        total_score = (
            0.30 * rrf_norm
            + 0.25 * base_rank
            + 0.35 * overlap
            + struct_bonus
            + hybrid_bonus
            + exact_bonus
        )
        scored_items.append((total_score, item))

    scored_items.sort(
        key=lambda pair: (
            -pair[0],
            0 if pair[1].get("exact_model_matched") else 1,
            0 if "structured_sqlite" in (pair[1].get("provenance_backends") or []) else 1,
            str(pair[1].get("doc_id") or ""),
            parse_positive_pdf_page(pair[1].get("pdf_page")) or 0,
        )
    )
    ranked_items = [item for _, item in scored_items]
    selected = ranked_items[:limit]
    if structured_hits and pdf_hits and limit >= 3:
        target_pdf = min(2, len(pdf_hits))
        cur_pdf = sum(
            1 for item in selected if "pdf_fts5" in (item.get("provenance_backends") or [])
        )
        if cur_pdf < target_pdf:
            need = target_pdf - cur_pdf
            extra_pdf = [
                item
                for item in ranked_items[limit:]
                if "pdf_fts5" in (item.get("provenance_backends") or [])
            ][:need]
            if extra_pdf:
                kept_pdf = [
                    item
                    for item in selected
                    if "pdf_fts5" in (item.get("provenance_backends") or [])
                ]
                non_pdf_budget = max(0, limit - len(kept_pdf) - len(extra_pdf))
                kept_non_pdf = [
                    item
                    for item in selected
                    if "pdf_fts5" not in (item.get("provenance_backends") or [])
                ][:non_pdf_budget]
                keep_ids = {id(x) for x in kept_pdf} | {id(x) for x in kept_non_pdf}
                selected = [x for x in selected if id(x) in keep_ids] + extra_pdf
    return selected


def _attach_evidence_ids(hits: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for idx, hit in enumerate(hits, start=1):
        clean = dict(hit)
        clean.pop("_rank_score", None)
        clean.pop("_overlap", None)
        clean["evidence_id"] = f"E{idx}"
        clean["viewer_url"] = build_viewer_url(
            str(clean.get("doc_id") or ""), clean.get("pdf_page")
        )
        out.append(clean)
    return out


def _attach_server_side_kg_context(
    payload: dict[str, Any],
    *,
    kg_path: Path | None,
    series: str = "",
) -> dict[str, Any]:
    if kg_path is None:
        return payload
    import kg_sqlite_store

    doc_ids: list[str] = []
    codes: list[str] = []
    eff_series = series.strip()

    for h in list(payload.get("hits") or [])[:6]:
        if not isinstance(h, Mapping):
            continue
        did = str(h.get("doc_id") or "").strip()
        if did and did not in doc_ids and not is_quarantined_doc(did):
            doc_ids.append(did)
        c = str(h.get("code") or "").strip()
        if c and c not in codes:
            codes.append(c)
        if not eff_series and h.get("series"):
            eff_series = str(h["series"])

    for pair in list(payload.get("pairs") or [])[:6]:
        if not isinstance(pair, Mapping):
            continue
        for k_doc, k_code in (("source_doc_id", "source_code"), ("target_doc_id", "target_code")):
            did = str(pair.get(k_doc) or "").strip()
            if did and did not in doc_ids and not is_quarantined_doc(did):
                doc_ids.append(did)
            c = str(pair.get(k_code) or "").strip()
            if c and c not in codes:
                codes.append(c)

    kg_ctx = kg_sqlite_store.query_server_side_kg_context(
        kg_db_path=kg_path,
        doc_ids=doc_ids,
        codes=codes,
        series=eff_series,
    )
    if kg_ctx is not None:
        payload["kg_context"] = kg_ctx
    return payload


def _search_kinds(
    *,
    query: str,
    kinds: tuple[str, ...],
    manufacturer: str = "",
    model: str = "",
    code: str = "",
    limit: int = 5,
    db_path: str | Path | None = None,
    rag_db_path: str | Path | None | Any = _UNSET,
    retrieval_mode: str = "sequential_fallback",
    kg_db_path: str | Path | None | Any = _UNSET,
) -> dict[str, Any]:
    external = _is_external_projection()
    advisory = EXTERNAL_ADVISORY if external else ADVISORY

    norm_mode = (retrieval_mode or "sequential_fallback").strip().lower()
    if norm_mode not in _SUPPORTED_RETRIEVAL_MODES:
        raise ValueError(
            f"Unsupported retrieval_mode {retrieval_mode!r}; expected one of {_SUPPORTED_RETRIEVAL_MODES}"
        )

    combined = " ".join(part for part in (manufacturer, model, code, query) if part).strip()
    if not combined:
        return {"status": "not_found", "hits": [], "advisory": advisory}

    verdict, verdict_v2 = screen_safety_terms_v2((query, manufacturer, model, code))
    if verdict["action"] == "BLOCK":
        return {
            "status": "safety_stop",
            "safety": verdict,
            "safety_v2": verdict_v2,
            "hits": [],
            "advisory": advisory,
        }

    safety_notice = verdict if verdict["action"] == "WARN" else None
    safety_notice_v2 = verdict_v2 if verdict["action"] == "WARN" else None

    path = resolve_pack_db_path(db_path)
    resolved_rag = resolve_rag_db_path(rag_db_path)
    resolved_kg = _resolve_optional_kg_db_path(kg_db_path)
    if path is None:
        resp_unavail: dict[str, Any] = {
            "status": "unavailable",
            "error": (
                "OEM pack database unavailable"
                if external
                else "OEM pack database not configured (set MIRA_OEM_PACK_DB)"
            ),
            "safety_notice": safety_notice,
            "hits": [],
            "advisory": advisory,
        }
        if safety_notice_v2 is not None:
            resp_unavail["safety_notice_v2"] = safety_notice_v2
        return resp_unavail

    raw_mfg = (manufacturer or "").strip()
    raw_model = (model or "").strip()
    if raw_model.lower() in _GENERIC_MODEL_FILLERS:
        raw_model = ""

    identity = parse_equipment_identity(query, manufacturer=raw_mfg, model=raw_model)
    is_known_mfg = _is_known_manufacturer(raw_mfg) if raw_mfg else False
    explicit_raw_mfg = raw_mfg if (raw_mfg and not is_known_mfg) else ""
    explicit_raw_model = (
        raw_model
        if (raw_model and not identity.series and not identity.exact_catalog_model)
        else ""
    )
    sql_model = (
        identity.series
        if (
            raw_model
            and identity.exact_catalog_model
            and identity.series
            and tokens_match_exact_boundary(raw_model, identity.exact_catalog_model)
        )
        else raw_model
    )

    if explicit_raw_model and not _RE_EXPLICIT_MODEL_CODE.findall(
        _normalize_model_aliases(explicit_raw_model)
    ):
        cleaned_for_fts = re.sub(r"\b\d+(?:/\d+)+\b", " ", explicit_raw_model)
        fts_model_toks = _meaningful_model_tokens(cleaned_for_fts, manufacturer=raw_mfg)
        fts_model = " ".join(fts_model_toks)
    else:
        model_norm_tokens = _series_match_tokens(sql_model) if sql_model.strip() else []
        fts_model = " ".join(model_norm_tokens) if model_norm_tokens else sql_model
    fts_combined = " ".join(part for part in (raw_mfg, fts_model, code, query) if part).strip()
    tokens = _tokenize(fts_combined)
    if not tokens:
        resp_empty: dict[str, Any] = {
            "status": "not_found",
            "pack_sha256": _pack_sha256(path),
            "safety_notice": safety_notice,
            "hits": [],
            "advisory": advisory,
        }
        if safety_notice_v2 is not None:
            resp_empty["safety_notice_v2"] = safety_notice_v2
        return resp_empty

    bounded_limit = max(1, min(int(limit), 20))
    sql_fetch_limit = (
        min(max(bounded_limit * 4, 20), 60) if identity.exact_catalog_model else bounded_limit
    )
    q_stripped = (query or "").strip()
    code_norm = code.strip().lower()
    # If caller searches lookup_oem_spec with ONLY a dotted parameter code (e.g. 'P9.99',
    # 'P99.99', 'P88.42', 'A99.99'), bind it as an exact code constraint so unrelated rows
    # mentioning that sentinel in prose/title cannot masquerade as the parameter itself.
    if not code_norm and "parameter" in kinds and _RE_DOTTED_PARAM_CODE.fullmatch(q_stripped):
        code_norm = q_stripped.lower()
    explicit_query_codes = _extract_explicit_codes(query)
    explicit_error_nums = _extract_explicit_error_nums(query)
    err_num_sql, err_num_params = (
        _build_error_num_sql_clause(explicit_error_nums[0])
        if (not code_norm and "fault" in kinds and len(explicit_error_nums) == 1)
        else ("1 = 1", [])
    )
    exact_boost_codes = list(
        dict.fromkeys(
            [c.lower() for c in explicit_query_codes] + ([code_norm] if code_norm else [])
        )
    )
    mfg_sql, mfg_params = _build_mfg_sql_clause(raw_mfg)
    if explicit_raw_model and not _RE_EXPLICIT_MODEL_CODE.findall(
        _normalize_model_aliases(explicit_raw_model)
    ):
        m_toks = _meaningful_model_tokens(explicit_raw_model, manufacturer=raw_mfg)
        if len(m_toks) >= 3:
            norm_expr = (
                "(' ' || replace(replace(replace(lower(i.series || ' ' || i.doc_id || ' ' || coalesce(i.title, '')), "
                "'-', ' '), '_', ' '), '/', ' ') || ' ')"
            )
            model_sql = "(" + " OR ".join(f"{norm_expr} LIKE ? ESCAPE '\\'" for _ in m_toks) + ")"
            model_params = [f"% {_escape_like(t)} %" for t in m_toks]
        else:
            model_sql, model_params = _build_series_sql_clause(
                "i.series || ' ' || i.doc_id", sql_model
            )
    else:
        model_sql, model_params = _build_series_sql_clause("i.series || ' ' || i.doc_id", sql_model)
    manifest_model_sql, manifest_model_params = (
        _build_series_sql_clause("m.series", sql_model) if sql_model.strip() else ("0 = 1", [])
    )
    quarantine_params = sorted(QUARANTINED_DOC_IDS)
    quarantine_ph = ",".join("?" for _ in quarantine_params)

    def _run_structured_query() -> tuple[list[sqlite3.Row] | None, str | None, str, bool]:
        try:
            conn = _open_readonly(path)
        except sqlite3.Error as exc:
            logger.warning("OEM pack database unreadable: %s", exc)
            err = (
                "OEM pack database unreadable"
                if external
                else f"OEM pack database unreadable: {exc}"
            )
            return None, err, "", False
        try:
            cols = _fts_columns(conn)
            item_cols = _table_columns(conn, "pack_items")
            has_sf = "structured_facts" in item_cols
            has_model_scope = "model_scope" in item_cols
            sf_select = ", i.structured_facts" if has_sf else ""
            if has_model_scope:
                sf_select += ", i.model_scope"
            bm25_sql = _bm25_expr(cols)
            kind_placeholders = ", ".join("?" for _ in kinds)
            exact_code_boost_sql = ""
            exact_code_boost_params: list[str] = []
            if exact_boost_codes:
                ec_placeholders = ", ".join("?" for _ in exact_boost_codes)
                exact_code_boost_sql = f" - CASE WHEN lower(trim(i.code)) IN ({ec_placeholders}) THEN 10.0 ELSE 0.0 END"
                exact_code_boost_params = exact_boost_codes
            if has_sf:
                sf_rich_cond = (
                    "(i.structured_facts LIKE '%\"default_value\"%' "
                    "OR i.structured_facts LIKE '%\"setting_range\"%' "
                    "OR i.structured_facts LIKE '%\"enum_values\"%' "
                    "OR i.structured_facts LIKE '%\"fault_values_r0949\"%' "
                    "OR i.structured_facts LIKE '%\"trigger_tags\"%' "
                    "OR i.structured_facts LIKE '%\"param_conditions\"%' "
                    "OR i.structured_facts LIKE '%\"module_offset_formula\"%' "
                    "OR i.structured_facts LIKE '%\"affected_component\"%' "
                    "OR i.structured_facts LIKE '%\"derating_rule\"%' "
                    "OR i.structured_facts LIKE '%\"formula\"%' "
                    "OR i.structured_facts LIKE '%\"value\"%')"
                )
                sf_concrete_def_cond = (
                    "(i.structured_facts LIKE '%\"default_value\"%' "
                    'AND lower(i.structured_facts) NOT LIKE \'%"default_value": "model dependent"%\')'
                )
                sf_nonempty_cond = (
                    "(nullif(trim(coalesce(i.structured_facts, '')), '') IS NOT NULL "
                    "AND trim(i.structured_facts) != '{}')"
                )
                fts_rank_expr = (
                    f"({bm25_sql}"
                    f"{exact_code_boost_sql}"
                    f" - CASE WHEN {manifest_model_sql} THEN 1.5 ELSE 0.0 END"
                    f" - CASE WHEN {sf_rich_cond} THEN 4.0 WHEN {sf_nonempty_cond} THEN 1.0 ELSE 0.0 END"
                    f" - CASE WHEN {sf_concrete_def_cond} THEN 1.5 ELSE 0.0 END)"
                )
                exact_rich_order = (
                    f"CASE WHEN {manifest_model_sql} THEN 0 ELSE 1 END, "
                    f"CASE WHEN {sf_concrete_def_cond} THEN 0 WHEN {sf_rich_cond} THEN 1 "
                    f"WHEN {sf_nonempty_cond} THEN 2 ELSE 3 END, "
                )
            else:
                fts_rank_expr = (
                    f"({bm25_sql}"
                    f"{exact_code_boost_sql}"
                    f" - CASE WHEN {manifest_model_sql} THEN 1.5 ELSE 0.0 END)"
                )
                exact_rich_order = f"CASE WHEN {manifest_model_sql} THEN 0 ELSE 1 END, "

            def _exec_struct_passes(
                active_model_sql: str,
                active_model_params: Sequence[str],
                *,
                extra_doc_ids: Sequence[str] | None = None,
                active_tokens: list[str] | None = None,
            ) -> list[sqlite3.Row]:
                doc_filter_sql = "1 = 1"
                doc_filter_params: list[str] = []
                if extra_doc_ids:
                    doc_filter_sql = f"i.doc_id IN ({', '.join('?' for _ in extra_doc_ids)})"
                    doc_filter_params = list(extra_doc_ids)

                sql = f"""
                    SELECT i.doc_id, i.manufacturer, i.series, i.kind, i.code, i.title,
                           i.body, i.pdf_page, i.printed_page, i.excerpt,
                           i.provenance_tier, m.trust_tier{sf_select}
                    FROM pack_items_fts
                    JOIN pack_items AS i ON i.id = pack_items_fts.rowid
                    JOIN pack_manifests AS m ON m.doc_id = i.doc_id
                    WHERE pack_items_fts MATCH ?
                      AND upper(i.doc_id) NOT IN ({quarantine_ph})
                      AND i.kind IN ({kind_placeholders})
                      AND (? = '' OR instr(' ' || replace(replace(lower(i.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0)
                      AND {err_num_sql}
                      AND {mfg_sql}
                      AND {active_model_sql}
                      AND {doc_filter_sql}
                    ORDER BY
                      CASE WHEN i.provenance_tier = 'manual_cited' AND
                        (nullif(trim(i.printed_page), '') IS NOT NULL
                         OR nullif(trim(i.pdf_page), '') IS NOT NULL)
                        THEN 0 ELSE 1 END,
                      {fts_rank_expr}, i.id
                    LIMIT ?
                """

                base_toks = active_tokens if active_tokens is not None else tokens

                def _run_fts(
                    *,
                    include_body: bool,
                    fts_tokens: list[str] | None = None,
                    operator: str = "AND",
                ) -> list[sqlite3.Row]:
                    toks = fts_tokens if fts_tokens is not None else base_toks
                    if not toks:
                        return []
                    fts_expr = _build_fts_expr(
                        toks, cols, include_body=include_body, operator=operator
                    )
                    params: list[Any] = [
                        fts_expr,
                        *quarantine_params,
                        *kinds,
                        code_norm,
                        code_norm,
                        *err_num_params,
                        *mfg_params,
                        *active_model_params,
                        *doc_filter_params,
                        *exact_code_boost_params,
                        *manifest_model_params,
                        sql_fetch_limit,
                    ]
                    return conn.execute(sql, params).fetchall()

                # Pass 1: Precision FTS5 on metadata + code + title + Rosetta concepts + structured_facts
                found_rows = _run_fts(include_body=False)
                # Pass 2: Full-row FTS5
                if not found_rows:
                    found_rows = _run_fts(include_body=True)
                # Pass 3: Exact code + strict manufacturer/model token lookup
                if not found_rows and code_norm:
                    exact_sql = f"""
                        SELECT i.doc_id, i.manufacturer, i.series, i.kind, i.code, i.title,
                               i.body, i.pdf_page, i.printed_page, i.excerpt,
                               i.provenance_tier, m.trust_tier{sf_select}
                        FROM pack_items AS i
                        JOIN pack_manifests AS m ON m.doc_id = i.doc_id
                        WHERE upper(i.doc_id) NOT IN ({quarantine_ph})
                          AND i.kind IN ({kind_placeholders})
                          AND instr(' ' || replace(replace(lower(i.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0
                          AND {mfg_sql}
                          AND {active_model_sql}
                          AND {doc_filter_sql}
                        ORDER BY
                          CASE WHEN lower(trim(i.code)) = ? THEN 0 ELSE 1 END,
                          CASE WHEN i.provenance_tier = 'manual_cited' AND
                            (nullif(trim(i.printed_page), '') IS NOT NULL
                             OR nullif(trim(i.pdf_page), '') IS NOT NULL)
                            THEN 0 ELSE 1 END,
                          {exact_rich_order}
                          i.id
                        LIMIT ?
                    """
                    found_rows = conn.execute(
                        exact_sql,
                        [
                            *quarantine_params,
                            *kinds,
                            code_norm,
                            *mfg_params,
                            *active_model_params,
                            *doc_filter_params,
                            code_norm,
                            *manifest_model_params,
                            sql_fetch_limit,
                        ],
                    ).fetchall()
                # Pass 4: Core tokens (strip filler/brand words)
                if not found_rows:
                    core_tokens = [
                        t
                        for t in base_toks
                        if t not in _SERIES_FILLER_TOKENS and t not in _MFG_NAME_TOKENS
                    ]
                    if core_tokens and core_tokens != base_toks:
                        found_rows = _run_fts(include_body=False, fts_tokens=core_tokens)
                        if not found_rows:
                            found_rows = _run_fts(include_body=True, fts_tokens=core_tokens)
                # Pass 5: Ranked OR-fallback strictly constrained by manufacturer and/or model/series
                if not found_rows and (raw_mfg or sql_model.strip() or extra_doc_ids):
                    explicit_codes = explicit_query_codes
                    skip_or_for_missing_code = _is_solely_explicit_code(query)
                    if not skip_or_for_missing_code and explicit_codes:
                        for ec in explicit_codes:
                            ec_low = ec.lower()
                            ec_esc = _escape_like(ec_low)
                            check_sf = has_sf and not ec_low.isdigit()
                            sf_check = (
                                "OR lower(i.structured_facts) LIKE ? ESCAPE '\\'"
                                if check_sf
                                else ""
                            )
                            ec_params: list[Any] = [
                                *quarantine_params,
                                *kinds,
                                *mfg_params,
                                *active_model_params,
                                *doc_filter_params,
                                ec_low,
                                ec_low,
                            ]
                            if check_sf:
                                ec_params.append(f"%{ec_esc}%")
                            found_ec = conn.execute(
                                f"""
                                SELECT 1 FROM pack_items AS i
                                WHERE upper(i.doc_id) NOT IN ({quarantine_ph})
                                  AND i.kind IN ({kind_placeholders})
                                  AND {mfg_sql}
                                  AND {active_model_sql}
                                  AND {doc_filter_sql}
                                  AND (
                                    instr(' ' || replace(replace(lower(i.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0
                                    OR lower(trim(i.code)) = ?
                                    {sf_check}
                                  )
                                LIMIT 1
                                """,
                                ec_params,
                            ).fetchone()
                            if found_ec is None:
                                skip_or_for_missing_code = True
                                break
                    if not skip_or_for_missing_code:
                        equip_tokens = set(_tokenize(f"{raw_mfg} {sql_model}"))
                        query_tokens = _tokenize(f"{code} {query}")
                        or_tokens = [
                            t
                            for t in query_tokens
                            if t not in equip_tokens
                            and t not in _SERIES_FILLER_TOKENS
                            and t not in _MFG_NAME_TOKENS
                            and t not in _OR_FALLBACK_NOISE_WORDS
                            and not (len(t) == 1 and not t.isdigit())
                        ]
                        if len(or_tokens) >= 2 or (len(or_tokens) == 1 and len(base_toks) >= 2):
                            found_rows = _run_fts(
                                include_body=False, fts_tokens=or_tokens, operator="OR"
                            )
                            if not found_rows and not external:
                                found_rows = _run_fts(
                                    include_body=True, fts_tokens=or_tokens, operator="OR"
                                )
                return found_rows

            rows = _exec_struct_passes(model_sql, model_params)
            requested_model = (
                raw_model or explicit_raw_model or identity.exact_catalog_model or identity.series
            )
            effective_mfg_str = "" if explicit_raw_mfg else (raw_mfg or identity.manufacturer or "")
            struct_scope = (
                "unscoped"
                if (not effective_mfg_str and not explicit_raw_mfg and not requested_model)
                else "tier1_exact_metadata"
            )
            tier2_struct_bypass = False

            # Tier 2 Soft Fallback on structured SQLite when Tier 1 returned 0 rows for an
            # indexed manufacturer's non-VFD catalog SKU (hard-blocked for rival drive/PLC series).
            if (
                not rows
                and requested_model
                and effective_mfg_str
                and _is_known_manufacturer(effective_mfg_str)
                and not explicit_raw_mfg
            ):
                mfg_aliases = _manufacturer_aliases(effective_mfg_str)
                m_rows = conn.execute(
                    f"""
                    SELECT doc_id, manufacturer, series
                    FROM pack_manifests
                    WHERE upper(doc_id) NOT IN ({quarantine_ph})
                    """,
                    quarantine_params,
                ).fetchall()
                mfg_manifests: dict[str, dict[str, str]] = {}
                for mr in m_rows:
                    did = str(mr["doc_id"] or "")
                    if not did or is_quarantined_doc(did):
                        continue
                    m_blob = " ".join(
                        _TOKEN_RE.findall(
                            f"{mr['manufacturer'] or ''} {mr['series'] or ''} {did.replace('_', ' ').replace('-', ' ')}".lower()
                        )
                    )
                    if any(tokens_match_exact_boundary(m_blob, alias) for alias in mfg_aliases):
                        mfg_manifests[did] = {
                            "doc_id": did,
                            "manufacturer": str(mr["manufacturer"] or ""),
                            "series": str(mr["series"] or ""),
                        }

                if not mfg_manifests:
                    struct_scope = "tier1_model_not_in_library"
                else:
                    distinct_series = _extract_distinct_series_tokens(
                        requested_model, manufacturer=effective_mfg_str
                    )
                    cand_docs = dict(mfg_manifests)
                    blocked_by_tier1 = False
                    if distinct_series:
                        series_matched: dict[str, dict[str, str]] = {}
                        for did, meta in mfg_manifests.items():
                            known_mfg, known_ser = _RAG_DOC_META.get(did, ("", ""))
                            blob = (
                                f"{did} {did.replace('_', ' ').replace('-', ' ')} "
                                f"{meta['manufacturer']} {meta['series']} {known_mfg} {known_ser}"
                            )
                            if all(
                                _distinct_series_matches_doc_blob(ds, blob)
                                for ds in distinct_series
                            ):
                                series_matched[did] = meta
                        if not series_matched:
                            blocked_by_tier1 = True
                            struct_scope = "tier1_model_not_in_library"
                        else:
                            cand_docs = series_matched

                    if not blocked_by_tier1:
                        sku_probes = _extract_sku_probe_tokens(
                            requested_model, manufacturer=effective_mfg_str
                        )
                        tier2_doc_ids: list[str] = []
                        tier2_scope_label = "tier1_model_not_in_library"
                        if sku_probes:
                            cand_ids = sorted(cand_docs.keys())
                            c_ph = ",".join("?" for _ in cand_ids)
                            doc_probe_hits: dict[str, set[str]] = {}
                            doc_hit_counts: dict[str, int] = {}
                            for probe in sku_probes[:8]:
                                cp = probe.replace('"', "").strip()
                                if not cp:
                                    continue
                                try:
                                    p_rows = conn.execute(
                                        f"""
                                        SELECT i.doc_id, i.code, i.title, i.body{", i.structured_facts" if has_sf else ""}
                                        FROM pack_items_fts
                                        JOIN pack_items AS i ON i.id = pack_items_fts.rowid
                                        WHERE pack_items_fts MATCH ?
                                          AND upper(i.doc_id) NOT IN ({quarantine_ph})
                                          AND i.doc_id IN ({c_ph})
                                          AND i.kind IN ({kind_placeholders})
                                        LIMIT 40
                                        """,
                                        [f'"{cp}"', *quarantine_params, *cand_ids, *kinds],
                                    ).fetchall()
                                except sqlite3.Error:
                                    continue
                                for pr in p_rows:
                                    did = str(pr["doc_id"] or "")
                                    if not did or is_quarantined_doc(did):
                                        continue
                                    sf_txt = pr["structured_facts"] if has_sf else ""
                                    hay = f"{pr['code'] or ''} {pr['title'] or ''} {pr['body'] or ''} {sf_txt or ''}"
                                    if tokens_match_exact_boundary(hay, probe):
                                        doc_probe_hits.setdefault(did, set()).add(probe.lower())
                                        doc_hit_counts[did] = doc_hit_counts.get(did, 0) + 1
                            if doc_probe_hits:
                                max_p = max(len(v) for v in doc_probe_hits.values())
                                top_d = [d for d, ps in doc_probe_hits.items() if len(ps) == max_p]
                                max_c = max(doc_hit_counts[d] for d in top_d)
                                if max_c >= 10:
                                    min_k = max(2, int(max_c * 0.05))
                                    top_d = [d for d in top_d if doc_hit_counts[d] >= min_k]
                                tier2_doc_ids = sorted(top_d)
                                tier2_scope_label = "tier2_manufacturer_pdf_verified"
                            else:
                                fam_d = [
                                    did
                                    for did, meta in cand_docs.items()
                                    if _match_model_scope_family_or_range(
                                        sku_probes, requested_model, did, meta
                                    )
                                ]
                                if fam_d:
                                    tier2_doc_ids = sorted(fam_d)
                                    tier2_scope_label = "tier2_manufacturer_family_verified"

                        if tier2_doc_ids:
                            q_only_toks = _tokenize(f"{code} {query}")
                            t2_rows = _exec_struct_passes(
                                "1 = 1",
                                [],
                                extra_doc_ids=tier2_doc_ids,
                                active_tokens=q_only_toks or tokens,
                            )
                            if t2_rows:
                                rows = t2_rows
                                struct_scope = tier2_scope_label
                                tier2_struct_bypass = True
                            else:
                                struct_scope = tier2_scope_label
                        else:
                            struct_scope = "tier1_model_not_in_library"
            elif not rows and explicit_raw_mfg:
                mfg_exists_in_pack = False
                try:
                    mfg_check = conn.execute(
                        f"""
                        SELECT 1 FROM pack_items AS i
                        WHERE upper(i.doc_id) NOT IN ({quarantine_ph})
                          AND lower(i.manufacturer) LIKE ?
                        LIMIT 1
                        """,
                        [*quarantine_params, f"%{explicit_raw_mfg.lower()}%"],
                    ).fetchone()
                    mfg_exists_in_pack = mfg_check is not None
                except sqlite3.Error:
                    pass
                struct_scope = (
                    "tier1_model_not_in_library"
                    if (mfg_exists_in_pack and requested_model)
                    else "tier1_manufacturer_not_in_library"
                )
            elif not rows and requested_model:
                try:
                    chk_model_sql, chk_model_params = (
                        (model_sql, model_params)
                        if sql_model.strip()
                        else _build_series_sql_clause(
                            "i.series || ' ' || i.doc_id", requested_model
                        )
                    )
                    m_check = conn.execute(
                        f"""
                        SELECT 1 FROM pack_items AS i
                        WHERE upper(i.doc_id) NOT IN ({quarantine_ph})
                          AND {mfg_sql}
                          AND {chk_model_sql}
                        LIMIT 1
                        """,
                        [*quarantine_params, *mfg_params, *chk_model_params],
                    ).fetchone()
                    if m_check is None:
                        struct_scope = "tier1_model_not_in_library"
                except sqlite3.Error:
                    pass

            return rows, None, struct_scope, tier2_struct_bypass
        except sqlite3.Error as exc:
            logger.warning("OEM pack database query failed: %s", exc)
            err = (
                "OEM pack database query failed"
                if external
                else f"OEM pack database query failed: {exc}"
            )
            return None, err, "", False
        finally:
            conn.close()

    def _rows_to_isolated_hits(
        raw_rows: Sequence[sqlite3.Row],
        *,
        skip_explicit_model_header_check: bool = False,
    ) -> list[dict[str, Any]]:
        core_q = [
            t
            for t in _tokenize(f"{code} {query}")
            if t not in _SERIES_FILLER_TOKENS and t not in _MFG_NAME_TOKENS
        ]
        candidates: list[dict[str, Any]] = []
        for idx, r in enumerate(raw_rows):
            doc_id_str = str(r["doc_id"] or "")
            if is_quarantined_doc(doc_id_str):
                continue
            if explicit_raw_mfg:
                mfg_blob = f"{r['manufacturer'] or ''} {r['series'] or ''} {doc_id_str}"
                if not _explicit_mfg_matches_blob(explicit_raw_mfg, mfg_blob):
                    continue
            if explicit_raw_model and not skip_explicit_model_header_check:
                row_keys = set(r.keys())
                mod_blob = (
                    f"{doc_id_str} {doc_id_str.replace('_', ' ').replace('-', ' ')} "
                    f"{r['series'] or ''} {r['model_scope'] if 'model_scope' in row_keys else ''} "
                    f"{r['title'] or ''}"
                )
                if not _explicit_model_matches_blob(
                    explicit_raw_model,
                    mod_blob,
                    manufacturer=identity.manufacturer or raw_mfg,
                ):
                    continue
            hit = _format_hit(r, external=external)
            rank_decay = 1.0 / (1.0 + 0.12 * idx)
            row_blob = (
                f"{hit.get('code', '')} {hit.get('title', '')} "
                f"{r['body'] or ''} {json.dumps(hit.get('structured_facts') or {})}"
            )
            overlap = _token_overlap_ratio(core_q, row_blob)
            hit["_rank_score"] = 0.35 * rank_decay + 0.45 * overlap
            hit["_overlap"] = overlap
            if identity.exact_catalog_model:
                # Provide full row text solely for exact-catalog isolation checks, then strip before return
                hit["_isolation_content"] = f"{r['body'] or ''} {r['excerpt'] or ''}"
            candidates.append(hit)

        if identity.exact_catalog_model:
            for c in candidates:
                c["content"] = c.pop("_isolation_content", "")
            kept, _rejected = filter_records_for_exact_model(candidates, identity)
            for k in kept:
                k.pop("content", None)
                if k.get("exact_model_matched"):
                    k["_rank_score"] = min(1.0, float(k.get("_rank_score", 0.5)) + 0.15)
            kept.sort(
                key=lambda h: (
                    0 if h.get("exact_model_matched") else 1,
                    -float(h.get("_rank_score", 0.0)),
                )
            )
            return kept[:bounded_limit]
        return candidates[:bounded_limit]

    pdf_hits: list[dict[str, Any]] = []
    fallback_triggered = False
    fallback_reasons: list[str] = []
    struct_scope = ""
    pdf_scope = ""

    if resolved_rag is not None and norm_mode == "parallel":
        with ThreadPoolExecutor(max_workers=2) as pool:
            fut_struct = pool.submit(_run_structured_query)
            fut_pdf = pool.submit(
                _search_pdf_rag_with_scope,
                rag_path=resolved_rag,
                query=query,
                identity=identity,
                manufacturer=raw_mfg,
                model=raw_model,
                code=code,
                limit=bounded_limit,
                external=external,
                explicit_raw_mfg=explicit_raw_mfg,
                explicit_raw_model=explicit_raw_model,
            )
            rows, err_msg, struct_scope, tier2_struct_bypass = fut_struct.result()
            pdf_hits, pdf_scope = fut_pdf.result()
        if rows is None:
            resp_err: dict[str, Any] = {
                "status": "unavailable",
                "error": err_msg or "OEM pack database query failed",
                "safety_notice": safety_notice,
                "hits": [],
                "advisory": advisory,
            }
            if safety_notice_v2 is not None:
                resp_err["safety_notice_v2"] = safety_notice_v2
            return resp_err
        structured_hits = _rows_to_isolated_hits(
            rows, skip_explicit_model_header_check=tier2_struct_bypass
        )
        final_hits = _fuse_hybrid_hits(
            structured_hits, pdf_hits, identity, limit=bounded_limit, external=external
        )
    else:
        rows, err_msg, struct_scope, tier2_struct_bypass = _run_structured_query()
        if rows is None:
            resp_err = {
                "status": "unavailable",
                "error": err_msg or "OEM pack database query failed",
                "safety_notice": safety_notice,
                "hits": [],
                "advisory": advisory,
            }
            if safety_notice_v2 is not None:
                resp_err["safety_notice_v2"] = safety_notice_v2
            return resp_err
        structured_hits = _rows_to_isolated_hits(
            rows, skip_explicit_model_header_check=tier2_struct_bypass
        )

        if resolved_rag is not None:
            core_q = [
                t
                for t in _tokenize(f"{code} {query}")
                if t not in _SERIES_FILLER_TOKENS and t not in _MFG_NAME_TOKENS
            ]
            if not structured_hits:
                fallback_reasons.append("structured_empty")
            else:
                if identity.exact_catalog_model and not any(
                    h.get("exact_model_matched") for h in structured_hits
                ):
                    fallback_reasons.append("missing_exact_catalog_match")
                if core_q:
                    best_ov = max(
                        _token_overlap_ratio(
                            core_q,
                            f"{h.get('code', '')} {h.get('title', '')} {json.dumps(h.get('structured_facts') or {})}",
                        )
                        for h in structured_hits
                    )
                    if best_ov < 0.45:
                        fallback_reasons.append(f"low_token_overlap:{best_ov:.2f}")

            if fallback_reasons:
                fallback_triggered = True
                pdf_hits, pdf_scope = _search_pdf_rag_with_scope(
                    rag_path=resolved_rag,
                    query=query,
                    identity=identity,
                    manufacturer=raw_mfg,
                    model=raw_model,
                    code=code,
                    limit=bounded_limit,
                    external=external,
                    explicit_raw_mfg=explicit_raw_mfg,
                    explicit_raw_model=explicit_raw_model,
                )
                final_hits = _fuse_hybrid_hits(
                    structured_hits, pdf_hits, identity, limit=bounded_limit, external=external
                )
            else:
                final_hits = structured_hits
        else:
            final_hits = structured_hits

    final_hits = [h for h in final_hits if not is_quarantined_doc(str(h.get("doc_id") or ""))]
    hits = _attach_evidence_ids(final_hits)

    # Reconcile Two-Tier scope_resolution across structured and PDF backends
    active_scopes = [s for s in (pdf_scope, struct_scope) if s]
    if hits:
        if "tier2_manufacturer_pdf_verified" in active_scopes and (
            "tier1_exact_metadata" not in active_scopes
            or (pdf_scope == "tier2_manufacturer_pdf_verified" and not structured_hits)
            or (struct_scope == "tier2_manufacturer_pdf_verified" and not pdf_hits)
        ):
            scope_resolution = "tier2_manufacturer_pdf_verified"
        elif "tier2_manufacturer_family_verified" in active_scopes and (
            "tier1_exact_metadata" not in active_scopes
            or (pdf_scope == "tier2_manufacturer_family_verified" and not structured_hits)
            or (struct_scope == "tier2_manufacturer_family_verified" and not pdf_hits)
        ):
            scope_resolution = "tier2_manufacturer_family_verified"
        elif "tier1_exact_metadata" in active_scopes:
            scope_resolution = "tier1_exact_metadata"
        elif active_scopes:
            scope_resolution = active_scopes[0]
        else:
            scope_resolution = "unscoped"
    else:
        if active_scopes and all(s == "tier1_manufacturer_not_in_library" for s in active_scopes):
            scope_resolution = "tier1_manufacturer_not_in_library"
        elif (
            "tier1_exact_metadata" in active_scopes
            or "tier2_manufacturer_pdf_verified" in active_scopes
            or "tier2_manufacturer_family_verified" in active_scopes
        ):
            scope_resolution = next(
                s
                for s in (
                    "tier1_exact_metadata",
                    "tier2_manufacturer_pdf_verified",
                    "tier2_manufacturer_family_verified",
                )
                if s in active_scopes
            )
        elif "tier1_model_not_in_library" in active_scopes:
            scope_resolution = "tier1_model_not_in_library"
        elif explicit_raw_mfg:
            scope_resolution = "tier1_manufacturer_not_in_library"
        elif explicit_raw_model:
            scope_resolution = "tier1_model_not_in_library"
        else:
            scope_resolution = active_scopes[0] if active_scopes else "unscoped"

    payload: dict[str, Any] = {
        "status": "ok" if hits else "not_found",
        "pack_sha256": _pack_sha256(path),
        "safety_notice": safety_notice,
        "hits": hits,
        "scope_resolution": scope_resolution,
        "advisory": advisory,
    }
    if not hits:
        if scope_resolution == "tier1_manufacturer_not_in_library":
            missing_mfg = explicit_raw_mfg or raw_mfg or identity.manufacturer
            payload["identity_status"] = "manufacturer_not_in_library"
            payload["not_found_reason"] = (
                f"Manufacturer {missing_mfg!r} is not indexed in the OEM library. "
                "Do NOT substitute or cite another manufacturer."
            )
        elif scope_resolution == "tier1_model_not_in_library":
            missing_model = (
                raw_model or explicit_raw_model or identity.exact_catalog_model or identity.series
            )
            payload["identity_status"] = "model_not_in_library"
            payload["not_found_reason"] = (
                f"Requested model/series {missing_model!r} is not indexed in the OEM library. "
                "Do NOT substitute or cite pages from a different model series."
            )
    if safety_notice_v2 is not None:
        payload["safety_notice_v2"] = safety_notice_v2
    if resolved_rag is not None:
        payload["retrieval_mode"] = norm_mode
        payload["fallback_triggered"] = fallback_triggered
        payload["fallback_reasons"] = fallback_reasons
        payload["backend_counts"] = {
            "structured_sqlite": len(structured_hits),
            "pdf_fts5": len(pdf_hits),
            "fused_returned": len(hits),
        }
        payload["quarantine_enforced"] = True

    return _attach_server_side_kg_context(
        payload,
        kg_path=resolved_kg,
        series=identity.series or raw_model,
    )


def lookup_oem_fault(
    query: str,
    manufacturer: str = "",
    model: str = "",
    code: str = "",
    limit: int = 5,
    db_path: str | Path | None = None,
    *,
    rag_db_path: str | Path | None | Any = _UNSET,
    retrieval_mode: str = "sequential_fallback",
    kg_db_path: str | Path | None | Any = _UNSET,
) -> dict[str, Any]:
    """Look up cite-verified OEM fault codes and troubleshooting steps (read-only)."""
    return _search_kinds(
        query=query,
        kinds=("fault", "safety_caution", "guide"),
        manufacturer=manufacturer,
        model=model,
        code=code,
        limit=limit,
        db_path=db_path,
        rag_db_path=rag_db_path,
        retrieval_mode=retrieval_mode,
        kg_db_path=kg_db_path,
    )


def lookup_oem_spec(
    query: str,
    manufacturer: str = "",
    model: str = "",
    code: str = "",
    limit: int = 5,
    db_path: str | Path | None = None,
    *,
    rag_db_path: str | Path | None | Any = _UNSET,
    retrieval_mode: str = "sequential_fallback",
    kg_db_path: str | Path | None | Any = _UNSET,
) -> dict[str, Any]:
    """Look up cite-verified OEM technical specs, parameters, and safety cautions (read-only)."""
    return _search_kinds(
        query=query,
        kinds=("spec", "parameter", "safety_caution"),
        manufacturer=manufacturer,
        model=model,
        code=code,
        limit=limit,
        db_path=db_path,
        rag_db_path=rag_db_path,
        retrieval_mode=retrieval_mode,
        kg_db_path=kg_db_path,
    )


def swap_equipment_crosswalk(
    source_model: str,
    target_model: str,
    code: str = "",
    db_path: str | Path | None = None,
    *,
    kg_db_path: str | Path | None | Any = _UNSET,
) -> dict[str, Any]:
    """Map equivalent fault codes and commissioning parameters between two OEM models."""
    external = _is_external_projection()
    advisory = EXTERNAL_ADVISORY if external else ADVISORY

    src = source_model.strip()
    tgt = target_model.strip()
    if not src or not tgt:
        return {
            "status": "not_found",
            "pairs": [],
            "replacement_policy": DEFAULT_REPLACEMENT_WARNING,
            "advisory": advisory,
        }

    verdict, verdict_v2 = screen_safety_terms_v2(
        (src, tgt, code, f"Swap {src} to {tgt} {code}".strip())
    )
    if verdict["action"] == "BLOCK":
        return {
            "status": "safety_stop",
            "safety": verdict,
            "safety_v2": verdict_v2,
            "pairs": [],
            "replacement_policy": DEFAULT_REPLACEMENT_WARNING,
            "advisory": advisory,
        }
    safety_notice = verdict if verdict["action"] == "WARN" else None
    safety_notice_v2 = verdict_v2 if verdict["action"] == "WARN" else None

    path = resolve_pack_db_path(db_path)
    resolved_kg = _resolve_optional_kg_db_path(kg_db_path)
    if path is None:
        resp_unavail: dict[str, Any] = {
            "status": "unavailable",
            "error": (
                "OEM pack database unavailable"
                if external
                else "OEM pack database not configured (set MIRA_OEM_PACK_DB)"
            ),
            "safety_notice": safety_notice,
            "pairs": [],
            "replacement_policy": DEFAULT_REPLACEMENT_WARNING,
            "advisory": advisory,
        }
        if safety_notice_v2 is not None:
            resp_unavail["safety_notice_v2"] = safety_notice_v2
        return resp_unavail

    code_norm = code.strip().lower()
    src_sql, src_params = _build_series_sql_clause("s.series || ' ' || s.doc_id", src)
    tgt_sql, tgt_params = _build_series_sql_clause("t.series || ' ' || t.doc_id", tgt)
    quarantine_params = sorted(QUARANTINED_DOC_IDS)
    quarantine_ph = ",".join("?" for _ in quarantine_params)
    try:
        conn = _open_readonly(path)
    except sqlite3.Error as exc:
        logger.warning("OEM pack database unreadable: %s", exc)
        return {
            "status": "unavailable",
            "error": (
                "OEM pack database unreadable"
                if external
                else f"OEM pack database unreadable: {exc}"
            ),
            "safety_notice": safety_notice,
            "pairs": [],
            "replacement_policy": DEFAULT_REPLACEMENT_WARNING,
            "advisory": advisory,
        }
    try:
        item_cols = _table_columns(conn, "pack_items")
        has_sf = "structured_facts" in item_cols
        sf_join = (
            """
            LEFT JOIN pack_items AS si ON si.id = s.item_id
            LEFT JOIN pack_items AS ti ON ti.id = t.item_id
            """
            if has_sf
            else ""
        )
        sf_cols = (
            ", si.structured_facts AS source_structured_facts, ti.structured_facts AS target_structured_facts"
            if has_sf
            else ""
        )
        sf_out = ", source_structured_facts, target_structured_facts" if has_sf else ""
        rows = conn.execute(
            f"""
            WITH mappings AS (
              SELECT c.concept_id, c.kind, c.label,
                     s.doc_id AS source_doc_id, s.series AS source_series,
                     s.code AS source_code, s.title AS source_title,
                     s.page_ref AS source_page, s.excerpt AS source_excerpt,
                     t.doc_id AS target_doc_id, t.series AS target_series,
                     t.code AS target_code, t.title AS target_title,
                     t.page_ref AS target_page, t.excerpt AS target_excerpt{sf_cols},
                     row_number() OVER (
                       PARTITION BY c.concept_id, lower(trim(s.code)), lower(trim(t.code))
                       ORDER BY
                         CASE WHEN nullif(trim(s.page_ref), '') IS NOT NULL
                               AND nullif(trim(t.page_ref), '') IS NOT NULL
                              THEN 0 ELSE 1 END,
                         s.id, t.id
                     ) AS rk
              FROM concept_mappings AS s
              JOIN concept_mappings AS t ON t.concept_id = s.concept_id
              JOIN canonical_concepts AS c ON c.concept_id = s.concept_id
              {sf_join}
              WHERE {src_sql}
                AND {tgt_sql}
                AND s.doc_id != t.doc_id
                AND upper(s.doc_id) NOT IN ({quarantine_ph})
                AND upper(t.doc_id) NOT IN ({quarantine_ph})
                AND (
                  ? = ''
                  OR instr(' ' || replace(replace(lower(s.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0
                  OR instr(' ' || replace(replace(lower(t.code), ',', ' '), '/', ' ') || ' ', ' ' || ? || ' ') > 0
                )
            )
            SELECT concept_id, kind, label,
                   source_doc_id, source_series, source_code, source_title, source_page, source_excerpt,
                   target_doc_id, target_series, target_code, target_title, target_page, target_excerpt{sf_out}
            FROM mappings
            WHERE rk = 1
            ORDER BY kind, label, source_code, target_code
            LIMIT 50
            """,
            (
                *src_params,
                *tgt_params,
                *quarantine_params,
                *quarantine_params,
                code_norm,
                code_norm,
                code_norm,
            ),
        ).fetchall()
    except sqlite3.Error as exc:
        logger.warning("OEM pack database query failed: %s", exc)
        return {
            "status": "unavailable",
            "error": (
                "OEM pack database query failed"
                if external
                else f"OEM pack database query failed: {exc}"
            ),
            "safety_notice": safety_notice,
            "pairs": [],
            "replacement_policy": DEFAULT_REPLACEMENT_WARNING,
            "advisory": advisory,
        }
    finally:
        conn.close()

    src_ident = parse_equipment_identity(src, model=src)
    tgt_ident = parse_equipment_identity(tgt, model=tgt)
    pairs: list[dict[str, Any]] = []
    eid_counter = 1
    for r in rows:
        src_doc = str(r["source_doc_id"] or "")
        tgt_doc = str(r["target_doc_id"] or "")
        if is_quarantined_doc(src_doc) or is_quarantined_doc(tgt_doc):
            continue
        src_blob = (
            f"{r['source_series'] or ''} {src_doc} {src_doc.replace('_', ' ').replace('-', ' ')}"
        )
        tgt_blob = (
            f"{r['target_series'] or ''} {tgt_doc} {tgt_doc.replace('_', ' ').replace('-', ' ')}"
        )
        if src_ident.series == "G120" and tokens_match_exact_boundary(src_blob, "G120C"):
            continue
        if tgt_ident.series == "G120" and tokens_match_exact_boundary(tgt_blob, "G120C"):
            continue
        if src_ident.series == "GS2" and tokens_match_exact_boundary(src_blob, "GS20"):
            continue
        if tgt_ident.series == "GS2" and tokens_match_exact_boundary(tgt_blob, "GS20"):
            continue
        if (
            not src_ident.series
            and not src_ident.exact_catalog_model
            and not _explicit_model_matches_blob(src, src_blob)
        ):
            continue
        if (
            not tgt_ident.series
            and not tgt_ident.exact_catalog_model
            and not _explicit_model_matches_blob(tgt, tgt_blob)
        ):
            continue
        pair = _format_pair(r, external=external)
        pair["source_evidence_id"] = f"E{eid_counter}"
        eid_counter += 1
        pair["target_evidence_id"] = f"E{eid_counter}"
        eid_counter += 1
        pairs.append(pair)

    payload: dict[str, Any] = {
        "status": "ok" if pairs else "not_found",
        "pack_sha256": _pack_sha256(path),
        "safety_notice": safety_notice,
        "pairs": pairs,
        "replacement_policy": DEFAULT_REPLACEMENT_WARNING,
        "advisory": advisory,
    }
    if safety_notice_v2 is not None:
        payload["safety_notice_v2"] = safety_notice_v2

    return _attach_server_side_kg_context(
        payload,
        kg_path=resolved_kg,
        series=src,
    )
