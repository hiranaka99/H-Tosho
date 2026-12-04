import {
  CheckCircle2,
  Circle,
  Loader2,
  Pause,
  RotateCcw,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import {
  isWorking,
  type DownloadPhase,
  type DownloadTask,
} from "../../../server/src/contracts/downloads";
import { cn } from "./utils";
import type { BadgeTone } from "../components/ui";

export interface PhaseLook {
  /** The phase's one name on every screen. Screens may add detail after it, never rename it. */
  label: string;
  icon: LucideIcon;
  tone: BadgeTone;
  /** The icon spins while the download is working. */
  spin: boolean;
}

/** How each Download Phase looks, everywhere it is shown. */
export const DOWNLOAD_PHASE_LOOK: Readonly<Record<DownloadPhase, PhaseLook>> = {
  queued: { label: "Queued", icon: Circle, tone: "muted", spin: false },
  resolving: { label: "Resolving", icon: Loader2, tone: "info", spin: true },
  downloading: {
    label: "Downloading",
    icon: Loader2,
    tone: "info",
    spin: true,
  },
  packing: { label: "Packing", icon: Loader2, tone: "info", spin: true },
  // Paused is the user's choice, not a warning: neutral, so amber stays with retries.
  paused: { label: "Paused", icon: Pause, tone: "default", spin: false },
  "retry-wait": {
    label: "Retry scheduled",
    icon: RotateCcw,
    tone: "warning",
    spin: false,
  },
  failed: { label: "Failed", icon: XCircle, tone: "danger", spin: false },
  cancelled: { label: "Cancelled", icon: XCircle, tone: "muted", spin: false },
  completed: {
    label: "Completed",
    icon: CheckCircle2,
    tone: "success",
    spin: false,
  },
};

/** The text colour of a Badge tone, for an icon or label shown outside a Badge. */
export const TONE_TEXT: Readonly<Record<BadgeTone, string>> = {
  default: "text-foreground",
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  info: "text-info",
  muted: "text-muted",
};

/**
 * The phase's icon, spinning as its look says. It takes the phase's colour
 * unless `toned` is false, as on a button that sets its own.
 */
export function PhaseIcon({
  phase,
  className,
  toned = true,
}: {
  phase: DownloadPhase;
  className?: string;
  toned?: boolean;
}) {
  const look = DOWNLOAD_PHASE_LOOK[phase];
  const Icon = look.icon;
  return (
    <Icon
      aria-hidden
      className={cn(
        className,
        toned && TONE_TEXT[look.tone],
        look.spin && "animate-spin"
      )}
    />
  );
}

/** Pages counted so far, or null while the page count is not known. */
export function downloadProgress(
  task: Pick<DownloadTask, "progressCurrent" | "progressTotal">
): { current: number; total: number; percent: number } | null {
  if (task.progressTotal <= 0) return null;
  return {
    current: task.progressCurrent,
    total: task.progressTotal,
    percent: Math.round((task.progressCurrent / task.progressTotal) * 100),
  };
}

/** The progress bar of a working download: full while packing, else the pages counted. */
export function downloadBar(
  task: Pick<DownloadTask, "state" | "progressCurrent" | "progressTotal">
): { value: number; max: number } {
  return task.state.type === "packing"
    ? { value: 1, max: 1 }
    : { value: task.progressCurrent, max: task.progressTotal };
}

/** Pages counted while the download is in its downloading phase; null in every other phase. */
export function pagesDownloaded(
  task: Pick<DownloadTask, "state" | "progressCurrent" | "progressTotal">
): ReturnType<typeof downloadProgress> {
  return task.state.type === "downloading" ? downloadProgress(task) : null;
}

/** A filter for downloads in one of these phases. */
export function inPhase(...phases: readonly DownloadPhase[]) {
  return (task: Pick<DownloadTask, "state">): boolean =>
    phases.includes(task.state.type);
}

/** A filter for downloads whose phase meets a shared rule, such as `isSettled`. */
export function whosePhase(rule: (phase: DownloadPhase) => boolean) {
  return (task: Pick<DownloadTask, "state">): boolean => rule(task.state.type);
}

/** The engine is working on the download right now. */
export const working = whosePhase(isWorking);
