import type { SeriesMetadata } from "../providers/types.js";

/** The media a provider search result can be (`MediaType`). */
export const MEDIA_TYPES = ["MANGA", "NOVEL", "COMIC", "WEBTOON"] as const;

/** The publication states a provider can report for a series. */
export const PUBLICATION_STATUSES = [
  "ONGOING",
  "COMPLETED",
  "HIATUS",
  "CANCELLED",
  "UNKNOWN",
] as const;

/** The titles a provider match can write to one series (see services/titleChoices). */
export interface SeriesTitleChoices {
  /** Every title apply accepts, in display order: a labelled title precedes its plain provider title. */
  options: string[];
  /** Written when no title is selected, and preselected in the identify dialog. */
  defaultTitle: string;
  /** The Edition Label the series' labelled title choices keep or add from its tags, if any. */
  editionLabel: string | null;
  /** Why the series' Edition Label could not be kept, for the identify preview. */
  notice: string | null;
  /** The curator last applied a plain title, so the default drops the Edition Label. */
  plainTitleChosen: boolean;
  /** Keep current title is on for this series' library, so the dialog leaves Title unchecked. */
  keepCurrentTitle?: boolean;
}

/** A candidate's metadata previewed for one series, with that series' title choices. */
export type SeriesCandidateMetadata = SeriesMetadata & {
  titleChoices: SeriesTitleChoices;
};
