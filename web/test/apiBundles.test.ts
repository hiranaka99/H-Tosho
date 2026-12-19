import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { build } from "vite";

// Bundle the public API entry points independently of the compatibility facade.
// Inspect what Vite actually shipped, including transitive contract imports.
async function bundledContracts(...domains: string[]) {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      lib: {
        entry: domains.map((domain) =>
          resolve(import.meta.dirname, "../src/lib/api", domain + ".ts")
        ),
        formats: ["es"],
      },
    },
  });
  const contracts = new Set<string>();
  for (const bundle of Array.isArray(result) ? result : [result]) {
    assert.ok("output" in bundle);
    for (const chunk of bundle.output) {
      if (chunk.type !== "chunk") continue;
      for (const id of chunk.moduleIds) {
        const name = id
          .replaceAll("\\", "/")
          .split("/server/src/contracts/")[1];
        if (name) contracts.add(name);
      }
    }
  }
  return contracts;
}

test("auth ships only the shared guard primitives", async () => {
  assert.deepEqual(await bundledContracts("auth"), new Set(["guards.ts"]));
});

const lazyContracts = {
  metadata: "metadataRestore.ts",
  mergeProtection: "mergeProtection.ts",
  artists: "artists.ts",
  series: "volumeCovers.ts",
  appUpdates: "appUpdate.ts",
  betterEditions: "betterEditionSearch.ts",
  ehentai: "ehentai.ts",
};

test("landing route APIs leave lazy feature contracts out of startup", async () => {
  const contracts = await bundledContracts(
    "libraries",
    "home",
    "jobs",
    "downloads",
    "following",
    "doujin",
    "settings"
  );
  for (const feature of [
    ...Object.values(lazyContracts),
    "metadataHistory.ts",
  ]) {
    assert.ok(!contracts.has(feature), feature);
  }
});

test("each lazy feature can ship its own validators independently", async () => {
  for (const [domain, expected] of Object.entries(lazyContracts)) {
    const contracts = await bundledContracts(domain);
    assert.deepEqual(
      Object.values(lazyContracts).filter((name) => contracts.has(name)),
      [expected],
      domain
    );
  }
});

test("field policy, archives and recommendations need no restore or search feature contracts", async () => {
  assert.deepEqual(
    await bundledContracts("fieldPolicy", "cbz", "recommendations"),
    new Set(["guards.ts", "metadata.ts", "doujin.ts"])
  );
});
