"""Tests for fail-closed robots.txt compliance checker (RFC 9309). Zero real HTTP calls."""

from __future__ import annotations

import json
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

import httpx
import pytest
from crawler.robots_checker import RobotsChecker

ROBOTS_ALLOW_ALL = "User-agent: *\nAllow: /"
ROBOTS_BLOCK_MANUALS = "User-agent: *\nDisallow: /manuals/"
ROBOTS_BLOCK_MIRA = "User-agent: MiraCrawler\nDisallow: /"


def _make_checker(tmp_path: Path) -> RobotsChecker:
    return RobotsChecker(cache_dir=tmp_path, user_agent="MiraCrawler/1.0", ttl_hours=24)


class TestRobotsChecker:
    @patch("crawler.robots_checker.httpx.get")
    def test_200_allows_permitted_path(self, mock_get, tmp_path):
        """HTTP 200 with Allow policy → allow."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.text = ROBOTS_ALLOW_ALL
        mock_get.return_value = mock_resp

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/manuals/guide.pdf") is True

    @patch("crawler.robots_checker.httpx.get")
    def test_200_blocks_disallowed_path(self, mock_get, tmp_path):
        """HTTP 200 with Disallow: /manuals/ → block /manuals/, allow /public/."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.text = ROBOTS_BLOCK_MANUALS
        mock_get.return_value = mock_resp

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/manuals/guide.pdf") is False
        assert checker.is_allowed("https://example.com/public/page.html") is True

    @patch("crawler.robots_checker.httpx.get")
    def test_200_blocks_by_user_agent(self, mock_get, tmp_path):
        """HTTP 200 blocking our specific user agent → block."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.text = ROBOTS_BLOCK_MIRA
        mock_get.return_value = mock_resp

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/anything") is False

    @patch("crawler.robots_checker.httpx.get")
    def test_200_respects_query_string_disallow_per_rfc_9309(self, mock_get, tmp_path):
        """RFC 9309 §2.2.2: Disallow rules with query strings apply to the full path?query."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.text = "User-agent: *\nDisallow: /files?secret=1"
        mock_get.return_value = mock_resp

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/files?secret=1") is False
        assert checker.is_allowed("https://example.com/files?public=1") is True
        assert checker.is_allowed("https://example.com/files") is True

    @patch("crawler.robots_checker.httpx.get")
    def test_404_allows_per_rfc_9309(self, mock_get, tmp_path):
        """Verified HTTP 404 (no robots.txt) → allow per RFC 9309."""
        mock_resp = MagicMock()
        mock_resp.status_code = 404
        mock_get.return_value = mock_resp

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/manuals/guide.pdf") is True

    @pytest.mark.parametrize("status_code", [401, 403, 429, 500, 502, 503, 504])
    @patch("crawler.robots_checker.httpx.get")
    def test_non_200_non_404_status_fails_closed(self, mock_get, tmp_path, status_code):
        """HTTP 403 / 429 / 5xx / other non-200/404 status → fail closed (False)."""
        mock_resp = MagicMock()
        mock_resp.status_code = status_code
        mock_resp.text = ""
        mock_get.return_value = mock_resp

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/manuals/guide.pdf") is False
        # Must NOT persist failed fetches as an allow cache entry
        assert list((tmp_path / "robots").glob("*.json")) == []

    @patch("crawler.robots_checker.httpx.get")
    def test_timeout_fails_closed(self, mock_get, tmp_path):
        """httpx.TimeoutException fetching robots.txt → fail closed (False)."""
        mock_get.side_effect = httpx.ReadTimeout("timed out")

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/test") is False
        assert list((tmp_path / "robots").glob("*.json")) == []

    @patch("crawler.robots_checker.httpx.get")
    def test_network_error_fails_closed(self, mock_get, tmp_path):
        """Generic network/connection error fetching robots.txt → fail closed (False)."""
        mock_get.side_effect = httpx.ConnectError("Connection refused")

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/test") is False
        assert list((tmp_path / "robots").glob("*.json")) == []

    @patch("crawler.robots_checker.httpx.get")
    def test_recovers_after_transient_error(self, mock_get, tmp_path):
        """Transient 500 fails closed without poisoning cache; subsequent 200 succeeds."""
        fail_resp = MagicMock(status_code=500, text="Internal Server Error")
        ok_resp = MagicMock(status_code=200, text=ROBOTS_ALLOW_ALL)
        mock_get.side_effect = [fail_resp, ok_resp]

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/doc.pdf") is False
        assert checker.is_allowed("https://example.com/doc.pdf") is True
        assert mock_get.call_count == 2

    @pytest.mark.parametrize(
        "bad_url",
        [
            "",
            "not-a-url",
            "://missing-scheme.example.com/a",
            "https:///no-host",
            "ftp://example.com/manual.pdf",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://example.com/bad url with spaces.pdf",
        ],
    )
    @patch("crawler.robots_checker.httpx.get")
    def test_malformed_url_fails_closed_without_fetching(self, mock_get, tmp_path, bad_url):
        """Malformed or non-http(s) URLs fail closed and never issue HTTP requests."""
        checker = _make_checker(tmp_path)
        assert checker.is_allowed(bad_url) is False
        mock_get.assert_not_called()

    @patch("crawler.robots_checker.httpx.get")
    def test_caches_verified_200_result(self, mock_get, tmp_path):
        """Second call on verified 200 uses cache and doesn't re-fetch."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.text = ROBOTS_ALLOW_ALL
        mock_get.return_value = mock_resp

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/a") is True
        assert checker.is_allowed("https://example.com/b") is True
        mock_get.assert_called_once()

    @patch("crawler.robots_checker.httpx.get")
    def test_cache_file_written_with_verified_status(self, mock_get, tmp_path):
        """Verified cache file persists fetched_at, status, and content."""
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.text = ROBOTS_ALLOW_ALL
        mock_get.return_value = mock_resp

        checker = _make_checker(tmp_path)
        assert checker.is_allowed("https://example.com/test") is True

        cache_files = list((tmp_path / "robots").glob("*.json"))
        assert len(cache_files) == 1
        data = json.loads(cache_files[0].read_text())
        assert "fetched_at" in data
        assert data["status"] == 200
        assert data["content"] == ROBOTS_ALLOW_ALL

    @patch("crawler.robots_checker.httpx.get")
    def test_legacy_unverified_cache_entry_is_ignored(self, mock_get, tmp_path):
        """Pre-fix cache entries lacking a verified HTTP status trigger a fresh fail-closed check."""
        checker = _make_checker(tmp_path)
        cache_path = checker._cache_key("example.com")
        cache_path.write_text(json.dumps({"fetched_at": time.time(), "content": ""}))

        mock_resp = MagicMock(status_code=403, text="Forbidden")
        mock_get.return_value = mock_resp

        assert checker.is_allowed("https://example.com/test") is False
        mock_get.assert_called_once()

    def test_clear_cache(self, tmp_path):
        """clear_cache removes all cached files."""
        checker = _make_checker(tmp_path)
        robots_dir = tmp_path / "robots"
        robots_dir.mkdir(exist_ok=True)
        (robots_dir / "test.json").write_text("{}")

        count = checker.clear_cache()
        assert count == 1
        assert list(robots_dir.glob("*.json")) == []
