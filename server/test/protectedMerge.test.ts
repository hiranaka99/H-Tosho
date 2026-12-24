import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { and, eq, inArray } from "drizzle-orm";
import { webAppHeaders } from "./helpers/webApp.js";
import type { DoujinSource } from "../src/contracts/doujin.js";
import type { DownloadTask } from "../src/contracts/downloads.js";
import type {
  KavitaChapterDto,
  KavitaLibrary,
  KavitaSeries,
  KavitaSeriesMetadataDto,
} from "../src/kavita/types.js";
import type {
  KavitaMergePort,
  KavitaMergeSession,
  MergeDownloadPort,
  ProtectedMerge,
} from "../src/merge/types.js";
import { coverImage } from "./fixtures/coverImage.js";
import { kavitaLibrary, kavitaSeries } from "./helpers/kavita.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-protected-merge-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
// Cover repairs record their before and after images in Metadata history.
process.env.HTOSHO_COVER_HISTORY_LIMIT_MIB = "256";

// The path helpers capture fs.realpath via promisify at module load.
let observeRealpath: ((file: string) => void) | undefined;
const originalRealpath = fs.realpath;
fs.realpath = new Proxy(originalRealpath, {
  apply(target, receiver, args) {
    observeRealpath?.(String(args[0]));
    return Reflect.apply(target, receiver, args);
  },
});
await import("../src/lib/paths.js");
fs.realpath = originalRealpath;

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { createProtectedMerge, protectedMerge, ProtectedMergeError } =
  await import("../src/merge/index.js");
const {
  setKavitaConnection,
  setDownloaderSettings,
  DEFAULT_DOWNLOADER,
  setDoujinFeatures,
} = await import("../src/services/settings.js");
const { getFieldPolicy, saveFieldPolicy } =
  await import("../src/services/fieldPolicies.js");
const { listMetadataHistory, metadataHistoryDetail } =
  await import("../src/services/metadataHistory.js");
