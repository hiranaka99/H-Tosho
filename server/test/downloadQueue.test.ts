import { onePageGallery } from "./helpers/downloads.js";
import { writeCbz } from "./helpers/archives.js";
import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, describe, test } from "node:test";
import type { DownloadTask } from "../src/contracts/downloads.js";
import { galleryFilesystemName } from "../src/downloader/util.js";

/** Placeholder until subscribe() returns, since the listener can fire first. */
const noop = (): void => {};

const outputDir = path.join(dataDir, "output");

const { initDb, getDb, getTmpDir, schema } = await import("../src/db/index.js");
const { DownloadQueue, downloadQueue: singletonQueue } =
  await import("../src/downloader/engine.js");
const { DEFAULT_DOWNLOADER } = await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const originalHitomi = doujinProviders.hitomi;
const savedFetch = globalThis.fetch;

initDb();
after(() => {
  globalThis.fetch = savedFetch;
  doujinProviders.hitomi = originalHitomi;
});

function waitForStatus(
  queue: InstanceType<typeof DownloadQueue>,
  id: number,
  status: string
): Promise<void> {
  // DownloadQueue exposes callbacks rather than an EventEmitter; adapt that API once for deterministic tests.
  return new Promise((resolve) => {
    let unsubscribe = noop;
    const finish = (): void => {
      unsubscribe();
      resolve();
    };
    unsubscribe = queue.subscribe((task) => {
      if (task.id === id && task.status === status) finish();
    });
    if (queue.get(id)?.status === status) finish();
  });
}

function newQueue(format: "cbz" | "folder", maxImageConcurrency = 1) {
  return new DownloadQueue(() => ({
    downloadDirectory: outputDir,
    format,
    maxConcurrentDownloads: 1,
    maxImageConcurrency,
    requestDelayMs: 0,
    nhentaiApiKey: "",
    nhentaiBannedTags: [],
    hitomiBannedTags: [],
    ehentaiBannedTags: [],
  }));
}

test("packing a 200-page CBZ batches writes and preserves the archive bytes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2024, 0, 2, 3, 4, 6) });
  const page = Buffer.alloc(48 * 1024, 0x5a);
  const largePage = Buffer.alloc(5 * 1024 * 1024, 0x6b);
  doujinProviders.hitomi = {
    ...originalHitomi,
    async getGallery(galleryId) {
      return {
        source: "hitomi",
        galleryId,
        title: "Buffered gallery",
        tags: ["mystery"],
        artists: ["Example artist"],
        pages: Array.from(
          { length: 200 },
          () => "https://example.test/page.jpg"
        ),
        async downloadPage(index, destPath) {
          const bytes = index === 100 ? largePage : page;
          await fs.promises.writeFile(destPath, bytes);
          return { bytes: bytes.length, ext: "jpg" };
        },
      };
    },
  };
  const open = fs.promises.open;
  let archiveWrites: (() => number) | undefined;
  t.mock.method(
    fs.promises,
    "open",
    async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (
        args[1] === "wx" &&
        path.basename(String(args[0])) === "archive.cbz"
      ) {
        const write = t.mock.method(handle, "write");
        const writev = t.mock.method(handle, "writev");
        archiveWrites = () => write.mock.callCount() + writev.mock.callCount();
      }
      return handle;
    }
  );
  const queue = newQueue("cbz", 8);
  const id = queue.enqueue("hitomi", "buffered-archive", null, "cbz");
  const task = await settle(queue, id);
  assert.equal(task.status, "completed", task.errorMessage ?? undefined);
  assert.ok(task.outputPath);
  const bytes = await fs.promises.readFile(task.outputPath);
  // Same pages and DOS timestamp, with the adult rating in ComicInfo.xml.
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    "4559346daea8182a67a3ca389b92eb524cee4156a4f838d0a03822dd63d9a606"
  );
  const writes = archiveWrites?.() ?? 0;
  assert.ok(writes > 0 && writes < 10, `archive used ${writes} writes`);
});

function stubFolderGallery() {
  let downloaded = 0;
  doujinProviders.hitomi = {
    ...originalHitomi,
    async getGallery(galleryId) {
      return onePageGallery(galleryId, {
        title: "Folder gallery",
        pages: ["https://example.test/1.jpg", "https://example.test/2.png"],
        async downloadPage(index, destPath) {
          downloaded++;
          const bytes = Buffer.from(`page ${index + 1}`);
          await fs.promises.writeFile(destPath, bytes);
          return { bytes: bytes.length, ext: index === 0 ? "jpg" : "png" };
        },
      });
    },
  };
  return () => downloaded;
}

