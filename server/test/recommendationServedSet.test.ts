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
    ...items.map((pick) => [pick, date] as const),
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
    { action: "mute-tag", source: "hitomi", galleryId: "2", tag: "" },
    {
      action: "mute-artist",
      source: "hitomi",
      galleryId: "2",
      artist: "Fake artist",
    },
    { action: "unknown", source: "hitomi", galleryId: "2" },
    { action: "like", source: "hitomi", galleryId: "" },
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

/**
 * Replace today's set with twelve served cards (`full-1`…`full-12`, each by
 * its own artist) and two unserved spares (`spare-1`, `spare-2`).
 */
function seedFullSet() {
  getDb().delete(schema.keyValueStore).run();
  getDb().delete(schema.recommendationHistory).run();
  const date = localDate();
  const items = Array.from({ length: 12 }, (_, i) =>
    card("hitomi", `full-${i + 1}`)
  );
  const reserve = [card("hitomi", "spare-1"), card("hitomi", "spare-2")];
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: `recommendations-v2:${date}`,
      valueJson: JSON.stringify({
        date,
        generatedAt: new Date().toISOString(),
        mode: "library",
        profile: { artists: ["Seeded"], tags: [], series: [], language: null },
        items,
        reserve,
        repeatedCount: 0,
        degradedReason: null,
      }),
    })
    .run();
  for (const item of items)
    getDb()
      .insert(schema.recommendationHistory)
      .values({
        source: item.source,
        galleryId: item.galleryId,
        servedDate: date,
        servedAt: `${date}T00:00:00.000Z`,
        itemJson: JSON.stringify(item),
      })
      .run();
  return { items, reserve };
}

const cachedRow = () =>
  getDb()
    .select()
    .from(schema.keyValueStore)
    .all()
    .find((row) => row.key.startsWith("recommendations-v2:"))?.valueJson;

const historyCount = () =>
  getDb().select().from(schema.recommendationHistory).all().length;

test("like and unlike leave the cached recommendation set untouched", async () => {
  const { items } = seedFullSet();
  const before = cachedRow();
  const liked = await post("/recommendations/feedback", {
    action: "like",
    source: "hitomi",
    galleryId: "full-1",
  });
  assert.equal(liked.status, 200);
  assert.deepEqual(
    liked.body.recommendations.items.map(
      (item: DoujinSearchResult) => item.galleryId
    ),
    items.map((item) => item.galleryId)
  );
  assert.equal(cachedRow(), before, "like rewrote the cached set");

  const unliked = await post("/recommendations/feedback", {
    action: "unlike",
    source: "hitomi",
    galleryId: "full-1",
  });
  assert.equal(unliked.status, 200);
  assert.equal(unliked.body.recommendations.items.length, 12);
  assert.equal(cachedRow(), before, "unlike rewrote the cached set");
});

test("muting an artist removes their picks and promotes a spare", async () => {
  seedFullSet();
  const muted = await post("/recommendations/feedback", {
    action: "mute-artist",
    source: "hitomi",
    galleryId: "full-3",
    artist: "Artist full-3",
  });
  assert.equal(muted.status, 200);
  const shown = muted.body.recommendations.items.map(
    (item: DoujinSearchResult) => item.galleryId
  );
  assert.equal(shown.length, 12);
  assert.ok(!shown.includes("full-3"));
  assert.ok(shown.includes("spare-1"));
  const stored = JSON.parse(cachedRow() ?? "{}");
  assert.deepEqual(
    stored.items.map((item: DoujinSearchResult) => item.galleryId),
    shown
  );
  assert.deepEqual(
    stored.reserve.map((item: DoujinSearchResult) => item.galleryId),
    ["spare-2"]
  );
  // The promoted spare is now served, so it accepts feedback.
  const likedSpare = await post("/recommendations/feedback", {
    action: "like",
    source: "hitomi",
    galleryId: "spare-1",
  });
  assert.equal(likedSpare.status, 200);
});

