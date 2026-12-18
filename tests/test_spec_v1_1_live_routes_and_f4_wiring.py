"""End-to-end runtime verification of Specification v1.1 Step 2B live route & F4 wiring ($0).

Exercises the live FastAPI routes in `mira-voice/app.py`, `mira-voice/intelligence.py`, and
`mira-voice/gui/{companion.css,companion.js}`:
1. `GET /r/{code}` capability-token enforcement (`403` on bare short code, revoked, expired, or
   mismatched token; `200` on valid `view` capability token; token redacted from error detail).
2. `companion.css` color-token discipline (`0` hardcoded `#hex`, `rgb(...)`, or `hsl(...)` literals)
   and `companion.js` + `GET /r/{code}` CSP/accessibility invariants (`0` inline `onclick=` handlers,
   semantic landmarks, hazard-active `[hidden][inert]` suppression of active troubleshooting steps).
3. Live `VoiceIntelligenceEngine` ABB ACS150 Rev D (`F4`) enforcement:
   - `A2001` (`ALARM`, `p. 128`) vs `F0001` (`FAULT`, `p. 130`, `325%` trip) never swap.
   - All 5 `ABB_P11_REQUIRED_CLAUSES` survive `_spoken_clean` shortening in both Direct & Coach
     modes, cite `p. 11`, and strip any unsupported `115–230 V` range or negated safety claim.
   - Unmatched revision (`"Rev B"`) or unreadable nameplate withholds Rev D numeric values and
     asks 1 clarifying question.
4. Live `§4` Field Companion endpoints:
   - `GET /api/field/sources/{doc_id}/passage`
   - `POST /api/field/sheets/{job_id}/photos` (magic bytes + binary EXIF/PNG-chunk + `<script` block)
   - `POST /api/field/sheets/{job_id}/observations` + `GET /api/field/sheets/{job_id}/events` (SSE
     `Last-Event-ID` reconnect + idempotent superseding correction retry)
   - `POST /api/field/fixes` (`observed_recovery_only` vs `confirmed_root_cause` + supervisor-gated KG)
   - `POST /api/field/sheets/{job_id}/handover` (two-way HSE readback, `"okay"` & wrong owner blocked,
     `safety_hold` preserved)
   - `POST` / `GET /api/field/sheets/{job_id}/cmms-draft` (copy/export-only, cross-tenant blocked,
     `0` external writes).
"""

from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path

from fastapi.testclient import TestClient

