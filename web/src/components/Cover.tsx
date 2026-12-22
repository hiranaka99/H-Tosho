import * as React from "react";
import { cn } from "../lib/utils";

export const Cover = React.memo(function Cover({
  url,
  title,
  className,
  priority = false,
}: {
  url?: string | null;
  title: string;
  className?: string;
  priority?: boolean;
}) {
  // Remember which URL failed, so a new cover gets its own chance to load.
  const [failedUrl, setFailedUrl] = React.useState<string | null>(null);
  const size = className ?? "h-40 w-full";
  if (!url || failedUrl === url) {
    // No preview is a quiet absence, not an error: the title's initial stands in for the cover.
    const initial = Array.from(title.trim())[0]?.toLocaleUpperCase() ?? "";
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
  return (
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
});
