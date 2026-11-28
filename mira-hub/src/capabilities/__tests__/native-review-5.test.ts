// #6030 native review 5 (verdict 7243921923), Mike's decision "Simpler rule, last try":
// a fault table is trimmed only when the whole rest of the chunk fits beside the kept rows; otherwise the
// chunk gets exactly the live app's truncation. "Never worse than live" is proven here by a grid checked
// against a checker written independently of context-selection.ts, plus R5's named scenarios.
import { describe, expect, it } from "vitest";
import { extractQuestionTerms, isTableHeavy, smartTruncate } from "@/capabilities/context-selection";

/** main's notebook truncation, written out literally (lib/manual-rag.ts before #6030). */
const mainTruncate = (t: string) => (t.length > 1200 ? `${t.slice(0, 1200)}…` : t);
const BUDGET = 2400;
const MARKER_RE = /^\[… (\d+) rows? omitted …\]$/;
const HELD_RE = /^\[… matching rows not shown: they do not fit the context budget …\]$/;
const RESTRICTION = "Only applies to Model B drives.";

const cells = (l: string) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const isPipe = (l: string) => /^\s*\|.+\|.+\|/.test(l);
const isSep = (l: string) => /^\s*\|[\s\-:]+(\|[\s\-:]+)+\|?\s*$/.test(l);

/** Index ranges of each pipe table, and which of its lines are data rows (value in cell 1, another cell). */
function tablesOf(lines: string[]): { start: number; end: number; data: Set<number> }[] {
  const out: { start: number; end: number; data: Set<number> }[] = [];
  for (let i = 0; i < lines.length; ) {
    if (!isPipe(lines[i])) { i++; continue; }
    const start = i;
    const data = new Set<number>();
    for (; i < lines.length && isPipe(lines[i]); i++) {
      const c = cells(lines[i]);
      const header = i + 1 < lines.length && isSep(lines[i + 1]);
      if (!isSep(lines[i]) && !header && c[0] !== "" && c.filter((x) => x !== "").length >= 2) data.add(i);
    }
    out.push({ start, end: i, data });
  }
  return out;
}

type Verdict = "whole" | "live" | "compacted";
/**
 * Fails the test unless `out` is the whole text, exactly main's truncation, or a compaction in which
 * (a) the kept lines are the original lines in order, (b) every dropped line is a data row of a table holding
 * a row that matches `match`, (c) every matching row wholly inside main's 1,200-character prefix is kept,
 * (d) each run of dropped rows is announced with its count, and (e) the excerpt is within the budget.
 */
function check(text: string, out: string, match: RegExp | null): Verdict {
  if (out === text) return "whole";
  if (out === mainTruncate(text)) return "live";
  expect(match).not.toBeNull(); // a compaction needs a lookup term
  const src = text.split("\n");
  const got = out.split("\n");
  expect(out.length).toBeLessThanOrEqual(BUDGET);
  const tables = tablesOf(src);
  const trimmable = new Set<number>();
  for (const t of tables) {
    let hit = false;
    for (const r of t.data) if (match!.test(src[r])) hit = true;
    if (hit) for (const r of t.data) trimmable.add(r);
  }
  let i = 0;
  let announced = 0; // rows the markers since the last kept line say were omitted
  const drop = (): void => {
    expect(trimmable.has(i), `dropped line ${i} is not a trimmable data row: ${src[i]}`).toBe(true);
    announced--;
    i++;
  };
  for (const g of got) {
    const m = MARKER_RE.exec(g);
    if (m) { announced += Number(m[1]); continue; }
    if (HELD_RE.test(g)) continue;
    while (i < src.length && src[i] !== g) drop();
    expect(i, `kept line not found in order: ${g}`).toBeLessThan(src.length);
    expect(announced, "every dropped run is announced with its exact count").toBe(0);
    i++;
  }
  while (i < src.length) drop();
  expect(announced).toBe(0);
  let at = 0;
  for (const l of src) {
    if (at + l.length <= 1200 && match!.test(l) && trimmable.has(src.indexOf(l))) expect(got).toContain(l);
    at += l.length + 1;
  }
  return "compacted";
}

