/**
 * mira-web — Beta onboarding funnel for FactoryLM.
 *
 * Hono on Bun. Routes:
 *   GET  /                        → Homepage
 *   GET  /cmms                    → Serve CMMS landing / dashboard page
 *   GET  /limitations             → Honest "what we don't do yet" page (#677)
 *   GET  /assess                  → Digital Transformation Scorecard (lead magnet)
 *   GET  /activated               → Post-payment single-purpose upload page
 *   GET  /blog                    → Blog index (articles + fault codes link)
 *   GET  /blog/fault-codes        → Fault code library index
 *   GET  /blog/:slug              → Individual blog post or fault code article
 *   GET  /sitemap.xml             → Dynamic sitemap
 *   GET  /llms.txt                → LLM/AI-crawler product summary (GEO foundation)
 *   GET  /llms-full.txt           → Extended LLM content disclosure
 *   GET  /api/health              → Liveness probe
 *   POST /api/register            → Create pending tenant + start nurture
 *   GET  /api/checkout            → Stripe Checkout redirect ($97/mo)
 *   POST /api/stripe/webhook      → Stripe webhook handler
 *   GET  /api/billing-portal      → Stripe Customer Portal redirect
 *   GET  /api/me                  → User profile + quota (active only)
 *   GET  /api/quota               → Daily query quota status (active only)
 *   POST /api/ingest/manual       → Proxy PDF upload to mira-mcp (active only)
 *   GET  /demo/work-orders        → Static ticker data (no auth)
 *   POST /api/mira/chat           → SSE AI chat via mira-pipeline (active only)
 *   GET  /demo/tenant-work-orders → Real WOs for authenticated user (active only)
 *   GET  /qr-test                  → Branded QR display page (no auth; ?tenant_id &tenant_name)
 *   GET  /admin/qr-print          → Admin: list assets + select stickers (ADMIN only)
 *   POST /api/admin/qr-print-batch → Admin: UPSERT tags + generate Avery 5163 PDF (ADMIN only)
 *   POST /api/pilot-request        → Store pilot request intake + notify owner + capture event (#4877, #4881 rework)
 */

import { Hono, type Context } from "hono";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";
import { deployIdentity } from "./capabilities/deploy-identity.js";
import { hubUrl } from "./capabilities/hub-origin.js";
import {
  isCheckoutEnabled,
  isMiraCheckoutPlan,
  miraCheckoutPriceId,
  resolveCheckoutCompleteLocation,
} from "./capabilities/checkout-gate.js";
import { hubSessionPresent } from "./lib/hub-handoff.js";
import { withAdvisoryTerms } from "./factorylm-ui/advisory-terms.js";
import { createFactorylmMarketingRouter, marketingAliasRedirect, pricingReturnLocation } from "./factorylm-ui/marketing-next.js";
import {
  submitPilotRequest,
  ensurePilotRequestSchema,
  pilotRequestLimiterKey,
} from "./capabilities/pilot-request.js";
import { renderHome } from "./views/home.js";
import { renderCmms, renderSamplePlaceholder } from "./views/cmms.js";
import { renderLimitations } from "./views/limitations.js";
import { renderSecurity } from "./views/security.js";
import { renderOffline } from "./views/offline.js";
import {
  createMagicLink,
  validateAndConsumeToken,
  buildMagicLinkUrl,
  checkMagicLinkRateLimit,
  neonMagicLinkStorage,
  auditMagicLink,
} from "./lib/magic-link.js";
import { sendMagicLinkEmail } from "./lib/mailer.js";
import { signToken, requireAuth, requireActive, type MiraTokenPayload } from "./lib/auth.js";
import { buildSessionCookie, parseCookies } from "./lib/cookie-session.js";
import {
  createWorkOrder,
  listWorkOrders,
  signupUser,
  signinUser,
} from "./lib/atlas.js";
import { deriveAtlasPassword } from "./lib/crypto.js";
import {
  findTenantByEmail,
  findTenantById,
  createTenant,
  getQuota,
  logQuery,
  hasQuotaRemaining,
  updateTenantTier,
  updateTenantStripe,
  updateTenantAtlas,
  updateTenantEmailStatus,
  updateTenantSeedStatus,
  recordProvisioningAttempt,
  findTenantByStripeCustomerId,
  ensureSchema,
} from "./lib/quota.js";
import { finalizeActivation } from "./lib/activation.js";
import { captureServerEvent } from "./lib/posthog-server.js";
import {
  queryMira,
  buildSSEStream,
  parseWORecommendation,
} from "./lib/mira-chat.js";
import { seedDemoData } from "./seed/demo-data.js";
import { seedAssetFromNameplate } from "./seed/knowledge-seed.js";
import { importCSV } from "./lib/csv-import.js";
import { sendBetaWelcomeEmail, sendActivatedEmail, sendRawEmail } from "./lib/mailer.js";
import { startDripScheduler } from "./lib/drip.js";
import { recordAuditEvent, requestMetadata } from "./lib/audit.js";
import {
  requestSoftDelete,
  purgePendingDeletions,
} from "./lib/account-deletion.js";
import { getMfaState } from "./lib/quota.js";
import { decryptSecret, verifyTotp, findRecoveryCodeIndex } from "./lib/mfa.js";
import {
  createCheckoutSession,
  createDirectCheckoutSession,
  createDriveCommanderCheckoutSession,
  createPortalSession,
  constructWebhookEvent,
  listCheckoutSessionPriceIds,
  verifyDCProSession,
} from "./lib/stripe.js";
import {
  claimStripeEvent,
  markStripeEventDone,
  releaseStripeEvent,
} from "./capabilities/stripe-events.js";
import {
  applyBillingSignal,
  billingSignalFromEvent,
  defaultBillingDeps,
} from "./capabilities/billing-status.js";
import { handleSpecialProductCheckout } from "./capabilities/stripe-product-routing.js";
import {
  defaultPartnerKeyRevocationDeps,
  revokePartnerKeysForSubscription,
  shouldRevokePartnerKeysForEvent,
} from "./capabilities/partner-key-revocation.js";
import { ensureDCProTenant } from "./lib/dc-pro-activation.js";
import {
  activateHubUserByEmail,
  expireHubUserByEmail,
} from "./lib/hub-user-activation.js";
import {
  recordPendingHubProvisioning,
  markHubProvisioningDoneByEmail,
  reconcilePendingHubProvisioning,
} from "./lib/hub-provisioning-queue.js";
import { FAULT_CODES } from "./data/fault-codes.js";
import { BLOG_POSTS } from "./data/blog-posts.js";
import { blogRedirectPath } from "./data/blog-redirects.js";
import { buildSitemapXml } from "./lib/sitemap.js";
import {
  renderBlogPost,
  renderFaultCodePage,
  renderBlogIndex,
  renderFaultCodeIndex,
} from "./lib/blog-renderer.js";
import {
  createActivationCode,
  validateAndActivate,
  getConnectionStatus,
  ensureConnectSchema,
} from "./lib/connect.js";
import { FEATURES, renderFeaturePage } from "./lib/feature-renderer.js";
import { getPack, getFault, getParameter } from "./lib/drive-pack-data.js";
import {
  renderDriveLandingPage,
  renderFaultPage,
  renderFaultNotFound,
  renderParameterPage,
  renderParameterNotFound,
} from "./lib/drive-commander-renderer.js";
import {
  getLiveFaultCodes,
  getLiveBlogPosts,
  invalidateCache,
} from "./lib/blog-db.js";
import { m } from "./routes/m.js";
import { mChooser } from "./routes/m-chooser.js";
import { mReport, mReportApi } from "./routes/m-report.js";
import { mRegister, mRegisterApi } from "./routes/m-register.js";
import { adminPages, adminApi } from "./routes/admin/qr-print.js";
import { qrAnalytics } from "./routes/admin/qr-analytics.js";
import { adminChannelPages, adminChannelApi } from "./routes/admin/channels.js";
import { qrTest } from "./routes/qr-test.js";
import { printsensePage } from "./routes/printsense.js";
import { inbox } from "./routes/inbox.js";
import { mfa } from "./routes/mfa.js";
import { probeStateRoute } from "./routes/probe-state.js";
import { trailingSlashRedirectTarget } from "./lib/trailing-slash.js";

// Merged content: static seed + NeonDB live drafts
let allFaultCodes = [...FAULT_CODES];
let allBlogPosts = [...BLOG_POSTS];

async function refreshBlogContent() {
  try {
    const dbCodes = await getLiveFaultCodes();
    const dbPosts = await getLiveBlogPosts();
    const seedSlugs = new Set(FAULT_CODES.map((f) => f.slug));
    const seedPostSlugs = new Set(BLOG_POSTS.map((p) => p.slug));
    allFaultCodes = [
      ...FAULT_CODES,
      ...dbCodes.filter((c) => !seedSlugs.has(c.slug)),
    ];
    allBlogPosts = [
      ...BLOG_POSTS,
      ...dbPosts.filter((p) => !seedPostSlugs.has(p.slug)),
    ];
    console.log(
      "[blog] Refreshed: %d fault codes (%d from DB), %d posts (%d from DB)",
      allFaultCodes.length, dbCodes.length,
      allBlogPosts.length, dbPosts.length,
    );
  } catch (e) {
    console.warn("[blog] Refresh failed, using cached data:", e);
  }
}

// Initial load + refresh every 5 minutes
refreshBlogContent();
setInterval(() => {
  invalidateCache();
  refreshBlogContent();
}, 5 * 60 * 1000);

export const app = new Hono();

// Middleware
// Trim trailing slashes — /pricing/ → /pricing (simplifies routing, fixes #2179)
app.use("*", async (c, next) => {
  // Codex F33: the bounded marketing adapter answers its own aliases first
  // (same-origin 302/no-store); generic normalization would 301 to production.
  const alias = await marketingAliasRedirect(c.req.method, c.req.url, c.req.raw.headers);
  if (alias) return alias;
  const target = trailingSlashRedirectTarget(c.req.url, c.req.raw.headers);
  if (target) return c.redirect(target, 301);
  await next();
});
// P0.3 (#890): CORS only on the API surface, with an explicit origin
// allowlist (was app.use("*", cors()) = ACAO * on every route). Marketing/HTML
// routes get no CORS header (browser same-origin default).
const allowedOrigins = (
  process.env.PLG_API_ALLOWED_ORIGINS ??
  "https://factorylm.com,https://www.factorylm.com,https://app.factorylm.com,http://localhost:3000,http://localhost:3200"
)
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
app.use(
  "/api/*",
  cors({
    origin: (origin) => (allowedOrigins.includes(origin) ? origin : ""),
  }),
);

