import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import Database from "better-sqlite3";
import { readJson } from "./helpers/json.js";
import { apiCompression } from "../src/lib/httpCompress.js";
import { asWebApp } from "./helpers/webApp.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-caching-"));
process.env.HTOSHO_DATA_DIR = path.join(root, "data");
const { initDb, getDb, schema, closeDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
const { createApp, staticCacheControl } = await import("../src/app.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();
(await import("../src/services/settings.js")).setDoujinFeatures(true);
after(() => {
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

const completed = (etag?: string) =>
  api.request("/downloads/completed", {
    headers: etag ? { "If-None-Match": etag } : {},
  });

test("completed gallery badges revalidate until completion, retry or removal", async () => {
  const initial = await completed();
  const emptyTag = initial.headers.get("etag");
  assert.ok(emptyTag);
  assert.equal(initial.headers.get("cache-control"), "private, no-cache");
  const baseline = (await initial.json()) as unknown[];
  const queue = schema.downloadQueue;
  const db = getDb();
  const gallery = { source: "hitomi", galleryId: "badge", title: "本" };
  const { id } = db
    .insert(queue)
    .values({
      ...gallery,
      status: "queued",
      outputFormat: "cbz",
    })
    .returning({ id: queue.id })
    .get();
  const unchanged = await completed(emptyTag);
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.body, null);
  assert.equal(unchanged.headers.get("etag"), emptyTag);

  const row = eq(queue.id, id);
  const finishedAt = "2026-01-01T00:00:00Z";
  const finish = () =>
    db.update(queue).set({ status: "completed", finishedAt }).where(row).run();
  finish();
  const first = await completed(emptyTag);
  assert.equal(first.status, 200);
  const tag = first.headers.get("etag");
  assert.ok(tag && tag !== emptyTag);
  assert.deepEqual(await first.json(), [
    { ...gallery, finishedAt },
    ...baseline,
  ]);
  assert.equal((await completed(tag)).status, 304);
  assert.deepEqual(await (await completed()).json(), [
    { ...gallery, finishedAt },
    ...baseline,
  ]);

  db.update(queue).set({ status: "queued" }).where(row).run();
  const retry = await completed(tag);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), baseline);

  finish();
  const next = await completed();
  const nextTag = next.headers.get("etag");
  assert.ok(nextTag);
  db.delete(queue).where(row).run();
  const removed = await completed(nextTag);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), baseline);
});

test("Following polls skip SQLite reads until a watch, folder or discovery changes", async (t) => {
  const paths = [
    "/watched-searches",
    "/watched-searches?includeResults=false",
    "/watched-search-folders",
    "/watched-searches/feed",
    "/watched-searches/feed?view=history",
    "/watched-searches/new?limit=1",
    "/watched-searches/new?limit=2",
  ];
  const tags = new Map<string, string>();
  const prepare = t.mock.method(Database.prototype, "prepare");
  async function poll() {
    for (const url of paths) {
      const previous = tags.get(url);
      const fresh = await api.request(url, {
        headers: previous ? { "If-None-Match": previous } : {},
      });
      assert.equal(fresh.status, 200, url);
      const tag = fresh.headers.get("etag");
      assert.ok(tag?.startsWith("W/"), url);
      assert.notEqual(tag, previous, url);
      assert.equal(fresh.headers.get("cache-control"), "no-cache");
      tags.set(url, tag!);
      prepare.mock.resetCalls();
      const idle = await api.request(url, {
        headers: { "If-None-Match": tag! },
      });
      assert.equal(idle.status, 304, url);
      assert.equal(idle.headers.get("etag"), tag);
      assert.equal(await idle.text(), "");
      assert.deepEqual(
        prepare.mock.calls
          .map((call) => call.arguments[0])
          .filter((query) => query.includes("watched_search")),
        [],
        url
      );
    }
    assert.equal(new Set(tags.values()).size, paths.length);
  }
  const db = getDb();
  await poll();
  const watch = { source: "hitomi", query: "artist:cache" };
  const searchId = Number(
    db.insert(schema.watchedSearches).values(watch).run().lastInsertRowid
  );
  await poll();
  db.update(schema.watchedSearches).set({ lastResultsJson: "[]" }).run();
  await poll();
  db.insert(schema.watchedSearchFolders)
    .values({ name: "Folder", position: 0 })
    .run();
  await poll();
  db.update(schema.watchedSearchFolders).set({ name: "Renamed" }).run();
  await poll();
  db.insert(schema.watchedSearchNew)
    .values({
      ...watch,
      searchId,
      galleryId: "1",
      title: "New",
      foundAt: "2026-01-01",
    })
    .run();
  await poll();
  db.update(schema.watchedSearchNew)
    .set({ betterEditionJson: '{"title":"Owned"}' })
    .run();
  await poll();
  const feedUrl = "/watched-searches/feed";
  const feed = async () => readJson(await api.request(feedUrl));
  assert.equal((await feed()).betterEditionCount, 1);
  db.update(schema.watchedSearchNew).set({ reviewedAt: "2026-02-01" }).run();
  await poll();
  assert.equal((await feed()).betterEditionCount, 0);
  db.delete(schema.watchedSearchNew).run();
  db.delete(schema.watchedSearchFolders).run();
  db.delete(schema.watchedSearches).run();
  await poll();
});