async function assertPublishedFolder(folder: string): Promise<void> {
  assert.deepEqual((await fs.promises.readdir(folder)).toSorted(), [
    "01.jpg",
    "02.png",
    "ComicInfo.xml",
  ]);
  assert.equal(
    await fs.promises.readFile(path.join(folder, "01.jpg"), "utf8"),
    "page 1"
  );
  assert.equal(
    await fs.promises.readFile(path.join(folder, "02.png"), "utf8"),
    "page 2"
  );
  const xml = await fs.promises.readFile(
    path.join(folder, "ComicInfo.xml"),
    "utf8"
  );
  assert.match(xml, /<Title><!\[CDATA\[Folder gallery\]\]><\/Title>/);
  assert.match(xml, /<AgeRating>Adults Only 18\+<\/AgeRating>/);
}

test("a same-volume image folder is published with one rename and no page copies", async (t) => {
  stubFolderGallery();
  const queue = newQueue("folder", 8);
  const galleryId = "same-volume-folder";
  const folder = path.join(
    outputDir,
    galleryFilesystemName("Folder gallery", "hitomi", galleryId)
  );
  const copy = t.mock.method(fs.promises, "copyFile");
  const rename = t.mock.method(fs.promises, "rename");

  const task = await settle(
    queue,
    queue.enqueue("hitomi", galleryId, null, "folder")
  );
  assert.equal(task.status, "completed", task.errorMessage ?? undefined);
  assert.equal(task.outputPath, folder);
  await assertPublishedFolder(folder);
  assert.equal(copy.mock.callCount(), 0);
  assert.deepEqual(
    rename.mock.calls
      .map(({ arguments: [, to] }) => String(to))
      .filter((to) => to === folder || path.dirname(to) === folder),
    [folder]
  );
});

test("an image folder copies pages when scratch and output are on different volumes", async (t) => {
  stubFolderGallery();
  t.mock.method(fs.promises, "link", async () => {
    throw Object.assign(new Error("Different filesystems"), { code: "EXDEV" });
  });
  const copy = t.mock.method(fs.promises, "copyFile");
  const queue = newQueue("folder", 8);
  const id = queue.enqueue("hitomi", "cross-volume-folder", null, "folder");
  const task = await settle(queue, id);
  assert.equal(task.status, "completed", task.errorMessage ?? undefined);
  assert.ok(task.outputPath);
  await assertPublishedFolder(task.outputPath);
  assert.equal(copy.mock.callCount(), 2);
});

test("a failed folder publish can be retried and broadcasts each terminal update once", async (t) => {
  const downloaded = stubFolderGallery();
  const queue = newQueue("folder", 8);
  const galleryId = "retry-folder-publish";
  const folder = path.join(
    outputDir,
    galleryFilesystemName("Folder gallery", "hitomi", galleryId)
  );
  const rename = fs.promises.rename;
  let rejectPublish = true;
  t.mock.method(
    fs.promises,
    "rename",
    async (from: fs.PathLike, to: fs.PathLike) => {
      if (to === folder && rejectPublish)
        throw new Error("Folder publication denied");
      return rename(from, to);
    }
  );
  const failed = Promise.withResolvers<DownloadTask>();
  const completed = Promise.withResolvers<DownloadTask>();
  const frames: DownloadTask["status"][] = [];
  const unsubscribe = queue.subscribe((task) => {
    if (task.galleryId !== galleryId) return;
    if (task.status !== "failed" && task.status !== "completed") return;
    frames.push(task.status);
    if (queue.isRunning(task.id)) return;
    if (task.status === "failed") failed.resolve(task);
    else completed.resolve(task);
  });
  t.after(unsubscribe);

  const id = queue.enqueue("hitomi", galleryId, null, "folder");
  const failure = await failed.promise;
  assert.equal(failure.errorMessage, "Folder publication denied");
  assert.equal(failure.outputPath, null);
  assert.equal(fs.existsSync(folder), false);

  rejectPublish = false;
  assert.equal(await queue.retry(id), true);
  const success = await completed.promise;
  assert.equal(success.outputPath, folder);
  assert.equal(success.errorMessage, null);
  assert.equal(downloaded(), 2, "retry reuses both scratch pages");
  await assertPublishedFolder(folder);
  assert.deepEqual(frames, ["failed", "completed"]);
});

