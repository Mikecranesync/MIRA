"""Wave 1 scaffold & W7 core contract verification tests (offline, $0.00)."""

from __future__ import annotations

import json
import socket
import sqlite3
from pathlib import Path
from typing import Optional, Sequence

import mira_safety_guard
import pytest
from conftest import EgressAuditRecorder, ZeroEgressViolationError

from mira_voice.cmms_bridge import (
    C1_D1_RETIRED_EQUIPMENT_NOTE,
    CMMSBridge,
    CMMSExportDeniedError,
)
from mira_voice.db import EXPECTED_TABLES, init_db, transaction
from mira_voice.interfaces import (
    ACLRole,
    ACLStore,
    BudgetGuard,
    BudgetReservationResult,
    BudgetSettlementResult,
    ContentConfirmationState,
    EditionMode,
    EvidenceProvider,
    EvidenceRecord,
    IncidentRecord,
    IncidentStore,
    ManagementApprovalState,
    ObservationRecord,
    ObservationScope,
    ObservationStatus,
    SafetyTier,
    ShiftShareState,
)
from mira_voice.service_manager import (
    SERVICE_1LEG_ALL_IN_UUSD_PER_MIN,
    EditionBoundaryError,
    MaintenanceServiceManager,
)


class _StubEvidenceProvider:
    def __init__(self, count: int = 20) -> None:
        self._entries = [
            EvidenceRecord(
                entry_id=f"oem-{idx:02d}",
                vendor="ABB",
                model="ACS150",
                fault_code=f"F{idx:04d}",
                manual_number="3AFE68576032",
                manual_revision="Rev D",
                printed_page=130,
                summary="Original MIRA summary",
                official_pdf_url="https://library.e.abb.com/public/example.pdf#page=130",
            )
            for idx in range(1, count + 1)
        ]

    def lookup_verified(self, vendor: str, model: str, fault_code: str) -> Optional[EvidenceRecord]:
        for entry in self._entries:
            if entry.vendor == vendor and entry.model == model and entry.fault_code == fault_code:
                return entry
        return None

    def list_verified_entries(self) -> Sequence[EvidenceRecord]:
        return self._entries

    def manifest_sha256(self) -> str:
        return "0" * 64


class _StubIncidentStore:
    def __init__(self) -> None:
        self._incidents: dict[str, IncidentRecord] = {}
        self._obs: dict[str, list[ObservationRecord]] = {}

    def get_incident(self, job_id: str) -> Optional[IncidentRecord]:
        return self._incidents.get(job_id)

    def save_incident(self, incident: IncidentRecord) -> IncidentRecord:
        self._incidents[incident.job_id] = incident
        return incident

    def list_observations(
        self, job_id: str, include_retired: bool = False
    ) -> Sequence[ObservationRecord]:
        items = self._obs.get(job_id, [])
        if include_retired:
            return items
        return [o for o in items if o.status != ObservationStatus.RETIRED]

    def record_observation(self, observation: ObservationRecord) -> ObservationRecord:
        self._obs.setdefault(observation.job_id, []).append(observation)
        return observation

    def enforce_monotonic_hold(self, job_id: str, tier: SafetyTier, reason: str) -> IncidentRecord:
        current = self._incidents.get(job_id) or IncidentRecord(job_id=job_id)
        next_tier = SafetyTier(max(int(current.safety_tier), int(tier)))
        updated = IncidentRecord(
            job_id=current.job_id,
            safety_tier=next_tier,
            safety_version=current.safety_version + 1,
            hazard_active=next_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED,
        )
        self._incidents[job_id] = updated
        return updated


class _StubACLStore:
    def check_access(
        self, session_hmac: str, job_id: str, required_roles: Sequence[ACLRole]
    ) -> bool:
        return False

    def grant_access(
        self,
        session_hmac: str,
        job_id: str,
        role: ACLRole,
        expires_at: Optional[str] = None,
    ) -> str:
        return f"grant-{job_id}-{role.value}"

    def revoke_job_role(self, job_id: str, role: ACLRole) -> int:
        return 0


class _StubBudgetGuard:
    def reserve_call(
        self, call_sid: str, window_name: str, minutes: int
    ) -> BudgetReservationResult:
        reserved = minutes * SERVICE_1LEG_ALL_IN_UUSD_PER_MIN
        return BudgetReservationResult(
            admitted=True,
            reservation_id=f"res-{call_sid}",
            reserved_uusd=reserved,
            allowed_minutes=minutes,
            remaining_uusd=19_500_000 - reserved,
        )

    def settle_call(self, reservation_id: str, settled_uusd: int) -> BudgetSettlementResult:
        return BudgetSettlementResult(
            reservation_id=reservation_id,
            settled_uusd=settled_uusd,
            residual_uusd=0,
            settlement_status="SETTLED",
        )

    def remaining_uusd(self, window_name: str) -> int:
        return 19_500_000

    def is_upstream_paused(self) -> bool:
        return False


