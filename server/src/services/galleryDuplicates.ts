import fs from "node:fs";
import path from "node:path";
import { getDb, isDbInTransaction, schema } from "../db/index.js";
import { topicRevision, trackTopic } from "../db/revisions.js";
import { getDownloaderSettings, getKavitaConnection } from "./settings.js";
import { invalidateBetterEditionFinds } from "./betterEditionFindsCache.js";
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { OwnedCopyRef } from "../contracts/betterEditionSearch.js";
import type { KavitaLibrary } from "../kavita/types.js";
import { getDoujinProvider } from "../downloader/providers.js";
import { duplicateTasksByGallery } from "../downloader/duplicateTasks.js";
import type {
  DoujinGallery,
  DoujinGalleryMetadata,
  DoujinProvider,
  DoujinSearchResult,
} from "../downloader/types.js";
import {
  type DoujinSource,
  isDoujinSource,
  parseDoujinSource,
} from "../contracts/doujin.js";
import {
  galleryKey,
  galleryReferencesInText,
  parseGalleryReference,
} from "../contracts/doujinProviders/index.js";
import {
  onArchiveChange,
  readComicInfo,
  readComicInfoAndImageCount,
} from "../lib/cbz.js";
import { canonicalPathAsync, pathContains } from "../lib/paths.js";
import { createPathTranslator } from "../kavita/libraryPaths.js";
import { parseComicInfo } from "../downloader/comicinfo.js";
import { mapLimit } from "../lib/http.js";
import { fileOnDisk } from "../lib/storageLookups.js";
import {
  getEhentaiAccountSite,
  onEhentaiAccountChange,
} from "./ehentaiAccount.js";
import {
  censorshipEdition,
  coreTitle,
  MIN_CORE_TITLE_LENGTH,
  PART_MARKER,
  readTitleParts,
  shareTitlePart,
  tagEdition,
  titleVariants,
  withoutCensorshipLabels,
  type CensorshipEdition,
  type StatedEdition,
  type TitleParts,
} from "./unifiedTitle.js";
import {
  cutOffGallery,
  downloadedArchives,
  isCutOffSource,
  isStatedEdition,
  keepStatedEdition,
  statedEdition,
  uncheckedRecords,
  type CutOffGallery,
  type DownloadedArchives,
} from "./statedEditions.js";
import { createBackoff } from "../lib/backoff.js";
import { deleteOldest } from "../lib/collections.js";
import { similarity } from "../match/normalize.js";
import {
  errnoCode,
  hasFields,
  isStringArray,
  parseJson,
  readField,
} from "../contracts/guards.js";

const PREPARED_TTL_MS = 20 * 60_000;
type PreparedGalleries<T> = Map<
  string,
  { loader: unknown; at: number; gallery: Promise<T> }
>;

// Some providers supply only metadata at preflight. Keep that separate from
// the full galleries that preview and the worker need.
const prepared: PreparedGalleries<DoujinGallery> = new Map();
const preparedMetadata: PreparedGalleries<DoujinGalleryMetadata> = new Map();

// An account/site cutover changes which galleries are even visible (ExHentai
// vs public E-Hentai): stale preflights must not survive the change.
onEhentaiAccountChange(() => {
  prepared.clear();
  preparedMetadata.clear();
});

/** Canonical cache key so preflight lookups by bare galleryId and worker lookups by frozen URL share one entry. */
function duplicateCacheKey(source: DoujinSource, idOrUrl: string): string {
  const ref = parseGalleryReference(idOrUrl, source);
  if (!ref) return galleryKey(source, idOrUrl.trim());
  if (source !== "ehentai") return ref.key;
  // The same E-Hentai gallery resolves differently per family site, so the
  // site a bare ID will be fetched from is part of the cache identity.
  let site = ref.site ?? "e-hentai";
  if (!ref.site) {
    try {
      site = getEhentaiAccountSite();
    } catch {
      /* default */
    }
  }
  return galleryKey("ehentai", `${site}:${ref.galleryId}`);
}

export async function resolveDuplicateGallery(
  source: DoujinSource,
  galleryId: string,
  consume = false
): Promise<DoujinGallery> {
  const provider = getDoujinProvider(source);
  if (!provider) throw new Error(`Unknown source: ${source}`);
  return resolvePreparedGallery(
    prepared,
    provider,
    "getGallery",
    () => provider.getGallery(galleryId),
    galleryId,
    consume
  );
}

/**
 * One in-flight or recent resolution per gallery, reused for PREPARED_TTL_MS
 * so a queued download can pick up its preflight. A replaced provider method
 * (a different loader) never serves the old result.
 */
async function resolvePreparedGallery<T>(
  cache: PreparedGalleries<T>,
  provider: DoujinProvider,
  method: "getGallery" | "getGalleryMetadata",
  load: () => Promise<T>,
  idOrUrl: string,
  consume = false
): Promise<T> {
  const key = duplicateCacheKey(provider.id, idOrUrl);
  const loader = Reflect.get(provider, method) as unknown;
  let cached = cache.get(key);
  if (
    !cached ||
    cached.loader !== loader ||
    Date.now() - cached.at >= PREPARED_TTL_MS
  ) {
    cached = { loader, at: Date.now(), gallery: load() };
    cache.set(key, cached);
    while (cache.size > 64) deleteOldest(cache);
  }
  if (consume) cache.delete(key);
  try {
    return await cached.gallery;
  } catch (error) {
    if (cache.get(key) === cached) cache.delete(key);
    throw error;
  }
}

type GalleryKeyed = { source: string; galleryId: string };

/** A stored gallery identity; a malformed row throws, and callers skip it. */
function parseGalleryIdentity(json: string): GalleryIdentity {
  return validGalleryIdentity(parseJson(json));
}

/**
 * The identity a stored row reads back as: only its known, well-typed fields,
 * in a fixed order. Saving keeps this rather than parsing its own JSON again.
 */
function validGalleryIdentity(value: unknown): GalleryIdentity {
  const artists = readField(value, "artists");
  if (
    !hasFields(value, {
      source: "string",
      galleryId: "string",
      title: "string",
    }) ||
    !isStringArray(artists)
  )
    throw new Error("Stored gallery identity is malformed");
  const read = (key: string) => readField(value, key);
  const titleAlt = read("titleAlt"),
    language = read("language"),
    pageCount = read("pageCount"),
    storedPath = read("path"),
    stamp = read("stamp"),
    storedSourceKeys = read("sourceKeys"),
    tags = read("tags"),
    edition = read("edition"),
    cutOffKey = read("cutOffFrom");
  return {
    source: value.source,
    galleryId: value.galleryId,
    title: value.title,
    artists: [...artists],
    ...(typeof titleAlt === "string" ? { titleAlt } : {}),
    ...(language === null || typeof language === "string" ? { language } : {}),
    // JSON cannot hold NaN or Infinity, so neither reads back as a page count.
    ...(typeof pageCount === "number" && Number.isFinite(pageCount)
      ? { pageCount }
      : {}),
    ...(typeof storedPath === "string" ? { path: storedPath } : {}),
    ...(typeof stamp === "string" ? { stamp } : {}),
    ...(isStringArray(storedSourceKeys)
      ? { sourceKeys: [...storedSourceKeys] }
      : {}),
    ...(isStringArray(tags) ? { tags: [...tags] } : {}),
    ...(isStatedEdition(edition) ? { edition } : {}),
    ...(cutOffKey === null || typeof cutOffKey === "string"
      ? { cutOffFrom: cutOffKey }
      : {}),
  };
}

export interface GalleryIdentity {
  source: string;
  galleryId: string;
  title: string;
  titleAlt?: string;
  artists: string[];
  /** Circles of an incoming gallery; never stored. */
  groups?: string[];
  language?: string | null;
  pageCount?: number;
  path?: string;
  stamp?: string;
  sourceKeys?: string[];
  /** Source tags of an incoming gallery; only their censorship edition is retained when stored. */
  tags?: string[];
  /** Censorship edition stated by tags (title labels are read separately). */
  edition?: StatedEdition;
  /**
   * The gallery (`<source>:<id>`) an archive was downloaded from when the tag
   * stating its edition may have been cut off (`cutOffGallery()`); null when it
   * wasn't. Absent on an archive last read before H-Tosho looked for that.
   */
  cutOffFrom?: string | null;
}

/** Unknown or invalid provider counts stay absent rather than reading as zero pages. */
export function pageCountMetadata(value: unknown): { pageCount?: number } {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? { pageCount: value }
    : {};
}

/**
 * A search result as the checks read it, with everything the Doujin Provider
 * stated that they compare; no gallery page is fetched. A page count that
 * can't be one is left out.
 */
export function searchResultIdentity(
  result: DoujinSearchResult
): GalleryIdentity {
  return {
    source: result.source,
    galleryId: result.galleryId,
    title: result.title,
    titleAlt: result.titleAlt,
    artists: result.artists ?? [],
    groups: result.groups,
    language: result.language,
    ...pageCountMetadata(result.pageCount),
    tags: result.tags ?? [],
  };
}

export interface DuplicateMatch {
  title: string;
  source: string;
  galleryId: string;
  artists: string[];
  language?: string | null;
  pageCount?: number;
  path?: string;
  taskId?: number;
  status: string;
  reasons: string[];
  confirmed?: boolean;
  /** The checked gallery is an uncensored/decensored edition of this owned copy. */
  betterEdition?: boolean;
}
export interface DuplicateReport {
  source: DoujinSource;
  galleryId: string;
  title: string;
  matches: DuplicateMatch[];
}

const normalize = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
function sourceKeys(web: string): string[] {
  return galleryReferencesInText(web).map((ref) => ref.key);
}

/** H-Tosho's filename suffix identifies the gallery even without ComicInfo. */
function filenameReference(file: string) {
  const match =
    /\[(hitomi|nhentai|ehentai)-(\d+|[1-9]\d{0,9}-[0-9a-f]{10,12})\]\.cbz$/i.exec(
      file
    );
  const source = match?.[1].toLowerCase();
  return match && isDoujinSource(source)
    ? parseGalleryReference(match[2], source)
    : null;
}

function titleKeys(identity: GalleryIdentity): Set<string> {
  return new Set(
    [identity.title, identity.titleAlt ?? ""].flatMap((title) => {
      // Keep digits and chapter/volume identifiers. Only source wrapper annotations disappear.
      const work = title
        .replace(/^(?:\([^)]*\)\s*)?\[[^\]]+\]\s*/, "")
        .replace(/\s*\[[^\]]+\]\s*$/, (annotation) =>
          PART_MARKER.test(annotation.trim()) ? annotation : ""
        )
        .trim();
      const unwrapped = work.replace(
        /(?:\s*\[[^\]\d]+\])+\s*$/g,
        (annotations) =>
          annotations
            .match(/\[[^\]]+\]/g)
            ?.some((label) => PART_MARKER.test(label))
            ? annotations
            : ""
      );
      return [normalize(title), normalize(work), normalize(unwrapped)].filter(
        (key) => key.length >= 6
      );
    })
  );
}

/**
 * Looser title keys: annotation-free core titles (each side of a bilingual
 * "Japanese | English" title too) and titles too short for titleKeys. Only
 * trusted together with an exactly equal page count — see duplicateReasons.
 */
function coreTitleKeys(identity: GalleryIdentity): Set<string> {
  return new Set(
    [identity.title, identity.titleAlt ?? ""]
      .flatMap(titleVariants)
      .flatMap((variant) => [normalize(variant), normalize(coreTitle(variant))])
      .filter((key) => key.length >= MIN_CORE_TITLE_LENGTH)
  );
}

/**
 * NFKC normalization and annotation stripping dominate a duplicate check, so
 * each identity's keys are derived once. Cached identities keep their object
 * across checks; the stored title guards against an identity being edited.
 */
