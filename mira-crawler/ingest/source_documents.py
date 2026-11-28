"""The stored copy of a curated OEM manual (#6119, Hub migration 119 ``oem_source_documents``).

The trusted OEM crawler keeps the PDF bytes it indexed, so the Hub's cited-page viewer
can show the exact edition MIRA quotes from without ever contacting a vendor. The row
is the authority for "has this manual changed?": its ``content_sha256`` is compared with
each fresh download, and its ``etag`` / ``last_modified`` let the nightly crawl ask the
vendor first (a conditional GET) so an unchanged manual is not downloaded at all. The
crawler's local SQLite dedup file is only a shortcut; losing it cannot cause a re-read.

A copy is written only inside ``store.store_new_source_edition`` (with the chunks of a
manual not yet held, one transaction) or by ``backfill_copy`` when every chunk already
held for that URL records that it was read from these exact bytes. A vendor revision of a
held manual is never swapped in: the old edition and its copy stay (#6119 A2).
"""

from __future__ import annotations

import hashlib
import logging

logger = logging.getLogger("mira-crawler.source_documents")


def url_sha256(url: str) -> str:
    return hashlib.sha256(url.encode("utf-8")).hexdigest()


def content_sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


_UPSERT_SQL = """
    INSERT INTO oem_source_documents
        (url_sha256, source_url, content, content_sha256, byte_length,
         etag, last_modified, fetched_at, checked_at)
    VALUES (:url_sha, :url, :content, :sha, :len, :etag, :lm, now(), now())
    ON CONFLICT (url_sha256) DO UPDATE SET
        content = EXCLUDED.content, content_sha256 = EXCLUDED.content_sha256,
        byte_length = EXCLUDED.byte_length, etag = EXCLUDED.etag,
        last_modified = EXCLUDED.last_modified, fetched_at = now(), checked_at = now()
"""


def stored_copy(url: str) -> dict | None:
    """The stored row's fingerprint and vendor validators (never the bytes), or None.

    Raises on a database error: the caller must not mistake "could not look" for
    "nothing stored" and re-index a manual it already holds.
    """
    from sqlalchemy import text

    from .store import _engine

    with _engine().connect() as conn:
        row = (
            conn.execute(
                text(
                    "SELECT content_sha256, etag, last_modified FROM oem_source_documents "
                    "WHERE url_sha256 = :u"
                ),
                {"u": url_sha256(url)},
            )
            .mappings()
            .first()
        )
    return dict(row) if row else None


def copy_writer(url: str, data: bytes, etag: str | None, last_modified: str | None):
    """A ``write_copy(conn)`` for ``store.store_new_source_edition``: upserts the copy on the
    caller's connection, inside its transaction."""
    from sqlalchemy import text

    params = {
        "url_sha": url_sha256(url),
        "url": url,
        "content": data,
        "sha": content_sha256(data),
        "len": len(data),
        "etag": etag,
        "lm": last_modified,
    }

    def write(conn) -> None:
        conn.execute(text(_UPSERT_SQL), params)

    return write


def backfill_copy(url: str, data: bytes, etag: str | None, last_modified: str | None) -> None:
    """Store the copy of a manual whose chunks already exist and were indexed from ``data``."""
    from .store import _engine

    with _engine().begin() as conn:
        copy_writer(url, data, etag, last_modified)(conn)


def touch_checked(url: str, etag: str | None, last_modified: str | None) -> None:
    """Record that the vendor was asked and the manual is unchanged; keep fresher validators."""
    from sqlalchemy import text

    from .store import _engine

    with _engine().begin() as conn:
        conn.execute(
            text(
                "UPDATE oem_source_documents SET checked_at = now(), "
                "etag = COALESCE(:etag, etag), last_modified = COALESCE(:lm, last_modified) "
                "WHERE url_sha256 = :u"
            ),
            {"u": url_sha256(url), "etag": etag, "lm": last_modified},
        )
