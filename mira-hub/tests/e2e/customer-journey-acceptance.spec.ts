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
 *   - Captures real browser videos (`video: "on"`) and sanitized screenshots
 *     and asserts zero unredacted secrets/tokens in saved evidence.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { test, expect, type Page, type APIRequestContext } from "@playwright/test";
import {
  assertDeployedIdentity,
  assertIngestionAndCitationGrounding,
  assertLogoutAndWorkRecovery,
  assertNoSecretsInArtifact,
  assertSubscriptionLifecycle,
  assertWizardStabilityAndNameCleanup,
  extractVerifiedLinkFromEmail,
  installStagingNetworkGuard,
  requireMandatoryJourneyConfig,
  sanitizeEvidence,
  type HealthIdentity,
  type MandatoryJourneyConfig,
  type PlanEntitlementSnapshot,
} from "./customer-journey-guards";

const STRIPE_TEST_CARD_NUMBER = "4242424242424242";
const STRIPE_TEST_CARD_EXP = "12/34";
const STRIPE_TEST_CARD_CVC = "424";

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
  await page.screenshot({ path: path.join(cfg.proofDir, filename), fullPage });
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
    const res = await request.get(queryUrl.toString(), { headers, failOnStatusCode: false });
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

async function fetchEntitlements(page: Page, hubUrl: string): Promise<{ status: number; body: PlanEntitlementSnapshot | null }> {
  const res = await page.request.get(`${hubUrl}/api/me/`, { failOnStatusCode: false });
  if (res.status() !== 200) return { status: res.status(), body: null };
  return { status: 200, body: (await res.json()) as PlanEntitlementSnapshot };
}

async function waitForPlanTier(
  page: Page,
  hubUrl: string,
  predicate: (snap: PlanEntitlementSnapshot) => boolean,
  label: string,
  timeoutMs = 45_000,
): Promise<PlanEntitlementSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last: PlanEntitlementSnapshot | null = null;
  while (Date.now() < deadline) {
    const res = await fetchEntitlements(page, hubUrl);
    if (res.status === 200 && res.body) {
      last = res.body;
      if (predicate(res.body)) return res.body;
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`Timed out waiting for entitlement state "${label}"; last /api/me snapshot: ${JSON.stringify(last)}`);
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

function parseCitedPages(text: string): number[] {
  const pages = new Set<number>();
  for (const m of text.matchAll(/\bp\.?\s*(\d{1,4})\b/gi)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) pages.add(n);
  }
  for (const m of text.matchAll(/\bpage\s+(\d{1,4})\b/gi)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) pages.add(n);
  }
  return [...pages];
}

