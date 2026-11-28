"""NeonDB storage for crawled document chunks.

Inserts embedded chunks into the knowledge_entries table using the same
connection pattern as mira-core/mira-ingest/db/neon.py (SQLAlchemy +
NullPool, sslmode=require).
"""

from __future__ import annotations

import json
import logging
import os
import uuid

logger = logging.getLogger("mira-crawler.store")

_ENGINE = None


def _engine():
    """Get or create SQLAlchemy engine with NullPool."""
    global _ENGINE  # noqa: PLW0603
    if _ENGINE is not None:
        return _ENGINE

    from sqlalchemy import create_engine
    from sqlalchemy.pool import NullPool

    url = os.environ.get("NEON_DATABASE_URL")
    if not url:
        raise RuntimeError("NEON_DATABASE_URL not set")

    _ENGINE = create_engine(
        url,
        poolclass=NullPool,
        connect_args={"sslmode": "require"},
        pool_pre_ping=True,
    )
    return _ENGINE


def chunk_exists(tenant_id: str, source_url: str, chunk_index: int) -> bool:
    """Check if a chunk has already been stored (dedup guard)."""
    from sqlalchemy import text

    try:
        with _engine().connect() as conn:
            count = conn.execute(
                text("""
                    SELECT COUNT(*) FROM knowledge_entries
                    WHERE tenant_id = :tid
                      AND source_url = :url
                      AND metadata->>'chunk_index' = :idx
                """),
                {"tid": tenant_id, "url": source_url, "idx": str(chunk_index)},
            ).scalar()
        return (count or 0) > 0
    except Exception as e:
        logger.warning("Dedup check failed: %s", e)
        return False


def insert_chunk(
    tenant_id: str,
    content: str,
    embedding: list[float],
    source_url: str = "",
    source_type: str = "equipment_manual",
    manufacturer: str = "",
    model_number: str = "",
    equipment_id: str = "",
    page_num: int | None = None,
    section: str = "",
    chunk_index: int = 0,
    chunk_type: str = "text",
    image_embedding: list[float] | None = None,
    verified: bool = False,
    *,
    is_private: bool,
    conn=None,
    edition_sha256: str = "",
    page_provenance: str = "",
) -> str:
    """Insert a single chunk into knowledge_entries. Returns entry ID or empty string.

    edition_sha256 / page_provenance (#6119 R3): the sha256 of the exact file this chunk
    was read from, and "pdf_page" when page_num is that file's physical page. Written to
    metadata only when given, so every other writer's rows are unchanged.

    conn: run inside the caller's transaction (no commit). A failure then raises
    instead of returning "", so the caller's transaction rolls back whole
    (#6119 store_new_source_edition).

    is_private is REQUIRED (CU-03, finding I-1): the caller must make an
    explicit visibility decision. Shared OEM/public-crawl content passes
    False; a customer's own document passes True — never rely on a default
    (the #1833 leak shape). Write law:
    .claude/rules/knowledge-entries-tenant-scoping.md.
    """
    from sqlalchemy import text

    from .manufacturer_normalize import normalize_manufacturer

    # Collapse OCR/extraction manufacturer variants at the write boundary so
    # the knowledge_entries.manufacturer column (which the Hub KB catalog
    # GROUPs BY) stays canonical regardless of which caller wrote it (#1596).
    manufacturer = normalize_manufacturer(manufacturer).canonical

    # ── Provenance enforcement at the write boundary (Gate 9 round 1, F1) ──
    # Every storage route passes through here, which is the point: enforcing in
    # tasks/ingest.py only meant reddit/patents/youtube/manualslib_scraper and
    # the Apify coverage tool published policy-private and policy-BLOCKED
    # sources to the shared corpus with a hardcoded is_private=False. Patching
    # those five callers would not have been the fix — the sixth would
    # reintroduce it.
    #
    # This can make a row more private than the caller asked, or refuse it
    # outright. It can never grant sharing the caller did not request.
    try:
        from .provenance import enforce_visibility
    except ImportError:  # pragma: no cover — flat-path layout
        from provenance import enforce_visibility  # type: ignore[no-redef]

    allowed, is_private, prov_reason = enforce_visibility(source_url, is_private)
    if not allowed:
        logger.warning(
            "Refusing knowledge_entries write for %s — %s",
            (source_url or "<no url>")[:100],
            prov_reason,
        )
        return ""

    entry_id = str(uuid.uuid4())
    metadata = {
        "chunk_index": chunk_index,
        "section": section,
        "equipment_id": equipment_id,
        "source": "mira_crawler",
        "chunk_type": chunk_type,
    }
    if edition_sha256:
        metadata["content_sha256"] = edition_sha256
    if page_provenance:
        metadata["page_provenance"] = page_provenance

    img_emb_val = str(image_embedding) if image_embedding else None

    insert_sql = text("""
                    INSERT INTO knowledge_entries
                        (id, tenant_id, source_type, manufacturer, model_number,
                         content, embedding, source_url, source_page,
                         metadata, is_private, verified, chunk_type, image_embedding)
                    VALUES
                        (:id, :tenant_id, :source_type, :manufacturer, :model_number,
                         :content, cast(:embedding AS vector), :source_url, :source_page,
                         cast(:metadata AS jsonb), :is_private, :verified, :chunk_type,
                         cast(:image_embedding AS vector))
                    ON CONFLICT (tenant_id, source_url, ((metadata->>'chunk_index')::int))
                    WHERE (metadata->>'chunk_index') IS NOT NULL
                    DO NOTHING
""")
    params = {
        "id": entry_id,
        "tenant_id": tenant_id,
        "source_type": source_type,
        "manufacturer": manufacturer,
        "model_number": model_number,
        "content": content,
        "embedding": str(embedding),
        "source_url": source_url,
        "source_page": page_num,
        "metadata": json.dumps(metadata),
        "chunk_type": chunk_type,
        "is_private": is_private,
        "verified": verified,
        "image_embedding": img_emb_val,
    }
    if conn is not None:
        conn.execute(insert_sql, params)
        return entry_id
    try:
        with _engine().connect() as c:
            c.execute(insert_sql, params)
            c.commit()
        return entry_id
    except Exception as e:
        logger.error("Insert failed: %s", e)
        return ""


