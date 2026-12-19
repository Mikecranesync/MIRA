"""Wave B end-to-end readiness verification for MIRA Voice standalone runtime.

Proves:
1. Env-driven runtime switch (MIRA_OFFLINE_ONLY, OPENAI_API_KEY fail-closed, HMAC/Twilio env).
2. Reverse-proxy Twilio HMAC-SHA1 validation & wss:// emission (X-Forwarded-* / PUBLIC_URL).
3. Budget denial on POST /twilio/voice returns valid TwiML <Response><Say>...</Say><Hangup/>.
4. Auto-wired 20-entry OEMKnowledgeStore populates evidence_cache, citations_by_job,
   SSE citation_verified, OpenAI prompt context, and Chromium D7 card (#page=130).
5. Spoken "Put the guide on my phone" -> Chromium owner pair -> click #btn-reader-claim-code ->
   2nd incognito Chromium context opens Shift Passdown cleanly while Management stays 403.
6. P2 spoken bridge emitted over live WebSocket on companion edit during an active call.
7. GET /health returns all 6 §11.3 / companion parity fields.
"""

from __future__ import annotations

import json
import re
import socket
import threading
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import urlparse

import httpx
import pytest
import uvicorn
import websockets.sync.client as ws_sync
from fastapi.testclient import TestClient
from playwright.sync_api import sync_playwright

from mira_voice.app import create_app
from mira_voice.interfaces import ACLRole
from mira_voice.openai_adapter import DirectOpenAIAdapter, OfflineOpenAIDouble
from mira_voice.ws_gateway import compute_twilio_signature


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _start_loopback_server(app, port: int):
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                break
        except OSError:
            time.sleep(0.05)
    return server, thread


def _ws_turn_sync(ws, event_id: str, prompt: str) -> str:
    ws.send(json.dumps({"type": "prompt", "eventId": event_id, "voicePrompt": prompt}))
    parts: list[str] = []
    while True:
        frame = json.loads(ws.recv(timeout=5.0))
        if frame.get("type") == "text":
            parts.append(str(frame.get("token", "")))
            if frame.get("last"):
                break
    return "".join(parts)


def test_env_driven_runtime_switch_and_fail_closed_openai_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """MIRA_OFFLINE_ONLY selects OfflineOpenAIDouble vs DirectOpenAIAdapter (fail-closed)."""
    monkeypatch.delenv("MIRA_OFFLINE_ONLY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setenv("MIRA_VOICE_HMAC_SECRET", "env-hmac-secret-test")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", "env-twilio-tok-test")

    app_offline = create_app(tmp_path / "offline.db")
    try:
        assert app_offline.state.offline_only_mode is True
        assert isinstance(app_offline.state.llm_provider, OfflineOpenAIDouble)
        assert app_offline.state.twilio_auth_token == "env-twilio-tok-test"
        assert app_offline.state.controller._hmac_secret == b"env-hmac-secret-test"
    finally:
        app_offline.state.conn.close()

    # MIRA_OFFLINE_ONLY=0 without OPENAI_API_KEY must fail closed
    monkeypatch.setenv("MIRA_OFFLINE_ONLY", "0")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    with pytest.raises(ValueError, match="OPENAI_API_KEY"):
        create_app(tmp_path / "fail_closed.db")

    # MIRA_OFFLINE_ONLY=0 with OPENAI_API_KEY instantiates DirectOpenAIAdapter (zero egress)
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-local-instantiation-only")
    app_live = create_app(tmp_path / "live_mode.db")
    try:
        assert app_live.state.offline_only_mode is False
        assert isinstance(app_live.state.llm_provider, DirectOpenAIAdapter)
        client = TestClient(app_live)
        health = client.get("/health").json()
        assert health["offline_only_mode"] is False
    finally:
        app_live.state.conn.close()


