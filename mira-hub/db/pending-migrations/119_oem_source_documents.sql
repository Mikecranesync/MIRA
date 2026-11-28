-- 119_oem_source_documents.sql — #6119: a manufacturer manual opens at the cited page.
--
-- PENDING: this file lives in db/pending-migrations/ on purpose. migration-verify.yml
-- applies every file under db/migrations/ to the persistent staging Neon branch on any
-- pull request, drafts included, and a migration file is immutable once applied
-- (.claude/rules/mira-hub-migrations.md §8). It moves to db/migrations/ unchanged only
-- after Mike approves the staging migration; until then it is tested on a disposable
-- Postgres only (src/capabilities/__tests__/oem-source-bytes.integration.test.ts).
--
-- The stored copy of a PUBLIC manufacturer manual, written by the trusted OEM crawler
-- (mira-crawler ManufacturerCrawler, oem_trusted) at ingest, in the SAME transaction as the
-- knowledge_entries chunks indexed from those bytes. So the copy is always the indexed edition.
-- The crawler replaces a row only when the vendor's file changed (content_sha256 differs); the
-- vendor's etag / last_modified let the nightly crawl ask "has this changed?" without
-- downloading. The Hub only reads it; it never contacts a vendor.
--
-- Shared, not tenant-scoped, and no RLS: it only ever holds bytes of publicly downloadable
-- vendor documents, keyed by their URL. The only Hub reader is GET /api/oem-sources/{entryId},
-- which resolves the URL from a non-private knowledge_entries row on the server; nothing a
-- client sends is looked up here. A customer upload never lands in this table (those are
-- is_private = true and served by /api/namespace/files/).
BEGIN;

CREATE TABLE IF NOT EXISTS oem_source_documents (
  url_sha256     TEXT PRIMARY KEY,          -- sha256 (hex) of the exact source_url
  source_url     TEXT NOT NULL UNIQUE,
  content        BYTEA NOT NULL,            -- the PDF bytes the chunks were indexed from
  content_sha256 TEXT NOT NULL,             -- sha256 of content; "changed or not" is decided here
  byte_length    BIGINT NOT NULL,
  etag           TEXT,                      -- vendor validators for a conditional GET
  last_modified  TEXT,
  fetched_at     TIMESTAMPTZ NOT NULL DEFAULT now(),  -- when this edition was read in
  checked_at     TIMESTAMPTZ NOT NULL DEFAULT now()   -- last time the vendor was asked
);

GRANT SELECT ON oem_source_documents TO factorylm_app;

COMMIT;
