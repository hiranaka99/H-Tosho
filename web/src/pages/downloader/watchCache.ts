import type { QueryClient } from "@tanstack/react-query";
import type {
  WatchedGalleryFeed,
  WatchedSearchFolder,
  WatchedSearchSummary,
} from "../../../../server/src/contracts/following";
import { queryKeys } from "../../lib/queryKeys";
import { isRecord } from "../../../../server/src/contracts/guards";

/**
 * The cached watch listings: the slim one (Search and Following) and the one
 * with latest finds (Manage watches). An edit writes both, each in its own shape.
 */
const WATCH_LISTINGS = [
  queryKeys.watchedSearchSummaries(),
  queryKeys.watchedSearchesWithResults(),
] as const;

/** The fields a watch edit can change; never its latest finds. */
export type WatchFields = Partial<Omit<WatchedSearchSummary, "id">>;

/**
 * Merges fields into one watch in every cached listing, keeping the identity
 * of every other watch so memoized rows stay put. `accept` sees the cached
 * watch and may refuse the write (for one a newer save already replaced).
 */
function patchCachedWatch(
  qc: QueryClient,
  id: number,
  fields: WatchFields,
  accept: (cached: WatchedSearchSummary) => boolean = () => true
): void {
  for (const key of WATCH_LISTINGS)
    qc.setQueryData<WatchedSearchSummary[]>(key, (current) =>
      current?.map((watch) =>
        watch.id === id && accept(watch) ? { ...watch, ...fields } : watch
      )
    );
}

/** A watch's listing fields, without its latest finds. */
function summaryFields(
  watch: WatchedSearchSummary & { lastResults?: unknown }
): WatchFields {
  const { id: _id, lastResults: _lastResults, ...fields } = watch;
  return fields;
}

/**
 * Shows a watch edit at once. Returns the undo for a failed request, which
 * restores the watch unless a newer save has replaced it meanwhile.
 */
export function editCachedWatch(
  qc: QueryClient,
  watch: WatchedSearchSummary,
  fields: WatchFields
): () => void {
  // A listing fetched before the edit must not land on top of it.
  for (const key of WATCH_LISTINGS) void qc.cancelQueries({ queryKey: key });
  const before = summaryFields(watch);
  const shownRevision = fields.revision ?? watch.revision;
  patchCachedWatch(qc, watch.id, fields);
  return () =>
    patchCachedWatch(
      qc,
      watch.id,
      before,
      (cached) => cached.revision === shownRevision
    );
}

/** Writes a watch the server returned into every listing, unless a newer one is cached. */
export function writeCachedWatch(
  qc: QueryClient,
  saved: WatchedSearchSummary
): void {
  patchCachedWatch(
    qc,
    saved.id,
    summaryFields(saved),
    (cached) => cached.revision <= saved.revision
  );
}

/**
 * Moves watches between folders in every cached Following feed page, so its
 * Folder and Watch filters follow without a refetch. Returns the undo.
 */
export function moveFeedWatches(
  qc: QueryClient,
  moves: ReadonlyMap<number, number | null>
): () => void {
  const before = new Map<number, number | null>();
  const write = (target: ReadonlyMap<number, number | null>) =>
    qc.setQueriesData<WatchedGalleryFeed>(
      { queryKey: queryKeys.watchedGalleryFeed() },
      (feed) =>
        feed && {
          ...feed,
          watches: feed.watches.map((watch) => {
            if (watch.removed || !target.has(watch.id)) return watch;
            if (!before.has(watch.id)) before.set(watch.id, watch.folderId);
            return { ...watch, folderId: target.get(watch.id) ?? null };
          }),
        }
    );
  write(moves);
  return () => write(new Map(before));
}

/**
 * Refreshes only the Following feed pages filtered by folder: the ones whose
 * finds change when a watch changes folder. Other pages keep their finds.
 */
export function refreshFolderFeeds(qc: QueryClient): Promise<void> {
  return qc.invalidateQueries({
    queryKey: queryKeys.followingFeed(),
    // A page's key is followingFeed(filters, page).
    predicate: (query) => {
      const filters = query.queryKey[2];
      return isRecord(filters) && filters.folderId !== undefined;
    },
  });
}

const FOLDERS = queryKeys.watchedSearchFolders();