interface TitleKeySets {
  title: string;
  titleAlt: string | undefined;
  artistsRef: string[];
  artistsLen: number;
  language: string | null | undefined;
  tagsRef: string[] | undefined;
  edition: GalleryIdentity["edition"];
  exact: Set<string>;
  core: Set<string>;
  index: Set<string>;
  normalizedArtists: Set<string>;
  langKey: string;
  computedEdition: CensorshipEdition;
  /** Filled in by `titleParts()`. */
  parts?: TitleParts[];
}
const titleKeyMemo = new WeakMap<GalleryIdentity, TitleKeySets>();
function keySets(identity: GalleryIdentity): TitleKeySets {
  const hit = titleKeyMemo.get(identity);
  if (
    hit &&
    hit.title === identity.title &&
    hit.titleAlt === identity.titleAlt &&
    hit.artistsRef === identity.artists &&
    hit.artistsLen === identity.artists.length &&
    hit.language === identity.language &&
    hit.tagsRef === identity.tags &&
    hit.edition === identity.edition
  ) {
    return hit;
  }
  const exact = titleKeys(identity),
    core = coreTitleKeys(identity);
  const normalizedArtists = new Set<string>();
  for (const artist of identity.artists) {
    const norm = normalize(artist);
    if (norm) normalizedArtists.add(norm);
  }
  const sets: TitleKeySets = {
    title: identity.title,
    titleAlt: identity.titleAlt,
    artistsRef: identity.artists,
    artistsLen: identity.artists.length,
    language: identity.language,
    tagsRef: identity.tags,
    edition: identity.edition,
    exact,
    core,
    index: new Set([...exact, ...core]),
    normalizedArtists,
    langKey: languageKey(identity.language),
    computedEdition: censorshipEdition(
      [identity.title, identity.titleAlt ?? ""],
      [
        ...(identity.tags ?? []),
        ...(identity.edition ? [identity.edition] : []),
      ]
    ),
  };
  titleKeyMemo.set(identity, sets);
  return sets;
}

/**
 * Every key a gallery is indexed and looked up by: those of its titles as
 * written and without their Edition Labels. Two galleries that any matching
 * rule accepts must share one, so a rule that compares new keys adds them
 * here. Sharing one decides nothing: the rules do (`duplicateReasons()`,
 * `sameWorkAcrossEditions()`, `isOwnedWork()`).
 */
function indexTitleKeys(identity: GalleryIdentity): ReadonlySet<string> {
  const unlabelled = withoutCensorship(identity);
  return new Set([
    ...keySets(identity).index,
    ...keySets(unlabelled).index,
    ...titleParts(unlabelled).flatMap(({ whole, parts, names }) => [
      whole,
      ...parts,
      ...names,
    ]),
  ]);
}

/**
 * The titles of a gallery without Edition Labels, taken apart. Kept beside its
 * other title keys but never among them: only `sameWorkAcrossEditions()`
 * matches by a part, so duplicate warnings stay as strict as they are. An
 * archive's alternate title is mostly its file name, which is left out: its
 * numbers and dashes ("012 - Artist - Title") say nothing about the work.
 */
function titleParts(unlabelled: GalleryIdentity): TitleParts[] {
  const keys = keySets(unlabelled);
  const { title, titleAlt, path: file } = unlabelled;
  const isFileName =
    file !== undefined &&
    titleAlt === withoutCensorshipLabels(archiveDisplayName(file));
  return (keys.parts ??= [title, isFileName ? "" : (titleAlt ?? "")]
    .filter(Boolean)
    .map((name) => readTitleParts(name, unlabelled.artists, keys.langKey)));
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  if (a.size > b.size) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  for (const key of a) if (b.has(key)) return true;
  return false;
}

const LANGUAGE_ALIASES: Record<string, string> = {
  en: "english",
  eng: "english",
  ja: "japanese",
  jp: "japanese",
  jpn: "japanese",
  zh: "chinese",
  zho: "chinese",
  chi: "chinese",
  ko: "korean",
  kor: "korean",
  de: "german",
  deu: "german",
  ger: "german",
  fr: "french",
  fra: "french",
  fre: "french",
  es: "spanish",
  spa: "spanish",
  ru: "russian",
  rus: "russian",
  pt: "portuguese",
  por: "portuguese",
  it: "italian",
  ita: "italian",
  vi: "vietnamese",
  vie: "vietnamese",
  th: "thai",
  tha: "thai",
  id: "indonesian",
  ind: "indonesian",
  pl: "polish",
  pol: "polish",
  uk: "ukrainian",
  ukr: "ukrainian",
  nl: "dutch",
  nld: "dutch",
  dut: "dutch",
  tr: "turkish",
  tur: "turkish",
  ar: "arabic",
  ara: "arabic",
  hu: "hungarian",
  hun: "hungarian",
  cs: "czech",
  ces: "czech",
  cze: "czech",
  fi: "finnish",
  fin: "finnish",
  sv: "swedish",
  swe: "swedish",
  da: "danish",
  dan: "danish",
  nb: "norwegian",
  nob: "norwegian",
  nor: "norwegian",
  ca: "catalan",
  cat: "catalan",
};
const IGNORED_LANGUAGES = new Set(["unknown", "und", "none"]);
/** The language of a code that also names a region or script: "en-US", "zh_Hant". */
const CODE_WITH_SUBTAG = /^\s*([a-z]{2,3})[-_][a-z0-9]/i;

/**
 * A language as the checks compare it: its lowercase English name for the
 * codes and names known here, and "" when the value names no language. A
 * known code keeps its language when a region or script follows it, so
 * "en-US" and "pt-BR" compare as English and Portuguese. Doujin Providers
 * name languages this way, so the key is also what a search asks them for.
 */
export function languageKey(value?: string | null): string {
  const key = normalize(value ?? "");
  if (IGNORED_LANGUAGES.has(key)) return "";
  const known = LANGUAGE_ALIASES[key];
  if (known) return known;
  const code = CODE_WITH_SUBTAG.exec(value ?? "")?.[1].toLowerCase();
  return (code && LANGUAGE_ALIASES[code]) || key;
}

/** An artist name as the checks compare it; "" when it holds no letter or digit. */
export function artistKey(artist: string): string {
  return normalize(artist);
}

/** Conservative metadata evidence, never a claim of byte-identical content. */
export function duplicateReasons(
  a: GalleryIdentity,
  b: GalleryIdentity
): string[] {
  const keysA = keySets(a),
    keysB = keySets(b);
  const languageA = keysA.langKey,
    languageB = keysB.langKey;
  if (languageA && languageB && languageA !== languageB) return [];
  const samePageCount = Boolean(a.pageCount && a.pageCount === b.pageCount);
  const exactTitle = intersects(keysA.exact, keysB.exact);
  // Exact titles stand on their own; a renamed or re-annotated title
  // ("(Mana) Ganyu" vs "Ganyu") also needs the identical page count.
  if (!exactTitle && !(samePageCount && intersects(keysA.core, keysB.core)))
    return [];
  // Relax only one signal at a time. A circle or title credit must agree
  // with an actual artist on the other side, never just a shared circle.
  const sameArtist = intersects(
    keysA.normalizedArtists,
    keysB.normalizedArtists
  );
  if (!sameArtist) {
    if (!samePageCount || !exactTitle) return [];
    if (
      !intersects(keysA.normalizedArtists, creditKeys(b)) &&
      !intersects(keysB.normalizedArtists, creditKeys(a))
    )
      return [];
  }
  // Allow a cover or credit spread only for strong titles and artists.
  // Even a single page is significant for very short galleries.
  let pages: string[] = [];
  if (a.pageCount && b.pageCount) {
    const gap = Math.abs(a.pageCount - b.pageCount);
    if (gap > Math.min(2, a.pageCount * 0.1, b.pageCount * 0.1)) return [];
    pages = [samePageCount ? "Same page count" : "Similar page count"];
  }
  return [
    "Same title",
    sameArtist ? "Same artist" : "Matching credit",
    ...(languageA && languageB ? ["Same language"] : []),
    ...pages,
  ];
}

/** Censorship edition of a gallery, from its titles and any tag-stated edition. */
export function galleryEdition(identity: GalleryIdentity): CensorshipEdition {
  return keySets(identity).computedEdition;
}

/**
 * Label-free copies are memoized per identity so their title keys are derived
 * once too. An identity whose titles stay as they are is its own.
 */
const strippedIdentities = new WeakMap<
  GalleryIdentity,
  { title: string; titleAlt: string | undefined; stripped: GalleryIdentity }
>();
function withoutCensorship(identity: GalleryIdentity): GalleryIdentity {
  const hit = strippedIdentities.get(identity);
  if (
    hit &&
    hit.title === identity.title &&
    hit.titleAlt === identity.titleAlt &&
    hit.stripped.pageCount === identity.pageCount
  )
    return hit.stripped;
  const title = withoutCensorshipLabels(identity.title);
  const titleAlt =
    identity.titleAlt === undefined
      ? undefined
      : withoutCensorshipLabels(identity.titleAlt);
  const stripped =
    title === identity.title && titleAlt === identity.titleAlt
      ? identity
      : { ...identity, title, titleAlt };
  strippedIdentities.set(identity, {
    title: identity.title,
    titleAlt: identity.titleAlt,
    stripped,
  });
  return stripped;
}

/**
 * How many pages apart two galleries are, or null when either count is
 * unknown. Releases of one work differ by a few credit pages at most.
 */
function pageDifference(
  a: GalleryIdentity,
  b: GalleryIdentity
): number | "different work" | null {
  if (!a.pageCount || !b.pageCount) return null;
  const gap = Math.abs(a.pageCount - b.pageCount);
  const allowed = Math.max(
    2,
    Math.round(Math.max(a.pageCount, b.pageCount) * 0.1)
  );
  return gap > allowed ? "different work" : gap;
}

/**
 * Whether two galleries share an artist and don't state different languages.
 * Null when not; otherwise whether both state their language.
 */
export function sameArtistAndLanguage(
  a: GalleryIdentity,
  b: GalleryIdentity
): { bothStateLanguage: boolean } | null {
  const keysA = keySets(a),
    keysB = keySets(b);
  if (!intersects(keysA.normalizedArtists, keysB.normalizedArtists))
    return null;
  const languageA = keysA.langKey,
    languageB = keysB.langKey;
  if (languageA && languageB && languageA !== languageB) return null;
  return { bothStateLanguage: Boolean(languageA && languageB) };
}

/**
 * Whether two galleries are the same work by the same artist in the same
 * language, whatever edition each is: release labels are ignored for the
 * title, and a decensored release may add or drop a few credit pages. Null
 * when they are not; otherwise whether both state their language. Never a
 * claim about image content.
 */
function sameWorkAcrossEditions(
  incoming: GalleryIdentity,
  owned: GalleryIdentity
): { bothStateLanguage: boolean } | null {
  const same = sameArtistAndLanguage(incoming, owned);
  if (!same) return null;
  const a = withoutCensorship(incoming),
    b = withoutCensorship(owned);
  const pageGap = pageDifference(a, b);
  if (pageGap === "different work") return null;
  const keysA = keySets(a),
    keysB = keySets(b);
  if (
    !intersects(keysA.exact, keysB.exact) &&
    !(pageGap === 0 && intersects(keysA.core, keysB.core)) &&
    !shareTitlePart(titleParts(a), titleParts(b))
  )
    return null;
  return same;
}

/**
 * The checked gallery is an uncensored or decensored edition of an owned copy
 * that is censored or not marked either way, and the same work as it
 * (`sameWorkAcrossEditions()`). A change that makes it accept more also raises
 * `MATCHING_RULE_VERSION` in `betterEditionSearch.ts`, so that recently
 * searched copies are searched again.
 */
export function betterEditionReasons(
  incoming: GalleryIdentity,
  owned: GalleryIdentity
): string[] {
  if (keySets(incoming).computedEdition !== "uncensored") return [];
  const ownedEdition = keySets(owned).computedEdition;
  if (ownedEdition !== "censored" && ownedEdition !== "unmarked") return [];
  const same = sameWorkAcrossEditions(incoming, owned);
  if (!same) return [];
  return [
    "Same title",
    "Same artist",
    ...(same.bothStateLanguage ? ["Same language"] : []),
    ownedEdition === "censored"
      ? "Your copy is the censored edition"
      : "Your copy is not marked uncensored",
  ];
}

/**
 * The owned copy is already an uncensored edition of the checked gallery's
 * work. Even a page gap too large for duplicate review can qualify here.
 * A gallery is no Better Edition while such a copy is owned.
 */
function isOwnedUncensoredEdition(
  incoming: GalleryIdentity,
  owned: GalleryIdentity
): boolean {
  return (
    keySets(incoming).computedEdition === "uncensored" &&
    keySets(owned).computedEdition === "uncensored" &&
    sameWorkAcrossEditions(incoming, owned) !== null
  );
}

/** "[Circle (Artist)]" ahead of a title, after an optional "(C97)" event. */
const CREDIT_ANNOTATION =
  /^\s*(?:\([^()]*\)\s*)?\[([^[\]()]*)(?:\(([^()]*)\))?\s*\]/;

