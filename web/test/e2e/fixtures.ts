/**
 * Complete replies for the endpoints browser tests mock. The web checks every
 * reply against its contract, so a mock must be a whole reply: these builders
 * are typed by the web's response types, and each test overrides only what it
 * exercises.
 */
import type { DownloadTask } from "../../src/lib/api/downloads";
import type { Job } from "../../src/lib/api/jobs";
import type { RecommendationSet } from "../../src/lib/api/recommendations";
import type { SeriesRow } from "../../src/lib/api/libraries";
import type {
  KavitaSeriesMetadata,
  SeriesMatch,
  SeriesMetadata,
} from "../../src/lib/api/series";
import type { DownloaderSettings } from "../../src/lib/api/settings";
import { downloadState } from "../../../server/src/contracts/downloads";

export function downloaderSettings(
  overrides: Partial<DownloaderSettings> = {}
): DownloaderSettings {
  return {
    downloadDirectory: "C:/Downloads",
    format: "cbz",
    maxConcurrentDownloads: 2,
    maxImageConcurrency: 4,
    requestDelayMs: 150,
    nhentaiApiKey: "",
    nhentaiBannedTags: [],
    hitomiBannedTags: [],
    ehentaiBannedTags: [],
    libraryPathMappings: [],
    ...overrides,
  };
}

export function recommendationSet(
  overrides: Partial<RecommendationSet> = {}
): RecommendationSet {
  return {
    date: "2026-10-12",
    generatedAt: "2026-10-12T00:00:00Z",
    mode: "popular",
    profile: { artists: [], tags: [], series: [], language: null },
    items: [],
    repeatedCount: 0,
    degradedReason: null,
    ownedKeys: [],
    dismissedKeys: [],
    ...overrides,
  };
}

export function jobFixture(
  overrides: Partial<Job> & Pick<Job, "id" | "type">
): Job {
  return {
    payload: {},
    status: "completed",
    progressCurrent: 0,
    progressTotal: 0,
    result: null,
    errorMessage: null,
    createdAt: "2026-11-15T09:00:00Z",
    startedAt: null,
    finishedAt: null,
    dismissedAt: null,
    ...overrides,
  };
}

/** One download of the live list (`GET /downloads`), downloading unless a test says otherwise. */
export function downloadTask(
  overrides: Partial<DownloadTask> & Pick<DownloadTask, "id" | "galleryId">
): DownloadTask {
  const task: Omit<DownloadTask, "state"> = {
    source: "hitomi",
    sourceUrl: null,
    title: null,
    status: "downloading",
    progressCurrent: 0,
    progressTotal: 20,
    speed: null,
    currentFile: null,
    bytesCurrent: 0,
    bytesTotal: 0,
    outputFormat: "cbz",
    outputPath: null,
    mergeFolder: null,
    chapterNumber: null,
    priority: 0,
    phase: null,
    errorMessage: null,
    errorCode: null,
    retryAt: null,
    retryCount: 0,
    attempt: 1,
    revision: 1,
    createdAt: "2026-11-15T09:00:00Z",
    startedAt: "2026-11-15T09:00:00Z",
    finishedAt: null,
    ...overrides,
  };
  // The phase the server would send for these fields, unless a test sets one.
  return { ...task, state: overrides.state ?? downloadState(task) };
}

/** `GET /series/:id`: a series view plus whatever match and metadata a test needs. */
export function seriesDetail(detail: {
  series: {
    id: number;
    libraryId: number;
    name: string | null;
    cover?: string;
  };
  kavita?: KavitaSeriesMetadata | null;
  match?: SeriesMatch | null;
  metadata?: SeriesMetadata | null;
}) {
  const { id, libraryId, name, cover } = detail.series;
  return {
    series: {
      id,
      libraryId,
      name: name ?? "",
      slug: String(id),
      bookCount: 0,
      ...(cover === undefined ? {} : { cover }),
    },
    match: detail.match ?? null,
    metadata: detail.metadata ?? null,
    kavita: detail.kavita ?? null,
  };
}

/** One card of a library shelf, unmatched unless a test says otherwise. */
export function seriesRow(
  overrides: Partial<SeriesRow> & Pick<SeriesRow, "id" | "name">
): SeriesRow {
  return {
    libraryId: 7,
    status: "unmatched",
    artists: [],
    tags: [],
    ...overrides,
  };
}

/** A shelf card whose series is matched on AniList. */
export const matchedRow = (
  overrides: Partial<SeriesRow> & Pick<SeriesRow, "id" | "name">
) =>
  seriesRow({
    status: "matched",
    providerId: "anilist",
    matchScore: 0.95,
    confirmed: true,
    ...overrides,
  });

/** A provider candidate's details, as Identify compares them with the series. */
export function candidatePreview<
  T extends { providerSeriesId: string; title: string },
>(candidate: T, options = [candidate.title]) {
  return {
    providerId: "anilist",
    summary: "Proposed summary",
    genres: [],
    tags: [],
    artists: [],
    writers: [],
    titleOptions: options,
    titleChoices: {
      options,
      defaultTitle: options[0],
      editionLabel: null,
      notice: null,
      plainTitleChosen: false,
    },
    ...candidate,
  };
}
