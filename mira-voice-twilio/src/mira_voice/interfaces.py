"""W7 core contracts separating standalone competition edition from FactoryLM enterprise layer."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum, IntEnum
from typing import Any, Optional, Protocol, Sequence, runtime_checkable


class SafetyTier(IntEnum):
    """Monotonic incident safety lattice (Draft 10 §6.2, D2)."""

    NONE = 0
    WARN = 1
    SAFETY_CHECK_UNRESOLVED = 2
    HAZARD_ISOLATION_REQUIRED = 3
    HAZARD_TERMINAL = 4


class ObservationScope(str, Enum):
    """Three-scope incident observation ledger (BD-5)."""

    INCIDENT = "incident"
    COMPONENT = "component"
    UNCERTAIN = "uncertain"


class ObservationStatus(str, Enum):
    """Lifecycle status of an incident observation."""

    ACTIVE = "active"
    RETIRED = "retired"
    NEEDS_RECONFIRM = "needs_reconfirm"


class ContentConfirmationState(str, Enum):
    """Orthogonal content confirmation state (E12)."""

    UNCONFIRMED_DRAFT = "unconfirmed_draft"
    CONFIRMED = "confirmed"


class ShiftShareState(str, Enum):
    """Orthogonal shift passdown release state (E13a)."""

    NOT_SHARED = "not_shared"
    SHARED = "shared"
    REVOKED = "revoked"


class ManagementApprovalState(str, Enum):
    """Orthogonal management report approval state (E13b)."""

    NOT_APPROVED = "not_approved"
    APPROVED = "approved"
    REVOKED = "revoked"


class ACLRole(str, Enum):
    """Job-level access control roles (BD-6, D6)."""

    OWNER = "owner"
    SHIFT_READER = "shift_reader"
    MANAGEMENT_READER = "management_reader"


class CredentialPurpose(str, Enum):
    """Single-use credential purpose isolation."""

    OWNER_PAIR = "owner_pair"
    READER_CLAIM = "reader_claim"
    CALLBACK_RECOVERY = "callback_recovery"


class EditionMode(str, Enum):
    """Product boundary between standalone competition build and FactoryLM enterprise."""

    STANDALONE_COMPETITION = "standalone_competition"
    FACTORYLM_ENTERPRISE = "factorylm_enterprise"


@dataclass(frozen=True)
class EvidenceRecord:
    """Verified public OEM summary entry (D7: original summary + official PDF link)."""

    entry_id: str
    vendor: str
    model: str
    fault_code: str
    manual_number: str
    manual_revision: str
    printed_page: int
    summary: str
    official_pdf_url: str


@dataclass(frozen=True)
class ObservationRecord:
    """Single ledger observation with strict scope and revision provenance."""

    obs_id: str
    job_id: str
    scope: ObservationScope
    status: ObservationStatus
    rev: int
    text: str
    fact_domain: str = "general"
    kind: str = "event"
    asset_instance_id: Optional[str] = None
    evidence_ref: Optional[str] = None


@dataclass(frozen=True)
class IncidentRecord:
    """Authoritative incident record projecting Technician and Management views."""

    job_id: str
    plant_did: str = ""
    active_call_sid: Optional[str] = None
    job_revision: int = 0
    asset_epoch: int = 0
    fact_epoch: int = 0
    safety_tier: SafetyTier = SafetyTier.NONE
    safety_version: int = 0
    hazard_active: bool = False
    content_confirmation_state: ContentConfirmationState = (
        ContentConfirmationState.UNCONFIRMED_DRAFT
    )
    confirmed_content_rev: Optional[int] = None
    shift_share_state: ShiftShareState = ShiftShareState.NOT_SHARED
    shift_shared_rev: Optional[int] = None
    management_approval_state: ManagementApprovalState = ManagementApprovalState.NOT_APPROVED
    approved_management_rev: Optional[int] = None
    physical_unit: Optional[str] = None
    confirmed_vendor: Optional[str] = None
    confirmed_model: Optional[str] = None
    confirmed_code: Optional[str] = None
    retired_equipment_flag: bool = False


@dataclass(frozen=True)
class LLMRequest:
    """Bounded turn request for direct model reasoning (zero fallback)."""

    job_id: str
    turn_id: str
    prompt_text: str
    max_input_tokens: int = 3000
    max_output_tokens: int = 320
    store: bool = False


@dataclass(frozen=True)
class LLMResponse:
    """Structured fail-closed reasoning response."""

    verdict: str
    reply_text: str
    input_tokens: int = 0
    output_tokens: int = 0
    model_id: str = "gpt-5.4-mini"


@dataclass(frozen=True)
class ManualDiscoveryResult:
    """4-part verification outcome (V1-V4) for official OEM manual discovery (BD-2)."""

    verified: bool
    v1_equipment_identity: bool
    v2_official_publication: bool
    v3_publication_revision: bool
    v4_supporting_page: bool
    evidence: Optional[EvidenceRecord] = None
    failure_reason: Optional[str] = None


@dataclass(frozen=True)
class BudgetReservationResult:
    """Micro-dollar pre-reservation outcome (AT-12)."""

    admitted: bool
    reservation_id: Optional[str]
    reserved_uusd: int
    allowed_minutes: int
    remaining_uusd: int
    upstream_pause_triggered: bool = False
    reason: str = ""


@dataclass(frozen=True)
class BudgetSettlementResult:
    """Post-call settlement ledger record."""

    reservation_id: str
    settled_uusd: int
    residual_uusd: int
    settlement_status: str
    metadata: dict[str, Any] = field(default_factory=dict)


@runtime_checkable
class EvidenceProvider(Protocol):
    """Supplies verified OEM evidence (20 public entries in standalone; OEM packs in enterprise)."""

    def lookup_verified(
        self, vendor: str, model: str, fault_code: str
    ) -> Optional[EvidenceRecord]: ...

    def list_verified_entries(self) -> Sequence[EvidenceRecord]: ...

    def manifest_sha256(self) -> str: ...


@runtime_checkable
class IncidentStore(Protocol):
    """Durable incident and 3-scope observation ledger."""

    def get_incident(self, job_id: str) -> Optional[IncidentRecord]: ...

    def save_incident(self, incident: IncidentRecord) -> IncidentRecord: ...

    def list_observations(
        self, job_id: str, include_retired: bool = False
    ) -> Sequence[ObservationRecord]: ...

    def record_observation(self, observation: ObservationRecord) -> ObservationRecord: ...

    def enforce_monotonic_hold(
        self, job_id: str, tier: SafetyTier, reason: str
    ) -> IncidentRecord: ...


@runtime_checkable
class ACLStore(Protocol):
    """Job-level access control grants and revocation store."""

    def check_access(
        self, session_hmac: str, job_id: str, required_roles: Sequence[ACLRole]
    ) -> bool: ...

    def grant_access(
        self,
        session_hmac: str,
        job_id: str,
        role: ACLRole,
        expires_at: Optional[str] = None,
    ) -> str: ...

    def revoke_job_role(self, job_id: str, role: ACLRole) -> int: ...


@runtime_checkable
class LLMProvider(Protocol):
    """Direct reasoning adapter (no proxy frameworks, fail-closed)."""

    def complete_turn(self, request: LLMRequest) -> LLMResponse: ...


@runtime_checkable
class ManualDiscoveryProvider(Protocol):
    """Identity-only official OEM manual discovery (ADR-0036, BD-2)."""

    def discover_official_manual(
        self,
        manufacturer_slug: str,
        part_or_model_token: str,
        catalog_number: Optional[str] = None,
    ) -> ManualDiscoveryResult: ...


@runtime_checkable
class BudgetGuard(Protocol):
    """Fixed-point integer micro-dollar spend guard (AT-12)."""

    def reserve_call(
        self, call_sid: str, window_name: str, minutes: int
    ) -> BudgetReservationResult: ...

    def settle_call(self, reservation_id: str, settled_uusd: int) -> BudgetSettlementResult: ...

    def remaining_uusd(self, window_name: str) -> int: ...

    def is_upstream_paused(self) -> bool: ...
