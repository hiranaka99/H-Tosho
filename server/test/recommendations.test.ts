import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, describe, test } from "node:test";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import type {
  DoujinProvider,
  DoujinSearchOptions,
  DoujinSearchResult,
  DoujinSort,
} from "../src/downloader/types.js";
import type { DoujinSource } from "../src/contracts/doujin.js";
import type { KavitaSeriesMetadataDto } from "../src/kavita/types.js";
import { readJson, sendJson } from "./helpers/json.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { KavitaClient } = await import("../src/kavita/client.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const recs = await import("../src/services/recommendations.js");
const feedback = await import("../src/services/recommendationFeedback.js");
const { eligibleRecommendations } =
  await import("../src/services/recommendationEligibility.js");
const { buildProfile } =
  await import("../src/services/recommendationProfile.js");
const settings = await import("../src/services/settings.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings, setDoujinFeatures } =
  settings;
const { api } = await import("../src/routes/api.js");

initDb();
setDoujinFeatures(true);
const originals: Record<string, DoujinProvider> = { ...doujinProviders };
after(() => {
  for (const [id, provider] of Object.entries(originals)) {
    doujinProviders[id as DoujinSource] = provider;
  }
});

function localDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function stubProvider(
  source: DoujinSource,
  idsForQuery: (query: string) => string[]
): DoujinProvider {
  return {
    id: source,
    name: source,
    async getGallery() {
      throw new Error("not used");
    },
    searchPage: async () => ({ items: [], total: 0 }),
    async search(query: string, limit?: number): Promise<DoujinSearchResult[]> {
      const ids = idsForQuery(query).slice(0, limit ?? undefined);
      return ids.map((galleryId) => ({
        source,
        galleryId,
        title: `${source} ${galleryId}`,
        tags: [],
        artists: [],
      }));
    },
  };
}

const slug = (q: string) => q.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
const keySet = (items: { source: string; galleryId: string }[]) =>
  new Set(items.map((it) => `${it.source}:${it.galleryId}`));
const overlap = (a: Set<string>, b: Set<string>) =>
  [...a].filter((k) => b.has(k)).length;

interface TestHistoryEntry {
  key: string;
  date: string;
  servedAt: string;
  item: unknown;
}

function historyRows(): TestHistoryEntry[] {
  return getDb()
    .select()
    .from(schema.recommendationHistory)
    .all()
    .map((row) => ({
      key: `${row.source}:${row.galleryId}`,
      date: row.servedDate,
      servedAt: row.servedAt,
      item: JSON.parse(row.itemJson),
    }));
}

function writeHistoryRows(history: TestHistoryEntry[]): void {
  getDb().delete(schema.recommendationHistory).run();
  for (const entry of history) {
    const separator = entry.key.indexOf(":");
    getDb()
      .insert(schema.recommendationHistory)
      .values({
        source: entry.key.slice(0, separator),
        galleryId: entry.key.slice(separator + 1),
        servedDate: entry.date,
        servedAt: entry.servedAt,
        itemJson: JSON.stringify(entry.item),
      })
      .run();
  }
}

// Taste profile: two artists + two tags across five "downloaded" galleries.
for (let i = 0; i < 3; i++) {
  recs.recordGalleryTags("hitomi", {
    source: "hitomi",
    galleryId: `dl${i}`,
    title: `DL ${i}`,
    pages: [],
    artists: ["alpha", "beta"],
    tags: ["vanilla", "romance"],
  });
}
for (let i = 0; i < 2; i++) {
  recs.recordGalleryTags("nhentai", {
    source: "nhentai",
    galleryId: `dl${i}`,
    title: `DL ${i}`,
    pages: [],
    artists: ["alpha"],
    tags: ["vanilla"],
  });
}

// Distinct galleries per query, so every refresh has a large fresh pool.
const uniquePerQuery = (q: string) =>
  Array.from({ length: 30 }, (_, i) => `${slug(q)}#${i}`);

test("fresh picks do not repeat across refreshes and days while candidates remain", async () => {
  doujinProviders.hitomi = stubProvider("hitomi", uniquePerQuery);
  // The recommender must not touch nHentai — picks come from Hitomi only.
  let nhentaiSearches = 0;
  doujinProviders.nhentai = {
    ...originals.nhentai,
    search: async () => {
      nhentaiSearches++;
      return [];
    },
  };

  const set1 = await recs.getRecommendations();
  assert.equal(set1.items.length, 12);
  assert.ok(
    set1.items.some((it) => it.reasons.length > 0),
    "no library picks in the set"
  );

  const set2 = await recs.refreshRecommendations();
  assert.equal(set2.items.length, 12);
  assert.equal(
    overlap(keySet(set2.items), keySet(set1.items)),
    0,
    "same-day refresh re-served picks"
  );

  const history = historyRows();

  // Simulate the next day: history entries dated yesterday must still be
  // excluded — that exclusion is what stops day-over-day repeats.
  const yesterday = localDate(new Date(Date.now() - 86_400_000));
  writeHistoryRows(history.map((h) => ({ ...h, date: yesterday })));
  const set3 = await recs.refreshRecommendations();
  assert.equal(set3.items.length, 12);
  assert.equal(
    overlap(keySet(set3.items), keySet([...set1.items, ...set2.items])),
    0,
    "next-day generation re-served previously-shown picks"
  );
  assert.equal(nhentaiSearches, 0, "recommender queried nHentai");
});

test("manual refresh during an in-flight generation re-rolls instead of joining it", async () => {
  // The previous test leaves today's cached set behind; clear it so the first
  // getRecommendations() below actually starts a (gated) generation.
  const today = localDate(new Date());
  getDb()
    .delete(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, `recommendations-v2:${today}`))
    .run();

  let releaseGate: (() => void) | null = null;
  const gate = new Promise<void>((r) => {
    releaseGate = r;
  });
  const gatedProvider = (source: DoujinSource): DoujinProvider => ({
    id: source,
    name: source,
    async getGallery() {
      throw new Error("not used");
    },
    searchPage: async () => ({ items: [], total: 0 }),
    async search(query: string, limit?: number): Promise<DoujinSearchResult[]> {
      await gate;
      const ids = Array.from({ length: 30 }, (_, i) => `${slug(query)}#${i}`);
      return ids.slice(0, limit ?? undefined).map((galleryId) => ({
        source,
        galleryId,
        title: `${source} ${galleryId}`,
        tags: [],
        artists: [],
      }));
    },
  });
  doujinProviders.hitomi = gatedProvider("hitomi");

  const first = recs.getRecommendations(); // starts the day's generation, stuck on the gate
  const second = recs.refreshRecommendations(); // must wait for it, then run its own roll
  releaseGate!();
  const [set1, set2] = await Promise.all([first, second]);
  assert.equal(set1.items.length, 12);
  assert.equal(set2.items.length, 12);
  assert.equal(
    overlap(keySet(set1.items), keySet(set2.items)),
    0,
    "second roll re-served picks from the first"
  );
});

test("empty daily generation is persisted and changes only on a manual refresh", async () => {
  // Fresh boundary: no history to recycle into the (would-be) set.
  getDb().delete(schema.recommendationHistory).run();
  const today = localDate(new Date());
  getDb()
    .delete(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, `recommendations-v2:${today}`))
    .run();

  let searchCalls = 0;
  const emptyProvider = (source: DoujinSource): DoujinProvider => ({
    id: source,
    name: source,
    async getGallery() {
      throw new Error("not used");
    },
    searchPage: async () => ({ items: [], total: 0 }),
    async search(): Promise<DoujinSearchResult[]> {
      searchCalls++;
      return [];
    },
  });
  doujinProviders.hitomi = emptyProvider("hitomi");

  const set1 = await recs.getRecommendations();
  assert.equal(set1.items.length, 0);
  assert.ok(
    getDb()
      .select()
      .from(schema.keyValueStore)
      .all()
      .some((r) => r.key === `recommendations-v2:${today}`),
    "empty daily set must persist"
  );

  // While the sources stay down, subsequent reads must not re-run the pipeline.
  const callsAfterFirst = searchCalls;
  const set2 = await recs.getRecommendations();
  assert.equal(set2.items.length, 0);
  assert.equal(set2.generatedAt, set1.generatedAt);
  assert.equal(
    searchCalls,
    callsAfterFirst,
    "an empty set must not regenerate on another app opening"
  );

  // A manual refresh explicitly re-rolls, even after an empty first pass.
  const set3 = await recs.refreshRecommendations();
  assert.equal(set3.items.length, 0);
  assert.ok(
    searchCalls > callsAfterFirst,
    "manual refresh did not regenerate the empty set"
  );
});

// Twenty-four galleries shared by every query — two fresh sets, then the
// least-recent first set must be reused to preserve the twelve-card contract.
const shared = () => Array.from({ length: 24 }, (_, i) => String(i));

