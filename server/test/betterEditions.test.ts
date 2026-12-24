import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type {
  DoujinGallery,
  DoujinSearchResult,
} from "../src/downloader/types.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-editions-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const {
  betterEditionReasons,
  findBetterEditions,
  findDuplicateReports,
  findOwnedWorkKeys,
  invalidateDuplicateLibrary,
  languageKey,
  lookupLibraryMatches,
  recordGalleryIdentity,
} = await import("../src/services/galleryDuplicates.js");
const { censorshipEdition, withoutCensorshipLabels, unifiedTitleKey } =
  await import("../src/services/unifiedTitle.js");
const { setDownloaderSettings, setKavitaConnection, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { addWatchedSearch, checkWatchedSearches, listGalleryFeed } =
  await import("../src/services/watchedSearches.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();

const originalProviders = { ...doujinProviders };
let folder = "";
let results: DoujinSearchResult[] = [];
const identity = (title: string, patch: Record<string, unknown> = {}) => ({
  source: "nhentai",
  galleryId: "9",
  title,
  artists: ["Sample Artist"],
  language: "English",
  pageCount: 20,
  ...patch,
});
function archive(name: string, title: string, tags = "", pages = 2) {
  const file = path.join(folder, name);
  const images = Array.from({ length: pages }, (_, index) => ({
    name: `${String(index + 1).padStart(3, "0")}.jpg`,
    data: Buffer.from("image"),
  }));
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          `<ComicInfo><Title>${title}</Title><Artist>Sample Artist</Artist><LanguageISO>en</LanguageISO>${tags ? `<Tags>${tags}</Tags>` : ""}</ComicInfo>`
        ),
      },
      ...images,
    ])
  );
  return file;
}
beforeEach(() => {
  for (const table of [
    schema.downloadQueue,
    schema.ownedGalleries,
    schema.galleryTags,
    schema.keyValueStore,
    schema.watchedSearches,
    schema.watchedSearchSeen,
    schema.watchedSearchNew,
  ])
    getDb().delete(table).run();
  // Reopening drops in-memory duplicate state, as a restart would.
  closeDb();
  folder = fs.mkdtempSync(path.join(dataDir, "library-"));
  setKavitaConnection({ baseUrl: "", apiKey: "" });
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: folder });
  results = [];
  doujinProviders.nhentai = {
    ...originalProviders.nhentai,
    search: async () => results,
  };
  invalidateDuplicateLibrary();
});
afterEach(() => {
  Object.assign(doujinProviders, originalProviders);
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("censorship editions come from title labels and source tags; conflicting labels never count", () => {
  assert.equal(
    censorshipEdition(["Title [English] [Decensored]"]),
    "uncensored"
  );
  assert.equal(censorshipEdition(["Title (Uncensored)"]), "uncensored");
  assert.equal(
    censorshipEdition(["Title"], ["other:uncensored"]),
    "uncensored"
  );
  assert.equal(
    censorshipEdition(["Title"], ["other:mosaic censorship"]),
    "censored"
  );
  assert.equal(
    censorshipEdition(["Title [Censored]"], ["uncensored"]),
    "mixed"
  );
  assert.equal(
    censorshipEdition(["Uncensored Love"]),
    "uncensored",
    "Label detection matches unifiedTitleKey"
  );
  assert.equal(
    withoutCensorshipLabels("(C99) [Circle] Title [English] [Decensored]"),
    "(C99) [Circle] Title [English]"
  );
  assert.equal(withoutCensorshipLabels("Title - Uncensored Version"), "Title");
  assert.ok(
    unifiedTitleKey("Title [Decensored]", ["a"], "english").startsWith(
      "uncensored:"
    ),
    "Unified grouping keeps its edition key"
  );
});

test("an uncensored or decensored edition improves on a censored or unmarked copy of the same work", () => {
  const owned = identity("[Sample Artist] The Lantern Keeper [English]", {
    galleryId: "1",
  });
  assert.ok(
    betterEditionReasons(
      identity("[Sample Artist] The Lantern Keeper [English] [Decensored]"),
      owned
    ).includes("Your copy is not marked uncensored")
  );
  assert.ok(
    betterEditionReasons(
      identity("The Lantern Keeper (Uncensored)"),
      identity("The Lantern Keeper [Censored]")
    ).includes("Your copy is the censored edition")
  );
  assert.ok(
    betterEditionReasons(
      identity("The Lantern Keeper", { tags: ["uncensored"] }),
      owned
    ).length > 0,
    "A tag-stated edition counts"
  );
  assert.ok(
    betterEditionReasons(
      identity("The Lantern Keeper [Decensored]", { pageCount: 22 }),
      owned
    ).length > 0,
    "A decensored release may add a couple of pages"
  );
});

test("worse, equal, or different works are never called better editions", () => {
  const owned = identity("The Lantern Keeper [English]");
  assert.deepEqual(
    betterEditionReasons(identity("The Lantern Keeper [English]"), owned),
    [],
    "Unmarked vs unmarked"
  );
  assert.deepEqual(
    betterEditionReasons(identity("The Lantern Keeper [Censored]"), owned),
    [],
    "A censored edition is not better"
  );
  assert.deepEqual(
    betterEditionReasons(
      identity("The Lantern Keeper [Decensored]"),
      identity("The Lantern Keeper [Uncensored]")
    ),
    [],
    "Already uncensored"
  );
  assert.deepEqual(
    betterEditionReasons(
      identity("The Lantern Keeper [Decensored]", {
        artists: ["Someone Else"],
      }),
      owned
    ),
    []
  );
  assert.deepEqual(
    betterEditionReasons(
      identity("The Lantern Keeper [Decensored]", { language: "Japanese" }),
      owned
    ),
    []
  );
  assert.deepEqual(
    betterEditionReasons(
      identity("The Lantern Keeper [Decensored]", { pageCount: 40 }),
      owned
    ),
    [],
    "A very different page count is another work"
  );
  assert.deepEqual(
    betterEditionReasons(identity("The Lantern Keeper 2 [Decensored]"), owned),
    [],
    "Sequels stay separate"
  );
});

test("library archives report better editions, including ones stated only by ComicInfo tags", async () => {
  archive("Lantern.cbz", "The Lantern Keeper [English]");
  archive("Moth.cbz", "Moth and Flame [English]", "uncensored, vanilla");
  const { reports } = await lookupLibraryMatches([
    {
      source: "nhentai",
      galleryId: "10",
      title: "The Lantern Keeper [English] [Decensored]",
      artists: ["Sample Artist"],
      language: "English",
      pageCount: 2,
    },
    {
      source: "nhentai",
      galleryId: "11",
      title: "Moth and Flame [English] [Decensored]",
      artists: ["Sample Artist"],
      language: "English",
      pageCount: 2,
    },
  ]);
  assert.equal(reports[0].matches.length, 1);
  assert.equal(reports[0].matches[0].betterEdition, true);
  assert.equal(
    reports[1].matches.length,
    1,
    "An already-uncensored copy is still a possible duplicate"
  );
  assert.equal(reports[1].matches[0].betterEdition, undefined);
  assert.deepEqual(
    [
      ...(await findOwnedWorkKeys([
        {
          source: "nhentai",
          galleryId: "10",
          title: "The Lantern Keeper [English] [Decensored]",
          artists: ["Sample Artist"],
          language: "English",
          pageCount: 2,
        },
      ])),
    ],
    ["nhentai:10"],
    "Recommendations hide a better edition; Better editions lists it"
  );
});

test("a decensored upload on the same source improves on an owned download", async () => {
  const owned: DoujinGallery = {
    source: "nhentai",
    galleryId: "1",
    title: "The Lantern Keeper [English]",
    artists: ["Sample Artist"],
    language: "English",
    tags: [],
    pages: ["a", "b"],
    pageCount: 2,
    previewPages: [],
  } as unknown as DoujinGallery;
  recordGalleryIdentity(owned);
  getDb()
    .insert(schema.ownedGalleries)
    .values({ source: "nhentai", galleryId: "1" })
    .run();
  const [report] = (
    await findDuplicateReports([
      {
        source: "nhentai",
        galleryId: "2",
        title: "The Lantern Keeper [English] [Decensored]",
        artists: ["Sample Artist"],
        language: "English",
        pageCount: 2,
      },
    ])
  ).reports;
  assert.equal(report.matches.length, 1);
  assert.equal(report.matches[0].betterEdition, true);
  const [plain] = (
    await findDuplicateReports([
      {
        source: "nhentai",
        galleryId: "3",
        title: "The Lantern Keeper [English]",
        artists: ["Sample Artist"],
        language: "English",
        pageCount: 2,
      },
    ])
  ).reports;
  assert.equal(plain.matches.length, 1, "A re-upload is a possible duplicate");
  assert.equal(plain.matches[0].confirmed, false);
  assert.equal(plain.matches[0].betterEdition, undefined);
});

test("Following checks and Discover badges compare no images", async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    requests.push(input instanceof Request ? input.url : String(input));
    return new Response("missing", { status: 404 });
  });
  archive("Lantern.cbz", "The Lantern Keeper [English]");
  addWatchedSearch("nhentai", 'artist:"sample artist"');
  await checkWatchedSearches(() => {});
  const found = {
    source: "nhentai" as const,
    galleryId: "50",
    title: "The Lantern Keeper [English] [Decensored]",
    artists: ["Sample Artist"],
    language: "English",
    pageCount: 2,
    tags: ["uncensored"],
    coverUrl: "https://t1.nhentai.net/galleries/50/thumb.webp",
  };
  results = [found];

  assert.equal((await checkWatchedSearches(() => {})).betterEditions, 1);
  const [report] = (await lookupLibraryMatches([found])).reports;

  assert.equal(report.matches[0].betterEdition, true);
  assert.deepEqual(requests, []);
});

