/**
 * Magic-link lifecycle, remount, single-use, expiry, provenance, and
 * scanner/prefetch regression tests.
 *
 * Run: cd mira-hub && npx vitest run src/capabilities/__tests__/magic-link-lifecycle.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isAutomatedLinkScanner,
  redeemMagicToken,
  resetMagicTokenRedemptions,
} from "@/capabilities/magic-link-return";
import {
  capturePrivateLinkToken,
  resetPrivateLinkTokenCache,
} from "@/factorylm-ui/usePrivateLinkToken";

const mockClientQuery = vi.fn();
const mockClientRelease = vi.fn();
const mockConnect = vi.fn(async () => ({
  query: mockClientQuery,
  release: mockClientRelease,
}));
const mockPoolQuery = vi.fn();

vi.mock("@/lib/db", () => ({
  default: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
    connect: () => mockConnect(),
  },
}));

vi.mock("@/capabilities/auth-schema", () => ({
  assertAuthMigrationReady: vi.fn(async () => {}),
}));

import { createMagicToken, redeemLoginToken } from "@/lib/users";

describe("magic-link client token capture (remount safety)", () => {
  beforeEach(() => {
    resetPrivateLinkTokenCache();
  });

  it("preserves a fragment token across a remount after replaceState stripped the hash", () => {
    const loc = { pathname: "/magic/", search: "", hash: "#token=fresh-uuid-1" };
    const hist = {
      replaceState: vi.fn((_state: unknown, _title: string, url: string) => {
        const parsed = new URL(url, "https://app.example.test");
        loc.pathname = parsed.pathname;
        loc.search = parsed.search;
        loc.hash = parsed.hash;
      }),
    };

    const first = capturePrivateLinkToken(loc, hist, null);
    expect(first).toBe("fresh-uuid-1");
    expect(loc.hash).toBe("");
    expect(hist.replaceState).toHaveBeenCalledTimes(1);

    // Suspense / StrictMode remount reads an empty hash; it must still recover
    // the in-memory token instead of returning null ("Link expired or already used").
    const second = capturePrivateLinkToken(loc, hist, null);
    expect(second).toBe("fresh-uuid-1");
  });

  it("a fresh fragment token on the same path replaces the cached token", () => {
    const loc = { pathname: "/magic/", search: "", hash: "#token=first-uuid" };
    const hist = {
      replaceState: vi.fn(() => {
        loc.hash = "";
      }),
    };
    expect(capturePrivateLinkToken(loc, hist, null)).toBe("first-uuid");
    loc.hash = "#token=second-uuid";
    expect(capturePrivateLinkToken(loc, hist, null)).toBe("second-uuid");
  });

  it("returns null when no fragment, cache, or query token exists", () => {
    const loc = { pathname: "/magic/", search: "", hash: "" };
    const hist = { replaceState: vi.fn() };
    expect(capturePrivateLinkToken(loc, hist, null)).toBeNull();
    expect(hist.replaceState).not.toHaveBeenCalled();
  });
});

describe("magic-link redemption — single-flight, prerender/prefetch and scanner safety", () => {
  beforeEach(() => {
    resetMagicTokenRedemptions();
  });

  it("deduplicates concurrent and repeated effect calls for the same token so single-use never self-consumes", async () => {
    const visibleDoc = {
      prerendering: false,
      visibilityState: "visible",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    let spent = false;
    const signIn = vi.fn(async () => {
      if (spent) return { ok: false, error: "CredentialsSignin" };
      spent = true;
      return { ok: true, error: null };
    });

    const [first, second] = await Promise.all([
      redeemMagicToken(signIn, "single-use-tok-1", null, { document: visibleDoc }),
      redeemMagicToken(signIn, "single-use-tok-1", null, { document: visibleDoc }),
    ]);
    expect(first).toBe("/feed");
    expect(second).toBe("/feed");
    expect(signIn).toHaveBeenCalledTimes(1);

    // Even a follow-up effect re-run (e.g. router reference change) reuses the
    // settled outcome rather than hitting used_at IS NOT NULL and flipping to error.
    const third = await redeemMagicToken(signIn, "single-use-tok-1", null, { document: visibleDoc });
    expect(third).toBe("/feed");
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it("defers redemption while Chrome is prerendering or tab is hidden, then redeems once visible", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const fakeDoc = {
      prerendering: true,
      visibilityState: "prerender" as string,
      addEventListener: (event: string, fn: () => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
      },
      removeEventListener: (event: string, fn: () => void) => {
        listeners.get(event)?.delete(fn);
      },
    };
    const signIn = vi.fn(async () => ({ ok: true, error: null }));

    const pending = redeemMagicToken(signIn, "prerender-tok", null, {
      document: fakeDoc,
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    });

    // Give microtasks a turn: must NOT consume token while prerendering.
    await Promise.resolve();
    await Promise.resolve();
    expect(signIn).not.toHaveBeenCalled();

    // User activates the tab.
    fakeDoc.prerendering = false;
    fakeDoc.visibilityState = "visible";
    for (const fn of listeners.get("prerenderingchange") ?? []) fn();
    for (const fn of listeners.get("visibilitychange") ?? []) fn();

    expect(await pending).toBe("/feed");
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(signIn).toHaveBeenCalledWith("prerender-tok");
  });

  it.each([
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Microsoft Office/16.0",
    "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
    "Mimecast-URLProtect/1.0",
    "Proofpoint-URLDefense/2.0",
    "BarracudaLinkScanner/1.0",
  ])("does not consume a token for automated mail-scanner or link-preview UA: %s", async (ua) => {
    expect(isAutomatedLinkScanner(ua)).toBe(true);
    const signIn = vi.fn(async () => ({ ok: true, error: null }));
    const res = await redeemMagicToken(signIn, `scanner-tok-${ua.slice(0, 8)}`, null, { userAgent: ua });
    expect(res).toBeNull();
    expect(signIn).not.toHaveBeenCalled();
  });

  it("control: real desktop/mobile Chrome and Safari user agents are allowed", () => {
    expect(
      isAutomatedLinkScanner(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      ),
    ).toBe(false);
    expect(
      isAutomatedLinkScanner(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      ),
    ).toBe(false);
  });

  it("rejects results carrying a NextAuth error even when ok is true", async () => {
    const signIn = vi.fn(async () => ({ ok: true, error: "CredentialsSignin" }));
    expect(await redeemMagicToken(signIn, "err-tok", null)).toBeNull();
  });

  it("allows a legitimate retry on the same document after a transient failure without caching null", async () => {
    const doc = {
      prerendering: false,
      visibilityState: "visible",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const signIn = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "FetchError" })
      .mockResolvedValueOnce({ ok: true, error: null });

    expect(await redeemMagicToken(signIn, "retry-tok", null, { document: doc, userAgent: "Chrome/131" })).toBeNull();
    expect(await redeemMagicToken(signIn, "retry-tok", null, { document: doc, userAgent: "Chrome/131" })).toBe("/feed");
    // Once succeeded, a subsequent replay on the same document stays idempotent.
    expect(await redeemMagicToken(signIn, "retry-tok", null, { document: doc, userAgent: "Chrome/131" })).toBe("/feed");
    expect(signIn).toHaveBeenCalledTimes(2);
  });

  it("evicts cached fragment token after the 5-second remount TTL so later SPA navigation cannot replay it", () => {
    const loc = { pathname: "/magic/", search: "", hash: "#token=short-lived-tok" };
    const hist = {
      replaceState: (_d: unknown, _u: string, url: string) => {
        const idx = url.indexOf("#");
        loc.hash = idx === -1 ? "" : url.slice(idx);
      },
    };
    const t0 = 1_700_000_000_000;
    expect(capturePrivateLinkToken(loc, hist, null, t0)).toBe("short-lived-tok");
    expect(loc.hash).toBe("");
    // Within remount window (e.g., StrictMode 50ms later): recovered.
    expect(capturePrivateLinkToken(loc, hist, null, t0 + 50)).toBe("short-lived-tok");
    // Past remount window (e.g., Back-button 6s later): evicted from memory.
    expect(capturePrivateLinkToken(loc, hist, null, t0 + 6_000)).toBeNull();
  });
});

describe("magic-link token store — creation, valid unused redemption, expiry, single-use and provenance", () => {
  let tokens: Map<
    string,
    { email: string; tenantId: string | null; purpose: string; expiresAtMs: number; usedAtMs: number | null }
  >;
  let users: Map<
    string,
    {
      id: string;
      email: string;
      name: string | null;
      tenantId: string;
      status: string;
      passwordHash: string | null;
      passwordProvenance: string;
      credentialEpoch: number;
      trialExpiresAt: string | null;
    }
  >;
  let nowMs: number;

  beforeEach(() => {
    vi.clearAllMocks();
    nowMs = Date.parse("2026-12-15T00:30:00.000Z");
    tokens = new Map();
    users = new Map([
      [
        "tech@example.test",
        {
          id: "u-verified",
          email: "tech@example.test",
          name: "Test Tech",
          tenantId: "t-1",
          status: "approved",
          passwordHash: "$2b$04$hash",
          passwordProvenance: "verified",
          credentialEpoch: 0,
          trialExpiresAt: null,
        },
      ],
      [
        "legacy@example.test",
        {
          id: "u-unknown",
          email: "legacy@example.test",
          name: "Legacy Tech",
          tenantId: "t-2",
          status: "approved",
          passwordHash: "$2b$04$hash",
          passwordProvenance: "unknown",
          credentialEpoch: 0,
          trialExpiresAt: null,
        },
      ],
    ]);

    mockPoolQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes("UPDATE hub_users") && sql.includes("trial_expires_at")) return { rows: [] };
      if (sql.includes("INSERT INTO hub_magic_tokens")) {
        const [token, email, tenantId, , , ttlMinutes, purpose] = params as [
          string,
          string,
          string | null,
          string | null,
          string | null,
          number,
          string,
        ];
        tokens.set(token, {
          email: email.toLowerCase(),
          tenantId,
          purpose,
          expiresAtMs: nowMs + ttlMinutes * 60_000,
          usedAtMs: null,
        });
        return { rows: [] };
      }
      return { rows: [] };
    });

    // Simulate transactional rollback for redeemLoginToken
    let txSnapshot: typeof tokens | null = null;
    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql === "BEGIN") {
        txSnapshot = new Map([...tokens].map(([k, v]) => [k, { ...v }]));
        return { rows: [] };
      }
      if (sql === "ROLLBACK") {
        if (txSnapshot) tokens = txSnapshot;
        txSnapshot = null;
        return { rows: [] };
      }
      if (sql === "COMMIT") {
        txSnapshot = null;
        return { rows: [] };
      }
      if (sql.includes("SELECT email FROM hub_magic_tokens")) {
        const [token] = params as [string];
        const row = tokens.get(token);
        if (
          row &&
          row.expiresAtMs > nowMs &&
          row.usedAtMs === null &&
          row.tenantId === null &&
          (row.purpose ?? "login") === "login"
        ) {
          return { rows: [{ email: row.email }] };
        }
        return { rows: [] };
      }
      if (sql.includes("SELECT id FROM hub_users WHERE email_lower")) {
        const [email] = params as [string];
        const u = users.get(email.toLowerCase());
        return { rows: u ? [{ id: u.id }] : [] };
      }
      if (sql.includes("UPDATE hub_users SET") && sql.includes("password_provenance")) {
        const [id] = params as [string];
        const u = [...users.values()].find((x) => x.id === id);
        if (
          u &&
          (u.passwordHash === null || ["public_unverified", "operator", "verified"].includes(u.passwordProvenance))
        ) {
          return { rows: [{ id: u.id }] };
        }
        return { rows: [] };
      }
      if (sql.includes("SELECT id, email, name, tenant_id")) {
        const [id] = params as [string];
        const u = [...users.values()].find((x) => x.id === id);
        return {
          rows: u
            ? [
                {
                  id: u.id,
                  email: u.email,
                  name: u.name,
                  tenant_id: u.tenantId,
                  status: u.status,
                  credential_epoch: u.credentialEpoch,
                  trial_expires_at: u.trialExpiresAt,
                },
              ]
            : [],
        };
      }
      if (sql.includes("UPDATE hub_magic_tokens SET used_at = NOW()")) {
        const [token] = params as [string];
        const row = tokens.get(token);
        if (row) row.usedAtMs = nowMs;
        return { rows: [] };
      }
      return { rows: [] };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("valid unused login token succeeds within 15 minutes and is strictly single-use", async () => {
    const token = await createMagicToken("tech@example.test");
    nowMs += 15_000; // 15 seconds later
    const session = await redeemLoginToken(token);
    expect(session).toMatchObject({ id: "u-verified", email: "tech@example.test", tenantId: "t-1" });
    expect(tokens.get(token)?.usedAtMs).toBe(nowMs);

    // Second redemption of the same token fails cleanly.
    expect(await redeemLoginToken(token)).toBeNull();
  });

  it("expired login token (> 15 minutes) is rejected", async () => {
    const token = await createMagicToken("tech@example.test");
    nowMs += 15 * 60_000 + 1;
    expect(await redeemLoginToken(token)).toBeNull();
    expect(tokens.get(token)?.usedAtMs).toBeNull();
  });

  it("unknown password_provenance refuses without consuming the token and logs a privacy-safe diagnostic", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const token = await createMagicToken("legacy@example.test");
    nowMs += 15_000;
    expect(await redeemLoginToken(token)).toBeNull();
    // Token stays unused because the transaction rolled back.
    expect(tokens.get(token)?.usedAtMs).toBeNull();
    // Server log must identify the refusal reason without leaking email or token.
    const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("credential_review_required");
    expect(logged).not.toContain("legacy@example.test");
    expect(logged).not.toContain(token);
  });
});
