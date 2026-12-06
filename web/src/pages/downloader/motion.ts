import * as React from "react";

/** Above this many rows a FLIP pass costs more (a rect read per row) than the motion is worth. */
const MAX_FLIP_ROWS = 50;
/** A skipped pass re-reads its baseline once the tab panel's own entrance (130ms) is over. */
const BASELINE_DELAY_MS = 250;

export const DEFAULT_MOTION_SELECTOR =
  "[data-download-id], [data-gallery-motion-id], [data-gallery-shortlist-id]";

type Position = { x: number; y: number };

function motionId(row: HTMLElement): string {
  return row.dataset.galleryMotionId
    ? `gallery:${row.dataset.galleryMotionId}`
    : row.dataset.galleryShortlistId
      ? `shortlist:${row.dataset.galleryShortlistId}`
      : row.dataset.watchedSearchId
        ? `watch:${row.dataset.watchedSearchId}`
        : `task:${row.dataset.downloadId}`;
}

/** Every visible row's position in the container, or null when too many to animate. */
function measureRows(container: HTMLElement, selector: string) {
  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>(selector)
  ).filter((row) => !row.closest("[inert]"));
  if (candidates.length > MAX_FLIP_ROWS) return null;
  const origin = container.getBoundingClientRect();
  // Read every rectangle before any animation starts writing visual state.
  return candidates.flatMap((row) => {
    const bounds = row.getBoundingClientRect();
    // Hidden desktop/mobile shortlist copies never participate in motion.
    if (!bounds.width || !bounds.height) return [];
    return [
      {
        row,
        bounds,
        id: motionId(row),
        position: {
          x: bounds.left - origin.left,
          y: bounds.top - origin.top,
        },
      },
    ];
  });
}

/** Run `task` once the page is idle after a short delay; returns its cancel. */
function whenSettled(task: () => void): () => void {
  let idle: number | undefined;
  const timer = window.setTimeout(() => {
    if (typeof window.requestIdleCallback === "function")
      idle = window.requestIdleCallback(task, { timeout: 1000 });
    else task();
  }, BASELINE_DELAY_MS);
  return () => {
    window.clearTimeout(timer);
    if (idle !== undefined) window.cancelIdleCallback(idle);
  };
}

/**
 * FLIP rows matching `selector` inside the returned ref whenever `state`
 * changes. Changes that are not the user rearranging what they see skip the
 * layout pass entirely: the first render, a new `context` (another tab or
 * scope, which the tab panel animates on its own), and every change while
 * `streaming` (appended results) up to the one that ends it. The next
 * comparison point is then read once the page settles.
 */
export function useDownloaderTransitions(
  state: string,
  selector = DEFAULT_MOTION_SELECTOR,
  {
    context = "",
    streaming = false,
  }: { context?: string; streaming?: boolean } = {}
) {
  const ref = React.useRef<HTMLDivElement>(null);
  const previous = React.useRef<Map<string, Position> | null>(null);
  const lastContext = React.useRef<string | null>(null);
  const wasStreaming = React.useRef(false);
  React.useLayoutEffect(() => {
    const container = ref.current;
    const switched = lastContext.current !== context;
    const settling = wasStreaming.current;
    lastContext.current = context;
    wasStreaming.current = streaming;
    if (!container) return undefined;
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (preference.matches || document.hidden) {
      previous.current = null;
      return undefined;
    }
    if (switched || streaming || settling) {
      previous.current = null;
      if (streaming) return undefined;
      return whenSettled(() => {
        const rows = measureRows(container, selector);
        previous.current = rows
          ? new Map(rows.map(({ id, position }) => [id, position]))
          : null;
      });
    }
    const rows = measureRows(container, selector);
    if (!rows) {
      previous.current = null;
      return undefined;
    }
    const positions = new Map<string, Position>();
    const animations: Animation[] = [];
    rows.forEach(({ row, bounds, id, position }) => {
      positions.set(id, position);
      if (
        !previous.current ||
        bounds.bottom < 0 ||
        bounds.top > window.innerHeight ||
        typeof row.animate !== "function"
      )
        return;
      const old = previous.current.get(id);
      const dx = old ? old.x - position.x : 0;
      const dy = old ? old.y - position.y : 6;
      if (old && Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      const nearby =
        old &&
        Math.abs(dx) < bounds.width * 2 &&
        Math.abs(dy) < bounds.height * 2;
      animations.push(
        row.animate(
          nearby
            ? [
                { transform: `translate(${dx}px, ${dy}px)` },
                { transform: "none" },
              ]
            : // Compositor-only slide-in from the left (was an animated clip-path wipe).
              id.startsWith("shortlist:")
              ? [
                  { opacity: 0.5, transform: "translateX(-12px)" },
                  { opacity: 1, transform: "none" },
                ]
              : [{ opacity: 0.65 }, { opacity: 1 }],
          {
            duration: nearby ? 240 : 180,
            easing: "cubic-bezier(0.16, 1, 0.3, 1)",
          }
        )
      );
    });
    previous.current = positions;
    // Nothing moved: no listeners to attach or detach.
    if (!animations.length) return undefined;
    const cancel = () => animations.forEach((animation) => animation.cancel());
    const onPreferenceChange = () => {
      if (preference.matches) cancel();
    };
    const onVisibilityChange = () => {
      if (document.hidden) cancel();
    };
    let attached = true;
    const detach = () => {
      if (!attached) return;
      attached = false;
      preference.removeEventListener("change", onPreferenceChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    preference.addEventListener("change", onPreferenceChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    // Once every animation settles (finished or cancelled) the listeners have nothing left to stop.
    void Promise.allSettled(
      animations.map((animation) => animation.finished)
    ).then(detach);
    return () => {
      cancel();
      detach();
    };
  }, [state, selector, context, streaming]);
  return ref;
}

/** Format an ISO 8601 date string for display, or undefined when absent/invalid. */
