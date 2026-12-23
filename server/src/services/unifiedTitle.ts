/**
 * What a doujin title says about its work, read from the labels sources wrap
 * around the work's name: "(C97) [Circle (Artist)] Title (Parody) [English]
 * [Translator] [Digital]". For comparing galleries, never a replacement for a
 * source's title. `coreTitle()` is the one definition of a work's own name;
 * library checks use it as is, and search grouping (`readWorkTitles()`) adds
 * what a gallery's metadata tells about the remaining labels.
 */
import { COMMON_LANGUAGE_NAMES } from "./unifiedQuery.js";

const compact = (value: string): string =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

// Bracketed annotation groups doujin titles wrap around the work's name:
// "(C97) [Circle (Artist)] Title (Parody) [English] [Decensored]".
const ANNOTATION = String.raw`(?:\([^()]*\)|\[[^\[\]]*\]|\{[^{}]*\}|【[^【】]*】)`;
const LEADING_ANNOTATION = new RegExp(String.raw`^\s*${ANNOTATION}\s*`);
const TRAILING_ANNOTATION = new RegExp(String.raw`\s*(${ANNOTATION})\s*$`);
// A trailing annotation that may distinguish one part of a work from another
// ("(2)", "(Jou)"/"(Ge)", "[Zenpen]", "(Final)", "(II)") is kept, never stripped.
export const PART_MARKER =
  /\d|[①-⑳]|^.\s*(?:[上中下続]|[前中後]編|[前中後]篇|完結編?|続編|総集編)\s*.$|chapter|volume|part|final|\b(?:ch|vol|ep|jou|chuu|ge|zenpen|chuuhen|kouhen|kanketsu|zoku|sequel|prequel|extra|omake|bonus|after|side|another|ex|[ivx]+)\b/i;

/** Core titles with fewer letters and digits than this are too short to compare. */
export const MIN_CORE_TITLE_LENGTH = 3;

/** The work's own name with event, circle/artist, parody, language and release annotations removed. */
export function coreTitle(raw: string): string {
  let title = raw.normalize("NFKC").trim();
  for (
    let match = LEADING_ANNOTATION.exec(title);
    match && match[0].length < title.length;
    match = LEADING_ANNOTATION.exec(title)
  ) {
    title = title.slice(match[0].length);
  }
  for (
    let match = TRAILING_ANNOTATION.exec(title);
    match && match.index > 0 && !PART_MARKER.test(match[1]);
    match = TRAILING_ANNOTATION.exec(title)
  ) {
    title = title.slice(0, match.index);
  }
  return title.trim();
}

/** A title, and each side of it when it is a bilingual "Japanese | English" one. */
export function titleVariants(title: string): string[] {
  const sides = title.split(/\s+\|\s+/);
  return sides.length > 1 ? [title, ...sides] : [title];
}

function releaseLabel(value: string): boolean {
  return (
    /^(?:un[ -]?censored|de[ -]?censored|censored)(?:\s+(?:ver(?:sion)?\.?|edition|release))?(?:\s+by\s+.+)?$/i.test(
      value.trim()
    ) ||
    /^(?:digital|digital edition|digital version|dl版)$/i.test(value.trim())
  );
}

