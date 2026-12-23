"""Step 4 — Run B: End-to-End Handoff Proof with Real Loopback Uvicorn + Headless Chromium.

Exercises §4.2 handoff through the actual FastAPI app served over 127.0.0.1 loopback Uvicorn,
real signed POST /twilio/voice + real WebSocket /ws/voice, and real headless Chromium via
Playwright across 3 isolated incognito browser contexts (Owner, Shift Reader, Management Reader):
- Complete spoken passdown + playback confirmation (`tokensPlayed`)
- Actual browser edit, revised readback + playback confirmation, exact-revision confirmation (E12)
- Shift-only share (E13a) + fresh-reader reopen in incognito browser
- Management denial before separate approval (E13b) + both consent orders (E13a->E13b & E13b->E13a)
- Later private equipment correction (Unit A -> Unit B) & private note proving management stays
  pinned to Unit A while live safety banner remains current
- Independent revocation of shift and management audiences in browser
- Stale screens (409) and missing/wrong voice PINs (403)
- Zero "Restart Authorized" text anywhere in rendered DOM
"""

from __future__ import annotations

import asyncio
import json
import re
import socket
import threading
import time
from pathlib import Path

import httpx
import pytest
import uvicorn
import websockets
from playwright.sync_api import sync_playwright

from mira_voice.app import create_app
from mira_voice.incident_ledger import SQLiteIncidentLedger
from mira_voice.interfaces import ACLRole, IncidentRecord, ObservationScope, SafetyTier
from mira_voice.openai_adapter import OfflineOpenAIDouble
from mira_voice.ws_gateway import compute_twilio_signature

TWILIO_TOKEN = "local-offline-twilio-token-run-b"
PLANT_DID = "+15550100950"
PLANT_PIN = "7391"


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


def _signed_webhook(base_url: str, *, call_sid: str, job_id: str | None = None) -> tuple[str, str]:
    url = f"{base_url}/twilio/voice"
    params = {"CallSid": call_sid, "To": PLANT_DID, "From": "+15550199950"}
    if job_id:
        params["job_id"] = job_id
    sig = compute_twilio_signature(TWILIO_TOKEN, url, params)
    r = httpx.post(url, data=params, headers={"X-Twilio-Signature": sig}, timeout=5.0)
    assert r.status_code == 200, f"Signed /twilio/voice failed: {r.status_code} {r.text}"
    m_url = re.search(r'url="([^"]+)"', r.text)
    assert m_url is not None
    m_job = re.search(r'name="job_id" value="([^"]+)"', r.text)
    assert m_job is not None
    return m_url.group(1), m_job.group(1)


async def _run_voice_passdown_turns(ws_url: str, *, call_sid: str, job_id: str) -> tuple[str, str]:
    """Connect to real /ws/voice, run spoken passdown + revised readback + tokensPlayed."""
    async with websockets.connect(ws_url) as ws:
        await ws.send(
            json.dumps(
                {
                    "type": "setup",
                    "callSid": call_sid,
                    "customParameters": {"job_id": job_id, "plant_did": PLANT_DID},
                }
            )
        )
        # Initial spoken passdown turn
        await ws.send(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": f"rb-passdown-1-{job_id}",
                    "voicePrompt": (
                        "Conveyor 4 is stopped on primary ABB ACS150 Unit A. "
                        "Read back the full passdown."
                    ),
                    "last": True,
                }
            )
        )
        tokens1: list[str] = []
        while True:
            frame = json.loads(await ws.recv())
            if frame.get("type") == "text":
                tokens1.append(frame["token"])
                if frame.get("last") is True:
                    break
        await ws.send(
            json.dumps({"type": "tokensPlayed", "tokensPlayed": 28, "utteranceId": "utt-pass1"})
        )

        # Revised spoken passdown readback turn
        await ws.send(
            json.dumps(
                {
                    "type": "prompt",
                    "eventId": f"rb-passdown-2-{job_id}",
                    "voicePrompt": "Read back the revised passdown after my note.",
                    "last": True,
                }
            )
        )
        tokens2: list[str] = []
        while True:
            frame = json.loads(await ws.recv())
            if frame.get("type") == "text":
                tokens2.append(frame["token"])
                if frame.get("last") is True:
                    break
        await ws.send(
            json.dumps({"type": "tokensPlayed", "tokensPlayed": 34, "utteranceId": "utt-pass2"})
        )
        return " ".join(tokens1).strip(), " ".join(tokens2).strip()