/** Everyone a gallery may be credited to: sources disagree on whether that is the artist or the circle. */
function creditKeys(identity: GalleryIdentity): Set<string> {
  const names = [...identity.artists, ...(identity.groups ?? [])];
  for (const title of [identity.title, identity.titleAlt ?? ""]) {
    const [, circle = "", artists = ""] =
      CREDIT_ANNOTATION.exec(title.normalize("NFKC")) ?? [];
    names.push(circle, ...artists.split(","));
  }
  return new Set(names.map(normalize).filter(Boolean));
}

/**
 * The user already has this work in some release: another language, another
 * censorship edition or a few pages more or less still count. Too loose for a
 * warning before a download, but right for suggestions, where a wrong match
 * only costs one pick.
 */
export function isOwnedWork(
  incoming: GalleryIdentity,
  owned: GalleryIdentity
): boolean {
  if (!intersects(creditKeys(incoming), creditKeys(owned))) return false;
  const a = withoutCensorship(incoming),
    b = withoutCensorship(owned);
  const pageGap = pageDifference(a, b);
  if (pageGap === "different work") return false;
  const keysA = keySets(a),
    keysB = keySets(b);
  return (
    intersects(keysA.exact, keysB.exact) ||
    (pageGap !== null && intersects(keysA.core, keysB.core))
  );
}

/**
 * The key of a stored or candidate identity: the canonical gallery key for a
 * Doujin Provider gallery, and the same `<source>:<id>` shape for local
 * library archives (`library:<path>`).
 */
const identityKey = ({ source, galleryId }: GalleryKeyed) =>
  isDoujinSource(source)
    ? galleryKey(source, galleryId)
    : `${source}:${galleryId}`;
/** Leads the key of every archive the duplicate-library scan stored. */
const FILE_KEY_PREFIX = "duplicate-file:";
const storeKey = (identity: GalleryIdentity) =>
  identity.path
    ? `${FILE_KEY_PREFIX}${identity.path}`
    : `duplicate-gallery:${identityKey(identity)}`;

/**
 * The archives the duplicate-library scan holds, by path. The scan drops an
 * archive once it is gone from every folder it could list, so one that is not
 * among these no longer exists as far as the scan can tell.
 */
export function scannedArchivePaths(): Set<string> {
  const rows = getDb()
    .select({ key: schema.keyValueStore.key })
    .from(schema.keyValueStore)
    .where(
      and(
        gte(schema.keyValueStore.key, FILE_KEY_PREFIX),
        // ";" is the character after ":": every key with the prefix sorts below it.
        lt(schema.keyValueStore.key, "duplicate-file;")
      )
    )
    .all();
  return new Set(rows.map((row) => row.key.slice(FILE_KEY_PREFIX.length)));
}

export function recordGalleryIdentity(
  gallery: DoujinGalleryMetadata & { pages?: string[] }
): GalleryIdentity {
  const edition = tagEdition(gallery.tags);
  const identity: GalleryIdentity = {
    source: gallery.source,
    galleryId: gallery.galleryId,
    title: gallery.title,
    titleAlt: gallery.titleAlt,
    artists: gallery.artists ?? [],
    language: gallery.language,
    pageCount: gallery.pages?.length || gallery.pageCount,
    ...(edition ? { edition } : {}),
  };
  saveIdentity(identity);
  return gallery.groups?.length
    ? { ...identity, groups: gallery.groups }
    : identity;
}

/* ---------------------------------------------------------------------------
 * In-memory index of the stored `duplicate-*` identities.
 *
 * Every write in this module (saveIdentity, scan pruning) updates the index in
 * place. The database revision picks up writes made outside this module,
 * and a reopened database gets a new revision. A reload
 * reuses the previous object for every unchanged row, so JSON parsing and
 * title-key normalization only run for rows that actually changed.
 * ------------------------------------------------------------------------- */
const DUPLICATE_KEY_RANGE = and(
  gte(schema.keyValueStore.key, "duplicate-"),
  lt(schema.keyValueStore.key, "duplicate.")
);
const STORED_IDENTITIES = "module:duplicate_identities";
const duplicateKeyRange = (row: "OLD" | "NEW") =>
  `${row}.key >= 'duplicate-' AND ${row}.key < 'duplicate.'`;
trackTopic(STORED_IDENTITIES, [
  { table: "key_value_store", event: "INSERT", when: duplicateKeyRange("NEW") },
  {
    table: "key_value_store",
    event: "UPDATE",
    columns: ["key", "value_json"],
    when: `(${duplicateKeyRange("OLD")}) OR (${duplicateKeyRange("NEW")})`,
  },
  { table: "key_value_store", event: "DELETE", when: duplicateKeyRange("OLD") },
]);
interface StoredEntry {
  json: string;
  identity: GalleryIdentity;
}
interface CandidateIndex {
  byTitle: Map<string, Set<GalleryIdentity>>;
  bySourceKey: Map<string, Set<GalleryIdentity>>;
  byGallery: Map<string, Set<GalleryIdentity>>;
}
interface StoredIndex extends CandidateIndex {
  entries: Map<string, StoredEntry>;
  rowKeys: WeakMap<GalleryIdentity, string>;
  byStoreKey: Map<string, Set<GalleryIdentity>>;
}
let storedIndex: StoredIndex | null = null;
let storedRevision = 0;

function bucketAdd(
  map: Map<string, Set<GalleryIdentity>>,
  key: string,
  identity: GalleryIdentity
): void {
  const bucket = map.get(key);
  if (bucket) bucket.add(identity);
  else map.set(key, new Set([identity]));
}
function listAdd(
  map: Map<string, GalleryIdentity[]>,
  key: string,
  identity: GalleryIdentity
): void {
  const list = map.get(key);
  if (list) list.push(identity);
  else map.set(key, [identity]);
}
function bucketDelete(
  map: Map<string, Set<GalleryIdentity>>,
  key: string,
  identity: GalleryIdentity
): void {
  const bucket = map.get(key);
  if (bucket?.delete(identity) && !bucket.size) map.delete(key);
}
function indexCandidate(
  index: CandidateIndex,
  identity: GalleryIdentity,
  add: boolean
): void {
  const apply = add ? bucketAdd : bucketDelete;
  for (const title of indexTitleKeys(identity))
    apply(index.byTitle, title, identity);
  for (const key of identity.sourceKeys ?? [])
    apply(index.bySourceKey, key, identity);
  apply(index.byGallery, identityKey(identity), identity);
}

function indexEntry(
  index: StoredIndex,
  rowKey: string,
  entry: StoredEntry,
  add: boolean
): void {
  const { identity } = entry;
  indexCandidate(index, identity, add);
  if (add) {
    bucketAdd(index.byStoreKey, storeKey(identity), identity);
    index.entries.set(rowKey, entry);
    index.rowKeys.set(identity, rowKey);
  } else {
    bucketDelete(index.byStoreKey, storeKey(identity), identity);
    index.entries.delete(rowKey);
  }
}
function loadStoredIndex(previous: StoredIndex | null): StoredIndex {
  const rows = getDb()
    .select({
      key: schema.keyValueStore.key,
      valueJson: schema.keyValueStore.valueJson,
    })
    .from(schema.keyValueStore)
    .where(DUPLICATE_KEY_RANGE)
    .all();
  const index: StoredIndex = {
    entries: new Map(),
    rowKeys: new WeakMap(),
    byTitle: new Map(),
    bySourceKey: new Map(),
    byGallery: new Map(),
    byStoreKey: new Map(),
  };
  for (const row of rows) {
    const reused = previous?.entries.get(row.key);
    if (reused && reused.json === row.valueJson) {
      indexEntry(index, row.key, reused, true);
      continue;
    }
    try {
      indexEntry(
        index,
        row.key,
        {
          json: row.valueJson,
          identity: parseGalleryIdentity(row.valueJson),
        },
        true
      );
    } catch {
      /* an unreadable row never matches */
    }
  }
  return index;
}
/** The current stored identities, refreshed only when they may have changed. */
function getStoredIndex(): StoredIndex {
  getDb();
  if (isDbInTransaction()) return loadStoredIndex(storedIndex);
  const revision = topicRevision(STORED_IDENTITIES);
  if (!storedIndex || storedRevision !== revision) {
    storedIndex = loadStoredIndex(storedIndex);
    storedRevision = revision;
  }
  return storedIndex;
}
/** Stored identities in SQLite key order, which is the order matches are reported in. */
function inKeyOrder(
  index: StoredIndex,
  identities: Iterable<GalleryIdentity>
): GalleryIdentity[] {
  return [...identities].toSorted((a, b) => {
    const ka = index.rowKeys.get(a) ?? "",
      kb = index.rowKeys.get(b) ?? "";
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/** Gallery identities recorded recently; orphan pruning leaves them for the enqueue that follows. */
const recentlyRecorded = new Map<string, number>();
const RECENT_IDENTITY_MS = 60 * 60_000;
function noteRecorded(key: string): void {
  recentlyRecorded.delete(key);
  recentlyRecorded.set(key, Date.now());
  while (recentlyRecorded.size > 5000) deleteOldest(recentlyRecorded);
}

function saveIdentity(identity: GalleryIdentity): void {
  const key = storeKey(identity);
  const valueJson = JSON.stringify(identity);
  if (!identity.path) noteRecorded(key);
  const index = getStoredIndex();
  const previous = index.entries.get(key);
  // Re-previewing a gallery usually yields identical metadata: skip the write.
  if (previous?.json === valueJson) return;
  writeIdentity(key, valueJson);
  if (isDbInTransaction()) return;
  if (previous) indexEntry(index, key, previous, false);
  indexEntry(
    index,
    key,
    { json: valueJson, identity: validGalleryIdentity(identity) },
    true
  );
  storedRevision = topicRevision(STORED_IDENTITIES);
}

function writeIdentity(key: string, valueJson: string): void {
  getDb()
    .insert(schema.keyValueStore)
    .values({ key, valueJson })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson },
    })
    .run();
}

/** Publish archive updates and prunes together, then update the live index. */
function saveLibraryScan(
  identities: Iterable<GalleryIdentity>,
  files: Set<string>,
  unreadable: string[],
  nextUntagged: Map<string, string>,
  affected?: Set<string>
): void {
  const index = getStoredIndex();
  const updated = new Map<string, StoredEntry>();
  for (const read of identities) {
    const identity = withStatedEdition(read);
    const key = storeKey(identity);
    const json = JSON.stringify(identity);
    if (index.entries.get(key)?.json !== json)
      updated.set(key, { json, identity: validGalleryIdentity(identity) });
  }
  const stale = affected
    ? [...affected]
        .filter((file) => !files.has(file))
        .map((file) => FILE_KEY_PREFIX + file)
        .filter((key) => index.entries.has(key))
    : staleStoredKeys(index, files, unreadable);
  const removed = [...(affected ?? untaggedStamps.keys())].filter(
    (file) => untaggedStamps.has(file) && !nextUntagged.has(file)
  );
  const changed = [...nextUntagged].filter(
    ([file, stamp]) => untaggedStamps.get(file) !== stamp
  );
  if (!updated.size && !stale.length && !removed.length && !changed.length)
    return;
  const db = getDb();
  db.transaction(() => {
    const table = schema.untaggedArchives;
    for (const [file, stamp] of changed)
      db.insert(table)
        .values({ path: file, stamp })
        .onConflictDoUpdate({ target: table.path, set: { stamp } })
        .run();
    for (let i = 0; i < removed.length; i += 500)
      db.delete(table)
        .where(inArray(table.path, removed.slice(i, i + 500)))
        .run();
    for (const [key, { json }] of updated) writeIdentity(key, json);
    for (let i = 0; i < stale.length; i += 500)
      db.delete(schema.keyValueStore)
        .where(inArray(schema.keyValueStore.key, stale.slice(i, i + 500)))
        .run();
  });
  for (const key of [...stale, ...updated.keys()]) {
    const entry = index.entries.get(key);
    if (entry) indexEntry(index, key, entry, false);
  }
  for (const [key, entry] of updated) indexEntry(index, key, entry, true);
  storedRevision = topicRevision(STORED_IDENTITIES);
}

