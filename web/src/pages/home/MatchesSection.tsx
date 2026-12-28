import { Kbd } from "../../components/kbd";
import * as React from "react";
import {
  AlertTriangle,
  ArrowRight,
  Link2,
  Search,
  ShieldQuestion,
  X,
} from "lucide-react";
import type { MatchSuggestion } from "../../lib/api/home";
import type { Job } from "../../lib/api/jobs";
import { cn, timeAgo } from "../../lib/utils";
import {
  Badge,
  Button,
  ErrorState,
  MediaTypeBadge,
  Pager,
  ProgressBar,
  ProviderBadge,
  Spinner,
} from "../../components/ui";
import {
  CoverWithLabel,
  LoadingRows,
  MissingProposedCover,
  PrefetchLink,
  SectionHeading,
  TriageUndoBar,
  latestAndMore,
  type RecentTriage,
} from "./parts";
import { isEditableTarget } from "./helpers";
import { SCAN_TYPES, useLiveTask } from "./useLiveTask";

const PAGE_SIZE = 4;

/** Confidence bands: only the extremes get a colour; the label and number always carry the meaning. */
function matchBand(score: number): {
  label: string;
  tone: "success" | "default" | "warning";
} {
  return score >= 0.95
    ? { label: "Strong", tone: "success" }
    : score >= 0.85
      ? { label: "Likely", tone: "default" }
      : { label: "Unsure", tone: "warning" };
}

/** Where the latest matching scan stands, as Home reports it. */
export interface ScanState {
  scan: Job | null;
  scanning: boolean;
  failed: boolean;
  stale: boolean;
  partial: boolean;
}

export const rejectedSummary = (latest: MatchSuggestion, count: number) =>
  `Marked not a match: ${latestAndMore(latest.name, count)}`;

export const ScanButton = React.memo(function ScanButton({
  busy,
  scanning,
  disabled,
  onScan,
}: {
  busy: boolean;
  scanning: boolean;
  disabled: boolean;
  onScan: () => void;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={busy || disabled}
      onClick={onScan}
    >
      {busy ? (
        <Spinner />
      ) : (
        <Search aria-hidden="true" className="h-3.5 w-3.5" />
      )}
      {scanning ? "Scanning…" : "Scan now"}
    </Button>
  );
});

interface MatchesSectionProps {
  configured: boolean;
  items: readonly MatchSuggestion[];
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
  scan: ScanState;
  scanBusy: boolean;
  onScan: () => void;
  cancelling: boolean;
  onCancelScan: (jobId: number) => void;
  openedIds: ReadonlySet<number>;
  onOpen: (item: MatchSuggestion) => void;
  onReviewNext: () => void;
  onReject: (item: MatchSuggestion) => void;
  rejected: RecentTriage<MatchSuggestion>;
  uncertainCount: number;
  /** False while a dialog is open: J, K and Enter belong to it then. */
  keyboard: boolean;
}

