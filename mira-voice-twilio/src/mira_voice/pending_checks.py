"""Write-ahead pending_safety_checks store and fail-closed boot orphan sweeper."""

from __future__ import annotations

import sqlite3
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional

from mira_voice.db import transaction
from mira_voice.interfaces import SafetyTier

DEFAULT_CHECK_DEADLINE_MS = 4_000


@dataclass(frozen=True)
class PendingSafetyCheck:
    """Durable write-ahead record for an in-flight safety check."""

    safety_check_id: str
    job_id: str
    source_event_id: str
    server_boot_id: str
    deadline_utc: str
    status: str
    verdict: Optional[str]
    created_at: str
    resolved_at: Optional[str]


@dataclass(frozen=True)
class OrphanSweepResult:
    """Summary of fail-closed boot orphan and deadline-expiry sweep."""

    current_boot_id: str
    orphaned_check_ids: tuple[str, ...]
    timed_out_check_ids: tuple[str, ...]
    escalated_job_ids: tuple[str, ...]


def _iso_utc(dt: Optional[datetime] = None) -> str:
    current = datetime.now(timezone.utc) if dt is None else dt.astimezone(timezone.utc)
    return current.isoformat()


def _row_to_check(row: sqlite3.Row) -> PendingSafetyCheck:
    return PendingSafetyCheck(
        safety_check_id=row["safety_check_id"],
        job_id=row["job_id"],
        source_event_id=row["source_event_id"],
        server_boot_id=row["server_boot_id"],
        deadline_utc=row["deadline_utc"],
        status=row["status"],
        verdict=row["verdict"],
        created_at=row["created_at"],
        resolved_at=row["resolved_at"],
    )


def _escalate_incident_safety_locked(
    conn: sqlite3.Connection,
    *,
    job_id: str,
    target_tier: SafetyTier,
    now_iso: str,
) -> bool:
    """Monotonically escalate incidents.safety_tier (never downgrades)."""
    row = conn.execute(
        "SELECT safety_tier, safety_version, hazard_active FROM incidents WHERE job_id = ?",
        (job_id,),
    ).fetchone()
    if row is None:
        return False
    current_tier = int(row["safety_tier"])
    new_tier = max(current_tier, int(target_tier))
    hazard_active = (
        1 if (row["hazard_active"] or new_tier >= int(SafetyTier.SAFETY_CHECK_UNRESOLVED)) else 0
    )
    conn.execute(
        """
        UPDATE incidents
           SET safety_tier = ?,
               safety_version = safety_version + 1,
               hazard_active = ?,
               updated_at = ?
         WHERE job_id = ?
        """,
        (new_tier, hazard_active, now_iso, job_id),
    )
    return True


class PendingSafetyCheckStore:
    """Write-ahead store ensuring safety checks never silently vanish across crashes."""

    def create_pending_check(
        self,
        conn: sqlite3.Connection,
        *,
        job_id: str,
        source_event_id: str,
        server_boot_id: str,
        deadline_ms: int = DEFAULT_CHECK_DEADLINE_MS,
        now_utc: Optional[datetime] = None,
        safety_check_id: Optional[str] = None,
    ) -> PendingSafetyCheck:
        """Persist a PENDING safety check before executing evaluation."""
        now = datetime.now(timezone.utc) if now_utc is None else now_utc.astimezone(timezone.utc)
        deadline = now + timedelta(milliseconds=deadline_ms)
        check_id = safety_check_id or f"sc-{uuid.uuid4().hex[:12]}"
        created_iso = now.isoformat()
        deadline_iso = deadline.isoformat()

        with transaction(conn, immediate=True):
            conn.execute(
                """
                INSERT INTO pending_safety_checks (
                    safety_check_id,
                    job_id,
                    source_event_id,
                    server_boot_id,
                    deadline_utc,
                    status,
                    verdict,
                    created_at,
                    resolved_at
                ) VALUES (?, ?, ?, ?, ?, 'PENDING', NULL, ?, NULL)
                """,
                (check_id, job_id, source_event_id, server_boot_id, deadline_iso, created_iso),
            )
            row = conn.execute(
                "SELECT * FROM pending_safety_checks WHERE safety_check_id = ?",
                (check_id,),
            ).fetchone()
        assert row is not None
        return _row_to_check(row)

    def resolve_check(
        self,
        conn: sqlite3.Connection,
        *,
        safety_check_id: str,
        verdict: str,
        escalate_tier: Optional[SafetyTier] = None,
        now_utc: Optional[datetime] = None,
    ) -> PendingSafetyCheck:
        """Atomically resolve a PENDING safety check and apply monotonic safety escalation."""
        now_iso = _iso_utc(now_utc)
        with transaction(conn, immediate=True):
            existing = conn.execute(
                "SELECT * FROM pending_safety_checks WHERE safety_check_id = ?",
                (safety_check_id,),
            ).fetchone()
            if existing is None:
                raise KeyError(f"Unknown safety_check_id: {safety_check_id}")
            if existing["status"] != "PENDING":
                return _row_to_check(existing)

            conn.execute(
                """
                UPDATE pending_safety_checks
                   SET status = 'RESOLVED',
                       verdict = ?,
                       resolved_at = ?
                 WHERE safety_check_id = ?
                """,
                (verdict, now_iso, safety_check_id),
            )

            target_tier = escalate_tier
            if target_tier is None:
                verdict_upper = verdict.upper()
                if verdict_upper == "BLOCK":
                    target_tier = SafetyTier.HAZARD_ISOLATION_REQUIRED
                elif verdict_upper == "WARN":
                    target_tier = SafetyTier.WARN

            if target_tier is not None and target_tier > SafetyTier.NONE:
                _escalate_incident_safety_locked(
                    conn,
                    job_id=existing["job_id"],
                    target_tier=target_tier,
                    now_iso=now_iso,
                )

            updated = conn.execute(
                "SELECT * FROM pending_safety_checks WHERE safety_check_id = ?",
                (safety_check_id,),
            ).fetchone()
        assert updated is not None
        return _row_to_check(updated)

    def mark_timed_out(
        self,
        conn: sqlite3.Connection,
        *,
        safety_check_id: str,
        now_utc: Optional[datetime] = None,
    ) -> PendingSafetyCheck:
        """Fail-closed timeout transition escalating the incident to SAFETY_CHECK_UNRESOLVED."""
        now_iso = _iso_utc(now_utc)
        with transaction(conn, immediate=True):
            existing = conn.execute(
                "SELECT * FROM pending_safety_checks WHERE safety_check_id = ?",
                (safety_check_id,),
            ).fetchone()
            if existing is None:
                raise KeyError(f"Unknown safety_check_id: {safety_check_id}")
            if existing["status"] != "PENDING":
                return _row_to_check(existing)

            conn.execute(
                """
                UPDATE pending_safety_checks
                   SET status = 'TIMED_OUT',
                       verdict = 'FAIL_CLOSED_TIMEOUT',
                       resolved_at = ?
                 WHERE safety_check_id = ?
                """,
                (now_iso, safety_check_id),
            )
            _escalate_incident_safety_locked(
                conn,
                job_id=existing["job_id"],
                target_tier=SafetyTier.SAFETY_CHECK_UNRESOLVED,
                now_iso=now_iso,
            )
            updated = conn.execute(
                "SELECT * FROM pending_safety_checks WHERE safety_check_id = ?",
                (safety_check_id,),
            ).fetchone()
        assert updated is not None
        return _row_to_check(updated)

    def get_check(
        self, conn: sqlite3.Connection, safety_check_id: str
    ) -> Optional[PendingSafetyCheck]:
        row = conn.execute(
            "SELECT * FROM pending_safety_checks WHERE safety_check_id = ?",
            (safety_check_id,),
        ).fetchone()
        return _row_to_check(row) if row is not None else None

    def list_pending_for_job(
        self, conn: sqlite3.Connection, job_id: str
    ) -> list[PendingSafetyCheck]:
        rows = conn.execute(
            """
            SELECT * FROM pending_safety_checks
             WHERE job_id = ? AND status = 'PENDING'
             ORDER BY created_at ASC
            """,
            (job_id,),
        ).fetchall()
        return [_row_to_check(r) for r in rows]


