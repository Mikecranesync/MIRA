"""Wave A static, contract, and browser tests for Companion UI polish & Quickstart README."""

from __future__ import annotations

import re
import socket
import threading
import time
from pathlib import Path

import httpx
import uvicorn
from playwright.sync_api import sync_playwright

from mira_voice.app import create_app
from mira_voice.incident_ledger import SQLiteIncidentLedger
from mira_voice.interfaces import EvidenceRecord, IncidentRecord, SafetyTier

PKG_ROOT = Path(__file__).resolve().parent.parent
COMPANION_DIR = PKG_ROOT / "web" / "companion"
README_PATH = PKG_ROOT / "README.md"

RETIRED_PROVIDER_RE = re.compile(r"anthropic|claude", re.IGNORECASE)
RESTART_AUTHORIZED_RE = re.compile(r"restart\s+authorized", re.IGNORECASE)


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


def test_companion_static_controls_and_hard_boundaries() -> None:
    html = (COMPANION_DIR / "index.html").read_text(encoding="utf-8")
    js = (COMPANION_DIR / "companion.js").read_text(encoding="utf-8")
    css = (COMPANION_DIR / "companion.css").read_text(encoding="utf-8")

    # Required DOM IDs (all existing handoff IDs + new reader-claim-code controls)
    for dom_id in (
        "topbar-meta",
        "conn-pill",
        "pair-section",
        "pair-form",
        "pair-code-input",
        "pair-error",
        "revoked-banner",
        "sheet-container",
        "safety-banner",
        "safety-tier-label",
        "safety-version-label",
        "safety-status-pill",
        "equipment-unit",
        "equipment-identity",
        "owner-controls",
        "release-state-meta",
        "edit-obs-input",
        "btn-edit-save",
        "btn-confirm-content",
        "btn-share-shift",
        "btn-approve-management",
        "btn-revoke-shift",
        "btn-revoke-management",
        "btn-reader-claim-code",
        "reader-code-panel",
        "reader-code-value",
        "btn-copy-reader-code",
        "owner-action-status",
        "tech-passdown-view",
        "tech-obs-list",
        "tech-withdrawal-note",
        "management-summary-view",
        "mgmt-findings-list",
        "d7-citations-section",
        "d7-citations-list",
    ):
        assert f'id="{dom_id}"' in html, f"Missing required DOM id #{dom_id} in index.html"

    # Dual view distinction & shift-reader scope note
    assert "Private / Shift" in html
    assert "Separate Approval" in html
    assert "Zero management report access" in html

    # JS contract checks: reader-claim-code endpoint, SSE watchdog, tab-return [inert], D7 card
    assert "reader-claim-code" in js
    assert "shift_reader" in js
    assert "WATCHDOG_TIMEOUT_MS = 15000" in js
    assert "performance.now()" in js
    assert "visibilitychange" in js
    assert ".inert = true" in js
    assert "Stale — Resyncing" in js
    assert "No verified manual citation yet" in js
    assert "#page=" in js
    assert "URLSearchParams" not in js

    # FactoryLM CSS tokens: --fl-* used, zero hardcoded hex after :root block, responsive breakpoint
    assert "--fl-bg:" in css
    assert "--fl-accent:" in css
    assert "--fl-fault:" in css
    assert "@media (min-width:" in css
    css_after_root = css.split("}", 1)[1]
    assert re.search(r"#[0-9a-fA-F]{3,8}\b", css_after_root) is None

    # Hard boundaries: zero "Restart Authorized" and zero retired-provider strings
    for name, text in (("index.html", html), ("companion.js", js), ("companion.css", css)):
        assert RESTART_AUTHORIZED_RE.search(text) is None, f"Forbidden restart phrase in {name}"
        assert RETIRED_PROVIDER_RE.search(text) is None, f"Retired provider ref in {name}"


def test_readme_quickstart_architecture_and_boundaries() -> None:
    assert README_PATH.is_file(), "mira-voice-twilio/README.md is missing"
    readme = README_PATH.read_text(encoding="utf-8")

    # Hard boundaries
    assert RETIRED_PROVIDER_RE.search(readme) is None, "Retired provider ref in README.md"
    assert RESTART_AUTHORIZED_RE.search(readme) is None, "Forbidden restart phrase in README.md"

    # Required quickstart commands & sections
    for required_snippet in (
        "5-Minute",
        "$0",
        "pytest",
        "run_offline_suite.py",
        "uvicorn mira_voice.app:app",
        "/companion/join",
        "/companion/join-reader",
        "ConversationRelay",
        "IncidentController",
        "gpt-5.4-mini",
        "store: false",
        "20-entry",
        "SQLite WAL",
        "Zero Verbal Safety Unlock",
        "Orthogonal Shift vs. Management Release",
    ):
        assert required_snippet in readme, f"README.md missing required snippet: {required_snippet}"

    # Required governance / IP boundary doc links (and verify targets exist)
    for rel_doc in (
        "PRE_EXISTING_COMPONENTS.md",
        "RIGHTS_AND_ATTRIBUTION.md",
        "docs/DEPLOYMENT_AND_ROLLBACK.md",
        "docs/RUNBOOK_G6.md",
    ):
        assert rel_doc in readme, f"README.md missing link to {rel_doc}"
        assert (PKG_ROOT / rel_doc).is_file(), f"Linked doc does not exist: {rel_doc}"


