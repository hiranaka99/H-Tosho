import { and, eq } from "drizzle-orm";
import { kavitaConnectionKey } from "./kavitaState.js";
import { moveKavitaServer, switchKavitaState } from "./kavitaServerMove.js";
import { getDb, schema } from "../db/index.js";
import { allProviderIds, getProvider } from "../providers/registry.js";
import type { MediaType, ProviderCredentials } from "../providers/types.js";
import type { KavitaLibrary } from "../kavita/types.js";
import type { LibraryContentType } from "../contracts/libraryContentType.js";
import path from "node:path";
import type { LibraryPathMapping } from "../kavita/libraryPaths.js";
import { hasDotSegment, remoteRootKey } from "../kavita/remoteRoots.js";
import { createHash } from "node:crypto";
import {
  isDoujinFeatures,
  type DoujinFeatures,
} from "../contracts/doujinFeatures.js";
import type { NotificationSettings } from "../contracts/notifications.js";
import {
  isTitleLanguage,
  type TitleLanguage,
} from "../contracts/titleLanguage.js";
import {
  hasFields,
  isRecord,
  isStringArray,
  parseJson,
  parseJsonRecord,
  readField,
} from "../contracts/guards.js";

export interface KavitaConnection {
  baseUrl: string;
  apiKey: string;
  /** The ID the Kavita installation at this address reported; absent until it has. */
  installId?: string;
}

export interface ProviderSetting {
  providerId: string;
  enabled: boolean;
  credentials: ProviderCredentials;
}

export interface LibraryOverride {
  libraryId: number;
  contentType?: LibraryContentType;
  priority: string[];
  autoMatch: boolean;
  /** Per-library title language override, or null to follow the global setting. */
  titleLanguage?: TitleLanguage | null;
}

/** The stored Kavita connection; a malformed record reads as not configured. */
function parseKavitaConnection(json: string): KavitaConnection {
  const stored = parseJson(json);
  if (!hasFields(stored, { baseUrl: "string", apiKey: "string" }))
    return { baseUrl: "", apiKey: "" };
  return {
    baseUrl: stored.baseUrl,
    apiKey: stored.apiKey,
    ...(hasFields(stored, { installId: "string" })
      ? { installId: stored.installId }
      : {}),
  };
}

/** Stored credentials: the string fields of a stored object. */
function parseCredentials(json: string): ProviderCredentials {
  const stored = parseJsonRecord(json) ?? {};
  return Object.fromEntries(
    Object.entries(stored).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
}

/*
 * Write-invalidated read-through caches for the settings getters. Only
 * tables/keys this module exclusively writes are cached (grep-verified):
 * foreign key_value_store keys ('app-auth' in auth.ts, the recommendation
 * rows in recommendations.ts) stay uncached, and executor.ts deletes
 * library_overrides through clearLibraryOverrides below, so no writer
 * bypasses the invalidation.
 *
 * Read-through: load on a miss, clone on a hit so a caller can never mutate
 * the cached value (every getter used to return a fresh parse per call).
 */
function settingCache<T>(clone: (v: T) => T, load: () => T) {
  let cached: { value: T } | undefined;
  return {
    get(): T {
      cached ??= { value: load() };
      return clone(cached.value);
    },
    clear(): void {
      cached = undefined;
    },
  };
}

/** `settingCache` for a setting stored once per key, such as per library. */
function keyedSettingCache<K, T>(clone: (v: T) => T, load: (key: K) => T) {
  const cached = new Map<K, { value: T }>();
  return {
    get(key: K): T {
      let entry = cached.get(key);
      if (!entry) {
        entry = { value: load(key) };
        cached.set(key, entry);
      }
      return clone(entry.value);
    },
    clear(key?: K): void {
      if (key === undefined) cached.clear();
      else cached.delete(key);
    },
  };
}
const providerPrioritiesSetting = settingCache<string[]>(
  (v) => [...v],
  () => {
    const db = getDb();
    const rows = db.select().from(schema.providerPriorities).all();
    if (rows.length === 0) return allProviderIds();
    const map = new Map(rows.map((r) => [r.providerId, r.position]));
    const known = allProviderIds()
      .filter((id) => map.has(id))
      .toSorted((a, b) => (map.get(a) ?? 0) - (map.get(b) ?? 0));
    // Providers added to the registry after priorities were last saved have no
    // stored position; append them in canonical order so they are still tried
    // (at the end) instead of being silently excluded from matching.
    for (const id of allProviderIds()) {
      if (!map.has(id)) known.push(id);
    }
    return known;
  }
);

/** Ordered global provider priorities. */
export function getProviderPriorities(): string[] {
  return providerPrioritiesSetting.get();
}

export function setProviderPriorities(orderedIds: string[]): void {
  const db = getDb();
  db.transaction((tx) => {
    tx.delete(schema.providerPriorities).run();
    for (const [i, id] of orderedIds.entries())
      tx.insert(schema.providerPriorities)
        .values({ providerId: id, position: i })
        .run();
  });
  providerPrioritiesSetting.clear();
  libraryOverrideSetting.clear();
}

const kavitaConnectionSetting = settingCache<KavitaConnection>(
  (v) => ({ ...v }),
  () => {
    const db = getDb();
    const row = db
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "kavita"))
      .get();
    if (!row) return { baseUrl: "", apiKey: "" };
    return parseKavitaConnection(row.valueJson);
  }
);