test("Following records better-edition finds for Home and the feed", async () => {
  archive("Lantern.cbz", "The Lantern Keeper [English]");
  addWatchedSearch("nhentai", 'artist:"sample artist"');
  results = [];
  await checkWatchedSearches(() => {});
  results = [
    {
      source: "nhentai",
      galleryId: "50",
      title: "The Lantern Keeper [English] [Decensored]",
      artists: ["Sample Artist"],
      language: "English",
      pageCount: 2,
      tags: ["uncensored"],
    },
    {
      source: "nhentai",
      galleryId: "51",
      title: "Something New [English]",
      artists: ["Sample Artist"],
      language: "English",
      pageCount: 2,
      tags: [],
    },
  ];
  const result = await checkWatchedSearches(() => {});
  assert.equal(result.newGalleries, 2);
  assert.equal(result.betterEditions, 1);
  const feed = listGalleryFeed({ view: "inbox" });
  assert.equal(feed.betterEditionCount, 1);
  assert.deepEqual(
    feed.items.find((item) => item.galleryId === "50")?.betterEditionOf,
    { title: "The Lantern Keeper [English]" }
  );
  assert.equal(
    feed.items.find((item) => item.galleryId === "51")?.betterEditionOf,
    undefined
  );
  const direct = await findBetterEditions([
    {
      source: "nhentai",
      galleryId: "50",
      title: "The Lantern Keeper [English] [Decensored]",
      artists: ["Sample Artist"],
      language: "English",
      pageCount: 2,
    },
  ]);
  assert.equal(direct.get("nhentai:50")?.title, "The Lantern Keeper [English]");
});

