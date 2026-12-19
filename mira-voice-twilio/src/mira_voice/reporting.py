"""Orthogonal release state machine and dual-audience reporting views (BD-6, C1-D1, AT-11)."""

from __future__ import annotations

import json
import sqlite3
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Optional, Sequence

from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.cmms_bridge import C1_D1_RETIRED_EQUIPMENT_NOTE, CMMSBridge
from mira_voice.db import transaction
from mira_voice.interfaces import (
    ACLRole,
    ContentConfirmationState,
    EvidenceRecord,
    IncidentRecord,
    ManagementApprovalState,
    ObservationRecord,
    ObservationScope,
    ObservationStatus,
    SafetyTier,
    ShiftShareState,
)

MANAGEMENT_EXCLUDED_DOMAINS = frozenset(
    {"raw_transcript", "coaching", "shift_only", "retired_equipment", "private_note"}
)


class ReportingError(Exception):
    """Base error with HTTP status code for reporting state machine violations."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


class ReportingForbiddenError(ReportingError):
    """Raised on 403 authorization or audience isolation violations."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(403, code, message)


class ReportingNotFoundError(ReportingError):
    """Raised when an incident job_id does not exist."""

    def __init__(self, job_id: str) -> None:
        super().__init__(404, "incident_not_found", f"Incident {job_id!r} not found")


