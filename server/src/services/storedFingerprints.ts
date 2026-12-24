/**
 * Fingerprints kept between Better Edition Searches, so that a repeated search
 * neither fetches an image nor opens an archive it has seen before. The one
 * module that reads and writes `image_fingerprints`. A gallery is known by its
 * Doujin Provider and ID, an archive by its path and the library scan's change
 * stamp. An image that could not be had is never kept, so it is tried again.
 */
import { and, eq, inArray, lt, ne } from "drizzle-orm";
import type { DoujinSource } from "../contracts/doujin.js";
import {
  isBoolean,
  objectOf,
  parseJsonRecord,
  type Guard,
} from "../contracts/guards.js";
import { isPageSize, type PageSize } from "../contracts/pageSize.js";
import { getDb, schema } from "../db/index.js";
import { mapLimit } from "../lib/http.js";
import { FINGERPRINT_VERSION, type Fingerprint } from "./imageFingerprint.js";

const table = schema.imageFingerprints;
/** The `source` of an archive. */
const LIBRARY = "library";

const DAY_MS = 86_400_000;
/** Galleries no search has asked about for this long are forgotten. */
const GALLERY_RETENTION_DAYS = 90;
/** Changed records written together at the latest, so a search that dies loses little. */
const SAVE_AT = 100;
/** Rows read or deleted per statement, well under SQLite's limit on bound values. */
const BATCH = 400;
/** Archives a sweep looks up at once; their lookups share the server's limit. */
const ARCHIVES_AT_ONCE = 16;

/** One image of a gallery or an archive: its cover, or the page at a position, counted from 0. */
export type ImageName = "cover" | number;

/** What is known of one gallery's or archive's images. */
export interface KnownImages {
  /** How many pages it has; null when nothing has looked yet. */
  readonly pageCount: number | null;
  /** The typical size of an archive's pages; null when none was kept. */
  readonly pageSize: PageSize | null;
  get(image: ImageName): Fingerprint | undefined;
  keep(image: ImageName, fingerprint: Fingerprint): void;
  keepPageSize(size: PageSize): void;
  /** Note how many pages it turned out to have. Another number than before means other pages, so those and their size are forgotten. */
  countPages(count: number): void;
}

/** The kept fingerprints as one search uses them. */
export interface FingerprintStore {
  gallery(source: DoujinSource, galleryId: string): Promise<KnownImages>;
  /** Without a change stamp nothing says whether the archive changed, so nothing is kept. */
  archive(path: string, stamp: string | undefined): Promise<KnownImages>;
  /** Write what was learnt since the last time, in one transaction. */
  save(): void;
}

interface Item {
  source: string;
  itemId: string;
  stamp: string | null;
}
interface ItemRecord {
  item: Item;
  pageCount: number | null;
  pageSize: PageSize | null;
  images: Map<string, Fingerprint>;
}
type Row = typeof table.$inferSelect;

const idOf = ({ source, itemId }: Pick<Item, "source" | "itemId">) =>
  `${source}:${itemId}`;

const isHex: Guard<string> = (value): value is string =>
  typeof value === "string" && /^[0-9a-f]+$/.test(value);
/** A fingerprint as stored. One without a size is not used: the image is looked at again. */
const isStoredFingerprint = objectOf({
  coarse: isHex,
  fine: isHex,
  nearlyBlank: isBoolean,
  size: isPageSize,
});

const encoded = (images: ReadonlyMap<string, Fingerprint>): string =>
  JSON.stringify(
    Object.fromEntries(
      [...images].map(([image, fingerprint]) => [
        image,
        {
          ...fingerprint,
          coarse: fingerprint.coarse.toString(16),
          fine: fingerprint.fine.toString(16),
        },
      ])
    )
  );

function decoded(json: string): Map<string, Fingerprint> {
  const images = new Map<string, Fingerprint>();
  for (const [image, stored] of Object.entries(parseJsonRecord(json) ?? {}))
    if (isStoredFingerprint(stored))
      images.set(image, {
        ...stored,
        coarse: BigInt(`0x${stored.coarse}`),
        fine: BigInt(`0x${stored.fine}`),
      });
  return images;
}

function batches<T>(values: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < values.length; start += BATCH)
    out.push(values.slice(start, start + BATCH));
  return out;
}

/** The rows of these items, under `idOf()`. */
function readRows(items: readonly Item[]): Map<string, Row> {
  const bySource = new Map<string, string[]>();
  for (const { source, itemId } of items) {
    const ids = bySource.get(source);
    if (ids) ids.push(itemId);
    else bySource.set(source, [itemId]);
  }
  const rows = new Map<string, Row>();
  for (const [source, ids] of bySource)
    for (const batch of batches(ids))
      for (const row of getDb()
        .select()
        .from(table)
        .where(and(eq(table.source, source), inArray(table.itemId, batch)))
        .all())
        rows.set(idOf(row), row);
  return rows;
}

