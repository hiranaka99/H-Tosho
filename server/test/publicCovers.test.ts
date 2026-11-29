/**
 * Covers are made public at the HTTP exit: every route that returns galleries
 * sends declared cover hosts through the media proxy and leaves other covers
 * alone, while everything the server keeps (storage, caches) stays raw.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  DoujinSource,
  UnifiedSearchEntry,
  UnifiedSearchPage,
  UnifiedSearchStreamEvent,
} from "../src/contracts/doujin.js";
import type {
  DoujinProvider,
  DoujinSearchResult,
} from "../src/downloader/types.js";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-public-covers-")
);
const { initDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { runUnifiedSearch } = await import("../src/services/unifiedSearch.js");
const { saveEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
initDb();
// All sources only searches E-Hentai with an account saved.
saveEhentaiAccount({
  session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
  expectedRevision: getAccountRevision(),
});

const HITOMI_COVER =
  "https://a1.gold-usergeneratedcontent.net/webpbigtn/1/23/abc.webp";
const NHENTAI_COVER = "https://t3.nhentai.net/galleries/987654/cover.jpg";
const EHENTAI_COVER = "https://ehgt.org/w/01/234/56789-abcdef.webp";
const EHENTAI_OTHER_COVER = "https://example.com/x.jpg";

/** The public form of a proxied cover, written out independently. */
const proxied = (url: string) =>
  `/media?u=${Buffer.from(url, "utf8").toString("base64url")}`;

const originals = { ...doujinProviders };
after(() => Object.assign(doujinProviders, originals));

function gallery(
  source: DoujinSource,
  galleryId: string,
  coverUrl: string
): DoujinSearchResult {
  return {
    source,
    galleryId,
    title: `${source} ${galleryId}`,
    tags: [],
    artists: ["Cover Artist"],
    language: "english",
    pageCount: 12,
    coverUrl,
  };
}

const FIXTURE: Record<DoujinSource, DoujinSearchResult[]> = {
  hitomi: [gallery("hitomi", "101", HITOMI_COVER)],
  nhentai: [gallery("nhentai", "202", NHENTAI_COVER)],
  ehentai: [
    gallery("ehentai", "303-0123456789", EHENTAI_COVER),
    gallery("ehentai", "304-0123456789", EHENTAI_OTHER_COVER),
  ],
};

/** Public covers each fixture gallery must come back with. */
const PUBLIC: Record<string, string> = {
  "hitomi:101": proxied(HITOMI_COVER),
  "nhentai:202": NHENTAI_COVER,
  "ehentai:303-0123456789": proxied(EHENTAI_COVER),
  "ehentai:304-0123456789": EHENTAI_OTHER_COVER,
};

function standIn(source: DoujinSource): DoujinProvider {
  const items = FIXTURE[source];
  return {
    id: source,
    name: source,
    color: "#000",
    meta: { paging: source === "ehentai" ? "cursor" : "offset" },
    async search() {
      return structuredClone(items);
    },
    async searchPage(_query, offset, limit) {
      return {
        items: structuredClone(items.slice(offset, offset + limit)),
        total: items.length,
      };
    },
    async searchChunk() {
      return {
        items: structuredClone(items),
        nextCursor: null,
        exhausted: true,
      };
    },
    async getGallery() {
      return { ...structuredClone(items[0]), pages: [] };
    },
  };
}
for (const source of Object.keys(FIXTURE) as DoujinSource[])
  doujinProviders[source] = standIn(source);

const post = (url: string, body: unknown) =>
  api.request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const covers = (
  items: { source: string; galleryId: string; coverUrl?: string | null }[]
) =>
  Object.fromEntries(
    items.map((r) => [`${r.source}:${r.galleryId}`, r.coverUrl])
  );