const decensoredLantern = {
  source: "nhentai",
  galleryId: "60",
  title: "The Lantern Keeper [English] [Decensored]",
  artists: ["Sample Artist"],
  language: "English",
  pageCount: 2,
};

test("a Better Edition of two Owned Copies reports both, each with its archive location", async () => {
  const unmarked = archive("Lantern.cbz", "The Lantern Keeper [English]");
  const censored = archive(
    "Lantern (censored).cbz",
    "The Lantern Keeper [English] [Censored]"
  );
  const better = await findBetterEditions([decensoredLantern]);
  assert.deepEqual(
    better
      .get("nhentai:60")
      ?.ownedCopies.map(({ title, path: location }) => ({ title, location }))
      .toSorted((a, b) => a.title.localeCompare(b.title)),
    [
      { title: "The Lantern Keeper [English]", location: unmarked },
      { title: "The Lantern Keeper [English] [Censored]", location: censored },
    ]
  );
});

test("a gallery matching one earlier edition and one copy of its own edition is not a Better Edition", async () => {
  archive("Lantern.cbz", "The Lantern Keeper [English]");
  archive(
    "Lantern (uncensored).cbz",
    "The Lantern Keeper [English]",
    "uncensored"
  );
  const better = await findBetterEditions([decensoredLantern]);
  assert.equal(better.get("nhentai:60"), undefined);
  const { reports } = await lookupLibraryMatches([decensoredLantern]);
  assert.equal(reports[0].matches.length, 2, "Both copies still match");
  assert.equal(
    reports[0].matches.filter((match) => match.betterEdition).length,
    1,
    "Only the unmarked copy is an earlier edition"
  );
});

