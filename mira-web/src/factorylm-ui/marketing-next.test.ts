import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import { createFactorylmMarketingRouter, INDEXNOW_KEY } from "./marketing-next";

const priorFlag = process.env.FACTORYLM_MARKETING_NEXT;
const priorHub = process.env.PLG_HUB_URL;
const priorFree = process.env.MIRA_FREE_TECHNICIANS;
const priorCheckout = process.env.PLG_CHECKOUT_ENABLED;
const priorSolo = process.env.STRIPE_PRICE_SOLO_MONTHLY;
const priorPlant = process.env.STRIPE_PRICE_PLANT_MONTHLY;
const priorLegacy = process.env.STRIPE_PRICE_ID;
beforeEach(() => {
  process.env.MIRA_FREE_TECHNICIANS = "true";
  delete process.env.PLG_CHECKOUT_ENABLED;
  delete process.env.STRIPE_PRICE_SOLO_MONTHLY;
  delete process.env.STRIPE_PRICE_PLANT_MONTHLY;
});
afterEach(() => {
  if (priorLegacy === undefined) delete process.env.STRIPE_PRICE_ID;
  else process.env.STRIPE_PRICE_ID = priorLegacy;
  if (priorSolo === undefined) delete process.env.STRIPE_PRICE_SOLO_MONTHLY;
  else process.env.STRIPE_PRICE_SOLO_MONTHLY = priorSolo;
  if (priorPlant === undefined) delete process.env.STRIPE_PRICE_PLANT_MONTHLY;
  else process.env.STRIPE_PRICE_PLANT_MONTHLY = priorPlant;
  if (priorFlag === undefined) delete process.env.FACTORYLM_MARKETING_NEXT;
  else process.env.FACTORYLM_MARKETING_NEXT = priorFlag;
  if (priorHub === undefined) delete process.env.PLG_HUB_URL;
  else process.env.PLG_HUB_URL = priorHub;
  if (priorFree === undefined) delete process.env.MIRA_FREE_TECHNICIANS;
  else process.env.MIRA_FREE_TECHNICIANS = priorFree;
  if (priorCheckout === undefined) delete process.env.PLG_CHECKOUT_ENABLED;
  else process.env.PLG_CHECKOUT_ENABLED = priorCheckout;
});

function app() {
  return new Hono().route("/", createFactorylmMarketingRouter()).all("*", (c) =>
    c.json({ upstream: true, path: c.req.path, method: c.req.method }));
}