let scan: { done: Promise<void>; downloaded: Set<string> } | null = null;
let scanGeneration = 0;
let scannedAt: number | null = null;
let rootsKey = "";
let availableFiles = new Set<string>();
let warnings: string[] = [];
let folderProblems: string[] = [];
let unreadableArchives = new Set<string>();
/** Negative cache of archive mtime/size stamps that lacked comparable ComicInfo metadata. */
let untaggedStamps = new Map<string, string>();
let scannedDb: ReturnType<typeof getDb> | undefined;
const changedArchives = new Set<string>();

// Walk each physical root once. Keep its configured spelling for synchronous
// change notifications, including files that no longer exist after a move.
let rootAliases: { configured: string; physical: string }[] = [];
function relativeToRoot(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  return relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
    ? undefined
    : relative;
}

function indexedPath(file: string): string {
  const absolute = path.resolve(file);
  for (const { configured, physical } of rootAliases) {
    const relative = relativeToRoot(configured, absolute);
    if (relative !== undefined) return path.join(physical, relative);
  }
  return absolute;
}

export function invalidateDuplicateArchive(file: string): void {
  const abs = indexedPath(file);
  diskProbes.delete(abs);
  availableFiles.delete(abs);
  changedArchives.add(abs);
  scanGeneration++;
  invalidateBetterEditionFinds();
}
onArchiveChange(invalidateDuplicateArchive);

/** Include nested archives beyond the depth of the Task's series listing. */
export function invalidateDuplicateFolder(dir: string): void {
  // An in-flight first scan may have seen files we haven't indexed yet.
  scanGeneration++;
  invalidateBetterEditionFinds();
  const root = indexedPath(dir);
  for (const paths of [
    availableFiles,
    untaggedStamps.keys(),
    unreadableArchives,
    diskProbes.keys(),
  ])
    for (const file of paths)
      if (pathContains(root, file)) invalidateDuplicateArchive(file);
}

/** Force a fresh directory walk. SQLite revisions track stored identities separately. */
export function invalidateDuplicateLibrary(): void {
  diskProbes.clear();
  scanGeneration++;
  scannedAt = null;
  invalidateBetterEditionFinds();
}

/** Tells whether an archive changed since it was read. v5 also reads the censorship edition stated by ComicInfo Tags. */
const archiveStamp = ({ mtimeMs, size }: fs.Stats): string =>
  `v5:${mtimeMs}:${size}`;

/** Incrementally record a newly completed archive without forcing a full library directory rescan. */
export async function noteDownloadedArchive(
  filePath: string,
  gallery: DoujinGallery
): Promise<void> {
  const abs = await canonicalPathAsync(path.resolve(filePath));
  diskProbes.delete(abs);
  invalidateBetterEditionFinds();
  if (untaggedStamps.delete(abs) || scannedDb !== getDb())
    getDb()
      .delete(schema.untaggedArchives)
      .where(eq(schema.untaggedArchives.path, abs))
      .run();
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(abs);
  } catch {
    invalidateDuplicateArchive(abs);
    return;
  }
  const stamp = archiveStamp(stat);
  const artists = (gallery.artists ?? [])
    .map((artist) => artist.trim())
    .filter(Boolean);
  const keys = [
    ...new Set([
      identityKey({ source: gallery.source, galleryId: gallery.galleryId }),
      ...(gallery.url ? sourceKeys(gallery.url) : []),
    ]),
  ];
  const edition = tagEdition(gallery.tags);
  const originalFilename = path
    .basename(abs)
    .replace(/\.cbz$/i, "")
    .replace(
      /\s*\[(?:(?:hitomi|nhentai)-\d+|ehentai-[1-9]\d{0,9}-[0-9a-f]{10,12})\]$/i,
      ""
    )
    .trim();
  saveIdentity({
    source: "library",
    galleryId: abs,
    path: abs,
    title: gallery.title || originalFilename,
    titleAlt: gallery.titleAlt ?? originalFilename,
    artists,
    language: gallery.language,
    pageCount: gallery.pages.length || gallery.pageCount,
    stamp,
    sourceKeys: keys,
    ...(edition ? { edition } : {}),
    // Downloads keep the tag that states an edition however many there are.
    cutOffFrom: null,
  });
  availableFiles.add(abs);
  changedArchives.delete(abs);
  scan?.downloaded.add(abs);
}

/** Learn folders from normal library browsing; downloading never waits for Kavita. */
export function rememberDuplicateLibraryRoots(
  libraries: KavitaLibrary[]
): void {
  const valueJson = JSON.stringify({
    baseUrl: getKavitaConnection().baseUrl,
    paths: libraries.flatMap(
      (library) => library.paths ?? (library.path ? [library.path] : [])
    ),
  });
  const db = getDb();
  const existing = db
    .select({ valueJson: schema.keyValueStore.valueJson })
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, "library-duplicate-roots"))
    .get();
  if (existing?.valueJson === valueJson) return;
  db.insert(schema.keyValueStore)
    .values({ key: "library-duplicate-roots", valueJson })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson },
    })
    .run();
  invalidateDuplicateLibrary();
}

async function scanLibrary(
  allowStale = false,
  changesOnly = false
): Promise<void> {
  const db = getDb();
  if (scannedDb !== db) {
    invalidateDuplicateLibrary();
    untaggedStamps = new Map(
      db
        .select()
        .from(schema.untaggedArchives)
        .all()
        .map((row) => [row.path, row.stamp])
    );
    scannedDb = db;
  }
  const settings = getDownloaderSettings();
  const conn = getKavitaConnection();
  // The stored mappings only detect a settings change here; they translate nothing.
  const key = JSON.stringify([
    settings.downloadDirectory,
    settings.libraryPathMappings,
    conn.baseUrl,
    conn.apiKey,
  ]);
  const lastScan = key === rootsKey ? scannedAt : null;
  const warm = lastScan !== null && Date.now() - lastScan < 5 * 60_000;
  if ((warm || changesOnly) && !changedArchives.size) return;
  const serveStale = allowStale && lastScan !== null && !changedArchives.size;
  if (scan) {
    if (serveStale) return;
    await scan.done;
    return scanLibrary(allowStale, changesOnly);
  }
  const generation = scanGeneration;
  const downloaded = new Set<string>();
  const done = (async () => {
    const paths = createPathTranslator(() => settings.libraryPathMappings);
    const problems: string[] = [];
    const roots = [settings.downloadDirectory, ...paths.hostRoots()].filter(
      Boolean
    );
    const storedRoots = getDb()
      .select()
      .from(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "library-duplicate-roots"))
      .get();
    let rootsKnown = false;
    if (storedRoots) {
      try {
        const known = parseJson(storedRoots.valueJson);
        const knownPaths = readField(known, "paths");
        if (
          !hasFields(known, { baseUrl: "string" }) ||
          !isStringArray(knownPaths)
        )
          throw new Error("Saved library folders are malformed");
        if (known.baseUrl === conn.baseUrl) {
          rootsKnown = true;
          roots.push(...knownPaths.map(paths.toHost));
        }
      } catch {
        problems.push(
          "Saved library folders could not be checked. Open Libraries to refresh them."
        );
      }
    }
    if (conn.baseUrl && conn.apiKey && !rootsKnown && !paths.hostRoots().length)
      problems.push(
        "Library folders are not indexed yet. Open Libraries or configure folder mappings."
      );
    const files = new Set<string>();
    const visited = new Set<string>();
    // Folders that could not be listed: their archives may still exist, so
    // their cached identities are kept rather than pruned.
    const unreadable: string[] = [];
    let wave: string[] = [];
    const resolvedRoots = await mapLimit(
      [...new Set(roots.map((root) => path.resolve(root)))],
      16,
      async (configured) => ({
        configured,
        physical: await canonicalPathAsync(configured),
      })
    );
    if (generation !== scanGeneration) return;
    rootAliases = resolvedRoots
      .filter(({ configured, physical }) => configured !== physical)
      .toSorted((a, b) => b.configured.length - a.configured.length);
    const affected =
      warm || changesOnly
        ? new Set([...changedArchives].map(indexedPath))
        : undefined;
    for (const { physical: absolute } of resolvedRoots) {
      if (visited.has(absolute)) continue;
      visited.add(absolute);
      if (affected) {
        for (const file of affected)
          if (relativeToRoot(absolute, file) !== undefined) files.add(file);
      } else wave.push(absolute);
    }
    while (wave.length) {
      const nextWave: string[] = [];
      await mapLimit(wave, 16, async (absolute) => {
        try {
          const entries = await fs.promises.readdir(absolute, {
            withFileTypes: true,
          });
          for (const entry of entries) {
            const file = path.join(absolute, entry.name);
            if (entry.isDirectory() && !entry.name.startsWith(".")) {
              const sub = path.resolve(file);
              if (!visited.has(sub)) {
                visited.add(sub);
                nextWave.push(sub);
              }
            } else if (entry.isFile() && /\.cbz$/i.test(entry.name)) {
              files.add(file);
            }
          }
        } catch (error) {
          // A new output directory may not exist until the first download.
          if (errnoCode(error) !== "ENOENT") {
            problems.push(`Could not check folder: ${absolute}`);
            unreadable.push(absolute);
          } else if (
            absolute !== indexedPath(settings.downloadDirectory || ".")
          ) {
            problems.push(`Library folder unavailable: ${absolute}`);
            unreadable.push(absolute);
          }
        }
      });
      wave = nextWave;
    }
    const previous = new Map<string, GalleryIdentity>();
    const failed = affected ? new Set(unreadableArchives) : new Set<string>();
    if (affected) for (const file of affected) failed.delete(file);
    if (!affected)
      for (const { identity } of getStoredIndex().entries.values())
        if (identity.path && !changedArchives.has(identity.path))
          previous.set(identity.path, identity);
    const nextUntagged = new Map(affected ? [] : untaggedStamps);
    const downloads = downloadedArchives();
    const seenArchiveFiles = new Set(files);
    const changed = await mapLimit([...seenArchiveFiles], 48, async (file) => {
      try {
        // A targeted update must not follow child links skipped by a walk.
        if (
          affected &&
          path.relative(file, await fs.promises.realpath(file)) !== ""
        ) {
          files.delete(file);
          return null;
        }
        const stat = await fs.promises.stat(file);
        const stamp = archiveStamp(stat);
        if (previous.get(file)?.stamp === stamp) {
          nextUntagged.delete(file);
          return null;
        }
        // Older scans skipped files without ComicInfo before checking their
        // names. Revisit only those with a valid provider ID.
        if (
          !changedArchives.has(file) &&
          nextUntagged.get(file) === stamp &&
          !filenameReference(file)
        ) {
          files.delete(file);
          return null;
        }
        return { file, stamp };
      } catch (error) {
        files.delete(file);
        if (affected?.has(file) && errnoCode(error) === "ENOENT") {
          nextUntagged.delete(file);
          return null;
        }
        failed.add(file);
        return null;
      }
    });
    const updatedIdentities = new Map<string, GalleryIdentity>();
    await mapLimit(
      changed.filter((entry) => entry !== null),
      6,
      async ({ file, stamp }) => {
        try {
          const { xml: raw, imageCount: count } =
            await readComicInfoAndImageCount(file);
          const fields = parseComicInfo(raw ?? "").fields;
          const artists = `${fields.Artist ?? ""},${fields.Writer ?? ""}`
            .split(/[,;]/)
            .map((artist) => artist.trim())
            .filter(Boolean);
          const title = fields.Title?.trim() || fields.Series?.trim() || "";
          const baseName = path.basename(file);
          const filenameRef = filenameReference(baseName);
          const keys = [
            ...new Set([
              ...sourceKeys(fields.Web ?? ""),
              ...(filenameRef ? [filenameRef.key] : []),
            ]),
          ];
          if ((!title || !artists.length) && !keys.length) {
            nextUntagged.set(file, stamp);
            files.delete(file);
            return;
          }
          nextUntagged.delete(file);
          const originalFilename = baseName
            .replace(/\.cbz$/i, "")
            .replace(
              /\s*\[(?:(?:hitomi|nhentai)-\d+|ehentai-[1-9]\d{0,9}-[0-9a-f]{10,12})\]$/i,
              ""
            )
            .trim();
          const edition = tagEdition((fields.Tags ?? "").split(","));
          const identity: GalleryIdentity = {
            source: "library",
            galleryId: file,
            path: file,
            title: title || originalFilename,
            titleAlt: originalFilename,
            artists,
            language: fields.LanguageISO || fields.Language,
            pageCount: count,
            stamp,
            sourceKeys: keys,
            ...(edition ? { edition } : {}),
          };
          identity.cutOffFrom = await cutOffFrom(identity, fields, downloads);
          updatedIdentities.set(file, identity);
        } catch {
          files.delete(file);
          failed.add(file);
        }
      }
    );
    // An explicit invalidation during I/O requires a scan started after it.
    if (generation !== scanGeneration) return;
    for (const cachedFile of nextUntagged.keys())
      if (
        !seenArchiveFiles.has(cachedFile) &&
        !insideUnreadable(cachedFile, unreadable)
      )
        nextUntagged.delete(cachedFile);
    // Downloads registered during the walk are newer than the scan's snapshot.
    for (const file of downloaded) {
      files.add(file);
      failed.delete(file);
      updatedIdentities.delete(file);
      nextUntagged.delete(file);
    }
    saveLibraryScan(
      updatedIdentities.values(),
      files,
      unreadable,
      nextUntagged,
      affected
    );
    if (affected) {
      for (const file of affected) {
        untaggedStamps.delete(file);
        availableFiles.delete(file);
      }
      for (const [file, stamp] of nextUntagged) untaggedStamps.set(file, stamp);
      for (const file of files) availableFiles.add(file);
    } else {
      availableFiles = files;
      untaggedStamps = nextUntagged;
      scannedAt = Date.now();
      rootsKey = key;
      folderProblems = problems;
    }
    unreadableArchives = failed;
    changedArchives.clear();
    const allProblems = [...folderProblems];
    for (const file of failed)
      allProblems.push(`Could not read archive metadata: ${file}`);
    if (untaggedStamps.size)
      allProblems.push(
        `${untaggedStamps.size} archive${untaggedStamps.size === 1 ? "" : "s"} missing title or artist metadata could not be compared.`
      );
    warnings =
      allProblems.length > 10
        ? [
            ...allProblems.slice(0, 10),
            `${allProblems.length - 10} additional archive or folder warnings.`,
          ]
        : allProblems;
    // What the library holds decides which Better Edition finds are listed.
    invalidateBetterEditionFinds();
  })().finally(() => {
    scan = null;
  });
  scan = { done, downloaded };
  if (serveStale) {
    void done.catch((error: unknown) => {
      console.warn("Could not refresh the duplicate library", error);
    });
    return;
  }
  await done;
  if (generation !== scanGeneration)
    return scanLibrary(allowStale, changesOnly);
}

