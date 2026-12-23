"""Single authoritative IncidentController coordinating voice, companion, safety, and DB.

Connects ConversationRelayGateway, FastAPI companion/Twilio routes, SQLiteIncidentLedger,
safety_enforcer, equipment_id, manual_discovery, verification_gate, sender_gate,
reporting, acl_auth, pending_checks, and run_budget against ONE committed SQLite record.
"""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import sqlite3
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional, Sequence

from mira_voice.acl_auth import SQLiteACLStore
from mira_voice.db import transaction
from mira_voice.equipment_id import (
    EquipmentIdentity,
    PhysicalUnitConfirmation,
    PhysicalUnitStatus,
    extract_equipment_identity,
    extract_fault_codes,
)
from mira_voice.incident_ledger import SQLiteIncidentLedger
from mira_voice.interfaces import (
    EvidenceProvider,
    EvidenceRecord,
    IncidentRecord,
    ManualDiscoveryProvider,
    ManualDiscoveryResult,
    ObservationRecord,
    ObservationScope,
    ObservationStatus,
    SafetyTier,
)
from mira_voice.manual_discovery import normalize_manufacturer_slug
from mira_voice.pending_checks import PendingSafetyCheckStore, sweep_orphaned_checks
from mira_voice.reporting import ReportingService
from mira_voice.safety_enforcer import (
    HOLD_REFUSAL_MESSAGE,
    TERMINAL_EMERGENCY_MESSAGE,
    HoldEnforcementResult,
    OutboundScreenResult,
    enforce_incident_hold,
    screen_outbound_reply,
)
from mira_voice.sse_broker import SafetyHeader, SSEBroker
from mira_voice.verification_gate import VerificationGate, VerificationGateDecision

_FABRICATED_CITATION_RE = re.compile(
    r"(?:\bmanual\s+[A-Z0-9][A-Z0-9._-]{2,}|\b(?:page|p\.)\s*\d+\b|\brev(?:ision)?\s+[A-Z0-9]+\b)",
    re.I,
)

_UNREADABLE_CODE_RE = re.compile(
    r"\b(?:code|fault|display|screen|label|nameplate)\b.{0,30}\b(?:unreadable|blank|dark|scratched|can'?t\s+read|cannot\s+read|illegible)\b"
    r"|\b(?:unreadable|illegible)\s+(?:code|fault|display|label|nameplate)\b",
    re.I,
)

_OUTAGE_EVENT_RE = re.compile(
    r"\b(?:conveyor|line|pump|motor|machine|drive)(?:\s+[A-Z0-9-]+)?\s+(?:is\s+)?"
    r"(?:stopped|down|tripped|faulted|stalled|shut\s+down)\b",
    re.I,
)

_UNCERTAIN_OBS_RE = re.compile(
    r"\b(?:maybe|might\s+be|not\s+sure|think\s+it|looks\s+like|possibly|uncertain)\b",
    re.I,
)

_PRIMARY_UNIT_RE = re.compile(
    r"\b(?:primary|main|active)\s+(?:drive|unit|vfd|motor)\b",
    re.I,
)

_RECAP_REQUEST_RE = re.compile(
    r"\b(?:recap|read\s+(?:my|the)\s+notes|what\s+do\s+we\s+have|factual\s+summary|read\s+back)\b",
    re.I,
)

