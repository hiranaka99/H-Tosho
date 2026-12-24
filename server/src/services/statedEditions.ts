/**
 * Which downloads may have lost the tag that states their censorship edition,
 * and what their sources were found to state. Hitomi and nHentai downloads once
 * kept a gallery's first 40 tags only (`GALLERY_TAG_LIMIT`), so a later
 * "uncensored" was cut off.
 *
 * The one module that writes `gallery_editions`. `galleryDuplicates.ts` applies
 * the answers to the Owned Copies, joining the table to the tag profiles it
 * holds, and `cutOffEditions.ts` asks the sources.
 */
import path from "node:path";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  galleryReferencesInText,
  type GalleryReference,
} from "../contracts/doujinProviders/index.js";
import { isOneOf, parseJson, readField } from "../contracts/guards.js";
import { getDb, schema } from "../db/index.js";
import { joinNames } from "../downloader/comicinfo.js";
import { GALLERY_TAG_LIMIT } from "../downloader/util.js";
import { canonicalPathAsync } from "../lib/paths.js";
import {
  censorshipEdition,
  statesCensorship,
  type StatedEdition,
} from "./unifiedTitle.js";

/**
 * The Doujin Providers whose earlier downloads kept only so many tags. A fact
 * about those downloads, not a capability: E-Hentai isn't known to be affected.
 */
const CUT_OFF_SOURCES = ["hitomi", "nhentai"] as const;
export type CutOffSource = (typeof CUT_OFF_SOURCES)[number];
export const isCutOffSource = (source: string): source is CutOffSource =>
  isOneOf(CUT_OFF_SOURCES, source);

export interface CutOffGallery {
  source: CutOffSource;
  galleryId: string;
}

const STATED_EDITIONS: readonly StatedEdition[] = ["uncensored", "censored"];
export const isStatedEdition = (value: unknown): value is StatedEdition =>
  isOneOf(STATED_EDITIONS, value);

const table = schema.galleryEditions;
const ofGallery = (source: string, galleryId: string) =>
  and(eq(table.source, source), eq(table.galleryId, galleryId));

/** What a gallery was found to state: null when nothing, undefined when it wasn't checked. */
export function statedEdition(
  source: string,
  galleryId: string
): StatedEdition | null | undefined {
  const row = getDb()
    .select({ edition: table.edition })
    .from(table)
    .where(ofGallery(source, galleryId))
    .get();
  return row && (isStatedEdition(row.edition) ? row.edition : null);
}

/** Keep what a gallery's full tag list states. One that states nothing any more leaves an edition found before. */
export function keepStatedEdition(
  { source, galleryId }: CutOffGallery,
  edition: StatedEdition | null
): void {
  const insert = getDb().insert(table).values({ source, galleryId, edition });
  if (edition)
    insert
      .onConflictDoUpdate({
        target: [table.source, table.galleryId],
        set: { edition },
      })
      .run();
  else insert.onConflictDoNothing().run();
}

/** The tag names of a `gallery_tags` row. */
function recordedNames(tagsJson: string): string[] {
  const entries = parseJson(tagsJson);
  if (!Array.isArray(entries)) return [];
  return (entries as unknown[]).flatMap((entry) => {
    const name = typeof entry === "string" ? entry : readField(entry, "name");
    return typeof name === "string" ? [name] : [];
  });
}

/**
 * The recorded downloads that hold as many tags as were kept, state no edition
 * in their title or tags, and weren't checked yet.
 */
export function uncheckedRecords(): CutOffGallery[] {
  const tags = schema.galleryTags;
  return getDb()
    .select({
      source: tags.source,
      galleryId: tags.galleryId,
      title: tags.title,
      tagsJson: tags.tagsJson,
    })
    .from(tags)
    .leftJoin(
      table,
      and(eq(table.source, tags.source), eq(table.galleryId, tags.galleryId))
    )
    .where(
      and(
        inArray(tags.source, [...CUT_OFF_SOURCES]),
        isNull(table.galleryId),
        sql`CASE WHEN json_valid(${tags.tagsJson}) THEN json_array_length(${tags.tagsJson}) END >= ${GALLERY_TAG_LIMIT}`
      )
    )
    .all()
    .flatMap(({ source, galleryId, title, tagsJson }) =>
      isCutOffSource(source) &&
      censorshipEdition([title ?? ""], recordedNames(tagsJson)) === "unmarked"
        ? [{ source, galleryId }]
        : []
    );
}