function insideUnreadable(file: string, unreadable: string[]): boolean {
  return unreadable.some(
    (dir) =>
      file === dir ||
      file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)
  );
}

/**
 * Drop identities that can never match again: archives that are gone (or no
 * longer comparable) from every folder that could be listed, and gallery
 * identities no download task or ownership refers to. Those are re-recorded
 * whenever the gallery is previewed or checked again.
 */
function staleStoredKeys(
  index: StoredIndex,
  comparableFiles: Set<string>,
  unreadable: string[]
): string[] {
  const db = getDb();
  const referenced = new Set(
    db
      .selectDistinct({
        source: schema.downloadQueue.source,
        galleryId: schema.downloadQueue.galleryId,
      })
      .from(schema.downloadQueue)
      .all()
      .map(identityKey)
  );
  for (const key of ownedGalleryKeys()) referenced.add(key);
  const now = Date.now();
  for (const [key, at] of recentlyRecorded) {
    if (now - at <= RECENT_IDENTITY_MS) break;
    recentlyRecorded.delete(key);
  }
  const stale: string[] = [];
  for (const [rowKey, { identity }] of index.entries) {
    if (identity.path) {
      if (
        rowKey === storeKey(identity) &&
        !comparableFiles.has(identity.path) &&
        !insideUnreadable(identity.path, unreadable)
      )
        stale.push(rowKey);
    } else if (
      rowKey === storeKey(identity) &&
      !referenced.has(identityKey(identity)) &&
      !recentlyRecorded.has(rowKey)
    ) {
      stale.push(rowKey);
    }
  }
  return stale;
}

export async function prepareDuplicateCheck(
  items: { source: DoujinSource; galleryId: string; url?: string }[],
  refresh = false
): Promise<GalleryIdentity[]> {
  if (refresh) invalidateDuplicateLibrary();
  const identities = await mapLimit(items, 3, async (item) => {
    const { source, galleryId, url } = item;
    const provider = getDoujinProvider(source);
    if (!provider) throw new Error(`Unknown source: ${source}`);
    const idOrUrl = url ?? galleryId;
    // A metadata-only lookup skips the image list the worker resolves later.
    const gallery = provider.getGalleryMetadata
      ? await resolvePreparedGallery(
          preparedMetadata,
          provider,
          "getGalleryMetadata",
          () =>
            provider.getGalleryMetadata?.(idOrUrl) ??
            provider.getGallery(idOrUrl),
          idOrUrl
        )
      : await resolvePreparedGallery(
          prepared,
          provider,
          "getGallery",
          () => provider.getGallery(idOrUrl),
          idOrUrl
        );
    return recordGalleryIdentity(gallery);
  });
  await scanLibrary();
  return identities;
}

/**
 * What a Better Edition improves on, reported only when every library match is
 * an earlier edition and no owned copy is already an uncensored edition of the
 * work. The fields of the first Owned Copy are repeated at the top level.
 */
export interface BetterEditionOf extends OwnedCopyRef {
  /** Every Owned Copy the gallery improves on, in the order matches are reported. Never empty. */
  ownedCopies: OwnedCopyRef[];
}

/** Better-edition verdicts for galleries already described by search metadata (no provider fetches). */
export async function findBetterEditions(
  items: GalleryIdentity[]
): Promise<Map<string, BetterEditionOf>> {
  if (!items.length) return new Map();
  await scanLibrary();
  return withDiskChecks((verify) => {
    const inspection = inspectLibrary(items, verify);
    return () => betterEditionsIn(inspection).better;
  });
}

/** The Better Edition verdicts of one check, by gallery (`<source>:<galleryId>`). */
export interface BetterEditionVerdicts {
  better: ReadonlyMap<string, BetterEditionOf>;
  /**
   * The galleries that are no Better Edition because H-Tosho already holds
   * them, or their work in the same or an uncensored edition. A gallery in
   * neither has a title that matches nothing.
   */
  held: ReadonlySet<string>;
}

function betterEditionsIn({ reports, ownedUncensored }: LibraryInspection): {
  better: Map<string, BetterEditionOf>;
  held: Set<string>;
} {
  const better = new Map<string, BetterEditionOf>();
  const held = new Set<string>();
  for (const report of reports) {
    const key = identityKey(report);
    if (
      ownedUncensored.has(key) ||
      !report.matches.every((match) => match.betterEdition)
    ) {
      held.add(key);
      continue;
    }
    if (!report.matches.length) continue;
    const ownedCopies = ownedCopiesOf(report.matches);
    better.set(key, { ...ownedCopies[0], ownedCopies });
  }
  return { better, held };
}

/**
 * A report's matches as Owned Copies. A gallery downloaded through H-Tosho
 * matches twice, as its archive and as its gallery record; when both matched,
 * the record is dropped so the copy is reported once, as the archive. Archives
 * are reported before gallery records, so the first match is always kept.
 */
function ownedCopiesOf(matches: DuplicateMatch[]): OwnedCopyRef[] {
  const archives = new Set(
    matches.flatMap((match) =>
      match.source === "library" ? [match.galleryId] : []
    )
  );
  const archivesBySourceKey = getStoredIndex().bySourceKey;
  const isMatchedArchive = (match: DuplicateMatch): boolean => {
    if (match.path && archives.has(indexedPath(match.path))) return true;
    for (const archive of archivesBySourceKey.get(identityKey(match)) ?? [])
      if (archive.path && archives.has(archive.path)) return true;
    return false;
  };
  return matches
    .filter((match) => match.source === "library" || !isMatchedArchive(match))
    .map((owned) => ({
      title: owned.title,
      source: owned.source,
      galleryId: owned.galleryId,
      ...(owned.path ? { path: owned.path } : {}),
      ...(owned.pageCount ? { pageCount: owned.pageCount } : {}),
    }));
}

/** Search results already contain enough metadata; never fetch provider pages for a card badge. */
export async function lookupLibraryMatches(items: GalleryIdentity[]) {
  await scanLibrary(true);
  return findDuplicateReports(items, [], true);
}

/** The library's archives as the duplicate-library scan last read them. */
export interface LibraryArchives {
  /** Archives with comparable metadata: the library's Owned Copies, each with its `path`. */
  copies: GalleryIdentity[];
  /** Paths of archives left out of every check for lack of title or artist metadata. */
  missingMetadata: string[];
}

/**
 * The library's archives as the last scan read them. The identities are the
 * stored ones, not copies.
 */
function libraryArchives(): LibraryArchives {
  const copies: GalleryIdentity[] = [];
  for (const { identity } of getStoredIndex().entries.values())
    if (
      identity.source === "library" &&
      identity.path &&
      availableFiles.has(identity.path)
    )
      copies.push(identity);
  return { copies, missingMetadata: [...untaggedStamps.keys()] };
}

/**
 * Run the duplicate-library scan (within its cache window) and report what it
 * holds. Read-only: nothing is invalidated, and the identities are the stored
 * ones, not copies.
 */
export async function scanLibraryArchives(): Promise<LibraryArchives> {
  await scanLibrary();
  return libraryArchives();
}

/**
 * One look at the library for a whole Better Edition Search: the archives the
 * scan holds, and Better Edition verdicts against what H-Tosho owned and had
 * queued when it was taken, and the archives on disk when each was first
 * looked up.
 */
export interface LibrarySnapshot extends LibraryArchives {
  /**
   * Hand the Better Edition verdicts against the snapshot to `use`, in
   * the same turn as the check, so what `use` writes from them never
   * interleaves with another check. No scan runs. The archives the check
   * asks about are looked up asynchronously first, each once per snapshot
   * however many checks match it.
   */
  withBetterEditions: <T>(
    items: GalleryIdentity[],
    use: (verdicts: BetterEditionVerdicts) => T
  ) => Promise<T>;
}

/**
 * Run the duplicate-library scan (within its cache window) once, and build
 * the checker a Better Edition Search reuses for every query. Read-only:
 * nothing is invalidated.
 */
export async function snapshotLibrary(): Promise<LibrarySnapshot> {
  await scanLibrary();
  // The snapshot outlives this call: it keeps its own copy of ownership, and
  // its own record of which archives are on disk.
  const disk = asyncDiskLookup();
  const checker = buildChecker([], true, new Set(ownedGalleryKeys()));
  return {
    ...libraryArchives(),
    withBetterEditions: async (items, use) => {
      if (!items.length) return use({ better: new Map(), held: new Set() });
      return withDiskChecks((verify) => {
        const inspection = checker.inspect(items, verify);
        return () => use(betterEditionsIn(inspection));
      }, disk);
    },
  };
}

/* ---------------------------------------------------------------------------
 * Ownership and tag profiles, held in memory.
 *
 * Both tables have one writer, recordGalleryTags in the recommendations
 * module, which calls noteGalleryTagsRecorded after its writes commit. A
 * profile also takes the edition kept in gallery_editions, whose one writer,
 * noteFullTagList, refreshes it. Rows
 * written any other way (legacy-database migration, tests) are only seen
 * after the database is reopened: a new handle drops both copies, and the next
 * check loads them again. Profiles keep the table's row order, which is the
 * order a fresh read reports them in.
 * ------------------------------------------------------------------------- */
interface TagRow {
  source: string;
  galleryId: string;
  title: string | null;
  artistsJson: string;
  language: string | null;
  /** What a check of its full tag list found (`gallery_editions`). */
  edition: string | null;
}
let heldFor: ReturnType<typeof getDb> | null = null;
let ownedKeys: Set<string> | null = null;
interface TagIndex extends CandidateIndex {
  profiles: Map<string, { identity: GalleryIdentity | null; order: number }>;
}
let tagIndex: TagIndex | null = null;

/** Drop the held copies when the database handle changed since they were loaded. */
function heldDb(): ReturnType<typeof getDb> {
  const db = getDb();
  if (db !== heldFor) {
    heldFor = db;
    ownedKeys = null;
    tagIndex = null;
  }
  return db;
}
/**
 * Every owned gallery's key, from the held copy that recorded downloads keep
 * current. Read-only: callers share it instead of re-reading the table.
 */
