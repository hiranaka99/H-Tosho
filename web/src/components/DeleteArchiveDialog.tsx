import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { countOf, notListedReason } from "../../../server/src/contracts/counts";
import { enqueue } from "../lib/api/jobs";
import { queryKeys } from "../lib/queryKeys";
import { toast } from "../lib/toast";
import { cn } from "../lib/utils";
import { ConfirmDialog } from "./dialog";

export interface DeleteArchiveTarget {
  /** Kavita series ID. */
  id: number;
  name: string;
  /** The series' own archives; `name` is the path inside its folder. */
  files: { path: string; name: string }[];
  /** Archives in the folder that Kavita does not list under this series. */
  unlisted: number;
  /** Whether the series is left without files. */
  onlyFile: boolean;
}

const readingOrder = new Intl.Collator(undefined, { numeric: true });

/** Pick one .cbz of a series and queue its deletion. */
export function DeleteArchiveDialog({
  target,
  onClose,
}: {
  target: DeleteArchiveTarget;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [file, setFile] = React.useState<
    DeleteArchiveTarget["files"][number] | null
  >(null);
  const files = React.useMemo(
    () => target.files.toSorted((a, b) => readingOrder.compare(a.name, b.name)),
    [target.files]
  );
  const remove = useMutation({
    mutationFn: ({ path }: DeleteArchiveTarget["files"][number]) =>
      enqueue("delete-archive", { seriesId: target.id, path }),
    onSuccess: (_result, { name }) => {
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast({
        tone: "success",
        title: `Deleting “${name}”`,
        description:
          "The file is being removed in the background — follow progress on the Tasks page.",
      });
      onClose();
    },
    onError: (error) =>
      toast({
        tone: "danger",
        title: "Could not queue the deletion",
        description: error instanceof Error ? error.message : String(error),
      }),
  });
  return (
    <ConfirmDialog
      open
      title="Delete one file?"
      description={`Choose the .cbz file to permanently delete from “${target.name}”.`}
      details={
        <>
          <p>
            {target.onlyFile
              ? "This is the series' only file, so Kavita drops the series on its next scan. This cannot be undone."
              : "The other files stay. This cannot be undone."}
          </p>
          {target.unlisted > 0 && (
            <p>
              {countOf(
                target.unlisted,
                "other .cbz file in this folder is",
                "other .cbz files in this folder are"
              )}{" "}
              left out {notListedReason(target.unlisted)}.
            </p>
          )}
          <div
            role="radiogroup"
            aria-label="File to delete"
            className="flex flex-col gap-1"
          >
            {files.map((entry) => (
              <label
                key={entry.path}
                className={cn(
                  "flex min-h-9 shrink-0 cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-xs text-foreground transition-colors max-lg:min-h-11 pointer-coarse:min-h-11",
                  entry === file
                    ? "border-danger bg-danger/10"
                    : "border-border-2 hover:border-danger/50"
                )}
              >
                <input
                  type="radio"
                  name="archive-to-delete"
                  className="shrink-0"
                  checked={entry === file}
                  disabled={remove.isPending}
                  onChange={() => setFile(entry)}
                />
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                  {entry.name}
                </span>
              </label>
            ))}
          </div>
        </>
      }
      confirmLabel="Delete file"
      confirmDisabled={file === null}
      danger
      pending={remove.isPending}
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose();
      }}
      onConfirm={() => {
        if (file !== null) remove.mutate(file);
      }}
    />
  );
}
