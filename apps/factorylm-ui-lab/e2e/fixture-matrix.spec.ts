import { expect, test, type Page } from "playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { FIXTURE_IDS } from "../../../packages/factorylm-interaction/src/fixtures";

const SURFACES = ["public", "web", "mobile", "hub"] as const;
const THEMES = ["light", "dark"] as const;
const VIEWPORTS = { "390x844": [390, 844], "412x915": [412, 915], "768x1024": [768, 1024], "1440x900": [1440, 900], "1720x1000": [1720, 1000] } as const;
const SHOTS = resolve(import.meta.dirname, "../../../docs/promo-screenshots");
mkdirSync(SHOTS, { recursive: true });

function watch(page: Page) {
  const external: string[] = [];
  const errors: string[] = [];
  page.on("request", (request) => {
    if (!request.url().startsWith("http://127.0.0.1:")) external.push(request.url());
  });
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") errors.push(`${message.type()}: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  return { external, errors };
}

test.describe("no network, no console errors", () => {
  for (const surface of SURFACES) {
    for (const theme of THEMES) {
      test(`${surface}-${theme}`, async ({ page }) => {
        const seen = watch(page);
        await page.goto(`/?surface=${surface}&theme=${theme}&scenario=grounded-answer`);
        await expect(page.getByRole("textbox", { name: /ask mira/i })).toBeVisible();
        expect(seen.external).toEqual([]);
        expect(seen.errors).toEqual([]);
      });
    }
  }

  for (const scenario of FIXTURE_IDS) {
    test(`renders ${scenario} without console errors`, async ({ page }) => {
      const seen = watch(page);
      await page.goto(`/?surface=web&theme=light&scenario=${scenario}`);
      await expect(page.getByRole("main")).toBeVisible();
      await expect(page.getByRole("region", { name: "Conversation" })).toBeVisible();
      expect(seen.errors).toEqual([]);
      expect(seen.external).toEqual([]);
    });
  }

  test("a mock send never leaves the loopback", async ({ page }) => {
    const seen = watch(page);
    await page.goto("/?surface=web&theme=light&scenario=general-ask");
    await page.getByRole("textbox", { name: /ask mira/i }).fill("How is preload measured?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.locator("[data-turn-id]")).toHaveCount(3);
    expect(seen.external).toEqual([]);
    expect(seen.errors).toEqual([]);
  });
});

test.describe("screenshot matrix", () => {
  for (const surface of SURFACES) {
    for (const theme of THEMES) {
      for (const [name, [width, height]] of Object.entries(VIEWPORTS)) {
        test(`grounded-answer ${surface} ${theme} ${name}`, async ({ page }) => {
          const seen = watch(page);
          await page.setViewportSize({ width, height });
          await page.goto(`/?surface=${surface}&theme=${theme}&scenario=grounded-answer`);
          await expect(page.getByRole("region", { name: "Conversation" })).toBeVisible();
          await page.screenshot({ path: resolve(SHOTS, `2026-09-06_flm-ui-v2-grounded-answer_${surface}_${theme}_${name}.png`) });
          expect(seen.errors).toEqual([]);
        });
      }
    }
  }

  for (const scenario of FIXTURE_IDS) {
    for (const [name, [width, height]] of [["1440x900", [1440, 900]], ["412x915", [412, 915]]] as const) {
      test(`scenario ${scenario} at ${name}`, async ({ page }) => {
        const seen = watch(page);
        await page.setViewportSize({ width, height });
        await page.goto(`/?surface=${name === "412x915" ? "mobile" : "web"}&theme=light&scenario=${scenario}`);
        await expect(page.getByRole("main")).toBeVisible();
        await page.screenshot({ path: resolve(SHOTS, `2026-09-06_flm-ui-v2-${scenario}_${name === "412x915" ? "mobile" : "web"}_light_${name}.png`) });
        expect(seen.errors).toEqual([]);
      });
    }
  }
});

test("at 1440x900 the navigation footer (settings / account) is inside the viewport and the sidebar does not overflow it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // embed=1 is the product surface; the lab's control bar above it is lab chrome.
  await page.goto("/?surface=web&theme=light&scenario=project-tree&embed=1");
  const sidebar = page.getByRole("complementary", { name: "FactoryLM navigation" });
  const box = await sidebar.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y + box!.height).toBeLessThanOrEqual(900 + 1);
  for (const name of ["Settings", /Account/]) {
    const b = await page.getByRole("button", { name }).boundingBox();
    expect(b, String(name)).not.toBeNull();
    expect(b!.y + b!.height, String(name)).toBeLessThanOrEqual(900);
  }
});

for (const renderer of ["classic", "assistant"] as const) {
  test(`844x390 (${renderer}) puts navigation in a drawer and keeps the draft on rotation`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/?surface=hub&scenario=grounded-answer&thread=${renderer}&embed=1`);
    await page.getByRole("button", { name: "Close navigation", exact: true }).click();
    const composer = page.getByRole("textbox", { name: "Ask MIRA", exact: true });
    await composer.fill("Check the drive again");
    await page.setViewportSize({ width: 844, height: 390 });

    const toggle = page.getByRole("button", { name: "Open navigation", exact: true });
    await expect(toggle).toBeVisible();
    await expect(page.getByRole("complementary", { name: "FactoryLM navigation" })).toBeHidden();
    await expect(composer).toHaveValue("Check the drive again");
    expect((await page.getByRole("main").boundingBox())?.width).toBe(844);
    expect((await page.locator(".fl-shell__header").boundingBox())?.height).toBeLessThanOrEqual(54);
    const citation = page.locator(".fl-source");
    await expect(citation).toHaveCount(1);
    await expect(citation.locator("..")).toHaveCSS("grid-template-columns", /^\d+(?:\.\d+)?px \d+(?:\.\d+)?px \d+(?:\.\d+)?px$/);
    expect((await citation.boundingBox())?.width).toBeLessThan(844 / 3);

    await toggle.click();
    await expect(page.locator('.fl-scrim[data-layer="navigation"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(toggle).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(composer).toHaveValue("Check the drive again");
  });
}

test("desktop projects expose their full names and long names get two lines", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?surface=hub&scenario=project-tree&embed=1");
  const project = page.getByRole("button", { name: "Launch 2 Reliability", exact: true });
  await expect(project).toHaveAttribute("title", "Launch 2 Reliability");
  const label = project.locator(".fl-tree__label");
  const metrics = await label.evaluate((element) => {
    element.textContent = "Overnight QA 2026-11-28 DRT1-COM GT1 (test)";
    const style = getComputedStyle(element);
    return { height: element.clientHeight, lineHeight: Number.parseFloat(style.lineHeight) };
  });
  expect(metrics.height).toBeGreaterThan(metrics.lineHeight);
  expect(metrics.height).toBeLessThanOrEqual(metrics.lineHeight * 2 + 1);
});
