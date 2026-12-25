import { defineConfig, devices } from "@playwright/test";
import {
  E2E_ORIGIN,
  E2E_PORTS,
  E2E_WORKERS,
  e2eOrigin,
} from "./test/e2ePort.ts";

export default defineConfig({
  testDir: "./test/e2e",
  // Specs that share server-side fixture state opt into `mode: "serial"`;
  // stateless route-mocked specs run and shard at test granularity.
  fullyParallel: true,
  workers: E2E_WORKERS,
  reporter: "list",
  use: {
    // Each worker loads this config itself, so this is its own server.
    baseURL: E2E_ORIGIN,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: E2E_PORTS.map((port) => ({
    command: "node --import ../scripts/ts-resolve-hook.mjs test/e2e-server.ts",
    env: { E2E_PORT: String(port) },
    url: `${e2eOrigin(port)}/api/auth/status`,
    reuseExistingServer: false,
  })),
});
