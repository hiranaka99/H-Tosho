import { doujinProviders } from "../downloader/providers.js";
import type { DoujinSuggestion } from "../downloader/types.js";
import { SHARED_FILTERS } from "./unifiedQuery.js";

/** No Doujin Provider may hold All sources autocomplete up for longer. */
const SUGGEST_DEADLINE_MS = 2_000;
/** Once one Doujin Provider has answered, slower ones get this long… */
const SUGGEST_GRACE_MS = 350;
/** …but never past this point after the lookup started. */
const SUGGEST_GRACE_CAP_MS = 800;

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
          const answer =
            (await provider.suggest?.(lookup, 10, undefined, laneSignal, {
              waitBudgetMs: SUGGEST_DEADLINE_MS,
            })) ?? [];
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
  for (let rank = 0; rank < 10; rank++) {
    for (const lane of lanes) {
      const suggestion = lane[rank];
      if (
        !suggestion ||
        !(SHARED_FILTERS as readonly string[]).includes(suggestion.type) ||
        (namespace && suggestion.type !== namespace)
      )
        continue;
      const name = (
        suggestion.source === "hitomi"
          ? suggestion.name.replace(/_/g, " ")
          : suggestion.name
      ).trim();
      if (!name || /["\\]/.test(name)) continue;
      const key = `${suggestion.type}:${name.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        source: suggestion.source,
        type: suggestion.type,
        name,
        filter: `${suggestion.type}:"${name}"`,
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}
