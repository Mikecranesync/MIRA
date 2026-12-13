/**
 * Deterministic unit tests for the fail-open OEM technical bulletins cache
 * and HTML banner renderer (`mira-web/src/lib/oem-bulletins-cache.ts`).
 */
import { describe, test, expect, beforeEach } from "bun:test";
import {
  clearBulletinCache,
  DEFAULT_BULLETIN_TTL_MS,
  getBulletinCacheSize,
  getOemBulletinsForSlug,
  latestBulletinDate,
  MAX_BULLETIN_CACHE_ENTRIES,
  NEGATIVE_CACHE_TTL_MS,
  normalizeBulletinRow,
  renderBulletinBannerHtml,
  sanitizeHttpsUrl,
  type OemBulletin,
} from "../oem-bulletins-cache.js";

const SAMPLE_PG_ROW = {
  bulletin_id: "fb4b60889c81b0cff602ceb20247049c",
  source_feed: "cisa_ics",
  external_id: "/node/25908",
  advisory_type: "security_advisory",
  severity: "high",
  manufacturer: "Inductive Automation",
  matched_slugs: ["inductive-automation-ignition"],
  title: "MQTT Engine module advisory for Inductive Automation Ignition",
  summary: "Update affected Cirrus Link MQTT Engine modules per official CISA guidance.",
  official_url: "https://www.cisa.gov/news-events/ics-advisories/icsa-26-344-01",
  published_at: "2026-12-10T12:00:00.000Z",
};

beforeEach(() => {
  clearBulletinCache();
});

describe("sanitizeHttpsUrl", () => {
  test("accepts valid https URLs and rejects http, javascript, and malformed links", () => {
    expect(
      sanitizeHttpsUrl("https://www.cisa.gov/news-events/ics-advisories/icsa-26-344-01")
    ).toBe("https://www.cisa.gov/news-events/ics-advisories/icsa-26-344-01");
    expect(sanitizeHttpsUrl("http://www.cisa.gov/advisory")).toBeNull();
    expect(sanitizeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpsUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeHttpsUrl("https://evil.test/foo bar")).toBeNull();
    expect(sanitizeHttpsUrl("https://www.cisa.gov@evil.test/advisory")).toBeNull();
    expect(sanitizeHttpsUrl("https://user:pass@www.cisa.gov/advisory")).toBeNull();
    expect(sanitizeHttpsUrl("")).toBeNull();
    expect(sanitizeHttpsUrl(null)).toBeNull();
  });
});

describe("normalizeBulletinRow", () => {
  test("normalizes snake_case Postgres rows and drops non-https or invalid advisory types", () => {
    const ok = normalizeBulletinRow(SAMPLE_PG_ROW);
    expect(ok).not.toBeNull();
    expect(ok?.bulletinId).toBe(SAMPLE_PG_ROW.bulletin_id);
    expect(ok?.officialUrl).toBe(SAMPLE_PG_ROW.official_url);
    expect(ok?.matchedSlugs).toEqual(["inductive-automation-ignition"]);

    expect(
      normalizeBulletinRow({ ...SAMPLE_PG_ROW, official_url: "http://insecure.example.com" })
    ).toBeNull();
    expect(
      normalizeBulletinRow({ ...SAMPLE_PG_ROW, advisory_type: "marketing_blog" })
    ).toBeNull();
  });
});

