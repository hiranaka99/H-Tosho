import * as React from "react";
import {
  Search,
  Loader2,
  Download as DownloadIcon,
  CheckCircle2,
  RotateCcw,
  Check,
  Bookmark,
  AlertTriangle,
  EllipsisVertical,
  EyeOff,
  Sparkles,
} from "lucide-react";
import type { DoujinSearchResult, DoujinSource } from "../../lib/api/doujin";
import { useGalleryDownloadPhase } from "../../lib/DownloadsContext";
import { DOWNLOAD_PHASE_LOOK, PhaseIcon } from "../../lib/downloadPhase";
import type { CopyComparison } from "../../../../server/src/contracts/betterEditionSearch";
import type { DownloadPhase } from "../../../../server/src/contracts/downloads";
import { cn, timeAgo, toIsoUtc, withUniqueKeys } from "../../lib/utils";
import { Button, Badge, Skeleton } from "../../components/ui";
import { Cover } from "../../components/Cover";
import { PageCountPill } from "../../components/PageCountPill";

import { preloadGalleryDetailModal } from "./chunks";
import { SOURCE_COLORS, SOURCE_LABELS, type DownloadSetup } from "./state";
import {
  OWNERSHIP_LABELS,
  galleryActionLabel,
  type GalleryOwnership,
} from "./ownership";
import { isDetailIntentPress, useGalleryDetailPrefetch } from "./galleryDetail";
/** Source is named in text; the dot is the only colour so the label never fights the brand rose. */
export function SourceBadge({ source }: { source: DoujinSource }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 px-2 py-0.5 text-xs font-medium text-foreground">
      <span
        aria-hidden="true"
        className="h-1.5 w-1.5 rounded-full"
        style={{ backgroundColor: SOURCE_COLORS[source] }}
      />
      {SOURCE_LABELS[source]}
    </span>
  );
}

const OWNERSHIP_STYLE = {
  "in-library": "border-success/40 bg-surface text-success",
  downloaded: "border-border-2 bg-surface text-foreground",
  "possible-duplicate": "border-warning/50 bg-surface text-warning",
  "better-edition": "border-primary/50 bg-surface text-primary",
} as const;

/** Ownership as text plus icon, never colour alone; screen readers and optional inline help carry the full meaning. */
export function OwnershipChip({
  type,
  className,
  showHelp = false,
}: {
  type: Exclude<GalleryOwnership["type"], "available">;
  className?: string;
  showHelp?: boolean;
}) {
  const { label, help } = OWNERSHIP_LABELS[type];
  const Icon =
    type === "in-library"
      ? CheckCircle2
      : type === "downloaded"
        ? Bookmark
        : type === "better-edition"
          ? Sparkles
          : AlertTriangle;
  const chip = (
    <span
      title={help}
      className={cn(
        "inline-flex w-fit max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium",
        OWNERSHIP_STYLE[type],
        !showHelp && className
      )}
    >
      <Icon aria-hidden="true" className="h-3 w-3 shrink-0" />
      <span className="truncate">{label}</span>
      {!showHelp && <span className="sr-only"> — {help}</span>}
    </span>
  );
  if (!showHelp) return chip;
  return (
    <div
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1",
        className
      )}
    >
      {chip}
      <span className="text-pretty text-xs text-muted">{help}</span>
    </div>
  );
}

/** Galleries per page, matching both official search APIs. */
export function formatDate(iso?: string | null): string | undefined {
  if (!iso) return undefined;
  const d = new Date(toIsoUtc(iso));
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 10);
}

/** A download's phase as a Badge: its one name, icon and colour. */
export function DownloadPhaseBadge({ phase }: { phase: DownloadPhase }) {
  const look = DOWNLOAD_PHASE_LOOK[phase];
  return (
    <span key={phase} className="downloader-task-status inline-flex">
      <Badge tone={look.tone}>
        <PhaseIcon phase={phase} toned={false} className="h-3 w-3" />{" "}
        {look.label}
      </Badge>
    </span>
  );
}

// ---------------- Gallery card ----------------
/** Cards whose covers load eagerly: roughly the first visible row of a grid. */
export const PRIORITY_COVERS = 6;