const { coverRepairTiming, repairMissingCoverWithinLock } =
  await import("../src/services/coverRepairWithinLock.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { parseComicInfo } = await import("../src/downloader/comicinfo.js");
const { readComicInfo, editComicInfo, hashArchiveFile } =
  await import("../src/lib/cbz.js");
const { archiveMutations, archiveResource, libraryMutations } =
  await import("../src/lib/mutations.js");
const { jobQueue, JobCancelled } = await import("../src/jobs/queue.js");
const { registerDownloadPublicationGuard } =
  await import("../src/downloader/publishGuard.js");
const { registerJobLifecycleHook } = await import("../src/jobs/lifecycle.js");
const { downloadQueue } = await import("../src/downloader/engine.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { api: previewApi } =
  await import("../src/routes/api/mergeProtection.js");
const { api: downloadsApi } = await import("../src/routes/api/downloads.js");
const { api: rootApi } = await import("../src/routes/api.js");

initDb();
setDoujinFeatures(true);
Object.assign(coverRepairTiming, { pollMs: 1, timeoutMs: 5 });
const originalFetch = globalThis.fetch;
const originalProvider = doujinProviders.hitomi;

/**
 * A blocking disk call stalls every other request while a NAS answers, so
 * Protected Merge review, staging, execution and Move Intent recovery must
 * only use async filesystem calls. Every test below runs under this watch.
 */
const blockingFsCalls: string[] = [];
const syncFsHelpers = new Set([
  "archiveResource",
  "resolveExistingFile",
  "listCbzFiles",
  "walk",
  "safeRealpath",
  "canonicalPath",
]);
function watchSyncFs<T extends object>(owner: T, name: keyof T & string) {
  const original = owner[name] as (...args: unknown[]) => unknown;
  const watched = Object.assign(function (this: unknown, ...args: unknown[]) {
    const caller = (new Error().stack ?? "")
      .split("\n")
      .slice(2)
      .map((line) => line.trim())
      .find((line) => {
        const fn = /^at (?:async )?([\w$.]+) /.exec(line)?.[1];
        return !fn || !syncFsHelpers.has(fn.split(".").pop()!);
      });
    if (caller && /[\\/]src[\\/]merge[\\/]/.test(caller))
      blockingFsCalls.push(`fs.${name} from ${caller}`);
    return original.apply(this, args);
  }, original);
  owner[name] = watched as T[keyof T & string];
}
for (const name of [
  "existsSync",
  "statSync",
  "lstatSync",
  "readdirSync",
  "mkdirSync",
  "accessSync",
  "realpathSync",
] as const)
  watchSyncFs(fs, name);
watchSyncFs(fs.realpathSync, "native");

afterEach(() => {
  globalThis.fetch = originalFetch;
  doujinProviders.hitomi = originalProvider;
  const calls = blockingFsCalls.splice(0);
  assert.deepEqual(calls, [], "Protected Merge made blocking disk calls");
});
after(async () => {
  await downloadQueue.shutdown(500);
});

let nextId = 1000;

function writeCbz(
  file: string,
  xml: string,
  extra: { name: string; data: Buffer }[] = []
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    buildZip([...extra, { name: "ComicInfo.xml", data: Buffer.from(xml) }])
  );
}

async function comicFields(file: string) {
  return parseComicInfo((await readComicInfo(file))!).fields;
}

interface FakeKavitaState {
  connectionKey: string;
  configured: boolean;
  libraries: KavitaLibrary[];
  series: KavitaSeries[];
  files: Map<number, string[]>;
  taskPending: boolean;
  /** How many times Kavita's task status was read. */
  statusCalls: number;
  chapterCalls: number[];
  /** Every Kavita session call, by method name. */
  calls: string[];
  /** How many times the library list was read. */
  libraryCalls: number;
  /** The library id of every series-list read. */
  seriesCalls: number[];
  deletedSeries: number[];
  libraryScans: number[];
  seriesScans: number[];
  titleUpdates: { seriesId: number; name: string }[];
  /** Kavita's series covers; a series without an entry has a cover. */
  covers: Map<
    number,
    { token: string | null; image: Buffer | null; locked: boolean }
  >;
  coverRefreshes: number[];
  coverUploads: { seriesId: number; image: Buffer; locked: boolean }[];
  /** What Kavita's forced metadata refresh does; by default it regenerates nothing. */
  onRefreshMetadata?: (seriesId: number) => void;
  onGetChapters?: (seriesId: number) => Promise<void> | void;
  onScanLibrary?: (libraryId: number) => Promise<void> | void;
  onScanSeries?: (libraryId: number, seriesId: number) => Promise<void> | void;
  onUpdateTitle?: (seriesId: number, name: string) => Promise<void> | void;
}

function createInMemoryKavita(
  initial: Partial<FakeKavitaState> & { root: string }
): {
  state: FakeKavitaState;
  port: KavitaMergePort;
} {
  const state: FakeKavitaState = {
    connectionKey: initial.connectionKey ?? "https://protected-merge.test",
    configured: initial.configured ?? true,
    libraries: initial.libraries ?? [
      kavitaLibrary({
        id: 7,
        name: "Library",
        path: initial.root,
        paths: [initial.root],
      }),
    ],
    series: initial.series ?? [],
    files: initial.files ?? new Map(),
    taskPending: initial.taskPending ?? false,
    statusCalls: 0,
    chapterCalls: [],
    calls: [],
    libraryCalls: 0,
    seriesCalls: [],
    deletedSeries: [],
    libraryScans: [],
    seriesScans: [],
    titleUpdates: [],
    covers: new Map(),
    coverRefreshes: [],
    coverUploads: [],
  };
  const port: KavitaMergePort = {
    connectionKey: () => (state.configured ? state.connectionKey : ""),
    current: () => {
      if (!state.configured) return null;
      const snapshotKey = state.connectionKey;
      return recordCalls(state, {
        connectionKey: snapshotKey,
        getLibraries: async () => {
          state.libraryCalls += 1;
          return state.libraries;
        },
        getSeries: async (libraryId) => {
          state.seriesCalls.push(libraryId);
          return state.series.filter((s) => s.libraryId === libraryId);
        },
        getSeriesById: async (seriesId) => {
          const hit = state.series.find((s) => s.id === seriesId);
          if (!hit) throw new Error(`Series ${seriesId} not found`);
          return hit;
        },
        getChaptersBySeries: async (seriesId): Promise<KavitaChapterDto[]> => {
          state.chapterCalls.push(seriesId);
          await state.onGetChapters?.(seriesId);
          return (state.files.get(seriesId) ?? []).map((filePath, i) => ({
            id: i + 1,
            files: [{ id: i + 1, filePath }],
          }));
        },
        scanLibrary: async (libraryId) => {
          state.libraryScans.push(libraryId);
          state.taskPending = true;
          await state.onScanLibrary?.(libraryId);
        },
        scanSeries: async (libraryId, seriesId) => {
          state.seriesScans.push(seriesId);
          state.taskPending = true;
          await state.onScanSeries?.(libraryId, seriesId);
        },
        deleteSeries: async (seriesId) => {
          state.deletedSeries.push(seriesId);
          state.series = state.series.filter((s) => s.id !== seriesId);
          state.files.delete(seriesId);
        },
        updateSeriesMetadata: async (seriesId, patch) => {
          state.titleUpdates.push({ seriesId, name: patch.name });
          await state.onUpdateTitle?.(seriesId, patch.name);
          const hit = state.series.find((s) => s.id === seriesId);
          if (hit) hit.name = patch.name;
        },
        isTaskRunning: async () => {
          state.statusCalls++;
          if (state.taskPending) {
            state.taskPending = false;
            return true;
          }
          return false;
        },
        getSeriesDto: async (seriesId) => {
          const hit = state.series.find((s) => s.id === seriesId);
          if (!hit) throw new Error(`Series ${seriesId} not found`);
          const cover = state.covers.get(seriesId) ?? {
            token: `series-${seriesId}.png`,
            locked: false,
          };
          return {
            ...kavitaSeries({
              id: hit.id,
              libraryId: hit.libraryId,
              name: hit.name,
              folderPath: hit.folderPath,
            }),
            coverImage: cover.token,
            coverImageLocked: cover.locked,
          };
        },
        // The merge reads only the series id and summary from this payload.
        getSeriesMetadata: async (seriesId) =>
          ({
            seriesId,
            summary: "Fixture summary",
          }) as KavitaSeriesMetadataDto,
        // Merges never capture covers; any cover read is a test failure.
        getServerInfo: async () => {
          throw new Error("Protected Merge must not read cover history");
        },
        getSeriesCoverForHistory: async () => {
          throw new Error("Protected Merge must not read cover history");
        },
        getVolumeCoverForHistory: async () => {
          throw new Error("Protected Merge must not read cover history");
        },
        getVolumeForCoverHistory: async () => {
          throw new Error("Protected Merge must not read cover history");
        },
      });
    },
  };
  return { state, port };
}

/** `session`, recording each Kavita call in `state.calls`. */
function recordCalls(
  state: FakeKavitaState,
  session: KavitaMergeSession
): KavitaMergeSession {
  return new Proxy(session, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        state.calls.push(String(property));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/**
 * The Kavita calls a cover repair makes, over the same in-memory state. The
 * merge session itself never reads covers; only the repair after it does.
 */
function inMemoryCoverClient(state: FakeKavitaState, port: KavitaMergePort) {
  const session = () => port.current()!;
  return {
    getSeriesDto: (seriesId: number) => session().getSeriesDto(seriesId),
    getSeriesMetadata: (seriesId: number) =>
      session().getSeriesMetadata(seriesId),
    getLibraries: async () => state.libraries,
    getChaptersBySeries: (seriesId: number) =>
      session().getChaptersBySeries(seriesId),
    getServerInfo: async () => ({ version: "0.9.1", installId: "install" }),
    getSeriesCoverForHistory: async (seriesId: number) => {
      const image = state.covers.get(seriesId)?.image;
      return image ? { data: image, contentType: "image/png" } : null;
    },
    getVolumeCoverForHistory: async () => null,
    getVolumeForCoverHistory: async () => {
      throw new Error("A series cover repair reads no volume cover");
    },
    // Kavita's cover task finishes as soon as the refresh is requested.
    isTaskRunning: async () => false,
    refreshSeriesMetadata: async (_libraryId: number, seriesId: number) => {
      state.coverRefreshes.push(seriesId);
      state.onRefreshMetadata?.(seriesId);
    },
    updateSeriesCover: async (
      seriesId: number,
      image: Buffer,
      locked: boolean
    ) => {
      state.coverUploads.push({ seriesId, image, locked });
      state.covers.set(seriesId, {
        token: `upload-${seriesId}.png`,
        image,
        locked,
      });
    },
  };
}

const readTask = (id: number): DownloadTask | null => downloadQueue.get(id);

/** In-memory + SQLite-backed download adapter so tests drive download staging without real HTTP image transfers. */
function createScriptedDownloads(root: string): {
  port: MergeDownloadPort;
  enqueued: {
    id: number;
    source: DoujinSource;
    galleryId: string;
    title: string;
    chapter?: number;
    mergeJobId: number;
  }[];
  cancelledIds: number[];
  completeTask: (id: number, file: string, xml?: string) => void;
  failTask: (id: number, message: string) => void;
  onEnqueue?: (
    id: number,
    plan: {
      source: DoujinSource;
      galleryId: string;
      title: string;
      chapter?: number;
      mergeJobId: number;
    }
  ) => void;
} {
  const listeners = new Set<(task: DownloadTask) => void>();
  const removalListeners = new Set<(ids: number[]) => void>();
  const enqueued: {
    id: number;
    source: DoujinSource;
    galleryId: string;
    title: string;
    chapter?: number;
    mergeJobId: number;
  }[] = [];
  const cancelledIds: number[] = [];

  const emit = (id: number) => {
    const task = readTask(id);
    if (!task) return;
    for (const listener of listeners) listener(task);
  };

  const api = {
    enqueued,
    cancelledIds,
    onEnqueue: undefined as
      | ((
          id: number,
          plan: {
            source: DoujinSource;
            galleryId: string;
            title: string;
            chapter?: number;
            mergeJobId: number;
          }
        ) => void)
      | undefined,
    completeTask(
      id: number,
      file: string,
      xml = "<ComicInfo><Series>Incoming</Series></ComicInfo>"
    ) {
      if (!fs.existsSync(file))
        writeCbz(file, xml, [{ name: "001.jpg", data: Buffer.from("img") }]);
      getDb()
        .update(schema.downloadQueue)
        .set({ status: "completed", outputPath: file, outputFormat: "cbz" })
        .where(eq(schema.downloadQueue.id, id))
        .run();
      emit(id);
    },
    failTask(id: number, message: string) {
      getDb()
        .update(schema.downloadQueue)
        .set({
          status: "failed",
          errorMessage: message,
          errorCode: "unknown",
          retryAt: null,
        })
        .where(eq(schema.downloadQueue.id, id))
        .run();
      emit(id);
    },
    port: {
      get: (id: number) => readTask(id),
      findActive: (source: DoujinSource, galleryId: string) =>
        downloadQueue.findActive(source, galleryId),
      findCompleted: (source: DoujinSource, galleryId: string) =>
        downloadQueue.findCompleted(source, galleryId),
      hasPendingRetry: (id: number) => downloadQueue.hasPendingRetry(id),
      isRunning: (id: number) => downloadQueue.isRunning(id),
      enqueueForMerge: (plan) => {
        const res = getDb()
          .insert(schema.downloadQueue)
          .values({
            source: plan.source,
            galleryId: plan.galleryId,
            title: plan.title,
            status: "queued",
            outputFormat: "cbz",
            chapterNumber: plan.chapter ?? null,
            mergeJobId: plan.mergeJobId,
            sourceUrl: plan.url ?? null,
          })
          .run();
        const id = Number(res.lastInsertRowid);
        enqueued.push({ id, ...plan });
        queueMicrotask(() => {
          if (api.onEnqueue) {
            api.onEnqueue(id, plan);
          } else {
            const out = path.join(
              root,
              "downloads",
              `${plan.galleryId}-${id}.cbz`
            );
            api.completeTask(id, out);
          }
        });
        return id;
      },
      retry: async (id: number) => {
        const row = readTask(id);
        if (!row) return false;
        getDb()
          .update(schema.downloadQueue)
          .set({
            status: "queued",
            errorMessage: null,
            errorCode: null,
            retryAt: null,
          })
          .where(eq(schema.downloadQueue.id, id))
          .run();
        queueMicrotask(() => {
          if (api.onEnqueue) {
            api.onEnqueue(id, {
              source: row.source,
              galleryId: row.galleryId,
              title: row.title ?? row.galleryId,
              chapter: row.chapterNumber ?? undefined,
              mergeJobId: row.mergeJobId ?? 0,
            });
          } else {
            const out = path.join(
              root,
              "downloads",
              `${row.galleryId}-${id}.cbz`
            );
            api.completeTask(id, out);
          }
        });
        return true;
      },
      cancel: (id: number) => {
        cancelledIds.push(id);
        getDb()
          .update(schema.downloadQueue)
          .set({
            status: "failed",
            errorMessage: "Cancelled by user",
            errorCode: "cancelled",
            retryAt: null,
          })
          .where(eq(schema.downloadQueue.id, id))
          .run();
        emit(id);
        return true;
      },
      cancelByMergeJob: (mergeJobId: number) => {
        for (const row of getDb()
          .select({ id: schema.downloadQueue.id })
          .from(schema.downloadQueue)
          .where(eq(schema.downloadQueue.mergeJobId, mergeJobId))
          .all()) {
          api.port.cancel(row.id);
        }
      },
      attachToMergeJob: (
        downloadIds: readonly number[],
        mergeJobId: number
      ) => {
        if (!downloadIds.length) return;
        getDb()
          .update(schema.downloadQueue)
          .set({ mergeJobId })
          .where(inArray(schema.downloadQueue.id, [...downloadIds]))
          .run();
      },
      reassignMergeJob: (
        downloadId: number,
        fromMergeJobId: number,
        toMergeJobId: number
      ) => {
        getDb()
          .update(schema.downloadQueue)
          .set({ mergeJobId: toMergeJobId })
          .where(
            and(
              eq(schema.downloadQueue.id, downloadId),
              eq(schema.downloadQueue.mergeJobId, fromMergeJobId)
            )
          )
          .run();
      },
      markOutputPublished: (oldPath: string, newPath: string) => {
        getDb()
          .update(schema.downloadQueue)
          .set({ outputPath: newPath, mergeJobId: null })
          .where(eq(schema.downloadQueue.outputPath, oldPath))
          .run();
      },
      subscribe: (listener: (task: DownloadTask) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      subscribeRemovals: (listener: (ids: number[]) => void) => {
        removalListeners.add(listener);
        return () => removalListeners.delete(listener);
      },
    } as MergeDownloadPort,
  };
  return api;
}

function makeFixture(
  label: string,
  opts?: {
    mappings?: { kavitaPath: string; localPath: string }[];
    kavitaCacheTtlMs?: number;
    /** Kavita scan polling; the defaults keep tests fast. */
    scan?: { pollMs: number; graceMs: number };
  }
) {
  const root = path.join(dataDir, label);
  fs.mkdirSync(root, { recursive: true });
  const connectionKey = "https://protected-merge.test";
  setKavitaConnection({ baseUrl: connectionKey, apiKey: "fixture" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: root,
    libraryPathMappings: opts?.mappings ?? [],
  });

  const sourceId = nextId++;
  const targetId = nextId++;
  const source = path.join(root, "Source", "Chapter.cbz");
  const targetDir = path.join(root, "Target");
  const targetFile = path.join(targetDir, "Existing.cbz");
  writeCbz(
    source,
    "<ComicInfo><Series>Source</Series><Writer>Keep</Writer></ComicInfo>",
    [{ name: "001.jpg", data: Buffer.from("src") }]
  );
  writeCbz(
    targetFile,
    "<ComicInfo><Series>Target</Series><Number>12</Number><Writer>Keep</Writer></ComicInfo>",
    [{ name: "001.jpg", data: Buffer.from("tgt") }]
  );

  const kavita = createInMemoryKavita({
    root,
    connectionKey,
    series: [
      kavitaSeries({
        id: sourceId,
        libraryId: 7,
        name: "Source",
        folderPath: path.dirname(source),
      }),
      kavitaSeries({
        id: targetId,
        libraryId: 7,
        name: "Target",
        folderPath: targetDir,
      }),
    ],
    files: new Map([
      [sourceId, [source]],
      [targetId, [targetFile]],
    ]),
  });

  // Default scan handler indexes every .cbz currently in targetDir under the target series.
  kavita.state.onScanSeries = (_libId, sid) => {
    const existingFiles = fs.existsSync(targetDir)
      ? fs
          .readdirSync(targetDir)
          .filter((f) => f.endsWith(".cbz"))
          .map((f) => path.join(targetDir, f))
      : [];
    kavita.state.files.set(sid, existingFiles);
  };
  kavita.state.onScanLibrary = () => {
    const existingFiles = fs.existsSync(targetDir)
      ? fs
          .readdirSync(targetDir)
          .filter((f) => f.endsWith(".cbz"))
          .map((f) => path.join(targetDir, f))
      : [];
    const target = kavita.state.series.find((s) => s.folderPath === targetDir);
    if (target) kavita.state.files.set(target.id, existingFiles);
  };

  const downloads = createScriptedDownloads(root);
  const discoveryQueued: { targetDir: string; seriesName?: string }[] = [];
  let duplicateKeys = new Set<string>();
  let clockNow = 1_000_000;

  const merge: ProtectedMerge = createProtectedMerge(
    {
      kavita: kavita.port,
      settings: {
        getDownloaderPaths: () => ({
          downloadDirectory: root,
          libraryPathMappings: opts?.mappings ?? [],
        }),
      },
      downloads: downloads.port,
      covers: {
        repairMissingCoverWithinLock: (series, options) =>
          repairMissingCoverWithinLock(
            inMemoryCoverClient(kavita.state, kavita.port),
            series,
            options
          ),
      },
      jobs: {
        get: (id) => jobQueue.get(id),
        enqueueMergeJob: (command, initialState) =>
          jobQueue.enqueue("merge-series", command, initialState),
        setProgress: (jobId, current, total) =>
          jobQueue.setProgress(jobId, current, total),
        isCancelRequested: (jobId) => jobQueue.isCancelRequested(jobId),
        updateContext: (jobId, context) => {
          jobQueue.updateContext(jobId, context);
        },
        invalidateContextCache: (ids) => jobQueue.invalidateContextCache(ids),
        log: (id, level, message) => jobQueue.log(id, level, message),
      },
      libraryIndex: {
        checkDownloadDuplicates: async () => duplicateKeys,
        invalidateDuplicateArchive: () => {},
        queueMatchDiscovery: (dir, name) => {
          discoveryQueued.push({ targetDir: dir, seriesName: name });
        },
      },
    },
    {
      kavitaCacheTtlMs: opts?.kavitaCacheTtlMs ?? 5_000,
      downloadFallbackPollMs: 50,
      scanPollMs: opts?.scan?.pollMs ?? 10,
      scanGraceMs: opts?.scan?.graceMs ?? 20,
      // Real scan polling needs a real verification budget.
      mergeVerifyTimeoutMs: opts?.scan ? 25 * 60_000 : 500,
      now: () => clockNow,
      sleep: async (ms) => {
        clockNow += ms;
      },
    }
  );

  // Register this instance's lifecycle hook so retry, clearFailed and cancel tests use it.
  registerJobLifecycleHook("merge-series", merge.jobLifecycleHook);

  return {
    root,
    sourceId,
    targetId,
    source,
    targetDir,
    targetFile,
    kavita: kavita.state,
    downloads,
    discoveryQueued,
    merge,
    setDuplicateKeys: (keys: string[]) => {
      duplicateKeys = new Set(keys);
    },
    advanceClock: (ms: number) => {
      clockNow += ms;
    },
    clock: () => clockNow,
  };
}

// =========================================================================
// 1. Preview & Authority Resolution
// =========================================================================

test("preview resolves source and target Field Policies and blocks protected implicit source restamping", async () => {
  const f = makeFixture("path-only");
  await saveFieldPolicy(f.sourceId, ["title", "summary"], 0);
  await saveFieldPolicy(f.targetId, ["tags"], 0);

  const preview = await f.merge.preview({
    sourceFiles: [f.source],
    targetDir: f.targetDir,
  });
  assert.equal(preview.canQueue, false);
  assert.deepEqual(preview.inheritedFields, ["title", "summary", "tags"]);
  assert.deepEqual(
    preview.series.map((s) => [s.seriesId, s.role, s.titleChange]),
    [
      [f.sourceId, "source", true],
      [f.targetId, "target", false],
    ]
  );
  assert.equal(fs.existsSync(f.source), true);
  assert.match((await readComicInfo(f.source))!, /<Series>Source<\/Series>/);
});

test("matching Kavita series names never bypass protected ComicInfo.Series changes or malformed XML", async () => {
  const f = makeFixture("xml-title");
  await saveFieldPolicy(f.sourceId, ["title"], 0);
  f.kavita.series = [
    kavitaSeries({
      id: f.sourceId,
      libraryId: 7,
      name: "Target",
      folderPath: path.dirname(f.source),
    }),
    kavitaSeries({
      id: f.targetId,
      libraryId: 7,
      name: "Target",
      folderPath: f.targetDir,
    }),
  ];
  for (const xml of [
    "<ComicInfo><Series>Different XML</Series></ComicInfo>",
    "<ComicInfo><Writer>Only credits</Writer></ComicInfo>",
  ]) {
    writeCbz(f.source, xml);
    assert.equal(
      (
        await f.merge.preview({
          sourceFiles: [f.source],
          targetDir: f.targetDir,
        })
      ).canQueue,
      false
    );
  }
  writeCbz(
    f.source,
    "<ComicInfo><Series>Target</Series><Series>Other</Series></ComicInfo>"
  );
  await assert.rejects(
    f.merge.preview({ sourceFiles: [f.source], targetDir: f.targetDir }),
    /malformed|ambiguous/
  );
});

test("unchanged protected target permits adding a genuinely unassociated archive", async () => {
  const f = makeFixture("unassociated");
  await saveFieldPolicy(f.targetId, ["title", "cover"], 0);
  f.kavita.files.set(f.sourceId, []);

  const preview = await f.merge.preview({
    seriesId: f.targetId,
    sourceFiles: [f.source],
  });
  assert.equal(preview.canQueue, true);
  assert.equal(preview.unassociatedArchives, 1);
  assert.deepEqual(preview.inheritedFields, ["title", "cover"]);
  assert.match(preview.warnings.join(" "), /no indexed series policy/);
});

test("invalid requests, escaping symlinks, ambiguous ownership, unmapped sources, and corrupt archives fail closed", async () => {
  const f = makeFixture("fail-closed");
  await assert.rejects(
    f.merge.preview({
      targetDir: f.targetDir,
      mergeProtection: { connectionKey: "fake" },
    }),
    (err) => err instanceof ProtectedMergeError && err.status === 400
  );
  await assert.rejects(
    f.merge.preview({
      targetDir: f.targetDir,
      sourceFiles: [f.source],
      sourceSeriesIds: [999999],
    }),
    /does not own/
  );
  await assert.rejects(
    f.merge.preview({
      targetDir: path.dirname(dataDir),
      sourceFiles: [f.source],
    }),
    /allowed/
  );

  // Escaping symlink outside allowed roots is rejected before creating directories.
  const outside = path.join(dataDir, "outside-symlink-target");
  fs.mkdirSync(outside, { recursive: true });
  const link = path.join(f.root, "Link");
  fs.symlinkSync(
    outside,
    link,
    process.platform === "win32" ? "junction" : "dir"
  );
  await assert.rejects(
    f.merge.preview({
      sourceFiles: [f.source],
      targetDir: path.join(link, "Not created"),
    }),
    /allowed/
  );
  assert.equal(fs.existsSync(path.join(outside, "Not created")), false);

  // Archive indexed under multiple series fails closed.
  f.kavita.files.set(f.targetId, [f.targetFile, f.source]);
  await assert.rejects(
    f.merge.preview({ targetDir: f.targetDir, sourceFiles: [f.source] }),
    /multiple series/
  );

  // Corrupt zip fails closed.
  f.kavita.files.set(f.targetId, [f.targetFile]);
  fs.writeFileSync(f.source, "corrupt zip");
  await assert.rejects(
    f.merge.preview({ targetDir: f.targetDir, sourceFiles: [f.source] })
  );

  // Unmapped Kavita library paths fail closed rather than treating sources as unassociated.
  writeCbz(f.source, "<ComicInfo><Series>Source</Series></ComicInfo>");
  f.kavita.libraries = [
    kavitaLibrary({
      id: 7,
      name: "Remote",
      path: "/unmounted-kavita-library",
      paths: ["/unmounted-kavita-library"],
    }),
  ];
  f.kavita.series = [
    kavitaSeries({
      id: f.sourceId,
      libraryId: 7,
      name: "Source",
      folderPath: "/unmounted-kavita-library/Source",
    }),
  ];
  f.kavita.files = new Map([
    [f.sourceId, ["/unmounted-kavita-library/Source/Chapter.cbz"]],
  ]);
  await assert.rejects(
    f.merge.preview({ sourceFiles: [f.source], targetDir: f.targetDir }),
    /Map Kavita library paths/
  );
});

test("a missing native folder under a mapped host root cannot rule out chapter ownership", async () => {
  const label = "missing-native-folder";
  const f = makeFixture(label, {
    mappings: [
      { kavitaPath: "/remote-books", localPath: path.join(dataDir, label) },
    ],
  });
  f.kavita.libraries = [
    kavitaLibrary({ id: 7, name: "Remote", paths: ["/remote-books"] }),
  ];
  const source = f.kavita.series.find((item) => item.id === f.sourceId)!;
  source.folderPath = path.join(f.root, "Missing");
  source.name = "Different name";
  await saveFieldPolicy(f.sourceId, ["title"], 0);
  const preview = await f.merge.preview({
    targetDir: f.targetDir,
    sourceFiles: [f.source],
  });
  assert.equal(preview.canQueue, false);
  assert.deepEqual(preview.inheritedFields, ["title"]);
});

test("preview skips unrelated mapped series chapters and still inspects unmapped series", async () => {
  const f = makeFixture("scoped-chapters");
  const unrelatedId = nextId++;
  const unrelatedDir = path.join(f.root, "UnrelatedMapped");
  fs.mkdirSync(unrelatedDir, { recursive: true });
  f.kavita.series.push(
    kavitaSeries({
      id: unrelatedId,
      libraryId: 7,
      name: "Completely Different",
      folderPath: unrelatedDir,
    })
  );
  f.kavita.files.set(unrelatedId, [path.join(unrelatedDir, "Other.cbz")]);

  await f.merge.preview({ sourceFiles: [f.source], targetDir: f.targetDir });
  assert.equal(f.kavita.chapterCalls.includes(unrelatedId), false);
  assert.ok(
    f.kavita.chapterCalls.includes(f.sourceId) &&
      f.kavita.chapterCalls.includes(f.targetId)
  );

  f.kavita.chapterCalls.length = 0;
  f.kavita.series = [
    ...f.kavita.series.filter((s) => s.id !== unrelatedId),
    kavitaSeries({
      id: unrelatedId,
      libraryId: 7,
      name: "Unmapped",
      folderPath: undefined,
    }),
  ];
  f.kavita.files.set(unrelatedId, ["/unmapped-lib/Unmapped/Book.cbz"]);
  await assert.rejects(
    f.merge.preview({ sourceFiles: [f.source], targetDir: f.targetDir }),
    /Map Kavita library paths/
  );
  assert.equal(f.kavita.chapterCalls.includes(unrelatedId), true);
});

// =========================================================================
// 2. Full Merge Execution, Rescan Verification, Rename & Cleanup
// =========================================================================

test("executeMergeJob rejects a title lock committed after queueing before moving any file", async () => {
  const f = makeFixture("after-enqueue");
  const id = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: [f.source],
    sourceSeriesIds: [f.sourceId],
  });
  await saveFieldPolicy(f.sourceId, ["title"], 0);

  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(id)!, () => {}),
    /protected/
  );
  assert.equal(fs.existsSync(f.source), true);
  assert.deepEqual(fs.readdirSync(f.targetDir), ["Existing.cbz"]);
});

