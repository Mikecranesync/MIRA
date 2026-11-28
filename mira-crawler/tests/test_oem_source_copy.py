"""#6119: a curated OEM manual keeps its PDF copy, bound to the indexed edition.

The stored copy (Hub migration 119) decides "changed or not"; the vendor is asked
with a conditional GET; a new manual is stored with its copy in one step, and a manual
already held is never swapped (A2): a revision is kept as it is and reported. No network, no
DB, no Ollama: the store, the copy table and the pipeline are stubbed.
"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
import yaml
from config import CrawlerConfig
from crawler import base_crawler
from crawler.curriculum import CurriculumCrawler
from crawler.manufacturer import ManufacturerCrawler

SHARED = "78917b56-f85f-43bb-9a08-1bb98a6cd6c3"
GARAGE = "e88bd0e8-8a84-4e30-9803-c0dc6efb07fe"
URL = "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf"
OLD = b"%PDF-1.7 edition one %%EOF"
NEW = b"%PDF-1.7 edition two %%EOF"


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _config(tmp_path: Path) -> CrawlerConfig:
    sources_file = tmp_path / "sources.yaml"
    sources_file.write_text(yaml.dump({"tiers": {}}))
    config = CrawlerConfig()
    config.cache_dir = tmp_path / "cache"
    config.dedup_db_path = tmp_path / "dedup.db"
    config.sources_file = sources_file
    config.rate_limit_sec = 0.0
    config.mira_tenant_id = GARAGE
    config.oem_tenant_id = SHARED
    config.oem_source_copy = True
    return config


ENTRY = {
    "url": URL,
    "format": "pdf",
    "source_type": "equipment_manual",
    "manufacturer": "AutomationDirect",
}


class _Resp:
    def __init__(
        self, status: int, content: bytes = b"", headers: dict | None = None, url: str = ""
    ) -> None:
        self.status_code = status
        self.content = content
        self.headers = headers or {}
        self.url = url  # the address the bytes came from after redirects; "" = not redirected

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class _Client:
    def __init__(self, resp: _Resp) -> None:
        self.resp = resp
        self.calls: list[dict] = []

    def get(self, url, headers=None):
        self.calls.append({"url": url, "headers": dict(headers or {})})
        return self.resp


@pytest.fixture
def world(monkeypatch):
    """Stub copy table, store and pipeline; record every call."""
    w: dict = {
        "stored": None,
        "touched": [],
        "backfilled": [],
        "new_editions": [],
        "store_chunks": 0,
        "embedded": 0,
        "editions": {},
    }

    sd = base_crawler.source_documents
    monkeypatch.setattr(sd, "stored_copy", lambda url: w["stored"])
    monkeypatch.setattr(
        sd, "touch_checked", lambda url, etag, lm: w["touched"].append((url, etag, lm))
    )
    monkeypatch.setattr(
        sd,
        "backfill_copy",
        lambda url, data, etag, lm, tenant_id: (
            w["backfilled"].append((url, _sha(data), etag, lm)) or tenant_id == SHARED
        ),
    )
    # The fingerprints this URL's shared chunks record ("" = a chunk from before fingerprints).
    monkeypatch.setattr(
        base_crawler,
        "indexed_editions",
        lambda url, tenant_id: set(w["editions"].get(url, set())) if tenant_id == SHARED else set(),
    )

    monkeypatch.setattr(
        base_crawler, "extract_from_pdf", lambda data, min_chars=0, **kw: [{"text": "block"}]
    )
    monkeypatch.setattr(
        base_crawler,
        "chunk_blocks",
        lambda blocks, **kw: [{"text": "chunk", "source_url": kw["source_url"], "chunk_index": 0}],
    )

    def _embed(chunks, **kw):
        w["embedded"] += 1
        return [(chunks[0], [0.1])]

    monkeypatch.setattr(base_crawler, "embed_batch", _embed)

    def _store_chunks(valid, **kw):
        w["store_chunks"] += 1
        return len(valid)

    monkeypatch.setattr(base_crawler, "store_chunks", _store_chunks)

    def _store_new(
        valid,
        tenant_id,
        source_url,
        write_copy,
        manufacturer="",
        model_number="",
        verified=False,
        *,
        is_private,
    ):
        w["new_editions"].append(
            {
                "chunks": [c for c, _ in valid],
                "tenant": tenant_id,
                "url": source_url,
                "verified": verified,
                "is_private": is_private,
                "write_copy": write_copy,
            }
        )
        return len(valid)

    monkeypatch.setattr(base_crawler, "store_new_source_edition", _store_new)
    return w


def _crawler(tmp_path, cls=ManufacturerCrawler, resp: _Resp | None = None):
    c = cls(_config(tmp_path))
    c.robots.is_allowed = lambda url: True
    if resp is not None:
        c._client = _Client(resp)
    return c


# ── Asking the vendor first ────────────────────────────────────────────────


def test_unchanged_304_downloads_nothing_and_indexes_nothing(tmp_path, world) -> None:
    world["stored"] = {
        "content_sha256": _sha(OLD),
        "etag": '"e1"',
        "last_modified": "Tue, 01 Oct 2026 00:00:00 GMT",
    }
    c = _crawler(tmp_path, resp=_Resp(304))
    c.discover_urls = lambda: [ENTRY]

    stats = c.crawl()

    assert stats["skipped"] == 1 and stats["fetched"] == 0
    assert c._client.calls[0]["headers"] == {
        "If-None-Match": '"e1"',
        "If-Modified-Since": "Tue, 01 Oct 2026 00:00:00 GMT",
    }
    assert world["touched"] == [(URL, None, None)]
    assert world["embedded"] == 0 and world["new_editions"] == []


def test_a_manual_with_no_stored_copy_sends_no_conditional_headers(tmp_path, world) -> None:
    c = _crawler(tmp_path, resp=_Resp(200, NEW, {"etag": '"e2"'}))
    assert c.fetch_source_copy(URL) == NEW
    assert c._client.calls[0]["headers"] == {}
    assert c._validators[URL] == ('"e2"', None)


@pytest.mark.parametrize(
    "target",
    [
        "https://unlisted-vendor.example.net/manuals/gs10m.pdf",  # unclassified
        "https://www.reddit.com/r/plc/gs10m.pdf",  # policy-private
        "https://www.manualslib.com/manual/gs10m.pdf",  # blocked
    ],
)
def test_r4_f22_a_redirect_to_an_origin_the_policy_does_not_share_is_not_ingested(
    tmp_path, world, target
) -> None:
    c = _crawler(tmp_path, resp=_Resp(200, NEW, {"etag": '"e2"'}, url=target))
    assert c.fetch_source_copy(URL) is None
    assert URL not in c._validators


def test_r4_f22_a_redirect_within_curated_origins_is_still_fetched(tmp_path, world) -> None:
    other = "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m-rev2.pdf"
    c = _crawler(tmp_path, resp=_Resp(200, NEW, {"etag": '"e2"'}, url=other))
    assert c.fetch_source_copy(URL) == NEW
    assert c._validators[URL] == ('"e2"', None)


def test_url_dedup_no_longer_hides_a_curated_manual_from_its_vendor(tmp_path, world) -> None:
    """Before #6119 an already-indexed URL was never fetched again, so a revision was never seen."""
    c = _crawler(tmp_path, resp=_Resp(200, NEW))
    c.dedup.mark_indexed(OLD, source_url=URL)
    assert c.fetch(URL) is None  # control: the generic path still skips it
    assert c.fetch_source_copy(URL) == NEW


