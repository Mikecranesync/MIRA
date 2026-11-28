"""Abstract base crawler — fetch → convert → chunk → embed → store.

All crawlers inherit from this class and implement `discover_urls()`.
The base class handles robots.txt, rate limiting, dedup, and the full
ingest pipeline.
"""

from __future__ import annotations

import logging
from urllib.parse import urlparse

import httpx
from crawler.rate_limiter import RateLimiter
from crawler.robots_checker import RobotsChecker
from ingest import source_documents
from ingest.chunker import chunk_blocks
from ingest.converter import extract_from_docling, extract_from_html, extract_from_pdf
from ingest.dedup import DedupStore
from ingest.embedder import embed_batch
from ingest.store import (
    EditionAlreadyIndexed,
    indexed_editions,
    store_chunks,
    store_new_source_edition,
)

from config import CrawlerConfig

logger = logging.getLogger("mira-crawler.base")


class BaseCrawler:
    """Abstract base for all crawlers."""

    #: OEM-trusted crawlers write to the shared OEM pool as verified content.
    #: Default False — only ManufacturerCrawler opts in. Subclasses that
    #: inherit process() (CurriculumCrawler, CSVCrawler) keep prior behavior.
    #: See .claude/rules/oem-crawler-trusted.md.
    oem_trusted: bool = False

    def __init__(self, config: CrawlerConfig) -> None:
        self.config = config
        self.robots = RobotsChecker(
            cache_dir=config.cache_dir,
            user_agent=config.user_agent,
            ttl_hours=config.robots_cache_ttl_hours,
        )
        self.rate_limiter = RateLimiter(min_delay_sec=config.rate_limit_sec)
        self.dedup = DedupStore(db_path=config.dedup_db_path)
        self._client: httpx.Client | None = None
        #: Vendor validators (etag, last_modified) from the last OEM fetch, by URL.
        self._validators: dict[str, tuple[str | None, str | None]] = {}
        # Held manuals whose vendor file changed this run: kept as they are, reported (#6119 A2).
        self.revisions_pending: list[str] = []

    def _get_client(self) -> httpx.Client:
        """Lazy HTTP client with our user agent."""
        if self._client is None:
            self._client = httpx.Client(
                timeout=60.0,
                follow_redirects=True,
                headers={"User-Agent": self.config.user_agent},
            )
        return self._client

    def discover_urls(self) -> list[dict]:
        """Return list of URLs to crawl.

        Each entry: {url, source_type, manufacturer, equipment_id, format}
        Subclasses MUST override this.
        """
        raise NotImplementedError

    def fetch(self, url: str) -> bytes | None:
        """Download a URL, respecting robots.txt and rate limits.

        Returns bytes on success, None if blocked or failed.
        """
        # robots.txt check
        if not self.robots.is_allowed(url):
            logger.info("Blocked by robots.txt: %s", url)
            return None

        # URL-level dedup
        if self.dedup.is_url_indexed(url):
            logger.info("Already indexed (URL dedup): %s", url)
            return None

        # Rate limit
        domain = urlparse(url).netloc
        self.rate_limiter.wait(domain)

        # Fetch
        try:
            resp = self._get_client().get(url)
            resp.raise_for_status()
            data = resp.content
            logger.info("Fetched %s (%d bytes)", url, len(data))
            return data
        except Exception as e:
            logger.warning("Fetch failed for %s: %s", url, e)
            return None

    def stores_source_copy(self, entry: dict) -> bool:
        """#6119: a curated OEM manual keeps its PDF copy, bound to the indexed edition.

        Only once MIRA_OEM_SOURCE_COPY is on, i.e. after migration 119 exists where this
        crawler writes. Until then every manual takes the pre-#6119 path unchanged.
        """
        return (
            self.oem_trusted and self.config.oem_source_copy and entry.get("format", "pdf") == "pdf"
        )

    def fetch_source_copy(self, url: str) -> bytes | None:
        """Download a curated OEM manual only if the vendor changed it (#6119).

        Unlike ``fetch`` there is no URL-dedup skip — that skip meant a vendor
        revision was never seen. Instead the stored copy's validators go out as a
        conditional GET: a 304 means unchanged and nothing is downloaded. A vendor
        that ignores them still answers 200, and ``process`` compares fingerprints.
        """
        if not self.robots.is_allowed(url):
            logger.info("Blocked by robots.txt: %s", url)
            return None
        # With the copy path on, a failed lookup (table missing, DB down) is a crawl
        # error, not a quiet skip: a skip would read as "nothing new" on the heartbeat.
        prior = source_documents.stored_copy(url)
        headers = {}
        if prior and prior.get("etag"):
            headers["If-None-Match"] = prior["etag"]
        if prior and prior.get("last_modified"):
            headers["If-Modified-Since"] = prior["last_modified"]

        self.rate_limiter.wait(urlparse(url).netloc)
        try:
            resp = self._get_client().get(url, headers=headers)
            if resp.status_code == 304:
                logger.info("Unchanged (304): %s", url)
                source_documents.touch_checked(
                    url, resp.headers.get("etag"), resp.headers.get("last-modified")
                )
                return None
            resp.raise_for_status()
        except Exception as e:
            logger.warning("Fetch failed for %s: %s", url, e)
            return None
        # The client follows redirects, so the bytes may come from another origin than the
        # curated address. Text and copy are published under the curated address, so the origin
        # they actually came from must pass the same provenance policy, or nothing is written
        # (R4 F22). A redirect within shared origins (http to https, a CDN path) still passes.
        effective = str(getattr(resp, "url", "") or url)
        if effective != url and not source_documents.shareable(effective):
            logger.warning(
                "Curated manual %s redirected to %s, an origin the provenance policy does not "
                "share; skipped (add that origin to sources.yaml if it is the OEM's)",
                url,
                effective[:200],
            )
            return None
        self._validators[url] = (resp.headers.get("etag"), resp.headers.get("last-modified"))
        logger.info("Fetched %s (%d bytes)", url, len(resp.content))
        return resp.content

    def process(self, url: str, data: bytes, entry: dict) -> int:
        """Run the full ingest pipeline on fetched data.

        Returns number of chunks stored.
        """
        fmt = entry.get("format", "pdf")
        source_type = entry.get("source_type", "equipment_manual")
        manufacturer = entry.get("manufacturer", "")
        equipment_id = entry.get("equipment_id", "")
        model_number = entry.get("model_number", "")
        filename = url.rsplit("/", 1)[-1] if "/" in url else ""

        copy = self.stores_source_copy(entry)
        etag, last_modified = self._validators.pop(url, (None, None))
        if copy:
            prior = source_documents.stored_copy(url)
            if prior and prior["content_sha256"] == source_documents.content_sha256(data):
                # Same bytes as the stored, indexed edition: nothing to do.
                source_documents.touch_checked(url, etag, last_modified)
                return 0
            sha = source_documents.content_sha256(data)
            editions = indexed_editions(url, self.config.oem_tenant_id)
            if not prior and editions == {sha}:
                # Chunks are here and every one records that it was read from these exact
                # bytes, but the copy is missing: store it, no re-read. Only the rows'
                # own fingerprint counts as proof (R3 F11) -- a local dedup record can say
                # a file was indexed when none of its chunks were written.
                if source_documents.backfill_copy(
                    url, data, etag, last_modified, self.config.oem_tenant_id
                ):
                    logger.info("Stored copy of already-indexed %s", url)
                return 0
            if editions:
                # Held already, from other bytes (a vendor revision, or rows from before
                # fingerprints): keep the indexed edition and its copy exactly as they are,
                # so every existing citation still opens the file it quotes (#6119 A2).
                # Nothing is re-read or swapped; the validators are not advanced, so the
                # revision is reported again on every crawl until a human acts on it.
                self.revisions_pending.append(url)
                logger.warning("OEM revision pending, edition kept: %s", url)
                return 0
            if not prior and self.dedup.is_already_indexed(data):
                # Same bytes already indexed under another address: keep the old skip.
                logger.info("Already indexed (content dedup): %s", url)
                return 0
            # A manual this tenant does not hold yet: index it with its copy below.

        # Content-level dedup
        elif self.dedup.is_already_indexed(data):
            logger.info("Already indexed (content dedup): %s", url)
            return 0

        # Convert. A curated source may declare max_pages (sources.yaml) when its
        # evidence lies past the parsers' 300-page default; both PDF paths get it.
        page_limit = {"max_pages": entry["max_pages"]} if entry.get("max_pages") else {}
        if fmt == "html":
            blocks = extract_from_html(data, min_chars=self.config.chunk_min_chars)
        elif self.config.use_docling:
            blocks = extract_from_docling(data, min_chars=self.config.chunk_min_chars, **page_limit)
            if not blocks:
                blocks = extract_from_pdf(data, min_chars=self.config.chunk_min_chars, **page_limit)
        else:
            blocks = extract_from_pdf(data, min_chars=self.config.chunk_min_chars, **page_limit)

        if not blocks:
            logger.warning("No blocks extracted from %s", url)
            return 0

        # Chunk
        chunks = chunk_blocks(
            blocks,
            source_url=url,
            source_file=filename,
            source_type=source_type,
            equipment_id=equipment_id,
            max_chars=self.config.chunk_max_chars,
            min_chars=self.config.chunk_min_chars,
        )

        if not chunks:
            logger.warning("No chunks after chunking from %s", url)
            return 0

        if copy:
            # Each chunk records the exact file it was read from, and that its page is that
            # file's physical page: the Hub opens a chunk's copy only when they match (R3).
            sha = source_documents.content_sha256(data)
            for chunk in chunks:
                chunk["edition_sha256"] = sha
                if chunk.get("page_num") is not None:
                    chunk["page_provenance"] = "pdf_page"

        # Embed
        embedded = embed_batch(
            chunks,
            ollama_url=self.config.ollama_base_url,
            model=self.config.embed_model,
            batch_size=self.config.embed_batch_size,
        )

        # Filter out failed embeddings
        valid = [(c, v) for c, v in embedded if v is not None]
        if not valid:
            logger.warning("All embeddings failed for %s", url)
            return 0
        if copy and len(valid) != len(embedded):
            # A copy is stored only with its whole edition; a partly embedded one would
            # drop sections. Store nothing, and try again on the next crawl.
            logger.warning(
                "Embeddings failed for %d of %d chunks from %s; edition not stored",
                len(embedded) - len(valid),
                len(embedded),
                url,
            )
            return 0

        # Store. OEM-trusted crawlers write to the shared pool as verified so the
        # content is citable with MIRA_ENFORCE_APPROVED_RETRIEVAL on; every other
        # crawler keeps its prior tenant and stays unverified.
        if copy:
            # One transaction: the new manual's chunks and the matching copy, or nothing.
            try:
                stored = store_new_source_edition(
                    valid,
                    tenant_id=self.config.oem_tenant_id,
                    source_url=url,
                    write_copy=source_documents.copy_writer(url, data, etag, last_modified),
                    manufacturer=manufacturer,
                    model_number=model_number,
                    verified=True,
                    is_private=False,
                )
            except EditionAlreadyIndexed:
                # Another crawl indexed this manual between the check above and the lock.
                self.revisions_pending.append(url)
                logger.warning("OEM manual indexed concurrently, edition kept: %s", url)
                return 0
            self.dedup.mark_indexed(
                data,
                source_url=url,
                source_type=source_type,
                equipment_id=equipment_id,
                chunk_count=stored,
            )
            logger.info("Ingested %s: %d chunks stored with its copy", url, stored)
            return stored

        stored = store_chunks(
            valid,
            tenant_id=(
                self.config.oem_tenant_id if self.oem_trusted else self.config.mira_tenant_id
            ),
            manufacturer=manufacturer,
            model_number=model_number,
            verified=self.oem_trusted,
            # Crawlers ingest public web/OEM content -> shared corpus. Trust
            # (verified) is decided above; visibility is never per-tenant here.
            is_private=False,
        )

        # Mark as indexed
        self.dedup.mark_indexed(
            data,
            source_url=url,
            source_type=source_type,
            equipment_id=equipment_id,
            chunk_count=stored,
        )

        logger.info("Ingested %s: %d chunks stored", url, stored)
        return stored

    def crawl(self, dry_run: bool = False) -> dict:
        """Run the full crawl: discover → fetch → process.

        Returns {total_urls, fetched, skipped, stored_chunks, errors, revisions_pending}.
        """
        urls = self.discover_urls()
        logger.info("Discovered %d URLs to crawl", len(urls))

        stats = {
            "total_urls": len(urls),
            "fetched": 0,
            "skipped": 0,
            "stored_chunks": 0,
            "errors": 0,
            "revisions_pending": 0,
        }

        if dry_run:
            for entry in urls:
                logger.info("[DRY RUN] Would crawl: %s", entry["url"])
            return stats

        for entry in urls:
            url = entry["url"]
            try:
                data = (
                    self.fetch_source_copy(url)
                    if self.stores_source_copy(entry)
                    else self.fetch(url)
                )
                if data is None:
                    stats["skipped"] += 1
                    continue

                stats["fetched"] += 1
                chunks_stored = self.process(url, data, entry)
                stats["stored_chunks"] += chunks_stored
            except Exception as e:
                logger.error("Error crawling %s: %s", url, e)
                stats["errors"] += 1

        stats["revisions_pending"] = len(self.revisions_pending)
        logger.info(
            "Crawl complete: %d fetched, %d skipped, %d chunks, %d errors, %d revisions pending",
            stats["fetched"],
            stats["skipped"],
            stats["stored_chunks"],
            stats["errors"],
            stats["revisions_pending"],
        )
        return stats

    def close(self) -> None:
        """Close HTTP client."""
        if self._client:
            self._client.close()
            self._client = None
