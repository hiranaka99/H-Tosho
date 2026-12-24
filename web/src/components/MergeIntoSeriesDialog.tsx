import { useDuplicateReview } from "./DuplicateReview";
import * as React from "react";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  skipToken,
  type UseQueryResult,
} from "@tanstack/react-query";
import { Check, ImageOff, Merge, RotateCcw, Search } from "lucide-react";
import {
  isSettled,
  type DownloadPhase,
} from "../../../server/src/contracts/downloads";
import { DOWNLOAD_PHASE_LOOK } from "../lib/downloadPhase";
import { Link } from "react-router";
import { countOf, notListedReason } from "../../../server/src/contracts/counts";
import { cbzSeriesFiles } from "../lib/api/cbz";
import type { DoujinSearchResult, DoujinSource } from "../lib/api/doujin";
import {
  duplicateCheckOf,
  galleryFiles,
  type DownloadTask,
} from "../lib/api/downloads";
import { enqueue as enqueueJob } from "../lib/api/jobs";
import {
  libraries as getLibraries,
  type KavitaLibrary,
  type SeriesRow,
} from "../lib/api/libraries";
import { chapterErrors, chapterNumber } from "../lib/chapterNumbers";
import { useDownloadsSelector } from "../lib/DownloadsContext";
import { Button, Input, Label, Spinner } from "./ui";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "./dialog";
import { Switch } from "./switch";
import { toast } from "../lib/toast";
import { useMergeProtectionReview } from "./MergeProtectionReview";
import { queryKeys } from "../lib/queryKeys";
import { LIBRARY_STALE_TIME, librarySeriesQuery } from "../lib/libraryPrefetch";

interface TargetOption {
  id: number;
  name: string;
  library: string;
  artists: string[];
  cover: string | null;
}

interface MergeIntoSeriesDialogProps {
  /** Selected galleries in click order. */
  items: DoujinSearchResult[];
  onClose: () => void;
  /** Remove only galleries included in the queued merge from the shortlist. */
  onQueued: (keys: string[]) => void;
  setup: {
    status: "loading" | "error" | "missing" | "ready";
    directory?: string;
    onRetry: () => void;
  };
}

interface MergeSubmission {
  seriesId: number;
  sourceFiles: string[];
  chapters: Record<string, string>;
  existingChapters: Record<string, string>;
  downloads: {
    source: DoujinSource;
    galleryId: string;
    title: string;
    chapter: string;
    allowDuplicate?: boolean;
  }[];
  keys: string[];
  targetName: string;
  seriesName?: string;
}

const galleryKey = (item: DoujinSearchResult) =>
  `${item.source}:${item.galleryId}`;
