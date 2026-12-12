import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearHubBulletinCache,
  DEFAULT_HUB_BULLETIN_TTL_MS,
  formatBulletinWarningCard,
  getHubBulletinCacheSize,
  HUB_BULLETIN_POLICY,
  lookupOemBulletinsForSlug,
  MAX_HUB_BULLETIN_CACHE_ENTRIES,
  NEGATIVE_HUB_BULLETIN_TTL_MS,
  sanitizeHubBulletinUrl,
  type HubOemBulletin,
} from "../oem-bulletins";

const SIEMENS_ROW = {
  bulletin_id: "0ba025de480eddb7671337aab2c37c44",
  source_feed: "siemens_cert",
  external_id: "https://cert-portal.siemens.com/productcert/html/ssa-625789.html",
  advisory_type: "firmware_advisory",
  severity: "high",
  manufacturer: "Siemens",
  matched_slugs: ["siemens-s7-1200"],
  title: "SSA-625789: Multiple Vulnerabilities in SIMATIC S7-1200 CPU V1/V2",
  summary: "Update affected SIMATIC S7-1200 firmware per Siemens ProductCERT.",
  official_url: "https://cert-portal.siemens.com/productcert/html/ssa-625789.html",
  published_at: "2025-10-14T00:00:00.000Z",
};

beforeEach(() => {
  clearHubBulletinCache();
});