describe("next FactoryLM public adapter", () => {
  test("does not publish the free offer while the free-access rollout is disabled", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_FREE_TECHNICIANS = "false";
    expect(await (await app().request("/")).json()).toMatchObject({ upstream: true });
  });
  test("default off preserves the current website", async () => {
    delete process.env.FACTORYLM_MARKETING_NEXT;
    const response = await app().request("/");
    expect(await response.json()).toMatchObject({ upstream: true });
    expect(response.headers.get("x-factorylm-site")).toBeNull();
  });

  test("serves the checked marketing page with real account handoff and no preview signup", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    delete process.env.PLG_HUB_URL;
    const response = await app().request("/");
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("x-factorylm-site")).toMatch(/^next-[a-f0-9]{16}$/);
    expect(html).toContain('href="https://app.factorylm.com/signup/"');
    expect(html).toContain("Free for technicians");
    expect(html).not.toContain("data-preview-form");
    expect(html).not.toContain("data-preview-bar");
    expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
  });

  test("staging signup/login go only to the configured staging app and cannot be indexed", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.PLG_HUB_URL = "https://app-staging.factorylm.com";
    const response = await app().request("/start");
    const html = await response.text();
    expect(html).toContain("https://app-staging.factorylm.com/signup/");
    expect(html).toContain("https://app-staging.factorylm.com/login/");
    expect(html).not.toContain("https://app.factorylm.com/signup/");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
  });

  test("HEAD returns the same page length and no body", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const server = app();
    const get = await server.request("/mira");
    const head = await server.request("/mira", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(get.headers.get("content-length"));
    expect(await head.text()).toBe("");
  });

  test("legacy redirects preserve campaign query strings", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const response = await app().request("/pricing?utm_source=maintenance");
    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("location")).toBe("/demo?utm_source=maintenance");
  });

  test.each(["/api/health", "/api/stripe/webhook", "/privacy", "/terms", "/security", "/trust", "/status", "/cmms", "/signup", "/sitemap.xml", "/blog", "/blog/", "/blog/fault-codes"])("leaves %s with its existing handler", async (path) => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const response = await app().request(path);
    expect(await response.json()).toMatchObject({ upstream: true, path });
  });

  test("free policy is canonical and available before marketing activation, without changing legacy terms", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "false";
    process.env.MIRA_FREE_TECHNICIANS = "false";
    const response = await app().request("/free-technicians");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('href="/terms"');
    expect(html).not.toContain('href="https://factorylm.com/terms"');
    expect((await app().request("/factorylm-next-assets/next.css")).status).toBe(200);
    expect(await (await app().request("/terms")).json()).toMatchObject({ upstream: true });
  });
  test("new database-backed blog articles remain discoverable through the existing index", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const server = new Hono().route("/", createFactorylmMarketingRouter()).get("/blog", c => c.html('<a href="/blog/fresh-published-article">Fresh database article</a>'));
    expect(await (await server.request("/blog")).text()).toContain("fresh-published-article");
  });
  test("calendar availability is external and works under the existing CSP", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const html = await (await app().request("/demo")).text();
    expect(html).not.toContain("<iframe");
    expect(html).toContain('href="https://calendly.com/mike-cranesync/30min"');
  });

  test("POST remains POST and reaches the existing API handler", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const response = await app().request("/api/stripe/webhook", { method: "POST", body: "test-event" });
    expect(await response.json()).toMatchObject({ upstream: true, method: "POST" });
  });

  test("exposes only allowlisted assets and serves a real 404 for missing ones", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const response = await app().request("/factorylm-next-assets/site.js");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    const missing = await app().request("/factorylm-next-assets/private-notes.json");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("This page isn’t on the floor");
  });

  test("AI-assistant summaries come from the new site while it is on, and the old ones when it is off", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    for (const path of ["/llms.txt", "/llms-full.txt"]) {
      const response = await app().request(path);
      const text = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/plain");
      expect(text).toContain("Free for individual technicians");
      expect(text).toContain("https://app.factorylm.com/signup/");
      expect(text).toContain("https://www.youtube.com/@FactoryLM_AI");
      expect(text).not.toContain("factorylm.com/cmms");
    }
    process.env.FACTORYLM_MARKETING_NEXT = "false";
    expect(await (await app().request("/llms.txt")).json()).toMatchObject({ upstream: true });
  });

  test.each(["/", "/mira", "/about", "/start", "/demo", "/limitations", "/free-technicians", "/powerflex-525-fault-codes"])("%s has search-length tags, a JPEG preview and valid structured data", async (path) => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const html = await (await app().request(path)).text();
    const decode = (s: string) => s.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
    const title = decode(html.match(/<title>(.*?)<\/title>/)![1]);
    const description = decode(html.match(/<meta name="description" content="([^"]*)">/)![1]);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(description.length).toBeGreaterThanOrEqual(120);
    expect(description.length).toBeLessThanOrEqual(160);
    expect(html).toContain('<meta property="og:image" content="https://factorylm.com/factorylm-next-assets/assets/og-image.jpg">');
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)];
    expect(blocks).toHaveLength(1);
    const graph = JSON.parse(blocks[0][1])["@graph"] as { "@type": string }[];
    expect(graph.map((node) => node["@type"])).toEqual(expect.arrayContaining(["Organization", "WebSite"]));
    const image = await app().request("/factorylm-next-assets/assets/og-image.jpg");
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/jpeg");
  });

  test("the PowerFlex 525 fault list serves all 48 manual-cited codes, and the old /faults URL lands on it", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const html = await (await app().request("/powerflex-525-fault-codes")).text();
    const rows = [...html.matchAll(/<tr id="(F\d{3})"><th scope="row">\1<\/th>/g)].map((m) => m[1]);
    expect(html).not.toContain('href="/drive-commander/powerflex-525/faults/');
    expect(rows).toHaveLength(48);
    expect(new Set(rows).size).toBe(48);
    expect(html).toContain("<td>UnderVoltage</td><td>Type 1</td><td>p.161</td>");
    expect(html).toContain("520-UM001O-EN-E");
    const moved = await app().request("/drive-commander/powerflex-525/faults");
    expect(moved.status).toBe(302);
    expect(moved.headers.get("location")).toBe("/powerflex-525-fault-codes");
  });

  test("the legacy sitemap drops retired pages and lists every new page, only while the new site is on", async () => {
    const legacy = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
      + ["/", "/cmms", "/pricing", "/blog", "/blog/fault-codes", "/assess", "/buy", "/limitations", "/drive-commander/siemens-g120/faults/F7011", "/CMMS", "/buy/", "/Pricing/"]
        .map((path) => `\n  <url>\n    <loc>https://factorylm.com${path}</loc>\n  </url>`).join("") + "\n</urlset>\n";
    const server = new Hono().route("/", createFactorylmMarketingRouter())
      .get("/sitemap.xml", () => new Response(legacy, { headers: { "Content-Type": "application/xml; charset=utf-8" } }));
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const response = await server.request("/sitemap.xml");
    const xml = await response.text();
    const locs = [...xml.matchAll(/<loc>https:\/\/factorylm\.com([^<]*)<\/loc>/g)].map((m) => m[1]);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("xml");
    for (const gone of ["/pricing", "/cmms", "/assess", "/buy", "/404", "/CMMS", "/buy/", "/Pricing/"]) expect(locs).not.toContain(gone);
    for (const kept of ["/", "/blog", "/blog/fault-codes", "/limitations", "/drive-commander/siemens-g120/faults/F7011"]) expect(locs).toContain(kept);
    for (const added of ["/mira", "/about", "/start", "/demo", "/free-technicians"]) expect(locs).toContain(added);
    expect(new Set(locs).size).toBe(locs.length);
    expect(xml.trim().endsWith("</urlset>")).toBe(true);
    // Codex cheap-lane finding: added pages carry their recorded edit date, not the request date.
    expect(xml).toContain("<loc>https://factorylm.com/mira</loc>\n    <lastmod>2026-11-22</lastmod>");
    setSystemTime(new Date("2031-06-15T12:00:00Z"));
    try {
      expect(await (await server.request("/sitemap.xml")).text()).not.toContain("2031-06-15");
    } finally { setSystemTime(); }
    process.env.FACTORYLM_MARKETING_NEXT = "false";
    expect(await (await server.request("/sitemap.xml")).text()).toBe(legacy);
  });

  test.each(["/assess", "/buy", "/assess/"])("retired offer page %s goes to the demo page", async (path) => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const response = await app().request(path);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/demo");
  });

  test("serves the IndexNow ownership key at its documented path", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    const response = await app().request(`/${INDEXNOW_KEY}.txt`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(INDEXNOW_KEY);
  });

  test("disabling the flag immediately restores upstream rendering", async () => {
    const server = app();
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    expect((await server.request("/")).headers.has("x-factorylm-site")).toBe(true);
    process.env.FACTORYLM_MARKETING_NEXT = "false";
    expect(await (await server.request("/")).json()).toMatchObject({ upstream: true });
  });

  test("a paid plan with no Stripe price offers Talk to us, never a checkout link that can only fail", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.PLG_CHECKOUT_ENABLED = "1";
    const server = app();

    // Neither price configured: the four tiers stay, both paid buttons become Talk to us.
    const none = await (await server.request("/pricing")).text();
    for (const price of ["$0", "$29", "$499", "$2,500+"]) expect(none).toContain(price);
    expect(none).not.toContain("/api/checkout/session");
    expect(none).toContain('data-cta="talk_to_us_solo_tech">Talk to us</a>');
    expect(none).toContain('data-cta="talk_to_us_plant_team">Talk to us</a>');
    expect(none).toContain('href="mailto:mike@factorylm.com?subject=FactoryLM%20Plant%20Team"');

    // Only one configured: that plan alone is purchasable. The legacy price is never a fallback.
    process.env.STRIPE_PRICE_PLANT_MONTHLY = "price_test_plant";
    process.env.STRIPE_PRICE_ID = "price_test_legacy";
    const one = await (await server.request("/pricing")).text();
    expect(one).toContain('href="/api/checkout/session?product=plant-team" data-cta="checkout_plant_team">Choose Plant Team</a>');
    expect(one).not.toContain("product=solo-tech");
    expect(one).toContain('data-cta="talk_to_us_solo_tech">Talk to us</a>');
  });

  test("pricing page footer and nav links to site pages stay on the current host (#6406)", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.PLG_CHECKOUT_ENABLED = "1";
    const html = await (await app().request("/pricing")).text();
    expect(html).toContain("plg-");
    expect(html).not.toMatch(/href="https:\/\/factorylm\.com\/(security|trust|privacy|terms|status)/);
    for (const path of ["security", "trust", "privacy", "terms", "status"]) {
      expect(html).toContain(`href="/${path}"`);
    }
    // Control: canonical and JSON-LD stay absolute on purpose.
    expect(html).toContain('<link rel="canonical" href="https://factorylm.com/pricing">');
    expect(html).toContain('"url":"https://factorylm.com/pricing"');
  });

  test("all marketing-next static and dynamic pages keep anchor links on the current host (#6406)", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.PLG_CHECKOUT_ENABLED = "1";
    process.env.PLG_HUB_URL = "https://app-staging.factorylm.com";
    const server = app();
    const routes = [
      "/",
      "/mira",
      "/about",
      "/start",
      "/demo",
      "/limitations",
      "/free-technicians",
      "/404",
      "/powerflex-525-fault-codes",
      "/equipment",
      "/powerflex-525-f004",
      "/powerflex-755-fault-codes",
    ];

    for (const route of routes) {
      const response = await server.request(route);
      expect(response.status).toBe(route === "/404" ? 404 : 200);
      const html = await response.text();
      // Anchor links must not hardcode the production marketing host.
      expect(html).not.toMatch(/<a\b[^>]*\bhref="https:\/\/(?:www\.)?factorylm\.com(?:\/|")/);
      for (const path of ["security", "trust", "privacy", "terms", "status"]) {
        expect(html).toContain(`href="/${path}"`);
      }
      expect(html).not.toContain('<a href="/free-technicians">Terms</a>');
      expect(html).toContain('<a href="/terms">Terms</a>');
      expect(html).toContain('<a href="/free-technicians">Free access policy</a>');
      // Control: canonical metadata stays absolute on purpose.
      const canonical = route === "/" ? "https://factorylm.com/" : `https://factorylm.com${route}`;
      expect(html).toContain(`<link rel="canonical" href="${canonical}">`);
    }
  });

  test("PLG_CHECKOUT_ENABLED=1 serves the Option B pricing page and routes /buy to /pricing", async () => {
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.PLG_CHECKOUT_ENABLED = "1";
    process.env.STRIPE_PRICE_SOLO_MONTHLY = "price_test_solo";
    process.env.STRIPE_PRICE_PLANT_MONTHLY = "price_test_plant";
    process.env.PLG_HUB_URL = "https://app-staging.factorylm.com";
    const server = app();

    const response = await server.request("/pricing");
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
    expect(html).toContain("Solo Tech");
    expect(html).toContain("$0");
    expect(html).toContain("Plant Team");
    expect(html).toContain("$29");
    expect(html).toContain("$499");
    expect(html).toContain("$2,500+");
    expect(html).toContain('data-plan="free"');
    expect(html).toContain('href="/api/checkout/session?product=solo-tech"');
    expect(html).toContain('href="/api/checkout/session?product=plant-team"');
    expect(html).toContain('href="/demo?intent=connected-pilot"');
    expect(html).not.toContain("$97");
    expect(html).toContain('href="/api/billing-portal"');
    expect(html).toContain('href="https://app-staging.factorylm.com/signup/"');
    expect(html).not.toContain('href="https://app.factorylm.com/signup/"');

    const head = await server.request("/pricing", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(response.headers.get("content-length"));
    expect(await head.text()).toBe("");

    const cancelled = await (await server.request("/pricing?checkout=cancelled")).text();
    expect(cancelled).toContain('data-checkout-status="cancelled"');
    const errored = await (await server.request("/pricing?checkout=error")).text();
    expect(errored).toContain('data-checkout-status="error"');

    const slashPricing = await server.request("/pricing/?utm_source=tablet");
    expect(slashPricing.status).toBe(302);
    expect(slashPricing.headers.get("location")).toBe("/pricing?utm_source=tablet");
    expect(slashPricing.headers.get("cache-control")).toBe("no-store");

    const buy = await server.request("/buy?from=hub-upgrade");
    expect(buy.status).toBe(302);
    expect(buy.headers.get("location")).toBe("/pricing?from=hub-upgrade");
    expect(buy.headers.get("cache-control")).toBe("no-store");
  });
});

