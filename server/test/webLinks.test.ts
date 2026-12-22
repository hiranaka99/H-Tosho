import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { mergeWebLinks } from "../src/contracts/metadata.js";
import { fakeKavita, scanJob } from "./helpers/scanKavita.js";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(tmpdir(), "htosho-web-links-")
);
// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();
const { setKavitaConnection } = await import("../src/services/settings.js");
const { removeSeriesMatch } = await import("../src/services/unmatch.js");
const { KavitaClient } = await import("../src/kavita/client.js");
const { getProvider } = await import("../src/providers/registry.js");
const { runJob } = await import("../src/jobs/executor.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
Object.assign(kavitaScanTiming, { pollMs: 1, graceMs: 2 });

const provider = getProvider("anilist")!;
const { getSeriesMetadata } = provider;
const originalFetch = globalThis.fetch;
const link = (id: string) => `https://provider.test/${id}`;
const SHOP = "https://shop.test/series";
const GALLERY = "https://gallery.test/1";

beforeEach(() => {
  provider.getSeriesMetadata = async (providerSeriesId) => ({
    providerId: "anilist",
    providerSeriesId,
    title: "Berserk",
    genres: [],
    tags: [],
    writers: [],
    artists: [],
    url: link(providerSeriesId),
  });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  provider.getSeriesMetadata = getSeriesMetadata;
});

/** Apply & Sync, as the user queues it from Identify. */
const apply = (providerSeriesId: string) =>
  runJob(
    scanJob("apply-series", {
      seriesId: 1,
      providerId: "anilist",
      providerSeriesId,
      score: 1,
    }),
    () => {}
  );

test("mergeWebLinks adds the match's link once and drops only the link it replaces", () => {
  for (const [current, replaced, expected] of [
    ["", undefined, link("7")],
    [null, undefined, link("7")],
    [`${SHOP}, ${GALLERY}`, undefined, `${link("7")},${SHOP},${GALLERY}`],
    [`${SHOP},${link("7")}`, undefined, `${SHOP},${link("7")}`],
    [`${SHOP},${link("7")}`, link("7"), `${SHOP},${link("7")}`],
    [`${link("6")},${SHOP}`, link("6"), `${link("7")},${SHOP}`],
    [`${link("6")},${SHOP}`, undefined, `${link("7")},${link("6")},${SHOP}`],
  ] as const)
    assert.equal(mergeWebLinks(current, link("7"), replaced), expected);
});

test("applying, changing and removing a match leaves the series' other links alone", async () => {
  const kavita = fakeKavita({ 1: [1] }, undefined, {
    names: { 1: "Berserk" },
    details: { 1: { metadata: { webLinks: `${SHOP},${GALLERY}` } } },
  });
  globalThis.fetch = kavita.fetch;
  const connection = { baseUrl: "https://links.test", apiKey: "key" };
  setKavitaConnection(connection);
  const links = () =>
    (kavita.state.details[1].metadata as { webLinks: string }).webLinks;

  await apply("7");
  assert.equal(links(), `${link("7")},${SHOP},${GALLERY}`);
  await apply("7");
  assert.equal(links(), `${link("7")},${SHOP},${GALLERY}`);
  await apply("8");
  assert.equal(links(), `${link("8")},${SHOP},${GALLERY}`);
  // Metadata history recognises the kept links as part of a successful write.
  assert.deepEqual(
    getDb()
      .select({ status: schema.metadataOperations.status })
      .from(schema.metadataOperations)
      .all()
      .map((row) => row.status),
    ["completed", "completed", "completed"]
  );

  await removeSeriesMatch(
    new KavitaClient(connection.baseUrl, connection.apiKey),
    1
  );
  assert.equal(links(), `${SHOP},${GALLERY}`);
});