describe("getOemBulletinsForSlug", () => {
  test("caches query results for 15 minutes and refreshes after TTL expires", async () => {
    let calls = 0;
    let clock = 1_700_000_000_000;
    const queryFn = async () => {
      calls += 1;
      return [SAMPLE_PG_ROW];
    };

    const first = await getOemBulletinsForSlug("inductive-automation-ignition", {
      queryFn,
      nowMs: () => clock,
    });
    expect(first).toHaveLength(1);
    expect(calls).toBe(1);

    // Within 15-minute TTL -> served from cache without hitting DB again
    clock += DEFAULT_BULLETIN_TTL_MS - 1_000;
    const second = await getOemBulletinsForSlug("inductive-automation-ignition", {
      queryFn,
      nowMs: () => clock,
    });
    expect(second).toHaveLength(1);
    expect(calls).toBe(1);

    // Returned copy cannot mutate cache state
    second[0].matchedSlugs.push("mutated-slug");
    const third = await getOemBulletinsForSlug("inductive-automation-ignition", {
      queryFn,
      nowMs: () => clock,
    });
    expect(third[0].matchedSlugs).toEqual(["inductive-automation-ignition"]);

    // After TTL expiry -> re-queries DB
    clock += 2_000;
    await getOemBulletinsForSlug("inductive-automation-ignition", {
      queryFn,
      nowMs: () => clock,
    });
    expect(calls).toBe(2);
  });

  test("fails open on Postgres 42P01 (missing table) and recovers after negative-cache window", async () => {
    let calls = 0;
    let clock = 1_700_000_000_000;
    let tableReady = false;
    const queryFn = async () => {
      calls += 1;
      if (!tableReady) {
        throw Object.assign(new Error('relation "oem_bulletins" does not exist'), {
          code: "42P01",
        });
      }
      return [SAMPLE_PG_ROW];
    };

    const miss = await getOemBulletinsForSlug("siemens-s7-1200", {
      queryFn,
      nowMs: () => clock,
    });
    expect(miss).toEqual([]);
    expect(calls).toBe(1);

    // Negative cache shields NeonDB while migration is rolling out
    tableReady = true;
    clock += NEGATIVE_CACHE_TTL_MS - 1_000;
    expect(
      await getOemBulletinsForSlug("siemens-s7-1200", { queryFn, nowMs: () => clock })
    ).toEqual([]);
    expect(calls).toBe(1);

    // Once negative cache expires, live rows flow automatically
    clock += 2_000;
    const recovered = await getOemBulletinsForSlug("siemens-s7-1200", {
      queryFn,
      nowMs: () => clock,
    });
    expect(recovered).toHaveLength(1);
    expect(calls).toBe(2);
  });

  test("fails open without throwing when NEON_DATABASE_URL is unset or slug is invalid", async () => {
    expect(
      await getOemBulletinsForSlug("siemens-s7-1200", { databaseUrl: "" })
    ).toEqual([]);
    expect(
      await getOemBulletinsForSlug("../etc/passwd", {
        queryFn: async () => {
          throw new Error("should not query invalid slug");
        },
      })
    ).toEqual([]);
  });

  test("bounds in-memory cache size to MAX_BULLETIN_CACHE_ENTRIES", async () => {
    const queryFn = async () => [SAMPLE_PG_ROW];
    for (let i = 0; i < MAX_BULLETIN_CACHE_ENTRIES + 25; i += 1) {
      await getOemBulletinsForSlug(`drive-model-${i}`, { queryFn });
    }
    expect(getBulletinCacheSize()).toBe(MAX_BULLETIN_CACHE_ENTRIES);
  });
});

describe("latestBulletinDate", () => {
  test("returns the newer UTC YYYY-MM-DD across static fallback and active bulletins", () => {
    expect(
      latestBulletinDate(
        [{ publishedAt: "2026-12-10T12:00:00.000Z" }],
        "2026-11-01"
      )
    ).toBe("2026-12-10");
    expect(
      latestBulletinDate(
        [{ publishedAt: "2025-10-14T00:00:00.000Z" }],
        "2026-12-11"
      )
    ).toBe("2026-12-11");
  });
});

describe("renderBulletinBannerHtml", () => {
  test("returns empty string when empty or when all URLs fail https validation", () => {
    expect(renderBulletinBannerHtml([], "Siemens S7-1200")).toBe("");
    const bad: OemBulletin = {
      bulletinId: "bad-1",
      sourceFeed: "cisa_ics",
      externalId: "x",
      advisoryType: "security_advisory",
      severity: "high",
      manufacturer: "Siemens",
      matchedSlugs: ["siemens-s7-1200"],
      title: "Bad link test",
      summary: "Should be dropped",
      officialUrl: "javascript:alert(1)",
      publishedAt: "2026-12-10T00:00:00.000Z",
    };
    expect(renderBulletinBannerHtml([bad], "Siemens S7-1200")).toBe("");
  });

  test("escapes HTML/XSS payloads, emits update_advisory_only policy and CTA tracking", () => {
    const xssItem: OemBulletin = {
      bulletinId: "xss-1",
      sourceFeed: "cpsc_industrial",
      externalId: "99999",
      advisoryType: "recall",
      severity: "critical",
      manufacturer: "Square D",
      matchedSlugs: ["schneider-altivar-atv320"],
      title: 'Thermal trip recall <script>alert("xss")</script>',
      summary: 'Inspect panel <img src=x onerror=alert(1)> per notice.',
      officialUrl: "https://www.cpsc.gov/Recalls/2026/example-breaker-recall",
      publishedAt: "2026-12-10T00:00:00.000Z",
    };

    const html = renderBulletinBannerHtml([xssItem], 'Square D <"Panel">');
    expect(html).toContain("LIVE OEM RECALL / CRITICAL ADVISORY");
    expect(html).toContain('data-advisory-policy="update_advisory_only"');
    expect(html).toContain('data-cta="bulletin_link_clicked"');
    expect(html).toContain("U.S. CPSC Recalls");
    expect(html).toContain("https://www.cpsc.gov/Recalls/2026/example-breaker-recall");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
  });

  test("handles prototype keys like toString/constructor safely without throwing", () => {
    const protoItem = {
      bulletinId: "proto-1",
      sourceFeed: "toString",
      externalId: "x",
      advisoryType: "constructor",
      severity: "info",
      manufacturer: "Siemens",
      matchedSlugs: ["siemens-s7-1200"],
      title: "Prototype key safety test",
      summary: "Summary text.",
      officialUrl: "https://cert-portal.siemens.com/productcert/html/ssa-1.html",
      publishedAt: "2026-12-10T00:00:00.000Z",
    } as unknown as OemBulletin;

    const html = renderBulletinBannerHtml([protoItem], "Siemens S7-1200");
    expect(html).toContain("SECURITY ADVISORY");
    expect(html).toContain("toString");
  });
});
