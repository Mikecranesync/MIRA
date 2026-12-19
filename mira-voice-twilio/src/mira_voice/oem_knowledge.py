"""Clean-room loader for verified public OEM fault/safety summaries (BD-1 / D7 / AT-07).

Loads ``fixtures/oem_summaries_public.json`` and verifies ``entry_count == 20``
and deterministic ``fixture_manifest_sha256`` against ``fixtures/fixture_manifest.json``.
Zero proprietary monorepo imports, zero external network calls.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional, Union

from mira_voice.equipment_id import canonical_model, canonical_vendor
from mira_voice.interfaces import EvidenceProvider, EvidenceRecord

EXPECTED_ENTRY_COUNT = 20
SCHEMA_VERSION = "1.0.0"
RIGHTS_POLICY = "D7_ORIGINAL_SUMMARY_PLUS_OFFICIAL_LINK"

_REQUIRED_ENTRY_FIELDS: tuple[str, ...] = (
    "entry_id",
    "manufacturer",
    "model",
    "fault_code",
    "record_type",
    "publication_id",
    "revision",
    "page_number",
    "official_public_url",
    "original_cited_summary",
    "safety_notes",
    "non_claims",
)

_PACKAGE_ROOT = Path(__file__).resolve().parent.parent.parent
DEFAULT_SUMMARIES_PATH = _PACKAGE_ROOT / "fixtures" / "oem_summaries_public.json"
DEFAULT_MANIFEST_PATH = _PACKAGE_ROOT / "fixtures" / "fixture_manifest.json"


class OEMKnowledgeIntegrityError(ValueError):
    """Raised when public OEM fixture files fail entry-count or SHA-256 verification."""


@dataclass(frozen=True)
class OEMCitation:
    """Verified public OEM citation loaded from the clean-room fixture store."""

    entry_id: str
    manufacturer: str
    model: str
    fault_code: str
    publication_id: str
    revision: str
    page_number: int
    official_public_url: str
    original_cited_summary: str
    safety_notes: str
    non_claims: str = ""
    record_type: str = "FAULT"
    verified: bool = True

    def to_evidence_record(self) -> EvidenceRecord:
        """Convert this citation into the core ``EvidenceRecord`` protocol contract."""
        return EvidenceRecord(
            entry_id=self.entry_id,
            vendor=self.manufacturer,
            model=self.model,
            fault_code=self.fault_code,
            manual_number=self.publication_id,
            manual_revision=self.revision,
            printed_page=self.page_number,
            summary=self.original_cited_summary,
            official_pdf_url=self.official_public_url,
        )


def _canonical_json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode(
        "utf-8"
    )


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _compute_entry_sha256(entry: dict[str, Any]) -> str:
    normalized = {field: entry[field] for field in _REQUIRED_ENTRY_FIELDS}
    return _sha256_bytes(_canonical_json_bytes(normalized))


def _normalize_lookup_key(vendor: str, model: str, fault_code: str) -> tuple[str, str, str]:
    norm_vendor = (canonical_vendor(vendor) or vendor).strip().lower()
    norm_model = (canonical_model(model, norm_vendor) or model).strip().lower()
    norm_fault = fault_code.strip().upper()
    return norm_vendor, norm_model, norm_fault


def _raw_lookup_key(vendor: str, model: str, fault_code: str) -> tuple[str, str, str]:
    return vendor.strip().lower(), model.strip().lower(), fault_code.strip().upper()


class OEMKnowledgeStore:
    """Clean-room EvidenceProvider backed by the verified 20-entry public OEM fixture."""

    def __init__(
        self,
        summaries_path: Optional[Union[str, Path]] = None,
        manifest_path: Optional[Union[str, Path]] = None,
    ) -> None:
        self._summaries_path = (
            Path(summaries_path) if summaries_path is not None else DEFAULT_SUMMARIES_PATH
        )
        self._manifest_path = (
            Path(manifest_path) if manifest_path is not None else DEFAULT_MANIFEST_PATH
        )
        self._citations: tuple[OEMCitation, ...] = ()
        self._by_id: dict[str, OEMCitation] = {}
        self._canonical_index: dict[tuple[str, str, str], OEMCitation] = {}
        self._raw_index: dict[tuple[str, str, str], OEMCitation] = {}
        self._manifest_sha256: str = ""
        self._source_json_sha256: str = ""
        self._load_and_verify()

    def _load_and_verify(self) -> None:
        if not self._summaries_path.is_file():
            raise OEMKnowledgeIntegrityError(
                f"Public OEM summaries file not found: {self._summaries_path}"
            )
        if not self._manifest_path.is_file():
            raise OEMKnowledgeIntegrityError(
                f"Fixture manifest file not found: {self._manifest_path}"
            )

        raw_bytes = self._summaries_path.read_bytes()
        doc = json.loads(raw_bytes.decode("utf-8"))
        manifest = json.loads(self._manifest_path.read_text(encoding="utf-8"))

        if not isinstance(doc, dict) or not isinstance(manifest, dict):
            raise OEMKnowledgeIntegrityError("Summaries and manifest must be JSON objects")
        if doc.get("schema_version") != SCHEMA_VERSION:
            raise OEMKnowledgeIntegrityError(
                f"Unexpected schema_version: {doc.get('schema_version')!r}"
            )
        if doc.get("rights_policy") != RIGHTS_POLICY:
            raise OEMKnowledgeIntegrityError(
                f"Unexpected rights_policy: {doc.get('rights_policy')!r}"
            )

        entries = doc.get("entries")
        if not isinstance(entries, list) or len(entries) != EXPECTED_ENTRY_COUNT:
            got = len(entries) if isinstance(entries, list) else type(entries).__name__
            raise OEMKnowledgeIntegrityError(
                f"Expected entry_count == {EXPECTED_ENTRY_COUNT}, got {got}"
            )
        if doc.get("entry_count") != EXPECTED_ENTRY_COUNT:
            raise OEMKnowledgeIntegrityError(
                f"Summaries entry_count mismatch: {doc.get('entry_count')} != "
                f"{EXPECTED_ENTRY_COUNT}"
            )
        if manifest.get("entry_count") != EXPECTED_ENTRY_COUNT:
            raise OEMKnowledgeIntegrityError(
                f"Manifest entry_count mismatch: {manifest.get('entry_count')} != "
                f"{EXPECTED_ENTRY_COUNT}"
            )

        for idx, entry in enumerate(entries):
            if not isinstance(entry, dict):
                raise OEMKnowledgeIntegrityError(f"entry[{idx}] must be an object")
            missing = [f for f in _REQUIRED_ENTRY_FIELDS if f not in entry]
            if missing:
                raise OEMKnowledgeIntegrityError(f"entry[{idx}] missing fields: {missing}")

        sorted_entries = sorted(entries, key=lambda item: item["entry_id"])
        manifest_entries = [
            {
                "entry_id": item["entry_id"],
                "manufacturer": item["manufacturer"],
                "model": item["model"],
                "fault_code": item["fault_code"],
                "record_type": item["record_type"],
                "publication_id": item["publication_id"],
                "revision": item["revision"],
                "page_number": item["page_number"],
                "official_public_url": item["official_public_url"],
                "entry_sha256": _compute_entry_sha256(item),
            }
            for item in sorted_entries
        ]
        core_payload = {
            "schema_version": doc["schema_version"],
            "edition": doc["edition"],
            "rights_policy": doc["rights_policy"],
            "entry_count": len(manifest_entries),
            "entries": manifest_entries,
        }
        computed_manifest_sha256 = _sha256_bytes(_canonical_json_bytes(core_payload))
        computed_source_sha256 = _sha256_bytes(raw_bytes)

        expected_manifest_sha256 = manifest.get("fixture_manifest_sha256")
        expected_source_sha256 = manifest.get("source_json_sha256")
        if computed_source_sha256 != expected_source_sha256:
            raise OEMKnowledgeIntegrityError(
                "source_json_sha256 mismatch between oem_summaries_public.json "
                "and fixture_manifest.json"
            )
        if computed_manifest_sha256 != expected_manifest_sha256:
            raise OEMKnowledgeIntegrityError(
                "fixture_manifest_sha256 verification failed: "
                f"computed={computed_manifest_sha256} != manifest={expected_manifest_sha256}"
            )

        citations: list[OEMCitation] = []
        for item in sorted_entries:
            citation = OEMCitation(
                entry_id=str(item["entry_id"]),
                manufacturer=str(item["manufacturer"]),
                model=str(item["model"]),
                fault_code=str(item["fault_code"]),
                publication_id=str(item["publication_id"]),
                revision=str(item["revision"]),
                page_number=int(item["page_number"]),
                official_public_url=str(item["official_public_url"]),
                original_cited_summary=str(item["original_cited_summary"]),
                safety_notes=str(item["safety_notes"]),
                non_claims=str(item["non_claims"]),
                record_type=str(item["record_type"]),
                verified=True,
            )
            citations.append(citation)
            self._by_id[citation.entry_id] = citation
            canon_key = _normalize_lookup_key(
                citation.manufacturer, citation.model, citation.fault_code
            )
            raw_key = _raw_lookup_key(citation.manufacturer, citation.model, citation.fault_code)
            self._canonical_index[canon_key] = citation
            self._raw_index[raw_key] = citation

        self._citations = tuple(citations)
        self._manifest_sha256 = computed_manifest_sha256
        self._source_json_sha256 = computed_source_sha256

    @property
    def entry_count(self) -> int:
        return len(self._citations)

    @property
    def source_json_sha256(self) -> str:
        return self._source_json_sha256

    def manifest_sha256(self) -> str:
        """Return the verified deterministic ``fixture_manifest_sha256``."""
        return self._manifest_sha256

    def get_by_entry_id(self, entry_id: str) -> Optional[OEMCitation]:
        """Look up a verified citation directly by its deterministic entry_id."""
        if not entry_id or not entry_id.strip():
            return None
        return self._by_id.get(entry_id.strip())

    def lookup_citation(self, vendor: str, model: str, fault_code: str) -> Optional[OEMCitation]:
        """Deterministically resolve a verified ``OEMCitation`` by (vendor, model, fault_code)."""
        if (
            not vendor
            or not model
            or not fault_code
            or not vendor.strip()
            or not model.strip()
            or not fault_code.strip()
        ):
            return None
        canon_key = _normalize_lookup_key(vendor, model, fault_code)
        found = self._canonical_index.get(canon_key)
        if found is not None:
            return found
        raw_key = _raw_lookup_key(vendor, model, fault_code)
        return self._raw_index.get(raw_key)

    def lookup_verified(self, vendor: str, model: str, fault_code: str) -> Optional[EvidenceRecord]:
        """Implement ``EvidenceProvider.lookup_verified`` returning an ``EvidenceRecord``."""
        citation = self.lookup_citation(vendor, model, fault_code)
        return citation.to_evidence_record() if citation is not None else None

    def list_citations(self) -> tuple[OEMCitation, ...]:
        """Return all 20 verified ``OEMCitation`` entries in deterministic order."""
        return self._citations

    def list_verified_entries(self) -> tuple[EvidenceRecord, ...]:
        """Implement ``EvidenceProvider.list_verified_entries``."""
        return tuple(c.to_evidence_record() for c in self._citations)


# Structural typing check against EvidenceProvider protocol.
_: type[EvidenceProvider] = EvidenceProvider
