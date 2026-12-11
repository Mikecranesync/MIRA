/**
 * #6471 round 1 (verdict on cc0437a60): one scanner decides what is code, for whole text and for
 * streaming alike, by the renderer's Markdown rules. A literal `[n]` in code is never a citation;
 * a real `[n]` in prose is never hidden by code that has already ended.
 */
import { describe, expect, it } from "vitest";
import {
  citationsUsedInAnswer,
  createStreamingOrphanCitationStripper,
  refusalVerdict,
  stripOrphanCitationMarkers,
} from "@/capabilities/answer-shape";

const cite = (...ids: number[]) => ids.map((n) => ({ citationId: String(n) }));
const used = (answer: string, ...ids: number[]) => citationsUsedInAnswer(answer, cite(...ids)).map((c) => c.citationId);

/** Streamed output for one delivery of `text`: the given pieces, then flush. */
function streamed(parts: string[], shipped: Array<{ citationId: string }>): string {
  const stripper = createStreamingOrphanCitationStripper(shipped);
  return parts.map((part) => stripper.push(part)).join("") + stripper.flush();
}
/** Character by character, and every two-way split. */
function everySplit(text: string): string[][] {
  return [[...text], ...Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => [text.slice(0, i + 1), text.slice(i + 1)])];
}

describe("F1: code is classified on the intact answer, before any sentence or clause split", () => {
  const REFUSAL = "The supplied manual does not list this slot mapping.";

  it("a literal [1] in a code span holding a semicolon does not override the refusal", () => {
    const answer = `${REFUSAL} Enter \`first; use this long keypad syntax to select slot [1] exactly\`.`;
    expect(used(answer, 1)).toEqual([]);
    expect(refusalVerdict(answer, { docGrounded: true, citations: cite(1) })).toBe(true);
  });

  it.each(["first. Use this long keypad syntax to select slot [1] exactly", "first! then select slot [1] on the long keypad menu"])(
    "nor one in a code span holding sentence punctuation — %s",
    (code) => {
      const answer = `${REFUSAL} Enter \`${code}\`.`;
      expect(refusalVerdict(answer, { docGrounded: true, citations: cite(1) })).toBe(true);
    },
  );

  it("control: a real prose citation on an independent clause still overrides the refusal", () => {
    const answer = `${REFUSAL} Enter \`first; second\` on the keypad to select the third slot [1].`;
    expect(used(answer, 1)).toEqual(["1"]);
    expect(refusalVerdict(answer, { docGrounded: true, citations: cite(1) })).toBe(false);
  });
});

describe("F2: an unclosed fence inside a list item ends where the item ends", () => {
  it.each([
    ["fence on the item's own line", "- ~~~\n  Example [1]\nOutside [2]."],
    ["fence on a continuation line", "- Send this:\n  ~~~\n  Example [1]\nOutside [2]."],
    ["numbered item", "1. ```\n   Example [1]\nOutside [2]."],
  ])("%s: only the prose citation after the list is selected", (_name, answer) => {
    expect(used(answer, 1, 2)).toEqual(["2"]);
  });

  it("cleanup keeps the literal and removes the unshipped prose marker, in batch and in every split", () => {
    const answer = "- ~~~\n  Example [1]\nOutside [2].";
    const want = "- ~~~\n  Example [1]\nOutside.";
    expect(stripOrphanCitationMarkers(answer, [])).toBe(want);
    for (const parts of everySplit(answer)) expect(streamed(parts, []), JSON.stringify(parts)).toBe(want);
  });

  it("control: a line still inside the item stays code", () => {
    expect(used("- ~~~\n  Example [1]\n  still inside [2]", 1, 2)).toEqual([]);
  });

  it("control: a closed list fence leaves the text after it as prose", () => {
    expect(used("- ~~~\n  Example [1]\n  ~~~\n  Done [2].", 1, 2)).toEqual(["2"]);
  });
});

describe("F3: indented code is code; an indented continuation is prose", () => {
  it.each([
    ["after a blank line", "Example:\n\n    [1]"],
    ["at the start of the answer", "    [1]\n\nThat is the syntax."],
    ["with a tab", "Example:\n\n\t[1]"],
    ["straight after a heading", "# Syntax\n    [1]"],
    ["inside a list item, four columns past its content", "- Send:\n\n      [1]"],
  ])("%s: the literal selects no source", (_name, answer) => {
    expect(used(answer, 1)).toEqual([]);
    expect(stripOrphanCitationMarkers(answer, [])).toBe(answer);
  });

  // Over-classifying as code would hide a real citation, drop its source and add a false general-guidance notice.
  it.each([
    ["an indented line continuing a paragraph", "Set the limit\n    to 60 Hz [1]."],
    ["a list item's second paragraph", "1. Open the drive menu.\n\n    The limit is on page two [1]."],
    ["a bullet's second paragraph", "- Open the drive menu.\n\n    The limit is on page two [1]."],
    ["a nested bullet", "- Open the drive menu.\n    - The limit is on page two [1]."],
    ["a nested bullet after a blank line", "- Open the drive menu.\n\n    - The limit is on page two [1]."],
    ["a deeply nested item's paragraph", "1. Open the menu.\n   - Choose limits.\n\n       The value is 60 Hz [1]."],
  ])("control: %s keeps its real citation", (_name, answer) => {
    expect(used(answer, 1)).toEqual(["1"]);
  });
});