export function getKavitaConnection(): KavitaConnection {
  return kavitaConnectionSetting.get();
}

function storeKavitaConnection(conn: KavitaConnection): void {
  const valueJson = JSON.stringify(conn);
  getDb()
    .insert(schema.keyValueStore)
    .values({ key: "kavita", valueJson })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson },
    })
    .run();
}

/**
 * Save the connection. At a new address, `sameServer` decides whether the
 * records of the connected server move there with it or stay with the old
 * address; by default they move when both report the same installation ID.
 * Returns whether they moved.
 */
export function setKavitaConnection(
  conn: KavitaConnection,
  sameServer?: boolean
): boolean {
  const previous = getKavitaConnection();
  const from = kavitaConnectionKey(previous.baseUrl);
  const to = kavitaConnectionKey(conn.baseUrl);
  const moves =
    from !== "" &&
    to !== "" &&
    from !== to &&
    (sameServer ??
      (conn.installId !== undefined && conn.installId === previous.installId));
  // A save that could not ask Kavita keeps the ID this address reported before.
  let installId =
    conn.installId ?? (from === to ? previous.installId : undefined);
  getDb().transaction(() => {
    if (moves) moveKavitaServer(from, to, conn.installId ?? previous.installId);
    else {
      const restoredId = switchKavitaState(previous, conn);
      installId ??= restoredId;
    }
    storeKavitaConnection({
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      ...(installId === undefined ? {} : { installId }),
    });
  });
  libraryOverrideSetting.clear();
  kavitaConnectionSetting.clear();
  notifySettingChange("kavita-connection");
  return moves;
}

/**
 * Keep the installation ID the connected Kavita reported, so it is recognized
 * when it moves to another address. An answer from an address that is no
 * longer the saved one is ignored.
 */
export function rememberKavitaInstallId(
  baseUrl: string,
  installId: string | undefined
): void {
  const conn = getKavitaConnection();
  if (
    !installId ||
    // A status poll may learn an ID, but only a connection save may switch installations.
    conn.installId !== undefined ||
    kavitaConnectionKey(baseUrl) !== kavitaConnectionKey(conn.baseUrl)
  )
    return;
  storeKavitaConnection({ ...conn, installId });
  kavitaConnectionSetting.clear();
}

const providerSettingsSetting = settingCache<Record<string, ProviderSetting>>(
  (v) => structuredClone(v),
  () => {
    const db = getDb();
    const out: Record<string, ProviderSetting> = {};
    // One read for every provider instead of one query per provider.
    const rows = new Map(
      db
        .select()
        .from(schema.providerCredentials)
        .all()
        .map((row) => [row.providerId, row] as const)
    );
    for (const p of allProviderIds()) {
      const row = rows.get(p);
      out[p] = {
        providerId: p,
        enabled: row?.enabled ?? true,
        credentials: row ? parseCredentials(row.credentialsJson) : {},
      };
    }
    return out;
  }
);

export function getProviderSettings(): Record<string, ProviderSetting> {
  return providerSettingsSetting.get();
}

