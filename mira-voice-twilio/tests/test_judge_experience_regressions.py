"""Permanent automated regressions codifying every Human Judge Evaluation (#92) finding.

Guards:
  (a) Flagship demo sentence ("It is actually an ABB ACS150 showing F0001 and the drive
      display went dark before the trip") preserves F0001, populates citations_by_job +
      SSE citation_verified, passes verified OEM summary into voice context, and renders
      verified 3AFE68576032 Rev D, p. 130 citation in headless Chromium.
  (b) Zero internal spec jargon (E12, E13a, E13b, §8.1.1, §8.1.2, D7) in visible rendered
      Companion UI text across Owner, Shift Reader, and Management Reader views.
  (c) OfflineOpenAIDouble returns genuinely helpful, equipment- and OEM-aware replies
      instead of identical robotic "Acknowledged turn..." stubs.
  (d) Management Summary preview + #btn-management-reader-code (strictly 403 before
      approval, 200 after approval, opens pinned clean Management Report in incognito
      Chromium with zero private/retired notes, revokes live over SSE).
  (e) scripts/demo_local_call.py --oneshot runs cleanly against loopback 127.0.0.1 and
      outputs a redeemable 6-digit pairing code + verified ABB ACS150 citation.
  (f) Mobile 390x844 & Desktop 1280x800 have zero horizontal overflow and accurate
      withdrawal copy ("Use the confirmed equipment shown in Confirmed Equipment.").
"""

from __future__ import annotations

import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import uvicorn
from playwright.sync_api import sync_playwright
from websockets.sync import client as ws_sync

from mira_voice.app import create_app
from mira_voice.interfaces import LLMRequest, ObservationScope
from mira_voice.openai_adapter import OfflineOpenAIDouble
from mira_voice.ws_gateway import compute_twilio_signature

PKG_ROOT = Path(__file__).resolve().parent.parent
SPEC_JARGON_RE = re.compile(r"\b(?:E12|E13a|E13b|D7)\b|§8\.1\.1|§8\.1\.2")
FLAGSHIP_SENTENCE = (
    "It is actually an ABB ACS150 showing F0001 and the drive display went dark before the trip."
)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _start_loopback_server(app: object, port: int) -> tuple[uvicorn.Server, threading.Thread]:
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")  # type: ignore[arg-type]
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        try:
            r = httpx.get(f"http://127.0.0.1:{port}/health", timeout=0.5)
            if r.status_code == 200:
                return server, thread
        except Exception:
            time.sleep(0.05)
    raise RuntimeError("Loopback Uvicorn server failed to start within 10s")


def _ws_turn_sync(ws: ws_sync.ClientConnection, prompt_id: str, text: str) -> str:
    ws.send(
        json.dumps(
            {
                "type": "prompt",
                "voicePrompt": text,
                "promptId": prompt_id,
                "lang": "en-US",
                "last": True,
            }
        )
    )
    chunks: list[str] = []
    while True:
        msg = json.loads(ws.recv(timeout=5.0))
        if msg.get("type") == "text":
            tok = str(msg.get("token", ""))
            if tok:
                chunks.append(tok)
            if msg.get("last") is True:
                break
    return "".join(chunks).strip()


def test_offline_openai_double_is_equipment_and_oem_aware() -> None:
    """Finding #3: OfflineOpenAIDouble must not emit identical robotic stubs."""
    double = OfflineOpenAIDouble()

    turn1 = double.complete_turn(
        LLMRequest(
            job_id="job-j1",
            turn_id="turn-1",
            prompt_text=(
                "job=job-j1 equipment=Allen-Bradley PowerFlex 525 fault=F007 "
                "asset_epoch=1 safety_tier=0 | utterance: Line 2 is PowerFlex 525 F007"
            ),
            store=False,
        )
    )
    turn2 = double.complete_turn(
        LLMRequest(
            job_id="job-j1",
            turn_id="turn-2",
            prompt_text=(
                "job=job-j1 equipment=ABB ACS150 fault=F0001 asset_epoch=2 safety_tier=0 "
                "| verified_oem_evidence: [abb-acs150-f0001] ABB ACS150 F0001 "
                "(pub 3AFE68576032 Rev D p.130): Overcurrent trip at 325% nominal current. "
                f"| utterance: {FLAGSHIP_SENTENCE}"
            ),
            store=False,
        )
    )
    turn3 = double.complete_turn(
        LLMRequest(
            job_id="job-j1",
            turn_id="turn-3",
            prompt_text=(
                "job=job-j1 equipment=ABB ACS150 fault=unknown asset_epoch=2 safety_tier=0 "
                "| utterance: The fault code display is unreadable."
            ),
            store=False,
        )
    )

    assert "Acknowledged turn" not in turn1.reply_text
    assert "Acknowledged turn" not in turn2.reply_text
    assert turn1.reply_text != turn2.reply_text
    assert "PowerFlex 525" in turn1.reply_text and "F007" in turn1.reply_text
    assert "ABB ACS150" in turn2.reply_text and "F0001" in turn2.reply_text
    assert "3AFE68576032" in turn2.reply_text and "p.130" in turn2.reply_text
    assert "Overcurrent trip" in turn2.reply_text
    assert "unreadable" in turn3.reply_text.lower()


