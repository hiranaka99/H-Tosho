/**
 * Unified-search common query: parse the user's provider-agnostic input once,
 * then compile it to each provider's actual syntax.
 *
 * Rules (plan P2.1):
 * - Keywords, quoted phrases, and the shared filters (artist, group, parody,
 *   character, language, tag, female, male) with `-` exclusions are the
 *   supported surface.
 * - A filter that a provider cannot represent WITHOUT widening its query
 *   yields a per-lane `unsupported` state — never a silent drop. The one
 *   exception is `female:`/`male:` on nHentai, whose tags have no gender: the
 *   lane runs with a `note` that says so.
 * - Provider-native operators (other tag namespaces, sort directives, gallery
 *   IDs/URLs) belong to native Search, not unified search.
 * - A colon that is not part of a filter is title text ("Re:Zero"), searched
 *   as an exact phrase so no provider reads it as a filter.
 */

import type { CommonSearchQuery } from "../contracts/doujin.js";
import { ehentaiExactTag as exactTag } from "../contracts/doujinProviders/ehentai.js";
import {
  HITOMI_DEFAULT_LANGUAGE,
  HITOMI_TAG_NAMESPACES,
  hitomiDescriptor,
  hitomiFilterTerm as hitomiTerm,
} from "../contracts/doujinProviders/hitomi.js";
import {
  nhentaiLanguageName,
  nhentaiQuoted as quote,
} from "../contracts/doujinProviders/nhentai.js";
import { isOneOf } from "../contracts/guards.js";
import { type PhraseCheck, wordsOf } from "./unifiedPhrases.js";

export const SHARED_FILTERS = [
  "artist",
  "group",
  "parody",
  "character",
  "language",
  "tag",
  "female",
  "male",
] as const;
type SharedFilter = (typeof SHARED_FILTERS)[number];

/** Plural/alias spellings mapped onto the shared filter names. */
const FILTER_ALIASES_TO_CANONICAL: Record<string, SharedFilter> = {
  artists: "artist",
  groups: "group",
  circles: "group",
  circle: "group",
  parodies: "parody",
  characters: "character",
  languages: "language",
  tags: "tag",
};

/** The shared filter a name or one of its other spellings stands for. */
export function sharedFilter(name: string): SharedFilter | null {
  const lower = name.toLowerCase();
  if (isOneOf(SHARED_FILTERS, lower)) return lower;
  return Object.hasOwn(FILTER_ALIASES_TO_CANONICAL, lower)
    ? FILTER_ALIASES_TO_CANONICAL[lower]
    : null;
}

/**
 * Filters only some Doujin Providers read (with E-Hentai's short forms). They
 * are refused with guidance, so they are never mistaken for title text.
 */
const PROVIDER_FILTERS = new Set([
  "mixed",
  "other",
  "misc",
  "cosplayer",
  "reclass",
  "temp",
  "location",
  "uploader",
  "title",
  "jtitle",
  "japanese_title",
  "series",
  "type",
  "types",
  "category",
  "categories",
  "pages",
  "favorites",
  "uploaded",
  "weak",
  "sortby",
  "sortbykey",
  "sortbydirection",
  "orderby",
  "orderbykey",
  "orderbydirection",
  "a",
  "g",
  "p",
  "c",
  "l",
  "lang",
  "f",
  "m",
  "x",
  "o",
]);

/** Language names in the shared vocabulary (lowercase). Each lane validates
 *  against its own subset; unknown names surface as per-lane guidance. */
export const COMMON_LANGUAGE_NAMES = new Set([
  "all",
  "afrikaans",
  "arabic",
  "bulgarian",
  "catalan",
  "chinese",
  "czech",
  "danish",
  "dutch",
  "english",
  "estonian",
  "finnish",
  "french",
  "german",
  "greek",
  "hebrew",
  "hindi",
  "hungarian",
  "indonesian",
  "italian",
  "japanese",
  "korean",
  "lithuanian",
  "latvian",
  "mongolian",
  "norwegian",
  "persian",
  "polish",
  "portuguese",
  "romanian",
  "russian",
  "serbian",
  "slovak",
  "slovenian",
  "spanish",
  "swedish",
  "thai",
  "turkish",
  "ukrainian",
  "ukranian",
  "vietnamese",
]);

/** One spelling per language, so repeating a language is not a second one. */
function languageKey(value: string): string {
  const name = value.toLowerCase().replace(/\s+/g, "");
  return name === "ukranian" ? "ukrainian" : name;
}