export function setProviderSetting(
  providerId: string,
  setting: Partial<ProviderSetting>
): void {
  const existing = getProviderSettings()[providerId] ?? {
    providerId,
    enabled: true,
    credentials: {},
  };
  const merged: ProviderSetting = {
    providerId,
    enabled: setting.enabled ?? existing.enabled,
    credentials: setting.credentials ?? existing.credentials,
  };
  const db = getDb();
  db.insert(schema.providerCredentials)
    .values({
      providerId,
      credentialsJson: JSON.stringify(merged.credentials),
      enabled: merged.enabled,
    })
    .onConflictDoUpdate({
      target: schema.providerCredentials.providerId,
      set: {
        credentialsJson: JSON.stringify(merged.credentials),
        enabled: merged.enabled,
      },
    })
    .run();
  providerSettingsSetting.clear();
}

/** Credentials map for the auto-matcher (enabled providers only). */
export function getCredentialMap(): {
  credentials: Record<string, ProviderCredentials>;
  enabledProviders: string[];
} {
  const settings = getProviderSettings();
  const credentials: Record<string, ProviderCredentials> = {};
  const enabledProviders: string[] = [];
  for (const [id, s] of Object.entries(settings)) {
    if (s.enabled) {
      enabledProviders.push(id);
      credentials[id] = s.credentials;
    }
  }
  return { credentials, enabledProviders };
}

// JSON null follows the global order. An explicit list (even []) stays local.
function libraryPriority(json: string) {
  const priority = parseJson(json);
  return priority === null ? getProviderPriorities() : priority;
}

// Per-library key: read once per series inside the match loop.
const libraryOverrideSetting = keyedSettingCache<
  number,
  LibraryOverride | null
>(
  (v) => structuredClone(v),
  (libraryId) => {
    const db = getDb();
    const row = db
      .select()
      .from(schema.libraryOverrides)
      .where(eq(schema.libraryOverrides.libraryId, libraryId))
      .get();
    if (!row) return null;
    const priority = libraryPriority(row.priorityJson);
    // A malformed override falls back to the global priorities.
    if (!isStringArray(priority)) return null;
    return {
      libraryId,
      priority,
      autoMatch: row.autoMatch,
      titleLanguage: isTitleLanguage(row.titleLanguage)
        ? row.titleLanguage
        : null,
      contentType: row.contentType,
    };
  }
);

export function getLibraryOverride(libraryId: number): LibraryOverride | null {
  return libraryOverrideSetting.get(libraryId);
}

function discardSuggestionsOnTypeChange(
  libraryId: number,
  next: LibraryContentType | undefined
) {
  if (
    next === undefined ||
    next === (getLibraryOverride(libraryId)?.contentType ?? "automatic")
  )
    return;
  const table = schema.matchSuggestions;
  getDb()
    .delete(table)
    .where(
      and(
        eq(
          table.connectionKey,
          kavitaConnectionKey(getKavitaConnection().baseUrl)
        ),
        eq(table.libraryId, libraryId)
      )
    )
    .run();
}

export function setLibraryOverride(
  lib: Omit<LibraryOverride, "priority"> & { priority?: string[] }
): void {
  const db = getDb();
  const priorityJson = JSON.stringify(lib.priority);
  discardSuggestionsOnTypeChange(lib.libraryId, lib.contentType);
  db.insert(schema.libraryOverrides)
    .values({
      libraryId: lib.libraryId,
      priorityJson: priorityJson ?? "null",
      autoMatch: lib.autoMatch,
      titleLanguage: lib.titleLanguage,
      contentType: lib.contentType,
    })
    .onConflictDoUpdate({
      target: schema.libraryOverrides.libraryId,
      set: {
        priorityJson,
        autoMatch: lib.autoMatch,
        titleLanguage: lib.titleLanguage,
        contentType: lib.contentType,
      },
    })
    .run();
  libraryOverrideSetting.clear(lib.libraryId);
}

/** Effective provider order for a library (override-aware, enabled providers only). */
export function providerOrderFor(
  libraryId?: number,
  enabledProviders?: string[]
): string[] {
  // Callers that already fetched the credential map may pass its enabled list
  // to avoid a second full scan of the provider settings.
  const enabled = enabledProviders ?? getCredentialMap().enabledProviders;
  const base =
    libraryId !== undefined
      ? (getLibraryOverride(libraryId)?.priority ?? getProviderPriorities())
      : getProviderPriorities();
  return base.filter((id) => enabled.includes(id));
}

