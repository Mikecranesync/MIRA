import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { renderHarness, type HarnessView } from "./harness";

const views: HarnessView[] = [];
function render(...args: Parameters<typeof renderHarness>): HarnessView {
  const view = renderHarness(...args);
  views.push(view);
  return view;
}

afterEach(() => {
  views.splice(0).forEach((view) => view.cleanup());
});

const conversationCss = readFileSync(new URL("../conversation.css", import.meta.url), "utf8");

describe("uncertain / ungrounded general_reasoning callout", () => {
  it("renders an explicit warning callout for ungrounded general_reasoning answers", () => {
    const view = render({ surface: "mobile", fixture: "general-ask" });
    const basis = view.container.querySelector('[data-part-type="evidence_basis"]');
    expect(basis).not.toBeNull();
    expect(basis?.getAttribute("data-basis-kind")).toBe("general_reasoning");
    expect(basis?.getAttribute("data-uncertain")).toBe("true");
    expect(basis?.getAttribute("role")).toBe("note");
    expect(basis?.className).toContain("fl-pill--uncertain");
    expect(basis?.textContent).toContain("Unverified guidance");
    expect(basis?.textContent).toContain("General industrial guidance");
    expect(basis?.textContent).toContain("Verify against the equipment manual before acting.");
  });

  it("keeps grounded OEM documentation pills out of the uncertain callout treatment", () => {
    const view = render({ surface: "mobile", fixture: "grounded-answer" });
    const basis = view.container.querySelector('[data-part-type="evidence_basis"]');
    expect(basis).not.toBeNull();
    expect(basis?.getAttribute("data-basis-kind")).toBe("oem_documentation");
    expect(basis?.getAttribute("data-uncertain")).toBeNull();
    expect(basis?.className).not.toContain("fl-pill--uncertain");
    expect(basis?.textContent).not.toContain("Unverified guidance");
  });

  it("styles .fl-pill--uncertain using warn state tokens, never accent", () => {
    const match = conversationCss.match(/\.fl-pill--uncertain\s*\{([^}]*)\}/);
    expect(match).not.toBeNull();
    const body = match?.[1] ?? "";
    expect(body).toMatch(/--fl-workspace-warn-line/);
    expect(body).toMatch(/--fl-workspace-warn-tint/);
    expect(body).toMatch(/--fl-workspace-warn-ink/);
    expect(body).not.toMatch(/--fl-workspace-accent/);
  });
});
