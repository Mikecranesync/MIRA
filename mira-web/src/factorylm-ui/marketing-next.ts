/** Bounded public adapter. Existing auth, API, policy and blog routes are preserved. */
import { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { hubOrigin, hubUrl, PRODUCTION_HUB_ORIGIN } from "../capabilities/hub-origin.js";
import { isCheckoutEnabled, miraCheckoutPriceId } from "../capabilities/checkout-gate.js";
import { FAULT_GUIDES, FAULT_GUIDES_UPDATED } from "./fault-guides-data.js";
import { renderOptionBPricingHtml } from "./pricing-plg.js";
import { DRIVE_PAGES, SITE_ORIGIN, driveActions, escapeHtml, renderEquipmentGuideHtml, renderKnowledgeHubHtml } from "./content-system.js";
import {
  CONTENT_LAST_UPDATED,
  EQUIPMENT_ALIAS_REDIRECTS,
  EQUIPMENT_CATALOG_CARDS,
  PACK_EQUIPMENT_GUIDES,
  PUBLISHED_EQUIPMENT_GUIDES,
  EQUIPMENT_GUIDE_BY_PATH,
  KNOWLEDGE_HUB_FAQS,
  KNOWLEDGE_PILLARS,
} from "./equipment-guides-data.js";
import {
  PACK_PARAMETER_GUIDES,
  PARAMETER_CATALOG_UPDATED,
  PARAMETER_GUIDE_BY_PATH,
  renderParameterGuideHtml,
  renderParameterIndexHtml,
} from "./parameter-catalog.js";
import {
  SWAP_CATALOG,
  SWAP_PAIR_BY_PATH,
  SWAP_REVERSE_REDIRECTS,
  renderSwapHubHtml,
  renderSwapPairHtml,
} from "./swap-catalog.js";

interface MarketingManifest {
  routes: Record<string, string>;
  redirects: Record<string, string>;
  files: Record<string, string>;
}

const directory = new URL("./marketing-next/", import.meta.url);
let loaded: Promise<{ manifest: MarketingManifest; identity: string }> | undefined;
function manifest() {
  return loaded ??= readFile(new URL("manifest.json", directory), "utf8").then((source) => ({
    manifest: JSON.parse(source) as MarketingManifest,
    identity: createHash("sha256").update(source).digest("hex").slice(0, 16),
  }));
}

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
  js: "application/javascript; charset=utf-8", svg: "image/svg+xml",
  webp: "image/webp", jpg: "image/jpeg", xml: "application/xml; charset=utf-8", txt: "text/plain; charset=utf-8",
};

/** Whether this adapter owns the path under the current rollout flags. */
function inScope(pathname: string): boolean {
  const freePolicy = ["/free-technicians", "/free-technicians/", "/free-technicians.html"].includes(pathname);
  const policyAsset = pathname.startsWith("/factorylm-next-assets/");
  if (freePolicy || policyAsset) return true;
  return process.env.MIRA_FREE_TECHNICIANS === "true" && process.env.FACTORYLM_MARKETING_NEXT === "true";
}