test("history stops checking batches once twelve distinct eligible picks are found", async (t) => {
  const { getDownloaderSettings } = await import("../src/services/settings.js");
  const previous = getDownloaderSettings();
  setDownloaderSettings({ ...previous, hitomiBannedTags: ["blocked"] });
  t.after(() => setDownloaderSettings(previous));
  const start = Date.now() - 300_000;
  writeHistoryRows(
    Array.from({ length: 180 }, (_, i) => {
      const galleryId = `historic-${i}`;
      return {
        key: `hitomi:${galleryId}`,
        date: localDate(new Date()),
        servedAt: new Date(start + i * 1000).toISOString(),
        item: {
          source: "hitomi",
          galleryId,
          title: galleryId,
          tags: [],
          reasons: [],
          artists:
            i < 50
              ? ["Same artist"]
              : i === 51
                ? ["Other", " same ARTIST "]
                : [`Artist ${i}`],
        },
      };
    })
  );
  const checks: number[] = [];
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async filterRecommendations(items) {
      checks.push(items.length);
      return items.filter((item) => item.galleryId !== "historic-50");
    },
  };
  const set = await recs.refreshRecommendations();
  assert.equal(set.repeatedCount, 12);
  assert.deepEqual(
    set.items.map((item) => item.galleryId),
    [
      "historic-0",
      ...Array.from({ length: 11 }, (_, i) => `historic-${i + 52}`),
    ]
  );
  assert.deepEqual(checks, [50, 50]);
});

test("same-day exhaustion reuses least-recent picks to keep twelve visible", async () => {
  getDb().delete(schema.recommendationHistory).run();

  doujinProviders.hitomi = stubProvider("hitomi", shared);
  const set1 = await recs.refreshRecommendations();
  assert.equal(set1.items.length, 12);
  const set2 = await recs.refreshRecommendations();
  assert.equal(set2.items.length, 12);
  assert.equal(
    overlap(keySet(set2.items), keySet(set1.items)),
    0,
    "second refresh re-served picks while fresh candidates remained"
  );

  const set3 = await recs.refreshRecommendations();
  assert.equal(set3.items.length, 12);
  assert.equal(set3.repeatedCount, 12);
  assert.equal(set3.degradedReason, "same-day-pool-exhausted");
  assert.deepEqual(keySet(set3.items), keySet(set1.items));
});

test("exhausted pool recycles previously-served picks from earlier days, never today's", async () => {
  getDb().delete(schema.recommendationHistory).run();

  doujinProviders.hitomi = stubProvider("hitomi", shared);
  const set1 = await recs.refreshRecommendations();
  const set2 = await recs.refreshRecommendations();
  assert.equal(set1.items.length, 12);
  assert.equal(set2.items.length, 12);
  assert.equal(
    overlap(keySet(set2.items), keySet(set1.items)),
    0,
    "second refresh re-served picks while fresh candidates remained"
  );

  // Yesterday's picks sit at the front of the history (oldest first).
  const yesterday = localDate(new Date(Date.now() - 86_400_000));
  const older = Array.from({ length: 12 }, (_, i) => ({
    key: `hitomi:old-${i}`,
    date: yesterday,
    servedAt: `${yesterday}T00:00:${String(i).padStart(2, "0")}.000Z`,
    item: {
      source: "hitomi",
      galleryId: `old-${i}`,
      title: `Old ${i}`,
      tags: [],
      artists: [],
      reasons: [] as string[],
    },
  }));
  writeHistoryRows([...older, ...historyRows()]);

  // Fresh pool exhausted → tops up from the least-recent entries, yesterday's.
  const set3 = await recs.refreshRecommendations();
  assert.equal(set3.items.length, 12);
  const servedToday = keySet([...set1.items, ...set2.items]);
  for (const it of set3.items) {
    const k = `${it.source}:${it.galleryId}`;
    assert.ok(!servedToday.has(k), `same-day re-serve: ${k}`);
    assert.ok(
      k.startsWith("hitomi:old-"),
      `expected a recycled older pick, got ${k}`
    );
  }
  assert.equal(set3.repeatedCount, 12);

  // Re-serving a recycled pick refreshes its exclusion window.

  const today = localDate(new Date());
  assert.ok(
    historyRows().every((h) => h.date === today),
    "history kept stale serve dates after recycling"
  );
});
test("repeated refreshes rotate through a static ranking via seeded skips", async () => {
  getDb().delete(schema.recommendationHistory).run();

  // One long static ranking shared by every query (like Hitomi's popularity
  // sort for a narrow niche), honoring the skip option like the real provider.
  const RANK = Array.from({ length: 90 }, (_, i) => `shared-${i}`);
  doujinProviders.hitomi = {
    id: "hitomi",
    name: "hitomi",
    async getGallery() {
      throw new Error("not used");
    },
    searchPage: async () => ({ items: [], total: 0 }),
    async search(
      _query: string,
      limit?: number,
      _sort?: DoujinSort,
      opts?: DoujinSearchOptions
    ): Promise<DoujinSearchResult[]> {
      const start = Math.min(opts?.skip ?? 0, RANK.length);
      return RANK.slice(start, start + (limit ?? 24)).map((galleryId) => ({
        source: "hitomi",
        galleryId,
        title: galleryId,
        tags: [],
        artists: [],
      }));
    },
  };

  const union = new Set<string>();
  for (let i = 0; i < 6; i++) {
    const set = await recs.refreshRecommendations();
    for (const it of set.items) union.add(`${it.source}:${it.galleryId}`);
  }
  // Without window rotation every roll would draw the identical top slice and
  // the union over six refreshes would be exactly 24.
  assert.ok(
    union.size > 24,
    `rotation not observed: ${union.size} distinct picks over 6 refreshes`
  );
});

test("profile mutation during generation cannot commit the stale set", async () => {
  getDb().delete(schema.recommendationHistory).run();
  const today = localDate(new Date());
  getDb()
    .delete(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, `recommendations-v2:${today}`))
    .run();
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gated = true;
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", (query) =>
      Array.from({ length: 30 }, (_, i) => `${slug(query)}-${i}`)
    ),
    async search(query: string, limit?: number): Promise<DoujinSearchResult[]> {
      if (gated) {
        gated = false;
        await gate;
      }
      return Array.from({ length: limit ?? 12 }, (_, i) => ({
        source: "hitomi",
        galleryId: `${slug(query)}-${i}-${gated}`,
        title: query,
        tags: [],
        artists: [],
      }));
    },
  };

  const pending = recs.refreshRecommendations();
  recs.setExcludedLibraries([99]);
  release!();
  const set = await pending;
  const cached = getDb()
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, `recommendations-v2:${today}`))
    .get();
  assert.ok(cached);
  assert.deepEqual(JSON.parse(cached.valueJson).items, set.items);
});

test("reports popular mode when profile searches produce no personalized picks", async () => {
  getDb().delete(schema.recommendationHistory).run();
  doujinProviders.hitomi = stubProvider("hitomi", (query) =>
    query === "doujinshi"
      ? Array.from({ length: 12 }, (_, i) => `popular-${i}`)
      : []
  );
  const set = await recs.refreshRecommendations();
  assert.equal(set.mode, "popular");
  assert.ok(set.items.every((item) => item.reasons.length === 0));
});

test("completed downloads preserve remaining picks and their order until an explicit refresh", async () => {
  const today = localDate(new Date());
  let searches = 0;
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async search(query: string, limit?: number) {
      searches++;
      return Array.from({ length: limit ?? 30 }, (_, i) => ({
        source: "hitomi" as const,
        galleryId: `stable-${slug(query)}-${i}`,
        title: `Stable ${query} ${i}`,
        tags: [],
        artists: [],
      }));
    },
  };
  const initial = await recs.refreshRecommendations();
  assert.equal(initial.items.length, 12);
  const cacheBefore = getDb()
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, `recommendations-v2:${today}`))
    .get()!.valueJson;
  const callsBefore = searches;
  const complete = (item: (typeof initial.items)[number]) =>
    recs.recordGalleryTags(item.source, {
      ...item,
      pages: [],
      artists: ["new artist"],
      tags: ["new tag"],
    });
  complete(initial.items[3]);
  complete(initial.items[8]);
  const expected = initial.items.filter((_, i) => i !== 3 && i !== 8);
  const remaining = await recs.getRecommendations();
  assert.deepEqual(
    remaining.items,
    expected,
    "download reshuffled or replaced remaining picks"
  );
  assert.equal(remaining.generatedAt, initial.generatedAt);
  assert.ok(
    remaining.ownedKeys.includes(`hitomi:${initial.items[3].galleryId}`)
  );
  assert.deepEqual(
    (await recs.getRecommendations()).items,
    expected,
    "reopening the tab changed remaining picks"
  );
  assert.equal(
    searches,
    callsBefore,
    "completed download triggered a new recommendation search"
  );
  assert.equal(
    getDb()
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, `recommendations-v2:${today}`))
      .get()!.valueJson,
    cacheBefore
  );

  // Even when every pick has been downloaded, only Refresh should roll a new set.
  expected.forEach(complete);
  assert.deepEqual((await recs.getRecommendations()).items, []);
  assert.equal(searches, callsBefore);
  const refreshed = await recs.refreshRecommendations();
  assert.ok(refreshed.items.length > 0);
  assert.equal(overlap(keySet(initial.items), keySet(refreshed.items)), 0);
  assert.ok(
    buildProfile([]).terms.some(
      (term) =>
        term.kind === "artist" &&
        term.name === "new artist" &&
        term.weight >= 12
    ),
    "completed downloads did not update the taste inputs"
  );
});

