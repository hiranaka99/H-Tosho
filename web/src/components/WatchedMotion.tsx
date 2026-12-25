import * as React from "react";

/** Retain content through the closing animation, then release lazy subtrees. */
export function WatchedReveal({
  open,
  id,
  children,
  className,
  lazy = false,
}: {
  open: boolean;
  id: string;
  children: React.ReactNode | (() => React.ReactNode);
  className?: string;
  lazy?: boolean;
}) {
  const [clipping, setClipping] = React.useState(true);
  const [mounted, setMounted] = React.useState(!lazy || open);
  // Opening or closing clips the panel again; opening also mounts its content.
  const [shownOpen, setShownOpen] = React.useState(open);
  if (open !== shownOpen) {
    setShownOpen(open);
    setClipping(true);
    if (open) setMounted(true);
  }
  React.useLayoutEffect(() => {
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;
    if (!open) {
      if (!lazy) return undefined;
      const timer = window.setTimeout(
        () => setMounted(false),
        reduced ? 0 : 220
      );
      return () => window.clearTimeout(timer);
    }
    // Release clipping after expansion so autocomplete can extend past the panel.
    const duration = reduced ? 0 : 260;
    const timer = window.setTimeout(() => setClipping(false), duration);
    return () => window.clearTimeout(timer);
  }, [open, lazy]);
  return (
    <div
      id={id}
      className="watched-reveal"
      data-open={open}
      data-clipping={!open || clipping}
      aria-hidden={!open}
      inert={!open}
      onTransitionEnd={(event) => {
        if (
          event.target !== event.currentTarget ||
          event.propertyName !== "grid-template-rows"
        )
          return;
        if (open) setClipping(false);
        else if (lazy) setMounted(false);
      }}
    >
      <div className="watched-reveal-inner">
        <div className={className}>
          {(open || mounted) &&
            (typeof children === "function" ? children() : children)}
        </div>
      </div>
    </div>
  );
}
