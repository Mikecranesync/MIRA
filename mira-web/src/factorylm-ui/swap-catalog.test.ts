import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  SWAP_CATALOG,
  SWAP_PAIR_BY_PATH,
  SWAP_REVERSE_REDIRECTS,
  renderSwapPairHtml,
  validateSwapPair,
  type SwapPairGuide,
} from "./swap-catalog";
import { createFactorylmMarketingRouter } from "./marketing-next";

function extractJsonLdGraph(html: string): Record<string, unknown>[] {
  const matches = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  expect(matches).toHaveLength(1);
  const parsed = JSON.parse(matches[0][1]) as { "@context": string; "@graph": Record<string, unknown>[] };
  expect(parsed["@context"]).toBe("https://schema.org");
  return parsed["@graph"];
}

function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replace(/\s+/g, " ")
    .trim();
}

describe("Rosetta Stone Cross-Vendor Swap catalog & SEO gates (PR 5B-2)", () => {
  const prevFree = process.env.MIRA_FREE_TECHNICIANS;
  const prevNext = process.env.FACTORYLM_MARKETING_NEXT;
  const prevHub = process.env.MIRA_HUB_ORIGIN;

  beforeEach(() => {
    process.env.MIRA_FREE_TECHNICIANS = "true";
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_HUB_ORIGIN = "https://app.factorylm.com";
  });

  afterEach(() => {
    if (prevFree === undefined) delete process.env.MIRA_FREE_TECHNICIANS;
    else process.env.MIRA_FREE_TECHNICIANS = prevFree;
    if (prevNext === undefined) delete process.env.FACTORYLM_MARKETING_NEXT;
    else process.env.FACTORYLM_MARKETING_NEXT = prevNext;
    if (prevHub === undefined) delete process.env.MIRA_HUB_ORIGIN;
    else process.env.MIRA_HUB_ORIGIN = prevHub;
  });

  test("validates each indexed pair, citation and canonical direction", () => {
    const supportedDirections = SWAP_CATALOG.models.reduce((total, source) =>
      total + SWAP_CATALOG.models.filter((target) => target.slug !== source.slug &&
        Object.entries(source.mappings).some(([concept, mapping]) =>
          mapping.pageRef && target.mappings[concept]?.pageRef)).length, 0);
    expect(supportedDirections).toBeGreaterThanOrEqual(326);
    expect(SWAP_CATALOG.indexedPairs.length).toBeGreaterThanOrEqual(40);
    expect(SWAP_CATALOG.indexedPairs.length).toBeLessThanOrEqual(50);
    expect(SWAP_PAIR_BY_PATH.size).toBe(SWAP_CATALOG.indexedPairs.length);

    for (const model of SWAP_CATALOG.models) {
      expect(`${model.manufacturer} ${model.exactModel}`).not.toMatch(/^(ABB|Omron|WAGO|Yaskawa)\s+\1\b/i);
      for (const mapping of Object.values(model.mappings)) {
        expect("excerpt" in mapping).toBe(false);
        expect(mapping.code).not.toMatch(/^\d+\s+F\d+\s+F\d+$/);
        expect(mapping.pageRef).not.toContain("9902");
        expect(mapping.pageRef).not.toContain("2203");
        expect(mapping.pageRef).not.toMatch(/^p\.?\s*[A-Z]\d{2,}/i);
        expect(mapping.pageRef).not.toBe("");
      }
    }

    for (const pair of SWAP_CATALOG.indexedPairs) {
      expect(validateSwapPair(pair)).toEqual([]);
      const source = SWAP_CATALOG.models.find((model) => model.slug === pair.sourceSlug);
      const target = SWAP_CATALOG.models.find((model) => model.slug === pair.targetSlug);
      expect(source?.manufacturer).not.toBe(target?.manufacturer);
      expect(SWAP_REVERSE_REDIRECTS[pair.reversePath]).toBe(pair.path);
    }
  });

  test("escapes XSS payloads safely in rendered swap HTML and JSON-LD", () => {
    const base = SWAP_CATALOG.indexedPairs[0];
    const malicious: SwapPairGuide = {
      ...base,
      title: `</script><img src=x onerror=alert(1)>`,
    };
    const html = renderSwapPairHtml(malicious);
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("\\u003c/script>");
  });

  test("serves /swap hub, canonical /swap/{a}-to-{b} pages, reverse-pair redirects, 5-link nav, sitemap & llms discovery", async () => {
    const app = new Hono();
    app.route("/", createFactorylmMarketingRouter());
    app.get("/sitemap.xml", (c) =>
      c.text('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>', 200, {
        "Content-Type": "application/xml",
      }),
    );

    // Homepage desktop nav includes Equipment Library (5 links)
    const homeHtml = await (await app.request("https://factorylm.com/")).text();
    expect(homeHtml).toContain('<a href="/equipment">Equipment Library</a>');

    // Trailing slash redirect on /swap/
    const slash = await app.request("https://factorylm.com/swap/");
    expect(slash.status).toBe(301);
    expect(slash.headers.get("location")).toBe("/swap");

    // Reverse pair redirects to canonical A-to-B path
    const sample = SWAP_CATALOG.indexedPairs[0];
    const rev = await app.request(`https://factorylm.com${sample.reversePath}`);
    expect(rev.status).toBe(301);
    expect(rev.headers.get("location")).toBe(sample.path);
    const reverseSlash = await app.request(`https://factorylm.com${sample.reversePath}/?from=equipment`);
    expect(reverseSlash.status).toBe(301);
    expect(reverseSlash.headers.get("location")).toBe(`${sample.path}?from=equipment`);

    // /swap interactive hub
    const hubRes = await app.request("https://factorylm.com/swap");
    expect(hubRes.status).toBe(200);
    const hubHtml = await hubRes.text();
    expect(hubHtml).toContain('<link rel="canonical" href="https://factorylm.com/swap">');
    expect(hubHtml).toContain('id="rosetta-matrix-data"');
    expect(hubHtml).toContain("data-swap-from");
    expect(hubHtml).toContain("data-swap-to");
    const desktop = hubHtml.match(/<nav class="nav-links"[^>]*>(.*?)<\/nav>/s)?.[1] ?? "";
    expect([...desktop.matchAll(/<a href="[^"]+">([^<]+)<\/a>/g)].map((link) => link[1])).toEqual([
      "Free Toolkit", "Equipment Library", "Drive Swap", "MIRA", "About",
    ]);
    const hubHead = await app.request("https://factorylm.com/swap", { method: "HEAD" });
    expect(hubHead.status).toBe(200);
    expect(hubHead.headers.get("content-length")).toBe(String(Buffer.byteLength(hubHtml)));

    // Canonical swap pages
    for (const pair of SWAP_CATALOG.indexedPairs.slice(0, 3)) {
      const res = await app.request(`https://factorylm.com${pair.path}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(`<link rel="canonical" href="https://factorylm.com${pair.path}">`);
      expect(html).toContain("OSHA 1910.147");
      expect(html).toContain('data-cta="swap_mira_handoff"');
      const graph = extractJsonLdGraph(html);
      const types = graph.map((n) => n["@type"]);
      expect(types).toEqual(expect.arrayContaining(["TechArticle", "FAQPage", "BreadcrumbList", "Organization"]));
      const faqNode = graph.find((n) => n["@type"] === "FAQPage") as { mainEntity: { name: string; acceptedAnswer: { text: string } }[] };
      const plain = visibleText(html);
      for (const item of faqNode.mainEntity) {
        expect(plain).toContain(item.name);
        expect(plain).toContain(item.acceptedAnswer.text);
      }
      const head = await app.request(`https://factorylm.com${pair.path}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
    }

    // Sitemap, sitemap-site, and llms.txt discovery
    for (const idxPath of ["/sitemap.xml", "/sitemap-site.xml", "/llms.txt", "/llms-full.txt"]) {
      const text = await (await app.request(`https://factorylm.com${idxPath}`)).text();
      expect(text).toContain("https://factorylm.com/swap");
      expect(text).toContain(`https://factorylm.com${sample.path}`);
    }
  });
});
