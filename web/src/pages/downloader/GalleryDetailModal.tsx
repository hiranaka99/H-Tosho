import { Cover } from "../../components/Cover";
import { formatDate, SourceBadge } from "./GalleryCard";
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import {
  DOWNLOAD_PHASE_LOOK,
  PhaseIcon,
  downloadBar,
  downloadProgress,
} from "../../lib/downloadPhase";
import { galleryActionLabel } from "./ownership";
import { isWorking } from "../../../../server/src/contracts/downloads";
import {
  Loader2,
  Download as DownloadIcon,
  RotateCcw,
  CheckCircle2,
  X,
  ExternalLink,
  BookOpen,
  Users,
  Layers,
  Star,
  Tags,
} from "lucide-react";
import type { DoujinSearchResult, DoujinSource } from "../../lib/api/doujin";
import {
  useGalleryDownloadPhase,
  useGalleryDownloadTask,
} from "../../lib/DownloadsContext";
import { buildTagSearchFragment, cn, withUniqueKeys } from "../../lib/utils";
import { Button, Spinner, Disclosure, ProgressBar } from "../../components/ui";
import { Dialog, DialogContent, DialogTitle } from "../../components/dialog";
import {
  PagePreview,
  type PagePreviewHandle,
} from "../../components/PagePreview";

import { SOURCE_LABELS, type DownloadSetup } from "./state";
import { DownloadDestination, DownloadFailure } from "./DownloadSetup";
import { readField } from "../../../../server/src/contracts/guards";
import { doujinProviderDescriptors } from "../../../../server/src/contracts/doujinProviders/index";
import {
  galleryDetailQuery,
  isDetailIntentPress,
  useGalleryDetailPrefetch,
} from "./galleryDetail";

const DOWNLOADS_URL = "/downloader?tab=downloads";
/** Tags shown before "Show all": enough to judge a gallery, few enough to scan. */
const TAG_PREVIEW_LIMIT = 12;
const NAMESPACE_LABELS: Record<string, string> = {
  female: "Female",
  male: "Male",
  mixed: "Mixed",
  other: "Other",
  language: "Language",
  parody: "Parody",
  character: "Character",
  artist: "Artist",
  group: "Group",
  cosplayer: "Cosplayer",
  reclass: "Category",
};
const GENERAL_NAMESPACES = new Set(["", "tag", "tags", "misc"]);
const GENERAL_LABEL = "General";

function namespaceLabel(ns?: string | null): string {
  if (!ns || GENERAL_NAMESPACES.has(ns)) return GENERAL_LABEL;
  return NAMESPACE_LABELS[ns] ?? ns.charAt(0).toUpperCase() + ns.slice(1);
}

function SectionLabel({
  icon,
  children,
}: {
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
      {icon} {children}
    </p>
  );
}

function TagChip({
  value,
  namespace,
  onClick,
  title,
}: {
  value: string;
  namespace: string | null;
  onClick: () => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      data-namespace={namespace ?? undefined}
      onClick={onClick}
      title={title}
      className="gallery-tag-chip max-lg:min-h-11 pointer-coarse:min-h-11 cursor-pointer rounded-full px-2.5 py-1 text-xs transition-colors hover:[--tag-tint:26%]"
    >
      {value}
    </button>
  );
}

