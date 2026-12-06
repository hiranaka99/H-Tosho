import * as React from "react";

/** Mount-time style only: later positions are written straight to the node, so
 * this object never changes and React never overwrites them on re-render. */
const INITIAL_INDICATOR_STYLE: React.CSSProperties = {
  transform: "translateX(0px)",
  width: 0,
  opacity: 0,
};

export interface SelectionIndicatorObserver {
  observe(target: Element): void;
  unobserve(target: Element): void;
  disconnect(): void;
}

/**
 * Tracks observed tab/choice buttons so changing the active selection only
 * re-measures and never un-observes / re-observes every button in the group.
 */
export function createSelectionIndicatorManager(
  observer: SelectionIndicatorObserver
) {
  let observed = new Set<Element>();
  return {
    syncButtons(buttons: readonly Element[]): void {
      const next = new Set(buttons);
      for (const el of observed) {
        if (!next.has(el)) observer.unobserve(el);
      }
      for (const el of next) {
        if (!observed.has(el)) observer.observe(el);
      }
      observed = next;
    },
    destroy(): void {
      observed.clear();
      observer.disconnect();
    },
  };
}

/**
 * Measure the selected control in scrollable tab and choice groups and position
 * the indicator directly on the DOM (no state, so moving it never re-renders the
 * group). One ResizeObserver lives for the group's lifetime.
 *
 * Pass `indicatorRef` to the indicator element; without it, the group's first
 * direct `span[aria-hidden="true"]` child is used. `indicatorStyle` stays in the
 * return value for existing callers.
 */
export function useSelectionIndicator(
  value: string | number | null,
  items: readonly { id: string | number; label: string }[]
) {
  const ref = React.useRef<HTMLDivElement>(null);
  const indicatorRef = React.useRef<HTMLSpanElement>(null);
  const managerRef = React.useRef<ReturnType<
    typeof createSelectionIndicatorManager
  > | null>(null);
  const itemKey = items.map((item) => `${item.id}:${item.label}`).join("\0");

  const measure = React.useCallback(() => {
    const group = ref.current;
    if (!group) return;
    const indicator =
      indicatorRef.current ??
      group.querySelector<HTMLElement>(':scope > span[aria-hidden="true"]');
    if (!indicator) return;
    const selected = group.querySelector<HTMLElement>(
      '[aria-selected="true"], [aria-checked="true"]'
    );
    const left = selected ? selected.offsetLeft : 0;
    const width = selected ? selected.offsetWidth : 0;
    indicator.style.transform = `translateX(${left}px)`;
    indicator.style.width = `${width}px`;
    indicator.style.opacity = width > 0 ? "1" : "0";
  }, []);

  React.useLayoutEffect(() => {
    const group = ref.current;
    if (!group || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(group);
    const manager = createSelectionIndicatorManager(observer);
    managerRef.current = manager;
    return () => {
      manager.destroy();
      managerRef.current = null;
    };
  }, [measure]);

  React.useLayoutEffect(() => {
    const group = ref.current;
    const manager = managerRef.current;
    if (!group || !manager) return;
    manager.syncButtons(Array.from(group.querySelectorAll("button")));
  }, [itemKey, measure]);

  React.useLayoutEffect(() => {
    measure();
  }, [value, itemKey, measure]);

  return { ref, indicatorRef, indicatorStyle: INITIAL_INDICATOR_STYLE };
}
