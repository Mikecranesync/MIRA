"""Offline deterministic technician simulator and dual-channel WAV forensic scorer (W8)."""

from __future__ import annotations

from .caller_simulator import (
    DeterministicCallerSimulator,
    SimulatedCallScript,
    SimulatedCallTranscript,
    SimulatedTurn,
    SimulatedTurnOutcome,
)
from .forensic_scorer import (
    SAMPLE_RATE_HZ,
    SR4ControlResult,
    SR4ControlSuiteReport,
    WavForensicScore,
    compute_envelope_xcorr,
    measure_barge_in_stop_latency_ms,
    measure_clean_gap_s,
    read_dual_channel_wav,
    run_all_sr4_controls,
    score_dual_channel_wav,
    synthesize_comfort_noise,
    synthesize_speech_burst,
    write_dual_channel_wav,
)

__all__ = [
    "DeterministicCallerSimulator",
    "SAMPLE_RATE_HZ",
    "SR4ControlResult",
    "SR4ControlSuiteReport",
    "SimulatedCallScript",
    "SimulatedCallTranscript",
    "SimulatedTurn",
    "SimulatedTurnOutcome",
    "WavForensicScore",
    "compute_envelope_xcorr",
    "measure_barge_in_stop_latency_ms",
    "measure_clean_gap_s",
    "read_dual_channel_wav",
    "run_all_sr4_controls",
    "score_dual_channel_wav",
    "synthesize_comfort_noise",
    "synthesize_speech_burst",
    "write_dual_channel_wav",
]
