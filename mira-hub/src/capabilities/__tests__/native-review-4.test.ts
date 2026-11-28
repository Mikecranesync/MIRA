// #6030 native review 4 (verdict 7242291894): regression tests written red before each fix.
// F6 is closed by one fail-safe rule: a table row reaches the model only together with its table's
// complete notes, on every path (matched rows, the no-match fallback, headingless chunks). A row
// whose notes cannot be kept with it is held, and the model is told rows were held.
import { describe, expect, it } from "vitest";
import { extractQuestionTerms, isTableHeavy, smartTruncate } from "@/capabilities/context-selection";
import { extractPageReferences } from "@/capabilities/referenced-pages";
import { checkAnswerHygiene } from "@/capabilities/answer-hygiene";

const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
const row = (code: string, text: string) => `| ${code} | ${pad(text, 70)} |`;
const RESTRICTION = "Model B only: F081 applies to frame B drives.";

function faultRows(): string[] {
  const out = ["| Code | Meaning |", "| --- | --- |"];
  for (let n = 1; n <= 60; n++) out.push(row(`F${String(n).padStart(3, "0")}`, `Generic condition ${n}; check wiring and parameters`));
  out.push(row("F081", "Comm loss on the option port; check the adapter"));
  return out;
}
/** Every table row in `out` must be accompanied by the restriction that scopes its table. */
const rowsShownOnlyWithRestriction = (out: string, restriction: string) => {
  const shownRows = out.split("\n").filter((l) => /^\| F\d{3} \|/.test(l));
  return shownRows.length === 0 || out.includes(restriction);
};

describe("F6 HIGH: fail-safe rule — no table row without its notes, on every path", () => {
  it("a headingless chunk (enclosing heading outside the chunk) keeps the Applicability heading with the matched row", () => {
    const text = [...faultRows(), "", "### Applicability", RESTRICTION].join("\n");
    expect(isTableHeavy(text)).toBe(true);
    expect(text.length).toBeGreaterThan(2400);
    const out = smartTruncate(text, extractQuestionTerms("What does F081 mean?"));
    expect(out).toContain("| F081 |");
    expect(out).toContain(RESTRICTION);
  });

  it("a prose question with no lookup term does not fall back to a prefix that shows rows without their restriction", () => {
    const text = ["## Fault codes", ...faultRows(), "", "### Applicability", RESTRICTION].join("\n");
    const terms = extractQuestionTerms("Why does the adapter keep losing communication?");
    expect(terms.exact.size + terms.symptoms.size).toBe(0); // precondition: the no-match path
    const out = smartTruncate(text, terms);
    expect(out.length).toBeLessThanOrEqual(2401);
    expect(out).toMatch(/^\| F001 \|/m); // rows still reach the model, in document order ...
    expect(out).toContain(RESTRICTION); // ... with their restriction
    expect(rowsShownOnlyWithRestriction(out, RESTRICTION)).toBe(true);
  });

  it("the same holds with no question at all, and for a headingless plain-paragraph note", () => {
    const text = [...faultRows(), RESTRICTION].join("\n");
    const out = smartTruncate(text);
    expect(out).toContain(RESTRICTION);
    expect(rowsShownOnlyWithRestriction(out, RESTRICTION)).toBe(true);
  });

  it("a mixed passage (not table-heavy) with no match does not cut a table off from its note", () => {
    const prose = Array.from({ length: 30 }, (_, n) => `General handling note ${n}: keep the enclosure closed during operation and follow site rules.`);
    const table = ["| Code | Meaning |", "| --- | --- |", row("F081", "Comm loss on the option port; check the adapter"), row("F082", "Heatsink overtemperature")];
    const text = [...prose.slice(0, 10), "Handling summary: read the table below before servicing.", "", ...table, RESTRICTION, "", ...prose.slice(10)].join("\n");
    expect(isTableHeavy(text)).toBe(false);
    const cut = text.indexOf(RESTRICTION);
    expect(cut).toBeLessThan(1200);
    expect(cut + RESTRICTION.length).toBeGreaterThan(1200); // precondition: the prefix cuts the note off
    const out = smartTruncate(text, extractQuestionTerms("How do I keep the enclosure safe?"));
    expect(out.length).toBeLessThanOrEqual(1201);
    expect(rowsShownOnlyWithRestriction(out, RESTRICTION)).toBe(true);
  });

  it("when no row fits beside a very long restriction, the rows are held and the model is told so", () => {
    const longNote = `Model B only. ${"This table applies to frame B drives built after 2019 with option card C. ".repeat(40)}`;
    const text = ["## Fault codes", ...faultRows(), longNote].join("\n");
    const out = smartTruncate(text, extractQuestionTerms("Why does the adapter keep losing communication?"));
    expect(out).not.toMatch(/^\| F\d{3} \|/m);
    expect(out).toMatch(/rows not shown/);
    expect(out.length).toBeLessThanOrEqual(2401);
  });

  it("control: a table with no notes still keeps its prefix rows on the no-match path", () => {
    const text = ["## Fault codes", ...faultRows()].join("\n");
    const out = smartTruncate(text, extractQuestionTerms("Why does the adapter keep losing communication?"));
    expect(out).toMatch(/^\| F001 \|/m);
    expect(out).not.toMatch(/rows not shown/);
  });

  it("control: a sibling section below a table under its own heading level is still not pulled in", () => {
    const text = ["## Fault codes", ...faultRows(), "", "## Wiring", "Terminal 07 is the common."].join("\n");
    const out = smartTruncate(text, extractQuestionTerms("What does F081 mean?"));
    expect(out).toContain("| F081 |");
    expect(out).not.toContain("Terminal 07 is the common.");
  });
});

