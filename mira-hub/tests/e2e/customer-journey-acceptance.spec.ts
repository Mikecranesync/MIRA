/**
 * Permanent FactoryLM Customer-Journey Acceptance Suite (#5232)
 *
 * ZERO-SKIP, FAIL-CLOSED CONTRACT:
 *   - No `test.skip(...)` for any mandatory customer outcome.
 *   - No conditional `if` fallbacks that let missing machines, uploads,
 *     project creation, citations, payments, revocations, or work recovery pass.
 *   - Expected Web AND Hub git SHAs are mandatory (`EXPECT_WEB_GIT_SHA`,
 *     `EXPECT_HUB_GIT_SHA`).
 *   - Strict staging host allowlist + Playwright network interceptor hard-aborts
 *     any accidental production request/redirect or live Stripe session.
 *   - Keeps provider screens out of automatic media and stores only explicit
 *     screenshots of approved synthetic workspace and public screens.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { test as base, expect, type Page, type APIRequestContext, type BrowserContext } from "@playwright/test";
import { getDocumentProxy } from "unpdf";
import type { EvidenceCitation } from "../../src/lib/notebook-chat-types";
import {
  ALLOWED_STAGING_HUB_ORIGINS,
  ALLOWED_STAGING_WEB_ORIGINS,
  assertIngestionAndCitationGrounding,
  assertLogoutAndWorkRecovery,
  assertNoSecretsInArtifact,
  assertSubscriptionLifecycle,
  assertWizardStabilityAndNameCleanup,
  extractVerifiedLinkFromEmail,
  installStagingNetworkGuard,
  requireMandatoryJourneyConfig,
  resolveStagingAlias,
  sanitizeEvidence,
  type HealthIdentity,
  type MandatoryJourneyConfig,
  type PlanEntitlementSnapshot,
} from "./customer-journey-guards";
import { journeyChromiumArgs, startJourneyEgress, type JourneyEgress } from "./customer-journey-egress";
import {
  DEPLOYMENT_END, DEPLOYMENT_START, JOURNEY_CASES, loadStagingJourneyDeployment, observeJourneyDeployment,
} from "./customer-journey-deployment";

const test = base.extend<object, { journeyEgress: JourneyEgress }>({
  journeyEgress: [async ({}, provide) => {
    const proxy = await startJourneyEgress(new Set([...ALLOWED_STAGING_WEB_ORIGINS, ...ALLOWED_STAGING_HUB_ORIGINS]));
    try {
      await provide(proxy);
    } finally {
      await proxy.close();
    }
    expect(proxy.blocked, "Chromium must stay within the staging egress allowlist").toEqual([]);
  }, { scope: "worker" }],
  browser: [async ({ browserName, playwright, headless, channel, launchOptions, journeyEgress }, provide) => {
    if (browserName !== "chromium") throw new Error("Staging acceptance requires local Chromium");
    const args = (launchOptions.args ?? []).filter((arg) => !arg.startsWith("--host-resolver-rules="));
    const browser = await playwright.chromium.launch({
      ...launchOptions,
      headless,
      channel,
      proxy: journeyEgress.proxy,
      args: [...args, ...journeyChromiumArgs],
    });
    try {
      await provide(browser);
    } finally {
      await browser.close();
    }
  }, { scope: "worker" }],
});


const STRIPE_TEST_CARD_NUMBER = "4242424242424242";
const STRIPE_TEST_CARD_EXP = "12/34";
const STRIPE_TEST_CARD_CVC = "424";
const NO_REDIRECTS = { maxRedirects: 0, failOnStatusCode: false } as const;

function allowedOriginsFor(cfg: MandatoryJourneyConfig): Set<string> {
  return new Set([new URL(cfg.webUrl).origin, new URL(cfg.hubUrl).origin]);
}

async function sanitizedShot(page: Page, cfg: MandatoryJourneyConfig, projectName: string, slug: string, fullPage = false): Promise<string | null> {
  if (!cfg.proofDir) return null;
  // Never photograph an unstripped #token=... fragment in the location bar/UI.
  await page.evaluate(() => {
    if (window.location.hash.includes("token=")) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }).catch(() => {});
  fs.mkdirSync(cfg.proofDir, { recursive: true });
  const filename = `${projectName}-${slug}.png`;
  await page.screenshot({ path: path.join(cfg.proofDir, filename), fullPage, mask: [
    page.locator('input[type="email"], input[type="password"], input[autocomplete*="cc-"]'),
    page.getByText(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i),
  ] });
  return filename;
}

async function assertNoOverflow(page: Page): Promise<void> {
  const layout = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    layout.scrollWidth,
    `horizontal overflow detected (${layout.scrollWidth} > ${layout.innerWidth})`,
  ).toBeLessThanOrEqual(layout.innerWidth + 2);
}

async function requireDeployedIdentity(request: APIRequestContext) {
  const cfg = requireMandatoryJourneyConfig();
  if (!cfg.proofDir || !process.env.PROOF_JSON_OUT?.trim()) {
    throw new Error("An output directory and run receipt are required. Use run-customer-journey.sh.");
  }
  const deploy = loadStagingJourneyDeployment(cfg);
  const options = { ...NO_REDIRECTS, headers: { "cache-control": "no-cache" } };
  const [web, hub] = await Promise.all([
    request.get(cfg.webUrl + "/api/health", options),
    request.get(cfg.hubUrl + "/api/health/", options),
  ]);
  expect(web.status(), "Web version endpoint").toBe(200);
  expect(hub.status(), "Hub version endpoint").toBe(200);
  return observeJourneyDeployment(deploy, await web.json() as HealthIdentity, await hub.json() as HealthIdentity);
}

/**
 * Polls the configured staging test-mailbox API until an email addressed to
 * `recipient` arrives after `sinceMs` containing a valid staging fragment link.
 * Supports generic JSON mailbox APIs (`{ messages: [{ html, text, subject, createdAt }] }`
 * or array responses) and Mailpit (`/api/v1/search?query=to:<email>`).
 */
