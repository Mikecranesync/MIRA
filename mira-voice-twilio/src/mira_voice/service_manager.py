"""W7 Commercial AI Maintenance Service Manager core (BD-3, BD-1, ADR-0040)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from mira_voice.interfaces import (
    ACLStore,
    BudgetGuard,
    EditionMode,
    EvidenceProvider,
    IncidentStore,
    LLMProvider,
    ManualDiscoveryProvider,
)

UUSD_PER_USD = 1_000_000
COMMERCIAL_CEILING_UUSD_PER_MIN = 120_000  # $0.12/min gross 1-leg ceiling (AT-12)
SERVICE_1LEG_ALL_IN_UUSD_PER_MIN = 102_175  # $0.0785 * 1.15 + $0.0119 = $0.102175 exact
STANDARD_11MIN_RESERVE_UUSD = 1_123_925  # 11 * 102,175 uUSD = $1.123925 exact
DECLINED_1LEG_UUSD = 9_775  # $0.0085 * 1.15 = $0.009775 exact
STANDALONE_MAX_PUBLIC_ENTRIES = 20


class EditionBoundaryError(RuntimeError):
    """Raised when standalone competition IP boundaries (BD-1) are violated."""


@dataclass(frozen=True)
class UnitEconomicsSnapshot:
    """Integer micro-dollar unit-economics record separating service cost from harness overhead."""

    call_sid: str
    billed_minutes: int
    service_gross_uusd: int
    harness_overhead_uusd: int
    service_uusd_per_min: int
    ceiling_uusd_per_min: int = COMMERCIAL_CEILING_UUSD_PER_MIN

    @property
    def within_commercial_ceiling(self) -> bool:
        return self.service_uusd_per_min <= self.ceiling_uusd_per_min


class MaintenanceServiceManager:
    """Orchestrates MIRA Voice service contracts, unit-economics metering, and edition isolation."""

    def __init__(
        self,
        *,
        edition: EditionMode,
        evidence_provider: EvidenceProvider,
        incident_store: IncidentStore,
        acl_store: ACLStore,
        budget_guard: BudgetGuard,
        llm_provider: Optional[LLMProvider] = None,
        manual_discovery: Optional[ManualDiscoveryProvider] = None,
    ) -> None:
        self.edition = edition
        self.evidence_provider = evidence_provider
        self.incident_store = incident_store
        self.acl_store = acl_store
        self.budget_guard = budget_guard
        self.llm_provider = llm_provider
        self.manual_discovery = manual_discovery
        self._economics_log: list[UnitEconomicsSnapshot] = []
        self.enforce_edition_boundary()

    def enforce_edition_boundary(self) -> None:
        """Verify standalone competition edition stays within BD-1 public-entry bounds."""
        if self.edition == EditionMode.STANDALONE_COMPETITION:
            entries = self.evidence_provider.list_verified_entries()
            if len(entries) > STANDALONE_MAX_PUBLIC_ENTRIES:
                raise EditionBoundaryError(
                    f"Standalone competition edition allows at most "
                    f"{STANDALONE_MAX_PUBLIC_ENTRIES} verified public entries; "
                    f"received {len(entries)}"
                )

    def edition_capabilities(self) -> dict[str, object]:
        """Return explicit capability flags for the active edition (BD-3 / ADR-0040)."""
        is_enterprise = self.edition == EditionMode.FACTORYLM_ENTERPRISE
        return {
            "edition": self.edition.value,
            "help_never_waits_on_setup": True,
            "public_entry_cap": None if is_enterprise else STANDALONE_MAX_PUBLIC_ENTRIES,
            "enterprise_oem_packs_enabled": is_enterprise,
            "enterprise_kg_enabled": is_enterprise,
            "cmms_write_mode": "copy_only",
            "commercial_ceiling_uusd_per_min": COMMERCIAL_CEILING_UUSD_PER_MIN,
        }

    def record_call_economics(
        self,
        *,
        call_sid: str,
        billed_minutes: int,
        service_gross_uusd: int,
        harness_overhead_uusd: int = 0,
    ) -> UnitEconomicsSnapshot:
        """Meter 1-leg gross service cost/min in integer micro-dollars (ROUND_UP)."""
        if billed_minutes <= 0:
            raise ValueError("billed_minutes must be positive")
        if service_gross_uusd < 0 or harness_overhead_uusd < 0:
            raise ValueError("micro-dollar amounts must be non-negative")
        # Conservative integer ceiling division (ROUND_UP)
        service_uusd_per_min = (service_gross_uusd + billed_minutes - 1) // billed_minutes
        snapshot = UnitEconomicsSnapshot(
            call_sid=call_sid,
            billed_minutes=billed_minutes,
            service_gross_uusd=service_gross_uusd,
            harness_overhead_uusd=harness_overhead_uusd,
            service_uusd_per_min=service_uusd_per_min,
        )
        self._economics_log.append(snapshot)
        return snapshot

    def economics_summary(self) -> dict[str, object]:
        """Aggregate metered unit economics across recorded calls."""
        if not self._economics_log:
            return {
                "calls_metered": 0,
                "total_billed_minutes": 0,
                "total_service_gross_uusd": 0,
                "total_harness_overhead_uusd": 0,
                "avg_service_uusd_per_min": 0,
                "all_within_ceiling": True,
            }
        total_min = sum(s.billed_minutes for s in self._economics_log)
        total_svc = sum(s.service_gross_uusd for s in self._economics_log)
        total_harness = sum(s.harness_overhead_uusd for s in self._economics_log)
        avg_per_min = (total_svc + total_min - 1) // total_min
        return {
            "calls_metered": len(self._economics_log),
            "total_billed_minutes": total_min,
            "total_service_gross_uusd": total_svc,
            "total_harness_overhead_uusd": total_harness,
            "avg_service_uusd_per_min": avg_per_min,
            "all_within_ceiling": all(s.within_commercial_ceiling for s in self._economics_log),
        }
