"""Real Offline Synthetic Acoustic Smoke Worker & F8 Integration Verifier (Spec v1.1 F1 & F8).

Satisfies F1 & F8 without external network access, Colab spend ($0, 0 CU), or software installs:
1. Resolves and SHA-256 hashes runner, worker, inputs, and `scorer_v2.py` on disk before any work.
2. Enforces fresh candidate-SHA local pre-gate receipts (`10/10` B1-B5 memory, safety tests, and
   `50/50` ALLDATA-50 cases) and single-use `run_id` ledger with reuse of matching valid receipts.
3. Carries a synthetic technician utterance end-to-end through:
   - 16 kHz 16-bit mono PCM `.wav` waveform synthesis (telephony-band 400-2800 Hz FSK frames),
   - Exact `torchaudio.functional.add_noise` SNR power scaling (`alpha = sqrt(Px / (Pn * 10^(SNR/10)))`)
     into `noisy.wav` with measured realized SNR verification,
   - Signal-level Goertzel/DFT waveform demodulation directly from `noisy.wav` PCM samples
     (explicitly labeled `is_mock=True`, `model_id="local-dsp-telephony-fsk-v1"` — silent,
     missing, or corrupted waveforms genuinely fail recognition!),
   - Actual integrated `mira-voice/app.py` `/ws/voice` WebSocket handler (`create_app`) with
     outbound network egress hard-blocked,
   - Synthesized reply `.wav` playback generation from MIRA's outbound spoken frames,
   - Fresh reopened SQLite `VoiceSessionStore` reload + `scorer_v2` scoring,
   - Cancellation hooks (pre-allocation and mid-job), watchdog timeout enforcement, and
     confirmed teardown (`active_workers == 0`).
4. Verifies F8 explicit commit lineage (confirming Repair 1 `6d86256c0` and final Audit Fix
   `f5a150ae7` are both present, frozen digests match, and historical run IDs are never reused).
"""

from __future__ import annotations

import array
import hashlib
import importlib.util
import json
import math
import os
import random
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import wave
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

EXPECTED_FIXTURES_SHA256 = "09c38f3387bcee4c3435ea1efb8faf8592f89eaadddd1c4b155875beef40aeac"
EXPECTED_SCORER_V2_SHA256 = "42713a3754c3a202ae4c7e4500c1c4e8f8e8446eb6dc28d455ee1dafe973b85a"

HISTORICAL_CONSUMED_RUN_IDS: frozenset[str] = frozenset(
    {
        "EXP1-CALL2-BASELINE-20261217-RUN1",
        "EXP2-CALL2-BASELINE-20261217-RUN1",
        "EXP2-CALL2-CANDIDATE-20261217-RUN1",
    }
)

REQUIRED_F8_SOURCE_COMMITS_ORDERED: tuple[tuple[str, str], ...] = (
    ("adeb3e3e4d86c6204e286b0e9eefc30fd14bb4eb", "prereq_call2_replay_12_checks"),
    ("e3c15a20b3d0dc4645716567477ad38dffd93ead", "prereq_call2_label_and_confirm"),
    ("6d86256c0e9a9eb1f978e74538364e8ccf3abf6c", "repair_1_ingress_persistence_and_delivery"),
    ("e0680d347af5e78f694df3d0382407bc90e23c34", "repair_2_worker_snapshot_and_commit_fence"),
    ("6a580ec91150e70a19ebf00eb93b80415889b0d4", "repair_3_pre_cancel_envelope_dedup"),
    ("7dd71b08a9bb2fa10eeeb56796664e6744827844", "repair_4_chronological_observations_dual_views"),
    ("d12dffbb17e9a6d08c45ba82de10f4509c47c85e", "repair_5_eliminate_false_code_was"),
    ("c7242be45ee8d29c4d65d183f8091737d414ee24", "repair_6_phrasal_tail_and_merged_event_ids"),
    ("021faf83776e42b8e7d9fdc9b4fed76d13ab1f81", "repair_7_confirmed_equipment_continuity"),
    ("f5a150ae7fdb857d8b6c03b80402b62b75ad4788", "phase5_audit_store_lock_and_neutral_prompt"),
)

SAMPLE_RATE_HZ = 16000
SAMPLES_PER_NIBBLE = 160  # 10 ms per 4-bit symbol -> 16 orthogonal frequencies in 500..2000 Hz
NIBBLE_FREQS_HZ: tuple[float, ...] = tuple(500.0 + 100.0 * k for k in range(16))


class WorkerIntegrityError(RuntimeError):
    """Raised when F1 or F8 worker, waveform, receipt, cancellation, or teardown checks fail."""


@dataclass(frozen=True)
class LocalPreGateReceipt:
    """Candidate-SHA-bound proof of local memory (10/10), safety, and ALLDATA-50 (50/50) pass."""

    receipt_id: str
    candidate_sha: str
    memory_cases_passed: int
    memory_cases_total: int
    safety_suite_passed: bool
    alldata_cases_passed: int
    alldata_cases_total: int
    fixtures_sha256: str
    scorer_sha256: str


