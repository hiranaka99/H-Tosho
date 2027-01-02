import { writeCbz } from "./helpers/archives.js";
import "./helpers/dataDir.js";
import { makeTempDir } from "./helpers/tempDir.js";
import { readJson, sendJson } from "./helpers/json.js";
/**
 * Doujin Provider descriptor contracts, HTTP capability routes, and sort
 * validation. Checks run against real descriptors and stand-in providers (no
 * network).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  test,
  type TestContext,
} from "node:test";
import { fileURLToPath } from "node:url";
import {
  coverNeedsProxy,
  DOUJIN_PROVIDER_DESCRIPTORS,
  galleryReferencesInText,
  offeredSort,
  parseGalleryReference,
  type DoujinSort,
} from "../src/contracts/doujinProviders/index.js";
import type { DoujinProviderCapabilities } from "../src/contracts/doujinProviders/types.js";
import type {
  CommonSearchQuery,
  DoujinSource,
} from "../src/contracts/doujin.js";
import type { WatchedGalleryFeed } from "../src/contracts/following.js";
import type {
  DoujinGallery,
  DoujinProvider,
  DoujinSearchResult,
} from "../src/downloader/types.js";
import {
  hitomiNozomiPath,
  parseHitomiSearch,
} from "../src/downloader/hitomiSearch.js";
import {
  compileEhentai,
  compileHitomi,
  compileNhentai,
} from "../src/services/unifiedQuery.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { saveEhentaiAccount, removeEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
const { checkWatchedSearches } =
  await import("../src/services/watchedSearches.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const { setDownloaderSettings, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { nhentaiSearchOrder } = await import("../src/downloader/nhentai.js");
const { api } = await import("../src/routes/api.js");
initDb();

const originalProviders = { ...doujinProviders };

describe("Doujin Provider descriptors", () => {
  interface Fixtures {
    /** Gallery links in every shape accepted today, with their stored key. */
    links: Array<[input: string, key: string]>;
    /** Bare gallery IDs: a reference only when the Doujin Provider is known. */
    bareIds: Array<[input: string, key: string]>;
    /** Links on this Doujin Provider's site that do not name a gallery. */
    rejected: string[];
    /** Cover URLs, split by whether the browser must load them via the proxy. */
    covers: { proxied: string[]; untouched: string[] };
  }

  /**
   * The provider methods each capability needs. Watching runs the watch query
   * as a search; recommending searches for candidates, rechecks cached picks
   * against the provider's exclusions and resolves profile tags.
   */
  const CAPABILITY_METHODS: Record<
    keyof DoujinProviderCapabilities,
    readonly string[]
  > = {
    watch: ["search"],
    recommend: ["search", "filterRecommendations", "resolveTagInfo"],
    pacedPages: [],
    foundByCover: ["searchPage"],
  };

  /** `capability.method` for every declared capability the provider can't serve. */
  function missingCapabilityMethods(
    capabilities: DoujinProviderCapabilities,
    provider: object
  ): string[] {
    return Object.entries(CAPABILITY_METHODS).flatMap(
      ([capability, methods]) =>
        capabilities[capability as keyof DoujinProviderCapabilities]
          ? methods
              .filter(
                (method) =>
                  typeof (provider as Record<string, unknown>)[method] !==
                  "function"
              )
              .map((method) => `${capability}.${method}`)
          : []
    );
  }

  const FIXTURES: Record<DoujinSource, Fixtures> = {
    hitomi: {
      links: [
        ["https://hitomi.la/reader/101.html", "hitomi:101"],
        ["https://hitomi.la/reader/101.html#2", "hitomi:101"],
        ["https://hitomi.la/galleries/101.html", "hitomi:101"],
        ["http://hitomi.la/galleries/101.html", "hitomi:101"],
        ["https://www.hitomi.la/galleries/101.html", "hitomi:101"],
        ["https://hitomi.la/doujinshi/lovemare-jou-101.html", "hitomi:101"],
        [
          "https://hitomi.la/doujinshi/123-example-english-101.html?x=1",
          "hitomi:101",
        ],
        ["https://hitomi.la/manga/some-title-123456.html", "hitomi:123456"],
        ["https://hitomi.la/cg/101.html", "hitomi:101"],
        ["https://hitomi.la/g/101", "hitomi:101"],
        ["https://hitomi.la/doujinshi/101/", "hitomi:101"],
        ["https://hitomi.la/manga/101", "hitomi:101"],
        ["https://hitomi.la/cg/101/", "hitomi:101"],
        ["https://hitomi.la/101", "hitomi:101"],
        ["https://hitomi.la/501/", "hitomi:501"],
      ],
      bareIds: [
        ["101", "hitomi:101"],
        [" 2345678 ", "hitomi:2345678"],
      ],
      rejected: [
        "https://hitomi.la/",
        "https://hitomi.la/artist/example.html",
        "https://hitomi.la/reader/101.html/extra",
        "https://hitomi.la.evil.test/reader/101.html",
        "https://hitomi.la.example.com/reader/999.html",
        "https://example.test/reader/101.html",
        "ftp://hitomi.la/reader/101.html",
        "hitomi.la/reader/101.html",
        "reader 101",
        "",
      ],
      // Every Hitomi cover needs the proxy: its CDN requires a Referer.
      covers: {
        proxied: [
          "https://a1.gold-usergeneratedcontent.net/webpbigtn/1/23/abc.webp",
          "https://tn.gold-usergeneratedcontent.net/avifbigtn/abc.avif",
          "http://tn.hitomi.la/bigtn/abc.jpg",
        ],
        untouched: ["/media?u=aHR0cHM6Ly9leGFtcGxlLnRlc3Q", "not a url", ""],
      },
    },
    nhentai: {
      links: [
        ["https://nhentai.net/g/177013", "nhentai:177013"],
        ["https://nhentai.net/g/177013/", "nhentai:177013"],
        ["http://nhentai.net/g/177013/", "nhentai:177013"],
        ["https://www.nhentai.net/g/177013/", "nhentai:177013"],
        ["https://nhentai.net/g/177013/1/", "nhentai:177013"],
        ["https://nhentai.net/g/177013/?page=2#top", "nhentai:177013"],
        ["https://nhentai.net/gallery/177013", "nhentai:177013"],
      ],
      bareIds: [
        ["177013", "nhentai:177013"],
        // nHentai's own `#<id>` shorthand and site-relative gallery paths.
        ["#177013", "nhentai:177013"],
        ["# 177013", "nhentai:177013"],
        ["/g/177013/", "nhentai:177013"],
        ["/gallery/177013?page=2", "nhentai:177013"],
      ],
      rejected: [
        "https://nhentai.net/",
        "https://nhentai.net/artist/example/",
        "https://nhentai.net/g/",
        "https://nhentai.net/g/abc/",
        "https://nhentai.net.evil.test/g/177013/",
        "https://example.test/g/177013/",
        "177013abc",
      ],
      // nHentai covers load directly from its CDN.
      covers: {
        proxied: [],
        untouched: [
          "https://t3.nhentai.net/galleries/987654/cover.jpg",
          "https://i.nhentai.net/galleries/987654/1.jpg",
          "",
        ],
      },
    },
    ehentai: {
      links: [
        [
          "https://e-hentai.org/g/1234567/0123456789/",
          "ehentai:1234567-0123456789",
        ],
        [
          "https://e-hentai.org/g/1234567/0123456789",
          "ehentai:1234567-0123456789",
        ],
        // The same gallery on either family host is one key.
        [
          "https://exhentai.org/g/1234567/0123456789/",
          "ehentai:1234567-0123456789",
        ],
        [
          "https://exhentai.org/g/1234567/ABCDEF0123/",
          "ehentai:1234567-abcdef0123",
        ],
        // The default port normalizes away.
        [
          "https://exhentai.org:443/g/1234567/0123456789/",
          "ehentai:1234567-0123456789",
        ],
        // 12-character tokens stored by earlier versions still load.
        [
          "https://e-hentai.org/g/11111/abcdef012345/",
          "ehentai:11111-abcdef012345",
        ],
      ],
      bareIds: [
        ["1234567-0123456789", "ehentai:1234567-0123456789"],
        ["1234567-ABCDEF0123", "ehentai:1234567-abcdef0123"],
        [" 4644932-abcdef012345 ", "ehentai:4644932-abcdef012345"],
      ],
      rejected: [
        "https://e-hentai.org/",
        "http://e-hentai.org/g/1234567/0123456789/",
        "https://www.e-hentai.org/g/1234567/0123456789/",
        "https://exhentai.co/g/1234567/0123456789/",
        "https://e-hentai.org:8443/g/1234567/0123456789/",
        "https://user@e-hentai.org/g/1234567/0123456789/",
        "https://user:pass@exhentai.org/g/1234567/0123456789/",
        "https://e-hentai.org/g/1234567/0123456789/?p=1",
        "https://e-hentai.org/g/1234567/0123456789/#top",
        "https://exhentai.org/?u=g/1234567/0123456789/",
        "https://exhentai.org/gallery/1234567-0123456789",
        "https://e-hentai.org/s/0123456789/1234567-1",
        "https://e-hentai.org/g/1234567/",
        "https://e-hentai.org/g/01234567/0123456789/",
        "https://e-hentai.org/g/0/0123456789/",
        "https://e-hentai.org.evil.test/g/1234567/0123456789/",
        // Bare IDs need both halves in their exact shape.
        "1234567",
        "04644932-abcdef012345",
        "-1-abcdef012345",
        "1.5-abcdef012345",
        "abc-abcdef012345",
        "4644932-abcdef01234",
        "4644932-abcdef0123456",
        "4644932-xyzdef012345",
        "99999999999-abcdef012345",
        "4644932-abcdef012345extra",
      ],
      // Only the hotlink-protected thumbnail hosts need the proxy.
      covers: {
        proxied: [
          "https://ehgt.org/w/01/234/56789-abcdef.webp",
          "https://EHGT.org/t/ab/cd/abcd-1.jpg",
          "https://t1.e-hentai.org/t/ab/cd/abcd-1.jpg",
          "https://t2.e-hentai.org/t/ab/cd/abcd-1.jpg",
          "https://t3.e-hentai.org/t/ab/cd/abcd-1.jpg",
          "https://ehgt.e-hentai.org/t/ab/cd/abcd-1.jpg",
          "https://s.exhentai.org/t/ab/cd/abcd-1.jpg",
        ],
        untouched: [
          "https://example.com/x.jpg",
          "https://ehgt.org.evil.test/x.jpg",
          "not a url",
          "",
        ],
      },
    },
  };

  const descriptors = DOUJIN_PROVIDER_DESCRIPTORS;

  test("descriptors import no server I/O, so the web can import them", () => {
    const contracts = fileURLToPath(
      new URL("../src/contracts/", import.meta.url)
    );
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      assert.ok(
        file.startsWith(contracts),
        `${path.relative(contracts, file)} is outside the contracts area`
      );
      const source = fs.readFileSync(file, "utf8");
      for (const [, specifier] of source.matchAll(
        /\b(?:import|export)\b[^"';]*?from\s*["']([^"']+)["']/g
      )) {
        assert.ok(
          specifier.startsWith("."),
          `${path.relative(contracts, file)} imports ${specifier}`
        );
        visit(
          path.resolve(path.dirname(file), specifier.replace(/\.js$/, ".ts"))
        );
      }
    };
    visit(path.join(contracts, "doujinProviders", "index.ts"));
    assert.ok(seen.size > 3, "the import walk found the descriptor modules");
  });

  test("an E-Hentai gallery link keeps its site and canonical URL", () => {
    assert.deepEqual(
      parseGalleryReference("https://exhentai.org/g/1234567/ABCDEF0123"),
      {
        source: "ehentai",
        galleryId: "1234567-abcdef0123",
        key: "ehentai:1234567-abcdef0123",
        site: "exhentai",
        url: "https://exhentai.org/g/1234567/abcdef0123/",
      }
    );
    const bare = parseGalleryReference("1234567-0123456789", "ehentai");
    assert.equal(bare?.site, undefined, "a bare ID names no site");
  });

  /** The shared artist filter, compiled the way each Doujin Provider's searches and watches write it. */
  const ARTIST_FILTER: Record<
    DoujinSource,
    (query: CommonSearchQuery) => { query: string }
  > = {
    hitomi: compileHitomi,
    nhentai: compileNhentai,
    ehentai: compileEhentai,
  };

  function artistFilter(source: DoujinSource, artist: string): string {
    return ARTIST_FILTER[source]({
      raw: artist,
      keywords: [],
      phrases: [],
      filters: [{ namespace: "artist", value: artist }],
      exclusions: [],
    }).query;
  }

  for (const descriptor of DOUJIN_PROVIDER_DESCRIPTORS) {
    const query = descriptor.uncensoredArtistQuery.bind(descriptor);

    test(`${descriptor.id}: the query for an artist's uncensored-marked galleries writes the artist as its artist filter does`, () => {
      for (const artist of ["konboi", "Two Words", 'Quo"ted $ Name'])
        assert.ok(
          query(artist).includes(artistFilter(descriptor.id, artist)),
          `${query(artist)} names ${artist}`
        );
    });

    test(`${descriptor.id}: the query for an artist's uncensored-marked galleries is in the default language unless one is given`, () => {
      const inDefault = query("Two Words", descriptor.defaultLanguage);
      assert.equal(query("Two Words"), inDefault);
      assert.equal(query("Two Words", null), inDefault);
      assert.equal(query("Two Words", " "), inDefault);
      assert.match(inDefault, new RegExp(descriptor.defaultLanguage));

      const inJapanese = query("Two Words", "Japanese");
      assert.notEqual(inJapanese, inDefault);
      assert.equal(query("Two Words", " japanese "), inJapanese);
      assert.match(inJapanese, /japanese/);
      assert.doesNotMatch(inJapanese, new RegExp(descriptor.defaultLanguage));
    });
  }

  test("every Doujin Provider has a descriptor and contract fixtures", () => {
    assert.deepEqual(
      descriptors.map((d) => d.id).toSorted(),
      Object.keys(FIXTURES).toSorted()
    );
  });

  for (const descriptor of descriptors) {
    const fixtures = FIXTURES[descriptor.id];

    test(`${descriptor.id}: every declared capability has the provider methods it needs`, () => {
      assert.deepEqual(
        missingCapabilityMethods(
          descriptor.capabilities,
          originalProviders[descriptor.id]
        ),
        []
      );
    });

    test(`${descriptor.id}: every accepted link shape produces today's stored key`, () => {
      for (const [input, key] of fixtures.links) {
        const viaDescriptor = descriptor.parseGalleryReference(input);
        assert.equal(viaDescriptor?.key, key, input);
        assert.equal(viaDescriptor?.source, descriptor.id, input);
        assert.equal(
          `${descriptor.id}:${viaDescriptor?.galleryId}`,
          key,
          input
        );
        // Links are recognised without knowing the Doujin Provider first.
        assert.equal(parseGalleryReference(input)?.key, key, input);
        assert.equal(parseGalleryReference(input, descriptor.id)?.key, key);
      }
    });

    test(`${descriptor.id}: links inside free text (Kavita web links) are recognised`, () => {
      const text = [
        "see",
        ...fixtures.links.map(([input]) => input),
        "https://example.test/g/1/",
      ].join(", ");
      assert.deepEqual(
        galleryReferencesInText(text).map((ref) => ref.key),
        fixtures.links.map(([, key]) => key)
      );
      // Bare IDs in text are never references.
      assert.deepEqual(
        galleryReferencesInText(fixtures.bareIds.map(([i]) => i).join(" ")),
        []
      );
    });

    test(`${descriptor.id}: bare IDs resolve only when the Doujin Provider is known`, () => {
      for (const [input, key] of fixtures.bareIds) {
        assert.equal(descriptor.parseGalleryReference(input), null, input);
        assert.equal(parseGalleryReference(input), null, input);
        assert.equal(
          descriptor.parseGalleryReference(input, { bareId: true })?.key,
          key,
          input
        );
        assert.equal(parseGalleryReference(input, descriptor.id)?.key, key);
      }
    });

    test(`${descriptor.id}: rejects non-gallery links and other Doujin Providers' links`, () => {
      const others = Object.entries(FIXTURES)
        .filter(([id]) => id !== descriptor.id)
        .flatMap(([, other]) => other.links.map(([input]) => input));
      for (const input of [...fixtures.rejected, ...others]) {
        assert.equal(
          descriptor.parseGalleryReference(input, { bareId: true }),
          null,
          input
        );
      }
      for (const input of fixtures.rejected)
        assert.equal(parseGalleryReference(input), null, input);
    });

    test(`${descriptor.id}: cover hosts are proxied or left alone exactly as declared`, () => {
      for (const url of fixtures.covers.proxied)
        assert.equal(coverNeedsProxy(descriptor.id, url), true, url);
      for (const url of fixtures.covers.untouched)
        assert.equal(coverNeedsProxy(descriptor.id, url), false, url);
    });
  }

  interface SortFixtures {
    /** Advertised sorts and the ordering the provider asks its site for. */
    sorts: Array<[value: DoujinSort, ordering: string]>;
    /** The site ordering the provider requests for a sort. */
    ordering(sort: DoujinSort): string;
  }

  const SORT_FIXTURES: Partial<Record<DoujinSource, SortFixtures>> = {
    hitomi: {
      sorts: [
        ["default", "/n/index-all.nozomi desc"],
        ["date-published", "/n/date/published-all.nozomi desc"],
        ["random", "/n/index-all.nozomi random"],
        ["popular-today", "/n/popular/today-all.nozomi desc"],
        ["popular-week", "/n/popular/week-all.nozomi desc"],
        ["popular-month", "/n/popular/month-all.nozomi desc"],
        ["popular-year", "/n/popular/year-all.nozomi desc"],
      ],
      ordering(sort) {
        const { state } = parseHitomiSearch("", sort);
        return `${hitomiNozomiPath(state)} ${state.direction}`;
      },
    },
    nhentai: {
      sorts: [
        ["default", "date"],
        ["popular", "popular"],
        ["popular-week", "popular-week"],
        ["popular-today", "popular-today"],
        ["popular-month", "popular-month"],
      ],
      ordering: nhentaiSearchOrder,
    },
  };

  for (const descriptor of descriptors) {
    const fixtures = SORT_FIXTURES[descriptor.id];

    if (fixtures) {
      test(`${descriptor.id}: handles every advertised sort with its own ordering`, () => {
        for (const [value, ordering] of fixtures.sorts)
          assert.equal(fixtures.ordering(value), ordering, value);
        const orderings = descriptor.sorts.map(({ value }) =>
          fixtures.ordering(value)
        );
        assert.equal(
          new Set(orderings).size,
          orderings.length,
          "no advertised sort silently falls back to another ordering"
        );
      });
    }

    test(`${descriptor.id}: a sort it does not advertise falls back to the default`, () => {
      for (const { value } of descriptor.sorts)
        assert.equal(offeredSort(descriptor.id, value), value);
      const advertised = new Set<unknown>(descriptor.sorts.map((s) => s.value));
      for (const stale of [
        "popular",
        "popular-month",
        "popular-year",
        "random",
        "bogus",
        "",
        undefined,
        null,
        42,
      ].filter((value) => !advertised.has(value)))
        assert.equal(
          offeredSort(descriptor.id, stale),
          "default",
          String(stale)
        );
    });
  }
});

