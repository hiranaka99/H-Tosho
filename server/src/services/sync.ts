import { upsertMatch, recordHistory } from "./matchRecords.js";
import { getFieldPolicy } from "./fieldPolicies.js";
import { protectedMerge } from "../merge/index.js";
import {
  withMetadataHistory,
  describeMetadataPatch,
  type MetadataJournal,
} from "./metadataHistory.js";
import {
  PUBLICATION_STATUS,
  releaseYear,
  mergeTagLists,
  selectMetadataFields,
  EXCLUDABLE_FIELDS,
  type ProtectedField,
  type SyncField,
} from "../contracts/metadata.js";
export { mergeTagLists } from "../contracts/metadata.js";
import { eq } from "drizzle-orm";
import path from "node:path";
import { getDb, schema } from "../db/index.js";
import { KavitaClient } from "../kavita/client.js";
import type { SeriesMetadata, VolumeCover } from "../providers/types.js";
import type {
  KavitaLibrary,
  KavitaVolume,
  KavitaSeries,
  KavitaSeriesMetadataDto,
  SeriesMetadataPayload,
} from "../kavita/types.js";
import { fetchProviderMetadata } from "../match/autoMatcher.js";
import {
  listCbzFilesAsync,
  resolveSeriesHostDirAsync,
  setSeriesTitleInCbzFiles,
} from "../lib/cbz.js";
import { mapLimit } from "../lib/http.js";
import { invalidateSeriesArtists } from "./seriesArtists.js";
import { getCredentialMap, getDownloaderSettings } from "./settings.js";
import { JobCancelled } from "../jobs/queue.js";
import { readField } from "../contracts/guards.js";
import {
  choosesPlainTitle,
  resolveAppliedTitle,
  seriesTitleChoices,
} from "./titleChoices.js";
import {
  plainTitleChosen,
  rememberPlainTitleChoice,
} from "./titlePreferences.js";

/** Fields H-Tosho can push to a Kavita series. */
export interface ApplyResult {
  seriesId: number;
  pushed: string[];
  coverUpdated: boolean;
  /** Number of volume covers successfully pushed. */
  volumeCoversUpdated: number;
  volumeCoverIds: number[];
  errors: string[];
  /** Non-fatal notes, e.g. fields the server accepted but did not apply. */
  warnings: string[];
}

/** A provider volume cover paired with the Kavita volume it maps onto. */
export interface VolumeCoverAssignment {
  /** Kavita volume id to upload to. */
  volumeId: number;
  /** Matched volume number. */
  number: number;
  /** Provider CDN URL to download from. */
  url: string;
}

/** Map a unified SeriesMetadata onto a Kavita series metadata payload. */
export function buildSeriesPayload(
  meta: SeriesMetadata
): SeriesMetadataPayload {
  const payload: SeriesMetadataPayload = {};
  if (meta.title) payload.name = meta.title;
  // An empty string is meaningful: the provider's description was tag blocks
  // only, so any stale summary (e.g. an old raw tag table) must be cleared.
  if (meta.summary !== undefined) payload.summary = meta.summary;
  if (meta.genres.length) payload.genres = meta.genres;
  if (meta.tags.length) payload.tags = meta.tags;
  if (meta.writers.length) payload.writers = meta.writers;
  if (meta.artists.length) payload.artists = meta.artists;
  const year = releaseYear(meta);
  if (year !== undefined) payload.releaseYear = year;
  if (meta.language) payload.language = meta.language;
  if (meta.status && PUBLICATION_STATUS[meta.status] !== undefined) {
    payload.publicationStatus = PUBLICATION_STATUS[meta.status];
  }
  if (meta.url) payload.webLinks = meta.url;
  return payload;
}
/**
 * Apply matched metadata to a Kavita series:
 * 1. Read/merge/write identity and metadata fields
 * 2. Stage, apply, and lock the cover image (if enabled + available)
 * 3. Push and lock per-volume covers on matching Kavita volumes (if enabled + available)
 * 4. Record sync history + fire notifications
 */
