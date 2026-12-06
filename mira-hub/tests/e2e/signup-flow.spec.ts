/**
 * E2E signup-flow test — trial CTA + magic link + login gate (#108)
 *
 * Walks the critical acquisition path:
 *   factorylm.com/pricing  → /demo → Email Mike (no self-serve offer, #4570, #5747)
 *   factorylm.com/cmms     → magic link form → success / rate-limited
 *   app.factorylm.com/login → all 3 auth options visible
 *
 * Also spot-checks the /api/checkout endpoint health (returns 400 without
 * required params — the Stripe redirect itself requires a real tenant ID
 * from a payment-email link and cannot be completed in CI).
 *
 * Run locally:
 *   cd mira-hub
 *   npx playwright test --config playwright.signup.config.ts
 *
 * Override targets:
 *   WEB_URL=https://factorylm.com HUB_URL=https://app.factorylm.com \
 *   npx playwright test --config playwright.signup.config.ts
 */

import { test, expect } from "@playwright/test";

const WEB = (process.env.WEB_URL ?? "https://factorylm.com").replace(/\/$/, "");
const HUB = (process.env.HUB_URL ?? "https://app.factorylm.com").replace(/\/$/, "");

// The paid product does not exist yet: there is no live Stripe SKU for anonymous
// trial entry, so /api/checkout/session intentionally returns /pricing?checkout=error
// rather than 303ing to checkout.stripe.com. The checkout→Stripe assertion is
// NON-BLOCKING until a sellable product ships — set SMOKE_CHECKOUT_CHECK=1 (in
// smoke-test.yml) to re-enable it once checkout is live. Wayfinder #2577 / DC money-slice.
const RUN_CHECKOUT_CHECK = process.env.SMOKE_CHECKOUT_CHECK === "1";

// ---------------------------------------------------------------------------
// Pricing page — trial CTA + Stripe checkout gate
// ---------------------------------------------------------------------------

test.describe("factorylm.com/pricing — Option B checkout or contact CTA", () => {
  test("pricing serves Option B (four MIRA plans) when checkout is enabled, or routes to Mike on /demo", async ({
    page,
  }) => {
    const res = await page.goto(WEB + "/pricing", {
      waitUntil: "domcontentloaded",
    });
    expect(res?.status()).toBe(200);

    await expect(page.locator(".pricing-card.featured")).toHaveCount(0);
    await expect(page.locator('[data-cta="pricing-assessment"]')).toHaveCount(0);
    await expect(page.locator('a[href$="/buy"], a[href*="/buy?"]')).toHaveCount(0);

    const pathname = new URL(page.url()).pathname;
    if (pathname === "/pricing") {
      // Option B self-serve pricing when PLG_CHECKOUT_ENABLED is on.
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        "https://factorylm.com/pricing",
      );
      for (const plan of ["free", "solo-tech", "plant-team", "connected-pilot"]) {
        await expect(page.locator('[data-plan="' + plan + '"]')).toBeVisible();
      }
      await expect(page.locator('a[href="/api/checkout/session?product=solo-tech"]')).toBeVisible();
      await expect(page.locator('a[href="/api/checkout/session?product=plant-team"]')).toBeVisible();
      const body = await page.locator("body").innerText();
      expect(body).toContain("$0");
      for (const price of ["$29", "$499", "$2,500+"]) expect(body).toContain(price);
      expect(body).not.toMatch(/book assessment/i);
      return;
    }

    // PLG_CHECKOUT_ENABLED off (#4570/#5747): /pricing 302s to /demo.
    expect(pathname).toBe("/demo");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://factorylm.com/demo",
    );
    expect(await page.locator("body").innerText()).not.toMatch(/\$\s?\d|book assessment/i);

    const cta = page.locator('a[href^="mailto:mike@factorylm.com"]', { hasText: /Email Mike/i }).first();
    await expect(cta).toBeVisible();
  });

  test("checkout session API: 303 redirects to checkout.stripe.com", async ({
    request,
  }) => {
    // Non-blocking until a sellable product exists — see RUN_CHECKOUT_CHECK above.
    test.skip(!RUN_CHECKOUT_CHECK, "checkout→Stripe gate is off until a sellable product ships (set SMOKE_CHECKOUT_CHECK=1)");
    // GET /api/checkout/session creates a Stripe Checkout session and 303s
    // to checkout.stripe.com — no tenant ID required (anonymous trial entry).
    const res = await request.get(WEB + "/api/checkout/session?product=plant-team", {
      maxRedirects: 0,
    });
    expect(res.status()).toBe(303);
    const location = res.headers()["location"] ?? "";
    expect(location).toMatch(/checkout\.stripe\.com/i);
  });
});

