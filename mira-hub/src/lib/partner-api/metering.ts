import type { QueryResultRow } from "pg";
import pool from "@/lib/db";
import { consumeRateLimit, peekRateLimit } from "@/lib/ip-rate-limit";

export const PARTNER_MINUTE_LIMIT = 60;
export const PARTNER_MINUTE_WINDOW_MS = 60_000;
export const PARTNER_TRIAL_DAILY_LIMIT = 50;
export const PARTNER_PAID_DAILY_LIMIT = 1_000;
export const PARTNER_DAILY_WINDOW_MS = 24 * 60 * 60 * 1_000;
export const PARTNER_MINUTE_WINDOW_KIND = "minute";

/** Minimum elapsed seconds between `i3x_api_keys.last_used_at` updates per key. */
export const LAST_USED_THROTTLE_SECONDS = 60;

/** Retention horizon for `partner_api_rate_windows` rows (1 hour). */
export const RATE_WINDOW_RETENTION_SECONDS = 3_600;

/** Minimum elapsed milliseconds between opportunistic cleanup sweeps per process. */
export const OPPORTUNISTIC_PRUNE_INTERVAL_MS = 10 * 60 * 1_000;

const MAX_TOUCH_CACHE_ENTRIES = 5_000;

export interface MeteringQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
}

export interface PartnerMeteringInput {
  tenantId: string;
  keyHash: string;
  minuteLimit?: number;
  dailyLimit: number;
}

export interface PartnerMeteringOptions {
  /**
   * Optional Postgres queryable override.
   * - Omit (`undefined`): uses `@/lib/db` owner pool when `NEON_DATABASE_URL` or
   *   `DATABASE_URL` is configured, falling back to in-memory `consumeRateLimit`
   *   when unconfigured or on DB error.
   * - `null`: forces in-memory `consumeRateLimit` directly.
   * - `MeteringQueryable`: executes durable SQL against the injected DB (with
   *   in-memory fallback + warning on DB error).
   */
  db?: MeteringQueryable | null;
  /** Optional UTC epoch ms override (primarily for deterministic testing). */
  nowMs?: number;
  /** Whether to update `i3x_api_keys.last_used_at` (throttled to 60s; default true). */
  touchLastUsed?: boolean;
  /** Whether opportunistic 1-hour window pruning may run (default true). */
  opportunisticPrune?: boolean;
  /**
   * Explicit degraded-mode policy when durable Postgres fails:
   * - `"fail_closed"`: reject with `reason: "metering_unavailable"` (HTTP 503) so
   *   exhausted durable limits can never be bypassed during an outage.
   * - `"memory_fallback"` (default for direct callers): fall back to in-memory
   *   throttling while still honoring any key already observed as daily-exhausted
   *   today on Postgres.
   */
  degradedPolicy?: "fail_closed" | "memory_fallback";
}

export interface PartnerMeteringResult {
  allowed: boolean;
  reason: "ok" | "rate_limited" | "daily_quota_exceeded" | "metering_unavailable";
  source: "postgres" | "memory_fallback" | "postgres_unavailable";
  minuteLimit: number;
  minuteCount: number;
  minuteRemaining: number;
  dailyLimit: number;
  dailyCount: number;
  dailyRemaining: number;
  retryAfterSeconds: number | null;
}

