import { defineConfig, devices } from "@playwright/test";
import { E2E_ORIGIN } from "./test/e2ePort.ts";

export default defineConfig({
  testDir: "./test/e2e",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: E2E_ORIGIN,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: "node --import tsx test/e2e-server.ts",
    url: `${E2E_ORIGIN}/api/auth/status`,
    reuseExistingServer: false,
  },
});
