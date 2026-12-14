import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import {
  renderEquipmentGuideHtml,
  validateEquipmentGuide,
  type EquipmentGuide,
} from "./content-system";
import {
  EQUIPMENT_ALIAS_REDIRECTS,
  EQUIPMENT_CATALOG_CARDS,
  EQUIPMENT_GUIDES,
  KNOWLEDGE_PILLARS,
  loadPackEquipmentGuides,
  PACK_EQUIPMENT_GUIDES,
  PUBLISHED_EQUIPMENT_GUIDES,
} from "./equipment-guides-data";
import { createFactorylmMarketingRouter } from "./marketing-next";
import { BLOG_POSTS } from "../data/blog-posts";
import { FAULT_CODES } from "../data/fault-codes";
import {
  renderBlogIndex,
  renderBlogPost,
  renderFaultCodeIndex,
  renderFaultCodePage,
} from "../lib/blog-renderer";
import {
  renderDriveLandingPage,
  renderFaultPage,
  renderParameterPage,
} from "../lib/drive-commander-renderer";
import { getFault, getPack, getParameter } from "../lib/drive-pack-data";

const priorEnv = {
  FACTORYLM_MARKETING_NEXT: process.env.FACTORYLM_MARKETING_NEXT,
  MIRA_FREE_TECHNICIANS: process.env.MIRA_FREE_TECHNICIANS,
  PLG_HUB_URL: process.env.PLG_HUB_URL,
  PLG_CHECKOUT_ENABLED: process.env.PLG_CHECKOUT_ENABLED,
  STRIPE_PRICE_SOLO_MONTHLY: process.env.STRIPE_PRICE_SOLO_MONTHLY,
  STRIPE_PRICE_PLANT_MONTHLY: process.env.STRIPE_PRICE_PLANT_MONTHLY,
  GOOGLE_SITE_VERIFICATION: process.env.GOOGLE_SITE_VERIFICATION,
  BING_SITE_VERIFICATION: process.env.BING_SITE_VERIFICATION,
};

beforeEach(() => {
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  process.env.MIRA_FREE_TECHNICIANS = "true";
  delete process.env.PLG_HUB_URL;
  delete process.env.PLG_CHECKOUT_ENABLED;
  delete process.env.GOOGLE_SITE_VERIFICATION;
  delete process.env.BING_SITE_VERIFICATION;
});

