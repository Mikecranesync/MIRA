import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { PUBLISHED_EQUIPMENT_GUIDES } from "./equipment-guides-data.js";
import {
  QUARANTINED_PACK_GUIDES,
  auditPublishedFaultCatalog,
  classifyFaultEntry,
  isGuideQuarantined,
} from "./fault-verification.js";
import { createFactorylmMarketingRouter } from "./marketing-next.js";
import { getVerifiedFaultSearchIndex, getVerifiedManualFinderCatalog } from "./toolkit-data.js";

function createApp() {
  process.env.MIRA_FREE_TECHNICIANS = "true";
  process.env.FACTORYLM_MARKETING_NEXT = "true";
  process.env.PLG_HUB_URL = "https://app.factorylm.com";
  const app = new Hono();
  app.route("/", createFactorylmMarketingRouter());
  return app;
}

describe("Continuous OEM fault-code verification & quarantine gate", () => {
  test("audits all published fault rows and enforces zero non-faults, zero quarantined guides, and zero circular names in public lookup", () => {
    const summary = auditPublishedFaultCatalog(PUBLISHED_EQUIPMENT_GUIDES);
    expect(summary.totalInputRows).toBeGreaterThanOrEqual(1700);
    expect(summary.excludedNonFault).toBeGreaterThanOrEqual(680);
    expect(summary.quarantinedGuideRows).toBeGreaterThanOrEqual(220);
    expect(summary.quarantinedRowDefects).toBeGreaterThanOrEqual(50);
    expect(summary.verifiedPrimaryPdf).toBeGreaterThanOrEqual(120);
    expect(summary.totalPublicVerified).toBeGreaterThanOrEqual(700);

    const publicFaults = getVerifiedFaultSearchIndex();
    expect(publicFaults.length).toBeGreaterThanOrEqual(700);
    expect(publicFaults.length).toBeLessThan(900);

    const quarantinedSlugs = new Set(Object.keys(QUARANTINED_PACK_GUIDES));
    for (const row of publicFaults) {
      expect(["primary_pdf", "sha256_pack"]).toContain(row.verificationTier);
      expect(["parameter", "specification", "safety caution"]).not.toContain(row.faultType.toLowerCase());
      expect(row.pageRef).not.toMatch(/\bp\.?\s*0\d+\b/i);
      expect(row.name).not.toMatch(/^(?:no fault|none|reserved|n\/a|unknown|spare)$/i);
      for (const qSlug of quarantinedSlugs) {
        expect(row.guidePath).not.toContain(`/${qSlug}-fault-codes`);
      }
    }

    // Verified focused guides still resolve cleanly
    expect(publicFaults.some((f) => f.guidePath === "/bulletin-193-e3-plus-f004" && f.verificationTier === "primary_pdf")).toBe(true);
    expect(publicFaults.some((f) => f.guidePath === "/powerflex-525-f004" && f.verificationTier === "primary_pdf")).toBe(true);
    // Quarantined S7-1200 corrupted p. 04 row is gone
    expect(publicFaults.some((f) => f.exactModel.includes("S7-1200") && f.code === "F0070")).toBe(false);
    // Quarantined GuardMaster 440R-UM013 pub-mismatch is gone
    expect(publicFaults.some((f) => f.pubNumber === "440R-UM013")).toBe(false);
  });

  test("Manual Finder excludes quarantined legacy Neon guides while keeping verified 193-UM002I-EN-P and DuraPulse GS10 official URLs", () => {
    const manuals = getVerifiedManualFinderCatalog();
    expect(manuals.some((m) => m.publicationNumber === "193-UM002I-EN-P" && m.officialUrl?.includes("193-um002_-en-p.pdf"))).toBe(true);
    expect(manuals.some((m) => m.publicationNumber === "GS10_UMW" && m.officialUrl?.includes("gs10usermanual.pdf"))).toBe(true);
    for (const pub of ["440R-UM013", "1756-UM001", "20B-UM002", "193-UM015"]) {
      expect(manuals.some((m) => m.publicationNumber === pub)).toBe(false);
    }
  });

  test("quarantined pack guide URLs return noindex + verification hold banner and are excluded from sitemap-site.xml and llms.txt", async () => {
    const app = createApp();
    for (const slug of Object.keys(QUARANTINED_PACK_GUIDES)) {
      expect(isGuideQuarantined(slug)).toBe(true);
      const path = `/${slug}-fault-codes`;
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-robots-tag")).toBe("noindex, follow");
      const html = await res.text();
      expect(html).toContain('<meta name="robots" content="noindex, follow">');
      expect(html).toContain("data-quarantine-banner");
      expect(html).toContain("VERIFICATION HOLD");
    }

    const sitemap = await (await app.request("/sitemap-site.xml")).text();
    const llms = await (await app.request("/llms.txt")).text();
    const equipmentHtml = await (await app.request("/equipment")).text();
    for (const slug of Object.keys(QUARANTINED_PACK_GUIDES)) {
      expect(sitemap).not.toContain(`/${slug}-fault-codes`);
      expect(llms).not.toContain(`/${slug}-fault-codes`);
      expect(equipmentHtml).not.toContain(`/${slug}-fault-codes`);
    }
    expect(sitemap).toContain("/bulletin-193-e3-plus-f004");
    expect(llms).toContain("/bulletin-193-e3-plus-f004");

    // Quarantined guide pages never label themselves "Verified OEM source reference" or emit TechArticle schema
    const qHtml = await (await app.request("/allen-bradley-e300-193-overload-fault-codes")).text();
    expect(qHtml).not.toContain("Verified OEM source reference");
    expect(qHtml).not.toContain('<h2 id="list">Verified fault codes</h2>');
    expect(qHtml).not.toContain('"@type":"TechArticle"');

    // Verified /bulletin-193-e3-plus-f004 never links back into the quarantined E300 page
    const b193Html = await (await app.request("/bulletin-193-e3-plus-f004")).text();
    expect(b193Html).not.toContain("/allen-bradley-e300-193-overload-fault-codes");

    // Non-quarantined pack guide pages filter out non-fault Parameter/Specification rows from "Verified fault codes"
    const gs3Html = await (await app.request("/durapulse-gs3-fault-codes")).text();
    expect(gs3Html).not.toContain("<td>Specification</td>");
    expect(gs3Html).not.toContain("<td>Parameter</td>");

    // All secondary static pages fix broken Terms link and carry OEM non-affiliation
    for (const path of ["/demo", "/limitations", "/mira", "/start", "/powerflex-525-fault-codes"]) {
      const html = await (await app.request(path)).text();
      expect(html).not.toContain('href="/free-technicians">Terms</a>');
      expect(html).toContain('href="/terms">Terms</a>');
      expect(html).toContain("not affiliated with or endorsed by any OEM");
    }
  });

  test("classifyFaultEntry rejects corrupted pages and circular fault names deterministically", () => {
    const samplePack = PUBLISHED_EQUIPMENT_GUIDES.find((g) => g.slug === "durapulse-gs4")!;
    expect(
      classifyFaultEntry(samplePack, {
        code: "F999",
        name: "Fault F999",
        faultType: "Fault",
        pageRef: "p. 10",
        summary: "x",
        oemChecks: ["x"],
      }).disposition,
    ).toBe("quarantined_row");
    expect(
      classifyFaultEntry(samplePack, {
        code: "F0070",
        name: "Communication timeout",
        faultType: "Fault",
        pageRef: "p. 04",
        summary: "x",
        oemChecks: ["x"],
      }).disposition,
    ).toBe("quarantined_row");
  });
});
