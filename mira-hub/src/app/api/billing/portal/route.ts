import { NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import pool from "@/lib/db";
import { stripePortalModeAttestation } from "@/capabilities/stripe-portal-mode";

export const dynamic = "force-dynamic";

function resolveHubReturnUrl(): string {
  // The mode guard has already verified this exact origin.
  return new URL("/upgrade/", process.env.NEXTAUTH_URL).href;
}

function isTrustedStripePortalUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.port &&
      (parsed.hostname === "billing.stripe.com" ||
        parsed.hostname.endsWith(".billing.stripe.com"))
    );
  } catch {
    return false;
  }
}

async function handleBillingPortal(req: Request, allowHtmlRedirect: boolean) {
  {
    const fetchSite = (req.headers.get("sec-fetch-site") || "").trim().toLowerCase();
    const origin = req.headers.get("origin");
    const source = process.env.NEXTAUTH_URL;
    let matchesOrigin = !origin;
    if (origin && source) {
      try { matchesOrigin = new URL(source).origin === origin; } catch { matchesOrigin = false; }
    }
    if (!matchesOrigin || (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) {
      return NextResponse.json(
        { error: "Cross-site billing portal navigation is not allowed" },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }
  }

  const ctx = await sessionOr401({ requireCurrentUser: true, allowExpired: true });
  if (ctx instanceof NextResponse) return ctx;

  if (req.method === "GET" && new URL(req.url).searchParams.get("view") === "status") {
    return NextResponse.json({ status: ctx.status, plan: ctx.plan }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  const userEmail = (ctx.email ?? "").trim();
  if (!userEmail) {
    return NextResponse.json(
      { error: "Authenticated account email is missing" },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json(
      { error: "Billing lookup unavailable (DB not configured)" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const att = stripePortalModeAttestation();
  if (!att.consistent) {
    return NextResponse.json(
      {
        error: "Stripe billing portal is not available in this environment",
        code: "stripe_unavailable",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const stripeKey = (process.env.STRIPE_SECRET_KEY ?? "").trim();

  // Strictly match the authenticated user's own email so no tenant member can
  // open another user's Stripe Customer Portal (zero cross-account IDOR).
  // Note: `plg_tenants` has `created_at` (no `updated_at` column).
  let stripeCustomerId: string | null = null;
  try {
    const { rows } = await pool.query<{ stripe_customer_id: string | null }>(
      `SELECT stripe_customer_id
         FROM plg_tenants
        WHERE LOWER(email) = LOWER($1)
          AND stripe_customer_id IS NOT NULL
          AND TRIM(stripe_customer_id) <> ''
        ORDER BY created_at DESC NULLS LAST
        LIMIT 1`,
      [userEmail],
    );
    stripeCustomerId = rows[0]?.stripe_customer_id?.trim() || null;
  } catch (err) {
    console.error("[api/billing/portal] DB lookup failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { error: "Unable to look up billing account" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (!stripeCustomerId) {
    return NextResponse.json(
      {
        error: "No Stripe billing account found for this user",
        code: "no_billing_account",
      },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  const params = new URLSearchParams({
    customer: stripeCustomerId,
    return_url: resolveHubReturnUrl(),
  });

  try {
    const stripeRes = await fetch("https://api.stripe.com/v1/billing_portal/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });

    if (!stripeRes.ok) {
      console.error("[api/billing/portal] Stripe API returned HTTP", stripeRes.status);
      return NextResponse.json(
        { error: "Failed to create billing portal session" },
        { status: 502, headers: { "Cache-Control": "no-store" } },
      );
    }

    const payload = (await stripeRes.json()) as { url?: unknown };
    if (!isTrustedStripePortalUrl(payload.url)) {
      return NextResponse.json(
        { error: "Invalid billing portal URL returned by Stripe" },
        { status: 502, headers: { "Cache-Control": "no-store" } },
      );
    }

    if (allowHtmlRedirect && (req.headers.get("accept") || "").includes("text/html")) {
      return NextResponse.redirect(payload.url, {
        status: 303,
        headers: { "Cache-Control": "no-store" },
      });
    }

    return NextResponse.json(
      { url: payload.url },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("[api/billing/portal] Stripe request failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { error: "Failed to contact Stripe billing portal" },
      { status: 502, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function GET(req: Request) {
  return handleBillingPortal(req, true);
}

export async function POST(req: Request) {
  return handleBillingPortal(req, false);
}