afterEach(() => {
  for (const [key, val] of Object.entries(priorEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

function createTestApp() {
  const legacySitemap =
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    ["/", "/blog", "/pricing", "/cmms", "/404"]
      .map((p) => `  <url>\n    <loc>https://factorylm.com${p}</loc>\n  </url>`)
      .join("\n") +
    "\n</urlset>\n";

  return new Hono()
    .route("/", createFactorylmMarketingRouter())
    .get("/sitemap.xml", () =>
      new Response(legacySitemap, { headers: { "Content-Type": "application/xml; charset=utf-8" } }),
    )
    .all("*", (c) => c.json({ upstream: true, path: c.req.path, method: c.req.method }));
}

function decodeHtml(s: string): string {
  return s
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function visibleText(html: string): string {
  return decodeHtml(
    html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, ""),
  ).replace(/\s+/g, " ");
}

function extractJsonLdGraph(html: string): Record<string, unknown>[] {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)];
  expect(blocks).toHaveLength(1);
  const parsed = JSON.parse(blocks[0][1]) as { "@context": string; "@graph": Record<string, unknown>[] };
  expect(parsed["@context"]).toBe("https://schema.org");
  expect(Array.isArray(parsed["@graph"])).toBe(true);
  return parsed["@graph"];
}

describe("source-grounded content publishing system", () => {
  test("a missing or invalid generated catalog leaves built-in guides available", () => {
    expect(loadPackEquipmentGuides(() => { throw new Error("catalog unavailable"); })).toEqual([]);
    expect(loadPackEquipmentGuides(() => "{")).toEqual([]);
    expect(loadPackEquipmentGuides(() => "{}")).toEqual([]);
    expect(loadPackEquipmentGuides(() => "[null]")).toEqual([]);
    expect(loadPackEquipmentGuides(() => JSON.stringify([{ ...PACK_EQUIPMENT_GUIDES[0], aliases: null }]))).toEqual([]);
    expect(loadPackEquipmentGuides(() => JSON.stringify([{ ...PACK_EQUIPMENT_GUIDES[0], relatedLinks: null }]))).toEqual([]);
    expect(EQUIPMENT_GUIDES.length).toBeGreaterThan(0);
  });

  test("rejects malformed nested renderer fields before serving a generated guide", () => {
    const guide = PACK_EQUIPMENT_GUIDES[0];
    const fault = guide.faults[0];
    for (const malformed of [
      { ...guide, faults: [{ ...fault, summary: 7 }] },
      { ...guide, faults: [{ ...fault, oemChecks: ["check", false] }] },
      { ...guide, clearing: { ...guide.clearing, steps: [false] } },
      { ...guide, source: { ...guide.source, scopeNote: 7 } },
      { ...guide, relatedLinks: [{ ...guide.relatedLinks[0], title: null }] },
    ]) {
      expect(loadPackEquipmentGuides(() => JSON.stringify([malformed]))).toEqual([]);
    }
  });

  test("validates every published OEM equipment guide with zero schema or citation errors", () => {
    expect(EQUIPMENT_GUIDES.length).toBe(4);
    expect(PACK_EQUIPMENT_GUIDES).toHaveLength(30);
    expect(EQUIPMENT_CATALOG_CARDS.length).toBe(15 + PACK_EQUIPMENT_GUIDES.length);
    expect(KNOWLEDGE_PILLARS.length).toBe(7);

    expect(new Set(EQUIPMENT_CATALOG_CARDS.map(({ path }) => path)).size).toBe(
      EQUIPMENT_CATALOG_CARDS.length,
    );
    expect(PUBLISHED_EQUIPMENT_GUIDES).toHaveLength(14 + PACK_EQUIPMENT_GUIDES.length); // PowerFlex 525 overview is a static route.
    expect(new Set(PUBLISHED_EQUIPMENT_GUIDES.map(({ path }) => path)).size).toBe(PUBLISHED_EQUIPMENT_GUIDES.length);
    for (const guide of PUBLISHED_EQUIPMENT_GUIDES) {
      expect(validateEquipmentGuide(guide)).toEqual([]);
      expect(guide.title.length).toBeLessThanOrEqual(60);
      expect(guide.metaDescription.length).toBeGreaterThanOrEqual(120);
      expect(guide.metaDescription.length).toBeLessThanOrEqual(160);
      if (guide.kind !== "fault") expect(guide.faults.length).toBeGreaterThanOrEqual(20);
      expect(guide.faqs.length).toBeGreaterThanOrEqual(3);
    }
    for (const guide of PACK_EQUIPMENT_GUIDES) {
      expect(guide.source.scopeNote).toContain("not affiliated with or endorsed by");
      expect(guide.source.publishedDate).not.toBe("2026");
      expect(guide.h1).not.toMatch(/^(ABB|Omron|WAGO|Yaskawa)\s+\1\b/i);
      expect(guide.source.pages).not.toContain("2203");
      for (const entry of guide.faults) {
        expect("verbatim_excerpt" in entry).toBe(false);
        expect("excerpt" in entry).toBe(false);
        expect(entry.code).not.toMatch(/^\d+\s+F\d+\s+F\d+$/);
        expect(entry.pageRef).not.toContain("9902");
        expect(entry.pageRef).not.toContain("2203");
      }
    }
  });

  test("exposes pack-generated guides via live routes, /llms.txt, /llms-full.txt, and /sitemap-site.xml", async () => {
    const app = new Hono();
    app.route("/", createFactorylmMarketingRouter());
    const prevFree = process.env.MIRA_FREE_TECHNICIANS;
    const prevNext = process.env.FACTORYLM_MARKETING_NEXT;
    const prevHub = process.env.MIRA_HUB_ORIGIN;
    process.env.MIRA_FREE_TECHNICIANS = "true";
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_HUB_ORIGIN = "https://app.factorylm.com";
    try {
      for (const path of ["/durapulse-gs4-fault-codes", "/abb-acs150-fault-codes", "/magnetek-impulse-g-mini-fault-codes"]) {
        const res = await app.request(`https://factorylm.com${path}`);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain(`<link rel="canonical" href="https://factorylm.com${path}">`);
        expect(html).not.toContain("ABB ABB ");
        const head = await app.request(`https://factorylm.com${path}`, { method: "HEAD" });
        expect(head.status).toBe(200);
        expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
      }
      for (const idxPath of ["/llms.txt", "/llms-full.txt", "/sitemap-site.xml"]) {
        const text = await (await app.request(`https://factorylm.com${idxPath}`)).text();
        expect(text).toContain("https://factorylm.com/durapulse-gs4-fault-codes");
        expect(text).toContain("https://factorylm.com/abb-acs150-fault-codes");
      }
    } finally {
      if (prevFree === undefined) delete process.env.MIRA_FREE_TECHNICIANS;
      else process.env.MIRA_FREE_TECHNICIANS = prevFree;
      if (prevNext === undefined) delete process.env.FACTORYLM_MARKETING_NEXT;
      else process.env.FACTORYLM_MARKETING_NEXT = prevNext;
      if (prevHub === undefined) delete process.env.MIRA_HUB_ORIGIN;
      else process.env.MIRA_HUB_ORIGIN = prevHub;
    }
  });

  test("rejects ungrounded or malformed equipment guides", () => {
    const base = EQUIPMENT_GUIDES[0];
    const invalid: EquipmentGuide = {
      ...base,
      title: "A".repeat(75),
      metaDescription: "Too short",
      source: { ...base.source, publicationNumber: "", pages: "" },
      faults: [base.faults[0], base.faults[0]],
      faqs: [],
    };
    const errors = validateEquipmentGuide(invalid);
    expect(errors.length).toBeGreaterThanOrEqual(5);
    expect(errors.join(" ")).toContain("title");
    expect(errors.join(" ")).toContain("metaDescription");
    expect(errors.join(" ")).toContain("publicationNumber");
    expect(errors.join(" ")).toContain("duplicate fault code");
    expect(errors.join(" ")).toContain("FAQ");
  });

  test("escapes HTML attributes, visible markup, and JSON-LD </script> breakouts safely", () => {
    const base = EQUIPMENT_GUIDES[0];
    const malicious: EquipmentGuide = {
      ...base,
      path: '/bad"path"><script>alert(1)</script>',
      title: 'Title <script>alert("xss")</script> & "quotes"',
      lede: "Injected </script><img src=x onerror=alert(1)>",
      faqs: [
        {
          question: 'Can </script><script>alert(2)</script> break JSON-LD?',
          answer: 'No — <script> tags & "quotes" are escaped.',
        },
        ...base.faqs.slice(1),
      ],
    };
    expect(validateEquipmentGuide(malicious).join(" ")).toContain("canonical path");
    const html = renderEquipmentGuideHtml(malicious);
    expect(html).not.toContain("<script>alert(");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(html).toContain("\\u003c/script>");
    // JSON-LD script block still parses cleanly as a single valid JSON document
    const graph = extractJsonLdGraph(html);
    expect(graph.length).toBeGreaterThanOrEqual(4);
  });
});

const faultRoutes = [
  ["/powerflex-525-f004", ["F004"], "520-UM001O-EN-E", "literature.rockwellautomation.com", 161],
  ["/powerflex-525-f005", ["F005"], "520-UM001O-EN-E", "literature.rockwellautomation.com", 161],
  ["/powerflex-525-f007", ["F007"], "520-UM001O-EN-E", "literature.rockwellautomation.com", 161],
  ["/powerflex-525-f012", ["F012"], "520-UM001O-EN-E", "literature.rockwellautomation.com", 161],
  ["/yaskawa-ga500-oc", ["oC"], "TOEP C7106173TA", "www.yaskawa.com", 118],
  ["/yaskawa-ga500-ov", ["ov"], "TOEP C7106173TA", "www.yaskawa.com", 127],
  ["/yaskawa-ga500-oh", ["oH"], "TOEP C7106173TA", "www.yaskawa.com", 121],
  ["/abb-acs580-2310", ["2310"], "3AXD50000016097", "library.e.abb.com", 552],
  ["/abb-acs580-3210", ["3210"], "3AXD50000016097", "library.e.abb.com", 554],
  ["/durapulse-gs10-oca-ovd", ["ocA", "ovd"], "GS10_UMW", "cdn.automationdirect.com", 339],
] as const;

describe("focused fault troubleshooting guides", () => {
  test.each(faultRoutes)("%s serves a cited, indexable guide with visible FAQ parity", async (path, codes, publication, host, page) => {
    const server = createTestApp();
    const response = await server.request(path);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("x-robots-tag")).toBeNull();
    expect(html).toContain(`<link rel="canonical" href="https://factorylm.com${path}">`);
    expect(html).toContain(`https://${host}/`);
    expect(html).toContain(`#page=${page}`);
    expect(html).toContain(publication);
    for (const code of codes) expect(html).toContain(`<strong>${code}</strong>`);
    if (codes.length === 2) expect(html).toContain("#page=343");
    expect(html).toContain('href="/demo?intent=connected-pilot" data-cta="request_connected_pilot"');
    expect(html).not.toContain('href="/pricing"');
    // FactoryLM's own hand-off steps must never carry an OEM manual page number (#6382).
    const clearHeading = html.match(/<h2 id="clear">([^<]*)<\/h2>/)?.[1] ?? "";
    expect(clearHeading).toBe("Before a reset");
    expect(clearHeading).not.toMatch(/\bpp?\.\s*\d+/i);
    expect(html).toContain("FactoryLM hand-off checklist");
    const graph = extractJsonLdGraph(html);
    expect(graph.find((node) => node["@type"] === "TechArticle")?.citation).toContain(publication);
    const faq = graph.find((node) => node["@type"] === "FAQPage") as {
      mainEntity: { name: string; acceptedAnswer: { text: string } }[];
    };
    expect(faq.mainEntity.length).toBe(3);
    for (const item of faq.mainEntity) {
      expect(visibleText(html)).toContain(item.name);
      expect(visibleText(html)).toContain(item.acceptedAnswer.text);
    }
    const head = await server.request(path, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
    expect(await head.text()).toBe("");
  });

  test("renders stable fault row anchors on drive guides and surfaces fault meaning above #source on focused guides (#6577)", async () => {
    const server = createTestApp();
    const f005Html = await (await server.request("/powerflex-525-f005")).text();
    expect(f005Html).toContain('<tr id="f005">');
    expect(f005Html).toContain("What F005 confirms");
    expect(f005Html).toContain("What remains unknown");
    expect(f005Html).toContain('href="/fault-sheet" data-cta="fault_sheet"');
    expect(f005Html.indexOf('<tr id="f005">')).toBeLessThan(f005Html.indexOf('id="source"'));

    const pf40Html = await (await server.request("/powerflex-40-fault-codes")).text();
    expect(pf40Html).toContain('<tr id="f007">');
    expect(pf40Html).toContain('<tr id="f081">');

    const g120Html = await (await server.request("/siemens-sinamics-g120-fault-codes")).text();
    expect(g120Html).toContain('<tr id="f30001">');
    expect(g120Html).toContain('<tr id="f30003">');
    expect(g120Html).toContain('<tr id="f30011">');
  });

  test("discovers all ten fault guides via the equipment hub, both sitemaps and both llms indexes", async () => {
    const server = createTestApp();
    const hub = await (await server.request("/equipment")).text();
    for (const [path] of faultRoutes) expect(hub).toContain(`href="${path}"`);
    for (const index of ["/sitemap.xml", "/sitemap-site.xml", "/llms.txt", "/llms-full.txt"]) {
      const content = await (await server.request(index)).text();
      for (const [path] of faultRoutes) expect(content).toContain(`https://factorylm.com${path}`);
    }
  });

  test("rejects OEM pageRef on fault-guide hand-off steps while requiring it on drive-family clearing procedures", () => {
    const faultGuide = PUBLISHED_EQUIPMENT_GUIDES.find((g) => g.kind === "fault")!;
    const withPageRef: EquipmentGuide = {
      ...faultGuide,
      clearing: { ...faultGuide.clearing, pageRef: "p. 161" },
    };
    expect(validateEquipmentGuide(withPageRef).join(" ")).toContain("pageRef");

    const driveGuide = EQUIPMENT_GUIDES[0];
    const withoutPageRef: EquipmentGuide = {
      ...driveGuide,
      clearing: { ...driveGuide.clearing, pageRef: "" },
    };
    expect(validateEquipmentGuide(withoutPageRef).join(" ")).toContain("pageRef");
    // Control: drive-family clearing heading still displays its verified OEM page reference.
    const driveHtml = renderEquipmentGuideHtml(driveGuide);
    const driveClearHeading = decodeHtml(driveHtml.match(/<h2 id="clear">([^<]*)<\/h2>/)?.[1] ?? "");
    expect(driveClearHeading).toBe(`${driveGuide.clearing.heading} (${driveGuide.clearing.pageRef})`);
  });
});

describe("SEO & GEO public routes, structured data, and FAQ parity", () => {
  const equipmentRoutes = [
    { path: "/powerflex-525-fault-codes", pub: "520-UM001O-EN-E" },
    { path: "/powerflex-755-fault-codes", pub: "750-PM001Q-EN-P" },
    { path: "/durapulse-gs10-fault-codes", pub: "GS10_UMW" },
    { path: "/siemens-sinamics-g120-fault-codes", pub: "A5E34263257B AF" },
    { path: "/abb-acs580-fault-codes", pub: "3AXD50000016097" },
  ];

  test.each(equipmentRoutes)(
    "$path renders valid metadata, verified OEM citation ($pub), TechArticle + FAQPage JSON-LD, and HEAD parity",
    async ({ path, pub }) => {
      const server = createTestApp();
      const res = await server.request(path);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
      expect(res.headers.get("x-factorylm-site")).toMatch(/^next-[a-f0-9]{16}$/);

      const head = await server.request(path, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(res.headers.get("content-length"));
      expect(await head.text()).toBe("");

      const title = decodeHtml(html.match(/<title>(.*?)<\/title>/)![1]);
      const desc = decodeHtml(html.match(/<meta name="description" content="([^"]*)">/)![1]);
      expect(title.length).toBeLessThanOrEqual(60);
      expect(desc.length).toBeGreaterThanOrEqual(120);
      expect(desc.length).toBeLessThanOrEqual(160);
      expect(html).toContain(`<link rel="canonical" href="https://factorylm.com${path}">`);
      expect(html).toContain('<meta property="og:image" content="https://factorylm.com/factorylm-next-assets/assets/og-image.jpg">');
      expect(html).toContain(pub);
      expect(html).toContain("lockout");

      const graph = extractJsonLdGraph(html);
      const types = graph.map((n) => n["@type"]);
      expect(types).toEqual(expect.arrayContaining(["Organization", "WebSite", "TechArticle", "FAQPage", "BreadcrumbList"]));

      const techArticle = graph.find((n) => n["@type"] === "TechArticle") as { citation?: string | string[] };
      const citationText = Array.isArray(techArticle.citation) ? techArticle.citation.join(" ") : String(techArticle.citation ?? "");
      expect(citationText).toContain(pub);

      const faqNode = graph.find((n) => n["@type"] === "FAQPage") as {
        mainEntity: { name: string; acceptedAnswer: { text: string } }[];
      };
      expect(faqNode.mainEntity.length).toBeGreaterThanOrEqual(3);
      const decodedVisible = visibleText(html);
      for (const qa of faqNode.mainEntity) {
        expect(decodedVisible).toContain(qa.name);
        expect(decodedVisible).toContain(qa.acceptedAnswer.text);
      }
    },
  );

  test("/equipment hub lists all 15 OEM guides, all 7 maintenance pillars, and 1:1 visible FAQPage JSON-LD", async () => {
    const server = createTestApp();
    const res = await server.request("/equipment");
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
    expect(html).toContain('<link rel="canonical" href="https://factorylm.com/equipment">');

    for (const card of EQUIPMENT_CATALOG_CARDS) {
      expect(html).toContain(`href="${card.path}"`);
      expect(html).toContain(card.publicationNumber);
    }
    const decodedVisible = visibleText(html);
    for (const pillar of KNOWLEDGE_PILLARS) {
      expect(decodedVisible).toContain(pillar.title);
    }
    expect(decodedVisible).toContain("Demonstrated today");
    expect(decodedVisible).toContain("Scoped / evolving");

    const graph = extractJsonLdGraph(html);
    expect(graph.map((n) => n["@type"])).toEqual(
      expect.arrayContaining(["Organization", "WebSite", "SoftwareApplication", "CollectionPage", "FAQPage", "BreadcrumbList"]),
    );

    const faqNode = graph.find((n) => n["@type"] === "FAQPage") as {
      mainEntity: { name: string; acceptedAnswer: { text: string } }[];
    };
    for (const qa of faqNode.mainEntity) {
      expect(decodedVisible).toContain(qa.name);
      expect(decodedVisible).toContain(qa.acceptedAnswer.text);
    }
  });

  test.each(["/", "/mira"])("%s has FAQPage JSON-LD matching visible FAQ questions and answers verbatim", async (path) => {
    const server = createTestApp();
    const html = await (await server.request(path)).text();
    const graph = extractJsonLdGraph(html);
    const faqNode = graph.find((n) => n["@type"] === "FAQPage") as {
      mainEntity: { name: string; acceptedAnswer: { text: string } }[];
    };
    expect(faqNode).toBeDefined();
    expect(faqNode.mainEntity.length).toBeGreaterThanOrEqual(3);
    const decodedVisible = visibleText(html);
    for (const qa of faqNode.mainEntity) {
      expect(decodedVisible).toContain(qa.name);
      expect(decodedVisible).toContain(qa.acceptedAnswer.text);
    }
  });

  test("equipment alias and multi-slash canonical routes 302-redirect cleanly while preserving campaign query strings", async () => {
    const server = createTestApp();
    for (const [alias, target] of Object.entries(EQUIPMENT_ALIAS_REDIRECTS)) {
      const res = await server.request(`${alias}?utm_source=google&utm_medium=organic`);
      expect(res.status).toBe(302);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("location")).toBe(`${target}?utm_source=google&utm_medium=organic`);
    }
    for (const [multiSlash, target] of [
      ["/equipment//", "/equipment"],
      ["/powerflex-755-fault-codes//", "/powerflex-755-fault-codes"],
      ["/abb-acs580-fault-codes///", "/abb-acs580-fault-codes"],
    ] as const) {
      const res = await server.request(`${multiSlash}?check=1`);
      expect(res.status).toBe(302);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("location")).toBe(`${target}?check=1`);
    }
  });
});

describe("crawler policy, llms.txt, sitemaps, conversion tags, and staging safety", () => {
  test("robots.txt allows search, AI-search, and frontier LLM crawlers on public content, blocks bulk scrapers, and protects private routes", async () => {
    const server = createTestApp();
    const res = await server.request("/robots.txt");
    const txt = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");

    // Helper to extract the rule block for a given User-agent
    const blockFor = (agent: string) => {
      const m = txt.match(new RegExp(`User-agent: ${agent}\\n([\\s\\S]*?)(?:\\n\\n|\\n#|$)`));
      return m?.[1] ?? "";
    };

    // Search + AI-search + primary frontier LLM crawlers explicitly allowed on public paths
    for (const allowedBot of [
      "Googlebot",
      "Bingbot",
      "OAI-SearchBot",
      "ChatGPT-User",
      "PerplexityBot",
      "Claude-SearchBot",
      "Claude-User",
      "GPTBot",
      "Google-Extended",
      "ClaudeBot",
      "anthropic-ai",
    ]) {
      const block = blockFor(allowedBot);
      expect(block, `${allowedBot} should allow public content`).toContain("Allow: /");
      expect(block, `${allowedBot} must not disallow root`).not.toMatch(/^Disallow: \/$/m);
      expect(block, `${allowedBot} must block /api/`).toContain("Disallow: /api/");
      expect(block, `${allowedBot} must block /hub/`).toContain("Disallow: /hub/");
      expect(block, `${allowedBot} must block /admin/`).toContain("Disallow: /admin/");
    }

    // Generic bulk scrapers remain disallowed
    for (const scraperBot of ["CCBot", "Bytespider", "Meta-ExternalAgent", "Amazonbot"]) {
      const block = blockFor(scraperBot);
      expect(block, `${scraperBot} should stay disallowed`).toMatch(/^Disallow: \/$/m);
    }

    // Private/authenticated application paths blocked
    for (const priv of [
      "Disallow: /api/",
      "Disallow: /hub/",
      "Disallow: /admin/",
      "Disallow: /dashboard/",
      "Disallow: /login",
      "Disallow: /signup",
      "Disallow: /m/",
      "Disallow: /activated",
      "Disallow: /billing",
    ]) {
      expect(txt).toContain(priv);
    }

    expect(txt).toContain("Sitemap: https://factorylm.com/sitemap.xml");
    expect(txt).toContain("Sitemap: https://factorylm.com/sitemap-site.xml");
  });

  test("llms.txt and llms-full.txt carry accurate positioning, capability boundaries, and all 5 OEM guides", async () => {
    const server = createTestApp();
    for (const path of ["/llms.txt", "/llms-full.txt"]) {
      const text = await (await server.request(path)).text();
      expect(text).toContain("general industrial maintenance AI assistant");
      expect(text).toContain("https://factorylm.com/equipment");
      expect(text).toContain("https://factorylm.com/powerflex-525-fault-codes");
      expect(text).toContain("https://factorylm.com/powerflex-755-fault-codes");
      expect(text).toContain("https://factorylm.com/durapulse-gs10-fault-codes");
      expect(text).toContain("https://factorylm.com/siemens-sinamics-g120-fault-codes");
      expect(text).toContain("https://factorylm.com/abb-acs580-fault-codes");
      expect(text).toContain("https://app.factorylm.com/signup/");
      expect(text).not.toContain("factorylm.com/cmms");
    }
  });

  test("dynamic /sitemap.xml includes /equipment and all 5 guides, and toggles /pricing with PLG_CHECKOUT_ENABLED", async () => {
    const server = createTestApp();
    const xmlOff = await (await server.request("/sitemap.xml")).text();
    for (const url of [
      "https://factorylm.com/equipment",
      "https://factorylm.com/powerflex-525-fault-codes",
      "https://factorylm.com/powerflex-755-fault-codes",
      "https://factorylm.com/durapulse-gs10-fault-codes",
      "https://factorylm.com/siemens-sinamics-g120-fault-codes",
      "https://factorylm.com/abb-acs580-fault-codes",
    ]) {
      expect(xmlOff).toContain(`<loc>${url}</loc>`);
    }
    expect(xmlOff).not.toContain("<loc>https://factorylm.com/pricing</loc>");
    expect(xmlOff).not.toContain("<loc>https://factorylm.com/cmms</loc>");
    expect(xmlOff).not.toContain("<loc>https://factorylm.com/404</loc>");

    process.env.PLG_CHECKOUT_ENABLED = "1";
    const xmlOn = await (await server.request("/sitemap.xml")).text();
    expect(xmlOn).toContain("<loc>https://factorylm.com/pricing</loc>");
  });

  test("conversion CTA instrumentation tags demo booking, signup, and checkout links without duplicating PostHog or data-cta", async () => {
    const server = createTestApp();
    const demoHtml = await (await server.request("/demo")).text();
    expect(demoHtml).toContain('data-cta="book_demo_calendly"');
    expect(demoHtml).toContain('src="/posthog-init.js"');
    expect(demoHtml.match(/posthog-init\.js/g)?.length).toBe(1);

    const equipHtml = await (await server.request("/equipment")).text();
    expect(equipHtml).toContain('data-cta="start_free"');
    expect(equipHtml).toContain('data-cta="request_demo"');
    expect(equipHtml.match(/posthog-init\.js/g)?.length).toBe(1);

    // /pricing declares data-cta AFTER href on its buttons — instrumentation must not duplicate data-cta
    process.env.PLG_CHECKOUT_ENABLED = "1";
    process.env.STRIPE_PRICE_SOLO_MONTHLY = "price_test_solo";
    process.env.STRIPE_PRICE_PLANT_MONTHLY = "price_test_plant";
    const pricingHtml = await (await server.request("/pricing")).text();
    expect(pricingHtml).toContain('href="/api/checkout/session?product=solo-tech" data-cta="checkout_solo_tech"');
    expect(pricingHtml).toContain('href="/api/checkout/session?product=plant-team" data-cta="checkout_plant_team"');
    expect(pricingHtml).not.toContain('data-cta="start_team_checkout"');
    const faultHtml = await (await server.request("/powerflex-525-f004")).text();
    expect(faultHtml).toContain('href="/pricing" data-cta="view_pricing"');
    expect(faultHtml).toContain('href="/demo?intent=connected-pilot" data-cta="request_connected_pilot"');
    for (const anchor of pricingHtml.matchAll(/<a\b[^>]*>/g)) {
      const ctaMatches = anchor[0].match(/\bdata-cta=/g) ?? [];
      expect(ctaMatches.length).toBeLessThanOrEqual(1);
    }
  });

  test("optional Google and Bing webmaster verification tags inject safely only when configured", async () => {
    const server = createTestApp();
    const withoutTags = await (await server.request("/")).text();
    expect(withoutTags).not.toContain('name="google-site-verification"');
    expect(withoutTags).not.toContain('name="msvalidate.01"');

    process.env.GOOGLE_SITE_VERIFICATION = "abc123_XYZ-token";
    process.env.BING_SITE_VERIFICATION = "5F78AEEFFC5661A1811FB08975C2C8E4";
    const withTags = await (await server.request("/")).text();
    expect(withTags).toContain('<meta name="google-site-verification" content="abc123_XYZ-token">');
    expect(withTags).toContain('<meta name="msvalidate.01" content="5F78AEEFFC5661A1811FB08975C2C8E4">');

    // Reject unsafe tokens that could break out of attribute context
    process.env.GOOGLE_SITE_VERIFICATION = 'bad"><script>alert(1)</script>';
    const unsafe = await (await server.request("/")).text();
    expect(unsafe).not.toContain('name="google-site-verification"');
  });

  test("staging mode marks /equipment and drive guides noindex and rewrites signup links to staging hub", async () => {
    process.env.PLG_HUB_URL = "https://app-staging.factorylm.com";
    const server = createTestApp();
    for (const path of ["/equipment", "/powerflex-755-fault-codes", "/abb-acs580-fault-codes", "/powerflex-525-f004"]) {
      const res = await server.request(path);
      const html = await res.text();
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(html).toContain("https://app-staging.factorylm.com/signup/");
      expect(html).not.toContain("https://app.factorylm.com/signup/");
    }
  });

  test("marketing-next manifest.json SHA-256 hashes match every static site file on disk", () => {
    const baseDir = join(import.meta.dir, "marketing-next");
    const manifest = JSON.parse(readFileSync(join(baseDir, "manifest.json"), "utf8")) as {
      files: Record<string, string>;
    };
    for (const [rel, expectedSha] of Object.entries(manifest.files)) {
      const actualSha = createHash("sha256").update(readFileSync(join(baseDir, "site", rel))).digest("hex");
      expect({ file: rel, sha: actualSha }).toEqual({ file: rel, sha: expectedSha });
    }
  });
});

describe("Phase 1 SEO entity unification & cross-linking", () => {
  test.each(["/", "/mira", "/equipment"])(
    "%s declares SoftwareApplication name 'MIRA by FactoryLM' and Organization sameAs anchors",
    async (path) => {
      const server = createTestApp();
      const html = await (await server.request(path)).text();
      const graph = extractJsonLdGraph(html);
      const sw = graph.find((n) => n["@type"] === "SoftwareApplication") as {
        name?: string;
        alternateName?: string[];
      };
      const org = graph.find((n) => n["@type"] === "Organization") as { sameAs?: string[] };
      expect(sw?.name).toBe("MIRA by FactoryLM");
      expect(sw?.alternateName).toEqual(expect.arrayContaining(["MIRA", "Maintenance Intelligence Resource Agent"]));
      expect(org?.sameAs).toEqual(
        expect.arrayContaining([
          "https://www.linkedin.com/company/factorylm",
          "https://github.com/Mikecranesync",
          "https://www.youtube.com/@FactoryLM_AI",
        ]),
      );
    },
  );

  test("blog index, blog posts, fault-code index, and all 50 fault-code pages unify to MIRA by FactoryLM and link /equipment", () => {
    const postSlugs = new Set(BLOG_POSTS.map((p) => p.slug));
    const blogIndexHtml = renderBlogIndex(BLOG_POSTS, FAULT_CODES.length);
    expect(blogIndexHtml).not.toContain("Ask Mira");
    expect(blogIndexHtml).toContain("MIRA by FactoryLM");
    expect(blogIndexHtml).toContain('href="/equipment"');
    expect(blogIndexHtml).toContain('href="/drive-commander/powerflex-525"');
    expect(blogIndexHtml).toContain('https://factorylm.com/#organization');

    const fcIndexHtml = renderFaultCodeIndex(FAULT_CODES);
    expect(fcIndexHtml).not.toContain("Ask Mira");
    expect(fcIndexHtml).toContain('href="/equipment"');

    for (const post of BLOG_POSTS) {
      const html = renderBlogPost(post, BLOG_POSTS, FAULT_CODES);
      expect(html).not.toContain("Ask Mira");
      expect(html).toContain("MIRA by FactoryLM");
      expect(html).toContain('href="/equipment"');
      expect(html).toContain('https://factorylm.com/#organization');
    }

    for (const fc of FAULT_CODES) {
      expect(fc.relatedPosts?.length ?? 0, `${fc.slug} missing relatedPosts`).toBeGreaterThan(0);
      for (const slug of fc.relatedPosts ?? []) {
        expect(postSlugs.has(slug), `${fc.slug} references unknown post ${slug}`).toBe(true);
      }
      const html = renderFaultCodePage(fc, FAULT_CODES);
      expect(html).not.toContain("Ask Mira");
      expect(html).toContain('href="/equipment"');
      expect(html).toContain('https://factorylm.com/#organization');
      if (!fc.body) {
        expect(html).toContain("MIRA by FactoryLM");
        expect(html).toContain("Related Articles");
      }
    }
  });

  test("Drive Commander landing, fault, and parameter pages unify entity naming, schema, contact email, and /equipment cross-links", () => {
    const pack = getPack("powerflex-525")!;
    const f004 = getFault(pack, "F004")!;
    const c123 = getParameter(pack, "C123")!;
    const pages = [
      renderDriveLandingPage(pack),
      renderFaultPage(pack, f004),
      renderParameterPage(pack, c123),
    ];
    for (const html of pages) {
      const title = html.match(/<title>(.*?)<\/title>/)?.[1] ?? "";
      expect(title).toContain("MIRA by FactoryLM");
      expect(html).toContain('href="/equipment"');
      expect(html).toContain('href="/mira"');
      expect(html).toContain('href="/powerflex-525-fault-codes"');
      expect(html).toContain("mailto:mike@factorylm.com");
      expect(html).not.toContain("hello@factorylm.com");
      expect(html).not.toContain('href="/cmms"');

      const graph = extractJsonLdGraph(html);
      const article = graph.find((n) => n["@type"] === "TechArticle") as {
        publisher?: { "@id"?: string };
        isPartOf?: { "@id"?: string };
      };
      expect(article?.publisher?.["@id"]).toBe("https://factorylm.com/#organization");
      expect(article?.isPartOf?.["@id"]).toBe("https://factorylm.com/mira#software");
      expect(graph.some((n) => n["@type"] === "BreadcrumbList")).toBe(true);
    }
  });
});