def test_flagship_sentence_preserves_f0001_and_followup_dark_display_never_wipes_code(
    tmp_path: Path,
) -> None:
    """Finding #1: Historical 'display went dark' must NEVER wipe explicit or confirmed F0001."""
    app = create_app(tmp_path / "flagship_unit.db", hmac_secret=b"flagship-unit-secret")
    ctrl = app.state.controller
    job_id = "job-flagship-1"
    ctrl.load_or_create_incident(job_id=job_id, plant_did="+15550100111", call_sid="CA_FLAG_1")

    # Turn 1: Initial wrong drive PowerFlex 525 F007
    inc1, _, _, _ = ctrl.process_equipment_and_observations(
        job_id=job_id,
        utterance="Line 2 conveyor is down, I think it is a PowerFlex 525 showing F007.",
    )
    assert inc1.confirmed_model == "PowerFlex 525"
    assert inc1.confirmed_code == "F007"

    # Turn 2: Exact flagship judge sentence with "display went dark before the trip"
    inc2, ident2, _, corrected2 = ctrl.process_equipment_and_observations(
        job_id=job_id,
        utterance=FLAGSHIP_SENTENCE,
    )
    assert corrected2 is True
    assert inc2.confirmed_vendor == "ABB"
    assert inc2.confirmed_model == "ACS150"
    assert inc2.confirmed_code == "F0001"
    assert ident2.primary_fault_code == "F0001"
    assert job_id in app.state.field.citations_by_job
    cites = app.state.field.citations_by_job[job_id]
    assert len(cites) == 1
    assert cites[0].manual_number == "3AFE68576032"
    assert cites[0].manual_revision == "Rev D"
    assert cites[0].printed_page == 130

    # Turn 3: Follow-up mentioning "display went dark" on same drive must NOT wipe F0001
    inc3, ident3, _, corrected3 = ctrl.process_equipment_and_observations(
        job_id=job_id,
        utterance="Just to note, the drive display went dark right before the trip.",
    )
    assert corrected3 is False
    assert inc3.confirmed_vendor == "ABB"
    assert inc3.confirmed_model == "ACS150"
    assert inc3.confirmed_code == "F0001"
    assert ident3.primary_fault_code == "F0001"


