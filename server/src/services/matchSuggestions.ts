import { and, eq, inArray } from "drizzle-orm";
import { mapLimit } from "../lib/http.js";
import { getDb, schema } from "../db/index.js";
import { KavitaClient } from "../kavita/client.js";
import {
  autoMatch,
  type CandidateMatch,
  type MatchOutcome,
  parseCandidateMatches,
} from "../match/autoMatcher.js";
import { AUTO_MATCH_THRESHOLD } from "../match/normalize.js";
import { providerName } from "../notify/dispatcher.js";
import {
  getCredentialMap,
  getKavitaConnection,
  matchingLibrary,
  providerOrderFor,
} from "./settings.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import { kavitaEntries } from "./kavitaEntries.js";
import type { KavitaSeries } from "../kavita/types.js";

export function currentMatchConnection(): string {
  return kavitaConnectionKey(getKavitaConnection().baseUrl);
}

function candidateKey(
  candidate: Pick<CandidateMatch, "providerId" | "providerSeriesId">
): string {
  return `${candidate.providerId}:${candidate.providerSeriesId}`;
}

type SuggestionRow = typeof schema.matchSuggestions.$inferSelect;

type ParsedSuggestion = Pick<
  SuggestionRow,
  "connectionKey" | "checkedAt" | "candidatesJson"
> & {
  candidates: CandidateMatch[];
};
// Only retain the last listing. Rejections and match status are checked afresh.
let parsedSuggestions = new Map<number, ParsedSuggestion>();

/**
 * For the series that have suggestions: which are already matched (or being
 * synced), and which candidates were rejected. Reads only those series' rows,
 * so a large library with a short review queue stays cheap.
 */
function suggestionState(
  seriesIds: readonly number[],
  connectionKey: string
): { settled: Set<number>; rejected: Set<string> } {
  const db = getDb();
  const settled = new Set<number>();
  const rejected = new Set<string>();
  const unique = [...new Set(seriesIds)];
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    for (const row of db
      .select({
        id: schema.seriesMatches.kavitaSeriesId,
        status: schema.seriesMatches.status,
      })
      .from(schema.seriesMatches)
      .where(inArray(schema.seriesMatches.kavitaSeriesId, chunk))
      .all()) {
      if (row.status === "matched" || row.status === "syncing")
        settled.add(row.id);
    }
    for (const row of db
      .select({
        seriesId: schema.rejectedMatchCandidates.seriesId,
        providerId: schema.rejectedMatchCandidates.providerId,
        providerSeriesId: schema.rejectedMatchCandidates.providerSeriesId,
      })
      .from(schema.rejectedMatchCandidates)
      .where(
        and(
          eq(schema.rejectedMatchCandidates.connectionKey, connectionKey),
          inArray(schema.rejectedMatchCandidates.seriesId, chunk)
        )
      )
      .all()) {
      rejected.add(`${row.seriesId}:${candidateKey(row)}`);
    }
  }
  return { settled, rejected };
}

/** Whether the user rejected any of these candidates for the series. */
export function hasRejectedCandidate(
  seriesId: number,
  candidates: readonly CandidateMatch[]
): boolean {
  const { rejected } = suggestionState([seriesId], currentMatchConnection());
  return candidates.some((item) =>
    rejected.has(`${seriesId}:${candidateKey(item)}`)
  );
}

/** The first candidate the user has not rejected, unless the series is already matched. */
function pendingCandidate(
  row: Pick<SuggestionRow, "seriesId" | "candidatesJson">,
  state: ReturnType<typeof suggestionState>,
  candidates = () => parseCandidateMatches(row.candidatesJson)
): CandidateMatch | undefined {
  if (state.settled.has(row.seriesId)) return undefined;
  return candidates().find(
    (item) => !state.rejected.has(`${row.seriesId}:${candidateKey(item)}`)
  );
}