/**
 * Atomic CTE enforcing BOTH:
 *   1. Per-minute UTC burst window in `partner_api_rate_windows`
 *   2. Daily UTC quota & usage accounting in `partner_api_usage_daily`
 *
 * Atomicity & concurrency properties:
 * - When executed via `consumePartnerQuota` against a transaction-capable
 *   Postgres pool (`connect()`), the caller acquires
 *   `pg_advisory_xact_lock(hashtextextended(tenant_id || ':' || key_hash, 0))`
 *   in a separate statement inside the SAME `BEGIN ... COMMIT` transaction
 *   BEFORE running this CTE. Under PostgreSQL READ COMMITTED, acquiring the
 *   advisory lock in a preceding statement forces this CTE to take a fresh
 *   post-lock MVCC snapshot of `existing_daily` and `existing_minute`, so
 *   concurrent daily-cap rejections NEVER increment the minute burst counter.
 * - `daily_upsert` runs ONLY when `minute_upsert` succeeded (`EXISTS (SELECT 1 FROM minute_upsert)`),
 *   so requests rejected by the per-minute burst limit NEVER charge `partner_api_usage_daily`.
 * - When daily quota is already exhausted (`existing_daily >= daily_limit`), neither
 *   counter is incremented.
 */
export const PARTNER_QUOTA_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))";

export const CONSUME_PARTNER_QUOTA_SQL = `
WITH
  params AS (
    SELECT
      $1::uuid AS tenant_id,
      $2::text AS key_hash,
      $3::text AS bucket_key,
      $4::text AS window_kind,
      COALESCE($5::timestamptz, now()) AS effective_now,
      $6::integer AS minute_limit,
      $7::integer AS daily_limit
  ),
  bounds AS (
    SELECT
      p.tenant_id,
      p.key_hash,
      p.bucket_key,
      p.window_kind,
      p.effective_now,
      p.minute_limit,
      p.daily_limit,
      (date_trunc('minute', p.effective_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS minute_start,
      (p.effective_now AT TIME ZONE 'UTC')::date AS usage_date
    FROM params p
  ),
  existing_daily AS MATERIALIZED (
    SELECT d.request_count
    FROM partner_api_usage_daily d
    JOIN bounds b
      ON d.tenant_id = b.tenant_id
     AND d.key_hash = b.key_hash
     AND d.usage_date = b.usage_date
  ),
  existing_minute AS MATERIALIZED (
    SELECT w.request_count
    FROM partner_api_rate_windows w
    JOIN bounds b
      ON w.bucket_key = b.bucket_key
     AND w.window_kind = b.window_kind
     AND w.window_start = b.minute_start
  ),
  minute_upsert AS (
    INSERT INTO partner_api_rate_windows (
      bucket_key, window_kind, window_start, request_count, updated_at
    )
    SELECT b.bucket_key, b.window_kind, b.minute_start, 1, b.effective_now
    FROM bounds b
    WHERE b.minute_limit > 0
      AND b.daily_limit > 0
      AND COALESCE((SELECT request_count FROM existing_daily), 0) < b.daily_limit
    ON CONFLICT (bucket_key, window_kind, window_start)
    DO UPDATE
      SET request_count = partner_api_rate_windows.request_count + 1,
          updated_at = EXCLUDED.updated_at
      WHERE partner_api_rate_windows.request_count < (SELECT minute_limit FROM bounds)
    RETURNING request_count
  ),
  daily_upsert AS (
    INSERT INTO partner_api_usage_daily (
      tenant_id, key_hash, usage_date, request_count, updated_at
    )
    SELECT b.tenant_id, b.key_hash, b.usage_date, 1, b.effective_now
    FROM bounds b
    WHERE EXISTS (SELECT 1 FROM minute_upsert)
    ON CONFLICT (tenant_id, key_hash, usage_date)
    DO UPDATE
      SET request_count = partner_api_usage_daily.request_count + 1,
          updated_at = EXCLUDED.updated_at
      WHERE partner_api_usage_daily.request_count < (SELECT daily_limit FROM bounds)
    RETURNING request_count
  )
SELECT
  EXISTS (SELECT 1 FROM daily_upsert) AS allowed,
  (
    COALESCE((SELECT request_count FROM existing_daily), 0) >= b.daily_limit
    OR (
      EXISTS (SELECT 1 FROM minute_upsert)
      AND NOT EXISTS (SELECT 1 FROM daily_upsert)
    )
  ) AS daily_exceeded,
  (
    COALESCE((SELECT request_count FROM existing_daily), 0) < b.daily_limit
    AND NOT EXISTS (SELECT 1 FROM minute_upsert)
  ) AS minute_exceeded,
  (CASE
    WHEN EXISTS (SELECT 1 FROM minute_upsert)
      THEN (SELECT request_count FROM minute_upsert)
    WHEN COALESCE((SELECT request_count FROM existing_daily), 0) < b.daily_limit
      THEN GREATEST(COALESCE((SELECT request_count FROM existing_minute), 0), b.minute_limit)
    ELSE COALESCE((SELECT request_count FROM existing_minute), 0)
  END)::integer AS minute_count,
  (CASE
    WHEN EXISTS (SELECT 1 FROM daily_upsert)
      THEN (SELECT request_count FROM daily_upsert)
    WHEN COALESCE((SELECT request_count FROM existing_daily), 0) >= b.daily_limit
      OR (EXISTS (SELECT 1 FROM minute_upsert) AND NOT EXISTS (SELECT 1 FROM daily_upsert))
      THEN GREATEST(COALESCE((SELECT request_count FROM existing_daily), 0), b.daily_limit)
    ELSE COALESCE((SELECT request_count FROM existing_daily), 0)
  END)::integer AS daily_count,
  GREATEST(
    1,
    CEIL(EXTRACT(EPOCH FROM ((b.minute_start + interval '1 minute') - b.effective_now)))
  )::integer AS minute_retry_after_seconds,
  GREATEST(
    1,
    CEIL(EXTRACT(EPOCH FROM (((b.usage_date + 1)::timestamp AT TIME ZONE 'UTC') - b.effective_now)))
  )::integer AS daily_retry_after_seconds
FROM bounds b
`.trim();

