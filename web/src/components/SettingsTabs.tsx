import * as React from "react";
import { SegmentedTabs } from "./ui";
import { useSettingsNavigation } from "../lib/SettingsDrafts";

/**
 * Settings tabs that mark each tab holding unsaved changes. The tabs subscribe
 * to the drafts themselves, so a draft turning dirty or clean re-renders only
 * this header, never the page or its hidden panels.
 */
export function SettingsTabs<T extends string>({
  items,
  tabOf,
  ...props
}: {
  items: readonly { id: T; label: string }[];
  /** The tab holding a draft, by draft id. */
  tabOf: (draftId: string) => T;
  value: T;
  onChange: (id: T) => void;
  label: string;
  panelId: string;
  className?: string;
}) {
  const { dirtyIds } = useSettingsNavigation();
  const dirtyTabs = new Set(dirtyIds.map(tabOf));
  return (
    <SegmentedTabs
      {...props}
      items={items.map((item) => ({ ...item, dirty: dirtyTabs.has(item.id) }))}
    />
  );
}

/**
 * Whether a tab's panel should be mounted: the shown tab, and every tab shown
 * before. Panels stay mounted after their first visit because a section's
 * draft can only be saved by the page save bar while it is mounted.
 *
 * The shown tab is mounted anyway, so it is recorded after the commit without
 * a render of its own; the record is read when the next tab is shown.
 */
export function useVisitedTabs<T extends string>(tab: T): (id: T) => boolean {
  const [visited] = React.useState(() => new Set<T>([tab]));
  React.useLayoutEffect(() => {
    visited.add(tab);
  }, [visited, tab]);
  return (id: T) => id === tab || visited.has(id);
}