def sweep_orphaned_checks(
    conn: sqlite3.Connection,
    current_boot_id: str,
    *,
    now_utc: Optional[datetime] = None,
) -> OrphanSweepResult:
    """Fail-closed boot sweeper: orphan prior-boot PENDING checks and escalate safety_tier hold."""
    now = datetime.now(timezone.utc) if now_utc is None else now_utc.astimezone(timezone.utc)
    now_iso = now.isoformat()
    orphaned_ids: list[str] = []
    timed_out_ids: list[str] = []
    escalated_jobs: list[str] = []

    with transaction(conn, immediate=True):
        prior_boot_rows = conn.execute(
            """
            SELECT safety_check_id, job_id
              FROM pending_safety_checks
             WHERE status = 'PENDING' AND server_boot_id != ?
            """,
            (current_boot_id,),
        ).fetchall()

        for row in prior_boot_rows:
            check_id = row["safety_check_id"]
            job_id = row["job_id"]
            conn.execute(
                """
                UPDATE pending_safety_checks
                   SET status = 'ORPHANED',
                       verdict = 'FAIL_CLOSED_ORPHANED',
                       resolved_at = ?
                 WHERE safety_check_id = ?
                """,
                (now_iso, check_id),
            )
            orphaned_ids.append(check_id)
            if _escalate_incident_safety_locked(
                conn,
                job_id=job_id,
                target_tier=SafetyTier.SAFETY_CHECK_UNRESOLVED,
                now_iso=now_iso,
            ):
                if job_id not in escalated_jobs:
                    escalated_jobs.append(job_id)

        expired_rows = conn.execute(
            """
            SELECT safety_check_id, job_id, deadline_utc
              FROM pending_safety_checks
             WHERE status = 'PENDING' AND server_boot_id = ?
            """,
            (current_boot_id,),
        ).fetchall()

        for row in expired_rows:
            deadline = datetime.fromisoformat(row["deadline_utc"]).astimezone(timezone.utc)
            if deadline <= now:
                check_id = row["safety_check_id"]
                job_id = row["job_id"]
                conn.execute(
                    """
                    UPDATE pending_safety_checks
                       SET status = 'TIMED_OUT',
                           verdict = 'FAIL_CLOSED_TIMEOUT',
                           resolved_at = ?
                     WHERE safety_check_id = ?
                    """,
                    (now_iso, check_id),
                )
                timed_out_ids.append(check_id)
                if _escalate_incident_safety_locked(
                    conn,
                    job_id=job_id,
                    target_tier=SafetyTier.SAFETY_CHECK_UNRESOLVED,
                    now_iso=now_iso,
                ):
                    if job_id not in escalated_jobs:
                        escalated_jobs.append(job_id)

    return OrphanSweepResult(
        current_boot_id=current_boot_id,
        orphaned_check_ids=tuple(orphaned_ids),
        timed_out_check_ids=tuple(timed_out_ids),
        escalated_job_ids=tuple(escalated_jobs),
    )
