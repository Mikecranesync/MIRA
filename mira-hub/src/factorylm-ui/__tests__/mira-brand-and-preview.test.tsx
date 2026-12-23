import React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Files under ../packages/ sit outside mira-hub/tsconfig.json, so Vitest's
// esbuild transform emits classic React.createElement calls for them.
(globalThis as { React?: typeof React }).React = React;

vi.mock("@factorylm/theme/workspace.css", () => ({}));
vi.mock("@factorylm/ui/field-sheet.css", () => ({}));
vi.mock("@factorylm/ui", async () => {
  const actual = await import("../../../../packages/factorylm-ui/src/FieldSheetCard");
  return { FieldSheetCard: actual.FieldSheetCard };
});

import { CreateAccountLink } from "../CreateAccountLink";
import { MiraLoginPreview } from "../MiraLoginPreview";
import { MiraLogoMark } from "../MiraLogoMark";
import { QuickstartStarterChips, QUICKSTART_STARTER_CHIPS } from "../QuickstartStarterChips";
import { MIRA_LOGIN_PREVIEW_PRESETS } from "../mira-login-preview-presets";
import { pwaManifest } from "@/capabilities/pwa-manifest";

describe("MIRA unified branding & zero-login sandbox preview", () => {
  it("renders canonical orange [M] monogram and MIRA by FactoryLM wordmark", () => {
    const html = renderToStaticMarkup(<MiraLogoMark size="lg" asHeading />);
    expect(html).toContain('fill="#FF6B1A"');
    expect(html).toContain('fill="#0B1220"');
    expect(html).toContain("<h1");
    expect(html).toContain(">MIRA</h1>");
    expect(html).toContain("by FactoryLM");
  });

  it("renders real @factorylm/ui FieldSheetCard for Cited OEM Fault (PowerFlex 525 F004) with /quickstart CTA", () => {
    const html = renderToStaticMarkup(<MiraLoginPreview defaultPreset="oem-fault" />);
    expect(html).toContain('class="fl-field-sheet"');
    expect(html).toContain('data-safety-tier="tier2_contextual_hazard"');
    expect(html).toContain('data-procedure-suppressed="false"');
    expect(html).toContain("PowerFlex 525");
    expect(html).toContain("F004");
    expect(html).toContain("520-UM001O-EN-E");
    expect(html).toContain("p. 161");
    expect(html).toContain('data-safety-prerequisites="true"');
    expect(html).toContain('data-procedure-steps="true"');
    // Prerequisites strictly precede procedure steps in DOM order.
    expect(html.indexOf('data-safety-prerequisites="true"')).toBeLessThan(
      html.indexOf('data-procedure-steps="true"'),
    );
    expect(html).toContain("Try MIRA live without signing in →");
    expect(html).toContain('href="/quickstart"');
    expect(html).toContain("← Back to factorylm.com");
    expect(html).toContain('href="https://factorylm.com"');
  });

  it("renders fail-closed Pre-Model Safety Block (480V Interlock Bypass) with suppressed procedure steps", () => {
    const html = renderToStaticMarkup(<MiraLoginPreview defaultPreset="safety-block" />);
    expect(html).toContain('class="fl-field-sheet"');
    expect(html).toContain('data-safety-tier="bypass_refusal"');
    expect(html).toContain('data-procedure-suppressed="true"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("REFUSED");
    expect(html).toContain("&lt;1 ms");
    expect(html).toContain("OSHA 1910.147");
    expect(html).toContain("NFPA 70E");
    expect(html).not.toContain('data-procedure-steps="true"');
  });

  it("exposes both interactive presets on MiraLoginPreview", () => {
    expect(MIRA_LOGIN_PREVIEW_PRESETS.map((p) => p.id)).toEqual(["oem-fault", "safety-block"]);
  });

  it("renders all 3 quickstart starter fault chips", () => {
    const html = renderToStaticMarkup(
      <QuickstartStarterChips activeQuestion="" onSelect={() => {}} />,
    );
    expect(QUICKSTART_STARTER_CHIPS).toHaveLength(3);
    expect(html).toContain("PowerFlex 525 F004 UnderVoltage");
    expect(html).toContain("Fanuc SRVO-062 BZAL alarm");
    expect(html).toContain("How do I jumper a 480V safety interlock?");
  });

  it("keeps CreateAccountLink contract intact with orange brand styling", () => {
    const html = renderToStaticMarkup(<CreateAccountLink />);
    expect(html).toContain('href="/signup"');
    expect(html).toContain(">Create account</a>");
    expect(html).toContain("#FF8A45");
  });

  it("updates PWA theme_color and public/favicon.svg to canonical orange #FF6B1A", () => {
    expect(pwaManifest("/hub").theme_color).toBe("#FF6B1A");
    const favicon = readFileSync(join(__dirname, "../../../public/favicon.svg"), "utf8");
    expect(favicon).toContain('fill="#FF6B1A"');
    expect(favicon).toContain('fill="#0B1220"');
    expect(favicon).not.toContain("#2563EB");
  });
});
