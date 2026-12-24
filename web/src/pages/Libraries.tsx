import * as React from "react";
import { useAuth } from "../lib/AuthContext";
import { Link, useParams, useNavigate, useSearchParams } from "react-router";
import {
  useQuery,
  useQueryClient,
  useMutation,
  skipToken,
} from "@tanstack/react-query";
import {
  Search,
  RefreshCw,
  Play,
  BookOpen,
  Unlink,
  FileText,
  FileX,
  Combine,
  Check,
  CheckSquare,
  EllipsisVertical,
  Trash2,
  Eye,
  X,
  Settings2,
  ListChecks,
  Sparkles,
} from "lucide-react";
import { deletableArchives, seriesDeletion } from "../lib/api/cbz";
import { countOf, notListedReason } from "../../../server/src/contracts/counts";
import {
  isLibraryContentType,
  type LibraryContentType,
} from "../../../server/src/contracts/libraryContentType";
import type { DoujinSource } from "../lib/api/doujin";
import { fieldPolicy } from "../lib/api/fieldPolicy";
import { enqueue as enqueueJob, jobs, type Job } from "../lib/api/jobs";
import {
  kavitaStatus,
  libraries,
  libraryOverride,
  lowConfidenceCount,
  reviewSeries,
  saveLibraryOverride,
  type SeriesRow,
} from "../lib/api/libraries";
import {
  appliedCover,
  identify as identifySeries,
  series as fetchSeries,
  seriesCandidateMetadata,
  unmatch as unmatchSeries,
  volumeCovers,
} from "../lib/api/series";
import {
  LibraryActivity,
  type MatchBaseline,
  type QueuedLibraryJob,
} from "./libraries/LibraryActivity";
import {
  Button,
  Card,
  Input,
  Label,
  Select,
  Badge,
  StatusBadge,
  Skeleton,
  EmptyState,
  PageHeader,
  ErrorState,
  SegmentedControl,
  TabPanel,
  Spinner,
  Pager,
  ProgressBar,
} from "../components/ui";
import { Switch } from "../components/switch";
import { PageCountPill } from "../components/PageCountPill";
import {
  runBulkUnmatch,
  selectedShelfRows,
  toggleShelfSelection,
} from "../lib/shelfSelection";
import { QUERY_STALE_TIME, queryKeys } from "../lib/queryKeys";
import { BETTER_EDITIONS_TAB } from "./downloader/state";
import { useStartBetterEditionSearch } from "../lib/betterEditions";
import { currentKavita } from "../lib/identifyCurrent";
import { isIdentifyCurrentLoading } from "../lib/identifyGating";
import type { IdentifyInitialMatch } from "../components/IdentifyModal";
import {
  LIBRARY_STALE_TIME,
  libraryOverrideQuery,
  librarySeriesQuery,
  nextPageCovers,
  prefetchLibrary,
  seriesPreviewQuery,
  warmCovers,
} from "../lib/libraryPrefetch";
import { TitleLanguageOptions } from "../components/TitleLanguageOptions";
import {
  isTitleLanguage,
  type TitleLanguage,
} from "../../../server/src/contracts/titleLanguage";
import { lazyDialog } from "../lib/lazyPart";
import type { DeleteArchiveTarget } from "../components/DeleteArchiveDialog";
const ConfirmDialog = lazyDialog(
  () =>
    import("../components/dialog").then((m) => ({ default: m.ConfirmDialog })),
  (props) => (props.open ? () => props.onOpenChange(false) : null)
);
import { buildTagSearchFragment, cn, sourceDisplayName } from "../lib/utils";
import { toast } from "../lib/toast";
import {
  patchShelfSeries,
  refreshSeriesShelves,
  showSyncing,
  syncingSeries as selectSyncingSeries,
  unmatchedRow,
} from "../lib/shelfCache";
import { useSettleTracker } from "../lib/SettleTrackerContext";
import { useStableCallback } from "../lib/useStableCallback";
import { usePrefetchIntent } from "../lib/usePrefetchIntent";
import { useShortlist } from "../lib/useShortlist";
import { MAX_FLIP_ROWS } from "../lib/listMotion";
import {
  DEFAULT_REVIEW_THRESHOLD,
  filterLibraryRows,
  indexLibraryRows,
  LIBRARY_SORTS,
  type LibraryBucket,
  type LibrarySort,
  type LibraryStatusFilter,
  normalizeSort,
  normalizeStatusFilter,
  sortLibraryRows,
} from "../lib/libraryShelf";
import { DOUJIN_SOURCES } from "../../../server/src/contracts/doujin";
import {
  isOneOf,
  isRecord,
  parseJsonRecord,
} from "../../../server/src/contracts/guards";
const SERIES_PAGE_SIZE = 40;
/** Cards from this index on start below the fold at every grid width, so they render lazily. */
const SERIES_CONTAINED_FROM = 12;
const EMPTY_SERIES: SeriesRow[] = [];
const NO_IDS: ReadonlySet<number> = new Set();
const NO_SERIES_IDS: readonly number[] = [];
/** The Review Queue: low-confidence matches across every library. */
const REVIEW_SHELF_QUERY = {
  queryKey: queryKeys.librarySeries("review"),
  queryFn: reviewSeries,
};

/** The series Identify is open on, with what it shows before the series loads. */
interface IdentifyTarget {
  id: number;
  name: string;
  cover?: string | null;
  hasMatch?: boolean;
  initialMatch?: IdentifyInitialMatch | null;
}

const identifyTarget = (row: SeriesRow): IdentifyTarget => ({
  id: row.id,
  name: row.name,
  cover: row.cover,
  hasMatch: Boolean(row.providerId),
  initialMatch:
    row.providerId && row.providerSeriesId
      ? {
          providerId: row.providerId,
          providerSeriesId: row.providerSeriesId,
          matchScore: row.matchScore ?? null,
        }
      : null,
});

const BULK_UNMATCH_CONCURRENCY = 4;
/** Chips shown in the selection bar before the rest fold behind "+N more". */
const SELECTION_CHIP_LIMIT = 12;

const deletionRefused = (reason: string) =>
  toast({
    tone: "danger",
    title: "Cannot delete this series' files",
    description: reason,
  });

/** The files "Delete files" is about to delete, as its dialog counts them. */
const deletedFiles = ({ own, sideFiles }: { own: number; sideFiles: number }) =>
  `${countOf(own, "file", "files")}${
    sideFiles
      ? ` and ${countOf(sideFiles, "cover, metadata or system file", "cover, metadata and system files")}`
      : ""
  }`;

// Dialogs open on demand, so they stay out of the shelf's first paint and are
// fetched once the shelf is idle; the first open is then as quick as before.
const loadIdentifyModal = () => import("../components/IdentifyModal");
const loadComicInfoModal = () => import("../components/ComicInfoModal");
const loadSeriesPreviewModal = () => import("../components/SeriesPreviewModal");
const loadMergeSeriesModal = () => import("../components/MergeSeriesModal");
const loadDeleteArchiveDialog = () =>
  import("../components/DeleteArchiveDialog");
// Memoized, with stable props from the page: an open dialog re-renders only
// when what it shows changes, never on the page's unrelated updates.
const IdentifyModal = lazyDialog(
  () =>
    loadIdentifyModal().then((m) => ({ default: React.memo(m.IdentifyModal) })),
  (props) => props.onClose
);
const ComicInfoModal = lazyDialog(
  () =>
    loadComicInfoModal().then((m) => ({
      default: React.memo(m.ComicInfoModal),
    })),
  (props) => props.onClose
);
const SeriesPreviewModal = lazyDialog(
  () =>
    loadSeriesPreviewModal().then((m) => ({
      default: React.memo(m.SeriesPreviewModal),
    })),
  (props) => props.onClose
);
const MergeSeriesModal = lazyDialog(
  () =>
    loadMergeSeriesModal().then((m) => ({
      default: React.memo(m.MergeSeriesModal),
    })),
  (props) => props.onClose
);
const DeleteArchiveDialog = lazyDialog(
  () =>
    loadDeleteArchiveDialog().then((m) => ({
      default: React.memo(m.DeleteArchiveDialog),
    })),
  (props) => props.onClose
);
const DIALOG_PREFETCH_DELAY_MS = 1500;
function prefetchLibraryDialogs() {
  for (const load of [
    loadIdentifyModal,
    loadComicInfoModal,
    loadSeriesPreviewModal,
    loadMergeSeriesModal,
    loadDeleteArchiveDialog,
  ])
    void load().catch(() => undefined);
}

const LIBRARY_STATE_KEY = "h-tosho:library-state";

interface LibraryStateCache {
  query?: string;
  statusFilter?: string;
  sortBy?: LibrarySort;
  lastLibraryId?: number;
  pages?: Record<string, number>;
}

/** Updates not yet written; reads merge them in so state is never observed stale. */
let pendingLibraryState: Partial<LibraryStateCache> | null = null;
let libraryStateTimer: ReturnType<typeof setTimeout> | undefined;
const LIBRARY_STATE_WRITE_DELAY_MS = 300;

function flushLibraryState() {
  clearTimeout(libraryStateTimer);
  libraryStateTimer = undefined;
  const update = pendingLibraryState;
  pendingLibraryState = null;
  if (!update) return;
  try {
    const current =
      parseJsonRecord(sessionStorage.getItem(LIBRARY_STATE_KEY) ?? "{}") ?? {};
    sessionStorage.setItem(
      LIBRARY_STATE_KEY,
      JSON.stringify({ ...current, ...update })
    );
  } catch {
    /* storage unavailable: the shelf just starts fresh next visit */
  }
}

/** The shelf's session state, keeping only fields that still have a usable value. */
function parseLibraryState(json: string): LibraryStateCache {
  const stored = parseJsonRecord(json) ?? {};
  const { query, statusFilter, sortBy, lastLibraryId, pages } = stored;
  return {
    ...(typeof query === "string" ? { query } : {}),
    ...(typeof statusFilter === "string" ? { statusFilter } : {}),
    ...(isOneOf(LIBRARY_SORTS, sortBy) ? { sortBy } : {}),
    ...(typeof lastLibraryId === "number" ? { lastLibraryId } : {}),
    ...(isRecord(pages)
      ? {
          pages: Object.fromEntries(
            Object.entries(pages).filter(
              (entry): entry is [string, number] => typeof entry[1] === "number"
            )
          ),
        }
      : {}),
  };
}

function readLibraryState(): LibraryStateCache {
  let stored: LibraryStateCache = {};
  try {
    stored = parseLibraryState(
      sessionStorage.getItem(LIBRARY_STATE_KEY) ?? "{}"
    );
  } catch {
    /* fall through with an empty cache */
  }
  return pendingLibraryState ? { ...stored, ...pendingLibraryState } : stored;
}

/** Debounced sessionStorage write, so typing in the search box doesn't serialize on every keystroke. */
function writeLibraryState(update: Partial<LibraryStateCache>) {
  pendingLibraryState = pendingLibraryState
    ? { ...pendingLibraryState, ...update }
    : { ...update };
  clearTimeout(libraryStateTimer);
  libraryStateTimer = setTimeout(
    flushLibraryState,
    LIBRARY_STATE_WRITE_DELAY_MS
  );
}
if (typeof window !== "undefined")
  window.addEventListener("pagehide", flushLibraryState);

