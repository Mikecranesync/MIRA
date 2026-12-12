#!/usr/bin/env python3
"""Diff-only IndexNow URL submitter for FactoryLM public equipment pages.

Reads canonical URLs from a sitemap XML (local file or ``https://`` URL)
and/or generated ``pack-*.generated.json`` catalogs, diffs them against a
local state manifest so ONLY newly added or updated (``<lastmod>`` bumped)
URLs are submitted, and posts batches to ``https://api.indexnow.org/indexnow``
using the repository's public IndexNow verification key.

Safety & hygiene guarantees:
  - Stdlib-only Python 3.12 (zero third-party deps).
  - Strictly enforces ``https://`` URLs on the target host (default
    ``factorylm.com``) and rejects foreign hosts, fragments, or unsafe schemes.
  - ``--dry-run`` (or omitting ``--apply``) never performs network POSTs and
    never mutates the state manifest.
  - Only advances the state manifest after an HTTP 200 or 202 response from
    the IndexNow endpoint; failed batches leave state untouched so the next
    run retries automatically.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import re
import sys
import xml.etree.ElementTree as ET
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

logger = logging.getLogger(__name__)

DEFAULT_HOST = "factorylm.com"
DEFAULT_ENDPOINT = "https://api.indexnow.org/indexnow"
DEFAULT_KEY_FILE = Path(
    "mira-web/src/factorylm-ui/marketing-next/site/5f78aeeffc5661a1811fb08975c2c8e4.txt"
)
DEFAULT_STATE_FILE = Path(".planning/indexnow-submitted.json")
DEFAULT_BATCH_SIZE = 500
MAX_INDEXNOW_BATCH_SIZE = 10_000
KEY_RE = re.compile(r"^[A-Za-z0-9-]{8,128}$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,127}$")
HTTP_TIMEOUT_SECONDS = 15


@dataclass(frozen=True)
class SitemapEntry:
    url: str
    fingerprint: str  # `<lastmod>` string or content hash


HttpPostFn = Callable[[str, dict[str, Any]], tuple[int, str]]
HttpGetFn = Callable[[str], str]


def load_indexnow_key(key_file: Path) -> str:
    """Read and validate the public IndexNow verification key file."""
    raw = key_file.read_text(encoding="utf-8").strip()
    if not KEY_RE.match(raw):
        raise ValueError(f"Invalid IndexNow key format in {key_file.name}")
    if key_file.stem != raw:
        raise ValueError(f"IndexNow key file stem {key_file.stem!r} must match key contents")
    return raw


def normalize_host_url(raw_url: str, *, host: str = DEFAULT_HOST) -> str | None:
    """Validate that ``raw_url`` is an ``https://`` URL belonging to ``host``."""
    if not isinstance(raw_url, str):
        return None
    trimmed = raw_url.strip()
    if not trimmed or any(ch.isspace() for ch in trimmed):
        return None
    parsed = urlsplit(trimmed)
    if parsed.scheme.lower() != "https":
        return None
    if parsed.netloc.lower() != host.lower():
        return None
    if parsed.fragment:
        return None
    path = parsed.path or "/"
    rebuilt = f"https://{host.lower()}{path}"
    if parsed.query:
        rebuilt = f"{rebuilt}?{parsed.query}"
    return rebuilt


def parse_sitemap_xml(
    xml_text: str,
    *,
    host: str = DEFAULT_HOST,
) -> list[SitemapEntry]:
    """Extract validated host URLs and ``<lastmod>`` markers from a sitemap XML."""
    root = ET.fromstring(xml_text)  # noqa: S314 (trusted local or HTTPS sitemap)
    entries: dict[str, str] = {}
    for elem in root.iter():
        tag = elem.tag.rsplit("}", 1)[-1]
        if tag != "url":
            continue
        loc_text = ""
        lastmod_text = ""
        for child in elem:
            ctag = child.tag.rsplit("}", 1)[-1]
            if ctag == "loc" and child.text:
                loc_text = child.text.strip()
            elif ctag == "lastmod" and child.text:
                lastmod_text = child.text.strip()
        clean_url = normalize_host_url(loc_text, host=host)
        if clean_url is None:
            continue
        entries[clean_url] = lastmod_text or "present"
    return [SitemapEntry(url=u, fingerprint=entries[u]) for u in sorted(entries)]