/** Folders in their saved order, as the folder listing returns them. */
function inOrder(folders: WatchedSearchFolder[]): WatchedSearchFolder[] {
  return folders.toSorted((a, b) => a.position - b.position || a.id - b.id);
}

function sameFolder(a: WatchedSearchFolder, b: WatchedSearchFolder): boolean {
  return (
    a.name === b.name &&
    a.position === b.position &&
    a.revision === b.revision &&
    a.updatedAt === b.updatedAt
  );
}

/**
 * Shows a folder change at once. Returns the undo for a failed request: it
 * restores only the folders this change wrote, so another change made in the
 * meantime stays.
 */
export function editCachedFolders(
  qc: QueryClient,
  change: (folders: WatchedSearchFolder[]) => WatchedSearchFolder[]
): () => void {
  void qc.cancelQueries({ queryKey: FOLDERS });
  const current = qc.getQueryData<WatchedSearchFolder[]>(FOLDERS) ?? [];
  const next = inOrder(change(current));
  const before = new Map(current.map((folder) => [folder.id, folder]));
  const kept = new Set(next.map((folder) => folder.id));
  const removed = current.filter((folder) => !kept.has(folder.id));
  const written = new Map(
    next
      .filter((folder) => before.get(folder.id) !== folder)
      .map((folder) => [folder.id, folder])
  );
  qc.setQueryData(FOLDERS, next);
  return () =>
    qc.setQueryData<WatchedSearchFolder[]>(FOLDERS, (list) => {
      if (!list) return list;
      const restored = list.flatMap((folder) => {
        // Compared by value: the cache copies what it is given.
        const mine = written.get(folder.id);
        if (!mine || !sameFolder(mine, folder)) return [folder];
        const original = before.get(folder.id);
        return original ? [original] : [];
      });
      for (const folder of removed)
        if (!restored.some((item) => item.id === folder.id))
          restored.push(folder);
      return inOrder(restored);
    });
}

/**
 * Writes a folder the server returned, in place of `replaces` (a folder shown
 * before it was saved) or of its older self.
 */
export function writeCachedFolder(
  qc: QueryClient,
  saved: WatchedSearchFolder,
  replaces = saved.id
): void {
  qc.setQueryData<WatchedSearchFolder[]>(
    FOLDERS,
    (list) =>
      list &&
      inOrder(
        list.map((folder) =>
          folder.id === replaces &&
          (replaces !== saved.id || folder.revision <= saved.revision)
            ? saved
            : folder
        )
      )
  );
}

/**
 * Moves folder `id` to `position` as the server does: every folder whose
 * position changes, and the moved one, gains a revision.
 */
export function reorderFolders(
  folders: WatchedSearchFolder[],
  id: number,
  position: number
): WatchedSearchFolder[] {
  const moved = folders.find((folder) => folder.id === id);
  if (!moved) return folders;
  const order = folders.filter((folder) => folder.id !== id);
  order.splice(position, 0, moved);
  return order.map((folder, index) =>
    folder.id !== id && folder.position === index
      ? folder
      : { ...folder, position: index, revision: folder.revision + 1 }
  );
}

/** Shows a new folder, under a placeholder id, last in the list. */
export function showNewFolder(
  qc: QueryClient,
  draftId: number,
  name: string
): () => void {
  return editCachedFolders(qc, (current) => {
    const now = new Date().toISOString();
    const position = Math.max(-1, ...current.map((item) => item.position)) + 1;
    return [
      ...current,
      {
        id: draftId,
        name,
        position,
        revision: 0,
        createdAt: now,
        updatedAt: now,
      },
    ];
  });
}

/**
 * Shows a folder deleted: its watches move to Unfiled, as the server moves
 * them, with a new revision each. Returns the undo.
 */
export function showFolderRemoved(
  qc: QueryClient,
  folderId: number,
  watches: readonly WatchedSearchSummary[]
): () => void {
  const moved = watches.filter((watch) => watch.folderId === folderId);
  const undo = [
    editCachedFolders(qc, (current) =>
      current.filter((item) => item.id !== folderId)
    ),
    ...moved.map((watch) =>
      editCachedWatch(qc, watch, {
        folderId: null,
        revision: watch.revision + 1,
      })
    ),
    moveFeedWatches(qc, new Map(moved.map((watch) => [watch.id, null]))),
  ];
  return () => {
    for (const step of undo) step();
  };
}
