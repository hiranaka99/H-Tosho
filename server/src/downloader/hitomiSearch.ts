import { HITOMI_DEFAULT_LANGUAGE } from "../contracts/doujinProviders/hitomi.js";
import type { DoujinSort } from "./types.js";

export interface HitomiSearchState {
  area: string;
  tag: string;
  language: string;
  orderby: "date" | "popular";
  orderbykey: string;
  direction: string;
}

/** Every gallery, newest first. */
export const ALL_GALLERIES: HitomiSearchState = {
  area: "all",
  tag: "index",
  language: "all",
  orderby: "date",
  orderbykey: "added",
  direction: "desc",
};

export function normalizeHitomiQuery(query: string): string {
  const punctuation: Record<string, string> = {
    "“": '"',
    "”": '"',
    "‘": "'",
    "’": "'",
    "–": "-",
    "—": "-",
  };
  return query
    .replace(/[“”‘’–—]/g, (char) => punctuation[char])
    .toLowerCase()
    .trim();
}

/**
 * A query's terms, the way hitomi.la's results.js reads them: whitespace
 * separates terms, and an underscore is a space inside one, so
 * `female:schoolgirl_uniform` stays one term.
 */
export const hitomiTerms = (query: string): string[] =>
  normalizeHitomiQuery(query)
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => term.replace(/_/g, " "));

/** Official results.js grammar, with H-Tosho's existing default language. */
export function parseHitomiSearch(
  query: string,
  sort?: DoujinSort,
  defaultLanguage = HITOMI_DEFAULT_LANGUAGE
) {
  const terms = hitomiTerms(query);
  // Equivalent to adding the user's default language to the website query.
  const lang = defaultLanguage.trim().toLowerCase() || HITOMI_DEFAULT_LANGUAGE;
  if (!terms.some((term) => term.startsWith("language:")))
    terms.push(`language:${lang}`);
  const state = { ...ALL_GALLERIES, orderbykey: "" };
  if (sort?.startsWith("popular")) {
    state.orderby = "popular";
    state.orderbykey =
      sort === "popular" ? "year" : sort.slice("popular-".length);
  } else if (sort === "date-published") state.orderbykey = "published";
  else if (sort === "random") state.direction = "random";
  const positive: string[] = [],
    negative: string[] = [];
  const groups: string[][] = [[]];
  terms.forEach((term, index) => {
    if (/^(?:sort|order)by(?:key|direction)?:/.test(term)) {
      const [key, value = ""] = term.split(":");
      if (/^(?:sort|order)bykey$/.test(key))
        state.orderbykey = value.replace(/[^0-9a-z]/g, "");
      else if (value === "popular" || value === "popularity")
        state.orderby = "popular";
      else if (value === "date") state.orderby = "date";
      else if (value === "datepublished") {
        state.orderby = "date";
        state.orderbykey = "published";
      } else if (
        /^(?:sort|order)by$/.test(key) &&
        ["random", "rand"].includes(value)
      )
        state.direction = "random";
      else if (/^(?:sort|order)bydirection$/.test(key))
        state.direction = value.replace(/[^0-9a-z]/g, "");
      return;
    }
    if (term === "or") return;
    const orNext = terms[index + 1] === "or";
    if (terms[index - 1] === "or" || orNext) {
      groups[groups.length - 1].push(term);
      if (!orNext) groups.push([]);
    } else if (term.startsWith("-")) negative.push(term.slice(1));
    else positive.push(term);
  });
  positive.sort((a, b) => Number(b.includes(":")) - Number(a.includes(":")));
  if (!state.orderbykey)
    state.orderbykey = state.orderby === "popular" ? "year" : "added";
  return {
    state,
    positive,
    negative,
    groups: groups.filter((group) => group.length),
  };
}

export function hitomiStateForTerm(
  term: string,
  state: HitomiSearchState
): HitomiSearchState {
  const colon = term.indexOf(":");
  const namespace = term.slice(0, colon);
  const value = term.slice(colon + 1);
  if (namespace === "female" || namespace === "male")
    return { ...state, area: "tag", tag: term };
  if (namespace === "language") return { ...state, language: value };
  return { ...state, area: namespace, tag: value };
}

const isLanguage = (term: string) => term.startsWith("language:");

/**
 * A search's lone `language:` filter folded into its first namespaced term.
 * The site serves every namespaced list per language too
 * (`/n/artist/<name>-english.nozomi`), so that list is read already narrowed
 * instead of being intersected with the whole multi-megabyte language index.
 * Null when there is no other namespaced term to fold into, or when the
 * language is not a single positive term (several, negated, or in an OR group):
 * those still intersect against the language index.
 */
export function foldHitomiLanguage(search: {
  state: HitomiSearchState;
  positive: string[];
  negative: string[];
  groups: string[][];
}): { primary: HitomiSearchState; rest: string[] } | null {
  const languages = search.positive.filter(isLanguage);
  if (
    languages.length !== 1 ||
    search.negative.some(isLanguage) ||
    search.groups.some((group) => group.some(isLanguage))
  )
    return null;
  const term = search.positive.find(
    (candidate) => candidate.includes(":") && !isLanguage(candidate)
  );
  if (!term) return null;
  const language = hitomiStateForTerm(languages[0], search.state).language;
  return {
    primary: hitomiStateForTerm(term, { ...search.state, language }),
    rest: search.positive.filter(
      (candidate) => candidate !== term && !isLanguage(candidate)
    ),
  };
}

export function hitomiNozomiPath(state: HitomiSearchState): string {
  const suffix = `${state.tag}-${state.language}.nozomi`;
  if (state.orderby !== "date" || state.orderbykey === "published") {
    return state.area === "all"
      ? `/n/${state.orderby}/${state.orderbykey}-${state.language}.nozomi`
      : `/n/${state.area}/${state.orderby}/${state.orderbykey}/${suffix}`;
  }
  return state.area === "all" ? `/n/${suffix}` : `/n/${state.area}/${suffix}`;
}