export function clearLibraryOverrides(libraryIds: number[]): void {
  const db = getDb();
  for (const id of libraryIds) {
    discardSuggestionsOnTypeChange(id, "automatic");
    db.delete(schema.libraryOverrides)
      .where(eq(schema.libraryOverrides.libraryId, id))
      .run();
    libraryOverrideSetting.clear(id);
  }
}

export function getAllLibraryOverrides(): LibraryOverride[] {
  const db = getDb();
  const out: LibraryOverride[] = [];
  for (const r of db.select().from(schema.libraryOverrides).all()) {
    const priority = libraryPriority(r.priorityJson);
    if (!isStringArray(priority)) continue; // skip malformed rows rather than crashing the settings page
    out.push({
      libraryId: r.libraryId,
      priority,
      autoMatch: r.autoMatch,
      titleLanguage: isTitleLanguage(r.titleLanguage) ? r.titleLanguage : null,
      contentType: r.contentType,
    });
  }
  return out;
}

const titleLanguageSetting = settingCache<TitleLanguage>(
  (v) => v,
  () => {
    const row = getDb()
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "titleLanguage"))
      .get();
    // Upgraded installs have a stored value (see `keepProviderTitles()`).
    const stored = parseJson(row?.valueJson);
    return isTitleLanguage(stored) ? stored : "english";
  }
);

/** The title language the user chose in Settings. */
export function getTitleLanguage(): TitleLanguage {
  return titleLanguageSetting.get();
}

export function setTitleLanguage(language: TitleLanguage): void {
  const valueJson = JSON.stringify(language);
  getDb()
    .insert(schema.keyValueStore)
    .values({ key: "titleLanguage", valueJson })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson },
    })
    .run();
  titleLanguageSetting.clear();
}

/**
 * The title language for a library's series. Everything that proposes or
 * writes a provider title asks here: the library's own override when set,
 * otherwise the global setting.
 */
export function titleLanguageFor(libraryId?: number): TitleLanguage {
  if (libraryId !== undefined) {
    const override = getLibraryOverride(libraryId)?.titleLanguage;
    if (override) return override;
  }
  return getTitleLanguage();
}

/** All matching paths use the library's type. Other formats keep an unrestricted search. */
export function matchingLibrary(library: KavitaLibrary | undefined): {
  name: string;
  type?: MediaType;
} {
  if (!library) throw new Error("Could not find the series' library in Kavita");
  const { name } = library;
  const override = getLibraryOverride(library.id)?.contentType;
  const mediaFormat =
    !override || override === "automatic" ? library.mediaFormat : override;
  if (mediaFormat === "light-novel") return { name, type: "NOVEL" };
  if (mediaFormat === "manga") return { name, type: "MANGA" };
  return { name };
}

const DEFAULT_POLL_INTERVAL_HOURS = 12;
export const MAX_POLL_INTERVAL_HOURS = 24 * 24;

const pollIntervalSetting = settingCache<number>(
  (v) => v,
  () => {
    const db = getDb();
    const row = db
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "pollIntervalHours"))
      .get();
    if (!row) return DEFAULT_POLL_INTERVAL_HOURS;
    const parsed = Number(parseJson(row.valueJson) ?? null);
    return Number.isFinite(parsed) && parsed >= 0
      ? Math.min(parsed, MAX_POLL_INTERVAL_HOURS)
      : DEFAULT_POLL_INTERVAL_HOURS;
  }
);

/** Polling interval (hours) for detecting new series in Kavita. 0 disables. */
export function getPollIntervalHours(): number {
  return pollIntervalSetting.get();
}

export function setPollIntervalHours(hours: number): void {
  const safeHours = Math.min(Math.max(0, hours), MAX_POLL_INTERVAL_HOURS);
  const db = getDb();
  db.insert(schema.keyValueStore)
    .values({ key: "pollIntervalHours", valueJson: JSON.stringify(safeHours) })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson: JSON.stringify(safeHours) },
    })
    .run();
  pollIntervalSetting.clear();
  notifySettingChange("poll-interval");
}

