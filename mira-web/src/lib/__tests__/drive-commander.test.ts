/**
 * Drive Commander — retired verbatim-prose routes + vendored pack truth pins.
 *
 * Gate 0A legal hygiene: live `/drive-commander/*` HTML rendering has been
 * retired in `src/server.ts` and replaced with permanent `301` redirects to the
 * clean-room `/equipment`, `/*-fault-codes`, and `/parameters/*` pages. These
 * tests verify:
 *   1. Every `/drive-commander` and `/drive-commander/*` route returns HTTP 301
 *      to a verified canonical clean-room route with zero verbatim OEM prose.
 *   2. `/sitemap.xml` no longer advertises any `/drive-commander/*` URLs.
 *   3. Vendored pack truth pins remain intact for internal grounding audits.
 */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "../../server.js";
import { buildSitemapXml } from "../sitemap.js";
import { BLOG_POSTS } from "../../data/blog-posts.js";
import { FAULT_CODES } from "../../data/fault-codes.js";
import {
  EQUIPMENT_CATALOG_CARDS,
  EQUIPMENT_GUIDE_BY_PATH,
} from "../../factorylm-ui/equipment-guides-data.js";
import { PARAMETER_GUIDE_BY_PATH } from "../../factorylm-ui/parameter-catalog.js";
import {
  driveCommanderRedirectTarget,
  getPack,
  getFault,
  getFaultEntry,
  getParameter,
  listFaults,
  listParameters,
} from "../drive-pack-data.js";
import powerflex525 from "../../data/drive-packs/powerflex_525.json";

const CLEAN_ROOM_CANONICAL_PATHS = new Set<string>([
  "/equipment",
  ...EQUIPMENT_CATALOG_CARDS.map((c) => c.path),
  ...EQUIPMENT_GUIDE_BY_PATH.keys(),
  ...PARAMETER_GUIDE_BY_PATH.keys(),
]);