describe("F7: a closing fence may be indented by at most three columns", () => {
  it("does not close on a four-space tilde line, in batch or across streaming splits", () => {
    const answer = "~~~\n[1]\n    ~~~\n[2]\n~~~";
    expect(used(answer, 1, 2)).toEqual([]);
    expect(stripOrphanCitationMarkers(answer, [])).toBe(answer);
    for (const parts of everySplit(answer)) expect(streamed(parts, []), JSON.stringify(parts)).toBe(answer);
  });

  it("control: a three-space closing fence ends the code block", () => {
    const answer = "~~~\n[1]\n   ~~~\nOutside [2].";
    const want = "~~~\n[1]\n   ~~~\nOutside.";
    expect(used(answer, 1, 2)).toEqual(["2"]);
    expect(stripOrphanCitationMarkers(answer, [])).toBe(want);
    for (const parts of everySplit(answer)) expect(streamed(parts, []), JSON.stringify(parts)).toBe(want);
  });

  it("measures the three columns from the active list container's content", () => {
    const answer = "- ~~~\n  [1]\n     ~~~\n  Outside [2].";
    const want = "- ~~~\n  [1]\n     ~~~\n  Outside.";
    expect(used(answer, 1, 2)).toEqual(["2"]);
    expect(stripOrphanCitationMarkers(answer, [])).toBe(want);
    for (const parts of everySplit(answer)) expect(streamed(parts, []), JSON.stringify(parts)).toBe(want);
  });
});

describe("F4: a provider marker sits on one line and never swallows code", () => {
  const answer = "【1†a\n~~~\n[2]\n~~~\nb】";

  it("whole-text cleanup leaves the fenced block and its literal alone", () => {
    expect(stripOrphanCitationMarkers(answer, [])).toBe(answer);
    expect(used(answer, 1, 2)).toEqual([]);
  });

  it("streaming matches it in one delta, character by character and at every two-way split", () => {
    expect(streamed([answer], [])).toBe(answer);
    for (const parts of everySplit(answer)) expect(streamed(parts, []), JSON.stringify(parts)).toBe(answer);
  });

  it("control: a one-line provider marker is still normalized, kept when shipped and removed when not", () => {
    const text = "See the limit【1†L3-L4】 and the ramp 【2】.";
    expect(stripOrphanCitationMarkers(text, cite(1))).toBe("See the limit [1] and the ramp.");
    for (const parts of everySplit(text)) expect(streamed(parts, cite(1)), JSON.stringify(parts)).toBe("See the limit [1] and the ramp.");
  });
});

describe("whole text is the streaming scanner fed one delta, so no split can disagree with it", () => {
  const LINES = [
    "Set the parameter M.", "Check the fuse M.", "", "", "- item one M", "- item two", "  continued M", "1. step one M", "2. step two",
    "   more of step M", "    indented four M", "      indented six M", "\tM tabbed", "```", "```text", "~~~", "~~~~", "- ~~~", "  ~~~",
    "  Example M", "> quoted M", "> ```", "> M inside", "Use `code M` here M.", "Stray ` tick M", "``double M``", "# Heading M", "Example:",
    "Outside M.", "  - nested M", "    - deeper M", "   ```", "1. ```", "   code M", "x = a[1] M", "【9†a", "b】 M", "See【3†L1】 M", "---",
  ];
  it("holds over 1,500 generated answers, at every two-way split and character by character", () => {
    let seed = 11;
    const next = (n: number) => Math.floor((seed = (seed * 48271) % 2147483647) / 65536) % n;
    for (let d = 0; d < 1500; d++) {
      let id = 10;
      const text = Array.from({ length: 2 + next(8) }, () => LINES[next(LINES.length)].replace(/M/g, () => `[${++id}]`)).join("\n");
      const shipped = cite(11, 13, 15, 17, 3);
      const batch = stripOrphanCitationMarkers(text, shipped);
      for (const parts of everySplit(text)) {
        if (streamed(parts, shipped) !== batch) expect({ text, parts, got: streamed(parts, shipped) }).toEqual({ text, parts, got: batch });
      }
    }
  });
});