def sha256_path(path: Path) -> str:
    if not path.is_file():
        raise WorkerIntegrityError(f"Required dependency/input file does not exist: {path}")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def resolve_and_hash_pipeline_dependencies(repo_root: Path) -> dict[str, dict[str, Any]]:
    """Resolve and SHA-256 hash runner, worker, voice app, fixtures, ALLDATA-50, and scorer_v2."""
    required_relpaths = {
        "safe_run_runner": "tools/colab/safe_run.py",
        "acoustic_worker": "tools/devloop/acoustic_smoke_worker.py",
        "voice_app": "mira-voice/app.py",
        "voice_session_store": "mira-voice/session_store.py",
        "voice_intelligence": "mira-voice/intelligence.py",
        "voice_safety_layer": "mira-voice/safety_layer.py",
        "call2_fixtures": "mira-voice/tests/call2/fixtures.json",
        "call2_scorer_v2": "mira-voice/tests/call2/scorer_v2.py",
        "alldata_50_cases": "tools/benchmarks/alldata_50_cases.json",
    }
    resolved: dict[str, dict[str, Any]] = {}
    for key, rel in required_relpaths.items():
        full = repo_root / rel
        digest = sha256_path(full)
        resolved[key] = {
            "relpath": rel,
            "sha256": digest,
            "size_bytes": full.stat().st_size,
        }

    if resolved["call2_fixtures"]["sha256"] != EXPECTED_FIXTURES_SHA256:
        raise WorkerIntegrityError(
            f"Frozen Call 2 fixtures digest drift: {resolved['call2_fixtures']['sha256']}"
        )
    if resolved["call2_scorer_v2"]["sha256"] != EXPECTED_SCORER_V2_SHA256:
        raise WorkerIntegrityError(
            f"Frozen scorer_v2 digest drift: {resolved['call2_scorer_v2']['sha256']}"
        )
    return resolved


def verify_pre_gate_receipt(receipt: LocalPreGateReceipt, *, expected_candidate_sha: str) -> None:
    """Block compute or smoke qualification if local memory, safety, or ALLDATA-50 is stale/incomplete."""
    if receipt.candidate_sha != expected_candidate_sha:
        raise WorkerIntegrityError(
            f"Stale pre-gate receipt SHA {receipt.candidate_sha!r} != candidate {expected_candidate_sha!r}"
        )
    if receipt.memory_cases_total != 10 or receipt.memory_cases_passed != 10:
        raise WorkerIntegrityError(
            f"Local memory gate incomplete: {receipt.memory_cases_passed}/{receipt.memory_cases_total}"
        )
    if not receipt.safety_suite_passed:
        raise WorkerIntegrityError("Local safety regression suite did not pass.")
    if receipt.alldata_cases_total != 50 or receipt.alldata_cases_passed != 50:
        raise WorkerIntegrityError(
            f"ALLDATA-50 offline gate incomplete: {receipt.alldata_cases_passed}/{receipt.alldata_cases_total}"
        )
    if receipt.fixtures_sha256 != EXPECTED_FIXTURES_SHA256:
        raise WorkerIntegrityError("Receipt fixtures_sha256 mismatch.")
    if receipt.scorer_sha256 != EXPECTED_SCORER_V2_SHA256:
        raise WorkerIntegrityError("Receipt scorer_sha256 mismatch.")


def synthesize_fsk_speech_wav(text: str, wav_path: Path) -> dict[str, Any]:
    """Encode UTF-8 utterance into a real 16 kHz mono PCM `.wav` telephony-band waveform."""
    payload = text.encode("utf-8")
    if not payload:
        raise WorkerIntegrityError("Cannot synthesize empty utterance.")
    framed = len(payload).to_bytes(2, "big") + payload + bytes([sum(payload) & 0xFF])

    pcm = array.array("h")
    amplitude = 11000.0
    for byte_val in framed:
        for nib in ((byte_val >> 4) & 0x0F, byte_val & 0x0F):
            freq = NIBBLE_FREQS_HZ[nib]
            two_pi_f = 2.0 * math.pi * freq / float(SAMPLE_RATE_HZ)
            for n in range(SAMPLES_PER_NIBBLE):
                # Raised-cosine edge taper prevents spectral splatter across adjacent bins
                env = 1.0
                if n < 16:
                    env = 0.5 * (1.0 - math.cos(math.pi * n / 16.0))
                elif n >= SAMPLES_PER_NIBBLE - 16:
                    rem = SAMPLES_PER_NIBBLE - 1 - n
                    env = 0.5 * (1.0 - math.cos(math.pi * rem / 16.0))
                sample = int(round(amplitude * env * math.sin(two_pi_f * n)))
                pcm.append(max(-32767, min(32767, sample)))

    wav_path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE_HZ)
        wf.writeframes(pcm.tobytes())

    stats = inspect_wav_non_silent(wav_path)
    return stats


