import fs from "node:fs";
import path from "node:path";
import { getDb, schema } from "../db/index.js";
import { getDownloaderSettings, getKavitaConnection } from "./settings.js";
import { invalidateBetterEditionFinds } from "./betterEditionFindsCache.js";
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { OwnedCopyRef } from "../contracts/betterEditionSearch.js";
import type { KavitaLibrary } from "../kavita/types.js";
import { getDoujinProvider } from "../downloader/providers.js";
import type { DoujinGallery } from "../downloader/types.js";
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
import { readComicInfoAndImageCount } from "../lib/cbz.js";
import { createPathTranslator } from "../kavita/libraryPaths.js";
import { parseComicInfo } from "../downloader/comicinfo.js";
import { mapLimit } from "../lib/http.js";
import {
  getEhentaiAccountSite,
  onEhentaiAccountChange,
} from "./ehentaiAccount.js";
import {
  censorshipEdition,
  withoutCensorshipLabels,
  type CensorshipEdition,
} from "./unifiedTitle.js";
import { deleteOldest } from "../lib/collections.js";
import {
  errnoCode,
  hasFields,
  isOneOf,
  isStringArray,
  parseJson,
  readField,
} from "../contracts/guards.js";

// A preflight resolves metadata, never image bytes. Reuse that result at enqueue
// and consume it in the worker so duplicate checking does not double provider traffic.
const prepared = new Map<
  string,
  { provider: unknown; at: number; gallery: Promise<DoujinGallery> }
>();

// An account/site cutover changes which galleries are even visible (ExHentai
// vs public E-Hentai): stale preflights must not survive the change.
onEhentaiAccountChange(() => {
  prepared.clear();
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
  const key = duplicateCacheKey(source, galleryId);
  const providerGetGallery = Reflect.get(provider, "getGallery") as unknown;
  let cached = prepared.get(key);
  if (
    !cached ||
    cached.provider !== providerGetGallery ||
    Date.now() - cached.at > 60_000
  ) {
    cached = {
      provider: providerGetGallery,
      at: Date.now(),
      gallery: provider.getGallery(galleryId),
    };
    prepared.set(key, cached);
    while (prepared.size > 64) deleteOldest(prepared);
  }
  if (consume) prepared.delete(key);
  try {
    return await cached.gallery;
  } catch (error) {
    if (prepared.get(key) === cached) prepared.delete(key);
    throw error;
  }
}

type GalleryKeyed = { source: string; galleryId: string };

const GALLERY_EDITIONS = ["uncensored", "censored"] as const;

/** A stored gallery identity; a malformed row throws, and callers skip it. */
function parseGalleryIdentity(json: string): GalleryIdentity {
  const value = parseJson(json);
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
    edition = read("edition");
  return {
    source: value.source,
    galleryId: value.galleryId,
    title: value.title,
    artists,
    ...(typeof titleAlt === "string" ? { titleAlt } : {}),
    ...(language === null || typeof language === "string" ? { language } : {}),
    ...(typeof pageCount === "number" ? { pageCount } : {}),
    ...(typeof storedPath === "string" ? { path: storedPath } : {}),
    ...(typeof stamp === "string" ? { stamp } : {}),
    ...(isStringArray(storedSourceKeys)
      ? { sourceKeys: storedSourceKeys }
      : {}),
    ...(isStringArray(tags) ? { tags } : {}),
    ...(isOneOf(GALLERY_EDITIONS, edition) ? { edition } : {}),
  };
}

export interface GalleryIdentity {
  source: string;
  galleryId: string;
  title: string;
  titleAlt?: string;
  artists: string[];
  language?: string | null;
  pageCount?: number;
  path?: string;
  stamp?: string;
  sourceKeys?: string[];
  /** Source tags of an incoming gallery; only their censorship edition is retained when stored. */
  tags?: string[];
  /** Censorship edition stated by tags (title labels are read separately). */
  edition?: "uncensored" | "censored";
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
function titleKeys(identity: GalleryIdentity): Set<string> {
  return new Set(
    [identity.title, identity.titleAlt ?? ""].flatMap((title) => {
      // Keep digits and chapter/volume identifiers. Only source wrapper annotations disappear.
      const work = title
        .replace(/^(?:\([^)]*\)\s*)?\[[^\]]+\]\s*/, "")
        .replace(/\s*\[([^\]]+)\]\s*$/g, (annotation, label: string) =>
          /\d|chapter|volume|part|final/i.test(label) ? annotation : ""
        )
        .trim();
      const unwrapped = work.replace(
        /(?:\s*\[[^\]\d]+\])+\s*$/g,
        (annotations) =>
          /chapter|volume|part|final/i.test(annotations) ? annotations : ""
      );
      return [normalize(title), normalize(work), normalize(unwrapped)].filter(
        (key) => key.length >= 6
      );
    })
  );
}

