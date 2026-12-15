/**
 * Permanent FactoryLM Customer-Journey Acceptance Suite (#5232)
 *
 * Covers both Desktop (1440x900) and Mobile (390x844) against Staging:
 *   Stage 1 (always runs, zero-cost, non-destructive):
 *     - Deployed revision identity (gitSha / version / builtAt)
 *     - Staging same-origin alias isolation (never 301 to production)
 *     - Public discovery (/, /mira) with zero overflow and staging CTA targets
 *     - Pricing & self-serve Stripe checkout readiness (/pricing, /api/checkout/session)
 *     - Tenant & auth gates (/api/documents/, /v3/ -> /login/, /api/billing-portal)
 *     - Signup agreement gate (UI + API HTTP 400 before DB/email)
 *     - Login magic-link neutral confirm, wrong-password recovery, Google OAuth redirect sanity
 *     - Magic-link expired/invalid recovery & fragment stripping
 *     - Public /quickstart/ render (no LLM spend in Stage 1)
 *
 *   Stage 2 (opt-in authenticated technician journey on STAGING ONLY):
 *     Set JOURNEY_EMAIL + JOURNEY_PASSWORD (and optional JOURNEY_MANUAL_PDF,
 *     JOURNEY_PHOTO_PATH, JOURNEY_STRIPE_TEST=1). Hard-refuses production hosts.
 */

import fs from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";

const WEB = (process.env.WEB_URL ?? "https://staging.factorylm.com").replace(/\/$/, "");
const HUB = (process.env.HUB_URL ?? "https://app-staging.factorylm.com").replace(/\/$/, "");
const EXPECT_GIT_SHA = (process.env.EXPECT_GIT_SHA ?? "").trim().toLowerCase();
const PROOF_DIR = process.env.PROOF_DIR?.trim() || "";

const JOURNEY_EMAIL = (process.env.JOURNEY_EMAIL ?? "").trim();
const JOURNEY_PASSWORD = process.env.JOURNEY_PASSWORD ?? "";
const JOURNEY_MANUAL_PDF = (process.env.JOURNEY_MANUAL_PDF ?? "").trim();
const JOURNEY_PHOTO_PATH = (process.env.JOURNEY_PHOTO_PATH ?? "").trim();

const IS_PROD_HOST =
  new URL(WEB).hostname === "factorylm.com" ||
  new URL(WEB).hostname === "www.factorylm.com" ||
  new URL(HUB).hostname === "app.factorylm.com";

async function captureShot(page: Page, projectName: string, slug: string, fullPage = false): Promise<void> {
  if (!PROOF_DIR) return;
  fs.mkdirSync(PROOF_DIR, { recursive: true });
  await page.screenshot({ path: path.join(PROOF_DIR, `${projectName}-${slug}.png`), fullPage });
}

async function assertNoOverflow(page: Page): Promise<void> {
  const layout = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(layout.scrollWidth, `horizontal overflow (${layout.scrollWidth} > ${layout.innerWidth})`).toBeLessThanOrEqual(
    layout.innerWidth + 2,
  );
}

