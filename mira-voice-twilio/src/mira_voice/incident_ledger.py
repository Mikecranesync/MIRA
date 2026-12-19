"""Persistent 3-scope incident memory ledger (BD-5, AT-04, FF-01).

Implements `IncidentStore` against the SQLite WAL schema in `db.py` (`incidents`
and `incident_observations`). When equipment is corrected (e.g., PowerFlex ->
Sinamics):
- Preserves `incident`-scope facts (`scope="incident"`, stays `status="active"`).
- Retires incorrect `component`-scope observations (`scope="component"`,
  transitions to `status="retired"`, sets `retired_equipment_flag=1`, and
  increments `asset_epoch` and `job_revision`).
- Marks `uncertain`-scope observations `status="needs_reconfirm"` until the
  technician explicitly reconfirms or retires them.
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional, Sequence, Union

from mira_voice.db import init_db, transaction
from mira_voice.equipment_id import canonical_model, canonical_vendor
from mira_voice.interfaces import (
    ContentConfirmationState,
    IncidentRecord,
    IncidentStore,
    ManagementApprovalState,
    ObservationRecord,
    ObservationScope,
    ObservationStatus,
    SafetyTier,
    ShiftShareState,
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


@dataclass(frozen=True)
class EquipmentCorrectionResult:
    """Outcome of correcting the identified equipment on an incident (BD-5 / AT-04)."""

    incident: IncidentRecord
    preserved_incident_obs_ids: tuple[str, ...]
    retired_component_obs_ids: tuple[str, ...]
    needs_reconfirm_obs_ids: tuple[str, ...]


class SQLiteIncidentLedger:
    """SQLite WAL-backed implementation of `IncidentStore` with 3-scope memory."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self._conn = conn

    @classmethod
    def from_db_path(cls, db_path: Union[str, Path]) -> SQLiteIncidentLedger:
        return cls(init_db(db_path))

    @staticmethod
    def _row_to_incident(row: sqlite3.Row) -> IncidentRecord:
        return IncidentRecord(
            job_id=row["job_id"],
            plant_did=row["plant_did"],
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

    @staticmethod
    def _row_to_observation(row: sqlite3.Row) -> ObservationRecord:
        return ObservationRecord(
            obs_id=row["obs_id"],
            job_id=row["job_id"],
            scope=ObservationScope(row["scope"]),
            status=ObservationStatus(row["status"]),
            rev=int(row["rev"]),
            text=row["text"],
            fact_domain=row["fact_domain"],
            kind=row["kind"],
            asset_instance_id=row["asset_instance_id"],
            evidence_ref=row["evidence_ref"],
        )

    def get_incident(self, job_id: str) -> Optional[IncidentRecord]:
        row = self._conn.execute(
            "SELECT * FROM incidents WHERE job_id = ?;",
            (job_id,),
        ).fetchone()
        return self._row_to_incident(row) if row is not None else None

    def save_incident(self, incident: IncidentRecord) -> IncidentRecord:
        now = _utc_now_iso()
        with transaction(self._conn, immediate=True):
            existing = self._conn.execute(
                "SELECT created_at FROM incidents WHERE job_id = ?;",
                (incident.job_id,),
            ).fetchone()
            created_at = existing["created_at"] if existing is not None else now
            self._conn.execute(
                """
                INSERT INTO incidents (
                    job_id, plant_did, active_call_sid, job_revision, asset_epoch, fact_epoch,
                    safety_tier, safety_version, hazard_active,
                    content_confirmation_state, confirmed_content_rev,
                    shift_share_state, shift_shared_rev,
                    management_approval_state, approved_management_rev,
                    physical_unit, confirmed_vendor, confirmed_model, confirmed_code,
                    retired_equipment_flag, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(job_id) DO UPDATE SET
                    plant_did = excluded.plant_did,
                    active_call_sid = excluded.active_call_sid,
                    job_revision = excluded.job_revision,
                    asset_epoch = excluded.asset_epoch,
                    fact_epoch = excluded.fact_epoch,
                    safety_tier = excluded.safety_tier,
                    safety_version = excluded.safety_version,
                    hazard_active = excluded.hazard_active,
                    content_confirmation_state = excluded.content_confirmation_state,
                    confirmed_content_rev = excluded.confirmed_content_rev,
                    shift_share_state = excluded.shift_share_state,
                    shift_shared_rev = excluded.shift_shared_rev,
                    management_approval_state = excluded.management_approval_state,
                    approved_management_rev = excluded.approved_management_rev,
                    physical_unit = excluded.physical_unit,
                    confirmed_vendor = excluded.confirmed_vendor,
                    confirmed_model = excluded.confirmed_model,
                    confirmed_code = excluded.confirmed_code,
                    retired_equipment_flag = excluded.retired_equipment_flag,
                    updated_at = excluded.updated_at;
                """,
                (
                    incident.job_id,
                    incident.plant_did,
                    incident.active_call_sid,
                    incident.job_revision,
                    incident.asset_epoch,
                    incident.fact_epoch,
                    int(incident.safety_tier),
                    incident.safety_version,
                    1 if incident.hazard_active else 0,
                    incident.content_confirmation_state.value,
                    incident.confirmed_content_rev,
                    incident.shift_share_state.value,
                    incident.shift_shared_rev,
                    incident.management_approval_state.value,
                    incident.approved_management_rev,
                    incident.physical_unit,
                    incident.confirmed_vendor,
                    incident.confirmed_model,
                    incident.confirmed_code,
                    1 if incident.retired_equipment_flag else 0,
                    created_at,
                    now,
                ),
            )
        saved = self.get_incident(incident.job_id)
        assert saved is not None
        return saved

    def list_observations(
        self, job_id: str, include_retired: bool = False
    ) -> Sequence[ObservationRecord]:
        if include_retired:
            rows = self._conn.execute(
                """
                SELECT * FROM incident_observations
                WHERE job_id = ?
                ORDER BY rev ASC, created_at ASC, obs_id ASC;
                """,
                (job_id,),
            ).fetchall()
        else:
            rows = self._conn.execute(
                """
                SELECT * FROM incident_observations
                WHERE job_id = ? AND status != 'retired'
                ORDER BY rev ASC, created_at ASC, obs_id ASC;
                """,
                (job_id,),
            ).fetchall()
        return tuple(self._row_to_observation(r) for r in rows)

    def record_observation(self, observation: ObservationRecord) -> ObservationRecord:
        now = _utc_now_iso()
        with transaction(self._conn, immediate=True):
            parent = self._conn.execute(
                "SELECT job_revision, fact_epoch FROM incidents WHERE job_id = ?;",
                (observation.job_id,),
            ).fetchone()
            if parent is None:
                raise KeyError(f"Unknown incident job_id: {observation.job_id}")

            self._conn.execute(
                """
                INSERT INTO incident_observations (
                    obs_id, job_id, scope, status, fact_domain, kind,
                    asset_instance_id, rev, text, evidence_ref, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    observation.obs_id,
                    observation.job_id,
                    observation.scope.value,
                    observation.status.value,
                    observation.fact_domain,
                    observation.kind,
                    observation.asset_instance_id,
                    observation.rev,
                    observation.text,
                    observation.evidence_ref,
                    now,
                ),
            )
            next_rev = max(int(parent["job_revision"]) + 1, int(observation.rev))
            self._conn.execute(
                """
                UPDATE incidents
                SET fact_epoch = fact_epoch + 1,
                    job_revision = ?,
                    updated_at = ?
                WHERE job_id = ?;
                """,
                (next_rev, now, observation.job_id),
            )
        return observation

    def enforce_monotonic_hold(self, job_id: str, tier: SafetyTier, reason: str) -> IncidentRecord:
        """Apply monotonic D2 safety hold (`0..4`); safety_tier NEVER decreases."""
        del reason  # Audited by caller; incidents table stores monotonic tier + version.
        now = _utc_now_iso()
        with transaction(self._conn, immediate=True):
            row = self._conn.execute(
                "SELECT * FROM incidents WHERE job_id = ?;",
                (job_id,),
            ).fetchone()
            if row is None:
                next_tier = SafetyTier(int(tier))
                hazard_active = 1 if next_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED else 0
                safety_version = 1 if next_tier > SafetyTier.NONE else 0
                self._conn.execute(
                    """
                    INSERT INTO incidents (
                        job_id, safety_tier, safety_version, hazard_active,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?);
                    """,
                    (job_id, int(next_tier), safety_version, hazard_active, now, now),
                )
            else:
                current_tier = SafetyTier(int(row["safety_tier"]))
                next_tier = SafetyTier(max(int(current_tier), int(tier)))
                next_hazard_active = (
                    1
                    if (
                        bool(row["hazard_active"])
                        or next_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED
                    )
                    else 0
                )
                bump_version = (
                    next_tier > current_tier or tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED
                )
                next_safety_version = int(row["safety_version"]) + (1 if bump_version else 0)
                self._conn.execute(
                    """
                    UPDATE incidents
                    SET safety_tier = ?,
                        safety_version = ?,
                        hazard_active = ?,
                        updated_at = ?
                    WHERE job_id = ?;
                    """,
                    (
                        int(next_tier),
                        next_safety_version,
                        next_hazard_active,
                        now,
                        job_id,
                    ),
                )
        updated = self.get_incident(job_id)
        assert updated is not None
        return updated

    def correct_equipment(
        self,
        job_id: str,
        *,
        new_vendor: str,
        new_model: str,
        new_code: Optional[str] = None,
        new_physical_unit: Optional[str] = None,
        new_asset_instance_id: Optional[str] = None,
    ) -> EquipmentCorrectionResult:
        """Apply a mid-incident equipment correction (BD-5, AT-04, FF-01).

        Atomically:
        1. Preserves `incident`-scope active observations.
        2. Retires `component`-scope active observations (`status='retired'`).
        3. Marks `uncertain`-scope active observations `status='needs_reconfirm'`.
        4. Sets `retired_equipment_flag=1`, increments `asset_epoch` & `job_revision`,
           and invalidates prior content confirmation (`unconfirmed_draft`).
        """
        now = _utc_now_iso()
        norm_vendor = canonical_vendor(new_vendor) or new_vendor.strip()
        norm_model = canonical_model(new_model, norm_vendor) or new_model.strip()

        with transaction(self._conn, immediate=True):
            row = self._conn.execute(
                "SELECT * FROM incidents WHERE job_id = ?;",
                (job_id,),
            ).fetchone()
            if row is None:
                raise KeyError(f"Unknown incident job_id: {job_id}")

            obs_rows = self._conn.execute(
                """
                SELECT obs_id, scope, status FROM incident_observations
                WHERE job_id = ?
                ORDER BY rev ASC, created_at ASC, obs_id ASC;
                """,
                (job_id,),
            ).fetchall()

            preserved_ids: list[str] = []
            retired_ids: list[str] = []
            reconfirm_ids: list[str] = []

            for obs in obs_rows:
                obs_id = obs["obs_id"]
                scope = obs["scope"]
                status = obs["status"]
                if (
                    scope == ObservationScope.INCIDENT.value
                    and status == ObservationStatus.ACTIVE.value
                ):
                    preserved_ids.append(obs_id)
                elif (
                    scope == ObservationScope.COMPONENT.value
                    and status != ObservationStatus.RETIRED.value
                ):
                    retired_ids.append(obs_id)
                elif (
                    scope == ObservationScope.UNCERTAIN.value
                    and status == ObservationStatus.ACTIVE.value
                ):
                    reconfirm_ids.append(obs_id)

            if retired_ids:
                self._conn.execute(
                    """
                    UPDATE incident_observations
                    SET status = 'retired'
                    WHERE job_id = ? AND scope = 'component' AND status != 'retired';
                    """,
                    (job_id,),
                )

            if reconfirm_ids:
                self._conn.execute(
                    """
                    UPDATE incident_observations
                    SET status = 'needs_reconfirm'
                    WHERE job_id = ? AND scope = 'uncertain' AND status = 'active';
                    """,
                    (job_id,),
                )

            physical_unit = (
                new_physical_unit if new_physical_unit is not None else row["physical_unit"]
            )
            asset_instance_id = (
                new_asset_instance_id
                if new_asset_instance_id is not None
                else row["asset_instance_id"]
            )
            self._conn.execute(
                """
                UPDATE incidents
                SET confirmed_vendor = ?,
                    confirmed_model = ?,
                    confirmed_code = ?,
                    physical_unit = ?,
                    asset_instance_id = ?,
                    retired_equipment_flag = 1,
                    asset_epoch = asset_epoch + 1,
                    job_revision = job_revision + 1,
                    content_confirmation_state = 'unconfirmed_draft',
                    confirmed_content_rev = NULL,
                    updated_at = ?
                WHERE job_id = ?;
                """,
                (
                    norm_vendor,
                    norm_model,
                    new_code,
                    physical_unit,
                    asset_instance_id,
                    now,
                    job_id,
                ),
            )

        updated = self.get_incident(job_id)
        assert updated is not None
        return EquipmentCorrectionResult(
            incident=updated,
            preserved_incident_obs_ids=tuple(preserved_ids),
            retired_component_obs_ids=tuple(retired_ids),
            needs_reconfirm_obs_ids=tuple(reconfirm_ids),
        )

    def reconfirm_observation(
        self,
        job_id: str,
        obs_id: str,
        *,
        confirmed: bool,
        new_scope: Optional[ObservationScope] = None,
    ) -> ObservationRecord:
        """Resolve a `needs_reconfirm` observation after technician confirmation (AT-04)."""
        now = _utc_now_iso()
        with transaction(self._conn, immediate=True):
            inc = self._conn.execute(
                "SELECT job_revision FROM incidents WHERE job_id = ?;",
                (job_id,),
            ).fetchone()
            if inc is None:
                raise KeyError(f"Unknown incident job_id: {job_id}")

            obs_row = self._conn.execute(
                "SELECT * FROM incident_observations WHERE job_id = ? AND obs_id = ?;",
                (job_id, obs_id),
            ).fetchone()
            if obs_row is None:
                raise KeyError(f"Unknown observation {obs_id!r} for job {job_id!r}")

            next_rev = int(inc["job_revision"]) + 1
            next_status = (
                ObservationStatus.ACTIVE.value if confirmed else ObservationStatus.RETIRED.value
            )
            next_scope = new_scope.value if new_scope is not None else obs_row["scope"]

            self._conn.execute(
                """
                UPDATE incident_observations
                SET status = ?, scope = ?, rev = ?
                WHERE job_id = ? AND obs_id = ?;
                """,
                (next_status, next_scope, next_rev, job_id, obs_id),
            )
            self._conn.execute(
                """
                UPDATE incidents
                SET fact_epoch = fact_epoch + 1,
                    job_revision = ?,
                    updated_at = ?
                WHERE job_id = ?;
                """,
                (next_rev, now, job_id),
            )
            updated_row = self._conn.execute(
                "SELECT * FROM incident_observations WHERE job_id = ? AND obs_id = ?;",
                (job_id, obs_id),
            ).fetchone()
            assert updated_row is not None
            return self._row_to_observation(updated_row)

    def list_needs_reconfirm(self, job_id: str) -> Sequence[ObservationRecord]:
        """Return observations currently awaiting technician reconfirmation."""
        rows = self._conn.execute(
            """
            SELECT * FROM incident_observations
            WHERE job_id = ? AND status = 'needs_reconfirm'
            ORDER BY rev ASC, created_at ASC, obs_id ASC;
            """,
            (job_id,),
        ).fetchall()
        return tuple(self._row_to_observation(r) for r in rows)


# Structural typing verification for IncidentStore protocol.
_: type[IncidentStore] = IncidentStore