function TagList({
  label,
  namespace,
  items,
  icon,
  onSearch,
  titleFor,
}: {
  label: string;
  namespace: "artist" | "group" | "character" | "series";
  items?: string[];
  icon?: React.ReactNode;
  onSearch: (value: string, namespace: string) => void;
  /** Tooltip for a searchable item — show the exact query it will run. */
  titleFor: (value: string, namespace: string) => string | undefined;
}) {
  if (!items?.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <SectionLabel icon={icon}>{label}</SectionLabel>
      <div className="flex flex-wrap gap-1.5">
        {withUniqueKeys(items, (t) => t).map(({ key, item: t }) => (
          <TagChip
            key={key}
            value={t}
            namespace={namespace}
            onClick={() => onSearch(t, namespace)}
            title={titleFor(t, namespace)}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * Tags grouped by namespace, so "glasses" under Female and Male read as two
 * different tags. The first dozen show; the rest wait behind "Show all".
 */
function TagGroups({
  tags,
  onSearch,
  titleFor,
}: {
  tags: { value: string; ns: string | null }[];
  onSearch: (value: string, ns: string | null) => void;
  titleFor: (value: string, ns: string | null) => string | undefined;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const listId = React.useId();
  const ordered = React.useMemo(() => {
    const groups = new Map<string, { value: string; ns: string | null }[]>();
    for (const tag of tags) {
      const label = namespaceLabel(tag.ns);
      groups.set(label, [...(groups.get(label) ?? []), tag]);
    }
    // Named namespaces first (in the source's order); untyped tags last.
    const general = groups.get(GENERAL_LABEL);
    groups.delete(GENERAL_LABEL);
    if (general) groups.set(GENERAL_LABEL, general);
    return [...groups].flatMap(([label, items]) =>
      items.map((tag) => ({ ...tag, label }))
    );
  }, [tags]);
  if (!ordered.length) return null;
  const collapsible = ordered.length > TAG_PREVIEW_LIMIT + 2;
  const visible =
    collapsible && !expanded ? ordered.slice(0, TAG_PREVIEW_LIMIT) : ordered;
  const showLabels = ordered.some((tag) => tag.label !== GENERAL_LABEL);
  const visibleGroups = [...new Set(visible.map((tag) => tag.label))].map(
    (label) => ({ label, items: visible.filter((tag) => tag.label === label) })
  );
  const chips = (items: typeof visible) =>
    withUniqueKeys(items, (tag) => `${tag.ns}:${tag.value}`).map(
      ({ key, item: tag }) => (
        <TagChip
          key={key}
          value={tag.value}
          namespace={tag.ns}
          onClick={() => onSearch(tag.value, tag.ns)}
          title={titleFor(tag.value, tag.ns)}
        />
      )
    );
  return (
    <div className="flex flex-col gap-1.5">
      <SectionLabel icon={<Tags className="h-3 w-3" />}>
        Tags ({ordered.length})
      </SectionLabel>
      <div id={listId} className="flex flex-col gap-2">
        {visibleGroups.map(({ label, items }) =>
          showLabels ? (
            <div
              key={label}
              role="group"
              aria-label={`${label} tags`}
              className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-2"
            >
              <span className="text-xs text-muted">{label}</span>
              <div className="flex flex-wrap gap-1.5">{chips(items)}</div>
            </div>
          ) : (
            <div key={label} className="flex flex-wrap gap-1.5">
              {chips(items)}
            </div>
          )
        )}
      </div>
      {collapsible && (
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2.5 self-start max-lg:min-h-11 pointer-coarse:min-h-11"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? "Show fewer tags" : `Show all ${ordered.length} tags`}
        </Button>
      )}
    </div>
  );
}

/** Where an in-progress download stands, with the way to the queue. */
function DownloadProgressNotice({
  source,
  galleryId,
  onClose,
}: {
  source: DoujinSource;
  galleryId: string;
  onClose: () => void;
}) {
  const task = useGalleryDownloadTask(source, galleryId);
  if (!task) return null;
  const phase = task.state.type;
  const progress = downloadProgress(task);
  const pages = progress
    ? `${progress.current} of ${progress.total} pages`
    : null;
  const name = DOWNLOAD_PHASE_LOOK[phase].label;
  const label =
    phase === "paused" && pages
      ? `${name} at ${pages}`
      : phase === "downloading" && progress
        ? `${name} · ${progress.percent}% · ${pages}`
        : name;
  const showBar = isWorking(phase) || phase === "paused";
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-surface-2/50 px-3 py-2"
      role="status"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="text-sm tabular-nums">{label}</span>
        <Link
          to={DOWNLOADS_URL}
          onClick={onClose}
          className="inline-flex min-h-8 max-lg:min-h-11 pointer-coarse:min-h-11 items-center text-xs text-primary underline underline-offset-4"
        >
          View in Downloads
        </Link>
      </div>
      {showBar && (
        <ProgressBar
          {...downloadBar(task)}
          active={phase === "downloading"}
          label={`Download progress for ${task.title ?? "this gallery"}`}
          className="h-1.5"
        />
      )}
    </div>
  );
}

function GalleryDetailModalView({
  item,
  onClose,
  onDownload,
  checking,
  downloaded,
  inLibrary,
  libraryMatch,
  setup,
  onSearchTag,
  searchAcrossSources = false,
  variants,
  selectedVariantKey,
  onSelectVariant,
}: {
  item: DoujinSearchResult;
  onClose: () => void;
  onDownload: () => void;
  checking: boolean;
  downloaded: boolean;
  inLibrary: boolean;
  /** The confirmed library copy, when one was found. */ libraryMatch?: {
    title: string;
    path?: string;
  };
  setup: DownloadSetup;
  onSearchTag: (fragment: string, source?: DoujinSource | "all") => void;
  /** Opened from All sources: shared filters search every source again. */ searchAcrossSources?: boolean;
  variants?: { item: DoujinSearchResult; position?: number }[];
  selectedVariantKey?: string;
  onSelectVariant?: (item: DoujinSearchResult) => void;
}) {
  const downloadPhase = useGalleryDownloadPhase(item.source, item.galleryId);
  const downloading = !!downloadPhase;
  const {
    data: gallery,
    isPending,
    isFetching,
    isError,
    error,
    refetch,
  } = useQuery(galleryDetailQuery(item));
  const detail = useGalleryDetailPrefetch();
  const g = gallery;
  const previewPages = g?.previewPages ?? [];
  const hasPreview = previewPages.length > 0;
  /** No reader to show: size the dialog to the cover and metadata. */
  const compact = !isPending && !hasPreview;
  const sourceLabel = SOURCE_LABELS[item.source];
  const title = g?.title ?? item.title;
  const rawReasons = readField(item, "reasons");
  const reasons = Array.isArray(rawReasons)
    ? (rawReasons as unknown[])
        .filter((r): r is string => typeof r === "string" && !!r.trim())
        .slice(0, 5)
    : [];
  const pageCount = g?.pageCount ?? item.pageCount;
  const language = g?.language ?? item.language;
  const uploaded = formatDate(g?.uploadedAt ?? item.uploadedAt);
  const facts = [
    pageCount ? `${pageCount} pages` : null,
    language,
    uploaded ? `Uploaded ${uploaded}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  // The language already sits in the header; a tag that only repeats it is noise.
  const tags = React.useMemo(
    () =>
      (g?.tags ?? [])
        .map((value, i) => ({ value, ns: g?.tagNamespaces?.[i] ?? null }))
        .filter(
          (tag) =>
            !(
              language &&
              tag.value.toLowerCase() === language.toLowerCase() &&
              (!tag.ns ||
                tag.ns === "language" ||
                GENERAL_NAMESPACES.has(tag.ns))
            )
        ),
    [g?.tags, g?.tagNamespaces, language]
  );

  const bodyRef = React.useRef<HTMLDivElement>(null);
  const readerRef = React.useRef<PagePreviewHandle>(null);
  // Opened programmatically, so Radix has no trigger to hand focus back to: remember the card.
  const [returnFocusTo] = React.useState(() =>
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
      ? document.activeElement
      : null
  );
  // Details often arrive after the dialog opens; move to the reader then, unless the user has moved on.
  React.useEffect(() => {
    if (!hasPreview) return;
    const active = document.activeElement;
    if (!active || active === document.body || active === bodyRef.current)
      readerRef.current?.focus();
  }, [hasPreview]);

  /**
   * Search a single tag/artist value (from the details card). From All sources,
   * a shared filter (artist, group, character, series) stays in All sources;
   * provider-only tags search the gallery's own source, where they mean something.
   */
  const tagSearch = (
    value: string,
    ns?: string | null
  ): { fragment: string; source: DoujinSource | "all" } | null => {
    const shared = ns === "series" ? "parody" : ns;
    const clean = value.replace(/"/g, "").trim();
    if (
      searchAcrossSources &&
      clean &&
      shared &&
      ["artist", "group", "character", "parody"].includes(shared)
    ) {
      return {
        fragment: buildTagSearchFragment(clean, shared, "all"),
        source: "all",
      };
    }
    const fragment = buildTagSearchFragment(value, ns, item.source);
    return fragment ? { fragment, source: item.source } : null;
  };
  const searchFor = (value: string, ns?: string | null) => {
    const target = tagSearch(value, ns);
    if (target) onSearchTag(target.fragment, target.source);
  };
  /** Tooltip showing the exact query a pill will run, and where. */
  const searchTitle = (value: string, ns?: string | null) => {
    const target = tagSearch(value, ns);
    return target
      ? `Search ${target.source === "all" ? "all sources" : SOURCE_LABELS[target.source]} for “${target.fragment}”`
      : undefined;
  };
  const libraryFile = libraryMatch?.path?.split(/[\\/]/).pop();
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent
        className={
          compact ? "max-w-[min(98vw,60rem)]" : "max-w-[min(98vw,1760px)]"
        }
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (readerRef.current) readerRef.current.focus();
          else bodyRef.current?.focus({ preventScroll: true });
        }}
        // Esc first steps out of a zoomed page; only an unzoomed reader closes the dialog.
        onEscapeKeyDown={(event) => {
          if (readerRef.current?.resetZoom()) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          if (returnFocusTo?.isConnected) {
            event.preventDefault();
            returnFocusTo.focus();
          }
        }}
      >
        <div
          ref={bodyRef}
          tabIndex={-1}
          className="flex max-h-[calc(100dvh-2rem)] flex-col focus-visible:outline-none"
        >
          <div
            className={cn(
              "grid min-h-0 gap-4 overflow-y-auto p-3 sm:p-5 lg:grid-rows-[auto_minmax(0,1fr)] lg:gap-5",
              compact
                ? "lg:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]"
                : "lg:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)]"
            )}
          >
            <div className="flex min-w-0 flex-col gap-3 lg:col-start-2 lg:row-start-1 lg:self-start">
              <div className="min-w-0 pr-10">
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <SourceBadge source={item.source} />
                </div>
                <DialogTitle className="break-words text-lg leading-snug text-balance">
                  {title}
                </DialogTitle>
                {facts && (
                  <p className="mt-1 text-sm text-muted tabular-nums">
                    {facts}
                  </p>
                )}
                {reasons.length > 0 &&
                  (reasons.length <= 2 ? (
                    <p className="mt-2 text-xs text-muted">
                      <span className="font-medium text-foreground">
                        Picked for
                      </span>{" "}
                      {reasons.join(" · ")}
                    </p>
                  ) : (
                    <Disclosure
                      className="mt-1"
                      label={
                        <>
                          <span className="font-medium text-foreground">
                            Picked for
                          </span>{" "}
                          {reasons[0]} and {reasons.length - 1} more
                        </>
                      }
                      summaryClassName="min-h-8 max-lg:min-h-11 pointer-coarse:min-h-11 justify-start px-0 py-1 text-xs font-normal [&>span]:flex-none"
                    >
                      <p className="pb-1 text-xs text-muted">
                        {reasons.join(" · ")}
                      </p>
                    </Disclosure>
                  ))}
              </div>

              {inLibrary && (
                <div className="flex flex-col gap-1 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm">
                  <p className="flex items-start gap-2">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
                    <span>
                      Already in your Kavita library
                      {libraryFile ? (
                        <>
                          {" "}
                          as{" "}
                          <span className="break-all font-mono text-xs">
                            {libraryFile}
                          </span>
                        </>
                      ) : null}
                      .
                    </span>
                  </p>
                  <Link
                    to={`/libraries?q=${encodeURIComponent(libraryMatch?.title ?? title)}`}
                    onClick={onClose}
                    className="ml-6 inline-flex min-h-8 max-lg:min-h-11 pointer-coarse:min-h-11 items-center self-start text-xs text-primary underline underline-offset-4"
                  >
                    Search Libraries for this title
                  </Link>
                </div>
              )}
              {downloading && !inLibrary && (
                <DownloadProgressNotice
                  source={item.source}
                  galleryId={item.galleryId}
                  onClose={onClose}
                />
              )}

              {isPending && (
                <div className="flex items-center gap-2 py-6 text-sm text-muted">
                  <Spinner /> Loading gallery details…
                </div>
              )}

              {isError && (
                <div className="space-y-2" role="alert">
                  <p className="text-sm font-medium">
                    Could not load gallery details
                  </p>
                  <DownloadFailure
                    message={
                      error instanceof Error ? error.message : String(error)
                    }
                  />
                  {!downloaded && !downloading && (
                    <p className="text-xs text-muted">
                      You can still download it: the download looks the gallery
                      up on {sourceLabel} again.
                    </p>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={isFetching}
                    onClick={() => void refetch()}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {isFetching ? "Retrying…" : "Retry details"}
                  </Button>
                </div>
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-2 lg:col-start-1 lg:row-start-1 lg:row-span-2">
              {hasPreview ? (
                <PagePreview
                  ref={readerRef}
                  key={`${item.source}:${item.galleryId}`}
                  memoryKey={`${item.source}:${item.galleryId}`}
                  pages={previewPages}
                  fallbacks={g?.previewFallbacks}
                  name={title}
                  sourceLabel={sourceLabel}
                  paced={
                    doujinProviderDescriptors[item.source].capabilities
                      .pacedPages
                  }
                  failureNote="Only the preview is affected: a download fetches every page again."
                />
              ) : (
                <Cover
                  url={g?.coverUrl ?? item.coverUrl}
                  title={item.title}
                  className="mx-auto aspect-[3/4] w-40 rounded-md border border-border lg:w-full lg:max-w-56"
                  priority
                />
              )}
              <div className="flex flex-wrap items-center gap-x-4 text-xs text-muted">
                {g?.url && (
                  <a
                    href={g.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-8 max-lg:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 transition-colors hover:text-primary"
                  >
                    <ExternalLink className="h-3 w-3" /> View on {sourceLabel}
                  </a>
                )}
                <span className="inline-flex min-h-8 items-center">
                  Gallery ID&nbsp;
                  <span className="font-mono tabular-nums">
                    {g?.galleryId ?? item.galleryId}
                  </span>
                </span>
              </div>
            </div>
            <div className="flex min-w-0 flex-col gap-4 lg:col-start-2 lg:row-start-2 lg:self-start">
              {g && (
                <>
                  {/* Unified search: the same work found on several sources.
                    Choosing a variant re-targets metadata, preview, link and
                    download at that concrete gallery. */}
                  {variants && variants.length > 1 && (
                    <div
                      className="flex flex-col gap-1.5"
                      role="radiogroup"
                      aria-label="Available from"
                    >
                      <SectionLabel icon={<ExternalLink className="h-3 w-3" />}>
                        Available from
                      </SectionLabel>
                      <ul className="flex flex-col gap-1">
                        {variants.map(({ item: v, position }) => {
                          const key = `${v.source}:${v.galleryId}`;
                          const active = key === selectedVariantKey;
                          return (
                            <li key={key}>
                              <button
                                type="button"
                                role="radio"
                                aria-checked={active}
                                onPointerDown={(event) => {
                                  if (!active && isDetailIntentPress(event))
                                    detail.prefetch(v);
                                }}
                                onClick={() =>
                                  key === selectedVariantKey
                                    ? undefined
                                    : onSelectVariant?.(v)
                                }
                                className={cn(
                                  "flex min-h-11 w-full items-center gap-2 rounded-md border px-3 py-2 text-left text-sm transition-colors",
                                  active
                                    ? "border-primary/40 bg-primary/10"
                                    : "border-border bg-surface-2/50 hover:border-border-2"
                                )}
                              >
                                <SourceBadge source={v.source} />
                                <span className="min-w-0 flex-1 text-xs">
                                  <span
                                    className="block truncate text-foreground"
                                    title={v.title}
                                  >
                                    {v.title}
                                  </span>
                                  <span className="block truncate text-muted">
                                    {position
                                      ? `Result ${position} on ${SOURCE_LABELS[v.source]}`
                                      : `Found on ${SOURCE_LABELS[v.source]}`}
                                    {v.language ? ` · ${v.language}` : ""}
                                    {typeof v.pageCount === "number"
                                      ? ` · ${v.pageCount} pages`
                                      : ""}
                                  </span>
                                </span>
                                {active && (
                                  <CheckCircle2 className="h-4 w-4 shrink-0 text-primary" />
                                )}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}

                  <TagList
                    label="Artists"
                    namespace="artist"
                    items={g.artists ?? item.artists}
                    icon={<Users className="h-3 w-3" />}
                    onSearch={searchFor}
                    titleFor={searchTitle}
                  />
                  <TagList
                    label="Groups / circles"
                    namespace="group"
                    items={g.groups}
                    icon={<Layers className="h-3 w-3" />}
                    onSearch={searchFor}
                    titleFor={searchTitle}
                  />
                  <TagList
                    label="Characters"
                    namespace="character"
                    items={g.characters ?? g.genres}
                    icon={<Star className="h-3 w-3" />}
                    onSearch={searchFor}
                    titleFor={searchTitle}
                  />
                  {g.series && (
                    <TagList
                      label="Series"
                      namespace="series"
                      items={[g.series]}
                      icon={<BookOpen className="h-3 w-3" />}
                      onSearch={searchFor}
                      titleFor={searchTitle}
                    />
                  )}
                  <TagGroups
                    key={`${item.source}:${item.galleryId}`}
                    tags={tags}
                    onSearch={(v, ns) => searchFor(v, ns)}
                    titleFor={(v, ns) => searchTitle(v, ns)}
                  />
                </>
              )}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border bg-surface p-3 sm:px-5">
            <div className="flex min-w-0 flex-col gap-1">
              <DownloadDestination setup={setup} />
              {downloaded && !inLibrary && (
                <Link
                  to="/downloader?tab=downloads"
                  onClick={onClose}
                  className="inline-flex min-h-11 items-center self-start text-xs text-primary underline underline-offset-4"
                >
                  Manage this gallery in Downloads
                </Link>
              )}
            </div>
            <div className="ml-auto flex shrink-0 justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                <X className="h-4 w-4" /> Close
              </Button>
              {(downloaded || setup.status !== "missing") && (
                <Button
                  onClick={onDownload}
                  disabled={
                    downloaded ||
                    downloading ||
                    checking ||
                    setup.status !== "ready"
                  }
                >
                  {downloadPhase ? (
                    <PhaseIcon
                      phase={downloadPhase}
                      toned={false}
                      className="h-4 w-4"
                    />
                  ) : downloaded ? (
                    <CheckCircle2 className="h-4 w-4" />
                  ) : checking ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <DownloadIcon className="h-4 w-4" />
                  )}
                  {galleryActionLabel({
                    phase: downloadPhase,
                    starting: checking,
                    inLibrary,
                    owned: downloaded,
                    possibleDuplicate: false,
                    needsFolder: false,
                  })}
                </Button>
              )}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export const GalleryDetailModal = React.memo(GalleryDetailModalView);

// ---------------- Queue row ----------------

/**
 * Cover for a finished download — the first image of the saved file, served
 * locally by /downloads/:id/cover. Stretches to the full height of its row so
 * completed downloads are identifiable at a glance; lazy-loaded and hidden
 * when the file is gone or holds no image, so rows never show a broken
 * placeholder.
 */
