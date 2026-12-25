import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { compareSemver, isNewerVersion } from "../src/contracts/appUpdate.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-app-update-"));
process.env.HTOSHO_DATA_DIR = root;
const { AppUpdateManager } = await import("../src/services/appUpdate.js");

after(() => fs.rmSync(root, { recursive: true, force: true }));

test("semver parsing and comparison handle standard and prerelease versions", () => {
  assert.equal(compareSemver("4.2.0", "v4.2.0"), 0);
  assert.equal(compareSemver("4.2.0", "4.3.0"), -1);
  assert.equal(compareSemver("4.3.0", "4.2.9"), 1);
  assert.equal(compareSemver("4.3.0-rc.1", "4.3.0"), -1);
  assert.equal(compareSemver("4.3.0-rc.2", "4.3.0-rc.1"), 1);
  assert.equal(compareSemver("invalid", "4.2.0"), null);

  assert.equal(isNewerVersion("v4.3.0", "4.2.0"), true);
  assert.equal(isNewerVersion("4.2.0", "4.2.0"), false);
  assert.equal(isNewerVersion("4.1.9", "4.2.0"), false);
});

const fetchFn: typeof fetch = async () =>
  new Response(
    JSON.stringify({
      tag_name: "v4.3.0",
      name: "v4.3.0",
      body: "Release notes.",
      html_url: "https://github.com/hiranaka99/H-Tosho/releases/tag/v4.3.0",
      assets: [],
    }),
    { status: 200 }
  );

test("a newer release is reported with how this copy was installed", async () => {
  const checkout = path.join(root, "checkout");
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  for (const [installMode, appRoot, inDocker] of [
    ["docker", root, "1"],
    ["git", checkout, "0"],
    ["standalone", root, "0"],
  ] as const) {
    const manager = new AppUpdateManager({
      appRoot,
      dataDir: root,
      currentVersion: "4.2.0",
      env: { HTOSHO_IN_DOCKER: inDocker },
      isDevelopment: false,
      fetchFn,
    });
    const status = await manager.getStatus();
    assert.equal(status.installMode, installMode);
    assert.equal(status.updateAvailable, true);
    assert.equal(status.latestRelease?.tagName, "v4.3.0");
    assert.equal(status.dataDirectory, path.resolve(root));
  }
});
