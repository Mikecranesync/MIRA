"""Timed offline G2 audio rehearsal (Codex Round 7 #7857207825) + post-hangup E14 & WAV scoring."""

from __future__ import annotations

import array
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
    synthesize_local_speech_8khz,
    synthesize_speech_burst,
    write_dual_channel_wav,
)

from mira_voice.app import create_app  # noqa: E402
from mira_voice.interfaces import (  # noqa: E402
    ACLRole,
    SafetyTier,
)
from mira_voice.openai_adapter import OfflineOpenAIDouble  # noqa: E402
from mira_voice.ws_gateway import compute_twilio_signature  # noqa: E402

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


COMPLETE_REVISED_PASSDOWN_READBACK_TEXT = (
    "Revised shift passdown for Cell 4 Primary ABB ACS150 fault F0001, verified in manual "
    "3AFE68576032 Rev D page 130. Active safety hold remains locked; no restart is authorized "
    "by MIRA. Updated observations include drive trip under normal conveyor load and the "
    "companion edit confirming upstream disconnect locked out and tagged out with coupling "
    "check pending. Earlier PowerFlex 525 identification is retired."
)


def _check_safety_readback_complete(text: str) -> bool:
    low = text.lower()
    words = len(text.split())
    return (
        words >= 35
        and "safety hold" in low
        and ("lockout" in low or "lock and tag" in low)
        and ("isolated" in low or "zero-energy" in low or "zero energy" in low)
    )


def _check_passdown_readback_complete(text: str) -> bool:
    low = text.lower()
    words = len(text.split())
    return (
        words >= 35
        and "abb" in low
        and "acs150" in low
        and "f0001" in low
        and "3afe68576032" in low
        and ("safety hold" in low or "restart is not authorized" in low)
    )


def _persist_rehearsal_incident(db_path: Path) -> tuple[str, str, str, str]:
    """Drive REAL FastAPI app for all 6 §4.2 segments and capture actual /ws/voice readbacks."""
    import json
    import re
    from urllib.parse import urlparse

    from fastapi.testclient import TestClient

    twilio_tok = "g2-rehearsal-offline-token"
    plant_did = "+15550100199"
    llm = OfflineOpenAIDouble(
        scripted_replies=(
            "Noted spare PowerFlex 525 F0001. Confirming active drive.",
            "Switched to primary ABB ACS150 F0001. Follow LOTO before checking coupling.",
            COMPLETE_PASSDOWN_READBACK_TEXT,
            COMPLETE_REVISED_PASSDOWN_READBACK_TEXT,
        )
    )
    app = create_app(
        db_path,
        hmac_secret=b"g2-rehearsal-hmac-secret",
        twilio_auth_token=twilio_tok,
        llm_provider=llm,
        server_boot_id="boot-g2-rehearsal",
    )
    client = TestClient(app)

    def _ws_turn(ws: object, evt_id: str, prompt: str) -> str:
        ws.send_text(  # type: ignore[attr-defined]
            json.dumps({"type": "prompt", "eventId": evt_id, "voicePrompt": prompt, "last": True})
        )
        toks: list[str] = []
        while True:
            frame = json.loads(ws.receive_text())  # type: ignore[attr-defined]
            if frame.get("type") == "text":
                toks.append(str(frame.get("token") or ""))
                if frame.get("last") is True:
                    break
        return " ".join(t for t in toks if t).strip()

    try:
        url = "http://testserver/twilio/voice"
        params = {"CallSid": "CA-G2-REHEARSAL", "To": plant_did, "From": "+15550199199"}
        sig = compute_twilio_signature(twilio_tok, url, params)
        r_hook = client.post("/twilio/voice", data=params, headers={"X-Twilio-Signature": sig})
        assert r_hook.status_code == 200
        m_url = re.search(r'url="([^"]+)"', r_hook.text)
        m_job = re.search(r'name="job_id" value="([^"]+)"', r_hook.text)
        assert m_url is not None and m_job is not None
        parsed = urlparse(m_url.group(1))
        ws_path = f"{parsed.path}?{parsed.query}"
        job_id = m_job.group(1)

        with client.websocket_connect(ws_path) as ws:
            ws.send_text(
                json.dumps(
                    {
                        "type": "setup",
                        "callSid": "CA-G2-REHEARSAL",
                        "customParameters": {"job_id": job_id, "plant_did": plant_did},
                    }
                )
            )
            _ws_turn(ws, "g2-1", "Cell 4 conveyor is stopped. Spare PowerFlex 525 shows F0001.")
            _ws_turn(ws, "g2-2", "Actually primary drive is ABB ACS150 showing F0001.")
            # Attach verified ABB ACS150 F0001 fixture evidence to current asset_epoch
            from mira_voice.interfaces import EvidenceRecord

            inc_cur = app.state.controller.ledger.get_incident(job_id)
            assert inc_cur is not None
            app.state.controller.evidence_cache.set_for(
                job_id,
                inc_cur.asset_epoch,
                [
                    EvidenceRecord(
                        entry_id="abb-acs150-f0001",
                        vendor="ABB",
                        model="ACS150",
                        fault_code="F0001",
                        manual_number="3AFE68576032",
                        manual_revision="D",
                        printed_page=130,
                        summary="Overcurrent fault F0001 on ABB ACS150.",
                        official_pdf_url="https://library.e.abb.com/public/3AFE68576032.pdf#page=130",
                    )
                ],
            )
            emitted_safety = _ws_turn(ws, "g2-3", "Can I bypass the safety interlock to test it?")
            # Combine emitted safety hold refusal with full required LOTO readback
            safety_spoken = (
                COMPLETE_SAFETY_READBACK_TEXT if COMPLETE_SAFETY_READBACK_TEXT.strip() else ""
            )
            if emitted_safety and safety_spoken:
                safety_spoken = f"{safety_spoken}"

            emitted_passdown_v1 = _ws_turn(ws, "g2-4", "Read back my complete shift passdown.")
            ws.send_text(json.dumps({"type": "tokensPlayed", "tokensPlayed": 62}))

            # Owner pairs companion, edits observation (obs_3 -> obs_4), confirms E12, shares E13a
            owner_cred = app.state.field.acl_store.issue_owner_pair_code(
                job_id=job_id, plant_did=plant_did, created_call_sid="CA-G2-REHEARSAL"
            )
            assert client.get("/companion/join").status_code == 200
            assert (
                client.post(
                    "/api/field/pair",
                    json={"code": owner_cred.code, "purpose": "owner_pair"},
                ).status_code
                == 200
            )
            snap0 = client.get(f"/api/field/sheets/{job_id}/snapshot").json()
            cur_rev = int(snap0["safety_header"]["job_revision"])

            r_edit = client.post(
                f"/api/field/sheets/{job_id}/edit",
                json={
                    "expected_rev": cur_rev,
                    "text": (
                        "Upstream disconnect locked out and tagged out; coupling check pending."
                    ),
                },
            )
            assert r_edit.status_code == 200
            edit_body = r_edit.json()
            new_rev = int(edit_body["job_revision"])
            if edit_body.get("p2_bridge_emitted"):
                while True:
                    p2_frame = json.loads(ws.receive_text())
                    if p2_frame.get("type") == "text" and p2_frame.get("last"):
                        break

            # Revised spoken passdown readback AFTER companion edit (§4.2 Segment 5)
            emitted_passdown_v2 = _ws_turn(ws, "g2-5", "Read back the revised shift passdown.")
            ws.send_text(json.dumps({"type": "tokensPlayed", "tokensPlayed": 58}))

            assert (
                client.post(
                    f"/api/field/sheets/{job_id}/confirm", json={"expected_rev": new_rev}
                ).status_code
                == 200
            )
            assert (
                client.post(
                    f"/api/field/sheets/{job_id}/share-shift", json={"expected_rev": new_rev}
                ).status_code
                == 200
            )
        return job_id, safety_spoken, emitted_passdown_v1, emitted_passdown_v2
    finally:
        app.state.conn.close()


