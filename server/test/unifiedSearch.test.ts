import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-unified-"));
process.env.HTOSHO_DATA_DIR = dataDir;

const { initDb } = await import("../src/db/index.js");
const { runUnifiedSearch, UnifiedSessionError, UnifiedQueryError } =
  await import("../src/services/unifiedSearch.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { getDownloaderSettings, setDownloaderSettings } =
  await import("../src/services/settings.js");
const { saveEhentaiAccount, removeEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
import type { DoujinSearchResult } from "../src/downloader/types.js";
import type {
  DoujinSource,
  UnifiedSearchEntry,
  UnifiedSearchPage,
  UnifiedSearchProgress,
  UnifiedSearchStreamEvent,
} from "../src/contracts/doujin.js";
import type { UnifiedSort } from "../src/contracts/doujinProviders/index.js";

initDb();

// ---------------- provider stubs (no network) ----------------

const hitomi = doujinProviders.hitomi;
const nhentai = doujinProviders.nhentai;
const ehentai = doujinProviders.ehentai;
if (!hitomi.searchPage || !nhentai.searchPage)
  throw new Error("stubbed lanes need searchPage");
const realNhentaiSearchPage = nhentai.searchPage;

function item(
  source: DoujinSource,
  galleryId: string,
  overrides: Partial<DoujinSearchResult> = {}
): DoujinSearchResult {
  return {
    source,
    galleryId,
    title: `Title ${galleryId}`,
    language: "english",
    tags: [],
    artists: ["Artist A"],
    pageCount: 42,
    url: `https://${source === "hitomi" ? "hitomi.la/g/" : source === "nhentai" ? "nhentai.net/g/" : "e-hentai.org/g/"}${galleryId}`,
    ...overrides,
  };
}

let hitomiItems: DoujinSearchResult[] = [];
/** Every query the Hitomi lane was asked to search, in order. */
const hitomiQueries: string[] = [];
/** How many items each Hitomi lane request asked for, in order. */
const hitomiLimits: number[] = [];
/** Where each Hitomi lane request started, in order. */
const hitomiOffsets: number[] = [];
/** The sort each Hitomi lane request asked for, in order. */
const hitomiSorts: string[] = [];
let nhentaiItems: DoujinSearchResult[] = [];
/** Every query the nHentai lane sent, in order. */
const nhentaiQueries: string[] = [];
/** The sort each nHentai lane request asked for, in order. */
const nhentaiSorts: string[] = [];
let nhentaiFail = false;
/** When set, the nHentai lane waits for it: a provider slower than Hitomi. */
let nhentaiGate: Promise<void> | null = null;

hitomi.searchPage = async (
  query: string,
  offset: number,
  limit: number,
  sort = "default"
) => {
  hitomiQueries.push(query);
  hitomiLimits.push(limit);
  hitomiOffsets.push(offset);
  hitomiSorts.push(sort);
  return {
    items: hitomiItems.slice(offset, offset + limit),
    total: hitomiItems.length,
  };
};
const stubNhentaiSearchPage = async (
  query: string,
  offset: number,
  limit: number,
  sort = "default"
) => {
  nhentaiQueries.push(query);
  nhentaiSorts.push(sort);
  if (nhentaiGate) await nhentaiGate;
  if (nhentaiFail) throw new Error("upstream down");
  return {
    items: nhentaiItems.slice(offset, offset + limit),
    total: nhentaiItems.length,
  };
};
nhentai.searchPage = stubNhentaiSearchPage;
/** No upload date can be estimated unless a test says otherwise. */
const noEstimates = async () => new Map<string, number>();
nhentai.estimateUploadTimes = noEstimates;

const PRINCIPAL = "tester";
async function fresh(query: string): Promise<UnifiedSearchPage> {
  return runUnifiedSearch(
    { query, principal: PRINCIPAL },
    new AbortController().signal
  );
}

// ---------------- grouping ----------------

test("groups the same work across providers into one entry with both variants", async () => {
  hitomiItems = [
    item("hitomi", "100", {
      title: "Cute Sisters!",
      artists: ["Foo"],
      pageCount: 42,
    }),
    item("hitomi", "101"),
  ];
  nhentaiItems = [
    item("nhentai", "500", {
      title: "cute sisters",
      titleAlt: "姉妹の物語",
      groups: ["Sample Circle"],
      artists: ["foo"],
      language: "en",
      pageCount: 42,
    }),
  ];
  const page = await fresh("sister");

  assert.equal(
    page.items.length,
    2,
    "two unique works: grouped one + hitomi-only one"
  );
  const grouped = page.items.find((e) => e.variants.length === 2);
  assert.ok(grouped, "a two-variant group exists");
  const alternate = grouped.variants.find((v) => v.source === "nhentai");
  assert.equal(alternate?.titleAlt, "姉妹の物語");
  assert.deepEqual(alternate.groups, ["Sample Circle"]);
  assert.equal(
    grouped!.primary.source,
    "hitomi",
    "primary is the first-arriving source"
  );
  assert.deepEqual(grouped!.variants.map((v) => v.source).toSorted(), [
    "hitomi",
    "nhentai",
  ]);
  assert.equal(
    grouped!.variants.find((v) => v.source === "nhentai")!.providerPosition,
    1
  );
  assert.ok(page.loadedUniqueCount >= 2);
  // E-Hentai has no stored account: it reports not-configured, never a false success.
  const eh = page.providers.find((p) => p.source === "ehentai");
  assert.equal(eh?.status, "not-configured");
  assert.equal(eh?.retryable, false);
});

test("does not merge uncertain editions (different artist or unknown language)", async () => {
  hitomiItems = [
    item("hitomi", "200", {
      title: "Same Title",
      artists: ["Artist A"],
      pageCount: 10,
    }),
    item("hitomi", "201", {
      title: "same title",
      artists: ["Artist B"],
      pageCount: 10,
    }),
    item("hitomi", "202", {
      title: "Same Title",
      artists: ["Artist A"],
      pageCount: 10,
      language: undefined,
    }),
  ];
  nhentaiItems = [
    item("nhentai", "600", {
      title: "Same Title",
      artists: ["artist a"],
      language: "en",
      pageCount: 10,
    }),
  ];
  const page = await fresh("same title");

  // 200 (hitomi) and 600 (nhentai) match on normalized title+artist+language+pages.
  // 201 has a different first artist; 202 has an unknown language. Both stay separate.
  const grouped = page.items.find((e) => e.variants.length === 2);
  assert.ok(grouped, "the confident pair is grouped");
  assert.ok(
    page.items.some((e) => e.variants.some((v) => v.galleryId === "201"))
  );
  assert.ok(
    page.items.some((e) => e.variants.some((v) => v.galleryId === "202"))
  );
  assert.equal(page.items.length, 3);
});

/** The gallery ids on each card of a search over these rows, card by card. */
async function cardsOf(
  hitomiRows: DoujinSearchResult[],
  nhentaiRows: DoujinSearchResult[],
  ehentaiRows: DoujinSearchResult[] = []
): Promise<string[][]> {
  hitomiItems = hitomiRows;
  nhentaiItems = nhentaiRows;
  const originalChunk = ehentai.searchChunk;
  if (ehentaiRows.length) {
    saveEhentaiAccount({
      session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
      expectedRevision: getAccountRevision(),
    });
    ehentai.searchChunk = async () => ({
      items: ehentaiRows,
      nextCursor: null,
      exhausted: true,
    });
  }
  try {
    const page = await runUnifiedSearch(
      { query: "grouping", sort: "default", limit: 50, principal: PRINCIPAL },
      new AbortController().signal
    );
    return page.items.map((entry) =>
      entry.variants.map((variant) => variant.galleryId)
    );
  } finally {
    ehentai.searchChunk = originalChunk;
    if (ehentaiRows.length) removeEhentaiAccount(getAccountRevision());
  }
}

type Row = Partial<DoujinSearchResult>;
/** Whether a Hitomi and an nHentai row, alike but for these fields, share a card. */
async function share(hitomiRow: Row, nhentaiRow: Row): Promise<boolean> {
  const cards = await cardsOf(
    [item("hitomi", "h", hitomiRow)],
    [item("nhentai", "n", nhentaiRow)]
  );
  return cards.length === 1;
}

/** Each case: what it shows, the Hitomi row, the nHentai row, whether they share. */
type GroupingCase = [
  label: string,
  hitomiRow: Row,
  nhentaiRow: Row,
  shares: boolean,
];

const GROUPING_RULES: Record<string, GroupingCase[]> = {
  "labels a source wraps around the title": [
    [
      "event, circle, parody, language, translator and digital labels",
      { title: "Umi no Hanashi" },
      {
        title:
          "(C97) [Sample Circle (Artist A)] Umi no Hanashi (Touhou Project) [English] [Sample Scans] [Digital]",
      },
      true,
    ],
    [
      "an event other than Comiket",
      { title: "Umi no Hanashi" },
      {
        title:
          "(Reitaisai 14) [Sample Circle] Umi no Hanashi (Touhou Project) [English]",
      },
      true,
    ],
    [
      "a parody whose name has a number",
      { title: "Umi no Hanashi" },
      {
        title: "[Artist A] Umi no Hanashi (Persona 5) [English]",
        tags: ["persona 5"],
      },
      true,
    ],
    [
      "several parodies in one label",
      { title: "Umi no Hanashi" },
      {
        title: "[Artist A] Umi no Hanashi (Persona 4, Persona 5) [English]",
        tags: ["persona 4", "persona 5"],
      },
      true,
    ],
    [
      "an event behind the title",
      { title: "Umi no Hanashi" },
      { title: "[Artist A] Umi no Hanashi (C97) [English]" },
      true,
    ],
    [
      "a pipe inside a label two works share",
      { title: "Yama no Kaze (Hero School | School of Heroes)" },
      { title: "Umi no Hanashi (Hero School | School of Heroes) [English]" },
      false,
    ],
    [
      "another work's name",
      { title: "Yama no Hanashi" },
      { title: "(C97) [Sample Circle] Umi no Hanashi [English]" },
      false,
    ],
    [
      "a very short name",
      { title: "Um" },
      { title: "[Artist A] Um [English]" },
      false,
    ],
  ],
  "bilingual and alternate titles": [
    [
      "the Japanese side alone",
      { title: "Umi no Hanashi" },
      {
        title:
          "[Artist A] Umi no Hanashi | A Story of the Sea [English] [Sample Scans]",
      },
      true,
    ],
    [
      "the English side alone",
      { title: "A Story of the Sea" },
      {
        title:
          "[Artist A] Umi no Hanashi (Touhou Project) | A Story of the Sea [English]",
      },
      true,
    ],
    [
      "an alternate title",
      { title: "海の話" },
      {
        title: "[Artist A] Umi no Hanashi [English]",
        titleAlt: "(C97) [作者] 海の話 (東方Project) [英訳]",
      },
      true,
    ],
    [
      "neither side",
      { title: "A Story of the Hills" },
      { title: "[Artist A] Umi no Hanashi | A Story of the Sea [English]" },
      false,
    ],
  ],
  credits: [
    [
      "a shared artist listed second",
      { artists: ["Artist B", "Artist C"] },
      { artists: ["Artist A", "Artist B"] },
      true,
    ],
    [
      "a circle matching an artist",
      { artists: ["Sample Circle"] },
      { artists: ["Artist A"], groups: ["sample circle"] },
      true,
    ],
    [
      "a circle with no artist named",
      { artists: [], groups: ["Sample Circle"] },
      { artists: ["Artist A"], groups: ["Sample Circle"] },
      true,
    ],
    [
      "no credit in common",
      { artists: ["Artist B"], groups: ["Circle B"] },
      { artists: ["Artist A"], groups: ["Circle A"] },
      false,
    ],
    ["no credit at all", { artists: [] }, { artists: [] }, false],
  ],
  "language and page count": [
    ["a language code and its name", { language: "en" }, {}, true],
    ["another language", { language: "japanese" }, {}, false],
    ["no language", { language: undefined }, { language: undefined }, false],
    ["another page count", { pageCount: 41 }, {}, false],
    [
      "no page count",
      { pageCount: undefined },
      { pageCount: undefined },
      false,
    ],
  ],
  editions: [
    [
      "uncensored by title and by tag",
      { tags: ["uncensored"] },
      { title: "Title h [English] [Decensored]" },
      true,
    ],
    ["uncensored and unmarked", { tags: ["uncensored"] }, {}, false],
    [
      "uncensored and censored",
      { title: "Title h (Uncensored)" },
      { title: "Title h [Censored]" },
      false,
    ],
    [
      "colour by title and by tag",
      { tags: ["full color"] },
      { title: "Title h [English] [Colorized]" },
      true,
    ],
    [
      "uncensored by a Japanese label",
      { title: "Title h", tags: ["uncensored"] },
      { title: "Title h [無修正]" },
      true,
    ],
    [
      "uncensored by a Chinese label and unmarked",
      {},
      { title: "Title h [无修正]" },
      false,
    ],
    ["a textless copy", {}, { title: "Title h (Textless) [English]" }, false],
    ["colour and unmarked", {}, { title: "Title h [Full Color]" }, false],
    ["colour by tag alone and unmarked", { tags: ["full color"] }, {}, false],
  ],
  "parts of a series": [
    [
      "the same chapter",
      { title: "Title h Ch. 2" },
      { title: "[Artist A] Title h Ch. 2 (Touhou Project) [English]" },
      true,
    ],
    ["a sequel", { title: "Title h" }, { title: "Title h 2 [English]" }, false],
    ["a chapter label", {}, { title: "Title h [Chapter 2] [English]" }, false],
    [
      "a leading part label",
      {},
      { title: "[Part 2] Title h [English]" },
      false,
    ],
    ["a volume half", {}, { title: "Title h (Zenpen) [English]" }, false],
    ["an extra", {}, { title: "Title h [Omake] [English]" }, false],
    [
      "chapters numbered on one side only of a bilingual title",
      { title: "Umi no Hanashi | A Story of the Sea Ch. 1" },
      { title: "Umi no Hanashi | A Story of the Sea Ch. 2 [English]" },
      false,
    ],
    [
      "chapters of one volume",
      { title: "Umi no Hanashi | Sea Story Vol. 1 Ch. 2" },
      { title: "Umi no Hanashi | Sea Story Vol. 1 Ch. 3 [English]" },
      false,
    ],
    [
      "a sequel numbered on one side only of a bilingual title",
      { title: "Umi no Hanashi | Sea Story" },
      { title: "Umi no Hanashi 2 | Sea Story [English]" },
      false,
    ],
    [
      "a part each side names in its own way",
      { title: "Sea Story Part 2" },
      { title: "Umi no Hanashi Kouhen | Sea Story Part 2 [English]" },
      true,
    ],
    [
      "different works whose English side is only a part",
      { title: "Yama no Hanashi | Part 2" },
      { title: "Umi no Hanashi | Part 2 [English]" },
      false,
    ],
    [
      "chapters under one alternate title",
      { title: "Title h Part 1", titleAlt: "海の話" },
      { title: "Title h Part 2", titleAlt: "海の話" },
      false,
    ],
  ],
  translators: [
    [
      "the same translator",
      { title: "Title h [Sample Scans]" },
      { title: "Title h [English] [sample scans] [Digital]" },
      true,
    ],
    [
      "a translator whose name has a number",
      {},
      { title: "[Artist A] Title h [English] [4samples]" },
      true,
    ],
    [
      "one of two translators in common",
      { title: "Title h [Other Group] [Sample Scans]" },
      { title: "Title h [English] [Sample Scans]" },
      true,
    ],
    [
      "different translators",
      { title: "Title h [Other Group]" },
      { title: "Title h [English] [Sample Scans]" },
      false,
    ],
    [
      "different translators behind a language label in its own script",
      { title: "Title h [Thai ภาษาไทย] [Other Group]", language: "thai" },
      { title: "Title h [Thai ภาษาไทย] [Sample Scans]", language: "thai" },
      false,
    ],
    [
      "a regional language label",
      { title: "Title h [Sample Scans]", language: "portuguese" },
      { title: "Title h [Portuguese-BR]", language: "portuguese" },
      true,
    ],
    [
      "a language label is no translator",
      { title: "Title h [English] [Sample Scans]" },
      { titleAlt: "Title h [英訳] [DL版]" },
      true,
    ],
  ],
};

for (const [rule, cases] of Object.entries(GROUPING_RULES)) {
  test(`grouping across sources: ${rule}`, async () => {
    for (const [label, hitomiRow, nhentaiRow, shares] of cases)
      assert.equal(
        await share(
          { title: "Title h", ...hitomiRow },
          { title: "Title h", ...nhentaiRow }
        ),
        shares,
        label
      );
  });
}

test("a copy naming no translator never bridges two that conflict, in any arrival order", async () => {
  const copies = {
    a: "Umi no Hanashi [English] [Sample Scans]",
    b: "Umi no Hanashi [English] [Other Group]",
    plain: "Umi no Hanashi",
  };
  const arrive = (order: (keyof typeof copies)[]) =>
    cardsOf(
      [],
      order.map((id) => item("nhentai", id, { title: copies[id] }))
    );
  assert.deepEqual(await arrive(["a", "b", "plain"]), [["a", "plain"], ["b"]]);
  assert.deepEqual(await arrive(["b", "a", "plain"]), [["b", "plain"], ["a"]]);
  assert.deepEqual(await arrive(["a", "plain", "b"]), [["a", "plain"], ["b"]]);
  assert.deepEqual(await arrive(["b", "plain", "a"]), [["b", "plain"], ["a"]]);
  assert.deepEqual(await arrive(["plain", "a", "b"]), [["plain", "a"], ["b"]]);
  assert.deepEqual(await arrive(["plain", "b", "a"]), [["plain", "b"], ["a"]]);
});

test("one card lists a work found on Hitomi, nHentai and E-Hentai under their own titles", async () => {
  const cards = await cardsOf(
    [item("hitomi", "h", { title: "Umi no Hanashi", artists: ["artist a"] })],
    [
      item("nhentai", "n", {
        title:
          "(C97) [Sample Circle (Artist A)] Umi no Hanashi | A Story of the Sea (Touhou Project) [English] [Sample Scans]",
        titleAlt: "(C97) [作者] 海の話 (東方Project) [英訳]",
      }),
    ],
    [
      item("ehentai", "1-abcdef0123", {
        title:
          "(C97) [Sample Circle (Artist A)] Umi no Hanashi | A Story of the Sea (Touhou Project) [English] [Sample Scans]",
        titleAlt: "(C97) [作者] 海の話 (東方Project) [英訳]",
        groups: ["sample circle"],
      }),
    ]
  );
  assert.deepEqual(cards, [["h", "n", "1-abcdef0123"]]);
});

// ---------------- pagination & cursors ----------------

test("groups author credits with Hitomi titles while keeping metadata and editions distinct", async () => {
  const title = "A Bodyguard Without Protection -- Bodyguard ha Mamorenai";
  hitomiItems = [item("hitomi", "mm-hitomi", { title, artists: ["mmchair"] })];
  nhentaiItems = [
    item("nhentai", "mm-nhentai", {
      title: `[MM] ${title} [English]`,
      artists: ["mmchair"],
    }),
    item("nhentai", "mm-other-artist", {
      title: `[MM] ${title}`,
      artists: ["another artist"],
    }),
    item("nhentai", "mm-other-language", {
      title: `[MM] ${title}`,
      artists: ["mmchair"],
      language: "japanese",
    }),
    item("nhentai", "mm-other-pages", {
      title: `[MM] ${title}`,
      artists: ["mmchair"],
      pageCount: 43,
    }),
    item("nhentai", "mm-uncensored", {
      title: `[MM] ${title} [Uncensored]`,
      artists: ["mmchair"],
    }),
    item("nhentai", "mm-censored", {
      title: `[MM] ${title} [Censored]`,
      artists: ["mmchair"],
    }),
  ];
  const page = await fresh("artist:mmchair");
  const grouped = page.items.find((entry) =>
    entry.variants.some((variant) => variant.galleryId === "mm-hitomi")
  )!;
  assert.deepEqual(
    grouped.variants.map((variant) => variant.galleryId),
    ["mm-hitomi", "mm-nhentai"]
  );
  assert.deepEqual(
    grouped.variants.map((variant) => variant.title),
    [title, `[MM] ${title} [English]`]
  );
  assert.equal(page.totalUnique, 6);
});

test("groups arbitrary aliases and circle/artist credits across all three sources without an artist query", async () => {
  const originalChunk = ehentai.searchChunk;
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  const title =
    "Saten-san, Iroiro Eizou Soushuuhen | Saten-san; Video Collection";
  const artist = ["shimanto shisakugata"];
  hitomiItems = [
    item("hitomi", "circle-hitomi", {
      title: `${title} (decensored)`,
      artists: artist,
    }),
  ];
  nhentaiItems = [
    item("nhentai", "circle-nhentai", {
      title: `[An Unrelated Longer Alias] ${title} [Uncensored]`,
      artists: artist,
    }),
  ];
  const ehTitle = `[40010 1-GO (Shimanto Shisakugata)] ${title} [English] [Decensored]`;
  ehentai.searchChunk = async () => ({
    items: [
      item("ehentai", "12345-abcdef012345", {
        title: ehTitle,
        artists: artist,
      }),
      item("ehentai", "12346-abcdef012345", {
        title: ehTitle.replace(" [Decensored]", ""),
        artists: artist,
      }),
      item("ehentai", "12347-abcdef012345", {
        title: ehTitle.replace("[Decensored]", "[Censored]"),
        artists: artist,
      }),
    ],
    nextCursor: null,
    exhausted: true,
  });
  try {
    const page = await fresh("Saten-san");
    const grouped = page.items.find((entry) =>
      entry.variants.some((variant) => variant.galleryId === "circle-hitomi")
    )!;
    assert.deepEqual(
      grouped.variants.map((variant) => variant.source),
      ["hitomi", "nhentai", "ehentai"]
    );
    assert.equal(
      grouped.variants.find((variant) => variant.source === "ehentai")!.title,
      ehTitle
    );
    assert.equal(
      page.totalUnique,
      3,
      "unmarked and censored releases stay separate from the uncensored group"
    );
  } finally {
    ehentai.searchChunk = originalChunk;
    removeEhentaiAccount(getAccountRevision());
  }
});

test("title cleanup preserves separate unmarked, censored, and uncensored edition groups", async () => {
  hitomiItems = [
    item("hitomi", "title-normal", {
      title: "(C103) [Artist A] A Sample Story [English] [Digital]",
    }),
  ];
  nhentaiItems = [
    item("nhentai", "title-unmarked", { title: "A Sample Story" }),
    item("nhentai", "title-uncensored", {
      title: "A Sample Story [Uncensored]",
    }),
    item("nhentai", "title-decensored", {
      title: "A Sample Story (Decensored)",
    }),
    item("nhentai", "title-censored", { title: "A Sample Story [Censored]" }),
    item("nhentai", "title-color", { title: "A Sample Story [Full Color]" }),
    item("nhentai", "title-chapter", { title: "A Sample Story [Chapter 2]" }),
    item("nhentai", "title-pages", {
      title: "A Sample Story [Uncensored]",
      pageCount: 43,
    }),
    item("nhentai", "title-language", {
      title: "A Sample Story [Uncensored]",
      language: "japanese",
    }),
  ];
  const page = await fresh("sample story");
  const group = page.items.find((entry) =>
    entry.variants.some((variant) => variant.galleryId === "title-uncensored")
  )!;
  assert.ok(group);
  assert.deepEqual(
    group.variants.map((variant) => variant.title),
    ["A Sample Story [Uncensored]", "A Sample Story (Decensored)"]
  );
  const unmarked = page.items.find((entry) =>
    entry.variants.some((variant) => variant.galleryId === "title-normal")
  )!;
  assert.deepEqual(
    unmarked.variants.map((variant) => variant.galleryId),
    ["title-normal", "title-unmarked"]
  );
  const censored = page.items.find((entry) =>
    entry.variants.some((variant) => variant.galleryId === "title-censored")
  )!;
  assert.equal(censored.variants.length, 1);
  assert.equal(page.items.length, 7);
  assert.equal(page.totalUnique, 7);
});

test("pages through results without duplicates and reports the exact total", async () => {
  hitomiItems = Array.from({ length: 30 }, (_, i) =>
    item("hitomi", String(100 + i))
  );
  nhentaiItems = [item("nhentai", "700")];

  const first = await fresh("catalog");
  assert.equal(first.items.length, 25, "the page limit bounds unique entries");
  assert.ok(
    first.items.some((e) => e.variants.some((v) => v.source === "nhentai")),
    "nhentai result interleaves on the first page"
  );
  assert.ok(first.hasMore);
  assert.ok(first.nextCursor);

  const all: UnifiedSearchPage["items"] = [...first.items];
  let cursor = first.nextCursor!;
  let lastPage: UnifiedSearchPage | null = null;
  let guard = 0;
  while (cursor && guard++ < 10) {
    lastPage = await runUnifiedSearch(
      { cursor, principal: PRINCIPAL },
      new AbortController().signal
    );
    all.push(...lastPage.items);
    cursor = lastPage.nextCursor ?? "";
  }
  assert.ok(lastPage, "a final page must be reached");
  assert.equal(lastPage.hasMore, false);
  assert.equal(lastPage.totalUnique, 31);
  assert.equal(all.length, 31, "every unique entry is delivered exactly once");

  const seen = new Set<string>();
  for (const entry of all) {
    for (const v of entry.variants) seen.add(`${v.source}:${v.galleryId}`);
  }
  assert.equal(seen.size, 31, "no duplicate variants across pages");
});

test("repeating the last cursor replays the same response; older cursors are stale", async () => {
  hitomiItems = Array.from({ length: 60 }, (_, i) =>
    item("hitomi", String(300 + i))
  );
  nhentaiItems = [];

  const first = await fresh("replay");
  const replayed = await runUnifiedSearch(
    { cursor: first.nextCursor!, principal: PRINCIPAL },
    new AbortController().signal
  );
  const second = await runUnifiedSearch(
    { cursor: replayed.nextCursor!, principal: PRINCIPAL },
    new AbortController().signal
  );
  // The replay produced the "second" page; asking for it again must return the
  // identical response, not skip ahead.
  const replayAgain = await runUnifiedSearch(
    { cursor: replayed.nextCursor!, principal: PRINCIPAL },
    new AbortController().signal
  );
  assert.deepEqual(replayAgain.items, second.items);
  assert.equal(replayAgain.hasMore, second.hasMore);

  // The cursor that produced `first` is now stale (a newer cursor was served).
  await assert.rejects(
    runUnifiedSearch(
      { cursor: first.nextCursor!, principal: PRINCIPAL },
      new AbortController().signal
    ),
    (e: unknown) => e instanceof UnifiedSessionError && e.kind === "stale"
  );
  // A cursor that was never issued is expired.
  await assert.rejects(
    runUnifiedSearch(
      { cursor: "never-issued", principal: PRINCIPAL },
      new AbortController().signal
    ),
    (e: unknown) => e instanceof UnifiedSessionError && e.kind === "expired"
  );
});

// ---------------- partial failure & scoped retry ----------------

test("one failed lane does not erase the others; a scoped retry adds its results", async () => {
  hitomiItems = Array.from({ length: 30 }, (_, i) =>
    item("hitomi", String(800 + i))
  );
  nhentaiItems = [item("nhentai", "850")];
  nhentaiFail = true;

  const first = await fresh("partial");
  assert.equal(
    first.items.length,
    25,
    "the hitomi page survives the nhentai outage"
  );
  const nh = first.providers.find((p) => p.source === "nhentai");
  assert.equal(nh?.status, "failed");
  assert.equal(nh?.retryable, true);
  assert.ok(nh?.message);
  // Only lanes that ran can be watched, each with its own provider-native query.
  assert.equal(
    first.providers.find((p) => p.source === "hitomi")?.watchQuery,
    "partial"
  );
  assert.equal(
    nh?.watchQuery,
    undefined,
    "a failed lane offers nothing to watch"
  );
  const eh = first.providers.find((p) => p.source === "ehentai");
  assert.equal(eh?.status, "not-configured");
  assert.equal(
    eh?.watchQuery,
    undefined,
    "an E-Hentai lane that couldn't run without an account offers nothing to watch"
  );

  nhentaiFail = false;
  const retried = await runUnifiedSearch(
    { cursor: first.nextCursor!, retry: "nhentai", principal: PRINCIPAL },
    new AbortController().signal
  );
  assert.equal(
    retried.items.length,
    1,
    "a scoped retry delivers only the retried lane"
  );
  assert.ok(
    retried.items.some((e) => e.variants.some((v) => v.source === "nhentai")),
    "retry delivered the nhentai result"
  );
  // One item against a total of one: the lane now reports complete.
  assert.equal(
    retried.providers.find((p) => p.source === "nhentai")?.status,
    "exhausted"
  );
  // The single retry budget is enforced: the chip no longer offers it.
  assert.equal(
    retried.providers.find((p) => p.source === "nhentai")?.retryable,
    false
  );
  assert.equal(
    retried.providers.find((p) => p.source === "nhentai")?.watchQuery,
    "partial",
    "a recovered lane becomes watchable"
  );

  // The other lanes keep their pending state: the next continuation delivers
  // the remaining hitomi items, and the exact unique total counts all lanes.
  const continued = await runUnifiedSearch(
    { cursor: retried.nextCursor!, principal: PRINCIPAL },
    new AbortController().signal
  );
  assert.equal(
    continued.items.length,
    5,
    "the continuation delivers the remaining hitomi items"
  );
  assert.ok(
    continued.items.every((e) => e.variants.every((v) => v.source === "hitomi"))
  );
  assert.equal(continued.hasMore, false);
  assert.equal(continued.totalUnique, 31);
});

// ---------------- session invalidation ----------------

test("a downloader-settings change immediately invalidates the session", async () => {
  hitomiItems = Array.from({ length: 40 }, (_, i) =>
    item("hitomi", String(1000 + i))
  );
  nhentaiItems = [];
  const first = await fresh("invalidated");
  assert.ok(first.nextCursor, "a continuation must exist to invalidate");
  const before = getDownloaderSettings();
  setDownloaderSettings({ ...before, nhentaiBannedTags: ["new-ban"] });
  await assert.rejects(
    runUnifiedSearch(
      { cursor: first.nextCursor!, principal: PRINCIPAL },
      new AbortController().signal
    ),
    (e: unknown) => e instanceof UnifiedSessionError && e.kind === "invalidated"
  );
  setDownloaderSettings(before); // restore for later tests
});

test("an E-Hentai account save invalidates the session", async () => {
  hitomiItems = Array.from({ length: 40 }, (_, i) =>
    item("hitomi", String(1100 + i))
  );
  nhentaiItems = [];
  const first = await fresh("account-cutover");
  assert.ok(first.nextCursor, "a continuation must exist to invalidate");
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  try {
    await assert.rejects(
      runUnifiedSearch(
        { cursor: first.nextCursor!, principal: PRINCIPAL },
        new AbortController().signal
      ),
      (e: unknown) =>
        e instanceof UnifiedSessionError && e.kind === "invalidated"
    );
  } finally {
    removeEhentaiAccount(getAccountRevision());
  }
});

// ---------------- query classification ----------------

test("bare numeric IDs are rejected as ambiguous", async () => {
  await assert.rejects(
    fresh("12345"),
    (e: unknown) =>
      e instanceof UnifiedQueryError && /ambiguous/i.test(e.message)
  );
});

test("a recognized E-Hentai URL resolves on the owning provider only", async () => {
  const realGetGallery = ehentai.getGallery;
  ehentai.getGallery = async () => ({
    source: "ehentai" as const,
    galleryId: "11111-abcdef012345",
    title: "URL Resolved",
    language: "english",
    tags: [],
    artists: ["Foo"],
    pageCount: 10,
    url: "https://e-hentai.org/g/11111/abcdef012345/",
    site: "e-hentai" as const,
    pages: [] as string[],
  });
  try {
    const page = await fresh("https://e-hentai.org/g/11111/abcdef012345/");
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].variants[0].source, "ehentai");
    assert.equal(page.totalUnique, 1);
    assert.ok(
      page.providers.every((p) =>
        p.source === "ehentai"
          ? p.status === "exhausted"
          : p.status === "not-applicable"
      )
    );
  } finally {
    ehentai.getGallery = realGetGallery;
  }
});