function writeRows(records: Iterable<ItemRecord>): void {
  const usedAt = Date.now();
  getDb().transaction((tx) => {
    for (const { item, pageCount, pageSize, images } of records) {
      const learnt = {
        stamp: item.stamp,
        version: FINGERPRINT_VERSION,
        pageCount,
        pageWidth: pageSize?.width ?? null,
        pageHeight: pageSize?.height ?? null,
        fingerprintsJson: encoded(images),
        usedAt,
      };
      tx.insert(table)
        .values({ source: item.source, itemId: item.itemId, ...learnt })
        .onConflictDoUpdate({
          target: [table.source, table.itemId],
          set: learnt,
        })
        .run();
    }
  });
}

/** What a row says of an item, or nothing when the archive or how fingerprints are made changed since. */
function recordFrom(item: Item, row: Row | undefined): ItemRecord {
  return row?.version === FINGERPRINT_VERSION && row.stamp === item.stamp
    ? {
        item,
        pageCount: row.pageCount,
        pageSize:
          row.pageWidth && row.pageHeight
            ? { width: row.pageWidth, height: row.pageHeight }
            : null,
        images: decoded(row.fingerprintsJson),
      }
    : { item, pageCount: null, pageSize: null, images: new Map() };
}

/** A record as `comparedImages.ts` uses it; `changed` is called after every change to it. */
function knownImages(record: ItemRecord, changed: () => void): KnownImages {
  return {
    get pageCount() {
      return record.pageCount;
    },
    get pageSize() {
      return record.pageSize;
    },
    get: (image) => record.images.get(String(image)),
    keep(image, fingerprint) {
      record.images.set(String(image), fingerprint);
      changed();
    },
    keepPageSize(size) {
      record.pageSize = size;
      changed();
    },
    countPages(count) {
      if (record.pageCount === count) return;
      record.pageCount = count;
      record.pageSize = null;
      for (const image of record.images.keys())
        if (image !== "cover") record.images.delete(image);
      changed();
    },
  };
}

/** Open the kept fingerprints for one search. */
export function openFingerprintStore(): FingerprintStore {
  /** Changed since the last save, by `idOf()`. */
  const unsaved = new Map<string, ItemRecord>();
  const save = () => {
    if (!unsaved.size) return;
    try {
      writeRows(unsaved.values());
    } catch (error) {
      // The comparison stands; only the next search has to look again.
      console.warn("[h-tosho] could not keep image fingerprints:", error);
    }
    unsaved.clear();
  };

  // What is asked for in one turn is read together: a query's comparisons all
  // start at once.
  let asked: { items: Item[]; rows: Promise<Map<string, Row>> } | null = null;
  const rowOf = async (item: Item): Promise<Row | undefined> => {
    if (!asked) {
      const items: Item[] = [];
      asked = {
        items,
        rows: Promise.resolve().then(() => {
          asked = null;
          return readRows(items);
        }),
      };
    }
    asked.items.push(item);
    return (await asked.rows).get(idOf(item));
  };

  const open = async (item: Item): Promise<KnownImages> => {
    const id = idOf(item);
    const row = await rowOf(item);
    const record = unsaved.get(id) ?? recordFrom(item, row);
    const changed = () => {
      unsaved.set(id, record);
      if (unsaved.size >= SAVE_AT) save();
    };
    // Saved again for being used, at most once a day.
    if (row && record.images.size && Date.now() - row.usedAt > DAY_MS)
      changed();
    return knownImages(record, changed);
  };

  return {
    gallery: (source, galleryId) =>
      open({ source, itemId: galleryId, stamp: null }),
    archive: async (path, stamp) =>
      stamp === undefined
        ? knownImages(
            {
              item: { source: LIBRARY, itemId: path, stamp: null },
              pageCount: null,
              pageSize: null,
              images: new Map(),
            },
            () => {}
          )
        : open({ source: LIBRARY, itemId: path, stamp }),
    save,
  };
}

/**
 * The daily maintenance: forget the archives that `isDeleted` says are gone,
 * and the galleries no search has used for 90 days.
 */
export async function pruneStoredFingerprints(
  isDeleted: (archivePath: string) => Promise<boolean>
): Promise<void> {
  getDb()
    .delete(table)
    .where(
      and(
        ne(table.source, LIBRARY),
        lt(table.usedAt, Date.now() - GALLERY_RETENTION_DAYS * DAY_MS)
      )
    )
    .run();
  const archives = getDb()
    .select({ id: table.id, path: table.itemId })
    .from(table)
    .where(eq(table.source, LIBRARY))
    .all();
  const gone: number[] = [];
  await mapLimit(archives, ARCHIVES_AT_ONCE, async (archive) => {
    if (await isDeleted(archive.path)) gone.push(archive.id);
  });
  for (const ids of batches(gone))
    getDb().delete(table).where(inArray(table.id, ids)).run();
}
