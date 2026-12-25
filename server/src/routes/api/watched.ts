import type {
  SuggestedFollowsReply,
  WatchedCheckStartReply,
} from "../../contracts/replies.js";
import { Hono, type Context } from "hono";
import { revalidated, revisionTag } from "./revalidation.js";
import { jobQueue } from "../../jobs/queue.js";
import { getDoujinProvider } from "../../downloader/providers.js";
import {
  publicCover,
  publicWatchCovers,
} from "../../downloader/publicCovers.js";
import {
  addWatchedSearch,
  followingRevision,
  listNewGalleries,
  listWatchedSearches,
  listWatchedSearchSummaries,
  getWatchedSearch,
  watchedSearchesExist,
  updateWatchedSearch,
  removeWatchedSearch,
  listGalleryFeed,
  listGalleryPage,
  setGalleriesReviewed,
  FollowingError,
  listWatchedSearchFolders,
  addWatchedSearchFolder,
  patchWatchedSearchFolder,
  removeWatchedSearchFolder,
} from "../../services/watchedSearches.js";
import { isDoujinSource, type DoujinSource } from "../../contracts/doujin.js";
import { canWatchDoujinSource } from "../../contracts/doujinProviders/index.js";
import {
  followSuggestedArtist,
  listSuggestedFollows,
  setSuggestedFollowDismissed,
} from "../../services/suggestedFollows.js";
import {
  FOLLOWING_TARGET_LIMIT,
  type CheckWatchedSearchesCommand,
} from "../../contracts/following.js";

import { intParam } from "./helpers.js";
import {
  hasFields,
  isNonNegativeInteger,
  isOneOf,
  isPositiveId,
} from "../../contracts/guards.js";
import { readJsonObject } from "../../lib/requestBody.js";

const FEED_VIEWS = ["inbox", "history"] as const;

function followingResponse(c: Context, build: () => unknown): Response {
  return revalidated(
    c,
    () => revisionTag(c.req.url, followingRevision()),
    build
  );
}

/** The revision from a body that holds only `expectedRevision`, or null when it holds anything else. */
function expectedRevisionOnly(
  body: Record<string, unknown> | null
): number | null {
  if (!body || Object.keys(body).some((key) => key !== "expectedRevision"))
    return null;
  return isNonNegativeInteger(body.expectedRevision)
    ? body.expectedRevision
    : null;
}
export const api = new Hono();
api.onError((error, c) => {
  if (error instanceof FollowingError)
    return c.json({ error: error.message }, error.status);
  throw error;
});
api.get("/watched-searches", (c) => {
  // Screens that never show a watch's latest finds ask for the slim listing.
  const includeResults = c.req.query("includeResults") ?? "true";
  if (!isOneOf(["true", "false"], includeResults))
    return c.json({ error: "includeResults must be true or false." }, 400);
  return followingResponse(c, () =>
    includeResults === "false"
      ? listWatchedSearchSummaries()
      : listWatchedSearches().map(publicWatchCovers)
  );
});

api.get("/watched-searches/suggestions", (c) =>
  c.json<SuggestedFollowsReply>({ items: listSuggestedFollows() })
);

api.post("/watched-searches/suggestions/follow", async (c) => {
  const body = await readJsonObject(c);
  if (
    !body ||
    Object.keys(body).some((key) => !["artist", "source"].includes(key)) ||
    typeof body.artist !== "string" ||
    !isDoujinSource(body.source)
  )
    return c.json({ error: "Provide an artist and source." }, 400);
  return c.json(
    publicWatchCovers(followSuggestedArtist(body.artist, body.source)),
    201
  );
});

api.post("/watched-searches/suggestions/dismiss", async (c) => {
  const body = await readJsonObject(c);
  if (
    !body ||
    Object.keys(body).some((key) => !["artist", "dismissed"].includes(key)) ||
    typeof body.artist !== "string" ||
    typeof body.dismissed !== "boolean"
  )
    return c.json({ error: "Provide an artist and dismissed." }, 400);
  setSuggestedFollowDismissed(body.artist, body.dismissed);
  return c.json({ ok: true });
});

