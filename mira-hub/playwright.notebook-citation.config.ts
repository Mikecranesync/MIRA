import { defineConfig, devices } from "@playwright/test";
import { fixtureOrigin, fixtureWebServer } from "./tests/local-fixtures/harness/fixture-harness.cjs";

const port = 3944;
process.env.FIXTURE_PORT = String(port);

export default defineConfig({
  testDir: "./tests/local-fixtures",
  testMatch: "notebook-citation.spec.ts",
  outputDir: "./test-results/notebook-citation",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  use: {
    ...devices["Desktop Chrome"],
    baseURL: fixtureOrigin(port),
    serviceWorkers: "block",
    screenshot: "only-on-failure",
    trace: "off",
  },
  projects: [
    { name: "phone-390x844", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { name: "phone-412x915", use: { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true } },
    { name: "phone-844x390", use: { viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true } },
    { name: "tablet-1280x800", use: { viewport: { width: 1280, height: 800 }, hasTouch: true } },
    { name: "desktop-1440x900", use: { viewport: { width: 1440, height: 900 } } },
  ],
  webServer: fixtureWebServer(port),
});
