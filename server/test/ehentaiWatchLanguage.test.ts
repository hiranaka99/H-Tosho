/**
 * A saved E-Hentai watch always carries its search language explicitly, so a
 * check searches the language the watch was made in.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { DoujinProvider } from "../src/downloader/types.js";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-eh-language-")
);
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { addWatchedSearch, checkWatchedSearches } =
  await import("../src/services/watchedSearches.js");
const { runUnifiedSearch } = await import("../src/services/unifiedSearch.js");
const { followSuggestedArtist } =
  await import("../src/services/suggestedFollows.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { saveEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
initDb();

// E-Hentai watches need a saved account; the stand-in provider never uses it.
saveEhentaiAccount({
  session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
  expectedRevision: getAccountRevision(),
});

const original = { ...doujinProviders };
/** Queries each stand-in provider was asked to search, in order. */
const searched: Record<string, string[]> = {};
for (const source of ["hitomi", "nhentai", "ehentai"] as const) {
  doujinProviders[source] = {
    ...original[source],
    async search(query: string) {
      (searched[source] ??= []).push(query);
      return [];
    },
  } satisfies DoujinProvider;
}
after(() => Object.assign(doujinProviders, original));

beforeEach(() => {
  getDb().delete(schema.watchedSearchSeen).run();
  getDb().delete(schema.watchedSearches).run();
  for (const key of Object.keys(searched)) delete searched[key];
});

test("a hand-added E-Hentai watch without a language is saved as English", () => {
  const watch = addWatchedSearch("ehentai", 'artist:"mana$"');
  assert.equal(watch.query, 'artist:"mana$" language:"english$"');
});

test("an E-Hentai watch from a search that names its language keeps that term", () => {
  for (const query of [
    'artist:"mana$" language:"japanese$"',
    "artist:mana l:chinese",
    'female:"glasses$" ~language:korean ~language:thai',
  ])
    assert.equal(addWatchedSearch("ehentai", query).query, query);
});

test("a check sends the saved language term to E-Hentai", async () => {
  addWatchedSearch("ehentai", 'artist:"mana$" language:"japanese$"');
  addWatchedSearch("ehentai", "artist:kirin");
  await checkWatchedSearches(() => {});
  assert.deepEqual(searched.ehentai?.toSorted(), [
    'artist:"mana$" language:"japanese$"',
    'artist:kirin language:"english$"',
  ]);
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
    searchChunk: async () => ({ items: [], nextCursor: null, exhausted: true }),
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

/** A watch saved before E-Hentai queries named their language. */
function legacyEhentaiWatch(query: string): number {
  return getDb()
    .insert(schema.watchedSearches)
    .values({ source: "ehentai", query })
    .returning({ id: schema.watchedSearches.id })
    .get().id;
}

test("watching a search that an older E-Hentai watch without a language already covers returns that watch", () => {
  const id = legacyEhentaiWatch('artist:"mana$"');
  for (const query of ['artist:"mana$"', 'artist:"mana$" language:"english$"'])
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
