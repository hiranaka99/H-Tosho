import * as React from "react";
import {
  keepPreviousData,
  queryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "react-router";
import { ComparisonRow } from "./ComparisonRow";
import { MetadataRestoreReview } from "./MetadataRestoreReview";
import { metadataHistoryDetail, metadataHistory } from "../lib/api/metadata";
import { QUERY_STALE_TIME, queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { Button, Disclosure, Loading } from "./ui";
import type { RecordedValue } from "../../../server/src/contracts/metadataHistory";
import { recordedValue as value } from "../lib/recordedValue";
import { PROTECTED_FIELD_LABELS } from "../../../server/src/contracts/metadata";

const HISTORY_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatHistoryTimestamp(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : HISTORY_DATE_FORMAT.format(date);
}

const names: Record<string, string> = {
  ...PROTECTED_FIELD_LABELS,
  sortName: "Sort name",
  localizedName: "Localized name",
  cover: "Series cover",
};
const origins: Record<string, string> = {
  "provider-apply": "Provider update",
  "automatic-sync": "Automatic sync",
  unmatch: "Unmatch",
  "comicinfo-edit": "ComicInfo edit",
  "merge-metadata": "Merge metadata",
  "metadata-restore": "Metadata restore",
  "cover-repair": "Cover repair",
  "cover-regenerated": "Kavita regenerated cover",
  "cover-first-page": "Cover generated from first page",
};
const lockNote = (cell: RecordedValue | undefined) =>
  cell?.nativeLocked === undefined
    ? undefined
    : `Kavita lock: ${cell.nativeLocked ? "locked" : "unlocked"}`;
const historyPageQuery = (seriesId: number, cursor?: number) =>
  queryOptions({
    queryKey: queryKeys.metadataHistory(seriesId, cursor),
    queryFn: ({ signal }) => metadataHistory(seriesId, cursor, { signal }),
    staleTime: QUERY_STALE_TIME.SHORT,
  });
const historyDetailQuery = (seriesId: number, operationId: string) =>
  queryOptions({
    queryKey: queryKeys.metadataHistoryDetail(seriesId, operationId),
    queryFn: ({ signal }) =>
      metadataHistoryDetail(seriesId, operationId, { signal }),
    staleTime: QUERY_STALE_TIME.SHORT,
  });

/** One recorded operation: field and archive changes, covers and restore. */
function OperationSnapshot({
  seriesId,
  operationId,
}: {
  seriesId: number;
  operationId: string;
}) {
  const detail = useQuery(historyDetailQuery(seriesId, operationId));
  return detail.isPending ? (
    <p role="status" className="mt-3 text-sm">
      Loading snapshot…
    </p>
  ) : detail.isError ? (
    <div role="alert" className="mt-3">
      <p className="text-sm text-danger">Could not load this snapshot.</p>
      <Button size="sm" variant="outline" onClick={() => void detail.refetch()}>
        Retry snapshot
      </Button>
    </div>
  ) : detail.data ? (
    <div className="mt-3 min-w-0">
      <dl className="divide-y divide-border">
        {Object.entries(detail.data.before.fields).map(([field, before]) => (
          <ComparisonRow
            key={field}
            label={names[field] ?? field}
            cells={[
              {
                label: "Before",
                value: value(before),
                note: lockNote(before),
              },
              {
                label: "After (observed)",
                value: value(detail.data.after?.fields[field]),
                note: lockNote(detail.data.after?.fields[field]),
              },
            ]}
          />
        ))}
      </dl>
      <p className="mt-3 text-xs text-muted">
        {detail.data.archives.length} archive snapshot(s). Archive moves and
        deletions cannot be undone here.
      </p>
      {detail.data.archives.map((file) => (
        <Disclosure
          key={file.id}
          inline
          lazy
          className="mt-2 border-t border-border pt-1"
          summaryClassName="[overflow-wrap:anywhere]"
          label={`${file.target} · ${file.status}`}
        >
          <p className="text-xs text-muted">
            ComicInfo.xml: {file.beforePresent ? "present" : "absent"} before;{" "}
            {file.afterPresent === null
              ? "not verified"
              : file.afterPresent
                ? "present"
                : "absent"}{" "}
            after.
          </p>
          {file.changes.length ? (
            <dl className="divide-y divide-border">
              {file.changes.map((change) => (
                <ComparisonRow
                  key={change.field}
                  label={change.field}
                  cells={[
                    { label: "Before", value: value(change.before) },
                    { label: "After (observed)", value: value(change.after) },
                  ]}
                />
              ))}
            </dl>
          ) : (
            <p className="py-3 text-xs text-muted">
              No changed text fields. Original XML is retained with this
              operation.
            </p>
          )}
        </Disclosure>
      ))}
      <MetadataRestoreReview
        key={`${seriesId}:${detail.data.id}`}
        seriesId={seriesId}
        detail={detail.data}
      />
    </div>
  ) : null;
}

export function MetadataHistory({
  seriesId,
  id,
  open,
}: {
  seriesId: number;
  id: string;
  open: boolean;
}) {
  const qc = useQueryClient();
  const [cursors, setCursors] = React.useState<(number | undefined)[]>([
      undefined,
    ]),
    [selected, setSelected] = React.useState<string | null>(null);
  const cursor = cursors[cursors.length - 1];
  const list = useQuery({
    ...historyPageQuery(seriesId, cursor),
    enabled: open,
    placeholderData: keepPreviousData,
  });
  const nextCursor = list.data?.nextCursor;
  const prefetchDetail = (operationId: string) =>
    void qc.prefetchQuery(historyDetailQuery(seriesId, operationId));
  const prefetchNext = () => {
    if (nextCursor)
      void qc.prefetchQuery(historyPageQuery(seriesId, nextCursor));
  };
  return (
    <section
      id={id}
      aria-label="Metadata history"
      hidden={!open}
      className="min-w-0 border-b border-border pb-4"
    >
      {open && (
        <div className="min-w-0 space-y-3">
          <p className="max-w-prose text-xs text-muted">
            Saved before-and-after metadata from new updates. Earlier activity
            and archive edits without a connected series have no snapshots.
            Review selected metadata and archive values before restoring. Covers
            cannot be restored.
          </p>
          {list.isPending ? (
            <Loading>Loading metadata history…</Loading>
          ) : list.isError ? (
            <div role="alert">
              <p className="text-sm text-danger">
                Could not load metadata history.
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void list.refetch()}
              >
                Retry history
              </Button>
            </div>
          ) : !list.data.items.length ? (
            <p className="py-3 text-sm text-muted">
              No recorded metadata changes yet.
            </p>
          ) : (
            <ul
              className={cn(
                "divide-y divide-border transition-opacity",
                list.isPlaceholderData && "opacity-70"
              )}
            >
              {list.data.items.map((entry) => {
                const sourceId = entry.restoredFromOperationId;
                return (
                  <li key={entry.id} className="min-w-0 py-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium">
                          {origins[entry.origin] ?? entry.origin} ·{" "}
                          {entry.status}
                        </p>
                        <time
                          dateTime={entry.createdAt}
                          className="text-xs text-muted"
                        >
                          {formatHistoryTimestamp(entry.createdAt)}
                        </time>
                        {entry.jobId != null && (
                          <Button
                            asChild
                            size="sm"
                            variant="ghost"
                            className="min-h-11"
                          >
                            <Link to={`/jobs?job=${entry.jobId}`}>
                              Task #{entry.jobId}
                            </Link>
                          </Button>
                        )}
                        {sourceId && (
                          <p className="text-xs text-muted">
                            Restored from{" "}
                            <button
                              type="button"
                              className="min-h-11 break-all text-primary underline underline-offset-2"
                              onPointerEnter={() => prefetchDetail(sourceId)}
                              onFocus={() => prefetchDetail(sourceId)}
                              onClick={() => setSelected(sourceId)}
                            >
                              {sourceId}
                            </button>
                          </p>
                        )}
                        <p className="mt-1 break-words text-xs text-muted">
                          {entry.changedFields.length
                            ? entry.changedFields
                                .map((field) => names[field] ?? field)
                                .join(", ")
                            : "No verified Kavita field changes"}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        aria-expanded={selected === entry.id}
                        onPointerEnter={() => prefetchDetail(entry.id)}
                        onFocus={() => prefetchDetail(entry.id)}
                        onClick={() =>
                          setSelected(selected === entry.id ? null : entry.id)
                        }
                      >
                        View changes
                      </Button>
                    </div>
                    {entry.message && (
                      <p className="mt-2 break-words text-xs text-warning">
                        {entry.message}
                      </p>
                    )}
                    {selected === entry.id && (
                      <OperationSnapshot
                        seriesId={seriesId}
                        operationId={entry.id}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {selected &&
            !list.data?.items.some((entry) => entry.id === selected) && (
              <div className="min-w-0 border-t border-border pt-3">
                <h3 className="break-all text-sm font-semibold">
                  Source operation {selected}
                </h3>
                <OperationSnapshot seriesId={seriesId} operationId={selected} />
              </div>
            )}
          <div className="flex flex-wrap gap-2">
            {cursors.length > 1 && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setCursors(cursors.slice(0, -1));
                  setSelected(null);
                }}
              >
                Newer changes
              </Button>
            )}
            {nextCursor && (
              <Button
                size="sm"
                variant="outline"
                disabled={list.isFetching}
                onPointerEnter={prefetchNext}
                onFocus={prefetchNext}
                onClick={() => {
                  setCursors([...cursors, nextCursor]);
                  setSelected(null);
                }}
              >
                Older changes
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
