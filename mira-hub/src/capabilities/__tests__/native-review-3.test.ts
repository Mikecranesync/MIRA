// #6030 native review 3 (verdict 7241549271): regression tests written red before each fix.
import { afterEach, describe, expect, it, vi } from "vitest";

const verifierSpy = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("@/capabilities/claim-verifier", async (orig) => {
  const actual = await orig<typeof import("@/capabilities/claim-verifier")>();
  return {
    ...actual,
    verifyAnswer: (...args: Parameters<typeof actual.verifyAnswer>) => {
      verifierSpy.calls.push(args[0]);
      return actual.verifyAnswer(...args);
    },
  };
});

import { extractQuestionTerms, isTableHeavy, modelVisibleContent, smartTruncate } from "@/capabilities/context-selection";
import { extractPageReferences } from "@/capabilities/referenced-pages";
import { checkAnswerHygiene } from "@/capabilities/answer-hygiene";
import { shadowVerifyCitedTurnResult } from "@/capabilities/claim-verifier-shadow";

/** main's notebook truncation, written out literally (lib/manual-rag.ts before #6030). */
const mainTruncate = (t: string) => (t.length > 1200 ? `${t.slice(0, 1200)}…` : t);
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
const row = (code: string, text: string) => `| ${code} | ${pad(text, 70)} |`;

function faultTable(): string[] {
  const out = ["| Code | Meaning |", "| --- | --- |"];
  for (let n = 1; n <= 60; n++) {
    const code = `F${String(n).padStart(3, "0")}`;
    out.push(row(code, `Generic condition ${n}; check wiring and parameters`));
  }
  out.push(row("F081", "Comm loss on the option port; check the adapter"));
  return out;
}

describe("F6 HIGH: a selected row never reaches the model without its model restriction", () => {
  it("keeps an Applicability subheading below the table with the selected row", () => {
    const text = ["## Fault codes", ...faultTable(), "", "### Applicability", "Model B only: F081 applies to frame B drives."].join("\n");
    expect(isTableHeavy(text)).toBe(true);
    expect(text.length).toBeGreaterThan(2400);
    const out = smartTruncate(text, extractQuestionTerms("What does F081 mean?"));
    expect(out).toContain("| F081 |");
    expect(out).toContain("Model B only");
  });

  // native review 5 (Mike: "Simpler rule, last try"): every non-row line is kept verbatim, so a sibling
  // section stays in the excerpt AFTER the row, under its own heading; it is never read as the row's scope.
  it("control: a sibling section at the table's own level stays below the row, under its own heading", () => {
    const text = ["## Fault codes", ...faultTable(), "", "## Wiring", "Terminal 07 is the common."].join("\n");
    const out = smartTruncate(text, extractQuestionTerms("What does F081 mean?"));
    expect(out).toContain("| F081 |");
    expect(out.indexOf("## Fault codes")).toBeLessThan(out.indexOf("| F081 |"));
    expect(out.indexOf("| F081 |")).toBeLessThan(out.indexOf("## Wiring"));
  });

  // native review 5: a note too long to keep beside the row means the live app's truncation, exactly.
  it("when the symptom row's note cannot fit, the excerpt is exactly main's truncation", () => {
    const rows = ["| Indicator | Meaning |", "| --- | --- |", row("Solid yellow", "Drive is in a warning state")];
    for (let n = 1; n <= 30; n++) rows.push(row(`State ${n}`, `Status ${n} of the drive`));
    const note = `Series C only. ${"This indication applies to Series C firmware 3 and later. ".repeat(50)}`;
    const text = ["## Status indicators", ...rows, note].join("\n");
    expect(isTableHeavy(text)).toBe(true);
    expect(smartTruncate(text, extractQuestionTerms("What does solid yellow mean?"))).toBe(mainTruncate(text));
  });
});

describe("F4 MEDIUM: every requested fault code keeps a complete row", () => {
  it("F081 once and F082 in six variants both appear before any optional neighbour", () => {
    const long = (s: string) => pad(s, 560);
    const rows = ["| Code | Meaning |", "| --- | --- |"];
    // F082's variants sit far from F081, so no F082 row is F081's neighbour (the neighbours F080/F083 are optional).
    for (let v = 1; v <= 6; v++) rows.push(`| F082 | ${long(`Variant ${v}: heatsink overtemperature`)} |`);
    for (let n = 70; n <= 80; n++) rows.push(`| F0${n} | ${long(`Generic condition ${n}`)} |`);
    rows.push(`| F081 | ${long("Comm loss on the option port")} |`);
    for (let n = 83; n <= 85; n++) rows.push(`| F0${n} | ${long(`Generic condition ${n}`)} |`);
    const text = rows.join("\n");
    const out = smartTruncate(text, extractQuestionTerms("What do F081 and F082 mean?"));
    expect(out).toContain("| F081 |");
    expect(out).toContain("| F082 |");
  });
});