test("search returns proxied covers for declared hosts and leaves others untouched", async () => {
  for (const source of Object.keys(FIXTURE) as DoujinSource[]) {
    const response = await post("/doujin/search", { source, query: "x" });
    assert.equal(response.status, 200);
    const expected = covers(
      FIXTURE[source].map((g) => ({
        ...g,
        coverUrl: PUBLIC[`${g.source}:${g.galleryId}`],
      }))
    );
    assert.deepEqual(covers(await readJson(response)), expected);
    const paged = await post("/doujin/search", {
      source,
      query: "x",
      offset: 0,
      limit: 10,
    });
    assert.deepEqual(covers((await readJson(paged)).items), expected);
  }
});

/** Covers of every card and variant, keyed by gallery. */
function entryCovers(entries: UnifiedSearchEntry[]) {
  return covers(entries.flatMap((entry) => [entry.primary, ...entry.variants]));
}

test("All sources returns proxied covers on cards and variants, while the search itself keeps raw covers", async () => {
  const response = await post("/doujin/search/unified", { query: "cover" });
  assert.equal(response.status, 200);
  const page = (await readJson(response)) as UnifiedSearchPage;
  assert.deepEqual(entryCovers(page.items), PUBLIC);

  // Inside the server (and its page cache) covers stay raw.
  const raw = await runUnifiedSearch(
    { query: "cover", principal: "local" },
    new AbortController().signal
  );
  assert.deepEqual(entryCovers(raw.items), {
    "hitomi:101": HITOMI_COVER,
    "nhentai:202": NHENTAI_COVER,
    "ehentai:303-0123456789": EHENTAI_COVER,
    "ehentai:304-0123456789": EHENTAI_OTHER_COVER,
  });
});

