import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Regression pin for #2427: the wizard's step-forward buttons must read
// "Next" (common.next), not the destination-step noun ("Description" /
// "Review"), which reads as a heading rather than an action.

const pageSource = readFileSync(path.join(__dirname, "page.tsx"), "utf8");

function messages(locale: string): Record<string, Record<string, string>> {
  const file = path.join(__dirname, "../../../../messages", `${locale}.json`);
  return JSON.parse(readFileSync(file, "utf8"));
}

describe("workorders/new wizard forward buttons (#2427)", () => {
  it("uses common.next on every ArrowRight forward button", () => {
    const forwardButtons = pageSource.match(/\{t\w*\("[^"]+"\)\} <ArrowRight/g) ?? [];
    expect(forwardButtons.length).toBeGreaterThanOrEqual(2);
    for (const btn of forwardButtons) {
      expect(btn).toContain('{tCommon("next")}');
    }
  });

  it("defines common.next in every locale the i18n provider maps (en/es/hi/zh)", () => {
    // i18n-provider.tsx types MESSAGES as Record<Locale, typeof en> — a key
    // added to en.json without the other locales fails the Next build typecheck.
    expect(messages("en").common.next).toBe("Next");
    expect(messages("es").common.next).toBe("Siguiente");
    for (const locale of ["hi", "zh"]) {
      expect(messages(locale).common.next, `common.next missing in ${locale}.json`).toBeTruthy();
    }
  });

  it("offers an explicit Remove telemetry link action on rejected source_run_diff_id without discarding edits or auto-submitting (#6353 R2 F5)", () => {
    expect(pageSource).toContain("isSourceRunDiffRejection");
    expect(pageSource).toContain("buildWorkOrderSubmitPayload");
    expect(pageSource).toContain("Remove telemetry link");
    const buttonBlock = pageSource.slice(
      pageSource.indexOf("sourceLinkRejected && sourceRunDiffId"),
      pageSource.indexOf("Remove telemetry link") + 120,
    );
    expect(buttonBlock).toContain("setSourceLinkCleared(true)");
    expect(buttonBlock).not.toContain("submit(");
    expect(buttonBlock).not.toContain("setDescription(");
    expect(buttonBlock).not.toContain("setSelectedAsset(");
  });
});
