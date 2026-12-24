import {
  QueryObserver,
  type Query,
  type QueryClient,
  type QueryFilters,
  type QueryKey,
} from "@tanstack/react-query";
import type { DownloadTask } from "./api/downloads";
import type { Job } from "./api/jobs";
import type { JobType } from "../../../server/src/contracts/jobs";
import { readField } from "../../../server/src/contracts/guards";
import { queryKeys } from "./queryKeys";
import { seriesShelfKeys } from "./shelfCache";
import {
  settleOutcome,
  takesCareOfCopy,
  type DownloadPhase,
  type SettledPhase,
} from "../../../server/src/contracts/downloads";

/**
 * The Settle tracker: the one module that notices when a Task or a download
 * settles (see GLOSSARY.md) and refreshes the data that Settle made stale.
 *
 * It owns the Task list poll. Callers that queue a Task refresh only the Task
 * list; whatever the Task changes is refreshed here once it has settled, so
 * no caller refreshes data before the Task has written it.
 */
export interface SettleTracker {
  /** Start polling the Task list. Returns the function that stops it. */
  start: () => () => void;
  /**
   * Report the latest download list (from the download stream or its polling
   * fallback). Returns the downloads that settled since the previous report;
   * the first report only sets the baseline.
   */
  observeDownloads: (tasks: readonly DownloadTask[]) => DownloadSettle[];
  /**
   * Whether Task `id` has settled and every active query its Settle made stale
   * has been refetched, so what is on screen reflects the Task's outcome.
   */
  isFresh: (id: number) => boolean;
  /**
   * Tasks that have settled while the active queries their Settle made stale
   * are still refetching: on screen, their old data still shows. The same set
   * is returned until it changes.
   */
  settling: () => ReadonlySet<number>;
  /**
   * Called whenever a Task starts settling or becomes fresh. Returns the
   * unsubscribe.
   */
  subscribe: (listener: () => void) => () => void;
}

/** How a download settled. */
export type DownloadOutcome = SettledPhase;

/** A download that settled since the previous report. */
export interface DownloadSettle {
  task: DownloadTask;
  outcome: DownloadOutcome;
}

/**
 * Poll cadence for the Task list: fast while anything is queued or running,
 * slow when idle. Only the tracker polls: every observer with an interval runs
 * its own timer, so other observers of the list read the cache without one.
 */
export function jobsPollInterval(query: Query<Job[], Error, Job[]>): number {
  return query.state.data?.some(
    (j) => j.status === "running" || j.status === "queued"
  )
    ? 2500
    : 15_000;
}

/** What a settled Task makes stale: query keys, and which series' details. */
interface Staleness {
  keys: readonly QueryKey[];
  /**
   * `named`: the series the Task's payload names, or every series when it
   * names none. `all`: every series. `none`: no series details.
   */
  series: "named" | "all" | "none";
  /**
   * `named`: the series shelf of the library the Task's payload or context
   * names, and the Review Queue; every shelf when it names none. Absent: the
   * keys say which shelves.
   */
  shelves?: "named";
  /** A scan can resolve pending imports or supersede a failed attempt. */
  pendingImports?: true;
  /** Refresh the edited archive's ComicInfo and the affected series listings. */
  comicInfo?: true;
}

/** Matching changes metadata, but never library folders or download imports. */
const MATCH_CHANGE: readonly QueryKey[] = [
  queryKeys.lowConfidence(),
  queryKeys.homeMatches(),
  // Provider updates are diffed against the applied metadata on read.
  queryKeys.homeUpdates(),
  queryKeys.homeActivity(),
];
const SERIES_CHANGE = [...MATCH_CHANGE, queryKeys.downloadsLibrary()];
const LIBRARY_CHANGE = [
  queryKeys.librarySeries(),
  queryKeys.libraries(),
  ...SERIES_CHANGE,
];

const libraryWide: Staleness = { keys: LIBRARY_CHANGE, series: "all" };
const libraryMatch: Staleness = {
  keys: MATCH_CHANGE,
  series: "all",
  shelves: "named",
};
const libraryScan: Staleness = {
  ...libraryMatch,
  keys: [queryKeys.libraries(), ...MATCH_CHANGE],
  pendingImports: true,
};
const seriesScoped: Staleness = {
  keys: SERIES_CHANGE,
  series: "named",
  shelves: "named",
};