/** A label saying the copy is in colour ("[Full Color]", "[Colorized by X]"). */
function colourLabel(value: string): boolean {
  return /^(?:(?:full[ -]?)?colou?r(?:ed|i[sz]ed)?(?:\s+(?:ver(?:sion)?\.?|edition))?(?:\s+by\s+.+)?|フルカラー版?|カラー[化版])$/i.test(
    value.trim()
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

const PART_LABEL =
  /^(?:\d+(?:[.\s-]\d+)*$|(?:ch(?:apter)?s?\.?|vol(?:ume)?s?\.?|parts?|pt\.?|episodes?|ep\.?|books?|issues?|no\.?|seasons?|ver(?:sion)?\.?|v)(?=$|[\s\d._:#-]))/i;

/** A label naming a language, a part, an edition or a release's state. */
function describesRelease(label: string): boolean {
  return (
    !/[\p{L}\p{N}]/u.test(label) ||
    PART_LABEL.test(label) ||
    COMMON_LANGUAGE_NAMES.has(
      label.replace(/\s+(?:translation|translated)$/, "")
    ) ||
    /\b(?:colou?r(?:ized|ised|ed)?|monochrome|gr[ae]yscale|rewrite|rewritten|redraw|redrawn|revised|revision|remake|reprint|edition|version|textless|uncensored|decensored|censored)\b/i.test(
      label
    ) ||
    /^(?:compilation|collection|anthology|omnibus|complete|incomplete|ongoing|extras?|bonus|omake|samples?|preview)$/i.test(
      label
    ) ||
    /^(?:b\s*[/&]\s*w|black\s*(?:and|&)\s*white|raw)$/i.test(label)
  );
}

/** A credit-shaped prefix can still describe an edition rather than its author. */
function meaningfulLabel(value: string): boolean {
  const label = value.trim().toLowerCase();
  return (
    describesRelease(label) ||
    /\b(?:translation|translated|translator|scanlation)\b/i.test(label)
  );
}

/** One word of a label or title that names a part: "2", "ch2", "II", "zenpen", "前編". */
const PART_WORD =
  /^(?:(?:ch|chapter|vol|volume|part|pt|ep|episode|no|v)?\d+|[①-⑳]|[ivx]+|jou|chuu|ge|zenpen|chuuhen|kouhen|kanketsu(?:hen)?|zoku|sequel|prequel|final|extras?|omake|bonus|after|another|[上中下続]|[前中後][編篇]|完結編?|続編|総集編|第?\d+[話巻章部編回号])$/i;
/** Words that only go with a part's name: "Final Chapter", "After Story". */
const PART_FILLER = /^(?:ch|chapter|vol|volume|part|side|story|hen)$/i;

const words = (value: string): string[] =>
  value.split(/[^\p{L}\p{N}①-⑳]+/u).filter(Boolean);

/** Whether a label or a title's side names only a part ("Chapter 2", "After Story"). */
const namesOnlyPart = (value: string): boolean =>
  words(value).every((w) => PART_WORD.test(w) || PART_FILLER.test(w));

/**
 * A trailing square-bracketed label of a recognised kind that still sets the
 * copy apart; any other one names the translator.
 */
function significantLabel(value: string): boolean {
  const label = value.trim().toLowerCase();
  return (
    describesRelease(label) ||
    namesOnlyPart(label) ||
    /^(?:無修正|進行中|見本|サンプル)$/.test(label)
  );
}

/** Short and Japanese names sources give a language in a title label. */
const LANGUAGE_LABELS: Record<string, readonly string[]> = {
  english: ["en", "eng"],
  japanese: ["ja", "jp", "jpn", "日本語"],
  chinese: ["zh", "cn", "chi", "chn", "中国語", "中文"],
  korean: ["ko", "kr", "kor", "韓国語", "한국어"],
  spanish: ["es", "esp", "spa", "español"],
  portuguese: ["pt", "pt-br", "ptbr"],
  french: ["fr", "fra"],
  german: ["de", "ger"],
  italian: ["it", "ita"],
  russian: ["ru", "rus"],
};
/** "[英訳]", "[中国翻訳]", "[スペイン翻訳]": the translation labels of Japanese titles. */
const JAPANESE_TRANSLATION_LABEL = /^(?:英訳|[中韓]国翻訳|[ァ-ヶー]+翻訳)$/;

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

/** What a source states about a gallery, as far as its titles need it. */
export interface TitledGallery {
  title: string;
  titleAlt?: string;
  /** Its artists and circles. */
  credits: readonly string[];
  /** Its language's name in lowercase English. */
  language: string;
  /** Its tags, which also name the parodies a title label may give. */
  tags: readonly string[];
}

/** A title split into the work's name and the labels grouping compares apart. */
interface TitleReading {
  name: string;
  coloured: boolean;
  translators: string[];
}

/**
 * Take the labels off a title. Event, credit, parody, language, digital,
 * censorship, colour and translator labels go; part labels and those of other
 * editions stay in the name.
 */
function readTitle(
  title: string,
  { credits, language, tags }: Omit<TitledGallery, "title" | "titleAlt">
): TitleReading {
  const names = new Set(credits.map(compact).filter(Boolean));
  const named = new Set([
    ...names,
    ...tags.map((tag) => compact(tagName(tag))).filter(Boolean),
  ]);
  const languageLabels = new Set([
    language,
    ...(LANGUAGE_LABELS[language] ?? []),
  ]);
  let coloured = false;
  const annotation = (value: string): boolean => {
    const text = value.trim().toLowerCase();
    if (colourLabel(text)) return (coloured = true);
    return (
      releaseLabel(text) ||
      JAPANESE_TRANSLATION_LABEL.test(text) ||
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
  // (Event), [Artist], [Circle], [Circle (Artist)] and stacked credits precede
  // the work. Ordinary parenthesized title text and meaningful edition labels
  // survive.
  const leading: string[] = [];
  for (;;) {
    core = core.trimStart();
    const prefix = leadingLabel(core);
    if (!prefix) break;
    const rest = core.slice(prefix.end);
    const meaningful = meaningfulLabel(prefix.text);
    const event =
      !prefix.square &&
      !meaningful &&
      (/\d/.test(prefix.text) || /^\s*[[【]/.test(rest));
    const credit =
      names.has(compact(prefix.text)) || (prefix.square && !meaningful);
    if (!event && !credit) leading.push(core.slice(0, prefix.end));
    core = rest;
  }
  // Behind the work come its parody, its translator and what else a source
  // notes. Which round labels tell parts apart is coreTitle's to decide.
  const translators: string[] = [];
  const round: string[] = [];
  const trailing: string[] = [];
  for (
    let match = TRAILING_ANNOTATION.exec(core);
    match && match.index > 0;
    match = TRAILING_ANNOTATION.exec(core)
  ) {
    core = core.slice(0, match.index);
    const text = match[1].slice(1, -1);
    if (named.has(compact(text))) continue;
    if (!/^[[【]/.test(match[1])) round.unshift(match[1]);
    else if (significantLabel(text)) trailing.unshift(match[1]);
    else translators.push(text);
  }
  // Also recognize an explicitly separated edition suffix, not ordinary words
  // in titles such as "Uncensored Love".
  const suffix = /\s+[-–—|]\s+([^[\]()【】]+)\s*$/u.exec(core);
  if (suffix && annotation(suffix[1])) core = core.slice(0, suffix.index);
  return {
    name: [...leading, coreTitle([core, ...round].join(" ")), ...trailing].join(
      " "
    ),
    coloured,
    translators,
  };
}

/**
 * The key two titles of one work share, or "" when the title names no work.
 * The censorship edition is an independent part of it: by default the one the
 * title states, or the one its gallery is known to be.
 */
export function unifiedTitleKey(
  title: string,
  credits: readonly string[],
  language: string,
  tags: readonly string[] = [],
  edition: CensorshipEdition = censorshipEdition([title], tags)
): string {
  const name = compact(readTitle(title, { credits, language, tags }).name);
  return name ? `${edition}:${name}` : "";
}

/** What a gallery's titles and tags say about its work and release. */
export interface WorkTitles {
  /** Core titles with the censorship edition; two copies must share one. */
  keys: ReadonlySet<string>;
  coloured: boolean;
  /** Empty when no translator is named. */
  translators: ReadonlySet<string>;
  /** The chapter, volume or part the titles name, if any. */
  parts: ReadonlySet<string>;
}

/** The parts a work's name ends in ("Title 2", "Title (Jou)") or numbers ("Title Ch. 2: Umi"). */
function namedParts(name: string): string[] {
  const parts: string[] = [];
  const all = words(name.toLowerCase());
  for (let i = all.length - 1; i > 0 && PART_WORD.test(all[i]); i--)
    parts.push(all[i]);
  for (const [, number] of name.matchAll(
    /(?:\b(?:ch(?:apter)?|vol(?:ume)?|part|pt|ep(?:isode)?|sono)\.?\s*|第)(\d+)/gi
  ))
    parts.push(number);
  return parts.map((part) => part.replace(/^\D*0*(?=\d)/, ""));
}

/** Read the titles of a gallery for grouping it with copies from other sources. */
export function readWorkTitles(gallery: TitledGallery): WorkTitles {
  const { credits, language, tags } = gallery;
  const titles = [gallery.title, gallery.titleAlt ?? ""].filter(Boolean);
  const edition = censorshipEdition(titles, tags);
  const variants = titles.flatMap((title) => {
    const [whole, ...sides] = titleVariants(title.normalize("NFKC"));
    // A side that only says "Part 2" would match any other work's part 2.
    return [
      whole,
      ...sides.filter((side) => !namesOnlyPart(readTitle(side, gallery).name)),
    ];
  });
  const readings = titles.map((title) => readTitle(title, gallery));
  return {
    keys: new Set(
      variants
        .map((variant) =>
          unifiedTitleKey(variant, credits, language, tags, edition)
        )
        .filter(
          (key) => key.length >= edition.length + 1 + MIN_CORE_TITLE_LENGTH
        )
    ),
    coloured:
      readings.some((reading) => reading.coloured) ||
      tags.some((tag) => colourLabel(tagName(tag))),
    translators: new Set(
      readings
        .flatMap((reading) => reading.translators)
        // "[Translated by A + B]" names both.
        .flatMap((label) =>
          label.replace(/^.*\btranslat(?:ed|ion)\s+by\s+/i, "").split(/[+,&]/)
        )
        .map(compact)
        .filter(Boolean)
    ),
    parts: new Set(
      variants.flatMap((variant) =>
        namedParts(readTitle(variant, gallery).name)
      )
    ),
  };
}
