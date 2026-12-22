import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import {
  compareSemver,
  evaluateDockerCompatibility,
  isNewerVersion,
  satisfiesMinNodeVersion,
  UPDATE_BUNDLE_ASSET_NAME,
  UPDATE_MANIFEST_ASSET_NAME,
  type ReleaseUpdateManifest,
  type RuntimeManifest,
} from "../src/contracts/appUpdate.js";
import {
  selectBootTarget,
  type ActiveBundlePointer,
} from "../src/bootstrap.js";
import { migrateSchema } from "../src/db/migrations.js";
import { buildZip } from "../src/downloader/zip.js";

const dbRoot = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-app-update-db-"));
process.env.HTOSHO_DATA_DIR = dbRoot;
const { initDb, getDb, schema, closeDb } = await import("../src/db/index.js");
const { AppUpdateManager, extractUpdateBundleZip } =
  await import("../src/services/appUpdate.js");
const { createAppUpdateRoutes } =
  await import("../src/routes/api/appUpdate.js");

after(() => {
  closeDb();
  fs.rmSync(dbRoot, { recursive: true, force: true });
});

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRuntimeManifest(
  overrides: Partial<RuntimeManifest> = {}
): RuntimeManifest {
  return {
    version: "4.2.0",
    nodeVersion: "22.22.0",
    minNodeVersion: "22.22.0",
    platform: "linux",
    arch: "x64",
    dockerfileSha256: HASH_A,
    runtimeDepsSha256: HASH_B,
    inDocker: true,
    ...overrides,
  };
}

function makeReleaseManifest(
  overrides: Partial<ReleaseUpdateManifest> = {}
): ReleaseUpdateManifest {
  return {
    version: "4.3.0",
    tag: "v4.3.0",
    minNodeVersion: "22.22.0",
    dockerfileSha256: HASH_A,
    runtimeDepsSha256: HASH_B,
    bundleAssetName: UPDATE_BUNDLE_ASSET_NAME,
    bundleSha256: HASH_C,
    bundleSize: 1024,
    requiresImageReplacement: false,
    imageReplacementReason: null,
    ...overrides,
  };
}

function createSampleBundleZip(
  version: string,
  asset: Buffer = Buffer.alloc(0)
): {
  zip: Buffer;
  sha256: string;
} {
  const zip = buildZip([
    { name: "web/dist/asset.png", data: asset },
    {
      name: "package.json",
      data: Buffer.from(JSON.stringify({ name: "h-tosho", version })),
    },
    {
      name: "server/package.json",
      data: Buffer.from(JSON.stringify({ name: "@h-tosho/server", version })),
    },
    {
      name: "server/dist/index.js",
      data: Buffer.from(`console.log("H-Tosho ${version}");\n`),
    },
    {
      name: "web/dist/index.html",
      data: Buffer.from(`<!doctype html><title>H-Tosho ${version}</title>\n`),
    },
  ]);
  const sha256 = createHash("sha256").update(zip).digest("hex");
  return { zip, sha256 };
}

test("semver parsing, comparison, and Node engine checks handle standard and prerelease versions", () => {
  assert.equal(compareSemver("4.2.0", "v4.2.0"), 0);
  assert.equal(compareSemver("4.2.0", "4.3.0"), -1);
  assert.equal(compareSemver("4.3.0", "4.2.9"), 1);
  assert.equal(compareSemver("4.3.0-rc.1", "4.3.0"), -1);
  assert.equal(compareSemver("4.3.0-rc.2", "4.3.0-rc.1"), 1);
  assert.equal(compareSemver("invalid", "4.2.0"), null);

  assert.equal(isNewerVersion("v4.3.0", "4.2.0"), true);
  assert.equal(isNewerVersion("4.2.0", "4.2.0"), false);
  assert.equal(isNewerVersion("4.1.9", "4.2.0"), false);

  assert.equal(satisfiesMinNodeVersion("22.22.0", ">=22.22.0"), true);
  assert.equal(satisfiesMinNodeVersion("24.0.0", ">=22.22.0"), true);
  assert.equal(satisfiesMinNodeVersion("22.10.0", ">=22.22.0"), false);
});