// Handlers take the item they act on (instead of per-card closures) so the
// memoized card only re-renders when its own data changes.
interface GalleryCardProps {
  item: DoujinSearchResult;
  onOpen: (item: DoujinSearchResult) => void;
  onDownload: (item: DoujinSearchResult) => void;
  downloadSetup: DownloadSetup["status"];
  starting?: boolean;
  ownership: GalleryOwnership;
  selection?: {
    mode: "select" | "browse";
    selected: boolean;
    onToggle: (item: DoujinSearchResult) => void;
  };
  review?: {
    state: "pending" | "reviewed" | "unreviewed";
    onChange: (item: DoujinSearchResult, reviewed: boolean) => void;
    /** What Dismiss and Restore say about where the gallery goes; Following's Inbox when left out. */
    wording?: ReviewWording;
  };
  feedback?: { pending: boolean; onOpen: (item: DoujinSearchResult) => void };
  display?: "full" | "recommendation" | "discovery";
  /** Render the download action as an outline button so a shelf of cards stays calm. */
  quietAction?: boolean;
  /** Denser tile for shelves: always vertical, tighter padding, one-line Artist label. */
  compact?: boolean;
  /** Extra sources this gallery was also found on (unified search grouping).
   *  Text labels — never color-only. */
  provenance?: { extraSources: DoujinSource[] };
  /** Profile reasons explaining why a recommendation card was picked. */
  reasons?: string[];
  /** First cards of the initially visible grid: load the cover eagerly at high priority. */
  priority?: boolean;
  /** The watched search that found this gallery (Following); selecting it filters by that watch. */
  origin?: WatchOrigin;
  onOriginSelect?: (searchId: number) => void;
  /** Titles of the Owned Copies this gallery is a Better Edition of (Better editions). */
  improvesOn?: readonly string[];
  /** What the match with the first of those copies rests on, e.g. "Cover matches"; left out when no search has said. */
  matchEvidence?: string;
  /** How the gallery's page size and page count compare with that copy's; left out when neither can be compared. */
  comparison?: CopyComparison | null;
}

/**
 * The words of a card's Dismiss and Restore for the list it sits in. Keep one
 * object per list: the card re-renders when it is handed another.
 */
export interface ReviewWording {
  /** Tooltip of Dismiss: where the gallery goes. */
  dismissHint: string;
  /** Tooltip of Restore: where the gallery returns to. */
  restoreHint: string;
  /** Accessible name of Restore for a gallery's title. */
  restoreName: (title: string) => string;
}

const INBOX_WORDING: ReviewWording = {
  dismissHint: "Remove from Inbox; it stays in All finds",
  restoreHint: "Return to Inbox",
  restoreName: (title) => `Return ${title} to inbox`,
};

export interface WatchOrigin {
  searchId: number;
  label: string;
  query: string;
  foundAt: string;
  removed: boolean;
}

/** A single namespaced term (`artist:some_name`, `artist:"some name"`) reads as its value; anything else stays verbatim. */
export function readableWatchLabel(label: string): string {
  const match = /^[a-z]+:(?:"([^"]+)"|([^\s"]+))$/i.exec(label.trim());
  return match ? (match[1] ?? match[2]).replace(/_/g, " ") : label;
}

function sameTitles(
  prev: readonly string[] | undefined,
  next: readonly string[] | undefined
): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  return prev.every((title, i) => title === next[i]);
}

function sameGalleryCardProps(
  prev: GalleryCardProps,
  next: GalleryCardProps
): boolean {
  if (
    prev.item !== next.item ||
    prev.downloadSetup !== next.downloadSetup ||
    prev.starting !== next.starting ||
    prev.display !== next.display ||
    prev.quietAction !== next.quietAction ||
    prev.compact !== next.compact ||
    prev.priority !== next.priority ||
    prev.ownership.type !== next.ownership.type ||
    prev.selection?.mode !== next.selection?.mode ||
    prev.selection?.selected !== next.selection?.selected ||
    prev.review?.state !== next.review?.state ||
    prev.feedback?.pending !== next.feedback?.pending ||
    Boolean(prev.feedback) !== Boolean(next.feedback) ||
    Boolean(prev.review) !== Boolean(next.review) ||
    prev.onOpen !== next.onOpen ||
    prev.onDownload !== next.onDownload ||
    prev.selection?.onToggle !== next.selection?.onToggle ||
    prev.review?.onChange !== next.review?.onChange ||
    prev.review?.wording !== next.review?.wording ||
    prev.feedback?.onOpen !== next.feedback?.onOpen ||
    prev.onOriginSelect !== next.onOriginSelect ||
    prev.origin?.searchId !== next.origin?.searchId ||
    prev.origin?.label !== next.origin?.label ||
    prev.origin?.foundAt !== next.origin?.foundAt ||
    prev.origin?.removed !== next.origin?.removed
  )
    return false;
  if (
    prev.matchEvidence !== next.matchEvidence ||
    prev.comparison !== next.comparison ||
    !sameTitles(prev.improvesOn, next.improvesOn)
  )
    return false;
  const prevReasons = prev.reasons;
  const nextReasons = next.reasons;
  if (prevReasons !== nextReasons) {
    if (
      !prevReasons ||
      !nextReasons ||
      prevReasons.length !== nextReasons.length
    )
      return false;
    if (!prevReasons.every((reason, i) => reason === nextReasons[i]))
      return false;
  }
  const prevExtra = prev.provenance?.extraSources;
  const nextExtra = next.provenance?.extraSources;
  if (prevExtra === nextExtra) return true;
  if (!prevExtra || !nextExtra || prevExtra.length !== nextExtra.length)
    return false;
  return prevExtra.every((source, i) => source === nextExtra[i]);
}

