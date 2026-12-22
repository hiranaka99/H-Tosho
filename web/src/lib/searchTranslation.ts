import type { DoujinSort, DoujinSource } from "./api/doujin";
import {
  DOUJIN_PROVIDER_DESCRIPTORS,
  doujinProviderDescriptors,
  offeredSort,
} from "../../../server/src/contracts/doujinProviders/index";
import { hitomiFilterTerm } from "../../../server/src/contracts/doujinProviders/hitomi";
import { ehentaiExactTag } from "../../../server/src/contracts/doujinProviders/ehentai";

export interface ProviderSearch {
  query: string;
  searchKey: string | null;
  sort: DoujinSort;
}

export interface SearchTranslation {
  query: string;
  sort: DoujinSort;
  /** Differences that require review before automatically running a search. */
  issues: string[];
}

export interface TranslationLink {
  from: DoujinSource;
  to: DoujinSource;
  input: ProviderSearch;
  output: ProviderSearch;
  issues: string[];
}

const aliases: Record<string, string> = {
  tags: "tag",
  artists: "artist",
  parodies: "parody",
  characters: "character",
  groups: "group",
  languages: "language",
  categories: "category",
};
const sharedFields = new Set([
  "artist",
  "group",
  "parody",
  "character",
  "language",
]);
const categories = new Set([
  "doujinshi",
  "manga",
  "artistcg",
  "gamecg",
  "western",
  "non-h",
]);
/** The menu label of a sort, preferably as the Doujin Provider it came from
 *  names it. */
function sortLabel(sort: DoujinSort, from: DoujinSource): string {
  const offering = [
    doujinProviderDescriptors[from],
    ...DOUJIN_PROVIDER_DESCRIPTORS,
  ];
  for (const descriptor of offering) {
    const option = descriptor.sorts.find((s) => s.value === sort);
    if (option) return option.label;
  }
  return sort;
}

function tokenize(query: string) {
  const terms: string[] = [];
  let term = "",
    quoted = false,
    escaped = false;
  for (const char of query) {
    if (escaped) {
      term += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      term += char;
      escaped = true;
      continue;
    }
    if (char === '"') quoted = !quoted;
    if (/\s/.test(char) && !quoted) {
      if (term) terms.push(term);
      term = "";
    } else term += char;
  }
  if (term) terms.push(term);
  return { terms, incomplete: quoted || escaped };
}