/** Fast lookup of series IDs that currently have at least one unrejected match suggestion. */
export function pendingMatchSuggestionSeriesIds(
  seriesIds?: readonly number[]
): Set<number> {
  if (seriesIds && !seriesIds.length) return new Set();
  const db = getDb(),
    connectionKey = currentMatchConnection();
  const targetIds = seriesIds ? [...new Set(seriesIds)] : null;
  const columns = {
    seriesId: schema.matchSuggestions.seriesId,
    candidatesJson: schema.matchSuggestions.candidatesJson,
  };
  const suggestionRows: Array<{ seriesId: number; candidatesJson: string }> =
    [];
  if (targetIds) {
    for (let i = 0; i < targetIds.length; i += 500) {
      suggestionRows.push(
        ...db
          .select(columns)
          .from(schema.matchSuggestions)
          .where(
            and(
              eq(schema.matchSuggestions.connectionKey, connectionKey),
              inArray(
                schema.matchSuggestions.seriesId,
                targetIds.slice(i, i + 500)
              )
            )
          )
          .all()
      );
    }
  } else {
    suggestionRows.push(
      ...db
        .select(columns)
        .from(schema.matchSuggestions)
        .where(eq(schema.matchSuggestions.connectionKey, connectionKey))
        .all()
    );
  }
  if (!suggestionRows.length) return new Set();
  const state = suggestionState(
    suggestionRows.map((row) => row.seriesId),
    connectionKey
  );
  return new Set(
    suggestionRows
      .filter((row) => pendingCandidate(row, state))
      .map((row) => row.seriesId)
  );
}

function candidatesForListing(
  row: SuggestionRow,
  previous: Map<number, ParsedSuggestion>
) {
  const cached = previous.get(row.seriesId);
  const { connectionKey, checkedAt, candidatesJson } = row;
  // Two writes can share a millisecond, so verify the text on a timestamp hit.
  const parsed =
    cached?.connectionKey === connectionKey &&
    cached.checkedAt === checkedAt &&
    cached.candidatesJson === candidatesJson
      ? cached
      : {
          connectionKey,
          checkedAt,
          candidatesJson,
          candidates: parseCandidateMatches(candidatesJson).map((candidate) =>
            Object.freeze(candidate)
          ),
        };
  parsedSuggestions.set(row.seriesId, parsed);

  return parsed.candidates;
}

export function listMatchSuggestions() {
  const connectionKey = currentMatchConnection();
  const rows = getDb()
    .select()
    .from(schema.matchSuggestions)
    .where(eq(schema.matchSuggestions.connectionKey, connectionKey))
    .all();
  const previous = parsedSuggestions;
  parsedSuggestions = new Map();
  if (!rows.length) return [];
  const state = suggestionState(
    rows.map((row) => row.seriesId),
    connectionKey
  );
  return rows
    .flatMap((row) => {
      const candidate = pendingCandidate(row, state, () =>
        candidatesForListing(row, previous)
      );
      if (!candidate) return [];
      const { candidatesJson: _, ...identity } = row;
      return [{ ...identity, candidate }];
    })
    .toSorted(
      (a, b) =>
        b.candidate.score - a.candidate.score || a.name.localeCompare(b.name)
    );
}

/** Reject exactly the candidate the user reviewed, even if another scan just finished. */
export function rejectMatchCandidate(
  seriesId: number,
  providerId: string,
  providerSeriesId: string
): boolean {
  const connectionKey = currentMatchConnection(),
    db = getDb();
  const row = db
    .select()
    .from(schema.matchSuggestions)
    .where(
      and(
        eq(schema.matchSuggestions.connectionKey, connectionKey),
        eq(schema.matchSuggestions.seriesId, seriesId)
      )
    )
    .get();
  if (
    !row ||
    !parseCandidateMatches(row.candidatesJson).some(
      (item) =>
        item.providerId === providerId &&
        item.providerSeriesId === providerSeriesId
    )
  )
    return false;
  db.insert(schema.rejectedMatchCandidates)
    .values({
      connectionKey,
      seriesId,
      providerId,
      providerSeriesId,
      rejectedAt: new Date().toISOString(),
    })
    .onConflictDoNothing()
    .run();
  return true;
}

