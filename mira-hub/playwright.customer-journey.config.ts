/**
 * playwright.customer-journey.config.ts — Permanent Desktop + Mobile automated
 * customer-journey acceptance suite for Staging (issue #5232).
 *
 * Stage 1 (default, zero-cost, non-destructive):
 *   npx playwright test --config playwright.customer-journey.config.ts
 *
 * Stage 2 (authenticated technician journey on staging only; never prod):
 *   JOURNEY_EMAIL=... JOURNEY_PASSWORD=... \
 *   npx playwright test --config playwright.customer-journey.config.ts
 */

import fs from "node:fs";
import { defineConfig, devices } from "@playwright/test";

const CHROME_PATH =
  process.env.PLAYWRIGHT_CHROME_PATH ??
  (fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);

const JSON_OUT = process.env.PROOF_JSON_OUT;

export default defineConfig({
  testMatch: ["**/customer-journey-acceptance.spec.ts"],
  fullyParallel: false,
  retries: 0,
  workers: 1,
  timeout: 60_000,
  reporter: JSON_OUT
    ? [["list"], ["json", { outputFile: JSON_OUT }]]
    : [["list"]],
  use: {
    screenshot: "only-on-failure",
    video: "off",
    trace: "off",
    launchOptions: {
      ...(CHROME_PATH ? { executablePath: CHROME_PATH } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    },
  },
  projects: [
    {
      name: "desktop-web",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
      },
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
  ],
});
