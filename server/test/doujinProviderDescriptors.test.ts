/**
 * Doujin Provider descriptor contract suite. Every descriptor in the index is
 * checked against the same rules; adding a Doujin Provider means adding its
 * fixtures here, not new tests elsewhere. Descriptors are pure, so nothing in
 * this file touches the database or the network.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  coverNeedsProxy,
  DOUJIN_PROVIDER_DESCRIPTORS,
  galleryReferencesInText,
  offeredSort,
  parseGalleryReference,
  UNIFIED_SORTS,
  type DoujinSort,
  type DoujinProviderCapabilities,
} from "../src/contracts/doujinProviders/index.js";
import type {
  CommonSearchQuery,
  DoujinSource,
} from "../src/contracts/doujin.js";
import {
  hitomiNozomiPath,
  parseHitomiSearch,
} from "../src/downloader/hitomiSearch.js";
import {
  compileEhentai,
  compileHitomi,
  compileNhentai,
} from "../src/services/unifiedQuery.js";

// The capability checks look at the registered server providers. Importing
// them opens no database or network, but keep any stray write out of the repo.
process.env.HTOSHO_DATA_DIR ??= fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-descriptors-")
);
const { doujinProviders } = await import("../src/downloader/providers.js");
const { nhentaiSearchOrder } = await import("../src/downloader/nhentai.js");

interface Fixtures {
  name: string;
  color: string;
  /** Gallery links in every shape accepted today, with their stored key. */
  links: Array<[input: string, key: string]>;
  /** Bare gallery IDs: a reference only when the Doujin Provider is known. */
  bareIds: Array<[input: string, key: string]>;
  /** Links on this Doujin Provider's site that do not name a gallery. */
  rejected: string[];
  /** What the Doujin Provider supports, as the spec's capability table states. */
  capabilities: DoujinProviderCapabilities;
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
};

/** `capability.method` for every declared capability the provider can't serve. */
function missingCapabilityMethods(
  capabilities: DoujinProviderCapabilities,
  provider: object
): string[] {
  return Object.entries(CAPABILITY_METHODS).flatMap(([capability, methods]) =>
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
    name: "Hitomi.la",
    color: "#ff5722",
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
    capabilities: { watch: true, recommend: true },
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
    name: "nHentai",
    color: "#e91e63",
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
    // nHentai stopped supplying recommendations because of its rate limits.
    capabilities: { watch: true, recommend: false },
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
    name: "E-Hentai",
    color: "#00a1d6",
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
    // Watching needs a saved E-Hentai account; E-Hentai supplies no
    // recommendations.
    capabilities: { watch: true, recommend: false },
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

test("the capability check flags a declared capability without its methods", () => {
  const searchOnly = { search: async () => [] };
  assert.deepEqual(
    missingCapabilityMethods({ watch: true, recommend: false }, searchOnly),
    []
  );
  assert.deepEqual(
    missingCapabilityMethods({ watch: true, recommend: true }, searchOnly),
    ["recommend.filterRecommendations", "recommend.resolveTagInfo"]
  );
  assert.deepEqual(
    missingCapabilityMethods({ watch: true, recommend: false }, {}),
    ["watch.search"]
  );
});

for (const descriptor of descriptors) {
  const fixtures = FIXTURES[descriptor.id];

  test(`${descriptor.id}: declares its capabilities`, () => {
    assert.deepEqual(descriptor.capabilities, fixtures.capabilities);
  });

  test(`${descriptor.id}: every declared capability has the provider methods it needs`, () => {
    assert.deepEqual(
      missingCapabilityMethods(
        descriptor.capabilities,
        doujinProviders[descriptor.id]
      ),
      []
    );
  });

  test(`${descriptor.id}: states its display name and colour`, () => {
    assert.equal(descriptor.name, fixtures.name);
    assert.equal(descriptor.color, fixtures.color);
  });

  test(`${descriptor.id}: every accepted link shape produces today's stored key`, () => {
    for (const [input, key] of fixtures.links) {
      const viaDescriptor = descriptor.parseGalleryReference(input);
      assert.equal(viaDescriptor?.key, key, input);
      assert.equal(viaDescriptor?.source, descriptor.id, input);
      assert.equal(`${descriptor.id}:${viaDescriptor?.galleryId}`, key, input);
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
  /** Advertised sorts in menu order: value, menu label, and the ordering the
   *  provider asks its site for. */
  sorts: Array<[value: DoujinSort, label: string, ordering: string]>;
  /** The site ordering the provider requests for a sort. */
  ordering(sort: DoujinSort): string;
}

const SORT_FIXTURES: Record<DoujinSource, SortFixtures> = {
  hitomi: {
    sorts: [
      ["default", "Newest", "/n/index-all.nozomi desc"],
      ["date-published", "Date published", "/n/date/published-all.nozomi desc"],
      ["random", "Random", "/n/index-all.nozomi random"],
      ["popular-today", "Popular — today", "/n/popular/today-all.nozomi desc"],
      [
        "popular-week",
        "Popular — this week",
        "/n/popular/week-all.nozomi desc",
      ],
      [
        "popular-month",
        "Popular — this month",
        "/n/popular/month-all.nozomi desc",
      ],
      [
        "popular-year",
        "Popular — this year",
        "/n/popular/year-all.nozomi desc",
      ],
    ],
    ordering(sort) {
      const { state } = parseHitomiSearch("", sort);
      return `${hitomiNozomiPath(state)} ${state.direction}`;
    },
  },
  nhentai: {
    sorts: [
      ["default", "Newest", "date"],
      ["popular", "Popular — all time", "popular"],
      ["popular-week", "Popular — this week", "popular-week"],
      ["popular-today", "Popular — today", "popular-today"],
      ["popular-month", "Popular — this month", "popular-month"],
    ],
    ordering: nhentaiSearchOrder,
  },
  ehentai: {
    // E-Hentai search has no ordering parameter: results keep the site's order.
    sorts: [["default", "Newest", "site order"]],
    ordering: () => "site order",
  },
};

for (const descriptor of descriptors) {
  const fixtures = SORT_FIXTURES[descriptor.id];

  test(`${descriptor.id}: advertises its sorts with their labels`, () => {
    assert.deepEqual(
      descriptor.sorts.map(({ value, label }) => [value, label]),
      fixtures.sorts.map(([value, label]) => [value, label])
    );
  });

  test(`${descriptor.id}: handles every advertised sort with its own ordering`, () => {
    for (const [value, , ordering] of fixtures.sorts)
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
      assert.equal(offeredSort(descriptor.id, stale), "default", String(stale));
  });
}

test("the All sources sort menu is Newest plus the popular periods every sorting Doujin Provider offers", () => {
  assert.deepEqual(UNIFIED_SORTS, [
    { value: "default", label: "Newest" },
    { value: "popular-today", label: "Popular — today" },
    { value: "popular-week", label: "Popular — this week" },
    { value: "popular-month", label: "Popular — this month" },
  ]);
});