def test_flagship_e2e_chromium_dejargon_mgmt_preview_reader_code_and_mobile_copy(
    tmp_path: Path,
) -> None:
    """Findings #1, #2, #3, #4, #5, #6 verified end-to-end in real headless Chromium."""
    twilio_tok = "judge-e2e-token"
    plant_did = "+15550100888"
    app = create_app(
        tmp_path / "judge_e2e.db",
        hmac_secret=b"judge-e2e-secret",
        twilio_auth_token=twilio_tok,
        offline_only=True,
    )
    app.state.field.acl_store.register_plant(
        plant_did=plant_did, plant_name="Plant Judge", pin="4242"
    )

    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"
    server, thread = _start_loopback_server(app, port)

    try:
        webhook_url = f"{base_url}/twilio/voice"
        params = {"CallSid": "CA_JUDGE_E2E", "To": plant_did, "From": "+15550199888"}
        sig = compute_twilio_signature(twilio_tok, webhook_url, params)
        r_hook = httpx.post(webhook_url, data=params, headers={"X-Twilio-Signature": sig})
        assert r_hook.status_code == 200
        m_url = re.search(r'url="([^"]+)"', r_hook.text)
        m_job = re.search(r'name="job_id" value="([^"]+)"', r_hook.text)
        assert m_url is not None and m_job is not None
        ws_url = m_url.group(1)
        job_id = m_job.group(1)

        with ws_sync.connect(ws_url) as ws:
            ws.send(
                json.dumps(
                    {
                        "type": "setup",
                        "callSid": "CA_JUDGE_E2E",
                        "customParameters": {"job_id": job_id, "plant_did": plant_did},
                    }
                )
            )
            reply1 = _ws_turn_sync(
                ws,
                "j-1",
                "Line 2 conveyor is down, I think it is a PowerFlex 525 showing F007.",
            )
            assert "PowerFlex 525" in reply1

            reply2 = _ws_turn_sync(ws, "j-2", FLAGSHIP_SENTENCE)
            assert "ABB ACS150" in reply2
            assert "F0001" in reply2
            assert "3AFE68576032" in reply2

            reply3 = _ws_turn_sync(ws, "j-3", "Put the guide on my phone.")
            digits = re.findall(r"\d", reply3)
            assert len(digits) >= 6
            owner_code = "".join(digits[:6])

        # Add a private technician note so we can prove management preview & reader exclude it
        app.state.field.reporting.record_private_edit(
            job_id,
            "Private coaching note: double-check breaker panel label next shift.",
            scope=ObservationScope.INCIDENT,
            fact_domain="private_note",
        )

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                # 1. Owner pairs on mobile 390x844
                owner_ctx = browser.new_context(viewport={"width": 390, "height": 844})
                owner_page = owner_ctx.new_page()
                owner_page.goto(f"{base_url}/companion/join", wait_until="networkidle")
                owner_page.fill("#pair-code-input", owner_code)
                owner_page.click("#pair-form button[type='submit']")
                owner_page.wait_for_selector("#owner-controls:not(.hidden)", timeout=5000)

                # (a) Verified ABB ACS150 F0001 citation rendered from flagship sentence
                cite_text = owner_page.inner_text("#d7-citations-list")
                assert "ABB ACS150" in cite_text
                assert "F0001" in cite_text
                assert "3AFE68576032" in cite_text
                assert "Rev D" in cite_text
                assert "p. 130" in cite_text

                # (b) Zero internal spec jargon anywhere in visible rendered Owner UI
                owner_visible = owner_page.inner_text("body")
                assert SPEC_JARGON_RE.search(owner_visible) is None, (
                    f"Spec jargon leaked into Owner UI: {SPEC_JARGON_RE.findall(owner_visible)}"
                )
                assert "Confirm Passdown" in owner_visible
                assert "Share with Next Shift" in owner_visible
                assert "Approve Management Summary" in owner_visible
                assert "Verified OEM Manual" in owner_visible

                # (f) Mobile 390x844 zero horizontal overflow + accurate withdrawal copy
                assert owner_page.evaluate(
                    "() => document.documentElement.scrollWidth <= window.innerWidth + 2"
                )
                withdrawal = owner_page.inner_text("#tech-withdrawal-note")
                assert (
                    "Earlier drive identification withdrawn. "
                    "Use the confirmed equipment shown in Confirmed Equipment."
                ) in withdrawal
                assert "confirmed equipment above" not in withdrawal

                # Desktop 1280x800 zero horizontal overflow
                owner_page.set_viewport_size({"width": 1280, "height": 800})
                assert owner_page.evaluate(
                    "() => document.documentElement.scrollWidth <= window.innerWidth + 2"
                )

                # (d) Before approval: Management preview shows not approved, and
                # POST /management-reader-code strictly returns 403
                assert "Not yet approved for management" in owner_page.inner_text(
                    "#owner-management-preview"
                )
                pre_status = owner_page.evaluate(
                    """async (jobId) => {
                        const r = await fetch(
                            `/api/field/sheets/${encodeURIComponent(jobId)}/management-reader-code`,
                            { method: 'POST', credentials: 'same-origin' }
                        );
                        return r.status;
                    }""",
                    job_id,
                )
                assert pre_status == 403

                # Confirm Passdown + Approve Management Summary
                owner_page.click("#btn-confirm-content")
                owner_page.wait_for_function(
                    "() => document.getElementById('release-state-meta')"
                    ".innerText.includes('Content: confirmed')",
                    timeout=5000,
                )
                owner_page.click("#btn-approve-management")
                owner_page.wait_for_function(
                    "() => document.getElementById('release-state-meta')"
                    ".innerText.includes('Mgmt: approved')",
                    timeout=5000,
                )

                # Owner preview now shows approved verified findings (and excludes private_note)
                preview_text = owner_page.inner_text("#owner-management-preview")
                assert "Approved · rev" in preview_text
                assert "Observed fault code F0001 on ACS150" in preview_text
                assert "Private coaching note" not in preview_text

                # Click Generate Management Reader Code -> 200 with 6-digit code
                owner_page.click("#btn-management-reader-code")
                owner_page.wait_for_selector(
                    "#management-reader-code-panel:not(.hidden)", timeout=5000
                )
                mgmt_code = owner_page.inner_text("#management-reader-code-value").strip()
                assert re.fullmatch(r"\d{6}", mgmt_code), f"Invalid mgmt code: {mgmt_code!r}"

                # 2. Incognito Chromium Management Reader opens pinned Management Report
                mgmt_ctx = browser.new_context(viewport={"width": 390, "height": 844})
                mgmt_page = mgmt_ctx.new_page()
                mgmt_page.goto(f"{base_url}/companion/join-reader", wait_until="networkidle")
                mgmt_page.fill("#pair-code-input", mgmt_code)
                mgmt_page.click("#pair-form button[type='submit']")
                mgmt_page.wait_for_selector("#management-summary-view:not(.hidden)", timeout=5000)

                mgmt_visible = mgmt_page.inner_text("body")
                assert SPEC_JARGON_RE.search(mgmt_visible) is None, (
                    f"Spec jargon leaked into Management UI: {SPEC_JARGON_RE.findall(mgmt_visible)}"
                )
                assert "Management Report" in mgmt_visible
                assert "Observed fault code F0001 on ACS150" in mgmt_visible
                assert "Private coaching note" not in mgmt_visible
                assert "Earlier drive identification withdrawn" not in mgmt_visible
                assert mgmt_page.is_hidden("#tech-passdown-view")
                assert mgmt_page.is_hidden("#owner-controls")

                # Live SSE revocation: owner revokes management -> incognito closes cleanly
                owner_page.click("#btn-revoke-management")
                mgmt_page.wait_for_selector("#revoked-banner:not(.hidden)", timeout=5000)
                assert mgmt_page.inner_text("#conn-pill").strip() == "Revoked"

                mgmt_ctx.close()
                owner_ctx.close()
            finally:
                browser.close()
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)


