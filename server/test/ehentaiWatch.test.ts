import "./helpers/dataDir.js";
/**
 * E-Hentai watches: account requirements and explicit search language behavior,
 * observed through the watched-searches module with stand-in providers (no network).
 */
import assert from "node:assert/strict";
import {
  afterEach,
  beforeEach,
  describe,
  test,
  type TestContext,
} from "node:test";
import type {
  DoujinProvider,
  DoujinSearchResult,
} from "../src/downloader/types.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const {
  addWatchedSearch,
  checkWatchedSearches,
  getWatchedSearch,
  listWatchedSearches,
  listGalleryPage,
  dueWatchedSearchIds,
  nextWatchedSearchDueAt,
  onWatchedScheduleChange,
  FollowingError,
} = await import("../src/services/watchedSearches.js");
const { runUnifiedSearch } = await import("../src/services/unifiedSearch.js");
const { followSuggestedArtist } =
  await import("../src/services/suggestedFollows.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { setWatchedSearchIntervalMinutes } =
  await import("../src/services/settings.js");
const { saveEhentaiAccount, removeEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
initDb();

const originalProviders = { ...doujinProviders };

function saveAccount(): void {
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
}

function removeAccount(): void {
  removeEhentaiAccount(getAccountRevision());
}

const log = () => {};

function gallery(galleryId: string): DoujinSearchResult {
  return {
    source: "ehentai",
    galleryId,
    title: `Gallery ${galleryId}`,
    language: "english",
    tags: [],
    artists: ["kirin kakeru"],
    url: `https://e-hentai.org/g/${galleryId.replace("-", "/")}/`,
  };
}

/** Save an account just long enough to create the watch, then remove it. */
function watchWithoutAccount(query: string) {
  saveAccount();
  const watch = addWatchedSearch("ehentai", query);
  removeAccount();
  return watch;
}

/** A watch saved before E-Hentai queries named their language. */
function legacyEhentaiWatch(query: string): number {
  return getDb()
    .insert(schema.watchedSearches)
    .values({ source: "ehentai", query })
    .returning({ id: schema.watchedSearches.id })
    .get().id;
}

function sweep(command: Parameters<typeof checkWatchedSearches>[3]) {
  return checkWatchedSearches(log, undefined, undefined, command);
}

describe("E-Hentai watch account requirements", () => {
  const NOW = Date.parse("2026-11-28T12:00:00.000Z");
  let now = NOW;
  let searches: string[] = [];
  let results: DoujinSearchResult[] = [];

  beforeEach((context) => {
    const t = context as TestContext;
    now = NOW;
    t.mock.method(Date, "now", () => now);
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("Unexpected network request");
    });
    searches = [];
    results = [];
    doujinProviders.ehentai = {
      ...originalProviders.ehentai,
      async getGallery() {
        throw new Error("Following must not hydrate galleries");
      },
      async search(query) {
        searches.push(query);
        return results;
      },
    };
    const db = getDb();
    for (const table of [
      schema.watchedSearchSeen,
      schema.watchedSearchNew,
      schema.watchedSearches,
    ])
      db.delete(table).run();
    setWatchedSearchIntervalMinutes(15);
    removeAccount();
  });

  afterEach(() => {
    Object.assign(doujinProviders, originalProviders);
  });

  test("following a suggested artist on E-Hentai needs a saved account too", () => {
    assert.throws(
      () => followSuggestedArtist("Kirin Kakeru", "ehentai"),
      (error: unknown) =>
        error instanceof FollowingError &&
        error.status === 400 &&
        /E-Hentai account/.test(error.message)
    );
    assert.deepEqual(listWatchedSearches(), []);
    saveAccount();
    assert.equal(
      followSuggestedArtist("Kirin Kakeru", "ehentai").displayName,
      "Kirin Kakeru"
    );
  });

  test("a check with no saved account skips E-Hentai watches without counting a failure", async () => {
    const watch = watchWithoutAccount('artist:"kirin kakeru$"');
    now = Date.parse(watch.nextCheckAt!) + 1;
    const result = await sweep({ watchIds: [watch.id] });
    assert.equal(searches.length, 0);
    assert.equal(result.checked, 0);
    assert.equal(result.failed, 0);
    const skipped = getWatchedSearch(watch.id)!;
    assert.equal(skipped.needsAccount, true);
    assert.equal(skipped.lastError, null);
    assert.equal(skipped.lastFailedAt, null);
    assert.equal(skipped.lastCheckedAt, null);
    assert.equal(skipped.nextCheckAt, watch.nextCheckAt);
    assert.equal(
      listWatchedSearches().find((w) => w.id === watch.id)?.needsAccount,
      true
    );
  });

  test("waiting E-Hentai watches stay due but don't hold up the sweep, and run once an account is saved", async () => {
    const waiting = Array.from({ length: 25 }, (_, i) =>
      watchWithoutAccount(`artist:"waiting ${i}$"`)
    );
    now += 60_000;
    const hitomi = addWatchedSearch("hitomi", "artist:unaffected");
    assert.equal(nextWatchedSearchDueAt(), Date.parse(hitomi.nextCheckAt!));
    now = Date.parse(hitomi.nextCheckAt!) + 1;
    assert.deepEqual(dueWatchedSearchIds(), [hitomi.id]);

    results = [gallery("100-0123456789"), gallery("101-abcdef0123")];
    saveAccount();
    const due = dueWatchedSearchIds(now, 100);
    for (const watch of waiting) assert.ok(due.includes(watch.id));
    const result = await sweep({ mode: "due", watchIds: [waiting[0].id] });
    assert.equal(result.checked, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.newGalleries, 0);
    assert.deepEqual(searches, ['artist:"waiting 0$" language:"english$"']);
    const checked = getWatchedSearch(waiting[0].id)!;
    assert.equal(checked.needsAccount, false);
    assert.equal(checked.lastNewCount, 0);
    assert.deepEqual(listGalleryPage().items, []);
  });

  test("Hitomi and nHentai watches are checked as usual while E-Hentai waits", async () => {
    const ehentai = watchWithoutAccount('artist:"kirin kakeru$"');
    const hitomi = addWatchedSearch("hitomi", "artist:as-usual");
    const nhentai = addWatchedSearch("nhentai", "artist:as-usual");
    const checkedSources: string[] = [];
    for (const source of ["hitomi", "nhentai"] as const)
      doujinProviders[source] = {
        ...originalProviders[source],
        async search() {
          checkedSources.push(source);
          return [];
        },
      };
    const result = await sweep({
      watchIds: [ehentai.id, hitomi.id, nhentai.id],
    });
    assert.equal(result.checked, 2);
    assert.equal(result.failed, 0);
    assert.deepEqual(checkedSources.toSorted(), ["hitomi", "nhentai"]);
    assert.equal(getWatchedSearch(hitomi.id)!.needsAccount, false);
    assert.equal(getWatchedSearch(nhentai.id)!.needsAccount, false);
    assert.ok(getWatchedSearch(hitomi.id)!.lastCheckedAt);
  });

  test("saving or removing the account wakes the watch schedule", () => {
    let wakes = 0;
    const unsubscribe = onWatchedScheduleChange(() => wakes++);
    try {
      saveAccount();
      assert.equal(wakes, 1);
      removeAccount();
      assert.equal(wakes, 2);
    } finally {
      unsubscribe();
    }
  });
});