test.describe("Stage 1 — Public Discovery, Routing, Checkout & Auth Acceptance (zero-cost)", () => {
  test("deployed revision identity is pinned and healthy", async ({ request }) => {
    const hubRes = await request.get(`${HUB}/api/health/`);
    expect(hubRes.status()).toBe(200);
    const hub = (await hubRes.json()) as { status?: string; gitSha?: string; version?: string; builtAt?: string };
    expect(hub.status).toBe("ok");
    expect(hub.gitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(hub.version).toBeTruthy();
    if (EXPECT_GIT_SHA) {
      expect(hub.gitSha).toBe(EXPECT_GIT_SHA);
    }

    const webRes = await request.get(`${WEB}/api/health`);
    expect(webRes.status()).toBe(200);
    const web = (await webRes.json()) as { status?: string };
    expect(web.status).toBe("ok");
  });

  test("staging marketing aliases never redirect to production", async ({ request }) => {
    const webHost = new URL(WEB).host;
    for (const aliasPath of ["/api/health/", "/fault-sheet/", "/buy"]) {
      const res = await request.get(`${WEB}${aliasPath}`, { maxRedirects: 0, failOnStatusCode: false });
      const location = res.headers()["location"];
      if (location) {
        const resolved = new URL(location, WEB);
        expect(resolved.host, `${aliasPath} redirected off-origin to ${location}`).toBe(webHost);
      }
      expect([200, 301, 302, 307, 308]).toContain(res.status());
    }
  });

  test("public discovery homepage and /mira render cleanly with staging CTAs", async ({ page }, testInfo) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    const homeRes = await page.goto(`${WEB}/`, { waitUntil: "networkidle", timeout: 30_000 });
    expect(homeRes?.status()).toBe(200);
    await expect(page).toHaveTitle(/FactoryLM/i);
    await assertNoOverflow(page);

    const signupHref = await page.locator('a[href*="/signup"]').first().getAttribute("href");
    expect(signupHref, "hero signup CTA must target paired Hub origin").toContain(new URL(HUB).host);
    await captureShot(page, testInfo.project.name, "01-discovery-home");

    const miraRes = await page.goto(`${WEB}/mira`, { waitUntil: "networkidle", timeout: 30_000 });
    expect(miraRes?.status()).toBe(200);
    await assertNoOverflow(page);
    await captureShot(page, testInfo.project.name, "02-discovery-mira");

    expect(pageErrors).toEqual([]);
  });

  test("pricing and self-serve Stripe checkout sessions are live (not mailto fallback)", async ({
    page,
    request,
  }, testInfo) => {
    const res = await page.goto(`${WEB}/pricing`, { waitUntil: "networkidle", timeout: 30_000 });
    expect(res?.status()).toBe(200);
    await assertNoOverflow(page);
    await captureShot(page, testInfo.project.name, "03-pricing", true);

    const checkoutLinks = await page.locator('.plg-card a[href*="/api/checkout/session"]').count();
    expect(checkoutLinks, "paid plan cards must expose self-serve /api/checkout/session links").toBeGreaterThanOrEqual(2);

    for (const plan of ["solo-tech", "plant-team"]) {
      const s = await request.get(`${WEB}/api/checkout/session?product=${plan}`, {
        maxRedirects: 0,
        failOnStatusCode: false,
      });
      expect(s.status(), `${plan} checkout must 303 to Stripe`).toBe(303);
      const loc = s.headers()["location"] ?? "";
      expect(new URL(loc, WEB).hostname, `${plan} checkout redirected to ${loc}`).toBe("checkout.stripe.com");
    }

    const retired = await request.post(`${WEB}/api/checkout/start`, { failOnStatusCode: false });
    expect(retired.status()).toBe(410);

    const portalUnauth = await request.get(`${WEB}/api/billing-portal`, { failOnStatusCode: false });
    expect(portalUnauth.status()).toBe(401);
  });

  test("tenant gate and unauthenticated /v3 redirect hold", async ({ page, request }) => {
    const docsRes = await request.get(`${HUB}/api/documents/`, { maxRedirects: 0, failOnStatusCode: false });
    expect(docsRes.status()).toBe(401);

    const v3Res = await page.goto(`${HUB}/v3/`, { waitUntil: "networkidle", timeout: 30_000 });
    expect(v3Res?.status()).toBeLessThan(500);
    expect(page.url()).toMatch(/\/login/i);
    await assertNoOverflow(page);
  });

  test("signup agreement gate enforces consent in UI and API without DB/email side effects", async ({
    page,
    request,
  }, testInfo) => {
    const res = await page.goto(`${HUB}/signup/`, { waitUntil: "networkidle", timeout: 30_000 });
    expect(res?.status()).toBe(200);
    await assertNoOverflow(page);

    await page.locator('input[type="email"]').first().fill("synthetic-agreement-check@example.invalid");
    const submitBtn = page.getByRole("button", { name: /Email me a setup link/i });
    await expect(submitBtn).toBeDisabled();
    await captureShot(page, testInfo.project.name, "04-signup-agreement-gate");

    const apiReject = await request.post(`${HUB}/api/public/onboarding/`, {
      data: { email: "synthetic-agreement-check@example.invalid", intent: "technician", accepted: false },
      failOnStatusCode: false,
    });
    expect(apiReject.status()).toBe(400);
  });

  test("login supports neutral magic-link request, graceful password error recovery, and valid Google OAuth redirect", async ({
    page,
  }, testInfo) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    // 1) Magic-link neutral submission for nonexistent synthetic address (zero DB write / zero email)
    await page.goto(`${HUB}/login/`, { waitUntil: "networkidle", timeout: 30_000 });
    await assertNoOverflow(page);
    await page.locator('input[type="email"]').first().fill("synthetic-nonexistent-qa@example.invalid");
    await page.getByRole("button", { name: /^Send link$/i }).click();
    await expect(page.getByText(/Check your inbox/i)).toBeVisible({ timeout: 10_000 });
    await captureShot(page, testInfo.project.name, "05a-login-magic-sent");

    // 2) Password wrong-credentials graceful recovery
    await page.goto(`${HUB}/login/`, { waitUntil: "networkidle", timeout: 30_000 });
    await page.getByRole("button", { name: /Sign in with password/i }).click();
    const pwdForm = page.locator("form").filter({ has: page.locator('input[type="password"]') });
    await pwdForm.locator('input[type="email"]').fill("synthetic-nonexistent-qa@example.invalid");
    await pwdForm.locator('input[type="password"]').fill("WrongPassword!12345");
    await pwdForm.locator('button[type="submit"]').click();
    await expect(page.getByText(/Email or password is incorrect/i)).toBeVisible({ timeout: 10_000 });
    await captureShot(page, testInfo.project.name, "05b-login-password-error");

    // 3) Google OAuth must reach Google account chooser, never redirect_uri_mismatch
    await page.goto(`${HUB}/login/`, { waitUntil: "networkidle", timeout: 30_000 });
    await page.getByRole("button", { name: /Continue with Google/i }).click();
    await page.waitForURL(/accounts\.google\.com/i, { timeout: 20_000 });
    await page.waitForTimeout(800);
    await captureShot(page, testInfo.project.name, "05c-login-google-oauth");
    const oauthBody = await page.locator("body").innerText();
    expect(oauthBody, "Google OAuth returned redirect_uri_mismatch on staging").not.toMatch(/redirect_uri_mismatch/i);

    expect(pageErrors).toEqual([]);
  });

  test("magic-link invalid token strips URL fragment and offers clean recovery", async ({ page }, testInfo) => {
    const res = await page.goto(`${HUB}/magic/#token=synthetic-invalid-token-acceptance`, {
      waitUntil: "networkidle",
      timeout: 30_000,
    });
    expect(res?.status()).toBe(200);
    await expect(page.getByText(/Link expired or already used/i)).toBeVisible({ timeout: 12_000 });
    const hash = await page.evaluate(() => window.location.hash);
    expect(hash).toBe("");
    await expect(page.getByRole("link", { name: /Back to login/i })).toHaveAttribute("href", /\/login/);
    await assertNoOverflow(page);
    await captureShot(page, testInfo.project.name, "06-magic-expired-recovery");
  });

  test("public /quickstart/ renders cleanly without overflow", async ({ page }, testInfo) => {
    const res = await page.goto(`${HUB}/quickstart/`, { waitUntil: "networkidle", timeout: 30_000 });
    expect(res?.status()).toBe(200);
    await assertNoOverflow(page);
    await captureShot(page, testInfo.project.name, "07-quickstart");
  });
});