const postApi = (route: string, body: unknown) =>
  sendJson(api, "POST", route, body);

function saveAccount(): void {
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
}

function searchResult(
  source: "hitomi" | "ehentai",
  id: string,
  title = `Gallery ${id}`
): DoujinSearchResult {
  return {
    source,
    galleryId: id,
    title,
    language: "english",
    tags: [],
    artists: [],
    url:
      source === "ehentai"
        ? `https://exhentai.org/g/${id.replace("-", "/")}/`
        : `https://hitomi.la/g/${id}`,
  };
}

async function feed(query = ""): Promise<WatchedGalleryFeed> {
  const response = await api.request(`/watched-searches/feed${query}`);
  assert.equal(response.status, 200, query);
  return (await readJson(response)) as WatchedGalleryFeed;
}

async function suggestions(): Promise<[string, string][]> {
  const response = await api.request("/watched-searches/suggestions");
  assert.equal(response.status, 200);
  return (
    (await readJson(response)).items as { artist: string; source: string }[]
  ).map((item) => [item.artist, item.source]);
}

/** A stand-in provider that records the sort each search receives. */
function recordingProvider(id: "hitomi" | "nhentai") {
  const received: Array<DoujinSort | undefined> = [];
  const provider = {
    ...originalProviders[id],
    async searchPage(
      _query: string,
      _offset: number,
      _limit: number,
      sort?: DoujinSort
    ) {
      received.push(sort);
      return { items: [], total: 0 };
    },
  } satisfies DoujinProvider;
  doujinProviders[id] = provider;
  return received;
}