api.get("/watched-searches/feed", (c) => {
  const view = c.req.query("view") ?? "inbox";
  const includeWatches = c.req.query("includeWatches") ?? "true";
  const source = c.req.query("source"),
    watch = c.req.query("searchId"),
    folder = c.req.query("folderId");
  const offset = Number(c.req.query("offset") ?? 0),
    limit = Number(c.req.query("limit") ?? 25);
  if (
    !isOneOf(FEED_VIEWS, view) ||
    !isOneOf(["true", "false"], includeWatches) ||
    (source && !canWatchDoujinSource(source)) ||
    (watch !== undefined &&
      (!Number.isSafeInteger(Number(watch)) || Number(watch) < 1)) ||
    (folder !== undefined &&
      folder !== "unfiled" &&
      (!Number.isSafeInteger(Number(folder)) || Number(folder) < 1)) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    return c.json({ error: "Invalid feed filters or page." }, 400);
  return followingResponse(c, () => {
    const read = includeWatches === "false" ? listGalleryPage : listGalleryFeed;
    const feed = read({
      view,
      source,
      searchId: watch ? Number(watch) : undefined,
      folderId:
        folder === "unfiled"
          ? "unfiled"
          : folder !== undefined
            ? Number(folder)
            : undefined,
      offset,
      limit,
    });
    return { ...feed, items: feed.items.map(publicCover) };
  });
});

api.post("/watched-searches/review", async (c) => {
  const body = await readJsonObject(c);
  const items: unknown[] = Array.isArray(body?.items) ? body.items : [];
  const reviewed = body?.reviewed;
  const galleries = items.filter(
    (item): item is { source: DoujinSource; galleryId: string } =>
      hasFields(item, { source: "string", galleryId: "string" }) &&
      canWatchDoujinSource(item.source) &&
      isDoujinSource(item.source) &&
      !!item.galleryId.trim()
  );
  if (
    typeof reviewed !== "boolean" ||
    !items.length ||
    items.length > 100 ||
    galleries.length !== items.length
  )
    return c.json(
      { error: "Provide 1–100 galleries and a reviewed state." },
      400
    );
  if (!setGalleriesReviewed(galleries, reviewed))
    return c.json(
      { error: "Discovery not found. Refresh the feed and try again." },
      404
    );
  return c.json({ ok: true });
});

/** Newest-first feed of galleries the watches reported as new ("Recently added"). */
api.get("/watched-searches/new", (c) => {
  const limitParam = Number(c.req.query("limit") ?? "100");
  const limit =
    Number.isFinite(limitParam) && limitParam > 0
      ? Math.min(Math.floor(limitParam), 500)
      : 100;
  return followingResponse(c, () => listNewGalleries(limit).map(publicCover));
});

api.post("/watched-searches", async (c) => {
  const body = await readJsonObject(c);
  if (
    !body ||
    Object.keys(body).some((key) => !["source", "query"].includes(key))
  )
    return c.json({ error: "Provide source and query." }, 400);
  const { source } = body;
  if (!isDoujinSource(source) || !getDoujinProvider(source))
    return c.json(
      {
        error: `Unknown source: ${typeof source === "string" ? source : ""}`,
      },
      400
    );
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) return c.json({ error: "query is required" }, 400);
  const added = addWatchedSearch(source, query);
  return c.json(publicWatchCovers(added), 201);
});

api.delete("/watched-searches/:id", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid watched search id" }, 400);
  const expectedRevision = expectedRevisionOnly(await readJsonObject(c));
  if (expectedRevision === null)
    return c.json({ error: "Provide expectedRevision." }, 400);
  if (!removeWatchedSearch(id, expectedRevision))
    return c.json({ error: "Watched search not found" }, 404);
  return c.json({ ok: true });
});

api.post("/watched-searches/check", async (c) => {
  const text = await c.req.text();
  let body: unknown = {};
  try {
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return c.json({ error: "Invalid check request." }, 400);
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => key !== "watchIds")
  )
    return c.json({ error: "Provide {} or watchIds only." }, 400);
  const ids = "watchIds" in body ? body.watchIds : undefined;
  if (
    ids !== undefined &&
    (!Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > FOLLOWING_TARGET_LIMIT ||
      !ids.every(isPositiveId))
  )
    return c.json(
      { error: `Provide 1–${FOLLOWING_TARGET_LIMIT} positive watch IDs.` },
      400
    );
  const watchIds =
    ids === undefined
      ? undefined
      : [...new Set(ids.filter(isPositiveId))].toSorted((a, b) => a - b);
  if (watchIds && !watchedSearchesExist(watchIds))
    return c.json(
      { error: "Watched search not found. Refresh and try again." },
      404
    );
  const active = jobQueue.active();
  const same = active.find((job) => {
    if (job.type !== "check-watched-searches") return false;
    const command = job.payload as CheckWatchedSearchesCommand;
    if (command.mode === "due") return false;
    const runningIds =
      command.watchIds === undefined
        ? undefined
        : [...new Set(command.watchIds)].toSorted((a, b) => a - b);
    return watchIds === undefined
      ? runningIds === undefined
      : runningIds !== undefined &&
          watchIds.length === runningIds.length &&
          watchIds.every((id, index) => id === runningIds[index]);
  });
  if (same)
    return c.json<WatchedCheckStartReply>(
      { id: same.id, alreadyRunning: true },
      202
    );
  if (active.length)
    return c.json(
      {
        error:
          "An unrelated Task is active. Wait for it to finish before checking these watches.",
      },
      409
    );
  const id = jobQueue.enqueue("check-watched-searches", {
    mode: "manual",
    ...(watchIds !== undefined ? { watchIds } : {}),
  });
  return c.json<WatchedCheckStartReply>({ id, alreadyRunning: false }, 202);
});

api.get("/watched-searches/:id", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid watched search id" }, 400);
  const watch = getWatchedSearch(id);
  return watch
    ? c.json(publicWatchCovers(watch))
    : c.json({ error: "Watched search not found." }, 404);
});

api.patch("/watched-searches/:id", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid watched search id" }, 400);
  const patch: unknown = await c.req.json().catch(() => null);
  return c.json(publicWatchCovers(updateWatchedSearch(id, patch)));
});

api.get("/watched-search-folders", (c) =>
  followingResponse(c, listWatchedSearchFolders)
);
api.post("/watched-search-folders", async (c) => {
  const body = await readJsonObject(c);
  if (
    !body ||
    Object.keys(body).some((key) => key !== "name") ||
    typeof body.name !== "string"
  )
    return c.json({ error: "Provide a folder name." }, 400);
  return c.json(addWatchedSearchFolder(body.name), 201);
});

api.patch("/watched-search-folders/:id", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid folder id." }, 400);
  const patch: unknown = await c.req.json().catch(() => null);
  return c.json(patchWatchedSearchFolder(id, patch));
});

api.delete("/watched-search-folders/:id", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid folder id." }, 400);
  const expectedRevision = expectedRevisionOnly(await readJsonObject(c));
  if (expectedRevision === null)
    return c.json({ error: "Provide expectedRevision." }, 400);
  if (!removeWatchedSearchFolder(id, expectedRevision))
    return c.json({ error: "Folder not found." }, 404);
  return c.json({ ok: true });
});