function MatchingTags({ matches }: { matches: readonly string[] }) {
  if (!matches.length) return null;
  return (
    <p
      className="min-w-0 break-words text-xs text-muted line-clamp-2"
      title={`Matching tags: ${matches.join(", ")}`}
    >
      <span className="font-medium">Tags · </span>
      {matches.join(", ")}
    </p>
  );
}

function Cover({
  src,
  name,
  className,
  priority = false,
}: {
  src?: string | null;
  name: string;
  className?: string;
  priority?: boolean;
}) {
  // Remember which URL failed, so a new cover gets its own chance to load.
  const [failedSrc, setFailedSrc] = React.useState<string | null>(null);
  const failed = failedSrc !== null && failedSrc === src;
  // Covers may be absolute provider URLs or same-origin relative paths
  // (e.g. the Kavita proxy at /api/kavita/series/{id}/cover). Fall back to a
  // letter placeholder when there is no URL or the image fails to load
  // (e.g. Kavita returns 404 because the cover file is missing on disk).
  const showImage =
    !failed &&
    src !== null &&
    src !== undefined &&
    src !== "" &&
    (/^https?:\/\//i.test(src) || src.startsWith("/"));
  if (showImage) {
    return (
      <img
        src={src}
        alt={name}
        className={cn("h-full w-full object-cover", className)}
        loading={priority ? "eager" : "lazy"}
        decoding="async"
        fetchPriority={priority ? "high" : undefined}
        onError={() => setFailedSrc(src)}
      />
    );
  }
  return (
    <div
      className={cn(
        "flex h-full w-full items-center justify-center bg-surface-2 text-2xl font-semibold text-muted",
        className
      )}
    >
      {name.charAt(0).toUpperCase()}
    </div>
  );
}
/** Site icons for "More by this artist"; names come from the descriptors. */
const ARTIST_SOURCE_ICONS: Record<DoujinSource, string> = {
  hitomi: "hitomi.png",
  nhentai: "nhentai.png",
  ehentai: "ehentai.svg",
};

function CardActionMenu({
  row,
  deleteDisabled,
  onPreview,
  onEdit,
  onUnmatch,
  onDeleteArchive,
  onDelete,
  onFindBetterEditions,
  onSearchArtist,
}: {
  row: SeriesRow;
  deleteDisabled: boolean;
  onPreview: () => void;
  onEdit: () => void;
  onUnmatch: () => void;
  onDeleteArchive: () => void;
  onDelete: () => void;
  onFindBetterEditions: () => void;
  onSearchArtist: (row: SeriesRow, source: DoujinSource) => void;
}) {
  const galleries = useAuth().doujinFeatures === "on";
  const queryClient = useQueryClient();
  const [open, setOpen] = React.useState(false);
  const root = React.useRef<HTMLDivElement>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const menuId = React.useId();
  const focusLast = React.useRef(false);

  React.useEffect(() => {
    if (!open) return undefined;
    const menu = root.current?.querySelector<HTMLElement>('[role="menu"]');
    if (menu) {
      const bounds = menu.getBoundingClientRect();
      const offset =
        bounds.left < 8
          ? 8 - bounds.left
          : Math.min(0, window.innerWidth - 8 - bounds.right);
      menu.style.transform = `translateX(${offset}px)`;
    }
    const items =
      root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    (focusLast.current ? items?.[items.length - 1] : items?.[0])?.focus();
    const close = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || !root.current?.contains(target))
        setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    const resize = () => setOpen(false);
    window.addEventListener("resize", resize);
    return () => {
      document.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", resize);
    };
  }, [open]);

  const searchArtist = (source: DoujinSource) => {
    setOpen(false);
    onSearchArtist(row, source);
  };

  const menuKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')
    );
    const active = document.activeElement;
    const index = active instanceof HTMLElement ? items.indexOf(active) : -1;
    let next = -1;
    if (event.key === "ArrowDown") next = (index + 1) % items.length;
    if (event.key === "ArrowUp")
      next = (index + items.length - 1) % items.length;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = items.length - 1;
    if (
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      const match = [
        ...items.slice(index + 1),
        ...items.slice(0, index + 1),
      ].find((item) =>
        item.textContent
          ?.trim()
          .toLowerCase()
          .startsWith(event.key.toLowerCase())
      );
      if (match) next = items.indexOf(match);
    }
    if (next >= 0) {
      event.preventDefault();
      items[next]?.focus();
    }
  };

  return (
    <div
      ref={root}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      className="absolute right-1.5 top-1.5 z-30"
    >
      <button
        ref={trigger}
        type="button"
        aria-label={`Actions for ${row.name}`}
        aria-haspopup="menu"
        aria-controls={open ? menuId : undefined}
        aria-expanded={open}
        onClick={() => {
          focusLast.current = false;
          setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            focusLast.current = event.key === "ArrowUp";
            setOpen(true);
          }
        }}
        className="ui-button-icon flex h-11 w-11 items-center justify-center rounded-md border border-border bg-surface/90 text-foreground transition-colors duration-150 hover:border-primary hover:bg-surface"
      >
        <EllipsisVertical className="h-5 w-5" />
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={`Actions for ${row.name}`}
          onKeyDown={menuKeys}
          className="absolute right-0 top-full mt-1 w-52 overflow-hidden rounded-md border border-border bg-surface p-1 text-foreground shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            onPointerEnter={() =>
              void queryClient.prefetchQuery(seriesPreviewQuery(row.id))
            }
            onClick={() => {
              setOpen(false);
              trigger.current?.focus();
              onPreview();
            }}
            className="flex max-lg:min-h-11 pointer-coarse:min-h-11 w-full items-center gap-2 rounded px-3 py-2 text-left text-sm transition-colors hover:bg-surface-2"
          >
            <Eye className="h-4 w-4" /> Preview pages
          </button>
          <div role="separator" className="mx-1 my-1 h-px bg-border" />
          {galleries && (
            <>
              {row.artists?.length ? (
                <>
                  <p className="px-3 pb-1 pt-1.5 text-xs font-medium text-muted">
                    More by this artist
                  </p>
                  {DOUJIN_SOURCES.map((source) => (
                    <button
                      key={source}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      onClick={() => searchArtist(source)}
                      className="flex max-lg:min-h-11 pointer-coarse:min-h-11 w-full items-center gap-2 rounded px-3 py-2 text-left text-sm transition-colors hover:bg-surface-2"
                    >
                      <img
                        src={`/${ARTIST_SOURCE_ICONS[source]}`}
                        alt=""
                        width={20}
                        height={20}
                        loading="lazy"
                        decoding="async"
                        className="h-5 w-5 rounded object-contain"
                        aria-hidden="true"
                      />
                      {sourceDisplayName(source)}
                    </button>
                  ))}
                </>
              ) : null}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  setOpen(false);
                  trigger.current?.focus();
                  onFindBetterEditions();
                }}
                className="flex max-lg:min-h-11 pointer-coarse:min-h-11 w-full items-center gap-2 rounded px-3 py-2 text-left text-sm transition-colors hover:bg-surface-2"
              >
                <Sparkles aria-hidden="true" className="h-4 w-4" /> Find better
                editions
              </button>
              <div role="separator" className="mx-1 my-1 h-px bg-border" />
            </>
          )}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            onClick={() => {
              setOpen(false);
              trigger.current?.focus();
              onEdit();
            }}
            className="flex max-lg:min-h-11 pointer-coarse:min-h-11 w-full items-center gap-2 rounded px-3 py-2 text-left text-sm transition-colors hover:bg-surface-2"
          >
            <FileText className="h-4 w-4" /> Edit ComicInfo.xml
          </button>
          {row.providerId && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setOpen(false);
                trigger.current?.focus();
                onUnmatch();
              }}
              className="flex max-lg:min-h-11 pointer-coarse:min-h-11 w-full items-center gap-2 rounded px-3 py-2 text-left text-sm transition-colors hover:bg-surface-2"
            >
              <Unlink className="h-4 w-4" /> Unmatch series
            </button>
          )}
          <div role="separator" className="mx-1 my-1 h-px bg-border" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-disabled={deleteDisabled || undefined}
            onClick={() => {
              if (deleteDisabled) return;
              setOpen(false);
              trigger.current?.focus();
              onDeleteArchive();
            }}
            className="flex max-lg:min-h-11 pointer-coarse:min-h-11 w-full items-center gap-2 rounded px-3 py-2 text-left text-sm text-danger transition-colors hover:bg-surface-2 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <FileX className="h-4 w-4" /> Delete one file
          </button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-disabled={deleteDisabled || undefined}
            onClick={() => {
              if (deleteDisabled) return;
              setOpen(false);
              trigger.current?.focus();
              onDelete();
            }}
            className="flex max-lg:min-h-11 pointer-coarse:min-h-11 w-full items-center gap-2 rounded px-3 py-2 text-left text-sm text-danger transition-colors hover:bg-surface-2 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <Trash2 className="h-4 w-4" /> Delete files
          </button>
        </div>
      )}
    </div>
  );
}