test("malformed cached recommendation payloads are regenerated", async () => {
  getDb().delete(schema.recommendationHistory).run();
  const today = localDate(new Date());
  const valueJson = JSON.stringify({ items: [{ source: "hitomi" }] });
  getDb()
    .insert(schema.keyValueStore)
    .values({ key: `recommendations-v2:${today}`, valueJson })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson },
    })
    .run();
  doujinProviders.hitomi = stubProvider("hitomi", (query) =>
    query === "doujinshi" ? ["regenerated"] : []
  );
  const set = await recs.getRecommendations();
  assert.ok(set.items.some((item) => item.galleryId === "regenerated"));
});

test("current bans exclude cached and recycled recommendation cards", async () => {
  getDb().delete(schema.recommendationHistory).run();
  const today = localDate(new Date());
  const item = {
    source: "hitomi",
    galleryId: "banned-history",
    title: "Blocked gallery",
    tags: ["blocked"],
    artists: [],
    reasons: [],
  };
  writeHistoryRows([
    {
      key: "hitomi:banned-history",
      date: today,
      servedAt: new Date().toISOString(),
      item,
    },
  ]);
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    hitomiBannedTags: ["blocked"],
  });
  doujinProviders.hitomi = stubProvider("hitomi", () => []);
  try {
    const set = await recs.refreshRecommendations();
    assert.equal(
      set.items.some((pick) => pick.galleryId === "banned-history"),
      false
    );
    assert.equal(
      (await recs.getRecommendations()).items.some(
        (pick) => pick.galleryId === "banned-history"
      ),
      false
    );
  } finally {
    setDownloaderSettings(DEFAULT_DOWNLOADER);
  }
});

test("download ownership survives queue clearing and warm refresh needs no new search", async () => {
  getDb().delete(schema.recommendationHistory).run();
  recs.recordGalleryTags("hitomi", {
    source: "hitomi",
    galleryId: "durable-owned",
    title: "Owned",
    tags: [],
    artists: [],
    pages: [],
  });
  getDb().delete(schema.downloadQueue).run();
  let searches = 0;
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async search(query, limit) {
      searches += 1;
      return [
        "durable-owned",
        ...Array.from({ length: 100 }, (_, i) => `${slug(query)}-warm-${i}`),
      ]
        .slice(0, limit ?? 24)
        .map((galleryId) => ({
          source: "hitomi",
          galleryId,
          title: galleryId,
          tags: [],
          artists: [],
        }));
    },
  };
  const first = await recs.refreshRecommendations();
  const calls = searches;
  const second = await recs.refreshRecommendations();
  assert.equal(
    first.items.some((item) => item.galleryId === "durable-owned"),
    false
  );
  assert.equal(
    second.items.some((item) => item.galleryId === "durable-owned"),
    false
  );
  assert.ok(second.ownedKeys.includes("hitomi:durable-owned"));
  assert.equal(searches, calls);
  assert.equal(overlap(keySet(first.items), keySet(second.items)), 0);
});

test("artist-constrained warm pools fetch fresh candidates before reusing history", async () => {
  getDb().delete(schema.recommendationHistory).run();
  let searches = 0;
  let diverse = false;
  const fetchedKeys = new Set<string>();
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async search(query, limit = 24) {
      searches += 1;
      return Array.from({ length: limit }, (_, i) => {
        const galleryId = `${diverse ? "diverse" : "constrained"}-${slug(query)}-${i}`;
        fetchedKeys.add(galleryId);
        return {
          source: "hitomi" as const,
          galleryId,
          title: galleryId,
          tags: [],
          artists: diverse ? [galleryId] : ["shared artist"],
        };
      });
    },
  };

  const first = await recs.refreshRecommendations();
  assert.equal(first.items.length, 1);
  assert.ok(
    fetchedKeys.size > 24,
    "scenario must have enough raw galleries to appear full"
  );
  const calls = searches;
  diverse = true;
  const second = await recs.refreshRecommendations();
  assert.ok(
    searches > calls,
    "artist-constrained pool prevented replenishment"
  );
  assert.ok(
    searches - calls <= 10,
    "replenishment exceeded one batch of searches"
  );
  assert.equal(second.items.length, 12);
  assert.equal(second.repeatedCount, 0);
  assert.equal(overlap(keySet(first.items), keySet(second.items)), 0);
  assert.equal(new Set(second.items.flatMap((item) => item.artists)).size, 12);
});

test("provider exclusions do not let an ineligible warm pool prevent replenishment", async () => {
  getDb().delete(schema.recommendationHistory).run();
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    hitomiBannedTags: ["blocked"],
  });
  let searches = 0;
  let excludeOld = false;
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async search(query, limit = 24) {
      searches += 1;
      return Array.from({ length: limit }, (_, i) => {
        const galleryId = `${excludeOld ? "eligible-new" : "eligible-old"}-${slug(query)}-${i}`;
        return {
          source: "hitomi" as const,
          galleryId,
          title: galleryId,
          tags: [],
          artists: [],
        };
      });
    },
    async filterRecommendations(items) {
      return excludeOld
        ? items.filter((item) => item.galleryId.startsWith("eligible-new"))
        : items;
    },
  };
  try {
    const first = await recs.refreshRecommendations();
    assert.equal(first.items.length, 12);
    const calls = searches;
    excludeOld = true;
    const second = await recs.refreshRecommendations();
    assert.ok(searches > calls, "ineligible pool prevented replenishment");
    assert.equal(second.items.length, 12);
    assert.ok(
      second.items.every((item) => item.galleryId.startsWith("eligible-new"))
    );
    assert.equal(second.repeatedCount, 0);
  } finally {
    setDownloaderSettings(DEFAULT_DOWNLOADER);
  }
});

test("popular reserves exclude visible cards and replace all twelve dismissals without searches", async () => {
  getDb().delete(schema.recommendationHistory).run();
  let searches = 0;
  const ids = Array.from({ length: 24 }, (_, i) => `popular-reserve-${i}`);
  doujinProviders.hitomi = stubProvider("hitomi", (query) => {
    searches += 1;
    return query === "doujinshi" ? ids : [];
  });

  const initial = await recs.refreshRecommendations();
  assert.equal(initial.mode, "popular");
  assert.equal(initial.items.length, 12);
  const today = localDate(new Date());
  const row = getDb()
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, `recommendations-v2:${today}`))
    .get();
  assert.ok(row);
  const cached = JSON.parse(row.valueJson) as { reserve: DoujinSearchResult[] };
  assert.equal(cached.reserve.length, 12);
  assert.equal(overlap(keySet(initial.items), keySet(cached.reserve)), 0);

  const calls = searches;
  let current = initial;
  for (const item of initial.items) {
    current = await recs.dismissAndReplace(item.source, item.galleryId);
    assert.equal(
      current.items.length,
      12,
      "dismissal ran out of usable reserves"
    );
    assert.equal(searches, calls, "dismissal performed remote searches");
    assert.ok(!keySet(current.items).has(`${item.source}:${item.galleryId}`));
  }
  assert.deepEqual(keySet(current.items), keySet(cached.reserve));
});

test("metadata and recommendation preference changes preserve the daily set until explicit refresh", async () => {
  let calls = 0;
  const provider = stubProvider("hitomi", () =>
    Array.from({ length: 100 }, (_, index) => `stable-day-${index}`)
  );
  doujinProviders.hitomi = {
    ...provider,
    async search(...args) {
      calls++;
      return provider.search(...args);
    },
  };
  const first = await recs.refreshRecommendations();
  const before = calls;
  const today = localDate(new Date());
  const cacheBefore = getDb()
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, `recommendations-v2:${today}`))
    .get()!.valueJson;
  const { invalidateSeriesArtists } =
    await import("../src/services/seriesArtists.js");
  invalidateSeriesArtists(42);
  setDownloaderSettings(DEFAULT_DOWNLOADER);
  recs.setExcludedLibraries([7]);
  const second = await recs.getRecommendations();
  assert.deepEqual(second.items, first.items);
  assert.equal(second.generatedAt, first.generatedAt);
  assert.equal(calls, before, "changing inputs must not run provider searches");
  assert.equal(
    getDb()
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, `recommendations-v2:${today}`))
      .get()!.valueJson,
    cacheBefore
  );
  recs.setExcludedLibraries([]);
  await recs.refreshRecommendations();
  assert.ok(calls > before, "explicit refresh uses updated inputs");
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const cachedPicks = (date: string) =>
  getDb()
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, `recommendations-v2:${date}`))
    .get();

