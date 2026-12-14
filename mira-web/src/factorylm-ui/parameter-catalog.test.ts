import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { PACK_EQUIPMENT_GUIDES } from "./equipment-guides-data";
import {
  PACK_PARAMETER_GUIDES,
  PARAMETER_GUIDE_BY_PATH,
  renderParameterGuideHtml,
  validateParameterGuide,
  type ParameterGuide,
} from "./parameter-catalog";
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

describe("Universal Parameter Lookup catalog & SEO gates (PR 5B-1)", () => {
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

  test("validates every generated ParameterGuide with zero schema, duplicate, or clean-room errors", () => {
    expect(PACK_PARAMETER_GUIDES.length).toBeGreaterThanOrEqual(25);
    expect(PARAMETER_GUIDE_BY_PATH.size).toBe(PACK_PARAMETER_GUIDES.length);
    let equivCount = 0;
    for (const guide of PACK_PARAMETER_GUIDES) {
      expect(validateParameterGuide(guide)).toEqual([]);
      expect(`${guide.manufacturer} ${guide.exactModel}`).not.toMatch(/^(ABB|Omron|WAGO|Yaskawa)\s+\1\b/i);
      expect(guide.pages).not.toContain("2203");
      for (const param of guide.parameters) {
        expect(param.pageRef).not.toContain("9902");
        expect(param.pageRef).not.toContain("2203");
        if (param.equivalents?.length) {
          for (const eq of param.equivalents) {
            equivCount += 1;
            const [path, anchor] = eq.href.split("#");
            expect(path).toBe(`/parameters/${eq.slug}`);
            const target = PARAMETER_GUIDE_BY_PATH.get(path)?.parameters.find((entry) => entry.anchor === anchor);
            expect(target?.conceptId).toBe(param.conceptId);
            expect(target?.code).toBe(eq.code);
            expect(target?.pageRef).toBe(eq.pageRef);
          }
        }
      }
    }
    expect(equivCount).toBeGreaterThanOrEqual(100);
  });

  test("GS2-M pp. 4–2 and 4–14 distinguish the two ramp defaults on both pages", () => {
    const slug = "automationdirect-gs2";
    const catalog = PACK_PARAMETER_GUIDES.find((row) => row.slug === slug)!;
    const equipment = PACK_EQUIPMENT_GUIDES.find((row) => row.slug === slug)!;
    expect(catalog.revision).toBe("Pack SHA c4b5626fc2");
    expect(equipment.source.revision).toBe(catalog.revision);
    for (const [code, value] of [["P1.01", "10.0 sec"], ["P1.02", "30.0 sec"]]) {
      const param = catalog.parameters.find((row) => row.code === code)!;
      const entry = equipment.faults.find((row) => row.code === code)!;
      expect(param.defaultValue).toBe(value);
      expect(param.whatItDoes).toContain(`default ${value}`);
      expect(entry.summary).toContain(`default ${value}`);
    }
  });

  test("escapes XSS payloads safely in rendered parameter HTML and JSON-LD", () => {
    const base = PACK_PARAMETER_GUIDES[0];
    const malicious: ParameterGuide = {
      ...base,
      exactModel: `<script>alert("xss")</script>`,
      parameters: [
        {
          ...base.parameters[0],
          name: `</script><img src=x onerror=alert(1)>`,
        },
        ...base.parameters.slice(1),
      ],
    };
    const html = renderParameterGuideHtml(malicious);
    expect(html).not.toContain("<script>alert(");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("\\u003c/script>");
  });

  test("serves /parameters index and model pages with HEAD parity, LOTO notice, 1:1 FAQ JSON-LD, sitemap & llms discovery", async () => {
    const app = new Hono();
    app.route("/", createFactorylmMarketingRouter());
    app.get("/sitemap.xml", (c) =>
      c.text('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>', 200, {
        "Content-Type": "application/xml",
      }),
    );

    // Trailing slash redirect on /parameters/
    const slash = await app.request("https://factorylm.com/parameters/");
    expect(slash.status).toBe(302);
    expect(slash.headers.get("location")).toBe("/parameters");

    // Index page
    const idxRes = await app.request("https://factorylm.com/parameters");
    expect(idxRes.status).toBe(200);
    const idxHtml = await idxRes.text();
    expect(idxHtml).toContain('<link rel="canonical" href="https://factorylm.com/parameters">');
    expect(idxHtml).toContain('data-filter-input');
    expect(idxHtml).toContain('maxlength="160" data-filter-input');
    expect(idxHtml).toContain('href="/parameters/powerflex-525"');
    expect(idxHtml).toContain('href="/parameters/durapulse-gs4"');
    const idxHead = await app.request("https://factorylm.com/parameters", { method: "HEAD" });
    expect(idxHead.status).toBe(200);
    expect(idxHead.headers.get("content-length")).toBe(String(Buffer.byteLength(idxHtml)));

    // Model detail pages
    for (const path of ["/parameters/powerflex-525", "/parameters/durapulse-gs4", "/parameters/magnetek-impulse-g-mini"]) {
      const res = await app.request(`https://factorylm.com${path}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('maxlength="160" data-filter-input');
      expect(html).toContain(`<link rel="canonical" href="https://factorylm.com${path}">`);
      expect(html).toContain("OSHA 1910.147");
      expect(html).toContain('data-cta="param_mira_handoff"');
      const graph = extractJsonLdGraph(html);
      const types = graph.map((n) => n["@type"]);
      expect(types).toEqual(expect.arrayContaining(["TechArticle", "FAQPage", "BreadcrumbList", "Organization"]));
      const faqNode = graph.find((n) => n["@type"] === "FAQPage") as { mainEntity: { name: string; acceptedAnswer: { text: string } }[] };
      const plain = visibleText(html);
      for (const item of faqNode.mainEntity) {
        expect(plain).toContain(item.name);
        expect(plain).toContain(item.acceptedAnswer.text);
      }
      const head = await app.request(`https://factorylm.com${path}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
    }

    // Sitemap & llms.txt discovery
    const sitemap = await (await app.request("https://factorylm.com/sitemap.xml")).text();
    expect(sitemap).toContain("https://factorylm.com/parameters</loc>");
    expect(sitemap).toContain("https://factorylm.com/parameters/durapulse-gs4</loc>");

    const llms = await (await app.request("https://factorylm.com/llms.txt")).text();
    expect(llms).toContain("https://factorylm.com/parameters");
    expect(llms).toContain("https://factorylm.com/parameters/durapulse-gs4");
  });
});