test("marketing landing includes three responsive proof-video slots without playback", async () => {
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  const server = app();
  const html = await (await server.request("/")).text();
  for (const [key, title, img] of [
    ["bare-hand-belt", "Bare-Hand Belt Test", "proof-fault-diagnosis.webp"],
    ["airplane-mode", "Airplane Mode Test", "proof-offline-safety.webp"],
    ["shift-passdown", "2 AM Shift Passdown", "proof-shift-passdown.webp"],
  ]) {
    expect(html).toContain('data-proof-video="' + key + '"');
    expect(html).toContain("<figcaption>" + title + "</figcaption>");
    expect(html).toContain(`/factorylm-next-assets/assets/${img}`);
    const asset = await server.request(`/factorylm-next-assets/assets/${img}`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("image/webp");
  }
  expect(html).not.toContain('href="https://app.factorylm.com/quickstart"');
  expect(html).toContain("Try MIRA free →");
  expect(html).toContain("Request a supervised plant demo");
  expect(html).not.toContain("AI-generated scene");
  expect(html).not.toContain("Generated illustration");
  expect(html).not.toContain("illustrative response");

  process.env.PLG_HUB_URL = "https://app-staging.factorylm.com";
  const stagingHtml = await (await server.request("/")).text();
  expect(stagingHtml).toContain('data-cta="start_free" href="https://app-staging.factorylm.com/signup/"');
  expect(stagingHtml).not.toContain("https://app.factorylm.com/quickstart");
});

test("site.js propagates sanitized UTM params to Hub signup/login and /demo links across session navigation", async () => {
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  const js = await (await app().request("/factorylm-next-assets/site.js")).text();

  const makeLink = (href: string) => {
    const attrs: Record<string, string> = { href };
    return {
      getAttribute: (k: string) => attrs[k] ?? null,
      setAttribute: (k: string, v: string) => { attrs[k] = v; },
      hrefOf: () => attrs.href,
    };
  };

  const store = new Map<string, string>();
  const runPage = (search: string, links: ReturnType<typeof makeLink>[]) => {
    const win: Record<string, unknown> = {
      location: { origin: "https://factorylm.com", search },
      innerWidth: 1280,
      addEventListener: () => {},
    };
    const sandbox: Record<string, unknown> = {
      window: win,
      URL,
      URLSearchParams,
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
      },
      document: {
        querySelector: () => null,
        getElementById: () => null,
        querySelectorAll: (sel: string) => (sel === "a[href]" ? links : []),
        addEventListener: () => {},
      },
    };
    runInNewContext(js, sandbox);
  };

  const demo = makeLink("/demo");
  demo.setAttribute("data-cta", "request_demo");
  runPage("", [demo]);
  expect(demo.hrefOf()).toContain("utm_medium=unmeasured");
  runPage("?synthetic=1", [demo]);
  expect(demo.hrefOf()).toContain("utm_medium=excluded");
  const next = makeLink("https://app.factorylm.com/signup/");
  next.setAttribute("data-cta", "start_free");
  runPage("?utm_source=google", [next]);
  expect(next.hrefOf()).toContain("utm_medium=excluded");
  store.clear();

  // Landing on a guide page with UTMs + one invalid/PII param
  const firstPageLinks = [
    makeLink("https://app.factorylm.com/signup/"),
    makeLink("https://app.factorylm.com/signup/?utm_source=explicit"),
    makeLink("/demo?intent=pilot"),
    makeLink("https://example.com/unrelated"),
    makeLink("mailto:mike@factorylm.com"),
  ];
  runPage(
    "?utm_source=youtube&utm_medium=video&utm_campaign=camp-2026-12-13-001&utm_term=bad%20email@foo.com",
    firstPageLinks,
  );
  expect(firstPageLinks[0].hrefOf()).toBe(
    "https://app.factorylm.com/signup/?utm_source=youtube&utm_medium=video&utm_campaign=camp-2026-12-13-001",
  );
  // Explicit utm_source is preserved while missing utm_medium/utm_campaign are appended
  expect(firstPageLinks[1].hrefOf()).toBe(
    "https://app.factorylm.com/signup/?utm_source=explicit&utm_medium=video&utm_campaign=camp-2026-12-13-001",
  );
  expect(firstPageLinks[2].hrefOf()).toBe(
    "/demo?intent=pilot&utm_source=youtube&utm_medium=video&utm_campaign=camp-2026-12-13-001",
  );
  // Unrelated external link and mailto stay untouched
  expect(firstPageLinks[3].hrefOf()).toBe("https://example.com/unrelated");
  expect(firstPageLinks[4].hrefOf()).toBe("mailto:mike@factorylm.com");

  // Navigating to a second internal page without query string still forwards session UTMs
  const secondPageLinks = [makeLink("https://app-staging.factorylm.com/signup/")];
  runPage("", secondPageLinks);
  expect(secondPageLinks[0].hrefOf()).toBe(
    "https://app-staging.factorylm.com/signup/?utm_source=youtube&utm_medium=video&utm_campaign=camp-2026-12-13-001",
  );
});

