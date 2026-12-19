import * as React from "react";
import type { UnifiedSearchEntry } from "../../lib/api/doujin";
import { GallerySkeletonCard } from "./GallerySkeletons";

const WINDOW_AFTER = 100;

type Observe = (
  node: HTMLElement,
  measure: (entry: IntersectionObserverEntry) => void
) => () => void;

/** Keep the same grid cell and DOM ancestry across breakpoints and appends.
 * Only unmount its contents outside the overscan area, never while focused. */
function GalleryCell({
  children,
  observe,
  initialSpacer,
}: {
  children: () => React.ReactNode;
  observe?: Observe;
  initialSpacer: boolean;
}) {
  const [height, setHeight] = React.useState<number | string | undefined>(
    initialSpacer && observe ? "26rem" : undefined
  );
  const [focused, setFocused] = React.useState(false);
  const ref = React.useCallback(
    (node: HTMLDivElement | null) => {
      if (!node || !observe) return undefined;
      return observe(node, (entry) => {
        setHeight(
          entry.isIntersecting ? undefined : entry.boundingClientRect.height
        );
      });
    },
    [observe]
  );
  const hidden = observe && height !== undefined && !focused;
  return (
    <div
      ref={ref}
      className="flex min-w-0 flex-col [&>article]:flex-1"
      style={hidden ? { height } : undefined}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {!hidden && children()}
    </div>
  );
}

function createCellObserver(): Observe {
  const cells = new Map<Element, (entry: IntersectionObserverEntry) => void>();
  let observer: IntersectionObserver | undefined;
  return (node, measure) => {
    observer ??= new IntersectionObserver(
      (changes) => {
        for (const change of changes) cells.get(change.target)?.(change);
      },
      { root: node.closest("main"), rootMargin: "900px 0px" }
    );
    cells.set(node, measure);
    observer.observe(node);
    return () => {
      cells.delete(node);
      observer?.unobserve(node);
      if (!cells.size) {
        observer?.disconnect();
        observer = undefined;
      }
    };
  };
}

export function UnifiedGrid({
  entries,
  renderCard,
  pending,
}: {
  entries: UnifiedSearchEntry[];
  renderCard: (entry: UnifiedSearchEntry, index: number) => React.ReactNode;
  pending: boolean;
}) {
  const observe = React.useMemo(() => createCellObserver(), []);
  const windowed =
    entries.length > WINDOW_AFTER &&
    typeof IntersectionObserver !== "undefined";
  return (
    <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
      {entries.map((entry, index) => (
        <GalleryCell
          key={entry.entryId}
          observe={windowed ? observe : undefined}
          initialSpacer={index >= WINDOW_AFTER}
        >
          {() => renderCard(entry, index)}
        </GalleryCell>
      ))}
      {pending &&
        Array.from({ length: 4 }, (_, i) => (
          <GallerySkeletonCard key={`pending-${i}`} />
        ))}
    </div>
  );
}
