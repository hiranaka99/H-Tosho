/**
 * The titles a Metadata Provider match can write to one series: every
 * provider title option, plus its labelled version where the series' Edition
 * Label applies. Every provider-title write (identify dialog, automatic sync,
 * auto-match) resolves its title here, so they all keep the label.
 */
import type { SeriesTitleChoices } from "../contracts/providerResults.js";
import type { SeriesMetadata } from "../providers/types.js";
import type { KavitaClient } from "../kavita/client.js";
import type { KavitaSeriesMetadataDto } from "../kavita/types.js";
import { editionLabels, labelProviderTitle } from "./unifiedTitle.js";

export type { SeriesTitleChoices };

export function seriesTitleChoices(input: {
  /** The series' current Kavita title. */
  currentTitle: string;
  /** The series' current Kavita tags (from the Doujin Provider), never the provider's proposed tags. */
  currentTags?: readonly string[];
  meta: Pick<SeriesMetadata, "title" | "titleOptions">;
  /** The curator last applied a plain title to this series (services/titlePreferences). */
  plainTitleChosen?: boolean;
}): SeriesTitleChoices {
  const {
    currentTitle,
    currentTags: tags,
    meta,
    plainTitleChosen = false,
  } = input;
  const label = (providerTitle: string) =>
    labelProviderTitle({ currentTitle, providerTitle, tags });
  const options = new Set<string>();
  for (const providerTitle of meta.titleOptions ?? [meta.title]) {
    const plain = providerTitle.trim();
    if (!plain) continue;
    options.add(label(plain).title);
    options.add(plain);
  }
  const preferred = label(meta.title);
  if (preferred.title) options.add(preferred.title);
  return {
    options: [...options],
    defaultTitle:
      plainTitleChosen && preferred.kind === "labelled"
        ? meta.title.trim()
        : preferred.title,
    editionLabel: preferred.kind === "labelled" ? preferred.label : null,
    plainTitleChosen,
    notice:
      preferred.kind === "unlabelled" &&
      preferred.reason === "conflicting-labels"
        ? `No Edition Label was kept: the current title has conflicting labels (${editionLabels(currentTitle).join(", ")}). Edit the title in Kavita to keep one.`
        : null,
  };
}

/** What applying a title says about the series' plain-title choice. */
export type PlainTitleChoice =
  /** It drops the Edition Label its labelled version would keep. */
  | "plain"
  /** It keeps the Edition Label. */
  | "labelled"
  /** No Edition Label applies to it: the choice stays as it is. */
  | "none";

export function plainTitleChoiceOf(
  choices: SeriesTitleChoices,
  title: string
): PlainTitleChoice {
  const label = choices.editionLabel;
  if (!label) return "none";
  if (choices.options.includes(`${title} ${label}`)) return "plain";
  if (title.endsWith(` ${label}`)) return "labelled";
  return "none";
}

/**
 * The title an apply writes: the selected one, which must be one of the
 * series' title choices, or the default choice.
 */
export function resolveAppliedTitle(
  choices: SeriesTitleChoices,
  selectedTitle?: string
): string {
  const selected = selectedTitle?.trim();
  if (!selected) return choices.defaultTitle;
  if (!choices.options.includes(selected))
    throw new Error("selectedTitle is not provided by this metadata source");
  return selected;
}

/** The series' current Kavita tags: what its Doujin Provider says about the release the user owns. */
export async function currentSeriesTags(
  client: KavitaClient,
  seriesId: number
): Promise<string[]> {
  return seriesTagTitles(await client.getSeriesMetadata(seriesId));
}

/** The tag titles in Kavita series metadata that was already read. */
export function seriesTagTitles(
  metadata: Pick<KavitaSeriesMetadataDto, "tags">
): string[] {
  return (metadata.tags ?? []).flatMap((tag) => (tag.title ? [tag.title] : []));
}