// Ensure Content-Length is set on all non-streaming text responses.
// Bun sends HTML/JSON with chunked transfer encoding; nginx cannot synthesize
// Content-Length for HEAD from a chunked body and returns 0 instead — breaking
// LinkedIn/Slack preview unfurls and uptime monitors (issue #617).
// Buffering here sets Content-Length on the GET response; Hono then propagates
// it to HEAD responses automatically (strips body, keeps header).
app.use("*", async (c, next) => {
  await next();
  const ct = c.res.headers.get("content-type") ?? "";
  if (
    !c.res.headers.has("content-length") &&
    !ct.includes("event-stream") &&
    (ct.startsWith("text/") || ct.startsWith("application/json") || ct.startsWith("application/xml"))
  ) {
    const body = await c.res.arrayBuffer();
    c.res = new Response(body, { status: c.res.status, headers: c.res.headers });
    c.res.headers.set("content-length", String(body.byteLength));
  }
});

// QR scan routes — /m/:asset_tag (auth optional), /m/:asset_tag/choose, /m/:asset_tag/report
app.route("/", printsensePage); // GET /printsense + POST /printsense/interest (PR-D)
app.route("/m", mChooser);     // GET /m/:asset_tag/choose[?set_pref=...]
app.route("/m", mReport);      // GET /m/:asset_tag/report
app.route("/m", mRegister);    // GET /m/:asset_tag/register (auto-register form)
app.route("/m", m);            // GET /m/:asset_tag (main entry — must register last so subroutes match first)
app.route("/", mReportApi);    // POST /api/m/report
app.route("/", mRegisterApi);  // POST /api/m/auto-register (#439)

// QR test page — branded asset sheet, no auth required (sales/demo tool)
app.route("/", qrTest);                 // handles GET /qr-test[?tenant_id=&tenant_name=]

// Admin routes — QR print page + batch PDF endpoint + channel config
app.route("/admin", adminPages);        // handles GET /admin/qr-print
app.route("/", adminApi);               // handles POST /api/admin/qr-print-batch
app.route("/admin", qrAnalytics);       // handles GET /admin/qr-analytics
app.route("/admin", adminChannelPages); // handles GET /admin/channels
app.route("/", adminChannelApi);        // handles POST /api/admin/channels

// Magic email inbox (Unit 3): Google Apps Script poller webhook (HMAC-signed)
app.route("/api/v1/inbox", inbox);       // POST /api/v1/inbox/email

// MFA (TOTP) — Tier 1 #9. Free on every plan; SSO is the upsell.
app.route("/api/auth/mfa", mfa);         // setup / enable / disable / status

// Account deletion (Tier 1 #8) — CCPA "right to be forgotten" answer.
// Soft delete now, hard purge after 30 days.
app.delete("/api/v1/account", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;
  const tenant = await findTenantById(user.sub);
  if (!tenant) return c.json({ error: "Tenant not found" }, 404);

  const body = (await c.req.json().catch(() => null)) as
    | { confirm?: string; code?: string; recovery_code?: string; reason?: string }
    | null;

  // Defensive confirmation phrase — protects against XSRF / accidental
  // clicks. Exact-match required.
  if (body?.confirm !== "DELETE") {
    return c.json(
      { error: "Send {\"confirm\":\"DELETE\"} in the body to proceed." },
      400,
    );
  }

  // If MFA is enabled, require re-auth (TOTP or recovery code) before
  // accepting the deletion. Stops a stolen session from nuking an account.
  const mfaState = await getMfaState(user.sub);
  if (mfaState.enabled && mfaState.secretEnc) {
    const code = (body?.code ?? "").trim();
    const recovery = (body?.recovery_code ?? "").trim();
    let pass = false;
    try {
      const secret = decryptSecret(mfaState.secretEnc);
      if (/^\d{6}$/.test(code) && verifyTotp(secret, code)) pass = true;
    } catch {
      pass = false;
    }
    if (!pass && recovery) {
      const idx = findRecoveryCodeIndex(recovery, mfaState.recoveryCodesHashed);
      if (idx >= 0) pass = true;
    }
    if (!pass) {
      return c.json({ error: "MFA re-auth required (code or recovery_code)" }, 401);
    }
  }

  const meta = requestMetadata(c);
  const result = await requestSoftDelete({
    tenant,
    ip: meta.ip,
    userAgent: meta.userAgent,
    reason: body?.reason,
  });
  return c.json(result, 200);
});