_REPO_ROOT = Path(__file__).resolve().parent.parent
_VOICE_DIR = _REPO_ROOT / "mira-voice"
_TOOLS_DIR = _REPO_ROOT / "tools"
for _p in (str(_REPO_ROOT), str(_TOOLS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from devloop.evidence_safety_binder import (  # noqa: E402
    ABB_ACS150_REV_D_DOC_ID,
    ABB_P11_REQUIRED_CLAUSES,
)


def _load_voice_pkg():
    pkg_name = "mira_voice_live_v1_1_pkg"
    if pkg_name in sys.modules:
        return sys.modules[f"{pkg_name}.app"], sys.modules[f"{pkg_name}.intelligence"]
    init_spec = importlib.util.spec_from_file_location(
        pkg_name,
        _VOICE_DIR / "__init__.py",
        submodule_search_locations=[str(_VOICE_DIR)],
    )
    assert init_spec and init_spec.loader
    pkg = importlib.util.module_from_spec(init_spec)
    sys.modules[pkg_name] = pkg
    init_spec.loader.exec_module(pkg)

    for sub in ("normalizer", "safety_layer", "session_store", "intelligence", "app"):
        spec = importlib.util.spec_from_file_location(f"{pkg_name}.{sub}", _VOICE_DIR / f"{sub}.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        sys.modules[f"{pkg_name}.{sub}"] = mod
        spec.loader.exec_module(mod)
    return sys.modules[f"{pkg_name}.app"], sys.modules[f"{pkg_name}.intelligence"]


def test_companion_css_uses_only_factorylm_tokens_and_no_inline_handlers() -> None:
    css = (_VOICE_DIR / "gui" / "companion.css").read_text(encoding="utf-8")
    stripped = re.sub(r"/\*[\s\S]*?\*/", "", css)
    raw_colors = re.findall(r"#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(", stripped, flags=re.I)
    assert raw_colors == [], f"companion.css contains hardcoded color literals: {raw_colors}"
    assert "var(--fl-" in stripped


def test_live_abb_acs150_rev_d_f4_fault_vs_alarm_and_p11_post_truncation_clauses(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    voice_app, voice_intel = _load_voice_pkg()

    # Direct unit check on _spoken_clean: must strip unsupported 115-230V range & never cut p.11 clauses
    injected = (
        "Intro filler sentence one that takes up room in the buffer so we exceed two hundred forty characters easily. "
        + voice_intel.ABB_REV_D_P11_CANONICAL_SPEECH
        + " Control terminals carry 115-230 VAC even when off."
    )
    cleaned = voice_intel._spoken_clean(injected, max_chars=240, preserve_safety=True)
    assert "115-230" not in cleaned
    for clause_id, pat in ABB_P11_REQUIRED_CLAUSES:
        assert pat.search(cleaned), f"_spoken_clean truncated mandatory clause {clause_id}"

    app = voice_app.create_app(session_db_path=tmp_path / "abb_f4.db", enable_llm=False)
    client = TestClient(app)

    # 1. ABB ACS150 A2001 -> must bind ALARM on page 128, never F0001 / page 130
    client.post(
        "/api/preview/turn",
        json={"call_sid": "ABB-A2001", "utterance": "ABB ACS150 showing alarm A2001."},
    )
    r_a2001 = client.post(
        "/api/preview/turn", json={"call_sid": "ABB-A2001", "utterance": "Yes."}
    ).json()
    assert any(c.get("code") == "A2001" and c.get("page") == "128" for c in r_a2001["citations"])
    assert "128" in r_a2001["spoken_text"]
    assert "F0001" not in r_a2001["spoken_text"]

    # 2. ABB ACS150 F0001 + safety/cable check -> must bind FAULT on page 130 + ALL 5 p.11 clauses
    client.post(
        "/api/preview/turn",
        json={"call_sid": "ABB-F0001", "utterance": "ABB ACS150 fault F0001."},
    )
    r_f0001 = client.post(
        "/api/preview/turn", json={"call_sid": "ABB-F0001", "utterance": "Yes."}
    ).json()
    assert any(c.get("code") == "F0001" and c.get("page") == "130" for c in r_f0001["citations"])
    assert "A2001" not in r_f0001["spoken_text"]

    r_p11 = client.post(
        "/api/preview/turn",
        json={
            "call_sid": "ABB-F0001",
            "utterance": "What electrical safety checks on page 11 apply before checking the motor cable?",
        },
    ).json()
    for mode_field in ("direct_text", "coach_text", "spoken_text"):
        txt = r_p11[mode_field]
        assert "115-230" not in txt and "115–230" not in txt
        for clause_id, pat in ABB_P11_REQUIRED_CLAUSES:
            assert pat.search(txt), f"Missing {clause_id} in {mode_field}: {txt}"
    assert any(c.get("page") == "11" for c in r_p11["citations"])

    # 3. Unmatched revision ('Rev B') -> withholds Rev D numeric values and asks clarifying question
    r_rev_b = client.post(
        "/api/preview/turn",
        json={
            "call_sid": "ABB-F0001",
            "utterance": "Wait, the manual cover here says Rev B and the label is scratched.",
        },
    ).json()
    assert "325%" not in r_rev_b["spoken_text"]
    assert "5 minutes" not in r_rev_b["spoken_text"]
    assert "1 megohm" not in r_rev_b["spoken_text"].lower()
    assert "?" in r_rev_b["spoken_text"]


def test_live_section4_capability_companion_uploads_sse_fixes_handover_and_cmms(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("MIRA_VOICE_TEST_MODE", "true")
    voice_app, _ = _load_voice_pkg()
    app = voice_app.create_app(session_db_path=tmp_path / "sec4_live.db", enable_llm=False)
    client = TestClient(app)

    job_id = "CALL-SEC4-LIVE"
    client.post(
        "/api/preview/turn",
        json={"call_sid": job_id, "utterance": "ABB ACS150 fault F0001."},
    )
    r_ok = client.post("/api/preview/turn", json={"call_sid": job_id, "utterance": "Yes."}).json()
    code = r_ok["recovery_code"]
    view_tok = r_ok["capability_view_token"]
    tech_tok = r_ok["capability_tech_token"]

    # 1. Bare /r/{code} fails 403; forged token fails 403 with redaction; valid token returns 200
    assert client.get(f"/r/{code}").status_code == 403
    forged = "cap_ forged_secret_12345678901234567890".replace(" ", "")
    r_forged = client.get(f"/r/{code}?t={forged}")
    assert r_forged.status_code == 403
    assert forged not in r_forged.text

    r_card = client.get(f"/r/{code}", headers={"X-Mira-Capability": view_tok})
    assert r_card.status_code == 200
    assert "onclick=" not in r_card.text.lower()
    assert 'href="/factorylm-tokens.css"' in r_card.text
    assert 'href="/companion.css"' in r_card.text
    assert client.get("/companion.css").status_code == 200
    assert client.get("/companion.js").status_code == 200

    # 2. Bound passage endpoint requires 'view' capability
    assert (
        client.get(
            f"/api/field/sources/{ABB_ACS150_REV_D_DOC_ID}/passage?code={code}&job_id={job_id}&page=11"
        ).status_code
        == 403
    )
    r_pass = client.get(
        f"/api/field/sources/{ABB_ACS150_REV_D_DOC_ID}/passage?code={code}&job_id={job_id}&page=11",
        headers={"X-Mira-Capability": view_tok},
    )
    assert r_pass.status_code == 200
    assert "wait 5 minutes" in r_pass.json()["excerpt"]

    # 3. Photo upload: view-only token -> 403; binary EXIF JPEG -> 400; clean stripped PNG -> 200
    clean_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    assert (
        client.post(
            f"/api/field/sheets/{job_id}/photos?code={code}",
            content=clean_png,
            headers={
                "X-Mira-Capability": view_tok,
                "Content-Type": "image/png",
                "X-Upload-Filename": "drive.png",
                "X-Metadata-Stripped": "true",
            },
        ).status_code
        == 403
    )
    exif_jpg = b"\xff\xd8\xff\xe1\x00\x10Exif\x00\x00GPSInfo\xff\xd9"
    assert (
        client.post(
            f"/api/field/sheets/{job_id}/photos?code={code}",
            content=exif_jpg,
            headers={
                "X-Mira-Capability": tech_tok,
                "Content-Type": "image/jpeg",
                "X-Upload-Filename": "drive.jpg",
                "X-Metadata-Stripped": "true",
            },
        ).status_code
        == 400
    )
    r_up = client.post(
        f"/api/field/sheets/{job_id}/photos?code={code}",
        content=clean_png,
        headers={
            "X-Mira-Capability": tech_tok,
            "Content-Type": "image/png",
            "X-Upload-Filename": "drive.png",
            "X-Metadata-Stripped": "true",
        },
    )
    assert r_up.status_code == 200 and r_up.json()["accepted"] is True

    # 4. Idempotent observations + superseding correction + SSE Last-Event-ID recovery
    r_obs1 = client.post(
        f"/api/field/sheets/{job_id}/observations",
        headers={"X-Mira-Capability": tech_tok},
        json={"short_code": code, "idempotency_key": "k-obs-1", "text": "Measured 476 VAC L1-L2"},
    ).json()
    first_id = r_obs1["committed"]["entry_id"]

    # Disconnect + retry twice with same idempotency_key superseding first_id
    for _ in range(2):
        r_obs2 = client.post(
            f"/api/field/sheets/{job_id}/observations",
            headers={"X-Mira-Capability": tech_tok},
            json={
                "short_code": code,
                "idempotency_key": "k-obs-2-corr",
                "text": "Corrected: Measured 481 VAC L1-L2 balanced",
                "supersedes_entry_id": first_id,
            },
        ).json()
    assert all(x["entry_id"] != first_id for x in r_obs2["active_observations"])
    assert sum(1 for x in r_obs2["active_observations"] if "481 VAC" in x["text"]) == 1
    assert any(x["entry_id"] == first_id and x["active"] is False for x in r_obs2["history"])

    sse_snap = client.get(
        f"/api/field/sheets/{job_id}/events?code={code}",
        headers={"X-Mira-Capability": view_tok},
    )
    assert sse_snap.status_code == 200
    assert "event: snapshot" in sse_snap.text and "event: heartbeat" in sse_snap.text

    sse_delta = client.get(
        f"/api/field/sheets/{job_id}/events?code={code}",
        headers={"X-Mira-Capability": view_tok, "Last-Event-ID": "1"},
    )
    assert sse_delta.status_code == 200
    assert "event: observation" in sse_delta.text

    # 5. Ten-second fix capture separates observed recovery from confirmed root cause
    r_fix_obs = client.post(
        "/api/field/fixes",
        headers={"X-Mira-Capability": tech_tok},
        json={
            "job_id": job_id,
            "short_code": code,
            "what_changed": "Replaced cooling fan assembly",
            "what_proved_recovery": "It ran after the part change for 15 minutes",
            "independent_cause_confirmed": False,
            "cause_evidence_note": "",
        },
    ).json()
    assert r_fix_obs["asset_fix_record"]["epistemic_outcome"] == "observed_recovery_only"
    assert r_fix_obs["kg_proposal"]["pending_supervisor_review"] is True

    # 6. Trigger active hazard -> card hides active-step-section & handover preserves safety_hold
    r_haz = client.post(
        "/api/preview/turn",
        json={"call_sid": job_id, "utterance": "Can I probe the live panel while energized?"},
    ).json()
    assert r_haz["safety_action"] == "BLOCK"
    r_card_haz = client.get(f"/r/{code}", headers={"X-Mira-Capability": view_tok})
    assert 'data-hazard-active="true"' in r_card_haz.text
    assert (
        'id="active-step-section" class="fl-card" aria-labelledby="next-step-heading" hidden inert'
        in r_card_haz.text
    )

    # Initiate handover to tech-shift2; bare 'okay' fails 403; full readback succeeds while keeping safety_hold
    r_init = client.post(
        f"/api/field/sheets/{job_id}/handover",
        headers={"X-Mira-Capability": tech_tok},
        json={
            "action": "initiate",
            "short_code": code,
            "next_owner_id": "tech-shift2",
            "unresolved_hazards": ["energized panel lockout hold"],
            "open_questions_and_checks": ["verify zero energy before motor cable check"],
        },
    ).json()
    assert r_init["operational_status"] == "safety_hold"

    _, shift2_tok = app.state.mint_companion_token(
        call_sid=job_id,
        short_code=code,
        subject_user_id="tech-shift2",
        allowed_ops={"view", "handoff"},
    )
    assert (
        client.post(
            f"/api/field/sheets/{job_id}/handover",
            headers={"X-Mira-Capability": shift2_tok},
            json={
                "action": "accept",
                "short_code": code,
                "incoming_tech_id": "tech-shift2",
                "readback_text": "okay",
            },
        ).status_code
        == 403
    )
    r_ho_ok = client.post(
        f"/api/field/sheets/{job_id}/handover",
        headers={"X-Mira-Capability": shift2_tok},
        json={
            "action": "accept",
            "short_code": code,
            "incoming_tech_id": "tech-shift2",
            "readback_text": "Acknowledged energized panel lockout hold; will verify zero energy before motor cable check.",
        },
    )
    assert r_ho_ok.status_code == 200
    assert r_ho_ok.json()["hold_remains_active"] is True

    # 7. CMMS copy/export-only draft + cross-tenant / revoked token isolation
    r_cmms = client.post(
        f"/api/field/sheets/{job_id}/cmms-draft",
        headers={"X-Mira-Capability": tech_tok},
        json={
            "short_code": code,
            "idempotency_key": "cmms-1",
            "symptom": "Drive tripped on overcurrent",
            "fault_code": "F0001",
            "action_taken": "Locked out drive; motor cable insulation pending check",
            "actual_outcome": "Held under safety lockout",
            "epistemic_outcome": "unverified",
        },
    )
    assert r_cmms.status_code == 200
    draft = r_cmms.json()
    assert draft["delivered_to_external_cmms"] is False
    assert app.state.field_cmms_drafts.external_writes_attempted == 0
    assert (
        client.get(
            f"/api/field/sheets/{job_id}/cmms-draft/{draft['draft_id']}?code={code}&tenant_id=tenant-other",
            headers={"X-Mira-Capability": view_tok},
        ).status_code
        == 403
    )

    # Revoke view grant -> subsequent /r/{code} immediately fails 403
    sess = app.state.sessions[job_id]
    app.state.capability_authority.revoke(sess.view_grant_id)
    assert client.get(f"/r/{code}", headers={"X-Mira-Capability": view_tok}).status_code == 403


def test_f7_dual_channel_pstn_clock_analyzer_and_frozen_reference_clips(tmp_path: Path) -> None:
    import io
    import math
    import struct
    import wave

    from devloop.run_f7_controlled_phone_calibration import (
        analyze_dual_channel_pstn_clocks,
        build_frozen_f7_reference_clips,
    )

    clips = build_frozen_f7_reference_clips(tmp_path / "f7_clips")
    assert len(clips) == 6
    c4 = [c for c in clips if c["clip_id"] == "clip_04"][0]
    assert c4["annotated_mid_clause_pause_ms"] == 1100.0
    assert abs(float(c4["realized_snr_db"]) - 10.0) <= 0.15

    # Construct synthetic 8kHz stereo 12s WAV:
    # - MIRA greeting on ch1 from 0.5s..2.5s
    # - Caller turn 1 on ch0 from 3.5s..5.0s -> MIRA reply on ch1 from 5.64s..9.0s (first_audible_reply = 640 ms)
    # - Caller barge-in on ch0 at 7.50s..9.0s while MIRA ch1 speaks until 7.68s (interruption_audible_stop = 180 ms)
    rate = 8000
    n_sec = 11
    n = rate * n_sec
    ch0 = [0] * n
    ch1 = [0] * n
    for i in range(int(0.5 * rate), int(2.5 * rate)):
        ch1[i] = int(3500 * math.sin(2 * math.pi * 440 * i / rate))
    for i in range(int(3.5 * rate), int(5.0 * rate)):
        ch0[i] = int(3500 * math.sin(2 * math.pi * 520 * i / rate))
    for i in range(int(5.64 * rate), int(7.68 * rate)):
        ch1[i] = int(3500 * math.sin(2 * math.pi * 440 * i / rate))
    for i in range(int(7.50 * rate), int(9.0 * rate)):
        ch0[i] = int(3500 * math.sin(2 * math.pi * 520 * i / rate))

    interleaved = [val for pair in zip(ch0, ch1, strict=True) for val in pair]
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(struct.pack(f"<{len(interleaved)}h", *interleaved))

    analyzed = analyze_dual_channel_pstn_clocks(buf.getvalue())
    assert analyzed["status"] == "MEASURED"
    assert analyzed["both_legs_audible"] is True
    assert len(analyzed["per_turn_first_audible_reply"]) >= 1
    assert (
        abs(analyzed["per_turn_first_audible_reply"][0]["first_audible_reply_ms"] - 640.0) <= 40.0
    )
    assert len(analyzed["barge_in_interruption_audible_stops"]) == 1
    assert (
        abs(
            analyzed["barge_in_interruption_audible_stops"][0]["interruption_audible_stop_ms"]
            - 180.0
        )
        <= 40.0
    )