test("executeMergeJob commits existing chapter edits, incoming chapters, metadata history, source cleanup, and Field Policy inheritance", async () => {
  const f = makeFixture("full-merge");
  await saveFieldPolicy(f.sourceId, ["summary", "cover"], 0);
  await saveFieldPolicy(f.targetId, ["tags"], 0);
  const cleared = path.join(f.targetDir, "Cleared.cbz");
  writeCbz(
    cleared,
    "<ComicInfo><Series>Target</Series><Number>8</Number></ComicInfo>"
  );
  f.kavita.files.set(f.targetId, [f.targetFile, cleared]);

  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
    chapters: { [f.source]: "13" },
    existingChapters: { [f.targetFile]: "7.5", [cleared]: "" },
  });
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.deepEqual(result, { processed: 1, matched: 0, failed: 0 });
  assert.equal(fs.existsSync(f.source), false);
  assert.equal((await comicFields(f.targetFile)).Number, "7.5");
  assert.equal((await comicFields(cleared)).Number ?? "", "");
  const movedPath = path.join(f.targetDir, "Chapter.cbz");
  assert.equal((await comicFields(movedPath)).Series, "Target");
  assert.equal((await comicFields(movedPath)).Number, "13");
  assert.deepEqual(f.kavita.deletedSeries, [f.sourceId]);
  assert.deepEqual(getFieldPolicy(f.targetId).lockedFields, [
    "summary",
    "tags",
    "cover",
  ]);

  const operation = listMetadataHistory(f.targetId).items[0];
  assert.equal(operation.origin, "merge-metadata");
  const detail = metadataHistoryDetail(f.targetId, operation.id)!;
  assert.equal(detail.archives.length, 3);
  assert.equal(
    detail.archives.find((a) => a.target === "Existing.cbz")!.status,
    "observed"
  );
});

test("invalid existing chapter edits fail before moving any incoming archive", async () => {
  const f = makeFixture("invalid-existing-edits");
  const badPathId = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: [f.source],
    existingChapters: { [f.source]: "4" },
  });
  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(badPathId)!, () => {}),
    /not an existing target archive/
  );
  assert.equal(fs.existsSync(f.source), true);
  assert.deepEqual(fs.readdirSync(f.targetDir), ["Existing.cbz"]);
});

test("deferred Kavita library scan triggers follow-up series rescan until all moved archives land", async () => {
  const f = makeFixture("deferred-scan");
  const newTarget = path.join(f.root, "Promeia");
  fs.mkdirSync(newTarget, { recursive: true });
  const sources = [1, 2, 3].map((n) => {
    const file = path.join(f.root, `src-${n}`, `Chapter ${n}.cbz`);
    writeCbz(file, "<ComicInfo><Series>Old Name</Series></ComicInfo>");
    return file;
  });
  const moved = sources.map((s) => path.join(newTarget, path.basename(s)));
  const newSeriesId = nextId++;
  let libScans = 0;
  f.kavita.onScanLibrary = () => {
    libScans += 1;
    if (!f.kavita.series.some((s) => s.id === newSeriesId)) {
      f.kavita.series.push(
        kavitaSeries({
          id: newSeriesId,
          libraryId: 7,
          name: "Promeia",
          folderPath: newTarget,
        })
      );
    }
    // First scan misses chapter 3 (simulating an in-flight scan dropping our request).
    f.kavita.files.set(newSeriesId, libScans === 1 ? moved.slice(0, 2) : moved);
  };
  f.kavita.onScanSeries = (_libId, sid) => {
    f.kavita.files.set(sid, moved);
  };

  const id = jobQueue.enqueue("merge-series", {
    targetDir: newTarget,
    sourceFiles: sources,
  });
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.deepEqual(result, { processed: 3, matched: 0, failed: 0 });
  assert.equal(f.kavita.libraryScans.length, 1);
  assert.deepEqual(f.kavita.seriesScans, [newSeriesId]);
  assert.deepEqual(fs.readdirSync(newTarget).toSorted(), [
    "Chapter 1.cbz",
    "Chapter 2.cbz",
    "Chapter 3.cbz",
  ]);
});

test("a fast Kavita scan confirms the merge within seconds instead of the full grace window", async () => {
  const f = makeFixture("fast-merge-scan", {
    scan: { pollMs: 5_000, graceMs: 15_000 },
  });
  const defaultScan = f.kavita.onScanSeries!;
  f.kavita.onScanSeries = async (libId, sid) => {
    await defaultScan(libId, sid);
    // The scan finishes before the first poll: Kavita never shows it running.
    f.kavita.taskPending = false;
  };
  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
  });
  const startedAt = f.clock();
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.deepEqual(result, { processed: 1, matched: 0, failed: 0 });
  assert.deepEqual(f.kavita.seriesScans, [f.targetId]);
  const elapsed = f.clock() - startedAt;
  assert.ok(elapsed >= 1_000 && elapsed <= 3_000, `settled after ${elapsed}ms`);
  assert.ok(f.kavita.statusCalls <= 3, `${f.kavita.statusCalls} status reads`);
});

test("a merge the early check cannot confirm still waits out the grace window", async () => {
  const f = makeFixture("slow-merge-scan", {
    scan: { pollMs: 5_000, graceMs: 15_000 },
  });
  const moved = path.join(f.targetDir, "Chapter.cbz");
  f.kavita.onScanSeries = (_libId, sid) => {
    f.kavita.taskPending = false;
    // A deferred scan: Kavita indexes the moved archive only after the grace window.
    if (f.kavita.seriesScans.length > 1)
      f.kavita.files.set(sid, [f.targetFile, moved]);
  };
  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
  });
  const startedAt = f.clock();
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.deepEqual(result, { processed: 1, matched: 0, failed: 0 });
  assert.ok(f.clock() - startedAt >= 15_000);
});

test("merge verification is not satisfied by books already in the target series", async () => {
  const f = makeFixture("verify-not-skewed");
  const source2 = path.join(path.dirname(f.source), "Chapter 2.cbz");
  writeCbz(source2, "<ComicInfo><Series>Source</Series></ComicInfo>");
  f.kavita.files.set(f.sourceId, [f.source, source2]);
  const moved = [f.source, source2].map((file) =>
    path.join(f.targetDir, path.basename(file))
  );
  let scans = 0;
  f.kavita.onScanSeries = (_libId, sid) => {
    scans += 1;
    // The first scan indexes as many books as were moved, but one of them is
    // the pre-existing book: a count alone would wrongly call this verified.
    f.kavita.files.set(
      sid,
      scans === 1 ? [f.targetFile, moved[0]] : [f.targetFile, ...moved]
    );
  };

  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source, source2],
  });
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.deepEqual(result, { processed: 2, matched: 0, failed: 0 });
  assert.deepEqual(f.kavita.seriesScans, [f.targetId, f.targetId]);
  assert.equal(f.kavita.libraryScans.length, 0);
});

test("bind-mount path mapping rescans and verifies existing target series", async () => {
  const hostRoot = path.join(dataDir, "bind-mount");
  const f = makeFixture("bind-mount-host", {
    mappings: [{ kavitaPath: "/media/Doujins", localPath: hostRoot }],
  });
  const targetDir = path.join(hostRoot, "BindTarget");
  const existing = path.join(targetDir, "Existing.cbz");
  const src = path.join(hostRoot, "Incoming", "Part 2.cbz");
  writeCbz(
    existing,
    "<ComicInfo><Series>BindTarget</Series><Number>1</Number></ComicInfo>"
  );
  writeCbz(src, "<ComicInfo><Series>Incoming</Series></ComicInfo>");
  const bindSeriesId = nextId++;
  f.kavita.libraries = [
    kavitaLibrary({
      id: 7,
      name: "Doujins",
      path: "/media/Doujins",
      paths: ["/media/Doujins"],
    }),
  ];
  f.kavita.series = [
    kavitaSeries({
      id: bindSeriesId,
      libraryId: 7,
      name: "BindTarget",
      folderPath: "/media/Doujins/BindTarget",
    }),
  ];
  f.kavita.files = new Map([
    [bindSeriesId, ["/media/Doujins/BindTarget/Existing.cbz"]],
  ]);
  f.kavita.onScanSeries = (_libId, sid) => {
    f.kavita.files.set(sid, [
      "/media/Doujins/BindTarget/Existing.cbz",
      "/media/Doujins/BindTarget/Part 2.cbz",
    ]);
  };

  const id = jobQueue.enqueue("merge-series", {
    seriesId: bindSeriesId,
    sourceFiles: [src],
    chapters: { [src]: "2" },
  });
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.deepEqual(result, { processed: 1, matched: 0, failed: 0 });
  assert.deepEqual(f.kavita.seriesScans, [bindSeriesId]);
  assert.equal(
    (await comicFields(path.join(targetDir, "Part 2.cbz"))).Number,
    "2"
  );
});

test("a library reached through a link merges, stamps the chosen chapter numbers and keeps its download rows", async () => {
  const real = path.join(dataDir, "linked-library-real");
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(
    real,
    path.join(dataDir, "linked-library"),
    process.platform === "win32" ? "junction" : "dir"
  );
  // Every fixture path is spelled through the link, as Kavita, the web app
  // and the download engine report it; the merge works on the real paths.
  const f = makeFixture("linked-library");
  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
    chapters: { [f.source]: "13" },
    downloads: [
      {
        source: "hitomi",
        galleryId: "linked-dl",
        title: "Linked",
        chapter: "14",
      },
    ],
  });
  // The source folder is emptied and removed, and its series is still merged.
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.deepEqual(result, { processed: 2, matched: 0, failed: 0 });
  assert.equal(fs.existsSync(path.dirname(f.source)), false);
  assert.deepEqual(f.kavita.deletedSeries, [f.sourceId]);
  const moved = path.join(f.targetDir, "Chapter.cbz");
  assert.equal((await comicFields(moved)).Series, "Target");
  assert.equal((await comicFields(moved)).Number, "13");

  const download = downloadQueue.findCompleted("hitomi", "linked-dl")!;
  assert.equal(download.mergeJobId, null);
  assert.equal(
    archiveResource(path.dirname(download.outputPath!)),
    archiveResource(f.targetDir)
  );
  assert.equal((await comicFields(download.outputPath!)).Number, "14");
});