def _stable_hash(payload: Any) -> str:
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def extract_urls_from_pack_json(
    path: Path,
    *,
    host: str = DEFAULT_HOST,
) -> list[SitemapEntry]:
    """Project canonical URLs from ``pack-{guides,parameters,swaps}.generated.json``."""
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, Mapping):
        return []

    entries: dict[str, str] = {}
    generated_at = str(data.get("generatedAt") or data.get("generated_at") or "").strip()

    # 1. Fault code guides (`pack-guides.generated.json`)
    guides = data.get("guides")
    if isinstance(guides, list):
        for guide in guides:
            if not isinstance(guide, Mapping):
                continue
            slug = str(guide.get("slug") or "").strip().lower()
            if not SLUG_RE.match(slug):
                continue
            path_part = f"/{slug}" if slug.endswith("-fault-codes") else f"/{slug}-fault-codes"
            url = normalize_host_url(f"https://{host}{path_part}", host=host)
            if url:
                fp = str(guide.get("updated") or "").strip() or _stable_hash(guide)
                entries[url] = fp
        if entries:
            eq_url = normalize_host_url(f"https://{host}/equipment", host=host)
            if eq_url:
                entries[eq_url] = generated_at or _stable_hash(sorted(entries.keys()))

    # 2. Universal parameter pages (`pack-parameters.generated.json`)
    models = data.get("models")
    if isinstance(models, list):
        param_urls = 0
        for model in models:
            if not isinstance(model, Mapping):
                continue
            slug = str(model.get("slug") or "").strip().lower()
            if not SLUG_RE.match(slug):
                continue
            url = normalize_host_url(f"https://{host}/parameters/{slug}", host=host)
            if url:
                fp = str(model.get("updated") or "").strip() or _stable_hash(model)
                entries[url] = fp
                param_urls += 1
        if param_urls:
            dir_url = normalize_host_url(f"https://{host}/parameters", host=host)
            if dir_url:
                entries[dir_url] = generated_at or _stable_hash(sorted(entries.keys()))

    # 3. Canonical Rosetta Stone swap pages (`pack-swaps.generated.json`)
    pairs = data.get("indexedPairs")
    if isinstance(pairs, list):
        swap_urls = 0
        for pair in pairs:
            if not isinstance(pair, Mapping):
                continue
            pair_slug = str(pair.get("pairSlug") or pair.get("slug") or "").strip().lower()
            if not pair_slug:
                src = str(pair.get("sourceSlug") or "").strip().lower()
                dst = str(pair.get("targetSlug") or "").strip().lower()
                if SLUG_RE.match(src) and SLUG_RE.match(dst):
                    pair_slug = f"{src}-to-{dst}"
            if not SLUG_RE.match(pair_slug):
                continue
            url = normalize_host_url(f"https://{host}/swap/{pair_slug}", host=host)
            if url:
                fp = str(pair.get("updated") or "").strip() or _stable_hash(pair)
                entries[url] = fp
                swap_urls += 1
        if swap_urls:
            swap_dir = normalize_host_url(f"https://{host}/swap", host=host)
            if swap_dir:
                entries[swap_dir] = generated_at or _stable_hash(sorted(entries.keys()))

    return [SitemapEntry(url=u, fingerprint=entries[u]) for u in sorted(entries)]


def load_state_manifest(state_file: Path) -> dict[str, str]:
    """Load previously submitted ``{url: fingerprint}`` map (empty if missing)."""
    if not state_file.is_file():
        return {}
    payload = json.loads(state_file.read_text(encoding="utf-8"))
    if isinstance(payload, Mapping):
        urls = payload.get("urls")
        if isinstance(urls, Mapping):
            return {
                str(k): str(v) for k, v in urls.items() if isinstance(k, str) and isinstance(v, str)
            }
    return {}