async function searchWithSort(source: string, sort: unknown) {
  const response = await sendJson(api, "POST", "/doujin/search", {
    source,
    query: "sample",
    sort,
  });
  assert.equal(response.status, 200, `${source} ${String(sort)}`);
}

describe("Doujin Provider capabilities over HTTP", () => {
  let galleryId = 0;
  function downloaded(
    source: "hitomi" | "nhentai" | "ehentai",
    artist: string
  ) {
    const id = String(++galleryId);
    getDb()
      .insert(schema.galleryTags)
      .values({
        source,
        galleryId: id,
        title: `Gallery ${id}`,
        artistsJson: JSON.stringify([artist]),
        fetchedAt: `2026-11-${String(galleryId).padStart(2, "0")}T00:00:00Z`,
      })
      .run();
    getDb()
      .insert(schema.ownedGalleries)
      .values({ source, galleryId: id })
      .run();
  }

  /** What each stand-in provider returns, and the queries it was sent. */
  const respond: Record<"hitomi" | "ehentai", DoujinSearchResult[]> = {
    hitomi: [],
    ehentai: [],
  };
  const searched: Record<string, string[]> = {};

  /** Seed every watch with `seed`, then report `finds` as new on a second check. */
  async function findOnSecondCheck(
    seed: typeof respond,
    finds: typeof respond
  ): Promise<void> {
    Object.assign(respond, seed);
    await checkWatchedSearches(() => {});
    Object.assign(respond, finds);
    await checkWatchedSearches(() => {});
  }

  beforeEach((t) => {
    // beforeEach runs once per test, so its context is that test's TestContext.
    (t as TestContext).mock.method(globalThis, "fetch", async () => {
      throw new Error("Unexpected network request");
    });
    for (const source of ["hitomi", "ehentai"] as const)
      doujinProviders[source] = {
        ...originalProviders[source],
        async getGallery() {
          throw new Error("Following must not hydrate galleries");
        },
        async search(query: string) {
          (searched[source] ??= []).push(query);
          return respond[source];
        },
      };
    for (const table of [
      schema.galleryTags,
      schema.ownedGalleries,
      schema.watchedSearchSeen,
      schema.watchedSearchNew,
      schema.watchedSearches,
    ])
      getDb().delete(table).run();
    galleryId = 0;
    respond.hitomi = [];
    respond.ehentai = [];
    for (const key of Object.keys(searched)) delete searched[key];
    removeEhentaiAccount(getAccountRevision());
  });

  afterEach(() => {
    Object.assign(doujinProviders, originalProviders);
  });

  test("creating an E-Hentai watch needs a saved account, like no other provider", async () => {
    const refused = await postApi("/watched-searches", {
      source: "ehentai",
      query: 'artist:"someone$"',
    });
    assert.equal(refused.status, 400);
    assert.match((await readJson(refused)).error, /E-Hentai account/);
    for (const source of ["hitomi", "nhentai"]) {
      const created = await postApi("/watched-searches", {
        source,
        query: "artist:someone",
      });
      assert.equal(created.status, 201, source);
    }

    saveAccount();
    const created = await postApi("/watched-searches", {
      source: "ehentai",
      query: 'artist:"someone$"',
    });
    assert.equal(created.status, 201);
    const watch = await readJson(created);
    assert.equal(watch.source, "ehentai");
    assert.equal(watch.query, 'artist:"someone$" language:"english$"');
    assert.equal(watch.needsAccount, false);
    const listed = await readJson(await api.request("/watched-searches"));
    assert.deepEqual(
      listed.map((w: { source: string }) => w.source).toSorted(),
      ["ehentai", "hitomi", "nhentai"]
    );
  });

  test("without a saved account, Suggested Follows offers an E-Hentai artist on Hitomi or nHentai instead, so it can still be followed", async () => {
    downloaded("ehentai", "Mostly Ehentai");
    downloaded("ehentai", "Mostly Ehentai");
    downloaded("ehentai", "Mostly Ehentai");
    downloaded("nhentai", "Mostly Ehentai");
    downloaded("ehentai", "Only Ehentai");
    downloaded("ehentai", "Only Ehentai");
    const offered = new Map(await suggestions());
    assert.equal(offered.get("Mostly Ehentai"), "nhentai");
    assert.equal(offered.get("Only Ehentai"), "hitomi");
    const followed = await postApi("/watched-searches/suggestions/follow", {
      artist: "Only Ehentai",
      source: offered.get("Only Ehentai"),
    });
    assert.equal(followed.status, 201);

    saveAccount();
    assert.deepEqual(await suggestions(), [["Mostly Ehentai", "ehentai"]]);
  });

  test("an E-Hentai watch saved before queries named their language still counts as following that artist", async () => {
    saveAccount();
    downloaded("ehentai", "Older Watch");
    downloaded("ehentai", "Older Watch");
    getDb()
      .insert(schema.watchedSearches)
      .values({ source: "ehentai", query: 'artist:"Older Watch$"' })
      .run();
    assert.deepEqual(await suggestions(), []);
  });

  test("following a suggested E-Hentai artist gives a watch whose finds can be reviewed and downloaded", async () => {
    saveAccount();
    downloaded("ehentai", "Only On Ehentai");
    downloaded("ehentai", "Only On Ehentai");
    const response = await api.request("/watched-searches/suggestions");
    const items = (await readJson(response)).items as Array<{
      artist: string;
      source: string;
    }>;
    assert.deepEqual(
      items.map((item) => [item.artist, item.source]),
      [["Only On Ehentai", "ehentai"]]
    );

    const followed = await postApi("/watched-searches/suggestions/follow", {
      artist: "Only On Ehentai",
      source: "ehentai",
    });
    assert.equal(followed.status, 201);
    assert.equal((await readJson(followed)).source, "ehentai");

    await findOnSecondCheck(
      { hitomi: [], ehentai: [searchResult("ehentai", "100-0123456789")] },
      {
        hitomi: [],
        ehentai: [
          searchResult("ehentai", "100-0123456789"),
          searchResult("ehentai", "200-abcdef0123"),
        ],
      }
    );
    const [find] = (await feed("?source=ehentai")).items;
    assert.equal(find?.galleryId, "200-abcdef0123");
    // The find keeps its own gallery link, which a download is started from.
    assert.equal(find?.url, "https://exhentai.org/g/200/abcdef0123/");

    const reviewed = await postApi("/watched-searches/review", {
      items: [{ source: "ehentai", galleryId: find!.galleryId }],
      reviewed: true,
    });
    assert.equal(reviewed.status, 200);
    assert.deepEqual((await feed("?source=ehentai")).items, []);
    assert.deepEqual(
      (await feed("?view=history&source=ehentai")).items.map(
        (item) => item.galleryId
      ),
      ["200-abcdef0123"]
    );
    const restored = await postApi("/watched-searches/review", {
      items: [{ source: "ehentai", galleryId: find!.galleryId }],
      reviewed: false,
    });
    assert.equal(restored.status, 200);
    assert.equal((await feed("?source=ehentai")).items.length, 1);
  });

  test("an updated E-Hentai gallery version is a possible duplicate of the owned earlier version", async (t) => {
    // The earlier version was downloaded into the library.
    const folder = makeTempDir("htosho-eh-library-", t);
    setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: folder });
    writeCbz(path.join(folder, "Moth and Flame.cbz"), {
      comicInfo:
        "<ComicInfo><Title>Moth and Flame [English]</Title><Artist>Sample Artist</Artist><LanguageISO>en</LanguageISO><Web>https://e-hentai.org/g/500/0123456789/</Web></ComicInfo>",
      pages: [
        { name: "001.jpg", data: Buffer.from("image") },
        { name: "002.jpg", data: Buffer.from("image") },
      ],
    });
    invalidateDuplicateLibrary();
    // E-Hentai gives the updated version a new gallery identity.
    const updated = {
      source: "ehentai",
      galleryId: "501-abcdef0123",
      title: "Moth and Flame [English]",
      artists: ["Sample Artist"],
      language: "english",
      tags: [],
      pages: [],
      pageCount: 2,
      url: "https://e-hentai.org/g/501/abcdef0123/",
    } as unknown as DoujinGallery;
    // Duplicate preflight reads the gdata metadata; downloads read the full gallery.
    doujinProviders.ehentai = {
      ...doujinProviders.ehentai,
      getGalleryMetadata: async () => updated,
      getGallery: async () => updated,
    };
    const response = await postApi("/downloads/duplicates", {
      items: [
        {
          source: "ehentai",
          galleryId: "501-abcdef0123",
          url: "https://e-hentai.org/g/501/abcdef0123/",
        },
      ],
    });
    assert.equal(response.status, 200);
    const [report] = (await readJson(response)).reports as Array<{
      galleryId: string;
      matches: Array<{
        title: string;
        confirmed?: boolean;
        betterEdition?: boolean;
      }>;
    }>;
    assert.equal(report?.galleryId, "501-abcdef0123");
    assert.equal(report.matches.length, 1);
    assert.equal(report.matches[0]!.title, "Moth and Flame [English]");
    assert.notEqual(
      report.matches[0]!.confirmed,
      true,
      "a possible duplicate, not the same gallery"
    );
    assert.equal(report.matches[0]!.betterEdition, undefined);
  });

  test("E-Hentai cannot follow a name with a dollar sign, so suggest a source that preserves it", async () => {
    saveAccount();
    downloaded("ehentai", "A$B");
    downloaded("ehentai", "A$B");
    downloaded("nhentai", "A$B");
    const route = "/watched-searches/suggestions/follow";
    const refused = await postApi(route, { source: "ehentai", artist: "A$B" });
    assert.equal(refused.status, 400);
    assert.deepEqual(await suggestions(), [["A$B", "nhentai"]]);
    const followed = await postApi(route, { source: "nhentai", artist: "A$B" });
    assert.equal((await readJson(followed)).query, 'artist:"A$B"');
    assert.deepEqual(await suggestions(), []);
  });
});