describe("mira-hub OEM bulletins capability", () => {
  it("enforces strict https-only URLs", () => {
    expect(
      sanitizeHubBulletinUrl(
        "https://cert-portal.siemens.com/productcert/html/ssa-625789.html"
      )
    ).toBe("https://cert-portal.siemens.com/productcert/html/ssa-625789.html");
    expect(sanitizeHubBulletinUrl("http://cert-portal.siemens.com/ssa")).toBeNull();
    expect(sanitizeHubBulletinUrl("https://cert-portal.siemens.com@evil.test/ssa")).toBeNull();
    expect(sanitizeHubBulletinUrl("javascript:alert(1)")).toBeNull();
  });

  it("caches active bulletins for 15 minutes and refreshes after TTL", async () => {
    let clock = 1_750_000_000_000;
    const queryFn = vi.fn(async () => [SIEMENS_ROW]);

    const first = await lookupOemBulletinsForSlug("siemens-s7-1200", {
      queryFn,
      nowMs: () => clock,
    });
    expect(first).toHaveLength(1);
    expect(first[0].bulletinId).toBe(SIEMENS_ROW.bulletin_id);
    expect(queryFn).toHaveBeenCalledTimes(1);

    clock += DEFAULT_HUB_BULLETIN_TTL_MS - 500;
    await lookupOemBulletinsForSlug("siemens-s7-1200", {
      queryFn,
      nowMs: () => clock,
    });
    expect(queryFn).toHaveBeenCalledTimes(1);

    clock += 1_000;
    await lookupOemBulletinsForSlug("siemens-s7-1200", {
      queryFn,
      nowMs: () => clock,
    });
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it("fails open on Postgres 42P01 (table missing) and recovers after negative-cache window", async () => {
    let clock = 1_750_000_000_000;
    let migrated = false;
    const queryFn = vi.fn(async () => {
      if (!migrated) {
        throw Object.assign(new Error('relation "oem_bulletins" does not exist'), {
          code: "42P01",
        });
      }
      return [SIEMENS_ROW];
    });

    expect(
      await lookupOemBulletinsForSlug("siemens-s7-1200", {
        queryFn,
        nowMs: () => clock,
      })
    ).toEqual([]);
    expect(queryFn).toHaveBeenCalledTimes(1);

    migrated = true;
    clock += NEGATIVE_HUB_BULLETIN_TTL_MS - 500;
    expect(
      await lookupOemBulletinsForSlug("siemens-s7-1200", {
        queryFn,
        nowMs: () => clock,
      })
    ).toEqual([]);
    expect(queryFn).toHaveBeenCalledTimes(1);

    clock += 1_000;
    const recovered = await lookupOemBulletinsForSlug("siemens-s7-1200", {
      queryFn,
      nowMs: () => clock,
    });
    expect(recovered).toHaveLength(1);
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it("fails open when NEON_DATABASE_URL is absent or slug is malformed", async () => {
    expect(
      await lookupOemBulletinsForSlug("siemens-s7-1200", {
        hasDatabaseUrl: false,
      })
    ).toEqual([]);

    const queryFn = vi.fn(async () => [SIEMENS_ROW]);
    expect(
      await lookupOemBulletinsForSlug("bad slug; DROP TABLE oem_bulletins;", {
        queryFn,
      })
    ).toEqual([]);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it("bounds cache entries to prevent unbounded memory growth", async () => {
    const queryFn = vi.fn(async () => [SIEMENS_ROW]);
    for (let i = 0; i < MAX_HUB_BULLETIN_CACHE_ENTRIES + 10; i += 1) {
      await lookupOemBulletinsForSlug(`equipment-slug-${i}`, { queryFn });
    }
    expect(getHubBulletinCacheSize()).toBe(MAX_HUB_BULLETIN_CACHE_ENTRIES);
  });

  it("formats a structured update_advisory_only warning card and filters unsafe URLs", () => {
    const validRecall: HubOemBulletin = {
      bulletinId: "recall-1",
      sourceFeed: "cpsc_industrial",
      externalId: "26-101",
      advisoryType: "recall",
      severity: "critical",
      manufacturer: "Square D",
      matchedSlugs: ["schneider-altivar-atv320"],
      title: "Square D Breaker Recall [Thermal Hazard](https://evil.example)",
      summary: "Check date code on breaker label per official CPSC recall notice.",
      officialUrl: "https://www.cpsc.gov/Recalls/2026/square-d-example",
      publishedAt: "2026-12-01T00:00:00.000Z",
    };
    const invalidLink: HubOemBulletin = {
      ...validRecall,
      bulletinId: "bad-url",
      officialUrl: "javascript:alert(1)",
    };

    expect(formatBulletinWarningCard([], "Siemens S7-1200")).toBeNull();
    expect(formatBulletinWarningCard([invalidLink], "Siemens S7-1200")).toBeNull();

    const card = formatBulletinWarningCard(
      [validRecall, invalidLink],
      "Square D Panel"
    );
    expect(card).not.toBeNull();
    expect(card?.advisoryOnly).toBe(true);
    expect(card?.policy).toBe(HUB_BULLETIN_POLICY);
    expect(card?.severity).toBe("critical");
    expect(card?.items).toHaveLength(1);
    expect(card?.markdown).toContain("update_advisory_only");
    expect(card?.markdown).toContain("https://www.cpsc.gov/Recalls/2026/square-d-example");
    // Injected markdown link brackets/parens inside title must be escaped
    expect(card?.markdown).toContain("\\[Thermal Hazard\\]\\(https://evil.example\\)");
  });

  it("blocks Markdown URL paren breakout, autolink injection, and newline blockquote breakout", () => {
    const hostile: HubOemBulletin = {
      bulletinId: "md-1",
      sourceFeed: "cisa_ics",
      externalId: "x",
      advisoryType: "security_advisory",
      severity: "high",
      manufacturer: "Siemens",
      matchedSlugs: ["siemens-s7-1200"],
      title: "Line 1\n# Injected Heading\n> fake quote",
      summary: "Summary",
      officialUrl: "https://www.cisa.gov/advisory)![tracker](https://evil.test/x",
      publishedAt: "2026-12-10T00:00:00.000Z",
    };

    const card = formatBulletinWarningCard(
      [hostile],
      "Drive <https://evil.test>"
    );
    expect(card).not.toBeNull();
    // Autolink angle brackets in headline must be escaped
    expect(card?.markdown).toContain("\\<https://evil.test\\>");
    expect(card?.markdown).not.toContain("<https://evil.test>");
    // URL parentheses must be percent-encoded so link cannot break out into an image/link
    expect(card?.markdown).toContain("%29![tracker]%28");
    expect(card?.markdown).not.toContain(")![tracker](");
    // Title newlines must be collapsed to a single line inside the blockquote
    expect(card?.markdown.split("\n")).toHaveLength(3);
  });
});