// Bracketed annotation groups doujin titles wrap around the work's name:
// "(C97) [Circle (Artist)] Title (Parody) [English] [Decensored]".
const ANNOTATION = String.raw`(?:\([^()]*\)|\[[^\[\]]*\]|\{[^{}]*\}|【[^【】]*】)`;
const LEADING_ANNOTATION = new RegExp(String.raw`^\s*${ANNOTATION}\s*`);
const TRAILING_ANNOTATION = new RegExp(String.raw`\s*(${ANNOTATION})\s*$`);
// A trailing annotation that may distinguish one part of a work from another
// ("(2)", "(Jou)"/"(Ge)", "[Zenpen]", "(Final)", "(II)") is kept, never stripped.
const PART_MARKER =
  /\d|[①-⑳]|^.\s*(?:[上中下続]|[前中後]編|[前中後]篇|完結編?|続編|総集編)\s*.$|chapter|volume|part|final|\b(?:ch|vol|ep|jou|chuu|ge|zenpen|chuuhen|kouhen|kanketsu|zoku|sequel|prequel|extra|omake|bonus|after|side|another|ex|[ivx]+)\b/i;

/** The work's own name with event, circle/artist, parody, language and release annotations removed. */
function coreTitle(raw: string): string {
  let title = raw.normalize("NFKC").trim();
  for (
    let match = LEADING_ANNOTATION.exec(title);
    match && match[0].length < title.length;
    match = LEADING_ANNOTATION.exec(title)
  ) {
    title = title.slice(match[0].length);
  }
  for (
    let match = TRAILING_ANNOTATION.exec(title);
    match && match.index > 0 && !PART_MARKER.test(match[1]);
    match = TRAILING_ANNOTATION.exec(title)
  ) {
    title = title.slice(0, match.index);
  }
  return title.trim();
}

/**
 * Looser title keys: annotation-free core titles (each side of a bilingual
 * "Japanese | English" title too) and titles too short for titleKeys. Only
 * trusted together with an exactly equal page count — see duplicateReasons.
 */