test("download covers revalidate by ETag and repeat requests return identical bytes", async () => {
  const archive = path.join(root, "cover.cbz");
  fs.writeFileSync(
    archive,
    buildZip([
      { name: "1.jpg", data: Buffer.from("first-page") },
      { name: "2.jpg", data: Buffer.from("second") },
    ])
  );
  const id = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "cover-etag",
        status: "completed",
        outputFormat: "cbz",
        outputPath: archive,
      })
      .run().lastInsertRowid
  );
  const first = await api.request(`/downloads/${id}/cover`);
  assert.equal(first.status, 200);
  const etag = first.headers.get("etag");
  assert.ok(etag);
  assert.equal(first.headers.get("cache-control"), "private, max-age=86400");
  assert.equal(Buffer.from(await first.arrayBuffer()).toString(), "first-page");
  const cached = await api.request(`/downloads/${id}/cover`);
  assert.equal(cached.headers.get("etag"), etag);
  assert.equal(
    Buffer.from(await cached.arrayBuffer()).toString(),
    "first-page"
  );
  const revalidated = await api.request(`/downloads/${id}/cover`, {
    headers: { "If-None-Match": `W/${etag}` },
  });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers.get("etag"), etag);

  // Rewriting the archive changes its tag; the old one no longer validates.
  fs.writeFileSync(
    archive,
    buildZip([{ name: "1.jpg", data: Buffer.from("replaced-page") }])
  );
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(archive, later, later);
  const changed = await api.request(`/downloads/${id}/cover`, {
    headers: { "If-None-Match": etag! },
  });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), etag);
  assert.equal(
    Buffer.from(await changed.arrayBuffer()).toString(),
    "replaced-page"
  );
});

test("folder covers are tagged by content", async () => {
  const folder = path.join(root, "folder-cover");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "1.png"), "png-one");
  const id = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "cover-folder-etag",
        status: "completed",
        outputFormat: "folder",
        outputPath: folder,
      })
      .run().lastInsertRowid
  );
  const first = await api.request(`/downloads/${id}/cover`);
  const etag = first.headers.get("etag")!;
  assert.equal(
    (
      await api.request(`/downloads/${id}/cover`, {
        headers: { "If-None-Match": etag },
      })
    ).status,
    304
  );
  fs.writeFileSync(path.join(folder, "1.png"), "png-two");
  const changed = await api.request(`/downloads/${id}/cover`, {
    headers: { "If-None-Match": etag },
  });
  assert.equal(changed.status, 200);
  assert.equal(Buffer.from(await changed.arrayBuffer()).toString(), "png-two");
});