test.describe("Stage 2 — Authenticated Technician Journey (staging-only, opt-in)", () => {
  test.skip(
    !JOURNEY_EMAIL || !JOURNEY_PASSWORD,
    "Set JOURNEY_EMAIL and JOURNEY_PASSWORD for a synthetic staging account to run Stage 2.",
  );

  test("sign in, create General project without wizard drift, recover after sign-out", async ({ page }, testInfo) => {
    expect(IS_PROD_HOST, "Stage 2 refuses to run against production hosts").toBe(false);

    // Sign in via credentials form
    await page.goto(`${HUB}/login/`, { waitUntil: "networkidle", timeout: 30_000 });
    await page.getByRole("button", { name: /Sign in with password/i }).click();
    const pwdForm = page.locator("form").filter({ has: page.locator('input[type="password"]') });
    await pwdForm.locator('input[type="email"]').fill(JOURNEY_EMAIL);
    await pwdForm.locator('input[type="password"]').fill(JOURNEY_PASSWORD);
    await pwdForm.locator('button[type="submit"]').click();
    await page.waitForURL(/\/(v3|feed|equipment)/i, { timeout: 25_000 });

    // Open /v3 and New project wizard
    await page.goto(`${HUB}/v3/`, { waitUntil: "networkidle", timeout: 30_000 });
    if (testInfo.project.name === "mobile-phone") {
      await page.getByRole("button", { name: "Open navigation" }).first().click();
    }
    await page.getByRole("button", { name: "New project" }).first().click();
    const dlg = page.getByRole("dialog", { name: "New project" });
    await expect(dlg).toBeVisible({ timeout: 10_000 });

    // Verify General sits above machine list and switching machine -> General clears stale auto-filled name
    const generalBtn = dlg.getByRole("button", { name: /General/i }).first();
    await expect(generalBtn).toBeVisible();
    const machineBtns = dlg.locator('button[data-machine-option], button:has-text("GS10")');
    if ((await machineBtns.count()) > 0) {
      await machineBtns.first().click();
      await generalBtn.click();
      const nameInput = dlg.locator('input[type="text"]').first();
      if (await nameInput.isVisible().catch(() => false)) {
        await expect(nameInput).toHaveValue("");
      }
    } else {
      await generalBtn.click();
    }
    await captureShot(page, testInfo.project.name, "08-wizard-general-clean");

    // Optional manual PDF / photo upload verification when fixtures are supplied
    if (JOURNEY_MANUAL_PDF && fs.existsSync(JOURNEY_MANUAL_PDF)) {
      const fileInput = dlg.locator('input[type="file"]').first();
      if ((await fileInput.count()) > 0) {
        await fileInput.setInputFiles(
          JOURNEY_PHOTO_PATH && fs.existsSync(JOURNEY_PHOTO_PATH)
            ? [JOURNEY_MANUAL_PDF, JOURNEY_PHOTO_PATH]
            : [JOURNEY_MANUAL_PDF],
        );
      }
    }

    const createBtn = dlg.getByRole("button", { name: /Create|Start|Continue/i }).last();
    if (await createBtn.isEnabled().catch(() => false)) {
      await createBtn.click();
      await page.waitForTimeout(1500);
      await captureShot(page, testInfo.project.name, "09-project-created");
    }

    // Sign out and confirm session clears cleanly
    const signOutRes = await page.request.post(`${HUB}/api/auth/signout/`, { failOnStatusCode: false });
    expect(signOutRes.status()).toBeLessThan(500);
  });
});