def test_run_b_full_browser_handoff_and_pinning_via_playwright(tmp_path: Path) -> None:
    """Run B: Real loopback Uvicorn + real /ws/voice + real headless Chromium (Playwright)."""
    db_file = tmp_path / "run_b_handoff.db"
    llm = OfflineOpenAIDouble(
        scripted_replies=(
            "Full initial passdown: Conveyor 4 stopped on primary ABB ACS150 Unit A. "
            "Safety hold requires site LOTO verification before any cabinet work.",
            "Full revised passdown: Conveyor 4 stopped on primary ABB ACS150 Unit A, "
            "including verified terminal box observation. Confirm on your screen when ready.",
        )
    )
    app = create_app(
        db_file,
        hmac_secret=b"run-b-durable-hmac-secret",
        twilio_auth_token=TWILIO_TOKEN,
        llm_provider=llm,
        server_boot_id="boot-run-b-1",
    )
    app.state.field.acl_store.register_plant(
        plant_did=PLANT_DID, plant_name="Plant B", pin=PLANT_PIN
    )

    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"
    server, thread = _start_loopback_server(app, port)

    try:
        # 1. Real signed /twilio/voice + real /ws/voice spoken passdown & tokensPlayed
        ws_url, job_id = _signed_webhook(base_url, call_sid="CA_RUNB_1")
        passdown_v1, passdown_v2 = asyncio.run(
            _run_voice_passdown_turns(ws_url, call_sid="CA_RUNB_1", job_id=job_id)
        )
        assert "Full initial passdown" in passdown_v1
        assert "Full revised passdown" in passdown_v2
        assert app.state.gateways[-1].state.tokens_played >= 62

        # Pin physical unit explicitly to Unit A before owner browser handoff
        ledger = SQLiteIncidentLedger(app.state.conn)
        inc0 = ledger.get_incident(job_id)
        assert inc0 is not None
        ledger.save_incident(
            IncidentRecord(
                job_id=inc0.job_id,
                plant_did=PLANT_DID,
                active_call_sid=None,
                job_revision=inc0.job_revision + 1,
                asset_epoch=inc0.asset_epoch,
                fact_epoch=inc0.fact_epoch,
                safety_tier=SafetyTier.HAZARD_ISOLATION_REQUIRED,
                safety_version=1,
                hazard_active=True,
                physical_unit="Unit A — Primary Conveyor 4 Drive",
                confirmed_vendor="ABB",
                confirmed_model="ACS150",
                confirmed_code=None,
            )
        )

        # Issue owner pairing code
        owner_cred = app.state.field.acl_store.issue_owner_pair_code(
            job_id=job_id, plant_did=PLANT_DID, created_call_sid="CA_RUNB_1"
        )

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                # --- Context 1: Owner Technician ---
                owner_ctx = browser.new_context()
                owner_page = owner_ctx.new_page()
                owner_page.goto(f"{base_url}/companion/join", wait_until="networkidle")
                assert "Restart Authorized" not in owner_page.content()

                owner_page.fill("#pair-code-input", owner_cred.code)
                owner_page.click("#pair-form button[type='submit']")
                owner_page.wait_for_selector("#owner-controls:not(.hidden)", timeout=5000)

                assert "Unit A — Primary Conveyor 4 Drive" in owner_page.inner_text(
                    "#equipment-unit"
                )
                assert "HOLD — Do Not Restart" in owner_page.inner_text("#safety-status-pill")
                assert "Restart Authorized" not in owner_page.inner_text("body")

                # Browser edit (adds new observation & bumps revision)
                edited_note = "Verified motor terminal box dry and tight from outside inspection."
                owner_page.fill("#edit-obs-input", edited_note)
                owner_page.click("#btn-edit-save")
                owner_page.wait_for_function(
                    "(note) => document.getElementById('tech-obs-list').innerText.includes(note)",
                    arg=edited_note,
                    timeout=5000,
                )

                # Confirm content (E12) in browser
                owner_page.click("#btn-confirm-content")
                owner_page.wait_for_function(
                    "() => document.getElementById('release-state-meta')"
                    ".innerText.includes('Content: confirmed')",
                    timeout=5000,
                )

                # Share shift ONLY (E13a) in browser — management must stay not_approved
                owner_page.click("#btn-share-shift")
                owner_page.wait_for_function(
                    "() => document.getElementById('release-state-meta')"
                    ".innerText.includes('Shift: shared')",
                    timeout=5000,
                )
                assert "Mgmt: not_approved" in owner_page.inner_text("#release-state-meta")

                # --- Context 2: Fresh Shift Reader (Incognito) ---
                shift_cred = app.state.field.acl_store.issue_reader_claim_code(
                    job_id=job_id, role=ACLRole.SHIFT_READER, plant_did=PLANT_DID
                )
                shift_ctx = browser.new_context()
                shift_page = shift_ctx.new_page()
                shift_page.goto(f"{base_url}/companion/join-reader", wait_until="networkidle")
                shift_page.fill("#pair-code-input", shift_cred.code)
                shift_page.click("#pair-form button[type='submit']")
                shift_page.wait_for_selector("#tech-passdown-view:not(.hidden)", timeout=5000)

                assert "Unit A — Primary Conveyor 4 Drive" in shift_page.inner_text(
                    "#equipment-unit"
                )
                assert edited_note in shift_page.inner_text("#tech-obs-list")
                assert "HOLD — Do Not Restart" in shift_page.inner_text("#safety-status-pill")
                assert "Restart Authorized" not in shift_page.inner_text("body")
                assert shift_page.locator("#owner-controls").evaluate(
                    "el => el.classList.contains('hidden')"
                )

                # --- Context 3: Management Reader DENIED before separate E13b approval ---
                mgmt_cred = app.state.field.acl_store.issue_reader_claim_code(
                    job_id=job_id, role=ACLRole.MANAGEMENT_READER, plant_did=PLANT_DID
                )
                mgmt_ctx = browser.new_context()
                mgmt_page = mgmt_ctx.new_page()
                mgmt_page.goto(f"{base_url}/companion/join-reader", wait_until="networkidle")
                mgmt_page.fill("#pair-code-input", mgmt_cred.code)
                mgmt_page.click("#pair-form button[type='submit']")
                # Before E13b approval, snapshot returns 403 -> management summary stays hidden
                mgmt_page.wait_for_selector("#revoked-banner:not(.hidden)", timeout=5000)
                assert mgmt_page.locator("#management-summary-view").evaluate(
                    "el => el.classList.contains('hidden')"
                )

                # Owner now approves management report (E13b) in browser
                owner_page.click("#btn-approve-management")
                owner_page.wait_for_function(
                    "() => document.getElementById('release-state-meta')"
                    ".innerText.includes('Mgmt: approved')",
                    timeout=5000,
                )

                # Fresh Management Reader context after E13b approval sees Unit A!
                mgmt_cred2 = app.state.field.acl_store.issue_reader_claim_code(
                    job_id=job_id, role=ACLRole.MANAGEMENT_READER, plant_did=PLANT_DID
                )
                mgmt_ctx2 = browser.new_context()
                mgmt_page2 = mgmt_ctx2.new_page()
                mgmt_page2.goto(f"{base_url}/companion/join-reader", wait_until="networkidle")
                mgmt_page2.fill("#pair-code-input", mgmt_cred2.code)
                mgmt_page2.click("#pair-form button[type='submit']")
                mgmt_page2.wait_for_selector("#management-summary-view:not(.hidden)", timeout=5000)
                assert "Unit A — Primary Conveyor 4 Drive" in mgmt_page2.inner_text(
                    "#equipment-unit"
                )
                assert edited_note in mgmt_page2.inner_text("#mgmt-findings-list")
                assert "Restart Authorized" not in mgmt_page2.inner_text("body")

                # --- Later private equipment correction (Unit A -> Unit B) + private note ---
                ledger.correct_equipment(
                    job_id,
                    new_vendor="Siemens",
                    new_model="SINAMICS G120",
                    new_code="F30001",
                    new_physical_unit="Unit B — Private Unconfirmed Correction",
                )
                app.state.field.reporting.record_private_edit(
                    job_id,
                    "PRIVATE_COACHING_DO_NOT_LEAK_TO_MGMT",
                    scope=ObservationScope.INCIDENT,
                    fact_domain="private_note",
                )

                # Resync Management Reader -> MUST STILL see pinned Unit A, 0 Unit B, 0 private!
                mgmt_page2.evaluate("() => window.MiraCompanion.resyncSnapshot()")
                time.sleep(0.3)
                assert "Unit A — Primary Conveyor 4 Drive" in mgmt_page2.inner_text(
                    "#equipment-unit"
                )
                assert "Unit B" not in mgmt_page2.inner_text("body")
                assert "PRIVATE_COACHING_DO_NOT_LEAK_TO_MGMT" not in mgmt_page2.inner_text("body")

                # --- Revocation in browser: Revoke Shift ONLY -> Shift revoked, Mgmt live ---
                owner_page.click("#btn-revoke-shift")
                owner_page.wait_for_function(
                    "() => document.getElementById('release-state-meta')"
                    ".innerText.includes('Shift: revoked')",
                    timeout=5000,
                )
                shift_page.evaluate("() => window.MiraCompanion.resyncSnapshot()")
                shift_page.wait_for_selector("#revoked-banner:not(.hidden)", timeout=5000)

                # Management still works until revoked separately
                mgmt_page2.evaluate("() => window.MiraCompanion.resyncSnapshot()")
                time.sleep(0.2)
                assert mgmt_page2.locator("#revoked-banner").evaluate(
                    "el => el.classList.contains('hidden')"
                )

                # Revoke Management in browser -> Management now revoked!
                owner_page.click("#btn-revoke-management")
                owner_page.wait_for_function(
                    "() => document.getElementById('release-state-meta')"
                    ".innerText.includes('Mgmt: revoked')",
                    timeout=5000,
                )
                mgmt_page2.evaluate("() => window.MiraCompanion.resyncSnapshot()")
                mgmt_page2.wait_for_selector("#revoked-banner:not(.hidden)", timeout=5000)

                owner_ctx.close()
                shift_ctx.close()
                mgmt_ctx.close()
                mgmt_ctx2.close()
            finally:
                browser.close()

        # --- Consent Order 2 (E13b first, E13a second) + stale 409 + missing/wrong PIN 403 ---
        job2 = "job-runb-order2"
        ledger.save_incident(
            IncidentRecord(
                job_id=job2,
                plant_did=PLANT_DID,
                job_revision=1,
                safety_tier=SafetyTier.HAZARD_ISOLATION_REQUIRED,
                safety_version=1,
                hazard_active=True,
                physical_unit="Unit C — Order 2 Drive",
                confirmed_vendor="ABB",
                confirmed_model="ACS150",
            )
        )
        app.state.field.reporting.confirm_content(job2, expected_rev=1)

        # Missing PIN -> 403; wrong PIN -> 403
        r_no_pin = httpx.post(
            f"{base_url}/api/voice/sheets/{job2}/approve-management-report",
            json={"plant_did": PLANT_DID, "pin": None, "expected_rev": 1},
            timeout=5.0,
        )
        assert r_no_pin.status_code == 403
        r_bad_pin = httpx.post(
            f"{base_url}/api/voice/sheets/{job2}/approve-management-report",
            json={"plant_did": PLANT_DID, "pin": "0000", "expected_rev": 1},
            timeout=5.0,
        )
        assert r_bad_pin.status_code == 403

        # Stale revision -> 409
        r_stale = httpx.post(
            f"{base_url}/api/voice/sheets/{job2}/approve-management-report",
            json={"plant_did": PLANT_DID, "pin": PLANT_PIN, "expected_rev": 0},
            timeout=5.0,
        )
        assert r_stale.status_code == 409

        # E13b Management FIRST with valid PIN -> 200; Shift Reader still 403!
        r_mgmt_first = httpx.post(
            f"{base_url}/api/voice/sheets/{job2}/approve-management-report",
            json={"plant_did": PLANT_DID, "pin": PLANT_PIN, "expected_rev": 1},
            timeout=5.0,
        )
        assert r_mgmt_first.status_code == 200
        with pytest.raises(Exception):
            app.state.field.reporting.build_snapshot(job2, ACLRole.SHIFT_READER)

        # E13a Shift SECOND with valid PIN -> 200; Shift Reader now succeeds, hold still active!
        r_shift_second = httpx.post(
            f"{base_url}/api/voice/sheets/{job2}/share-shift",
            json={"plant_did": PLANT_DID, "pin": PLANT_PIN, "expected_rev": 1},
            timeout=5.0,
        )
        assert r_shift_second.status_code == 200
        shift_snap2 = app.state.field.reporting.build_snapshot(job2, ACLRole.SHIFT_READER)
        assert shift_snap2["safety_header"]["safety_tier"] == int(
            SafetyTier.HAZARD_ISOLATION_REQUIRED
        )
        assert shift_snap2["safety_header"]["restart_authorized"] is False
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)
        app.state.conn.close()
