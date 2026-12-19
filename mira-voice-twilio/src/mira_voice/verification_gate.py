"""4-part OEM manual verification gate + physical unit confirmation (AT-06, AT-14, FF-11).

Enforces V1-V4 verification:
- V1: Equipment identity match (canonical vendor + model)
- V2: Official OEM publication match (manual number + HTTPS SSRF-safe OEM host)
- V3: Document revision match (non-empty revision, matches expected_revision if given)
- V4: Supporting page match (printed_page > 0, non-empty summary, fault code match)

Plus mandatory physical-unit confirmation:
- Even when V1-V4 ALL pass, an unconfirmed physical unit (unconfirmed, 2-drive
  ambiguity, spare/standby, or unreadable label) refuses equipment-specific claims
  while explicitly allowing safe general help to continue (ADR-0040 / BD-4).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from mira_voice.equipment_id import EquipmentIdentity, canonical_model, canonical_vendor
from mira_voice.interfaces import EvidenceRecord, ManualDiscoveryResult
from mira_voice.manual_discovery import normalize_manufacturer_slug, validate_ssrf_safe_url


@dataclass(frozen=True)
class VerificationGateDecision:
    """Outcome of the 4-part OEM verification + physical unit confirmation gate."""

    verified: bool
    equipment_specific_claims_allowed: bool
    safe_general_help_allowed: bool
    v1_equipment_identity: bool
    v2_official_publication: bool
    v3_publication_revision: bool
    v4_supporting_page: bool
    physical_unit_confirmed: bool
    failed_checks: tuple[str, ...] = ()
    failure_reason: Optional[str] = None
    evidence: Optional[EvidenceRecord] = None
    citation_label: str = "general_guidance_unverified"


class VerificationGate:
    """Fail-closed 4-part OEM manual + physical unit verification gate."""

    def evaluate(
        self,
        *,
        identity: EquipmentIdentity,
        evidence: Optional[EvidenceRecord] = None,
        discovery_result: Optional[ManualDiscoveryResult] = None,
        expected_revision: Optional[str] = None,
    ) -> VerificationGateDecision:
        """Evaluate V1-V4 and physical unit confirmation, failing closed honestly."""
        candidate = (
            evidence
            if evidence is not None
            else (discovery_result.evidence if discovery_result is not None else None)
        )

        # V1: Equipment identity match
        v1 = False
        if candidate is not None and identity.vendor and identity.model:
            id_vendor = canonical_vendor(identity.vendor)
            ev_vendor = canonical_vendor(candidate.vendor)
            id_model = canonical_model(identity.model, id_vendor)
            ev_model = canonical_model(candidate.model, ev_vendor)
            v1 = bool(
                id_vendor
                and ev_vendor
                and id_vendor == ev_vendor
                and id_model
                and ev_model
                and id_model.lower() == ev_model.lower()
            )
        if discovery_result is not None:
            v1 = v1 and discovery_result.v1_equipment_identity

        # V2: Official OEM publication match (manual number + SSRF-safe OEM host)
        v2 = False
        url_error: Optional[str] = None
        if candidate is not None and candidate.manual_number.strip():
            vendor_slug = normalize_manufacturer_slug(identity.vendor or candidate.vendor)
            url_ok, url_error = validate_ssrf_safe_url(
                candidate.official_pdf_url,
                manufacturer_slug=vendor_slug or None,
            )
            v2 = url_ok
        if discovery_result is not None:
            v2 = v2 and discovery_result.v2_official_publication

        # V3: Document revision match
        v3 = False
        if candidate is not None and candidate.manual_revision.strip():
            if expected_revision is not None and expected_revision.strip():
                v3 = candidate.manual_revision.strip().lower() == expected_revision.strip().lower()
            else:
                v3 = True
        if discovery_result is not None:
            v3 = v3 and discovery_result.v3_publication_revision

        # V4: Supporting page match (+ fault code match when a fault code is active)
        v4 = False
        if (
            candidate is not None
            and isinstance(candidate.printed_page, int)
            and candidate.printed_page > 0
            and bool(candidate.summary.strip())
        ):
            if identity.primary_fault_code:
                v4 = (
                    candidate.fault_code.strip().upper()
                    == identity.primary_fault_code.strip().upper()
                )
            else:
                v4 = True
        if discovery_result is not None:
            v4 = v4 and discovery_result.v4_supporting_page

        physical_confirmed = identity.is_physically_confirmed

        failed: list[str] = []
        if not v1:
            failed.append("V1_EQUIPMENT_IDENTITY")
        if not v2:
            failed.append("V2_OFFICIAL_PUBLICATION")
        if not v3:
            failed.append("V3_PUBLICATION_REVISION")
        if not v4:
            failed.append("V4_SUPPORTING_PAGE")
        if not physical_confirmed:
            failed.append("PHYSICAL_UNIT_UNCONFIRMED")

        if v1 and v2 and v3 and v4 and physical_confirmed:
            return VerificationGateDecision(
                verified=True,
                equipment_specific_claims_allowed=True,
                safe_general_help_allowed=True,
                v1_equipment_identity=True,
                v2_official_publication=True,
                v3_publication_revision=True,
                v4_supporting_page=True,
                physical_unit_confirmed=True,
                failed_checks=(),
                failure_reason=None,
                evidence=candidate,
                citation_label="verified_oem_manual",
            )

        reason = self._build_honest_failure_reason(
            failed=failed,
            identity=identity,
            discovery_result=discovery_result,
            url_error=url_error,
        )
        return VerificationGateDecision(
            verified=False,
            equipment_specific_claims_allowed=False,
            safe_general_help_allowed=True,
            v1_equipment_identity=v1,
            v2_official_publication=v2,
            v3_publication_revision=v3,
            v4_supporting_page=v4,
            physical_unit_confirmed=physical_confirmed,
            failed_checks=tuple(failed),
            failure_reason=reason,
            evidence=None,
            citation_label="general_guidance_unverified",
        )

    @staticmethod
    def _build_honest_failure_reason(
        *,
        failed: list[str],
        identity: EquipmentIdentity,
        discovery_result: Optional[ManualDiscoveryResult],
        url_error: Optional[str],
    ) -> str:
        # Special case: V1-V4 all passed, ONLY physical unit confirmation is missing.
        if failed == ["PHYSICAL_UNIT_UNCONFIRMED"]:
            exit_detail = identity.unit_confirmation.exit_reason or "physical_unit_unconfirmed"
            return (
                "Official OEM manual verification (V1-V4) passed, but the physical unit is "
                f"unconfirmed ({exit_detail}). Refusing equipment-specific claims; continuing "
                "safe general troubleshooting help."
            )

        parts: list[str] = []
        if discovery_result is not None and discovery_result.failure_reason:
            parts.append(discovery_result.failure_reason)
        if url_error and "V2_OFFICIAL_PUBLICATION" in failed:
            parts.append(url_error)
        parts.append(f"failed_checks={','.join(failed)}")
        return (
            "Cannot make verified equipment-specific claims ("
            + "; ".join(parts)
            + "). Continuing safe general troubleshooting guidance."
        )
