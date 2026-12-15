/**
 * Fail-closed guards, strict staging allowlists, secret sanitizers, email-link
 * extractors, and outcome judges for the permanent FactoryLM Customer-Journey
 * Acceptance Suite (issue #5232).
 *
 * Design rule: NO mandatory customer outcome may be silently skipped, defaulted
 * to pass, or satisfied without verifiable runtime evidence.
 */

import fs from "node:fs";
import type { Page, Route } from "@playwright/test";

export const ALLOWED_STAGING_WEB_ORIGINS = new Set(["https://staging.factorylm.com"]);
export const ALLOWED_STAGING_HUB_ORIGINS = new Set(["https://app-staging.factorylm.com"]);

export const FORBIDDEN_PRODUCTION_HOSTS = new Set([
  "factorylm.com",
  "www.factorylm.com",
  "app.factorylm.com",
  "cmms.factorylm.com",
]);

const ALLOWED_THIRD_PARTY_AUTH_AND_TEST_BILLING_HOSTS = new Set([
  "accounts.google.com",
  "oauth2.googleapis.com",
  "ssl.gstatic.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "www.gstatic.com",
  "lh3.googleusercontent.com",
  "checkout.stripe.com",
  "billing.stripe.com",
  "js.stripe.com",
  "api.stripe.com",
  "m.stripe.network",
  "q.stripe.com",
  "r.stripe.com",
  "b.stripecdn.com",
  "stripe-camo.global.ssl.fastly.net",
]);

const SHA40_RE = /^[0-9a-f]{40}$/;

export interface MandatoryJourneyConfig {
  readonly webUrl: string;
  readonly hubUrl: string;
  readonly expectWebGitSha: string;
  readonly expectHubGitSha: string;
  readonly inboxApiUrl: string;
  readonly inboxApiToken: string;
  readonly inboxEmailDomain: string;
  readonly manualPdfPath: string;
  readonly photoPath: string;
  readonly machineName: string;
  readonly machineManufacturer: string;
  readonly machineModel: string;
  readonly expectedManualTitle: string;
  readonly expectedPubNumber: string;
  readonly expectedTitlePages: readonly number[];
  readonly forbiddenTitlePages: readonly number[];
  readonly troubleshootingQuestion: string;
  readonly expectedTroubleshootingText: string;
  readonly expectedTroubleshootingPages: readonly number[];
  readonly googleStorageStatePath: string;
  readonly stripeTestEnabled: boolean;
  readonly proofDir: string;
}

export interface HealthIdentity {
  status?: unknown;
  service?: unknown;
  version?: unknown;
  gitSha?: unknown;
  builtAt?: unknown;
  deploymentGeneration?: unknown;
}

export interface WizardEvidence {
  machineCount: number;
  generalTopBeforeLoad: number;
  generalTopAfterLoad: number;
  nameAfterMachineSelect: string;
  nameAfterSwitchBackToGeneral: string;
  createdProjectName: string;
  projectCreateStatus: number;
  createdNotebookId: string | null;
}

export interface IngestionAndCitationEvidence {
  manualUploaded: boolean;
  manualUploadStatus: number;
  manualIngestState: string;
  sourceCount: number;
  photoUploaded: boolean;
  photoUploadStatus: number;
  photoPersistedId: string | null;
  answerText: string;
  expectedManualTitle: string;
  expectedPubNumber: string;
  expectedTitlePages: readonly number[];
  forbiddenTitlePages: readonly number[];
  citedPages: readonly number[];
  citationViewerOpened: boolean;
  citationViewerPage: number | null;
  citationViewerText: string;
  troubleshootingAnswerText: string;
  troubleshootingCitedPages: readonly number[];
  equipmentRecordPersisted: boolean;
  equipmentRecordId: string | null;
}

export interface PlanEntitlementSnapshot {
  status: string;
  plan: string | null;
  entitlements: {
    tier: string;
    canAccessWorkspace: boolean;
    canUseMiraChat: boolean;
    canExportShiftReports: boolean;
    canInviteTeam: boolean;
    canManageTeam: boolean;
    canUseCmmsSync: boolean;
    canUsePlantAnalytics: boolean;
  };
}