const DEFAULT_MATCH_REFRESH_INTERVAL_DAYS = 7;
export const MAX_MATCH_REFRESH_INTERVAL_DAYS = 60;

const matchRefreshIntervalSetting = settingCache<number>(
  (v) => v,
  () => {
    const row = getDb()
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "matchRefreshIntervalDays"))
      .get();
    if (!row) return DEFAULT_MATCH_REFRESH_INTERVAL_DAYS;
    const parsed = Number(parseJson(row.valueJson) ?? null);
    return Number.isInteger(parsed) && parsed >= 0
      ? Math.min(parsed, MAX_MATCH_REFRESH_INTERVAL_DAYS)
      : DEFAULT_MATCH_REFRESH_INTERVAL_DAYS;
  }
);

/** Days between scheduled provider refreshes of matched series. 0 disables. */
export function getMatchRefreshIntervalDays(): number {
  return matchRefreshIntervalSetting.get();
}

export function setMatchRefreshIntervalDays(days: number): void {
  const safeDays = Math.min(
    Math.max(0, Math.round(days)),
    MAX_MATCH_REFRESH_INTERVAL_DAYS
  );
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: "matchRefreshIntervalDays",
      valueJson: JSON.stringify(safeDays),
    })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson: JSON.stringify(safeDays) },
    })
    .run();
  matchRefreshIntervalSetting.clear();
  notifySettingChange("match-refresh-interval");
}

const DEFAULT_WATCHED_SEARCH_INTERVAL_MINUTES = 15;
export const MAX_WATCHED_SEARCH_INTERVAL_MINUTES = 24 * 60;

const watchedSearchIntervalSetting = settingCache<number>(
  (v) => v,
  () => {
    const db = getDb();
    const row = db
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "watchedSearchIntervalMinutes"))
      .get();
    if (!row) return DEFAULT_WATCHED_SEARCH_INTERVAL_MINUTES;
    const parsed = Number(parseJson(row.valueJson) ?? null);
    return Number.isFinite(parsed) && parsed >= 0
      ? Math.min(parsed, MAX_WATCHED_SEARCH_INTERVAL_MINUTES)
      : DEFAULT_WATCHED_SEARCH_INTERVAL_MINUTES;
  }
);

/** Interval (minutes) at which watched searches are re-checked. 0 disables auto-checks. */
export function getWatchedSearchIntervalMinutes(): number {
  return watchedSearchIntervalSetting.get();
}

export function setWatchedSearchIntervalMinutes(minutes: number): void {
  const safeMinutes = Math.min(
    Math.max(0, minutes),
    MAX_WATCHED_SEARCH_INTERVAL_MINUTES
  );
  const db = getDb();
  db.insert(schema.keyValueStore)
    .values({
      key: "watchedSearchIntervalMinutes",
      valueJson: JSON.stringify(safeMinutes),
    })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson: JSON.stringify(safeMinutes) },
    })
    .run();
  watchedSearchIntervalSetting.clear();
  notifySettingChange("watched-search-interval");
}

const sendUsageDataSetting = settingCache<boolean>(
  (v) => v,
  () => {
    const row = getDb()
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "sendUsageData"))
      .get();
    // On unless the user turned it off, including on installs from before the setting.
    return parseJson(row?.valueJson) !== false;
  }
);

/** Whether the anonymous usage report (`services/usageReport.ts`) may be sent. On by default. */
export function getSendUsageData(): boolean {
  return sendUsageDataSetting.get();
}

export function usageNoticeState(): "waiting" | "ready" | "dismissed" {
  const row = getDb()
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, "usageNotice"))
    .get();
  const state = parseJson(row?.valueJson);
  return state === "ready" || state === "dismissed" ? state : "waiting";
}

export function markUsageNoticeShown(): void {
  getDb()
    .insert(schema.keyValueStore)
    .values({ key: "usageNotice", valueJson: JSON.stringify("ready") })
    .onConflictDoNothing()
    .run();
}

export function dismissUsageNotice(): void {
  const valueJson = JSON.stringify("dismissed");
  getDb()
    .insert(schema.keyValueStore)
    .values({ key: "usageNotice", valueJson })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson },
    })
    .run();
}

