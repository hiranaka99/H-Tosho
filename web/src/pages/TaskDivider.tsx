import {
  Group,
  Panel,
  Separator,
  type PanelImperativeHandle,
} from "react-resizable-panels";
import { GripVertical } from "lucide-react";
import type { RefObject } from "react";
import { useLayoutEffect } from "react";

/** Mirror the panel sizes into the existing grid. The list and the sticky
 * inspector stay mounted outside the lazy boundary and keep their scroll roots. */
export default function TaskDivider({
  grid,
  width: widthRef,
  panel,
}: {
  grid: RefObject<HTMLDivElement | null>;
  width: RefObject<number>;
  panel: RefObject<PanelImperativeHandle | null>;
}) {
  useLayoutEffect(() => {
    panel.current?.resize(widthRef.current);
  }, [panel, widthRef]);
  return (
    <Group
      orientation="horizontal"
      className="pointer-events-none absolute inset-0 z-10"
      style={{ height: "100%", width: "100%" }}
    >
      <Panel minSize={500} aria-hidden />
      <Separator
        aria-label="Resize task details"
        className="pointer-events-auto flex w-4 items-start justify-center rounded-md text-muted hover:bg-primary/10 focus-visible:bg-primary/10"
        onDoubleClick={() => panel.current?.resize(440)}
      >
        <GripVertical aria-hidden className="sticky top-1/3 mt-20 size-4" />
      </Separator>
      <Panel
        panelRef={panel}
        defaultSize={440}
        minSize={360}
        maxSize={840}
        groupResizeBehavior="preserve-pixel-size"
        onResize={({ inPixels }) => {
          if (inPixels > 0) {
            widthRef.current = inPixels;
            grid.current?.style.setProperty("--task-width", inPixels + "px");
          }
        }}
        aria-hidden
      />
    </Group>
  );
}