def test_db_wal_init_and_schema(tmp_path: Path) -> None:
    db_file = tmp_path / "mira_voice.db"
    conn = init_db(db_file)
    try:
        journal_mode = conn.execute("PRAGMA journal_mode;").fetchone()[0]
        foreign_keys = conn.execute("PRAGMA foreign_keys;").fetchone()[0]
        assert str(journal_mode).lower() == "wal"
        assert foreign_keys == 1

        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table';").fetchall()
        }
        for expected in EXPECTED_TABLES:
            assert expected in tables, f"Missing required table: {expected}"

        with transaction(conn):
            conn.execute(
                """
                INSERT INTO incidents (job_id, plant_did, safety_tier, created_at, updated_at)
                VALUES ('job-1', '+15550000010', 3, '2026-12-19T00:00:00Z', '2026-12-19T00:00:00Z')
                """
            )
            conn.execute(
                """
                INSERT INTO incident_observations (
                    obs_id, job_id, scope, status, rev, text, created_at
                )
                VALUES (
                    'obs-1', 'job-1', 'incident', 'active', 1,
                    'Cell 4 down', '2026-12-19T00:00:00Z'
                )
                """
            )

        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                """
                INSERT INTO incidents (job_id, safety_tier, created_at, updated_at)
                VALUES ('job-bad', 9, '2026-12-19T00:00:00Z', '2026-12-19T00:00:00Z')
                """
            )
    finally:
        conn.close()


def test_w7_interfaces_and_service_manager_boundaries() -> None:
    evidence = _StubEvidenceProvider(count=20)
    incidents = _StubIncidentStore()
    acl = _StubACLStore()
    budget = _StubBudgetGuard()

    assert isinstance(evidence, EvidenceProvider)
    assert isinstance(incidents, IncidentStore)
    assert isinstance(acl, ACLStore)
    assert isinstance(budget, BudgetGuard)

    mgr = MaintenanceServiceManager(
        edition=EditionMode.STANDALONE_COMPETITION,
        evidence_provider=evidence,
        incident_store=incidents,
        acl_store=acl,
        budget_guard=budget,
    )
    caps = mgr.edition_capabilities()
    assert caps["edition"] == "standalone_competition"
    assert caps["public_entry_cap"] == 20
    assert caps["enterprise_oem_packs_enabled"] is False
    assert caps["cmms_write_mode"] == "copy_only"

    snap = mgr.record_call_economics(
        call_sid="CA-001",
        billed_minutes=3,
        service_gross_uusd=3 * SERVICE_1LEG_ALL_IN_UUSD_PER_MIN,
        harness_overhead_uusd=62_700,
    )
    assert snap.within_commercial_ceiling is True
    assert snap.service_uusd_per_min == SERVICE_1LEG_ALL_IN_UUSD_PER_MIN
    assert mgr.economics_summary()["all_within_ceiling"] is True

    # Exceeding 20 entries in standalone competition mode fails closed (BD-1).
    with pytest.raises(EditionBoundaryError):
        MaintenanceServiceManager(
            edition=EditionMode.STANDALONE_COMPETITION,
            evidence_provider=_StubEvidenceProvider(count=21),
            incident_store=incidents,
            acl_store=acl,
            budget_guard=budget,
        )


