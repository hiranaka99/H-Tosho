/**
 * E-Hentai watches need a saved E-Hentai account, observed through the
 * watched-searches module with a stand-in E-Hentai provider (no network).
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-eh-watch-")
);

// Dynamic imports: the DB module snapshots HTOSHO_DATA_DIR at module load.
const {
  addWatchedSearch,
  checkWatchedSearches,
  getWatchedSearch,
  listWatchedSearches,
  listNewGalleries,
  dueWatchedSearchIds,
  nextWatchedSearchDueAt,
  onWatchedScheduleChange,
  FollowingError,
} = await import("../src/services/watchedSearches.js");
const { followSuggestedArtist } =
  await import("../src/services/suggestedFollows.js");
const { doujinProviderDescriptors } =
  await import("../src/contracts/doujinProviders/index.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { getDb, schema } = await import("../src/db/index.js");
const { setWatchedSearchIntervalMinutes } =
  await import("../src/services/settings.js");
const { saveEhentaiAccount, removeEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
import type { DoujinProviderCapabilities } from "../src/contracts/doujinProviders/index.js";
import type { DoujinSearchResult } from "../src/downloader/types.js";

// E-Hentai's `watch` capability is still off in production; these tests turn
// it on for themselves so the account rule can be observed on its own.
const ehentaiDescriptor = doujinProviderDescriptors.ehentai as {
  capabilities: DoujinProviderCapabilities;
};
const originalCapabilities = ehentaiDescriptor.capabilities;
ehentaiDescriptor.capabilities = { ...originalCapabilities, watch: true };
const originalProviders = { ...doujinProviders };
after(() => {
  ehentaiDescriptor.capabilities = originalCapabilities;
  Object.assign(doujinProviders, originalProviders);
});

function saveAccount(): void {
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
}

function removeAccount(): void {
  removeEhentaiAccount(getAccountRevision());
}

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
let now = NOW;
let searches: string[] = [];
let results: DoujinSearchResult[] = [];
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

function sweep(command: Parameters<typeof checkWatchedSearches>[3]) {
  return checkWatchedSearches(log, undefined, undefined, command);
}

beforeEach((t) => {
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

test("adding an E-Hentai watch without a saved account is refused with the reason", () => {
  assert.throws(
    () => addWatchedSearch("ehentai", 'artist:"kirin kakeru$"'),
    (error: unknown) =>
      error instanceof FollowingError &&
      error.status === 400 &&
      /E-Hentai account/.test(error.message)
  );
  saveAccount();
  const watch = addWatchedSearch("ehentai", 'artist:"kirin kakeru$"');
  assert.equal(watch.source, "ehentai");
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
  assert.equal(skipped.lastAttemptedAt, null);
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
  assert.equal(checked.seenCount, 2);
  assert.deepEqual(listNewGalleries(), []);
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
  const result = await sweep({ watchIds: [ehentai.id, hitomi.id, nhentai.id] });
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
