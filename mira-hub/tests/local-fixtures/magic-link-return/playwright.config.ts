import { defineConfig, devices } from "@playwright/test";

const journey = process.env.MLR_SUITE === "journey";

/**
 * #5753 magic-link return browser test. LOCAL ONLY, TEST ONLY: it lives outside
 * tests/e2e, whose default config targets production, so the default suite never
 * collects it. It sits next to the spec, inside the test tree, not at the module root. Run it through its runner, which starts the disposable database,
 * the local Hub and the mail capture, then calls this config:
 *   cd mira-hub && bash tests/local-fixtures/magic-link-return/run.sh
 * There is no baseURL and no webServer: every URL in the spec is absolute and
 * loopback-only, and the runner owns the server.
 */
export default defineConfig({
  testDir: ".",
  testMatch: journey ? ["local-customer-journey.spec.ts"] : ["browser-isolation.spec.ts", "magic-link-return.spec.ts"],
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: "list",
  timeout: journey ? 180_000 : 30_000,
  use: { actionTimeout: journey ? 12_000 : 0, screenshot: journey ? "off" : "only-on-failure", video: "off", trace: "off" },
  projects: journey ? [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "phone", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
  ] : [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