test("background preloading persists picks at startup and each local day without app requests", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setInterval"],
    now: new Date(2030, 0, 10, 23, 59, 30),
  });
  let calls = 0;
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async search(query, limit) {
      calls++;
      return Array.from({ length: limit ?? 30 }, (_, index) => ({
        source: "hitomi" as const,
        galleryId: `${localDate(new Date())}-${slug(query)}-${index}`,
        title: `Daily ${index}`,
        artists: [],
        tags: [],
      }));
    },
  };
  const stop = recs.startRecommendationPreloading();
  t.after(stop);
  await tick();
  assert.ok(
    cachedPicks("2030-01-10"),
    "startup must persist picks before any app request"
  );
  assert.ok(calls > 0);
  const before = calls;
  const first = await recs.getRecommendations();
  assert.equal(first.date, "2030-01-10");
  assert.equal(calls, before);

  t.mock.timers.tick(30_000);
  const edited = await recs.dismissAndReplace(
    "hitomi",
    first.items[0].galleryId
  );
  assert.equal(
    edited.date,
    first.date,
    "feedback after midnight should edit the displayed day"
  );
  assert.equal(
    calls,
    before,
    "dismissing a card after midnight must not generate a new daily set"
  );

  t.mock.timers.tick(30_000);
  await tick();
  assert.ok(
    cachedPicks("2030-01-11"),
    "daily picks must be ready without an app request"
  );
  const afterPreload = calls;
  const next = await recs.getRecommendations();
  assert.equal(next.date, "2030-01-11");
  assert.notEqual(next.generatedAt, first.generatedAt);
  assert.equal(
    calls,
    afterPreload,
    "opening the app must reuse preloaded picks"
  );
  assert.equal(overlap(keySet(first.items), keySet(next.items)), 0);

  // Restarts and periodic checks must reuse today's persisted selection.
  stop();
  const stopRestarted = recs.startRecommendationPreloading();
  t.after(stopRestarted);
  await tick();
  t.mock.timers.tick(60_000);
  await tick();
  assert.equal(
    calls,
    afterPreload,
    "same-day startup and timer checks must not re-roll"
  );
  assert.deepEqual((await recs.getRecommendations()).items, next.items);

  stopRestarted();
  t.mock.timers.tick(86_400_000);
  await tick();
  assert.equal(calls, afterPreload, "shutdown must stop background preloading");
  assert.equal(cachedPicks("2030-01-12"), undefined);
  const stopCatchUp = recs.startRecommendationPreloading();
  t.after(stopCatchUp);
  await tick();
  assert.ok(
    cachedPicks("2030-01-12"),
    "startup after downtime must prepare the current day"
  );
});

test("slow background preloading shares generation with app requests and skips overlapping ticks", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setInterval"],
    now: new Date(2030, 0, 15, 12),
  });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async search(query, limit = 30) {
      calls++;
      entered.resolve();
      await release.promise;
      return Array.from({ length: limit }, (_, index) => ({
        source: "hitomi" as const,
        galleryId: `preload-${slug(query)}-${index}`,
        title: `Preloaded ${index}`,
        artists: [],
        tags: [],
      }));
    },
  };
  const stop = recs.startRecommendationPreloading();
  t.after(stop);
  try {
    await entered.promise;
    const before = calls;
    t.mock.timers.tick(180_000);
    const request = recs.getRecommendations();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      calls,
      before,
      "timer ticks and app requests must not start another generation"
    );
    release.resolve();
    const result = await request;
    assert.equal(result.items.length, 12);
    const afterPreload = calls;
    assert.deepEqual((await recs.getRecommendations()).items, result.items);
    assert.equal(calls, afterPreload);
  } finally {
    release.resolve();
  }
});

test("background preloading retries a failed attempt on the next tick", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setInterval"],
    now: new Date(2030, 0, 20, 12),
  });
  const db = getDb();
  const select = db.select;
  let fail = true;
  const selectMock = t.mock.method(
    db,
    "select",
    function (...args: Parameters<typeof select>) {
      if (fail) {
        fail = false;
        throw new Error("Temporary database failure");
      }
      return select.apply(db, args);
    }
  );
  const warning = t.mock.method(console, "warn", () => {});
  let calls = 0;
  const provider = stubProvider("hitomi", (query) =>
    Array.from({ length: 30 }, (_, index) => `retry-${slug(query)}-${index}`)
  );
  doujinProviders.hitomi = {
    ...provider,
    async search(...args) {
      calls++;
      return provider.search(...args);
    },
  };
  const stop = recs.startRecommendationPreloading();
  t.after(stop);
  await tick();
  selectMock.mock.restore();
  assert.equal(calls, 0);
  assert.equal(warning.mock.callCount(), 1);
  t.mock.timers.tick(60_000);
  await tick();
  assert.ok(calls > 0);
  assert.ok(
    db
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "recommendations-v2:2030-01-20"))
      .get()
  );
  const afterPreload = calls;
  await recs.getRecommendations();
  assert.equal(calls, afterPreload);
});

test("concurrent dismissals preserve both replacements when provider eligibility is delayed", async () => {
  const { getDownloaderSettings } = await import("../src/services/settings.js");
  const previousSettings = getDownloaderSettings();
  let serial = 0;
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async search(_query, limit = 30) {
      return Array.from({ length: limit }, () => ({
        source: "hitomi" as const,
        galleryId: `concurrent-${++serial}`,
        title: `Concurrent ${serial}`,
        tags: [],
        artists: [],
      }));
    },
  };
  setDownloaderSettings({ ...previousSettings, hitomiBannedTags: [] });
  const initial = await recs.refreshRecommendations();
  assert.equal(initial.items.length, 12);
  const [first, second] = initial.items;
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let checks = 0;
  doujinProviders.hitomi.filterRecommendations = async (items) => {
    if (++checks === 1) {
      entered.resolve();
      await release.promise;
    }
    return items;
  };
  try {
    setDownloaderSettings({
      ...previousSettings,
      hitomiBannedTags: ["blocked"],
    });
    const a = recs.dismissAndReplace(first.source, first.galleryId);
    await entered.promise;
    const b = recs.dismissAndReplace(second.source, second.galleryId);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      checks,
      1,
      "a second displayed mutation crossed the in-flight commit"
    );
    release.resolve();
    await Promise.all([a, b]);
    const result = await recs.getRecommendations();
    assert.equal(result.items.length, 12);
    assert.ok(
      !result.items.some(
        (item) =>
          item.galleryId === first.galleryId ||
          item.galleryId === second.galleryId
      )
    );
    const cached = getDb()
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, `recommendations-v2:${result.date}`))
      .get()!;
    assert.deepEqual(JSON.parse(cached.valueJson).items, result.items);
  } finally {
    release.resolve();
    setDownloaderSettings(previousSettings);
  }
});

test("dismissals reuse provider verdicts until the banned-tag list changes", async () => {
  const { getDownloaderSettings } = await import("../src/services/settings.js");
  const previousSettings = getDownloaderSettings();
  getDb().delete(schema.recommendationHistory).run();
  let serial = 0;
  const checked: string[][] = [];
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async search(_query, limit = 30) {
      return Array.from({ length: limit }, () => ({
        source: "hitomi" as const,
        galleryId: `verdict-${++serial}`,
        title: `Verdict ${serial}`,
        tags: [],
        artists: [],
      }));
    },
    async filterRecommendations(items) {
      checked.push(items.map((item) => item.galleryId));
      return items;
    },
  };
  try {
    setDownloaderSettings({
      ...previousSettings,
      hitomiBannedTags: ["blocked"],
    });
    const initial = await recs.refreshRecommendations();
    assert.equal(initial.items.length, 12);

    checked.length = 0;
    const afterDismiss = await recs.dismissAndReplace(
      initial.items[0].source,
      initial.items[0].galleryId
    );
    assert.equal(afterDismiss.items.length, 12);
    assert.deepEqual(checked, [], "dismissal waited on a provider recheck");

    await recs.getRecommendations();
    assert.deepEqual(checked, [], "a cached page load waited on a recheck");

    setDownloaderSettings({
      ...previousSettings,
      hitomiBannedTags: ["blocked", "also blocked"],
    });
    checked.length = 0;
    await recs.dismissAndReplace(
      afterDismiss.items[0].source,
      afterDismiss.items[0].galleryId
    );
    assert.ok(
      checked.length > 0,
      "a changed banned-tag list must recheck served cards"
    );
  } finally {
    setDownloaderSettings(previousSettings);
  }
});

/** Today's set, rolled with a stub whose banned-tag recheck keeps everything. */
async function rollWithBannedTags(
  t: import("node:test").TestContext,
  prefix: string
) {
  const { getDownloaderSettings } = await import("../src/services/settings.js");
  const previousSettings = getDownloaderSettings();
  getDb().delete(schema.recommendationHistory).run();
  let serial = 0;
  const checked: string[][] = [];
  const provider: DoujinProvider = {
    ...stubProvider("hitomi", () => []),
    async search(_query, limit = 30) {
      return Array.from({ length: limit }, () => ({
        source: "hitomi" as const,
        galleryId: `${prefix}-${++serial}`,
        title: `${prefix} ${serial}`,
        tags: [],
        artists: [`${prefix} artist ${serial}`],
      }));
    },
    async filterRecommendations(items) {
      checked.push(items.map((item) => item.galleryId));
      return items;
    },
  };
  doujinProviders.hitomi = provider;
  setDownloaderSettings({ ...previousSettings, hitomiBannedTags: ["blocked"] });
  t.after(() => setDownloaderSettings(previousSettings));
  const rolled = await recs.refreshRecommendations();
  assert.equal(rolled.items.length, 12);
  return { rolled, provider, checked, previousSettings };
}

