// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isRecord } from "../../server/src/contracts/guards.ts";
import { GalleryFeedbackDialog } from "../src/components/RecommendationFeedback.tsx";
import type { DoujinSearchResult } from "../src/lib/api/doujin.ts";
import type {
  RecommendationItem,
  RecommendationSet,
} from "../src/lib/api/recommendations.ts";
import { Toaster } from "../src/lib/toast.tsx";
import {
  invalidateLibraryMatches,
  useLibraryMatchReports,
} from "../src/pages/downloader/useLibraryMatches.ts";
import { useRecommendations } from "../src/pages/downloader/useRecommendations.ts";

const { serve } = mockPageApi();
const clients: QueryClient[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
});

const item: DoujinSearchResult = {
  source: "hitomi",
  galleryId: "42",
  title: "Lantern Keepers",
  artists: ["mana"],
  tags: ["elf"],
  pageCount: 24,
};

const pick = (id: string): RecommendationItem => ({
  source: "hitomi",
  galleryId: id,
  title: `Gallery ${id}`,
  tags: [],
  artists: [],
  reasons: [],
});

const set = (ids: string[], dismissed: string[] = []): RecommendationSet => ({
  date: "2026-12-22",
  generatedAt: "2026-12-22T08:00:00Z",
  mode: "library",
  profile: { artists: [], tags: [], series: [], language: null },
  items: ids.map(pick),
  repeatedCount: 0,
  degradedReason: null,
  ownedKeys: [],
  dismissedKeys: dismissed.map((id) => `hitomi:${id}`),
});

function withQueryClient(node: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(qc);
  return {
    qc,
    ...render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>),
  };
}

void test("clicking Already have it lets the user pick a local archive or hide without linking", async () => {
  serve("GET /api/recommendations/library-archives", async () => ({
    archives: [
      {
        path: "/library/Mana/The Lantern Keeper.cbz",
        fileName: "The Lantern Keeper.cbz",
        folder: "Mana",
        title: "The Lantern Keeper",
        artists: ["mana"],
        pageCount: 24,
        suggested: true,
      },
    ],
    total: 1,
    suggestedCount: 1,
  }));

  const calls: { reason: string; archivePath?: string }[] = [];
  withQueryClient(
    <GalleryFeedbackDialog
      item={item}
      feedback={{ liked: [], mutedArtists: [], mutedTags: [] }}
      pending={false}
      onClose={() => {}}
      onAction={() => {}}
      onDismiss={(reason, archivePath) => calls.push({ reason, archivePath })}
    />
  );

  fireEvent.click(screen.getByRole("button", { name: "Already have it" }));

  const option = await screen.findByRole("option", {
    name: /The Lantern Keeper\.cbz/i,
  });
  assert.ok(screen.getByText("Closest match"));
  const confirm = screen.getByRole("button", { name: /Link & hide/i });
  assert.ok(confirm.hasAttribute("disabled"));

  fireEvent.click(option);
  assert.equal(confirm.hasAttribute("disabled"), false);
  fireEvent.click(confirm);

  assert.deepEqual(calls, [
    { reason: "owned", archivePath: "/library/Mana/The Lantern Keeper.cbz" },
  ]);

  // Also allow skipping the link.
  fireEvent.click(screen.getByRole("button", { name: "Hide without linking" }));
  assert.deepEqual(calls[1], { reason: "owned", archivePath: undefined });
});

void test("Browse folders mode lets the user navigate and select a local .cbz archive", async () => {
  serve("GET /api/recommendations/library-archives", async () => ({
    archives: [],
    total: 0,
    suggestedCount: 0,
  }));
  serve("GET /api/cbz/roots", async () => ({
    roots: ["/library"],
  }));
  serve("GET /api/cbz/browse", async ({ url }) => {
    const dir = new URL(url, "http://localhost").searchParams.get("path");
    if (dir === "/library") {
      return {
        path: "/library",
        parent: "/",
        dirs: ["Mana"],
        files: [],
      };
    }
    return {
      path: "/library/Mana",
      parent: "/library",
      dirs: [],
      files: ["Custom Copy.cbz"],
    };
  });

  const calls: { reason: string; archivePath?: string }[] = [];
  withQueryClient(
    <GalleryFeedbackDialog
      item={item}
      feedback={{ liked: [], mutedArtists: [], mutedTags: [] }}
      pending={false}
      onClose={() => {}}
      onAction={() => {}}
      onDismiss={(reason, archivePath) => calls.push({ reason, archivePath })}
    />
  );

  fireEvent.click(screen.getByRole("button", { name: "Already have it" }));
  fireEvent.click(screen.getByRole("radio", { name: "Browse folders" }));

  const folder = await screen.findByRole("button", {
    name: "Open folder Mana",
  });
  fireEvent.click(folder);

  const file = await screen.findByRole("button", {
    name: "Select file Custom Copy.cbz",
  });
  fireEvent.click(file);
  fireEvent.click(screen.getByRole("button", { name: /Link & hide/i }));

  await waitFor(() =>
    assert.deepEqual(calls, [
      { reason: "owned", archivePath: "/library/Mana/Custom Copy.cbz" },
    ])
  );
});

void test("dismissing with an archivePath sends it and shows a confirmation toast", async () => {
  const received: unknown[] = [];
  serve("POST /api/recommendations/dismiss", async ({ body }) => {
    assert.ok(isRecord(body));
    received.push({ reason: body.reason, archivePath: body.archivePath });
    return {
      ...set(["b", "c"], ["a"]),
      closestCopy: "Gallery A",
      linkedArchive: {
        path: "/library/Gallery A.cbz",
        fileName: "Gallery A.cbz",
      },
    };
  });
  serve("GET /api/recommendations/feedback", async () => ({
    liked: [],
    mutedArtists: [],
    mutedTags: [],
  }));

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(qc);
  qc.setQueryData(["recommendations"], set(["a", "b", "c"]));
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useRecommendations("search"), {
    wrapper,
  });
  render(<Toaster />);

  await act(() =>
    result.current.doDismissGallery(
      pick("a"),
      "owned",
      "/library/Gallery A.cbz"
    )
  );

  assert.deepEqual(received, [
    { reason: "owned", archivePath: "/library/Gallery A.cbz" },
  ]);
  assert.ok(screen.getByText(/Linked to “Gallery A\.cbz”/));
});

void test("invalidateLibraryMatches forces a mounted search view to re-check a linked gallery", async () => {
  let linked = false;
  serve("POST /api/downloads/library-matches", async () => ({
    reports: [
      {
        source: "hitomi",
        galleryId: "42",
        title: item.title,
        matches: linked
          ? [
              {
                title: "The Lantern Keeper",
                source: "library",
                galleryId: "/library/The Lantern Keeper.cbz",
                artists: ["mana"],
                path: "/library/The Lantern Keeper.cbz",
                status: "In library",
                reasons: ["Linked to your library copy"],
                confirmed: true,
              },
            ]
          : [],
      },
    ],
    warnings: [],
  }));

  const items = [item];
  const { result } = renderHook(() => useLibraryMatchReports(items));

  await waitFor(() =>
    assert.equal(result.current.get("hitomi:42")?.matches.length, 0)
  );

  linked = true;
  act(() => invalidateLibraryMatches(["hitomi:42"]));

  await waitFor(() => {
    const match = result.current.get("hitomi:42")?.matches[0];
    assert.equal(match?.status, "In library");
    assert.equal(match?.confirmed, true);
  });
});
