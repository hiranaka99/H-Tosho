import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-review-")
);
const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();
const { setKavitaConnection } = await import("../src/services/settings.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");

const realFetch = globalThis.fetch;
beforeEach(() => {
  getDb().delete(schema.seriesMatches).run();
  setKavitaConnection({ baseUrl: "http://kavita.test", apiKey: "test-key" });
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Kavita's series: ids 1, 3, 4, 5 in Manga and 2 in Novels, plus any extra. */
function mockLibraries({
  failSecond = false,
  failLookup = false,
  extraManga = [] as number[],
  extraLibraries = 0,
  onListing = async () => {},
} = {}) {
  const calls: string[] = [];
  const libraryOf = new Map<number, number>([
    [1, 1],
    [3, 1],
    [4, 1],
    [5, 1],
    [2, 2],
    ...extraManga.map((id): [number, number] => [id, 1]),
  ]);
  const dto = (id: number) => ({
    id,
    libraryId: libraryOf.get(id),
    name: `Current title ${id}`,
    pages: 100,
    coverImage: "cover.jpg",
  });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/Library/libraries"))
      return Response.json([
        { id: 1, name: "Manga", type: 0 },
        { id: 2, name: "Novels", type: 4 },
        ...Array.from({ length: extraLibraries }, (_, i) => ({
          id: i + 3,
          name: "Other",
          type: 0,
        })),
      ]);
    if (url.includes("/Series/all-v2")) {
      await onListing();
      const libraryId = Number(
        JSON.parse(String(init?.body)).statements[0].value
      );
      if (libraryId === 2 && failSecond)
        return Response.json({ error: "Library unavailable" }, { status: 403 });
      return Response.json(
        [...libraryOf]
          .filter(([, library]) => library === libraryId)
          .map(([id]) => dto(id))
      );
    }
    const lookup = /\/api\/Series\/(\d+)$/.exec(url);
    if (lookup) {
      if (failLookup)
        return Response.json({ error: "Kavita is down" }, { status: 500 });
      const id = Number(lookup[1]);
      // Kavita answers a lookup of a deleted series with an empty 204.
      return libraryOf.has(id)
        ? Response.json(dto(id))
        : new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;
  return calls;
}

const getQueue = () => api.request("/series/needs-review");

describe("review queue", () => {
  it("revalidates without another Kavita read until a match, sync or unmatch changes the queue", async () => {
    const calls = mockLibraries();
    const url = "/series/needs-review";
    const revalidate = (response: Response) => {
      const tag = response.headers.get("etag");
      assert.ok(tag);
      return api.request(url, { headers: { "If-None-Match": tag } });
    };
    const empty = await api.request(url);
    getDb()
      .insert(schema.seriesMatches)
      .values({
        kavitaSeriesId: 1,
        status: "matched",
        matchScore: 0.6,
        metadataJson: JSON.stringify({ artists: [" First "] }),
      })
      .run();
    const added = await revalidate(empty);
    assert.equal(added.status, 200);
    assert.deepEqual((await readJson(added))[0].artists, ["First"]);
    const unchanged = await revalidate(added);
    assert.equal(unchanged.status, 304);
    assert.equal(await unchanged.text(), "");
    assert.equal(calls.length, 2);

    getDb()
      .update(schema.seriesMatches)
      .set({
        metadataJson: JSON.stringify({ artists: ["Second"] }),
      })
      .run();
    const synced = await revalidate(added);
    assert.equal(synced.status, 200);
    assert.deepEqual((await readJson(synced))[0].artists, ["Second"]);
    getDb().delete(schema.seriesMatches).run();
    const removed = await revalidate(synced);
    assert.equal(removed.status, 200);
    assert.deepEqual(await readJson(removed), []);
  });

  it("shares one pending queue and refreshes it only after a listing-changing Task settles", async () => {
    const calls = mockLibraries();
    getDb()
      .insert(schema.seriesMatches)
      .values({
        kavitaSeriesId: 1,
        status: "matched",
        matchScore: 0.6,
      })
      .run();
    jobQueue.registerHandler(async () => {});
    const settle = async (type: "scan-new" | "scan-matchable") => {
      const settled = Promise.withResolvers<void>();
      const stop = jobQueue.onSettled(() => {
        stop();
        settled.resolve();
      });
      jobQueue.enqueue(type, {});
      await settled.promise;
    };

    const lookups = () =>
      calls.filter((url) => url.endsWith("/Series/1")).length;
    const responses = await Promise.all([getQueue(), getQueue()]);
    assert.deepEqual(
      responses.map((response) => response.status),
      [200, 200]
    );
    assert.equal(lookups(), 1);
    await settle("scan-matchable");
    assert.equal((await getQueue()).status, 200);
    assert.equal(lookups(), 1);
    await settle("scan-new");
    assert.equal((await getQueue()).status, 200);
    assert.equal(lookups(), 2);
  });

  it("looks up a small queue series by series, lowest confidence first", async () => {
    const calls = mockLibraries();
    getDb()
      .insert(schema.seriesMatches)
      .values([
        {
          kavitaSeriesId: 1,
          status: "matched",
          matchScore: 0.79,
          providerId: "anilist",
          providerSeriesId: "al-1",
          metadataJson: JSON.stringify({ artists: ["Artist A"] }),
        },
        {
          kavitaSeriesId: 2,
          status: "matched",
          matchScore: 0.62,
          providerId: "anilist",
          providerSeriesId: "al-2",
        },
        { kavitaSeriesId: 3, status: "matched", matchScore: 0.8 },
        { kavitaSeriesId: 4, status: "failed", matchScore: 0.5 },
        { kavitaSeriesId: 5, status: "matched", matchScore: null },
        // A removed Kavita series must not become a broken review card.
        { kavitaSeriesId: 99, status: "matched", matchScore: 0.3 },
      ])
      .run();
    const response = await api.request("/series/needs-review");
    assert.equal(response.status, 200);
    const rows = await readJson(response);
    assert.deepEqual(
      rows.map((row: { id: number; libraryName: string; name: string }) => [
        row.id,
        row.libraryName,
        row.name,
      ]),
      [
        [2, "Novels", "Current title 2"],
        [1, "Manga", "Current title 1"],
      ]
    );
    assert.equal(rows[0].cover, "/api/kavita/series/2/cover?v=cover.jpg");
    assert.equal(rows[0].providerSeriesId, "al-2");
    assert.equal(rows[1].providerSeriesId, "al-1");
    assert.deepEqual(rows[1].artists, ["Artist A"]);
    assert.equal(
      calls.filter((url) => url.includes("/Series/all-v2")).length,
      0,
      "a small queue looks up its own series instead of listing every library"
    );
    assert.equal(
      calls.length,
      4,
      "the library list plus one identity lookup per match, without metadata requests"
    );
  });

  it("lists whole libraries once more than 20 matches need review", async () => {
    // 19 + series 2 + the deleted series 99: 21 matches, one over the limit.
    const extraManga = Array.from({ length: 19 }, (_, i) => 100 + i);
    let active = 0;
    let peak = 0;
    const calls = mockLibraries({
      extraManga,
      extraLibraries: 7,
      async onListing() {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
      },
    });
    getDb()
      .insert(schema.seriesMatches)
      .values([
        ...extraManga.map((id) => ({
          kavitaSeriesId: id,
          status: "matched",
          matchScore: 0.7,
        })),
        {
          kavitaSeriesId: 2,
          status: "matched",
          matchScore: 0.62,
          metadataJson: JSON.stringify({ tags: ["Drama"] }),
        },
        { kavitaSeriesId: 99, status: "matched", matchScore: 0.3 },
      ])
      .run();
    const response = await api.request("/series/needs-review");
    assert.equal(response.status, 200);
    const rows = await readJson(response);
    assert.equal(
      calls.filter((url) => url.includes("/Series/all-v2")).length,
      9,
      "one listing per library"
    );
    assert.equal(peak, 4);
    assert.equal(
      calls.filter((url) => /\/Series\/\d+$/.test(url)).length,
      0,
      "no per-series lookups for a large queue"
    );
    assert.equal(rows.length, 20, "the deleted series 99 is left out");
    assert.deepEqual(rows[0], {
      id: 2,
      name: "Current title 2",
      libraryId: 2,
      libraryName: "Novels",
      bookCount: 0,
      pageCount: 100,
      cover: "/api/kavita/series/2/cover?v=cover.jpg",
      status: "matched",
      providerId: null,
      providerSeriesId: null,
      matchScore: 0.62,
      confirmed: false,
      lastSyncedAt: null,
      artists: [],
      tags: ["Drama"],
    });
    assert.deepEqual(
      rows.slice(1, 4).map((row: { name: string }) => row.name),
      ["Current title 100", "Current title 101", "Current title 102"],
      "equal scores are ordered by name"
    );
  });

  it("reports an unreadable library for a large queue instead of a partial queue", async () => {
    const extraManga = Array.from({ length: 21 }, (_, i) => 100 + i);
    mockLibraries({ failSecond: true, extraManga });
    getDb()
      .insert(schema.seriesMatches)
      .values(
        extraManga.map((id) => ({
          kavitaSeriesId: id,
          status: "matched",
          matchScore: 0.5,
        }))
      )
      .run();
    const response = await api.request("/series/needs-review");
    assert.equal(response.status, 502);
    assert.match((await readJson(response)).error, /403/);
  });

  it("returns an empty queue without contacting Kavita when no matches need review", async () => {
    globalThis.fetch = (() => {
      throw new Error("No network call expected");
    }) as typeof fetch;
    const response = await api.request("/series/needs-review");
    assert.equal(response.status, 200);
    assert.deepEqual(await readJson(response), []);
  });

  it("excludes confirmed low scores from both the review queue and sidebar count", async () => {
    mockLibraries();
    getDb()
      .insert(schema.seriesMatches)
      .values([
        {
          kavitaSeriesId: 1,
          status: "matched",
          matchScore: 0.39,
          confirmed: true,
        },
        { kavitaSeriesId: 2, status: "matched", matchScore: 0.62 },
      ])
      .run();
    const rows = await readJson(await api.request("/series/needs-review"));
    assert.deepEqual(
      rows.map((row: { id: number }) => row.id),
      [2]
    );
    assert.equal(
      (await readJson(await api.request("/series/low-confidence"))).count,
      1
    );
  });

  it("reports a failed series lookup instead of silently showing a partial queue", async () => {
    mockLibraries({ failLookup: true });
    getDb()
      .insert(schema.seriesMatches)
      .values({ kavitaSeriesId: 1, status: "matched", matchScore: 0.5 })
      .run();
    const response = await api.request("/series/needs-review");
    assert.equal(response.status, 502);
    assert.match((await readJson(response)).error, /500/);
  });

  it("requires a configured Kavita connection", async () => {
    setKavitaConnection({ baseUrl: "", apiKey: "" });
    assert.equal((await api.request("/series/needs-review")).status, 503);
  });
});
