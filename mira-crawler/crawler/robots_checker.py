"""robots.txt compliance checker with disk-backed TTL cache (fail-closed, RFC 9309).

Checks robots.txt before every domain crawl. Verified HTTP 200 / 404 results are
cached for 24 hours to avoid hammering the same robots.txt repeatedly.

Fail-closed posture:
- Explicit HTTP 200: parsed via RobotFileParser; allowed iff `can_fetch` is True.
- Verified HTTP 404: allowed per RFC 9309 (no robots.txt policy published).
- HTTP 403 / 429 / 5xx / other statuses, network errors, timeouts, or malformed
  URLs: FAIL CLOSED (`return False`) and never cached as allow-all.

Usage:
    checker = RobotsChecker(cache_dir=Path("/app/cache"), user_agent="MiraCrawler/1.0")
    if checker.is_allowed("https://example.com/manuals/guide.pdf"):
        # safe to fetch
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
from pathlib import Path
from urllib.parse import urlparse
from urllib.robotparser import RobotFileParser

import httpx

logger = logging.getLogger("mira-crawler.robots")

DEFAULT_TTL_HOURS = 24
_ALLOWED_SCHEMES = frozenset({"http", "https"})
_VERIFIED_STATUSES = frozenset({200, 404})


class RobotsChecker:
    """Check URLs against robots.txt with a fail-closed, disk-backed TTL cache."""

    def __init__(
        self,
        cache_dir: Path,
        user_agent: str = "MiraCrawler/1.0",
        ttl_hours: int = DEFAULT_TTL_HOURS,
    ) -> None:
        self.cache_dir = cache_dir / "robots"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.user_agent = user_agent
        self.ttl_seconds = ttl_hours * 3600
        self._parsers: dict[str, RobotFileParser] = {}

    def _cache_key(self, domain: str) -> Path:
        """Get cache file path for a domain."""
        safe = hashlib.md5(domain.encode()).hexdigest()
        return self.cache_dir / f"{safe}.json"

    def _load_cached(self, domain: str) -> str | None:
        """Load cached robots.txt content if verified (200/404) and still within TTL."""
        path = self._cache_key(domain)
        if not path.exists():
            return None
        try:
            data = json.loads(path.read_text())
            if (
                isinstance(data, dict)
                and data.get("status") in _VERIFIED_STATUSES
                and isinstance(data.get("content"), str)
                and time.time() - data.get("fetched_at", 0) < self.ttl_seconds
            ):
                return data["content"]
        except (json.JSONDecodeError, KeyError, TypeError, ValueError):
            pass
        return None

    def _save_cache(self, domain: str, content: str, status: int) -> None:
        """Persist a verified (HTTP 200 or 404) robots.txt result to disk cache."""
        if status not in _VERIFIED_STATUSES:
            return
        path = self._cache_key(domain)
        path.write_text(
            json.dumps({"fetched_at": time.time(), "status": status, "content": content})
        )

    def _fetch_robots(self, domain: str) -> tuple[str | None, int | None]:
        """Fetch robots.txt from a domain.

        Returns `(content, status_code)` on explicit HTTP 200 or verified HTTP 404.
        Returns `(None, status_or_none)` on 403, 429, 5xx, any other status, or
        network/timeout failure so callers fail closed.
        """
        url = f"https://{domain}/robots.txt"
        try:
            resp = httpx.get(url, timeout=10.0, follow_redirects=True)
            status = resp.status_code
            if status == 200:
                content = resp.text
                logger.info("Fetched robots.txt from %s (%d bytes)", domain, len(content))
                return content, 200
            if status == 404:
                logger.info(
                    "No robots.txt at %s (HTTP 404) — allowing per RFC 9309",
                    domain,
                )
                return "", 404
            logger.warning(
                "robots.txt fetch for %s returned HTTP %d — failing closed (blocking)",
                domain,
                status,
            )
            return None, status
        except Exception as e:
            logger.warning(
                "Failed to fetch robots.txt from %s: %s — failing closed (blocking)",
                domain,
                e,
            )
            return None, None

    def _get_parser(self, domain: str) -> RobotFileParser | None:
        """Get or create a RobotFileParser for a domain, or None if unavailable (fail closed)."""
        if domain in self._parsers:
            return self._parsers[domain]

        # Check disk cache first (only verified 200/404 entries are loaded).
        content = self._load_cached(domain)
        if content is None:
            content, status = self._fetch_robots(domain)
            if content is None or status not in _VERIFIED_STATUSES:
                return None
            self._save_cache(domain, content, status)

        parser = RobotFileParser()
        parser.parse(content.splitlines())
        self._parsers[domain] = parser
        return parser

    def is_allowed(self, url: str) -> bool:
        """Check if a URL is allowed by its domain's robots.txt (fail-closed).

        Returns True ONLY if:
        - `url` is a valid http(s) URL with a non-empty host, AND
        - robots.txt returned HTTP 200 with `can_fetch == True`, OR
        - robots.txt returned verified HTTP 404 (per RFC 9309).

        Returns False on Disallow, HTTP 403/429/5xx/other status, network errors,
        timeouts, or malformed URLs.
        """
        if not isinstance(url, str) or not url or any(ch.isspace() for ch in url):
            logger.warning("Malformed URL for robots.txt check: %r — failing closed", url)
            return False
        try:
            parsed = urlparse(url)
            if parsed.scheme.lower() not in _ALLOWED_SCHEMES:
                logger.warning(
                    "Unsupported URL scheme %r for robots.txt check (%s) — failing closed",
                    parsed.scheme,
                    url,
                )
                return False
            domain = parsed.netloc
            if not domain or not parsed.hostname:
                logger.warning(
                    "Cannot parse host from URL: %s — failing closed",
                    url,
                )
                return False
            parser = self._get_parser(domain)
            if parser is None:
                logger.info("BLOCKED (fail-closed robots.txt unavailable): %s", url)
                return False
            path = parsed.path or "/"
            target = f"{path}?{parsed.query}" if parsed.query else path
            allowed = parser.can_fetch(self.user_agent, target)
            if not allowed:
                logger.info("BLOCKED by robots.txt: %s", url)
            return allowed
        except Exception as e:
            logger.warning(
                "robots.txt check failed for %s: %s — failing closed",
                url,
                e,
            )
            return False

    def clear_cache(self) -> int:
        """Clear all cached robots.txt files. Returns count of files removed."""
        count = 0
        for f in self.cache_dir.glob("*.json"):
            f.unlink()
            count += 1
        self._parsers.clear()
        return count
