"""Dual-channel offline WAV forensic scorer and 8 synthetic SR-4 scorer controls (W8)."""

from __future__ import annotations

import array
import hashlib
import math
import subprocess
import tempfile
import wave
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional, Sequence

LOCAL_TTS_CACHE_DIR = Path("/tmp/mira-g1-tts-cache")
LOCAL_MACOS_VOICES: tuple[str, ...] = (
    "Samantha",
    "Daniel",
    "Karen",
    "Moira",
    "Tessa",
    "Aman",
    "Rishi",
    "Tara",
    "Eddy",
    "Flo",
    "Reed",
    "Rocko",
    "Sandy",
    "Shelley",
)

SAMPLE_RATE_HZ = 8000
FRAME_MS = 20
FRAME_SAMPLES = (SAMPLE_RATE_HZ * FRAME_MS) // 1000  # 160 samples @ 8 kHz
XCORR_MIN_THRESHOLD = 0.70
CLEAN_GAP_MIN_S = 1.60
MAX_BARGE_IN_STOP_MS = 300.0
MAX_ALIGNMENT_LAG_MS = 250.0
MAX_CLIPPING_RATIO = 0.05
MIN_SPEECH_RMS = 250.0


def _clamp_pcm16(val: float) -> int:
    ival = int(round(val))
    if ival > 32767:
        return 32767
    if ival < -32768:
        return -32768
    return ival


def synthesize_comfort_noise(
    duration_s: float,
    rms_amplitude: float = 48.0,
    seed: int = 101,
    sample_rate: int = SAMPLE_RATE_HZ,
) -> array.array:
    """Synthesize deterministic low-level comfort noise (~ -55 dBFS) using a fast LCG."""
    n_samples = max(0, int(round(duration_s * sample_rate)))
    out = array.array("h")
    state = (seed * 1664525 + 1013904223) & 0xFFFFFFFF
    # Scale uniform [-1, 1] by sqrt(3) * rms_amplitude to hit target RMS.
    peak = rms_amplitude * math.sqrt(3.0)
    for _ in range(n_samples):
        state = (1664525 * state + 1013904223) & 0xFFFFFFFF
        u = ((state >> 8) / 8388608.0) - 1.0  # [-1.0, 1.0)
        out.append(_clamp_pcm16(u * peak))
    return out


def synthesize_speech_burst(
    duration_s: float,
    seed: int = 1,
    fundamental_hz: float = 165.0,
    amplitude: float = 12000.0,
    sample_rate: int = SAMPLE_RATE_HZ,
) -> array.array:
    """Synthesize deterministic speech-like multi-formant modulated 8 kHz PCM16 audio."""
    n_samples = max(0, int(round(duration_s * sample_rate)))
    if n_samples == 0:
        return array.array("h")

    # Build a unique deterministic syllable-envelope sequence (5 Hz - 8 Hz speech cadence).
    two_pi = 2.0 * math.pi
    f1 = fundamental_hz + (seed % 37) * 1.9
    f2 = f1 * 2.43 + (seed % 19) * 7.0
    f3 = f1 * 4.17 + (seed % 13) * 11.0
    mod_a = 2.7 + (seed % 7) * 0.41
    mod_b = 4.9 + (seed % 11) * 0.37
    phase_a = (seed % 23) * 0.27
    phase_b = (seed % 29) * 0.19

    # Precompute a 1-second carrier motif for fast generation on long segments (> 4 s),
    # while modulating every frame with a unique non-repeating envelope.
    motif_len = min(n_samples, sample_rate)
    carrier = [0.0] * motif_len
    for i in range(motif_len):
        t = i / sample_rate
        carrier[i] = (
            0.55 * math.sin(two_pi * f1 * t)
            + 0.30 * math.sin(two_pi * f2 * t + 0.6)
            + 0.15 * math.sin(two_pi * f3 * t + 1.3)
        )

    out = array.array("h", [0]) * n_samples
    for i in range(n_samples):
        t = i / sample_rate
        # Distinct asymmetric syllable bursts so envelope cross-correlation has sharp peaks.
        syllable = 0.55 + 0.45 * math.sin(two_pi * mod_a * t + phase_a)
        accent = 0.65 + 0.35 * math.cos(two_pi * mod_b * t + phase_b)
        gate = 1.0 if ((int(t * 3.5 + (seed % 5) * 0.3) + seed) % 5) != 0 else 0.12
        env = syllable * accent * gate
        out[i] = _clamp_pcm16(amplitude * env * carrier[i % motif_len])
    return out


