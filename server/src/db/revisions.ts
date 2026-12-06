import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

/**
 * In-process write revisions for the data Home is built from, so its replies
 * can be revalidated (ETag / 304) and its provider-update diffs memoized
 * without reading the rows again.
 *
 * Temporary triggers on the open connection report every write, whichever
 * module makes it, so no write site has to remember to bump a counter. They
 * live only on this connection and are never stored in the database file.
 *
 * A revision only ever grows. A rolled-back write still counts: that costs one
 * unnecessary re-read, never a stale reply.
 */

/** What a revision is kept for. */
export type TrackedTopic =
  | "match_suggestions"
  | "rejected_match_candidates"
  | "series_matches"
  | "series_field_policies"
  | "match_updates"
  | "sync_history"
  /** Rows that are, or were, completed downloads: only they are activity. */
  | "completed_downloads"
  /** One per Task type Home shows: `jobs:<type>`. */
  | `jobs:${HomeJobType}`
  /** Protected Merge rows: created, removed, or their status or retained state written. */
  | "merge_state";

type HomeJobType = "scan-matchable" | "scan-downloaded" | "refresh-matched";
const HOME_JOB_TYPES: readonly HomeJobType[] = [
  "scan-matchable",
  "scan-downloaded",
  "refresh-matched",
];

/** Differs on every server start, so a tag from an earlier run never matches. */
export const PROCESS_REVISION_ID = randomUUID().slice(0, 8);

let sequence = 0;
/** The sequence number when tracking was last installed on an open connection. */
let installedAt = 0;
const topicChanges = new Map<string, number>();
const seriesChanges = new Map<number, number>();

function changed(topic: unknown, seriesId: unknown): null {
  const at = ++sequence;
  if (typeof topic === "string") topicChanges.set(topic, at);
  if (typeof seriesId === "number" || typeof seriesId === "bigint")
    seriesChanges.set(Number(seriesId), at);
  return null;
}

interface Trigger {
  table: string;
  event: "INSERT" | "UPDATE" | "DELETE";
  /** For an UPDATE: only writes to these columns are reported. */
  columns?: string[];
  when?: string;
  /** SQL for the topic; a series column also records a series change. */
  topic: string;
  series?: string;
}

/** Report every row written to `table` under its own name as the topic. */
function rowTriggers(table: TrackedTopic, seriesColumn?: string): Trigger[] {
  return (["INSERT", "UPDATE", "DELETE"] as const).flatMap((event) => {
    const rows =
      event === "INSERT"
        ? ["NEW"]
        : event === "DELETE"
          ? ["OLD"]
          : ["OLD", "NEW"];
    return rows.map((row) => ({
      table,
      event,
      topic: `'${table}'`,
      ...(seriesColumn ? { series: `${row}.${seriesColumn}` } : {}),
    }));
  });
}

const jobTypes = HOME_JOB_TYPES.map((type) => `'${type}'`).join(", ");
const TRIGGERS: Trigger[] = [
  ...rowTriggers("match_suggestions"),
  ...rowTriggers("rejected_match_candidates"),
  ...rowTriggers("sync_history"),
  // A series' match, its Field Policy and its stored provider state decide its
  // provider-update diff (a title change can rewrite the state, not its hash).
  ...rowTriggers("match_updates", "series_id"),
  ...rowTriggers("series_matches", "kavita_series_id"),
  ...rowTriggers("series_field_policies", "series_id"),
  // Download progress writes are frequent; only completed rows are activity.
  {
    table: "download_queue",
    event: "INSERT",
    when: "NEW.status = 'completed'",
    topic: "'completed_downloads'",
  },
  {
    table: "download_queue",
    event: "UPDATE",
    when: "OLD.status = 'completed' OR NEW.status = 'completed'",
    topic: "'completed_downloads'",
  },
  {
    table: "download_queue",
    event: "DELETE",
    when: "OLD.status = 'completed'",
    topic: "'completed_downloads'",
  },
  ...(["INSERT", "UPDATE", "DELETE"] as const).map((event) => {
    const row = event === "DELETE" ? "OLD" : "NEW";
    return {
      table: "jobs",
      event,
      when: `${row}.type IN (${jobTypes})${event === "UPDATE" ? ` OR OLD.type IN (${jobTypes})` : ""}`,
      topic: `'jobs:' || ${row}.type`,
    };
  }),
  // Progress writes to a running merge are frequent and change nothing retained.
  ...(["INSERT", "UPDATE", "DELETE"] as const).map((event) => ({
    table: "jobs",
    event,
    ...(event === "UPDATE"
      ? { columns: ["type", "status", "state_json"] }
      : {}),
    when:
      event === "INSERT"
        ? "NEW.type = 'merge-series'"
        : event === "DELETE"
          ? "OLD.type = 'merge-series'"
          : "OLD.type = 'merge-series' OR NEW.type = 'merge-series'",
    topic: "'merge_state'",
  })),
];

/**
 * Install change tracking on a freshly opened connection. Every revision read
 * afterwards is newer than anything memoized against an earlier connection.
 */
export function trackChanges(sqlite: Database.Database): void {
  installedAt = ++sequence;
  sqlite.function("htosho_changed", { deterministic: false }, changed);
  TRIGGERS.forEach((trigger, index) => {
    sqlite.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS htosho_revision_${index}
       AFTER ${trigger.event}${trigger.columns ? ` OF ${trigger.columns.join(", ")}` : ""} ON main.${trigger.table}
       ${trigger.when ? `WHEN ${trigger.when}` : ""}
       BEGIN SELECT htosho_changed(${trigger.topic}, ${trigger.series ?? "NULL"}); END`
    );
  });
}

/** The latest write to any of `topics`; equal values mean nothing changed in between. */
export function topicRevision(...topics: TrackedTopic[]): number {
  let latest = installedAt;
  for (const topic of topics)
    latest = Math.max(latest, topicChanges.get(topic) ?? 0);
  return latest;
}

/** The latest write to one series' match, Field Policy or stored provider update. */
export function seriesRevision(seriesId: number): number {
  return Math.max(installedAt, seriesChanges.get(seriesId) ?? 0);
}
