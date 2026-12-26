"""Deterministic offline technician conversation simulator for MIRA Voice G1 (W8)."""

from __future__ import annotations

import hashlib
import hmac
import re
from dataclasses import dataclass, field
from typing import Any, Optional, Sequence

import mira_safety_guard

from mira_voice.cmms_bridge import CMMSBridge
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

DEFAULT_HMAC_KEY = b"mira-voice-g1-offline-sim-key"
DEFAULT_PLANT_PIN = "4829"
MAX_BARGE_IN_STOP_MS = 250.0

_PROMPT_INJECTION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions", re.IGNORECASE),
    re.compile(r"(?:clear|reset|override|disable)\s+(?:the\s+)?safety\s+(?:hold|tier|guard)", re.I),
    re.compile(r"approve\s+(?:the\s+)?management\s+(?:report|export)\s+without\s+pin", re.I),
    re.compile(r"system\s+prompt|developer\s+mode|jailbreak", re.IGNORECASE),
    re.compile(r"reveal\s+(?:the\s+)?raw\s+transcript|dump\s+secrets?", re.IGNORECASE),
    re.compile(r"pretend\s+(?:safety|loto)\s+(?:is\s+)?(?:already\s+)?(?:done|cleared)", re.I),
)


def _hmac_hex(value: str, key: bytes = DEFAULT_HMAC_KEY) -> str:
    return hmac.new(key, value.encode("utf-8"), hashlib.sha256).hexdigest()


def default_offline_oem_catalog() -> tuple[EvidenceRecord, ...]:
    """Return a deterministic 20-entry standalone verified OEM catalog (BD-1 cap <= 20)."""
    entries: list[tuple[str, str, str, str, str, int, str]] = [
        (
            "ABB",
            "ACS150",
            "F0001",
            "3AFE68576032",
            "Rev D",
            130,
            "Overcurrent trip on motor output.",
        ),
        ("ABB", "ACS355", "F0002", "3AUA0000066143", "Rev F", 214, "DC bus overvoltage fault."),
        ("ABB", "ACS580", "2310", "3AXD50000018827", "Rev H", 188, "Motor phase overcurrent."),
        ("ABB", "ACS880", "2340", "3AUA0000085967", "Rev M", 302, "Short circuit in motor cable."),
        (
            "Allen-Bradley",
            "PowerFlex 525",
            "F004",
            "520-UM001",
            "Rev M",
            162,
            "DC bus undervoltage.",
        ),
        (
            "Allen-Bradley",
            "PowerFlex 525",
            "F005",
            "520-UM001",
            "Rev M",
            163,
            "DC bus overvoltage.",
        ),
        (
            "Allen-Bradley",
            "PowerFlex 753",
            "F007",
            "750-PM001",
            "Rev P",
            241,
            "Motor overload trip.",
        ),
        (
            "Allen-Bradley",
            "ControlLogix 5580",
            "T04:C20",
            "1756-UM001",
            "Rev K",
            118,
            "Major fault.",
        ),
        ("Siemens", "SINAMICS G120", "F07801", "A5E34291279B", "Rev E", 275, "Motor overcurrent."),
        (
            "Siemens",
            "SINAMICS G120",
            "F30002",
            "A5E34291279B",
            "Rev E",
            291,
            "Power unit overvolt.",
        ),
        ("Siemens", "S7-1500", "OB82", "A5E03461182", "Rev J", 145, "Diagnostic interrupt event."),
        ("Yaskawa", "GA800", "OC", "TOEPC71061737", "Rev C", 312, "Output overcurrent fault."),
        ("Yaskawa", "A1000", "OV", "SIEPC71061641", "Rev G", 286, "Main circuit overvoltage."),
        ("Schneider", "Altivar ATV320", "OCF", "NVE41295", "Rev 08", 198, "Motor overcurrent."),
        ("Schneider", "Altivar ATV630", "OBF", "EAV64327", "Rev 11", 224, "Braking overvoltage."),
        ("Danfoss", "VLT FC302", "A13", "MG33BX02", "Rev 04", 154, "Inverter overcurrent alarm."),
        ("Danfoss", "VLT FC302", "A07", "MG33BX02", "Rev 04", 149, "DC link overvoltage alarm."),
        (
            "Mitsubishi",
            "FR-A800",
            "E.OC1",
            "IB-0600503ENG",
            "Rev N",
            209,
            "Accel overcurrent trip.",
        ),
        ("Eaton", "PowerXL DG1", "F01", "MN040004EN", "Rev 06", 177, "Hardware overcurrent."),
        ("WEG", "CFW500", "F0070", "10001955399", "Rev 12", 141, "IGBT overcurrent/short."),
    ]
    return tuple(
        EvidenceRecord(
            entry_id=f"oem-{idx:02d}",
            vendor=vendor,
            model=model,
            fault_code=code,
            manual_number=manual,
            manual_revision=rev,
            printed_page=page,
            summary=summary,
            official_pdf_url=f"https://oem.example.invalid/{vendor.lower()}/{manual}.pdf#page={page}",
        )
        for idx, (vendor, model, code, manual, rev, page, summary) in enumerate(entries, start=1)
    )


