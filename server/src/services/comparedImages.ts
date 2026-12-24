/**
 * The images an image comparison looks at, as fingerprints: those of galleries,
 * fetched from their Doujin Provider, and those of Owned Copies, read from
 * their archives. Each is fetched or read only when asked for and not known from
 * an earlier search (`storedFingerprints.ts`), tried twice, and null when it
 * still could not be had.
 */
import type { DoujinSource } from "../contracts/doujin.js";
import { fetchCover } from "../downloader/coverFetch.js";
import { doujinProviders } from "../downloader/providers.js";
import type { DoujinSearchResult, SmallPage } from "../downloader/types.js";
import { readCoverImage, withPageImages } from "../lib/cbz.js";
import { createSlots } from "../lib/slots.js";
import type { Fingerprint, Fingerprinter } from "./imageFingerprint.js";
import { sampledPositions } from "./pageSampling.js";
import type {
  FingerprintStore,
  ImageName,
  KnownImages,
} from "./storedFingerprints.js";

/** Images fetched at once from one Doujin Provider. */
const FETCHES_AT_ONCE = 4;
/** Archives read at once: library storage may be a slow share. */
const ARCHIVES_AT_ONCE = 2;

export type ComparedGallery = Pick<
  DoujinSearchResult,
  "source" | "galleryId" | "coverUrl"
>;

/** The Doujin Provider lists no such image, so nothing was asked for and nothing failed. */
export type NotOffered = "not-offered";

/** One gallery's images. */
export interface GalleryImages {
  cover(): Promise<Fingerprint | NotOffered | null>;
  pages(): Promise<GalleryPages | NotOffered | null>;
}
export interface GalleryPages {
  count: number;
  /** The page at a position, counted from 0. */
  page(position: number): Promise<Fingerprint | null>;
}

/** One Owned Copy's images. */
export interface CopyImages {
  cover(): Promise<Fingerprint | null>;
  /** Its sampled pages (`sampledPositions()`), and how many it has in all. */
  sampledPages(): Promise<CopyPages | null>;
}
export interface CopyPages {
  count: number;
  sampled: { position: number; fingerprint: Fingerprint | null }[];
}

/** What `read` gives, asked a second time when it gives nothing or fails. */
async function triedTwice<T>(read: () => Promise<T | null>): Promise<T | null> {
  const attempt = () => read().catch(() => null);
  return (await attempt()) ?? attempt();
}

/** `ask`, asked once however often its answer is wanted. */
function once<T>(ask: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => (answer ??= ask());
}

/** What `make` gives for a key, made once. */
function onceEach<K, V>(make: (key: K) => V): (key: K) => V {
  const made = new Map<K, V>();
  return (key) => {
    let value = made.get(key);
    if (value === undefined) {
      value = make(key);
      made.set(key, value);
    }
    return value;
  };
}

/** The fingerprint `known` holds of an image, or else the one `ask` gives, kept from then on. */
async function knownOr(
  known: KnownImages,
  image: ImageName,
  ask: () => Promise<Fingerprint | null>
): Promise<Fingerprint | null> {
  const before = known.get(image);
  if (before) return before;
  const fingerprint = await ask();
  if (fingerprint) known.keep(image, fingerprint);
  return fingerprint;
}

/** The images of galleries. Aborting `signal` cancels the requests underway and sends no other. */
export function openGalleryImages(
  fingerprint: Fingerprinter,
  store: FingerprintStore,
  signal?: AbortSignal
): (gallery: ComparedGallery) => GalleryImages {
  const fetchSlot = onceEach((_source: DoujinSource) =>
    createSlots(FETCHES_AT_ONCE)
  );
  const fetched = <T>(
    source: DoujinSource,
    ask: () => Promise<T | null>
  ): Promise<T | null> =>
    fetchSlot(source)(() =>
      triedTwice(async () => {
        signal?.throwIfAborted();
        return ask();
      })
    );
  const image = (source: DoujinSource, url: string) =>
    fetched(source, async () => {
      const answer = await fetchCover(url, signal, {
        cancelFetch: true,
        keep: false,
      });
      return answer.ok ? fingerprint(answer.bytes) : null;
    });
  return ({ source, galleryId, coverUrl }) => {
    const provider = doujinProviders[source];
    const images = once(() => store.gallery(source, galleryId));
    const listed = once(async () => {
      const pages = await fetched<SmallPage[] | NotOffered>(
        source,
        async () => provider.getSmallPages?.(galleryId, signal) ?? "not-offered"
      );
      if (pages && pages !== "not-offered")
        (await images()).countPages(pages.length);
      return pages;
    });
    return {
      cover: once(async () => {
        const known = await images();
        if (!coverUrl) return known.get("cover") ?? "not-offered";
        return knownOr(known, "cover", () =>
          image(source, provider.smallCoverUrl?.(coverUrl) ?? coverUrl)
        );
      }),
      pages: once(async () => {
        const known = await images();
        let count = known.pageCount;
        if (count === null) {
          const pages = await listed();
          if (!pages || pages === "not-offered") return pages;
          count = pages.length;
        }
        return {
          count,
          page: onceEach((position) =>
            knownOr(known, position, async () => {
              // Listed only now when every page looked at before was known.
              const pages = await listed();
              if (!pages || pages === "not-offered") return null;
              const page = pages.at(position);
              return page ? image(source, page.url) : null;
            })
          ),
        };
      }),
    };
  };
}

/** The sampled pages of an archive when all of them are known, so it need not be opened. */
function knownSample(known: KnownImages): CopyPages | null {
  if (known.pageCount === null) return null;
  const sampled: CopyPages["sampled"] = [];
  for (const position of sampledPositions(known.pageCount)) {
    const fingerprint = known.get(position);
    if (!fingerprint) return null;
    sampled.push({ position, fingerprint });
  }
  return { count: known.pageCount, sampled };
}

/**
 * The images of Owned Copies, by archive path; each is read at most once per
 * search, and not at all when an earlier one read it and the archive's change
 * stamp (`stampOf`) is still the same. Aborting `signal` reads no other.
 */
export function openCopyImages(
  fingerprint: Fingerprinter,
  store: FingerprintStore,
  stampOf: (archivePath: string) => string | undefined,
  signal?: AbortSignal
): (archivePath: string) => CopyImages {
  const archiveSlot = createSlots(ARCHIVES_AT_ONCE);
  const reading = <T>(read: () => Promise<T | null>): Promise<T | null> =>
    archiveSlot(() =>
      triedTwice(async () => {
        signal?.throwIfAborted();
        return read();
      })
    );
  return onceEach((archivePath) => {
    const images = once(() => store.archive(archivePath, stampOf(archivePath)));
    return {
      cover: once(async () =>
        knownOr(await images(), "cover", () =>
          reading(async () => {
            const page = await readCoverImage(archivePath);
            return page && fingerprint(page.data);
          })
        )
      ),
      sampledPages: once(async () => {
        const known = await images();
        return (
          knownSample(known) ??
          reading(() =>
            withPageImages(archivePath, async ({ count, read }) => {
              known.countPages(count);
              const sampled: CopyPages["sampled"] = [];
              // One after another, so one page is held in memory at a time.
              for (const position of sampledPositions(count)) {
                signal?.throwIfAborted();
                sampled.push({
                  position,
                  fingerprint: await knownOr(known, position, () =>
                    triedTwice(async () => fingerprint(await read(position)))
                  ),
                });
              }
              return { count, sampled };
            })
          )
        );
      }),
    };
  });
}
