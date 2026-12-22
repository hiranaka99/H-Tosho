import {
  removeSeriesMatch,
  parseHistoryDetails,
} from "../../services/unmatch.js";
import {
  getFieldPolicy,
  saveFieldPolicy,
  FieldPolicyConflict,
} from "../../services/fieldPolicies.js";
import {
  listMetadataHistory,
  metadataHistoryDetail,
} from "../../services/metadataHistory.js";
import {
  createMetadataRestorePreview,
  enqueueMetadataRestore,
  MetadataRestoreError,
} from "../../services/metadataRestore.js";
import { topicRevision } from "../../db/revisions.js";
import {
  listingMatchMetadata,
  matchColumns,
} from "../../services/listingMatches.js";
import type { KavitaClient } from "../../kavita/client.js";
import { readJsonObject } from "../../lib/requestBody.js";
import {
  hasRetainedCoverAsset,
  retainedCoverAsset,
} from "../../services/metadataCovers.js";
import {
  hasRetainedPreviewCoverAsset,
  retainedPreviewCoverAsset,
} from "../../services/metadataCoverRestore.js";
import { protectedMerge } from "../../merge/index.js";
import { parseJobCommand, type JobPayloads } from "../../contracts/jobs.js";
import { Hono, type Context } from "hono";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { getDb, schema } from "../../db/index.js";
import { getProvider } from "../../providers/registry.js";
import { parseStoredSeriesMetadata } from "../../providers/storedMetadata.js";
import { mangaDexProvider } from "../../providers/mangadex.js";
import type { CandidateMatch } from "../../match/autoMatcher.js";
import { titleScore } from "../../match/normalize.js";
import { parseManualProviderUrl } from "../../match/manualMatch.js";
import {
  getCredentialMap,
  getKavitaConnection,
  matchingLibrary,
  providerOrderFor,
  titleLanguageFor,
} from "../../services/settings.js";
import { kavitaConnectionKey } from "../../services/kavitaState.js";
import { rememberVolumeSeries } from "../../services/seriesCoverCache.js";
import { jobQueue, type JobPayload } from "../../jobs/queue.js";
import { autoMatch, fetchProviderMetadata } from "../../match/autoMatcher.js";
import { rewriteMangaDexCoverUrl } from "../media.js";
import { appliedSeriesCovers } from "../../services/appliedCover.js";
import { repairSeriesCover } from "../../services/coverRepair.js";
import { CoverRepairError } from "../../services/coverRepairWithinLock.js";
import {
  currentSeriesTags,
  seriesTitleChoices,
} from "../../services/titleChoices.js";
import { hasPlainTitleChoice } from "../../services/titlePreferences.js";
import type { SeriesMetadata } from "../../providers/types.js";
import type { SeriesVolumeCovers } from "../../contracts/volumeCovers.js";
import type { KavitaLibrary, KavitaSeries } from "../../kavita/types.js";