const NO_GALLERY_TASKS: readonly (
  { phase: DownloadPhase; outputPath: string | null } | undefined
)[] = [];
const NO_FILES: readonly string[] = [];
// Keep the first task within the best available phase for each gallery.
function taskPriority(phase: DownloadPhase) {
  if (!isSettled(phase)) return 2;
  return phase === "completed" ? 1 : 0;
}
/** The gallery has a download that has not Settled yet. */
function unsettled(task: (typeof NO_GALLERY_TASKS)[number]): boolean {
  return task !== undefined && !isSettled(task.phase);
}
/** Targets rendered per "Show more" step; the grid is not virtualized. */
const TARGET_PAGE_SIZE = 60;
const EAGER_TARGET_COVERS = 8;
/** Same ordering as `localeCompare()` with no arguments, built once. */
const NAME_COLLATOR = new Intl.Collator();
const filename = (file: string) => file.split(/[\\/]/).pop() ?? file;
const normalizeArtist = (name: string) =>
  name
    .normalize("NFKC")
    .replace(/_/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

interface IndexedTarget extends TargetOption {
  haystack: string;
  normalizedArtists: string[];
}
const NO_TARGETS: readonly IndexedTarget[] = [];

// Query data survives dialog unmounts. Reuse its sorted index until the
// library list or any structurally shared shelf changes.
const targetIndexes = new WeakMap<
  KavitaLibrary[],
  { shelves: (SeriesRow[] | undefined)[]; targets: IndexedTarget[] }
>();
function targetIndex(
  libraries: KavitaLibrary[],
  shelves: (SeriesRow[] | undefined)[]
) {
  const cached = targetIndexes.get(libraries);
  if (cached && shelves.every((rows, i) => cached.shelves[i] === rows))
    return cached.targets;

  const targets = shelves.flatMap((rows, i) => {
    const library = libraries[i].name;
    return (rows ?? []).map(({ id, name, artists = [], cover }) => ({
      id,
      name,
      library,
      artists,
      cover: cover ?? null,
      haystack: normalizeArtist(`${name} ${library} ${artists.join(" ")}`),
      normalizedArtists: artists.map(normalizeArtist),
    }));
  });
  targets.sort((a, b) => NAME_COLLATOR.compare(a.name, b.name));
  targetIndexes.set(libraries, { shelves, targets });
  return targets;
}

function TargetCover({
  option,
  className = "",
  priority = false,
}: {
  option: TargetOption;
  className?: string;
  priority?: boolean;
}) {
  return (
    <div
      className={`relative flex aspect-[3/4] items-center justify-center overflow-hidden rounded-md bg-surface-2 ${className}`}
    >
      <span
        className="flex flex-col items-center gap-1 text-xs text-muted"
        aria-hidden="true"
      >
        <ImageOff className="h-5 w-5" /> No cover
      </span>
      {option.cover && (
        <img
          key={option.cover}
          src={option.cover}
          alt=""
          loading={priority ? "eager" : "lazy"}
          fetchPriority={priority ? "high" : undefined}
          decoding="async"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
          className="absolute inset-0 h-full w-full object-cover"
        />
      )}
    </div>
  );
}

const TargetGrid = React.memo(function TargetGrid({
  options,
  search,
  targetId,
  busy,
  onSelect,
}: {
  options: TargetOption[];
  search: string;
  targetId: number | null;
  busy: boolean;
  onSelect: (option: TargetOption) => void;
}) {
  const [visibleLimit, setVisibleLimit] = React.useState(TARGET_PAGE_SIZE);
  const [limitedSearch, setLimitedSearch] = React.useState(search);
  if (search !== limitedSearch) {
    setLimitedSearch(search);
    setVisibleLimit(TARGET_PAGE_SIZE);
  }
  const shownTargets = options.slice(0, visibleLimit);

  return (
    <div
      className="grid max-h-[min(26rem,45dvh)] min-w-0 grid-cols-2 gap-3 overflow-y-auto p-1 sm:grid-cols-4"
      aria-label="Choose a merge target"
    >
      {shownTargets.map((option, index) => {
        const selected = targetId === option.id;
        return (
          <button
            key={option.id}
            type="button"
            disabled={busy}
            onClick={() => onSelect(option)}
            aria-pressed={selected}
            aria-label={`Select ${option.name} as merge target`}
            className={`flex min-w-0 flex-col gap-2 rounded-lg border p-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${selected ? "border-primary bg-primary/10" : "border-border hover:border-border-2 hover:bg-surface-2"}`}
          >
            <div className="relative w-full">
              <TargetCover
                option={option}
                priority={index < EAGER_TARGET_COVERS}
              />
              {selected && (
                <span className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 rounded-b-md bg-primary-button px-1 py-1.5 font-medium text-white">
                  <Check className="h-3.5 w-3.5" aria-hidden="true" /> Selected
                </span>
              )}
            </div>
            <span className="w-full break-words font-medium">
              {option.name}
            </span>
            {!!option.artists.length && (
              <span className="w-full break-words text-muted">
                {option.artists.join(", ")}
              </span>
            )}
            <span className="w-full break-words text-muted">
              {option.library}
            </span>
          </button>
        );
      })}
      {options.length > shownTargets.length && (
        <div className="col-span-full flex justify-center pt-1">
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => setVisibleLimit((limit) => limit + TARGET_PAGE_SIZE)}
          >
            Show more ({options.length - shownTargets.length} more)
          </Button>
        </div>
      )}
    </div>
  );
});

