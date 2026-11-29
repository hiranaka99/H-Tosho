/**
 * Dismiss, undo and recommendation feedback accept a gallery only if it was
 * served in a recommendation set, whatever Doujin Provider it came from.
 * Removing existing feedback (unlike, unmute) works without a served gallery.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { DoujinSearchResult } from "../src/downloader/types.js";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-served-set-")
);
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
initDb();

// No route under test may reach a Doujin Provider: refusals must come from
// the served set, not from a failed lookup.
const originals = { ...doujinProviders };
const lookups: string[] = [];
for (const source of ["hitomi", "nhentai", "ehentai"] as const) {
  doujinProviders[source] = {
    ...originals[source],
    async search(query: string) {
      lookups.push(`${source} search ${query}`);
      return [];
    },
    async getGallery(id: string) {
      lookups.push(`${source} gallery ${id}`);
      throw new Error("not reachable in this test");
    },
  };
}
after(() => Object.assign(doujinProviders, originals));

const card = (
  source: "hitomi" | "nhentai",
  galleryId: string,
  artist = `Artist ${galleryId}`
): DoujinSearchResult & { reasons: string[] } => ({
  source,
  galleryId,
  title: `Title ${galleryId}`,
  artists: [artist],
  tags: [`tag ${galleryId}`],
  language: "English",
  reasons: [],
});

const localDate = (daysAgo = 0) => {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const post = async (route: string, body: unknown) => {
  const response = await api.request(route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await readJson(response) };
};

/**
 * Today's displayed set shows hitomi:1 and hitomi:2 and keeps hitomi:3 as an
 * unserved spare; history also holds nhentai:9, served days ago, before
 * nHentai stopped supplying recommendations.
 */
beforeEach(() => {
  for (const table of [
    schema.keyValueStore,
    schema.recommendationHistory,
    schema.dismissedGalleries,
  ])
    getDb().delete(table).run();
  lookups.length = 0;
  const date = localDate();
  const items = [card("hitomi", "1"), card("hitomi", "2")];
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: `recommendations-v2:${date}`,
      valueJson: JSON.stringify({
        date,
        generatedAt: new Date().toISOString(),
        mode: "popular",
        profile: { artists: [], tags: [], series: [], language: null },
        items,
        reserve: [card("hitomi", "3")],
        repeatedCount: 0,
        degradedReason: "insufficient-eligible",
      }),
    })
    .run();
  const older = card("nhentai", "9", "Older Artist");
  for (const [item, servedDate] of [
    ...items.map((item) => [item, date] as const),
    [older, localDate(5)] as const,
  ])
    getDb()
      .insert(schema.recommendationHistory)
      .values({
        source: item.source,
        galleryId: item.galleryId,
        servedDate,
        servedAt: `${servedDate}T00:00:00.000Z`,
        itemJson: JSON.stringify(item),
      })
      .run();
});

const dismissedKeys = () =>
  getDb()
    .select()
    .from(schema.dismissedGalleries)
    .all()
    .map((row) => `${row.source}:${row.galleryId}`)
    .toSorted();

test("dismiss and undo accept any served gallery, including an older nHentai one in history", async () => {
  for (const [source, galleryId] of [
    ["hitomi", "1"],
    ["nhentai", "9"],
  ]) {
    const dismissed = await post("/recommendations/dismiss", {
      source,
      galleryId,
    });
    assert.equal(dismissed.status, 200, `${source}:${galleryId}`);
    assert.ok(dismissed.body.dismissedKeys.includes(`${source}:${galleryId}`));
  }
  assert.deepEqual(dismissedKeys(), ["hitomi:1", "nhentai:9"]);
  const [row] = getDb()
    .select()
    .from(schema.dismissedGalleries)
    .all()
    .filter((r) => r.source === "nhentai");
  assert.equal(row?.title, "Title 9", "the served item's metadata is kept");

  for (const [source, galleryId] of [
    ["hitomi", "1"],
    ["nhentai", "9"],
  ]) {
    const undone = await post("/recommendations/undo-dismiss", {
      source,
      galleryId,
    });
    assert.equal(undone.status, 200, `${source}:${galleryId}`);
  }
  assert.deepEqual(dismissedKeys(), []);
  assert.deepEqual(lookups, []);
});

