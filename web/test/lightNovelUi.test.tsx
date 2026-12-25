import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { fireEvent, render, screen } from "@testing-library/react";
import { queryKeys } from "../src/lib/queryKeys.ts";
import { IdentifyModal } from "../src/components/IdentifyModal.tsx";
import { MatchesSection } from "../src/pages/home/MatchesSection.tsx";
import type { MatchSuggestion } from "../src/lib/api/home.ts";
import type { SeriesMatch } from "../src/lib/api/series.ts";
import { candidatePreview } from "./e2e/fixtures.ts";

const { serve } = mockPageApi();
const clients: QueryClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});

function queryClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  return client;
}

const renderWithProviders = (ui: React.ReactElement, client = queryClient()) =>
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </MemoryRouter>
  );

/** Identify for series 20, whose search answers with `identified`. */
function openIdentify(
  identified: object,
  match: SeriesMatch | null = null,
  client = queryClient()
) {
  serve("POST /api/series/20/identify", () => ({
    matched: true,
    errors: {},
    ...identified,
  }));
  serve("GET /api/series/20/field-locks", () => ({
    seriesId: 20,
    lockedFields: [],
    revision: 1,
    updatedAt: null,
  }));
  serve("GET /api/series/low-confidence", () => ({ count: 0, threshold: 0.8 }));
  serve("GET /api/series/20/applied-cover", () => ({
    coverUrl: null,
    volumeCoverUrls: null,
  }));
  renderWithProviders(
    <IdentifyModal
      seriesId={20}
      current={{
        name: "Autumn Letters",
        metadata: { summary: "" },
        hasCover: false,
      }}
      currentLoading={false}
      currentError={null}
      onRetryCurrent={() => {}}
      match={match}
      onClose={() => {}}
    />,
    client
  );
}

test("Identify shows each candidate's type and names skipped providers", async () => {
  const novel = {
    providerId: "anilist",
    providerSeriesId: "al-novel",
    title: "Autumn Letters",
    type: "NOVEL",
    score: 1,
  };
  serve("GET /api/series/20/candidates/anilist/al-novel", () =>
    candidatePreview({ ...novel, summary: "Light novel summary" })
  );
  serve("GET /api/series/20", () => ({
    series: { id: 20, libraryId: 2, name: "Autumn Letters" },
    match: null,
    metadata: null,
    kavita: { summary: "" },
  }));
  openIdentify({
    best: novel,
    candidates: [
      novel,
      {
        ...novel,
        providerId: "myanimelist",
        providerSeriesId: "mal-manga",
        type: "MANGA",
      },
    ],
    searchedProviders: ["anilist", "myanimelist"],
    skippedProviders: { mangadex: "does not list light novels" },
  });

  // Each candidate row shows its type.
  const novelRow = await screen.findByRole("button", {
    name: /AniList.*Light novel.*Autumn Letters/i,
  });
  assert.ok(novelRow);
  const mangaRow = screen.getByRole("button", {
    name: /MyAnimeList.*Manga.*Autumn Letters/i,
  });
  assert.ok(mangaRow);

  // Skipped provider reason appears in search details.
  assert.ok(
    screen.getByText(/Skipped MangaDex because it does not list light novels/i)
  );

  // Selecting the novel candidate shows its type in the review header too.
  fireEvent.click(novelRow);
  await screen.findByText("Light novel summary");
  assert.ok(screen.getByText("Light novel"));
});

test("Home shows Manga and Light novel badges on match suggestions", () => {
  const items: MatchSuggestion[] = [
    {
      seriesId: 10,
      name: "Autumn Letters",
      libraryId: 1,
      libraryName: "Comics",
      cover: null,
      checkedAt: new Date().toISOString(),
      candidate: {
        providerId: "anilist",
        providerSeriesId: "al-manga",
        title: "Autumn Letters",
        type: "MANGA",
        score: 0.9,
      },
    },
    {
      seriesId: 20,
      name: "Night Post",
      libraryId: 2,
      libraryName: "Light Novels",
      cover: null,
      checkedAt: new Date().toISOString(),
      candidate: {
        providerId: "anilist",
        providerSeriesId: "al-novel",
        title: "Night Post",
        type: "NOVEL",
        score: 0.96,
      },
    },
  ];

  renderWithProviders(
    <MatchesSection
      configured
      items={items}
      loading={false}
      error={null}
      onRetry={() => {}}
      scan={{
        scan: null,
        scanning: false,
        failed: false,
        stale: false,
        partial: false,
      }}
      scanBusy={false}
      onScan={() => {}}
      cancelling={false}
      onCancelScan={() => {}}
      openedIds={new Set()}
      onOpen={() => {}}
      onReviewNext={() => {}}
      onReject={() => {}}
      rejected={{
        recent: [],
        restoring: false,
        restore: () => {},
        clearRecent: () => {},
      }}
      uncertainCount={0}
      keyboard={false}
    />
  );

  assert.ok(screen.getByText("Light novel"));
  assert.ok(screen.getByText("Manga"));
});

test("a new Identify score leaves the existing match in Needs review on the cached shelf", async () => {
  const match = {
    kavitaSeriesId: 20,
    status: "matched" as const,
    providerId: "anilist",
    providerSeriesId: "10",
    matchScore: 0.72,
    confirmed: false,
  };
  const candidate = {
    providerId: "anilist",
    providerSeriesId: "10",
    title: "Autumn Letters",
    type: "MANGA",
    score: 1,
  };
  const shelf = queryKeys.librarySeries("review");
  const rows = [{ id: 20, ...match }];
  const client = queryClient();
  client.setQueryData(shelf, rows);
  client.setQueryData(queryKeys.series(20), { match });
  openIdentify(
    {
      best: candidate,
      candidates: [
        candidate,
        { ...candidate, providerSeriesId: "11", title: "Autumn Letter" },
      ],
      searchedProviders: ["anilist"],
    },
    match,
    client
  );
  await screen.findByRole("button", { name: /AniList.*Manga.*Autumn Letter/i });
  assert.deepEqual(client.getQueryData(shelf), rows);
  assert.deepEqual(client.getQueryData(queryKeys.series(20)), { match });
});
