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

const BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/opt/ms-playwright";
const HAS_MATCHING_FFMPEG = (() => {
  try {
    const corePkg = path.join(process.cwd(), "node_modules", "playwright-core", "browsers.json");
    if (!fs.existsSync(corePkg)) return false;
    const json = JSON.parse(fs.readFileSync(corePkg, "utf8")) as {
      browsers?: Array<{ name?: string; revision?: string }>;
    };
    const rev = json.browsers?.find((b) => b.name === "ffmpeg")?.revision;
    return Boolean(rev && fs.existsSync(path.join(BROWSERS_PATH, `ffmpeg-${rev}`, "ffmpeg-linux")));
  } catch {
    return false;
  }
})();

const VIDEO_MODE =
  process.env.REQUIRE_VIDEO === "1" || HAS_MATCHING_FFMPEG ? "on" : "off";

export default defineConfig({
  testMatch: ["**/customer-journey-acceptance.spec.ts"],
  fullyParallel: false,
  retries: 0,
  workers: 1,
  timeout: 180_000,
  outputDir: ARTIFACT_OUT,
  reporter: JSON_OUT ? [["list"], ["json", { outputFile: JSON_OUT }]] : [["list"]],
  use: {
    screenshot: "on",
    video: VIDEO_MODE,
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
