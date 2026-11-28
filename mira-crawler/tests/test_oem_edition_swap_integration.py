"""#6119: a manual's edition swap is all-or-nothing, against a real, disposable Postgres.

`store.replace_source_edition` deletes the old chunks, inserts the new ones and writes
the matching copy (Hub migration 119, applied from mira-hub/db/pending-migrations/) in
one transaction. Proves: a revision replaces every old chunk (store_chunks would have
kept them); a failure while writing the copy leaves the old chunks AND the old copy
untouched; other addresses and other tenants are never touched.

Runs in its own throwaway schema with a minimal knowledge_entries (pgvector is not
needed to prove the transaction: `vector` is a text domain here). Skipped unless:
    TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/<db> MIRA_TEST_DB_CONFIRM=DISPOSABLE
Not wired into CI.
"""

from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlparse

import pytest

URL = os.environ.get("TEST_DATABASE_URL", "")
pytestmark = pytest.mark.skipif(
    not URL
    or os.environ.get("MIRA_TEST_DB_CONFIRM") != "DISPOSABLE"
    or urlparse(URL).hostname not in {"127.0.0.1", "localhost", "::1"},
    reason="needs a disposable loopback TEST_DATABASE_URL and MIRA_TEST_DB_CONFIRM=DISPOSABLE",
)

# The crawler's services use psycopg2 (requirements-celery.txt); SQLAlchemy 2.1 defaults to psycopg 3.
DRIVER_URL = URL.replace("postgresql://", "postgresql+psycopg2://", 1).replace(
    "postgres://", "postgresql+psycopg2://", 1
)
SCHEMA = "t6119_edition_swap"
OEM = "78917b56-f85f-43bb-9a08-1bb98a6cd6c3"
OTHER_TENANT = "6119beef-0000-4000-8000-0000000000aa"
SRC = "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf"
OTHER_SRC = "https://cdn.automationdirect.com/static/manuals/gs20m/gs20m.pdf"
MIGRATION = (
    Path(__file__).parents[2] / "mira-hub/db/pending-migrations/119_oem_source_documents.sql"
).read_text()


