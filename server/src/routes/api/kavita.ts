import { rememberDuplicateLibraryRoots } from "../../services/galleryDuplicates.js";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { eq, inArray } from "drizzle-orm";
import { libraryMutations } from "../../lib/mutations.js";
import { isRecord } from "../../contracts/guards.js";
import { readJsonObject } from "../../lib/requestBody.js";
import { jobQueue } from "../../jobs/queue.js";
import { downloadQueue } from "../../downloader/engine.js";
import { kavitaConnectionKey } from "../../services/kavitaState.js";
import { getDb, schema } from "../../db/index.js";
import { KavitaClient } from "../../kavita/client.js";
import { KAVITA_OPENAPI_VERSION } from "../../kavita/types.js";
import {
  getKavitaConnection,
  onSettingChange,
  setKavitaConnection,
} from "../../services/settings.js";
import { kavitaSeriesSearchMetadata } from "../../services/seriesArtists.js";
import {
  getSeriesCoverEntry,
  getVolumeCoverEntry,
  invalidateSeriesCoverCache,
  seriesCoverInflight,
  setSeriesCoverEntry,
  setVolumeCoverEntry,
  volumeCoverInflight,
  type CachedSeriesCover,
  type CachedVolumeCover,
} from "../../services/seriesCoverCache.js";

import { errMsg } from "../../lib/errors.js";
import { etagMatches } from "../../lib/httpCompress.js";
import {
  librarySeriesListingResponse,
  type BuiltListing,
} from "../../services/librarySeriesListings.js";
import { connectedClient, intParam, kavitaCoverUrl } from "./helpers.js";
export { invalidateSeriesCoverCache };
export const api = new Hono();

/**
 * Artists/tags parsed from a match row's metadataJson, keyed by Kavita series id
 * and stamped with the row id plus lastSyncedAt (every metadata write goes through
 * upsertMatch, which refreshes lastSyncedAt; delete + reinsert changes the row id).
 * Polls then skip loading and re-parsing multi-KB blobs for unchanged rows.
 */
const MATCH_META_CACHE_MAX = 50_000;
const matchMetaCache = new Map<
  number,
  { stamp: string; artists: string[]; tags: string[] }
>();

/**
 * The connection indicator polls /kavita/status from every open tab, so the last
 * connection test (errors included) is reused for 30 seconds and concurrent polls
 * share one in-flight test. Saving a connection replaces it with the save's own
 * test, so the indicator shows the saved connection's real state without a second
 * outbound test.
 */
const KAVITA_STATUS_TTL_MS = 30_000;
type KavitaStatusTest = { version: string | null; error: string | null };
let kavitaStatusTest: {
  result: Promise<KavitaStatusTest>;
  settledAt: number | null;
} | null = null;

async function runKavitaStatusTest(
  baseUrl: string,
  apiKey: string
): Promise<KavitaStatusTest> {
  try {
    const info = await new KavitaClient(baseUrl, apiKey).testConnection();
    return { version: info.version, error: null };
  } catch (e) {
    return { version: null, error: errMsg(e) };
  }
}

function testKavitaStatus(
  baseUrl: string,
  apiKey: string
): Promise<KavitaStatusTest> {
  const cached = kavitaStatusTest;
  if (
    cached &&
    (cached.settledAt === null ||
      Date.now() - cached.settledAt < KAVITA_STATUS_TTL_MS)
  )
    return cached.result;
  return startKavitaStatusTest(baseUrl, apiKey);
}

/** Runs a fresh test and makes it the cached status, replacing any earlier one. */
function startKavitaStatusTest(
  baseUrl: string,
  apiKey: string
): Promise<KavitaStatusTest> {
  const entry: NonNullable<typeof kavitaStatusTest> = {
    settledAt: null,
    result: runKavitaStatusTest(baseUrl, apiKey),
  };
  // A test that outlives a connection change settles into a dropped entry.
  void entry.result.finally(() => {
    entry.settledAt = Date.now();
  });
  kavitaStatusTest = entry;
  return entry.result;
}

// The cover cache and the listings clear themselves on a connection change.
onSettingChange("kavita-connection", () => {
  matchMetaCache.clear();
  kavitaStatusTest = null;
});

const stringList = (values: unknown): string[] =>
  Array.isArray(values)
    ? values.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0
      )
    : [];