import { errMsg } from "../../lib/errors.js";
import { mapLimit } from "../../lib/http.js";
import { etagMatches } from "../../lib/httpCompress.js";
import {
  invalidateLibrarySeriesListings,
  librarySeriesListingResponse,
  type BuiltListing,
} from "../../services/librarySeriesListings.js";
import {
  connectedClient,
  resolveJobContext,
  intParam,
  kavitaCoverUrl,
} from "./helpers.js";
export const api = new Hono();
function serveRetainedCoverAsset(
  c: Context,
  assetId: string,
  notFoundError: string,
  hasAsset: () => boolean,
  loadAsset: () => { data: Buffer; mediaType: string } | null
) {
  const etag = `"${assetId}"`;
  if (etagMatches(c.req.header("If-None-Match"), etag)) {
    if (!hasAsset()) return c.json({ error: notFoundError }, 404);
    return new Response(null, {
      status: 304,
      headers: {
        "Cache-Control": "private, no-cache",
        ETag: etag,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  }
  const asset = loadAsset();
  if (!asset) return c.json({ error: notFoundError }, 404);
  c.header("Cache-Control", "private, no-cache");
  c.header("ETag", etag);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Content-Security-Policy", "default-src 'none'; sandbox");
  c.header("Content-Type", asset.mediaType);
  const buffer = asset.data.buffer;
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer, asset.data.byteOffset, asset.data.byteLength)
      : Uint8Array.from(asset.data);
  return c.body(bytes);
}

api.get("/series/:id/metadata-history/:operationId/assets/:assetId", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null || id <= 0)
    return c.json({ error: "Invalid series id" }, 400);
  const operationId = c.req.param("operationId");
  const assetId = c.req.param("assetId");
  return serveRetainedCoverAsset(
    c,
    assetId,
    "Retained cover image not found for this operation",
    () => hasRetainedCoverAsset(id, operationId, assetId),
    () => retainedCoverAsset(id, operationId, assetId)
  );
});
api.get(
  "/series/:id/metadata-restore-previews/:previewId/assets/:assetId",
  (c) => {
    const id = intParam(c.req.param("id"));
    if (id === null || id <= 0)
      return c.json({ error: "Invalid series id" }, 400);
    const previewId = c.req.param("previewId");
    const assetId = c.req.param("assetId");
    return serveRetainedCoverAsset(
      c,
      assetId,
      "Current preview image not found for this series",
      () => hasRetainedPreviewCoverAsset(id, previewId, assetId),
      () => retainedPreviewCoverAsset(id, previewId, assetId)
    );
  }
);
api.get("/series/:id/metadata-history", (c) => {
  const id = intParam(c.req.param("id")),
    raw = c.req.query("cursor");
  const cursor = raw === undefined ? undefined : intParam(raw);
  if (
    id === null ||
    id <= 0 ||
    cursor === null ||
    (cursor !== undefined && cursor <= 0)
  )
    return c.json({ error: "Invalid history cursor or series id" }, 400);
  return c.json(listMetadataHistory(id, cursor));
});
api.get("/series/:id/metadata-history/:operationId", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null || id <= 0)
    return c.json({ error: "Invalid series id" }, 400);
  const result = metadataHistoryDetail(id, c.req.param("operationId"));
  return result
    ? c.json(result)
    : c.json({ error: "Metadata operation not found" }, 404);
});
api.post(
  "/series/:id/metadata-history/:operationId/restore-preview",
  async (c) => {
    const id = intParam(c.req.param("id"));
    if (id === null || id <= 0)
      return c.json({ error: "Invalid series id" }, 400);
    const client = connectedClient();
    if (!client) return c.json({ error: "Kavita not configured" }, 503);
    const body: unknown = await c.req.json().catch(() => null);
    try {
      return c.json(
        await createMetadataRestorePreview(
          client,
          id,
          c.req.param("operationId"),
          body
        )
      );
    } catch (error) {
      return c.json(
        { error: errMsg(error) },
        error instanceof MetadataRestoreError ? error.status : 502
      );
    }
  }
);
api.post("/series/:id/metadata-restore", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null || id <= 0)
    return c.json({ error: "Invalid series id" }, 400);
  if (!connectedClient())
    return c.json({ error: "Kavita not configured" }, 503);
  const body: unknown = await c.req.json().catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some(
      (key) =>
        !["previewId", "idempotencyKey", "acceptCoverConversion"].includes(key)
    ) ||
    !("previewId" in body) ||
    typeof body.previewId !== "string" ||
    !("idempotencyKey" in body) ||
    typeof body.idempotencyKey !== "string" ||
    ("acceptCoverConversion" in body &&
      typeof body.acceptCoverConversion !== "boolean")
  ) {
    return c.json({ error: "Invalid restore approval request" }, 400);
  }
  // The library the series is in, so its Settle refreshes only that shelf.
  // Resolved before approval, whose transaction must not wait on Kavita.
  const target: JobPayload = { seriesId: id };
  const context = await resolveJobContext(target);
  try {
    return c.json(
      enqueueMetadataRestore(
        id,
        body.previewId,
        body.idempotencyKey,
        (command) =>
          jobQueue.enqueue("restore-metadata", {
            ...command,
            context,
            contextPendingSeriesIds: target.contextPendingSeriesIds,
          }),
        "acceptCoverConversion" in body && body.acceptCoverConversion === true
      ),
      202
    );
  } catch (error) {
    return c.json(
      { error: errMsg(error) },
      error instanceof MetadataRestoreError ? error.status : 502
    );
  }
});
api.on(["GET", "POST"], "/series/:id/field-locks", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null || id <= 0)
    return c.json({ error: "Invalid series id" }, 400);
  if (c.req.method === "POST") await protectedMerge.recoverSeries(id);
  return c.json(getFieldPolicy(id));
});
api.put("/series/:id/field-locks", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null || id <= 0)
    return c.json({ error: "Invalid series id" }, 400);
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "Invalid field policy" }, 400);
  try {
    await protectedMerge.recoverSeries(id);
    return c.json(
      await saveFieldPolicy(id, body.lockedFields, body.expectedRevision)
    );
  } catch (error) {
    return c.json(
      { error: errMsg(error) },
      error instanceof FieldPolicyConflict ? 409 : 400
    );
  }
});
const LOW_CONFIDENCE_THRESHOLD = 0.8;
api.get("/series/low-confidence", (c) => {
  // SQL count instead of loading the table and filtering in JS; a NULL score
  // fails the `<` comparison, matching the old `matchScore !== null` guard.
  const row = getDb()
    .select({ n: sql<number>`count(*)` })
    .from(schema.seriesMatches)
    .where(
      and(
        eq(schema.seriesMatches.status, "matched"),
        eq(schema.seriesMatches.confirmed, false),
        lt(schema.seriesMatches.matchScore, LOW_CONFIDENCE_THRESHOLD)
      )
    )
    .get();
  return c.json({
    count: row?.n ?? 0,
    threshold: LOW_CONFIDENCE_THRESHOLD,
  });
});

