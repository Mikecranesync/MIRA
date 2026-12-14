import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { QueryResultRow } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashKey } from "@/lib/i3x/auth";
import {
  CONSUME_PARTNER_QUOTA_SQL,
  LAST_USED_THROTTLE_SECONDS,
  OPPORTUNISTIC_PRUNE_INTERVAL_MS,
  PARTNER_MINUTE_LIMIT,
  PARTNER_PAID_DAILY_LIMIT,
  PARTNER_TRIAL_DAILY_LIMIT,
  PRUNE_EXPIRED_RATE_WINDOWS_SQL,
  RATE_WINDOW_RETENTION_SECONDS,
  TOUCH_PARTNER_KEY_LAST_USED_SQL,
  consumePartnerQuota,
  pruneExpiredRateWindows,
  resetMeteringProcessStateForTests,
  touchPartnerKeyLastUsed,
  type MeteringQueryable,
} from "@/lib/partner-api/metering";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

const TRIAL_KEY = "flm_pk_metering_trial_key";
const PAID_KEY = "flm_pk_metering_paid_key";
const OTHER_KEY = "flm_pk_metering_other_key";

interface ApiKeyRow {
  tenant_id: string;
  key_hash: string;
  label: string;
  enabled: boolean;
  last_used_at: string | null;
}

/**
 * In-memory Postgres simulator mirroring Migration 054 (`i3x_api_keys`) and
 * Migration 124 (`partner_api_rate_windows`, `partner_api_usage_daily`) with
 * the exact atomic CTE semantics of `CONSUME_PARTNER_QUOTA_SQL`,
 * `TOUCH_PARTNER_KEY_LAST_USED_SQL`, and `PRUNE_EXPIRED_RATE_WINDOWS_SQL`.
 */
class FakePostgresMeteringStore implements MeteringQueryable {
  readonly rateWindows = new Map<
    string,
    {
      bucket_key: string;
      window_kind: string;
      window_start_ms: number;
      request_count: number;
      updated_at_ms: number;
    }
  >();

  readonly usageDaily = new Map<
    string,
    {
      tenant_id: string;
      key_hash: string;
      usage_date: string;
      request_count: number;
      updated_at_ms: number;
    }
  >();

  readonly apiKeys = new Map<string, ApiKeyRow>();
  readonly queryLog: Array<{ sql: string; params: unknown[] }> = [];

  seedKey(row: ApiKeyRow): void {
    this.apiKeys.set(row.key_hash, { ...row });
  }

  getDailyCount(tenantId: string, keyHash: string, usageDate: string): number {
    return this.usageDaily.get(`${tenantId}|${keyHash}|${usageDate}`)?.request_count ?? 0;
  }