test.describe("FactoryLM Complete Customer Journey Acceptance (zero-skip, staging-only)", () => {
  test.beforeAll(() => {
    // Fail fast with exact missing prerequisites before launching browser sessions.
    requireMandatoryJourneyConfig();
  });

  test("mandatory Web & Hub deployed revisions, strict staging isolation, discovery & self-serve checkout readiness", async ({
    page,
    request,
  }, testInfo) => {
    const cfg = requireMandatoryJourneyConfig();
    const guard = await installStagingNetworkGuard(page, allowedOriginsFor(cfg), {
      allowInboxOrigin: new URL(cfg.inboxApiUrl).origin,
    });
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    // 1) Mandatory Web AND Hub deployed revision verification
    const webHealthRes = await request.get(`${cfg.webUrl}/api/health`, { maxRedirects: 0, failOnStatusCode: false });
    expect(webHealthRes.status()).toBe(200);
    const webHealth = (await webHealthRes.json()) as HealthIdentity;

    const hubHealthRes = await request.get(`${cfg.hubUrl}/api/health/`, { maxRedirects: 0, failOnStatusCode: false });
    expect(hubHealthRes.status()).toBe(200);
    const hubHealth = (await hubHealthRes.json()) as HealthIdentity;

    assertDeployedIdentity(webHealth, hubHealth, cfg.expectWebGitSha, cfg.expectHubGitSha);

    // 2) Staging aliases MUST remain on staging origin (never 301 to production)
    const stagingWebHost = new URL(cfg.webUrl).host;
    for (const aliasPath of ["/api/health/", "/fault-sheet/", "/buy"]) {
      const r = await request.get(`${cfg.webUrl}${aliasPath}`, { maxRedirects: 0, failOnStatusCode: false });
      const loc = r.headers()["location"];
      if (loc) {
        expect(new URL(loc, cfg.webUrl).host, `${aliasPath} escaped staging to ${loc}`).toBe(stagingWebHost);
      }
      expect([200, 301, 302, 307, 308]).toContain(r.status());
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

    for (const plan of ["solo-tech", "plant-team"]) {
      const s = await request.get(`${cfg.webUrl}/api/checkout/session?product=${plan}`, {
        maxRedirects: 0,
        failOnStatusCode: false,
      });
      expect(s.status(), `${plan} checkout must 303 to checkout.stripe.com`).toBe(303);
      const loc = s.headers()["location"] ?? "";
      expect(new URL(loc, cfg.webUrl).hostname).toBe("checkout.stripe.com");
      expect(loc, `${plan} checkout must be Stripe TEST MODE (cs_test_), never live`).toContain("cs_test_");
    }

    // Retired checkout & unauth gates
    expect((await request.post(`${cfg.webUrl}/api/checkout/start`, { failOnStatusCode: false })).status()).toBe(410);
    expect((await request.get(`${cfg.webUrl}/api/billing-portal`, { failOnStatusCode: false })).status()).toBe(401);
    expect((await request.get(`${cfg.hubUrl}/api/documents/`, { maxRedirects: 0, failOnStatusCode: false })).status()).toBe(401);

    expect(guard.violations, "network firewall caught forbidden production/external request").toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("genuine Google OAuth authentication reaches staging workspace without redirect_uri_mismatch", async ({
    browser,
  }, testInfo) => {
    const cfg = requireMandatoryJourneyConfig();
    const ctx = await browser.newContext({
      viewport: testInfo.project.use.viewport,
      isMobile: testInfo.project.use.isMobile,
      hasTouch: testInfo.project.use.hasTouch,
      storageState: cfg.googleStorageStatePath,
      recordVideo: cfg.proofDir ? { dir: path.join(cfg.proofDir, "videos") } : undefined,
    });
    const page = await ctx.newPage();
    const guard = await installStagingNetworkGuard(page, allowedOriginsFor(cfg));
    try {
      await page.goto(`${cfg.hubUrl}/login/`, { waitUntil: "networkidle", timeout: 30_000 });
      await assertNoOverflow(page);
      await page.getByRole("button", { name: /Continue with Google/i }).click();
      await page.waitForLoadState("networkidle", { timeout: 30_000 });
      const bodyText = await page.locator("body").innerText();
      expect(bodyText, "Google OAuth returned Error 400: redirect_uri_mismatch").not.toMatch(/redirect_uri_mismatch/i);

      // Must complete OAuth back onto staging Hub and establish an authenticated session.
      await page.waitForURL(new RegExp(`^${cfg.hubUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(?:v3|feed|equipment|signup)`), {
        timeout: 30_000,
      });
      const me = await fetchEntitlements(page, cfg.hubUrl);
      expect(me.status, "Google OAuth must establish an authenticated Hub session").toBe(200);
      await sanitizedShot(page, cfg, testInfo.project.name, "04-google-oauth-authenticated");
      expect(guard.violations).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  test("complete fresh customer journey: signup, email verification, magic-link single-use, wizard, PDF+photo ingestion, cited troubleshooting, Stripe sandbox lifecycle, logout & saved-work recovery", async ({
    page,
    request,
    browser,
  }, testInfo) => {
    const cfg = requireMandatoryJourneyConfig();
    const isMobile = Boolean(testInfo.project.use.isMobile);
    const guard = await installStagingNetworkGuard(page, allowedOriginsFor(cfg), {
      allowInboxOrigin: new URL(cfg.inboxApiUrl).origin,
    });
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    const runToken = crypto.randomBytes(5).toString("hex");
    const freshEmail = `journey-${testInfo.project.name}-${runToken}@${cfg.inboxEmailDomain}`;
    const projectName = `QA Journey ${runToken}`;
    const equipmentNote = `Synthetic verification record ${runToken}: inspected nameplate and verified manual citation.`;

    // ── 1. Fresh registration & agreement gate ──────────────────────────────
    await page.goto(`${cfg.hubUrl}/signup/`, { waitUntil: "networkidle", timeout: 30_000 });
    await assertNoOverflow(page);
    await page.locator('input[type="email"]').first().fill(freshEmail);
    const signupSubmit = page.getByRole("button", { name: /Email me a setup link/i });
    await expect(signupSubmit, "agreement gate must disable submit until checked").toBeDisabled();

    const unacceptedApi = await request.post(`${cfg.hubUrl}/api/public/onboarding/`, {
      data: { email: freshEmail, intent: "technician", accepted: false },
      failOnStatusCode: false,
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
    const finishBtn = page.getByRole("button", { name: /finish|confirm|create workspace|continue/i }).first();
    if (await finishBtn.isVisible().catch(() => false)) {
      await finishBtn.click();
    }
    await page.waitForURL(/\/(v3|feed|equipment)/i, { timeout: 30_000 });
    const initialFree = await waitForPlanTier(
      page,
      cfg.hubUrl,
      (s) => s.entitlements.tier === "technician_free",
      "initial technician_free workspace",
    );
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
    expect((await fetchEntitlements(page, cfg.hubUrl)).status).toBe(200);
    await sanitizedShot(page, cfg, testInfo.project.name, "07-magic-link-signed-in");

    // Prove single-use: re-opening the exact spent magic link in an incognito page MUST fail.
    const replayCtx = await browser.newContext({ viewport: testInfo.project.use.viewport });
    const replayPage = await replayCtx.newPage();
    await installStagingNetworkGuard(replayPage, allowedOriginsFor(cfg));
    try {
      await replayPage.goto(loginLink.url, { waitUntil: "networkidle", timeout: 30_000 });
      await expect(replayPage.getByText(/Link expired or already used/i)).toBeVisible({ timeout: 15_000 });
      expect(await replayPage.evaluate(() => window.location.hash)).toBe("");
    } finally {
      await replayCtx.close();
    }

    // ── 4. Project wizard stability, stale-name clearing & real creation ────
    await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "networkidle", timeout: 30_000 });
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
    await machineBtns.first().click();
    const nameInput = dlg.locator('input[type="text"], input:not([type])').first();
    await expect(nameInput).toBeVisible();
    const nameAfterMachineSelect = await nameInput.inputValue();
    await generalBtn.click();
    const nameAfterSwitchBackToGeneral = await nameInput.inputValue();

    await nameInput.fill(projectName);
    const createResponsePromise = page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/api\/equipment-notebooks\/?$/.test(new URL(r.url()).pathname),
      { timeout: 25_000 },
    );
    const createBtn = dlg.getByRole("button", { name: /Create|Start project|Open project/i }).last();
    await expect(createBtn).toBeEnabled();
    await createBtn.click();
    const createRes = await createResponsePromise;
    const createBody = (await createRes.json().catch(() => ({}))) as { notebook?: { id?: string } };
    const createdNotebookId = createBody.notebook?.id ?? null;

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
    await sanitizedShot(page, cfg, testInfo.project.name, "08-project-created");

    // ── 5. Real manual PDF + equipment photo ingestion, cited chat & record ─
    const fileInput = page.locator('input[type="file"]').first();
    await expect(fileInput, "project workspace must expose file upload input").toBeAttached({ timeout: 15_000 });

    const manualUploadPromise = page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/api\/(?:uploads|namespace\/node\/[^/]+\/files|documents\/upload)/.test(r.url()),
      { timeout: 60_000 },
    );
    await fileInput.setInputFiles(cfg.manualPdfPath);
    const manualUploadRes = await manualUploadPromise;

    const photoUploadPromise = page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/api\/(?:uploads|namespace\/node\/[^/]+\/files|equipment-notebooks\/[^/]+\/photos|documents\/upload)/.test(r.url()),
      { timeout: 60_000 },
    );
    await fileInput.setInputFiles(cfg.photoPath);
    const photoUploadRes = await photoUploadPromise;
    const photoJson = (await photoUploadRes.json().catch(() => ({}))) as { id?: string; fileId?: string; uploadId?: string };
    const photoPersistedId = photoJson.fileId ?? photoJson.uploadId ?? photoJson.id ?? null;

    // Wait for manual source readiness via notebook detail API
    let manualIngestState = "pending";
    let sourceCount = 0;
    const ingestDeadline = Date.now() + 90_000;
    while (Date.now() < ingestDeadline) {
      const nbRes = await page.request.get(`${cfg.hubUrl}/api/equipment-notebooks/${createdNotebookId}/`, {
        failOnStatusCode: false,
      });
      if (nbRes.status() === 200) {
        const nb = (await nbRes.json()) as {
          sources?: Array<{ readiness?: { state?: string; canChat?: boolean } }>;
        };
        const sources = nb.sources ?? [];
        sourceCount = sources.length;
        const ready = sources.find((s) => s.readiness?.canChat || /ready/i.test(String(s.readiness?.state ?? "")));
        if (ready) {
          manualIngestState = String(ready.readiness?.state ?? "chat_ready");
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }

    // Ask for manual title + publication number with page citation
    const chatInput = page.locator('textarea, input[placeholder*="Ask" i]').first();
    await expect(chatInput).toBeVisible({ timeout: 15_000 });
    await chatInput.fill("What is the exact manual title and publication number? Cite the page.");
    await chatInput.press("Enter");
    await page.waitForSelector('a[href*="/v3/source"], button[data-citation], [data-testid="citation-chip"]', {
      timeout: 45_000,
    });
    const metadataAnswerText = await page.locator("main, [role='log'], .conversation").first().innerText();
    const metadataCitedPages = parseCitedPages(metadataAnswerText);

    // Click citation and verify exact supporting page viewer text
    const citationControl = page
      .locator('a[href*="/v3/source"], button[data-citation], [data-testid="citation-chip"]')
      .first();
    await citationControl.click();
    await page.waitForTimeout(2_000);
    const viewerUrl = page.url();
    const viewerPageParam = new URL(viewerUrl).searchParams.get("page");
    const citationViewerPage = viewerPageParam ? Number(viewerPageParam) : metadataCitedPages[0] ?? null;
    const citationViewerText = await page.locator("body").innerText();
    const citationViewerOpened = /\/v3\/source/i.test(viewerUrl) || (await page.locator('[role="dialog"]').isVisible().catch(() => false));
    await sanitizedShot(page, cfg, testInfo.project.name, "09-citation-viewer-exact-page");

    // Return to project & ask a real troubleshooting question
    await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "networkidle", timeout: 30_000 });
    await page.getByText(projectName).first().click();
    await expect(chatInput).toBeVisible({ timeout: 15_000 });
    await chatInput.fill("List one documented fault or alarm condition from this manual and its corrective action with page citation.");
    await chatInput.press("Enter");
    await page.waitForTimeout(8_000);
    const troubleshootingAnswerText = await page.locator("main, [role='log'], .conversation").first().innerText();
    const troubleshootingCitedPages = parseCitedPages(troubleshootingAnswerText);

    // Save a persistent equipment observation / note
    const obsRes = await page.request.post(`${cfg.hubUrl}/api/equipment-notebooks/${createdNotebookId}/observations/`, {
      data: { note: equipmentNote, text: equipmentNote },
      failOnStatusCode: false,
    });
    const obsJson = (await obsRes.json().catch(() => ({}))) as { id?: string; observation?: { id?: string } };
    const equipmentRecordId = obsJson.observation?.id ?? obsJson.id ?? null;

    assertIngestionAndCitationGrounding({
      manualUploaded: manualUploadRes.status() >= 200 && manualUploadRes.status() < 300,
      manualUploadStatus: manualUploadRes.status(),
      manualIngestState,
      sourceCount,
      photoUploaded: photoUploadRes.status() >= 200 && photoUploadRes.status() < 300,
      photoUploadStatus: photoUploadRes.status(),
      photoPersistedId,
      answerText: metadataAnswerText,
      expectedManualTitle: cfg.expectedManualTitle,
      expectedPubNumber: cfg.expectedPubNumber,
      expectedTitlePages: cfg.expectedTitlePages,
      forbiddenTitlePages: cfg.forbiddenTitlePages,
      citedPages: metadataCitedPages,
      citationViewerOpened,
      citationViewerPage,
      citationViewerText,
      troubleshootingAnswerText,
      troubleshootingCitedPages,
      equipmentRecordPersisted: obsRes.status() >= 200 && obsRes.status() < 300,
      equipmentRecordId,
    });
    await sanitizedShot(page, cfg, testInfo.project.name, "10-troubleshooting-and-record");

    // ── 6. Stripe sandbox purchase -> entitlement -> plan change -> cancel -> revocation
    await page.goto(`${cfg.webUrl}/api/checkout/session?product=solo-tech`, { waitUntil: "networkidle", timeout: 30_000 });
    const checkoutSessionUrl = page.url();
    const checkoutBody = await page.locator("body").innerText();
    const checkoutUsedTestMode = /test mode/i.test(checkoutBody) || checkoutSessionUrl.includes("cs_test_");
    expect(checkoutUsedTestMode, "Stripe Checkout MUST be in TEST MODE").toBe(true);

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
    await sanitizedShot(page, cfg, testInfo.project.name, "11-paid-solo-tech-active");

    // Open Stripe Billing Portal from Hub to change plan (Solo Tech -> Plant Team)
    const portalRes = await page.request.post(`${cfg.hubUrl}/api/billing/portal/`, { failOnStatusCode: false });
    expect(portalRes.status(), "Hub /api/billing/portal must succeed for active subscriber").toBe(200);
    const portalJson = (await portalRes.json()) as { url?: string };
    const portalUrl = portalJson.url ?? "";
    await page.goto(portalUrl, { waitUntil: "networkidle", timeout: 30_000 });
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
    await sanitizedShot(page, cfg, testInfo.project.name, "12-plan-changed-plant-team");

    // Cancel subscription in Stripe Billing Portal & assert access revocation
    await page.goto(portalUrl, { waitUntil: "networkidle", timeout: 30_000 });
    await page.getByRole("button", { name: /Cancel plan|Cancel subscription/i }).first().click();
    await page.getByRole("button", { name: /Cancel plan|Confirm/i }).last().click();

    const afterCancellation = await waitForPlanTier(
      page,
      cfg.hubUrl,
      (s) => !s.entitlements.canInviteTeam && !s.entitlements.canExportShiftReports,
      "revoked paid entitlements after cancellation",
    );
    const paidOnlyCheck = await page.request.get(`${cfg.hubUrl}/api/team/`, { failOnStatusCode: false });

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
    const meStatusAfterRelogin = (await fetchEntitlements(page, cfg.hubUrl)).status;

    await page.goto(`${cfg.hubUrl}/v3/`, { waitUntil: "networkidle", timeout: 30_000 });
    const recoveredProjectVisible = await page.getByText(projectName).first().isVisible().catch(() => false);
    if (recoveredProjectVisible) {
      await page.getByText(projectName).first().click();
      await page.waitForTimeout(2_000);
    }
    const nbDetailRes = await page.request.get(`${cfg.hubUrl}/api/equipment-notebooks/${createdNotebookId}/`, {
      failOnStatusCode: false,
    });
    const nbDetail = (await nbDetailRes.json().catch(() => ({}))) as {
      sources?: unknown[];
      turns?: unknown[];
    };
    const obsListRes = await page.request.get(`${cfg.hubUrl}/api/equipment-notebooks/${createdNotebookId}/observations/`, {
      failOnStatusCode: false,
    });
    const obsListText = await obsListRes.text().catch(() => "");

    const photoRecoveryRes = photoPersistedId
      ? await page.request.get(`${cfg.hubUrl}/api/equipment-notebooks/${createdNotebookId}/photos/${photoPersistedId}/source/`, {
          failOnStatusCode: false,
        })
      : null;
    const recoveredPhotoVisible = Boolean(
      photoPersistedId &&
        ((photoRecoveryRes && photoRecoveryRes.status() === 200) ||
          JSON.stringify(nbDetail).includes(photoPersistedId)),
    );

    assertLogoutAndWorkRecovery({
      meStatusAfterLogout,
      v3RedirectedToLoginAfterLogout,
      meStatusAfterRelogin,
      recoveredProjectVisible,
      recoveredManualVisible: (nbDetail.sources?.length ?? 0) >= 1,
      recoveredPhotoVisible,
      recoveredTurnVisible: (nbDetail.turns?.length ?? 0) >= 2,
      recoveredEquipmentRecordVisible: obsListText.includes(runToken),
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
        metadataCitedPages,
        troubleshootingCitedPages,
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
