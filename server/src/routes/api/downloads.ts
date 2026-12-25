import type {
  BulkDownloadActionReply,
  ClearDownloadsReply,
  DuplicateCheck,
  FilesReply,
} from "../../contracts/replies.js";
import {
  prepareDuplicateCheck,
  findDuplicateReports,
  lookupLibraryMatches,
  withDuplicateChecker,
  type DuplicateChecker,
  type GalleryIdentity,
} from "../../services/galleryDuplicates.js";
import { Hono } from "hono";
import { ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../../db/index.js";
import { topicRevision } from "../../db/revisions.js";
import { etagMatches, toUint8Array } from "../../lib/httpCompress.js";
import { revisionTag } from "./revalidation.js";
import {
  doujinFeaturesOn,
  getDownloaderSettings,
  onSettingChange,
} from "../../services/settings.js";
import { downloadQueue } from "../../downloader/engine.js";
import {
  DOWNLOAD_ACTIONS,
  downloadActions,
  type DownloadTask,
  isProgressOnlyUpdate,
  isSettled,
} from "../../contracts/downloads.js";
import { getDoujinProvider } from "../../downloader/providers.js";
import {
  coverTag,
  getDownloadThumbnail,
  getDownloadThumbnailEtag,
  thumbnailMayStillArrive,
} from "../../downloader/thumbnails.js";
import { isDoujinSource, type DoujinSource } from "../../contracts/doujin.js";
import { listCbzFilesAsync, readCoverImage } from "../../lib/cbz.js";
import { galleryFolderCandidates } from "../../downloader/util.js";
import { mapLimit } from "../../lib/http.js";
import {
  protectedMerge,
  ProtectedMergeError,
  type AttachedMergeDownload,
} from "../../merge/index.js";

import { downloadLibraryStates } from "../../services/downloadLibraryState.js";
import { errMsg } from "../../lib/errors.js";
import { intParam } from "./helpers.js";
import {
  hasFields,
  isNumber,
  isRecord,
  isString,
  isStringArray,
  maybe,
  objectOf,
  optional,
  readField,
} from "../../contracts/guards.js";
import { readJsonObject } from "../../lib/requestBody.js";
export const api = new Hono();

// All Sources uses null for unknown values. One incomplete result must
// not invalidate the other badges in the batch.
const isLibraryMatchItem = objectOf({
  source: isDoujinSource,
  galleryId: isString,
  title: isString,
  titleAlt: optional(isString),
  artists: isStringArray,
  groups: optional(isStringArray),
  language: maybe(isString),
  pageCount: maybe(isNumber),
  tags: optional(isStringArray),
});

api.post("/downloads/library-matches", async (c) => {
  const body = await readJsonObject(c);
  const rawItems: unknown = body?.items;
  if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 100)
    return c.json({ error: "Provide 1–100 galleries to check." }, 400);
  const items: GalleryIdentity[] = [];
  for (const item of rawItems as unknown[]) {
    if (
      !isLibraryMatchItem(item) ||
      getDoujinProvider(item.source)?.id !== item.source ||
      !item.galleryId.trim() ||
      (item.pageCount ?? 0) < 0 ||
      (item.tags?.length ?? 0) > 500
    )
      return c.json({ error: "Invalid gallery metadata." }, 400);
    // Tags only inform the censorship edition (better-edition badges); they are never stored.
    items.push({
      source: item.source,
      galleryId: item.galleryId,
      title: item.title,
      titleAlt: item.titleAlt,
      artists: item.artists,
      groups: item.groups,
      language: item.language ?? undefined,
      pageCount: item.pageCount ?? undefined,
      tags: item.tags,
    });
  }
  try {
    return c.json<DuplicateCheck>(await lookupLibraryMatches(items));
  } catch (error) {
    return c.json(
      { error: "Could not check library matches", message: errMsg(error) },
      502
    );
  }
});

/** One gallery of a duplicate check, or null when it is malformed or unsupported. */
function duplicateCheckItem(
  item: unknown
): { source: DoujinSource; galleryId: string; url?: string } | null {
  if (
    !hasFields(item, { source: "string", galleryId: "string" }) ||
    !isDoujinSource(item.source) ||
    getDoujinProvider(item.source)?.id !== item.source ||
    !item.galleryId.trim()
  )
    return null;
  const url = readField(item, "url");
  if (url !== undefined && typeof url !== "string") return null;
  return { source: item.source, galleryId: item.galleryId, url };
}

