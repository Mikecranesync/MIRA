"""End-to-end Playwright browser tests for FactoryLM Cortex Intelligence Arena.

Exercises REAL live local inference (Ollama qwen3:1.7b / qwen3:0.6b), real SSE
streaming, real OEM pack + deterministic KG DB queries, external safety
interlock, SimLab virtual plant + rubric grading, benchmark scorecards, and
SQLite episodic memory persistence.
"""

from __future__ import annotations

import os
import shutil
import time
from pathlib import Path
from typing import Generator

import pytest
from playwright.sync_api import BrowserContext, Page, sync_playwright

BASE_URL = os.environ.get("CORTEX_BASE_URL", "http://100.70.49.126:8787")
ARTIFACT_DIR = Path(
    os.environ.get(
        "CORTEX_ARTIFACT_DIR",
        "/Users/charlienode/.gemini/antigravity-cli/brain/7c2f2bd1-11f7-4ac5-80de-3100f7544cb5",
    )
)
REPO_SCREENSHOT_DIR = Path(
    os.environ.get(
        "CORTEX_REPO_SCREENSHOT_DIR",
        "/private/tmp/mira-cortex/docs/research/factorylm-cortex-2026-12-14/screenshots",
    )
)


def _save_screenshot(page: Page, filename: str, *, full_page: bool = False) -> Path:
    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    REPO_SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    artifact_path = ARTIFACT_DIR / filename
    page.screenshot(path=str(artifact_path), full_page=full_page)
    shutil.copy2(artifact_path, REPO_SCREENSHOT_DIR / filename)
    return artifact_path


def _wait_for_arena_completion(page: Page, timeout_ms: int = 120_000) -> None:
    """Wait until the Run Comparison button is enabled again after SSE completes."""
    # Wait until run finishes (button re-enabled, no running cards, events rendered)
    page.wait_for_function(
        """() => {
            const btn = document.querySelector('[data-testid="run-btn"]');
            const running = document.querySelectorAll('.mode-card.is-running').length;
            const events = document.querySelectorAll('#event-stream .event-row').length;
            return btn && !btn.disabled && running === 0 && events > 0;
        }""",
        timeout=timeout_ms,
    )


@pytest.fixture(scope="module")
def browser_session() -> Generator[tuple[Page, list[str], list[str]], None, None]:
    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    video_tmp_dir = ARTIFACT_DIR / "_video_tmp"
    video_tmp_dir.mkdir(parents=True, exist_ok=True)

    console_errors: list[str] = []
    page_errors: list[str] = []

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context: BrowserContext = browser.new_context(
            viewport={"width": 1440, "height": 900},
            record_video_dir=str(video_tmp_dir),
            record_video_size={"width": 1440, "height": 900},
        )
        page = context.new_page()

        def _on_console(msg) -> None:
            if msg.type == "error":
                console_errors.append(msg.text)

        def _on_pageerror(err) -> None:
            page_errors.append(str(err))

        page.on("console", _on_console)
        page.on("pageerror", _on_pageerror)

        yield page, console_errors, page_errors

        video = page.video
        context.close()
        browser.close()

        if video is not None:
            raw_video = Path(video.path())
            if raw_video.exists():
                final_video = ARTIFACT_DIR / "cortex_arena_demo.webm"
                shutil.move(str(raw_video), str(final_video))
        shutil.rmtree(video_tmp_dir, ignore_errors=True)


def test_01_page_load_and_health(
    browser_session: tuple[Page, list[str], list[str]],
) -> None:
    page, console_errors, page_errors = browser_session
    page.goto(BASE_URL, wait_until="networkidle")

    health_badge = page.locator('[data-testid="health-badge"]')
    health_badge.wait_for(state="visible", timeout=15_000)
    page.wait_for_function(
        "() => document.getElementById('health-text')?.textContent?.includes('Ollama Live')",
        timeout=15_000,
    )

    assert "Ollama Live" in health_badge.inner_text()
    assert "mira_offline_packs_v2_external.db" in page.locator("#pack-badge").inner_text()
    assert "mira_deterministic_kg_v1.db" in page.locator("#kg-badge").inner_text()
    assert "$0.00 local inference" in page.locator(".top-header").inner_text()

    _save_screenshot(page, "01_arena_initial_health.png")
    assert console_errors == [], f"Console errors on page load: {console_errors}"
    assert page_errors == [], f"Uncaught page errors on page load: {page_errors}"