// ---------------------------------------------------------------------------
// CMMS page — magic link form
// ---------------------------------------------------------------------------

test.describe("factorylm.com/cmms — magic link form", () => {
  test("invalid email shows client-side validation error", async ({ page }) => {
    await page.goto(WEB + "/cmms", { waitUntil: "domcontentloaded" });

    const emailInput = page.locator("#cmms-email");
    await expect(emailInput).toBeVisible({ timeout: 10_000 });

    // Submit with a clearly invalid email — should trigger client-side check.
    await emailInput.fill("not-an-email");
    await page.locator("#fl-magic-submit").click();

    const errEl = page.locator("#fl-form-error");
    await expect(errEl).toContainText(/doesn't look right/i, {
      timeout: 5_000,
    });
  });

  test("valid email submits and shows success (or rate-limited on repeat runs)", async ({
    page,
  }) => {
    await page.goto(WEB + "/cmms", { waitUntil: "domcontentloaded" });

    const emailInput = page.locator("#cmms-email");
    await expect(emailInput).toBeVisible({ timeout: 10_000 });

    // ci-smoke@example.com: RFC-2606 reserved domain — Resend will not
    // deliver, but the API returns 200 and a tenant is created as 'pending'.
    await emailInput.fill("ci-smoke@example.com");
    await page.locator("#fl-magic-submit").click();

    // Two acceptable outcomes:
    //   200 success  → form hidden, #fl-form-success visible
    //   429 rate-limited → error says "Check your inbox"
    // On a 429 the page keeps a HIDDEN #fl-form-success in the DOM alongside
    // the visible #fl-form-error, so a bare `success.or(rateLimited)` matches
    // two elements and toBeVisible() trips Playwright strict mode. The two
    // outcomes are mutually exclusive in *visibility*, so filter the union to
    // the visible element — exactly one matches regardless of which outcome.
    const success = page.locator("#fl-form-success");
    const rateLimited = page
      .locator("#fl-form-error")
      .filter({ hasText: /check your inbox/i });

    await expect(
      success.or(rateLimited).filter({ visible: true }),
    ).toBeVisible({ timeout: 15_000 });
  });
});

// ---------------------------------------------------------------------------
// Hub login — all 3 auth options
// ---------------------------------------------------------------------------

test.describe("app.factorylm.com/login — auth options", () => {
  test("login page: magic link email, Google OAuth, and password sign-in all present", async ({
    page,
  }) => {
    const res = await page.goto(HUB + "/login", {
      waitUntil: "networkidle",
      timeout: 20_000,
    });
    // Allow 200 or redirect to login
    expect([200, 307, 308]).toContain(res?.status());

    // 1. Magic link email input — primary auth method
    const emailInput = page.locator('input[type="email"]').first();
    await expect(emailInput).toBeVisible({ timeout: 15_000 });

    // 2. Google OAuth button
    const googleBtn = page.getByText(/google/i, { exact: false });
    await expect(googleBtn).toBeVisible({ timeout: 5_000 });

    // 3. Password sign-in toggle — the password input is revealed on click;
    //    check the toggle text is present rather than the hidden input.
    const passwordToggle = page.getByText(/sign in with password/i, {
      exact: false,
    });
    await expect(passwordToggle).toBeVisible({ timeout: 5_000 });
  });
});
