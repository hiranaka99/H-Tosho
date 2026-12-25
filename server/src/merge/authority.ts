import fs from "node:fs";
import path from "node:path";
import type {
  MergeProtectionPreview,
  MergeProtectionRequest,
  MergeProtectionSeries,
  MergeProtectionState,
} from "../contracts/mergeProtection.js";
import { PROTECTABLE_FIELDS } from "../contracts/metadata.js";
import { kavitaNormalizeName } from "../kavita/client.js";
import { createPathTranslator } from "../kavita/libraryPaths.js";
import type { KavitaChapterDto } from "../kavita/types.js";
import {
  listCbzFilesAsync,
  readComicInfo,
  resolveExistingFileAsync,
} from "../lib/cbz.js";
import { comicInfoSeries } from "../lib/comicInfoRestore.js";
import { mapLimit } from "../lib/http.js";
import { archiveResourceAsync } from "../lib/mutations.js";
import {
  lastSegment,
  pathContains,
  pathExists,
  realpathJs,
} from "../lib/paths.js";
import { getFieldPolicies } from "../services/fieldPolicies.js";
import {
  ProtectedMergeError,
  type KavitaMergePort,
  type KavitaMergeSession,
  type MergeSettingsPort,
} from "./types.js";
import { errnoCode, isPositiveId, isRecord } from "../contracts/guards.js";

/** Resolve existing ancestors too: a not-yet-created child can still escape through a symlink. */
export async function canonicalMergePath(file: string): Promise<string> {
  let ancestor = path.resolve(file);
  const suffix: string[] = [];
  while (!(await pathExists(ancestor))) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  let real = ancestor;
  try {
    real = await realpathJs(ancestor);
  } catch {
    /* Unreadable: compare the path as given. */
  }
  return path.join(real, ...suffix);
}

/** Memoize an async path lookup for the lifetime of the returned function. */
function memoize<T>(
  lookup: (file: string) => Promise<T>
): (file: string) => Promise<T> {
  const known = new Map<string, Promise<T>>();
  return (file) => {
    let hit = known.get(file);
    if (!hit) {
      hit = lookup(file);
      known.set(file, hit);
    }
    return hit;
  };
}

async function filterAsync<T>(
  items: readonly T[],
  keep: (item: T) => Promise<boolean>
): Promise<T[]> {
  const kept = await mapLimit(items, 16, keep);
  return items.filter((_, index) => kept[index]);
}

const libraryFolders = (library?: { paths?: string[]; path?: string }) =>
  library?.paths ?? (library?.path ? [library.path] : []);

export function parseMergeProtectionRequest(
  value: unknown
): MergeProtectionRequest {
  if (!isRecord(value))
    throw new ProtectedMergeError("Invalid merge protection request", 400);
  const body = value;
  if (
    Object.keys(body).some(
      (key) =>
        ![
          "seriesId",
          "sourceSeriesIds",
          "sourceFiles",
          "targetDir",
          "seriesName",
        ].includes(key)
    )
  ) {
    throw new ProtectedMergeError("Unknown merge protection field", 400);
  }
  if (body.seriesId !== undefined && !isPositiveId(body.seriesId))
    throw new ProtectedMergeError("Invalid target series", 400);
  if (
    body.sourceSeriesIds !== undefined &&
    (!Array.isArray(body.sourceSeriesIds) ||
      body.sourceSeriesIds.length > 500 ||
      !body.sourceSeriesIds.every(isPositiveId) ||
      new Set(body.sourceSeriesIds).size !== body.sourceSeriesIds.length)
  ) {
    throw new ProtectedMergeError(
      "Choose up to 500 unique positive source series IDs",
      400
    );
  }
  if (
    body.sourceFiles !== undefined &&
    (!Array.isArray(body.sourceFiles) ||
      body.sourceFiles.some(
        (file) =>
          typeof file !== "string" ||
          !path.isAbsolute(file) ||
          file.includes("\0")
      ))
  ) {
    throw new ProtectedMergeError("Invalid source archive paths", 400);
  }
  if (
    body.targetDir !== undefined &&
    (typeof body.targetDir !== "string" ||
      !path.isAbsolute(body.targetDir) ||
      body.targetDir.includes("\0"))
  ) {
    throw new ProtectedMergeError("An absolute target folder is required", 400);
  }
  if (
    body.seriesName !== undefined &&
    (typeof body.seriesName !== "string" ||
      !body.seriesName.trim() ||
      /[\u0000-\u001f\u007f]/.test(body.seriesName))
  ) {
    throw new ProtectedMergeError("Invalid merged series name", 400);
  }
  if (!body.seriesId && !body.targetDir)
    throw new ProtectedMergeError("Choose a merge target", 400);
  return {
    ...body,
    ...(typeof body.seriesName === "string"
      ? { seriesName: body.seriesName.trim() }
      : {}),
  };
}