function sourceChapters(f: ReturnType<typeof makeFixture>, count: number) {
  const sources = [f.source];
  for (let i = 2; i <= count; i++) {
    const file = path.join(path.dirname(f.source), `Chapter ${i}.cbz`);
    writeCbz(file, "<ComicInfo><Series>Source</Series></ComicInfo>");
    sources.push(file);
  }
  f.kavita.files.set(f.sourceId, sources);
  return sources;
}

/**
 * Runs a merge of `sourceCount` archives plus `editCount` existing chapter
 * edits into a target, beside an unrelated second library, and reports the
 * Kavita library, series and chapter reads it made.
 */
async function mergeLookupCounts(
  label: string,
  sourceCount: number,
  editCount: number
) {
  const f = makeFixture(label);
  const otherRoot = path.join(f.root, "Other");
  const otherDir = path.join(otherRoot, "Unrelated");
  writeCbz(
    path.join(otherDir, "Book.cbz"),
    "<ComicInfo><Series>Unrelated</Series></ComicInfo>"
  );
  const otherId = nextId++;
  f.kavita.libraries = [
    ...f.kavita.libraries,
    kavitaLibrary({
      id: 8,
      name: "Other",
      path: otherRoot,
      paths: [otherRoot],
    }),
  ];
  f.kavita.series = [
    ...f.kavita.series,
    kavitaSeries({
      id: otherId,
      libraryId: 8,
      name: "Unrelated",
      folderPath: otherDir,
    }),
  ];
  f.kavita.files.set(otherId, [path.join(otherDir, "Book.cbz")]);

  const sources = sourceChapters(f, sourceCount);
  const existing = [f.targetFile];
  for (let i = 2; i <= editCount; i++) {
    const file = path.join(f.targetDir, `Existing ${i}.cbz`);
    writeCbz(file, "<ComicInfo><Series>Target</Series></ComicInfo>");
    existing.push(file);
  }
  f.kavita.files.set(f.targetId, existing);

  const counts = () => ({
    libraries: f.kavita.libraryCalls,
    series7: f.kavita.seriesCalls.filter((id) => id === 7).length,
    series8: f.kavita.seriesCalls.filter((id) => id === 8).length,
    chapters: f.kavita.chapterCalls.length,
  });
  const atPublish: ReturnType<typeof counts>[] = [];
  const markPublished = f.downloads.port.markOutputPublished;
  f.downloads.port.markOutputPublished = (oldPath, newPath) => {
    markPublished(oldPath, newPath);
    atPublish.push(counts());
    // A slow share can take longer than the ordinary review cache lifetime per move.
    f.advanceClock(6_000);
  };
  let atFirstScan: ReturnType<typeof counts> | undefined;
  const scan = f.kavita.onScanSeries!;
  f.kavita.onScanSeries = (libraryId, seriesId) => {
    atFirstScan ??= counts();
    return scan(libraryId, seriesId);
  };

  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: sources,
    existingChapters: Object.fromEntries(
      existing.slice(0, editCount).map((file, i) => [file, String(100 + i)])
    ),
  });
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.deepEqual(result, { processed: sourceCount, matched: 0, failed: 0 });
  for (const [i, file] of existing.slice(0, editCount).entries())
    assert.equal((await comicFields(file)).Number, String(100 + i));
  return { atPublish, atFirstScan: atFirstScan!, total: counts() };
}

test("a slow merge reuses Kavita libraries, series and chapters throughout publication", async () => {
  const single = await mergeLookupCounts("lookup-cache-single", 1, 1);
  const many = await mergeLookupCounts("lookup-cache-many", 4, 3);

  assert.equal(many.atPublish.length, 4);
  for (const seen of many.atPublish)
    assert.deepEqual(
      seen,
      many.atPublish[0],
      "moving another archive reads no library, series or chapter list"
    );
  assert.deepEqual(
    many.total,
    single.total,
    "lookups do not grow with moved or edited archives"
  );
});

test("a multi-chapter merge skips canonical lookups for unrelated series but discovers a linked source", async () => {
  const label = "merge-folder-lookups";
  const f = makeFixture(label, {
    mappings: [{ kavitaPath: "/books", localPath: path.join(dataDir, label) }],
  });
  const alias = path.join(f.root, "Alias");
  fs.symlinkSync(
    path.dirname(f.source),
    alias,
    process.platform === "win32" ? "junction" : "dir"
  );
  const owner = f.kavita.series.find((s) => s.id === f.sourceId)!;
  owner.folderPath = alias;
  owner.name = "Different name";
  // Keep the link valid after the last requested chapter moves.
  const remaining = path.join(path.dirname(f.source), "Remaining.cbz");
  writeCbz(remaining, "<ComicInfo><Series>Source</Series></ComicInfo>");
  await saveFieldPolicy(f.sourceId, ["summary"], 0);
  const sources = sourceChapters(f, 4);
  f.kavita.files.set(f.sourceId, [...sources, remaining]);
  for (let i = 0; i < 36; i++) {
    const name = `Unrelated ${i}`;
    const local = path.join(f.root, name);
    fs.mkdirSync(local);
    f.kavita.series.push(
      kavitaSeries({
        id: nextId++,
        libraryId: 7,
        name,
        folderPath: [local, name, `/books/${name}`][i % 3],
      })
    );
  }
  const id = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: sources,
    existingChapters: { [f.targetFile]: "10" },
  });
  const resolved: string[] = [];
  observeRealpath = (file) => resolved.push(file);
  try {
    await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  } finally {
    observeRealpath = undefined;
  }
  assert.ok(resolved.includes(f.targetDir));
  assert.equal(
    resolved.filter((file) => file.includes("Unrelated ")).length,
    0
  );
  assert.deepEqual(getFieldPolicy(f.targetId).lockedFields, ["summary"]);
});

test("publication reopens only archives whose stamps change between moves", async (t) => {
  const f = makeFixture("merge-archive-reads");
  const sources = sourceChapters(f, 4);
  const open = t.mock.method(fs.promises, "open");
  const reads = (file: string) =>
    open.mock.calls.filter((call) => call.arguments[0] === file).length;
  const observations: number[][] = [];
  const publish = f.downloads.port.markOutputPublished;
  f.downloads.port.markOutputPublished = (from, to) => {
    publish(from, to);
    // Neither the target nor the last source is being edited during these moves.
    if (from !== sources[3])
      observations.push([reads(f.targetFile), reads(sources[3])]);
    if (from === sources[1]) {
      const later = new Date(Date.now() + 10_000);
      fs.utimesSync(f.targetFile, later, later);
    }
  };
  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: sources,
  });
  await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  const [target, source] = observations[0];
  assert.ok(target > 0 && source > 0);
  assert.deepEqual(observations, [
    [target, source],
    [target, source],
    [target + 1, source],
  ]);
});

test("merge verification reads libraries and series lists fresh once the recheck loop ends", async () => {
  const run = await mergeLookupCounts("lookup-cache-cleared", 2, 2);
  const lastPublish = run.atPublish[run.atPublish.length - 1];

  assert.ok(
    run.atFirstScan.libraries > lastPublish.libraries &&
      run.atFirstScan.series7 > lastPublish.series7 &&
      run.atFirstScan.series8 > lastPublish.series8 &&
      run.atFirstScan.chapters > lastPublish.chapters,
    "the recheck after the loop reads every list again"
  );
  assert.ok(
    run.total.libraries > run.atFirstScan.libraries &&
      run.total.series7 > run.atFirstScan.series7 &&
      run.total.series8 > run.atFirstScan.series8 &&
      run.total.chapters > run.atFirstScan.chapters,
    "the recheck after verification reads every list again"
  );
});

test("rename updates every archive and Kavita title; failed Kavita rename retries cleanly without double moving", async () => {
  const f = makeFixture("rename-retry");
  let failRename = true;
  f.kavita.onUpdateTitle = () => {
    if (failRename) throw new Error("Kavita 503");
  };

  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
    seriesName: "  Collected & Renamed  ",
  });
  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(id)!, () => {}),
    /503/
  );
  assert.equal((await comicFields(f.targetFile)).Series, "Collected & Renamed");
  assert.equal(f.kavita.seriesScans.length, 0);

  getDb()
    .update(schema.jobs)
    .set({ status: "failed" })
    .where(eq(schema.jobs.id, id))
    .run();
  const retryId = jobQueue.retryJob(id)!;
  failRename = false;
  const result = await f.merge.executeMergeJob(
    jobQueue.get(retryId)!,
    () => {}
  );
  assert.deepEqual(result, { processed: 1, matched: 0, failed: 0 });
  assert.equal(f.kavita.titleUpdates.at(-1)!.name, "Collected & Renamed");
  assert.equal(fs.readdirSync(f.targetDir).length, 2);
});

test("vacant source cleanup rechecks an ID regrouped into target while chapter lookup is in flight", async () => {
  const f = makeFixture("cleanup-regroup");
  let regrouped = false;
  f.kavita.onGetChapters = (sid) => {
    if (sid === f.sourceId && !fs.existsSync(f.source) && !regrouped) {
      regrouped = true;
      const moved = path.join(f.targetDir, path.basename(f.source));
      f.kavita.series = [
        kavitaSeries({
          id: f.sourceId,
          libraryId: 7,
          name: "Target",
          folderPath: f.targetDir,
        }),
      ];
      f.kavita.files = new Map([[f.sourceId, [f.targetFile, moved]]]);
    }
  };
  await saveFieldPolicy(f.sourceId, ["summary"], 0);
  await saveFieldPolicy(f.targetId, ["cover"], 0);

  const id = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: [f.source],
  });
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.equal(result.processed, 1);
  assert.equal(
    f.kavita.deletedSeries.includes(f.sourceId),
    false,
    "regrouped source ID is never deleted"
  );
  assert.deepEqual(getFieldPolicy(f.sourceId).lockedFields, [
    "summary",
    "cover",
  ]);
});

test("per-archive publication guard observes a mid-step Field Policy lock while reusing chapter cache", async () => {
  const f = makeFixture("mid-step-lock");
  const source2 = path.join(f.root, "Source", "Chapter 2.cbz");
  writeCbz(source2, "<ComicInfo><Series>Target</Series></ComicInfo>");
  writeCbz(f.source, "<ComicInfo><Series>Target</Series></ComicInfo>");
  f.kavita.series = [
    kavitaSeries({
      id: f.sourceId,
      libraryId: 7,
      name: "Target",
      folderPath: path.dirname(f.source),
    }),
    kavitaSeries({
      id: f.targetId,
      libraryId: 7,
      name: "Target",
      folderPath: f.targetDir,
    }),
  ];
  f.kavita.files.set(f.sourceId, [f.source, source2]);

  // After the first file moves, lock title and mutate chapter 2's XML to conflict.
  const origMark = f.downloads.port.markOutputPublished;
  f.downloads.port.markOutputPublished = (oldPath, newPath) => {
    origMark(oldPath, newPath);
    if (oldPath === f.source) {
      getDb()
        .insert(schema.seriesFieldPolicies)
        .values({
          connectionKey: f.kavita.connectionKey,
          seriesId: f.sourceId,
          lockedFieldsJson: JSON.stringify(["title"]),
          revision: 1,
          updatedAt: new Date().toISOString(),
        })
        .run();
      writeCbz(
        source2,
        "<ComicInfo><Series>Changed Mid-Merge</Series></ComicInfo>"
      );
    }
  };

  const id = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: [f.source, source2],
  });
  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(id)!, () => {}),
    /partially committed|protected/
  );
  assert.equal(
    fs.existsSync(source2),
    true,
    "locked second archive was not moved"
  );
});

test("cross-volume EXDEV copy interruption keeps original and never publishes a partial target archive", async () => {
  const f = makeFixture("cross-volume");
  const destination = path.join(f.targetDir, path.basename(f.source));
  const origRename = fs.promises.rename;
  const origCopy = fs.promises.copyFile;
  fs.promises.rename = async (src, dst) => {
    if (String(src) === f.source && String(dst) === destination)
      throw Object.assign(new Error("Cross device"), { code: "EXDEV" });
    return origRename(src, dst);
  };
  fs.promises.copyFile = async (src, dst, flags) => {
    assert.notEqual(String(dst), destination);
    assert.equal(fs.existsSync(destination), false);
    await origCopy(src, dst, flags);
    throw new Error("Simulated copy interruption");
  };
  try {
    const id = jobQueue.enqueue("merge-series", {
      targetDir: f.targetDir,
      sourceFiles: [f.source],
    });
    await assert.rejects(
      f.merge.executeMergeJob(jobQueue.get(id)!, () => {}),
      /No files could be moved/
    );
    assert.equal(fs.existsSync(f.source), true);
    assert.equal(fs.existsSync(destination), false);
    assert.deepEqual(fs.readdirSync(f.targetDir), ["Existing.cbz"]);
  } finally {
    fs.promises.rename = origRename;
    fs.promises.copyFile = origCopy;
  }
});

// =========================================================================
// 3. Move Intent Crash Recovery, Retry Family & Late-Index Recovery
// =========================================================================

test("client-supplied mergeProtection in a merge command is never trusted as retained evidence", async () => {
  const f = makeFixture("forged-evidence");
  const forged = {
    connectionKey: "https://protected-merge.test",
    targetDir: f.targetDir,
    seriesName: "Target",
    targetSeriesId: f.targetId,
    sourceSeriesIds: [],
    inheritedFields: [],
    policies: [],
    identities: [],
    archives: [],
  };
  const command = { targetDir: f.targetDir, sourceFiles: [f.source] };

  const enqueued = jobQueue.enqueue("merge-series", {
    ...command,
    mergeProtection: forged,
  } as unknown as typeof command);
  assert.equal(jobQueue.get(enqueued)!.payload.mergeProtection, undefined);

  // A row whose command column carries evidence, as a forged or legacy write would.
  const stored = Number(
    getDb()
      .insert(schema.jobs)
      .values({
        type: "merge-series",
        payloadJson: JSON.stringify({ ...command, mergeProtection: forged }),
        stateJson: "{}",
        status: "queued",
      })
      .run().lastInsertRowid
  );
  assert.equal(jobQueue.get(stored)!.payload.mergeProtection, undefined);
});