/** Above this many matches to review, listing every library beats one lookup per series. */
const TARGETED_REVIEW_LOOKUP_LIMIT = 20;

/** Review only uncertain matches, using live names and library membership. */
api.get("/series/needs-review", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  try {
    // The queue can gain a series absent from the last response, so every
    // match write changes the key, even when the previous queue was empty.
    return await librarySeriesListingResponse(
      `review:${topicRevision("series_matches")}`,
      {
        acceptEncoding: c.req.header("Accept-Encoding"),
        ifNoneMatch: c.req.header("If-None-Match"),
      },
      () => buildReviewQueue(client)
    );
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

async function buildReviewQueue(client: KavitaClient): Promise<BuiltListing> {
  const matches = getDb()
    .select(matchColumns)
    .from(schema.seriesMatches)
    .where(
      and(
        eq(schema.seriesMatches.status, "matched"),
        eq(schema.seriesMatches.confirmed, false),
        lt(schema.seriesMatches.matchScore, LOW_CONFIDENCE_THRESHOLD)
      )
    )
    .all();
  const seriesIds = matches.map((m) => m.kavitaSeriesId);
  if (!matches.length) return { json: "[]", seriesIds, complete: true };
  const metadata = listingMatchMetadata(seriesIds);
  type Match = (typeof matches)[number];
  const entry = (
    series: KavitaSeries,
    library: KavitaLibrary,
    match: Match
  ) => ({
    id: series.id,
    name: series.name,
    libraryId: library.id,
    libraryName: library.name,
    bookCount: series.bookCount,
    pageCount: series.pages ?? null,
    cover: series.cover
      ? kavitaCoverUrl(series.id, series.cover, match.lastSyncedAt)
      : null,
    status: match.status,
    providerId: match.providerId,
    providerSeriesId: match.providerSeriesId ?? null,
    matchScore: match.matchScore,
    confirmed: match.confirmed,
    lastSyncedAt: match.lastSyncedAt,
    artists:
      metadata.get(match.kavitaSeriesId)?.artists.map((a) => a.trim()) ?? [],
    tags: metadata.get(match.kavitaSeriesId)?.tags.map((t) => t.trim()) ?? [],
  });
  const libraries = await client.getLibraries();
  // Fetch identities only, avoiding the metadata fan-out of the library view.
  // Fail visibly if any series or library cannot be read rather than report
  // a partial queue; series Kavita no longer has are left out.
  let results: ReturnType<typeof entry>[][];
  if (matches.length <= TARGETED_REVIEW_LOOKUP_LIMIT) {
    // A small queue looks up only its own series, not every library's.
    const libraryById = new Map(libraries.map((l) => [l.id, l]));
    results = await mapLimit(matches, 6, async (match) => {
      const series = await client.findSeries(match.kavitaSeriesId);
      const library = series && libraryById.get(series.libraryId);
      return series && library ? [entry(series, library, match)] : [];
    });
  } else {
    const byId = new Map(matches.map((m) => [m.kavitaSeriesId, m]));
    results = await mapLimit(libraries, 4, async (library) =>
      (await client.getSeries(library.id)).flatMap((series) => {
        const match = byId.get(series.id);
        return match ? [entry(series, library, match)] : [];
      })
    );
  }
  const json = JSON.stringify(
    results
      .flat()
      .toSorted(
        (a, b) =>
          (a.matchScore ?? 0) - (b.matchScore ?? 0) ||
          a.name.localeCompare(b.name)
      )
  );
  return { json, seriesIds, complete: true };
}

api.get("/series/:id", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  try {
    const seriesId = intParam(c.req.param("id"));
    if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
    // Fetch live series DTO and Kavita metadata concurrently.
    const [series, kavita] = await Promise.all([
      client.getSeriesById(seriesId),
      client.getSeriesMetadata(seriesId).catch(() => null),
    ]);
    const row = getDb()
      .select()
      .from(schema.seriesMatches)
      .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
      .get();
    // Normalised like every other read of stored metadata: older rows may
    // hold a numeric provider id or leave list fields out.
    const metadata = parseStoredSeriesMetadata(row?.metadataJson);
    return c.json({ series, match: row ?? null, metadata, kavita });
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/** The provider cover H-Tosho last applied, in the same form the identify dialog previews. */
api.get("/series/:id/applied-cover", (c) => {
  const seriesId = intParam(c.req.param("id"));
  if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
  const applied = appliedSeriesCovers(seriesId);
  return c.json({
    coverUrl: rewriteMangaDexCoverUrl(applied?.coverUrl, "512") ?? null,
    volumeCoverUrls:
      applied?.volumeCoverUrls?.map(
        (url) => rewriteMangaDexCoverUrl(url, "512") ?? url
      ) ?? null,
  });
});

/**
 * Kavita's volumes, and the volume covers last applied when the series is
 * matched to this exact candidate, so the review dialog can show which volume
 * covers a provider update changes.
 */
api.get("/series/:id/volume-covers", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  const seriesId = intParam(c.req.param("id"));
  if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
  try {
    const volumes = await client.getVolumes(seriesId);
    for (const v of volumes) rememberVolumeSeries(v.id, seriesId);
    const db = getDb();
    const row = db
      .select({
        status: schema.seriesMatches.status,
        providerId: schema.seriesMatches.providerId,
        providerSeriesId: schema.seriesMatches.providerSeriesId,
        lastSyncedAt: schema.seriesMatches.lastSyncedAt,
        metadataJson: schema.seriesMatches.metadataJson,
      })
      .from(schema.seriesMatches)
      .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
      .get();
    const latestOp = db
      .select({ sequence: schema.metadataOperations.sequence })
      .from(schema.metadataOperations)
      .where(
        and(
          eq(schema.metadataOperations.seriesId, seriesId),
          eq(
            schema.metadataOperations.connectionKey,
            kavitaConnectionKey(getKavitaConnection().baseUrl)
          )
        )
      )
      .orderBy(desc(schema.metadataOperations.sequence))
      .limit(1)
      .get();
    const sameCandidate =
      row?.status === "matched" &&
      row.providerId === c.req.query("providerId") &&
      row.providerSeriesId === c.req.query("providerSeriesId");
    const applied = sameCandidate
      ? (parseStoredSeriesMetadata(row.metadataJson)?.volumeCovers ?? [])
      : null;
    const coverVersion =
      [row?.lastSyncedAt ?? "", latestOp ? String(latestOp.sequence) : ""]
        .filter(Boolean)
        .join("-") || null;
    const body: SeriesVolumeCovers = {
      volumes: volumes.map((v) => ({
        id: v.id,
        number:
          v.number !== undefined && Number.isFinite(v.number) ? v.number : null,
      })),
      applied:
        applied?.map((cover) => ({
          number: cover.number,
          url: rewriteMangaDexCoverUrl(cover.url, "512") ?? cover.url,
        })) ?? null,
      coverVersion,
    };
    return c.json(body);
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

api.on(["GET", "POST"], "/series/:id/identify", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  try {
    const seriesId = intParam(c.req.param("id"));
    if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
    const [series, libraries] = await Promise.all([
      client.getSeriesById(seriesId),
      client.getLibraries(),
    ]);
    const { credentials, enabledProviders } = getCredentialMap();
    const providerOrder = providerOrderFor(series.libraryId, enabledProviders);
    const library = matchingLibrary(
      libraries.find((l) => l.id === series.libraryId)
    );
    const outcome = await autoMatch(series, {
      providerOrder,
      type: library.type,
      credentials,
      enabledProviders,
      searchAll: true,
    });
    // Only the web app's POST refreshes confidence for an existing match.
    const existingMatch =
      c.req.method === "POST" &&
      getDb()
        .select({
          providerId: schema.seriesMatches.providerId,
          providerSeriesId: schema.seriesMatches.providerSeriesId,
          matchScore: schema.seriesMatches.matchScore,
        })
        .from(schema.seriesMatches)
        .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
        .get();
    if (existingMatch) {
      const current = outcome.candidates.find(
        (cand) =>
          cand.providerId === existingMatch.providerId &&
          cand.providerSeriesId === existingMatch.providerSeriesId
      );
      if (current && current.score !== existingMatch.matchScore) {
        getDb()
          .update(schema.seriesMatches)
          .set({ matchScore: current.score })
          .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
          .run();
        invalidateLibrarySeriesListings([seriesId]);
      }
    }
    // MangaDex search thumbnails resolve the main cover_art, but Apply & Sync
    // pushes the Volume 1 cover when one exists — swap the thumbnail in one
    // batched /cover lookup so the dialog previews what will land in Kavita.
    const mdCandidates = outcome.candidates.filter(
      (cand) => cand.providerId === "mangadex"
    );
    if (mdCandidates.length > 0) {
      const preferredById = await mangaDexProvider.preferredSeriesCoverUrls(
        mdCandidates.map((cand) => cand.providerSeriesId)
      );
      for (const cand of mdCandidates) {
        const preferred = preferredById.get(cand.providerSeriesId);
        if (preferred) cand.coverUrl = preferred;
      }
    }
    // MangaDex's cover CDN serves a placeholder card to third-party browser
    // Referers (anything but mangadex.org / "localhost"), so route lightweight
    // list thumbnails through the same-origin media proxy.
    return c.json({
      ...outcome,
      candidates: outcome.candidates.map((cand) => ({
        ...cand,
        coverUrl: rewriteMangaDexCoverUrl(cand.coverUrl, "256"),
      })),
    });
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

api.post("/series/:id/manual-match", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  const body = await readJsonObject(c);
  if (typeof body?.url !== "string")
    return c.json({ error: "url is required" }, 400);
  const ref = parseManualProviderUrl(body.url);
  if (!ref)
    return c.json(
      { error: "Enter a MangaDex, MyAnimeList, or AniList series URL" },
      400
    );

  try {
    const seriesId = intParam(c.req.param("id"));
    if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
    const { credentials } = getCredentialMap();
    const [series, currentTags, meta] = await Promise.all([
      client.getSeriesById(seriesId),
      currentSeriesTags(client, seriesId),
      fetchProviderMetadata(ref.providerId, ref.providerSeriesId, credentials),
    ]);
    const candidate: CandidateMatch = {
      providerId: ref.providerId,
      providerSeriesId: ref.providerSeriesId,
      title: meta.title,
      type: meta.type ?? ref.type,
      year: meta.year,
      coverUrl: rewriteMangaDexCoverUrl(meta.coverUrl, "256"),
      summary: meta.summary,
      score: titleScore(series.name, meta.title),
    };
    return c.json({
      candidate,
      preview: buildCandidatePreview(series, currentTags, meta),
    });
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/**
 * Queue a user-selected candidate for push to Kavita ("Apply & Sync"). The
 * push includes the ComicInfo.Series rename flow, which waits for Kavita's
 * scan — potentially minutes — so it runs as a background job: holding this
 * request open that long is what intermediate gateways were timing out with
 * HTTP 504. Progress shows in the sidebar; results land in the Jobs page.
 */
api.post("/series/:id/apply", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  const body = await readJsonObject(c);
  if (!body || !body.providerId || !body.providerSeriesId)
    return c.json({ error: "providerId and providerSeriesId required" }, 400);
  const seriesId = intParam(c.req.param("id"));
  if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
  let commandPayload: JobPayloads["apply-series"];
  try {
    const command = parseJobCommand("apply-series", { ...body, seriesId });
    if (command.type !== "apply-series")
      return c.json({ error: "Invalid apply command" }, 400);
    commandPayload = command.payload;
  } catch (error) {
    return c.json({ error: errMsg(error) }, 400);
  }
  const targetPayload: JobPayload = { seriesId };
  const context = await resolveJobContext(targetPayload, client);
  const id = jobQueue.enqueue("apply-series", {
    seriesId,
    context,
    contextPendingSeriesIds: targetPayload.contextPendingSeriesIds,
    providerId: commandPayload.providerId,
    providerSeriesId: commandPayload.providerSeriesId,
    selectedTitle: commandPayload.selectedTitle,
    excludedFields: commandPayload.excludedFields,
    cover: commandPayload.cover,
    score: commandPayload.score,
  });
  return c.json({ id });
});

/** Remove the local match and metadata/cover that its latest successful sync applied. */
api.delete("/series/:id/match", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  try {
    const seriesId = intParam(c.req.param("id"));
    if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
    const result = await removeSeriesMatch(client, seriesId);
    return c.json({ ok: true, ...result });
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/**
 * "Use first page": restore a missing series cover, first through Kavita's
 * forced refresh, then from the first page of the series' files. The click is
 * the explicit approval a protected cover needs.
 */
api.post("/series/:id/cover-repair", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  const seriesId = intParam(c.req.param("id"));
  if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
  try {
    return c.json(
      await repairSeriesCover(client, seriesId, { respectFieldPolicy: false })
    );
  } catch (e) {
    if (e instanceof CoverRepairError) return c.json({ error: e.message }, 422);
    return c.json({ error: errMsg(e) }, 502);
  }
});

/** Recent sync/match history for one series (newest first, capped at 100). */
api.get("/series/:id/history", (c) => {
  const seriesId = intParam(c.req.param("id"));
  if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
  const rows = getDb()
    .select()
    .from(schema.syncHistory)
    .where(eq(schema.syncHistory.kavitaSeriesId, seriesId))
    .orderBy(desc(schema.syncHistory.id))
    .limit(100)
    .all();
  return c.json(
    rows.map((r) => ({
      id: r.id,
      action: r.action,
      details: parseHistoryDetails(r.detailsJson),
      createdAt: r.createdAt,
    }))
  );
});

/**
 * A candidate's metadata as the identify dialog previews it for one series:
 * the same provider metadata Apply & Sync fetches, so the diff previews exactly
 * what would be pushed, plus the series' title choices (provider titles with
 * the series' Edition Label kept), which only a series-scoped request can know.
 */
api.get("/series/:id/candidates/:providerId/:providerSeriesId", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  const seriesId = intParam(c.req.param("id"));
  if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
  const provider = getProvider(c.req.param("providerId"));
  if (!provider) return c.json({ error: "Unknown provider" }, 404);
  try {
    const { credentials } = getCredentialMap();
    const [series, currentTags, meta] = await Promise.all([
      client.getSeriesById(seriesId),
      currentSeriesTags(client, seriesId),
      fetchProviderMetadata(
        provider.id,
        c.req.param("providerSeriesId"),
        credentials
      ),
    ]);
    return c.json(buildCandidatePreview(series, currentTags, meta));
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

function buildCandidatePreview(
  series: KavitaSeries,
  currentTags: string[],
  meta: SeriesMetadata
) {
  return {
    ...previewableMetadata(meta),
    titleChoices: seriesTitleChoices({
      currentTitle: series.name,
      currentTags,
      meta,
      titleLanguage: titleLanguageFor(series.libraryId),
      plainTitleChosen: hasPlainTitleChoice(series.id),
    }),
  };
}

/** MangaDex covers go through the same-origin media proxy (see /series/:id/identify). */
function previewableMetadata(meta: SeriesMetadata): SeriesMetadata {
  return {
    ...meta,
    coverUrl: rewriteMangaDexCoverUrl(meta.coverUrl, "512"),
    volumeCovers: meta.volumeCovers?.map((v) => ({
      ...v,
      url: rewriteMangaDexCoverUrl(v.url, "512") ?? v.url,
    })),
  };
}

// ---------------- Providers & settings ----------------