export function ownedGalleryKeys(): ReadonlySet<string> {
  const db = heldDb();
  ownedKeys ??= new Set(
    db
      .select({
        source: schema.ownedGalleries.source,
        galleryId: schema.ownedGalleries.galleryId,
      })
      .from(schema.ownedGalleries)
      .all()
      .map(identityKey)
  );
  return ownedKeys;
}
const TAG_ROW = {
  source: schema.galleryTags.source,
  galleryId: schema.galleryTags.galleryId,
  title: schema.galleryTags.title,
  artistsJson: schema.galleryTags.artistsJson,
  language: schema.galleryTags.language,
  edition: schema.galleryEditions.edition,
};
const tagRows = (db: ReturnType<typeof getDb>) =>
  db
    .select(TAG_ROW)
    .from(schema.galleryTags)
    .leftJoin(
      schema.galleryEditions,
      and(
        eq(schema.galleryEditions.source, schema.galleryTags.source),
        eq(schema.galleryEditions.galleryId, schema.galleryTags.galleryId)
      )
    );
/** A row's comparable identity, or null when its artists are unreadable. */
function tagProfile(row: TagRow): GalleryIdentity | null {
  try {
    const artists: unknown = JSON.parse(row.artistsJson);
    if (
      !Array.isArray(artists) ||
      !artists.every((artist): artist is string => typeof artist === "string")
    )
      return null;
    return withEdition(
      {
        source: row.source,
        galleryId: row.galleryId,
        title: row.title ?? "",
        artists,
        language: row.language,
      },
      row.edition
    );
  } catch {
    return null;
  }
}
function setTagProfile(index: TagIndex, row: TagRow): void {
  const key = identityKey(row);
  const previous = index.profiles.get(key);
  if (previous?.identity) indexCandidate(index, previous.identity, false);
  const identity = tagProfile(row);
  // An upsert keeps the existing row's position in a fresh read.
  index.profiles.set(key, {
    identity,
    order: previous?.order ?? index.profiles.size,
  });
  if (identity) indexCandidate(index, identity, true);
}

function galleryTagIndex(): TagIndex {
  const db = heldDb();
  if (!tagIndex) {
    tagIndex = {
      byTitle: new Map(),
      bySourceKey: new Map(),
      byGallery: new Map(),
      profiles: new Map(),
    };
    // In the table's own order, whatever order the join would choose.
    for (const row of tagRows(db)
      .orderBy(sql`${schema.galleryTags}.rowid`)
      .all())
      setTagProfile(tagIndex, row);
  }
  return tagIndex;
}

function tagCandidates(
  index: TagIndex,
  bucket: Set<GalleryIdentity> | undefined,
  eligible: (candidate: GalleryIdentity) => boolean
): GalleryIdentity[] {
  const candidates = [...(bucket ?? [])].filter(eligible);
  const order = (candidate: GalleryIdentity) =>
    index.profiles.get(identityKey(candidate))?.order ?? 0;
  return candidates.toSorted((a, b) => order(a) - order(b));
}

/**
 * A gallery's tag row and ownership were written (and committed): update the
 * held copies so the next check matches a fresh read. Copies not loaded yet
 * are left alone; their first use reads the table.
 */
export function noteGalleryTagsRecorded(
  source: string,
  galleryId: string,
  { owned }: { owned: boolean }
): void {
  heldDb();
  const key = identityKey({ source, galleryId });
  if (owned) ownedKeys?.add(key);
  // An owned gallery, or a held copy of its work, is never listed as a find.
  invalidateBetterEditionFinds();
  refreshTagProfile(source, galleryId);
}

/** Read a gallery's row again into the held tag profiles, once those are loaded. */
function refreshTagProfile(source: string, galleryId: string): void {
  const db = heldDb();
  if (!tagIndex) return;
  const row = tagRows(db)
    .where(
      and(
        eq(schema.galleryTags.source, source),
        eq(schema.galleryTags.galleryId, galleryId)
      )
    )
    .get();
  if (row) setTagProfile(tagIndex, row);
}

/* ---------------------------------------------------------------------------
 * Editions whose tag was cut off from an earlier download.
 *
 * `statedEditions.ts` keeps what the full tag list of a gallery states. Here
 * it becomes the edition of that gallery's Owned Copies: of an archive when it
 * is read, and of every copy already held when the answer arrives. Only a copy
 * that states no edition itself takes it.
 * ------------------------------------------------------------------------- */

const isUnmarked = (identity: GalleryIdentity): boolean =>
  galleryEdition(identity) === "unmarked";

function withEdition(
  identity: GalleryIdentity,
  edition: string | null | undefined
): GalleryIdentity {
  return isStatedEdition(edition) && isUnmarked(identity)
    ? { ...identity, edition }
    : identity;
}

/** The gallery an archive's `cutOffFrom` names. */
function cutOffRef(identity: GalleryIdentity): CutOffGallery | null {
  const [source, galleryId] = identity.cutOffFrom?.split(":") ?? [];
  return galleryId && isCutOffSource(source) ? { source, galleryId } : null;
}

/** An archive just read, with the edition its gallery was found to state before. */
function withStatedEdition(identity: GalleryIdentity): GalleryIdentity {
  const from = cutOffRef(identity);
  return from
    ? withEdition(identity, statedEdition(from.source, from.galleryId))
    : identity;
}

async function cutOffFrom(
  identity: GalleryIdentity,
  comicInfo: { Tags?: string; Web?: string },
  downloads: DownloadedArchives
): Promise<string | null> {
  if (!identity.path || !isUnmarked(identity)) return null;
  const gallery = await cutOffGallery(
    identity.path,
    comicInfo,
    filenameReference(identity.path),
    downloads
  );
  return gallery && galleryKey(gallery.source, gallery.galleryId);
}

/** Archives that could not be read below, by path: gone, changed since the scan, or on a share that is away. */
const unreadEarlier = createBackoff({
  baseMs: 60 * 60_000,
  maxMs: 24 * 60 * 60_000,
});

/**
 * Look at archives that were last read before H-Tosho noted `cutOffFrom`, at
 * most `limit` at a time, so an update needs no new scan of the whole library.
 * Only the unmarked ones that may come from an affected download are opened.
 */
export async function readEarlierArchives(
  limit: number,
  signal?: AbortSignal
): Promise<void> {
  const downloads = downloadedArchives();
  const earlier: { key: string; file: string; stamp: string }[] = [];
  for (const [key, { identity }] of getStoredIndex().entries) {
    if (earlier.length >= limit) break;
    const { path: file, stamp, cutOffFrom: noted, sourceKeys: keys } = identity;
    if (
      !file ||
      !stamp ||
      noted !== undefined ||
      !isUnmarked(identity) ||
      unreadEarlier.waiting(file)
    )
      continue;
    if (
      keys?.some((from) => isCutOffSource(from.split(":")[0])) ||
      downloads.mayHold(file)
    )
      earlier.push({ key, file, stamp });
  }
  await mapLimit(earlier, 2, async ({ key, file, stamp }) => {
    signal?.throwIfAborted();
    try {
      const stat = await fs.promises.stat(file);
      const read = getStoredIndex().entries.get(key)?.identity;
      if (!read || stamp !== archiveStamp(stat))
        throw new Error("The archive changed since it was scanned");
      const { fields } = parseComicInfo((await readComicInfo(file)) ?? "");
      const from = await cutOffFrom(read, fields, downloads);
      signal?.throwIfAborted();
      // A scan may have read the archive again meanwhile.
      const identity = getStoredIndex().entries.get(key)?.identity;
      if (identity?.stamp !== stamp || identity.cutOffFrom !== undefined)
        return;
      const noted = withStatedEdition({ ...identity, cutOffFrom: from });
      saveIdentity(noted);
      if (noted.edition) invalidateBetterEditionFinds();
    } catch {
      signal?.throwIfAborted();
      unreadEarlier.failed(file);
    }
  });
}

/**
 * The galleries of the Owned Copies whose edition may have been cut off, each
 * once, without those already checked. An archive counts for itself; the record
 * of a download only while no archive of the gallery states an edition.
 */
export function uncheckedCutOffGalleries(): CutOffGallery[] {
  const index = getStoredIndex();
  const owned = ownedGalleryKeys();
  const found = new Map<string, CutOffGallery>();
  for (const { identity } of index.entries.values()) {
    const from = cutOffRef(identity);
    if (!from || !isUnmarked(identity)) continue;
    const key = galleryKey(from.source, from.galleryId);
    if (
      !found.has(key) &&
      statedEdition(from.source, from.galleryId) === undefined
    )
      found.set(key, from);
  }
  for (const record of uncheckedRecords()) {
    const key = galleryKey(record.source, record.galleryId);
    const copies = [
      ...(index.byGallery.get(key) ?? []),
      ...(index.bySourceKey.get(key) ?? []),
    ];
    if (owned.has(key) && copies.every(isUnmarked)) found.set(key, record);
  }
  return [...found.values()];
}

/**
 * A gallery's full tag list was read: remember the edition it states, and give
 * it to every copy of the gallery that states none itself. Says whether it
 * states one.
 */
export function noteFullTagList(
  gallery: CutOffGallery,
  tags: readonly string[]
): boolean {
  const edition = tagEdition(tags);
  keepStatedEdition(gallery, edition ?? null);
  if (!edition) return false;
  const key = galleryKey(gallery.source, gallery.galleryId);
  const index = getStoredIndex();
  const copies = [...index.entries.values()]
    .map(({ identity }) => identity)
    .filter(
      (identity) =>
        identity.cutOffFrom === key ||
        (!identity.path && identityKey(identity) === key)
    );
  for (const copy of copies) saveIdentity(withEdition(copy, edition));
  refreshTagProfile(gallery.source, gallery.galleryId);
  invalidateBetterEditionFinds();
  return true;
}

/** Whether an archive, as last read, is an uncensored Owned Copy. */
export function isUncensoredArchive(file: string): boolean {
  const copy = getStoredIndex().entries.get(FILE_KEY_PREFIX + file)?.identity;
  return copy !== undefined && galleryEdition(copy) === "uncensored";
}

type DuplicateCheck = Pick<LibraryInspection, "reports" | "warnings">;
export type DuplicateChecker = (incoming: GalleryIdentity[]) => DuplicateCheck;

/** What one check found, beyond the matches a duplicate report lists. */
interface LibraryInspection {
  reports: DuplicateReport[];
  warnings: string[];
  /**
   * Keys of the checked galleries the user already owns an uncensored edition
   * of (`isOwnedUncensoredEdition()`), whether or not that copy is a match.
   */
  ownedUncensored: Set<string>;
}

// Share positive, negative and in-flight probes across interactive checks.
// Better Edition Search and listing keep their own per-operation snapshots.
const diskProbes = new Map<
  string,
  { expires: number; result: Promise<boolean> }
>();
function probeArchive(file: string): Promise<boolean> {
  const cached = diskProbes.get(file);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = fileOnDisk(file);
  diskProbes.delete(file);
  diskProbes.set(file, { expires: Date.now() + 10_000, result });
  if (diskProbes.size > 8192) deleteOldest(diskProbes);
  return result;
}

type Verify = (file: string | undefined, accept: () => void) => void;

/** Inspect once. Replay only the accept actions, in candidate order, after
 * probing each distinct archive. Gallery records never depend on outputPath. */
async function withDiskChecks<T>(
  inspect: (verify: Verify) => () => T | Promise<T>,
  disk = asyncDiskLookup(probeArchive)
): Promise<T> {
  const paths = new Set<string>();
  const pending: { file: string | undefined; accept: () => void }[] = [];
  const verify: Verify = (file, accept) => {
    if (file && disk.known(file) === undefined) paths.add(file);
    if (paths.size) pending.push({ file, accept });
    else if (!file || disk.known(file)) accept();
  };
  const finish = inspect(verify);
  if (paths.size) {
    await disk.lookUp(paths);
    paths.clear();
    for (const { file, accept } of pending)
      if (!file || disk.known(file)) accept();
  }
  return finish();
}

/**
 * Whether files are on disk, looked up asynchronously, each path once:
 * `lookUp()` looks up the paths not known yet, and `known()` answers from
 * what was looked up.
 */
export interface AsyncDiskLookup {
  lookUp(paths: Iterable<string>): Promise<void>;
  /** Whether a file is on disk, or undefined when it was not looked up. */
  known(filePath: string): boolean | undefined;
}