export function setSendUsageData(enabled: boolean): void {
  getDb().transaction(() => {
    const valueJson = JSON.stringify(enabled);
    getDb()
      .insert(schema.keyValueStore)
      .values({ key: "sendUsageData", valueJson })
      .onConflictDoUpdate({
        target: schema.keyValueStore.key,
        set: { valueJson },
      })
      .run();
    if (!enabled) dismissUsageNotice();
  });
  sendUsageDataSetting.clear();
}

const doujinFeaturesSetting = settingCache<DoujinFeatures>(
  (v) => v,
  () => {
    const row = getDb()
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "doujinFeatures"))
      .get();
    // The upgrade stored "on" for installs that already had an account.
    const stored = parseJson(row?.valueJson);
    return isDoujinFeatures(stored) ? stored : "unanswered";
  }
);

/** The user's answer about the doujinshi features. */
export function getDoujinFeatures(): DoujinFeatures {
  return doujinFeaturesSetting.get();
}

/** Whether H-Tosho may contact Doujin Providers: only once the user agreed. */
export function doujinFeaturesOn(): boolean {
  return getDoujinFeatures() === "on";
}

/** Why something that needs a Doujin Provider is refused while the features are off. */
export const DOUJIN_FEATURES_OFF =
  "The doujinshi features are off. Turn them on in Settings → Sources.";

export function setDoujinFeatures(enabled: boolean): DoujinFeatures {
  const next: DoujinFeatures = enabled ? "on" : "off";
  if (getDoujinFeatures() === next) return next;
  const valueJson = JSON.stringify(next);
  getDb()
    .insert(schema.keyValueStore)
    .values({ key: "doujinFeatures", valueJson })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson },
    })
    .run();
  doujinFeaturesSetting.clear();
  notifySettingChange("doujin-features");
  return next;
}

type SettingListener = () => void;
const settingListeners = new Map<string, Set<SettingListener>>();

/** Subscribe to a cached setting changing; returns an unsubscribe function. */
export function onSettingChange(
  key: string,
  listener: SettingListener
): () => void {
  const listeners = settingListeners.get(key);
  if (listeners) listeners.add(listener);
  else settingListeners.set(key, new Set([listener]));
  return () => settingListeners.get(key)?.delete(listener);
}

/** Notify the runtime schedulers immediately when a configured cadence changes. */
function notifySettingChange(key: string): void {
  for (const listener of settingListeners.get(key) ?? []) listener();
}

export type { NotificationSettings } from "../contracts/notifications.js";

export const DEFAULT_NOTIFICATIONS: NotificationSettings = {
  discord: { enabled: false, webhookUrl: "" },
  revision: 0,
  destinationIdentity: "",
};
const destinationIdentity = (url: string) =>
  url ? createHash("sha256").update(url).digest("hex") : "";

/** Legacy stored Discord-only settings remain valid; HTTP writes require revision review. */
export function parseNotificationSettings(
  v: unknown
): NotificationSettings | null {
  if (!isRecord(v)) return null;
  const o = v;
  if (
    Object.keys(o).some(
      (key) => !["discord", "revision", "destinationIdentity"].includes(key)
    )
  )
    return null;
  const discord = o.discord;
  if (
    !isRecord(discord) ||
    Object.keys(discord).some(
      (key) => !["enabled", "webhookUrl"].includes(key)
    ) ||
    typeof discord.enabled !== "boolean" ||
    typeof discord.webhookUrl !== "string"
  )
    return null;
  if (
    o.revision !== undefined &&
    (!Number.isSafeInteger(o.revision) || Number(o.revision) < 0)
  )
    return null;
  return {
    discord: {
      enabled: discord.enabled,
      webhookUrl: discord.webhookUrl.trim(),
    },
    revision: Number(o.revision ?? 0),
    destinationIdentity: destinationIdentity(discord.webhookUrl.trim()),
  };
}

export class NotificationSettingsConflict extends Error {}
const notificationsSetting = settingCache<NotificationSettings>(
  (v) => structuredClone(v),
  () => {
    const db = getDb();
    const row = db
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "notifications"))
      .get();
    const parsed = row
      ? parseNotificationSettings(parseJson(row.valueJson))
      : null;
    return parsed ?? structuredClone(DEFAULT_NOTIFICATIONS);
  }
);

export function getNotificationSettings(): NotificationSettings {
  return notificationsSetting.get();
}