describe("Doujin Provider sorts over HTTP", () => {
  afterEach(() => {
    Object.assign(doujinProviders, originalProviders);
  });

  test("a search passes every advertised sort through to the provider", async () => {
    const hitomi = recordingProvider("hitomi");
    const nhentai = recordingProvider("nhentai");
    await searchWithSort("hitomi", "popular-month");
    await searchWithSort("hitomi", "date-published");
    await searchWithSort("nhentai", "popular-month");
    await searchWithSort("nhentai", "popular");
    assert.deepEqual(hitomi, ["popular-month", "date-published"]);
    assert.deepEqual(nhentai, ["popular-month", "popular"]);
  });

  test("a sort the provider does not offer falls back to the default without an error", async () => {
    const hitomi = recordingProvider("hitomi");
    const nhentai = recordingProvider("nhentai");
    // Hitomi's `popular` duplicates `popular-year` and is not on its menu;
    // nHentai has no publication-date or random order.
    await searchWithSort("hitomi", "popular");
    await searchWithSort("hitomi", "bogus");
    await searchWithSort("hitomi", 7);
    await searchWithSort("nhentai", "date-published");
    await searchWithSort("nhentai", "random");
    assert.deepEqual(hitomi, ["default", "default", "default"]);
    assert.deepEqual(nhentai, ["default", "default"]);
  });
});