describe("retired /drive-commander/* routes — 301 redirects & zero verbatim prose", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["/drive-commander", "/equipment"],
    ["/drive-commander/powerflex-525", "/powerflex-525-fault-codes"],
    ["/drive-commander/powerflex-525/faults/F007", "/powerflex-525-fault-codes"],
    ["/drive-commander/powerflex-525/faults/F081", "/powerflex-525-fault-codes"],
    ["/drive-commander/powerflex-525/parameters/C125", "/parameters/powerflex-525"],
    ["/drive-commander/powerflex-40", "/powerflex-40-fault-codes"],
    ["/drive-commander/powerflex-40/faults/F004", "/powerflex-40-fault-codes"],
    ["/drive-commander/powerflex-40/parameters/P033", "/powerflex-40-fault-codes"],
    ["/drive-commander/siemens-g120", "/siemens-sinamics-g120-fault-codes"],
    ["/drive-commander/siemens-g120/faults/F30001", "/siemens-sinamics-g120-fault-codes"],
    ["/drive-commander/siemens-g120/faults/F30011", "/siemens-sinamics-g120-fault-codes"],
    ["/drive-commander/siemens-g120/parameters/p0210", "/parameters/siemens-sinamics-g120"],
    ["/drive-commander/unknown-drive", "/equipment"],
    ["/drive-commander/unknown-drive/faults/F999", "/equipment"],
    ["/drive-commander/constructor", "/equipment"],
    ["/drive-commander/constructor/faults/F001", "/equipment"],
    ["/drive-commander/__proto__", "/equipment"],
    ["/drive-commander/toString", "/equipment"],
    ["/drive-commander/valueOf", "/equipment"],
  ];

  test("every redirect target resolves to a real canonical clean-room route", () => {
    for (const [legacyPath, expectedTarget] of cases) {
      const target = driveCommanderRedirectTarget(legacyPath);
      expect(target, legacyPath).toBe(expectedTarget);
      expect(
        CLEAN_ROOM_CANONICAL_PATHS.has(target),
        `redirect target ${target} for ${legacyPath} is not a canonical clean-room route`,
      ).toBe(true);
    }
  });

  test("live HTTP requests to /drive-commander/* return 301 and never render verbatim OEM prose", async () => {
    const prevNext = process.env.FACTORYLM_MARKETING_NEXT;
    const prevFree = process.env.MIRA_FREE_TECHNICIANS;
    delete process.env.FACTORYLM_MARKETING_NEXT;
    delete process.env.MIRA_FREE_TECHNICIANS;
    try {
      for (const [legacyPath, expectedTarget] of cases) {
        const res = await app.request(`https://factorylm.com${legacyPath}`, {
          headers: { host: "factorylm.com" },
        });
        expect(res.status, legacyPath).toBe(301);
        expect(res.headers.get("location"), legacyPath).toBe(expectedTarget);
        const body = await res.text();
        expect(body, `${legacyPath} emitted HTML`).not.toContain("<!DOCTYPE html>");
        expect(body, `${legacyPath} leaked verbatim remedy prose`).not.toContain(
          "First checks (from manual)",
        );
        expect(body, `${legacyPath} leaked verbatim citation excerpt`).not.toContain("cite-ex");
        expect(body, `${legacyPath} leaked verbatim fault meaning`).not.toContain(
          "check the motor data",
        );
      }
    } finally {
      if (prevNext === undefined) delete process.env.FACTORYLM_MARKETING_NEXT;
      else process.env.FACTORYLM_MARKETING_NEXT = prevNext;
      if (prevFree === undefined) delete process.env.MIRA_FREE_TECHNICIANS;
      else process.env.MIRA_FREE_TECHNICIANS = prevFree;
    }
  });

  test("live HTTP 301 redirects on /drive-commander/* preserve UTM query parameters (#6577)", async () => {
    const res = await app.request(
      "https://factorylm.com/drive-commander/powerflex-525/faults/F005?utm_source=youtube&utm_medium=video&utm_campaign=ep1",
      { headers: { host: "factorylm.com" } },
    );
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe(
      "/powerflex-525-fault-codes?utm_source=youtube&utm_medium=video&utm_campaign=ep1",
    );
  });

  test("with marketing-next enabled, every /drive-commander/* redirect lands on a live HTTP 200 clean-room page", async () => {
    const prevNext = process.env.FACTORYLM_MARKETING_NEXT;
    const prevFree = process.env.MIRA_FREE_TECHNICIANS;
    process.env.FACTORYLM_MARKETING_NEXT = "true";
    process.env.MIRA_FREE_TECHNICIANS = "true";
    try {
      for (const [legacyPath, expectedTarget] of cases) {
        const res = await app.request(`https://factorylm.com${legacyPath}`, {
          headers: { host: "factorylm.com" },
        });
        expect(res.status, legacyPath).toBe(301);
        expect(res.headers.get("location"), legacyPath).toBe(expectedTarget);
        const dest = await app.request(`https://factorylm.com${expectedTarget}`, {
          headers: { host: "factorylm.com" },
        });
        expect(dest.status, `${legacyPath} -> ${expectedTarget}`).toBe(200);
      }
    } finally {
      if (prevNext === undefined) delete process.env.FACTORYLM_MARKETING_NEXT;
      else process.env.FACTORYLM_MARKETING_NEXT = prevNext;
      if (prevFree === undefined) delete process.env.MIRA_FREE_TECHNICIANS;
      else process.env.MIRA_FREE_TECHNICIANS = prevFree;
    }
  });

  test("server.ts does not import or wire drive-commander-renderer", () => {
    const serverSource = readFileSync(join(import.meta.dir, "../../server.ts"), "utf-8");
    expect(serverSource).not.toContain("drive-commander-renderer");
    expect(serverSource).not.toContain("renderDriveLandingPage");
    expect(serverSource).not.toContain("renderFaultPage");
    expect(serverSource).not.toContain("renderParameterPage");
  });

  test("sitemap.xml no longer advertises any /drive-commander/* URLs", () => {
    const xml = buildSitemapXml("https://factorylm.com", "2026-12-13", BLOG_POSTS, FAULT_CODES);
    expect(xml).not.toContain("/drive-commander");
  });
});

describe("drive-pack-data", () => {
  test("loads the vendored PowerFlex 525 pack", () => {
    const pack = getPack("powerflex-525");
    expect(pack).not.toBeNull();
    expect(pack!.family.series).toBe("PowerFlex 525");
    expect(Object.keys(pack!.faultCodes).length).toBe(48);
    expect(pack!.provenanceLabel).toBe("manual-cited");
  });

  test("unknown model returns null", () => {
    expect(getPack("nope")).toBeNull();
  });

  test("normalises fault code input (F007 == 7 == 007)", () => {
    const pack = getPack("powerflex-525")!;
    const a = getFault(pack, "F007");
    expect(a?.key).toBe("7");
    expect(getFault(pack, "7")?.key).toBe("7");
    expect(getFault(pack, "007")?.key).toBe("7");
    expect(a?.display).toBe("F007");
  });

  test("unknown fault code returns null", () => {
    expect(getFault(getPack("powerflex-525")!, "F999")).toBeNull();
  });

  test("at least 5 faults have cited parameter detail", () => {
    const withDetail = listFaults(getPack("powerflex-525")!).filter((f) => f.hasDetail);
    expect(withDetail.length).toBeGreaterThanOrEqual(5);
  });

  test("case-insensitive parameter lookup", () => {
    const pack = getPack("powerflex-525")!;
    expect(getParameter(pack, "C125")?.parameter_id).toBe("C125");
    expect(getParameter(pack, "c125")?.parameter_id).toBe("C125");
    expect(getParameter(pack, "nope")).toBeNull();
  });
});

