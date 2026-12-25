import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { SQL } from "drizzle-orm";
import type { InstallMode } from "../contracts/appUpdate.js";
import { DOUJIN_SOURCES, type DoujinSource } from "../contracts/doujin.js";
import { hasFields, parseJson } from "../contracts/guards.js";
import {
  MAX_REPORTED_MAPPINGS,
  NO_IMAGE,
  USAGE_REPORT_SCHEMA,
  followBand,
  isInstallId,
  isUsageVersion,
  sizeBand,
  usageArch,
  usagePlatform,
  type UsageReport,
} from "../contracts/usageReport.js";
import { DATA_DIR, getDb, schema } from "../db/index.js";
import { errMsg } from "../lib/errors.js";
import { appUpdateManager } from "./appUpdate.js";
import {
  getEhentaiAccountSite,
  isAccountConfigured,
} from "./ehentaiAccount.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import {
  getDownloaderSettings,
  getKavitaConnection,
  getMatchRefreshIntervalDays,
  getNotificationSettings,
  getPollIntervalHours,
  getProviderSettings,
  getSendUsageData,
  usageNoticeState,
} from "./settings.js";

/**
 * Where reports go: H-Tosho's entry in the shared usage Worker. Released
 * installs keep sending here, so the address must never change. No report is
 * sent while it is empty.
 */
export const USAGE_REPORT_URL = "https://usage.hiranet.de/v1/h-tosho/reports";
/** This install's random ID and when its last report was accepted. Deleted when reports are off. */
export const USAGE_REPORT_FILE = path.join(DATA_DIR, "usage-report.json");

const REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A server that restarts in a loop, or is started only to try it, sends nothing in its first minutes. */
const FIRST_CHECK_DELAY_MS = 10 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;
const TURN_OFF_HINT = "Settings → Account → Usage data";

interface UsageState {
  install_id: string;
  /** When the Worker last accepted a report, in milliseconds since the epoch. */
  last_report: number | null;
}

/** What the running process knows about itself; everything else in a report comes from the settings and database. */
export interface RunningFacts {
  version: string;
  install_mode: InstallMode;
  /** The Docker image's version, or null outside Docker. */
  image_version: string | null;
  arch: string;
  platform: string;
  node_major: number;
}

function runningFacts(): RunningFacts {
  return {
    version: appUpdateManager.getCurrentVersion(),
    install_mode: appUpdateManager.getInstallMode(),
    image_version:
      appUpdateManager.getInstallMode() === "docker"
        ? appUpdateManager.getCurrentVersion()
        : null,
    arch: process.arch,
    platform: process.platform,
    node_major: Number(process.versions.node.split(".")[0]),
  };
}

/** `DO_NOT_TRACK` set to anything but `0` or `false` turns reports off, whatever the setting says. */
function doNotTrack(env: NodeJS.ProcessEnv): boolean {
  const value = (env.DO_NOT_TRACK ?? "").trim().toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
}

/** Why no report may be sent, or null when one may. */
export function usageReportsOff(
  enabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
  endpoint: string = USAGE_REPORT_URL
): string | null {
  if (!enabled) return "turned off in Settings";
  if (doNotTrack(env)) return "DO_NOT_TRACK is set";
  if (!endpoint) return "no endpoint is set";
  return null;
}

export function showUsageNotice(): boolean {
  return (
    usageReportsOff(getSendUsageData()) === null &&
    usageNoticeState() !== "dismissed"
  );
}

/** Rows of `table` matching `where`. */
function countRows(table: SQLiteTable, where?: SQL): number {
  const row = getDb()
    .select({ count: sql<number>`count(*)` })
    .from(table)
    .where(where)
    .get();
  return row?.count ?? 0;
}