function coreTitleKeys(identity: GalleryIdentity): Set<string> {
  return new Set(
    [identity.title, identity.titleAlt ?? ""]
      .flatMap((title) => {
        const variants = [
          title,
          ...title.split(/\s+\|\s+/).filter((_, __, parts) => parts.length > 1),
        ];
        return variants.flatMap((variant) => [
          normalize(variant),
          normalize(coreTitle(variant)),
        ]);
      })
      .filter((key) => key.length >= 3)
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

/** Every key a candidate may be found by; duplicateReasons decides which ones count. */
function indexTitleKeys(identity: GalleryIdentity): Set<string> {
  return keySets(identity).index;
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
  if (!intersects(keysA.normalizedArtists, keysB.normalizedArtists)) return [];
  const languageA = keysA.langKey,
    languageB = keysB.langKey;
  if (languageA && languageB && languageA !== languageB) return [];
  if (a.pageCount && b.pageCount && a.pageCount !== b.pageCount) return [];
  const samePageCount = Boolean(a.pageCount && b.pageCount);
  // Exact titles stand on their own; a renamed or re-annotated title
  // ("(Mana) Ganyu" vs "Ganyu") also needs the identical page count.
  if (
    !intersects(keysA.exact, keysB.exact) &&
    !(samePageCount && intersects(keysA.core, keysB.core))
  )
    return [];
  return [
    "Same title",
    "Same artist",
    ...(languageA && languageB ? ["Same language"] : []),
    ...(samePageCount ? ["Same page count"] : []),
  ];
}

/** Censorship edition of a gallery, from its titles and any tag-stated edition. */
export function galleryEdition(identity: GalleryIdentity): CensorshipEdition {
  return keySets(identity).computedEdition;
}

function tagEdition(
  tags: readonly string[] | undefined
): GalleryIdentity["edition"] {
  const edition = censorshipEdition([], tags ?? []);
  return edition === "uncensored" || edition === "censored"
    ? edition
    : undefined;
}

/** Label-free copies are memoized per identity so their title keys are derived once too. */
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
  const stripped = {
    ...identity,
    title: withoutCensorshipLabels(identity.title),
    titleAlt:
      identity.titleAlt === undefined
        ? undefined
        : withoutCensorshipLabels(identity.titleAlt),
  };
  strippedIdentities.set(identity, {
    title: identity.title,
    titleAlt: identity.titleAlt,
    stripped,
  });
  return stripped;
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
  const incomingBase = keySets(incoming),
    ownedBase = keySets(owned);
  if (!intersects(incomingBase.normalizedArtists, ownedBase.normalizedArtists))
    return null;
  const languageA = incomingBase.langKey,
    languageB = ownedBase.langKey;
  if (languageA && languageB && languageA !== languageB) return null;
  const a = withoutCensorship(incoming),
    b = withoutCensorship(owned);
  const pagesA = a.pageCount ?? 0,
    pagesB = b.pageCount ?? 0;
  const pageGap = pagesA && pagesB ? Math.abs(pagesA - pagesB) : null;
  if (
    pageGap !== null &&
    pageGap > Math.max(2, Math.round(Math.max(pagesA, pagesB) * 0.1))
  )
    return null;
  const keysA = keySets(a),
    keysB = keySets(b);
  if (
    !intersects(keysA.exact, keysB.exact) &&
    !(pageGap === 0 && intersects(keysA.core, keysB.core))
  )
    return null;
  return { bothStateLanguage: Boolean(languageA && languageB) };
}

/**
 * The checked gallery is an uncensored or decensored edition of an owned copy
 * that is censored or not marked either way, and the same work as it
 * (`sameWorkAcrossEditions()`).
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
 * work. It need not be a duplicate: two uncensored releases of one work often
 * differ by a credit page, which the duplicate check reads as different
 * galleries. A gallery is no Better Edition while such a copy is owned.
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
const ACTIVE_TASK_STATUSES = ["completed", "queued", "downloading", "paused"];

export function recordGalleryIdentity(gallery: DoujinGallery): GalleryIdentity {
  const edition = tagEdition(gallery.tags);
  const identity: GalleryIdentity = {
    source: gallery.source,
    galleryId: gallery.galleryId,
    title: gallery.title,
    titleAlt: gallery.titleAlt,
    artists: gallery.artists ?? [],
    language: gallery.language,
    pageCount: gallery.pages.length || gallery.pageCount,
    ...(edition ? { edition } : {}),
  };
  saveIdentity(identity);
  return identity;
}

/* ---------------------------------------------------------------------------
 * In-memory index of the stored `duplicate-*` identities.
 *
 * Every write in this module (saveIdentity, scan pruning) updates the index in
 * place. A cheap index-only row count catches inserts and deletes made outside
 * this module, and invalidateDuplicateLibrary() forces a reload. A reload
 * reuses the previous object for every unchanged row, so JSON parsing and
 * title-key normalization only run for rows that actually changed.
 * ------------------------------------------------------------------------- */
const DUPLICATE_KEY_RANGE = and(
  gte(schema.keyValueStore.key, "duplicate-"),
  lt(schema.keyValueStore.key, "duplicate.")
);
interface StoredEntry {
  json: string;
  identity: GalleryIdentity;
}
interface StoredIndex {
  rowCount: number;
  entries: Map<string, StoredEntry>;
  rowKeys: WeakMap<GalleryIdentity, string>;
  byTitle: Map<string, Set<GalleryIdentity>>;
  bySourceKey: Map<string, Set<GalleryIdentity>>;
  byGallery: Map<string, Set<GalleryIdentity>>;
  byStoreKey: Map<string, Set<GalleryIdentity>>;
}
let storedIndex: StoredIndex | null = null;
let storedStale = true;

function bucketAdd(
  map: Map<string, Set<GalleryIdentity>>,
  key: string,
  identity: GalleryIdentity
): void {
  const bucket = map.get(key);
  if (bucket) bucket.add(identity);
  else map.set(key, new Set([identity]));
}
function bucketDelete(
  map: Map<string, Set<GalleryIdentity>>,
  key: string,
  identity: GalleryIdentity
): void {
  const bucket = map.get(key);
  if (bucket?.delete(identity) && !bucket.size) map.delete(key);
}
function indexEntry(
  index: StoredIndex,
  rowKey: string,
  entry: StoredEntry,
  add: boolean
): void {
  const { identity } = entry;
  const apply = add ? bucketAdd : bucketDelete;
  for (const title of indexTitleKeys(identity))
    apply(index.byTitle, title, identity);
  for (const key of identity.sourceKeys ?? [])
    apply(index.bySourceKey, key, identity);
  apply(index.byGallery, identityKey(identity), identity);
  apply(index.byStoreKey, storeKey(identity), identity);
  if (add) {
    index.entries.set(rowKey, entry);
    index.rowKeys.set(identity, rowKey);
  } else index.entries.delete(rowKey);
}
const storedRowCount = (): number =>
  getDb()
    .select({ n: sql<number>`count(*)` })
    .from(schema.keyValueStore)
    .where(DUPLICATE_KEY_RANGE)
    .get()?.n ?? 0;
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
    rowCount: rows.length,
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
  if (
    !storedIndex ||
    storedStale ||
    storedIndex.rowCount !== storedRowCount()
  ) {
    storedIndex = loadStoredIndex(storedIndex);
    storedStale = false;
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
  // A loaded index is current for this module's own writes; skipping the row
  // count here keeps a large library scan from re-counting once per archive.
  const index = storedIndex && !storedStale ? storedIndex : getStoredIndex();
  const previous = index.entries.get(key);
  // Re-previewing a gallery usually yields identical metadata: skip the write.
  if (previous?.json === valueJson) return;
  getDb()
    .insert(schema.keyValueStore)
    .values({ key, valueJson })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson },
    })
    .run();
  if (previous) indexEntry(index, key, previous, false);
  // A row that existed but could not be parsed is not in `entries`; the next
  // count check then disagrees and reloads, which is always safe.
  else index.rowCount++;
  indexEntry(
    index,
    key,
    { json: valueJson, identity: parseGalleryIdentity(valueJson) },
    true
  );
}
function deleteStoredRows(keys: string[]): void {
  if (!keys.length) return;
  const index = getStoredIndex();
  const db = getDb();
  db.transaction(() => {
    for (let i = 0; i < keys.length; i += 500)
      db.delete(schema.keyValueStore)
        .where(inArray(schema.keyValueStore.key, keys.slice(i, i + 500)))
        .run();
  });
  for (const key of keys) {
    const entry = index.entries.get(key);
    if (entry) {
      indexEntry(index, key, entry, false);
      index.rowCount--;
    }
  }
}

