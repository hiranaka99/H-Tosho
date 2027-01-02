import * as React from "react";
import { usePendingSet } from "../../lib/usePendingSet";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import type { DoujinSearchResult } from "../../lib/api/doujin";
import { duplicateCheckOf, type DuplicateCheck } from "../../lib/api/downloads";
import { downloaderSettings } from "../../lib/api/settings";
import { QUERY_STALE_TIME, queryKeys } from "../../lib/queryKeys";
import { useDownloadActions } from "../../lib/DownloadsContext";
import { useDuplicateReview } from "../../components/DuplicateReview";
import { downloadErrorHelp } from "../../lib/downloadErrors";
import { toast } from "../../lib/toast";
import { DOWNLOADER_SETTINGS_URL, type DownloadSetup } from "./state";
import { errorMessage } from "../../lib/utils";

function showEnqueueError(error: unknown) {
  const message = errorMessage(error);
  if (message === "already-downloaded")
    toast({
      tone: "info",
      title: "Already downloaded",
      description:
        "Open Downloads and choose Download again to get another copy.",
    });
  else if (message !== "already-queued")
    toast({
      tone: "danger",
      title: "Could not start download",
      description: downloadErrorHelp(message).message,
    });
}

/** The same setup, duplicate review and queue workflow on Home and Downloader. */
export function useGalleryDownload(enabled = true) {
  const navigate = useNavigate();
  const { startDownload } = useDownloadActions();
  const {
    checkDuplicates,
    reviewCheck,
    dialog: duplicateDialog,
  } = useDuplicateReview();
  const settings = useQuery({
    enabled,
    queryKey: queryKeys.downloaderSettings(),
    queryFn: downloaderSettings,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const {
    isError: settingsFailed,
    data: settingsData,
    refetch: refetchSettings,
  } = settings;
  // Stable between renders so memoized consumers (selection bar destination) can skip work.
  const setup = React.useMemo<DownloadSetup>(
    () => ({
      status: settingsFailed
        ? "error"
        : !settingsData
          ? "loading"
          : settingsData.downloadDirectory.trim()
            ? "ready"
            : "missing",
      directory: settingsData?.downloadDirectory,
      format: settingsData?.format,
      onRetry: () => {
        void refetchSettings();
      },
    }),
    [settingsFailed, settingsData, refetchSettings]
  );
  const status = setup.status;
  const ensureDownloadReady = React.useCallback(() => {
    if (status === "ready") return true;
    if (status === "missing") void navigate(DOWNLOADER_SETTINGS_URL);
    else
      toast({
        tone: "info",
        title:
          status === "loading"
            ? "Checking download settings"
            : "Download settings unavailable",
        description: "Retry the settings check before starting a download.",
      });
    return false;
  }, [status, navigate]);
  const [pendingKeys, markPending, isPending] = usePendingSet<string>();
  const doStartDownload = React.useCallback(
    async (
      item: DoujinSearchResult,
      approved?: ReadonlySet<string>,
      reviewDuplicate = reviewCheck
    ) => {
      const key = `${item.source}:${item.galleryId}`;
      if (isPending(key) || !ensureDownloadReady()) return;
      markPending(key, true);
      try {
        const input = {
          source: item.source,
          galleryId: item.galleryId,
          url: item.url,
          title: item.title,
          allowDuplicate: approved?.has(key),
        };
        try {
          await startDownload(input);
        } catch (error) {
          const duplicates = duplicateCheckOf(error);
          if (!duplicates) throw error;
          const approval = await reviewDuplicate(duplicates);
          if (approval?.has(key))
            await startDownload({ ...input, allowDuplicate: true });
        }
      } catch (error) {
        showEnqueueError(error);
      } finally {
        markPending(key, false);
      }
    },
    [startDownload, ensureDownloadReady, reviewCheck, markPending, isPending]
  );
  const startOne = React.useCallback(
    (item: DoujinSearchResult) => void doStartDownload(item),
    [doStartDownload]
  );
  const downloadingEach = React.useRef(false);
  const downloadEach = React.useCallback(
    async (items: DoujinSearchResult[]) => {
      if (!items.length || downloadingEach.current || !ensureDownloadReady())
        return false;
      downloadingEach.current = true;
      try {
        const approved = await checkDuplicates(items);
        if (approved === null) return false;

        // A new match can appear after preflight. Review those refusals in order.
        let lastReview: Promise<Set<string> | null> = Promise.resolve(approved);
        const reviewLateDuplicate = (check: DuplicateCheck) => {
          lastReview = lastReview.then((previous) =>
            previous === null ? null : reviewCheck(check)
          );
          return lastReview;
        };
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(4, items.length) }, async () => {
            while (next < items.length) {
              const item = items[next++];
              await doStartDownload(item, approved, reviewLateDuplicate);
            }
          })
        );
        return true;
      } catch (error) {
        showEnqueueError(error);
        return false;
      } finally {
        downloadingEach.current = false;
      }
    },
    [checkDuplicates, doStartDownload, ensureDownloadReady, reviewCheck]
  );
  return {
    setup,
    ensureDownloadReady,
    checkDuplicates,
    duplicateDialog,
    pendingKeys,
    startOne,
    downloadEach,
  };
}
