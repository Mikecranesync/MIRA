"""F6 / SR-13 audio-independence, perceptual anti-cloning, and pause-to-audio negative controls.

Verifies every requirement from Draft 10 §11.2.2 (F6 / SR-13) and the independent
Codex G1 retest receipt (f7ffc2f46):
  1. Single recording scaled to 99 different volumes -> HOLD before Clopper-Pearson bound.
  2. Single 2-clause recording WITH a real pause scaled to 99 volumes -> HOLD (anti-cloning alone).
  3. Single 2-clause recording + 99 deterministic additive noise overlays -> HOLD.
  4. Single 2-clause recording time-shifted / padded across 99 offsets -> HOLD.
  5. Combined volume + noise + time-shift perturbation -> HOLD.
  6. 99 distinct recordings with NO within-turn acoustic pause -> HOLD (cannot pass on text alone).
  7. Premature gateway reply during technician within-turn pause -> FAIL (measured on ch1 waveform).
  8. Missing trials (< 99), stopping-rule excess (> 99), and duplicate IDs -> HOLD / REJECT.
  9. Clean 99-trial suite -> frozen manifest pre-eval, 99 distinct perceptual sources, 99 measured
     pauses & reply onsets, exact p_upper = 0.02980667, live_f6_status = UNTESTED.
"""

from __future__ import annotations

import math
import random
from array import array
from dataclasses import replace
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest
from eval import f6_99_scenarios as f

from mira_voice.sender_gate import P3
from mira_voice.ws_gateway import ConversationRelayGateway


def _clamp16(val: float) -> int:
    iv = int(round(val))
    if iv > 32767:
        return 32767
    if iv < -32768:
        return -32768
    return iv


def test_f6_negative_codex_exact_volume_scaled_single_clip_holds() -> None:
    """Exact Codex blocking counterexample: 1 clip scaled by 0.80 + i/500 across 99 trials."""
    clip = f.synthesize_local_speech_8khz("I heard a noise by the conveyor.")
    copies = (array("h", (int(x * (0.80 + i / 500.0)) for x in clip)) for i in range(99))
    with patch.object(f, "synthesize_local_speech_8khz", side_effect=copies):
        report = f.run_f6_99_offline_suite()

    assert report.offline_f6_status == "HOLD"
    assert report.ok is False
    assert report.independence_verified is False
    assert report.passed_count == 0
    assert report.unique_perceptual_sources == 1
    assert report.transformed_duplicates_detected == 98
    assert report.duplicate_audio_clips_detected == 98
    assert report.sampling_frame["decision"] == "HOLD"
    assert report.sampling_frame["p_upper"] is None
    assert report.sampling_frame["meets_target"] is False
    assert any("transformed_audio_duplicates" in r for r in report.independence_rejection_reasons)


def test_f6_negative_volume_scaled_two_clause_clip_holds_on_perceptual_guard() -> None:
    """Even with a valid 1.1 s acoustic pause, 99 volume-scaled copies of 1 clip MUST HOLD."""
    clip = f.synthesize_local_speech_8khz(
        "Main conveyor drive tripped on overcurrent. [[slnc 1100]] Motor housing feels hot.",
        voice="Samantha",
        rate_wpm=185,
    )
    copies = (array("h", (_clamp16(x * (0.70 + i / 200.0)) for x in clip)) for i in range(99))
    with patch.object(f, "synthesize_local_speech_8khz", side_effect=copies):
        report = f.run_f6_99_offline_suite()

    assert report.missing_primary_pause_count == 0
    assert report.offline_f6_status == "HOLD"
    assert report.ok is False
    assert report.unique_perceptual_sources == 1
    assert report.transformed_duplicates_detected == 98
    assert report.sampling_frame["p_upper"] is None
    assert report.sampling_frame["meets_target"] is False


def test_f6_negative_additive_noise_clones_hold() -> None:
    """1 clip + 99 distinct deterministic additive noise realizations MUST HOLD."""
    clip = f.synthesize_local_speech_8khz(
        "Conveyor transfer motor stalled on start. [[slnc 1050]] Keypad displays ground fault.",
        voice="Alex",
        rate_wpm=182,
    )
    sig_rms = math.sqrt(sum(x * x for x in clip) / max(1, len(clip)))

    def _noisy_copies() -> Any:
        for i in range(99):
            rng = random.Random(1000 + i)
            noise_std = sig_rms * (0.10 + (i % 7) * 0.025)
            yield array("h", (_clamp16(x + rng.gauss(0.0, noise_std)) for x in clip))

    with patch.object(f, "synthesize_local_speech_8khz", side_effect=_noisy_copies()):
        report = f.run_f6_99_offline_suite()

    assert report.offline_f6_status == "HOLD"
    assert report.ok is False
    assert report.unique_perceptual_sources == 1
    assert report.transformed_duplicates_detected == 98
    assert report.sampling_frame["p_upper"] is None
    assert report.sampling_frame["meets_target"] is False