export async function applyToKavita(
  client: KavitaClient,
  seriesId: number,
  meta: SeriesMetadata,
  opts: {
    /** Provider cover URL. Kavita is asked to fetch it server-side first; falls back to a local download + base64 apply. */
    coverUrl?: string;
    /** Pre-downloaded cover image. Optional; used as fallback and by callers that only have bytes. */
    cover?: Buffer | null;
    volumeCovers?: VolumeCover[];
    title: string;
    /** Fields the user deselected in the identify dialog (EXCLUDABLE_FIELDS keys). */
    excludedFields?: string[];
    /** CBZ chapters whose ComicInfo.Series the caller rewrote to the applied title. */
    titleFiles?: number;
    journal?: MetadataJournal;
    /** Protected fields the caller already read under its series mutation boundary. */
    protectedFields?: readonly string[];
    /** Current Kavita metadata already captured for this operation (skips redundant GET /Series/metadata). */
    currentMetadata?: KavitaSeriesMetadataDto;
  }
): Promise<ApplyResult> {
  const errors: string[] = [];
  const pushed: string[] = [];
  const warnings: string[] = [];
  let coverUpdated = false;
  let volumeCoversUpdated = 0;
  let volumeCoverIds: number[] = [];

  const protectedFields =
    opts.protectedFields ?? getFieldPolicy(seriesId).lockedFields;
  const payload = selectMetadataFields(buildSeriesPayload(meta), [
    ...(opts.excludedFields ?? []),
    ...protectedFields,
  ]);
  // Merge provider tags with the series' existing Kavita tags instead of
  // replacing them (Kavita's metadata update is a full-field write).
  let currentMetadata: KavitaSeriesMetadataDto | undefined =
    opts.currentMetadata ?? opts.journal?.beforeMetadata;
  if (payload.tags) {
    try {
      if (!currentMetadata || currentMetadata.seriesId !== seriesId) {
        currentMetadata = await client.getSeriesMetadata(seriesId);
      }
      payload.tags = mergeTagLists(
        (currentMetadata.tags ?? [])
          .map((t) => t.title)
          .filter((t): t is string => Boolean(t)),
        payload.tags
      );
    } catch {
      /* series without a metadata row yet — push provider tags as-is */
    }
  }
  const fields = Object.keys(payload).filter(
    (k) => readField(payload, k) !== undefined
  );
  if (fields.length) {
    try {
      await client.updateSeriesMetadata(seriesId, payload, {
        metadata: currentMetadata,
      });
      pushed.push(...fields);
    } catch (err) {
      errors.push(
        `metadata: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // Recent Kavita builds apply /Series/update renames (verified on 0.9.1), but
  // older ones silently ignore the name change — verify the write landed so
  // sync history never claims a rename that didn't happen.
  if (payload.name !== undefined) {
    try {
      const current = await client.getSeriesById(seriesId);
      if ((current.name ?? "").trim() !== payload.name.trim()) {
        const i = pushed.indexOf("name");
        if (i !== -1) pushed.splice(i, 1);
        warnings.push(
          `Kavita did not apply the series rename — it still shows "${current.name ?? "?"}"; retry the sync`
        );
      }
    } catch (err) {
      const i = pushed.indexOf("name");
      if (i !== -1) pushed.splice(i, 1);
      warnings.push(
        `Could not verify the title in Kavita: ${err instanceof Error ? err.message : String(err)}. Check the series title before retrying.`
      );
    }
  }

  const coverImage = opts.cover;
  if (
    !protectedFields.includes("cover") &&
    (opts.coverUrl || coverImage?.length)
  ) {
    try {
      // Both URL-path writes re-capture immediately before uploading, so only
      // the inline-buffer write needs its own capture here.
      if (opts.coverUrl) {
        await applyCover(
          client,
          opts.coverUrl,
          (url) =>
            client.updateSeriesCoverFromUrl(seriesId, url, true, async () => {
              await opts.journal?.captureSeriesCover();
              opts.journal?.beginCoverWrite({ kind: "series" }, true);
            }),
          async (image) => {
            await opts.journal?.captureSeriesCover();
            opts.journal?.beginCoverWrite({ kind: "series" }, true);
            await client.updateSeriesCover(seriesId, image, true);
          },
          opts.cover
        );
      } else if (coverImage) {
        await opts.journal?.captureSeriesCover();
        opts.journal?.beginCoverWrite({ kind: "series" }, true);
        await client.updateSeriesCover(seriesId, coverImage, true);
      }
      opts.journal?.acknowledgeCoverWrite({ kind: "series" });
      coverUpdated = true;
      pushed.push("cover");
    } catch (err) {
      errors.push(`cover: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!protectedFields.includes("cover") && opts.volumeCovers?.length) {
    const volResult = await applyVolumeCovers(
      client,
      seriesId,
      opts.volumeCovers,
      opts.journal
    );
    volumeCoversUpdated = volResult.updated;
    volumeCoverIds = volResult.volumeIds;
    errors.push(...volResult.errors);
    if (volResult.updated > 0) pushed.push(`volumeCovers:${volResult.updated}`);
  }

  invalidateSeriesArtists(seriesId);
  return {
    seriesId,
    pushed,
    coverUpdated,
    volumeCoversUpdated,
    volumeCoverIds,
    errors,
    warnings,
  };
}

/**
 * Download a cover from a provider URL, returning null on failure.
 */
async function fetchCover(
  client: KavitaClient,
  url?: string
): Promise<Buffer | null> {
  if (!url) return null;
  try {
    const buf = await client.downloadImage(url);
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Push one cover image onto Kavita, preferring a Kavita-side fetch
 * (upload-by-url): Kavita downloads the image from its own network, which
 * works for provider CDNs that block H-Tosho's host. The fallback to a local
 * download + base64 apply must stay: some provider CDNs require a Referer
 * header Kavita cannot send, so only H-Tosho's own fetch can retrieve them.
 * `localImage` (an already-downloaded buffer) short-circuits that re-download.
 */
async function applyCover(
  client: KavitaClient,
  url: string,
  applyFromUrl: (url: string) => Promise<void>,
  applyBuffer: (image: Buffer) => Promise<void>,
  localImage?: Buffer | null
): Promise<void> {
  try {
    await applyFromUrl(url);
    return;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const image =
      localImage && localImage.length > 0
        ? localImage
        : await fetchCover(client, url);
    if (!image) {
      throw new Error(
        `cover fetch by Kavita failed (${reason}) and local download failed`,
        { cause: err }
      );
    }
    await applyBuffer(image);
  }
}
/**
 * Download, push, and lock per-volume covers onto matching Kavita volumes.
 * Failures are reported per volume (never aborting the remaining ones); a
 * missing or unmatched volume simply goes without a cover.
 */
export async function applyVolumeCovers(
  client: KavitaClient,
  seriesId: number,
  covers: VolumeCover[],
  journal?: MetadataJournal
): Promise<{ updated: number; errors: string[]; volumeIds: number[] }> {
  let volumes: KavitaVolume[];
  try {
    volumes = await client.getVolumes(seriesId);
  } catch (err) {
    return {
      updated: 0,
      errors: [`volumes: ${err instanceof Error ? err.message : String(err)}`],
      volumeIds: [],
    };
  }
  // Up to three covers in flight; each apply is up to two network ops and
  // failures are collected per volume without aborting the rest. mapLimit
  // keeps the final error list in volume order.
  const results = await mapLimit(
    matchVolumeCovers(volumes, covers),
    3,
    async (assignment) => {
      try {
        // Each write path captures immediately before its upload; an extra
        // capture ahead of the Kavita-side staging fetch would repeat the whole observation.
        await applyCover(
          client,
          assignment.url,
          (url) =>
            client.updateVolumeCoverFromUrl(
              assignment.volumeId,
              url,
              true,
              async () => {
                await journal?.captureVolumeCover(assignment.volumeId);
                journal?.beginCoverWrite(
                  { kind: "volume", volumeId: assignment.volumeId },
                  true
                );
              }
            ),
          async (image) => {
            await journal?.captureVolumeCover(assignment.volumeId);
            journal?.beginCoverWrite(
              { kind: "volume", volumeId: assignment.volumeId },
              true
            );
            await client.updateVolumeCover(assignment.volumeId, image, true);
          }
        );
        journal?.acknowledgeCoverWrite({
          kind: "volume",
          volumeId: assignment.volumeId,
        });
        return assignment.volumeId;
      } catch (err) {
        return `vol ${assignment.number}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  );
  const errors = results.filter(
    (error): error is string => typeof error === "string"
  );
  return {
    updated: results.length - errors.length,
    errors,
    volumeIds: results.filter((id): id is number => typeof id === "number"),
  };
}

/**
 * Pair provider volume covers with Kavita volumes by volume number. Kavita's
 * `minNumber` is the volume number; entries without a usable number are
 * skipped. Each Kavita volume and each provider cover is used at most once.
 */
export function matchVolumeCovers(
  volumes: KavitaVolume[],
  covers: VolumeCover[]
): VolumeCoverAssignment[] {
  const out: VolumeCoverAssignment[] = [];
  const used = new Set<number>();
  for (const cover of covers) {
    const vol = volumes.find(
      (v) =>
        !used.has(v.id) &&
        v.number !== undefined &&
        Number.isFinite(v.number) &&
        v.number === cover.number
    );
    if (!vol) continue;
    used.add(vol.id);
    out.push({ volumeId: vol.id, number: cover.number, url: cover.url });
  }
  return out;
}

/**
 * A sync job renames many series with one client; their library roots do not
 * change from series to series. Short-lived and per client, failures uncached.
 */
const LIBRARY_CACHE_MS = 30_000;
const libraryCache = new WeakMap<
  KavitaClient,
  { at: number; libraries: Promise<KavitaLibrary[]> }
>();
function cachedLibraries(client: KavitaClient): Promise<KavitaLibrary[]> {
  const hit = libraryCache.get(client);
  if (hit && Date.now() - hit.at < LIBRARY_CACHE_MS) return hit.libraries;
  const entry = { at: Date.now(), libraries: client.getLibraries() };
  libraryCache.set(client, entry);
  entry.libraries.catch(() => {
    if (libraryCache.get(client) === entry) libraryCache.delete(client);
  });
  return entry.libraries;
}

export interface ApplySeriesOptions {
  seriesId: number;
  jobId?: number;
  providerId: string;
  providerSeriesId: string;
  /** ComicInfo.Series value chosen in the identify dialog; must be one of the series' title choices. */
  selectedTitle?: string;
  excludedFields?: string[];
  /** Push the series cover + volume covers (default true). */
  cover?: boolean;
  /** Match score from the dialog's candidate; kept on the match row. */
  score?: number | null;
  /** Automatic matches retain existing approval only for the same identity. */
  confirm?: boolean;
  historyAction?: "matched" | "updated";
  /** Job cancellation probe. */
  isCancelled?: () => boolean;
  signal?: AbortSignal;
  /** Preserve the authoritative target before any title or file mutation. */
  onSeriesResolved?: (series: KavitaSeries) => void | Promise<void>;
}

export interface ApplySeriesResult {
  /** Name Kavita displays after this sync (notifications/history). */
  name: string;
  pushed: string[];
  errors: string[];
  warnings: string[];
  /** Protected Fields this apply would otherwise have written; informational, not a warning. */
  keptProtected: ProtectedField[];
  titleFilesUpdated: number;
  titleFilesVerified: number;
  coverUpdated: boolean;
  volumeCoversUpdated: number;
  meta: SeriesMetadata;
}

/**
 * The Protected Fields whose protection changed this apply's outcome: the
 * field was selected, the provider supplies a value for it, and (for the
 * title) it differs from the series' current Kavita name.
 */
function keptProtectedFields(
  protectedFields: readonly ProtectedField[],
  meta: SeriesMetadata,
  currentName: string,
  opts: { excludedFields?: readonly string[]; cover?: boolean }
): ProtectedField[] {
  const payload = buildSeriesPayload(meta);
  return protectedFields.filter((field) => {
    if (opts.excludedFields?.includes(field)) return false;
    if (field === "cover")
      return (
        opts.cover !== false &&
        Boolean(meta.coverUrl || meta.volumeCovers?.length)
      );
    if (field === "title") {
      const title = meta.title.trim();
      return Boolean(title) && title !== currentName.trim();
    }
    return payload[EXCLUDABLE_FIELDS[field as SyncField]] !== undefined;
  });
}

/**
 * Apply a user-selected candidate to one Kavita series — the full flow behind
 * the identify dialog's "Apply & Sync": fetch provider metadata, rewrite
 * ComicInfo.Series in every chapter when the title is selected (the files must
 * agree with the record or Kavita's next scan would split the folder), rename
 * the record through /Series/update, push the remaining metadata + covers,
 * and update the local match row. Runs as a background job:
 * the CBZ rewrites touch every chapter of the series, far longer than any HTTP
 * gateway tolerates on a held-open request (that is what used to surface as
 * "HTTP 504").
 */
export async function applySeriesMatch(
  client: KavitaClient,
  opts: ApplySeriesOptions
): Promise<ApplySeriesResult> {
  const seriesId = opts.seriesId;
  if (opts.signal?.aborted || opts.isCancelled?.())
    throw opts.signal?.reason ?? new JobCancelled();
  const series = await client.getSeriesById(seriesId);
  await opts.onSeriesResolved?.(series);
  const { credentials } = getCredentialMap();
  const meta = await fetchProviderMetadata(
    opts.providerId,
    opts.providerSeriesId,
    credentials,
    opts.signal
  );
  return applyResolvedSeriesMatch(client, opts, meta, series);
}

/** Every matching path applies the same archive/title and metadata policy. */
export async function applyResolvedSeriesMatch(
  client: KavitaClient,
  opts: ApplySeriesOptions,
  meta: SeriesMetadata,
  resolvedSeries?: KavitaSeries
): Promise<ApplySeriesResult> {
  if (opts.signal?.aborted || opts.isCancelled?.())
    throw opts.signal?.reason ?? new JobCancelled();
  await protectedMerge.recoverSeriesWithinLock(opts.seriesId);
  const series = resolvedSeries ?? (await client.getSeriesById(opts.seriesId));
  // The one selected-title check: the title must be one of this series' title
  // choices; without a selection the default choice is written (labelled
  // unless the curator last chose the plain title).
  const titleChoices = seriesTitleChoices({
    currentTitle: series.name,
    meta,
    plainTitleChosen: plainTitleChosen(opts.seriesId),
  });
  const appliedMeta: SeriesMetadata = {
    ...meta,
    title: resolveAppliedTitle(titleChoices, opts.selectedTitle),
  };
  // Read once: the caller's series mutation boundary also serializes policy saves.
  const policy = getFieldPolicy(opts.seriesId);
  const desired = describeMetadataPatch(
    selectMetadataFields(buildSeriesPayload(appliedMeta), [
      ...(opts.excludedFields ?? []),
      ...policy.lockedFields,
    ])
  );
  const result = await withMetadataHistory(
    client,
    opts.seriesId,
    opts.confirm === false ? "automatic-sync" : "provider-apply",
    desired,
    (journal) =>
      applyResolvedSeriesMatchRecorded(
        client,
        opts,
        appliedMeta,
        series,
        journal,
        policy.lockedFields
      ),
    opts.jobId
  );
  // A title the curator selected and applied sets or clears the plain-title choice.
  const plain = choosesPlainTitle(titleChoices, appliedMeta.title);
  if (
    opts.selectedTitle?.trim() &&
    plain !== undefined &&
    !opts.excludedFields?.includes("title") &&
    !policy.lockedFields.includes("title")
  )
    rememberPlainTitleChoice(opts.seriesId, plain);
  return result;
}

async function applyResolvedSeriesMatchRecorded(
  client: KavitaClient,
  opts: ApplySeriesOptions,
  /** Provider metadata whose title is the resolved title choice. */
  meta: SeriesMetadata,
  series: KavitaSeries,
  journal: MetadataJournal,
  protectedFields: readonly ProtectedField[]
): Promise<ApplySeriesResult> {
  const seriesId = opts.seriesId;
  if (opts.signal?.aborted || opts.isCancelled?.())
    throw opts.signal?.reason ?? new JobCancelled();
  let titleFilesUpdated = 0;
  let titleFilesVerified = 0;
  // A checked TITLE means "make the series title this". The two halves should
  // agree: rewrite ComicInfo.Series in every locally accessible chapter, then
  // rename the Kavita record. If Kavita's files are not mounted into H-Tosho,
  // skip only the rename rather than failing the entire metadata/cover match;
  // renaming Kavita alone would let its next scan split the series.
  const excludedFields = [
    ...new Set([...(opts.excludedFields ?? []), ...protectedFields]),
  ];
  const keptProtected = keptProtectedFields(
    protectedFields,
    meta,
    series.name,
    opts
  );
  const preflightWarnings: string[] = [];
  let seriesCoverReady = true;
  const coverCaptureErrors: string[] = [];
  if (
    opts.cover !== false &&
    !protectedFields.includes("cover") &&
    meta.coverUrl
  ) {
    try {
      await journal.captureSeriesCover();
    } catch (error) {
      seriesCoverReady = false;
      coverCaptureErrors.push(
        `cover: ${error instanceof Error ? error.message : "Could not retain the current series cover"}; series cover was skipped`
      );
    }
  }
  const newTitle = meta.title.trim();
  if (
    newTitle &&
    !excludedFields.includes("title") &&
    newTitle !== series.name.trim()
  ) {
    const libraries = await cachedLibraries(client);
    const library = libraries.find((entry) => entry.id === series.libraryId);
    const dl = getDownloaderSettings();
    const dir = await resolveSeriesHostDirAsync({
      libraryPath: library?.path,
      folderPath: series.folderPath,
      anchors: dl.downloadDirectory ? [path.resolve(dl.downloadDirectory)] : [],
      mappings: dl.libraryPathMappings,
    });
    const files = dir ? await listCbzFilesAsync(dir) : [];
    if (!dir || files.length === 0) {
      excludedFields.push("title");
      preflightWarnings.push(
        `Title was not changed because H-Tosho cannot access this series' CBZ files. Kavita folder: ${series.folderPath ?? "(not reported)"}. H-Tosho download directory: ${dl.downloadDirectory || "(not configured)"}. Mount the series' library folder into H-Tosho (or configure the shared download directory), then retry Apply & Sync. Other selected metadata and covers were still synced.`
      );
    } else {
      if (opts.signal?.aborted || opts.isCancelled?.())
        throw opts.signal?.reason ?? new JobCancelled();
      await journal.captureArchives(files);
      const rewrite = await setSeriesTitleInCbzFiles(
        files,
        newTitle,
        opts.signal
      );
      titleFilesUpdated = rewrite.changed;
      titleFilesVerified = rewrite.verified;
    }
  }
  // Per-dialog overrides: deselected fields are skipped, and unchecking Cover
  // skips the series cover + volume covers. A title is also skipped when its
  // CBZ files are inaccessible, preventing Kavita's next scan from splitting
  // the series while still allowing the match and all other fields to apply.
  // Once file titles are committed, finish the paired Kavita update at this checkpoint.
  if (!titleFilesUpdated && (opts.signal?.aborted || opts.isCancelled?.()))
    throw opts.signal?.reason ?? new JobCancelled();
  const pushCovers = opts.cover !== false && !protectedFields.includes("cover");
  const result = await applyToKavita(client, seriesId, meta, {
    coverUrl: pushCovers && seriesCoverReady ? meta.coverUrl : undefined,
    volumeCovers: pushCovers ? meta.volumeCovers : undefined,
    excludedFields,
    journal,
    protectedFields,
    title: meta.title,
    titleFiles: titleFilesUpdated || undefined,
  });
  result.warnings.unshift(...preflightWarnings);
  result.errors.unshift(...coverCaptureErrors);
  // History/notifications show the name Kavita displays after this sync.
  const renamed =
    !excludedFields.includes("title") &&
    newTitle !== series.name.trim() &&
    result.pushed.includes("name");
  const name = renamed ? newTitle : series.name;
  getDb().transaction(() => {
    const existing = getDb()
      .select()
      .from(schema.seriesMatches)
      .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
      .get();
    const sentScore =
      typeof opts.score === "number" && Number.isFinite(opts.score)
        ? Math.min(1, Math.max(0, opts.score))
        : undefined;
    const sameCandidate =
      existing?.providerId === opts.providerId &&
      existing?.providerSeriesId === opts.providerSeriesId;
    upsertMatch({
      kavitaSeriesId: seriesId,
      status: result.errors.length ? "failed" : "matched",
      providerId: opts.providerId,
      providerSeriesId: opts.providerSeriesId,
      matchScore: sentScore ?? existing?.matchScore ?? null,
      confirmed:
        (opts.confirm !== false && result.errors.length === 0) ||
        (sameCandidate && existing?.confirmed),
      metadataJson: JSON.stringify(meta),
      errorMessage: result.errors.length ? result.errors.join("; ") : null,
    });
    recordHistory(
      seriesId,
      name,
      result.errors.length ? "failed" : (opts.historyAction ?? "updated"),
      {
        providerId: opts.providerId,
        score: sentScore ?? existing?.matchScore ?? null,
        pushed: result.pushed,
        coverUpdated: result.coverUpdated,
        // What the identify dialog compares against to recognise an already-applied cover.
        ...(result.coverUpdated && meta.coverUrl
          ? {
              coverUrl: meta.coverUrl,
              volumeCoverUrls: (meta.volumeCovers ?? []).map(
                (cover) => cover.url
              ),
            }
          : {}),
        volumeCoversUpdated: result.volumeCoversUpdated,
        volumeCoverIds: result.volumeCoverIds,
        errors: result.errors,
        warnings: result.warnings,
      }
    );
  });
  return {
    name,
    pushed: result.pushed,
    errors: result.errors,
    warnings: result.warnings,
    keptProtected,
    titleFilesUpdated,
    titleFilesVerified,
    coverUpdated: result.coverUpdated,
    volumeCoversUpdated: result.volumeCoversUpdated,
    meta,
  };
}
