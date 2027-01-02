import fs from "node:fs";
import path from "node:path";
import type {
  KavitaLibrary,
  KavitaSeriesMetadataDto,
} from "../../src/kavita/types.js";

/** An empty Kavita series metadata DTO, defaulting every field tests omit. */
export function emptyKavitaMetadata(
  overrides: Partial<KavitaSeriesMetadataDto> = {}
): KavitaSeriesMetadataDto {
  return {
    id: 1,
    seriesId: 0,
    summary: "",
    genres: [],
    tags: [],
    writers: [],
    coverArtists: [],
    publishers: [],
    characters: [],
    pencillers: [],
    inkers: [],
    imprints: [],
    colorists: [],
    letterers: [],
    editors: [],
    translators: [],
    teams: [],
    locations: [],
    ageRating: 0,
    releaseYear: 0,
    language: "",
    maxCount: 0,
    totalCount: 0,
    publicationStatus: 0,
    webLinks: "",
    ...overrides,
  };
}

/** A Kavita library DTO, defaulting the fields a test does not exercise. */
export function kavitaLibrary(
  fields: Pick<KavitaLibrary, "id" | "name"> & Partial<KavitaLibrary>
): KavitaLibrary {
  return {
    mediaFormat: "manga",
    paths: fields.path ? [fields.path] : [],
    ...fields,
  };
}

/**
 * The chapters Kavita lists for a series once it has scanned `dir`, a folder on
 * this machine that Kavita sees as `kavitaDir`: one per .cbz file in it.
 */
export function scannedChapters(dir: string, kavitaDir = dir) {
  return fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".cbz"))
    .map((name, index) => ({
      id: index + 1,
      files: [{ filePath: path.join(kavitaDir, name) }],
    }));
}
