import { sendJson } from "./helpers/json.js";
import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import Database from "better-sqlite3";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const {
  listSuggestedFollows,
  followSuggestedArtist,
  setSuggestedFollowDismissed,
  followedArtists,
  artistWatchQuery,
} = await import("../src/services/suggestedFollows.js");
const { addWatchedSearch, listWatchedSearches, removeWatchedSearch } =
  await import("../src/services/watchedSearches.js");
const { recordGalleryTags } =
  await import("../src/services/recommendations.js");
const { saveRecommendationFeedback } =
  await import("../src/services/recommendationFeedback.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");
initDb();

let galleryId = 0;
function downloaded(
  source: "hitomi" | "nhentai",
  artists: string[],
  title = `Gallery ${galleryId + 1}`
) {
  const id = String(++galleryId);
  getDb()
    .insert(schema.galleryTags)
    .values({
      source,
      galleryId: id,
      title,
      artistsJson: JSON.stringify(artists),
      fetchedAt: `2026-11-${String(galleryId).padStart(2, "0")}T00:00:00Z`,
    })
    .run();
  getDb().insert(schema.ownedGalleries).values({ source, galleryId: id }).run();
}
function feedback(value: unknown) {
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: "recommendation-feedback-v1",
      valueJson: JSON.stringify(value),
    })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson: JSON.stringify(value) },
    })
    .run();
}
beforeEach(() => {
  for (const table of [
    schema.galleryTags,
    schema.ownedGalleries,
    schema.keyValueStore,
    schema.watchedSearches,
    schema.watchedSearchSeen,
    schema.jobs,
  ])
    getDb().delete(table).run();
  galleryId = 0;
});

test("artists behind several downloads are suggested on the source they came from, strongest first", () => {
  downloaded("hitomi", ["Kirin Kakeru"]);
  downloaded("nhentai", ["kirin kakeru"], "Moth and Flame");
  downloaded("nhentai", ["Kirin Kakeru"]);
  downloaded("hitomi", ["Mana", "Kirin Kakeru"]);
  downloaded("hitomi", ["Mana"]);
  downloaded("hitomi", ["One Off"]);
  downloaded("hitomi", ["n/a"]);
  downloaded("hitomi", ["n/a"]);
  const items = listSuggestedFollows();
  assert.deepEqual(
    items.map((item) => [item.artist, item.downloads]),
    [
      ["Kirin Kakeru", 4],
      ["Mana", 2],
    ]
  );
  assert.equal(items[0].source, "hitomi");
  assert.equal(items[0].query, "artist:kirin_kakeru");
  assert.ok(items[0].titles.includes("Moth and Flame"));
});

test("an artist seen on nHentai is suggested with the All sources nHentai lane's watch query", () => {
  downloaded("nhentai", ["Kirin Kakeru"]);
  downloaded("nhentai", ["Kirin Kakeru"]);
  downloaded("hitomi", ["Kirin Kakeru"]);
  const [suggestion] = listSuggestedFollows();
  assert.equal(suggestion.source, "nhentai");
  // The text the All sources nHentai lane watches for `artist:"Kirin Kakeru"`:
  // a quoted tag value and no language term, so the follow searches the
  // artist listing in the nHentai Doujin Provider's default language.
  assert.equal(suggestion.query, 'artist:"Kirin Kakeru"');
});

test("followed, muted and dismissed artists are not suggested; a liked pick counts double", () => {
  downloaded("hitomi", ["Followed One"]);
  downloaded("hitomi", ["Followed One"]);
  downloaded("nhentai", ["Followed Two"]);
  downloaded("nhentai", ["Followed Two"]);
  downloaded("hitomi", ["Muted"]);
  downloaded("hitomi", ["Muted"]);
  downloaded("hitomi", ["Dismissed"]);
  downloaded("hitomi", ["Dismissed"]);
  addWatchedSearch("hitomi", "artist:followed_one language:english");
  addWatchedSearch("nhentai", 'artist:"followed two" -artist:"muted"');
  feedback({
    liked: [
      {
        source: "hitomi",
        galleryId: "x",
        title: "Liked",
        artists: ["Liked Once"],
        tags: [],
      },
    ],
    mutedArtists: ["muted"],
    mutedTags: [],
  });
  setSuggestedFollowDismissed("Dismissed", true);
  assert.deepEqual(
    listSuggestedFollows().map((item) => [item.artist, item.liked]),
    [["Liked Once", 1]]
  );
  setSuggestedFollowDismissed("dismissed", false);
  assert.ok(
    listSuggestedFollows().some((item) => item.artist === "Dismissed"),
    "Undo brings the suggestion back"
  );
  assert.deepEqual(
    [
      ...followedArtists([
        {
          source: "ehentai",
          query: 'artist:"tanuki$" -artist:skip tag:artist',
        },
      ]),
    ],
    ["tanuki"],
    "Exclusions never count as follows"
  );
});