def test_f6_negative_time_shifted_and_padded_clones_hold() -> None:
    """1 clip shifted with 99 different leading/trailing silence offsets MUST HOLD."""
    clip = f.synthesize_local_speech_8khz(
        "Checking the packaging feeder drive now. [[slnc 1080]] Brake coil smells warm.",
        voice="Daniel",
        rate_wpm=188,
    )

    def _shifted_copies() -> Any:
        for i in range(99):
            lead = [0] * (i * 80)  # 0 ms .. 980 ms leading silence
            trail = [0] * ((98 - i) * 40)
            yield array("h", lead) + clip + array("h", trail)

    with patch.object(f, "synthesize_local_speech_8khz", side_effect=_shifted_copies()):
        report = f.run_f6_99_offline_suite()

    assert report.offline_f6_status == "HOLD"
    assert report.ok is False
    assert report.unique_perceptual_sources == 1
    assert report.transformed_duplicates_detected == 98
    assert report.sampling_frame["p_upper"] is None
    assert report.sampling_frame["meets_target"] is False


def test_f6_negative_combined_gain_noise_shift_clones_hold() -> None:
    """Combined gain scaling + additive noise + leading silence shift MUST HOLD."""
    clip = f.synthesize_local_speech_8khz(
        "Standing beside hydraulic press cabinet four. [[slnc 1120]] Light curtain stays open.",
        voice="Karen",
        rate_wpm=190,
    )
    sig_rms = math.sqrt(sum(x * x for x in clip) / max(1, len(clip)))

    def _combined_copies() -> Any:
        for i in range(99):
            rng = random.Random(5000 + i)
            gain = 0.72 + (i / 350.0)
            noise_std = sig_rms * 0.14
            lead = [0] * ((i % 25) * 120)
            perturbed = array("h", (_clamp16(x * gain + rng.gauss(0.0, noise_std)) for x in clip))
            yield array("h", lead) + perturbed

    with patch.object(f, "synthesize_local_speech_8khz", side_effect=_combined_copies()):
        report = f.run_f6_99_offline_suite()

    assert report.offline_f6_status == "HOLD"
    assert report.ok is False
    assert report.transformed_duplicates_detected == 98
    assert report.sampling_frame["p_upper"] is None


def test_f6_negative_absent_within_turn_pause_audio_holds() -> None:
    """99 distinct recordings with NO within-turn acoustic pause MUST HOLD (no text-only pass)."""
    real_synth = f.synthesize_local_speech_8khz

    def _strip_pause_directive(
        text: str,
        *,
        voice: str = "Samantha",
        rate_wpm: int = 185,
        cache_dir: Any = None,
    ) -> array:
        # Remove the embedded [[slnc ...]] pause so speech is continuous with 0 within-turn pause.
        no_pause = text.split("[[slnc")[0].strip()
        return real_synth(no_pause, voice=voice, rate_wpm=rate_wpm, cache_dir=cache_dir)

    with patch.object(f, "synthesize_local_speech_8khz", side_effect=_strip_pause_directive):
        report = f.run_f6_99_offline_suite()

    assert report.offline_f6_status == "HOLD"
    assert report.ok is False
    assert report.missing_primary_pause_count > 0
    assert report.sampling_frame["p_upper"] is None
    assert report.sampling_frame["meets_target"] is False
    assert any("missing_primary_pause_audio" in r for r in report.independence_rejection_reasons)


def test_f6_negative_premature_reply_during_pause_fails_measured_onset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """If the gateway emits TTS speech during a partial prompt (inside ch0 pause), ch1 onset
    measurement MUST flag premature_reply_during_pause and FAIL the offline F6 gate."""
    orig_handle_prompt = ConversationRelayGateway._handle_prompt

    def _premature_handle_prompt(self: ConversationRelayGateway, event: Any) -> dict[str, Any]:
        if event.get("last") is False:
            # Inject defect: assistant speaks immediately during technician's within-turn pause!
            self.sender_gate.send_chunks(
                P3,
                ["Interrupting during your pause!"],
                reason="injected_premature_cutoff",
            )
            return {"status": "premature_emitted"}
        return orig_handle_prompt(self, event)

    monkeypatch.setattr(ConversationRelayGateway, "_handle_prompt", _premature_handle_prompt)
    report = f.run_f6_99_offline_suite()

    assert report.independence_verified is True
    assert report.offline_f6_status == "FAIL_OFFLINE_ONLY"
    assert report.ok is False
    assert report.failed_count == 99
    assert report.sampling_frame["meets_target"] is False
    assert all(m.premature_reply_during_pause for m in report.pause_measurements)
    assert all(not m.pause_audio_passed for m in report.pause_measurements)