/** Every Task type must say what its Settle makes stale. */
const TASK_STALENESS: Record<JobType, Staleness> = {
  "scan-new": libraryScan,
  "match-unmatched": libraryMatch,
  "match-library": libraryMatch,
  // Imports a download's folder through Kavita, which can add series.
  "scan-downloaded": libraryScan,
  "match-series": { ...seriesScoped, keys: MATCH_CHANGE },
  "sync-series": seriesScoped,
  "apply-series": seriesScoped,
  "restore-metadata": seriesScoped,
  "undo-task": { ...seriesScoped, comicInfo: true },
  "edit-comicinfo": { ...seriesScoped, comicInfo: true },
  "merge-series": { keys: LIBRARY_CHANGE, series: "named" },
  "delete-series": seriesScoped,
  "delete-archive": { ...seriesScoped, comicInfo: true },
  // Writes only match suggestions.
  "scan-matchable": { keys: [queryKeys.homeMatches()], series: "none" },
  // Writes only the latest provider state per matched series.
  "refresh-matched": { keys: [queryKeys.homeUpdates()], series: "none" },
  "clear-overrides": {
    keys: [
      queryKeys.libraryOverride(),
      queryKeys.homeMatches(),
      queryKeys.identify(),
      queryKeys.identifyPreview(),
      queryKeys.homeUpdates(),
    ],
    series: "none",
  },
  "check-watched-searches": {
    keys: [queryKeys.watchedGalleryFeed(), queryKeys.watchedSearches()],
    series: "none",
  },
  // Writes only its finds: the finds list and the count of waiting finds.
  "find-better-editions": {
    keys: [queryKeys.betterEditions()],
    series: "none",
  },
};

// The exhaustive table also identifies known Tasks without loading command validators.
function hasStalenessRule(type: string): type is JobType {
  return Object.hasOwn(TASK_STALENESS, type);
}

/** A Task type this build does not know (a newer server): assume the worst. */
const UNKNOWN_TASK: Staleness = libraryWide;

const SETTLED_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

/** What the tracker remembers about a Task between observations. */
interface TaskMemory {
  status: string;
  type: string;
  seriesIds: readonly number[];
  libraryId: number | null;
  path: string | null;
}

/** A Task that settled since the previous observation. */
interface TaskSettle extends Omit<TaskMemory, "status"> {
  id: number;
}

/** The series a Task's payload names: its target and any sources. */
function namedSeries(job: Job): number[] {
  const ids: number[] = [];
  const add = (value: unknown) => {
    if (typeof value === "number" && Number.isSafeInteger(value))
      ids.push(value);
  };
  add(job.payload.seriesId);
  if (job.type === "undo-task" && Array.isArray(job.payload.reviews))
    for (const review of job.payload.reviews)
      add(readField(review, "seriesId"));
  for (const field of ["seriesIds", "sourceSeriesIds"]) {
    const values = job.payload[field];
    if (Array.isArray(values)) values.forEach(add);
  }
  return ids;
}

/** The library a Task's context or payload names, or null when neither does. */
function namedLibrary(job: Job): number | null {
  for (const value of [job.context?.libraryId, job.payload.libraryId])
    if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  return null;
}

/** What the tracker remembers about a Task until it next looks. */
const remember = (job: Job): TaskMemory => ({
  status: job.status,
  type: job.type,
  seriesIds: namedSeries(job),
  libraryId: namedLibrary(job),
  path: typeof job.payload.path === "string" ? job.payload.path : null,
});

/**
 * Tasks that settled between two observations of the Task list. A short Task
 * can be queued and settle between two polls without ever being seen active,
 * and a settled Task can drop out of the list, so both count as settling.
 */