test("a pasted Hitomi title-slug link opens that gallery instead of a keyword search", async () => {
  const realGetGallery = hitomi.getGallery;
  const looked: string[] = [];
  hitomi.getGallery = async (idOrUrl: string) => {
    looked.push(idOrUrl);
    return {
      ...item("hitomi", "123456", { title: "Slug Resolved" }),
      pages: [],
    };
  };
  hitomiItems = [item("hitomi", "999", { title: "Keyword hit" })];
  try {
    const link = "https://hitomi.la/doujinshi/some-title-123456.html";
    const page = await fresh(link);
    assert.deepEqual(looked, [link]);
    assert.deepEqual(
      page.items.map((entry) => entry.primary.title),
      ["Slug Resolved"]
    );
    assert.ok(
      page.providers.every((p) =>
        p.source === "hitomi"
          ? p.status === "exhausted"
          : p.status === "not-applicable"
      )
    );
  } finally {
    hitomi.getGallery = realGetGallery;
    hitomiItems = [];
  }
});

test("the All sources route resolves a pasted Hitomi title-slug link to that gallery", async () => {
  const realGetGallery = hitomi.getGallery;
  const looked: string[] = [];
  hitomi.getGallery = async (idOrUrl: string) => {
    looked.push(idOrUrl);
    return {
      ...item("hitomi", "654321", { title: "Route Slug Resolved" }),
      pages: [],
    };
  };
  hitomiItems = [item("hitomi", "998", { title: "Keyword hit" })];
  nhentaiItems = [item("nhentai", "997", { title: "Keyword hit" })];
  try {
    const { api } = await import("../src/routes/api/doujin.js");
    const link = "https://hitomi.la/doujinshi/route-title-654321.html";
    const res = await api.request("/doujin/search/unified", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: link }),
    });
    assert.equal(res.status, 200);
    const page = (await res.json()) as UnifiedSearchPage;
    assert.deepEqual(looked, [link]);
    assert.deepEqual(
      page.items.map((entry) => [
        entry.primary.source,
        entry.primary.galleryId,
        entry.primary.title,
      ]),
      [["hitomi", "654321", "Route Slug Resolved"]]
    );
  } finally {
    hitomi.getGallery = realGetGallery;
    hitomiItems = [];
    nhentaiItems = [];
  }
});

