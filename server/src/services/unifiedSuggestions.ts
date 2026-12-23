import { doujinProviders } from "../downloader/providers.js";
import {
  type DoujinProvider,
  type DoujinSuggestion,
  SuggestionsSkipped,
} from "../downloader/types.js";
import type { DoujinSource } from "../contracts/doujin.js";
import { HITOMI_TAG_NAMESPACES } from "../contracts/doujinProviders/hitomi.js";
import { isOneOf } from "../contracts/guards.js";
import { parseCommonQuery, SHARED_FILTERS } from "./unifiedQuery.js";

/** No Doujin Provider may hold All sources autocomplete up for longer. */
const SUGGEST_DEADLINE_MS = 2_000;
/** Once one Doujin Provider has answered, slower ones get this long… */
const SUGGEST_GRACE_MS = 350;
/** …but never past this point after the lookup started. */
const SUGGEST_GRACE_CAP_MS = 800;

/**
 * What one Doujin Provider is asked for a lookup. Hitomi files a tag under
 * three lists, so `tag:` asks for each. nHentai's tags have no gender, so it
 * has no answer for `female:` or `male:`.
 */
function providerLookups(source: DoujinSource, lookup: string): string[] {
  const field = /^(tag|female|male):(.*)$/s.exec(lookup);
  if (source === "hitomi" && field?.[1] === "tag")
    return HITOMI_TAG_NAMESPACES.map((area) => `${area}:${field[2]}`);
  if (source === "nhentai" && field && field[1] !== "tag") return [];
  return [lookup];
}

/** One Doujin Provider's answer, the most used tags first when it took several
 *  lookups. A provider with nothing to look up is skipped. */
async function providerSuggestions(
  provider: DoujinProvider,
  lookup: string,
  signal: AbortSignal
): Promise<DoujinSuggestion[]> {
  const lookups = providerLookups(provider.id, lookup);
  if (!lookups.length) throw new SuggestionsSkipped();
  const answers = await Promise.all(
    lookups.map(async (query) =>
      provider.suggest?.(query, 10, undefined, signal, {
        waitBudgetMs: SUGGEST_DEADLINE_MS,
      })
    )
  );
  if (answers.length === 1) return answers[0] ?? [];
  return answers
    .flatMap((answer) => answer ?? [])
    .toSorted((a, b) => (b.count ?? 0) - (a.count ?? 0));
}

/** The shared filter a suggestion is offered as. A `tag:` lookup, and a tag in
 *  a namespace only one source has, become `tag:`, which matches any of them. */
function sharedType(type: string, asked: string | null): string {
  return type === "mixed" ||
    type === "other" ||
    (asked === "tag" && (type === "female" || type === "male"))
    ? "tag"
    : type;
}

/**
 * Ask every Doujin Provider at once and collect the answers that arrive in
 * time, one lane per provider (failed, skipped or late lanes are empty). Each
 * provider is told the deadline as its wait budget, so a throttled one skips
 * at once instead of queueing for a slot it could not use in time. Once a lane
 * really answers (even with no suggestions: "nothing matches" is an answer),
 * the others get a short grace window to join in; skips and failures say
 * nothing about the query, so they do not start it.
 * Lanes cut off by the grace window keep running (and fill their provider's
 * caches for the next keystroke) until the deadline aborts them.
 */
function answeredLanes(
  lookup: string,
  signal: AbortSignal | undefined
): Promise<DoujinSuggestion[][]> {
  const providers = Object.values(doujinProviders);
  const lanes: DoujinSuggestion[][] = providers.map(() => []);
  const controller = new AbortController();
  const laneSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let pending = providers.length;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(() => {
      controller.abort();
      finish();
    }, SUGGEST_DEADLINE_MS);
    function finish(): void {
      clearTimeout(grace);
      if (pending === 0) clearTimeout(deadline);
      if (done) return;
      done = true;
      resolve(lanes);
    }
    providers.forEach((provider, index) => {
      void (async () => {
        try {
          const answer = await providerSuggestions(
            provider,
            lookup,
            laneSignal
          );
          if (done) return;
          lanes[index] = answer;
          if (grace === undefined)
            grace = setTimeout(
              finish,
              Math.min(
                SUGGEST_GRACE_MS,
                startedAt + SUGGEST_GRACE_CAP_MS - Date.now()
              )
            );
        } catch {
          // One failed source must not hide the others' completions.
        } finally {
          pending--;
          if (pending === 0) finish();
        }
      })();
    });
    if (providers.length === 0) finish();
  });
}

/** Only offer fragments the shared search parser can represent. One failed
 * source must not hide the other sources' completions. */
export async function unifiedSuggestions(
  query: string,
  limit = 10,
  signal?: AbortSignal
): Promise<DoujinSuggestion[]> {
  const field = /^([a-z]+):(.*)$/is.exec(query.trim());
  const aliases: Record<string, string> = {
    artists: "artist",
    groups: "group",
    circles: "group",
    circle: "group",
    parodies: "parody",
    characters: "character",
    languages: "language",
    tags: "tag",
  };
  const namespace = field
    ? (aliases[field[1].toLowerCase()] ?? field[1].toLowerCase())
    : null;
  if (namespace && !(SHARED_FILTERS as readonly string[]).includes(namespace))
    return [];
  const lookup = field ? `${namespace}:${field[2]}` : query.trim();
  const lanes = await answeredLanes(lookup, signal);
  const seen = new Set<string>();
  const out: DoujinSuggestion[] = [];
  const longest = Math.max(...lanes.map((lane) => lane.length));
  for (let rank = 0; rank < longest; rank++) {
    for (const lane of lanes) {
      const suggestion = lane[rank];
      if (!suggestion) continue;
      const type = sharedType(suggestion.type, namespace);
      if (!isOneOf(SHARED_FILTERS, type) || (namespace && type !== namespace))
        continue;
      const name = (
        suggestion.source === "hitomi"
          ? suggestion.name.replace(/_/g, " ")
          : suggestion.name
      ).trim();
      if (!name || /["\\]/.test(name)) continue;
      const filter = `${type}:"${name}"`;
      if (parseCommonQuery(filter).error) continue;
      const key = `${type}:${name.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        source: suggestion.source,
        type,
        name,
        filter,
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}