/** Undo a rejection so the same candidate can surface again. Idempotent. */
export function restoreMatchCandidate(
  seriesId: number,
  providerId: string,
  providerSeriesId: string
): void {
  const connectionKey = currentMatchConnection(),
    db = getDb();
  db.delete(schema.rejectedMatchCandidates)
    .where(
      and(
        eq(schema.rejectedMatchCandidates.connectionKey, connectionKey),
        eq(schema.rejectedMatchCandidates.seriesId, seriesId),
        eq(schema.rejectedMatchCandidates.providerId, providerId),
        eq(schema.rejectedMatchCandidates.providerSeriesId, providerSeriesId)
      )
    )
    .run();
}

export interface MatchSuggestionTarget {
  id: number;
  name: string;
  libraryId: number;
  libraryName: string;
  cover?: string;
  pages?: number;
  providerEntries?: KavitaSeries["providerEntries"];
}

/** Offer a search's candidates for review, replacing the series' earlier suggestion. */
export function saveMatchSuggestion(
  connectionKey: string,
  series: MatchSuggestionTarget,
  outcome: Pick<MatchOutcome, "candidates" | "errors">
): void {
  const db = getDb();
  const candidates = outcome.candidates.filter(
    (item) => item.idInKavita || item.score >= AUTO_MATCH_THRESHOLD
  );
  if (candidates.length) {
    const value = {
      connectionKey,
      seriesId: series.id,
      name: series.name,
      libraryId: series.libraryId,
      libraryName: series.libraryName,
      cover: series.cover ?? null,
      candidatesJson: JSON.stringify(candidates),
      checkedAt: new Date().toISOString(),
    };
    db.insert(schema.matchSuggestions)
      .values(value)
      .onConflictDoUpdate({
        target: [
          schema.matchSuggestions.connectionKey,
          schema.matchSuggestions.seriesId,
        ],
        set: value,
      })
      .run();
  } else if (!Object.keys(outcome.errors).length) {
    db.delete(schema.matchSuggestions)
      .where(
        and(
          eq(schema.matchSuggestions.connectionKey, connectionKey),
          eq(schema.matchSuggestions.seriesId, series.id)
        )
      )
      .run();
  }
}