let scan: Promise<void> | null = null;
let scannedAt = 0;
let rootsKey = "";
let availableFiles = new Set<string>();
let warnings: string[] = [];
/** Negative cache of archive mtime/size stamps that lacked comparable ComicInfo metadata. */
const untaggedStamps = new Map<string, string>();
/** Library contents or stored identities changed: rescan (within the cache window) and reload. */
export function invalidateDuplicateLibrary(): void {
  scannedAt = 0;
  storedStale = true;
  invalidateBetterEditionFinds();
}

/** Incrementally record a newly completed archive without forcing a full library directory rescan. */
export async function noteDownloadedArchive(
  filePath: string,
  gallery: DoujinGallery
): Promise<void> {
  const abs = path.resolve(filePath);
  untaggedStamps.delete(abs);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(abs);
  } catch {
    invalidateDuplicateLibrary();
    return;
  }
  const stamp = `v5:${stat.mtimeMs}:${stat.size}`;
  const artists = (gallery.artists ?? [])
    .map((artist) => artist.trim())
    .filter(Boolean);
  const keys = [
    ...new Set([
      identityKey({ source: gallery.source, galleryId: gallery.galleryId }),
      ...(gallery.url ? sourceKeys(gallery.url) : []),
    ]),
  ];
  if (!gallery.title && !artists.length && !keys.length) {
    untaggedStamps.set(abs, stamp);
    availableFiles.delete(abs);
    return;
  }
  availableFiles.add(abs);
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
  });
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

async function scanLibrary(): Promise<void> {
  const settings = getDownloaderSettings();
  const paths = createPathTranslator(() => settings.libraryPathMappings);
  const conn = getKavitaConnection();
  // The stored mappings only detect a settings change here; they translate nothing.
  const key = JSON.stringify([
    settings.downloadDirectory,
    settings.libraryPathMappings,
    conn.baseUrl,
    conn.apiKey,
  ]);
  if (key === rootsKey && Date.now() - scannedAt < 5 * 60_000) return;
  if (scan) {
    await scan;
    return scanLibrary();
  }
  scan = (async () => {
    const problems: string[] = [];
    let missingMetadata = 0;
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
    for (const root of roots) {
      const absolute = path.resolve(root);
      if (visited.has(absolute)) continue;
      visited.add(absolute);
      wave.push(absolute);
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
            absolute !== path.resolve(settings.downloadDirectory || ".")
          ) {
            problems.push(`Library folder unavailable: ${absolute}`);
            unreadable.push(absolute);
          }
        }
      });
      wave = nextWave;
    }
    // Pick up rows written outside this module since the last check.
    storedStale = true;
    const previous = new Map<string, GalleryIdentity>();
    for (const { identity } of getStoredIndex().entries.values())
      if (identity.path) previous.set(identity.path, identity);
    const updatedIdentities: GalleryIdentity[] = [];
    const seenArchiveFiles = new Set(files);
    await mapLimit([...seenArchiveFiles], 6, async (file) => {
      try {
        const stat = await fs.promises.stat(file);
        // v5 also reads the censorship edition stated by ComicInfo Tags.
        const stamp = `v5:${stat.mtimeMs}:${stat.size}`;
        if (previous.get(file)?.stamp === stamp) {
          untaggedStamps.delete(file);
          return;
        }
        if (untaggedStamps.get(file) === stamp) {
          missingMetadata++;
          files.delete(file);
          return;
        }
        const { xml: raw, imageCount: count } =
          await readComicInfoAndImageCount(file);
        if (!raw) {
          untaggedStamps.set(file, stamp);
          missingMetadata++;
          files.delete(file);
          return;
        }
        const fields = parseComicInfo(raw).fields;
        const artists = `${fields.Artist ?? ""},${fields.Writer ?? ""}`
          .split(/[,;]/)
          .map((artist) => artist.trim())
          .filter(Boolean);
        const title = fields.Title?.trim() || fields.Series?.trim() || "";
        const baseName = path.basename(file);
        // Archives H-Tosho named itself end in `[<source>-<galleryId>].cbz`;
        // the named Doujin Provider's descriptor validates the gallery ID.
        const filenameKey = baseName.match(
          /\[(hitomi|nhentai|ehentai)-(\d+|[1-9]\d{0,9}-[0-9a-f]{10,12})\]\.cbz$/i
        );
        const filenameSource = filenameKey?.[1].toLowerCase();
        const filenameRef =
          filenameKey && isDoujinSource(filenameSource)
            ? parseGalleryReference(filenameKey[2], filenameSource)
            : null;
        const keys = [
          ...new Set([
            ...sourceKeys(fields.Web ?? ""),
            ...(filenameRef ? [filenameRef.key] : []),
          ]),
        ];
        if ((!title || !artists.length) && !keys.length) {
          untaggedStamps.set(file, stamp);
          missingMetadata++;
          files.delete(file);
          return;
        }
        untaggedStamps.delete(file);
        const originalFilename = baseName
          .replace(/\.cbz$/i, "")
          .replace(
            /\s*\[(?:(?:hitomi|nhentai)-\d+|ehentai-[1-9]\d{0,9}-[0-9a-f]{10,12})\]$/i,
            ""
          )
          .trim();
        const edition = tagEdition((fields.Tags ?? "").split(","));
        updatedIdentities.push({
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
        });
      } catch {
        files.delete(file);
        problems.push(`Could not read archive metadata: ${file}`);
      }
    });
    if (!unreadable.length) {
      for (const cachedFile of untaggedStamps.keys()) {
        if (!seenArchiveFiles.has(cachedFile))
          untaggedStamps.delete(cachedFile);
      }
    }
    if (updatedIdentities.length) {
      getDb().transaction(() => {
        for (const identity of updatedIdentities) saveIdentity(identity);
      });
    }
    pruneStoredIdentities(files, unreadable);
    availableFiles = files;
    if (missingMetadata)
      problems.push(
        `${missingMetadata} archive${missingMetadata === 1 ? "" : "s"} missing title or artist metadata could not be compared.`
      );
    warnings =
      problems.length > 10
        ? [
            ...problems.slice(0, 10),
            `${problems.length - 10} additional archive or folder warnings.`,
          ]
        : problems;
    rootsKey = key;
    scannedAt = Date.now();
    // What the library holds decides which Better Edition finds are listed.
    invalidateBetterEditionFinds();
  })();
  try {
    await scan;
  } finally {
    scan = null;
  }
}