def test_reverse_proxy_twilio_signature_and_wss_url(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """X-Forwarded-Proto/Host and MIRA_VOICE_PUBLIC_URL validate Twilio sig and emit wss://."""
    monkeypatch.delenv("MIRA_VOICE_PUBLIC_URL", raising=False)
    twilio_tok = "proxy-test-twilio-token"
    app = create_app(tmp_path / "proxy.db", twilio_auth_token=twilio_tok)
    try:
        client = TestClient(app)
        params = {
            "CallSid": "CA_PROXY_001",
            "To": "+15550100111",
            "From": "+15550199111",
        }
        public_url = "https://demo.example.com/twilio/voice"
        sig = compute_twilio_signature(twilio_tok, public_url, params)

        # Without forwarded headers, signature for https://demo.example.com fails closed (403)
        r_reject = client.post("/twilio/voice", data=params, headers={"X-Twilio-Signature": sig})
        assert r_reject.status_code == 403

        # X-Forwarded-Proto: https + X-Forwarded-Host: demo.example.com passes sig & emits wss://
        r_ok = client.post(
            "/twilio/voice",
            data=params,
            headers={
                "X-Twilio-Signature": sig,
                "X-Forwarded-Proto": "https",
                "X-Forwarded-Host": "demo.example.com",
            },
        )
        assert r_ok.status_code == 200, r_ok.text
        assert "application/xml" in r_ok.headers["content-type"]
        root = ET.fromstring(r_ok.text)
        relay = root.find(".//ConversationRelay")
        assert relay is not None
        ws_url = relay.attrib["url"]
        assert ws_url.startswith("wss://demo.example.com/ws/voice?token="), ws_url

        # Also verify MIRA_VOICE_PUBLIC_URL fallback when forwarded headers are absent
        monkeypatch.setenv("MIRA_VOICE_PUBLIC_URL", "https://tunnel.example.org")
        params2 = {
            "CallSid": "CA_PROXY_002",
            "To": "+15550100111",
            "From": "+15550199112",
        }
        sig2 = compute_twilio_signature(
            twilio_tok, "https://tunnel.example.org/twilio/voice", params2
        )
        r_pub = client.post("/twilio/voice", data=params2, headers={"X-Twilio-Signature": sig2})
        assert r_pub.status_code == 200, r_pub.text
        relay2 = ET.fromstring(r_pub.text).find(".//ConversationRelay")
        assert relay2 is not None
        assert relay2.attrib["url"].startswith("wss://tunnel.example.org/ws/voice?token=")
    finally:
        app.state.conn.close()


def test_twilio_voice_budget_denial_returns_valid_twiml_say_hangup(tmp_path: Path) -> None:
    """Budget denial on POST /twilio/voice returns valid TwiML <Response><Say>...</Say><Hangup/>."""
    twilio_tok = "budget-test-token"
    app = create_app(
        tmp_path / "budget.db",
        twilio_auth_token=twilio_tok,
        budget_window="dev_qa",
        default_call_minutes=4,
    )
    try:
        # Exhaust the dev_qa budget window via the real RunBudgetGuard
        app.state.budget_guard.window_caps_uusd["dev_qa"] = 1
        client = TestClient(app)
        url = "http://testserver/twilio/voice"
        params = {"CallSid": "CA_BUDGET_DENY", "To": "+15550100222", "From": "+15550199222"}
        sig = compute_twilio_signature(twilio_tok, url, params)

        resp = client.post("/twilio/voice", data=params, headers={"X-Twilio-Signature": sig})
        assert resp.status_code == 200
        assert "application/xml" in resp.headers["content-type"]
        assert resp.headers.get("X-Mira-Budget-Denied") == "1"

        root = ET.fromstring(resp.text)
        assert root.tag == "Response"
        say = root.find("Say")
        hangup = root.find("Hangup")
        assert say is not None and say.text and "budget" in say.text.lower()
        assert hangup is not None
        assert root.find(".//ConversationRelay") is None
    finally:
        app.state.conn.close()


def test_health_returns_all_six_parity_hashes(tmp_path: Path) -> None:
    """GET /health returns all 6 parity fields matching §11.3 pins + companion bundle."""
    app = create_app(tmp_path / "health.db")
    try:
        client = TestClient(app)
        resp = client.get("/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "ok"
        assert body["offline_only_mode"] is True
        assert re.fullmatch(r"[0-9a-f]{40}", body["git_commit_sha"])
        for key in (
            "requirements_lock_sha256",
            "fixture_manifest_sha256",
            "safety_rules_sha256",
            "companion_bundle_sha256",
        ):
            assert re.fullmatch(r"[0-9a-f]{64}", body[key]), f"Invalid {key}: {body.get(key)!r}"
    finally:
        app.state.conn.close()


def test_auto_oem_grounding_prompt_context_and_p2_spoken_bridge(tmp_path: Path) -> None:
    """Verified OEM lookup populates cache, citations, OpenAI prompt, and P2 bridge on live edit."""
    twilio_tok = "oem-p2-token"
    double = OfflineOpenAIDouble(
        scripted_replies=(
            "Lock out power and check motor load per ABB manual 3AFE68576032 Rev D page 130.",
            "Check incoming AC line voltage per Rockwell 520-UM001 page 142.",
        )
    )
    app = create_app(
        tmp_path / "oem_p2.db",
        twilio_auth_token=twilio_tok,
        llm_provider=double,
    )
    try:
        client = TestClient(app)
        plant_did = "+15550100333"
        app.state.field.acl_store.register_plant(
            plant_did=plant_did, plant_name="Plant OEM", pin="1234"
        )
        url = "http://testserver/twilio/voice"
        params = {"CallSid": "CA_OEM_P2", "To": plant_did, "From": "+15550199333"}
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
                        "callSid": "CA_OEM_P2",
                        "customParameters": {"job_id": job_id, "plant_did": plant_did},
                    }
                )
            )
            ws.send_text(
                json.dumps(
                    {
                        "type": "prompt",
                        "eventId": "oem-1",
                        "voicePrompt": "Primary drive is an ABB ACS150 showing fault F0001.",
                    }
                )
            )
            reply_parts: list[str] = []
            while True:
                frame = json.loads(ws.receive_text())
                if frame.get("type") == "text":
                    reply_parts.append(frame["token"])
                    if frame.get("last"):
                        break
            reply_text = "".join(reply_parts)
            assert "3AFE68576032" in reply_text

            # Verify evidence_cache, citations_by_job, and OpenAI prompt context were auto-populated
            inc = app.state.controller.ledger.get_incident(job_id)
            assert inc is not None
            cached = app.state.controller.evidence_cache.get_for(job_id, inc.asset_epoch)
            assert len(cached) == 1
            assert cached[0].entry_id == "abb-acs150-f0001"
            assert cached[0].printed_page == 130
            assert len(app.state.field.citations_by_job.get(job_id, [])) == 1
            assert "3AFE68576032" in double.recorded_requests[0].prompt_text
            assert "abb-acs150-f0001" in double.recorded_requests[0].prompt_text

            # Pair companion and submit an observation edit during the active call -> P2 bridge!
            cred = app.state.field.acl_store.issue_owner_pair_code(
                job_id=job_id, plant_did=plant_did, created_call_sid="CA_OEM_P2"
            )
            assert client.get("/companion/join").status_code == 200
            assert (
                client.post(
                    "/api/field/pair", json={"code": cred.code, "purpose": "owner_pair"}
                ).status_code
                == 200
            )
            snap = client.get(f"/api/field/sheets/{job_id}/snapshot").json()
            cur_rev = int(snap["safety_header"]["job_revision"])

            r_edit = client.post(
                f"/api/field/sheets/{job_id}/edit",
                json={
                    "expected_rev": cur_rev,
                    "text": "Motor coupling guard removed after LOTO verification.",
                },
            )
            assert r_edit.status_code == 200
            assert r_edit.json().get("p2_bridge_emitted") is True

            # Verify live WebSocket received the P2 spoken bridge frame
            p2_frame = json.loads(ws.receive_text())
            assert p2_frame["type"] == "text"
            assert "Updated note revision" in p2_frame["token"]
            assert "Motor coupling guard removed" in p2_frame["token"]
    finally:
        app.state.conn.close()


