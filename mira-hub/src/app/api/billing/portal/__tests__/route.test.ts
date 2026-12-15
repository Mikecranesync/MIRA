import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
vi.mock("@/lib/db", () => ({ default: { query: vi.fn() } }));

import { GET, POST } from "../route";
import { stripePortalModeAttestation } from "@/capabilities/stripe-portal-mode";
import { sessionOr401 } from "@/lib/session";
import pool from "@/lib/db";

const queryMock = (pool as unknown as { query: ReturnType<typeof vi.fn> }).query;

const ORIGINAL_ENV = {
  NEON_DATABASE_URL: process.env.NEON_DATABASE_URL,
  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
  NEXTAUTH_URL: process.env.NEXTAUTH_URL,
  MIRA_BILLING_ENV: process.env.MIRA_BILLING_ENV,
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEON_DATABASE_URL = "postgres://staging-test";
  process.env.NEXTAUTH_URL = "https://app-staging.factorylm.com";
  process.env.MIRA_BILLING_ENV = "staging";
  process.env.STRIPE_SECRET_KEY = "sk_test_fake_staging_key";
  vi.mocked(sessionOr401).mockResolvedValue({
    userId: "u_1",
    tenantId: "t_1",
    email: "buyer@example.com",
    role: "owner",
    status: "approved",
    plan: "solo_tech",
  } as never);
  queryMock.mockResolvedValue({ rows: [{ stripe_customer_id: "cus_test_123" }] });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("stripePortalModeAttestation", () => {
  it("refuses live Stripe keys on staging and local Hub origins", () => {
    expect(
      stripePortalModeAttestation("sk_live_danger", "https://app-staging.factorylm.com").consistent,
    ).toBe(false);
    expect(
      stripePortalModeAttestation("sk_live_danger", "http://localhost:3000").consistent,
    ).toBe(false);
  });

  it("refuses test Stripe keys on production Hub origin", () => {
    expect(
      stripePortalModeAttestation("sk_test_wrong", "https://app.factorylm.com").consistent,
    ).toBe(false);
  });

  it("accepts test keys on staging and live keys on production", () => {
    expect(
      stripePortalModeAttestation("sk_test_ok", "https://app-staging.factorylm.com", "staging").consistent,
    ).toBe(true);
    expect(
      stripePortalModeAttestation("sk_live_ok", "https://app.factorylm.com", "production").consistent,
    ).toBe(true);
  });
});

describe("Hub /api/billing/portal", () => {
  it("returns account status for an expired verified session without contacting Stripe", async () => {
    vi.mocked(sessionOr401).mockResolvedValue({ status: "expired", plan: "solo_tech" } as never);
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const res = await GET(new Request("https://app-staging.factorylm.com/api/billing/portal/?view=status"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "expired", plan: "solo_tech" });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(sessionOr401).toHaveBeenCalledWith({ requireCurrentUser: true, allowExpired: true });
    expect(queryMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated callers with 401", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const res = await GET(new Request("https://app-staging.factorylm.com/api/billing/portal/"));
    expect(res.status).toBe(401);
  });

  it("fails closed with 503 when staging has a live Stripe key", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_never_on_staging";
    const res = await POST(new Request("https://app-staging.factorylm.com/api/billing/portal/", { method: "POST" }));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "stripe_unavailable" });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("blocks an unpinned deployment before billing lookup even with a matching production URL and key", async () => {
    delete process.env.MIRA_BILLING_ENV;
    process.env.NEXTAUTH_URL = "https://app.factorylm.com";
    process.env.STRIPE_SECRET_KEY = "sk_live_fixture";
    const res = await POST(new Request("https://app.factorylm.com/api/billing/portal/", { method: "POST" }));
    expect(res.status).toBe(503);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("rejects cross-origin POSTs before billing lookup, including sibling sites", async () => {
    const res = await POST(new Request("https://app-staging.factorylm.com/api/billing/portal/", {
      method: "POST",
      headers: { Origin: "https://app.factorylm.com", "Sec-Fetch-Site": "same-site" },
    }));
    expect(res.status).toBe(403);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("refuses unknown origins and production overrides in staging", () => {
    expect(stripePortalModeAttestation("sk_live_test", "not a URL").consistent).toBe(false);
    expect(stripePortalModeAttestation("sk_live_test", "https://example.org").consistent).toBe(false);
    expect(stripePortalModeAttestation("sk_live_test", "https://app.factorylm.com", "staging").consistent).toBe(false);
  });

  it("returns 404 when the authenticated user has no Stripe customer record", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    const res = await POST(new Request("https://app-staging.factorylm.com/api/billing/portal/", { method: "POST" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "no_billing_account" });
  });

  it("creates a Stripe Billing Portal session scoped strictly to ctx.email and returns JSON on POST", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ url: "https://billing.stripe.com/p/session/test_abc" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const res = await POST(
      new Request("https://app-staging.factorylm.com/api/billing/portal/", {
        method: "POST",
        headers: { Accept: "application/json" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ url: "https://billing.stripe.com/p/session/test_abc" });
    expect(vi.mocked(sessionOr401)).toHaveBeenCalledWith({
      requireCurrentUser: true,
      allowExpired: true,
    });
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("LOWER(email) = LOWER($1)"), [
      "buyer@example.com",
    ]);
    const sqlText = String(queryMock.mock.calls[0]?.[0] ?? "");
    expect(sqlText).toContain("ORDER BY created_at DESC NULLS LAST");
    expect(sqlText).not.toContain("updated_at");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.stripe.com/v1/billing_portal/sessions",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining("customer=cus_test_123"),
      }),
    );
  });

  it("blocks cross-site GET billing portal navigation with 403 (CSRF protection)", async () => {
    const res = await GET(
      new Request("https://app-staging.factorylm.com/api/billing/portal/", {
        method: "GET",
        headers: { Accept: "text/html", "Sec-Fetch-Site": "cross-site" },
      }),
    );
    expect(res.status).toBe(403);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("rejects sessions missing an email with 401", async () => {
    vi.mocked(sessionOr401).mockResolvedValueOnce({
      userId: "u_1",
      tenantId: "t_1",
      email: "   ",
      role: "owner",
      status: "expired",
      plan: "solo_tech",
    } as never);
    const res = await POST(new Request("https://app-staging.factorylm.com/api/billing/portal/", { method: "POST" }));
    expect(res.status).toBe(401);
  });

  it("returns a 303 redirect on GET when browser sends Accept: text/html from same-origin", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ url: "https://billing.stripe.com/p/session/test_html" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const res = await GET(
      new Request("https://app-staging.factorylm.com/api/billing/portal/", {
        method: "GET",
        headers: { Accept: "text/html,application/xhtml+xml", "Sec-Fetch-Site": "same-origin" },
      }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://billing.stripe.com/p/session/test_html");
  });

  it("rejects untrusted non-Stripe portal URLs with 502", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ url: "https://evil.example/phish" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const res = await POST(new Request("https://app-staging.factorylm.com/api/billing/portal/", { method: "POST" }));
    expect(res.status).toBe(502);
  });
});