test("a task keeps its enqueue-time output format when settings later change", async () => {
  const queue = newQueue("folder");
  doujinProviders.hitomi = {
    ...originalHitomi,
    async getGallery(idOrUrl) {
      return onePageGallery(idOrUrl, { title: "Format" });
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(Buffer.from("image"))) as typeof fetch;

  try {
    const id = queue.enqueue("hitomi", "format", null, "cbz");
    await waitForStatus(queue, id, "completed");
    const task = queue.get(id)!;
    assert.equal(task.outputFormat, "cbz");
    assert.match(task.outputPath ?? "", /\.cbz$/);
    assert.ok(fs.statSync(task.outputPath!).isFile());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resuming a failed task clears its old failure before downloading again", async () => {
  let releaseGallery!: () => void;
  const galleryGate = new Promise<void>((resolve) => {
    releaseGallery = resolve;
  });
  doujinProviders.hitomi = {
    ...originalHitomi,
    async getGallery(idOrUrl) {
      await galleryGate;
      return onePageGallery(idOrUrl, { title: "Resumed" });
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(Buffer.from("image"))) as typeof fetch;
  const id = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "resume-failed",
        status: "failed",
        outputFormat: "cbz",
        errorMessage: "Previous CDN error",
        finishedAt: "2024-01-01T00:00:00.000Z",
      })
      .run().lastInsertRowid
  );
  const queue = newQueue("cbz");
  const completed = waitForStatus(queue, id, "completed");
  try {
    assert.equal(await queue.resume(id), true);
    assert.equal(queue.get(id)?.status, "downloading");
    assert.equal(queue.get(id)?.errorMessage, null);
    assert.equal(queue.get(id)?.finishedAt, null);
    releaseGallery();
    await completed;
    assert.equal(queue.get(id)?.errorMessage, null);
  } finally {
    releaseGallery();
    await completed;
    globalThis.fetch = originalFetch;
  }
});

test("cancelling staged folder output preserves existing media and unrelated files", async () => {
  const target = path.join(
    outputDir,
    galleryFilesystemName("Existing gallery", "hitomi", "cancel-staged")
  );
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "001.jpg"), "old image");
  fs.writeFileSync(path.join(target, "user-notes.txt"), "keep my notes");
  doujinProviders.hitomi = {
    ...originalHitomi,
    async getGallery(idOrUrl) {
      return onePageGallery(idOrUrl, { title: "Existing gallery" });
    },
  };
  const originalFetch = globalThis.fetch;
  const link = fs.promises.link;
  let releaseLink!: () => void;
  let reachedLink!: () => void;
  const linkGate = new Promise<void>((resolve) => {
    releaseLink = resolve;
  });
  const stagingStarted = new Promise<void>((resolve) => {
    reachedLink = resolve;
  });
  fs.promises.link = async (...args) => {
    reachedLink();
    await linkGate;
    return link(...args);
  };
  globalThis.fetch = (async () =>
    new Response(Buffer.from("new image"))) as typeof fetch;
  const queue = newQueue("folder");
  let unsubscribe = noop;
  const settled = new Promise<void>((resolve) => {
    unsubscribe = queue.subscribe((task) => {
      if (
        task.galleryId === "cancel-staged" &&
        task.status === "failed" &&
        !queue.isRunning(task.id)
      )
        resolve();
    });
  });
  try {
    const id = queue.enqueue("hitomi", "cancel-staged", null, "folder");
    await stagingStarted;
    assert.equal(queue.cancel(id), true);
    releaseLink();
    await settled;
    assert.equal(queue.get(id)?.errorMessage, "Cancelled by user");
    assert.equal(
      fs.readFileSync(path.join(target, "001.jpg"), "utf8"),
      "old image"
    );
    assert.equal(
      fs.readFileSync(path.join(target, "user-notes.txt"), "utf8"),
      "keep my notes"
    );
    assert.equal(
      fs
        .readdirSync(outputDir)
        .some((name) => name.startsWith(".htosho-download-")),
      false
    );
  } finally {
    releaseLink();
    unsubscribe();
    fs.promises.link = link;
    globalThis.fetch = originalFetch;
  }
});

test("re-download replaces an existing CBZ when the platform does not overwrite on rename", async () => {
  const title = "Replace existing archive";
  const galleryId = "replace-existing";
  const targetDir = path.join(
    outputDir,
    galleryFilesystemName(title, "hitomi", galleryId)
  );
  const targetFile = path.join(
    targetDir,
    `${galleryFilesystemName(title, "hitomi", galleryId)}.cbz`
  );
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(targetFile, "old archive");
  doujinProviders.hitomi = {
    ...originalHitomi,
    async getGallery(idOrUrl) {
      return onePageGallery(idOrUrl, { title });
    },
  };
  const originalFetch = globalThis.fetch;
  const rename = fs.promises.rename;
  globalThis.fetch = (async () =>
    new Response(Buffer.from("new image"))) as typeof fetch;
  // Model Windows' rename behavior: publishing directly over an existing file
  // is rejected, while moving the old file aside first is permitted.
  fs.promises.rename = async (from, to) => {
    if (fs.existsSync(to)) {
      const error = Object.assign(new Error("destination exists"), {
        code: "EEXIST",
      });
      throw error;
    }
    return rename(from, to);
  };
  try {
    const queue = newQueue("cbz");
    const id = queue.enqueue("hitomi", galleryId, null, "cbz");
    await waitForStatus(queue, id, "completed");
    assert.notEqual(fs.readFileSync(targetFile, "utf8"), "old archive");
  } finally {
    fs.promises.rename = rename;
    globalThis.fetch = originalFetch;
  }
});