function parseMatchMeta(metadataJson: string | null): {
  artists: string[];
  tags: string[];
} {
  if (!metadataJson) return { artists: [], tags: [] };
  try {
    const raw = JSON.parse(metadataJson) as unknown;
    if (raw && typeof raw === "object") {
      const meta = raw as { artists?: unknown; tags?: unknown };
      return { artists: stringList(meta.artists), tags: stringList(meta.tags) };
    }
  } catch {
    /* ignore malformed metadata */
  }
  return { artists: [], tags: [] };
}

function rememberMatchMeta(
  seriesId: number,
  entry: { stamp: string; artists: string[]; tags: string[] }
): void {
  matchMetaCache.delete(seriesId);
  matchMetaCache.set(seriesId, entry);
  while (matchMetaCache.size > MATCH_META_CACHE_MAX) {
    const oldest = matchMetaCache.keys().next().value;
    if (oldest === undefined) break;
    matchMetaCache.delete(oldest);
  }
}

/** Snapshot of the connection that was replaced by a save whose test failed. */
const KAVITA_PREVIOUS_KEY = "kavita-previous";
const SERVER_SWITCH_BUSY =
  "Finish or cancel active library jobs and downloads before changing Kavita servers.";

/** Switching servers mid-run would point in-flight jobs at another library. */
function serverSwitchBlocked(nextBaseUrl: string): boolean {
  return (
    kavitaConnectionKey(nextBaseUrl) !==
      kavitaConnectionKey(getKavitaConnection().baseUrl) &&
    (libraryMutations.isBusy("*") ||
      downloadQueue.activeCount() > 0 ||
      jobQueue.active().some((job) => job.type !== "check-watched-searches"))
  );
}
api.get("/kavita/status", async (c) => {
  const conn = getKavitaConnection();
  // The API key itself is never returned; the UI only needs to know it exists.
  if (!conn.baseUrl || !conn.apiKey)
    return c.json({
      configured: false,
      baseUrl: conn.baseUrl,
      hasApiKey: Boolean(conn.apiKey),
    });
  const { version, error } = await testKavitaStatus(conn.baseUrl, conn.apiKey);
  return c.json({
    configured: true,
    baseUrl: conn.baseUrl,
    hasApiKey: true,
    version,
    apiVersion: KAVITA_OPENAPI_VERSION,
    error,
  });
});

/** Tests candidate values without persisting them, so a working connection is never replaced by a failed guess. */
api.post("/kavita/connection/test", async (c) => {
  const body = await readJsonObject(c);
  const submittedUrl = body?.baseUrl;
  const submittedKey = body?.apiKey;
  if (submittedUrl !== undefined && typeof submittedUrl !== "string")
    return c.json({ error: "baseUrl must be a string" }, 400);
  if (submittedKey !== undefined && typeof submittedKey !== "string")
    return c.json({ error: "apiKey must be a string" }, 400);
  const saved = getKavitaConnection();
  const baseUrl = submittedUrl?.trim() || saved.baseUrl;
  if (!baseUrl)
    return c.json({ connected: false, test: "Enter a server address first." });
  // A blank key reuses the stored one only when the address matches the saved server.
  const apiKey =
    submittedKey?.trim() ||
    (kavitaConnectionKey(baseUrl) === kavitaConnectionKey(saved.baseUrl)
      ? saved.apiKey
      : "");
  if (!apiKey)
    return c.json({
      connected: false,
      test: "Enter an Auth Key for this server address.",
    });
  try {
    const info = await new KavitaClient(baseUrl, apiKey).testConnection();
    return c.json({
      connected: true,
      test: `Connected (Kavita ${info.version})`,
    });
  } catch (e) {
    return c.json({ connected: false, test: errMsg(e) });
  }
});