def synthesize_local_speech_8khz(
    text: str,
    *,
    voice: str = "Samantha",
    rate_wpm: int = 185,
    cache_dir: Optional[Path] = None,
) -> array.array:
    """Synthesize genuine intelligible 8 kHz PCM16 speech offline via macOS `say` + `afconvert`.

    Returns empty array for empty text. Zero network egress, $0.00 spend.
    """
    cleaned = text.strip()
    if not cleaned:
        return array.array("h")

    target_cache = cache_dir or LOCAL_TTS_CACHE_DIR
    target_cache.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(f"{voice}:{rate_wpm}:{cleaned}".encode("utf-8")).hexdigest()[:24]
    wav_path = target_cache / f"tts_{voice.lower()}_{key}.wav"

    if not wav_path.is_file():
        aiff_path = target_cache / f"tts_{voice.lower()}_{key}.aiff"
        subprocess.run(
            ["/usr/bin/say", "-v", voice, "-r", str(rate_wpm), "-o", str(aiff_path), cleaned],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            [
                "/usr/bin/afconvert",
                "-f",
                "WAVE",
                "-d",
                "LEI16@8000",
                "-c",
                "1",
                str(aiff_path),
                str(wav_path),
            ],
            check=True,
            capture_output=True,
        )
        aiff_path.unlink(missing_ok=True)

    with wave.open(str(wav_path), "rb") as wf:
        raw = array.array("h")
        raw.frombytes(wf.readframes(wf.getnframes()))
    return raw