/** Search only: never creates matches, fetches full metadata, or writes to Kavita. */
export async function scanMatchSuggestions(options: {
  checkCancelled: () => void;
  progress: (current: number, total: number) => void;
  log: (level: "info" | "warn", message: string) => void;
  /** Already resolved targets for a download scan; other suggestions stay untouched. */
  targets?: MatchSuggestionTarget[];
  signal?: AbortSignal;
}) {
  const connection = getKavitaConnection(),
    connectionKey = currentMatchConnection();
  if (!connection.baseUrl || !connection.apiKey)
    throw new Error("Kavita is not configured");
  const { credentials, enabledProviders } = getCredentialMap();
  if (!enabledProviders.length)
    throw new Error("No providers enabled/configured");
  const client = new KavitaClient(connection.baseUrl, connection.apiKey),
    db = getDb();
  const check = () => {
    options.checkCancelled();
    if (currentMatchConnection() !== connectionKey)
      throw new Error("Kavita connection changed during scan. Scan again.");
  };
  const statuses = new Map(
    db
      .select({
        id: schema.seriesMatches.kavitaSeriesId,
        status: schema.seriesMatches.status,
      })
      .from(schema.seriesMatches)
      .all()
      .map((row) => [row.id, row.status])
  );
  const targets: MatchSuggestionTarget[] = [];
  const scopedIds = options.targets
    ? new Set(options.targets.map((item) => item.id))
    : null;
  const libraries = await client.getLibraries();
  check();
  const byId = new Map(libraries.map((library) => [library.id, library]));
  if (options.targets) {
    targets.push(
      ...options.targets.filter(
        (item) => !["matched", "syncing"].includes(statuses.get(item.id) ?? "")
      )
    );
  } else {
    // Library listings are independent reads; results stay in library order.
    const seriesByLibrary = await mapLimit(libraries, 4, async (library) => {
      check();
      return client.getSeries(library.id);
    });
    check();
    for (const [index, library] of libraries.entries()) {
      for (const item of seriesByLibrary[index]) {
        if (["matched", "syncing"].includes(statuses.get(item.id) ?? ""))
          continue;
        targets.push({
          id: item.id,
          name: item.name,
          libraryId: library.id,
          libraryName: library.name,
          cover: item.cover,
          pages: item.pages,
          providerEntries: item.providerEntries,
        });
      }
    }
  }
  // Only prune within the successfully resolved scope; download checks keep other galleries intact.
  const live = new Set(targets.map((item) => item.id));
  const stale = db
    .select({ seriesId: schema.matchSuggestions.seriesId })
    .from(schema.matchSuggestions)
    .where(eq(schema.matchSuggestions.connectionKey, connectionKey))
    .all()
    .map((row) => row.seriesId)
    .filter(
      (seriesId) =>
        (!scopedIds || scopedIds.has(seriesId)) && !live.has(seriesId)
    );
  if (stale.length)
    db.transaction((tx) => {
      for (let index = 0; index < stale.length; index += 500) {
        tx.delete(schema.matchSuggestions)
          .where(
            and(
              eq(schema.matchSuggestions.connectionKey, connectionKey),
              inArray(
                schema.matchSuggestions.seriesId,
                stale.slice(index, index + 500)
              )
            )
          )
          .run();
      }
    });
  let processed = 0,
    failed = 0,
    checked = 0;
  options.progress(0, targets.length);
  let lastProgress = Date.now();
  const completeSeries = () => {
    processed++;
    const now = Date.now();
    if (processed === targets.length || now - lastProgress >= 500) {
      lastProgress = now;
      options.progress(processed, targets.length);
    }
  };
  const skippedNotes = new Map<string, string>();
  // Run up to 2 series concurrently so fast Metadata Providers (MangaDex/MAL)
  // overlap AniList's serialized rate limiter without exceeding its pacing.
  await mapLimit(targets, 2, async (series) => {
    check();
    const providerOrder = providerOrderFor(series.libraryId, enabledProviders);
    if (!providerOrder.length) {
      failed++;
      completeSeries();
      return;
    }
    const library = byId.get(series.libraryId);
    const { type } = matchingLibrary(library);
    const outcome = await autoMatch(series, {
      providerOrder,
      type,
      knownEntries: kavitaEntries(series),
      credentials,
      enabledProviders,
      searchAll: true,
      signal: options.signal,
    });
    check();
    if (outcome.searchedProviders.length) checked++;
    for (const [providerId, reason] of Object.entries(outcome.skippedProviders))
      skippedNotes.set(providerId, reason);
    if (Object.keys(outcome.errors).length) {
      failed++;
      options.log(
        "warn",
        `${series.name}: ${Object.entries(outcome.errors)
          .map(([provider, error]) => `${provider}: ${error}`)
          .join("; ")}`
      );
    }
    // A settings change during a search must not repopulate stale suggestions.
    if (type === matchingLibrary(library).type)
      saveMatchSuggestion(connectionKey, series, outcome);
    completeSeries();
  });
  for (const [providerId, reason] of skippedNotes) {
    options.log("info", `Skipped ${providerName(providerId)}: ${reason}`);
  }
  const matchable = listMatchSuggestions().filter(
    (item) => !scopedIds || scopedIds.has(item.seriesId)
  ).length;
  options.log(
    "info",
    `Checked ${processed} unmatched galleries; ${matchable} have candidates${failed ? `; ${failed} had provider errors` : ""}.`
  );
  if (processed > 0 && checked === 0 && failed > 0)
    throw new Error(
      "Providers could not complete the scan. Check provider settings and retry."
    );
  return { processed, matchable, failed };
}
