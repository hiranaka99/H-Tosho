import * as React from "react";
import { useMediaQuery } from "../../lib/useMediaQuery";
import type { UnifiedSearchEntry } from "../../lib/api/doujin";
import { GallerySkeletonCard } from "./GallerySkeletons";

const WINDOW_AFTER = 100;
const ROWS_PER_GROUP = 3;

/** Same breakpoints as the native grid. A window always starts on a row boundary. */
function useColumns() {
  const two = useMediaQuery("(min-width: 420px)");
  const three = useMediaQuery("(min-width: 48rem)");
  const four = useMediaQuery("(min-width: 64rem)");
  const five = useMediaQuery("(min-width: 80rem)");
  const six = useMediaQuery("(min-width: 96rem)");
  return six ? 6 : five ? 5 : four ? 4 : three ? 3 : two ? 2 : 1;
}

/** Leave a spacer the size of the rows as they exit the overscan area.
 * A focused card stays mounted until keyboard focus leaves the group. */
function GalleryRows({
  children,
  initialRows,
}: {
  children: () => React.ReactNode;
  initialRows: number;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  // Keep the first hundred cards in place on the transition to windowing.
  // On tab re-entry, later groups start as spacers using .cv-card's estimate.
  const [height, setHeight] = React.useState<number | string | undefined>(
    initialRows && typeof IntersectionObserver !== "undefined"
      ? 26 * initialRows + "rem"
      : undefined
  );
  const [focused, setFocused] = React.useState(false);
  React.useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") return undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        setHeight(
          entry.isIntersecting ? undefined : entry.boundingClientRect.height
        );
      },
      { root: node.closest("main"), rootMargin: "900px 0px" }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const hidden = height !== undefined && !focused;
  return (
    <div
      ref={ref}
      className="grid gap-3 [grid-template-columns:var(--gallery-columns)]"
      style={hidden ? { height } : undefined}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {!hidden && children()}
    </div>
  );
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
  const columns = useColumns();
  const groupSize = columns * ROWS_PER_GROUP;
  const style: React.CSSProperties & { "--gallery-columns": string } = {
    "--gallery-columns": `repeat(${columns}, minmax(0, 1fr))`,
  };
  const skeletons =
    pending &&
    Array.from({ length: 4 }, (_, i) => (
      <GallerySkeletonCard key={`pending-${i}`} />
    ));
  if (entries.length <= WINDOW_AFTER)
    return (
      <div
        className="grid gap-3 [grid-template-columns:var(--gallery-columns)]"
        style={style}
      >
        {entries.map(renderCard)}
        {skeletons}
      </div>
    );
  return (
    <div className="flex flex-col gap-3" style={style}>
      {Array.from({ length: Math.ceil(entries.length / groupSize) }, (_, i) => {
        const start = i * groupSize;
        const end = Math.min(start + groupSize, entries.length);
        const rows = Math.ceil((end - start) / columns);
        return (
          <GalleryRows
            key={`${columns}:${entries[start].entryId}:${rows}`}
            initialRows={start < WINDOW_AFTER ? 0 : rows}
          >
            {() => (
              <>
                {entries
                  .slice(start, end)
                  .map((entry, j) => renderCard(entry, start + j))}
                {end >= entries.length && skeletons}
              </>
            )}
          </GalleryRows>
        );
      })}
    </div>
  );
}