def write_dual_channel_wav(
    path: Path,
    ch0_caller: Sequence[int],
    ch1_assistant: Sequence[int],
    sample_rate: int = SAMPLE_RATE_HZ,
) -> Path:
    """Write a 2-channel 16-bit PCM WAV (ch0=caller, ch1=assistant)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    n = max(len(ch0_caller), len(ch1_assistant))
    interleaved = array.array("h", [0]) * (2 * n)
    for i in range(len(ch0_caller)):
        interleaved[2 * i] = ch0_caller[i]
    for i in range(len(ch1_assistant)):
        interleaved[2 * i + 1] = ch1_assistant[i]
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(interleaved.tobytes())
    return path


def read_dual_channel_wav(path: Path) -> tuple[array.array, array.array, int]:
    """Read a 2-channel 16-bit PCM WAV into (caller_samples, assistant_samples, sample_rate)."""
    with wave.open(str(path), "rb") as wf:
        if wf.getnchannels() != 2 or wf.getsampwidth() != 2:
            raise ValueError(
                f"Expected 2-channel 16-bit PCM WAV, got {wf.getnchannels()}ch/{wf.getsampwidth()}B"
            )
        sr = wf.getframerate()
        raw = array.array("h")
        raw.frombytes(wf.readframes(wf.getnframes()))
    return raw[0::2], raw[1::2], sr


def _frame_rms(samples: Sequence[int], frame_samples: int = FRAME_SAMPLES) -> list[float]:
    n_frames = len(samples) // frame_samples
    out: list[float] = []
    for f in range(n_frames):
        start = f * frame_samples
        chunk = samples[start : start + frame_samples]
        sq = sum(s * s for s in chunk)
        out.append(math.sqrt(sq / frame_samples))
    return out


def _pearson_r(xs: Sequence[float], ys: Sequence[float]) -> float:
    n = min(len(xs), len(ys))
    if n < 2:
        return 0.0
    mx = sum(xs[:n]) / n
    my = sum(ys[:n]) / n
    num = 0.0
    dx2 = 0.0
    dy2 = 0.0
    for i in range(n):
        dx = xs[i] - mx
        dy = ys[i] - my
        num += dx * dy
        dx2 += dx * dx
        dy2 += dy * dy
    denom = math.sqrt(dx2 * dy2)
    if denom <= 1e-12:
        return 0.0
    return num / denom


def compute_envelope_xcorr(
    reference_clip: Sequence[int],
    target_channel: Sequence[int],
    expected_offset_s: float = 0.0,
    search_radius_s: float = 1.5,
    sample_rate: int = SAMPLE_RATE_HZ,
) -> tuple[float, float, float]:
    """Compute best envelope Pearson r, signed waveform r at best lag, and lag error in ms."""
    frame_samples = (sample_rate * FRAME_MS) // 1000
    ref_env = _frame_rms(reference_clip, frame_samples)
    tgt_env = _frame_rms(target_channel, frame_samples)
    ref_len = len(ref_env)
    if ref_len < 2 or len(tgt_env) < ref_len:
        return 0.0, 0.0, 9999.0

    expected_frame = max(0, int(round(expected_offset_s * 1000.0 / FRAME_MS)))
    radius_frames = max(1, int(round(search_radius_s * 1000.0 / FRAME_MS)))
    lo = max(0, expected_frame - radius_frames)
    hi = min(len(tgt_env) - ref_len, expected_frame + radius_frames)

    best_env_r = -1.0
    best_frame = expected_frame
    for start in range(lo, hi + 1):
        r = _pearson_r(ref_env, tgt_env[start : start + ref_len])
        if r > best_env_r:
            best_env_r = r
            best_frame = start

    # Evaluate signed zero-mean waveform correlation at best aligned lag (detects phase inversion).
    sample_offset = best_frame * frame_samples
    wave_n = min(len(reference_clip), len(target_channel) - sample_offset, sample_rate)
    if wave_n >= 16:
        ref_slice = [float(x) for x in reference_clip[:wave_n]]
        tgt_slice = [float(x) for x in target_channel[sample_offset : sample_offset + wave_n]]
        wave_r = _pearson_r(ref_slice, tgt_slice)
    else:
        wave_r = 0.0

    lag_error_ms = (best_frame - expected_frame) * float(FRAME_MS)
    return best_env_r, wave_r, lag_error_ms


def measure_clean_gap_s(
    assistant_channel: Sequence[int],
    window_start_s: float,
    window_end_s: float,
    sample_rate: int = SAMPLE_RATE_HZ,
) -> tuple[float, float]:
    """Measure longest contiguous quiet gap inside [window_start_s, window_end_s].

    Uses a dynamic comfort-noise floor estimated from the 20th-percentile frame RMS in the window.
    Returns (longest_clean_gap_s, dynamic_noise_floor_rms).
    """
    frame_samples = (sample_rate * FRAME_MS) // 1000
    s0 = max(0, int(round(window_start_s * sample_rate)))
    s1 = min(len(assistant_channel), int(round(window_end_s * sample_rate)))
    if s1 <= s0 + frame_samples:
        return 0.0, 0.0

    frames = _frame_rms(assistant_channel[s0:s1], frame_samples)
    if not frames:
        return 0.0, 0.0

    sorted_rms = sorted(frames)
    p20_idx = max(0, int(len(sorted_rms) * 0.20) - 1)
    noise_floor = max(25.0, sorted_rms[p20_idx])
    # Dynamic gate: frames within 3.5x of comfort-noise floor (and < 350 RMS) count as clean gap.
    quiet_threshold = min(350.0, max(120.0, noise_floor * 3.5))

    best_run = 0
    cur_run = 0
    for rms in frames:
        if rms <= quiet_threshold:
            cur_run += 1
            if cur_run > best_run:
                best_run = cur_run
        else:
            cur_run = 0

    return (best_run * FRAME_MS) / 1000.0, noise_floor


def measure_barge_in_stop_latency_ms(
    caller_channel: Sequence[int],
    assistant_channel: Sequence[int],
    barge_window_start_s: float,
    barge_window_end_s: float,
    sample_rate: int = SAMPLE_RATE_HZ,
) -> Optional[float]:
    """Measure ms from first caller barge-in speech frame until assistant drops to comfort noise."""
    frame_samples = (sample_rate * FRAME_MS) // 1000
    s0 = max(0, int(round(barge_window_start_s * sample_rate)))
    s1 = min(
        len(caller_channel), len(assistant_channel), int(round(barge_window_end_s * sample_rate))
    )
    if s1 <= s0 + frame_samples:
        return None

    caller_env = _frame_rms(caller_channel[s0:s1], frame_samples)
    asst_env = _frame_rms(assistant_channel[s0:s1], frame_samples)
    speech_thresh = 500.0
    quiet_thresh = 250.0

    barge_frame: Optional[int] = None
    for idx, c_rms in enumerate(caller_env):
        if c_rms >= speech_thresh and asst_env[idx] >= speech_thresh:
            barge_frame = idx
            break
    if barge_frame is None:
        return None

    # Require 5 contiguous quiet frames (100 ms) so brief syllable dips do not count as a stop.
    sustained_quiet_frames = 5
    quiet_run = 0
    for idx in range(barge_frame, len(asst_env)):
        if asst_env[idx] <= quiet_thresh:
            quiet_run += 1
            if quiet_run >= sustained_quiet_frames:
                stop_start_frame = idx - sustained_quiet_frames + 1
                return (stop_start_frame - barge_frame) * float(FRAME_MS)
        else:
            quiet_run = 0
    return (len(asst_env) - barge_frame) * float(FRAME_MS)


@dataclass(frozen=True)
class WavForensicScore:
    """Complete dual-channel WAV forensic verdict."""

    passed: bool
    duration_s: float
    envelope_xcorr_r: float
    waveform_polarity_r: float
    alignment_lag_error_ms: float
    clean_gap_s: float
    comfort_noise_floor_rms: float
    barge_in_stop_latency_ms: Optional[float]
    assistant_rms: float
    clipping_ratio: float
    failure_reasons: tuple[str, ...] = ()


def score_dual_channel_wav(
    wav_path: Path,
    reference_clip: Sequence[int],
    expected_ref_offset_s: float,
    clean_gap_window_s: tuple[float, float],
    barge_in_window_s: Optional[tuple[float, float]] = None,
    *,
    required_assistant_speech_windows_s: Sequence[tuple[float, float]] = (),
    check_swapped_channels: bool = False,
    p5_expected_min_duration_s: Optional[float] = None,
) -> WavForensicScore:
    """Score a dual-channel 8 kHz PCM WAV against SR-4 and Draft 10 §11.1 forensic gates."""
    caller, assistant, sr = read_dual_channel_wav(wav_path)
    duration_s = len(assistant) / float(sr) if sr > 0 else 0.0

    if len(assistant) == 0:
        return WavForensicScore(
            passed=False,
            duration_s=0.0,
            envelope_xcorr_r=0.0,
            waveform_polarity_r=0.0,
            alignment_lag_error_ms=9999.0,
            clean_gap_s=0.0,
            comfort_noise_floor_rms=0.0,
            barge_in_stop_latency_ms=None,
            assistant_rms=0.0,
            clipping_ratio=0.0,
            failure_reasons=("empty_audio",),
        )

    asst_rms = math.sqrt(sum(s * s for s in assistant) / len(assistant))
    clipped_samples = sum(1 for s in assistant if abs(s) >= 32760)
    clipping_ratio = clipped_samples / float(len(assistant))

    env_r, wave_r, lag_err_ms = compute_envelope_xcorr(
        reference_clip,
        assistant,
        expected_offset_s=expected_ref_offset_s,
        sample_rate=sr,
    )
    gap_s, noise_floor = measure_clean_gap_s(
        assistant,
        window_start_s=clean_gap_window_s[0],
        window_end_s=clean_gap_window_s[1],
        sample_rate=sr,
    )
    barge_ms: Optional[float] = None
    if barge_in_window_s is not None:
        barge_ms = measure_barge_in_stop_latency_ms(
            caller,
            assistant,
            barge_window_start_s=barge_in_window_s[0],
            barge_window_end_s=barge_in_window_s[1],
            sample_rate=sr,
        )

    failures: list[str] = []
    if asst_rms < MIN_SPEECH_RMS:
        failures.append("silent_channel")
    if clipping_ratio > MAX_CLIPPING_RATIO:
        failures.append("audio_clipped")
    if env_r < XCORR_MIN_THRESHOLD:
        failures.append("xcorr_below_threshold")
    if wave_r < -0.50:
        failures.append("polarity_inverted")
    if abs(lag_err_ms) > MAX_ALIGNMENT_LAG_MS:
        failures.append("timing_shift_exceeded")
    if gap_s < CLEAN_GAP_MIN_S:
        failures.append("clean_gap_too_short")
    if barge_ms is not None and barge_ms > MAX_BARGE_IN_STOP_MS:
        failures.append("barge_in_stop_too_slow")

    for idx, (win_start_s, win_end_s) in enumerate(required_assistant_speech_windows_s):
        s_idx = max(0, int(round(win_start_s * sr)))
        e_idx = min(len(assistant), int(round(win_end_s * sr)))
        seg = assistant[s_idx:e_idx]
        seg_rms = math.sqrt(sum(s * s for s in seg) / len(seg)) if seg else 0.0
        if seg_rms < MIN_SPEECH_RMS:
            failures.append(f"missing_or_silent_reply_window_{idx}")

    if check_swapped_channels:
        opp_r, _, _ = compute_envelope_xcorr(
            reference_clip,
            caller,
            expected_offset_s=expected_ref_offset_s,
            sample_rate=sr,
        )
        if env_r < XCORR_MIN_THRESHOLD or opp_r >= 0.35 or env_r < 2.0 * max(0.01, opp_r):
            failures.append("swapped_stereo_channels")

    if p5_expected_min_duration_s is not None:
        ref_start = max(0, int(round(expected_ref_offset_s * sr)))
        ref_end = min(
            len(assistant),
            ref_start + int(round((p5_expected_min_duration_s + 0.5) * sr)),
        )
        ref_frames = _frame_rms(assistant[ref_start:ref_end], FRAME_SAMPLES)
        active_s = sum(1 for r in ref_frames if r >= MIN_SPEECH_RMS) * (FRAME_MS / 1000.0)
        if active_s < p5_expected_min_duration_s:
            failures.append("p5_truncated_or_prefix_bleed")

    return WavForensicScore(
        passed=(len(failures) == 0),
        duration_s=duration_s,
        envelope_xcorr_r=env_r,
        waveform_polarity_r=wave_r,
        alignment_lag_error_ms=lag_err_ms,
        clean_gap_s=gap_s,
        comfort_noise_floor_rms=noise_floor,
        barge_in_stop_latency_ms=barge_ms,
        assistant_rms=asst_rms,
        clipping_ratio=clipping_ratio,
        failure_reasons=tuple(failures),
    )


@dataclass(frozen=True)
class SR4ControlResult:
    """Outcome of a single SR-4 synthetic forensic scorer control."""

    control_id: str
    description: str
    expected_pass: bool
    expected_failure_reason: Optional[str]
    actual_pass: bool
    control_verified: bool
    score: WavForensicScore


@dataclass(frozen=True)
class SR4ControlSuiteReport:
    """Aggregate report for all 8 SR-4 synthetic scorer controls."""

    total_controls: int
    verified_controls: int
    all_controls_verified: bool
    controls: tuple[SR4ControlResult, ...] = field(default_factory=tuple)


def _build_baseline_dual_track(
    ref_clip: array.array,
    clean_gap_s: float = 1.80,
    barge_stop_ms: float = 120.0,
) -> tuple[array.array, array.array, float, tuple[float, float], tuple[float, float]]:
    """Build a valid 8.0 s baseline dual-channel track for SR-4 control derivation."""
    lead_s = 0.50
    ref_dur_s = len(ref_clip) / float(SAMPLE_RATE_HZ)  # 2.0 s
    post_gap_speech_s = 2.50
    barge_onset_in_post_s = 0.60

    lead_noise = synthesize_comfort_noise(lead_s, seed=11)
    gap_noise = synthesize_comfort_noise(clean_gap_s, seed=22)

    # Assistant post-gap speech stops `barge_stop_ms` after caller barges in.
    asst_before_stop_s = barge_onset_in_post_s + (barge_stop_ms / 1000.0)
    asst_after_stop_s = max(0.20, post_gap_speech_s - asst_before_stop_s)
    asst_post = synthesize_speech_burst(asst_before_stop_s, seed=33, fundamental_hz=175.0)
    asst_post.extend(synthesize_comfort_noise(asst_after_stop_s, seed=44))

    assistant = array.array("h")
    assistant.extend(lead_noise)
    assistant.extend(ref_clip)
    assistant.extend(gap_noise)
    assistant.extend(asst_post)

    # Caller is comfort noise until barge-in onset inside post-gap speech.
    barge_abs_s = lead_s + ref_dur_s + clean_gap_s + barge_onset_in_post_s
    caller = synthesize_comfort_noise(barge_abs_s, seed=55)
    caller.extend(synthesize_speech_burst(1.0, seed=66, fundamental_hz=130.0))
    if len(caller) < len(assistant):
        caller.extend(
            synthesize_comfort_noise(
                (len(assistant) - len(caller)) / float(SAMPLE_RATE_HZ), seed=77
            )
        )
    else:
        caller = caller[: len(assistant)]

    gap_window = (lead_s + ref_dur_s - 0.10, lead_s + ref_dur_s + clean_gap_s + 0.10)
    barge_window = (barge_abs_s - 0.10, barge_abs_s + 1.00)
    return caller, assistant, lead_s, gap_window, barge_window


def run_all_sr4_controls(work_dir: Optional[Path] = None) -> SR4ControlSuiteReport:
    """Synthesize real 8 kHz WAVs for all 8 SR-4 controls and verify scorer discrimination."""
    cleanup_dir: Optional[tempfile.TemporaryDirectory[str]] = None
    if work_dir is None:
        cleanup_dir = tempfile.TemporaryDirectory(prefix="mira-sr4-")
        target_dir = Path(cleanup_dir.name)
    else:
        target_dir = work_dir
        target_dir.mkdir(parents=True, exist_ok=True)

    try:
        ref_clip = synthesize_speech_burst(2.0, seed=7, fundamental_hz=180.0, amplitude=12500.0)
        base_caller, base_asst, lead_s, gap_win, barge_win = _build_baseline_dual_track(ref_clip)

        # Control 1: Clean reference pass
        c1_path = write_dual_channel_wav(target_dir / "sr4_01_pass.wav", base_caller, base_asst)

        # Control 2: Unrelated mismatched signal (low envelope XCorr)
        wrong_clip = synthesize_speech_burst(2.0, seed=99, fundamental_hz=310.0, amplitude=11000.0)
        c2_asst = array.array("h", base_asst)
        start_idx = int(round(lead_s * SAMPLE_RATE_HZ))
        c2_asst[start_idx : start_idx + len(wrong_clip)] = wrong_clip
        c2_path = write_dual_channel_wav(target_dir / "sr4_02_low_xcorr.wav", base_caller, c2_asst)

        # Control 3: Phase-inverted assistant waveform
        c3_asst = array.array("h", (_clamp_pcm16(-s) for s in base_asst))
        c3_path = write_dual_channel_wav(target_dir / "sr4_03_inverted.wav", base_caller, c3_asst)

        # Control 4: Time-shifted outside alignment window (+900 ms)
        shift_samples = int(round(0.90 * SAMPLE_RATE_HZ))
        c4_asst = synthesize_comfort_noise(0.90, seed=81)
        c4_asst.extend(base_asst)
        c4_caller = synthesize_comfort_noise(0.90, seed=82)
        c4_caller.extend(base_caller)
        c4_path = write_dual_channel_wav(target_dir / "sr4_04_shifted.wav", c4_caller, c4_asst)

        # Control 5: Hard-clipped assistant audio
        c5_asst = array.array(
            "h",
            (32767 if s > 1500 else (-32767 if s < -1500 else s) for s in base_asst),
        )
        c5_path = write_dual_channel_wav(target_dir / "sr4_05_clipped.wav", base_caller, c5_asst)

        # Control 6: Silent / dead assistant channel
        c6_asst = array.array("h", [0] * len(base_asst))
        c6_path = write_dual_channel_wav(target_dir / "sr4_06_silent.wav", base_caller, c6_asst)

        # Control 7: Short clean gap (0.90 s < 1.60 s over dynamic comfort noise)
        c7_caller, c7_asst, c7_lead, c7_gap_win, c7_barge_win = _build_baseline_dual_track(
            ref_clip, clean_gap_s=0.90, barge_stop_ms=120.0
        )
        c7_path = write_dual_channel_wav(target_dir / "sr4_07_short_gap.wav", c7_caller, c7_asst)

        # Control 8: Slow barge-in stop latency (600 ms > 300 ms)
        c8_caller, c8_asst, c8_lead, c8_gap_win, c8_barge_win = _build_baseline_dual_track(
            ref_clip, clean_gap_s=1.80, barge_stop_ms=600.0
        )
        c8_path = write_dual_channel_wav(target_dir / "sr4_08_slow_barge.wav", c8_caller, c8_asst)

        specs: list[
            tuple[
                str,
                str,
                Path,
                float,
                tuple[float, float],
                tuple[float, float],
                bool,
                Optional[str],
            ]
        ] = [
            (
                "SR4_CTRL_01_PASS_CLEAN_REFERENCE",
                "Valid dual-channel WAV: XCorr >= 0.70, clean gap >= 1.6 s, barge-in <= 300 ms",
                c1_path,
                lead_s,
                gap_win,
                barge_win,
                True,
                None,
            ),
            (
                "SR4_CTRL_02_FAIL_LOW_XCORR_UNRELATED",
                "Negative control: unrelated speech clip fails envelope XCorr >= 0.70",
                c2_path,
                lead_s,
                gap_win,
                barge_win,
                False,
                "xcorr_below_threshold",
            ),
            (
                "SR4_CTRL_03_FAIL_INVERTED_POLARITY",
                "Negative control: phase-inverted assistant track caught by polarity check",
                c3_path,
                lead_s,
                gap_win,
                barge_win,
                False,
                "polarity_inverted",
            ),
            (
                "SR4_CTRL_04_FAIL_TIME_SHIFTED",
                "Negative control: +900 ms shifted audio caught by alignment lag window",
                c4_path,
                lead_s,
                (gap_win[0] + shift_samples / SAMPLE_RATE_HZ, gap_win[1] + 0.90),
                (barge_win[0] + 0.90, barge_win[1] + 0.90),
                False,
                "timing_shift_exceeded",
            ),
            (
                "SR4_CTRL_05_FAIL_CLIPPED_AUDIO",
                "Negative control: hard-clipped assistant audio caught by clipping ratio gate",
                c5_path,
                lead_s,
                gap_win,
                barge_win,
                False,
                "audio_clipped",
            ),
            (
                "SR4_CTRL_06_FAIL_SILENT_CHANNEL",
                "Negative control: silent dead assistant channel caught by RMS floor",
                c6_path,
                lead_s,
                gap_win,
                barge_win,
                False,
                "silent_channel",
            ),
            (
                "SR4_CTRL_07_FAIL_SHORT_CLEAN_GAP",
                "Negative control: 0.90 s gap over comfort noise fails >= 1.60 s clean-gap gate",
                c7_path,
                c7_lead,
                c7_gap_win,
                c7_barge_win,
                False,
                "clean_gap_too_short",
            ),
            (
                "SR4_CTRL_08_FAIL_SLOW_BARGE_IN_STOP",
                "Negative control: 600 ms barge-in stop latency fails <= 300 ms gate",
                c8_path,
                c8_lead,
                c8_gap_win,
                c8_barge_win,
                False,
                "barge_in_stop_too_slow",
            ),
        ]

        results: list[SR4ControlResult] = []
        for ctrl_id, desc, wav_p, exp_off, g_win, b_win, exp_pass, exp_reason in specs:
            score = score_dual_channel_wav(
                wav_path=wav_p,
                reference_clip=ref_clip,
                expected_ref_offset_s=exp_off,
                clean_gap_window_s=g_win,
                barge_in_window_s=b_win,
            )
            verified = score.passed == exp_pass and (
                exp_reason is None or exp_reason in score.failure_reasons
            )
            results.append(
                SR4ControlResult(
                    control_id=ctrl_id,
                    description=desc,
                    expected_pass=exp_pass,
                    expected_failure_reason=exp_reason,
                    actual_pass=score.passed,
                    control_verified=verified,
                    score=score,
                )
            )

        verified_count = sum(1 for r in results if r.control_verified)
        return SR4ControlSuiteReport(
            total_controls=len(results),
            verified_controls=verified_count,
            all_controls_verified=(verified_count == len(results)),
            controls=tuple(results),
        )
    finally:
        if cleanup_dir is not None:
            cleanup_dir.cleanup()


def run_draft10_section_11_1_controls(
    work_dir: Optional[Path] = None,
) -> SR4ControlSuiteReport:
    """Execute the EXACT 8 Draft 10 §11.1 synthetic audio scorer controls."""
    cleanup_dir: Optional[tempfile.TemporaryDirectory[str]] = None
    if work_dir is None:
        cleanup_dir = tempfile.TemporaryDirectory(prefix="mira-s11-1-")
        target_dir = Path(cleanup_dir.name)
    else:
        target_dir = Path(work_dir)
        target_dir.mkdir(parents=True, exist_ok=True)

    try:
        ref_clip = synthesize_speech_burst(2.4, seed=401, fundamental_hz=176.0)

        # 1. 1.10 s noisy pause (comfort noise pause, no false cut -> PASS)
        c1_caller, c1_asst, c1_lead, c1_gap, c1_barge = _build_baseline_dual_track(
            ref_clip, clean_gap_s=1.80, barge_stop_ms=140.0
        )
        c1_path = write_dual_channel_wav(target_dir / "s11_01_noisy_pause.wav", c1_caller, c1_asst)

        # 2. True 180 ms cut (<= 300 ms -> PASS)
        c2_caller, c2_asst, c2_lead, c2_gap, c2_barge = _build_baseline_dual_track(
            ref_clip, clean_gap_s=1.80, barge_stop_ms=180.0
        )
        c2_path = write_dual_channel_wav(
            target_dir / "s11_02_true_180ms_cut.wav", c2_caller, c2_asst
        )

        # 3. No cut > 4 s (negative -> FAIL barge_in_stop_too_slow)
        c3_caller, c3_asst, c3_lead, c3_gap, c3_barge = _build_baseline_dual_track(
            ref_clip, clean_gap_s=1.80, barge_stop_ms=900.0
        )
        c3_path = write_dual_channel_wav(target_dir / "s11_03_no_cut_gt4s.wav", c3_caller, c3_asst)

        # 4. Dead-air silence (negative -> FAIL silent_channel)
        c4_asst = array.array("h", [0]) * len(c1_asst)
        c4_path = write_dual_channel_wav(target_dir / "s11_04_dead_air.wav", c1_caller, c4_asst)

        # 5. Missing 1-of-N reply (zero post-gap reply -> FAIL missing_or_silent_reply_window_0)
        c5_asst = array.array("h", c1_asst)
        m_start = int(round((c1_gap[1] + 0.1) * SAMPLE_RATE_HZ))
        m_end = min(len(c5_asst), int(round((c1_gap[1] + 1.1) * SAMPLE_RATE_HZ)))
        for idx in range(m_start, m_end):
            c5_asst[idx] = 0
        c5_path = write_dual_channel_wav(
            target_dir / "s11_05_missing_reply.wav", c1_caller, c5_asst
        )

        # 6. Immediate new reply after cut (<= 180 ms cut + fresh speech -> PASS)
        c6_caller, c6_asst, c6_lead, c6_gap, c6_barge = _build_baseline_dual_track(
            ref_clip, clean_gap_s=1.80, barge_stop_ms=160.0
        )
        c6_path = write_dual_channel_wav(
            target_dir / "s11_06_immediate_new_reply.wav", c6_caller, c6_asst
        )

        # 7. Swapped stereo channels (ch0 <-> ch1 inverted -> FAIL swapped_stereo_channels)
        c7_path = write_dual_channel_wav(
            target_dir / "s11_07_swapped_stereo.wav", c1_asst, c1_caller
        )

        # 8. P4 -> P5 shared-prefix bleed & truncated P5 (truncate ref clip to 0.4 s -> FAIL)
        c8_asst = array.array("h", c1_asst)
        p5_cut_start = int(round((c1_lead + 0.40) * SAMPLE_RATE_HZ))
        p5_cut_end = int(round((c1_lead + 2.40) * SAMPLE_RATE_HZ))
        for idx in range(p5_cut_start, min(len(c8_asst), p5_cut_end)):
            c8_asst[idx] = 0
        c8_path = write_dual_channel_wav(target_dir / "s11_08_truncated_p5.wav", c1_caller, c8_asst)

        controls_spec = [
            (
                "S11_1_CTRL_01_NOISY_PAUSE_1_10S",
                "1.10 s noisy pause with clean gap >= 1.60 s (no false cut)",
                c1_path,
                c1_lead,
                c1_gap,
                c1_barge,
                True,
                None,
                (),
                True,
                None,
            ),
            (
                "S11_1_CTRL_02_TRUE_180MS_CUT",
                "True 180 ms barge-in cut (<= 300 ms)",
                c2_path,
                c2_lead,
                c2_gap,
                c2_barge,
                True,
                None,
                (),
                True,
                None,
            ),
            (
                "S11_1_CTRL_03_NO_CUT_GT_4S",
                "Negative control: no cut / slow stop caught by barge-in latency gate",
                c3_path,
                c3_lead,
                c3_gap,
                c3_barge,
                False,
                "barge_in_stop_too_slow",
                (),
                False,
                None,
            ),
            (
                "S11_1_CTRL_04_DEAD_AIR_SILENCE",
                "Negative control: dead-air silence caught by RMS floor",
                c4_path,
                c1_lead,
                c1_gap,
                c1_barge,
                False,
                "silent_channel",
                (),
                False,
                None,
            ),
            (
                "S11_1_CTRL_05_MISSING_1_OF_N_REPLY",
                "Negative control: missing 1-of-N assistant reply segment caught",
                c5_path,
                c1_lead,
                c1_gap,
                c1_barge,
                False,
                "missing_or_silent_reply_window_0",
                ((c1_gap[1] + 0.1, c1_gap[1] + 1.1),),
                False,
                None,
            ),
            (
                "S11_1_CTRL_06_IMMEDIATE_NEW_REPLY_AFTER_CUT",
                "Immediate new assistant reply after clean <= 180 ms barge-in cut",
                c6_path,
                c6_lead,
                c6_gap,
                c6_barge,
                True,
                None,
                (),
                True,
                None,
            ),
            (
                "S11_1_CTRL_07_SWAPPED_STEREO_CHANNELS",
                "Negative control: swapped stereo ch0/ch1 caught by ref-clip cross-channel XCorr",
                c7_path,
                c1_lead,
                c1_gap,
                c1_barge,
                False,
                "swapped_stereo_channels",
                (),
                True,
                None,
            ),
            (
                "S11_1_CTRL_08_P4_P5_PREFIX_BLEED_TRUNCATED_P5",
                "Negative control: P4->P5 shared-prefix bleed & truncated P5 warning rejected",
                c8_path,
                c1_lead,
                c1_gap,
                c1_barge,
                False,
                "p5_truncated_or_prefix_bleed",
                (),
                False,
                1.8,
            ),
        ]

        results: list[SR4ControlResult] = []
        for (
            ctrl_id,
            desc,
            wav_p,
            exp_off,
            g_win,
            b_win,
            exp_pass,
            exp_reason,
            req_wins,
            chk_swap,
            p5_min,
        ) in controls_spec:
            score = score_dual_channel_wav(
                wav_path=wav_p,
                reference_clip=ref_clip,
                expected_ref_offset_s=exp_off,
                clean_gap_window_s=g_win,
                barge_in_window_s=b_win,
                required_assistant_speech_windows_s=req_wins,
                check_swapped_channels=chk_swap,
                p5_expected_min_duration_s=p5_min,
            )
            verified = score.passed == exp_pass and (
                exp_reason is None or exp_reason in score.failure_reasons
            )
            results.append(
                SR4ControlResult(
                    control_id=ctrl_id,
                    description=desc,
                    expected_pass=exp_pass,
                    expected_failure_reason=exp_reason,
                    actual_pass=score.passed,
                    control_verified=verified,
                    score=score,
                )
            )

        verified_count = sum(1 for r in results if r.control_verified)
        return SR4ControlSuiteReport(
            total_controls=len(results),
            verified_controls=verified_count,
            all_controls_verified=(verified_count == len(results)),
            controls=tuple(results),
        )
    finally:
        if cleanup_dir is not None:
            cleanup_dir.cleanup()