/** Suggested matches for unmatched series, with the matching scan's state. */
export const MatchesSection = React.memo(function MatchesSection({
  configured,
  items,
  loading,
  error,
  onRetry,
  scan: { scan: knownScan, scanning, failed, stale, partial },
  scanBusy,
  onScan,
  cancelling,
  onCancelScan,
  openedIds,
  onOpen,
  onReviewNext,
  onReject,
  rejected,
  uncertainCount,
  keyboard,
}: MatchesSectionProps) {
  const scan = useLiveTask(SCAN_TYPES, knownScan);
  const [page, setPage] = React.useState(1);
  const [focusedSeriesId, setFocusedSeriesId] = React.useState<number | null>(
    null
  );
  const rowRefs = React.useRef<Map<number, HTMLLIElement>>(new Map());
  const pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const visible = items.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE
  );
  const focusedIndex =
    focusedSeriesId === null
      ? -1
      : visible.findIndex((item) => item.seriesId === focusedSeriesId);

  // Bound once: reads the latest rows and focus without re-subscribing.
  const onKeyDown = React.useEffectEvent((event: KeyboardEvent) => {
    if (!keyboard || event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableTarget(event.target) || !visible.length) return;
    const key = event.key.toLowerCase();
    if (key === "j" || key === "k") {
      event.preventDefault();
      const delta = key === "j" ? 1 : -1;
      const next =
        focusedIndex < 0
          ? delta > 0
            ? 0
            : visible.length - 1
          : (focusedIndex + delta + visible.length) % visible.length;
      setFocusedSeriesId(visible[next].seriesId);
      rowRefs.current.get(next)?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && focusedIndex >= 0) {
      if (
        event.target !== document.body &&
        event.target !== document.documentElement
      )
        return;
      event.preventDefault();
      onOpen(visible[focusedIndex]);
    }
  });
  React.useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const noun = scan?.type === "scan-downloaded" ? "galleries" : "series";
  // One quiet live region: it changes only when the scan starts or settles, not on every progress poll.
  const announcement = !configured
    ? ""
    : scanning
      ? "Matching scan running."
      : failed
        ? "Last scan failed."
        : stale
          ? "Daily scans look overdue."
          : scan?.status === "cancelled"
            ? "Last scan cancelled."
            : scan?.finishedAt
              ? "Matching scan finished."
              : "";

  return (
    <section
      aria-labelledby="home-matches"
      className="min-w-0 rounded-xl border border-border bg-surface p-4 sm:p-5"
    >
      <SectionHeading
        id="home-matches"
        title="Matches to review"
        count={configured ? items.length : undefined}
        countLabel="candidates"
        description="Suggested metadata for series that don’t have a match yet."
      >
        <div className="flex flex-wrap items-center gap-2">
          {items.length > 0 && (
            <Button size="sm" onClick={onReviewNext} title="Review next (R)">
              Review next {keyboard && <Kbd>R</Kbd>}
              <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
          )}
          {configured && (
            <ScanButton
              busy={scanBusy}
              scanning={scanning}
              disabled={!configured}
              onScan={onScan}
            />
          )}
        </div>
      </SectionHeading>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {!configured ? null : scanning ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted">
          <span>
            {scan?.progressTotal
              ? `Checking ${scan.progressCurrent} of ${scan.progressTotal} ${noun}`
              : `Checking your unmatched ${noun}…`}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            {scan?.id && (
              <Button
                size="sm"
                variant="ghost"
                disabled={cancelling}
                onClick={() => onCancelScan(scan.id)}
              >
                {cancelling ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : (
                  <X aria-hidden="true" className="h-3.5 w-3.5" />
                )}
                Cancel scan
              </Button>
            )}
            <PrefetchLink
              to="/jobs"
              className="font-medium text-primary underline-offset-4 hover:underline max-lg:inline-flex max-lg:min-h-11 max-lg:items-center pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
            >
              View task
            </PrefetchLink>
          </div>
        </div>
      ) : failed ? (
        <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-danger">
          <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
          <span>Last scan failed.</span>
          <button
            type="button"
            onClick={onScan}
            disabled={scanBusy}
            className="font-medium underline underline-offset-4 disabled:opacity-50"
          >
            Retry
          </button>
          <PrefetchLink to="/jobs" className="underline underline-offset-4">
            View task
          </PrefetchLink>
        </p>
      ) : stale ? (
        <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-warning">
          <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
          <span>
            Last checked {timeAgo(scan?.finishedAt)}. Daily scans look overdue.
          </span>
          <PrefetchLink to="/jobs" className="underline underline-offset-4">
            Check Tasks
          </PrefetchLink>
        </p>
      ) : scan?.status === "cancelled" ? (
        <p className="mt-3 text-xs text-muted">
          Last scan cancelled. Scan again when you’re ready.
        </p>
      ) : (
        <p className="mt-3 text-xs text-muted">
          {scan?.finishedAt
            ? `Checked ${timeAgo(scan.finishedAt)} · Scans daily`
            : "Scans daily · Candidates are reviewed before syncing"}
        </p>
      )}
      {scanning && (
        <ProgressBar
          className="mt-3"
          label="Matching scan progress"
          value={scan?.progressCurrent ?? 0}
          max={scan?.progressTotal ?? 0}
          active
        />
      )}
      {partial && (
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-warning">
          <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
          Some providers could not be checked.
          <PrefetchLink to="/jobs" className="underline underline-offset-4">
            View scan details
          </PrefetchLink>
        </p>
      )}
      <TriageUndoBar triage={rejected} label={rejectedSummary} />
      {loading ? (
        <LoadingRows />
      ) : error ? (
        <ErrorState
          title="Could not load matching candidates"
          description={error.message}
          onRetry={onRetry}
        />
      ) : !items.length ? (
        <p className="mt-4 flex items-start gap-2 text-sm text-muted">
          <Link2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          {scanning
            ? "Looking for candidates. You can keep browsing while the scan runs."
            : "No candidates waiting. Rejected candidates stay hidden; different ones can appear after the next scan."}
        </p>
      ) : (
        <>
          <ul className="mt-3 divide-y divide-border border-t border-border [&>li:last-child]:pb-0">
            {visible.map((item, index) => (
              <MatchRow
                key={item.seriesId}
                item={item}
                index={index}
                focused={focusedIndex === index}
                viewed={openedIds.has(item.seriesId)}
                rowRefs={rowRefs}
                onOpen={onOpen}
                onReject={onReject}
              />
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <Pager
              page={currentPage}
              count={pageCount}
              onPageChange={setPage}
            />
            {keyboard && (
              <span className="hidden text-xs text-muted lg:inline pointer-coarse:hidden">
                <Kbd>J</Kbd> <Kbd>K</Kbd> Move · <Kbd>Enter</Kbd> Open
              </span>
            )}
          </div>
        </>
      )}
      {uncertainCount > 0 && (
        <p className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border pt-4 text-sm text-muted">
          <ShieldQuestion
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-warning"
          />
          <span>
            {uncertainCount} matched{" "}
            {uncertainCount === 1 ? "series has" : "series have"} low
            confidence.
          </span>
          <PrefetchLink
            to="/libraries/review"
            className="font-medium text-primary underline-offset-4 hover:underline max-lg:inline-flex max-lg:min-h-11 max-lg:items-center pointer-coarse:min-h-11"
          >
            Open the review queue
          </PrefetchLink>
        </p>
      )}
    </section>
  );
});

const MatchRow = React.memo(function MatchRow({
  item,
  index,
  focused,
  viewed,
  rowRefs,
  onOpen,
  onReject,
}: {
  item: MatchSuggestion;
  index: number;
  focused: boolean;
  viewed: boolean;
  rowRefs: React.RefObject<Map<number, HTMLLIElement>>;
  onOpen: (item: MatchSuggestion) => void;
  onReject: (item: MatchSuggestion) => void;
}) {
  const band = matchBand(item.candidate.score),
    candidateCover = item.candidate.coverUrl;
  const sameTitle =
    item.candidate.title.trim().toLowerCase() ===
    item.name.trim().toLowerCase();
  // Only the first row is above the fold on every layout.
  const priority = index === 0;
  return (
    <li
      ref={(node) => {
        if (node) rowRefs.current.set(index, node);
        else rowRefs.current.delete(index);
      }}
      className={cn(
        "min-w-0 py-4 transition-colors",
        focused && "-mx-2 rounded-lg bg-primary/5 px-2"
      )}
    >
      <div className="relative grid min-w-0 grid-cols-[9.375rem_minmax(0,1fr)] gap-x-3 sm:grid-cols-[13.375rem_minmax(0,1fr)] sm:grid-rows-[auto_1fr]">
        <div
          aria-hidden="true"
          className="flex shrink-0 items-start gap-1 self-start sm:row-span-2"
        >
          <CoverWithLabel
            url={item.cover ?? undefined}
            title={item.name}
            label="Current"
            priority={priority}
          />
          <ArrowRight className="mt-11 h-3.5 w-3.5 shrink-0 text-muted sm:mt-16" />
          {candidateCover ? (
            <CoverWithLabel
              url={candidateCover}
              title={item.candidate.title}
              label="Proposed"
              priority={priority}
            />
          ) : (
            <MissingProposedCover />
          )}
        </div>
        <div className="min-w-0">
          <h3>
            <button
              type="button"
              onClick={() => onOpen(item)}
              className="ui-title-trigger break-words text-left text-sm font-medium underline-offset-4 hover:text-primary hover:underline"
            >
              {item.name}
            </button>
          </h3>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            <span className="break-words">{item.libraryName}</span>
            {viewed && <Badge tone="muted">Viewed</Badge>}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <Badge tone={band.tone} className="tabular-nums">
              <span className="sr-only">Confidence: </span>
              {band.label} · {Math.round(item.candidate.score * 100)}%
            </Badge>
            <span className="sr-only">Proposed match from </span>
            <ProviderBadge id={item.candidate.providerId} />
            <MediaTypeBadge type={item.candidate.type} />
            {item.candidate.idInKavita && (
              <span className="text-xs text-muted">ID saved in Kavita</span>
            )}
            {!sameTitle && (
              <span className="min-w-0 break-words text-xs text-muted">
                {item.candidate.title}
              </span>
            )}
          </div>
        </div>
        <div className="relative z-10 col-span-2 mt-3 flex flex-wrap items-center gap-2 sm:col-span-1 sm:col-start-2 sm:self-start">
          <Button
            size="sm"
            variant="outline"
            onClick={() => onOpen(item)}
            aria-label={`Review match: ${item.name}`}
          >
            Review match
            <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onReject(item)}
            aria-label={`Not a match: ${item.name}`}
          >
            <X aria-hidden="true" className="h-3.5 w-3.5" />
            Not a match
          </Button>
        </div>
      </div>
    </li>
  );
});
