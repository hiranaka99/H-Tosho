/**
 * Pure rules for per-volume covers: which Kavita volume a provider cover lands
 * on, and how each proposed cover compares with the one last applied. Shared
 * by Apply & Sync and the review dialog so both pair volumes the same way. No
 * I/O dependencies.
 */
import type { VolumeCover } from "../providers/types.js";
import {
  arrayOf,
  isNumber,
  isString,
  nullable,
  objectOf,
  optional,
  type Guard,
} from "./guards.js";

/** The parts of a Kavita volume the pairing reads. */
export interface NumberedVolume {
  id: number;
  /** Effective volume number (Kavita's minNumber). */
  number?: number;
}

export interface VolumeCoverAssignment {
  /** Kavita volume id to upload to. */
  volumeId: number;
  /** Matched volume number. */
  number: number;
  /** Provider CDN URL to download from. */
  url: string;
}

/**
 * Pair provider volume covers with Kavita volumes by volume number. Kavita's
 * `minNumber` is the volume number; entries without a usable number are
 * skipped. Each Kavita volume and each provider cover is used at most once.
 */
export function matchVolumeCovers(
  volumes: readonly NumberedVolume[],
  covers: readonly VolumeCover[]
): VolumeCoverAssignment[] {
  const out: VolumeCoverAssignment[] = [];
  const used = new Set<number>();
  for (const cover of covers) {
    const vol = volumes.find(
      (v) =>
        !used.has(v.id) &&
        v.number !== undefined &&
        Number.isFinite(v.number) &&
        v.number === cover.number
    );
    if (!vol) continue;
    used.add(vol.id);
    out.push({ volumeId: vol.id, number: cover.number, url: cover.url });
  }
  return out;
}

/** Kavita's volumes and the provider volume covers last applied from one candidate. */
export interface SeriesVolumeCovers {
  volumes: { id: number; number: number | null }[];
  /** Null when this candidate was never applied, so nothing compares. */
  applied: VolumeCover[] | null;
  /** Changes whenever this series' metadata or covers are synced/restored/unmatched. */
  coverVersion?: string | null;
}

export const isSeriesVolumeCovers: Guard<SeriesVolumeCovers> = objectOf({
  volumes: arrayOf(objectOf({ id: isNumber, number: nullable(isNumber) })),
  applied: nullable(arrayOf(objectOf({ number: isNumber, url: isString }))),
  coverVersion: optional(nullable(isString)),
});

/** How a proposed cover compares with the last apply (null: no earlier apply to compare). */
export type VolumeCoverChange = "new" | "updated" | "same" | null;

export interface VolumeCoverReviewEntry {
  number: number;
  proposedUrl: string;
  change: VolumeCoverChange;
  /** The Kavita volume Apply writes this cover to; null when Kavita has no such volume. */
  volumeId: number | null;
}

/**
 * Every proposed volume cover, in volume order, with the Kavita volume it would
 * replace and what changed since the last apply. Uses the same rule as the
 * provider-update summary: a volume missing from the last apply is new, one
 * with a different URL is updated.
 */
export function reviewVolumeCovers(
  proposed: readonly VolumeCover[],
  current: SeriesVolumeCovers
): VolumeCoverReviewEntry[] {
  const targets = new Map(
    matchVolumeCovers(
      current.volumes.map((v) => ({ id: v.id, number: v.number ?? undefined })),
      proposed
    ).map((a) => [a.number, a.volumeId])
  );
  const applied = current.applied
    ? new Map(current.applied.map((cover) => [cover.number, cover.url]))
    : null;
  return proposed
    .map((cover) => ({
      number: cover.number,
      proposedUrl: cover.url,
      change: !applied
        ? null
        : !applied.has(cover.number)
          ? ("new" as const)
          : applied.get(cover.number) === cover.url
            ? ("same" as const)
            : ("updated" as const),
      volumeId: targets.get(cover.number) ?? null,
    }))
    .toSorted((a, b) => a.number - b.number);
}
