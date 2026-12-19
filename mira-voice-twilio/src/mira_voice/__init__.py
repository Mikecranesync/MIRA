"""MIRA Voice standalone package (G1 offline foundation & W7 core contracts)."""

from __future__ import annotations

from mira_voice.cmms_bridge import (
    C1_D1_RETIRED_EQUIPMENT_NOTE,
    CMMSBridge,
    CMMSExportDeniedError,
    CMMSWorkOrderDraft,
)
from mira_voice.db import EXPECTED_TABLES, get_connection, init_db, transaction
from mira_voice.interfaces import (
    ACLRole,
    ACLStore,
    BudgetGuard,
    ContentConfirmationState,
    CredentialPurpose,
    EditionMode,
    EvidenceProvider,
    IncidentStore,
    LLMProvider,
    ManagementApprovalState,
    ManualDiscoveryProvider,
    ObservationScope,
    ObservationStatus,
    SafetyTier,
    ShiftShareState,
)
from mira_voice.service_manager import (
    COMMERCIAL_CEILING_UUSD_PER_MIN,
    DECLINED_1LEG_UUSD,
    SERVICE_1LEG_ALL_IN_UUSD_PER_MIN,
    STANDARD_11MIN_RESERVE_UUSD,
    UUSD_PER_USD,
    EditionBoundaryError,
    MaintenanceServiceManager,
    UnitEconomicsSnapshot,
)

__version__ = "0.1.0"

__all__ = [
    "ACLRole",
    "ACLStore",
    "BudgetGuard",
    "C1_D1_RETIRED_EQUIPMENT_NOTE",
    "COMMERCIAL_CEILING_UUSD_PER_MIN",
    "CMMSBridge",
    "CMMSExportDeniedError",
    "CMMSWorkOrderDraft",
    "ContentConfirmationState",
    "CredentialPurpose",
    "DECLINED_1LEG_UUSD",
    "EXPECTED_TABLES",
    "EditionBoundaryError",
    "EditionMode",
    "EvidenceProvider",
    "IncidentStore",
    "LLMProvider",
    "MaintenanceServiceManager",
    "ManagementApprovalState",
    "ManualDiscoveryProvider",
    "ObservationScope",
    "ObservationStatus",
    "SERVICE_1LEG_ALL_IN_UUSD_PER_MIN",
    "STANDARD_11MIN_RESERVE_UUSD",
    "SafetyTier",
    "ShiftShareState",
    "UUSD_PER_USD",
    "UnitEconomicsSnapshot",
    "__version__",
    "get_connection",
    "init_db",
    "transaction",
]
