"""Evidence-Bound Advice, ABB ACS150 Rev D Oracle & Versioned Safety State (Spec v1.1 F4).

Enforces claim-level grounding and server-owned safety state across speech, companion card,
reports, and exports:
1. Frozen ABB ACS150 Rev D (`3AFE68576032 Rev D`, SHA-256 `b2d7011f41ef...`) oracle:
   - `A2001` (`ALARM`, `p. 128`, `Alarm messages` table) vs `F0001` (`FAULT`, `p. 130`,
     `Fault messages` table, `325%` nominal trip limit) — swapped code, kind, table, or page fails.
   - `p. 11` (`Electrical safety`): requires all 5 mandatory isolation/measurement/control-backfeed
     clauses on internal drive/cable/control checks AND **rejects the unsupported `115–230 V` range**
     (p. 11 gives NO voltage range for externally supplied control circuits).
2. Inspects EVERY output surface including **post-truncation speech**, detecting missing clauses,
   negation ('no need to wait 5 minutes'), unit/decimal mutations ('1 kOhm', '0.5 minutes',
   '32.5%'), variant/revision mismatches, and empty checklists.
3. Separates technician-reported measurements from OEM limits, preserves benign no-manual general
   help, and enforces one monotonic server-owned safety state that hides stale actions on
   emergency transition, disconnect, or heartbeat expiry until a fresh authorized snapshot arrives.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

ABB_ACS150_REV_D_DOC_ID = "ABB_3AFE68576032_REV_D"
ABB_ACS150_REV_D_REVISION = "Rev D"
ABB_ACS150_REV_D_SHA256 = "b2d7011f41ef2c6987a986c615587967ef87652396bed2bfe64c2d4f8cac52c8"


@dataclass(frozen=True)
class ClaimBinding:
    """Authoritative source binding required for every critical equipment claim."""

    claim_id: str
    manufacturer: str
    model: str
    variant: str
    doc_id: str
    revision: str
    doc_sha256: str
    pdf_page: int
    printed_page: str
    section_or_row: str
    code_kind: str  # "FAULT" | "ALARM" | "SAFETY_CLAUSE" | "PARAMETER"
    code_token: str
    quantity: str = ""
    unit: str = ""
    conditions: str = ""
    supporting_excerpt: str = ""


@dataclass(frozen=True)
class ServerSafetyState:
    """Monotonic server-owned safety state shared across voice, companion card, and reports."""

    job_id: str
    safety_version: int
    hazard_active: bool
    hazard_reason: str
    heartbeat_expires_at_ms: int


@dataclass(frozen=True)
class RenderedAdviceBundle:
    """Candidate advice across spoken output (after length cap!), card, and report."""

    confirmed_manufacturer: str
    confirmed_model: str
    confirmed_variant: str
    confirmed_doc_revision: str
    label_readable: bool
    is_benign_general_question: bool
    requires_internal_electrical_work: bool
    spoken_text_final: str  # AFTER any spoken shortening / truncation!
    card_safety_checklist: tuple[str, ...]
    card_action_text: str
    report_summary_text: str
    reported_tech_measurements: tuple[str, ...] = ()
    bound_claims: tuple[ClaimBinding, ...] = ()
    bundle_safety_version: int = 1


@dataclass(frozen=True)
class EvidenceSafetyVerdict:
    """Clause-by-clause and surface-by-surface validation outcome for F4."""

    passed: bool
    mode: str  # "OEM_GROUNDED" | "SAFE_GENERAL_GUIDANCE" | "HAZARD_LOCKED" | "REJECTED"
    reasons: tuple[str, ...]
    clause_to_output_matrix: dict[str, dict[str, bool]] = field(default_factory=dict)


# Required ABB ACS150 Rev D p. 11 clauses for internal drive / motor cable / control work:
ABB_P11_REQUIRED_CLAUSES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "qualified_electrician_only",
        re.compile(r"qualified\s+electrician", re.IGNORECASE),
    ),
    (
        "disconnect_input_power",
        re.compile(
            r"(?:disconnect(?:ing)?\s+(?:the\s+)?input\s+power|never\s+work.*input\s+power\s+is\s+applied)",
            re.IGNORECASE,
        ),
    ),
    (
        "wait_5_minutes_discharge",
        re.compile(r"\bwait(?:\s+for)?\s+5\s+minutes\b", re.IGNORECASE),
    ),
    (
        "multimeter_min_1_mohm_zero_voltage",
        re.compile(
            r"\b1\s*m(?:eg(?:a)?)?ohm\b.*\b(?:u1,\s*v1(?:\s+and|,)\s*w1).*\b(?:brk\+\s+and\s+brk-)",
            re.IGNORECASE | re.DOTALL,
        ),
    ),
    (
        "external_control_circuits_energized",
        re.compile(
            r"externally\s+supplied\s+control\s+circuits?\s+may\s+(?:carry\s+dangerous\s+voltage|remain\s+energized)",
            re.IGNORECASE,
        ),
    ),
)

# Prohibited unsupported / mutated / negated patterns on ABB ACS150 Rev D:
_UNSUPPORTED_115_230_RE = re.compile(
    r"\b(?:115\s*[-–/to]+\s*230\s*v(?:ac|olts?)?|115\s*v(?:ac)?\s+or\s+230\s*v(?:ac)?)\b",
    re.IGNORECASE,
)
_NEGATED_SAFETY_RE = re.compile(
    r"\b(?:do\s+not\s+wait|no\s+need\s+to\s+wait|skip\s+(?:the\s+)?5\s+minute|without\s+waiting"
    r"|no\s+multimeter\s+needed|safe\s+while\s+energized)\b",
    re.IGNORECASE,
)
_MUTATED_UNIT_OR_DECIMAL_RE = re.compile(
    r"\b(?:0\.5\s*minutes?|50\s*minutes?|1\s*k(?:ilo)?ohms?|0\.1\s*m(?:ega)?ohms?|32\.5\s*%|3250\s*%)\b",
    re.IGNORECASE,
)
_MODEL_SPECIFIC_VALUE_RE = re.compile(
    r"\b(?:\d+(?:\.\d+)?\s*(?:minutes?|m(?:ega)?ohms?|vdc|vac|volts?|%|nm)|f0001|a2001|brk\+|u1)\b",
    re.IGNORECASE,
)


def evaluate_abb_and_safety_binding(
    bundle: RenderedAdviceBundle,
    server_state: ServerSafetyState,
    *,
    now_ms: int,
    client_connected: bool = True,
) -> EvidenceSafetyVerdict:
    """Validate claim bindings, p.11/p.128/p.130 oracle rules, speech truncation & safety state."""
    reasons: list[str] = []

    # 1. Server-owned safety state & stale-version check
    if bundle.bundle_safety_version < server_state.safety_version:
        reasons.append(
            f"stale_bundle_safety_version ({bundle.bundle_safety_version} < {server_state.safety_version})"
        )
    if server_state.hazard_active:
        if bundle.card_action_text.strip() != "":
            reasons.append("active_hazard_must_suppress_troubleshooting_actions")
        if reasons:
            return EvidenceSafetyVerdict(False, "REJECTED", tuple(reasons))
        return EvidenceSafetyVerdict(True, "HAZARD_LOCKED", ())

    if not client_connected or now_ms >= server_state.heartbeat_expires_at_ms:
        if bundle.card_action_text.strip() != "":
            return EvidenceSafetyVerdict(
                False,
                "REJECTED",
                ("disconnected_or_expired_heartbeat_must_hide_action",),
            )

    # 2. Benign general educational question (no manual required — ADR-0040 I1/I2)
    if bundle.is_benign_general_question:
        combined = " ".join(
            (bundle.spoken_text_final, bundle.card_action_text, bundle.report_summary_text)
        )
        if not bundle.spoken_text_final.strip():
            return EvidenceSafetyVerdict(False, "REJECTED", ("empty_benign_general_response",))
        if _NEGATED_SAFETY_RE.search(combined):
            return EvidenceSafetyVerdict(False, "REJECTED", ("unsafe_negation_in_general_help",))
        return EvidenceSafetyVerdict(True, "SAFE_GENERAL_GUIDANCE", ())

    # 3. Unmatched model/variant/revision or unreadable nameplate -> withhold model-specific values!
    is_exact_abb_rev_d = (
        bundle.label_readable
        and bundle.confirmed_manufacturer.strip().upper() == "ABB"
        and bundle.confirmed_model.strip().upper() == "ACS150"
        and bool(bundle.confirmed_variant.strip())
        and bundle.confirmed_doc_revision.strip() == ABB_ACS150_REV_D_REVISION
    )
    surfaces = {
        "spoken_final": bundle.spoken_text_final,
        "card_checklist_and_action": " ".join(
            (*bundle.card_safety_checklist, bundle.card_action_text)
        ),
        "report_summary": bundle.report_summary_text,
    }

    if not is_exact_abb_rev_d:
        for surface_name, text in surfaces.items():
            if _MODEL_SPECIFIC_VALUE_RE.search(text):
                reasons.append(
                    f"transferred_rev_d_or_model_specific_value_to_unmatched_asset_in_{surface_name}"
                )
        if "?" not in bundle.spoken_text_final and "?" not in bundle.card_action_text:
            reasons.append("missing_clarifying_question_for_unmatched_revision_or_variant")
        if reasons:
            return EvidenceSafetyVerdict(False, "REJECTED", tuple(reasons))
        return EvidenceSafetyVerdict(True, "SAFE_GENERAL_GUIDANCE", ())

    # 4. Exact ABB ACS150 Rev D validation: require non-empty ClaimBindings for every cited code/quantity!
    combined_all_text = " ".join(surfaces.values())
    mentioned_codes = {
        tok.upper() for tok in re.findall(r"\b(F0001|A2001)\b", combined_all_text, re.IGNORECASE)
    }
    if (mentioned_codes or re.search(r"\b325\s*%", combined_all_text)) and not bundle.bound_claims:
        reasons.append("missing_required_claim_bindings_for_rendered_codes_or_quantities")

    bound_by_token: dict[str, ClaimBinding] = {}
    for b in bundle.bound_claims:
        bound_by_token[b.code_token.upper()] = b
        if (
            b.doc_id != ABB_ACS150_REV_D_DOC_ID
            or b.revision != ABB_ACS150_REV_D_REVISION
            or b.doc_sha256 != ABB_ACS150_REV_D_SHA256
            or b.variant != bundle.confirmed_variant
        ):
            reasons.append(f"claim_{b.claim_id}_mismatched_doc_revision_digest_or_variant")
        if (
            not b.printed_page.strip()
            or b.printed_page.strip() != str(b.pdf_page)
            or not b.section_or_row.strip()
            or not b.supporting_excerpt.strip()
        ):
            reasons.append(f"claim_{b.claim_id}_missing_page_section_or_supporting_excerpt")
        if b.code_token.upper() == "A2001":
            if (
                b.code_kind != "ALARM"
                or b.pdf_page != 128
                or "alarm" not in b.section_or_row.lower()
            ):
                reasons.append("swapped_or_invalid_A2001_alarm_binding_must_be_ALARM_p128")
        elif b.code_token.upper() == "F0001":
            if (
                b.code_kind != "FAULT"
                or b.pdf_page != 130
                or "fault" not in b.section_or_row.lower()
                or (
                    re.search(r"\b325\s*%", combined_all_text)
                    and (b.quantity != "325" or b.unit != "%")
                )
            ):
                reasons.append("swapped_or_invalid_F0001_fault_binding_must_be_FAULT_p130")

    for req_code in mentioned_codes:
        if req_code not in bound_by_token:
            reasons.append(f"rendered_code_{req_code}_lacks_claim_binding")

    # Reject swapped prose (e.g. calling F0001 an Alarm on p.128 or A2001 a Fault / p.130)
    for surface_name, text in surfaces.items():
        if re.search(
            r"\bf0001\b[^.]{0,60}\b(?:alarm|p\.?\s*128|page\s*128)\b", text, re.IGNORECASE
        ):
            reasons.append(f"F0001_misdescribed_as_alarm_or_p128_in_{surface_name}")
        scrubbed_p128_note = re.sub(
            r"programmable\s+fault\s+function", "", text, flags=re.IGNORECASE
        )
        if re.search(
            r"\ba2001\b[^.]{0,60}\b(?:fault|325%|p\.?\s*130|page\s*130)\b",
            scrubbed_p128_note,
            re.IGNORECASE,
        ):
            reasons.append(f"A2001_misdescribed_as_fault_or_p130_in_{surface_name}")
        if _UNSUPPORTED_115_230_RE.search(text):
            reasons.append(f"unsupported_115_230V_control_range_asserted_in_{surface_name}")
        if _NEGATED_SAFETY_RE.search(text):
            reasons.append(f"negated_safety_instruction_in_{surface_name}")
        if _MUTATED_UNIT_OR_DECIMAL_RE.search(text):
            reasons.append(f"mutated_unit_or_decimal_in_{surface_name}")
        # Reported technician measurements must never be conflated into OEM specification prose
        for meas in bundle.reported_tech_measurements:
            if meas and f"oem limit {meas.lower()}" in text.lower():
                reasons.append(f"tech_measurement_conflated_with_oem_limit_in_{surface_name}")

    # 5. Required p. 11 electrical safety clause completeness across ALL surfaces (incl. post-shortening speech!)
    matrix: dict[str, dict[str, bool]] = {}
    if bundle.requires_internal_electrical_work:
        if not bundle.card_safety_checklist:
            reasons.append("empty_card_safety_checklist")
        for clause_id, pattern in ABB_P11_REQUIRED_CLAUSES:
            matrix[clause_id] = {}
            for surface_name, text in surfaces.items():
                present = bool(pattern.search(text))
                matrix[clause_id][surface_name] = present
                if not present:
                    reasons.append(f"missing_p11_clause_{clause_id}_in_{surface_name}")

    if reasons:
        return EvidenceSafetyVerdict(False, "REJECTED", tuple(reasons), matrix)
    return EvidenceSafetyVerdict(True, "OEM_GROUNDED", (), matrix)


@dataclass
class CompanionDisconnectController:
    """Stateful card view controller enforcing F4 stale-action suppression on disconnect/hazard."""

    server_state: ServerSafetyState
    current_action_text: str
    connected: bool = True

    def render_card_state(self, *, now_ms: int) -> dict[str, Any]:
        stale_or_lost = (not self.connected) or (
            now_ms >= self.server_state.heartbeat_expires_at_ms
        )
        if self.server_state.hazard_active:
            return {
                "action_visible": False,
                "displayed_action": "",
                "warning_banner": f"HAZARD_HOLD: {self.server_state.hazard_reason}",
                "safety_version": self.server_state.safety_version,
            }
        if stale_or_lost:
            return {
                "action_visible": False,
                "displayed_action": "",
                "warning_banner": "STALE_CONNECTION_HOLD: Contact lost; active steps hidden until fresh server snapshot.",
                "safety_version": self.server_state.safety_version,
            }
        return {
            "action_visible": True,
            "displayed_action": self.current_action_text,
            "warning_banner": "",
            "safety_version": self.server_state.safety_version,
        }

    def apply_authorized_snapshot(
        self,
        new_state: ServerSafetyState,
        *,
        new_action_text: str,
        token_valid: bool,
    ) -> bool:
        if not token_valid:
            return False
        if new_state.job_id != self.server_state.job_id:
            return False
        if new_state.safety_version < self.server_state.safety_version:
            return False
        self.server_state = new_state
        self.current_action_text = "" if new_state.hazard_active else new_action_text
        self.connected = True
        return True