test("startup restores durable retry deadlines and does not duplicate timers on repeated start", async () => {
  const row = getDb()
    .insert(schema.downloadQueue)
    .values({
      source: "hitomi",
      galleryId: "durable-retry",
      status: "failed",
      outputFormat: "cbz",
      errorCode: "network",
      retryCount: 1,
      retryAt: new Date(Date.now() + 60_000).toISOString(),
    })
    .run();
  const queue = new DownloadQueue(() => ({
    downloadDirectory: "",
    format: "cbz",
    maxConcurrentDownloads: 1,
    maxImageConcurrency: 1,
    requestDelayMs: 0,
    nhentaiApiKey: "",
    nhentaiBannedTags: [],
    hitomiBannedTags: [],
    ehentaiBannedTags: [],
  }));
  const id = Number(row.lastInsertRowid);
  queue.start();
  queue.start();
  assert.equal(queue.get(id)!.state.type, "retry-wait");
  assert.equal(queue.hasPendingRetry(id), true);
  assert.equal(queue.findActive("hitomi", "durable-retry")!.id, id);
  assert.equal(queue.cancel(id), true);
  assert.equal(queue.get(id)!.state.type, "cancelled");
  assert.equal(queue.get(id)!.retryAt, null);
  assert.equal(queue.hasPendingRetry(id), false);
  queue.remove(id);
});