test("SPA shell is compressed once, negotiated, and revalidated by ETag", async () => {
  const webDist = path.join(root, "web");
  fs.mkdirSync(webDist, { recursive: true });
  const html = "<html>" + "shell ".repeat(200) + "</html>";
  fs.writeFileSync(path.join(webDist, "index.html"), html);
  const app = createApp({ webDist });
  for (const url of ["/", "/index.html", "/settings"]) {
    const br = await app.request(url, {
      headers: { "Accept-Encoding": "gzip, br" },
    });
    assert.equal(br.status, 200);
    assert.equal(br.headers.get("content-encoding"), "br");
    assert.equal(br.headers.get("cache-control"), "no-cache");
    assert.match(br.headers.get("vary")!, /Accept-Encoding/);
    assert.equal(
      brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString(),
      html
    );
  }
  const gz = await app.request("/library", {
    headers: { "Accept-Encoding": "gzip, br;q=0" },
  });
  assert.equal(gz.headers.get("content-encoding"), "gzip");
  assert.equal(
    gunzipSync(Buffer.from(await gz.arrayBuffer())).toString(),
    html
  );
  const plain = await app.request("/library");
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.equal(await plain.text(), html);
  const etag = plain.headers.get("etag")!;
  assert.equal(
    (await app.request("/library", { headers: { "If-None-Match": etag } }))
      .status,
    304
  );
});

test("static cache policy: hashed assets and versioned files are immutable, public images cache a day", () => {
  const year = "public, max-age=31536000, immutable";
  assert.equal(
    staticCacheControl("/assets/index-abcdefgh.js", undefined),
    year
  );
  assert.equal(
    staticCacheControl("/assets/logo-AbC_12-x.png", undefined),
    year
  );
  assert.equal(
    staticCacheControl("/assets/inter-abcdefgh.woff2", undefined),
    year
  );
  assert.equal(staticCacheControl("/h-tosho-icon.png", "26b1c759"), year);
  assert.equal(
    staticCacheControl("/h-tosho-icon.png", undefined),
    "public, max-age=86400"
  );
  assert.equal(
    staticCacheControl("/ehentai.svg", undefined),
    "public, max-age=86400"
  );
  assert.equal(
    staticCacheControl("/fonts/inter-var.woff2", undefined),
    "public, max-age=604800"
  );
  assert.equal(staticCacheControl("/index.html", "x"), "no-cache");
  assert.equal(
    staticCacheControl("/manifest.webmanifest", undefined),
    "no-cache"
  );
});

function observeArchiveReads(t: TestContext, archive: string) {
  let stats = 0;
  let reads = 0;
  const { open, stat: statPath } = fs.promises;
  t.mock.method(fs.promises, "stat", (...args: Parameters<typeof statPath>) => {
    if (args[0] === archive) stats++;
    return statPath(...args);
  });
  t.mock.method(
    fs.promises,
    "open",
    async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (args[0] === archive) {
        const { stat, read } = handle;
        t.mock.method(handle, "stat", (...options: Parameters<typeof stat>) => {
          stats++;
          return stat.apply(handle, options);
        });
        t.mock.method(handle, "read", (...options: Parameters<typeof read>) => {
          reads++;
          return read.apply(handle, options);
        });
      }
      return handle;
    }
  );
  return () => ({ stats, reads });
}

test("/cbz/page uses one stat and revalidates via ETag without reading the archive", async (t) => {
  const archive = path.join(root, "page-etag.cbz");
  fs.writeFileSync(
    archive,
    buildZip([{ name: "001.jpg", data: Buffer.from("cbz-page-bytes") }])
  );
  const query = `path=${encodeURIComponent(archive)}&name=001.jpg`;
  const readCounts = observeArchiveReads(t, archive);
  const first = await api.request(`/cbz/page?${query}`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "image/jpeg");
  const etag = first.headers.get("etag");
  assert.ok(etag);
  assert.equal(
    Buffer.from(await first.arrayBuffer()).toString(),
    "cbz-page-bytes"
  );
  const firstCounts = readCounts();
  assert.equal(firstCounts.stats, 1);

  const revalidated = await api.request(`/cbz/page?${query}`, {
    headers: { "If-None-Match": etag },
  });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers.get("etag"), etag);
  assert.equal((await revalidated.arrayBuffer()).byteLength, 0);
  assert.deepEqual(readCounts(), { stats: 2, reads: firstCounts.reads });
});

