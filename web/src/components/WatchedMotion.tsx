import * as React from "react";

/** Mount content while open, and keep it through the closing animation. */
export function WatchedReveal({
  open,
  id,
  children,
}: {
  open: boolean;
  id: string;
  children: () => React.ReactNode;
}) {
  const [clipping, setClipping] = React.useState(true);
  const [mounted, setMounted] = React.useState(open);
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
    // Release clipping after expansion so autocomplete can extend past the panel.
    const timer = window.setTimeout(
      () => (open ? setClipping(false) : setMounted(false)),
      reduced ? 0 : open ? 260 : 220
    );
    return () => window.clearTimeout(timer);
  }, [open]);
  return (
    <div
      id={id}
      className="watched-reveal"
      data-open={open}
      data-clipping={!open || clipping}
      aria-hidden={!open}
      inert={!open}
    >
      <div className="watched-reveal-inner">
        {(open || mounted) && children()}
      </div>
    </div>
  );
}
