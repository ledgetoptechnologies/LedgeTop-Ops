import { defineConfig, devices } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default defineConfig({
  testDir: "./test/browser",
  testMatch: "client-website-preview.spec.ts",
  outputDir: join(process.env.CI_SHOTS ?? tmpdir(), "worker-operations-website-browser-results"),
  workers: 2,
  retries: 0,
  reporter: "line",
  use: {
    headless: true,
    serviceWorkers: "block",
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE },
  },
  projects: [
    { name: "chromium-desktop", use: { browserName: "chromium", viewport: { width: 1440, height: 1000 } } },
    { name: "chromium-mobile", use: { ...devices["iPhone 13"], browserName: "chromium", viewport: { width: 390, height: 844 } } },
  ],
});
