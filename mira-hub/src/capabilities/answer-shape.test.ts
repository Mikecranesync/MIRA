import { describe, expect, it } from "vitest";
import { citationsUsedInAnswer, ISOLATION_STEP_RULE, normalizeCitationMarkers, refusalVerdict, stripOrphanCitationMarkers, withStepSafety } from "@/capabilities/answer-shape";

describe("normalizeCitationMarkers", () => {
  it("turns every provider marker form into canonical standalone [n]", () => {
    expect(normalizeCitationMarkers("0x2001【1】 and 9600【2†L3-L4】 and 【 3 】")).toBe("0x2001 [1] and 9600 [2] and [3]");
  });
  it("leaves plain text and [n] untouched", () => {
    expect(normalizeCitationMarkers("Write 300 for 30 Hz [1].")).toBe("Write 300 for 30 Hz [1].");
  });
});

describe("stripOrphanCitationMarkers", () => {
  it("preserves PLC indices and numeric Markdown links while removing orphan citations", () => {
    const answer = "Compare `FaultHistory[0]` with `Local:1:I.Data[3]` and see [4](/reference) [1] [9].";
    expect(stripOrphanCitationMarkers(answer, [{ citationId: "1" }])).toBe(
      "Compare `FaultHistory[0]` with `Local:1:I.Data[3]` and see [4](/reference) [1].",
    );
  });

  it("still removes an orphan provider marker attached directly to a word", () => {
    expect(stripOrphanCitationMarkers("Use the reference【9†L3-L4】 and see 【1】.", [{ citationId: "1" }])).toBe(
      "Use the reference and see [1].",
    );
  });

  it("keeps an attached valid provider marker selectable on subsequent passes while preserving PLC indices", () => {
    const cleaned = stripOrphanCitationMarkers(
      "Check FaultHistory[1] after reset state【1†L3-L4】 and drop orphan【9†L5】.",
      [{ citationId: "1" }],
    );
    expect(cleaned).toBe("Check FaultHistory[1] after reset state [1] and drop orphan.");
    expect(citationsUsedInAnswer(cleaned, [{ citationId: "1" }, { citationId: "9" }])).toEqual([{ citationId: "1" }]);
  });
});

describe("citation support in a partial refusal", () => {
  const citations = [{ citationId: "1" }, { citationId: "2" }, { citationId: "3" }];

  it("attaches a citation after a period to the refusal it follows (inline, LF, and CRLF)", () => {
    const ctx = { docGrounded: true, citations };
    const advice = "Check the equipment model and contact the manufacturer.";
    expect(refusalVerdict(`The requested code is not listed in the manual [1]. ${advice}`, ctx)).toBe(true);
    expect(refusalVerdict(`The requested code is not listed in the manual. [1] ${advice}`, ctx)).toBe(true);
    expect(refusalVerdict(`The requested code is not listed in the manual.\n[1] ${advice}`, ctx)).toBe(true);
    expect(refusalVerdict(`The requested code is not listed in the manual.\r\n[1] ${advice}`, ctx)).toBe(true);
    expect(refusalVerdict(`The requested code is not listed in the manual. See [1]. ${advice}`, ctx)).toBe(true);
    expect(refusalVerdict("The requested code is not listed in the manual. [1] The event log lists three distinct faults [2].", ctx)).toBe(false);
    expect(refusalVerdict("The event log lists three distinct faults. [2] The requested code is not listed in the manual.", ctx)).toBe(false);
    expect(refusalVerdict("The event log lists three distinct faults.\n[2] The requested code is not listed in the manual.", ctx)).toBe(false);
  });

  it("does not use PLC indices or numeric links to claim support from a manual", () => {
    expect(citationsUsedInAnswer("Read FaultHistory[1] and open [2](/event-log). See table 3 [3].", citations)).toEqual([citations[2]]);
  });

  it("does not select citations from literal [n] inside inline or fenced code (#6442)", () => {
    expect(citationsUsedInAnswer("Enter `[1]` to select the first slot.", citations)).toEqual([]);
    expect(citationsUsedInAnswer("Use ``code `inner` [1]`` and:\n```\n[2]\n```\nand:\n~~~\n[3]\n~~~", citations)).toEqual([]);
    expect(citationsUsedInAnswer("> ~~~\n> [1]\n> ~~~\n- ```ts\n  const slot = [2];\n  ```", citations)).toEqual([]);
    expect(citationsUsedInAnswer("Enter `[1]` to select the first slot [2].", citations)).toEqual([citations[1]]);
    expect(citationsUsedInAnswer("```\n[1]\n```\nConfirmed on page 4 [3].", citations)).toEqual([citations[2]]);
  });

  it("does not override a refusal when the only [n] in another sentence is inside code (#6442)", () => {
    const ctx = { docGrounded: true, citations };
    expect(
      refusalVerdict(
        "The supplied manual does not list this slot mapping. Enter `[1]` in the keypad to select the first slot.",
        ctx,
      ),
    ).toBe(true);
  });
});

describe("withStepSafety", () => {
  it("appends the inline-isolation rule", () => {
    const out = withStepSafety("SYS");
    expect(out.startsWith("SYS\n\n")).toBe(true);
    expect(out).toContain(ISOLATION_STEP_RULE);
    expect(ISOLATION_STEP_RULE).toMatch(/inline in THAT step/);
  });

  // #4122: staging isolation answers put one step both locked out and powered.
  it("separates isolated steps from energized ones (#4122)", () => {
    expect(ISOLATION_STEP_RULE).toMatch(/EITHER isolated OR energized, never both/);
    expect(ISOLATION_STEP_RULE).toMatch(/never by re-energizing/);
    expect(ISOLATION_STEP_RULE).toMatch(/its own later step that says the lockout is removed/);
    expect(ISOLATION_STEP_RULE).toMatch(/qualified person under the site's energized-work procedure/);
  });

  it("still teaches no voltage number anywhere in the rule (#4096)", () => {
    expect(ISOLATION_STEP_RULE).not.toMatch(/\d\s*V\b/);
  });
});
