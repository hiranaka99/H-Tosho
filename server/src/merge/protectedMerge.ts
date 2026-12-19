import fs from "node:fs";
import { errnoCode, readField } from "../contracts/guards.js";
import path from "node:path";
import {
  parseJobCommand,
  validMergeChapter,
  validateMergeDownloads,
} from "../contracts/jobs.js";
import type {
  MergeProtectionPreview,
  MergeProtectionRequest,
} from "../contracts/mergeProtection.js";
import { parseComicInfo } from "../downloader/comicinfo.js";
import { mergeFolderPath } from "../downloader/util.js";
import { JobCancelled, type JobTypeLifecycleHook } from "../jobs/lifecycle.js";
import type { Job, LogFn } from "../jobs/queue.js";
import { readJobPayload } from "../jobs/storage.js";
import { createPathTranslator } from "../kavita/libraryPaths.js";
import { DEFAULT_SCAN_SETTLE_MS } from "../kavita/scans.js";
import {
  hashArchiveFile,
  listCbzFilesAsync,
  mergeCbzFiles,
  resolveExistingFileAsync,
  setComicInfoFields,
} from "../lib/cbz.js";
import { mapLimit, sleep } from "../lib/http.js";
import {
  archiveMutations,
  archiveResourceAsync,
  libraryMutations,
} from "../lib/mutations.js";
import { lastSegment, pathContains, pathExists } from "../lib/paths.js";
import { inheritFieldPoliciesOwned } from "../services/fieldPolicies.js";
import {
  withMetadataHistory,
  type MetadataJournal,
} from "../services/metadataHistory.js";
import {
  MergeAuthorityCache,
  canonicalMergePath,
  parseMergeProtectionRequest,
  requireMergeAuthority,
  resolveMergeAuthority,
  type ResolvedMergeAuthority,
} from "./authority.js";
import { stageMergeDownloads } from "./staging.js";
import {
  hydrateMergeState,
  initialMergeState,
  persistMergeState,
  queryIncompleteMergeRows,
  stateForMergeRetry,
} from "./stateStore.js";
import {
  ProtectedMergeError,
  type AttachedMergeDownload,
  type DownloadPublicationTarget,
  type KavitaMergeSession,
  type MergeLibraryIndexPort,
  type MergeJobResult,
  type MergedDownloadRegistration,
  type ProtectedMerge,
  type ProtectedMergeDeps,
  type ProtectedMergeTiming,
  type ResolvedMergeTiming,
  type SyncOnly,
} from "./types.js";
import {
  removeVacantSourceSeries,
  rescanAndVerifyMerge,
} from "./verification.js";

export * from "./types.js";

const DEFAULT_TIMING: ResolvedMergeTiming = {
  kavitaCacheTtlMs: 5_000,
  downloadFallbackPollMs: 30_000,
  scanPollMs: 5_000,
  scanGraceMs: 15_000,
  scanSettleMs: DEFAULT_SCAN_SETTLE_MS,
  mergeVerifyTimeoutMs: 25 * 60_000,
  now: Date.now,
  sleep,
};

const DEFAULT_LIBRARY_INDEX: MergeLibraryIndexPort = {
  checkDownloadDuplicates: async () => new Set(),
  invalidateDuplicateLibrary: () => {},
  queueMatchDiscovery: () => {},
};

async function validateExistingMergeChapters(
  edits: Record<string, string> | undefined,
  targetDir: string
): Promise<[string, string][]> {
  const entries = Object.entries(edits ?? {});
  if (!entries.length) return entries;
  const targetArchives = new Set(
    await mapLimit(await listCbzFilesAsync(targetDir), 16, archiveResourceAsync)
  );
  for (const [file, number] of entries) {
    if (!targetArchives.has(await archiveResourceAsync(file)))
      throw new Error(
        `Chapter edit is not an existing target archive: ${file}`
      );
    if (!validMergeChapter(number))
      throw new Error(
        "Existing chapter edits must be positive numbers or blank"
      );
  }
  return entries;
}

const reviewRequestForJob = (
  job: Job,
  fallbackSourceFiles?: string[]
): MergeProtectionRequest => ({
  seriesId: job.payload.seriesId,
  sourceSeriesIds: job.payload.sourceSeriesIds,
  sourceFiles: job.payload.sourceFiles ?? fallbackSourceFiles,
  targetDir: job.payload.targetDir,
  seriesName: job.payload.seriesName?.trim() || undefined,
});

/** Unfinished merge rows of a connection, with their decoded payload. */
function incompleteMergeRows(key: string) {
  return queryIncompleteMergeRows(key).map((row) => ({
    row,
    decoded: readJobPayload(
      row.type,
      row.payloadJson,
      row.stateJson,
      hydrateMergeState
    ),
  }));
}

type IncompleteMergeRows = ReturnType<typeof incompleteMergeRows>;
type RetainedMergeState = NonNullable<
  IncompleteMergeRows[number]["decoded"]["payload"]["mergeProtection"]
>;

/** A path's identity without touching the disk, folded like `archiveResource`. */
const lexicalResource = (file: string) => {
  const absolute = path.resolve(file);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
};

/** Every series a merge names: its target, its sources, and their identities. */
const seriesNamedBy = (state: RetainedMergeState): number[] => [
  ...(state.targetSeriesId ? [state.targetSeriesId] : []),
  ...(state.completedTargetSeriesId ? [state.completedTargetSeriesId] : []),
  ...state.sourceSeriesIds,
  ...state.identities.map((identity) => identity.seriesId),
  ...state.policies.map((policy) => policy.seriesId),
  ...state.archives.flatMap((archive) =>
    archive.seriesId ? [archive.seriesId] : []
  ),
];

