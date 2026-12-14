-- Migration 124: durable Neon Postgres rate limiting and daily usage metering
-- for FactoryLM Partner API v1 (/api/v1/{faults,specs,crosswalk,mcp}).
--
-- WHY (Gate 0A PR 4 — zero-Redis durable metering)
-- Production does not run Redis. Partner API v1 previously enforced its 60/min
-- burst window and 50/day (trial) or 1,000/day (paid) quotas in volatile
-- process memory (`mira-hub/src/lib/ip-rate-limit.ts`), which reset on every
-- container restart, could not coordinate across replicas, never persisted
-- daily usage accounting, and never updated `i3x_api_keys.last_used_at`.
--
-- This migration adds two compact, indexed operational tables in Neon Postgres:
--   1. `partner_api_rate_windows` — fixed UTC minute burst counters keyed by
--      `(bucket_key, window_kind, window_start)`, indexed on `(window_start)`
--      for lightweight periodic pruning of expired windows.
--   2. `partner_api_usage_daily` — durable UTC daily usage and quota counters
--      keyed by `(tenant_id, key_hash, usage_date)`, indexed on `(usage_date)`
--      for usage reporting and retention queries.
--
-- TENANT FAMILY & RLS NOTE:
-- Matches `054_i3x_api_keys.sql` and `103_manual_search_quota.sql`
-- (`.claude/rules/mira-hub-migrations.md` §1 & §3):
--   - `tenant_id` is UUID (matching `i3x_api_keys.tenant_id`).
--   - `key_hash` stores ONLY the lowercase SHA-256 hex digest of the bearer
--     key (never plaintext credentials, never query text, never tenant content).
--   - Accessed exclusively by the owner pool in
--     `mira-hub/src/lib/partner-api/metering.ts` during key authentication
--     before any tenant RLS session context exists. Do NOT enable RLS and do
--     NOT GRANT to `factorylm_app` so tenant-scoped sessions cannot read or
--     tamper with rate-limit or usage counters.
--
-- Compatibility:
-- - Strictly `expand`: additive new tables only; older Hub builds ignore them.
-- - Idempotent, additive-only, single transaction, bounded lock_timeout.
-- Rollback (older code ignores the new tables):
-- ROLLBACK-BEGIN
--   BEGIN;
--   DROP TABLE IF EXISTS partner_api_usage_daily;
--   DROP TABLE IF EXISTS partner_api_rate_windows;
--   COMMIT;
-- ROLLBACK-END

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS partner_api_rate_windows (
  bucket_key    TEXT NOT NULL,
  window_kind   TEXT NOT NULL,
  window_start  TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket_key, window_kind, window_start)
);

CREATE INDEX IF NOT EXISTS idx_partner_api_rate_windows_window_start
  ON partner_api_rate_windows (window_start);

CREATE TABLE IF NOT EXISTS partner_api_usage_daily (
  tenant_id     UUID NOT NULL,
  key_hash      TEXT NOT NULL,
  usage_date    DATE NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key_hash, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_partner_api_usage_daily_usage_date
  ON partner_api_usage_daily (usage_date);

COMMENT ON TABLE partner_api_rate_windows IS
  'Durable fixed-window burst rate-limit counters for Partner API v1 (owner-pool only; pruned after 1h).';

COMMENT ON TABLE partner_api_usage_daily IS
  'Durable UTC daily request counters and quota truth for Partner API v1 keyed by (tenant_id, sha256 key_hash, usage_date).';

COMMIT;