test("evaluateDockerCompatibility allows compatible in-app updates and flags every image-replacement cause", () => {
  const ok = evaluateDockerCompatibility({
    nodeVersion: "22.22.0",
    bootstrapped: true,
    localRuntime: makeRuntimeManifest(),
    releaseManifest: makeReleaseManifest(),
    hasBundleAsset: true,
    dataDirWritable: true,
  });
  assert.deepEqual(ok, []);

  const dockerfileChanged = evaluateDockerCompatibility({
    nodeVersion: "22.22.0",
    bootstrapped: true,
    localRuntime: makeRuntimeManifest({ dockerfileSha256: HASH_A }),
    releaseManifest: makeReleaseManifest({ dockerfileSha256: HASH_C }),
    hasBundleAsset: true,
    dataDirWritable: true,
  });
  assert.deepEqual(
    dockerfileChanged.map((r) => r.code),
    ["dockerfile-changed"]
  );

  const depsAndNodeChanged = evaluateDockerCompatibility({
    nodeVersion: "22.22.0",
    bootstrapped: true,
    localRuntime: makeRuntimeManifest({ runtimeDepsSha256: HASH_B }),
    releaseManifest: makeReleaseManifest({
      runtimeDepsSha256: HASH_C,
      minNodeVersion: "24.0.0",
      requiresImageReplacement: true,
      imageReplacementReason: "SQLite native driver upgraded.",
    }),
    hasBundleAsset: true,
    dataDirWritable: true,
  });
  assert.deepEqual(
    depsAndNodeChanged.map((r) => r.code),
    [
      "release-requires-image",
      "node-version-unsupported",
      "runtime-deps-changed",
    ]
  );
  assert.match(depsAndNodeChanged[0].summary, /SQLite native driver upgraded/);

  const legacyWithoutBundle = evaluateDockerCompatibility({
    nodeVersion: "22.22.0",
    bootstrapped: false,
    localRuntime: null,
    releaseManifest: null,
    hasBundleAsset: false,
    dataDirWritable: false,
  });
  assert.deepEqual(
    legacyWithoutBundle.map((r) => r.code),
    ["legacy-image", "missing-update-bundle", "data-dir-readonly"]
  );
});

