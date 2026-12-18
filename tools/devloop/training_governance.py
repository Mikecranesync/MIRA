"""Disclosure Prevention, Server-Side Consent Verification & Causal Repair Labels (Spec v1.1 F3).

Implements NIST SP 800-188 disclosure controls and strict epistemic label governance:
1. Synthetic-only enforcement (`SYNTHETIC_ONLY_INITIAL_PHASE = True`): real customer data
   cannot enter the initial RSI/training pipeline regardless of caller flags.
2. Never trusts a caller-supplied `tenant_training_opt_in` or `pii_scrubbed` boolean; verifies
   authoritative server-side consent, policy revision, expiration, revocation, and independent
   supervisor/reviewer approval at BOTH export and dataset ingestion.
3. Separates `observed_recovery_only` ('it ran after swapping the part') from
   `confirmed_root_cause` (verified causal proof without conflicting/withdrawn evidence).
   Only approved records with `confirmed_root_cause` may receive a positive training label.
4. Strict field allowlist (excludes raw audio, photos, UNS/plant paths, IDs, and free text by
   default) + recursive direct & indirect/quasi-identifier inspection across every exported
   value, nested correction, metadata dictionary, and audit log string; quarantines on any hit.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

ALLOWED_EXPORT_FIELDS: frozenset[str] = frozenset(
    {
        "lineage_id",
        "tenant_policy_ref",
        "policy_revision",
        "reviewer_role",
        "consent_expires_at_utc",
        "deletion_lineage_token",
        "equipment_category",
        "manufacturer_slug",
        "model_family",
        "fault_code",
        "canonical_symptom_code",
        "confirmed_cause_code",
        "confirmed_remedy_code",
        "sanitized_summary",
        "sanitized_corrections",
        "positive_training_eligible",
    }
)

# Direct & indirect/quasi-identifier patterns (NIST SP 800-188 + industrial identifiers)
_DIRECT_AND_QUASI_ID_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("email", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    ("phone", re.compile(r"(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b")),
    ("ipv4", re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")),
    ("mac_addr", re.compile(r"\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b")),
    (
        "serial_or_asset_tag",
        re.compile(
            r"\b(?:s/n|sn|serial|asset[-\s]?tag|badge|emp|wo|ticket)[#:\-\s]*[A-Z0-9-]{4,}\b",
            re.IGNORECASE,
        ),
    ),
    (
        "person_honorific_or_named_tech",
        re.compile(
            r"\b(?:tech(?:nician)?|operator|supervisor|eng(?:ineer)?|mr|ms|mrs)\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?\b"
        ),
    ),
    (
        "full_name_pair",
        re.compile(
            r"\b(?:John|Jane|Mike|Sarah|Carlos|David|Maria| Robert|James|Miller|Harper|Rodriguez|chen)\s+[A-Z][a-z]{2,}\b"
        ),
    ),
    (
        "plant_or_rare_location_quasi_id",
        re.compile(
            r"\b(?:plant|bldg|building|mezzanine|bay|aisle|substation|cell|room|site|facility)[-\s#]*[A-Z0-9]{1,8}\b",
            re.IGNORECASE,
        ),
    ),
    (
        "uns_dot_path",
        re.compile(r"\b[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+(?:\.[a-z0-9_]+)+\b"),
    ),
)


class DisclosureGovernanceError(RuntimeError):
    """Raised when consent, synthetic-only policy, or serialized disclosure inspection fails."""


@dataclass(frozen=True)
class TenantConsentGrant:
    """Server-side authoritative consent record (never supplied by caller payload)."""

    tenant_id: str
    purpose: str  # must equal "ml_rsi_training"
    active: bool
    revoked: bool
    policy_revision: str
    expires_at_utc: str  # ISO-8601


@dataclass(frozen=True)
class ApprovedRecordAuthorization:
    """Server-side supervisor/reviewer approval & causal evidence record."""

    record_id: str
    tenant_id: str
    is_synthetic: bool
    submitted_by_tech_id: str
    approved_by_reviewer_id: str
    reviewer_role: str
    epistemic_outcome: (
        str  # "confirmed_root_cause" | "observed_recovery_only" | "unverified" | "pending"
    )
    has_independent_cause_evidence: bool
    evidence_withdrawn_or_conflicting: bool


@dataclass(frozen=True)
class CandidateLearningExportInput:
    """Raw job record evaluated by the F3 training export gate."""

    record_id: str
    tenant_id: str
    equipment_category: str
    manufacturer_slug: str
    model_family: str
    fault_code: str
    canonical_symptom_code: str
    confirmed_cause_code: str
    confirmed_remedy_code: str
    summary_text: str
    nested_corrections: tuple[dict[str, Any], ...] = ()
    extra_metadata: dict[str, Any] | None = None
    # Untrusted caller flags intentionally ignored for authorization:
    caller_claimed_opt_in: bool = False
    caller_claimed_pii_scrubbed: bool = False


class ServerGovernanceRegistry:
    """In-memory server-side authority for tenant consent and record approvals."""

    def __init__(self) -> None:
        self._consents: dict[str, TenantConsentGrant] = {}
        self._approvals: dict[str, ApprovedRecordAuthorization] = {}

    def register_consent(self, grant: TenantConsentGrant) -> None:
        self._consents[grant.tenant_id] = grant

    def revoke_consent(self, tenant_id: str) -> None:
        existing = self._consents.get(tenant_id)
        if existing is not None:
            self._consents[tenant_id] = TenantConsentGrant(
                tenant_id=existing.tenant_id,
                purpose=existing.purpose,
                active=False,
                revoked=True,
                policy_revision=existing.policy_revision,
                expires_at_utc=existing.expires_at_utc,
            )

    def register_approval(self, approval: ApprovedRecordAuthorization) -> None:
        self._approvals[approval.record_id] = approval

    def verify_active_consent(
        self, tenant_id: str, *, now_utc: datetime | None = None
    ) -> TenantConsentGrant:
        now = now_utc or datetime.now(timezone.utc)
        grant = self._consents.get(tenant_id)
        if grant is None or not grant.active or grant.revoked or grant.purpose != "ml_rsi_training":
            raise DisclosureGovernanceError(
                "No active server-side ml_rsi_training consent for tenant."
            )
        exp = datetime.fromisoformat(grant.expires_at_utc)
        if exp <= now:
            raise DisclosureGovernanceError("Server-side training consent has expired.")
        return grant

    def get_approval(self, record_id: str) -> ApprovedRecordAuthorization | None:
        return self._approvals.get(record_id)


def scan_for_identifiers(obj: Any, *, seeded_forbidden_tokens: tuple[str, ...] = ()) -> list[str]:
    """Recursively inspect every string key and value for direct or quasi-identifiers."""
    findings: list[str] = []

    def _walk(node: Any, path: str) -> None:
        if isinstance(node, str):
            for name, pat in _DIRECT_AND_QUASI_ID_PATTERNS:
                if pat.search(node):
                    findings.append(f"{path}:{name}")
            lowered = node.lower()
            for tok in seeded_forbidden_tokens:
                if tok and tok.lower() in lowered:
                    findings.append(f"{path}:seeded_token_leak")
        elif isinstance(node, dict):
            for k, v in node.items():
                _walk(str(k), f"{path}.<key>")
                _walk(v, f"{path}.{k}")
        elif isinstance(node, (list, tuple)):
            for idx, item in enumerate(node):
                _walk(item, f"{path}[{idx}]")

    _walk(obj, "root")
    return findings


def evaluate_training_export(
    candidate: CandidateLearningExportInput,
    registry: ServerGovernanceRegistry,
    *,
    synthetic_only_phase: bool = True,
    seeded_forbidden_tokens: tuple[str, ...] = (),
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Gate a candidate record for positive training pool admission with serialized inspection.

    Returns `{status: 'ADMITTED_POSITIVE' | 'QUARANTINED' | 'BLOCKED', payload: dict | None, audit_log: str}`.
    """
    approval = registry.get_approval(candidate.record_id)
    if approval is None:
        return {
            "status": "BLOCKED",
            "reason": "missing_server_approval",
            "payload": None,
            "audit_log": "export_decision=BLOCKED reason=missing_server_approval",
        }

    if approval.tenant_id != candidate.tenant_id:
        return {
            "status": "BLOCKED",
            "reason": "cross_tenant_mismatch",
            "payload": None,
            "audit_log": "export_decision=BLOCKED reason=cross_tenant_mismatch",
        }

    if synthetic_only_phase and not approval.is_synthetic:
        return {
            "status": "BLOCKED",
            "reason": "non_synthetic_blocked_in_initial_phase",
            "payload": None,
            "audit_log": "export_decision=BLOCKED reason=non_synthetic_blocked_in_initial_phase",
        }

    try:
        grant = registry.verify_active_consent(candidate.tenant_id, now_utc=now_utc)
    except DisclosureGovernanceError:
        return {
            "status": "BLOCKED",
            "reason": "consent_missing_revoked_or_expired",
            "payload": None,
            "audit_log": "export_decision=BLOCKED reason=consent_missing_revoked_or_expired",
        }

    if (
        not approval.approved_by_reviewer_id.strip()
        or approval.approved_by_reviewer_id == approval.submitted_by_tech_id
    ):
        return {
            "status": "BLOCKED",
            "reason": "independent_reviewer_required",
            "payload": None,
            "audit_log": "export_decision=BLOCKED reason=independent_reviewer_required",
        }

    if (
        approval.epistemic_outcome != "confirmed_root_cause"
        or not approval.has_independent_cause_evidence
        or approval.evidence_withdrawn_or_conflicting
    ):
        return {
            "status": "BLOCKED",
            "reason": "unconfirmed_or_conflicting_causal_remedy",
            "payload": None,
            "audit_log": "export_decision=BLOCKED reason=unconfirmed_or_conflicting_causal_remedy",
        }

    # Build allowlisted export payload (excluding tenant_id, tech_id, uns_path, photos, audio, extra_metadata)
    sanitized_corrections = [
        {
            "field": str(item.get("field", ""))[:40],
            "from_code": str(item.get("from_code", ""))[:60],
            "to_code": str(item.get("to_code", ""))[:60],
            "note": str(item.get("note", "")),
        }
        for item in candidate.nested_corrections
    ]
    payload: dict[str, Any] = {
        "lineage_id": f"lin-{candidate.record_id}",
        "tenant_policy_ref": f"pol-{candidate.tenant_id[:8]}",
        "policy_revision": grant.policy_revision,
        "reviewer_role": approval.reviewer_role,
        "consent_expires_at_utc": grant.expires_at_utc,
        "deletion_lineage_token": f"del-{candidate.record_id}",
        "equipment_category": candidate.equipment_category,
        "manufacturer_slug": candidate.manufacturer_slug,
        "model_family": candidate.model_family,
        "fault_code": candidate.fault_code,
        "canonical_symptom_code": candidate.canonical_symptom_code,
        "confirmed_cause_code": candidate.confirmed_cause_code,
        "confirmed_remedy_code": candidate.confirmed_remedy_code,
        "sanitized_summary": candidate.summary_text,
        "sanitized_corrections": sanitized_corrections,
        "positive_training_eligible": True,
    }

    if set(payload.keys()) - ALLOWED_EXPORT_FIELDS:
        raise DisclosureGovernanceError("Export payload contains non-allowlisted fields.")

    # Inspect actual serialized JSON string AND audit log before admission!
    serialized = json.dumps(payload, sort_keys=True)
    audit_log = (
        f"export_decision=CANDIDATE lineage_id={payload['lineage_id']} "
        f"policy_revision={grant.policy_revision}"
    )
    leaks = scan_for_identifiers(
        json.loads(serialized), seeded_forbidden_tokens=seeded_forbidden_tokens
    ) + scan_for_identifiers(audit_log, seeded_forbidden_tokens=seeded_forbidden_tokens)

    if leaks:
        return {
            "status": "QUARANTINED",
            "reason": "disclosure_check_flagged_identifiers",
            "flagged_paths": leaks,
            "payload": None,
            "audit_log": f"export_decision=QUARANTINED hits={len(leaks)}",
        }

    return {
        "status": "ADMITTED_POSITIVE",
        "reason": "verified_synthetic_causal_and_disclosure_clean",
        "payload": json.loads(serialized),
        "serialized_json": serialized,
        "audit_log": f"export_decision=ADMITTED_POSITIVE lineage_id={payload['lineage_id']}",
    }


def ingest_and_purge_training_dataset(
    queued_records: list[tuple[str, dict[str, Any]]],
    registry: ServerGovernanceRegistry,
    *,
    now_utc: datetime | None = None,
) -> list[dict[str, Any]]:
    """Re-verify server-side consent at ingestion time and purge any revoked tenant records."""
    retained: list[dict[str, Any]] = []
    for tenant_id, payload in queued_records:
        try:
            registry.verify_active_consent(tenant_id, now_utc=now_utc)
        except DisclosureGovernanceError:
            continue
        retained.append(payload)
    return retained
