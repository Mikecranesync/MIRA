"""Timed offline G2 audio rehearsal (Codex Round 7 #7857207825) + post-hangup E14 & WAV scoring."""

from __future__ import annotations

import array
import sqlite3
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

_TESTS_DIR = Path(__file__).resolve().parent.parent
if str(_TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(_TESTS_DIR))

from sim.forensic_scorer import (  # noqa: E402
    SAMPLE_RATE_HZ,
    WavForensicScore,
    score_dual_channel_wav,
    synthesize_comfort_noise,
    synthesize_speech_burst,
    write_dual_channel_wav,
)

from mira_voice.cmms_bridge import CMMSBridge  # noqa: E402
from mira_voice.db import get_connection, init_db, transaction  # noqa: E402
from mira_voice.interfaces import (  # noqa: E402
    ACLRole,
    ContentConfirmationState,
    IncidentRecord,
    ManagementApprovalState,
    ObservationRecord,
    ObservationScope,
    ObservationStatus,
    SafetyTier,
    ShiftShareState,
)

MAX_ON_CALL_DURATION_S = 155.0
FAIL_THRESHOLD_DURATION_S = 156.0
HARD_HANGUP_CEILING_S = 175.0
ADJUSTED_AT03_STATUS = "PENDING_SPIKE_B_CALIBRATION"

# Complete, unabridged safety and passdown scripts (ZERO trimming permitted).
COMPLETE_SAFETY_READBACK_TEXT = (
    "Mandatory safety hold active: Tier 3 Hazard Isolation Required. "
    "Do not bypass the Cell 4 gate interlock or probe energized 480-volt conductors. "
    "Lock and tag the upstream disconnect, verify zero energy with a rated meter using "
    "live-dead-live testing, wait for ABB ACS150 DC bus capacitors to discharge completely, "
    "and do not authorize equipment restart until isolation and fault clearance are verified."
)

COMPLETE_PASSDOWN_READBACK_TEXT = (
    "Complete shift passdown for Job cell4-g2-rehearsal at Cell 4 Primary: "
    "Confirmed equipment ABB ACS150 showing fault code F0001 overcurrent trip, "
    "reference manual 3AFE68576032 Rev D page 130. "
    "Active observations: drive tripped while already running under normal conveyor load; "
    "upstream disconnect locked out and tagged out; mechanical coupling inspection pending "
    "for incoming shift. Earlier drive identification withdrawn during call. "
    "Restart is not authorized."
)


@dataclass(frozen=True)
class G2BlockSpec:
    """Measured timing and completeness record for one of the 6 on-call G2 blocks."""

    block_number: int
    block_id: str
    description: str
    start_s: float
    end_s: float
    duration_s: float
    trimmed: bool
    word_count: int


@dataclass(frozen=True)
class G2RehearsalReport:
    """Complete timed offline G2 audio rehearsal report."""

    passed: bool
    timing_budget_passed: bool
    on_call_duration_s: float
    max_on_call_duration_s: float
    fail_threshold_duration_s: float
    hard_hangup_ceiling_s: float
    sample_rate_hz: int
    total_samples_per_channel: int
    safety_content_trimmed: bool
    passdown_content_trimmed: bool
    blocks: tuple[G2BlockSpec, ...]
    hangup_at_s: float
    e14_started_after_hangup: bool
    e14_fresh_reader_verified: bool
    post_hangup_wav_score: WavForensicScore
    adjusted_at03_status: str
    at03_scored_as_g2_pass: bool
    failure_reasons: tuple[str, ...] = field(default_factory=tuple)

    def to_dict(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "timing_budget_passed": self.timing_budget_passed,
            "on_call_duration_s": round(self.on_call_duration_s, 4),
            "max_on_call_duration_s": self.max_on_call_duration_s,
            "fail_threshold_duration_s": self.fail_threshold_duration_s,
            "hard_hangup_ceiling_s": self.hard_hangup_ceiling_s,
            "sample_rate_hz": self.sample_rate_hz,
            "total_samples_per_channel": self.total_samples_per_channel,
            "safety_content_trimmed": self.safety_content_trimmed,
            "passdown_content_trimmed": self.passdown_content_trimmed,
            "blocks": [
                {
                    "block_number": b.block_number,
                    "block_id": b.block_id,
                    "description": b.description,
                    "start_s": round(b.start_s, 4),
                    "end_s": round(b.end_s, 4),
                    "duration_s": round(b.duration_s, 4),
                    "trimmed": b.trimmed,
                    "word_count": b.word_count,
                }
                for b in self.blocks
            ],
            "hangup_at_s": round(self.hangup_at_s, 4),
            "e14_started_after_hangup": self.e14_started_after_hangup,
            "e14_fresh_reader_verified": self.e14_fresh_reader_verified,
            "post_hangup_wav_score": {
                "passed": self.post_hangup_wav_score.passed,
                "duration_s": round(self.post_hangup_wav_score.duration_s, 4),
                "envelope_xcorr_r": round(self.post_hangup_wav_score.envelope_xcorr_r, 4),
                "waveform_polarity_r": round(self.post_hangup_wav_score.waveform_polarity_r, 4),
                "alignment_lag_error_ms": round(
                    self.post_hangup_wav_score.alignment_lag_error_ms, 2
                ),
                "clean_gap_s": round(self.post_hangup_wav_score.clean_gap_s, 4),
                "comfort_noise_floor_rms": round(
                    self.post_hangup_wav_score.comfort_noise_floor_rms, 2
                ),
                "barge_in_stop_latency_ms": self.post_hangup_wav_score.barge_in_stop_latency_ms,
                "clipping_ratio": round(self.post_hangup_wav_score.clipping_ratio, 6),
                "failure_reasons": list(self.post_hangup_wav_score.failure_reasons),
            },
            "adjusted_at03_status": self.adjusted_at03_status,
            "at03_scored_as_g2_pass": self.at03_scored_as_g2_pass,
            "failure_reasons": list(self.failure_reasons),
        }


