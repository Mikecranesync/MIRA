"""#6119 A2: a new manual and its copy are stored all-or-nothing, and a held manual is never
swapped, against a real, disposable Postgres.

`store.store_new_source_edition` inserts the chunks and writes the matching copy (Hub
migration 119, applied from mira-hub/db/pending-migrations/) in one transaction, and only
when the tenant holds nothing at that address. Proves: a held manual is left exactly as it
was (rows, ids, copy); a failure while writing leaves nothing behind; another tenant's rows
neither block nor are touched; two crawls of one manual cannot both write.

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
# An origin the provenance policy has never classified: its text is ingested tenant-scoped.
UNCLASSIFIED_SRC = "https://unlisted-vendor.example.net/manuals/x.pdf"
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
    store.store_new_source_edition(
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


def _held(q, tenant=OEM, src=SRC):
    return q(
        "SELECT id::text, content FROM knowledge_entries WHERE tenant_id=:t AND source_url=:u "
        "ORDER BY content",
        t=tenant,
        u=src,
    )


def _copy(q, src=SRC):
    return q("SELECT content, etag FROM oem_source_documents WHERE source_url=:u", u=src)


def test_a2_a_held_manual_is_never_swapped(db) -> None:
    store, source_documents, q = db
    _seed_edition_one(store, source_documents)
    before_rows, before_copy = _held(q), _copy(q)
    assert [r[1] for r in before_rows] == ["one-a", "one-b", "one-c"]

    w = source_documents.copy_writer(SRC, b"%PDF two", '"e2"', None)
    with pytest.raises(store.EditionAlreadyIndexed):
        store.store_new_source_edition(
            _chunks(SRC, ["two-a", "two-b"]), OEM, SRC, w, verified=True, is_private=False
        )

    assert _held(q) == before_rows, "same rows, same ids: every old citation still resolves"
    assert [(bytes(c), e) for c, e in _copy(q)] == [(bytes(c), e) for c, e in before_copy]
    assert bytes(_copy(q)[0][0]) == b"%PDF one"


def test_a2_another_tenants_rows_neither_block_nor_change(db) -> None:
    store, source_documents, q = db
    store.insert_chunk(
        tenant_id=OTHER_TENANT,
        content="garage copy",
        embedding=[0.1],
        source_url=SRC,
        chunk_index=0,
        is_private=False,
    )
    w = source_documents.copy_writer(SRC, b"%PDF one", None, None)
    n = store.store_new_source_edition(
        _chunks(SRC, ["one-a", "one-b"]), OEM, SRC, w, verified=True, is_private=False
    )
    assert n == 2
    rows = q(
        "SELECT content, verified, is_private FROM knowledge_entries WHERE tenant_id=:t AND source_url=:u ORDER BY content",
        t=OEM,
        u=SRC,
    )
    assert [tuple(r) for r in rows] == [("one-a", True, False), ("one-b", True, False)]
    assert bytes(_copy(q)[0][0]) == b"%PDF one"
    assert [r[1] for r in _held(q, OTHER_TENANT)] == ["garage copy"]


def test_a_failed_copy_write_leaves_nothing_behind(db) -> None:
    store, source_documents, q = db

    def broken(conn):
        raise RuntimeError("copy write failed")

    with pytest.raises(RuntimeError):
        store.store_new_source_edition(
            _chunks(SRC, ["one-a"]), OEM, SRC, broken, verified=True, is_private=False
        )
    assert _held(q) == [] and _copy(q) == []


def test_a_failed_chunk_insert_leaves_nothing_behind(db) -> None:
    store, source_documents, q = db
    good_then_bad = [
        ({"text": "one-a", "source_url": SRC, "chunk_index": 0}, [0.1]),
        ({"text": None, "source_url": SRC, "chunk_index": 1}, [0.1]),  # content NOT NULL
    ]
    w = source_documents.copy_writer(SRC, b"%PDF one", None, None)
    with pytest.raises(Exception):
        store.store_new_source_edition(good_then_bad, OEM, SRC, w, verified=True, is_private=False)
    assert _held(q) == [] and _copy(q) == []


def test_r3_f10_two_crawls_of_one_manual_cannot_both_write(db) -> None:
    """A crawl that holds the address lock and commits first wins; the second waits, then refuses."""
    import threading

    from sqlalchemy import text

    store, source_documents, q = db
    first = store._engine().connect()
    tx = first.begin()
    first.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:k, 6119))"), {"k": f"{OEM}|{SRC}"}
    )
    store.insert_chunk(
        tenant_id=OEM,
        content="first crawl",
        embedding=[0.1],
        source_url=SRC,
        chunk_index=0,
        is_private=False,
        conn=first,
    )
    outcome: dict = {}

    def second() -> None:
        try:
            w = source_documents.copy_writer(SRC, b"%PDF two", None, None)
            outcome["n"] = store.store_new_source_edition(
                _chunks(SRC, ["second crawl"]), OEM, SRC, w, verified=True, is_private=False
            )
        except Exception as e:  # noqa: BLE001 -- the assertion below names the expected type
            outcome["err"] = e

    t = threading.Thread(target=second)
    t.start()
    t.join(1.5)
    assert t.is_alive(), "the second crawl must wait for the first one's lock"
    tx.commit()
    first.close()
    t.join(10)
    assert isinstance(outcome.get("err"), store.EditionAlreadyIndexed), outcome
    assert [r[1] for r in _held(q)] == ["first crawl"]
    assert _copy(q) == []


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
    store.store_new_source_edition(chunks, OEM, SRC, w, verified=True, is_private=False)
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


def test_r4_f15_an_unclassified_address_ingests_private_text_and_no_shared_copy(db) -> None:
    store, source_documents, q = db
    w = source_documents.copy_writer(UNCLASSIFIED_SRC, b"%PDF priv", None, None)
    n = store.store_new_source_edition(
        _chunks(UNCLASSIFIED_SRC, ["p-a", "p-b"]),
        OEM,
        UNCLASSIFIED_SRC,
        w,
        verified=True,
        is_private=False,
    )
    assert n == 2
    assert q(
        "SELECT bool_and(is_private) FROM knowledge_entries WHERE source_url=:u",
        u=UNCLASSIFIED_SRC,
    ) == [(True,)]
    assert _copy(q, UNCLASSIFIED_SRC) == []
    # Control: a curated address in the same table still gets its shared copy.
    _seed_edition_one(store, source_documents)
    assert [bytes(r[0]) for r in _copy(q)] == [b"%PDF one"]


def test_r4_f15_a_caller_declared_private_manual_gets_no_shared_copy(db) -> None:
    store, source_documents, q = db
    w = source_documents.copy_writer(SRC, b"%PDF one", None, None)
    store.store_new_source_edition(_chunks(SRC, ["a"]), OEM, SRC, w, is_private=True)
    assert _held(q) != []
    assert _copy(q) == []


def test_r4_f15_backfill_refuses_beside_private_chunks_and_serves_public_ones(db) -> None:
    store, source_documents, q = db
    store.insert_chunk(
        tenant_id=OEM,
        content="priv",
        embedding=[0.1],
        source_url=SRC,
        chunk_index=0,
        is_private=True,
    )
    assert source_documents.backfill_copy(SRC, b"%PDF one", None, None, OEM) is False
    assert _copy(q) == []
    # Control: public chunks at a curated address are backfilled.
    store.insert_chunk(
        tenant_id=OEM,
        content="pub",
        embedding=[0.1],
        source_url=OTHER_SRC,
        chunk_index=0,
        is_private=False,
    )
    assert source_documents.backfill_copy(OTHER_SRC, b"%PDF two", None, None, OEM) is True
    assert [bytes(r[0]) for r in _copy(q, OTHER_SRC)] == [b"%PDF two"]


def test_r4_f15_backfill_refuses_an_unclassified_address(db) -> None:
    store, source_documents, q = db
    assert source_documents.backfill_copy(UNCLASSIFIED_SRC, b"%PDF x", None, None, OEM) is False
    assert _copy(q, UNCLASSIFIED_SRC) == []