/** Doujin Providers with a download in the history or a followed search. */
function doujinSourcesInUse(): Set<DoujinSource> {
  const db = getDb();
  const used = new Set(
    [
      ...db
        .selectDistinct({ source: schema.downloadQueue.source })
        .from(schema.downloadQueue)
        .all(),
      ...db
        .selectDistinct({ source: schema.watchedSearches.source })
        .from(schema.watchedSearches)
        .all(),
    ].map((row) => row.source)
  );
  return new Set(DOUJIN_SOURCES.filter((source) => used.has(source)));
}

const isVersionOr = (value: string | null, fallback: string): string =>
  value !== null && isUsageVersion(value) ? value : fallback;

/**
 * The report for this install. It names which features are in use, as flags,
 * bands and small counts: never an address, name, key, query, title or path.
 */
export function buildUsageReport(
  installId: string,
  facts: RunningFacts = runningFacts(),
  env: NodeJS.ProcessEnv = process.env
): UsageReport {
  const kavita = getKavitaConnection();
  const connectionKey = kavitaConnectionKey(kavita.baseUrl);
  const providers = getProviderSettings();
  const providerOn = (id: string, needsCredentials = false): boolean => {
    const setting = providers[id];
    if (!setting?.enabled) return false;
    return (
      !needsCredentials ||
      Object.values(setting.credentials).some((value) => value.trim() !== "")
    );
  };
  const downloader = getDownloaderSettings();
  const notifications = getNotificationSettings();
  const sources = doujinSourcesInUse();
  const ehentaiAccount = isAccountConfigured() ? getEhentaiAccountSite() : null;
  return {
    schema: USAGE_REPORT_SCHEMA,
    install_id: installId,
    version: isVersionOr(facts.version, "0.0.0"),
    install_mode: facts.install_mode,
    image_version: isVersionOr(facts.image_version, NO_IMAGE),
    arch: usageArch(facts.arch),
    platform: usagePlatform(facts.platform),
    node_major: Math.min(Math.max(0, Math.trunc(facts.node_major) || 0), 999),
    kavita: Boolean(kavita.baseUrl && kavita.apiKey),
    anilist: providerOn("anilist"),
    mangadex: providerOn("mangadex"),
    myanimelist: providerOn("myanimelist", true),
    matched_series: sizeBand(
      countRows(
        schema.seriesMatches,
        inArray(schema.seriesMatches.status, ["matched", "syncing"])
      )
    ),
    auto_scan: getPollIntervalHours() > 0,
    match_refresh: getMatchRefreshIntervalDays() > 0,
    library_path_mappings: Math.min(
      downloader.libraryPathMappings?.length ?? 0,
      MAX_REPORTED_MAPPINGS
    ),
    download_folder: downloader.downloadDirectory.trim() !== "",
    download_format: downloader.format,
    downloaded_galleries: sizeBand(
      countRows(
        schema.downloadQueue,
        eq(schema.downloadQueue.status, "completed")
      )
    ),
    hitomi: sources.has("hitomi"),
    nhentai: sources.has("nhentai"),
    ehentai: sources.has("ehentai"),
    ehentai_account: ehentaiAccount ?? "none",
    nhentai_api_key: Boolean(
      downloader.nhentaiApiKey.trim() || env.NHENTAI_API_KEY?.trim()
    ),
    followed_searches: followBand(countRows(schema.watchedSearches)),
    better_edition_search:
      countRows(
        schema.betterEditionSearched,
        eq(schema.betterEditionSearched.connectionKey, connectionKey)
      ) > 0,
    protected_fields:
      countRows(
        schema.seriesFieldPolicies,
        and(
          eq(schema.seriesFieldPolicies.connectionKey, connectionKey),
          ne(schema.seriesFieldPolicies.lockedFieldsJson, "[]")
        )
      ) > 0,
    discord: Boolean(
      notifications.discord.enabled && notifications.discord.webhookUrl
    ),
    cover_history: env.HTOSHO_COVER_HISTORY_LIMIT_MIB !== undefined,
    update_checks: env.HTOSHO_UPDATE_CHECK_DISABLED !== "1",
  };
}

