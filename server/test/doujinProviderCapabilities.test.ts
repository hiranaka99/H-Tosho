/**
 * Doujin Provider capabilities, observed through the HTTP routes: every
 * Doujin Provider declares `watch`, so E-Hentai searches can be watched,
 * filtered, reviewed and followed like Hitomi and nHentai ones, once an
 * E-Hentai account is saved. Checks run against stand-in providers (no
 * network).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { WatchedGalleryFeed } from "../src/contracts/following.js";
import type {
  DoujinGallery,
  DoujinSearchResult,
} from "../src/downloader/types.js";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-capabilities-")
);
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { saveEhentaiAccount, removeEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
const { checkWatchedSearches } =
  await import("../src/services/watchedSearches.js");
const { setNotificationSettings } = await import("../src/services/settings.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const { setDownloaderSettings, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { api } = await import("../src/routes/api.js");
initDb();

const send = (method: string, route: string, body: unknown) =>
  api.request(route, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const post = (route: string, body: unknown) => send("POST", route, body);

function saveAccount(): void {
  saveEhentaiAccount({
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
}

let galleryId = 0;
function downloaded(source: "hitomi" | "nhentai" | "ehentai", artist: string) {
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
  getDb().insert(schema.ownedGalleries).values({ source, galleryId: id }).run();
}

function result(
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

/** What each stand-in provider returns, and the queries it was sent. */
const respond: Record<"hitomi" | "ehentai", DoujinSearchResult[]> = {
  hitomi: [],
  ehentai: [],
};
const searched: Record<string, string[]> = {};
const original = { ...doujinProviders };
for (const source of ["hitomi", "ehentai"] as const)
  doujinProviders[source] = {
    ...original[source],
    async getGallery() {
      throw new Error("Following must not hydrate galleries");
    },
    async search(query: string) {
      (searched[source] ??= []).push(query);
      return respond[source];
    },
  };
after(() => Object.assign(doujinProviders, original));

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

async function feed(query = ""): Promise<WatchedGalleryFeed> {
  const response = await api.request(`/watched-searches/feed${query}`);
  assert.equal(response.status, 200, query);
  return (await readJson(response)) as WatchedGalleryFeed;
}

beforeEach((t) => {
  // beforeEach runs once per test, so its context is that test's TestContext.
  (t as TestContext).mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  for (const table of [
    schema.galleryTags,
    schema.ownedGalleries,
    schema.watchedSearchSeen,
    schema.watchedSearchNew,
    schema.watchedSearches,
  ])
    getDb().delete(table).run();
  setNotificationSettings({ discord: { enabled: false, webhookUrl: "" } });
  galleryId = 0;
  respond.hitomi = [];
  respond.ehentai = [];
  for (const key of Object.keys(searched)) delete searched[key];
  removeEhentaiAccount(getAccountRevision());
});

test("creating an E-Hentai watch needs a saved account, like no other provider", async () => {
  const refused = await post("/watched-searches", {
    source: "ehentai",
    query: 'artist:"someone$"',
  });
  assert.equal(refused.status, 400);
  assert.match((await readJson(refused)).error, /E-Hentai account/);
  for (const source of ["hitomi", "nhentai"]) {
    const created = await post("/watched-searches", {
      source,
      query: "artist:someone",
    });
    assert.equal(created.status, 201, source);
  }

  saveAccount();
  const created = await post("/watched-searches", {
    source: "ehentai",
    query: 'artist:"someone$"',
  });
  assert.equal(created.status, 201);
  const watch = await readJson(created);
  assert.equal(watch.source, "ehentai");
  assert.equal(watch.query, 'artist:"someone$" language:"english$"');
  assert.equal(watch.needsAccount, false);
  const listed = await readJson(await api.request("/watched-searches"));
  assert.deepEqual(listed.map((w: { source: string }) => w.source).toSorted(), [
    "ehentai",
    "hitomi",
    "nhentai",
  ]);
});