/** The galleries completed downloads were saved from, by archive. Read on first use. */
export interface DownloadedArchives {
  /** Whether a download was saved under this archive's file name. */
  mayHold(file: string): boolean;
  galleryOf(file: string): Promise<CutOffGallery | null>;
}
export function downloadedArchives(): DownloadedArchives {
  let byName: Map<string, (CutOffGallery & { outputPath: string })[]> | null =
    null;
  const named = (file: string) => {
    if (!byName) {
      byName = new Map();
      const queue = schema.downloadQueue;
      for (const { source, galleryId, outputPath } of getDb()
        .select({
          source: queue.source,
          galleryId: queue.galleryId,
          outputPath: queue.outputPath,
        })
        .from(queue)
        .where(
          and(
            eq(queue.status, "completed"),
            inArray(queue.source, [...CUT_OFF_SOURCES]),
            isNotNull(queue.outputPath)
          )
        )
        .all()) {
        if (!outputPath || !isCutOffSource(source)) continue;
        const name = path.basename(outputPath);
        const rows = byName.get(name) ?? [];
        rows.push({ source, galleryId, outputPath });
        byName.set(name, rows);
      }
    }
    return byName.get(path.basename(file)) ?? [];
  };
  return {
    mayHold: (file) => named(file).length > 0,
    async galleryOf(file) {
      for (const { source, galleryId, outputPath } of named(file))
        if ((await canonicalPathAsync(path.resolve(outputPath))) === file)
          return { source, galleryId };
      return null;
    },
  };
}

/**
 * The gallery an archive names itself: the one it links to, which its file name
 * may settle among several, or without a link the one in its file name.
 */
function namedGallery(
  linked: readonly GalleryReference[],
  inFileName: GalleryReference | null
): GalleryReference | null {
  if (!linked.length) return inFileName;
  const settled =
    linked.find((ref) => ref.key === inFileName?.key) ?? linked[0];
  return settled.key === inFileName?.key ||
    linked.every((ref) => ref.key === settled.key)
    ? settled
    : null;
}

/**
 * The tags H-Tosho recorded for a download, as a ComicInfo that lost the one
 * stating an edition lists them: a record made since may have it. Null without
 * a record.
 */
function recordedTags({
  source,
  galleryId,
}: CutOffGallery): { count: number; listed: string } | null {
  const record = getDb()
    .select({ tagsJson: schema.galleryTags.tagsJson })
    .from(schema.galleryTags)
    .where(
      and(
        eq(schema.galleryTags.source, source),
        eq(schema.galleryTags.galleryId, galleryId)
      )
    )
    .get();
  if (!record) return null;
  const names = recordedNames(record.tagsJson);
  return {
    count: names.length,
    listed: joinNames(names.filter((name) => !statesCensorship(name))),
  };
}

/**
 * The gallery an archive that states no edition was downloaded from, when it
 * holds so many tags that the one stating it may have been cut off, or when the
 * gallery it links to was already found to state one.
 *
 * ComicInfo lists a tag once where Hitomi has it for both `female` and `male`,
 * so an archive may hold fewer than the download did: one with exactly the
 * recorded tags counts as the record does. An archive may have been replaced
 * by another under the same name. Without a link of its own it is therefore
 * only taken for the download saved at its path when it holds the recorded
 * tags, and for the gallery in its file name unless the record says otherwise.
 */
export async function cutOffGallery(
  file: string,
  comicInfo: { Tags?: string; Web?: string },
  inFileName: GalleryReference | null,
  downloads: DownloadedArchives
): Promise<CutOffGallery | null> {
  const linked = galleryReferencesInText(comicInfo.Web);
  const named = namedGallery(linked, inFileName);
  // Once the edition is known, a link is enough: the tags may have been edited.
  if (
    linked.length &&
    named &&
    isCutOffSource(named.source) &&
    statedEdition(named.source, named.galleryId)
  )
    return { source: named.source, galleryId: named.galleryId };
  const tags = (comicInfo.Tags ?? "").trim();
  const count = tags.split(",").filter((tag) => tag.trim()).length;
  // Each tag is listed for two areas at most.
  if (count * 2 < GALLERY_TAG_LIMIT) return null;
  const found = named ?? (await downloads.galleryOf(file));
  if (!found || !isCutOffSource(found.source)) return null;
  const gallery = { source: found.source, galleryId: found.galleryId };
  const record = recordedTags(gallery);
  const asRecorded = record?.listed === tags;
  if (count < GALLERY_TAG_LIMIT)
    return asRecorded && record.count >= GALLERY_TAG_LIMIT ? gallery : null;
  if (named && (linked.length || !record)) return gallery;
  return asRecorded ? gallery : null;
}