const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
const rowLine = (code: string, text: string) => `| ${code} | ${pad(text, 60)} |`;
function faultTable(rows: number, target: string, targetText: string): string[] {
  const out = ["| Code | Meaning |", "| --- | --- |"];
  for (let n = 1; n <= rows; n++) out.push(rowLine(`E${String(n).padStart(3, "0")}`, `Generic condition ${n}; check wiring`));
  out.push(rowLine(target, targetText));
  return out;
}

describe("native review 5: never worse than live, over a grid of chunk shapes and questions", () => {
  const levels = { same: ["# Faults", "# Applicability"], deeper: ["# Faults", "### Applicability"], shallower: ["### Faults", "# Applicability"], none: [null, null] } as const;
  const positions = ["before", "between", "after"] as const;
  const questions: [string | undefined, RegExp | null][] = [
    ["What does F081 mean?", /\bF081\b/],
    ["What does solid red mean?", /solid red/i],
    ["Why is the conveyor slow?", null],
    [undefined, null],
  ];
  const cases: { name: string; text: string; q: string | undefined; match: RegExp | null }[] = [];
  for (const [lvl, [tableHead, noteHead]] of Object.entries(levels))
    for (const pos of positions)
      for (const two of [false, true])
        for (const mixed of [false, true])
          for (const rows of [8, 20, 32, 45, 70])
            for (const [q, match] of questions) {
              const note = [...(noteHead ? [noteHead] : []), RESTRICTION];
              const t1 = [...(tableHead ? [tableHead] : []), ...faultTable(rows, "F081", "Comm loss on the option port")];
              const t2 = two ? ["## Indicators", "| LED | Meaning |", "| --- | --- |", rowLine("Solid red", "Drive faulted"), rowLine("Solid green", "Running")] : [];
              const prose = mixed ? Array.from({ length: 12 }, (_, n) => `Handling note ${n}: keep the enclosure closed and follow site lockout rules.`) : [];
              const body =
                pos === "before" ? [...note, "", ...t1, "", ...t2]
                : pos === "between" ? [...t1, "", ...note, "", ...t2]
                : [...t1, "", ...t2, "", ...note];
              const text = [...prose, ...body].join("\n");
              cases.push({ name: `${lvl}/${pos}/${two ? 2 : 1}t/${mixed ? "mixed" : "heavy"}/${rows}/${q ?? "none"}`, text, q, match });
            }

  it(`checks all ${4 * 3 * 2 * 2 * 5 * 4} grid cases; the restriction is never separated from a shown F081 row unless main does so too`, () => {
    const tally = { whole: 0, live: 0, compacted: 0 };
    for (const c of cases) {
      const out = smartTruncate(c.text, c.q === undefined ? undefined : extractQuestionTerms(c.q));
      const v = check(c.text, out, c.match);
      tally[v]++;
      if (v === "compacted") expect(out, c.name).toContain(RESTRICTION);
    }
    expect(cases.length).toBe(960);
    // the grid exercises all three outcomes (a grid that never compacts proves nothing)
    expect(tally.compacted).toBeGreaterThan(20);
    expect(tally.live).toBeGreaterThan(20);
    expect(tally.whole).toBeGreaterThan(20);
  });
});