describe("Doujin Provider paged search bounds", () => {
  afterEach(() => {
    Object.assign(doujinProviders, originalProviders);
  });

  test("paged search exposes full totals, validates page bounds and avoids bulk hydration", async () => {
    let pageCalls = 0;
    doujinProviders.hitomi = {
      ...originalProviders.hitomi,
      async search() {
        throw Error("Paged searches must not load 1000 galleries");
      },
      async searchPage(query, offset, limit, sort) {
        pageCalls++;
        assert.equal(query, "cat -artist:evil");
        assert.equal(offset, 1100);
        assert.equal(limit, 25);
        assert.equal(sort, "popular-month");
        return {
          items: [
            {
              source: "hitomi",
              galleryId: "1101",
              title: "A precise title",
              artists: ["Sample Artist"],
              tags: ["adventure"],
              language: "English",
              pageCount: 20,
            },
          ],
          total: 1500,
        };
      },
    };
    const body = {
      source: "hitomi",
      query: "cat -artist:evil",
      offset: 1100,
      limit: 25,
      sort: "popular-month",
    };
    const response = await sendJson(api, "POST", "/doujin/search", body);
    assert.equal(response.status, 200);
    const page = await readJson(response);
    assert.equal(page.total, 1500);
    assert.equal(page.items[0].galleryId, "1101");
    for (const invalid of [
      { offset: -1 },
      { offset: 1.5 },
      { limit: 0 },
      { limit: 101 },
      { limit: "25" },
    ]) {
      const secondResponse = await sendJson(api, "POST", "/doujin/search", {
        ...body,
        ...invalid,
      });
      assert.equal(secondResponse.status, 400);
    }
    assert.equal(pageCalls, 1);
  });
});
