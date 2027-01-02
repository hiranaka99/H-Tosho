import * as React from "react";
import {
  queryOptions,
  skipToken,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ImageOff } from "lucide-react";
import { cbzImages, cbzPageUrl } from "../lib/api/cbz";
import { seriesPreviewQuery } from "../lib/libraryPrefetch";
import { QUERY_STALE_TIME, queryKeys } from "../lib/queryKeys";
import { fileBasename } from "../lib/utils";
import { Select, Spinner, EmptyState, ErrorState } from "./ui";
import { Dialog, DialogContent, DialogTitle } from "./dialog";

import { PagePreview } from "./PagePreview";

const EMPTY_PAGES: string[] = [];

function chapterImagesQuery(file: string | undefined) {
  return queryOptions({
    queryKey: queryKeys.cbzImages(file ?? null),
    queryFn: file ? ({ signal }) => cbzImages(file, { signal }) : skipToken,
    staleTime: QUERY_STALE_TIME.SHORT,
  });
}

/**
 * Page preview for a Kavita series: lists the series' .cbz archives as
 * chapters and serves individual pages from disk (positional CBZ reads),
 * with the same viewer controls as the Downloader's gallery preview.
 */
export function SeriesPreviewModal({
  seriesId,
  name,
  onClose,
}: {
  seriesId: number;
  name: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const files = useQuery(seriesPreviewQuery(seriesId));
  const [selectedChapter, setChapter] = React.useState(0);
  const chapter = files.data?.files[selectedChapter] ? selectedChapter : 0;
  const chapterFile = files.data?.files[chapter];
  const isFirstChapter = chapter === 0;
  const images = useQuery(
    chapterImagesQuery(isFirstChapter ? undefined : chapterFile)
  );
  const nextChapterFile = files.data?.files[chapter + 1];
  React.useEffect(() => {
    if (nextChapterFile)
      void queryClient.prefetchQuery(chapterImagesQuery(nextChapterFile));
  }, [nextChapterFile, queryClient]);

  const imagesList = isFirstChapter
    ? files.data?.firstImages
    : images.data?.images;
  const imagesFailed = isFirstChapter ? imagesList == null : images.isError;
  const pages = React.useMemo(
    () =>
      chapterFile && imagesList
        ? imagesList.map((image) => cbzPageUrl(chapterFile, image))
        : EMPTY_PAGES,
    [chapterFile, imagesList]
  );

  const body = files.isError ? (
    <ErrorState
      title="Could not load preview chapters"
      onRetry={() => void files.refetch()}
    />
  ) : files.isPending || !files.data ? (
    <div className="flex h-64 items-center justify-center">
      <Spinner className="h-6 w-6" />
    </div>
  ) : files.data.dir === null ? (
    <EmptyState
      icon={<ImageOff className="h-8 w-8" />}
      title="Cannot locate this series on this machine"
      description={files.data.reason ?? undefined}
    />
  ) : files.data.files.length === 0 ? (
    <EmptyState
      icon={<ImageOff className="h-8 w-8" />}
      title="No .cbz files"
      description="This series folder holds no archives to preview."
    />
  ) : (
    <div className="flex min-w-0 flex-col gap-3">
      {files.data.files.length > 1 && (
        <label className="flex items-center gap-2 text-xs text-muted">
          <span className="shrink-0">Chapter</span>
          <Select
            aria-label="Preview chapter"
            value={chapter}
            onChange={(event) => setChapter(Number(event.target.value))}
            className="min-w-0 flex-1 py-1 text-xs"
          >
            {files.data.files.map((f, i) => (
              <option key={f} value={i}>
                {fileBasename(f)}
              </option>
            ))}
          </Select>
        </label>
      )}
      {imagesFailed ? (
        <ErrorState
          title="Could not load archive pages"
          onRetry={() =>
            void (isFirstChapter ? files.refetch() : images.refetch())
          }
        />
      ) : !isFirstChapter && images.isPending ? (
        <div
          role="status"
          aria-label="Loading archive pages"
          className="flex h-64 items-center justify-center"
        >
          <Spinner className="h-6 w-6" />
        </div>
      ) : (
        <PagePreview
          key={chapterFile}
          pages={pages}
          name={name}
          memoryKey={`series:${seriesId}:${chapterFile}`}
        />
      )}
    </div>
  );

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent
        className="max-w-[min(98vw,1600px)]"
        aria-describedby={undefined}
      >
        <div className="flex max-h-[calc(100dvh-2rem)] min-w-0 flex-col gap-4 overflow-y-auto p-3 sm:p-5">
          <div className="shrink-0 pr-10">
            <DialogTitle>Preview · {name}</DialogTitle>
          </div>
          {body}
        </div>
      </DialogContent>
    </Dialog>
  );
}
