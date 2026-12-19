import * as React from "react";
import { AlertTriangle, ArrowRight, RefreshCw, X } from "lucide-react";
import type { MatchUpdate } from "../../lib/api/home";
import type { Job } from "../../lib/api/jobs";
import { timeAgo } from "../../lib/utils";
import {
  Badge,
  Button,
  Pager,
  ProgressBar,
  ProviderBadge,
  Spinner,
} from "../../components/ui";
import { Cover } from "../../components/Cover";
import { REFRESH_TYPES, useLiveTask } from "./useLiveTask";
import {
  PrefetchLink,
  SectionHeading,
  TriageUndoBar,
  latestAndMore,
  type RecentTriage,
} from "./parts";

/** Rows per page, so a long backlog never mounts every card and cover at once. */
const PAGE_SIZE = 5;

export const dismissedUpdateSummary = (latest: MatchUpdate, count: number) =>
  `Dismissed update: ${latestAndMore(latest.name, count)}`;

interface UpdatesSectionProps {
  items: readonly MatchUpdate[];
  refresh: Job | null;
  refreshing: boolean;
  /** The check was just requested and has no Task yet. */
  requesting: boolean;
  onRefresh: () => void;
  openedIds: ReadonlySet<number>;
  onOpen: (item: MatchUpdate) => void;
  onReviewNext: () => void;
  onDismiss: (item: MatchUpdate) => void;
  dismissed: RecentTriage<MatchUpdate>;
}

/** Provider changes to the exact candidates matched series are matched to. */
export const UpdatesSection = React.memo(function UpdatesSection({
  items,
  refresh: knownRefresh,
  refreshing,
  requesting,
  onRefresh,
  openedIds,
  onOpen,
  onReviewNext,
  onDismiss,
  dismissed,
}: UpdatesSectionProps) {
  const refresh = useLiveTask(REFRESH_TYPES, knownRefresh);
  const [page, setPage] = React.useState(1);
  const pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const visible = React.useMemo(
    () => items.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
    [items, currentPage]
  );
  if (
    !items.length &&
    !refreshing &&
    refresh?.status !== "failed" &&
    !dismissed.recent.length
  )
    return null;
  return (
    <section
      aria-labelledby="home-updates"
      className="min-w-0 rounded-xl border border-border bg-surface p-4 sm:p-5"
    >
      <SectionHeading
        id="home-updates"
        title="Provider updates"
        count={items.length}
        countLabel="series"
        description="The sources your series are matched to changed since you last applied them. Only the exact match is checked; nothing changes until you apply."
      >
        <div className="flex flex-wrap items-center gap-2">
          {items.length > 0 && (
            <Button size="sm" onClick={onReviewNext}>
              Review next
              <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={refreshing || requesting}
            onClick={onRefresh}
          >
            {refreshing || requesting ? (
              <Spinner />
            ) : (
              <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {refreshing ? "Checking…" : "Check now"}
          </Button>
        </div>
      </SectionHeading>
      {refreshing ? (
        <>
          <p className="mt-3 text-xs text-muted">
            {refresh?.progressTotal
              ? `Checking ${refresh.progressCurrent} of ${refresh.progressTotal} matched series`
              : "Checking your matched series…"}
          </p>
          <ProgressBar
            className="mt-3"
            label="Provider update check progress"
            value={refresh?.progressCurrent ?? 0}
            max={refresh?.progressTotal ?? 0}
            active
          />
        </>
      ) : refresh?.status === "failed" ? (
        <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-danger">
          <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
          <span>The last update check failed.</span>
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing || requesting}
            className="font-medium underline underline-offset-4 disabled:opacity-50 max-lg:min-h-11 pointer-coarse:min-h-11"
          >
            Retry
          </button>
          <PrefetchLink to="/jobs" className="underline underline-offset-4">
            View task
          </PrefetchLink>
        </p>
      ) : refresh?.finishedAt ? (
        <p className="mt-3 text-xs text-muted">
          Checked {timeAgo(refresh.finishedAt)}
        </p>
      ) : null}
      <TriageUndoBar triage={dismissed} label={dismissedUpdateSummary} />
      {visible.length > 0 && (
        <>
          <ul className="mt-4 divide-y divide-border">
            {visible.map((item) => (
              <UpdateRow
                key={item.seriesId}
                item={item}
                viewed={openedIds.has(item.seriesId)}
                onOpen={onOpen}
                onDismiss={onDismiss}
              />
            ))}
          </ul>
          {pageCount > 1 && (
            <div className="mt-3">
              <Pager
                page={currentPage}
                count={pageCount}
                onPageChange={setPage}
              />
            </div>
          )}
        </>
      )}
    </section>
  );
});

const UpdateRow = React.memo(function UpdateRow({
  item,
  viewed,
  onOpen,
  onDismiss,
}: {
  item: MatchUpdate;
  viewed: boolean;
  onOpen: (item: MatchUpdate) => void;
  onDismiss: (item: MatchUpdate) => void;
}) {
  return (
    <li className="min-w-0 py-4">
      <div className="relative flex min-w-0 items-start gap-3">
        <div aria-hidden="true" className="shrink-0 self-start">
          <Cover
            url={item.cover ?? item.candidateCoverUrl}
            title={item.name}
            className="h-[4.5rem] w-12 rounded-md"
          />
        </div>
        <div className="min-w-0 flex-1">
          <h3>
            <button
              type="button"
              onClick={() => onOpen(item)}
              className="ui-title-trigger break-words text-left text-sm font-medium underline-offset-4 hover:text-primary hover:underline"
            >
              {item.name}
            </button>
          </h3>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            {item.libraryName && (
              <span className="break-words">{item.libraryName}</span>
            )}
            <ProviderBadge id={item.providerId} />
            {viewed && <Badge tone="muted">Viewed</Badge>}
          </div>
          <ul
            aria-label={`What changed for ${item.name}`}
            className="mt-2 flex flex-wrap gap-1.5"
          >
            {item.changes.map((change) => (
              <li key={change.field} className="min-w-0 max-w-full">
                <Badge
                  tone="muted"
                  className="max-w-full whitespace-normal break-words"
                >
                  {change.summary}
                </Badge>
              </li>
            ))}
          </ul>
          <div className="relative z-10 mt-2.5 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => onOpen(item)}
              aria-label={`Review update: ${item.name}`}
            >
              Review update
              <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onDismiss(item)}
              aria-label={`Dismiss update: ${item.name}`}
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
              Dismiss
            </Button>
          </div>
        </div>
      </div>
    </li>
  );
});
