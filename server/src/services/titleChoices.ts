/**
 * The titles a Metadata Provider match can write to one series: every
 * provider title option, plus its labelled version where the series' Edition
 * Label applies. Every provider-title write (identify dialog, automatic sync,
 * auto-match) resolves its title here, so they all keep the label.
 */
import type { ProposedTitle } from "../contracts/matchUpdates.js";
import type { SeriesTitleChoices } from "../contracts/providerResults.js";
import {
  titleInLanguage,
  type TitleLanguage,
} from "../contracts/titleLanguage.js";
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
  meta: Pick<SeriesMetadata, "title" | "titleOptions" | "titlesByLanguage">;
  /** The title language of the series' library (`titleLanguageFor()`). */
  titleLanguage: TitleLanguage;
  /** The curator last applied a plain title to this series (services/titlePreferences). */
  plainTitleChosen?: boolean;
}): SeriesTitleChoices {
  const {
    currentTitle,
    currentTags: tags,
    meta,
    titleLanguage,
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
  const preferredTitle = titleInLanguage(meta, titleLanguage).trim();
  const preferred = label(preferredTitle);
  if (preferred.title) options.add(preferred.title);
  return {
    options: [...options],
    defaultTitle:
      plainTitleChosen && preferred.kind === "labelled"
        ? preferredTitle
        : preferred.title,
    editionLabel: preferred.kind === "labelled" ? preferred.label : null,
    plainTitleChosen,
    ...(titleLanguage === "keep" ? { keepCurrentTitle: true } : {}),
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

const titleKey = (title: string) =>
  title.normalize("NFKC").trim().toLowerCase();

/** Whether a series title is this provider title, with or without an Edition Label. */
function carriesTitle(seriesTitle: string, providerTitle: string): boolean {
  const labelled = labelProviderTitle({
    currentTitle: seriesTitle,
    providerTitle,
  }).title;
  return [providerTitle, labelled].some(
    (title) => titleKey(title) === titleKey(seriesTitle)
  );
}

/** What to store as `appliedTitleFrom` for a title that was applied. */
export function appliedTitleFrom(
  meta: SeriesMetadata,
  appliedTitle: string,
  titleLanguage: TitleLanguage
): SeriesMetadata["appliedTitleFrom"] {
  if (titleLanguage === "keep") return "picked";
  return carriesTitle(appliedTitle, titleInLanguage(meta, titleLanguage))
    ? titleLanguage
    : "picked";
}

/**
 * The provider title an update check compares with a match, and whether it is
 * due because the setting or the title in that language changed. A title the
 * user picked is never due for that reason, nor one the series already has.
 */
export function proposedTitle(
  applied: SeriesMetadata,
  latest: SeriesMetadata,
  /** The series' current Kavita title. */
  currentTitle: string,
  titleLanguage: TitleLanguage
): ProposedTitle {
  if (titleLanguage === "keep") return { title: "", defaultChanged: false };
  const title = titleInLanguage(latest, titleLanguage);
  // Before the setting existed, the default was always the provider's own.
  const from =
    applied.appliedTitleFrom ??
    appliedTitleFrom(latest, applied.title, "provider");
  return {
    title,
    defaultChanged:
      from !== "picked" &&
      // Provider's default keeps the pre-upgrade rule for known alternatives.
      (from !== titleLanguage || titleLanguage !== "provider") &&
      (from === "keep" || !carriesTitle(applied.title, title)) &&
      !carriesTitle(currentTitle, title),
  };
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