// Daily worker — runs the hard purge for tenants past their 30-day grace.
const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
if (process.env.NODE_ENV !== "test" && process.env.MIRA_DISABLE_PURGE_WORKER !== "1") {
  setInterval(() => {
    purgePendingDeletions().catch((err) =>
      console.error("[purge] worker error:", err),
    );
  }, PURGE_INTERVAL_MS);
  // First run on a 60s delay so the server is fully up.
  setTimeout(() => {
    purgePendingDeletions().catch((err) =>
      console.error("[purge] worker error (initial):", err),
    );
  }, 60_000);
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

// Cache static assets for 1 day. These files are not content-hash fingerprinted,
// so we stay conservative rather than using immutable/max-age=31536000.
app.use(async (c, next) => {
  await next();
  const path = c.req.path;
  if (/\.(js|css|png|jpg|jpeg|svg|webp|woff2?|ttf|ico)$/i.test(path)) {
    if (!c.res.headers.get("Cache-Control")) {
      c.header("Cache-Control", "public, max-age=86400");
    }
  }
});

app.use("/public/*", serveStatic({ root: "./" }));
// Marketing/site imagery served at the conventional /images/* path so the
// landing page can reference assets the way every other web app does
// (without a /public/ prefix). Without this route, anything under
// public/images/ 404s — that's the bug PR #933 flagged for
// /images/app-screenshot-desktop.png and that the v0.3.0 hero swap
// also tripped on. Fixed here for v0.3.1.
app.use("/images/*", serveStatic({ root: "./public" }));
// Exact marketing routes only; default off. Existing API/policy/article handlers continue below.
app.route("/", createFactorylmMarketingRouter());
app.use("/manifest.json", serveStatic({ path: "./public/manifest.json" }));
app.use("/sw.js", serveStatic({ path: "./public/sw.js" }));
app.use("/robots.txt", serveStatic({ path: "./public/robots.txt" }));
app.use("/og-image.png", serveStatic({ path: "./public/og-image.png" }));
// Wave A+B design-system assets — root-served so head() can reference them
// without the /public/ prefix (matches the head() helper's <link> output).
app.use("/_tokens.css", serveStatic({ path: "./public/_tokens.css" }));
app.use("/_components.css", serveStatic({ path: "./public/_components.css" }));
app.use("/_dark-theme.css", serveStatic({ path: "./public/_dark-theme.css" }));
app.use("/sun-toggle.js", serveStatic({ path: "./public/sun-toggle.js" }));
app.use("/feature-cartoons.js", serveStatic({ path: "./public/feature-cartoons.js" }));
app.use("/pwa-install.js", serveStatic({ path: "./public/pwa-install.js" }));
app.use("/status", serveStatic({ path: "./public/status.html" }));

// Dynamic sitemap (replaces static file). URL set + <lastmod> logic lives in
// the pure, unit-tested buildSitemapXml() helper.
app.get("/sitemap.xml", (c) => {
  const today = new Date().toISOString().split("T")[0];
  const xml = buildSitemapXml("https://factorylm.com", today, allBlogPosts, allFaultCodes);
  return new Response(xml, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Homepage — server-rendered via renderHome() (composes head() + Wave-B helpers)
app.get("/", (c) => {
  return c.html(renderHome(c.req.url));
});

// Health probe
// Deploy identity (#3910): reports the build-time MIRA_GIT_SHA so the deploy
// workflows can assert gitSha == approved_rc_sha at runtime. See
// src/capabilities/deploy-identity.ts.
app.get("/api/health", (c) => c.json(deployIdentity()));

// Service status (CRA-280) — reads /tmp/probe-state.jsonl written by external probe
app.route("/api/probe-state", probeStateRoute);

// PostHog analytics init (closes #618)
// Public API key is safe in HTML, but we serve it from server env so
// dev/staging/prod can use different projects without source changes.
// If PLG_POSTHOG_KEY is unset, a no-op stub is shipped so calls to
// posthog.capture(...) in HTML never throw — analytics is disabled silently.
const POSTHOG_HOST = (process.env.PLG_POSTHOG_HOST || "https://us.i.posthog.com").trim();
app.get("/posthog-init.js", (c) => {
  const key = (process.env.PLG_POSTHOG_KEY || "").trim();
  c.header("Content-Type", "application/javascript; charset=utf-8");
  // Cache for 5 minutes — same as static assets — but vary by host so a
  // key rotation is picked up quickly without a hard reload.
  c.header("Cache-Control", "public, max-age=300");
  if (!key) {
    return c.body(
      "// PostHog: PLG_POSTHOG_KEY is unset; analytics disabled.\n" +
      "window.posthog={capture:function(){},identify:function(){},init:function(){},reset:function(){}};\n",
    );
  }
  // Stock PostHog snippet, plus a tiny convenience: track clicks on any
  // [data-cta] element so marketing CTAs show up in funnels without the
  // HTML having to call posthog.capture() manually.
  return c.body(
    "!function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(\".\");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement(\"script\")).type=\"text/javascript\",p.crossOrigin=\"anonymous\",p.async=!0,p.src=s.api_host.replace(\".i.posthog.com\",\"-assets.i.posthog.com\")+\"/static/array.js\",(r=t.getElementsByTagName(\"script\")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a=\"posthog\",u.people=u.people||[],u.toString=function(t){var e=\"posthog\";return\"posthog\"!==a&&(e+=\".\"+a),t||(e+=\" (stub)\"),e},u.people.toString=function(){return u.toString(1)+\".people (stub)\"},o=\"init capture register register_once register_for_session unregister unregister_for_session getFeatureFlag getFeatureFlagPayload isFeatureEnabled reloadFeatureFlags updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures on onFeatureFlags onSurveysLoaded onSessionId getSurveys getActiveMatchingSurveys renderSurvey canRenderSurvey canRenderSurveyAsync identify setPersonProperties group resetGroups setPersonPropertiesForFlags resetPersonPropertiesForFlags setGroupPropertiesForFlags resetGroupPropertiesForFlags reset get_distinct_id getGroups get_session_id get_session_replay_url alias set_config startSessionRecording stopSessionRecording sessionRecordingStarted captureException loadToolbar get_property getSessionProperty createPersonProfile opt_in_capturing opt_out_capturing has_opted_in_capturing has_opted_out_capturing clear_opt_in_out_capturing\".split(\" \"),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);\n" +
    `posthog.init(${JSON.stringify(key)}, { api_host: ${JSON.stringify(POSTHOG_HOST)}, person_profiles: "identified_only", capture_pageview: true, disable_session_recording: true });\n` +
    "document.addEventListener('click', function(e){var el=e.target.closest('[data-cta]');if(el){posthog.capture('cta_click',{cta:el.getAttribute('data-cta'),href:el.getAttribute('href')||null,page:location.pathname});}}, {capture:true});\n",
  );
});

// CMMS landing — server-rendered (#SO-070): one-input magic-link form
app.get("/cmms", (c) => {
  return c.html(renderCmms(c.req.url));
});

// Limitations page (#677 / #SO-005) — honest "what we don't do yet"
app.get("/limitations", (c) => {
  return c.html(renderLimitations(c.req.url));
});

// Security page (#893) — infrastructure, data protection, AI safety, compliance roadmap
app.get("/security", (c) => {
  return c.html(renderSecurity(c.req.url));
});

// Offline page — where the disconnected tablet build stands (#5265). Status page, not a launch.
app.get("/offline", (c) => {
  return c.html(renderOffline(c.req.url));
});

// Sample workspace placeholder (#SO-070 AC4) — Phase-0 destination after sign-in.
app.get("/sample", (c) => {
  return c.html(renderSamplePlaceholder());
});

// Post-payment single-purpose upload page (activation email lands here).
// The "moment of highest motivation" — get a manual uploaded before the
// dashboard is shown. Access-gated client-side (token in ?token= query),
// the /api/ingest/manual proxy handles server-side tier enforcement.
//
// LOOM_UPLOAD_URL normalization: Loom's /share/ URLs set X-Frame-Options=deny
// and cannot be iframed; only /embed/ URLs work. We auto-convert either form
// and fall back to a static placeholder block when the env var is unset.
app.get("/activated", async (c) => {
  const raw = (process.env.LOOM_UPLOAD_URL || "").trim();
  const normalized = raw.replace("/share/", "/embed/");
  const isValidEmbed = /^https:\/\/[^\s"'<>]+$/.test(normalized);
  const loomContent = isValidEmbed
    ? `<iframe src="${normalized}" allowfullscreen title="How to upload your first manual"></iframe>`
    : `<div class="loom-placeholder"><span>Loom feed / awaiting signal</span></div>`;
  const file = Bun.file("./public/activated.html");
  const html = (await file.text()).replaceAll("{{LOOM_CONTENT}}", loomContent);
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});

app.get("/pricing", async (c) => {
  const file = Bun.file("./public/pricing.html");
  return new Response(await file.text(), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});

app.get("/assess", async (c) => {
  const file = Bun.file("./public/assess.html");
  return new Response(await file.text(), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});

// Expo / mobile-optimized direct-purchase page. Stable URL for QR codes and SMS.
app.get("/buy", async (c) => {
  const file = Bun.file("./public/buy.html");
  return new Response(await file.text(), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});

// GEO foundation (#681) — llmstxt.org standard for AI-crawler content disclosure
app.get("/llms.txt", async (c) => {
  const file = Bun.file("./public/llms.txt");
  return new Response(await file.text(), {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" },
  });
});

app.get("/llms-full.txt", async (c) => {
  const file = Bun.file("./public/llms-full.txt");
  return new Response(await file.text(), {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" },
  });
});

app.get("/privacy", async (c) => {
  const file = Bun.file("./public/privacy.html");
  return new Response(await file.text(), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});

app.get("/terms", async (c) => {
  const file = Bun.file("./public/terms.html");
  return new Response(withAdvisoryTerms(await file.text()), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});

app.get("/trust", async (c) => {
  const file = Bun.file("./public/trust.html");
  return new Response(await file.text(), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});

app.get("/.well-known/security.txt", async (c) => {
  const file = Bun.file("./public/.well-known/security.txt");
  return new Response(await file.text(), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
});

app.get("/legal/dpa", async (c) => {
  const file = Bun.file("./public/legal/dpa.html");
  return new Response(await file.text(), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});

// ---------------------------------------------------------------------------
// Blog — Articles + Fault Code Library
// ---------------------------------------------------------------------------

// Blog index (articles + fault code library link)
app.get("/blog", (c) =>
  c.html(renderBlogIndex(allBlogPosts, allFaultCodes.length)),
);

// Fault code library index
app.get("/blog/fault-codes", (c) =>
  c.html(renderFaultCodeIndex(allFaultCodes)),
);

// Individual post or fault code article
app.get("/blog/:slug", (c) => {
  const slug = c.req.param("slug");
  const redirectTo = blogRedirectPath(slug);
  if (redirectTo) return c.redirect(redirectTo, 301);

  // Check blog posts first
  const post = allBlogPosts.find((p) => p.slug === slug);
  if (post) return c.html(renderBlogPost(post, allBlogPosts, allFaultCodes));

  // Then fault codes
  const fc = allFaultCodes.find((f) => f.slug === slug);
  if (fc) return c.html(renderFaultCodePage(fc, allFaultCodes, undefined, allBlogPosts));

  return c.notFound();
});

// ---------------------------------------------------------------------------
// Feature deep-dive pages — /feature/:slug
// ---------------------------------------------------------------------------

app.get("/feature/:slug", (c) => {
  const slug = c.req.param("slug");
  const feature = FEATURES[slug];
  if (!feature) return c.notFound();
  return c.html(renderFeaturePage(feature));
});

// ---------------------------------------------------------------------------
// Drive Commander — public, indexable pack pages (AB-1: PowerFlex 525)
//   GET /drive-commander/:model                -> landing (fault-code library)
//   GET /drive-commander/:model/faults/:code   -> cited fault page
// Content is served from a vendored, committed pack (src/data/drive-packs/*.json);
// every answer is cited from the pack — no generic AI. No auth; free tier only.
// ---------------------------------------------------------------------------
app.get("/drive-commander/:model", async (c) => {
  const pack = getPack(c.req.param("model"));
  if (!pack) return c.notFound();

  const checkout = c.req.query("checkout");
  const sessionId = c.req.query("session_id") ?? "";
  let isPro = false;

  // 1. Verify a fresh Stripe checkout session to grant a Pro entitlement cookie.
  // The webhook may arrive after this redirect, so we upsert the tenant here
  // (ensureDCProTenant is idempotent — the webhook becomes a no-op backup).
  if (checkout === "success" && sessionId) {
    const verified = await verifyDCProSession(sessionId).catch(() => null);
    if (verified) {
      const dcTenant = await ensureDCProTenant(verified).catch(() => null);
      // Grant isPro from the verified session regardless of the tenant DB state —
      // the upsert above guarantees tier is set, but we never block on it.
      isPro = true;
      const tok = await signToken({
        tenantId: dcTenant?.id ?? verified.customerId,
        email: dcTenant?.email ?? verified.email,
        tier: "drive_commander_pro",
        atlasCompanyId: 0,
        atlasUserId: 0,
        atlasRole: "USER",
      });
      c.header("Set-Cookie", buildSessionCookie(tok));
    }
  }

  // 2. Accept existing session JWT (cookie) for returning Pro subscribers.
  if (!isPro) {
    const raw = c.req.header("cookie") ?? "";
    const cookies = Object.fromEntries(
      raw.split(";").map((s) => {
        const [k, ...v] = s.trim().split("=");
        return [k ?? "", v.join("=")];
      }),
    );
    const sessionCookie = cookies["mira_session"] ?? "";
    if (sessionCookie) {
      const { verifyToken } = await import("./lib/auth.js");
      const payload = await verifyToken(sessionCookie).catch(() => null);
      if (payload?.tier === "drive_commander_pro") {
        isPro = true;
      }
    }
  }

  return c.html(
    renderDriveLandingPage(pack, { checkout, isPro }),
  );
});

app.get("/drive-commander/:model/faults/:code", (c) => {
  const pack = getPack(c.req.param("model"));
  if (!pack) return c.notFound();
  const fault = getFault(pack, c.req.param("code"));
  if (!fault) return c.html(renderFaultNotFound(pack, c.req.param("code")), 404);
  return c.html(renderFaultPage(pack, fault));
});

app.get("/drive-commander/:model/parameters/:pid", (c) => {
  const pack = getPack(c.req.param("model"));
  if (!pack) return c.notFound();
  const param = getParameter(pack, c.req.param("pid"));
  if (!param) return c.html(renderParameterNotFound(pack, c.req.param("pid")), 404);
  return c.html(renderParameterPage(pack, param));
});

// Static demo work orders for unauthenticated hero ticker
app.get("/demo/work-orders", (c) =>
  c.json([
    {
      id: "WO000341",
      title: "VFD overcurrent fault E05 — Pump Station 2",
      priority: "HIGH",
      status: "OPEN",
      ai: true,
      assetName: "GS10 VFD",
      minutesAgo: 4,
    },
    {
      id: "WO000342",
      title: "Conveyor belt tension adjustment — Line 3",
      priority: "MEDIUM",
      status: "IN_PROGRESS",
      ai: false,
      assetName: "Conveyor Belt",
      minutesAgo: 22,
    },
    {
      id: "WO000343",
      title: "Air compressor won't build pressure — Shop Floor",
      priority: "HIGH",
      status: "OPEN",
      ai: true,
      assetName: "Air Compressor",
      minutesAgo: 37,
    },
    {
      id: "WO000344",
      title: "Robot joint 3 grease interval overdue — Cell 4",
      priority: "MEDIUM",
      status: "OPEN",
      ai: false,
      assetName: "FANUC R-30iB",
      minutesAgo: 61,
    },
    {
      id: "WO000345",
      title: "Encoder cable replacement — Cell 4",
      priority: "HIGH",
      status: "COMPLETE",
      ai: true,
      assetName: "FANUC R-30iB",
      minutesAgo: 180,
    },
    {
      id: "WO000346",
      title: "Bearing temp high on drive motor — Line 3",
      priority: "HIGH",
      status: "OPEN",
      ai: true,
      assetName: "Drive Motor",
      minutesAgo: 8,
    },
    {
      id: "WO000347",
      title: "Hydraulic pressure drop — Press Station 1",
      priority: "MEDIUM",
      status: "IN_PROGRESS",
      ai: false,
      assetName: "Hydraulic Press",
      minutesAgo: 95,
    },
    {
      id: "WO000348",
      title: "PLC comms loss — Packaging Line 2",
      priority: "HIGH",
      status: "OPEN",
      ai: true,
      assetName: "Allen-Bradley PLC",
      minutesAgo: 12,
    },
  ])
);

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

// Per-IP rate limiter for /api/register.
// Token bucket: 5 requests per minute, 20 per hour. In-memory; single-instance OK.
// Blocks signup-flood / SMTP-bomb attempts while keeping legit signup traffic free.
const REGISTER_RATE_BUCKETS = new Map<string, { minute: number[]; hour: number[] }>();
const REGISTER_LIMIT_PER_MINUTE = 5;
const REGISTER_LIMIT_PER_HOUR = 20;

function checkRegisterRateLimit(ip: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const minuteAgo = now - 60_000;
  const hourAgo = now - 3_600_000;
  const bucket = REGISTER_RATE_BUCKETS.get(ip) ?? { minute: [], hour: [] };
  bucket.minute = bucket.minute.filter((t) => t > minuteAgo);
  bucket.hour = bucket.hour.filter((t) => t > hourAgo);
  if (bucket.minute.length >= REGISTER_LIMIT_PER_MINUTE) {
    return { allowed: false, retryAfterSec: Math.ceil((bucket.minute[0] + 60_000 - now) / 1000) };
  }
  if (bucket.hour.length >= REGISTER_LIMIT_PER_HOUR) {
    return { allowed: false, retryAfterSec: Math.ceil((bucket.hour[0] + 3_600_000 - now) / 1000) };
  }
  bucket.minute.push(now);
  bucket.hour.push(now);
  REGISTER_RATE_BUCKETS.set(ip, bucket);
  return { allowed: true, retryAfterSec: 0 };
}

function getClientIp(headers: Headers, fallback = "unknown"): string {
  const fwd = headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return headers.get("x-real-ip") || headers.get("cf-connecting-ip") || fallback;
}

// Cross-origin guard for /api/register — block browser-driven cross-origin POSTs.
// Empty/null Origin (same-origin or curl) is allowed; any cross-origin Origin must
// be in the allowlist. ALLOWED_ORIGINS env override comma-separated.
const REGISTER_ALLOWED_ORIGINS = (process.env.PLG_REGISTER_ALLOWED_ORIGINS ||
  "https://factorylm.com,https://www.factorylm.com,http://localhost:3000,http://localhost:3200")
  .split(",").map(s => s.trim()).filter(Boolean);

app.post("/api/register", async (c) => {
  const origin = c.req.header("origin");
  if (origin && !REGISTER_ALLOWED_ORIGINS.includes(origin)) {
    return c.json({ error: "Forbidden origin" }, 403);
  }

  const ip = getClientIp(c.req.raw.headers);
  const rl = checkRegisterRateLimit(ip);
  if (!rl.allowed) {
    c.header("Retry-After", String(rl.retryAfterSec));
    return c.json(
      { error: "Too many signup attempts. Please try again in a minute." },
      429,
    );
  }

  const body = await c.req.json();
  const { email, company, firstName } = body;

  if (!email || !company) {
    return c.json({ error: "email and company are required" }, 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ error: "Invalid email address" }, 400);
  }

  try {
    // Check if tenant already exists
    const existing = await findTenantByEmail(email);
    if (existing) {
      // Active user returning — give them a token
      if (existing.tier === "active") {
        const token = await signToken({
          tenantId: existing.id,
          email,
          tier: existing.tier,
          atlasCompanyId: 0,
          atlasUserId: 0,
          atlasRole: "USER",
        });
        c.header("Set-Cookie", buildSessionCookie(token));
        // A paying customer touched us — sweep any queued Hub provisioning
        // (e.g. they paid before registering on the Hub). Fire-and-forget.
        reconcilePendingHubProvisioning({ email }).catch((err) =>
          console.error("[register] Hub provisioning reconcile failed:", err),
        );
        captureServerEvent({
          event: "register_submitted",
          distinctId: existing.id,
          properties: { tier: "active", path: "returning_active", company },
        });
        return c.json({ success: true, token, tenantId: existing.id });
      }
      // Pending/churned — still in nurture or needs to resubscribe
      captureServerEvent({
        event: "register_submitted",
        distinctId: existing.id,
        properties: { tier: existing.tier, path: "returning_pending_or_churned", company },
      });
      return c.json({ success: true, pending: true, message: "Check your email for next steps" });
    }

    const tenantId = crypto.randomUUID();

    // Create tenant as pending — no product access until payment
    await createTenant({
      id: tenantId,
      email,
      company,
      firstName: firstName || "",
      tier: "pending",
      atlasPassword: "",
      atlasCompanyId: 0,
      atlasUserId: 0,
    });

    const meta = requestMetadata(c);
    void recordAuditEvent({
      tenantId,
      action: "tenant.signup",
      metadata: { email, company },
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    // Send beta welcome email (async, don't block response)
    sendBetaWelcomeEmail(
      email,
      firstName || email.split("@")[0],
      company
    ).catch((err) => console.error("[register] Welcome email failed:", err));

    captureServerEvent({
      event: "register_submitted",
      distinctId: tenantId,
      properties: { tier: "pending", path: "new_tenant", company },
    });

    return c.json({ success: true, pending: true, message: "Check your email" });
  } catch (err) {
    console.error("[register] Error:", err);
    return c.json({ error: "Registration failed. Please try again." }, 500);
  }
});

// ---------------------------------------------------------------------------
// Free 30-day pilot request intake (#4877, reworked #4881) — first five pilot
// customers, no price shown anywhere.
//
// Owner decision (#4881): the Hub signup flow is the pilot application; ads
// use Meta/Google's native lead-gen forms, not a website-to-React
// integration. So there is no `/pilot` presentation route here. This JSON
// API is the intake behind that decision: it stores (and notifies on) a
// pilot request regardless of where it originated — a lead-form export or
// import, or any future first-party form — tagged by `lead_source`.
//
// Codex round-1 remediation (PR #4881, F2/F3 — both still hold after the
// page removal; F1, the standalone-page BLOCKER, is resolved by deleting the
// page rather than migrating it to the shared shell):
// - F3: a dedicated per-IP rate bucket (NOT shared with /api/register — a
//   flood of invalid cross-origin pilot submissions must not lock out real
//   signups, and vice versa), plus a same-origin guard: Content-Type must be
//   application/json (rejects the no-preflight "simple request" cross-site
//   POST pattern, e.g. text/plain bodies), and the resolved Origin — or the
//   Referer's origin when Origin is absent — must be in the allowlist.
//   Reuses REGISTER_ALLOWED_ORIGINS (PLG_REGISTER_ALLOWED_ORIGINS) rather
//   than inventing a second origin env var; add a staging web host there
//   when one exists.
// - F2: submitPilotRequest() itself no longer lets a stalled owner-email send
//   block the response after the row has committed — see pilot-request.ts.
// ---------------------------------------------------------------------------

const PILOT_REQUEST_RATE_BUCKETS = new Map<string, { minute: number[]; hour: number[] }>();
const PILOT_REQUEST_LIMIT_PER_MINUTE = 5;
const PILOT_REQUEST_LIMIT_PER_HOUR = 20;

function checkPilotRequestRateLimit(ip: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const minuteAgo = now - 60_000;
  const hourAgo = now - 3_600_000;
  const bucket = PILOT_REQUEST_RATE_BUCKETS.get(ip) ?? { minute: [], hour: [] };
  bucket.minute = bucket.minute.filter((t) => t > minuteAgo);
  bucket.hour = bucket.hour.filter((t) => t > hourAgo);
  if (bucket.minute.length >= PILOT_REQUEST_LIMIT_PER_MINUTE) {
    return { allowed: false, retryAfterSec: Math.ceil((bucket.minute[0] + 60_000 - now) / 1000) };
  }
  if (bucket.hour.length >= PILOT_REQUEST_LIMIT_PER_HOUR) {
    return { allowed: false, retryAfterSec: Math.ceil((bucket.hour[0] + 3_600_000 - now) / 1000) };
  }
  bucket.minute.push(now);
  bucket.hour.push(now);
  PILOT_REQUEST_RATE_BUCKETS.set(ip, bucket);
  return { allowed: true, retryAfterSec: 0 };
}

/**
 * Resolve the request's claimed origin for the pilot-request guard: the
 * Origin header when present, else the origin parsed from Referer. Returns
 * null when neither is present/parseable — callers must treat null as
 * untrusted (reject), not as "same-origin, allow".
 */
function resolvePilotRequestOrigin(c: Context): string | null {
  const origin = c.req.header("origin");
  if (origin) return origin;
  const referer = c.req.header("referer");
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      return null;
    }
  }
  return null;
}

app.post("/api/pilot-request", async (c) => {
  const contentType = (c.req.header("content-type") || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    return c.json({ error: "Content-Type must be application/json" }, 415);
  }

  const claimedOrigin = resolvePilotRequestOrigin(c);
  if (!claimedOrigin || !REGISTER_ALLOWED_ORIGINS.includes(claimedOrigin)) {
    return c.json({ error: "Forbidden origin" }, 403);
  }

  const ip = pilotRequestLimiterKey(c.req.raw.headers);
  const rl = checkPilotRequestRateLimit(ip);
  if (!rl.allowed) {
    c.header("Retry-After", String(rl.retryAfterSec));
    return c.json(
      { error: "Too many requests. Please try again in a minute." },
      429,
    );
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid request body" }, 400);
  }

  try {
    const result = await submitPilotRequest(body);
    if (!result.ok) {
      return c.json({ errors: result.errors }, 400);
    }
    return c.json({ success: true, id: result.id });
  } catch (err) {
    console.error("[pilot-request] Error:", err);
    return c.json({ error: "Could not submit your request. Please try again." }, 500);
  }
});

// ---------------------------------------------------------------------------
// Magic-link sign-in (#SO-070)
// ---------------------------------------------------------------------------

app.post("/api/magic-link", async (c) => {
  let email: string;
  let plan: string | undefined;
  try {
    const body = await c.req.json();
    email = String(body?.email ?? "").trim().toLowerCase();
    const rawPlan = String(body?.plan ?? "").trim().toLowerCase();
    plan = rawPlan && /^[a-z]{1,32}$/.test(rawPlan) ? rawPlan : undefined;
  } catch {
    return c.json({ error: "Invalid request body" }, 400);
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json(
      { error: "That email doesn't look right — check it and try again" },
      400
    );
  }

  const ip =
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    "";
  const userAgent = c.req.header("user-agent") ?? "";

  if (!checkMagicLinkRateLimit(email)) {
    auditMagicLink({
      email,
      action: "magic_link.rate_limited",
      ip,
      userAgent,
    }).catch(() => {});
    return c.json(
      { error: "Please wait a minute before requesting another link." },
      429
    );
  }

  try {
    let tenant = await findTenantByEmail(email);
    if (!tenant) {
      const tenantId = crypto.randomUUID();
      await createTenant({
        id: tenantId,
        email,
        company: "",
        firstName: "",
        tier: "pending",
        atlasPassword: "",
        atlasCompanyId: 0,
        atlasUserId: 0,
      });
      tenant = await findTenantByEmail(email);
    }
    if (!tenant) {
      console.error("[magic-link] Tenant lookup failed after create");
      return c.json({ error: "Something went wrong. Please try again." }, 500);
    }

    const storage = neonMagicLinkStorage();
    const created = await createMagicLink(storage, {
      tenantId: tenant.id,
      email,
    });

    const publicUrl = process.env.PUBLIC_URL || "https://factorylm.com";
    const loginUrl = buildMagicLinkUrl(publicUrl, created.token, email);

    auditMagicLink({
      email,
      action: "magic_link.requested",
      tenantId: tenant.id,
      ip,
      userAgent,
      meta: plan ? { plan } : undefined,
    }).catch(() => {});

    sendMagicLinkEmail(email, loginUrl)
      .then((sent) =>
        auditMagicLink({
          email,
          action: sent ? "magic_link.sent" : "magic_link.invalid",
          tenantId: tenant!.id,
          ip,
          userAgent,
          meta: sent ? undefined : { reason: "send_failed" },
        }).catch(() => {})
      )
      .catch((err) => console.error("[magic-link] Send failed:", err));

    return c.json({
      success: true,
      message: "Check your email for the sign-in link.",
    });
  } catch (err) {
    console.error("[magic-link] Error:", err);
    return c.json({ error: "Something went wrong. Please try again." }, 500);
  }
});

app.get("/api/magic/login", async (c) => {
  const token = c.req.query("token") ?? "";
  const queryEmail = c.req.query("email") ?? "";
  if (!token) {
    return c.html(magicLinkErrorPage("Missing token"), 400);
  }

  const ip =
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    "";
  const userAgent = c.req.header("user-agent") ?? "";

  try {
    const storage = neonMagicLinkStorage();
    const result = await validateAndConsumeToken(storage, token);
    if (!result.ok) {
      auditMagicLink({
        email: queryEmail,
        action: "magic_link.invalid",
        ip,
        userAgent,
        meta: { reason: result.reason },
      }).catch(() => {});
      const msg =
        result.reason === "expired"
          ? "This sign-in link has expired. Request a new one below."
          : result.reason === "already_consumed"
            ? "This sign-in link has already been used. Request a new one."
            : "We couldn't verify that link. Request a new one below.";
      return c.html(magicLinkErrorPage(msg), 410);
    }

    const tenant = await findTenantById(result.tenantId);
    if (!tenant) {
      return c.html(magicLinkErrorPage("Account not found"), 404);
    }

    const sessionToken = await signToken({
      tenantId: tenant.id,
      email: tenant.email,
      tier: tenant.tier,
      atlasCompanyId: tenant.atlas_company_id || 0,
      atlasUserId: tenant.atlas_user_id || 0,
      atlasRole: "USER",
    });

    auditMagicLink({
      email: tenant.email,
      action: "magic_link.consumed",
      tenantId: tenant.id,
      ip,
      userAgent,
    }).catch(() => {});

    c.header("Set-Cookie", buildSessionCookie(sessionToken));

    // Login is a natural retry point for the Stripe → Hub bridge: if this
    // tenant paid before their hub_users row existed, land it now.
    reconcilePendingHubProvisioning({ email: tenant.email }).catch((err) =>
      console.error("[magic-link/login] Hub provisioning reconcile failed:", err),
    );

    return c.redirect(`/sample?token=${encodeURIComponent(sessionToken)}`, 302);
  } catch (err) {
    console.error("[magic-link/login] Error:", err);
    return c.html(magicLinkErrorPage("Something went wrong"), 500);
  }
});

function magicLinkErrorPage(msg: string): string {
  const safe = msg.replace(/[<>]/g, "");
  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><title>Sign-in link invalid — FactoryLM</title>
<link rel="stylesheet" href="/_tokens.css">
<style>
  body { font-family: var(--fl-font-sans); padding: 48px 24px; max-width: 560px; margin: 0 auto; }
  .card { background: var(--fl-card-0); border: 1px solid var(--fl-rule-200); border-radius: 12px; padding: 32px; box-shadow: var(--fl-shadow-sm); text-align: center; }
  h1 { color: var(--fl-navy-900); margin: 0 0 16px; }
  p  { color: var(--fl-muted-600); line-height: 1.55; margin: 0 0 24px; }
  a  { color: var(--fl-navy-900); }
</style></head><body>
<div class="card">
  <h1>Sign-in link unavailable</h1>
  <p>${safe}</p>
  <p><a href="/cmms">Request a new sign-in link →</a></p>
</div></body></html>`;
}

// ---------------------------------------------------------------------------
// Stripe — Checkout, Webhook, Billing Portal
// ---------------------------------------------------------------------------

// Direct checkout — no email required, Stripe collects it. Used by pricing page buttons.
app.get("/api/checkout/session", async (c) => {
  const product = c.req.query("product");
  if (product === "drive-commander-pro") {
    // Graceful until the price is provisioned: fall back to the pricing page
    // instead of an error redirect (the funnel ships ahead of the SKU).
    if (!process.env.STRIPE_DRIVE_COMMANDER_PRICE_ID) {
      return c.redirect("/pricing?product=drive-commander-pro", 303);
    }
    try {
      const url = await createDriveCommanderCheckoutSession();
      return c.redirect(url, 303);
    } catch (err) {
      console.error("[checkout/session] drive-commander error:", err);
      return c.redirect("/pricing?product=drive-commander-pro&checkout=error", 303);
    }
  }
  // A direct link cannot bypass the marketing checkout gate.
  if (!isCheckoutEnabled()) return c.json({ error: "Online MIRA checkout is unavailable." }, 410);
  // Every return to pricing goes to the canonical plan page, or is refused when that page is not served.
  const backToPricing = (search = "") => {
    const to = pricingReturnLocation(c.req.url, c.req.raw.headers, search);
    return to ? c.redirect(to, 303) : c.json({ error: "Online MIRA checkout is unavailable." }, 410);
  };
  // No plan named: the legacy single-price checkout is closed; send the visitor to choose a plan.
  if (product === undefined) return backToPricing();
  if (!isMiraCheckoutPlan(product)) {
    return c.json({ error: "Unknown MIRA checkout plan." }, 400);
  }
  const plan = product;
  if (!miraCheckoutPriceId(plan)) return backToPricing("?checkout=error");
  try {
    const url = await createDirectCheckoutSession(plan);
    return c.redirect(url, 303);
  } catch (err) {
    console.error("[checkout/session] Error:", err);
    return backToPricing("?checkout=error");
  }
});

// Post-Stripe checkout return handler: avoids bouncing first-time buyers who
// paid before creating a Hub account to a dead /login screen.
// Proxied under `location /api/checkout` on the Hub origin so returning Hub
// users carry their NextAuth session cookie straight to /v3/?checkout=success
// while first-time buyers land cleanly on /signup/?checkout=success.
app.get("/api/checkout/complete", (c) => {
  const rawPlan = c.req.query("plan") ?? "";
  const plan = isMiraCheckoutPlan(rawPlan) ? rawPlan : undefined;
  const cookies = parseCookies(c.req.header("cookie"));
  const target = resolveCheckoutCompleteLocation({
    hasHubSession: hubSessionPresent(cookies),
    plan,
  });
  c.header("Cache-Control", "no-store");
  return c.redirect(target, 303);
});

// Checkout redirect (unauthenticated — called from payment email link)
app.get("/api/checkout", async (c) => {
  const tid = c.req.query("tid");
  const email = c.req.query("email");

  if (!tid || !email) {
    return c.json({ error: "Missing tid or email" }, 400);
  }

  try {
    const tenant = await findTenantById(tid);
    if (!tenant) return c.json({ error: "Tenant not found" }, 404);
    if (String(tenant.email) !== email) {
      return c.json({ error: "Email mismatch" }, 400);
    }

    // Already active — redirect to dashboard
    if (tenant.tier === "active") {
      return c.redirect("/cmms?payment=success", 303);
    }

    const checkoutUrl = await createCheckoutSession(tid, email);
    captureServerEvent({
      event: "checkout_started",
      distinctId: tid,
      properties: { source: "email_link" },
    });
    return c.redirect(checkoutUrl, 303);
  } catch (err) {
    console.error("[checkout] Error:", err);
    return c.json({ error: "Failed to create checkout session" }, 500);
  }
});

// Permanently retired (#4369): legacy $97/mo STRIPE_PRICE_ID checkout route.
// Always returns HTTP 410 Gone even when PLG_CHECKOUT_ENABLED=1.
// Use GET /api/checkout/session?product=solo-tech|plant-team instead.
app.post("/api/checkout/start", (c) => {
  return c.json(
    {
      error:
        "Legacy checkout endpoint has been permanently retired. Choose a plan at /pricing or use GET /api/checkout/session?product=solo-tech|plant-team.",
      retired: true,
      replacement: "/pricing",
    },
    410
  );
});

// Stripe webhook (unauthenticated — Stripe sends events here)
app.post("/api/stripe/webhook", async (c) => {
  const signature = c.req.header("stripe-signature");
  if (!signature) return c.json({ error: "Missing signature" }, 400);

  let rawBody: string;
  try {
    rawBody = await c.req.text();
  } catch {
    return c.json({ error: "Failed to read body" }, 400);
  }

  let event;
  try {
    event = await constructWebhookEvent(rawBody, signature);
  } catch (err) {
    console.error("[stripe-webhook] Signature verification failed:", err);
    return c.json({ error: "Invalid signature" }, 400);
  }

  console.log("[stripe-webhook] Event:", event.type, event.id);

  // Stripe delivers at-least-once. A redelivered event must not re-run
  // activation (which re-sends the welcome email with a fresh login token).
  const claim = await claimStripeEvent(event.id, event.type);
  if (claim === "duplicate") {
    console.log("[stripe-webhook] Duplicate event ignored:", event.id);
    return c.json({ received: true, duplicate: true });
  }
  if (claim === "in_progress") {
    // Another delivery of this event is mid-flight; non-2xx makes Stripe retry later.
    return c.json({ received: false, status: "in_progress" }, 409);
  }

  try {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;

      // Drive Commander Pro (individual $29/mo) — record the purchase and STOP.
      // This is NOT a CMMS team tenant: no tier activation, no Atlas, no Hub
      // provisioning. Entitlement delivery is tracked separately.
      if (session.metadata?.product === "drive-commander-pro") {
        const dcEmail = session.customer_details?.email || "";
        const dcCustomer = typeof session.customer === "string"
          ? session.customer
          : session.customer?.id || "";
        const dcSubscription = typeof session.subscription === "string"
          ? session.subscription
          : session.subscription?.id || "";
        console.log(
          "[stripe-webhook] Drive Commander Pro purchase:",
          dcEmail, dcCustomer, dcSubscription
        );
        const dcTenant = dcEmail
          ? await ensureDCProTenant({ email: dcEmail, customerId: dcCustomer, subscriptionId: dcSubscription })
          : null;
        if (dcTenant) {
          captureServerEvent({
            event: "drive_commander_purchase",
            distinctId: dcTenant.id,
            properties: { subscription_id: dcSubscription },
          });
        }
        break;
      }

      // Product-aware routing for non-Hub SKUs ($499/mo Fault & Parts API key-only,
      // $2,500 30-Day Plant Pilot) — stops before Hub activation/provisioning.
      const specialProduct = await handleSpecialProductCheckout(session, {
        fetchLineItemPriceIds: listCheckoutSessionPriceIds,
        sendRawEmail,
        recordAuditEvent,
      });
      if (specialProduct.handled) {
        console.log("[stripe-webhook] Special product handled:", specialProduct);
        break;
      }

      const customerId = typeof session.customer === "string"
        ? session.customer
        : session.customer?.id || "";
      const subscriptionId = typeof session.subscription === "string"
        ? session.subscription
        : session.subscription?.id || "";

      let tenantId = session.metadata?.tenant_id;

      // No tenant_id — direct checkout from pricing page. Find or create by email.
      if (!tenantId) {
        const email = session.customer_details?.email;
        if (!email) {
          console.error("[stripe-webhook] No tenant_id and no email in session");
          break;
        }
        let t = await findTenantByEmail(email);
        if (!t) {
          const newId = crypto.randomUUID();
          await createTenant({
            id: newId,
            email,
            company: email.split("@")[1] || "unknown",
            firstName: "",
            tier: "pending",
            atlasPassword: "",
            atlasCompanyId: 0,
            atlasUserId: 0,
          });
          t = await findTenantById(newId);
        }
        if (!t) {
          console.error("[stripe-webhook] Could not find/create tenant for", email);
          break;
        }
        tenantId = t.id;
        console.log("[stripe-webhook] Matched tenant via email:", tenantId, email);
      }

      await updateTenantStripe(tenantId, customerId, subscriptionId);
      await updateTenantTier(tenantId, "active");
      console.log("[stripe-webhook] Tenant activated:", tenantId);

      captureServerEvent({
        event: "checkout_completed",
        distinctId: tenantId,
        properties: { subscription_id: subscriptionId },
      });

      void recordAuditEvent({
        tenantId,
        actorType: "system",
        actorId: "stripe.webhook",
        action: "tenant.activated",
        resource: subscriptionId,
        metadata: { customer_id: customerId, subscription_id: subscriptionId },
      });

      const tenant = await findTenantById(tenantId);
      if (!tenant) {
        console.error("[stripe-webhook] Tenant not found after activation:", tenantId);
        break;
      }

      // Bridge to mira-hub: flip hub_users.status → 'approved' so the Hub
      // middleware stops redirecting paying customers to /pending-approval
      // or /upgrade. Idempotent UPDATE — silently 0 rows if the user
      // hasn't registered on the Hub yet.
      try {
        const result = await activateHubUserByEmail(tenant.email);
        console.log(
          "[stripe-webhook] Hub user activation: matched=%d email=%s",
          result.matched,
          tenant.email,
        );
        if (result.matched > 0) {
          // A prior delivery of this event may have queued a pending
          // record — this pass landed, so close it out.
          await markHubProvisioningDoneByEmail(tenant.email, "activate");
        } else {
          // Paid before registering on the Hub. Queue a durable retry;
          // idempotent on the Stripe event id, so redeliveries no-op.
          await recordPendingHubProvisioning({
            stripeEventId: event.id,
            email: tenant.email,
            tenantId,
            kind: "activate",
            lastError: "hub_user_not_found",
          });
          console.warn(
            "[stripe-webhook] Hub user missing for %s — queued for reconcile",
            tenant.email,
          );
        }
      } catch (err) {
        console.error("[stripe-webhook] Hub user activation failed:", err);
        try {
          await recordPendingHubProvisioning({
            stripeEventId: event.id,
            email: tenant.email,
            tenantId,
            kind: "activate",
            lastError: err instanceof Error ? err.message : String(err),
          });
        } catch (queueErr) {
          console.error("[stripe-webhook] Failed to queue Hub retry:", queueErr);
        }
      }

      const result = await finalizeActivation(tenant, {
        signupUser,
        updateTenantAtlas,
        seedDemoData,
        updateTenantSeedStatus,
        signToken,
        sendActivatedEmail,
        updateTenantEmailStatus,
        recordProvisioningAttempt,
        deriveAtlasPassword,
      });
      console.log("[stripe-webhook] Activation result for %s:", tenantId, result);

      if (result.atlas === "ok" || result.email === "sent") {
        captureServerEvent({
          event: "activation_completed",
          distinctId: tenantId,
          properties: {
            atlas: result.atlas,
            demo: result.demo,
            email: result.email,
          },
        });
      }
      break;
    }

    // Failed / recovered payments: record billing_status + audit row.
    // On terminal subscription states (canceled / unpaid / incomplete_expired),
    // also automatically and idempotently revoke active partner API keys
    // scoped strictly to that subscription's tenant.
    case "customer.subscription.updated":
    case "invoice.payment_failed":
    case "invoice.paid":
    case "invoice.payment_succeeded": {
      const signal = billingSignalFromEvent(event);
      if (signal) {
        const outcome = await applyBillingSignal(signal, defaultBillingDeps());
        console.log("[stripe-webhook] Billing status %s:", event.type, outcome);
      }
      if (event.type === "customer.subscription.updated") {
        const revocationTrigger = shouldRevokePartnerKeysForEvent(event);
        if (revocationTrigger) {
          const revocationOutcome = await revokePartnerKeysForSubscription(
            revocationTrigger,
            defaultPartnerKeyRevocationDeps(),
          );
          console.log(
            "[stripe-webhook] Partner API key revocation (%s):",
            revocationTrigger.reason,
            revocationOutcome,
          );
        }
      }
      break;
    }

    case "customer.subscription.deleted": {
      const sub = event.data.object;
      const tenantId = sub.metadata?.tenant_id;
      let churnedTenantEmail: string | null = null;
      if (tenantId) {
        await updateTenantTier(tenantId, "churned");
        const t = await findTenantById(tenantId);
        churnedTenantEmail = t?.email ?? null;
        console.log("[stripe-webhook] Tenant churned:", tenantId);
        void recordAuditEvent({
          tenantId,
          actorType: "system",
          actorId: "stripe.webhook",
          action: "tenant.churned",
          resource: sub.id,
        });
      } else {
        // Fallback: look up by customer ID
        const customerId = typeof sub.customer === "string"
          ? sub.customer
          : sub.customer?.id || "";
        if (customerId) {
          const tenant = await findTenantByStripeCustomerId(customerId);
          if (tenant) {
            await updateTenantTier(tenant.id, "churned");
            churnedTenantEmail = tenant.email;
            console.log("[stripe-webhook] Tenant churned (by customer):", tenant.id);
            void recordAuditEvent({
              tenantId: tenant.id,
              actorType: "system",
              actorId: "stripe.webhook",
              action: "tenant.churned",
              resource: sub.id,
              metadata: { matched_via: "customer_id" },
            });
          }
        }
      }
      // Mirror churn into mira-hub so middleware redirects them to /upgrade.
      if (churnedTenantEmail) {
        try {
          const result = await expireHubUserByEmail(churnedTenantEmail);
          console.log(
            "[stripe-webhook] Hub user expired: matched=%d email=%s",
            result.matched,
            churnedTenantEmail,
          );
          if (result.matched > 0) {
            await markHubProvisioningDoneByEmail(churnedTenantEmail, "expire");
          } else {
            await recordPendingHubProvisioning({
              stripeEventId: event.id,
              email: churnedTenantEmail,
              tenantId: tenantId ?? null,
              kind: "expire",
              lastError: "hub_user_not_found",
            });
          }
        } catch (err) {
          console.error("[stripe-webhook] Hub user expiry failed:", err);
          try {
            await recordPendingHubProvisioning({
              stripeEventId: event.id,
              email: churnedTenantEmail,
              tenantId: tenantId ?? null,
              kind: "expire",
              lastError: err instanceof Error ? err.message : String(err),
            });
          } catch (queueErr) {
            console.error("[stripe-webhook] Failed to queue Hub retry:", queueErr);
          }
        }
      }

      // Automatically and idempotently revoke all active partner API keys
      // scoped strictly to the cancelled subscription/tenant.
      const revocationTrigger = shouldRevokePartnerKeysForEvent(event);
      if (revocationTrigger) {
        const revocationOutcome = await revokePartnerKeysForSubscription(
          revocationTrigger,
          defaultPartnerKeyRevocationDeps(),
        );
        console.log(
          "[stripe-webhook] Partner API key revocation (%s):",
          revocationTrigger.reason,
          revocationOutcome,
        );
      }
      break;
    }
  }

  } catch (err) {
    // Give the claim back so Stripe's retry of this event is processed.
    await releaseStripeEvent(event.id).catch((releaseErr) =>
      console.error("[stripe-webhook] Failed to release event claim:", releaseErr),
    );
    throw err;
  }

  // Work is done; a ledger hiccup here must not make Stripe resend the event.
  await markStripeEventDone(event.id).catch((markErr) =>
    console.error("[stripe-webhook] Failed to mark event done:", markErr),
  );

  // Always return 200 quickly
  return c.json({ received: true });
});

// Billing portal (authenticated, any tier — churned users need this to resubscribe)
app.get("/api/billing-portal", requireAuth, async (c) => {
  const user = c.get("user") as MiraTokenPayload;
  const tenant = await findTenantById(user.sub);

  if (!tenant?.stripe_customer_id) {
    return c.json({ error: "No billing account found" }, 404);
  }

  try {
    const url = await createPortalSession(String(tenant.stripe_customer_id));
    return c.json({ url });
  } catch (err) {
    console.error("[billing-portal] Error:", err);
    return c.json({ error: "Failed to create portal session" }, 500);
  }
});

// CMMS SSO — derive password, sign in to Atlas, redirect with token in fragment
const CMMS_PUBLIC_URL = process.env.CMMS_PUBLIC_URL || "https://cmms.factorylm.com";

app.get("/api/cmms/login", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;
  const tenant = await findTenantById(user.sub);
  if (!tenant) return c.json({ error: "Tenant not found" }, 404);

  if (tenant.atlas_provisioning_status === "failed" || tenant.atlas_company_id === 0) {
    return c.json({ error: "CMMS account not yet provisioned" }, 503);
  }

  try {
    const password = deriveAtlasPassword(tenant.id);
    const atlas = await signinUser(String(tenant.email), password);
    const target = new URL(CMMS_PUBLIC_URL);
    target.hash = `accessToken=${encodeURIComponent(atlas.accessToken)}&companyId=${atlas.companyId}&userId=${atlas.userId}`;
    return c.redirect(target.toString(), 302);
  } catch (err) {
    console.error("[cmms-login] Atlas signin failed:", err);
    return c.json({ error: "CMMS login failed" }, 502);
  }
});

// ---------------------------------------------------------------------------
// Authenticated routes
// ---------------------------------------------------------------------------

// User profile (active subscribers only)
app.get("/api/me", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;
  const tenant = await findTenantById(user.sub);
  if (!tenant) return c.json({ error: "Tenant not found" }, 404);
  const quota = await getQuota(user.sub, "active");
  const provisioning = {
    atlas: tenant.atlas_provisioning_status,
    demo: tenant.demo_seed_status,
    email: tenant.activation_email_status,
    attempts: tenant.provisioning_attempts,
    last_error: tenant.provisioning_last_error,
    ready: tenant.atlas_provisioning_status === "ok"
        && tenant.activation_email_status !== "pending",
  };
  const inboxDomain = process.env.INBOX_DOMAIN || "inbox.factorylm.com";
  const inboxAddress = tenant.inbox_slug
    ? `kb+${tenant.inbox_slug}@${inboxDomain}`
    : null;
  return c.json({
    tenantId: user.sub,
    email: user.email,
    tier: "active",
    quota,
    provisioning,
    inbox: { slug: tenant.inbox_slug, address: inboxAddress },
  });
});

const RETRY_COOLDOWN_MS = 60_000;
const lastActivationRetry = new Map<string, number>();

app.post("/api/activation/retry", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;
  const now = Date.now();
  const prev = lastActivationRetry.get(user.sub) ?? 0;
  if (now - prev < RETRY_COOLDOWN_MS) {
    return c.json({ error: "Cooldown — try again in a minute" }, 429);
  }
  lastActivationRetry.set(user.sub, now);

  const tenant = await findTenantById(user.sub);
  if (!tenant) return c.json({ error: "Tenant not found" }, 404);

  const result = await finalizeActivation(tenant, {
    signupUser,
    updateTenantAtlas,
    seedDemoData,
    updateTenantSeedStatus,
    signToken,
    sendActivatedEmail,
    updateTenantEmailStatus,
    recordProvisioningAttempt,
    deriveAtlasPassword,
  });
  console.log("[activation-retry] %s:", user.sub, result);
  return c.json({ result });
});

const ADMIN_TOKEN = () => process.env.PLG_ADMIN_TOKEN || "";

app.get("/api/admin/activation-health", async (c) => {
  const token = c.req.header("x-admin-token");
  if (!token || token !== ADMIN_TOKEN()) {
    return c.json({ error: "forbidden" }, 403);
  }
  const { neon } = await import("@neondatabase/serverless");
  const url = process.env.NEON_DATABASE_URL;
  if (!url) return c.json({ error: "DB not configured" }, 500);
  const sql = neon(url);
  const stuck = await sql`
    SELECT id, email, atlas_provisioning_status, activation_email_status,
           demo_seed_status, provisioning_attempts, provisioning_last_error,
           provisioning_last_attempt_at, created_at
      FROM plg_tenants
     WHERE tier = 'active'
       AND (atlas_provisioning_status <> 'ok'
            OR activation_email_status <> 'sent'
            OR demo_seed_status = 'failed')
       AND created_at < NOW() - INTERVAL '10 minutes'
     ORDER BY created_at DESC
     LIMIT 100`;
  return c.json({ count: stuck.length, tenants: stuck });
});

// Retry queued Stripe → Hub provisioning records (see
// lib/hub-provisioning-queue.ts). Internal — hit from cron, e.g.
//   curl -X POST -H "x-admin-token: $PLG_ADMIN_TOKEN" \
//     https://factorylm.com/api/admin/hub-provisioning/reconcile
// Idempotent: completed rows leave the queue; replays are no-ops.
app.post("/api/admin/hub-provisioning/reconcile", async (c) => {
  const token = c.req.header("x-admin-token");
  if (!token || token !== ADMIN_TOKEN()) {
    return c.json({ error: "forbidden" }, 403);
  }
  try {
    const result = await reconcilePendingHubProvisioning();
    console.log("[hub-provisioning] Admin reconcile:", result);
    return c.json(result);
  } catch (err) {
    console.error("[hub-provisioning] Admin reconcile failed:", err);
    return c.json({ error: "reconcile failed" }, 500);
  }
});

// Query quota (active subscribers only)
app.get("/api/quota", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;
  const quota = await getQuota(user.sub, "active");
  return c.json(quota);
});

// Tenant work orders (active subscribers only)
app.get("/demo/tenant-work-orders", requireActive, async (c) => {
  try {
    const wos = await listWorkOrders(undefined, 50);
    return c.json(wos);
  } catch (err) {
    console.error("[tenant-wos] Error:", err);
    return c.json({ error: "Failed to fetch work orders" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Manual Ingest Proxy — forwards PDF uploads to mira-ingest/ingest/document-kb
//
// This is the production RAG ingest path: PDFs land in Open WebUI KB
// collections (Docling extraction + embedding), which mira-pipeline reads
// from at chat time. The earlier mira-mcp/ingest/pdf endpoint wrote to a
// local openviking store that was never queried by the RAG reader (#337).
// ---------------------------------------------------------------------------

const INGEST_MAX_BYTES = 50 * 1024 * 1024;
const MIRA_INGEST_URL = () =>
  process.env.MIRA_INGEST_URL || "http://mira-ingest:8001";

app.post("/api/ingest/manual", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "Invalid multipart body" }, 400);
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return c.json({ error: "Missing 'file' field" }, 400);
  }
  if (file.type && file.type !== "application/pdf") {
    return c.json({ error: "Only PDF uploads are accepted" }, 415);
  }
  if (file.size > INGEST_MAX_BYTES) {
    return c.json({ error: "File exceeds 50 MB limit" }, 413);
  }
  if (file.size === 0) {
    return c.json({ error: "Empty file" }, 400);
  }

  const forwarded = new FormData();
  forwarded.append("file", file, file.name || "upload.pdf");
  forwarded.append("tenant_id", user.sub);
  const equipmentType = form.get("equipment_type");
  if (typeof equipmentType === "string" && equipmentType.trim()) {
    forwarded.append("equipment_type", equipmentType.trim());
  }

  const started = Date.now();
  const meta = requestMetadata(c);
  try {
    const resp = await fetch(`${MIRA_INGEST_URL()}/ingest/document-kb`, {
      method: "POST",
      body: forwarded,
    });
    const latencyMs = Date.now() - started;
    const bodyText = await resp.text();
    console.log(
      "[ingest-manual] tenant=%s size=%d status=%d latency_ms=%d",
      user.sub,
      file.size,
      resp.status,
      latencyMs,
    );

    void recordAuditEvent({
      tenantId: user.sub,
      action: "manual.uploaded",
      resource: file.name || "upload.pdf",
      metadata: {
        size_bytes: file.size,
        ingest_status: resp.status,
        latency_ms: latencyMs,
        equipment_type: typeof equipmentType === "string" ? equipmentType : null,
      },
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    const contentType = resp.headers.get("content-type") || "application/json";
    return new Response(bodyText, {
      status: resp.status,
      headers: { "Content-Type": contentType },
    });
  } catch (err) {
    console.error("[ingest-manual] Proxy failed:", err);
    void recordAuditEvent({
      tenantId: user.sub,
      action: "manual.uploaded",
      resource: file.name || "upload.pdf",
      metadata: { size_bytes: file.size, error: "upstream-unreachable" },
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    return c.json({ error: "Ingest upstream unreachable" }, 502);
  }
});

// ---------------------------------------------------------------------------
// Nameplate Provision — bot adapters call this to seed tenant-scoped knowledge
// from extracted nameplate data. Accepts either a JWT (user) or the shared
// MCP_REST_API_KEY bearer token (service-to-service, mira-bots → mira-web).
// ---------------------------------------------------------------------------

app.post("/api/provision/nameplate", async (c) => {
  const authHeader = c.req.header("Authorization");

  let resolvedTenantId: string | null = null;

  // Service-to-service path: Bearer <MCP_REST_API_KEY>
  const mcpKey = process.env.MCP_REST_API_KEY || "";
  if (mcpKey && authHeader === `Bearer ${mcpKey}`) {
    // Tenant comes from the request body — validated below
    resolvedTenantId = "__service__"; // sentinel; actual value extracted after body parse
  } else {
    // JWT path
    if (!authHeader) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const raw = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : authHeader;
    const { verifyToken } = await import("./lib/auth.js");
    const payload = await verifyToken(raw);
    if (!payload) {
      return c.json({ error: "Invalid or expired token" }, 401);
    }
    resolvedTenantId = payload.sub;
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const tenantId = typeof body.tenant_id === "string" ? body.tenant_id.trim() : "";
  if (!tenantId) {
    return c.json({ error: "tenant_id is required" }, 400);
  }

  // For JWT callers, enforce that the token's tenant matches the body's tenant_id
  if (resolvedTenantId !== "__service__" && resolvedTenantId !== tenantId) {
    return c.json({ error: "Forbidden: tenant_id mismatch" }, 403);
  }

  const nameplate = body.nameplate;
  if (
    typeof nameplate !== "object" ||
    nameplate === null ||
    typeof (nameplate as Record<string, unknown>).manufacturer !== "string" ||
    !(nameplate as Record<string, unknown>).manufacturer ||
    typeof (nameplate as Record<string, unknown>).modelNumber !== "string" ||
    !(nameplate as Record<string, unknown>).modelNumber
  ) {
    return c.json(
      { error: "nameplate.manufacturer and nameplate.modelNumber are required" },
      400,
    );
  }

  try {
    const result = await seedAssetFromNameplate(
      tenantId,
      nameplate as Parameters<typeof seedAssetFromNameplate>[1],
    );
    console.log(
      "[provision-nameplate] tenant=%s manufacturer=%s model=%s linkedChunks=%d inserted=%d",
      tenantId,
      (nameplate as Record<string, unknown>).manufacturer,
      (nameplate as Record<string, unknown>).modelNumber,
      result.linkedChunks,
      result.inserted,
    );
    return c.json({ ok: true, ...result });
  } catch (err) {
    console.error("[provision-nameplate] seedAssetFromNameplate failed:", err);
    return c.json({ error: "Nameplate provision failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// CSV Work Order Import
// ---------------------------------------------------------------------------

const CSV_MAX_BYTES = 5 * 1024 * 1024;

app.post("/api/cmms/import-csv", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "Invalid multipart body" }, 400);
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return c.json({ error: "Missing 'file' field" }, 400);
  }
  if (file.size > CSV_MAX_BYTES) {
    return c.json({ error: "CSV exceeds 5 MB limit" }, 413);
  }
  if (file.size === 0) {
    return c.json({ error: "Empty file" }, 400);
  }

  const csvText = await file.text();
  console.log(
    "[csv-import] tenant=%s file=%s size=%d",
    user.sub,
    file.name,
    file.size,
  );

  try {
    const result = await importCSV(csvText);
    console.log(
      "[csv-import] tenant=%s imported=%d failed=%d",
      user.sub,
      result.imported,
      result.failed,
    );
    return c.json(result);
  } catch (err) {
    console.error("[csv-import] Failed:", err);
    return c.json({ error: "Import failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Mira AI Chat (SSE)
// ---------------------------------------------------------------------------

app.post("/api/mira/chat", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;
  const body = await c.req.json();
  const query = body.query?.trim();

  if (!query) {
    return c.json({ error: "query is required" }, 400);
  }

  try {
    // Log query and decrement quota
    await logQuery(user.sub, query);

    captureServerEvent({
      event: "chat_sent",
      distinctId: user.sub,
      properties: {
        query_length: query.length,
        has_asset_id: Boolean(body.assetId),
      },
    });

    // Call mira-pipeline
    const response = await queryMira({
      query,
      assetId: body.assetId || "",
    });

    // Check for WO recommendation
    const woRec = parseWORecommendation(response.answer);
    let woCreated = null;

    if (woRec) {
      try {
        const wo = await createWorkOrder({
          title: woRec.title,
          description: `AI-generated from query: ${query}`,
          priority: woRec.priority as "HIGH" | "MEDIUM" | "LOW" | "NONE",
        });
        woCreated = wo;
      } catch (err) {
        console.error("[mira-chat] Auto WO creation failed:", err);
      }
    }

    // Return SSE stream
    const stream = buildSSEStream(response);
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-WO-Created": woCreated ? JSON.stringify(woCreated) : "",
      },
    });
  } catch (err) {
    console.error("[mira-chat] Error:", err);
    return c.json({ error: "Chat request failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// MIRA Connect — factory-to-cloud activation
// ---------------------------------------------------------------------------

app.post("/api/connect/generate-code", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;
  try {
    const code = await createActivationCode(user.sub);
    return c.json({ code, expires_in: 3600 });
  } catch (err) {
    console.error("[connect] Code generation failed:", err);
    return c.json({ error: "Failed to generate activation code" }, 500);
  }
});

app.post("/api/connect/activate", async (c) => {
  const body = await c.req.json();
  const { code, agent_id, gateway_hostname } = body;

  if (!code) return c.json({ error: "code is required" }, 400);

  try {
    const result = await validateAndActivate(
      code,
      agent_id || "unknown",
      gateway_hostname || "unknown",
    );
    if (!result) {
      return c.json({ error: "Invalid, expired, or already used code" }, 404);
    }
    return c.json({
      status: "activated",
      tenant_id: result.tenant_id,
      relay_url: result.relay_url,
    });
  } catch (err) {
    console.error("[connect] Activation failed:", err);
    return c.json({ error: "Activation failed" }, 500);
  }
});

app.get("/api/connect/status", requireActive, async (c) => {
  const user = c.get("user") as MiraTokenPayload;
  try {
    const status = await getConnectionStatus(user.sub);
    return c.json(status);
  } catch (err) {
    console.error("[connect] Status check failed:", err);
    return c.json({ error: "Status check failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Apex-domain redirects — funnel URLs that only exist on app.factorylm.com
// closes #1132, #1133
// ---------------------------------------------------------------------------

// PLG_HUB_URL keeps a staging web on the staging hub (#3930); prod default unchanged.
app.get("/login", (c) => c.redirect(hubUrl("/login"), 301));
app.get("/signup", (c) => c.redirect(hubUrl("/signup"), 301));

// ---------------------------------------------------------------------------
// 404 — custom page with home link (CRA-109)
// ---------------------------------------------------------------------------

app.notFound((c) => {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Page not found — FactoryLM</title>
  <link rel="stylesheet" href="/_tokens.css">
  <link rel="stylesheet" href="/_dark-theme.css">
  <style>
    body { min-height: 100vh; display: flex; align-items: center; justify-content: center;
           background: var(--fl-bg-50); margin: 0; font-family: system-ui, sans-serif; }
    .wrap { text-align: center; padding: 2rem; }
    .code { font-size: 5rem; font-weight: 700; color: var(--fl-navy-900); margin: 0; }
    .msg  { color: var(--fl-muted-600); font-size: 1.125rem; margin: 0.5rem 0 2rem; }
    .home { display: inline-block; padding: 0.75rem 1.5rem; border-radius: 0.5rem;
            background: var(--fl-navy-900); color: #fff; text-decoration: none;
            font-weight: 600; font-size: 0.9375rem; }
    .home:hover { opacity: 0.85; }
  </style>
</head>
<body>
  <div class="wrap">
    <p class="code">404</p>
    <p class="msg">This page doesn't exist.</p>
    <a class="home" href="/">Back to home</a>
  </div>
</body>
</html>`;
  return c.html(html, 404);
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

const PORT = parseInt(process.env.PORT || "3000", 10);

// Run schema migration on startup
Promise.all([ensureSchema(), ensureConnectSchema(), ensurePilotRequestSchema()])
  .then(() => console.log("[startup] NeonDB schema verified"))
  .catch((err) => console.warn("[startup] Schema migration skipped:", err));

// Start drip email scheduler
startDripScheduler();

console.log(`[mira-web] Starting on port ${PORT}`);

export default {
  port: PORT,
  fetch: app.fetch,
};