def test_companion_reader_code_d7_citations_and_responsive_viewports(tmp_path: Path) -> None:
    """Browser proof: Generate Reader Code button, D7 citation card, and 390x844 / 1280x800."""
    app = create_app(tmp_path / "ov_ui.db", hmac_secret=b"ov-ui-test-secret")
    plant_did = "+15550100999"
    job_id = "job-ov-ui-1"
    app.state.field.acl_store.register_plant(plant_did=plant_did, plant_name="Plant OV", pin="4242")

    ledger = SQLiteIncidentLedger(app.state.conn)
    ledger.save_incident(
        IncidentRecord(
            job_id=job_id,
            plant_did=plant_did,
            job_revision=1,
            safety_tier=SafetyTier.HAZARD_ISOLATION_REQUIRED,
            safety_version=1,
            hazard_active=True,
            physical_unit="Line 2 — Main Conveyor Drive",
            confirmed_vendor="ABB",
            confirmed_model="ACS150",
            confirmed_code="F0001",
        )
    )
    app.state.field.citations_by_job[job_id] = [
        EvidenceRecord(
            entry_id="abb-acs150-f0001",
            vendor="ABB",
            model="ACS150",
            fault_code="F0001",
            manual_number="3AFE68576032",
            manual_revision="Rev D",
            printed_page=130,
            summary="Overcurrent trip; isolate power and inspect motor leads and mechanical load.",
            official_pdf_url=(
                "https://library.e.abb.com/public/dff8b3662110475cbbd5363575334004/"
                "EN_ACS150_Drives_UM_D_A4.pdf#page=130"
            ),
        )
    ]

    owner_cred = app.state.field.acl_store.issue_owner_pair_code(
        job_id=job_id, plant_did=plant_did, created_call_sid="CA_OV_UI_1"
    )

    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"
    server, thread = _start_loopback_server(app, port)

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                # Owner at mobile viewport (390x844)
                owner_ctx = browser.new_context(viewport={"width": 390, "height": 844})
                owner_page = owner_ctx.new_page()
                owner_page.goto(f"{base_url}/companion/join", wait_until="networkidle")
                owner_page.fill("#pair-code-input", owner_cred.code)
                owner_page.click("#pair-form button[type='submit']")
                owner_page.wait_for_selector("#owner-controls:not(.hidden)", timeout=5000)

                # Verify D7 citation card renders all required fields + #page=130 link
                d7_text = owner_page.inner_text("#d7-citations-list")
                assert "ABB ACS150" in d7_text
                assert "F0001" in d7_text
                assert "3AFE68576032" in d7_text
                assert "Rev D" in d7_text
                assert "p. 130" in d7_text
                assert "Overcurrent trip" in d7_text
                pdf_href = owner_page.get_attribute("#d7-citations-list a.citation-link", "href")
                assert pdf_href is not None and "#page=130" in pdf_href

                # Verify no horizontal overflow at 390x844 mobile
                overflow_mobile = owner_page.evaluate(
                    "() => document.documentElement.scrollWidth <= window.innerWidth + 2"
                )
                assert overflow_mobile, "Horizontal overflow detected at 390x844 mobile viewport"

                # Confirm content + Share Shift + click Generate Reader Code button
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
                reader_code = owner_page.inner_text("#reader-code-value").strip()
                assert re.fullmatch(r"\d{6}", reader_code), (
                    f"Expected 6-digit shift reader code, got {reader_code!r}"
                )

                # Verify desktop viewport (1280x800) renders cleanly without horizontal overflow
                owner_page.set_viewport_size({"width": 1280, "height": 800})
                overflow_desktop = owner_page.evaluate(
                    "() => document.documentElement.scrollWidth <= window.innerWidth + 2"
                )
                assert overflow_desktop, "Horizontal overflow detected at 1280x800 desktop viewport"

                # Reload /companion/join -> cookie session auto-resumes without re-entering code
                owner_page.reload(wait_until="domcontentloaded")
                owner_page.wait_for_selector("#owner-controls:not(.hidden)", timeout=5000)
                assert owner_page.locator("#pair-section").evaluate(
                    "el => el.classList.contains('hidden')"
                )

                # Use generated 6-digit code in a fresh Shift Reader browser context
                reader_ctx = browser.new_context(viewport={"width": 390, "height": 844})
                reader_page = reader_ctx.new_page()
                reader_page.goto(f"{base_url}/companion/join-reader", wait_until="networkidle")
                reader_page.fill("#pair-code-input", reader_code)
                reader_page.click("#pair-form button[type='submit']")
                reader_page.wait_for_selector("#tech-passdown-view:not(.hidden)", timeout=5000)
                assert reader_page.locator("#owner-controls").evaluate(
                    "el => el.classList.contains('hidden')"
                )
                assert reader_page.locator("#management-summary-view").evaluate(
                    "el => el.classList.contains('hidden')"
                )
                assert "Restart Authorized" not in reader_page.inner_text("body")

                # Reload /companion/join-reader -> reader session auto-resumes cleanly
                reader_page.reload(wait_until="domcontentloaded")
                reader_page.wait_for_selector("#tech-passdown-view:not(.hidden)", timeout=5000)
                assert reader_page.locator("#owner-controls").evaluate(
                    "el => el.classList.contains('hidden')"
                )

                reader_ctx.close()
                owner_ctx.close()
            finally:
                browser.close()
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)
        app.state.conn.close()