function withProofVideoSlots(html: string): string {
  const hero = html.indexOf('<section class="hero next-hero">');
  const end = hero < 0 ? -1 : html.indexOf("</section>", hero);
  if (end < 0) return html;
  const boundary = end + "</section>".length;
  const signup = `${PRODUCTION_HUB_ORIGIN}/signup/`;
  const slots = `
<section class="section tight proof-strip" aria-label="Field demonstrations" data-proof-videos>
  <div class="wrap">
    <div class="proof-head">
      <div>
        <p class="eyebrow">Inside MIRA</p>
        <h2 class="proof-strip-title">From fault lookup to shift handoff.</h2>
      </div>
      <a class="btn btn-ghost btn-sm" href="${signup}">Try MIRA free →</a>
    </div>
    <div class="proof-grid">
      <figure class="card proof-card" data-proof-video="bare-hand-belt">
        <div class="proof-bar"><span class="proof-badge"><span class="proof-dot" aria-hidden="true"></span>Product example · Fault lookup</span><span class="proof-tag">MIRA</span></div>
        <div class="proof-frame">
          <img class="proof-shot proof-shot--center" src="/factorylm-next-assets/assets/proof-fault-diagnosis.webp" alt="MIRA Diagnostic prompt showing a Line 3 PowerFlex 753 fault code F-012 question with voice and attachment tools" width="1280" height="733" loading="lazy">
        </div>
        <div class="proof-body">
          <figcaption>Bare-Hand Belt Test</figcaption>
          <p class="proof-desc">Ask by fault code or voice right beside the machine. MIRA opens a focused diagnostic thread for the exact drive on the line.</p>
          <a class="proof-link" href="${signup}">Try MIRA free →</a>
        </div>
      </figure>
      <figure class="card proof-card" data-proof-video="airplane-mode">
        <div class="proof-bar"><span class="proof-badge"><span class="proof-dot" aria-hidden="true"></span>Product example · Grounding guard</span><span class="proof-tag">MIRA</span></div>
        <div class="proof-frame">
          <img class="proof-shot" src="/factorylm-next-assets/assets/proof-offline-safety.webp" alt="MIRA Diagnostic explicitly disclosing when equipment documentation is not loaded instead of guessing" width="1280" height="733" loading="lazy">
        </div>
        <div class="proof-body">
          <figcaption>Airplane Mode Test</figcaption>
          <p class="proof-desc">When a manual isn’t loaded or connectivity drops, MIRA tells you clearly what is and isn’t grounded instead of guessing.</p>
          <a class="proof-link" href="${signup}">Try MIRA free →</a>
        </div>
      </figure>
      <figure class="card proof-card" data-proof-video="shift-passdown">
        <div class="proof-bar"><span class="proof-badge"><span class="proof-dot" aria-hidden="true"></span>Product example · Shift handoff</span><span class="proof-tag">MIRA</span></div>
        <div class="proof-frame">
          <img class="proof-shot" src="/factorylm-next-assets/assets/proof-shift-passdown.webp" alt="MIRA Diagnostic multi-turn fault triage and high-priority on-call shift handoff conversation" width="1280" height="733" loading="lazy">
        </div>
        <div class="proof-body">
          <figcaption>2 AM Shift Passdown</figcaption>
          <p class="proof-desc">Capture fault context, parameter checks, and priority handoff notes in one thread so the incoming shift starts with answers.</p>
          <a class="proof-link" href="${signup}">Try MIRA free →</a>
        </div>
      </figure>
    </div>
  </div>
</section>`;
  return html.slice(0, boundary) + slots + html.slice(boundary);
}

/** The marketing site never answers on the Hub's own host (Codex F38): nginx
 * proxies a few app-host paths such as /pricing to this service, and a relative
 * redirect there would land in the Hub. Classified by Host ONLY: every ingress
 * that reaches this service sets `proxy_set_header Host $host` from the server
 * block it matched, while X-Forwarded-Host can arrive from the client (#5775). */
function onHubHost(url: URL, headers?: Headers): boolean {
  const host = (headers?.get("host") || url.host).toLowerCase();
  return host === new URL(hubOrigin()).host.toLowerCase();
}

/** The marketing origin paired with this environment's Hub, or null when the
 * pairing is unknown (then a Hub-host checkout return is refused with 410
 * instead of redirecting to the frozen legacy /pricing page on that host). */
