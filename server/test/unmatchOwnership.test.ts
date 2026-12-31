import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { eq } from "drizzle-orm";
import type { KavitaClient } from "../src/kavita/client.js";

const { initDb, getDb, pruneDatabase, schema } =
  await import("../src/db/index.js");
const { removeSeriesMatch } = await import("../src/services/unmatch.js");
initDb();
beforeEach(() => {
  getDb().delete(schema.seriesMatches).run();
  getDb().delete(schema.syncHistory).run();
  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: 7,
      status: "matched",
      metadataJson: JSON.stringify({
        title: "Fixture",
        genres: [],
        tags: [],
        writers: [],
        artists: [],
        volumeCovers: [{ number: 1, url: "https://cover.test/1" }],
      }),
    })
    .run();
});
function history(action: string, details: unknown) {
  getDb()
    .insert(schema.syncHistory)
    .values({ kavitaSeriesId: 7, action, detailsJson: JSON.stringify(details) })
    .run();
}
function client(resets: number[]) {
  return {
    getSeriesDto: async () => ({ id: 7, libraryId: 1, name: "Fixture" }),
    getSeriesMetadata: async () => ({ summary: null }),
    getSeriesById: async () => ({ id: 7, libraryId: 1, name: "Fixture" }),
    removeSeriesMetadata: async () => {},
    resetSeriesCover: async () => resets.push(7),
    resetVolumeCover: async (id: number) => resets.push(id),
    getVolumes: async () => [
      { id: 71, number: 1 },
      { id: 72, number: 2 },
    ],
    scanSeries: async () => {},
  } as unknown as KavitaClient;
}
test("an earlier unmatch ends cover ownership, including when the current match excludes covers", async () => {
  history("matched", { coverUpdated: true, volumeCoversUpdated: 1 });
  history("unmatched", {});
  history("matched", { coverUpdated: false, volumeCoversUpdated: 0 });
  const resets: number[] = [];
  await removeSeriesMatch(client(resets), 7);
  assert.deepEqual(resets, []);
});
test("only successfully applied volume covers are reset, even after another sync excludes covers", async () => {
  history("matched", { volumeCoversUpdated: 1, volumeCoverIds: [71] });
  history("updated", { volumeCoversUpdated: 0, volumeCoverIds: [] });
  const resets: number[] = [];
  await removeSeriesMatch(client(resets), 7);
  assert.deepEqual(resets, [71]);
});
test("legacy history limits volume resets to covers in saved provider metadata", async () => {
  history("matched", { volumeCoversUpdated: 1 });
  const resets: number[] = [];
  await removeSeriesMatch(client(resets), 7);
  assert.deepEqual(resets, [71]);
});

const SAVED = {
  title: "Fixture",
  summary: "Provider summary",
  genres: ["Action"],
  tags: ["Provider tag"],
  writers: [],
  artists: [],
  url: "https://provider.test/7",
  coverUrl: "https://cover.test/series",
  volumeCovers: [
    { number: 1, url: "https://cover.test/1" },
    { number: 2, url: "https://cover.test/2" },
  ],
};

/** Unmatch series 7 when Kavita has these locks, and report what was taken back. */
async function unmatchWithLocks(locks: {
  cover: boolean;
  volumes: number[];
  summary: boolean;
  genres: boolean;
}) {
  getDb()
    .update(schema.seriesMatches)
    .set({
      providerId: "mangadex",
      providerSeriesId: "md-7",
      metadataJson: JSON.stringify(SAVED),
    })
    .run();
  const resets: number[] = [];
  const removed: string[] = [];
  await removeSeriesMatch(
    Object.assign(client(resets), {
      getSeriesDto: async () => ({
        id: 7,
        libraryId: 1,
        name: "Fixture",
        nameLocked: false,
        coverImage: "cover.png",
        coverImageLocked: locks.cover,
      }),
      getSeriesMetadata: async () => ({
        summary: "Provider summary",
        summaryLocked: locks.summary,
        genres: [{ id: 1, title: "Action" }],
        genresLocked: locks.genres,
        tags: [],
        tagsLocked: false,
      }),
      removeSeriesMetadata: async (
        _id: number,
        _applied: unknown,
        fields: string[]
      ) => removed.push(...fields),
      getVolumes: async () =>
        [71, 72, 73].map((id) => ({
          id,
          number: id - 70,
          coverImageLocked: locks.volumes.includes(id),
        })),
    }),
    7
  );
  return { resets, removed };
}

// Kavita has no lock for links, and removal only takes the match's own link.
test("a match without sync history takes back what Kavita still has locked", async () => {
  assert.deepEqual(
    await unmatchWithLocks({
      cover: true,
      // Volume 3 has no saved provider cover, so its lock is the user's.
      volumes: [71, 73],
      summary: true,
      genres: false,
    }),
    { resets: [7, 71], removed: ["summary", "webLinks"] }
  );
});

test("a match without sync history leaves an unlocked cover alone", async () => {
  assert.deepEqual(
    await unmatchWithLocks({
      cover: false,
      volumes: [],
      summary: false,
      genres: false,
    }),
    { resets: [], removed: ["webLinks"] }
  );
});

test("sync history that left the covers out keeps a cover the user locked", async () => {
  history("updated", { pushed: ["genres"], coverUpdated: false });
  assert.deepEqual(
    await unmatchWithLocks({
      cover: true,
      volumes: [71],
      summary: true,
      genres: true,
    }),
    { resets: [], removed: ["genres"] }
  );
});

test("sync history expires after 90 days only for series without a match", async () => {
  const createdAt = "2020-01-01 00:00:00";
  getDb()
    .insert(schema.seriesMatches)
    .values({ kavitaSeriesId: 8, status: "unmatched" })
    .run();
  getDb()
    .update(schema.seriesMatches)
    .set({ providerId: "mangadex" })
    .where(eq(schema.seriesMatches.kavitaSeriesId, 7))
    .run();
  for (const kavitaSeriesId of [7, 8, 9])
    getDb()
      .insert(schema.syncHistory)
      .values({ kavitaSeriesId, action: "matched", createdAt })
      .run();
  pruneDatabase();
  assert.deepEqual(
    getDb()
      .select({ id: schema.syncHistory.kavitaSeriesId })
      .from(schema.syncHistory)
      .all(),
    [{ id: 7 }]
  );
});
