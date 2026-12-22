/**
 * How well would "For you" have found the galleries you went on to download?
 *
 * Hides the most recent downloads, builds the taste profile from the rest, and
 * ranks the hidden ones among galleries that were recommended but never
 * downloaded. It works on a temporary copy; the given database is only read.
 *
 *   npm run replay-recommendations --workspace @h-tosho/server -- <htosho.db> [--offline]
 *
 * Tag counts are looked up on Hitomi as the app does; `--offline` skips that.
 * Kavita ratings and reading progress are not used.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { DoujinSearchResult } from "../src/downloader/types.js";
import type { Candidate } from "../src/services/recommendationRanking.js";

const MIN_HIDDEN = 5;
const MAX_HIDDEN = 50;
const MIN_OTHERS = 30;

class ReplayError extends Error {}

const keyOf = (item: { source: string; galleryId: string }) =>
  `${item.source}:${item.galleryId}`;

/** The scoring up to v5.0.0, kept only to compare with. */
function previousScores(
  candidates: Candidate[],
  weights: ReadonlyMap<string, number>,
  counts: ReadonlyMap<string, number>
): number[] {
  const catalog = 250_000;
  const frequency = new Map<string, number>();
  for (const { matched } of candidates)
    for (const key of matched)
      frequency.set(key, (frequency.get(key) ?? 0) + 1);
  return candidates.map(({ matched, result }) => {
    let named = 0;
    let tagged = 0;
    let tags = 0;
    for (const key of matched) {
      const value = 1 + Math.log2(1 + (weights.get(key) ?? 0));
      if (key.startsWith("artist:") || key.startsWith("series:"))
        named += value;
      if (!key.startsWith("tag:")) continue;
      const count = counts.get(key);
      tags += 1;
      tagged +=
        value *
        (count
          ? Math.min(
              1,
              Math.max(
                0.2,
                Math.log2(1 + catalog / count) / Math.log2(1 + catalog)
              )
            )
          : Math.log2(1 + candidates.length / (frequency.get(key) ?? 1)) /
            Math.log2(1 + candidates.length));
    }
    if (result.tags.length > 4)
      tagged *= 0.72 + 0.42 * Math.min(1, tags / result.tags.length);
    return named + tagged + (named && tagged ? 0.75 : 0);
  });
}

/** Average share of the other galleries each hidden one beats, and how many reach the top tenth. */
function summarize(scores: number[], hidden: number) {
  const others = scores.slice(hidden).toSorted((a, b) => b - a);
  const bar = others[Math.floor(others.length / 10)];
  const beaten = scores
    .slice(0, hidden)
    .map(
      (score) =>
        others.reduce(
          (sum, other) => sum + (score > other ? 1 : score === other ? 0.5 : 0),
          0
        ) / others.length
    );
  return {
    beats: `${Math.round((100 * beaten.reduce((sum, x) => sum + x, 0)) / hidden)}%`,
    "in the top tenth": `${scores.slice(0, hidden).filter((s) => s > bar).length} of ${hidden}`,
  };
}

