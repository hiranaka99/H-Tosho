/** Title keys for grouping search cards, never replacements for source titles.
 * Leading square-bracket credits are catalogue metadata; chapter, language and
 * edition labels and unknown suffixes remain significant. Censorship labels
 * are retained as an independent part of the group key. */
import { COMMON_LANGUAGE_NAMES } from "./unifiedQuery.js";

const compact = (value: string): string =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

function releaseLabel(value: string): boolean {
  return (
    /^(?:un[ -]?censored|de[ -]?censored|censored)(?:\s+(?:ver(?:sion)?\.?|edition|release))?(?:\s+by\s+.+)?$/i.test(
      value.trim()
    ) || /^(?:digital|digital edition|digital version)$/i.test(value.trim())
  );
}

/** Read a complete leading credit, including nested artist/alias brackets. */
function leadingLabel(
  value: string
): { text: string; square: boolean; end: number } | null {
  const pairs: Record<string, string> = { "[": "]", "(": ")", "【": "】" };
  if (!pairs[value[0]]) return null;
  const stack: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (pairs[char]) stack.push(pairs[char]);
    else if (Object.values(pairs).includes(char)) {
      if (stack.pop() !== char) return null;
      if (!stack.length)
        return {
          text: value.slice(1, index),
          square: value[0] !== "(",
          end: index + 1,
        };
    }
  }
  return null;
}

/** A credit-shaped prefix can still describe an edition rather than its author. */
function meaningfulLabel(value: string): boolean {
  const label = value.trim().toLowerCase();
  return (
    !/[\p{L}\p{N}]/u.test(label) ||
    /^\d+(?:[.\s-]\d+)*$/.test(label) ||
    COMMON_LANGUAGE_NAMES.has(
      label.replace(/\s+(?:translation|translated)$/, "")
    ) ||
    /^(?:ch(?:apter)?s?\.?|vol(?:ume)?s?\.?|parts?|pt\.?|episodes?|ep\.?|books?|issues?|no\.?|seasons?|ver(?:sion)?\.?|v)(?=$|[\s\d._:#-])/i.test(
      label
    ) ||
    /\b(?:colou?r(?:ized|ised|ed)?|monochrome|gr[ae]yscale|rewrite|rewritten|redraw|redrawn|revised|revision|remake|reprint|edition|version|translation|translated|translator|scanlation|textless|uncensored|decensored|censored)\b/i.test(
      label
    ) ||
    /^(?:compilation|collection|anthology|omnibus|complete|incomplete|ongoing|extras?|bonus|omake|samples?|preview)$/i.test(
      label
    ) ||
    /^(?:b\s*[/&]\s*w|black\s*(?:and|&)\s*white|raw)$/i.test(label)
  );
}

/** Censorship edition read from title labels and, optionally, source tags. */
export type CensorshipEdition =
  "uncensored" | "censored" | "unmarked" | "mixed";

/** Source tags that state an edition: nHentai/Hitomi `uncensored`, E-Hentai `other:uncensored` / `other:mosaic censorship`. */
function tagCensorship(tag: string): "uncensored" | "censored" | null {
  const name = tagName(tag);
  if (/^(?:un|de)[ -]?censored$/.test(name)) return "uncensored";
  if (
    name === "censored" ||
    name === "mosaic censorship" ||
    name === "bar censorship"
  )
    return "censored";
  return null;
}

function tagName(tag: string): string {
  return tag
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^[a-z]+:/, "")
    .replace(/_/g, " ")
    .trim();
}

/**
 * Absence of a label says nothing about censorship. Conflicting labels
 * likewise must not silently join either explicit edition.
 */
export function censorshipEdition(
  titles: readonly string[],
  tags: readonly string[] = []
): CensorshipEdition {
  const labels = new Set<"uncensored" | "censored">();
  for (const title of titles) {
    for (const match of title
      .normalize("NFKC")
      .matchAll(/\b(?:un[ -]?censored|de[ -]?censored|censored)\b/gi)) {
      labels.add(
        match[0].toLowerCase() === "censored" ? "censored" : "uncensored"
      );
    }
  }
  for (const tag of tags) {
    const edition = tagCensorship(tag);
    if (edition) labels.add(edition);
  }
  return labels.size > 1 ? "mixed" : ([...labels].at(0) ?? "unmarked");
}

// The one definition of a censorship label in a title (an Edition Label): a
// bracketed "(Decensored)", "[Uncensored Version]", "【Censored by X】", or a
// separated " - Decensored Version" suffix. Bare words ("Uncensored Love") are not labels.
const CENSORSHIP_LABEL = String.raw`(?:un[ -]?censored|de[ -]?censored|censored)(?:\s+(?:ver(?:sion)?\.?|edition|release))?`;
const BRACKETED_LABEL = new RegExp(
  String.raw`[[(【]\s*${CENSORSHIP_LABEL}(?:\s+by\s+[^\])】]+)?\s*[\])】]`,
  "gi"
);
const SUFFIX_LABEL = new RegExp(
  String.raw`\s+[-–—|]\s+${CENSORSHIP_LABEL}\s*$`,
  "i"
);