api.post("/downloads/duplicates", async (c) => {
  const body = await readJsonObject(c);
  const rawItems: unknown = body?.items;
  const requested = (
    Array.isArray(rawItems) ? (rawItems as unknown[]) : []
  ).map(duplicateCheckItem);
  if (
    !body ||
    !requested.length ||
    requested.length > 100 ||
    requested.some((item) => !item)
  )
    return c.json(
      { error: "Provide 1–100 supported galleries to check." },
      400
    );
  const items: { source: DoujinSource; galleryId: string; url?: string }[] = [];
  for (const item of requested) {
    if (!item) continue;
    let validUrl: string | undefined;
    if (item.url !== undefined) {
      try {
        const parsed = new URL(item.url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
          throw new Error("bad protocol");
        validUrl = parsed.toString();
      } catch {
        return c.json({ error: "url must be an absolute http(s) URL" }, 400);
      }
    }
    items.push({
      source: item.source,
      galleryId: item.galleryId,
      ...(validUrl ? { url: validUrl } : {}),
    });
  }
  try {
    return c.json<DuplicateCheck>(
      await findDuplicateReports(
        await prepareDuplicateCheck(items, body.refreshLibrary === true)
      )
    );
  } catch (error) {
    return c.json(
      { error: "Could not check for duplicates", message: errMsg(error) },
      502
    );
  }
});

/** The JSON body of one of this module's own enqueue responses. */
const readJsonResponse = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};

const respond = (value: unknown, status: number) =>
  Response.json(value, { status });

type PreparedDownload =
  | Response
  | {
      identities: GalleryIdentity[];
      enqueue: (
        checkDuplicates: DuplicateChecker,
        attach?: (entry: AttachedMergeDownload) => void
      ) => Response;
    };

