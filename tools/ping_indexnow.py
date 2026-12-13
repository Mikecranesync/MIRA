#!/usr/bin/env python3
"""Preview or submit FactoryLM sitemap changes to IndexNow."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

HOST = "factorylm.com"
ORIGIN = f"https://{HOST}"
SITEMAP_URL = f"{ORIGIN}/sitemap.xml"
ENDPOINT = "https://api.indexnow.org/indexnow"
# The app serves this public ownership proof at the origin root.
KEY = "5f78aeeffc5661a1811fb08975c2c8e4"
BATCH_LIMIT = 10_000
SITEMAP_BYTES_LIMIT = 50 * 1024 * 1024
SITEMAP_NAMESPACE = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
TIMEOUT = 15


def parse_sitemap(data: bytes) -> dict[str, str | None]:
    if len(data) > SITEMAP_BYTES_LIMIT:
        raise ValueError("sitemap exceeds the XML size limit")
    xml = data.decode("utf-8")
    if "<!DOCTYPE" in xml.upper():
        raise ValueError("sitemap document types are unsupported")
    root = ET.fromstring(xml)
    if root.tag != SITEMAP_NAMESPACE + "urlset":
        raise ValueError("expected the FactoryLM sitemap URL set")
    urls: dict[str, str | None] = {}
    for entry in root.findall(SITEMAP_NAMESPACE + "url"):
        url = (entry.findtext(SITEMAP_NAMESPACE + "loc") or "").strip()
        address = urllib.parse.urlsplit(url)
        if (
            address.scheme != "https"
            or address.netloc != HOST
            or address.fragment
            or not address.path.startswith("/")
            or any(character.isspace() for character in url)
        ):
            raise ValueError("sitemap contains a noncanonical or foreign URL")
        lastmod = (entry.findtext(SITEMAP_NAMESPACE + "lastmod") or "").strip() or None
        if url in urls and urls[url] != lastmod:
            raise ValueError("sitemap repeats a URL with conflicting lastmod values")
        urls[url] = lastmod
    if not urls:
        raise ValueError("sitemap contains no URLs")
    return urls


def load_state(path: Path) -> dict[str, str | None]:
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    if not isinstance(state, dict) or any(
        value is not None and not isinstance(value, str) for value in state.values()
    ):
        raise ValueError("invalid IndexNow submission manifest")
    return state


def changes(current: dict[str, str | None], submitted: dict[str, str | None]) -> list[str]:
    return sorted(
        url for url, lastmod in current.items() if url not in submitted or submitted[url] != lastmod
    )


def save_state(path: Path, submitted: dict[str, str | None]) -> None:
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, delete=False
    ) as temp:
        temp_path = Path(temp.name)
        try:
            json.dump(submitted, temp, indent=2, sort_keys=True)
            temp.write("\n")
            temp.flush()
            os.fsync(temp.fileno())
            os.replace(temp_path, path)
        finally:
            temp_path.unlink(missing_ok=True)


def submit_batch(urls: list[str]) -> None:
    payload = {"host": HOST, "key": KEY, "keyLocation": f"{ORIGIN}/{KEY}.txt", "urlList": urls}
    request = urllib.request.Request(
        ENDPOINT,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
        if response.status not in {200, 202}:
            raise ValueError(f"IndexNow rejected the submission with status {response.status}")


def submit_changes(path: Path, current: dict[str, str | None]) -> list[str]:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_name(path.name + ".lock").open("a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = load_state(path)
        pending = changes(current, previous)
        submitted = {url: lastmod for url, lastmod in previous.items() if url in current}
        for offset in range(0, len(pending), BATCH_LIMIT):
            batch = pending[offset : offset + BATCH_LIMIT]
            submit_batch(batch)
            submitted.update({url: current[url] for url in batch})
            # A failed later batch should retry only the URLs not yet accepted.
            save_state(path, submitted)
        if not pending and submitted != previous:
            save_state(path, submitted)
    return pending


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--state", required=True, type=Path, help="last submitted URLs and lastmod values"
    )
    parser.add_argument(
        "--sitemap-file", type=Path, help="use an offline copy of the published sitemap"
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run", action="store_true", help="show changes without publishing (default)"
    )
    mode.add_argument(
        "--submit", action="store_true", help="submit changes and update the local manifest"
    )
    args = parser.parse_args(argv)
    try:
        if args.sitemap_file:
            with args.sitemap_file.open("rb") as file:
                current = parse_sitemap(file.read(SITEMAP_BYTES_LIMIT + 1))
        else:
            with urllib.request.urlopen(SITEMAP_URL, timeout=TIMEOUT) as response:
                current = parse_sitemap(response.read(SITEMAP_BYTES_LIMIT + 1))
        urls = (
            submit_changes(args.state, current)
            if args.submit
            else changes(current, load_state(args.state))
        )
    except (OSError, ValueError, ET.ParseError) as exc:
        print(f"IndexNow: {exc}", file=sys.stderr)
        return 1
    print(
        json.dumps({"mode": "submitted" if args.submit else "dry-run", "urlList": urls}, indent=2)
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