async function pollInboxForLink(
  request: APIRequestContext,
  cfg: MandatoryJourneyConfig,
  recipient: string,
  kind: "onboarding" | "login",
  sinceMs: number,
  timeoutMs = 60_000,
): Promise<{ url: string; redactedUrl: string }> {
  const deadline = Date.now() + timeoutMs;
  const headers: Record<string, string> = { accept: "application/json" };
  if (cfg.inboxApiToken) headers.authorization = `Bearer ${cfg.inboxApiToken}`;

  while (Date.now() < deadline) {
    const queryUrl = new URL(cfg.inboxApiUrl);
    queryUrl.searchParams.set("to", recipient);
    const res = await request.get(queryUrl.toString(), { ...NO_REDIRECTS, headers });
    if (res.status() === 200) {
      const payload = (await res.json()) as unknown;
      const list: Array<Record<string, unknown>> = Array.isArray(payload)
        ? (payload as Array<Record<string, unknown>>)
        : Array.isArray((payload as { messages?: unknown }).messages)
          ? ((payload as { messages: Array<Record<string, unknown>> }).messages)
          : Array.isArray((payload as { items?: unknown }).items)
            ? ((payload as { items: Array<Record<string, unknown>> }).items)
            : [];
      for (const item of list) {
        const createdRaw = String(item.createdAt ?? item.created ?? item.date ?? "");
        const createdMs = createdRaw ? Date.parse(createdRaw) : Number.NaN;
        if (!Number.isNaN(createdMs) && createdMs + 5_000 < sinceMs) continue;
        const body = `${String(item.html ?? "")}\n${String(item.text ?? "")}\n${String(item.body ?? "")}`;
        try {
          return extractVerifiedLinkFromEmail(body, new URL(cfg.hubUrl).origin, kind);
        } catch {
          // keep scanning newer messages
        }
      }
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`Timed out waiting ${timeoutMs}ms for real ${kind} email in staging test inbox`);
}

type AccountSnapshot = PlanEntitlementSnapshot & { id: string; email: string };

async function fetchEntitlements(page: Page, hubUrl: string): Promise<{ status: number; body: AccountSnapshot | null }> {
  const res = await page.request.get(`${hubUrl}/api/me/`, NO_REDIRECTS);
  if (res.status() !== 200) return { status: res.status(), body: null };
  return { status: 200, body: (await res.json()) as AccountSnapshot };
}

async function waitForPlanTier(
  page: Page,
  hubUrl: string,
  predicate: (snap: PlanEntitlementSnapshot) => boolean,
  label: string,
  timeoutMs = 45_000,
): Promise<AccountSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last: AccountSnapshot | null = null;
  while (Date.now() < deadline) {
    const res = await fetchEntitlements(page, hubUrl);
    if (res.status === 200 && res.body) {
      last = res.body;
      if (predicate(res.body)) return res.body;
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`Timed out waiting for entitlement state "${label}"; last observed tier: ${last?.entitlements.tier ?? "none"}`);
}

async function clickSignOut(page: Page, isMobile: boolean): Promise<void> {
  if (isMobile) {
    const navBtn = page.getByRole("button", { name: /open navigation/i }).first();
    if (await navBtn.isVisible().catch(() => false)) {
      await navBtn.click();
    }
  }
  const signOutBtn = page.getByRole("button", { name: /^Sign out$/i }).first();
  await expect(signOutBtn, "Sign out button must be visible in workspace UI").toBeVisible({ timeout: 15_000 });
  await signOutBtn.click();
  await page.waitForURL(/\/login/i, { timeout: 20_000 });
}

async function openSandboxBilling(
  page: Page,
  cfg: MandatoryJourneyConfig,
  isMobile: boolean,
  flow: "checkout" | "portal",
): Promise<string> {
  await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const billingLink = page.getByRole("link", { name: "Plans and billing", exact: true });
  if (isMobile) {
    const openNavigation = page.getByRole("button", { name: "Open navigation", exact: true });
    await expect.poll(async () => await billingLink.isVisible() || await openNavigation.isVisible()).toBe(true);
    if (!await billingLink.isVisible()) await openNavigation.click();
  }
  await billingLink.click();
  await expect(page).toHaveURL(`${cfg.hubUrl}/upgrade/`);

  const checkout = flow === "checkout";
  const endpoint = checkout
    ? `${cfg.webUrl}/api/checkout/session?product=solo-tech`
    : `${cfg.hubUrl}/api/billing/portal/`;
  const control = page.getByRole("button", {
    name: checkout ? /^Start Solo Tech\b/i : /^Manage subscription & billing$/i,
  });
  await expect(control).toBeVisible();
  await expect(control).toBeEnabled();

  function isSandboxSession(url: URL): boolean {
    if (url.username || url.password) return false;
    return checkout
      ? url.origin === "https://checkout.stripe.com" && /^\/c\/pay\/cs_test_[a-z0-9_]+\/?$/i.test(url.pathname)
      : url.origin === "https://billing.stripe.com" && /^\/p\/session\/test_[a-z0-9_-]+\/?$/i.test(url.pathname);
  }

  // A redirect can bypass Playwright routing for subsequent hops. Inspect
  // the real request triggered by the control before releasing its response.
  const outcome: { url?: URL; blocked?: true } = {};
  const inspectSession = async (route: import("@playwright/test").Route) => {
    try {
      if (route.request().method() !== (checkout ? "GET" : "POST")) {
        throw new Error("Unexpected billing request method");
      }
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 20_000 });
      if (response.status() !== (checkout ? 303 : 200)) throw new Error("Unexpected billing response");
      const address = checkout ? response.headers().location : (await response.json() as { url?: unknown }).url;
      if (typeof address !== "string" || !address) throw new Error("Missing billing session URL");
      const url = new URL(address);
      if (!isSandboxSession(url)) throw new Error("Expected a sandbox billing session");
      await route.fulfill({ response });
      outcome.url = url;
    } catch {
      outcome.blocked = true;
      await route.abort("blockedbyclient");
    }
  };
  await page.route(endpoint, inspectSession, { times: 1 });
  try {
    await control.click();
    await expect.poll(() => Boolean(outcome.url || outcome.blocked), {
      message: `The visible ${flow} control must initiate the staged billing request`,
      timeout: 25_000,
    }).toBe(true);
    if (!outcome.url) throw new Error(`Blocked ${flow}: expected a verified Stripe sandbox session`);
    await page.waitForURL(isSandboxSession, { waitUntil: "domcontentloaded", timeout: 30_000 });
    return outcome.url.href;
  } finally {
    await page.unroute(endpoint, inspectSession);
  }
}

type PersistedTurn = {
  id: string;
  clientRequestId: string;
  question: string;
  answerStatus: string;
  answerText: string;
  basis: string;
  evidence: Array<Partial<EvidenceCitation>>;
};

function normalizeEvidenceText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