export const MAX_QUERY_LENGTH = 400;

export interface ParsedCommonQuery {
  query?: CommonSearchQuery;
  error?: string;
}

interface ParsedTerm {
  excluded: boolean;
  kind: "keyword" | "phrase" | "filter";
  namespace?: SharedFilter;
  value: string;
}

/** What one token of the query is: a word, or a `name:"quoted value"`. */
type Token =
  /** Punctuation between words: not searched. */
  | { kind: "separator" }
  | { kind: "keyword" | "phrase"; value: string }
  | { kind: "filter"; namespace: SharedFilter; value: string }
  /** A filter unified search does not offer. */
  | { kind: "provider-filter"; name: string };

function readToken(raw: string, quotedValue: boolean): Token {
  const value = raw.trim();
  // Dashes standing alone ("Title - Subtitle", "Title -- Subtitle") separate
  // words. They are not searched, and they exclude nothing.
  if (/^[-–—]+$/.test(value)) return { kind: "separator" };
  const field = /^([a-z_]+):(.*)$/is.exec(value);
  if (field) {
    const alias = field[1].toLowerCase();
    const namespace = sharedFilter(alias);
    if (namespace) return { kind: "filter", namespace, value: field[2].trim() };
    // `name:"value"` is filter syntax whatever the name.
    if (quotedValue || PROVIDER_FILTERS.has(alias))
      return { kind: "provider-filter", name: alias };
  }
  if (!value.includes(":")) return { kind: "keyword", value };
  // Any other colon is title text. One ending a word ("Fate: Stay Night") is
  // punctuation; one inside it ("Re:Zero", "12:00") is searched as exact text,
  // because a provider would read the bare word as a filter.
  const word = value.replace(/:+$/, "");
  if (!word) return { kind: "separator" };
  return { kind: word.includes(":") ? "phrase" : "keyword", value: word };
}

/** Tokenize raw input into plain terms, quoted phrases, and namespace filters.
 *  Rejects unmatched quotes, provider-only filters, and over-long input. */
export function parseCommonQuery(raw: string): ParsedCommonQuery {
  const input = raw.trim();
  if (!input) return { error: "Enter a search query." };
  if (input.length > MAX_QUERY_LENGTH)
    return {
      error: `The query is too long (max ${MAX_QUERY_LENGTH} characters).`,
    };

  const terms: ParsedTerm[] = [];
  let i = 0;
  let quoted = false;
  let quotedFilter = false;
  let buffer = "";
  let pendingExclusion = false;
  /** The first filter (or language value) unified search cannot represent. */
  const unsupported: { filter: string | null } = { filter: null };

  const pushBuffer = (quotedValue = false) => {
    const value = buffer;
    buffer = "";
    if (!value.trim()) return;
    const token = readToken(value, quotedValue);
    // An exclusion belongs to this token, even when the token is dropped
    // ("-artist: word" does not exclude "word").
    const excluded = pendingExclusion;
    pendingExclusion = false;
    if (token.kind === "separator") return;
    if (token.kind === "provider-filter") {
      unsupported.filter ??= token.name;
      return;
    }
    if (
      token.kind === "filter" &&
      !canonicalFilterValue(token.namespace, token.value)
    )
      return;
    terms.push({ excluded, ...token });
  };

  const canonicalFilterValue = (
    namespace: SharedFilter,
    value: string
  ): boolean => {
    if (!value.trim()) return false;
    if (namespace === "language") {
      const name = value.trim().toLowerCase().replace(/\s+/g, "");
      if (!COMMON_LANGUAGE_NAMES.has(name)) {
        unsupported.filter ??= "language";
        return false;
      }
    }
    return true;
  };

  for (; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      if (quoted) {
        const value = buffer.trim();
        if (quotedFilter) {
          // Keep artist:"two words" as a filter, including its exclusion.
          pushBuffer(true);
        } else {
          buffer = "";
          if (value)
            terms.push({ excluded: pendingExclusion, kind: "phrase", value });
        }
        quoted = false;
        quotedFilter = false;
        pendingExclusion = false;
      } else {
        quotedFilter = /^[a-z_]+:$/i.test(buffer);
        if (!quotedFilter) pushBuffer();
        quoted = true;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (!quoted) pushBuffer();
      else buffer += ch;
      continue;
    }
    if (ch === "-" && !quoted && !buffer && input[i + 1] !== "-") {
      // A dash excludes the term it is attached to; one followed by a space
      // (or ending the query) is a separator.
      pendingExclusion = /\S/.test(input.charAt(i + 1));
      continue;
    }
    buffer += ch;
  }
  if (quoted)
    return {
      error:
        "The query has an unfinished quote. Close it with a matching quote.",
    };
  pushBuffer();

  const unsupportedFilter = unsupported.filter;
  if (unsupportedFilter) {
    return {
      error:
        unsupportedFilter === "language"
          ? "That language is not a supported unified-search language. Try one like english, japanese, chinese, korean, or all."
          : `Filter "${unsupportedFilter}" is not available in unified search. Choose a single source under Search in to use its own filters.`,
    };
  }
  if (!terms.length) return { error: "Enter a search query." };

  const keywords = terms
    .filter((t) => t.kind === "keyword" && !t.excluded)
    .map((t) => t.value);
  const phrases = terms
    .filter((t) => t.kind === "phrase" && !t.excluded)
    .map((t) => t.value);
  const languages = new Set<string>();
  const filters = terms.flatMap((t) => {
    if (t.kind !== "filter" || t.excluded || !t.namespace) return [];
    if (t.namespace === "language") {
      const key = languageKey(t.value);
      if (languages.has(key)) return [];
      languages.add(key);
    }
    return [{ namespace: t.namespace, value: t.value }];
  });
  if (languages.size > 1)
    return {
      error:
        "This search names more than one language. Choose one language, or use language:all for every language.",
    };
  const exclusions = terms
    .filter((t) => t.excluded)
    .map((t): CommonSearchQuery["exclusions"][number] => ({
      namespace: t.kind === "filter" ? (t.namespace ?? null) : null,
      value: t.value,
      ...(t.kind === "phrase" ? { phrase: true } : {}),
    }));

  if (
    !keywords.length &&
    !phrases.length &&
    !filters.length &&
    !exclusions.length
  )
    return { error: "Enter a search query." };

  return { query: { raw: input, keywords, phrases, filters, exclusions } };
}

