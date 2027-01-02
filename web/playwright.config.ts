import { defineConfig, devices } from "@playwright/test";
import {
  E2E_ORIGIN,
  E2E_PORTS,
  E2E_WORKERS,
  e2eOrigin,
} from "./test/e2ePort.ts";

/**
 * Viewport-independent specs (chunk boundaries, fonts, API/optimistic state,
 * fixed-viewport checks, and desktop-only hover/pointer tests) run once on
 * desktop instead of duplicating across mobile. Responsive, touch, and drawer
 * specs run on both desktop and mobile.
 */
const DESKTOP_ONLY_SPECS = [
  "**/app-update.spec.ts",
  "**/better-editions-workflows.spec.ts",
  "**/discover-chunks.spec.ts",
  "**/download-poll.spec.ts",
  "**/field-policy-optimistic.spec.ts",
  "**/following-integrations.spec.ts",
  "**/following-suggestions.spec.ts",
  "**/fonts.spec.ts",
  "**/identify-links.spec.ts",
  "**/identify-prefetch.spec.ts",
  "**/libraries-activity.spec.ts",
  "**/libraries-shelf-sync.spec.ts",
  "**/library-filters.spec.ts",
  "**/merge-rename.spec.ts",
  "**/series-preview.spec.ts",
  "**/settings-ehentai-test.spec.ts",
  "**/stale-tab.spec.ts",
  "**/startup-chunks.spec.ts",
  "**/tasks-details.spec.ts",
  "**/title-language.spec.ts",
  "**/update-volume-covers.spec.ts",
  "**/usage-notice.spec.ts",
];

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
    {
      name: "mobile",
      use: { ...devices["Pixel 7"] },
      testIgnore: DESKTOP_ONLY_SPECS,
    },
  ],
  webServer: E2E_PORTS.map((port) => ({
    command: "node --import ../scripts/ts-resolve-hook.mjs test/e2e-server.ts",
    env: { E2E_PORT: String(port) },
    url: `${e2eOrigin(port)}/api/auth/status`,
    reuseExistingServer: false,
  })),
});