def store_chunks(
    chunks_with_embeddings: list[tuple[dict, list[float]]],
    tenant_id: str,
    manufacturer: str = "",
    model_number: str = "",
    image_embedding: list[float] | None = None,
    verified: bool = False,
    *,
    is_private: bool,
) -> int:
    """Store a batch of (chunk, embedding) pairs into NeonDB.

    Skips chunks that already exist (dedup by source_url + chunk_index).
    Returns number of chunks inserted.
    image_embedding: optional 768-dim visual vector stored alongside text embedding.
    verified: when True the chunk is written as trusted (citable while
    MIRA_ENFORCE_APPROVED_RETRIEVAL is on). Only OEM-trusted crawlers pass
    True — see .claude/rules/oem-crawler-trusted.md.
    is_private: REQUIRED (CU-03, I-1) — the caller's explicit visibility
    decision, threaded to every insert_chunk. False = shared corpus;
    True = the owning tenant only. Visibility is orthogonal to trust
    (verified).

    UNS+KG flywheel (spec §4.4): when manufacturer+model are known, this
    upserts an `equipment` and a `manual` entity, links the chunk row to
    the equipment via `equipment_entity_id`, and runs the fault-code
    extractor over chunk text to densify the KG. All entity writes are
    idempotent (UNIQUE on tenant_id+entity_type+name).

    Manufacturer normalization (#1596) happens at the write boundaries —
    `insert_chunk` for the chunk row and `kg_writer.register_*` for the KG
    entities — so direct callers of those (e.g. tasks/ingest.py) are covered
    too, not just this orchestrator.
    """
    graph = _BatchGraph(chunks_with_embeddings, tenant_id, manufacturer, model_number)
    inserted = 0

    for chunk, embedding in chunks_with_embeddings:
        source_url = chunk.get("source_url", "")
        chunk_index = chunk.get("chunk_index", 0)

        # Dedup
        if chunk_exists(tenant_id, source_url, chunk_index):
            continue

        entry_id = insert_chunk(
            **_chunk_fields(
                chunk, embedding, tenant_id, manufacturer, model_number, image_embedding
            ),
            verified=verified,
            is_private=is_private,
        )
        if not entry_id:
            continue
        inserted += 1
        graph.densify(entry_id, chunk)

    logger.info(
        "Stored %d/%d chunks (equipment_id=%s, manual_id=%s)",
        inserted,
        len(chunks_with_embeddings),
        graph.equipment_id,
        graph.manual_id,
    )
    return inserted