/** All chapter edits are drafts. One merge job commits incoming and existing changes. */
export function MergeIntoSeriesDialog({
  items,
  onClose,
  onQueued,
  setup,
}: MergeIntoSeriesDialogProps) {
  const qc = useQueryClient();
  // Only the phase and outputPath of these galleries' tasks: structurally shared, so
  // byte-level progress ticks don't re-render the dialog.
  const itemsKey = items.map(galleryKey).join("\0");
  const selectGalleryTasks = React.useMemo(() => {
    const keys = itemsKey.split("\0");
    const selected = new Set(keys);
    return (tasks: DownloadTask[]) => {
      const best = new Map<string, DownloadTask>();
      for (const task of tasks) {
        const key = `${task.source}:${task.galleryId}`;
        if (!selected.has(key)) continue;
        const current = best.get(key);
        if (
          !current ||
          taskPriority(task.state.type) > taskPriority(current.state.type)
        )
          best.set(key, task);
      }
      return keys.map((key) => {
        const task = best.get(key);
        return task
          ? { phase: task.state.type, outputPath: task.outputPath }
          : undefined;
      });
    };
  }, [itemsKey]);
  const galleryTasks =
    useDownloadsSelector(selectGalleryTasks) ?? NO_GALLERY_TASKS;
  const id = React.useId();
  const [filter, setFilter] = React.useState("");
  const [targetId, setTargetId] = React.useState<number | null>(null);
  const [rename, setRename] = React.useState(false);
  const [seriesName, setSeriesName] = React.useState("");
  // Only user edits are stored. Generated values are derived after target inspection.
  const [drafts, setDrafts] = React.useState<Record<string, string>>({});
  const submitting = React.useRef(false);

  // The combined result is structurally shared across renders when gallery files and phases are unchanged.
  const combineEntries = React.useCallback(
    (queries: UseQueryResult<{ files: string[] }>[]) =>
      items.map((item, index) => {
        const key = galleryKey(item);
        const task = galleryTasks[index];
        const query = queries[index];
        const underway = unsettled(task);
        const files =
          !underway && query.isSuccess && !query.isFetching
            ? query.data.files
            : NO_FILES;
        const checkingFiles = !underway && query.isFetching;
        const folder =
          task?.phase === "completed" &&
          task.outputPath &&
          !task.outputPath.toLowerCase().endsWith(".cbz");
        const lookupError = !underway && query.isError;
        let note = files.length
          ? `Downloaded${files.length > 1 ? ` · ${files.length} archives` : ""}`
          : "To download";
        if (underway && task)
          note =
            task.phase === "paused"
              ? `${DOWNLOAD_PHASE_LOOK.paused.label} · resume in Downloads`
              : `${DOWNLOAD_PHASE_LOOK[task.phase].label} · merge will wait`;
        else if (checkingFiles) note = "Checking files…";
        else if (lookupError) note = "File lookup failed.";
        else if (!files.length && folder)
          note = "Folder found · CBZ download needed";
        else if (!files.length && task?.phase === "completed")
          note = "Missing CBZ · will download";
        return {
          item,
          key,
          chapterKey: `gallery:${key}`,
          files,
          note,
          underway,
          checkingFiles,
          lookupError,
          retry: query.refetch,
        };
      }),
    [items, galleryTasks]
  );
  const entries = useQueries({
    queries: items.map((item, index) => ({
      queryKey: [
        "gallery-files",
        item.source,
        item.galleryId,
        item.title,
        galleryTasks[index]?.phase === "completed"
          ? galleryTasks[index]?.outputPath
          : null,
      ],
      queryFn: ({ signal }) =>
        galleryFiles(item.source, item.galleryId, item.title, { signal }),
      enabled: !unsettled(galleryTasks[index]),
      retry: false,
      staleTime: Infinity,
    })),
    combine: combineEntries,
  });

  const libraries = useQuery({
    queryKey: queryKeys.libraries(),
    queryFn: ({ signal }) => getLibraries({ signal }),
    staleTime: LIBRARY_STALE_TIME,
    retry: false,
  });
  const shelves = useQueries({
    queries: (libraries.data ?? []).map((library) => ({
      ...librarySeriesQuery(library.id),
      retry: false,
    })),
  });
  const loading =
    libraries.isPending || shelves.some((shelf) => shelf.isPending);
  const failedLibraries =
    libraries.data?.filter((_, i) => shelves[i].isError) ?? [];
  const searchIndex =
    libraries.data && !loading
      ? targetIndex(
          libraries.data,
          shelves.map((shelf) => (shelf.isError ? undefined : shelf.data))
        )
      : NO_TARGETS;
  const target = React.useMemo(
    () =>
      targetId === null
        ? undefined
        : searchIndex.find((option) => option.id === targetId),
    [searchIndex, targetId]
  );
  const nameError =
    rename && !seriesName.trim()
      ? "Enter a series name, or turn off Rename series."
      : rename && /[\u0000-\u001f\u007f]/.test(seriesName)
        ? "Use a series name without control characters."
        : null;
  const renamed =
    rename && !!seriesName.trim() && seriesName.trim() !== target?.name;
  const targetFiles = useQuery({
    queryKey: queryKeys.cbzSeriesFiles(targetId),
    queryFn:
      targetId != null
        ? ({ signal }) => cbzSeriesFiles(targetId, { signal })
        : skipToken,
    enabled: targetId !== null,
    retry: false,
  });
  const targetReady =
    !!target &&
    targetFiles.isSuccess &&
    !targetFiles.isFetching &&
    !!targetFiles.data?.dir &&
    !targetFiles.data.reason;
  // Archives Kavita does not list for the target may be another series', or not
  // scanned yet: their numbers count, but they are not edited here.
  const { existingFiles, ownFiles } = React.useMemo(() => {
    const own = targetFiles.data?.files ?? NO_FILES;
    return {
      existingFiles: [...own, ...(targetFiles.data?.unlisted ?? NO_FILES)],
      ownFiles: new Set(own),
    };
  }, [targetFiles.data]);
  const chapterNumbers = targetFiles.data?.chapterNumbers;
  const {
    sourceFiles,
    sourceFileSet,
    downloadEntries,
    incomingKeys,
    galleryDrafts,
    checkingFiles,
    lookupError,
  } = React.useMemo(() => {
    const files = new Set(entries.flatMap((entry) => entry.files));
    return {
      sourceFiles: [...files],
      sourceFileSet: files,
      downloadEntries: entries.filter((entry) => !entry.files.length),
      incomingKeys: [
        ...new Set(
          entries.flatMap((entry) =>
            entry.files.length ? entry.files : [entry.chapterKey]
          )
        ),
      ],
      galleryDrafts: new Map(
        entries
          .filter((entry) => entry.files.length === 1)
          .map((entry) => [entry.files[0], entry.chapterKey])
      ),
      checkingFiles: entries.some((entry) => entry.checkingFiles),
      lookupError: entries.some((entry) => entry.lookupError),
    };
  }, [entries]);

  const { existingValue, editedExisting, incomingValue, errors, hasErrors } =
    React.useMemo(() => {
      const draftValue = (key: string) =>
        drafts[key] ?? drafts[galleryDrafts.get(key) ?? ""];
      const readExisting = (file: string) =>
        drafts[file] ?? chapterNumbers?.[file] ?? "";
      const changedExisting = existingFiles.filter(
        (file) =>
          drafts[file] !== undefined &&
          drafts[file].trim() !== (chapterNumbers?.[file] ?? "").trim()
      );

      // Generated defaults adapt to staged edits and preserve typed values, including blanks.
      const defaults: Record<string, string> = {};
      if (targetReady) {
        const existingFileSet = new Set(existingFiles);
        const taken = [
          ...existingFiles.map(readExisting),
          ...incomingKeys.map(draftValue),
        ];
        let next = 0;
        for (const value of taken)
          next = Math.max(next, chapterNumber(value ?? "") ?? 0);
        next = Math.floor(next);
        for (const file of incomingKeys) {
          if (existingFileSet.has(file)) defaults[file] = readExisting(file);
          else if (draftValue(file) === undefined)
            defaults[file] = String(++next);
        }
      }
      const readIncoming = (file: string) =>
        draftValue(file) ?? defaults[file] ?? "";
      const editedExistingSet = new Set(changedExisting);
      const validationErrors = chapterErrors([
        ...existingFiles
          .filter((file) => !sourceFileSet.has(file))
          .map((file) => ({
            key: file,
            value: readExisting(file),
            changed: editedExistingSet.has(file),
          })),
        ...incomingKeys.map((file) => ({
          key: file,
          value: readIncoming(file),
          changed: true,
        })),
      ]);
      return {
        existingValue: readExisting,
        editedExisting: changedExisting,
        incomingValue: readIncoming,
        errors: validationErrors,
        hasErrors: Object.keys(validationErrors).length > 0,
      };
    }, [
      drafts,
      galleryDrafts,
      existingFiles,
      chapterNumbers,
      targetReady,
      incomingKeys,
      sourceFileSet,
    ]);
  const draftKey = React.useMemo(() => JSON.stringify(drafts), [drafts]);
  const downloadReady =
    !downloadEntries.length || (setup.status === "ready" && !!setup.directory);
  const canQueue =
    targetReady &&
    items.length > 0 &&
    !checkingFiles &&
    !lookupError &&
    downloadReady &&
    !hasErrors &&
    !nameError;
  const protectionRequest = React.useMemo(
    () => ({
      seriesId: targetId ?? undefined,
      sourceFiles,
      ...(rename && seriesName.trim() ? { seriesName: seriesName.trim() } : {}),
    }),
    [targetId, sourceFiles, rename, seriesName]
  );
  const protection = useMergeProtectionReview(
    protectionRequest,
    canQueue,
    draftKey
  );

  const {
    checkDuplicates,
    reviewCheck,
    dialog: duplicateDialog,
  } = useDuplicateReview();
  const save = useMutation({
    mutationFn: async (submission: MergeSubmission) => {
      const approved = await checkDuplicates(submission.downloads);
      if (approved === null) return null;
      const enqueue = async (keys: Set<string>) => {
        await protection.ensureCurrent();
        return enqueueJob("merge-series", {
          seriesId: submission.seriesId,
          sourceFiles: submission.sourceFiles,
          chapters: submission.chapters,
          existingChapters: submission.existingChapters,
          ...(submission.seriesName
            ? { seriesName: submission.seriesName }
            : {}),
          downloads: submission.downloads.map((plan) => ({
            ...plan,
            allowDuplicate: keys.has(`${plan.source}:${plan.galleryId}`),
          })),
        });
      };
      try {
        return await enqueue(approved);
      } catch (error) {
        const duplicates = duplicateCheckOf(error);
        if (!duplicates) throw error;
        const approval = await reviewCheck(duplicates);
        if (approval === null) return null;
        return enqueue(new Set([...approved, ...approval]));
      }
    },
    onSuccess: (_result, submission) => {
      if (_result === null) return;
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast({
        tone: "success",
        title: "Merge queued",
        description: `${submission.keys.length} ${submission.keys.length === 1 ? "gallery" : "galleries"} → ${submission.targetName}${submission.downloads.length ? ` · ${submission.downloads.length} downloads included` : ""}`,
      });
      onQueued(submission.keys);
      onClose();
    },
    onSettled: () => {
      submitting.current = false;
    },
  });
  const { reset: resetSave } = save;
  const selectTarget = React.useCallback(
    (option: TargetOption) => {
      if (targetId === option.id) return;
      setTargetId(option.id);
      setRename(false);
      setSeriesName(option.name);
      setDrafts({});
      resetSave();
    },
    [targetId, resetSave]
  );

  const submit = () => {
    if (!canQueue || submitting.current || targetId === null || !target) return;
    submitting.current = true;
    save.mutate({
      seriesId: targetId,
      sourceFiles,
      chapters: Object.fromEntries(
        sourceFiles
          .filter((file) => incomingValue(file).trim())
          .map((file) => [file, incomingValue(file).trim()])
      ),
      existingChapters: Object.fromEntries(
        editedExisting
          .filter((file) => !sourceFileSet.has(file))
          .map((file) => [file, existingValue(file).trim()])
      ),
      downloads: downloadEntries.map((entry) => ({
        source: entry.item.source,
        galleryId: entry.item.galleryId,
        title: entry.item.title,
        chapter: incomingValue(entry.chapterKey).trim(),
      })),
      keys: entries.map((entry) => entry.key),
      targetName: renamed ? seriesName.trim() : target.name,
      seriesName: renamed ? seriesName.trim() : undefined,
    });
  };

  const setChapter = (file: string, value: string) =>
    setDrafts((current) => ({ ...current, [file]: value }));
  const selectedArtists = React.useMemo(
    () => [
      ...new Map(
        items
          .flatMap((item) => item.artists ?? [])
          .filter((artist) => normalizeArtist(artist))
          .map((artist) => [normalizeArtist(artist), artist.trim()])
      ).values(),
    ],
    [items]
  );
  const artistNames = React.useMemo(
    () => new Set(selectedArtists.map(normalizeArtist)),
    [selectedArtists]
  );

  const deferredFilter = React.useDeferredValue(filter);
  const search = normalizeArtist(deferredFilter);
  const visible = React.useMemo(
    () =>
      searchIndex.filter((entry) =>
        search
          ? entry.haystack.includes(search)
          : !artistNames.size ||
            entry.normalizedArtists.some((artist) => artistNames.has(artist))
      ),
    [searchIndex, search, artistNames]
  );
  const busy = save.isPending;
  const dismiss = () => {
    if (!submitting.current) onClose();
  };

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) dismiss();
        }}
      >
        <DialogContent
          className="flex max-h-[calc(100dvh-2rem)] max-w-2xl flex-col"
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-5">
            <div className="flex items-start gap-2 pr-10">
              <Merge
                className="mt-0.5 h-5 w-5 shrink-0 text-primary"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <DialogTitle>Merge into series</DialogTitle>
                <DialogDescription>
                  Choose a series, optionally rename it, and review chapter
                  numbers before queueing.
                </DialogDescription>
              </div>
            </div>

            <section className="flex min-w-0 flex-col gap-2">
              <Label htmlFor={`${id}-target`}>Target series</Label>
              {loading ? (
                <p className="flex items-center gap-2 text-sm text-muted">
                  <Spinner /> Loading Kavita series…
                </p>
              ) : libraries.isError ? (
                <div role="alert" className="space-y-2 text-sm">
                  <p className="text-danger">
                    Could not load Kavita series. Check the connection and
                    retry.
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={libraries.isFetching || busy}
                    onClick={() => void libraries.refetch()}
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> Retry series list
                  </Button>
                </div>
              ) : (
                <>
                  {!!failedLibraries.length && (
                    <div role="alert" className="space-y-2 text-xs">
                      <p className="break-words text-danger">
                        Could not load series from{" "}
                        {failedLibraries
                          .map((library) => library.name)
                          .join(", ")}
                        . Other libraries are available.
                      </p>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          shelves.some((shelf) => shelf.isFetching) || busy
                        }
                        onClick={() => {
                          for (const shelf of shelves)
                            if (shelf.isError) void shelf.refetch();
                        }}
                      >
                        Retry missing libraries
                      </Button>
                    </div>
                  )}
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                    <Input
                      id={`${id}-target`}
                      value={filter}
                      disabled={busy}
                      onChange={(event) => setFilter(event.target.value)}
                      placeholder="Search by series, artist or library…"
                      aria-describedby={`${id}-target-help`}
                      className="pl-7"
                    />
                  </div>
                  <p
                    id={`${id}-target-help`}
                    className="break-words text-xs text-muted"
                  >
                    {search
                      ? "All series"
                      : selectedArtists.length
                        ? `By ${selectedArtists.join(", ")}`
                        : "All series · no artist listed"}
                  </p>
                  {!visible.length && (
                    <p role="status" className="py-2 text-sm text-muted">
                      {search
                        ? "No matches. Try another search."
                        : selectedArtists.length
                          ? "No series by this artist. Search for another target."
                          : "No series available. Check your Kavita libraries."}
                    </p>
                  )}
                  <TargetGrid
                    options={visible}
                    search={search}
                    targetId={targetId}
                    busy={busy}
                    onSelect={selectTarget}
                  />
                </>
              )}
            </section>

            {target && (
              <section className="space-y-2 border-t border-border pt-4">
                <div className="flex items-center gap-3">
                  <TargetCover option={target} className="w-12 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <h3 className="break-words font-sans text-sm font-semibold">
                      {target.name}
                    </h3>
                    <p className="break-words text-xs text-muted">
                      {target.library}
                    </p>
                  </div>
                </div>
                <div className="space-y-3 py-2">
                  <div className="flex min-h-11 items-center justify-between gap-3">
                    <Label
                      htmlFor={`${id}-rename`}
                      className="cursor-pointer text-sm text-foreground"
                    >
                      Rename series
                    </Label>
                    <Switch
                      id={`${id}-rename`}
                      checked={rename}
                      onCheckedChange={setRename}
                      disabled={busy}
                      aria-label="Rename series"
                      aria-controls={`${id}-name-fields`}
                    />
                  </div>
                  {rename && (
                    <div id={`${id}-name-fields`} className="space-y-2">
                      <Label htmlFor={`${id}-name`}>New series name</Label>
                      <Input
                        id={`${id}-name`}
                        value={seriesName}
                        onChange={(event) => setSeriesName(event.target.value)}
                        disabled={busy}
                        aria-invalid={!!nameError}
                        aria-describedby={`${id}-name-help${nameError ? ` ${id}-name-error` : ""}`}
                      />
                      <p id={`${id}-name-help`} className="text-xs text-muted">
                        Applies to existing and incoming chapters in Kavita when
                        the merge runs. The folder name stays the same.
                      </p>
                      {nameError && (
                        <p
                          id={`${id}-name-error`}
                          role="alert"
                          className="text-xs text-danger"
                        >
                          {nameError}
                        </p>
                      )}
                    </div>
                  )}
                </div>
                <h3 className="text-sm font-semibold">Existing chapters</h3>
                {targetFiles.isFetching ? (
                  <p
                    role="status"
                    className="flex items-center gap-2 text-sm text-muted"
                  >
                    <Spinner /> Inspecting target archives…
                  </p>
                ) : targetFiles.isError ||
                  !targetFiles.data?.dir ||
                  targetFiles.data.reason ? (
                  <div role="alert" className="space-y-2 text-sm">
                    <p className="text-danger">
                      {targetFiles.isError
                        ? "Could not inspect the target series. Retry before merging."
                        : "Could not locate the target series folder. Check the Kavita library folders in Settings, then retry."}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void targetFiles.refetch()}
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> Retry target
                        inspection
                      </Button>
                      <Button asChild size="sm" variant="ghost">
                        <Link to="/settings?tab=kavita#library-folders">
                          Library folder settings
                        </Link>
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p
                      id={`${id}-existing-help`}
                      className="text-xs text-muted"
                    >
                      Blank clears the number.
                      {existingFiles.length > ownFiles.size &&
                        ` ${countOf(existingFiles.length - ownFiles.size, "other file in the folder", "other files in the folder")} cannot be changed here ${notListedReason(existingFiles.length - ownFiles.size)}.`}
                    </p>
                    {editedExisting.length > 0 && (
                      <p className="text-xs text-warning">
                        {editedExisting.length} staged chapter{" "}
                        {editedExisting.length === 1 ? "edit" : "edits"}
                      </p>
                    )}
                    {!existingFiles.length ? (
                      <p className="text-xs text-muted">
                        No archives in this series yet.
                      </p>
                    ) : (
                      <div className="max-h-48 overflow-y-auto pr-1">
                        {existingFiles.map((file, index) => (
                          <div
                            key={file}
                            className="border-b border-border py-2 last:border-b-0"
                          >
                            <div className="grid grid-cols-[minmax(0,1fr)_5rem] items-center gap-2">
                              <span className="min-w-0 break-words text-xs">
                                {filename(file)}
                              </span>
                              <Input
                                value={existingValue(file)}
                                onChange={(event) =>
                                  setChapter(file, event.target.value)
                                }
                                placeholder="—"
                                inputMode="decimal"
                                disabled={
                                  busy || !targetReady || !ownFiles.has(file)
                                }
                                className="w-full px-2 text-base sm:text-base lg:text-xs pointer-coarse:text-base"
                                aria-label={`Chapter number for ${filename(file)}`}
                                aria-invalid={!!errors[file]}
                                aria-describedby={
                                  errors[file]
                                    ? `${id}-existing-error-${index}`
                                    : `${id}-existing-help`
                                }
                              />
                            </div>
                            {errors[file] && (
                              <p
                                id={`${id}-existing-error-${index}`}
                                className="mt-1 text-xs text-danger"
                              >
                                {errors[file]}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </section>
            )}

            <section className="min-w-0 space-y-2 border-t border-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Selected galleries</h3>
                <span className="text-xs text-muted">
                  {items.length} {items.length === 1 ? "gallery" : "galleries"}{" "}
                  · {downloadEntries.length} to download
                </span>
              </div>
              <p id={`${id}-chapter-help`} className="sr-only">
                Positive numbers or decimals. Blank keeps the archive’s number.
              </p>
              <div className="max-h-[min(24rem,45dvh)] overflow-y-auto pr-1">
                {entries.map((entry, index) => (
                  <div
                    key={entry.key}
                    className="min-w-0 space-y-2 border-b border-border py-3 last:border-b-0"
                  >
                    <p className="break-words text-xs font-medium">
                      {entry.item.title}
                    </p>
                    <p
                      role={
                        entry.underway || entry.checkingFiles
                          ? "status"
                          : undefined
                      }
                      className={`flex items-start gap-2 text-xs ${entry.lookupError ? "text-danger" : entry.files.length ? "text-success" : "text-muted"}`}
                    >
                      {(entry.checkingFiles || entry.underway) && (
                        <Spinner className="h-3.5 w-3.5 shrink-0" />
                      )}
                      {entry.note}
                    </p>
                    {(entry.files.length
                      ? entry.files
                      : [entry.chapterKey]
                    ).map((file, fileIndex) => (
                      <div key={file}>
                        <div className="grid grid-cols-[minmax(0,1fr)_5rem] items-center gap-2">
                          <span className="min-w-0 break-words text-xs text-muted">
                            {entry.files.length
                              ? filename(file)
                              : "Chapter number"}
                          </span>
                          <Input
                            value={incomingValue(file)}
                            onChange={(event) =>
                              setChapter(file, event.target.value)
                            }
                            placeholder={targetReady ? "—" : "Ch #"}
                            inputMode="decimal"
                            disabled={
                              busy || !targetReady || entry.checkingFiles
                            }
                            className="w-full px-2 text-base sm:text-base lg:text-xs pointer-coarse:text-base"
                            aria-label={`Chapter number for ${entry.files.length <= 1 ? entry.item.title : `${filename(file)} in ${entry.item.title}`}`}
                            aria-invalid={!!errors[file]}
                            aria-describedby={
                              errors[file]
                                ? `${id}-gallery-error-${index}-${fileIndex}`
                                : `${id}-chapter-help`
                            }
                          />
                        </div>
                        {errors[file] && (
                          <p
                            id={`${id}-gallery-error-${index}-${fileIndex}`}
                            className="mt-1 text-xs text-danger"
                          >
                            {errors[file]}
                          </p>
                        )}
                      </div>
                    ))}
                    {entry.lookupError && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || entry.checkingFiles}
                        onClick={() => void entry.retry()}
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> Retry lookup
                      </Button>
                    )}
                    {entry.underway && (
                      <Link
                        to="/downloader?tab=downloads"
                        className="inline-block text-xs text-primary underline underline-offset-4"
                      >
                        View download progress
                      </Link>
                    )}
                  </div>
                ))}
              </div>
            </section>
            {protection.review}
          </div>

          <div className="shrink-0 space-y-3 border-t border-border p-4">
            {renamed && !nameError && (
              <p className="break-words text-xs text-muted">
                Rename on merge:{" "}
                <span className="text-foreground">{target?.name}</span> →{" "}
                <span className="font-medium text-foreground">
                  {seriesName.trim()}
                </span>
              </p>
            )}
            {save.isError && (
              <p role="alert" className="text-sm text-danger">
                Could not queue the merge. Drafts kept; try again.
              </p>
            )}
            {hasErrors && (
              <p role="alert" className="text-xs text-danger">
                Fix the chapter numbers above.
              </p>
            )}
            {!downloadReady && (
              <div
                role="status"
                className="flex flex-wrap items-center gap-2 text-xs text-muted"
              >
                {setup.status === "loading" ? (
                  <>
                    <Spinner /> Checking download settings…
                  </>
                ) : setup.status === "error" ? (
                  <>
                    <span>Could not check download settings.</span>
                    <Button size="sm" variant="outline" onClick={setup.onRetry}>
                      Retry settings
                    </Button>
                  </>
                ) : (
                  <>
                    <span>Set an output folder before queueing downloads.</span>
                    <Link
                      to="/settings?tab=downloads"
                      className="inline-flex min-h-11 items-center text-primary underline underline-offset-4"
                    >
                      Download settings
                    </Link>
                  </>
                )}
              </div>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={dismiss}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={submit}
                disabled={!canQueue || !protection.ready || busy}
              >
                {busy ? <Spinner /> : <Merge className="h-3.5 w-3.5" />}{" "}
                {busy
                  ? "Queuing…"
                  : `Queue merge (${items.length} ${items.length === 1 ? "gallery" : "galleries"})`}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      {duplicateDialog}
    </>
  );
}