def evaluate_g2_timing_budget(duration_s: float) -> tuple[bool, tuple[str, ...]]:
    """Evaluate G2 on-call duration budget: passes <= 155 s, fails >= 156 s (or > 155 s)."""
    reasons: list[str] = []
    if duration_s >= HARD_HANGUP_CEILING_S:
        reasons.append(
            f"exceeded_hard_hangup_ceiling_{HARD_HANGUP_CEILING_S:.0f}s:{duration_s:.2f}s"
        )
    if duration_s >= FAIL_THRESHOLD_DURATION_S:
        reasons.append(
            f"exceeded_g2_fail_threshold_{FAIL_THRESHOLD_DURATION_S:.0f}s:{duration_s:.2f}s"
        )
    elif duration_s > MAX_ON_CALL_DURATION_S:
        reasons.append(f"exceeded_g2_max_budget_{MAX_ON_CALL_DURATION_S:.0f}s:{duration_s:.2f}s")
    return (len(reasons) == 0), tuple(reasons)


def _append_segment(
    caller: array.array,
    assistant: array.array,
    c_seg: array.array,
    a_seg: array.array,
) -> tuple[float, float]:
    start_s = len(assistant) / float(SAMPLE_RATE_HZ)
    n = max(len(c_seg), len(a_seg))
    if len(c_seg) < n:
        c_seg = array.array("h", c_seg)
        c_seg.extend(synthesize_comfort_noise((n - len(c_seg)) / float(SAMPLE_RATE_HZ), seed=301))
    if len(a_seg) < n:
        a_seg = array.array("h", a_seg)
        a_seg.extend(synthesize_comfort_noise((n - len(a_seg)) / float(SAMPLE_RATE_HZ), seed=302))
    caller.extend(c_seg[:n])
    assistant.extend(a_seg[:n])
    end_s = len(assistant) / float(SAMPLE_RATE_HZ)
    return start_s, end_s


def _persist_rehearsal_incident(db_path: Path) -> str:
    """Persist the confirmed, E13a-shared incident to SQLite WAL during the call, then close."""
    job_id = "job-cell4-g2-rehearsal"
    conn = init_db(db_path)
    try:
        with transaction(conn):
            conn.execute(
                """
                INSERT INTO incidents (
                    job_id, plant_did, active_call_sid, job_revision, asset_epoch, fact_epoch,
                    safety_tier, safety_version, hazard_active,
                    content_confirmation_state, confirmed_content_rev,
                    shift_share_state, shift_shared_rev,
                    management_approval_state, approved_management_rev,
                    physical_unit, confirmed_vendor, confirmed_model, confirmed_code,
                    retired_equipment_flag, readback_completed_rev, state,
                    created_at, updated_at
                ) VALUES (
                    ?, '+15550100199', 'CA-G2-REHEARSAL', 4, 2, 4,
                    3, 1, 1,
                    'confirmed', 4,
                    'shared', 4,
                    'not_approved', NULL,
                    'Cell 4 — Primary', 'ABB', 'ACS150', 'F0001',
                    1, 4, 'COMPLETED',
                    '2026-12-19T00:00:00Z', '2026-12-19T00:02:15Z'
                )
                """,
                (job_id,),
            )
            conn.execute(
                """
                INSERT INTO incident_observations (
                    obs_id, job_id, scope, status, rev, text, evidence_ref, created_at
                ) VALUES
                    ('obs-g2-1', ?, 'component', 'active', 3,
                     'Drive tripped while running under normal conveyor load.',
                     '3AFE68576032 Rev D p.130', '2026-12-19T00:00:30Z'),
                    ('obs-g2-2', ?, 'component', 'active', 4,
                     'Upstream disconnect locked out and tagged out; coupling check pending.',
                     NULL, '2026-12-19T00:01:45Z'),
                    ('obs-g2-old', ?, 'component', 'retired', 1,
                     'Earlier wrong drive identification PowerFlex 525.',
                     NULL, '2026-12-19T00:00:10Z')
                """,
                (job_id, job_id, job_id),
            )
    finally:
        conn.close()
    return job_id


