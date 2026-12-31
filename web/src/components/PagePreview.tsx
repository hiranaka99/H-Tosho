import * as Slider from "@radix-ui/react-slider";
import { Hint, HintProvider } from "./tooltip";
import { ButtonGroup } from "./button-group";
import * as React from "react";
import {
  ChevronLeft,
  ChevronRight,
  ImageOff,
  MoveHorizontal,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { Button, Select, Spinner } from "./ui";
import { cn } from "../lib/utils";
import { usePagePreviewFrame, type DecodedPage } from "./usePagePreviewFrame";

type Fit = "page" | "width";
const ZOOM_STEPS = [1, 1.5, 2, 3, 4] as const;
/** Keys the reader never steals from fields, radios, or modified shortcuts. */
const KEY_EXEMPT =
  'input, select, textarea, [contenteditable], [role="radio"], [role="slider"], [role="listbox"]';

/** Last page viewed per gallery or chapter, until the app reloads. */
const pageMemory = new Map<string, number>();
/** Last fit mode, so a reader who prefers fit-width keeps it from gallery to gallery. */
let preferredFit: Fit = "page";

function PageSlider({
  page,
  count,
  showPage,
}: {
  page: number;
  count: number;
  showPage: (index: number) => void;
}) {
  const [draft, setDraft] = React.useState<number | null>(null);
  const cancelled = React.useRef(false);
  const value = draft ?? page + 1;
  const label = "Page " + value + " of " + count;
  return (
    <div className="relative w-full px-1">
      {draft !== null && (
        <span
          aria-hidden
          className="absolute bottom-full left-1/2 -translate-x-1/2 rounded-md bg-foreground px-2 py-1 text-xs tabular-nums text-background"
        >
          {label}
        </span>
      )}
      <Slider.Root
        min={1}
        max={count}
        step={1}
        value={[value]}
        onValueChange={([next]) => setDraft(next)}
        onPointerDown={() => {
          cancelled.current = false;
        }}
        onKeyDown={() => {
          cancelled.current = false;
        }}
        onPointerCancel={() => {
          cancelled.current = true;
          setDraft(null);
        }}
        onPointerUp={() => setDraft(null)}
        onValueCommit={([next]) => {
          setDraft(null);
          if (!cancelled.current) showPage(next - 1);
        }}
        className="relative flex h-6 w-full touch-pan-y select-none items-center pointer-coarse:h-11 max-lg:h-11"
      >
        <Slider.Track className="relative h-1.5 grow rounded-full bg-border">
          <Slider.Range className="absolute h-full rounded-full bg-primary" />
        </Slider.Track>
        <Slider.Thumb
          aria-label="Go to page"
          aria-valuetext={label}
          className="block size-4 rounded-full border-2 border-primary bg-surface shadow-sm"
        />
      </Slider.Root>
    </div>
  );
}
export interface PagePreviewHandle {
  /** Drop back to the unzoomed view. Returns false when there was nothing to reset. */
  resetZoom: () => boolean;
  focus: () => void;
}

/**
 * Shared page reader for remote galleries and local archives. Key by resource to
 * reset paging. Inside a dialog it listens for page keys on the whole dialog, so
 * paging works wherever focus sits (except fields and radios).
 */
export const PagePreview = React.memo(function PagePreview({
  pages,
  fallbacks,
  name,
  memoryKey,
  sourceLabel,
  failureNote,
  paced,
  ref,
}: {
  pages: readonly string[];
  fallbacks?: readonly (string | null)[];
  name: string;
  /** Remember the current page under this key for the session. */
  memoryKey?: string;
  /** Where pages come from, named in the failed-page message. */
  sourceLabel?: string;
  /** Extra reassurance under a failed page. */
  failureNote?: string;
  /** The source spaces its requests out (see `usePagePreviewFrame`). */
  paced?: boolean;
  ref?: React.Ref<PagePreviewHandle>;
}) {
  const lastPage = Math.max(0, pages.length - 1);
  const [page, setPage] = React.useState(() =>
    memoryKey ? (pageMemory.get(memoryKey) ?? 0) : 0
  );
  const currentPage = Math.min(page, lastPage);
  const { frame, displayedPage, failed, pending, showLoading, retry } =
    usePagePreviewFrame(pages, fallbacks, currentPage, paced);
  const [fit, setFitState] = React.useState<Fit>(preferredFit);
  const [zoomIndex, setZoomIndex] = React.useState(0);
  const [viewport, setViewport] = React.useState<{
    w: number;
    h: number;
  } | null>(null);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const stageRef = React.useRef<HTMLDivElement>(null);
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const imageRef = React.useRef<HTMLImageElement>(null);
  const wheelAnchor = React.useRef<{
    x: number;
    y: number;
    fractionX: number;
    fractionY: number;
  } | null>(null);
  const drag = React.useRef<{
    id: number;
    x: number;
    y: number;
    left: number;
    top: number;
  } | null>(null);
  const [dragging, setDragging] = React.useState(false);

  const hasSource = Boolean(pages[currentPage]);
  const zoom = ZOOM_STEPS[zoomIndex];
  const scrollable = fit === "width" || zoom > 1;
  const options = React.useMemo(
    () =>
      Array.from({ length: pages.length }, (_, index) => (
        <option key={index} value={index}>
          {index + 1}
        </option>
      )),
    [pages.length]
  );

  const showPage = React.useCallback(
    (index: number) => setPage(Math.max(0, Math.min(index, lastPage))),
    [lastPage]
  );
  const turnPage = React.useCallback(
    (delta: number) =>
      setPage((index) =>
        Math.max(0, Math.min(Math.min(index, lastPage) + delta, lastPage))
      ),
    [lastPage]
  );
  const setFit = (next: Fit) => {
    preferredFit = next;
    setFitState(next);
  };
  const stepZoom = React.useCallback(
    (delta: number) =>
      setZoomIndex((i) =>
        Math.max(0, Math.min(ZOOM_STEPS.length - 1, i + delta))
      ),
    []
  );

  React.useImperativeHandle(
    ref,
    () => ({
      resetZoom: () => {
        if (zoomIndex === 0) return false;
        setZoomIndex(0);
        return true;
      },
      focus: () => rootRef.current?.focus({ preventScroll: true }),
    }),
    [zoomIndex]
  );

  React.useEffect(() => {
    if (memoryKey) pageMemory.set(memoryKey, currentPage);
  }, [memoryKey, currentPage]);

  // Measure the visible stage so fit-width and zoom can size the image in pixels.
  React.useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const measure = () =>
      setViewport((v) =>
        v && v.w === el.clientWidth && v.h === el.clientHeight
          ? v
          : { w: el.clientWidth, h: el.clientHeight }
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasSource, failed]);

  const size =
    frame && viewport && viewport.w > 0 && viewport.h > 0
      ? (() => {
          const base =
            fit === "width"
              ? viewport.w / frame.w
              : Math.min(viewport.w / frame.w, viewport.h / frame.h);
          return {
            width: Math.round(frame.w * base * zoom),
            height: Math.round(frame.h * base * zoom),
          };
        })()
      : null;

  // A new page starts at its top-left corner.
  React.useLayoutEffect(() => {
    viewportRef.current?.scrollTo({ top: 0, left: 0 });
  }, [frame]);

  // The page-turn buttons cover the image, so hit-test the image from the stage.
  React.useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || !event.deltaY) return;
      const rect = imageRef.current?.getBoundingClientRect();
      const { clientX: x, clientY: y } = event;
      if (
        !rect ||
        x < rect.left ||
        x >= rect.right ||
        y < rect.top ||
        y >= rect.bottom
      )
        return;

      event.preventDefault();
      const delta = event.deltaY < 0 ? 1 : -1;
      if (zoomIndex + delta < 0 || zoomIndex + delta >= ZOOM_STEPS.length)
        return;
      wheelAnchor.current = {
        x,
        y,
        fractionX: (x - rect.left) / rect.width,
        fractionY: (y - rect.top) / rect.height,
      };
      stepZoom(delta);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [stepZoom, zoomIndex]);

  // Keep the point under the wheel cursor, or the centre for keys and buttons.
  const lastSize = React.useRef<{
    frame: DecodedPage;
    fit: Fit;
    width: number;
  } | null>(null);
  const sizeWidth = size?.width;
  React.useLayoutEffect(() => {
    const el = viewportRef.current;
    const prev = lastSize.current;
    const anchor = wheelAnchor.current;
    wheelAnchor.current = null;
    lastSize.current =
      frame && sizeWidth !== undefined
        ? { frame, fit, width: sizeWidth }
        : null;
    if (!el || sizeWidth === undefined || !prev || prev.frame !== frame) return;
    if (prev.fit !== fit) {
      el.scrollTo({ top: 0, left: 0 });
      return;
    }
    if (prev.width === sizeWidth) return;
    if (anchor && imageRef.current) {
      const rect = imageRef.current.getBoundingClientRect();
      el.scrollLeft += rect.left + rect.width * anchor.fractionX - anchor.x;
      el.scrollTop += rect.top + rect.height * anchor.fractionY - anchor.y;
      return;
    }
    const ratio = sizeWidth / prev.width;
    el.scrollLeft =
      (el.scrollLeft + el.clientWidth / 2) * ratio - el.clientWidth / 2;
    el.scrollTop =
      (el.scrollTop + el.clientHeight / 2) * ratio - el.clientHeight / 2;
  }, [frame, fit, sizeWidth]);

  // Page keys work anywhere in the surrounding dialog, not only on the stage.
  React.useEffect(() => {
    const root = rootRef.current;
    if (!root || pages.length === 0) return undefined;
    const scope: HTMLElement = root.closest('[role="dialog"]') ?? root;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return;
      if (event.target instanceof Element && event.target.closest(KEY_EXEMPT))
        return;
      const actions: Record<string, () => void> = {
        ArrowLeft: () => turnPage(-1),
        ArrowRight: () => turnPage(1),
        Home: () => showPage(0),
        End: () => showPage(lastPage),
        "+": () => stepZoom(1),
        "=": () => stepZoom(1),
        "-": () => stepZoom(-1),
        "0": () => setZoomIndex(0),
      };
      const action = actions[event.key];
      if (!action) return;
      event.preventDefault();
      action();
    };
    scope.addEventListener("keydown", onKey);
    return () => scope.removeEventListener("keydown", onKey);
  }, [pages.length, lastPage, showPage, turnPage, stepZoom]);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const el = viewportRef.current;
    if (
      !scrollable ||
      !el ||
      event.pointerType !== "mouse" ||
      event.button !== 0
    )
      return;
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: el.scrollLeft,
      top: el.scrollTop,
    };
    el.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const el = viewportRef.current;
    const d = drag.current;
    if (!el || !d || d.id !== event.pointerId) return;
    el.scrollLeft = d.left - (event.clientX - d.x);
    el.scrollTop = d.top - (event.clientY - d.y);
  };
  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  };

  const pageLabel = `Page ${currentPage + 1}`;
  return (
    <div
      ref={rootRef}
      className="flex min-h-0 shrink-0 flex-col gap-2 rounded-lg"
      tabIndex={-1}
      data-page-preview=""
      role="group"
      aria-label={`Page preview for ${name}`}
    >
      <div
        ref={stageRef}
        className="relative h-[min(46dvh,30rem)] shrink-0 overflow-hidden rounded-lg border border-border bg-reader-stage text-reader-ink sm:h-[min(72dvh,54rem)] lg:h-[min(calc(100dvh-17rem),72rem)]"
        aria-busy={pending}
      >
        {!hasSource ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-reader-ink-muted">
            <ImageOff className="h-8 w-8" />
            No image pages found.
          </div>
        ) : failed ? (
          <div
            role="alert"
            className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
          >
            <ImageOff className="h-8 w-8 text-reader-ink-muted" />
            <div className="max-w-xs space-y-1">
              <p className="text-sm font-medium">
                {pageLabel} didn’t load
                {sourceLabel ? ` from ${sourceLabel}` : ""}.
              </p>
              {failureNote && (
                <p className="text-xs text-reader-ink-muted">{failureNote}</p>
              )}
            </div>
            <Button size="sm" variant="outline" onClick={retry}>
              <RotateCcw className="h-3.5 w-3.5" />
              Retry page
            </Button>
          </div>
        ) : (
          <>
            <div
              ref={viewportRef}
              className={cn(
                "absolute inset-0 flex",
                scrollable
                  ? "overflow-auto overscroll-contain [scrollbar-gutter:stable]"
                  : "overflow-hidden",
                scrollable &&
                  (dragging ? "cursor-grabbing select-none" : "cursor-grab")
              )}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            >
              {frame && (
                <img
                  ref={imageRef}
                  src={frame.src}
                  alt={`Page ${displayedPage + 1} of ${pages.length} from ${name}`}
                  draggable={false}
                  fetchPriority="high"
                  className={
                    size
                      ? "m-auto block max-w-none shrink-0"
                      : "h-full w-full object-contain"
                  }
                  style={size ?? undefined}
                />
              )}
            </div>
            {showLoading && (
              <div
                role="status"
                aria-label={`Loading page ${currentPage + 1}`}
                className="pointer-events-none absolute inset-0 flex items-center justify-center"
              >
                <Spinner className="h-6 w-6 text-reader-ink-muted" />
              </div>
            )}
            {!scrollable && (
              <>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label="Previous page — left half of preview"
                  title="Previous page"
                  disabled={currentPage === 0}
                  onClick={() => turnPage(-1)}
                  className="group/turn absolute inset-y-0 left-0 flex w-1/2 cursor-pointer items-center justify-start pl-3 disabled:cursor-default"
                >
                  <span
                    className="flex h-10 w-10 items-center justify-center rounded-full bg-reader-stage/70 text-reader-ink opacity-0 transition-opacity duration-150 pointer-fine:group-hover/turn:opacity-100 group-disabled/turn:hidden"
                    aria-hidden="true"
                  >
                    <ChevronLeft className="h-5 w-5" />
                  </span>
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label="Next page — right half of preview"
                  title="Next page"
                  disabled={currentPage === lastPage}
                  onClick={() => turnPage(1)}
                  className="group/turn absolute inset-y-0 right-0 flex w-1/2 cursor-pointer items-center justify-end pr-3 disabled:cursor-default"
                >
                  <span
                    className="flex h-10 w-10 items-center justify-center rounded-full bg-reader-stage/70 text-reader-ink opacity-0 transition-opacity duration-150 pointer-fine:group-hover/turn:opacity-100 group-disabled/turn:hidden"
                    aria-hidden="true"
                  >
                    <ChevronRight className="h-5 w-5" />
                  </span>
                </button>
              </>
            )}
          </>
        )}
      </div>
      {pages.length > 0 && (
        <HintProvider>
          <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center justify-center sm:justify-between gap-x-1.5 gap-y-2 sm:gap-x-3 rounded-lg bg-surface px-1 py-1 lg:static lg:bg-transparent">
            {pages.length > 1 && (
              <PageSlider
                key={memoryKey ?? name}
                page={currentPage}
                count={pages.length}
                showPage={showPage}
              />
            )}
            <ButtonGroup aria-label="Turn pages" className="max-sm:w-full">
              <Button
                size="sm"
                variant="outline"
                className="min-w-11"
                disabled={currentPage === 0}
                onClick={() => turnPage(-1)}
                aria-label="Previous page"
              >
                <ChevronLeft className="h-4 w-4" />
                <span className="hidden sm:inline">Previous</span>
              </Button>
              <label className="flex min-w-0 items-center justify-center gap-1 border-y border-border-2 pr-3 text-sm text-muted max-sm:grow sm:gap-1.5 sm:pl-3">
                <span className="sr-only sm:not-sr-only">Page</span>
                <Select
                  aria-label="Preview page"
                  value={currentPage}
                  onChange={(event) => showPage(Number(event.target.value))}
                  className="h-full min-h-0! w-auto min-w-14 rounded-none border-0 bg-transparent py-0 pl-2 pr-7 tabular-nums"
                >
                  {options}
                </Select>
                <span className="whitespace-nowrap tabular-nums">
                  of {pages.length}
                </span>
              </label>
              <Button
                size="sm"
                variant="outline"
                className="min-w-11"
                disabled={currentPage === lastPage}
                onClick={() => turnPage(1)}
                aria-label="Next page"
              >
                <span className="hidden sm:inline">Next</span>
                <ChevronRight className="h-4 w-4" />
              </Button>
            </ButtonGroup>
            <div
              className="flex items-center gap-1.5 max-sm:w-full"
              role="group"
              aria-label="Page view"
            >
              <Hint label={fit === "width" ? "Fit whole page" : "Fit width"}>
                <Button
                  size="sm"
                  variant={fit === "width" ? "secondary" : "ghost"}
                  className="min-w-11 max-sm:border max-sm:border-border-2"
                  aria-label={fit === "width" ? "Fit whole page" : "Fit width"}
                  aria-pressed={fit === "width"}
                  onClick={() => setFit(fit === "width" ? "page" : "width")}
                >
                  <MoveHorizontal className="h-4 w-4" />
                  <span className="hidden sm:inline">
                    {fit === "width" ? "Fit whole page" : "Fit width"}
                  </span>
                </Button>
              </Hint>

              <ButtonGroup aria-label="Zoom" className="max-sm:grow">
                <Hint label="Zoom out (−)">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="min-w-11"
                    aria-label="Zoom out"
                    disabled={zoomIndex === 0}
                    onClick={() => stepZoom(-1)}
                  >
                    <ZoomOut className="h-4 w-4" />
                  </Button>
                </Hint>

                <Hint label="Reset zoom (0)">
                  <button
                    type="button"
                    className="ui-button inline-flex h-9 min-w-12 items-center justify-center rounded-lg px-1 text-sm tabular-nums text-muted hover:bg-surface-2 hover:text-foreground disabled:pointer-events-none disabled:text-muted! max-sm:grow"
                    aria-label={`Zoom ${Math.round(zoom * 100)}%, reset`}
                    disabled={zoomIndex === 0}
                    onClick={() => setZoomIndex(0)}
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                </Hint>

                <Hint label="Zoom in (+)">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="min-w-11"
                    aria-label="Zoom in"
                    disabled={zoomIndex === ZOOM_STEPS.length - 1}
                    onClick={() => stepZoom(1)}
                  >
                    <ZoomIn className="h-4 w-4" />
                  </Button>
                </Hint>
              </ButtonGroup>
            </div>
          </div>
        </HintProvider>
      )}
    </div>
  );
});
