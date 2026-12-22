import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import type { DoujinSearchResult } from "../../lib/api/doujin";
import { duplicateCheckOf, type DuplicateCheck } from "../../lib/api/downloads";
import { downloaderSettings } from "../../lib/api/settings";
import { QUERY_STALE_TIME } from "../../lib/queryKeys";
import { useDownloadActions } from "../../lib/DownloadsContext";
import { useDuplicateReview } from "../../components/DuplicateReview";
import { downloadErrorHelp } from "../../lib/downloadErrors";
import { toast } from "../../lib/toast";
import { DOWNLOADER_SETTINGS_URL, type DownloadSetup } from "./state";

function showEnqueueError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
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
    queryKey: ["downloader-settings"],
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
  const [pendingKeys, setPendingKeys] = React.useState<ReadonlySet<string>>(
    new Set()
  );
  const inFlight = React.useRef(new Set<string>());
  const doStartDownload = React.useCallback(
    async (
      item: DoujinSearchResult,
      approved?: ReadonlySet<string>,
      reviewDuplicate = reviewCheck
    ) => {
      const key = `${item.source}:${item.galleryId}`;
      if (inFlight.current.has(key) || !ensureDownloadReady()) return;
      inFlight.current.add(key);
      setPendingKeys((current) => new Set(current).add(key));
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
        inFlight.current.delete(key);
        setPendingKeys(
          (current) => new Set([...current].filter((value) => value !== key))
        );
      }
    },
    [startDownload, ensureDownloadReady, reviewCheck]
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
    doStartDownload,
    downloadEach,
  };
}