test("dismiss refuses galleries that were never served", async () => {
  for (const body of [
    { source: "hitomi", galleryId: "404" },
    // A spare that was cached but never shown.
    { source: "hitomi", galleryId: "3" },
    { source: "nhentai", galleryId: "1" },
    { source: "ehentai", galleryId: "1234567-0123456789" },
    { source: "unknown", galleryId: "1" },
  ]) {
    const refused = await post("/recommendations/dismiss", body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(typeof refused.body.error, "string");
  }
  assert.deepEqual(dismissedKeys(), []);
  assert.deepEqual(lookups, []);
});

test("undo accepts only a gallery the user dismissed", async () => {
  const served = await post("/recommendations/undo-dismiss", {
    source: "hitomi",
    galleryId: "2",
  });
  assert.equal(served.status, 400, "served but never dismissed");
  const unserved = await post("/recommendations/undo-dismiss", {
    source: "hitomi",
    galleryId: "404",
  });
  assert.equal(unserved.status, 400);
});

test("feedback accepts any served gallery and refuses unserved ones", async () => {
  for (const body of [
    { action: "like", source: "hitomi", galleryId: "404" },
    // The unserved spare (a later edit to the set may promote it).
    { action: "like", source: "hitomi", galleryId: "3" },
    { action: "mute-tag", source: "nhentai", galleryId: "1", tag: "tag 1" },
    {
      action: "mute-artist",
      source: "ehentai",
      galleryId: "1234567-0123456789",
      artist: "Someone",
    },
  ]) {
    const refused = await post("/recommendations/feedback", body);
    assert.equal(refused.status, 400, JSON.stringify(body));
  }
  const likedOlder = await post("/recommendations/feedback", {
    action: "like",
    source: "nhentai",
    galleryId: "9",
  });
  assert.equal(likedOlder.status, 200);
  assert.deepEqual(
    likedOlder.body.feedback.liked.map(
      (g: DoujinSearchResult) => `${g.source}:${g.galleryId}`
    ),
    ["nhentai:9"]
  );
  const muted = await post("/recommendations/feedback", {
    action: "mute-artist",
    source: "hitomi",
    galleryId: "2",
    artist: "Artist 2",
  });
  assert.equal(muted.status, 200);
  assert.deepEqual(muted.body.feedback.mutedArtists, ["artist 2"]);

  // Saved feedback for every served Doujin Provider is read back.
  const stored = await api.request("/recommendations/feedback");
  const feedback = await readJson(stored);
  assert.deepEqual(
    feedback.liked.map((g: DoujinSearchResult) => `${g.source}:${g.galleryId}`),
    ["nhentai:9"]
  );
  assert.deepEqual(lookups, []);
});

test("removing feedback works without a served gallery, and only for feedback that exists", async () => {
  await post("/recommendations/feedback", {
    action: "like",
    source: "nhentai",
    galleryId: "9",
  });
  await post("/recommendations/feedback", {
    action: "mute-tag",
    source: "hitomi",
    galleryId: "1",
    tag: "tag 1",
  });
  // The liked gallery has since left the history.
  getDb().delete(schema.recommendationHistory).run();

  const unliked = await post("/recommendations/feedback", {
    action: "unlike",
    source: "nhentai",
    galleryId: "9",
  });
  assert.equal(unliked.status, 200);
  assert.deepEqual(unliked.body.feedback.liked, []);
  // The feedback manager unmutes with a placeholder gallery ID.
  const unmuted = await post("/recommendations/feedback", {
    action: "unmute-tag",
    source: "hitomi",
    galleryId: "tag",
    tag: "Tag 1",
  });
  assert.equal(unmuted.status, 200);
  assert.deepEqual(unmuted.body.feedback.mutedTags, []);

  for (const body of [
    { action: "unlike", source: "nhentai", galleryId: "9" },
    { action: "unlike", source: "hitomi", galleryId: "404" },
    {
      action: "unmute-artist",
      source: "hitomi",
      galleryId: "artist",
      artist: "Never Muted",
    },
    { action: "unmute-tag", source: "hitomi", galleryId: "tag", tag: "tag 1" },
  ]) {
    const refused = await post("/recommendations/feedback", body);
    assert.equal(refused.status, 400, JSON.stringify(body));
  }
});