test("/cbz/images lists pages in reading order with one stat", async (t) => {
  const archive = path.join(root, "image-list.CBZ");
  fs.writeFileSync(
    archive,
    buildZip([
      { name: "10.png", data: Buffer.from("ten") },
      { name: "2.jpg", data: Buffer.from("two") },
      { name: "ComicInfo.xml", data: Buffer.from("<ComicInfo/>") },
      { name: "__MACOSX/._2.jpg", data: Buffer.from("metadata") },
    ])
  );
  const readCounts = observeArchiveReads(t, archive);

  const response = await api.request(
    `/cbz/images?path=${encodeURIComponent(archive)}`
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    path: archive,
    images: ["2.jpg", "10.png"],
  });
  assert.equal(readCounts().stats, 1);
});

test("/cbz/comicinfo parses embedded metadata with one stat", async (t) => {
  const archive = path.join(root, "comicinfo.cbz");
  const raw =
    "<ComicInfo><Title>Sample &amp; Co.</Title><Number>2</Number></ComicInfo>";
  fs.writeFileSync(
    archive,
    buildZip([{ name: "ComicInfo.xml", data: Buffer.from(raw) }])
  );
  const readCounts = observeArchiveReads(t, archive);

  const response = await api.request(
    `/cbz/comicinfo?path=${encodeURIComponent(archive)}`
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    path: archive,
    hasEntry: true,
    fields: { Title: "Sample & Co.", Number: "2" },
    order: ["Title", "Number"],
    raw,
  });
  assert.equal(readCounts().stats, 1);
});

test("CBZ readers reject invalid paths and distinguish malformed archives", async () => {
  const directory = path.join(root, "directory.cbz");
  fs.mkdirSync(directory);
  const malformed = path.join(root, "malformed.cbz");
  fs.writeFileSync(malformed, "plain text");
  const wrongExtension = path.join(root, "archive.zip");
  fs.writeFileSync(wrongExtension, buildZip([]));

  for (const [endpoint, malformedStatus] of [
    ["page", 404],
    ["images", 500],
    ["comicinfo", 500],
  ] as const) {
    const request = (file: string) =>
      api.request(
        `/cbz/${endpoint}?path=${encodeURIComponent(file)}&name=001.jpg`
      );
    for (const file of [
      directory,
      path.join(root, "missing.cbz"),
      "relative.cbz",
      wrongExtension,
    ]) {
      assert.equal((await request(file)).status, 400, `${endpoint}: ${file}`);
    }
    assert.equal((await request(malformed)).status, malformedStatus, endpoint);
  }
});

test("/cbz/page can revalidate an archive whose metadata is accessible but whose contents are unreadable", async (t) => {
  const archive = path.join(root, "unreadable-page.cbz");
  fs.writeFileSync(
    archive,
    buildZip([{ name: "001.jpg", data: Buffer.from("page") }])
  );
  const url = `/cbz/page?path=${encodeURIComponent(archive)}&name=001.jpg`;
  const initial = await api.request(url);
  const etag = initial.headers.get("etag");
  assert.ok(etag);
  const { open } = fs.promises;
  t.mock.method(fs.promises, "open", (...args: Parameters<typeof open>) => {
    if (args[0] === archive) {
      return Promise.reject(
        Object.assign(new Error("Permission denied"), { code: "EACCES" })
      );
    }
    return open(...args);
  });

  const matched = await api.request(url, {
    headers: { "If-None-Match": etag },
  });
  assert.equal(matched.status, 304);
  assert.equal(matched.headers.get("etag"), etag);
  assert.equal((await api.request(url)).status, 404);
});

async function stubSeriesCover(
  t: TestContext,
  cover: () => Response | Promise<Response>
) {
  const { setKavitaConnection, getKavitaConnection } =
    await import("../src/services/settings.js");
  const previous = getKavitaConnection();
  t.after(() => setKavitaConnection(previous));
  setKavitaConnection({
    baseUrl: "https://covers.kavita.local",
    apiKey: "test",
  });
  return t.mock.method(globalThis, "fetch", async () => cover());
}

