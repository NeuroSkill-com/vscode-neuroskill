import { defineConfig } from "@playwright/test";

// Renders media/preview/*.html into media/screenshots/ (`npm run screenshots`).
export default defineConfig({
  testDir: ".",
  testMatch: "screenshots.spec.ts",
  timeout: 30000,
  retries: 0,
  use: {
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  outputDir: "../test-results/screenshots",
  reporter: [["list"]],
});