type MergeLibraries = Awaited<ReturnType<KavitaMergeSession["getLibraries"]>>;
type MergeSeriesList = Awaited<ReturnType<KavitaMergeSession["getSeries"]>>;

/**
 * Scoped to one merge step. Field Policies and archive paths are checked on each
 * resolution. ComicInfo reuse depends on the archive, independent of Kavita.
 */
export class MergeAuthorityCache {
  private plainFolder = isPlainFolder;
  private readonly archives = new Map<
    string,
    { stat: fs.Stats; xml: string | null }
  >();
  private readonly librariesStore: ReuseStore<MergeLibraries>;
  private readonly seriesStore: ReuseStore<MergeSeriesList>;
  private readonly chaptersStore: ReuseStore<KavitaChapterDto[]>;
  constructor(ttlMs = 5_000, now: () => number = Date.now) {
    // Outside the locked commit, links can change while preparing downloads.
    if (ttlMs === Infinity) this.plainFolder = memoize(isPlainFolder);
    this.librariesStore = new ReuseStore(ttlMs, now);
    this.seriesStore = new ReuseStore(ttlMs, now);
    this.chaptersStore = new ReuseStore(ttlMs, now);
  }

  /** A lexical mismatch can rule out a folder only if no component is a link. */
  async plainDirectoryKey(
    folder: string,
    roots: ReadonlyMap<string, string>
  ): Promise<string | null> {
    const tail: string[] = [];
    let dir = folder;
    let root = roots.get(dir);
    while (root === undefined) {
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      tail.push(dir);
      dir = parent;
      root = roots.get(dir);
    }
    for (const component of tail) {
      if (!(await this.plainFolder(component))) return null;
    }
    const local = path.join(root, path.relative(dir, folder));
    return process.platform === "win32" ? local.toLowerCase() : local;
  }

  async comicInfo(file: string): Promise<string | null> {
    const hit = this.archives.get(file);
    if (hit) {
      const current = await fs.promises.stat(file);
      if (
        current.mtimeMs === hit.stat.mtimeMs &&
        current.size === hit.stat.size &&
        current.ctimeMs === hit.stat.ctimeMs &&
        current.dev === hit.stat.dev &&
        current.ino === hit.stat.ino
      )
        return hit.xml;
    }
    // Take the stamp from the handle being read, even if the path is replaced.
    const handle = await fs.promises.open(file, "r");
    try {
      const stat = await handle.stat();
      const xml = await readComicInfo({ path: file, handle, stat });
      this.archives.set(file, { stat, xml });
      return xml;
    } finally {
      await handle.close();
    }
  }

  clearKavita(): void {
    this.plainFolder = memoize(isPlainFolder);
    this.librariesStore.clear();
    this.seriesStore.clear();
    this.chaptersStore.clear();
  }

  load(
    connection: string,
    seriesId: number,
    fetch: () => Promise<KavitaChapterDto[]>
  ): Promise<KavitaChapterDto[]> {
    return this.chaptersStore.reuse(seriesId, connection, fetch);
  }

  libraries(
    connection: string,
    fetch: () => Promise<MergeLibraries>
  ): Promise<MergeLibraries> {
    return this.librariesStore.reuse(0, connection, fetch);
  }

  series(
    connection: string,
    libraryId: number,
    fetch: () => Promise<MergeSeriesList>
  ): Promise<MergeSeriesList> {
    return this.seriesStore.reuse(libraryId, connection, fetch);
  }
}

async function isPlainFolder(dir: string): Promise<boolean> {
  try {
    return !(await fs.promises.lstat(dir)).isSymbolicLink();
  } catch (error) {
    // Missing descendants use their nearest existing ancestor's identity.
    return errnoCode(error) === "ENOENT";
  }
}

/** One kind of Kavita response, keyed by id; a failed fetch is never reused. */
class ReuseStore<T> {
  private entries = new Map<
    number,
    { at: number; connection: string; value: Promise<T> }
  >();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(ttlMs: number, now: () => number) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  clear(): void {
    this.entries.clear();
  }