/** The reason kinds the ranking produces, in the order a card prefers to show them. */
const REASON_LABELS: Record<string, string> = {
  artist: "Artist",
  group: "Circle",
  series: "Series",
  character: "Character",
  tag: "Tag",
};

function summarizeRecommendationReasons(
  reasons?: string[]
): { summary: string; full: string } | null {
  if (!reasons?.length) return null;
  const parsed = reasons
    .map((reason) => {
      const sep = reason.indexOf(" ");
      if (sep <= 0) return null;
      const kind = reason.slice(0, sep);
      const value = reason.slice(sep + 1).trim();
      // Only the reason kinds the ranking produces; anything else would render an empty line.
      return value && Object.hasOwn(REASON_LABELS, kind)
        ? { kind, value }
        : null;
    })
    .filter(
      (entry): entry is { kind: string; value: string } => entry !== null
    );
  if (!parsed.length) return null;
  const kinds = Object.keys(REASON_LABELS);
  parsed.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
  const full = parsed
    .map((entry) => `${REASON_LABELS[entry.kind]}: ${entry.value}`)
    .join(" · ");
  const lead = parsed[0];
  if (lead.kind === "artist" || lead.kind === "group") {
    const extraTag = parsed.find((entry) => entry.kind === "tag");
    return {
      summary: extraTag
        ? `Because you like ${lead.value} · ${extraTag.value}`
        : `Because you like ${lead.value}`,
      full,
    };
  }
  if (lead.kind === "series" || lead.kind === "character") {
    const extraTag = parsed.find((entry) => entry.kind === "tag");
    return {
      summary: extraTag
        ? `${REASON_LABELS[lead.kind]}: ${lead.value} · ${extraTag.value}`
        : `${REASON_LABELS[lead.kind]}: ${lead.value}`,
      full,
    };
  }
  const topTags = parsed
    .filter((entry) => entry.kind === "tag")
    .slice(0, 2)
    .map((entry) => entry.value);
  return { summary: `Because you like ${topTags.join(", ")}`, full };
}