export interface SubscriptionLifecycleEvidence {
  checkoutUsedTestMode: boolean;
  checkoutSessionUrl: string;
  portalOpened: boolean;
  portalUrl: string;
  initialFree: PlanEntitlementSnapshot;
  afterSoloPurchase: PlanEntitlementSnapshot;
  afterPlanChange: PlanEntitlementSnapshot;
  afterCancellation: PlanEntitlementSnapshot;
  paidOnlyEndpointStatusAfterCancel: number;
}

export interface LogoutAndRecoveryEvidence {
  meStatusAfterLogout: number;
  v3RedirectedToLoginAfterLogout: boolean;
  meStatusAfterRelogin: number;
  recoveredProjectVisible: boolean;
  recoveredManualVisible: boolean;
  recoveredPhotoVisible: boolean;
  recoveredTurnVisible: boolean;
  recoveredEquipmentRecordVisible: boolean;
}

/**
 * Strictly validates that Web and Hub destinations are allowlisted staging origins.
 * Production origins are ALWAYS rejected. Localhost loopback is permitted ONLY
 * when `allowLoopbackForMutationTest` is explicitly true in the isolated mutation test.
 */
export function assertStagingOrigins(
  webUrl: string,
  hubUrl: string,
  opts: { allowLoopbackForMutationTest?: boolean } = {},
): { webOrigin: string; hubOrigin: string } {
  let web: URL;
  let hub: URL;
  try {
    web = new URL(webUrl);
    hub = new URL(hubUrl);
  } catch {
    throw new Error(`Invalid WEB_URL or HUB_URL (web=${webUrl}, hub=${hubUrl})`);
  }

  for (const [label, u] of [
    ["WEB_URL", web],
    ["HUB_URL", hub],
  ] as const) {
    if (FORBIDDEN_PRODUCTION_HOSTS.has(u.hostname.toLowerCase())) {
      throw new Error(`FORBIDDEN PRODUCTION TARGET: ${label} resolved to ${u.origin}. Refusing to run.`);
    }
  }

  if (opts.allowLoopbackForMutationTest) {
    const isLoopback = (u: URL) => u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
    if (!isLoopback(web) || !isLoopback(hub)) {
      throw new Error(`Mutation test loopback mode requires http://127.0.0.1 origins (got ${web.origin}, ${hub.origin})`);
    }
    return { webOrigin: web.origin, hubOrigin: hub.origin };
  }

  if (!ALLOWED_STAGING_WEB_ORIGINS.has(web.origin)) {
    throw new Error(
      `WEB_URL ${web.origin} is not in the strict staging allowlist (${[...ALLOWED_STAGING_WEB_ORIGINS].join(", ")})`,
    );
  }
  if (!ALLOWED_STAGING_HUB_ORIGINS.has(hub.origin)) {
    throw new Error(
      `HUB_URL ${hub.origin} is not in the strict staging allowlist (${[...ALLOWED_STAGING_HUB_ORIGINS].join(", ")})`,
    );
  }
  return { webOrigin: web.origin, hubOrigin: hub.origin };
}

/**
 * Checks whether an outbound browser request URL is permitted during a staging
 * acceptance run. Hard-rejects production FactoryLM hosts and live Stripe keys.
 */