describe("F4 MEDIUM: an oversized first variant does not let a neighbour crowd out a requested code", () => {
  it("F081 and F082 both get a complete row when the first F082 variant cannot fit", () => {
    const rows = ["| Code | Meaning |", "| --- | --- |"];
    rows.push(`| F081 | ${pad("Comm loss on the option port", 90)} |`);
    rows.push(`| F083 | ${pad("Optional neighbour with a very long description", 2060)} |`);
    rows.push(`| F082 | ${pad("Variant 1: heatsink overtemperature (oversized)", 2600)} |`);
    for (let v = 2; v <= 6; v++) rows.push(`| F082 | ${pad(`Variant ${v}: heatsink overtemperature`, 90)} |`);
    const text = rows.join("\n");
    expect(isTableHeavy(text)).toBe(true);
    const out = smartTruncate(text, extractQuestionTerms("What do F081 and F082 mean?"));
    expect(out).toContain("| F081 |");
    expect(out).toMatch(/\| F082 \| Variant [2-6]:/);
  });
});

describe("F14 MEDIUM: a long incidental symptom row cannot displace the prose answer", () => {
  it("keeps the opening diagnostic sentence beside a 930-character red trim entry", () => {
    const prose = [
      "Flashing red LED: the drive detected an internal fault; cycle power and check the DC bus.",
      ...Array.from({ length: 14 }, (_, n) => `General handling note ${n}: keep the enclosure closed during operation and follow site rules.`),
    ];
    const text = [...prose, "", "## Enclosure colours", "| Part | Colour |", "| --- | --- |", `| Trim | ${pad("Red anodised trim strip", 930)} |`, "| Body | Gray |"].join("\n");
    expect(isTableHeavy(text)).toBe(false);
    const out = smartTruncate(text, extractQuestionTerms("What does a flashing red LED mean?"));
    expect(out).toContain("internal fault");
    expect(out.length).toBeLessThanOrEqual(1201);
  });
});

describe("F15 MEDIUM: corrective-action labels in ordinary Markdown structure are answer content", () => {
  it.each([
    ["a standalone heading with the cited action on the next line", "### Correction:\nInspect the disconnected cable for wear [1]."],
    ["a bold label alone on its line, blank line, cited paragraph", "**Correction:**\n\nReplace the cooling fan [2]."],
    ["a numbered corrective-action item", "1. Correction: replace the fan [2].\n2. Check the heatsink [2]."],
  ])("%s passes", (_n, text) => {
    expect(checkAnswerHygiene(text, { question: "How do I fix F082?" })).toEqual({ ok: true });
  });
  it.each([
    "### Correction:\nI was wrong above, the value is 5 A [1].",
    "1. Correction: I made a mistake earlier [1].",
    "correction: F081 is Type 2.",
    "Correction: I made a mistake above. The value is 5 A.",
  ])("control: self-edit or uncited %j is still withheld", (text) => {
    expect(checkAnswerHygiene(text, { question: "What is the limit?" }).ok).toBe(false);
  });
});

describe("F3 MEDIUM: each reference item is read whole; spaced ranges never yield their first page", () => {
  it.each(["See page 12 – 34.", "See page 12 - 34.", "See page 12 —34.", "See page 12– 34."])("%s yields no page", (s) => {
    expect(extractPageReferences(s).labels).toEqual([]);
  });
  it("a list keeps its valid standalone items and drops the unsupported one", () => {
    expect(extractPageReferences("See pages 3 and 12–34.").labels).toEqual(["3"]);
    expect(extractPageReferences("See pages 3, 12 – 34 and 40.").labels).toEqual(["3", "40"]);
  });
  it("controls: standalone pages, ASCII chapter labels, lists and coordinated pages still resolve", () => {
    expect(extractPageReferences("See page 12.").labels).toEqual(["12"]);
    expect(extractPageReferences("See page 12-34.").labels).toEqual(["12-34"]);
    expect(extractPageReferences("See pages 3 and 5.").labels).toEqual(["3", "5"]);
    expect(extractPageReferences("see page 15 for specs and page 20 for wiring").labels).toEqual(["15", "20"]);
    expect(extractPageReferences("See page 17A or page 17.5.").labels).toEqual([]);
  });
});
