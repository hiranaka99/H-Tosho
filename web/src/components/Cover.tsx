import * as React from "react";
import { cn } from "../lib/utils";

export const Cover = React.memo(function Cover({
  url,
  title,
  className,
  priority = false,
  fallback,
  onZoom,
}: {
  url?: string | null;
  title: string;
  className?: string;
  priority?: boolean;
  /** Shown instead of the title's initial when there is no cover to load. */
  fallback?: React.ReactNode;
  /** Makes a loaded cover a button that enlarges it. */
  onZoom?: (src: string, alt: string) => void;
}) {
  // Remember which URL failed, so a new cover gets its own chance to load.
  const [failedUrl, setFailedUrl] = React.useState<string | null>(null);
  const size = className ?? "h-40 w-full";
  if (!url || failedUrl === url) {
    if (fallback !== undefined)
      return (
        <div
          className={cn(
            "flex items-center justify-center bg-surface-2 px-1 text-center text-xs text-muted",
            size
          )}
        >
          {fallback}
        </div>
      );
    // No preview is a quiet absence, not an error: the title's initial stands in for the cover.
    // Skip leading brackets so "[Circle (Artist)] Title" shows a letter, not "[".
    const name = title.trim();
    const initial = (
      Array.from(name.replace(/^[^\p{L}\p{N}]+/u, ""))[0] ??
      Array.from(name)[0] ??
      ""
    ).toLocaleUpperCase();
    return (
      <div
        aria-hidden="true"
        className={cn(
          "@container flex select-none items-center justify-center bg-surface-2 text-primary/25",
          size
        )}
      >
        <span className="text-[clamp(0.75rem,38cqi,5rem)] font-semibold leading-none">
          {initial}
        </span>
      </div>
    );
  }
  const image = (
    <img
      src={url}
      alt={title}
      referrerPolicy="no-referrer"
      loading={priority ? "eager" : "lazy"}
      decoding="async"
      fetchPriority={priority ? "high" : undefined}
      onError={() => setFailedUrl(url)}
      className={cn("object-cover", size)}
    />
  );
  if (!onZoom) return image;
  return (
    <button
      type="button"
      aria-label={`Enlarge ${title}`}
      onClick={() => onZoom(url, title)}
      className="shrink-0 cursor-zoom-in rounded transition-opacity hover:opacity-90"
    >
      {image}
    </button>
  );
});