export function assertAllowedNetworkUrl(
  rawUrl: string,
  allowedOrigins: ReadonlySet<string>,
  opts: { allowInboxOrigin?: string | null } = {},
): void {
  if (/^(?:data:|blob:|about:)/i.test(rawUrl)) return;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Blocked unparseable browser request URL: ${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (FORBIDDEN_PRODUCTION_HOSTS.has(host)) {
    throw new Error(`ACCIDENTAL PRODUCTION INTERACTION BLOCKED: attempted request to ${parsed.origin}${parsed.pathname}`);
  }
  if (/(?:pk_live_|sk_live_|cs_live_|rk_live_)/i.test(rawUrl)) {
    throw new Error("LIVE STRIPE IDENTIFIER BLOCKED: live billing keys/sessions are forbidden in staging acceptance");
  }
  if (allowedOrigins.has(parsed.origin)) return;
  if (opts.allowInboxOrigin && parsed.origin === opts.allowInboxOrigin) return;
  if (parsed.protocol === "https:" && !parsed.port && ALLOWED_THIRD_PARTY_AUTH_AND_TEST_BILLING_HOSTS.has(host)) return;
  throw new Error(`BLOCKED NON-ALLOWLISTED NETWORK TARGET: ${parsed.origin}${parsed.pathname}`);
}

/** Validate Location before issuing a second request. Keep redirects disabled on both requests. */
export function resolveStagingAlias(
  webOrigin: string,
  aliasPath: string,
  canonicalPath: string,
  status: number,
  location: string | undefined,
): URL {
  if (![301, 302, 307, 308].includes(status) || !location) {
    throw new Error(`${aliasPath} must redirect to its canonical staging URL`);
  }
  const target = new URL(location, webOrigin);
  if (target.href !== new URL(canonicalPath, webOrigin).href) {
    throw new Error(`${aliasPath} did not redirect to its canonical staging URL`);
  }
  return target;
}

/**
 * Attest every page and redirect request independently of the Chromium proxy.
 * Intercept direct browser requests early, and use the request event to record
 * hops that Playwright does not route a second time.
 */
export async function installStagingNetworkGuard(
  page: Page,
  allowedOrigins: ReadonlySet<string>,
): Promise<{ violations: string[] }> {
  const violations: string[] = [];
  const context = page.context();
  const inspect = (raw: string): boolean => {
    if (/^(?:data:|blob:|about:)/.test(raw)) return true;
    try {
      assertAllowedNetworkUrl(raw, allowedOrigins);
      return true;
    } catch {
      let origin = "invalid destination";
      try { origin = new URL(raw).origin; } catch { /* Avoid copying a malformed URL to a receipt. */ }
      if (!violations.includes(origin)) violations.push(origin);
      return false;
    }
  };
  context.on("request", (request) => { inspect(request.url()); });
  await context.route("**/*", async (route: Route) => {
    if (inspect(route.request().url())) await route.continue();
    else await route.abort("blockedbyclient");
  });
  return { violations };
}

function parsePageList(raw: string | undefined, fallback: number[]): number[] {
  if (!raw || !raw.trim()) return fallback;
  const nums = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (nums.length === 0) throw new Error(`Invalid page list: "${raw}"`);
  return nums;
}

/**
 * Loads and validates EVERY mandatory prerequisite for the full customer-journey
 * acceptance suite. Throws with a complete list of missing prerequisites so no
 * mandatory outcome can ever be silently skipped.
 */
export function requireMandatoryJourneyConfig(env: NodeJS.ProcessEnv = process.env): MandatoryJourneyConfig {
  const webUrl = (env.WEB_URL ?? "https://staging.factorylm.com").replace(/\/+$/, "");
  const hubUrl = (env.HUB_URL ?? "https://app-staging.factorylm.com").replace(/\/+$/, "");
  const { webOrigin, hubOrigin } = assertStagingOrigins(webUrl, hubUrl);

  const missing: string[] = [];
  const expectWebGitSha = (env.EXPECT_WEB_GIT_SHA ?? "").trim().toLowerCase();
  const expectHubGitSha = (env.EXPECT_HUB_GIT_SHA ?? "").trim().toLowerCase();
  if (!SHA40_RE.test(expectWebGitSha)) {
    missing.push("EXPECT_WEB_GIT_SHA (mandatory 40-char lowercase git SHA of deployed staging mira-web)");
  }
  if (!SHA40_RE.test(expectHubGitSha)) {
    missing.push("EXPECT_HUB_GIT_SHA (mandatory 40-char lowercase git SHA of deployed staging mira-hub)");
  }

  const inboxApiUrl = (env.JOURNEY_INBOX_API_URL ?? "").trim();
  const inboxApiToken = (env.JOURNEY_INBOX_API_TOKEN ?? "").trim();
  const inboxEmailDomain = (env.JOURNEY_INBOX_EMAIL_DOMAIN ?? "").trim();
  if (!inboxApiUrl) missing.push("JOURNEY_INBOX_API_URL (test mailbox API for fresh signup & magic-link email capture)");
  if (!inboxEmailDomain) missing.push("JOURNEY_INBOX_EMAIL_DOMAIN (synthetic test email domain for fresh registration)");

  const manualPdfPath = (env.JOURNEY_MANUAL_PDF ?? "").trim();
  if (!manualPdfPath || !fs.existsSync(manualPdfPath)) {
    missing.push("JOURNEY_MANUAL_PDF (readable local PDF path, e.g. Micro810 2080-UM001G-EN-E manual)");
  }

  const photoPath = (env.JOURNEY_PHOTO_PATH ?? "").trim();
  if (!photoPath || !fs.existsSync(photoPath)) {
    missing.push("JOURNEY_PHOTO_PATH (readable equipment/nameplate photo file)");
  }

  const expectedManualTitle = (env.JOURNEY_EXPECTED_MANUAL_TITLE ?? "").trim();
  const expectedPubNumber = (env.JOURNEY_EXPECTED_PUB_NUMBER ?? "").trim();
  const troubleshootingQuestion = (env.JOURNEY_TROUBLESHOOTING_QUESTION ?? "").trim();
  const expectedTroubleshootingText = (env.JOURNEY_EXPECTED_TROUBLESHOOTING_TEXT ?? "").trim();
  if (!troubleshootingQuestion) missing.push("JOURNEY_TROUBLESHOOTING_QUESTION (unhinted fixture question)");
  if (!expectedTroubleshootingText) missing.push("JOURNEY_EXPECTED_TROUBLESHOOTING_TEXT (independently verified answer expectation)");
  if (!env.JOURNEY_EXPECTED_TROUBLESHOOTING_PAGES?.trim()) missing.push("JOURNEY_EXPECTED_TROUBLESHOOTING_PAGES (verified physical PDF pages)");
  const machineName = (env.JOURNEY_MACHINE_NAME ?? "").trim();
  const machineManufacturer = (env.JOURNEY_MACHINE_MANUFACTURER ?? "").trim();
  const machineModel = (env.JOURNEY_MACHINE_MODEL ?? "").trim();
  if (!machineName) missing.push("JOURNEY_MACHINE_NAME (the reviewed synthetic equipment fixture name)");
  if (!machineManufacturer) missing.push("JOURNEY_MACHINE_MANUFACTURER (manufacturer of the reviewed synthetic fixture)");
  if (!machineModel) missing.push("JOURNEY_MACHINE_MODEL (model shown on the reviewed nameplate fixture)");
  if (!expectedManualTitle) missing.push("JOURNEY_EXPECTED_MANUAL_TITLE (exact printed manual title expected in answer)");
  if (!expectedPubNumber) missing.push("JOURNEY_EXPECTED_PUB_NUMBER (exact publication number expected in answer)");

  const googleStorageStatePath = (env.JOURNEY_GOOGLE_STORAGE_STATE ?? "").trim();
  if (!googleStorageStatePath || !fs.existsSync(googleStorageStatePath)) {
    missing.push("JOURNEY_GOOGLE_STORAGE_STATE (Playwright storage state for synthetic staging Google test account)");
  }

  const stripeTestEnabled = env.JOURNEY_STRIPE_TEST_ENABLED === "1";
  if (!stripeTestEnabled) {
    missing.push("JOURNEY_STRIPE_TEST_ENABLED=1 (explicit confirmation that Stripe sandbox test mode is armed on staging)");
  }

  if (missing.length > 0) {
    throw new Error(
      `MANDATORY ACCEPTANCE PREREQUISITES MISSING (zero-skip policy — refusing false pass):\n  - ${missing.join("\n  - ")}`,
    );
  }

  const inbox = new URL(inboxApiUrl);
  if (inbox.protocol !== "https:" || inbox.username || inbox.password || inbox.hash ||
      FORBIDDEN_PRODUCTION_HOSTS.has(inbox.hostname.toLowerCase())) {
    throw new Error("JOURNEY_INBOX_API_URL must be a dedicated HTTPS test mailbox endpoint without embedded credentials or a fragment");
  }

  return {
    webUrl: webOrigin,
    hubUrl: hubOrigin,
    expectWebGitSha,
    expectHubGitSha,
    inboxApiUrl: inbox.href,
    inboxApiToken,
    inboxEmailDomain,
    manualPdfPath,
    photoPath,
    machineName,
    machineManufacturer,
    machineModel,
    expectedManualTitle,
    expectedPubNumber,
    expectedTitlePages: parsePageList(env.JOURNEY_EXPECTED_TITLE_PAGES, [1, 2]),
    forbiddenTitlePages: parsePageList(env.JOURNEY_FORBIDDEN_TITLE_PAGES, [38]),
    troubleshootingQuestion,
    expectedTroubleshootingText,
    expectedTroubleshootingPages: parsePageList(env.JOURNEY_EXPECTED_TROUBLESHOOTING_PAGES, []),
    googleStorageStatePath,
    stripeTestEnabled,
    proofDir: (env.PROOF_DIR ?? "").trim(),
  };
}

/**
 * Verifies BOTH deployed staging services (mira-web AND mira-hub) are healthy
 * and match their exact expected 40-char git SHAs.
 */
export function assertDeployedIdentity(
  webHealth: HealthIdentity,
  hubHealth: HealthIdentity,
  expectedWebSha: string,
  expectedHubSha: string,
): void {
  if (!SHA40_RE.test(expectedWebSha) || !SHA40_RE.test(expectedHubSha)) {
    throw new Error("Expected Web and Hub git SHAs must both be 40-char lowercase hex strings");
  }
  if (webHealth.status !== "ok" || webHealth.service !== "mira-web") {
    throw new Error(`Staging mira-web health invalid: ${JSON.stringify(webHealth)}`);
  }
  if (webHealth.gitSha !== expectedWebSha) {
    throw new Error(`Staging mira-web SHA drift: expected ${expectedWebSha}, deployed ${String(webHealth.gitSha)}`);
  }
  if (hubHealth.status !== "ok" || hubHealth.service !== "mira-hub") {
    throw new Error(`Staging mira-hub health invalid: ${JSON.stringify(hubHealth)}`);
  }
  if (hubHealth.gitSha !== expectedHubSha) {
    throw new Error(`Staging mira-hub SHA drift: expected ${expectedHubSha}, deployed ${String(hubHealth.gitSha)}`);
  }
}

/**
 * Extracts a staging verification or magic-link URL from an email body, asserting
 * it targets ONLY the allowlisted staging Hub origin and carries the token strictly
 * in the URL fragment (`#token=...`), never in the query string.
 */
export function extractVerifiedLinkFromEmail(
  body: string,
  expectedHubOrigin: string,
  kind: "onboarding" | "login",
): { url: string; redactedUrl: string } {
  const expectedPath = kind === "onboarding" ? "/signup/" : "/magic/";
  const matches = body.match(/https:\/\/[^\s"'<>]+/gi) ?? [];
  for (const raw of matches) {
    let u: URL;
    try {
      u = new URL(raw.replace(/[).,;]+$/, ""));
    } catch {
      continue;
    }
    if (u.origin !== expectedHubOrigin) continue;
    if (!u.pathname.endsWith(expectedPath) && !u.pathname.endsWith(expectedPath.slice(0, -1))) continue;
    if (u.searchParams.has("token")) {
      throw new Error(`SECURITY FAILURE: ${kind} email leaked token in query string instead of URL fragment`);
    }
    const frag = new URLSearchParams(u.hash.startsWith("#") ? u.hash.slice(1) : u.hash);
    const token = frag.get("token")?.trim();
    if (!token || token.length < 16) {
      throw new Error(`SECURITY FAILURE: ${kind} email link missing valid fragment #token=...`);
    }
    const redacted = `${u.origin}${u.pathname}${u.search}#token=[REDACTED]`;
    return { url: u.href, redactedUrl: redacted };
  }
  throw new Error(`No valid ${kind} link targeting ${expectedHubOrigin}${expectedPath} found in email body`);
}

/**
 * Enforces mandatory project-wizard invariants: machines actually loaded, General
 * stayed fixed above async load (<= 2px drift), machine selection auto-filled,
 * switching back to General cleared the stale machine name, and project creation
 * actually persisted with HTTP 201.
 */
export function assertWizardStabilityAndNameCleanup(ev: WizardEvidence): void {
  if (ev.machineCount < 1) {
    throw new Error("WIZARD FAILURE: expected >= 1 machine in staging workspace so async reflow & stale-name transitions are actually tested");
  }
  const driftPx = Math.abs(ev.generalTopAfterLoad - ev.generalTopBeforeLoad);
  if (driftPx > 2) {
    throw new Error(`WIZARD REFLOW FAILURE: General button shifted by ${driftPx.toFixed(1)}px under async machine load (max 2px)`);
  }
  if (!ev.nameAfterMachineSelect.trim()) {
    throw new Error("WIZARD FAILURE: selecting a machine did not auto-fill project name");
  }
  if (ev.nameAfterSwitchBackToGeneral !== "") {
    throw new Error(
      `WIZARD STALE NAME FAILURE: switching back to General retained stale machine name "${ev.nameAfterSwitchBackToGeneral}"`,
    );
  }
  if (!ev.createdProjectName.trim()) {
    throw new Error("WIZARD FAILURE: created project name was empty");
  }
  if (ev.projectCreateStatus !== 201 || !ev.createdNotebookId) {
    throw new Error(
      `WIZARD PERSISTENCE FAILURE: project creation did not return 201 + notebookId (status=${ev.projectCreateStatus}, id=${String(ev.createdNotebookId)})`,
    );
  }
}

/**
 * Enforces mandatory ingestion, citation grounding, citation viewer accuracy,
 * troubleshooting grounding, and persistent equipment record creation.
 */
export function assertIngestionAndCitationGrounding(ev: IngestionAndCitationEvidence): void {
  if (!ev.manualUploaded || ev.manualUploadStatus < 200 || ev.manualUploadStatus >= 300) {
    throw new Error(`INGESTION FAILURE: manual PDF upload failed (uploaded=${ev.manualUploaded}, status=${ev.manualUploadStatus})`);
  }
  if (!["chat_ready_basic", "chat_ready_enhanced"].includes(ev.manualIngestState) || ev.sourceCount < 1) {
    throw new Error(`INGESTION FAILURE: manual PDF not chat-ready (state=${ev.manualIngestState}, sources=${ev.sourceCount})`);
  }
  if (!ev.photoUploaded || ev.photoUploadStatus < 200 || ev.photoUploadStatus >= 300 || !ev.photoPersistedId) {
    throw new Error(`INGESTION FAILURE: equipment photo was not uploaded & persisted (status=${ev.photoUploadStatus}, id=${String(ev.photoPersistedId)})`);
  }

  const normAnswer = ev.answerText.toLowerCase();
  if (!normAnswer.includes(ev.expectedManualTitle.toLowerCase())) {
    throw new Error(`GROUNDING FAILURE: answer omitted expected manual title "${ev.expectedManualTitle}"`);
  }
  if (!normAnswer.includes(ev.expectedPubNumber.toLowerCase())) {
    throw new Error(`GROUNDING FAILURE: answer omitted expected publication number "${ev.expectedPubNumber}"`);
  }
  if (ev.citedPages.length === 0) {
    throw new Error("CITATION FAILURE: metadata answer included zero page citations");
  }
  for (const badPage of ev.forbiddenTitlePages) {
    if (ev.citedPages.includes(badPage)) {
      throw new Error(`CITATION FAILURE: metadata answer cited forbidden non-title page p.${badPage}`);
    }
  }
  if (!ev.citedPages.every((p) => ev.expectedTitlePages.includes(p))) {
    throw new Error(
      `CITATION FAILURE: cited pages [${ev.citedPages.join(", ")}] include unsupported pages outside [${ev.expectedTitlePages.join(", ")}]`,
    );
  }

  if (!ev.citationViewerOpened || ev.citationViewerPage === null || !ev.expectedTitlePages.includes(ev.citationViewerPage)) {
    throw new Error(
      `CITATION VIEWER FAILURE: opening citation did not land on supporting page (opened=${ev.citationViewerOpened}, page=${String(ev.citationViewerPage)})`,
    );
  }
  const normViewer = ev.citationViewerText.toLowerCase();
  const viewerSupportsTitleOrPub =
    normViewer.includes(ev.expectedManualTitle.toLowerCase()) ||
    normViewer.includes(ev.expectedPubNumber.toLowerCase());
  if (!viewerSupportsTitleOrPub) {
    throw new Error("CITATION VIEWER FAILURE: opened cited page text does not contain the supported manual title or publication number");
  }

  if (ev.troubleshootingAnswerText.trim().length < 25 || ev.troubleshootingCitedPages.length === 0 ||
      ev.troubleshootingAnswerText.trim() === ev.answerText.trim()) {
    throw new Error("TROUBLESHOOTING FAILURE: troubleshooting response lacked grounded answer text or page citations");
  }
  if (!ev.equipmentRecordPersisted || !ev.equipmentRecordId) {
    throw new Error("PERSISTENCE FAILURE: equipment record / shift note was not persisted to backend");
  }
}

/**
 * Enforces the complete Stripe sandbox subscription lifecycle:
 * free baseline -> Solo Tech purchase -> Plant Team plan change -> cancellation -> access revocation.
 */
function hasPlan(snapshot: PlanEntitlementSnapshot, expected: "technician_free" | "solo_tech" | "plant_team"): boolean {
  const { entitlements } = snapshot;
  const isPlant = expected === "plant_team";
  return snapshot.status === "approved" && snapshot.plan === expected && entitlements.tier === expected &&
    entitlements.canAccessWorkspace === true && entitlements.canUseMiraChat === true &&
    entitlements.canExportShiftReports === (expected !== "technician_free") &&
    entitlements.canInviteTeam === isPlant && entitlements.canManageTeam === isPlant &&
    entitlements.canUseCmmsSync === isPlant && entitlements.canUsePlantAnalytics === isPlant;
}

export function assertSubscriptionLifecycle(ev: SubscriptionLifecycleEvidence): void {
  if (!ev.checkoutUsedTestMode || /cs_live_|pk_live_|sk_live_/i.test(ev.checkoutSessionUrl)) {
    throw new Error("BILLING SAFETY FAILURE: checkout was not verified as Stripe TEST MODE");
  }
  if (!hasPlan(ev.initialFree, "technician_free")) {
    throw new Error("ENTITLEMENT FAILURE: initial free account did not match technician_free baseline");
  }
  if (!hasPlan(ev.afterSoloPurchase, "solo_tech")) {
    throw new Error("ENTITLEMENT FAILURE: Solo Tech purchase did not activate solo_tech entitlements");
  }
  if (!ev.portalOpened || !/^https:\/\/(?:[a-z0-9-]+\.)?billing\.stripe\.com\//i.test(ev.portalUrl)) {
    throw new Error("BILLING PORTAL FAILURE: expected billing.stripe.com portal session");
  }
  if (!hasPlan(ev.afterPlanChange, "plant_team")) {
    throw new Error("ENTITLEMENT FAILURE: subscription change to Plant Team did not activate team entitlements");
  }
  if (!hasPlan(ev.afterCancellation, "technician_free")) {
    throw new Error("REVOCATION FAILURE: cancelled subscription did not restore exactly the free technician entitlements");
  }
  if (ev.paidOnlyEndpointStatusAfterCancel !== 403) {
    throw new Error(
      `REVOCATION FAILURE: paid-only API returned HTTP ${ev.paidOnlyEndpointStatusAfterCancel} after cancellation (expected 403)`,
    );
  }
}

/**
 * Enforces genuine logout invalidation, fresh re-login, and full recovery of saved work.
 */
export function assertLogoutAndWorkRecovery(ev: LogoutAndRecoveryEvidence): void {
  if (ev.meStatusAfterLogout !== 401) {
    throw new Error(`LOGOUT FAILURE: GET /api/me/ returned HTTP ${ev.meStatusAfterLogout} after logout (expected 401)`);
  }
  if (!ev.v3RedirectedToLoginAfterLogout) {
    throw new Error("LOGOUT FAILURE: visiting /v3/ after logout did not redirect to /login/");
  }
  if (ev.meStatusAfterRelogin !== 200) {
    throw new Error(`RELOGIN FAILURE: GET /api/me/ returned HTTP ${ev.meStatusAfterRelogin} after re-login (expected 200)`);
  }
  const missing: string[] = [];
  if (!ev.recoveredProjectVisible) missing.push("saved project");
  if (!ev.recoveredManualVisible) missing.push("uploaded manual PDF");
  if (!ev.recoveredPhotoVisible) missing.push("uploaded equipment photo");
  if (!ev.recoveredTurnVisible) missing.push("troubleshooting conversation turn");
  if (!ev.recoveredEquipmentRecordVisible) missing.push("persistent equipment record");
  if (missing.length > 0) {
    throw new Error(`WORK RECOVERY FAILURE after re-login — missing: ${missing.join(", ")}`);
  }
}

const SECRET_STRING_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/#token=[^\s"'&]+/gi, "#token=[REDACTED]"],
  [/([?&]token=)[^&\s"']+/gi, "$1[REDACTED]"],
  [/\b(?:sk_live|sk_test|pk_live|pk_test|rk_live|rk_test|whsec)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_STRIPE_KEY]"],
  [/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, "Bearer [REDACTED]"],
  [/(next-auth\.session-token|__Secure-next-auth\.session-token)=[^;\s"']+/gi, "$1=[REDACTED]"],
  [/\b[a-zA-Z0-9._%+-]+@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g, "[REDACTED_EMAIL]@$1"],
];

const SENSITIVE_KEY_RE = /^(?:password|token|secret|cookie|set-cookie|authorization|apiKey|api_key|csrfToken|email)$/i;

/** Recursively redacts credentials, tokens, cookies, and email local-parts before saving artifacts. */
export function sanitizeEvidence<T>(value: T): T {
  if (typeof value === "string") {
    let out: string = value;
    for (const [pattern, replacement] of SECRET_STRING_PATTERNS) {
      out = out.replace(pattern, replacement);
    }
    return out as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeEvidence(item)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeEvidence(v);
      }
    }
    return out as T;
  }
  return value;
}

const UNREDACTED_LEAK_RE =
  /(?:#token=(?!\[REDACTED\])[^\s"'&]+|[?&]token=(?!\[REDACTED\])[^\s"'&]+|\b(?:sk_live|sk_test|whsec)_[A-Za-z0-9_-]{8,}\b|next-auth\.session-token=(?!\[REDACTED\])[^;\s"']+|\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._-]{12,}\b)/i;

/** Hard-fails if any serialized artifact still contains an unredacted token, cookie, or secret. */
export function assertNoSecretsInArtifact(serialized: string): void {
  const match = serialized.match(UNREDACTED_LEAK_RE);
  if (match) {
    throw new Error(`EVIDENCE SANITIZATION FAILURE: unredacted credential/token pattern detected in artifact`);
  }
}
