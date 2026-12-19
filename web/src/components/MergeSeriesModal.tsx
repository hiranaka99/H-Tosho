import * as React from "react";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Combine, FolderInput } from "lucide-react";
import { cbzRoots, cbzSeriesFiles } from "../lib/api/cbz";
import { enqueue } from "../lib/api/jobs";
import type { SeriesRow } from "../lib/api/libraries";
import { Button, Input, Label, Spinner, EmptyState } from "./ui";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "./dialog";
import { toast } from "../lib/toast";
import { folderNameFrom, mergeSeriesNameError } from "../lib/mergeNames";
import { useMergeProtectionReview } from "./MergeProtectionReview";
import { queryKeys } from "../lib/queryKeys";

interface MergeSeriesModalProps {
  /** The selected Kavita series (two or more) whose files will be merged. */
  selected: SeriesRow[];
  onClose: () => void;
}

/** One .cbz collected from the selected series, with an editable chapter number. */
interface MergeFile {
  path: string;
  name: string;
  /** Name of the series this file currently belongs to (display only). */
  fromSeries: string;
  /** Chapter number written to ComicInfo.Number on merge ('' = leave as-is). */
  chapter: string;
}

/** Per-series resolution result shown in the dialog. */
interface SeriesFiles {
  series: SeriesRow;
  files: string[];
  chapterNumbers: Record<string, string>;
  reason: string | null;
}