/** Remove censorship release labels so two editions of one work share a title. */
export function withoutCensorshipLabels(title: string): string {
  return title
    .normalize("NFKC")
    .replace(BRACKETED_LABEL, " ")
    .replace(SUFFIX_LABEL, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The title in NFKC, with each normalised offset mapped back to the original
 * text, so a label found the way {@link withoutCensorshipLabels} finds it
 * ("（Decensored）" reads as "(Decensored)") can still be kept as written.
 * Graphemes are normalised one at a time, which keeps the map exact.
 */
function normalisedView(title: string): {
  text: string;
  original: (start: number, end: number) => string;
} {
  let text = "";
  const starts: number[] = [];
  const ends: number[] = [];
  for (const { segment, index } of new Intl.Segmenter(undefined, {
    granularity: "grapheme",
  }).segment(title)) {
    const normalised = segment.normalize("NFKC");
    for (let i = 0; i < normalised.length; i++) {
      starts.push(index);
      ends.push(index + segment.length);
    }
    text += normalised;
  }
  return {
    text,
    original: (start, end) =>
      end > start ? title.slice(starts[start], ends[end - 1]) : "",
  };
}

/** Edition Labels in a title, verbatim and in order of appearance. */
export function editionLabels(title: string): string[] {
  const view = normalisedView(title);
  const verbatim = (match: RegExpExecArray): string =>
    view.original(match.index, match.index + match[0].length).trim();
  const labels = [...view.text.matchAll(BRACKETED_LABEL)].map(verbatim);
  // The suffix form ends the title and holds no brackets, so it comes last.
  const suffix = SUFFIX_LABEL.exec(view.text);
  if (suffix) labels.push(verbatim(suffix));
  return labels;
}

/** Why a provider title was written without an Edition Label. */
export type EditionLabelSkip =
  /** The current title has no Edition Label. */
  | "no-label"
  /** The provider title already carries one; it is used as is. */
  | "provider-labelled"
  /** The current title's labels state different editions, so none is kept. */
  | "conflicting-labels";

export type LabelledProviderTitle =
  | { kind: "labelled"; title: string; label: string }
  | { kind: "unlabelled"; title: string; reason: EditionLabelSkip };

/**
 * The Edition Label the series' tags state when its title has none:
 * "(Decensored)" or "(Uncensored)". Censored or conflicting tags add nothing.
 */
function tagEditionLabel(tags: readonly string[]): string | null {
  if (censorshipEdition([], tags) !== "uncensored") return null;
  return tags.some((tag) => /^de[ -]?censored$/.test(tagName(tag)))
    ? "(Decensored)"
    : "(Uncensored)";
}

/**
 * A provider title with the series' Edition Label appended: the label says
 * which release the user owns, which a Metadata Provider cannot know. The
 * label is taken verbatim from the current Kavita title; a title without one
 * gets one from the series' current Kavita tags (from the Doujin Provider,
 * never the Metadata Provider's proposed tags).
 */
export function labelProviderTitle(input: {
  currentTitle: string;
  providerTitle: string;
  tags?: readonly string[];
}): LabelledProviderTitle {
  const providerTitle = input.providerTitle.trim();
  if (editionLabels(providerTitle).length)
    return {
      kind: "unlabelled",
      title: providerTitle,
      reason: "provider-labelled",
    };
  const labels = editionLabels(input.currentTitle);
  if (!labels.length) {
    const label = tagEditionLabel(input.tags ?? []);
    return label
      ? { kind: "labelled", title: `${providerTitle} ${label}`, label }
      : { kind: "unlabelled", title: providerTitle, reason: "no-label" };
  }
  if (censorshipEdition(labels) === "mixed")
    return {
      kind: "unlabelled",
      title: providerTitle,
      reason: "conflicting-labels",
    };
  const label = labels.join(" ");
  return { kind: "labelled", title: `${providerTitle} ${label}`, label };
}

export function unifiedTitleKey(
  title: string,
  artists: string[],
  language: string
): string {
  const edition = censorshipEdition([title]);
  const names = new Set(artists.map(compact).filter(Boolean));
  const languageLabels = new Set([language]);
  if (language === "english") languageLabels.add("en");
  const annotation = (value: string): boolean => {
    const text = value.trim().toLowerCase();
    return (
      releaseLabel(text) ||
      languageLabels.has(text.replace(/\s+(?:translation|translated)$/, ""))
    );
  };
  let core = title
    .normalize("NFKC")
    .replace(
      /\[([^[\]]*)\]|\(([^()]*)\)|【([^【】]*)】/gu,
      (
        whole,
        square: string | undefined,
        round: string | undefined,
        corner: string | undefined
      ) => (annotation(square ?? round ?? corner ?? "") ? " " : whole)
    );
  // Catalogue grammar, independent of artist spelling or the search query:
  // [Artist], [Circle], [Circle (Artist)] and stacked credits precede the work.
  // Metadata artist/language/page-count agreement is enforced by the caller.
  // Ordinary parenthesized title text and meaningful edition labels survive.
  const retained: string[] = [];
  for (;;) {
    core = core.trimStart();
    const prefix = leadingLabel(core);
    if (!prefix) break;
    const event = /^(?:c|comiket|comic market)\s*\d+$/i.test(
      prefix.text.trim()
    );
    const credit =
      names.has(compact(prefix.text)) ||
      (prefix.square && !meaningfulLabel(prefix.text));
    if (!event && !credit) retained.push(core.slice(0, prefix.end));
    core = core.slice(prefix.end);
  }
  core = [...retained, core].join(" ");
  // Also recognize an explicitly separated edition suffix, not ordinary words
  // in titles such as "Uncensored Love".
  const suffix = /\s+[-–—|]\s+([^[\]()【】]+)\s*$/u.exec(core);
  if (suffix && releaseLabel(suffix[1])) core = core.slice(0, suffix.index);
  const normalized = compact(core);
  return normalized ? `${edition}:${normalized}` : "";
}
