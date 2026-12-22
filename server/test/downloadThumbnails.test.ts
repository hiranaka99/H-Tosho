import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import Database from "better-sqlite3";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-thumbnails-"));
const outputDir = path.join(dataDir, "output");
process.env.HTOSHO_DATA_DIR = dataDir;

const { initDb, getDb, schema, closeDb } = await import("../src/db/index.js");
const { DownloadQueue } = await import("../src/downloader/engine.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { saveDownloadThumbnail } =
  await import("../src/downloader/thumbnails.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings } =
  await import("../src/services/settings.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const { api } = await import("../src/routes/api.js");

initDb();
fs.mkdirSync(outputDir, { recursive: true });

const originalFetch = globalThis.fetch;
const originalProviders = { ...doujinProviders };

function makeSettings() {
  return {
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: outputDir,
    format: "cbz" as const,
    maxConcurrentDownloads: 1,
    maxImageConcurrency: 1,
    requestDelayMs: 0,
    autoSyncKavita: false,
  };
}
setDownloaderSettings(makeSettings());

/** A small JPEG-shaped payload: JPEG magic bytes followed by a marker. */
const jpeg = (marker: string, size = 0) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from(marker),
    Buffer.alloc(size),
  ]);

type CoverReply = () => Response | Promise<Response>;

/**
 * Stub the nHentai Doujin Provider: every gallery has two pages and a cover on
 * the nHentai thumbnail CDN. The global fetch serves the pages and answers
 * each cover with `cover`; `coverServed` settles once a cover was answered.
 */
function stubGalleries(
  cover: (galleryId: string) => Response | Promise<Response>
) {
  const served = new Map<string, PromiseWithResolvers<void>>();
  const servedFor = (galleryId: string) => {
    let entry = served.get(galleryId);
    if (!entry) served.set(galleryId, (entry = Promise.withResolvers<void>()));
    return entry;
  };
  doujinProviders.nhentai = {
    ...originalProviders.nhentai,
    async getGallery(idOrUrl) {
      const galleryId = idOrUrl;
      return {
        source: "nhentai",
        galleryId,
        title: `Gallery ${galleryId}`,
        coverUrl: `https://t3.nhentai.net/galleries/${galleryId}/thumb.jpg`,
        tags: [],
        artists: [],
        pages: [
          `https://cdn.test/${galleryId}/1.jpg`,
          `https://cdn.test/${galleryId}/2.jpg`,
        ],
      };
    },
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    const coverOf =
      /^https:\/\/t3\.nhentai\.net\/galleries\/([^/]+)\/thumb\.jpg$/.exec(url);
    if (coverOf) {
      try {
        return await cover(coverOf[1]);
      } finally {
        setImmediate(() => servedFor(coverOf[1]).resolve());
      }
    }
    return new Response(jpeg(`page-${url}`), {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as typeof fetch;
  return { coverServed: (galleryId: string) => servedFor(galleryId).promise };
}

function waitForCompletion(
  queue: InstanceType<typeof DownloadQueue>,
  id: number
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const unsubscribe = queue.subscribe((task) => {
      if (task.id !== id) return;
      if (task.status === "completed") {
        unsubscribe();
        resolve();
      } else if (task.status === "failed") {
        unsubscribe();
        reject(new Error(`download failed: ${task.errorMessage}`));
      }
    });
  });
}

/** Run one download of `galleryId` to completion through a fresh queue. */
async function completeDownload(galleryId: string, cover: CoverReply) {
  const stub = stubGalleries(() => cover());
  const queue = new DownloadQueue(() => makeSettings());
  const id = queue.enqueue("nhentai", galleryId, `Gallery ${galleryId}`, "cbz");
  await waitForCompletion(queue, id);
  return { id, queue, coverServed: stub.coverServed(galleryId) };
}

/** Saved thumbnails across all downloads. */
const thumbnailRows = () =>
  getDb().select().from(schema.downloadThumbnails).all().length;

async function coverBody(id: number) {
  const res = await api.request(`/downloads/${id}/cover`);
  return { res, body: Buffer.from(await res.arrayBuffer()) };
}

/** Poll the cover endpoint until it serves `expected` (the thumbnail is saved after completion). */
async function waitForCover(id: number, expected: Buffer) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const { res, body } = await coverBody(id);
    if (res.status === 200 && body.equals(expected)) return res;
    if (Date.now() > deadline)
      assert.fail(`cover never became the thumbnail (HTTP ${res.status})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.assign(doujinProviders, originalProviders);
  getDb().delete(schema.downloadQueue).run();
  getDb().delete(schema.ownedGalleries).run();
  invalidateDuplicateLibrary();
});

after(() => {
  globalThis.fetch = originalFetch;
  Object.assign(doujinProviders, originalProviders);
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("a completed download serves its history thumbnail and revalidates it without reading or hashing the BLOB", async (t) => {
  const thumbnail = jpeg("provider-thumbnail");
  const { id } = await completeDownload(
    "thumb-ok",
    () =>
      new Response(thumbnail, {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      })
  );

  const first = await waitForCover(id, thumbnail);
  assert.equal(first.headers.get("content-type"), "image/jpeg");
  assert.equal(first.headers.get("cache-control"), "private, max-age=86400");
  assert.equal(first.headers.get("x-content-type-options"), "nosniff");
  const etag = first.headers.get("etag");
  assert.equal(etag, '"WUY2yVZSQ6qtwfrKlvBDz8Hbg_4"');

  // The persisted thumbnail still gets the same validator on a cold read.
  closeDb();
  const again = await coverBody(id);
  assert.equal(again.res.headers.get("etag"), etag);
  assert.ok(again.body.equals(thumbnail));

  // A later completion must leave this row's validator warm.
  const newer = jpeg("newer-thumbnail");
  const next = await completeDownload("thumb-newer", () => new Response(newer));
  await waitForCover(next.id, newer);

  const prepare = t.mock.method(Database.prototype, "prepare");
  const createHash = t.mock.method(crypto, "createHash");
  syncBuiltinESMExports();
  try {
    const revalidated = await api.request(`/downloads/${id}/cover`, {
      headers: { "If-None-Match": `"old", W/${etag}` },
    });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.headers.get("etag"), etag);
    assert.equal(
      revalidated.headers.get("cache-control"),
      "private, max-age=86400"
    );
    assert.equal(revalidated.headers.get("x-content-type-options"), "nosniff");
    assert.equal(revalidated.headers.get("content-type"), null);
    assert.equal(await revalidated.text(), "");
    const blobReads = prepare.mock.calls
      .map(({ arguments: [sql] }) => sql)
      .filter((sql) =>
        /^select\b.*\bdata\b.*\bdownload_thumbnails\b/i.test(sql)
      );
    assert.deepEqual(blobReads, []);
    assert.equal(createHash.mock.callCount(), 0);
  } finally {
    createHash.mock.restore();
    syncBuiltinESMExports();
  }
});

test("overwriting a stored thumbnail changes its ETag and serves the replacement", async () => {
  let thumbnail = jpeg("original-thumbnail");
  const { id } = await completeDownload(
    "thumb-overwrite",
    () => new Response(thumbnail, { headers: { "content-type": "image/jpeg" } })
  );
  const first = await waitForCover(id, thumbnail);
  const firstTag = first.headers.get("etag")!;

  thumbnail = jpeg("replacement-thumbnail");
  await saveDownloadThumbnail(
    id,
    "https://t3.nhentai.net/galleries/thumb-overwrite-replacement/thumb.jpg"
  );
  const replaced = await api.request(`/downloads/${id}/cover`, {
    headers: { "If-None-Match": firstTag },
  });
  assert.equal(replaced.status, 200);
  assert.notEqual(replaced.headers.get("etag"), firstTag);
  assert.equal(replaced.headers.get("content-type"), "image/jpeg");
  assert.ok(Buffer.from(await replaced.arrayBuffer()).equals(thumbnail));
});

/** The archive's first page, as the stub CDN served it. */
const firstPage = (galleryId: string) =>
  jpeg(`page-https://cdn.test/${galleryId}/1.jpg`);

test(
  "concurrent cover requests for an uncached archive share one read",
  { timeout: 5000 },
  async (t) => {
    const galleryId = "thumb-concurrent";
    const { id, queue, coverServed } = await completeDownload(
      galleryId,
      () => new Response("upstream down", { status: 500 })
    );
    await coverServed;
    const outputPath = queue.get(id)?.outputPath;
    assert.ok(outputPath);

    const bothStatted = Promise.withResolvers<void>();
    const stat = fs.promises.stat;
    let coverStats = 0;
    t.mock.method(
      fs.promises,
      "stat",
      async (...args: Parameters<typeof stat>) => {
        const result = await stat(...args);
        // Let both requests finish their metadata checks before the first read.
        if (args[0] === outputPath && ++coverStats === 2)
          setImmediate(bothStatted.resolve);
        return result;
      }
    );
    const open = fs.promises.open;
    let coverOpens = 0;
    t.mock.method(
      fs.promises,
      "open",
      async (...args: Parameters<typeof open>) => {
        if (args[0] === outputPath) {
          coverOpens++;
          await bothStatted.promise;
        }
        return open(...args);
      }
    );

    const [first, second] = await Promise.all([coverBody(id), coverBody(id)]);
    for (const { res, body } of [first, second]) {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/jpeg");
      assert.equal(res.headers.get("cache-control"), "private, no-cache");
      assert.ok(body.equals(firstPage(galleryId)));
    }
    assert.ok(first.res.headers.get("etag"));
    assert.equal(first.res.headers.get("etag"), second.res.headers.get("etag"));
    assert.equal(coverOpens, 1);
  }
);

/** After the cover was answered and handled, the download is completed and the endpoint serves the first page. */
async function assertFallsBackToFirstPage(
  galleryId: string,
  download: Awaited<ReturnType<typeof completeDownload>>
) {
  await download.coverServed;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const task = await api.request(`/downloads/${download.id}`);
  assert.equal(((await task.json()) as { status: string }).status, "completed");
  const { res, body } = await coverBody(download.id);
  assert.equal(res.status, 200);
  assert.ok(body.equals(firstPage(galleryId)), "serves the first page");
  const etag = res.headers.get("etag")!;
  const revalidated = await api.request(`/downloads/${download.id}/cover`, {
    headers: { "If-None-Match": etag },
  });
  assert.equal(revalidated.status, 304);
}

test("a thumbnail that arrives after completion replaces the first page on the next revalidation", async () => {
  const thumbnail = jpeg("late-thumbnail");
  const answer = Promise.withResolvers<void>();
  const download = await completeDownload("thumb-late", async () => {
    await answer.promise;
    return new Response(thumbnail, {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  });
  const fallback = await coverBody(download.id);
  assert.ok(fallback.body.equals(firstPage("thumb-late")));
  // While the thumbnail may still arrive, the first page must not be cached
  // for a day: the browser has to revalidate it.
  assert.equal(fallback.res.headers.get("cache-control"), "private, no-cache");
  const fallbackTag = fallback.res.headers.get("etag")!;

  answer.resolve();
  await download.coverServed;
  await waitForCover(download.id, thumbnail);
  const revalidated = await api.request(`/downloads/${download.id}/cover`, {
    headers: { "If-None-Match": fallbackTag },
  });
  assert.equal(revalidated.status, 200);
  assert.notEqual(revalidated.headers.get("etag"), fallbackTag);
  assert.ok(Buffer.from(await revalidated.arrayBuffer()).equals(thumbnail));
  assert.equal(
    revalidated.headers.get("cache-control"),
    "private, max-age=86400"
  );
});

test("a download that completed long ago without a thumbnail caches its first page for a day", async () => {
  const download = await completeDownload(
    "thumb-old",
    () => new Response("upstream down", { status: 500 })
  );
  await download.coverServed;
  getDb()
    .update(schema.downloadQueue)
    .set({ finishedAt: new Date(Date.now() - 86_400_000).toISOString() })
    .run();
  const { res, body } = await coverBody(download.id);
  assert.ok(body.equals(firstPage("thumb-old")));
  assert.equal(res.headers.get("cache-control"), "private, max-age=86400");
});

test("a failing cover fetch leaves the download completed and history falls back to the first page", async () => {
  const download = await completeDownload(
    "thumb-fail",
    () => new Response("upstream down", { status: 500 })
  );
  await assertFallsBackToFirstPage("thumb-fail", download);
});

test("a cover over 1 MB is not stored and history falls back to the first page", async () => {
  const download = await completeDownload(
    "thumb-large",
    () =>
      new Response(jpeg("huge", 1024 * 1024), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      })
  );
  await assertFallsBackToFirstPage("thumb-large", download);
});

test("a non-raster cover is not stored and history falls back to the first page", async () => {
  const download = await completeDownload(
    "thumb-svg",
    () =>
      new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
      })
  );
  await assertFallsBackToFirstPage("thumb-svg", download);
});

test(
  "a cover that never answers does not hold up the download or the next queued one",
  { timeout: 5000 },
  async () => {
    const answer = Promise.withResolvers<void>();
    const stub = stubGalleries(async () => {
      await answer.promise;
      return new Response("late", { status: 500 });
    });
    // One download slot: the second download only starts once the first run ends.
    const queue = new DownloadQueue(() => makeSettings());
    const first = queue.enqueue("nhentai", "thumb-hung-1", "Hung 1", "cbz");
    const second = queue.enqueue("nhentai", "thumb-hung-2", "Hung 2", "cbz");
    await Promise.all([
      waitForCompletion(queue, first),
      waitForCompletion(queue, second),
    ]);
    const { res, body } = await coverBody(first);
    assert.equal(res.status, 200);
    assert.ok(body.equals(firstPage("thumb-hung-1")));
    answer.resolve();
    await Promise.all([
      stub.coverServed("thumb-hung-1"),
      stub.coverServed("thumb-hung-2"),
    ]);
  }
);

test("removing a download from history removes its thumbnail, as does clearing completed downloads", async () => {
  const removed = await completeDownload(
    "thumb-remove",
    () =>
      new Response(jpeg("remove-me"), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      })
  );
  const removedCover = await waitForCover(removed.id, jpeg("remove-me"));
  const cleared = await completeDownload(
    "thumb-clear",
    () =>
      new Response(jpeg("clear-me"), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      })
  );
  const clearedCover = await waitForCover(cleared.id, jpeg("clear-me"));
  assert.equal(thumbnailRows(), 2);

  const res = await api.request(`/downloads/${removed.id}`, {
    method: "DELETE",
  });
  assert.equal(res.status, 200);
  assert.equal(thumbnailRows(), 1);
  assert.equal(
    (
      await api.request(`/downloads/${removed.id}/cover`, {
        headers: { "If-None-Match": removedCover.headers.get("etag")! },
      })
    ).status,
    404
  );

  const clear = await api.request("/downloads/clear-completed", {
    method: "POST",
  });
  assert.equal(clear.status, 200);
  assert.equal(thumbnailRows(), 0);
  assert.equal(
    (
      await api.request(`/downloads/${cleared.id}/cover`, {
        headers: { "If-None-Match": clearedCover.headers.get("etag")! },
      })
    ).status,
    404
  );
});