function taskSettles(
  previous: ReadonlyMap<number, TaskMemory>,
  jobs: readonly Job[]
): TaskSettle[] {
  const settles: TaskSettle[] = [];
  const present = new Set<number>();
  for (const job of jobs) {
    present.add(job.id);
    if (
      SETTLED_STATUSES.has(job.status) &&
      previous.get(job.id)?.status !== job.status
    )
      settles.push({ id: job.id, ...remember(job) });
  }
  for (const [id, memory] of previous) {
    if (!present.has(id) && !SETTLED_STATUSES.has(memory.status))
      settles.push({ id, ...memory });
  }
  return settles;
}

/** The queries a group of Task Settles makes stale, without duplicates. */
function staleQueries(settles: readonly TaskSettle[]): QueryFilters[] {
  const keys = new Map<string, QueryKey>();
  const add = (key: QueryKey) => keys.set(JSON.stringify(key), key);
  let pendingImports = false;
  const scannedPaths = new Set<string>();
  let allSeries = false;
  const seriesIds = new Set<number>();
  let allArchiveListings = false;
  const archiveSeriesIds = new Set<number>();
  for (const settle of settles) {
    const staleness = hasStalenessRule(settle.type)
      ? TASK_STALENESS[settle.type]
      : UNKNOWN_TASK;
    staleness.keys.forEach(add);
    if (staleness.pendingImports) pendingImports = true;
    if (settle.type === "scan-downloaded" && settle.path)
      scannedPaths.add(settle.path);
    if (staleness.shelves === "named")
      seriesShelfKeys(
        settle.libraryId === null ? [] : [settle.libraryId]
      ).forEach(add);
    if (staleness.series === "all") allSeries = true;
    else if (staleness.series === "named") {
      if (settle.seriesIds.length === 0) allSeries = true;
      settle.seriesIds.forEach((id) => seriesIds.add(id));
    }
    if (staleness.comicInfo) {
      if (settle.path) add(queryKeys.cbzComicInfo(settle.path));
      // Path-only edits can change a series listing without naming the series.
      if (settle.seriesIds.length === 0) allArchiveListings = true;
      settle.seriesIds.forEach((id) => archiveSeriesIds.add(id));
    }
  }
  if (allArchiveListings) add(queryKeys.cbzSeriesFiles());
  else archiveSeriesIds.forEach((id) => add(queryKeys.cbzSeriesFiles(id)));
  if (allSeries) {
    add(queryKeys.series());
    add(queryKeys.appliedCover());
    add(queryKeys.volumeCovers());
    add(queryKeys.metadataHistory());
    add(queryKeys.metadataHistoryDetail());
  } else {
    seriesIds.forEach((id) => {
      add(queryKeys.series(id));
      add(queryKeys.appliedCover(id));
      add(queryKeys.volumeCovers(id));
      add(queryKeys.metadataHistory(id));
      add(queryKeys.metadataHistoryDetail(id));
    });
  }
  const filters: QueryFilters[] = [...keys.values()].map((queryKey) => ({
    queryKey,
  }));
  // A concurrent merge or deletion may already have requested every import.
  const imports = queryKeys.downloadsLibrary();
  if (pendingImports && !keys.has(JSON.stringify(imports))) {
    filters.push({
      queryKey: imports,
      predicate: ({ state }) => {
        const status = readField(state.data, "state");
        if (state.data == null || status === "importing") return true;
        const path = readField(state.data, "scanPath");
        return (
          status === "failed" &&
          typeof path === "string" &&
          scannedPaths.has(path)
        );
      },
    });
  }
  return filters;
}

/**
 * A completed download adds a gallery to the library and its history. Its own
 * import state is refreshed too (see `observeDownloads`); other downloads'
 * import states stay cached.
 */
const DOWNLOAD_COMPLETED: readonly QueryKey[] = [
  queryKeys.downloadsCompleted(),
  queryKeys.downloadsHistory(),
  queryKeys.homeActivity(),
  queryKeys.homeMatches(),
  // Publishing queues a Task that imports the download into Kavita.
  queryKeys.jobs(),
  // A find leaves the Better editions list once its gallery is downloaded.
  queryKeys.betterEditions(),
];

/**
 * Whether a download was queued, failed, was retried or left the list since
 * the previous report, by its Download Phase. Each hides a copy's other Better Edition finds or
 * brings them back. A completed download that leaves the list is still owned.
 */
