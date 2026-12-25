import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ProtectedField,
  isProtectedField,
  PROTECTED_FIELD_LABELS,
} from "../../../server/src/contracts/metadata";
import type { TaskUndoPage } from "../../../server/src/contracts/taskUndo";
import { taskUndoPreview, undoTask } from "../lib/api/taskUndo";
import { queryKeys } from "../lib/queryKeys";
import { recordedValue } from "../lib/recordedValue";
import { Button, Spinner } from "./ui";

type Item = TaskUndoPage["items"][number];
function SeriesPreview({
  item,
  unlock,
  toggle,
}: {
  item: Item;
  unlock: ProtectedField[];
  toggle: (field: ProtectedField) => void;
}) {
  const control = (field: ProtectedField) => (
    <label className="flex items-center gap-2 py-2">
      <input
        type="checkbox"
        checked={unlock.includes(field)}
        onChange={() => toggle(field)}
      />
      Unlock {PROTECTED_FIELD_LABELS[field]} for this undo
    </label>
  );
  const { name, skipReason, fields, archiveCount, keptCovers } = item;
  return (
    <li className="space-y-2 border-t border-border py-3 [overflow-wrap:anywhere]">
      <h4 className="font-semibold">{name}</h4>
      {skipReason ? (
        <p className="text-muted">Skipped · {skipReason}</p>
      ) : (
        <>
          <p>{item.matchAction}</p>
          {!fields.length && !keptCovers && (
            <p>No metadata changes to restore.</p>
          )}
          <dl className="space-y-2">
            {fields.map(({ field, before, protected: kept, reason }) => (
              <div key={field}>
                <dt className="text-xs font-medium text-muted">
                  {isProtectedField(field)
                    ? PROTECTED_FIELD_LABELS[field]
                    : field}
                </dt>
                <dd>
                  {kept && !reason && isProtectedField(field) && (
                    <>
                      {!unlock.includes(field) && (
                        <span className="text-muted">
                          Protected · stays unless you unlock it
                        </span>
                      )}
                      {control(field)}
                    </>
                  )}
                  {reason ? (
                    <span className="text-muted">Unavailable · {reason}</span>
                  ) : field === "title" && item.archiveOnly ? (
                    <span>
                      Restore the original ComicInfo.xml in {archiveCount} CBZ{" "}
                      {archiveCount === 1 ? "file" : "files"}. The Kavita title
                      stays the same.
                    </span>
                  ) : (
                    <>
                      <span className="whitespace-pre-wrap">
                        {recordedValue(before)}
                      </span>
                      {before.nativeLocked !== undefined && (
                        <span className="block text-xs text-muted">
                          Kavita lock {before.nativeLocked ? "on" : "off"}
                        </span>
                      )}
                      {field === "title" && archiveCount > 0 && (
                        <span className="block text-xs text-muted">
                          Also in {archiveCount} CBZ{" "}
                          {archiveCount === 1 ? "file" : "files"}
                        </span>
                      )}
                    </>
                  )}
                </dd>
              </div>
            ))}
          </dl>
          {keptCovers > 0 && (
            <p className="text-muted">
              {keptCovers === 1
                ? "The cover this Task set stays."
                : `The ${keptCovers} covers this Task set stay.`}
            </p>
          )}
        </>
      )}
    </li>
  );
}

export default function TaskUndoPreview({
  id,
  onQueued,
}: {
  id: number;
  onQueued?: (jobId: number) => void;
}) {
  const qc = useQueryClient();
  const [pages, setPages] = useState<
    { next: number; items: Pick<Item, "seriesId" | "review">[] }[]
  >([]);
  const [unlocks, setUnlocks] = useState<Record<string, ProtectedField[]>>({});
  const cursor = pages.at(-1)?.next ?? 0;
  const preview = useQuery({
    queryKey: queryKeys.taskUndo(id, cursor),
    queryFn: ({ signal }) => taskUndoPreview(id, cursor, signal),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  const next = preview.data?.nextCursor;
  const items = preview.data?.items ?? [];
  const unlockFor = (review: string | null) =>
    review ? (unlocks[review] ?? []) : [];
  const reviews = [...pages.flatMap((p) => p.items), ...items].map(
    ({ seriesId, review }) => ({ seriesId, review, unlock: unlockFor(review) })
  );
  const undo = useMutation({
    mutationFn: () => undoTask(id, { reviews }),
    onSuccess: ({ id: jobId }) => {
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      onQueued?.(jobId);
    },
  });
  return (
    <div className="space-y-3 pb-3 text-sm">
      <p>These values would return. Nothing has changed.</p>
      {preview.isPending ? (
        <p role="status" className="flex items-center gap-2">
          <Spinner />
          Checking series…
        </p>
      ) : preview.isError ? (
        <div role="alert">
          {preview.error.message}{" "}
          <Button variant="outline" onClick={() => void preview.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <ul>
          {preview.data.items.map((item) => (
            <SeriesPreview
              key={item.seriesId}
              item={item}
              unlock={unlockFor(item.review)}
              toggle={(field) => {
                const key = item.review;
                if (!key) return;
                const selected = unlockFor(key);
                setUnlocks({
                  ...unlocks,
                  [key]: selected.includes(field)
                    ? selected.filter((f) => f !== field)
                    : [...selected, field],
                });
              }}
            />
          ))}
        </ul>
      )}
      {next === null && reviews.some((r) => r.review) && (
        <div className="space-y-3">
          <p>
            Scans can suggest cleared matches again but won’t apply them
            automatically. Undo skips any series edited after this preview.
          </p>
          <Button
            disabled={undo.isPending || undo.isSuccess}
            onClick={() => undo.mutate()}
          >
            Undo this Task
          </Button>
          {undo.isError && <p role="alert">{undo.error.message}</p>}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {pages.length > 0 && (
          <Button
            variant="outline"
            disabled={undo.isPending}
            onClick={() => setPages(pages.slice(0, -1))}
          >
            Previous series
          </Button>
        )}
        {next != null && (
          <Button
            variant="outline"
            onClick={() =>
              setPages([
                ...pages,
                {
                  next,
                  items: items.map(({ seriesId, review }) => ({
                    seriesId,
                    review,
                  })),
                },
              ])
            }
          >
            Next series
          </Button>
        )}
      </div>
    </div>
  );
}
