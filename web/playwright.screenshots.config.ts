import { defineConfig } from "@playwright/test";
import { E2E_ORIGIN } from "./test/e2ePort.ts";

// Regenerates the README screenshots in docs/screenshots from the real UI with
// fictional sample data. Run with `npm run screenshots` from the repo root.
export default defineConfig({
  testDir: "./test/screenshots",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: E2E_ORIGIN,
    colorScheme: "dark",
    deviceScaleFactor: 1,
  },
  webServer: {
    command: "node --import ../scripts/ts-resolve-hook.mjs test/e2e-server.ts",
    url: `${E2E_ORIGIN}/api/auth/status`,
    reuseExistingServer: false,
  },
});
