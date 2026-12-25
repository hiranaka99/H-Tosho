import { and, eq, inArray } from "drizzle-orm";
import { mapLimit } from "../lib/http.js";
import { getDb, schema } from "../db/index.js";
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
  matchingLibrary,
  providerOrderFor,
  currentConnectionKey,
} from "./settings.js";
import { kavitaEntries } from "./kavitaEntries.js";
import type { KavitaSeries } from "../kavita/types.js";
import { batches } from "../lib/collections.js";
import { requireKavitaClient } from "./kavitaClient.js";

function candidateKey(
  candidate: Pick<CandidateMatch, "providerId" | "providerSeriesId">
): string {
  return `${candidate.providerId}:${candidate.providerSeriesId}`;
}

type SuggestionRow = typeof schema.matchSuggestions.$inferSelect;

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
  for (const chunk of batches(unique)) {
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
  const { rejected } = suggestionState([seriesId], currentConnectionKey());
  return candidates.some((item) =>
    rejected.has(`${seriesId}:${candidateKey(item)}`)
  );
}

/** The first candidate the user has not rejected, unless the series is already matched. */
function pendingCandidate(
  row: Pick<SuggestionRow, "seriesId" | "candidatesJson">,
  state: ReturnType<typeof suggestionState>
): CandidateMatch | undefined {
  if (state.settled.has(row.seriesId)) return undefined;
  return parseCandidateMatches(row.candidatesJson).find(
    (item) => !state.rejected.has(`${row.seriesId}:${candidateKey(item)}`)
  );
}

/** Fast lookup of series IDs that currently have at least one unrejected match suggestion. */
export function pendingMatchSuggestionSeriesIds(
  seriesIds: readonly number[]
): Set<number> {
  const db = getDb(),
    connectionKey = currentConnectionKey();
  const targetIds = [...new Set(seriesIds)];
  const suggestionRows: Array<{ seriesId: number; candidatesJson: string }> =
    [];
  for (const batch of batches(targetIds)) {
    suggestionRows.push(
      ...db
        .select({
          seriesId: schema.matchSuggestions.seriesId,
          candidatesJson: schema.matchSuggestions.candidatesJson,
        })
        .from(schema.matchSuggestions)
        .where(
          and(
            eq(schema.matchSuggestions.connectionKey, connectionKey),
            inArray(schema.matchSuggestions.seriesId, batch)
          )
        )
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

export function listMatchSuggestions() {
  const connectionKey = currentConnectionKey();
  const rows = getDb()
    .select()
    .from(schema.matchSuggestions)
    .where(eq(schema.matchSuggestions.connectionKey, connectionKey))
    .all();
  if (!rows.length) return [];
  const state = suggestionState(
    rows.map((row) => row.seriesId),
    connectionKey
  );
  return rows
    .flatMap((row) => {
      const candidate = pendingCandidate(row, state);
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
  const connectionKey = currentConnectionKey(),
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
  const connectionKey = currentConnectionKey(),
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
  const client = requireKavitaClient(),
    connectionKey = currentConnectionKey();
  const { credentials, enabledProviders } = getCredentialMap();
  if (!enabledProviders.length)
    throw new Error("No providers enabled/configured");
  const db = getDb();
  const check = () => {
    options.checkCancelled();
    if (currentConnectionKey() !== connectionKey)
      throw new Error("Kavita connection changed during scan. Scan again.");
  };
  const settled = new Set(
    db
      .select({ id: schema.seriesMatches.kavitaSeriesId })
      .from(schema.seriesMatches)
      .where(inArray(schema.seriesMatches.status, ["matched", "syncing"]))
      .all()
      .map((row) => row.id)
  );
  let targets = options.targets ?? [];
  const scopedIds = options.targets
    ? new Set(options.targets.map((item) => item.id))
    : null;
  const libraries = await client.getLibraries();
  check();
  const byId = new Map(libraries.map((library) => [library.id, library]));
  if (!options.targets) {
    // Library listings are independent reads; results stay in library order.
    const seriesByLibrary = await mapLimit(libraries, 4, async (library) => {
      check();
      return client.getSeries(library.id);
    });
    check();
    targets = libraries.flatMap((library, index) =>
      seriesByLibrary[index].map((item) => ({
        id: item.id,
        name: item.name,
        libraryId: library.id,
        libraryName: library.name,
        cover: item.cover,
        pages: item.pages,
        providerEntries: item.providerEntries,
      }))
    );
  }
  targets = targets.filter((item) => !settled.has(item.id));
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
      for (const batch of batches(stale)) {
        tx.delete(schema.matchSuggestions)
          .where(
            and(
              eq(schema.matchSuggestions.connectionKey, connectionKey),
              inArray(schema.matchSuggestions.seriesId, batch)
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
