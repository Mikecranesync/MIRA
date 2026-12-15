/**
 * playwright.customer-journey.config.ts — Permanent Desktop + Mobile automated
 * customer-journey acceptance suite for Staging (issue #5232).
 *
 * ZERO-SKIP POLICY: Every mandatory customer outcome (Web/Hub SHA pin,
 * discovery, fresh registration, email verification, magic-link single-use,
 * Google OAuth, project wizard stability, PDF + photo ingestion, cited
 * troubleshooting + exact-page viewer, Stripe sandbox purchase/change/cancel
 * + revocation, logout + re-login + saved-work recovery) is strictly enforced.
 * Missing prerequisites fail closed (non-zero exit).
 */

import fs from "node:fs";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const CHROME_PATH =
  process.env.PLAYWRIGHT_CHROME_PATH ??
  (fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);

const JSON_OUT = process.env.PROOF_JSON_OUT;
const ARTIFACT_OUT = process.env.PROOF_DIR
  ? path.join(process.env.PROOF_DIR, "playwright-artifacts")
  : "test-results/customer-journey";

export default defineConfig({
  testMatch: ["**/customer-journey-acceptance.spec.ts"],
  fullyParallel: false,
  retries: 0,
  workers: 1,
  timeout: 600_000,
  outputDir: ARTIFACT_OUT,
  preserveOutput: "never",
  reporter: [["./tests/e2e/customer-journey-reporter.ts", { outputFile: JSON_OUT }]],
  use: {
    screenshot: "off",
    video: "off",
    trace: "off",
    serviceWorkers: "block",
    launchOptions: {
      ...(CHROME_PATH ? { executablePath: CHROME_PATH } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage",
        "--host-resolver-rules=MAP factorylm.com ~NOTFOUND, MAP www.factorylm.com ~NOTFOUND, MAP app.factorylm.com ~NOTFOUND, MAP cmms.factorylm.com ~NOTFOUND"],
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
