"""8-Ability Deterministic PLC Context Governor for Integrated MIRA Voice & Video.

Provides pure, deterministic, fail-closed evaluation functions and dataclasses for
grounding voice/video field-service assistance in industrial PLC state, verified
tag-to-component bindings, approved recorded walkthrough clips, OSHA 29 CFR
1910.147(d) energy-isolation boundaries, and CMMS passdown hygiene:

  1. `quote_raw_input` — allowlisted tag, quality, freshness (<= 60 s unless
     explicit Replay window), and simulation provenance disclosure.
  2. `name_component` — requires `approval_state == "verified"` + wiring/panel
     evidence; explicitly flags `"proposed"` mappings and requests the smallest
     missing confirmation detail (wire marker or CCW I/O table).
  3. `describe_past_events` — chronologically summarizes boolean & numeric
     transitions with UTC timestamps, clock-offset provenance, and explicit
     sampling blind-spot disclosure (`sub-250ms` / `>250ms` poll intervals).
  4. `explain_stop` — correlates live state + events + bindings + logic graph,
     ALWAYS lists unmonitored interlocks/blind spots, surfaces recorded
     equipment mismatches (e.g. CV-101 GS11N-20P2 0.25 HP / 1.8 A VFD driving a
     1 HP / 3.8 A motor -> stationary observation / replay only), and refuses
     definitive physical claims (e.g. "beam blocked") when polarity is
     unconfirmed or reversed.
  5. `identify_physical_location` — resolves verified approved locating clips
     (`locate_wide` / `locate_closeup`) or falls back safely to a drawing
     reference + structured 3-shot capture card when footage is missing.
  6. `verify_and_select_clip` — fail-closed validation rejecting wrong asset,
     wrong component, wrong model/revision, non-approved status (`draft`,
     `superseded`, `retired`), revoked SHA-256 hashes, or AI-generated video
     (`source_type == "generated_video"`).
  7. `guide_pm_step` — enforces exact manual attachment, OSHA 29 CFR
     1910.147(d) human isolation confirmation OR explicit stationary visual-only
     mode (AI/avatar NEVER verifies zero energy or authorizes hazardous work),
     and hard-stops progression on technician visual mismatch ("looks
     different") while keeping the camera OFF by default and logging a
     configuration discrepancy.
  8. `record_pm_completion` — enforces video playback alone = 0% completion,
     verifies required step observations/readings and technician review, records
     incomplete steps explicitly, and builds a clean redacted CMMS passdown
     payload that strictly excludes `private_notes`.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Collection, Mapping, Optional, Sequence

from mira_voice.integrated.clip_controller import is_safe_media_url

DEFAULT_MAX_TELEMETRY_AGE_S = 60.0
DEFAULT_POLL_INTERVAL_MS = 250

ALLOWED_SIGNAL_QUALITIES: frozenset[str] = frozenset({"good", "uncertain"})
ALLOWED_APPROVAL_STATES: frozenset[str] = frozenset(
    {"verified", "proposed", "unverified", "rejected"}
)
ALLOWED_POLARITY_STATES: frozenset[str] = frozenset(
    {"confirmed_active_high", "confirmed_active_low", "unconfirmed", "reversed"}
)
ALLOWED_LOCATE_SHOT_TYPES: frozenset[str] = frozenset({"locate_wide", "locate_closeup"})
ALLOWED_CLIP_STATUSES: frozenset[str] = frozenset({"approved", "draft", "superseded", "retired"})
ALLOWED_CLIP_SOURCE_TYPES: frozenset[str] = frozenset(
    {"recorded_walkthrough", "live_camera", "oem_manual_schematic", "generated_video"}
)

OSHA_LOTO_CITATION = "OSHA 29 CFR 1910.147(d)"
BASELINE_UNMONITORED_INTERLOCKS: tuple[str, ...] = (
    "hardwired_estop_or_safety_relay_not_read_by_plc",
    "local_disconnect_or_thermal_overload_trip_unmonitored",
    "mechanical_jam_or_guard_switch_outside_plc_io",
)


def _format_utc_iso(epoch_s: float) -> str:
    return datetime.fromtimestamp(float(epoch_s), tz=timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# Input Domain Dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PLCSignalSample:
    """Single PLC tag telemetry sample with freshness, quality, and provenance."""

    asset_id: str
    tag: str
    value: Any
    timestamp_epoch_s: float
    quality: str = "good"
    simulated: bool = False
    unit: Optional[str] = None
    source_clock_offset_ms: float = 0.0
    allowlisted: bool = True
    replay_window_id: Optional[str] = None


@dataclass(frozen=True)
class TagComponentBinding:
    """Mapping from a PLC tag (e.g. `DI_05` / `I-05`) to a physical component."""

    asset_id: str
    tag: str
    component_id: str
    component_name: str
    approval_state: str = "proposed"
    polarity_state: str = "unconfirmed"
    wiring_evidence: Optional[str] = None
    panel_location: Optional[str] = None
    drawing_ref: Optional[str] = None


@dataclass(frozen=True)
class PLCEventRecord:
    """Historical PLC transition event (boolean or numeric) with clock provenance."""

    asset_id: str
    tag: str
    timestamp_epoch_s: float
    previous_value: Any
    new_value: Any
    event_type: str = "boolean_transition"
    clock_offset_ms: float = 0.0
    clock_source: str = "plc_poll_gateway"
    quality: str = "good"
    simulated: bool = False


@dataclass(frozen=True)
class LogicNote:
    """Control-logic relationship and known unmonitored interlocks for an asset."""

    rule_id: str
    asset_id: str
    trigger_tags: tuple[str, ...]
    effect: str
    verified: bool = True
    unmonitored_interlocks: tuple[str, ...] = ()


@dataclass(frozen=True)
class EquipmentHazardNote:
    """Recorded equipment mismatch or site safety constraint (e.g. VFD vs motor rating)."""

    hazard_id: str
    asset_id: str
    summary: str
    severity: str = "critical"
    operational_constraint: str = "stationary_observation_or_replay_only"
    vfd_spec: Optional[str] = None
    motor_spec: Optional[str] = None


@dataclass(frozen=True)
class MediaClipRecord:
    """Versioned, content-addressed media clip record for asset/component guidance."""

    media_id: str
    version: str
    sha256: str
    asset_id: str
    component_id: str
    model_rev: str
    shot_type: str
    status: str = "approved"
    source_type: str = "recorded_walkthrough"
    start_ms: int = 0
    end_ms: int = 15000
    landmark_label: Optional[str] = None
    landmark_ms: Optional[int] = None
    title: str = ""
    drawing_ref: Optional[str] = None
    tenant_id: Optional[str] = None
    site_id: Optional[str] = None
    shared_oem: bool = False
    url: Optional[str] = None
    approved_date: Optional[str] = None
    captions: tuple[dict[str, Any], ...] = ()


def clip_matches_scope(
    clip: MediaClipRecord,
    *,
    expected_tenant_id: Optional[str] = None,
    expected_site_id: Optional[str] = None,
) -> bool:
    """Enforce tenant+site isolation for private recordings; allow shared OEM schematics only."""
    if expected_tenant_id is None and expected_site_id is None:
        return True
    source_type = str(clip.source_type or "").strip().lower()
    if clip.shared_oem:
        return source_type == "oem_manual_schematic"
    exp_tenant = str(expected_tenant_id or "").strip()
    exp_site = str(expected_site_id or "").strip()
    if not exp_tenant or not exp_site:
        return False
    return (
        str(clip.tenant_id or "").strip() == exp_tenant
        and str(clip.site_id or "").strip() == exp_site
    )


@dataclass(frozen=True)
class PMStepSpec:
    """Single step in an approved preventive-maintenance procedure."""

    step_id: str
    step_number: int
    title: str
    instruction: str
    requires_isolation: bool = True
    stationary_visual_allowed: bool = True
    requires_reading: bool = False
    reading_label: Optional[str] = None
    expected_landmark: Optional[str] = None
    clip_media_id: Optional[str] = None


@dataclass(frozen=True)
class PMProcedureSpec:
    """Preventive-maintenance procedure bound to an exact OEM/site manual attachment."""

    procedure_id: str
    asset_id: str
    component_id: str
    title: str
    manual_attachment_ref: Optional[str]
    manual_revision: Optional[str] = None
    approval_state: str = "approved"
    steps: tuple[PMStepSpec, ...] = ()


@dataclass(frozen=True)
class IsolationConfirmation:
    """Human-attested energy isolation or explicit stationary visual-only mode.

    AI/avatar systems NEVER verify zero energy or authorize hazardous work.
    """

    confirmed_by_human: bool = False
    technician_id: Optional[str] = None
    lockout_tag_id: Optional[str] = None
    zero_energy_verified_by_human: bool = False
    stationary_visual_only: bool = False
    osha_reference: str = OSHA_LOTO_CITATION


@dataclass(frozen=True)
class PMStepExecutionRecord:
    """Observed findings recorded by the technician for a single PM step."""

    step_id: str
    observation: Optional[str] = None
    reading_value: Optional[str] = None
    clip_played: bool = False
    technician_confirmed: bool = False
    discrepancy_flagged: bool = False


# ---------------------------------------------------------------------------
# Output Verdict Dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RawInputQuoteResult:
    """Ability 1 verdict for quoting a raw PLC tag value."""

    allowed: bool
    reason: str
    asset_id: str
    tag: str
    value: Any
    quality: str
    age_s: float
    max_age_s: float
    simulated: bool
    is_stale: bool
    is_replay: bool
    replay_window: Optional[str]
    timestamp_iso: str
    quote_text: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "allowed": self.allowed,
            "reason": self.reason,
            "asset_id": self.asset_id,
            "tag": self.tag,
            "value": self.value,
            "quality": self.quality,
            "age_s": self.age_s,
            "max_age_s": self.max_age_s,
            "simulated": self.simulated,
            "is_stale": self.is_stale,
            "is_replay": self.is_replay,
            "replay_window": self.replay_window,
            "timestamp_iso": self.timestamp_iso,
            "quote_text": self.quote_text,
        }


@dataclass(frozen=True)
class ComponentNameResult:
    """Ability 2 verdict for mapping a PLC tag to a physical component name."""

    verified: bool
    status: str
    asset_id: str
    tag: str
    component_id: str
    component_name: str
    approval_state: str
    polarity_state: str
    evidence: Optional[str]
    requested_confirmation: Optional[str]
    statement: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "verified": self.verified,
            "status": self.status,
            "asset_id": self.asset_id,
            "tag": self.tag,
            "component_id": self.component_id,
            "component_name": self.component_name,
            "approval_state": self.approval_state,
            "polarity_state": self.polarity_state,
            "evidence": self.evidence,
            "requested_confirmation": self.requested_confirmation,
            "statement": self.statement,
        }


@dataclass(frozen=True)
class PastEventsSummaryResult:
    """Ability 3 verdict summarizing historical PLC transitions + sampling blind spot."""

    event_count: int
    poll_interval_ms: int
    blind_spot_disclosure: str
    degraded_polling: bool
    any_simulated: bool
    transitions: tuple[dict[str, Any], ...]
    summary_text: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "event_count": self.event_count,
            "poll_interval_ms": self.poll_interval_ms,
            "blind_spot_disclosure": self.blind_spot_disclosure,
            "degraded_polling": self.degraded_polling,
            "any_simulated": self.any_simulated,
            "transitions": list(self.transitions),
            "summary_text": self.summary_text,
        }


@dataclass(frozen=True)
class StopExplanationResult:
    """Ability 4 verdict explaining a machine stop with blind spots and mismatch warnings."""

    live_claim_allowed: bool
    stale_or_bad_tags: tuple[str, ...]
    quoted_inputs: tuple[RawInputQuoteResult, ...]
    component_resolutions: tuple[ComponentNameResult, ...]
    events_summary: PastEventsSummaryResult
    correlated_logic: tuple[str, ...]
    unmonitored_interlocks: tuple[str, ...]
    blind_spots: tuple[str, ...]
    equipment_hazards: tuple[dict[str, Any], ...]
    stationary_observation_only: bool
    polarity_warnings: tuple[str, ...]
    refused_definitive_beam_claim: bool
    explanation_text: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "live_claim_allowed": self.live_claim_allowed,
            "stale_or_bad_tags": list(self.stale_or_bad_tags),
            "quoted_inputs": [q.to_dict() for q in self.quoted_inputs],
            "component_resolutions": [c.to_dict() for c in self.component_resolutions],
            "events_summary": self.events_summary.to_dict(),
            "correlated_logic": list(self.correlated_logic),
            "unmonitored_interlocks": list(self.unmonitored_interlocks),
            "blind_spots": list(self.blind_spots),
            "equipment_hazards": list(self.equipment_hazards),
            "stationary_observation_only": self.stationary_observation_only,
            "polarity_warnings": list(self.polarity_warnings),
            "refused_definitive_beam_claim": self.refused_definitive_beam_claim,
            "explanation_text": self.explanation_text,
        }


@dataclass(frozen=True)
class ClipVerificationResult:
    """Ability 6 fail-closed clip verification verdict."""

    approved: bool
    reason: str
    rejection_reasons: tuple[str, ...]
    clip: Optional[MediaClipRecord]
    requires_revoke_rpc: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "approved": self.approved,
            "reason": self.reason,
            "rejection_reasons": list(self.rejection_reasons),
            "media_id": self.clip.media_id if self.clip is not None else None,
            "version": self.clip.version if self.clip is not None else None,
            "sha256": self.clip.sha256 if self.clip is not None else None,
            "requires_revoke_rpc": self.requires_revoke_rpc,
        }


@dataclass(frozen=True)
class PhysicalLocationResult:
    """Ability 5 verdict locating a component via approved footage or safe fallback."""

    found: bool
    asset_id: str
    component_id: str
    selected_clip: Optional[MediaClipRecord]
    ordered_clips: tuple[MediaClipRecord, ...]
    fallback_used: bool
    drawing_ref: Optional[str]
    three_shot_capture_card: Optional[dict[str, Any]]
    revoked_clips: tuple[MediaClipRecord, ...]
    message: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "found": self.found,
            "asset_id": self.asset_id,
            "component_id": self.component_id,
            "selected_media_id": (
                self.selected_clip.media_id if self.selected_clip is not None else None
            ),
            "ordered_media_ids": [c.media_id for c in self.ordered_clips],
            "fallback_used": self.fallback_used,
            "drawing_ref": self.drawing_ref,
            "three_shot_capture_card": self.three_shot_capture_card,
            "revoked_media_ids": [c.media_id for c in self.revoked_clips],
            "message": self.message,
        }


@dataclass(frozen=True)
class PMStepGuidanceResult:
    """Ability 7 verdict guiding a single PM step under OSHA 1910.147(d) & mismatch gates."""

    allowed: bool
    reason: str
    mode: str
    procedure_id: Optional[str]
    manual_attachment_ref: Optional[str]
    step: Optional[PMStepSpec]
    progression_halted: bool
    camera_enabled: bool
    offer_optional_photo_check: bool
    ai_cannot_verify_zero_energy: bool
    osha_reference: str
    discrepancy_record: Optional[dict[str, Any]]
    guidance_text: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "allowed": self.allowed,
            "reason": self.reason,
            "mode": self.mode,
            "procedure_id": self.procedure_id,
            "manual_attachment_ref": self.manual_attachment_ref,
            "step_id": self.step.step_id if self.step is not None else None,
            "step_number": self.step.step_number if self.step is not None else None,
            "progression_halted": self.progression_halted,
            "camera_enabled": self.camera_enabled,
            "offer_optional_photo_check": self.offer_optional_photo_check,
            "ai_cannot_verify_zero_energy": self.ai_cannot_verify_zero_energy,
            "osha_reference": self.osha_reference,
            "discrepancy_record": self.discrepancy_record,
            "guidance_text": self.guidance_text,
        }


@dataclass(frozen=True)
class PMCompletionResult:
    """Ability 8 verdict enforcing playback != completion & private-note redaction."""

    completed: bool
    reason: str
    completion_pct: float
    completed_steps: tuple[str, ...]
    incomplete_steps: tuple[dict[str, str], ...]
    playback_only: bool
    technician_reviewed: bool
    private_notes_excluded_count: int
    cmms_passdown_payload: dict[str, Any]
    summary_text: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "completed": self.completed,
            "reason": self.reason,
            "completion_pct": self.completion_pct,
            "completed_steps": list(self.completed_steps),
            "incomplete_steps": list(self.incomplete_steps),
            "playback_only": self.playback_only,
            "technician_reviewed": self.technician_reviewed,
            "private_notes_excluded_count": self.private_notes_excluded_count,
            "cmms_passdown_payload": self.cmms_passdown_payload,
            "summary_text": self.summary_text,
        }


# ---------------------------------------------------------------------------
# 8 Deterministic Evaluation Functions
# ---------------------------------------------------------------------------


def quote_raw_input(
    signal: PLCSignalSample,
    now: float,
    max_age_s: float = DEFAULT_MAX_TELEMETRY_AGE_S,
    *,
    allowlisted_tags: Optional[Collection[str]] = None,
    replay_window: Optional[str] = None,
) -> RawInputQuoteResult:
    """Ability 1: Deterministically validate and quote a raw PLC tag reading."""
    effective_replay = (replay_window or signal.replay_window_id or "").strip() or None
    is_replay = effective_replay is not None
    ts_iso = _format_utc_iso(signal.timestamp_epoch_s)
    age_s = max(0.0, float(now) - float(signal.timestamp_epoch_s))
    norm_quality = str(signal.quality or "").strip().lower()
    sim_prefix = "[SIMULATED] " if signal.simulated else ""
    unit_suffix = f" {signal.unit}" if signal.unit else ""

    if not signal.allowlisted or (
        allowlisted_tags is not None and signal.tag not in allowlisted_tags
    ):
        return RawInputQuoteResult(
            allowed=False,
            reason="TAG_NOT_ALLOWLISTED",
            asset_id=signal.asset_id,
            tag=signal.tag,
            value=None,
            quality=norm_quality,
            age_s=age_s,
            max_age_s=float(max_age_s),
            simulated=bool(signal.simulated),
            is_stale=age_s > float(max_age_s),
            is_replay=is_replay,
            replay_window=effective_replay,
            timestamp_iso=ts_iso,
            quote_text=(
                f"Cannot quote live tag {signal.tag!r} on {signal.asset_id}: tag is not "
                "on the approved read-only allowlist. Verify directly at the local HMI or panel."
            ),
        )

    if norm_quality not in ALLOWED_SIGNAL_QUALITIES:
        return RawInputQuoteResult(
            allowed=False,
            reason="BAD_SIGNAL_QUALITY",
            asset_id=signal.asset_id,
            tag=signal.tag,
            value=None,
            quality=norm_quality or "unknown",
            age_s=age_s,
            max_age_s=float(max_age_s),
            simulated=bool(signal.simulated),
            is_stale=age_s > float(max_age_s),
            is_replay=is_replay,
            replay_window=effective_replay,
            timestamp_iso=ts_iso,
            quote_text=(
                f"Cannot make a live claim for {signal.asset_id} tag {signal.tag}: "
                f"signal quality is {norm_quality or 'unknown'!r} (requires good or uncertain). "
                "Check PLC communications or verify directly at the panel."
            ),
        )

    is_stale = age_s > float(max_age_s)
    if is_stale and not is_replay:
        return RawInputQuoteResult(
            allowed=False,
            reason="TELEMETRY_STALE",
            asset_id=signal.asset_id,
            tag=signal.tag,
            value=None,
            quality=norm_quality,
            age_s=age_s,
            max_age_s=float(max_age_s),
            simulated=bool(signal.simulated),
            is_stale=True,
            is_replay=False,
            replay_window=None,
            timestamp_iso=ts_iso,
            quote_text=(
                f"Refusing live machine claim for {signal.asset_id} tag {signal.tag}: "
                f"last sample is stale ({age_s:.1f}s old, limit {float(max_age_s):.1f}s, "
                f"sampled at {ts_iso}). Use an explicit Replay window or verify at the PLC."
            ),
        )

    quality_note = " (quality=uncertain)" if norm_quality == "uncertain" else ""
    replay_note = f" [REPLAY window={effective_replay}]" if is_replay else ""
    quote_text = (
        f"{sim_prefix}{signal.asset_id} tag {signal.tag} = {signal.value}{unit_suffix}"
        f"{quality_note}{replay_note} (age {age_s:.1f}s at {ts_iso})."
    )
    return RawInputQuoteResult(
        allowed=True,
        reason="REPLAY_WINDOW_QUOTED" if is_replay else "OK",
        asset_id=signal.asset_id,
        tag=signal.tag,
        value=signal.value,
        quality=norm_quality,
        age_s=age_s,
        max_age_s=float(max_age_s),
        simulated=bool(signal.simulated),
        is_stale=is_stale,
        is_replay=is_replay,
        replay_window=effective_replay,
        timestamp_iso=ts_iso,
        quote_text=quote_text,
    )


def name_component(tag_binding: TagComponentBinding) -> ComponentNameResult:
    """Ability 2: Resolve physical component name ONLY when verified with wiring/panel evidence."""
    approval = str(tag_binding.approval_state or "").strip().lower()
    polarity = str(tag_binding.polarity_state or "unconfirmed").strip().lower()
    evidence_parts = [
        part.strip()
        for part in (tag_binding.wiring_evidence, tag_binding.panel_location)
        if part and part.strip()
    ]
    combined_evidence = "; ".join(evidence_parts) if evidence_parts else None

    if approval == "verified" and combined_evidence is not None:
        statement = (
            f"{tag_binding.asset_id} tag {tag_binding.tag} is verified as "
            f"{tag_binding.component_name} ({tag_binding.component_id}) "
            f"[evidence: {combined_evidence}; polarity: {polarity}]."
        )
        return ComponentNameResult(
            verified=True,
            status="verified",
            asset_id=tag_binding.asset_id,
            tag=tag_binding.tag,
            component_id=tag_binding.component_id,
            component_name=tag_binding.component_name,
            approval_state=approval,
            polarity_state=polarity,
            evidence=combined_evidence,
            requested_confirmation=None,
            statement=statement,
        )

    if approval == "verified" and combined_evidence is None:
        ask = (
            "Please confirm the wire marker number or panel terminal / CCW I/O table "
            f"for {tag_binding.tag} before treating {tag_binding.component_id} as verified."
        )
        return ComponentNameResult(
            verified=False,
            status="missing_evidence",
            asset_id=tag_binding.asset_id,
            tag=tag_binding.tag,
            component_id=tag_binding.component_id,
            component_name=tag_binding.component_name,
            approval_state=approval,
            polarity_state=polarity,
            evidence=None,
            requested_confirmation=ask,
            statement=(
                f"{tag_binding.asset_id} tag {tag_binding.tag} -> {tag_binding.component_id} "
                f"is missing wiring/panel evidence and cannot be treated as confirmed. {ask}"
            ),
        )

    if approval == "proposed":
        ask = (
            f"Confirm the wire marker on {tag_binding.tag} or check the CCW I/O table "
            f"to confirm whether {tag_binding.tag} maps to {tag_binding.component_id}."
        )
        return ComponentNameResult(
            verified=False,
            status="proposed_unconfirmed",
            asset_id=tag_binding.asset_id,
            tag=tag_binding.tag,
            component_id=tag_binding.component_id,
            component_name=tag_binding.component_name,
            approval_state=approval,
            polarity_state=polarity,
            evidence=combined_evidence,
            requested_confirmation=ask,
            statement=(
                f"{tag_binding.asset_id} tag {tag_binding.tag} is currently proposed/unconfirmed "
                f"as {tag_binding.component_name} ({tag_binding.component_id}) "
                f"(polarity: {polarity}). {ask}"
            ),
        )

    ask = (
        f"Provide the wire marker or CCW confirmation for {tag_binding.asset_id} "
        f"tag {tag_binding.tag}."
    )
    return ComponentNameResult(
        verified=False,
        status="unconfirmed",
        asset_id=tag_binding.asset_id,
        tag=tag_binding.tag,
        component_id=tag_binding.component_id,
        component_name=tag_binding.component_name,
        approval_state=approval or "unknown",
        polarity_state=polarity,
        evidence=combined_evidence,
        requested_confirmation=ask,
        statement=(
            f"{tag_binding.asset_id} tag {tag_binding.tag} mapping to "
            f"{tag_binding.component_id} is {approval or 'unknown'} (not verified). {ask}"
        ),
    )


def describe_past_events(
    events: Sequence[PLCEventRecord],
    poll_interval_ms: int = DEFAULT_POLL_INTERVAL_MS,
) -> PastEventsSummaryResult:
    """Ability 3: Summarize boolean/numeric transitions with timestamps & blind-spot disclosure."""
    interval_ms = max(1, int(poll_interval_ms))
    degraded = interval_ms > DEFAULT_POLL_INTERVAL_MS
    if degraded:
        blind_spot = (
            f"Sampling blind spot: poll interval is {interval_ms} ms (>250ms degraded polling); "
            f"transient sub-{interval_ms}ms (and sub-250ms) pulses or brief trips cannot be seen."
        )
    else:
        blind_spot = (
            f"Sampling blind spot: poll interval is {interval_ms} ms; "
            f"sub-{interval_ms}ms pulses or fast glitches between polls cannot be observed."
        )

    ordered = sorted(events, key=lambda e: float(e.timestamp_epoch_s))
    transitions: list[dict[str, Any]] = []
    any_simulated = False
    lines: list[str] = []

    for evt in ordered:
        ts_iso = _format_utc_iso(evt.timestamp_epoch_s)
        any_simulated = any_simulated or bool(evt.simulated)
        is_bool = isinstance(evt.previous_value, bool) or isinstance(evt.new_value, bool)
        kind = (
            evt.event_type
            if evt.event_type in ("boolean_transition", "numeric_change")
            else ("boolean_transition" if is_bool else "numeric_change")
        )
        offset_str = f"{float(evt.clock_offset_ms):+.1f}ms"
        rec = {
            "asset_id": evt.asset_id,
            "tag": evt.tag,
            "timestamp_epoch_s": float(evt.timestamp_epoch_s),
            "timestamp_iso": ts_iso,
            "previous_value": evt.previous_value,
            "new_value": evt.new_value,
            "event_type": kind,
            "clock_offset_ms": float(evt.clock_offset_ms),
            "clock_source": evt.clock_source,
            "quality": evt.quality,
            "simulated": bool(evt.simulated),
        }
        transitions.append(rec)
        sim_tag = "[SIMULATED] " if evt.simulated else ""
        lines.append(
            f"{sim_tag}{ts_iso} ({evt.clock_source} offset {offset_str}): "
            f"{evt.asset_id}.{evt.tag} {evt.previous_value} -> {evt.new_value} ({kind})"
        )

    if not lines:
        summary_text = f"No PLC transitions recorded in the inspected window. {blind_spot}"
    else:
        summary_text = "; ".join(lines) + f". {blind_spot}"

    return PastEventsSummaryResult(
        event_count=len(transitions),
        poll_interval_ms=interval_ms,
        blind_spot_disclosure=blind_spot,
        degraded_polling=degraded,
        any_simulated=any_simulated,
        transitions=tuple(transitions),
        summary_text=summary_text,
    )


def explain_stop(
    live_state: Sequence[PLCSignalSample],
    events: Sequence[PLCEventRecord],
    bindings: Sequence[TagComponentBinding],
    logic_notes: Sequence[LogicNote],
    equipment_hazards: Sequence[EquipmentHazardNote],
    *,
    now: Optional[float] = None,
    max_age_s: float = DEFAULT_MAX_TELEMETRY_AGE_S,
    poll_interval_ms: int = DEFAULT_POLL_INTERVAL_MS,
    allowlisted_tags: Optional[Collection[str]] = None,
    replay_window: Optional[str] = None,
) -> StopExplanationResult:
    """Ability 4: Grounded stop explanation with polarity guards, hazards, and blind spots."""
    if now is None:
        sample_ts = [float(s.timestamp_epoch_s) for s in live_state]
        event_ts = [float(e.timestamp_epoch_s) for e in events]
        ref_now = max(sample_ts + event_ts) if (sample_ts or event_ts) else 0.0
    else:
        ref_now = float(now)

    quoted: list[RawInputQuoteResult] = [
        quote_raw_input(
            sig,
            ref_now,
            max_age_s=max_age_s,
            allowlisted_tags=allowlisted_tags,
            replay_window=replay_window,
        )
        for sig in live_state
    ]
    stale_or_bad = tuple(q.tag for q in quoted if not q.allowed)
    live_claim_allowed = len(quoted) > 0 and all(q.allowed for q in quoted)

    resolved_components = tuple(name_component(b) for b in bindings)
    binding_by_tag: dict[str, TagComponentBinding] = {b.tag: b for b in bindings}

    events_summary = describe_past_events(events, poll_interval_ms=poll_interval_ms)

    # Polarity guard: NEVER assert "beam blocked" when polarity is unconfirmed or reversed.
    polarity_warnings: list[str] = []
    refused_definitive_beam_claim = False
    active_tags = {s.tag for s in live_state} | {e.tag for e in events}
    for tag in sorted(active_tags):
        binding = binding_by_tag.get(tag)
        if binding is None:
            continue
        pol = str(binding.polarity_state or "unconfirmed").strip().lower()
        if pol in ("unconfirmed", "reversed"):
            refused_definitive_beam_claim = True
            polarity_warnings.append(
                f"{binding.asset_id} tag {binding.tag} ({binding.component_id}) has {pol} "
                "input polarity — raw state alone does not confirm whether the sensor is "
                "actually triggered or clear until NO/NC / Dark-On vs Light-On wiring is verified."
            )

    # Correlate logic graph & collect unmonitored interlocks.
    correlated_logic: list[str] = []
    unmonitored: list[str] = []
    for note in logic_notes:
        if any(t in active_tags for t in note.trigger_tags):
            ver_tag = "verified" if note.verified else "unverified"
            correlated_logic.append(
                f"[{note.rule_id} ({ver_tag})] tags={','.join(note.trigger_tags)} -> {note.effect}"
            )
        for interlock in note.unmonitored_interlocks:
            clean_int = interlock.strip()
            if clean_int and clean_int not in unmonitored:
                unmonitored.append(clean_int)

    for baseline in BASELINE_UNMONITORED_INTERLOCKS:
        if baseline not in unmonitored:
            unmonitored.append(baseline)

    blind_spots: list[str] = [events_summary.blind_spot_disclosure]
    for item in unmonitored:
        blind_spots.append(f"Unmonitored interlock: {item}")

    # Surface equipment hazards / mismatches (e.g. VFD vs motor HP/A mismatch).
    hazards_out: list[dict[str, Any]] = []
    stationary_only = False
    for hz in equipment_hazards:
        constraint = str(hz.operational_constraint or "").strip().lower()
        if "stationary" in constraint or "replay" in constraint or hz.severity == "critical":
            stationary_only = True
        hazards_out.append(
            {
                "hazard_id": hz.hazard_id,
                "asset_id": hz.asset_id,
                "summary": hz.summary,
                "severity": hz.severity,
                "operational_constraint": hz.operational_constraint,
                "vfd_spec": hz.vfd_spec,
                "motor_spec": hz.motor_spec,
            }
        )

    parts: list[str] = []
    if not live_claim_allowed and stale_or_bad:
        parts.append(
            "Live telemetry gate blocked for tag(s) "
            f"{', '.join(stale_or_bad)} (stale, bad quality, or non-allowlisted); "
            "no live machine state claim is made."
        )
    else:
        for q in quoted:
            parts.append(q.quote_text)

    for comp in resolved_components:
        if comp.tag in active_tags:
            parts.append(comp.statement)

    for pw in polarity_warnings:
        parts.append(f"Polarity caution: {pw}")

    if correlated_logic:
        parts.append("Correlated logic: " + "; ".join(correlated_logic) + ".")

    if hazards_out:
        hazard_lines = [
            f"{h['summary']} (constraint: {h['operational_constraint']})" for h in hazards_out
        ]
        parts.append("Recorded equipment mismatch/hazard: " + "; ".join(hazard_lines) + ".")
        if stationary_only:
            parts.append(
                "Operational boundary: stationary observation or replay only — do not run "
                "motor under mismatched drive rating."
            )

    parts.append(events_summary.summary_text)
    parts.append("Unmonitored interlocks / blind spots: " + ", ".join(unmonitored) + ".")

    return StopExplanationResult(
        live_claim_allowed=live_claim_allowed,
        stale_or_bad_tags=stale_or_bad,
        quoted_inputs=tuple(quoted),
        component_resolutions=resolved_components,
        events_summary=events_summary,
        correlated_logic=tuple(correlated_logic),
        unmonitored_interlocks=tuple(unmonitored),
        blind_spots=tuple(blind_spots),
        equipment_hazards=tuple(hazards_out),
        stationary_observation_only=stationary_only,
        polarity_warnings=tuple(polarity_warnings),
        refused_definitive_beam_claim=refused_definitive_beam_claim,
        explanation_text=" ".join(parts),
    )


def verify_and_select_clip(
    clip: Optional[MediaClipRecord],
    expected_asset_id: str,
    expected_component_id: str,
    expected_model_rev: Optional[str],
    revoked_hashes: Optional[Collection[str]] = None,
    *,
    expected_tenant_id: Optional[str] = None,
    expected_site_id: Optional[str] = None,
    require_playback_metadata: bool = False,
) -> ClipVerificationResult:
    """Ability 6: Fail-closed verification of a media clip before playback."""
    if clip is None:
        return ClipVerificationResult(
            approved=False,
            reason="CLIP_MISSING",
            rejection_reasons=("CLIP_MISSING",),
            clip=None,
            requires_revoke_rpc=False,
        )

    revoked_set = {str(h).strip().lower() for h in (revoked_hashes or ()) if str(h).strip()}
    reasons: list[str] = []
    requires_revoke = False

    source_type = str(clip.source_type or "").strip().lower()
    if source_type == "generated_video":
        reasons.append("AI_GENERATED_VIDEO_PROHIBITED")
    elif source_type not in ALLOWED_CLIP_SOURCE_TYPES:
        reasons.append("UNKNOWN_CLIP_SOURCE_TYPE")

    if clip.shared_oem and source_type != "oem_manual_schematic":
        reasons.append("SHARED_OEM_PRIVATE_FOOTAGE_PROHIBITED")

    in_scope = clip_matches_scope(
        clip,
        expected_tenant_id=expected_tenant_id,
        expected_site_id=expected_site_id,
    )
    if not in_scope:
        reasons.append("TENANT_SITE_SCOPE_MISMATCH")

    clip_hash = str(clip.sha256 or "").strip().lower()
    if not clip_hash:
        reasons.append("MISSING_CLIP_HASH")
    elif clip_hash in revoked_set:
        reasons.append("CLIP_REVOKED_HASH")
        if in_scope:
            requires_revoke = True

    status = str(clip.status or "").strip().lower()
    if status != "approved":
        reasons.append(f"CLIP_NOT_APPROVED:{status or 'unknown'}")

    if str(clip.asset_id or "").strip() != str(expected_asset_id or "").strip():
        reasons.append(f"ASSET_MISMATCH:{clip.asset_id}!={expected_asset_id}")

    if str(clip.component_id or "").strip() != str(expected_component_id or "").strip():
        reasons.append(f"COMPONENT_MISMATCH:{clip.component_id}!={expected_component_id}")

    if expected_model_rev is not None:
        if str(clip.model_rev or "").strip() != str(expected_model_rev).strip():
            reasons.append(f"MODEL_REV_MISMATCH:{clip.model_rev}!={expected_model_rev}")
    elif not str(clip.model_rev or "").strip():
        reasons.append("MISSING_MODEL_REV")

    if int(clip.start_ms) < 0 or int(clip.end_ms) <= int(clip.start_ms):
        reasons.append("INVALID_CLIP_RANGE")

    if clip.url is not None and not is_safe_media_url(clip.url):
        reasons.append("UNSAFE_MEDIA_URL")
    elif require_playback_metadata and not (clip.url and is_safe_media_url(clip.url)):
        reasons.append("MISSING_MEDIA_URL")

    if require_playback_metadata and not str(clip.approved_date or "").strip():
        reasons.append("MISSING_APPROVED_DATE")

    if reasons:
        return ClipVerificationResult(
            approved=False,
            reason=reasons[0],
            rejection_reasons=tuple(reasons),
            clip=None,
            requires_revoke_rpc=requires_revoke,
        )

    return ClipVerificationResult(
        approved=True,
        reason="APPROVED",
        rejection_reasons=(),
        clip=clip,
        requires_revoke_rpc=False,
    )


def _build_three_shot_capture_card(
    *,
    asset_id: str,
    component_id: str,
    drawing_ref: str,
) -> dict[str, Any]:
    return {
        "card_type": "three_shot_capture_card",
        "asset_id": asset_id,
        "component_id": component_id,
        "drawing_ref": drawing_ref,
        "camera_default": "off_until_explicit_opt_in",
        "shots": [
            {
                "shot": 1,
                "shot_type": "locate_wide",
                "instruction": (
                    f"Stand back 2-3 m to frame {asset_id} nameplate, main frame landmarks, "
                    f"and general zone of {component_id}."
                ),
            },
            {
                "shot": 2,
                "shot_type": "mid_landmark",
                "instruction": (
                    f"Capture mid-range view linking permanent mechanical landmark to "
                    f"{component_id} mounting bracket."
                ),
            },
            {
                "shot": 3,
                "shot_type": "locate_closeup",
                "instruction": (
                    f"Capture close-up of {component_id} label, sensor body, and wire markers "
                    f"(cross-check against {drawing_ref})."
                ),
            },
        ],
    }


def identify_physical_location(
    asset_id: str,
    component_id: str,
    clip_catalog: Sequence[MediaClipRecord],
    *,
    expected_model_rev: Optional[str] = None,
    revoked_hashes: Optional[Collection[str]] = None,
    drawing_ref: Optional[str] = None,
    expected_tenant_id: Optional[str] = None,
    expected_site_id: Optional[str] = None,
    require_playback_metadata: bool = False,
) -> PhysicalLocationResult:
    """Ability 5: Resolve verified locating clips (wide-to-closeup) or safe capture fallback."""
    approved_clips: list[MediaClipRecord] = []
    revoked_clips: list[MediaClipRecord] = []
    discovered_drawing = (drawing_ref or "").strip() or None

    for candidate in clip_catalog:
        if not clip_matches_scope(
            candidate,
            expected_tenant_id=expected_tenant_id,
            expected_site_id=expected_site_id,
        ):
            continue

        if (
            candidate.asset_id == asset_id
            and candidate.component_id == component_id
            and candidate.drawing_ref
            and discovered_drawing is None
        ):
            discovered_drawing = candidate.drawing_ref.strip()

        shot = str(candidate.shot_type or "").strip().lower()
        if shot not in ALLOWED_LOCATE_SHOT_TYPES:
            continue

        verdict = verify_and_select_clip(
            candidate,
            expected_asset_id=asset_id,
            expected_component_id=component_id,
            expected_model_rev=expected_model_rev,
            revoked_hashes=revoked_hashes,
            expected_tenant_id=expected_tenant_id,
            expected_site_id=expected_site_id,
            require_playback_metadata=require_playback_metadata,
        )
        if verdict.requires_revoke_rpc:
            revoked_clips.append(candidate)
        if verdict.approved and verdict.clip is not None:
            approved_clips.append(verdict.clip)

    # Order locate_wide before locate_closeup for wide-to-closeup walkthrough orientation.
    shot_priority = {"locate_wide": 0, "locate_closeup": 1}
    approved_clips.sort(key=lambda c: (shot_priority.get(c.shot_type, 99), c.media_id))

    if approved_clips:
        primary = approved_clips[0]
        return PhysicalLocationResult(
            found=True,
            asset_id=asset_id,
            component_id=component_id,
            selected_clip=primary,
            ordered_clips=tuple(approved_clips),
            fallback_used=False,
            drawing_ref=discovered_drawing or primary.drawing_ref,
            three_shot_capture_card=None,
            revoked_clips=tuple(revoked_clips),
            message=(
                f"Verified locating footage found for {asset_id} {component_id}: "
                f"{', '.join(c.media_id for c in approved_clips)}."
            ),
        )

    effective_drawing = discovered_drawing or f"DWG-{asset_id}-{component_id}-REF-REQUIRED"
    capture_card = _build_three_shot_capture_card(
        asset_id=asset_id,
        component_id=component_id,
        drawing_ref=effective_drawing,
    )
    return PhysicalLocationResult(
        found=False,
        asset_id=asset_id,
        component_id=component_id,
        selected_clip=None,
        ordered_clips=(),
        fallback_used=True,
        drawing_ref=effective_drawing,
        three_shot_capture_card=capture_card,
        revoked_clips=tuple(revoked_clips),
        message=(
            f"No verified approved locating clip is available for {asset_id} {component_id}. "
            f"Use drawing reference {effective_drawing} and the 3-shot capture card to record "
            "approved locating footage."
        ),
    )


def guide_pm_step(
    procedure: Optional[PMProcedureSpec],
    step_index: int,
    isolation_confirmation: Optional[IsolationConfirmation],
    visual_mismatch_reported: bool = False,
) -> PMStepGuidanceResult:
    """Ability 7: Enforce manual attachment, OSHA 1910.147(d) gate, and visual mismatch halt."""
    if (
        procedure is None
        or str(procedure.approval_state or "").strip().lower() != "approved"
        or not str(procedure.manual_attachment_ref or "").strip()
        or not procedure.steps
    ):
        return PMStepGuidanceResult(
            allowed=False,
            reason="MISSING_APPROVED_PROCEDURE_OR_MANUAL",
            mode="blocked",
            procedure_id=procedure.procedure_id if procedure is not None else None,
            manual_attachment_ref=(
                procedure.manual_attachment_ref if procedure is not None else None
            ),
            step=None,
            progression_halted=True,
            camera_enabled=False,
            offer_optional_photo_check=False,
            ai_cannot_verify_zero_energy=True,
            osha_reference=OSHA_LOTO_CITATION,
            discrepancy_record=None,
            guidance_text=(
                "Cannot guide PM step: an approved procedure with an exact OEM/site manual "
                "attachment is required. Do not improvise steps; locate the approved site manual."
            ),
        )

    if step_index < 0 or step_index >= len(procedure.steps):
        return PMStepGuidanceResult(
            allowed=False,
            reason="STEP_INDEX_OUT_OF_RANGE",
            mode="blocked",
            procedure_id=procedure.procedure_id,
            manual_attachment_ref=procedure.manual_attachment_ref,
            step=None,
            progression_halted=True,
            camera_enabled=False,
            offer_optional_photo_check=False,
            ai_cannot_verify_zero_energy=True,
            osha_reference=OSHA_LOTO_CITATION,
            discrepancy_record=None,
            guidance_text=(
                f"PM step index {step_index} is out of range for {procedure.procedure_id} "
                f"(valid steps: 0..{len(procedure.steps) - 1})."
            ),
        )

    step = procedure.steps[step_index]

    # Visual mismatch hard-stop ALWAYS halts progression and keeps camera OFF by default.
    if visual_mismatch_reported:
        discrepancy = {
            "event": "configuration_discrepancy",
            "asset_id": procedure.asset_id,
            "component_id": procedure.component_id,
            "procedure_id": procedure.procedure_id,
            "step_id": step.step_id,
            "step_number": step.step_number,
            "manual_attachment_ref": procedure.manual_attachment_ref,
            "camera_kept_off": True,
            "optional_photo_check_offered": True,
        }
        return PMStepGuidanceResult(
            allowed=False,
            reason="VISUAL_MISMATCH_HALT",
            mode="halted_mismatch",
            procedure_id=procedure.procedure_id,
            manual_attachment_ref=procedure.manual_attachment_ref,
            step=step,
            progression_halted=True,
            camera_enabled=False,
            offer_optional_photo_check=True,
            ai_cannot_verify_zero_energy=True,
            osha_reference=OSHA_LOTO_CITATION,
            discrepancy_record=discrepancy,
            guidance_text=(
                f"Stopping PM progression at step {step.step_number} ({step.title}) because "
                f"the physical hardware looks different from {procedure.manual_attachment_ref}. "
                "A configuration discrepancy has been logged. Camera remains OFF by default; "
                "you may opt into an Optional Photo Check or escalate to controls/maintenance lead."
            ),
        )

    iso = isolation_confirmation or IsolationConfirmation()
    human_isolated = bool(iso.confirmed_by_human and iso.zero_energy_verified_by_human)
    stationary_visual = bool(iso.stationary_visual_only and step.stationary_visual_allowed)

    if step.requires_isolation and not (human_isolated or stationary_visual):
        return PMStepGuidanceResult(
            allowed=False,
            reason="OSHA_1910_147_ISOLATION_REQUIRED",
            mode="blocked_isolation",
            procedure_id=procedure.procedure_id,
            manual_attachment_ref=procedure.manual_attachment_ref,
            step=step,
            progression_halted=True,
            camera_enabled=False,
            offer_optional_photo_check=False,
            ai_cannot_verify_zero_energy=True,
            osha_reference=iso.osha_reference or OSHA_LOTO_CITATION,
            discrepancy_record=None,
            guidance_text=(
                f"Blocked per {iso.osha_reference or OSHA_LOTO_CITATION}: MIRA/AI cannot verify "
                "zero energy or authorize hazardous work. Confirm human lockout/tagout and "
                "zero-energy verification, or explicitly select stationary visual-only mode "
                f"for step {step.step_number} ({step.title})."
            ),
        )

    mode = "isolated_loto" if human_isolated else "stationary_visual_only"
    mode_note = (
        f"Human LOTO & zero-energy verified ({iso.osha_reference or OSHA_LOTO_CITATION})"
        if human_isolated
        else "Stationary visual-only observation mode (no hands-on energized work)"
    )
    return PMStepGuidanceResult(
        allowed=True,
        reason="OK",
        mode=mode,
        procedure_id=procedure.procedure_id,
        manual_attachment_ref=procedure.manual_attachment_ref,
        step=step,
        progression_halted=False,
        camera_enabled=False,
        offer_optional_photo_check=False,
        ai_cannot_verify_zero_energy=True,
        osha_reference=iso.osha_reference or OSHA_LOTO_CITATION,
        discrepancy_record=None,
        guidance_text=(
            f"[{procedure.manual_attachment_ref}] Step {step.step_number} — {step.title} "
            f"({mode_note}): {step.instruction} "
            "Note: MIRA/AI never verifies zero energy; technician retains safety authority."
        ),
    )


def record_pm_completion(
    session_records: Sequence[PMStepExecutionRecord],
    required_steps: Sequence[PMStepSpec],
    playback_only: bool,
    technician_reviewed: bool,
    private_notes: Optional[Sequence[str]] = None,
) -> PMCompletionResult:
    """Ability 8: Enforce playback != completion, incomplete steps, & private-note redaction."""
    excluded_private = [str(n).strip() for n in (private_notes or ()) if str(n).strip()]
    private_count = len(excluded_private)
    record_by_step: dict[str, PMStepExecutionRecord] = {r.step_id: r for r in session_records}

    if playback_only:
        incomplete = tuple(
            {"step_id": s.step_id, "reason": "PLAYBACK_ONLY_ZERO_COMPLETION"}
            for s in required_steps
        )
        cmms_payload = {
            "status": "incomplete",
            "completion_pct": 0.0,
            "playback_only": True,
            "technician_reviewed": bool(technician_reviewed),
            "completed_steps": [],
            "incomplete_steps": list(incomplete),
            "observations": [],
            "readings": {},
        }
        return PMCompletionResult(
            completed=False,
            reason="PLAYBACK_ALONE_IS_ZERO_COMPLETION",
            completion_pct=0.0,
            completed_steps=(),
            incomplete_steps=incomplete,
            playback_only=True,
            technician_reviewed=bool(technician_reviewed),
            private_notes_excluded_count=private_count,
            cmms_passdown_payload=cmms_payload,
            summary_text=(
                "PM completion refused: watching or playing video clips alone counts as 0% "
                "completion. Record verified technician observations/readings and review before "
                "submitting passdown."
            ),
        )

    completed_step_ids: list[str] = []
    incomplete_steps: list[dict[str, str]] = []
    cmms_observations: list[dict[str, Any]] = []
    cmms_readings: dict[str, str] = {}

    for step in required_steps:
        rec = record_by_step.get(step.step_id)
        if rec is None:
            incomplete_steps.append({"step_id": step.step_id, "reason": "MISSING_STEP_RECORD"})
            continue
        if rec.discrepancy_flagged:
            incomplete_steps.append(
                {"step_id": step.step_id, "reason": "UNRESOLVED_CONFIGURATION_DISCREPANCY"}
            )
            continue

        obs_clean = (rec.observation or "").strip()
        reading_clean = (rec.reading_value or "").strip()
        if not obs_clean and not reading_clean:
            reason = "PLAYBACK_WITHOUT_OBSERVATION" if rec.clip_played else "MISSING_OBSERVATION"
            incomplete_steps.append({"step_id": step.step_id, "reason": reason})
            continue
        if step.requires_reading and not reading_clean:
            incomplete_steps.append({"step_id": step.step_id, "reason": "MISSING_REQUIRED_READING"})
            continue
        if not rec.technician_confirmed:
            incomplete_steps.append(
                {"step_id": step.step_id, "reason": "TECHNICIAN_STEP_CONFIRMATION_MISSING"}
            )
            continue

        # Defensive scrub: ensure no private note text ever leaks into CMMS observation text.
        if obs_clean in excluded_private:
            incomplete_steps.append(
                {"step_id": step.step_id, "reason": "OBSERVATION_MATCHED_PRIVATE_NOTE"}
            )
            continue

        completed_step_ids.append(step.step_id)
        if obs_clean:
            cmms_observations.append(
                {"step_id": step.step_id, "step_number": step.step_number, "observation": obs_clean}
            )
        if reading_clean:
            cmms_readings[step.step_id] = reading_clean

    total_required = len(required_steps)
    completion_pct = (
        round((len(completed_step_ids) / total_required) * 100.0, 1) if total_required > 0 else 0.0
    )

    if total_required == 0:
        completed = False
        reason = "NO_REQUIRED_STEPS"
    elif incomplete_steps:
        completed = False
        reason = "INCOMPLETE_REQUIRED_STEPS"
    elif not technician_reviewed:
        completed = False
        reason = "TECHNICIAN_REVIEW_REQUIRED"
    else:
        completed = True
        reason = "COMPLETED"

    cmms_payload = {
        "status": "completed" if completed else "incomplete",
        "completion_pct": completion_pct,
        "playback_only": False,
        "technician_reviewed": bool(technician_reviewed),
        "completed_steps": list(completed_step_ids),
        "incomplete_steps": list(incomplete_steps),
        "observations": cmms_observations,
        "readings": cmms_readings,
    }

    if completed:
        summary_text = (
            f"PM completed ({completion_pct:.1f}%, {len(completed_step_ids)}/{total_required} "
            f"steps verified and technician-reviewed). Clean CMMS passdown prepared "
            f"({private_count} private note(s) excluded)."
        )
    else:
        summary_text = (
            f"PM not completed ({reason}; {completion_pct:.1f}%, "
            f"{len(incomplete_steps)} incomplete step(s)). Clean CMMS draft prepared "
            f"({private_count} private note(s) excluded)."
        )

    return PMCompletionResult(
        completed=completed,
        reason=reason,
        completion_pct=completion_pct,
        completed_steps=tuple(completed_step_ids),
        incomplete_steps=tuple(incomplete_steps),
        playback_only=False,
        technician_reviewed=bool(technician_reviewed),
        private_notes_excluded_count=private_count,
        cmms_passdown_payload=cmms_payload,
        summary_text=summary_text,
    )


# ---------------------------------------------------------------------------
# Stateful Governor Facade (injectable into MiraLiveKitAgentSession)
# ---------------------------------------------------------------------------


@dataclass
class PLCContextGovernor:
    """Deterministic facade wrapping all 8 PLC context abilities with shared defaults."""

    max_age_s: float = DEFAULT_MAX_TELEMETRY_AGE_S
    poll_interval_ms: int = DEFAULT_POLL_INTERVAL_MS
    allowlisted_tags: Optional[frozenset[str]] = None
    revoked_hashes: set[str] = field(default_factory=set)

    def revoke_hash(self, sha256: str) -> None:
        clean = str(sha256 or "").strip().lower()
        if clean:
            self.revoked_hashes.add(clean)

    def quote_raw_input(
        self,
        signal: PLCSignalSample,
        now: float,
        max_age_s: Optional[float] = None,
        *,
        replay_window: Optional[str] = None,
    ) -> RawInputQuoteResult:
        return quote_raw_input(
            signal,
            now,
            max_age_s=self.max_age_s if max_age_s is None else max_age_s,
            allowlisted_tags=self.allowlisted_tags,
            replay_window=replay_window,
        )

    def name_component(self, tag_binding: TagComponentBinding) -> ComponentNameResult:
        return name_component(tag_binding)

    def describe_past_events(
        self,
        events: Sequence[PLCEventRecord],
        poll_interval_ms: Optional[int] = None,
    ) -> PastEventsSummaryResult:
        return describe_past_events(
            events,
            poll_interval_ms=(
                self.poll_interval_ms if poll_interval_ms is None else poll_interval_ms
            ),
        )

    def explain_stop(
        self,
        live_state: Sequence[PLCSignalSample],
        events: Sequence[PLCEventRecord],
        bindings: Sequence[TagComponentBinding],
        logic_notes: Sequence[LogicNote],
        equipment_hazards: Sequence[EquipmentHazardNote],
        *,
        now: Optional[float] = None,
        max_age_s: Optional[float] = None,
        poll_interval_ms: Optional[int] = None,
        replay_window: Optional[str] = None,
    ) -> StopExplanationResult:
        return explain_stop(
            live_state,
            events,
            bindings,
            logic_notes,
            equipment_hazards,
            now=now,
            max_age_s=self.max_age_s if max_age_s is None else max_age_s,
            poll_interval_ms=(
                self.poll_interval_ms if poll_interval_ms is None else poll_interval_ms
            ),
            allowlisted_tags=self.allowlisted_tags,
            replay_window=replay_window,
        )

    def identify_physical_location(
        self,
        asset_id: str,
        component_id: str,
        clip_catalog: Sequence[MediaClipRecord],
        *,
        expected_model_rev: Optional[str] = None,
        revoked_hashes: Optional[Collection[str]] = None,
        drawing_ref: Optional[str] = None,
        expected_tenant_id: Optional[str] = None,
        expected_site_id: Optional[str] = None,
        require_playback_metadata: bool = False,
    ) -> PhysicalLocationResult:
        merged_revoked = set(self.revoked_hashes)
        if revoked_hashes:
            merged_revoked.update(str(h).strip().lower() for h in revoked_hashes if str(h).strip())
        return identify_physical_location(
            asset_id,
            component_id,
            clip_catalog,
            expected_model_rev=expected_model_rev,
            revoked_hashes=merged_revoked,
            drawing_ref=drawing_ref,
            expected_tenant_id=expected_tenant_id,
            expected_site_id=expected_site_id,
            require_playback_metadata=require_playback_metadata,
        )

    def verify_and_select_clip(
        self,
        clip: Optional[MediaClipRecord],
        expected_asset_id: str,
        expected_component_id: str,
        expected_model_rev: Optional[str],
        revoked_hashes: Optional[Collection[str]] = None,
        *,
        expected_tenant_id: Optional[str] = None,
        expected_site_id: Optional[str] = None,
        require_playback_metadata: bool = False,
    ) -> ClipVerificationResult:
        merged_revoked = set(self.revoked_hashes)
        if revoked_hashes:
            merged_revoked.update(str(h).strip().lower() for h in revoked_hashes if str(h).strip())
        return verify_and_select_clip(
            clip,
            expected_asset_id=expected_asset_id,
            expected_component_id=expected_component_id,
            expected_model_rev=expected_model_rev,
            revoked_hashes=merged_revoked,
            expected_tenant_id=expected_tenant_id,
            expected_site_id=expected_site_id,
            require_playback_metadata=require_playback_metadata,
        )

    def guide_pm_step(
        self,
        procedure: Optional[PMProcedureSpec],
        step_index: int,
        isolation_confirmation: Optional[IsolationConfirmation],
        visual_mismatch_reported: bool = False,
    ) -> PMStepGuidanceResult:
        return guide_pm_step(
            procedure,
            step_index,
            isolation_confirmation,
            visual_mismatch_reported=visual_mismatch_reported,
        )

    def record_pm_completion(
        self,
        session_records: Sequence[PMStepExecutionRecord],
        required_steps: Sequence[PMStepSpec],
        playback_only: bool,
        technician_reviewed: bool,
        private_notes: Optional[Sequence[str]] = None,
    ) -> PMCompletionResult:
        return record_pm_completion(
            session_records,
            required_steps,
            playback_only=playback_only,
            technician_reviewed=technician_reviewed,
            private_notes=private_notes,
        )


def build_cv101_default_context() -> Mapping[str, Any]:
    """Helper fixture factory for CV-101 photoeye PE-101 / GS11N-20P2 metadata (non-production)."""
    return {
        "asset_id": "CV-101",
        "component_id": "PE-101",
        "tag": "DI_05",
        "vfd_spec": "GS11N-20P2 (0.25 HP / 1.8 A)",
        "motor_spec": "1 HP / 3.8 A",
    }