@pytest.fixture
def db(monkeypatch):
    from ingest import source_documents, store
    from sqlalchemy import create_engine, text
    from sqlalchemy.pool import NullPool

    admin = create_engine(DRIVER_URL, poolclass=NullPool)
    with admin.begin() as c:
        c.execute(text(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE"))
        c.execute(text(f"CREATE SCHEMA {SCHEMA}"))
        c.execute(text(f"SET search_path = {SCHEMA}"))
        c.execute(
            text(
                "DO $$ BEGIN CREATE ROLE factorylm_app NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$"
            )
        )
        c.execute(text("CREATE DOMAIN vector AS text"))
        c.execute(
            text("""
            CREATE TABLE knowledge_entries (
              id uuid PRIMARY KEY, tenant_id uuid NOT NULL, source_type text, manufacturer text,
              model_number text, content text NOT NULL, embedding vector, source_url text,
              source_page int, metadata jsonb, is_private boolean NOT NULL DEFAULT false,
              verified boolean NOT NULL DEFAULT false, chunk_type text, image_embedding vector,
              equipment_entity_id uuid)
        """)
        )
        c.execute(
            text(
                "CREATE UNIQUE INDEX ke_chunk ON knowledge_entries (tenant_id, source_url, ((metadata->>'chunk_index')::int)) "
                "WHERE (metadata->>'chunk_index') IS NOT NULL"
            )
        )
        c.exec_driver_sql(MIGRATION.replace("BEGIN;", "").replace("COMMIT;", ""))

    engine = create_engine(
        DRIVER_URL, poolclass=NullPool, connect_args={"options": f"-csearch_path={SCHEMA}"}
    )
    monkeypatch.setattr(store, "_ENGINE", engine)

    def q(sql: str, **params):
        with engine.connect() as c:
            return c.execute(text(sql), params).fetchall()

    yield store, source_documents, q
    with admin.begin() as c:
        c.execute(text(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE"))


def _chunks(src: str, texts: list[str]):
    return [({"text": t, "source_url": src, "chunk_index": i}, [0.1]) for i, t in enumerate(texts)]


def _seed_edition_one(store, source_documents):
    w = source_documents.copy_writer(SRC, b"%PDF one", '"e1"', None)
    store.replace_source_edition(
        _chunks(SRC, ["one-a", "one-b", "one-c"]), OEM, SRC, w, verified=True, is_private=False
    )
    store.insert_chunk(
        tenant_id=OEM,
        content="other manual",
        embedding=[0.1],
        source_url=OTHER_SRC,
        chunk_index=0,
        is_private=False,
    )
    store.insert_chunk(
        tenant_id=OTHER_TENANT,
        content="garage copy",
        embedding=[0.1],
        source_url=SRC,
        chunk_index=0,
        is_private=False,
    )


def test_a_revision_replaces_every_old_chunk_and_the_copy(db) -> None:
    store, source_documents, q = db
    _seed_edition_one(store, source_documents)
    assert sorted(
        r[0]
        for r in q(
            "SELECT content FROM knowledge_entries WHERE tenant_id=:t AND source_url=:u",
            t=OEM,
            u=SRC,
        )
    ) == ["one-a", "one-b", "one-c"]

    w = source_documents.copy_writer(SRC, b"%PDF two", '"e2"', "Wed, 02 Oct 2026 00:00:00 GMT")
    n = store.replace_source_edition(
        _chunks(SRC, ["two-a", "two-b"]), OEM, SRC, w, verified=True, is_private=False
    )

    assert n == 2
    rows = q(
        "SELECT content, verified, is_private FROM knowledge_entries WHERE tenant_id=:t AND source_url=:u ORDER BY content",
        t=OEM,
        u=SRC,
    )
    assert [tuple(r) for r in rows] == [("two-a", True, False), ("two-b", True, False)]
    copy = q(
        "SELECT content, content_sha256, etag, last_modified FROM oem_source_documents WHERE source_url=:u",
        u=SRC,
    )
    assert bytes(copy[0][0]) == b"%PDF two" and copy[0][1] == source_documents.content_sha256(
        b"%PDF two"
    )
    assert (copy[0][2], copy[0][3]) == ('"e2"', "Wed, 02 Oct 2026 00:00:00 GMT")
    # Other addresses and other tenants are untouched.
    assert (
        q("SELECT content FROM knowledge_entries WHERE source_url=:u", u=OTHER_SRC)[0][0]
        == "other manual"
    )
    assert (
        q("SELECT content FROM knowledge_entries WHERE tenant_id=:t", t=OTHER_TENANT)[0][0]
        == "garage copy"
    )


def test_a_failed_copy_write_keeps_the_old_edition_whole(db) -> None:
    store, source_documents, q = db
    _seed_edition_one(store, source_documents)

    def broken(conn):
        raise RuntimeError("copy write failed")

    with pytest.raises(RuntimeError):
        store.replace_source_edition(
            _chunks(SRC, ["two-a"]), OEM, SRC, broken, verified=True, is_private=False
        )

    contents = sorted(
        r[0]
        for r in q(
            "SELECT content FROM knowledge_entries WHERE tenant_id=:t AND source_url=:u",
            t=OEM,
            u=SRC,
        )
    )
    assert contents == ["one-a", "one-b", "one-c"]
    assert (
        bytes(q("SELECT content FROM oem_source_documents WHERE source_url=:u", u=SRC)[0][0])
        == b"%PDF one"
    )


def test_a_failed_chunk_insert_keeps_the_old_edition_whole(db) -> None:
    store, source_documents, q = db
    _seed_edition_one(store, source_documents)
    bad = [({"text": None, "source_url": SRC, "chunk_index": 0}, [0.1])]  # content NOT NULL
    w = source_documents.copy_writer(SRC, b"%PDF two", None, None)
    with pytest.raises(Exception):
        store.replace_source_edition(bad, OEM, SRC, w, verified=True, is_private=False)
    assert (
        len(q("SELECT 1 FROM knowledge_entries WHERE tenant_id=:t AND source_url=:u", t=OEM, u=SRC))
        == 3
    )
    assert (
        bytes(q("SELECT content FROM oem_source_documents WHERE source_url=:u", u=SRC)[0][0])
        == b"%PDF one"
    )


def test_copy_lookup_and_touch_round_trip(db) -> None:
    store, source_documents, q = db
    assert source_documents.stored_copy(SRC) is None
    _seed_edition_one(store, source_documents)
    got = source_documents.stored_copy(SRC)
    assert got == {
        "content_sha256": source_documents.content_sha256(b"%PDF one"),
        "etag": '"e1"',
        "last_modified": None,
    }
    source_documents.touch_checked(SRC, None, "Thu, 03 Oct 2026 00:00:00 GMT")
    assert (
        source_documents.stored_copy(SRC)["etag"] == '"e1"'
    )  # a 304 without an etag keeps the old one
    assert source_documents.stored_copy(SRC)["last_modified"] == "Thu, 03 Oct 2026 00:00:00 GMT"


def test_the_hub_role_can_read_but_not_write_copies(db) -> None:
    _, _, q = db
    grants = {
        r[0]
        for r in q(
            "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee='factorylm_app' AND table_name='oem_source_documents' AND table_schema=:s",
            s=SCHEMA,
        )
    }
    assert grants == {"SELECT"}


def test_r3_chunks_record_their_file_and_indexed_editions_reads_it_back(db) -> None:
    """The fingerprint and page marker land in metadata; legacy rows read back as ''."""
    store, source_documents, q = db
    sha = source_documents.content_sha256(b"%PDF fp")
    chunks = [
        (
            {
                "text": "p47",
                "source_url": SRC,
                "chunk_index": 47,
                "page_num": 47,
                "edition_sha256": sha,
                "page_provenance": "pdf_page",
            },
            [0.1],
        ),
        (
            {
                "text": "p48",
                "source_url": SRC,
                "chunk_index": 48,
                "page_num": 48,
                "edition_sha256": sha,
                "page_provenance": "pdf_page",
            },
            [0.1],
        ),
    ]
    w = source_documents.copy_writer(SRC, b"%PDF fp", None, None)
    store.replace_source_edition(chunks, OEM, SRC, w, verified=True, is_private=False)
    assert store.indexed_editions(SRC, OEM) == {sha}
    meta = q(
        "SELECT metadata->>'content_sha256', metadata->>'page_provenance', source_page "
        "FROM knowledge_entries WHERE tenant_id=:t AND source_url=:u ORDER BY source_page",
        t=OEM,
        u=SRC,
    )
    assert [tuple(r) for r in meta] == [(sha, "pdf_page", 47), (sha, "pdf_page", 48)]

    # Control: a writer that passes neither field leaves metadata as before, and reads back "".
    store.insert_chunk(
        tenant_id=OEM,
        content="legacy",
        embedding=[0.1],
        source_url=OTHER_SRC,
        chunk_index=0,
        is_private=False,
    )
    assert store.indexed_editions(OTHER_SRC, OEM) == {""}
    [(keys,)] = q(
        "SELECT array_agg(k ORDER BY k) FROM knowledge_entries, jsonb_object_keys(metadata) k "
        "WHERE source_url=:u",
        u=OTHER_SRC,
    )
    assert "content_sha256" not in keys and "page_provenance" not in keys
    # Another tenant's chunks at the same address are not this tenant's edition.
    assert store.indexed_editions(SRC, OTHER_TENANT) == set()