export interface CompiledLaneQuery {
  /** The provider query text, ready for the provider's search seam. */
  query: string;
  /** Lane-level language option, compiled by the provider into its native syntax. */
  language?: string;
  /** Phrases the Doujin Provider's index can't search: the lane checks its
   *  results. */
  phrases?: PhraseCheck;
  /** Set when the lane runs, but reads a filter more loosely than it is typed. */
  note?: string;
  /** Set when a shared element cannot be represented without widening. */
  unsupported?: string;
}

/** A shared filter as Hitomi terms that each match some of its galleries. */
const hitomiBranches = (namespace: string, value: string): string[] =>
  namespace === "tag"
    ? HITOMI_TAG_NAMESPACES.map((area) => hitomiTerm(area, value))
    : [hitomiTerm(namespace, value)];

/** Punctuation and symbols around a word: Hitomi's index has none there. */
const AROUND_WORD = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;

/** Hitomi reads a bare `or` as an operator, never as a word. */
const isHitomiWord = (word: string): boolean =>
  word !== "" && word.toLowerCase() !== "or";

/** Hitomi: namespace filters use underscored lowercase values; parody maps to
 *  `series`, and `tag` to an OR group over the lists a tag can be filed
 *  under. Its index has no phrases, so a phrase is searched by its words
 *  and the lane checks the results (`phrases`). A search left without words
 *  is unsupported rather than a list of everything in the language. */
export function compileHitomi(q: CommonSearchQuery): CompiledLaneQuery {
  const out: string[] = [];
  const excludedPhrases: string[] = [];
  for (const f of q.filters)
    out.push(hitomiBranches(f.namespace, f.value).join(" or "));
  for (const ex of q.exclusions) {
    if (ex.namespace) {
      for (const term of hitomiBranches(ex.namespace, ex.value))
        out.push(`-${term}`);
    } else if (ex.phrase) {
      if (wordsOf(ex.value).length) excludedPhrases.push(ex.value);
    } else {
      const word = ex.value.replace(AROUND_WORD, "");
      if (word) out.push(`-${word}`);
    }
  }
  const typed = [
    ...q.phrases.map(wordsOf),
    ...q.keywords.map((kw) => [kw.replace(AROUND_WORD, "")]),
  ].map((words) => words.filter(isHitomiWord));
  const words = typed.flat();
  out.push(...words);

  const lostWords = typed.some((kept) => !kept.length);
  const hasSubject =
    words.length > 0 || q.filters.some((f) => f.namespace !== "language");
  if ((lostWords && !hasSubject) || (!out.length && !excludedPhrases.length))
    return {
      query: "",
      unsupported:
        "Hitomi can't search only punctuation or the word “or”, so this search was not run there.",
    };

  const phrases: PhraseCheck = {
    required: q.phrases.filter((phrase) => wordsOf(phrase).length),
    excluded: excludedPhrases,
  };
  // Name the default language when the phrase exclusions left no term, and next
  // to a number, which Hitomi would open as a gallery ID on its own.
  const query = out.join(" ");
  const needsLanguage =
    !query || hitomiDescriptor.parseGalleryReference(query, { bareId: true });
  if (needsLanguage) out.push(`language:${HITOMI_DEFAULT_LANGUAGE}`);
  return {
    query: out.join(" "),
    ...(phrases.required.length || phrases.excluded.length ? { phrases } : {}),
  };
}

