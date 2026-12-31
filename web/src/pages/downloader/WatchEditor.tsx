import { Field } from "../../components/field";
import * as React from "react";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import {
  FOLLOWING_INTERVAL_MINUTES,
  NOTIFICATION_MODES,
  type NotificationMode,
  storedFollowingInterval,
  type WatchedSearch,
} from "../../../../server/src/contracts/following";
import { ApiError } from "../../lib/api/core";
import { updateWatchedSearch } from "../../lib/api/following";
import { Button, Input, Select } from "../../components/ui";
import { isOneOf } from "../../../../server/src/contracts/guards";
import { queryKeys } from "../../lib/queryKeys";
import { errorMessage } from "../../lib/utils";

export function cadenceLabel(minutes: number): string {
  if (minutes === 0) return "Off";
  if (minutes < 60) return `${minutes} min`;
  return `${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`;
}

export function WatchEditor({
  watch,
  globalInterval,
  onClose,
  onRefresh,
}: {
  watch: WatchedSearch;
  globalInterval: number;
  /** Called when the editor is done: cancelled or saved. */
  onClose: () => void;
  onRefresh: () => Promise<unknown>;
}) {
  const qc = useQueryClient();
  const [name, setName] = React.useState(watch.displayName ?? "");
  const [interval, setInterval] = React.useState(
    watch.intervalMinutes === null ? "" : String(watch.intervalMinutes)
  );
  const [notificationMode, setNotificationMode] =
    React.useState<NotificationMode>(watch.notificationMode);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState("");
  const [conflictRevision, setConflictRevision] = React.useState<number | null>(
    null
  );
  const stale =
    conflictRevision !== null && watch.revision === conflictRevision;
  const id = React.useId();
  const nameInvalid = name.trim().length > 120;
  async function save() {
    if (pending || stale || nameInvalid) return;
    setPending(true);
    setError("");
    try {
      await updateWatchedSearch(watch.id, {
        expectedRevision: watch.revision,
        displayName: name.trim() || null,
        intervalMinutes: interval
          ? storedFollowingInterval(Number(interval))
          : null,
        notificationMode,
      });
      await Promise.all([
        onRefresh(),
        qc.invalidateQueries({ queryKey: queryKeys.watchedGalleryFeed() }),
      ]);
      onClose();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) {
        setConflictRevision(watch.revision);
        setError(
          "This watch changed elsewhere. Your draft is kept. Review the latest saved values below, then save again."
        );
        await onRefresh();
      } else {
        setError(errorMessage(failure));
        if (failure instanceof ApiError && failure.status === 404)
          await onRefresh();
      }
    } finally {
      setPending(false);
    }
  }
  return (
    <form
      aria-label={`Edit watch ${watch.displayName ?? watch.query}`}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      className="mt-3 flex max-w-3xl flex-col gap-3 border-t border-border pt-3"
    >
      <div className="grid min-w-0 grid-cols-1 items-start gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <Field className="text-xs text-muted">
          <label htmlFor={id + "-Watch-name"}>Watch name</label>
          <Input
            id={id + "-Watch-name"}
            autoFocus
            aria-label="Watch name"
            className="h-11"
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={pending}
            maxLength={120}
            placeholder={watch.query}
            aria-describedby={`${id}-name-hint`}
            aria-invalid={nameInvalid}
          />
          <span id={`${id}-name-hint`}>Defaults to query.</span>
        </Field>
        <Field className="text-xs text-muted">
          <label htmlFor={id + "-Check-interval"}>Check interval</label>
          <Select
            id={id + "-Check-interval"}
            aria-label="Check interval"
            className="h-11"
            value={interval}
            onChange={(event) => setInterval(event.target.value)}
            disabled={pending}
          >
            <option value="">
              {globalInterval === 0
                ? "Default (off)"
                : `Default (every ${cadenceLabel(globalInterval)})`}
            </option>
            {FOLLOWING_INTERVAL_MINUTES.map((minutes) => (
              <option key={minutes} value={minutes}>
                Every {cadenceLabel(minutes)}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <Field className="text-xs text-muted">
        <label htmlFor={id + "-Notification-delivery"}>
          Notification delivery
        </label>
        <Select
          id={id + "-Notification-delivery"}
          aria-label="Notification delivery"
          className="min-h-11 sm:max-w-xs"
          value={notificationMode}
          onChange={(event) => {
            const mode = event.target.value;
            if (isOneOf(NOTIFICATION_MODES, mode)) setNotificationMode(mode);
          }}
          disabled={pending}
        >
          <option value="in-app">In-app only</option>
          <option value="immediate">Immediate Discord</option>
        </Select>
      </Field>
      <p className="-mt-2 text-xs text-muted">
        Discord delivery uses the webhook in{" "}
        <Link
          className="font-medium text-primary underline underline-offset-4"
          to="/settings?tab=notifications"
        >
          Settings → Notifications
        </Link>
        .
      </p>
      {globalInterval === 0 && (
        <p className="text-xs text-muted">
          Automatic checks are off for every watch while the default interval is
          Off. Change it above the table.
        </p>
      )}
      {error && (
        <div role="alert" className="flex flex-col gap-1 text-sm text-danger">
          <p>{error}</p>
          {conflictRevision !== null && (
            <p className="break-words text-xs text-muted">
              Latest saved: {watch.displayName ?? watch.query} ·{" "}
              {watch.intervalMinutes === null
                ? "Default interval"
                : `Every ${cadenceLabel(watch.intervalMinutes)}`}{" "}
              · {watch.pausedAt ? "Paused" : "Active"}
            </p>
          )}
          {stale && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 self-start"
              onClick={() => void onRefresh()}
            >
              Reload latest watch
            </Button>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-11"
          size="sm"
          type="submit"
          disabled={pending || stale || nameInvalid}
        >
          {pending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Save
          watch
        </Button>
        <Button
          className="min-h-11"
          size="sm"
          variant="ghost"
          type="button"
          disabled={pending}
          onClick={onClose}
        >
          Cancel edit
        </Button>
      </div>
    </form>
  );
}
