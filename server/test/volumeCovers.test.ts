import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { reviewVolumeCovers } from "../src/contracts/volumeCovers.js";
import { diffMatchedMetadata } from "../src/contracts/matchUpdates.js";
import type { SeriesMetadata } from "../src/providers/types.js";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-volume-covers-")
);

const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();
const { setKavitaConnection } = await import("../src/services/settings.js");
const { invalidateSeriesCoverCache } =
  await import("../src/services/seriesCoverCache.js");
const { api } = await import("../src/routes/api.js");

const originalFetch = globalThis.fetch;
setKavitaConnection({ baseUrl: "http://kavita.test", apiKey: "test-key" });

afterEach(() => {
  globalThis.fetch = originalFetch;
  invalidateSeriesCoverCache();
  getDb().delete(schema.seriesMatches).run();
});

const cover = (number: number, url = `https://cdn.test/v${number}.jpg`) => ({
  number,
  url,
});

describe("reviewVolumeCovers", () => {
  it("names the exact volumes a provider update replaced or added", () => {
    const applied = [cover(1), cover(2), cover(3)];
    const proposed = [
      cover(3, "https://cdn.test/v3-new.jpg"),
      cover(1),
      cover(2, "https://cdn.test/v2-new.jpg"),
      cover(4),
    ];
    const entries = reviewVolumeCovers(proposed, {
      volumes: [
        { id: 11, number: 1 },
        { id: 12, number: 2 },
        { id: 13, number: 3 },
      ],
      applied,
    });
    assert.deepEqual(entries, [
      {
        number: 1,
        proposedUrl: "https://cdn.test/v1.jpg",
        change: "same",
        volumeId: 11,
      },
      {
        number: 2,
        proposedUrl: "https://cdn.test/v2-new.jpg",
        change: "updated",
        volumeId: 12,
      },
      {
        number: 3,
        proposedUrl: "https://cdn.test/v3-new.jpg",
        change: "updated",
        volumeId: 13,
      },
      // Kavita has no volume 4, so Apply has nowhere to write it.
      {
        number: 4,
        proposedUrl: "https://cdn.test/v4.jpg",
        change: "new",
        volumeId: null,
      },
    ]);
  });

  it("agrees with the provider-update summary on which covers changed", () => {
    const base: SeriesMetadata = {
      providerId: "mangadex",
      providerSeriesId: "abc",
      title: "Example",
      genres: [],
      tags: [],
      writers: [],
      artists: [],
    };
    const applied = [cover(1), cover(2), cover(3), cover(4)];
    const latest = [
      cover(1, "https://cdn.test/a.jpg"),
      cover(2, "https://cdn.test/b.jpg"),
      cover(3, "https://cdn.test/c.jpg"),
      cover(4),
    ];
    const [change] = diffMatchedMetadata(
      { ...base, volumeCovers: applied },
      { ...base, volumeCovers: latest }
    );
    assert.equal(change?.summary, "3 updated volume covers");
    const updated = reviewVolumeCovers(latest, { volumes: [], applied }).filter(
      (entry) => entry.change === "updated"
    );
    assert.deepEqual(
      updated.map((entry) => entry.number),
      [1, 2, 3]
    );
  });

  it("compares nothing when this candidate was never applied", () => {
    const entries = reviewVolumeCovers([cover(1)], {
      volumes: [{ id: 5, number: null }],
      applied: null,
    });
    assert.deepEqual(entries, [
      {
        number: 1,
        proposedUrl: "https://cdn.test/v1.jpg",
        change: null,
        volumeId: null,
      },
    ]);
  });
});

describe("GET /kavita/volumes/:id/cover caching and /series/:id/volume-covers versioning", () => {
  it("caches volume cover bytes, supports ETag 304 revalidation, and clears on series cover invalidation", async () => {
    let kavitaVolumeCoverFetches = 0;
    let coverBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

    getDb()
      .insert(schema.seriesMatches)
      .values({
        kavitaSeriesId: 77,
        status: "matched",
        providerId: "mangadex",
        providerSeriesId: "md-77",
        lastSyncedAt: "2026-12-01T10:00:00Z",
        metadataJson: JSON.stringify({ volumeCovers: [] }),
      })
      .run();

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/api/Plugin/authenticate")) {
        return new Response(JSON.stringify({ token: "jwt-test" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/Series/volumes")) {
        return new Response(JSON.stringify([{ id: 501, minNumber: 1 }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/Image/volume-cover?volumeId=501")) {
        kavitaVolumeCoverFetches++;
        return new Response(coverBytes, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const listRes = await api.request(
      "/series/77/volume-covers?providerId=mangadex&providerSeriesId=md-77"
    );
    assert.equal(listRes.status, 200);
    const listBody = await readJson(listRes);
    assert.ok(
      typeof listBody.coverVersion === "string" &&
        listBody.coverVersion.length > 0,
      "volume-covers returns a version token when series sync/history exists"
    );

    // Unversioned cover request caches bytes, returns ETag + private, no-cache.
    const first = await api.request("/kavita/volumes/501/cover");
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag");
    assert.ok(etag?.startsWith('W/"'));
    assert.equal(first.headers.get("cache-control"), "private, no-cache");
    assert.equal(kavitaVolumeCoverFetches, 1);
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), coverBytes);

    // Second request reuses in-memory cache (no second Kavita fetch).
    const second = await api.request("/kavita/volumes/501/cover");
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("etag"), etag);
    assert.equal(kavitaVolumeCoverFetches, 1);

    // Matching If-None-Match returns 304 without contacting Kavita.
    const revalidated = await api.request("/kavita/volumes/501/cover", {
      headers: { "If-None-Match": etag! },
    });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.headers.get("etag"), etag);
    assert.equal(kavitaVolumeCoverFetches, 1);

    // Versioned cover request returns private, max-age=86400.
    const versioned = await api.request(
      `/kavita/volumes/501/cover?v=${encodeURIComponent(listBody.coverVersion)}`
    );
    assert.equal(versioned.status, 200);
    assert.equal(
      versioned.headers.get("cache-control"),
      "private, max-age=86400"
    );

    // Invalidating series 77 clears its cached volume covers so updated bytes load fresh.
    coverBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]);
    invalidateSeriesCoverCache(77);
    const afterInvalidate = await api.request("/kavita/volumes/501/cover", {
      headers: { "If-None-Match": etag! },
    });
    assert.equal(afterInvalidate.status, 200);
    assert.notEqual(afterInvalidate.headers.get("etag"), etag);
    assert.deepEqual(
      Buffer.from(await afterInvalidate.arrayBuffer()),
      coverBytes
    );
    assert.equal(kavitaVolumeCoverFetches, 3);
  });
});