test("selectBootTarget boots valid newer bundles and cleans up superseded or incompatible ones", () => {
  const root = makeTempDir("htosho-boot-");
  const appRoot = path.join(root, "app");
  const dataDir = path.join(root, "data");
  const builtinEntry = path.join(appRoot, "server", "dist", "index.js");
  fs.mkdirSync(path.dirname(builtinEntry), { recursive: true });
  fs.writeFileSync(builtinEntry, "// builtin\n");
  fs.writeFileSync(
    path.join(appRoot, "server", "package.json"),
    JSON.stringify({ version: "4.2.0" })
  );
  fs.writeFileSync(
    path.join(appRoot, "runtime-manifest.json"),
    JSON.stringify(makeRuntimeManifest())
  );

  // No pointer yet -> built-in.
  assert.equal(
    selectBootTarget({ appRoot, builtinEntry, dataDir }).entryPath,
    builtinEntry
  );

  // Valid staged bundle for 4.3.0 -> boots bundle.
  const bundleDir = path.join(dataDir, "updates", "v4.3.0");
  fs.mkdirSync(path.join(bundleDir, "server", "dist"), { recursive: true });
  fs.mkdirSync(path.join(bundleDir, "web", "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(bundleDir, "server", "dist", "index.js"),
    "// bundle 4.3.0\n"
  );
  fs.writeFileSync(
    path.join(bundleDir, "web", "dist", "index.html"),
    "<html></html>"
  );
  const pointer: ActiveBundlePointer = {
    version: "4.3.0",
    bundleDir,
    installedAt: new Date().toISOString(),
    baseImageVersion: "4.2.0",
    baseDockerfileSha256: HASH_A,
    baseRuntimeDepsSha256: HASH_B,
  };
  fs.writeFileSync(
    path.join(dataDir, "updates", "active.json"),
    JSON.stringify(pointer)
  );

  const selected = selectBootTarget({ appRoot, builtinEntry, dataDir });
  assert.equal(selected.activeBundleVersion, "4.3.0");
  assert.equal(
    selected.entryPath,
    path.join(bundleDir, "server", "dist", "index.js")
  );

  // Upgrade the base image to 4.3.0 -> stale bundle is removed and built-in boots.
  fs.writeFileSync(
    path.join(appRoot, "server", "package.json"),
    JSON.stringify({ version: "4.3.0" })
  );
  const afterImageUpgrade = selectBootTarget({
    appRoot,
    builtinEntry,
    dataDir,
  });
  assert.equal(afterImageUpgrade.entryPath, builtinEntry);
  assert.equal(afterImageUpgrade.activeBundleDir, null);
  assert.equal(
    fs.existsSync(path.join(dataDir, "updates", "active.json")),
    false
  );
  assert.equal(fs.existsSync(bundleDir), false);
});

test("the bootstrapper starts when its own path goes through a link", async () => {
  const root = makeTempDir("htosho-bootstrap-link-");
  const serverDir = path.resolve(import.meta.dirname, "..");
  const linkedSource = path.join(root, "linked-src");
  fs.symlinkSync(
    path.join(serverDir, "src"),
    linkedSource,
    process.platform === "win32" ? "junction" : "dir"
  );
  // A staged bundle newer than this checkout, whose server only says it ran.
  const dataDir = path.join(root, "data");
  const bundleDir = path.join(dataDir, "updates", "v999.0.0");
  fs.mkdirSync(path.join(bundleDir, "server", "dist"), { recursive: true });
  fs.mkdirSync(path.join(bundleDir, "web", "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(bundleDir, "server", "dist", "index.js"),
    'console.log("staged bundle ran");\n'
  );
  fs.writeFileSync(path.join(bundleDir, "web", "dist", "index.html"), "");
  const pointer: ActiveBundlePointer = {
    version: "999.0.0",
    bundleDir,
    installedAt: new Date().toISOString(),
    baseImageVersion: null,
    baseDockerfileSha256: null,
    baseRuntimeDepsSha256: null,
  };
  fs.writeFileSync(
    path.join(dataDir, "updates", "active.json"),
    JSON.stringify(pointer)
  );

  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", path.join(linkedSource, "bootstrap.ts")],
    { cwd: serverDir, env: { ...process.env, HTOSHO_DATA_DIR: dataDir } }
  );
  assert.match(stdout, /staged bundle ran/);
});

test("extractUpdateBundleZip extracts valid archives and rejects zip-slip entries", async () => {
  const dir = makeTempDir("htosho-zip-");
  const { zip } = createSampleBundleZip("4.3.0");
  const validZipPath = path.join(dir, "valid.zip");
  fs.writeFileSync(validZipPath, zip);
  const outDir = path.join(dir, "out");
  await extractUpdateBundleZip(validZipPath, outDir);
  assert.equal(
    fs.existsSync(path.join(outDir, "server", "dist", "index.js")),
    true
  );
  assert.equal(
    fs.existsSync(path.join(outDir, "web", "dist", "index.html")),
    true
  );

  const evilZipPath = path.join(dir, "evil.zip");
  fs.writeFileSync(
    evilZipPath,
    buildZip([{ name: "../escape.txt", data: Buffer.from("nope") }])
  );
  await assert.rejects(
    () => extractUpdateBundleZip(evilZipPath, path.join(dir, "evil-out")),
    /Path traversal entry rejected/
  );
});

test("bundle extraction rejects corrupt CRCs, out-of-bounds payloads and forged sizes", async (t) => {
  const dir = makeTempDir("htosho-corrupt-update-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bundle.zip");
  const zip = buildZip([
    { name: "index.js", data: Buffer.from("abc".repeat(1000)) },
  ]);
  const central = zip.readUInt32LE(zip.length - 6);
  for (const [field, value, error] of [
    [16, 0, /CRC mismatch/],
    [20, zip.length, /extends past end/],
    [24, 1, /size mismatch/],
    [24, 201 * 1024 * 1024, /maximum uncompressed size/],
  ] as const) {
    const corrupt = Buffer.from(zip);
    corrupt.writeUInt32LE(value, central + field);
    fs.writeFileSync(file, corrupt);
    await assert.rejects(
      extractUpdateBundleZip(file, path.join(dir, `out-${field}-${value}`)),
      error
    );
  }
});

test("Docker update caches write probes, verifies SHA-256, stages active pointer, and restarts", async (t) => {
  const writes = t.mock.method(fs.promises, "writeFile");
  const probes = () =>
    writes.mock.calls.filter(({ arguments: [file] }) =>
      path.basename(String(file)).startsWith(".write-probe-")
    ).length;
  const download = Promise.withResolvers<void>();
  const open = fs.promises.open;
  let downloadWrites: (() => number) | undefined;
  t.mock.method(
    fs.promises,
    "open",
    async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith(".part")) {
        const write = t.mock.method(handle, "write");
        downloadWrites = () => write.mock.callCount();
      }
      return handle;
    }
  );
  const root = makeTempDir("htosho-docker-ok-");
  const appRoot = path.join(root, "app");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(appRoot, "node_modules"), { recursive: true });
  fs.writeFileSync(
    path.join(appRoot, "runtime-manifest.json"),
    JSON.stringify(makeRuntimeManifest())
  );

  const asset = randomBytes(600_000);
  const { zip, sha256 } = createSampleBundleZip("4.3.0", asset);
  const manifest = makeReleaseManifest({
    bundleSha256: sha256,
    bundleSize: zip.length,
  });

  let restarted = false;
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/releases/latest")) {
      return new Response(
        JSON.stringify({
          tag_name: "v4.3.0",
          name: "v4.3.0",
          body: "Bug fixes and UI polish.",
          html_url: "https://github.com/hiranaka99/H-Tosho/releases/tag/v4.3.0",
          published_at: "2026-11-25T10:00:00Z",
          assets: [
            {
              name: UPDATE_MANIFEST_ASSET_NAME,
              browser_download_url:
                "https://github.com/hiranaka99/H-Tosho/releases/download/v4.3.0/h-tosho-update-manifest.json",
              size: 300,
            },
            {
              name: UPDATE_BUNDLE_ASSET_NAME,
              browser_download_url:
                "https://github.com/hiranaka99/H-Tosho/releases/download/v4.3.0/h-tosho-update-bundle.zip",
              size: zip.length,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url.endsWith(UPDATE_MANIFEST_ASSET_NAME)) {
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith(UPDATE_BUNDLE_ASSET_NAME)) {
      await download.promise;
      const stream = new ReadableStream({
        start(controller) {
          for (let i = 0; i < zip.length; i += 8192)
            controller.enqueue(zip.subarray(i, i + 8192));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(zip.length) },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const manager = new AppUpdateManager({
    appRoot,
    dataDir,
    currentVersion: "4.2.0",
    nodeVersion: "22.22.0",
    env: {
      HTOSHO_IN_DOCKER: "1",
      HTOSHO_BOOTSTRAPPED: "1",
      HTOSHO_BASE_IMAGE_VERSION: "4.2.0",
    },
    fetchFn,
    getActiveWork: () => ({ jobs: 0, downloads: 0 }),
    onRestartRequested: () => {
      restarted = true;
    },
    restartDelayMs: 10,
  });

  const status = await manager.getStatus({ force: true });
  assert.equal(status.installMode, "docker");
  assert.equal(status.updateAvailable, true);
  assert.equal(status.canUpdateInApp, true);
  assert.equal(status.docker?.requiresImageReplacement, false);

  const routes = createAppUpdateRoutes(manager);
  const applyRes = await routes.request("/app-update/apply", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ targetVersion: "4.3.0" }),
  });
  assert.equal(applyRes.status, 202);
  const initial = probes();
  assert.ok(initial > 0);
  for (let i = 0; i < 4; i++) {
    assert.equal((await routes.request("/app-update/status")).status, 200);
  }
  assert.equal(probes(), initial);
  assert.equal(
    (await routes.request("/app-update/check", { method: "POST" })).status,
    200
  );
  assert.equal((await manager.getStatus()).canUpdateInApp, true);
  assert.equal(probes(), initial + 1);
  download.resolve();

  // Wait for async download/extract/restart to settle.
  for (let i = 0; i < 40; i++) {
    const current = await manager.getStatus();
    if (
      current.progress.phase === "restarting" ||
      current.progress.phase === "failed"
    )
      break;
    await new Promise((r) => setTimeout(r, 25));
  }

  const finalStatus = await manager.getStatus();
  assert.equal(
    finalStatus.progress.phase,
    "restarting",
    finalStatus.progress.error ?? "update did not reach restarting"
  );
  const pointer = JSON.parse(
    fs.readFileSync(path.join(dataDir, "updates", "active.json"), "utf8")
  ) as ActiveBundlePointer;
  assert.equal(pointer.version, "4.3.0");
  assert.deepEqual(
    fs.readFileSync(path.join(pointer.bundleDir, "web/dist/asset.png")),
    asset
  );
  assert.equal(downloadWrites?.(), 3);
  assert.equal(
    fs.existsSync(path.join(pointer.bundleDir, "node_modules")),
    true
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(restarted, true);
});

test("Docker release requiring image replacement warns clearly and blocks in-app apply with 409", async () => {
  const root = makeTempDir("htosho-docker-replace-");
  const appRoot = path.join(root, "app");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(appRoot, { recursive: true });
  fs.writeFileSync(
    path.join(appRoot, "runtime-manifest.json"),
    JSON.stringify(
      makeRuntimeManifest({
        dockerfileSha256: HASH_A,
        runtimeDepsSha256: HASH_B,
      })
    )
  );

  const manifest = makeReleaseManifest({
    dockerfileSha256: HASH_C,
    runtimeDepsSha256: HASH_C,
  });
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/releases/latest")) {
      return new Response(
        JSON.stringify({
          tag_name: "v4.3.0",
          name: "v4.3.0",
          body: "Upgraded base image and better-sqlite3.",
          html_url: "https://github.com/hiranaka99/H-Tosho/releases/tag/v4.3.0",
          assets: [
            {
              name: UPDATE_MANIFEST_ASSET_NAME,
              browser_download_url:
                "https://github.com/hiranaka99/H-Tosho/releases/download/v4.3.0/h-tosho-update-manifest.json",
              size: 300,
            },
            {
              name: UPDATE_BUNDLE_ASSET_NAME,
              browser_download_url:
                "https://github.com/hiranaka99/H-Tosho/releases/download/v4.3.0/h-tosho-update-bundle.zip",
              size: 1024,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify(manifest), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const manager = new AppUpdateManager({
    appRoot,
    dataDir,
    currentVersion: "4.2.0",
    nodeVersion: "22.22.0",
    env: { HTOSHO_IN_DOCKER: "1", HTOSHO_BOOTSTRAPPED: "1" },
    fetchFn,
    getActiveWork: () => ({ jobs: 0, downloads: 0 }),
  });

  const routes = createAppUpdateRoutes(manager);
  const statusRes = await routes.request("/app-update/status");
  assert.equal(statusRes.status, 200);
  const status = (await statusRes.json()) as {
    canUpdateInApp: boolean;
    docker: { requiresImageReplacement: boolean; reasons: { code: string }[] };
  };
  assert.equal(status.canUpdateInApp, false);
  assert.equal(status.docker.requiresImageReplacement, true);
  assert.deepEqual(
    status.docker.reasons.map((r) => r.code),
    ["dockerfile-changed", "runtime-deps-changed"]
  );

  const applyRes = await routes.request("/app-update/apply", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ targetVersion: "4.3.0" }),
  });
  assert.equal(applyRes.status, 409);
  const errBody = (await applyRes.json()) as { error: string };
  assert.match(errBody.error, /replacing the Docker image/i);
});

test("bundle checksum mismatch fails safely without writing active.json or restarting", async () => {
  const root = makeTempDir("htosho-bad-sha-");
  const appRoot = path.join(root, "app");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(appRoot, { recursive: true });
  fs.writeFileSync(
    path.join(appRoot, "runtime-manifest.json"),
    JSON.stringify(makeRuntimeManifest())
  );

  const { zip } = createSampleBundleZip("4.3.0");
  const manifest = makeReleaseManifest({
    bundleSha256: "0".repeat(64),
    bundleSize: zip.length,
  });
  let restarted = false;

  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/releases/latest")) {
      return new Response(
        JSON.stringify({
          tag_name: "v4.3.0",
          name: "v4.3.0",
          assets: [
            {
              name: UPDATE_MANIFEST_ASSET_NAME,
              browser_download_url:
                "https://github.com/hiranaka99/H-Tosho/releases/download/v4.3.0/h-tosho-update-manifest.json",
              size: 300,
            },
            {
              name: UPDATE_BUNDLE_ASSET_NAME,
              browser_download_url:
                "https://github.com/hiranaka99/H-Tosho/releases/download/v4.3.0/h-tosho-update-bundle.zip",
              size: zip.length,
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.endsWith(UPDATE_MANIFEST_ASSET_NAME))
      return new Response(JSON.stringify(manifest), { status: 200 });
    return new Response(new Uint8Array(zip), { status: 200 });
  };

  const manager = new AppUpdateManager({
    appRoot,
    dataDir,
    currentVersion: "4.2.0",
    nodeVersion: "22.22.0",
    env: { HTOSHO_IN_DOCKER: "1", HTOSHO_BOOTSTRAPPED: "1" },
    fetchFn,
    getActiveWork: () => ({ jobs: 0, downloads: 0 }),
    onRestartRequested: () => {
      restarted = true;
    },
  });

  await manager.startUpdate("4.3.0");
  for (let i = 0; i < 40; i++) {
    const s = await manager.getStatus();
    if (s.progress.phase === "failed") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const final = await manager.getStatus();
  assert.equal(final.progress.phase, "failed");
  assert.match(final.progress.error ?? "", /Checksum verification failed/);
  assert.equal(
    fs.existsSync(path.join(dataDir, "updates", "active.json")),
    false
  );
  assert.equal(restarted, false);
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

test("Git update polls reuse status until refresh, expiry or completion", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const root = makeTempDir("htosho-git-poll-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".git"));
  const fetching = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let probes = 0;
  let dirty = false;
  const manager = new AppUpdateManager({
    appRoot: root,
    dataDir: root,
    currentVersion: "4.2.0",
    env: { HTOSHO_IN_DOCKER: "0" },
    isDevelopment: false,
    fetchFn,
    execFn: async (_, args) => {
      if (args[0] === "status") {
        probes++;
        return { stdout: dirty ? " M package.json" : "", stderr: "" };
      }
      if (args[0] === "fetch") {
        fetching.resolve();
        await resume.promise;
      }
      return { stdout: "", stderr: "" };
    },
    getActiveWork: () => ({ jobs: 0, downloads: 0 }),
  });
  const routes = createAppUpdateRoutes(manager);
  const poll = async (query = "") => {
    const response = await routes.request("/app-update/status" + query);
    assert.equal(response.status, 200);
    return (await response.json()) as {
      canUpdateInApp: boolean;
      progress: { phase: string };
    };
  };
  await manager.startUpdate();
  await fetching.promise;
  const initial = probes;
  dirty = true;
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(1000);
    assert.equal((await poll()).canUpdateInApp, true);
  }
  assert.equal(probes, initial);
  assert.equal((await poll("?refresh=1")).canUpdateInApp, false);
  dirty = false;
  assert.equal((await poll()).canUpdateInApp, false);
  assert.equal(probes, initial + 1);
  t.mock.timers.tick(30_000);
  assert.equal((await poll()).canUpdateInApp, true);
  assert.equal(probes, initial + 2);

  dirty = true;
  resume.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  const done = await poll();
  assert.equal(done.progress.phase, "restarting");
  assert.equal(done.canUpdateInApp, false);
});

test("Git checkout updates cleanly, blocks on active work, and rolls back on build failure", async () => {
  const root = makeTempDir("htosho-git-");
  const appRoot = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(appRoot, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(appRoot, "package.json"),
    JSON.stringify({ version: "4.2.0", engines: { node: ">=22.22.0" } })
  );
  fs.writeFileSync(path.join(appRoot, "package-lock.json"), "{}");

  const commands: string[] = [];
  let failBuild = true;
  let activeJobs = 1;
  let restarted = false;

  const execFn = async (cmd: string, args: string[]) => {
    commands.push(`${cmd} ${args.join(" ")}`);
    if (cmd === "git" && args[0] === "status")
      return { stdout: "", stderr: "" };
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref")
      return { stdout: "main\n", stderr: "" };
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD")
      return { stdout: "abc1234\n", stderr: "" };
    if (
      cmd.startsWith("npm") &&
      args[0] === "run" &&
      args[1] === "build" &&
      failBuild
    ) {
      throw new Error("tsc failed");
    }
    return { stdout: "", stderr: "" };
  };

  const manager = new AppUpdateManager({
    appRoot,
    dataDir,
    currentVersion: "4.2.0",
    nodeVersion: "22.22.0",
    env: { HTOSHO_IN_DOCKER: "0" },
    isDevelopment: false,
    fetchFn,
    execFn,
    getActiveWork: () => ({ jobs: activeJobs, downloads: 0 }),
    onRestartRequested: () => {
      restarted = true;
    },
    restartDelayMs: 5,
  });

  // Blocked while active jobs exist.
  await assert.rejects(() => manager.startUpdate("4.3.0"), /1 active task/);

  // Build fails -> rolls back git to main @ abc1234.
  activeJobs = 0;
  await manager.startUpdate("4.3.0");
  for (let i = 0; i < 40; i++) {
    if ((await manager.getStatus()).progress.phase === "failed") break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal((await manager.getStatus()).progress.phase, "failed");
  assert.ok(
    commands.includes("git checkout main"),
    "must restore previous branch on failure"
  );
  assert.ok(
    commands.includes("git reset --hard abc1234"),
    "must restore previous SHA on failure"
  );
  assert.equal(restarted, false);

  // Retry succeeds -> triggers restart.
  failBuild = false;
  await manager.startUpdate("4.3.0");
  for (let i = 0; i < 40; i++) {
    if ((await manager.getStatus()).progress.phase === "restarting") break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal((await manager.getStatus()).progress.phase, "restarting");
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(restarted, true);
});

test("two update requests at once start a single update", async () => {
  const root = makeTempDir("htosho-git-twice-");
  const appRoot = path.join(root, "repo");
  fs.mkdirSync(path.join(appRoot, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(appRoot, "package.json"),
    JSON.stringify({ version: "4.2.0", engines: { node: ">=22.22.0" } })
  );
  const commands: string[] = [];
  const execFn = async (cmd: string, args: string[]) => {
    commands.push(`${cmd} ${args.join(" ")}`);
    // Every command takes a moment, as a real git or npm does.
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref")
      return { stdout: "main\n", stderr: "" };
    return { stdout: "", stderr: "" };
  };
  const manager = new AppUpdateManager({
    appRoot,
    dataDir: path.join(root, "data"),
    currentVersion: "4.2.0",
    nodeVersion: "22.22.0",
    env: { HTOSHO_IN_DOCKER: "0" },
    isDevelopment: false,
    fetchFn,
    execFn,
    getActiveWork: () => ({ jobs: 0, downloads: 0 }),
    onRestartRequested: () => {},
    restartDelayMs: 5,
  });

  const results = await Promise.allSettled([
    manager.startUpdate("4.3.0"),
    manager.startUpdate("4.3.0"),
  ]);
  assert.deepEqual(results.map((result) => result.status).toSorted(), [
    "fulfilled",
    "rejected",
  ]);
  const refused = results.find((result) => result.status === "rejected");
  assert.match(String(refused?.reason), /already in progress/);
  for (let i = 0; i < 100; i++) {
    if ((await manager.getStatus()).progress.phase === "restarting") break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal((await manager.getStatus()).progress.phase, "restarting");
  assert.equal(
    commands.filter((command) => command === "git fetch --tags origin").length,
    1,
    "the release is fetched and built once"
  );
});

test("rollback notice is surfaced in status and cleared asynchronously before dismissal returns", async (t) => {
  const root = makeTempDir("htosho-rollback-");
  const appRoot = path.join(root, "app");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "updates"), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "updates", "rollback.json"),
    JSON.stringify({
      version: "4.3.0",
      rolledBackAt: new Date().toISOString(),
      exitCode: 1,
    })
  );

  const manager = new AppUpdateManager({
    appRoot,
    dataDir,
    currentVersion: "4.2.0",
    env: { HTOSHO_IN_DOCKER: "1", HTOSHO_UPDATE_CHECK_DISABLED: "1" },
    getActiveWork: () => ({ jobs: 0, downloads: 0 }),
  });
  const routes = createAppUpdateRoutes(manager);

  const first = (await (await routes.request("/app-update/status")).json()) as {
    rolledBackVersion: string | null;
  };
  assert.equal(first.rolledBackVersion, "4.3.0");

  const syncRemovals = t.mock.method(fs, "rmSync");
  const dismiss = await routes.request("/app-update/dismiss-rollback", {
    method: "POST",
  });
  assert.equal(dismiss.status, 200);
  assert.equal(syncRemovals.mock.callCount(), 0);
  assert.equal(
    fs.existsSync(path.join(dataDir, "updates", "rollback.json")),
    false
  );

  const second = (await (
    await routes.request("/app-update/status")
  ).json()) as { rolledBackVersion: string | null };
  assert.equal(second.rolledBackVersion, null);
});

for (const pending of [true, false])
  test(`the notice of a rolled-back update ${pending ? "names the database copy it made" : "names no copy when it made none"}`, async () => {
    const root = makeTempDir("htosho-rollback-copy-");
    const serverDir = path.resolve(import.meta.dirname, "..");
    const dataDir = path.join(root, "data");
    const backupsDir = path.join(dataDir, "backups");
    const earlier = path.join(backupsDir, "htosho-2026-01-01T00-00-00-000Z.db");
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.writeFileSync(earlier, "");
    const db = new Database(path.join(dataDir, "htosho.db"));
    migrateSchema(db);
    if (pending) db.exec("DELETE FROM schema_migrations WHERE version >= 34");
    db.close();

    // A staged bundle that opens the database like the real server, then crashes.
    const bundleDir = path.join(dataDir, "updates", "v999.0.0");
    fs.mkdirSync(path.join(bundleDir, "server", "dist"), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, "web", "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(bundleDir, "server", "package.json"),
      '{"type":"module"}'
    );
    const dbModule = pathToFileURL(path.join(serverDir, "src/db/index.ts"));
    fs.writeFileSync(
      path.join(bundleDir, "server", "dist", "index.js"),
      `import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))};
      register();
      const { initDb } = await import(${JSON.stringify(dbModule.href)});
      initDb();
      process.exit(1);`
    );
    fs.writeFileSync(path.join(bundleDir, "web", "dist", "index.html"), "");
    fs.writeFileSync(
      path.join(dataDir, "updates", "active.json"),
      JSON.stringify({ version: "999.0.0", bundleDir })
    );
    // The version it goes back to is not built in a checkout, so this fails too.
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "src/bootstrap.ts"],
        {
          cwd: serverDir,
          env: { ...process.env, HTOSHO_DATA_DIR: dataDir },
          timeout: 30_000,
        }
      ),
      /rolling back to base image/
    );

    const status = await new AppUpdateManager({
      appRoot: path.join(root, "app"),
      dataDir,
      currentVersion: "4.2.0",
      env: { HTOSHO_IN_DOCKER: "1", HTOSHO_UPDATE_CHECK_DISABLED: "1" },
      getActiveWork: () => ({ jobs: 0, downloads: 0 }),
    }).getStatus();
    assert.equal(status.rolledBackVersion, "999.0.0");
    const made = fs
      .readdirSync(backupsDir)
      .map((name) => path.join(backupsDir, name))
      .filter((file) => file !== earlier);
    assert.equal(made.length, pending ? 1 : 0);
    assert.equal(status.rolledBackDatabaseCopy, pending ? made[0] : null);
  });

test("Docker status skips writability probe when no update is available and flags read-only updates dir when an update exists", async () => {
  const root = makeTempDir("htosho-probe-");
  try {
    const appRoot = path.join(root, "app");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(appRoot, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(appRoot, "runtime-manifest.json"),
      JSON.stringify(makeRuntimeManifest())
    );

    let tag = "v4.2.0";
    const probeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/releases/latest")) {
        return new Response(
          JSON.stringify({
            tag_name: tag,
            name: tag,
            assets: [
              {
                name: UPDATE_MANIFEST_ASSET_NAME,
                browser_download_url: `https://github.com/hiranaka99/H-Tosho/releases/download/${tag}/h-tosho-update-manifest.json`,
                size: 300,
              },
              {
                name: UPDATE_BUNDLE_ASSET_NAME,
                browser_download_url: `https://github.com/hiranaka99/H-Tosho/releases/download/${tag}/h-tosho-update-bundle.zip`,
                size: 1024,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify(makeReleaseManifest({ version: tag.slice(1), tag })),
        { status: 200 }
      );
    };

    const manager = new AppUpdateManager({
      appRoot,
      dataDir,
      currentVersion: "4.2.0",
      nodeVersion: "22.22.0",
      env: { HTOSHO_IN_DOCKER: "1", HTOSHO_BOOTSTRAPPED: "1" },
      fetchFn: probeFetch,
      getActiveWork: () => ({ jobs: 0, downloads: 0 }),
    });

    const upToDate = await manager.getStatus({ force: true });
    assert.equal(upToDate.updateAvailable, false);
    assert.equal(upToDate.docker?.requiresImageReplacement, false);
    assert.equal(
      fs.existsSync(path.join(dataDir, "updates")),
      false,
      "updates directory / probe file must not be created when no update is available"
    );

    // When an update is available and updatesDir cannot be created/written, report data-dir-readonly.
    fs.writeFileSync(path.join(dataDir, "updates"), "blocked-by-file");
    tag = "v4.3.0";
    const readonlyStatus = await manager.getStatus({ force: true });
    assert.equal(readonlyStatus.updateAvailable, true);
    assert.equal(readonlyStatus.canUpdateInApp, false);
    assert.ok(
      readonlyStatus.docker?.reasons.some(
        (reason) => reason.code === "data-dir-readonly"
      )
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("app-update activeWork counts active tasks and downloads via SQL even past 100 completed rows", async () => {
  initDb();
  const db = getDb();
  db.delete(schema.downloadQueue).run();
  db.delete(schema.jobs).run();

  // Insert active/other rows FIRST so they receive lower IDs and fall outside downloadQueue.list(100) DESC.
  db.insert(schema.downloadQueue)
    .values([
      {
        source: "hitomi",
        galleryId: "q-1",
        status: "queued",
        outputFormat: "cbz",
      },
      {
        source: "hitomi",
        galleryId: "q-2",
        status: "queued",
        outputFormat: "cbz",
      },
      {
        source: "hitomi",
        galleryId: "dl-1",
        status: "downloading",
        outputFormat: "cbz",
      },
      {
        source: "hitomi",
        galleryId: "p-1",
        status: "paused",
        outputFormat: "cbz",
      },
      {
        source: "hitomi",
        galleryId: "f-1",
        status: "failed",
        outputFormat: "cbz",
      },
      ...Array.from({ length: 110 }, (_, idx) => ({
        source: "hitomi",
        galleryId: `done-${idx}`,
        status: "completed",
        outputFormat: "cbz",
      })),
    ])
    .run();

  db.insert(schema.jobs)
    .values([
      { type: "scan-new", payloadJson: "{}", status: "running" },
      { type: "scan-new", payloadJson: "{}", status: "queued" },
      ...Array.from({ length: 60 }, () => ({
        type: "scan-new",
        payloadJson: "{}",
        status: "completed",
      })),
      { type: "scan-new", payloadJson: "{}", status: "failed" },
    ])
    .run();

  const root = makeTempDir("htosho-active-count-");
  try {
    const manager = new AppUpdateManager({
      appRoot: root,
      dataDir: root,
      currentVersion: "4.2.0",
      env: { HTOSHO_UPDATE_CHECK_DISABLED: "1" },
    });
    const status = await manager.getStatus();
    assert.deepEqual(status.activeWork, { jobs: 2, downloads: 3 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    db.delete(schema.downloadQueue).run();
    db.delete(schema.jobs).run();
  }
});

test("extractUpdateBundleZip extracts stored and deflated files without whole-archive reads", async (t) => {
  const dir = makeTempDir("htosho-async-zip-");
  try {
    const files = [
      {
        name: "server/dist/large.txt",
        data: Buffer.from("H-Tosho\n".repeat(90_000)),
      },
      { name: "web/dist/image.png", data: randomBytes(600_000) },
      { name: "web/dist/empty", data: Buffer.alloc(0) },
      ...Array.from({ length: 64 }, (_, i) => ({
        name: `web/dist/assets/chunk-${i}.js`,
        data: Buffer.from([i]),
      })),
    ];
    const zipPath = path.join(dir, "mixed.zip");
    fs.writeFileSync(zipPath, buildZip(files));
    const reads = t.mock.method(fs.promises, "readFile");
    const handle = await fs.promises.open(zipPath, "r");
    t.after(() => handle.close());
    const ranges = t.mock.method(handle, "read");
    t.mock.method(fs.promises, "open", async () => handle, { times: 1 });
    const outDir = path.join(dir, "out");
    await extractUpdateBundleZip(zipPath, outDir);
    assert.equal(reads.mock.callCount(), 0);
    assert.ok(ranges.mock.callCount() > 0);
    for (const call of ranges.mock.calls) {
      // FileHandle.read has several overloads. Check the positional ranges.
      const args: readonly unknown[] = call.arguments;
      const [, , length, position] = args;
      assert.equal(typeof position, "number");
      assert.ok(Number(length) < files[1].data.length);
    }
    for (const { name, data } of files)
      assert.deepEqual(fs.readFileSync(path.join(outDir, name)), data);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
