/**
 * playwright.vv-acceptance.config.ts — Web + Mobile Phone + Tablet Landscape
 * non-destructive V&V surface acceptance suite for Staging and Production.
 *
 * Runs against HUB_URL (and optional WEB_URL) across three real viewports:
 *   - desktop-web      (1280x720 Desktop Chrome)
 *   - mobile-phone     (390x844 iPhone/Android phone viewport, touch)
 *   - tablet-landscape (1316x648 Galaxy Tab S9 FE landscape viewport, touch)
 */

import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testMatch: ["**/vv-surface-acceptance.spec.ts"],
  fullyParallel: false,
  retries: 1,
  workers: 1,
  timeout: 45_000,
  reporter: [["list"], ["github"]],
  use: {
    screenshot: "only-on-failure",
    video: "off",
    trace: "off",
  },
  projects: [
    {
      name: "desktop-web",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 720 } },
    },
    {
      name: "mobile-phone",
      use: {
        ...devices["Pixel 7"],
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    },
    {
      name: "tablet-landscape",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1316, height: 648 },
        hasTouch: true,
      },
    },
  ],
});
