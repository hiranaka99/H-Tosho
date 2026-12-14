/**
 * The anonymous usage report: what an install sends once a day while **Send
 * anonymous usage data** is on, and the only shape the usage Worker stores.
 * The server builds it and the Worker checks it with these rules, so a field
 * is added in one place. Nothing here may identify a person or reveal a
 * library: no addresses, names, keys, queries, titles, paths or exact counts.
 *
 * Pure: imported by the server and its tests, and copied into the usage
 * Worker's entry for H-Tosho.
 */

import { INSTALL_MODES } from "./appUpdate.js";

export const USAGE_REPORT_SCHEMA = 1;
export const USAGE_ARCHES = ["x64", "arm64", "arm", "other"] as const;
export const USAGE_PLATFORMS = ["linux", "win32", "darwin", "other"] as const;
/** Large counts (series, galleries) are reported as a band, never as the number. */
export const SIZE_BANDS = [
  "0",
  "1-49",
  "50-199",
  "200-499",
  "500-999",
  "1000+",
] as const;
/** Followed searches are fewer, so their bands are narrower. */
export const FOLLOW_BANDS = ["0", "1-9", "10-49", "50-199", "200+"] as const;
/** Library Path Mappings are counted up to 10; `10` means 10 or more. */
export const MAX_REPORTED_MAPPINGS = 10;
export const DOWNLOAD_FORMATS = ["cbz", "folder"] as const;
export const EHENTAI_ACCOUNT_SITES = ["none", "e-hentai", "exhentai"] as const;
/** `image_version` when the install does not run from the Docker image. */
export const NO_IMAGE = "none";

export type SizeBand = (typeof SIZE_BANDS)[number];
export type FollowBand = (typeof FOLLOW_BANDS)[number];