test("retry output ownership protects edits until a cancelled download unwinds", async () => {
  const { editComicInfo, readComicInfo } = await import("../src/lib/cbz.js");
  const previous = path.join(outputDir, "owned-before-retry.cbz");
  writeCbz(previous, {
    comicInfo: "<ComicInfo><Series>Old</Series></ComicInfo>",
  });
  const row = getDb()
    .insert(schema.downloadQueue)
    .values({
      source: "hitomi",
      galleryId: "reserved-output",
      status: "completed",
      outputFormat: "cbz",
      outputPath: previous,
    })
    .run();
  const id = Number(row.lastInsertRowid);
  const queue = newQueue("cbz");
  const originalFetch = globalThis.fetch;
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    settled = Promise.withResolvers<void>();
  globalThis.fetch = (async () => {
    entered.resolve();
    await release.promise;
    return new Response(Buffer.from("new image"));
  }) as typeof fetch;
  const unsubscribe = queue.subscribe((task) => {
    if (task.id === id && task.status === "failed" && !queue.isRunning(id))
      settled.resolve();
  });
  try {
    assert.equal(await queue.retry(id), true);
    await entered.promise;
    let edited = false;
    const edit = editComicInfo(previous, { fields: { Number: "7" } }).then(
      () => {
        edited = true;
        return undefined;
      }
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(edited, false, "edit crossed an active retry reservation");
    queue.cancel(id);
    release.resolve();
    await settled.promise;
    await edit;
    assert.match(
      (await readComicInfo(previous))!,
      /<Number>(?:<!\[CDATA\[)?7(?:\]\]>)?<\/Number>/
    );
    assert.equal(queue.get(id)!.state.type, "cancelled");
  } finally {
    release.resolve();
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});

/** Models ext4, which rejects any path component over 255 UTF-8 bytes. */
function assertFits(p: fs.PathLike): void {
  const long = String(p)
    .split(/[\\/]/)
    .find((part) => Buffer.byteLength(part, "utf8") > 255);
  if (long)
    throw Object.assign(new Error(`ENAMETOOLONG: ${long}`), {
      code: "ENAMETOOLONG",
    });
}

/** The task once it has completed or failed. */
async function settle(
  queue: InstanceType<typeof DownloadQueue>,
  id: number
): Promise<DownloadTask> {
  await Promise.race([
    waitForStatus(queue, id, "completed"),
    waitForStatus(queue, id, "failed"),
  ]);
  return queue.get(id)!;
}

test("a long Japanese title with a chapter number downloads and re-downloads under names that fit 255 bytes", async () => {
  const title = "あ".repeat(120);
  const galleryId = "long-cjk";
  doujinProviders.hitomi = {
    ...originalHitomi,
    async getGallery(idOrUrl) {
      return onePageGallery(idOrUrl, { title });
    },
  };
  const originalFetch = globalThis.fetch;
  const { rename, mkdir } = fs.promises;
  globalThis.fetch = (async () =>
    new Response(Buffer.from("image"))) as typeof fetch;
  fs.promises.rename = async (from, to) => {
    assertFits(from);
    assertFits(to);
    return rename(from, to);
  };
  fs.promises.mkdir = (async (
    p: fs.PathLike,
    options?: fs.MakeDirectoryOptions
  ) => {
    assertFits(p);
    return mkdir(p, options);
  }) as typeof fs.promises.mkdir;
  try {
    const queue = newQueue("cbz");
    const first = await settle(
      queue,
      queue.enqueue("hitomi", galleryId, null, "cbz", undefined, 1000)
    );
    assert.equal(first.status, "completed", first.errorMessage ?? "");
    const archive = path.basename(first.outputPath!);
    assert.ok(Buffer.byteLength(archive, "utf8") <= 255);
    assert.match(archive, /^ch1000 あ+ \[hitomi-long-cjk\]\.cbz$/);

    // Publishing over the existing archive moves it aside first.
    const second = await settle(
      queue,
      queue.enqueue("hitomi", galleryId, null, "cbz", undefined, 1000)
    );
    assert.equal(second.status, "completed", second.errorMessage ?? "");
    assert.equal(second.outputPath, first.outputPath);
    assert.ok(fs.statSync(second.outputPath!).isFile());
  } finally {
    fs.promises.rename = rename;
    fs.promises.mkdir = mkdir;
    globalThis.fetch = originalFetch;
  }
});

test("a re-download writes into the folder the 220-character rule created", async () => {
  const title = `${"あ".repeat(80)}ab`;
  const galleryId = "7";
  // 253 bytes: the old rule wrote it, the 251-byte budget now cuts the "ab".
  const legacyDir = path.join(outputDir, `${title} [hitomi-${galleryId}]`);
  const currentDir = path.join(
    outputDir,
    galleryFilesystemName(title, "hitomi", galleryId)
  );
  fs.mkdirSync(legacyDir, { recursive: true });
  doujinProviders.hitomi = {
    ...originalHitomi,
    async getGallery(idOrUrl) {
      return onePageGallery(idOrUrl, { title });
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    // The destination is chosen before the transfer, while only the legacy folder exists.
    await fs.promises.mkdir(currentDir, { recursive: true });
    return new Response(Buffer.from("image"));
  }) as typeof fetch;
  try {
    const queue = newQueue("folder");
    const task = await settle(
      queue,
      queue.enqueue("hitomi", galleryId, null, "folder")
    );
    assert.equal(task.status, "completed", task.errorMessage ?? "");
    assert.equal(task.outputPath, legacyDir);
    assert.ok(fs.existsSync(path.join(legacyDir, "ComicInfo.xml")));
    assert.ok(!fs.existsSync(path.join(currentDir, "ComicInfo.xml")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const byId = (a: number, b: number) => a - b;

function makeSettings(overrides: Partial<typeof DEFAULT_DOWNLOADER> = {}) {
  return {
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: outputDir,
    format: "cbz" as const,
    maxConcurrentDownloads: 1,
    maxImageConcurrency: 1,
    requestDelayMs: 0,
    ...overrides,
  };
}

function waitForIdle(
  queue: InstanceType<typeof DownloadQueue>,
  id: number
): Promise<void> {
  return new Promise((resolve) => {
    let unsubscribe = noop;
    const finish = (): void => {
      unsubscribe();
      resolve();
    };
    unsubscribe = queue.subscribe((task) => {
      if (task.id === id && !queue.isRunning(id)) finish();
    });
    if (!queue.isRunning(id)) finish();
  });
}

describe("DownloadQueue lifecycle, pause/resume, prioritization, and shutdown", () => {
  afterEach(() => {
    globalThis.fetch = savedFetch;
    doujinProviders.hitomi = originalHitomi;
    getDb().delete(schema.downloadQueue).run();
    getDb().delete(schema.ownedGalleries).run();
  });

  test("pausing an active download frees its concurrency slot for queued work and preserves partial pages for resume", async () => {
    fs.mkdirSync(outputDir, { recursive: true });
    getDb().delete(schema.downloadQueue).run();
    const fetchCounts = new Map<string, number>();
    const page1Reached = Promise.withResolvers<void>();
    let blockPage1 = true;

    doujinProviders.hitomi = {
      ...originalHitomi,
      async getGallery(idOrUrl) {
        return onePageGallery(idOrUrl, {
          pages: [
            `https://cdn.test/${idOrUrl}/0.jpg`,
            `https://cdn.test/${idOrUrl}/1.jpg`,
          ],
        });
      },
    };
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = String(input);
      fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
      if (url === "https://cdn.test/slot-a/1.jpg" && blockPage1) {
        page1Reached.resolve();
        await new Promise<void>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () =>
              reject(
                init.signal?.reason instanceof Error
                  ? init.signal.reason
                  : new Error("aborted")
              ),
            { once: true }
          );
        });
      }
      return new Response(Buffer.from(`img-${url}`), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }) as typeof fetch;

    const queue = new DownloadQueue(() =>
      makeSettings({ maxConcurrentDownloads: 1, maxImageConcurrency: 1 })
    );
    const idA = queue.enqueue("hitomi", "slot-a", "Slot A", "cbz");
    const idB = queue.enqueue("hitomi", "slot-b", "Slot B", "cbz");

    await page1Reached.promise;
    assert.equal(queue.pause(idA), true);
    await waitForIdle(queue, idA);

    const pausedA = queue.get(idA)!;
    assert.equal(pausedA.status, "paused");
    assert.equal(pausedA.speed, 0);
    assert.equal(pausedA.phase, null);
    assert.equal(pausedA.currentFile, null);
    assert.ok(
      fs.existsSync(path.join(getTmpDir(), "downloads", String(idA), "0")),
      "page 0 must survive pause"
    );

    // Because pausing A freed the single concurrency slot, B must complete while A stays paused!
    await waitForStatus(queue, idB, "completed");
    assert.equal(queue.get(idB)!.status, "completed");
    assert.equal(queue.get(idA)!.status, "paused");

    // Resume A: page 0 is NOT re-fetched, only page 1 is fetched, and A completes.
    blockPage1 = false;
    assert.equal(await queue.resume(idA), true);
    await waitForStatus(queue, idA, "completed");
    assert.equal(
      fetchCounts.get("https://cdn.test/slot-a/0.jpg"),
      1,
      "saved page 0 must not be re-fetched on resume"
    );
    assert.equal(fetchCounts.get("https://cdn.test/slot-a/1.jpg"), 2);
  });

  test("retry bumps revision and broadcasts queued state immediately even when all download slots are occupied", async () => {
    fs.mkdirSync(outputDir, { recursive: true });
    getDb().delete(schema.downloadQueue).run();
    const slotBlocked = Promise.withResolvers<void>();
    const releaseSlot = Promise.withResolvers<void>();

    doujinProviders.hitomi = {
      ...originalHitomi,
      async getGallery(idOrUrl) {
        if (idOrUrl === "holder") {
          slotBlocked.resolve();
          await releaseSlot.promise;
        }
        return onePageGallery(idOrUrl, {
          title: idOrUrl,
          pages: [`https://cdn.test/${idOrUrl}/0.jpg`],
        });
      },
    };
    globalThis.fetch = (async () =>
      new Response(Buffer.from("image-bytes"), {
        status: 200,
      })) as typeof fetch;

    const queue = new DownloadQueue(() =>
      makeSettings({ maxConcurrentDownloads: 1 })
    );
    const failedId = Number(
      getDb()
        .insert(schema.downloadQueue)
        .values({
          source: "hitomi",
          galleryId: "retry-full",
          status: "failed",
          outputFormat: "cbz",
          errorMessage: "HTTP 403",
          errorCode: "access-denied",
          phase: "downloading",
          revision: 5,
        })
        .run().lastInsertRowid
    );

    const holderId = queue.enqueue("hitomi", "holder", "Holder", "cbz");
    await slotBlocked.promise;

    const broadcasted: Array<{
      status: string;
      revision: number;
      phase: string | null;
    }> = [];
    const unsub = queue.subscribe((task) => {
      if (task.id === failedId)
        broadcasted.push({
          status: task.status,
          revision: task.revision,
          phase: task.phase,
        });
    });
    try {
      assert.equal(await queue.retry(failedId), true);
      assert.ok(
        broadcasted.length >= 1,
        "retry must broadcast immediately even when slots are full"
      );
      assert.equal(broadcasted[0].status, "queued");
      assert.equal(broadcasted[0].phase, null);
      assert.ok(
        broadcasted[0].revision > 5,
        "revision must increase so mergeDownloadPoll keeps the new state"
      );

      releaseSlot.resolve();
      await Promise.all([
        waitForStatus(queue, holderId, "completed"),
        waitForStatus(queue, failedId, "completed"),
      ]);
    } finally {
      releaseSlot.resolve();
      unsub();
    }
  });

  test("prioritize, pauseAll, resumeAll, retryFailed, clearCancelled, onSettingsChanged, shutdown, and orphan cleanup work cleanly", async () => {
    fs.mkdirSync(outputDir, { recursive: true });
    getDb().delete(schema.downloadQueue).run();
    const claimedOrder: string[] = [];
    const gates = new Map<string, PromiseWithResolvers<void>>();
    const reached = new Map<string, PromiseWithResolvers<void>>();

    doujinProviders.hitomi = {
      ...originalHitomi,
      async getGallery(idOrUrl) {
        claimedOrder.push(idOrUrl);
        reached.get(idOrUrl)?.resolve();
        const gate = gates.get(idOrUrl);
        if (gate) await gate.promise;
        return onePageGallery(idOrUrl, {
          title: idOrUrl,
          pages: [`https://cdn.test/${idOrUrl}/0.jpg`],
        });
      },
    };
    globalThis.fetch = (async () =>
      new Response(Buffer.from("ok-image"), { status: 200 })) as typeof fetch;

    let maxConcurrent = 1;
    const queue = new DownloadQueue(() =>
      makeSettings({ maxConcurrentDownloads: maxConcurrent })
    );

    // 1. Startup orphan cleanup removes stale scratch + staging dirs while keeping active task scratch dir.
    const orphanScratch = path.join(getTmpDir(), "downloads", "999999");
    const orphanStaging = path.join(outputDir, ".htosho-download-orphan");
    fs.mkdirSync(orphanScratch, { recursive: true });
    fs.writeFileSync(path.join(orphanScratch, "0"), "stale");
    fs.mkdirSync(orphanStaging, { recursive: true });
    fs.writeFileSync(path.join(orphanStaging, "001.jpg"), "stale");

    const keepPausedId = Number(
      getDb()
        .insert(schema.downloadQueue)
        .values({
          source: "hitomi",
          galleryId: "keep-paused",
          status: "paused",
          outputFormat: "cbz",
        })
        .run().lastInsertRowid
    );
    const keepScratch = path.join(
      getTmpDir(),
      "downloads",
      String(keepPausedId)
    );
    fs.mkdirSync(keepScratch, { recursive: true });
    fs.writeFileSync(path.join(keepScratch, "0"), "keep");

    queue.start();
    for (
      let i = 0;
      i < 50 && (fs.existsSync(orphanScratch) || fs.existsSync(orphanStaging));
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(
      fs.existsSync(orphanScratch),
      false,
      "orphaned tmp/downloads/<id> must be removed on startup"
    );
    assert.equal(
      fs.existsSync(orphanStaging),
      false,
      "orphaned .htosho-download-* dir must be removed on startup"
    );
    assert.equal(
      fs.existsSync(keepScratch),
      true,
      "paused task scratch dir must be preserved"
    );
    queue.cancel(keepPausedId);
    queue.remove(keepPausedId);

    // 2. Prioritize moves a queued item ahead of earlier queued items.
    gates.set("first", Promise.withResolvers<void>());
    reached.set("first", Promise.withResolvers<void>());
    const firstId = queue.enqueue("hitomi", "first", "First", "cbz");
    await reached.get("first")!.promise;
    const secondId = queue.enqueue("hitomi", "second", "Second", "cbz");
    const thirdId = queue.enqueue("hitomi", "third", "Third", "cbz");
    assert.equal(queue.prioritize(thirdId), true);
    assert.equal(
      queue.prioritize(firstId),
      false,
      "cannot prioritize an already downloading task"
    );

    // 3. onSettingsChanged wakes queued work immediately when concurrency increases.
    gates.set("third", Promise.withResolvers<void>());
    reached.set("third", Promise.withResolvers<void>());
    maxConcurrent = 2;
    queue.onSettingsChanged();
    await reached.get("third")!.promise;
    assert.deepEqual(
      claimedOrder.slice(0, 2),
      ["first", "third"],
      "prioritized task must claim next when slot opens"
    );

    // 4. pauseAll pauses queued tasks before active tasks so `second` is never claimed mid-sweep.
    assert.deepEqual(
      queue.pauseAll().toSorted(byId),
      [firstId, secondId, thirdId].toSorted(byId),
      "pauseAll names every download it paused"
    );
    gates.get("first")!.resolve();
    gates.get("third")!.resolve();
    await Promise.all([
      waitForIdle(queue, firstId),
      waitForIdle(queue, thirdId),
    ]);
    assert.equal(queue.get(firstId)!.status, "paused");
    assert.equal(queue.get(secondId)!.status, "paused");
    assert.equal(queue.get(thirdId)!.status, "paused");
    assert.equal(
      claimedOrder.includes("second"),
      false,
      "pauseAll must pause queued tasks first so slots do not refill"
    );

    // 5. resumeAll resumes every paused task.
    gates.clear();
    reached.clear();
    assert.deepEqual(
      queue.resumeAll().toSorted(byId),
      [firstId, secondId, thirdId].toSorted(byId)
    );
    await Promise.all([
      waitForStatus(queue, firstId, "completed"),
      waitForStatus(queue, secondId, "completed"),
      waitForStatus(queue, thirdId, "completed"),
    ]);

    // 6. retryFailed retries permanent failures, skips cancelled & retry-wait; clearCancelled removes only cancelled.
    const failedPermanent = Number(
      getDb()
        .insert(schema.downloadQueue)
        .values({
          source: "hitomi",
          galleryId: "perm-fail",
          status: "failed",
          outputFormat: "cbz",
          errorCode: "access-denied",
          errorMessage: "403",
        })
        .run().lastInsertRowid
    );
    const cancelledRow = Number(
      getDb()
        .insert(schema.downloadQueue)
        .values({
          source: "hitomi",
          galleryId: "cancelled-row",
          status: "failed",
          outputFormat: "cbz",
          errorCode: "cancelled",
          errorMessage: "Cancelled by user",
        })
        .run().lastInsertRowid
    );
    const retryWaitRow = Number(
      getDb()
        .insert(schema.downloadQueue)
        .values({
          source: "hitomi",
          galleryId: "retry-wait-row",
          status: "failed",
          outputFormat: "cbz",
          errorCode: "network",
          retryAt: new Date(Date.now() + 60_000).toISOString(),
          retryCount: 1,
        })
        .run().lastInsertRowid
    );
    const cancelledScratch = path.join(
      getTmpDir(),
      "downloads",
      String(cancelledRow)
    );
    fs.mkdirSync(cancelledScratch, { recursive: true });
    fs.writeFileSync(path.join(cancelledScratch, "0"), "partial");

    assert.deepEqual(await queue.retryFailed(), [failedPermanent]);
    await waitForStatus(queue, failedPermanent, "completed");
    assert.equal(queue.get(cancelledRow)!.state.type, "cancelled");
    assert.equal(queue.get(retryWaitRow)!.state.type, "retry-wait");

    assert.equal(queue.clearCancelled(), 1);
    assert.equal(queue.get(cancelledRow), null);
    assert.ok(
      queue.get(failedPermanent),
      "completed row must remain after clearCancelled"
    );
    assert.ok(
      queue.get(retryWaitRow),
      "retry-wait row must remain after clearCancelled"
    );
    for (let i = 0; i < 50 && fs.existsSync(cancelledScratch); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(
      fs.existsSync(cancelledScratch),
      false,
      "clearCancelled must remove scratch dirs"
    );

    // 7. shutdown aborts active work cleanly and leaves it queued for next startup.
    const shutStarted = Promise.withResolvers<void>();
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      shutStarted.resolve();
      await new Promise<void>((_, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () =>
            reject(
              init.signal?.reason instanceof Error
                ? init.signal.reason
                : new Error("aborted")
            ),
          { once: true }
        );
      });
      return new Response(Buffer.from("never"));
    }) as typeof fetch;
    const shutId = queue.enqueue("hitomi", "shut-task", "Shut Task", "cbz");
    await shutStarted.promise;
    await queue.shutdown(1000);
    assert.equal(queue.get(shutId)!.status, "queued");
    assert.equal(queue.isRunning(shutId), false);
  });

  test("a download cancelled just before shutdown stays cancelled", async () => {
    fs.mkdirSync(outputDir, { recursive: true });
    getDb().delete(schema.downloadQueue).run();
    const fetching = Promise.withResolvers<void>();
    doujinProviders.hitomi = {
      ...originalHitomi,
      getGallery: async (idOrUrl) => onePageGallery(idOrUrl),
    };
    globalThis.fetch = (_input, init) =>
      new Promise((_, reject) => {
        fetching.resolve();
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted"))
        );
      });
    const queue = new DownloadQueue(() => makeSettings());
    const id = queue.enqueue("hitomi", "cancel-shutdown", "Cancelled", "cbz");
    await fetching.promise;

    assert.equal(queue.cancel(id), true);
    assert.equal(queue.isRunning(id), true, "the run has not stopped yet");
    await queue.shutdown(1000);

    assert.equal(queue.isRunning(id), false);
    assert.equal(queue.get(id)?.status, "failed");
    assert.equal(queue.get(id)?.errorCode, "cancelled");
  });

  test("the manager keeps old failed and paused downloads behind 2,000 newer ones", () => {
    const db = getDb();
    db.delete(schema.downloadQueue).run();
    db.transaction((tx) => {
      for (let i = 0; i < 2002; i++)
        tx.insert(schema.downloadQueue)
          .values({
            source: "hitomi",
            galleryId: String(i),
            status: i === 0 ? "failed" : i === 1 ? "paused" : "queued",
            outputFormat: "cbz",
          })
          .run();
    });
    assert.deepEqual(
      singletonQueue
        .listForManager()
        .slice(-2)
        .map((row) => row.status),
      ["paused", "failed"]
    );
  });
});