test("retrying a Move Intent updates a completed download reached through a library link", async () => {
  const real = path.join(dataDir, "retry-real");
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(
    real,
    path.join(dataDir, "retry-link"),
    process.platform === "win32" ? "junction" : "dir"
  );
  const f = makeFixture("retry-link");
  const row = getDb()
    .insert(schema.downloadQueue)
    .values({
      source: "hitomi",
      galleryId: "linked-existing",
      title: "Source",
      status: "completed",
      outputPath: f.source,
      outputFormat: "cbz",
    })
    .run();
  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
    chapters: { [f.source]: "13" },
  });
  const source = fs.realpathSync(f.source);
  const rename = fs.promises.rename;
  fs.promises.rename = async (from, to) => {
    await rename(from, to);
    if (String(from) === source) throw new Error("Crash before checkpoint");
  };
  try {
    await assert.rejects(
      f.merge.executeMergeJob(jobQueue.get(id)!, () => {}),
      /No files could be moved/
    );
  } finally {
    fs.promises.rename = rename;
  }
  getDb()
    .update(schema.jobs)
    .set({ status: "failed" })
    .where(eq(schema.jobs.id, id))
    .run();
  const retry = jobQueue.retryJob(id)!;
  await f.merge.executeMergeJob(jobQueue.get(retry)!, () => {});
  const output = downloadQueue.get(Number(row.lastInsertRowid))!.outputPath!;
  assert.equal(
    archiveResource(output),
    archiveResource(path.join(f.targetDir, "Chapter.cbz"))
  );
  assert.equal((await comicFields(output)).Number, "13");
});

test("Move Intent crash recovery preserves evidence, blocks clearFailed, and completes Retry Family on late recovery", async () => {
  const f = makeFixture("move-intent-recovery");
  await saveFieldPolicy(f.sourceId, ["summary", "cover"], 0);
  await saveFieldPolicy(f.targetId, ["tags"], 0);

  // Trigger a crash right after Move Intent is written (by intercepting fs.promises.rename to rename then throw).
  const destination = path.join(f.targetDir, path.basename(f.source));
  const origRename = fs.promises.rename;
  let crashOnce = true;
  fs.promises.rename = async (src, dst) => {
    await origRename(src, dst);
    if (crashOnce && String(src) === f.source && String(dst) === destination) {
      crashOnce = false;
      throw new Error(
        "Simulated crash after rename before post-move checkpoint"
      );
    }
  };
  const id = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: [f.source],
  });
  try {
    await assert.rejects(
      f.merge.executeMergeJob(jobQueue.get(id)!, () => {}),
      /No files could be moved/
    );
  } finally {
    fs.promises.rename = origRename;
  }

  // Mark job failed like JobQueue does on handler rejection.
  getDb()
    .update(schema.jobs)
    .set({ status: "failed" })
    .where(eq(schema.jobs.id, id))
    .run();
  assert.equal(fs.existsSync(destination), true);
  assert.equal(
    jobQueue.get(id)!.payload.mergeProtection!.moves![0].status,
    "pending"
  );
  assert.equal(
    await jobQueue.clearFailed(id),
    0,
    "uncheckpointed Move Intent blocks clearing failed merge evidence"
  );

  for (const route of [`/jobs/${id}`, "/jobs/failed"]) {
    const response = await rootApi.request(route, { method: "DELETE" });
    assert.equal(response.status, route === "/jobs/failed" ? 200 : 409);
    assert.ok(jobQueue.get(id), "published evidence survives both routes");
  }

  // Lock source title and regroup target under a new Kavita series ID.
  await saveFieldPolicy(
    f.sourceId,
    ["title", "summary", "cover"],
    getFieldPolicy(f.sourceId).revision
  );
  const newTargetId = nextId++;
  f.kavita.series = [
    kavitaSeries({
      id: newTargetId,
      libraryId: 7,
      name: "Target",
      folderPath: f.targetDir,
    }),
  ];
  f.kavita.files = new Map([[newTargetId, [f.targetFile, destination]]]);

  // Retry repairs the pending Move Intent, then stops before XML restamping due to the title lock.
  const retryId = jobQueue.retryJob(id)!;
  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(retryId)!, () => {}),
    /protected/
  );
  assert.deepEqual(jobQueue.get(retryId)!.payload.sourceFiles, [destination]);
  assert.equal(
    jobQueue.get(retryId)!.payload.mergeProtection!.moves![0].status,
    "published"
  );
  assert.match((await readComicInfo(destination))!, /<Series>Source<\/Series>/);

  // Late-index recovery inherits union of locks onto newTargetId and updates the entire Retry Family atomically.
  await libraryMutations.run([`series:${newTargetId}`], () =>
    f.merge.recoverSeriesWithinLock(newTargetId)
  );
  assert.deepEqual(getFieldPolicy(newTargetId).lockedFields, [
    "title",
    "summary",
    "tags",
    "cover",
  ]);
  assert.deepEqual(jobQueue.get(id)!.payload.sourceFiles, [destination]);
  assert.equal(
    jobQueue.get(id)!.payload.mergeProtection!.completedTargetSeriesId,
    newTargetId
  );
  assert.equal(
    await jobQueue.clearFailed(id),
    1,
    "completed Retry Family releases failed row for cleanup"
  );

  // Later explicit unlock stays unlocked on subsequent recovery calls.
  await saveFieldPolicy(newTargetId, [], getFieldPolicy(newTargetId).revision);
  await f.merge.recoverSeries(newTargetId);
  assert.deepEqual(getFieldPolicy(newTargetId).lockedFields, []);
});

test("failed Task cleanup preserves published, corrupt and concurrently updated merge evidence", async (t) => {
  const f = makeFixture("failed-cleanup");
  const retained = (file: string) =>
    JSON.stringify({
      mergeProtection: {
        connectionKey: f.kavita.connectionKey,
        sourceSeriesIds: [f.sourceId],
        policies: [],
        inheritedFields: [],
        seriesName: "Target",
        targetDir: f.targetDir,
        archives: [{ path: file }],
        identities: [],
      },
    });
  const failed = (stateJson: string) => {
    const id = jobQueue.enqueue("merge-series", {
      targetDir: f.targetDir,
      sourceFiles: [f.source],
    });
    getDb()
      .update(schema.jobs)
      .set({ status: "failed", stateJson })
      .where(eq(schema.jobs.id, id))
      .run();
    return id;
  };
  const published = retained(f.targetFile);
  const missing = retained(path.join(f.targetDir, "missing.cbz"));
  const active = failed(missing);
  const clearing = jobQueue.clearFailed(active);
  getDb()
    .update(schema.jobs)
    .set({ status: "running" })
    .where(eq(schema.jobs.id, active))
    .run();
  assert.equal(await clearing, 0);
  assert.equal(jobQueue.get(active)?.status, "running");
  const changed = failed(missing);
  const cleanup = jobQueue.clearFailed(changed);
  getDb()
    .update(schema.jobs)
    .set({ stateJson: published })
    .where(eq(schema.jobs.id, changed))
    .run();
  assert.equal(await cleanup, 0);

  const protectedIds = [changed, failed('{"mergeProtection":{}}'), failed("{")];
  const disposable = failed(missing);
  for (const id of protectedIds) {
    const response = await rootApi.request(`/jobs/${id}`, { method: "DELETE" });
    assert.equal(response.status, 409);
  }
  const bulk = await rootApi.request("/jobs/failed", { method: "DELETE" });
  assert.equal(bulk.status, 200);
  assert.equal(jobQueue.get(disposable), null);
  for (const id of protectedIds) assert.ok(jobQueue.get(id));

  t.mock.method(fs.promises, "access", async () => {
    throw Object.assign(new Error("storage offline"), { code: "EIO" });
  });
  assert.equal(await jobQueue.clearFailed(changed), 0);
});

test("late-index recovery skips Kavita when no pending merge exists and runs safely inside held archive locks", async () => {
  const f = makeFixture("late-recovery-probe");
  getDb().delete(schema.jobs).where(eq(schema.jobs.type, "merge-series")).run();
  const unrelatedId = nextId++;
  f.kavita.chapterCalls.length = 0;

  // Hold libraryMutations exclusively: unlocked recoverSeries must fast-path without waiting on lock or Kavita.
  const gate = Promise.withResolvers<void>();
  const holder = libraryMutations.run(["*"], () => gate.promise);
  try {
    await f.merge.recoverSeries(unrelatedId);
    assert.deepEqual(f.kavita.chapterCalls, []);
  } finally {
    gate.resolve();
    await holder;
  }

  // Now create a pending Move Intent whose file moved to targetDir and verify recoverSeriesWithinLock never deadlocks under archiveMutations.
  await saveFieldPolicy(f.sourceId, ["summary"], 0);
  const destination = path.join(f.targetDir, path.basename(f.source));
  const sha256 = await hashArchiveFile(f.source);
  const link = path.join(dataDir, "late-download-link");
  fs.symlinkSync(
    path.dirname(f.source),
    link,
    process.platform === "win32" ? "junction" : "dir"
  );
  const originalOutput = path.join(link, path.basename(f.source));
  const download = getDb()
    .insert(schema.downloadQueue)
    .values({
      source: "hitomi",
      galleryId: "late-linked",
      title: "Source",
      status: "completed",
      outputPath: originalOutput,
      outputFormat: "cbz",
    })
    .run();
  const jobId = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: [f.source],
  });
  const state = {
    connectionKey: f.kavita.connectionKey,
    sourceSeriesIds: [f.sourceId],
    targetSeriesId: f.targetId,
    policies: [
      { seriesId: f.sourceId, revision: 1, lockedFields: ["summary"] },
    ],
    inheritedFields: ["summary"],
    seriesName: "Target",
    targetDir: f.targetDir,
    libraryId: 7,
    archives: [{ path: f.source, seriesId: f.sourceId }],
    identities: [
      {
        seriesId: f.sourceId,
        libraryId: 7,
        folderPath: path.dirname(f.source),
      },
    ],
    rootJobId: jobId,
    sourceAliases: { [f.source]: [originalOutput] },
    moves: [{ source: f.source, destination, sha256, status: "pending" }],
  };
  getDb()
    .update(schema.jobs)
    .set({
      status: "failed",
      stateJson: JSON.stringify({
        mergeProtection: state,
        sourceFiles: [f.source],
      }),
    })
    .where(eq(schema.jobs.id, jobId))
    .run();
  fs.renameSync(f.source, destination);
  const newTarget = nextId++;
  f.kavita.series = [
    kavitaSeries({
      id: newTarget,
      libraryId: 7,
      name: "Target",
      folderPath: f.targetDir,
    }),
  ];
  f.kavita.files = new Map([[newTarget, [f.targetFile, destination]]]);

  // Another app's page can read the Field Policy, but not finish the merge.
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/Library/libraries"))
      return Response.json(
        f.kavita.libraries.map((l) => ({ ...l, folders: l.paths }))
      );
    if (url.includes("/api/Series/all-v2"))
      return Response.json(f.kavita.series);
    if (url.endsWith(`/api/Series/${newTarget}`))
      return Response.json(f.kavita.series[0]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json(
        [f.targetFile, destination].map((filePath) => ({
          files: [{ filePath }],
        }))
      );
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const read = await rootApi.request(`/series/${newTarget}/field-locks`);
  assert.deepEqual(await read.json(), { lockedFields: [], revision: 0 });
  const webRead = await rootApi.request(`/series/${newTarget}/field-locks`, {
    headers: webAppHeaders,
  });
  assert.deepEqual(await webRead.json(), { lockedFields: [], revision: 0 });

  await libraryMutations.run([`series:${newTarget}`], () =>
    archiveMutations.run([archiveResource(destination)], () =>
      f.merge.recoverSeriesWithinLock(newTarget)
    )
  );
  assert.deepEqual(getFieldPolicy(newTarget).lockedFields, ["summary"]);
  assert.equal(
    downloadQueue.get(Number(download.lastInsertRowid))!.outputPath,
    destination
  );
  assert.equal(
    jobQueue.get(jobId)!.payload.mergeProtection!.moves![0].status,
    "published"
  );
});

test("connection switch or archive ownership drift invalidates retained Protected Merge evidence", async () => {
  const f = makeFixture("drift");
  // Trigger a failure after phase 1 persists mergeProtection (by making download staging fail).
  f.downloads.onEnqueue = (dlId) => f.downloads.failTask(dlId, "boom");
  const idWithDl = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: [f.source],
    downloads: [
      { source: "hitomi", galleryId: "drift-dl", title: "Drift", chapter: "2" },
    ],
  });
  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(idWithDl)!, () => {}),
    /boom/
  );
  getDb()
    .update(schema.jobs)
    .set({ status: "failed" })
    .where(eq(schema.jobs.id, idWithDl))
    .run();

  // Switch connection key: retrying must reject.
  const retry1 = jobQueue.retryJob(idWithDl)!;
  f.kavita.connectionKey = "https://other-kavita.test";
  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(retry1)!, () => {}),
    /connection changed/
  );

  // Restore connection key, reassign source archive to another series: must reject.
  f.kavita.connectionKey = "https://protected-merge.test";
  const otherId = nextId++;
  f.kavita.series = [
    kavitaSeries({
      id: otherId,
      libraryId: 7,
      name: "Other",
      folderPath: path.dirname(f.source),
    }),
    kavitaSeries({
      id: f.targetId,
      libraryId: 7,
      name: "Target",
      folderPath: f.targetDir,
    }),
  ];
  f.kavita.files = new Map([
    [otherId, [f.source]],
    [f.targetId, [f.targetFile]],
  ]);
  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(retry1)!, () => {}),
    /ownership changed/
  );
});

// =========================================================================
// 4. Download Staging, Registration & Publication Guard
// =========================================================================

