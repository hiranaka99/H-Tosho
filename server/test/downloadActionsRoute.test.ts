import { writeCbz } from "./helpers/archives.js";
import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { stubEhentaiTransport } from "./helpers/ehentaiTransport.js";
import { readJson, sendJson } from "./helpers/json.js";
import {
  archiveMutations,
  archiveResourceAsync,
} from "../src/lib/mutations.js";
import type { DoujinSearchResult } from "../src/downloader/types.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { downloadQueue } = await import("../src/downloader/engine.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { KavitaClient } = await import("../src/kavita/client.js");
const { api } = await import("../src/routes/api.js");
const {
  DEFAULT_DOWNLOADER,
  getDownloaderSettings,
  setDownloaderSettings,
  setKavitaConnection,
} = await import("../src/services/settings.js");
const { saveEhentaiAccount } =
  await import("../src/services/ehentaiAccount.js");
const { resetEhentaiGate } = await import("../src/downloader/ehentaiGate.js");

initDb();
// Accepted actions only change the queue here: nothing starts downloading.
await downloadQueue.shutdown();

// No test here may reach a Doujin Provider: resume and retry pump the queue.
const originalFetch = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error("Unexpected network call");
}) as typeof fetch;
after(() => {
  globalThis.fetch = originalFetch;
});

let nextGallery = 0;
function insert(
  values: Partial<typeof schema.downloadQueue.$inferInsert>
): number {
  const row = getDb()
    .insert(schema.downloadQueue)
    .values({
      source: "hitomi",
      galleryId: `route-${++nextGallery}`,
      status: "queued",
      outputFormat: "cbz",
      ...values,
    })
    .run();
  return Number(row.lastInsertRowid);
}

const remove = (id: number) =>
  api.request(`/downloads/${id}`, { method: "DELETE" });
const post = (id: number, action: string) =>
  api.request(`/downloads/${id}/${action}`, { method: "POST" });

test("enqueuing E-Hentai accepts a gallery from one gdata request", async (t) => {
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: dataDir });
  saveEhentaiAccount({
    site: "e-hentai",
    session: { ipb_member_id: "77", ipb_pass_hash: "hashhash" },
    expectedRevision: 0,
  });
  resetEhentaiGate({ api: { minGapMs: 1, maxConcurrent: 1 } });
  t.after(() => resetEhentaiGate());
  const gid = 3300001;
  const token = "0a0b0c0d0e";
  const galleryId = `${gid}-${token}`;
  const requests = stubEhentaiTransport(t, (request) => {
    if (request.host === "api.e-hentai.org" && request.path === "/api.php")
      return {
        body: JSON.stringify({
          gmetadata: [
            {
              gid,
              token,
              title: "Lantern &amp; Moon",
              filecount: "3",
              tags: [],
            },
          ],
        }),
      };
    return undefined;
  });

  const response = await sendJson(api, "POST", "/downloads", {
    source: "ehentai",
    galleryId,
  });
  const result = await readJson(response);
  assert.equal(response.status, 202, JSON.stringify(result));
  assert.equal(downloadQueue.get(result.id)?.title, "Lantern & Moon");
  assert.deepEqual(requests, [
    {
      host: "api.e-hentai.org",
      path: "/api.php",
      method: "POST",
      body: JSON.stringify({
        method: "gdata",
        gidlist: [[gid, token]],
        namespace: 1,
      }),
    },
  ]);
});

test("Retry failed skips removed downloads and archives under edit", async () => {
  const removedPath = path.join(dataDir, "removed.cbz");
  const busyPath = path.join(dataDir, "busy.cbz");
  fs.writeFileSync(removedPath, "removed");
  fs.writeFileSync(busyPath, "busy");
  const removedId = insert({ status: "failed", outputPath: removedPath });
  const busyId = insert({ status: "failed", outputPath: busyPath });
  const eligibleId = insert({ status: "failed" });
  const resource = await archiveResourceAsync(busyPath);
  const response = api.request("/downloads/retry-failed", { method: "POST" });
  const removal = remove(removedId);
  const release = Promise.withResolvers<void>();
  const edit = archiveMutations.run([resource], () => release.promise);
  try {
    assert.equal((await removal).status, 200);
    const result = await response;
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {
      ok: true,
      count: 1,
      ids: [eligibleId],
    });
    assert.equal(downloadQueue.get(removedId), null);
    assert.equal(downloadQueue.get(busyId)!.state.type, "failed");
    assert.equal(downloadQueue.get(eligibleId)!.state.type, "queued");
  } finally {
    release.resolve();
    await edit;
  }
});

test("a packing download can be neither paused nor cancelled by the user", async () => {
  const id = insert({
    status: "downloading",
    phase: "packing",
    progressCurrent: 24,
    progressTotal: 24,
  });
  assert.equal((await post(id, "pause")).status, 409);
  assert.equal((await post(id, "cancel")).status, 409);
  assert.equal(downloadQueue.get(id)!.state.type, "packing");
});