export function MergeSeriesModal({ selected, onClose }: MergeSeriesModalProps) {
  const qc = useQueryClient();
  const [seriesName, setSeriesName] = React.useState(selected[0]?.name ?? "");
  const [targetOverride, setTargetOverride] = React.useState("");
  const [chapterOverrides, setChapterOverrides] = React.useState<
    Record<string, string>
  >({});

  const roots = useQuery({
    queryKey: queryKeys.cbzRoots(),
    queryFn: cbzRoots,
  });
  // Share chapter metadata with the ComicInfo editor.
  const perSeries = useQueries({
    queries: selected.map((s) => ({
      queryKey: queryKeys.cbzSeriesFiles(s.id),
      queryFn: ({ signal }) => cbzSeriesFiles(s.id, { signal }),
      retry: false,
    })),
    combine: (results) => ({
      isReading: results.some((r) => r.isPending || r.fetchStatus !== "idle"),
      data: results.map((r, i): SeriesFiles => {
        const s = selected[i];
        if (r.isSuccess)
          return {
            series: s,
            files: r.data.files,
            chapterNumbers: r.data.chapterNumbers ?? {},
            reason: r.data.reason,
          };
        return {
          series: s,
          files: [],
          chapterNumbers: {},
          reason:
            r.error &&
            (r.error instanceof Error ? r.error.message : String(r.error)),
        };
      }),
    }),
  });

  // Cached results can still be refetching. Publish sources together, with
  // chapter defaults from the latest listing and edits keyed by archive path.
  const [mergedData, setMergedData] = React.useState<typeof perSeries.data>();
  if (!perSeries.isReading && perSeries.data !== mergedData)
    setMergedData(perSeries.data);
  const defaultFiles = React.useMemo(() => {
    const seen = new Set<string>();
    const list: MergeFile[] = [];
    for (const entry of mergedData ?? []) {
      for (const f of entry.files) {
        if (seen.has(f)) continue;
        seen.add(f);
        list.push({
          path: f,
          name: f.split(/[\\/]/).pop() ?? f,
          fromSeries: entry.series.name,
          chapter: entry.chapterNumbers[f] ?? "",
        });
      }
    }
    return list;
  }, [mergedData]);
  const files = React.useMemo(
    () =>
      defaultFiles.map((file) => {
        const chapter = chapterOverrides[file.path];
        return chapter === undefined ? file : { ...file, chapter };
      }),
    [defaultFiles, chapterOverrides]
  );

  // Default target = the download directory (first root) + the merged series name.
  const defaultTarget = React.useMemo(() => {
    const root = roots.data?.roots[0];
    const folder = folderNameFrom(seriesName);
    if (!root || !folder) return "";
    const sep = root.includes("\\") ? "\\" : "/";
    return `${root}${sep}${folder}`;
  }, [roots.data, seriesName]);

  const targetDir = targetOverride.trim() || defaultTarget;

  const nameError = mergeSeriesNameError(seriesName);
  const canReview = !nameError && !!targetDir && files.length > 0;
  const draftKey = React.useMemo(() => JSON.stringify(files), [files]);
  const protection = useMergeProtectionReview(
    {
      sourceSeriesIds: selected.map((series) => series.id),
      sourceFiles: files.map((file) => file.path),
      targetDir,
      seriesName: seriesName.trim(),
    },
    canReview,
    draftKey
  );

  const save = useMutation({
    mutationFn: async () => {
      await protection.ensureCurrent();
      const chapters: Record<string, string> = {};
      for (const f of files)
        if (f.chapter.trim()) chapters[f.path] = f.chapter.trim();
      return enqueue("merge-series", {
        sourceFiles: files.map((f) => f.path),
        sourceSeriesIds: selected.map((series) => series.id),
        targetDir,
        seriesName: seriesName.trim(),
        chapters,
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast({
        tone: "success",
        title: "Merge queued",
        description: `${files.length} file(s) → ${targetDir}`,
      });
      onClose();
    },
    onError: (e) =>
      toast({
        tone: "danger",
        title: "Could not queue merge",
        description: e instanceof Error ? e.message : String(e),
      }),
  });

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !save.isPending) onClose();
      }}
    >
      <DialogContent
        className="max-w-2xl"
        onEscapeKeyDown={(event) => {
          if (save.isPending) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (save.isPending) event.preventDefault();
        }}
      >
        <div className="flex max-h-[85vh] flex-col gap-4 overflow-y-auto p-5">
          <div className="flex items-start gap-2 pr-10">
            <Combine className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
            <div>
              <DialogTitle>Merge series</DialogTitle>
              <DialogDescription>
                Move the selected archives into one Kavita series folder.
              </DialogDescription>
            </div>
          </div>

          {/* Series name + target folder */}
          <div className="flex flex-col gap-3 rounded-lg border border-border-2 bg-surface-2 p-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="merge-name">Merged series name</Label>
              <Input
                id="merge-name"
                value={seriesName}
                onChange={(e) => setSeriesName(e.target.value)}
                placeholder="e.g. A Fifth of Romance"
                disabled={save.isPending}
                aria-invalid={!!nameError}
                aria-describedby={`merge-name-help${nameError ? " merge-name-error" : ""}`}
              />
              <p id="merge-name-help" className="text-xs text-muted">
                All chapters use this series name in Kavita when the merge runs.
              </p>
              {nameError && (
                <p
                  id="merge-name-error"
                  role="alert"
                  className="text-xs text-danger"
                >
                  {nameError}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="merge-target">Target folder</Label>
              <Input
                id="merge-target"
                value={targetOverride}
                onChange={(e) => setTargetOverride(e.target.value)}
                placeholder={defaultTarget || "Enter a target folder"}
                disabled={save.isPending}
                aria-describedby="merge-target-help"
              />
              <p id="merge-target-help" className="text-xs text-muted">
                All archives move here. Leave blank to use a folder based on the
                series name, or choose a different folder.
              </p>
            </div>
          </div>

          {/* File list with chapter numbers */}
          <div className="flex flex-col gap-2 rounded-lg border border-border-2 bg-surface-2 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted">
                Files to merge
              </span>
              {mergedData && (
                <span className="text-xs text-muted">
                  {files.length} file{files.length === 1 ? "" : "s"}
                </span>
              )}
            </div>

            {!mergedData ? (
              <div className="flex items-center gap-2 py-4 text-sm text-muted">
                <Spinner /> Collecting files…
              </div>
            ) : files.length === 0 ? (
              <EmptyState
                icon={<FolderInput className="h-8 w-8" />}
                title="No .cbz files found"
                description={
                  perSeries.data?.find((e) => e.reason)?.reason ??
                  "The selected series have no archives on this machine."
                }
              />
            ) : (
              <div className="flex max-h-64 flex-col gap-1 overflow-y-auto pr-1">
                {files.map((f) => (
                  <div
                    key={f.path}
                    className="grid grid-cols-[minmax(0,1fr)_5rem] items-center gap-2 rounded-md border border-border-2 bg-surface px-2 py-1.5 sm:grid-cols-[minmax(0,1fr)_8rem_5rem]"
                  >
                    <span
                      className="min-w-0 truncate text-xs"
                      title={`${f.path}\n(from ${f.fromSeries})`}
                    >
                      {f.name}
                    </span>
                    <span
                      className="hidden truncate text-xs text-muted sm:block"
                      title={f.fromSeries}
                    >
                      {f.fromSeries}
                    </span>
                    <Input
                      value={f.chapter}
                      onChange={(e) => {
                        const chapter = e.target.value;
                        setChapterOverrides((previous) => ({
                          ...previous,
                          [f.path]: chapter,
                        }));
                      }}
                      placeholder="Ch #"
                      inputMode="decimal"
                      disabled={save.isPending}
                      className="h-8 w-full px-2 text-xs"
                      aria-label={`Chapter number for ${f.name}`}
                    />
                  </div>
                ))}
              </div>
            )}

            {perSeries.data
              ?.filter((e) => e.reason)
              .map((e) => (
                <p key={e.series.id} className="text-xs text-warning">
                  {e.series.name}: {e.reason}
                </p>
              ))}
          </div>
          {protection.review}

          <div className="flex flex-col gap-3 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="min-w-0 flex-1 text-sm text-muted">
              {nameError ? (
                "Enter a name for the merged series."
              ) : (
                <>
                  Merged series:{" "}
                  <span className="break-words font-medium text-foreground">
                    {seriesName.trim()}
                  </span>
                </>
              )}
            </p>
            <div className="flex shrink-0 justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={save.isPending}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={() => save.mutate()}
                disabled={
                  perSeries.isReading || !protection.ready || save.isPending
                }
              >
                {save.isPending ? (
                  <Spinner />
                ) : (
                  <Combine className="h-3.5 w-3.5" />
                )}{" "}
                Queue merge
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