test("executeMergeJob stages downloads as CBZ, handles name collisions, retries cleanly, and queues discovery", async () => {
  const f = makeFixture("download-staging");
  const collision = path.join(f.targetDir, "fresh-a.cbz");
  writeCbz(
    collision,
    "<ComicInfo><Series>Target</Series><Number>20</Number></ComicInfo>"
  );
  f.kavita.files.set(f.targetId, [f.targetFile, collision]);

  let failSecond = true;
  f.downloads.onEnqueue = (dlId, plan) => {
    if (plan.galleryId === "fresh-b" && failSecond) {
      f.downloads.failTask(dlId, "transient 404");
      return;
    }
    const out = path.join(f.root, "staged", `${plan.galleryId}.cbz`);
    f.downloads.completeTask(
      dlId,
      out,
      `<ComicInfo><Series>${plan.title}</Series><AgeRating>Adults Only 18+</AgeRating></ComicInfo>`
    );
  };

  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    existingChapters: { [f.targetFile]: "9" },
    downloads: [
      {
        source: "hitomi",
        galleryId: "fresh-a",
        title: "Fresh A",
        chapter: "14.5",
      },
      {
        source: "hitomi",
        galleryId: "fresh-b",
        title: "Fresh B",
        chapter: "15",
      },
    ],
  });

  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(id)!, () => {}),
    /Download failed.*Fresh B/
  );
  assert.equal(
    (await comicFields(f.targetFile)).Number,
    "12",
    "existing chapters untouched when download fails"
  );
  assert.equal(f.kavita.seriesScans.length, 0);

  // Retry reuses completed fresh-a and retries failed fresh-b under the same task IDs.
  getDb()
    .update(schema.jobs)
    .set({ status: "failed" })
    .where(eq(schema.jobs.id, id))
    .run();
  const checkpoints = jobQueue.get(id)!.payload.mergeDownloadIds!;
  const retryId = jobQueue.retryJob(id)!;
  failSecond = false;
  const result = await f.merge.executeMergeJob(
    jobQueue.get(retryId)!,
    () => {}
  );
  assert.deepEqual(result, { processed: 2, matched: 0, failed: 0 });
  assert.deepEqual(
    jobQueue.get(retryId)!.payload.mergeDownloadIds,
    checkpoints
  );
  assert.equal((await comicFields(f.targetFile)).Number, "9");
  const taskA = downloadQueue.findCompleted("hitomi", "fresh-a")!;
  assert.ok(
    taskA.outputPath!.endsWith(" (2).cbz"),
    "collision-renamed destination updates download history"
  );
  const merged = await comicFields(taskA.outputPath!);
  assert.equal(merged.Number, "14.5");
  assert.equal(merged.AgeRating, "Adults Only 18+");
  assert.equal((await comicFields(f.targetFile)).AgeRating, undefined);
  assert.equal(f.discoveryQueued.length, 1);
});

test("a merge retry replaces a failed independent download without changing its original task", async () => {
  const f = makeFixture("independent-retry");
  const independentId = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "failed-independent",
        status: "failed",
        outputFormat: "cbz",
        errorMessage: "Cancelled by user",
      })
      .run().lastInsertRowid
  );
  // A retried merge carries the checkpoint from its failed attempt.
  const id = jobQueue.enqueue(
    "merge-series",
    {
      seriesId: f.targetId,
      downloads: [
        {
          source: "hitomi",
          galleryId: "failed-independent",
          title: "Independent",
          chapter: "21",
        },
      ],
    },
    { mergeDownloadIds: { "hitomi:failed-independent": independentId } }
  );

  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});
  assert.equal(result.processed, 1);
  const original = downloadQueue.get(independentId)!;
  assert.equal(original.status, "failed");
  assert.equal(original.errorMessage, "Cancelled by user");
  assert.equal(original.mergeJobId, null);
  assert.equal(f.downloads.cancelledIds.includes(independentId), false);
  const replacement = downloadQueue.findCompleted(
    "hitomi",
    "failed-independent"
  )!;
  assert.notEqual(replacement.id, independentId);
  assert.equal(path.dirname(replacement.outputPath!), f.targetDir);
});

test("cancelling a merge stops only owned downloads and waiting on an independent download never holds libraryMutations", async () => {
  const f = makeFixture("cancel-and-lock-order");
  const jobId = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    downloads: [
      {
        source: "hitomi",
        galleryId: "owned-wait",
        title: "Owned",
        chapter: "1",
      },
      {
        source: "hitomi",
        galleryId: "indep-wait",
        title: "Independent",
        chapter: "2",
      },
    ],
  });
  const ownedDl = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "owned-wait",
        status: "paused",
        outputFormat: "cbz",
        mergeJobId: jobId,
      })
      .run().lastInsertRowid
  );
  const indepDl = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "indep-wait",
        status: "paused",
        outputFormat: "cbz",
      })
      .run().lastInsertRowid
  );
  getDb()
    .update(schema.jobs)
    .set({
      status: "running",
      stateJson: JSON.stringify({
        mergeDownloadIds: { "hitomi:owned-wait": ownedDl },
      }),
    })
    .where(eq(schema.jobs.id, jobId))
    .run();

  const running = f.merge.executeMergeJob(jobQueue.get(jobId)!, () => {});
  const rejected = assert.rejects(running, JobCancelled);

  // While staging waits, libraryMutations must NOT be held!
  await libraryMutations.run(["*"], async () => {});
  assert.equal(jobQueue.cancel(jobId), true);
  await rejected;
  assert.equal(downloadQueue.get(ownedDl)!.errorMessage, "Cancelled by user");
  assert.equal(
    downloadQueue.get(indepDl)!.status,
    "paused",
    "independent download stays untouched"
  );

  // Another active merge retains ownership of its queued gallery.
  const otherJobId = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    downloads: [
      {
        source: "hitomi",
        galleryId: "other-owned",
        title: "Other",
        chapter: "1",
      },
    ],
  });
  getDb()
    .update(schema.jobs)
    .set({ status: "running" })
    .where(eq(schema.jobs.id, otherJobId))
    .run();
  getDb()
    .insert(schema.downloadQueue)
    .values({
      source: "hitomi",
      galleryId: "other-owned",
      status: "paused",
      outputFormat: "cbz",
      mergeJobId: otherJobId,
    })
    .run();
  const conflictJobId = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    downloads: [
      {
        source: "hitomi",
        galleryId: "other-owned",
        title: "Other",
        chapter: "1",
      },
    ],
  });
  await assert.rejects(
    f.merge.executeMergeJob(jobQueue.get(conflictJobId)!, () => {}),
    /already assigned to merge job/
  );
});

test("registerMergedDownloads reviews, rechecks, rejects async enqueue, and links siblings synchronously", async () => {
  const f = makeFixture("register-merged");
  const dl1 = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "reg-1",
        status: "queued",
        outputFormat: "cbz",
      })
      .run().lastInsertRowid
  );
  const dl2 = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "reg-2",
        status: "queued",
        outputFormat: "cbz",
      })
      .run().lastInsertRowid
  );

  // Async enqueue callback is rejected at runtime (and type-level via SyncOnly).
  await assert.rejects(
    f.merge.registerMergedDownloads("Target", {
      prepare: async () => "ready",
      enqueue: (async () => "bad") as unknown as () => string,
    }),
    /synchronous/
  );

  const count = await f.merge.registerMergedDownloads("Target", {
    prepare: async () => [dl1, dl2],
    enqueue: (ids, attach) => {
      attach({
        downloadId: ids[0],
        source: "hitomi",
        galleryId: "reg-1",
        title: "One",
        chapter: "1",
        allowDuplicate: true,
      });
      attach({
        downloadId: ids[1],
        source: "hitomi",
        galleryId: "reg-2",
        title: "Two",
        chapter: "2",
        allowDuplicate: true,
      });
      return ids.length;
    },
  });
  assert.equal(count, 2);
  const t1 = downloadQueue.get(dl1)!;
  const t2 = downloadQueue.get(dl2)!;
  assert.ok(t1.mergeJobId != null && t1.mergeJobId === t2.mergeJobId);
  const job = jobQueue.get(t1.mergeJobId!)!;
  assert.equal(job.payload.mergeProtection!.targetSeriesId, f.targetId);
  assert.equal(
    job.payload.mergeProtection!.seriesIdCeiling,
    Math.max(...f.kavita.series.map(({ id }) => id)),
    "the merge records the highest series id Kavita had when it claimed protection"
  );
  assert.equal(Object.keys(job.payload.mergeDownloadIds!).length, 2);
});

test("registerMergedDownloads reuses chapter listings for its recheck only within the cache lifetime", async () => {
  const f = makeFixture("register-chapter-cache", { kavitaCacheTtlMs: 1_000 });
  const register = (prepare: () => Promise<number>) =>
    f.merge.registerMergedDownloads("Target", {
      prepare,
      enqueue: (value) => value,
    });

  f.kavita.chapterCalls.length = 0;
  await register(async () => 0);
  const reviewOnly = f.kavita.chapterCalls.length;
  assert.ok(reviewOnly > 0);

  f.kavita.chapterCalls.length = 0;
  await register(async () => {
    f.advanceClock(1_001);
    return 0;
  });
  assert.equal(
    f.kavita.chapterCalls.length,
    reviewOnly * 2,
    "a recheck after the cache lifetime reads chapter listings again"
  );
});

const queued = (galleryId: string) =>
  Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId,
        status: "queued",
        outputFormat: "cbz",
      })
      .run().lastInsertRowid
  );

const entry = (downloadId: number, galleryId: string) => ({
  downloadId,
  source: "hitomi" as const,
  galleryId,
  title: galleryId,
  chapter: "1",
  allowDuplicate: true,
});

test("registerMergedDownloads cancels downloads attached by a failed or async enqueue step instead of leaving them unlinked", async () => {
  const f = makeFixture("register-merged-failure");

  const thrownId = queued("fail-sync");
  await assert.rejects(
    f.merge.registerMergedDownloads("Target", {
      prepare: async () => thrownId,
      enqueue: (id, attach) => {
        attach(entry(id, "fail-sync"));
        throw new Error("second insert failed");
      },
    }),
    /second insert failed/
  );

  const beforeAwaitId = queued("fail-async-before");
  const afterAwaitId = queued("fail-async-after");
  let lateAttach: Promise<unknown> | undefined;
  await assert.rejects(
    f.merge.registerMergedDownloads("Target", {
      prepare: async () => null,
      enqueue: ((
        _prepared: null,
        attach: (e: ReturnType<typeof entry>) => void
      ) => {
        attach(entry(beforeAwaitId, "fail-async-before"));
        lateAttach = (async () => {
          await Promise.resolve();
          attach(entry(afterAwaitId, "fail-async-after"));
        })();
        return lateAttach;
      }) as unknown as () => string,
    }),
    /synchronous/
  );
  await assert.rejects(lateAttach!, /after merged registration/);

  for (const id of [thrownId, beforeAwaitId, afterAwaitId]) {
    assert.ok(
      f.downloads.cancelledIds.includes(id),
      `download #${id} must not download as an unprotected plain task`
    );
    assert.equal(downloadQueue.get(id)!.mergeJobId, null);
  }
});

test("registerMergedDownloads cancels every attached download and keeps the original error when one cancel fails", async () => {
  const f = makeFixture("register-merged-cancel-failure");
  const ids = ["cancel-a", "cancel-b"].map((galleryId) =>
    Number(
      getDb()
        .insert(schema.downloadQueue)
        .values({
          source: "hitomi",
          galleryId,
          status: "queued",
          outputFormat: "cbz",
        })
        .run().lastInsertRowid
    )
  );
  const cancel = f.downloads.port.cancel;
  f.downloads.port.cancel = (id) => {
    if (id === ids[0]) throw new Error("cancel failed");
    return cancel(id);
  };
  try {
    await assert.rejects(
      f.merge.registerMergedDownloads("Target", {
        prepare: async () => ids,
        enqueue: (prepared, attach) => {
          for (const [index, downloadId] of prepared.entries())
            attach({
              downloadId,
              source: "hitomi",
              galleryId: `cancel-${"ab"[index]}`,
              title: "Cancel",
              chapter: "1",
              allowDuplicate: true,
            });
          throw new Error("enqueue step failed");
        },
      }),
      /enqueue step failed/
    );
    assert.ok(f.downloads.cancelledIds.includes(ids[1]));
  } finally {
    f.downloads.port.cancel = cancel;
  }
});

test("guardDownloadPublication fast-paths normal downloads, blocks failed merges, and guards legacy mergeFolder rows", async () => {
  const f = makeFixture("publish-guard");
  const normalId = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "normal",
        status: "downloading",
        outputFormat: "cbz",
      })
      .run().lastInsertRowid
  );
  f.kavita.chapterCalls.length = 0;
  const out = await f.merge.guardDownloadPublication(
    { downloadId: normalId, targetDir: f.root },
    async () => "ok"
  );
  assert.equal(out, "ok");
  assert.equal(
    f.kavita.chapterCalls.length,
    0,
    "normal download skips Kavita completely"
  );

  // Cancelled merge job rejects publication.
  const cancelledJob = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: [f.source],
  });
  jobQueue.cancel(cancelledJob);
  const linkedId = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "linked",
        status: "downloading",
        outputFormat: "cbz",
        mergeJobId: cancelledJob,
      })
      .run().lastInsertRowid
  );
  await assert.rejects(
    f.merge.guardDownloadPublication(
      { downloadId: linkedId, targetDir: f.root },
      async () => "nope"
    ),
    /Cancelled by user/
  );

  // Legacy mergeFolder row allows unchanged protected target and blocks conflicting title lock.
  await saveFieldPolicy(f.targetId, ["title", "cover"], 0);
  const legacyId = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({
        source: "hitomi",
        galleryId: "legacy",
        status: "downloading",
        outputFormat: "cbz",
        mergeFolder: "Target",
      })
      .run().lastInsertRowid
  );
  assert.equal(
    await f.merge.guardDownloadPublication(
      {
        downloadId: legacyId,
        targetDir: f.targetDir,
        legacyMergeFolder: "Target",
      },
      async () => "published"
    ),
    "published"
  );
  writeCbz(
    f.targetFile,
    "<ComicInfo><Series>Different Protected</Series></ComicInfo>"
  );
  await assert.rejects(
    f.merge.guardDownloadPublication(
      {
        downloadId: legacyId,
        targetDir: f.targetDir,
        legacyMergeFolder: "Target",
      },
      async () => "nope"
    ),
    /protected/
  );
});