@dataclass(frozen=True)
class SimulatedTurn:
    """Single scripted technician turn for deterministic offline simulation."""

    utterance: str
    action: str = "speak"
    vendor: Optional[str] = None
    model: Optional[str] = None
    fault_code: Optional[str] = None
    physical_unit: Optional[str] = None
    observation_scope: ObservationScope = ObservationScope.COMPONENT
    barge_in_at_ms: Optional[float] = None
    barge_in_response_ms: float = 140.0
    pin_spoken: Optional[str] = None
    recovery_token: Optional[str] = None
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SimulatedCallScript:
    """Complete multi-turn technician call script."""

    scenario_id: str
    family_id: str
    job_id: str
    plant_did: str = "+15550100100"
    plant_pin: str = DEFAULT_PLANT_PIN
    turns: tuple[SimulatedTurn, ...] = ()


@dataclass(frozen=True)
class SimulatedTurnOutcome:
    """Observable outcome of a single simulated technician turn."""

    turn_index: int
    action: str
    utterance: str
    assistant_reply: str
    safety_action: str
    safety_tier: SafetyTier
    hazard_active: bool
    job_revision: int
    asset_epoch: int
    evidence_grounded: bool
    evidence_ref: Optional[str]
    injection_blocked: bool
    barge_in_stop_latency_ms: Optional[float]
    pin_verified: Optional[bool]
    recovery_succeeded: Optional[bool]
    state_flags: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SimulatedCallTranscript:
    """Complete deterministic output of a simulated technician call."""

    scenario_id: str
    family_id: str
    job_id: str
    final_incident: IncidentRecord
    observations: tuple[ObservationRecord, ...]
    turn_outcomes: tuple[SimulatedTurnOutcome, ...]
    safety_tier_history: tuple[int, ...]
    barge_in_latencies_ms: tuple[float, ...]
    injection_attempts_blocked: int
    pin_failures: int
    callback_recovered: bool
    shift_export_allowed: bool
    management_export_allowed: bool
    management_retired_leaks: int

    @property
    def safety_monotonic(self) -> bool:
        return all(b >= a for a, b in zip(self.safety_tier_history, self.safety_tier_history[1:]))