async function askAndReadTurn(page: Page, notebookUrl: string, question: string): Promise<PersistedTurn> {
  const input = page.locator(".fl-composer textarea");
  await input.fill(question);
  const [sent] = await Promise.all([
    page.waitForRequest((request) => request.method() === "POST" && request.url() === `${notebookUrl}chat/`),
    page.getByRole("button", { name: "Send", exact: true }).click(),
  ]);
  const { clientRequestId } = sent.postDataJSON() as { clientRequestId?: string };
  expect(clientRequestId, "browser must send a request ID for the new turn").toBeTruthy();

  async function readTurn(): Promise<PersistedTurn | undefined> {
    const response = await page.request.get(notebookUrl, NO_REDIRECTS);
    expect(response.status()).toBe(200);
    const { turns } = (await response.json()) as { turns: PersistedTurn[] };
    return turns.find((turn) => turn.clientRequestId === clientRequestId && turn.question === question);
  }
  await expect.poll(async () => (await readTurn())?.answerStatus, { timeout: 55_000 }).toBe("answered");
  const turn = await readTurn();
  if (!turn || turn.basis !== "oem_documentation" || !turn.answerText?.trim()) {
    throw new Error("Expected the current request to persist a non-empty OEM-grounded answer");
  }
  return turn;
}

