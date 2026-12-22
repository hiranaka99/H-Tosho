/**
 * The watch rules that differ between Doujin Providers, keyed by source. Only
 * E-Hentai has any: its watches need a saved E-Hentai account, share its
 * request limit with downloads and searches, and always name their language.
 * Server and web both read the rules here, and nothing else checks a Doujin
 * Provider's name for watching. Pure module: no I/O.
 */

import { DOUJIN_SOURCES, type DoujinSource } from "./doujin.js";
import { ehentaiWatchQuery } from "./doujinProviders/ehentai.js";

interface WatchRules {
  /** Set when watches need a saved E-Hentai account. */
  account?: {
    /** Why a watch can't be added without the account. */
    reason: string;
    /** Shown on a saved watch that waits for the account. */
    waiting: string;
  };
  /** Shown wherever a watch on this source is chosen. */
  requestLimitWarning?: string;
  /** The query a watch is saved with; `language` is a search option outside the query text. */
  normalizeQuery(query: string, language?: string): string;
}

const trimmed: WatchRules = { normalizeQuery: (query) => query.trim() };

const RULES: Record<DoujinSource, WatchRules> = {
  hitomi: trimmed,
  nhentai: trimmed,
  ehentai: {
    account: {
      reason:
        "Save an E-Hentai account in Settings → Sources before watching E-Hentai.",
      waiting:
        "Needs an E-Hentai account. Save one in Settings → Sources and this watch is checked on the next sweep.",
    },
    requestLimitWarning:
      "E-Hentai limits how fast H-Tosho can send requests. Each check takes several seconds and shares that limit with downloads and searches, so many E-Hentai watches slow those down.",
    // A check sends only the query text, so the query names its language.
    normalizeQuery: ehentaiWatchQuery,
  },
};

/** A persisted row can name a retired source; it has no special rules. */
function rulesFor(source: DoujinSource): WatchRules {
  return (RULES as Partial<Record<string, WatchRules>>)[source] ?? trimmed;
}

/** True when watches on `source` need a saved E-Hentai account to be added or checked. */
export function watchNeedsAccount(source: DoujinSource): boolean {
  return !!rulesFor(source).account;
}

/** The sources whose watches need a saved E-Hentai account. */
export const ACCOUNT_WATCH_SOURCES: readonly DoujinSource[] =
  DOUJIN_SOURCES.filter(watchNeedsAccount);

/** Why a watch on `source` can't be added without the account, if it needs one. */
export function watchAccountReason(source: DoujinSource): string | undefined {
  return rulesFor(source).account?.reason;
}

/** What a saved watch on `source` says while it waits for the account. */
export function watchWaitingForAccountNote(
  source: DoujinSource
): string | undefined {
  return rulesFor(source).account?.waiting;
}

/** The request-limit warning shown next to a watch on `source`, if any. */
export function watchRequestLimitWarning(
  source: DoujinSource
): string | undefined {
  return rulesFor(source).requestLimitWarning;
}

/**
 * The query a watch is saved with. E-Hentai watch queries always name their
 * language (the Doujin Provider's default, English, when the query names none; an All
 * sources lane's `language` option is written back as a language term); other
 * Doujin Providers' queries are only trimmed.
 */
export function normalizeWatchQuery(
  source: DoujinSource,
  query: string,
  language?: string
): string {
  return rulesFor(source).normalizeQuery(query, language);
}

/**
 * True when two queries on `source` watch the same thing. Both sides are
 * normalized, so a watch saved before its query was normalized (an E-Hentai
 * watch without a language term) still matches the search it came from.
 */
export function sameWatchQuery(
  source: DoujinSource,
  a: string,
  b: string
): boolean {
  return normalizeWatchQuery(source, a) === normalizeWatchQuery(source, b);
}