export function setNotificationSettings(
  s: NotificationSettings | { discord: NotificationSettings["discord"] },
  expectedRevision?: number
): NotificationSettings {
  const previous = getNotificationSettings();
  if (expectedRevision !== undefined && expectedRevision !== previous.revision)
    throw new NotificationSettingsConflict(
      "Notification settings changed. Refresh and review the destination again."
    );
  const settings = parseNotificationSettings({ ...previous, ...s });
  if (!settings) throw new Error("Invalid notification settings");
  settings.revision = previous.revision + 1;
  const db = getDb();
  db.insert(schema.keyValueStore)
    .values({ key: "notifications", valueJson: JSON.stringify(settings) })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson: JSON.stringify(settings) },
    })
    .run();
  notificationsSetting.clear();
  notifySettingChange("notifications");
  return settings;
}

/** Output format for downloaded galleries. */
export type DownloadFormat = "cbz" | "folder";

/** Doujinshi downloader configuration. */
export interface DownloaderSettings {
  /** Directory galleries are written to (absolute path). */
  downloadDirectory: string;
  /** Kavita library roots mapped to folders accessible by H-Tosho. */
  libraryPathMappings?: LibraryPathMapping[];
  /** Save as compressed .cbz archive or a raw image folder. */
  format: DownloadFormat;
  /** Max number of galleries downloaded in parallel. */
  maxConcurrentDownloads: number;
  /** Max concurrent image requests within a single gallery. */
  maxImageConcurrency: number;
  /** Delay (ms) between individual image requests to avoid rate limits. */
  requestDelayMs: number;
  /** Legacy preference retained for stored-settings compatibility; downloads now always discover review candidates. */
  autoSyncKavita: boolean;
  /** Optional nhentai.net API key for higher rate limits. Falls back to the NHENTAI_API_KEY env var when empty. */
  nhentaiApiKey: string;
  /** Tag names to exclude from all NHentai searches (e.g. "loli", "big breasts"). */
  nhentaiBannedTags: string[];
  /** Tag names to exclude from all Hitomi searches (e.g. "loli", "artist:foo"). */
  hitomiBannedTags: string[];
  /** Tag names to exclude from all E-Hentai/ExHentai searches (e.g. "loli", "artist:foo"). */
  ehentaiBannedTags: string[];
}

export const DEFAULT_DOWNLOADER: DownloaderSettings = {
  downloadDirectory: "",
  libraryPathMappings: [],
  format: "cbz",
  maxConcurrentDownloads: 2,
  maxImageConcurrency: 4,
  requestDelayMs: 150,
  autoSyncKavita: false,
  nhentaiApiKey: "",
  nhentaiBannedTags: [],
  hitomiBannedTags: [],
  ehentaiBannedTags: [],
};

/**
 * Validate the complete downloader configuration. A `save` (settings screen or
 * API) refuses a mapping whose Kavita root duplicates an earlier one. A `load`
 * of stored settings drops that later mapping instead, as translation never
 * uses it, so an older stored configuration never falls back to the defaults.
 */