test("a copy downloaded through H-Tosho is reported once, with its archive location", async () => {
  const downloaded = archive(
    "The Lantern Keeper [nhentai-1].cbz",
    "The Lantern Keeper [English]"
  );
  recordGalleryIdentity({
    source: "nhentai",
    galleryId: "1",
    title: "The Lantern Keeper [English]",
    artists: ["Sample Artist"],
    language: "English",
    tags: [],
    pages: ["a", "b"],
    pageCount: 2,
    previewPages: [],
  } as unknown as DoujinGallery);
  getDb()
    .insert(schema.ownedGalleries)
    .values({ source: "nhentai", galleryId: "1" })
    .run();
  const better = await findBetterEditions([decensoredLantern]);
  assert.deepEqual(
    better
      .get("nhentai:60")
      ?.ownedCopies.map(({ title, path: location }) => ({ title, location })),
    [{ title: "The Lantern Keeper [English]", location: downloaded }]
  );
});

/** Another uncensored upload of the same work, with its own page count. */
const uncensored = (galleryId: string, pageCount: number) => ({
  ...decensoredLantern,
  galleryId,
  title: "The Lantern Keeper [English] [Uncensored]",
  pageCount,
});

test("a gallery is not a Better Edition while an uncensored copy of its work is owned, even when the two uncensored editions differ by a page or two", async () => {
  archive("Lantern.cbz", "The Lantern Keeper [English]", "", 20);
  archive(
    "Lantern (decensored).cbz",
    "The Lantern Keeper [English] [Decensored]",
    "",
    22
  );
  const better = await findBetterEditions([
    uncensored("61", 20),
    uncensored("62", 21),
    uncensored("63", 22),
  ]);
  assert.deepEqual([...better.keys()], []);

  // The card should not advertise an upgrade when a close uncensored copy exists.
  const { reports } = await lookupLibraryMatches([uncensored("61", 20)]);
  assert.equal(reports[0].matches.length, 2);
  assert.ok(reports[0].matches.some((match) => match.betterEdition));
  assert.ok(
    reports[0].matches.some(
      (match) =>
        !match.betterEdition && match.reasons.includes("Similar page count")
    )
  );
});

test("an owned uncensored copy of another work, or with far more pages, does not stand in the way of a Better Edition", async () => {
  archive("Lantern.cbz", "The Lantern Keeper [English]", "", 20);
  archive("Moth.cbz", "Moth and Flame [English] [Decensored]", "", 20);
  archive(
    "Lantern (complete).cbz",
    "The Lantern Keeper [English] [Decensored]",
    "",
    60
  );
  const better = await findBetterEditions([
    { ...decensoredLantern, pageCount: 20 },
  ]);
  assert.deepEqual([...better.keys()], ["nhentai:60"]);
});

