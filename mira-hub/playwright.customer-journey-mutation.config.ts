/**
 * playwright.customer-journey-mutation.config.ts — Real-Chrome browser
 * deliberate failure-injection self-test for the customer-journey acceptance
 * suite (#5232). Runs strictly against an in-process 127.0.0.1 fault-injecting
 * harness (NEVER production, NEVER claimed as deployed staging proof).
 */

import fs from "node:fs";
import { defineConfig, devices } from "@playwright/test";

const CHROME_PATH =
  process.env.PLAYWRIGHT_CHROME_PATH ??
  (fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);

export default defineConfig({
  testMatch: ["**/customer-journey-mutation-proof.spec.ts"],
  fullyParallel: false,
  retries: 0,
  workers: 1,
  timeout: 45_000,
  reporter: [["list"]],
  use: {
    screenshot: "off",
    video: "off",
    trace: "off",
    launchOptions: {
      ...(CHROME_PATH ? { executablePath: CHROME_PATH } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    },
  },
  projects: [
    {
      name: "mutation-chrome",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
  ],
});
