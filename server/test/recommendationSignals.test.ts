import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-signals-")
);
// Test module-loading boundary: settings/DB snapshot the isolated directory above.
const { getKavitaConnection, setKavitaConnection } =
  await import("../src/services/settings.js");
const { buildKavitaSignals, invalidateRecommendationSeries } =
  await import("../src/services/recommendationSignals.js");
const { buildProfile } =
  await import("../src/services/recommendationProfile.js");
const { kavitaSeriesSearchMetadata } =
  await import("../src/services/seriesArtists.js");
const { KavitaClient } = await import("../src/kavita/client.js");

test("large libraries share the sample and a metadata edit refetches only its series", async () => {
  setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "secret" });
  const originalFetch = globalThis.fetch;
  const metadataCalls: number[] = [];
  let edited = false;
  let listings = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        { id: 1, name: "Large" },
        { id: 2, name: "Small" },
      ]);
    if (url.endsWith("/api/Series/900")) {
      return Response.json({
        id: 900,
        name: edited ? "Renamed small title" : "Small library title",
        libraryId: 2,
        pages: 40,
        pagesRead: 40,
        totalReads: 2,
        hasUserRated: true,
        userRating: 5,
      });
    }
    if (url.includes("/api/Series/all-v2?")) {
      listings++;
      const body = JSON.parse(String(init?.body));
      const id = Number(body.statements[0].value);
      return Response.json(
        id === 1
          ? Array.from({ length: 700 }, (_, i) => ({
              id: i + 1,
              name: `Large ${i}`,
              libraryId: 1,
            }))
          : [
              {
                id: 900,
                name: "Small library title",
                libraryId: 2,
                pages: 40,
                pagesRead: 40,
                totalReads: 2,
                hasUserRated: true,
                userRating: 5,
              },
            ]
      );
    }
    const match = /\/api\/Series\/metadata\?seriesId=(\d+)/.exec(url);
    if (match) {
      const id = Number(match[1]);
      metadataCalls.push(id);
      return Response.json({
        genres: [{ id: 1, title: "Action" }],
        tags: [{ id: 2, title: id === 900 && edited ? "new tag" : "old tag" }],
        writers: [{ id: 3, name: "Writer One" }],
        pencillers: [{ id: 4, name: "Artist Two" }],
        inkers: [{ id: 5, name: "artist two" }],
        language: "en",
        webLinks: id === 900 ? "https://hitomi.la/galleries/555.html" : "",
      });
    }
    throw new Error(`Unexpected request ${url}`);
  };
  try {
    const first = await buildKavitaSignals();
    assert.equal(first.length, 600);
    const small = first.find((signal) => signal.name === "Small library title");
    assert.ok(small);
    assert.deepEqual(small.artists, ["Artist Two", "Writer One"]);
    assert.equal(small.userRating, 5);
    assert.equal(small.pagesRead, 40);
    assert.equal(small.totalReads, 2);
    assert.equal(small.webLinks, "https://hitomi.la/galleries/555.html");
    const before = metadataCalls.length;
    await buildKavitaSignals();
    assert.equal(metadataCalls.length, before);
    edited = true;
    invalidateRecommendationSeries(900);
    const listingsBefore = listings;
    const updated = await buildKavitaSignals();
    assert.deepEqual(metadataCalls.slice(before), [900]);
    assert.equal(
      listings,
      listingsBefore,
      "a single-series edit must not re-list every library"
    );
    assert.equal(updated.length, 600);
    assert.deepEqual(
      updated.find((signal) => signal.name === "Renamed small title")?.tags,
      ["Action", "new tag"]
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** A Kavita server with one library of three series; counts metadata reads. */
function fakeKavita(baseUrl: string) {
  const metadataCalls: number[] = [];
  const series = [1, 2, 3].map((id) => ({
    id,
    name: `Seeded series ${id}`,
    libraryId: 1,
    pages: 30,
    pagesRead: id === 1 ? 30 : 0,
    hasUserRated: id === 2,
    userRating: id === 2 ? 5 : 0,
  }));
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    if (!url.startsWith(baseUrl)) throw new Error(`Unexpected request ${url}`);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([{ id: 1, name: "Library" }]);
    if (url.includes("/api/Series/all-v2?")) return Response.json(series);
    const match = /\/api\/Series\/metadata\?seriesId=(\d+)/.exec(url);
    if (match) {
      const id = Number(match[1]);
      metadataCalls.push(id);
      return Response.json({
        genres: [
          { id: 1, title: "Action" },
          { id: 2, title: `Genre ${id}` },
        ],
        tags: [
          { id: 3, title: "Glasses" },
          { id: 4, title: " glasses " },
          { id: 5, title: `Tag ${id}` },
        ],
        writers: [{ id: 6, name: "Writer" }],
        pencillers: [{ id: 7, name: `Artist ${id}` }],
        inkers: [{ id: 8, name: `artist ${id}` }],
        language: "en",
        webLinks: id === 3 ? "https://hitomi.la/galleries/555.html" : "",
      });
    }
    throw new Error(`Unexpected request ${url}`);
  };
  return { fetch, metadataCalls };
}

/** Drop every in-memory Kavita cache, as a restart would. */
function forgetKavitaMemory(): void {
  setKavitaConnection(getKavitaConnection());
}

test("signal generation alone saves search metadata for the next cold start", async (t) => {
  const baseUrl = "https://kavita.signals";
  setKavitaConnection({ baseUrl, apiKey: "secret" });
  const kavita = fakeKavita(baseUrl);
  t.mock.method(globalThis, "fetch", kavita.fetch);
  const first = buildProfile(await buildKavitaSignals());
  assert.equal(kavita.metadataCalls.length, 3);

  forgetKavitaMemory();
  kavita.metadataCalls.length = 0;
  const restarted = buildProfile(await buildKavitaSignals());
  assert.deepEqual(kavita.metadataCalls, []);
  assert.deepEqual(restarted, first);
  const library = await kavitaSeriesSearchMetadata(
    new KavitaClient(baseUrl, "secret"),
    [1, 2, 3]
  );
  assert.deepEqual(library.get(1), {
    artists: ["Artist 1", "Writer"],
    tags: ["Glasses", "Tag 1"],
  });
  assert.deepEqual(kavita.metadataCalls, []);
});

test("taste signals start from saved series search metadata and build the same profile as reading Kavita", async () => {
  const baseUrl = "https://kavita.seed";
  setKavitaConnection({ baseUrl, apiKey: "secret" });
  const kavita = fakeKavita(baseUrl);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = kavita.fetch;
  try {
    const fromScratch = buildProfile(await buildKavitaSignals());
    assert.deepEqual(
      kavita.metadataCalls.toSorted((a, b) => a - b),
      [1, 2, 3]
    );

    // Discard the signal batch so only library browsing seeds this restart.
    for (const id of [1, 2, 3]) invalidateRecommendationSeries(id);
    forgetKavitaMemory();
    await kavitaSeriesSearchMetadata(
      new KavitaClient(baseUrl, "secret"),
      [1, 2, 3]
    );
    forgetKavitaMemory();
    kavita.metadataCalls.length = 0;

    const seeded = buildProfile(await buildKavitaSignals());
    assert.deepEqual(kavita.metadataCalls, [], "re-read saved metadata");
    assert.deepEqual(seeded, fromScratch);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("series search metadata saved before genres were kept is read from Kavita again", async () => {
  const baseUrl = "https://kavita.legacy";
  setKavitaConnection({ baseUrl, apiKey: "secret" });
  const kavita = fakeKavita(baseUrl);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = kavita.fetch;
  try {
    const fromScratch = buildProfile(await buildKavitaSignals());
    const { getDb, schema } = await import("../src/db/index.js");
    const { kavitaConnectionKey } =
      await import("../src/services/kavitaState.js");
    for (const id of [1, 2, 3]) invalidateRecommendationSeries(id);
    for (const seriesId of [1, 2, 3])
      getDb()
        .insert(schema.seriesSearchMetadata)
        .values({
          connectionKey: kavitaConnectionKey(baseUrl),
          seriesId,
          artistsJson: JSON.stringify(["Legacy Artist"]),
          tagsJson: JSON.stringify(["legacy tag"]),
          readAt: Date.now(),
        })
        .run();
    forgetKavitaMemory();
    kavita.metadataCalls.length = 0;

    const rebuilt = buildProfile(await buildKavitaSignals());
    assert.deepEqual(
      kavita.metadataCalls.toSorted((a, b) => a - b),
      [1, 2, 3]
    );
    assert.deepEqual(rebuilt, fromScratch);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("saved series search metadata stops standing in for Kavita once it is over an hour old", async (t) => {
  const baseUrl = "https://kavita.aging";
  setKavitaConnection({ baseUrl, apiKey: "secret" });
  const kavita = fakeKavita(baseUrl);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = kavita.fetch;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  try {
    await kavitaSeriesSearchMetadata(
      new KavitaClient(baseUrl, "secret"),
      [1, 2, 3]
    );
    forgetKavitaMemory();
    kavita.metadataCalls.length = 0;
    await buildKavitaSignals();
    assert.deepEqual(kavita.metadataCalls, [], "fresh saved rows seed signals");

    // Past the signals' own lifetime but within the saved rows' hour.
    now += 45 * 60_000;
    await buildKavitaSignals();
    assert.deepEqual(kavita.metadataCalls, [], "saved rows are still fresh");

    now += 20 * 60_000;
    await buildKavitaSignals();
    assert.deepEqual(
      kavita.metadataCalls.toSorted((a, b) => a - b),
      [1, 2, 3],
      "saved rows read over an hour ago are read from Kavita again"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