  getMinuteCount(bucketKey: string, windowKind: string, windowStartMs: number): number {
    return this.rateWindows.get(`${bucketKey}|${windowKind}|${windowStartMs}`)?.request_count ?? 0;
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: T[]; rowCount?: number | null }> {
    this.queryLog.push({ sql, params });

    if (sql.includes("FROM i3x_api_keys")) {
      const [keyHash] = params as [string];
      const row = this.apiKeys.get(keyHash);
      if (row && row.enabled) {
        return {
          rows: [
            {
              tenant_id: row.tenant_id,
              enabled: row.enabled,
              label: row.label,
            } as unknown as T,
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql === CONSUME_PARTNER_QUOTA_SQL) {
      const [
        tenantId,
        keyHash,
        bucketKey,
        windowKind,
        nowIso,
        minuteLimit,
        dailyLimit,
      ] = params as [string, string, string, string, string | null, number, number];

      const effectiveNowMs = nowIso ? Date.parse(nowIso) : Date.now();
      const minuteStartMs = Math.floor(effectiveNowMs / 60_000) * 60_000;
      const usageDate = new Date(effectiveNowMs).toISOString().slice(0, 10);
      const nextMidnightMs = Date.parse(`${usageDate}T00:00:00.000Z`) + 24 * 60 * 60 * 1_000;
      const minuteRetryAfterSeconds = Math.max(
        1,
        Math.ceil((minuteStartMs + 60_000 - effectiveNowMs) / 1_000),
      );
      const dailyRetryAfterSeconds = Math.max(
        1,
        Math.ceil((nextMidnightMs - effectiveNowMs) / 1_000),
      );

      const minutePk = `${bucketKey}|${windowKind}|${minuteStartMs}`;
      const dailyPk = `${tenantId}|${keyHash}|${usageDate}`;

      const existingDaily = this.usageDaily.get(dailyPk)?.request_count ?? 0;
      const existingMinute = this.rateWindows.get(minutePk)?.request_count ?? 0;

      let minuteUpsertCount: number | null = null;
      if (minuteLimit > 0 && dailyLimit > 0 && existingDaily < dailyLimit) {
        if (existingMinute < minuteLimit) {
          minuteUpsertCount = existingMinute + 1;
          this.rateWindows.set(minutePk, {
            bucket_key: bucketKey,
            window_kind: windowKind,
            window_start_ms: minuteStartMs,
            request_count: minuteUpsertCount,
            updated_at_ms: effectiveNowMs,
          });
        }
      }

      let dailyUpsertCount: number | null = null;
      if (minuteUpsertCount !== null && existingDaily < dailyLimit) {
        dailyUpsertCount = existingDaily + 1;
        this.usageDaily.set(dailyPk, {
          tenant_id: tenantId,
          key_hash: keyHash,
          usage_date: usageDate,
          request_count: dailyUpsertCount,
          updated_at_ms: effectiveNowMs,
        });
      }

      const allowed = dailyUpsertCount !== null;
      const dailyExceeded =
        existingDaily >= dailyLimit ||
        (minuteUpsertCount !== null && dailyUpsertCount === null);
      const minuteExceeded =
        existingDaily < dailyLimit && minuteUpsertCount === null;

      const minuteCount =
        minuteUpsertCount !== null
          ? minuteUpsertCount
          : existingDaily < dailyLimit
            ? Math.max(existingMinute, minuteLimit)
            : existingMinute;

      const dailyCount =
        dailyUpsertCount !== null
          ? dailyUpsertCount
          : dailyExceeded
            ? Math.max(existingDaily, dailyLimit)
            : existingDaily;

      return {
        rows: [
          {
            allowed,
            daily_exceeded: dailyExceeded,
            minute_exceeded: minuteExceeded,
            minute_count: minuteCount,
            daily_count: dailyCount,
            minute_retry_after_seconds: minuteRetryAfterSeconds,
            daily_retry_after_seconds: dailyRetryAfterSeconds,
          } as unknown as T,
        ],
        rowCount: 1,
      };
    }

    if (sql === TOUCH_PARTNER_KEY_LAST_USED_SQL) {
      const [keyHash, nowIso, throttleSeconds] = params as [
        string,
        string | null,
        number,
      ];
      const effectiveNowMs = nowIso ? Date.parse(nowIso) : Date.now();
      const row = this.apiKeys.get(keyHash);
      if (!row || !row.enabled) {
        return { rows: [], rowCount: 0 };
      }
      const prevMs = row.last_used_at ? Date.parse(row.last_used_at) : null;
      if (prevMs === null || prevMs < effectiveNowMs - throttleSeconds * 1_000) {
        row.last_used_at = new Date(effectiveNowMs).toISOString();
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql === PRUNE_EXPIRED_RATE_WINDOWS_SQL) {
      const [nowIso, retentionSeconds] = params as [string | null, number];
      const effectiveNowMs = nowIso ? Date.parse(nowIso) : Date.now();
      const cutoffMs = effectiveNowMs - retentionSeconds * 1_000;
      let deleted = 0;
      for (const [pk, entry] of this.rateWindows) {
        if (entry.window_start_ms < cutoffMs) {
          this.rateWindows.delete(pk);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    throw new Error(`Unexpected SQL in FakePostgresMeteringStore: ${sql.slice(0, 80)}`);
  }
}

beforeEach(() => {
  resetMeteringProcessStateForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.NEON_DATABASE_URL;
  delete process.env.DATABASE_URL;
});

describe("Durable Neon Postgres Partner API Metering (Migration 124)", () => {
  it("enforces 60/min burst limit without double-charging partner_api_usage_daily and rolls over cleanly", async () => {
    const store = new FakePostgresMeteringStore();
    const paidHash = hashKey(PAID_KEY);
    store.seedKey({
      tenant_id: TENANT_A,
      key_hash: paidHash,
      label: "founding-api-499",
      enabled: true,
      last_used_at: null,
    });

    const baseMs = Date.parse("2026-12-14T15:10:15.000Z"); // 45s left in minute

    for (let i = 1; i <= PARTNER_MINUTE_LIMIT; i += 1) {
      const res = await consumePartnerQuota(
        {
          tenantId: TENANT_A,
          keyHash: paidHash,
          minuteLimit: PARTNER_MINUTE_LIMIT,
          dailyLimit: PARTNER_PAID_DAILY_LIMIT,
        },
        { db: store, nowMs: baseMs, opportunisticPrune: false },
      );

      expect(res.allowed).toBe(true);
      expect(res.reason).toBe("ok");
      expect(res.source).toBe("postgres");
      expect(res.minuteCount).toBe(i);
      expect(res.minuteRemaining).toBe(PARTNER_MINUTE_LIMIT - i);
      expect(res.dailyCount).toBe(i);
      expect(res.dailyRemaining).toBe(PARTNER_PAID_DAILY_LIMIT - i);
      expect(res.retryAfterSeconds).toBeNull();
    }

    // Call 61 in the same UTC minute must be rejected with rate_limited and
    // must NOT increment partner_api_usage_daily beyond 60.
    const burstBlocked = await consumePartnerQuota(
      {
        tenantId: TENANT_A,
        keyHash: paidHash,
        minuteLimit: PARTNER_MINUTE_LIMIT,
        dailyLimit: PARTNER_PAID_DAILY_LIMIT,
      },
      { db: store, nowMs: baseMs, opportunisticPrune: false },
    );

    expect(burstBlocked).toEqual({
      allowed: false,
      reason: "rate_limited",
      source: "postgres",
      minuteLimit: 60,
      minuteCount: 60,
      minuteRemaining: 0,
      dailyLimit: 1_000,
      dailyCount: 60,
      dailyRemaining: 940,
      retryAfterSeconds: 45,
    });
    expect(store.getDailyCount(TENANT_A, paidHash, "2026-12-14")).toBe(60);

    // Next UTC minute (15:11:00Z): minute bucket resets to 1 while daily continues at 61.
    const nextMinMs = Date.parse("2026-12-14T15:11:00.000Z");
    const recovered = await consumePartnerQuota(
      {
        tenantId: TENANT_A,
        keyHash: paidHash,
        minuteLimit: PARTNER_MINUTE_LIMIT,
        dailyLimit: PARTNER_PAID_DAILY_LIMIT,
      },
      { db: store, nowMs: nextMinMs, opportunisticPrune: false },
    );

    expect(recovered.allowed).toBe(true);
    expect(recovered.minuteCount).toBe(1);
    expect(recovered.minuteRemaining).toBe(59);
    expect(recovered.dailyCount).toBe(61);
    expect(recovered.dailyRemaining).toBe(939);
    expect(store.getDailyCount(TENANT_A, paidHash, "2026-12-14")).toBe(61);
  });

  it("enforces Trial (50/day) vs Paid (1,000/day) quotas with strict (tenant_id, key_hash) isolation and UTC midnight reset", async () => {
    const store = new FakePostgresMeteringStore();
    const trialHash = hashKey(TRIAL_KEY);
    const paidHash = hashKey(PAID_KEY);
    const otherHash = hashKey(OTHER_KEY);

    const lateUtcMs = Date.parse("2026-12-14T23:59:10.000Z"); // 50s before UTC midnight

    // Exhaust Trial key (50/day) on Tenant A
    for (let i = 1; i <= PARTNER_TRIAL_DAILY_LIMIT; i += 1) {
      const res = await consumePartnerQuota(
        {
          tenantId: TENANT_A,
          keyHash: trialHash,
          dailyLimit: PARTNER_TRIAL_DAILY_LIMIT,
        },
        { db: store, nowMs: lateUtcMs, touchLastUsed: false, opportunisticPrune: false },
      );
      expect(res.allowed).toBe(true);
      expect(res.dailyRemaining).toBe(PARTNER_TRIAL_DAILY_LIMIT - i);
    }

    // Call 51 on Trial key -> daily_quota_exceeded with exact seconds to UTC midnight
    const trialBlocked = await consumePartnerQuota(
      {
        tenantId: TENANT_A,
        keyHash: trialHash,
        dailyLimit: PARTNER_TRIAL_DAILY_LIMIT,
      },
      { db: store, nowMs: lateUtcMs, touchLastUsed: false, opportunisticPrune: false },
    );
    expect(trialBlocked).toEqual({
      allowed: false,
      reason: "daily_quota_exceeded",
      source: "postgres",
      minuteLimit: 60,
      minuteCount: 50,
      minuteRemaining: 10,
      dailyLimit: 50,
      dailyCount: 50,
      dailyRemaining: 0,
      retryAfterSeconds: 50,
    });
    // Rejected calls must not inflate daily accounting
    expect(store.getDailyCount(TENANT_A, trialHash, "2026-12-14")).toBe(50);

    // Different key on same tenant (Paid 1,000/day) is completely unaffected
    const paidRes = await consumePartnerQuota(
      {
        tenantId: TENANT_A,
        keyHash: paidHash,
        dailyLimit: PARTNER_PAID_DAILY_LIMIT,
      },
      { db: store, nowMs: lateUtcMs, touchLastUsed: false, opportunisticPrune: false },
    );
    expect(paidRes.allowed).toBe(true);
    expect(paidRes.dailyLimit).toBe(1_000);
    expect(paidRes.dailyRemaining).toBe(999);

    // Same key hash under Tenant B is isolated from Tenant A
    const tenantBRes = await consumePartnerQuota(
      {
        tenantId: TENANT_B,
        keyHash: trialHash,
        dailyLimit: PARTNER_TRIAL_DAILY_LIMIT,
      },
      { db: store, nowMs: lateUtcMs, touchLastUsed: false, opportunisticPrune: false },
    );
    expect(tenantBRes.allowed).toBe(true);
    expect(tenantBRes.dailyCount).toBe(1);
    expect(tenantBRes.dailyRemaining).toBe(49);

    // Another Paid key can consume all 1,000 requests across minutes and blocks on 1,001
    let paidClockMs = Date.parse("2026-12-14T01:00:00.000Z");
    for (let i = 0; i < PARTNER_PAID_DAILY_LIMIT; i += 1) {
      if (i > 0 && i % 50 === 0) paidClockMs += 60_000;
      const r = await consumePartnerQuota(
        {
          tenantId: TENANT_B,
          keyHash: otherHash,
          dailyLimit: PARTNER_PAID_DAILY_LIMIT,
        },
        { db: store, nowMs: paidClockMs, touchLastUsed: false, opportunisticPrune: false },
      );
      expect(r.allowed).toBe(true);
    }
    paidClockMs += 60_000;
    const paidBlocked = await consumePartnerQuota(
      {
        tenantId: TENANT_B,
        keyHash: otherHash,
        dailyLimit: PARTNER_PAID_DAILY_LIMIT,
      },
      { db: store, nowMs: paidClockMs, touchLastUsed: false, opportunisticPrune: false },
    );
    expect(paidBlocked.allowed).toBe(false);
    expect(paidBlocked.reason).toBe("daily_quota_exceeded");
    expect(paidBlocked.dailyRemaining).toBe(0);
    expect(store.getDailyCount(TENANT_B, otherHash, "2026-12-14")).toBe(1_000);

    // Crossing UTC midnight (2026-12-15T00:00:00Z) opens a fresh daily row while
    // retaining 2026-12-14 durable usage history.
    const nextUtcDayMs = Date.parse("2026-12-15T00:00:00.000Z");
    const resetTrial = await consumePartnerQuota(
      {
        tenantId: TENANT_A,
        keyHash: trialHash,
        dailyLimit: PARTNER_TRIAL_DAILY_LIMIT,
      },
      { db: store, nowMs: nextUtcDayMs, touchLastUsed: false, opportunisticPrune: false },
    );
    expect(resetTrial.allowed).toBe(true);
    expect(resetTrial.dailyCount).toBe(1);
    expect(resetTrial.dailyRemaining).toBe(49);
    expect(store.getDailyCount(TENANT_A, trialHash, "2026-12-14")).toBe(50);
    expect(store.getDailyCount(TENANT_A, trialHash, "2026-12-15")).toBe(1);
  });

  it("persists quotas across container restarts (module reload wipes all in-memory maps while Postgres state endures)", async () => {
    const store = new FakePostgresMeteringStore();
    const trialHash = hashKey(TRIAL_KEY);
    const paidHash = hashKey(PAID_KEY);
    store.seedKey({
      tenant_id: TENANT_A,
      key_hash: trialHash,
      label: "trial-50-per-day",
      enabled: true,
      last_used_at: null,
    });
    store.seedKey({
      tenant_id: TENANT_A,
      key_hash: paidHash,
      label: "founding-api-499",
      enabled: true,
      last_used_at: null,
    });

    const t0 = Date.parse("2026-12-14T12:00:00.000Z");

    // Pre-restart container instance: consume 35/50 trial daily + 40/60 paid burst
    for (let i = 0; i < 35; i += 1) {
      const r = await consumePartnerQuota(
        { tenantId: TENANT_A, keyHash: trialHash, dailyLimit: 50 },
        { db: store, nowMs: t0, opportunisticPrune: false },
      );
      expect(r.allowed).toBe(true);
    }
    for (let i = 0; i < 40; i += 1) {
      const r = await consumePartnerQuota(
        { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
        { db: store, nowMs: t0, opportunisticPrune: false },
      );
      expect(r.allowed).toBe(true);
    }

    // Simulate full container restart: reset Vitest module registry so every
    // module-level Map in ip-rate-limit.ts and metering.ts starts completely empty.
    vi.resetModules();
    vi.doMock("@/lib/db", () => ({ default: store }));
    process.env.NEON_DATABASE_URL = "postgres://simulated-neon-restart-test";

    const reloadedMetering = await import("@/lib/partner-api/metering");
    const reloadedHandler = await import("@/lib/partner-api/partner-handler");

    // Post-restart: trial key has ONLY 15 calls remaining before 429
    for (let i = 0; i < 15; i += 1) {
      const r = await reloadedMetering.consumePartnerQuota(
        { tenantId: TENANT_A, keyHash: trialHash, dailyLimit: 50 },
        { db: store, nowMs: t0 + 10_000, opportunisticPrune: false },
      );
      expect(r.allowed).toBe(true);
      expect(r.dailyRemaining).toBe(14 - i);
    }
    // The route also prunes expired windows using Date.now(). Keep its clock
    // in the same minute and UTC day as the persisted pre-restart requests.
    vi.spyOn(Date, "now").mockReturnValue(t0 + 10_000);
    // Call 51 via authenticateAndMeterPartnerRequest (shared by REST + MCP) -> 429!
    const authBlocked = await reloadedHandler.authenticateAndMeterPartnerRequest(
      new Request("https://app.factorylm.com/api/v1/mcp/", {
        method: "POST",
        headers: { Authorization: `Bearer ${TRIAL_KEY}` },
      }),
    );
    expect(authBlocked.ok).toBe(false);
    if (!authBlocked.ok) {
      expect(authBlocked.response.status).toBe(429);
      expect(await authBlocked.response.json()).toEqual({ error: "daily_quota_exceeded" });
      expect(authBlocked.response.headers.get("X-RateLimit-Daily-Limit")).toBe("50");
      expect(authBlocked.response.headers.get("X-RateLimit-Daily-Remaining")).toBe("0");
      expect(Number(authBlocked.response.headers.get("Retry-After"))).toBeGreaterThan(0);
    }

    // Post-restart: paid key burst window has ONLY 20 calls remaining in the same minute
    for (let i = 0; i < 20; i += 1) {
      const r = await reloadedMetering.consumePartnerQuota(
        { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
        { db: store, nowMs: t0 + 10_000, opportunisticPrune: false },
      );
      expect(r.allowed).toBe(true);
      expect(r.minuteRemaining).toBe(19 - i);
    }
    const burstAfterRestart = await reloadedMetering.consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
      { db: store, nowMs: t0 + 10_000, opportunisticPrune: false },
    );
    expect(burstAfterRestart.allowed).toBe(false);
    expect(burstAfterRestart.reason).toBe("rate_limited");
    expect(burstAfterRestart.minuteRemaining).toBe(0);
    expect(store.getDailyCount(TENANT_A, paidHash, "2026-12-14")).toBe(60);

    vi.doUnmock("@/lib/db");
    vi.resetModules();
  });

  it("updates i3x_api_keys.last_used_at throttled to once per 60s (both SQL guard and in-process debounce)", async () => {
    const store = new FakePostgresMeteringStore();
    const paidHash = hashKey(PAID_KEY);
    const disabledHash = hashKey("flm_pk_disabled_key");
    store.seedKey({
      tenant_id: TENANT_A,
      key_hash: paidHash,
      label: "founding-api-499",
      enabled: true,
      last_used_at: null,
    });
    store.seedKey({
      tenant_id: TENANT_A,
      key_hash: disabledHash,
      label: "founding-api-499",
      enabled: false,
      last_used_at: null,
    });

    // Verify exact SQL conditional guard preventing row-update churn
    expect(TOUCH_PARTNER_KEY_LAST_USED_SQL).toMatch(/UPDATE\s+i3x_api_keys/i);
    expect(TOUCH_PARTNER_KEY_LAST_USED_SQL).toMatch(/last_used_at\s+IS\s+NULL/i);
    expect(TOUCH_PARTNER_KEY_LAST_USED_SQL).toMatch(/make_interval\(secs => \$3\)/i);

    const t0 = Date.parse("2026-12-14T10:00:00.000Z");

    // 1. First request stamps last_used_at
    await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
      { db: store, nowMs: t0, opportunisticPrune: false },
    );
    expect(store.apiKeys.get(paidHash)?.last_used_at).toBe("2026-12-14T10:00:00.000Z");
    const touchCountAfterFirst = store.queryLog.filter(
      (q) => q.sql === TOUCH_PARTNER_KEY_LAST_USED_SQL,
    ).length;
    expect(touchCountAfterFirst).toBe(1);

    // 2. Burst of 10 requests 15s later: in-process debounce avoids extra UPDATE queries
    for (let i = 0; i < 10; i += 1) {
      await consumePartnerQuota(
        { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
        { db: store, nowMs: t0 + 15_000 + i * 100, opportunisticPrune: false },
      );
    }
    expect(
      store.queryLog.filter((q) => q.sql === TOUCH_PARTNER_KEY_LAST_USED_SQL).length,
    ).toBe(1);

    // 3. Even if another replica/restarted container calls touchPartnerKeyLastUsed directly
    //    30s later, SQL WHERE guard skips the heap write (rowCount = 0).
    const skippedBySql = await touchPartnerKeyLastUsed(paidHash, {
      db: store,
      nowMs: t0 + 30_000,
    });
    expect(skippedBySql).toBe(false);
    expect(store.apiKeys.get(paidHash)?.last_used_at).toBe("2026-12-14T10:00:00.000Z");

    // 4. After 61 seconds (> LAST_USED_THROTTLE_SECONDS), last_used_at advances!
    const t61 = t0 + (LAST_USED_THROTTLE_SECONDS + 1) * 1_000;
    await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
      { db: store, nowMs: t61, opportunisticPrune: false },
    );
    expect(store.apiKeys.get(paidHash)?.last_used_at).toBe("2026-12-14T10:01:01.000Z");

    // 5. Disabled key is never touched
    const disabledTouch = await touchPartnerKeyLastUsed(disabledHash, {
      db: store,
      nowMs: t61,
    });
    expect(disabledTouch).toBe(false);
    expect(store.apiKeys.get(disabledHash)?.last_used_at).toBeNull();
  });

  it("falls back to in-memory consumeRateLimit on DB error (never unthrottled) and logs warning without leaking secrets", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secretBearer = "flm_pk_super_secret_do_not_log";
    const secretHash = hashKey(secretBearer);

    const brokenDb: MeteringQueryable = {
      query: vi.fn(async () => {
        const err = Object.assign(
          new Error(`connection refused for ${secretBearer} ${secretHash}`),
          { code: "ECONNREFUSED" },
        );
        throw err;
      }),
    };

    const clock = vi.spyOn(Date, "now").mockReturnValue(2_800_000_000_000);

    // Even with Postgres completely down, 50/day trial limit MUST remain enforced!
    for (let i = 1; i <= 50; i += 1) {
      const res = await consumePartnerQuota(
        { tenantId: TENANT_A, keyHash: secretHash, dailyLimit: 50 },
        { db: brokenDb },
      );
      expect(res.allowed).toBe(true);
      expect(res.source).toBe("memory_fallback");
      expect(res.dailyRemaining).toBe(50 - i);
    }

    const blocked = await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: secretHash, dailyLimit: 50 },
      { db: brokenDb },
    );
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("daily_quota_exceeded");
    expect(blocked.source).toBe("memory_fallback");
    expect(blocked.dailyRemaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // Operator warning logged with safe error code, NEVER leaking token or hash
    expect(warnSpy).toHaveBeenCalled();
    const warnings = warnSpy.mock.calls.flat().map(String);
    expect(warnings[0]).toContain("ECONNREFUSED");
    for (const msg of warnings) {
      expect(msg).not.toContain(secretBearer);
      expect(msg).not.toContain(secretHash);
    }

    // Malformed/empty DB row shape also falls back cleanly with code=INVALID_RESULT
    warnSpy.mockClear();
    const emptyDb: MeteringQueryable = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const fallbackOnEmpty = await consumePartnerQuota(
      { tenantId: TENANT_B, keyHash: hashKey("flm_pk_empty_row_test"), dailyLimit: 50 },
      { db: emptyDb },
    );
    expect(fallbackOnEmpty.source).toBe("memory_fallback");
    expect(fallbackOnEmpty.allowed).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("INVALID_RESULT"));

    clock.mockRestore();
  });

  it("does not debit daily quota on minute-burst 429 rejections during in-memory fallback (P2-1 parity)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const burstKeyHash = hashKey("flm_pk_fallback_burst_order_test");
    const brokenDb: MeteringQueryable = {
      query: vi.fn(async () => {
        throw Object.assign(new Error("db offline"), { code: "ECONNREFUSED" });
      }),
    };

    let now = 2_900_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

    // Consume all 60 minute-burst calls on a 1,000/day key while Postgres is down.
    for (let i = 1; i <= PARTNER_MINUTE_LIMIT; i += 1) {
      const res = await consumePartnerQuota(
        {
          tenantId: TENANT_A,
          keyHash: burstKeyHash,
          minuteLimit: PARTNER_MINUTE_LIMIT,
          dailyLimit: PARTNER_PAID_DAILY_LIMIT,
        },
        { db: brokenDb },
      );
      expect(res.allowed).toBe(true);
      expect(res.source).toBe("memory_fallback");
      expect(res.minuteCount).toBe(i);
      expect(res.dailyCount).toBe(i);
      expect(res.dailyRemaining).toBe(PARTNER_PAID_DAILY_LIMIT - i);
    }

    // 10 consecutive burst-rejected calls in the same minute must NEVER debit daily quota!
    for (let j = 0; j < 10; j += 1) {
      const rejected = await consumePartnerQuota(
        {
          tenantId: TENANT_A,
          keyHash: burstKeyHash,
          minuteLimit: PARTNER_MINUTE_LIMIT,
          dailyLimit: PARTNER_PAID_DAILY_LIMIT,
        },
        { db: brokenDb },
      );
      expect(rejected).toEqual({
        allowed: false,
        reason: "rate_limited",
        source: "memory_fallback",
        minuteLimit: PARTNER_MINUTE_LIMIT,
        minuteCount: PARTNER_MINUTE_LIMIT,
        minuteRemaining: 0,
        dailyLimit: PARTNER_PAID_DAILY_LIMIT,
        dailyCount: PARTNER_MINUTE_LIMIT,
        dailyRemaining: PARTNER_PAID_DAILY_LIMIT - PARTNER_MINUTE_LIMIT,
        retryAfterSeconds: 60,
      });
    }

    // After the 60s burst window expires, the very next call resumes at dailyCount=61 (not 71!).
    now += 60_001;
    const recovered = await consumePartnerQuota(
      {
        tenantId: TENANT_A,
        keyHash: burstKeyHash,
        minuteLimit: PARTNER_MINUTE_LIMIT,
        dailyLimit: PARTNER_PAID_DAILY_LIMIT,
      },
      { db: brokenDb },
    );
    expect(recovered.allowed).toBe(true);
    expect(recovered.source).toBe("memory_fallback");
    expect(recovered.minuteCount).toBe(1);
    expect(recovered.minuteRemaining).toBe(59);
    expect(recovered.dailyCount).toBe(61);
    expect(recovered.dailyRemaining).toBe(939);

    // Exhausted trial daily quota (50/day) stays daily_quota_exceeded on repeated retries
    // without incrementing the minute bucket and flipping to rate_limited.
    const trialHash = hashKey("flm_pk_fallback_trial_exhausted_test");
    for (let i = 0; i < PARTNER_TRIAL_DAILY_LIMIT; i += 1) {
      const res = await consumePartnerQuota(
        { tenantId: TENANT_B, keyHash: trialHash, dailyLimit: PARTNER_TRIAL_DAILY_LIMIT },
        { db: null },
      );
      expect(res.allowed).toBe(true);
    }
    for (let retry = 0; retry < 15; retry += 1) {
      const blocked = await consumePartnerQuota(
        { tenantId: TENANT_B, keyHash: trialHash, dailyLimit: PARTNER_TRIAL_DAILY_LIMIT },
        { db: null },
      );
      expect(blocked.allowed).toBe(false);
      expect(blocked.reason).toBe("daily_quota_exceeded");
      expect(blocked.dailyCount).toBe(PARTNER_TRIAL_DAILY_LIMIT);
      expect(blocked.dailyRemaining).toBe(0);
      expect(blocked.minuteCount).toBe(PARTNER_TRIAL_DAILY_LIMIT);
      expect(blocked.minuteRemaining).toBe(10);
    }

    warnSpy.mockRestore();
    clock.mockRestore();
  });

  it("does not extend the minute sliding window when rejected 429 retries occur mid-window (P2-A1)", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.setSystemTime(new Date("2026-12-14T16:00:00.000Z"));
      const retryKeyHash = hashKey("flm_pk_fallback_midwindow_retry_test");
      const brokenDb: MeteringQueryable = {
        query: vi.fn(async () => {
          throw Object.assign(new Error("db offline"), { code: "ECONNREFUSED" });
        }),
      };

      // t = 0s: consume all 60 allowed minute-burst slots.
      for (let i = 1; i <= PARTNER_MINUTE_LIMIT; i += 1) {
        const res = await consumePartnerQuota(
          {
            tenantId: TENANT_A,
            keyHash: retryKeyHash,
            minuteLimit: PARTNER_MINUTE_LIMIT,
            dailyLimit: PARTNER_PAID_DAILY_LIMIT,
          },
          { db: brokenDb },
        );
        expect(res.allowed).toBe(true);
        expect(res.source).toBe("memory_fallback");
      }

      // t = 30s: caller floods 75 retries (> minuteLimit) while still rate-limited.
      // Rejected 429 timestamps must NOT be pushed into the minute bucket or daily bucket!
      vi.advanceTimersByTime(30_000);
      for (let r = 0; r < 75; r += 1) {
        const rejected = await consumePartnerQuota(
          {
            tenantId: TENANT_A,
            keyHash: retryKeyHash,
            minuteLimit: PARTNER_MINUTE_LIMIT,
            dailyLimit: PARTNER_PAID_DAILY_LIMIT,
          },
          { db: brokenDb },
        );
        expect(rejected).toEqual({
          allowed: false,
          reason: "rate_limited",
          source: "memory_fallback",
          minuteLimit: PARTNER_MINUTE_LIMIT,
          minuteCount: PARTNER_MINUTE_LIMIT,
          minuteRemaining: 0,
          dailyLimit: PARTNER_PAID_DAILY_LIMIT,
          dailyCount: PARTNER_MINUTE_LIMIT,
          dailyRemaining: PARTNER_PAID_DAILY_LIMIT - PARTNER_MINUTE_LIMIT,
          retryAfterSeconds: 30,
        });
      }

      // t = 61s: original t = 0s window has expired; rejected t = 30s retries must NOT lock out the caller!
      vi.advanceTimersByTime(31_000);
      const recovered = await consumePartnerQuota(
        {
          tenantId: TENANT_A,
          keyHash: retryKeyHash,
          minuteLimit: PARTNER_MINUTE_LIMIT,
          dailyLimit: PARTNER_PAID_DAILY_LIMIT,
        },
        { db: brokenDb },
      );
      expect(recovered).toEqual({
        allowed: true,
        reason: "ok",
        source: "memory_fallback",
        minuteLimit: PARTNER_MINUTE_LIMIT,
        minuteCount: 1,
        minuteRemaining: PARTNER_MINUTE_LIMIT - 1,
        dailyLimit: PARTNER_PAID_DAILY_LIMIT,
        dailyCount: 61,
        dailyRemaining: PARTNER_PAID_DAILY_LIMIT - 61,
        retryAfterSeconds: null,
      });
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("prunes partner_api_rate_windows older than 1 hour and rate-limits opportunistic cleanup", async () => {
    const store = new FakePostgresMeteringStore();
    const paidHash = hashKey(PAID_KEY);

    expect(PRUNE_EXPIRED_RATE_WINDOWS_SQL).toMatch(/DELETE\s+FROM\s+partner_api_rate_windows/i);
    expect(PRUNE_EXPIRED_RATE_WINDOWS_SQL).toMatch(/window_start\s*</i);
    expect(PRUNE_EXPIRED_RATE_WINDOWS_SQL).toMatch(/make_interval\(secs => \$2\)/i);

    const tOld = Date.parse("2026-12-14T10:00:00.000Z"); // 2 hours old at tNow
    const tRecent = Date.parse("2026-12-14T11:30:00.000Z"); // 30 minutes old at tNow
    const tNow = Date.parse("2026-12-14T12:00:00.000Z");

    // Seed an old window and a recent window
    await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
      { db: store, nowMs: tOld, touchLastUsed: false, opportunisticPrune: false },
    );
    await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
      { db: store, nowMs: tRecent, touchLastUsed: false, opportunisticPrune: false },
    );
    expect(store.rateWindows.size).toBe(2);

    // Direct prune removes only the >1h row
    const deleted = await pruneExpiredRateWindows({
      db: store,
      nowMs: tNow,
      retentionSeconds: RATE_WINDOW_RETENTION_SECONDS,
    });
    expect(deleted).toBe(1);
    expect(store.rateWindows.size).toBe(1);

    // Opportunistic prune runs once, then skips within OPPORTUNISTIC_PRUNE_INTERVAL_MS,
    // then runs again once 10 minutes have elapsed.
    store.queryLog.length = 0;
    await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
      { db: store, nowMs: tNow, touchLastUsed: false, opportunisticPrune: true },
    );
    await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
      { db: store, nowMs: tNow + 60_000, touchLastUsed: false, opportunisticPrune: true },
    );
    expect(
      store.queryLog.filter((q) => q.sql === PRUNE_EXPIRED_RATE_WINDOWS_SQL).length,
    ).toBe(1);

    await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 1_000 },
      {
        db: store,
        nowMs: tNow + OPPORTUNISTIC_PRUNE_INTERVAL_MS + 1_000,
        touchLastUsed: false,
        opportunisticPrune: true,
      },
    );
    expect(
      store.queryLog.filter((q) => q.sql === PRUNE_EXPIRED_RATE_WINDOWS_SQL).length,
    ).toBe(2);
  });

  it("matches Migration 124 SQL schema conventions and tools/migration_compat.txt SHA-256", () => {
    const repoRoot = path.resolve(__dirname, "../../../../..");
    const migrationPath = path.join(
      repoRoot,
      "mira-hub/db/migrations/124_partner_api_durable_metering.sql",
    );
    const compatPath = path.join(repoRoot, "tools/migration_compat.txt");

    const sql = readFileSync(migrationPath, "utf8");
    const sha = createHash("sha256").update(sql, "utf8").digest("hex");

    expect(sql).toMatch(/\bBEGIN;/);
    expect(sql).toMatch(/\bCOMMIT;/);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS partner_api_rate_windows/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_partner_api_rate_windows_window_start/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS partner_api_usage_daily/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_partner_api_usage_daily_usage_date/i);
    expect(sql).not.toMatch(/ENABLE ROW LEVEL SECURITY/i);
    expect(sql).not.toMatch(/GRANT\s+[\s\S]+?\s+TO\s+factorylm_app/i);

    const compatText = readFileSync(compatPath, "utf8");
    expect(compatText).toContain(
      `expand ${sha} mira-hub/db/migrations/124_partner_api_durable_metering.sql`,
    );
  });

  it("fails closed with metering_unavailable when db is null and degradedPolicy is fail_closed", async () => {
    const paidHash = hashKey(PAID_KEY);
    const res = await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 50 },
      { db: null, degradedPolicy: "fail_closed" },
    );
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("metering_unavailable");
    expect(res.source).toBe("postgres_unavailable");
  });

  it("acquires pg_advisory_xact_lock in a preceding statement inside BEGIN...COMMIT when db.connect is available", async () => {
    const store = new FakePostgresMeteringStore();
    const paidHash = hashKey(PAID_KEY);
    const txStatements: string[] = [];
    const release = vi.fn();
    const poolLikeDb = {
      query: store.query.bind(store),
      connect: vi.fn(async () => ({
        query: async (sql: string, params?: unknown[]) => {
          txStatements.push(sql);
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || /pg_advisory_xact_lock/.test(sql)) {
            return { rows: [], rowCount: 0 };
          }
          return store.query(sql, params);
        },
        release,
      })),
    };

    const res = await consumePartnerQuota(
      { tenantId: TENANT_A, keyHash: paidHash, dailyLimit: 50 },
      { db: poolLikeDb, nowMs: Date.parse("2026-12-14T12:00:00.000Z"), touchLastUsed: false, opportunisticPrune: false },
    );
    expect(res.allowed).toBe(true);
    expect(txStatements[0]).toBe("BEGIN");
    expect(txStatements[1]).toMatch(/pg_advisory_xact_lock/);
    expect(txStatements[2]).toContain("partner_api_rate_windows");
    expect(txStatements[3]).toBe("COMMIT");
    expect(release).toHaveBeenCalledTimes(1);
  });
});