test("the upgrade migration adds the thumbnail table, cascading with its download", async () => {
  const { migrateSchema } = await import("../src/db/migrations.js");
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    migrateSchema(sqlite);
    sqlite.exec(
      "DROP TABLE download_thumbnails; DELETE FROM schema_migrations WHERE version >= 22"
    );
    const downloadId = Number(
      sqlite
        .prepare(
          "INSERT INTO download_queue (source, gallery_id, status, output_format) VALUES ('nhentai', '1', 'completed', 'cbz')"
        )
        .run().lastInsertRowid
    );
    migrateSchema(sqlite);
    migrateSchema(sqlite);
    sqlite
      .prepare(
        "INSERT INTO download_thumbnails (download_id, content_type, data) VALUES (?, 'image/jpeg', ?)"
      )
      .run(downloadId, jpeg("migrated"));
    assert.throws(() =>
      sqlite
        .prepare(
          "INSERT INTO download_thumbnails (download_id, content_type, data) VALUES (?, 'image/jpeg', ?)"
        )
        .run(downloadId + 1000, jpeg("orphan"))
    );
    sqlite.prepare("DELETE FROM download_queue WHERE id = ?").run(downloadId);
    assert.deepEqual(
      sqlite.prepare("SELECT count(*) AS n FROM download_thumbnails").get(),
      { n: 0 }
    );
  } finally {
    sqlite.close();
  }
});