test("unversioned Kavita covers revalidate until a cover change", async (t) => {
  const { invalidateSeriesArtists } =
    await import("../src/services/seriesArtists.js");
  let image = "first";
  const upstream = await stubSeriesCover(t, () => new Response(image));
  const url = "/kavita/series/78/cover";
  const first = await api.request(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "private, no-cache");
  const tag = first.headers.get("etag");
  assert.ok(tag);
  const headers = { "If-None-Match": tag };
  const same = await api.request(url, { headers });
  assert.equal(same.status, 304);
  assert.equal(same.headers.get("cache-control"), "private, no-cache");
  assert.equal(same.headers.get("etag"), tag);
  assert.equal(upstream.mock.callCount(), 1);

  image = "other";
  invalidateSeriesArtists(78);
  const changed = await api.request(url, { headers });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), tag);
  assert.equal(await changed.text(), image);
});

test("a late Kavita response cannot restore an invalidated series cover", async (t) => {
  const { invalidateSeriesArtists } =
    await import("../src/services/seriesArtists.js");
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Response>();
  let latest = false;
  await stubSeriesCover(t, () => {
    if (latest) return new Response("new");
    started.resolve();
    return pending.promise;
  });
  const url = "/kavita/series/80/cover";
  const old = api.request(url);
  await started.promise;
  latest = true;
  invalidateSeriesArtists(80);
  const fresh = await api.request(url);
  assert.equal(await fresh.text(), "new");
  pending.resolve(new Response("old"));
  await old;
  const revalidated = await api.request(url, {
    headers: { "If-None-Match": fresh.headers.get("etag")! },
  });
  assert.equal(revalidated.status, 304);
});

test("Kavita series covers reject declared or streamed bodies over 20 MiB without caching them", async (t) => {
  const limit = 20 * 1024 * 1024;
  const url = "/kavita/series/79/cover";
  let reply = new Response("short", {
    headers: { "Content-Length": String(limit + 1) },
  });
  await stubSeriesCover(t, () => reply);
  assert.equal((await api.request(url)).status, 502);

  const chunk = new Uint8Array(1024 * 1024);
  let cancelled = false;
  reply = new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < 20; i++) controller.enqueue(chunk);
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    })
  );
  assert.equal((await api.request(url)).status, 502);
  assert.equal(cancelled, true);
  reply = new Response("retry");
  assert.equal(await (await api.request(url)).text(), "retry");
});

test("kavita cover LRU + 304 invalidates on invalidateSeriesArtists and library series returns 304", async () => {
  const { setKavitaConnection, getKavitaConnection } =
    await import("../src/services/settings.js");
  const { invalidateSeriesArtists } =
    await import("../src/services/seriesArtists.js");
  const previousConn = getKavitaConnection();
  const originalFetch = globalThis.fetch;
  let coverFetches = 0;
  let seriesFetches = 0;
  try {
    setKavitaConnection({
      baseUrl: "https://cache-test.kavita.local",
      apiKey: "cache-secret",
    });
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("/Image/series-cover")) {
        coverFetches++;
        return new Response(Buffer.from(`png-bytes-${coverFetches}`), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (url.includes("/Series/all-v2")) {
        seriesFetches++;
        return Response.json([
          {
            id: 77,
            libraryId: 1,
            name: "Cached Series",
            coverImage: "cover.png",
          },
        ]);
      }
      if (url.includes("/Series/metadata")) {
        return Response.json({
          seriesId: 77,
          pencillers: [],
          inkers: [],
          writers: [],
          tags: [],
        });
      }
      return new Response("not found", { status: 404 });
    };

    const cover1 = await api.request("/kavita/series/77/cover?v=1");
    assert.equal(cover1.status, 200);
    assert.equal(cover1.headers.get("cache-control"), "private, max-age=86400");
    assert.equal(coverFetches, 1);
    const coverEtag = cover1.headers.get("etag")!;
    assert.ok(coverEtag);

    const cover2 = await api.request("/kavita/series/77/cover?v=1");
    assert.equal(cover2.status, 200);
    assert.equal(coverFetches, 1, "second cover request hits LRU cache");
    assert.equal(cover2.headers.get("etag"), coverEtag);

    const cover304 = await api.request("/kavita/series/77/cover?v=1", {
      headers: { "If-None-Match": coverEtag },
    });
    assert.equal(cover304.status, 304);
    assert.equal(coverFetches, 1);

    invalidateSeriesArtists(77);
    const coverAfterInvalidate = await api.request(
      "/kavita/series/77/cover?v=1"
    );
    assert.equal(coverAfterInvalidate.status, 200);
    assert.equal(coverFetches, 2, "invalidation clears cached series cover");

    const series1 = await api.request("/kavita/libraries/1/series");
    assert.equal(series1.status, 200);
    assert.equal(seriesFetches, 1);
    const seriesEtag = series1.headers.get("etag")!;
    assert.ok(seriesEtag);
    const series304 = await api.request("/kavita/libraries/1/series", {
      headers: { "If-None-Match": seriesEtag },
    });
    assert.equal(series304.status, 304);
    assert.equal(series304.headers.get("etag"), seriesEtag);
  } finally {
    globalThis.fetch = originalFetch;
    setKavitaConnection(previousConn);
  }
});