test("a language EH does not know leaves the EH lane unsupported without failing the search", async () => {
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  try {
    hitomiItems = [item("hitomi", "950")];
    nhentaiItems = [];
    const page = await fresh("language:mongolian");
    const eh = page.providers.find((p) => p.source === "ehentai");
    assert.equal(eh?.status, "unsupported-query");
    assert.ok(page.items.length >= 1, "other lanes still deliver results");
  } finally {
    removeEhentaiAccount(getAccountRevision());
  }
});

// ---------------- nHentai lane translation ----------------

for (const { query, expected } of [
  {
    query: 'artist:"shindol" language:japanese',
    expected: 'artist:"shindol" language:"japanese"',
  },
  { query: "sample -language:chinese", expected: '-language:"chinese" sample' },
  { query: "sample language:all", expected: "language:all sample" },
  { query: 'sample -"full color"', expected: '-"full color" sample' },
  // The same text a suggested follow saves for an nHentai artist.
  { query: 'artist:"Kirin Kakeru"', expected: 'artist:"Kirin Kakeru"' },
]) {
  test(`the nHentai lane searches and watches ${query} in nHentai's syntax`, async () => {
    hitomiItems = [];
    nhentaiItems = [item("nhentai", "nh-lane")];
    nhentaiQueries.length = 0;
    const page = await fresh(query);
    assert.deepEqual([...new Set(nhentaiQueries)], [expected]);
    assert.equal(
      page.providers.find((p) => p.source === "nhentai")?.watchQuery,
      expected
    );
  });
}

