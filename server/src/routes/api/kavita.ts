import type {
  KavitaLibrary as LibraryReply,
  KavitaStatus,
  RestoreConnectionReply,
  SaveConnectionReply,
  SeriesRow,
  TestConnectionReply,
} from "../../contracts/replies.js";
import { rememberDuplicateLibraryRoots } from "../../services/galleryDuplicates.js";
import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { inArray } from "drizzle-orm";
import { libraryMutations } from "../../lib/mutations.js";
import { isRecord } from "../../contracts/guards.js";
import { readJsonObject } from "../../lib/requestBody.js";
import { jobQueue } from "../../jobs/queue.js";
import { downloadQueue } from "../../downloader/engine.js";
import { kavitaConnectionKey } from "../../services/kavitaState.js";
import { getDb, schema } from "../../db/index.js";
import {
  deleteStoredValue,
  readStoredValue,
  writeStoredValue,
} from "../../db/keyValue.js";
import { KavitaClient } from "../../kavita/client.js";
import {
  getKavitaConnection,
  onSettingChange,
  rememberKavitaInstallId,
  setKavitaConnection,
  type KavitaConnection,
} from "../../services/settings.js";
import {
  listingMatchMetadata,
  matchColumns,
} from "../../services/listingMatches.js";
import { kavitaSeriesSearchMetadata } from "../../services/seriesArtists.js";
import {
  seriesCoverCache,
  seriesCoverInflight,
  volumeCoverCache,
  volumeCoverInflight,
  type CachedCover,
} from "../../services/seriesCoverCache.js";

import type { BoundedTtlCache } from "../../lib/boundedTtlCache.js";
import { errMsg } from "../../lib/errors.js";
import { etagMatches, toUint8Array } from "../../lib/httpCompress.js";
import {
  librarySeriesListingResponse,
  type BuiltListing,
} from "../../services/librarySeriesListings.js";
import {
  connectedClient,
  intParam,
  kavitaCoverUrl,
  upstreamFailure,
} from "./helpers.js";
export const api = new Hono();

/**
 * The connection indicator polls /kavita/status from every open tab, so the last
 * connection test (errors included) is reused for 30 seconds and concurrent polls
 * share one in-flight test. A connection is tested just before it is saved and
 * that test replaces the cached one, so the indicator shows the saved connection's
 * real state without a second outbound test.
 */
const KAVITA_STATUS_TTL_MS = 30_000;
type KavitaStatusTest = {
  version: string | null;
  error: string | null;
  /** The ID the server reported, even when the test failed after that. */
  installId?: string;
};
let kavitaStatusTest: {
  result: Promise<KavitaStatusTest>;
  settledAt: number | null;
} | null = null;

async function runKavitaStatusTest(
  baseUrl: string,
  apiKey: string
): Promise<KavitaStatusTest> {
  const client = new KavitaClient(baseUrl, apiKey);
  try {
    const { version } = await client.testConnection();
    return { version, error: null, installId: client.installId };
  } catch (e) {
    return { version: null, error: errMsg(e), installId: client.installId };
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
  kavitaStatusTest = null;
});

/** Snapshot of the connection that was replaced by a save whose test failed. */
const KAVITA_PREVIOUS_KEY = "kavita-previous";
const SERVER_SWITCH_BUSY =
  "Finish or cancel active library jobs and downloads before changing Kavita servers.";

/** Switching servers mid-run would point in-flight jobs at another library. */
function serverSwitchBlocked(nextBaseUrl: string, installId?: string): boolean {
  const current = getKavitaConnection();
  return (
    (kavitaConnectionKey(nextBaseUrl) !==
      kavitaConnectionKey(current.baseUrl) ||
      Boolean(
        installId && current.installId && installId !== current.installId
      )) &&
    (libraryMutations.isBusy("*") ||
      downloadQueue.activeCount() > 0 ||
      jobQueue.active().some((job) => job.type !== "check-watched-searches"))
  );
}
api.on(["GET", "POST"], "/kavita/status", async (c) => {
  const conn = getKavitaConnection();
  // The API key itself is never returned; the UI only needs to know it exists.
  if (!conn.baseUrl || !conn.apiKey)
    return c.json<KavitaStatus>({
      configured: false,
      baseUrl: conn.baseUrl,
      hasApiKey: Boolean(conn.apiKey),
    });
  const { version, error, installId } = await testKavitaStatus(
    conn.baseUrl,
    conn.apiKey
  );
  if (c.req.method === "POST") rememberKavitaInstallId(conn.baseUrl, installId);
  return c.json<KavitaStatus>({
    configured: true,
    baseUrl: conn.baseUrl,
    hasApiKey: true,
    version,
    error,
  });
});

/**
 * The key to use for a submitted connection: a blank one means the stored key,
 * which only ever goes to the address it was saved for ("" when it can't be used).
 */
function keyForAddress(baseUrl: string, submittedKey?: string): string {
  const saved = getKavitaConnection();
  return (
    submittedKey?.trim() ||
    (kavitaConnectionKey(baseUrl) === kavitaConnectionKey(saved.baseUrl)
      ? saved.apiKey
      : "")
  );
}