test("API compression skips <1KB, SSE, no-transform NDJSON, and non-compressible bodies while negotiating br/gzip >=1KB", async () => {
  const { setKavitaConnection, getKavitaConnection } =
    await import("../src/services/settings.js");
  const { doujinProviders } = await import("../src/downloader/providers.js");
  const previousConn = getKavitaConnection();
  const originalFetch = globalThis.fetch;
  const origHitomiSearchPage = doujinProviders.hitomi.searchPage;
  const origNhentaiSearchPage = doujinProviders.nhentai.searchPage;

  const app = asWebApp(createApp({ webDist: null }));
  const setupRes = await app.request("/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "compress-test",
      password: "compress-test-password",
    }),
  });
  assert.equal(setupRes.status, 201);
  const cookie = setupRes.headers.get("set-cookie")!.split(";", 1)[0];

  try {
    // 1. Small JSON response (< 1,024 bytes) remains uncompressed with exact Content-Length.
    const small = await app.request("/api/health", {
      headers: { cookie, "Accept-Encoding": "br, gzip" },
    });
    assert.equal(small.status, 200);
    assert.equal(small.headers.get("content-encoding"), null);
    const smallBuf = Buffer.from(await small.arrayBuffer());
    assert.ok(smallBuf.length < 1024);
    assert.equal(Number(small.headers.get("content-length")), smallBuf.length);

    // 2. Large JSON response (>= 1,024 bytes) negotiates br, gzip, or identity with exact Content-Length.
    setKavitaConnection({
      baseUrl: "https://compress-test.kavita.local",
      apiKey: "secret",
    });
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("/Series/all-v2")) {
        return Response.json(
          Array.from({ length: 60 }, (_, idx) => ({
            id: 6000 + idx,
            libraryId: 1,
            name: `Compression Check Series ${idx} with long padding text`,
            coverImage: "cover.png",
          }))
        );
      }
      if (url.includes("/Series/metadata")) {
        return Response.json({
          seriesId: 6000,
          pencillers: [],
          inkers: [],
          writers: [],
          tags: [],
        });
      }
      return new Response("not found", { status: 404 });
    };

    const brRes = await app.request("/api/kavita/libraries/1/series", {
      headers: { cookie, "Accept-Encoding": "gzip, br" },
    });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers.get("content-encoding"), "br");
    assert.match(brRes.headers.get("vary") ?? "", /Accept-Encoding/);
    const brBuf = Buffer.from(await brRes.arrayBuffer());
    assert.equal(Number(brRes.headers.get("content-length")), brBuf.length);
    const brDecoded = JSON.parse(brotliDecompressSync(brBuf).toString("utf8"));
    assert.equal(brDecoded.length, 60);

    const gzRes = await app.request("/api/kavita/libraries/1/series", {
      headers: { cookie, "Accept-Encoding": "gzip, br;q=0" },
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers.get("content-encoding"), "gzip");
    assert.match(gzRes.headers.get("vary") ?? "", /Accept-Encoding/);
    const gzBuf = Buffer.from(await gzRes.arrayBuffer());
    assert.equal(Number(gzRes.headers.get("content-length")), gzBuf.length);
    assert.equal(JSON.parse(gunzipSync(gzBuf).toString("utf8")).length, 60);

    const identityRes = await app.request("/api/kavita/libraries/1/series", {
      headers: { cookie },
    });
    assert.equal(identityRes.status, 200);
    assert.equal(identityRes.headers.get("content-encoding"), null);
    const identityBuf = Buffer.from(await identityRes.arrayBuffer());
    assert.ok(identityBuf.length >= 1024);
    assert.equal(
      Number(identityRes.headers.get("content-length")),
      identityBuf.length
    );

    // 3. SSE passes through untouched.
    const sseAc = new AbortController();
    const sseRes = await app.request("/api/downloads/events", {
      headers: { cookie, "Accept-Encoding": "br, gzip" },
      signal: sseAc.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("content-encoding"), null);
    assert.match(
      sseRes.headers.get("content-type") ?? "",
      /text\/event-stream/
    );
    sseAc.abort();
    await sseRes.body?.cancel().catch(() => {});

    // 4. Cache-Control: no-transform NDJSON stream passes through untouched.
    doujinProviders.hitomi.searchPage = async () => ({
      items: Array.from({ length: 15 }, (_, i) => ({
        source: "hitomi",
        galleryId: `ndjson-${i}`,
        title: `NDJSON Gallery ${i} with padded title`,
        artists: ["Artist"],
        tags: [],
        language: "English",
        pageCount: 20,
      })),
      total: 15,
    });
    doujinProviders.nhentai.searchPage = async () => ({
      items: [],
      total: 0,
    });
    const ndjsonRes = await app.request("/api/doujin/search/unified", {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/json",
        "Accept-Encoding": "br, gzip",
      },
      body: JSON.stringify({ query: "compress-ndjson-check", stream: true }),
    });
    assert.equal(ndjsonRes.status, 200);
    assert.equal(ndjsonRes.headers.get("content-encoding"), null);
    assert.match(ndjsonRes.headers.get("content-type") ?? "", /ndjson/);
    const ndjsonText = await ndjsonRes.text();
    assert.ok(ndjsonText.length >= 1024);
    assert.ok(ndjsonText.trim().split("\n").length >= 2);

    // 5. Non-compressible binary payload >= 1KB stays uncompressed.
    const binArchive = path.join(root, "binary-cover.cbz");
    const largeImage = Buffer.alloc(2048, 0xab);
    fs.writeFileSync(
      binArchive,
      buildZip([{ name: "1.jpg", data: largeImage }])
    );
    const dlId = Number(
      getDb()
        .insert(schema.downloadQueue)
        .values({
          source: "hitomi",
          galleryId: "binary-cover-test",
          status: "completed",
          outputFormat: "cbz",
          outputPath: binArchive,
        })
        .run().lastInsertRowid
    );
    const coverRes = await app.request(`/api/downloads/${dlId}/cover`, {
      headers: { cookie, "Accept-Encoding": "br, gzip" },
    });
    assert.equal(coverRes.status, 200);
    assert.equal(coverRes.headers.get("content-encoding"), null);
    assert.equal((await coverRes.arrayBuffer()).byteLength, 2048);
  } finally {
    doujinProviders.hitomi.searchPage = origHitomiSearchPage;
    doujinProviders.nhentai.searchPage = origNhentaiSearchPage;
    globalThis.fetch = originalFetch;
    setKavitaConnection(previousConn);
  }
});

