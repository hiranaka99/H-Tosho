import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../components/ui";
import {
  recordUsageNotice,
  saveUsageData,
  settings,
  type Settings,
} from "../../lib/api/settings";
import { queryKeys } from "../../lib/queryKeys";

export function UsageNotice() {
  const qc = useQueryClient();
  const { data, isFetchedAfterMount } = useQuery({
    queryKey: queryKeys.settings(),
    queryFn: settings,
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: (query) =>
      query.state.data?.showUsageNotice ? 60_000 : false,
  });
  const visible = isFetchedAfterMount && data?.showUsageNotice;
  const notice = useRef<HTMLElement>(null);

  // Prefetching, opening a background tab or restoring a scroll position
  // below the notice must not start a new install's reports.
  useEffect(() => {
    if (!visible || !notice.current) return undefined;
    let inView = false;
    const shown = () => {
      if (!inView || document.hidden) return;
      observer.disconnect();
      document.removeEventListener("visibilitychange", shown);
      // On failure reports stay paused and the next visit tries again.
      void recordUsageNotice("shown").catch(() => {});
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        inView = entry.intersectionRatio >= 0.5;
        shown();
      },
      { threshold: 0.5 }
    );
    observer.observe(notice.current);
    document.addEventListener("visibilitychange", shown);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", shown);
    };
  }, [visible]);

  const choice = useMutation({
    mutationFn: (action: "off" | "dismiss") =>
      action === "off" ? saveUsageData(false) : recordUsageNotice("dismiss"),
    onSuccess: async (_, action) => {
      await qc.cancelQueries({ queryKey: queryKeys.settings() });
      qc.setQueryData<Settings>(
        queryKeys.settings(),
        (current) =>
          current && {
            ...current,
            showUsageNotice: false,
            sendUsageData: action === "off" ? false : current.sendUsageData,
          }
      );
    },
  });

  if (!visible) return null;
  return (
    <section
      ref={notice}
      aria-labelledby="usage-notice-title"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/60 p-4 text-sm"
    >
      <div className="min-w-0 flex-[1_1_28rem]">
        <h2 id="usage-notice-title" className="font-semibold">
          Anonymous usage reports are on
        </h2>
        <p className="mt-1 max-w-[80ch] text-pretty text-muted">
          Once a day, H-Tosho sends its version, platform, sources and features
          in use, and approximate counts under a random ID. Reports never
          include titles, searches or API keys.{" "}
          <a
            href="https://github.com/hiranaka99/H-Tosho#anonymous-usage-data"
            target="_blank"
            rel="noreferrer"
            className="inline-block text-primary underline underline-offset-2"
          >
            Full list of fields
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </p>
        {choice.error && (
          <p role="alert" className="text-danger">
            {choice.error.message}
          </p>
        )}
      </div>
      <div className="flex gap-2">
        <Button
          variant="outline"
          disabled={choice.isPending}
          onClick={() => choice.mutate("off")}
        >
          Turn off
        </Button>
        <Button
          variant="ghost"
          disabled={choice.isPending}
          onClick={() => choice.mutate("dismiss")}
        >
          Dismiss
        </Button>
      </div>
    </section>
  );
}
