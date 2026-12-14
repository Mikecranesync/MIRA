/**
 * V&V Web + Mobile + Tablet surface acceptance checks (read-only / non-destructive).
 *
 * Runs against both Staging (after deploy-staging.yml) and Production (after
 * deploy-vps.yml) to prove the deployed build is reachable, reports the exact
 * expected SHA, protects unauthenticated routes, and renders cleanly with zero
 * horizontal overflow across desktop web, mobile phone, and landscape tablet.
 */

import { test, expect } from "@playwright/test";

const HUB = (process.env.HUB_URL ?? "https://app-staging.factorylm.com").replace(/\/$/, "");
const WEB = (process.env.WEB_URL ?? "").replace(/\/$/, "");
const EXPECT_GIT_SHA = (process.env.EXPECT_GIT_SHA ?? "").trim().toLowerCase();

// A staging redirect can reach production on the very same commit. Keep browser
// traffic on the two staging origins and check the final origin of every page.
if (HUB === "https://app-staging.factorylm.com") {
  test.use({
    serviceWorkers: "block",
    launchOptions: {
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE app-staging.factorylm.com, EXCLUDE staging.factorylm.com"],
    },
  });
  test.beforeEach(async ({ context }) => {
    if (WEB) expect(WEB).toBe("https://staging.factorylm.com");
    await context.route("**/*", route => {
      const origin = new URL(route.request().url()).origin;
      return origin === HUB || origin === WEB ? route.continue() : route.abort();
    });
  });
}

test.describe("Hub V&V surface acceptance", () => {
  test("health endpoint reports ok + valid 40-char gitSha (and matches expected SHA when pinned)", async ({
    request,
  }) => {
    const res = await request.get(`${HUB}/api/health/`, { maxRedirects: 0 });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      status?: string;
      gitSha?: string;
      version?: string;
      builtAt?: string;
    };
    expect(body.status).toBe("ok");
    expect(body.gitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(body.version).toBeTruthy();
    expect(body.builtAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    if (EXPECT_GIT_SHA) {
      expect(body.gitSha).toBe(EXPECT_GIT_SHA);
    }
  });

  test("unauthenticated /api/documents returns 401 (tenant gate holds)", async ({ request }) => {
    let res = await request.get(`${HUB}/api/documents`, { maxRedirects: 0 });
    if ([307, 308].includes(res.status())) {
      const location = new URL(res.headers().location, HUB).href;
      expect(location).toBe(`${HUB}/api/documents/`);
      res = await request.get(location, { maxRedirects: 0 });
    }
    expect(res.status()).toBe(401);
  });

  test("login renders visibly with zero horizontal overflow and no uncaught page errors", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const res = await page.goto(`${HUB}/login`, { waitUntil: "networkidle", timeout: 25_000 });
    expect([200, 307, 308]).toContain(res?.status());

    expect(new URL(page.url()).origin).toBe(HUB);
    const emailInput = page.locator('input[type="email"]').first();
    await expect(emailInput).toBeVisible({ timeout: 15_000 });

    const googleEntry = page.getByText(/google/i, { exact: false }).first();
    await expect(googleEntry).toBeVisible({ timeout: 10_000 });

    const layout = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth + 2);
    expect(pageErrors).toEqual([]);
  });

  test("/v3 redirects unauthenticated visitor cleanly to /login", async ({ page }) => {
    const res = await page.goto(`${HUB}/v3/`, { waitUntil: "networkidle", timeout: 25_000 });
    expect(res?.status()).toBeLessThan(500);
    expect(new URL(page.url()).origin).toBe(HUB);
    expect(new URL(page.url()).pathname).toMatch(/^\/login\/?$/);
  });
});

test.describe("Marketing site V&V surface acceptance (when WEB_URL is set)", () => {
  test.skip(!WEB, "WEB_URL not provided for this environment");

  test("homepage renders 200 OK with zero horizontal overflow", async ({ page }) => {
    const res = await page.goto(`${WEB}/`, { waitUntil: "domcontentloaded", timeout: 20_000 });
    expect(res?.status()).toBe(200);
    expect(new URL(page.url()).origin).toBe(WEB);
    await expect(page).toHaveTitle(/FactoryLM/i);

    const layout = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth + 2);
  });

  test("marketing health endpoint returns 200 ok", async ({ request }) => {
    const res = await request.get(`${WEB}/api/health`, { maxRedirects: 0 });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { status?: string; gitSha?: string };
    expect(body.status).toBe("ok");
    if (EXPECT_GIT_SHA) expect(body.gitSha).toBe(EXPECT_GIT_SHA);
  });
});