const isGendered = (term: { namespace: string | null }): boolean =>
  term.namespace === "female" || term.namespace === "male";

const nhentaiNamespace = (namespace: string): string =>
  isGendered({ namespace }) ? "tag" : namespace;

/** What nHentai makes of a query's `female:` and `male:` filters. */
function nhentaiGenderNote(q: CommonSearchQuery): string | undefined {
  const searched = q.filters.some(isGendered);
  const excluded = q.exclusions.some(isGendered);
  if (!searched && !excluded) return undefined;
  const effect = !excluded
    ? "this matches both"
    : !searched
      ? "both are left out"
      : "searched tags match both and excluded ones leave out both";
  return `nHentai doesn't separate male and female tags, so ${effect}.`;
}

/** nHentai: namespaced filters are quoted; languages go by nHentai's language
 *  tag names (`language:"japanese"`). `language:all` passes through as the
 *  nHentai Doujin Provider's "no language restriction" directive. Its tags
 *  have no gender, so `female:` and `male:` search the plain tag, with a note. */
export function compileNhentai(q: CommonSearchQuery): CompiledLaneQuery {
  const out: string[] = [];
  let unsupported: string | undefined;
  for (const f of q.filters) {
    if (f.namespace === "language") {
      const name = nhentaiLanguageName(f.value);
      out.push(name === "all" ? "language:all" : `language:${quote(name)}`);
      continue;
    }
    out.push(`${nhentaiNamespace(f.namespace)}:${quote(f.value)}`);
  }
  for (const ex of q.exclusions) {
    if (ex.namespace === "language") {
      const name = nhentaiLanguageName(ex.value);
      if (name === "all") {
        unsupported ??=
          "nHentai cannot exclude every language, so this search was not run there.";
        continue;
      }
      out.push(`-language:${quote(name)}`);
      continue;
    }
    out.push(
      ex.namespace
        ? `-${nhentaiNamespace(ex.namespace)}:${quote(ex.value)}`
        : ex.phrase
          ? `-${quote(ex.value)}`
          : `-${ex.value}`
    );
  }
  for (const phrase of q.phrases) out.push(quote(phrase));
  for (const kw of q.keywords) out.push(kw);
  return { query: out.join(" "), note: nhentaiGenderNote(q), unsupported };
}

/** E-Hentai: namespace:value pairs, quoted phrases, `-` exclusions.
 *  The language filter travels as a lane option, compiled by the provider.
 *  Shared filters mean the exact tag (as they do on nHentai and Hitomi), so
 *  each value is written in E-Hentai's exact form. */
export function compileEhentai(q: CommonSearchQuery): CompiledLaneQuery {
  const out: string[] = [];
  let language: string | undefined;
  let unsupported: string | undefined;
  for (const f of q.filters) {
    if (f.namespace === "language") {
      language = f.value.toLowerCase().replace(/\s+/g, "");
      continue;
    }
    out.push(`${f.namespace}:${exactTag(f.value)}`);
  }
  for (const ex of q.exclusions) {
    if (ex.namespace === "language") continue; // language exclusions are not expressible; see unsupported note
    if (ex.namespace) {
      out.push(`-${ex.namespace}:${exactTag(ex.value)}`);
    } else {
      out.push(
        `-${ex.phrase ? `"` + ex.value.replace(/"/g, "") + '"' : ex.value}`
      );
    }
  }
  for (const phrase of q.phrases) out.push(`"${phrase.replace(/"/g, "")}"`);
  for (const kw of q.keywords) out.push(kw);
  if (q.exclusions.some((ex) => ex.namespace === "language")) {
    unsupported = "E-Hentai/ExHentai cannot exclude a language from a search.";
  }
  return { query: out.join(" "), language, unsupported };
}