def test_a_failed_copy_lookup_is_a_crawl_error_not_a_quiet_skip(
    tmp_path, world, monkeypatch
) -> None:
    """R3 F9: with the copy path on, a missing table must show up as an error."""

    def boom(url):
        raise RuntimeError('relation "oem_source_documents" does not exist')

    monkeypatch.setattr(base_crawler.source_documents, "stored_copy", boom)
    c = _crawler(tmp_path, resp=_Resp(200, NEW))
    c.discover_urls = lambda: [ENTRY]
    stats = c.crawl()
    assert stats["errors"] == 1 and stats["skipped"] == 0
    assert c._client.calls == [] and world["store_chunks"] == 0 and world["new_editions"] == []


def test_copy_path_off_is_the_pre_6119_path_even_without_the_table(
    tmp_path, world, monkeypatch
) -> None:
    """R3 F9: merged before migration 119, the nightly OEM crawl still ingests new manuals."""

    def boom(url):
        raise AssertionError("the copy table must not be touched while the copy path is off")

    monkeypatch.setattr(base_crawler.source_documents, "stored_copy", boom)
    monkeypatch.delenv("MIRA_OEM_SOURCE_COPY", raising=False)
    c = ManufacturerCrawler(_config(tmp_path))
    c.config.oem_source_copy = CrawlerConfig().oem_source_copy  # the deployed default
    assert c.config.oem_source_copy is False
    c.robots.is_allowed = lambda url: True
    c._client = _Client(_Resp(200, NEW))
    c.discover_urls = lambda: [ENTRY]
    stats = c.crawl()
    assert stats["errors"] == 0 and stats["fetched"] == 1
    assert world["store_chunks"] == 1 and world["new_editions"] == []
    assert c._client.calls[0]["headers"] == {}  # the plain fetch, no conditional GET


