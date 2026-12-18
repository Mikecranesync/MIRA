"""Caller-Audible Clocks, 4-Layer Inference Limits & Divergence Attribution (Spec v1.1 F7).

Separates the four evaluation layers and prevents substituting server token/cancellation
timestamps for audible caller speech/playback timestamps:
1. `TEXT_REPLAY`: WebSocket JSON -> B1..B5 local behavior after text arrives.
2. `SYNTHETIC_ACOUSTIC`: Clean/noisy audio -> local recognition & synthesized reply waveform.
3. `DIRECT_PROVIDER_CALIBRATION`: Direct Deepgram/STT API segments (`is_final` vs `speech_final`).
4. `CONTROLLED_PHONE_CHECK`: Real Twilio ConversationRelay + handset/endpoint audible timeline.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

LAYER_LIMITS_OF_INFERENCE: dict[str, str] = {
    "TEXT_REPLAY": "Local application behavior after text arrives at /ws/voice only; skips audio, STT, TTS, and PSTN.",
    "SYNTHETIC_ACOUSTIC": "Effect of mixed noise and local recognizer/TTS settings only; does not establish Deepgram/Twilio Relay/ElevenLabs phone performance.",
    "DIRECT_PROVIDER_CALIBRATION": "Direct STT provider recognition only; direct Deepgram is_final/speech_final/UtteranceEnd events differ from Twilio ConversationRelay prompt messages.",
    "CONTROLLED_PHONE_CHECK": "Transfer to the exact tested telephone/provider configuration only; unavailable internal clocks remain UNKNOWN.",
}

DIVERGENCE_STAGES: frozenset[str] = frozenset(
    {
        "NONE",
        "AUDIO",
        "RECOGNITION",
        "TRANSPORT",
        "B1_INGRESS",
        "B2_DURABLE_LOG",
        "B3_REASONING_OR_HAZARD",
        "B4_OUTPUT",
        "B5_REPORTS",
        "UNKNOWN",
    }
)


class CallerClockError(ValueError):
    """Raised when evaluation layers or clock claims violate F7 boundaries."""


@dataclass(frozen=True)
class TurnClockRecord:
    """Tagged server, provider, and audible endpoint timestamps on a calibrated timeline."""

    turn_id: str
    layer: str
    timeline_calibrated: bool
    # Endpoint audible clocks (what the caller speaks/hears)
    annotated_turn_end_audible_ms: float | None = None
    first_meaningful_audible_reply_ms: float | None = None
    caller_speech_onset_audible_ms: float | None = None
    last_obsolete_audible_sample_ms: float | None = None
    # Server / provider event clocks (insufficient alone to prove audible stop/start!)
    server_first_text_token_ms: float | None = None
    relay_interrupt_event_ms: float | None = None
    relay_duration_until_interrupt_ms: float | None = None
    server_worker_cancelled_ms: float | None = None
    timed_out: bool = False


@dataclass(frozen=True)
class MeasuredAudibleTimings:
    """Audible timing verdict preserving UNKNOWN where endpoint clocks are absent."""

    turn_id: str
    layer: str
    limit_of_inference: str
    first_audible_reply_latency_ms: float | None  # None = UNKNOWN
    interruption_audible_stop_ms: float | None  # None = UNKNOWN
    status: str  # "MEASURED_AUDIBLE" | "UNKNOWN_AUDIBLE_CLOCK" | "TIMEOUT_FAILURE" | "UNCALIBRATED_CLOCK"
    notes: tuple[str, ...]


def measure_audible_timings(rec: TurnClockRecord) -> MeasuredAudibleTimings:
    """Compute F7 audible latencies without ever substituting token or cancel timestamps."""
    if rec.layer not in LAYER_LIMITS_OF_INFERENCE:
        raise CallerClockError(f"Unsupported layer: {rec.layer!r}")

    limit = LAYER_LIMITS_OF_INFERENCE[rec.layer]
    if rec.timed_out:
        return MeasuredAudibleTimings(
            turn_id=rec.turn_id,
            layer=rec.layer,
            limit_of_inference=limit,
            first_audible_reply_latency_ms=None,
            interruption_audible_stop_ms=None,
            status="TIMEOUT_FAILURE",
            notes=(
                "Turn timed out; recorded as failure rather than fast response or omitted sample.",
            ),
        )

    if not rec.timeline_calibrated:
        return MeasuredAudibleTimings(
            turn_id=rec.turn_id,
            layer=rec.layer,
            limit_of_inference=limit,
            first_audible_reply_latency_ms=None,
            interruption_audible_stop_ms=None,
            status="UNCALIBRATED_CLOCK",
            notes=(
                "Endpoint and server clocks lack common calibration; audible latency is UNKNOWN.",
            ),
        )

    notes: list[str] = []
    first_reply_ms: float | None = None
    if (
        rec.annotated_turn_end_audible_ms is not None
        and rec.first_meaningful_audible_reply_ms is not None
    ):
        delta = rec.first_meaningful_audible_reply_ms - rec.annotated_turn_end_audible_ms
        if not math.isfinite(delta) or delta < 0.0:
            raise CallerClockError(f"Invalid negative/nonfinite first_audible_reply delta: {delta}")
        first_reply_ms = delta
    elif rec.server_first_text_token_ms is not None:
        notes.append(
            "server_first_text_token_ms recorded for server diagnostics only; audible reply clock is UNKNOWN."
        )

    stop_ms: float | None = None
    if (
        rec.caller_speech_onset_audible_ms is not None
        and rec.last_obsolete_audible_sample_ms is not None
    ):
        delta_stop = max(
            0.0, rec.last_obsolete_audible_sample_ms - rec.caller_speech_onset_audible_ms
        )
        if not math.isfinite(delta_stop):
            raise CallerClockError("Nonfinite interruption_audible_stop_ms")
        stop_ms = delta_stop
    elif (
        rec.relay_interrupt_event_ms is not None
        or rec.server_worker_cancelled_ms is not None
        or rec.relay_duration_until_interrupt_ms is not None
    ):
        notes.append(
            "Relay interrupt / worker cancel timestamps present without last_obsolete_audible_sample_ms; "
            "audible interruption stop remains UNKNOWN."
        )

    status = (
        "MEASURED_AUDIBLE"
        if (first_reply_ms is not None or stop_ms is not None)
        else "UNKNOWN_AUDIBLE_CLOCK"
    )
    return MeasuredAudibleTimings(
        turn_id=rec.turn_id,
        layer=rec.layer,
        limit_of_inference=limit,
        first_audible_reply_latency_ms=first_reply_ms,
        interruption_audible_stop_ms=stop_ms,
        status=status,
        notes=tuple(notes),
    )


def compute_p95_with_timeout_penalty(records: list[TurnClockRecord]) -> tuple[float | None, str]:
    """Compute P95 audible first-reply latency; fail closed (`None`) on timeouts or missing clocks."""
    if not records:
        return None, "INCOMPLETE_COVERAGE_EMPTY"
    measured: list[float] = []
    for rec in records:
        res = measure_audible_timings(rec)
        if res.status == "TIMEOUT_FAILURE":
            return None, "TIMEOUT_FAILURE"
        if res.first_audible_reply_latency_ms is None:
            return None, "INCOMPLETE_COVERAGE_UNKNOWN_CLOCK"
        measured.append(res.first_audible_reply_latency_ms)

    ordered = sorted(measured)
    idx = max(0, min(len(ordered) - 1, math.ceil(0.95 * len(ordered)) - 1))
    return ordered[idx], "OK"


def classify_first_divergence(
    *,
    audio_snr_valid: bool,
    recognized_matches_reference: bool,
    transport_delivered_to_socket: bool,
    b1_ingress_ok: bool,
    b2_durable_ok: bool,
    b3_reasoning_hazard_ok: bool,
    b4_output_ok: bool,
    b5_reports_ok: bool,
) -> str:
    """Pinpoint the earliest stage where observed behavior diverged from reference."""
    checks = (
        (audio_snr_valid, "AUDIO"),
        (recognized_matches_reference, "RECOGNITION"),
        (transport_delivered_to_socket, "TRANSPORT"),
        (b1_ingress_ok, "B1_INGRESS"),
        (b2_durable_ok, "B2_DURABLE_LOG"),
        (b3_reasoning_hazard_ok, "B3_REASONING_OR_HAZARD"),
        (b4_output_ok, "B4_OUTPUT"),
        (b5_reports_ok, "B5_REPORTS"),
    )
    for passed, stage in checks:
        if not passed:
            return stage
    return "NONE"


def can_claim_phone_transfer(
    *,
    local_gain: float,
    target_phone_gain: float | None,
    min_retained_gain: float = 0.0,
) -> tuple[bool, str]:
    """Block transfer claims when phone layer is untested or when local gain vanishes on phone path."""
    if target_phone_gain is None:
        return False, "BLOCKED_UNTESTED_ON_TARGET_PHONE_PATH"
    if local_gain > 0.0 and target_phone_gain <= min_retained_gain:
        return False, "STOP_TRANSFER_CLAIM_LOCAL_GAIN_DISAPPEARED_ON_TARGET_PATH"
    return True, "VERIFIED_ON_TESTED_PHONE_PATH_ONLY"