  reuse(key: number, connection: string, fetch: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (
      hit &&
      hit.connection === connection &&
      this.now() - hit.at <= this.ttlMs
    )
      return hit.value;
    const entry = { at: this.now(), connection, value: fetch() };
    this.entries.set(key, entry);
    entry.value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return entry.value;
  }
}

export interface ResolvedMergeAuthority {
  preview: MergeProtectionPreview;
  state: MergeProtectionState;
  targetDir: string;
  libraryId?: number;
}

/** Read-only authority resolution. Folder/name hints alone never establish archive ownership. */
export async function resolveMergeAuthority(
  session: KavitaMergeSession,
  kavitaPort: KavitaMergePort,
  settings: MergeSettingsPort,
  request: MergeProtectionRequest,
  previous?: MergeProtectionState,
  authorityCache = new MergeAuthorityCache()
): Promise<ResolvedMergeAuthority> {
  const key = session.connectionKey;
  if (!key || (previous && previous.connectionKey !== key)) {
    throw new ProtectedMergeError(
      "Kavita connection changed; reload the merge review"
    );
  }
  const dl = settings.getDownloaderPaths();
  const paths = createPathTranslator(() => dl.libraryPathMappings);
  const exists = memoize(pathExists);
  const canonical = memoize(canonicalMergePath);
  const cachedResource = memoize(archiveResourceAsync);
  const libraries = await authorityCache.libraries(key, () =>
    session.getLibraries()
  );
  const downloadKey = dl.downloadDirectory
    ? await cachedResource(path.resolve(dl.downloadDirectory))
    : undefined;
  const nativeFolders = await filterAsync(
    libraries.flatMap(libraryFolders),
    async (root) =>
      path.isAbsolute(root) &&
      ((await exists(root)) ||
        (downloadKey !== undefined &&
          (await cachedResource(root)) === downloadKey))
  );
  const nativeRoots = await Promise.all(nativeFolders.map(canonical));
  const canonicalNativeRoots = new Map(
    nativeFolders.map((folder, i) => [path.resolve(folder), nativeRoots[i]])
  );
  const map = async (file: string): Promise<string | null> => {
    const mapped = paths.toHostOrNull(file);
    if (mapped !== null) return mapped;
    if (!path.isAbsolute(file)) return null;
    if (await exists(file)) return file;
    const resolved = await canonical(file);
    return nativeRoots.some((root) => pathContains(root, resolved))
      ? file
      : null;
  };
  const libraryRoots = (
    await mapLimit(libraries.flatMap(libraryFolders), 16, map)
  ).filter((root): root is string => !!root);
  const rootFolders = [...libraryRoots, ...paths.hostRoots()].map((root) =>
    path.resolve(root)
  );
  const roots = await Promise.all(rootFolders.map(canonical));
  const canonicalRoots = new Map(
    rootFolders.map((folder, i) => [folder, roots[i]])
  );
  if (dl.downloadDirectory) roots.push(await canonical(dl.downloadDirectory));
  const allowed = async (file: string) => {
    const resolved = await canonical(file);
    return roots.some((root) => pathContains(root, resolved));
  };
  const all = (
    await Promise.all(
      libraries.map(async (library) =>
        (
          await authorityCache.series(key, library.id, () =>
            session.getSeries(library.id)
          )
        ).map((series) => ({
          ...series,
          libraryId: library.id,
        }))
      )
    )
  ).flat();
  if (
    libraries.some((library) => !isPositiveId(library.id)) ||
    all.some(
      (series) => !isPositiveId(series.id) || !isPositiveId(series.libraryId)
    ) ||
    new Set(libraries.map((library) => library.id)).size !== libraries.length ||
    new Set(all.map((series) => series.id)).size !== all.length
  ) {
    throw new ProtectedMergeError(
      "Kavita returned an invalid or ambiguous library/series identity",
      502
    );
  }
  const seriesDirectory = async (
    series: (typeof all)[number]
  ): Promise<string | null> => {
    const { folderPath } = series;
    if (!folderPath) return null;
    const absolute = await map(folderPath);
    if (absolute) return absolute;
    if (path.isAbsolute(folderPath)) return null;
    const library = libraries.find((lib) => lib.id === series.libraryId);
    const candidates: string[] = [];
    for (const root of libraryFolders(library)) {
      const local = await map(root);
      const candidate = local
        ? path.resolve(local, ...folderPath.split(/[\\/]/))
        : null;
      if (candidate && (await allowed(candidate))) candidates.push(candidate);
    }
    if (candidates.length > 1)
      throw new ProtectedMergeError(
        "Series folder mapping is ambiguous; configure one authoritative library mapping"
      );
    return candidates[0] ?? null;
  };

  const xmlCache = new Map<string, string | null>();
  const cachedReadComicInfo = async (file: string): Promise<string | null> => {
    const resourceKey = await cachedResource(file);
    const cached = xmlCache.get(resourceKey);
    if (cached !== undefined) return cached;
    const xml = await authorityCache.comicInfo(file);
    xmlCache.set(resourceKey, xml);
    return xml;
  };

  let target =
    request.seriesId === undefined
      ? undefined
      : all.find((series) => series.id === request.seriesId);
  if (
    request.seriesId !== undefined &&
    !target &&
    previous?.targetSeriesId !== request.seriesId &&
    !previous?.identities.some(
      (identity) => identity.seriesId === request.seriesId
    )
  ) {
    throw new ProtectedMergeError(
      "Target series no longer exists; refresh the merge review"
    );
  }
  let targetDir = request.targetDir;
  if (target) {
    const mapped = await seriesDirectory(target);
    if (!mapped || !(await allowed(mapped)) || !(await exists(mapped))) {
      throw new ProtectedMergeError(
        "Could not locate the indexed target folder; check library mappings"
      );
    }
    if (
      targetDir &&
      (await cachedResource(targetDir)) !== (await cachedResource(mapped))
    ) {
      throw new ProtectedMergeError(
        "Target folder does not match the selected series"
      );
    }
    targetDir = mapped;
  }
  targetDir ??= previous?.targetDir;
  const chosenDir = targetDir;
  if (
    !chosenDir ||
    !(await allowed(chosenDir)) ||
    (await Promise.all(roots.map(cachedResource))).includes(
      await cachedResource(chosenDir)
    )
  ) {
    throw new ProtectedMergeError(
      "Target must be inside an allowed library or output folder, not the root itself"
    );
  }
  targetDir = await canonical(chosenDir);
  if (
    previous &&
    (await cachedResource(previous.targetDir)) !==
      (await cachedResource(targetDir))
  ) {
    throw new ProtectedMergeError(
      "Merge destination changed; refresh the review"
    );
  }

  const targetFiles = await listCbzFilesAsync(targetDir);
  const sourceFiles = [...new Set(request.sourceFiles ?? [])];
  const seriesDirs = new Map<(typeof all)[number], string | null>();
  const pathsToResolve = new Set<string>([
    ...roots,
    targetDir,
    ...targetFiles,
    ...sourceFiles,
    ...sourceFiles.map((file) => path.dirname(file)),
    ...(previous?.targetDir ? [previous.targetDir] : []),
    ...(previous?.archives.flatMap((item) => [
      item.path,
      path.dirname(item.path),
    ]) ?? []),
    ...(previous?.moves?.flatMap((move) => [
      move.destination,
      path.dirname(move.destination),
      path.dirname(move.source),
    ]) ?? []),
    ...(previous?.identities.flatMap((identity) =>
      identity.folderPath ? [identity.folderPath] : []
    ) ?? []),
  ]);
  await mapLimit([...pathsToResolve], 16, cachedResource);

  const targetValues = new Set<string>();
  const incoming = new Set(
    await Promise.all(
      [
        ...sourceFiles,
        ...(previous?.archives.map((archive) => archive.path) ?? []),
        ...(previous?.moves?.map((move) => move.destination) ?? []),
      ].map(cachedResource)
    )
  );
  await mapLimit(
    await filterAsync(
      targetFiles,
      async (file) => !incoming.has(await cachedResource(file))
    ),
    6,
    async (file) => {
      const xml = await cachedReadComicInfo(file);
      const value = comicInfoSeries(xml);
      if (value) targetValues.add(value);
    }
  );

  const explicitIds = new Set<number>([
    ...(request.seriesId !== undefined ? [request.seriesId] : []),
    ...(request.sourceSeriesIds ?? []),
    ...(previous?.targetSeriesId !== undefined
      ? [previous.targetSeriesId]
      : []),
    ...(previous?.completedTargetSeriesId !== undefined
      ? [previous.completedTargetSeriesId]
      : []),
    ...(previous?.sourceSeriesIds ?? []),
    ...(previous?.identities.map((identity) => identity.seriesId) ?? []),
    ...(previous?.archives.flatMap((archive) =>
      archive.seriesId !== undefined ? [archive.seriesId] : []
    ) ?? []),
  ]);
  const relevantDirResources = await Promise.all(
    [
      ...new Set([
        targetDir,
        ...sourceFiles.map((file) => path.dirname(file)),
        ...(previous?.archives.map((archive) => path.dirname(archive.path)) ??
          []),
        ...(previous?.moves?.map((move) => path.dirname(move.destination)) ??
          []),
      ]),
    ].map(cachedResource)
  );
  const candidateNames = new Set<string>(
    [
      request.seriesName,
      previous?.seriesName,
      lastSegment(targetDir),
      ...sourceFiles.map((file) => lastSegment(path.dirname(file))),
      ...targetValues,
    ]
      .filter((name): name is string => !!name)
      .map(kavitaNormalizeName)
      .filter(Boolean)
  );
  const overlaps = (dir: string) =>
    relevantDirResources.some(
      (rel) => pathContains(rel, dir) || pathContains(dir, rel)
    );
  const folderHint = async (item: (typeof all)[number]) => {
    const folder = item.folderPath;
    if (!folder) return null;
    const mapped = paths.toHostOrNull(folder);
    if (mapped) return authorityCache.plainDirectoryKey(mapped, canonicalRoots);
    // As in map(), a missing absolute path is usable only under a native root.
    if (path.isAbsolute(folder))
      return authorityCache.plainDirectoryKey(
        path.resolve(folder),
        canonicalNativeRoots
      );
    const folders = libraryFolders(
      libraries.find((lib) => lib.id === item.libraryId)
    );
    if (folders.length !== 1) return null;
    const root = paths.toHost(folders[0]);
    if (!canonicalRoots.has(path.resolve(root))) return null;
    return authorityCache.plainDirectoryKey(
      path.resolve(root, ...folder.split(/[\\/]/)),
      canonicalRoots
    );
  };
  const candidateSeries = await filterAsync(all, async (item) => {
    const known =
      explicitIds.has(item.id) ||
      candidateNames.has(kavitaNormalizeName(item.name));
    if (!known) {
      const dirKey = await folderHint(item);
      if (dirKey && !overlaps(dirKey)) return false;
    }
    const dir = await seriesDirectory(item);
    seriesDirs.set(item, dir);
    return known || !dir || overlaps(await cachedResource(dir));
  });

  const indexed = new Map<string, number>();
  const chapterBatches = await mapLimit(candidateSeries, 8, async (series) => ({
    seriesId: series.id,
    chapters: await authorityCache.load(key, series.id, () =>
      session.getChaptersBySeries(series.id)
    ),
  }));
  const indexedFiles: { seriesId: number; local: string }[] = [];
  for (const { seriesId, chapters } of chapterBatches) {
    for (const chapter of chapters) {
      for (const file of chapter.files ?? []) {
        if (!file.filePath)
          throw new ProtectedMergeError(
            "Kavita returned an archive without a path; review cannot establish protection"
          );
        const local = await map(file.filePath);
        if (!local)
          throw new ProtectedMergeError(
            "Map Kavita library paths before reviewing this merge"
          );
        indexedFiles.push({ seriesId, local });
      }
    }
  }
  await mapLimit(
    [...new Set(indexedFiles.map((item) => item.local))],
    16,
    cachedResource
  );
  for (const { seriesId, local } of indexedFiles) {
    const identity = await cachedResource(local);
    const owner = indexed.get(identity);
    if (owner !== undefined && owner !== seriesId) {
      throw new ProtectedMergeError(
        "An archive is indexed under multiple series; rescan Kavita before merging"
      );
    }
    indexed.set(identity, seriesId);
  }

  const targetOwners = new Set(
    (await Promise.all(targetFiles.map(cachedResource)))
      .map((identity) => indexed.get(identity))
      .filter((id): id is number => id !== undefined)
  );
  if (target) targetOwners.add(target.id);
  if (targetOwners.size > 1)
    throw new ProtectedMergeError(
      "Target folder contains multiple indexed series; resolve their grouping before merging"
    );
  if (!target && targetOwners.size)
    target = all.find((series) => series.id === [...targetOwners][0]);
  if (!target) {
    const targetKey = await cachedResource(targetDir);
    const candidates = await filterAsync(candidateSeries, async (series) => {
      const local = seriesDirs.get(series) ?? null;
      return local !== null && (await cachedResource(local)) === targetKey;
    });
    if (candidates.length > 1)
      throw new ProtectedMergeError(
        "Multiple indexed series share this target folder; rescan and resolve grouping first"
      );
    target = candidates[0];
  }

  const savedArchives = new Map(
    await Promise.all(
      (previous?.archives ?? []).map(
        async (item) =>
          [await cachedResource(item.path), item.seriesId] as const
      )
    )
  );
  const archives: MergeProtectionState["archives"] = [];
  const sourceIds = new Set(previous?.sourceSeriesIds ?? []);
  let unassociatedArchives = 0;
  for (const file of sourceFiles) {
    if (
      !(await allowed(file)) ||
      !(await resolveExistingFileAsync(file)) ||
      !file.toLowerCase().endsWith(".cbz")
    ) {
      throw new ProtectedMergeError(
        `Source archive is missing or outside allowed folders: ${file}`
      );
    }
    const identity = await cachedResource(file);
    const current = indexed.get(identity);
    const saved = savedArchives.get(identity);
    if (
      saved !== undefined &&
      current !== undefined &&
      current !== saved &&
      current !== target?.id &&
      current !== previous?.targetSeriesId &&
      current !== previous?.completedTargetSeriesId
    ) {
      throw new ProtectedMergeError(
        "Archive ownership changed since this merge began"
      );
    }
    const owner = saved ?? current;
    archives.push({
      path: await canonical(file),
      ...(owner === undefined ? {} : { seriesId: owner }),
    });
    if (owner !== undefined && owner !== target?.id) sourceIds.add(owner);
    if (owner === undefined) unassociatedArchives++;
  }
  for (const id of request.sourceSeriesIds ?? []) {
    if (
      !archives.some((file) => file.seriesId === id) &&
      !previous?.sourceSeriesIds.includes(id)
    ) {
      throw new ProtectedMergeError(
        "Selected source series does not own an incoming indexed archive; refresh the file list"
      );
    }
  }
  if (!request.seriesName && targetValues.size > 1) {
    throw new ProtectedMergeError(
      "Target archives disagree on ComicInfo.Series; choose a name after reviewing their protection"
    );
  }
  const seriesName =
    request.seriesName ??
    [...targetValues][0] ??
    previous?.seriesName ??
    target?.name ??
    lastSegment(targetDir);
  const series: MergeProtectionSeries[] = [];
  const policies = new Map(
    previous?.policies.map((policy) => [policy.seriesId, policy]) ?? []
  );
  const relevant = new Set([
    ...sourceIds,
    ...(target ? [target.id] : []),
    ...(previous?.targetSeriesId ? [previous.targetSeriesId] : []),
  ]);
  const policyMap = getFieldPolicies([...relevant]);
  const identities = new Map(
    previous?.identities.map((identity) => [identity.seriesId, identity]) ?? []
  );
  for (const id of relevant) {
    const live = all.find((item) => item.id === id);
    const policy = policyMap.get(id) ?? { lockedFields: [], revision: 0 };
    if (live) {
      const folder = seriesDirs.get(live) ?? null;
      const identity = identities.get(id);
      const targetKey = await cachedResource(targetDir);
      const ownArchiveKeys = await Promise.all(
        archives
          .filter((archive) => archive.seriesId === id)
          .map((archive) => cachedResource(archive.path))
      );
      const regrouped =
        id === target?.id &&
        !!folder &&
        (await cachedResource(folder)) === targetKey &&
        ownArchiveKeys.some(
          (archiveKey) =>
            pathContains(targetKey, archiveKey) &&
            indexed.get(archiveKey) === id
        );
      if (
        identity &&
        (identity.libraryId !== live.libraryId ||
          (identity.folderPath &&
            (!folder ||
              (await cachedResource(identity.folderPath)) !==
                (await cachedResource(folder))))) &&
        !regrouped
      ) {
        throw new ProtectedMergeError(
          "Indexed series identity changed since this merge began; refresh before retrying"
        );
      }
      identities.set(id, {
        seriesId: id,
        libraryId: live.libraryId,
        ...(folder ? { folderPath: await canonical(folder) } : {}),
      });
    }
    const old = policies.get(id);
    // Retained evidence remains necessary after Kavita deletes/reassigns a source ID.
    const lockedFields =
      policy.revision === 0 && old ? old.lockedFields : policy.lockedFields;
    policies.set(id, { seriesId: id, revision: policy.revision, lockedFields });
    const role =
      id === target?.id || id === previous?.targetSeriesId
        ? "target"
        : "source";
    let titleChange =
      role === "source"
        ? !!live && live.name !== seriesName
        : !!request.seriesName && !!live && live.name !== seriesName;
    const affected = archives
      .filter((file) => file.seriesId === id)
      .map((file) => file.path);
    if (role === "target" && request.seriesName) affected.push(...targetFiles);
    const affectedXml = await mapLimit(
      [...new Set(affected)],
      6,
      cachedReadComicInfo
    );
    if (affectedXml.some((xml) => comicInfoSeries(xml) !== seriesName))
      titleChange = true;
    series.push({
      seriesId: id,
      libraryId: live?.libraryId ?? previous?.libraryId ?? 0,
      name: live?.name ?? `Previous source series #${id}`,
      role,
      titleChange,
      lockedFields,
      revision: policy.revision,
    });
  }

  const inheritedFields = PROTECTABLE_FIELDS.filter((field) =>
    [...policies.values()].some((policy) => policy.lockedFields.includes(field))
  );
  if (kavitaPort.connectionKey() !== key)
    throw new ProtectedMergeError(
      "Kavita connection changed during merge review"
    );
  const warnings = unassociatedArchives
    ? [
        `${unassociatedArchives} incoming archive(s) have no indexed series policy. New downloads are also outside source series protection until indexed.`,
      ]
    : [];
  const blocked = series.filter(
    (item) => item.titleChange && item.lockedFields.includes("title")
  );
  if (blocked.length) {
    warnings.push(
      "A protected title would change in ComicInfo.Series or Kavita. Explicitly unlock each affected title, then refresh this review."
    );
  }
  const canonicalTarget = await canonical(targetDir);
  const containingLibraries = await filterAsync(libraries, async (lib) => {
    for (const root of libraryFolders(lib)) {
      const local = await map(root);
      if (local && pathContains(await canonical(local), canonicalTarget))
        return true;
    }
    return false;
  });
  if (containingLibraries.length > 1) {
    throw new ProtectedMergeError(
      "Multiple Kavita libraries contain this target folder; choose an unambiguous mapped library before merging"
    );
  }
  const libraryId = target?.libraryId ?? containingLibraries[0]?.id;
  const indexable =
    libraryId !== undefined || (!sourceIds.size && !inheritedFields.length);
  if (libraryId === undefined) {
    warnings.push(
      indexable
        ? "This output folder is outside mapped Kavita libraries. These unassociated archives can be merged locally, but no indexed series or inherited policy is claimed."
        : "Choose a mapped Kavita library folder before merging indexed sources or inheriting protection."
    );
  }
  const state: MergeProtectionState = {
    connectionKey: key,
    sourceSeriesIds: [...sourceIds],
    targetSeriesId: target?.id ?? previous?.targetSeriesId,
    policies: [...policies.values()],
    inheritedFields,
    seriesName,
    targetDir,
    libraryId,
    // A retry keeps the first claim's ceiling: series Kavita created since
    // could hold the family's published archives.
    seriesIdCeiling:
      previous?.seriesIdCeiling ??
      (previous
        ? undefined
        : all.reduce((highest, item) => Math.max(highest, item.id), 0)),
    archives,
    identities: [...identities.values()],
    completedTargetSeriesId: previous?.completedTargetSeriesId,
    coverCheckedSeriesId: previous?.coverCheckedSeriesId,
    rootJobId: previous?.rootJobId,
    sourceAliases: previous?.sourceAliases,
    moves: previous?.moves,
  };
  return {
    preview: {
      series,
      inheritedFields,
      unassociatedArchives,
      canQueue: !blocked.length && indexable,
      warnings,
    },
    state,
    targetDir,
    libraryId,
  };
}

export function requireMergeAuthority(preview: MergeProtectionPreview): void {
  if (!preview.canQueue) {
    throw new ProtectedMergeError(
      preview.warnings.join(" ") ||
        "Merge protection could not be verified; refresh the review before queueing or retrying"
    );
  }
}