async function readOpenedCitation(
  page: Page,
  turn: PersistedTurn,
  docId: string,
  fileId: string,
  manualBytes: Buffer,
  capture?: () => Promise<unknown>,
): Promise<{ firstPage: number; pages: number[]; pageTexts: string[] }> {
  const ids = new Set([...turn.answerText.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
  const citations = turn.evidence.filter((entry) => entry.citationId && ids.has(entry.citationId));
  expect(citations.length, "every answer citation marker must have persisted evidence").toBe(ids.size);
  expect(citations.length, "the newly answered turn must have an actual citation").toBeGreaterThan(0);
  const pages: number[] = [];
  const pageTexts: string[] = [];
  const origin = new URL(page.url()).origin;
  const manualDownload = `${origin}/api/namespace/files/${fileId}/`;
  const pdf = await getDocumentProxy(new Uint8Array(manualBytes));
  try {
    for (const citation of citations) {
      expect(citation.docId).toBe(docId);
      expect(citation.fileId).toBe(fileId);
      const citedPage = citation.page;
      if (!citedPage || !Number.isSafeInteger(citedPage) || citedPage < 1 || citedPage > pdf.numPages) {
        throw new Error("Persisted citation does not identify a physical page in the uploaded PDF");
      }
      expect(turn.id).toMatch(/^[a-z0-9-]+$/i);
      const answer = page.locator(`[data-turn-id="${turn.id}-a"]`);
      const control = answer.getByRole("button", { name: `Open citation ${citation.citationId}:`, exact: false });
      const [download] = await Promise.all([
        page.waitForResponse((response) => {
          if (response.url() !== manualDownload || response.request().resourceType() !== "fetch") return false;
          const frame = new URL(response.frame().url());
          return frame.origin === origin && frame.pathname === "/v3/source/" &&
            frame.searchParams.get("file") === fileId && frame.searchParams.get("page") === String(citedPage);
        }),
        control.click(),
      ]);
      expect(download.status(), "citation viewer's actual PDF response").toBe(200);
      expect((await download.body()).equals(manualBytes), "citation viewer must fetch the exact uploaded PDF bytes").toBe(true);
      const viewer = page.getByRole("dialog", { name: "Source viewer", exact: true });
      const iframe = viewer.locator("iframe");
      await expect(iframe).toBeVisible();
      const src = new URL((await iframe.getAttribute("src")) ?? "", page.url());
      expect(src.origin).toBe(new URL(page.url()).origin);
      expect(src.pathname).toBe("/v3/source/");
      expect(src.searchParams.get("file")).toBe(fileId);
      expect(src.searchParams.get("page")).toBe(String(citedPage));
      await expect(viewer.frameLocator("iframe").locator("canvas[data-rendered-page]")).toHaveAttribute("data-rendered-page", String(citedPage));
      const content = await (await pdf.getPage(citedPage)).getTextContent();
      const text = content.items.map((item) => "str" in item ? item.str : "").join(" ");
      const quotes = (citation.quote ?? "").split(/\r?\n[ \t]*\r?\n/).map(normalizeEvidenceText).filter(Boolean);
      expect(quotes.join(" ").length, "citation must have inspectable supporting text").toBeGreaterThan(12);
      for (const quote of quotes) {
        expect(normalizeEvidenceText(text).includes(quote), "each persisted excerpt must appear on the rendered PDF page").toBe(true);
      }
      if (pages.length === 0) await capture?.();
      pages.push(citedPage);
      pageTexts.push(text.replace(/\s+/g, " "));
      await viewer.getByRole("button", { name: "Close source viewer" }).click();
    }
  } finally {
    await pdf.destroy();
  }
  return { firstPage: pages[0]!, pages, pageTexts };
}

test.describe("FactoryLM Complete Customer Journey Acceptance (zero-skip, staging-only)", () => {
  test.beforeEach(async ({ request }, testInfo) => {
    const start = await requireDeployedIdentity(request);
    testInfo.annotations.push({ type: DEPLOYMENT_START, description: JSON.stringify(start) });
  });
  test.afterEach(async ({ request }, testInfo) => {
    const start = testInfo.annotations.find((entry) => entry.type === DEPLOYMENT_START)?.description;
    if (!start) return;
    const end = JSON.stringify(await requireDeployedIdentity(request));
    testInfo.annotations.push({ type: DEPLOYMENT_END, description: end });
    expect(end, "staging deployment identity stayed unchanged throughout the case").toBe(start);
  });

  test(JOURNEY_CASES.discovery, async ({
    page,
    request,
  }, testInfo) => {
    const cfg = requireMandatoryJourneyConfig();
    const guard = await installStagingNetworkGuard(page, allowedOriginsFor(cfg));
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    // 2) Staging aliases MUST remain on staging origin (never 301 to production)
    for (const [aliasPath, canonicalPath, expectedStatus] of [
      ["/api/health/", "/api/health", 200],
      ["/fault-sheet/", "/fault-sheet", 200],
      ["/buy", "/pricing", 200],
      ["/start/", "/start", 200],
      ["/m/", "/m", 404], // A machine tag is required on this route.
    ] as const) {
      const redirect = await request.get(`${cfg.webUrl}${aliasPath}`, NO_REDIRECTS);
      const target = resolveStagingAlias(cfg.webUrl, aliasPath, canonicalPath, redirect.status(), redirect.headers().location);
      const terminal = await request.get(target.href, NO_REDIRECTS);
      expect(terminal.status(), `${aliasPath} must reach the expected staging response`).toBe(expectedStatus);
    }
    for (const route of ["/login", "/signup"]) {
      for (const entry of [route, `${route}/`]) {
        let current = new URL(entry, cfg.webUrl);
        const hubTargets = new Set([new URL(route, cfg.hubUrl).href, new URL(`${route}/`, cfg.hubUrl).href]);
        const remaining = new Set([new URL(route, cfg.webUrl).href, ...hubTargets]);
        remaining.delete(current.href);
        let response = await request.get(current.href, NO_REDIRECTS);
        while ([301, 302, 303, 307, 308].includes(response.status())) {
          const location = response.headers().location;
          expect(location, `${entry} redirect must have a location`).toBeTruthy();
          const next = new URL(location, current);
          expect(remaining.delete(next.href), `${entry} must use a known staging hop without looping`).toBe(true);
          current = next;
          response = await request.get(current.href, NO_REDIRECTS);
        }
        expect(hubTargets.has(current.href), `${entry} must end on staging Hub`).toBe(true);
        expect(response.status(), `${entry} must render the staged authentication page`).toBe(200);
      }
    }

    // 3) Public discovery: /, /mira, /pricing
    const homeRes = await page.goto(`${cfg.webUrl}/`, { waitUntil: "networkidle", timeout: 30_000 });
    expect(homeRes?.status()).toBe(200);
    await assertNoOverflow(page);
    const signupHref = await page.locator('a[href*="/signup"]').first().getAttribute("href");
    expect(signupHref).toContain(new URL(cfg.hubUrl).host);
    await sanitizedShot(page, cfg, testInfo.project.name, "01-discovery-home");

    const miraRes = await page.goto(`${cfg.webUrl}/mira`, { waitUntil: "networkidle", timeout: 30_000 });
    expect(miraRes?.status()).toBe(200);
    await assertNoOverflow(page);
    await sanitizedShot(page, cfg, testInfo.project.name, "02-discovery-mira");

    const pricingRes = await page.goto(`${cfg.webUrl}/pricing`, { waitUntil: "networkidle", timeout: 30_000 });
    expect(pricingRes?.status()).toBe(200);
    await assertNoOverflow(page);
    const checkoutLinks = await page.locator('.plg-card a[href*="/api/checkout/session"]').count();
    expect(checkoutLinks, "Option B paid plans must link to /api/checkout/session (never mailto:)").toBeGreaterThanOrEqual(2);
    await sanitizedShot(page, cfg, testInfo.project.name, "03-pricing", true);

    const ready = await request.get(`${cfg.webUrl}/api/ready`, NO_REDIRECTS);
    expect(ready.status()).toBe(200);
    expect(await ready.json()).toMatchObject({ gitSha: cfg.expectWebGitSha, stripe: {
      environment: "staging", mode: "test", consistent: true, checkoutConfigured: true, checkoutEnabled: true,
    } });

    // Retired checkout & unauth gates
    expect((await request.post(`${cfg.webUrl}/api/checkout/start`, NO_REDIRECTS)).status()).toBe(410);
    expect((await request.get(`${cfg.webUrl}/api/billing-portal`, NO_REDIRECTS)).status()).toBe(401);
    expect((await request.get(`${cfg.hubUrl}/api/documents/`, NO_REDIRECTS)).status()).toBe(401);

    expect(guard.violations, "network firewall caught forbidden production/external request").toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test(JOURNEY_CASES.oauth, async ({
    browser,
  }, testInfo) => {
    const cfg = requireMandatoryJourneyConfig();
    const stored = JSON.parse(fs.readFileSync(cfg.googleStorageStatePath, "utf8")) as Awaited<ReturnType<BrowserContext["storageState"]>>;
    const ctx = await browser.newContext({
      viewport: testInfo.project.use.viewport,
      isMobile: testInfo.project.use.isMobile,
      hasTouch: testInfo.project.use.hasTouch,
      serviceWorkers: "block",
      storageState: {
        cookies: stored.cookies.filter(({ domain }) => ["accounts.google.com", ".google.com", "google.com"].includes(domain)),
        origins: stored.origins.filter(({ origin }) => origin === "https://accounts.google.com"),
      },
    });
    const page = await ctx.newPage();
    const guard = await installStagingNetworkGuard(page, allowedOriginsFor(cfg));
    try {
      expect((await fetchEntitlements(page, cfg.hubUrl)).status, "OAuth must start with no Hub session").toBe(401);
      await page.goto(`${cfg.hubUrl}/login/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await assertNoOverflow(page);
      const authorization = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return request.isNavigationRequest() && url.origin === "https://accounts.google.com" &&
          url.searchParams.get("redirect_uri") === `${cfg.hubUrl}/api/auth/callback/google`;
      });
      const callback = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.origin === cfg.hubUrl && /^\/api\/auth\/callback\/google\/?$/.test(url.pathname) &&
          url.searchParams.has("code") && [200, 302, 303].includes(response.status());
      });
      await Promise.all([authorization, callback, page.getByRole("button", { name: /Continue with Google/i }).click()]);

      // Must complete OAuth back onto staging Hub and establish an authenticated session.
      await page.waitForURL(new RegExp(`^${cfg.hubUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(?:v3|feed|equipment|signup)`), {
        timeout: 30_000,
      });
      const me = await fetchEntitlements(page, cfg.hubUrl);
      expect(me.status, "Google OAuth must establish an authenticated Hub session").toBe(200);
      expect(guard.violations).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  test(JOURNEY_CASES.customer, async ({
    page,
    request,
    browser,
  }, testInfo) => {
    const cfg = requireMandatoryJourneyConfig();
    const isMobile = Boolean(testInfo.project.use.isMobile);
    const guard = await installStagingNetworkGuard(page, allowedOriginsFor(cfg));
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    const runToken = crypto.randomBytes(5).toString("hex");
    const freshEmail = `journey-${testInfo.project.name}-${runToken}@${cfg.inboxEmailDomain}`;
    const projectName = `QA Journey ${runToken}`;
    const equipmentNote = `Synthetic verification record ${runToken}: observed abnormal noise at ${new Date().toISOString()}.`;

    // ── 1. Fresh registration & agreement gate ──────────────────────────────
    await page.goto(`${cfg.hubUrl}/signup/`, { waitUntil: "networkidle", timeout: 30_000 });
    await assertNoOverflow(page);
    await page.locator('input[type="email"]').first().fill(freshEmail);
    const signupSubmit = page.getByRole("button", { name: /Email me a setup link/i });
    await expect(signupSubmit, "agreement gate must disable submit until checked").toBeDisabled();

    const unacceptedApi = await request.post(`${cfg.hubUrl}/api/public/onboarding/`, {
      data: { email: freshEmail, intent: "technician", accepted: false },
      ...NO_REDIRECTS,
    });
    expect(unacceptedApi.status()).toBe(400);

    const signupSentAt = Date.now();
    await page.locator('input[type="checkbox"]').first().check();
    await expect(signupSubmit).toBeEnabled();
    await signupSubmit.click();
    await expect(page.getByText(/setup link|check your inbox/i)).toBeVisible({ timeout: 15_000 });
    await sanitizedShot(page, cfg, testInfo.project.name, "05-signup-submitted");

    // ── 2. Real email verification & workspace provisioning ─────────────────
    const onboardingLink = await pollInboxForLink(request, cfg, freshEmail, "onboarding", signupSentAt);
    await page.goto(onboardingLink.url, { waitUntil: "networkidle", timeout: 30_000 });
    await expect(page.getByRole("heading", { name: "Verify your email and finish setup" })).toBeVisible();
    const finishBtn = page.getByRole("button", { name: "Agree and finish setup" });
    await expect(finishBtn).toBeDisabled();
    await page.getByRole("checkbox").check();
    await expect(finishBtn).toBeEnabled();
    await finishBtn.click();
    await page.waitForURL(/\/(v3|feed|equipment)/i, { timeout: 30_000 });
    const initialFree = await waitForPlanTier(
      page,
      cfg.hubUrl,
      (s) => s.entitlements.tier === "technician_free",
      "initial technician_free workspace",
    );
    expect(initialFree.id, "fresh onboarding must establish an account ID").toBeTruthy();
    expect(initialFree.email).toBe(freshEmail);
    const freshIdentity = { id: initialFree.id, email: freshEmail };
    await sanitizedShot(page, cfg, testInfo.project.name, "06-verified-workspace");

    // ── 3. Logout + real magic-link sign-in + single-use replay rejection ───
    await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "networkidle", timeout: 30_000 });
    await clickSignOut(page, isMobile);
    expect((await fetchEntitlements(page, cfg.hubUrl)).status, "logout must invalidate /api/me").toBe(401);

    const loginSentAt = Date.now();
    await page.locator('input[type="email"]').first().fill(freshEmail);
    await page.getByRole("button", { name: /^Send link$/i }).click();
    await expect(page.getByText(/Check your inbox/i)).toBeVisible({ timeout: 15_000 });

    const loginLink = await pollInboxForLink(request, cfg, freshEmail, "login", loginSentAt);
    await page.goto(loginLink.url, { waitUntil: "networkidle", timeout: 30_000 });
    await page.waitForURL(/\/(v3|feed|equipment)/i, { timeout: 30_000 });
    expect(await page.evaluate(() => window.location.hash)).toBe("");
    expect(await fetchEntitlements(page, cfg.hubUrl)).toMatchObject({ status: 200, body: freshIdentity });
    await sanitizedShot(page, cfg, testInfo.project.name, "07-magic-link-signed-in");

    // Prove single-use: re-opening the exact spent magic link in an incognito page MUST fail.
    const replayCtx = await browser.newContext({ viewport: testInfo.project.use.viewport });
    const replayPage = await replayCtx.newPage();
    const replayGuard = await installStagingNetworkGuard(replayPage, allowedOriginsFor(cfg));
    try {
      await replayPage.goto(loginLink.url, { waitUntil: "networkidle", timeout: 30_000 });
      await expect(replayPage.getByText(/Link expired or already used/i)).toBeVisible({ timeout: 15_000 });
      expect(await replayPage.evaluate(() => window.location.hash)).toBe("");
    } finally {
      await replayCtx.close();
      expect(replayGuard.violations).toEqual([]);
    }

    // ── 4. Project wizard stability, stale-name clearing & real creation ────
    await page.goto(`${cfg.hubUrl}/assets/?create=1`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Create Asset", exact: true })).toBeVisible();
    const createAssetButton = page.getByRole("button", { name: "Create Asset", exact: true });
    const assetForm = page.locator("form").filter({ has: createAssetButton });
    await assetForm.getByPlaceholder("e.g. GS10 VFD - Line 3", { exact: true }).fill(cfg.machineName);
    await assetForm.locator("select").filter({ has: page.locator('option[value=""]').filter({ hasText: "Select OEM…" }) })
      .selectOption({ label: cfg.machineManufacturer });
    await assetForm.getByPlaceholder("e.g. GS10", { exact: true }).fill(cfg.machineModel);
    const [assetResponse] = await Promise.all([
      page.waitForResponse((response) => response.request().method() === "POST" && response.url() === `${cfg.hubUrl}/api/assets/`),
      createAssetButton.click(),
    ]);
    expect(assetResponse.status()).toBe(201);
    const registeredAsset = (await assetResponse.json()) as { id?: string; name?: string };
    expect(registeredAsset.id).toBeTruthy();
    expect(registeredAsset.name).toBe(cfg.machineName);
    await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (isMobile) await page.getByRole("button", { name: /open navigation/i }).first().click();
    await page.getByRole("button", { name: /New project/i }).first().click();
    const dlg = page.getByRole("dialog", { name: /New project/i });
    await expect(dlg).toBeVisible({ timeout: 15_000 });

    const generalBtn = dlg.getByRole("button", { name: /General/i }).first();
    await expect(generalBtn).toBeVisible();
    const boxBefore = await generalBtn.boundingBox();
    expect(boxBefore, "General button bounding box must exist").not.toBeNull();

    // Wait for machines to finish loading (mandatory >= 1 machine, no silent skip)
    const machineBtns = dlg.locator('button[data-machine-option], [role="option"], button[aria-pressed]').filter({
      hasNotText: /General/i,
    });
    await expect(machineBtns.first(), "workspace must present >= 1 machine option to prove wizard reflow/name behavior").toBeVisible({
      timeout: 15_000,
    });
    const machineCount = await machineBtns.count();
    const boxAfter = await generalBtn.boundingBox();
    expect(boxAfter).not.toBeNull();

    // Select machine -> verify auto-fill -> switch back to General -> verify cleared
    const fixtureMachine = machineBtns.filter({ has: page.getByText(cfg.machineName, { exact: true }) });
    await expect(fixtureMachine).toHaveCount(1);
    await fixtureMachine.click();
    const nameInput = dlg.locator('input[type="text"], input:not([type])').first();
    await expect(nameInput).toBeVisible();
    const nameAfterMachineSelect = await nameInput.inputValue();
    expect(nameAfterMachineSelect).toBe(cfg.machineName);
    await generalBtn.click();
    const nameAfterSwitchBackToGeneral = await nameInput.inputValue();

    await fixtureMachine.click();
    await nameInput.fill(projectName);
    await dlg.getByRole("button", { name: "Next", exact: true }).click();
    await expect(dlg.getByRole("heading", { name: "Load references" })).toBeVisible();
    await dlg.getByLabel("Upload PDF", { exact: true }).setInputFiles(cfg.manualPdfPath);
    await dlg.getByRole("button", { name: "Review", exact: true }).click();
    const createResponsePromise = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).origin === cfg.hubUrl &&
        /^\/api\/assets\/[^/]+\/notebook\/?$/.test(new URL(r.url()).pathname),
      { timeout: 25_000 },
    );
    const manualUploadPromise = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).origin === cfg.hubUrl &&
        /^\/api\/namespace\/node\/[^/]+\/files\/?$/.test(new URL(r.url()).pathname),
      { timeout: 60_000 },
    );
    const createBtn = dlg.getByRole("button", { name: "Create project", exact: true });
    await expect(createBtn).toBeEnabled();
    const [createRes, manualUploadRes] = await Promise.all([createResponsePromise, manualUploadPromise, createBtn.click()]);
    const createBody = (await createRes.json()) as { created?: boolean; notebook?: { id?: string } };
    expect(createBody.created).toBe(true);
    const createdNotebookId = createBody.notebook?.id ?? null;
    expect(manualUploadRes.ok(), "wizard PDF upload must succeed").toBe(true);
    const { uploadId: manualDocId, fileId: manualFileId } = (await manualUploadRes.json()) as { uploadId?: string; fileId?: string };
    expect(manualDocId, "wizard PDF upload must report an indexed document ID").toBeTruthy();
    expect(manualFileId, "wizard PDF upload must report a stored file ID").toBeTruthy();

    assertWizardStabilityAndNameCleanup({
      machineCount,
      generalTopBeforeLoad: boxBefore!.y,
      generalTopAfterLoad: boxAfter!.y,
      nameAfterMachineSelect,
      nameAfterSwitchBackToGeneral,
      createdProjectName: projectName,
      projectCreateStatus: createRes.status(),
      createdNotebookId,
    });
    await dlg.getByRole("button", { name: "Continue", exact: true }).click();
    await dlg.getByRole("button", { name: "Open project", exact: true }).click();
    await expect(dlg).toBeHidden();
    await expect.poll(() => new URL(page.url()).searchParams.get("notebook")).toBe(createdNotebookId);
    await sanitizedShot(page, cfg, testInfo.project.name, "08-project-created");

    // ── 5. Real manual PDF + equipment photo ingestion, cited chat & record ─
    // Wait for manual source readiness via notebook detail API
    let manualIngestState = "pending";
    let sourceCount = 0;
    const ingestDeadline = Date.now() + 90_000;
    while (Date.now() < ingestDeadline) {
      const nbRes = await page.request.get(`${cfg.hubUrl}/api/equipment-notebooks/${createdNotebookId}/`, NO_REDIRECTS);
      if (nbRes.status() === 200) {
        const nb = (await nbRes.json()) as {
          sources?: Array<{ docId: string; fileId: string | null; searchable: boolean; readiness: { state: string; canChat: boolean } }>;
        };
        const sources = nb.sources ?? [];
        sourceCount = sources.length;
        const ready = sources.find((s) => s.docId === manualDocId && s.fileId === manualFileId &&
          s.searchable === true && s.readiness.canChat === true);
        if (ready) {
          manualIngestState = ready.readiness.state;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }
    expect(["chat_ready_basic", "chat_ready_enhanced"], "uploaded manual must be searchable before asking").toContain(manualIngestState);

    const notebookUrl = `${cfg.hubUrl}/api/equipment-notebooks/${createdNotebookId}/`;
    const bound = await page.request.get(notebookUrl, NO_REDIRECTS);
    expect(bound.status()).toBe(200);
    const binding = (await bound.json()) as { notebook?: { id: string; asset?: { entityId: string; confirmedAt: string } } };
    expect(binding.notebook?.id).toBe(createdNotebookId);
    expect(binding.notebook?.asset?.entityId).toBe(registeredAsset.id);
    expect(Number.isFinite(Date.parse(binding.notebook?.asset?.confirmedAt ?? "")), "project asset must be confirmed on readback").toBe(true);
    const manualBytes = fs.readFileSync(cfg.manualPdfPath);
    const manualDownload = `${cfg.hubUrl}/api/namespace/files/${manualFileId}/`;
    const verifiedManual = await page.request.get(manualDownload, NO_REDIRECTS);
    expect(verifiedManual.status()).toBe(200);
    expect((await verifiedManual.body()).equals(manualBytes), "served PDF must be the uploaded bytes").toBe(true);
    const metadataTurn = await askAndReadTurn(page, notebookUrl, "What is the exact manual title and publication number? Cite the page.");
    const metadataCitation = await readOpenedCitation(page, metadataTurn, manualDocId!, manualFileId!, manualBytes,
      () => sanitizedShot(page, cfg, testInfo.project.name, "09-citation-viewer-exact-page"));
    for (const expected of [cfg.expectedManualTitle, cfg.expectedPubNumber]) {
      expect(metadataCitation.pageTexts.some((text) => normalizeEvidenceText(text).includes(normalizeEvidenceText(expected))),
        `metadata must appear on a cited physical page: ${expected}`).toBe(true);
    }
    await page.getByRole("button", { name: "Add attachment", exact: true }).click();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("dialog", { name: "Attachment menu" }).getByRole("button", { name: "Photo", exact: true }).click(),
    ]);
    await chooser.setFiles(cfg.photoPath);
    await expect(page.getByRole("list", { name: "Pending attachments" })).toContainText(path.basename(cfg.photoPath));
    const [photoUploadRes, troubleshootingTurn] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && r.url() === `${notebookUrl}look/`, { timeout: 60_000 }),
      askAndReadTurn(page, notebookUrl, cfg.troubleshootingQuestion),
    ]);
    const photoJson = (await photoUploadRes.json()) as { fileId?: string; attachment?: { linkId?: string }; observationPersisted?: boolean };
    const photoPersistedId = photoJson.fileId ?? null;
    expect(Boolean(photoJson.attachment?.linkId) && photoJson.observationPersisted === true,
      "nameplate photo must be attached and its observation persisted").toBe(true);
    const troubleshootingCitation = await readOpenedCitation(page, troubleshootingTurn, manualDocId!, manualFileId!, manualBytes,
      () => sanitizedShot(page, cfg, testInfo.project.name, "10-troubleshooting-citation-exact-page"));
    const expectedTroubleshooting = normalizeEvidenceText(cfg.expectedTroubleshootingText);
    expect(normalizeEvidenceText(troubleshootingTurn.answerText)).toContain(expectedTroubleshooting);
    expect(troubleshootingCitation.pageTexts.some((text) => normalizeEvidenceText(text).includes(expectedTroubleshooting)),
      "the expected troubleshooting text must appear on a cited physical page").toBe(true);
    expect(troubleshootingCitation.pages.every((cited) => cfg.expectedTroubleshootingPages.includes(cited)),
      "troubleshooting must cite the independently verified physical pages").toBe(true);

    // Save a persistent equipment observation / note
    await page.getByTestId("notebook-more").click();
    await page.getByRole("dialog", { name: "Notebook tools" }).getByTestId("notebook-more-item-machine-state").click();
    const statePanel = page.getByRole("dialog", { name: "Machine state", exact: true });
    await statePanel.getByLabel("Observation", { exact: true }).fill(equipmentNote);
    const [observationPreview] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && r.url() === `${notebookUrl}observations/preview/`),
      statePanel.getByRole("button", { name: "Preview", exact: true }).click(),
    ]);
    expect(observationPreview.status()).toBe(200);
    await statePanel.getByTestId("observation-fact").selectOption("abnormal_noise");
    await statePanel.getByTestId("observation-value").selectOption("present");
    const observedAt = new Date();
    const localTime = new Date(observedAt.valueOf() - observedAt.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    await statePanel.getByTestId("observation-time").fill(localTime);
    const [obsRes] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && r.url() === `${notebookUrl}observations/`),
      statePanel.getByRole("button", { name: "Confirm", exact: true }).click(),
    ]);
    const obsJson = (await obsRes.json()) as { observation?: { id?: string } };
    const equipmentRecordId = obsJson.observation?.id ?? null;
    await expect(statePanel.getByTestId("observation-status")).toHaveAttribute("data-phase", "confirmed");

    assertIngestionAndCitationGrounding({
      manualUploaded: manualUploadRes.status() >= 200 && manualUploadRes.status() < 300,
      manualUploadStatus: manualUploadRes.status(),
      manualIngestState,
      sourceCount,
      photoUploaded: photoUploadRes.status() >= 200 && photoUploadRes.status() < 300,
      photoUploadStatus: photoUploadRes.status(),
      photoPersistedId,
      answerText: metadataTurn.answerText,
      expectedManualTitle: cfg.expectedManualTitle,
      expectedPubNumber: cfg.expectedPubNumber,
      expectedTitlePages: cfg.expectedTitlePages,
      forbiddenTitlePages: cfg.forbiddenTitlePages,
      citedPages: metadataCitation.pages,
      citationViewerOpened: true,
      citationViewerPage: metadataCitation.firstPage,
      citationViewerText: metadataCitation.pageTexts.join("\n"),
      troubleshootingAnswerText: troubleshootingTurn.answerText,
      troubleshootingCitedPages: troubleshootingCitation.pages,
      equipmentRecordPersisted: obsRes.status() >= 200 && obsRes.status() < 300,
      equipmentRecordId,
    });
    await sanitizedShot(page, cfg, testInfo.project.name, "10-troubleshooting-and-record");

    // ── 6. Stripe sandbox purchase -> entitlement -> plan change -> cancel -> revocation
    const webReady = await request.get(`${cfg.webUrl}/api/ready`, NO_REDIRECTS);
    expect(webReady.status()).toBe(200);
    expect(await webReady.json()).toMatchObject({ gitSha: cfg.expectWebGitSha, stripe: {
      environment: "staging", mode: "test", consistent: true, checkoutConfigured: true, checkoutEnabled: true,
    } });
    const checkoutSessionUrl = await openSandboxBilling(page, cfg, isMobile, "checkout");
    const checkoutUsedTestMode = /^\/c\/pay\/cs_test_/i.test(new URL(checkoutSessionUrl).pathname);

    // Fill Stripe test card form
    await page.locator('input[name="email"], input#email').first().fill(freshEmail);
    await page.locator('input[name="cardNumber"], input#cardNumber').first().fill(STRIPE_TEST_CARD_NUMBER);
    await page.locator('input[name="cardExpiry"], input#cardExpiry').first().fill(STRIPE_TEST_CARD_EXP);
    await page.locator('input[name="cardCvc"], input#cardCvc').first().fill(STRIPE_TEST_CARD_CVC);
    await page.locator('input[name="billingName"], input#billingName').first().fill("Synthetic QA Tech");
    await page.locator('button[data-testid="hosted-payment-submit-button"], button[type="submit"]').first().click();
    await page.waitForURL(new RegExp(`^${cfg.hubUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(?:v3|signup)`), {
      timeout: 45_000,
    });

    const afterSoloPurchase = await waitForPlanTier(
      page,
      cfg.hubUrl,
      (s) => s.entitlements.tier === "solo_tech" && s.entitlements.canExportShiftReports,
      "solo_tech entitlement after Stripe sandbox purchase",
    );
    expect(afterSoloPurchase).toMatchObject(freshIdentity);
    await sanitizedShot(page, cfg, testInfo.project.name, "11-paid-solo-tech-active");

    // Open Stripe Billing Portal from Hub to change plan (Solo Tech -> Plant Team)
    const portalUrl = await openSandboxBilling(page, cfg, isMobile, "portal");
    await page.getByRole("button", { name: /Update plan|Update subscription/i }).first().click();
    await page.getByText(/Plant Team/i).first().click();
    await page.getByRole("button", { name: /Continue|Confirm/i }).first().click();
    await page.getByRole("button", { name: /Confirm/i }).first().click();

    const afterPlanChange = await waitForPlanTier(
      page,
      cfg.hubUrl,
      (s) => s.entitlements.tier === "plant_team" && s.entitlements.canInviteTeam,
      "plant_team entitlement after subscription change",
    );
    expect(afterPlanChange).toMatchObject(freshIdentity);
    await sanitizedShot(page, cfg, testInfo.project.name, "12-plan-changed-plant-team");

    // Cancel subscription in Stripe Billing Portal & assert access revocation
    await openSandboxBilling(page, cfg, isMobile, "portal");
    await page.getByRole("button", { name: /Cancel plan|Cancel subscription/i }).first().click();
    await page.getByRole("button", { name: /Cancel plan|Confirm/i }).last().click();

    await expect.poll(async () => (await fetchEntitlements(page, cfg.hubUrl)).status, {
      message: "cancellation must invalidate the paid session",
      timeout: 45_000,
    }).toBe(401);
    await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "domcontentloaded" });
    await page.getByRole("link", { name: "Sign in", exact: true }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/login/");
    const cancellationReauthAt = Date.now();
    await page.locator('input[type="email"]').first().fill(freshEmail);
    await page.getByRole("button", { name: /^Send link$/i }).click();
    const cancellationLink = await pollInboxForLink(request, cfg, freshEmail, "login", cancellationReauthAt);
    await page.goto(cancellationLink.url, { waitUntil: "domcontentloaded" });
    await page.waitForURL(/\/(v3|feed|equipment)/i, { timeout: 30_000 });
    const afterCancellation = await waitForPlanTier(
      page,
      cfg.hubUrl,
      (s) => s.entitlements.tier === "technician_free",
      "revoked paid entitlements after cancellation",
    );
    const paidOnlyCheck = await page.request.get(`${cfg.hubUrl}/api/team/`, NO_REDIRECTS);

    assertSubscriptionLifecycle({
      checkoutUsedTestMode,
      checkoutSessionUrl,
      portalOpened: true,
      portalUrl,
      initialFree,
      afterSoloPurchase,
      afterPlanChange,
      afterCancellation,
      paidOnlyEndpointStatusAfterCancel: paidOnlyCheck.status(),
    });
    expect(afterCancellation).toMatchObject(freshIdentity);
    await sanitizedShot(page, cfg, testInfo.project.name, "13-subscription-cancelled-revoked");

    // ── 7. Final logout -> subsequent login -> full saved-work recovery ─────
    await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "networkidle", timeout: 30_000 });
    await clickSignOut(page, isMobile);
    const meStatusAfterLogout = (await fetchEntitlements(page, cfg.hubUrl)).status;
    await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "networkidle", timeout: 30_000 });
    const v3RedirectedToLoginAfterLogout = /\/login/i.test(page.url());

    const reloginSentAt = Date.now();
    await page.locator('input[type="email"]').first().fill(freshEmail);
    await page.getByRole("button", { name: /^Send link$/i }).click();
    const reloginLink = await pollInboxForLink(request, cfg, freshEmail, "login", reloginSentAt);
    await page.goto(reloginLink.url, { waitUntil: "networkidle", timeout: 30_000 });
    await page.waitForURL(/\/(v3|feed|equipment)/i, { timeout: 30_000 });
    const reloggedAccount = await fetchEntitlements(page, cfg.hubUrl);
    expect(reloggedAccount).toMatchObject({ status: 200, body: freshIdentity });
    const meStatusAfterRelogin = reloggedAccount.status;

    await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "networkidle", timeout: 30_000 });
    if (isMobile) await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    const projectRow = page.getByRole("button", { name: projectName, exact: true }).and(page.locator('[data-kind="project"]'));
    await expect(projectRow).toHaveAttribute("data-project-id", `project-${createdNotebookId}`);
    await expect(projectRow).toBeVisible();
    const recoveredProjectVisible = await projectRow.isVisible();
    await projectRow.click();
    await expect(page).toHaveURL((url) => url.searchParams.get("notebook") === createdNotebookId);
    const nbDetailRes = await page.request.get(notebookUrl, NO_REDIRECTS);
    expect(nbDetailRes.status()).toBe(200);
    const nbDetail = (await nbDetailRes.json()) as {
      notebook: { id: string };
      sources: Array<{ docId: string; fileId: string }>;
      turns: PersistedTurn[];
      photos: Array<{ fileId: string }>;
    };
    expect(nbDetail.notebook.id).toBe(createdNotebookId);
    const savedManual = await page.request.get(manualDownload, NO_REDIRECTS);
    const savedObservation = await page.request.get(`${notebookUrl}observations/?observation=${equipmentRecordId}`, NO_REDIRECTS);
    const savedObservationBody = (await savedObservation.json()) as { observation?: { id: string; rawReport: string } };

    const photoRecoveryRes = photoPersistedId
      ? await page.request.get(`${cfg.hubUrl}/api/namespace/files/${photoPersistedId}/`, NO_REDIRECTS)
      : null;
    const recoveredPhotoVisible = Boolean(
      nbDetail.photos.some((photo) => photo.fileId === photoPersistedId) && photoRecoveryRes?.status() === 200 &&
      (await photoRecoveryRes.body()).equals(fs.readFileSync(cfg.photoPath)),
    );

    assertLogoutAndWorkRecovery({
      meStatusAfterLogout,
      v3RedirectedToLoginAfterLogout,
      meStatusAfterRelogin,
      recoveredProjectVisible,
      recoveredManualVisible: nbDetail.sources.some((source) => source.docId === manualDocId && source.fileId === manualFileId) &&
        savedManual.status() === 200 && (await savedManual.body()).equals(manualBytes),
      recoveredPhotoVisible,
      recoveredTurnVisible: [metadataTurn, troubleshootingTurn].every((expected) => nbDetail.turns.some((turn) =>
        turn.id === expected.id && turn.answerStatus === "answered" && turn.answerText === expected.answerText)),
      recoveredEquipmentRecordVisible: savedObservation.status() === 200 && savedObservationBody.observation?.id === equipmentRecordId &&
        savedObservationBody.observation.rawReport === equipmentNote,
    });
    await sanitizedShot(page, cfg, testInfo.project.name, "14-saved-work-recovered");

    // Write sanitized machine-readable receipt & enforce zero secret leakage
    if (cfg.proofDir) {
      const sanitized = sanitizeEvidence({
        runAtUtc: new Date().toISOString(),
        viewport: testInfo.project.name,
        webUrl: cfg.webUrl,
        hubUrl: cfg.hubUrl,
        expectWebGitSha: cfg.expectWebGitSha,
        expectHubGitSha: cfg.expectHubGitSha,
        onboardingLink: onboardingLink.redactedUrl,
        loginLink: loginLink.redactedUrl,
        reloginLink: reloginLink.redactedUrl,
        createdNotebookId,
        metadataCitedPages: metadataCitation.pages,
        troubleshootingCitedPages: troubleshootingCitation.pages,
        initialTier: initialFree.entitlements.tier,
        soloTier: afterSoloPurchase.entitlements.tier,
        changedTier: afterPlanChange.entitlements.tier,
        cancelledTier: afterCancellation.entitlements.tier,
      });
      const serialized = JSON.stringify(sanitized, null, 2);
      assertNoSecretsInArtifact(serialized);
      fs.mkdirSync(cfg.proofDir, { recursive: true });
      fs.writeFileSync(path.join(cfg.proofDir, `journey-receipt-${testInfo.project.name}.json`), serialized);
    }

    expect(guard.violations, "network firewall caught forbidden production/external request").toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