test("drive handoffs carry only catalog context, never visitor input", async () => {
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  for (const path of ["/parameters/powerflex-525", "/parameters/siemens-sinamics-g120",
    "/powerflex-525-fault-codes", "/durapulse-gs10-fault-codes", "/siemens-sinamics-g120-fault-codes"]) {
    const html = await (await app().request(path + "?utm_content=secret")).text();
    expect(html.includes("Ask MIRA about this drive")).toBe(true);
    expect(html.includes("Get MIRA for your maintenance team")).toBe(true);
    expect(html.includes("secret")).toBe(false);
    expect(html).toContain("utm_content=" + encodeURIComponent(path));
    expect(html).not.toContain('href="https://app.factorylm.com/signup/"');
    expect(html).not.toContain('href="/demo"');
    expect(html.includes('href="https://factorylm.com' + path + '"')).toBe(true);
  }
});

test("demo form requires an explicit rollout flag and preserves booking", async () => {
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  const old = process.env.FACTORYLM_TEAM_DEMO;
  try {
    for (const value of ["", "false", "1"]) {
      process.env.FACTORYLM_TEAM_DEMO = value;
      const body = await (await app().request("/demo")).text();
      expect(body.includes('id="team-demo"')).toBe(value === "1");
      expect(body.includes("calendly.com/")).toBe(true);
    }
  } finally {
    if (old === undefined) delete process.env.FACTORYLM_TEAM_DEMO;
    else process.env.FACTORYLM_TEAM_DEMO = old;
  }
});
