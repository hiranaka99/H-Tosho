import {
  describeLaneProgress,
  type BetterEditionSearchProgress,
} from "../../../server/src/contracts/betterEditionSearchProgress";
import { doujinProviderDescriptors } from "../../../server/src/contracts/doujinProviders/index";
import { cn } from "../lib/utils";
import { ProgressBar } from "./ui";

/**
 * A Better Edition Search's progress, one line per Doujin Provider: artists
 * done out of artists to search, in words and as a bar. One that is
 * skipped says so and has no bar, so it never reads as zero progress. The
 * Better editions tab and the Task's details show the same lines.
 */
export function BetterEditionSearchLanes({
  progress,
  active,
  className,
}: {
  progress: BetterEditionSearchProgress;
  /** The search is still running, so a Doujin Provider with artists left is at work. */
  active: boolean;
  className?: string;
}) {
  return (
    <ul
      aria-label="Progress per Doujin Provider"
      className={cn("flex min-w-0 flex-col gap-2", className)}
    >
      {progress.lanes.map((lane) => {
        const name = doujinProviderDescriptors[lane.source].name;
        return (
          // Read out as one line when it changes inside a live region.
          <li
            key={lane.source}
            aria-atomic="true"
            className="flex min-w-0 flex-col gap-1"
          >
            <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 text-sm">
              <span className="font-medium text-foreground">{name}</span>
              <span
                className={cn(
                  "min-w-0 break-words tabular-nums",
                  lane.state === "stopped" ? "text-warning" : "text-muted"
                )}
              >
                {describeLaneProgress(lane)}
              </span>
            </div>
            {lane.state !== "skipped" && (
              <ProgressBar
                value={lane.artistsDone}
                max={lane.artistsTotal}
                active={active && lane.state === "searching"}
                label={`${name} progress`}
                className="h-1.5"
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}