/**
 * Throttled update of `i3x_api_keys.last_used_at`: skips heap writes when the
 * key was already stamped within the last `$3` seconds (default 60s), avoiding
 * unnecessary MVCC row churn under burst traffic.
 */
export const TOUCH_PARTNER_KEY_LAST_USED_SQL = `
UPDATE i3x_api_keys
   SET last_used_at = COALESCE($2::timestamptz, now())
 WHERE key_hash = $1
   AND enabled = true
   AND (
     last_used_at IS NULL
     OR last_used_at < COALESCE($2::timestamptz, now()) - make_interval(secs => $3)
   )
`.trim();

/**
 * Lightweight cleanup of expired `partner_api_rate_windows` rows older than
 * `$2` seconds (default 3,600s = 1 hour), backed by
 * `idx_partner_api_rate_windows_window_start`.
 */
export const PRUNE_EXPIRED_RATE_WINDOWS_SQL = `
DELETE FROM partner_api_rate_windows
 WHERE window_start < COALESCE($1::timestamptz, now()) - make_interval(secs => $2)
`.trim();

type RawConsumeRow = {
  allowed?: unknown;
  daily_exceeded?: unknown;
  minute_exceeded?: unknown;
  minute_count?: unknown;
  daily_count?: unknown;
  minute_retry_after_seconds?: unknown;
  daily_retry_after_seconds?: unknown;
};

const lastKeyTouchByHash = new Map<string, number>();
const exhaustedDailyKeysByUtcDate = new Map<string, string>();
let lastOpportunisticPruneAtMs = 0;

/** Reset in-process debounce timers (test helper for restart simulation). */
export function resetMeteringProcessStateForTests(): void {
  lastKeyTouchByHash.clear();
  exhaustedDailyKeysByUtcDate.clear();
  lastOpportunisticPruneAtMs = 0;
}

/** True when a Postgres connection string is configured in the environment. */
export function isPostgresMeteringConfigured(): boolean {
  return Boolean(
    process.env.NEON_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim(),
  );
}

function safeErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const raw = (error as { code?: unknown }).code;
    if (typeof raw === "string" && /^[A-Z0-9_]{2,32}$/i.test(raw)) {
      return raw;
    }
  }
  return "unknown";
}

