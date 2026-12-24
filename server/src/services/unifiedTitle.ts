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

/** A Comiket label, the one event also given behind a title: "(C97)". */
const EVENT_LABEL = /^\s*(?:c|comiket|comic market)\s*\d+\s*$/i;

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
    /^(?:進行中|見本|サンプル)$/.test(label)
  );
}

/** Short and native names sources give a language in a title label. */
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
  thai: ["th", "ภาษาไทย"],
  vietnamese: ["vi", "vie", "tiếng việt"],
};
/** What may follow a language's name in its label: "[English Translation]",
 *  "[Portuguese-BR]", "[Thai ภาษาไทย]". */
const LANGUAGE_LABEL_ENDING =
  /[\s-]+(?:translation|translated|br|[^\p{ASCII}].*|tiếng việt)$/u;
/** The Japanese and Chinese label of an uncensored copy. */
const UNCENSORED_LABEL = /^[無无]修正$/;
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

/**
 * Whether a source tag states a censorship edition. The adapters keep such a
 * tag past their tag limit: without it the gallery would read as unmarked.
 */
export function statesCensorship(tag: string): boolean {
  return tagCensorship(tag) !== null;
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

/** An edition a gallery states. */
export type StatedEdition = "uncensored" | "censored";

/** The one edition a gallery's tags state; undefined when they state none, or both. */
export function tagEdition(
  tags: readonly string[] | undefined
): StatedEdition | undefined {
  const edition = censorshipEdition([], tags ?? []);
  return edition === "uncensored" || edition === "censored"
    ? edition
    : undefined;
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
  /** Stated by a label `censorshipEdition()` doesn't read. */
  uncensored: boolean;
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
  let uncensored = false;
  /** Whether to take a label off wherever it stands, noting what it states. */
  const readLabel = (value: string): boolean => {
    const text = value.trim().toLowerCase();
    const colour = colourLabel(text);
    const unmasked = UNCENSORED_LABEL.test(text);
    coloured ||= colour;
    uncensored ||= unmasked;
    return (
      colour ||
      unmasked ||
      releaseLabel(text) ||
      JAPANESE_TRANSLATION_LABEL.test(text) ||
      languageLabels.has(text.replace(LANGUAGE_LABEL_ENDING, ""))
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
      ) => (readLabel(square ?? round ?? corner ?? "") ? " " : whole)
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
    // "(Persona 4, Persona 5)" gives several parodies.
    if (
      EVENT_LABEL.test(text) ||
      named.has(compact(text)) ||
      text.split(",").every((name) => named.has(compact(name)))
    )
      continue;
    if (significantLabel(text)) trailing.unshift(match[1]);
    else if (match[1].startsWith("(")) round.unshift(match[1]);
    else if (!match[1].startsWith("{")) translators.push(text);
  }
  // Also recognize an explicitly separated edition suffix, not ordinary words
  // in titles such as "Uncensored Love".
  const suffix = /\s+[-–—|]\s+([^[\]()【】]+)\s*$/u.exec(core);
  if (suffix && readLabel(suffix[1])) core = core.slice(0, suffix.index);
  return {
    name: [...leading, coreTitle([core, ...round].join(" ")), ...trailing].join(
      " "
    ),
    coloured,
    uncensored,
    translators,
  };
}

const titleKey = (name: string, edition: CensorshipEdition): string =>
  `${edition}:${compact(name)}`;

/**
 * The key two titles of one work share in the censorship edition they state,
 * or "" when the title names no work. A gallery's keys, which also take in its
 * tags and other titles, come from `readWorkTitles()`.
 */
export function unifiedTitleKey(
  title: string,
  credits: readonly string[],
  language: string
): string {
  const { name } = readTitle(title, { credits, language, tags: [] });
  return compact(name) ? titleKey(name, censorshipEdition([title])) : "";
}

/** The chapters, volumes and parts a gallery's titles name. */
interface NamedParts {
  /** Every part named: "Title Vol. 1 Ch. 2" gives 1 and 2. */
  marks: ReadonlySet<string>;
  /** Names that end in a part, without it. */
  numbered: ReadonlySet<string>;
  /** Names that end in none. */
  plain: ReadonlySet<string>;
}

/** What a gallery's titles and tags say about its work and release. */
export interface WorkTitles {
  /** Core titles with the censorship edition; two copies must share one. */
  keys: ReadonlySet<string>;
  coloured: boolean;
  /** Empty when no translator is named. */
  translators: ReadonlySet<string>;
  parts: NamedParts;
}

/** The parts names end in ("Title 2", "Title (Jou)") or number ("Title Ch. 2: Umi"). */
function readParts(names: readonly string[]): NamedParts {
  const marks: string[] = [];
  const numbered = new Set<string>();
  const plain = new Set<string>();
  for (const name of names) {
    const rest = words(name.toLowerCase());
    const length = rest.length;
    while (rest.length > 1 && PART_WORD.test(rest[rest.length - 1]))
      marks.push(...rest.splice(-1));
    if (rest.length === length) plain.add(rest.join(""));
    else {
      while (rest.length > 1 && PART_FILLER.test(rest[rest.length - 1]))
        rest.pop();
      numbered.add(rest.join(""));
    }
    for (const [, number] of name.matchAll(
      /(?:\b(?:ch(?:apter)?|vol(?:ume)?|part|pt|ep(?:isode)?|sono)\.?\s*|第)(\d+)/gi
    ))
      marks.push(number);
  }
  return {
    marks: new Set(marks.map((mark) => mark.replace(/^\D*0*(?=\d)/, ""))),
    numbered,
    plain,
  };
}

const isWithin = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  [...a].every((value) => b.has(value));

/**
 * Whether two galleries that share a title can be the same part of it. Titles
 * can agree on one side ("Umi 2 | Sea") and still name different parts. One
 * may name a part the other leaves out, unless the other has the very same
 * name without it.
 */
export function sameParts(a: NamedParts, b: NamedParts): boolean {
  return (
    (isWithin(a.marks, b.marks) || isWithin(b.marks, a.marks)) &&
    ![...a.numbered].some((name) => b.plain.has(name)) &&
    ![...b.numbered].some((name) => a.plain.has(name))
  );
}

/** A pipe inside a label ("(Parody | Its Other Name)") doesn't part a title. */
const withoutLabelPipes = (title: string): string =>
  title
    .normalize("NFKC")
    .replace(new RegExp(ANNOTATION, "g"), (label) =>
      label.replaceAll("|", " ")
    );

/** Where a title parts in two: at a pipe, or at a spaced dash, tilde or colon. */
const PART_SEPARATOR = /\s*\|\s*|\s+[-–—~:]\s+/;
/** A shorter part of a title is too likely to be shared by another work. */
const MIN_PART_LENGTH = 6;

/** Words that number a part or name an arc, by the word they stand for. */
const PART_NOUNS = new Map(
  Object.entries({
    chapter: ["ch", "chap", "chapter", "chapters"],
    volume: ["vol", "vols", "volume", "volumes"],
    episode: ["ep", "eps", "episode", "episodes"],
    part: ["pt", "part", "parts"],
    arc: ["arc", "hen"],
  }).flatMap(([noun, spellings]) => spellings.map((word) => [word, noun]))
);
const NUMBER_WORD =
  /^(?:one|two|three|four|five|six|seven|eight|nine|ten|[ivx]+)$/;
/** Words that name a part wherever they stand; `PART_WORD` has some that don't ("I", "after"). */
const PART_NAME =
  /^(?:ii|iii|iv|vi{1,3}|ix|sequel|prequel|prologue|epilogue|extras?|omake|bonus|zenpen|chuuhen|kouhen|kanketsu(?:hen)?|zoku|続|番外|おまけ)$/;
/** A Japanese part name, which may be written onto the title: "海の歌後編". */
const JAPANESE_PART =
  /(?:[前中後続]|番外|総集|完結)編|第[\d一二三四五六七八九十]+[話巻章部回]|[上中下]巻|.+編$/;
/** Words that say which release or kind of story it is, not which work. */
const NAMELESS_WORD =
  /^(?:chapters?|episodes?|stor(?:y|ies)|books?|issues?|seasons?|arc|first|second|third|one|two|three|the|short|special|full|colou?r(?:ed|i[sz]ed)?|ver(?:sion)?|edition|digital|complete|collection|compilation|anthology|omnibus|(?:un|de)?censored)$/;

/** The parts, sequels, extras and arcs one side of a title or one label names. */
function partNames(text: string): string[] {
  const list = words(text.toLowerCase().replaceAll("篇", "編"));
  const found: string[] = [];
  list.forEach((word, index) => {
    const noun = PART_NOUNS.get(word.replace(/\d+$/, ""));
    const next = list.at(index + 1);
    if (PART_NAME.test(word)) found.push(word.replace(/^extras$/, "extra"));
    else if (noun) {
      if (/\d$/.test(word) || /^\d/.test(next ?? "")) found.push(noun);
      else if (next && NUMBER_WORD.test(next)) found.push(`${noun} ${next}`);
      // "Maid Hen" and "Last Chapter" are told apart by the word ahead.
      else if (!next) found.push(`${list[index - 1] ?? ""} ${noun}`);
      else if (noun !== "part" && noun !== "arc") found.push(noun);
    } else {
      const japanese = JAPANESE_PART.exec(word);
      if (japanese) found.push(japanese[0]);
    }
  });
  // The rest only name a part at the end: "Title After Story", "Title (Jou)".
  for (const word of list.toReversed()) {
    if (PART_WORD.test(word)) {
      if (!/\d/.test(word)) found.push(word.replace(/^extras$/, "extra"));
    } else if (!PART_FILLER.test(word)) break;
  }
  return found;
}

/** Whether a side of a title names no work: "After Story", "Full Color". */
const isNameless = (part: string): boolean =>
  words(part.toLowerCase()).every(
    (word) =>
      PART_WORD.test(word) ||
      PART_FILLER.test(word) ||
      NAMELESS_WORD.test(word) ||
      COMMON_LANGUAGE_NAMES.has(word)
  );

/** A title taken apart at its separators, for comparing it part by part. */
export interface TitleParts {
  /** The whole name, compacted. */
  whole: string;
  /** Its parts, compacted; empty when the title has no separator. */
  parts: ReadonlySet<string>;
  /** The whole sides of a "|": each names the work by itself. */
  names: ReadonlySet<string>;
  /** The numbers it names, in order, and its part names; "" for none. */
  place: string;
}

/** A name without any bracketed label, nested ones included. */
function withoutLabels(name: string): string {
  const label = new RegExp(ANNOTATION, "g");
  for (let before = ""; before !== name;) {
    before = name;
    name = name.replace(label, " ");
  }
  return name;
}

/** Take a title apart into the names that stand between its separators. */
export function readTitleParts(
  title: string,
  credits: readonly string[],
  language: string
): TitleParts {
  const { name } = readTitle(title, { credits, language, tags: [] });
  const bare = withoutLabels(name);
  const parts = bare.split(PART_SEPARATOR);
  const credited = new Set(credits.map(compact));
  const naming = (sides: readonly string[]) =>
    new Set(
      sides.length > 1
        ? sides
            .filter((side) => !isNameless(side))
            .map(compact)
            .filter(
              (side) => side.length >= MIN_PART_LENGTH && !credited.has(side)
            )
        : []
    );
  const labels = name.match(new RegExp(ANNOTATION, "g")) ?? [];
  return {
    whole: compact(bare),
    parts: naming(parts),
    names: naming(bare.split("|")),
    place: [
      ...(name.match(/\d+/g) ?? []).map((number) =>
        number.replace(/^0+(?=\d)/, "")
      ),
      // Both sides of a title may name the same part, so order says nothing.
      ...new Set([...parts, ...labels].flatMap(partNames).toSorted()),
    ].join(" "),
  };
}

/** Whether a side of the first title's "|" is the second title, or a part of it. */
const namesWork = ({ names }: TitleParts, other: TitleParts): boolean =>
  [other.whole, ...other.names, ...other.parts].some((name) => names.has(name));

/**
 * Whether two galleries, given each one's titles, share a whole part of a
 * title ("A | B" and "B", or "A - B" and "A | C") and name the same place in a
 * series. When each title also has a part of its own, the shared one must be a
 * side of a "|", which stands between two names of one work: "A - B" and
 * "A - C" may be two stories of a series. A place that only the other titles name counts too: "A | B" with the
 * alternate title "C 2" is a sequel of "A". For galleries already known to
 * have the same artist, language and length.
 */
export function shareTitlePart(
  a: readonly TitleParts[],
  b: readonly TitleParts[]
): boolean {
  const places = (titles: readonly TitleParts[]) =>
    new Set(titles.map(({ place }) => place).filter(Boolean));
  const placesA = places(a),
    placesB = places(b);
  if (
    (placesA.size > 0 || placesB.size > 0) &&
    ![...placesA].some((place) => placesB.has(place))
  )
    return false;
  return a.some((titleA) =>
    b.some(
      (titleB) =>
        titleA.place === titleB.place &&
        (titleA.parts.has(titleB.whole) ||
          titleB.parts.has(titleA.whole) ||
          namesWork(titleA, titleB) ||
          namesWork(titleB, titleA))
    )
  );
}

/** Read the titles of a gallery for grouping it with copies from other sources. */
export function readWorkTitles(gallery: TitledGallery): WorkTitles {
  const titles = [gallery.title, gallery.titleAlt ?? ""].filter(Boolean);
  const wholes = titles.map((title) => readTitle(title, gallery));
  const sides = titles
    .flatMap((title) => titleVariants(withoutLabelPipes(title)).slice(1))
    .map((side) => readTitle(side, gallery).name)
    // A side that only says "Part 2" would match any other work's part 2.
    .filter((name) => !namesOnlyPart(name));
  const names = [...wholes.map((title) => title.name), ...sides];
  const edition = censorshipEdition(
    titles,
    wholes.some((title) => title.uncensored)
      ? [...gallery.tags, "uncensored"]
      : gallery.tags
  );
  return {
    keys: new Set(
      names
        .filter((name) => compact(name).length >= MIN_CORE_TITLE_LENGTH)
        .map((name) => titleKey(name, edition))
    ),
    coloured:
      wholes.some((title) => title.coloured) ||
      gallery.tags.some((tag) => colourLabel(tagName(tag))),
    translators: new Set(
      wholes
        .flatMap((title) => title.translators)
        // "[Translated by A + B]" names both.
        .flatMap((label) =>
          label.replace(/^.*\btranslat(?:ed|ion)\s+by\s+/i, "").split(/[+,&]/)
        )
        .map(compact)
        .filter(Boolean)
    ),
    parts: readParts(names),
  };
}