function readState(): UsageState | null {
  let stored: unknown;
  try {
    stored = parseJson(fs.readFileSync(USAGE_REPORT_FILE, "utf8"));
  } catch {
    return null;
  }
  if (!hasFields(stored, { install_id: "string" })) return null;
  if (!isInstallId(stored.install_id)) return null;
  const last = hasFields(stored, { last_report: "number" })
    ? stored.last_report
    : null;
  return {
    install_id: stored.install_id,
    last_report: Number.isSafeInteger(last) ? last : null,
  };
}

/** Written whole, then moved into place, readable only by its owner where the platform allows. */
function writeState(state: UsageState): void {
  fs.mkdirSync(path.dirname(USAGE_REPORT_FILE), { recursive: true });
  const temporary = `${USAGE_REPORT_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temporary, USAGE_REPORT_FILE);
}

/** Deletes this install's ID, so reports turned on again later come from a new one. Never throws. */
export function forgetUsageInstall(reason: string): void {
  try {
    if (!fs.existsSync(USAGE_REPORT_FILE)) return;
    fs.rmSync(USAGE_REPORT_FILE, { force: true });
    console.log(
      `[h-tosho] Anonymous usage reports are off (${reason}); this install's usage ID was deleted`
    );
  } catch (error) {
    console.warn(
      `[h-tosho] Could not delete the anonymous usage ID: ${errMsg(error)}`
    );
  }
}

export type UsageReportOutcome = "sent" | "not_due" | "off" | "failed";

export interface UsageReportOptions {
  /** Defaults to the saved **Send anonymous usage data** setting. */
  enabled?: boolean;
  endpoint?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: number;
  facts?: RunningFacts;
}

/** A failure is logged once until a report gets through, so an install that cannot reach the Worker stays quiet. */
let failureLogged = false;

/**
 * Sends this install's report when reports are on and none was accepted in
 * the last 24 hours. Makes the install's ID on first use and deletes it when
 * reports are off. Never throws: a report that fails is tried again on the
 * next check.
 */
export async function reportUsage(
  options: UsageReportOptions = {}
): Promise<UsageReportOutcome> {
  const endpoint = options.endpoint ?? USAGE_REPORT_URL;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  try {
    const off = usageReportsOff(
      options.enabled ?? getSendUsageData(),
      env,
      endpoint
    );
    if (off) {
      forgetUsageInstall(off);
      return "off";
    }
    if (usageNoticeState() === "waiting") return "not_due";
    let state = readState();
    if (!state) {
      state = { install_id: randomUUID(), last_report: null };
      writeState(state);
    }
    if (
      state.last_report !== null &&
      state.last_report <= now &&
      now - state.last_report < REPORT_INTERVAL_MS
    )
      return "not_due";
    const report = buildUsageReport(state.install_id, options.facts, env);
    const response = await (options.fetch ?? fetch)(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": `H-Tosho/${report.version}`,
      },
      body: JSON.stringify(report),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // The answer's body is never read; release the connection.
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    // Turned off while the report was on its way: keep no ID.
    if (options.enabled === undefined && !getSendUsageData()) return "off";
    writeState({ install_id: state.install_id, last_report: now });
    failureLogged = false;
    console.log(
      `[h-tosho] Sent the anonymous usage report; turn it off under ${TURN_OFF_HINT}`
    );
    return "sent";
  } catch (error) {
    if (!failureLogged)
      console.log(
        `[h-tosho] Anonymous usage report not sent: ${errMsg(error)}`
      );
    failureLogged = true;
    return "failed";
  }
}

/** Checks hourly, from 10 minutes after startup, whether a report is due. Stopped at shutdown. */
export function startUsageReports(): () => void {
  let running = false;
  const check = (): void => {
    if (running) return;
    running = true;
    void reportUsage().finally(() => {
      running = false;
    });
  };
  let interval: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    check();
    interval = setInterval(check, CHECK_INTERVAL_MS);
    interval.unref();
  }, FIRST_CHECK_DELAY_MS);
  first.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}
