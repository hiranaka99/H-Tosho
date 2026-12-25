import * as React from "react";
import { useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Loader2,
  Clock,
  Download,
  Pause,
  Play,
  XCircle,
  Ban,
} from "lucide-react";
import type { DownloadTask } from "../lib/api/downloads";
import { cancelJob, jobs as getJobs, type Job } from "../lib/api/jobs";
import { toast } from "../lib/toast";
import {
  useDownloadActions,
  useDownloadTasks,
  useDownloadsSelector,
} from "../lib/DownloadsContext";
import {
  downloadActions,
  downloadNeedsAttention,
  isSettled,
  isWorking,
} from "../../../server/src/contracts/downloads";
import {
  DOWNLOAD_PHASE_LOOK,
  PhaseIcon,
  downloadBar,
  pagesDownloaded,
  whosePhase,
  working,
} from "../lib/downloadPhase";
import { formatBytes, formatSpeed } from "../lib/format";
import { cn, jobLabel } from "../lib/utils";
import { needsAttention } from "../../../server/src/contracts/jobAttention";
import { ProgressBar } from "./ui";
import { queryKeys } from "../lib/queryKeys";
import {
  CANCEL_JOB_KEY,
  isJobMutationPending,
  usePendingJobIds,
} from "../lib/jobsQuery";
import { prefetchRoute } from "../lib/routeChunks";

const JobRow = React.memo(function JobRow({ job }: { job: Job }) {
  const qc = useQueryClient();
  const running = job.status === "running";
  // Shares the Tasks page's Stop key: one request per Task, whichever control
  // sent it, and each shows the other's request as pending.
  const cancelMutation = useMutation({
    mutationKey: CANCEL_JOB_KEY,
    mutationFn: cancelJob,
    onSuccess: (_, id) => {
      void qc.invalidateQueries({ queryKey: queryKeys.jobs() });
      void qc.invalidateQueries({ queryKey: queryKeys.job(id) });
    },
    onError: (error) =>
      toast({
        tone: "danger",
        title: "Could not cancel task",
        description: error.message,
      }),
  });
  const cancelPending = usePendingJobIds(CANCEL_JOB_KEY).has(job.id);
  const cancel = () => {
    if (!isJobMutationPending(qc, CANCEL_JOB_KEY, job.id))
      cancelMutation.mutate(job.id);
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        {running ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
        ) : (
          <Clock className="h-3.5 w-3.5 shrink-0 text-muted" />
        )}
        <span
          className="min-w-0 flex-1 truncate text-xs font-medium"
          title={jobLabel(job.type, job.payload)}
        >
          {jobLabel(job.type, job.payload)}
        </span>
        {running && (
          <button
            type="button"
            onClick={cancel}
            aria-disabled={cancelPending || undefined}
            aria-label={`Cancel ${jobLabel(job.type, job.payload)}`}
            className="ui-button-icon flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-danger aria-disabled:opacity-50"
          >
            <Ban className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {running && (
        <ProgressBar
          value={job.progressCurrent}
          max={job.progressTotal}
          className="h-1.5"
        />
      )}
      {running && job.progressTotal > 0 && (
        <span className="text-xs leading-none text-muted">
          {job.progressCurrent}/{job.progressTotal}
        </span>
      )}
    </div>
  );
});

const DOWNLOAD_CONTROLS = [
  { op: "pause", verb: "Pause", Icon: Pause, hover: "hover:text-foreground" },
  { op: "resume", verb: "Resume", Icon: Play, hover: "hover:text-foreground" },
  { op: "cancel", verb: "Cancel", Icon: XCircle, hover: "hover:text-danger" },
] as const;

const DownloadRow = React.memo(function DownloadRow({
  task,
}: {
  task: DownloadTask;
}) {
  const send = useDownloadActions();
  const name = task.title ?? `Gallery ${task.galleryId}`;
  const phase = task.state.type;
  const actions = downloadActions(phase);
  const counted = pagesDownloaded(task);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <PhaseIcon phase={phase} className="h-3.5 w-3.5 shrink-0" />
        <span
          className="min-w-0 flex-1 truncate text-xs"
          title={task.title ?? ""}
        >
          {name}
        </span>
        {DOWNLOAD_CONTROLS.map(
          ({ op, verb, Icon, hover }) =>
            actions[op] && (
              <button
                key={op}
                type="button"
                onClick={() => send[op](task.id)}
                aria-label={`${verb} ${name}`}
                className={cn(
                  "ui-button-icon flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted transition-colors duration-150 hover:bg-surface-2",
                  hover
                )}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            )
        )}
      </div>
      {isWorking(phase) && (
        <>
          <ProgressBar {...downloadBar(task)} className="h-1.5" />
          <span className="text-xs leading-none text-muted">
            {!counted ? (
              DOWNLOAD_PHASE_LOOK[phase].label
            ) : (
              <>
                {`${counted.percent}%`}
                {typeof task.bytesCurrent === "number" &&
                  (task.bytesCurrent > 0 || (task.bytesTotal ?? 0) > 0) &&
                  ` · ${formatBytes(task.bytesCurrent)}`}
                {formatSpeed(task.speed) && ` · ${formatSpeed(task.speed)}`}
              </>
            )}
          </span>
        </>
      )}
      {phase === "retry-wait" && (
        <span className="text-xs leading-none text-muted">
          {DOWNLOAD_PHASE_LOOK[phase].label}
        </span>
      )}
    </div>
  );
});

