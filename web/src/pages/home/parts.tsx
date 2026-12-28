import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowRight, RotateCcw, X } from "lucide-react";
import { cn } from "../../lib/utils";
import { prefetchRoute } from "../../lib/routeChunks";
import { Badge, Button, Skeleton, Spinner } from "../../components/ui";
import { Cover } from "../../components/Cover";

/** Building blocks shared by Home's sections. */

export function SectionHeading({
  id,
  title,
  count,
  countLabel,
  description,
  inline,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  countLabel?: string;
  description?: string;
  inline?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <div
        className={cn(
          "min-w-0",
          inline && "flex flex-wrap items-baseline gap-x-3 gap-y-0.5"
        )}
      >
        <h2
          id={id}
          tabIndex={-1}
          className="flex scroll-mt-16 items-center gap-2 rounded-md text-base font-semibold tracking-tight"
        >
          <span>
            {title}
            {count !== undefined && (
              <span className="sr-only">
                {" "}
                {count} {countLabel ?? "items"}
              </span>
            )}
          </span>
          {count !== undefined && (
            <Badge tone="muted" className="tabular-nums" aria-hidden="true">
              {count}
            </Badge>
          )}
        </h2>
        {description && (
          <p
            className={cn(
              "max-w-prose text-pretty text-sm text-muted",
              !inline && "mt-1"
            )}
          >
            {description}
          </p>
        )}
      </div>
      {children}
    </div>
  );
}

/** Link that warms the target route's chunk and data on hover or focus. */
export function PrefetchLink({
  to,
  onPointerEnter,
  onFocus,
  ...props
}: React.ComponentProps<typeof Link>) {
  const qc = useQueryClient();
  const warm = () =>
    prefetchRoute(typeof to === "string" ? to : (to.pathname ?? "/"), qc);
  return (
    <Link
      to={to}
      onPointerEnter={(event) => {
        warm();
        onPointerEnter?.(event);
      }}
      onFocus={(event) => {
        warm();
        onFocus?.(event);
      }}
      {...props}
    />
  );
}

export function SectionLink({
  to,
  children,
}: {
  to: string;
  children: React.ReactNode;
}) {
  return (
    <PrefetchLink
      to={to}
      className="inline-flex min-h-9 items-center gap-1.5 rounded-md text-sm font-medium text-primary underline-offset-4 hover:underline max-lg:min-h-11 pointer-coarse:min-h-11"
    >
      {children}
      <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
    </PrefetchLink>
  );
}

/** Persistent in-section recovery strip so Undo survives past the 12s toast. */
export function SessionUndoBar({
  summary,
  pending,
  onUndo,
  onUndoAll,
  onDismiss,
}: {
  summary: string;
  pending: boolean;
  onUndo: () => void;
  onUndoAll?: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-2/60 px-3 py-2 text-xs"
    >
      <span className="min-w-0 text-pretty text-muted">{summary}</span>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="outline" disabled={pending} onClick={onUndo}>
          {pending ? (
            <Spinner className="h-3.5 w-3.5" />
          ) : (
            <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          Undo
        </Button>
        {onUndoAll && (
          <Button
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={onUndoAll}
          >
            Restore all
          </Button>
        )}
        <Button
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          disabled={pending}
          onClick={onDismiss}
          aria-label="Hide undo notice"
        >
          <X aria-hidden="true" className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

/** What the user triaged this visit, and how to bring it back. */
export interface RecentTriage<T> {
  recent: readonly T[];
  restoring: boolean;
  restore: (items: readonly T[]) => void;
  clearRecent: () => void;
}

/** The Undo strip for one kind of triage: Undo brings back the latest item, Restore all every one. */
export function TriageUndoBar<T>({
  triage,
  label,
}: {
  triage: RecentTriage<T>;
  /** The summary for the latest item, or for several. */
  label: (latest: T, count: number) => string;
}) {
  const { recent, restoring, restore, clearRecent } = triage;
  const latest = recent.at(-1);
  if (latest === undefined) return null;
  return (
    <SessionUndoBar
      summary={label(latest, recent.length)}
      pending={restoring}
      onUndo={() => restore([latest])}
      onUndoAll={recent.length > 1 ? () => restore(recent) : undefined}
      onDismiss={clearRecent}
    />
  );
}

/** "Name (+2 more)": the latest item, and how many others share the strip. */
export const latestAndMore = (name: string, count: number) =>
  `${name}${count > 1 ? ` (+${count - 1} more)` : ""}`;

/** A cover with a caption, so the current → proposed direction never relies on the arrow alone. */
export function CoverWithLabel({
  url,
  title,
  label,
  priority = false,
}: {
  url: string | undefined;
  title: string;
  label: string;
  priority?: boolean;
}) {
  return (
    <span className="flex w-16 flex-col items-center gap-1 sm:w-24">
      <Cover
        url={url}
        title={title}
        priority={priority}
        className="h-24 w-16 rounded-md sm:h-36 sm:w-24"
      />
      <span className="text-xs leading-none text-muted">{label}</span>
    </span>
  );
}

/** Keeps the proposed-cover slot fixed when a provider candidate has no artwork. */
export function MissingProposedCover() {
  return (
    <span className="flex w-16 flex-col items-center gap-1 sm:w-24">
      <span
        aria-hidden="true"
        className="flex h-24 w-16 items-center justify-center rounded-md border border-dashed border-border-2 bg-surface-2/60 px-1.5 text-center text-xs text-muted sm:h-36 sm:w-24"
      >
        No cover
      </span>
      <span className="text-xs leading-none text-muted">Proposed</span>
    </span>
  );
}

export function LoadingRows({ activity = false }: { activity?: boolean }) {
  return (
    <div
      aria-label={activity ? "Loading recent activity" : "Loading galleries"}
      role="status"
      className="space-y-4 py-4"
    >
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex gap-3">
          <Skeleton
            className={
              activity
                ? "size-8 rounded-full"
                : "h-24 w-16 shrink-0 rounded-md sm:h-36 sm:w-24"
            }
          />
          <div className="flex-1 space-y-2 pt-1">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}