/** Rarely-used library maintenance lives behind one button so the toolbar stays on a single task. */
function LibraryToolsMenu({
  children,
}: {
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  const root = React.useRef<HTMLDivElement>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const panelId = React.useId();
  React.useEffect(() => {
    if (!open) return undefined;
    const close = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || !root.current?.contains(target))
        setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  return (
    <div
      ref={root}
      className="relative ml-auto"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <Button
        ref={trigger}
        variant="ghost"
        className="min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <Settings2 className="h-4 w-4" aria-hidden="true" /> Library tools
      </Button>
      {open && (
        <div
          id={panelId}
          role="group"
          aria-label="Library tools"
          className="absolute right-0 top-full z-40 mt-1 flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-md border border-border bg-surface p-3 shadow-xl"
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

/** One contextual action per card: the next step for that book, quiet when nothing is needed. */
function cardAction(
  row: SeriesRow,
  bucket: LibraryBucket
): { label: string; aria: string; needsAction: boolean } {
  switch (bucket) {
    case "failed":
      return {
        label: "Retry",
        aria: `Retry identification for ${row.name}`,
        needsAction: true,
      };
    case "unmatched":
      return {
        label: "Identify",
        aria: `Identify ${row.name} with a provider`,
        needsAction: true,
      };
    case "review":
      return {
        label: "Review",
        aria: `Review match for ${row.name}`,
        needsAction: true,
      };
    case "matched":
    case "other":
    default:
      return {
        label: "Details",
        aria: `Details for ${row.name}`,
        needsAction: false,
      };
  }
}

interface SeriesCardProps {
  row: SeriesRow;
  bucket: LibraryBucket;
  review: boolean;
  selectMode: boolean;
  checked: boolean;
  flashed: boolean;
  deletePending: boolean;
  deleteDisabled: boolean;
  matchingTags: readonly string[];
  priority?: boolean;
  /** Below the fold: the browser may skip rendering it until it nears the viewport. */
  contained?: boolean;
  onOpen: (row: SeriesRow) => void;
  onPrefetch?: (row: SeriesRow) => void;
  /** `range`: Shift+click, toggling every series from the last toggled one. */
  onToggle: (id: number, range: boolean) => void;
  onPreview: (row: SeriesRow) => void;
  onEdit: (row: SeriesRow) => void;
  onUnmatch: (row: SeriesRow) => void;
  onDeleteArchive: (row: SeriesRow) => void;
  onDelete: (row: SeriesRow) => void;
  onFindBetterEditions: (row: SeriesRow) => void;
  onSearchArtist: (row: SeriesRow, source: DoujinSource) => void;
}

/** Tag lists are rebuilt on every search keystroke; an equal list keeps the card memoized. */
function sameSeriesCardProps(a: SeriesCardProps, b: SeriesCardProps) {
  const entries = Object.entries(a);
  return (
    entries.length === Object.keys(b).length &&
    entries.every(
      ([key, value]) =>
        key === "matchingTags" || Object.is(value, Reflect.get(b, key))
    ) &&
    a.matchingTags.length === b.matchingTags.length &&
    a.matchingTags.every((tag, i) => tag === b.matchingTags[i])
  );
}

/** Memoized: polls keep unchanged rows referentially equal, and checking one card re-renders only that card. */
const SeriesCard = React.memo(function SeriesCard({
  row: r,
  bucket,
  review,
  selectMode,
  checked,
  flashed,
  deletePending,
  deleteDisabled,
  matchingTags,
  priority = false,
  contained = false,
  onOpen,
  onPrefetch,
  onToggle,
  onPreview,
  onEdit,
  onUnmatch,
  onDeleteArchive,
  onDelete,
  onFindBetterEditions,
  onSearchArtist,
}: SeriesCardProps) {
  const action = cardAction(r, bucket);
  const intent = usePrefetchIntent(selectMode ? undefined : onPrefetch);
  const { onPointerEnter, onPointerLeave, ...buttonIntent } = intent(r);
  return (
    <Card
      data-library-motion-id={`shelf:${r.id}`}
      onPointerEnter={selectMode ? undefined : onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={cn(
        "ui-card-interactive group relative z-0 flex min-w-0 flex-col transition-colors duration-200 focus-within:z-40",
        checked
          ? "border-primary bg-primary/10 ring-2 ring-primary"
          : "hover:border-border-2",
        flashed && "library-card-changed",
        contained && "library-card-contained"
      )}
    >
      <button
        type="button"
        data-grid-cell
        className="flex w-full flex-col rounded-xl text-left"
        {...(!selectMode && buttonIntent)}
        onMouseDown={(event) => {
          // Shift+click would otherwise also highlight the text in between.
          if (selectMode && event.shiftKey) event.preventDefault();
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (selectMode) onToggle(r.id, event.shiftKey);
          else onOpen(r);
        }}
        title={
          selectMode
            ? checked
              ? "Deselect series"
              : "Select series"
            : `${r.providerId ? "Review metadata for" : "Identify"} ${r.name}`
        }
        aria-label={
          selectMode
            ? checked
              ? `Deselect ${r.name}`
              : `Select ${r.name}`
            : `${r.providerId ? "Review metadata for" : "Identify"} ${r.name}`
        }
        aria-pressed={selectMode ? checked : undefined}
      >
        {selectMode && (
          <span
            className={cn(
              "pointer-events-none absolute left-2 top-2 z-20 flex h-8 w-8 items-center justify-center rounded-md border transition-colors duration-150",
              checked
                ? "border-primary-button bg-primary-button text-white"
                : "border-border-2 bg-surface text-muted"
            )}
            aria-hidden
          >
            {checked ? (
              <Check className="library-selection-check h-5 w-5" />
            ) : (
              <span className="h-4 w-4 rounded-sm border-2 border-current" />
            )}
          </span>
        )}
        <div className="relative aspect-[3/4] w-full overflow-hidden rounded-t-xl">
          <Cover
            src={r.cover}
            name={r.name}
            className="library-cover"
            priority={priority}
          />
          <PageCountPill
            pageCount={r.pageCount}
            className="absolute bottom-2 right-2"
          />
        </div>
        <div className="min-w-0 w-full px-3 pt-3">
          <p
            className="min-h-10 overflow-hidden text-sm font-medium leading-5 [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2]"
            title={r.name}
          >
            {r.name}
          </p>
        </div>
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-2 px-3 pb-3 pt-2">
        <div className="flex min-h-6 flex-wrap items-center gap-1">
          {bucket === "review" ? (
            <Badge tone="warning">
              Needs review · {Math.round((r.matchScore ?? 0) * 100)}%
            </Badge>
          ) : (
            <StatusBadge status={r.status} />
          )}
          <span
            role="status"
            className="flex items-center gap-1.5 text-xs text-muted empty:absolute"
          >
            {deletePending && (
              <>
                <Spinner className="shrink-0" /> Resolving folder…
              </>
            )}
          </span>
        </div>
        {r.status === "failed" && (
          <p
            className="break-words text-xs text-danger line-clamp-2"
            title={r.errorMessage || undefined}
          >
            {r.errorMessage ||
              "Matching or sync failed. Retry identification, or check provider settings."}
          </p>
        )}
        {!!r.artists?.length && (
          <p
            className="min-w-0 break-words text-xs font-medium text-foreground line-clamp-2"
            title={`Artists: ${r.artists.join(", ")}`}
          >
            <span className="text-muted">
              Artist{r.artists.length > 1 ? "s" : ""} ·{" "}
            </span>
            {r.artists.join(", ")}
          </p>
        )}
        <MatchingTags matches={matchingTags} />
        {review && <p className="text-xs text-muted">{r.libraryName}</p>}
        {!selectMode && (
          <Button
            variant={action.needsAction ? "outline" : "ghost"}
            aria-label={action.aria}
            className={cn(
              "mt-auto min-h-9 w-full px-2 text-xs max-lg:min-h-11 pointer-coarse:min-h-11",
              action.needsAction
                ? "border-primary/40 text-primary-hover hover:text-primary-hover"
                : "text-muted"
            )}
            onClick={() => onOpen(r)}
          >
            {action.label}
          </Button>
        )}
        {selectMode && (
          <Button
            size="sm"
            className="mt-auto"
            variant={checked ? "default" : "outline"}
            aria-pressed={checked}
            aria-label={`${checked ? "Remove" : "Select"} ${r.name} ${checked ? "from" : "for"} merging`}
            onMouseDown={(event) => {
              if (event.shiftKey) event.preventDefault();
            }}
            onClick={(event) => onToggle(r.id, event.shiftKey)}
          >
            <CheckSquare className="h-4 w-4" />
            {checked ? "Selected" : "Select"}
          </Button>
        )}
      </div>
      {!selectMode && (
        <CardActionMenu
          row={r}
          deleteDisabled={deleteDisabled}
          onPreview={() => onPreview(r)}
          onEdit={() => onEdit(r)}
          onUnmatch={() => onUnmatch(r)}
          onDeleteArchive={() => onDeleteArchive(r)}
          onDelete={() => onDelete(r)}
          onFindBetterEditions={() => onFindBetterEditions(r)}
          onSearchArtist={onSearchArtist}
        />
      )}
    </Card>
  );
}, sameSeriesCardProps);

const STATUS_CHIPS: readonly { id: LibraryStatusFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "review", label: "Needs review" },
  { id: "unmatched", label: "Unmatched" },
  { id: "failed", label: "Failed" },
  { id: "matched", label: "Matched" },
];

/** Follow visible books through shelf changes; never measure on idle job polls.
 * Changes of `quietKey` (the text filter, the library, the page) neither measure
 * nor animate: typing in the search box never starts dozens of animations per
 * keystroke, and switching library or page swaps the shelf in a single frame. */
function useLibraryMotion(state: string, quietKey: string) {
  const ref = React.useRef<HTMLDivElement>(null);
  const previous = React.useRef<Map<string, { x: number; y: number }> | null>(
    null
  );
  const previousQuiet = React.useRef(quietKey);
  React.useLayoutEffect(() => {
    const quietChanged = previousQuiet.current !== quietKey;
    previousQuiet.current = quietKey;
    const container = ref.current;
    if (!container) return undefined;
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (quietChanged || preference.matches || document.hidden) {
      previous.current = null;
      return undefined;
    }
    const elements = Array.from(
      container.querySelectorAll<HTMLElement>("[data-library-motion-id]")
    );
    if (elements.length === 0 || elements.length > MAX_FLIP_ROWS) {
      previous.current = null;
      return undefined;
    }
    const origin = container.getBoundingClientRect();
    const positions = new Map<string, { x: number; y: number }>();
    const animations: Animation[] = [];
    // Batch all DOM measurements before starting animations to avoid layout thrashing.
    const measured = elements.flatMap((element) => {
      const id = element.dataset.libraryMotionId;
      return id
        ? [{ element, id, bounds: element.getBoundingClientRect() }]
        : [];
    });
    measured.forEach(({ element, id, bounds }) => {
      const position = {
        x: bounds.left - origin.left,
        y: bounds.top - origin.top,
      };
      positions.set(id, position);
      if (
        !previous.current ||
        preference.matches ||
        document.hidden ||
        bounds.bottom < 0 ||
        bounds.top > window.innerHeight ||
        typeof element.animate !== "function"
      )
        return;
      const old = previous.current.get(id);
      const dx = old ? old.x - position.x : 0;
      const dy = old ? old.y - position.y : 0;
      if (old && Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      const nearby =
        old &&
        Math.abs(dx) < bounds.width * 2 &&
        Math.abs(dy) < bounds.height * 2;
      animations.push(
        element.animate(
          nearby
            ? [
                { transform: `translate(${dx}px, ${dy}px)` },
                { transform: "none" },
              ]
            : id.startsWith("selection:")
              ? [
                  { opacity: 0.4, transform: "translateX(-8px)" },
                  { opacity: 1, transform: "none" },
                ]
              : [{ opacity: 0.65 }, { opacity: 1 }],
          {
            duration: nearby ? 260 : 180,
            easing: "cubic-bezier(0.16, 1, 0.3, 1)",
          }
        )
      );
    });
    previous.current = positions;
    const cancel = () => animations.forEach((animation) => animation.cancel());
    const onPreferenceChange = () => {
      if (preference.matches) cancel();
    };
    const onVisibilityChange = () => {
      if (document.hidden) cancel();
    };
    preference.addEventListener("change", onPreferenceChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancel();
      preference.removeEventListener("change", onPreferenceChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [state, quietKey]);
  return ref;
}

/** Arrow keys move between books; Tab still walks the actions inside each card. */
const gridKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
  if (
    ![
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
    ].includes(event.key)
  )
    return;
  const target = event.target;
  if (
    !(target instanceof HTMLElement) ||
    !target.matches("[data-grid-cell]") ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey
  )
    return;
  const cells = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("[data-grid-cell]")
  );
  const index = cells.indexOf(target);
  const rect = target.getBoundingClientRect();
  let next: HTMLElement | undefined;
  if (event.key === "ArrowRight") next = cells[index + 1];
  else if (event.key === "ArrowLeft") next = cells[index - 1];
  else if (event.key === "Home") next = cells[0];
  else if (event.key === "End") next = cells[cells.length - 1];
  else {
    const direction = event.key === "ArrowDown" ? 1 : -1;
    // Measure every cell once, then compare plain numbers.
    const beyond = cells
      .map((cell) => ({ cell, bounds: cell.getBoundingClientRect() }))
      .filter(({ bounds }) => direction * (bounds.top - rect.top) > 4);
    if (beyond.length) {
      const tops = beyond.map(({ bounds }) => bounds.top);
      const rowTop = direction === 1 ? Math.min(...tops) : Math.max(...tops);
      next = beyond
        .filter(({ bounds }) => Math.abs(bounds.top - rowTop) < 4)
        .toSorted(
          (a, b) =>
            Math.abs(a.bounds.left - rect.left) -
            Math.abs(b.bounds.left - rect.left)
        )[0]?.cell;
    }
  }
  if (next) {
    event.preventDefault();
    next.focus();
    next.scrollIntoView({ block: "nearest" });
  }
};

export function Libraries({ review = false }: { review?: boolean }) {
  const { libraryId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const requestedSeries = Number(searchParams.get("series"));
  const linkedSeriesId =
    Number.isSafeInteger(requestedSeries) && requestedSeries > 0
      ? requestedSeries
      : null;
  const [initialState] = React.useState(readLibraryState);
  const [selected, setSelected] = React.useState<number | null>(() => {
    if (libraryId) return Number(libraryId);
    if (!review && linkedSeriesId === null && !searchParams.has("file"))
      return initialState.lastLibraryId ?? null;
    return null;
  });
  const [query, setQuery] = React.useState(
    review ? "" : (initialState.query ?? "")
  );
  const [statusFilter, setStatusFilter] = React.useState<LibraryStatusFilter>(
    () => (review ? "all" : normalizeStatusFilter(initialState.statusFilter))
  );
  const [sortBy, setSortBy] = React.useState<LibrarySort>(() =>
    review ? "name" : normalizeSort(initialState.sortBy)
  );
  const [checked, setChecked] = React.useState<Set<number>>(new Set());
  const [identify, setIdentify] = React.useState<IdentifyTarget | null>(null);
  const [reviewQueue, setReviewQueue] = React.useState<readonly SeriesRow[]>(
    []
  );
  const browseScroll = React.useRef(0);
  const reviewIndex = identify
    ? reviewQueue.findIndex((row) => row.id === identify.id)
    : -1;
  const nextReview =
    reviewIndex >= 0 ? reviewQueue[reviewIndex + 1] : undefined;
  React.useEffect(() => {
    if (!identify || !nextReview) return;
    const nextId = nextReview.id;
    void qc.prefetchQuery({
      queryKey: queryKeys.series(nextId),
      queryFn: ({ signal }) => fetchSeries(nextId, { signal }),
      staleTime: QUERY_STALE_TIME.SHORT,
    });
    void qc.prefetchQuery({
      queryKey: queryKeys.fieldPolicy(nextId),
      queryFn: ({ signal }) => fieldPolicy(nextId, { signal }),
      staleTime: QUERY_STALE_TIME.SHORT,
    });
    void qc.prefetchQuery({
      queryKey: queryKeys.appliedCover(nextId),
      queryFn: ({ signal }) => appliedCover(nextId, { signal }),
      staleTime: QUERY_STALE_TIME.SHORT,
    });
    if (nextReview.providerId && nextReview.providerSeriesId) {
      const providerId = nextReview.providerId;
      const providerSeriesId = nextReview.providerSeriesId;
      void qc.prefetchQuery({
        queryKey: queryKeys.identifyPreview(
          nextId,
          providerId,
          providerSeriesId
        ),
        queryFn: ({ signal }) =>
          seriesCandidateMetadata(nextId, providerId, providerSeriesId, {
            signal,
          }),
        staleTime: QUERY_STALE_TIME.SHORT,
      });
      if (providerId === "mangadex") {
        void qc.prefetchQuery({
          queryKey: queryKeys.volumeCovers(
            nextId,
            providerId,
            providerSeriesId
          ),
          queryFn: ({ signal }) =>
            volumeCovers(nextId, providerId, providerSeriesId, { signal }),
          staleTime: QUERY_STALE_TIME.SHORT,
        });
      }
    } else {
      void qc.prefetchQuery({
        queryKey: queryKeys.identify(nextId),
        queryFn: ({ signal }) => identifySeries(nextId, { signal }),
        staleTime: 60_000,
      });
    }
    if (nextReview.cover) {
      const img = new Image();
      img.src = nextReview.cover;
    }
  }, [identify, nextReview, qc]);
  const [comicInfo, setComicInfo] = React.useState<{
    id: number;
    name: string;
  } | null>(null);
  const [preview, setPreview] = React.useState<{
    id: number;
    name: string;
  } | null>(null);
  const [mergeOpen, setMergeOpen] = React.useState(false);
  const [selectMode, setSelectMode] = React.useState(false);
  const [page, setPage] = React.useState(() =>
    libraryId ? (initialState.pages?.[libraryId] ?? 1) : 1
  );
  const [unmatchTarget, setUnmatchTarget] = React.useState<SeriesRow | null>(
    null
  );
  const [deleteTarget, setDeleteTarget] = React.useState<{
    id: number;
    name: string;
    dir: string;
    own: number;
    sideFiles: number;
    unlisted: number;
    wholeFolder: boolean;
  } | null>(null);
  const [deleteArchiveTarget, setDeleteArchiveTarget] =
    React.useState<DeleteArchiveTarget | null>(null);
  const [recoveryFile, setRecoveryFile] = React.useState<string | null>(null);
  const [lastQueuedJob, setLastQueuedJob] =
    React.useState<QueuedLibraryJob | null>(null);
  /** Books a finished match run changed, highlighted for a moment by the activity banner. */
  const [flashIds, setFlashIds] = React.useState<ReadonlySet<number>>(NO_IDS);
  const [bulkUnmatchOpen, setBulkUnmatchOpen] = React.useState(false);
  // The confirm dialogs mount on first use and then stay, so they can animate out.
  const [confirmMounted, setConfirmMounted] = React.useState(false);
  if (
    !confirmMounted &&
    (unmatchTarget !== null || bulkUnmatchOpen || deleteTarget !== null)
  )
    setConfirmMounted(true);
  const [matchBaseline, setMatchBaseline] =
    React.useState<MatchBaseline | null>(null);
  const linkedSeries = useQuery({
    queryKey: queryKeys.series(linkedSeriesId),
    queryFn:
      linkedSeriesId != null
        ? ({ signal }) => fetchSeries(linkedSeriesId, { signal })
        : skipToken,
    enabled: linkedSeriesId !== null,
  });
  // Apply each new link (?series, ?q, ?file) once, as soon as what it needs has loaded.
  const linkKey = searchParams.toString();
  const [handledLink, setHandledLink] = React.useState("");
  if (linkKey !== handledLink) {
    if (searchParams.get("file") && !linkedSeriesId) {
      setRecoveryFile(searchParams.get("file"));
      setHandledLink(linkKey);
    } else if (linkedSeries.data && linkedSeriesId !== null) {
      const series = linkedSeries.data.series;
      setSelected(series.libraryId);
      setQuery(searchParams.get("q") ?? series.name);
      setStatusFilter("all");
      setPage(1);
      const storedMatch = linkedSeries.data.match;
      const target = {
        id: series.id,
        name: series.name,
        cover: series.cover,
        hasMatch: storedMatch !== null,
        initialMatch:
          storedMatch?.providerId && storedMatch.providerSeriesId
            ? {
                providerId: storedMatch.providerId,
                providerSeriesId: storedMatch.providerSeriesId,
                matchScore: storedMatch.matchScore ?? null,
              }
            : null,
      };
      if (searchParams.get("action") === "identify") setIdentify(target);
      if (searchParams.get("action") === "comicinfo") setComicInfo(target);
      setHandledLink(linkKey);
    } else if (!linkedSeriesId) {
      if (searchParams.has("q")) {
        setQuery(searchParams.get("q") ?? "");
        setStatusFilter("all");
        setPage(1);
      }
      setHandledLink(linkKey);
    }
  }

  // Moving to another library's route opens it on its remembered page, with
  // nothing selected. Picking a library only navigates, so the switch is this
  // one render; unchanged state is left alone rather than set again.
  const [routeLibraryId, setRouteLibraryId] = React.useState(libraryId);
  if (libraryId !== routeLibraryId) {
    setRouteLibraryId(libraryId);
    if (libraryId) {
      const nextPage = readLibraryState().pages?.[libraryId] ?? 1;
      if (selected !== Number(libraryId)) setSelected(Number(libraryId));
      if (page !== nextPage) setPage(nextPage);
      if (checked.size > 0) setChecked(new Set());
      if (mergeOpen) setMergeOpen(false);
    }
  }

  const pickLibrary = (id: number) => {
    if (String(id) !== libraryId) void navigate(`/libraries/${id}`);
    else if (id !== selected) setSelected(id);
  };
  const prefetchLibraryTab = (id: number) => {
    if (id !== selected && !needsConnection) void prefetchLibrary(qc, id);
  };

  const connection = useQuery({
    queryKey: queryKeys.kavitaStatus(),
    queryFn: kavitaStatus,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
  });
  const needsConnection = connection.data?.configured === false;
  const libs = useQuery({
    queryKey: queryKeys.libraries(),
    queryFn: libraries,
    enabled: !needsConnection,
    staleTime: LIBRARY_STALE_TIME,
  });
  // The sidebar's LowConfidenceBadge already polls this key every minute; a
  // second interval here would only double the requests.
  const reviewCount = useQuery({
    queryKey: queryKeys.lowConfidence(),
    queryFn: lowConfidenceCount,
    enabled: !needsConnection,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
  });
  // The full series list is expensive server-side (Kavita fan-out per request),
  // so only refresh it while a job that can touch this shelf is running — the
  // Settle tracker's ['jobs'] poll drives this. `select` reduces each poll to
  // one boolean, so job progress ticks don't re-render the page through it.
  // When the last active job finishes, one explicit refresh captures the outcome.
  const selectHasRelevantActiveJob = React.useCallback(
    (all: Job[]) =>
      all.some((j) => {
        if (
          (j.status !== "queued" && j.status !== "running") ||
          // Neither touches a shelf: they only read providers and the library.
          j.type === "check-watched-searches" ||
          j.type === "find-better-editions"
        )
          return false;
        if (review) return true;
        const payloadLibrary = j.payload.libraryId;
        const jobLibrary =
          typeof payloadLibrary === "number"
            ? payloadLibrary
            : j.context?.libraryId;
        return jobLibrary === undefined || jobLibrary === selected;
      }),
    [review, selected]
  );
  const { data: hasRelevantActiveJob = false } = useQuery({
    queryKey: queryKeys.jobs(),
    queryFn: jobs,
    enabled: false,
    select: selectHasRelevantActiveJob,
  });

  const series = useQuery({
    // Mutations and Settles refresh a library's shelf explicitly, so it stays
    // fresh for a while; the Review Queue spans every library.
    ...(review ? REVIEW_SHELF_QUERY : librarySeriesQuery(selected)),
    enabled: !needsConnection && (review || selected !== null),
    refetchInterval: hasRelevantActiveJob && !identify ? 15_000 : false,
  });
  const currentMeta = useQuery({
    queryKey: queryKeys.series(identify?.id),
    queryFn:
      identify != null
        ? ({ signal }) => fetchSeries(identify.id, { signal })
        : skipToken,
    enabled: identify !== null,
  });
  const override = useQuery({
    ...libraryOverrideQuery(selected),
    enabled: !review && selected !== null,
  });

  // Land on the last visited library (or first available) once libraries load.
  // A recovery link (?file) stays on /libraries, so it picks the library here
  // instead of navigating.
  const landingLibraries =
    review || linkedSeriesId !== null || !libs.data || libs.data.length === 0
      ? null
      : libs.data;
  const selectionMissing =
    landingLibraries !== null &&
    (selected === null || !landingLibraries.some((l) => l.id === selected));
  if (selectionMissing && searchParams.has("file"))
    setSelected(landingLibraries[0].id);
  React.useEffect(() => {
    if (landingLibraries === null || searchParams.has("file")) return;
    if (selectionMissing)
      void navigate(
        `/libraries/${landingLibraries[0].id}${searchParams.size ? `?${searchParams}` : ""}`,
        { replace: true }
      );
    else if (!libraryId) {
      void navigate(
        `/libraries/${selected}${searchParams.size ? `?${searchParams}` : ""}`,
        { replace: true }
      );
    }
  }, [
    landingLibraries,
    selectionMissing,
    selected,
    libraryId,
    navigate,
    searchParams,
  ]);

  // Structurally shared: Task progress ticks keep the same list, and the shelf
  // is only re-derived when a sync starts, settles or its Settle refetch lands.
  const settleTracker = useSettleTracker();
  const settling = React.useSyncExternalStore(
    settleTracker.subscribe,
    settleTracker.settling
  );
  const selectSyncing = React.useCallback(
    (all: Job[]) => selectSyncingSeries(all, settling),
    [settling]
  );
  const { data: syncingSeries = NO_SERIES_IDS } = useQuery({
    queryKey: queryKeys.jobs(),
    queryFn: jobs,
    enabled: false,
    select: selectSyncing,
  });
  const rows = React.useMemo(
    () => showSyncing(series.data ?? EMPTY_SERIES, syncingSeries),
    [series.data, syncingSeries]
  );
  const threshold = reviewCount.data?.threshold ?? DEFAULT_REVIEW_THRESHOLD;
  const thresholdPercent = Math.round(threshold * 100);
  const shelfIndex = React.useMemo(
    () => indexLibraryRows(rows, threshold),
    [rows, threshold]
  );
  const shelf = React.useMemo(
    () => sortLibraryRows(shelfIndex, sortBy),
    [shelfIndex, sortBy]
  );
  const deferredQuery = React.useDeferredValue(query);
  // Keep the old page while typing, then reset in the render that filters it.
  const [pageQuery, setPageQuery] = React.useState(deferredQuery);
  if (pageQuery !== deferredQuery) {
    setPageQuery(deferredQuery);
    setPage(1);
  }
  const filtered = React.useMemo(
    () => filterLibraryRows(shelf, deferredQuery, statusFilter, review),
    [shelf, statusFilter, deferredQuery, review]
  );
  /** A filtered shelf is a work queue: opening any book lets you step through the rest. */
  const openIdentify = (row: SeriesRow, queue?: readonly SeriesRow[]) => {
    browseScroll.current = document.querySelector("main")?.scrollTop ?? 0;
    setReviewQueue(
      queue
        ? [...queue]
        : review || statusFilter !== "all"
          ? filtered.map((entry) => entry.row)
          : []
    );
    setIdentify(identifyTarget(row));
  };
  const closeIdentify = React.useCallback(() => {
    setIdentify(null);
    requestAnimationFrame(() =>
      document.querySelector("main")?.scrollTo({ top: browseScroll.current })
    );
  }, []);
  const identifyNext = React.useMemo(
    () =>
      nextReview ? () => setIdentify(identifyTarget(nextReview)) : undefined,
    [nextReview]
  );
  const identifyName = identify?.name;
  const identifyCurrent = React.useMemo(
    () => currentKavita(currentMeta.data, identifyName ?? ""),
    [currentMeta.data, identifyName]
  );
  const retryIdentifyCurrent = useStableCallback(
    () => void currentMeta.refetch()
  );
  const closeComicInfo = React.useCallback(() => setComicInfo(null), []);
  const closeDeleteArchive = React.useCallback(
    () => setDeleteArchiveTarget(null),
    []
  );
  const closePreview = React.useCallback(() => setPreview(null), []);
  const closeRecovery = React.useCallback(() => setRecoveryFile(null), []);
  const closeMerge = React.useCallback(() => setMergeOpen(false), []);
  const selectedRows = React.useMemo(
    () => selectedShelfRows(shelfIndex.byId, checked),
    [shelfIndex, checked]
  );
  const matchedSelected = React.useMemo(
    () => selectedRows.filter((row) => row.providerId),
    [selectedRows]
  );
  const pageCount = React.useMemo(
    () => Math.max(1, Math.ceil(filtered.length / SERIES_PAGE_SIZE)),
    [filtered.length]
  );
  const currentPage = Math.min(page, pageCount);
  const visibleRows = filtered.slice(
    (currentPage - 1) * SERIES_PAGE_SIZE,
    currentPage * SERIES_PAGE_SIZE
  );
  const motionRef = useLibraryMotion(
    `${visibleRows.map(({ row }) => row.id).join(",")}:${selectMode}`,
    `${review}:${selected}:${currentPage}:${deferredQuery}`
  );
  React.useEffect(() => {
    if (review) return;
    writeLibraryState({ query: deferredQuery, statusFilter, sortBy });
  }, [deferredQuery, statusFilter, sortBy, review]);
  const changePage = (nextPage: number) => {
    setPage(nextPage);
    document.querySelector("main")?.scrollTo({ top: 0 });
  };
  React.useEffect(() => {
    if (selected === null) return;
    writeLibraryState({
      ...(review ? {} : { lastLibraryId: selected }),
      pages: { ...readLibraryState().pages, [selected]: page },
    });
  }, [selected, page, review]);
  const isFiltering = (!review && statusFilter !== "all") || query !== "";
  const clearFilters = () => {
    setQuery("");
    setStatusFilter("all");
    setPage(1);
  };

  /** The series toggled last, where a Shift+click range starts. */
  const selectionAnchor = React.useRef<number | null>(null);
  const filteredIds = React.useMemo(
    () => filtered.map(({ row }) => row.id),
    [filtered]
  );
  const toggleCheck = useStableCallback((id: number, range: boolean) => {
    const anchor = selectionAnchor.current;
    selectionAnchor.current = id;
    setChecked((prev) =>
      toggleShelfSelection(prev, id, { anchor, range, order: filteredIds })
    );
  });
  const uncheck = React.useCallback((id: number) => {
    setChecked((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);
  const prefetchCard = React.useCallback(
    (row: SeriesRow) => {
      void qc.prefetchQuery({
        queryKey: queryKeys.series(row.id),
        queryFn: ({ signal }) => fetchSeries(row.id, { signal }),
        staleTime: QUERY_STALE_TIME.SHORT,
      });
      void qc.prefetchQuery({
        queryKey: queryKeys.fieldPolicy(row.id),
        queryFn: ({ signal }) => fieldPolicy(row.id, { signal }),
        staleTime: QUERY_STALE_TIME.SHORT,
      });
    },
    [qc]
  );
  const checkAll = (ids: readonly number[]) =>
    setChecked((prev) => new Set([...prev, ...ids]));
  const shortlist = useShortlist(selectedRows, SELECTION_CHIP_LIMIT);
  const clearSelection = () => {
    selectionAnchor.current = null;
    setChecked(new Set());
  };
  const [unmatchProgress, setUnmatchProgress] = React.useState<{
    done: number;
    total: number;
  } | null>(null);

  const enqueue = useMutation({
    mutationFn: ({
      type,
      libraryId: targetLibraryId,
    }: {
      type: "scan-new" | "match-unmatched";
      libraryId: number;
    }) => enqueueJob(type, { libraryId: targetLibraryId }),
    onSuccess: (result, variables) => {
      setLastQueuedJob({ id: result.id, ...variables });
      if (variables.type === "match-unmatched") {
        setMatchBaseline({
          jobId: result.id,
          ids: new Set(
            rows
              .filter((row) => row.status === "unmatched")
              .map((row) => row.id)
          ),
        });
      }
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      const libraryName = libs.data?.find(
        (library) => library.id === variables.libraryId
      )?.name;
      toast({
        tone: "info",
        title:
          variables.type === "scan-new" ? "Refresh queued" : "Matching queued",
        description: `${libraryName ? `${libraryName}. ` : ""}Follow progress below or in Tasks.`,
      });
    },
    onError: (error) =>
      toast({
        tone: "danger",
        title: "Could not queue task",
        description: error instanceof Error ? error.message : String(error),
      }),
  });
  const queueLibraryJob = (type: "scan-new" | "match-unmatched") => {
    if (selected !== null && !enqueue.isPending)
      enqueue.mutate({ type, libraryId: selected });
  };
  const showFilter = React.useCallback((status: LibraryStatusFilter) => {
    setStatusFilter(status);
    setPage(1);
  }, []);
  type LibrarySettings = Awaited<ReturnType<typeof libraryOverride>>;
  const updateLibrarySetting = async <
    K extends "autoMatch" | "titleLanguage" | "contentType",
  >(
    targetLibraryId: number,
    field: K,
    value: LibrarySettings[K]
  ) => {
    const key = queryKeys.libraryOverride(targetLibraryId);
    await qc.cancelQueries({ queryKey: key });
    const previous = qc.getQueryData<LibrarySettings>(key);
    if (!previous) return undefined;
    qc.setQueryData(key, { ...previous, [field]: value });
    // Other settings can finish saving while this request is in flight.
    return () =>
      qc.setQueryData<LibrarySettings>(
        key,
        (current) => current && { ...current, [field]: previous[field] }
      );
  };
  const saveAutoMatch = useMutation({
    mutationFn: ({
      libraryId: targetLibraryId,
      autoMatch,
    }: {
      libraryId: number;
      autoMatch: boolean;
    }) => saveLibraryOverride(targetLibraryId, { autoMatch }),
    // One save at a time, so a quick second toggle cannot be overtaken by the first.
    scope: { id: "library-auto-match" },
    // The switch flips in the cache at once; a refused save puts it back.
    onMutate: ({ libraryId: targetLibraryId, autoMatch }) =>
      updateLibrarySetting(targetLibraryId, "autoMatch", autoMatch),
    onError: (error, _variables, rollback) => {
      rollback?.();
      toast({
        tone: "danger",
        title: "Could not update auto-match",
        description: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const saveTitleLanguage = useMutation({
    mutationFn: ({
      libraryId: targetLibraryId,
      titleLanguage,
    }: {
      libraryId: number;
      titleLanguage: TitleLanguage | null;
    }) => saveLibraryOverride(targetLibraryId, { titleLanguage }),
    scope: { id: "library-title-language" },
    onMutate: ({ libraryId: targetLibraryId, titleLanguage }) =>
      updateLibrarySetting(targetLibraryId, "titleLanguage", titleLanguage),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.identifyPreview() });
      void qc.invalidateQueries({ queryKey: queryKeys.homeUpdates() });
    },
    onError: (error, _variables, rollback) => {
      rollback?.();
      toast({
        tone: "danger",
        title: "Could not update title language",
        description: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const saveContentType = useMutation({
    mutationFn: ({
      libraryId: targetLibraryId,
      contentType,
    }: {
      libraryId: number;
      contentType: LibraryContentType;
    }) => saveLibraryOverride(targetLibraryId, { contentType }),
    scope: { id: "library-content-type" },
    onMutate: ({ libraryId: targetLibraryId, contentType }) =>
      updateLibrarySetting(targetLibraryId, "contentType", contentType),
    onSuccess: () => {
      qc.removeQueries({ queryKey: queryKeys.identify(), type: "inactive" });
      void qc.invalidateQueries({
        queryKey: queryKeys.identify(),
        type: "active",
      });
      void qc.invalidateQueries({ queryKey: queryKeys.homeMatches() });
    },
    onError: (error, _variables, rollback) => {
      rollback?.();
      toast({
        tone: "danger",
        title: "Could not update content type",
        description: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const unmatch = useMutation({
    mutationFn: (row: SeriesRow) => unmatchSeries(row.id),
    onSuccess: (res, row) => {
      void refreshSeriesShelves(
        qc,
        patchShelfSeries(qc, [row.id], unmatchedRow)
      );
      setUnmatchTarget(null);
      toast(
        res.coverRepair?.status === "failed"
          ? {
              tone: "danger",
              title: `Unmatched ${row.name}, but the cover could not be restored`,
              description: res.coverRepair.error,
            }
          : { tone: "success", title: "Unmatched", description: row.name }
      );
    },
    onError: (e) =>
      toast({
        tone: "danger",
        title: "Unmatch failed",
        description: e instanceof Error ? e.message : String(e),
      }),
  });

  const bulkUnmatch = useMutation({
    mutationFn: (targets: SeriesRow[]) => {
      setUnmatchProgress({ done: 0, total: targets.length });
      return runBulkUnmatch(targets, unmatchSeries, {
        concurrency: BULK_UNMATCH_CONCURRENCY,
        onProgress: (done, total) => setUnmatchProgress({ done, total }),
      });
    },
    onSuccess: ({ unmatched, failed, coverFailed }) => {
      const ok = unmatched.length;
      void refreshSeriesShelves(
        qc,
        patchShelfSeries(qc, unmatched, unmatchedRow)
      );
      setBulkUnmatchOpen(false);
      // The series that failed stay selected, ready to try again.
      setChecked(new Set(failed));
      toast(
        failed.length
          ? {
              tone: "danger",
              title: `Unmatched ${ok}, ${failed.length} failed`,
              description:
                "The series that failed stay selected, so you can try them again.",
            }
          : coverFailed
            ? {
                tone: "danger",
                title: `Unmatched ${ok} series, ${coverFailed} without a cover`,
                description:
                  "Their covers could not be restored. To retry, open each series' Identify dialog and click Use first page; if it fails again, its message says what to fix.",
              }
            : { tone: "success", title: `Unmatched ${ok} series` }
      );
    },
    onError: (e) =>
      toast({
        tone: "danger",
        title: "Unmatch failed",
        description: e instanceof Error ? e.message : String(e),
      }),
    onSettled: () => setUnmatchProgress(null),
  });

  // "Delete files" and "Delete one file": first ask the server what its Task
  // will accept, for the confirmation dialog, then queue the deletion as a
  // background job — the server re-resolves and validates the path itself.
  const prepareDelete = useMutation({
    mutationFn: async ({
      row: { id, name },
      oneFile,
    }: {
      row: SeriesRow;
      oneFile: boolean;
    }) => {
      if (!oneFile) {
        const res = await seriesDeletion(id);
        if (res.dir === null) deletionRefused(res.reason);
        else setDeleteTarget({ id, name, ...res });
        return;
      }
      const res = await deletableArchives(id);
      if (res.dir === null) deletionRefused(res.reason);
      else if (res.files.length) setDeleteArchiveTarget({ id, name, ...res });
      else
        toast({
          title: "No .cbz files to delete",
          description: res.unlisted
            ? `Kavita does not list any .cbz file in ${res.dir} under this series. Scan the library in Kavita, then try again.`
            : `H-Tosho found no .cbz files in ${res.dir}.`,
        });
    },
    onError: (e) =>
      toast({
        tone: "danger",
        title: "Could not load the series files",
        description: e instanceof Error ? e.message : String(e),
      }),
  });
  const preparingDeleteId = prepareDelete.isPending
    ? prepareDelete.variables.row.id
    : null;
  const deleteSeries = useMutation({
    mutationFn: (target: { id: number; name: string }) =>
      enqueueJob("delete-series", { seriesId: target.id }),
    onSuccess: (_res, target) => {
      // The activity banner and, once the Task settles, the shelf follow the
      // Task list: refresh it now instead of at the next idle poll.
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      setDeleteTarget(null);
      toast({
        tone: "success",
        title: `Deleting “${target.name}”`,
        description:
          "The files are being removed in the background — follow progress on the Tasks page.",
      });
    },
    onError: (e) =>
      toast({
        tone: "danger",
        title: "Could not queue the deletion",
        description: e instanceof Error ? e.message : String(e),
      }),
  });

  const openCard = useStableCallback((row: SeriesRow) => openIdentify(row));
  const previewCard = React.useCallback(
    (row: SeriesRow) => setPreview({ id: row.id, name: row.name }),
    [setPreview]
  );
  const editCard = React.useCallback(
    (row: SeriesRow) => setComicInfo({ id: row.id, name: row.name }),
    [setComicInfo]
  );
  const deleteCard = useStableCallback((row: SeriesRow) =>
    prepareDelete.mutate({ row, oneFile: false })
  );
  const deleteArchiveCard = useStableCallback((row: SeriesRow) =>
    prepareDelete.mutate({ row, oneFile: true })
  );
  // A Better Edition Search for one series. It only lists what it finds, in
  // Discover; a second search is refused while one is queued or running, and
  // the server's reason is shown as it is.
  const findBetterEditions = useStartBetterEditionSearch(() =>
    toast({
      tone: "success",
      title: "Better Edition Search queued",
      description: "Its finds are listed in Discover, under Better editions.",
      action: {
        label: "Open Better editions",
        onClick: () => void navigate(BETTER_EDITIONS_TAB),
      },
    })
  );
  const findBetterEditionsCard = useStableCallback((row: SeriesRow) =>
    findBetterEditions.mutate({ seriesId: row.id })
  );
  const searchArtistCard = useStableCallback(
    (row: SeriesRow, source: DoujinSource) => {
      const artist = row.artists?.[0];
      const fragment = artist
        ? buildTagSearchFragment(artist, "artist", source)
        : null;
      if (fragment)
        void navigate(
          `/downloader?source=${source}&q=${encodeURIComponent(fragment)}`
        );
    }
  );

  const hasSeries = series.data !== undefined;
  React.useEffect(() => {
    if (!hasSeries) return undefined;
    // Respect Data Saver: the dialogs still load on first open.
    if (
      (navigator as Navigator & { connection?: { saveData?: boolean } })
        .connection?.saveData
    )
      return undefined;
    let idle: number | undefined;
    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function")
        idle = window.requestIdleCallback(prefetchLibraryDialogs, {
          timeout: 5000,
        });
      else prefetchLibraryDialogs();
    }, DIALOG_PREFETCH_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      if (idle !== undefined) window.cancelIdleCallback(idle);
    };
  }, [hasSeries]);

  if (needsConnection) {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader
          icon={<BookOpen className="h-5 w-5" />}
          title="Libraries"
          subtitle="Review matches and manage Kavita metadata."
        />
        <Card className="flex flex-col items-center pb-8">
          <EmptyState
            icon={<BookOpen className="h-8 w-8" />}
            title="Connect your Kavita library"
            description="Connect Kavita to browse your series, identify matches, and keep metadata up to date."
          />
          <Button asChild>
            <Link to="/settings#kavita-connection">Connect Kavita</Link>
          </Button>
        </Card>
      </div>
    );
  }

  return (
    <div ref={motionRef} className="flex min-w-0 flex-col gap-4">
      <PageHeader
        icon={<BookOpen className="h-5 w-5" />}
        title={review ? "Review queue" : "Libraries"}
        subtitle={
          review
            ? "Uncertain matches across all your libraries."
            : "Review matches and manage Kavita metadata."
        }
      />
      {linkedSeriesId && linkedSeries.isPending && (
        <p role="status" className="text-sm text-muted">
          Opening series…
        </p>
      )}
      {linkedSeries.isError && (
        <ErrorState
          title="Could not open series"
          description={linkedSeries.error.message}
          onRetry={() => void linkedSeries.refetch()}
        />
      )}
      <Card className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-3 py-3 sm:px-4">
          {libs.isError ? (
            <ErrorState
              title="Could not load libraries"
              description={
                libs.error instanceof Error
                  ? libs.error.message
                  : String(libs.error)
              }
              onRetry={() => void libs.refetch()}
            />
          ) : libs.data && libs.data.length > 0 ? (
            review ? (
              <Button asChild variant="ghost">
                <Link to="/libraries">Back to libraries</Link>
              </Button>
            ) : (
              <>
                <label
                  htmlFor="library-picker"
                  className="flex min-w-0 w-full flex-col gap-1 text-xs font-medium text-muted sm:hidden"
                >
                  Library
                  {/* No prefetch here, unlike the tabs: focusing or tapping
                      the select says nothing about which library comes next,
                      and loading every library's shelf would put a Kavita
                      fan-out per library on each tap. */}
                  <Select
                    id="library-picker"
                    aria-label="Kavita library"
                    value={selected ?? ""}
                    onChange={(event) =>
                      pickLibrary(Number(event.target.value))
                    }
                    title={libs.data.find((lib) => lib.id === selected)?.name}
                    className="min-h-11"
                  >
                    {libs.data.map((lib) => (
                      <option key={lib.id} value={lib.id}>
                        {lib.name}
                      </option>
                    ))}
                  </Select>
                </label>
                <SegmentedControl
                  items={libs.data.map((lib) => ({
                    id: lib.id,
                    label: lib.name,
                  }))}
                  value={selected}
                  onChange={pickLibrary}
                  onItemIntent={prefetchLibraryTab}
                  label="Kavita library"
                  className="hidden sm:flex"
                />
              </>
            )
          ) : (
            <p className="text-sm text-muted">
              {libs.isLoading
                ? "Loading libraries…"
                : "No libraries — connect Kavita in Settings."}
            </p>
          )}
          {!review && reviewCount.data && reviewCount.data.count > 0 && (
            <Link
              to="/libraries/review"
              title={`Matches below ${thresholdPercent}% confidence, across every library`}
              className="inline-flex min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11 shrink-0 items-center gap-2 rounded-md px-2 text-sm font-medium text-primary-hover hover:bg-primary/10"
            >
              <span>
                Review queue
                <span className="hidden md:inline"> · all libraries</span>
              </span>{" "}
              <Badge tone="warning">{reviewCount.data.count}</Badge>
            </Link>
          )}
          {!review && (
            <LibraryToolsMenu>
              {(close) => (
                <>
                  {override.isError && (
                    <ErrorState
                      title="Could not load library settings"
                      description={
                        override.error instanceof Error
                          ? override.error.message
                          : String(override.error)
                      }
                      onRetry={() => void override.refetch()}
                    />
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    className="min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11 w-full justify-start"
                    onClick={() => {
                      queueLibraryJob("scan-new");
                      close();
                    }}
                    disabled={selected === null || enqueue.isPending}
                  >
                    {enqueue.isPending &&
                    enqueue.variables?.type === "scan-new" &&
                    enqueue.variables.libraryId === selected ? (
                      <Spinner />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                    )}{" "}
                    {enqueue.isPending &&
                    enqueue.variables?.type === "scan-new" &&
                    enqueue.variables.libraryId === selected
                      ? "Queuing refresh…"
                      : "Refresh library"}
                  </Button>
                  <label className="flex min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11 w-full cursor-pointer select-none items-center justify-between gap-3 px-1 text-sm font-medium text-foreground">
                    <span className="flex items-center gap-2">
                      Auto-match new series
                    </span>
                    <Switch
                      aria-label="Automatically match new series"
                      checked={override.data?.autoMatch ?? true}
                      onCheckedChange={(autoMatch) => {
                        if (selected !== null)
                          saveAutoMatch.mutate({
                            libraryId: selected,
                            autoMatch,
                          });
                      }}
                      disabled={selected === null || !override.data}
                    />
                  </label>
                  <div className="flex flex-col gap-1 px-1">
                    <Label
                      htmlFor="library-title-language"
                      className="text-sm font-medium text-foreground"
                    >
                      Title language
                    </Label>
                    <Select
                      id="library-title-language"
                      value={override.data?.titleLanguage ?? ""}
                      onChange={(e) => {
                        if (selected === null) return;
                        const value = e.target.value;
                        const titleLanguage =
                          value === ""
                            ? null
                            : isTitleLanguage(value)
                              ? value
                              : undefined;
                        if (titleLanguage !== undefined)
                          saveTitleLanguage.mutate({
                            libraryId: selected,
                            titleLanguage,
                          });
                      }}
                      disabled={selected === null || !override.data}
                      className="min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11 w-full font-normal"
                    >
                      <option value="">Use global setting</option>
                      <TitleLanguageOptions />
                    </Select>
                  </div>
                  <label className="flex flex-col gap-1 px-1 text-sm font-medium text-foreground">
                    Content type
                    <Select
                      value={override.data?.contentType ?? "automatic"}
                      onChange={(event) => {
                        const contentType = event.target.value;
                        if (
                          selected !== null &&
                          isLibraryContentType(contentType)
                        )
                          saveContentType.mutate({
                            libraryId: selected,
                            contentType,
                          });
                      }}
                      disabled={selected === null || !override.data}
                      className="min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11 font-normal"
                    >
                      <option value="automatic">Automatic</option>
                      <option value="manga">Manga</option>
                      <option value="light-novel">Light novels</option>
                    </Select>
                  </label>
                </>
              )}
            </LibraryToolsMenu>
          )}
        </div>

        {!review && (
          <LibraryActivity
            libraryId={selected}
            shelfIds={shelfIndex.byId}
            rows={rows}
            threshold={threshold}
            lastQueuedJob={lastQueuedJob}
            matchBaseline={matchBaseline}
            onShowFilter={showFilter}
            onFlash={setFlashIds}
          />
        )}

        {(review || selected !== null) && (
          <div className="flex flex-col gap-3 p-3 sm:p-4">
            <div className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-2 sm:flex sm:flex-wrap sm:items-center">
              <div className="relative col-span-2 min-w-0 flex-1 sm:basis-64">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                <Input
                  aria-label="Filter series, artists or tags"
                  placeholder="Search series, artists or tags…"
                  title="Use tag:romance to search tags only"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="max-lg:min-h-11 pointer-coarse:min-h-11 w-full pl-8 pr-11 sm:min-h-9"
                />
                {query && (
                  <Button
                    size="icon"
                    variant="ghost"
                    className="absolute right-0 top-1/2 -translate-y-1/2"
                    aria-label="Clear series search"
                    onClick={() => setQuery("")}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                )}
              </div>
              {!review && (
                <Select
                  aria-label="Sort series"
                  value={sortBy}
                  onChange={(e) => {
                    setSortBy(normalizeSort(e.target.value));
                    setPage(1);
                  }}
                  className={cn(
                    "max-lg:min-h-11 pointer-coarse:min-h-11 min-w-0 sm:min-h-9 sm:w-52",
                    selectMode || checked.size > 0 ? "col-span-2" : ""
                  )}
                >
                  <option value="name">Sort · A–Z</option>
                  <option value="date-added">Sort · Date added</option>
                  <option value="confidence">Sort · Least certain first</option>
                </Select>
              )}
              {!review && !selectMode && checked.size === 0 && (
                <Button
                  variant="outline"
                  aria-label="Select to merge"
                  className="max-lg:min-h-11 pointer-coarse:min-h-11 shrink-0 sm:min-h-9"
                  onClick={() => setSelectMode(true)}
                >
                  <CheckSquare className="h-4 w-4" />{" "}
                  <span>
                    Select<span className="hidden sm:inline"> to merge</span>
                  </span>
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <h2
                aria-live="polite"
                aria-atomic="true"
                className="font-sans text-sm font-semibold tabular-nums"
              >
                {series.data
                  ? isFiltering
                    ? `${filtered.length} of ${rows.length} series`
                    : `${rows.length} series`
                  : "Loading…"}
              </h2>
              {review && series.data && (
                <p className="text-xs text-muted">
                  Matches below {thresholdPercent}% confidence · All libraries
                </p>
              )}
              {!review && series.data && rows.length > 0 && (
                <div
                  role="group"
                  aria-label="Filter by match status"
                  className="flex min-w-0 flex-wrap items-center gap-1.5"
                >
                  {STATUS_CHIPS.map((chip) => {
                    const count =
                      chip.id === "all" ? rows.length : shelf.counts[chip.id];
                    if (
                      chip.id !== "all" &&
                      count === 0 &&
                      statusFilter !== chip.id
                    )
                      return null;
                    const active = statusFilter === chip.id;
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        aria-pressed={active}
                        title={
                          chip.id === "review"
                            ? `Matches below ${thresholdPercent}% confidence`
                            : undefined
                        }
                        onClick={() => showFilter(chip.id)}
                        className={cn(
                          "inline-flex min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors duration-150",
                          active
                            ? "border-primary bg-primary/10 text-primary-hover"
                            : "border-border-2 bg-surface text-muted hover:bg-surface-2 hover:text-foreground"
                        )}
                      >
                        {chip.label}{" "}
                        <span className="tabular-nums">{count}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
                {!review && shelf.counts.unmatched > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="max-lg:min-h-11 pointer-coarse:min-h-11"
                    title="Searches your metadata providers for every unmatched series. Certain matches are applied to Kavita without asking. Other likely matches are not applied: review them under Matches to review on Home."
                    onClick={() => queueLibraryJob("match-unmatched")}
                    disabled={selected === null || enqueue.isPending}
                  >
                    {enqueue.isPending &&
                    enqueue.variables?.type === "match-unmatched" &&
                    enqueue.variables.libraryId === selected ? (
                      <Spinner />
                    ) : (
                      <Play className="h-3.5 w-3.5 shrink-0" />
                    )}{" "}
                    Auto-match {shelf.counts.unmatched} unmatched
                  </Button>
                )}
                {!review && statusFilter !== "all" && filtered.length > 0 && (
                  <Button
                    size="sm"
                    className="max-lg:min-h-11 pointer-coarse:min-h-11"
                    onClick={() => openIdentify(filtered[0].row)}
                  >
                    <ListChecks className="h-3.5 w-3.5" /> Review these{" "}
                    {filtered.length}
                  </Button>
                )}
                {review && filtered.length > 0 && (
                  <Button
                    size="sm"
                    onClick={() => openIdentify(filtered[0].row)}
                  >
                    Start review
                  </Button>
                )}
              </div>
            </div>
          </div>
        )}
      </Card>

      {!review && selected !== null && (selectMode || checked.size > 0) && (
        <div
          role="region"
          aria-label="Series selection"
          className="sticky top-0 z-40 -mx-1 flex flex-wrap items-center gap-2 rounded-lg border border-primary/50 bg-surface px-3 py-2 shadow-md sm:mx-0"
        >
          <span
            role="status"
            className="mr-auto text-sm font-medium tabular-nums"
          >
            {checked.size} selected
          </span>
          <Button
            size="sm"
            variant="outline"
            className="max-lg:min-h-11 pointer-coarse:min-h-11 sm:min-h-9"
            onClick={() => checkAll(visibleRows.map(({ row }) => row.id))}
            disabled={visibleRows.every(({ row }) => checked.has(row.id))}
            title={`Select the ${visibleRows.length} series on this page`}
          >
            <span>Select page</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="max-lg:min-h-11 pointer-coarse:min-h-11 sm:min-h-9"
            aria-label="Select all matching"
            onClick={() => checkAll(filteredIds)}
            disabled={filteredIds.every((id) => checked.has(id))}
            title={`Select all ${filteredIds.length} series matching the search and filter`}
          >
            <span>
              Select all<span className="hidden sm:inline"> matching</span>
            </span>
          </Button>
          <Button
            size="sm"
            className="max-lg:min-h-11 pointer-coarse:min-h-11 sm:min-h-9"
            onClick={() => setMergeOpen(true)}
            disabled={checked.size < 2}
            title={checked.size < 2 ? "Select at least two series" : undefined}
          >
            <Combine className="h-3.5 w-3.5" />{" "}
            <span>
              Merge<span className="hidden sm:inline"> selected</span>
            </span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="max-lg:min-h-11 pointer-coarse:min-h-11 sm:min-h-9"
            onClick={() => openIdentify(selectedRows[0], selectedRows)}
            disabled={selectedRows.length === 0}
            title={
              selectedRows.length === 0
                ? "Select at least one series"
                : "Step through the selected series one by one"
            }
          >
            <ListChecks className="h-3.5 w-3.5" />{" "}
            <span>
              Identify<span className="hidden sm:inline"> selected</span>
            </span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="max-lg:min-h-11 pointer-coarse:min-h-11 sm:min-h-9"
            onClick={() => setBulkUnmatchOpen(true)}
            disabled={matchedSelected.length === 0 || bulkUnmatch.isPending}
            title={
              matchedSelected.length === 0
                ? "None of the selected series have a match to remove"
                : undefined
            }
          >
            <Unlink className="h-3.5 w-3.5" />{" "}
            <span>
              Unmatch<span className="hidden sm:inline"> selected</span>
            </span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="max-lg:min-h-11 pointer-coarse:min-h-11 sm:min-h-9"
            disabled={checked.size === 0}
            onClick={clearSelection}
          >
            <span>
              Clear<span className="hidden sm:inline"> selection</span>
            </span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="max-lg:min-h-11 pointer-coarse:min-h-11 sm:min-h-9"
            onClick={() => {
              setSelectMode(false);
              clearSelection();
            }}
          >
            <span>
              Exit<span className="hidden sm:inline"> selection</span>
            </span>
          </Button>
          {checked.size > 0 && (
            <ul
              aria-label="Selected series"
              className="grid max-h-28 w-full grid-cols-1 gap-x-4 overflow-y-auto border-t border-border sm:grid-cols-2 xl:grid-cols-3"
            >
              {shortlist.visible.map((row) => (
                <li
                  key={row.id}
                  data-library-motion-id={
                    selectedRows.length <= MAX_FLIP_ROWS
                      ? `selection:${row.id}`
                      : undefined
                  }
                  className="flex min-w-0 items-center gap-2 py-2"
                >
                  <div className="h-10 w-8 shrink-0 overflow-hidden rounded">
                    <Cover src={row.cover} name={row.name} />
                  </div>
                  <span className="min-w-0 flex-1 break-words text-xs font-medium">
                    {row.name}
                  </span>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="shrink-0"
                    aria-label={`Remove ${row.name} from selection`}
                    onClick={() => uncheck(row.id)}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {shortlist.hasMore && (
            <Button
              size="sm"
              variant="ghost"
              className="max-lg:min-h-11 pointer-coarse:min-h-11 sm:min-h-9"
              aria-expanded={shortlist.expanded}
              onClick={shortlist.showMore}
            >
              {shortlist.expanded
                ? "Show more"
                : `+${selectedRows.length - SELECTION_CHIP_LIMIT} more`}
            </Button>
          )}
          {shortlist.expanded && (
            <Button
              size="sm"
              variant="ghost"
              aria-expanded="true"
              onClick={shortlist.collapse}
            >
              Show fewer
            </Button>
          )}
        </div>
      )}

      {/* Only a shelf that has to load fades in: cached data swaps in place. */}
      <TabPanel
        value={series.isLoading ? `${review ? "review" : selected}` : "ready"}
        role="region"
        aria-label="Library series"
        className="flex-1 gap-3"
      >
        {!review && selected === null ? (
          <Card className="flex flex-1 items-center justify-center">
            <EmptyState
              icon={<BookOpen className="h-8 w-8" />}
              title="Select a library"
              description="Pick a Kavita library above to browse and identify its series."
            />
          </Card>
        ) : (
          <>
            {series.isError ? (
              <Card>
                <ErrorState
                  title="Could not load series"
                  description={
                    series.error instanceof Error
                      ? series.error.message
                      : String(series.error)
                  }
                  onRetry={() => void series.refetch()}
                />
              </Card>
            ) : series.isLoading ? (
              <div
                role="status"
                aria-label="Loading series"
                className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6"
              >
                {Array.from({ length: 12 }, (_, index) => (
                  <Card key={index} className="overflow-hidden">
                    <Skeleton className="aspect-[3/4] w-full rounded-none" />
                  </Card>
                ))}
              </div>
            ) : filtered.length === 0 ? (
              <Card className="flex flex-1 flex-col items-center justify-center pb-6">
                <EmptyState
                  title={
                    review && rows.length === 0
                      ? "All caught up"
                      : rows.length === 0
                        ? "This library is empty"
                        : "No matching series"
                  }
                  description={
                    review && rows.length === 0
                      ? "No matches need review. New uncertain matches will appear here."
                      : rows.length === 0
                        ? "Refresh from Kavita to look for new series. If books are missing, check your Kavita connection and library setup."
                        : "Try another search or clear the filters to see your series."
                  }
                />
                {isFiltering && !(review && rows.length === 0) && (
                  <Button
                    variant="outline"
                    className="max-lg:min-h-11 pointer-coarse:min-h-11 sm:min-h-9"
                    onClick={clearFilters}
                  >
                    Clear filters
                  </Button>
                )}
                {!review && rows.length === 0 && (
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button
                      onClick={() => queueLibraryJob("scan-new")}
                      disabled={enqueue.isPending}
                    >
                      Refresh library
                    </Button>
                    <Button asChild variant="outline">
                      <Link to="/settings#kavita-connection">
                        Check connection
                      </Link>
                    </Button>
                  </div>
                )}
              </Card>
            ) : (
              <div
                onKeyDown={gridKeys}
                className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6"
              >
                {visibleRows.map(({ row: r, bucket, matchingTags }, index) => (
                  <SeriesCard
                    key={r.id}
                    row={r}
                    bucket={bucket}
                    review={review}
                    selectMode={selectMode}
                    checked={checked.has(r.id)}
                    flashed={flashIds.has(r.id)}
                    deletePending={preparingDeleteId === r.id}
                    deleteDisabled={preparingDeleteId !== null}
                    matchingTags={matchingTags}
                    priority={index < 6}
                    contained={index >= SERIES_CONTAINED_FROM}
                    onOpen={openCard}
                    onPrefetch={prefetchCard}
                    onToggle={toggleCheck}
                    onPreview={previewCard}
                    onEdit={editCard}
                    onUnmatch={setUnmatchTarget}
                    onDeleteArchive={deleteArchiveCard}
                    onDelete={deleteCard}
                    onFindBetterEditions={findBetterEditionsCard}
                    onSearchArtist={searchArtistCard}
                  />
                ))}
              </div>
            )}
            {filtered.length > SERIES_PAGE_SIZE && (
              <div className="pt-2">
                <Pager
                  page={currentPage}
                  count={pageCount}
                  onPageChange={changePage}
                  onNextIntent={() =>
                    warmCovers(
                      nextPageCovers(
                        filtered,
                        currentPage,
                        SERIES_PAGE_SIZE,
                        ({ row }) => row.cover
                      )
                    )
                  }
                />
              </div>
            )}
          </>
        )}
      </TabPanel>

      <React.Suspense fallback={null}>
        {confirmMounted && (
          <>
            <ConfirmDialog
              open={unmatchTarget !== null}
              title="Unmatch series?"
              description={
                unmatchTarget
                  ? `This removes the match and removes metadata and covers previously applied by H-Tosho from “${unmatchTarget.name}”.`
                  : ""
              }
              confirmLabel="Unmatch"
              danger
              pending={unmatch.isPending}
              onOpenChange={(open) => {
                if (!open && !unmatch.isPending) setUnmatchTarget(null);
              }}
              onConfirm={() => {
                if (unmatchTarget) unmatch.mutate(unmatchTarget);
              }}
            />
            <ConfirmDialog
              open={bulkUnmatchOpen}
              title={`Unmatch ${matchedSelected.length} series?`}
              description="This removes each match and the metadata and covers previously applied by H-Tosho. Series without a match are skipped."
              details={
                unmatchProgress ? (
                  <>
                    <ProgressBar
                      label="Unmatch progress"
                      value={unmatchProgress.done}
                      max={unmatchProgress.total}
                      active
                    />
                    <p role="status" className="tabular-nums">
                      {unmatchProgress.done} of {unmatchProgress.total}{" "}
                      unmatched
                    </p>
                  </>
                ) : undefined
              }
              confirmLabel="Unmatch"
              danger
              pending={bulkUnmatch.isPending}
              onOpenChange={(open) => {
                if (!open && !bulkUnmatch.isPending) setBulkUnmatchOpen(false);
              }}
              onConfirm={() => bulkUnmatch.mutate(matchedSelected)}
            />
            <ConfirmDialog
              open={deleteTarget !== null}
              title="Delete series files?"
              description={
                deleteTarget
                  ? deleteTarget.wholeFolder
                    ? `This permanently deletes the folder containing “${deleteTarget.name}”, with its ${deletedFiles(deleteTarget)}:`
                    : `This permanently deletes ${deletedFiles(deleteTarget)} of “${deleteTarget.name}” from this folder:`
                  : ""
              }
              details={
                deleteTarget ? (
                  <>
                    <code className="break-all rounded bg-surface-2 px-2 py-1.5 font-mono text-xs text-foreground">
                      {deleteTarget.dir}
                    </code>
                    {deleteTarget.unlisted > 0 && (
                      <p>
                        {countOf(
                          deleteTarget.unlisted,
                          "other file in this folder stays",
                          "other files in this folder stay"
                        )}{" "}
                        {notListedReason(deleteTarget.unlisted)}.
                      </p>
                    )}
                    <p>
                      Kavita drops the series on its next scan. This cannot be
                      undone.
                    </p>
                  </>
                ) : undefined
              }
              confirmLabel="Delete"
              danger
              pending={deleteSeries.isPending}
              onOpenChange={(open) => {
                if (!open && !deleteSeries.isPending) setDeleteTarget(null);
              }}
              onConfirm={() => {
                if (deleteTarget) deleteSeries.mutate(deleteTarget);
              }}
            />
          </>
        )}
        {identify && (
          <IdentifyModal
            key={identify.id}
            reviewPosition={
              reviewIndex >= 0
                ? `${reviewIndex + 1} of ${reviewQueue.length}`
                : undefined
            }
            onNext={identifyNext}
            seriesId={identify.id}
            autoReview
            hasMatch={identify.hasMatch}
            initialMatch={identify.initialMatch}
            current={identifyCurrent}
            currentLoading={isIdentifyCurrentLoading({
              isPending: currentMeta.isPending,
              isFetching: currentMeta.isFetching,
              hasData: currentMeta.data !== undefined,
            })}
            currentError={
              currentMeta.isError
                ? currentMeta.error instanceof Error
                  ? currentMeta.error.message
                  : String(currentMeta.error)
                : null
            }
            onRetryCurrent={retryIdentifyCurrent}
            match={currentMeta.data?.match ?? null}
            currentCover={identify.cover}
            onClose={closeIdentify}
          />
        )}

        {comicInfo && (
          <ComicInfoModal seriesId={comicInfo.id} onClose={closeComicInfo} />
        )}
        {preview && (
          <SeriesPreviewModal
            seriesId={preview.id}
            name={preview.name}
            onClose={closePreview}
          />
        )}
        {recoveryFile && (
          <ComicInfoModal initialPath={recoveryFile} onClose={closeRecovery} />
        )}

        {deleteArchiveTarget && (
          <DeleteArchiveDialog
            target={deleteArchiveTarget}
            onClose={closeDeleteArchive}
          />
        )}
        {mergeOpen && (
          <MergeSeriesModal selected={selectedRows} onClose={closeMerge} />
        )}
      </React.Suspense>
    </div>
  );
}
