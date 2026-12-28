import * as React from "react";

/** Mount-time style only: later positions are written straight to the node, so
 * this object never changes and React never overwrites them on re-render. */
const INITIAL_INDICATOR_STYLE: React.CSSProperties = {
  transform: "translateX(0px)",
  width: 0,
  opacity: 0,
};

/**
 * Measure the selected control in scrollable tab and choice groups and position
 * the indicator directly on the DOM (no state, so moving it never re-renders the
 * group). The ResizeObserver is rebuilt only when the items change.
 */
export function useSelectionIndicator(
  value: string | number | null,
  items: readonly { id: string | number; label: string }[]
) {
  const ref = React.useRef<HTMLDivElement>(null);
  const indicatorRef = React.useRef<HTMLSpanElement>(null);
  const itemKey = items.map((item) => `${item.id}:${item.label}`).join("\0");

  const measure = React.useCallback(() => {
    const indicator = indicatorRef.current;
    const group = ref.current;
    if (!indicator || !group) return;
    const selected = group.querySelector<HTMLElement>(
      '[aria-selected="true"], [aria-checked="true"]'
    );
    const left = selected ? selected.offsetLeft : 0;
    const width = selected ? selected.offsetWidth : 0;
    // Reveal a deep-linked selection or one shifted by a count change
    // without scrolling the surrounding page or its sticky header.
    const { clientWidth, scrollLeft } = group;
    if (width && clientWidth) {
      if (left < scrollLeft) group.scrollLeft = left;
      else if (left + width > scrollLeft + clientWidth)
        group.scrollLeft = left + width - clientWidth;
    }

    indicator.style.transform = `translateX(${left}px)`;
    indicator.style.width = `${width}px`;
    indicator.style.opacity = width > 0 ? "1" : "0";
  }, []);

  React.useLayoutEffect(() => {
    const group = ref.current;
    if (!group || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(group);
    for (const button of group.querySelectorAll("button"))
      observer.observe(button);
    return () => observer.disconnect();
  }, [itemKey, measure]);

  React.useLayoutEffect(() => {
    measure();
  }, [value, itemKey, measure]);

  return { ref, indicatorRef, indicatorStyle: INITIAL_INDICATOR_STYLE };
}