api.post("/kavita/connection", async (c) => {
  const body = await readJsonObject(c);
  const baseUrl = body?.baseUrl;
  const submittedKey = body?.apiKey;
  if (typeof baseUrl !== "string" || !baseUrl.trim())
    return c.json({ error: "baseUrl is required" }, 400);
  if (submittedKey !== undefined && typeof submittedKey !== "string")
    return c.json({ error: "apiKey must be a string" }, 400);
  const previous = getKavitaConnection();
  // A blank key keeps the stored one, so the UI can change the URL without
  // re-entering the secret (the server never returns it).
  const apiKey = submittedKey?.trim() ? submittedKey.trim() : previous.apiKey;
  if (!apiKey) return c.json({ error: "apiKey is required" }, 400);
  if (serverSwitchBlocked(baseUrl))
    return c.json({ error: SERVER_SWITCH_BUSY }, 409);
  setKavitaConnection({ baseUrl, apiKey });
  // The save's test becomes the cached status, so the next status poll reuses it.
  const { version, error } = await startKavitaStatusTest(baseUrl, apiKey);
  const connected = error === null;
  const test = connected
    ? `Connected (Kavita ${version})`
    : "Saved, but connection test failed: " + error;
  // A failed test keeps the previous connection restorable; the key never leaves the server.
  const db = getDb();
  const canRestore = !connected && Boolean(previous.baseUrl && previous.apiKey);
  if (canRestore) {
    const snapshot = JSON.stringify({
      baseUrl: previous.baseUrl,
      apiKey: previous.apiKey,
    });
    db.insert(schema.keyValueStore)
      .values({ key: KAVITA_PREVIOUS_KEY, valueJson: snapshot })
      .onConflictDoUpdate({
        target: schema.keyValueStore.key,
        set: { valueJson: snapshot },
      })
      .run();
  } else {
    db.delete(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, KAVITA_PREVIOUS_KEY))
      .run();
  }
  return c.json({
    saved: true,
    connected,
    test,
    canRestore,
    version,
    error,
    // The address this save replaced, so the client can tell a new server from a new key.
    previousBaseUrl: previous.baseUrl,
  });
});

api.post("/kavita/connection/restore", (c) => {
  const db = getDb();
  const row = db
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, KAVITA_PREVIOUS_KEY))
    .get();
  if (!row) return c.json({ error: "No previous connection to restore." }, 409);
  let snapshot: { baseUrl: string; apiKey: string } | null = null;
  try {
    const parsed: unknown = JSON.parse(row.valueJson);
    if (
      isRecord(parsed) &&
      typeof parsed.baseUrl === "string" &&
      parsed.baseUrl &&
      typeof parsed.apiKey === "string" &&
      parsed.apiKey
    )
      snapshot = { baseUrl: parsed.baseUrl, apiKey: parsed.apiKey };
  } catch {
    /* handled below */
  }
  if (!snapshot) {
    db.delete(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, KAVITA_PREVIOUS_KEY))
      .run();
    return c.json(
      {
        error:
          "The saved previous connection is unreadable; enter the server details again.",
      },
      409
    );
  }
  // Same rule as saving: never swap servers under running work. The snapshot
  // is kept so the restore can be retried once that work finishes.
  if (serverSwitchBlocked(snapshot.baseUrl))
    return c.json({ error: SERVER_SWITCH_BUSY }, 409);
  db.delete(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, KAVITA_PREVIOUS_KEY))
    .run();
  setKavitaConnection(snapshot);
  return c.json({ restored: true, baseUrl: snapshot.baseUrl });
});