def save_state_manifest(state_file: Path, urls_map: Mapping[str, str]) -> None:
    """Persist updated IndexNow submission manifest."""
    state_file.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "updated_at_utc": datetime.now(timezone.utc).isoformat(),
        "url_count": len(urls_map),
        "urls": {k: urls_map[k] for k in sorted(urls_map)},
    }
    state_file.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def diff_entries(
    current: Sequence[SitemapEntry],
    previous: Mapping[str, str],
) -> list[SitemapEntry]:
    """Return only entries whose URL is new or whose fingerprint changed."""
    changed: list[SitemapEntry] = []
    seen: set[str] = set()
    for entry in current:
        if entry.url in seen:
            continue
        seen.add(entry.url)
        if previous.get(entry.url) != entry.fingerprint:
            changed.append(entry)
    return changed


def build_indexnow_batches(
    urls: Sequence[str],
    *,
    host: str,
    key: str,
    batch_size: int = DEFAULT_BATCH_SIZE,
) -> list[dict[str, Any]]:
    """Build spec-compliant IndexNow JSON POST payloads."""
    clamped = max(1, min(MAX_INDEXNOW_BATCH_SIZE, batch_size))
    key_location = f"https://{host.lower()}/{key}.txt"
    clean_urls: list[str] = []
    seen: set[str] = set()
    for raw in urls:
        norm = normalize_host_url(raw, host=host)
        if norm and norm not in seen:
            seen.add(norm)
            clean_urls.append(norm)
    batches: list[dict[str, Any]] = []
    for idx in range(0, len(clean_urls), clamped):
        chunk = clean_urls[idx : idx + clamped]
        batches.append(
            {
                "host": host.lower(),
                "key": key,
                "keyLocation": key_location,
                "urlList": chunk,
            }
        )
    return batches


def _default_http_get(url: str) -> str:
    parsed = urlsplit(url)
    if parsed.scheme.lower() != "https":
        raise ValueError("Remote sitemap URL must use https://")
    req = Request(url, headers={"User-Agent": "FactoryLM-IndexNow/1.0"})
    with urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:  # noqa: S310 (https validated above)
        return resp.read().decode("utf-8")


def _default_http_post(endpoint: str, payload: dict[str, Any]) -> tuple[int, str]:
    parsed = urlsplit(endpoint)
    if parsed.scheme.lower() != "https":
        raise ValueError("IndexNow endpoint must use https://")
    body = json.dumps(payload).encode("utf-8")
    req = Request(
        endpoint,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "User-Agent": "FactoryLM-IndexNow/1.0",
        },
    )
    try:
        with urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:  # noqa: S310 (https validated above)
            return int(resp.status), resp.read().decode("utf-8", errors="replace")
    except HTTPError as err:
        return int(err.code), err.read().decode("utf-8", errors="replace")
    except URLError as err:
        return 0, str(err.reason)


def submit_indexnow_diff(
    entries: Sequence[SitemapEntry],
    *,
    key: str,
    host: str = DEFAULT_HOST,
    endpoint: str = DEFAULT_ENDPOINT,
    state_file: Path | None = None,
    batch_size: int = DEFAULT_BATCH_SIZE,
    dry_run: bool = True,
    http_post: HttpPostFn | None = None,
) -> dict[str, Any]:
    """Diff ``entries`` against ``state_file`` and optionally submit changed URLs."""
    previous = load_state_manifest(state_file) if state_file is not None else {}
    changed = diff_entries(entries, previous)
    changed_urls = [item.url for item in changed]
    batches = build_indexnow_batches(
        changed_urls,
        host=host,
        key=key,
        batch_size=batch_size,
    )

    if dry_run or not batches:
        return {
            "status": "dry_run" if dry_run else "noop",
            "host": host.lower(),
            "endpoint": endpoint,
            "total_discovered": len(entries),
            "previously_submitted": len(previous),
            "pending_submit_count": len(changed_urls),
            "batch_count": len(batches),
            "submitted_count": 0,
            "batches": batches,
        }

    poster = http_post or _default_http_post
    updated_state = dict(previous)
    entry_by_url = {item.url: item.fingerprint for item in changed}
    submitted_count = 0
    batch_results: list[dict[str, Any]] = []

    for index, payload in enumerate(batches):
        status_code, response_body = poster(endpoint, payload)
        ok = status_code in (200, 202)
        batch_results.append(
            {
                "batch_index": index,
                "url_count": len(payload["urlList"]),
                "status_code": status_code,
                "ok": ok,
            }
        )
        if not ok:
            logger.error(
                "IndexNow batch %d failed with HTTP %d: %s",
                index,
                status_code,
                response_body[:200],
            )
            if submitted_count > 0 and state_file is not None:
                save_state_manifest(state_file, updated_state)
            return {
                "status": "error",
                "host": host.lower(),
                "endpoint": endpoint,
                "total_discovered": len(entries),
                "pending_submit_count": len(changed_urls),
                "submitted_count": submitted_count,
                "batch_results": batch_results,
            }
        for url in payload["urlList"]:
            updated_state[url] = entry_by_url[url]
            submitted_count += 1

    if state_file is not None:
        save_state_manifest(state_file, updated_state)

    return {
        "status": "submitted",
        "host": host.lower(),
        "endpoint": endpoint,
        "total_discovered": len(entries),
        "previously_submitted": len(previous),
        "pending_submit_count": len(changed_urls),
        "batch_count": len(batches),
        "submitted_count": submitted_count,
        "batch_results": batch_results,
    }