test("a queued download can be paused, and a paused one cancelled", async () => {
  const id = insert({ status: "queued" });
  assert.equal((await post(id, "pause")).status, 200);
  assert.equal(downloadQueue.get(id)!.state.type, "paused");
  assert.equal((await post(id, "cancel")).status, 200);
  assert.equal(downloadQueue.get(id)!.state.type, "cancelled");
});

test("a failed download is retried, not resumed", async () => {
  const id = insert({ status: "failed", errorCode: "network" });
  assert.equal((await post(id, "resume")).status, 409);
  assert.equal(downloadQueue.get(id)!.state.type, "failed");
});

test("a scheduled retry can be cancelled", async () => {
  const id = insert({
    status: "failed",
    errorCode: "network",
    retryCount: 1,
    retryAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(downloadQueue.get(id)!.state.type, "retry-wait");
  assert.equal((await post(id, "cancel")).status, 200);
  assert.equal(downloadQueue.get(id)!.state.type, "cancelled");
});

test("an unknown download is not found", async () => {
  assert.equal((await post(999_999, "pause")).status, 404);
});

test("only a download that has Settled can be removed", async () => {
  const waiting = insert({
    status: "failed",
    errorCode: "network",
    retryCount: 1,
    retryAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal((await remove(waiting)).status, 409);
  assert.equal(downloadQueue.get(waiting)!.state.type, "retry-wait");
  const failed = insert({ status: "failed", errorCode: "network" });
  assert.equal((await remove(failed)).status, 200);
  assert.equal(downloadQueue.get(failed), null);
});

test("a paused download resumes into the queue", async () => {
  const id = insert({
    status: "paused",
    progressCurrent: 4,
    progressTotal: 24,
  });
  assert.equal((await post(id, "resume")).status, 200);
  assert.equal(downloadQueue.get(id)!.state.type, "queued");
});

test("a scheduled retry can be retried now", async () => {
  const id = insert({
    status: "failed",
    errorCode: "network",
    retryCount: 1,
    retryAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal((await post(id, "retry")).status, 200);
  assert.equal(downloadQueue.get(id)!.state.type, "queued");
});

test("Retry leaves an archive alone when an edit starts during the request", async () => {
  const library = path.join(dataDir, "library");
  const alias = path.join(dataDir, "library-alias");
  fs.mkdirSync(library);
  fs.symlinkSync(
    library,
    alias,
    process.platform === "win32" ? "junction" : "dir"
  );
  const archive = path.join(library, "gallery.cbz");
  fs.writeFileSync(archive, "archive");
  const id = insert({
    status: "completed",
    outputPath: path.join(alias, "gallery.cbz"),
  });
  const resource = await archiveResourceAsync(archive);
  const response = post(id, "retry");
  const release = Promise.withResolvers<void>();
  const edit = archiveMutations.run([resource], () => release.promise);
  try {
    assert.equal((await response).status, 400);
    assert.equal(downloadQueue.get(id)!.state.type, "completed");
  } finally {
    release.resolve();
    await edit;
  }
});

test("a queued download cannot be retried or resumed", async () => {
  const id = insert({ status: "queued" });
  assert.equal((await post(id, "retry")).status, 409);
  assert.equal((await post(id, "resume")).status, 409);
});

const sampleGallery = (id = "123"): DoujinSearchResult => ({
  source: "hitomi",
  galleryId: id,
  title: "A precise title",
  artists: ["Sample Artist"],
  tags: ["adventure"],
  language: "English",
  pageCount: 20,
});

describe("download route preflight, bulk controls, and cover ordering", () => {
  test("downloads reject missing output folders before queuing or fetching gallery metadata", async (t) => {
    const previous = getDownloaderSettings();
    const enqueue = t.mock.method(downloadQueue, "enqueue", () => 100);
    const getGallery = t.mock.method(
      doujinProviders.hitomi,
      "getGallery",
      async () => {
        throw new Error("Must not fetch metadata");
      }
    );
    try {
      for (const downloadDirectory of ["", "   "]) {
        setDownloaderSettings({ ...previous, downloadDirectory });
        const response = await sendJson(api, "POST", "/downloads", {
          source: "hitomi",
          galleryId: "no-folder",
        });
        assert.equal(response.status, 400);
        assert.match((await readJson(response)).error, /output folder/);
      }
      assert.equal(enqueue.mock.callCount(), 0);
      assert.equal(getGallery.mock.callCount(), 0);
    } finally {
      setDownloaderSettings(previous);
    }
  });

  test("downloads preflight source metadata without checking Kavita, including when Kavita is unavailable", async (t) => {
    const previous = getDownloaderSettings();
    const originalGetLibraries = KavitaClient.prototype.getLibraries;
    let kavitaCalls = 0;
    KavitaClient.prototype.getLibraries = async () => {
      kavitaCalls++;
      return [];
    };
    setKavitaConnection({ baseUrl: "http://kavita.test", apiKey: "test-key" });
    setDownloaderSettings({
      ...DEFAULT_DOWNLOADER,
      downloadDirectory: dataDir,
    });
    const enqueue = t.mock.method(downloadQueue, "enqueue", () => 100);
    const getGallery = t.mock.method(
      doujinProviders.hitomi,
      "getGallery",
      async () => ({
        ...sampleGallery(),
        pages: ["https://fixture.invalid/page.jpg"],
      })
    );
    try {
      for (const unavailable of [false, true]) {
        if (unavailable)
          KavitaClient.prototype.getLibraries = async () => {
            kavitaCalls++;
            throw new Error("HTTP 503");
          };
        const response = await sendJson(api, "POST", "/downloads", {
          source: "hitomi",
          galleryId: "123",
        });
        assert.equal(response.status, 202);
        assert.deepEqual(await readJson(response), {
          id: 100,
          status: "queued",
        });
      }
      assert.equal(enqueue.mock.callCount(), 2);
      assert.equal(
        getGallery.mock.callCount(),
        1,
        "Fresh metadata is reused for duplicate preflights"
      );
      assert.equal(kavitaCalls, 0);
    } finally {
      KavitaClient.prototype.getLibraries = originalGetLibraries;
      setKavitaConnection({ baseUrl: "", apiKey: "" });
      setDownloaderSettings(previous);
    }
  });

  test("new download API endpoints and cover natural sorting + nosniff work properly", async () => {
    const outputDir = path.join(dataDir, "actions-output");
    fs.mkdirSync(outputDir, { recursive: true });
    setDownloaderSettings({
      ...DEFAULT_DOWNLOADER,
      downloadDirectory: outputDir,
    });
    getDb().delete(schema.downloadQueue).run();

    const cancelledId = insert({
      galleryId: "api-cancel",
      status: "failed",
      errorCode: "cancelled",
      errorMessage: "Cancelled by user",
    });
    const pausedId = insert({
      galleryId: "api-paused",
      status: "paused",
    });

    const pauseRes = await api.request("/downloads/pause-all", {
      method: "POST",
    });
    assert.equal(pauseRes.status, 200);
    assert.deepEqual(await pauseRes.json(), { ok: true, count: 0, ids: [] });

    const clearRes = await api.request("/downloads/clear-cancelled", {
      method: "POST",
    });
    assert.equal(clearRes.status, 200);
    assert.deepEqual(await clearRes.json(), { ok: true, removed: 1 });
    assert.equal(downloadQueue.get(cancelledId), null);

    const badPrio = await api.request(`/downloads/${pausedId}/prioritize`, {
      method: "POST",
    });
    assert.equal(badPrio.status, 400);

    const retryRes = await api.request("/downloads/retry-failed", {
      method: "POST",
    });
    assert.equal(retryRes.status, 200);
    assert.deepEqual(await retryRes.json(), { ok: true, count: 0, ids: [] });

    // Cover endpoint: natural order (page 2 before page 10) for BOTH CBZ and folder downloads, with X-Content-Type-Options: nosniff.
    const cbzPath = path.join(outputDir, "natural-order.cbz");
    writeCbz(cbzPath, {
      pages: [
        { name: "10.jpg", data: Buffer.from("page-ten") },
        { name: "2.jpg", data: Buffer.from("page-two") },
      ],
    });
    const cbzTaskId = insert({
      galleryId: "cover-cbz",
      status: "completed",
      outputFormat: "cbz",
      outputPath: cbzPath,
    });
    const cbzCover = await api.request(`/downloads/${cbzTaskId}/cover`);
    assert.equal(cbzCover.status, 200);
    assert.equal(cbzCover.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      Buffer.from(await cbzCover.arrayBuffer()).toString("utf8"),
      "page-two"
    );

    const folderPath = path.join(outputDir, "natural-folder");
    fs.mkdirSync(folderPath, { recursive: true });
    fs.writeFileSync(
      path.join(folderPath, "10.png"),
      Buffer.from("folder-ten")
    );
    fs.writeFileSync(path.join(folderPath, "2.png"), Buffer.from("folder-two"));
    const folderTaskId = insert({
      galleryId: "cover-folder",
      status: "completed",
      outputFormat: "folder",
      outputPath: folderPath,
    });
    const folderCover = await api.request(`/downloads/${folderTaskId}/cover`);
    assert.equal(folderCover.status, 200);
    assert.equal(folderCover.headers.get("x-content-type-options"), "nosniff");
    assert.equal(folderCover.headers.get("content-type"), "image/png");
    assert.equal(
      Buffer.from(await folderCover.arrayBuffer()).toString("utf8"),
      "folder-two"
    );
  });
});