def test_f6_negative_missing_trials_stopping_rule_and_duplicate_ids_hold() -> None:
    """Reject < 99 trials, > 99 trials, or duplicate provenance IDs BEFORE computing bound."""
    all_99 = f.build_99_offline_scenarios()

    # 1. Missing trial (98 < 99) -> HOLD, p_upper is None
    r_missing = f.run_f6_99_offline_suite(scenarios=all_99[:98])
    assert r_missing.offline_f6_status == "HOLD"
    assert r_missing.sampling_frame["decision"] == "HOLD"
    assert r_missing.sampling_frame["p_upper"] is None
    assert any("missing_trials" in r for r in r_missing.independence_rejection_reasons)

    # 2. Stopping rule exceeded (100 > 99) -> REJECT_STOPPING_RULE, p_upper is None
    r_excess = f.run_f6_99_offline_suite(scenarios=all_99 + (all_99[0],))
    assert r_excess.offline_f6_status == "HOLD"
    assert r_excess.sampling_frame["decision"] == "REJECT_STOPPING_RULE"
    assert r_excess.sampling_frame["p_upper"] is None

    # 3. Duplicate source_identity / conversation_id / script_family_id -> HOLD, p_upper is None
    dup_id_scenarios = list(all_99)
    dup_id_scenarios[1] = replace(
        dup_id_scenarios[1],
        source_identity=dup_id_scenarios[0].source_identity,
        conversation_id=dup_id_scenarios[0].conversation_id,
        script_family_id=dup_id_scenarios[0].script_family_id,
    )
    r_dup_ids = f.run_f6_99_offline_suite(scenarios=tuple(dup_id_scenarios))
    assert r_dup_ids.offline_f6_status == "HOLD"
    assert r_dup_ids.sampling_frame["p_upper"] is None
    assert any("duplicate_source_identity" in r for r in r_dup_ids.independence_rejection_reasons)
    assert any("duplicate_conversation_id" in r for r in r_dup_ids.independence_rejection_reasons)
    assert any("duplicate_script_family_id" in r for r in r_dup_ids.independence_rejection_reasons)


def test_f6_positive_frozen_manifest_and_99_audio_matched_pauses() -> None:
    """Clean 99-trial suite freezes provenance before eval and measures all 99 pauses & onsets."""
    report = f.run_f6_99_offline_suite()

    assert report.offline_f6_status == "PASS_OFFLINE_ONLY"
    assert report.live_f6_status == "UNTESTED"
    assert report.independent_human_recordings_present is False
    assert report.ok is True
    assert report.independence_verified is True
    assert report.passed_count == 99
    assert report.failed_count == 0
    assert report.unique_audio_hashes == 99
    assert report.unique_perceptual_sources == 99
    assert report.transformed_duplicates_detected == 0
    assert report.duplicate_audio_clips_detected == 0
    assert report.missing_primary_pause_count == 0
    assert report.expected_turns == 183
    assert report.observed_turns == 183
    assert report.sampling_frame["p_upper"] == pytest.approx(0.02980667, abs=1e-8)
    assert report.sampling_frame["meets_target"] is True

    # Frozen provenance manifest verified
    fm = report.frozen_manifest
    assert fm["frozen_before_evaluation"] is True
    assert len(fm["frozen_manifest_sha256"]) == 64
    assert fm["unique_source_identities"] == 99
    assert fm["unique_conversation_ids"] == 99
    assert fm["unique_script_family_ids"] == 99
    assert fm["unique_original_wav_sha256"] == 99
    assert fm["unique_perceptual_sources"] == 99
    assert len(fm["trials"]) == 99
    for row in fm["trials"]:
        assert len(row["original_wav_sha256"]) == 64
        assert row["perceptual_fingerprint"].startswith("pfv1:")
        assert row["primary_pause_detected"] is True
        assert row["measured_pause_duration_ms"] >= f.PRIMARY_PAUSE_MIN_MS

    # All 99 audio-matched primary pause & ch1 reply-onset measurements verified
    assert len(report.pause_measurements) == 99
    for m in report.pause_measurements:
        assert m.primary_pause_detected is True
        assert m.pause_duration_ms is not None and m.pause_duration_ms >= f.PRIMARY_PAUSE_MIN_MS
        assert m.reply_audio_present is True
        assert m.measured_reply_onset_ms is not None
        assert m.clause2_end_ms is not None
        assert m.measured_reply_onset_ms >= m.clause2_end_ms
        assert m.premature_reply_during_pause is False
        assert m.pause_audio_passed is True