async function replay(file: string, offline: boolean): Promise<void> {
  const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
  const source = new Database(file, { readonly: true, fileMustExist: true });
  await source.backup(
    path.join(process.env.HTOSHO_DATA_DIR ?? "", "htosho.db")
  );
  source.close();
  initDb();
  try {
    const { textList, readField, parseJson } =
      await import("../src/contracts/guards.js");
    const { parseDoujinSource } = await import("../src/contracts/doujin.js");
    const {
      RECOMMENDATION_FEEDBACK_KEY,
      getRecommendationFeedback,
      isStoredResult,
    } = await import("../src/services/recommendationFeedback.js");
    const { buildLocalProfile, buildProfile, keyOfTerm } =
      await import("../src/services/recommendationProfile.js");
    const { rankCandidates } =
      await import("../src/services/recommendationRanking.js");
    const { creditProfileTerms, resolveProfileTags } =
      await import("../src/services/recommendations.js");
    const { getDoujinProvider } =
      await import("../src/downloader/providers.js");
    const { and, eq } = await import("drizzle-orm");
    const db = getDb();

    const finished = new Map(
      db
        .select()
        .from(schema.downloadQueue)
        .where(eq(schema.downloadQueue.status, "completed"))
        .all()
        .map((row) => [keyOf(row), row])
    );
    const downloads = db
      .select()
      .from(schema.galleryTags)
      .all()
      .map((row) => ({
        row,
        at: finished.get(keyOf(row))?.finishedAt ?? row.fetchedAt,
      }))
      .toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .map(({ row }) => row);
    const owned = new Set(downloads.map(keyOf));
    const others = db
      .select()
      .from(schema.recommendationHistory)
      .all()
      .filter((row) => !owned.has(keyOf(row)))
      .flatMap((row) => {
        const item = parseJson(row.itemJson);
        return isStoredResult(item) ? [item] : [];
      });
    const hiddenRows = downloads.slice(
      0,
      Math.min(MAX_HIDDEN, Math.floor(downloads.length / 5))
    );
    if (hiddenRows.length < MIN_HIDDEN || others.length < MIN_OTHERS)
      throw new ReplayError(
        `Not enough history yet: this needs ${MIN_HIDDEN * 5} downloads with tags (found ${downloads.length}) and ${MIN_OTHERS} picks that weren't downloaded (found ${others.length}).`
      );

    const hidden = hiddenRows.map((row): DoujinSearchResult => {
      const tags: unknown = JSON.parse(row.tagsJson);
      // Search results carry at most this many tags.
      const entries = Array.isArray(tags)
        ? (tags as unknown[]).slice(0, 24)
        : [];
      return {
        source: parseDoujinSource(row.source),
        galleryId: row.galleryId,
        title: row.title ?? "",
        artists: textList(JSON.parse(row.artistsJson)),
        groups: textList(JSON.parse(row.groupsJson)),
        parodies: textList(JSON.parse(row.parodiesJson)),
        characters: textList(JSON.parse(row.charactersJson)),
        tags: entries.map((entry) => {
          const name = readField(entry, "name");
          return typeof name === "string" ? name : String(entry);
        }),
        tagNamespaces: entries.map((entry) => {
          const ns = readField(entry, "ns");
          return typeof ns === "string" ? ns : undefined;
        }),
        pageCount: finished.get(keyOf(row))?.progressTotal || undefined,
      };
    });
    const hiddenKeys = new Set(hidden.map(keyOf));
    // The profile must not know the hidden downloads, nor that one was liked.
    for (const row of hiddenRows)
      db.delete(schema.galleryTags)
        .where(
          and(
            eq(schema.galleryTags.source, row.source),
            eq(schema.galleryTags.galleryId, row.galleryId)
          )
        )
        .run();
    const store = schema.keyValueStore;
    const feedback = getRecommendationFeedback();
    db.update(store)
      .set({
        valueJson: JSON.stringify({
          ...feedback,
          liked: feedback.liked.filter((item) => !hiddenKeys.has(keyOf(item))),
        }),
      })
      .where(eq(store.key, RECOMMENDATION_FEEDBACK_KEY))
      .run();

    const profile = buildProfile([], buildLocalProfile(), others);
    const counts = new Map(
      offline
        ? []
        : [
            ...(await resolveProfileTags(profile, getDoujinProvider("hitomi"))),
          ].map(([key, { count }]) => [key, count] as const)
    );
    const termIndex = new Map(
      profile.terms.map((term) => [keyOfTerm(term), term])
    );
    const weights = new Map(
      profile.terms.map((term) => [keyOfTerm(term), term.weight])
    );
    const candidates = [...hidden, ...others].map((result): Candidate => {
      // Neither upload dates nor lengths, which only one side may have, decide this.
      const candidate = {
        result: { ...result, uploadedAt: undefined, pageCount: undefined },
        score: 0,
        reasons: [],
        matched: new Set<string>(),
      };
      creditProfileTerms(candidate, termIndex);
      return candidate;
    });
    rankCandidates(candidates, weights, null, {
      dislikedTerms: profile.dislikedTerms,
      tagEvidence: profile.tagEvidence,
      globalTagCounts: counts,
    });
    console.log(
      `Ranked your ${hidden.length} most recent downloads among ${others.length} picks you didn't download, learning from the other ${downloads.length - hidden.length}. Chance is 50%.`
    );
    console.table({
      "v5.0.0 scoring": summarize(
        previousScores(candidates, weights, counts),
        hidden.length
      ),
      "Current scoring": summarize(
        candidates.map(({ score }) => score),
        hidden.length
      ),
    });
  } finally {
    closeDb();
  }
}

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith("--"));
if (!file) {
  console.error(
    "Usage: replay-recommendations <path to htosho.db> [--offline]"
  );
  process.exit(2);
}
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-replay-"));
// The database module reads this when it loads, so it is set before any import of it.
process.env.HTOSHO_DATA_DIR = workDir;
try {
  await replay(path.resolve(file), args.includes("--offline"));
} catch (error) {
  console.error(error instanceof ReplayError ? error.message : error);
  process.exitCode = 1;
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