function findsChanged(
  previous: ReadonlyMap<number, DownloadPhase>,
  list: readonly DownloadTask[]
): boolean {
  const present = new Set(list.map((task) => task.id));
  return (
    list.some(({ id, state }) => {
      const before = previous.get(id);
      const hid = before !== undefined && takesCareOfCopy(before);
      return hid !== takesCareOfCopy(state.type);
    }) ||
    [...previous].some(
      ([id, phase]) =>
        !present.has(id) && takesCareOfCopy(phase) && phase !== "completed"
    )
  );
}

/** How a download has Settled, or null while it is Unsettled. */
const downloadOutcome = (task: DownloadTask) => settleOutcome(task.state.type);

/** How many recently settled Tasks the tracker remembers as fresh. */
const FRESH_MEMORY = 50;

export function createSettleTracker(
  qc: QueryClient,
  fetchJobs: () => Promise<Job[]>
): SettleTracker {
  /** Null until the first observation: Tasks already settled then are old news. */
  let tasks: Map<number, TaskMemory> | null = null;
  let lastJobs: readonly Job[] | undefined;
  /** Null until the first report: downloads settled then are old news. */
  let downloads: Map<number, DownloadOutcome | null> | null = null;
  let downloadPhases = new Map<number, DownloadPhase>();
  let fresh: number[] = [];
  let settling: ReadonlySet<number> = new Set();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());

  const markSettling = (ids: readonly number[]) => {
    settling = new Set([...settling, ...ids]);
    notify();
  };

  const markFresh = (ids: readonly number[]) => {
    fresh = [...ids, ...fresh.filter((id) => !ids.includes(id))].slice(
      0,
      FRESH_MEMORY
    );
    settling = new Set([...settling].filter((id) => !ids.includes(id)));
    notify();
  };

  const refresh = (queries: readonly QueryFilters[]) =>
    Promise.all(queries.map((filter) => qc.invalidateQueries(filter)));

  const observeTasks = (jobs: readonly Job[]) => {
    if (jobs === lastJobs) return;
    lastJobs = jobs;
    const settles = tasks === null ? [] : taskSettles(tasks, jobs);
    tasks = new Map(jobs.map((job) => [job.id, remember(job)]));
    if (settles.length === 0) return;
    const ids = settles.map((settle) => settle.id);
    markSettling(ids);
    void refresh(staleQueries(settles)).finally(() => markFresh(ids));
  };

  const observeDownloads = (list: readonly DownloadTask[]) => {
    const previous = downloads;
    const previousPhases = downloadPhases;
    downloads = new Map(list.map((task) => [task.id, downloadOutcome(task)]));
    downloadPhases = new Map(list.map((task) => [task.id, task.state.type]));
    if (previous === null) return [];
    if (findsChanged(previousPhases, list))
      void refresh([{ queryKey: queryKeys.betterEditions() }]);
    const settles: DownloadSettle[] = [];
    for (const task of list) {
      const outcome = downloads.get(task.id) ?? null;
      // A download first seen now was queued since the last report: only a
      // change from one already known counts, as it did for the toasts.
      if (outcome !== null && previous.get(task.id) === null)
        settles.push({ task, outcome });
    }
    const completed = settles.filter(
      (settle) => settle.outcome === "completed"
    );
    if (completed.length > 0)
      void refresh(
        [
          ...DOWNLOAD_COMPLETED,
          ...completed.map(({ task }) => queryKeys.downloadsLibrary(task.id)),
        ].map((queryKey) => ({ queryKey }))
      );
    return settles;
  };

  return {
    observeDownloads,
    start: () => {
      const observer = new QueryObserver(qc, {
        queryKey: queryKeys.jobs(),
        queryFn: fetchJobs,
        refetchInterval: jobsPollInterval,
      });
      const unsubscribe = observer.subscribe((result) => {
        if (result.data) observeTasks(result.data);
      });
      const current = observer.getCurrentResult().data;
      if (current) observeTasks(current);
      return unsubscribe;
    },
    isFresh: (id) => fresh.includes(id),
    settling: () => settling,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
