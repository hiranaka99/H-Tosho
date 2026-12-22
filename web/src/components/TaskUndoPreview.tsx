import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  isProtectedField,
  PROTECTED_FIELD_LABELS,
} from "../../../server/src/contracts/metadata";
import type { TaskUndoPage } from "../../../server/src/contracts/taskUndo";
import { taskUndoPreview } from "../lib/api/taskUndo";
import { queryKeys } from "../lib/queryKeys";
import { recordedValue } from "../lib/recordedValue";
import { RecordedCoverImage } from "./MetadataCoverHistory";
import { Button, Spinner } from "./ui";

function SeriesPreview({ item }: { item: TaskUndoPage["items"][number] }) {
  const {
    seriesId,
    name,
    operationId,
    skipReason,
    fields,
    covers,
    archiveCount,
    unavailableCovers,
    coverProtected,
  } = item;
  return (
    <li className="space-y-2 border-t border-border py-3 [overflow-wrap:anywhere]">
      <h4 className="font-semibold">{name}</h4>
      {skipReason ? (
        <p className="text-muted">Skipped · {skipReason}</p>
      ) : (
        <>
          {!fields.length && !covers.length && !unavailableCovers && (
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
                  {kept ? (
                    "Protected · stays unless you unlock it"
                  ) : reason ? (
                    <span className="text-muted">Unavailable · {reason}</span>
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
          {coverProtected && covers.length > 0 ? (
            <p>Cover protected · stays unless you unlock it</p>
          ) : (
            covers.map((cover) => (
              <RecordedCoverImage
                key={
                  cover.target.kind === "series"
                    ? "series"
                    : cover.target.volumeId
                }
                operationId={operationId}
                seriesId={seriesId}
                label={cover.name}
                cover={cover.restoreTo}
              />
            ))
          )}
          {unavailableCovers > 0 && (
            <p className="text-muted">
              {unavailableCovers} {unavailableCovers === 1 ? "cover" : "covers"}{" "}
              cannot be restored from cover history.
            </p>
          )}
        </>
      )}
    </li>
  );
}

export default function TaskUndoPreview({ id }: { id: number }) {
  const [pages, setPages] = useState([0]);
  const cursor = pages.at(-1) ?? 0;
  const preview = useQuery({
    queryKey: queryKeys.taskUndo(id, cursor),
    queryFn: ({ signal }) => taskUndoPreview(id, cursor, signal),
    retry: false,
    gcTime: 0,
  });
  const next = preview.data?.nextCursor;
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
            <SeriesPreview key={item.seriesId} item={item} />
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        {pages.length > 1 && (
          <Button
            variant="outline"
            onClick={() => setPages(pages.slice(0, -1))}
          >
            Previous series
          </Button>
        )}
        {next != null && (
          <Button variant="outline" onClick={() => setPages([...pages, next])}>
            Next series
          </Button>
        )}
      </div>
    </div>
  );
}