test("All sources language:all reaches nHentai with no language term", async () => {
  const { nhentaiRateLimits } = await import("../src/downloader/nhentai.js");
  const { DEFAULT_DOWNLOADER } = await import("../src/services/settings.js");
  const before = getDownloaderSettings();
  const realFetch = globalThis.fetch;
  const intervals = structuredClone({
    intervalMs: nhentaiRateLimits.intervalMs,
    anonIntervalMs: nhentaiRateLimits.anonIntervalMs,
    minAnyGapMs: nhentaiRateLimits.minAnyGapMs,
  });
  const searched: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/api/v2/search")) {
      searched.push(url.searchParams.get("query") ?? "");
      return Response.json({ result: [], num_pages: 0, total: 0 });
    }
    return Response.json({
      image_servers: ["https://i1.nhentai.net"],
      thumb_servers: ["https://t1.nhentai.net"],
    });
  }) as typeof fetch;
  for (const cls of Object.keys(nhentaiRateLimits.intervalMs) as Array<
    keyof typeof nhentaiRateLimits.intervalMs
  >) {
    nhentaiRateLimits.intervalMs[cls] = 0;
    nhentaiRateLimits.anonIntervalMs[cls] = 0;
  }
  nhentaiRateLimits.minAnyGapMs = 0;
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, nhentaiBannedTags: [] });
  nhentai.searchPage = realNhentaiSearchPage;
  hitomiItems = [];
  try {
    await fresh("sample language:all");
  } finally {
    nhentai.searchPage = stubNhentaiSearchPage;
    globalThis.fetch = realFetch;
    Object.assign(nhentaiRateLimits.intervalMs, intervals.intervalMs);
    Object.assign(nhentaiRateLimits.anonIntervalMs, intervals.anonIntervalMs);
    nhentaiRateLimits.minAnyGapMs = intervals.minAnyGapMs;
    setDownloaderSettings(before);
  }
  assert.deepEqual(searched, ["sample"]);
});

test("All sources -language:all leaves the nHentai lane unsupported instead of dropping it", async () => {
  hitomiItems = [item("hitomi", "nh-all-excluded")];
  nhentaiQueries.length = 0;
  const page = await fresh("sample -language:all");
  const nh = page.providers.find((p) => p.source === "nhentai");
  assert.equal(nh?.status, "unsupported-query");
  assert.deepEqual(nhentaiQueries, []);
});

// ---------------- Hitomi lane translation ----------------

async function hitomiLane(query: string) {
  hitomiItems = [item("hitomi", "960")];
  nhentaiItems = [item("nhentai", "961")];
  hitomiQueries.length = 0;
  const page = await fresh(query);
  return {
    page,
    lane: page.providers.find((p) => p.source === "hitomi"),
    queries: [...hitomiQueries],
  };
}

test("a parody filter searches Hitomi's series namespace", async () => {
  const { lane, queries } = await hitomiLane('parody:"touhou project"');
  assert.equal(lane?.status, "exhausted", "the lane ran to its end");
  assert.deepEqual(queries, ["series:touhou_project"]);
  assert.equal(lane?.watchQuery, "series:touhou_project");
});

test("a parody exclusion excludes that series on Hitomi", async () => {
  const { lane, queries } = await hitomiLane('sample -parody:"touhou project"');
  assert.equal(lane?.status, "exhausted");
  assert.deepEqual(queries, ["-series:touhou_project sample"]);
  assert.equal(lane?.watchQuery, "-series:touhou_project sample");
});

for (const { query, expected } of [
  { query: "trick or treat", expected: "trick treat" },
  { query: "Trick OR! treat", expected: "Trick treat" },
  { query: "love live!", expected: "love live" },
  { query: "~what, me?~", expected: "what me" },
  { query: "K-ON!", expected: "K-ON" },
  { query: "sample -live!", expected: "-live sample" },
  { query: "sample -!!!", expected: "sample" },
  { query: "sample -or", expected: "-or sample" },
  { query: "love live ♥", expected: "love live" },
  { query: '"trick or treat"', expected: "trick treat" },
  { query: 'language:japanese "k-on!"', expected: "language:japanese k on" },
  // Nothing was dropped, so an exclusion on its own still runs.
  { query: '-"full color"', expected: "language:english" },
  { query: "Re:Zero", expected: "Re Zero" },
  { query: '"Ｆｕｌｌ color"', expected: "Full color" },
  // Alone, a number would open the gallery with that ID.
  { query: "300!", expected: "300 language:english" },
  { query: '"2023"', expected: "2023 language:english" },
  { query: "1984 or", expected: "1984 language:english" },
]) {
  test(`Hitomi searches the words of ${query}`, async () => {
    const { lane, queries } = await hitomiLane(query);
    assert.deepEqual([...new Set(queries)], [expected]);
    assert.equal(lane?.status, "exhausted");
  });
}

test("the word or and title punctuation stay in the other sources' queries", async () => {
  nhentaiQueries.length = 0;
  await hitomiLane("trick or treat!");
  assert.deepEqual(nhentaiQueries, ["trick or treat!"]);
});

for (const query of [
  "or",
  "!!!",
  '"?!"',
  '"or"',
  "-!!!",
  "or -loli",
  "language:japanese or",
]) {
  test(`Hitomi says it can't search ${query} instead of listing everything`, async () => {
    const { page, lane, queries } = await hitomiLane(query);
    assert.equal(lane?.status, "unsupported-query");
    assert.match(lane?.message ?? "", /only punctuation or the word “or”/);
    assert.equal(lane?.watchQuery, undefined);
    assert.deepEqual(queries, []);
    assert.equal(
      page.providers.find((p) => p.source === "nhentai")?.status,
      "exhausted"
    );
  });
}

// ---------------- phrases on Hitomi ----------------

/** Search `query` over the given Hitomi galleries alone. */
async function hitomiSearch(
  query: string,
  galleries: DoujinSearchResult[],
  sort: UnifiedSort = "default"
) {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = galleries;
  nhentaiItems = [];
  hitomiQueries.length = 0;
  hitomiOffsets.length = 0;
  hitomiLimits.length = 0;
  const page = await runUnifiedSearch(
    { query, sort, principal: PRINCIPAL },
    new AbortController().signal
  );
  return {
    page,
    found: page.items.map((entry) => entry.primary.galleryId),
    lane: page.providers.find((p) => p.source === "hitomi"),
    queries: [...hitomiQueries],
  };
}

test("a colon title searches Hitomi for its words and keeps the galleries that contain it", async () => {
  const { found, lane, queries } = await hitomiSearch("Ne:Mura", [
    item("hitomi", "in-title", { title: "NE:MURA After Story" }),
    item("hitomi", "in-parody", { parodies: ["ne mura no natsuyasumi"] }),
    item("hitomi", "apart", { title: "Mura Diary, Ne Edition" }),
    item("hitomi", "longer-word", { title: "Ne Murasaki" }),
  ]);
  assert.deepEqual(queries, ["Ne Mura"]);
  assert.deepEqual(found, ["in-title", "in-parody"]);
  assert.equal(lane?.status, "exhausted");
  assert.equal(lane?.message, undefined);
});

test("a quoted phrase is looked for in each title, tag and name on its own", async () => {
  const galleries = [
    item("hitomi", "title", { title: "Sample ［Full－Color］" }),
    item("hitomi", "title-alt", { titleAlt: "Full Color" }),
    item("hitomi", "tag", { tags: ["glasses", "full color"] }),
    item("hitomi", "parody", { parodies: ["full color"] }),
    item("hitomi", "character", { characters: ["full color"] }),
    item("hitomi", "artist", { artists: ["Full Color"] }),
    item("hitomi", "circle", { groups: ["full color"] }),
    item("hitomi", "uncut", { searchText: ["full color"] }),
    item("hitomi", "split-tags", { tags: ["full", "color"] }),
    item("hitomi", "split-fields", { title: "Full", tags: ["color"] }),
    item("hitomi", "reversed", { title: "Color, full" }),
  ];
  const { found, queries } = await hitomiSearch('"full color"', galleries);
  assert.deepEqual(queries, ["full color"]);
  assert.deepEqual(found, [
    "title",
    "title-alt",
    "tag",
    "parody",
    "character",
    "artist",
    "circle",
    "uncut",
  ]);
});

test("a phrase exclusion leaves out the Hitomi galleries that contain it", async () => {
  const { found, queries } = await hitomiSearch('sample -"full color"', [
    item("hitomi", "coloured", { tags: ["full color"] }),
    item("hitomi", "plain", { tags: ["full", "color"] }),
  ]);
  assert.deepEqual(queries, ["sample"]);
  assert.deepEqual(found, ["plain"]);
});

test("a quoted exclusion is a phrase even when punctuation joins its words", async () => {
  const { found, lane, queries } = await hitomiSearch('sample -"full-color"', [
    item("hitomi", "coloured", { tags: ["full color"] }),
    item("hitomi", "plain"),
  ]);
  assert.deepEqual(queries, ["sample"]);
  assert.deepEqual(found, ["plain"]);
  assert.equal(lane?.watchQuery, undefined);
  assert.equal(nhentaiQueries.at(-1), '-"full-color" sample');
});

test("every phrase of a query is checked", async () => {
  const { found } = await hitomiSearch('"red moon" "full color" -"part two"', [
    item("hitomi", "both", { title: "Red Moon", tags: ["full color"] }),
    item("hitomi", "one", { title: "Red Moon" }),
    item("hitomi", "excluded", {
      title: "Red Moon Part Two",
      tags: ["full color"],
    }),
  ]);
  assert.deepEqual(found, ["both"]);
});

for (const query of ['"full color"', 'sample -"full color"', "Re:Zero"]) {
  test(`Hitomi offers no Follow for ${query}, and nHentai still does`, async () => {
    const { page, lane } = await hitomiLane(query);
    assert.equal(lane?.status, "exhausted");
    assert.equal(lane.watchQuery, undefined);
    assert.ok(page.providers.find((p) => p.source === "nhentai")?.watchQuery);
  });
}

/** `count` Hitomi word matches, of which only those at `matching` have the phrase. */
const wordMatches = (count: number, matching: number[]) =>
  Array.from({ length: count }, (_, i) =>
    item("hitomi", `w${i}`, {
      artists: [`Artist ${i}`],
      title: matching.includes(i) ? `Red Moon ${i}` : `Moon, Red ${i}`,
    })
  );

const nextPage = (page: UnifiedSearchPage) => {
  assert.ok(page.nextCursor);
  return runUnifiedSearch(
    { cursor: page.nextCursor, principal: PRINCIPAL },
    new AbortController().signal
  );
};

for (const sort of ["default", "popular-week"] as const) {
  test(`a rare phrase checks at most 100 Hitomi candidates a chunk, and Load more carries on from the last one (${sort})`, async () => {
    const { page, found, lane } = await hitomiSearch(
      '"red moon"',
      wordMatches(460, [30, 130, 299, 300, 459]),
      sort
    );
    assert.deepEqual(found, ["w30", "w130", "w299"]);
    assert.equal(lane?.status, "success");
    assert.equal(page.hasMore, true);
    assert.equal(page.totalUnique, undefined);
    assert.equal(
      Math.max(...hitomiOffsets) + hitomiLimits.at(-1)!,
      300,
      "a page checks its first chunk and two extra ones"
    );

    const rest = await nextPage(page);
    assert.deepEqual(
      rest.items.map((entry) => entry.primary.galleryId),
      ["w300", "w459"]
    );
    assert.equal(rest.hasMore, false);
    assert.equal(rest.totalUnique, 5, "the total counts phrase matches");
  });
}

test("a page of Hitomi candidates without the phrase is not the end of the search", async () => {
  const { page, found, lane } = await hitomiSearch(
    '"red moon"',
    wordMatches(301, [300])
  );
  assert.deepEqual(found, []);
  assert.equal(lane?.status, "success");
  assert.equal(page.hasMore, true);
  const rest = await nextPage(page);
  assert.deepEqual(
    rest.items.map((entry) => entry.primary.galleryId),
    ["w300"]
  );
});

