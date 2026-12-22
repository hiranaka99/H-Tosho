import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { scanJob } from "./helpers/scanKavita.js";
import { until } from "./helpers/waiting.js";
import { asWebApp } from "./helpers/webApp.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-doujin-"));
process.env.HTOSHO_DATA_DIR = dataDir;
delete process.env.DO_NOT_TRACK;
// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { createApp } = await import("../src/app.js");
const { doujinFeaturesOn, getDownloaderSettings, setDoujinFeatures } =
  await import("../src/services/settings.js");
const { mediaProxyUrl } = await import("../src/downloader/publicCovers.js");
const { runJob } = await import("../src/jobs/executor.js");
const { DownloadQueue } = await import("../src/downloader/engine.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { startRecommendationPreloading } =
  await import("../src/services/recommendations.js");

const original = { ...doujinProviders };
initDb();
after(() => {
  Object.assign(doujinProviders, original);
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => Object.assign(doujinProviders, original));

const app = asWebApp(createApp({ webDist: null }));
let session = "";
async function call(method: string, url: string, body?: unknown) {
  const response = await app.request(`/api${url}`, {
    method,
    headers: { "content-type": "application/json", cookie: session },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  session = response.headers.get("set-cookie")?.split(";", 1)[0] ?? session;
  const reply: unknown = await response.json();
  return { status: response.status, reply };
}
const offReason = {
  error: "The doujinshi features are off. Turn them on in Settings → Sources.",
};
const media = (url: string) =>
  app.request(mediaProxyUrl(url), { headers: { cookie: session } });
const account = { username: "owner", password: "correct horse" };
const signedIn = (doujinFeatures: string) => ({
  authenticated: true,
  username: "owner",
  doujinFeatures,
});

test("a new account starts without an answer, and only a signed-in browser is told it", async () => {
  assert.deepEqual((await call("GET", "/auth/status")).reply, {
    setupRequired: true,
    showUsageNotice: true,
    authenticated: false,
    username: null,
    doujinFeatures: null,
  });
  assert.deepEqual(
    (await call("POST", "/auth/setup", account)).reply,
    signedIn("unanswered")
  );

  assert.deepEqual(await call("GET", "/recommendations"), {
    status: 403,
    reply: offReason,
  });
  assert.equal(
    (await call("PUT", "/settings/doujin-features", { enabled: "yes" })).status,
    400
  );
  for (const [enabled, state] of [
    [false, "off"],
    [true, "on"],
  ] as const) {
    assert.deepEqual(
      (await call("PUT", "/settings/doujin-features", { enabled })).reply,
      { ok: true, doujinFeatures: state }
    );
    assert.deepEqual((await call("GET", "/auth/status")).reply, {
      setupRequired: false,
      ...signedIn(state),
    });
    assert.deepEqual(
      (await call("POST", "/auth/login", account)).reply,
      signedIn(state)
    );
  }
});

test("Tasks that search Doujin Providers are refused while the features are off", async () => {
  setDoujinFeatures(false);
  for (const type of [
    "check-watched-searches",
    "find-better-editions",
  ] as const)
    await assert.rejects(
      runJob(scanJob(type), () => {}),
      {
        message:
          "The doujinshi features are off. Turn them on in Settings → Sources.",
      }
    );
});

test("turning the features off lets a running download finish and holds the queued one", async () => {
  setDoujinFeatures(true);
  const requested: string[] = [];
  const page = Promise.withResolvers<void>();
  doujinProviders.hitomi = {
    ...original.hitomi,
    async getGallery(galleryId) {
      requested.push(galleryId);
      return {
        source: "hitomi",
        galleryId,
        title: `Gallery ${galleryId}`,
        tags: [],
        artists: [],
        pages: ["https://example.test/1.jpg"],
        async downloadPage(_index, destPath) {
          await page.promise;
          await fs.promises.writeFile(destPath, "page");
          return { bytes: 4, ext: "jpg" };
        },
      };
    },
  };
  const queue = new DownloadQueue(
    () => ({
      ...getDownloaderSettings(),
      downloadDirectory: path.join(dataDir, "out"),
      maxConcurrentDownloads: 1,
    }),
    () => !doujinFeaturesOn()
  );
  const running = queue.enqueue("hitomi", "running", null);
  const waiting = queue.enqueue("hitomi", "waiting", null);
  await until(() => requested.length === 1, "the first download to start");

  setDoujinFeatures(false);
  page.resolve();
  await until(
    () =>
      queue.get(running)?.status === "completed" && !queue.isRunning(running),
    "the running download to finish"
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queue.get(waiting)?.status, "queued");
  assert.deepEqual(requested, ["running"]);

  setDoujinFeatures(true);
  queue.onSettingsChanged();
  await until(
    () => queue.get(waiting)?.status === "completed",
    "the queued download to finish"
  );
  await queue.shutdown();
});

test("a preparation cut short warms no covers and is not kept as the day's picks", async () => {
  const cutShort = Promise.withResolvers<void>();
  let searches = 0;
  doujinProviders.hitomi = {
    ...original.hitomi,
    async search() {
      const n = searches++;
      if (!stopped) {
        await cutShort.promise;
        return [];
      }
      return Array.from({ length: 30 }, (_, index) => ({
        source: "hitomi" as const,
        galleryId: `${n}${index}`,
        title: `Gallery ${n} ${index}`,
        artists: [`Artist ${n} ${index}`],
        tags: [],
        coverUrl: `https://example.test/${n}-${index}.jpg`,
      }));
    },
  };
  const warmed: { by: string; covers: number }[] = [];
  const warmer = (by: string) => async (urls: string[]) => {
    warmed.push({ by, covers: urls.length });
    return { loaded: urls.length, failed: 0 };
  };
  let stopped = false;
  const stop = startRecommendationPreloading(warmer("first"));
  await until(() => searches > 0, "the preloading to search");
  stop();
  stopped = true;
  cutShort.resolve();

  const stopAgain = startRecommendationPreloading(warmer("second"));
  await until(() => warmed.length > 0, "the next start to warm covers");
  stopAgain();
  assert.deepEqual(
    warmed.map(({ by }) => by),
    ["second"]
  );
  assert.ok(warmed[0].covers > 0, "the day's picks must be complete");
});

test("HTTP gallery requests are refused with a clear reason while off, while metadata routes keep working", async (t) => {
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response("cover", { headers: { "content-type": "image/jpeg" } })
  );
  setDoujinFeatures(false);
  const failed = getDb()
    .insert(schema.jobs)
    .values({
      type: "find-better-editions",
      status: "failed",
      payloadJson: JSON.stringify({ seriesId: 1 }),
    })
    .run();
  const refused: [string, string, unknown?][] = [
    ["POST", "/jobs/" + String(failed.lastInsertRowid) + "/retry"],
    ["GET", "/doujin/providers"],
    ["POST", "/doujin/search", { source: "hitomi", query: "artist:test" }],
    ["POST", "/doujin/search/unified", { query: "artist:test" }],
    ["POST", "/doujin/suggestions", { source: "hitomi", query: "art" }],
    ["POST", "/doujin/gallery", { source: "hitomi", idOrUrl: "123" }],
    ["GET", "/doujin/better-editions"],
    ["GET", "/doujin/better-editions/count"],
    ["POST", "/doujin/better-editions/search", { seriesId: 1 }],
    ["GET", "/doujin/better-editions/libraries"],
    ["GET", "/recommendations"],
    ["POST", "/recommendations"],
    ["POST", "/recommendations/refresh"],
    ["GET", "/recommendations/settings"],
    ["GET", "/recommendations/feedback"],
    ["GET", "/watched-searches"],
    ["POST", "/watched-searches", { source: "hitomi", query: "artist:test" }],
    ["GET", "/watched-searches/feed"],
    ["POST", "/watched-searches/check", {}],
    ["GET", "/watched-search-folders"],
    ["GET", "/downloads"],
    ["GET", "/downloads/history"],
    ["GET", "/downloads/completed"],
    ["GET", "/downloads/events"],
    ["POST", "/downloads", { source: "hitomi", galleryId: "123" }],
    [
      "POST",
      "/downloads/duplicates",
      { items: [{ source: "hitomi", galleryId: "123" }] },
    ],
    [
      "POST",
      "/downloads/library-matches",
      {
        items: [
          { source: "hitomi", galleryId: "123", title: "Test", artists: [] },
        ],
      },
    ],
    ["PUT", "/settings/watched-search-interval", { minutes: 30 }],
    ["GET", "/settings/downloader"],
    ["PUT", "/settings/downloader", getDownloaderSettings()],
    ["GET", "/settings/ehentai"],
    ["PUT", "/settings/ehentai", { site: "e-hentai" }],
    ["POST", "/settings/ehentai/test", { mode: "saved" }],
    ["DELETE", "/settings/ehentai", { expectedRevision: 0 }],
    ["POST", "/jobs", { type: "find-better-editions", seriesId: 1 }],
    ["POST", "/jobs", { type: "check-watched-searches", mode: "manual" }],
    [
      "POST",
      "/jobs",
      {
        type: "merge-series",
        seriesId: 1,
        downloads: [
          { source: "hitomi", galleryId: "123", title: "Test", chapter: "1" },
        ],
      },
    ],
  ];
  for (const [method, url, body] of refused) {
    const { status, reply } = await call(method, url, body);
    assert.equal(status, 403, `${method} ${url} should be 403`);
    assert.deepEqual(reply, offReason, `${method} ${url} should explain why`);
  }

  for (const url of [
    "https://a1.gold-usergeneratedcontent.net/1234/abc.webp",
    "https://t1.nhentai.net/galleries/1/thumb.jpg",
    "https://ehgt.org/t/00/00/123.jpg",
    "https://e-hentai.org/s/0123456789/123-1",
  ]) {
    const response = await media(url);
    assert.equal(response.status, 403, url);
    assert.deepEqual(await response.json(), offReason);
  }
  assert.equal((await media("https://example.invalid/cover.jpg")).status, 400);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(
    (await media("https://uploads.mangadex.org/covers/1/test.jpg")).status,
    200
  );
  assert.equal(fetch.mock.callCount(), 1);

  for (const [method, url, body] of [
    ["GET", "/providers"],
    ["GET", "/settings"],
    ["GET", "/settings/library-path-mappings"],
    ["PUT", "/settings/library-path-mappings", { libraryPathMappings: [] }],
    ["GET", "/home/matches"],
    ["GET", "/home/updates"],
    ["GET", "/home/activity"],
  ] as [string, string, unknown?][]) {
    const { status } = await call(method, url, body);
    assert.equal(status, 200, `${method} ${url} should stay allowed`);
  }
});

test("turning doujinshi features off hides download activity and turning them back on restores follows, history and downloads", async () => {
  const db = getDb();
  db.insert(schema.syncHistory)
    .values({
      kavitaSeriesId: 42,
      seriesTitle: "Kept Manga",
      action: "matched",
    })
    .run();
  db.insert(schema.watchedSearches)
    .values({ source: "hitomi", query: "artist:kept_artist" })
    .run();
  db.insert(schema.downloadQueue)
    .values({
      source: "hitomi",
      galleryId: "kept-1",
      title: "Kept Download",
      status: "completed",
      finishedAt: "2026-10-01T12:00:00Z",
    })
    .run();

  setDoujinFeatures(true);
  const stream = await app.request("/api/downloads/events", {
    headers: { cookie: session },
  });
  assert.ok(stream.body);
  const reader = stream.body.getReader();
  assert.equal((await reader.read()).done, false);
  const activity = await app.request("/api/home/activity", {
    headers: { cookie: session },
  });
  setDoujinFeatures(false);
  assert.equal((await reader.read()).done, true);
  const tag = activity.headers.get("etag");
  assert.ok(tag);
  const revalidated = await app.request("/api/home/activity", {
    headers: {
      cookie: session,
      "if-none-match": tag,
    },
  });
  assert.equal(revalidated.status, 200);
  const offActivity = await call("GET", "/home/activity");
  assert.equal(offActivity.status, 200);
  const offItems = offActivity.reply as { action: string; title: string }[];
  assert.ok(offItems.some((item) => item.title === "Kept Manga"));
  assert.ok(
    !offItems.some((item) => item.action === "downloaded"),
    "download activity is hidden while doujinshi features are off"
  );

  setDoujinFeatures(true);
  const onActivity = await call("GET", "/home/activity");
  assert.equal(onActivity.status, 200);
  const onItems = onActivity.reply as { action: string; title: string }[];
  assert.ok(onItems.some((item) => item.title === "Kept Download"));

  const watches = await call("GET", "/watched-searches");
  assert.equal(watches.status, 200);
  assert.ok(
    (watches.reply as { query: string }[]).some(
      (w) => w.query === "artist:kept_artist"
    )
  );

  const downloads = await call("GET", "/downloads");
  assert.equal(downloads.status, 200);
  assert.ok(
    (downloads.reply as { galleryId: string }[]).some(
      (d) => d.galleryId === "kept-1"
    )
  );

  const history = await call("GET", "/downloads/history");
  assert.equal(history.status, 200);
  assert.ok(
    (history.reply as { items: { galleryId: string }[] }).items.some(
      (d) => d.galleryId === "kept-1"
    )
  );
});