def test_copy_path_flag_reads_the_environment(monkeypatch) -> None:
    monkeypatch.setenv("MIRA_OEM_SOURCE_COPY", "true")
    assert CrawlerConfig().oem_source_copy is True
    monkeypatch.setenv("MIRA_OEM_SOURCE_COPY", "0")
    assert CrawlerConfig().oem_source_copy is False


# ── The stored fingerprint decides ─────────────────────────────────────────


def test_same_bytes_as_the_stored_edition_index_nothing(tmp_path, world) -> None:
    world["stored"] = {"content_sha256": _sha(OLD), "etag": None, "last_modified": None}
    c = _crawler(tmp_path)
    c._validators[URL] = ('"e1"', None)
    assert c.process(URL, OLD, ENTRY) == 0
    assert world["embedded"] == 0 and world["new_editions"] == []
    assert world["touched"] == [(URL, '"e1"', None)]


def test_lost_dedup_file_does_not_cause_a_reread_when_the_copy_matches(tmp_path, world) -> None:
    """The local SQLite dedup is only a shortcut: an empty one + a matching stored copy = no work."""
    world["stored"] = {"content_sha256": _sha(OLD), "etag": None, "last_modified": None}
    c = _crawler(tmp_path)
    assert not c.dedup.is_already_indexed(OLD)  # precondition: the dedup file knows nothing
    assert c.process(URL, OLD, ENTRY) == 0
    assert world["embedded"] == 0


def test_a_new_manual_is_stored_with_its_copy_in_one_step(tmp_path, world) -> None:
    c = _crawler(tmp_path)
    c._validators[URL] = ('"e2"', "Wed, 02 Oct 2026 00:00:00 GMT")

    assert c.process(URL, NEW, ENTRY) == 1

    assert world["store_chunks"] == 0, "the copy path never goes through store_chunks"
    [r] = world["new_editions"]
    assert (r["tenant"], r["url"], r["verified"], r["is_private"]) == (SHARED, URL, True, False)
    written: dict = {}

    class _Conn:
        def execute(self, _stmt, params):
            written.update(params)

    r["write_copy"](_Conn())
    assert written["sha"] == _sha(NEW) and written["content"] == NEW
    assert (written["etag"], written["lm"]) == ('"e2"', "Wed, 02 Oct 2026 00:00:00 GMT")
    assert c.dedup.is_already_indexed(NEW)
    assert c.revisions_pending == []


# ── A2: a held manual is never swapped (#6119) ─────────────────────────────


def test_a2_a_vendor_revision_keeps_the_indexed_edition_and_is_reported(tmp_path, world) -> None:
    world["stored"] = {"content_sha256": _sha(OLD), "etag": '"e1"', "last_modified": None}
    world["editions"][URL] = {_sha(OLD)}
    c = _crawler(tmp_path)
    c._validators[URL] = ('"e2"', "Wed, 02 Oct 2026 00:00:00 GMT")

    assert c.process(URL, NEW, ENTRY) == 0

    assert world["new_editions"] == [] and world["store_chunks"] == 0 and world["backfilled"] == []
    assert world["embedded"] == 0, "a revision is never re-read"
    assert world["touched"] == [], "validators are not advanced, so the revision is seen again"
    assert c.revisions_pending == [URL]
    assert not c.dedup.is_already_indexed(NEW)


