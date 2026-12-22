import type { KavitaSeriesMetadata, series } from "./api/series";

/** The series as Kavita has it now, shown on the left of the Identify dialog. */
export interface CurrentKavita {
  name: string;
  metadata: KavitaSeriesMetadata | null;
  /** The link of the current match, which a new match's link replaces. */
  matchLink?: string;
  /** Whether Kavita reports a series cover; undefined while unknown. */
  hasCover?: boolean;
}

type SeriesDetails = Awaited<ReturnType<typeof series>>;

/** The Identify dialog's current series from `series`, before and after it loads. */
export function currentKavita(
  details: SeriesDetails | undefined,
  fallbackName: string
): CurrentKavita {
  return {
    name: details?.series.name ?? fallbackName,
    metadata: details?.kavita ?? null,
    matchLink: details?.metadata?.url,
    hasCover: details ? Boolean(details.series.cover) : undefined,
  };
}