for (const sort of ["default", "popular-week"] as const) {
  test(`a phrase without Hitomi matches does not hold back the other sources (${sort})`, async () => {
    hitomiItems = wordMatches(1_200, [1_000]).map((gallery) => ({
      ...gallery,
      uploadedAt: "2026-05-20T00:00:00.000Z",
    }));
    nhentaiItems = Array.from({ length: 60 }, (_, i) =>
      item("nhentai", `n${i}`, {
        artists: [`Other ${i}`],
        uploadedAt: "2026-05-01T00:00:00.000Z",
      })
    );
    let page = await runUnifiedSearch(
      { query: '"red moon"', sort, principal: PRINCIPAL },
      new AbortController().signal
    );
    const sizes = [page.items.length];
    const seen = page.items.map((entry) => entry.primary.galleryId);
    while (page.hasMore) {
      page = await nextPage(page);
      sizes.push(page.items.length);
      seen.push(...page.items.map((entry) => entry.primary.galleryId));
    }
    assert.deepEqual(sizes.slice(0, 2), [25, 25]);
    assert.equal(seen.length, 61);
    assert.equal(new Set(seen).size, 61);
    assert.ok(seen.includes("w1000"));
  });
}

test("a phrase search stops asking Hitomi once it has a full page", async () => {
  const all = Array.from({ length: 200 }, (_, i) => i);
  const { page, found } = await hitomiSearch(
    '"red moon"',
    wordMatches(200, all)
  );
  assert.equal(found.length, 25);
  assert.deepEqual(hitomiOffsets, [0]);
  const rest = await nextPage(page);
  assert.equal(rest.items[0].primary.galleryId, "w25");
});

/** Hold Hitomi requests from `offset` on until the returned release. */
function holdHitomiFrom(offset: number): () => void {
  const answer = hitomi.searchPage!;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  hitomi.searchPage = async (query, from, ...rest) => {
    if (from >= offset) await released;
    return answer(query, from, ...rest);
  };
  return () => {
    hitomi.searchPage = answer;
    release();
  };
}

for (const sort of ["default", "popular-week"] as const) {
  test(`a phrase chunk that runs long ends the page with the matches it has, and Load more carries on (${sort})`, async (t) => {
    const release = holdHitomiFrom(50);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const work = hitomiSearch('"red moon"', wordMatches(80, [3, 60]), sort);
      await flush();
      t.mock.timers.tick(12_000);
      await flush();
      assert.deepEqual(hitomiOffsets, [0, 25], "the held request is the last");
      const { page, found, lane } = await work;
      assert.deepEqual(found, ["w3"]);
      assert.equal(lane?.status, "success");
      assert.equal(lane?.message, undefined);
      assert.equal(page.hasMore, true);
      release();
      const rest = await nextPage(page);
      assert.deepEqual(
        rest.items.map((entry) => entry.primary.galleryId),
        ["w60"]
      );
    } finally {
      release();
    }
  });
}

test("a phrase search Hitomi never answers is reported unavailable", async (t) => {
  const release = holdHitomiFrom(0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const work = hitomiSearch('"red moon"', wordMatches(80, [3]));
    await flush();
    t.mock.timers.tick(12_000);
    const { lane } = await work;
    assert.equal(lane?.status, "unavailable");
    assert.equal(lane?.retryable, true);
  } finally {
    release();
  }
});

// ---------------- tag filters ----------------

/** What every source is asked for one query, with an E-Hentai account saved. */
async function askEverySource(query: string) {
  const originalChunk = ehentai.searchChunk;
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  const ehentaiQueries: string[] = [];
  ehentai.searchChunk = async (asked) => {
    ehentaiQueries.push(asked);
    return {
      items: [item("ehentai", "970-abcdef012345", { artists: ["Eh"] })],
      nextCursor: null,
      exhausted: true,
    };
  };
  nhentaiQueries.length = 0;
  try {
    const { page } = await hitomiLane(query);
    return {
      asked: {
        hitomi: [...new Set(hitomiQueries)],
        nhentai: [...new Set(nhentaiQueries)],
        ehentai: ehentaiQueries,
      },
      lanes: Object.fromEntries(page.providers.map((p) => [p.source, p])),
    };
  } finally {
    ehentai.searchChunk = originalChunk;
    removeEhentaiAccount(getAccountRevision());
  }
}

const MATCHES_BOTH =
  "nHentai doesn't separate male and female tags, so this matches both.";
const LEAVES_OUT_BOTH =
  "nHentai doesn't separate male and female tags, so both are left out.";

for (const {
  query,
  hitomi: onHitomi,
  nhentai: onNhentai,
  ehentai: onEhentai,
  note,
} of [
  {
    query: 'tag:"full color"',
    hitomi: "tag:full_color or female:full_color or male:full_color",
    nhentai: 'tag:"full color"',
    ehentai: 'tag:"full color$"',
  },
  {
    query: "sample -tag:glasses",
    hitomi: "-tag:glasses -female:glasses -male:glasses sample",
    nhentai: '-tag:"glasses" sample',
    ehentai: '-tag:"glasses$" sample',
  },
  {
    query: "female:glasses",
    hitomi: "female:glasses",
    nhentai: 'tag:"glasses"',
    ehentai: 'female:"glasses$"',
    note: MATCHES_BOTH,
  },
  {
    query: "male:glasses",
    hitomi: "male:glasses",
    nhentai: 'tag:"glasses"',
    ehentai: 'male:"glasses$"',
    note: MATCHES_BOTH,
  },
  {
    query: "sample -female:glasses",
    hitomi: "-female:glasses sample",
    nhentai: '-tag:"glasses" sample',
    ehentai: '-female:"glasses$" sample',
    note: LEAVES_OUT_BOTH,
  },
  {
    query: 'sample -male:"sole male"',
    hitomi: "-male:sole_male sample",
    nhentai: '-tag:"sole male" sample',
    ehentai: '-male:"sole male$" sample',
    note: LEAVES_OUT_BOTH,
  },
  {
    query: "tags:glasses tag:maid artist:foo sample",
    hitomi:
      "tag:glasses or female:glasses or male:glasses tag:maid or female:maid or male:maid artist:foo sample",
    nhentai: 'tag:"glasses" tag:"maid" artist:"foo" sample',
    ehentai: 'tag:"glasses$" tag:"maid$" artist:"foo$" sample',
  },
]) {
  test(`${query} runs on every source`, async () => {
    const { asked, lanes } = await askEverySource(query);
    assert.deepEqual(asked, {
      hitomi: [onHitomi],
      nhentai: [onNhentai],
      ehentai: [onEhentai],
    });
    for (const lane of Object.values(lanes))
      assert.equal(lane.status, "exhausted", lane.source);
    assert.equal(lanes.nhentai.message, note);
    assert.equal(lanes.nhentai.retryable, false);
    assert.equal(lanes.hitomi.message, undefined);
    assert.equal(lanes.ehentai.message, undefined);
    assert.equal(lanes.hitomi.watchQuery, onHitomi);
    assert.equal(lanes.nhentai.watchQuery, onNhentai);
    assert.ok(lanes.ehentai.watchQuery);
  });
}

test("a phrase can be followed on nHentai and E-Hentai, not on Hitomi", async () => {
  const { lanes } = await askEverySource('"full color"');
  assert.equal(lanes.hitomi.watchQuery, undefined);
  assert.equal(lanes.nhentai.watchQuery, '"full color"');
  assert.match(lanes.ehentai.watchQuery ?? "", /^"full color"/);
});

test("an nHentai note covers both a searched and an excluded gendered tag", async () => {
  const { lanes } = await askEverySource("female:glasses -male:beard");
  assert.equal(
    lanes.nhentai.message,
    "nHentai doesn't separate male and female tags, so searched tags match both and excluded ones leave out both."
  );
});

test("an nHentai lane that fails says why instead of its note", async () => {
  nhentaiFail = true;
  try {
    const { page } = await hitomiLane("female:glasses");
    const lane = page.providers.find((p) => p.source === "nhentai");
    assert.equal(lane?.status, "failed");
    assert.match(lane.message ?? "", /search failed/);
    nhentaiFail = false;
    assert.ok(page.nextCursor);
    const retried = await runUnifiedSearch(
      { cursor: page.nextCursor, retry: "nhentai", principal: PRINCIPAL },
      new AbortController().signal
    );
    assert.equal(
      retried.providers.find((p) => p.source === "nhentai")?.message,
      MATCHES_BOTH
    );
  } finally {
    nhentaiFail = false;
  }
});

for (const filter of [
  "mixed",
  "other",
  "category",
  "type",
  "pages",
  "uploaded",
])
  test(`${filter}: is still refused as a single-source filter`, async () => {
    await assert.rejects(
      fresh(`${filter}:x`),
      (e: unknown) =>
        e instanceof UnifiedQueryError &&
        e.message ===
          `Filter "${filter}" is not available in unified search. Choose a single source under Search in to use its own filters.`
    );
  });

// ---------------- one language per search ----------------

for (const query of [
  "language:english language:japanese",
  "languages:japanese sample language:all",
])
  test(`${query} asks for one language`, async () => {
    await assert.rejects(
      fresh(query),
      (e: unknown) =>
        e instanceof UnifiedQueryError && /one language/.test(e.message)
    );
  });

test("a repeated language counts once, and several can be excluded", async () => {
  nhentaiQueries.length = 0;
  const repeated = await hitomiLane(
    'sample language:Japanese languages:"japanese"'
  );
  assert.deepEqual(repeated.queries, ["language:japanese sample"]);
  assert.deepEqual(nhentaiQueries, ['language:"japanese" sample']);

  const excluded = await hitomiLane(
    "sample language:english -language:chinese -language:korean"
  );
  assert.deepEqual(excluded.queries, [
    "language:english -language:chinese -language:korean sample",
  ]);
});

test("true zero results report an exact unique total", async () => {
  // Later tests stored an E-Hentai account; drop it so the EH lane is
  // not-configured instead of reaching the network.
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = [];
  nhentaiItems = [];
  const page = await fresh("nothing here at all");
  assert.equal(page.items.length, 0);
  assert.equal(page.hasMore, false);
  assert.equal(page.totalUnique, 0);
  const ok = page.providers.filter(
    (p) => p.status === "success" || p.status === "exhausted"
  );
  assert.ok(ok.some((p) => p.source === "hitomi"));
  assert.ok(ok.some((p) => p.source === "nhentai"));
});

// ---------------- streamed first page ----------------

function slowNhentai(): () => void {
  let release!: () => void;
  nhentaiGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    nhentaiGate = null;
    release();
  };
}

// Hitomi's cards are out while nHentai is still searching.
const status = (p: UnifiedSearchProgress, source: string) =>
  p.providers.find((x) => x.source === source)?.status;

test("under a Popular sort a streamed search reports each Doujin Provider as it answers, without waiting for the slowest", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = Array.from({ length: 30 }, (_, i) =>
    item("hitomi", String(3000 + i))
  );
  nhentaiItems = [
    item("nhentai", "3500", { title: "Title 3000" }), // same work as hitomi 3000
    ...Array.from({ length: 29 }, (_, i) =>
      item("nhentai", String(3501 + i), { title: `Only nh ${i}` })
    ),
  ];
  const release = slowNhentai();
  const progress: UnifiedSearchProgress[] = [];
  let hitomiSeen!: () => void;
  const hitomiArrived = new Promise<void>((resolve) => {
    hitomiSeen = resolve;
  });
  const work = runUnifiedSearch(
    { query: "streamed", sort: "popular-today", principal: PRINCIPAL },
    new AbortController().signal,
    (p) => {
      progress.push(p);
      if (p.items.some((e) => e.primary.source === "hitomi")) hitomiSeen();
    }
  );

  await hitomiArrived;
  assert.equal(
    status(progress[0], "hitomi"),
    "searching",
    "the first event lists the running lanes"
  );
  assert.equal(
    status(progress[0], "ehentai"),
    "not-configured",
    "skipped lanes settle straight away"
  );
  const hitomiEvent = progress.at(-1)!;
  assert.equal(status(hitomiEvent, "hitomi"), "success");
  assert.equal(status(hitomiEvent, "nhentai"), "searching");
  assert.equal(
    hitomiEvent.items.length,
    12,
    "Hitomi's share of the page, capped at one 12-item wave"
  );
  assert.ok(hitomiEvent.items.every((e) => e.primary.source === "hitomi"));

  release();
  const page = await work;
  const nhEvent = progress.at(-1)!;
  assert.equal(status(nhEvent, "nhentai"), "success");
  assert.ok(nhEvent.items.every((e) => e.primary.source === "nhentai"));
  assert.deepEqual(
    nhEvent.updates.map((e) => e.entryId),
    [hitomiEvent.items[0].entryId],
    "the matching edition joins the card already shown"
  );
  assert.ok(!nhEvent.providers.some((p) => p.status === "searching"));

  // The final page repeats every streamed card in arrival order, then tops up.
  assert.equal(page.items.length, 25);
  const streamed = progress.flatMap((p) => p.items.map((e) => e.entryId));
  assert.deepEqual(
    page.items.slice(0, streamed.length).map((e) => e.entryId),
    streamed
  );
  assert.equal(
    new Set(page.items.map((e) => e.entryId)).size,
    25,
    "no card is delivered twice"
  );
  assert.equal(page.items[0].variants.length, 2);
  assert.ok(page.hasMore);
  // The streamed page continues like any other.
  const next = await runUnifiedSearch(
    { cursor: page.nextCursor!, principal: PRINCIPAL },
    new AbortController().signal
  );
  assert.ok(next.items.length > 0);
  assert.ok(
    next.items.every((e) => !page.items.some((p) => p.entryId === e.entryId))
  );
});