def _chunk_fields(chunk, embedding, tenant_id, manufacturer, model_number, image_embedding) -> dict:
    return {
        "tenant_id": tenant_id,
        "content": chunk["text"],
        "embedding": embedding,
        "source_url": chunk.get("source_url", ""),
        "source_type": chunk.get("source_type", "equipment_manual"),
        "manufacturer": manufacturer,
        "model_number": model_number,
        "equipment_id": chunk.get("equipment_id", ""),
        "page_num": chunk.get("page_num"),
        "section": chunk.get("section", ""),
        "chunk_index": chunk.get("chunk_index", 0),
        "chunk_type": chunk.get("chunk_type", "text"),
        "image_embedding": image_embedding,
        "edition_sha256": chunk.get("edition_sha256", ""),
        "page_provenance": chunk.get("page_provenance", ""),
    }


class _BatchGraph:
    """UNS+KG flywheel for one batch (spec §4.4): the equipment + manual entities, then per
    chunk the equipment link and fault codes. Every write is idempotent and best-effort: a
    misconfigured KG layer degrades to "vectors written, graph not densified"."""

    def __init__(self, chunks_with_embeddings, tenant_id, manufacturer, model_number) -> None:
        # Lazy-import KG modules so a misconfigured KG layer cannot break
        # the chunk-insert hot path.
        try:
            from . import kg_writer
            from .extractors.fault_codes import extract_fault_codes
        except Exception as e:  # pragma: no cover — defensive
            logger.warning("KG modules unavailable, skipping graph densification: %s", e)
            kg_writer = None  # type: ignore[assignment]
            extract_fault_codes = None  # type: ignore[assignment]
        self.kg_writer = kg_writer
        self.extract_fault_codes = extract_fault_codes
        self.tenant_id = tenant_id
        self.manufacturer = manufacturer
        self.equipment_id: str | None = None
        self.manual_id: str | None = None

        # Register the equipment + manual once. The same batch always carries
        # chunks for one (mfr, model) combination — the caller is the per-URL
        # processor. #4141: a manual covering several models carries a
        # comma-separated model_number for retrieval; it names no single machine,
        # so it must not mint one combined equipment identity (or fault paths).
        self.graph_model = "" if "," in model_number else model_number
        if kg_writer is not None and manufacturer and self.graph_model:
            manual_url = next(
                (c.get("source_url") for c, _ in chunks_with_embeddings if c.get("source_url")),
                None,
            )
            manual_title = next(
                (c.get("title") for c, _ in chunks_with_embeddings if c.get("title")),
                None,
            )
            self.equipment_id, self.manual_id = kg_writer.register_equipment_and_manual(
                tenant_id=tenant_id,
                manufacturer=manufacturer,
                model=self.graph_model,
                manual_title=manual_title,
                manual_url=manual_url,
            )

    def densify(self, entry_id: str, chunk: dict) -> None:
        if self.kg_writer is None or not self.equipment_id:
            return
        # Bridge the chunk row to its equipment entity.
        self.kg_writer.link_chunk_to_equipment(entry_id, self.equipment_id)
        # Extract fault codes from chunk text and densify the KG.
        if self.extract_fault_codes is None:
            return
        for match in self.extract_fault_codes(chunk.get("text", "")):
            self.kg_writer.register_fault_code(
                tenant_id=self.tenant_id,
                equipment_id=self.equipment_id,
                manufacturer=self.manufacturer,
                fault_code=match.normalized(),
                # Anchoring the fault under its model in the KB tree gives the
                # Hub a navigable mfr/family/model/fault_codes/<code> path.
                model=self.graph_model,
                confidence=0.85,
                source_chunk_id=entry_id,
            )


class EditionAlreadyIndexed(Exception):
    """This tenant already holds chunks for the address: a new edition is never swapped in (#6119 A2)."""


