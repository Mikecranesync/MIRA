-- Migration 123: Shared read-only OEM technical bulletins, recalls, and
-- ICS security/firmware advisories (Lane 2 / PR 5C-1).
--
-- WHY (FactoryLM Equipment Intelligence & Live Technical Bulletins):
-- Stores official, zero-login government and manufacturer advisories
-- (CISA ICS-CERT, Siemens ProductCERT CSAF/Atom, Schneider CSAF, CPSC
-- industrial recalls, Rockwell/ABB public advisories) matched by canonical
-- equipment slug. Classified strictly as `update_advisory_only` per
-- docs/drive-commander/runbook-rss-product-update-adapter.md: bulletins NEVER
-- auto-modify verified OEM manual packs; they surface as timestamped
-- "Official Source Advisory" banners across factorylm.com, MIRA Hub, and
-- mira-mcp (fail-open on 42P01).
--
-- TENANCY NOTE: Shared public reference catalog (no tenant_id, no customer
-- data, no RLS required). Read-only GRANT SELECT to factorylm_app so Hub/web
-- runtime queries work under SET LOCAL ROLE factorylm_app; writes happen only
-- from the out-of-band CHARLIE poller role.
--
-- Idempotent, additive-only (expand), single transaction, bounded lock_timeout.
-- Rollback (old code ignores the new table; consumers fail-open on 42P01):
-- ROLLBACK-BEGIN
--   BEGIN;
--   DROP INDEX IF EXISTS idx_oem_bulletins_pub;
--   DROP INDEX IF EXISTS idx_oem_bulletins_slugs;
--   DROP TABLE IF EXISTS oem_bulletins;
--   COMMIT;
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS oem_bulletins (
    bulletin_id    TEXT PRIMARY KEY,
    source_feed    TEXT NOT NULL,
    external_id    TEXT NOT NULL,
    advisory_type  TEXT NOT NULL,
    severity       TEXT NOT NULL DEFAULT 'info',
    manufacturer   TEXT NOT NULL,
    matched_slugs  TEXT[] NOT NULL DEFAULT '{}',
    title          TEXT NOT NULL,
    summary        TEXT NOT NULL,
    official_url   TEXT NOT NULL,
    published_at   TIMESTAMPTZ NOT NULL,
    fetched_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_active      BOOLEAN NOT NULL DEFAULT TRUE
);

DO $$ BEGIN
  ALTER TABLE oem_bulletins
    ADD CONSTRAINT oem_bulletins_advisory_type_chk
      CHECK (advisory_type IN ('recall', 'safety_bulletin', 'firmware_advisory', 'security_advisory'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE oem_bulletins
    ADD CONSTRAINT oem_bulletins_severity_chk
      CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE oem_bulletins
    ADD CONSTRAINT oem_bulletins_https_url_chk
      CHECK (official_url LIKE 'https://%');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_oem_bulletins_slugs
    ON oem_bulletins USING GIN (matched_slugs);

CREATE INDEX IF NOT EXISTS idx_oem_bulletins_pub
    ON oem_bulletins (published_at DESC)
    WHERE is_active;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'factorylm_app') THEN
    GRANT SELECT ON oem_bulletins TO factorylm_app;
  END IF;
END $$;

COMMIT;