/** True when `folder` is, holds, or sits inside the merge target or a source folder. */
function sharesMergeFolder(state: RetainedMergeState, folder: string): boolean {
  const key = lexicalResource(folder);
  return [
    state.targetDir,
    ...state.identities.flatMap((identity) =>
      identity.folderPath ? [identity.folderPath] : []
    ),
  ].some((dir) => {
    const dirKey = lexicalResource(dir);
    return pathContains(dirKey, key) || pathContains(key, dirKey);
  });
}

/** Retained archives already published inside the merge target folder. */
async function publishedArchives(
  state: RetainedMergeState,
  exists = pathExists
) {
  const targetKey = await archiveResourceAsync(state.targetDir);
  const inTarget = await mapLimit(
    state.archives,
    16,
    async (archive) =>
      pathContains(targetKey, await archiveResourceAsync(archive.path)) &&
      (await exists(archive.path))
  );
  return state.archives.filter((_, index) => inTarget[index]);
}

/** True once any archive of the merge is published in its target, or any move landed. */
async function hasPublishedArchive(
  state: RetainedMergeState,
  exists = pathExists
) {
  return (
    (await publishedArchives(state, exists)).length > 0 ||
    (
      await mapLimit(state.moves ?? [], 16, (move) => exists(move.destination))
    ).includes(true)
  );
}