describe("E-Hentai watch search language", () => {
  /** Queries each stand-in provider was asked to search, in order. */
  const searched: Record<string, string[]> = {};

  beforeEach(() => {
    saveAccount();
    for (const source of ["hitomi", "nhentai", "ehentai"] as const) {
      doujinProviders[source] = {
        ...originalProviders[source],
        async search(query: string) {
          (searched[source] ??= []).push(query);
          return [];
        },
      } satisfies DoujinProvider;
    }
    getDb().delete(schema.watchedSearchSeen).run();
    getDb().delete(schema.watchedSearches).run();
    for (const key of Object.keys(searched)) delete searched[key];
  });

  afterEach(() => {
    Object.assign(doujinProviders, originalProviders);
  });

  test("an E-Hentai watch from a search that names its language keeps that term", () => {
    for (const query of [
      'artist:"mana$" language:"japanese$"',
      "artist:mana l:chinese",
      'female:"glasses$" ~language:korean ~language:thai',
    ])
      assert.equal(addWatchedSearch("ehentai", query).query, query);
  });

  test("Hitomi and nHentai watch queries are saved as typed", async () => {
    assert.equal(
      addWatchedSearch("hitomi", "  artist:mana ").query,
      "artist:mana"
    );
    assert.equal(
      addWatchedSearch("nhentai", 'artist:"mana" language:japanese').query,
      'artist:"mana" language:japanese'
    );
    await checkWatchedSearches(() => {});
    assert.deepEqual(searched.hitomi, ["artist:mana"]);
    assert.deepEqual(searched.nhentai, ['artist:"mana" language:japanese']);
  });

  test("an All sources E-Hentai lane offers a watch in the lane's language, and its check searches that language", async () => {
    const lanes = { ...doujinProviders };
    doujinProviders.hitomi = {
      ...lanes.hitomi,
      searchPage: async () => ({ items: [], total: 0 }),
    };
    doujinProviders.nhentai = {
      ...lanes.nhentai,
      searchPage: async () => ({ items: [], total: 0 }),
    };
    doujinProviders.ehentai = {
      ...lanes.ehentai,
      searchChunk: async () => ({ items: [], next: null }),
    };
    try {
      const watchQuery = async (query: string) =>
        (
          await runUnifiedSearch(
            { query, principal: "tester" },
            new AbortController().signal
          )
        ).providers.find((p) => p.source === "ehentai")?.watchQuery;

      const japanese = await watchQuery('artist:"mana" language:japanese');
      assert.equal(japanese, 'artist:"mana$" language:"japanese$"');
      assert.equal(
        await watchQuery("artist:mana language:all"),
        'artist:"mana$" language:"english$"',
        "a lane searched in every language is saved with the provider default"
      );
      assert.equal(
        await watchQuery("artist:mana"),
        'artist:"mana$" language:"english$"'
      );

      const watch = addWatchedSearch("ehentai", japanese!);
      assert.equal(
        watch.query,
        japanese,
        "the lane's watch query is saved as is"
      );
      await checkWatchedSearches(() => {});
      assert.deepEqual(searched.ehentai, [japanese]);
    } finally {
      Object.assign(doujinProviders, lanes);
    }
  });

  test("watching a search that an older E-Hentai watch without a language already covers returns that watch", () => {
    const id = legacyEhentaiWatch('artist:"mana$"');
    for (const query of [
      'artist:"mana$"',
      'artist:"mana$" language:"english$"',
    ])
      assert.equal(addWatchedSearch("ehentai", query).id, id, query);
    assert.equal(
      getDb().select().from(schema.watchedSearches).all().length,
      1,
      "no duplicate watch is added"
    );
    assert.notEqual(
      addWatchedSearch("ehentai", 'artist:"mana$" language:"japanese$"').id,
      id,
      "a watch in another language is its own watch"
    );
  });

  test("following a suggested E-Hentai artist that an older watch already covers returns that watch, named", () => {
    const id = legacyEhentaiWatch('artist:"Kirin Kakeru$"');
    const watch = followSuggestedArtist("Kirin Kakeru", "ehentai");
    assert.equal(watch.id, id);
    assert.equal(watch.displayName, "Kirin Kakeru");
    assert.equal(getDb().select().from(schema.watchedSearches).all().length, 1);
  });
});
