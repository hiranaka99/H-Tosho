import * as React from "react";
import {
  Download,
  Eraser,
  History,
  Image as ImageIcon,
  Link2,
  PenLine,
  RotateCcw,
  Unlink,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import type { HomeActivity } from "../../lib/api/home";
import { cn, timeAgo, toIsoUtc } from "../../lib/utils";
import { Button, EmptyState, ErrorState, Spinner } from "../../components/ui";
import { activitySeriesId, friendlyActivityError } from "./helpers";
import {
  LoadingRows,
  PrefetchLink,
  SectionHeading,
  SectionLink,
} from "./parts";

type ActivityTone = "success" | "danger" | "muted";
const activityMeta: Record<
  string,
  { label: string; icon: LucideIcon; tone: ActivityTone }
> = {
  downloaded: { label: "Downloaded", icon: Download, tone: "success" },
  matched: { label: "Matched", icon: Link2, tone: "success" },
  updated: { label: "Metadata updated", icon: PenLine, tone: "success" },
  failed: { label: "Sync failed", icon: XCircle, tone: "danger" },
  restored: { label: "Match restored", icon: RotateCcw, tone: "success" },
  unmatched: { label: "Match removed", icon: Unlink, tone: "muted" },
  cover: { label: "Cover updated", icon: ImageIcon, tone: "success" },
  cleared: { label: "Metadata cleared", icon: Eraser, tone: "muted" },
};
const activityToneClass: Record<ActivityTone, string> = {
  success: "bg-success/10 text-success",
  danger: "bg-danger/10 text-danger",
  muted: "bg-surface-2 text-muted",
};
const fallbackMeta = { label: "", icon: Link2, tone: "muted" as const };

/** One formatter for every timestamp tooltip, in the user's locale (as `toLocaleString`). */
const exactTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

/** How many recent events Home lists. */
const VISIBLE = 6;

interface ActivitySectionProps {
  items: readonly HomeActivity[] | undefined;
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
  /** Without Kavita, only downloads are activity. */
  kavitaMissing: boolean;
  galleries: boolean;
  retryingSeriesIds: ReadonlySet<number>;
  onRetrySync: (seriesId: number, title: string) => void;
}

/** The latest matches, syncs and completed downloads. */
export const ActivitySection = React.memo(function ActivitySection({
  items,
  loading,
  error,
  onRetry,
  kavitaMissing,
  galleries,
  retryingSeriesIds,
  onRetrySync,
}: ActivitySectionProps) {
  const visible = React.useMemo(
    () =>
      (items ?? [])
        .filter((item) => !kavitaMissing || item.action === "downloaded")
        .slice(0, VISIBLE),
    [items, kavitaMissing]
  );
  return (
    <section
      aria-labelledby="home-activity"
      className="min-w-0 border-t border-border pt-6"
    >
      <SectionHeading
        id="home-activity"
        title="Recent activity"
        description={
          !galleries
            ? "Your latest matches and library updates."
            : kavitaMissing
              ? "Your latest downloads."
              : "Your latest matches, downloads, and library updates."
        }
      >
        <SectionLink to="/jobs">View tasks</SectionLink>
      </SectionHeading>
      {loading ? (
        <LoadingRows />
      ) : error ? (
        <ErrorState
          title="Could not load recent activity"
          description={error.message}
          onRetry={onRetry}
        />
      ) : !visible.length ? (
        <EmptyState
          compact
          icon={<History className="h-5 w-5" />}
          title="No activity yet"
          description={
            !galleries
              ? "Matches and library updates will show up here."
              : kavitaMissing
                ? "Finished downloads will show up here."
                : "Matching a gallery or finishing a download will show up here."
          }
        />
      ) : (
        <ul className="mt-4 divide-y divide-border">
          {visible.map((item) => {
            const meta = activityMeta[item.action] ?? {
                ...fallbackMeta,
                label: item.action,
              },
              Icon = meta.icon;
            const failed = item.action === "failed";
            const seriesId = failed ? activitySeriesId(item.href) : null;
            const at = toIsoUtc(item.createdAt);
            return (
              <li key={item.id} className="min-w-0 py-3">
                <div className="relative flex min-h-11 min-w-0 items-start gap-3">
                  <span
                    className={cn(
                      "mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
                      activityToneClass[meta.tone]
                    )}
                  >
                    <Icon aria-hidden="true" className="h-3.5 w-3.5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h3>
                      <PrefetchLink
                        to={item.href}
                        className="ui-title-trigger break-words text-sm font-medium underline-offset-4 hover:text-primary hover:underline"
                      >
                        {item.title}
                      </PrefetchLink>
                    </h3>
                    <div className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted">
                      <span className={cn(failed && "font-medium text-danger")}>
                        {meta.label}
                      </span>
                      <time
                        dateTime={at}
                        title={exactTime.format(new Date(at))}
                      >
                        {timeAgo(item.createdAt)}
                      </time>
                    </div>
                  </div>
                </div>
                {failed && (
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-11">
                    <p
                      className="w-full break-words text-pretty text-xs text-muted"
                      title={item.detail ?? undefined}
                    >
                      {friendlyActivityError(item.detail)}
                    </p>
                    {seriesId !== null && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={retryingSeriesIds.has(seriesId)}
                        onClick={() => onRetrySync(seriesId, item.title)}
                      >
                        {retryingSeriesIds.has(seriesId) ? (
                          <Spinner className="h-3.5 w-3.5" />
                        ) : (
                          <RotateCcw
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                          />
                        )}
                        Retry sync
                      </Button>
                    )}
                    <PrefetchLink
                      to={item.href}
                      className="inline-flex min-h-9 items-center text-xs font-medium text-primary underline-offset-4 hover:underline max-lg:min-h-11 pointer-coarse:min-h-11"
                    >
                      Open series
                    </PrefetchLink>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
});