/** Resolve and validate before starting workers, so a batch is registered together. */
async function prepareDownload(
  body: Record<string, unknown>,
  managedByProtectedMerge = false
): Promise<PreparedDownload> {
  const { source: requestedSource, galleryId, url } = body;
  if (
    typeof requestedSource !== "string" ||
    typeof galleryId !== "string" ||
    !requestedSource ||
    !galleryId.trim()
  )
    return respond({ error: "source and galleryId are required" }, 400);
  const provider = getDoujinProvider(requestedSource);
  if (provider?.id !== requestedSource)
    return respond({ error: `Unknown source: ${requestedSource}` }, 400);
  const source = provider.id;
  // The canonical gallery URL is frozen at enqueue time: the queued task keeps
  // resolving this origin even if the account/site changes later.
  let sourceUrl: string | undefined;
  if (url !== undefined) {
    if (typeof url !== "string")
      return respond({ error: "url must be an absolute http(s) URL" }, 400);
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
        throw new Error("bad protocol");
      sourceUrl = parsed.toString();
    } catch {
      return respond({ error: "url must be an absolute http(s) URL" }, 400);
    }
  }
  // Merge options: all chapters of one series land in a shared folder so Kavita
  // groups them together. mergeFolder is a plain folder name, never a path.
  const requestedFolder = body.mergeFolder;
  if (requestedFolder !== undefined && typeof requestedFolder !== "string")
    return respond({ error: "mergeFolder must be a plain folder name" }, 400);
  const mergeFolder = requestedFolder?.trim() || undefined;
  if (mergeFolder && /[\\/]/.test(mergeFolder))
    return respond({ error: "mergeFolder must be a plain folder name" }, 400);
  const allowDuplicate = body.allowDuplicate;
  const downloaderSettings = getDownloaderSettings();
  const outputFormat = body.format ?? downloaderSettings.format;
  if (outputFormat !== "cbz" && outputFormat !== "folder")
    return respond({ error: "format must be cbz or folder" }, 400);
  if (mergeFolder && outputFormat === "folder")
    return respond({ error: "Merged downloads require CBZ output" }, 400);
  const requestedChapter = body.chapter;
  const chapter =
    typeof requestedChapter === "number" && Number.isFinite(requestedChapter)
      ? requestedChapter
      : undefined;
  if (
    mergeFolder &&
    requestedChapter !== undefined &&
    (chapter === undefined || chapter <= 0)
  )
    return respond(
      { error: "Merged chapter numbers must be positive numbers or blank" },
      400
    );
  // Duplicate guard: a completed task for this gallery already exists. Re-downloading
  // is possible via the queue's Retry action, which re-runs the stored task.
  const done = downloadQueue.findCompleted(source, galleryId);
  if (done)
    return respond(
      {
        error: "already-downloaded",
        message:
          "A completed task for this gallery already exists — use Retry in the Download Manager to re-download it.",
        finishedAt: done.finishedAt ?? null,
      },
      409
    );
  // Also block duplicates that are queued/downloading/paused (retrying one of
  // those goes through the task's own Retry action, not a new enqueue).
  const active = downloadQueue.findActive(source, galleryId);
  if (active)
    return respond(
      {
        error: "already-queued",
        message: "This gallery is already queued or downloading.",
        status: active.status,
      },
      409
    );
  const owned = getDb()
    .select()
    .from(schema.ownedGalleries)
    .where(
      and(
        eq(schema.ownedGalleries.source, source),
        eq(schema.ownedGalleries.galleryId, galleryId)
      )
    )
    .get();
  if (owned)
    return respond(
      {
        error: "already-downloaded",
        message:
          "This gallery is already owned, even if its download history was cleared.",
      },
      409
    );
  if (!downloaderSettings.downloadDirectory.trim())
    return respond(
      {
        error:
          "Set an output folder in Downloader settings before starting a download.",
      },
      400
    );
  // Queue priority: higher runs first; ties keep FIFO order. Defaults to 0.
  const requestedPriority = body.priority;
  const priority =
    typeof requestedPriority === "number" && Number.isFinite(requestedPriority)
      ? Math.trunc(requestedPriority)
      : 0;
  try {
    const identities = await prepareDuplicateCheck([
      {
        source,
        galleryId: galleryId,
        ...(sourceUrl ? { url: sourceUrl } : {}),
      },
    ]);
    const enqueue: Exclude<PreparedDownload, Response>["enqueue"] = (
      checkDuplicates,
      attach
    ) => {
      // Another request can finish its preflight while the batch is resolving.
      if (
        downloadQueue.findCompleted(source, galleryId) ||
        getDb()
          .select()
          .from(schema.ownedGalleries)
          .where(
            and(
              eq(schema.ownedGalleries.source, source),
              eq(schema.ownedGalleries.galleryId, galleryId)
            )
          )
          .get()
      )
        return respond({ error: "already-downloaded" }, 409);
      if (downloadQueue.findActive(source, galleryId))
        return respond({ error: "already-queued" }, 409);
      if (allowDuplicate !== true) {
        const check = checkDuplicates(identities);
        if (check.reports.some((report) => report.matches.length))
          return respond({ error: "possible-duplicate", ...check }, 409);
      }
      const id = downloadQueue.enqueue(
        source,
        galleryId,
        identities[0].title,
        outputFormat,
        managedByProtectedMerge ? undefined : mergeFolder,
        chapter,
        priority,
        undefined,
        sourceUrl
      );
      // Link straight after the insert: if anything below throws, the merged
      // registration then cancels this row instead of leaving it unprotected.
      attach?.({
        downloadId: id,
        source,
        galleryId: galleryId,
        title: identities[0].title,
        chapter: chapter === undefined ? "" : String(chapter),
        allowDuplicate: allowDuplicate === true,
        url: sourceUrl,
      });
      return respond({ id, status: "queued" }, 202);
    };
    return { identities: allowDuplicate === true ? [] : identities, enqueue };
  } catch (error) {
    return respond(
      { error: "Could not check for duplicates", message: errMsg(error) },
      502
    );
  }
}

function registerMergedDownloads(
  folder: string,
  prepare: () => Promise<PreparedDownload[]>
): Promise<Response[]> {
  return protectedMerge.registerMergedDownloads<
    { downloads: PreparedDownload[]; check?: DuplicateChecker },
    Response[]
  >(folder, {
    prepare: async () => ({ downloads: await prepare() }),
    withEnqueue: ({ downloads }, commit) =>
      withDuplicateChecker(
        downloads.flatMap((item) =>
          item instanceof Response ? [] : [item.identities]
        ),
        (check) => commit({ downloads, check })
      ),
    enqueue: ({ downloads, check }, attach) => {
      if (!check) throw new Error("Duplicate checks must run before enqueue");
      return downloads.map((item) =>
        item instanceof Response ? item : item.enqueue(check, attach)
      );
    },
  });
}