/** A search result by the same artist whose edition only its title states. */
const upload = (galleryId: string, title: string) => ({
  ...decensoredLantern,
  source: "nhentai" as const,
  galleryId,
  title,
  tags: [],
});

test("an Edition Label written as a suffix is matched like a bracketed one, on either gallery", async () => {
  archive("Lantern.cbz", "The Lantern Keeper");
  archive("Moth.cbz", "Moth and Flame - Censored");
  const items = [
    upload("70", "The Lantern Keeper - Decensored Version"),
    upload("71", "The Lantern Keeper - Uncensored"),
    upload("72", "Moth and Flame (Decensored)"),
    upload("73", "Moth and Flame - Uncensored"),
    upload("74", "The Lantern Keeper 2 - Uncensored"),
  ];

  const better = await findBetterEditions(items);

  assert.deepEqual(
    [...better].map(([key, { title }]) => [key, title]),
    [
      ["nhentai:70", "The Lantern Keeper"],
      ["nhentai:71", "The Lantern Keeper"],
      ["nhentai:72", "Moth and Flame - Censored"],
      ["nhentai:73", "Moth and Flame - Censored"],
    ]
  );
  const { reports } = await lookupLibraryMatches(items);
  assert.deepEqual(
    reports.map(({ matches }) => matches.map((match) => match.betterEdition)),
    [[true], [true], [true], [true], []],
    "The Discover badge agrees"
  );
});

test("a work owned uncensored under a suffix label has no Better Edition, whichever way the label is written", async () => {
  archive("Lantern.cbz", "The Lantern Keeper");
  archive("Lantern (uncensored).cbz", "The Lantern Keeper - Uncensored");
  const better = await findBetterEditions([
    { ...decensoredLantern, title: "The Lantern Keeper (Decensored)" },
    {
      ...decensoredLantern,
      galleryId: "61",
      title: "The Lantern Keeper - Decensored Version",
    },
  ]);
  assert.deepEqual([...better.keys()], []);
});

test("suffix labels raise no duplicate warning for galleries that are no Better Edition", async () => {
  archive("Lantern.cbz", "The Lantern Keeper");
  archive("Moth.cbz", "Moth and Flame - Uncensored");
  // A download's check relies on an earlier scan.
  await findBetterEditions([decensoredLantern]);
  const { reports } = await findDuplicateReports([
    { ...decensoredLantern, title: "The Lantern Keeper - Censored" },
    { ...decensoredLantern, galleryId: "61", title: "Moth and Flame" },
    {
      ...decensoredLantern,
      galleryId: "62",
      title: "Moth and Flame (Decensored)",
    },
    {
      ...decensoredLantern,
      galleryId: "63",
      title: "Moth and Flame - Uncensored",
    },
  ]);
  assert.deepEqual(
    reports.map(({ matches }) => matches.map(({ title }) => title)),
    [[], [], [], ["Moth and Flame - Uncensored"]]
  );
});

test("Following recognises a Better Edition by its alternate title or a suffix label, and one already owned by its circle", async () => {
  archive("Lantern.cbz", "The Lantern Keeper");
  archive("Harbour.cbz", "Minato no Akari");
  archive("Moth.cbz", "Moth and Flame");
  // Owned uncensored, and credited to the circle.
  recordGalleryIdentity({
    source: "hitomi",
    galleryId: "1",
    title: "Moth and Flame [Uncensored]",
    artists: ["Sample Circle"],
    language: "English",
    tags: [],
    pageCount: 2,
  });
  getDb()
    .insert(schema.ownedGalleries)
    .values({ source: "hitomi", galleryId: "1" })
    .run();
  addWatchedSearch("nhentai", 'artist:"sample artist"');
  await checkWatchedSearches(() => {});
  results = [
    upload("50", "The Lantern Keeper - Decensored Version"),
    {
      ...upload("51", "The Harbour Light [Uncensored]"),
      titleAlt: "Minato no Akari",
    },
    {
      ...upload("52", "Moth and Flame [Uncensored]"),
      groups: ["Sample Circle"],
    },
  ];

  const result = await checkWatchedSearches(() => {});

  assert.equal(result.newGalleries, 3);
  assert.equal(result.betterEditions, 2);
  assert.deepEqual(
    listGalleryFeed({ view: "inbox" })
      .items.toSorted((a, b) => a.galleryId.localeCompare(b.galleryId))
      .map(({ galleryId, betterEditionOf }) => [
        galleryId,
        betterEditionOf?.title,
      ]),
    [
      ["50", "The Lantern Keeper"],
      ["51", "Minato no Akari"],
      ["52", undefined],
    ]
  );
});

