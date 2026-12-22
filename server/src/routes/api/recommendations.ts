import { rememberDuplicateLibraryRoots } from "../../services/galleryDuplicates.js";
import { Hono } from "hono";
import { publicCover } from "../../downloader/publicCovers.js";
import {
  getRecommendations,
  dismissAndReplace,
  undoDismiss,
  refreshRecommendations,
  setExcludedLibraries,
  applyRecommendationFeedback,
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
  if (error instanceof RecommendationTargetError)
    return c.json({ error: error.message }, 400);
  throw error;
});
api.on(["GET", "POST"], "/recommendations", async (c) => {
  try {
    const set = await getRecommendations({ generate: c.req.method === "POST" });
    return c.json({ ...set, items: set.items.map(publicCover) });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});

/** Re-roll today's picks with a fresh seed (manual refresh from the UI). */
api.post("/recommendations/refresh", async (c) => {
  try {
    const set = await refreshRecommendations();
    return c.json({ ...set, items: set.items.map(publicCover) });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});

/**
 * Permanently dismiss a served gallery and promote a cached replacement.
 * Galleries never served in a recommendation set are refused. `reason` says
 * whether the user already has it or isn't interested.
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
  const set = await dismissAndReplace(source, galleryId, reason);
  return c.json({ ...set, items: set.items.map(publicCover) });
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
  return c.json({ ...set, items: set.items.map(publicCover) });
});

/** Which Kavita libraries feed the recommendation profile. */
api.get("/recommendations/settings", (c) =>
  c.json(getRecommendationSettings())
);

api.get("/recommendations/feedback", (c) =>
  c.json(getRecommendationFeedback())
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
    return c.json({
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
    return c.json(libs.map((l) => ({ id: l.id, name: l.name })));
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});

// ---------------- ComicInfo editor ----------------

/** Browse roots for the file picker: the configured download directory plus Kavita library paths. */