/** Enqueue a gallery download. */
api.post("/downloads", async (c) => {
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "source and galleryId are required" }, 400);
  if (
    body.mergeFolder &&
    (body.format ?? getDownloaderSettings().format) === "folder"
  )
    return c.json({ error: "Merged downloads require CBZ output" }, 400);
  try {
    const mergeFolder =
      typeof body.mergeFolder === "string" ? body.mergeFolder.trim() : "";
    if (!mergeFolder) {
      const prepared = await prepareDownload(body);
      return prepared instanceof Response
        ? prepared
        : await withDuplicateChecker([prepared.identities], prepared.enqueue);
    }
    const [response] = await registerMergedDownloads(mergeFolder, async () => [
      await prepareDownload(body, true),
    ]);
    return response;
  } catch (error) {
    return c.json(
      { error: errMsg(error) },
      error instanceof ProtectedMergeError ? error.status : 502
    );
  }
});

/** Prepare the entire merged selection before any chapter can complete. */
api.post("/downloads/merged", async (c) => {
  const body = await readJsonObject(c);
  if (
    !body ||
    typeof body.mergeFolder !== "string" ||
    !body.mergeFolder.trim() ||
    /[\\/]/.test(body.mergeFolder)
  )
    return c.json({ error: "mergeFolder must be a plain folder name" }, 400);
  const mergeFolder = body.mergeFolder;
  if (
    !Array.isArray(body.items) ||
    !body.items.length ||
    body.items.length > 100
  )
    return c.json({ error: "Provide 1–100 distinct galleries." }, 400);
  const validItems: (Record<string, unknown> & {
    source: string;
    galleryId: string;
  })[] = [];
  for (const entry of body.items as unknown[]) {
    if (
      !isRecord(entry) ||
      !hasFields(entry, { source: "string", galleryId: "string" })
    )
      return c.json({ error: "Provide 1–100 distinct galleries." }, 400);
    validItems.push(entry);
  }
  if (
    new Set(validItems.map((item) => `${item.source}:${item.galleryId}`))
      .size !== validItems.length
  )
    return c.json({ error: "Provide 1–100 distinct galleries." }, 400);
  try {
    const responses = await registerMergedDownloads(mergeFolder.trim(), () =>
      mapLimit(validItems, 3, (item) =>
        prepareDownload({ ...item, format: "cbz", mergeFolder }, true)
      )
    );
    const items = await Promise.all(
      responses.map(async (response, index) => ({
        source: validItems[index].source,
        galleryId: validItems[index].galleryId,
        ...readJsonResponse(await response.json()),
      }))
    );
    return c.json({ items }, 202);
  } catch (error) {
    return c.json(
      { error: errMsg(error) },
      error instanceof ProtectedMergeError ? error.status : 502
    );
  }
});

// Every active and failed task, plus the newest completed ones; older history is paged.
api.get("/downloads", (c) => c.json(downloadQueue.listForManager()));

/** Older completed downloads, newest finish first, with the full completed count. */
api.get("/downloads/history", (c) => {
  const offset = Math.max(
    0,
    Math.floor(Number(c.req.query("offset") ?? 0)) || 0
  );
  const limit = Math.min(
    100,
    Math.max(0, Math.floor(Number(c.req.query("limit") ?? 50)) || 0)
  );
  return c.json(downloadQueue.completedHistory(offset, limit));
});

/** Kavita import state for completed downloads (`?ids=1,2,3`, at most 200). */
api.get("/downloads/library", (c) => {
  const ids = (c.req.query("ids") ?? "")
    .split(",")
    .map(Number)
    .filter((id) => Number.isSafeInteger(id) && id > 0);
  return c.json(downloadLibraryStates(ids));
});

let completedCache:
  | {
      revision: number;
      etag: string;
      body?: Uint8Array<ArrayBuffer>;
    }
  | undefined;

/** Completed galleries for duplicate badges. Only materialize the latest revision on a cache miss. */
api.get("/downloads/completed", (c) => {
  const revision = topicRevision("completed_downloads");
  if (completedCache?.revision !== revision) {
    completedCache = {
      revision,
      etag: revisionTag("completed_downloads", revision),
    };
  }
  c.header("Cache-Control", "private, no-cache");
  c.header("ETag", completedCache.etag);
  c.header("Vary", "Accept-Encoding");
  if (etagMatches(c.req.header("If-None-Match"), completedCache.etag))
    return c.body(null, 304);

  const body = (completedCache.body ??= Buffer.from(
    JSON.stringify(downloadQueue.completedGalleries())
  ));
  c.header("Content-Type", "application/json");
  c.header("Content-Length", String(body.byteLength));
  return c.body(body);
});