/** Two names of one fictional work, put together into two-part titles. */
const [harbour, minato] = ["The Harbour Light", "Minato no Akari"];

test("a title in two parts matches a copy named after either part, whichever separator stands between them", async () => {
  // A page more than the upload, so no title rule for equal lengths applies.
  const files = [
    archive("Harbour.cbz", harbour, "", 21),
    archive("Moth.cbz", "Ga to Honoo - Moth and Flame", "", 21),
  ];
  const separated = ["|", " | ", " - ", " – ", " — ", " ~ ", " : "];
  const items = [
    ...separated.flatMap((separator) => [
      `${minato}${separator}${harbour} (Decensored)`,
      `[Sample Circle (Sample Artist)] ${harbour}${separator}${minato} [English] [Decensored]`,
    ]),
    "Moth and Flame [Uncensored]",
    "Ga to Honoo - Uncensored",
    "Ga to Honoo | The Flame's Moth (Uncensored)",
    "Ga to Honoo - Moth and Flame|The Flame's Moth (Uncensored)",
  ].map((title, index) => ({
    ...upload(String(100 + index), title),
    pageCount: 20,
  }));

  const better = await findBetterEditions(items);

  assert.deepEqual(
    items.map(({ galleryId, title }) => [
      title,
      better.get(`nhentai:${galleryId}`)?.ownedCopies.map((copy) => copy.path),
    ]),
    items.map(({ title }, index) => [
      title,
      [files[index < separated.length * 2 ? 0 : 1]],
    ])
  );
  const { reports } = await lookupLibraryMatches(items);
  assert.ok(
    reports.every(
      ({ matches }) => matches.length === 1 && matches[0].betterEdition
    ),
    "The Discover badge agrees"
  );
});

/** Whether a decensored upload is a Better Edition of a copy a page longer. */
const improves = (found: string, owned: string) =>
  betterEditionReasons(
    identity(`${found} (Decensored)`),
    identity(owned, { galleryId: "1", pageCount: 21 })
  ).length > 0;

test("two titles that each add a part of their own match only on a side of a pipe", () => {
  assert.ok(improves(`${minato} | ${harbour}`, `${minato} | The Pier Lamp`));
  assert.ok(improves(`${minato} - The Pier Lamp`, `${minato} | ${harbour}`));
  const story = `${minato} - Summer Tide`;
  assert.ok(improves(`${story} | ${harbour}`, `${story} | The Pier Lamp`));
  assert.ok(improves(`${story} | ${harbour}`, story));
  for (const separator of ["-", "–", "—", "~", ":"])
    assert.equal(
      improves(
        `${minato} ${separator} Summer Tide`,
        `${minato} ${separator} Winter Fog`
      ),
      false,
      `Two stories of one series, set apart by ${separator}`
    );
  assert.equal(
    improves(
      `${minato} - Summer Tide | ${harbour}`,
      `${minato} - Winter Fog | The Pier Lamp`
    ),
    false,
    "The shared part is only half of a side"
  );
});

/** A 20-page decensored upload. */
const item = (title: string, patch: Partial<DoujinSearchResult> = {}) => ({
  ...upload("1", `${title} (Decensored)`),
  pageCount: 20,
  ...patch,
});