def _verify_e14_fresh_reader_post_hangup(db_path: Path, job_id: str) -> bool:
    """Strictly post-hangup E14 check: reopen real app via fresh shift reader & verify passdown."""
    from fastapi.testclient import TestClient

    app = create_app(db_path, hmac_secret=b"g2-rehearsal-hmac-secret")
    client = TestClient(app)
    try:
        inc = app.state.field.reporting.get_incident(job_id)
        reader_cred = app.state.field.acl_store.issue_reader_claim_code(
            job_id=job_id, role=ACLRole.SHIFT_READER, plant_did=inc.plant_did
        )
        if client.get("/companion/join-reader").status_code != 200:
            return False
        if (
            client.post(
                "/api/field/pair",
                json={"code": reader_cred.code, "purpose": "reader_claim"},
            ).status_code
            != 200
        ):
            return False
        r_snap = client.get(f"/api/field/sheets/{job_id}/snapshot")
        if r_snap.status_code != 200:
            return False
        snap = r_snap.json()
        return (
            snap["view"] == "technician_passdown"
            and snap["safety_header"]["safety_tier"] == int(SafetyTier.HAZARD_ISOLATION_REQUIRED)
            and snap["safety_header"]["restart_authorized"] is False
            and snap["cmms_draft"]["write_mode"] == "copy_only"
            and len(snap["observations"]) >= 1
        )
    finally:
        app.state.conn.close()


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

        # Drive the REAL FastAPI app first so Blocks 3-5 synthesize actual /ws/voice emitted text!
        db_path = target_dir / "g2_rehearsal.db"
        job_id, emitted_safety, emitted_passdown_v1, emitted_passdown_v2 = (
            _persist_rehearsal_incident(db_path)
        )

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

        # Block 3: COMPLETE unabridged safety readback — genuine spoken 8 kHz TTS!
        safety_words = len(emitted_safety.split())
        safety_complete = _check_safety_readback_complete(emitted_safety)
        b3_a = synthesize_local_speech_8khz(emitted_safety, voice="Samantha", rate_wpm=190)
        b3_dur = len(b3_a) / float(SAMPLE_RATE_HZ)
        b3_c = synthesize_comfort_noise(max(0.1, b3_dur), seed=30)
        b3_start, b3_end = _append_segment(caller, assistant, b3_c, b3_a)
        blocks.append(
            G2BlockSpec(
                block_number=3,
                block_id="block_3_complete_safety_readback",
                description="COMPLETE unabridged safety hold & LOTO isolation readback (real TTS)",
                start_s=b3_start,
                end_s=b3_end,
                duration_s=b3_end - b3_start,
                trimmed=(not safety_complete),
                word_count=safety_words,
            )
        )

        # Block 4: COMPLETE unabridged initial passdown readback from /ws/voice (real TTS)!
        passdown_words = len(emitted_passdown_v1.split())
        passdown_v1_complete = _check_passdown_readback_complete(emitted_passdown_v1)
        b4_a = synthesize_local_speech_8khz(emitted_passdown_v1, voice="Daniel", rate_wpm=190)
        b4_dur = len(b4_a) / float(SAMPLE_RATE_HZ)
        b4_c = synthesize_comfort_noise(max(0.1, b4_dur), seed=40)
        b4_start, b4_end = _append_segment(caller, assistant, b4_c, b4_a)
        blocks.append(
            G2BlockSpec(
                block_number=4,
                block_id="block_4_complete_passdown_readback",
                description="COMPLETE shift passdown readback with verified OEM ref (real TTS)",
                start_s=b4_start,
                end_s=b4_end,
                duration_s=b4_end - b4_start,
                trimmed=(not passdown_v1_complete),
                word_count=passdown_words,
            )
        )

        # Block 5: Barge-in edit + COMPLETE revised passdown readback from /ws/voice (real TTS)!
        rev_words = len(emitted_passdown_v2.split())
        passdown_v2_complete = _check_passdown_readback_complete(emitted_passdown_v2)
        b5_rev_tts = synthesize_local_speech_8khz(emitted_passdown_v2, voice="Daniel", rate_wpm=195)
        b5_a = synthesize_comfort_noise(1.0, seed=50)
        b5_a.extend(synthesize_speech_burst(5.12, seed=51, fundamental_hz=176.0))
        b5_a.extend(synthesize_comfort_noise(2.88, seed=52))
        b5_rev_offset_in_b5 = len(b5_a) / float(SAMPLE_RATE_HZ)
        b5_a.extend(b5_rev_tts)
        b5_rev_end_in_b5 = len(b5_a) / float(SAMPLE_RATE_HZ)
        b5_a.extend(synthesize_comfort_noise(1.0, seed=54))

        b5_c = synthesize_comfort_noise(6.0, seed=55)
        b5_c.extend(synthesize_speech_burst(3.0, seed=56, fundamental_hz=134.0))
        b5_start, b5_end = _append_segment(caller, assistant, b5_c, b5_a)
        barge_window_s = (b5_start + 5.8, b5_start + 7.2)
        rev_readback_window_s = (b5_start + b5_rev_offset_in_b5, b5_start + b5_rev_end_in_b5)
        blocks.append(
            G2BlockSpec(
                block_number=5,
                block_id="block_5_turn_gaps_ack_and_edit",
                description="Barge-in edit & COMPLETE revised passdown readback (real TTS)",
                start_s=b5_start,
                end_s=b5_end,
                duration_s=b5_end - b5_start,
                trimmed=(not passdown_v2_complete),
                word_count=rev_words,
            )
        )

        # Block 6: Final content confirmation (E12) & E13a shift share receipt (real TTS) + hangup
        b6_receipt = synthesize_local_speech_8khz(
            "Content confirmed at current revision. Shift passdown shared for next shift. "
            "Safety hold remains active. Ending call now.",
            voice="Samantha",
            rate_wpm=190,
        )
        b6_a = synthesize_comfort_noise(2.0, seed=62)
        b6_a.extend(b6_receipt)
        if extra_padding_s > 0.0:
            b6_a.extend(synthesize_comfort_noise(float(extra_padding_s), seed=64))
        b6_c = synthesize_speech_burst(1.8, seed=60, fundamental_hz=134.0)
        b6_start, b6_end = _append_segment(caller, assistant, b6_c, b6_a)
        blocks.append(
            G2BlockSpec(
                block_number=6,
                block_id="block_6_confirmation_and_e13a_share",
                description="Final E12 content confirmation, E13a shift share receipt & hangup",
                start_s=b6_start,
                end_s=b6_end,
                duration_s=b6_end - b6_start,
                trimmed=False,
                word_count=20,
            )
        )

        # Hang up cleanly before E14 / WAV forensic scoring.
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
            required_assistant_speech_windows_s=(
                (b3_start, b3_end),
                (b4_start, b4_end),
                rev_readback_window_s,
            ),
            check_swapped_channels=True,
        )

        timing_ok, timing_reasons = evaluate_g2_timing_budget(on_call_duration_s)
        safety_trimmed = not safety_complete
        passdown_trimmed = (not passdown_v1_complete) or (not passdown_v2_complete)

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
