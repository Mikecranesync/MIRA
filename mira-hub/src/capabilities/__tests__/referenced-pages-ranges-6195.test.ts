// #6195 (from #6030 native review 5, F3): a spaced compound label ("12 - A") or a word range
// ("12 to 34") is read WHOLE, so it never yields its first page as a standalone reference. A dash
// that starts a NEW clause ("12 - check wiring", "12 — the drive must be off") still resolves 12.
import { describe, expect, it } from "vitest";
import { extractPageReferences } from "@/capabilities/referenced-pages";

const labels = (s: string) => extractPageReferences(s).labels;

describe("#6195: compound labels and word ranges never read as their first page", () => {
  it.each([
    "See page 12 - A.",
    "See page 12 – A.",
    "See page 12 to 34.",
    "See page 12 through 34.",
    "See page 12 thru 34.",
    "See page 12 TO 34.",
    "See pp. 12 to 34.",
    "See page 12 - B.",
  ])("%s yields no page", (s) => {
    expect(labels(s)).toEqual([]);
  });

  it("a list keeps the valid target after a word range", () => {
    expect(labels("See pages 12 to 34 and 45.")).toEqual(["45"]);
    expect(labels("See pages 3, 12 to 34 and 45.")).toEqual(["3", "45"]);
    expect(labels("See pages 12 - A and 45.")).toEqual(["45"]);
  });

  it("a coordinated 'and page N' after a range is kept", () => {
    expect(labels("See page 12 to 34 and page 45.")).toEqual(["45"]);
  });
});

describe("#6195 controls: a dash that starts a new clause still resolves the page", () => {
  it.each([
    ["See page 12.", ["12"]],
    ["See page 12 — the drive must be off.", ["12"]],
    ["See page 12 - check wiring.", ["12"]],
    ["See page 12 - A new fuse is needed.", ["12"]],
    ["See page 12 - a typo here.", ["12"]],
    ["See page 12 to wire the drive.", ["12"]],
    ["See pages 12 and 45.", ["12", "45"]],
    ["See page 2-15.", ["2-15"]],
  ])("%s", (s, want) => {
    expect(labels(s)).toEqual(want);
  });
});
