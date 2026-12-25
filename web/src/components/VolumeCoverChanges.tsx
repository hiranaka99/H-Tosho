import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import {
  reviewVolumeCovers,
  type VolumeCoverReviewEntry,
} from "../../../server/src/contracts/volumeCovers";
import type { VolumeCover } from "../../../server/src/providers/types";
import { volumeCovers } from "../lib/api/series";
import { QUERY_STALE_TIME, queryKeys } from "../lib/queryKeys";
import { Cover } from "./Cover";
import { Badge, Button, Disclosure, Loading, Pager } from "./ui";

const VOLUME_COVER_PAGE_SIZE = 20;

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

function volumeCoverSummary(
  entries: VolumeCoverReviewEntry[],
  changed: VolumeCoverReviewEntry[],
  rest: VolumeCoverReviewEntry[],
  compared: boolean
): string {
  const added = changed.filter((e) => e.change === "new").length;
  const updated = changed.length - added;
  const missing = entries.filter((e) => e.volumeId === null).length;
  const parts = compared
    ? [
        updated ? `${updated} updated` : null,
        added ? `${added} new` : null,
        changed.length === 0 ? "No changes since the last apply" : null,
        rest.length ? `${rest.length} unchanged` : null,
        missing ? `${missing} with no matching Kavita volume` : null,
      ]
    : [
        plural(entries.length, "cover"),
        missing ? `${missing} with no matching Kavita volume` : null,
      ];
  return parts.filter(Boolean).join(" · ");
}

const volumeCover = "aspect-[2/3] h-32 rounded sm:h-36";

function VolumeCoverPair({
  entry,
  synced,
  coverVersion,
  onZoom,
}: {
  entry: VolumeCoverReviewEntry;
  synced: boolean;
  coverVersion?: string | null;
  onZoom: (src: string, alt: string) => void;
}) {
  const label = `Volume ${entry.number}`;
  const currentCoverSrc =
    entry.volumeId === null
      ? null
      : coverVersion
        ? `/api/kavita/volumes/${entry.volumeId}/cover?v=${encodeURIComponent(coverVersion)}`
        : `/api/kavita/volumes/${entry.volumeId}/cover`;
  return (
    <li className="min-w-0 space-y-2 rounded-md border border-border p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-sm font-medium">{label}</span>
        {entry.change === "new" && <Badge tone="info">New</Badge>}
        {entry.change === "updated" && <Badge tone="info">Updated</Badge>}
      </div>
      <div className="flex items-start gap-2">
        <figure className="m-0 flex flex-col gap-1">
          <Cover
            url={currentCoverSrc}
            title={`${label} current cover`}
            className={volumeCover}
            fallback={entry.volumeId === null ? "Not in Kavita" : "No cover"}
            onZoom={onZoom}
          />
          <figcaption className="text-xs text-muted">Current</figcaption>
        </figure>
        <ArrowRight
          aria-hidden="true"
          className="mt-14 h-4 w-4 shrink-0 text-muted sm:mt-16"
        />
        <figure className="m-0 flex flex-col gap-1">
          <Cover
            url={entry.proposedUrl}
            title={`${label} proposed cover`}
            className={volumeCover}
            fallback="No cover"
            onZoom={onZoom}
          />
          <figcaption className="text-xs text-muted">
            {entry.volumeId === null
              ? "Proposed · no volume to apply to"
              : synced
                ? "Proposed"
                : "Proposed · not synced"}
          </figcaption>
        </figure>
      </div>
    </li>
  );
}

function VolumeCoverGrid({
  entries,
  synced,
  coverVersion,
  onZoom,
}: {
  entries: VolumeCoverReviewEntry[];
  synced: boolean;
  coverVersion?: string | null;
  onZoom: (src: string, alt: string) => void;
}) {
  const [page, setPage] = React.useState(1);
  const pageCount = Math.max(
    1,
    Math.ceil(entries.length / VOLUME_COVER_PAGE_SIZE)
  );
  const currentPage = Math.min(page, pageCount);
  const visible =
    entries.length > VOLUME_COVER_PAGE_SIZE
      ? entries.slice(
          (currentPage - 1) * VOLUME_COVER_PAGE_SIZE,
          currentPage * VOLUME_COVER_PAGE_SIZE
        )
      : entries;
  return (
    <div className="space-y-2">
      <ul className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(13.5rem,1fr))]">
        {visible.map((entry) => (
          <VolumeCoverPair
            key={entry.number}
            entry={entry}
            synced={synced}
            coverVersion={coverVersion}
            onZoom={onZoom}
          />
        ))}
      </ul>
      {pageCount > 1 && (
        <Pager page={currentPage} count={pageCount} onPageChange={setPage} />
      )}
    </div>
  );
}

/**
 * The provider's volume covers beside the ones Kavita has now. When the series
 * is matched to this candidate, covers that changed since the last apply lead
 * and the rest fold away, so a provider update shows exactly which volumes moved.
 */
export const VolumeCoverChanges = React.memo(function VolumeCoverChanges({
  seriesId,
  providerId,
  providerSeriesId,
  proposed,
  skipReason,
  onZoom,
}: {
  seriesId: number;
  providerId: string;
  providerSeriesId: string;
  proposed: VolumeCover[];
  /** Why Apply leaves volume covers alone, or null when it writes them. */
  skipReason: string | null;
  onZoom: (src: string, alt: string) => void;
}) {
  const current = useQuery({
    queryKey: queryKeys.volumeCovers(seriesId, providerId, providerSeriesId),
    queryFn: ({ signal }) =>
      volumeCovers(seriesId, providerId, providerSeriesId, { signal }),
    staleTime: QUERY_STALE_TIME.SHORT,
  });
  const entries = React.useMemo(
    () => (current.data ? reviewVolumeCovers(proposed, current.data) : []),
    [proposed, current.data]
  );
  const coverVersion = current.data?.coverVersion ?? null;
  const compared = current.data?.applied != null;
  const changed = compared
    ? entries.filter((e) => e.change === "new" || e.change === "updated")
    : [];
  const rest = compared ? entries.filter((e) => e.change === "same") : entries;
  const summaryText = volumeCoverSummary(entries, changed, rest, compared);

  return (
    <section
      aria-labelledby="volume-covers-heading"
      className="min-w-0 space-y-3 rounded-md border border-border p-3"
    >
      <div className="space-y-1">
        <h3 id="volume-covers-heading" className="text-sm font-semibold">
          Volume covers
        </h3>
        {current.isSuccess && (
          <p className="text-sm text-muted">
            {summaryText}
            {skipReason && ` · Not synced: ${skipReason}`}
          </p>
        )}
      </div>
      {current.isPending && <Loading>Loading Kavita’s volumes…</Loading>}
      {current.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-sm text-muted">
            Could not load Kavita’s volumes:{" "}
            {current.error instanceof Error
              ? current.error.message
              : String(current.error)}
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void current.refetch()}
          >
            Retry
          </Button>
        </div>
      )}
      {changed.length > 0 && (
        <VolumeCoverGrid
          entries={changed}
          synced={!skipReason}
          coverVersion={coverVersion}
          onZoom={onZoom}
        />
      )}
      {rest.length > 0 && (
        <Disclosure
          inline
          lazy
          label={
            compared
              ? plural(rest.length, "unchanged volume cover")
              : `Show ${plural(rest.length, "volume cover")}`
          }
        >
          <div className="mt-2">
            <VolumeCoverGrid
              entries={rest}
              synced={!skipReason}
              coverVersion={coverVersion}
              onZoom={onZoom}
            />
          </div>
        </Disclosure>
      )}
    </section>
  );
});
