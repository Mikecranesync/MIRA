import { describe, expect, mock, test } from "bun:test";
import { createOemBulletinsCache } from "./oem-bulletins-cache";

const row = {
  title: "Manufacturer advisory",
  official_url: "https://example.test/advisory",
  severity: "high" as const,
  published_at: new Date("2026-12-01T00:00:00Z"),
  source_feed: "test:official",
  external_id: "A-1",
  summary: "unpublished source text",
};

describe("web bulletin cache", () => {
  test.each([Object.assign(new Error("missing migration"), { code: "42P01" }), new Error("offline")])(
    "fails open and retries after fifteen minutes",
    async (error) => {
      let now = 0;
      const read = mock(async () => {
        if (now === 0) throw error;
        return [row];
      });
      const get = createOemBulletinsCache(read, () => now);
      const slug = "powerflex-525";
      expect(await Promise.all([get(slug), get(slug)])).toEqual([[], []]);
      now = 899_999;
      expect(await get(slug)).toEqual([]);
      expect(read).toHaveBeenCalledTimes(1);
      now = 900_000;
      const items = await get(slug);
      expect(items).toEqual([{
        title: row.title, official_url: row.official_url, published_at: row.published_at.toISOString(),
        severity: row.severity, source_feed: row.source_feed, external_id: row.external_id,
      }]);
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  test("keys by exact slug and drops invalid advisory links", async () => {
    const read = mock(async (slug: string) => slug === "powerflex-525"
      ? [row, { ...row, official_url: "javascript:alert(1)" }]
      : []);
    const get = createOemBulletinsCache(read);
    expect(await get("powerflex-525")).toHaveLength(1);
    expect(await get("powerflex-523")).toEqual([]);
    expect(await get("POWERFLEX 525")).toEqual([]);
    expect(read.mock.calls).toEqual([["powerflex-525"], ["powerflex-523"]]);
  });
});