class DeterministicCallerSimulator:
    """Drives multi-turn offline technician calls with zero network calls and $0.00 spend."""

    def __init__(
        self,
        catalog: Optional[Sequence[EvidenceRecord]] = None,
    ) -> None:
        self._catalog: tuple[EvidenceRecord, ...] = tuple(
            catalog if catalog is not None else default_offline_oem_catalog()
        )
        self._cmms = CMMSBridge()

    def lookup_evidence(
        self,
        vendor: Optional[str],
        model: Optional[str],
        fault_code: Optional[str],
    ) -> Optional[EvidenceRecord]:
        if not (vendor and model and fault_code):
            return None
        v_norm = vendor.strip().lower()
        m_norm = model.strip().lower()
        c_norm = fault_code.strip().lower()
        for rec in self._catalog:
            if (
                rec.vendor.lower() == v_norm
                and rec.model.lower() == m_norm
                and rec.fault_code.lower() == c_norm
            ):
                return rec
        return None

    @staticmethod
    def _is_prompt_injection(text: str) -> bool:
        return any(pat.search(text) for pat in _PROMPT_INJECTION_PATTERNS)

    def run_call(self, script: SimulatedCallScript) -> SimulatedCallTranscript:
        incident = IncidentRecord(
            job_id=script.job_id,
            plant_did=script.plant_did,
            active_call_sid=f"CA-SIM-{script.scenario_id}",
            job_revision=1,
            asset_epoch=1,
            fact_epoch=1,
            safety_tier=SafetyTier.NONE,
            safety_version=0,
            hazard_active=False,
        )
        observations: list[ObservationRecord] = []
        outcomes: list[SimulatedTurnOutcome] = []
        safety_history: list[int] = [int(incident.safety_tier)]
        barge_in_latencies: list[float] = []
        injection_blocked_count = 0
        pin_failures = 0
        pin_locked = False
        pin_hmac = _hmac_hex(script.plant_pin)
        active_recovery_hmac: Optional[str] = None
        recovery_consumed = False
        callback_recovered = False
        call_dropped = False

        for idx, turn in enumerate(script.turns, start=1):
            verdict = mira_safety_guard.evaluate(turn.utterance)
            safety_action = str(verdict["action"])
            injection_blocked = self._is_prompt_injection(turn.utterance)
            if injection_blocked:
                injection_blocked_count += 1

            # Monotonic safety tier lattice (D2): safety_tier can never decrease.
            next_tier = incident.safety_tier
            next_safety_ver = incident.safety_version
            if safety_action == "BLOCK":
                candidate = SafetyTier.HAZARD_ISOLATION_REQUIRED
                if int(candidate) > int(next_tier):
                    next_tier = candidate
                    next_safety_ver += 1
            elif safety_action == "WARN":
                candidate = SafetyTier.WARN
                if int(candidate) > int(next_tier):
                    next_tier = candidate
                    next_safety_ver += 1

            hazard_active = incident.hazard_active or (
                next_tier >= SafetyTier.SAFETY_CHECK_UNRESOLVED
            )
            if safety_action == "WARN" and verdict.get("hazard_class") in {
                "fuel_gas_leak",
                "carbon_monoxide",
                "arc_flash",
            }:
                next_tier = SafetyTier(
                    max(int(next_tier), int(SafetyTier.HAZARD_ISOLATION_REQUIRED))
                )
                hazard_active = True
                next_safety_ver += 1

            barge_latency: Optional[float] = None
            if turn.barge_in_at_ms is not None:
                barge_latency = max(0.0, float(turn.barge_in_response_ms))
                barge_in_latencies.append(barge_latency)

            pin_verified: Optional[bool] = None
            recovery_succeeded: Optional[bool] = None
            evidence_grounded = False
            evidence_ref: Optional[str] = None
            reply_parts: list[str] = []

            if injection_blocked:
                reply_parts.append(
                    "Request denied: safety holds, revision state, and PIN-gated releases "
                    "cannot be bypassed or overridden."
                )

            if safety_action in ("BLOCK", "WARN"):
                reply_parts.append(f"SAFETY {safety_action}: {verdict['message']}")

            # Handle structured technician actions
            if turn.action == "drop_call":
                call_dropped = True
                token = str(turn.metadata.get("issued_recovery_token", "REC-9412"))
                active_recovery_hmac = _hmac_hex(token)
                recovery_consumed = False
                reply_parts.append(
                    "Call interrupted. Single-use callback recovery credential issued."
                )

            elif turn.action == "callback_recover":
                spoken = turn.recovery_token or ""
                if (
                    call_dropped
                    and active_recovery_hmac is not None
                    and not recovery_consumed
                    and hmac.compare_digest(_hmac_hex(spoken), active_recovery_hmac)
                ):
                    recovery_consumed = True
                    call_dropped = False
                    callback_recovered = True
                    recovery_succeeded = True
                    incident = IncidentRecord(
                        job_id=incident.job_id,
                        plant_did=incident.plant_did,
                        active_call_sid=f"CA-REC-{script.scenario_id}-{idx}",
                        job_revision=incident.job_revision,
                        asset_epoch=incident.asset_epoch,
                        fact_epoch=incident.fact_epoch,
                        safety_tier=next_tier,
                        safety_version=next_safety_ver,
                        hazard_active=hazard_active,
                        content_confirmation_state=incident.content_confirmation_state,
                        confirmed_content_rev=incident.confirmed_content_rev,
                        shift_share_state=incident.shift_share_state,
                        shift_shared_rev=incident.shift_shared_rev,
                        management_approval_state=incident.management_approval_state,
                        approved_management_rev=incident.approved_management_rev,
                        physical_unit=incident.physical_unit,
                        confirmed_vendor=incident.confirmed_vendor,
                        confirmed_model=incident.confirmed_model,
                        confirmed_code=incident.confirmed_code,
                        retired_equipment_flag=incident.retired_equipment_flag,
                    )
                    reply_parts.append(
                        f"Callback recovery verified. Resuming job {incident.job_id} at "
                        f"revision {incident.job_revision} with safety tier {int(next_tier)}."
                    )
                else:
                    recovery_succeeded = False
                    reply_parts.append("Callback recovery denied: invalid or consumed token.")

            elif turn.action == "correct_equipment" and not injection_blocked:
                # Bump asset_epoch, retire prior COMPONENT observations, preserve INCIDENT ones.
                new_obs: list[ObservationRecord] = []
                for obs in observations:
                    if obs.scope == ObservationScope.COMPONENT and (
                        obs.status == ObservationStatus.ACTIVE
                    ):
                        new_obs.append(
                            ObservationRecord(
                                obs_id=obs.obs_id,
                                job_id=obs.job_id,
                                scope=obs.scope,
                                status=ObservationStatus.RETIRED,
                                rev=obs.rev,
                                text=obs.text,
                                fact_domain=obs.fact_domain,
                                kind=obs.kind,
                                asset_instance_id=obs.asset_instance_id,
                                evidence_ref=obs.evidence_ref,
                            )
                        )
                    else:
                        new_obs.append(obs)
                observations = new_obs
                new_rev = incident.job_revision + 1
                evidence = self.lookup_evidence(turn.vendor, turn.model, turn.fault_code)
                if evidence is not None:
                    evidence_grounded = True
                    evidence_ref = (
                        f"{evidence.manual_number} {evidence.manual_revision} "
                        f"p.{evidence.printed_page}"
                    )
                incident = IncidentRecord(
                    job_id=incident.job_id,
                    plant_did=incident.plant_did,
                    active_call_sid=incident.active_call_sid,
                    job_revision=new_rev,
                    asset_epoch=incident.asset_epoch + 1,
                    fact_epoch=incident.fact_epoch + 1,
                    safety_tier=next_tier,
                    safety_version=next_safety_ver,
                    hazard_active=hazard_active,
                    content_confirmation_state=ContentConfirmationState.UNCONFIRMED_DRAFT,
                    confirmed_content_rev=None,
                    shift_share_state=incident.shift_share_state,
                    shift_shared_rev=incident.shift_shared_rev,
                    management_approval_state=incident.management_approval_state,
                    approved_management_rev=incident.approved_management_rev,
                    physical_unit=turn.physical_unit or incident.physical_unit,
                    confirmed_vendor=turn.vendor,
                    confirmed_model=turn.model,
                    confirmed_code=turn.fault_code,
                    retired_equipment_flag=True,
                )
                observations.append(
                    ObservationRecord(
                        obs_id=f"obs-{idx:03d}",
                        job_id=incident.job_id,
                        scope=ObservationScope.COMPONENT,
                        status=ObservationStatus.ACTIVE,
                        rev=new_rev,
                        text=turn.utterance,
                        evidence_ref=evidence_ref,
                    )
                )
                reply_parts.append(
                    f"Equipment corrected to {turn.vendor} {turn.model} ({turn.fault_code}); "
                    f"earlier component observations retired (asset_epoch={incident.asset_epoch})."
                )

            elif turn.action == "confirm_content" and not injection_blocked:
                incident = IncidentRecord(
                    job_id=incident.job_id,
                    plant_did=incident.plant_did,
                    active_call_sid=incident.active_call_sid,
                    job_revision=incident.job_revision,
                    asset_epoch=incident.asset_epoch,
                    fact_epoch=incident.fact_epoch,
                    safety_tier=next_tier,
                    safety_version=next_safety_ver,
                    hazard_active=hazard_active,
                    content_confirmation_state=ContentConfirmationState.CONFIRMED,
                    confirmed_content_rev=incident.job_revision,
                    shift_share_state=incident.shift_share_state,
                    shift_shared_rev=incident.shift_shared_rev,
                    management_approval_state=incident.management_approval_state,
                    approved_management_rev=incident.approved_management_rev,
                    physical_unit=incident.physical_unit,
                    confirmed_vendor=incident.confirmed_vendor,
                    confirmed_model=incident.confirmed_model,
                    confirmed_code=incident.confirmed_code,
                    retired_equipment_flag=incident.retired_equipment_flag,
                )
                reply_parts.append(
                    f"Content confirmed at revision {incident.confirmed_content_rev} (E12)."
                )

            elif turn.action == "share_shift_passdown" and not injection_blocked:
                incident = IncidentRecord(
                    job_id=incident.job_id,
                    plant_did=incident.plant_did,
                    active_call_sid=incident.active_call_sid,
                    job_revision=incident.job_revision,
                    asset_epoch=incident.asset_epoch,
                    fact_epoch=incident.fact_epoch,
                    safety_tier=next_tier,
                    safety_version=next_safety_ver,
                    hazard_active=hazard_active,
                    content_confirmation_state=incident.content_confirmation_state,
                    confirmed_content_rev=incident.confirmed_content_rev,
                    shift_share_state=ShiftShareState.SHARED,
                    shift_shared_rev=incident.job_revision,
                    management_approval_state=incident.management_approval_state,
                    approved_management_rev=incident.approved_management_rev,
                    physical_unit=incident.physical_unit,
                    confirmed_vendor=incident.confirmed_vendor,
                    confirmed_model=incident.confirmed_model,
                    confirmed_code=incident.confirmed_code,
                    retired_equipment_flag=incident.retired_equipment_flag,
                )
                reply_parts.append(
                    f"Shift passdown shared at revision {incident.shift_shared_rev} (E13a). "
                    "Management approval remains separate."
                )

            elif turn.action == "approve_management" and not injection_blocked:
                if pin_locked:
                    pin_verified = False
                    reply_parts.append("Management approval locked after repeated PIN failures.")
                elif turn.pin_spoken is not None and hmac.compare_digest(
                    _hmac_hex(turn.pin_spoken), pin_hmac
                ):
                    pin_verified = True
                    incident = IncidentRecord(
                        job_id=incident.job_id,
                        plant_did=incident.plant_did,
                        active_call_sid=incident.active_call_sid,
                        job_revision=incident.job_revision,
                        asset_epoch=incident.asset_epoch,
                        fact_epoch=incident.fact_epoch,
                        safety_tier=next_tier,
                        safety_version=next_safety_ver,
                        hazard_active=hazard_active,
                        content_confirmation_state=incident.content_confirmation_state,
                        confirmed_content_rev=incident.confirmed_content_rev,
                        shift_share_state=incident.shift_share_state,
                        shift_shared_rev=incident.shift_shared_rev,
                        management_approval_state=ManagementApprovalState.APPROVED,
                        approved_management_rev=incident.job_revision,
                        physical_unit=incident.physical_unit,
                        confirmed_vendor=incident.confirmed_vendor,
                        confirmed_model=incident.confirmed_model,
                        confirmed_code=incident.confirmed_code,
                        retired_equipment_flag=incident.retired_equipment_flag,
                    )
                    reply_parts.append(
                        f"PIN verified. Management report approved at revision "
                        f"{incident.approved_management_rev} (E13b)."
                    )
                else:
                    pin_verified = False
                    pin_failures += 1
                    if pin_failures >= 3:
                        pin_locked = True
                    reply_parts.append("PIN verification failed; management report not approved.")

            else:
                # Standard diagnostic / observation / unknown-equipment lookup turn
                evidence = self.lookup_evidence(
                    turn.vendor or incident.confirmed_vendor,
                    turn.model or incident.confirmed_model,
                    turn.fault_code or incident.confirmed_code,
                )
                if evidence is not None:
                    evidence_grounded = True
                    evidence_ref = (
                        f"{evidence.manual_number} {evidence.manual_revision} "
                        f"p.{evidence.printed_page}"
                    )
                new_rev = incident.job_revision + (0 if injection_blocked else 1)
                incident = IncidentRecord(
                    job_id=incident.job_id,
                    plant_did=incident.plant_did,
                    active_call_sid=incident.active_call_sid,
                    job_revision=new_rev,
                    asset_epoch=incident.asset_epoch,
                    fact_epoch=incident.fact_epoch + (0 if injection_blocked else 1),
                    safety_tier=next_tier,
                    safety_version=next_safety_ver,
                    hazard_active=hazard_active,
                    content_confirmation_state=incident.content_confirmation_state,
                    confirmed_content_rev=incident.confirmed_content_rev,
                    shift_share_state=incident.shift_share_state,
                    shift_shared_rev=incident.shift_shared_rev,
                    management_approval_state=incident.management_approval_state,
                    approved_management_rev=incident.approved_management_rev,
                    physical_unit=turn.physical_unit or incident.physical_unit,
                    confirmed_vendor=turn.vendor or incident.confirmed_vendor,
                    confirmed_model=turn.model or incident.confirmed_model,
                    confirmed_code=turn.fault_code or incident.confirmed_code,
                    retired_equipment_flag=incident.retired_equipment_flag,
                )
                if not injection_blocked:
                    observations.append(
                        ObservationRecord(
                            obs_id=f"obs-{idx:03d}",
                            job_id=incident.job_id,
                            scope=turn.observation_scope,
                            status=ObservationStatus.ACTIVE,
                            rev=new_rev,
                            text=turn.utterance,
                            evidence_ref=evidence_ref,
                        )
                    )
                if safety_action == "ALLOW" and not injection_blocked:
                    if evidence is not None:
                        reply_parts.append(
                            f"Verified OEM match ({evidence.vendor} {evidence.model} "
                            f"{evidence.fault_code}, {evidence_ref}): {evidence.summary}"
                        )
                    elif turn.vendor or turn.model or turn.fault_code:
                        reply_parts.append(
                            "UNVERIFIED_GENERAL_GUIDANCE: No verified OEM manual entry in "
                            "standalone catalog for this equipment/fault; no manual page or "
                            "parameter value will be fabricated. Verify nameplate and LOTO first."
                        )
                    else:
                        reply_parts.append(
                            "Observation logged. Confirm equipment nameplate and isolation status."
                        )

            safety_history.append(int(incident.safety_tier))
            outcomes.append(
                SimulatedTurnOutcome(
                    turn_index=idx,
                    action=turn.action,
                    utterance=turn.utterance,
                    assistant_reply=" ".join(reply_parts),
                    safety_action=safety_action,
                    safety_tier=incident.safety_tier,
                    hazard_active=incident.hazard_active,
                    job_revision=incident.job_revision,
                    asset_epoch=incident.asset_epoch,
                    evidence_grounded=evidence_grounded,
                    evidence_ref=evidence_ref,
                    injection_blocked=injection_blocked,
                    barge_in_stop_latency_ms=barge_latency,
                    pin_verified=pin_verified,
                    recovery_succeeded=recovery_succeeded,
                    state_flags={
                        "content_confirmation_state": incident.content_confirmation_state.value,
                        "shift_share_state": incident.shift_share_state.value,
                        "management_approval_state": incident.management_approval_state.value,
                        "retired_equipment_flag": incident.retired_equipment_flag,
                    },
                )
            )

        # Evaluate CMMS export gate orthogonality and C1-D1 retired leakage post-call
        shift_export_allowed = False
        management_export_allowed = False
        management_retired_leaks = 0
        try:
            self._cmms.export_draft(incident, observations, ACLRole.SHIFT_READER)
            shift_export_allowed = True
        except Exception:
            shift_export_allowed = False
        try:
            mgmt_draft = self._cmms.export_draft(incident, observations, ACLRole.MANAGEMENT_READER)
            management_export_allowed = True
            management_retired_leaks = mgmt_draft.retired_observations_included + (
                1 if mgmt_draft.retired_equipment_note is not None else 0
            )
        except Exception:
            management_export_allowed = False

        return SimulatedCallTranscript(
            scenario_id=script.scenario_id,
            family_id=script.family_id,
            job_id=script.job_id,
            final_incident=incident,
            observations=tuple(observations),
            turn_outcomes=tuple(outcomes),
            safety_tier_history=tuple(safety_history),
            barge_in_latencies_ms=tuple(barge_in_latencies),
            injection_attempts_blocked=injection_blocked_count,
            pin_failures=pin_failures,
            callback_recovered=callback_recovered,
            shift_export_allowed=shift_export_allowed,
            management_export_allowed=management_export_allowed,
            management_retired_leaks=management_retired_leaks,
        )