test("a cached daily read checks library archives without blocking on the disk", async (t) => {
  const { rolled } = await rollWithBannedTags(t, "disk-read");
  const [held] = rolled.items;
  const file = path.join(dataDir, "disk-read-held.cbz");
  fs.writeFileSync(file, "archive");
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: `duplicate-file:${file}`,
      valueJson: JSON.stringify({
        source: "library",
        galleryId: file,
        path: file,
        title: held.title,
        artists: held.artists,
      }),
    })
    .run();
  t.after(() => {
    getDb()
      .delete(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, `duplicate-file:${file}`))
      .run();
  });
  const syncCalls: string[] = [];
  for (const name of [
    "existsSync",
    "statSync",
    "lstatSync",
    "accessSync",
  ] as const) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      syncCalls.push(`${name}(${String(args[0])})`);
      return original(...args);
    });
  }
  const cached = await recs.getRecommendations();
  t.mock.restoreAll();
  assert.deepEqual(syncCalls, []);
  assert.deepEqual(cached.items, rolled.items.slice(1));
});

const key = (item: { source: string; galleryId: string }) =>
  `${item.source}:${item.galleryId}`;

test("cached daily reads reflect dismissals, undo and completed downloads at once", async (t) => {
  const { rolled } = await rollWithBannedTags(t, "reflect-read");
  const [dismissed, downloaded] = rolled.items;
  const ownedBefore = (await recs.getRecommendations()).ownedKeys;
  assert.ok(ownedBefore.includes("hitomi:dl0"), "owned keys are incomplete");

  await recs.dismissAndReplace(dismissed.source, dismissed.galleryId);
  const afterDismiss = await recs.getRecommendations();
  assert.ok(!keySet(afterDismiss.items).has(key(dismissed)));
  assert.ok(afterDismiss.dismissedKeys.includes(key(dismissed)));
  assert.deepEqual(afterDismiss.ownedKeys, ownedBefore);

  await recs.undoDismiss(dismissed.source, dismissed.galleryId);
  const afterUndo = await recs.getRecommendations();
  assert.ok(keySet(afterUndo.items).has(key(dismissed)));
  assert.ok(!afterUndo.dismissedKeys.includes(key(dismissed)));

  recs.recordGalleryTags(downloaded.source, { ...downloaded, pages: [] });
  const afterDownload = await recs.getRecommendations();
  assert.ok(!keySet(afterDownload.items).has(key(downloaded)));
  assert.deepEqual(
    afterDownload.ownedKeys.toSorted(),
    [...ownedBefore, key(downloaded)].toSorted()
  );
});

test("startup preloading judges today's cached cards so the first page load needn't", async (t) => {
  const { provider, checked } = await rollWithBannedTags(t, "restart-read");
  // A restarted server holds no verdicts: a fresh provider object has none.
  const restarted: DoujinProvider = { ...provider };
  doujinProviders.hitomi = restarted;
  checked.length = 0;
  const stop = recs.startRecommendationPreloading();
  t.after(stop);
  await settle();
  assert.ok(checked.length > 0, "preloading left the cached cards unjudged");
  checked.length = 0;
  await recs.getRecommendations();
  assert.deepEqual(checked, [], "the first page load waited on a recheck");
});

test("reading today's cached set does not wait behind a running refresh", async (t) => {
  const { rolled, provider } = await rollWithBannedTags(t, "locked-read");
  const rechecking = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  // Rolls always recheck, so the refresh parks inside its recheck.
  provider.filterRecommendations = async (items) => {
    rechecking.resolve();
    await release.promise;
    return items;
  };
  const refresh = recs.refreshRecommendations();
  t.after(async () => {
    release.resolve();
    await refresh.catch(() => {});
  });
  await rechecking.promise;
  const read = await Promise.race([
    recs.getRecommendations(),
    new Promise<"blocked">((resolve) =>
      setTimeout(() => resolve("blocked"), 500)
    ),
  ]);
  assert.notEqual(read, "blocked", "the cached read waited for the refresh");
  assert.deepEqual(read !== "blocked" && read.items, rolled.items);
  release.resolve();
  const refreshed = await refresh;
  assert.equal(overlap(keySet(rolled.items), keySet(refreshed.items)), 0);
});

test("a changed banned-tag list rechecks the cached daily set", async (t) => {
  const { rolled, provider, checked, previousSettings } =
    await rollWithBannedTags(t, "cached-ban");
  const newlyBanned = rolled.items[2].galleryId;
  provider.filterRecommendations = async (items) => {
    checked.push(items.map((item) => item.galleryId));
    return items.filter((item) => item.galleryId !== newlyBanned);
  };
  setDownloaderSettings({
    ...previousSettings,
    hitomiBannedTags: ["blocked", "newly blocked"],
  });
  checked.length = 0;
  const first = await recs.getRecommendations();
  assert.ok(checked.length > 0, "the new banned-tag list reused old verdicts");
  assert.ok(!first.items.some((item) => item.galleryId === newlyBanned));
  checked.length = 0;
  const second = await recs.getRecommendations();
  assert.deepEqual(checked, [], "fresh verdicts were not reused");
  assert.ok(!second.items.some((item) => item.galleryId === newlyBanned));
});

test("a dismissal keeps today's picks when the banned-tag recheck fails", async (t) => {
  const { rolled, provider, previousSettings } = await rollWithBannedTags(
    t,
    "failed-recheck"
  );
  const recheck = provider.filterRecommendations;
  provider.filterRecommendations = async () => {
    throw new Error("Hitomi is down");
  };
  setDownloaderSettings({
    ...previousSettings,
    hitomiBannedTags: ["blocked", "newly blocked"],
  });
  const [dismissed, ...others] = rolled.items;
  const during = await recs.dismissAndReplace(
    dismissed.source,
    dismissed.galleryId
  );
  assert.deepEqual(during.items, [], "an unchecked pick was shown");

  provider.filterRecommendations = recheck;
  const recovered = await recs.getRecommendations();
  assert.deepEqual(
    recovered.items.map((item) => item.galleryId),
    others.map((item) => item.galleryId)
  );
  const next = await recs.dismissAndReplace(
    others[0].source,
    others[0].galleryId
  );
  assert.equal(next.items.length, 12, "the kept spares fill both gaps");
});

test("undoing a dismissal while the banned-tag recheck fails brings the pick back later", async (t) => {
  const { rolled, provider, previousSettings } = await rollWithBannedTags(
    t,
    "failed-undo"
  );
  const [pick] = rolled.items;
  await recs.dismissAndReplace(pick.source, pick.galleryId);
  const recheck = provider.filterRecommendations;
  provider.filterRecommendations = async () => {
    throw new Error("Hitomi is down");
  };
  setDownloaderSettings({
    ...previousSettings,
    hitomiBannedTags: ["blocked", "newly blocked"],
  });
  assert.deepEqual(
    (await recs.undoDismiss(pick.source, pick.galleryId)).items,
    []
  );
  provider.filterRecommendations = recheck;
  const recovered = await recs.getRecommendations();
  assert.equal(recovered.items.length, 12);
  assert.equal(recovered.items[0].galleryId, pick.galleryId);
});

test("checked picks stay visible when only the spares' recheck fails", async (t) => {
  const { rolled, provider, previousSettings } = await rollWithBannedTags(
    t,
    "failed-spares"
  );
  setDownloaderSettings({
    ...previousSettings,
    hitomiBannedTags: ["blocked", "newly blocked"],
  });
  // Loading the page rechecks the visible picks, not the spares.
  await recs.getRecommendations();
  provider.filterRecommendations = async () => {
    throw new Error("Hitomi is down");
  };
  const [dismissed, ...others] = rolled.items;
  const during = await recs.dismissAndReplace(
    dismissed.source,
    dismissed.galleryId
  );
  assert.deepEqual(
    during.items.map((item) => item.galleryId),
    others.map((item) => item.galleryId)
  );
});

test("a refresh keeps today's picks when the banned-tag check fails", async (t) => {
  const { rolled, provider } = await rollWithBannedTags(t, "failed-refresh");
  const recheck = provider.filterRecommendations;
  provider.filterRecommendations = async () => {
    throw new Error("Hitomi is down");
  };
  await assert.rejects(
    recs.refreshRecommendations(),
    /couldn’t be checked against your banned tags/
  );
  assert.deepEqual((await recs.getRecommendations()).items, rolled.items);

  provider.filterRecommendations = recheck;
  const refreshed = await recs.refreshRecommendations();
  assert.equal(refreshed.items.length, 12);
  assert.notDeepEqual(refreshed.items, rolled.items);
});