test("under a Popular sort a streamed first page asks Hitomi for one 12-item wave; later pages ask for a full page", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = Array.from({ length: 80 }, (_, i) =>
    item("hitomi", String(5000 + i))
  );
  nhentaiItems = Array.from({ length: 80 }, (_, i) =>
    item("nhentai", String(5500 + i), { title: `Only nh ${i}` })
  );
  hitomiLimits.length = 0;
  const page = await runUnifiedSearch(
    { query: "capped wave", sort: "popular-week", principal: PRINCIPAL },
    new AbortController().signal,
    () => {}
  );
  assert.ok(hitomiLimits.length > 0, "the Hitomi lane ran");
  assert.ok(
    hitomiLimits.every((limit) => limit <= 12),
    `streamed page 1 asked Hitomi for ${hitomiLimits.join(", ")} items`
  );
  assert.equal(page.items.length, 25, "the first page still fills");

  hitomiLimits.length = 0;
  let next = page;
  for (let i = 0; i < 4 && next.nextCursor; i += 1) {
    next = await runUnifiedSearch(
      { cursor: next.nextCursor, principal: PRINCIPAL },
      new AbortController().signal
    );
  }
  assert.ok(hitomiLimits.length > 0, "later pages reach Hitomi again");
  assert.ok(
    hitomiLimits.every((limit) => limit === 25),
    `later pages asked Hitomi for ${hitomiLimits.join(", ")} items`
  );
});

/** Lets pending promise work run; setImmediate is not a mocked timer. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a lane that misses the ~10–12s deadline is reported retryable, and its retry delivers", async (t) => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = [item("hitomi", "6000")];
  nhentaiItems = [item("nhentai", "6500", { title: "late nh" })];
  const release = slowNhentai();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let page: UnifiedSearchPage | null = null;
  const work = fresh("deadline lane").then((p) => (page = p));
  try {
    await flush();
    t.mock.timers.tick(9_900);
    await flush();
    assert.equal(page, null, "a lane still answering at 9.9s is waited for");

    t.mock.timers.tick(2_100);
    await flush();
    assert.ok(page, "the page settles by 12s without the stalled lane");
    const first: UnifiedSearchPage = await work;
    const nh = first.providers.find((p) => p.source === "nhentai");
    assert.equal(nh?.status, "unavailable");
    assert.equal(nh?.retryable, true);
    assert.deepEqual(
      first.items.map((e) => e.primary.galleryId),
      ["6000"],
      "the lanes that answered still deliver"
    );

    release();
    const retried = await runUnifiedSearch(
      { cursor: first.nextCursor!, retry: "nhentai", principal: PRINCIPAL },
      new AbortController().signal
    );
    assert.deepEqual(
      retried.items.map((e) => e.primary.galleryId),
      ["6500"],
      "the retry delivers the late lane"
    );
    assert.equal(
      retried.providers.find((p) => p.source === "nhentai")?.status,
      "exhausted"
    );
  } finally {
    release();
    t.mock.timers.tick(20_000);
    await work;
  }
});

test("the unified route streams NDJSON events and keeps JSON errors for bad queries", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = Array.from({ length: 5 }, (_, i) =>
    item("hitomi", String(4000 + i))
  );
  nhentaiItems = [item("nhentai", "4500", { title: "nh only" })];
  const { api } = await import("../src/routes/api/doujin.js");
  const post = (body: unknown) =>
    api.request("/doujin/search/unified", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const res = await post({ query: "route stream", stream: true });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /ndjson/);
  const events = (await res.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as UnifiedSearchStreamEvent);
  assert.equal(events.at(-1)!.type, "page");
  assert.ok(events.slice(0, -1).every((e) => e.type === "progress"));
  const final = events.at(-1) as Extract<
    UnifiedSearchStreamEvent,
    { type: "page" }
  >;
  assert.equal(final.page.items.length, 6);

  const bad = await post({ query: "12345", stream: true });
  assert.equal(bad.status, 400, "errors before any progress keep their status");
  assert.match(((await bad.json()) as { error: string }).error, /ambiguous/);

  const plain = await post({ query: "route plain" });
  assert.match(plain.headers.get("content-type") ?? "", /json/);
  assert.doesNotMatch(
    plain.headers.get("content-type") ?? "",
    /ndjson/,
    "without stream the route answers one JSON page"
  );
});

test("an E-Hentai lane that meets a temporary ban says so and offers no retry, while the other lanes deliver", async () => {
  const { EhentaiUpstreamError } =
    await import("../src/downloader/ehentaiClient.js");
  const originalChunk = ehentai.searchChunk;
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  hitomiItems = [item("hitomi", "ban-1")];
  nhentaiItems = [];
  const message =
    "E-Hentai has temporarily banned this IP address for sending too many requests. The ban ends in 59 minutes and 36 seconds.";
  ehentai.searchChunk = async () => {
    throw new EhentaiUpstreamError(message, "banned");
  };
  try {
    const page = await fresh("banned lane");

    assert.equal(page.items.length, 1);
    const lane = page.providers.find((p) => p.source === "ehentai");
    assert.equal(lane?.status, "rate-limited");
    assert.equal(lane?.message, message);
    assert.equal(lane?.retryable, false);
  } finally {
    ehentai.searchChunk = originalChunk;
    removeEhentaiAccount(getAccountRevision());
  }
});

// ---------------- sort ----------------

async function sorted(
  query: string,
  sort: UnifiedSort
): Promise<UnifiedSearchPage> {
  return runUnifiedSearch(
    { query, sort, principal: PRINCIPAL },
    new AbortController().signal
  );
}

test("a Popular sort is asked of Hitomi and nHentai natively and their cards interleave", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = [
    item("hitomi", "pop-h1", { artists: ["Hit One"] }),
    item("hitomi", "pop-h2", { artists: ["Hit Two"] }),
  ];
  nhentaiItems = [
    item("nhentai", "pop-n1", { artists: ["Nh One"] }),
    item("nhentai", "pop-n2", { artists: ["Nh Two"] }),
  ];
  hitomiSorts.length = 0;
  nhentaiSorts.length = 0;

  const page = await sorted("popular pass", "popular-week");

  assert.deepEqual(hitomiSorts, ["popular-week"]);
  assert.deepEqual(nhentaiSorts, ["popular-week"]);
  assert.deepEqual(
    page.items.map((entry) => entry.variants[0]!.galleryId),
    ["pop-h1", "pop-n1", "pop-h2", "pop-n2"]
  );
});

test("a cursor issued under one sort continues only that sort", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = Array.from({ length: 40 }, (_, i) =>
    item("hitomi", `cur-h${i}`, { artists: [`Hit ${i}`] })
  );
  nhentaiItems = [];
  const page = await sorted("cursor sort", "popular-month");
  assert.ok(page.hasMore && page.nextCursor);

  await assert.rejects(
    runUnifiedSearch(
      { cursor: page.nextCursor, sort: "default", principal: PRINCIPAL },
      new AbortController().signal
    ),
    (error: unknown) =>
      error instanceof UnifiedSessionError && error.kind === "stale"
  );

  hitomiSorts.length = 0;
  const next = await runUnifiedSearch(
    { cursor: page.nextCursor, sort: "popular-month", principal: PRINCIPAL },
    new AbortController().signal
  );
  assert.ok(next.items.length > 0);
  assert.deepEqual(
    hitomiSorts,
    ["popular-month"],
    "the session keeps its sort"
  );
});

test("the unified route takes an All sources sort but still refuses typed sort directives", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = [item("hitomi", "route-sort-h")];
  nhentaiItems = [];
  const { api } = await import("../src/routes/api/doujin.js");
  const post = (body: unknown) =>
    api.request("/doujin/search/unified", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  hitomiSorts.length = 0;
  const ok = await post({ query: "route sort", sort: "popular-today" });
  assert.equal(ok.status, 200);
  assert.deepEqual(hitomiSorts, ["popular-today"]);

  hitomiSorts.length = 0;
  await post({ query: "route no sort" });
  assert.deepEqual(hitomiSorts, ["default"], "no sort means Newest");

  for (const sort of ["popular-year", "random", 7]) {
    const bad = await post({ query: "route sort", sort });
    assert.equal(bad.status, 400, `sort ${String(sort)} is not offered`);
  }

  for (const query of ["cat orderby:popular", "cat sortby:popularity"]) {
    const typed = await post({ query, sort: "popular-week" });
    assert.equal(typed.status, 400);
    assert.match(
      ((await typed.json()) as { error: string }).error,
      /not available in unified search/
    );
  }
});

test("under a Popular sort the E-Hentai lane is skipped as Sort not supported, and Follow still watches it", async () => {
  const originalChunk = ehentai.searchChunk;
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  hitomiItems = [item("hitomi", "pop-skip-h", { artists: ["Hit"] })];
  nhentaiItems = [item("nhentai", "pop-skip-n", { artists: ["Nh"] })];
  let ehentaiCalls = 0;
  ehentai.searchChunk = async () => {
    ehentaiCalls++;
    return {
      items: [item("ehentai", "777-abcdef012345", { artists: ["Eh"] })],
      nextCursor: null,
      exhausted: true,
    };
  };
  try {
    const newest = await sorted("artist:foo", "default");
    assert.equal(ehentaiCalls, 1);
    assert.ok(
      newest.providers.find((p) => p.source === "ehentai")?.watchQuery,
      "Newest watches the E-Hentai lane"
    );

    const progress: UnifiedSearchProgress[] = [];
    const page = await runUnifiedSearch(
      { query: "artist:foo", sort: "popular-today", principal: PRINCIPAL },
      new AbortController().signal,
      (p) => progress.push(p)
    );

    assert.equal(
      ehentaiCalls,
      1,
      "E-Hentai is never asked for its Newest order"
    );
    assert.equal(
      status(progress[0], "ehentai"),
      "not-applicable",
      "the skipped lane never shows as searching"
    );
    const lane = page.providers.find((p) => p.source === "ehentai")!;
    assert.equal(lane.status, "not-applicable");
    assert.equal(lane.message, "Sort not supported");
    assert.equal(lane.retryable, false);
    assert.deepEqual(
      page.items.map((entry) => entry.primary.source),
      ["hitomi", "nhentai"]
    );
    assert.deepEqual(
      page.providers.map((p) => [p.source, p.watchQuery]),
      newest.providers.map((p) => [p.source, p.watchQuery]),
      "every lane's watch query is the one a Newest search saves"
    );
  } finally {
    ehentai.searchChunk = originalChunk;
    removeEhentaiAccount(getAccountRevision());
  }
});

// ---------------- Newest: merge by upload date ----------------

/** Gallery ids of a page's new cards, in delivery order. */
const ids = (page: { items: UnifiedSearchPage["items"] }) =>
  page.items.map((entry) => entry.primary.galleryId);

const dated = (source: DoujinSource, galleryId: string, day: string) =>
  item(source, galleryId, {
    artists: [`Artist ${galleryId}`],
    uploadedAt: `2026-05-${day}T00:00:00.000Z`,
  });

const undated = (source: DoujinSource, galleryId: string) =>
  item(source, galleryId, { artists: [`Artist ${galleryId}`] });