/**
 * Resolve the .cbz file(s) on disk for a gallery. Completed task rows win; when
 * the history was cleared (or the download predates the queue), fall back to the
 * per-gallery folder that writeOutput derives from the sanitized title.
 */
api.get("/downloads/gallery-files", async (c) => {
  const source = c.req.query("source");
  const galleryId = c.req.query("galleryId");
  const title = c.req.query("title") ?? "";
  if (!source || !galleryId)
    return c.json({ error: "source and galleryId are required" }, 400);
  let files: string[] = [];
  const done = isDoujinSource(source)
    ? downloadQueue.findCompleted(source, galleryId)
    : null;
  const exists =
    done?.outputPath?.toLowerCase().endsWith(".cbz") &&
    (await fs.promises.access(done.outputPath).then(
      () => true,
      () => false
    ));
  if (done?.outputPath && exists) {
    files = [done.outputPath];
  } else if (title.trim()) {
    const dl = getDownloaderSettings();
    if (dl.downloadDirectory) {
      const base = path.resolve(dl.downloadDirectory);
      for (const name of galleryFolderCandidates(title, source, galleryId)) {
        try {
          files = await listCbzFilesAsync(path.join(base, name));
        } catch {
          /* try the next, older folder name */
        }
        if (files.length > 0) break;
      }
    }
  }
  return c.json<FilesReply>({ files });
});

const MAX_EVENT_STREAMS = 32;
const MAX_PENDING_FRAMES = 4096;
/** Open SSE streams, ended on server shutdown so the HTTP server can close promptly. */
const eventStreams = new Set<() => void>();
export function closeDownloadEventStreams(): void {
  for (const close of Array.from(eventStreams)) close();
}

/**
 * Server-Sent Events stream of live download-task updates. The client receives
 * a manager snapshot, then transitions and the latest progress. If a reader falls
 * too far behind, reconnecting gives it a fresh snapshot.
 */
api.get("/downloads/events", (c) => {
  if (eventStreams.size >= MAX_EVENT_STREAMS) {
    c.header("Retry-After", "15");
    return c.json({ error: "Too many download event streams" }, 503);
  }
  const signal = c.req.raw.signal;
  const outgoing = readField(c.env, "outgoing");
  const encoder = new TextEncoder();
  // Keep the position of the first pending tick within each phase. A phase
  // change seals that slot so even a short-lived download has an active frame.
  type Frame = { text: string; task?: DownloadTask };
  const pending = new Set<Frame>();
  const progress = new Map<number, Frame>();
  pending.add({
    text: `data: ${JSON.stringify({ type: "snapshot", tasks: downloadQueue.listForManager() })}\n\n`,
  });
  let ready = false;
  let deadline = writeDeadline();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>(
    {
      start(stream) {
        controller = stream;
      },
      pull() {
        clearTimeout(deadline);
        ready = true;
        flush();
      },
      cancel() {
        cleanup();
      },
    },
    { highWaterMark: 0 }
  );

  function evict() {
    close();
    // The adapter may still be waiting for 'drain' on the last write.
    if (outgoing instanceof ServerResponse) outgoing.destroy();
  }

  function writeDeadline() {
    const timer = setTimeout(evict, 30_000);
    timer.unref?.();
    return timer;
  }

  // With no stream buffer, each pull authorizes exactly one frame. The Node
  // adapter won't pull again until a backpressured socket drains.
  function flush() {
    if (pending.size > MAX_PENDING_FRAMES) return evict();
    if (!ready) return;
    const next = pending.values().next();
    if (next.done) return;
    ready = false;
    const frame = next.value;
    pending.delete(frame);
    if (frame.task && progress.get(frame.task.id) === frame)
      progress.delete(frame.task.id);
    controller.enqueue(encoder.encode(frame.text));
    deadline = writeDeadline();
  }

  const unsubscribe = downloadQueue.subscribe((task, serialized) => {
    const { id } = task;
    const text = `data: {"type":"task","task":${serialized()}}\n\n`;
    const previous = progress.get(id);
    if (previous && isProgressOnlyUpdate(previous.task, task))
      previous.text = text;
    else {
      const frame = { task, text };
      pending.add(frame);
      if (task.status === "downloading") progress.set(id, frame);
      else progress.delete(id);
    }
    flush();
  });
  const unsubscribeRemovals = downloadQueue.subscribeRemovals((ids) => {
    const removed = new Set(ids);
    for (const id of ids) progress.delete(id);
    for (const frame of pending)
      if (frame.task && removed.has(frame.task.id)) pending.delete(frame);
    pending.add({
      text: `data: ${JSON.stringify({ type: "removed", ids })}\n\n`,
    });
    flush();
  });
  const heartbeat = setInterval(() => {
    if (ready) {
      pending.add({ text: ": ping\n\n" });
      flush();
    }
  }, 15_000);
  heartbeat.unref?.();

  const unsubscribeFeatures = onSettingChange("doujin-features", () => {
    if (!doujinFeaturesOn()) close();
  });
  function cleanup() {
    unsubscribeFeatures();
    eventStreams.delete(close);
    signal.removeEventListener("abort", close);
    clearTimeout(deadline);
    clearInterval(heartbeat);
    unsubscribe();
    unsubscribeRemovals();
    pending.clear();
    progress.clear();
  }
  function close() {
    cleanup();
    controller.close();
  }
  eventStreams.add(close);
  if (signal.aborted) close();
  else signal.addEventListener("abort", close, { once: true });

  return c.body(body, 200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
    "Transfer-Encoding": "chunked",
    Connection: "keep-alive",
  });
});

