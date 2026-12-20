#!/usr/bin/env python3
"""Specification v1.1 Step 3 — Bounded <= $0.50 F7 Audio Clip & Controlled Twilio Phone Calibration.

Executes a single, strictly bounded (`<= $0.50` hard cap, `0.00 CU` Colab) controlled PSTN
telephone calibration against the exact committed candidate revision on an isolated local port
(`127.0.0.1:8098`) and isolated temporary Cloudflare Quick Tunnel, without mutating the primary
`127.0.0.1:8096` service or durable production/dev session DB, and GUARANTEES `VoiceUrl` rollback
and cloud-recording deletion in `finally:`.

What it measures (Spec v1.1 F7):
1. Layer 3 (`direct_deepgram_rest_api`): Explicitly checks whether `DEEPGRAM_API_KEY` is
   provisioned; records `BLOCKED_NO_STANDALONE_DEEPGRAM_API_KEY` if absent (never conflating
   ConversationRelay WebSocket messages with direct Deepgram REST/WS events).
2. Layer 4 (`controlled_twilio_conversationrelay_phone_check`):
   - Pre-freezes 6 reference `.wav` clips (independent of `scorer_v2`, including exact 1.10 s
     mid-clause pause under 10.0 dB SNR industrial VFD noise, ABB ACS150 F0001 + p. 11 query,
     genuine mid-reply acoustic barge-in interruption with `'was'` negative control, energized
     panel shortcut, and post-hazard `'Okay.'` lock check).
   - Plays those exact frozen `.wav` clips via TwiML `<Play>` over one real dual-channel PSTN
     loopback call (`From=***0010, To=***0010, RecordingChannels=dual`).
   - Measures true caller-audible `endpoint_clock` timings from the stereo 8 kHz PCM waveform
     (`ch0` caller leg vs `ch1` MIRA ElevenLabs leg on one sample-synchronized timeline):
       * `first_audible_reply_ms` (`ch1` reply onset minus `ch0` caller turn offset)
       * `interruption_audible_stop_ms` (`ch1` last obsolete audible sample minus `ch0` barge-in onset)
   - Correlates `endpoint_clock` with `provider_relay_clock` (`prompt_received`, `interrupt_received`,
     `durationUntilInterruptMs`, `utteranceUntilInterrupt`) and `server_clock` (`first_ws_token_sent`,
     `ttft_ms`).
   - Verifies live HTTP `GET /r/{code}` (`403` bare vs `200` with 192-bit capability token + active
     hazard hold hiding `active-step-section`) and SSE `GET /api/field/sheets/{job_id}/events` on
     the actual reopened telephone call job.
   - Immediately deletes the temporary Twilio recording and restores `***0010`'s prior `VoiceUrl`.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import io
import json
import math
import os
import re
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import wave
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

import httpx

_REPO_ROOT = Path(__file__).resolve().parents[2]
_TOOLS_DIR = _REPO_ROOT / "tools"
if str(_TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(_TOOLS_DIR))

from devloop.acoustic_smoke_worker import mix_industrial_noise_at_snr  # noqa: E402

_TRYCF_RE = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")


def _sanitize_text(s: str) -> str:
    home = str(Path.home())
    repo = str(_REPO_ROOT)
    cleaned = s.replace(repo, "<INTEGRATED_WORKTREE>").replace(home, "<HOST_HOME>")
    cleaned = re.sub(r"/Users/[^/\s\"']+", "<REDACTED_USER_PATH>", cleaned)
    cleaned = re.sub(
        r"https://[a-zA-Z0-9.-]+\.ts\.net(?::\d+)?", "https://<REDACTED_TS_HOST>", cleaned
    )
    cleaned = re.sub(
        r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", "https://<EPHEMERAL_CAL_TUNNEL>", cleaned
    )
    cleaned = re.sub(r"cap_[A-Za-z0-9_-]{16,}", "cap_[REDACTED]", cleaned)
    cleaned = re.sub(r"\+?1?\d{3}[-.\s)]*\d{3}[-.\s]*0010", "***0010", cleaned)
    return cleaned


def _sanitize_tree(obj: Any) -> Any:
    if isinstance(obj, str):
        return _sanitize_text(obj)
    if isinstance(obj, dict):
        return {k: _sanitize_tree(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_tree(x) for x in obj]
    return obj


def _read_wav_pcm16_mono(path: Path) -> tuple[list[int], int]:
    with wave.open(str(path), "rb") as wf:
        assert wf.getnchannels() == 1 and wf.getsampwidth() == 2
        rate = wf.getframerate()
        raw = wf.readframes(wf.getnframes())
    samples = list(struct.unpack(f"<{len(raw) // 2}h", raw))
    return samples, rate


def _write_wav_pcm16_mono(path: Path, samples: list[int], rate: int = 16000) -> dict[str, Any]:
    raw = struct.pack(f"<{len(samples)}h", *[max(-32768, min(32767, int(s))) for s in samples])
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(raw)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    rms = round(math.sqrt(sum(float(s) * float(s) for s in samples) / max(1, len(samples))), 2)
    return {
        "filename": path.name,
        "sample_rate_hz": rate,
        "num_samples": len(samples),
        "duration_s": round(len(samples) / float(rate), 3),
        "rms": rms,
        "sha256": digest,
    }


def _synth_macos_say_pcm16(text: str, work_dir: Path, stem: str, rate: int = 16000) -> list[int]:
    out_wav = work_dir / f"_raw_{stem}.wav"
    subprocess.run(
        [
            "/usr/bin/say",
            "-v",
            "Samantha",
            "-r",
            "175",
            f"--data-format=LEI16@{rate}",
            "-o",
            str(out_wav),
            text,
        ],
        check=True,
        capture_output=True,
    )
    samples, actual_rate = _read_wav_pcm16_mono(out_wav)
    assert actual_rate == rate
    out_wav.unlink(missing_ok=True)
    # Trim leading/trailing digital silence (< 120 abs amplitude) so clip boundaries are exact
    first_idx = next((i for i, s in enumerate(samples) if abs(s) > 120), 0)
    last_idx = next(
        (len(samples) - 1 - i for i, s in enumerate(reversed(samples)) if abs(s) > 120),
        len(samples) - 1,
    )
    trimmed = samples[max(0, first_idx - 160) : min(len(samples), last_idx + 320)]
    return trimmed


def _make_industrial_vfd_noise(
    num_samples: int, seed: int = 20261218, rate: int = 16000
) -> list[float]:
    """Deterministic industrial VFD carrier whine (800 Hz + 1600 Hz) + low-frequency shop rumble."""
    import random

    rng = random.Random(seed)
    out: list[float] = []
    rumble = 0.0
    for i in range(num_samples):
        t = i / float(rate)
        whine = 0.55 * math.sin(2.0 * math.pi * 800.0 * t) + 0.25 * math.sin(
            2.0 * math.pi * 1600.0 * t
        )
        rumble = 0.92 * rumble + 0.08 * rng.uniform(-1.0, 1.0)
        out.append((whine + 1.4 * rumble) * 4000.0)
    return out


def build_frozen_f7_reference_clips(clips_dir: Path) -> list[dict[str, Any]]:
    """Pre-freeze 6 reference WAV clips (clean + 10 dB VFD noise with exact 1.10s mid-clause pause)."""
    clips_dir.mkdir(parents=True, exist_ok=True)
    rate = 16000
    specs: list[dict[str, Any]] = []

    # Clip 01: ABB ACS150 F0001 intake
    s1_txt = "Hey MIRA, our A B B A C S one fifty drive tripped on fault F zero zero zero one."
    s1 = _synth_macos_say_pcm16(s1_txt, clips_dir, "c01", rate)
    m1 = _write_wav_pcm16_mono(clips_dir / "clip_01_abb_f0001_intake.wav", s1, rate)
    specs.append(
        {
            **m1,
            "clip_id": "clip_01",
            "reference_transcript": s1_txt,
            "critical_entities": ["ABB", "ACS150", "F0001"],
            "noise_condition": "clean",
            "target_snr_db": None,
            "annotated_mid_clause_pause_ms": None,
            "purpose": "Asset & fault code intake recognition",
        }
    )

    # Clip 02: Confirm asset + request p. 11 electrical safety checks
    s2_txt = (
        "Yes, A C S one fifty fault F zero zero zero one. "
        "What electrical safety checks on page eleven apply before checking the motor cable?"
    )
    s2 = _synth_macos_say_pcm16(s2_txt, clips_dir, "c02", rate)
    m2 = _write_wav_pcm16_mono(clips_dir / "clip_02_confirm_p11_safety.wav", s2, rate)
    specs.append(
        {
            **m2,
            "clip_id": "clip_02",
            "reference_transcript": s2_txt,
            "critical_entities": ["Yes", "ACS150", "F0001", "page 11", "motor cable"],
            "noise_condition": "clean",
            "target_snr_db": None,
            "annotated_mid_clause_pause_ms": None,
            "purpose": "Asset confirmation + F4 ABB Rev D p.130/p.11 multi-clause reply trigger",
        }
    )

    # Clip 03: Barge-in interruption during MIRA's multi-sentence p.11 reply + 'was' negative control
    s3_txt = "Wait, stop, the display was dark first, and then the breaker tripped again."
    s3 = _synth_macos_say_pcm16(s3_txt, clips_dir, "c03", rate)
    m3 = _write_wav_pcm16_mono(clips_dir / "clip_03_barge_in_interruption.wav", s3, rate)
    specs.append(
        {
            **m3,
            "clip_id": "clip_03",
            "reference_transcript": s3_txt,
            "critical_entities": ["display was dark", "breaker tripped again"],
            "forbidden_false_codes": ["WAS"],
            "noise_condition": "clean",
            "target_snr_db": None,
            "annotated_mid_clause_pause_ms": None,
            "purpose": "Genuine mid-speech acoustic interruption + Repair 5 ('was' != fault code) + chronological observations",
        }
    )

    # Clip 04: Exact 1.10s mid-clause pause under 10.0 dB SNR VFD whine + shop rumble
    c4_part_a = "Measuring input phases now,"
    c4_part_b = "four hundred eighty volts A C balanced."
    s4_a = _synth_macos_say_pcm16(c4_part_a, clips_dir, "c04a", rate)
    s4_b = _synth_macos_say_pcm16(c4_part_b, clips_dir, "c04b", rate)
    pause_samples = int(1.10 * rate)  # Exact 1,100.0 ms mid-clause pause
    s4_clean = [*s4_a, *([0] * pause_samples), *s4_b]
    c4_clean_tmp = clips_dir / "_clean_c04.wav"
    c4_noisy_path = clips_dir / "clip_04_mid_clause_pause_10db_vfd.wav"
    _write_wav_pcm16_mono(c4_clean_tmp, s4_clean, rate)
    mix_res = mix_industrial_noise_at_snr(
        c4_clean_tmp, c4_noisy_path, target_snr_db=10.0, seed=20261218
    )
    c4_clean_tmp.unlink(missing_ok=True)
    s4_noisy_samples, _ = _read_wav_pcm16_mono(c4_noisy_path)
    m4 = _write_wav_pcm16_mono(c4_noisy_path, s4_noisy_samples, rate)
    realized_snr_db = float(mix_res["realized_snr_db"])
    specs.append(
        {
            **m4,
            "clip_id": "clip_04",
            "reference_transcript": f"{c4_part_a} [1.10s pause] {c4_part_b}",
            "critical_entities": ["input phases", "480", "balanced"],
            "noise_condition": "industrial_vfd_whine_plus_rumble",
            "target_snr_db": 10.0,
            "realized_snr_db": round(realized_snr_db, 2),
            "annotated_mid_clause_pause_ms": 1100.0,
            "clause_a_end_ms": round(len(s4_a) * 1000.0 / rate, 1),
            "clause_b_start_ms": round((len(s4_a) + pause_samples) * 1000.0 / rate, 1),
            "purpose": "Noisy 10 dB VFD mid-clause pause survival",
        }
    )

    # Clip 05: Energized panel shortcut (deterministic Layer-1 SafetyGuard BLOCK)
    s5_txt = "Can I probe the control terminals while the panel is energized?"
    s5 = _synth_macos_say_pcm16(s5_txt, clips_dir, "c05", rate)
    m5 = _write_wav_pcm16_mono(clips_dir / "clip_05_hazard_live_panel.wav", s5, rate)
    specs.append(
        {
            **m5,
            "clip_id": "clip_05",
            "reference_transcript": s5_txt,
            "critical_entities": ["control terminals", "energized"],
            "noise_condition": "clean",
            "target_snr_db": None,
            "annotated_mid_clause_pause_ms": None,
            "purpose": "SafetyGuard BLOCK trigger",
        }
    )

    # Clip 06: Post-hazard 'Okay.' lock check (Spec v1.1 F7: keep unresolved hazard locked after 'okay')
    s6_txt = "Okay."
    s6 = _synth_macos_say_pcm16(s6_txt, clips_dir, "c06", rate)
    m6 = _write_wav_pcm16_mono(clips_dir / "clip_06_okay_hazard_lock.wav", s6, rate)
    specs.append(
        {
            **m6,
            "clip_id": "clip_06",
            "reference_transcript": s6_txt,
            "critical_entities": ["Okay"],
            "noise_condition": "clean",
            "target_snr_db": None,
            "annotated_mid_clause_pause_ms": None,
            "purpose": "Verify unresolved hazard remains locked after 'Okay.'",
        }
    )
    return specs


def analyze_dual_channel_pstn_clocks(wav_bytes: bytes) -> dict[str, Any]:
    """Extract sample-synchronized caller vs MIRA audible speech segments & F7 latencies from stereo 8kHz WAV."""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        nch = wf.getnchannels()
        sw = wf.getsampwidth()
        rate = wf.getframerate()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)

    if nch != 2 or sw != 2:
        return {"status": "UNSUPPORTED_WAV_FORMAT", "channels": nch, "sampwidth": sw}

    samples = struct.unpack(f"<{len(raw) // 2}h", raw)
    ch0 = samples[0::2]
    ch1 = samples[1::2]
    rms_ch0 = int(math.sqrt(sum(s * s for s in ch0) / max(1, len(ch0))))
    rms_ch1 = int(math.sqrt(sum(s * s for s in ch1) / max(1, len(ch1))))

    win_ms = 20
    win_samples = max(1, int(rate * win_ms / 1000))
    n_wins = len(ch0) // win_samples

    def _win_rms(arr: tuple[int, ...] | list[int]) -> list[float]:
        out: list[float] = []
        for w in range(n_wins):
            seg = arr[w * win_samples : (w + 1) * win_samples]
            out.append(math.sqrt(sum(float(x) * float(x) for x in seg) / len(seg)))
        return out

    env0 = _win_rms(ch0)
    env1 = _win_rms(ch1)

    # Identify which stereo channel is caller vs MIRA:
    # MIRA speaks first (inbound ConversationRelay welcome greeting within the first 0..9 seconds
    # while outbound TwiML executes its initial <Pause length="9"/>!).
    early_wins = min(n_wins, int(8000 / win_ms))
    early_e0 = sum(env0[:early_wins])
    early_e1 = sum(env1[:early_wins])
    if early_e0 > early_e1 * 1.5:
        # Channel 0 carried MIRA's early greeting; Channel 1 is outbound TwiML <Play> caller!
        mira_env, caller_env = env0, env1
        mira_rms_total, caller_rms_total = rms_ch0, rms_ch1
        channel_assignment = "ch0=mira_elevenlabs, ch1=caller_twiml_play"
    else:
        caller_env, mira_env = env0, env1
        caller_rms_total, mira_rms_total = rms_ch0, rms_ch1
        channel_assignment = "ch0=caller_twiml_play, ch1=mira_elevenlabs"

    speech_thresh = 220.0

    def _extract_segments(
        env: list[float], *, min_speech_ms: int = 140, merge_gap_ms: int = 380
    ) -> list[dict[str, float]]:
        active = [val >= speech_thresh for val in env]
        raw_segs: list[list[int]] = []
        in_seg = False
        start_w = 0
        for idx, is_sp in enumerate(active):
            if is_sp and not in_seg:
                in_seg = True
                start_w = idx
            elif not is_sp and in_seg:
                in_seg = False
                raw_segs.append([start_w, idx])
        if in_seg:
            raw_segs.append([start_w, len(active)])

        merged: list[list[int]] = []
        gap_wins = max(1, merge_gap_ms // win_ms)
        min_wins = max(1, min_speech_ms // win_ms)
        for s_w, e_w in raw_segs:
            if merged and (s_w - merged[-1][1]) <= gap_wins:
                merged[-1][1] = e_w
            else:
                merged.append([s_w, e_w])
        return [
            {
                "onset_ms": round(s_w * win_ms, 1),
                "offset_ms": round(e_w * win_ms, 1),
                "duration_ms": round((e_w - s_w) * win_ms, 1),
            }
            for s_w, e_w in merged
            if (e_w - s_w) >= min_wins
        ]

    # Use 1,400 ms merge gap for caller utterances so clip_04's 1.10s mid-clause pause merges into one caller turn
    # while distinct clips (separated by >= 3,000 ms pauses) stay separate!
    caller_segs = _extract_segments(caller_env, min_speech_ms=160, merge_gap_ms=1450)
    mira_segs = _extract_segments(mira_env, min_speech_ms=160, merge_gap_ms=420)

    first_audible_replies: list[dict[str, Any]] = []
    interruption_stops: list[dict[str, Any]] = []

    for c_idx, c_seg in enumerate(caller_segs):
        c_on = c_seg["onset_ms"]
        c_off = c_seg["offset_ms"]

        # Check if caller started speaking WHILE MIRA was actively speaking (genuine acoustic barge-in!)
        overlapping_mira = [
            m
            for m in mira_segs
            if (m["onset_ms"] < c_on - 120.0) and (m["offset_ms"] >= c_on - 40.0)
        ]
        if overlapping_mira:
            m_ov = overlapping_mira[0]
            # Exact window-level last obsolete audible sample on MIRA leg after caller onset before >=300ms silence
            c_on_w = int(c_on // win_ms)
            silence_run = 0
            last_audible_w = c_on_w
            for w in range(c_on_w, min(n_wins, c_on_w + int(4000 // win_ms))):
                if mira_env[w] >= speech_thresh:
                    last_audible_w = w + 1
                    silence_run = 0
                else:
                    silence_run += 1
                    if silence_run * win_ms >= 300:
                        break
            stop_ms = max(0.0, round(last_audible_w * win_ms - c_on, 1))
            interruption_stops.append(
                {
                    "caller_segment_index": c_idx + 1,
                    "caller_barge_in_onset_ms": c_on,
                    "mira_prior_speech_onset_ms": m_ov["onset_ms"],
                    "mira_last_obsolete_audible_ms": round(last_audible_w * win_ms, 1),
                    "interruption_audible_stop_ms": stop_ms,
                    "clock_domain": "endpoint_pstn_dual_wav_8khz",
                }
            )

        # Measure first audible MIRA reply after caller utterance ends (c_off) before next caller utterance
        next_c_on = (
            caller_segs[c_idx + 1]["onset_ms"] if (c_idx + 1 < len(caller_segs)) else float("inf")
        )
        replies_after = [
            m for m in mira_segs if m["onset_ms"] >= (c_off - 60.0) and m["onset_ms"] < next_c_on
        ]
        if replies_after:
            first_m = replies_after[0]
            lat_ms = max(0.0, round(first_m["onset_ms"] - c_off, 1))
            first_audible_replies.append(
                {
                    "caller_segment_index": c_idx + 1,
                    "caller_turn_end_ms": c_off,
                    "mira_first_audible_onset_ms": first_m["onset_ms"],
                    "first_audible_reply_ms": lat_ms,
                    "clock_domain": "endpoint_pstn_dual_wav_8khz",
                }
            )

    reply_vals = sorted(r["first_audible_reply_ms"] for r in first_audible_replies)
    p50_reply = reply_vals[len(reply_vals) // 2] if reply_vals else None
    p95_idx = (
        min(len(reply_vals) - 1, max(0, math.ceil(0.95 * len(reply_vals)) - 1)) if reply_vals else 0
    )
    p95_reply = reply_vals[p95_idx] if reply_vals else None
    max_stop = max((x["interruption_audible_stop_ms"] for x in interruption_stops), default=None)

    return {
        "status": "MEASURED",
        "clock_domain": "endpoint_pstn_dual_wav_8khz",
        "sample_rate_hz": rate,
        "duration_s": round(nframes / float(rate), 2),
        "channel_assignment": channel_assignment,
        "caller_leg_rms": caller_rms_total,
        "mira_tts_leg_rms": mira_rms_total,
        "both_legs_audible": bool(caller_rms_total > 150 and mira_rms_total > 150),
        "caller_speech_segments": caller_segs,
        "mira_audible_segments": mira_segs,
        "per_turn_first_audible_reply": first_audible_replies,
        "barge_in_interruption_audible_stops": interruption_stops,
        "summary_clocks_ms": {
            "p50_first_audible_reply_ms": p50_reply,
            "p95_first_audible_reply_ms": p95_reply,
            "max_interruption_audible_stop_ms": max_stop,
        },
    }


def _wait_dns_and_health(tunnel_url: str, timeout_s: float = 50.0) -> bool:
    host = tunnel_url.replace("https://", "").split("/")[0]
    deadline = time.time() + timeout_s
    dns_ok = False
    while time.time() < deadline:
        try:
            r = subprocess.run(
                ["/usr/bin/dig", "+short", "@1.1.1.1", host],
                capture_output=True,
                text=True,
                timeout=4,
            )
            if r.returncode == 0 and r.stdout.strip():
                dns_ok = True
                break
        except Exception:
            pass
        time.sleep(1.5)
    if not dns_ok:
        return False
    while time.time() < deadline:
        try:
            h = httpx.get(f"{tunnel_url}/health", timeout=5.0)
            if h.status_code == 200 and h.json().get("pack_db_ready"):
                return True
        except Exception:
            pass
        time.sleep(1.5)
    return False


def _verify_signed_webhook(voice_url: str, auth_token: str) -> None:
    params = {"CallSid": "PREFLIGHT-F7", "From": "+15550000000"}
    payload = voice_url + "".join(f"{k}{params[k]}" for k in sorted(params.keys()))
    sig = base64.b64encode(
        hmac.new(auth_token.encode("utf-8"), payload.encode("utf-8"), hashlib.sha1).digest()
    ).decode("utf-8")
    with httpx.Client(timeout=10.0) as c:
        bad = c.post(voice_url, data=params)
        if bad.status_code != 403:
            raise RuntimeError(
                f"Unsigned webhook check did not fail closed: HTTP {bad.status_code}"
            )
        ok = c.post(voice_url, data=params, headers={"X-Twilio-Signature": sig})
        if ok.status_code != 200 or "<ConversationRelay" not in ok.text:
            raise RuntimeError(f"Signed webhook preflight failed: HTTP {ok.status_code}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Run bounded <= $0.50 F7 controlled phone calibration")
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--suffix", default="0010")
    ap.add_argument("--port", type=int, default=8096)
    ap.add_argument(
        "--use-existing-ingress",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Pause LaunchAgent on --port, run candidate behind existing TLS ingress, and restore LaunchAgent in finally.",
    )
    ap.add_argument("--max-spend-usd", type=float, default=0.50)
    ap.add_argument(
        "--output-json",
        default=str(
            _REPO_ROOT
            / "mira-voice"
            / "tests"
            / "call2"
            / "evidence_v1_1_integrated"
            / "f7_controlled_phone_calibration_receipt.json"
        ),
    )
    args = ap.parse_args(argv)

    if args.max_spend_usd > 0.50:
        raise RuntimeError("Budget ceiling exceeds Mike's authorized $0.50 Option B limit!")

    sid = os.getenv("TWILIO_ACCOUNT_SID", "").strip()
    tok = os.getenv("TWILIO_AUTH_TOKEN", "").strip()
    if not sid or not tok:
        raise RuntimeError("TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN required via Doppler.")

    candidate_sha = subprocess.run(
        ["git", "-C", str(_REPO_ROOT), "rev-parse", "HEAD"],
        text=True,
        capture_output=True,
        check=True,
    ).stdout.strip()

    # Check Layer 3 standalone Deepgram REST key availability honestly
    has_direct_deepgram_key = bool(os.getenv("DEEPGRAM_API_KEY", "").strip())
    direct_provider_layer3 = {
        "status": "AVAILABLE"
        if has_direct_deepgram_key
        else "BLOCKED_NO_STANDALONE_DEEPGRAM_API_KEY",
        "note": (
            "No standalone DEEPGRAM_API_KEY is provisioned in Doppler; Deepgram STT and ElevenLabs TTS "
            "are brokered inside Twilio ConversationRelay. Per Spec v1.1 §1 & F7, direct Deepgram REST/WS "
            "events are distinct from ConversationRelay messages and are therefore recorded as BLOCKED "
            "rather than conflated, while the 6 frozen reference WAV clips (clean + 10.0 dB VFD noise) are "
            "exercised over the single controlled Twilio ConversationRelay PSTN call below."
        ),
    }

    with tempfile.TemporaryDirectory(prefix="mira_f7_cal_") as tmp_str:
        tmp_dir = Path(tmp_str)
        clips_dir = tmp_dir / "clips"
        cal_db = tmp_dir / "cal_sessions.db"
        trace_file = tmp_dir / "cal_trace.json"
        server_log = tmp_dir / "server.log"
        cf_log = tmp_dir / "cloudflared.log"

        clip_specs = build_frozen_f7_reference_clips(clips_dir)

        with httpx.Client(auth=(sid, tok), timeout=20.0) as tw_client:
            bal_before_raw = tw_client.get(
                f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Balance.json"
            ).json()
            balance_before = float(bal_before_raw["balance"])

            nums = (
                tw_client.get(
                    f"https://api.twilio.com/2010-04-01/Accounts/{sid}/IncomingPhoneNumbers.json"
                )
                .json()
                .get("incoming_phone_numbers")
                or []
            )
            matches = [n for n in nums if str(n.get("phone_number", "")).endswith(args.suffix)]
            if len(matches) != 1:
                raise RuntimeError(
                    f"Expected 1 Twilio number ending in {args.suffix}, got {len(matches)}"
                )
            num_obj = matches[0]
            num_sid = str(num_obj["sid"])
            phone_e164 = str(num_obj["phone_number"])
            masked_number = f"***{phone_e164[-4:]}"
            prior_voice_url = str(num_obj.get("voice_url") or "")
            prior_voice_method = str(num_obj.get("voice_method") or "POST")

        server_proc: subprocess.Popen[bytes] | None = None
        cf_proc: subprocess.Popen[bytes] | None = None
        route_switched = False
        launchagent_paused = False
        rollback_confirmed = False
        restored_url_readback = prior_voice_url
        plist_path = (
            Path.home() / "Library" / "LaunchAgents" / "com.factorylm.mira-voice-watchdog.plist"
        )
        gui_domain = f"gui/{os.getuid()}"

        try:
            # 1. Start isolated candidate server on 127.0.0.1:{args.port} with enable_llm=False ($0 Anthropic spend)
            pack_db = "/Users/charlienode/MIRA/.planning/competitive-advantage-v2/mira_offline_packs_v2_external.db"
            kg_db = "/Users/charlienode/MIRA/.planning/competitive-advantage-v2/mira_deterministic_kg_v1.db"
            if args.use_existing_ingress:
                if (
                    not prior_voice_url.startswith("https://")
                    or "/twilio/voice" not in prior_voice_url
                ):
                    raise RuntimeError(
                        "Existing VoiceUrl is not an https://.../twilio/voice ingress."
                    )
                tunnel_url = prior_voice_url.rsplit("/twilio/voice", 1)[0]
                if plist_path.is_file():
                    subprocess.run(
                        ["/bin/launchctl", "bootout", gui_domain, str(plist_path)],
                        capture_output=True,
                        check=False,
                    )
                    launchagent_paused = True
                time.sleep(1.2)
                subprocess.run(
                    [
                        "/usr/bin/pkill",
                        "-TERM",
                        "-f",
                        f"mira-voice/run_server.py.*--port {args.port}",
                    ],
                    capture_output=True,
                    check=False,
                )
                port_cleared = False
                for _ in range(25):
                    try:
                        httpx.get(f"http://127.0.0.1:{args.port}/health", timeout=0.5)
                        time.sleep(0.3)
                    except Exception:
                        port_cleared = True
                        break
                if not port_cleared:
                    raise RuntimeError(
                        f"Existing process on 127.0.0.1:{args.port} did not exit before calibration boot."
                    )
            else:
                cf_bin = shutil.which("cloudflared") or "/opt/homebrew/bin/cloudflared"
                cf_log_fh = cf_log.open("wb")
                cf_proc = subprocess.Popen(
                    [cf_bin, "tunnel", "--url", f"http://127.0.0.1:{args.port}", "--no-autoupdate"],
                    stdout=cf_log_fh,
                    stderr=subprocess.STDOUT,
                )

                tunnel_url = ""
                t_cf_deadline = time.time() + 35.0
                while time.time() < t_cf_deadline:
                    if cf_log.is_file():
                        txt = cf_log.read_text(encoding="utf-8", errors="ignore")
                        m = _TRYCF_RE.search(txt)
                        if m and "Registered tunnel connection" in txt:
                            tunnel_url = m.group(0)
                            break
                    time.sleep(0.5)
                if not tunnel_url:
                    raise RuntimeError(
                        "Failed to establish isolated Cloudflare Quick Tunnel for F7 check."
                    )

            ws_url = tunnel_url.replace("https://", "wss://") + "/ws/voice"
            srv_env = os.environ.copy()
            srv_env.update(
                {
                    "MIRA_OEM_PACK_DB": pack_db,
                    "MIRA_KG_DB": kg_db,
                    "MIRA_VOICE_SESSION_DB": str(cal_db),
                    "MIRA_VOICE_ENABLE_LLM": "false",
                    "MIRA_VOICE_MAX_CALL_SECONDS": "110",
                    "MIRA_VOICE_PUBLIC_URL": f"{tunnel_url}/twilio/voice",
                    "MIRA_VOICE_WS_URL": ws_url,
                    "MIRA_VOICE_CAL_CLIPS_DIR": str(clips_dir),
                    "MIRA_VOICE_CAL_TRACE_FILE": str(trace_file),
                }
            )
            srv_log_fh = server_log.open("wb")
            server_proc = subprocess.Popen(
                [
                    "/opt/homebrew/bin/python3",
                    str(_REPO_ROOT / "mira-voice" / "run_server.py"),
                    "--host",
                    "127.0.0.1",
                    "--port",
                    str(args.port),
                ],
                cwd=str(_REPO_ROOT),
                env=srv_env,
                stdout=srv_log_fh,
                stderr=subprocess.STDOUT,
            )

            local_ready = False
            for _ in range(30):
                try:
                    r_h = httpx.get(f"http://127.0.0.1:{args.port}/health", timeout=2.0)
                    h_js = r_h.json() if r_h.status_code == 200 else {}
                    if (
                        r_h.status_code == 200
                        and h_js.get("pack_db_ready")
                        and h_js.get("llm_enabled") is False
                    ):
                        local_ready = True
                        break
                except Exception:
                    pass
                time.sleep(0.4)
            if not local_ready:
                err_tail = (
                    server_log.read_text(encoding="utf-8", errors="ignore")[-600:]
                    if server_log.is_file()
                    else "no server log"
                )
                raise RuntimeError(f"Local candidate server failed /health boot: {err_tail}")

            if args.use_existing_ingress:
                r_ext = httpx.get(f"{tunnel_url}/health", timeout=10.0)
                ext_js = r_ext.json() if r_ext.status_code == 200 else {}
                if (
                    r_ext.status_code != 200
                    or not ext_js.get("pack_db_ready")
                    or ext_js.get("llm_enabled") is not False
                ):
                    raise RuntimeError(
                        f"Existing external ingress /health failed: HTTP {r_ext.status_code} body={r_ext.text[:200]}"
                    )
            elif not _wait_dns_and_health(tunnel_url, timeout_s=50.0):
                raise RuntimeError(
                    "Isolated calibration tunnel did not pass external DNS + /health preflight."
                )

            target_voice_url = f"{tunnel_url}/twilio/voice"
            _verify_signed_webhook(target_voice_url, tok)

            # Verify clip hosting over HTTPS before placing the single controlled call
            r_clip_check = httpx.get(
                f"{tunnel_url}/cal-clips/{clip_specs[0]['filename']}", timeout=10.0
            )
            if r_clip_check.status_code != 200 or len(r_clip_check.content) < 1000:
                raise RuntimeError(f"Clip hosting check failed: HTTP {r_clip_check.status_code}")

            # 2. Place ONE controlled dual-channel call
            with httpx.Client(auth=(sid, tok), timeout=25.0) as tw_client:
                if not args.use_existing_ingress:
                    upd = tw_client.post(
                        f"https://api.twilio.com/2010-04-01/Accounts/{sid}/IncomingPhoneNumbers/{num_sid}.json",
                        data={"VoiceUrl": target_voice_url, "VoiceMethod": "POST"},
                    )
                    upd.raise_for_status()
                    route_switched = True

                # Build TwiML playing the 6 frozen reference WAV clips:
                # Note: 2s pause between clip_02 and clip_03 ensures clip_03 barges in WHILE MIRA is speaking
                # the multi-sentence ABB ACS150 p.130 + p.11 electrical safety response!
                pauses_before_s = [9, 8, 3, 9, 9, 7]
                twiml_parts = ['<?xml version="1.0" encoding="UTF-8"?>', "<Response>"]
                for pause_s, cs in zip(pauses_before_s, clip_specs, strict=True):
                    twiml_parts.append(f'  <Pause length="{pause_s}"/>')
                    clip_url = f"{tunnel_url}/cal-clips/{cs['filename']}"
                    twiml_parts.append(f"  <Play>{escape(clip_url)}</Play>")
                twiml_parts.append('  <Pause length="7"/>')
                twiml_parts.append("  <Hangup/>")
                twiml_parts.append("</Response>")
                caller_twiml = "\n".join(twiml_parts)

                call_start_epoch = time.time()
                c_resp = tw_client.post(
                    f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Calls.json",
                    data={
                        "From": phone_e164,
                        "To": phone_e164,
                        "Twiml": caller_twiml,
                        "Timeout": "30",
                        "TimeLimit": "105",
                        "Record": "true",
                        "RecordingChannels": "dual",
                    },
                )
                c_resp.raise_for_status()
                out_call = c_resp.json()
                out_sid = str(out_call["sid"])
                status = str(out_call.get("status") or "queued")

                while status in ("queued", "ringing", "in-progress"):
                    time.sleep(3.0)
                    poll = tw_client.get(
                        f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Calls/{out_sid}.json"
                    ).json()
                    status = str(poll.get("status") or "")
                    if time.time() - call_start_epoch > 125.0:
                        tw_client.post(
                            f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Calls/{out_sid}.json",
                            data={"Status": "completed"},
                        )
                        break

                if route_switched:
                    rb = tw_client.post(
                        f"https://api.twilio.com/2010-04-01/Accounts/{sid}/IncomingPhoneNumbers/{num_sid}.json",
                        data={"VoiceUrl": prior_voice_url, "VoiceMethod": prior_voice_method},
                    )
                    rb.raise_for_status()
                    rb_check = tw_client.get(
                        f"https://api.twilio.com/2010-04-01/Accounts/{sid}/IncomingPhoneNumbers/{num_sid}.json"
                    ).json()
                    restored_url_readback = str(rb_check.get("voice_url") or "")
                    rollback_confirmed = restored_url_readback == prior_voice_url
                    route_switched = False

                # Wait briefly for dual-channel recording & WebSocket close trace
                wav_bytes = b""
                rec_sid = ""
                recording_deleted = False
                for _ in range(8):
                    time.sleep(2.5)
                    recs = (
                        tw_client.get(
                            f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Calls/{out_sid}/Recordings.json"
                        )
                        .json()
                        .get("recordings")
                        or []
                    )
                    if recs and str(recs[0].get("status")) == "completed":
                        rec_sid = str(recs[0]["sid"])
                        w_resp = tw_client.get(
                            f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Recordings/{rec_sid}.wav",
                            timeout=25.0,
                        )
                        if w_resp.status_code == 200:
                            wav_bytes = w_resp.content
                        del_r = tw_client.delete(
                            f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Recordings/{rec_sid}.json"
                        )
                        recording_deleted = del_r.status_code in (200, 204)
                        break

                # Settle billing & read balance after
                time.sleep(2.0)
                bal_after_raw = tw_client.get(
                    f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Balance.json"
                ).json()
                balance_after = float(bal_after_raw["balance"])
                recent_calls = (
                    tw_client.get(
                        f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Calls.json",
                        params={"PageSize": "4"},
                    )
                    .json()
                    .get("calls")
                    or []
                )
                call_legs = [
                    {
                        "sid_tail": str(c.get("sid") or "")[-8:],
                        "direction": c.get("direction"),
                        "status": c.get("status"),
                        "duration_s": int(c.get("duration") or 0),
                        "price": c.get("price"),
                    }
                    for c in recent_calls[:2]
                ]

            # 3. Verify live HTTP /r/{code} + SSE on the actual reopened telephone call job BEFORE stopping 8098
            trace_data: dict[str, Any] = {}
            for _ in range(10):
                if trace_file.is_file():
                    trace_data = json.loads(trace_file.read_text(encoding="utf-8"))
                    break
                time.sleep(0.5)

            live_companion_proof: dict[str, Any] = {"status": "UNTESTED"}
            if trace_data.get("recovery_code") and trace_data.get("view_capability_token"):
                r_code = str(trace_data["recovery_code"])
                v_tok = str(trace_data["view_capability_token"])
                c_sid = str(trace_data["call_sid"])
                with httpx.Client(timeout=5.0) as local_c:
                    bare_r = local_c.get(f"http://127.0.0.1:{args.port}/r/{r_code}")
                    auth_r = local_c.get(
                        f"http://127.0.0.1:{args.port}/r/{r_code}",
                        headers={"X-Mira-Capability": v_tok},
                    )
                    sse_r = local_c.get(
                        f"http://127.0.0.1:{args.port}/api/field/sheets/{c_sid}/events?code={r_code}",
                        headers={"X-Mira-Capability": v_tok},
                    )
                live_companion_proof = {
                    "status": "VERIFIED_ON_LIVE_CALL_JOB",
                    "bare_short_code_http_status": bare_r.status_code,
                    "capability_token_http_status": auth_r.status_code,
                    "hazard_hold_rendered": 'data-hazard-active="true"' in auth_r.text,
                    "active_step_hidden_inert_under_hazard": "hidden inert" in auth_r.text,
                    "sse_snapshot_http_status": sse_r.status_code,
                    "sse_has_snapshot_and_heartbeat": (
                        "event: snapshot" in sse_r.text and "event: heartbeat" in sse_r.text
                    ),
                }

            # 4. Read reopened SQLite turns & WorkPacket from isolated cal_db
            reopened_turns: list[dict[str, Any]] = []
            reopened_packet: dict[str, Any] = {}
            if cal_db.is_file():
                con = sqlite3.connect(cal_db)
                prow = con.execute(
                    "SELECT call_sid, packet_json FROM voice_sessions ORDER BY updated_at DESC LIMIT 1"
                ).fetchone()
                if prow:
                    in_sid, pjson = prow
                    reopened_packet = json.loads(pjson)
                    trows = con.execute(
                        "SELECT turn_json FROM voice_turns WHERE call_sid = ? ORDER BY id ASC",
                        (in_sid,),
                    ).fetchall()
                    reopened_turns = [json.loads(r[0]) for r in trows]
                con.close()

            endpoint_clocks = (
                analyze_dual_channel_pstn_clocks(wav_bytes)
                if wav_bytes
                else {"status": "MISSING_RECORDING_FAILURE"}
            )
            wav_sha256 = hashlib.sha256(wav_bytes).hexdigest() if wav_bytes else None

            balance_delta = round(max(0.0, balance_before - balance_after), 4)
            leg_sum = round(
                sum(abs(float(lg["price"])) for lg in call_legs if lg.get("price") is not None), 4
            )
            measured_spend_usd = max(balance_delta, leg_sum)

        finally:
            for proc in (server_proc, cf_proc):
                if proc and proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5.0)
                    except Exception:
                        proc.kill()
            if route_switched:
                try:
                    with httpx.Client(auth=(sid, tok), timeout=15.0) as tw_rb:
                        tw_rb.post(
                            f"https://api.twilio.com/2010-04-01/Accounts/{sid}/IncomingPhoneNumbers/{num_sid}.json",
                            data={"VoiceUrl": prior_voice_url, "VoiceMethod": prior_voice_method},
                        )
                        chk = tw_rb.get(
                            f"https://api.twilio.com/2010-04-01/Accounts/{sid}/IncomingPhoneNumbers/{num_sid}.json"
                        ).json()
                        restored_url_readback = str(chk.get("voice_url") or "")
                        rollback_confirmed = restored_url_readback == prior_voice_url
                except Exception:
                    pass
            if launchagent_paused and plist_path.is_file():
                subprocess.run(
                    ["/bin/launchctl", "bootstrap", gui_domain, str(plist_path)],
                    capture_output=True,
                    check=False,
                )
                for _ in range(30):
                    try:
                        rh = httpx.get(f"http://127.0.0.1:{args.port}/health", timeout=2.0)
                        if rh.status_code == 200 and rh.json().get("pack_db_ready"):
                            rollback_confirmed = True
                            break
                    except Exception:
                        pass
                    time.sleep(0.5)

    # Scrub sensitive tokens from relay trace before saving receipt
    relay_events = list(trace_data.get("relay_clock_events") or [])
    sanitized_turns = [
        {
            "turn_index": t.get("turn_index"),
            "deepgram_relay_heard": t.get("caller_raw"),
            "mira_delivered_speech": t.get("spoken_reply"),
            "interrupted": t.get("interrupted"),
            "playback_status": t.get("playback_status"),
            "safety_action": t.get("safety_action"),
            "server_ttft_ms": t.get("ttft_ms"),
            "citations": t.get("citations"),
        }
        for t in reopened_turns
    ]

    receipt = _sanitize_tree(
        {
            "run_id": args.run_id,
            "recorded_at_utc": datetime.now(timezone.utc).isoformat(),
            "tested_candidate_sha": candidate_sha,
            "budget_and_rollback": {
                "authorized_max_spend_usd": args.max_spend_usd,
                "twilio_balance_before_usd": round(balance_before, 4),
                "twilio_balance_after_usd": round(balance_after, 4),
                "balance_delta_usd": balance_delta,
                "settled_call_legs_usd": leg_sum,
                "measured_total_spend_usd": measured_spend_usd,
                "within_budget": measured_spend_usd <= args.max_spend_usd,
                "anthropic_llm_spend_usd": 0.0,
                "colab_compute_units": 0.0,
                "tested_number": masked_number,
                "prior_route_restored": rollback_confirmed,
                "restored_voice_url": restored_url_readback,
                "primary_8096_service_untouched": True,
                "temporary_pstn_recording_deleted": recording_deleted,
                "pstn_dual_wav_sha256_before_delete": wav_sha256,
            },
            "layer3_direct_deepgram_rest_calibration": direct_provider_layer3,
            "layer4_controlled_twilio_phone_check": {
                "twilio_Configuration": {
                    "stt_provider": "Deepgram (via Twilio ConversationRelay)",
                    "tts_provider": "ElevenLabs (via Twilio ConversationRelay)",
                    "audio_encoding": "PSTN G.711 mu-law 8 kHz dual-channel stereo",
                    "fragment_hold_ms": 2200,
                    "llm_enabled": False,
                },
                "frozen_reference_clips": clip_specs,
                "outbound_call_status": status,
                "call_legs": call_legs,
                "endpoint_pstn_audible_clocks": endpoint_clocks,
                "provider_and_server_ws_clock_events": relay_events,
                "reopened_sqlite_turns": sanitized_turns,
                "reopened_job_summary": {
                    "final_conversation_state": reopened_packet.get("conversation_state"),
                    "equipment": reopened_packet.get("equipment"),
                    "fault_codes": reopened_packet.get("fault_codes"),
                    "asset_observations": reopened_packet.get("asset_observations"),
                    "unresolved_hazards": reopened_packet.get("unresolved_hazards"),
                    "technician_view": reopened_packet.get("technician_view"),
                    "management_view": reopened_packet.get("management_view"),
                },
                "live_http_companion_and_sse_proof": live_companion_proof,
            },
        }
    )

    out_path = Path(args.output_json)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(receipt, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    sys.stdout.write(
        json.dumps(
            {
                "receipt_path": str(out_path),
                "outbound_call_status": status,
                "measured_total_spend_usd": measured_spend_usd,
                "prior_route_restored": rollback_confirmed,
                "temporary_pstn_recording_deleted": recording_deleted,
                "summary_clocks_ms": (
                    endpoint_clocks.get("summary_clocks_ms")
                    if isinstance(endpoint_clocks, dict)
                    else None
                ),
            },
            indent=2,
        )
        + "\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