def _merge_entries(groups: Sequence[Sequence[SitemapEntry]]) -> list[SitemapEntry]:
    merged: dict[str, str] = {}
    for group in groups:
        for item in group:
            merged[item.url] = item.fingerprint
    return [SitemapEntry(url=u, fingerprint=merged[u]) for u in sorted(merged)]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Submit only new or updated FactoryLM URLs to IndexNow."
    )
    parser.add_argument(
        "--sitemap",
        help="Path to local sitemap XML file OR https:// sitemap URL.",
    )
    parser.add_argument(
        "--pack-json",
        action="append",
        default=[],
        help="Path to pack-{guides,parameters,swaps}.generated.json (repeatable).",
    )
    parser.add_argument(
        "--host",
        default=DEFAULT_HOST,
        help=f"Allowed hostname (default: {DEFAULT_HOST}).",
    )
    parser.add_argument(
        "--key-file",
        default=str(DEFAULT_KEY_FILE),
        help="Path to the public IndexNow verification .txt file.",
    )
    parser.add_argument(
        "--state",
        default=str(DEFAULT_STATE_FILE),
        help="Path to the submitted-URLs manifest JSON.",
    )
    parser.add_argument(
        "--endpoint",
        default=DEFAULT_ENDPOINT,
        help=f"IndexNow endpoint (default: {DEFAULT_ENDPOINT}).",
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=DEFAULT_BATCH_SIZE,
        help=f"URLs per POST request (default: {DEFAULT_BATCH_SIZE}, max: {MAX_INDEXNOW_BATCH_SIZE}).",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run",
        action="store_true",
        default=True,
        help="Compute diff and print JSON payload without POSTing (default).",
    )
    mode.add_argument(
        "--apply",
        action="store_true",
        help="Actually POST changed URLs to IndexNow and update --state.",
    )

    args = parser.parse_args(list(argv) if argv is not None else None)
    if not args.sitemap and not args.pack_json:
        parser.error("Provide at least one of --sitemap or --pack-json.")

    key = load_indexnow_key(Path(args.key_file))
    groups: list[list[SitemapEntry]] = []

    if args.sitemap:
        if args.sitemap.startswith("https://"):
            xml_text = _default_http_get(args.sitemap)
        else:
            xml_text = Path(args.sitemap).read_text(encoding="utf-8")
        groups.append(parse_sitemap_xml(xml_text, host=args.host))

    for pack_path in args.pack_json:
        groups.append(extract_urls_from_pack_json(Path(pack_path), host=args.host))

    entries = _merge_entries(groups)
    result = submit_indexnow_diff(
        entries,
        key=key,
        host=args.host,
        endpoint=args.endpoint,
        state_file=Path(args.state),
        batch_size=args.batch_size,
        dry_run=not args.apply,
    )
    sys.stdout.write(json.dumps(result, indent=2) + "\n")
    return 0 if result["status"] != "error" else 1


if __name__ == "__main__":
    raise SystemExit(main())
