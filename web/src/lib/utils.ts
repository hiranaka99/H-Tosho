import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import type { DoujinSource } from "./api/doujin";
import { doujinProviderDescriptors } from "../../../server/src/contracts/doujinProviders/index";
import { isDoujinSource } from "../../../server/src/contracts/doujin";

/** A caught value's message; anything thrown that is not an Error reads as its text. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An event's target when it is an element (text nodes and windows are not). */
export function eventElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : null;
}

/** Final path segment (filename or directory name) for both `/` and `\` paths. */
export function fileBasename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** Read a validated JSON object from sessionStorage, returning `{}` if missing, invalid, or blocked. */
export function readSessionJson<T extends Record<string, unknown>>(
  key: string,
  guard: (value: unknown) => value is T
): T | Record<string, never> {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(key) ?? "{}");
    return guard(stored) ? stored : {};
  } catch {
    return {};
  }
}

/** Write a JSON value to sessionStorage, ignoring storage quota or privacy-mode errors. */
export function writeSessionJson(key: string, value: unknown): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: fall back to fresh state next visit */
  }
}

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/**
 * Build a single-tag/artist search fragment from a details card, formatted for
 * the target source's query syntax. Hitomi uses bare underscored multi-word values
 * (e.g. `artist:charu_lee`); nHentai wraps values in quotes (e.g. `artist:"Charu Lee"`);
 * E-Hentai/ExHentai quotes namespace values (e.g. `artist:"charu lee"`).
 * All sources takes a shared filter with a quoted value.
 * An empty namespace yields a plain keyword search on the raw value.
 */
export function buildTagSearchFragment(
  value: string,
  ns: string | null | undefined,
  source: DoujinSource | "all"
): string {
  const v = value.trim();
  if (!v) return "";
  if (source === "nhentai") {
    return ns ? `${ns}:"${v}"` : `"${v}"`;
  }
  if (source === "ehentai" || source === "all") {
    return ns ? `${ns}:"${v.replace(/"/g, "")}"` : v;
  }
  const underscored = v.replace(/\s+/g, "_");
  return ns ? `${ns}:${underscored}` : underscored;
}

/** Human-facing name for a source identifier, including non-doujin rows
 *  (e.g. `library` in duplicate matches). Unknown values pass through. */
export function sourceDisplayName(source: string): string {
  if (source === "library") return "Library";
  return isDoujinSource(source)
    ? doujinProviderDescriptors[source].name
    : source;
}

/** Provider accent colors; the values live as `--provider-*` tokens in index.css. */
export const PROVIDER_COLORS: Record<string, string> = {
  anilist: "var(--provider-anilist)",
  mangadex: "var(--provider-mangadex)",
  myanimelist: "var(--provider-myanimelist)",
};

export const PROVIDER_NAMES: Record<string, string> = {
  anilist: "AniList",
  mangadex: "MangaDex",
  myanimelist: "MyAnimeList",
};

/** Human-facing names for background job types. */
const JOB_LABELS: Record<string, string> = {
  "scan-matchable": "Find matchable galleries",
  "refresh-matched": "Check matched series for provider updates",
  "scan-downloaded": "Find matches for downloaded gallery",
  "scan-new": "Scan new series",
  "match-unmatched": "Match unmatched",
  "match-series": "Match series",
  "sync-series": "Sync series",
  "apply-series": "Apply & Sync",
  "restore-metadata": "Restore metadata",
  "undo-task": "Undo matching Task",
  "check-watched-searches": "Check watched searches",
  "edit-comicinfo": "Edit ComicInfo",
  "merge-series": "Merge series",
  "delete-series": "Delete series",
  "delete-archive": "Delete file",
  "find-better-editions": "Find better editions",
};

export function jobLabel(
  type: string,
  payload?: Record<string, unknown>
): string {
  // A library-scoped scan is the "Refresh Kavita Library" button; the scheduled
  // auto-scan (no payload) keeps the generic name.
  if (type === "scan-new" && payload?.libraryId !== undefined)
    return "Refreshing Kavita Library";
  return JOB_LABELS[type] ?? type;
}

/** SQLite's `CURRENT_TIMESTAMP` default stores UTC as 'YYYY-MM-DD HH:MM:SS' (no Z).
 * JS parses that as local time; normalize to explicit UTC ISO before parsing. */
export function toIsoUtc(iso: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(iso)
    ? iso.replace(" ", "T") + "Z"
    : iso;
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "—";
  const then = new Date(toIsoUtc(iso)).getTime();
  if (Number.isNaN(then)) return iso;
  // The server stamps these: its clock can run a little ahead of the browser's.
  const diff = Math.max(0, Date.now() - then);
  const s = Math.floor(diff / 1000);
  if (s < 60) return s + "s ago";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  const d = Math.floor(h / 24);
  if (d < 30) return d + "d ago";
  return new Date(toIsoUtc(iso)).toLocaleDateString();
}

/**
 * Pair each item with a React key from `keyOf`, numbering repeats (`tag#2`) so
 * every key is unique and stays with its item while the list is unchanged.
 */
export function withUniqueKeys<T>(
  items: readonly T[],
  keyOf: (item: T) => string
): { key: string; item: T }[] {
  const taken = new Set<string>();
  return items.map((item) => {
    const base = keyOf(item);
    let key = base;
    for (let n = 2; taken.has(key); n++) key = `${base}#${n}`;
    taken.add(key);
    return { key, item };
  });
}