describe("native review 5 named scenarios", () => {
  it("F6 HIGH: a same-level # Applicability heading after # Faults stays with the F081 row", () => {
    const text = ["# Faults", ...faultTable(60, "F081", "Comm loss on the option port"), "", "# Applicability", RESTRICTION].join("\n");
    expect(text.length).toBeGreaterThan(BUDGET);
    const out = smartTruncate(text, extractQuestionTerms("What does F081 mean?"));
    expect(check(text, out, /\bF081\b/)).toBe("compacted");
    expect(out).toContain("| F081 |");
    expect(out.indexOf("| F081 |")).toBeLessThan(out.indexOf(RESTRICTION));
    // control: an unrelated sibling heading is kept too, below the row, under its own heading
    const sib = ["# Faults", ...faultTable(60, "F081", "Comm loss on the option port"), "", "# Wiring", "Terminal 07 is the common."].join("\n");
    const o2 = smartTruncate(sib, extractQuestionTerms("What does F081 mean?"));
    expect(o2.indexOf("| F081 |")).toBeLessThan(o2.indexOf("# Wiring"));
  });

  it("a group row inside the table ('| Model B | |') is never trimmed away from the rows below it", () => {
    const rows = faultTable(60, "F081", "Comm loss on the option port");
    rows.splice(40, 0, "| Model B only |  |");
    const text = ["# Faults", ...rows].join("\n");
    const out = smartTruncate(text, extractQuestionTerms("What does F081 mean?"));
    expect(check(text, out, /\bF081\b/)).toBe("compacted");
    expect(out.indexOf("| Model B only |  |")).toBeGreaterThan(-1);
    expect(out.indexOf("| Model B only |  |")).toBeLessThan(out.indexOf("| F081 |"));
  });

  it("F4: two long F081 variants do not crowd out F082 when one row of each fits", () => {
    const rows = ["| Code | Meaning |", "| --- | --- |"];
    for (let n = 1; n <= 40; n++) rows.push(rowLine(`E${String(n).padStart(3, "0")}`, `Generic condition ${n}`));
    rows.push(`| F081 | ${pad("Variant 1: comm loss", 800)} |`, `| F081 | ${pad("Variant 2: comm loss", 800)} |`);
    for (let v = 1; v <= 3; v++) rows.push(`| F082 | ${pad(`Variant ${v}: heatsink overtemperature`, 300)} |`);
    const text = ["# Faults", ...rows].join("\n");
    const out = smartTruncate(text, extractQuestionTerms("Compare F081 and F082"));
    expect(check(text, out, /\bF08[12]\b/)).toBe("compacted");
    expect(out).toMatch(/\| F081 \| Variant/);
    expect(out).toMatch(/\| F082 \| Variant/);
  });

  it("F14: a mostly-table passage keeps the diagnostic sentence above an incidental red trim row", () => {
    const prose = "Flashing red LED: the drive detected an encoder link fault; check the encoder cable.";
    const colours = ["## Cabinet colours", "| Part | Colour |", "| --- | --- |"];
    for (let n = 1; n <= 40; n++) colours.push(rowLine(`Panel ${n}`, "Gray"));
    colours.push(rowLine("Trim", "Red anodised trim strip"));
    const text = ["## LED codes", prose, "", ...colours].join("\n");
    expect(isTableHeavy(text)).toBe(true);
    expect(text.length).toBeGreaterThan(BUDGET);
    const out = smartTruncate(text, extractQuestionTerms("What does a flashing red LED mean?"));
    expect(["compacted", "live"]).toContain(check(text, out, /red/i));
    expect(out).toContain(prose);
  });

  it("a matching row the live app shows is never dropped by compaction: the chunk gets main's truncation instead", () => {
    const early = `| Solid red | ${pad("Drive faulted; read the fault log", 900)} |`;
    const rows = ["| Code | Meaning |", "| --- | --- |", early];
    for (let n = 1; n <= 30; n++) rows.push(rowLine(`E${String(n).padStart(3, "0")}`, `Generic condition ${n}`));
    rows.push(`| F081 | ${pad("Comm loss on the option port", 1500)} |`);
    const text = ["# Faults", ...rows].join("\n");
    expect(mainTruncate(text)).toContain(early); // precondition: live shows the early matching row whole
    const out = smartTruncate(text, extractQuestionTerms("What does F081 solid red mean?"));
    expect(out).toContain(early);
    expect(out).toBe(mainTruncate(text));
    // control: the same table asked only about F081 is compacted and shows F081
    const o2 = smartTruncate(text, extractQuestionTerms("What does F081 mean?"));
    expect(o2).toContain("| F081 |");
  });

  it("controls: a chunk that fits is returned whole; no lookup term means exactly main's truncation", () => {
    const small = ["# Faults", ...faultTable(5, "F081", "Comm loss")].join("\n");
    expect(smartTruncate(small, extractQuestionTerms("What does F081 mean?"))).toBe(small);
    const big = ["# Faults", ...faultTable(60, "F081", "Comm loss"), RESTRICTION].join("\n");
    expect(smartTruncate(big, extractQuestionTerms("Why is it slow?"))).toBe(mainTruncate(big));
  });
});