test("under Newest the cards of every source merge newest-first, each source keeping its own order", async () => {
  const originalChunk = ehentai.searchChunk;
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  hitomiItems = [
    dated("hitomi", "new-h1", "20"),
    // Hitomi lists this one after new-h1 although it is newer: the
    // Doujin Provider's order within its lane stands.
    dated("hitomi", "new-h2", "22"),
    dated("hitomi", "new-h3", "10"),
  ];
  nhentaiItems = [
    dated("nhentai", "new-n1", "21"),
    dated("nhentai", "new-n2", "15"),
  ];
  ehentai.searchChunk = async () => ({
    items: [
      dated("ehentai", "901-aaaaaaaaaa01", "18"),
      dated("ehentai", "902-aaaaaaaaaa02", "05"),
    ],
    nextCursor: null,
    exhausted: true,
  });
  try {
    const page = await sorted("newest merge", "default");
    assert.deepEqual(ids(page), [
      "new-n1",
      "new-h1",
      "new-h2",
      "901-aaaaaaaaaa01",
      "new-n2",
      "new-h3",
      "902-aaaaaaaaaa02",
    ]);
  } finally {
    ehentai.searchChunk = originalChunk;
    removeEhentaiAccount(getAccountRevision());
  }
});

test("under Newest an undated card takes the previous date in its lane; undated cards at the start of a chunk take the first date after them", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = [
    undated("hitomi", "nodate-h0"),
    dated("hitomi", "nodate-h1", "19"),
    dated("hitomi", "nodate-h2", "12"),
  ];
  nhentaiItems = [
    dated("nhentai", "nodate-n1", "20"),
    undated("nhentai", "nodate-n2"),
    dated("nhentai", "nodate-n3", "10"),
  ];
  const page = await sorted("newest undated", "default");
  assert.deepEqual(ids(page), [
    "nodate-n1",
    "nodate-n2",
    "nodate-h0",
    "nodate-h1",
    "nodate-h2",
    "nodate-n3",
  ]);
});

/** nHentai lists newest first by gallery ID and gives no upload date. */
const nhentaiRows = (firstId: number, count: number) =>
  Array.from({ length: count }, (_, i) =>
    undated("nhentai", String(firstId - i))
  );

/** Estimates from the nHentai adapter for this test, and what it was asked. */
function stubEstimates(
  t: { after(fn: () => void): void },
  estimate: NonNullable<typeof nhentai.estimateUploadTimes>
) {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  const asked: string[][] = [];
  nhentai.estimateUploadTimes = (galleryIds, opts) => {
    asked.push([...galleryIds]);
    return estimate(galleryIds, opts);
  };
  t.after(() => {
    nhentai.estimateUploadTimes = noEstimates;
  });
  return asked;
}

const hoursAfter = (hours: number) =>
  Date.parse("2026-05-01T00:00:00.000Z") + hours * 3_600_000;

test("under Newest undated nHentai cards are placed by their estimated dates across pages, and the estimate is never shown", async (t) => {
  // Gallery 640000 - i went up 100 - 2i hours in; Hitomi has one card at every
  // odd hour, so the true order alternates between the two.
  nhentaiItems = nhentaiRows(640_000, 40);
  const asked = stubEstimates(
    t,
    async (galleryIds) =>
      new Map(
        galleryIds.map((id) => [id, hoursAfter(100 - 2 * (640_000 - +id))])
      )
  );
  hitomiItems = Array.from({ length: 40 }, (_, i) =>
    item("hitomi", `est-h${i}`, {
      artists: [`Artist h${i}`],
      uploadedAt: new Date(hoursAfter(99 - 2 * i)).toISOString(),
    })
  );
  let page = await sorted("newest estimates", "default");
  const pages = [page];
  while (page.nextCursor) {
    page = await runUnifiedSearch(
      { cursor: page.nextCursor, principal: PRINCIPAL },
      new AbortController().signal
    );
    pages.push(page);
  }
  assert.ok(pages.length > 3);
  assert.deepEqual(
    pages.flatMap(ids),
    Array.from({ length: 40 }, (_, i) => [
      String(640_000 - i),
      `est-h${i}`,
    ]).flat()
  );
  const cards = pages.flatMap((p) => p.items);
  for (const { primary, variants } of cards.filter(
    (card) => card.primary.source === "nhentai"
  )) {
    assert.equal(primary.uploadedAt, null);
    assert.equal(variants[0].uploadedAt, null);
  }
  assert.deepEqual(
    asked.flat(),
    nhentaiItems.map((row) => row.galleryId),
    "each undated card is asked for once"
  );
});

test("estimates are only asked for undated cards, and only under Newest", async (t) => {
  const asked = stubEstimates(t, noEstimates);
  hitomiItems = [];
  nhentaiItems = [
    dated("nhentai", "650003", "20"),
    undated("nhentai", "650002"),
    dated("nhentai", "650001", "10"),
  ];
  await sorted("estimate which", "default");
  assert.deepEqual(asked, [["650002"]]);
  await sorted("estimate which", "popular-week");
  assert.equal(asked.length, 1);
});

test("under Newest a source without dates or estimates takes turns with the others", async (t) => {
  hitomiItems = ["28", "20", "12", "04"].map((day) =>
    dated("hitomi", `turn-h${day}`, day)
  );
  nhentaiItems = nhentaiRows(660_004, 4);
  const taken = [
    "turn-h28",
    "660004",
    "turn-h20",
    "660003",
    "turn-h12",
    "660002",
    "turn-h04",
    "660001",
  ];
  stubEstimates(t, noEstimates);
  assert.deepEqual(ids(await sorted("no estimates", "default")), taken);
  nhentai.estimateUploadTimes = async () => {
    throw new Error("rate-limited");
  };
  const failed = await sorted("failed estimates", "default");
  assert.deepEqual(ids(failed), taken);
  assert.equal(status(failed, "nhentai"), "exhausted");
});

test("under Newest sources take turns again once later dates can't be estimated", async (t) => {
  nhentaiItems = nhentaiRows(680_000, 75);
  hitomiItems = Array.from({ length: 75 }, (_, i) =>
    item("hitomi", `later-h${i}`, {
      artists: [`Artist h${i}`],
      uploadedAt: new Date(hoursAfter(200 - 2 * i)).toISOString(),
    })
  );
  let chunk = 0;
  stubEstimates(t, async (galleryIds) =>
    chunk++
      ? new Map()
      : new Map(
          galleryIds.map((id) => [id, hoursAfter(199 - 2 * (680_000 - +id))])
        )
  );
  let page = await sorted("later estimates fail", "default");
  while (page.nextCursor) {
    assert.ok(
      new Set(page.items.map((e) => e.primary.source)).size === 2,
      "no page is filled by one source"
    );
    page = await runUnifiedSearch(
      { cursor: page.nextCursor, principal: PRINCIPAL },
      new AbortController().signal
    );
  }
});

test("under Newest a slow date estimate is given up on without losing the lane", async (t) => {
  hitomiItems = [dated("hitomi", "slow-h1", "28")];
  nhentaiItems = nhentaiRows(670_002, 2);
  let aborted = false;
  stubEstimates(
    t,
    (_ids, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      })
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let page: UnifiedSearchPage | null = null;
  const work = sorted("slow estimates", "default").then((p) => (page = p));
  await flush();
  assert.equal(page, null);
  t.mock.timers.tick(8_000);
  await flush();
  assert.ok(page, "the page settles well before the 12 s lane deadline");
  assert.ok(aborted);
  const settled = await work;
  assert.deepEqual(ids(settled), ["slow-h1", "670002", "670001"]);
  assert.equal(status(settled, "nhentai"), "exhausted");
});

test("under Newest cards with the same date take turns across sources", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = [
    dated("hitomi", "tie-h1", "15"),
    dated("hitomi", "tie-h2", "15"),
  ];
  nhentaiItems = [
    dated("nhentai", "tie-n1", "15"),
    dated("nhentai", "tie-n2", "15"),
  ];
  const page = await sorted("newest ties", "default");
  assert.deepEqual(ids(page), ["tie-h1", "tie-n1", "tie-h2", "tie-n2"]);
});

test("under Newest the first page shows no cards until every running lane has answered", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = Array.from({ length: 30 }, (_, i) =>
    dated("hitomi", `wait-h${i}`, String(28 - i).padStart(2, "0"))
  );
  nhentaiItems = [dated("nhentai", "wait-n1", "27")];
  hitomiLimits.length = 0;
  const release = slowNhentai();
  const progress: UnifiedSearchProgress[] = [];
  let hitomiDone!: () => void;
  const hitomiAnswered = new Promise<void>((resolve) => {
    hitomiDone = resolve;
  });
  const work = runUnifiedSearch(
    { query: "newest wait", sort: "default", principal: PRINCIPAL },
    new AbortController().signal,
    (p) => {
      progress.push(p);
      if (status(p, "hitomi") === "success") hitomiDone();
    }
  );
  try {
    await hitomiAnswered;
    assert.equal(status(progress[0], "hitomi"), "searching");
    assert.equal(status(progress[0], "nhentai"), "searching");
    const hitomiEvent = progress.at(-1)!;
    assert.equal(status(hitomiEvent, "nhentai"), "searching");
    assert.deepEqual(
      progress.flatMap((p) => p.items),
      [],
      "no card is shown while a lane is still searching"
    );
  } finally {
    release();
  }
  const page = await work;
  assert.deepEqual(
    progress.flatMap((p) => p.items),
    [],
    "Newest never streams cards"
  );
  assert.deepEqual(ids(page).slice(0, 3), ["wait-h0", "wait-n1", "wait-h1"]);
  assert.deepEqual(hitomiLimits, [25], "Hitomi is asked for a full page");
});

test("under Newest a page ends short when a lane that can continue runs dry after the extra chunks, and the next page carries on the merge", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  const stubbedSearchPage = hitomi.searchPage;
  // A Hitomi that hands out one card per request, with more always to come.
  const hitomiDays = ["28", "27", "26", "25", "20", "18", "16"];
  hitomi.searchPage = async (_query: string, offset: number) => ({
    items: hitomiDays
      .slice(offset, offset + 1)
      .map((day) => dated("hitomi", `short-h${day}`, day)),
    total: 1000,
  });
  nhentaiItems = ["24", "23", "22", "21", "19", "17"].map((day) =>
    dated("nhentai", `short-n${day}`, day)
  );
  try {
    const first = await runUnifiedSearch(
      {
        query: "newest short",
        sort: "default",
        limit: 5,
        principal: PRINCIPAL,
      },
      new AbortController().signal
    );
    assert.deepEqual(
      ids(first),
      ["short-h28", "short-h27", "short-h26"],
      "the first chunk and two extra chunks, then the page stops short"
    );
    assert.equal(first.hasMore, true);
    assert.ok(first.nextCursor);

    const second = await runUnifiedSearch(
      { cursor: first.nextCursor, principal: PRINCIPAL },
      new AbortController().signal
    );
    // A continuation asks for a full page; Hitomi's next two cards come
    // from this request's two extra chunks, and it stops short again.
    assert.deepEqual(ids(second), [
      "short-h25",
      "short-n24",
      "short-n23",
      "short-n22",
      "short-n21",
      "short-h20",
    ]);
    assert.equal(second.hasMore, true);
  } finally {
    hitomi.searchPage = stubbedSearchPage;
  }
});

test("under Newest a later variant joins its delivered card without moving it, even when it is newer", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  const work = { title: "Same Work", artists: ["Shared Artist"] };
  hitomiItems = [
    dated("hitomi", "grp-h1", "30"),
    item("hitomi", "grp-hA", {
      ...work,
      uploadedAt: "2026-05-24T00:00:00.000Z",
    }),
  ];
  nhentaiItems = [
    dated("nhentai", "grp-n1", "22"),
    // nHentai lists its edition of the same work later, with a newer date.
    item("nhentai", "grp-nA", {
      ...work,
      uploadedAt: "2026-05-26T00:00:00.000Z",
    }),
    dated("nhentai", "grp-n2", "10"),
  ];
  const first = await runUnifiedSearch(
    {
      query: "newest grouping",
      sort: "default",
      limit: 2,
      principal: PRINCIPAL,
    },
    new AbortController().signal
  );
  assert.deepEqual(ids(first), ["grp-h1", "grp-hA"]);
  const grouped = first.items[1]!;

  const second = await runUnifiedSearch(
    { cursor: first.nextCursor!, principal: PRINCIPAL },
    new AbortController().signal
  );
  assert.deepEqual(
    ids(second),
    ["grp-n1", "grp-n2"],
    "the newer edition takes no place of its own"
  );
  assert.deepEqual(
    second.updates.map((entry) => entry.entryId),
    [grouped.entryId],
    "it joins the card already shown"
  );
  assert.deepEqual(
    second.updates[0]!.variants.map((v) => v.galleryId),
    ["grp-hA", "grp-nA"]
  );
});