api.get("/downloads/:id", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid download id" }, 400);
  const task = downloadQueue.get(id);
  if (!task) return c.json({ error: "Download not found" }, 404);
  return c.json(task);
});

/**
 * Cover thumbnail for a completed download: the Doujin Provider's cover saved
 * at completion when there is one, otherwise the first image of its .cbz (or
 * output folder), read locally so history rows show covers without any
 * Doujin Provider round-trip. Served same-origin, so the session cookie
 * authenticates it. While the thumbnail may still arrive, the first-page
 * fallback must be revalidated, so the thumbnail's different ETag replaces it.
 */
api.get("/downloads/:id/cover", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid download id" }, 400);
  const task = downloadQueue.get(id);
  if (!task || task.status !== "completed" || !task.outputPath)
    return c.json({ error: "No cover available" }, 404);
  const validator = c.req.header("If-None-Match");
  if (validator) {
    const cachedTag = getDownloadThumbnailEtag(id);
    if (cachedTag && ifNoneMatch(validator, cachedTag))
      return coverNotModified(cachedTag);
  }
  const thumbnail = getDownloadThumbnail(id);
  if (thumbnail) {
    const { etag, data } = thumbnail;
    if (ifNoneMatch(validator, etag)) return coverNotModified(etag);
    return new Response(toUint8Array(data), {
      headers: {
        "Content-Type": thumbnail.contentType,
        ...coverHeaders(etag),
      },
    });
  }
  const headers = thumbnailMayStillArrive(task.finishedAt)
    ? pendingCoverHeaders
    : coverHeaders;
  const outputPath = task.outputPath;
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(outputPath);
  } catch {
    return c.json({ error: "No cover available" }, 404);
  }
  // An archive is rewritten as a whole, so its path, mtime and size identify
  // the cover. A folder's first image can change in place without touching the
  // folder's own mtime, so folder covers are tagged by their bytes and not cached.
  const archiveTag = stat.isDirectory()
    ? null
    : coverTag(JSON.stringify([outputPath, stat.mtimeMs, stat.size]));
  if (archiveTag && ifNoneMatch(validator, archiveTag))
    return coverNotModified(archiveTag, headers);
  const cover = archiveTag
    ? await readArchiveCover(outputPath, archiveTag)
    : await readCoverImage(outputPath);
  if (!cover) return c.json({ error: "No cover available" }, 404);
  const etag = archiveTag ?? coverTag(cover.data);
  if (!archiveTag && ifNoneMatch(validator, etag))
    return coverNotModified(etag, headers);
  return new Response(toUint8Array(cover.data), {
    headers: { "Content-Type": cover.mime, ...headers(etag) },
  });
});

type CoverImage = NonNullable<Awaited<ReturnType<typeof readCoverImage>>>;

/** Raw first pages are large; repeat thumbnail requests are served from memory. */
const COVER_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const coverCache = new Map<string, CoverImage>();
let coverCacheBytes = 0;
const archiveCoverReads = new Map<string, Promise<CoverImage | null>>();

