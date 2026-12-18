"""AI Agent Service Manager — Field Follow-Along, Deliverable Bundle & Learning Flywheel Contracts.

Grounds field delivery and technician knowledge capture in MIRA's authoritative contracts:
- ADR-0040 Invariants I1-I7: Conversation-first front door, explicit evidence labels, zero page
  citations or unsupported critical specs on general guidance, non-negotiable safety, and
  human-approved plant truth (`proposed` -> `verified` never automatic).
- ADR-0039 Vendor-Neutral CMMS Outbox: Append-only `fix_recorded` domain event with honest states
  (`saved` vs `queued`; never `"synced"` without `verified_by_readback`) and connection opt-in.
- Migration 120 (`120_shift_passdown_evidence.sql`): Explicit technician `verification_status`
  (`unverified` | `pending_verification` | `verified`), `evidence_json`, `draft_corrections`, and
  separate `tenant_data_governance.training_opt_in` (default `False`) before RSI reuse.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

EVIDENCE_BASES: dict[str, str] = {
    "oem_verified": "Manufacturer Manual Verified",
    "plant_history_verified": "Verified Plant Maintenance History",
    "identified_no_docs": "Identified Equipment — No Manual Matched (General Guidance)",
    "general_guidance": "General Maintenance Guidance (Unverified Equipment Context)",
}

VERIFICATION_STATUSES: frozenset[str] = frozenset(
    {"unverified", "pending_verification", "verified"}
)
OPERATIONAL_STATUSES: frozenset[str] = frozenset(
    {"resolved", "monitoring", "parts_needed", "safety_hold"}
)
ALLOWED_CMMS_INITIAL_STATES: frozenset[str] = frozenset({"saved", "queued"})

# Detects ungrounded critical numeric specifications (voltage, torque, wait min, parameter assignment)
_CRITICAL_NUMERIC_SPEC_RE = re.compile(
    r"\b(?:\d+(?:\.\d+)?\s*(?:vdc|vac|volts?|nm|ft-?lbs?|in-?lbs?|kohms?|mohms?|ohms?)"
    r"|p\d{3,4}\s*=\s*\d+)\b",
    re.IGNORECASE,
)


class ServiceManagerContractError(ValueError):
    """Raised when a field deliverable or learning record violates ADR-0040 / ADR-0039 / PLT-060."""


@dataclass(frozen=True)
class CitedManualPage:
    """Deep-linkable OEM manual or electrical print citation for one-tap field viewing."""

    doc_id: str
    title: str
    pdf_page: int
    printed_label: str
    highlight_reason: str


@dataclass(frozen=True)
class PinnedSafetyCheck:
    """Co-mandatory safety & energy-isolation requirement displayed at top of field companion."""

    check_id: str
    instruction: str
    source_citation: str
    tech_acknowledged: bool = False


@dataclass(frozen=True)
class FollowAlongCompanionCard:
    """Live mobile companion card streamed via `/r/{short_code}` while technician talks hands-free."""

    session_id: str
    short_code: str
    ttl_seconds: int
    equipment_banner: str
    identity_confirmed: bool
    evidence_basis: str
    pinned_safety_checks: tuple[PinnedSafetyCheck, ...]
    chronological_observations: tuple[str, ...]
    active_hypothesis: str
    current_action_step: str
    ruled_out_items: tuple[str, ...] = ()
    cited_manual_pages: tuple[CitedManualPage, ...] = ()
    camera_drop_enabled: bool = True

    @property
    def capability_url_path(self) -> str:
        return f"/r/{self.short_code}"

    @property
    def evidence_badge_label(self) -> str:
        return EVIDENCE_BASES[self.evidence_basis]

    def validate(self) -> None:
        if self.evidence_basis not in EVIDENCE_BASES:
            raise ServiceManagerContractError(f"Unknown evidence_basis: {self.evidence_basis!r}")
        if not (300 <= self.ttl_seconds <= 86400):
            raise ServiceManagerContractError(
                f"Capability link ttl_seconds={self.ttl_seconds} must be between 300s and 86400s."
            )
        if self.evidence_basis in {"identified_no_docs", "general_guidance"}:
            if self.cited_manual_pages:
                raise ServiceManagerContractError(
                    "ADR-0040 I3 violation: general/unmatched-doc guidance must carry zero page citations."
                )
            for text_field_name in ("active_hypothesis", "current_action_step"):
                val = getattr(self, text_field_name)
                if _CRITICAL_NUMERIC_SPEC_RE.search(val):
                    raise ServiceManagerContractError(
                        f"ADR-0040 I3 violation: unsupported critical numeric specification in "
                        f"{text_field_name} under {self.evidence_basis!r}: {val!r}"
                    )
        if self.evidence_basis == "oem_verified" and not self.cited_manual_pages:
            raise ServiceManagerContractError(
                "ADR-0040 I3 violation: oem_verified card requires at least one CitedManualPage."
            )


@dataclass(frozen=True)
class CMMSOutboxDraft:
    """Vendor-neutral CMMS work-log payload following ADR-0039 honest delivery states."""

    event_id: str
    equipment_entity_id: str | None
    symptom: str
    fault_code: str
    remedy_or_status: str
    delivery_state: str  # "saved" (default) | "queued" (only when tenant CMMS write-back opted in)

    @property
    def marker(self) -> str:
        return f"[MIRA:{self.event_id}]"

    def formatted_work_log(self) -> str:
        code_part = f" ({self.fault_code})" if self.fault_code else ""
        return (
            f"Symptom{code_part}: {self.symptom} | "
            f"Action/Status: {self.remedy_or_status} | "
            f"Technician via MIRA {self.marker}"
        )

    def validate(self) -> None:
        if self.delivery_state not in ALLOWED_CMMS_INITIAL_STATES:
            raise ServiceManagerContractError(
                f"ADR-0039 violation: initial CMMS outbox state cannot be {self.delivery_state!r} "
                "(never claim 'synced' or 'verified_by_readback' before vendor read-back)."
            )


@dataclass(frozen=True)
class FieldDeliverableBundle:
    """Complete post-interaction deliverable package for Technician, Shift 2/Management, and CMMS."""

    companion_card: FollowAlongCompanionCard
    operational_status: str
    verification_status: str
    verified_facts: tuple[str, ...]
    open_hypotheses: tuple[str, ...]
    shift2_handoff_note: str
    delivery_channels: tuple[str, ...]  # e.g. ("sms_link", "equipment_notebook", "slack_dm")
    cmms_outbox_draft: CMMSOutboxDraft

    def validate(self) -> None:
        self.companion_card.validate()
        self.cmms_outbox_draft.validate()
        if self.operational_status not in OPERATIONAL_STATUSES:
            raise ServiceManagerContractError(
                f"Invalid operational_status: {self.operational_status!r}"
            )
        if self.verification_status not in VERIFICATION_STATUSES:
            raise ServiceManagerContractError(
                f"Invalid verification_status: {self.verification_status!r}"
            )


@dataclass(frozen=True)
class TechnicianLearningInput:
    """10-second voice or one-tap field learning captured from a technician after troubleshooting."""

    record_id: str
    tenant_id: str
    technician_id: str
    equipment_entity_id: str
    uns_path: str
    symptom: str
    fault_code: str
    root_cause_observed: str
    what_fixed_it: str
    verification_status: str  # "unverified" | "pending_verification" | "verified"
    opened_pages: tuple[CitedManualPage, ...] = ()
    photo_file_ids: tuple[str, ...] = ()
    draft_corrections: tuple[dict[str, str], ...] = ()
    tenant_training_opt_in: bool = False  # Migration 120 default FALSE
    tenant_cmms_write_opt_in: bool = False  # ADR-0039 default FALSE


@dataclass(frozen=True)
class LearningFlywheelMutations:
    """3-tier governed outputs emitted when a technician saves a field learning."""

    personal_playbook_entry: dict[str, Any]
    plant_asset_fix_record: dict[str, Any]
    kg_relationship_proposal: dict[str, Any]
    cmms_outbox_draft: CMMSOutboxDraft
    rsi_training_candidate: dict[str, Any] | None = field(default=None)


def build_learning_flywheel_mutations(inp: TechnicianLearningInput) -> LearningFlywheelMutations:
    """Project one technician field learning across Personal, Plant, KG, CMMS, and (opt-in) RSI.

    Enforces:
    1. Migration 120: `opened_pages` records provenance only and NEVER auto-upgrades
       `verification_status` to `'verified'`.
    2. PLT-060 & ADR-0040 I6: `kg_relationships` entry is ALWAYS `'proposed'`, never `'verified'`.
    3. Migration 120 `tenant_data_governance`: `rsi_training_candidate` is `None` unless
       `tenant_training_opt_in` is explicitly `True` (and tenant/technician IDs are stripped).
    4. ADR-0039: CMMS outbox starts `'queued'` only if `tenant_cmms_write_opt_in` is `True`
       AND `verification_status == 'verified'`; otherwise `'saved'`.
    """
    if inp.verification_status not in VERIFICATION_STATUSES:
        raise ServiceManagerContractError(
            f"Invalid verification_status: {inp.verification_status!r}"
        )
    if not inp.equipment_entity_id.strip() or not inp.uns_path.strip():
        raise ServiceManagerContractError(
            "PLT-040 violation: plant fix records require canonical equipment_entity_id and uns_path."
        )

    cited_pages_json = [
        {
            "docId": p.doc_id,
            "title": p.title,
            "page": p.pdf_page,
            "printedLabel": p.printed_label,
            "openedOnlyNotVerificationProof": True,
        }
        for p in inp.opened_pages
    ]

    # Tier 1: Technician's personal searchable field playbook
    personal_playbook_entry = {
        "technician_id": inp.technician_id,
        "tenant_id": inp.tenant_id,
        "equipment_entity_id": inp.equipment_entity_id,
        "uns_path": inp.uns_path,
        "fault_code": inp.fault_code,
        "symptom": inp.symptom,
        "what_fixed_it": inp.what_fixed_it,
        "verification_status": inp.verification_status,
        "cited_pages": cited_pages_json,
    }

    # Tier 2: Plant Asset Memory (`asset_fix_records` schema, Migrations 095-120)
    plant_asset_fix_record = {
        "id": inp.record_id,
        "tenant_id": inp.tenant_id,
        "equipment_entity_id": inp.equipment_entity_id,
        "symptom": inp.symptom,
        "fault_code": inp.fault_code,
        "root_cause": inp.root_cause_observed,
        "fix_applied": inp.what_fixed_it,
        "verification_status": inp.verification_status,
        "evidence_json": {
            "citedPages": cited_pages_json,
            "photoFileIds": list(inp.photo_file_ids),
        },
        "draft_corrections": list(inp.draft_corrections),
        "epistemic_label": (
            "VERIFIED_PLANT_HISTORY"
            if inp.verification_status == "verified"
            else "UNVERIFIED_SHIFT_NOTE"
        ),
    }

    # Tier 3A: Knowledge Graph proposal (PLT-060: NEVER auto-verified)
    kg_confidence = 0.75 if inp.verification_status == "verified" else 0.35
    kg_relationship_proposal = {
        "source_entity_id": inp.equipment_entity_id,
        "predicate": "remediated_by_field_fix",
        "target_summary": f"{inp.fault_code or inp.symptom} -> {inp.what_fixed_it}",
        "status": "proposed",  # Hard-pinned per PLT-060 & ADR-0040 I6
        "requires_admin_approval": True,
        "confidence": kg_confidence,
        "evidence_ref": f"asset_fix_records:{inp.record_id}",
    }

    cmms_state = (
        "queued"
        if (inp.tenant_cmms_write_opt_in and inp.verification_status == "verified")
        else "saved"
    )
    cmms_draft = CMMSOutboxDraft(
        event_id=f"evt-{inp.record_id}",
        equipment_entity_id=inp.equipment_entity_id,
        symptom=inp.symptom,
        fault_code=inp.fault_code,
        remedy_or_status=f"[{inp.verification_status}] {inp.what_fixed_it}",
        delivery_state=cmms_state,
    )
    cmms_draft.validate()

    # Tier 3B: Sanitized RSI / ML training feedback (ONLY if tenant explicitly opted in!)
    rsi_candidate: dict[str, Any] | None = None
    if inp.tenant_training_opt_in:
        rsi_candidate = {
            "source": "opt_in_field_correction",
            "uns_category": inp.uns_path.split(".")[0] if "." in inp.uns_path else "industrial",
            "fault_code": inp.fault_code,
            "symptom": inp.symptom,
            "verified_root_cause": inp.root_cause_observed,
            "verified_fix": inp.what_fixed_it,
            "draft_corrections": list(inp.draft_corrections),
            "verification_status": inp.verification_status,
            "pii_scrubbed": True,
        }

    return LearningFlywheelMutations(
        personal_playbook_entry=personal_playbook_entry,
        plant_asset_fix_record=plant_asset_fix_record,
        kg_relationship_proposal=kg_relationship_proposal,
        cmms_outbox_draft=cmms_draft,
        rsi_training_candidate=rsi_candidate,
    )