export function asyncDiskLookup(probe = fileOnDisk): AsyncDiskLookup {
  const known = new Map<string, Promise<boolean> | boolean>();
  return {
    async lookUp(paths) {
      const pending: Promise<boolean>[] = [];
      for (const filePath of paths) {
        const hit = known.get(filePath);
        if (hit instanceof Promise) pending.push(hit);
        if (hit !== undefined) continue;
        const lookup = probe(filePath);
        known.set(filePath, lookup);
        pending.push(
          lookup.then((found) => (known.set(filePath, found), found))
        );
      }
      await Promise.all(pending);
    },
    known(filePath) {
      const hit = known.get(filePath);
      return typeof hit === "boolean" ? hit : undefined;
    },
  };
}

const OWNED_ARCHIVE_LINKS = "module:owned_archive_links";
trackTopic(
  OWNED_ARCHIVE_LINKS,
  (["INSERT", "UPDATE", "DELETE"] as const).map((event) => ({
    table: "owned_archive_links",
    event,
  }))
);

export interface OwnedArchiveLink {
  source: DoujinSource;
  galleryId: string;
  archivePath: string;
  title: string | null;
}

let archiveLinksCache: {
  revision: number;
  byGallery: Map<string, OwnedArchiveLink>;
} | null = null;

function loadOwnedArchiveLinks(): Map<string, OwnedArchiveLink> {
  const byGallery = new Map<string, OwnedArchiveLink>();
  const rows = getDb()
    .select({
      source: schema.ownedArchiveLinks.source,
      galleryId: schema.ownedArchiveLinks.galleryId,
      archivePath: schema.ownedArchiveLinks.archivePath,
      title: schema.ownedArchiveLinks.title,
    })
    .from(schema.ownedArchiveLinks)
    .all();
  for (const row of rows) {
    if (!isDoujinSource(row.source) || !row.galleryId || !row.archivePath)
      continue;
    const link: OwnedArchiveLink = {
      source: row.source,
      galleryId: row.galleryId,
      archivePath: row.archivePath,
      title: row.title,
    };
    byGallery.set(identityKey(link), link);
  }
  return byGallery;
}

export function getOwnedArchiveLinks(): ReadonlyMap<string, OwnedArchiveLink> {
  getDb();
  if (isDbInTransaction()) return loadOwnedArchiveLinks();
  const revision = topicRevision(OWNED_ARCHIVE_LINKS);
  if (!archiveLinksCache || archiveLinksCache.revision !== revision) {
    archiveLinksCache = { revision, byGallery: loadOwnedArchiveLinks() };
  }
  return archiveLinksCache.byGallery;
}

/** Readable title derived from a .cbz filename (stripping extension and H-Tosho's ID suffix). */
function archiveDisplayName(filePath: string): string {
  return (
    path
      .basename(filePath)
      .replace(/\.cbz$/i, "")
      .replace(
        /\s*\[(?:(?:hitomi|nhentai)-\d+|ehentai-[1-9]\d{0,9}-[0-9a-f]{10,12})\]$/i,
        ""
      )
      .trim() || path.basename(filePath)
  );
}

/** An archive link request named a missing or invalid .cbz file. */
export class ArchiveLinkError extends Error {}

/**
 * Map a Doujin Provider gallery to an existing local .cbz archive on disk so
 * search and duplicate checks recognize it as In library without modifying the
 * archive itself.
 */
export async function linkGalleryToArchive(
  source: DoujinSource,
  galleryId: string,
  archivePath: string
): Promise<{ path: string; fileName: string; title: string }> {
  const trimmed = archivePath.trim();
  if (!trimmed || !path.isAbsolute(trimmed))
    throw new ArchiveLinkError("Archive path must be an absolute path.");
  const resolved = path.resolve(trimmed);
  if (!/\.cbz$/i.test(resolved))
    throw new ArchiveLinkError("Selected archive must be a .cbz file.");
  const stat = await fs.promises.stat(resolved).catch(() => null);
  if (!stat?.isFile())
    throw new ArchiveLinkError(
      "Selected archive was not found on disk or is not a file."
    );
  const canonical = await canonicalPathAsync(resolved);
  const title =
    getStoredIndex().entries.get(FILE_KEY_PREFIX + canonical)?.identity.title ||
    archiveDisplayName(canonical);
  const linkedAt = new Date().toISOString();
  getDb()
    .insert(schema.ownedArchiveLinks)
    .values({
      source,
      galleryId,
      archivePath: canonical,
      title,
      linkedAt,
    })
    .onConflictDoUpdate({
      target: [
        schema.ownedArchiveLinks.source,
        schema.ownedArchiveLinks.galleryId,
      ],
      set: {
        archivePath: canonical,
        title,
        linkedAt,
      },
    })
    .run();
  diskProbes.delete(canonical);
  invalidateBetterEditionFinds();
  return { path: canonical, fileName: path.basename(canonical), title };
}

/** Remove a user-chosen gallery-to-archive link (used when undoing "Already have it"). */
export function unlinkGalleryFromArchive(
  source: DoujinSource,
  galleryId: string
): boolean {
  const result = getDb()
    .delete(schema.ownedArchiveLinks)
    .where(
      and(
        eq(schema.ownedArchiveLinks.source, source),
        eq(schema.ownedArchiveLinks.galleryId, galleryId)
      )
    )
    .run();
  if (result.changes > 0) invalidateBetterEditionFinds();
  return result.changes > 0;
}

function buildChecker(
  excludedPaths: string[],
  includeOwned: boolean,
  owned: ReadonlySet<string>
): {
  inspect(incoming: GalleryIdentity[], verify: Verify): LibraryInspection;
} {
  const tasksByGallery = duplicateTasksByGallery();
  const excluded = new Set(excludedPaths.map(indexedPath));
  const index = getStoredIndex();
  const archiveLinks = getOwnedArchiveLinks();
  const tracked = (key: string) => owned.has(key) || tasksByGallery.has(key);
  const eligible = (candidate: GalleryIdentity) =>
    candidate.path
      ? availableFiles.has(candidate.path) && !excluded.has(candidate.path)
      : tracked(identityKey(candidate));
  const known = (key: string) =>
    [...(index.byStoreKey.get(key) ?? [])].some(eligible);
  const tags = galleryTagIndex();
  const eligibleTag = (candidate: GalleryIdentity) =>
    tracked(identityKey(candidate)) && !known(storeKey(candidate));

  const inspect = (
    incoming: GalleryIdentity[],
    verify: Verify
  ): LibraryInspection => {
    const incomingSet = new Set(incoming);
    // The checked galleries' own owned profiles: older downloads already have
    // title/artist/language profiles, so no provider backfill is needed. They
    // depend on what is checked, so they are indexed per check, ahead of the
    // tag profiles as a full scan would order them.
    const extrasByTitle = new Map<string, GalleryIdentity[]>();
    const extrasDirect = new Map<string, GalleryIdentity[]>();
    if (includeOwned)
      for (const item of incoming) {
        if (!tracked(identityKey(item)) || known(storeKey(item))) continue;
        const candidate = { ...item };
        for (const title of indexTitleKeys(candidate))
          listAdd(extrasByTitle, title, candidate);
        for (const key of candidate.sourceKeys ?? [])
          listAdd(extrasDirect, key, candidate);
        listAdd(extrasDirect, identityKey(candidate), candidate);
      }
    const ownedUncensored = new Set<string>();
    const incomingByTitle = new Map<string, GalleryIdentity[]>();
    if (!includeOwned)
      for (const item of incoming)
        for (const title of indexTitleKeys(item))
          listAdd(incomingByTitle, title, item);
    return {
      reports: incoming.map((item) => {
        const matches: DuplicateMatch[] = [];
        const seen = new Set<string>();
        const itemKey = identityKey(item);
        // Candidate order matches a full scan: user-linked archive first, then
        // stored rows by key, the checked items' own owned profiles, tag
        // profiles, and the selection.
        const itemTitleKeys = indexTitleKeys(item);
        const linked = archiveLinks.get(itemKey);
        let linkedOnlyStoreKey: string | null = null;
        const titleMatches = new Set<GalleryIdentity>();
        if (
          linked &&
          !excluded.has(linked.archivePath) &&
          !excluded.has(indexedPath(linked.archivePath))
        ) {
          const existing = index.entries.get(
            FILE_KEY_PREFIX + linked.archivePath
          )?.identity;
          const linkedCandidate: GalleryIdentity = existing
            ? {
                ...existing,
                sourceKeys: [
                  ...new Set([...(existing.sourceKeys ?? []), itemKey]),
                ],
              }
            : {
                source: "library",
                galleryId: linked.archivePath,
                path: linked.archivePath,
                title: linked.title || archiveDisplayName(linked.archivePath),
                artists: [],
                sourceKeys: [itemKey],
              };
          if (!existing?.sourceKeys?.includes(itemKey))
            linkedOnlyStoreKey = storeKey(linkedCandidate);
          titleMatches.add(linkedCandidate);
        }
        const storedCandidates = new Set<GalleryIdentity>();
        for (const title of itemTitleKeys) {
          const bucket = index.byTitle.get(title);
          if (bucket)
            for (const candidate of bucket)
              if (eligible(candidate)) storedCandidates.add(candidate);
        }
        for (const candidate of index.bySourceKey.get(itemKey) ?? [])
          if (eligible(candidate)) storedCandidates.add(candidate);
        if (includeOwned)
          for (const candidate of index.byGallery.get(itemKey) ?? [])
            if (eligible(candidate)) storedCandidates.add(candidate);
        for (const candidate of inKeyOrder(index, storedCandidates))
          titleMatches.add(candidate);
        for (const title of itemTitleKeys) {
          for (const candidate of extrasByTitle.get(title) ?? [])
            titleMatches.add(candidate);
          for (const candidate of tagCandidates(
            tags,
            tags.byTitle.get(title),
            eligibleTag
          ))
            titleMatches.add(candidate);
          for (const candidate of incomingByTitle.get(title) ?? [])
            titleMatches.add(candidate);
        }
        for (const candidate of extrasDirect.get(itemKey) ?? [])
          titleMatches.add(candidate);
        for (const candidate of tagCandidates(
          tags,
          tags.bySourceKey.get(itemKey),
          eligibleTag
        ))
          titleMatches.add(candidate);
        if (includeOwned)
          for (const candidate of tagCandidates(
            tags,
            tags.byGallery.get(itemKey),
            eligibleTag
          ))
            titleMatches.add(candidate);
        for (const candidate of titleMatches) {
          const confirmed =
            !incomingSet.has(candidate) &&
            (candidate.sourceKeys?.includes(itemKey) ||
              (includeOwned &&
                candidate.source === item.source &&
                candidate.galleryId === item.galleryId));
          if (
            !confirmed &&
            candidate.source === item.source &&
            candidate.galleryId === item.galleryId
          )
            continue;
          // A decensored upload can be a separate gallery on the same source.
          const better =
            confirmed || incomingSet.has(candidate)
              ? []
              : betterEditionReasons(item, candidate);
          // Edition matching tolerates a wider page gap than duplicates.
          if (
            !confirmed &&
            !better.length &&
            !incomingSet.has(candidate) &&
            isOwnedUncensoredEdition(item, candidate)
          )
            verify(candidate.path, () => ownedUncensored.add(itemKey));
          // A re-upload may have a new ID on the original provider. Require
          // a known length on both sides and an owned copy, not a queued sibling.
          if (
            !confirmed &&
            !better.length &&
            !candidate.path &&
            candidate.source === item.source &&
            (!item.pageCount ||
              !candidate.pageCount ||
              !owned.has(identityKey(candidate)))
          )
            continue;
          const reasons = confirmed
            ? [
                linkedOnlyStoreKey === storeKey(candidate)
                  ? "Linked to your library copy"
                  : "Same source gallery",
              ]
            : better.length
              ? better
              : duplicateReasons(item, candidate);
          if (!reasons.length || seen.has(storeKey(candidate))) continue;
          seen.add(storeKey(candidate));
          const task = tasksByGallery.get(identityKey(candidate));
          const match: DuplicateMatch = {
            title: candidate.title,
            source: candidate.source,
            galleryId: candidate.galleryId,
            artists: candidate.artists,
            language: candidate.language,
            pageCount: candidate.pageCount,
            path: candidate.path ?? task?.outputPath ?? undefined,
            taskId: task?.id,
            status: candidate.path
              ? "In library"
              : (task?.status ??
                (owned.has(identityKey(candidate)) ? "Owned" : "In selection")),
            reasons,
            confirmed,
            ...(better.length ? { betterEdition: true } : {}),
          };
          verify(candidate.path, () => matches.push(match));
        }
        return {
          source: parseDoujinSource(item.source),
          galleryId: item.galleryId,
          title: item.title,
          matches,
        };
      }),
      warnings: [...warnings],
      ownedUncensored,
    };
  };

  return {
    inspect,
  };
}

