"""Copy-only CMMS work-order draft exporter enforcing BD-6 and C1-D1 audience isolation."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Sequence

from mira_voice.interfaces import (
    ACLRole,
    ContentConfirmationState,
    IncidentRecord,
    ManagementApprovalState,
    ObservationRecord,
    ObservationStatus,
    SafetyTier,
    ShiftShareState,
)

C1_D1_RETIRED_EQUIPMENT_NOTE = (
    "Earlier drive identification withdrawn. Use the confirmed equipment above."
)


class CMMSExportDeniedError(PermissionError):
    """Raised when a caller/role is not authorized to export a CMMS work-order draft."""


@dataclass(frozen=True)
class CMMSWorkOrderDraft:
    """Deterministic copy-only CMMS work-order draft (zero external CMMS/OT writes)."""

    job_id: str
    audience_role: ACLRole
    pinned_rev: int
    physical_unit: str
    confirmed_equipment: str
    safety_tier: SafetyTier
    safety_version: int
    restart_authorized: bool
    active_observations: tuple[str, ...]
    retired_equipment_note: Optional[str]
    retired_observations_included: int = 0
    raw_transcript_included: bool = False
    write_mode: str = "copy_only"
    external_cmms_write_attempted: bool = False


class CMMSBridge:
    """Exports copy-only CMMS work-order drafts strictly per authorized audience role."""

    def export_draft(
        self,
        incident: IncidentRecord,
        observations: Sequence[ObservationRecord],
        role: ACLRole,
    ) -> CMMSWorkOrderDraft:
        """Build a role-gated, copy-only CMMS draft from authoritative incident state."""
        pinned_rev = self._resolve_authorized_rev(incident, role)

        # Strictly active observations up to the audience's pinned revision; never retired.
        eligible_obs = tuple(
            obs.text
            for obs in observations
            if obs.status == ObservationStatus.ACTIVE and obs.rev <= pinned_rev
        )

        # C1-D1: generic 1-line note ONLY in Technician/Shift view; ZERO retired details in Mgmt.
        if role in (ACLRole.OWNER, ACLRole.SHIFT_READER) and incident.retired_equipment_flag:
            retired_note: Optional[str] = C1_D1_RETIRED_EQUIPMENT_NOTE
        else:
            retired_note = None

        physical_unit = incident.physical_unit or "UNCONFIRMED"
        equipment_parts = [
            part
            for part in (
                incident.confirmed_vendor,
                incident.confirmed_model,
                incident.confirmed_code,
            )
            if part
        ]
        confirmed_equipment = " ".join(equipment_parts) if equipment_parts else "UNCONFIRMED"

        return CMMSWorkOrderDraft(
            job_id=incident.job_id,
            audience_role=role,
            pinned_rev=pinned_rev,
            physical_unit=physical_unit,
            confirmed_equipment=confirmed_equipment,
            safety_tier=incident.safety_tier,
            safety_version=incident.safety_version,
            restart_authorized=incident.safety_tier < SafetyTier.SAFETY_CHECK_UNRESOLVED
            and not incident.hazard_active,
            active_observations=eligible_obs,
            retired_equipment_note=retired_note,
            retired_observations_included=0,
            raw_transcript_included=False,
            write_mode="copy_only",
            external_cmms_write_attempted=False,
        )

    @staticmethod
    def _resolve_authorized_rev(incident: IncidentRecord, role: ACLRole) -> int:
        if role == ACLRole.MANAGEMENT_READER:
            if (
                incident.management_approval_state != ManagementApprovalState.APPROVED
                or incident.approved_management_rev is None
            ):
                raise CMMSExportDeniedError(
                    "Management CMMS export requires explicit E13b management approval"
                )
            return incident.approved_management_rev

        if role == ACLRole.SHIFT_READER:
            if (
                incident.shift_share_state != ShiftShareState.SHARED
                or incident.shift_shared_rev is None
            ):
                raise CMMSExportDeniedError(
                    "Shift CMMS export requires explicit E13a shift share release"
                )
            return incident.shift_shared_rev

        if role == ACLRole.OWNER:
            if (
                incident.content_confirmation_state != ContentConfirmationState.CONFIRMED
                or incident.confirmed_content_rev is None
            ):
                raise CMMSExportDeniedError(
                    "Owner CMMS draft export requires E12 confirmed content revision"
                )
            return incident.confirmed_content_rev

        raise CMMSExportDeniedError(f"Unsupported CMMS export role: {role}")

    @staticmethod
    def format_clipboard_text(draft: CMMSWorkOrderDraft) -> str:
        """Render a plain-text copy-only CMMS work-order summary."""
        lines = [
            f"CMMS WORK-ORDER DRAFT (COPY-ONLY) — Job {draft.job_id} (Rev {draft.pinned_rev})",
            f"Audience: {draft.audience_role.value}",
            f"Physical Unit: {draft.physical_unit}",
            f"Confirmed Equipment: {draft.confirmed_equipment}",
            (
                f"Safety Hold: {draft.safety_tier.name} (v{draft.safety_version}) | "
                f"Restart Authorized: {'YES' if draft.restart_authorized else 'NOT AUTHORIZED'}"
            ),
            "Verified Observations:",
        ]
        if draft.active_observations:
            lines.extend(f"- {item}" for item in draft.active_observations)
        else:
            lines.append("- None recorded")
        if draft.retired_equipment_note:
            lines.append(f"Note: {draft.retired_equipment_note}")
        return "\n".join(lines)