function unquote(value: string) {
  const inner = value.startsWith('"')
    ? value.slice(1).replace(/"$/, "")
    : value;
  return inner.replace(/\\(["\\])/g, "$1");
}

function quote(value: string) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Convert supported syntax; never guess a gender or silently discard a filter.
 * Each provider's own marks are read as that provider reads them: Hitomi.la's
 * `or` and `series:` (its parody filter), E-Hentai's `~` (its OR), `$` (the
 * exact tag) and trailing wildcard.
 */
export function translateSearch(
  query: string,
  from: DoujinSource,
  to: DoujinSource,
  sort: DoujinSort = "default"
): SearchTranslation {
  if (from === to) return { query, sort, issues: [] };
  const issues: string[] = [];
  const addIssue = (issue: string) => {
    if (!issues.includes(issue)) issues.push(issue);
  };
  const sourceName = doujinProviderDescriptors[to].name;
  // E-Hentai and Hitomi.la each have an OR, written their own way.
  const orIssue =
    to === "nhentai"
      ? "nHentai has no equivalent for OR. The translated terms require all matches."
      : `OR is written differently in ${sourceName} and was not translated. The translated terms require all matches.`;
  const trimmed = query.trim();
  // Catalog IDs are unrelated: copying one can open a different gallery.
  if (
    /^(?:#\s*)?\d+$/.test(trimmed) ||
    /^(?:https?:\/\/)?(?:www\.)?(?:nhentai\.net|hitomi\.la|e-hentai\.(?:org|com)|exhentai\.(?:org|com))\//i.test(
      trimmed
    ) ||
    /^\/(?:g|gallery|galleries|doujinshi|manga|cg)\//i.test(trimmed)
  ) {
    return {
      query: "",
      sort: offeredSort(to, sort),
      issues: [
        `Gallery IDs and URLs cannot be transferred between providers. Search by title or artist instead.`,
      ],
    };
  }
  const punctuation: Record<string, string> = {
    "“": '"',
    "”": '"',
    "–": "-",
    "—": "-",
  };
  const normalized = query.replace(/[“”–—]/g, (char) => punctuation[char]);
  const { terms, incomplete } = tokenize(normalized);
  if (incomplete)
    addIssue(
      "The query has an unfinished quote or escape. Check the translated text."
    );
  const out: string[] = [];
  const addKeywords = (value: string, prefix: string) => {
    for (const word of value.toLowerCase().split(/\s+/).filter(Boolean)) {
      if (word.includes(":") || word.startsWith("-") || word === "or") {
        addIssue(
          `The literal keyword ${quote(word)} would become an operator in Hitomi.la and was left out.`
        );
      } else out.push(`${prefix}${word}`);
    }
  };
  let ordering = sort.startsWith("popular") ? "popular" : "date";
  let orderKey = sort.startsWith("popular-")
    ? sort.slice(8)
    : sort === "popular"
      ? "year"
      : sort === "date-published"
        ? "published"
        : "added";
  let direction = sort === "random" ? "random" : "desc";

  for (const raw of terms) {
    if (from === "hitomi" && raw.toLowerCase() === "or") {
      addIssue(orIssue);
      continue;
    }
    // E-Hentai marks each alternative with a tilde; `or` is a keyword there.
    const alternative = from === "ehentai" && raw.startsWith("~");
    if (alternative) addIssue(orIssue);
    const marked = alternative ? raw.slice(1) : raw;
    const excluded = marked.startsWith("-");
    const term = excluded ? marked.slice(1) : marked;
    const field = /^([a-z_]+):(.*)$/is.exec(term);
    const named = field
      ? (aliases[field[1].toLowerCase()] ?? field[1].toLowerCase())
      : null;
    // Hitomi.la files a parody under `series`; E-Hentai reads it as `parody`.
    const namespace =
      named === "series" && from !== "nhentai" ? "parody" : named;
    const written = field ? field[2] : term;
    // `$` asks E-Hentai for the exact tag, in or after the quotes.
    let value = unquote(
      from === "ehentai" ? written.replace(/"\$$/, '"') : written
    );
    if (from === "ehentai") value = value.replace(/\$$/, "");
    // An underscore stands for a space on both.
    if (from !== "nhentai") value = value.replace(/_/g, " ");
    const prefix = excluded ? "-" : "";
    if (from === "ehentai" && /[*%]$/.test(value)) {
      addIssue(
        `${raw} ends in a wildcard, which ${sourceName} cannot represent, and was left out.`
      );
      continue;
    }
    if (
      from === "hitomi" &&
      namespace !== null &&
      /^(?:sort|order)by(?:key|direction)?$/.test(namespace)
    ) {
      if (excluded) {
        addIssue(`The excluded sort directive ${raw} has no equivalent.`);
        continue;
      }
      const v = value.toLowerCase().replace(/[^0-9a-z]/g, "");
      if (namespace.endsWith("key")) orderKey = v;
      else if (namespace.endsWith("direction")) direction = v;
      else if (v === "popular" || v === "popularity") ordering = "popular";
      else if (v === "date") ordering = "date";
      else if (v === "datepublished") {
        ordering = "date";
        orderKey = "published";
      } else if (v === "random" || v === "rand") direction = "random";
      continue;
    }
    if (!value || (value.includes(":") && to === "hitomi" && namespace)) {
      addIssue(
        `${raw} cannot be represented in ${sourceName} and was left out.`
      );
      continue;
    }
    if (
      to === "ehentai" &&
      namespace &&
      (sharedFields.has(namespace) ||
        ["male", "female", "mixed", "other"].includes(namespace)) &&
      /["$]/.test(value)
    ) {
      addIssue(
        `${raw} contains characters E-Hentai cannot represent and was left out.`
      );
      continue;
    }
    if (namespace && sharedFields.has(namespace)) {
      if (
        namespace === "language" &&
        value.toLowerCase() === "all" &&
        to === "nhentai"
      ) {
        addIssue(
          "The all-languages filter cannot be transferred to nHentai with the app’s English default and was left out."
        );
      } else if (
        namespace === "language" &&
        value.toLowerCase() === "all" &&
        to === "ehentai"
      ) {
        addIssue(
          `The all-languages filter cannot be represented in ${sourceName} and was left out.`
        );
      } else if (to === "hitomi" && /["\\]/.test(value)) {
        addIssue(
          `${raw} contains characters Hitomi.la cannot represent and was left out.`
        );
      } else
        out.push(
          prefix +
            (to === "hitomi"
              ? hitomiFilterTerm(namespace, value)
              : `${namespace}:${to === "ehentai" ? ehentaiExactTag(value) : quote(value)}`)
        );
    } else if (
      (from === "hitomi" && namespace === "type") ||
      (from === "nhentai" && namespace === "category")
    ) {
      if (to === "ehentai") {
        addIssue(
          `${raw} has no matching category in ${sourceName} and was left out.`
        );
      } else if (categories.has(value.toLowerCase()))
        out.push(
          `${prefix}${to === "hitomi" ? "type" : "category"}:${to === "hitomi" ? value.toLowerCase() : quote(value)}`
        );
      else
        addIssue(
          `${raw} has no matching category in ${sourceName} and was left out.`
        );
    } else if (
      to === "nhentai" &&
      ["female", "male", "mixed", "other", "tag"].includes(namespace ?? "")
    ) {
      out.push(`${prefix}tag:${quote(value)}`);
      if (namespace !== "tag")
        addIssue(
          `nHentai does not distinguish ${namespace} tags. Their tag names are preserved without gender scope.`
        );
    } else if (
      to === "ehentai" &&
      ["tag", "male", "female", "mixed", "other"].includes(namespace ?? "")
    ) {
      if (namespace === "tag") {
        out.push(prefix + value);
        addIssue(
          `Tag filters become keywords in ${sourceName}; their scope cannot be preserved.`
        );
      } else out.push(`${prefix}${namespace}:${ehentaiExactTag(value)}`);
    } else if (
      to === "hitomi" &&
      (namespace === "tag" ||
        [
          "male",
          "female",
          "mixed",
          "other",
          "title",
          "jtitle",
          "japanese_title",
        ].includes(namespace ?? ""))
    ) {
      addKeywords(value, prefix);
      addIssue(
        `${namespace} filters become keywords in Hitomi.la; their scope and exact phrase matching cannot be preserved.`
      );
    } else if (namespace) {
      addIssue(`${raw} is unsupported by ${sourceName} and was left out.`);
    } else if (to === "hitomi") {
      addKeywords(value, prefix);
      if (term.includes('"'))
        addIssue(
          "Hitomi.la has no equivalent for exact quoted phrases. The translated words are separate keywords."
        );
    } else if (from !== "hitomi" && term.startsWith('"') && /\s/.test(value)) {
      // nHentai and E-Hentai both read quoted words as one exact phrase.
      out.push(prefix + quote(value));
    } else {
      // Ordinary keywords stay ordinary: quoting every word changes matching.
      out.push(
        ...value
          .split(/\s+/)
          .filter(Boolean)
          .map((word) => `${prefix}${word}`)
      );
    }
  }

  let effectiveSort = sort;
  if (from === "hitomi") {
    if (direction === "random" || direction === "rand")
      effectiveSort = "random";
    else if (ordering === "popular") {
      const popularity: Record<string, DoujinSort> = {
        today: "popular-today",
        week: "popular-week",
        month: "popular-month",
        year: "popular-year",
      };
      effectiveSort = popularity[orderKey] ?? "popular-year";
    } else
      effectiveSort = orderKey === "published" ? "date-published" : "default";
    if (direction === "asc" || direction === "ascending")
      addIssue(
        `${sourceName} does not offer ascending order. Results use descending order.`
      );
  }
  // A sort carries over only when the target Doujin Provider offers it too.
  if (offeredSort(to, effectiveSort) !== effectiveSort) {
    addIssue(
      `${sourceName} has no matching “${sortLabel(effectiveSort, from)}” sort. Sorting was reset to newest.`
    );
    effectiveSort = "default";
  }
  return { query: out.join(" "), sort: effectiveSort, issues };
}

/** Preserve drafts and restore the exact original on an unchanged round trip. */
export function switchProviderSearch(
  current: ProviderSearch,
  from: DoujinSource,
  to: DoujinSource,
  previous?: TranslationLink | null
) {
  if (
    previous?.from === to &&
    previous.to === from &&
    previous.output.query === current.query &&
    previous.output.sort === current.sort
  ) {
    return { search: previous.input, issues: [] as string[], link: null };
  }
  const translated = translateSearch(current.query, from, to, current.sort);
  const committed = current.searchKey === current.query.trim();
  const search: ProviderSearch = {
    query: translated.query,
    sort: translated.sort,
    searchKey:
      committed && !translated.issues.length
        ? translated.query.trim() || null
        : null,
  };
  return {
    search,
    issues: translated.issues,
    link: {
      from,
      to,
      input: current,
      output: search,
      issues: translated.issues,
    } satisfies TranslationLink,
  };
}