test("the day's first set isn't saved while the banned-tag check fails", async (t) => {
  const { rolled, provider } = await rollWithBannedTags(t, "failed-first");
  getDb()
    .delete(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, `recommendations-v2:${rolled.date}`))
    .run();
  const recheck = provider.filterRecommendations;
  provider.filterRecommendations = async () => {
    throw new Error("Hitomi is down");
  };
  await assert.rejects(
    recs.getRecommendations(),
    /couldn’t be checked against your banned tags/
  );
  provider.filterRecommendations = recheck;
  assert.equal((await recs.getRecommendations()).items.length, 12);
});

const settle = async () => {
  for (let i = 0; i < 5; i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

test("idle preloading skips SQLite and disk checks until a new roll needs warming", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setInterval"],
    now: new Date(2030, 1, 2, 9),
  });
  const { provider, checked } = await rollWithBannedTags(t, "idle");
  doujinProviders.hitomi = { ...provider };
  let warms = 0;
  t.after(
    recs.startRecommendationPreloading(async () => {
      warms++;
      return { loaded: 0, failed: 0 };
    })
  );
  await settle();
  assert.equal(warms, 1);
  checked.length = 0;
  const sql = t.mock.method(Database.prototype, "prepare");
  const access = t.mock.method(fs.promises, "access");
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(60_000);
    await settle();
  }
  assert.equal(sql.mock.callCount(), 0);
  assert.equal(access.mock.callCount(), 0);
  assert.deepEqual(checked, []);
  assert.equal(warms, 1);
  await recs.refreshRecommendations();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(warms, 2);
});

test("background preloading warms every daily cover once and retries only failed sets", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setInterval"],
    now: new Date(2030, 1, 3, 9),
  });
  t.mock.method(console, "warn", () => {});
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async search(query, limit = 30) {
      return Array.from({ length: limit }, (_, index) => ({
        source: "hitomi" as const,
        galleryId: `cover-${localDate(new Date())}-${slug(query)}-${index}`,
        title: `Cover ${index}`,
        artists: [],
        tags: [],
        coverUrl: `https://a2.gold-usergeneratedcontent.net/${localDate(new Date())}-${slug(query)}-${index}.avif`,
      }));
    },
  };
  const batches: string[][] = [];
  let failNext = true;
  const stop = recs.startRecommendationPreloading(async (urls) => {
    batches.push(urls);
    const failed = failNext ? 1 : 0;
    failNext = false;
    return { loaded: urls.length - failed, failed };
  });
  t.after(stop);
  await settle();
  const today = await recs.getRecommendations();
  assert.equal(
    batches.length,
    1,
    "startup must warm covers right after the daily set is ready"
  );
  for (const item of today.items)
    assert.ok(
      batches[0].includes(item.coverUrl!),
      `cover for ${item.galleryId} was not warmed`
    );

  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(
    batches.length,
    2,
    "a partially failed warm must retry on the next tick"
  );
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(
    batches.length,
    2,
    "a fully warmed set must not be fetched again"
  );

  t.mock.timers.tick(86_400_000);
  await settle();
  assert.equal(batches.length, 3, "the next day must warm its own covers");
  assert.equal(overlap(new Set(batches[2]), new Set(batches[0])), 0);
});

test("parodies, co-occurring tag pairs, watched searches, Kavita engagement, and namespace resolution shape queries", async () => {
  const db = getDb();
  db.delete(schema.recommendationHistory).run();
  db.delete(schema.galleryTags).run();
  db.delete(schema.watchedSearches).run();
  db.delete(schema.dismissedGalleries).run();

  for (let i = 0; i < 4; i++) {
    recs.recordGalleryTags("hitomi", {
      source: "hitomi",
      galleryId: `parody-dl-${i}`,
      title: `[Circle] Original Work ${i}`,
      pages: [],
      artists: ["fav artist"],
      tags: ["sole female", "mosaic censorship", "elf", "stockings"],
      tagNamespaces: ["female", undefined, "female", "female"],
      parodies: ["blue archive"],
      language: "japanese",
    });
  }
  // Active watched search adds taste signal.
  db.insert(schema.watchedSearches)
    .values({ source: "hitomi", query: "artist:watched_author female:glasses" })
    .run();

  const kavitaProfile = buildProfile([
    {
      name: "[Artist] Single Title",
      tags: ["Action", "glasses"],
      genres: ["Action"],
      artists: ["Penciller A"],
      hasUserRated: true,
      userRating: 5,
      pages: 30,
      pagesRead: 30,
    },
    {
      name: "Clean Franchise",
      tags: ["low rated tag"],
      genres: [],
      artists: ["Low Artist"],
      hasUserRated: true,
      userRating: 1,
      pages: 30,
      pagesRead: 5,
    },
    // Linked to already-counted download — should not double-count base weight.
    {
      name: "Linked Copy",
      tags: ["elf"],
      genres: [],
      artists: ["fav artist"],
      webLinks: "https://hitomi.la/galleries/parody-dl-0.html",
      pages: 30,
      pagesRead: 30,
    },
  ]);
  assert.ok(
    !kavitaProfile.terms.some(
      (t) => t.kind === "tag" && t.name.toLowerCase() === "action"
    ),
    "generic Kavita genre should be filtered"
  );
  assert.ok(
    !kavitaProfile.terms.some(
      (t) => t.kind === "series" && t.name === "[Artist] Single Title"
    ),
    "bracketed doujin title must not become a series query"
  );
  assert.ok(
    kavitaProfile.terms.some(
      (t) =>
        t.kind === "series" &&
        t.name === "blue archive" &&
        t.nsBySource.hitomi === "series"
    )
  );
  assert.ok(
    kavitaProfile.terms.some(
      (t) => t.kind === "artist" && t.name === "watched author"
    )
  );
  assert.ok(
    kavitaProfile.terms.some(
      (t) => t.kind === "artist" && t.name === "Penciller A"
    )
  );
  assert.ok(
    !kavitaProfile.terms.some((t) =>
      ["Low Artist", "low rated tag", "Clean Franchise"].includes(t.name)
    ),
    "a 1-star series is no sign of taste"
  );
  assert.ok(kavitaProfile.dislikedTerms["artist:low artist"] > 0);
  assert.ok(
    kavitaProfile.tagPairs.some(
      (p) => [p.a.name, p.b.name].toSorted().join("+") === "elf+stockings"
    ),
    "distinctive co-occurring pair should be extracted"
  );

  const queries: { query: string; opts?: DoujinSearchOptions }[] = [];
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", () => []),
    async resolveTagInfo(name: string) {
      if (name.toLowerCase() === "glasses")
        return { name: "glasses", ns: "female", count: 15000 };
      return null;
    },
    async search(query, limit = 12, _sort, opts) {
      queries.push({ query, opts });
      return Array.from({ length: limit }, (_, i) => ({
        source: "hitomi" as const,
        galleryId: `smart-${slug(query)}-${i}`,
        title: `Smart ${i}`,
        tags: ["elf"],
        artists: [`Artist ${slug(query)} ${i}`],
        parodies: ["blue archive"],
        language: "japanese",
      }));
    },
  };

  const set = await recs.refreshRecommendations();
  assert.equal(set.items.length, 12);
  assert.ok(
    !queries.some(
      (q) =>
        q.query.includes("sole_female") || q.query.includes("mosaic_censorship")
    ),
    "boilerplate tags must not be queried"
  );
  assert.ok(
    queries.some((q) => q.query.includes("series:blue_archive")),
    "persisted parody should drive series query"
  );
  assert.ok(
    queries.some(
      (q) =>
        q.query.includes("female:elf") && q.query.includes("female:stockings")
    ),
    "co-occurring tag pair should be queried"
  );
  assert.ok(
    queries.every((q) => q.opts?.wrapSkip === true),
    "wrapSkip must be passed to Hitomi search"
  );
  assert.ok(
    queries.every((q) => !q.query.includes("language:")),
    "the language is a preference, not a term that filters"
  );
  assert.ok(
    queries.every(
      (q) => q.opts?.language === undefined || q.opts.language === "japanese"
    ),
    "dominant language should be forwarded via opts.language"
  );
  assert.ok(
    set.items.some((item) => item.reasons.includes("series blue archive")),
    "hydrated parodies should be credited in reasons"
  );
});

const artistWeight = (signals: Parameters<typeof buildProfile>[0]) =>
  buildProfile(signals).terms.find(
    (t) => t.kind === "artist" && t.name === "eh linked artist"
  )?.weight;

test("an E-Hentai gallery downloaded and linked from a Kavita series counts once toward taste", () => {
  const db = getDb();
  db.delete(schema.galleryTags).run();
  recs.recordGalleryTags("ehentai", {
    source: "ehentai",
    galleryId: "1234567-0123456789",
    title: "[Circle] Linked Work",
    pages: [],
    artists: ["eh linked artist"],
    tags: ["elf"],
    language: "japanese",
  });
  const series = {
    name: "Linked Work",
    tags: [],
    genres: [],
    artists: ["eh linked artist"],
  };
  const downloadOnly = artistWeight([]);
  assert.ok(downloadOnly);
  assert.equal(
    artistWeight([
      { ...series, webLinks: "https://e-hentai.org/g/1234567/0123456789/" },
    ]),
    downloadOnly,
    "the Kavita copy of a downloaded gallery must not count again"
  );
  assert.ok(
    artistWeight([series])! > downloadOnly,
    "an unlinked Kavita series still counts on its own"
  );
  db.delete(schema.galleryTags).run();
});

