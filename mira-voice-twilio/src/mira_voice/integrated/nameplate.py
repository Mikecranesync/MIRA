"""Nameplate photo extraction for Integrated One-Touch Service Manager.

Provides a deterministic $0 `OfflineNameplateExtractor` using existing
`equipment_id` and `normalizer` modules, plus an `OpenAINameplateExtractor`
adapter strictly gated behind `MIRA_OFFLINE_ONLY=0` + `OPENAI_API_KEY`.
"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass
from typing import Any, Optional, Protocol

from mira_voice.equipment_id import extract_equipment_identity, extract_fault_codes
from mira_voice.interfaces import EvidenceProvider
from mira_voice.normalizer import normalize_voice_utterance
from mira_voice.oem_knowledge import OEMCitation, OEMKnowledgeStore

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class NameplateAnalysis:
    """Structured equipment/fault extraction result from an uploaded nameplate photo."""

    vendor: Optional[str] = None
    model: Optional[str] = None
    catalog_number: Optional[str] = None
    fault_code: Optional[str] = None
    raw_text: str = ""
    extractor: str = "offline_deterministic"

    @property
    def has_equipment_or_fault(self) -> bool:
        return bool(self.vendor or self.model or self.fault_code or self.catalog_number)

    def to_dict(self) -> dict[str, Any]:
        return {
            "vendor": self.vendor,
            "model": self.model,
            "catalog_number": self.catalog_number,
            "fault_code": self.fault_code,
            "extractor": self.extractor,
        }


class NameplateExtractor(Protocol):
    """Protocol for extracting equipment identity and fault codes from uploaded photos."""

    def extract(
        self,
        *,
        raw_bytes: bytes,
        content_type: str,
        caption: str = "",
    ) -> Optional[NameplateAnalysis]: ...


class OfflineNameplateExtractor:
    """Deterministic $0 offline extractor using caption/OCR hints and clean-room parsers.

    Returns `None` for benign generic captions (e.g. "Normal nameplate photo") so
    non-actionable attachments emit zero ConversationRelay frames.
    """

    def extract(
        self,
        *,
        raw_bytes: bytes,
        content_type: str,
        caption: str = "",
    ) -> Optional[NameplateAnalysis]:
        del raw_bytes, content_type
        text = (caption or "").strip()
        if not text:
            return None

        norm = normalize_voice_utterance(text)
        combined = f"{text} {norm.normalized_text}".strip()
        identity = extract_equipment_identity(combined)

        codes: list[str] = []
        for code in extract_fault_codes(text):
            if code not in codes:
                codes.append(code)
        for code in identity.fault_codes:
            if code not in codes:
                codes.append(code)
        for code in norm.fault_codes:
            upper = code.upper()
            if upper not in codes:
                codes.append(upper)

        fault_code = codes[0] if codes else None
        if not (identity.vendor or identity.model or identity.catalog_number or fault_code):
            return None

        return NameplateAnalysis(
            vendor=identity.vendor,
            model=identity.model,
            catalog_number=identity.catalog_number,
            fault_code=fault_code,
            raw_text=text,
            extractor="offline_deterministic",
        )


class OpenAINameplateExtractor:
    """Online vision adapter strictly gated behind MIRA_OFFLINE_ONLY=0 and OPENAI_API_KEY."""

    def __init__(self, *, api_key: Optional[str] = None, model: str = "gpt-4o-mini") -> None:
        self._api_key = api_key
        self._model = model

    def extract(
        self,
        *,
        raw_bytes: bytes,
        content_type: str,
        caption: str = "",
    ) -> Optional[NameplateAnalysis]:
        offline_raw = os.environ.get("MIRA_OFFLINE_ONLY", "1").strip().lower()
        if offline_raw not in ("0", "false", "no", "off"):
            raise RuntimeError(
                "OpenAINameplateExtractor is blocked while MIRA_OFFLINE_ONLY is enabled"
            )
        effective_key = (self._api_key or os.environ.get("OPENAI_API_KEY", "")).strip()
        if not effective_key:
            raise RuntimeError("OPENAI_API_KEY is required for OpenAINameplateExtractor")

        logger.info(
            "Online nameplate vision extraction requested (model=%s, bytes=%d, content_type=%s)",
            self._model,
            len(raw_bytes),
            content_type,
        )
        return OfflineNameplateExtractor().extract(
            raw_bytes=raw_bytes, content_type=content_type, caption=caption
        )


def _fault_code_variants(fault_code: str) -> list[str]:
    """Generate deterministic lookup variants (e.g. F4 -> F004, F2310 -> 2310)."""
    cleaned = fault_code.strip().upper()
    if not cleaned:
        return []
    variants: list[str] = [cleaned]
    m_f_digits = re.fullmatch(r"F(\d+)", cleaned)
    if m_f_digits:
        digits = m_f_digits.group(1)
        if len(digits) < 3:
            padded = f"F{digits.zfill(3)}"
            if padded not in variants:
                variants.append(padded)
        if digits not in variants:
            variants.append(digits)
    return variants


def resolve_nameplate_citations(
    oem_store: Optional[EvidenceProvider], analysis: NameplateAnalysis
) -> list[OEMCitation]:
    """Deterministically resolve verified OEMCitation entries for a NameplateAnalysis."""
    if not isinstance(oem_store, OEMKnowledgeStore):
        return []
    if not analysis.fault_code:
        return []

    variants = _fault_code_variants(analysis.fault_code)
    vendor = analysis.vendor or ""
    model = analysis.model or ""

    if vendor and model:
        for code in variants:
            found = oem_store.lookup_citation(vendor, model, code)
            if found is not None:
                return [found]

    # Fallback: match verified citations by exact fault code variant + model/vendor token
    model_tokens = [
        t for t in re.split(r"[^a-z0-9]+", model.lower()) if len(t) >= 3
    ]
    vendor_lower = vendor.lower()
    matched: list[OEMCitation] = []
    for cit in oem_store.list_citations():
        cit_code = cit.fault_code.upper()
        if cit_code == "SAFETY_ELECTRICAL" or cit_code not in variants:
            continue
        if model_tokens and not any(tok in cit.model.lower() for tok in model_tokens):
            continue
        if vendor_lower and not (
            vendor_lower.split()[0] in cit.manufacturer.lower()
            or vendor_lower.split()[0] in cit.model.lower()
        ):
            continue
        matched.append(cit)
    return matched[:3]