/**
 * The check a Better Edition verdict rests on: the library's matches, owned
 * galleries included, and which of the checked galleries are already owned
 * uncensored. It scans nothing, so it knows what the last scan read and what
 * was downloaded since.
 */
function inspectLibrary(
  items: GalleryIdentity[],
  verify: Verify
): LibraryInspection {
  return buildChecker([], true, ownedGalleryKeys()).inspect(items, verify);
}

/**
 * Of the given galleries, the keys of those H-Tosho already holds in the same
 * or an uncensored edition: one with a match that is no earlier edition and is
 * not the gallery itself, or with an owned uncensored edition of its work.
 * These are the galleries `findBetterEditions()` would not report, though an
 * earlier edition of them is owned too. No scan runs here, so a copy H-Tosho
 * has not read yet is not counted: the answer errs towards "not held".
 * Archives are looked up asynchronously; a caller that looks archives up
 * itself passes its `asyncDiskLookup()`, so no archive is looked up twice.
 */
export async function heldEditionKeys(
  items: GalleryIdentity[],
  disk: AsyncDiskLookup = asyncDiskLookup()
): Promise<Set<string>> {
  const held = new Set<string>();
  if (!items.length) return held;
  if (changedArchives.size) await scanLibrary(false, true);
  const { reports, ownedUncensored } = await withDiskChecks((verify) => {
    const inspection = inspectLibrary(items, verify);
    return () => inspection;
  }, disk);
  for (const report of reports) {
    const key = identityKey(report);
    if (
      ownedUncensored.has(key) ||
      report.matches.some((match) => !match.betterEdition && !match.confirmed)
    )
      held.add(key);
  }
  return held;
}

function duplicateReports(
  incoming: GalleryIdentity[],
  excludedPaths: string[],
  includeOwned: boolean,
  verify: Verify
): DuplicateCheck {
  const { reports, warnings: found } = buildChecker(
    excludedPaths,
    includeOwned,
    ownedGalleryKeys()
  ).inspect(incoming, verify);
  return { reports, warnings: found };
}

export async function findDuplicateReports(
  incoming: GalleryIdentity[],
  excludedPaths: string[] = [],
  includeOwned = false
): Promise<DuplicateCheck> {
  if (changedArchives.size) await scanLibrary(false, true);
  return withDiskChecks((verify) => {
    const result = duplicateReports(
      incoming,
      excludedPaths,
      includeOwned,
      verify
    );
    return () => result;
  });
}

const duplicateRevision = () =>
  topicRevision(
    STORED_IDENTITIES,
    "module:duplicate_tasks",
    OWNED_ARCHIVE_LINKS
  );

/** Keep checking and enqueueing in one turn once all possible archive matches have been probed. */
export async function withDuplicateChecker<T>(
  incoming: GalleryIdentity[][],
  use: (check: DuplicateChecker) => T
): Promise<T> {
  if (changedArchives.size) await scanLibrary(false, true);
  return withDiskChecks((verify) => {
    const batch = new Map(
      incoming.map((items) => [
        items,
        duplicateReports(items, [], false, verify),
      ])
    );
    const at = duplicateRevision();
    const generation = scanGeneration;
    return () => {
      // Only a concurrent write can introduce a candidate we have not probed.
      if (generation !== scanGeneration || at !== duplicateRevision())
        return withDuplicateChecker(incoming, use);
      return use((items) => {
        const result = batch.get(items);
        // A prior enqueue can change the next gallery's cross-source matches.
        if (result && at === duplicateRevision()) return result;
        return duplicateReports(items, [], false, verify);
      });
    };
  });
}

/**
 * The checked galleries that are a release of a work the user already has
 * (`isOwnedWork`). A fast check against already-indexed local library archives
 * and download identities — never scans directories or contacts Kavita.
 */
export async function findOwnedWorkKeys(
  incoming: GalleryIdentity[]
): Promise<Set<string>> {
  if (!incoming.length) return new Set();
  if (changedArchives.size) await scanLibrary(false, true);
  return withDiskChecks((verify) => {
    const keys = ownedWorkKeys(incoming, verify);
    return () => keys;
  });
}

/** Whether a known identity stands for something the user has, not just something they looked at. */
function ownedCandidates(): (candidate: GalleryIdentity) => boolean {
  const owned = ownedGalleryKeys();
  const tasks = duplicateTasksByGallery();
  return (candidate) =>
    candidate.path
      ? true
      : owned.has(identityKey(candidate)) || tasks.has(identityKey(candidate));
}

function ownedWorkKeys(
  incoming: GalleryIdentity[],
  verify: Verify
): Set<string> {
  const index = getStoredIndex();
  const tags = galleryTagIndex();
  const archiveLinks = getOwnedArchiveLinks();
  const eligible = ownedCandidates();
  const found = new Set<string>();
  for (const item of incoming) {
    const key = identityKey(item);
    const linked = archiveLinks.get(key);
    if (linked) verify(linked.archivePath, () => found.add(key));
    for (const candidate of index.bySourceKey.get(key) ?? []) {
      if (eligible(candidate)) verify(candidate.path, () => found.add(key));
    }
    if (found.has(key)) continue;
    const candidates = new Set<GalleryIdentity>();
    for (const title of indexTitleKeys(item))
      for (const bucket of [index.byTitle.get(title), tags.byTitle.get(title)])
        for (const candidate of bucket ?? [])
          if (eligible(candidate)) candidates.add(candidate);
    for (const candidate of candidates) {
      if (!candidate.path && identityKey(candidate) === key) continue;
      // The metadata comparison is cheap in memory; only a real match costs a filesystem check.
      if (isOwnedWork(item, candidate))
        verify(candidate.path, () => found.add(key));
    }
  }
  return found;
}

/** One local .cbz archive offered when linking a gallery the user already has. */
export interface LibraryArchiveOption {
  path: string;
  fileName: string;
  folder: string;
  title: string;
  artists: string[];
  pageCount?: number;
  suggested?: boolean;
}

export interface LibraryArchiveSearchResult {
  archives: LibraryArchiveOption[];
  total: number;
  suggestedCount: number;
}

const ARCHIVE_COLLATOR = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});

/**
 * Search local .cbz archives indexed by the duplicate-library scan (including
 * untagged archives) and rank close matches for `item` first.
 */
export async function searchLibraryArchives(
  options: {
    query?: string;
    item?: GalleryIdentity;
    limit?: number;
  } = {}
): Promise<LibraryArchiveSearchResult> {
  await scanLibrary(true);
  const byPath = new Map<
    string,
    {
      path: string;
      fileName: string;
      folder: string;
      title: string;
      titleAlt?: string;
      artists: string[];
      pageCount?: number;
      identity?: GalleryIdentity;
    }
  >();
  for (const { identity } of getStoredIndex().entries.values()) {
    if (
      identity.source !== "library" ||
      !identity.path ||
      !availableFiles.has(identity.path)
    )
      continue;
    byPath.set(identity.path, {
      path: identity.path,
      fileName: path.basename(identity.path),
      folder: path.basename(path.dirname(identity.path)),
      title: identity.title || archiveDisplayName(identity.path),
      titleAlt: identity.titleAlt,
      artists: identity.artists,
      pageCount: identity.pageCount,
      identity,
    });
  }
  for (const archivePath of untaggedStamps.keys()) {
    if (byPath.has(archivePath)) continue;
    byPath.set(archivePath, {
      path: archivePath,
      fileName: path.basename(archivePath),
      folder: path.basename(path.dirname(archivePath)),
      title: archiveDisplayName(archivePath),
      artists: [],
    });
  }

  const item = options.item;
  const itemCredits = item ? creditKeys(item) : null;
  const itemTitle = item ? coreTitle(item.title).toLowerCase() : "";
  const scoreFor = (
    entry: NonNullable<ReturnType<typeof byPath.get>>
  ): number => {
    if (!item || !itemCredits) return 0;
    const candidateCredits = entry.identity
      ? creditKeys(entry.identity)
      : creditKeys({
          source: "library",
          galleryId: entry.path,
          title: entry.title,
          artists: [],
        });
    const sameCredit = intersects(itemCredits, candidateCredits);
    const titleScore = Math.max(
      similarity(itemTitle, coreTitle(entry.title).toLowerCase()),
      entry.titleAlt
        ? similarity(itemTitle, coreTitle(entry.titleAlt).toLowerCase())
        : 0
    );
    const samePages =
      Boolean(item.pageCount) &&
      Boolean(entry.pageCount) &&
      item.pageCount === entry.pageCount;
    if (sameCredit && (titleScore >= 0.45 || samePages))
      return 1 + titleScore + (samePages ? 0.5 : 0);
    if (titleScore >= 0.65) return titleScore;
    return 0;
  };

  const scored = [...byPath.values()].map((entry) => ({
    entry,
    score: scoreFor(entry),
  }));
  const suggestedPaths = new Set(
    scored
      .filter((candidate) => candidate.score > 0)
      .toSorted((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((candidate) => candidate.entry.path)
  );

  const normalizedQuery = (options.query ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase();
  const tokens = normalizedQuery ? normalizedQuery.split(/\s+/) : [];
  const filtered = tokens.length
    ? scored.filter(({ entry }) => {
        const haystack = [
          entry.title,
          entry.titleAlt ?? "",
          entry.fileName,
          entry.folder,
          ...entry.artists,
        ]
          .join(" ")
          .normalize("NFKC")
          .toLowerCase();
        return tokens.every((token) => haystack.includes(token));
      })
    : scored;

  filtered.sort((a, b) => {
    const sugA = suggestedPaths.has(a.entry.path) ? a.score : 0;
    const sugB = suggestedPaths.has(b.entry.path) ? b.score : 0;
    if (sugA !== sugB) return sugB - sugA;
    if (normalizedQuery) {
      const startsA =
        a.entry.fileName.toLowerCase().startsWith(normalizedQuery) ||
        a.entry.title.toLowerCase().startsWith(normalizedQuery);
      const startsB =
        b.entry.fileName.toLowerCase().startsWith(normalizedQuery) ||
        b.entry.title.toLowerCase().startsWith(normalizedQuery);
      if (startsA !== startsB) return startsA ? -1 : 1;
    }
    return ARCHIVE_COLLATOR.compare(a.entry.fileName, b.entry.fileName);
  });

  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const archives: LibraryArchiveOption[] = filtered
    .slice(0, limit)
    .map(({ entry }) => ({
      path: entry.path,
      fileName: entry.fileName,
      folder: entry.folder,
      title: entry.title,
      artists: entry.artists,
      ...(entry.pageCount !== undefined ? { pageCount: entry.pageCount } : {}),
      ...(suggestedPaths.has(entry.path) ? { suggested: true } : {}),
    }));
  const suggestedCount = filtered.filter(({ entry }) =>
    suggestedPaths.has(entry.path)
  ).length;
  return { archives, total: filtered.length, suggestedCount };
}

/** Titles less alike than this are other works, unless the page counts agree. */
const CLOSE_TITLE = 0.6;

/**
 * The owned work closest to a gallery the user says they have, though
 * `isOwnedWork` did not recognize it: one by the same artist or circle with a
 * similar title or the same length. Null when nothing comes close.
 */
export function closestOwnedCopy(item: GalleryIdentity): string | null {
  const eligible = ownedCandidates();
  const credits = creditKeys(item);
  const title = coreTitle(item.title).toLowerCase();
  let closest: { title: string; score: number } | null = null;
  for (const candidate of [
    ...[...getStoredIndex().entries.values()].map(({ identity }) => identity),
    ...[...galleryTagIndex().profiles.values()].flatMap(
      ({ identity }) => identity ?? []
    ),
  ]) {
    if (
      !candidate.title ||
      identityKey(candidate) === identityKey(item) ||
      !eligible(candidate) ||
      !intersects(credits, creditKeys(candidate))
    )
      continue;
    const alike = similarity(title, coreTitle(candidate.title).toLowerCase());
    const samePages =
      Boolean(item.pageCount) && item.pageCount === candidate.pageCount;
    if (alike < CLOSE_TITLE && !samePages) continue;
    const score = alike + (samePages ? 0.5 : 0);
    if (!closest || score > closest.score)
      closest = { title: candidate.title, score };
  }
  return closest?.title ?? null;
}