/** Tests candidate values without persisting them, so a working connection is never replaced by a failed guess. */
api.post("/kavita/connection/test", async (c) => {
  const body = await readJsonObject(c);
  const submittedUrl = body?.baseUrl;
  const submittedKey = body?.apiKey;
  if (submittedUrl !== undefined && typeof submittedUrl !== "string")
    return c.json({ error: "baseUrl must be a string" }, 400);
  if (submittedKey !== undefined && typeof submittedKey !== "string")
    return c.json({ error: "apiKey must be a string" }, 400);
  const baseUrl = submittedUrl?.trim() || getKavitaConnection().baseUrl;
  if (!baseUrl)
    return c.json<TestConnectionReply>({
      connected: false,
      test: "Enter a server address first.",
    });
  const apiKey = keyForAddress(baseUrl, submittedKey);
  if (!apiKey)
    return c.json<TestConnectionReply>({
      connected: false,
      test: "Enter an Auth Key for this server address.",
    });
  try {
    const info = await new KavitaClient(baseUrl, apiKey).testConnection();
    return c.json<TestConnectionReply>({
      connected: true,
      test: `Connected (Kavita ${info.version})`,
    });
  } catch (e) {
    return c.json<TestConnectionReply>({ connected: false, test: errMsg(e) });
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
  const answer = body?.sameServer;
  if (answer !== undefined && typeof answer !== "boolean")
    return c.json({ error: "sameServer must be true or false" }, 400);
  // Checked before the connection test below, which sends the key to baseUrl.
  const apiKey = keyForAddress(baseUrl, submittedKey);
  if (!apiKey)
    return c.json(
      {
        error:
          "Enter the Auth Key for this server address. A saved key is only sent to the address it was saved for.",
      },
      400
    );
  if (serverSwitchBlocked(baseUrl))
    return c.json({ error: SERVER_SWITCH_BUSY }, 409);
  // Tested before saving: the ID the server reports decides whether the
  // connected server's records move to the new address.
  const tested = await runKavitaStatusTest(baseUrl, apiKey);
  // A Task may have started, or another save finished, while Kavita answered.
  if (serverSwitchBlocked(baseUrl, tested.installId))
    return c.json({ error: SERVER_SWITCH_BUSY }, 409);
  const previous = getKavitaConnection();
  const { version, error, installId } = tested;
  const connected = error === null;
  // Only when an ID is missing on either side does the user have to say
  // whether this is the same server; two known IDs settle it.
  const unknownServer =
    previous.baseUrl !== "" &&
    kavitaConnectionKey(previous.baseUrl) !== kavitaConnectionKey(baseUrl) &&
    (!installId || !previous.installId);
  if (unknownServer && answer === undefined)
    return c.json<SaveConnectionReply>({
      saved: false,
      askSameServer: true,
      connected,
      // Tabs opened before this question existed show this as the save's error.
      test: "H-Tosho can't tell whether this is the same Kavita server. Reload the page and save again to answer.",
      canRestore: false,
      version,
      error,
      previousBaseUrl: previous.baseUrl,
    });
  const recordsMoved = setKavitaConnection(
    {
      baseUrl,
      apiKey,
      // The same server keeps the ID it reported at its old address.
      installId: installId ?? (answer ? previous.installId : undefined),
    },
    unknownServer ? answer : undefined
  );
  // The save's test becomes the cached status, so the next status poll reuses it.
  kavitaStatusTest = {
    result: Promise.resolve(tested),
    settledAt: Date.now(),
  };
  const test = connected
    ? `Connected (Kavita ${version})`
    : "Saved, but connection test failed: " + error;
  // A failed test keeps the previous connection restorable; the key never leaves the server.
  const canRestore = !connected && Boolean(previous.baseUrl && previous.apiKey);
  if (canRestore) {
    writeStoredValue(
      KAVITA_PREVIOUS_KEY,
      JSON.stringify({
        baseUrl: previous.baseUrl,
        apiKey: previous.apiKey,
        installId: previous.installId,
        recordsMoved,
      })
    );
  } else deleteStoredValue(KAVITA_PREVIOUS_KEY);
  return c.json<SaveConnectionReply>({
    saved: true,
    connected,
    test,
    canRestore,
    version,
    error,
    // The new address is the same Kavita installation, so its records were kept.
    recordsMoved,
    installationChanged: Boolean(
      previous.installId && installId && previous.installId !== installId
    ),
    // The address this save replaced, so the client can tell a new server from a new key.
    previousBaseUrl: previous.baseUrl,
  });
});

api.post("/kavita/connection/restore", (c) => {
  const stored = readStoredValue(KAVITA_PREVIOUS_KEY);
  if (!stored)
    return c.json({ error: "No previous connection to restore." }, 409);
  let snapshot: KavitaConnection | null = null;
  let recordsMoved = false;
  try {
    const parsed: unknown = JSON.parse(stored);
    if (
      isRecord(parsed) &&
      typeof parsed.baseUrl === "string" &&
      parsed.baseUrl &&
      typeof parsed.apiKey === "string" &&
      parsed.apiKey
    ) {
      snapshot = {
        baseUrl: parsed.baseUrl,
        apiKey: parsed.apiKey,
        ...(typeof parsed.installId === "string"
          ? { installId: parsed.installId }
          : {}),
      };
      recordsMoved = parsed.recordsMoved === true;
    }
  } catch {
    /* handled below */
  }
  if (!snapshot) {
    deleteStoredValue(KAVITA_PREVIOUS_KEY);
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
  if (serverSwitchBlocked(snapshot.baseUrl, snapshot.installId))
    return c.json({ error: SERVER_SWITCH_BUSY }, 409);
  deleteStoredValue(KAVITA_PREVIOUS_KEY);
  // Undo what the save did: records it moved come back, others were left there.
  setKavitaConnection(snapshot, recordsMoved);
  return c.json<RestoreConnectionReply>({
    restored: true,
    baseUrl: snapshot.baseUrl,
  });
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
    return c.json<LibraryReply[]>(libs);
  } catch (e) {
    return upstreamFailure(c, e);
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
    return upstreamFailure(c, e);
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
  const selectMatches = (ids: number[]) =>
    db
      .select(matchColumns)
      .from(schema.seriesMatches)
      .where(inArray(schema.seriesMatches.kavitaSeriesId, ids))
      .all();
  const byId = new Map<number, ReturnType<typeof selectMatches>[number]>();
  for (let i = 0; i < seriesIds.length; i += 400) {
    for (const row of selectMatches(seriesIds.slice(i, i + 400)))
      byId.set(row.kavitaSeriesId, row);
  }
  const metadata = listingMatchMetadata([...byId.keys()]);
  // Series without match-derived artists fall back to Kavita's own people
  // (pencillers/inkers/writers), so unmatched entries can also be searched by artist.
  // Read tags for every series, sharing the existing bounded metadata/artist
  // cache. Live Kavita tags take precedence over older provider match data.
  const searchMetadata = await kavitaSeriesSearchMetadata(client, seriesIds);
  const json = JSON.stringify(
    series.map((s): SeriesRow => {
      const m = byId.get(s.id);
      const meta = metadata.get(s.id);
      const liveMeta = searchMetadata.get(s.id);
      const matchArtists = meta?.artists ?? [];
      return {
        id: s.id,
        name: s.name,
        dateAdded: s.created ?? null,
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
        tags: liveMeta?.tags ?? meta?.tags ?? [],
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

/** Answer with one cover of the connected Kavita, kept in memory; concurrent requests share one load. */
async function coverReply(
  c: Context,
  id: number,
  covers: {
    cache: BoundedTtlCache<CachedCover>;
    inflight: Map<string, Promise<CachedCover | null>>;
  },
  load: () => Promise<Omit<CachedCover, "id" | "etag"> | null>
) {
  const version = c.req.query("v") ?? "";
  const key = `${kavitaConnectionKey(getKavitaConnection().baseUrl)}\0${id}\0${version}`;
  let entry: CachedCover | null | undefined = covers.cache.get(key);
  if (!entry) {
    let pending = covers.inflight.get(key);
    if (!pending) {
      pending = load()
        .then((cover) => {
          if (!cover) return null;
          const etag = `W/"${cover.data.length.toString(36)}-${createHash("sha1").update(cover.data).digest("base64url").slice(0, 22)}"`;
          const built = { id, ...cover, etag };
          // A load that was cleared meanwhile may hold the old cover.
          if (covers.inflight.get(key) === pending)
            covers.cache.set(key, built);
          return built;
        })
        .finally(() => {
          if (covers.inflight.get(key) === pending) covers.inflight.delete(key);
        });
      covers.inflight.set(key, pending);
    }
    entry = await pending;
  }
  if (!entry) return c.json({ error: "Volume has no cover" }, 404);
  const headers = {
    "Cache-Control": version ? "private, max-age=86400" : "private, no-cache",
    ETag: entry.etag,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  if (etagMatches(c.req.header("If-None-Match"), entry.etag))
    return c.body(null, 304, headers);
  return c.body(toUint8Array(entry.data), 200, {
    "Content-Type": entry.contentType,
    ...headers,
  });
}

const seriesCovers = {
  cache: seriesCoverCache,
  inflight: seriesCoverInflight,
};
const volumeCovers = {
  cache: volumeCoverCache,
  inflight: volumeCoverInflight,
};

for (const kind of ["series", "volumes"] as const)
  api.get(`/kavita/${kind}/:id/cover`, async (c) => {
    const client = connectedClient();
    if (!client) return c.json({ error: "Kavita not configured" }, 503);
    const id = intParam(c.req.param("id"));
    if (id === null)
      return c.json(
        { error: `Invalid ${kind === "series" ? kind : "volume"} id` },
        400
      );
    try {
      return kind === "series"
        ? await coverReply(c, id, seriesCovers, () => client.getSeriesCover(id))
        : await coverReply(c, id, volumeCovers, () =>
            client.getVolumeCover(id)
          );
    } catch (e) {
      return c.json({ error: errMsg(e) }, 502);
    }
  });

// ---------------- Series detail / identify / apply ----------------

/** Matched series whose confidence is below the review threshold (local DB only). */
