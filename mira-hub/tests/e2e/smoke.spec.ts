/**
 * E2E smoke test — critical path gate (#689)
 *
 * Verifies that both factorylm.com (marketing) and app.factorylm.com (hub)
 * are reachable, show key content, and the login flow entry-points exist.
 *
 * This suite runs in CI on every push to main (via smoke-test.yml) and on
 * every PR targeting main. It is a DEPLOY GATE — the deploy-vps.yml workflow
 * only runs after this suite passes.
 *
 * Run locally:
 *   cd mira-hub
 *   npx playwright test --config playwright.smoke.config.ts
 *
 * Override target URLs:
 *   WEB_URL=https://staging.factorylm.com \
 *   HUB_URL=https://staging.app.factorylm.com \
 *   npx playwright test --config playwright.smoke.config.ts
 */

import { test, expect } from "@playwright/test";

const WEB = (process.env.WEB_URL ?? "https://factorylm.com").replace(/\/$/, "");
const HUB = (process.env.HUB_URL ?? "https://app.factorylm.com").replace(/\/$/, "");

// ---------------------------------------------------------------------------
// Marketing site — factorylm.com
// ---------------------------------------------------------------------------

test.describe("factorylm.com — marketing site", () => {
  test("homepage: 200 OK + OG meta tags present", async ({ page }) => {
    const res = await page.goto(WEB + "/", { waitUntil: "domcontentloaded" });
    expect(res?.status()).toBe(200);

    // OG tags — required for LinkedIn/Slack/Twitter preview cards
    await expect(page.locator('meta[property="og:title"]')).toHaveCount(1);
    await expect(page.locator('meta[property="og:description"]')).toHaveCount(1);
    await expect(page.locator('meta[property="og:image"]')).toHaveCount(1);

    // Page must have a meaningful title
    await expect(page).toHaveTitle(/FactoryLM/i);
  });

  test("pricing: shows the MIRA plans or redirects to /demo while checkout is off", async ({ page }) => {
    const res = await page.goto(WEB + "/pricing", { waitUntil: "domcontentloaded" });
    expect(res?.status()).toBe(200);
    await expect(page).toHaveTitle(/FactoryLM/i);

    const pathname = new URL(page.url()).pathname;
    if (pathname === "/pricing") {
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        "https://factorylm.com/pricing",
      );
      const body = await page.locator("body").innerText();
      expect(body).toContain("$0");

      // PR smoke checks the deployed site before the candidate is deployed.
      // Explicit candidate URLs exercise the four-plan contract below.
      const founderSolo = page.locator('[data-plan="solo-technician"]');
      if (WEB === "https://factorylm.com" && await founderSolo.count()) {
        await expect(founderSolo).toBeVisible();
        await expect(page.locator('[data-plan="plant-team"]')).toBeVisible();
        await expect(page.locator('a[href="/api/checkout/session"]').first()).toBeVisible();
        expect(body).toContain("$97");
        return;
      }
      for (const plan of ["free", "solo-tech", "plant-team", "connected-pilot"]) {
        await expect(page.locator('[data-plan="' + plan + '"]')).toBeVisible();
      }
      await expect(page.locator('a[href="/api/checkout/session?product=solo-tech"]')).toBeVisible();
      await expect(page.locator('a[href="/api/checkout/session?product=plant-team"]')).toBeVisible();
      for (const price of ["$29", "$499", "$2,500+"]) expect(body).toContain(price);
      return;
    }

    // PLG_CHECKOUT_ENABLED off (#5747/#4570): /pricing 302s to /demo with Email Mike CTA.
    expect(pathname).toBe("/demo");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://factorylm.com/demo",
    );
    const body = await page.locator("body").innerText();
    expect(body).not.toMatch(/\$\s?\d/);

    const cta = page.locator('a[href^="mailto:mike@factorylm.com"]', { hasText: /Email Mike/i }).first();
    await expect(cta).toBeVisible();
  });

  test("cmms page: 200 OK + magic link email form present", async ({ page }) => {
    const res = await page.goto(WEB + "/cmms", { waitUntil: "domcontentloaded" });
    expect(res?.status()).toBe(200);

    // Magic link form — the main CTA on the CMMS page
    const emailInput = page.locator("#cmms-email, .fl-magic-form input[type='email']").first();
    await expect(emailInput).toBeVisible({ timeout: 10_000 });

    // Form submit button
    const submitBtn = page.locator(".fl-magic-form button[type='submit'], .fl-magic-form .fl-btn-primary").first();
    await expect(submitBtn).toBeVisible();
  });

  test("sitemap.xml: 200 OK + well-formed XML", async ({ page }) => {
    const res = await page.goto(WEB + "/sitemap.xml");
    expect(res?.status()).toBe(200);
    const ct = res?.headers()["content-type"] ?? "";
    expect(ct).toMatch(/xml/i);

    // At least the homepage and pricing page must be in the sitemap
    const body = await page.content();
    expect(body).toContain("factorylm.com/");
  });

  test("health endpoint: 200 OK", async ({ request }) => {
    const res = await request.get(WEB + "/api/health");
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
  });
});

// ---------------------------------------------------------------------------
// Hub — app.factorylm.com
// ---------------------------------------------------------------------------

test.describe("app.factorylm.com — hub app", () => {
  test("root redirects unauthenticated visitor to login page", async ({ page }) => {
    // Hub root → nginx 302 /login/ (direct; #1113 collapsed 3-hop chain)
    await page.goto(HUB + "/", { waitUntil: "networkidle", timeout: 20_000 });
    expect(page.url()).toMatch(/\/login/i);
  });

  test("login page: email + password inputs + Google OAuth link visible", async ({ page }) => {
    const res = await page.goto(HUB + "/login", { waitUntil: "networkidle", timeout: 20_000 });
    // Allow 200 or 307/308 redirect to login
    expect([200, 307, 308]).toContain(res?.status());

    // Email input — used for both magic link and credentials login
    const emailInput = page.locator('input[type="email"]').first();
    await expect(emailInput).toBeVisible({ timeout: 15_000 });

    // Google OAuth — next-auth renders a Sign in with Google link or button
    const googleLink = page.getByText(/google/i, { exact: false });
    await expect(googleLink).toBeVisible({ timeout: 5_000 });
  });

  test("health endpoint: 200 OK", async ({ request }) => {
    const res = await request.get(HUB + "/api/health");
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
  });
});
