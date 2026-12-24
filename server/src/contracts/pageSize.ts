/** The size of a page in pixels, and the one that stands for a whole gallery. Pure module. */
import { isNumber, objectOf, type Guard } from "./guards.js";

export interface PageSize {
  width: number;
  height: number;
}

export const isPageSize: Guard<PageSize> = objectOf({
  width: isNumber,
  height: isNumber,
});

const isStated = (size: number | undefined): size is number =>
  size !== undefined && Number.isSafeInteger(size) && size > 0;

/** The size that two values stated apart give, such as two columns or fields; undefined unless both are there. */
export const pageSizeOf = (
  width: number | null | undefined,
  height: number | null | undefined
): PageSize | undefined => (width && height ? { width, height } : undefined);

/** How many pixels a page has. */
export const pixels = ({ width, height }: PageSize): number => width * height;

/**
 * The typical size of a gallery's pages: that of the page with the median
 * number of pixels, so it is always the size of a real page and a few spreads
 * or a small credits page don't move it. Of two middle pages, the smaller one.
 * Pages of unknown size are left out; undefined when no size is known.
 */
export function typicalPageSize(
  pages: readonly Partial<PageSize>[]
): PageSize | undefined {
  const sizes = pages
    .flatMap(({ width, height }) =>
      isStated(width) && isStated(height) ? [{ width, height }] : []
    )
    .toSorted((a, b) => pixels(a) - pixels(b));
  return sizes[Math.floor((sizes.length - 1) / 2)];
}