test("non-immutable static assets return 304 on matching If-Modified-Since and SPA shell debounces stat in production", async () => {
  const webDist = path.join(root, "web-static");
  fs.mkdirSync(path.join(webDist, "fonts"), { recursive: true });
  fs.mkdirSync(path.join(webDist, "assets"), { recursive: true });
  const indexPath = path.join(webDist, "index.html");
  const fontPath = path.join(webDist, "fonts", "sample.woff2");
  const iconPath = path.join(webDist, "logo.png");
  const hashedPath = path.join(webDist, "assets", "index-abcdefgh.js");
  fs.writeFileSync(indexPath, "<html>initial shell</html>");
  fs.writeFileSync(fontPath, Buffer.from("woff2-bytes"));
  fs.writeFileSync(iconPath, Buffer.from("png-bytes"));
  fs.writeFileSync(hashedPath, "console.log('immutable');");
  const fixedTime = new Date("2026-10-01T12:00:00.000Z");
  for (const p of [fontPath, iconPath, hashedPath]) {
    fs.utimesSync(p, fixedTime, fixedTime);
  }

  const app = createApp({ webDist, shellStatIntervalMs: 5_000 });
  const fontFirst = await app.request("/fonts/sample.woff2");
  assert.equal(fontFirst.status, 200);
  const lastMod = fontFirst.headers.get("last-modified");
  assert.ok(lastMod);
  assert.equal(
    fontFirst.headers.get("cache-control"),
    "public, max-age=604800"
  );
  await fontFirst.arrayBuffer();

  const font304 = await app.request("/fonts/sample.woff2", {
    headers: { "If-Modified-Since": lastMod },
  });
  assert.equal(font304.status, 304);
  assert.equal(font304.headers.get("content-length"), null);
  assert.equal(font304.headers.get("content-encoding"), null);
  assert.equal((await font304.arrayBuffer()).byteLength, 0);

  const staleDate = new Date(fixedTime.getTime() - 10_000).toUTCString();
  const font200 = await app.request("/fonts/sample.woff2", {
    headers: { "If-Modified-Since": staleDate },
  });
  assert.equal(font200.status, 200);
  await font200.arrayBuffer();

  const iconFirst = await app.request("/logo.png");
  assert.equal(iconFirst.status, 200);
  const iconLastMod = iconFirst.headers.get("last-modified")!;
  await iconFirst.arrayBuffer();
  const icon304 = await app.request("/logo.png", {
    headers: { "If-Modified-Since": iconLastMod },
  });
  assert.equal(icon304.status, 304);

  const hashedRes = await app.request("/assets/index-abcdefgh.js", {
    headers: { "If-Modified-Since": lastMod },
  });
  assert.equal(hashedRes.status, 200);
  await hashedRes.arrayBuffer();

  // Production SPA-shell stat debounce caches within window.
  assert.equal(
    await (await app.request("/")).text(),
    "<html>initial shell</html>"
  );
  fs.writeFileSync(indexPath, "<html>rebuilt shell</html>");
  const later = new Date(Date.now() + 2000);
  fs.utimesSync(indexPath, later, later);
  assert.equal(
    await (await app.request("/")).text(),
    "<html>initial shell</html>"
  );
  // Un-debounced app sees rebuild immediately.
  const devApp = createApp({ webDist, shellStatIntervalMs: 0 });
  assert.equal(
    await (await devApp.request("/")).text(),
    "<html>rebuilt shell</html>"
  );
});

