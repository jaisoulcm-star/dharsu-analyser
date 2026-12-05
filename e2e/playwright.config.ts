import { defineConfig } from "@playwright/test";

const baseURL = process.env.SENTINEL_DASHBOARD_URL ?? "http://127.0.0.1:3000";

export default defineConfig({
  testDir: "./tests",
  timeout: 45_000,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["json", { outputFile: "test-results.json" }]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure"
  },
  projects: [
    {
      name: "chrome",
      use: {
        browserName: "chromium",
        channel: "chrome",
        viewport: { width: 1440, height: 900 }
      }
    },
    {
      name: "webkit",
      use: {
        browserName: "webkit",
        viewport: { width: 1440, height: 900 }
      }
    }
  ]
});