/**
 * What the sidebar shows of the Task list. Structurally shared, so edits to
 * Settled Tasks that keep these the same never re-render the sidebar.
 */
const selectSidebarJobs = (jobs: Job[]) => ({
  activeJobs: jobs.filter(
    (job) => job.status === "running" || job.status === "queued"
  ),
  attentionCount: jobs.filter(needsAttention).length,
});
const NO_SIDEBAR_JOBS: ReturnType<typeof selectSidebarJobs> = {
  activeJobs: [],
  attentionCount: 0,
};

const isShownTask = whosePhase((phase) => !isSettled(phase));

/** Counts only: structurally shared, so progress ticks never re-render the sidebar shell. */
const selectDownloadCounts = (tasks: DownloadTask[]) => {
  const shown = tasks.filter(isShownTask);
  return {
    shown: shown.length,
    downloading: shown.some(working),
    failed: tasks.filter(whosePhase(downloadNeedsAttention)).length,
  };
};
const NO_DOWNLOAD_COUNTS = { shown: 0, downloading: false, failed: 0 };

/** The live progress rows: the only part that re-renders on download ticks. */
function SidebarDownloadRows() {
  const { tasks } = useDownloadTasks();
  const shownTasks = tasks.filter(isShownTask).slice(0, 6);
  return (
    <>
      {shownTasks.map((task) => (
        <DownloadRow key={task.id} task={task} />
      ))}
    </>
  );
}

function Shortcut({
  to,
  ...props
}: { to: string } & React.ComponentProps<"button">) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const warm = () => prefetchRoute(to, qc);
  return (
    <button
      type="button"
      onPointerEnter={warm}
      onFocus={warm}
      onClick={() => void navigate(to)}
      {...props}
    />
  );
}

const SHORTCUT_CLASS =
  "flex items-center justify-between rounded-md px-2 py-2 text-left text-xs font-medium hover:bg-surface-2";

/**
 * Sidebar footer summary of active background Tasks and download controls.
 * `live` is false while the mobile drawer is closed: live download progress
 * rows are not rendered while nobody can see them.
 */
export function SidebarStatus({
  live = true,
  showDownloads = true,
}: {
  live?: boolean;
  showDownloads?: boolean;
}) {
  const { activeJobs, attentionCount } =
    useQuery({
      queryKey: queryKeys.jobs(),
      queryFn: getJobs,
      // The Settle tracker owns the initial fetch and polling.
      enabled: false,
      select: selectSidebarJobs,
    }).data ?? NO_SIDEBAR_JOBS;
  const counts = useDownloadsSelector(selectDownloadCounts);
  const downloads = showDownloads && counts ? counts : NO_DOWNLOAD_COUNTS;
  if (
    activeJobs.length === 0 &&
    downloads.shown === 0 &&
    attentionCount === 0 &&
    downloads.failed === 0
  )
    return null;

  return (
    <div className="flex max-h-1/2 min-h-0 flex-col gap-3 overflow-y-auto border-t border-border p-3">
      <nav aria-label="Activity shortcuts" className="flex flex-col gap-1">
        {activeJobs.length > 0 && (
          <Shortcut
            to="/jobs?filter=active"
            className={`${SHORTCUT_CLASS} text-primary`}
          >
            Active tasks · {activeJobs.length}
          </Shortcut>
        )}
        {attentionCount > 0 && (
          <Shortcut
            to="/jobs?filter=failed"
            className={`${SHORTCUT_CLASS} text-danger`}
          >
            Needs attention · {attentionCount}
          </Shortcut>
        )}
        {downloads.failed > 0 && (
          <Shortcut
            to="/downloader?tab=downloads&status=failed"
            className={`${SHORTCUT_CLASS} text-danger`}
          >
            Failed downloads · {downloads.failed}
          </Shortcut>
        )}
      </nav>
      {activeJobs.length > 0 && (
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-muted">
            Running & queued
          </span>
          {activeJobs.map((j) => (
            <JobRow key={j.id} job={j} />
          ))}
        </div>
      )}
      {downloads.shown > 0 && (
        <div className="flex flex-col gap-2">
          <Shortcut
            to="/downloader?tab=downloads&status=active"
            title="Open active downloads"
            className="group flex items-center gap-1.5 text-left"
          >
            {downloads.downloading ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-info" />
            ) : (
              <Download className="h-3.5 w-3.5 shrink-0 text-muted" />
            )}
            <span className="min-w-0 flex-1 truncate text-xs font-medium uppercase tracking-wide text-muted group-hover:text-foreground">
              Downloads{downloads.shown > 1 ? ` · ${downloads.shown}` : ""}
            </span>
          </Shortcut>
          {live && <SidebarDownloadRows />}
        </div>
      )}
    </div>
  );
}
