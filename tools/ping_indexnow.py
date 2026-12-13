#!/usr/bin/env python3
"""Diff-only IndexNow URL submitter for FactoryLM public equipment pages.

Reads canonical URLs from a sitemap XML (local file or ``https://`` URL on
the target host) and/or generated pack JSON catalogs
(``pack-equipment-guides.generated.json``, ``pack-parameters.generated.json``,
``pack-swaps.generated.json``), diffs them against a local state manifest so
ONLY newly added or updated (``<lastmod>`` / content-hash bumped) URLs are
submitted, and posts batches to ``https://api.indexnow.org/indexnow`` using
the repository's public IndexNow verification key.

Safety & hygiene guarantees:
  - Stdlib-only Python 3.12 (zero third-party deps).
  - Strictly enforces ``https://`` URLs on the target host (default
    ``factorylm.com``) and rejects foreign hosts, userinfo, ``..`` traversal,
    backslashes, fragments, or control characters.
  - Rejects XML ``<!DOCTYPE`` / ``<!ENTITY`` declarations and caps all HTTP
    response bodies (no SSRF redirects, no billion-laughs DoS).
  - ``--dry-run`` (default) never performs network POSTs and never mutates
    the state manifest.
  - Only advances the state manifest (atomically via ``os.replace``) after
    HTTP ``200``/``202``; partial progress is preserved if a later batch fails.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import logging
import os
import re
import sys
import tempfile
import xml.etree.ElementTree as ET
import xml.parsers.expat as expat
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

logger = logging.getLogger(__name__)

DEFAULT_HOST = "factorylm.com"
DEFAULT_ENDPOINT = "https://api.indexnow.org/indexnow"
DEFAULT_KEY_FILE = Path(
    "mira-web/src/factorylm-ui/marketing-next/site/5f78aeeffc5661a1811fb08975c2c8e4.txt"
)
DEFAULT_STATE_FILE = Path(".planning/indexnow-submitted.json")
DEFAULT_BATCH_SIZE = 500
MAX_INDEXNOW_BATCH_SIZE = 10_000
MAX_SITEMAP_BYTES = 10 * 1024 * 1024  # 10 MiB
MAX_POST_RESPONSE_BYTES = 64 * 1024  # 64 KiB
KEY_RE = re.compile(r"^[A-Za-z0-9-]{8,128}$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,127}$")
HOST_RE = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_CONTROL_OR_SPACE_RE = re.compile(r"[\x00-\x1f\x7f\s]")
HTTP_TIMEOUT_SECONDS = 15


@dataclass(frozen=True)
class SitemapEntry:
    url: str
    fingerprint: str  # `<lastmod>` string or content hash


HttpPostFn = Callable[[str, dict[str, Any]], tuple[int, str]]
HttpGetFn = Callable[[str], str]


class _NoRedirectHandler(HTTPRedirectHandler):
    """Refuse HTTP 3xx redirects to prevent SSRF or HTTPS->HTTP downgrades."""

    def redirect_request(  # type: ignore[override]
        self,
        req: Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        raise HTTPError(req.full_url, code, f"Redirect blocked ({code})", headers, fp)


def validate_host(host: str) -> str:
    """Validate and lowercase a bare hostname (no scheme, port, or path)."""
    cleaned = host.strip().lower()
    if not HOST_RE.match(cleaned):
        raise ValueError(f"Invalid hostname: {host!r}")
    return cleaned


def load_indexnow_key(key_file: Path) -> str:
    """Read and validate the public IndexNow verification ``.txt`` key file."""
    if key_file.suffix.lower() != ".txt":
        raise ValueError(f"IndexNow key file must end with .txt: {key_file.name!r}")
    raw = key_file.read_text(encoding="utf-8").strip()
    if not KEY_RE.match(raw):
        raise ValueError(f"Invalid IndexNow key format in {key_file.name}")
    if key_file.stem != raw:
        raise ValueError(f"IndexNow key file stem {key_file.stem!r} must match key contents")
    return raw


def normalize_host_url(raw_url: str, *, host: str = DEFAULT_HOST) -> str | None:
    """Validate that ``raw_url`` is a clean ``https://`` URL belonging to ``host``."""
    if not isinstance(raw_url, str):
        return None
    trimmed = raw_url.strip()
    if not trimmed or _CONTROL_OR_SPACE_RE.search(trimmed):
        return None
    if "#" in trimmed or "\\" in trimmed:
        return None
    try:
        parsed = urlsplit(trimmed)
        port = parsed.port
    except ValueError:
        return None
    if parsed.scheme.lower() != "https":
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    expected_host = host.strip().lower()
    if (parsed.hostname or "").lower() != expected_host:
        return None
    if port is not None and port != 443:
        return None

    path = parsed.path or "/"
    segments = path.split("/")
    if any(seg == ".." for seg in segments) or "//" in path:
        return None

    rebuilt = f"https://{expected_host}{path}"
    if parsed.query:
        rebuilt = f"{rebuilt}?{parsed.query}"
    return rebuilt