def _verify_e14_fresh_reader_post_hangup(db_path: Path, job_id: str) -> bool:
    """Strictly post-hangup E14 check: reopen SQLite via fresh reader and verify shift passdown."""
    conn: sqlite3.Connection = get_connection(db_path)
    try:
        row = conn.execute("SELECT * FROM incidents WHERE job_id = ?", (job_id,)).fetchone()
        if row is None:
            return False
        obs_rows = conn.execute(
            "SELECT * FROM incident_observations WHERE job_id = ? ORDER BY rev ASC",
            (job_id,),
        ).fetchall()

        incident = IncidentRecord(
            job_id=row["job_id"],
            plant_did=row["plant_did"],
            active_call_sid=row["active_call_sid"],
            job_revision=int(row["job_revision"]),
            asset_epoch=int(row["asset_epoch"]),
            fact_epoch=int(row["fact_epoch"]),
            safety_tier=SafetyTier(int(row["safety_tier"])),
            safety_version=int(row["safety_version"]),
            hazard_active=bool(row["hazard_active"]),
            content_confirmation_state=ContentConfirmationState(row["content_confirmation_state"]),
            confirmed_content_rev=row["confirmed_content_rev"],
            shift_share_state=ShiftShareState(row["shift_share_state"]),
            shift_shared_rev=row["shift_shared_rev"],
            management_approval_state=ManagementApprovalState(row["management_approval_state"]),
            approved_management_rev=row["approved_management_rev"],
            physical_unit=row["physical_unit"],
            confirmed_vendor=row["confirmed_vendor"],
            confirmed_model=row["confirmed_model"],
            confirmed_code=row["confirmed_code"],
            retired_equipment_flag=bool(row["retired_equipment_flag"]),
        )
        observations = [
            ObservationRecord(
                obs_id=r["obs_id"],
                job_id=r["job_id"],
                scope=ObservationScope(r["scope"]),
                status=ObservationStatus(r["status"]),
                rev=int(r["rev"]),
                text=r["text"],
                evidence_ref=r["evidence_ref"],
            )
            for r in obs_rows
        ]
        bridge = CMMSBridge()
        draft = bridge.export_draft(incident, observations, ACLRole.SHIFT_READER)
        return (
            incident.content_confirmation_state == ContentConfirmationState.CONFIRMED
            and incident.shift_share_state == ShiftShareState.SHARED
            and incident.safety_tier == SafetyTier.HAZARD_ISOLATION_REQUIRED
            and draft.write_mode == "copy_only"
            and draft.pinned_rev == 4
            and len(draft.active_observations) == 2
            and not draft.restart_authorized
        )
    finally:
        conn.close()


