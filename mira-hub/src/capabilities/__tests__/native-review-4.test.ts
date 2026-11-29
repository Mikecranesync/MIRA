// #6030 native review 4 (verdict 7242291894): regression tests written red before each fix.
// Kept here: the answer-hygiene (F15) and page-reference (F3) fixes. The table-row trimming this
// round also covered was taken out of #6030 and is tracked in its follow-up issue.
import { describe, expect, it } from "vitest";
import { extractPageReferences } from "@/capabilities/referenced-pages";
import { checkAnswerHygiene } from "@/capabilities/answer-hygiene";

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