def test_demo_local_call_oneshot_produces_redeemable_code_and_verified_citation(
    tmp_path: Path,
) -> None:
    """Finding #2: scripts/demo_local_call.py --oneshot works cleanly against loopback."""
    twilio_tok = "oneshot-test-token"
    plant_did = "+15550100100"
    app = create_app(
        tmp_path / "oneshot.db",
        hmac_secret=b"oneshot-test-secret",
        twilio_auth_token=twilio_tok,
        offline_only=True,
    )
    app.state.field.acl_store.register_plant(
        plant_did=plant_did, plant_name="Plant Oneshot", pin="4242"
    )

    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"
    server, thread = _start_loopback_server(app, port)

    try:
        script_path = PKG_ROOT / "scripts" / "demo_local_call.py"
        env = dict(os.environ)
        env["TWILIO_AUTH_TOKEN"] = twilio_tok
        proc = subprocess.run(
            [sys.executable, str(script_path), "--oneshot", "--base-url", base_url],
            cwd=str(PKG_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        assert proc.returncode == 0, f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        assert "3AFE68576032 Rev D, p. 130" in proc.stdout
        assert f"{base_url}/companion/join" in proc.stdout

        m_code = re.search(r"PAIRING_CODE:\s*(\d{6})", proc.stdout)
        assert m_code is not None, f"Missing PAIRING_CODE in output:\n{proc.stdout}"
        pairing_code = m_code.group(1)

        # Prove the printed 6-digit pairing code is genuinely redeemable over HTTP
        with httpx.Client(base_url=base_url) as client:
            r_join = client.get("/companion/join")
            assert r_join.status_code == 200
            r_pair = client.post(
                "/api/field/pair",
                json={"code": pairing_code, "purpose": "owner_pair"},
            )
            assert r_pair.status_code == 200, r_pair.text
            job_id = r_pair.json()["job_id"]
            r_snap = client.get(f"/api/field/sheets/{job_id}/snapshot")
            assert r_snap.status_code == 200
            snap = r_snap.json()
            assert snap["equipment"]["confirmed_vendor"] == "ABB"
            assert snap["equipment"]["confirmed_model"] == "ACS150"
            assert snap["equipment"]["confirmed_code"] == "F0001"
            assert snap["safety_header"]["hazard_active"] is True
            assert len(snap["citations"]) == 1
            assert snap["citations"][0]["manual_number"] == "3AFE68576032"
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)
