"""Hermetic unit tests for tools/ping_indexnow.py (Lane 3 / PR 5D)."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
_SPEC = importlib.util.spec_from_file_location(
    "ping_indexnow", REPO_ROOT / "tools" / "ping_indexnow.py"
)
assert _SPEC and _SPEC.loader
idx = importlib.util.module_from_spec(_SPEC)
sys.modules["ping_indexnow"] = idx
_SPEC.loader.exec_module(idx)

REPO_KEY_FILE = REPO_ROOT / idx.DEFAULT_KEY_FILE
REPO_SITEMAP = REPO_ROOT / "mira-web/src/factorylm-ui/marketing-next/site/sitemap-site.xml"


def test_repo_indexnow_key_and_sitemap_parse_cleanly() -> None:
    key = idx.load_indexnow_key(REPO_KEY_FILE)
    assert key == "5f78aeeffc5661a1811fb08975c2c8e4"

    entries = idx.parse_sitemap_xml(REPO_SITEMAP.read_text(encoding="utf-8"))
    urls = {e.url for e in entries}
    assert "https://factorylm.com/" in urls
    assert "https://factorylm.com/equipment" in urls
    assert "https://factorylm.com/powerflex-525-fault-codes" in urls


def test_normalize_host_url_rejects_foreign_hosts_http_and_fragments() -> None:
    assert idx.normalize_host_url("https://factorylm.com/parameters/durapulse-gs4") == (
        "https://factorylm.com/parameters/durapulse-gs4"
    )
    assert idx.normalize_host_url("http://factorylm.com/equipment") is None
    assert idx.normalize_host_url("https://evil.example.com/equipment") is None
    assert idx.normalize_host_url("https://factorylm.com/equipment#top") is None
    assert idx.normalize_host_url("javascript:alert(1)") is None


def test_diff_submits_only_new_and_bumped_lastmod_urls(tmp_path: Path) -> None:
    state_file = tmp_path / "indexnow-state.json"
    posted: list[dict[str, Any]] = []

    def fake_post(endpoint: str, payload: dict[str, Any]) -> tuple[int, str]:
        assert endpoint == idx.DEFAULT_ENDPOINT
        posted.append(payload)
        return 202, ""

    first_entries = [
        idx.SitemapEntry("https://factorylm.com/equipment", "2026-12-10"),
        idx.SitemapEntry("https://factorylm.com/parameters/durapulse-gs4", "2026-12-10"),
    ]
    res1 = idx.submit_indexnow_diff(
        first_entries,
        key="5f78aeeffc5661a1811fb08975c2c8e4",
        state_file=state_file,
        dry_run=False,
        http_post=fake_post,
    )
    assert res1["status"] == "submitted"
    assert res1["submitted_count"] == 2
    assert len(posted) == 1
    assert posted[0]["keyLocation"] == (
        "https://factorylm.com/5f78aeeffc5661a1811fb08975c2c8e4.txt"
    )

    # Re-running with identical entries is a no-op (zero network calls)
    res_noop = idx.submit_indexnow_diff(
        first_entries,
        key="5f78aeeffc5661a1811fb08975c2c8e4",
        state_file=state_file,
        dry_run=False,
        http_post=fake_post,
    )
    assert res_noop["status"] == "noop"
    assert res_noop["submitted_count"] == 0
    assert len(posted) == 1

    # Bump lastmod on one URL + add one new swap URL -> submits ONLY those two
    next_entries = [
        idx.SitemapEntry("https://factorylm.com/equipment", "2026-12-10"),
        idx.SitemapEntry("https://factorylm.com/parameters/durapulse-gs4", "2026-12-11"),
        idx.SitemapEntry("https://factorylm.com/swap/durapulse-gs4-to-powerflex-525", "2026-12-11"),
    ]
    res2 = idx.submit_indexnow_diff(
        next_entries,
        key="5f78aeeffc5661a1811fb08975c2c8e4",
        state_file=state_file,
        dry_run=False,
        http_post=fake_post,
    )
    assert res2["status"] == "submitted"
    assert res2["submitted_count"] == 2
    assert posted[1]["urlList"] == [
        "https://factorylm.com/parameters/durapulse-gs4",
        "https://factorylm.com/swap/durapulse-gs4-to-powerflex-525",
    ]


def test_dry_run_never_posts_and_never_writes_state(tmp_path: Path) -> None:
    state_file = tmp_path / "never-created.json"

    def must_not_call(_endpoint: str, _payload: dict[str, Any]) -> tuple[int, str]:
        raise AssertionError("http_post must not be called in dry_run")

    res = idx.submit_indexnow_diff(
        [idx.SitemapEntry("https://factorylm.com/swap", "2026-12-11")],
        key="5f78aeeffc5661a1811fb08975c2c8e4",
        state_file=state_file,
        dry_run=True,
        http_post=must_not_call,
    )
    assert res["status"] == "dry_run"
    assert res["pending_submit_count"] == 1
    assert not state_file.exists()


def test_http_failure_does_not_mark_failed_batch_submitted(tmp_path: Path) -> None:
    state_file = tmp_path / "state.json"

    def fail_429(_endpoint: str, _payload: dict[str, Any]) -> tuple[int, str]:
        return 429, "Too Many Requests"

    res = idx.submit_indexnow_diff(
        [idx.SitemapEntry("https://factorylm.com/parameters", "2026-12-11")],
        key="5f78aeeffc5661a1811fb08975c2c8e4",
        state_file=state_file,
        dry_run=False,
        http_post=fail_429,
    )
    assert res["status"] == "error"
    assert res["submitted_count"] == 0
    assert not state_file.exists()


def test_batching_and_pack_json_extraction(tmp_path: Path) -> None:
    swaps_file = tmp_path / "pack-swaps.generated.json"
    swaps_file.write_text(
        json.dumps(
            {
                "generatedAt": "2026-12-11",
                "indexedPairs": [
                    {"sourceSlug": "abb-acs580", "targetSlug": "powerflex-525"},
                    {"sourceSlug": "durapulse-gs4", "targetSlug": "powerflex-525"},
                    {"sourceSlug": "danfoss-fc302", "targetSlug": "siemens-sinamics-g120"},
                    {"sourceSlug": "powerflex-525", "targetSlug": "yaskawa-ga500"},
                ],
            }
        ),
        encoding="utf-8",
    )

    entries = idx.extract_urls_from_pack_json(swaps_file)
    assert len(entries) == 5  # /swap + 4 canonical pair pages

    batches = idx.build_indexnow_batches(
        [e.url for e in entries],
        host="factorylm.com",
        key="5f78aeeffc5661a1811fb08975c2c8e4",
        batch_size=2,
    )
    assert [len(b["urlList"]) for b in batches] == [2, 2, 1]


def test_key_mismatch_filename_rejected(tmp_path: Path) -> None:
    bad_file = tmp_path / "wrongname.txt"
    bad_file.write_text("5f78aeeffc5661a1811fb08975c2c8e4\n", encoding="utf-8")
    with pytest.raises(ValueError, match="must match key contents"):
        idx.load_indexnow_key(bad_file)
