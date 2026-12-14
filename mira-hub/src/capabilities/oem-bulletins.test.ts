import { describe, expect, test, vi } from "vitest";
import { createOemBulletinCards } from "./oem-bulletins";

const row = {
  title: "Manufacturer advisory",
  official_url: "https://example.test/advisory",
  published_at: new Date("2026-12-01T00:00:00Z"),
  severity: "critical" as const,
  summary: "unpublished source text",
};

describe("hub bulletin cards", () => {
  test.each([Object.assign(new Error("missing migration"), { code: "42P01" }), new Error("offline")])(
    "omits cards on DB failure and retries after fifteen minutes",
    async (error) => {
      let now = 0;
      const read = vi.fn(async () => {
        if (now === 0) throw error;
        return [row];
      });
      const get = createOemBulletinCards(read, () => now);
      const slug = "powerflex-525";
      expect(await Promise.all([get(slug), get(slug)])).toEqual([[], []]);
      now = 899_999;
      expect(await get(slug)).toEqual([]);
      expect(read).toHaveBeenCalledTimes(1);
      now = 900_000;
      expect(await get(slug)).toEqual([{
        label: "Active OEM Advisory / Recall",
        title: row.title,
        official_url: row.official_url,
        published_at: row.published_at.toISOString(),
        severity: row.severity,
      }]);
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  test("keys by exact slug and drops invalid advisory links", async () => {
    const read = vi.fn(async (slug: string) => slug === "powerflex-525"
      ? [row, { ...row, official_url: "http://example.test" }]
      : []);
    const get = createOemBulletinCards(read);
    expect(await get("powerflex-525")).toHaveLength(1);
    expect(await get("powerflex-523")).toEqual([]);
    expect(await get("POWERFLEX 525")).toEqual([]);
    expect(read.mock.calls).toEqual([["powerflex-525"], ["powerflex-523"]]);
  });
});
