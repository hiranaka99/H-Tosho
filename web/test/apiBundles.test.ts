import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { build } from "vite";

function bundledContracts(...domains: string[]) {
  return contractsForEntries(
    domains.map((domain) =>
      resolve(import.meta.dirname, "../src/lib/api", domain + ".ts")
    )
  );
}

// Inspect what Vite actually shipped, including transitive contract imports.
async function contractsForEntries(entry: string[]) {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      lib: {
        entry,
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

test("auth ships only the shared guard and transport primitives", async () => {
  assert.deepEqual(
    await bundledContracts("auth"),
    new Set(["guards.ts", "webApp.ts"])
  );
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

test("the production entry and Home keep feature validators behind lazy imports", async () => {
  const result = await build({
    root: resolve(import.meta.dirname, ".."),
    logLevel: "silent",
    build: { write: false },
  });
  assert.ok("output" in result);
  const chunks = result.output.filter((item) => item.type === "chunk");
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const startup = new Set(chunks.filter((chunk) => chunk.isEntry));
  assert.ok(startup.size);
  // main.tsx also requests Home on / while AuthScreen checks the session.
  const home = chunks.find((chunk) => chunk.name === "Home");
  assert.ok(home);
  startup.add(home);
  for (const chunk of startup) {
    for (const name of chunk.imports) {
      const dependency = byName.get(name);
      assert.ok(dependency, name);
      startup.add(dependency);
    }
  }
  const shipped = Array.from(startup).flatMap((chunk) =>
    Object.entries(chunk.modules)
      .filter(([, info]) => info.renderedLength > 0)
      .map(([id]) => id.replaceAll("\\", "/"))
  );
  const contracts = [
    ...Object.values(lazyContracts),
    "metadataHistory.ts",
    "metadataCovers.ts",
    "coverRepair.ts",
    "providerResults.ts",
    "unmatch.ts",
  ];
  const domains = [...Object.keys(lazyContracts), "cbz"];
  const excluded = [
    ...contracts.map((file) => "/contracts/" + file),
    ...domains.map((name) => "/api/responses/" + name + ".ts"),
    ...domains.map((name) => "/lib/api/" + name + ".ts"),
  ];
  assert.deepEqual(
    excluded.filter((file) => shipped.some((id) => id.endsWith(file))),
    []
  );
});

test("Discover search and gallery prefetch ship without unrelated feature contracts", async () => {
  const contracts = await contractsForEntries([
    resolve(import.meta.dirname, "../src/pages/downloader/useUnifiedSearch.ts"),
    resolve(import.meta.dirname, "../src/pages/downloader/galleryDetail.ts"),
  ]);
  assert.ok(contracts.has("doujin.ts"));
  for (const feature of Object.values(lazyContracts)) {
    assert.ok(!contracts.has(feature), feature);
  }
});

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

test("the app updates card ships without other lazy feature contracts", async () => {
  const contracts = await contractsForEntries([
    resolve(import.meta.dirname, "../src/components/AppUpdatesCard.tsx"),
  ]);
  assert.deepEqual(
    Object.values(lazyContracts).filter((name) => contracts.has(name)),
    ["appUpdate.ts"]
  );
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
    new Set(["guards.ts", "webApp.ts", "metadata.ts", "doujin.ts"])
  );
});
