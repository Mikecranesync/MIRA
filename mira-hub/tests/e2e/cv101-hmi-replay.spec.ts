/**
 * CRA-298 (M2 Stage 1 Replay, Risk: R3): Interactive real-Chromium Playwright proof on
 * Pixel 9a portrait (412x915) and wide tablet (1280x800) for Cv101HmiReplayPanel (AC01–AC07).
 *
 * Self-contained ($0, offline, zero LLM): bundles the real interactive Cv101HmiReplayPanel
 * + FactoryLM theme tokens (tokens.css + workspace.css) via esbuild and exercises real clicks,
 * double-tap idempotency, Case A vs Case B markers, 2nd-tap drilldown, 3-phrase routing, and
 * focus return on Close.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const HUB = path.resolve(__dirname, "../..");
const TOKENS_CSS = readFileSync(
  path.resolve(HUB, "../packages/factorylm-theme/src/tokens.css"),
  "utf8",
);
const WORKSPACE_CSS = readFileSync(
  path.resolve(HUB, "../packages/factorylm-theme/src/workspace.css"),
  "utf8",
).replace(/@import\s+"\.\/tokens\.css";/, "");

let cachedBundle: string | null = null;

async function getInteractiveBundle(): Promise<string> {
  if (cachedBundle) return cachedBundle;
  const { build } = await import("esbuild");
  const built = await build({
    stdin: {
      resolveDir: HUB,
      loader: "tsx",
      contents: `
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import { Cv101HmiReplayPanel } from "@/factorylm-ui/Cv101HmiReplayPanel";
        import { createCv101CaseAFixture, createCv101CaseBFixture } from "@/capabilities/cv101-hmi";
        const variant = (window as unknown as { __CV101_VARIANT__?: string }).__CV101_VARIANT__ ?? "caseA";
        const trace = variant === "caseB" ? createCv101CaseBFixture() : createCv101CaseAFixture();
        createRoot(document.getElementById("root")!).render(
          createElement(Cv101HmiReplayPanel, {
            enabled: true,
            notebookId: "nb-cv101-e2e",
            userId: "tech-e2e",
            tenantId: "tenant-garage-cv101",
            trace,
          })
        );
      `,
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    platform: "browser",
    alias: { "@": path.join(HUB, "src") },
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env.NEXT_PUBLIC_CV101_HMI_ENABLED": '"true"',
    },
    banner: { js: 'var process = { env: { NEXT_PUBLIC_CV101_HMI_ENABLED: "true" } };' },
  });
  cachedBundle = built.outputFiles[0]!.text;
  return cachedBundle;
}

async function mountVariant(page: import("@playwright/test").Page, variant: "caseA" | "caseB") {
  const bundle = await getInteractiveBundle();
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${TOKENS_CSS}\n${WORKSPACE_CSS}\nbody{margin:0;}</style></head><body><div id="root"></div></body></html>`,
  );
  await page.evaluate((v) => {
    (window as unknown as { __CV101_VARIANT__?: string }).__CV101_VARIANT__ = v;
  }, variant);
  await page.addScriptTag({ content: bundle });
}

for (const vp of [
  { name: "Pixel 9a portrait (412x915)", width: 412, height: 915 },
  { name: "Wide tablet (1280x800)", width: 1280, height: 800 },
]) {
  test(`AC01–AC07 interactive replay, chrome, 48px targets & focus return on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });

    // Case A: double-tap Ask MIRA -> single dialog, visible non-hidden chrome, 2 markers + 2nd-tap drilldown.
    await mountVariant(page, "caseA");
    const trigger = page.getByTestId("cv101-ask-mira-trigger");
    await trigger.dblclick();
    await expect(page.getByTestId("cv101-hmi-panel")).toHaveCount(1);

    for (const id of [
      "cv101-header-asset",
      "cv101-provenance-badge",
      "cv101-ai-disclosure",
      "cv101-alarms-strip",
      "cv101-stop-btn",
      "cv101-close-btn",
    ]) {
      await expect(page.getByTestId(id)).toBeVisible();
    }

    const stopBox = await page.getByTestId("cv101-stop-btn").boundingBox();
    const closeBox = await page.getByTestId("cv101-close-btn").boundingBox();
    expect(stopBox?.height ?? 0).toBeGreaterThanOrEqual(48);
    expect(closeBox?.height ?? 0).toBeGreaterThanOrEqual(48);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);

    await page.getByTestId("cv101-quick-why").click();
    await expect(page.getByTestId("cv101-marker-drive_command")).toBeVisible();
    await expect(page.getByTestId("cv101-marker-output_zero_hz")).toBeVisible();
    await page.getByTestId("cv101-marker-drive_command").click();
    await expect(page.getByTestId("cv101-marker-drilldown")).toBeVisible();
    await expect(page.getByTestId("cv101-drilldown-eventId")).toHaveText("evt-cv101-cmd-stop-001");
    await expect(page.getByTestId("cv101-drilldown-unit")).toHaveText("cmd_word");

    // PE-01 screen-label honesty (AC04).
    await page.getByTestId("cv101-quick-eye").click();
    await expect(page.getByTestId("cv101-pe01-badge")).toHaveAttribute("data-highlighted", "true");
    await expect(page.getByTestId("cv101-answer-text")).not.toContainText("PE-101");

    // "Stop the belt" refusal vs "Stop" silence hold (AC05).
    await page.getByTestId("cv101-question-input").fill("Stop the belt");
    await page.getByTestId("cv101-question-submit").click();
    await expect(page.getByTestId("cv101-answer-text")).toHaveText(
      "I can't stop this machine. No command was sent.",
    );

    await page.getByTestId("cv101-stop-btn").click();
    await expect(page.getByTestId("cv101-alarms-text")).toHaveText(
      "MIRA is silent. No machine command was sent.",
    );
    await expect(page.getByTestId("cv101-clear-local-hold")).toBeVisible();
    await page.getByTestId("cv101-clear-local-hold").click();

    // Close returns focus to Ask MIRA trigger (AC01).
    await page.getByTestId("cv101-close-btn").click();
    await expect(page.getByTestId("cv101-hmi-panel")).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // Case B: Stop command removed -> 0 drive_command markers, 0 Hz marker present, no stop-command prose.
    await mountVariant(page, "caseB");
    await page.getByTestId("cv101-ask-mira-trigger").click();
    await page.getByTestId("cv101-quick-why").click();
    await expect(page.getByTestId("cv101-marker-drive_command")).toHaveCount(0);
    await expect(page.getByTestId("cv101-marker-output_zero_hz")).toBeVisible();
    const caseBText = (await page.getByTestId("cv101-answer-text").textContent()) ?? "";
    expect(caseBText).not.toMatch(/stop command|commanded|operator|photoeye|pe-01|pe-101|fault/i);
  });
}