def _parse_xml_safely(xml_text: str) -> ET.Element:
    """Parse XML after rejecting DTD/ENTITY declarations and oversized payloads."""
    raw_bytes = xml_text.encode("utf-8")
    if len(raw_bytes) > MAX_SITEMAP_BYTES:
        raise ValueError(f"Sitemap XML exceeds {MAX_SITEMAP_BYTES} byte limit")

    def _forbid(*_args: Any, **_kwargs: Any) -> None:
        raise ValueError("XML DOCTYPE/ENTITY declarations are forbidden")

    guard = expat.ParserCreate()
    guard.StartDoctypeDeclHandler = _forbid
    guard.EntityDeclHandler = _forbid
    guard.UnparsedEntityDeclHandler = _forbid
    guard.ExternalEntityRefHandler = lambda *_a: (_forbid() or 0)
    guard.Parse(raw_bytes, True)

    return ET.fromstring(xml_text)  # noqa: S314 (DOCTYPE/ENTITY rejected by Expat guard above)


def parse_sitemap_xml(
    xml_text: str,
    *,
    host: str = DEFAULT_HOST,
) -> list[SitemapEntry]:
    """Extract validated host URLs and ``<lastmod>`` markers from a sitemap XML."""
    root = _parse_xml_safely(xml_text)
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


def _extract_item_url_and_fp(
    item: Mapping[str, Any],
    *,
    host: str,
    default_prefix: str = "",
    default_suffix: str = "",
) -> tuple[str | None, str]:
    raw_path = str(item.get("path") or "").strip()
    if raw_path.startswith("/"):
        url = normalize_host_url(f"https://{host}{raw_path}", host=host)
    else:
        slug = str(item.get("slug") or "").strip().lower()
        if not SLUG_RE.match(slug):
            return None, ""
        if default_suffix and not slug.endswith(default_suffix):
            rel = f"{default_prefix}/{slug}{default_suffix}"
        else:
            rel = f"{default_prefix}/{slug}"
        url = normalize_host_url(f"https://{host}{rel}", host=host)
    fp = str(item.get("updated") or "").strip() or _stable_hash(item)
    return url, fp


