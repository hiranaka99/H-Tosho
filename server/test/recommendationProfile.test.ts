import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { DoujinGallery } from "../src/downloader/types.js";
import type { KavitaSeriesSignal } from "../src/services/recommendationSignals.js";
import { readJson, sendJson } from "./helpers/json.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { buildProfile, buildLocalProfile } =
  await import("../src/services/recommendationProfile.js");
const { recordGalleryTags } =
  await import("../src/services/recommendations.js");
const { buildKavitaSignals, clearRecommendationSignals } =
  await import("../src/services/recommendationSignals.js");
const { setDoujinFeatures, setKavitaConnection, setRecommendationSettings } =
  await import("../src/services/settings.js");
const { api } = await import("../src/routes/api.js");
initDb();
setDoujinFeatures(true);

beforeEach(() => {
  const db = getDb();
  for (const table of [
    schema.galleryTags,
    schema.ownedGalleries,
    schema.downloadQueue,
    schema.dismissedGalleries,
    schema.recommendationHistory,
    schema.keyValueStore,
  ])
    db.delete(table).run();
  setDoujinFeatures(true);
});

const download = (id: string, gallery: Partial<DoujinGallery> = {}) =>
  recordGalleryTags("hitomi", {
    source: "hitomi",
    galleryId: id,
    title: `Work ${id}`,
    artists: [],
    tags: [],
    pages: [],
    ...gallery,
  });
const dismiss = (
  id: string,
  reason: "owned" | "disliked" | null,
  tags: string[],
  artists: string[] = [],
  dismissedAt = new Date().toISOString()
) =>
  getDb()
    .insert(schema.dismissedGalleries)
    .values({
      source: "hitomi",
      galleryId: id,
      reason,
      tagsJson: JSON.stringify(tags.map((name) => ({ name, ns: null }))),
      artistsJson: JSON.stringify(artists),
      dismissedAt,
    })
    .run();
const like = (tags: string[]) =>
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: "recommendation-feedback-v1",
      valueJson: JSON.stringify({
        liked: [
          { source: "hitomi", galleryId: "L", title: "L", artists: [], tags },
        ],
      }),
    })
    .run();
const weightOf = (
  name: string,
  signals: KavitaSeriesSignal[] = [],
  gender: "female" | "male" | null = null
) =>
  buildProfile(signals).terms.find(
    (term) => term.name === name && term.gender === gender
  )?.weight;

test("a low rating withdraws the download it links to", () => {
  download("123", { artists: ["bad artist"], tags: ["ntr"] });
  const series: KavitaSeriesSignal = {
    name: "Series",
    tags: ["ntr"],
    artists: ["bad artist"],
    webLinks: "https://hitomi.la/galleries/123.html",
  };
  assert.equal(weightOf("bad artist", [series]), 1);
  const rated = [{ ...series, hasUserRated: true, userRating: 1 }];
  assert.equal(weightOf("bad artist", rated), undefined);
  assert.equal(weightOf("ntr", rated), undefined);
  assert.ok(buildProfile(rated).dislikedTerms["artist:bad artist"] > 0);
});

test("dismissals count against similar galleries only when the user isn't interested", () => {
  for (const id of ["1", "2", "3"]) dismiss(id, null, ["elf"], ["someone"]);
  assert.deepEqual(buildProfile([]).dislikedTerms, {}, "older dismissals");
  assert.equal(weightOf("elf"), undefined);

  dismiss("4", "owned", ["elf"], ["someone"]);
  assert.deepEqual(buildProfile([]).dislikedTerms, {});
  assert.equal(weightOf("elf"), 0.5, "an owned gallery is a mild positive");

  dismiss("5", "disliked", ["orc"], ["other"]);
  const { dislikedTerms } = buildProfile([]);
  assert.deepEqual(Object.keys(dislikedTerms).toSorted(), [
    "artist:other",
    "tag:orc",
  ]);
});

test("disliking picks barely touches the tags every pick has", () => {
  const favourites = ["stockings", "vanilla"];
  for (let i = 0; i < 50; i++) download(`d${i}`, { tags: favourites });
  const shown = Array.from({ length: 40 }, (_, i) => ({
    source: "hitomi" as const,
    galleryId: `s${i}`,
    title: "Shown",
    artists: [],
    tags: i < 4 ? [...favourites, "orc"] : favourites,
  }));
  for (let i = 0; i < 4; i++)
    dismiss(`x${i}`, "disliked", [...favourites, "orc"]);
  const { dislikedTerms } = buildProfile([], buildLocalProfile(), shown);
  assert.ok((dislikedTerms["tag:stockings"] ?? 0) < 0.05);
  assert.ok(dislikedTerms["tag:orc"] > 0.3, "what sets them apart does count");
});

test("a dislike fades over time", () => {
  const yearAgo = new Date(Date.now() - 365 * 86_400_000).toISOString();
  dismiss("1", "disliked", ["orc"], [], yearAgo);
  dismiss("2", "disliked", ["elf"]);
  const { dislikedTerms } = buildProfile([]);
  assert.ok(dislikedTerms["tag:elf"] > dislikedTerms["tag:orc"] * 2);
});