/** The next page of four, optionally a scoped retry of one source. */
const nextOfFour = (cursor: string, retry?: DoujinSource) =>
  runUnifiedSearch(
    { cursor, retry, limit: 4, principal: PRINCIPAL },
    new AbortController().signal
  );

const datedEhentai = (day: string) =>
  dated("ehentai", `9${day}-aaaaaaaaaa${day}`, day);

test("under Newest a retried lane catches up as one group in its own date order, then rejoins the merge", async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  hitomiItems = ["28", "26", "24", "22", "20", "18", "16"].map((day) =>
    dated("hitomi", `rejoin-h${day}`, day)
  );
  // More cards than one page: the catch-up takes a page, the rest merge later.
  nhentaiItems = ["27", "25", "23", "21", "19", "17"].map((day) =>
    dated("nhentai", `rejoin-n${day}`, day)
  );
  nhentaiFail = true;
  try {
    const first = await runUnifiedSearch(
      {
        query: "newest rejoin",
        sort: "default",
        limit: 4,
        principal: PRINCIPAL,
      },
      new AbortController().signal
    );
    assert.deepEqual(ids(first), [
      "rejoin-h28",
      "rejoin-h26",
      "rejoin-h24",
      "rejoin-h22",
    ]);
    assert.equal(
      first.providers.find((p) => p.source === "nhentai")?.retryable,
      true
    );

    nhentaiFail = false;
    const retried = await nextOfFour(first.nextCursor!, "nhentai");
    assert.deepEqual(
      ids(retried),
      ["rejoin-n27", "rejoin-n25", "rejoin-n23", "rejoin-n21"],
      "the missed cards arrive together, newest first, before any other lane's"
    );
    assert.equal(retried.hasMore, true);

    const merged = await nextOfFour(retried.nextCursor!);
    assert.deepEqual(
      ids(merged),
      ["rejoin-h20", "rejoin-n19", "rejoin-h18", "rejoin-n17"],
      "the retried lane merges by date with the others on the next page"
    );
    const last = await nextOfFour(merged.nextCursor!);
    assert.deepEqual(ids(last), ["rejoin-h16"]);
    assert.equal(last.hasMore, false);
    assert.equal(
      last.totalUnique,
      13,
      "the same session carried on: every card delivered exactly once"
    );
  } finally {
    nhentaiFail = false;
  }
});

test("under Newest a retried lane's cards left over from its catch-up merge by their own dates on the next page", async () => {
  const originalChunk = ehentai.searchChunk;
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  hitomiItems = ["30", "28", "26", "24", "16", "14", "10"].map((day) =>
    dated("hitomi", `left-h${day}`, day)
  );
  nhentaiItems = [];
  let ehentaiDown = true;
  // E-Hentai answers with a whole result page, more than the 4 cards asked for.
  ehentai.searchChunk = async (_query: string, cursor: string | null) => {
    if (ehentaiDown) throw new Error("upstream down");
    return cursor === null
      ? {
          items: ["29", "25", "22", "20", "18", "15"].map(datedEhentai),
          nextCursor: "2",
          exhausted: false,
        }
      : {
          items: ["12", "11"].map(datedEhentai),
          nextCursor: null,
          exhausted: true,
        };
  };
  try {
    const first = await runUnifiedSearch(
      {
        query: "newest leftovers",
        sort: "default",
        limit: 4,
        principal: PRINCIPAL,
      },
      new AbortController().signal
    );
    assert.deepEqual(ids(first), [
      "left-h30",
      "left-h28",
      "left-h26",
      "left-h24",
    ]);
    assert.equal(
      first.providers.find((p) => p.source === "ehentai")?.retryable,
      true
    );

    ehentaiDown = false;
    const retried = await nextOfFour(first.nextCursor!, "ehentai");
    assert.deepEqual(
      ids(retried),
      [
        "929-aaaaaaaaaa29",
        "925-aaaaaaaaaa25",
        "922-aaaaaaaaaa22",
        "920-aaaaaaaaaa20",
      ],
      "the catch-up fills one page from the retried lane alone"
    );

    const merged = await nextOfFour(retried.nextCursor!);
    assert.deepEqual(
      ids(merged),
      ["918-aaaaaaaaaa18", "left-h16", "915-aaaaaaaaaa15", "left-h14"],
      "the buffered leftovers merge with the other lanes by date"
    );
    const last = await nextOfFour(merged.nextCursor!);
    assert.deepEqual(ids(last), [
      "912-aaaaaaaaaa12",
      "911-aaaaaaaaaa11",
      "left-h10",
    ]);
    assert.equal(last.hasMore, false);
  } finally {
    ehentai.searchChunk = originalChunk;
    removeEhentaiAccount(getAccountRevision());
  }
});

// ---------------- cards before their artists and tags ----------------

/** nHentai answers without artists and tags until `release` is called. */
function lateNhentaiDetails(t: { after(fn: () => void): void }) {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  let release!: (rows?: DoujinSearchResult[]) => void;
  const arrived = new Promise<DoujinSearchResult[]>((resolve) => {
    release = (rows = nhentaiItems) => resolve(rows);
  });
  const realDetails = nhentai.searchDetails;
  nhentai.searchPage = async (_query, offset, limit, _sort, opts) => ({
    items: nhentaiItems
      .slice(offset, offset + limit)
      .map((row) =>
        opts?.deferMetadata
          ? { ...row, artists: [], tags: [], detailsPending: true }
          : row
      ),
    total: nhentaiItems.length,
  });
  nhentai.searchDetails = async (galleryIds) =>
    (await arrived).filter((row) => galleryIds.includes(row.galleryId));
  t.after(() => {
    nhentai.searchPage = stubNhentaiSearchPage;
    nhentai.searchDetails = realDetails;
  });
  return release;
}

test("the streamed route sends nHentai cards before their tags, then completes them and joins duplicates", async (t) => {
  hitomiItems = [
    item("hitomi", "7001", { title: "Shared Work" }),
    ...Array.from({ length: 29 }, (_, i) => item("hitomi", String(7100 + i))),
  ];
  nhentaiItems = [
    item("nhentai", "7501", { title: "Shared Work" }),
    item("nhentai", "7502", { title: "Only nh", tags: ["glasses"] }),
    // The same work as a card on the next page.
    item("nhentai", "7503", { title: "Title 7128" }),
  ];
  const release = lateNhentaiDetails(t);
  const { api } = await import("../src/routes/api/doujin.js");
  const res = await api.request("/doujin/search/unified", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: "late details",
      sort: "popular-today",
      stream: true,
    }),
  });
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  const nextEvent = async (): Promise<UnifiedSearchStreamEvent | null> => {
    while (!buffered.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) return null;
      buffered += value;
    }
    const end = buffered.indexOf("\n");
    const line = buffered.slice(0, end);
    buffered = buffered.slice(end + 1);
    return JSON.parse(line) as UnifiedSearchStreamEvent;
  };

  let event = await nextEvent();
  while (event?.type === "progress") event = await nextEvent();
  assert.ok(event?.type === "page", "the page does not wait for the tags");
  const { page } = event;
  const cardOf = (galleryId: string) =>
    page.items.find((e) => e.primary.galleryId === galleryId);
  const shared = cardOf("7001")!;
  const early = cardOf("7501")!;
  assert.equal(early.primary.detailsPending, true);
  assert.equal(shared.variants.length, 1, "nothing to match it by yet");

  release();
  const details = await nextEvent();
  assert.ok(details?.type === "details");
  assert.deepEqual(details.removed, [early.entryId]);
  assert.equal(details.loadedUniqueCount, page.loadedUniqueCount - 1);
  const updated = new Map(details.updates.map((e) => [e.entryId, e]));
  assert.deepEqual(
    updated.get(shared.entryId)?.variants.map((v) => v.galleryId),
    ["7001", "7501"]
  );
  const only = updated.get(cardOf("7502")!.entryId)!;
  assert.deepEqual(only.primary.tags, ["glasses"]);
  assert.deepEqual(only.primary.artists, ["Artist A"]);
  assert.equal(only.primary.detailsPending, undefined);
  assert.deepEqual(only.variants[0].artists, ["Artist A"]);
  assert.equal(await nextEvent(), null, "the stream ends with the details");
});

test("a card completed later still groups with matches on the next page", async (t) => {
  hitomiItems = Array.from({ length: 30 }, (_, i) =>
    item("hitomi", String(7200 + i))
  );
  nhentaiItems = [item("nhentai", "7601", { title: "Title 7229" })];
  const release = lateNhentaiDetails(t);
  const work: Promise<void>[] = [];
  const page = await runUnifiedSearch(
    { query: "late", sort: "popular-today", principal: PRINCIPAL },
    new AbortController().signal,
    undefined,
    { onDetails: () => {}, track: (w) => work.push(w) }
  );
  const card = page.items.find((e) => e.primary.source === "nhentai")!;
  assert.ok(!page.items.some((e) => e.primary.galleryId === "7229"));
  release();
  await Promise.all(work);
  const next = await runUnifiedSearch(
    { cursor: page.nextCursor!, principal: PRINCIPAL },
    new AbortController().signal
  );
  assert.deepEqual(
    next.updates.map((e) => [e.entryId, e.variants.length]),
    [[card.entryId, 2]]
  );
});

test("a card completed later joins a match whose title is wrapped differently, unless its translator conflicts", async (t) => {
  hitomiItems = [
    item("hitomi", "7650", { title: "Umi no Hanashi" }),
    item("hitomi", "7651", { title: "Yama no Hanashi [Other Group]" }),
  ];
  nhentaiItems = [
    item("nhentai", "7660", {
      title: "(C97) [Sample Circle] Umi no Hanashi [English] [Sample Scans]",
    }),
    item("nhentai", "7661", {
      title: "[Sample Circle] Yama no Hanashi [English] [Sample Scans]",
    }),
  ];
  const release = lateNhentaiDetails(t);
  const work: Promise<void>[] = [];
  const removed: string[] = [];
  const updates: UnifiedSearchEntry[] = [];
  const page = await runUnifiedSearch(
    { query: "late", principal: PRINCIPAL },
    new AbortController().signal,
    undefined,
    {
      onDetails: (d) => {
        removed.push(...d.removed);
        updates.push(...d.updates);
      },
      track: (w) => work.push(w),
    }
  );
  assert.equal(page.items.length, 4);
  release();
  await Promise.all(work);
  const entryOf = (galleryId: string) =>
    page.items.find((e) => e.primary.galleryId === galleryId)!.entryId;
  assert.deepEqual(removed, [entryOf("7660")]);
  assert.deepEqual(
    updates
      .find((e) => e.entryId === entryOf("7650"))
      ?.variants.map((v) => v.galleryId),
    ["7650", "7660"]
  );
});

test("cards whose details can't be had stop waiting for them", async (t) => {
  hitomiItems = [];
  nhentaiItems = [item("nhentai", "7701")];
  const release = lateNhentaiDetails(t);
  const work: Promise<void>[] = [];
  const updates: UnifiedSearchEntry[] = [];
  const page = await runUnifiedSearch(
    { query: "late", principal: PRINCIPAL },
    new AbortController().signal,
    undefined,
    {
      onDetails: (d) => updates.push(...d.updates),
      track: (w) => work.push(w),
    }
  );
  assert.equal(page.items[0].primary.detailsPending, true);
  release([]);
  await Promise.all(work);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].primary.detailsPending, undefined);
  assert.equal(updates[0].primary.title, "Title 7701");
});

test("without a place for late details, a search waits for complete results", async (t) => {
  hitomiItems = [];
  nhentaiItems = [item("nhentai", "7801")];
  lateNhentaiDetails(t);
  const page = await fresh("complete");
  assert.deepEqual(page.items[0].primary.artists, ["Artist A"]);
  assert.equal(page.items[0].primary.detailsPending, undefined);
});