function logMeteringWarning(message: string): void {
  try {
    console.warn(message);
  } catch {
    // Next.js 16 server test harnesses can patch console.warn with an
    // AsyncLocalStorage wrapper that throws outside a request store; never let
    // operator warning logging abort fallback metering.
  }
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseConsumeRow(
  row: RawConsumeRow | undefined,
  minuteLimit: number,
  dailyLimit: number,
): PartnerMeteringResult | null {
  if (!row || typeof row !== "object") return null;
  if (
    typeof row.allowed !== "boolean" ||
    typeof row.daily_exceeded !== "boolean" ||
    typeof row.minute_exceeded !== "boolean"
  ) {
    return null;
  }

  const minuteCount = parseNonNegativeInt(row.minute_count);
  const dailyCount = parseNonNegativeInt(row.daily_count);
  const minuteRetryAfter = parseNonNegativeInt(row.minute_retry_after_seconds);
  const dailyRetryAfter = parseNonNegativeInt(row.daily_retry_after_seconds);

  if (
    minuteCount === null ||
    dailyCount === null ||
    minuteRetryAfter === null ||
    dailyRetryAfter === null
  ) {
    return null;
  }

  const minuteRemaining = Math.max(0, minuteLimit - minuteCount);
  const dailyRemaining = Math.max(0, dailyLimit - dailyCount);

  if (!row.allowed) {
    if (row.daily_exceeded) {
      return {
        allowed: false,
        reason: "daily_quota_exceeded",
        source: "postgres",
        minuteLimit,
        minuteCount,
        minuteRemaining,
        dailyLimit,
        dailyCount,
        dailyRemaining: 0,
        retryAfterSeconds: Math.max(1, dailyRetryAfter),
      };
    }

    return {
      allowed: false,
      reason: "rate_limited",
      source: "postgres",
      minuteLimit,
      minuteCount,
      minuteRemaining: 0,
      dailyLimit,
      dailyCount,
      dailyRemaining,
      retryAfterSeconds: Math.max(1, minuteRetryAfter),
    };
  }

  return {
    allowed: true,
    reason: "ok",
    source: "postgres",
    minuteLimit,
    minuteCount,
    minuteRemaining,
    dailyLimit,
    dailyCount,
    dailyRemaining,
    retryAfterSeconds: null,
  };
}

function consumeInMemoryFallback(
  input: PartnerMeteringInput,
  minuteLimit: number,
): PartnerMeteringResult {
  const bucketKey = `${input.tenantId}:${input.keyHash}`;
  const dailyBucket = "factorylm-partner-v1-daily";
  const minuteBucket = "factorylm-partner-v1";

  // 1. Check daily quota read-only first so already-exhausted daily keys never
  //    consume minute burst slots (matching Postgres `existing_daily < daily_limit`).
  const existingDaily = peekRateLimit(
    dailyBucket,
    bucketKey,
    input.dailyLimit,
    PARTNER_DAILY_WINDOW_MS,
  );
  if (existingDaily.retryAfterSeconds !== null) {
    const existingMinute = peekRateLimit(
      minuteBucket,
      bucketKey,
      minuteLimit,
      PARTNER_MINUTE_WINDOW_MS,
    );
    return {
      allowed: false,
      reason: "daily_quota_exceeded",
      source: "memory_fallback",
      minuteLimit,
      minuteCount: Math.max(0, minuteLimit - existingMinute.remaining),
      minuteRemaining: existingMinute.remaining,
      dailyLimit: input.dailyLimit,
      dailyCount: Math.max(0, input.dailyLimit - existingDaily.remaining),
      dailyRemaining: 0,
      retryAfterSeconds: existingDaily.retryAfterSeconds,
    };
  }

  // 2. Enforce and consume minute burst limit BEFORE debiting the daily bucket
  //    (matching Postgres `CONSUME_PARTNER_QUOTA_SQL` CTE semantics) so minute-burst
  //    429 rejections never charge the daily quota bucket during DB outage fallback.
  const minuteQuota = consumeRateLimit(
    minuteBucket,
    bucketKey,
    minuteLimit,
    PARTNER_MINUTE_WINDOW_MS,
  );
  const minuteCount = Math.max(0, minuteLimit - minuteQuota.remaining);

  if (minuteQuota.retryAfterSeconds !== null) {
    const dailyCount = Math.max(0, input.dailyLimit - existingDaily.remaining);
    return {
      allowed: false,
      reason: "rate_limited",
      source: "memory_fallback",
      minuteLimit,
      minuteCount,
      minuteRemaining: minuteQuota.remaining,
      dailyLimit: input.dailyLimit,
      dailyCount,
      dailyRemaining: existingDaily.remaining,
      retryAfterSeconds: minuteQuota.retryAfterSeconds,
    };
  }

  // 3. Minute burst allowed -> now debit the daily quota bucket.
  const dailyQuota = consumeRateLimit(
    dailyBucket,
    bucketKey,
    input.dailyLimit,
    PARTNER_DAILY_WINDOW_MS,
  );
  const dailyCount = Math.max(0, input.dailyLimit - dailyQuota.remaining);

  if (dailyQuota.retryAfterSeconds !== null) {
    return {
      allowed: false,
      reason: "daily_quota_exceeded",
      source: "memory_fallback",
      minuteLimit,
      minuteCount,
      minuteRemaining: minuteQuota.remaining,
      dailyLimit: input.dailyLimit,
      dailyCount,
      dailyRemaining: dailyQuota.remaining,
      retryAfterSeconds: dailyQuota.retryAfterSeconds,
    };
  }

  return {
    allowed: true,
    reason: "ok",
    source: "memory_fallback",
    minuteLimit,
    minuteCount,
    minuteRemaining: minuteQuota.remaining,
    dailyLimit: input.dailyLimit,
    dailyCount,
    dailyRemaining: dailyQuota.remaining,
    retryAfterSeconds: null,
  };
}

function recordKeyTouchTimestamp(keyHash: string, nowMs: number): void {
  if (lastKeyTouchByHash.size >= MAX_TOUCH_CACHE_ENTRIES) {
    const cutoff = nowMs - LAST_USED_THROTTLE_SECONDS * 1_000;
    for (const [k, ts] of lastKeyTouchByHash) {
      if (ts <= cutoff) lastKeyTouchByHash.delete(k);
    }
    if (lastKeyTouchByHash.size >= MAX_TOUCH_CACHE_ENTRIES) {
      lastKeyTouchByHash.clear();
    }
  }
  lastKeyTouchByHash.set(keyHash, nowMs);
}

/**
 * Stamp `i3x_api_keys.last_used_at` via conditional SQL (no-op if updated
 * within `throttleSeconds`, default 60s). Returns `true` if a row was updated.
 */
export async function touchPartnerKeyLastUsed(
  keyHash: string,
  options: {
    db?: MeteringQueryable;
    nowMs?: number;
    throttleSeconds?: number;
  } = {},
): Promise<boolean> {
  const db = options.db ?? pool;
  const nowIso =
    options.nowMs !== undefined ? new Date(options.nowMs).toISOString() : null;
  const throttleSeconds = options.throttleSeconds ?? LAST_USED_THROTTLE_SECONDS;

  const result = await db.query(TOUCH_PARTNER_KEY_LAST_USED_SQL, [
    keyHash,
    nowIso,
    throttleSeconds,
  ]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * Prune expired rows from `partner_api_rate_windows` older than
 * `retentionSeconds` (default 1 hour). Returns the number of deleted rows.
 */
export async function pruneExpiredRateWindows(
  options: {
    db?: MeteringQueryable;
    retentionSeconds?: number;
    nowMs?: number;
  } = {},
): Promise<number> {
  const db = options.db ?? pool;
  const nowIso =
    options.nowMs !== undefined ? new Date(options.nowMs).toISOString() : null;
  const retentionSeconds =
    options.retentionSeconds ?? RATE_WINDOW_RETENTION_SECONDS;

  const result = await db.query(PRUNE_EXPIRED_RATE_WINDOWS_SQL, [
    nowIso,
    retentionSeconds,
  ]);
  return result.rowCount ?? 0;
}

async function maybeTouchPartnerKeyLastUsed(
  db: MeteringQueryable,
  keyHash: string,
  nowMs: number,
  explicitNowMs: number | undefined,
): Promise<void> {
  const prev = lastKeyTouchByHash.get(keyHash);
  const windowMs = LAST_USED_THROTTLE_SECONDS * 1_000;
  if (prev !== undefined && nowMs >= prev && nowMs - prev < windowMs) {
    return;
  }

  try {
    await touchPartnerKeyLastUsed(keyHash, { db, nowMs: explicitNowMs });
    recordKeyTouchTimestamp(keyHash, nowMs);
  } catch (error) {
    logMeteringWarning(
      `[partner-api/metering] failed to update i3x_api_keys.last_used_at (code=${safeErrorCode(error)})`,
    );
  }
}

async function maybePruneExpiredRateWindows(
  db: MeteringQueryable,
  nowMs: number,
  explicitNowMs: number | undefined,
): Promise<void> {
  if (
    lastOpportunisticPruneAtMs > 0 &&
    nowMs >= lastOpportunisticPruneAtMs &&
    nowMs - lastOpportunisticPruneAtMs < OPPORTUNISTIC_PRUNE_INTERVAL_MS
  ) {
    return;
  }

  lastOpportunisticPruneAtMs = nowMs;
  try {
    await pruneExpiredRateWindows({ db, nowMs: explicitNowMs });
  } catch (error) {
    logMeteringWarning(
      `[partner-api/metering] opportunistic partner_api_rate_windows prune failed (code=${safeErrorCode(error)})`,
    );
  }
}

/**
 * Atomically enforce Partner API v1 per-minute burst limit and UTC daily quota
 * in Neon Postgres, record daily usage in `partner_api_usage_daily`, stamp
 * `i3x_api_keys.last_used_at` (throttled to 60s), and opportunistically prune
 * rate windows older than 1 hour.
 *
 * Resilience:
 * - When Postgres is not configured (`NEON_DATABASE_URL` / `DATABASE_URL` unset
 *   and no `db` injected), enforces quotas via in-memory `consumeRateLimit`.
 * - When Postgres IS configured (or `db` injected) and a DB error occurs, logs
 *   a secret-free operator warning and falls back to in-memory `consumeRateLimit`
 *   so requests are NEVER allowed unthrottled.
 */
export async function consumePartnerQuota(
  input: PartnerMeteringInput,
  options: PartnerMeteringOptions = {},
): Promise<PartnerMeteringResult> {
  const minuteLimit = input.minuteLimit ?? PARTNER_MINUTE_LIMIT;
  const dailyLimit = input.dailyLimit;

  const db =
    options.db !== undefined
      ? options.db
      : isPostgresMeteringConfigured()
        ? pool
        : null;

  if (!db) {
    if (options.degradedPolicy === "fail_closed") {
      logMeteringWarning(
        "[partner-api/metering] durable Postgres metering unconfigured; failing closed (503)",
      );
      return {
        allowed: false,
        reason: "metering_unavailable",
        source: "postgres_unavailable",
        minuteLimit,
        minuteCount: 0,
        minuteRemaining: 0,
        dailyLimit,
        dailyCount: 0,
        dailyRemaining: 0,
        retryAfterSeconds: 5,
      };
    }
    return consumeInMemoryFallback(input, minuteLimit);
  }

  const bucketKey = `${input.tenantId}:${input.keyHash}`;
  const nowMs = options.nowMs ?? Date.now();
  const utcDay = new Date(nowMs).toISOString().slice(0, 10);
  const nowIso =
    options.nowMs !== undefined ? new Date(nowMs).toISOString() : null;

  try {
    const queryParams = [
      input.tenantId,
      input.keyHash,
      bucketKey,
      PARTNER_MINUTE_WINDOW_KIND,
      nowIso,
      minuteLimit,
      dailyLimit,
    ];
    let rows: RawConsumeRow[];
    const maybePool = db as MeteringQueryable & {
      connect?: () => Promise<MeteringQueryable & { release: () => void }>;
    };
    if (typeof maybePool.connect === "function") {
      const client = await maybePool.connect();
      try {
        await client.query("BEGIN");
        await client.query(PARTNER_QUOTA_LOCK_SQL, [
          input.tenantId,
          input.keyHash,
        ]);
        const result = await client.query<RawConsumeRow>(
          CONSUME_PARTNER_QUOTA_SQL,
          queryParams,
        );
        await client.query("COMMIT");
        rows = result.rows;
      } catch (txError) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Best-effort rollback on connection error.
        }
        throw txError;
      } finally {
        client.release();
      }
    } else {
      const result = await db.query<RawConsumeRow>(
        CONSUME_PARTNER_QUOTA_SQL,
        queryParams,
      );
      rows = result.rows;
    }

    const parsed = parseConsumeRow(rows[0], minuteLimit, dailyLimit);
    if (!parsed) {
      const invalidErr = Object.assign(
        new Error("Unexpected partner metering row shape"),
        { code: "INVALID_RESULT" },
      );
      throw invalidErr;
    }

    if (parsed.reason === "daily_quota_exceeded" || parsed.dailyRemaining === 0) {
      for (const [k, day] of exhaustedDailyKeysByUtcDate) {
        if (day !== utcDay) exhaustedDailyKeysByUtcDate.delete(k);
      }
      exhaustedDailyKeysByUtcDate.set(bucketKey, utcDay);
    }

    if (options.touchLastUsed !== false) {
      await maybeTouchPartnerKeyLastUsed(db, input.keyHash, nowMs, options.nowMs);
    }

    if (options.opportunisticPrune !== false) {
      await maybePruneExpiredRateWindows(db, nowMs, options.nowMs);
    }

    return parsed;
  } catch (error) {
    if (options.degradedPolicy === "fail_closed") {
      logMeteringWarning(
        `[partner-api/metering] durable Postgres metering unavailable (code=${safeErrorCode(error)}); failing closed (503)`,
      );
      return {
        allowed: false,
        reason: "metering_unavailable",
        source: "postgres_unavailable",
        minuteLimit,
        minuteCount: 0,
        minuteRemaining: 0,
        dailyLimit,
        dailyCount: 0,
        dailyRemaining: 0,
        retryAfterSeconds: 5,
      };
    }

    // Even under memory_fallback, NEVER allow a key already confirmed daily-exhausted
    // today on durable Postgres.
    if (exhaustedDailyKeysByUtcDate.get(bucketKey) === utcDay) {
      logMeteringWarning(
        `[partner-api/metering] durable Postgres metering unavailable (code=${safeErrorCode(error)}); key already exhausted today — denying`,
      );
      return {
        allowed: false,
        reason: "daily_quota_exceeded",
        source: "memory_fallback",
        minuteLimit,
        minuteCount: 0,
        minuteRemaining: 0,
        dailyLimit,
        dailyCount: dailyLimit,
        dailyRemaining: 0,
        retryAfterSeconds: 60,
      };
    }

    logMeteringWarning(
      `[partner-api/metering] durable Postgres metering unavailable (code=${safeErrorCode(error)}); falling back to in-memory rate limit`,
    );
    return consumeInMemoryFallback(input, minuteLimit);
  }
}