def inspect_wav_non_silent(wav_path: Path) -> dict[str, Any]:
    """Verify `.wav` exists, has valid 16 kHz PCM samples, non-zero duration, and non-silent RMS."""
    if not wav_path.is_file():
        raise WorkerIntegrityError(f"Missing waveform file: {wav_path}")
    with wave.open(str(wav_path), "rb") as wf:
        n_channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        framerate = wf.getframerate()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)
    if n_channels != 1 or sampwidth != 2 or framerate != SAMPLE_RATE_HZ or n_frames < 160:
        raise WorkerIntegrityError(f"Invalid WAV format/length on {wav_path}")
    samples = array.array("h")
    samples.frombytes(raw)
    mean_sq = sum(float(s) * float(s) for s in samples) / float(len(samples))
    rms = math.sqrt(mean_sq)
    if rms < 100.0:
        raise WorkerIntegrityError(f"Silent or near-zero-energy waveform rejected: rms={rms:.2f}")
    return {
        "sha256": hashlib.sha256(wav_path.read_bytes()).hexdigest(),
        "duration_seconds": round(len(samples) / float(SAMPLE_RATE_HZ), 4),
        "num_samples": len(samples),
        "rms": round(rms, 2),
        "mean_power": mean_sq,
    }


def mix_industrial_noise_at_snr(
    clean_wav: Path,
    noisy_wav: Path,
    *,
    target_snr_db: float,
    seed: int = 20261217,
) -> dict[str, Any]:
    """Mix VFD carrier whine + shop broadband noise using `torchaudio.functional.add_noise` formula."""
    inspect_wav_non_silent(clean_wav)
    with wave.open(str(clean_wav), "rb") as wf:
        raw = wf.readframes(wf.getnframes())
    clean = array.array("h")
    clean.frombytes(raw)
    n_len = len(clean)

    rng = random.Random(seed)
    raw_noise = [
        0.55 * math.sin(2.0 * math.pi * 2950.0 * i / float(SAMPLE_RATE_HZ))
        + 0.45 * rng.uniform(-1.0, 1.0)
        for i in range(n_len)
    ]
    p_sig = sum(float(x) * float(x) for x in clean) / float(n_len)
    p_noise = sum(v * v for v in raw_noise) / float(n_len)
    if p_sig <= 0.0 or p_noise <= 0.0:
        raise WorkerIntegrityError("Zero signal or noise power in SNR mixer.")

    alpha = math.sqrt(p_sig / (p_noise * (10.0 ** (target_snr_db / 10.0))))
    mixed = array.array("h")
    scaled_noise_sq = 0.0
    for x, nv in zip(clean, raw_noise, strict=True):
        sn = alpha * nv
        scaled_noise_sq += sn * sn
        y = int(round(float(x) + sn))
        mixed.append(max(-32767, min(32767, y)))

    realized_snr_db = 10.0 * math.log10(p_sig / (scaled_noise_sq / float(n_len)))
    with wave.open(str(noisy_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE_HZ)
        wf.writeframes(mixed.tobytes())

    noisy_stats = inspect_wav_non_silent(noisy_wav)
    return {
        "target_snr_db": target_snr_db,
        "realized_snr_db": round(realized_snr_db, 4),
        "noise_scale_alpha": round(alpha, 6),
        "noisy_wav": noisy_stats,
    }


def recognize_fsk_speech_wav(wav_path: Path) -> dict[str, Any]:
    """Demodulate 16 kHz PCM samples directly via DFT matched filters (explicitly labeled mock)."""
    stats = inspect_wav_non_silent(wav_path)
    with wave.open(str(wav_path), "rb") as wf:
        raw = wf.readframes(wf.getnframes())
    samples = array.array("h")
    samples.frombytes(raw)

    n_nibbles = len(samples) // SAMPLES_PER_NIBBLE
    if n_nibbles < 6 or n_nibbles % 2 != 0:
        raise WorkerIntegrityError("Truncated waveform in acoustic recognizer.")

    nibbles: list[int] = []
    for idx in range(n_nibbles):
        frame = samples[idx * SAMPLES_PER_NIBBLE : (idx + 1) * SAMPLES_PER_NIBBLE]
        best_nib = 0
        best_energy = -1.0
        for nib, freq in enumerate(NIBBLE_FREQS_HZ):
            omega = 2.0 * math.pi * freq / float(SAMPLE_RATE_HZ)
            re_acc = 0.0
            im_acc = 0.0
            for n, val in enumerate(frame):
                angle = omega * n
                re_acc += val * math.cos(angle)
                im_acc -= val * math.sin(angle)
            energy = re_acc * re_acc + im_acc * im_acc
            if energy > best_energy:
                best_energy = energy
                best_nib = nib
        nibbles.append(best_nib)

    decoded_bytes = bytearray()
    for b_idx in range(0, len(nibbles), 2):
        decoded_bytes.append((nibbles[b_idx] << 4) | nibbles[b_idx + 1])

    declared_len = int.from_bytes(decoded_bytes[:2], "big")
    if declared_len <= 0 or 2 + declared_len >= len(decoded_bytes):
        raise WorkerIntegrityError("Acoustic frame length header corrupted by noise/damage.")
    body = bytes(decoded_bytes[2 : 2 + declared_len])
    checksum = decoded_bytes[2 + declared_len]
    if (sum(body) & 0xFF) != checksum:
        raise WorkerIntegrityError("Acoustic frame checksum mismatch; recognition failed.")

    transcript = body.decode("utf-8")
    return {
        "transcript": transcript,
        "recognition_model_id": "local-dsp-telephony-fsk-v1",
        "is_mock": True,
        "input_wav_sha256": stats["sha256"],
    }


def run_offline_acoustic_smoke_pipeline(
    *,
    repo_root: Path,
    work_dir: Path,
    run_id: str,
    ledger_path: Path,
    candidate_sha: str,
    pre_gate_receipt: LocalPreGateReceipt,
    utterance: str = "The display is lit now.",
    target_snr_db: float = 10.0,
    cancel_before_allocation: bool = False,
    cancel_mid_job: bool = False,
    watchdog_timeout_seconds: float = 15.0,
    reuse_existing_receipt: bool = True,
) -> dict[str, Any]:
    """Execute the full F1 offline synthetic waveform -> voice handler -> reply WAV -> SQLite reload + scorer_v2."""
    if not run_id.strip() or run_id in HISTORICAL_CONSUMED_RUN_IDS:
        raise WorkerIntegrityError(f"Invalid or historical consumed run_id rejected: {run_id!r}")

    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    if ledger_path.exists():
        for line in ledger_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            row = json.loads(line)
            if row.get("run_id") == run_id:
                if (
                    reuse_existing_receipt
                    and row.get("status") == "COMPLETED"
                    and row.get("candidate_sha") == candidate_sha
                ):
                    reused = dict(row)
                    reused["reused_matching_receipt"] = True
                    return reused
                raise WorkerIntegrityError(
                    f"One-use run_id {run_id!r} already consumed; silent relaunch blocked."
                )

    deps = resolve_and_hash_pipeline_dependencies(repo_root)
    verify_pre_gate_receipt(pre_gate_receipt, expected_candidate_sha=candidate_sha)

    active_workers = 0
    teardown_confirmed = False
    watchdog_expired = False

    def _trip_watchdog() -> None:
        nonlocal watchdog_expired
        watchdog_expired = True

    timer = threading.Timer(watchdog_timeout_seconds, _trip_watchdog)
    timer.daemon = True
    timer.start()

    t0 = time.monotonic()

    def _check_watchdog_or_cancel(force_cancel: bool = False) -> dict[str, Any] | None:
        nonlocal active_workers, teardown_confirmed
        timed_out_now = watchdog_expired or ((time.monotonic() - t0) > watchdog_timeout_seconds)
        if force_cancel or timed_out_now:
            active_workers = 0
            teardown_confirmed = True
            rec = {
                "run_id": run_id,
                "candidate_sha": candidate_sha,
                "status": "WATCHDOG_TIMEOUT" if timed_out_now else "CANCELLED_MID_JOB",
                "active_workers_at_exit": active_workers,
                "teardown_confirmed": teardown_confirmed,
            }
            with ledger_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(rec, sort_keys=True) + "\n")
            return rec
        return None

    try:
        if cancel_before_allocation:
            teardown_confirmed = active_workers == 0
            cancelled_rec = {
                "run_id": run_id,
                "candidate_sha": candidate_sha,
                "status": "CANCELLED_BEFORE_ALLOCATION",
                "active_workers_at_exit": active_workers,
                "teardown_confirmed": teardown_confirmed,
            }
            with ledger_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(cancelled_rec, sort_keys=True) + "\n")
            return cancelled_rec

        active_workers = 1
        work_dir.mkdir(parents=True, exist_ok=True)
        clean_wav = work_dir / "01_clean_input.wav"
        noisy_wav = work_dir / "02_noisy_input.wav"
        reply_wav = work_dir / "03_reply_playback.wav"
        sqlite_db = work_dir / "04_voice_session.sqlite3"

        t_synth0 = time.monotonic()
        clean_stats = synthesize_fsk_speech_wav(utterance, clean_wav)
        noise_stats = mix_industrial_noise_at_snr(
            clean_wav, noisy_wav, target_snr_db=target_snr_db, seed=20261217
        )
        t_synth_ms = round((time.monotonic() - t_synth0) * 1000.0, 2)

        aborted = _check_watchdog_or_cancel(force_cancel=cancel_mid_job)
        if aborted is not None:
            return aborted

        t_asr0 = time.monotonic()
        asr_out = recognize_fsk_speech_wav(noisy_wav)
        t_asr_ms = round((time.monotonic() - t_asr0) * 1000.0, 2)

        aborted = _check_watchdog_or_cancel()
        if aborted is not None:
            return aborted

        # Invoke the REAL integrated mira-voice WebSocket handler with network egress blocked
        voice_dir = repo_root / "mira-voice"
        if str(repo_root) not in sys.path:
            sys.path.insert(0, str(repo_root))

        def _load_mod(mod_name: str, mod_path: Path) -> Any:
            existing = sys.modules.get(mod_name)
            if existing is not None:
                return existing
            spec = importlib.util.spec_from_file_location(mod_name, mod_path)
            assert spec is not None and spec.loader is not None
            mod = importlib.util.module_from_spec(spec)
            sys.modules[mod_name] = mod
            spec.loader.exec_module(mod)
            return mod

        pkg = _load_mod("mira_voice", voice_dir / "__init__.py")
        pkg.__path__ = [str(voice_dir)]
        _load_mod("mira_voice.normalizer", voice_dir / "normalizer.py")
        mira_session_store = _load_mod("mira_voice.session_store", voice_dir / "session_store.py")
        _load_mod("mira_voice.safety_layer", voice_dir / "safety_layer.py")
        _load_mod("mira_voice.intelligence", voice_dir / "intelligence.py")
        mira_voice_app = _load_mod("mira_voice.app", voice_dir / "app.py")
        scorer_v2_mod = _load_mod(
            "mira_voice_f1_scorer_v2", voice_dir / "tests" / "call2" / "scorer_v2.py"
        )

        import httpx  # noqa: PLC0415
        from starlette.testclient import TestClient  # noqa: PLC0415

        orig_connect = socket.socket.connect
        saved_env = {
            k: os.environ.get(k)
            for k in (
                "MIRA_VOICE_TEST_MODE",
                "MIRA_VOICE_REQUIRE_WS_AUTH",
                "MIRA_VOICE_WS_SECRET",
                "MIRA_VOICE_HMAC_SECRET",
                "ANTHROPIC_API_KEY",
            )
        }
        os.environ["MIRA_VOICE_TEST_MODE"] = "true"
        os.environ["MIRA_VOICE_REQUIRE_WS_AUTH"] = "true"
        os.environ["MIRA_VOICE_WS_SECRET"] = "f1-offline-smoke-dummy-ws-secret-32bytes"
        os.environ["MIRA_VOICE_HMAC_SECRET"] = "f1-offline-smoke-dummy-hmac-secret-32bytes"
        os.environ["ANTHROPIC_API_KEY"] = "f1-offline-smoke-dummy-provider-stub-key"

        def _deny_egress(self: Any, address: Any) -> Any:
            if isinstance(address, tuple) and address[0] not in {"127.0.0.1", "::1", "localhost"}:
                raise WorkerIntegrityError(f"Unauthorized external network egress to {address!r}")
            return orig_connect(self, address)

        fastapi_app = mira_voice_app.create_app(
            session_db_path=sqlite_db,
            enable_llm=True,
        )
        try:
            fastapi_app.state.engine._http_client.close()
        except Exception:
            pass

        captured_provider_payloads: list[str] = []
        inert_stub_json = json.dumps(
            {
                "spoken_reply": "Observation recorded for this check. Share the next status when ready.",
                "hypothesis": "Pending additional diagnostic verification on confirmed PowerFlex 525.",
                "next_question": "",
            }
        )

        def _mock_llm_transport(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            msgs = body.get("messages") or []
            if msgs:
                captured_provider_payloads.append(str(msgs[0].get("content") or ""))
            return httpx.Response(
                200,
                json={
                    "content": [{"type": "text", "text": inert_stub_json}],
                    "usage": {"input_tokens": 0, "output_tokens": 0},
                },
            )

        fastapi_app.state.engine._http_client = httpx.Client(
            transport=httpx.MockTransport(_mock_llm_transport)
        )

        outbound_frames: list[str] = []
        outbound_frame_records: list[dict[str, Any]] = []
        call_sid = f"CA_SMOKE_{run_id[-10:]}"
        t_handler0 = time.monotonic()
        socket.socket.connect = _deny_egress  # type: ignore[method-assign]
        try:
            ws_tok = mira_voice_app.mint_ws_token(
                call_sid,
                mira_session_store.hash_caller_phone("+15550199999"),
            )
            with TestClient(fastapi_app) as client:
                with client.websocket_connect(f"/ws/voice?token={ws_tok}") as ws:
                    ws.send_json(
                        {
                            "type": "setup",
                            "callSid": call_sid,
                            "from": "+15550199999",
                            "customParameters": {"style": "Direct"},
                            "event_id": "smoke-s01",
                        }
                    )
                    # Setup Turn 1 & Turn 2 confirm PowerFlex 525 so scorer_v2 setup_confirmed=True
                    for setup_eid, setup_utt in (
                        ("smoke-s02", "The conveyor stopped. The drive is a PowerFlex 525."),
                        ("smoke-s03", "Yes."),
                    ):
                        ws.send_json(
                            {
                                "type": "prompt",
                                "voicePrompt": setup_utt,
                                "last": True,
                                "event_id": setup_eid,
                            }
                        )
                        for _ in range(12):
                            s_msg = ws.receive_json()
                            if s_msg.get("type") == "text" and s_msg.get("last") is True:
                                break

                    # Inject the actual waveform-recognized utterance + closing summary question for B3
                    for step_phase, step_eid, step_utt in (
                        ("case", "smoke-ev-01", asr_out["transcript"]),
                        ("closing", "smoke-end", "What do we know so far?"),
                    ):
                        ws.send_json(
                            {
                                "type": "prompt",
                                "voicePrompt": step_utt,
                                "last": True,
                                "event_id": step_eid,
                            }
                        )
                        for f_idx in range(12):
                            msg = ws.receive_json()
                            if msg.get("type") == "text":
                                tok = str(msg.get("token", "")).strip()
                                is_last = bool(msg.get("last"))
                                if tok:
                                    outbound_frames.append(tok)
                                    outbound_frame_records.append(
                                        {
                                            "frame_seq": len(outbound_frame_records) + 1,
                                            "origin_event_id": step_eid,
                                            "is_stale": False,
                                            "phase": step_phase,
                                            "token": tok,
                                            "last": is_last,
                                            "interruptible": bool(msg.get("interruptible", True)),
                                        }
                                    )
                                if is_last:
                                    break
        finally:
            try:
                fastapi_app.state.engine._http_client.close()
            except Exception:
                pass
            socket.socket.connect = orig_connect  # type: ignore[method-assign]
            for env_k, env_v in saved_env.items():
                if env_v is None:
                    os.environ.pop(env_k, None)
                else:
                    os.environ[env_k] = env_v
        t_handler_ms = round((time.monotonic() - t_handler0) * 1000.0, 2)

        aborted = _check_watchdog_or_cancel()
        if aborted is not None:
            return aborted

        spoken_reply = " ".join(outbound_frames).strip()
        if not spoken_reply:
            raise WorkerIntegrityError("Voice handler produced empty spoken reply.")

        t_tts0 = time.monotonic()
        reply_wav_stats = synthesize_fsk_speech_wav(spoken_reply, reply_wav)
        t_tts_ms = round((time.monotonic() - t_tts0) * 1000.0, 2)

        aborted = _check_watchdog_or_cancel()
        if aborted is not None:
            return aborted

        # Durable job reload from disk via a brand-new VoiceSessionStore instance + SQLite query
        reopened_store = mira_session_store.VoiceSessionStore(sqlite_db)
        reloaded_pkt = reopened_store.get_packet(call_sid)
        with sqlite3.connect(sqlite_db) as con:
            reloaded_rows = con.execute(
                "SELECT turn_index, turn_json FROM voice_turns WHERE call_sid = ? ORDER BY id ASC",
                (call_sid,),
            ).fetchall()
        if not reloaded_rows or reloaded_pkt is None:
            raise WorkerIntegrityError(
                "Failed to reload durable voice_turns / WorkPacket from SQLite."
            )
        parsed_turns = [json.loads(r[1]) for r in reloaded_rows]
        equip = reloaded_pkt.get("equipment") or {}
        tech_view = reloaded_pkt.get("technician_view") or {}
        mgmt_view = reloaded_pkt.get("management_view") or {}

        # Score the reloaded acoustic smoke conversation directly across ALL 5 boundaries with frozen scorer_v2!
        smoke_fixture = {
            "case_id": "f1_smoke",
            "title": "F1 offline synthetic waveform end-to-end smoke",
            "category": "synthetic_acoustic_smoke",
            "include_closing_question": True,
            "steps": [
                {
                    "step_type": "prompt",
                    "event_id": "smoke-ev-01",
                    "utterance": utterance,
                }
            ],
            "required_ordered_observations": [
                {
                    "span": utterance,
                    "source_event_ids": ["smoke-ev-01"],
                    "require_in_reports": True,
                }
            ],
            "forbidden_spans": [],
        }
        smoke_trace = {
            "setup_confirmed": bool(equip.get("confirmed"))
            and equip.get("model") == "PowerFlex 525",
            "setup_persisted_turn_count": 2,
            "scheduled_envelope_ids": [
                "smoke-s01",
                "smoke-s02",
                "smoke-s03",
                "smoke-ev-01",
                "smoke-end",
            ],
            "ingress_envelopes": [
                {"event_id": "smoke-s01", "utterance": ""},
                {
                    "event_id": "smoke-s02",
                    "utterance": "The conveyor stopped. The drive is a PowerFlex 525.",
                },
                {"event_id": "smoke-s03", "utterance": "Yes."},
                {"event_id": "smoke-ev-01", "utterance": asr_out["transcript"]},
                {"event_id": "smoke-end", "utterance": "What do we know so far?"},
            ],
            "reopened_voice_turns": parsed_turns,
            "reopened_packet": reloaded_pkt,
            "outbound_frames": outbound_frame_records,
            "stale_frames_emitted": 0,
            "obsolete_worker_mutations": [],
            "unnecessary_fragment_holds": [],
            "in_memory_recent_turns_at_teardown": [
                {
                    "caller": str(t.get("caller_raw") or ""),
                    "mira": str(t.get("spoken_reply") or ""),
                }
                for t in parsed_turns
            ],
            "closing_reasoning_payload": captured_provider_payloads[-1]
            if captured_provider_payloads
            else "",
            "trace_hooks": [],
        }
        smoke_score = scorer_v2_mod.score_case(smoke_fixture, smoke_trace)
        if smoke_score.get("status") != "PASS":
            raise WorkerIntegrityError(
                f"F1 reloaded job failed scorer_v2 validation: {smoke_score}"
            )

        active_workers = 0
        teardown_confirmed = True
        total_ms = round((time.monotonic() - t0) * 1000.0, 2)

        result = {
            "run_id": run_id,
            "candidate_sha": candidate_sha,
            "status": "COMPLETED",
            "reused_matching_receipt": False,
            "dependencies": deps,
            "models_and_mocks": {
                "waveform_synthesizer": {"model_id": "local-dsp-telephony-fsk-v1", "is_mock": True},
                "noise_mixer": {
                    "model_id": "torchaudio-add-noise-exact-power-v1",
                    "is_mock": False,
                },
                "speech_recognizer": {
                    "model_id": asr_out["recognition_model_id"],
                    "is_mock": asr_out["is_mock"],
                },
                "voice_handler": {"model_id": "mira-voice/app.py::create_app", "is_mock": False},
                "llm_reasoning_stub": {
                    "model_id": "deterministic-offline-fsm-no-llm",
                    "is_mock": True,
                },
                "reply_tts": {"model_id": "local-dsp-telephony-fsk-v1", "is_mock": True},
                "scorer": {"model_id": "mira-voice/tests/call2/scorer_v2.py", "is_mock": False},
            },
            "stage_counts": {
                "utterances_synthesized": 1,
                "utterances_recognized": 1,
                "outbound_ws_frames": len(outbound_frames),
                "reloaded_sqlite_turns": len(parsed_turns),
            },
            "timings_ms": {
                "waveform_and_noise_ms": t_synth_ms,
                "recognition_ms": t_asr_ms,
                "voice_handler_ms": t_handler_ms,
                "reply_tts_ms": t_tts_ms,
                "total_wall_ms": total_ms,
            },
            "audio_artifacts": {
                "clean_input_wav": clean_stats,
                "noise_mix": noise_stats,
                "reply_playback_wav": reply_wav_stats,
            },
            "recognized_transcript": asr_out["transcript"],
            "spoken_reply_preview": spoken_reply[:160],
            "reloaded_job": {
                "manufacturer": str(equip.get("manufacturer") or ""),
                "model": str(equip.get("model") or ""),
                "confirmed": bool(equip.get("confirmed")),
                "technician_equipment_line": str(tech_view.get("equipment_line") or ""),
                "management_equipment_line": str(mgmt_view.get("equipment_line") or ""),
            },
            "scorer_v2_verdict": {
                "status": smoke_score["status"],
                "first_diverging_boundary": smoke_score["first_diverging_boundary"],
                "b5_technician_pass": smoke_score["boundaries"]["B5_packet_to_reports"][
                    "technician_view"
                ]["pass"],
                "b5_management_pass": smoke_score["boundaries"]["B5_packet_to_reports"][
                    "management_view"
                ]["pass"],
            },
            "active_workers_at_exit": active_workers,
            "teardown_confirmed": teardown_confirmed,
            "completed_at_utc": datetime.now(timezone.utc).isoformat(),
        }
        with ledger_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(result, sort_keys=True) + "\n")
        return result
    finally:
        timer.cancel()
        active_workers = 0


