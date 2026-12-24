import { upsertMatch, recordHistory } from "./matchRecords.js";
import { getFieldPolicy } from "./fieldPolicies.js";
import { userLocks, type UserLocks } from "./kavitaLocks.js";
import { protectedMerge } from "../merge/index.js";
import {
  withMetadataHistory,
  describeMetadataPatch,
  captureMetadataHistoryBefore,
  type MetadataHistoryBefore,
  type MetadataJournal,
} from "./metadataHistory.js";
import {
  PUBLICATION_STATUS,
  releaseYear,
  mergeTagLists,
  mergeWebLinks,
  selectMetadataFields,
  EXCLUDABLE_FIELDS,
  PROTECTABLE_FIELDS,
  type ProtectedField,
  type SyncField,
} from "../contracts/metadata.js";
export { mergeTagLists } from "../contracts/metadata.js";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { KavitaClient, kavitaSeriesFromDto } from "../kavita/client.js";
import type { SeriesMetadata, VolumeCover } from "../providers/types.js";
import type {
  KavitaVolume,
  KavitaSeries,
  KavitaSeriesMetadataDto,
  SeriesMetadataPayload,
} from "../kavita/types.js";
import { parseStoredSeriesMetadata } from "../providers/storedMetadata.js";
import { fetchProviderMetadata } from "../match/autoMatcher.js";
import { setSeriesTitleInCbzFiles } from "../lib/cbz.js";
import { xmlSafeSeriesTitle } from "../lib/xmlChar.js";
import { isPathUnreachable } from "../lib/paths.js";
import { resolveOwnSeriesArchives } from "./seriesFiles.js";
import { mapLimit } from "../lib/http.js";
import { matchVolumeCovers } from "../contracts/volumeCovers.js";
import { invalidateSeriesArtists } from "./seriesArtists.js";
import { getCredentialMap, titleLanguageFor } from "./settings.js";
import { JobCancelled } from "../jobs/queue.js";
import { readField } from "../contracts/guards.js";
import {
  appliedTitleFrom,
  seriesTagTitles,
  plainTitleChoiceOf,
  resolveAppliedTitle,
  seriesTitleChoices,
} from "./titleChoices.js";
import {
  hasPlainTitleChoice,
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
  /** Offered volume covers left untouched because the user locked them. */
  volumeCoversKept: number;
  errors: string[];
  /** Non-fatal notes, e.g. fields the server accepted but did not apply. */
  warnings: string[];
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
    /** The volumes whose cover this apply must leave alone. */
    lockedVolumes?: UserLocks["volumeCovers"];
    /** Current Kavita metadata already captured for this operation (skips redundant GET /Series/metadata). */
    currentMetadata?: KavitaSeriesMetadataDto;
    /** The link of the match this one replaces, which makes way for the new one. */
    replacedLink?: string;
  }
): Promise<ApplyResult> {
  const errors: string[] = [];
  const pushed: string[] = [];
  const warnings: string[] = [];
  let coverUpdated = false;
  let volumeCoversUpdated = 0;
  let volumeCoverIds: number[] = [];
  let volumeCoversKept = 0;

  const protectedFields =
    opts.protectedFields ?? getFieldPolicy(seriesId).lockedFields;
  const payload = selectMetadataFields(buildSeriesPayload(meta), [
    ...(opts.excludedFields ?? []),
    ...protectedFields,
  ]);
  // Merge the provider's tags and link with the series' existing ones instead
  // of replacing them (Kavita's metadata update is a full-field write).
  let currentMetadata: KavitaSeriesMetadataDto | undefined =
    opts.currentMetadata ?? opts.journal?.beforeMetadata;
  if (payload.tags || payload.webLinks) {
    try {
      if (!currentMetadata || currentMetadata.seriesId !== seriesId) {
        currentMetadata = await client.getSeriesMetadata(seriesId);
      }
      if (payload.tags)
        payload.tags = mergeTagLists(
          (currentMetadata.tags ?? [])
            .map((t) => t.title)
            .filter((t): t is string => Boolean(t)),
          payload.tags
        );
      if (payload.webLinks)
        payload.webLinks = mergeWebLinks(
          currentMetadata.webLinks,
          payload.webLinks,
          opts.replacedLink
        );
    } catch {
      /* series without a metadata row yet — push the provider's as-is */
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

  // The series cover and volume covers are independent writes, so they run
  // together; results are reported series-first as before.
  const coverImage = opts.cover;
  const coversProtected = protectedFields.includes("cover");
  const applySeriesCover = async (): Promise<
    { updated: boolean; error?: undefined } | { error: string }
  > => {
    if (coversProtected || !(opts.coverUrl || coverImage?.length))
      return { updated: false };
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
      return { updated: true };
    } catch (err) {
      return {
        error: `cover: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };
  const [seriesCover, volResult] = await Promise.all([
    applySeriesCover(),
    !coversProtected && opts.volumeCovers?.length
      ? applyVolumeCovers(
          client,
          seriesId,
          opts.volumeCovers,
          opts.journal,
          opts.lockedVolumes
        )
      : null,
  ]);
  if (seriesCover.error !== undefined) errors.push(seriesCover.error);
  else if (seriesCover.updated) {
    coverUpdated = true;
    pushed.push("cover");
  }

  if (volResult) {
    volumeCoversUpdated = volResult.updated;
    volumeCoverIds = volResult.volumeIds;
    volumeCoversKept = volResult.kept;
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
    volumeCoversKept,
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
  journal?: MetadataJournal,
  lockedVolumes?: UserLocks["volumeCovers"]
): Promise<{
  updated: number;
  kept: number;
  errors: string[];
  volumeIds: number[];
}> {
  let volumes: KavitaVolume[];
  try {
    volumes = await client.getVolumes(seriesId);
  } catch (err) {
    return {
      updated: 0,
      kept: 0,
      errors: [`volumes: ${err instanceof Error ? err.message : String(err)}`],
      volumeIds: [],
    };
  }
  const locked = lockedVolumes?.(volumes);
  const offered = matchVolumeCovers(volumes, covers);
  // Up to three covers in flight; each apply is up to two network ops and
  // failures are collected per volume without aborting the rest. mapLimit
  // keeps the final error list in volume order.
  const results = await mapLimit(
    offered.filter(({ volumeId }) => !locked?.has(volumeId)),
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
    kept: offered.length - results.length,
    errors,
    volumeIds: results.filter((id): id is number => typeof id === "number"),
  };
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
  /**
   * False for an automatic apply: it retains existing approval only for the
   * same identity, and keeps the fields the user locked in Kavita.
   */
  confirm?: boolean;
  /** Retry sync is finishing an attempted write of the recorded match. */
  retryRecordedMatch?: boolean;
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
  /**
   * Protected Fields, and for an automatic apply fields the user locked in
   * Kavita, that this apply would otherwise have written; informational, not
   * a warning.
   */
  keptProtected: ProtectedField[];
  titleFilesUpdated: number;
  titleFilesVerified: number;
  /** Archives in the folder a title change left alone: Kavita does not record them for this series. */
  titleFilesKept: number;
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
  // The live Kavita series and the Metadata Provider metadata are independent:
  // read both at once. The Kavita read is also the history's before-capture.
  const live = captureMetadataHistoryBefore(client, seriesId).then(
    async (before) => {
      const series = kavitaSeriesFromDto(before.series);
      await opts.onSeriesResolved?.(series);
      return { before, series };
    }
  );
  const { credentials } = getCredentialMap();
  const provider = fetchProviderMetadata(
    opts.providerId,
    opts.providerSeriesId,
    credentials,
    opts.signal
  );
  // Settle both so the series is always resolved before a failure surfaces.
  const [read, fetched] = await Promise.allSettled([live, provider]);
  if (read.status === "rejected") throw read.reason;
  if (fetched.status === "rejected") throw fetched.reason;
  return applyResolvedSeriesMatch(
    client,
    opts,
    fetched.value,
    read.value.series,
    read.value.before
  );
}

/** Every matching path applies the same archive/title and metadata policy. */
export async function applyResolvedSeriesMatch(
  client: KavitaClient,
  opts: ApplySeriesOptions,
  meta: SeriesMetadata,
  resolvedSeries?: KavitaSeries,
  /** The live Kavita series and metadata the caller already read for this apply. */
  liveRead?: MetadataHistoryBefore
): Promise<ApplySeriesResult> {
  if (opts.signal?.aborted || opts.isCancelled?.())
    throw opts.signal?.reason ?? new JobCancelled();
  await protectedMerge.recoverSeriesWithinLock(opts.seriesId);
  // One Kavita read serves title choices, the metadata write and history.
  const before =
    liveRead ?? (await captureMetadataHistoryBefore(client, opts.seriesId));
  const series = resolvedSeries ?? kavitaSeriesFromDto(before.series);
  // The one selected-title check: the title must be one of this series' title
  // choices; without a selection the default choice is written (labelled
  // unless the curator last chose the plain title).
  const titleLanguage = titleLanguageFor(series.libraryId);
  const titleChoices = seriesTitleChoices({
    currentTitle: series.name,
    currentTags: seriesTagTitles(before.metadata),
    meta,
    titleLanguage,
    plainTitleChosen: hasPlainTitleChoice(opts.seriesId),
  });
  const selected = resolveAppliedTitle(titleChoices, opts.selectedTitle);
  // Read once: the caller's series mutation boundary also serializes policy saves.
  const policy = getFieldPolicy(opts.seriesId);
  // Nobody reviewed an automatic apply, so it also keeps the user's Kavita locks.
  const locks =
    opts.confirm === false
      ? userLocks(before, opts.retryRecordedMatch)
      : undefined;
  const protectedFields = PROTECTABLE_FIELDS.filter(
    (field) =>
      policy.lockedFields.includes(field) || locks?.fields.includes(field)
  );
  const keepTitle = opts.confirm === false && titleLanguage === "keep";
  const excludedFields = keepTitle
    ? [...new Set([...(opts.excludedFields ?? []), "title"])]
    : opts.excludedFields;
  const skipTitle =
    excludedFields?.includes("title") || protectedFields.includes("title");
  const appliedMeta: SeriesMetadata = {
    ...meta,
    title: skipTitle ? selected : xmlSafeSeriesTitle(selected),
    appliedTitleFrom:
      keepTitle &&
      !opts.excludedFields?.includes("title") &&
      !protectedFields.includes("title")
        ? "keep"
        : skipTitle
          ? "picked"
          : appliedTitleFrom(meta, selected, titleLanguage),
  };
  const desired = describeMetadataPatch(
    selectMetadataFields(buildSeriesPayload(appliedMeta), [
      ...(excludedFields ?? []),
      ...protectedFields,
    ])
  );
  return withMetadataHistory(
    client,
    opts.seriesId,
    opts.confirm === false ? "automatic-sync" : "provider-apply",
    desired,
    async (journal) => {
      const result = await applyResolvedSeriesMatchRecorded(
        client,
        excludedFields === opts.excludedFields
          ? opts
          : { ...opts, excludedFields },
        appliedMeta,
        series,
        journal,
        protectedFields,
        locks?.volumeCovers
      );
      // A title the curator selected and applied sets or clears the plain-title choice.
      const choice = plainTitleChoiceOf(titleChoices, selected);
      if (opts.selectedTitle?.trim() && choice !== "none" && !skipTitle)
        rememberPlainTitleChoice(opts.seriesId, choice === "plain");
      return result;
    },
    opts.jobId,
    before
  );
}

async function prepareTitleArchives(
  client: KavitaClient,
  series: KavitaSeries,
  journal: MetadataJournal,
  opts: Pick<ApplySeriesOptions, "signal" | "isCancelled">
): Promise<{ files: string[]; unlisted: string[] } | { reason: string }> {
  const { dir, files, unlisted, reason } = await resolveOwnSeriesArchives(
    client,
    await client.getLibraries(),
    series,
    "recursive"
  );
  const checkCancelled = () => {
    if (opts.signal?.aborted || opts.isCancelled?.())
      throw opts.signal?.reason ?? new JobCancelled();
  };
  checkCancelled();
  if (dir === null) return { reason };
  if (files.length === 0)
    return {
      reason:
        "Check that the series folder contains CBZ files and is readable by H-Tosho.",
    };

  try {
    await journal.captureArchives(files);
  } catch (error) {
    if (!isPathUnreachable(error)) throw error;
    checkCancelled();
    return {
      reason: `Check that H-Tosho can read every CBZ in "${dir}" and that the library folder is mounted and accessible.`,
    };
  }
  checkCancelled();
  return { files, unlisted };
}

async function applyResolvedSeriesMatchRecorded(
  client: KavitaClient,
  opts: ApplySeriesOptions,
  /** Provider metadata whose title is the resolved title choice. */
  meta: SeriesMetadata,
  series: KavitaSeries,
  journal: MetadataJournal,
  protectedFields: readonly ProtectedField[],
  lockedVolumes?: UserLocks["volumeCovers"]
): Promise<ApplySeriesResult> {
  const seriesId = opts.seriesId;
  if (opts.signal?.aborted || opts.isCancelled?.())
    throw opts.signal?.reason ?? new JobCancelled();
  let titleFilesUpdated = 0;
  let titleFilesVerified = 0;
  let titleFilesKept = 0;
  // Rewrite ComicInfo.Series in the series' own files before renaming the
  // Kavita record so both titles agree on the next scan.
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
    const preflight = await prepareTitleArchives(client, series, journal, opts);
    if ("reason" in preflight) {
      excludedFields.push("title");
      journal.skipFieldVerification("title");
      preflightWarnings.push(`Title was not changed. ${preflight.reason}`);
    } else {
      const rewrite = await setSeriesTitleInCbzFiles(
        preflight.files,
        newTitle,
        opts.signal
      );
      titleFilesUpdated = rewrite.changed;
      titleFilesVerified = rewrite.verified;
      titleFilesKept = preflight.unlisted.length;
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
  const replaced = getDb()
    .select({ metadataJson: schema.seriesMatches.metadataJson })
    .from(schema.seriesMatches)
    .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
    .get();
  const result = await applyToKavita(client, seriesId, meta, {
    coverUrl: pushCovers && seriesCoverReady ? meta.coverUrl : undefined,
    volumeCovers: pushCovers ? meta.volumeCovers : undefined,
    excludedFields,
    journal,
    protectedFields,
    lockedVolumes,
    title: meta.title,
    titleFiles: titleFilesUpdated || undefined,
    replacedLink: parseStoredSeriesMetadata(replaced?.metadataJson)?.url,
  });
  if (result.volumeCoversKept > 0) keptProtected.push("cover");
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
        operationId: journal.operationId,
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
    titleFilesKept,
    coverUpdated: result.coverUpdated,
    volumeCoversUpdated: result.volumeCoversUpdated,
    meta,
  };
}
