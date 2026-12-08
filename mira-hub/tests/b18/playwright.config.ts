import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  outputDir: "../../test-results/b18",
  timeout: 12 * 60_000,
  expect: { timeout: 20_000 },
  workers: 1,
  retries: 0,
  reporter: [["list"], ["json", { outputFile: "test-results/b18-scorecard.json" }]],
  use: {
    actionTimeout: 30_000,
    navigationTimeout: 45_000,
    screenshot: "only-on-failure",
    // Browser traces can contain test account credentials and session cookies.
    trace: "off",
    serviceWorkers: "block",
  },
  projects: [
    { name: "fixtures", testMatch: "oem-fixtures.spec.ts" },
    { name: "vfd-proof", testMatch: "vfd-proof.spec.ts" },
    {
      name: "desktop", testMatch: "hub-journey.spec.ts",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "phone", testMatch: "hub-journey.spec.ts",
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    },
  ],
});