/** Preserve corrupt evidence and any publication that still needs recovery. */
async function canClearFailedMergeRow(row: {
  payloadJson: string;
  stateJson: string;
}): Promise<boolean> {
  const decoded = readJobPayload(
    "merge-series",
    row.payloadJson,
    row.stateJson,
    hydrateMergeState
  );
  if (
    decoded.invalidState ||
    (decoded.validationError && "mergeProtection" in decoded.state)
  )
    return false;
  const protection = decoded.payload.mergeProtection;
  if (!protection || protection.completedTargetSeriesId !== undefined)
    return true;
  // An inaccessible share is not proof that the archive is gone.
  return !(await hasPublishedArchive(protection, async (file) => {
    try {
      await fs.promises.access(file);
      return true;
    } catch (error) {
      const code = errnoCode(error);
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  }));
}

/** Rows of a merge into `seriesId` that completed without its cover check. */
function coverCheckDue(
  rows: IncompleteMergeRows,
  key: string,
  seriesId: number
) {
  return rows.flatMap(({ row, decoded }) => {
    const state = decoded.payload.mergeProtection;
    return !decoded.validationError &&
      state?.connectionKey === key &&
      state.completedTargetSeriesId === seriesId &&
      state.coverCheckedSeriesId !== seriesId
      ? [{ row, state }]
      : [];
  });
}

/**
 * The authority names every archive by its real path. The merge request,
 * the chapter numbers chosen for an archive and its download row name it as
 * the web app or the download engine spelled it, which is another path when
 * a folder above the archive is a link. Keep these spellings in the same
 * checkpoint as the real paths so recovery can update the download rows.
 */
async function adoptRealPaths(
  job: Job,
  files: readonly string[]
): Promise<Record<string, string[]>> {
  const aliases = { ...job.payload.mergeProtection?.sourceAliases };
  const chapters = Object.entries(job.payload.chapters ?? {});
  const spelled = [...new Set([...files, ...chapters.map(([file]) => file)])];
  const resolved = await mapLimit(spelled, 16, canonicalMergePath);
  const realPath = new Map(
    spelled.map((file, index) => [file, resolved[index]])
  );
  for (const [file, real] of realPath) {
    if (file !== real && !aliases[real]?.includes(file))
      (aliases[real] ??= []).push(file);
  }
  if (chapters.length)
    job.payload.chapters = Object.fromEntries(
      chapters.map(([file, number]) => [realPath.get(file) ?? file, number])
    );
  return aliases;
}

/** Verify the indexed destinations before completing a late Protected Merge. */
async function indexedPublications(
  state: RetainedMergeState,
  indexed: ReadonlySet<string>
) {
  const published = await publishedArchives(state);
  const proposedArchives = [...state.archives];
  const recovered = [];
  for (const move of state.moves ?? []) {
    const destinationKey = await archiveResourceAsync(move.destination);
    if (
      !indexed.has(destinationKey) ||
      !(await pathExists(move.destination)) ||
      (
        await mapLimit(published, 16, (archive) =>
          archiveResourceAsync(archive.path)
        )
      ).includes(destinationKey)
    ) {
      continue;
    }
    const sourceKey = await archiveResourceAsync(move.source);
    const archiveKeys = await mapLimit(state.archives, 16, (archive) =>
      archiveResourceAsync(archive.path)
    );
    const source = state.archives[archiveKeys.indexOf(sourceKey)];
    if (!source)
      throw new ProtectedMergeError(
        "Pending publication has no retained source identity"
      );
    // Read-only fingerprint check; caller may already hold archive ownership.
    if (
      move.status === "pending" &&
      (await hashArchiveFile(move.destination)) !== move.sha256
    ) {
      throw new ProtectedMergeError(
        "Pending archive changed before its policy could be inherited; review and retry the merge"
      );
    }
    const archive = { ...source, path: move.destination };
    published.push(archive);
    if (!(await pathExists(move.source))) {
      proposedArchives.splice(proposedArchives.indexOf(source), 1, archive);
      if (move.status === "pending") recovered.push(move);
      move.status = "published";
    } else {
      proposedArchives.push(archive);
    }
  }
  return { published, proposedArchives, recovered };
}

/** Construct a deepened Protected Merge module behind explicit remote/collaborator ports. */
export function createProtectedMerge(
  deps: ProtectedMergeDeps,
  timingOverrides?: ProtectedMergeTiming
): ProtectedMerge {
  const timing: ResolvedMergeTiming = { ...DEFAULT_TIMING, ...timingOverrides };
  const libraryIndex: MergeLibraryIndexPort = {
    ...DEFAULT_LIBRARY_INDEX,
    ...deps.libraryIndex,
  };
  const invalidateCache = (jobIds: number | readonly number[]) =>
    deps.jobs.invalidateContextCache(jobIds);

  const checkCancelled = (jobId: number, signal?: AbortSignal) => {
    if (signal?.aborted || deps.jobs.isCancelRequested(jobId))
      throw new JobCancelled();
  };

  const requireSession = (
    message: string,
    status: 409 | 503 = 409
  ): KavitaMergeSession => {
    const session = deps.kavita.current();
    if (!session) throw new ProtectedMergeError(message, status);
    return session;
  };

  /** Point a published archive's download rows at its destination, however they spell it. */
  const markPublished = (
    state: RetainedMergeState,
    source: string,
    destination: string
  ) => {
    for (const spelled of [source, ...(state.sourceAliases?.[source] ?? [])])
      deps.downloads.markOutputPublished(spelled, destination);
  };

  /** Where the merge's own downloads were written, as their rows spell it. */
  const downloadOutputs = (job: Job): string[] =>
    Object.values(job.payload.mergeDownloadIds ?? {}).flatMap((id) => {
      const output = deps.downloads.get(id)?.outputPath;
      return output ? [output] : [];
    });

  /** Only durable, hash-verified Move Intents can repair the move/checkpoint crash window. */
  async function recoverPendingMoveIntents(
    job: Job,
    signal?: AbortSignal
  ): Promise<void> {
    const state = job.payload.mergeProtection;
    if (!state) return;
    const session = deps.kavita.current();
    if (!session || state.connectionKey !== session.connectionKey) {
      throw new Error("Kavita connection changed before merge recovery");
    }
    for (const move of state.moves ?? []) {
      if (move.status !== "pending") continue;
      await archiveMutations.run(
        await Promise.all(
          [state.targetDir, move.source, move.destination].map(
            archiveResourceAsync
          )
        ),
        async () => {
          checkCancelled(job.id, signal);
          if (
            move.source === move.destination ||
            !pathContains(
              await archiveResourceAsync(state.targetDir),
              await archiveResourceAsync(move.destination)
            )
          ) {
            throw new Error("Invalid pending merge destination");
          }
          const source = await resolveExistingFileAsync(move.source);
          const destination = await resolveExistingFileAsync(move.destination);
          if (!source && !destination) {
            throw new Error(
              "Neither archive in the pending merge publication exists; restore the archive before retrying"
            );
          }
          if (
            (source &&
              (await hashArchiveFile(source, signal)) !== move.sha256) ||
            (destination &&
              (await hashArchiveFile(destination, signal)) !== move.sha256)
          ) {
            throw new Error(
              "Pending merge archive content changed; review the source and destination before retrying"
            );
          }
          if (destination) {
            const proposedFiles = (job.payload.sourceFiles ?? []).map((file) =>
              file === move.source && !source ? move.destination : file
            );
            const proposedArchives = state.archives.map((archive) =>
              archive.path === move.source && !source
                ? { ...archive, path: move.destination }
                : archive
            );
            await resolveMergeAuthority(
              session,
              deps.kavita,
              deps.settings,
              {
                targetDir: state.targetDir,
                sourceFiles: [...new Set([...proposedFiles, move.destination])],
                seriesName: state.seriesName,
              },
              { ...state, archives: proposedArchives }
            );
            if (source) {
              // Cross-volume copy finished before source removal; original survives, discard exact duplicate.
              await fs.promises.unlink(destination);
            } else {
              job.payload.sourceFiles = proposedFiles;
              state.archives = proposedArchives;
              if (job.payload.chapters?.[move.source] !== undefined) {
                job.payload.chapters = {
                  ...job.payload.chapters,
                  [move.destination]: job.payload.chapters[move.source],
                };
                delete job.payload.chapters[move.source];
              }
              markPublished(state, move.source, move.destination);
              move.status = "published";
            }
          }
          persistMergeState(
            job.id,
            {
              mergeProtection: state,
              sourceFiles: job.payload.sourceFiles,
              chapters: job.payload.chapters,
            },
            invalidateCache
          );
        },
        signal
      );
    }
  }

  /** Phase 1 (outside libraryMutations): recover pending Move Intents, review authority, and stage downloads. */
  async function prepareMergeForPublication(
    job: Job,
    log: LogFn,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    const command = parseJobCommand(job.type, job.payload);
    if (command.type !== "merge-series")
      throw new Error("Invalid merge command");
    job.payload = { ...job.payload, ...command.payload };
    const aliases = await adoptRealPaths(job, [
      ...(job.payload.sourceFiles ?? []),
      ...downloadOutputs(job),
    ]);
    if (job.payload.mergeProtection)
      job.payload.mergeProtection.sourceAliases = aliases;
    if (
      job.payload.mergeProtection?.moves?.some(
        (move) => move.status === "pending"
      )
    ) {
      await libraryMutations.run(
        ["*"],
        () => recoverPendingMoveIntents(job, signal),
        signal
      );
    }
    if (job.payload.targetDir)
      await validateExistingMergeChapters(
        job.payload.existingChapters,
        job.payload.targetDir
      );
    checkCancelled(job.id, signal);
    const session = requireSession(
      "Kavita is not configured; protection cannot be verified"
    );
    const checked = await resolveMergeAuthority(
      session,
      deps.kavita,
      deps.settings,
      reviewRequestForJob(job),
      job.payload.mergeProtection
    );
    requireMergeAuthority(checked.preview);
    await validateExistingMergeChapters(
      job.payload.existingChapters,
      checked.targetDir
    );
    checked.state.rootJobId ??= job.id;
    checked.state.sourceAliases = aliases;
    job.payload.mergeProtection = checked.state;
    job.payload.sourceFiles = checked.state.archives.map(
      (archive) => archive.path
    );
    persistMergeState(
      job.id,
      {
        mergeProtection: checked.state,
        sourceFiles: job.payload.sourceFiles,
        chapters: job.payload.chapters,
      },
      invalidateCache
    );
    const downloaded = await stageMergeDownloads(
      {
        downloads: deps.downloads,
        jobs: deps.jobs,
        settings: deps.settings,
        libraryIndex,
      },
      timing,
      job,
      log,
      signal
    );
    checkCancelled(job.id, signal);
    job.payload.sourceFiles = [
      ...new Set([...job.payload.sourceFiles, ...downloaded.files]),
    ];
    job.payload.chapters = { ...job.payload.chapters, ...downloaded.chapters };
    checked.state.sourceAliases = await adoptRealPaths(job, downloaded.files);
    persistMergeState(
      job.id,
      {
        mergeProtection: checked.state,
        sourceFiles: job.payload.sourceFiles,
        chapters: job.payload.chapters,
      },
      invalidateCache
    );
  }

  /** Phase 2 body (already inside libraryMutations['*'] and optional metadataHistory journal). */
  async function runFinalMerge(
    session: KavitaMergeSession,
    job: Job,
    log: LogFn,
    signal: AbortSignal | undefined,
    journal: MetadataJournal | undefined,
    review: ResolvedMergeAuthority,
    authorityCache: MergeAuthorityCache
  ): Promise<MergeJobResult> {
    let sourceFiles = job.payload.sourceFiles ?? [];
    validateMergeDownloads(job.payload.downloads);
    if (!sourceFiles.length && !job.payload.downloads?.length)
      throw new Error("At least one .cbz file or gallery is required");
    checkCancelled(job.id, signal);
    for (const file of sourceFiles) {
      if (
        !(await resolveExistingFileAsync(file)) ||
        !file.toLowerCase().endsWith(".cbz")
      )
        throw new Error(`Source archive not found: ${file}`);
    }
    for (const number of Object.values(job.payload.chapters ?? {})) {
      if (!validMergeChapter(number))
        throw new Error(
          "Incoming chapter numbers must be positive numbers or blank"
        );
    }
    const renamedSeries = job.payload.seriesName?.trim();
    const checked = review;
    requireMergeAuthority(checked.preview);
    const targetDir = checked.targetDir;
    const stampName = checked.state.seriesName;
    job.payload.mergeProtection = checked.state;
    sourceFiles = checked.state.archives.map((archive) => archive.path);
    job.payload.sourceFiles = sourceFiles;
    persistMergeState(
      job.id,
      { mergeProtection: checked.state, sourceFiles },
      invalidateCache
    );
    const knownSeries = checked.preview.series.map((series) => ({
      id: series.seriesId,
      name: series.name,
    }));
    const libraryIds = [
      ...new Set(
        checked.preview.series
          .map((s) => s.libraryId)
          .filter((id): id is number => id > 0)
      ),
    ];
    if (knownSeries.length) {
      deps.jobs.updateContext(job.id, {
        series: knownSeries,
        libraryId: libraryIds.length === 1 ? libraryIds[0] : undefined,
      });
    }

    /** The current merge protection state; each recheck replaces it. */
    const currentProtection = () => {
      const state = job.payload.mergeProtection;
      if (!state) throw new Error("Merge protection state is missing");
      return state;
    };
    const recheck = async (reuseKavita = false) => {
      checkCancelled(job.id, signal);
      if (!reuseKavita) authorityCache.clearKavita();
      const current = await resolveMergeAuthority(
        session,
        deps.kavita,
        deps.settings,
        reviewRequestForJob(job, sourceFiles),
        job.payload.mergeProtection,
        authorityCache
      );
      requireMergeAuthority(current.preview);
      if (current.state.seriesName !== stampName)
        throw new Error("Effective series name changed; refresh merge review");
      job.payload.mergeProtection = current.state;
      persistMergeState(
        job.id,
        { mergeProtection: current.state },
        invalidateCache
      );
    };
    const loopRecheck = () => recheck(true);
    if (!targetDir) throw new Error("targetDir required");
    const existingEdits = await validateExistingMergeChapters(
      job.payload.existingChapters,
      targetDir
    );
    await fs.promises.mkdir(targetDir, { recursive: true });
    await fs.promises.access(targetDir, fs.constants.W_OK);
    await recheck(true);
    const chapters = job.payload.chapters;
    await journal?.captureArchives([
      ...new Set([...sourceFiles, ...(await listCbzFilesAsync(targetDir))]),
    ]);
    checkCancelled(job.id, signal);
    const sourceSeriesIds = job.payload.mergeProtection.sourceSeriesIds.filter(
      (id) => id !== currentProtection().targetSeriesId
    );
    checkCancelled(job.id, signal);
    log("info", `Merging ${sourceFiles.length} file(s) into ${targetDir}`);

    const r = await mergeCbzFiles(
      sourceFiles,
      targetDir,
      chapters,
      stampName ?? lastSegment(targetDir),
      (source, destination) => {
        markPublished(currentProtection(), source, destination);
        job.payload.sourceFiles = (job.payload.sourceFiles ?? []).map((file) =>
          file === source ? destination : file
        );
        currentProtection().archives = currentProtection().archives.map(
          (archive) =>
            archive.path === source
              ? { ...archive, path: destination }
              : archive
        );
        const pending = currentProtection().moves?.find(
          (move) => move.source === source && move.destination === destination
        );
        if (pending) pending.status = "published";
        if (job.payload.chapters?.[source] !== undefined) {
          job.payload.chapters = {
            ...job.payload.chapters,
            [destination]: job.payload.chapters[source],
          };
          if (source !== destination) delete job.payload.chapters[source];
        }
        persistMergeState(
          job.id,
          {
            sourceFiles: job.payload.sourceFiles,
            chapters: job.payload.chapters,
            mergeProtection: job.payload.mergeProtection,
          },
          invalidateCache
        );
      },
      signal,
      async (source, destination) => {
        await loopRecheck();
        if (source === destination) return;
        const sha256 = await hashArchiveFile(source, signal);
        if (currentProtection().connectionKey !== deps.kavita.connectionKey()) {
          throw new Error(
            "Kavita connection changed before archive publication"
          );
        }
        currentProtection().moves = [
          ...(currentProtection().moves ?? []).filter(
            (move) => move.source !== source
          ),
          { source, destination, sha256, status: "pending" },
        ];
        persistMergeState(
          job.id,
          { mergeProtection: job.payload.mergeProtection },
          invalidateCache
        );
      }
    );

    checkCancelled(job.id, signal);
    for (const f of r.failed) log("warn", `Skipped ${f.file}: ${f.error}`);
    if (r.moved.length === 0)
      throw new Error("No files could be moved — check the source paths");

    let chapterEditFailures = 0;
    const editedPaths = new Set<string>();
    for (const [file, number] of existingEdits) {
      checkCancelled(job.id, signal);
      const resolved = path.resolve(file);
      try {
        const fields: Record<string, string> = { Number: number.trim() };
        if (renamedSeries) fields.Series = renamedSeries;
        await setComicInfoFields(resolved, fields, loopRecheck);
        editedPaths.add(await archiveResourceAsync(resolved));
        log(
          "success",
          `Updated existing chapter number: ${path.basename(file)}`
        );
      } catch (error) {
        chapterEditFailures += 1;
        log(
          "warn",
          `Could not update existing chapter ${file}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (renamedSeries) {
      for (const file of await listCbzFilesAsync(targetDir)) {
        checkCancelled(job.id, signal);
        if (editedPaths.has(await archiveResourceAsync(file))) continue;
        const xml = await authorityCache.comicInfo(file);
        if (!xml || parseComicInfo(xml).fields.Series !== renamedSeries) {
          await setComicInfoFields(
            file,
            { Series: renamedSeries },
            loopRecheck
          );
        }
      }
      checkCancelled(job.id, signal);
      await recheck();
      log(
        "success",
        `Set merged series name to "${renamedSeries}" in all target archives`
      );
    }
    log(
      "success",
      `Moved ${r.moved.length} file(s) into one folder as "${stampName ?? lastSegment(targetDir)}"; stamped chapter numbers on ${r.chaptered.length}`
    );
    if (!renamedSeries && !sourceSeriesIds.length) await recheck();
    await removeVacantSourceSeries(
      session,
      deps.settings,
      sourceSeriesIds,
      log,
      targetDir,
      async (id) => {
        await recheck();
        return currentProtection().targetSeriesId !== id;
      }
    );
    authorityCache.clearKavita();
    const verified = await rescanAndVerifyMerge(
      session,
      deps.settings,
      deps.jobs,
      timing,
      targetDir,
      r.moved,
      log,
      {
        jobId: job.id,
        seriesId: job.payload.mergeProtection.targetSeriesId ?? null,
        libraryId: job.payload.mergeProtection.libraryId ?? null,
        seriesName: renamedSeries,
        signal,
        beforeRename: async (id) => {
          await recheck();
          if (currentProtection().targetSeriesId !== id) {
            throw new Error(
              "Indexed merge target identity changed before its Kavita title could be updated"
            );
          }
        },
      }
    );
    if (!verified && job.payload.mergeProtection.libraryId !== undefined) {
      throw new Error(
        "Merged archives were not verified in Kavita; retry to finish protection inheritance before syncing"
      );
    }
    if (verified) {
      await recheck();
      if (
        job.payload.mergeProtection.targetSeriesId !== verified.id ||
        job.payload.mergeProtection.libraryId !== verified.libraryId
      ) {
        throw new Error(
          "Verified merge target ownership changed before protection inheritance"
        );
      }
      const protection = job.payload.mergeProtection;
      const policy = inheritFieldPoliciesOwned(
        verified.id,
        protection.inheritedFields,
        protection.connectionKey,
        protection.policies
      );
      protection.inheritedFields = policy.lockedFields;
      protection.policies = [
        ...protection.policies.filter(
          (saved) => saved.seriesId !== verified.id
        ),
        {
          seriesId: verified.id,
          revision: policy.revision,
          lockedFields: policy.lockedFields,
        },
      ];
      protection.identities = [
        ...protection.identities.filter(
          (identity) => identity.seriesId !== verified.id
        ),
        {
          seriesId: verified.id,
          libraryId: verified.libraryId,
          folderPath: targetDir,
        },
      ];
      protection.targetSeriesId = verified.id;
      protection.completedTargetSeriesId = verified.id;
      persistMergeState(
        job.id,
        { mergeProtection: protection },
        invalidateCache
      );
      if (renamedSeries && verified.name !== renamedSeries) {
        throw new Error(
          "Archives were merged and protection retained, but Kavita did not confirm the renamed title. Retry to finish the rename."
        );
      }
    }
    if (r.failed.length || chapterEditFailures) {
      throw new Error(
        "Merge metadata was only partially committed. Protection was retained; retry this job to finish remaining archive edits."
      );
    }
    if (job.payload.downloads?.length && verified) {
      try {
        libraryIndex.queueMatchDiscovery(targetDir, renamedSeries ?? undefined);
      } catch (error) {
        log(
          "warn",
          `Could not queue match discovery: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    return {
      processed: r.moved.length,
      matched: 0,
      failed: r.failed.length + chapterEditFailures,
      ...(verified ? {} : { verificationSkipped: true }),
    };
  }

  /**
   * A completed merge can leave its series without a Kavita cover. Restore it
   * with the shared cover repair, which leaves a protected cover alone. Runs
   * once per completed Retry Family: the check is recorded on every sibling.
   */
  async function repairMergedCover(
    job: Job,
    result: MergeJobResult,
    log: LogFn,
    signal: AbortSignal | undefined
  ): Promise<MergeJobResult> {
    const protection = job.payload.mergeProtection;
    const seriesId = protection?.completedTargetSeriesId;
    if (
      !protection ||
      !seriesId ||
      result.verificationSkipped ||
      protection.coverCheckedSeriesId === seriesId
    )
      return result;
    const warnings: string[] = [];
    await deps.covers.repairMissingCoverWithinLock(
      { id: seriesId, name: protection.seriesName },
      {
        jobId: job.id,
        signal,
        log: (level, message) => {
          log(level, message);
          // The archives are merged and protected; a missing cover doesn't
          // fail the merge, but the job reports it.
          if (level === "warn") warnings.push(message);
        },
      }
    );
    // Recorded after the attempt: an interrupted repair is checked again,
    // and a cover it already restored is then left alone.
    protection.coverCheckedSeriesId = seriesId;
    persistMergeState(job.id, { mergeProtection: protection }, invalidateCache);
    return warnings.length ? { ...result, warnings } : result;
  }

  const queuedCoverChecks = new Set<number>();

  /**
   * Queue the cover check of a merge that late-index recovery completed.
   * Recovery runs inside other operations' locks, and the repair writes
   * Kavita and Metadata history, so the check waits for `series:<id>` behind
   * the caller instead of running inside it. Not awaited: the caller still
   * holds the lock.
   */
  function queueRecoveredCoverCheck(seriesId: number): void {
    if (queuedCoverChecks.has(seriesId)) return;
    queuedCoverChecks.add(seriesId);
    void libraryMutations
      .run([`series:${seriesId}`], () => {
        queuedCoverChecks.delete(seriesId);
        return checkRecoveredCover(seriesId);
      })
      .catch(() => {
        // The rows stay due; the next recovery of the series queues it again.
        queuedCoverChecks.delete(seriesId);
      });
  }

  /**
   * The one cover check of each Retry Family completed by recovery, under
   * `series:<id>`. Recorded on the family like `repairMergedCover`, so a later
   * retry or recovery does not repeat it. Never calls recovery itself.
   */
  async function checkRecoveredCover(seriesId: number): Promise<void> {
    const session = deps.kavita.current();
    if (!session) return;
    const due = coverCheckDue(
      incompleteMergeRows(session.connectionKey),
      session.connectionKey,
      seriesId
    );
    const latest = due.at(-1);
    if (!latest) return;
    await deps.covers.repairMissingCoverWithinLock(
      { id: seriesId, name: latest.state.seriesName },
      {
        jobId: latest.row.id,
        log: (level, message) => deps.jobs.log(latest.row.id, level, message),
      }
    );
    for (const { row, state } of due)
      persistMergeState(
        row.id,
        { mergeProtection: { ...state, coverCheckedSeriesId: seriesId } },
        invalidateCache
      );
  }

  /**
   * The incomplete merges of the connection that `seriesId` takes part in: as
   * their target or a source, or by its folder. A series a merge does not name
   * can match it by folder only if Kavita created the series after the merge
   * claimed protection (above its `seriesIdCeiling`); only then does matching
   * cost one Kavita series read. If Kavita cannot answer, the series is
   * treated as matching no merge by folder: the read is best effort, and the
   * merge stays pending for a later read. None touches the disk.
   */
  async function mergesOfSeries(session: KavitaMergeSession, seriesId: number) {
    const key = session.connectionKey;
    const rows = incompleteMergeRows(key).flatMap((row) => {
      const state = row.decoded.payload.mergeProtection;
      return state?.connectionKey === key ? [{ ...row, state }] : [];
    });
    const named = rows.filter(({ state }) =>
      seriesNamedBy(state).includes(seriesId)
    );
    const byFolder = rows.filter(
      ({ state }) =>
        !seriesNamedBy(state).includes(seriesId) &&
        (state.seriesIdCeiling === undefined ||
          seriesId > state.seriesIdCeiling)
    );
    if (!byFolder.length) return named;
    let kavitaFolder: string | null | undefined;
    try {
      kavitaFolder = (await session.getSeriesById(seriesId)).folderPath;
    } catch {
      return named;
    }
    const folder = kavitaFolder
      ? createPathTranslator(
          () => deps.settings.getDownloaderPaths().libraryPathMappings
        ).toHost(kavitaFolder)
      : undefined;
    return rows.filter(
      (row) =>
        named.includes(row) ||
        (!!folder &&
          byFolder.includes(row) &&
          sharesMergeFolder(row.state, folder))
    );
  }

  async function recoverSeriesWithinLock(seriesId: number): Promise<void> {
    const session = deps.kavita.current();
    if (!session) return;
    const key = session.connectionKey;
    const rows = await mergesOfSeries(session, seriesId);
    let completed = false;
    try {
      await completeLateMerges(session, seriesId, rows, () => {
        completed = true;
      });
    } finally {
      // Also after a failure: a family completed before it still gets its check.
      if (completed || coverCheckDue(rows, key, seriesId).length)
        queueRecoveredCoverCheck(seriesId);
    }
  }

  /**
   * Late-index recovery: finish the Retry Families whose published archives
   * Kavita now indexes under `seriesId`, reporting each one completed.
   */
  async function completeLateMerges(
    session: KavitaMergeSession,
    seriesId: number,
    rows: IncompleteMergeRows,
    onCompleted: () => void
  ): Promise<void> {
    const key = session.connectionKey;
    const paths = createPathTranslator(
      () => deps.settings.getDownloaderPaths().libraryPathMappings
    );
    const candidates = rows.flatMap((item) => {
      const state = item.decoded.payload.mergeProtection;
      return state?.connectionKey === key &&
        state.completedTargetSeriesId !== seriesId
        ? [{ ...item, state }]
        : [];
    });
    const onDisk = await mapLimit(candidates, 4, ({ state }) =>
      hasPublishedArchive(state)
    );
    const intents = candidates.filter((_, index) => onDisk[index]);
    if (!intents.length) return;
    const chapters = await session.getChaptersBySeries(seriesId);
    const indexed = new Set(
      await mapLimit(
        chapters.flatMap((chapter) =>
          (chapter.files ?? []).flatMap((file) =>
            file.filePath ? [paths.toHost(file.filePath)] : []
          )
        ),
        16,
        archiveResourceAsync
      )
    );
    const isIndexed = async (file: string) =>
      indexed.has(await archiveResourceAsync(file));
    for (const { row, decoded, state } of intents) {
      const { published, proposedArchives, recovered } =
        await indexedPublications(state, indexed);
      const publishedIndexed = await mapLimit(published, 16, (archive) =>
        isIndexed(archive.path)
      );
      if (!publishedIndexed.includes(true)) continue;
      if (decoded.validationError)
        throw new ProtectedMergeError(
          "Retained merge protection is invalid; repair it before syncing"
        );
      if (publishedIndexed.includes(false)) {
        throw new ProtectedMergeError(
          "An unfinished merge is still split between indexed series; retry it before syncing"
        );
      }
      if (deps.kavita.connectionKey() !== key)
        throw new ProtectedMergeError(
          "Kavita connection changed while recovering merge protection"
        );
      const checked = await resolveMergeAuthority(
        session,
        deps.kavita,
        deps.settings,
        {
          targetDir: state.targetDir,
          sourceFiles: published.map((archive) => archive.path),
          seriesName: state.seriesName,
        },
        { ...state, archives: proposedArchives }
      );
      if (checked.state.targetSeriesId !== seriesId) {
        throw new ProtectedMergeError(
          "Late merge target identity is ambiguous; rescan and retry before syncing"
        );
      }
      const policy = inheritFieldPoliciesOwned(
        seriesId,
        checked.state.inheritedFields,
        key,
        checked.state.policies
      );
      checked.state.inheritedFields = policy.lockedFields;
      checked.state.policies = [
        ...checked.state.policies.filter(
          (saved) => saved.seriesId !== seriesId
        ),
        {
          seriesId,
          revision: policy.revision,
          lockedFields: policy.lockedFields,
        },
      ];
      checked.state.completedTargetSeriesId = seriesId;
      for (const move of recovered)
        markPublished(checked.state, move.source, move.destination);
      const moved = new Map(
        (checked.state.moves ?? [])
          .filter((move) => move.status === "published")
          .map((move) => [move.source, move.destination])
      );
      const sourceFiles = decoded.payload.sourceFiles?.map(
        (file) => moved.get(file) ?? file
      );
      const restoredChapters = decoded.payload.chapters
        ? Object.fromEntries(
            Object.entries(decoded.payload.chapters).map(([file, number]) => [
              moved.get(file) ?? file,
              number,
            ])
          )
        : undefined;
      persistMergeState(
        row.id,
        {
          mergeProtection: checked.state,
          sourceFiles,
          chapters: restoredChapters,
        },
        invalidateCache
      );
      onCompleted();
    }
  }

  const jobLifecycleHook: JobTypeLifecycleHook = {
    hydrateState: hydrateMergeState,
    initialState: initialMergeState,
    stateForRetry: stateForMergeRetry,
    canClearFailed: canClearFailedMergeRow,
    onStopped: (jobId) => {
      deps.downloads.cancelByMergeJob(jobId);
    },
  };

  return {
    async preview(rawOrRequest: unknown): Promise<MergeProtectionPreview> {
      const session = requireSession("Kavita not configured", 503);
      const request = parseMergeProtectionRequest(rawOrRequest);
      const result = await resolveMergeAuthority(
        session,
        deps.kavita,
        deps.settings,
        request
      );
      return result.preview;
    },

    async registerMergedDownloads<TPrepared, TResult>(
      mergeFolder: string,
      steps: MergedDownloadRegistration<TPrepared, TResult>
    ): Promise<SyncOnly<TResult>> {
      const folder = mergeFolder.trim();
      if (!folder || /[\\/\u0000-\u001f\u007f]/.test(folder)) {
        throw new ProtectedMergeError(
          "mergeFolder must be a plain series name without control characters",
          400
        );
      }
      const session = requireSession(
        "Kavita is required to review merged download protection",
        409
      );
      const dl = deps.settings.getDownloaderPaths();
      if (!dl.downloadDirectory.trim()) {
        throw new ProtectedMergeError(
          "Set an output folder in Downloader settings before starting merged downloads",
          400
        );
      }
      const targetDir = await mergeFolderPath(
        path.resolve(dl.downloadDirectory),
        folder
      );
      const authorityCache = new MergeAuthorityCache(
        timing.kavitaCacheTtlMs,
        timing.now
      );
      const initial = await resolveMergeAuthority(
        session,
        deps.kavita,
        deps.settings,
        { targetDir, seriesName: folder },
        undefined,
        authorityCache
      );
      requireMergeAuthority(initial.preview);

      const prepared = await steps.prepare();

      const postSession = requireSession(
        "Kavita is required to review merged download protection",
        409
      );
      const rechecked = await resolveMergeAuthority(
        postSession,
        deps.kavita,
        deps.settings,
        {
          targetDir: initial.state.targetDir,
          seriesName: initial.state.seriesName,
        },
        initial.state,
        authorityCache
      );
      requireMergeAuthority(rechecked.preview);

      const commit = (ready: TPrepared): SyncOnly<TResult> => {
        // Synchronous turn: zero await between download inserts and durable merge_job_id linkage.
        // A download that was inserted but never linked would publish as an
        // unprotected plain download, so every failure path cancels it.
        const attached: AttachedMergeDownload[] = [];
        let open = true;
        const attach = (entry: AttachedMergeDownload) => {
          if (!open) {
            deps.downloads.cancel(entry.downloadId);
            throw new ProtectedMergeError(
              "Cannot attach downloads after merged registration has committed",
              409
            );
          }
          attached.push(entry);
        };
        try {
          const result = steps.enqueue(ready, attach);
          open = false;
          if (typeof readField(result, "then") === "function") {
            throw new ProtectedMergeError(
              "Merged download registration enqueue step must be synchronous",
              409
            );
          }
          if (attached.length > 0) {
            const plans = attached.map((entry) => ({
              source: entry.source,
              galleryId: entry.galleryId,
              title: entry.title,
              chapter: entry.chapter,
              allowDuplicate: entry.allowDuplicate,
              ...(entry.url ? { url: entry.url } : {}),
            }));
            const ids = Object.fromEntries(
              attached.map((entry) => [
                `${entry.source}:${entry.galleryId}`,
                entry.downloadId,
              ])
            );
            const jobId = deps.jobs.enqueueMergeJob(
              {
                targetDir: rechecked.state.targetDir,
                seriesName: rechecked.state.seriesName,
                downloads: plans,
              },
              { mergeProtection: rechecked.state, mergeDownloadIds: ids }
            );
            deps.downloads.attachToMergeJob(Object.values(ids), jobId);
          }
          return result;
        } catch (error) {
          open = false;
          // Try every cancel; one failure must not strand the rest or mask the cause.
          for (const entry of attached) {
            try {
              deps.downloads.cancel(entry.downloadId);
            } catch {
              /* The original error is the one the caller needs. */
            }
          }
          throw error;
        }
      };
      return steps.withEnqueue
        ? steps.withEnqueue(prepared, commit)
        : commit(prepared);
    },

    async guardDownloadPublication<T>(
      target: DownloadPublicationTarget,
      commit: () => Promise<T>,
      signal?: AbortSignal
    ): Promise<T> {
      const runGuard = async (): Promise<T> => {
        const current = deps.downloads.get(target.downloadId);
        const mergeJob =
          current?.mergeJobId != null
            ? deps.jobs.get(current.mergeJobId)
            : null;
        if (
          mergeJob &&
          (mergeJob.validationError ||
            mergeJob.status === "failed" ||
            mergeJob.status === "cancelled")
        ) {
          throw new Error(
            mergeJob.status === "cancelled"
              ? "Cancelled by user"
              : "Merge job cannot authorize this download publication; retry the merge after reviewing its failure"
          );
        }
        if (target.legacyMergeFolder || mergeJob) {
          const session = requireSession(
            "Kavita is required to verify merged download protection",
            409
          );
          const request: MergeProtectionRequest = mergeJob
            ? reviewRequestForJob(mergeJob)
            : {
                targetDir: target.targetDir,
                // The enclosing check means a request without a merge job has a legacy folder.
                seriesName: target.legacyMergeFolder ?? "",
              };
          const checked = await resolveMergeAuthority(
            session,
            deps.kavita,
            deps.settings,
            request,
            mergeJob?.payload.mergeProtection
          );
          requireMergeAuthority(checked.preview);
          if (mergeJob) {
            persistMergeState(
              mergeJob.id,
              { mergeProtection: checked.state },
              invalidateCache
            );
          }
        }
        return commit();
      };
      // Legacy direct-merge rows acquire library ownership strictly before archive ownership.
      if (target.legacyMergeFolder) {
        return libraryMutations.run(
          ["*"],
          async () =>
            archiveMutations.run(
              await Promise.all(
                [
                  target.targetDir,
                  ...(target.previousOutputPath
                    ? [target.previousOutputPath]
                    : []),
                ].map(archiveResourceAsync)
              ),
              runGuard,
              signal
            ),
          signal
        );
      }
      return runGuard();
    },

    async executeMergeJob(
      job: Job,
      log: LogFn,
      signal?: AbortSignal
    ): Promise<MergeJobResult> {
      await prepareMergeForPublication(job, log, signal);
      return libraryMutations.run(
        ["*"],
        async () => {
          checkCancelled(job.id, signal);
          libraryIndex.invalidateDuplicateLibrary();
          try {
            const command = parseJobCommand(job.type, job.payload);
            if (command.type !== "merge-series")
              throw new Error("Invalid merge command");
            job.payload = { ...job.payload, ...command.payload };
            const session = requireSession(
              "Kavita is not configured; protection cannot be verified"
            );
            // The global lock covers publication. Only the explicit rechecks
            // before cleanup/scan and after verification need fresh Kavita data.
            const authorityCache = new MergeAuthorityCache(
              Infinity,
              timing.now
            );
            const current = await resolveMergeAuthority(
              session,
              deps.kavita,
              deps.settings,
              reviewRequestForJob(job),
              job.payload.mergeProtection,
              authorityCache
            );
            requireMergeAuthority(current.preview);
            job.payload.mergeProtection = current.state;
            persistMergeState(
              job.id,
              { mergeProtection: current.state },
              invalidateCache
            );
            const targetId = current.state.targetSeriesId;
            const result = targetId
              ? await withMetadataHistory(
                  session,
                  targetId,
                  "merge-metadata",
                  job.payload.seriesName
                    ? { title: job.payload.seriesName }
                    : {},
                  (journal) =>
                    runFinalMerge(
                      session,
                      job,
                      log,
                      signal,
                      journal,
                      current,
                      authorityCache
                    ),
                  job.id
                )
              : await runFinalMerge(
                  session,
                  job,
                  log,
                  signal,
                  undefined,
                  current,
                  authorityCache
                );
            // After the merge's own history entry: the repair records its own.
            return await repairMergedCover(job, result, log, signal);
          } finally {
            libraryIndex.invalidateDuplicateLibrary();
          }
        },
        signal
      );
    },

    async recoverSeries(seriesId: number): Promise<void> {
      const session = deps.kavita.current();
      if (!session) return;
      const rows = await mergesOfSeries(session, seriesId);
      const pending = await mapLimit(rows, 4, ({ state }) =>
        hasPublishedArchive(state)
      );
      if (!pending.includes(true)) return;
      await libraryMutations.run([`series:${seriesId}`], () =>
        recoverSeriesWithinLock(seriesId)
      );
    },

    recoverSeriesWithinLock,
    jobLifecycleHook,
  };
}
