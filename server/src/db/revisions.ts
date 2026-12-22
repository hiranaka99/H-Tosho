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
  | "library_overrides"
  | "match_updates"
  | "sync_history"
  /** Rows that are, or were, completed downloads: only they are activity. */
  | "completed_downloads"
  /** One per Task type Home shows: `jobs:<type>`. */
  | `jobs:${HomeJobType}`;

/**
 * A topic another module tracks with `trackTopic`, which also names the rows
 * it covers, so this module stays free of that module's tables and types.
 */
export type ModuleTopic = `module:${string}`;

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
/** The connection tracking was last installed on. */
let trackedConnection: Database.Database | null = null;
const topicChanges = new Map<string, number>();
const seriesChanges = new Map<number, number>();
const rowListeners = new Map<string, (id: number) => void>();

function changed(topic: unknown, id: unknown): null {
  const at = ++sequence;
  if (typeof topic === "string") topicChanges.set(topic, at);
  if (typeof id === "number" || typeof id === "bigint") {
    const listener =
      typeof topic === "string" ? rowListeners.get(topic) : undefined;
    if (listener) listener(Number(id));
    else seriesChanges.set(Number(id), at);
  }
  return null;
}

export interface Trigger {
  table: string;
  event: "INSERT" | "UPDATE" | "DELETE";
  /** For an UPDATE: only writes to these columns are reported. */
  columns?: string[];
  /** SQL condition on `NEW` / `OLD`; without it every write is reported. */
  when?: string;
  /** SQL for the topic; a series column also records a series change. */
  topic: string;
  series?: string;
  /** SQL expression for a module row listener. */
  rowId?: string;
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
  ...rowTriggers("library_overrides"),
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
];

/** Triggers other modules registered with `trackTopic`, by trigger name. */
const moduleTriggers = new Map<string, Trigger>();

function installTrigger(
  sqlite: Database.Database,
  name: string,
  trigger: Trigger
): void {
  sqlite.exec(
    `CREATE TEMP TRIGGER IF NOT EXISTS ${name}
     AFTER ${trigger.event}${trigger.columns ? ` OF ${trigger.columns.join(", ")}` : ""} ON main.${trigger.table}
     ${trigger.when ? `WHEN ${trigger.when}` : ""}
     BEGIN SELECT htosho_changed(${trigger.topic}, ${trigger.series ?? trigger.rowId ?? "NULL"}); END`
  );
}

/**
 * Install change tracking on a freshly opened connection. Every revision read
 * afterwards is newer than anything memoized against an earlier connection.
 */
export function trackChanges(sqlite: Database.Database): void {
  installedAt = ++sequence;
  trackedConnection = sqlite;
  sqlite.function("htosho_changed", { deterministic: false }, changed);
  TRIGGERS.forEach((trigger, index) =>
    installTrigger(sqlite, `htosho_revision_${index}`, trigger)
  );
  for (const [name, trigger] of moduleTriggers)
    installTrigger(sqlite, name, trigger);
}

/**
 * The seam for a module that memoizes its own rows: report every write
 * `triggers` match as a change to `topic`, on the open connection and every
 * later one. Each trigger's `topic` SQL is set to `topic`. Registering bumps
 * the topic, so nothing memoized before the triggers existed is reused.
 * An optional row listener receives the trigger's `rowId` even if a write
 * later rolls back. Use it to mark a row for rereading.
 */
export function trackTopic(
  topic: ModuleTopic,
  triggers: Omit<Trigger, "topic" | "series">[],
  onRowChange?: (id: number) => void
): void {
  if (!/^module:[a-z_]+$/.test(topic))
    throw new Error(`Invalid tracked topic: ${topic}`);
  if (onRowChange) rowListeners.set(topic, onRowChange);
  triggers.forEach((trigger, index) => {
    const name = `htosho_${topic.slice("module:".length)}_${index}`;
    const registered: Trigger = { ...trigger, topic: `'${topic}'` };
    moduleTriggers.set(name, registered);
    if (trackedConnection?.open)
      installTrigger(trackedConnection, name, registered);
  });
  topicChanges.set(topic, ++sequence);
}

/** The latest write to any of `topics`; equal values mean nothing changed in between. */
export function topicRevision(
  ...topics: (TrackedTopic | ModuleTopic)[]
): number {
  let latest = installedAt;
  for (const topic of topics)
    latest = Math.max(latest, topicChanges.get(topic) ?? 0);
  return latest;
}

/** The latest write to one series' match, Field Policy or stored provider update. */
export function seriesRevision(seriesId: number): number {
  return Math.max(installedAt, seriesChanges.get(seriesId) ?? 0);
}
