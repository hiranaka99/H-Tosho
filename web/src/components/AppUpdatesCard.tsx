import type {
  AppUpdateStatus,
  InstallMode,
} from "../../../server/src/contracts/appUpdate";
import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { appUpdateStatus, checkAppUpdate } from "../lib/api/appUpdates";
import { toast } from "../lib/toast";
import { timeAgo } from "../lib/utils";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Disclosure,
} from "./ui";

const INSTALL_MODE_LABELS: Record<InstallMode, string> = {
  docker: "Docker",
  git: "Git checkout",
  standalone: "Standalone",
  development: "Development",
};

function CopyCommand({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = React.useState(false);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({
        tone: "danger",
        title: "Could not copy command",
        description: "Select and copy the command manually.",
      });
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-muted">{label}</span>
      <div className="flex items-center gap-2 rounded-lg border border-border-2 bg-surface px-3 py-2">
        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-foreground">
          {command}
        </code>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => void onCopy()}
          aria-label={`Copy ${label.toLowerCase()} command`}
          className="shrink-0 max-lg:min-h-11 pointer-coarse:min-h-11"
        >
          {copied ? (
            <Check className="h-3.5 w-3.5 text-success" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

/** How to update this kind of installation, outside the app. */
function UpdateInstructions({
  status,
  tagName,
}: {
  status: AppUpdateStatus;
  tagName: string;
}) {
  const dataFolder = (
    <code className="break-all font-mono text-foreground">
      {status.dataDirectory}
    </code>
  );
  if (status.installMode === "docker")
    return (
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-pretty text-muted">
          To update, run the command for your setup in the folder with your
          Compose file. Your account, settings and history live in {dataFolder}{" "}
          and are kept. Do not run{" "}
          <code className="font-mono text-foreground">
            docker compose down -v
          </code>
          , which deletes them.
        </p>
        <CopyCommand
          label="Prebuilt Docker image"
          command="docker compose pull && docker compose up -d"
        />
        <CopyCommand
          label="Local Git checkout with Docker Compose"
          command="git pull && docker compose up -d --build"
        />
      </div>
    );
  if (status.installMode === "git")
    return (
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-pretty text-muted">
          To update, stop H-Tosho, run this command in its folder, then start
          H-Tosho again. Your account, settings and history live in {dataFolder}{" "}
          and are kept.
        </p>
        <CopyCommand
          label="Git checkout"
          command={`git fetch --tags && git checkout ${tagName} && npm ci && npm run build`}
        />
      </div>
    );
  if (status.installMode === "standalone")
    return (
      <p className="text-pretty text-sm text-muted">
        To update, stop H-Tosho, download the new release from GitHub, then run{" "}
        <code className="font-mono text-foreground">npm install</code> and{" "}
        <code className="font-mono text-foreground">npm start</code> in its
        folder. Your account, settings and history live in {dataFolder}: keep
        that folder.
      </p>
    );
  return (
    <p className="text-pretty text-sm text-muted">
      This is a development server. Update it with{" "}
      <code className="font-mono text-foreground">git pull</code> and{" "}
      <code className="font-mono text-foreground">npm install</code>.
    </p>
  );
}

export function AppUpdatesCard() {
  const qc = useQueryClient();
  const statusQuery = useQuery({
    queryKey: ["app-update-status"],
    queryFn: appUpdateStatus,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const data = statusQuery.data;
  const checkMutation = useMutation({
    mutationFn: checkAppUpdate,
    onSuccess: (next) => {
      qc.setQueryData<AppUpdateStatus>(["app-update-status"], next);
    },
    onError: (error) => {
      toast({
        tone: "danger",
        title: "Could not check for updates",
        description: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const latest = data?.latestRelease ?? null;

  const badge = !data ? null : data.updateAvailable ? (
    <Badge tone="info">Update available</Badge>
  ) : data.checkedAt && !data.checkError ? (
    <Badge tone="success">Up to date</Badge>
  ) : null;

  return (
    <Card id="app-updates" className="animate-fade-up scroll-mt-16">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle as="h2" className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className="text-muted">
            <ArrowUpCircle className="h-4 w-4" />
          </span>
          <span className="break-words">App updates</span>
        </CardTitle>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {badge}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={checkMutation.isPending || statusQuery.isPending}
            onClick={() => checkMutation.mutate()}
            className="max-lg:min-h-11 pointer-coarse:min-h-11"
          >
            {checkMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Check for updates
          </Button>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        {statusQuery.isPending ? (
          <div
            role="status"
            className="flex items-center gap-2 text-sm text-muted"
          >
            <Loader2 className="h-4 w-4 animate-spin" /> Checking current
            version…
          </div>
        ) : statusQuery.isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm"
          >
            <span className="flex min-w-0 items-start gap-2">
              <XCircle
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0 text-danger"
              />
              <span className="break-words">
                Could not load update status.{" "}
                {statusQuery.error instanceof Error
                  ? statusQuery.error.message
                  : String(statusQuery.error)}
              </span>
            </span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void statusQuery.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : data ? (
          <>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
              <span className="font-medium">v{data.currentVersion}</span>
              <Badge tone="muted">
                {INSTALL_MODE_LABELS[data.installMode]}
              </Badge>
              <span className="text-xs text-muted">
                Node {data.nodeVersion}
              </span>
              {data.checkedAt && (
                <span className="text-xs text-muted">
                  Checked {timeAgo(data.checkedAt)}
                </span>
              )}
            </div>

            {data.checkError && (
              <div
                role="alert"
                className="flex min-w-0 items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm"
              >
                <XCircle
                  aria-hidden="true"
                  className="mt-0.5 h-4 w-4 shrink-0 text-danger"
                />
                <span className="min-w-0 break-words">
                  <span className="font-medium">
                    Could not check for updates.
                  </span>{" "}
                  {data.checkError}
                </span>
              </div>
            )}

            {!data.checkError && !data.updateAvailable && (
              <p
                role="status"
                className="flex items-center gap-2 text-sm text-muted"
              >
                <CheckCircle2
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 text-success"
                />
                {data.checkedAt
                  ? `H-Tosho v${data.currentVersion} is up to date.`
                  : "Use Check for updates to look for a newer release on GitHub."}
              </p>
            )}

            {data.updateAvailable && latest && (
              <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface-2/40 p-3.5 sm:p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold">
                      v{data.currentVersion} → v{latest.version}
                    </p>
                    <p className="mt-0.5 text-xs text-muted">
                      {latest.name !== latest.tagName
                        ? `${latest.name} · `
                        : ""}
                      {latest.publishedAt
                        ? `Published ${timeAgo(latest.publishedAt)}`
                        : latest.tagName}
                    </p>
                  </div>
                  <a
                    href={latest.htmlUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-9 items-center gap-1.5 text-xs font-medium text-primary underline-offset-4 hover:underline max-lg:min-h-11 pointer-coarse:min-h-11"
                  >
                    View release on GitHub
                    <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
                  </a>
                </div>

                {latest.notes && (
                  <Disclosure
                    label="Release notes"
                    className="border-t border-border pt-2"
                    summaryClassName="px-0 text-foreground"
                  >
                    <pre className="mt-2 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface p-3 font-sans text-xs leading-relaxed text-foreground">
                      {latest.notes}
                    </pre>
                  </Disclosure>
                )}

                <UpdateInstructions status={data} tagName={latest.tagName} />
              </div>
            )}
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