test("All sources streams proxied covers in progress events and the final page", async () => {
  const response = await post("/doujin/search/unified", {
    query: "cover",
    stream: true,
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const events = (
    response.headers.get("content-type")?.includes("ndjson")
      ? text
          .trim()
          .split(/\r?\n/)
          .map((line) => JSON.parse(line))
      : [{ type: "page", page: JSON.parse(text) }]
  ) as UnifiedSearchStreamEvent[];
  const streamed: UnifiedSearchEntry[] = [];
  for (const event of events) {
    if (event.type === "progress")
      streamed.push(...event.items, ...event.updates);
    if (event.type === "page") {
      assert.deepEqual(entryCovers(event.page.items), PUBLIC);
      streamed.push(...event.page.updates);
    }
  }
  for (const [key, cover] of Object.entries(entryCovers(streamed)))
    assert.equal(cover, PUBLIC[key], key);
});

test("All sources pages continued and replayed by cursor keep proxied covers", async () => {
  const first = (await readJson(
    await post("/doujin/search/unified", { query: "cover", limit: 1 })
  )) as UnifiedSearchPage;
  assert.ok(first.nextCursor, "a one-card page continues");
  const next = await post("/doujin/search/unified", {
    cursor: first.nextCursor,
    limit: 1,
  });
  const replay = await post("/doujin/search/unified", {
    cursor: first.nextCursor,
    limit: 1,
  });
  const nextPage = (await readJson(next)) as UnifiedSearchPage;
  const replayPage = (await readJson(replay)) as UnifiedSearchPage;
  assert.ok(nextPage.items.length, "the continuation has cards");
  for (const page of [first, nextPage, replayPage])
    for (const [key, cover] of Object.entries(entryCovers(page.items)))
      assert.equal(cover, PUBLIC[key], key);
  assert.deepEqual(replayPage.items, nextPage.items);
});

test("All sources gallery-link lookup returns a proxied cover", async () => {
  const response = await post("/doujin/search/unified", {
    query: "https://hitomi.la/galleries/101.html",
  });
  assert.equal(response.status, 200);
  const page = (await readJson(response)) as UnifiedSearchPage;
  assert.deepEqual(entryCovers(page.items), {
    "hitomi:101": proxied(HITOMI_COVER),
  });
});

test("gallery details return a proxied cover", async () => {
  const response = await post("/doujin/gallery", {
    source: "ehentai",
    idOrUrl: "303-0123456789",
  });
  assert.equal(response.status, 200);
  assert.equal((await readJson(response)).coverUrl, proxied(EHENTAI_COVER));
});

type WatchFinds = { lastResults: { galleryId: string; coverUrl?: string }[] };
const watchCovers = (watch: WatchFinds) =>
  watch.lastResults.map((r) => r.coverUrl);

test("Following returns proxied covers on watches, the feed and recently added, while stored rows stay raw", async () => {
  const { addWatchedSearch, checkWatchedSearches } =
    await import("../src/services/watchedSearches.js");
  const { getDb, schema } = await import("../src/db/index.js");
  const hitomiWatch = addWatchedSearch("hitomi", "artist:cover_artist");
  const nhentaiWatch = addWatchedSearch("nhentai", "artist:cover-artist");
  const search = {
    hitomi: doujinProviders.hitomi.search,
    nhentai: doujinProviders.nhentai.search,
  };
  try {
    // The first check seeds silently; the second one reports new finds.
    doujinProviders.hitomi.search = async () => [];
    doujinProviders.nhentai.search = async () => [];
    await checkWatchedSearches(() => {});
    doujinProviders.hitomi.search = search.hitomi;
    doujinProviders.nhentai.search = search.nhentai;
    await checkWatchedSearches(() => {});
  } finally {
    doujinProviders.hitomi.search = search.hitomi;
    doujinProviders.nhentai.search = search.nhentai;
  }
  const watches = (await readJson(
    await api.request("/watched-searches")
  )) as (WatchFinds & { id: number })[];
  const listed = (id: number) => watches.find((w) => w.id === id)!;
  assert.deepEqual(watchCovers(listed(hitomiWatch.id)), [
    proxied(HITOMI_COVER),
  ]);
  assert.deepEqual(watchCovers(listed(nhentaiWatch.id)), [NHENTAI_COVER]);

  const one = await readJson(
    await api.request(`/watched-searches/${hitomiWatch.id}`)
  );
  assert.deepEqual(watchCovers(one), [proxied(HITOMI_COVER)]);

  const patched = await api.request(`/watched-searches/${hitomiWatch.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      expectedRevision: one.revision,
      displayName: "Cover Artist",
    }),
  });
  assert.equal(patched.status, 200);
  assert.deepEqual(watchCovers(await readJson(patched)), [
    proxied(HITOMI_COVER),
  ]);

  const feed = await readJson(await api.request("/watched-searches/feed"));
  assert.deepEqual(covers(feed.items), {
    "hitomi:101": proxied(HITOMI_COVER),
    "nhentai:202": NHENTAI_COVER,
  });
  const recent = await readJson(await api.request("/watched-searches/new"));
  assert.deepEqual(covers(recent), {
    "hitomi:101": proxied(HITOMI_COVER),
    "nhentai:202": NHENTAI_COVER,
  });

  // Stored rows keep the raw CDN covers.
  const db = getDb();
  const raw = new Set([HITOMI_COVER, NHENTAI_COVER]);
  assert.deepEqual(
    new Set(
      db
        .select({ cover: schema.watchedSearchNew.coverUrl })
        .from(schema.watchedSearchNew)
        .all()
        .map((row) => row.cover)
    ),
    raw
  );
  const stored = db
    .select({ json: schema.watchedSearches.lastResultsJson })
    .from(schema.watchedSearches)
    .all()
    .flatMap((row) => JSON.parse(row.json ?? "[]"))
    .map((r: { coverUrl?: string }) => r.coverUrl);
  assert.equal(stored.length, 2);
  assert.deepEqual(new Set(stored), raw);
});

test("the watch list returns proxied E-Hentai and ExHentai covers for an E-Hentai watch", async () => {
  const { checkWatchedSearches } =
    await import("../src/services/watchedSearches.js");
  const { getDb, schema } = await import("../src/db/index.js");
  const EXHENTAI_COVER =
    "https://s.exhentai.org/t/ab/cd/abcdef0123-1-jpg_250.jpg";
  // A stored row: creating the watch through `addWatchedSearch` would need a
  // saved E-Hentai account, which covers don't use.
  const watch = getDb()
    .insert(schema.watchedSearches)
    .values({ source: "ehentai", query: 'artist:"cover artist$"' })
    .returning({ id: schema.watchedSearches.id })
    .get();
  const search = doujinProviders.ehentai.search;
  try {
    doujinProviders.ehentai.search = async () => [];
    await checkWatchedSearches(() => {}, undefined, undefined, {
      watchIds: [watch.id],
    });
    doujinProviders.ehentai.search = async () => [
      gallery("ehentai", "401-0123456789", EHENTAI_COVER),
      gallery("ehentai", "402-0123456789", EXHENTAI_COVER),
      gallery("ehentai", "403-0123456789", EHENTAI_OTHER_COVER),
    ];
    await checkWatchedSearches(() => {}, undefined, undefined, {
      watchIds: [watch.id],
    });
  } finally {
    doujinProviders.ehentai.search = search;
  }
  const watches = (await readJson(
    await api.request("/watched-searches")
  )) as (WatchFinds & { id: number })[];
  assert.deepEqual(watchCovers(watches.find((w) => w.id === watch.id)!), [
    proxied(EHENTAI_COVER),
    proxied(EXHENTAI_COVER),
    EHENTAI_OTHER_COVER,
  ]);
});

test("recommendations return proxied covers, while the stored set stays raw", async () => {
  const { getDb, schema } = await import("../src/db/index.js");
  const { eq } = await import("drizzle-orm");
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const key = `recommendations-v2:${date}`;
  const pick = (id: string) => ({
    ...gallery("hitomi", id, HITOMI_COVER),
    reasons: [],
  });
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key,
      valueJson: JSON.stringify({
        date,
        generatedAt: now.toISOString(),
        mode: "popular",
        profile: { artists: [], tags: [], series: [], language: null },
        items: [pick("701")],
        reserve: [{ ...pick("702"), artists: ["Another Artist"] }],
        repeatedCount: 0,
        degradedReason: "insufficient-eligible",
      }),
    })
    .run();
  const storedCovers = () => {
    const row = getDb()
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, key))
      .get()!;
    const set = JSON.parse(row.valueJson);
    return [...set.items, ...set.reserve].map(
      (r: { coverUrl: string }) => r.coverUrl
    );
  };

  const shown = await readJson(await api.request("/recommendations"));
  assert.deepEqual(covers(shown.items), {
    "hitomi:701": proxied(HITOMI_COVER),
  });

  const dismissed = await post("/recommendations/dismiss", {
    source: "hitomi",
    galleryId: "701",
  });
  assert.equal(dismissed.status, 200);
  assert.deepEqual(covers((await readJson(dismissed)).items), {
    "hitomi:702": proxied(HITOMI_COVER),
  });
  assert.ok(storedCovers().length > 0);
  for (const cover of storedCovers()) assert.equal(cover, HITOMI_COVER);
});

test("no service, downloader or other inner module imports a route module", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  // Only the entry points wire routes in.
  const entryPoints = new Set(["app.ts", "index.ts"]);
  const offenders: string[] = [];
  for (const file of fs.readdirSync(src, {
    recursive: true,
    encoding: "utf8",
  })) {
    const rel = file.split(path.sep).join("/");
    if (
      !rel.endsWith(".ts") ||
      rel.startsWith("routes/") ||
      entryPoints.has(rel)
    )
      continue;
    const text = fs.readFileSync(path.join(src, file), "utf8");
    for (const [, specifier] of text.matchAll(
      /\b(?:import|export)\b[^"';]*?from\s*["']([^"']+)["']/g
    )) {
      const target = path
        .relative(
          src,
          path.resolve(path.dirname(path.join(src, file)), specifier)
        )
        .split(path.sep)
        .join("/");
      if (target.startsWith("routes/")) offenders.push(`${rel} → ${specifier}`);
    }
  }
  assert.deepEqual(offenders, []);
});