api.get("/kavita/libraries", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  try {
    const libs = await client.getLibraries();
    rememberDuplicateLibraryRoots(libs);
    // Library pickers only need names and paths. Per-library series counts used to
    // download every series of every library on each request; the series list
    // endpoint below loads one library when it is actually opened.
    return c.json(libs);
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/** Stable until a successful sync, then changes so browsers decode the new cover. */
api.get("/kavita/libraries/:id/series", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  try {
    const libraryId = intParam(c.req.param("id"));
    if (libraryId === null) return c.json({ error: "Invalid library id" }, 400);
    return await librarySeriesListingResponse(
      `${kavitaConnectionKey(getKavitaConnection().baseUrl)}\0${libraryId}`,
      {
        acceptEncoding: c.req.header("Accept-Encoding"),
        ifNoneMatch: c.req.header("If-None-Match"),
      },
      () => buildLibrarySeriesListing(client, libraryId)
    );
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/** One library's series as the Libraries shelf shows them, with match state and search metadata. */
async function buildLibrarySeriesListing(
  client: KavitaClient,
  libraryId: number
): Promise<BuiltListing> {
  const series = await client.getSeries(libraryId);
  const seriesIds = series.map((s) => s.id);
  const db = getDb();
  const matchColumns = {
    rowId: schema.seriesMatches.id,
    kavitaSeriesId: schema.seriesMatches.kavitaSeriesId,
    status: schema.seriesMatches.status,
    providerId: schema.seriesMatches.providerId,
    providerSeriesId: schema.seriesMatches.providerSeriesId,
    matchScore: schema.seriesMatches.matchScore,
    confirmed: schema.seriesMatches.confirmed,
    lastSyncedAt: schema.seriesMatches.lastSyncedAt,
    errorMessage: schema.seriesMatches.errorMessage,
  };
  const selectMatches = (ids: number[]) =>
    db
      .select(matchColumns)
      .from(schema.seriesMatches)
      .where(inArray(schema.seriesMatches.kavitaSeriesId, ids))
      .all();
  const byId = new Map<
    number,
    {
      row: ReturnType<typeof selectMatches>[number];
      meta: { artists: string[]; tags: string[] };
    }
  >();
  const misses: { seriesId: number; stamp: string }[] = [];
  for (let i = 0; i < seriesIds.length; i += 400) {
    for (const row of selectMatches(seriesIds.slice(i, i + 400))) {
      const stamp = `${row.rowId}:${row.lastSyncedAt ?? ""}`;
      const cached = matchMetaCache.get(row.kavitaSeriesId);
      if (cached?.stamp === stamp) {
        rememberMatchMeta(row.kavitaSeriesId, cached);
        byId.set(row.kavitaSeriesId, { row, meta: cached });
      } else {
        byId.set(row.kavitaSeriesId, {
          row,
          meta: { artists: [], tags: [] },
        });
        misses.push({ seriesId: row.kavitaSeriesId, stamp });
      }
    }
  }
  // Only changed or unseen rows load their metadata blob (same synchronous read, so no write can interleave).
  for (let i = 0; i < misses.length; i += 400) {
    const batch = misses.slice(i, i + 400);
    const blobs = new Map(
      db
        .select({
          kavitaSeriesId: schema.seriesMatches.kavitaSeriesId,
          metadataJson: schema.seriesMatches.metadataJson,
        })
        .from(schema.seriesMatches)
        .where(
          inArray(
            schema.seriesMatches.kavitaSeriesId,
            batch.map((miss) => miss.seriesId)
          )
        )
        .all()
        .map((row) => [row.kavitaSeriesId, row.metadataJson])
    );
    for (const { seriesId, stamp } of batch) {
      const meta = parseMatchMeta(blobs.get(seriesId) ?? null);
      rememberMatchMeta(seriesId, { stamp, ...meta });
      const entry = byId.get(seriesId);
      if (entry) entry.meta = meta;
    }
  }
  // Series without match-derived artists fall back to Kavita's own people
  // (pencillers/inkers/writers), so unmatched entries can also be searched by artist.
  // Read tags for every series, sharing the existing bounded metadata/artist
  // cache. Live Kavita tags take precedence over older provider match data.
  const searchMetadata = await kavitaSeriesSearchMetadata(client, seriesIds);
  const json = JSON.stringify(
    series.map((s) => {
      const match = byId.get(s.id);
      const m = match?.row;
      const liveMeta = searchMetadata.get(s.id);
      const matchArtists = match?.meta.artists ?? [];
      return {
        id: s.id,
        name: s.name,
        dateAdded: s.created ?? null,
        slug: s.slug,
        bookCount: s.bookCount,
        pageCount: s.pages ?? null,
        cover: s.cover ? kavitaCoverUrl(s.id, s.cover, m?.lastSyncedAt) : null,
        status: m?.status ?? "unmatched",
        providerId: m?.providerId ?? null,
        providerSeriesId: m?.providerSeriesId ?? null,
        matchScore: m?.matchScore ?? null,
        confirmed: m?.confirmed ?? false,
        lastSyncedAt: m?.lastSyncedAt ?? null,
        errorMessage: m?.errorMessage ?? null,
        artists:
          matchArtists.length > 0 ? matchArtists : (liveMeta?.artists ?? []),
        tags: liveMeta?.tags ?? match?.meta.tags ?? [],
      };
    })
  );
  return {
    json,
    seriesIds,
    // Tags Kavita could not read fall back to the match row; keeping that
    // listing would hold back the retry the next request makes.
    complete: seriesIds.every((id) => searchMetadata.get(id)?.tags !== null),
  };
}

api.get("/kavita/series/:id/cover", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  try {
    const seriesId = intParam(c.req.param("id"));
    if (seriesId === null) return c.json({ error: "Invalid series id" }, 400);
    const connKey = kavitaConnectionKey(getKavitaConnection().baseUrl);
    const cacheKey = `${connKey}\0${seriesId}\0${c.req.query("v") ?? ""}`;
    let entry = getSeriesCoverEntry(cacheKey);
    if (!entry) {
      let pending = seriesCoverInflight.get(cacheKey);
      if (!pending) {
        pending = client
          .getSeriesCover(seriesId)
          .then((cover) => {
            const etag = `W/"${cover.data.length.toString(36)}-${createHash("sha1").update(cover.data).digest("base64url").slice(0, 22)}"`;
            const built: CachedSeriesCover = {
              seriesId,
              data: cover.data,
              contentType: cover.contentType,
              etag,
            };
            if (seriesCoverInflight.get(cacheKey) === pending)
              setSeriesCoverEntry(cacheKey, built);
            return built;
          })
          .finally(() => {
            if (seriesCoverInflight.get(cacheKey) === pending)
              seriesCoverInflight.delete(cacheKey);
          });
        seriesCoverInflight.set(cacheKey, pending);
      }
      entry = await pending;
    }
    const versioned = Boolean(c.req.query("v"));
    const cacheControl = versioned
      ? "private, max-age=86400"
      : "private, no-cache";
    if (etagMatches(c.req.header("If-None-Match"), entry.etag)) {
      return new Response(null, {
        status: 304,
        headers: { "Cache-Control": cacheControl, ETag: entry.etag },
      });
    }
    const buffer = entry.data.buffer;
    const bytes =
      buffer instanceof ArrayBuffer
        ? new Uint8Array(buffer, entry.data.byteOffset, entry.data.byteLength)
        : Uint8Array.from(entry.data);
    return c.body(bytes, 200, {
      "Content-Type": entry.contentType,
      "Cache-Control": cacheControl,
      ETag: entry.etag,
    });
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/** One Kavita volume's current cover, for the review dialog's volume-cover comparison. */
api.get("/kavita/volumes/:id/cover", async (c) => {
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  const volumeId = intParam(c.req.param("id"));
  if (volumeId === null) return c.json({ error: "Invalid volume id" }, 400);
  try {
    const connKey = kavitaConnectionKey(getKavitaConnection().baseUrl);
    const version = c.req.query("v") ?? "";
    const cacheKey = `${connKey}\0${volumeId}\0${version}`;
    let entry: CachedVolumeCover | null | undefined =
      getVolumeCoverEntry(cacheKey);
    if (!entry) {
      let pending = volumeCoverInflight.get(cacheKey);
      if (!pending) {
        pending = client
          .getVolumeCoverForHistory(volumeId)
          .then((cover) => {
            if (!cover) return null;
            const etag = `W/"${cover.data.length.toString(36)}-${createHash("sha1").update(cover.data).digest("base64url").slice(0, 22)}"`;
            const built: CachedVolumeCover = {
              volumeId,
              data: cover.data,
              contentType: cover.contentType,
              etag,
            };
            setVolumeCoverEntry(cacheKey, built);
            return built;
          })
          .finally(() => {
            if (volumeCoverInflight.get(cacheKey) === pending)
              volumeCoverInflight.delete(cacheKey);
          });
        volumeCoverInflight.set(cacheKey, pending);
      }
      entry = await pending;
    }
    if (!entry) return c.json({ error: "Volume has no cover" }, 404);
    const cacheControl = version
      ? "private, max-age=86400"
      : "private, no-cache";
    if (etagMatches(c.req.header("If-None-Match"), entry.etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": cacheControl,
          ETag: entry.etag,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        },
      });
    }
    const buffer = entry.data.buffer;
    const bytes =
      buffer instanceof ArrayBuffer
        ? new Uint8Array(buffer, entry.data.byteOffset, entry.data.byteLength)
        : Uint8Array.from(entry.data);
    return c.body(bytes, 200, {
      "Content-Type": entry.contentType,
      "Cache-Control": cacheControl,
      ETag: entry.etag,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

// ---------------- Series detail / identify / apply ----------------

/** Matched series whose confidence is below the review threshold (local DB only). */
