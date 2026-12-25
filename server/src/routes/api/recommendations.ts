import type {
  DismissReply,
  LibraryArchiveSearchReply,
  RecommendationFeedback,
  RecommendationLibrary,
  RecommendationSet,
  SaveRecommendationFeedbackReply,
} from "../../contracts/replies.js";
import {
  ArchiveLinkError,
  rememberDuplicateLibraryRoots,
} from "../../services/galleryDuplicates.js";
import { Hono } from "hono";
import { publicCover } from "../../downloader/publicCovers.js";
import {
  getRecommendations,
  dismissAndReplace,
  undoDismiss,
  refreshRecommendations,
  setExcludedLibraries,
  applyRecommendationFeedback,
  findOwnedArchiveCandidates,
  RecommendationTargetError,
} from "../../services/recommendations.js";
import { isDoujinSource } from "../../contracts/doujin.js";
import {
  DISMISS_REASONS,
  FEEDBACK_ACTIONS,
  getRecommendationFeedback,
} from "../../services/recommendationFeedback.js";
import { isOneOf } from "../../contracts/guards.js";
import { readJsonObject } from "../../lib/requestBody.js";
import { getRecommendationSettings } from "../../services/settings.js";

import { errMsg } from "../../lib/errors.js";
import { connectedClient } from "./helpers.js";
export const api = new Hono();
api.onError((error, c) => {
  if (
    error instanceof RecommendationTargetError ||
    error instanceof ArchiveLinkError
  )
    return c.json({ error: error.message }, 400);
  throw error;
});
api.on(["GET", "POST"], "/recommendations", async (c) => {
  try {
    const set = await getRecommendations({ generate: c.req.method === "POST" });
    return c.json<RecommendationSet>({
      ...set,
      items: set.items.map(publicCover),
    });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});

/** Re-roll today's picks with a fresh seed (manual refresh from the UI). */
api.post("/recommendations/refresh", async (c) => {
  try {
    const set = await refreshRecommendations();
    return c.json<RecommendationSet>({
      ...set,
      items: set.items.map(publicCover),
    });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});

/**
 * Permanently dismiss a served gallery and promote a cached replacement.
 * Galleries never served in a recommendation set are refused. `reason` says
 * whether the user already has it or isn't interested. When `reason` is
 * `owned`, an optional `archivePath` links the gallery to a local .cbz archive
 * so search recognizes it as In library too.
 */
api.post("/recommendations/dismiss", async (c) => {
  const body = await readJsonObject(c);
  const source = body?.source;
  const galleryId =
    typeof body?.galleryId === "string" ? body.galleryId.trim() : "";
  if (!isDoujinSource(source) || !galleryId)
    return c.json({ error: "source and galleryId are required" }, 400);
  const reason = body?.reason ?? null;
  if (reason !== null && !isOneOf(DISMISS_REASONS, reason))
    return c.json({ error: "reason must be owned or disliked" }, 400);
  const rawArchivePath = body?.archivePath;
  let archivePath: string | undefined;
  if (rawArchivePath !== undefined && rawArchivePath !== null) {
    if (typeof rawArchivePath !== "string" || !rawArchivePath.trim())
      return c.json({ error: "archivePath must be a non-empty string" }, 400);
    if (reason !== "owned")
      return c.json(
        { error: "archivePath can only be set when reason is owned" },
        400
      );
    archivePath = rawArchivePath.trim();
  }
  const set = await dismissAndReplace(source, galleryId, reason, archivePath);
  return c.json<DismissReply>({
    ...set,
    items: set.items.map(publicCover),
  });
});

/** Local .cbz archives to choose from when linking an already-owned pick. */
api.get("/recommendations/library-archives", async (c) => {
  const rawSource = c.req.query("source");
  if (rawSource !== undefined && rawSource !== "" && !isDoujinSource(rawSource))
    return c.json({ error: "Invalid source" }, 400);
  const source = rawSource && isDoujinSource(rawSource) ? rawSource : undefined;
  const galleryId = c.req.query("galleryId")?.trim() || undefined;
  const query = c.req.query("q") ?? "";
  try {
    return c.json<LibraryArchiveSearchReply>(
      await findOwnedArchiveCandidates({ source, galleryId, query })
    );
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/** Undo a dismissal; only a gallery the user dismissed is accepted. */
api.post("/recommendations/undo-dismiss", async (c) => {
  const body = await readJsonObject(c);
  const source = body?.source;
  const galleryId =
    typeof body?.galleryId === "string" ? body.galleryId.trim() : "";
  if (!isDoujinSource(source) || !galleryId)
    return c.json({ error: "source and galleryId are required" }, 400);
  const set = await undoDismiss(source, galleryId);
  return c.json<RecommendationSet>({
    ...set,
    items: set.items.map(publicCover),
  });
});

/** Which Kavita libraries feed the recommendation profile. */
api.get("/recommendations/settings", (c) =>
  c.json(getRecommendationSettings())
);

api.get("/recommendations/feedback", (c) =>
  c.json<RecommendationFeedback>(getRecommendationFeedback())
);
api.post("/recommendations/feedback", async (c) => {
  const body = await readJsonObject(c);
  const action = isOneOf(FEEDBACK_ACTIONS, body?.action) ? body.action : null;
  const artist = typeof body?.artist === "string" ? body.artist : undefined;
  const tag = typeof body?.tag === "string" ? body.tag : undefined;
  if (
    !body ||
    !action ||
    !isDoujinSource(body.source) ||
    typeof body.galleryId !== "string" ||
    !body.galleryId.trim() ||
    body.galleryId.length > 200 ||
    (action.includes("artist") &&
      (!artist || !artist.trim() || artist.length > 200)) ||
    (action.includes("tag") && (!tag || !tag.trim() || tag.length > 200))
  ) {
    return c.json({ error: "Invalid recommendation feedback" }, 400);
  }
  try {
    const result = await applyRecommendationFeedback(action, {
      source: body.source,
      galleryId: body.galleryId.trim(),
      artist,
      tag,
    });
    return c.json<SaveRecommendationFeedbackReply>({
      ...result,
      recommendations: {
        ...result.recommendations,
        items: result.recommendations.items.map(publicCover),
      },
    });
  } catch (error) {
    return c.json({ error: errMsg(error) }, 400);
  }
});

/** Replace the excluded-library list — today's cached set is re-generated. */
api.post("/recommendations/settings", async (c) => {
  const excludedLibraryIds = (await readJsonObject(c))?.excludedLibraryIds;
  if (
    !Array.isArray(excludedLibraryIds) ||
    !excludedLibraryIds.every((x): x is number => typeof x === "number")
  ) {
    return c.json(
      { error: "excludedLibraryIds must be an array of numbers" },
      400
    );
  }
  setExcludedLibraries(excludedLibraryIds);
  return c.json(getRecommendationSettings());
});

/** Light Kavita library list (id + name) for the recommendation settings row. */
api.get("/recommendations/libraries", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  try {
    const libs = await client.getLibraries();
    rememberDuplicateLibraryRoots(libs);
    return c.json<RecommendationLibrary[]>(
      libs.map((l) => ({ id: l.id, name: l.name }))
    );
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});

// ---------------- ComicInfo editor ----------------

/** Browse roots for the file picker: the configured download directory plus Kavita library paths. */