test("downloads in an excluded library do not count, even when it is a whole drive", async (t) => {
  t.after(clearRecommendationSignals);
  setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "secret" });
  setRecommendationSettings({ excludedLibraryIds: [1, 2] });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json([
      { id: 1, name: "Drive", folders: ["D:\\"] },
      { id: 2, name: "Folder", folders: ["E:\\Manga"] },
    ])
  );
  for (const [id, outputPath] of [
    ["1", "d:\\Artist\\Work 1.cbz"],
    ["2", "E:\\manga\\Work 2.cbz"],
    ["3", "E:\\Manga other\\Work 3.cbz"],
  ]) {
    download(id, { artists: [`artist ${id}`] });
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: id,
        status: "completed",
        outputFormat: "cbz",
        outputPath,
      })
      .run();
  }
  await buildKavitaSignals();
  assert.equal(weightOf("artist 1"), undefined);
  assert.equal(weightOf("artist 2"), undefined);
  assert.ok(weightOf("artist 3"), "a folder beside the library still counts");
});

test("a tag on male characters stays apart, and evidence without an area joins the known one", () => {
  download("1", { tags: ["glasses"], tagNamespaces: ["female"] });
  recordGalleryTags("nhentai", {
    source: "nhentai",
    galleryId: "2",
    title: "Two",
    artists: [],
    pages: [],
    tags: ["glasses"],
    tagNamespaces: ["tag"],
  });
  assert.equal(weightOf("glasses", [], "female"), 2);
  assert.equal(weightOf("glasses"), undefined);
  download("3", { tags: ["glasses"], tagNamespaces: ["male"] });
  assert.equal(weightOf("glasses", [], "female"), 1.5);
  assert.equal(weightOf("glasses", [], "male"), 1.5);
});

test("circles and characters shape the profile, and names listed as tags don't", () => {
  recordGalleryTags("nhentai", {
    source: "nhentai",
    galleryId: "1",
    title: "One",
    artists: ["mana"],
    groups: ["Moonlit"],
    characters: ["Ganyu"],
    pages: [],
    tags: ["elf", "mana", "Moonlit", "Ganyu", "english"],
    tagNamespaces: ["tag", "artist", "group", "character", "language"],
  });
  assert.deepEqual(
    buildProfile([])
      .terms.map(({ kind, name }) => `${kind} ${name}`)
      .toSorted(),
    ["artist mana", "character Ganyu", "group Moonlit", "tag elf"]
  );
});

test("tag pairs see every tag and need two galleries", () => {
  const incidental = Array.from({ length: 13 }, (_, i) => `a${i} once`);
  for (let i = 0; i < 4; i++)
    download(`d${i}`, {
      tags: [...incidental.map((tag) => `${tag} ${i}`), "stockings", "yuri"],
    });
  like(["r1", "r2", "r3", "r4"]);
  assert.deepEqual(
    buildProfile([]).tagPairs.map(({ a, b }) => `${a.name}+${b.name}`),
    ["stockings+yuri"]
  );
});

test("an old download whose tags were fetched later keeps its age", () => {
  getDb()
    .insert(schema.downloadQueue)
    .values({
      source: "hitomi",
      galleryId: "old",
      status: "completed",
      finishedAt: new Date(Date.now() - 720 * 86_400_000).toISOString(),
    })
    .run();
  download("old", { tags: ["elf"] });
  download("new", { tags: ["orc"] });
  assert.equal(weightOf("orc"), 1);
  assert.ok(weightOf("elf")! < 0.6);
});

test("the preferred length comes from galleries, not from manga series", () => {
  const manga = Array.from({ length: 6 }, (_, i) => ({
    name: `Manga ${i}`,
    tags: [],
    artists: [],
    pages: 200,
  }));
  assert.equal(buildProfile(manga).preferredPageCount, null);
  for (let i = 0; i < 5; i++) {
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: `g${i}`,
        status: "completed",
        progressTotal: 28,
      })
      .run();
    download(`g${i}`);
  }
  assert.equal(buildProfile(manga).preferredPageCount, 28);
});

const postDismissal = (reason: string) =>
  sendJson(api, "POST", "/recommendations/dismiss", {
    source: "hitomi",
    galleryId: "1",
    reason,
  });

test("the dismiss route saves why, names the closest copy and refuses other reasons", async () => {
  const now = new Date();
  const item = {
    source: "hitomi",
    galleryId: "1",
    title: "Lantern Keepers",
    artists: ["mana"],
    tags: ["elf"],
    tagNamespaces: ["female"],
    reasons: [],
  };
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: "recommendations-v2:2026-01-01",
      valueJson: JSON.stringify({
        date: "2026-01-01",
        generatedAt: now.toISOString(),
        mode: "library",
        profile: { artists: [], tags: [], series: [], language: null },
        items: [item],
        reserve: [],
        repeatedCount: 0,
        degradedReason: "insufficient-eligible",
      }),
    })
    .run();
  download("own", { title: "The Lantern Keeper", artists: ["mana"] });
  assert.equal((await postDismissal("bored")).status, 400);
  const response = await postDismissal("owned");
  assert.equal(response.status, 200);
  assert.equal((await readJson(response)).closestCopy, "The Lantern Keeper");
  const [saved] = getDb().select().from(schema.dismissedGalleries).all();
  assert.equal(saved.reason, "owned");
  assert.deepEqual(JSON.parse(saved.tagsJson), [{ name: "elf", ns: "female" }]);
});
