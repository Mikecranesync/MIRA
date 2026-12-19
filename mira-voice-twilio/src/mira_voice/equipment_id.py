"""Conversational equipment identification (BD-4, ADR-0040).

Progressively extracts canonical vendor, model, catalog number, and fault codes
from technician utterances without ever blocking immediate safe help. Tracks
physical unit confirmation and explicit disambiguation exits (2-drive cabinets,
spare/standby units, unreadable nameplates).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field, replace
from enum import Enum
from typing import Optional


class PhysicalUnitStatus(str, Enum):
    """Confirmation state for the physical unit being serviced."""

    UNCONFIRMED = "unconfirmed"
    CONFIRMED = "confirmed"
    AMBIGUOUS_MULTIPLE_UNITS = "ambiguous_multiple_units"
    SPARE_OR_STANDBY = "spare_or_standby"
    UNREADABLE_LABEL = "unreadable_label"


@dataclass(frozen=True)
class PhysicalUnitConfirmation:
    """Tracks whether the technician has confirmed the exact physical unit."""

    status: PhysicalUnitStatus = PhysicalUnitStatus.UNCONFIRMED
    physical_unit: Optional[str] = None
    asset_instance_id: Optional[str] = None
    confirmed_by_technician: bool = False
    exit_reason: Optional[str] = None

    @property
    def is_confirmed(self) -> bool:
        return (
            self.status == PhysicalUnitStatus.CONFIRMED
            and self.confirmed_by_technician
            and bool(self.physical_unit and self.physical_unit.strip())
        )


@dataclass(frozen=True)
class EquipmentIdentity:
    """Progressive equipment identity state (BD-4).

    `immediate_safe_help_allowed` remains True even when vendor, model, or
    physical unit are not yet known (ADR-0040: help never waits on setup).
    """

    vendor: Optional[str] = None
    model: Optional[str] = None
    catalog_number: Optional[str] = None
    fault_codes: tuple[str, ...] = ()
    unit_confirmation: PhysicalUnitConfirmation = field(default_factory=PhysicalUnitConfirmation)
    immediate_safe_help_allowed: bool = True

    @property
    def primary_fault_code(self) -> Optional[str]:
        return self.fault_codes[0] if self.fault_codes else None

    @property
    def is_equipment_complete(self) -> bool:
        return bool(self.vendor and self.model)

    @property
    def is_physically_confirmed(self) -> bool:
        return self.unit_confirmation.is_confirmed

    @property
    def can_make_equipment_specific_claims(self) -> bool:
        return self.is_equipment_complete and self.is_physically_confirmed


_VENDOR_ALIASES: dict[str, str] = {
    "abb": "ABB",
    "asea brown boveri": "ABB",
    "ab": "Allen-Bradley",
    "a-b": "Allen-Bradley",
    "allen bradley": "Allen-Bradley",
    "allen-bradley": "Allen-Bradley",
    "rockwell": "Allen-Bradley",
    "rockwell automation": "Allen-Bradley",
    "siemens": "Siemens",
    "schneider": "Schneider Electric",
    "schneider electric": "Schneider Electric",
    "telemecanique": "Schneider Electric",
    "square d": "Schneider Electric",
    "danfoss": "Danfoss",
    "yaskawa": "Yaskawa",
    "mitsubishi": "Mitsubishi",
    "mitsubishi electric": "Mitsubishi",
    "sew": "SEW-Eurodrive",
    "sew eurodrive": "SEW-Eurodrive",
    "sew-eurodrive": "SEW-Eurodrive",
    "eaton": "Eaton",
    "cutler hammer": "Eaton",
    "cutler-hammer": "Eaton",
    "weg": "WEG",
    "lenze": "Lenze",
    "delta": "Delta",
    "delta electronics": "Delta",
    "fuji": "Fuji Electric",
    "fuji electric": "Fuji Electric",
    "hitachi": "Hitachi",
    "omron": "Omron",
    "nidec": "Nidec",
    "control techniques": "Nidec",
}

# Ordered model-family patterns -> (canonical_vendor, formatter)
_MODEL_PATTERNS: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (
        re.compile(r"\b(?:power\s*flex|pf)[-\s]*(4|40|400|523|525|527|70|700|753|755)\b", re.I),
        "Allen-Bradley",
        "PowerFlex {1}",
    ),
    (
        re.compile(r"\b(ac[shq])[-\s]*(150|310|355|380|480|550|580|800|880)\b", re.I),
        "ABB",
        "{1}{2}",
    ),
    (
        re.compile(r"\b(?:sinamics[-\s]*)?(g120[cx]?|s120|v20|g130|g150)\b", re.I),
        "Siemens",
        "SINAMICS {1}",
    ),
    (
        re.compile(r"\b(?:micromaster|mm)[-\s]*(420|430|440)\b", re.I),
        "Siemens",
        "MICROMASTER {1}",
    ),
    (
        re.compile(
            r"\b(?:altivar|atv)[-\s]*(12|212|312|320|340|61|630|71|930)\b",
            re.I,
        ),
        "Schneider Electric",
        "Altivar {1}",
    ),
    (
        re.compile(r"\b(?:vlt[-\s]*)?fc[-\s]*(51|102|202|301|302)\b", re.I),
        "Danfoss",
        "VLT FC {1}",
    ),
    (
        re.compile(r"\b(ga500|ga700|ga800|a1000|v1000|j1000|l1000)\b", re.I),
        "Yaskawa",
        "{1}",
    ),
    (
        re.compile(r"\bfr[-\s]*(a800|e700|e800|f800|d700)\b", re.I),
        "Mitsubishi",
        "FR-{1}",
    ),
    (
        re.compile(r"\bmovidrive[-\s]*(b|mdx61b)\b", re.I),
        "SEW-Eurodrive",
        "MOVIDRIVE {1}",
    ),
    (
        re.compile(r"\b(cfw500|cfw700|cfw11)\b", re.I),
        "WEG",
        "{1}",
    ),
    (
        re.compile(r"\b(dg1|dc1|da1)\b", re.I),
        "Eaton",
        "PowerXL {1}",
    ),
)

_VENDOR_TEXT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\ballen[-\s]?bradley\b|\brockwell(?:\s+automation)?\b", re.I), "Allen-Bradley"),
    (re.compile(r"\babb\b", re.I), "ABB"),
    (re.compile(r"\bsiemens\b|\bsinamics\b|\bmicromaster\b", re.I), "Siemens"),
    (
        re.compile(r"\bschneider(?:\s+electric)?\b|\baltivar\b|\btelemecanique\b", re.I),
        "Schneider Electric",
    ),
    (re.compile(r"\bdanfoss\b|\bvlt\b", re.I), "Danfoss"),
    (re.compile(r"\byaskawa\b", re.I), "Yaskawa"),
    (re.compile(r"\bmitsubishi(?:\s+electric)?\b", re.I), "Mitsubishi"),
    (re.compile(r"\bsew[-\s]?eurodrive\b|\bmovidrive\b", re.I), "SEW-Eurodrive"),
    (re.compile(r"\beaton\b|\bcutler[-\s]?hammer\b", re.I), "Eaton"),
    (re.compile(r"\bweg\b", re.I), "WEG"),
    (re.compile(r"\blenze\b", re.I), "Lenze"),
    (re.compile(r"\bdelta(?:\s+electronics)?\b", re.I), "Delta"),
    (re.compile(r"\bfuji(?:\s+electric)?\b", re.I), "Fuji Electric"),
    (re.compile(r"\bhitachi\b", re.I), "Hitachi"),
    (re.compile(r"\bomron\b", re.I), "Omron"),
    (re.compile(r"\bnidec\b|\bcontrol\s+techniques\b", re.I), "Nidec"),
)

_CATALOG_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Allen-Bradley PowerFlex catalog e.g. 25B-D010N104
    re.compile(r"\b(25[A-C]-[A-Z]\d{3}[A-Z]\d{3})\b", re.I),
    # Siemens SINAMICS MLFB e.g. 6SL3210-1PE21-8UL0
    re.compile(r"\b(6SL\d{4}-[A-Z0-9]{5}-[A-Z0-9]{4})\b", re.I),
    # ABB type code e.g. ACS150-03E-04A7-4
    re.compile(r"\b(AC[SHQ]\d{3}-\d{2}[A-Z]-\d{2}A\d-\d)\b", re.I),
    # Schneider Altivar catalog e.g. ATV320U22N4C
    re.compile(r"\b(ATV\d{3}[A-Z]\d{2}[A-Z0-9]{2,5})\b", re.I),
)

# Fault code extractors
_EXPLICIT_FAULT_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Mitsubishi E.OC1 / E.OV1 / E.THM / E.UVT
    re.compile(r"\b(E\.[A-Z]{2,4}\d?)\b", re.I),
    # Standard F-codes / A-codes / W-codes: F0001, F004, F4, F30001, A0501, W14
    re.compile(r"\b([FAW]\d{1,5})\b"),
    # Lowercase f0001 / f004 when explicitly preceded by fault/code/alarm/trip/error/shows
    re.compile(
        r"\b(?:fault|code|alarm|trip(?:ped)?|error|shows?|showing|display(?:s|ing)?)\s+"
        r"([faw]\d{1,5})\b",
        re.I,
    ),
    # Schneider Altivar 3-4 letter fault codes (OCF, OBF, OHF, OLF, OPF1, OSF, SCF1, USF, SLF, INF)
    re.compile(r"\b(OCF|OBF|OHF|OLF|OPF[12]?|OSF|SCF[1-5]?|USF|SLF[1-3]?|INF[1-9]?)\b"),
    # Numeric fault/alarm after keyword e.g. "fault 4", "fault 0004", "alarm 14"
    re.compile(r"\b(fault|alarm|warning)\s+#?(\d{1,5})\b", re.I),
    # Yaskawa short codes when paired with fault/code/trip/display context
    re.compile(
        r"\b(?:fault|code|alarm|trip(?:ped)?|shows?|showing|display(?:s|ing)?)\s+"
        r"(OC|OV|UV[1-3]?|OH[1-4]?|OL[1-4]?|GF|EF[0-8]?|PF|LF)\b",
        re.I,
    ),
)

# Physical unit exit detectors (2-drive ambiguity, spare unit, unreadable nameplate)
_TWO_DRIVE_PATTERN = re.compile(
    r"\b(?:"
    r"(?:two|2|multiple|pair of|both)\s+(?:identical\s+)?(?:drives?|vfds?|inverters?|units?)|"
    r"side\s+by\s+side|"
    r"(?:not\s+sure|don'?t\s+know|can'?t\s+tell)\s+which\s+(?:drive|vfd|unit)|"
    r"drive\s*(?:1|a)\s+or\s+drive\s*(?:2|b)"
    r")\b",
    re.I,
)

_SPARE_UNIT_PATTERN = re.compile(
    r"\b(?:"
    r"spare\s+(?:drive|vfd|unit|motor)|"
    r"(?:on|from)\s+the\s+shelf|"
    r"standby\s+(?:drive|vfd|unit)|"
    r"backup\s+(?:drive|vfd|unit)|"
    r"pulled\s+from\s+(?:stores|crib|stock)|"
    r"not\s+the\s+(?:running|active|faulted)\s+(?:drive|unit)"
    r")\b",
    re.I,
)

_UNREADABLE_LABEL_PATTERN = re.compile(
    r"\b(?:"
    r"(?:label|nameplate|tag|sticker|plate)\s+(?:is\s+)?(?:unreadable|illegible|scratched(?:\s+off)?|"
    r"painted\s+over|faded|missing|gone|worn\s+off|damaged)|"
    r"(?:can'?t|cannot|unable\s+to)\s+read\s+(?:the\s+)?(?:label|nameplate|tag|model|sticker)|"
    r"no\s+(?:nameplate|label|tag)|"
    r"unreadable\s+(?:label|nameplate|tag)"
    r")\b",
    re.I,
)


def canonical_vendor(raw: Optional[str]) -> Optional[str]:
    """Normalize a vendor name or infer canonical vendor from a model string."""
    if not raw or not raw.strip():
        return None
    cleaned = re.sub(r"\s+", " ", raw.strip()).lower()
    if cleaned in _VENDOR_ALIASES:
        return _VENDOR_ALIASES[cleaned]

    for pattern, vendor in _VENDOR_TEXT_PATTERNS:
        if pattern.search(raw):
            return vendor

    for pattern, vendor, _fmt in _MODEL_PATTERNS:
        if pattern.search(raw):
            return vendor

    return raw.strip()


def canonical_model(raw: Optional[str], vendor: Optional[str] = None) -> Optional[str]:
    """Normalize a drive/controller model identifier into canonical form."""
    if not raw or not raw.strip():
        return None
    text = re.sub(r"\s+", " ", raw.strip())
    for pattern, inferred_vendor, fmt in _MODEL_PATTERNS:
        match = pattern.search(text)
        if match:
            if vendor is not None:
                norm_v = canonical_vendor(vendor)
                if norm_v and norm_v != inferred_vendor:
                    # Still format if it matches a known model family
                    pass
            groups = [g.upper() for g in match.groups()]
            if len(groups) == 1:
                return fmt.replace("{1}", groups[0])
            if len(groups) == 2:
                return fmt.replace("{1}", groups[0]).replace("{2}", groups[1])
    return text.upper() if len(text) <= 12 and " " not in text else text


def extract_fault_codes(text: str) -> tuple[str, ...]:
    """Extract normalized industrial fault/alarm codes from technician text."""
    if not text or not text.strip():
        return ()
    found: list[str] = []
    seen: set[str] = set()

    for pattern in _EXPLICIT_FAULT_PATTERNS:
        for match in pattern.finditer(text):
            if match.lastindex == 2:
                prefix_word = match.group(1).lower()
                digits = match.group(2)
                if prefix_word == "alarm":
                    code = f"A{digits}"
                elif prefix_word == "warning":
                    code = f"W{digits}"
                else:
                    code = f"F{digits}"
            else:
                code = match.group(1).upper()

            if code not in seen:
                seen.add(code)
                found.append(code)

    return tuple(found)


def _extract_catalog_number(text: str) -> Optional[str]:
    for pattern in _CATALOG_PATTERNS:
        match = pattern.search(text)
        if match:
            return match.group(1).upper()
    return None


def extract_equipment_identity(
    text: str,
    current: Optional[EquipmentIdentity] = None,
) -> EquipmentIdentity:
    """Progressively update `EquipmentIdentity` from a technician utterance (BD-4).

    Never blocks immediate safe help (`immediate_safe_help_allowed` is always True).
    Detects 2-drive ambiguity, spare/standby units, and unreadable labels and
    downgrades physical unit confirmation to unconfirmed with an explicit exit reason.
    """
    base = current or EquipmentIdentity()
    if not text or not text.strip():
        return base

    vendor = base.vendor
    model = base.model
    catalog_number = base.catalog_number

    # Check model patterns first (they also reliably imply vendor)
    for pattern, inferred_vendor, fmt in _MODEL_PATTERNS:
        match = pattern.search(text)
        if match:
            groups = [g.upper() for g in match.groups()]
            if len(groups) == 1:
                model = fmt.replace("{1}", groups[0])
            elif len(groups) == 2:
                model = fmt.replace("{1}", groups[0]).replace("{2}", groups[1])
            vendor = inferred_vendor
            break

    # Check explicit vendor mentions (only overwrite if a vendor is explicitly stated)
    for pattern, detected_vendor in _VENDOR_TEXT_PATTERNS:
        if pattern.search(text):
            vendor = detected_vendor
            break

    detected_catalog = _extract_catalog_number(text)
    if detected_catalog:
        catalog_number = detected_catalog

    # Merge fault codes in order without duplicates
    new_codes = extract_fault_codes(text)
    merged_codes: list[str] = list(base.fault_codes)
    for code in new_codes:
        if code not in merged_codes:
            merged_codes.append(code)

    # Detect physical-unit disambiguation exits
    unit_conf = base.unit_confirmation
    if _TWO_DRIVE_PATTERN.search(text):
        unit_conf = PhysicalUnitConfirmation(
            status=PhysicalUnitStatus.AMBIGUOUS_MULTIPLE_UNITS,
            physical_unit=None,
            asset_instance_id=None,
            confirmed_by_technician=False,
            exit_reason="multiple_drives_disambiguation_needed",
        )
    elif _SPARE_UNIT_PATTERN.search(text):
        unit_conf = PhysicalUnitConfirmation(
            status=PhysicalUnitStatus.SPARE_OR_STANDBY,
            physical_unit=None,
            asset_instance_id=None,
            confirmed_by_technician=False,
            exit_reason="spare_unit_not_active",
        )
    elif _UNREADABLE_LABEL_PATTERN.search(text):
        unit_conf = PhysicalUnitConfirmation(
            status=PhysicalUnitStatus.UNREADABLE_LABEL,
            physical_unit=None,
            asset_instance_id=None,
            confirmed_by_technician=False,
            exit_reason="unreadable_nameplate",
        )

    return EquipmentIdentity(
        vendor=vendor,
        model=model,
        catalog_number=catalog_number,
        fault_codes=tuple(merged_codes),
        unit_confirmation=unit_conf,
        immediate_safe_help_allowed=True,
    )


def confirm_physical_unit(
    identity: EquipmentIdentity,
    physical_unit: str,
    asset_instance_id: Optional[str] = None,
) -> EquipmentIdentity:
    """Mark the physical unit as explicitly confirmed by the technician."""
    cleaned = physical_unit.strip()
    if not cleaned:
        raise ValueError("physical_unit must be a non-empty string")
    return replace(
        identity,
        unit_confirmation=PhysicalUnitConfirmation(
            status=PhysicalUnitStatus.CONFIRMED,
            physical_unit=cleaned,
            asset_instance_id=asset_instance_id,
            confirmed_by_technician=True,
            exit_reason=None,
        ),
    )


def next_identification_prompt(identity: EquipmentIdentity) -> Optional[str]:
    """Return a concise, non-blocking follow-up question when ID is incomplete."""
    status = identity.unit_confirmation.status
    if status == PhysicalUnitStatus.AMBIGUOUS_MULTIPLE_UNITS:
        return (
            "There are multiple drives in that cabinet. Which physical unit is faulted "
            "(for example, left/right or Drive A/Drive B)?"
        )
    if status == PhysicalUnitStatus.SPARE_OR_STANDBY:
        return (
            "That sounds like a spare or standby unit. Please confirm the physical unit tag "
            "of the active faulted drive before we use model-specific parameters."
        )
    if status == PhysicalUnitStatus.UNREADABLE_LABEL:
        return (
            "Since the nameplate is unreadable, we will stay with safe general checks until "
            "you can confirm the drive model from the HMI, electrical drawing, or CMMS tag."
        )
    if not identity.vendor or not identity.model:
        return (
            "While you do that safe visual check, what brand and model drive is faulted "
            "(if visible from outside the cabinet)?"
        )
    if not identity.is_physically_confirmed:
        return (
            "Please confirm the physical unit location or cabinet tag so I can tie "
            "OEM-specific steps to the exact drive."
        )
    return None
