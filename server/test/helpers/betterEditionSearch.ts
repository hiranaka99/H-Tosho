import fs from "node:fs";
import path from "node:path";
import { afterEach } from "node:test";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { DoujinSource } from "../../src/contracts/doujin.js";
import { closeDb, getDb, schema } from "../../src/db/index.js";
import { doujinProviders } from "../../src/downloader/providers.js";
import type {
  DoujinProvider,
  DoujinSearchResult,
} from "../../src/downloader/types.js";
import { buildZip } from "../../src/downloader/zip.js";
import { invalidateDuplicateLibrary } from "../../src/services/galleryDuplicates.js";
import {
  DEFAULT_DOWNLOADER,
  setDoujinFeatures,
  setDownloaderSettings,
  setKavitaConnection,
} from "../../src/services/settings.js";
import { scannedChapters } from "./kavita.js";

export const SERIES_ID = 42;
export const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
const SOURCES = ["hitomi", "nhentai", "ehentai"] as const;

export interface ArchiveFields {
  title?: string;
  artist?: string;
  language?: string;
  tags?: string;
  web?: string;
  /** The pages' bytes, or how many unreadable ones to write. */
  pages?: number | readonly Buffer[];
}

/** A real archive with ComicInfo metadata, which the next search sees. */
export function writeArchive(file: string, fields: ArchiveFields): string {
  const { title, artist, language = "en", tags, web, pages = 20 } = fields;
  const xml = Object.entries({
    Title: title,
    Artist: artist,
    Tags: tags,
    LanguageISO: language,
    Web: web,
  })
    .map(([name, value]) => (value ? `<${name}>${value}</${name}>` : ""))
    .join("");
  const images =
    typeof pages === "number"
      ? Array.from({ length: pages }, () => Buffer.from("image"))
      : pages;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(`<ComicInfo>${xml}</ComicInfo>`),
      },
      ...images.map((data, index) => ({
        name: `${String(index + 1).padStart(3, "0")}.jpg`,
        data,
      })),
    ])
  );
  // The library scan is cached; a changed archive is only seen by a fresh one.
  invalidateDuplicateLibrary();
  return file;
}

/** A search result as a Doujin Provider's paged search returns it. */
export function gallery(
  source: DoujinSource,
  galleryId: string,
  title: string,
  patch: Partial<DoujinSearchResult> = {}
): DoujinSearchResult {
  return {
    source,
    galleryId,
    title,
    artists: ["Sample Artist"],
    language: "english",
    pageCount: 20,
    tags: [],
    url: `https://${source}.example/g/${galleryId}`,
    ...patch,
  };
}

/** Empty the search's tables and `more`, then reopen the database, as a restart would. */
export function resetDatabase(...more: SQLiteTable[]): void {
  for (const table of [
    schema.downloadQueue,
    schema.ownedGalleries,
    schema.galleryTags,
    schema.keyValueStore,
    schema.betterEditionFinds,
    schema.betterEditionSearched,
    schema.jobs,
    schema.jobLogs,
    ...more,
  ])
    getDb().delete(table).run();
  closeDb();
  setDoujinFeatures(true);
}

/** Connect to the fake Kavita, with a new library and download folder. */
export function newLibrary(dataDir: string) {
  const libraryRoot = fs.mkdtempSync(path.join(dataDir, "library-"));
  const seriesDir = path.join(libraryRoot, "Sample Series");
  fs.mkdirSync(seriesDir);
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: fs.mkdtempSync(path.join(dataDir, "downloads-")),
  });
  return { libraryRoot, seriesDir };
}

/** What a Kavita with one searched series answers, or null for any other request. */
export function kavitaAnswer(
  url: string,
  seriesDir: string,
  libraries = [
    {
      id: 1,
      name: "Doujinshi",
      type: 0,
      folders: [path.dirname(seriesDir)],
    },
  ],
  localDir = seriesDir
): Response | null {
  if (url.endsWith("/api/Library/libraries")) return Response.json(libraries);
  if (url.includes("/api/Search/chapters-by-series"))
    return Response.json(scannedChapters(localDir, seriesDir));
  if (url.endsWith(`/api/Series/${SERIES_ID}`))
    return Response.json({
      id: SERIES_ID,
      libraryId: 1,
      name: "Sample Series",
      folderPath: seriesDir,
    });
  return null;
}

/** Answer every request as `answer` does, and fail the test on any other. */
export function serve(answer: (url: string) => Response | null): void {
  globalThis.fetch = async (input) => {
    const response = answer(String(input));
    if (response) return response;
    throw new Error(`Unexpected network request: ${String(input)}`);
  };
}

/** Every result of a query, or one page of them with the total it states. */
type SearchAnswer =
  DoujinSearchResult[] | { items: DoujinSearchResult[]; total: number };

/** Stand in for all three Doujin Providers, which only their paged search may use. */
export function standInProviders(
  searchPage: (
    source: DoujinSource,
    query: string,
    signal?: AbortSignal
  ) => SearchAnswer | Promise<SearchAnswer>,
  overrides: (source: DoujinSource) => Partial<DoujinProvider> = () => ({})
): void {
  for (const source of SOURCES)
    doujinProviders[source] = {
      ...originalProviders[source],
      // No images to compare: these tests are about the queries.
      getSmallPages: undefined,
      async getGallery() {
        throw new Error("A Better Edition Search fetches no gallery page");
      },
      async search() {
        throw new Error("A Better Edition Search uses the paged search");
      },
      async searchPage(query, offset, limit, _sort, opts) {
        const answer = await searchPage(source, query, opts?.signal);
        const { items, total } = Array.isArray(answer)
          ? { items: answer, total: answer.length }
          : answer;
        return { items: items.slice(offset, offset + limit), total };
      },
      ...overrides(source),
    };
  invalidateDuplicateLibrary();
}

/** Put the providers and the network back after each test. */
export function cleanUpAfterTests(): void {
  afterEach(() => {
    Object.assign(doujinProviders, originalProviders);
    globalThis.fetch = originalFetch;
  });
}

/** One Owned Copy per artist: `Artist A`, `Artist B`, … */
export function copiesByArtists(seriesDir: string, count: number): string[] {
  const artists = Array.from(
    { length: count },
    (_, index) => `Artist ${String.fromCodePoint(65 + index)}`
  );
  for (const artist of artists)
    writeArchive(path.join(seriesDir, `${artist}.cbz`), {
      title: `Work by ${artist}`,
      artist,
    });
  return artists;
}

/** A stand-in that fails for the named artists and has a Better Edition for every other. */
export function failingFor(
  source: DoujinSource,
  failing: readonly string[] = []
) {
  return (query: string): DoujinSearchResult[] => {
    // Hitomi writes the artist as `artist_a`, nHentai as "Artist A".
    const letter = /artist:"?artist[ _](\w)/i.exec(query)?.[1].toUpperCase();
    const artist = `Artist ${letter}`;
    if (failing.includes(artist))
      throw new Error("The search host did not answer");
    return [
      gallery(source, `${letter}`, `Work by ${artist} [Uncensored]`, {
        artists: [artist],
      }),
    ];
  };
}