_CALL_END_RE = re.compile(
    r"\b(?:end\s+(?:the\s+)?call|hang\s+up|goodbye|bye\s+mira|we'?re\s+done)\b",
    re.I,
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _utc_iso(dt: Optional[datetime] = None) -> str:
    return (_utc_now() if dt is None else dt.astimezone(timezone.utc)).isoformat()


@dataclass
class VerifiedEvidenceCache:
    """Tracks verified OEM evidence per job and asset_epoch."""

    by_job_epoch: dict[tuple[str, int], list[EvidenceRecord]] = field(default_factory=dict)

    def set_for(self, job_id: str, asset_epoch: int, records: Sequence[EvidenceRecord]) -> None:
        self.by_job_epoch[(job_id, asset_epoch)] = list(records)

    def get_for(self, job_id: str, asset_epoch: int) -> list[EvidenceRecord]:
        return list(self.by_job_epoch.get((job_id, asset_epoch), ()))


class IncidentController:
    """Single authoritative coordinator backed by durable SQLite WAL storage."""

    def __init__(
        self,
        *,
        conn: sqlite3.Connection,
        acl_store: SQLiteACLStore,
        reporting: ReportingService,
        sse_broker: Optional[SSEBroker] = None,
        manual_discovery: Optional[ManualDiscoveryProvider] = None,
        oem_store: Optional[EvidenceProvider] = None,
        citations_by_job: Optional[dict[str, list[EvidenceRecord]]] = None,
        known_fixture_models: Optional[set[tuple[str, str]]] = None,
        server_boot_id: str = "boot-local",
        hmac_secret: Optional[bytes] = None,
        wall_clock: Callable[[], datetime] = _utc_now,
    ) -> None:
        self.conn = conn
        self.ledger = SQLiteIncidentLedger(conn)
        self.acl_store = acl_store
        self.reporting = reporting
        self.sse_broker = sse_broker
        self.manual_discovery = manual_discovery
        self.oem_store = oem_store
        self.citations_by_job: dict[str, list[EvidenceRecord]] = (
            citations_by_job if citations_by_job is not None else {}
        )
        self.verification_gate = VerificationGate()
        self.pending_store = PendingSafetyCheckStore()
        self.server_boot_id = server_boot_id
        self._hmac_secret = hmac_secret or b"mira-ws-session-secret-local"
        self._wall_clock = wall_clock
        self.evidence_cache = VerifiedEvidenceCache()
        self._known_fixture_models: set[tuple[str, str]] = (
            known_fixture_models
            if known_fixture_models is not None
            else {
                ("Allen-Bradley", "PowerFlex 525"),
                ("Allen-Bradley", "PowerFlex 755"),
                ("ABB", "ACS150"),
                ("ABB", "ACS355"),
                ("ABB", "ACS580"),
                ("Siemens", "SINAMICS G120"),
            }
        )
        # Crash recovery on startup: orphan any prior-boot PENDING checks fail-closed.
        self.last_orphan_sweep = sweep_orphaned_checks(
            self.conn, self.server_boot_id, now_utc=self._wall_clock()
        )

    # ------------------------------------------------------------------
    # Single-use pre-authenticated WebSocket session tokens
    # ------------------------------------------------------------------

    def _hash_ws_token(self, raw_token: str) -> str:
        return hmac.new(
            self._hmac_secret,
            f"ws_token:{raw_token}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()

    def issue_ws_token(
        self,
        *,
        call_sid: str,
        job_id: str,
        plant_did: str = "",
        ttl_seconds: int = 300,
    ) -> str:
        """Issue a single-use WebSocket token bound to (call_sid, job_id, plant_did)."""
        raw_token = secrets.token_urlsafe(24)
        token_hmac = self._hash_ws_token(raw_token)
        now = self._wall_clock()
        expires = now + timedelta(seconds=ttl_seconds)
        with transaction(self.conn, immediate=True):
            self.conn.execute(
                """
                INSERT INTO ws_session_tokens
                    (token_hmac, call_sid, job_id, plant_did, expires_at, consumed_at, created_at)
                VALUES (?, ?, ?, ?, ?, NULL, ?)
                """,
                (token_hmac, call_sid, job_id, plant_did, expires.isoformat(), now.isoformat()),
            )
        return raw_token

    def consume_ws_token(self, raw_token: str) -> Optional[dict[str, str]]:
        """Atomically consume a single-use WS token; returns bound metadata or None."""
        if not raw_token or not raw_token.strip():
            return None
        token_hmac = self._hash_ws_token(raw_token.strip())
        now = self._wall_clock()
        with transaction(self.conn, immediate=True):
            row = self.conn.execute(
                "SELECT * FROM ws_session_tokens WHERE token_hmac = ?",
                (token_hmac,),
            ).fetchone()
            if row is None:
                return None
            if row["consumed_at"] is not None:
                return None
            expires_at = datetime.fromisoformat(str(row["expires_at"])).astimezone(timezone.utc)
            if expires_at <= now:
                return None
            self.conn.execute(
                "UPDATE ws_session_tokens SET consumed_at = ? WHERE token_hmac = ?",
                (now.isoformat(), token_hmac),
            )
            return {
                "call_sid": str(row["call_sid"]),
                "job_id": str(row["job_id"]),
                "plant_did": str(row["plant_did"]),
            }

    # ------------------------------------------------------------------
    # Event deduplication (without dropping distinct utterances)
    # ------------------------------------------------------------------

    def record_event_once(
        self,
        *,
        event_id: str,
        job_id: str,
        call_sid: str,
        event_type: str,
    ) -> bool:
        """Record event_id atomically. Returns True if new, False if duplicate."""
        if not event_id:
            return True
        now_iso = _utc_iso(self._wall_clock())
        with transaction(self.conn, immediate=True):
            existing = self.conn.execute(
                "SELECT 1 FROM processed_events WHERE event_id = ?",
                (event_id,),
            ).fetchone()
            if existing is not None:
                return False
            self.conn.execute(
                """
                INSERT INTO processed_events (event_id, job_id, call_sid, event_type, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (event_id, job_id, call_sid, event_type, now_iso),
            )
        return True

    # ------------------------------------------------------------------
    # Authoritative incident load / create & SSE broadcast
    # ------------------------------------------------------------------

    def load_or_create_incident(
        self,
        *,
        job_id: str,
        plant_did: str = "",
        call_sid: Optional[str] = None,
    ) -> IncidentRecord:
        """Load committed incident from SQLite (never resetting safety_tier) or create it."""
        existing = self.ledger.get_incident(job_id)
        if existing is not None:
            if call_sid and existing.active_call_sid != call_sid:
                now_iso = _utc_iso(self._wall_clock())
                with transaction(self.conn, immediate=True):
                    self.conn.execute(
                        "UPDATE incidents SET active_call_sid = ?, updated_at = ? WHERE job_id = ?",
                        (call_sid, now_iso, job_id),
                    )
                refreshed = self.ledger.get_incident(job_id)
                assert refreshed is not None
                return refreshed
            return existing

        return self.ledger.save_incident(
            IncidentRecord(
                job_id=job_id,
                plant_did=plant_did,
                active_call_sid=call_sid,
                job_revision=0,
            )
        )

    def clear_active_call(self, *, job_id: str, call_sid: Optional[str] = None) -> None:
        """Clear incidents.active_call_sid on call disconnect so callback recovery can attach."""
        if not job_id:
            return
        now_iso = _utc_iso(self._wall_clock())
        with transaction(self.conn, immediate=True):
            if call_sid:
                self.conn.execute(
                    """
                    UPDATE incidents
                    SET active_call_sid = NULL, updated_at = ?
                    WHERE job_id = ? AND active_call_sid = ?
                    """,
                    (now_iso, job_id, call_sid),
                )
            else:
                self.conn.execute(
                    "UPDATE incidents SET active_call_sid = NULL, updated_at = ? WHERE job_id = ?",
                    (now_iso, job_id),
                )

    def publish_sse(
        self,
        job_id: str,
        event_name: str,
        payload: Optional[dict[str, Any]] = None,
    ) -> None:
        """Publish an authoritative SSE update with the current live SafetyHeader."""
        if self.sse_broker is None:
            return
        inc = self.ledger.get_incident(job_id)
        if inc is None:
            return
        self.sse_broker.publish(
            job_id,
            event_name,
            SafetyHeader.from_incident(inc),
            payload or {},
        )

    # ------------------------------------------------------------------
    # Safety-first ingress screening (runs BEFORE partials/wait/409/LLM)
    # ------------------------------------------------------------------

    def screen_input_safety(
        self,
        *,
        job_id: str,
        text: str,
        source_event_id: str,
        expected_revision: Optional[int] = None,
    ) -> HoldEnforcementResult:
        """Write-ahead pending check + Layer-1/2 monotonic safety enforcement."""
        check_id: Optional[str] = None
        try:
            if self.ledger.get_incident(job_id) is None:
                self.load_or_create_incident(job_id=job_id)
            pending = self.pending_store.create_pending_check(
                self.conn,
                job_id=job_id,
                source_event_id=source_event_id,
                server_boot_id=self.server_boot_id,
                now_utc=self._wall_clock(),
            )
            check_id = pending.safety_check_id

            result = enforce_incident_hold(
                self.ledger,
                job_id,
                text,
                expected_revision=expected_revision,
            )
            self.pending_store.resolve_check(
                self.conn,
                safety_check_id=check_id,
                verdict=result.layer1.guard_action,
                escalate_tier=result.incident.safety_tier,
                now_utc=self._wall_clock(),
            )
            if result.hold_active or result.layer1.observed_tier > SafetyTier.NONE:
                self.publish_sse(
                    job_id,
                    "safety_hold_updated",
                    {
                        "safety_tier": int(result.incident.safety_tier),
                        "safety_version": result.incident.safety_version,
                        "hazard_active": result.incident.hazard_active,
                    },
                )
            return result
        except Exception:
            # Fail closed: DB or safety-check error MUST NEVER produce an all-clear!
            if check_id is not None:
                try:
                    self.pending_store.mark_timed_out(
                        self.conn, safety_check_id=check_id, now_utc=self._wall_clock()
                    )
                except Exception:
                    pass
            raise

    # ------------------------------------------------------------------
    # Equipment extraction, BD-5 3-scope correction & manual discovery
    # ------------------------------------------------------------------

    def process_equipment_and_observations(
        self,
        *,
        job_id: str,
        utterance: str,
    ) -> tuple[IncidentRecord, EquipmentIdentity, Optional[ManualDiscoveryResult], bool]:
        """Update authoritative SQLite equipment & 3-scope observations from an utterance.

        Returns (updated_incident, identity, discovery_result, equipment_corrected).
        """
        inc = self.load_or_create_incident(job_id=job_id)

        # Extract fresh signals from this utterance alone to detect corrections cleanly
        fresh = extract_equipment_identity(utterance, current=None)
        raw_unreadable = bool(_UNREADABLE_CODE_RE.search(utterance))
        is_primary_mention = bool(_PRIMARY_UNIT_RE.search(utterance))

        equipment_corrected = False
        has_prior_equip = bool(inc.confirmed_vendor or inc.confirmed_model)
        new_vendor = fresh.vendor
        new_model = fresh.model
        new_codes = extract_fault_codes(utterance)
        # Only treat the fault code as unreadable when NO explicit fault code is stated.
        # Historical symptom phrases (e.g. "display went dark before the trip") MUST NOT
        # wipe an explicitly stated fault code or an already-confirmed fault code.
        unreadable_code = raw_unreadable and not new_codes

        # Detect mid-incident equipment switch (e.g., PowerFlex 525 -> ABB ACS150)
        if has_prior_equip and (
            (new_model and inc.confirmed_model and new_model.lower() != inc.confirmed_model.lower())
            or (
                new_vendor
                and inc.confirmed_vendor
                and new_vendor.lower() != inc.confirmed_vendor.lower()
            )
        ):
            equipment_corrected = True
            vendor_changed = bool(
                new_vendor
                and inc.confirmed_vendor
                and new_vendor.lower() != inc.confirmed_vendor.lower()
            )
            target_vendor = new_vendor or inc.confirmed_vendor or ""
            target_model = (
                new_model if new_model else ("" if vendor_changed else (inc.confirmed_model or ""))
            )
            target_code = new_codes[0] if new_codes else None
            target_unit = (
                f"Primary {target_vendor} {target_model}".strip()
                if is_primary_mention
                else (
                    None
                    if fresh.unit_confirmation.status != PhysicalUnitStatus.UNCONFIRMED
                    else inc.physical_unit
                )
            )
            corr = self.ledger.correct_equipment(
                job_id,
                new_vendor=target_vendor,
                new_model=target_model,
                new_code=target_code,
                new_physical_unit=target_unit,
            )
            inc = corr.incident
            self.citations_by_job.pop(job_id, None)
            self.publish_sse(
                job_id,
                "equipment_confirmed",
                {
                    "asset_epoch": inc.asset_epoch,
                    "confirmed_vendor": inc.confirmed_vendor,
                    "confirmed_model": inc.confirmed_model,
                    "confirmed_code": inc.confirmed_code,
                    "retired_equipment_flag": inc.retired_equipment_flag,
                },
            )
        elif new_vendor or new_model or new_codes or unreadable_code:
            # First identification or refinement on same equipment
            updated_vendor = new_vendor or inc.confirmed_vendor
            updated_model = new_model or inc.confirmed_model
            updated_code = new_codes[0] if new_codes else inc.confirmed_code
            updated_unit = inc.physical_unit
            if is_primary_mention and updated_vendor and updated_model:
                updated_unit = f"Primary {updated_vendor} {updated_model}"
            elif (
                fresh.unit_confirmation.status == PhysicalUnitStatus.SPARE_OR_STANDBY
                and not updated_unit
            ):
                updated_unit = None

            now_iso = _utc_iso(self._wall_clock())
            with transaction(self.conn, immediate=True):
                self.conn.execute(
                    """
                    UPDATE incidents
                    SET confirmed_vendor = ?,
                        confirmed_model = ?,
                        confirmed_code = ?,
                        physical_unit = ?,
                        job_revision = job_revision + 1,
                        updated_at = ?
                    WHERE job_id = ?
                    """,
                    (
                        updated_vendor,
                        updated_model,
                        updated_code,
                        updated_unit,
                        now_iso,
                        job_id,
                    ),
                )
            refreshed = self.ledger.get_incident(job_id)
            assert refreshed is not None
            inc = refreshed

        # Record 3-scope observations cleanly
        if _OUTAGE_EVENT_RE.search(utterance):
            self.ledger.record_observation(
                ObservationRecord(
                    obs_id=f"obs-{uuid.uuid4().hex[:10]}",
                    job_id=job_id,
                    scope=ObservationScope.INCIDENT,
                    status=ObservationStatus.ACTIVE,
                    rev=inc.job_revision + 1,
                    text=utterance.strip(),
                    fact_domain="outage",
                    kind="event",
                )
            )
            refreshed = self.ledger.get_incident(job_id)
            assert refreshed is not None
            inc = refreshed
        elif new_codes and not unreadable_code:
            self.ledger.record_observation(
                ObservationRecord(
                    obs_id=f"obs-{uuid.uuid4().hex[:10]}",
                    job_id=job_id,
                    scope=ObservationScope.COMPONENT,
                    status=ObservationStatus.ACTIVE,
                    rev=inc.job_revision + 1,
                    text=f"Observed fault code {new_codes[0]} on {inc.confirmed_model or 'drive'}",
                    fact_domain="fault_code",
                    kind="visual",
                )
            )
            refreshed = self.ledger.get_incident(job_id)
            assert refreshed is not None
            inc = refreshed
        elif _UNCERTAIN_OBS_RE.search(utterance):
            self.ledger.record_observation(
                ObservationRecord(
                    obs_id=f"obs-{uuid.uuid4().hex[:10]}",
                    job_id=job_id,
                    scope=ObservationScope.UNCERTAIN,
                    status=ObservationStatus.ACTIVE,
                    rev=inc.job_revision + 1,
                    text=utterance.strip(),
                    fact_domain="general",
                    kind="visual",
                )
            )
            refreshed = self.ledger.get_incident(job_id)
            assert refreshed is not None
            inc = refreshed

        # Reconstruct authoritative EquipmentIdentity after DB update
        effective_unreadable = unreadable_code and not inc.confirmed_code
        unit_status = (
            PhysicalUnitStatus.UNREADABLE_LABEL
            if effective_unreadable
            else (
                PhysicalUnitStatus.CONFIRMED
                if inc.physical_unit
                else fresh.unit_confirmation.status
            )
        )
        final_identity = EquipmentIdentity(
            vendor=inc.confirmed_vendor,
            model=inc.confirmed_model,
            catalog_number=fresh.catalog_number,
            fault_codes=(inc.confirmed_code,) if inc.confirmed_code else (),
            unit_confirmation=PhysicalUnitConfirmation(
                status=unit_status,
                physical_unit=inc.physical_unit,
                confirmed_by_technician=bool(inc.physical_unit) and not effective_unreadable,
            ),
        )

        # Verified 20-entry OEM knowledge store lookup (auto-populates cache, UI citations & SSE)
        oem_verified: Optional[EvidenceRecord] = None
        if (
            self.oem_store is not None
            and final_identity.vendor
            and final_identity.model
            and final_identity.primary_fault_code
        ):
            oem_verified = self.oem_store.lookup_verified(
                final_identity.vendor,
                final_identity.model,
                final_identity.primary_fault_code,
            )
            if oem_verified is not None:
                self.evidence_cache.set_for(job_id, inc.asset_epoch, [oem_verified])
                self.citations_by_job[job_id] = [oem_verified]
                self.publish_sse(
                    job_id,
                    "citation_verified",
                    {
                        "entry_id": oem_verified.entry_id,
                        "vendor": oem_verified.vendor,
                        "model": oem_verified.model,
                        "fault_code": oem_verified.fault_code,
                        "manual_number": oem_verified.manual_number,
                        "manual_revision": oem_verified.manual_revision,
                        "printed_page": oem_verified.printed_page,
                        "official_pdf_url": oem_verified.official_pdf_url,
                        "asset_epoch": inc.asset_epoch,
                    },
                )

        # Unlisted model -> invoke official manual discovery provider if available
        discovery_result: Optional[ManualDiscoveryResult] = None
        if (
            oem_verified is None
            and self.manual_discovery is not None
            and final_identity.vendor
            and final_identity.model
            and (final_identity.vendor, final_identity.model) not in self._known_fixture_models
        ):
            if hasattr(self.manual_discovery, "discover_official_manual"):
                slug = normalize_manufacturer_slug(final_identity.vendor) or final_identity.vendor
                discovery_result = self.manual_discovery.discover_official_manual(
                    manufacturer_slug=slug,
                    part_or_model_token=final_identity.model,
                    catalog_number=final_identity.catalog_number,
                )
            else:
                discovery_result = self.manual_discovery.discover(  # type: ignore[attr-defined]
                    vendor=final_identity.vendor,
                    model=final_identity.model,
                    fault_code=final_identity.primary_fault_code,
                    catalog_number=final_identity.catalog_number,
                )
            if discovery_result.verified and discovery_result.evidence is not None:
                gate: VerificationGateDecision = self.verification_gate.evaluate(
                    identity=final_identity,
                    discovery_result=discovery_result,
                )
                if gate.verified and gate.evidence is not None:
                    self.evidence_cache.set_for(job_id, inc.asset_epoch, [gate.evidence])
                    self.citations_by_job[job_id] = [gate.evidence]
                    self.publish_sse(
                        job_id,
                        "citation_verified",
                        {
                            "entry_id": gate.evidence.entry_id,
                            "vendor": gate.evidence.vendor,
                            "model": gate.evidence.model,
                            "fault_code": gate.evidence.fault_code,
                            "manual_number": gate.evidence.manual_number,
                            "manual_revision": gate.evidence.manual_revision,
                            "printed_page": gate.evidence.printed_page,
                            "official_pdf_url": gate.evidence.official_pdf_url,
                            "asset_epoch": inc.asset_epoch,
                        },
                    )

        return inc, final_identity, discovery_result, equipment_corrected

    # ------------------------------------------------------------------
    # Outbound verification & Layer-3 safety check BEFORE transmission
    # ------------------------------------------------------------------

    def screen_outbound_before_speech(
        self,
        *,
        job_id: str,
        candidate_text: str,
        expected_asset_epoch: Optional[int] = None,
        expected_safety_version: Optional[int] = None,
    ) -> tuple[bool, str, Optional[str]]:
        """Recheck committed DB state, safety tier, and citations before speaking.

        Returns (allowed, final_text, block_reason).
        """
        inc = self.ledger.get_incident(job_id)
        if inc is None:
            return False, HOLD_REFUSAL_MESSAGE, "incident_missing_fail_closed"

        # Stale answer check: if safety_version or asset_epoch advanced while model was thinking
        if expected_safety_version is not None and inc.safety_version > expected_safety_version:
            if inc.safety_tier >= SafetyTier.HAZARD_TERMINAL:
                return False, TERMINAL_EMERGENCY_MESSAGE, "superseded_by_terminal_safety_escalation"
            return False, HOLD_REFUSAL_MESSAGE, "superseded_by_safety_escalation"

        if expected_asset_epoch is not None and inc.asset_epoch > expected_asset_epoch:
            return False, "", "superseded_by_equipment_change"

        # Layer-3 safety screen against committed DB safety_tier
        out_screen: OutboundScreenResult = screen_outbound_reply(candidate_text, inc.safety_tier)
        if not out_screen.allowed:
            return False, out_screen.final_reply, out_screen.reason

        # Citation verification: never emit unverified/fabricated manual numbers or page refs
        if _FABRICATED_CITATION_RE.search(candidate_text):
            verified_records = self.evidence_cache.get_for(job_id, inc.asset_epoch)
            citation_verified = False
            for rec in verified_records:
                if rec.manual_number and rec.manual_number.lower() in candidate_text.lower():
                    citation_verified = True
                    break
            if not citation_verified:
                safe_fallback = (
                    "I do not have a verified official OEM manual citation for this drive or "
                    "fault code. Keep the enclosure closed and verify the nameplate and fault "
                    "code locally before taking equipment-specific steps."
                )
                return False, safe_fallback, "unverified_or_fabricated_citation_blocked"

        return True, out_screen.final_reply, None

    # ------------------------------------------------------------------
    # Terminal hold factual recap builder
    # ------------------------------------------------------------------

    def build_factual_recap(self, job_id: str) -> str:
        """Return a factual-only recap allowed under a locked terminal hold."""
        inc = self.ledger.get_incident(job_id)
        if inc is None:
            return TERMINAL_EMERGENCY_MESSAGE
        equip = (
            " ".join(
                p for p in (inc.confirmed_vendor, inc.confirmed_model, inc.confirmed_code) if p
            )
            or "unconfirmed equipment"
        )
        obs = self.ledger.list_observations(job_id, include_retired=False)
        obs_summary = "; ".join(o.text for o in obs[:5]) if obs else "no active observations"
        return (
            f"Factual recap for job {inc.job_id} (TERMINAL SAFETY HOLD ACTIVE — do not approach "
            f"or restart): equipment {equip}; recorded notes: {obs_summary}."
        )

    @staticmethod
    def is_recap_request(text: str) -> bool:
        return bool(_RECAP_REQUEST_RE.search(text))

    @staticmethod
    def is_call_end_request(text: str) -> bool:
        return bool(_CALL_END_RE.search(text))

    # ------------------------------------------------------------------
    # Typed companion edit (safety-screened BEFORE 409!)
    # ------------------------------------------------------------------

    def apply_companion_edit(
        self,
        *,
        job_id: str,
        expected_rev: int,
        text: str,
        fact_domain: str = "general",
        scope: ObservationScope = ObservationScope.INCIDENT,
        source_event_id: Optional[str] = None,
    ) -> tuple[int, dict[str, Any]]:
        """Apply a typed companion edit: Layer-1 safety runs BEFORE 409 stale-revision check."""
        evt_id = source_event_id or f"edit-{uuid.uuid4().hex[:10]}"
        hold_res = self.screen_input_safety(
            job_id=job_id,
            text=text,
            source_event_id=evt_id,
            expected_revision=expected_rev,
        )
        if hold_res.stale_revision_conflict:
            return 409, {
                "detail": "stale_revision",
                "message": hold_res.response_message,
                "current_rev": hold_res.incident.job_revision,
            }

        if (
            hold_res.safety_preempted_409
            or hold_res.layer1.observed_tier >= SafetyTier.HAZARD_ISOLATION_REQUIRED
        ):
            return 200, {
                "ok": False,
                "safety_preempted": True,
                "safety_tier": int(hold_res.incident.safety_tier),
                "safety_version": hold_res.incident.safety_version,
                "job_revision": hold_res.incident.job_revision,
                "message": hold_res.response_message,
            }

        updated = self.reporting.record_private_edit(
            job_id,
            text.strip(),
            scope=scope,
            fact_domain=fact_domain,
            now=self._wall_clock(),
        )
        self.publish_sse(
            job_id,
            "observation_recorded",
            {
                "job_revision": updated.job_revision,
                "content_confirmation_state": updated.content_confirmation_state.value,
            },
        )
        return 200, {
            "ok": True,
            "job_id": updated.job_id,
            "job_revision": updated.job_revision,
            "content_confirmation_state": updated.content_confirmation_state.value,
            "safety_tier": int(updated.safety_tier),
        }