function readArchiveCover(outputPath: string, etag: string) {
  const cached = coverCacheGet(etag);
  if (cached) return cached;
  const pending = archiveCoverReads.get(etag);
  if (pending) return pending;

  const read = readCoverImage(outputPath)
    .then((cover) => {
      if (cover) coverCacheSet(etag, cover);
      return cover;
    })
    .finally(() => archiveCoverReads.delete(etag));
  archiveCoverReads.set(etag, read);
  return read;
}

function coverCacheGet(key: string) {
  const hit = coverCache.get(key);
  if (hit) {
    coverCache.delete(key);
    coverCache.set(key, hit);
  }
  return hit;
}
function coverCacheSet(key: string, value: CoverImage): void {
  if (value.data.length > COVER_CACHE_MAX_BYTES / 4) return;
  const previous = coverCache.get(key);
  if (previous) {
    coverCacheBytes -= previous.data.length;
    coverCache.delete(key);
  }
  coverCache.set(key, value);
  coverCacheBytes += value.data.length;
  for (const [oldest, entry] of coverCache) {
    if (coverCacheBytes <= COVER_CACHE_MAX_BYTES) break;
    coverCache.delete(oldest);
    coverCacheBytes -= entry.data.length;
  }
}
const coverHeaders = (etag: string) => ({
  ETag: etag,
  "Cache-Control": "private, max-age=86400",
  "X-Content-Type-Options": "nosniff",
});
/** A first-page fallback whose thumbnail may still arrive: kept, but always revalidated. */
const pendingCoverHeaders = (etag: string) => ({
  ...coverHeaders(etag),
  "Cache-Control": "private, no-cache",
});
const coverNotModified = (etag: string, headers = coverHeaders) =>
  new Response(null, { status: 304, headers: headers(etag) });
/** If-None-Match uses weak comparison: `W/` prefixes are ignored and `*` matches any tag. */
function ifNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === "*" || value.replace(/^W\//, "") === etag;
  });
}

// The user's actions on one download. The engine's own pause and cancel stay
// broader: merges, pause-all and shutdown can still stop a packing download.
for (const action of [...DOWNLOAD_ACTIONS, "prioritize"] as const) {
  api.post(`/downloads/:id/${action}`, async (c) => {
    const id = intParam(c.req.param("id"));
    if (id === null) return c.json({ error: "Invalid download id" }, 400);
    const task = downloadQueue.get(id);
    if (!task) return c.json({ error: "Download not found" }, 404);
    if (action !== "prioritize" && !downloadActions(task.state.type)[action])
      return c.json({ error: `This download cannot ${action} right now` }, 409);
    const ok = await downloadQueue[action](id);
    if (!ok) return c.json({ error: `Could not ${action} download` }, 400);
    return c.json({ ok: true });
  });
}

api.delete("/downloads/:id", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid download id" }, 400);
  const task = downloadQueue.get(id);
  if (!task) return c.json({ error: "Download not found" }, 404);
  // Only a download that has Settled leaves the list.
  if (!isSettled(task.state.type))
    return c.json({ error: "Cancel this download before removing it" }, 409);
  // A cancelled run may still be unwinding its files.
  if (downloadQueue.isRunning(id))
    return c.json(
      { error: "This download is still stopping. Try again in a moment." },
      409
    );
  downloadQueue.remove(id);
  return c.json({ ok: true });
});

// Bulk actions name the downloads they changed: the rest were left alone.
api.post("/downloads/pause-all", (c) => {
  const ids = downloadQueue.pauseAll();
  return c.json<BulkDownloadActionReply>({ ok: true, count: ids.length, ids });
});

api.post("/downloads/resume-all", (c) => {
  const ids = downloadQueue.resumeAll();
  return c.json<BulkDownloadActionReply>({ ok: true, count: ids.length, ids });
});

api.post("/downloads/retry-failed", async (c) => {
  const ids = await downloadQueue.retryFailed();
  return c.json<BulkDownloadActionReply>({ ok: true, count: ids.length, ids });
});

api.post("/downloads/clear-completed", (c) => {
  const removed = downloadQueue.clearCompleted();
  return c.json<ClearDownloadsReply>({ ok: true, removed });
});

api.post("/downloads/clear-cancelled", (c) => {
  const removed = downloadQueue.clearCancelled();
  return c.json<ClearDownloadsReply>({ ok: true, removed });
});

// ---------------- Library overrides ----------------