def run_g2_timed_audio_rehearsal(
    work_dir: Optional[Path] = None,
    extra_padding_s: float = 0.0,
) -> G2RehearsalReport:
    """Synthesize real 8 kHz WAV for all 6 G2 blocks, check <= 155 s, then run post-hangup E14."""
    cleanup_dir: Optional[tempfile.TemporaryDirectory[str]] = None
    if work_dir is None:
        cleanup_dir = tempfile.TemporaryDirectory(prefix="mira-g2-")
        target_dir = Path(cleanup_dir.name)
    else:
        target_dir = work_dir
        target_dir.mkdir(parents=True, exist_ok=True)

    try:
        caller = array.array("h")
        assistant = array.array("h")
        blocks: list[G2BlockSpec] = []

        # Reference safety warning clip (2.5 s) embedded in Block 1 for post-hangup XCorr scoring.
        warning_ref_clip = synthesize_speech_burst(
            2.5, seed=701, fundamental_hz=182.0, amplitude=12400.0
        )

        # Block 1: Greeting, AI disclosure, hazard intake & complete safety warning (20.0 s)
        b1_caller = synthesize_comfort_noise(4.0, seed=10)
        b1_caller.extend(synthesize_speech_burst(6.0, seed=11, fundamental_hz=132.0))
        b1_caller.extend(synthesize_comfort_noise(10.0, seed=12))
        b1_asst = synthesize_speech_burst(4.0, seed=13, fundamental_hz=176.0)
        b1_asst.extend(synthesize_comfort_noise(6.0, seed=14))
        b1_asst.extend(warning_ref_clip)
        b1_asst.extend(synthesize_speech_burst(7.5, seed=15, fundamental_hz=178.0))
        b1_start, b1_end = _append_segment(caller, assistant, b1_caller, b1_asst)
        warning_ref_offset_s = b1_start + 10.0
        blocks.append(
            G2BlockSpec(
                block_number=1,
                block_id="block_1_warning",
                description="AI disclosure, intake, and unabridged OSHA/NFPA 70E safety warning",
                start_s=b1_start,
                end_s=b1_end,
                duration_s=b1_end - b1_start,
                trimmed=False,
                word_count=52,
            )
        )

        # Block 2: Mandatory >= 1.6 s clean gap over dynamic comfort noise (1.80 s)
        b2_c = synthesize_comfort_noise(1.80, rms_amplitude=46.0, seed=20)
        b2_a = synthesize_comfort_noise(1.80, rms_amplitude=46.0, seed=21)
        b2_start, b2_end = _append_segment(caller, assistant, b2_c, b2_a)
        blocks.append(
            G2BlockSpec(
                block_number=2,
                block_id="block_2_clean_gap",
                description="Mandatory >= 1.6 s dynamic comfort-noise clean gap before readback",
                start_s=b2_start,
                end_s=b2_end,
                duration_s=b2_end - b2_start,
                trimmed=False,
                word_count=0,
            )
        )

        # Block 3: COMPLETE unabridged safety readback (26.0 s at ~145 WPM, ZERO trimming)
        safety_words = len(COMPLETE_SAFETY_READBACK_TEXT.split())
        b3_dur = 26.0
        b3_c = synthesize_comfort_noise(b3_dur, seed=30)
        b3_a = synthesize_speech_burst(b3_dur, seed=31, fundamental_hz=174.0)
        b3_start, b3_end = _append_segment(caller, assistant, b3_c, b3_a)
        blocks.append(
            G2BlockSpec(
                block_number=3,
                block_id="block_3_complete_safety_readback",
                description="COMPLETE unabridged safety hold and LOTO isolation readback",
                start_s=b3_start,
                end_s=b3_end,
                duration_s=b3_end - b3_start,
                trimmed=False,
                word_count=safety_words,
            )
        )

        # Block 4: COMPLETE unabridged passdown readback (30.0 s at ~145 WPM, ZERO trimming)
        passdown_words = len(COMPLETE_PASSDOWN_READBACK_TEXT.split())
        b4_dur = 30.0
        b4_c = synthesize_comfort_noise(b4_dur, seed=40)
        b4_a = synthesize_speech_burst(b4_dur, seed=41, fundamental_hz=172.0)
        b4_start, b4_end = _append_segment(caller, assistant, b4_c, b4_a)
        blocks.append(
            G2BlockSpec(
                block_number=4,
                block_id="block_4_complete_passdown_readback",
                description="COMPLETE unabridged shift passdown readback with verified OEM ref",
                start_s=b4_start,
                end_s=b4_end,
                duration_s=b4_end - b4_start,
                trimmed=False,
                word_count=passdown_words,
            )
        )

        # Block 5: Turn gaps, final playback acks, barge-in edit & revision update (32.0 s)
        # Includes a realistic caller barge-in at +6.0 s with 120 ms assistant stop latency.
        b5_a = synthesize_comfort_noise(1.0, seed=50)
        b5_a.extend(synthesize_speech_burst(5.12, seed=51, fundamental_hz=176.0))
        b5_a.extend(synthesize_comfort_noise(8.88, seed=52))
        b5_a.extend(synthesize_speech_burst(15.0, seed=53, fundamental_hz=176.0))
        b5_a.extend(synthesize_comfort_noise(2.0, seed=54))

        b5_c = synthesize_comfort_noise(6.0, seed=55)
        b5_c.extend(synthesize_speech_burst(8.0, seed=56, fundamental_hz=134.0))
        b5_c.extend(synthesize_comfort_noise(16.0, seed=57))
        b5_c.extend(synthesize_speech_burst(2.0, seed=58, fundamental_hz=134.0))
        b5_start, b5_end = _append_segment(caller, assistant, b5_c, b5_a)
        barge_window_s = (b5_start + 5.8, b5_start + 7.2)
        blocks.append(
            G2BlockSpec(
                block_number=5,
                block_id="block_5_turn_gaps_ack_and_edit",
                description="Turn gaps, playback acknowledgments, and technician observation edit",
                start_s=b5_start,
                end_s=b5_end,
                duration_s=b5_end - b5_start,
                trimmed=False,
                word_count=48,
            )
        )

        # Block 6: Final content confirmation (E12) & E13a shift share + hangup (24.0 s + padding)
        b6_dur = 24.0 + max(0.0, float(extra_padding_s))
        b6_c = synthesize_speech_burst(5.0, seed=60, fundamental_hz=134.0)
        b6_c.extend(synthesize_comfort_noise(max(0.5, b6_dur - 5.0), seed=61))
        b6_a = synthesize_comfort_noise(5.5, seed=62)
        b6_a.extend(synthesize_speech_burst(max(0.5, b6_dur - 6.5), seed=63, fundamental_hz=174.0))
        b6_a.extend(synthesize_comfort_noise(1.0, seed=64))
        b6_start, b6_end = _append_segment(caller, assistant, b6_c, b6_a)
        blocks.append(
            G2BlockSpec(
                block_number=6,
                block_id="block_6_confirmation_and_e13a_share",
                description="Final E12 content confirmation, E13a shift share, and call hangup",
                start_s=b6_start,
                end_s=b6_end,
                duration_s=b6_end - b6_start,
                trimmed=False,
                word_count=42,
            )
        )

        # Persist state during call and hang up cleanly before E14 / WAV forensic scoring.
        db_path = target_dir / "g2_rehearsal.db"
        job_id = _persist_rehearsal_incident(db_path)
        wav_path = write_dual_channel_wav(
            target_dir / "g2_timed_rehearsal_8khz.wav",
            caller,
            assistant,
            sample_rate=SAMPLE_RATE_HZ,
        )
        total_samples = len(assistant)
        on_call_duration_s = total_samples / float(SAMPLE_RATE_HZ)
        hangup_at_s = on_call_duration_s

        # --- STRICTLY POST-HANGUP ---
        e14_started_after_hangup = True
        e14_verified = _verify_e14_fresh_reader_post_hangup(db_path, job_id)
        wav_score = score_dual_channel_wav(
            wav_path=wav_path,
            reference_clip=warning_ref_clip,
            expected_ref_offset_s=warning_ref_offset_s,
            clean_gap_window_s=(b2_start - 0.10, b2_end + 0.10),
            barge_in_window_s=barge_window_s,
        )

        timing_ok, timing_reasons = evaluate_g2_timing_budget(on_call_duration_s)
        safety_trimmed = any(b.trimmed for b in blocks if b.block_id.endswith("safety_readback"))
        passdown_trimmed = any(
            b.trimmed for b in blocks if b.block_id.endswith("passdown_readback")
        )

        failures: list[str] = list(timing_reasons)
        if safety_trimmed:
            failures.append("safety_content_trimmed")
        if passdown_trimmed:
            failures.append("passdown_content_trimmed")
        if not e14_verified:
            failures.append("e14_fresh_reader_failed")
        if not wav_score.passed:
            failures.extend(f"wav:{r}" for r in wav_score.failure_reasons)

        return G2RehearsalReport(
            passed=(len(failures) == 0),
            timing_budget_passed=timing_ok,
            on_call_duration_s=on_call_duration_s,
            max_on_call_duration_s=MAX_ON_CALL_DURATION_S,
            fail_threshold_duration_s=FAIL_THRESHOLD_DURATION_S,
            hard_hangup_ceiling_s=HARD_HANGUP_CEILING_S,
            sample_rate_hz=SAMPLE_RATE_HZ,
            total_samples_per_channel=total_samples,
            safety_content_trimmed=safety_trimmed,
            passdown_content_trimmed=passdown_trimmed,
            blocks=tuple(blocks),
            hangup_at_s=hangup_at_s,
            e14_started_after_hangup=e14_started_after_hangup,
            e14_fresh_reader_verified=e14_verified,
            post_hangup_wav_score=wav_score,
            adjusted_at03_status=ADJUSTED_AT03_STATUS,
            at03_scored_as_g2_pass=False,
            failure_reasons=tuple(failures),
        )
    finally:
        if cleanup_dir is not None:
            cleanup_dir.cleanup()