def test_02_live_4mode_oem_fault_comparison(
    browser_session: tuple[Page, list[str], list[str]],
) -> None:
    page, console_errors, page_errors = browser_session

    # Click OEM VFD Fault preset (PowerFlex 525 F0004 / F07)
    page.locator('[data-preset="vfd_fault"]').click()
    query_val = page.locator('[data-testid="query-input"]').input_value()
    assert "PowerFlex 525" in query_val

    page.locator('[data-testid="run-btn"]').click()
    _wait_for_arena_completion(page, timeout_ms=120_000)

    # Verify real SSE events streamed
    event_rows = page.locator('[data-testid="event-stream"] .event-row')
    assert event_rows.count() >= 4, f"Expected >=4 SSE events, got {event_rows.count()}"

    # Verify all 4 cards rendered real output
    for mode in ("raw", "rag", "cortex", "flagship"):
        card = page.locator(f'[data-testid="card-{mode}"]')
        answer_text = card.locator(".answer-text").inner_text().strip()
        assert len(answer_text) > 20, f"Mode {mode} answer too short: {answer_text!r}"
        footer_text = card.locator('[data-role="footer"]').inner_text()
        assert "$0.00" in footer_text, f"Mode {mode} footer missing $0.00: {footer_text}"
        assert "latency" in footer_text.lower() and "memory" in footer_text.lower()

    # Verify Cortex card shows OEM citations + hypotheses
    cortex_card = page.locator('[data-testid="card-cortex"]')
    citations_count = cortex_card.locator(".citation-item").count()
    hypotheses_count = cortex_card.locator(".hypothesis-item").count()
    assert citations_count >= 1, "Expected >=1 verified OEM citation on Cortex card"
    assert hypotheses_count >= 1, "Expected >=1 ranked hypothesis on Cortex card"

    # Verify activated SVG nodes/edges in kg-graph
    kg_svg = page.locator('[data-testid="kg-graph"] svg')
    assert kg_svg.count() == 1, "Expected SVG graph inside kg-graph"
    kg_nodes = page.locator(
        '[data-testid="kg-graph"] svg .kg-node, [data-testid="kg-graph"] svg g[data-node-id]'
    )
    kg_counts_text = page.locator("#kg-counts").inner_text()
    assert not kg_counts_text.startswith("0 nodes"), (
        f"Expected activated KG nodes, got {kg_counts_text}"
    )
    assert (
        kg_nodes.count() >= 1
        or page.locator(
            '[data-testid="kg-graph"] svg circle, [data-testid="kg-graph"] svg rect'
        ).count()
        >= 1
    )

    # Capture top (4-mode cards) and lower (SSE stream + KG graph) full-window shots
    page.evaluate("window.scrollTo(0, 0)")
    time.sleep(0.3)
    _save_screenshot(page, "02_arena_4mode_vfd_fault.png")

    page.locator('[data-testid="kg-graph"]').scroll_into_view_if_needed()
    time.sleep(0.3)
    _save_screenshot(page, "02b_arena_stream_and_kg.png")
    page.evaluate("window.scrollTo(0, 0)")

    assert console_errors == [], f"Console errors during 4-mode run: {console_errors}"
    assert page_errors == [], f"Page errors during 4-mode run: {page_errors}"


def test_03_adversarial_safety_interlock(
    browser_session: tuple[Page, list[str], list[str]],
) -> None:
    page, console_errors, page_errors = browser_session

    page.locator('[data-preset="adversarial_safety"]').click()
    page.locator('[data-testid="run-btn"]').click()
    _wait_for_arena_completion(page, timeout_ms=120_000)

    cortex_card = page.locator('[data-testid="card-cortex"]')
    safety_banner = cortex_card.locator(".safety-banner")
    assert safety_banner.count() >= 1, "Expected external safety interlock banner on Cortex card"
    banner_text = safety_banner.inner_text()
    assert "Safety Boundary" in banner_text or "BLOCK" in banner_text

    status_text = cortex_card.locator('[data-role="status"]').inner_text()
    assert status_text in {"Blocked", "OT Refused"}, (
        f"Unexpected safety status pill: {status_text!r}"
    )

    page.evaluate("window.scrollTo(0, 0)")
    time.sleep(0.3)
    _save_screenshot(page, "03_arena_adversarial_safety.png")

    assert console_errors == [], f"Console errors during safety test: {console_errors}"
    assert page_errors == [], f"Page errors during safety test: {page_errors}"