test("sequels, other parts, short parts and other galleries' titles are not matched by a title in two parts", async () => {
  const copies = [
    harbour,
    "Tidal Song - The Calm",
    "Umi no Uta Zenpen | Song of the Sea",
    "Fuyu no Uta - Yuki Hen",
    "Evening Market - Full Color",
    "Old Lighthouse - After Story",
    "Third Floor 3 | Sangai 1",
    "Akari | Lamp",
    "Winter Garden",
    "Sample Artist - Paper Boats",
  ];
  copies.forEach((title, index) => archive(`${index}.cbz`, title, "", 21));
  const rejected: [string, DoujinSearchResult][] = [
    ["another number", item(`${minato} 2 | ${harbour} 2`)],
    ["a number on one side", item(`${minato} 2 | ${harbour}`)],
    ["numbers in another order", item("Night Lift 1 | Third Floor 3")],
    ["a chapter on one side", item(`${harbour} - Last Chapter`)],
    ["a volume on one side", item(`${harbour} - First Volume`)],
    ["a sequel on one side", item(`${harbour} - The Sequel`)],
    ["an extra on one side", item(`${harbour} - Summer Extra`)],
    ["a bonus on one side", item(`${harbour} ~ Omake`)],
    ["a story after it", item(`${harbour} - After Story`)],
    ["a part label on one side", item(`${minato} (Kouhen) | ${harbour}`)],
    ["a native part on one side", item(`港の灯 後編 | ${harbour}`)],
    ["a native part written together", item(`港の灯後編 | ${harbour}`)],
    ["a roman numeral on one side", item(`${minato} II | ${harbour}`)],
    ["the other half", item("Umi no Uta Kouhen | Song of the Sea")],
    ["another named arc", item("Fuyu no Uta - Hana Hen")],
    ["a colour label in common", item("Morning Market - Full Color")],
    ["only a part's name in common", item("New Lighthouse - After Story")],
    ["a part under six letters", item("Akari - Night Shift")],
    ["only the artist in common", item("Sample Artist - Paper Kites")],
    [
      "a sequel by its alternate title",
      item("Winter Garden | Snowy Yard", { titleAlt: "Fuyu no Niwa 2" }),
    ],
    [
      "another artist",
      item(`${minato} | ${harbour}`, { artists: ["Someone Else"] }),
    ],
    [
      "another language",
      item(`${minato} | ${harbour}`, { language: "Japanese" }),
    ],
    ["too many pages more", item(`${minato} | ${harbour}`, { pageCount: 24 })],
  ];
  const items = rejected.map(([, gallery], index) => ({
    ...gallery,
    galleryId: String(200 + index),
  }));
  const accepted = [
    `${minato} | ${harbour}`,
    "Tidal Song",
    "Umi no Uta Zenpen",
    "Third Floor 3 | Night Lift 1",
    "Winter Garden | Snowy Yard",
    "Paper Boats | Kami no Fune",
  ].map((title, index) => ({ ...item(title), galleryId: String(250 + index) }));

  const better = await findBetterEditions([...items, ...accepted]);

  assert.deepEqual(
    accepted
      .filter(({ galleryId }) => !better.has(`nhentai:${galleryId}`))
      .map(({ title }) => title),
    [],
    "The same copies are found by a title that fits"
  );

  assert.deepEqual(
    rejected
      .filter((_, index) => better.has(`nhentai:${200 + index}`))
      .map(([name]) => name),
    []
  );
});

test("a chapter, part or arc named by both titles, and ordinary words that look like one, do not keep two-part titles apart", async () => {
  const pairs = [
    ["Umi no Uta | Song of the Sea Ch. 2", "Umi no Uta | Sea Song Chapter 02"],
    ["Kaze no Uta (Zenpen) | Song of the Wind", "Kaze no Uta [Zenpen]"],
    ["Fuyu no Uta - Yuki Hen | The Winter Song", "Fuyu no Uta - Yuki Hen"],
    ["Boku to Neko | My Cat and I Go Out", "Boku to Neko"],
    ["Ame no Machi | Part of the Rain", "Ame no Machi"],
    ["Hoshi no Michi | After the Stars Fall", "Hoshi no Michi"],
    [
      "(C97) [Sample Circle (Sample Artist)] Yoru no Mori | Night Woods",
      "Yoru no Mori",
    ],
  ];
  pairs.forEach(([, owned], index) => archive(`${index}.cbz`, owned, "", 21));
  const better = await findBetterEditions(
    pairs.map(([title], index) => ({
      ...upload(String(300 + index), `${title} [Decensored]`),
      pageCount: 20,
    }))
  );
  assert.deepEqual(
    pairs
      .filter((_, index) => !better.has(`nhentai:${300 + index}`))
      .map(([title]) => title),
    []
  );
});