def store_new_source_edition(
    chunks_with_embeddings: list[tuple[dict, list[float]]],
    tenant_id: str,
    source_url: str,
    write_copy,
    manufacturer: str = "",
    model_number: str = "",
    verified: bool = False,
    *,
    is_private: bool,
) -> int:
    """Index a manual this tenant does not hold yet, with its stored copy, in ONE transaction.

    Inserts the chunks and calls ``write_copy(conn)`` for the matching PDF copy, all or
    nothing. Nothing is ever deleted (#6119 A2): if the tenant already holds any chunk for
    ``source_url`` -- an older edition, a legacy row, or a concurrent crawl that won the
    race -- it raises ``EditionAlreadyIndexed`` and writes nothing, so cited rows keep their
    ids and the kg evidence that points at them. A transaction-scoped advisory lock on the
    (tenant, address) pair serialises two crawls of the same manual (R3 F10).

    The graph densification runs after the commit, best-effort, as in ``store_chunks``.
    Returns the number of chunks inserted; raises on failure.
    """
    from sqlalchemy import text

    inserted: list[tuple[str, dict]] = []
    with _engine().begin() as conn:
        conn.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:k, 6119))"),
            {"k": f"{tenant_id}|{source_url}"},
        )
        held = conn.execute(
            text(
                "SELECT 1 FROM knowledge_entries WHERE tenant_id = :tid AND source_url = :url LIMIT 1"
            ),
            {"tid": tenant_id, "url": source_url},
        ).first()
        if held:
            raise EditionAlreadyIndexed(source_url)
        for chunk, embedding in chunks_with_embeddings:
            if chunk.get("source_url", "") != source_url:
                raise ValueError("store_new_source_edition: chunk from another source_url")
            entry_id = insert_chunk(
                **_chunk_fields(chunk, embedding, tenant_id, manufacturer, model_number, None),
                verified=verified,
                is_private=is_private,
                conn=conn,
            )
            if entry_id:
                inserted.append((entry_id, chunk))
        if not inserted:
            raise ValueError("store_new_source_edition: no chunk was accepted; nothing stored")
        if not is_private:
            # The copy table is shared; a copy beside private text would publish it (R4 F15).
            # write_copy also refuses an address the provenance policy keeps private.
            write_copy(conn)

    graph = _BatchGraph(chunks_with_embeddings, tenant_id, manufacturer, model_number)
    for entry_id, chunk in inserted:
        graph.densify(entry_id, chunk)
    logger.info("Indexed new edition of %s: %d chunks", source_url[:100], len(inserted))
    return len(inserted)


def ingested_source_urls(source_urls: list[str], tenant_id: str = "") -> set[str]:
    """Return which of ``source_urls`` actually have rows in knowledge_entries.

    The authority for "was this ingested?" — used by
    `ingest.ingest_ledger.reconcile` to promote pending items to committed. The
    corpus is the only definition of success that cannot drift from reality: a
    Celery ack proves a message was delivered, not that a document landed.

    One batched query, not one per URL. Returns an empty set on any error so a
    DB blip leaves items pending (retryable) rather than falsely committing or
    falsely dead-lettering them.
    """
    if not source_urls:
        return set()
    from sqlalchemy import text

    try:
        with _engine().connect() as conn:
            rows = conn.execute(
                text(
                    "SELECT DISTINCT source_url FROM knowledge_entries "
                    "WHERE source_url = ANY(:urls)" + (" AND tenant_id = :tid" if tenant_id else "")
                ),
                (
                    {"urls": list(source_urls), "tid": tenant_id}
                    if tenant_id
                    else {"urls": list(source_urls)}
                ),
            ).fetchall()
        return {r[0] for r in rows if r and r[0]}
    except Exception as e:
        logger.warning("ingested_source_urls check failed (treating as none): %s", e)
        return set()


def indexed_editions(source_url: str, tenant_id: str) -> set[str]:
    """The file fingerprints this tenant's chunks for ``source_url`` were read from (#6119 R3 F11).

    One entry per distinct ``metadata->>'content_sha256'``; a chunk written before
    fingerprints existed contributes "". So ``{sha}`` alone proves every chunk came from
    that exact file, and anything else (legacy rows, a mix, another edition) proves nothing.
    Raises on a database error: the caller must not guess.
    """
    from sqlalchemy import text

    with _engine().connect() as conn:
        rows = conn.execute(
            text(
                "SELECT DISTINCT COALESCE(metadata->>'content_sha256', '') "
                "FROM knowledge_entries WHERE tenant_id = :tid AND source_url = :url"
            ),
            {"tid": tenant_id, "url": source_url},
        ).fetchall()
    return {r[0] for r in rows}