export interface UsageReport {
  schema: typeof USAGE_REPORT_SCHEMA;
  /** A random UUID made on first report and kept in the data directory; turning reports off deletes it. */
  install_id: string;
  /** The running app's version, which an in-app update can move ahead of the image's. */
  version: string;
  /** How H-Tosho was installed, as **App updates** detects it. */
  install_mode: (typeof INSTALL_MODES)[number];
  /** The Docker image's own version, or `none` outside Docker. */
  image_version: string;
  arch: (typeof USAGE_ARCHES)[number];
  platform: (typeof USAGE_PLATFORMS)[number];
  node_major: number;
  /** A Kavita address and Auth Key are saved. */
  kavita: boolean;
  /** Each Metadata Provider is turned on (MyAnimeList: and has a Client ID). */
  anilist: boolean;
  mangadex: boolean;
  myanimelist: boolean;
  /** Series matched to a Metadata Provider on the current Kavita server, as a band. */
  matched_series: SizeBand;
  /** New series are scanned for on a schedule. */
  auto_scan: boolean;
  /** Matched series are refreshed from their provider on a schedule. */
  match_refresh: boolean;
  /** Saved Library Path Mappings, up to 10. */
  library_path_mappings: number;
  /** A download output folder is set. */
  download_folder: boolean;
  download_format: (typeof DOWNLOAD_FORMATS)[number];
  /** Completed downloads in the download history, as a band. */
  downloaded_galleries: SizeBand;
  /** Each Doujin Provider has a download in the history or a followed search. */
  hitomi: boolean;
  nhentai: boolean;
  ehentai: boolean;
  /** Which site a saved E-Hentai account uses, or `none`. */
  ehentai_account: (typeof EHENTAI_ACCOUNT_SITES)[number];
  /** An nHentai API key is saved or set in the environment. */
  nhentai_api_key: boolean;
  /** Followed (watched) searches, as a band. */
  followed_searches: FollowBand;
  /** A Better Edition Search ran within its 30-day memory. */
  better_edition_search: boolean;
  /** Some series has a Protected Field. */
  protected_fields: boolean;
  /** Discord notifications are on with a webhook saved. */
  discord: boolean;
  /** `HTOSHO_COVER_HISTORY_LIMIT_MIB` is set. */
  cover_history: boolean;
  /** Automatic update checks are on (`HTOSHO_UPDATE_CHECK_DISABLED` is not `1`). */
  update_checks: boolean;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** A release version such as `4.7.0` or `4.8.0-beta.1`. */
const VERSION_PATTERN =
  /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const MAX_VERSION_LENGTH = 40;

export const isInstallId = (value: unknown): value is string =>
  typeof value === "string" && UUID_PATTERN.test(value);

export function sizeBand(count: number): SizeBand {
  if (count < 1) return "0";
  if (count < 50) return "1-49";
  if (count < 200) return "50-199";
  if (count < 500) return "200-499";
  if (count < 1000) return "500-999";
  return "1000+";
}

export function followBand(count: number): FollowBand {
  if (count < 1) return "0";
  if (count < 10) return "1-9";
  if (count < 50) return "10-49";
  if (count < 200) return "50-199";
  return "200+";
}

const pick = <const T extends readonly string[]>(
  values: T,
  value: string,
  fallback: T[number]
): T[number] => values.find((item) => item === value) ?? fallback;

export const usageArch = (arch: string): UsageReport["arch"] =>
  pick(USAGE_ARCHES, arch, "other");

export const usagePlatform = (platform: string): UsageReport["platform"] =>
  pick(USAGE_PLATFORMS, platform, "other");

type FieldCheck = (value: unknown) => boolean;

const isBoolean: FieldCheck = (value) => typeof value === "boolean";
export const isUsageVersion = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= MAX_VERSION_LENGTH &&
  VERSION_PATTERN.test(value);
const isCount =
  (max: number): FieldCheck =>
  (value) =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= max;
const isOneOf =
  (values: readonly string[]): FieldCheck =>
  (value) =>
    typeof value === "string" && values.includes(value);

/** Every field a report carries and the rule its value follows; a report with any other field is refused. */
const FIELDS = {
  schema: (value) => value === USAGE_REPORT_SCHEMA,
  install_id: isInstallId,
  version: isUsageVersion,
  install_mode: isOneOf(INSTALL_MODES),
  image_version: (value) => value === NO_IMAGE || isUsageVersion(value),
  arch: isOneOf(USAGE_ARCHES),
  platform: isOneOf(USAGE_PLATFORMS),
  node_major: isCount(999),
  kavita: isBoolean,
  anilist: isBoolean,
  mangadex: isBoolean,
  myanimelist: isBoolean,
  matched_series: isOneOf(SIZE_BANDS),
  auto_scan: isBoolean,
  match_refresh: isBoolean,
  library_path_mappings: isCount(MAX_REPORTED_MAPPINGS),
  download_folder: isBoolean,
  download_format: isOneOf(DOWNLOAD_FORMATS),
  downloaded_galleries: isOneOf(SIZE_BANDS),
  hitomi: isBoolean,
  nhentai: isBoolean,
  ehentai: isBoolean,
  ehentai_account: isOneOf(EHENTAI_ACCOUNT_SITES),
  nhentai_api_key: isBoolean,
  followed_searches: isOneOf(FOLLOW_BANDS),
  better_edition_search: isBoolean,
  protected_fields: isBoolean,
  discord: isBoolean,
  cover_history: isBoolean,
  update_checks: isBoolean,
} satisfies Record<keyof UsageReport, FieldCheck>;

const CHECKS: ReadonlyMap<string, FieldCheck> = new Map(Object.entries(FIELDS));

/** Every field of a report, in the order the report lists them. */
export const USAGE_REPORT_FIELDS: readonly string[] = [...CHECKS.keys()];

const isReport = (
  record: Record<string, unknown>
): record is UsageReport & Record<string, unknown> =>
  Object.keys(record).length === CHECKS.size &&
  Object.entries(record).every(
    ([key, value]) => CHECKS.get(key)?.(value) === true
  );

/** The report `value` stands for when it has exactly the report's fields, each valid; otherwise null. */
export function parseUsageReport(value: unknown): UsageReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = Object.fromEntries(Object.entries(value));
  return isReport(record) ? record : null;
}