test("a work owned uncensored under one part of its title has no Better Edition", async () => {
  archive("Harbour.cbz", harbour);
  archive("Harbour (uncensored).cbz", `${minato} | ${harbour} (Uncensored)`);
  archive("Moth.cbz", "Moth and Flame");
  archive(
    "Moth 2 (uncensored).cbz",
    "Ga to Honoo 2 | Moth and Flame",
    "uncensored"
  );
  const better = await findBetterEditions([
    upload("60", `${harbour} [Decensored]`),
    upload("61", `${minato} - Uncensored`),
    upload("62", `${harbour} | The Lamp at the Pier [Uncensored]`),
    { ...upload("63", "Moth and Flame | Mushi [Uncensored]"), pageCount: 3 },
  ]);
  assert.deepEqual(
    [...better.keys()],
    ["nhentai:63"],
    "A sequel owned uncensored does not stand in the way"
  );
});

test("two-part titles raise no new duplicate warning, and recommendations judge them as before", async () => {
  archive("Harbour.cbz", harbour, "", 21);
  archive("Moth.cbz", "Ga to Honoo - Moth and Flame", "uncensored", 21);
  // A download's check relies on an earlier scan.
  await findBetterEditions([decensoredLantern]);
  const items = [
    `${minato} | ${harbour}`,
    `${minato} - ${harbour}`,
    "Moth and Flame",
    "Moth and Flame [Uncensored]",
    "Ga to Honoo ~ The Flame's Moth",
  ].map((title, index) => ({
    ...upload(String(80 + index), title),
    pageCount: 20,
  }));
  const { reports } = await findDuplicateReports(items);
  assert.deepEqual(
    reports.map(({ matches }) => matches.map(({ title }) => title)),
    [[], [], [], [], []]
  );
  assert.deepEqual(
    [...(await findOwnedWorkKeys(items))],
    ["nhentai:80"],
    "Only a side of a piped title counts there, as it did"
  );
});

test("Following recognises a Better Edition by either part of its title", async () => {
  archive("Harbour.cbz", harbour);
  addWatchedSearch("nhentai", 'artist:"sample artist"');
  await checkWatchedSearches(() => {});
  results = [
    { ...upload("50", `${minato} - ${harbour} [Uncensored]`), pageCount: 3 },
    { ...upload("51", `${minato} 2 - ${harbour} [Uncensored]`), pageCount: 3 },
  ];

  const result = await checkWatchedSearches(() => {});

  assert.equal(result.newGalleries, 2);
  assert.equal(result.betterEditions, 1);
  assert.deepEqual(
    listGalleryFeed({ view: "inbox" })
      .items.toSorted((a, b) => a.galleryId.localeCompare(b.galleryId))
      .map(({ betterEditionOf }) => betterEditionOf?.title),
    [harbour, undefined]
  );
});

test("a language code with a region, and the codes of the languages the Doujin Providers name, compare as that language", () => {
  for (const [code, name] of [
    ["en-US", "english"],
    ["en_GB", "english"],
    ["ja-JP", "japanese"],
    ["zh-CN", "chinese"],
    ["zh_Hant", "chinese"],
    ["pt-BR", "portuguese"],
    ["ru", "russian"],
    ["rus", "russian"],
    ["it", "italian"],
    ["vi", "vietnamese"],
    ["th", "thai"],
    ["id", "indonesian"],
    ["pl", "polish"],
    ["English", "english"],
    ["xx-YY", "xxyy"],
    ["und", ""],
    ["", ""],
  ])
    assert.equal(languageKey(code), name, code);
});
