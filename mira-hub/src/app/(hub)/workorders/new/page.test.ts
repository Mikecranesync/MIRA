import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Regression pin for #2427 and #6353 R3 F6:
// - The guarded legacy route page.tsx only mounts the canonical adapter and
//   forwards parseWorkOrderPrefill(searchParams).
// - The wizard's step-forward buttons inside the canonical adapter read "Next"
//   (common.next) across all locales.

const pageSource = readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const adapterSource = readFileSync(
  path.join(__dirname, "../../../../factorylm-ui/NewWorkOrderAdapter.tsx"),
  "utf8",
);

function messages(locale: string): Record<string, Record<string, string>> {
  const file = path.join(__dirname, "../../../../messages", `${locale}.json`);
  return JSON.parse(readFileSync(file, "utf8"));
}

describe("workorders/new guarded route boundary and forward buttons (#2427, #6353 R3 F6)", () => {
  it("keeps the guarded page strictly limited to mounting NewWorkOrderAdapter and forwarding prefill", () => {
    expect(pageSource).toContain('from "@/factorylm-ui/NewWorkOrderAdapter"');
    expect(pageSource).toContain("<NewWorkOrderAdapter prefill={parseWorkOrderPrefill(searchParams)} />");
    expect(pageSource).not.toContain("Remove telemetry link");
    expect(pageSource).not.toContain("isSourceRunDiffRejection");
    expect(pageSource).not.toContain("buildWorkOrderSubmitPayload");
    expect(pageSource).not.toContain("setSourceLinkCleared");
  });

  it("uses common.next on every ArrowRight forward button in the canonical adapter", () => {
    const forwardButtons = adapterSource.match(/\{t\w*\("[^"]+"\)\} <ArrowRight/g) ?? [];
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
});