export function parseDownloaderSettings(
  value: unknown,
  mode: "save" | "load" = "save"
): DownloaderSettings | null {
  if (!isRecord(value)) return null;
  const s = value;
  const rawMappings =
    s.libraryPathMappings === undefined ? [] : s.libraryPathMappings;
  if (!Array.isArray(rawMappings)) return null;
  const libraryPathMappings: LibraryPathMapping[] = [];
  const roots = new Set<string>();
  for (const m of rawMappings as unknown[]) {
    if (!m || typeof m !== "object") return null;
    const kavitaPath = readField(m, "kavitaPath");
    const localPath = readField(m, "localPath");
    if (
      typeof kavitaPath !== "string" ||
      typeof localPath !== "string" ||
      !(
        path.posix.isAbsolute(kavitaPath.trim()) ||
        path.win32.isAbsolute(kavitaPath.trim())
      ) ||
      !path.isAbsolute(localPath.trim()) ||
      kavitaPath.includes("\0") ||
      localPath.includes("\0") ||
      hasDotSegment(kavitaPath.trim())
    )
      return null;
    const root = remoteRootKey(kavitaPath.trim());
    if (roots.has(root)) {
      if (mode === "save") return null;
      console.warn(
        `[settings] Ignoring the stored Library Path Mapping ${kavitaPath.trim()} → ${localPath.trim()}: its Kavita root is already mapped by an earlier one. Saving the library folders removes it.`
      );
      continue;
    }
    roots.add(root);
    libraryPathMappings.push({
      kavitaPath: kavitaPath.trim(),
      localPath: localPath.trim(),
    });
  }
  if (
    typeof s.downloadDirectory !== "string" ||
    (s.format !== "cbz" && s.format !== "folder") ||
    !Number.isInteger(s.maxConcurrentDownloads) ||
    Number(s.maxConcurrentDownloads) < 1 ||
    Number(s.maxConcurrentDownloads) > 10 ||
    !Number.isInteger(s.maxImageConcurrency) ||
    Number(s.maxImageConcurrency) < 1 ||
    Number(s.maxImageConcurrency) > 20 ||
    !Number.isFinite(s.requestDelayMs) ||
    Number(s.requestDelayMs) < 0 ||
    Number(s.requestDelayMs) > 60_000 ||
    typeof s.autoSyncKavita !== "boolean" ||
    typeof s.nhentaiApiKey !== "string" ||
    !isStringArray(s.nhentaiBannedTags) ||
    !isStringArray(s.hitomiBannedTags) ||
    !isStringArray(s.ehentaiBannedTags)
  )
    return null;
  return {
    downloadDirectory: s.downloadDirectory,
    libraryPathMappings,
    format: s.format,
    maxConcurrentDownloads: Number(s.maxConcurrentDownloads),
    maxImageConcurrency: Number(s.maxImageConcurrency),
    requestDelayMs: Number(s.requestDelayMs),
    autoSyncKavita: s.autoSyncKavita,
    nhentaiApiKey: s.nhentaiApiKey,
    nhentaiBannedTags: s.nhentaiBannedTags,
    hitomiBannedTags: s.hitomiBannedTags,
    ehentaiBannedTags: s.ehentaiBannedTags,
  };
}

const downloaderSetting = settingCache<DownloaderSettings>(
  (v) => structuredClone(v),
  () => {
    const db = getDb();
    const row = db
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "downloader"))
      .get();
    if (!row) return { ...DEFAULT_DOWNLOADER };
    const stored = parseJsonRecord(row.valueJson);
    return (
      parseDownloaderSettings({ ...DEFAULT_DOWNLOADER, ...stored }, "load") ?? {
        ...DEFAULT_DOWNLOADER,
      }
    );
  }
);

export function getDownloaderSettings(): DownloaderSettings {
  return downloaderSetting.get();
}

export function setDownloaderSettings(s: DownloaderSettings): void {
  const db = getDb();
  db.insert(schema.keyValueStore)
    .values({ key: "downloader", valueJson: JSON.stringify(s) })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson: JSON.stringify(s) },
    })
    .run();
  downloaderSetting.clear();
  notifySettingChange("downloader");
}

// ---------------- Recommendations ----------------

export interface RecommendationSettings {
  /** Kavita library ids excluded from the recommendation profile. */
  excludedLibraryIds: number[];
}

const DEFAULT_RECOMMENDATION_SETTINGS: RecommendationSettings = {
  excludedLibraryIds: [],
};

const recommendationsSetting = settingCache<RecommendationSettings>(
  (v) => structuredClone(v),
  () => {
    const db = getDb();
    const row = db
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "recommendations"))
      .get();
    if (!row) return { ...DEFAULT_RECOMMENDATION_SETTINGS };
    const excluded = readField(parseJson(row.valueJson), "excludedLibraryIds");
    return {
      excludedLibraryIds: Array.isArray(excluded)
        ? (excluded as unknown[]).filter(
            (x): x is number => typeof x === "number"
          )
        : [],
    };
  }
);

export function getRecommendationSettings(): RecommendationSettings {
  return recommendationsSetting.get();
}

export function setRecommendationSettings(s: RecommendationSettings): void {
  const db = getDb();
  db.insert(schema.keyValueStore)
    .values({ key: "recommendations", valueJson: JSON.stringify(s) })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson: JSON.stringify(s) },
    })
    .run();
  recommendationsSetting.clear();
}

export { getProvider };