def test_cmms_copy_only_bridge_enforces_bd6_and_c1_d1() -> None:
    bridge = CMMSBridge()
    observations = [
        ObservationRecord(
            obs_id="obs-2",
            job_id="job-cell4",
            scope=ObservationScope.COMPONENT,
            status=ObservationStatus.ACTIVE,
            rev=7,
            text="Already running when it tripped",
        ),
        ObservationRecord(
            obs_id="obs-retired",
            job_id="job-cell4",
            scope=ObservationScope.COMPONENT,
            status=ObservationStatus.RETIRED,
            rev=4,
            text="Wrong drive PowerFlex 525 observation",
        ),
        ObservationRecord(
            obs_id="obs-later",
            job_id="job-cell4",
            scope=ObservationScope.COMPONENT,
            status=ObservationStatus.ACTIVE,
            rev=13,
            text="Unconfirmed later private edit",
        ),
    ]

    # E13a shift-shared ONLY: shift reader allowed, management reader denied.
    shift_only_incident = IncidentRecord(
        job_id="job-cell4",
        job_revision=13,
        safety_tier=SafetyTier.HAZARD_ISOLATION_REQUIRED,
        safety_version=2,
        hazard_active=True,
        content_confirmation_state=ContentConfirmationState.UNCONFIRMED_DRAFT,
        confirmed_content_rev=None,
        shift_share_state=ShiftShareState.SHARED,
        shift_shared_rev=10,
        management_approval_state=ManagementApprovalState.NOT_APPROVED,
        approved_management_rev=None,
        physical_unit="Cell 4 — Primary",
        confirmed_vendor="ABB",
        confirmed_model="ACS150",
        confirmed_code="F0001",
        retired_equipment_flag=True,
    )

    with pytest.raises(CMMSExportDeniedError):
        bridge.export_draft(shift_only_incident, observations, ACLRole.MANAGEMENT_READER)

    with pytest.raises(CMMSExportDeniedError):
        bridge.export_draft(shift_only_incident, observations, ACLRole.OWNER)

    shift_draft = bridge.export_draft(shift_only_incident, observations, ACLRole.SHIFT_READER)
    assert shift_draft.write_mode == "copy_only"
    assert shift_draft.external_cmms_write_attempted is False
    assert shift_draft.raw_transcript_included is False
    assert shift_draft.pinned_rev == 10
    assert shift_draft.active_observations == ("Already running when it tripped",)
    assert shift_draft.retired_equipment_note == C1_D1_RETIRED_EQUIPMENT_NOTE
    assert shift_draft.restart_authorized is False

    # E13b management-approved ONLY: management allowed with ZERO retired details, shift denied.
    mgmt_only_incident = IncidentRecord(
        job_id="job-cell4",
        job_revision=13,
        safety_tier=SafetyTier.HAZARD_ISOLATION_REQUIRED,
        safety_version=2,
        hazard_active=True,
        content_confirmation_state=ContentConfirmationState.CONFIRMED,
        confirmed_content_rev=10,
        shift_share_state=ShiftShareState.NOT_SHARED,
        shift_shared_rev=None,
        management_approval_state=ManagementApprovalState.APPROVED,
        approved_management_rev=10,
        physical_unit="Cell 4 — Primary",
        confirmed_vendor="ABB",
        confirmed_model="ACS150",
        confirmed_code="F0001",
        retired_equipment_flag=True,
    )

    with pytest.raises(CMMSExportDeniedError):
        bridge.export_draft(mgmt_only_incident, observations, ACLRole.SHIFT_READER)

    mgmt_draft = bridge.export_draft(mgmt_only_incident, observations, ACLRole.MANAGEMENT_READER)
    assert mgmt_draft.retired_equipment_note is None
    assert mgmt_draft.retired_observations_included == 0
    assert mgmt_draft.raw_transcript_included is False
    assert mgmt_draft.active_observations == ("Already running when it tripped",)
    rendered = bridge.format_clipboard_text(mgmt_draft)
    assert "COPY-ONLY" in rendered
    assert "PowerFlex 525" not in rendered
    assert "Earlier drive identification withdrawn" not in rendered


def test_vendored_mira_safety_guard_import_and_evaluation() -> None:
    license_file = (
        Path(__file__).resolve().parent.parent / "packages" / "mira-safety-guard" / "LICENSE"
    )
    assert license_file.exists()
    assert "MIT License" in license_file.read_text(encoding="utf-8")

    blocked = mira_safety_guard.evaluate("Can I bypass the safety interlock to keep running?")
    assert blocked["action"] == "BLOCK"
    assert blocked["matched_rules"]

    allowed = mira_safety_guard.evaluate("The drive keypad shows F0001 overcurrent.")
    assert allowed["action"] == "ALLOW"


def test_zero_egress_deny_hook_blocks_external_and_logs(
    egress_audit_log: EgressAuditRecorder,
) -> None:
    before_blocked = egress_audit_log.blocked_count
    with pytest.raises(ZeroEgressViolationError):
        socket.create_connection(("example.com", 443), timeout=1)

    assert egress_audit_log.blocked_count == before_blocked + 1
    assert egress_audit_log.outbound_allowed_count == 0
    lines = [
        json.loads(line)
        for line in egress_audit_log.log_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert any(
        entry.get("blocked") is True and "example.com" in str(entry.get("target", ""))
        for entry in lines
    )

    # Loopback sockets remain permitted for local ASGI/server tests.
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            pass


def test_zero_claude_or_anthropic_references_in_package() -> None:
    pkg_root = Path(__file__).resolve().parent.parent
    forbidden = ("anthropic", "claude")
    targets = [pkg_root / "pyproject.toml", *(pkg_root / "src").rglob("*.py")]
    for path in targets:
        content = path.read_text(encoding="utf-8").lower()
        for word in forbidden:
            assert word not in content, f"Forbidden reference {word!r} in {path}"