async function suggestions(): Promise<[string, string][]> {
  const response = await api.request("/watched-searches/suggestions");
  assert.equal(response.status, 200);
  return (
    (await readJson(response)).items as { artist: string; source: string }[]
  ).map((item) => [item.artist, item.source]);
}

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
  const followed = await post("/watched-searches/suggestions/follow", {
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

  const followed = await post("/watched-searches/suggestions/follow", {
    artist: "Only On Ehentai",
    source: "ehentai",
  });
  assert.equal(followed.status, 201);
  assert.equal((await readJson(followed)).source, "ehentai");

  await findOnSecondCheck(
    { hitomi: [], ehentai: [result("ehentai", "100-0123456789")] },
    {
      hitomi: [],
      ehentai: [
        result("ehentai", "100-0123456789"),
        result("ehentai", "200-abcdef0123"),
      ],
    }
  );
  const [find] = (await feed("?source=ehentai")).items;
  assert.equal(find?.galleryId, "200-abcdef0123");
  // The find keeps its own gallery link, which a download is started from.
  assert.equal(find?.url, "https://exhentai.org/g/200/abcdef0123/");

  const reviewed = await post("/watched-searches/review", {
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
});

test("the feed filters to E-Hentai, and review takes E-Hentai finds in mixed batches", async () => {
  saveAccount();
  for (const [source, query] of [
    ["hitomi", "artist:mixed"],
    ["ehentai", 'artist:"mixed$"'],
  ])
    assert.equal(
      (await post("/watched-searches", { source, query })).status,
      201
    );
  await findOnSecondCheck(
    { hitomi: [], ehentai: [] },
    {
      hitomi: [result("hitomi", "7")],
      ehentai: [result("ehentai", "300-0123456789")],
    }
  );
  // Home shows the unfiltered inbox: both providers' finds.
  assert.deepEqual(
    (await feed()).items
      .map((item) => `${item.source}:${item.galleryId}`)
      .toSorted(),
    ["ehentai:300-0123456789", "hitomi:7"]
  );
  assert.deepEqual(
    (await feed("?source=ehentai")).items.map((item) => item.galleryId),
    ["300-0123456789"]
  );

  const batch = [
    { source: "hitomi", galleryId: "7" },
    { source: "ehentai", galleryId: "300-0123456789" },
  ];
  assert.equal(
    (await post("/watched-searches/review", { items: batch, reviewed: true }))
      .status,
    200
  );
  assert.deepEqual((await feed()).items, []);
  assert.equal(
    (await post("/watched-searches/review", { items: batch, reviewed: false }))
      .status,
    200
  );
  assert.equal((await feed()).items.length, 2);
});

test("E-Hentai finds are announced on Discord like other providers' finds", async (t) => {
  saveAccount();
  const created = await post("/watched-searches", {
    source: "ehentai",
    query: 'artist:"announced$"',
  });
  const watch = await readJson(created);
  const patched = await send("PATCH", `/watched-searches/${watch.id}`, {
    expectedRevision: watch.revision,
    notificationMode: "immediate",
  });
  assert.equal(patched.status, 200);
  Object.assign(respond, { ehentai: [] });
  await checkWatchedSearches(() => {});

  setNotificationSettings({
    discord: {
      enabled: true,
      webhookUrl: "https://discord.com/api/webhooks/fixture",
    },
  });
  const messages: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: unknown, init?: RequestInit) => {
      assert.match(String(input), /^https:\/\/discord\.com\/api\/webhooks\//);
      messages.push(String(init?.body));
      return Response.json({ id: "discord-receipt" });
    }
  );
  respond.ehentai = [result("ehentai", "400-0123456789", "Announced Gallery")];
  const checked = await checkWatchedSearches(() => {});
  assert.equal(checked.notified, 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /Announced Gallery/);
});

test("an updated E-Hentai gallery version is a possible duplicate of the owned earlier version", async () => {
  // The earlier version was downloaded into the library.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-eh-library-"));
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: folder });
  fs.writeFileSync(
    path.join(folder, "Moth and Flame.cbz"),
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          "<ComicInfo><Title>Moth and Flame [English]</Title><Artist>Sample Artist</Artist><LanguageISO>en</LanguageISO><Web>https://e-hentai.org/g/500/0123456789/</Web></ComicInfo>"
        ),
      },
      { name: "001.jpg", data: Buffer.from("image") },
      { name: "002.jpg", data: Buffer.from("image") },
    ])
  );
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
  const response = await post("/downloads/duplicates", {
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