test("only the app compresses API replies, leaving identity and known small bodies untouched", async () => {
  // The nested router must leave even an unknown-length response to the app.
  const health = await api.request("/health", {
    headers: { "Accept-Encoding": "br" },
  });
  assert.equal(health.headers.get("content-length"), null);

  for (const [encoding, length] of [
    ["identity", 2048],
    ["gzip;q=0, br;q=0", 2048],
    ["gzip, br", 1023],
  ] as const) {
    const app = new Hono();
    const original = new Response("x".repeat(length), {
      headers: { "Content-Length": String(length) },
    });
    app.use("*", apiCompression());
    app.get("/", () => original);
    const res = await app.request("/", {
      headers: { "Accept-Encoding": encoding },
    });
    assert.equal(original.bodyUsed, false);
    assert.equal(res, original);
    assert.equal(res.headers.get("content-encoding"), null);
  }
});

test("apiCompression weakens strong ETags and replaces Content-Length at the 1 KiB threshold", async () => {
  const testApp = new Hono();
  testApp.use("*", apiCompression());
  const body = JSON.stringify("x".repeat(1022));
  testApp.get("/large-etag", () => {
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "Content-Length": String(Buffer.byteLength(body)),
        ETag: '"strong-1"',
      },
    });
  });

  const res = await testApp.request("/large-etag", {
    headers: { "Accept-Encoding": "br" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-encoding"), "br");
  assert.equal(res.headers.get("etag"), 'W/"strong-1"');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(Number(res.headers.get("content-length")), buf.length);
  assert.equal(brotliDecompressSync(buf).toString("utf8"), body);
});