def test_a2_a_manual_another_crawl_indexed_first_is_kept_and_reported(
    tmp_path, world, monkeypatch
) -> None:
    def _lost_race(*a, **kw):
        raise base_crawler.EditionAlreadyIndexed(URL)

    monkeypatch.setattr(base_crawler, "store_new_source_edition", _lost_race)
    c = _crawler(tmp_path)
    assert c.process(URL, NEW, ENTRY) == 0
    assert c.revisions_pending == [URL]
    assert not c.dedup.is_already_indexed(NEW)


def test_a2_the_crawl_reports_how_many_revisions_are_pending(tmp_path, world, monkeypatch) -> None:
    world["stored"] = {"content_sha256": _sha(OLD), "etag": None, "last_modified": None}
    world["editions"][URL] = {_sha(OLD)}
    c = _crawler(tmp_path)
    monkeypatch.setattr(c, "discover_urls", lambda: [{**ENTRY, "url": URL}])
    monkeypatch.setattr(c, "fetch_source_copy", lambda url: NEW)
    stats = c.crawl()
    assert stats["revisions_pending"] == 1 and stats["errors"] == 0 and stats["stored_chunks"] == 0


def test_a_partly_embedded_new_manual_stores_nothing(tmp_path, world, monkeypatch) -> None:
    monkeypatch.setattr(
        base_crawler,
        "chunk_blocks",
        lambda blocks, **kw: [
            {"text": t, "source_url": kw["source_url"], "chunk_index": i}
            for i, t in enumerate(["a", "b"])
        ],
    )
    monkeypatch.setattr(
        base_crawler, "embed_batch", lambda chunks, **kw: [(chunks[0], [0.1]), (chunks[1], None)]
    )
    c = _crawler(tmp_path)
    assert c.process(URL, NEW, ENTRY) == 0
    assert world["new_editions"] == [] and world["store_chunks"] == 0
    assert not c.dedup.is_already_indexed(NEW)  # retried on the next crawl


def test_untrusted_crawlers_still_store_partly_embedded_documents(
    tmp_path, world, monkeypatch
) -> None:
    """Control: the all-or-nothing rule is only for the copy path."""
    monkeypatch.setattr(
        base_crawler,
        "chunk_blocks",
        lambda blocks, **kw: [
            {"text": t, "source_url": kw["source_url"], "chunk_index": i}
            for i, t in enumerate(["a", "b"])
        ],
    )
    monkeypatch.setattr(
        base_crawler, "embed_batch", lambda chunks, **kw: [(chunks[0], [0.1]), (chunks[1], None)]
    )
    c = _crawler(tmp_path, cls=CurriculumCrawler)
    assert c.process(URL, NEW, ENTRY) == 1
    assert world["store_chunks"] == 1


def test_a_new_manual_is_indexed_with_its_copy(tmp_path, world) -> None:
    c = _crawler(tmp_path)
    assert c.process(URL, NEW, ENTRY) == 1
    assert [r["url"] for r in world["new_editions"]] == [URL]


# ── Manuals indexed before copies were kept ────────────────────────────────


def test_backfill_stores_the_copy_when_every_chunk_records_these_bytes(tmp_path, world) -> None:
    world["editions"][URL] = {_sha(OLD)}
    c = _crawler(tmp_path)
    assert not c.dedup.is_already_indexed(OLD)  # precondition: the local record plays no part
    assert c.process(URL, OLD, ENTRY) == 0
    assert world["backfilled"] == [(URL, _sha(OLD), None, None)]
    assert world["embedded"] == 0 and world["new_editions"] == []


def test_r3_f11_a_local_record_never_attaches_a_copy_to_unfingerprinted_chunks(
    tmp_path, world
) -> None:
    """Edition A's chunks (no fingerprint) are live; the old crawler recorded B as indexed with
    zero writes. Crawling B must not store B's PDF beside A's text."""
    world["editions"][URL] = {""}
    c = _crawler(tmp_path)
    c.dedup.mark_indexed(NEW, source_url=URL, chunk_count=0)
    assert c.process(URL, NEW, ENTRY) == 0
    assert world["backfilled"] == [] and world["new_editions"] == []
    assert c.revisions_pending == [URL]  # legacy rows keep the vendor link