class ReportingConflictError(ReportingError):
    """Raised on 409 stale revision or unconfirmed content preconditions."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(409, code, message)


def _utc_iso(now: Optional[datetime] = None) -> str:
    dt = datetime.now(timezone.utc) if now is None else now.astimezone(timezone.utc)
    return dt.isoformat()


def _row_to_incident(row: sqlite3.Row) -> IncidentRecord:
    return IncidentRecord(
        job_id=str(row["job_id"]),
        plant_did=str(row["plant_did"]),
        active_call_sid=row["active_call_sid"],
        job_revision=int(row["job_revision"]),
        asset_epoch=int(row["asset_epoch"]),
        fact_epoch=int(row["fact_epoch"]),
        safety_tier=SafetyTier(int(row["safety_tier"])),
        safety_version=int(row["safety_version"]),
        hazard_active=bool(row["hazard_active"]),
        content_confirmation_state=ContentConfirmationState(row["content_confirmation_state"]),
        confirmed_content_rev=row["confirmed_content_rev"],
        shift_share_state=ShiftShareState(row["shift_share_state"]),
        shift_shared_rev=row["shift_shared_rev"],
        management_approval_state=ManagementApprovalState(row["management_approval_state"]),
        approved_management_rev=row["approved_management_rev"],
        physical_unit=row["physical_unit"],
        confirmed_vendor=row["confirmed_vendor"],
        confirmed_model=row["confirmed_model"],
        confirmed_code=row["confirmed_code"],
        retired_equipment_flag=bool(row["retired_equipment_flag"]),
    )


def _row_to_observation(row: sqlite3.Row) -> ObservationRecord:
    return ObservationRecord(
        obs_id=str(row["obs_id"]),
        job_id=str(row["job_id"]),
        scope=ObservationScope(row["scope"]),
        status=ObservationStatus(row["status"]),
        rev=int(row["rev"]),
        text=str(row["text"]),
        fact_domain=str(row["fact_domain"]),
        kind=str(row["kind"]),
        asset_instance_id=row["asset_instance_id"],
        evidence_ref=row["evidence_ref"],
    )


@dataclass(frozen=True)
class ReleaseOutcome:
    """Result of an orthogonal E13a, E13b, or revocation transition."""

    incident: IncidentRecord
    event_name: str
    audience: str
    revoked_grants: int = 0


class ReportingService:
    """Manages orthogonal E12 / E13a / E13b transitions and role-isolated projections."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        acl_store: SQLiteACLStore,
        *,
        cmms_bridge: Optional[CMMSBridge] = None,
    ) -> None:
        self.conn = conn
        self.acl_store = acl_store
        self.cmms_bridge = cmms_bridge or CMMSBridge()

    # ------------------------------------------------------------------
    # Incident & observation reads / mutations
    # ------------------------------------------------------------------

    def get_incident(self, job_id: str) -> IncidentRecord:
        row = self.conn.execute(
            "SELECT * FROM incidents WHERE job_id = ?",
            (job_id,),
        ).fetchone()
        if row is None:
            raise ReportingNotFoundError(job_id)
        return _row_to_incident(row)

    def list_observations(
        self, job_id: str, *, include_retired: bool = False
    ) -> list[ObservationRecord]:
        if include_retired:
            rows = self.conn.execute(
                """
                SELECT * FROM incident_observations
                WHERE job_id = ?
                ORDER BY rev ASC, created_at ASC
                """,
                (job_id,),
            ).fetchall()
        else:
            rows = self.conn.execute(
                """
                SELECT * FROM incident_observations
                WHERE job_id = ? AND status != 'retired'
                ORDER BY rev ASC, created_at ASC
                """,
                (job_id,),
            ).fetchall()
        return [_row_to_observation(r) for r in rows]

    def _assert_no_pending_safety_checks_locked(self, job_id: str) -> None:
        row = self.conn.execute(
            """
            SELECT COUNT(*) AS cnt
            FROM pending_safety_checks
            WHERE job_id = ? AND status = 'PENDING'
            """,
            (job_id,),
        ).fetchone()
        if row is not None and int(row["cnt"]) > 0:
            raise ReportingConflictError(
                "pending_safety_check_active",
                "Cannot confirm or release while a safety check is pending",
            )

    def _serialize_citations(self, citations: Sequence[EvidenceRecord]) -> list[dict[str, Any]]:
        return [
            {
                "entry_id": c.entry_id,
                "vendor": c.vendor,
                "model": c.model,
                "fault_code": c.fault_code,
                "manual_number": c.manual_number,
                "manual_revision": c.manual_revision,
                "printed_page": c.printed_page,
                "summary": c.summary,
                "official_pdf_url": c.official_pdf_url,
            }
            for c in citations
        ]

    def _save_approved_snapshot_locked(
        self,
        *,
        incident: IncidentRecord,
        audience: str,
        approved_rev: int,
        citations: Sequence[EvidenceRecord],
        ts: str,
    ) -> None:
        observations = self.list_observations(incident.job_id, include_retired=False)
        equipment = {
            "physical_unit": incident.physical_unit or "UNCONFIRMED",
            "confirmed_vendor": incident.confirmed_vendor,
            "confirmed_model": incident.confirmed_model,
            "confirmed_code": incident.confirmed_code,
        }
        serialized_citations = self._serialize_citations(citations)
        if audience == "management":
            mgmt_obs = [
                obs
                for obs in observations
                if obs.status == ObservationStatus.ACTIVE
                and obs.rev <= approved_rev
                and obs.fact_domain not in MANAGEMENT_EXCLUDED_DOMAINS
            ]
            verified_findings = [
                {
                    "obs_id": obs.obs_id,
                    "rev": obs.rev,
                    "fact_domain": obs.fact_domain,
                    "kind": obs.kind,
                    "text": obs.text,
                }
                for obs in mgmt_obs
            ]
            # Construct temporary incident with approved_management_rev set for CMMSBridge export
            pinned_inc = IncidentRecord(
                job_id=incident.job_id,
                plant_did=incident.plant_did,
                active_call_sid=incident.active_call_sid,
                job_revision=incident.job_revision,
                asset_epoch=incident.asset_epoch,
                fact_epoch=incident.fact_epoch,
                safety_tier=incident.safety_tier,
                safety_version=incident.safety_version,
                hazard_active=incident.hazard_active,
                content_confirmation_state=incident.content_confirmation_state,
                confirmed_content_rev=incident.confirmed_content_rev,
                shift_share_state=incident.shift_share_state,
                shift_shared_rev=incident.shift_shared_rev,
                management_approval_state=ManagementApprovalState.APPROVED,
                approved_management_rev=approved_rev,
                physical_unit=incident.physical_unit,
                confirmed_vendor=incident.confirmed_vendor,
                confirmed_model=incident.confirmed_model,
                confirmed_code=incident.confirmed_code,
                retired_equipment_flag=incident.retired_equipment_flag,
            )
            cmms_draft = self.cmms_bridge.export_draft(
                pinned_inc, mgmt_obs, ACLRole.MANAGEMENT_READER
            )
            pinned_payload: dict[str, Any] = {
                "equipment": equipment,
                "verified_findings": verified_findings,
                "citations": serialized_citations,
                "cmms_draft": {
                    "write_mode": cmms_draft.write_mode,
                    "clipboard_text": self.cmms_bridge.format_clipboard_text(cmms_draft),
                },
            }
        else:
            tech_obs = [
                obs
                for obs in observations
                if obs.status == ObservationStatus.ACTIVE
                and obs.rev <= approved_rev
                and obs.fact_domain != "retired_equipment"
            ]
            active_obs = [
                {
                    "obs_id": obs.obs_id,
                    "scope": obs.scope.value,
                    "status": obs.status.value,
                    "fact_domain": obs.fact_domain,
                    "kind": obs.kind,
                    "rev": obs.rev,
                    "text": obs.text,
                }
                for obs in tech_obs
            ]
            retired_note: Optional[str] = (
                C1_D1_RETIRED_EQUIPMENT_NOTE if incident.retired_equipment_flag else None
            )
            pinned_inc = IncidentRecord(
                job_id=incident.job_id,
                plant_did=incident.plant_did,
                active_call_sid=incident.active_call_sid,
                job_revision=incident.job_revision,
                asset_epoch=incident.asset_epoch,
                fact_epoch=incident.fact_epoch,
                safety_tier=incident.safety_tier,
                safety_version=incident.safety_version,
                hazard_active=incident.hazard_active,
                content_confirmation_state=incident.content_confirmation_state,
                confirmed_content_rev=incident.confirmed_content_rev,
                shift_share_state=ShiftShareState.SHARED,
                shift_shared_rev=approved_rev,
                management_approval_state=incident.management_approval_state,
                approved_management_rev=incident.approved_management_rev,
                physical_unit=incident.physical_unit,
                confirmed_vendor=incident.confirmed_vendor,
                confirmed_model=incident.confirmed_model,
                confirmed_code=incident.confirmed_code,
                retired_equipment_flag=incident.retired_equipment_flag,
            )
            cmms_draft = self.cmms_bridge.export_draft(pinned_inc, tech_obs, ACLRole.SHIFT_READER)
            pinned_payload = {
                "equipment": equipment,
                "observations": active_obs,
                "retired_equipment_note": retired_note,
                "citations": serialized_citations,
                "cmms_draft": {
                    "write_mode": cmms_draft.write_mode,
                    "clipboard_text": self.cmms_bridge.format_clipboard_text(cmms_draft),
                },
            }

        snap_id = f"snap_{uuid.uuid4().hex[:16]}"
        self.conn.execute(
            """
            INSERT INTO approved_snapshots
                (snapshot_id, job_id, audience, approved_rev, snapshot_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(job_id, audience, approved_rev) DO UPDATE SET
                snapshot_json = excluded.snapshot_json,
                created_at = excluded.created_at
            """,
            (
                snap_id,
                incident.job_id,
                audience,
                approved_rev,
                json.dumps(pinned_payload),
                ts,
            ),
        )

    def _load_approved_snapshot(
        self, job_id: str, audience: str, approved_rev: int
    ) -> Optional[dict[str, Any]]:
        row = self.conn.execute(
            """
            SELECT snapshot_json
            FROM approved_snapshots
            WHERE job_id = ? AND audience = ? AND approved_rev = ?
            """,
            (job_id, audience, approved_rev),
        ).fetchone()
        if row is None:
            return None
        return dict(json.loads(str(row["snapshot_json"])))

    def confirm_content(
        self, job_id: str, expected_rev: int, *, now: Optional[datetime] = None
    ) -> IncidentRecord:
        """E12 content confirmation at expected_rev (stale expected_rev or pending check -> 409)."""
        ts = _utc_iso(now)
        with transaction(self.conn, immediate=True):
            inc = self.get_incident(job_id)
            self._assert_no_pending_safety_checks_locked(job_id)
            if inc.job_revision != expected_rev:
                raise ReportingConflictError(
                    "stale_revision",
                    f"Expected rev {expected_rev}, current rev is {inc.job_revision}",
                )
            self.conn.execute(
                """
                UPDATE incidents
                SET content_confirmation_state = 'confirmed',
                    confirmed_content_rev = ?,
                    updated_at = ?
                WHERE job_id = ?
                """,
                (expected_rev, ts, job_id),
            )
        return self.get_incident(job_id)

    def share_shift(
        self,
        job_id: str,
        expected_rev: int,
        *,
        via_voice: bool = False,
        pin_verified: bool = False,
        citations: Sequence[EvidenceRecord] = (),
        now: Optional[datetime] = None,
    ) -> ReleaseOutcome:
        """E13a shift passdown release (orthogonal to E13b management approval)."""
        if via_voice and not pin_verified:
            raise ReportingForbiddenError(
                "verified_plant_pin_required",
                "Voice shift share requires a verified plant PIN",
            )
        ts = _utc_iso(now)
        with transaction(self.conn, immediate=True):
            inc = self.get_incident(job_id)
            self._assert_no_pending_safety_checks_locked(job_id)
            if inc.job_revision != expected_rev:
                raise ReportingConflictError(
                    "stale_revision",
                    f"Stale revision {expected_rev}; current revision is {inc.job_revision}",
                )
            if (
                inc.content_confirmation_state != ContentConfirmationState.CONFIRMED
                or inc.confirmed_content_rev != expected_rev
            ):
                raise ReportingConflictError(
                    "content_not_confirmed",
                    "E12 content confirmation at current revision is required before shift share",
                )
            self.conn.execute(
                """
                UPDATE incidents
                SET shift_share_state = 'shared',
                    shift_shared_rev = ?,
                    updated_at = ?
                WHERE job_id = ?
                """,
                (expected_rev, ts, job_id),
            )
            self._save_approved_snapshot_locked(
                incident=inc,
                audience="shift",
                approved_rev=expected_rev,
                citations=citations,
                ts=ts,
            )
        return ReleaseOutcome(
            incident=self.get_incident(job_id),
            event_name="release_state_changed",
            audience="shift",
        )

    def approve_management_report(
        self,
        job_id: str,
        expected_rev: int,
        *,
        via_voice: bool = False,
        pin_verified: bool = False,
        citations: Sequence[EvidenceRecord] = (),
        now: Optional[datetime] = None,
    ) -> ReleaseOutcome:
        """E13b management report approval (orthogonal to E13a shift share)."""
        if via_voice and not pin_verified:
            raise ReportingForbiddenError(
                "verified_plant_pin_required",
                "Voice management approval requires a verified plant PIN",
            )
        ts = _utc_iso(now)
        approval_id = f"mappr_{uuid.uuid4().hex}"
        with transaction(self.conn, immediate=True):
            inc = self.get_incident(job_id)
            self._assert_no_pending_safety_checks_locked(job_id)
            if inc.job_revision != expected_rev:
                raise ReportingConflictError(
                    "stale_revision",
                    f"Stale revision {expected_rev}; current revision is {inc.job_revision}",
                )
            if (
                inc.content_confirmation_state != ContentConfirmationState.CONFIRMED
                or inc.confirmed_content_rev != expected_rev
            ):
                raise ReportingConflictError(
                    "content_not_confirmed",
                    "E12 content confirmation at current revision is required before approval",
                )
            self.conn.execute(
                """
                UPDATE incidents
                SET management_approval_state = 'approved',
                    approved_management_rev = ?,
                    updated_at = ?
                WHERE job_id = ?
                """,
                (expected_rev, ts, job_id),
            )
            self.conn.execute(
                """
                INSERT INTO management_approvals
                    (approval_id, job_id, approved_management_rev, approved_by_pin_verified,
                     approved_at, revoked_at)
                VALUES (?, ?, ?, ?, ?, NULL)
                """,
                (approval_id, job_id, expected_rev, int(pin_verified), ts),
            )
            self._save_approved_snapshot_locked(
                incident=inc,
                audience="management",
                approved_rev=expected_rev,
                citations=citations,
                ts=ts,
            )
        return ReleaseOutcome(
            incident=self.get_incident(job_id),
            event_name="release_state_changed",
            audience="management",
        )

    def record_private_edit(
        self,
        job_id: str,
        text: str,
        *,
        scope: ObservationScope = ObservationScope.INCIDENT,
        fact_domain: str = "general",
        kind: str = "event",
        now: Optional[datetime] = None,
    ) -> IncidentRecord:
        """Record a private edit (e.g. Rev 13) that never inherits prior E13a/E13b approvals."""
        ts = _utc_iso(now)
        obs_id = f"obs_{uuid.uuid4().hex}"
        with transaction(self.conn, immediate=True):
            inc = self.get_incident(job_id)
            new_rev = inc.job_revision + 1
            self.conn.execute(
                """
                UPDATE incidents
                SET job_revision = ?,
                    fact_epoch = fact_epoch + 1,
                    content_confirmation_state = 'unconfirmed_draft',
                    updated_at = ?
                WHERE job_id = ?
                """,
                (new_rev, ts, job_id),
            )
            self.conn.execute(
                """
                INSERT INTO incident_observations
                    (obs_id, job_id, scope, status, fact_domain, kind, asset_instance_id,
                     rev, text, evidence_ref, supersedes_obs_id, superseded_by_obs_id, created_at)
                VALUES (?, ?, ?, 'active', ?, ?, NULL, ?, ?, NULL, NULL, NULL, ?)
                """,
                (obs_id, job_id, scope.value, fact_domain, kind, new_rev, text, ts),
            )
        return self.get_incident(job_id)

    def escalate_hazard(
        self,
        job_id: str,
        new_tier: SafetyTier,
        reason: str,
        *,
        now: Optional[datetime] = None,
    ) -> IncidentRecord:
        """Monotonically escalate safety tier & safety_version (e.g. v2 -> v3) and bump revision."""
        ts = _utc_iso(now)
        obs_id = f"obs_{uuid.uuid4().hex}"
        with transaction(self.conn, immediate=True):
            inc = self.get_incident(job_id)
            target_tier = SafetyTier(max(int(inc.safety_tier), int(new_tier)))
            new_safety_version = inc.safety_version + 1
            new_rev = inc.job_revision + 1
            self.conn.execute(
                """
                UPDATE incidents
                SET safety_tier = ?,
                    safety_version = ?,
                    hazard_active = 1,
                    job_revision = ?,
                    content_confirmation_state = 'unconfirmed_draft',
                    updated_at = ?
                WHERE job_id = ?
                """,
                (int(target_tier), new_safety_version, new_rev, ts, job_id),
            )
            self.conn.execute(
                """
                INSERT INTO incident_observations
                    (obs_id, job_id, scope, status, fact_domain, kind, asset_instance_id,
                     rev, text, evidence_ref, supersedes_obs_id, superseded_by_obs_id, created_at)
                VALUES (
                    ?, ?, 'incident', 'active', 'safety', 'event',
                    NULL, ?, ?, NULL, NULL, NULL, ?
                )
                """,
                (obs_id, job_id, new_rev, reason, ts),
            )
        return self.get_incident(job_id)

    def revoke_audience(
        self,
        job_id: str,
        audience: str,
        *,
        now: Optional[datetime] = None,
    ) -> ReleaseOutcome:
        """Revoke shift OR management audience independently (zero cross-audience impact)."""
        ts = _utc_iso(now)
        normalized = audience.strip().lower()
        if normalized in ("shift", ACLRole.SHIFT_READER.value):
            role = ACLRole.SHIFT_READER
            audience_label = "shift"
        elif normalized in ("management", ACLRole.MANAGEMENT_READER.value):
            role = ACLRole.MANAGEMENT_READER
            audience_label = "management"
        else:
            raise ReportingError(400, "invalid_audience", f"Unknown audience: {audience!r}")

        with transaction(self.conn, immediate=True):
            self.get_incident(job_id)
            if role == ACLRole.SHIFT_READER:
                self.conn.execute(
                    """
                    UPDATE incidents
                    SET shift_share_state = 'revoked',
                        updated_at = ?
                    WHERE job_id = ?
                    """,
                    (ts, job_id),
                )
            else:
                self.conn.execute(
                    """
                    UPDATE incidents
                    SET management_approval_state = 'revoked',
                        updated_at = ?
                    WHERE job_id = ?
                    """,
                    (ts, job_id),
                )
                self.conn.execute(
                    """
                    UPDATE management_approvals
                    SET revoked_at = ?
                    WHERE job_id = ? AND revoked_at IS NULL
                    """,
                    (ts, job_id),
                )

        revoked_count = self.acl_store.revoke_job_role(job_id, role, now=now)
        return ReleaseOutcome(
            incident=self.get_incident(job_id),
            event_name="release_state_changed",
            audience=audience_label,
            revoked_grants=revoked_count,
        )

    # ------------------------------------------------------------------
    # Role-gated Snapshot Projections (§8.1.1 Tech vs §8.1.2 Management)
    # ------------------------------------------------------------------

    def verify_audience_access(self, incident: IncidentRecord, role: ACLRole) -> int:
        """Enforce bidirectional 403 isolation and return the authorized pinned revision."""
        if role == ACLRole.OWNER:
            return incident.job_revision

        if role == ACLRole.SHIFT_READER:
            if (
                incident.shift_share_state != ShiftShareState.SHARED
                or incident.shift_shared_rev is None
            ):
                raise ReportingForbiddenError(
                    "shift_not_shared",
                    "Shift passdown requires active E13a shift share release",
                )
            return incident.shift_shared_rev

        if role == ACLRole.MANAGEMENT_READER:
            if (
                incident.management_approval_state != ManagementApprovalState.APPROVED
                or incident.approved_management_rev is None
            ):
                raise ReportingForbiddenError(
                    "management_not_approved",
                    "Management summary requires active E13b management approval",
                )
            return incident.approved_management_rev

        raise ReportingForbiddenError("unsupported_role", f"Unsupported role: {role}")

    def build_snapshot(
        self,
        job_id: str,
        role: ACLRole,
        *,
        citations: Sequence[EvidenceRecord] = (),
    ) -> dict[str, Any]:
        """Build strictly isolated Technician Passdown (§8.1.1) or Management Summary (§8.1.2)."""
        incident = self.get_incident(job_id)
        pinned_rev = self.verify_audience_access(incident, role)
        observations = self.list_observations(job_id, include_retired=False)

        safety_header = {
            "safety_tier": int(incident.safety_tier),
            "safety_tier_name": incident.safety_tier.name,
            "safety_version": incident.safety_version,
            "hazard_active": incident.hazard_active,
            "job_revision": incident.job_revision,
            "restart_authorized": False,
        }

        equipment = {
            "physical_unit": incident.physical_unit or "UNCONFIRMED",
            "confirmed_vendor": incident.confirmed_vendor,
            "confirmed_model": incident.confirmed_model,
            "confirmed_code": incident.confirmed_code,
        }

        serialized_citations = self._serialize_citations(citations)

        if role == ACLRole.MANAGEMENT_READER:
            pinned = self._load_approved_snapshot(job_id, "management", pinned_rev)
            if pinned is not None:
                return {
                    "view": "management_summary",
                    "section": "8.1.2",
                    "job_id": incident.job_id,
                    "role": role.value,
                    "pinned_rev": pinned_rev,
                    "safety_header": safety_header,
                    "equipment": pinned["equipment"],
                    "verified_findings": pinned["verified_findings"],
                    "citations": pinned.get("citations") or serialized_citations,
                    "cmms_draft": pinned["cmms_draft"],
                }
            # Fallback if approved without snapshot row (legacy direct DB insert)
            verified_findings = [
                {
                    "obs_id": obs.obs_id,
                    "rev": obs.rev,
                    "fact_domain": obs.fact_domain,
                    "kind": obs.kind,
                    "text": obs.text,
                }
                for obs in observations
                if obs.status == ObservationStatus.ACTIVE
                and obs.rev <= pinned_rev
                and obs.fact_domain not in MANAGEMENT_EXCLUDED_DOMAINS
            ]
            mgmt_obs = [
                obs
                for obs in observations
                if obs.status == ObservationStatus.ACTIVE
                and obs.rev <= pinned_rev
                and obs.fact_domain not in MANAGEMENT_EXCLUDED_DOMAINS
            ]
            cmms_draft = self.cmms_bridge.export_draft(incident, mgmt_obs, role)
            return {
                "view": "management_summary",
                "section": "8.1.2",
                "job_id": incident.job_id,
                "role": role.value,
                "pinned_rev": pinned_rev,
                "safety_header": safety_header,
                "equipment": equipment,
                "verified_findings": verified_findings,
                "citations": serialized_citations,
                "cmms_draft": {
                    "write_mode": cmms_draft.write_mode,
                    "clipboard_text": self.cmms_bridge.format_clipboard_text(cmms_draft),
                },
            }

        # §8.1.1 Technician Passdown (OWNER or SHIFT_READER)
        if role == ACLRole.SHIFT_READER:
            pinned = self._load_approved_snapshot(job_id, "shift", pinned_rev)
            if pinned is not None:
                return {
                    "view": "technician_passdown",
                    "section": "8.1.1",
                    "job_id": incident.job_id,
                    "role": role.value,
                    "pinned_rev": pinned_rev,
                    "safety_header": safety_header,
                    "equipment": pinned["equipment"],
                    "observations": pinned["observations"],
                    "retired_equipment_note": pinned.get("retired_equipment_note"),
                    "citations": pinned.get("citations") or serialized_citations,
                    "cmms_draft": pinned["cmms_draft"],
                }
        active_obs = [
            {
                "obs_id": obs.obs_id,
                "scope": obs.scope.value,
                "status": obs.status.value,
                "fact_domain": obs.fact_domain,
                "kind": obs.kind,
                "rev": obs.rev,
                "text": obs.text,
            }
            for obs in observations
            if obs.status == ObservationStatus.ACTIVE
            and obs.rev <= pinned_rev
            and obs.fact_domain != "retired_equipment"
        ]

        retired_note: Optional[str] = (
            C1_D1_RETIRED_EQUIPMENT_NOTE if incident.retired_equipment_flag else None
        )

        payload: dict[str, Any] = {
            "view": "technician_passdown",
            "section": "8.1.1",
            "job_id": incident.job_id,
            "role": role.value,
            "pinned_rev": pinned_rev,
            "safety_header": safety_header,
            "equipment": equipment,
            "observations": active_obs,
            "retired_equipment_note": retired_note,
            "citations": serialized_citations,
        }

        if role == ACLRole.OWNER:
            payload["release_state"] = {
                "content_confirmation_state": incident.content_confirmation_state.value,
                "confirmed_content_rev": incident.confirmed_content_rev,
                "shift_share_state": incident.shift_share_state.value,
                "shift_shared_rev": incident.shift_shared_rev,
                "management_approval_state": incident.management_approval_state.value,
                "approved_management_rev": incident.approved_management_rev,
            }
            if (
                incident.management_approval_state == ManagementApprovalState.APPROVED
                and incident.approved_management_rev is not None
            ):
                approved_rev = incident.approved_management_rev
                pinned_mgmt = self._load_approved_snapshot(job_id, "management", approved_rev)
                if pinned_mgmt is not None:
                    payload["management_preview"] = {
                        "approved": True,
                        "approved_rev": approved_rev,
                        "equipment": pinned_mgmt["equipment"],
                        "verified_findings": pinned_mgmt["verified_findings"],
                        "citations": pinned_mgmt.get("citations") or serialized_citations,
                    }
                else:
                    fallback_findings = [
                        {
                            "obs_id": obs.obs_id,
                            "rev": obs.rev,
                            "fact_domain": obs.fact_domain,
                            "kind": obs.kind,
                            "text": obs.text,
                        }
                        for obs in observations
                        if obs.status == ObservationStatus.ACTIVE
                        and obs.rev <= approved_rev
                        and obs.fact_domain not in MANAGEMENT_EXCLUDED_DOMAINS
                    ]
                    payload["management_preview"] = {
                        "approved": True,
                        "approved_rev": approved_rev,
                        "equipment": equipment,
                        "verified_findings": fallback_findings,
                        "citations": serialized_citations,
                    }
            else:
                payload["management_preview"] = {
                    "approved": False,
                    "approved_rev": None,
                    "equipment": None,
                    "verified_findings": [],
                    "citations": [],
                }

        # Include copy-only CMMS draft when authorized at the current role's state.
        if role == ACLRole.SHIFT_READER or (
            role == ACLRole.OWNER
            and incident.content_confirmation_state == ContentConfirmationState.CONFIRMED
            and incident.confirmed_content_rev is not None
        ):
            tech_obs = [
                obs
                for obs in observations
                if obs.status == ObservationStatus.ACTIVE
                and obs.rev <= pinned_rev
                and obs.fact_domain != "retired_equipment"
            ]
            cmms_draft = self.cmms_bridge.export_draft(incident, tech_obs, role)
            payload["cmms_draft"] = {
                "write_mode": cmms_draft.write_mode,
                "clipboard_text": self.cmms_bridge.format_clipboard_text(cmms_draft),
            }

        return payload