test("following creates a named watch once, without checking or downloading anything", async () => {
  downloaded("nhentai", ["Kirin Kakeru"]);
  downloaded("nhentai", ["Kirin Kakeru"]);
  const response = await sendJson(
    api,
    "POST",
    "/watched-searches/suggestions/follow",
    { artist: "Kirin Kakeru", source: "nhentai" }
  );
  assert.equal(response.status, 201);
  const watch = (await response.json()) as {
    query: string;
    displayName: string;
  };
  assert.equal(watch.query, 'artist:"Kirin Kakeru"');
  assert.equal(watch.displayName, "Kirin Kakeru");
  assert.equal(
    followSuggestedArtist("Kirin Kakeru", "nhentai").query,
    watch.query,
    "Following twice reuses the watch"
  );
  assert.equal(listWatchedSearches().length, 1);
  assert.equal(listSuggestedFollows().length, 0);
  assert.equal(jobQueue.list(10).length, 0, "No check or download is queued");
  assert.equal(getDb().select().from(schema.downloadQueue).all().length, 0);
  assert.equal(
    artistWatchQuery("ehentai", "Kirin Kakeru"),
    'artist:"Kirin Kakeru$" language:"english$"',
    "an E-Hentai artist watch names the language it checks"
  );
  const bad = await sendJson(
    api,
    "POST",
    "/watched-searches/suggestions/follow",
    { artist: 'a "b"', source: "hitomi" }
  );
  assert.equal(bad.status, 400);
});

/** The SQL statements `run` prepares on the database connection. */
function statementsDuring(run: () => void): string[] {
  const prepare = mock.method(Database.prototype, "prepare");
  try {
    run();
  } finally {
    prepare.mock.restore();
  }
  return prepare.mock.calls.map((call) => call.arguments[0]);
}

const suggestedArtists = () =>
  listSuggestedFollows().map((item) => item.artist);

test("loading suggestions again with nothing written in between reads no rows", () => {
  downloaded("hitomi", ["Kirin Kakeru"]);
  downloaded("hitomi", ["Kirin Kakeru"]);
  const first = listSuggestedFollows();
  let again: typeof first = [];
  const statements = statementsDuring(() => {
    again = listSuggestedFollows();
  });
  assert.deepEqual(statements, []);
  assert.deepEqual(again, first);
});

test("a completed download, feedback or a watch change shows on the next load", () => {
  downloaded("hitomi", ["Kirin Kakeru"]);
  assert.deepEqual(suggestedArtists(), []);
  const gallery = {
    source: "hitomi" as const,
    galleryId: "900",
    title: "Completed",
    artists: ["Kirin Kakeru"],
    tags: [],
  };
  recordGalleryTags(
    "hitomi",
    gallery as unknown as Parameters<typeof recordGalleryTags>[1]
  );
  assert.deepEqual(
    suggestedArtists(),
    ["Kirin Kakeru"],
    "a completed download counts"
  );
  saveRecommendationFeedback(
    "mute-artist",
    { source: "hitomi", galleryId: "900", artist: "Kirin Kakeru" },
    gallery as unknown as Parameters<typeof saveRecommendationFeedback>[2]
  );
  assert.deepEqual(
    suggestedArtists(),
    [],
    "muting the artist hides the suggestion"
  );
  saveRecommendationFeedback("unmute-artist", {
    source: "hitomi",
    galleryId: "900",
    artist: "kirin kakeru",
  });
  assert.deepEqual(
    suggestedArtists(),
    ["Kirin Kakeru"],
    "unmuting brings it back"
  );
  const watch = addWatchedSearch("hitomi", "artist:kirin_kakeru");
  assert.deepEqual(
    suggestedArtists(),
    [],
    "a watch covering the artist hides it"
  );
  removeWatchedSearch(watch.id, watch.revision);
  assert.deepEqual(
    suggestedArtists(),
    ["Kirin Kakeru"],
    "removing the watch brings it back"
  );
});

test("suggestions omit names that Follow refuses", () => {
  for (let i = 0; i < 2; i++) downloaded("hitomi", ['A"B', "x".repeat(121)]);
  assert.deepEqual(suggestedArtists(), []);
});

test("existing watches recognize E-Hentai aliases and literal Hitomi backslashes", () => {
  for (let i = 0; i < 2; i++) downloaded("hitomi", ["Mana", "A\\B"]);
  getDb()
    .insert(schema.watchedSearches)
    .values([
      { source: "ehentai", query: 'a:"mana$"' },
      { source: "hitomi", query: "artist:a\\b" },
    ])
    .run();
  assert.deepEqual(suggestedArtists(), []);
});

test("a liked download counts once for source choice but retains both ranking signals", () => {
  for (let i = 0; i < 2; i++) downloaded("hitomi", ["Mana"]);
  for (let i = 0; i < 3; i++) downloaded("nhentai", ["Mana"]);
  feedback({
    liked: ["1", "2"].map((id) => ({
      source: "hitomi",
      galleryId: id,
      title: "Liked",
      artists: ["Mana"],
      tags: [],
    })),
    mutedArtists: [],
    mutedTags: [],
  });
  const [item] = listSuggestedFollows();
  assert.deepEqual(
    [item.downloads, item.liked, item.source],
    [5, 2, "nhentai"]
  );
});

test("a dismissal survives a thousand later dismissals", () => {
  downloaded("hitomi", ["Mana"]);
  downloaded("hitomi", ["Mana"]);
  setSuggestedFollowDismissed("Mana", true);
  for (let i = 0; i < 1000; i++)
    setSuggestedFollowDismissed("Artist " + i, true);
  assert.deepEqual(suggestedArtists(), []);
});