def test_r3_f11_partly_fingerprinted_chunks_prove_nothing(tmp_path, world) -> None:
    world["editions"][URL] = {_sha(OLD), ""}
    c = _crawler(tmp_path)
    assert c.process(URL, OLD, ENTRY) == 0  # A2: no copy, no re-read, no swap
    assert world["backfilled"] == [] and world["new_editions"] == [] and world["embedded"] == 0
    assert c.revisions_pending == [URL]


def test_chunks_from_another_edition_without_a_copy_are_kept_not_backfilled(
    tmp_path, world
) -> None:
    world["editions"][URL] = {_sha(OLD)}
    c = _crawler(tmp_path)
    assert c.process(URL, NEW, ENTRY) == 0
    assert world["backfilled"] == [] and world["new_editions"] == [] and world["embedded"] == 0
    assert c.revisions_pending == [URL]


def test_backfill_refuses_bytes_indexed_for_another_address(tmp_path, world) -> None:
    """Same bytes indexed for a different URL prove nothing about this URL's chunks."""
    c = _crawler(tmp_path)
    c.dedup.mark_indexed(OLD, source_url="https://cdn.automationdirect.com/other.pdf")
    assert c.process(URL, OLD, ENTRY) == 0  # content dedup: the old skip is kept
    assert world["backfilled"] == [] and world["new_editions"] == []


def test_a_manual_with_no_chunks_is_indexed_with_its_copy(tmp_path, world) -> None:
    c = _crawler(tmp_path)
    assert c.process(URL, OLD, ENTRY) == 1
    assert world["backfilled"] == [] and len(world["new_editions"]) == 1


# ── Every new chunk records the file it was read from ──────────────────────


def test_new_chunks_carry_their_files_fingerprint_and_real_page_marker(
    tmp_path, world, monkeypatch
) -> None:
    monkeypatch.setattr(
        base_crawler,
        "chunk_blocks",
        lambda blocks, **kw: [
            {"text": "p47", "source_url": kw["source_url"], "chunk_index": 47, "page_num": 47},
            {"text": "nopage", "source_url": kw["source_url"], "chunk_index": 48, "page_num": None},
        ],
    )
    monkeypatch.setattr(
        base_crawler, "embed_batch", lambda chunks, **kw: [(c, [0.1]) for c in chunks]
    )
    c = _crawler(tmp_path)
    assert c.process(URL, NEW, ENTRY) == 2
    [r] = world["new_editions"]
    assert [ch["edition_sha256"] for ch in r["chunks"]] == [_sha(NEW), _sha(NEW)]
    assert r["chunks"][0]["page_provenance"] == "pdf_page"  # page 47 == chunk 47, still real
    assert "page_provenance" not in r["chunks"][1]  # no page, no claim


def test_untrusted_chunks_carry_no_fingerprint(tmp_path, world, monkeypatch) -> None:
    """Control: only the copy path writes the new fields."""
    seen: list[dict] = []
    monkeypatch.setattr(
        base_crawler,
        "store_chunks",
        lambda valid, **kw: seen.extend(ch for ch, _ in valid) or len(valid),
    )
    c = _crawler(tmp_path, cls=CurriculumCrawler)
    assert c.process(URL, NEW, ENTRY) == 1
    assert seen and all("edition_sha256" not in ch and "page_provenance" not in ch for ch in seen)


# ── Everything else is unchanged ───────────────────────────────────────────


def test_untrusted_crawlers_keep_the_old_path(tmp_path, world) -> None:
    c = _crawler(tmp_path, cls=CurriculumCrawler)
    assert not c.stores_source_copy(ENTRY)
    assert c.process(URL, NEW, ENTRY) == 1
    assert world["store_chunks"] == 1 and world["new_editions"] == []


def test_html_oem_sources_keep_the_old_path(tmp_path, world, monkeypatch) -> None:
    monkeypatch.setattr(
        base_crawler, "extract_from_html", lambda data, min_chars=0: [{"text": "block"}]
    )
    c = _crawler(tmp_path)
    entry = {**ENTRY, "format": "html"}
    assert not c.stores_source_copy(entry)
    assert c.process(URL, b"<html>x</html>", entry) == 1
    assert world["store_chunks"] == 1 and world["new_editions"] == []
