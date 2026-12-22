// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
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

const originalFetch = globalThis.fetch;

let activeClient: QueryClient | null = null;

afterEach(() => {
  activeClient?.clear();
  activeClient = null;
  globalThis.fetch = originalFetch;
});

function renderWithProviders(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  activeClient = qc;
  return render(
    <MemoryRouter>
      <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
    </MemoryRouter>
  );
}

void test("Identify shows each candidate's type and names skipped providers", async (t) => {
  // happy-dom keeps the request timeout alive after a stubbed fetch resolves.
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/api/series/20/field-locks"))
      return Response.json({
        seriesId: 20,
        lockedFields: [],
        revision: 1,
        updatedAt: null,
      });
    if (url.endsWith("/api/series/low-confidence"))
      return Response.json({ count: 0, threshold: 0.8 });
    if (url.endsWith("/api/series/20/identify"))
      return Response.json({
        matched: true,
        best: {
          providerId: "anilist",
          providerSeriesId: "al-novel",
          title: "Autumn Letters",
          type: "NOVEL",
          score: 1,
        },
        candidates: [
          {
            providerId: "anilist",
            providerSeriesId: "al-novel",
            title: "Autumn Letters",
            type: "NOVEL",
            score: 1,
          },
          {
            providerId: "myanimelist",
            providerSeriesId: "mal-manga",
            title: "Autumn Letters",
            type: "MANGA",
            score: 1,
          },
        ],
        searchedProviders: ["anilist", "myanimelist"],
        skippedProviders: { mangadex: "does not list light novels" },
        errors: {},
      });
    if (url.endsWith("/api/series/20/applied-cover"))
      return Response.json({ coverUrl: null, volumeCoverUrls: null });
    if (url.endsWith("/api/series/20/candidates/anilist/al-novel"))
      return Response.json({
        providerId: "anilist",
        providerSeriesId: "al-novel",
        title: "Autumn Letters",
        type: "NOVEL",
        summary: "Light novel summary",
        genres: [],
        tags: [],
        writers: [],
        artists: [],
        titleChoices: {
          options: ["Autumn Letters"],
          defaultTitle: "Autumn Letters",
          editionLabel: null,
          notice: null,
          plainTitleChosen: false,
        },
      });
    if (url.endsWith("/api/series/20"))
      return Response.json({
        series: {
          id: 20,
          libraryId: 2,
          name: "Autumn Letters",
          slug: "20",
          bookCount: 1,
        },
        match: null,
        metadata: null,
        kavita: { summary: "" },
      });
    throw new Error(`Unexpected fetch: ${url}`);
  };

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
      match={null}
      onClose={() => {}}
    />
  );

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

void test("Home shows Manga and Light novel badges on match suggestions", () => {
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

test("a new Identify score leaves the existing match in Needs review on the cached shelf", async (t) => {
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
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
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  activeClient = client;
  const shelf = queryKeys.librarySeries("review");
  const rows = [{ id: 20, ...match }];
  client.setQueryData(shelf, rows);
  client.setQueryData(queryKeys.series(20), { match });
  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/identify"))
      return Response.json({
        matched: true,
        best: candidate,
        candidates: [
          candidate,
          { ...candidate, providerSeriesId: "11", title: "Autumn Letter" },
        ],
        searchedProviders: ["anilist"],
        errors: {},
      });
    if (url.endsWith("/field-locks"))
      return Response.json({
        seriesId: 20,
        lockedFields: [],
        revision: 1,
        updatedAt: null,
      });
    if (url.endsWith("/low-confidence"))
      return Response.json({ count: 1, threshold: 0.8 });
    return Response.json({ coverUrl: null, volumeCoverUrls: null });
  };
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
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
        />
      </QueryClientProvider>
    </MemoryRouter>
  );
  await screen.findByRole("button", { name: /AniList.*Manga.*Autumn Letter/i });
  assert.deepEqual(client.getQueryData(shelf), rows);
  assert.deepEqual(client.getQueryData(queryKeys.series(20)), { match });
});