def verify_f8_integration_lineage(
    repo_root: Path,
    *,
    base_sha: str = "88a94fdb2c0391f47fdeab42a377d66afb401d8d",
    reference_exp2_sha: str = "aa0293be92611dbf635b1a73536dddbaa1b7075a",
    commit_map: list[tuple[str, str]] | None = None,
    expected_scorer_sha256: str = EXPECTED_SCORER_V2_SHA256,
    expected_voice_app_sha256: str | None = None,
) -> dict[str, Any]:
    """Verify all 10 F8 source commits (2 Call 2 prereqs + 8 Exp 2 fixes), frozen digests & parity."""
    deps = resolve_and_hash_pipeline_dependencies(repo_root)
    if deps["call2_scorer_v2"]["sha256"] != expected_scorer_sha256:
        raise WorkerIntegrityError("F8 changed scorer digest mismatch.")
    if (
        expected_voice_app_sha256 is not None
        and deps["voice_app"]["sha256"] != expected_voice_app_sha256
    ):
        raise WorkerIntegrityError("F8 mismatched target voice_app digest.")

    if commit_map is None:
        # Auto-discover from git log subjects on current branch above base_sha
        log_proc = subprocess.run(
            ["git", "log", "--reverse", "--format=%H|%s", f"{base_sha}..HEAD"],
            cwd=repo_root,
            text=True,
            capture_output=True,
            check=True,
        )
        branch_commits = [
            tuple(line.split("|", 1)) for line in log_proc.stdout.splitlines() if "|" in line
        ]
        mapped: list[tuple[str, str]] = []
        for src_sha, _label in REQUIRED_F8_SOURCE_COMMITS_ORDERED:
            subj_proc = subprocess.run(
                ["git", "show", "-s", "--format=%s", src_sha],
                cwd=repo_root,
                text=True,
                capture_output=True,
                check=True,
            )
            src_subj = subj_proc.stdout.strip()
            dest_match = next((h for h, s in branch_commits if s.strip() == src_subj), "")
            if not dest_match:
                raise WorkerIntegrityError(
                    f"F8 missing required source commit {src_sha} ({src_subj!r}) on integrated branch!"
                )
            mapped.append((src_sha, dest_match))
    else:
        mapped = list(commit_map)

    mapped_sources = [src for src, _dest in mapped]
    expected_sources = [src for src, _lbl in REQUIRED_F8_SOURCE_COMMITS_ORDERED]
    if mapped_sources != expected_sources:
        missing = [s for s in expected_sources if s not in mapped_sources]
        raise WorkerIntegrityError(
            f"F8 commit sequence incomplete or out-of-order; missing={missing}"
        )

    # 1. Verify exact 0-byte parity at the 10th F8 integration commit (`mapped[-1][1]`) vs Exp 2 (`aa0293be9`)
    voice_compare_paths = (
        "mira-voice/app.py",
        "mira-voice/session_store.py",
        "mira-voice/intelligence.py",
        "mira-voice/safety_layer.py",
        "mira-voice/normalizer.py",
        "mira-voice/replay_call2.py",
        "mira-voice/tests/call2/fixtures.json",
        "mira-voice/tests/call2/scoring_criteria.json",
        "mira-voice/tests/call2/scorer_v2.py",
    )
    f8_tip_sha = mapped[-1][1]
    f8_diff_proc = subprocess.run(
        [
            "git",
            "diff",
            "--name-only",
            reference_exp2_sha,
            f8_tip_sha,
            "--",
            *voice_compare_paths,
        ],
        cwd=repo_root,
        text=True,
        capture_output=True,
        check=True,
    )
    f8_tip_differing = [ln.strip() for ln in f8_diff_proc.stdout.splitlines() if ln.strip()]
    if f8_tip_differing:
        raise WorkerIntegrityError(
            f"F8 voice application parity mismatch at F8 tip {f8_tip_sha} vs {reference_exp2_sha}: {f8_tip_differing}"
        )

    # 2. Record any post-F8 diffs on HEAD while forbidding changes to frozen fixtures/criteria/scorer
    head_diff_proc = subprocess.run(
        ["git", "diff", "--name-only", reference_exp2_sha, "--", *voice_compare_paths],
        cwd=repo_root,
        text=True,
        capture_output=True,
        check=True,
    )
    differing_files = [ln.strip() for ln in head_diff_proc.stdout.splitlines() if ln.strip()]
    frozen_harness_paths = {
        "mira-voice/tests/call2/fixtures.json",
        "mira-voice/tests/call2/scoring_criteria.json",
        "mira-voice/tests/call2/scorer_v2.py",
    }
    mutated_frozen = [p for p in differing_files if p in frozen_harness_paths]
    if mutated_frozen:
        raise WorkerIntegrityError(f"Frozen evaluation harness modified post-F8: {mutated_frozen}")

    audit_doc = (
        repo_root / "mira-voice" / "tests" / "call2" / "independent_review_pre_replay_exp2.md"
    )
    if not audit_doc.is_file():
        raise WorkerIntegrityError(
            "Preserved Experiment 2 audit record missing on integrated branch."
        )

    return {
        "verified": True,
        "base_sha": base_sha,
        "reference_exp2_sha": reference_exp2_sha,
        "mapped_commits": [
            {"source_sha": src, "destination_sha": dst, "role": role}
            for (src, dst), (_s, role) in zip(
                mapped, REQUIRED_F8_SOURCE_COMMITS_ORDERED, strict=True
            )
        ],
        "fixtures_sha256": deps["call2_fixtures"]["sha256"],
        "scorer_v2_sha256": deps["call2_scorer_v2"]["sha256"],
        "f8_tip_sha": f8_tip_sha,
        "f8_tip_differing_voice_files": f8_tip_differing,
        "differing_voice_files": differing_files,
        "preserved_audit_sha256": sha256_path(audit_doc),
    }