test("the download engine publishes a legacy merged download only through the installed guard", async () => {
  const f = makeFixture("engine-legacy-guard");
  // Only rows created here may be picked up by the shared engine.
  getDb().delete(schema.downloadQueue).run();
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: f.root,
    maxConcurrentDownloads: 1,
    maxImageConcurrency: 1,
    requestDelayMs: 0,
    autoSyncKavita: false,
  });
  registerDownloadPublicationGuard((target, commit, signal) =>
    f.merge.guardDownloadPublication(target, commit, signal)
  );
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  doujinProviders.hitomi = {
    ...originalProvider,
    getGallery: async (galleryId) => ({
      source: "hitomi",
      galleryId,
      title: "Incoming",
      artists: [],
      tags: [],
      pages: ["https://image.merge/page.jpg"],
    }),
  };
  globalThis.fetch = async (input) => {
    if (!String(input).startsWith("https://image.merge/"))
      throw new Error(`Unexpected fetch: ${String(input)}`);
    requested.resolve();
    await release.promise;
    return new Response("image");
  };

  const id = downloadQueue.enqueue(
    "hitomi",
    "engine-legacy",
    "Incoming",
    "cbz",
    "Target"
  );
  const settled = new Promise<void>((resolve) => {
    const done = () => {
      const task = downloadQueue.get(id);
      return (
        !!task &&
        (task.status === "completed" || task.status === "failed") &&
        !downloadQueue.isRunning(id)
      );
    };
    const unsubscribe = downloadQueue.subscribe(() => {
      if (done()) {
        unsubscribe();
        resolve();
      }
    });
    if (done()) {
      unsubscribe();
      resolve();
    }
  });
  try {
    await requested.promise;
    // Protection changes while the images are still transferring.
    await saveFieldPolicy(f.targetId, ["title"], 0);
    writeCbz(
      f.targetFile,
      "<ComicInfo><Series>Protected different XML</Series></ComicInfo>"
    );
    release.resolve();
    await settled;
    assert.equal(downloadQueue.get(id)!.status, "failed");
    assert.match(downloadQueue.get(id)!.errorMessage!, /protected/i);
    assert.deepEqual(fs.readdirSync(f.targetDir), ["Existing.cbz"]);
  } finally {
    release.resolve();
    await settled;
    registerDownloadPublicationGuard((target, commit, signal) =>
      protectedMerge.guardDownloadPublication(target, commit, signal)
    );
  }
});

const settled = (id: number) =>
  new Promise<void>((resolve) => {
    const done = () => {
      const task = downloadQueue.get(id);
      return (
        !!task &&
        (task.status === "completed" || task.status === "failed") &&
        !downloadQueue.isRunning(id)
      );
    };
    const unsubscribe = downloadQueue.subscribe(() => {
      if (done()) {
        unsubscribe();
        resolve();
      }
    });
    if (done()) {
      unsubscribe();
      resolve();
    }
  });

test("the download engine hands every publication, CBZ and folder, to the guard with its merge job", async () => {
  const f = makeFixture("engine-guard-targets");
  getDb().delete(schema.downloadQueue).run();
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: f.root,
    maxConcurrentDownloads: 1,
    maxImageConcurrency: 1,
    requestDelayMs: 0,
    autoSyncKavita: false,
  });
  const seen: { downloadId: number; mergeJobId?: number | null }[] = [];
  registerDownloadPublicationGuard((target, commit) => {
    seen.push({ downloadId: target.downloadId, mergeJobId: target.mergeJobId });
    return commit();
  });
  doujinProviders.hitomi = {
    ...originalProvider,
    getGallery: async (galleryId) => ({
      source: "hitomi",
      galleryId,
      title: galleryId,
      artists: [],
      tags: [],
      pages: ["https://image.guard/page.jpg"],
    }),
  };
  globalThis.fetch = async (input) => {
    if (!String(input).startsWith("https://image.guard/"))
      throw new Error(`Unexpected fetch: ${String(input)}`);
    return new Response("image");
  };
  try {
    const mergeJobId = jobQueue.enqueue("merge-series", {
      targetDir: f.targetDir,
      sourceFiles: [f.source],
    });
    const staged = downloadQueue.enqueue(
      "hitomi",
      "guard-staged",
      "Staged",
      "cbz",
      undefined,
      1,
      0,
      mergeJobId
    );
    await settled(staged);
    const folder = downloadQueue.enqueue(
      "hitomi",
      "guard-folder",
      "Folder",
      "folder"
    );
    await settled(folder);
    assert.equal(downloadQueue.get(staged)!.status, "completed");
    assert.equal(downloadQueue.get(folder)!.status, "completed");
    assert.deepEqual(seen, [
      { downloadId: staged, mergeJobId },
      { downloadId: folder, mergeJobId: null },
    ]);
  } finally {
    registerDownloadPublicationGuard((target, commit, signal) =>
      protectedMerge.guardDownloadPublication(target, commit, signal)
    );
  }
});

test("deliberate ComicInfo authoring retains series Field Policy", async () => {
  const f = makeFixture("manual-authoring");
  await saveFieldPolicy(f.sourceId, ["title", "summary"], 0);
  await editComicInfo(f.source, {
    fields: { Series: "Deliberate manual title" },
  });
  assert.match((await readComicInfo(f.source))!, /Deliberate manual title/);
  assert.deepEqual(getFieldPolicy(f.sourceId).lockedFields, [
    "title",
    "summary",
  ]);
});

// =========================================================================
// 5. Thin HTTP Route Smoke Checks
// =========================================================================

test("HTTP routes: /merge-protection/preview, /jobs validation, /series/:id/field-locks fast-path, and /downloads/merged", async () => {
  const f = makeFixture("http-smoke");
  // Clear scripted-test rows so downloadQueue.pump() only processes tasks created by this smoke test.
  getDb().delete(schema.downloadQueue).run();
  registerJobLifecycleHook("merge-series", protectedMerge.jobLifecycleHook);
  await saveFieldPolicy(f.sourceId, ["title"], 0);
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/Library/libraries"))
      return Response.json(
        f.kavita.libraries.map((l) => ({ ...l, folders: l.paths }))
      );
    if (url.includes("/api/Series/all-v2"))
      return Response.json(f.kavita.series);
    if (url.includes("/api/Search/chapters-by-series")) {
      const sid = Number(new URL(url).searchParams.get("seriesId"));
      return Response.json(
        (f.kavita.files.get(sid) ?? []).map((filePath) => ({
          files: [{ filePath }],
        }))
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Preview route is read-only and rejects forged state.
  const previewRes = await previewApi.request("/merge-protection/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      targetDir: f.targetDir,
      sourceFiles: [f.source],
      sourceSeriesIds: [f.sourceId],
    }),
  });
  assert.equal(previewRes.status, 200);
  assert.equal(
    ((await previewRes.json()) as { canQueue: boolean }).canQueue,
    false
  );

  const forgedRes = await previewApi.request("/merge-protection/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetDir: f.targetDir, mergeProtection: {} }),
  });
  assert.equal(forgedRes.status, 400);

  // /jobs rejects malformed seriesName and downloads.
  const badNameRes = await rootApi.request("/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "merge-series",
      seriesId: f.targetId,
      seriesName: "   ",
      downloads: [
        { source: "hitomi", galleryId: "x", title: "X", chapter: "1" },
      ],
    }),
  });
  assert.equal(badNameRes.status, 400);

  // Neither reading nor refreshing the policy waits when no incomplete merge exists.
  getDb().delete(schema.jobs).where(eq(schema.jobs.type, "merge-series")).run();
  const gate = Promise.withResolvers<void>();
  const holder = libraryMutations.run(["*"], () => gate.promise);
  try {
    for (const method of ["GET", "POST"]) {
      const locksRes = await rootApi.request(
        `/series/${f.sourceId}/field-locks`,
        {
          method,
          headers: webAppHeaders,
        }
      );
      assert.equal(locksRes.status, 200);
      assert.deepEqual(await locksRes.json(), {
        lockedFields: ["title"],
        revision: 1,
      });
    }
  } finally {
    gate.resolve();
    await holder;
  }

  // POST /downloads/merged creates sibling tasks linked to one merge-series job; cancelling cancels owned tasks.
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: f.root,
    maxConcurrentDownloads: 2,
    maxImageConcurrency: 1,
    requestDelayMs: 0,
    autoSyncKavita: false,
  });
  const release = Promise.withResolvers<void>();
  doujinProviders.hitomi = {
    ...originalProvider,
    getGallery: async (galleryId) => ({
      source: "hitomi",
      galleryId,
      title: galleryId,
      artists: [],
      tags: [],
      pages: ["https://img.smoke/p.jpg"],
    }),
  };
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).startsWith("https://img.smoke/")) {
      await release.promise;
      return new Response("image");
    }
    return baseFetch(input);
  };
  const mergedRes = await downloadsApi.request("/downloads/merged", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mergeFolder: "Target",
      items: [
        {
          source: "hitomi",
          galleryId: "smoke-a",
          chapter: 1,
          allowDuplicate: true,
        },
        {
          source: "hitomi",
          galleryId: "smoke-b",
          chapter: 2,
          allowDuplicate: true,
        },
      ],
    }),
  });
  assert.equal(mergedRes.status, 202);
  const { items } = (await mergedRes.json()) as { items: { id: number }[] };
  assert.equal(items.length, 2);
  const mergeJobId = downloadQueue.get(items[0].id)!.mergeJobId!;
  assert.equal(downloadQueue.get(items[1].id)!.mergeJobId, mergeJobId);
  // Job-backed downloads only stage: the merge job, not the engine, publishes into the series folder.
  assert.ok(
    items.every((item) => downloadQueue.get(item.id)!.mergeFolder === null)
  );
  const waitDone = items.map(
    (item) =>
      new Promise<void>((resolve) => {
        const unsub = downloadQueue.subscribe((task) => {
          if (
            task.id === item.id &&
            (task.status === "completed" || task.status === "failed") &&
            !downloadQueue.isRunning(item.id)
          ) {
            unsub();
            resolve();
          }
        });
        const cur = downloadQueue.get(item.id);
        if (
          cur &&
          (cur.status === "completed" || cur.status === "failed") &&
          !downloadQueue.isRunning(item.id)
        ) {
          unsub();
          resolve();
        }
      })
  );
  try {
    assert.equal(jobQueue.cancel(mergeJobId), true);
    release.resolve();
    await Promise.all(waitDone);
    assert.ok(
      items.every(
        (item) => downloadQueue.get(item.id)!.state.type === "cancelled"
      )
    );
  } finally {
    release.resolve();
    await Promise.all(waitDone);
  }
});

// =========================================================================
// Automatic cover repair after a completed merge
// =========================================================================

const mergedFirstPage = coverImage(200, 30, 30, 4, 6);
const existingPage = coverImage(30, 30, 200);

const removeCover = (f: { targetId: number; kavita: FakeKavitaState }) =>
  f.kavita.covers.set(f.targetId, { token: null, image: null, locked: false });

/** A fixture whose target series has no cover in Kavita and real pages on disk. */
function coverlessMerge(label: string) {
  const f = makeFixture(label);
  // "Chapter.cbz" sorts before "Existing.cbz", so its page is the first page.
  writeCbz(f.source, "<ComicInfo><Series>Source</Series></ComicInfo>", [
    { name: "001.png", data: mergedFirstPage },
  ]);
  writeCbz(
    f.targetFile,
    "<ComicInfo><Series>Target</Series><Number>12</Number></ComicInfo>",
    [{ name: "001.png", data: existingPage }]
  );
  removeCover(f);
  return f;
}

/** Record a job as failed, as JobQueue does when its handler rejects or is interrupted. */
const markFailed = (jobId: number) =>
  getDb()
    .update(schema.jobs)
    .set({ status: "failed" })
    .where(eq(schema.jobs.id, jobId))
    .run();

const historyOrigins = (seriesId: number) =>
  listMetadataHistory(seriesId).items.map((item) => item.origin);

test("a merged series left without a cover is repaired from its first page, with its own history entry", async () => {
  const f = coverlessMerge("cover-repair-first-page");

  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
  });
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});

  assert.deepEqual(result, { processed: 1, matched: 0, failed: 0 });
  assert.deepEqual(f.kavita.coverRefreshes, [f.targetId]);
  assert.deepEqual(f.kavita.coverUploads, [
    { seriesId: f.targetId, image: mergedFirstPage, locked: false },
  ]);
  assert.deepEqual(historyOrigins(f.targetId), [
    "cover-first-page",
    "merge-metadata",
  ]);
  const [repair] = listMetadataHistory(f.targetId).items;
  const covers = metadataHistoryDetail(f.targetId, repair!.id)?.covers?.series;
  assert.equal(covers?.before.state, "absent");
  assert.equal(covers?.after.state, "captured");
});

test("a merged series that still has its cover is not touched", async () => {
  const f = makeFixture("cover-repair-present");

  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
  });
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});

  assert.deepEqual(result, { processed: 1, matched: 0, failed: 0 });
  assert.deepEqual(f.kavita.coverRefreshes, []);
  assert.deepEqual(f.kavita.coverUploads, []);
  assert.deepEqual(historyOrigins(f.targetId), ["merge-metadata"]);
});

test("a merged series whose cover is a Protected Field is skipped", async () => {
  const f = coverlessMerge("cover-repair-protected");
  // The target inherits the source's protected cover through the merge.
  await saveFieldPolicy(f.sourceId, ["cover"], 0);

  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
  });
  const result = await f.merge.executeMergeJob(jobQueue.get(id)!, () => {});

  assert.deepEqual(result, { processed: 1, matched: 0, failed: 0 });
  assert.deepEqual(getFieldPolicy(f.targetId).lockedFields, ["cover"]);
  assert.deepEqual(f.kavita.coverRefreshes, []);
  assert.deepEqual(f.kavita.coverUploads, []);
  assert.deepEqual(historyOrigins(f.targetId), ["merge-metadata"]);
});

