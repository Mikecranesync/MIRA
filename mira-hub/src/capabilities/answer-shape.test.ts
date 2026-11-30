import { describe, expect, it } from "vitest";
import { ISOLATION_STEP_RULE, normalizeCitationMarkers, withStepSafety } from "@/capabilities/answer-shape";

describe("normalizeCitationMarkers", () => {
  it("turns every provider marker form into [n]", () => {
    expect(normalizeCitationMarkers("0x2001【1】 and 9600【2†L3-L4】 and 【 3 】")).toBe("0x2001[1] and 9600[2] and [3]");
  });
  it("leaves plain text and [n] untouched", () => {
    expect(normalizeCitationMarkers("Write 300 for 30 Hz [1].")).toBe("Write 300 for 30 Hz [1].");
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

  // #4122 T-4 (Mike's ruling, #5232 comment 7266255266): on staging 646fc3da7, 3 of 9
  // isolation answers had a step that operates a control or checks something that
  // only shows with power ("verify the main disconnect ... in their normal state",
  // "any relay/contactor that should pull in", "try the local controls once") with no
  // lockout state on that step. Those steps must carry it inline too.
  it("names the lockout state on steps that operate controls, check pull-in or read power indications (#4122 T-4)", () => {
    expect(ISOLATION_STEP_RULE).toMatch(/operates a control, switch, disconnect or breaker/);
    expect(ISOLATION_STEP_RULE).toMatch(/moves, runs or pulls in \(a relay, contactor, solenoid or brake\)/);
    expect(ISOLATION_STEP_RULE).toMatch(/reads a light, display, alarm or reading that only shows with power on/);
    expect(ISOLATION_STEP_RULE).toMatch(/say in THAT step whether the locks stay on/);
    expect(ISOLATION_STEP_RULE).toMatch(/return the control to off/);
    expect(ISOLATION_STEP_RULE).toMatch(/Never ask for a control's normal position, a pull-in or a power indication without naming/);
  });

  it("keeps the permitted live check as its own later step (out of scope for T-4)", () => {
    // Control: the existing energized-step clause is unchanged by the T-4 addition.
    expect(ISOLATION_STEP_RULE).toMatch(/If a check genuinely needs power \(a live reading, a firmware load, a test run\)/);
  });

  it("still teaches no voltage number anywhere in the rule (#4096)", () => {
    expect(ISOLATION_STEP_RULE).not.toMatch(/\d\s*V\b/);
  });
});
