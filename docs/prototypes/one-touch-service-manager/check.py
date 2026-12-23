"""Exercise the offline prototype with Python Playwright and Chromium."""

import logging
import os
from pathlib import Path

from playwright.sync_api import sync_playwright

url = Path(__file__).resolve().with_name("index.html").as_uri()
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    for width, height in [(390, 844), (1280, 800)]:
        page = browser.new_page(viewport={"width": width, "height": height})
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.set_default_timeout(2200)
        page.goto(url)
        click = page.click

        def jump(screen):
            page.locator(".jump-btn").nth(screen - 1).click()

        assert page.locator(".jump-btn").count() == 12, errors
        assert "Restoring" in page.inner_text("#safety-status")
        click("#restore")
        jump(2)
        for scenario in [
            "Unsupported APK",
            "Offline",
            "Authentication expired",
            "Microphone denied",
            "Ready",
        ]:
            page.select_option("#check-result", label=scenario)
            click("#btn-conn-check")
            assert scenario in page.inner_text(".toast")
        jump(1)
        click("#btn-one-touch-call")
        click('[data-nav="active-call"]')
        click("#restore")
        jump(5)
        click("#btn-quick-note")
        assert not page.locator("#observation").input_value()
        page.fill("#observation", "PRIVATE <img src=x>")
        click("#btn-quick-note")
        jump(11)
        assert page.is_disabled("#btn-share-shift") and not page.query_selector("#btn-approve-mgmt")
        click("#btn-confirm-notes")
        click("#preview")
        assert "PRIVATE" not in page.inner_text("#report") and not page.query_selector("img")
        click("#btn-approve-mgmt")
        assert "shiftShared: false | mgmtApproved: true" in page.inner_text("#sim-state-box")
        click("#btn-share-shift")
        jump(5)
        page.fill("#observation", "update")
        click("#btn-quick-note")
        assert (
            "notesConfirmed: false | shiftShared: false | mgmtApproved: false"
            in page.inner_text("#sim-state-box")
        )
        for screen in range(1, 13):
            jump(screen)
            if screen == 3:
                click("#restore")
            assert not page.evaluate(
                'document.documentElement.scrollWidth > innerWidth || document.querySelector("main").scrollWidth>document.querySelector("main").clientWidth'
            ), (screen, width)
        click("#scn-safety")
        click("#scn-drop")
        click("#scn-start")
        page.reload()
        assert "EMERGENCY HOLD" in page.inner_text("#safety-status")
        click("#restore")
        for screen in range(1, 13):
            jump(screen)
            assert "EMERGENCY HOLD" in page.inner_text("#safety-status")
            if screen == 7:
                assert page.is_disabled("#btn-send-photo")
        assert not errors, errors
        page.close()
        logging.getLogger(__name__).info("Passed at width %s", width)
