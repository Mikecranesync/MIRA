"""Hermetic unit tests for tools/ping_indexnow.py (Lane 3 / PR 5D)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys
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


def test_normalize_host_url_rejects_foreign_hosts_traversal_userinfo_and_fragments() -> None:
    assert idx.normalize_host_url("https://factorylm.com/parameters/durapulse-gs4") == (
        "https://factorylm.com/parameters/durapulse-gs4"
    )
    assert idx.normalize_host_url("https://FACTORYLM.COM:443") == "https://factorylm.com/"
    assert idx.normalize_host_url("http://factorylm.com/equipment") is None
    assert idx.normalize_host_url("https://evil.example.com/equipment") is None
    assert idx.normalize_host_url("https://factorylm.com@evil.example.com/equipment") is None
    assert idx.normalize_host_url("https://factorylm.com/swap/../admin") is None
    assert idx.normalize_host_url("https://factorylm.com/swap//double") is None
    assert idx.normalize_host_url("https://factorylm.com/equipment#") is None
    assert idx.normalize_host_url("https://factorylm.com/equipment#top") is None
    assert idx.normalize_host_url("javascript:alert(1)") is None


def test_xml_doctype_and_entity_declarations_are_rejected() -> None:
    evil_xml = (
        '<?xml version="1.0"?>'
        '<!DOCTYPE lolz [<!ENTITY lol "lol">]>'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
        "<url><loc>https://factorylm.com/&lol;</loc></url>"
        "</urlset>"
    )
    with pytest.raises(ValueError, match="DOCTYPE/ENTITY"):
        idx.parse_sitemap_xml(evil_xml)


def test_diff_submits_only_new_and_bumped_lastmod_urls(tmp_path: Path) -> None:
    state_file = tmp_path / "indexnow-state.json"
    posted: list[dict[str, Any]] = []

    def fake_post(endpoint: str, payload: dict[str, Any]) -> tuple[int, str]:
        assert endpoint == idx.DEFAULT_ENDPOINT
        posted.append(payload)
        return 202, ""

    # Include un-normalized host case + bare root to prove no post-POST KeyError
    first_entries = [
        idx.SitemapEntry("https://FACTORYLM.COM", "2026-12-10"),
        idx.SitemapEntry("https://factorylm.com/parameters/durapulse-gs4", "2026-12-10"),
        idx.SitemapEntry("https://evil.example.com/ignored", "2026-12-10"),
    ]
    res1 = idx.submit_indexnow_diff(
        first_entries,
        key="5f78aeeffc5661a1811fb08975c2c8e4",
        state_file=state_file,
        dry_run=False,
        http_post=fake_post,
    )
    assert res1["status"] == "submitted"
    assert res1["total_discovered"] == 2
    assert res1["submitted_count"] == 2
    assert len(posted) == 1
    assert posted[0]["urlList"] == [
        "https://factorylm.com/",
        "https://factorylm.com/parameters/durapulse-gs4",
    ]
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
        idx.SitemapEntry("https://factorylm.com/", "2026-12-10"),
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


def test_partial_batch_failure_saves_batch_0_and_retries_only_batch_1(tmp_path: Path) -> None:
    state_file = tmp_path / "partial-state.json"
    attempts = 0
    posted_batches: list[list[str]] = []

    def flaky_post(_endpoint: str, payload: dict[str, Any]) -> tuple[int, str]:
        nonlocal attempts
        attempts += 1
        posted_batches.append(list(payload["urlList"]))
        if attempts == 2:
            return 429, "Too Many Requests"
        return 202, ""

    entries = [
        idx.SitemapEntry(f"https://factorylm.com/parameters/model-{i}", "2026-12-11")
        for i in range(4)
    ]
    res1 = idx.submit_indexnow_diff(
        entries,
        key="5f78aeeffc5661a1811fb08975c2c8e4",
        state_file=state_file,
        batch_size=2,
        dry_run=False,
        http_post=flaky_post,
    )
    assert res1["status"] == "error"
    assert res1["submitted_count"] == 2
    assert state_file.is_file()

    # Next run retries ONLY the 2 failed URLs from batch 1
    res2 = idx.submit_indexnow_diff(
        entries,
        key="5f78aeeffc5661a1811fb08975c2c8e4",
        state_file=state_file,
        batch_size=2,
        dry_run=False,
        http_post=flaky_post,
    )
    assert res2["status"] == "submitted"
    assert res2["submitted_count"] == 2
    assert posted_batches[-1] == [
        "https://factorylm.com/parameters/model-2",
        "https://factorylm.com/parameters/model-3",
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


def test_pack_json_extraction_matches_actual_lane1_schemas_without_cross_contamination(
    tmp_path: Path,
) -> None:
    # Actual #6523 shape: top-level JSON list with `path: "/<slug>-fault-codes"`
    guides_file = tmp_path / "pack-equipment-guides.generated.json"
    guides_file.write_text(
        json.dumps(
            [
                {
                    "slug": "abb-acs150",
                    "path": "/abb-acs150-fault-codes",
                    "updated": "2026-12-11",
                    "entries": [],
                }
            ]
        ),
        encoding="utf-8",
    )
    guide_entries = idx.extract_urls_from_pack_json(guides_file)
    assert {e.url for e in guide_entries} == {
        "https://factorylm.com/equipment",
        "https://factorylm.com/abb-acs150-fault-codes",
    }

    # Actual #6530 shape: top-level JSON list with `path: "/parameters/<slug>"`
    params_file = tmp_path / "pack-parameters.generated.json"
    params_file.write_text(
        json.dumps(
            [
                {
                    "slug": "durapulse-gs4",
                    "path": "/parameters/durapulse-gs4",
                    "updated": "2026-12-11",
                    "parameters": [],
                }
            ]
        ),
        encoding="utf-8",
    )
    param_entries = idx.extract_urls_from_pack_json(params_file)
    assert {e.url for e in param_entries} == {
        "https://factorylm.com/parameters",
        "https://factorylm.com/parameters/durapulse-gs4",
    }

    # Actual #6533 shape: dict with `updated`, `concepts`, `models`, `indexedPairs`
    # MUST NOT emit `/parameters/*` URLs from `models`!
    swaps_file = tmp_path / "pack-swaps.generated.json"
    swaps_file.write_text(
        json.dumps(
            {
                "updated": "2026-12-11",
                "concepts": [],
                "models": [{"slug": "abb-acs150", "mappings": {}}],
                "indexedPairs": [
                    {
                        "slug": "durapulse-gs4-to-powerflex-525",
                        "path": "/swap/durapulse-gs4-to-powerflex-525",
                        "sourceSlug": "durapulse-gs4",
                        "targetSlug": "powerflex-525",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    swap_entries = idx.extract_urls_from_pack_json(swaps_file)
    swap_urls = {e.url for e in swap_entries}
    assert swap_urls == {
        "https://factorylm.com/swap",
        "https://factorylm.com/swap/durapulse-gs4-to-powerflex-525",
    }
    assert all("/parameters/" not in u for u in swap_urls)
    assert dict((e.url, e.fingerprint) for e in swap_entries)["https://factorylm.com/swap"] == (
        "2026-12-11"
    )

    # Unrecognized JSON shape raises loudly instead of silently returning []
    unknown_file = tmp_path / "unknown.json"
    unknown_file.write_text(json.dumps({"hello": "world"}), encoding="utf-8")
    with pytest.raises(ValueError, match="Unrecognized pack JSON schema"):
        idx.extract_urls_from_pack_json(unknown_file)


def test_key_validation_and_cli_rejects_http_and_bad_host(tmp_path: Path) -> None:
    bad_file = tmp_path / "wrongname.txt"
    bad_file.write_text("5f78aeeffc5661a1811fb08975c2c8e4\n", encoding="utf-8")
    with pytest.raises(ValueError, match="must match key contents"):
        idx.load_indexnow_key(bad_file)

    bad_ext = tmp_path / "5f78aeeffc5661a1811fb08975c2c8e4.json"
    bad_ext.write_text("5f78aeeffc5661a1811fb08975c2c8e4\n", encoding="utf-8")
    with pytest.raises(ValueError, match=r"\.txt"):
        idx.load_indexnow_key(bad_ext)

    with pytest.raises(ValueError, match="https://"):
        idx.main(
            ["--sitemap", "http://factorylm.com/sitemap.xml", "--key-file", str(REPO_KEY_FILE)]
        )

    with pytest.raises(ValueError, match="Invalid hostname"):
        idx.main(
            [
                "--sitemap",
                str(REPO_SITEMAP),
                "--host",
                "https://factorylm.com",
                "--key-file",
                str(REPO_KEY_FILE),
            ]
        )

    # Remote SSRF host mismatch blocked inside _default_http_get
    with pytest.raises(ValueError, match="factorylm.com"):
        idx._default_http_get("https://evil.example.com/sitemap.xml", host="factorylm.com")