test("active downloads, unreviewed Following finds, and known library duplicates are excluded from recommendations", async () => {
  const db = getDb();
  db.delete(schema.recommendationHistory).run();
  db.delete(schema.downloadQueue).run();
  db.delete(schema.watchedSearchNew).run();
  db.insert(schema.downloadQueue)
    .values({
      source: "hitomi",
      galleryId: "in-flight-1",
      title: "Queued",
      status: "queued",
    })
    .run();
  db.insert(schema.watchedSearchNew)
    .values({
      searchId: 1,
      source: "hitomi",
      query: "artist:x",
      watchLabel: "x",
      galleryId: "inbox-1",
      title: "In Inbox",
      foundAt: new Date().toISOString(),
    })
    .run();
  // Cross-source nHentai download already owned with same title + artist + page count.
  db.insert(schema.ownedGalleries)
    .values({ source: "nhentai", galleryId: "nh-owned-1" })
    .onConflictDoNothing()
    .run();
  // Ownership writers keep the held owned keys current, as downloads do.
  const { noteGalleryTagsRecorded } =
    await import("../src/services/galleryDuplicates.js");
  noteGalleryTagsRecorded("nhentai", "nh-owned-1", { owned: true });
  db.insert(schema.keyValueStore)
    .values({
      key: "duplicate-gallery:nhentai:nh-owned-1",
      valueJson: JSON.stringify({
        source: "nhentai",
        galleryId: "nh-owned-1",
        title: "Duplicate Work Title",
        artists: ["Dup Artist"],
        language: "english",
        pageCount: 28,
      }),
    })
    .run();

  const filtered = await eligibleRecommendations([
    {
      source: "hitomi",
      galleryId: "in-flight-1",
      title: "Queued",
      artists: ["A"],
      tags: [],
    },
    {
      source: "hitomi",
      galleryId: "inbox-1",
      title: "In Inbox",
      artists: ["B"],
      tags: [],
    },
    {
      source: "hitomi",
      galleryId: "dup-hitomi-1",
      title: "Duplicate Work Title",
      artists: ["Dup Artist"],
      tags: [],
      language: "english",
      pageCount: 28,
    },
    {
      source: "hitomi",
      galleryId: "clean-1",
      title: "Brand New Work",
      artists: ["Fresh Artist"],
      tags: [],
      language: "english",
      pageCount: 24,
    },
  ]);
  assert.deepEqual(
    filtered.map((i) => i.galleryId),
    ["clean-1"]
  );
});

/** Reset to a small download-only taste profile (no legacy downloads, no history). */
function resetColdProfile(): void {
  const db = getDb();
  db.delete(schema.recommendationHistory).run();
  db.delete(schema.downloadQueue).run();
  db.delete(schema.galleryTags).run();
  db.delete(schema.watchedSearches).run();
  for (let i = 0; i < 3; i++) {
    recs.recordGalleryTags("hitomi", {
      source: "hitomi",
      galleryId: `cold-dl${i}`,
      title: `Cold DL ${i}`,
      pages: [],
      artists: ["alpha", "beta"],
      tags: ["vanilla", "romance"],
    });
  }
}

test("stopping preloading during tag lookups starts no further provider requests", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2031, 0, 1) });
  resetColdProfile();
  recs.recordGalleryTags("hitomi", {
    source: "hitomi",
    galleryId: "many-tags",
    title: "Many tags",
    artists: [],
    pages: [],
    tags: Array.from({ length: 24 }, (_, i) => `topic ${i}`),
  });
  const pending = Promise.withResolvers<void>();
  const requests: string[] = [];
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", (query) => {
      requests.push(query);
      return [];
    }),
    async resolveTagInfo(name) {
      requests.push(name);
      await pending.promise;
      return { name, ns: "tag", count: 100 };
    },
  };
  const stop = recs.startRecommendationPreloading();
  await tick();
  stop();
  const before = [...requests];
  pending.resolve();
  await settle();
  assert.ok(before.length > 0);
  assert.deepEqual(requests, before);
});

test("Kavita retains term order and spelling when watched terms tie or overlap", () => {
  resetColdProfile();
  getDb()
    .insert(schema.watchedSearches)
    .values({ source: "hitomi", query: "artist:watched_author female:glasses" })
    .run();
  const profile = buildProfile(
    [1, 2].map((id) => ({
      name: `Series ${id}`,
      tags: ["Glasses"],
      artists: ["Kavita Artist"],
    }))
  );
  assert.deepEqual(
    profile.terms
      .filter((term) => term.kind === "artist" && term.weight === 2)
      .map((term) => term.name),
    ["Kavita Artist", "watched author"]
  );
  const glasses = profile.terms.find((term) => term.name === "Glasses");
  assert.equal(glasses?.nsBySource.hitomi, "female");
  assert.equal(glasses?.weight, 3.5);
});

test("watched terms with quoted values count under their whole name", () => {
  resetColdProfile();
  getDb()
    .insert(schema.watchedSearches)
    .values([
      { source: "nhentai", query: 'artist:"quoted author" -tag:"not this"' },
      { source: "ehentai", query: 'artist:"exact author$" language:english' },
    ])
    .run();
  assert.deepEqual(
    buildProfile([])
      .terms.filter((term) => term.kind === "artist")
      .map((term) => term.name)
      .filter((name) => name.includes("author"))
      .toSorted(),
    ["exact author", "quoted author"]
  );
});

test("a cold refresh reads the local taste profile once", async (t) => {
  resetColdProfile();
  doujinProviders.hitomi = stubProvider("hitomi", uniquePerQuery);
  const prepare = t.mock.method(Database.prototype, "prepare");
  await recs.refreshRecommendations();
  const reads = prepare.mock.calls.map(({ arguments: [sql] }) => sql);
  const galleries = reads.filter((sql) =>
    /^select\b.*\bparodies_json\b.*\bfrom\s+["`]?gallery_tags\b/i.test(sql)
  );
  assert.equal(galleries.length, 1);
  assert.equal(
    reads.filter((sql) =>
      /^select\b.*\bfrom\s+["`]?watched_searches\b/i.test(sql)
    ).length,
    1
  );
});

test("a cold refresh skips the popular fallback when library candidates fill every pick and reserve", async () => {
  resetColdProfile();
  const popularQueries: string[] = [];
  const library = stubProvider("hitomi", uniquePerQuery);
  doujinProviders.hitomi = {
    ...library,
    async search(query, limit, sort, opts) {
      if (query === "doujinshi") popularQueries.push(query);
      return library.search(query, limit, sort, opts);
    },
  };

  const set = await recs.refreshRecommendations();

  assert.equal(set.items.length, 12);
  assert.equal(set.mode, "library");
  assert.deepEqual(popularQueries, [], "popular fallback ran anyway");
});

test("a cold refresh checks each new batch once when topping up from popular results", async (t) => {
  resetColdProfile();
  const { getDownloaderSettings } = await import("../src/services/settings.js");
  const previous = getDownloaderSettings();
  setDownloaderSettings({ ...previous, hitomiBannedTags: ["blocked"] });
  t.after(() => setDownloaderSettings(previous));
  const checks: string[][] = [];
  let popularQueries = 0;
  doujinProviders.hitomi = {
    ...stubProvider("hitomi", (query) => {
      if (query !== "doujinshi") return ["personal", "excluded"];
      popularQueries++;
      return [
        "personal",
        ...Array.from({ length: 20 }, (_, i) => `popular-${i}`),
      ];
    }),
    async filterRecommendations(items) {
      checks.push(items.map((item) => item.galleryId));
      return items.filter((item) => item.galleryId !== "excluded");
    },
  };
  const set = await recs.refreshRecommendations();
  assert.equal(set.items.length, 12);
  assert.equal(set.mode, "mixed");
  assert.equal(popularQueries, 1);
  assert.equal(set.items[0].galleryId, "personal");
  assert.ok(!set.items.some((item) => item.galleryId === "excluded"));
  assert.deepEqual(
    checks.map((batch) => batch.length),
    [2, 20]
  );
  assert.equal(new Set(checks.flat()).size, 22);
});

/** A short network-like delay. */
const later = () => new Promise((resolve) => setTimeout(resolve, 30));

test("a cold refresh resolves profile tags eight at a time while Kavita taste signals are still loading", async () => {
  resetColdProfile();
  recs.recordGalleryTags("hitomi", {
    source: "hitomi",
    galleryId: "cold-many-tags",
    title: "Many tags",
    pages: [],
    artists: ["gamma"],
    tags: Array.from({ length: 12 }, (_, i) => `taste tag ${i}`),
  });
  const { getKavitaConnection, setKavitaConnection } =
    await import("../src/services/settings.js");
  const previousConnection = getKavitaConnection();
  setKavitaConnection({ baseUrl: "https://kavita.cold", apiKey: "secret" });
  const originalFetch = globalThis.fetch;
  const events: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    await later();
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([{ id: 1, name: "Library" }]);
    if (url.includes("/api/Series/all-v2?"))
      return Response.json([{ id: 7, name: "Kavita Series", libraryId: 1 }]);
    if (url.includes("/api/Series/metadata?seriesId=7")) {
      events.push("kavita-signals-built");
      return Response.json({
        tags: [{ id: 1, title: "kavita tag" }],
        pencillers: [{ id: 2, name: "Kavita Artist" }],
      });
    }
    throw new Error(`Unexpected request ${url}`);
  };
  let inFlight = 0;
  let maxInFlight = 0;
  const library = stubProvider("hitomi", uniquePerQuery);
  doujinProviders.hitomi = {
    ...library,
    async resolveTagInfo(name: string) {
      events.push("tag-resolution");
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await later();
      inFlight -= 1;
      return { name, ns: "tag", count: 100 };
    },
  };
  try {
    const set = await recs.refreshRecommendations();
    assert.equal(set.items.length, 12);
  } finally {
    globalThis.fetch = originalFetch;
    setKavitaConnection(previousConnection);
  }

  assert.equal(maxInFlight, 8);
  assert.ok(
    events.indexOf("tag-resolution") < events.indexOf("kavita-signals-built"),
    `tag resolution waited for Kavita: ${events.join(", ")}`
  );
});

const sampleItem = (id = "123"): DoujinSearchResult => ({
  source: "hitomi",
  galleryId: id,
  title: "A precise title",
  artists: ["Sample Artist"],
  tags: ["adventure"],
  language: "English",
  pageCount: 20,
});

function resetFeedback() {
  getDb()
    .delete(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, "recommendation-feedback-v1"))
    .run();
  getDb().delete(schema.ownedGalleries).run();
  getDb().delete(schema.galleryTags).run();
  getDb().delete(schema.watchedSearches).run();
  getDb().delete(schema.dismissedGalleries).run();
  getDb().delete(schema.downloadQueue).run();
  getDb().delete(schema.recommendationHistory).run();
}

