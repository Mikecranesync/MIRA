import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: ["staging-egress.spec.ts"],
  workers: 1,
  timeout: 15_000,
  use: { browserName: "chromium" },
});