test("each feedback, dismiss or undo request evaluates eligibility once", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: new Date().setHours(12, 0, 0, 0),
  });
  const { items } = seedFullSet();
  // A library archive that looks like a shown card but is no longer on disk:
  // every eligibility pass checks the disk for it once, and keeps the card.
  const [lookalike] = items;
  const missing = path.join(
    process.env.HTOSHO_DATA_DIR ?? "",
    "gone-lookalike.cbz"
  );
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: `duplicate-file:${missing}`,
      valueJson: JSON.stringify({
        source: "library",
        galleryId: missing,
        path: missing,
        title: lookalike.title,
        artists: lookalike.artists,
      }),
    })
    .run();
  let checks = 0;
  const access = fs.promises.access;
  t.mock.method(
    fs.promises,
    "access",
    async (file: fs.PathLike, mode?: number) => {
      if (String(file) !== missing) return access(file, mode);
      checks += 1;
      try {
        await access(file, mode);
      } finally {
        // Expire the probe before a second eligibility pass could reuse it.
        t.mock.timers.tick(16_000);
      }
    }
  );
  const requests: [string, Record<string, string>][] = [
    ["/recommendations/feedback", { action: "like", galleryId: "full-2" }],
    ["/recommendations/feedback", { action: "unlike", galleryId: "full-2" }],
    [
      "/recommendations/feedback",
      { action: "mute-tag", galleryId: "full-4", tag: "tag full-4" },
    ],
    ["/recommendations/dismiss", { galleryId: "full-5" }],
    ["/recommendations/undo-dismiss", { galleryId: "full-5" }],
  ];
  for (const [route, body] of requests) {
    checks = 0;
    const response = await post(route, { source: "hitomi", ...body });
    assert.equal(response.status, 200, `${route} ${JSON.stringify(body)}`);
    assert.ok(
      response.body.recommendations?.items ?? response.body.items,
      "no recommendations in the response"
    );
    assert.equal(checks, 1, `${route} ${JSON.stringify(body)}`);
  }
});

/** Add `count` history rows served `daysAgo` days ago. */
function addHistoryRows(prefix: string, count: number, daysAgo: number) {
  const servedDate = localDate(daysAgo);
  const rows = Array.from({ length: count }, (_, i) => {
    const item = card("hitomi", `${prefix}-${i}`);
    return {
      source: item.source,
      galleryId: item.galleryId,
      servedDate,
      servedAt: `${servedDate}T00:00:00.000Z`,
      itemJson: JSON.stringify(item),
    };
  });
  for (let i = 0; i < rows.length; i += 200)
    getDb()
      .insert(schema.recommendationHistory)
      .values(rows.slice(i, i + 200))
      .run();
}

test("feedback prunes recommendation history only once it is past the buffer", async () => {
  seedFullSet();
  // Older than the 30-day window, but well under the 1,200-row cap.
  addHistoryRows("stale", 100, 40);
  const first = await post("/recommendations/dismiss", {
    source: "hitomi",
    galleryId: "full-1",
  });
  assert.equal(first.status, 200);
  // The promoted spare joins the history; nothing is pruned yet.
  assert.equal(historyCount(), 12 + 100 + 1);

  // Past 1,200 rows plus the 50-row buffer, the next write prunes.
  addHistoryRows("recent", 1_200, 1);
  const second = await post("/recommendations/dismiss", {
    source: "hitomi",
    galleryId: "full-2",
  });
  assert.equal(second.status, 200);
  assert.equal(historyCount(), 1_200);
  const stale = getDb()
    .select()
    .from(schema.recommendationHistory)
    .all()
    .filter((row) => row.galleryId.startsWith("stale-"));
  assert.deepEqual(stale, [], "rows past the 30-day window were kept");
});

const servedResponse = async () =>
  readJson(await api.request("/recommendations")) as Promise<{
    dismissedKeys: string[];
    items: { galleryId: string }[];
  }>;

test("reading recommendations before today's picks are ready does not commit a served set", async () => {
  getDb().delete(schema.keyValueStore).run();
  getDb()
    .update(schema.recommendationHistory)
    .set({ servedDate: localDate(1) })
    .run();
  assert.deepEqual((await servedResponse()).items, []);
  assert.deepEqual(lookups, []);
  const generated = await post("/recommendations", {});
  assert.equal(generated.status, 200);
  assert.ok(generated.body.items.length > 0);
  assert.deepEqual((await servedResponse()).items, generated.body.items);
});

test("dismissed galleries written outside the recommendations service are excluded at once", async () => {
  assert.deepEqual((await servedResponse()).dismissedKeys, []);
  getDb()
    .insert(schema.dismissedGalleries)
    .values({ source: "hitomi", galleryId: "2" })
    .run();
  const response = await servedResponse();
  assert.deepEqual(response.dismissedKeys, ["hitomi:2"]);
  assert.ok(!response.items.some((item) => item.galleryId === "2"));
});