/**
 * Drop identities that can never match again: archives that are gone (or no
 * longer comparable) from every folder that could be listed, and gallery
 * identities no download task or ownership refers to. Those are re-recorded
 * whenever the gallery is previewed or checked again.
 */
function pruneStoredIdentities(
  comparableFiles: Set<string>,
  unreadable: string[]
): void {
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
  const insideUnreadable = (file: string) =>
    unreadable.some(
      (dir) =>
        file === dir ||
        file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)
    );
  const stale: string[] = [];
  for (const [rowKey, { identity }] of getStoredIndex().entries) {
    if (identity.path) {
      if (
        rowKey === storeKey(identity) &&
        !comparableFiles.has(identity.path) &&
        !insideUnreadable(identity.path)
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
  deleteStoredRows(stale);
}

export async function prepareDuplicateCheck(
  items: { source: DoujinSource; galleryId: string; url?: string }[],
  refresh = false
): Promise<GalleryIdentity[]> {
  if (refresh) invalidateDuplicateLibrary();
  const identities = await mapLimit(items, 3, async (item) => {
    const gallery = await resolveDuplicateGallery(
      item.source,
      item.url ?? item.galleryId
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
  return betterEditionsIn(inspectLibrary(items));
}

/** The Better Edition verdicts of one check. */
function betterEditionsIn({
  reports,
  ownedUncensored,
}: LibraryInspection): Map<string, BetterEditionOf> {
  const out = new Map<string, BetterEditionOf>();
  for (const report of reports) {
    if (
      !report.matches.length ||
      ownedUncensored.has(identityKey(report)) ||
      !report.matches.every((match) => match.betterEdition)
    )
      continue;
    const ownedCopies = ownedCopiesOf(report.matches);
    out.set(`${report.source}:${report.galleryId}`, {
      ...ownedCopies[0],
      ownedCopies,
    });
  }
  return out;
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
    if (match.path && archives.has(path.resolve(match.path))) return true;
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
    }));
}

/** Search results already contain enough metadata; never fetch provider pages for a card badge. */
export async function lookupLibraryMatches(items: GalleryIdentity[]) {
  await scanLibrary();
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
 * One look at the library for a whole Better Edition Search: the archives the
 * scan holds, and Better Edition verdicts against what H-Tosho owned, had
 * queued and had on disk when it was taken.
 */
export interface LibrarySnapshot extends LibraryArchives {
  /**
   * `findBetterEditions()` against the snapshot: no scan runs, and each
   * archive is looked up on disk once however many checks match it.
   */
  betterEditions: (items: GalleryIdentity[]) => Map<string, BetterEditionOf>;
}

/**
 * Run the duplicate-library scan (within its cache window) once, and build
 * the checker a Better Edition Search reuses for every query. Read-only:
 * nothing is invalidated.
 */
export async function snapshotLibrary(): Promise<LibrarySnapshot> {
  await scanLibrary();
  // The snapshot outlives this call: it keeps its own copy of ownership.
  const checker = buildChecker([], true, new Set(ownedGalleryKeys()));
  return {
    ...libraryArchives(),
    betterEditions: (items) =>
      items.length ? betterEditionsIn(checker.inspect(items)) : new Map(),
  };
}

/* ---------------------------------------------------------------------------
 * Ownership and tag profiles, held in memory.
 *
 * Both tables have one writer, recordGalleryTags in the recommendations
 * module, which calls noteGalleryTagsRecorded after its writes commit. Rows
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
}
let heldFor: ReturnType<typeof getDb> | null = null;
let ownedKeys: Set<string> | null = null;
let tagProfiles: Map<string, GalleryIdentity | null> | null = null;

/** Drop the held copies when the database handle changed since they were loaded. */
function heldDb(): ReturnType<typeof getDb> {
  const db = getDb();
  if (db !== heldFor) {
    heldFor = db;
    ownedKeys = null;
    tagProfiles = null;
  }
  return db;
}
function ownedGalleryKeys(): Set<string> {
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
};
/** A row's comparable identity, or null when its artists are unreadable. */
function tagProfile(row: TagRow): GalleryIdentity | null {
  try {
    const artists: unknown = JSON.parse(row.artistsJson);
    if (
      !Array.isArray(artists) ||
      !artists.every((artist): artist is string => typeof artist === "string")
    )
      return null;
    return {
      source: row.source,
      galleryId: row.galleryId,
      title: row.title ?? "",
      artists,
      language: row.language,
    };
  } catch {
    return null;
  }
}
function galleryTagProfiles(): Map<string, GalleryIdentity | null> {
  const db = heldDb();
  if (!tagProfiles) {
    tagProfiles = new Map();
    for (const row of db.select(TAG_ROW).from(schema.galleryTags).all())
      tagProfiles.set(identityKey(row), tagProfile(row));
  }
  return tagProfiles;
}
function tagIdentities(): { key: string; identity: GalleryIdentity }[] {
  const out: { key: string; identity: GalleryIdentity }[] = [];
  for (const [key, identity] of galleryTagProfiles())
    if (identity) out.push({ key, identity });
  return out;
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
  const db = heldDb();
  const key = identityKey({ source, galleryId });
  if (owned) ownedKeys?.add(key);
  // An owned gallery, or a held copy of its work, is never listed as a find.
  invalidateBetterEditionFinds();
  if (!tagProfiles) return;
  const row = db
    .select(TAG_ROW)
    .from(schema.galleryTags)
    .where(
      and(
        eq(schema.galleryTags.source, source),
        eq(schema.galleryTags.galleryId, galleryId)
      )
    )
    .get();
  // An upsert keeps an existing row's position; a new row is appended.
  if (row) tagProfiles.set(key, tagProfile(row));
}

interface TaskRef {
  id: number;
  status: string;
  outputPath: string | null;
}
export interface DuplicateChecker {
  /** Same result as findDuplicateReports(incoming, excludedPaths) against the checker's snapshot. */
  check(incoming: GalleryIdentity[]): {
    reports: DuplicateReport[];
    warnings: string[];
  };
  /** Record a task enqueued after the snapshot (by id), so later checks see it as a fresh check would. */
  noteQueued(identity: GalleryIdentity, taskId: number): void;
}

/**
 * Build the candidate set (stored identities, ownership, active tasks and tag
 * profiles) once. A batch that checks and enqueues items one at a time shares
 * one checker instead of reloading everything per item.
 */
export function createDuplicateChecker(
  excludedPaths: string[] = []
): DuplicateChecker {
  // The checker outlives this call: it keeps its own copy of ownership.
  return buildChecker(excludedPaths, false, new Set(ownedGalleryKeys()));
}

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

/** Whether a file is on disk, each path asked about once. */
export function diskLookup(): (filePath: string) => boolean {
  const known = new Map<string, boolean>();
  return (filePath) => {
    let hit = known.get(filePath);
    if (hit === undefined) {
      hit = fs.existsSync(filePath);
      known.set(filePath, hit);
    }
    return hit;
  };
}

/** Archive lookups on disk in flight at once, across every caller. */
const DISK_LOOKUPS_AT_ONCE = 16;
let diskLookupsInFlight = 0;
const waitingDiskLookups: (() => void)[] = [];

/**
 * Whether a file is on disk, without blocking the event loop. A slow or
 * unmounted share holds up only the lookups waiting on it: at most
 * `DISK_LOOKUPS_AT_ONCE` are in flight, so the rest of the server keeps its
 * share of the I/O threads.
 */
async function fileOnDisk(filePath: string): Promise<boolean> {
  if (diskLookupsInFlight < DISK_LOOKUPS_AT_ONCE) diskLookupsInFlight++;
  else await new Promise<void>((resolve) => waitingDiskLookups.push(resolve));
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  } finally {
    // The slot passes straight to the next waiting lookup.
    const next = waitingDiskLookups.shift();
    if (next) next();
    else diskLookupsInFlight--;
  }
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

export function asyncDiskLookup(): AsyncDiskLookup {
  const known = new Map<string, Promise<boolean> | boolean>();
  return {
    async lookUp(paths) {
      const pending: Promise<boolean>[] = [];
      for (const filePath of paths) {
        const hit = known.get(filePath);
        if (hit instanceof Promise) pending.push(hit);
        if (hit !== undefined) continue;
        const lookup = fileOnDisk(filePath);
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

function buildChecker(
  excludedPaths: string[],
  includeOwned: boolean,
  owned: ReadonlySet<string>,
  pathExists = diskLookup()
): DuplicateChecker & {
  inspect(incoming: GalleryIdentity[]): LibraryInspection;
} {
  const db = getDb();
  const tasksByGallery = new Map<string, TaskRef>(
    db
      .select({
        id: schema.downloadQueue.id,
        source: schema.downloadQueue.source,
        galleryId: schema.downloadQueue.galleryId,
        status: schema.downloadQueue.status,
        outputPath: schema.downloadQueue.outputPath,
      })
      .from(schema.downloadQueue)
      .where(inArray(schema.downloadQueue.status, ACTIVE_TASK_STATUSES))
      .all()
      .map((task) => [identityKey(task), task])
  );
  const excluded = new Set(excludedPaths.map((file) => path.resolve(file)));
  const index = getStoredIndex();
  const tracked = (key: string) => owned.has(key) || tasksByGallery.has(key);
  const eligible = (candidate: GalleryIdentity) =>
    candidate.path
      ? availableFiles.has(candidate.path) && !excluded.has(candidate.path)
      : tracked(identityKey(candidate));
  const known = (key: string) =>
    [...(index.byStoreKey.get(key) ?? [])].some(eligible);
  const push = (
    map: Map<string, GalleryIdentity[]>,
    key: string,
    identity: GalleryIdentity
  ) => {
    const list = map.get(key);
    if (list) list.push(identity);
    else map.set(key, [identity]);
  };
  /** Index extras and tag profiles, which are few or cheap to index per checker. */
  const indexLocal = (
    candidates: readonly GalleryIdentity[],
    byTitle: Map<string, GalleryIdentity[]>,
    direct: Map<string, GalleryIdentity[]>
  ) => {
    for (const candidate of candidates) {
      for (const title of indexTitleKeys(candidate))
        push(byTitle, title, candidate);
      for (const key of candidate.sourceKeys ?? [])
        push(direct, key, candidate);
      if (includeOwned) push(direct, identityKey(candidate), candidate);
    }
  };
  const tags: GalleryIdentity[] = [];
  for (const { key, identity } of tagIdentities()) {
    if (tracked(key) && !known(`duplicate-gallery:${key}`)) tags.push(identity);
  }
  // Stored identities use the shared index and are filtered by eligibility on read.
  const local = new Map<string, GalleryIdentity[]>();
  const localDirect = new Map<string, GalleryIdentity[]>();
  indexLocal(tags, local, localDirect);

  const inspect = (incoming: GalleryIdentity[]): LibraryInspection => {
    const incomingSet = new Set(incoming);
    // The checked galleries' own owned profiles: older downloads already have
    // title/artist/language profiles, so no provider backfill is needed. They
    // depend on what is checked, so they are indexed per check, ahead of the
    // tag profiles as a full scan would order them.
    const extras: GalleryIdentity[] = [];
    if (includeOwned)
      for (const item of incoming)
        if (tracked(identityKey(item)) && !known(storeKey(item)))
          extras.push({ ...item });
    const extrasByTitle = new Map<string, GalleryIdentity[]>();
    const extrasDirect = new Map<string, GalleryIdentity[]>();
    indexLocal(extras, extrasByTitle, extrasDirect);
    const ownedUncensored = new Set<string>();
    const incomingByTitle = new Map<string, GalleryIdentity[]>();
    if (!includeOwned)
      for (const item of incoming)
        for (const title of indexTitleKeys(item))
          push(incomingByTitle, title, item);
    return {
      reports: incoming.map((item) => {
        const matches: DuplicateMatch[] = [];
        const seen = new Set<string>();
        const itemKey = identityKey(item);
        // Candidate order matches a full scan: stored rows by key, then the
        // checked items' own owned profiles, tag profiles, and the selection.
        const itemTitleKeys = indexTitleKeys(item);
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
        const titleMatches = new Set<GalleryIdentity>(
          inKeyOrder(index, storedCandidates)
        );
        for (const title of itemTitleKeys) {
          for (const candidate of extrasByTitle.get(title) ?? [])
            titleMatches.add(candidate);
          for (const candidate of local.get(title) ?? [])
            titleMatches.add(candidate);
          for (const candidate of incomingByTitle.get(title) ?? [])
            titleMatches.add(candidate);
        }
        for (const candidate of extrasDirect.get(itemKey) ?? [])
          titleMatches.add(candidate);
        for (const candidate of localDirect.get(itemKey) ?? [])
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
          // A decensored upload is usually a separate gallery on the same source, so
          // better editions are compared even where same-source duplicates are not.
          const better =
            confirmed || incomingSet.has(candidate)
              ? []
              : betterEditionReasons(item, candidate);
          // Like an earlier edition, an owned uncensored edition is looked
          // for even where same-source duplicates are not compared.
          if (
            !confirmed &&
            !better.length &&
            !incomingSet.has(candidate) &&
            isOwnedUncensoredEdition(item, candidate) &&
            (!candidate.path || pathExists(candidate.path))
          )
            ownedUncensored.add(itemKey);
          if (
            !confirmed &&
            !better.length &&
            !candidate.path &&
            candidate.source === item.source
          )
            continue;
          const reasons = confirmed
            ? ["Same source gallery"]
            : better.length
              ? better
              : duplicateReasons(item, candidate);
          if (
            !reasons.length ||
            seen.has(storeKey(candidate)) ||
            (candidate.path && !pathExists(candidate.path))
          )
            continue;
          seen.add(storeKey(candidate));
          const task = tasksByGallery.get(identityKey(candidate));
          matches.push({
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
          });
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
    check(incoming) {
      const { reports, warnings: found } = inspect(incoming);
      return { reports, warnings: found };
    },
    inspect,
    noteQueued(identity, taskId) {
      // The enqueued gallery's identity is already stored (prepareDuplicateCheck
      // recorded it); its task is what makes it a candidate. Enqueueing may
      // already have claimed the task, so read its current status.
      const task = db
        .select({
          id: schema.downloadQueue.id,
          status: schema.downloadQueue.status,
          outputPath: schema.downloadQueue.outputPath,
        })
        .from(schema.downloadQueue)
        .where(eq(schema.downloadQueue.id, taskId))
        .get();
      if (task && ACTIVE_TASK_STATUSES.includes(task.status))
        tasksByGallery.set(identityKey(identity), task);
    },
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
  pathExists?: (filePath: string) => boolean
): LibraryInspection {
  return buildChecker([], true, ownedGalleryKeys(), pathExists).inspect(items);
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
  // The check asks about archives as it meets them. Those it asked about and
  // were not known are looked up, and the check runs again, until it has
  // asked about nothing new. Until then, an unknown archive counts as on disk.
  let inspection: LibraryInspection;
  for (;;) {
    const unknown = new Set<string>();
    inspection = inspectLibrary(items, (filePath) => {
      const found = disk.known(filePath);
      if (found !== undefined) return found;
      unknown.add(filePath);
      return true;
    });
    if (!unknown.size) break;
    await disk.lookUp(unknown);
  }
  const { reports, ownedUncensored } = inspection;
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

/** Synchronous check immediately before enqueue closes races with other requests. */
export function findDuplicateReports(
  incoming: GalleryIdentity[],
  excludedPaths: string[] = [],
  includeOwned = false
): { reports: DuplicateReport[]; warnings: string[] } {
  return buildChecker(excludedPaths, includeOwned, ownedGalleryKeys()).check(
    incoming
  );
}

export interface KnownLibraryDuplicateState {
  index: StoredIndex;
  owned: Set<string>;
  tasks: Set<string>;
}

/** Snapshot stored duplicate index + ownership + active tasks once across batches. */
export function createKnownLibraryDuplicateState(): KnownLibraryDuplicateState | null {
  const index = getStoredIndex();
  if (!index.entries.size) return null;
  const db = getDb();
  const owned = new Set(ownedGalleryKeys());
  const tasks = new Set(
    db
      .select({
        source: schema.downloadQueue.source,
        galleryId: schema.downloadQueue.galleryId,
      })
      .from(schema.downloadQueue)
      .where(inArray(schema.downloadQueue.status, ACTIVE_TASK_STATUSES))
      .all()
      .map(identityKey)
  );
  return { index, owned, tasks };
}

/**
 * Fast synchronous check against already-indexed local library archives and
 * cross-source download identities — never scans directories or contacts Kavita.
 */
export function findKnownLibraryDuplicateKeys(
  incoming: GalleryIdentity[],
  preloadedState?: KnownLibraryDuplicateState | null
): Set<string> {
  if (!incoming.length) return new Set();
  const state =
    preloadedState !== undefined
      ? preloadedState
      : createKnownLibraryDuplicateState();
  if (!state) return new Set();
  const { index, owned, tasks } = state;
  const eligible = (candidate: GalleryIdentity) =>
    candidate.path
      ? true
      : owned.has(identityKey(candidate)) || tasks.has(identityKey(candidate));
  const existsCache = new Map<string, boolean>();
  const pathExists = (filePath: string): boolean => {
    let hit = existsCache.get(filePath);
    if (hit === undefined) {
      hit = fs.existsSync(filePath);
      existsCache.set(filePath, hit);
    }
    return hit;
  };
  const duplicates = new Set<string>();
  for (const item of incoming) {
    const key = identityKey(item);
    let directMatched = false;
    for (const candidate of index.bySourceKey.get(key) ?? []) {
      if (
        eligible(candidate) &&
        (!candidate.path || pathExists(candidate.path))
      ) {
        duplicates.add(key);
        directMatched = true;
        break;
      }
    }
    if (directMatched) continue;
    const titleCandidates = new Set<GalleryIdentity>();
    for (const title of indexTitleKeys(item))
      for (const candidate of index.byTitle.get(title) ?? [])
        if (eligible(candidate)) titleCandidates.add(candidate);
    for (const candidate of titleCandidates) {
      if (
        !candidate.path &&
        candidate.source === item.source &&
        candidate.galleryId === item.galleryId
      )
        continue;
      // The metadata comparison is cheap in memory; only a real match costs a filesystem check.
      // A better edition of an owned copy is not a duplicate of it.
      if (
        duplicateReasons(item, candidate).length > 0 &&
        !betterEditionReasons(item, candidate).length &&
        (!candidate.path || pathExists(candidate.path))
      ) {
        duplicates.add(key);
        break;
      }
    }
  }
  return duplicates;
}