def extract_urls_from_pack_json(
    path: Path,
    *,
    host: str = DEFAULT_HOST,
) -> list[SitemapEntry]:
    """Project canonical URLs from generated pack catalogs (lists or dicts).

    Supported schemas:
      1. Top-level JSON list from ``pack-equipment-guides.generated.json`` (PR #6523)
         or ``pack-parameters.generated.json`` (PR #6530), where each item carries
         ``path`` (e.g. ``/abb-acs150-fault-codes`` or ``/parameters/abb-acs150``).
      2. Dict with ``indexedPairs`` from ``pack-swaps.generated.json`` (PR #6533).
         Dispatches exclusively on swap schema so ``models`` never cross-contaminate
         ``/parameters/*``.
      3. Dict with ``guides`` or ``models`` (legacy/wrapped catalog shape).
    """
    data = json.loads(path.read_text(encoding="utf-8"))
    entries: dict[str, str] = {}

    if isinstance(data, list):
        has_fault_guides = False
        has_param_guides = False
        for item in data:
            if not isinstance(item, Mapping):
                continue
            item_path = str(item.get("path") or "").strip()
            if item_path.startswith("/parameters/") or "parameters" in item:
                url, fp = _extract_item_url_and_fp(item, host=host, default_prefix="/parameters")
                if url:
                    entries[url] = fp
                    has_param_guides = True
            elif item_path.endswith("-fault-codes") or "faults" in item or "entries" in item:
                url, fp = _extract_item_url_and_fp(item, host=host, default_suffix="-fault-codes")
                if url:
                    entries[url] = fp
                    has_fault_guides = True
            elif item_path.startswith("/"):
                url, fp = _extract_item_url_and_fp(item, host=host)
                if url:
                    entries[url] = fp

        if not entries:
            raise ValueError(f"No recognized catalog entries found in list JSON: {path.name}")

        dir_fp = _stable_hash(sorted(entries.items()))
        if has_fault_guides:
            eq_url = normalize_host_url(f"https://{host}/equipment", host=host)
            if eq_url:
                entries[eq_url] = dir_fp
        if has_param_guides:
            param_url = normalize_host_url(f"https://{host}/parameters", host=host)
            if param_url:
                entries[param_url] = dir_fp
        return [SitemapEntry(url=u, fingerprint=entries[u]) for u in sorted(entries)]

    if not isinstance(data, Mapping):
        raise ValueError(f"Unsupported pack JSON root type in {path.name}: {type(data).__name__}")

    generated_at = str(
        data.get("updated") or data.get("generatedAt") or data.get("generated_at") or ""
    ).strip()

    # Exclusive schema dispatch so pack-swaps.generated.json's `models` never emits `/parameters/*`
    if isinstance(data.get("indexedPairs"), list):
        for pair in data["indexedPairs"]:
            if not isinstance(pair, Mapping):
                continue
            raw_path = str(pair.get("path") or "").strip()
            if raw_path.startswith("/swap/"):
                url = normalize_host_url(f"https://{host}{raw_path}", host=host)
            else:
                pair_slug = str(pair.get("pairSlug") or pair.get("slug") or "").strip().lower()
                if not pair_slug:
                    src = str(pair.get("sourceSlug") or "").strip().lower()
                    dst = str(pair.get("targetSlug") or "").strip().lower()
                    if SLUG_RE.match(src) and SLUG_RE.match(dst):
                        pair_slug = f"{src}-to-{dst}"
                url = (
                    normalize_host_url(f"https://{host}/swap/{pair_slug}", host=host)
                    if SLUG_RE.match(pair_slug)
                    else None
                )
            if url:
                fp = str(pair.get("updated") or "").strip() or generated_at or _stable_hash(pair)
                entries[url] = fp
        if entries:
            swap_dir = normalize_host_url(f"https://{host}/swap", host=host)
            if swap_dir:
                entries[swap_dir] = generated_at or _stable_hash(sorted(entries.items()))
    elif isinstance(data.get("guides"), list):
        for guide in data["guides"]:
            if not isinstance(guide, Mapping):
                continue
            url, fp = _extract_item_url_and_fp(guide, host=host, default_suffix="-fault-codes")
            if url:
                entries[url] = fp
        if entries:
            eq_url = normalize_host_url(f"https://{host}/equipment", host=host)
            if eq_url:
                entries[eq_url] = generated_at or _stable_hash(sorted(entries.items()))
    elif isinstance(data.get("models"), list):
        for model in data["models"]:
            if not isinstance(model, Mapping):
                continue
            url, fp = _extract_item_url_and_fp(model, host=host, default_prefix="/parameters")
            if url:
                entries[url] = fp
        if entries:
            dir_url = normalize_host_url(f"https://{host}/parameters", host=host)
            if dir_url:
                entries[dir_url] = generated_at or _stable_hash(sorted(entries.items()))
    else:
        raise ValueError(f"Unrecognized pack JSON schema in {path.name}")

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
    """Atomically persist updated IndexNow submission manifest."""
    state_file.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "updated_at_utc": datetime.now(timezone.utc).isoformat(),
        "url_count": len(urls_map),
        "urls": {k: urls_map[k] for k in sorted(urls_map)},
    }
    serialized = json.dumps(payload, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{state_file.name}.",
        suffix=".tmp",
        dir=str(state_file.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(serialized)
        os.replace(tmp_name, state_file)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            logger.debug("Cleanup of temp state file %s failed", tmp_name)
        raise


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
    clean_host = validate_host(host)
    key_location = f"https://{clean_host}/{key}.txt"
    clean_urls: list[str] = []
    seen: set[str] = set()
    for raw in urls:
        norm = normalize_host_url(raw, host=clean_host)
        if norm and norm not in seen:
            seen.add(norm)
            clean_urls.append(norm)
    batches: list[dict[str, Any]] = []
    for idx in range(0, len(clean_urls), clamped):
        chunk = clean_urls[idx : idx + clamped]
        batches.append(
            {
                "host": clean_host,
                "key": key,
                "keyLocation": key_location,
                "urlList": chunk,
            }
        )
    return batches


def _read_bounded(resp: Any, max_bytes: int) -> bytes:
    data = resp.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError(f"HTTP response body exceeded {max_bytes} byte limit")
    return data


def _default_http_get(url: str, *, host: str = DEFAULT_HOST) -> str:
    clean_url = normalize_host_url(url, host=host)
    if clean_url is None:
        raise ValueError(f"Remote sitemap URL must be an https://{host} URL")
    opener = build_opener(_NoRedirectHandler())
    req = Request(clean_url, headers={"User-Agent": "FactoryLM-IndexNow/1.0"})
    with opener.open(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:  # noqa: S310
        return _read_bounded(resp, MAX_SITEMAP_BYTES).decode("utf-8")


def _default_http_post(endpoint: str, payload: dict[str, Any]) -> tuple[int, str]:
    parsed = urlsplit(endpoint)
    if (
        parsed.scheme.lower() != "https"
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
    ):
        raise ValueError("IndexNow endpoint must be a clean https:// URL")
    opener = build_opener(_NoRedirectHandler())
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
        with opener.open(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:  # noqa: S310
            return int(resp.status), _read_bounded(resp, MAX_POST_RESPONSE_BYTES).decode(
                "utf-8", errors="replace"
            )
    except HTTPError as err:
        try:
            err_body = _read_bounded(err, MAX_POST_RESPONSE_BYTES).decode("utf-8", errors="replace")
        except Exception:
            err_body = str(err.reason)
        return int(err.code), err_body
    except (URLError, TimeoutError, http.client.HTTPException, OSError, ValueError) as err:
        return 0, str(err)


def _normalize_entries(
    entries: Sequence[SitemapEntry],
    *,
    host: str,
) -> list[SitemapEntry]:
    by_url: dict[str, str] = {}
    for item in entries:
        norm = normalize_host_url(item.url, host=host)
        if norm is not None:
            by_url[norm] = item.fingerprint
    return [SitemapEntry(url=u, fingerprint=by_url[u]) for u in sorted(by_url)]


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
    """Normalize, diff ``entries`` against ``state_file``, and optionally POST batches."""
    clean_host = validate_host(host)
    normalized_entries = _normalize_entries(entries, host=clean_host)
    previous = load_state_manifest(state_file) if state_file is not None else {}
    changed = diff_entries(normalized_entries, previous)
    changed_urls = [item.url for item in changed]
    batches = build_indexnow_batches(
        changed_urls,
        host=clean_host,
        key=key,
        batch_size=batch_size,
    )

    if dry_run or not batches:
        return {
            "status": "dry_run" if dry_run else "noop",
            "host": clean_host,
            "endpoint": endpoint,
            "total_discovered": len(normalized_entries),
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

    try:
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
                return {
                    "status": "error",
                    "host": clean_host,
                    "endpoint": endpoint,
                    "total_discovered": len(normalized_entries),
                    "pending_submit_count": len(changed_urls),
                    "submitted_count": submitted_count,
                    "batch_results": batch_results,
                }
            for url in payload["urlList"]:
                updated_state[url] = entry_by_url[url]
                submitted_count += 1
    finally:
        if submitted_count > 0 and state_file is not None:
            save_state_manifest(state_file, updated_state)

    return {
        "status": "submitted",
        "host": clean_host,
        "endpoint": endpoint,
        "total_discovered": len(normalized_entries),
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
        help="Path to local sitemap XML file OR https://<host>/... sitemap URL.",
    )
    parser.add_argument(
        "--pack-json",
        action="append",
        default=[],
        help="Path to pack-{equipment-guides,parameters,swaps}.generated.json (repeatable).",
    )
    parser.add_argument(
        "--host",
        default=DEFAULT_HOST,
        help=f"Allowed bare hostname (default: {DEFAULT_HOST}).",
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
        dest="apply",
        action="store_false",
        default=False,
        help="Compute diff and print JSON payload without POSTing (default).",
    )
    mode.add_argument(
        "--apply",
        dest="apply",
        action="store_true",
        help="Actually POST changed URLs to IndexNow and update --state.",
    )

    args = parser.parse_args(list(argv) if argv is not None else None)
    if not args.sitemap and not args.pack_json:
        parser.error("Provide at least one of --sitemap or --pack-json.")

    clean_host = validate_host(args.host)
    key = load_indexnow_key(Path(args.key_file))
    groups: list[list[SitemapEntry]] = []

    if args.sitemap:
        sitemap_lower = args.sitemap.strip().lower()
        if sitemap_lower.startswith("http://"):
            raise ValueError("Remote sitemap URL must use https:// (http:// rejected)")
        if sitemap_lower.startswith("https://"):
            xml_text = _default_http_get(args.sitemap.strip(), host=clean_host)
        else:
            xml_text = Path(args.sitemap).read_text(encoding="utf-8")
        groups.append(parse_sitemap_xml(xml_text, host=clean_host))

    for pack_path in args.pack_json:
        groups.append(extract_urls_from_pack_json(Path(pack_path), host=clean_host))

    entries = _merge_entries(groups)
    result = submit_indexnow_diff(
        entries,
        key=key,
        host=clean_host,
        endpoint=args.endpoint,
        state_file=Path(args.state),
        batch_size=args.batch_size,
        dry_run=not args.apply,
    )
    sys.stdout.write(json.dumps(result, indent=2) + "\n")
    return 0 if result["status"] != "error" else 1


if __name__ == "__main__":
    raise SystemExit(main())