/** The comparison with an Owned Copy: the values, then a note for each thing the copy has more of. */
function CopyComparisonLines({ comparison }: { comparison: CopyComparison }) {
  const { facts, spoken, notes } = comparison;
  return (
    <span data-copy-comparison className="block">
      <span aria-hidden="true" className="block overflow-hidden tabular-nums">
        {/* Each value keeps its separator in the space before it, which is cut
            off at the start of a line: a value that wraps leaves none behind. */}
        <span className="-ml-3 flex flex-wrap">
          {facts.map((fact, index) => (
            <React.Fragment key={fact}>
              {index > 0 && " "}
              <span className="relative pl-3">
                {index > 0 && (
                  <span data-separator className="absolute left-1">
                    {"· "}
                  </span>
                )}
                {fact}
              </span>
            </React.Fragment>
          ))}
        </span>
      </span>
      <span className="sr-only">{spoken}</span>
      {notes.length > 0 && (
        <span className="flex flex-wrap gap-x-2 font-medium text-warning">
          {notes.map((note) => (
            <span key={note} className="inline-flex items-center gap-1">
              <AlertTriangle aria-hidden="true" className="h-3 w-3 shrink-0" />
              <span>{note}</span>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

export const GalleryCard = React.memo(function GalleryCard({
  item,
  onOpen,
  onDownload,
  downloadSetup,
  starting = false,
  ownership,
  selection,
  review,
  feedback,
  display = "full",
  quietAction = false,
  compact = false,
  provenance,
  reasons,
  priority = false,
  origin,
  onOriginSelect,
  improvesOn,
  matchEvidence,
  comparison,
}: GalleryCardProps) {
  const selectMode = selection?.mode === "select",
    selected = selection?.selected ?? false;
  const onToggleSelect = selection?.onToggle,
    onReview = review?.onChange;
  const reviewWording = review?.wording ?? INBOX_WORDING;
  const reviewed = review?.state === "reviewed",
    reviewPending = review?.state === "pending";
  const onFeedback = feedback?.onOpen,
    dismissing = feedback?.pending ?? false;
  const libraryMatch =
    ownership.type === "in-library"
      ? "owned"
      : ownership.type === "possible-duplicate"
        ? "possible"
        : undefined;
  const showSource = display !== "recommendation",
    showTags = display === "full";
  const reasonLine =
    display === "recommendation"
      ? summarizeRecommendationReasons(reasons)
      : null;
  const ownershipType = ownership.type === "available" ? null : ownership.type;
  const tags = item.tags.slice(0, 4);
  const inLibrary = libraryMatch === "owned";
  const alreadyOwned = ownership.type === "downloaded" || inLibrary;
  const taskPhase = useGalleryDownloadPhase(item.source, item.galleryId);
  const underway = starting || taskPhase !== undefined;
  const taskLabel = taskPhase && DOWNLOAD_PHASE_LOOK[taskPhase].label;
  // In an inbox, Download and Dismiss are the two triage verbs and carry equal weight.
  const triage = Boolean(onReview);
  const detail = useGalleryDetailPrefetch();
  const openDetails = () => {
    detail.warm(item);
    onOpen(item);
  };
  const originText = origin
    ? `via ${origin.label}${origin.removed ? " · removed watch" : ""} · ${timeAgo(origin.foundAt)}`
    : "";
  return (
    <article
      data-gallery-motion-id={`${item.source}:${item.galleryId}`}
      // Pointing at a card warms Gallery Detail, so opening it rarely waits on its chunk.
      onPointerEnter={preloadGalleryDetailModal}
      onFocus={preloadGalleryDetailModal}
      className={cn(
        "ui-card ui-card-interactive @container group flex min-w-0 flex-col overflow-hidden rounded-xl border transition-colors duration-200",
        !priority && "cv-card",
        selected
          ? "border-primary bg-primary/10 ring-2 ring-primary"
          : "border-border bg-surface hover:border-border-2"
      )}
    >
      <button
        type="button"
        onPointerDown={(event) => {
          // A press in selection mode selects; it never opens Gallery Detail.
          if (!selectMode && isDetailIntentPress(event)) detail.prefetch(item);
        }}
        onClick={() => (selectMode ? onToggleSelect?.(item) : openDetails())}
        className={cn(
          "min-w-0 text-left",
          compact
            ? "block"
            : "grid grid-cols-[5rem_minmax(0,1fr)] min-[420px]:block"
        )}
        aria-label={
          selectMode
            ? `${selected ? "Deselect" : "Select"} ${item.title}`
            : `View details for ${item.title}`
        }
        aria-pressed={selectMode ? selected : undefined}
      >
        <div className="relative overflow-hidden">
          <Cover
            url={item.coverUrl}
            title={item.title}
            className="downloader-cover aspect-[3/4] w-full"
            priority={priority}
          />
          <PageCountPill
            pageCount={item.pageCount}
            className={cn(
              "absolute right-2",
              selectMode || selected ? "bottom-2" : "top-2"
            )}
          />
          {ownershipType && !selectMode && !selected && (
            <OwnershipChip
              type={ownershipType}
              className="pointer-events-none absolute bottom-2 left-2 max-w-[calc(100%-1rem)] max-[419px]:hidden"
            />
          )}
          {(selectMode || selected) && (
            <span
              className={cn(
                "pointer-events-none absolute left-2 top-2 z-[2] inline-flex h-8 w-8 items-center justify-center rounded-md border",
                selected
                  ? "border-primary-button bg-primary-button text-white"
                  : "border-border-2 bg-surface text-muted"
              )}
              aria-hidden="true"
            >
              {selected ? (
                <Check className="downloader-selection-check h-5 w-5" />
              ) : (
                <span className="h-4 w-4 rounded-sm border-2 border-current" />
              )}
            </span>
          )}
          {!selectMode && !selected && (
            <div className="pointer-events-none absolute inset-0 flex items-end justify-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
              <span className="mb-3 inline-flex items-center gap-1.5 rounded-full border border-border bg-surface/95 px-3 py-1 text-xs font-medium text-foreground shadow-[0_1px_2px_var(--control-shadow)]">
                <Search className="h-3 w-3" /> Details
              </span>
            </div>
          )}
        </div>
        <div
          className={cn(
            "flex min-w-0 flex-col",
            compact ? "gap-1 p-2.5 pb-0" : "gap-2 p-3 pb-0"
          )}
        >
          <p
            className={cn(
              "overflow-hidden text-sm font-medium leading-5 [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2]",
              !compact && "min-h-10"
            )}
            title={item.title}
          >
            {item.title}
          </p>
          {item.artists.length > 0 && (
            <p
              className="truncate text-xs font-medium text-foreground"
              title={`Artists: ${item.artists.join(", ")}`}
            >
              {!compact && (
                <span className="text-muted">
                  Artist{item.artists.length > 1 ? "s" : ""} ·{" "}
                </span>
              )}
              {item.artists.join(", ")}
            </p>
          )}
          {item.detailsPending && (
            // Holds the place of the artist and tag lines still to come.
            <>
              <Skeleton className="h-4 w-24" />
              {showTags && <Skeleton className="h-6 w-40 max-w-full" />}
            </>
          )}
          {reasonLine && (
            <p className="truncate text-xs text-muted" title={reasonLine.full}>
              {reasonLine.summary}
            </p>
          )}
          {showTags && tags.length > 0 && (
            <div
              className="flex max-h-12 flex-wrap gap-1 overflow-hidden"
              aria-label="Tags"
            >
              {withUniqueKeys(tags, (tag) => tag).map(({ key, item: tag }) => (
                <span
                  key={key}
                  className="max-w-full truncate rounded-full bg-surface-2 px-2 py-0.5 text-xs text-muted"
                >
                  {tag}
                </span>
              ))}
            </div>
          )}
        </div>
      </button>
      <div
        className={cn(
          "mt-auto flex min-w-0 flex-col gap-2",
          compact ? "p-2.5" : "p-3"
        )}
      >
        {(showSource || ownershipType || provenance || reviewed) && (
          <div className="flex min-h-6 flex-wrap items-center gap-2">
            {reviewed && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border-2 px-2 py-0.5 text-xs font-medium text-muted">
                <EyeOff aria-hidden="true" className="h-3 w-3" />
                Dismissed
              </span>
            )}
            {/* Select mode moves the chip off the cover so it never hides behind the checkbox. */}
            {ownershipType && (
              <OwnershipChip
                type={ownershipType}
                className={
                  selectMode || selected ? undefined : "min-[420px]:hidden"
                }
              />
            )}
            {showSource && <SourceBadge source={item.source} />}
            {provenance && provenance.extraSources.length > 0 && (
              <span
                className="flex min-w-0 flex-wrap items-center gap-1"
                aria-label={`Also found on ${provenance.extraSources.map((s) => SOURCE_LABELS[s]).join(", ")}`}
              >
                <span className="text-xs text-muted">Also on:</span>
                {provenance.extraSources.map((s) => (
                  <SourceBadge key={s} source={s} />
                ))}
              </span>
            )}
          </div>
        )}
        {origin && (
          <button
            type="button"
            data-watch-origin
            className="-my-1 flex min-h-8 min-w-0 items-center text-left text-xs text-muted underline-offset-4 hover:text-primary hover:underline max-lg:min-h-11 pointer-coarse:min-h-11"
            onClick={() => onOriginSelect?.(origin.searchId)}
            aria-label={`${originText}. Show only finds from this watch`}
            title={`Show only finds from ${origin.label} · ${origin.query}`}
          >
            <span className="truncate">
              via{" "}
              <span className="font-medium text-foreground">
                {readableWatchLabel(origin.label)}
              </span>
              {origin.removed ? " · removed watch" : ""} ·{" "}
              <time dateTime={origin.foundAt}>{timeAgo(origin.foundAt)}</time>
            </span>
          </button>
        )}
        {improvesOn && improvesOn.length > 0 && (
          <p
            data-improves-on
            className="min-w-0 text-xs text-muted"
            title={
              improvesOn.length > 1
                ? `Improves on: ${improvesOn.join(" · ")}`
                : undefined
            }
          >
            <span className="line-clamp-2 break-words">
              Improves on{" "}
              <span className="font-medium text-foreground">
                {improvesOn[0]}
              </span>
            </span>
            {improvesOn.length > 1 && (
              <span className="block">
                and {improvesOn.length - 1} more{" "}
                {improvesOn.length === 2 ? "copy" : "copies"}
              </span>
            )}
            {matchEvidence && <span className="block">{matchEvidence}</span>}
            {comparison && <CopyComparisonLines comparison={comparison} />}
          </p>
        )}
        <div className="flex min-w-0 items-stretch gap-2">
          {selectMode ? (
            <>
              <Button
                size="sm"
                variant="outline"
                className="min-w-0 flex-1 px-2"
                onClick={openDetails}
                aria-label={`View details for ${item.title}`}
              >
                Details
              </Button>
            </>
          ) : compact &&
            display === "recommendation" &&
            alreadyOwned &&
            !underway ? (
            <Button
              size="sm"
              variant="outline"
              className="max-lg:min-h-11 pointer-coarse:min-h-11 min-w-0 flex-1 px-2"
              onClick={openDetails}
              aria-label={`Open details for ${item.title}`}
            >
              View details
            </Button>
          ) : (
            <Button
              size="sm"
              variant={
                quietAction ||
                triage ||
                alreadyOwned ||
                libraryMatch === "possible"
                  ? "outline"
                  : "default"
              }
              className={cn(
                "max-lg:min-h-11 pointer-coarse:min-h-11 min-w-0 flex-1 px-2",
                triage && "h-auto min-h-11 basis-0 px-1.5"
              )}
              onClick={() => onDownload(item)}
              disabled={
                underway ||
                alreadyOwned ||
                downloadSetup === "loading" ||
                downloadSetup === "error"
              }
              aria-label={
                starting && !taskPhase
                  ? `Checking duplicates for ${item.title}`
                  : taskLabel
                    ? `${item.title}: ${taskLabel}`
                    : alreadyOwned
                      ? `${item.title} already in library`
                      : libraryMatch === "possible"
                        ? `Review possible duplicate of ${item.title}`
                        : downloadSetup === "missing"
                          ? `Set output folder before downloading ${item.title}`
                          : `Download ${item.title}`
              }
            >
              {!onReview &&
                (taskPhase ? (
                  <PhaseIcon
                    phase={taskPhase}
                    toned={false}
                    className="h-3.5 w-3.5 shrink-0"
                  />
                ) : underway ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                ) : alreadyOwned ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <DownloadIcon className="h-3.5 w-3.5 shrink-0" />
                ))}
              <span>
                {galleryActionLabel({
                  phase: taskPhase,
                  starting,
                  inLibrary,
                  owned: alreadyOwned,
                  possibleDuplicate: libraryMatch === "possible",
                  needsFolder: downloadSetup === "missing" && !triage,
                })}
              </span>
            </Button>
          )}
          {/* One button flips between Dismiss and Restore so keyboard focus stays put across the change. */}
          {!selectMode && onReview && (
            <Button
              size="sm"
              variant="outline"
              data-review-action={reviewed ? "restore" : "dismiss"}
              className="relative h-auto min-h-11 min-w-0 flex-1 basis-0 px-1.5"
              disabled={reviewPending}
              onClick={() => onReview(item, !reviewed)}
              aria-label={
                reviewed
                  ? reviewWording.restoreName(item.title)
                  : `Dismiss ${item.title}`
              }
              title={
                reviewed ? reviewWording.restoreHint : reviewWording.dismissHint
              }
            >
              <span
                className={cn(
                  "inline-flex items-center gap-1.5",
                  reviewPending && "invisible"
                )}
              >
                {reviewed && (
                  <RotateCcw
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0"
                  />
                )}
                {reviewed ? "Restore" : "Dismiss"}
              </span>
              {reviewPending && (
                <Loader2
                  aria-hidden="true"
                  className="absolute h-3.5 w-3.5 animate-spin"
                />
              )}
            </Button>
          )}
          {onFeedback && (
            <Button
              size="icon"
              variant="outline"
              className="max-lg:min-h-11 max-lg:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 text-muted"
              disabled={dismissing}
              onClick={() => onFeedback(item)}
              aria-label={`Tune recommendations for ${item.title}`}
              title="Tune recommendations"
            >
              <EllipsisVertical className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>
    </article>
  );
}, sameGalleryCardProps);