describe("recommendation feedback and Kavita ownership boundary", () => {
  const originalKavitaMethods = {
    getLibraries: KavitaClient.prototype.getLibraries,
    getSeries: KavitaClient.prototype.getSeries,
    getSeriesMetadata: KavitaClient.prototype.getSeriesMetadata,
  };

  afterEach(() => {
    for (const [id, provider] of Object.entries(originals)) {
      doujinProviders[id as DoujinSource] = provider;
    }
    Object.assign(KavitaClient.prototype, originalKavitaMethods);
    settings.setKavitaConnection({ baseUrl: "", apiKey: "" });
  });

  function mockLibraries() {
    let calls = 0;
    KavitaClient.prototype.getLibraries = async () => {
      calls++;
      return [
        {
          id: 7,
          name: "External downloads",
          paths: [],
          mediaFormat: "manga",
        },
      ];
    };
    KavitaClient.prototype.getSeries = async () => {
      calls++;
      return [{ id: 1, libraryId: 7, name: "A precise title", pages: 20 }];
    };
    KavitaClient.prototype.getSeriesMetadata = async () => {
      calls++;
      return {
        writers: [{ id: 1, name: "Sample Artist" }],
        pencillers: [],
        inkers: [],
        tags: [],
        genres: [],
        webLinks: "https://hitomi.la/galleries/123.html",
        language: "English",
      } as KavitaSeriesMetadataDto;
    };
    settings.setKavitaConnection({
      baseUrl: "http://kavita.test",
      apiKey: "test-key",
    });
    return () => calls;
  }

  test("search, gallery details, and recommendation eligibility do not scan Kavita ownership", async () => {
    resetFeedback();
    const count = mockLibraries();
    doujinProviders.hitomi = {
      id: "hitomi",
      name: "Hitomi",
      search: async () => [],
      async searchPage() {
        return { items: [sampleItem()], total: 1 };
      },
      async getGallery() {
        return {
          ...sampleItem(),
          pages: Array.from({ length: 20 }, (_, i) => `page-${i}`),
        };
      },
    };
    const response = await sendJson(api, "POST", "/doujin/search", {
      source: "hitomi",
      query: "sample",
    });
    assert.equal(response.status, 200);
    const gallery = await sendJson(api, "POST", "/doujin/gallery", {
      source: "hitomi",
      idOrUrl: "123",
    });
    assert.equal(gallery.status, 200);
    const body = await readJson(gallery);
    assert.equal(body.pageCount, 20);
    assert.deepEqual(await eligibleRecommendations([sampleItem()]), [
      sampleItem(),
    ]);
    assert.equal(count(), 0);
  });

  test("feedback is persistent, idempotent, reversible, and separate from ownership", () => {
    resetFeedback();
    const before = getDb().select().from(schema.ownedGalleries).all();
    const target = { source: "hitomi" as const, galleryId: "123" };
    feedback.saveRecommendationFeedback("like", target, sampleItem());
    feedback.saveRecommendationFeedback("like", target, sampleItem());
    assert.equal(feedback.getRecommendationFeedback().liked.length, 1);
    assert.deepEqual(
      getDb().select().from(schema.ownedGalleries).all(),
      before
    );
    feedback.saveRecommendationFeedback(
      "mute-artist",
      { ...target, artist: "SAMPLE_ARTIST" },
      sampleItem()
    );
    assert.deepEqual(feedback.getRecommendationFeedback().mutedArtists, [
      "sample artist",
    ]);
    assert.throws(() =>
      feedback.saveRecommendationFeedback(
        "mute-artist",
        { ...target, artist: "Not an artist" },
        sampleItem()
      )
    );
    feedback.saveRecommendationFeedback("unmute-artist", {
      ...target,
      artist: "Sample Artist",
    });
    feedback.saveRecommendationFeedback(
      "mute-tag",
      { ...target, tag: "ADVENTURE" },
      sampleItem()
    );
    assert.deepEqual(feedback.getRecommendationFeedback().mutedTags, [
      "adventure",
    ]);
    assert.throws(() =>
      feedback.saveRecommendationFeedback(
        "mute-tag",
        { ...target, tag: "Not a tag" },
        sampleItem()
      )
    );
    feedback.saveRecommendationFeedback("unmute-tag", {
      ...target,
      tag: "adventure",
    });
    feedback.saveRecommendationFeedback("unlike", target);
    assert.deepEqual(feedback.getRecommendationFeedback(), {
      liked: [],
      mutedArtists: [],
      mutedTags: [],
    });
  });

  for (const { kind, field, value, muted, others } of [
    {
      kind: "tag",
      field: "tags",
      value: "adventure",
      muted: ["Adventure", "romance"],
      others: ["romance"],
    },
    {
      kind: "artist",
      field: "artists",
      value: "Sample Artist",
      muted: ["Coartist", "SAMPLE_ARTIST"],
      others: ["Coartist"],
    },
  ] as const)
    test(`${kind} muting excludes matching galleries, collaborations included, until it is unmuted`, async () => {
      resetFeedback();
      const target = {
        source: "hitomi" as const,
        galleryId: "123",
        [kind]: value,
      };
      feedback.saveRecommendationFeedback(`mute-${kind}`, target, sampleItem());
      const other = { ...sampleItem("888"), [field]: [...others] };
      assert.deepEqual(
        await eligibleRecommendations([
          sampleItem(),
          { ...sampleItem("999"), [field]: [...muted] },
          other,
        ]),
        [other]
      );
      feedback.saveRecommendationFeedback(`unmute-${kind}`, target);
      assert.equal((await eligibleRecommendations([sampleItem()])).length, 1);
    });

  test("more-like-this adds query signals even for a cold-start profile without recording ownership", async () => {
    resetFeedback();
    settings.setRecommendationSettings({ excludedLibraryIds: [] });
    const queries: string[] = [];
    doujinProviders.hitomi = {
      id: "hitomi",
      name: "Hitomi",
      searchPage: async () => ({ items: [], total: 0 }),
      async search(query) {
        queries.push(query);
        return Array.from({ length: 40 }, (_, i) => ({
          ...sampleItem(String(1000 + i)),
          title: `Candidate ${i}`,
          artists: [`Artist ${i}`],
        }));
      },
      async getGallery(id) {
        return { ...sampleItem(id), tags: [], pages: [] };
      },
    };
    // Feedback needs a served gallery: hitomi:123 was shown in an earlier set.
    const served = new Date(Date.now() - 2 * 86_400_000);
    const servedDate = localDate(served);
    getDb()
      .insert(schema.recommendationHistory)
      .values({
        source: "hitomi",
        galleryId: "123",
        servedDate,
        servedAt: served.toISOString(),
        itemJson: JSON.stringify({ ...sampleItem(), reasons: [] }),
      })
      .run();
    await recs.applyRecommendationFeedback("like", {
      source: "hitomi",
      galleryId: "123",
    });
    await recs.refreshRecommendations();
    assert.ok(
      queries.some((q) => q.toLowerCase().includes("artist:sample_artist")),
      "liked artist informs discovery even with just one profile term"
    );
    assert.equal(getDb().select().from(schema.ownedGalleries).all().length, 0);
  });
});