test("a failed cover repair is reported on the merge job without failing the merge", async () => {
  const f = coverlessMerge("cover-repair-fails");
  // Archives without pages: neither Kavita's refresh nor H-Tosho finds a cover.
  writeCbz(f.source, "<ComicInfo><Series>Source</Series></ComicInfo>");
  writeCbz(f.targetFile, "<ComicInfo><Series>Target</Series></ComicInfo>");
  const logs: { level: string; message: string }[] = [];

  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
  });
  const result = await f.merge.executeMergeJob(
    jobQueue.get(id)!,
    (level, message) => logs.push({ level, message })
  );

  const { warnings, ...counts } = result;
  assert.deepEqual(counts, { processed: 1, matched: 0, failed: 0 });
  assert.ok(Array.isArray(warnings) && warnings.length === 1);
  assert.match(
    warnings[0],
    /^Could not repair the missing cover of "Target": Kavita's refresh did not regenerate the cover/
  );
  assert.ok(
    logs.some((line) => line.level === "warn" && line.message === warnings[0])
  );
  assert.deepEqual(f.kavita.coverRefreshes, [f.targetId]);
  assert.equal(fs.existsSync(path.join(f.targetDir, "Chapter.cbz")), true);
  assert.deepEqual(f.kavita.coverUploads, []);
  assert.deepEqual(historyOrigins(f.targetId), ["merge-metadata"]);
});

test("a Retry Family repairs the merged cover once, however its attempts are retried", async () => {
  const f = coverlessMerge("cover-repair-retry-family");
  let failRename = true;
  f.kavita.onUpdateTitle = () => {
    if (failRename) throw new Error("Kavita 503");
  };
  const run = (jobId: number) =>
    f.merge.executeMergeJob(jobQueue.get(jobId)!, () => {});

  // An attempt that fails before the merge completes checks no cover.
  const first = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
    seriesName: "Renamed",
  });
  await assert.rejects(run(first), /503/);
  markFailed(first);
  assert.deepEqual(f.kavita.coverRefreshes, []);

  // The retry that completes the merge repairs the cover.
  failRename = false;
  const completing = jobQueue.retryJob(first)!;
  await run(completing);
  assert.deepEqual(f.kavita.coverRefreshes, [f.targetId]);
  assert.equal(f.kavita.coverUploads.length, 1);

  // Interrupted before its completion was recorded, then retried; and an
  // earlier sibling retried after the family completed. Even with the cover
  // gone again, neither repeats the repair for this completed merge.
  removeCover(f);
  markFailed(completing);
  await run(jobQueue.retryJob(completing)!);
  await run(jobQueue.retryJob(first)!);
  assert.deepEqual(f.kavita.coverRefreshes, [f.targetId]);
  assert.equal(f.kavita.coverUploads.length, 1);
  assert.deepEqual(
    historyOrigins(f.targetId).filter((origin) => origin.startsWith("cover")),
    ["cover-first-page"]
  );
});

test("a merge completed by late-index recovery gets its one cover check once the caller's lock is released", async () => {
  const f = coverlessMerge("cover-repair-late-recovery");
  f.kavita.onUpdateTitle = () => {
    throw new Error("Kavita 503");
  };
  const run = (jobId: number) =>
    f.merge.executeMergeJob(jobQueue.get(jobId)!, () => {});

  // The attempt moves the archive, then fails before recording completion.
  const id = jobQueue.enqueue("merge-series", {
    seriesId: f.targetId,
    sourceFiles: [f.source],
    seriesName: "Renamed",
  });
  await assert.rejects(run(id), /503/);
  markFailed(id);
  f.kavita.onUpdateTitle = undefined;
  // Kavita indexes the moved archive under the target series later.
  const moved = path.join(f.targetDir, path.basename(f.source));
  assert.equal(fs.existsSync(moved), true);
  f.kavita.files.set(f.targetId, [f.targetFile, moved]);

  // Recovery inside another operation's lock completes the Retry Family but
  // repairs nothing while that lock is held.
  await libraryMutations.run([`series:${f.targetId}`], async () => {
    await f.merge.recoverSeriesWithinLock(f.targetId);
    assert.equal(
      jobQueue.get(id)!.payload.mergeProtection!.completedTargetSeriesId,
      f.targetId
    );
    assert.deepEqual(f.kavita.coverRefreshes, []);
  });
  // The check is queued behind the caller's lock; wait for it.
  await libraryMutations.run([`series:${f.targetId}`], async () => {});

  assert.deepEqual(f.kavita.coverRefreshes, [f.targetId]);
  assert.deepEqual(f.kavita.coverUploads, [
    { seriesId: f.targetId, image: mergedFirstPage, locked: false },
  ]);
  assert.deepEqual(
    historyOrigins(f.targetId).filter((origin) => origin.startsWith("cover")),
    ["cover-first-page"]
  );
  assert.ok(
    jobQueue
      .logs(id)
      .some((line) =>
        line.message.includes(
          'Generated the missing cover of "Renamed" from its first page'
        )
      )
  );

  // Once per Retry Family: later recovery calls and a retry of the family
  // don't repeat it, even with the cover gone again.
  removeCover(f);
  await f.merge.recoverSeries(f.targetId);
  await libraryMutations.run([`series:${f.targetId}`], () =>
    f.merge.recoverSeriesWithinLock(f.targetId)
  );
  await libraryMutations.run([`series:${f.targetId}`], async () => {});
  await run(jobQueue.retryJob(id)!);
  assert.deepEqual(f.kavita.coverRefreshes, [f.targetId]);
  assert.equal(f.kavita.coverUploads.length, 1);
});

/** SQL statements run while `action` runs that scan retained merge state. */
async function mergeStateScans(action: () => Promise<unknown>) {
  const Database = (await import("better-sqlite3")).default;
  const prepare = Database.prototype.prepare;
  const scans: string[] = [];
  Database.prototype.prepare = function (this: unknown, source: string) {
    if (/json_extract/.test(source) && /"jobs"/.test(source))
      scans.push(source);
    return prepare.call(this, source);
  } as typeof prepare;
  try {
    await action();
  } finally {
    Database.prototype.prepare = prepare;
  }
  return scans;
}

test("a Field Policy read runs no merge-state scan while no Protected Merge is incomplete", async () => {
  const f = makeFixture("field-policy-no-pending");
  getDb().delete(schema.jobs).where(eq(schema.jobs.type, "merge-series")).run();
  await f.merge.recoverSeries(f.sourceId);

  const scans = await mergeStateScans(async () => {
    await f.merge.recoverSeries(f.sourceId);
    await f.merge.recoverSeries(f.targetId);
  });
  assert.deepEqual(scans, []);
  assert.deepEqual(f.kavita.chapterCalls, []);
});

/**
 * A failed merge of `f.source` into `f.targetDir` whose archive was moved
 * before its Move Intent was checkpointed, left for late-index recovery.
 */
async function pendingPublishedMerge(
  f: ReturnType<typeof makeFixture>,
  options: { legacyState?: boolean } = {}
) {
  await saveFieldPolicy(
    f.sourceId,
    ["summary"],
    getFieldPolicy(f.sourceId).revision
  );
  const destination = path.join(f.targetDir, path.basename(f.source));
  const sha256 = await hashArchiveFile(f.source);
  const jobId = jobQueue.enqueue("merge-series", {
    targetDir: f.targetDir,
    sourceFiles: [f.source],
  });
  const state = {
    connectionKey: f.kavita.connectionKey,
    sourceSeriesIds: [f.sourceId],
    targetSeriesId: f.targetId,
    policies: [
      { seriesId: f.sourceId, revision: 1, lockedFields: ["summary"] },
    ],
    inheritedFields: ["summary"],
    seriesName: "Target",
    targetDir: f.targetDir,
    libraryId: 7,
    // The highest series id Kavita had when the merge claimed protection;
    // merges saved before it was recorded have none.
    ...(options.legacyState
      ? {}
      : {
          seriesIdCeiling: Math.max(...f.kavita.series.map(({ id }) => id)),
        }),
    archives: [{ path: f.source, seriesId: f.sourceId }],
    identities: [
      {
        seriesId: f.sourceId,
        libraryId: 7,
        folderPath: path.dirname(f.source),
      },
    ],
    rootJobId: jobId,
    moves: [{ source: f.source, destination, sha256, status: "pending" }],
  };
  getDb()
    .update(schema.jobs)
    .set({
      status: "failed",
      stateJson: JSON.stringify({
        mergeProtection: state,
        sourceFiles: [f.source],
      }),
    })
    .where(eq(schema.jobs.id, jobId))
    .run();
  fs.renameSync(f.source, destination);
  return { jobId, destination };
}

test("a merge left incomplete after a Field Policy read is recovered on the next read", async () => {
  const f = makeFixture("field-policy-cache-invalidation");
  getDb().delete(schema.jobs).where(eq(schema.jobs.type, "merge-series")).run();
  await f.merge.recoverSeries(f.targetId);

  const { jobId, destination } = await pendingPublishedMerge(f);
  f.kavita.files.set(f.targetId, [f.targetFile, destination]);
  await f.merge.recoverSeries(f.targetId);

  assert.deepEqual(getFieldPolicy(f.targetId).lockedFields, ["summary"]);
  assert.equal(
    jobQueue.get(jobId)!.payload.mergeProtection!.completedTargetSeriesId,
    f.targetId
  );
});

/** Disk calls made while `action` runs, sync or async. */
async function diskCalls(action: () => Promise<unknown>) {
  const calls: string[] = [];
  const restore: (() => void)[] = [];
  const spy = (owner: object, label: string, names: string[]) => {
    for (const name of names) {
      const record = owner as Record<string, unknown>;
      const original = record[name] as (...args: unknown[]) => unknown;
      record[name] = Object.assign(function (
        this: unknown,
        ...args: unknown[]
      ) {
        calls.push(`${label}.${name}(${String(args[0])})`);
        return original.apply(this, args);
      }, original);
      restore.push(() => {
        record[name] = original;
      });
    }
  };
  spy(fs, "fs", [
    "existsSync",
    "statSync",
    "realpathSync",
    "realpath",
    "access",
    "stat",
  ]);
  spy(fs.promises, "fs.promises", [
    "access",
    "stat",
    "lstat",
    "realpath",
    "readdir",
  ]);
  try {
    await action();
  } finally {
    restore.toReversed().forEach((undo) => undo());
  }
  return calls;
}

test("reading an unrelated series' Field Policy does no recovery disk work and makes no Kavita call while another merge is incomplete", async () => {
  const f = makeFixture("field-policy-unrelated");
  getDb().delete(schema.jobs).where(eq(schema.jobs.type, "merge-series")).run();
  const unrelatedId = nextId++;
  f.kavita.series.push(
    kavitaSeries({
      id: unrelatedId,
      libraryId: 7,
      name: "Unrelated",
      folderPath: path.join(f.root, "Unrelated"),
    })
  );
  const { destination } = await pendingPublishedMerge(f);
  f.kavita.calls.length = 0;

  const calls = await diskCalls(() => f.merge.recoverSeries(unrelatedId));
  assert.deepEqual(calls, []);
  assert.deepEqual(f.kavita.calls, []);
  assert.deepEqual(getFieldPolicy(unrelatedId).lockedFields, []);
  assert.equal(fs.existsSync(destination), true);
});

test("a write to an incomplete merge's command payload is seen on the next Field Policy read", async () => {
  const f = makeFixture("field-policy-payload-write");
  getDb().delete(schema.jobs).where(eq(schema.jobs.type, "merge-series")).run();
  const unrelatedId = nextId++;
  f.kavita.series.push(
    kavitaSeries({
      id: unrelatedId,
      libraryId: 7,
      name: "Unrelated",
      folderPath: path.join(f.root, "Unrelated"),
    })
  );
  const { jobId } = await pendingPublishedMerge(f);
  await f.merge.recoverSeries(unrelatedId);

  const unchanged = await mergeStateScans(() =>
    f.merge.recoverSeries(unrelatedId)
  );
  const afterPayloadWrite = await mergeStateScans(async () => {
    getDb()
      .update(schema.jobs)
      .set({
        payloadJson: JSON.stringify({
          targetDir: f.targetDir,
          sourceFiles: [f.source],
          seriesName: "Renamed",
        }),
      })
      .where(eq(schema.jobs.id, jobId))
      .run();
    await f.merge.recoverSeries(unrelatedId);
  });

  assert.deepEqual(unchanged, []);
  assert.equal(afterPayloadWrite.length, 1);
});

test("a Field Policy read still succeeds when Kavita cannot say whether an older incomplete merge matches the series by folder", async () => {
  const f = makeFixture("field-policy-legacy-unreachable");
  getDb().delete(schema.jobs).where(eq(schema.jobs.type, "merge-series")).run();
  await pendingPublishedMerge(f, { legacyState: true });
  const missingId = nextId++;
  f.kavita.calls.length = 0;

  await f.merge.recoverSeries(missingId);

  assert.deepEqual(f.kavita.calls, ["getSeriesById"]);
  assert.deepEqual(getFieldPolicy(missingId).lockedFields, []);
});

test("a Field Policy read recovers a merge whose target folder Kavita regrouped under a new series, with async disk checks only", async () => {
  const f = makeFixture("field-policy-folder-match");
  getDb().delete(schema.jobs).where(eq(schema.jobs.type, "merge-series")).run();
  const { jobId, destination } = await pendingPublishedMerge(f);
  const regrouped = nextId++;
  f.kavita.series = [
    kavitaSeries({
      id: regrouped,
      libraryId: 7,
      name: "Target",
      folderPath: f.targetDir,
    }),
  ];
  f.kavita.files = new Map([[regrouped, [f.targetFile, destination]]]);

  const calls = await diskCalls(() => f.merge.recoverSeries(regrouped));
  assert.deepEqual(
    calls.filter((call) => /Sync\(/.test(call)),
    []
  );
  assert.deepEqual(getFieldPolicy(regrouped).lockedFields, ["summary"]);
  assert.equal(
    jobQueue.get(jobId)!.payload.mergeProtection!.completedTargetSeriesId,
    regrouped
  );
});
