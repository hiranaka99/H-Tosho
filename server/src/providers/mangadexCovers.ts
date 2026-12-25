import {
  anyOf,
  arrayOf,
  isNumber,
  isString,
  maybe,
  objectOf,
  optional,
  type Guarded,
} from "../contracts/guards.js";

/** Fields used from the MangaDex /cover collection. */
export const isCoverListItem = objectOf({
  id: isString,
  attributes: optional(
    objectOf({
      volume: maybe(anyOf(isString, isNumber)),
      fileName: optional(isString),
      locale: maybe(isString),
      updatedAt: optional(isString),
    })
  ),
  relationships: optional(
    arrayOf(objectOf({ id: optional(isString), type: optional(isString) }))
  ),
});
type CoverListItem = Guarded<typeof isCoverListItem>;

interface RankedCover {
  fileName: string;
  rank: number;
  updatedAt: string;
}

function* eligibleCovers(items: readonly CoverListItem[]) {
  for (const { attributes, relationships } of items) {
    if (!attributes?.fileName) continue;
    const number = Number(attributes.volume);
    if (!Number.isFinite(number) || number <= 0) continue;
    const locale = (attributes.locale ?? "").toLowerCase();
    const cover = {
      fileName: attributes.fileName,
      rank: locale === "en" ? 0 : locale === "ja" ? 1 : 2,
      updatedAt: attributes.updatedAt ?? "",
    };
    yield { number, cover, relationships };
  }
}

/** A strict date comparison keeps the first result on an exact tie. */
function keepPreferred<K>(
  winners: Map<K, RankedCover>,
  key: K,
  cover: RankedCover
) {
  const previous = winners.get(key);
  if (
    !previous ||
    cover.rank < previous.rank ||
    (cover.rank === previous.rank && cover.updatedAt > previous.updatedAt)
  )
    winners.set(key, cover);
}

/** Full metadata needs one cover per volume, in numeric order. */
export class VolumeCoverSelection {
  private readonly winners = new Map<number, RankedCover>();

  addPage(items: readonly CoverListItem[]): void {
    for (const { number, cover } of eligibleCovers(items))
      keepPreferred(this.winners, number, cover);
  }

  files() {
    return [...this.winners]
      .toSorted(([a], [b]) => a - b)
      .map(([number, { fileName }]) => ({ number, fileName }));
  }
}

/** Identify needs the Volume 1 winner for each manga in one batch. */
export class SeriesCoverSelection {
  private readonly winners = new Map<string, RankedCover>();
  private readonly soleMangaId: string | undefined;

  constructor(mangaIds: readonly string[]) {
    this.soleMangaId = mangaIds.length === 1 ? mangaIds[0] : undefined;
  }

  /** Highest eligible volume on this page, even if its manga is unknown. */
  addPage(items: readonly CoverListItem[]): number {
    let highest = 0;
    for (const { number, cover, relationships } of eligibleCovers(items)) {
      highest = Math.max(highest, number);
      if (number !== 1) continue;
      const mangaId =
        relationships?.find((rel) => rel.type === "manga")?.id ??
        this.soleMangaId;
      if (mangaId) keepPreferred(this.winners, mangaId, cover);
    }
    return highest;
  }

  fileName(mangaId: string): string | undefined {
    return this.winners.get(mangaId)?.fileName;
  }
}