def test_f6_negative_codex_rotated_clips_swap_holds_before_clopper_pearson() -> None:
    """Exact Codex #7866633620 reproducer: rotating the 99 genuine synthetic clips by 1 slot
    (clips[1:] + clips[:1]) MUST HOLD with passed_count == 0, p_upper is None, and
    clopper_pearson_upper NEVER called."""
    scenarios = f.build_99_offline_scenarios()
    real_clips = [
        f.synthesize_local_speech_8khz(
            f"{sc.pause_clause1}. [[slnc {sc.planned_pause_ms}]] {sc.pause_clause2}.",
            voice=sc.voice_name,
            rate_wpm=sc.rate_wpm,
        )
        for sc in scenarios
    ]
    rotated_clips = real_clips[1:] + real_clips[:1]

    with (
        patch.object(f, "synthesize_local_speech_8khz", side_effect=iter(rotated_clips)),
        patch.object(f, "clopper_pearson_upper", wraps=f.clopper_pearson_upper) as cp_spy,
    ):
        report = f.run_f6_99_offline_suite()

    assert report.offline_f6_status == "HOLD"
    assert report.ok is False
    assert report.independence_verified is False
    assert report.passed_count == 0
    assert report.sampling_frame["decision"] == "HOLD"
    assert report.sampling_frame["p_upper"] is None
    assert report.sampling_frame["meets_target"] is False
    assert cp_spy.call_count == 0
    assert any(
        "swapped_or_mismatched_audio_sources" in r for r in report.independence_rejection_reasons
    )


def test_f6_negative_silent_gateway_reply_fails_shared_playback_clock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Shared OfflinePlaybackClock must only place ch1 speech when gateway emits text."""
    orig_handle_prompt = ConversationRelayGateway._handle_prompt

    def _silent_c2_handle_prompt(self: ConversationRelayGateway, event: Any) -> dict[str, Any]:
        if event.get("last") is True and str(event.get("eventId", "")).endswith("-pause-c2"):
            return {"status": "silent_drop"}
        return orig_handle_prompt(self, event)

    monkeypatch.setattr(ConversationRelayGateway, "_handle_prompt", _silent_c2_handle_prompt)
    report = f.run_f6_99_offline_suite()

    assert report.independence_verified is True
    assert report.offline_f6_status == "FAIL_OFFLINE_ONLY"
    assert report.ok is False
    assert report.failed_count == 99
    assert all(not m.reply_audio_present for m in report.pause_measurements)
    assert all(m.measured_reply_onset_ms is None for m in report.pause_measurements)
    assert all(not m.pause_audio_passed for m in report.pause_measurements)


def test_f6_negative_missing_or_corrupt_frozen_manifest_holds_fail_closed(
    tmp_path: Path,
) -> None:
    """Absence or corruption of the pre-evaluation frozen source manifest MUST HOLD fail-closed
    before Clopper-Pearson evaluation rather than silently skipping scenario-to-audio binding."""
    missing_path = tmp_path / "absent_frozen_manifest.json"
    with patch.object(f, "clopper_pearson_upper", wraps=f.clopper_pearson_upper) as cp_spy:
        report = f.run_f6_99_offline_suite(frozen_manifest_path=missing_path)

    assert report.offline_f6_status == "HOLD"
    assert report.ok is False
    assert report.independence_verified is False
    assert report.passed_count == 0
    assert report.sampling_frame["decision"] == "HOLD"
    assert report.sampling_frame["p_upper"] is None
    assert report.sampling_frame["meets_target"] is False
    assert cp_spy.call_count == 0
    assert "missing_pre_eval_frozen_manifest" in report.independence_rejection_reasons

    corrupt_path = tmp_path / "corrupt_frozen_manifest.json"
    corrupt_path.write_text("{not-valid-json", encoding="utf-8")
    with patch.object(f, "clopper_pearson_upper", wraps=f.clopper_pearson_upper) as cp_spy2:
        report2 = f.run_f6_99_offline_suite(frozen_manifest_path=corrupt_path)

    assert report2.offline_f6_status == "HOLD"
    assert report2.ok is False
    assert report2.independence_verified is False
    assert report2.passed_count == 0
    assert report2.sampling_frame["p_upper"] is None
    assert cp_spy2.call_count == 0
    assert "missing_pre_eval_frozen_manifest" in report2.independence_rejection_reasons