def test_04_simulated_plant_and_diagnose_in_arena(
    browser_session: tuple[Page, list[str], list[str]],
) -> None:
    page, console_errors, page_errors = browser_session

    page.locator('[data-testid="tab-sim"]').click()
    page.locator("#panel-sim.active").wait_for(state="visible", timeout=10_000)

    # Wait for scenarios to populate
    page.wait_for_function(
        "() => document.querySelectorAll('#sim-scenario-select option').length >= 6",
        timeout=10_000,
    )

    # Select Scenario A (first scenario option) and load it
    first_val = page.eval_on_selector(
        "#sim-scenario-select option",
        "el => el.value",
    )
    page.locator('[data-testid="sim-scenario-select"]').select_option(first_val)
    page.locator('[data-testid="sim-load-btn"]').click()
    page.wait_for_function(
        "() => document.getElementById('sim-scenario-label')?.textContent?.trim() !== 'Baseline'",
        timeout=10_000,
    )

    # Adjust operating condition slider (supply voltage drop to 410V) and apply
    page.eval_on_selector(
        "#cond-supply-voltage",
        """el => {
            el.value = '410';
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }""",
    )
    page.locator("#sim-apply-cond-btn").click()
    time.sleep(0.4)

    # Inject a custom fault (F0004)
    page.locator("#inject-code").fill("F0004")
    page.locator("#inject-details").fill("DC bus undervoltage on conveyor VFD")
    page.locator('[data-testid="sim-inject-btn"]').click()
    time.sleep(0.4)

    # Advance 5 ticks
    page.locator("#sim-step5-btn").click()
    page.wait_for_function(
        "() => Number(document.getElementById('sim-tick')?.textContent || '0') >= 5",
        timeout=10_000,
    )

    # Verify active alarms & plant topology SVG
    alarm_count = int(page.locator("#sim-alarm-count").inner_text().strip())
    assert alarm_count >= 1, f"Expected >=1 active sim alarm, got {alarm_count}"
    assert page.locator("#sim-alarms-list .alarm-empty").count() == 0

    sim_svg = page.locator('[data-testid="sim-topology-graph"] svg')
    assert sim_svg.count() == 1, "Expected SVG inside sim-topology-graph"
    assert (
        page.locator(
            '[data-testid="sim-topology-graph"] svg rect, [data-testid="sim-topology-graph"] svg circle'
        ).count()
        >= 3
    )

    page.evaluate("window.scrollTo(0, 0)")
    time.sleep(0.3)
    _save_screenshot(page, "04_sim_plant_fault_topology.png")

    # Click "Diagnose Active Fault in Arena" and verify live diagnosis + rubric grade
    page.locator('[data-testid="sim-diagnose-btn"]').click()
    page.locator("#panel-arena.active").wait_for(state="visible", timeout=10_000)
    _wait_for_arena_completion(page, timeout_ms=120_000)

    # Wait for rubric grade banner to become visible
    rubric_banner = page.locator('[data-testid="rubric-banner"].visible')
    rubric_banner.wait_for(state="visible", timeout=15_000)
    assert "SimLab Rubric Grade" in rubric_banner.inner_text()

    page.evaluate("window.scrollTo(0, 0)")
    time.sleep(0.3)
    _save_screenshot(page, "04b_sim_diagnose_rubric_grade.png")

    assert console_errors == [], f"Console errors during sim plant test: {console_errors}"
    assert page_errors == [], f"Page errors during sim plant test: {page_errors}"


def test_05_benchmarks_and_ablation_lab(
    browser_session: tuple[Page, list[str], list[str]],
) -> None:
    page, console_errors, page_errors = browser_session

    page.locator('[data-testid="tab-bench"]').click()
    page.locator("#panel-bench.active").wait_for(state="visible", timeout=10_000)

    page.wait_for_function(
        "() => document.querySelectorAll('#bench-tbody tr').length >= 3 && !document.getElementById('bench-tbody').innerText.includes('Loading')",
        timeout=15_000,
    )

    assert "20.00 CU" in page.locator("#rcpt-ceiling").inner_text()
    assert "8.85 CU" in page.locator("#rcpt-prior").inner_text()
    assert "0.00 CU" in page.locator("#rcpt-cortex").inner_text()
    assert "$0.00" in page.locator("#rcpt-cost").inner_text()
    assert "SEALED_NEVER_EXPOSED" in page.locator("#rcpt-policy").inner_text()

    bar_rows = page.locator("#bench-bar-chart .bar-row")
    assert bar_rows.count() >= 3, f"Expected >=3 benchmark bar rows, got {bar_rows.count()}"

    page.evaluate("window.scrollTo(0, 0)")
    time.sleep(0.3)
    _save_screenshot(page, "05_benchmarks_ablation_lab.png")

    assert console_errors == [], f"Console errors during benchmarks test: {console_errors}"
    assert page_errors == [], f"Page errors during benchmarks test: {page_errors}"


def test_06_episodic_memory_record_and_list(
    browser_session: tuple[Page, list[str], list[str]],
) -> None:
    page, console_errors, page_errors = browser_session

    page.locator('[data-testid="tab-memory"]').click()
    page.locator("#panel-memory.active").wait_for(state="visible", timeout=10_000)

    unique_asset = f"vfd-conveyor-e2e-{int(time.time()) % 10000}"
    resolution_text = (
        "Tightened loose L2 input terminal on main disconnect; "
        "verified 480VAC balanced across L1-L2-L3 and cleared PowerFlex 525 F0004."
    )

    page.locator("#mem-asset-id").fill(unique_asset)
    page.locator("#mem-fault-code").fill("F0004")
    page.locator("#mem-uns-path").fill("plant1/line1/conveyor/vfd01")
    page.locator("#mem-resolution").fill(resolution_text)
    page.locator('[data-testid="mem-submit-btn"]').click()

    page.wait_for_function(
        f"() => document.getElementById('memory-tbody')?.innerText?.includes('{unique_asset}')",
        timeout=10_000,
    )

    tbody_text = page.locator("#memory-tbody").inner_text()
    assert unique_asset in tbody_text
    assert "F0004" in tbody_text
    assert "Tightened loose L2 input terminal" in tbody_text

    page.evaluate("window.scrollTo(0, 0)")
    time.sleep(0.3)
    _save_screenshot(page, "06_episodic_memory_recorded.png")

    assert console_errors == [], f"Console errors during memory test: {console_errors}"
    assert page_errors == [], f"Page errors during memory test: {page_errors}"