describe("second pack — PowerFlex 40 (AB-3)", () => {
  const pf40 = getPack("powerflex-40");

  test("loads and is distinct from PowerFlex 525", () => {
    expect(pf40).not.toBeNull();
    expect(pf40!.family.series).toBe("PowerFlex 40");
    expect(Object.keys(pf40!.faultCodes).length).toBe(26);
    expect(pf40!.parameters.length).toBe(9);
    expect(pf40!.provenanceLabel).toBe("manual-cited");
  });
});

// ── Siemens G120 pack truth pins (2026-07-17) ────────────────────────────
describe("siemens g120 pack — manual-verified truth pins", () => {
  const pack = getPack("siemens-g120")!;

  test("fault meanings match the List Manual (the shifted originals stay dead)", () => {
    expect(pack.faultCodes["30001"]).toContain("Overcurrent");
    expect(pack.faultCodes["30002"]).toContain("overvoltage");
    expect(pack.faultCodes["30003"]).toContain("undervoltage");
    expect(pack.faultCodes["30011"]).toContain("Line phase failure");
    expect(pack.faultCodes["7011"]).toContain("Motor overtemperature");
  });

  test("fabricated fault codes F30006–F30010 are gone", () => {
    for (const k of ["30006", "30007", "30008", "30009", "30010"])
      expect(pack.faultCodes[k]).toBeUndefined();
  });

  test("fabricated parameters are gone; verified ones carry real distinct pages", () => {
    const ids = listParameters(pack).map((p) => p.parameter_id);
    for (const dead of ["p0104", "p0105", "p0293", "p0644", "p0645", "P0104", "P0644"])
      expect(ids).not.toContain(dead);
    expect(getParameter(pack, "p0304")!.name).toBe("Rated motor voltage");
    expect(getParameter(pack, "p2000")!.name).toContain("Reference speed");
    const pages = new Set(listParameters(pack).map((p) => p.source_citation?.page));
    expect(pages.size).toBeGreaterThan(5);
  });

  test("citations name the real, hash-pinned manual", () => {
    for (const p of listParameters(pack)) {
      expect(p.source_citation?.doc).toContain("List Manual");
      expect(p.source_citation?.doc).not.toContain("0319_en-US");
    }
  });

  test("fault→parameter links only where the manual's remedy names the parameter", () => {
    const p0210 = getParameter(pack, "p0210")!;
    expect(p0210.related_faults).toContain("F30002");
    expect(p0210.related_faults).toContain("F30003");
    expect(getParameter(pack, "p0605")!.related_faults).toContain("F07011");
    expect(getParameter(pack, "p0304")!.related_faults).toEqual([]);
  });

  test("pack exposes verified faultEntries metadata internally without live HTML rendering", () => {
    expect(pack.faultEntries.length).toBeGreaterThanOrEqual(4);
    const e30001 = getFaultEntry(pack, "30001")!;
    expect(e30001).not.toBeNull();
    expect(e30001.source_citation.page).toBe("522");
    const e30011 = getFaultEntry(pack, "30011")!;
    expect(e30011).not.toBeNull();
    expect(e30011.source_citation.page).toBe("525");
  });
});

// ── PowerFlex truth pins (2026-07-17, issue #2777 audit) ─────────────────
describe("powerflex packs — manual-verified truth pins (#2777)", () => {
  test("PF525 fault meanings match 520-UM001 (p.161 fault table)", () => {
    const p = getPack("powerflex-525")!;
    expect(p.faultCodes["4"]).toBe("UnderVoltage");
    expect(p.faultCodes["5"]).toBe("OverVoltage");
    expect(p.faultCodes["7"]).toBe("Motor Overload");
    expect(p.faultCodes["8"]).toBe("Heatsink OvrTmp");
  });

  test("PF40 fault meanings match 22B-UM001 (Table 10, p.93)", () => {
    const p = getPack("powerflex-40")!;
    expect(p.faultCodes["4"]).toBe("UnderVoltage");
    expect(p.faultCodes["5"]).toBe("OverVoltage");
    expect(p.faultCodes["12"]).toBe("HW OverCurrent");
  });

  test("audited pack shapes stay stable (counts + hash-pinned verification block)", () => {
    const p525 = getPack("powerflex-525")!;
    const p40 = getPack("powerflex-40")!;
    expect(Object.keys(p525.faultCodes).length).toBe(48);
    expect(listParameters(p525).length).toBe(45);
    expect(Object.keys(p40.faultCodes).length).toBe(26);
    expect(listParameters(p40).length).toBe(9);
    expect((powerflex525 as any).provenance.verification.manual_sha256).toBe(
      "b9445a63c78865037d22238ddedbb785b4309c9798da9da35029d628658636a6",
    );
  });

  test("negative: codes absent from BOTH manuals stay unsupported", () => {
    for (const slug of ["powerflex-525", "powerflex-40"]) {
      const p = getPack(slug)!;
      for (const bogus of ["F999", "F200", "F055"]) {
        expect(getFault(p, bogus)).toBeNull();
      }
    }
  });
});
