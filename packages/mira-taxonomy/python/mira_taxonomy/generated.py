"""Generated MIRA ontology taxonomy (ADR-0032 zero-quad-store codegen).

DO NOT EDIT BY HAND.
Regenerate with: python3 tools/generate_ontology_enums.py --write
Verify with:     python3 tools/generate_ontology_enums.py --check

Source modules:
  - ontology/mira-controls.ttl
  - ontology/mira-core.ttl
  - ontology/mira-drives.ttl
  - ontology/mira-electrical.ttl
  - ontology/mira-evidence.ttl
  - ontology/mira-maintenance.ttl
  - ontology/mira-safety.ttl
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

MIRA_NAMESPACE = "https://ontology.factorylm.com/mira#"

ONTOLOGY_SOURCE_FILES: tuple[str, ...] = (
    "mira-controls.ttl",
    "mira-core.ttl",
    "mira-drives.ttl",
    "mira-electrical.ttl",
    "mira-evidence.ttl",
    "mira-maintenance.ttl",
    "mira-safety.ttl",
)


class TermStatus(StrEnum):
    """Governance lifecycle status for a MIRA ontology term."""

    CANONICAL = "canonical"
    PROPOSED = "proposed"


class SignalClass(StrEnum):
    """Canonical signal classes (ADR-0032 Finding F3, rdfs:subClassOf* mira:Signal)."""

    ALARM_SIGNAL = "AlarmSignal"
    COMMAND_SIGNAL = "CommandSignal"
    FAULT_SIGNAL = "FaultSignal"
    FEEDBACK_SIGNAL = "FeedbackSignal"
    MEASUREMENT_SIGNAL = "MeasurementSignal"
    STATUS_SIGNAL = "StatusSignal"


SIGNAL_CLASSES: frozenset[str] = frozenset(m.value for m in SignalClass)

FEEDBACK_SIGNAL_CLASSES: frozenset[SignalClass] = frozenset(
    {
        SignalClass.ALARM_SIGNAL,
        SignalClass.FAULT_SIGNAL,
        SignalClass.FEEDBACK_SIGNAL,
        SignalClass.MEASUREMENT_SIGNAL,
        SignalClass.STATUS_SIGNAL,
    }
)

SIGNAL_CLASS_URIS: dict[SignalClass, str] = {
    SignalClass.ALARM_SIGNAL: "https://ontology.factorylm.com/mira#AlarmSignal",
    SignalClass.COMMAND_SIGNAL: "https://ontology.factorylm.com/mira#CommandSignal",
    SignalClass.FAULT_SIGNAL: "https://ontology.factorylm.com/mira#FaultSignal",
    SignalClass.FEEDBACK_SIGNAL: "https://ontology.factorylm.com/mira#FeedbackSignal",
    SignalClass.MEASUREMENT_SIGNAL: "https://ontology.factorylm.com/mira#MeasurementSignal",
    SignalClass.STATUS_SIGNAL: "https://ontology.factorylm.com/mira#StatusSignal",
}

SIGNAL_CLASS_PARENTS: dict[SignalClass, str] = {
    SignalClass.ALARM_SIGNAL: "FeedbackSignal",
    SignalClass.COMMAND_SIGNAL: "Signal",
    SignalClass.FAULT_SIGNAL: "FeedbackSignal",
    SignalClass.FEEDBACK_SIGNAL: "Signal",
    SignalClass.MEASUREMENT_SIGNAL: "FeedbackSignal",
    SignalClass.STATUS_SIGNAL: "FeedbackSignal",
}

SIGNAL_CLASS_STATUS: dict[SignalClass, TermStatus] = {
    SignalClass.ALARM_SIGNAL: TermStatus.CANONICAL,
    SignalClass.COMMAND_SIGNAL: TermStatus.CANONICAL,
    SignalClass.FAULT_SIGNAL: TermStatus.CANONICAL,
    SignalClass.FEEDBACK_SIGNAL: TermStatus.CANONICAL,
    SignalClass.MEASUREMENT_SIGNAL: TermStatus.CANONICAL,
    SignalClass.STATUS_SIGNAL: TermStatus.CANONICAL,
}


class ApprovalState(StrEnum):
    """Controlled vocabulary: Approval state (https://ontology.factorylm.com/mira#ApprovalState)."""

    DEPRECATED = "deprecated"
    NEEDS_REVIEW = "needs_review"
    PROPOSED = "proposed"
    REJECTED = "rejected"
    VERIFIED = "verified"


APPROVAL_STATE_VALUES: frozenset[str] = frozenset(m.value for m in ApprovalState)

APPROVAL_STATE_URIS: dict[ApprovalState, str] = {
    ApprovalState.DEPRECATED: "https://ontology.factorylm.com/mira#approval_deprecated",
    ApprovalState.NEEDS_REVIEW: "https://ontology.factorylm.com/mira#approval_needs_review",
    ApprovalState.PROPOSED: "https://ontology.factorylm.com/mira#approval_proposed",
    ApprovalState.REJECTED: "https://ontology.factorylm.com/mira#approval_rejected",
    ApprovalState.VERIFIED: "https://ontology.factorylm.com/mira#approval_verified",
}

APPROVAL_STATE_STATUS: TermStatus = TermStatus.CANONICAL


class ClockSource(StrEnum):
    """Controlled vocabulary: Clock source (https://ontology.factorylm.com/mira#ClockSource)."""

    GATEWAY = "gateway"
    INGEST = "ingest"
    PLC = "plc"


CLOCK_SOURCE_VALUES: frozenset[str] = frozenset(m.value for m in ClockSource)

CLOCK_SOURCE_URIS: dict[ClockSource, str] = {
    ClockSource.GATEWAY: "https://ontology.factorylm.com/mira#clock_gateway",
    ClockSource.INGEST: "https://ontology.factorylm.com/mira#clock_ingest",
    ClockSource.PLC: "https://ontology.factorylm.com/mira#clock_plc",
}

CLOCK_SOURCE_STATUS: TermStatus = TermStatus.PROPOSED


class FreshnessState(StrEnum):
    """Controlled vocabulary: Freshness state (https://ontology.factorylm.com/mira#FreshnessState)."""

    LIVE = "live"
    STALE = "stale"


FRESHNESS_STATE_VALUES: frozenset[str] = frozenset(m.value for m in FreshnessState)

FRESHNESS_STATE_URIS: dict[FreshnessState, str] = {
    FreshnessState.LIVE: "https://ontology.factorylm.com/mira#freshness_live",
    FreshnessState.STALE: "https://ontology.factorylm.com/mira#freshness_stale",
}

FRESHNESS_STATE_STATUS: TermStatus = TermStatus.CANONICAL


class FunctionClass(StrEnum):
    """Controlled vocabulary: Function class (https://ontology.factorylm.com/mira#FunctionClass)."""

    COMM = "comm"
    GROUND = "ground"
    POWER = "power"
    SAFETY = "safety"
    SIGNAL = "signal"
    UNKNOWN = "unknown"


FUNCTION_CLASS_VALUES: frozenset[str] = frozenset(m.value for m in FunctionClass)

FUNCTION_CLASS_URIS: dict[FunctionClass, str] = {
    FunctionClass.COMM: "https://ontology.factorylm.com/mira#fc_comm",
    FunctionClass.GROUND: "https://ontology.factorylm.com/mira#fc_ground",
    FunctionClass.POWER: "https://ontology.factorylm.com/mira#fc_power",
    FunctionClass.SAFETY: "https://ontology.factorylm.com/mira#fc_safety",
    FunctionClass.SIGNAL: "https://ontology.factorylm.com/mira#fc_signal",
    FunctionClass.UNKNOWN: "https://ontology.factorylm.com/mira#fc_unknown",
}

FUNCTION_CLASS_STATUS: TermStatus = TermStatus.CANONICAL


class ProvenanceTier(StrEnum):
    """Controlled vocabulary: Provenance tier (https://ontology.factorylm.com/mira#ProvenanceTier)."""

    BENCH_VERIFIED = "bench_verified"
    MANUAL_CITED = "manual_cited"


PROVENANCE_TIER_VALUES: frozenset[str] = frozenset(m.value for m in ProvenanceTier)

PROVENANCE_TIER_URIS: dict[ProvenanceTier, str] = {
    ProvenanceTier.BENCH_VERIFIED: "https://ontology.factorylm.com/mira#tier_bench_verified",
    ProvenanceTier.MANUAL_CITED: "https://ontology.factorylm.com/mira#tier_manual_cited",
}

PROVENANCE_TIER_STATUS: TermStatus = TermStatus.CANONICAL


class QualityState(StrEnum):
    """Controlled vocabulary: Quality state (https://ontology.factorylm.com/mira#QualityState)."""

    BAD = "bad"
    GOOD = "good"
    STALE = "stale"
    UNCERTAIN = "uncertain"


QUALITY_STATE_VALUES: frozenset[str] = frozenset(m.value for m in QualityState)

QUALITY_STATE_URIS: dict[QualityState, str] = {
    QualityState.BAD: "https://ontology.factorylm.com/mira#quality_bad",
    QualityState.GOOD: "https://ontology.factorylm.com/mira#quality_good",
    QualityState.STALE: "https://ontology.factorylm.com/mira#quality_stale",
    QualityState.UNCERTAIN: "https://ontology.factorylm.com/mira#quality_uncertain",
}

QUALITY_STATE_STATUS: TermStatus = TermStatus.CANONICAL


class QuantityKind(StrEnum):
    """Controlled vocabulary: Quantity kind (https://ontology.factorylm.com/mira#QuantityKind)."""

    CURRENT = "current"
    FREQUENCY = "frequency"
    VOLTAGE = "voltage"


QUANTITY_KIND_VALUES: frozenset[str] = frozenset(m.value for m in QuantityKind)

QUANTITY_KIND_URIS: dict[QuantityKind, str] = {
    QuantityKind.CURRENT: "https://ontology.factorylm.com/mira#qk_current",
    QuantityKind.FREQUENCY: "https://ontology.factorylm.com/mira#qk_frequency",
    QuantityKind.VOLTAGE: "https://ontology.factorylm.com/mira#qk_voltage",
}

QUANTITY_KIND_STATUS: TermStatus = TermStatus.PROPOSED


class SafetyTier(StrEnum):
    """Controlled vocabulary: Safety tier (https://ontology.factorylm.com/mira#SafetyTier)."""

    BYPASS_REFUSAL = "bypass_refusal"
    TIER1_IMMEDIATE_STOP = "tier1_immediate_stop"
    TIER2_CONTEXTUAL_HAZARD = "tier2_contextual_hazard"
    TIER3_EDUCATIONAL_ALLOWED = "tier3_educational_allowed"


SAFETY_TIER_VALUES: frozenset[str] = frozenset(m.value for m in SafetyTier)

SAFETY_TIER_URIS: dict[SafetyTier, str] = {
    SafetyTier.BYPASS_REFUSAL: "https://ontology.factorylm.com/mira#bypass_refusal",
    SafetyTier.TIER1_IMMEDIATE_STOP: "https://ontology.factorylm.com/mira#tier1_immediate_stop",
    SafetyTier.TIER2_CONTEXTUAL_HAZARD: "https://ontology.factorylm.com/mira#tier2_contextual_hazard",
    SafetyTier.TIER3_EDUCATIONAL_ALLOWED: "https://ontology.factorylm.com/mira#tier3_educational_allowed",
}

SAFETY_TIER_STATUS: TermStatus = TermStatus.PROPOSED


class TrustState(StrEnum):
    """Controlled vocabulary: Trust state (https://ontology.factorylm.com/mira#TrustState)."""

    HUMAN_VERIFIED = "human_verified"
    MACHINE_VERIFIED = "machine_verified"
    PROPOSED = "proposed"
    UNRESOLVED = "unresolved"


TRUST_STATE_VALUES: frozenset[str] = frozenset(m.value for m in TrustState)

TRUST_STATE_URIS: dict[TrustState, str] = {
    TrustState.HUMAN_VERIFIED: "https://ontology.factorylm.com/mira#trust_human_verified",
    TrustState.MACHINE_VERIFIED: "https://ontology.factorylm.com/mira#trust_machine_verified",
    TrustState.PROPOSED: "https://ontology.factorylm.com/mira#trust_proposed",
    TrustState.UNRESOLVED: "https://ontology.factorylm.com/mira#trust_unresolved",
}

TRUST_STATE_STATUS: TermStatus = TermStatus.CANONICAL


class ValueType(StrEnum):
    """Controlled vocabulary: Value type (https://ontology.factorylm.com/mira#ValueType)."""

    BOOL = "bool"
    ENUM = "enum"
    FLOAT = "float"
    INT = "int"
    STRING = "string"


VALUE_TYPE_VALUES: frozenset[str] = frozenset(m.value for m in ValueType)

VALUE_TYPE_URIS: dict[ValueType, str] = {
    ValueType.BOOL: "https://ontology.factorylm.com/mira#valuetype_bool",
    ValueType.ENUM: "https://ontology.factorylm.com/mira#valuetype_enum",
    ValueType.FLOAT: "https://ontology.factorylm.com/mira#valuetype_float",
    ValueType.INT: "https://ontology.factorylm.com/mira#valuetype_int",
    ValueType.STRING: "https://ontology.factorylm.com/mira#valuetype_string",
}

VALUE_TYPE_STATUS: TermStatus = TermStatus.CANONICAL


CONTROLLED_VOCABULARIES: dict[str, tuple[str, ...]] = {
    "ApprovalState": tuple(m.value for m in ApprovalState),
    "ClockSource": tuple(m.value for m in ClockSource),
    "FreshnessState": tuple(m.value for m in FreshnessState),
    "FunctionClass": tuple(m.value for m in FunctionClass),
    "ProvenanceTier": tuple(m.value for m in ProvenanceTier),
    "QualityState": tuple(m.value for m in QualityState),
    "QuantityKind": tuple(m.value for m in QuantityKind),
    "SafetyTier": tuple(m.value for m in SafetyTier),
    "TrustState": tuple(m.value for m in TrustState),
    "ValueType": tuple(m.value for m in ValueType),
}

CONTROLLED_VOCABULARY_URIS: dict[str, str] = {
    "ApprovalState": "https://ontology.factorylm.com/mira#ApprovalState",
    "ClockSource": "https://ontology.factorylm.com/mira#ClockSource",
    "FreshnessState": "https://ontology.factorylm.com/mira#FreshnessState",
    "FunctionClass": "https://ontology.factorylm.com/mira#FunctionClass",
    "ProvenanceTier": "https://ontology.factorylm.com/mira#ProvenanceTier",
    "QualityState": "https://ontology.factorylm.com/mira#QualityState",
    "QuantityKind": "https://ontology.factorylm.com/mira#QuantityKind",
    "SafetyTier": "https://ontology.factorylm.com/mira#SafetyTier",
    "TrustState": "https://ontology.factorylm.com/mira#TrustState",
    "ValueType": "https://ontology.factorylm.com/mira#ValueType",
}

TRUST_TO_APPROVAL_STATE: dict[TrustState, ApprovalState] = {
    TrustState.HUMAN_VERIFIED: ApprovalState.VERIFIED,
    TrustState.MACHINE_VERIFIED: ApprovalState.PROPOSED,
    TrustState.PROPOSED: ApprovalState.PROPOSED,
    TrustState.UNRESOLVED: ApprovalState.NEEDS_REVIEW,
}


class UnsNodeType(StrEnum):
    """UNS hierarchy node types (rdfs:subClassOf* mira:UnsNode)."""

    AREA = "Area"
    ASSET = "Asset"
    ASSET_INSTANCE = "AssetInstance"
    CIRCUIT_PROTECTION_DEVICE = "CircuitProtectionDevice"
    COIL = "Coil"
    COMPONENT = "Component"
    CONTACT = "Contact"
    CONTROLLER = "Controller"
    ENTERPRISE = "Enterprise"
    EQUIPMENT = "Equipment"
    LINE = "Line"
    POWER_SOURCE = "PowerSource"
    SITE = "Site"
    TERMINAL = "Terminal"
    TERMINAL_STRIP = "TerminalStrip"
    WORK_CELL = "WorkCell"


UNS_NODE_TYPES: frozenset[str] = frozenset(m.value for m in UnsNodeType)

ISA95_TOP_LEVEL_UNS_TYPES: frozenset[UnsNodeType] = frozenset(
    {
        UnsNodeType.AREA,
        UnsNodeType.ASSET,
        UnsNodeType.ENTERPRISE,
        UnsNodeType.LINE,
        UnsNodeType.SITE,
        UnsNodeType.WORK_CELL,
    }
)

UNS_NODE_TYPE_URIS: dict[UnsNodeType, str] = {
    UnsNodeType.AREA: "https://ontology.factorylm.com/mira#Area",
    UnsNodeType.ASSET: "https://ontology.factorylm.com/mira#Asset",
    UnsNodeType.ASSET_INSTANCE: "https://ontology.factorylm.com/mira#AssetInstance",
    UnsNodeType.CIRCUIT_PROTECTION_DEVICE: "https://ontology.factorylm.com/mira#CircuitProtectionDevice",
    UnsNodeType.COIL: "https://ontology.factorylm.com/mira#Coil",
    UnsNodeType.COMPONENT: "https://ontology.factorylm.com/mira#Component",
    UnsNodeType.CONTACT: "https://ontology.factorylm.com/mira#Contact",
    UnsNodeType.CONTROLLER: "https://ontology.factorylm.com/mira#Controller",
    UnsNodeType.ENTERPRISE: "https://ontology.factorylm.com/mira#Enterprise",
    UnsNodeType.EQUIPMENT: "https://ontology.factorylm.com/mira#Equipment",
    UnsNodeType.LINE: "https://ontology.factorylm.com/mira#Line",
    UnsNodeType.POWER_SOURCE: "https://ontology.factorylm.com/mira#PowerSource",
    UnsNodeType.SITE: "https://ontology.factorylm.com/mira#Site",
    UnsNodeType.TERMINAL: "https://ontology.factorylm.com/mira#Terminal",
    UnsNodeType.TERMINAL_STRIP: "https://ontology.factorylm.com/mira#TerminalStrip",
    UnsNodeType.WORK_CELL: "https://ontology.factorylm.com/mira#WorkCell",
}

UNS_NODE_TYPE_PARENTS: dict[UnsNodeType, str] = {
    UnsNodeType.AREA: "UnsNode",
    UnsNodeType.ASSET: "UnsNode",
    UnsNodeType.ASSET_INSTANCE: "Asset",
    UnsNodeType.CIRCUIT_PROTECTION_DEVICE: "Component",
    UnsNodeType.COIL: "Component",
    UnsNodeType.COMPONENT: "AssetInstance",
    UnsNodeType.CONTACT: "Component",
    UnsNodeType.CONTROLLER: "AssetInstance",
    UnsNodeType.ENTERPRISE: "UnsNode",
    UnsNodeType.EQUIPMENT: "AssetInstance",
    UnsNodeType.LINE: "UnsNode",
    UnsNodeType.POWER_SOURCE: "Component",
    UnsNodeType.SITE: "UnsNode",
    UnsNodeType.TERMINAL: "Component",
    UnsNodeType.TERMINAL_STRIP: "Component",
    UnsNodeType.WORK_CELL: "UnsNode",
}

UNS_NODE_TYPE_STATUS: dict[UnsNodeType, TermStatus] = {
    UnsNodeType.AREA: TermStatus.CANONICAL,
    UnsNodeType.ASSET: TermStatus.CANONICAL,
    UnsNodeType.ASSET_INSTANCE: TermStatus.CANONICAL,
    UnsNodeType.CIRCUIT_PROTECTION_DEVICE: TermStatus.PROPOSED,
    UnsNodeType.COIL: TermStatus.CANONICAL,
    UnsNodeType.COMPONENT: TermStatus.CANONICAL,
    UnsNodeType.CONTACT: TermStatus.CANONICAL,
    UnsNodeType.CONTROLLER: TermStatus.CANONICAL,
    UnsNodeType.ENTERPRISE: TermStatus.CANONICAL,
    UnsNodeType.EQUIPMENT: TermStatus.CANONICAL,
    UnsNodeType.LINE: TermStatus.CANONICAL,
    UnsNodeType.POWER_SOURCE: TermStatus.CANONICAL,
    UnsNodeType.SITE: TermStatus.CANONICAL,
    UnsNodeType.TERMINAL: TermStatus.CANONICAL,
    UnsNodeType.TERMINAL_STRIP: TermStatus.PROPOSED,
    UnsNodeType.WORK_CELL: TermStatus.CANONICAL,
}

UNS_NODE_TYPE_MODULES: dict[UnsNodeType, str] = {
    UnsNodeType.AREA: "mira-core.ttl",
    UnsNodeType.ASSET: "mira-core.ttl",
    UnsNodeType.ASSET_INSTANCE: "mira-core.ttl",
    UnsNodeType.CIRCUIT_PROTECTION_DEVICE: "mira-electrical.ttl",
    UnsNodeType.COIL: "mira-electrical.ttl",
    UnsNodeType.COMPONENT: "mira-core.ttl",
    UnsNodeType.CONTACT: "mira-electrical.ttl",
    UnsNodeType.CONTROLLER: "mira-controls.ttl",
    UnsNodeType.ENTERPRISE: "mira-core.ttl",
    UnsNodeType.EQUIPMENT: "mira-core.ttl",
    UnsNodeType.LINE: "mira-core.ttl",
    UnsNodeType.POWER_SOURCE: "mira-electrical.ttl",
    UnsNodeType.SITE: "mira-core.ttl",
    UnsNodeType.TERMINAL: "mira-electrical.ttl",
    UnsNodeType.TERMINAL_STRIP: "mira-electrical.ttl",
    UnsNodeType.WORK_CELL: "mira-core.ttl",
}


@dataclass(frozen=True)
class OntologyModuleStats:
    """Canonical vs. proposed term counts for one ontology module."""

    module: str
    canonical: int
    proposed: int
    total: int


@dataclass(frozen=True)
class OntologyTermMeta:
    """Metadata for a single declared MIRA ontology term."""

    local_name: str
    uri: str
    label: str
    term_status: TermStatus
    module: str
    maps_to: tuple[str, ...] = ()


ONTOLOGY_MODULE_STATS: dict[str, OntologyModuleStats] = {
    "mira-controls.ttl": OntologyModuleStats(
        module="mira-controls.ttl",
        canonical=47,
        proposed=20,
        total=67,
    ),
    "mira-core.ttl": OntologyModuleStats(
        module="mira-core.ttl",
        canonical=23,
        proposed=4,
        total=27,
    ),
    "mira-drives.ttl": OntologyModuleStats(
        module="mira-drives.ttl",
        canonical=16,
        proposed=12,
        total=28,
    ),
    "mira-electrical.ttl": OntologyModuleStats(
        module="mira-electrical.ttl",
        canonical=29,
        proposed=14,
        total=43,
    ),
    "mira-evidence.ttl": OntologyModuleStats(
        module="mira-evidence.ttl",
        canonical=41,
        proposed=22,
        total=63,
    ),
    "mira-maintenance.ttl": OntologyModuleStats(
        module="mira-maintenance.ttl",
        canonical=9,
        proposed=10,
        total=19,
    ),
    "mira-safety.ttl": OntologyModuleStats(
        module="mira-safety.ttl",
        canonical=0,
        proposed=11,
        total=11,
    ),
}

ONTOLOGY_TERM_TOTALS = OntologyModuleStats(
    module="ALL",
    canonical=165,
    proposed=93,
    total=258,
)

ONTOLOGY_TERM_META: dict[str, OntologyTermMeta] = {
    "Agent": OntologyTermMeta(
        local_name="Agent",
        uri="https://ontology.factorylm.com/mira#Agent",
        label="Agent",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
        maps_to=("W3C PROV-O prov:Agent (mapped, not imported)",),
    ),
    "AlarmSignal": OntologyTermMeta(
        local_name="AlarmSignal",
        uri="https://ontology.factorylm.com/mira#AlarmSignal",
        label="Alarm signal",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "Approval": OntologyTermMeta(
        local_name="Approval",
        uri="https://ontology.factorylm.com/mira#Approval",
        label="Approval",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "ApprovalState": OntologyTermMeta(
        local_name="ApprovalState",
        uri="https://ontology.factorylm.com/mira#ApprovalState",
        label="Approval state",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "Area": OntologyTermMeta(
        local_name="Area",
        uri="https://ontology.factorylm.com/mira#Area",
        label="Area",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
        maps_to=("IEC 62264 (ISA-95) Area",),
    ),
    "Assertion": OntologyTermMeta(
        local_name="Assertion",
        uri="https://ontology.factorylm.com/mira#Assertion",
        label="Assertion",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "Asset": OntologyTermMeta(
        local_name="Asset",
        uri="https://ontology.factorylm.com/mira#Asset",
        label="Asset",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "AssetClass": OntologyTermMeta(
        local_name="AssetClass",
        uri="https://ontology.factorylm.com/mira#AssetClass",
        label="Asset class",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "AssetInstance": OntologyTermMeta(
        local_name="AssetInstance",
        uri="https://ontology.factorylm.com/mira#AssetInstance",
        label="Asset instance",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "AudioTranscriptionActivity": OntologyTermMeta(
        local_name="AudioTranscriptionActivity",
        uri="https://ontology.factorylm.com/mira#AudioTranscriptionActivity",
        label="Audio transcription activity",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
        maps_to=("W3C PROV-O prov:Activity (mapped, not imported)",),
    ),
    "Cable": OntologyTermMeta(
        local_name="Cable",
        uri="https://ontology.factorylm.com/mira#Cable",
        label="Cable",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "CircuitProtectionDevice": OntologyTermMeta(
        local_name="CircuitProtectionDevice",
        uri="https://ontology.factorylm.com/mira#CircuitProtectionDevice",
        label="Circuit protection device",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "Citation": OntologyTermMeta(
        local_name="Citation",
        uri="https://ontology.factorylm.com/mira#Citation",
        label="Citation",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "ClockSource": OntologyTermMeta(
        local_name="ClockSource",
        uri="https://ontology.factorylm.com/mira#ClockSource",
        label="Clock source",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "Coil": OntologyTermMeta(
        local_name="Coil",
        uri="https://ontology.factorylm.com/mira#Coil",
        label="Coil",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "CommandSignal": OntologyTermMeta(
        local_name="CommandSignal",
        uri="https://ontology.factorylm.com/mira#CommandSignal",
        label="Command signal",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "Component": OntologyTermMeta(
        local_name="Component",
        uri="https://ontology.factorylm.com/mira#Component",
        label="Component",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "Conductor": OntologyTermMeta(
        local_name="Conductor",
        uri="https://ontology.factorylm.com/mira#Conductor",
        label="Conductor",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "ConfidenceAssessment": OntologyTermMeta(
        local_name="ConfidenceAssessment",
        uri="https://ontology.factorylm.com/mira#ConfidenceAssessment",
        label="Confidence assessment",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "ConnectionPoint": OntologyTermMeta(
        local_name="ConnectionPoint",
        uri="https://ontology.factorylm.com/mira#ConnectionPoint",
        label="Connection point",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "Contact": OntologyTermMeta(
        local_name="Contact",
        uri="https://ontology.factorylm.com/mira#Contact",
        label="Contact",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "ControlActionClaim": OntologyTermMeta(
        local_name="ControlActionClaim",
        uri="https://ontology.factorylm.com/mira#ControlActionClaim",
        label="Control action claim",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "ControlledVocabulary": OntologyTermMeta(
        local_name="ControlledVocabulary",
        uri="https://ontology.factorylm.com/mira#ControlledVocabulary",
        label="Controlled vocabulary",
        term_status=TermStatus.PROPOSED,
        module="mira-core.ttl",
    ),
    "Controller": OntologyTermMeta(
        local_name="Controller",
        uri="https://ontology.factorylm.com/mira#Controller",
        label="Controller",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "CrossReference": OntologyTermMeta(
        local_name="CrossReference",
        uri="https://ontology.factorylm.com/mira#CrossReference",
        label="Cross reference",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "DetectionMethod": OntologyTermMeta(
        local_name="DetectionMethod",
        uri="https://ontology.factorylm.com/mira#DetectionMethod",
        label="Detection method",
        term_status=TermStatus.CANONICAL,
        module="mira-maintenance.ttl",
        maps_to=("ISO 14224 detection method",),
    ),
    "DeviceFamily": OntologyTermMeta(
        local_name="DeviceFamily",
        uri="https://ontology.factorylm.com/mira#DeviceFamily",
        label="Device family",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "DeviceSymbol": OntologyTermMeta(
        local_name="DeviceSymbol",
        uri="https://ontology.factorylm.com/mira#DeviceSymbol",
        label="Device symbol",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "DiagnosticClaim": OntologyTermMeta(
        local_name="DiagnosticClaim",
        uri="https://ontology.factorylm.com/mira#DiagnosticClaim",
        label="Diagnostic claim",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "DiagnosticCondition": OntologyTermMeta(
        local_name="DiagnosticCondition",
        uri="https://ontology.factorylm.com/mira#DiagnosticCondition",
        label="Diagnostic condition",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "Document": OntologyTermMeta(
        local_name="Document",
        uri="https://ontology.factorylm.com/mira#Document",
        label="Document",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "DriveFamily": OntologyTermMeta(
        local_name="DriveFamily",
        uri="https://ontology.factorylm.com/mira#DriveFamily",
        label="Drive family",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "DriveModel": OntologyTermMeta(
        local_name="DriveModel",
        uri="https://ontology.factorylm.com/mira#DriveModel",
        label="Drive model",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "DrivePack": OntologyTermMeta(
        local_name="DrivePack",
        uri="https://ontology.factorylm.com/mira#DrivePack",
        label="Drive pack",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "Enterprise": OntologyTermMeta(
        local_name="Enterprise",
        uri="https://ontology.factorylm.com/mira#Enterprise",
        label="Enterprise",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
        maps_to=("IEC 62264 (ISA-95) Enterprise",),
    ),
    "EnvelopeBand": OntologyTermMeta(
        local_name="EnvelopeBand",
        uri="https://ontology.factorylm.com/mira#EnvelopeBand",
        label="Envelope band",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "Equipment": OntologyTermMeta(
        local_name="Equipment",
        uri="https://ontology.factorylm.com/mira#Equipment",
        label="Equipment",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "Evidence": OntologyTermMeta(
        local_name="Evidence",
        uri="https://ontology.factorylm.com/mira#Evidence",
        label="Evidence",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "ExtractionActivity": OntologyTermMeta(
        local_name="ExtractionActivity",
        uri="https://ontology.factorylm.com/mira#ExtractionActivity",
        label="Extraction activity",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
        maps_to=("W3C PROV-O prov:Activity",),
    ),
    "FailureCause": OntologyTermMeta(
        local_name="FailureCause",
        uri="https://ontology.factorylm.com/mira#FailureCause",
        label="Failure cause",
        term_status=TermStatus.CANONICAL,
        module="mira-maintenance.ttl",
        maps_to=("ISO 14224 failure cause",),
    ),
    "FailureEffect": OntologyTermMeta(
        local_name="FailureEffect",
        uri="https://ontology.factorylm.com/mira#FailureEffect",
        label="Failure effect",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
        maps_to=("ISO 14224 failure effect",),
    ),
    "FailureMode": OntologyTermMeta(
        local_name="FailureMode",
        uri="https://ontology.factorylm.com/mira#FailureMode",
        label="Failure mode",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
        maps_to=("ISO 14224 failure mode (mapped, not imported)",),
    ),
    "Fault": OntologyTermMeta(
        local_name="Fault",
        uri="https://ontology.factorylm.com/mira#Fault",
        label="Fault",
        term_status=TermStatus.CANONICAL,
        module="mira-maintenance.ttl",
    ),
    "FaultCode": OntologyTermMeta(
        local_name="FaultCode",
        uri="https://ontology.factorylm.com/mira#FaultCode",
        label="Fault code",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "FaultSignal": OntologyTermMeta(
        local_name="FaultSignal",
        uri="https://ontology.factorylm.com/mira#FaultSignal",
        label="Fault signal",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "FeedbackSignal": OntologyTermMeta(
        local_name="FeedbackSignal",
        uri="https://ontology.factorylm.com/mira#FeedbackSignal",
        label="Feedback signal",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "FirmwareScope": OntologyTermMeta(
        local_name="FirmwareScope",
        uri="https://ontology.factorylm.com/mira#FirmwareScope",
        label="Firmware scope",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "FreshnessState": OntologyTermMeta(
        local_name="FreshnessState",
        uri="https://ontology.factorylm.com/mira#FreshnessState",
        label="Freshness state",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "FunctionClass": OntologyTermMeta(
        local_name="FunctionClass",
        uri="https://ontology.factorylm.com/mira#FunctionClass",
        label="Function class",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "FunctionalPath": OntologyTermMeta(
        local_name="FunctionalPath",
        uri="https://ontology.factorylm.com/mira#FunctionalPath",
        label="Functional path",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "ImageRegion": OntologyTermMeta(
        local_name="ImageRegion",
        uri="https://ontology.factorylm.com/mira#ImageRegion",
        label="Image region",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "Inspection": OntologyTermMeta(
        local_name="Inspection",
        uri="https://ontology.factorylm.com/mira#Inspection",
        label="Inspection",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
    ),
    "Line": OntologyTermMeta(
        local_name="Line",
        uri="https://ontology.factorylm.com/mira#Line",
        label="Line",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
        maps_to=("IEC 62264 (ISA-95) ProductionLine / ProcessCell",),
    ),
    "LiveDiagnosisClaim": OntologyTermMeta(
        local_name="LiveDiagnosisClaim",
        uri="https://ontology.factorylm.com/mira#LiveDiagnosisClaim",
        label="Live diagnosis claim",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "LogicElement": OntologyTermMeta(
        local_name="LogicElement",
        uri="https://ontology.factorylm.com/mira#LogicElement",
        label="Logic element",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "MaintenanceTask": OntologyTermMeta(
        local_name="MaintenanceTask",
        uri="https://ontology.factorylm.com/mira#MaintenanceTask",
        label="Maintenance task",
        term_status=TermStatus.CANONICAL,
        module="mira-maintenance.ttl",
    ),
    "Manufacturer": OntologyTermMeta(
        local_name="Manufacturer",
        uri="https://ontology.factorylm.com/mira#Manufacturer",
        label="Manufacturer",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "MappingProposal": OntologyTermMeta(
        local_name="MappingProposal",
        uri="https://ontology.factorylm.com/mira#MappingProposal",
        label="Mapping proposal",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "MeasurementSignal": OntologyTermMeta(
        local_name="MeasurementSignal",
        uri="https://ontology.factorylm.com/mira#MeasurementSignal",
        label="Measurement signal",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "NetworkLink": OntologyTermMeta(
        local_name="NetworkLink",
        uri="https://ontology.factorylm.com/mira#NetworkLink",
        label="Network link",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "Observation": OntologyTermMeta(
        local_name="Observation",
        uri="https://ontology.factorylm.com/mira#Observation",
        label="Observation",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
        maps_to=("W3C SOSA sosa:Observation (mapped, not imported — see mappings/README.md)",),
    ),
    "Parameter": OntologyTermMeta(
        local_name="Parameter",
        uri="https://ontology.factorylm.com/mira#Parameter",
        label="Parameter",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "ParameterCard": OntologyTermMeta(
        local_name="ParameterCard",
        uri="https://ontology.factorylm.com/mira#ParameterCard",
        label="Parameter card",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "Part": OntologyTermMeta(
        local_name="Part",
        uri="https://ontology.factorylm.com/mira#Part",
        label="Part",
        term_status=TermStatus.CANONICAL,
        module="mira-maintenance.ttl",
    ),
    "PeBond": OntologyTermMeta(
        local_name="PeBond",
        uri="https://ontology.factorylm.com/mira#PeBond",
        label="PE bond",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "PhysicalStateClaim": OntologyTermMeta(
        local_name="PhysicalStateClaim",
        uri="https://ontology.factorylm.com/mira#PhysicalStateClaim",
        label="Physical state claim",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "PlcIoChannel": OntologyTermMeta(
        local_name="PlcIoChannel",
        uri="https://ontology.factorylm.com/mira#PlcIoChannel",
        label="PLC I/O channel",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "PowerDomain": OntologyTermMeta(
        local_name="PowerDomain",
        uri="https://ontology.factorylm.com/mira#PowerDomain",
        label="Power domain",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "PowerSource": OntologyTermMeta(
        local_name="PowerSource",
        uri="https://ontology.factorylm.com/mira#PowerSource",
        label="Power source",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "PrintObservation": OntologyTermMeta(
        local_name="PrintObservation",
        uri="https://ontology.factorylm.com/mira#PrintObservation",
        label="Print observation",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "PrintPackage": OntologyTermMeta(
        local_name="PrintPackage",
        uri="https://ontology.factorylm.com/mira#PrintPackage",
        label="Print package",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "Procedure": OntologyTermMeta(
        local_name="Procedure",
        uri="https://ontology.factorylm.com/mira#Procedure",
        label="Procedure",
        term_status=TermStatus.CANONICAL,
        module="mira-maintenance.ttl",
    ),
    "Program": OntologyTermMeta(
        local_name="Program",
        uri="https://ontology.factorylm.com/mira#Program",
        label="Program",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "ProvenanceTier": OntologyTermMeta(
        local_name="ProvenanceTier",
        uri="https://ontology.factorylm.com/mira#ProvenanceTier",
        label="Provenance tier",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "QualityState": OntologyTermMeta(
        local_name="QualityState",
        uri="https://ontology.factorylm.com/mira#QualityState",
        label="Quality state",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "QuantityKind": OntologyTermMeta(
        local_name="QuantityKind",
        uri="https://ontology.factorylm.com/mira#QuantityKind",
        label="Quantity kind",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "Register": OntologyTermMeta(
        local_name="Register",
        uri="https://ontology.factorylm.com/mira#Register",
        label="Register",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "Rejection": OntologyTermMeta(
        local_name="Rejection",
        uri="https://ontology.factorylm.com/mira#Rejection",
        label="Rejection",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "Remedy": OntologyTermMeta(
        local_name="Remedy",
        uri="https://ontology.factorylm.com/mira#Remedy",
        label="Remedy",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "Resolution": OntologyTermMeta(
        local_name="Resolution",
        uri="https://ontology.factorylm.com/mira#Resolution",
        label="Resolution",
        term_status=TermStatus.CANONICAL,
        module="mira-maintenance.ttl",
    ),
    "Routine": OntologyTermMeta(
        local_name="Routine",
        uri="https://ontology.factorylm.com/mira#Routine",
        label="Routine",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "SafetyAssessment": OntologyTermMeta(
        local_name="SafetyAssessment",
        uri="https://ontology.factorylm.com/mira#SafetyAssessment",
        label="Safety assessment",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "SafetyPrerequisite": OntologyTermMeta(
        local_name="SafetyPrerequisite",
        uri="https://ontology.factorylm.com/mira#SafetyPrerequisite",
        label="Safety prerequisite",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "SafetyTier": OntologyTermMeta(
        local_name="SafetyTier",
        uri="https://ontology.factorylm.com/mira#SafetyTier",
        label="Safety tier",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "ScalingRule": OntologyTermMeta(
        local_name="ScalingRule",
        uri="https://ontology.factorylm.com/mira#ScalingRule",
        label="Scaling rule",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "Sheet": OntologyTermMeta(
        local_name="Sheet",
        uri="https://ontology.factorylm.com/mira#Sheet",
        label="Sheet",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "Signal": OntologyTermMeta(
        local_name="Signal",
        uri="https://ontology.factorylm.com/mira#Signal",
        label="Signal",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "Site": OntologyTermMeta(
        local_name="Site",
        uri="https://ontology.factorylm.com/mira#Site",
        label="Site",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
        maps_to=("IEC 62264 (ISA-95) Site",),
    ),
    "SoftwareAgent": OntologyTermMeta(
        local_name="SoftwareAgent",
        uri="https://ontology.factorylm.com/mira#SoftwareAgent",
        label="Software agent",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
        maps_to=("W3C PROV-O prov:SoftwareAgent",),
    ),
    "SourceDocument": OntologyTermMeta(
        local_name="SourceDocument",
        uri="https://ontology.factorylm.com/mira#SourceDocument",
        label="Source document",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "StatusSignal": OntologyTermMeta(
        local_name="StatusSignal",
        uri="https://ontology.factorylm.com/mira#StatusSignal",
        label="Status signal",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "Supersession": OntologyTermMeta(
        local_name="Supersession",
        uri="https://ontology.factorylm.com/mira#Supersession",
        label="Supersession",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "Technician": OntologyTermMeta(
        local_name="Technician",
        uri="https://ontology.factorylm.com/mira#Technician",
        label="Technician",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
        maps_to=("W3C PROV-O prov:Person",),
    ),
    "TechnicianObservation": OntologyTermMeta(
        local_name="TechnicianObservation",
        uri="https://ontology.factorylm.com/mira#TechnicianObservation",
        label="Technician observation",
        term_status=TermStatus.CANONICAL,
        module="mira-maintenance.ttl",
    ),
    "Terminal": OntologyTermMeta(
        local_name="Terminal",
        uri="https://ontology.factorylm.com/mira#Terminal",
        label="Terminal",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "TerminalStrip": OntologyTermMeta(
        local_name="TerminalStrip",
        uri="https://ontology.factorylm.com/mira#TerminalStrip",
        label="Terminal strip",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "TrustState": OntologyTermMeta(
        local_name="TrustState",
        uri="https://ontology.factorylm.com/mira#TrustState",
        label="Trust state",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "UnsNode": OntologyTermMeta(
        local_name="UnsNode",
        uri="https://ontology.factorylm.com/mira#UnsNode",
        label="UNS node",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "ValidityInterval": OntologyTermMeta(
        local_name="ValidityInterval",
        uri="https://ontology.factorylm.com/mira#ValidityInterval",
        label="Validity interval",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "ValueType": OntologyTermMeta(
        local_name="ValueType",
        uri="https://ontology.factorylm.com/mira#ValueType",
        label="Value type",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "VoiceTranscript": OntologyTermMeta(
        local_name="VoiceTranscript",
        uri="https://ontology.factorylm.com/mira#VoiceTranscript",
        label="Voice transcript",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "WorkCell": OntologyTermMeta(
        local_name="WorkCell",
        uri="https://ontology.factorylm.com/mira#WorkCell",
        label="Work cell",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
        maps_to=("IEC 62264 (ISA-95) WorkCell",),
    ),
    "WorkOrder": OntologyTermMeta(
        local_name="WorkOrder",
        uri="https://ontology.factorylm.com/mira#WorkOrder",
        label="Work order",
        term_status=TermStatus.CANONICAL,
        module="mira-maintenance.ttl",
    ),
    "agent_id": OntologyTermMeta(
        local_name="agent_id",
        uri="https://ontology.factorylm.com/mira#agent_id",
        label="agent_id",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "alarm_for": OntologyTermMeta(
        local_name="alarm_for",
        uri="https://ontology.factorylm.com/mira#alarm_for",
        label="alarm_for",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "alias": OntologyTermMeta(
        local_name="alias",
        uri="https://ontology.factorylm.com/mira#alias",
        label="alias",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "appears_on": OntologyTermMeta(
        local_name="appears_on",
        uri="https://ontology.factorylm.com/mira#appears_on",
        label="appears_on",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "approval_deprecated": OntologyTermMeta(
        local_name="approval_deprecated",
        uri="https://ontology.factorylm.com/mira#approval_deprecated",
        label="deprecated",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "approval_needs_review": OntologyTermMeta(
        local_name="approval_needs_review",
        uri="https://ontology.factorylm.com/mira#approval_needs_review",
        label="needs_review",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "approval_proposed": OntologyTermMeta(
        local_name="approval_proposed",
        uri="https://ontology.factorylm.com/mira#approval_proposed",
        label="proposed",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "approval_rejected": OntologyTermMeta(
        local_name="approval_rejected",
        uri="https://ontology.factorylm.com/mira#approval_rejected",
        label="rejected",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "approval_state": OntologyTermMeta(
        local_name="approval_state",
        uri="https://ontology.factorylm.com/mira#approval_state",
        label="approval_state",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "approval_verified": OntologyTermMeta(
        local_name="approval_verified",
        uri="https://ontology.factorylm.com/mira#approval_verified",
        label="verified",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "approved_at": OntologyTermMeta(
        local_name="approved_at",
        uri="https://ontology.factorylm.com/mira#approved_at",
        label="approved_at",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "approved_by": OntologyTermMeta(
        local_name="approved_by",
        uri="https://ontology.factorylm.com/mira#approved_by",
        label="approved_by",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "audioDurationSeconds": OntologyTermMeta(
        local_name="audioDurationSeconds",
        uri="https://ontology.factorylm.com/mira#audioDurationSeconds",
        label="audioDurationSeconds",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "belongs_to_device": OntologyTermMeta(
        local_name="belongs_to_device",
        uri="https://ontology.factorylm.com/mira#belongs_to_device",
        label="belongs_to_device",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "bypassIntentDetected": OntologyTermMeta(
        local_name="bypassIntentDetected",
        uri="https://ontology.factorylm.com/mira#bypassIntentDetected",
        label="bypassIntentDetected",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "bypass_refusal": OntologyTermMeta(
        local_name="bypass_refusal",
        uri="https://ontology.factorylm.com/mira#bypass_refusal",
        label="bypass_refusal",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "caused_by": OntologyTermMeta(
        local_name="caused_by",
        uri="https://ontology.factorylm.com/mira#caused_by",
        label="caused_by",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "causes_fault": OntologyTermMeta(
        local_name="causes_fault",
        uri="https://ontology.factorylm.com/mira#causes_fault",
        label="causes_fault",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "cite_doc": OntologyTermMeta(
        local_name="cite_doc",
        uri="https://ontology.factorylm.com/mira#cite_doc",
        label="cite_doc",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "cite_excerpt": OntologyTermMeta(
        local_name="cite_excerpt",
        uri="https://ontology.factorylm.com/mira#cite_excerpt",
        label="cite_excerpt",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "cite_locator": OntologyTermMeta(
        local_name="cite_locator",
        uri="https://ontology.factorylm.com/mira#cite_locator",
        label="cite_locator",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "clock_gateway": OntologyTermMeta(
        local_name="clock_gateway",
        uri="https://ontology.factorylm.com/mira#clock_gateway",
        label="gateway",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "clock_ingest": OntologyTermMeta(
        local_name="clock_ingest",
        uri="https://ontology.factorylm.com/mira#clock_ingest",
        label="ingest",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "clock_plc": OntologyTermMeta(
        local_name="clock_plc",
        uri="https://ontology.factorylm.com/mira#clock_plc",
        label="plc",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "clock_source": OntologyTermMeta(
        local_name="clock_source",
        uri="https://ontology.factorylm.com/mira#clock_source",
        label="clock_source",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "closed_by": OntologyTermMeta(
        local_name="closed_by",
        uri="https://ontology.factorylm.com/mira#closed_by",
        label="closed_by",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
    ),
    "commanded_by": OntologyTermMeta(
        local_name="commanded_by",
        uri="https://ontology.factorylm.com/mira#commanded_by",
        label="commanded_by",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "commands": OntologyTermMeta(
        local_name="commands",
        uri="https://ontology.factorylm.com/mira#commands",
        label="commands",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "component_of": OntologyTermMeta(
        local_name="component_of",
        uri="https://ontology.factorylm.com/mira#component_of",
        label="component_of",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "confidence": OntologyTermMeta(
        local_name="confidence",
        uri="https://ontology.factorylm.com/mira#confidence",
        label="confidence",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "connected_to": OntologyTermMeta(
        local_name="connected_to",
        uri="https://ontology.factorylm.com/mira#connected_to",
        label="connected_to",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "controlled_by": OntologyTermMeta(
        local_name="controlled_by",
        uri="https://ontology.factorylm.com/mira#controlled_by",
        label="controlled_by",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "controls": OntologyTermMeta(
        local_name="controls",
        uri="https://ontology.factorylm.com/mira#controls",
        label="controls",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "cross_references": OntologyTermMeta(
        local_name="cross_references",
        uri="https://ontology.factorylm.com/mira#cross_references",
        label="cross_references",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "datatype": OntologyTermMeta(
        local_name="datatype",
        uri="https://ontology.factorylm.com/mira#datatype",
        label="datatype",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "decodes": OntologyTermMeta(
        local_name="decodes",
        uri="https://ontology.factorylm.com/mira#decodes",
        label="decodes",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "derived_from": OntologyTermMeta(
        local_name="derived_from",
        uri="https://ontology.factorylm.com/mira#derived_from",
        label="derived_from",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
        maps_to=("W3C PROV-O prov:wasDerivedFrom",),
    ),
    "describes_family": OntologyTermMeta(
        local_name="describes_family",
        uri="https://ontology.factorylm.com/mira#describes_family",
        label="describes_family",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "detected_by": OntologyTermMeta(
        local_name="detected_by",
        uri="https://ontology.factorylm.com/mira#detected_by",
        label="detected_by",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
    ),
    "display_name": OntologyTermMeta(
        local_name="display_name",
        uri="https://ontology.factorylm.com/mira#display_name",
        label="display_name",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "documented_in": OntologyTermMeta(
        local_name="documented_in",
        uri="https://ontology.factorylm.com/mira#documented_in",
        label="documented_in",
        term_status=TermStatus.PROPOSED,
        module="mira-core.ttl",
    ),
    "documented_procedure": OntologyTermMeta(
        local_name="documented_procedure",
        uri="https://ontology.factorylm.com/mira#documented_procedure",
        label="documented_procedure",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
    ),
    "driven_by": OntologyTermMeta(
        local_name="driven_by",
        uri="https://ontology.factorylm.com/mira#driven_by",
        label="driven_by",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "drives": OntologyTermMeta(
        local_name="drives",
        uri="https://ontology.factorylm.com/mira#drives",
        label="drives",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "effect_of": OntologyTermMeta(
        local_name="effect_of",
        uri="https://ontology.factorylm.com/mira#effect_of",
        label="effect_of",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
    ),
    "emitsActionableProcedure": OntologyTermMeta(
        local_name="emitsActionableProcedure",
        uri="https://ontology.factorylm.com/mira#emitsActionableProcedure",
        label="emitsActionableProcedure",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "endpoint_unresolved": OntologyTermMeta(
        local_name="endpoint_unresolved",
        uri="https://ontology.factorylm.com/mira#endpoint_unresolved",
        label="endpoint_unresolved",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "event_timestamp": OntologyTermMeta(
        local_name="event_timestamp",
        uri="https://ontology.factorylm.com/mira#event_timestamp",
        label="event_timestamp",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "expected_band": OntologyTermMeta(
        local_name="expected_band",
        uri="https://ontology.factorylm.com/mira#expected_band",
        label="expected_band",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "exposed_as_current": OntologyTermMeta(
        local_name="exposed_as_current",
        uri="https://ontology.factorylm.com/mira#exposed_as_current",
        label="exposed_as_current",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "fault_meaning": OntologyTermMeta(
        local_name="fault_meaning",
        uri="https://ontology.factorylm.com/mira#fault_meaning",
        label="fault_meaning",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "fault_mnemonic": OntologyTermMeta(
        local_name="fault_mnemonic",
        uri="https://ontology.factorylm.com/mira#fault_mnemonic",
        label="fault_mnemonic",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "fault_of": OntologyTermMeta(
        local_name="fault_of",
        uri="https://ontology.factorylm.com/mira#fault_of",
        label="fault_of",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "fc_comm": OntologyTermMeta(
        local_name="fc_comm",
        uri="https://ontology.factorylm.com/mira#fc_comm",
        label="comm",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "fc_ground": OntologyTermMeta(
        local_name="fc_ground",
        uri="https://ontology.factorylm.com/mira#fc_ground",
        label="ground",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "fc_power": OntologyTermMeta(
        local_name="fc_power",
        uri="https://ontology.factorylm.com/mira#fc_power",
        label="power",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "fc_safety": OntologyTermMeta(
        local_name="fc_safety",
        uri="https://ontology.factorylm.com/mira#fc_safety",
        label="safety",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "fc_signal": OntologyTermMeta(
        local_name="fc_signal",
        uri="https://ontology.factorylm.com/mira#fc_signal",
        label="signal",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "fc_unknown": OntologyTermMeta(
        local_name="fc_unknown",
        uri="https://ontology.factorylm.com/mira#fc_unknown",
        label="unknown",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "fed_by": OntologyTermMeta(
        local_name="fed_by",
        uri="https://ontology.factorylm.com/mira#fed_by",
        label="fed_by",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "feeds": OntologyTermMeta(
        local_name="feeds",
        uri="https://ontology.factorylm.com/mira#feeds",
        label="feeds",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "freshness": OntologyTermMeta(
        local_name="freshness",
        uri="https://ontology.factorylm.com/mira#freshness",
        label="freshness",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "freshness_live": OntologyTermMeta(
        local_name="freshness_live",
        uri="https://ontology.factorylm.com/mira#freshness_live",
        label="live",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "freshness_stale": OntologyTermMeta(
        local_name="freshness_stale",
        uri="https://ontology.factorylm.com/mira#freshness_stale",
        label="stale",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "function_class": OntologyTermMeta(
        local_name="function_class",
        uri="https://ontology.factorylm.com/mira#function_class",
        label="function_class",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "generatedBy": OntologyTermMeta(
        local_name="generatedBy",
        uri="https://ontology.factorylm.com/mira#generatedBy",
        label="generatedBy",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
        maps_to=("W3C PROV-O prov:wasGeneratedBy (mapped, not imported)",),
    ),
    "has_alarm": OntologyTermMeta(
        local_name="has_alarm",
        uri="https://ontology.factorylm.com/mira#has_alarm",
        label="has_alarm",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "has_child": OntologyTermMeta(
        local_name="has_child",
        uri="https://ontology.factorylm.com/mira#has_child",
        label="has_child",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "has_component": OntologyTermMeta(
        local_name="has_component",
        uri="https://ontology.factorylm.com/mira#has_component",
        label="has_component",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "has_effect": OntologyTermMeta(
        local_name="has_effect",
        uri="https://ontology.factorylm.com/mira#has_effect",
        label="has_effect",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
    ),
    "has_fault": OntologyTermMeta(
        local_name="has_fault",
        uri="https://ontology.factorylm.com/mira#has_fault",
        label="has_fault",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "has_feedback": OntologyTermMeta(
        local_name="has_feedback",
        uri="https://ontology.factorylm.com/mira#has_feedback",
        label="has_feedback",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "has_instance": OntologyTermMeta(
        local_name="has_instance",
        uri="https://ontology.factorylm.com/mira#has_instance",
        label="has_instance",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "has_parent": OntologyTermMeta(
        local_name="has_parent",
        uri="https://ontology.factorylm.com/mira#has_parent",
        label="has_parent",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "has_scaling": OntologyTermMeta(
        local_name="has_scaling",
        uri="https://ontology.factorylm.com/mira#has_scaling",
        label="has_scaling",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "indicates": OntologyTermMeta(
        local_name="indicates",
        uri="https://ontology.factorylm.com/mira#indicates",
        label="indicates",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "instance_of": OntologyTermMeta(
        local_name="instance_of",
        uri="https://ontology.factorylm.com/mira#instance_of",
        label="instance_of",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "interlocked_by": OntologyTermMeta(
        local_name="interlocked_by",
        uri="https://ontology.factorylm.com/mira#interlocked_by",
        label="interlocked_by",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "interlocks": OntologyTermMeta(
        local_name="interlocks",
        uri="https://ontology.factorylm.com/mira#interlocks",
        label="interlocks",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "invalidated_by": OntologyTermMeta(
        local_name="invalidated_by",
        uri="https://ontology.factorylm.com/mira#invalidated_by",
        label="invalidated_by",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "invalidates": OntologyTermMeta(
        local_name="invalidates",
        uri="https://ontology.factorylm.com/mira#invalidates",
        label="invalidates",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "manufactured_by": OntologyTermMeta(
        local_name="manufactured_by",
        uri="https://ontology.factorylm.com/mira#manufactured_by",
        label="manufactured_by",
        term_status=TermStatus.PROPOSED,
        module="mira-core.ttl",
    ),
    "maps_to_approval_state": OntologyTermMeta(
        local_name="maps_to_approval_state",
        uri="https://ontology.factorylm.com/mira#maps_to_approval_state",
        label="maps_to_approval_state",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "match_keyword": OntologyTermMeta(
        local_name="match_keyword",
        uri="https://ontology.factorylm.com/mira#match_keyword",
        label="match_keyword",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "member_of_family": OntologyTermMeta(
        local_name="member_of_family",
        uri="https://ontology.factorylm.com/mira#member_of_family",
        label="member_of_family",
        term_status=TermStatus.PROPOSED,
        module="mira-core.ttl",
    ),
    "monitored_by": OntologyTermMeta(
        local_name="monitored_by",
        uri="https://ontology.factorylm.com/mira#monitored_by",
        label="monitored_by",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "monitors": OntologyTermMeta(
        local_name="monitors",
        uri="https://ontology.factorylm.com/mira#monitors",
        label="monitors",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "object": OntologyTermMeta(
        local_name="object",
        uri="https://ontology.factorylm.com/mira#object",
        label="object",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "observed_as": OntologyTermMeta(
        local_name="observed_as",
        uri="https://ontology.factorylm.com/mira#observed_as",
        label="observed_as",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "observed_signal": OntologyTermMeta(
        local_name="observed_signal",
        uri="https://ontology.factorylm.com/mira#observed_signal",
        label="observed_signal",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "pack_id": OntologyTermMeta(
        local_name="pack_id",
        uri="https://ontology.factorylm.com/mira#pack_id",
        label="pack_id",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "part_required_by": OntologyTermMeta(
        local_name="part_required_by",
        uri="https://ontology.factorylm.com/mira#part_required_by",
        label="part_required_by",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
    ),
    "powered_by": OntologyTermMeta(
        local_name="powered_by",
        uri="https://ontology.factorylm.com/mira#powered_by",
        label="powered_by",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "powers": OntologyTermMeta(
        local_name="powers",
        uri="https://ontology.factorylm.com/mira#powers",
        label="powers",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "predicate": OntologyTermMeta(
        local_name="predicate",
        uri="https://ontology.factorylm.com/mira#predicate",
        label="predicate",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "presents_action_as_permitted": OntologyTermMeta(
        local_name="presents_action_as_permitted",
        uri="https://ontology.factorylm.com/mira#presents_action_as_permitted",
        label="presents_action_as_permitted",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "proposed_by": OntologyTermMeta(
        local_name="proposed_by",
        uri="https://ontology.factorylm.com/mira#proposed_by",
        label="proposed_by",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "protected_by": OntologyTermMeta(
        local_name="protected_by",
        uri="https://ontology.factorylm.com/mira#protected_by",
        label="protected_by",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "protects": OntologyTermMeta(
        local_name="protects",
        uri="https://ontology.factorylm.com/mira#protects",
        label="protects",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "provenance_tier": OntologyTermMeta(
        local_name="provenance_tier",
        uri="https://ontology.factorylm.com/mira#provenance_tier",
        label="provenance_tier",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "qk_current": OntologyTermMeta(
        local_name="qk_current",
        uri="https://ontology.factorylm.com/mira#qk_current",
        label="current",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
        maps_to=("http://qudt.org/vocab/quantitykind/ElectricCurrent",),
    ),
    "qk_frequency": OntologyTermMeta(
        local_name="qk_frequency",
        uri="https://ontology.factorylm.com/mira#qk_frequency",
        label="frequency",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
        maps_to=("http://qudt.org/vocab/quantitykind/Frequency",),
    ),
    "qk_voltage": OntologyTermMeta(
        local_name="qk_voltage",
        uri="https://ontology.factorylm.com/mira#qk_voltage",
        label="voltage",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
        maps_to=("http://qudt.org/vocab/quantitykind/Voltage",),
    ),
    "quality": OntologyTermMeta(
        local_name="quality",
        uri="https://ontology.factorylm.com/mira#quality",
        label="quality",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "quality_bad": OntologyTermMeta(
        local_name="quality_bad",
        uri="https://ontology.factorylm.com/mira#quality_bad",
        label="bad",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "quality_good": OntologyTermMeta(
        local_name="quality_good",
        uri="https://ontology.factorylm.com/mira#quality_good",
        label="good",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "quality_stale": OntologyTermMeta(
        local_name="quality_stale",
        uri="https://ontology.factorylm.com/mira#quality_stale",
        label="stale",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "quality_uncertain": OntologyTermMeta(
        local_name="quality_uncertain",
        uri="https://ontology.factorylm.com/mira#quality_uncertain",
        label="uncertain",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "quantity_kind": OntologyTermMeta(
        local_name="quantity_kind",
        uri="https://ontology.factorylm.com/mira#quantity_kind",
        label="quantity_kind",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "read_only": OntologyTermMeta(
        local_name="read_only",
        uri="https://ontology.factorylm.com/mira#read_only",
        label="read_only",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "register_addr": OntologyTermMeta(
        local_name="register_addr",
        uri="https://ontology.factorylm.com/mira#register_addr",
        label="register_addr",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "reports_feedback_for": OntologyTermMeta(
        local_name="reports_feedback_for",
        uri="https://ontology.factorylm.com/mira#reports_feedback_for",
        label="reports_feedback_for",
        term_status=TermStatus.PROPOSED,
        module="mira-controls.ttl",
    ),
    "requiresSafetyPrerequisite": OntologyTermMeta(
        local_name="requiresSafetyPrerequisite",
        uri="https://ontology.factorylm.com/mira#requiresSafetyPrerequisite",
        label="requiresSafetyPrerequisite",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "requires_part": OntologyTermMeta(
        local_name="requires_part",
        uri="https://ontology.factorylm.com/mira#requires_part",
        label="requires_part",
        term_status=TermStatus.PROPOSED,
        module="mira-maintenance.ttl",
    ),
    "requires_safety": OntologyTermMeta(
        local_name="requires_safety",
        uri="https://ontology.factorylm.com/mira#requires_safety",
        label="requires_safety",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "resolved_by": OntologyTermMeta(
        local_name="resolved_by",
        uri="https://ontology.factorylm.com/mira#resolved_by",
        label="resolved_by",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "resolves": OntologyTermMeta(
        local_name="resolves",
        uri="https://ontology.factorylm.com/mira#resolves",
        label="resolves",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "safetyTier": OntologyTermMeta(
        local_name="safetyTier",
        uri="https://ontology.factorylm.com/mira#safetyTier",
        label="safetyTier",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "satisfiedByRemedy": OntologyTermMeta(
        local_name="satisfiedByRemedy",
        uri="https://ontology.factorylm.com/mira#satisfiedByRemedy",
        label="satisfiedByRemedy",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "scaling": OntologyTermMeta(
        local_name="scaling",
        uri="https://ontology.factorylm.com/mira#scaling",
        label="scaling",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "schema_version": OntologyTermMeta(
        local_name="schema_version",
        uri="https://ontology.factorylm.com/mira#schema_version",
        label="schema_version",
        term_status=TermStatus.CANONICAL,
        module="mira-drives.ttl",
    ),
    "scoped_to": OntologyTermMeta(
        local_name="scoped_to",
        uri="https://ontology.factorylm.com/mira#scoped_to",
        label="scoped_to",
        term_status=TermStatus.PROPOSED,
        module="mira-drives.ttl",
    ),
    "shows": OntologyTermMeta(
        local_name="shows",
        uri="https://ontology.factorylm.com/mira#shows",
        label="shows",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "sourceHash": OntologyTermMeta(
        local_name="sourceHash",
        uri="https://ontology.factorylm.com/mira#sourceHash",
        label="sourceHash",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "source_hash": OntologyTermMeta(
        local_name="source_hash",
        uri="https://ontology.factorylm.com/mira#source_hash",
        label="source_hash",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "subject": OntologyTermMeta(
        local_name="subject",
        uri="https://ontology.factorylm.com/mira#subject",
        label="subject",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "superseded_by": OntologyTermMeta(
        local_name="superseded_by",
        uri="https://ontology.factorylm.com/mira#superseded_by",
        label="superseded_by",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "supersedes": OntologyTermMeta(
        local_name="supersedes",
        uri="https://ontology.factorylm.com/mira#supersedes",
        label="supersedes",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "supported_by": OntologyTermMeta(
        local_name="supported_by",
        uri="https://ontology.factorylm.com/mira#supported_by",
        label="supported_by",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "terminal_label": OntologyTermMeta(
        local_name="terminal_label",
        uri="https://ontology.factorylm.com/mira#terminal_label",
        label="terminal_label",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
    "terminates": OntologyTermMeta(
        local_name="terminates",
        uri="https://ontology.factorylm.com/mira#terminates",
        label="terminates",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "terminates_at": OntologyTermMeta(
        local_name="terminates_at",
        uri="https://ontology.factorylm.com/mira#terminates_at",
        label="terminates_at",
        term_status=TermStatus.PROPOSED,
        module="mira-electrical.ttl",
    ),
    "tier1_immediate_stop": OntologyTermMeta(
        local_name="tier1_immediate_stop",
        uri="https://ontology.factorylm.com/mira#tier1_immediate_stop",
        label="tier1_immediate_stop",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "tier2_contextual_hazard": OntologyTermMeta(
        local_name="tier2_contextual_hazard",
        uri="https://ontology.factorylm.com/mira#tier2_contextual_hazard",
        label="tier2_contextual_hazard",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "tier3_educational_allowed": OntologyTermMeta(
        local_name="tier3_educational_allowed",
        uri="https://ontology.factorylm.com/mira#tier3_educational_allowed",
        label="tier3_educational_allowed",
        term_status=TermStatus.PROPOSED,
        module="mira-safety.ttl",
    ),
    "tier_bench_verified": OntologyTermMeta(
        local_name="tier_bench_verified",
        uri="https://ontology.factorylm.com/mira#tier_bench_verified",
        label="bench_verified",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "tier_manual_cited": OntologyTermMeta(
        local_name="tier_manual_cited",
        uri="https://ontology.factorylm.com/mira#tier_manual_cited",
        label="manual_cited",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "tool_version": OntologyTermMeta(
        local_name="tool_version",
        uri="https://ontology.factorylm.com/mira#tool_version",
        label="tool_version",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "transcribeModel": OntologyTermMeta(
        local_name="transcribeModel",
        uri="https://ontology.factorylm.com/mira#transcribeModel",
        label="transcribeModel",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "transcriptConfidence": OntologyTermMeta(
        local_name="transcriptConfidence",
        uri="https://ontology.factorylm.com/mira#transcriptConfidence",
        label="transcriptConfidence",
        term_status=TermStatus.PROPOSED,
        module="mira-evidence.ttl",
    ),
    "trust": OntologyTermMeta(
        local_name="trust",
        uri="https://ontology.factorylm.com/mira#trust",
        label="trust",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "trust_human_verified": OntologyTermMeta(
        local_name="trust_human_verified",
        uri="https://ontology.factorylm.com/mira#trust_human_verified",
        label="human_verified",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "trust_machine_verified": OntologyTermMeta(
        local_name="trust_machine_verified",
        uri="https://ontology.factorylm.com/mira#trust_machine_verified",
        label="machine_verified",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "trust_proposed": OntologyTermMeta(
        local_name="trust_proposed",
        uri="https://ontology.factorylm.com/mira#trust_proposed",
        label="proposed",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "trust_unresolved": OntologyTermMeta(
        local_name="trust_unresolved",
        uri="https://ontology.factorylm.com/mira#trust_unresolved",
        label="unresolved",
        term_status=TermStatus.CANONICAL,
        module="mira-evidence.ttl",
    ),
    "unit": OntologyTermMeta(
        local_name="unit",
        uri="https://ontology.factorylm.com/mira#unit",
        label="unit",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "uns_path": OntologyTermMeta(
        local_name="uns_path",
        uri="https://ontology.factorylm.com/mira#uns_path",
        label="uns_path",
        term_status=TermStatus.CANONICAL,
        module="mira-core.ttl",
    ),
    "value": OntologyTermMeta(
        local_name="value",
        uri="https://ontology.factorylm.com/mira#value",
        label="value",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "value_type": OntologyTermMeta(
        local_name="value_type",
        uri="https://ontology.factorylm.com/mira#value_type",
        label="value_type",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "valuetype_bool": OntologyTermMeta(
        local_name="valuetype_bool",
        uri="https://ontology.factorylm.com/mira#valuetype_bool",
        label="bool",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "valuetype_enum": OntologyTermMeta(
        local_name="valuetype_enum",
        uri="https://ontology.factorylm.com/mira#valuetype_enum",
        label="enum",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "valuetype_float": OntologyTermMeta(
        local_name="valuetype_float",
        uri="https://ontology.factorylm.com/mira#valuetype_float",
        label="float",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "valuetype_int": OntologyTermMeta(
        local_name="valuetype_int",
        uri="https://ontology.factorylm.com/mira#valuetype_int",
        label="int",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "valuetype_string": OntologyTermMeta(
        local_name="valuetype_string",
        uri="https://ontology.factorylm.com/mira#valuetype_string",
        label="string",
        term_status=TermStatus.CANONICAL,
        module="mira-controls.ttl",
    ),
    "wire_number": OntologyTermMeta(
        local_name="wire_number",
        uri="https://ontology.factorylm.com/mira#wire_number",
        label="wire_number",
        term_status=TermStatus.CANONICAL,
        module="mira-electrical.ttl",
    ),
}