describe("F14 MEDIUM: an incidental table match does not replace the prose that answers", () => {
  it("keeps the diagnostic sentence alongside an enclosure-colour row matched only by 'red'", () => {
    const prose = [
      "Flashing red LED: the drive detected an internal fault; cycle power and check the DC bus.",
      ...Array.from({ length: 14 }, (_, n) => `General handling note ${n}: keep the enclosure closed during operation and follow site rules.`),
    ];
    const text = [...prose, "", "## Enclosure colours", "| Part | Colour |", "| --- | --- |", "| Trim | Red |", "| Body | Gray |"].join("\n");
    expect(isTableHeavy(text)).toBe(false);
    expect(text.length).toBeGreaterThan(1200);
    const out = smartTruncate(text, extractQuestionTerms("What does a flashing red LED mean?"));
    expect(out).toContain("internal fault");
    expect(out.length).toBeLessThanOrEqual(1201);
  });
});

describe("F3 MEDIUM: a Unicode-dash compound page label is read whole or not at all", () => {
  it.each(["See page 12–34.", "See page 12‑34.", "See page 12−34.", "See pages 3 and 12–34."])("%s never yields page 12", (s) => {
    expect(extractPageReferences(s).labels).not.toContain("12");
  });
  it("control: a standalone page and an ASCII chapter label still resolve", () => {
    expect(extractPageReferences("See page 12.").labels).toEqual(["12"]);
    expect(extractPageReferences("See page 12-34.").labels).toEqual(["12-34"]);
  });
});

describe("F15 MEDIUM: a manual's Correction heading is not drafting residue", () => {
  it("passes a cited corrective-action answer headed Correction:", () => {
    expect(checkAnswerHygiene("**Correction:** Inspect the disconnected cable for wear [1].", { question: "How do I fix F081?" })).toEqual({ ok: true });
    expect(checkAnswerHygiene("Correction: replace the fan [2].", { question: "How do I fix F082?" })).toEqual({ ok: true });
  });
  it("control: a self-edit is still withheld", () => {
    for (const t of [
      "Correction: I made a mistake above. The value is 5 A.",
      "**Correction:** I was wrong earlier, the value is 5 A [1].",
      "The limit is 5 A [1]. correction: the limit is 6 A [1].",
      "Let me correct that: the value is 5 A.",
      "Rewrite: the drive trips.",
    ]) {
      expect(checkAnswerHygiene(t, { question: "What is the limit?" }).ok).toBe(false);
    }
  });
});

describe("F1 LOW: the shadow verifier receives only the evidence the model was shown", () => {
  afterEach(() => {
    delete process.env.NOTEBOOK_CLAIM_VERIFIER;
    verifierSpy.calls.length = 0;
  });
  it("drops a flattened duplicate whose prefix carries a value the selected row omits", () => {
    const lines = ["## Limits", "| Code | Limit |", "| --- | --- |", row("F001", "Trip at 77 A on the output stage")];
    for (let n = 2; n <= 60; n++) lines.push(row(`F${String(n).padStart(3, "0")}`, `Trip at ${n + 100} V on the bus`));
    lines.push(row("F081", "Trip after 5 s without the adapter"));
    const structured = lines.join("\n");
    const flat = structured.replace(/\n/g, " ");
    const q = "What is the F081 limit?";
    expect(modelVisibleContent(structured, q)).not.toContain("77 A");
    expect(modelVisibleContent(flat, q)).toContain("77 A");
    process.env.NOTEBOOK_CLAIM_VERIFIER = "shadow";
    const base = { sourceUrl: "https://m/a.pdf", sourcePage: 4, docId: "d1" };
    shadowVerifyCitedTurnResult({ question: q, answer: "F081 trips after 5 s [1].", citationIds: ["1"], chunks: [{ ...base, content: flat }, { ...base, content: structured }] });
    expect(verifierSpy.calls).toHaveLength(1);
    expect(JSON.stringify(verifierSpy.calls[0])).not.toContain("77 A");
    expect(JSON.stringify(verifierSpy.calls[0])).toContain("5 s");
  });
});
