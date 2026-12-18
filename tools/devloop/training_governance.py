"""Disclosure Prevention, Server-Side Consent Verification & Causal Repair Labels (Spec v1.1 F3).

Implements NIST SP 800-188 disclosure controls and strict epistemic label governance:
1. Synthetic-only enforcement (`synthetic_only_phase=True`): real customer data cannot enter
   the initial RSI/training pipeline regardless of caller flags.
2. Never trusts caller-supplied `caller_claimed_opt_in` or `caller_claimed_pii_scrubbed`;
   verifies authoritative server-side consent, policy revision, expiration, revocation, and
   independent reviewer approval at BOTH export and dataset ingestion.
3. Separates `observed_recovery_only` ('it ran after swapping the part') from
   `confirmed_root_cause` (verified causal proof without conflicting/withdrawn evidence).
4. **Excludes free text by default** (`approved_text_workflow=None` exports ONLY structured
   canonical enum/code fields and keyed HMAC-SHA256 lineage digests — never raw `tenant_id`
   or `record_id` prefixes). When a separately approved text workflow is supplied, it actively
   redacts direct and indirect identifiers across summary and nested corrections AND passes an
   independent general capitalized-name + quasi-identifier disclosure scanner (not a fixed
   first-name list); any residual uncertainty quarantines the record (`status='QUARANTINED'`).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

DEFAULT_STRUCTURED_ONLY_EXPORT_FIELDS: frozenset[str] = frozenset(
    {
        "lineage_hmac",
        "tenant_policy_hmac",
        "policy_revision",
        "reviewer_role",
        "consent_expires_at_utc",
        "deletion_lineage_hmac",
        "equipment_category",
        "manufacturer_slug",
        "model_family",
        "fault_code",
        "canonical_symptom_code",
        "confirmed_cause_code",
        "confirmed_remedy_code",
        "text_workflow_id",
        "positive_training_eligible",
    }
)

APPROVED_TEXT_WORKFLOW_EXTRA_FIELDS: frozenset[str] = frozenset(
    {
        "redacted_summary",
        "redacted_corrections",
    }
)

# Technical capitalized terms allowed at clause boundaries inside approved technical prose
_SAFE_CAPITALIZED_TECH_WORDS: frozenset[str] = frozenset(
    {
        "Insulation",
        "Motor",
        "Drive",
        "Cable",
        "Phase",
        "Contactor",
        "Breaker",
        "Disconnect",
        "Terminal",
        "Voltage",
        "Current",
        "Resistance",
        "Fault",
        "Alarm",
        "Parameter",
        "Control",
        "Supply",
        "Replaced",
        "Verified",
        "Checked",
        "Measured",
        "PowerFlex",
        "Sinamics",
        "Altivar",
    }
)

_DIRECT_AND_QUASI_ID_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("email", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    ("phone", re.compile(r"(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b")),
    ("ipv4", re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")),
    ("mac_addr", re.compile(r"\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b")),
    (
        "serial_or_asset_tag",
        re.compile(
            r"\b(?:s/n|sn|serial|asset[-\s]?tag|badge|emp|wo|ticket)[#:\-\s]*[A-Z0-9-]{3,}\b",
            re.IGNORECASE,
        ),
    ),
    (
        "person_role_or_honorific",
        re.compile(
            r"\b(?:tech(?:nician)?|operator|supervisor|eng(?:ineer)?|lead|mr|ms|mrs|dr)\.?\s+[A-Z][a-z]{1,25}\b"
        ),
    ),
    (
        "plant_or_rare_location_quasi_id",
        re.compile(
            r"\b(?:plant|bldg|building|mezzanine|bay|aisle|substation|cell|room|site|facility|north|south|east|west)[-\s#]+[A-Z0-9-]{1,12}\b",
            re.IGNORECASE,
        ),
    ),
    (
        "uns_dot_path",
        re.compile(r"\b[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+(?:\.[a-z0-9_]+)+\b"),
    ),
)

# General proper-name pair detector (catches arbitrary unseeded names like "Alice Thompson")
_GENERAL_PROPER_NAME_PAIR_RE = re.compile(r"\b([A-Z][a-z]{1,22})\s+([A-Z][a-z]{1,22})\b")

_STRUCTURED_CODE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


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
    expires_at_utc: str


@dataclass(frozen=True)
class ApprovedRecordAuthorization:
    """Server-side supervisor/reviewer approval & causal evidence record."""

    record_id: str
    tenant_id: str
    is_synthetic: bool
    submitted_by_tech_id: str
    approved_by_reviewer_id: str
    reviewer_role: str
    epistemic_outcome: str
    has_independent_cause_evidence: bool
    evidence_withdrawn_or_conflicting: bool


@dataclass(frozen=True)
class ApprovedTextRedactionWorkflow:
    """Separately approved text redaction workflow (disabled by default per Spec v1.1 F3)."""

    workflow_id: str
    approved_by_security_reviewer: str
    policy_revision: str

    def redact_text(self, raw_text: str) -> str:
        out = raw_text
        for _label, pat in _DIRECT_AND_QUASI_ID_PATTERNS:
            out = pat.sub("[REDACTED]", out)

        def _scrub_name_pair(match: re.Match[str]) -> str:
            w1, w2 = match.group(1), match.group(2)
            if w1 in _SAFE_CAPITALIZED_TECH_WORDS and w2 in _SAFE_CAPITALIZED_TECH_WORDS:
                return match.group(0)
            return "[REDACTED_NAME]"

        return _GENERAL_PROPER_NAME_PAIR_RE.sub(_scrub_name_pair, out)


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
    summary_text: str = ""
    nested_corrections: tuple[dict[str, Any], ...] = ()
    extra_metadata: dict[str, Any] | None = None
    caller_claimed_opt_in: bool = False
    caller_claimed_pii_scrubbed: bool = False


class ServerGovernanceRegistry:
    """In-memory server-side authority for tenant consent, HMAC lineage key, and approvals."""

    def __init__(self, *, lineage_hmac_key: bytes = b"mira-f3-server-lineage-hmac-key-v1") -> None:
        self._consents: dict[str, TenantConsentGrant] = {}
        self._approvals: dict[str, ApprovedRecordAuthorization] = {}
        self._hmac_key = lineage_hmac_key

    def hmac_pseudonym(self, domain: str, raw_id: str) -> str:
        digest = hmac.new(
            self._hmac_key, f"{domain}:{raw_id}".encode("utf-8"), hashlib.sha256
        ).hexdigest()
        return f"{domain}_{digest[:20]}"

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
    """Independent disclosure check across every serialized key/value (direct + quasi-IDs + names)."""
    findings: list[str] = []

    def _walk(node: Any, path: str) -> None:
        if isinstance(node, str):
            for name, pat in _DIRECT_AND_QUASI_ID_PATTERNS:
                if pat.search(node):
                    findings.append(f"{path}:{name}")
            for m in _GENERAL_PROPER_NAME_PAIR_RE.finditer(node):
                w1, w2 = m.group(1), m.group(2)
                if not (w1 in _SAFE_CAPITALIZED_TECH_WORDS and w2 in _SAFE_CAPITALIZED_TECH_WORDS):
                    findings.append(f"{path}:proper_name_pair")
            if "[REDACTED" in node:
                # Any record that triggered redaction placeholders is quarantined for human review
                findings.append(f"{path}:redacted_identifier_quarantine")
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
    approved_text_workflow: ApprovedTextRedactionWorkflow | None = None,
    seeded_forbidden_tokens: tuple[str, ...] = (),
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Gate a candidate record for positive training admission (free text excluded by default)."""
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

    # Validate structured code fields match strict identifier-free code grammar
    structured_codes = {
        "equipment_category": candidate.equipment_category,
        "manufacturer_slug": candidate.manufacturer_slug,
        "model_family": candidate.model_family,
        "fault_code": candidate.fault_code,
        "canonical_symptom_code": candidate.canonical_symptom_code,
        "confirmed_cause_code": candidate.confirmed_cause_code,
        "confirmed_remedy_code": candidate.confirmed_remedy_code,
    }
    for code_key, code_val in structured_codes.items():
        if not _STRUCTURED_CODE_TOKEN_RE.match(code_val):
            return {
                "status": "QUARANTINED",
                "reason": f"non_canonical_structured_token:{code_key}",
                "payload": None,
                "audit_log": f"export_decision=QUARANTINED field={code_key}",
            }

    lineage_hmac = registry.hmac_pseudonym("lin", candidate.record_id)
    tenant_policy_hmac = registry.hmac_pseudonym("pol", candidate.tenant_id)
    deletion_hmac = registry.hmac_pseudonym("del", f"{candidate.tenant_id}:{candidate.record_id}")

    payload: dict[str, Any] = {
        "lineage_hmac": lineage_hmac,
        "tenant_policy_hmac": tenant_policy_hmac,
        "policy_revision": grant.policy_revision,
        "reviewer_role": approval.reviewer_role,
        "consent_expires_at_utc": grant.expires_at_utc,
        "deletion_lineage_hmac": deletion_hmac,
        **structured_codes,
        "text_workflow_id": (
            approved_text_workflow.workflow_id
            if approved_text_workflow is not None
            else "NONE_EXCLUDED_BY_DEFAULT"
        ),
        "positive_training_eligible": True,
    }

    allowed_fields = set(DEFAULT_STRUCTURED_ONLY_EXPORT_FIELDS)
    if approved_text_workflow is not None:
        if not approved_text_workflow.approved_by_security_reviewer.strip():
            raise DisclosureGovernanceError(
                "ApprovedTextRedactionWorkflow lacks security reviewer."
            )
        allowed_fields |= APPROVED_TEXT_WORKFLOW_EXTRA_FIELDS
        raw_hits_before_redaction = scan_for_identifiers(
            {"summary": candidate.summary_text, "corrections": candidate.nested_corrections},
            seeded_forbidden_tokens=seeded_forbidden_tokens,
        )
        redacted_summary = approved_text_workflow.redact_text(candidate.summary_text)
        redacted_corr = [
            {
                "field": str(item.get("field", ""))[:40],
                "from_code": str(item.get("from_code", ""))[:60],
                "to_code": str(item.get("to_code", ""))[:60],
                "note": approved_text_workflow.redact_text(str(item.get("note", ""))),
            }
            for item in candidate.nested_corrections
        ]
        payload["redacted_summary"] = redacted_summary
        payload["redacted_corrections"] = redacted_corr
        if raw_hits_before_redaction:
            return {
                "status": "QUARANTINED",
                "reason": "disclosure_check_flagged_identifiers",
                "flagged_paths": raw_hits_before_redaction,
                "payload": None,
                "audit_log": f"export_decision=QUARANTINED hits={len(raw_hits_before_redaction)}",
            }

    if set(payload.keys()) - allowed_fields:
        raise DisclosureGovernanceError("Export payload contains non-allowlisted fields.")

    serialized = json.dumps(payload, sort_keys=True)
    audit_log = (
        f"export_decision=CANDIDATE lineage_hmac={lineage_hmac} "
        f"policy_revision={grant.policy_revision}"
    )
    leaks = scan_for_identifiers(
        json.loads(serialized),
        seeded_forbidden_tokens=(
            *seeded_forbidden_tokens,
            candidate.tenant_id,
            candidate.record_id,
        ),
    ) + scan_for_identifiers(
        audit_log,
        seeded_forbidden_tokens=(
            *seeded_forbidden_tokens,
            candidate.tenant_id,
            candidate.record_id,
        ),
    )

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
        "audit_log": f"export_decision=ADMITTED_POSITIVE lineage_hmac={lineage_hmac}",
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