function marketingOrigin(): string | null {
  const explicit = (process.env.MIRA_MARKETING_ORIGIN ?? "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const hub = hubOrigin();
  if (hub === PRODUCTION_HUB_ORIGIN) return "https://factorylm.com";
  if (hub === "https://app-staging.factorylm.com") return "https://staging.factorylm.com";
  return null;
}

/** Where a checkout route sends a visitor back to the pricing page. nginx also
 * proxies /api/checkout on the Hub's host, where a relative /pricing is the
 * frozen legacy contact page, so there the target is absolute on the marketing
 * origin of the SAME environment (#6370 review F1). Null when the canonical
 * pricing page is not being served or the Hub host has no paired marketing
 * origin, so the caller answers "unavailable" (410). */
export function pricingReturnLocation(requestUrl: string, headers?: Headers, search = ""): string | null {
  // Only the canonical adapter serves the plan page. With checkout or either
  // rollout flag off, /pricing is the frozen legacy page: there is no return.
  if (!isCheckoutEnabled() || !inScope("/pricing")) return null;
  const path = "/pricing" + search;
  if (!onHubHost(new URL(requestUrl), headers)) return path;
  // On the Hub's host only an absolute return to a DIFFERENT host reaches the plan page.
  const origin = marketingOrigin();
  if (!origin) return null;
  let target: URL;
  try {
    target = new URL(origin);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(target.protocol)) return null;
  if (target.host.toLowerCase() === new URL(hubOrigin()).host.toLowerCase()) return null;
  return target.origin + path;
}

/** The adapter's own alias redirect (same-origin, 302, no-store), or null. The
 * server calls this BEFORE generic trailing-slash normalization, which would
 * otherwise send a cacheable 301 to a trusted (production) host (Codex F33). */
export async function marketingAliasRedirect(method: string, requestUrl: string, headers?: Headers): Promise<Response | null> {
  if (!["GET", "HEAD"].includes(method)) return null;
  const url = new URL(requestUrl);
  if (onHubHost(url, headers)) return null;
  // Codex F33: a slash variant of an adapter-owned alias or route is normalized
  // HERE, and scoped by its normalized path, so it never reaches the generic 301.
  const bare = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  const slashVariant = bare !== url.pathname && bare !== "";
  if (!inScope(url.pathname) && !(slashVariant && inScope(bare))) return null;
  if (isCheckoutEnabled()) {
    if (url.pathname === "/pricing") return null;
    if (bare === "/pricing" && slashVariant) {
      return new Response(null, { status: 302, headers: { Location: "/pricing" + url.search, "Cache-Control": "no-store" } });
    }
    if (bare === "/buy") {
      return new Response(null, { status: 302, headers: { Location: "/pricing" + url.search, "Cache-Control": "no-store" } });
    }
  }
  const canonicalSwap = SWAP_REVERSE_REDIRECTS[bare]
    ?? (slashVariant && (bare === "/swap" || SWAP_PAIR_BY_PATH.has(bare)) ? bare : undefined);
  if (canonicalSwap) {
    return new Response(null, { status: 301, headers: { Location: canonicalSwap + url.search } });
  }
  const { manifest: map } = await manifest();
  const dynamicTarget =
    EQUIPMENT_ALIAS_REDIRECTS[url.pathname]
    ?? (slashVariant ? EQUIPMENT_ALIAS_REDIRECTS[bare] : undefined);
  const dynamicCanonical =
    bare === "/equipment"
    || bare === "/parameters"
    || EQUIPMENT_GUIDE_BY_PATH.has(bare)
    || PARAMETER_GUIDE_BY_PATH.has(bare);
  const target = dynamicTarget
    ?? map.redirects[url.pathname]
    ?? (slashVariant
      ? map.redirects[bare] ?? (dynamicCanonical || Object.hasOwn(map.routes, bare) ? bare : undefined)
      : undefined);
  return target ? new Response(null, { status: 302, headers: { Location: target + url.search, "Cache-Control": "no-store" } }) : null;
}

/** IndexNow ownership key (public by design: https://www.indexnow.org/documentation). */
export const INDEXNOW_KEY = "5f78aeeffc5661a1811fb08975c2c8e4";
const INDEXNOW_KEY_PATH = "/" + INDEXNOW_KEY + ".txt";
/** Legacy/non-indexable pages dropped from the legacy /sitemap.xml while the new site is on. */
const RETIRED_FROM_SITEMAP = new Set([
  "/pricing",
  "/cmms",
  "/assess",
  "/buy",
  "/404",
  "/login",
  "/signup",
  "/admin",
  "/dashboard",
  "/billing",
  "/activated",
]);

/** The legacy sitemap, minus retired pages, plus every page this adapter serves.
 * The legacy generator (blog + fault-code pages) stays the source of the rest. */
export function rewriteLegacySitemap(
  xml: string,
  routes: string[],
  origin: string,
  lastmods: Record<string, string>,
  opts: { readonly includePricing?: boolean } = {},
): string {
  // Case- and trailing-slash-insensitive, so /CMMS or /cmms/ cannot slip past the retired set.
  const pathOf = (loc: string) => {
    let path: string;
    try { path = new URL(loc).pathname; } catch { path = loc; }
    return (path.length > 1 ? path.replace(/\/+$/, "") : path).toLowerCase();
  };
  const retired = new Set(RETIRED_FROM_SITEMAP);
  if (opts.includePricing) retired.delete("/pricing");
  const seen = new Set<string>();
  const kept = xml.replace(/\s*<url>[\s\S]*?<\/url>/g, (block) => {
    const loc = block.match(/<loc>([^<]*)<\/loc>/)?.[1] ?? "";
    const path = pathOf(loc);
    if (retired.has(path) || seen.has(path)) return "";
    seen.add(path);
    return block;
  });
  const added = routes.filter((route) => !seen.has(route))
    .map((route) => `\n  <url>\n    <loc>${origin}${route}</loc>${lastmods[route] ? `\n    <lastmod>${lastmods[route]}</lastmod>` : ""}\n  </url>`).join("");
  return kept.replace("</urlset>", added + "\n</urlset>");
}

/** Conversion CTAs by link target. The existing /posthog-init.js click listener
 * sends `cta_click with an approved CTA and page context` for any [data-cta] element, so tagging the
 * links is all the new site needs to show up in funnels. Each pattern tolerates
 * a trailing slash, query or fragment so a content edit cannot silently untag. */
const HUB = PRODUCTION_HUB_ORIGIN.replace(/[.]/g, "\\.");
const CTA_RULES: ReadonlyArray<[pattern: RegExp, cta: string]> = [
  [new RegExp(`^${HUB}/signup/?(?:[?#].*)?$`), "start_free"],
  [new RegExp(`^${HUB}/login/?(?:[?#].*)?$`), "sign_in"],
  [new RegExp(`^${HUB}/quickstart/?(?:[?#].*)?$`), "try_live_sandbox"],
  [/^\/demo\/?(?:[?#].*)?$/, "request_demo"],
  [/^https:\/\/calendly\.com\//i, "book_demo_calendly"],
  [/^\/api\/checkout\/session\/?(?:[?#].*)?$/, "start_team_checkout"],
  [/^\/api\/billing-portal\/?(?:[?#].*)?$/, "manage_billing"],
  [/^mailto:[^?]*\?(?:.*&)?subject=[^&]*demo/i, "demo_email"],
  [/^\/start\/?(?:[?#].*)?$/, "start_guide"],
  // Every other email link still counts, as a general contact click.
  [/^mailto:/i, "email_contact"],
];
const POSTHOG_TAG = '<script src="/posthog-init.js" defer></script>';

function verificationMetaTags(): string {
  const tags: string[] = [];
  const gsc = process.env.GOOGLE_SITE_VERIFICATION?.trim();
  const bing = process.env.BING_SITE_VERIFICATION?.trim();
  if (gsc && /^[A-Za-z0-9._-]{8,128}$/.test(gsc)) {
    tags.push(`<meta name="google-site-verification" content="${escapeHtml(gsc)}">`);
  }
  if (bing && /^[A-Za-z0-9._-]{8,128}$/.test(bing)) {
    tags.push(`<meta name="msvalidate.01" content="${escapeHtml(bing)}">`);
  }
  return tags.length ? tags.map((t) => `  ${t}`).join("\n") + "\n" : "";
}

/** Loads the shared analytics script, optional webmaster verification meta tags,
 * and tags every conversion link. Runs on the checked HTML before any staging
 * origin rewrite, so Hub links use the production origin. */
export function instrumentMarketingHtml(html: string, path = ""): string {
  // Header, footer and secondary actions on a guide must carry the same
  // catalog attribution as its contextual actions. Never copy the search string.
  const model = DRIVE_PAGES.get(path);
  if (model) {
    const query = "utm_content=" + encodeURIComponent(path) + "&amp;utm_campaign=" + model;
    html = html.replaceAll('data-cta="param_mira_handoff"', 'data-cta="start_free"')
      .replaceAll('href="https://app.factorylm.com/signup/"', `href="https://app.factorylm.com/signup/?${query}"`)
      .replaceAll('href="/demo"', `href="/demo?${query}"`);
  }
  const out = html.replace(/<a\b([^>]*?)\bhref="([^"]*)"([^>]*)>/g, (tag, before: string, href: string, after: string) => {
    if (/\bdata-cta=/.test(tag)) return tag;
    const cta = CTA_RULES.find(([pattern]) => pattern.test(href))?.[1];
    return cta ? `<a${before}data-cta="${cta}" href="${href}"${after}>` : tag;
  });
  const headExtras = `${verificationMetaTags()}${out.includes(POSTHOG_TAG) ? "" : `  ${POSTHOG_TAG}\n`}`;
  return headExtras ? out.replace("</head>", `${headExtras}</head>`) : out;
}

export function createFactorylmMarketingRouter() {
  const router = new Hono();
  router.use("*", async (c, next) => {
    if (!["GET", "HEAD"].includes(c.req.method)) return next();
    const url = new URL(c.req.url);
    const alias = await marketingAliasRedirect(c.req.method, c.req.url, c.req.raw.headers);
    if (alias) return alias;
    if (onHubHost(url, c.req.raw.headers) || !inScope(url.pathname)) return next();
    const { manifest: map, identity } = await manifest();
    if (url.pathname === "/sitemap.xml") {
      await next();
      const legacy = c.res;
      if (legacy.status !== 200 || !(legacy.headers.get("content-type") ?? "").includes("xml")) return;
      const includePricing = isCheckoutEnabled();
      const dynamicRoutes = [
        "/equipment",
        "/parameters",
        "/swap",
        ...PUBLISHED_EQUIPMENT_GUIDES.map((g) => g.path),
        ...PACK_PARAMETER_GUIDES.map((g) => g.path),
        ...SWAP_CATALOG.indexedPairs.map((p) => p.path),
        ...(includePricing ? ["/pricing"] : []),
      ];
      const routes = [...new Set([...Object.keys(map.routes).filter((route) => route !== "/404"), ...dynamicRoutes])];
      // lastmod is the edit date recorded in the checked sitemap-site.xml or guide metadata, never the request date.
      const own = (await readFile(new URL("site/sitemap-site.xml", directory), "utf8"))
        .matchAll(/<loc>https:\/\/factorylm\.com([^<]*)<\/loc><lastmod>([^<]*)<\/lastmod>/g);
      const lastmods: Record<string, string> = {
        ...Object.fromEntries([...own].map((m) => [m[1], m[2]])),
        "/equipment": FAULT_GUIDES_UPDATED,
        "/parameters": PARAMETER_CATALOG_UPDATED,
        "/swap": SWAP_CATALOG.updated,
        ...(includePricing ? { "/pricing": CONTENT_LAST_UPDATED } : {}),
        ...Object.fromEntries(PUBLISHED_EQUIPMENT_GUIDES.map((g) => [g.path, g.updated])),
        ...Object.fromEntries(PACK_PARAMETER_GUIDES.map((g) => [g.path, g.updated])),
        ...Object.fromEntries(SWAP_CATALOG.indexedPairs.map((p) => [p.path, p.updated])),
      };
      const xml = rewriteLegacySitemap(await legacy.text(), routes, SITE_ORIGIN, lastmods, { includePricing });
      c.res = new Response(c.req.method === "HEAD" ? null : xml, {
        status: 200,
        headers: {
          "Content-Type": "application/xml; charset=utf-8",
          "Content-Length": String(Buffer.byteLength(xml)),
          "X-FactoryLM-Site": "next-" + identity,
        },
      });
      return;
    }
    const renderDynamicHtml = (rawHtml: string): Response => {
      const staging = hubOrigin() !== PRODUCTION_HUB_ORIGIN;
      const body = instrumentMarketingHtml(rawHtml, url.pathname)
        .replaceAll(PRODUCTION_HUB_ORIGIN + "/signup/", hubUrl("/signup/"))
        .replaceAll(PRODUCTION_HUB_ORIGIN + "/login/", hubUrl("/login/"))
        .replaceAll(PRODUCTION_HUB_ORIGIN + "/quickstart", hubUrl("/quickstart"));
      const headers: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(body)),
        "Cache-Control": "no-cache",
        "X-FactoryLM-Site": "next-" + identity,
      };
      if (staging) headers["X-Robots-Tag"] = "noindex, nofollow";
      return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
    };
    if (url.pathname === "/pricing" && isCheckoutEnabled()) {
      return renderDynamicHtml(renderOptionBPricingHtml({
        checkoutStatus: url.searchParams.get("checkout"),
        purchasable: { soloTech: Boolean(miraCheckoutPriceId("solo-tech")), plantTeam: Boolean(miraCheckoutPriceId("plant-team")) },
      }));
    }
    if (url.pathname === "/equipment") {
      return renderDynamicHtml(
        renderKnowledgeHubHtml({
          updated: FAULT_GUIDES_UPDATED,
          equipmentCards: EQUIPMENT_CATALOG_CARDS,
          pillars: KNOWLEDGE_PILLARS,
          faqs: KNOWLEDGE_HUB_FAQS,
        }),
      );
    }
    if (url.pathname === "/parameters") {
      return renderDynamicHtml(renderParameterIndexHtml(PACK_PARAMETER_GUIDES));
    }
    const parameterGuide = PARAMETER_GUIDE_BY_PATH.get(url.pathname);
    if (parameterGuide) {
      return renderDynamicHtml(renderParameterGuideHtml(parameterGuide));
    }
    if (url.pathname === "/swap") {
      return renderDynamicHtml(renderSwapHubHtml());
    }
    const swapPair = SWAP_PAIR_BY_PATH.get(url.pathname);
    if (swapPair) {
      return renderDynamicHtml(renderSwapPairHtml(swapPair));
    }
    const equipmentGuide = EQUIPMENT_GUIDE_BY_PATH.get(url.pathname);
    if (equipmentGuide) {
      return renderDynamicHtml(renderEquipmentGuideHtml(equipmentGuide, { includePricing: isCheckoutEnabled() }));
    }
    let file = map.routes[url.pathname];
    if (url.pathname.startsWith("/factorylm-next-assets/")) {
      const candidate = url.pathname.slice(1);
      file = Object.hasOwn(map.files, candidate) ? candidate : "404.html";
    } else if (["/robots.txt", "/sitemap-site.xml", "/llms.txt", "/llms-full.txt", INDEXNOW_KEY_PATH].includes(url.pathname)) {
      file = url.pathname.slice(1);
    }
    if (!file) return next();
    // Only filenames in the checked generated manifest can reach the filesystem.
    if (!Object.hasOwn(map.files, file) || file.includes("..") || file.startsWith("/")) return c.notFound();
    const bytes = await readFile(new URL("site/" + file, directory));
    const html = file.endsWith(".html");
    const staging = hubOrigin() !== PRODUCTION_HUB_ORIGIN;
    let body: string | typeof bytes = bytes;
    if (file === "llms.txt" || file === "llms-full.txt") {
      const topics = FAULT_GUIDES.map((guide) => `- [${guide.h1}](${SITE_ORIGIN}${guide.path}): ${guide.lede}`);
      const packLinks = PACK_EQUIPMENT_GUIDES.map((guide) => `- [${guide.h1}](${SITE_ORIGIN}${guide.path}): ${guide.lede}`);
      const paramLinks = PACK_PARAMETER_GUIDES.map(
        (g) => `- [${g.manufacturer} ${g.exactModel} Parameters](${SITE_ORIGIN}${g.path}): ${g.parameters.length} cited parameters (${g.pubNumber}, ${g.pages})`,
      );
      const swapLinks = SWAP_CATALOG.indexedPairs.map(
        (p) => `- [${p.sourceModel} to ${p.targetModel} Swap Guide](${SITE_ORIGIN}${p.path}): ${p.sharedCount} verified fault & parameter equivalents`,
      );
      body = `${bytes.toString("utf8").trimEnd()}\n\n## Fault troubleshooting by code\n\n${topics.join("\n")}\n\n## OEM equipment fault & reference guides (${PACK_EQUIPMENT_GUIDES.length} models)\n\n${packLinks.join("\n")}\n\n## OEM Parameter Lookup (${PACK_PARAMETER_GUIDES.length} models)\n\n- [Universal Parameter Lookup Directory](${SITE_ORIGIN}/parameters)\n${paramLinks.join("\n")}\n\n## Rosetta Stone Cross-Vendor Drive Swaps (${SWAP_CATALOG.indexedPairs.length} canonical pairs)\n\n- [Rosetta Stone Universal Drive Swap Tool](${SITE_ORIGIN}/swap)\n${swapLinks.join("\n")}\n`;
    } else if (file === "sitemap-site.xml") {
      const dynamicGuideRoutes = [...FAULT_GUIDES, ...PACK_EQUIPMENT_GUIDES];
      body = rewriteLegacySitemap(
        bytes.toString("utf8"),
        ["/parameters", "/swap", ...dynamicGuideRoutes.map((g) => g.path), ...PACK_PARAMETER_GUIDES.map((g) => g.path), ...SWAP_CATALOG.indexedPairs.map((p) => p.path)],
        SITE_ORIGIN,
        {
          "/parameters": PARAMETER_CATALOG_UPDATED,
          "/swap": SWAP_CATALOG.updated,
          ...Object.fromEntries(dynamicGuideRoutes.map((g) => [g.path, g.updated])),
          ...Object.fromEntries(PACK_PARAMETER_GUIDES.map((g) => [g.path, g.updated])),
          ...Object.fromEntries(SWAP_CATALOG.indexedPairs.map((p) => [p.path, p.updated])),
        },
      );
    } else if (html) {
      let source = bytes.toString("utf8").replace("<!-- drive-actions -->", driveActions(url.pathname));
      if (file === "demo.html") {
        source = process.env.FACTORYLM_TEAM_DEMO === "1"
          ? source.replace(/<!-- email-options -->[\s\S]*?<!-- \/email-options -->/, "")
          : source.replace(/<!-- request-form -->[\s\S]*?<!-- \/request-form -->/, "");
      }
      body = instrumentMarketingHtml(url.pathname === "/" ? withProofVideoSlots(source) : source, url.pathname)
        .replaceAll(PRODUCTION_HUB_ORIGIN + "/signup/", hubUrl("/signup/"))
        .replaceAll(PRODUCTION_HUB_ORIGIN + "/login/", hubUrl("/login/"))
        .replaceAll(PRODUCTION_HUB_ORIGIN + "/quickstart", hubUrl("/quickstart"));
    }
    const headers = {
      "Content-Type": MIME[file.split(".").at(-1)!] ?? "application/octet-stream",
      "Content-Length": String(Buffer.byteLength(body)),
      "Cache-Control": file.startsWith("factorylm-next-assets/") ? "public, max-age=300, must-revalidate" : "no-cache",
      "X-FactoryLM-Site": "next-" + identity,
    };
    if (staging) Object.assign(headers, { "X-Robots-Tag": "noindex, nofollow" });
    return new Response(c.req.method === "HEAD" ? null : body, { status: file === "404.html" ? 404 : 200, headers });
  });
  return router;
}