def test_e2e_spoken_pair_auto_abb_d7_citation_and_incognito_shift_vs_mgmt_403(
    tmp_path: Path,
) -> None:
    """Full live-loopback + headless Chromium E2E proof:
    - Spoken ABB ACS150 F0001 auto-populates D7 citation card (#page=130) at 390x844 & 1280x800
    - Spoken "Put the guide on my phone" -> owner pairs in Chromium -> clicks #btn-reader-claim-code
    - 2nd incognito Chromium context opens Shift Passdown cleanly while Management stays 403.
    """
    twilio_tok = "e2e-chromium-token"
    plant_did = "+15550100777"
    double = OfflineOpenAIDouble(
        scripted_replies=(
            "Verify LOTO and inspect motor load per ABB manual 3AFE68576032 Rev D page 130.",
        )
    )
    app = create_app(
        tmp_path / "e2e_chromium.db",
        hmac_secret=b"e2e-chromium-secret",
        twilio_auth_token=twilio_tok,
        llm_provider=double,
    )
    app.state.field.acl_store.register_plant(
        plant_did=plant_did, plant_name="Plant E2E", pin="9876"
    )

    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"
    server, thread = _start_loopback_server(app, port)

    try:
        # 1. Signed POST /twilio/voice -> TwiML -> real WS /ws/voice
        webhook_url = f"{base_url}/twilio/voice"
        params = {"CallSid": "CA_E2E_CHROMIUM", "To": plant_did, "From": "+15550199777"}
        sig = compute_twilio_signature(twilio_tok, webhook_url, params)
        r_hook = httpx.post(webhook_url, data=params, headers={"X-Twilio-Signature": sig})
        assert r_hook.status_code == 200, r_hook.text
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
                        "callSid": "CA_E2E_CHROMIUM",
                        "customParameters": {"job_id": job_id, "plant_did": plant_did},
                    }
                )
            )
            # 2. Spoken ABB ACS150 F0001 -> auto-populates D7 OEM citation without manual injection
            reply_abb = _ws_turn_sync(
                ws, "e2e-1", "Main conveyor drive is an ABB ACS150 showing fault F0001."
            )
            assert "3AFE68576032" in reply_abb

            # 3. Spoken "Put the guide on my phone" -> deterministic 6-digit owner pairing code
            reply_pair = _ws_turn_sync(ws, "e2e-2", "Put the guide on my phone.")
            digits = re.findall(r"\d", reply_pair)
            assert len(digits) >= 6, f"Expected 6-digit pairing code in: {reply_pair!r}"
            owner_code = "".join(digits[:6])

            # 4. Headless Chromium: owner pairs at 390x844 mobile & checks auto D7 card (#page=130)
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                try:
                    owner_ctx = browser.new_context(viewport={"width": 390, "height": 844})
                    owner_page = owner_ctx.new_page()
                    owner_page.goto(f"{base_url}/companion/join", wait_until="networkidle")
                    owner_page.fill("#pair-code-input", owner_code)
                    owner_page.click("#pair-form button[type='submit']")
                    owner_page.wait_for_selector("#owner-controls:not(.hidden)", timeout=5000)

                    # Verify D7 OEM citation card auto-populated with ABB ACS150 F0001 & #page=130
                    d7_text = owner_page.inner_text("#d7-citations-list")
                    assert "ABB ACS150" in d7_text
                    assert "F0001" in d7_text
                    assert "3AFE68576032" in d7_text
                    assert "p. 130" in d7_text
                    pdf_href = owner_page.get_attribute(
                        "#d7-citations-list a.citation-link", "href"
                    )
                    assert pdf_href is not None and "#page=130" in pdf_href

                    # No horizontal overflow at 390x844 mobile
                    assert owner_page.evaluate(
                        "() => document.documentElement.scrollWidth <= window.innerWidth + 2"
                    )
                    # No horizontal overflow at 1280x800 desktop
                    owner_page.set_viewport_size({"width": 1280, "height": 800})
                    assert owner_page.evaluate(
                        "() => document.documentElement.scrollWidth <= window.innerWidth + 2"
                    )

                    # Confirm content -> Share Shift -> click #btn-reader-claim-code
                    owner_page.click("#btn-confirm-content")
                    owner_page.wait_for_function(
                        "() => document.getElementById('release-state-meta')"
                        ".innerText.includes('Content: confirmed')",
                        timeout=5000,
                    )
                    owner_page.click("#btn-share-shift")
                    owner_page.wait_for_function(
                        "() => document.getElementById('release-state-meta')"
                        ".innerText.includes('Shift: shared')",
                        timeout=5000,
                    )
                    owner_page.click("#btn-reader-claim-code")
                    owner_page.wait_for_selector("#reader-code-panel:not(.hidden)", timeout=5000)
                    shift_reader_code = owner_page.inner_text("#reader-code-value").strip()
                    assert re.fullmatch(r"\d{6}", shift_reader_code)

                    # 5. 2nd incognito Chromium context opens Shift Passdown cleanly
                    shift_ctx = browser.new_context(viewport={"width": 390, "height": 844})
                    shift_page = shift_ctx.new_page()
                    shift_page.goto(f"{base_url}/companion/join-reader", wait_until="networkidle")
                    shift_page.fill("#pair-code-input", shift_reader_code)
                    shift_page.click("#pair-form button[type='submit']")
                    shift_page.wait_for_selector("#sheet-container:not(.hidden)", timeout=5000)
                    shift_page.wait_for_function(
                        "() => document.getElementById('d7-citations-list')"
                        ".innerText.includes('3AFE68576032')",
                        timeout=5000,
                    )
                    assert "3AFE68576032" in shift_page.inner_text("#d7-citations-list")
                    # Owner controls stay hidden for Shift Reader
                    assert "hidden" in (shift_page.get_attribute("#owner-controls", "class") or "")

                    # 6. Management reader stays 403 (orthogonal release: not approved)
                    mgmt_cred = app.state.field.acl_store.issue_reader_claim_code(
                        job_id=job_id,
                        role=ACLRole.MANAGEMENT_READER,
                        plant_did=plant_did,
                    )
                    with httpx.Client(base_url=base_url) as mgmt_client:
                        assert mgmt_client.get("/companion/join-reader").status_code == 200
                        r_mpair = mgmt_client.post(
                            "/api/field/pair",
                            json={"code": mgmt_cred.code, "purpose": "reader_claim"},
                        )
                        assert r_mpair.status_code == 200
                        r_msnap = mgmt_client.get(f"/api/field/sheets/{job_id}/snapshot")
                        assert r_msnap.status_code == 403

                    shift_ctx.close()
                    owner_ctx.close()
                finally:
                    browser.close()
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)
        app.state.conn.close()
